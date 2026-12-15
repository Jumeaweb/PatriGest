create table public.bank_import_manifests (
  id uuid primary key default gen_random_uuid(),
  protected_person_id uuid not null references public.protected_persons(id) on delete cascade,
  financial_account_id uuid not null references public.financial_accounts(id) on delete cascade,
  pdf_sha256 text not null check (pdf_sha256 ~ '^[0-9a-f]{64}$'),
  manifest_hash bytea not null,
  created_at timestamptz not null default now(),
  unique (financial_account_id, pdf_sha256)
);

create table public.bank_import_occurrences (
  id uuid primary key default gen_random_uuid(),
  manifest_id uuid not null references public.bank_import_manifests(id) on delete cascade,
  transaction_id uuid not null references public.transactions(id) on delete cascade,
  source_key text not null,
  source_fields jsonb not null,
  imported boolean not null,
  reviewed_value_date date,
  confirmed_by uuid not null,
  confirmed_at timestamptz not null default now(),
  unique (manifest_id, source_key),
  unique (manifest_id, transaction_id)
);
create index bank_import_occurrences_transaction_idx on public.bank_import_occurrences(transaction_id);

create table public.bank_import_receipts (
  id uuid primary key default gen_random_uuid(),
  manifest_id uuid not null references public.bank_import_manifests(id) on delete cascade,
  request_id uuid not null,
  actor_id uuid not null,
  payload_hash bytea not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  unique (manifest_id, request_id)
);

alter table public.bank_import_manifests enable row level security;
alter table public.bank_import_occurrences enable row level security;
alter table public.bank_import_receipts enable row level security;
revoke all on public.bank_import_manifests, public.bank_import_occurrences, public.bank_import_receipts
  from public, anon, authenticated, service_role;
grant select on public.bank_import_manifests, public.bank_import_occurrences to authenticated;
create policy bank_import_manifest_manage on public.bank_import_manifests for select to authenticated
  using (public.can_manage_protected_person(protected_person_id));
create policy bank_import_occurrence_manage on public.bank_import_occurrences for select to authenticated
  using (exists (select 1 from public.bank_import_manifests m where m.id = manifest_id));

create function billing_internal.canonical_bank_import_account(p_reference text)
returns text language sql immutable strict set search_path = '' as $$
  select regexp_replace(upper(regexp_replace(p_reference collate "C", '[^A-Za-z0-9]', '', 'g')),
    '^FR[0-9]{2}([0-9]{10}[A-Z0-9]{11}[0-9]{2})$', '\1');
$$;
revoke all on function billing_internal.canonical_bank_import_account(text) from public, anon, authenticated, service_role;

create function public.confirm_bank_import(p_dossier_id uuid, p_account_id uuid, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  account public.financial_accounts%rowtype;
  manifest public.bank_import_manifests%rowtype;
  receipt public.bank_import_receipts%rowtype;
  sha text := p_payload->>'sha256';
  request_id_value uuid := (p_payload->>'requestId')::uuid;
  start_date_value date := (p_payload->>'start')::date;
  end_date_value date := (p_payload->>'end')::date;
  manifest_digest bytea;
  request_digest bytea;
  entries jsonb := p_payload->'rows';
  row_data jsonb;
  checkpoint jsonb;
  occurrence public.bank_import_occurrences%rowtype;
  occurrence_key text;
  chosen uuid;
  actual_candidates uuid[];
  created_ids uuid[] := ARRAY[]::uuid[];
  reviewed_candidates uuid[];
  created jsonb;
  result_value jsonb;
  op_date date;
  op_cents bigint;
  op_type text;
  saved_count integer := 0;
  saved_debit bigint := 0;
  saved_credit bigint := 0;
  row_debit bigint;
  row_credit bigint;
  opening_cents bigint := (p_payload->>'opening')::bigint;
  closing_cents bigint := (p_payload->>'closing')::bigint;
begin
  if actor is null or not public.can_manage_protected_person(p_dossier_id) then
    raise exception using errcode = '42501', message = 'Accès au dossier refusé.';
  end if;
  if p_payload->'confirmed' is distinct from 'true'::jsonb or request_id_value is null
    or sha is null or sha !~ '^[0-9a-f]{64}$' or octet_length(p_payload::text) > 400000
    or jsonb_typeof(entries) is distinct from 'array' or jsonb_array_length(entries) not between 1 and 500
    or start_date_value is null or end_date_value is null or end_date_value - start_date_value not between 0 and 370
    or opening_cents is null or closing_cents is null
    or jsonb_typeof(p_payload->'checkpoints') is distinct from 'array' then
    raise exception using errcode = '22023', message = 'Transcription ou confirmation invalide.';
  end if;

  -- Exclude erasure and serialize against ordinary journal writes and reconciliation validation.
  perform billing_internal.lock_dossier_erasure(p_dossier_id);
  lock table public.transactions in share row exclusive mode;
  lock table public.protected_persons, public.protected_person_access, public.application_user_authorizations,
    public.financial_accounts, public.management_periods, public.management_reports,
    public.bank_statements, public.bank_reconciliations in share mode;
  if not public.can_manage_protected_person(p_dossier_id) or not exists (
    select 1 from public.protected_persons where id = p_dossier_id and status = 'active' and archived_at is null
  ) or exists (select 1 from billing_internal.dossier_erasure_jobs where dossier_id = p_dossier_id and sealed_at is not null) then
    raise exception using errcode = '42501', message = 'Dossier indisponible pour l’import.';
  end if;
  select * into account from public.financial_accounts where id = p_account_id and protected_person_id = p_dossier_id;
  if not found or account.status <> 'active' or account.account_type not in ('checking','livret_a')
    or (case account.account_type when 'checking' then 'current' else 'livret_a' end) is distinct from p_payload->>'accountType'
    or nullif(billing_internal.canonical_bank_import_account(account.account_reference),'') is null
    or billing_internal.canonical_bank_import_account(account.account_reference)
      is distinct from billing_internal.canonical_bank_import_account(p_payload->>'accountReference') then
    raise exception using errcode = '22023', message = 'Le compte ne correspond pas au relevé transcrit.';
  end if;

  if exists (select 1 from jsonb_array_elements(entries) r where jsonb_typeof(r->'source') is distinct from 'array'
    or jsonb_array_length(r->'source') <> 6 or coalesce(r->>'key','') !~ '^[pm]:[0-9]+:[0-9]+:[0-9]+$'
    or coalesce(r->>'mode','') not in ('removed','omit','existing','known','import')
    or r->'verified' is distinct from 'true'::jsonb
    or (r->>'position')::int is null
    or r->>'mode' <> 'removed' and (
      coalesce(r->>'direction','') not in ('debit','credit') or (r->>'cents')::bigint is null
      or (r->>'cents')::bigint not between 1 and 99999999999999
      or (r->>'date')::date is null or (r->>'date')::date not between start_date_value and end_date_value))
    or (select count(distinct r->>'key') from jsonb_array_elements(entries) r) <> jsonb_array_length(entries) then
    raise exception using errcode = '22023', message = 'Une ou plusieurs lignes sont invalides ou ambiguës.';
  end if;

  select coalesce(sum((r->>'cents')::bigint) filter (where r->>'direction' = 'debit'),0),
    coalesce(sum((r->>'cents')::bigint) filter (where r->>'direction' = 'credit'),0)
  into row_debit, row_credit
  from jsonb_array_elements(entries) r where r->>'mode' <> 'removed';
  if opening_cents + row_credit - row_debit <> closing_cents
    or (p_payload->>'debit')::bigint is not null and (p_payload->>'debit')::bigint <> row_debit
    or (p_payload->>'credit')::bigint is not null and (p_payload->>'credit')::bigint <> row_credit then
    raise exception using errcode = '22023', message = 'Les totaux bancaires soumis ne concordent pas.';
  end if;
  for checkpoint in select * from jsonb_array_elements(p_payload->'checkpoints') loop
    if (checkpoint->>'balance')::bigint is distinct from (select opening_cents + coalesce(sum(
      case r->>'direction' when 'credit' then (r->>'cents')::bigint else -(r->>'cents')::bigint end),0)
      from jsonb_array_elements(entries) r where r->>'mode' <> 'removed'
      and (r->>'position')::int < (checkpoint->>'before')::int) then
      raise exception using errcode = '22023', message = 'Un solde intermédiaire ne concorde pas.';
    end if;
  end loop;

  select extensions.digest(jsonb_build_array(1,start_date_value,end_date_value,opening_cents,closing_cents,
    p_payload->'debit',p_payload->'credit',p_payload->'checkpoints',
    jsonb_agg(jsonb_build_array(r->>'key',r->'source') order by r->>'key'))::text,'sha256')
  into manifest_digest from jsonb_array_elements(entries) r;
  request_digest := extensions.digest(p_payload::text,'sha256');
  insert into public.bank_import_manifests(protected_person_id,financial_account_id,pdf_sha256,manifest_hash)
    values(p_dossier_id,p_account_id,sha,manifest_digest) on conflict (financial_account_id,pdf_sha256) do nothing;
  select * into manifest from public.bank_import_manifests where financial_account_id=p_account_id and pdf_sha256=sha;
  if manifest.manifest_hash <> manifest_digest then
    raise exception using errcode = '40001', message = 'Cette lecture diffère du manifeste précédent. Aucune occurrence ne peut être rattachée automatiquement.';
  end if;
  select * into receipt from public.bank_import_receipts where manifest_id=manifest.id and request_id=request_id_value;
  if found then
    if receipt.actor_id <> actor or receipt.payload_hash <> request_digest then
      raise exception using errcode='23505', message='Identifiant de confirmation déjà utilisé.';
    end if;
    return receipt.result || '{"replayed":true}'::jsonb;
  end if;

  for row_data in select * from jsonb_array_elements(entries) loop
    occurrence_key := row_data->>'key';
    select * into occurrence from public.bank_import_occurrences where manifest_id=manifest.id and source_key=occurrence_key;
    if found then
      if row_data->>'mode' <> 'known' or occurrence.source_fields <> row_data->'source' then
        raise exception using errcode='40001', message='Une occurrence est déjà traitée. Relancez la comparaison.';
      end if;
      continue;
    end if;
    if row_data->>'mode' = 'known' then raise exception using errcode='40001', message='Occurrence déjà traitée introuvable.'; end if;
    if row_data->>'mode' = 'removed' then continue; end if;
    op_date := (row_data->>'date')::date;
    op_cents := (row_data->>'cents')::bigint;
    op_type := case row_data->>'direction' when 'credit' then 'income' else 'expense' end;
    if op_date > current_date or op_date < greatest(account.initial_balance_date, account.opening_date)
      or op_date > account.closing_date
      or exists (select 1 from public.management_periods where protected_person_id=p_dossier_id and status='closed'
        and op_date between start_date and end_date)
      or exists (select 1 from public.management_reports where protected_person_id=p_dossier_id and finalized_at is not null
        and op_date between period_start and period_end)
      or exists (select 1 from public.bank_statements b join public.bank_reconciliations r on r.bank_statement_id=b.id
        where b.financial_account_id=p_account_id and r.status='validated' and op_date<=b.statement_end_date) then
      raise exception using errcode='55000', message='Une opération appartient à une période indisponible.';
    end if;

    -- Candidates created by earlier rows in this very receipt are not pre-existing duplicates.
    select coalesce(array_agg(t.id order by t.id),'{}') into actual_candidates from public.transactions t
      where t.financial_account_id=p_account_id and t.transaction_date=op_date and t.amount=op_cents::numeric/100
        and t.transaction_type::text in (op_type,case op_type when 'income' then 'transfer_in' else 'transfer_out' end)
        and not (t.id = any(created_ids));
    select coalesce(array_agg(u.id order by u.id),'{}') into reviewed_candidates
      from (select distinct value::uuid as id from jsonb_array_elements_text(row_data->'candidates')) u;
    if actual_candidates <> reviewed_candidates
      or cardinality(actual_candidates)>0 and row_data->>'mode' <> 'existing' and row_data->'distinct' is distinct from 'true'::jsonb then
      raise exception using errcode='40001', message='Un doublon potentiel a changé ou reste à confirmer.';
    end if;
    if row_data->>'mode' = 'omit' then continue; end if;
    chosen := (row_data->>'existing')::uuid;
    if row_data->>'mode' = 'existing' then
      if chosen is null or not (chosen = any(actual_candidates)) or not exists (
        select 1 from public.transactions where id=chosen and cancelled_at is null
      ) then raise exception using errcode='40001', message='La reconnaissance individuelle est devenue invalide.'; end if;
    else
      if nullif(btrim(row_data->>'label'),'') is null or char_length(row_data->>'label') > 300 then
        raise exception using errcode='22023', message='Libellé de gestion invalide.';
      end if;
      if row_data->>'category' is not null then
        perform 1 from public.categories where id=(row_data->>'category')::uuid and active and is_system
          and owner_id is null and official_code is not null and official_category_id is null and usage::text=op_type
          and requires_precision = (nullif(btrim(row_data->>'precision'),'') is not null)
          and coalesce(char_length(row_data->>'precision'),0)<=160 for share;
        if not found then raise exception using errcode='22023', message='Rubrique ou précision incompatible.'; end if;
      elsif nullif(btrim(row_data->>'precision'),'') is not null then
        raise exception using errcode='22023', message='Précision sans rubrique.';
      end if;
      created := public.create_financial_transaction(p_dossier_id,p_account_id,op_date,op_type,
        row_data->>'label',op_cents::numeric/100,(row_data->>'category')::uuid,(row_data->>'category')::uuid,
        row_data->>'precision',null,gen_random_uuid());
      chosen := (created->>'id')::uuid;
      created_ids := array_append(created_ids,chosen);
      saved_count := saved_count + 1;
      if op_type='income' then saved_credit := saved_credit + op_cents; else saved_debit := saved_debit + op_cents; end if;
    end if;
    insert into public.bank_import_occurrences(manifest_id,transaction_id,source_key,source_fields,imported,confirmed_by,reviewed_value_date)
      values(manifest.id,chosen,occurrence_key,row_data->'source',row_data->>'mode'='import',actor,(row_data->>'valueDate')::date);
  end loop;
  if saved_count=0 then raise exception using errcode='22023', message='Aucune opération nouvelle à enregistrer.'; end if;
  result_value := jsonb_build_object('count',saved_count,'debit',saved_debit,'credit',saved_credit,'replayed',false);
  insert into public.bank_import_receipts(manifest_id,request_id,actor_id,payload_hash,result)
    values(manifest.id,request_id_value,actor,request_digest,result_value);
  return result_value;
end;
$$;

revoke all on function public.confirm_bank_import(uuid,uuid,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.confirm_bank_import(uuid,uuid,jsonb) to authenticated;

do $integration$
declare
  target regprocedure;
  definition text;
  anchor constant text := '(''bank_classification_preference_events'',''protected_persons'',''protected_person_id'',''id''),';
begin
  foreach target in array array['billing_internal.collect_erasure_rows(uuid)'::regprocedure,
    'billing_internal.collect_one_dossier_erasure_rows(uuid)'::regprocedure] loop
    definition := pg_get_functiondef(target);
    if strpos(definition,anchor)=0 then raise exception 'Point intégration effacement absent.'; end if;
    execute replace(definition,anchor,anchor || E'\n    '
      || '(''bank_import_manifests'',''protected_persons'',''protected_person_id'',''id''),' || E'\n    '
      || '(''bank_import_occurrences'',''bank_import_manifests'',''manifest_id'',''id''),' || E'\n    '
      || '(''bank_import_receipts'',''bank_import_manifests'',''manifest_id'',''id''),');
  end loop;
end;
$integration$;
