-- D5C: one transaction for checked document publication, journal and receipt.
create function billing_internal.process_bank_import(p_dossier_id uuid, p_account_id uuid, p_payload jsonb, p_document_only boolean)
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
  if not p_document_only then
    insert into public.bank_import_manifests(protected_person_id,financial_account_id,pdf_sha256,manifest_hash)
    values(p_dossier_id,p_account_id,sha,manifest_digest) on conflict (financial_account_id,pdf_sha256) do nothing;
  end if;
  select * into manifest from public.bank_import_manifests where financial_account_id=p_account_id and pdf_sha256=sha;
  if not found or manifest.protected_person_id is distinct from p_dossier_id or manifest.manifest_hash <> manifest_digest then
    raise exception using errcode = '40001', message = 'Cette lecture diffère du manifeste précédent. Aucune occurrence ne peut être rattachée automatiquement.';
  end if;
  if p_document_only then
    if not exists (select 1 from public.bank_import_occurrences o where o.manifest_id=manifest.id)
      or exists (select 1 from jsonb_array_elements(entries) r left join public.bank_import_occurrences o
        on o.manifest_id=manifest.id and o.source_key=r->>'key'
        where (r->>'mode'='removed' and o.id is not null)
          or (r->>'mode'<>'removed' and (r->>'mode'<>'known' or r->'source' is distinct from o.source_fields)))
      or exists (select 1 from public.bank_import_occurrences o where o.manifest_id=manifest.id
        and not exists (select 1 from jsonb_array_elements(entries) r where r->>'key'=o.source_key and r->>'mode'='known')) then
      raise exception using errcode='40001',message='Le PDF seul exige une lecture concordante et des occurrences déjà traitées.';
    end if;
    return '{"count":0,"debit":0,"credit":0,"replayed":false}'::jsonb;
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

revoke all on function billing_internal.process_bank_import(uuid,uuid,jsonb,boolean)
  from public, anon, authenticated, service_role;
create or replace function public.confirm_bank_import(p_dossier_id uuid, p_account_id uuid, p_payload jsonb)
returns jsonb language sql security definer set search_path = '' as $$
  select billing_internal.process_bank_import(p_dossier_id,p_account_id,p_payload,false);
$$;

create function billing_internal.publish_staged_bank_statement_file(p_edit uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  edit public.bank_statement_file_transitions%rowtype;
  statement_row public.bank_statements%rowtype;
  active_row public.bank_statement_active_document_versions%rowtype;
  previous_path text;
  keeps_source_history boolean;
  next_number integer := 1;
begin
  select * into edit from public.bank_statement_file_transitions t where t.id = p_edit;
  if not found or edit.requested_by is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'Dépôt introuvable ou accès refusé.';
  end if;
  perform public.assert_writable_bank_statement_account(edit.person_id, edit.account_id);
  perform pg_advisory_xact_lock(hashtextextended('bank-statement-document:' || edit.statement_id, 0));
  select * into strict edit from public.bank_statement_file_transitions t where t.id = p_edit for update;
  if edit.state = 'published' then return; end if;
  if edit.state <> 'reserved' then
    raise exception using errcode = '40001', message = 'Ce dépôt a été annulé.';
  end if;

  select * into statement_row from public.bank_statements statement
  where statement.id = edit.statement_id and statement.financial_account_id = edit.account_id for update;
  perform public.assert_writable_bank_statement_account(edit.person_id, edit.account_id);
  if (statement_row.id is null) <> (edit.expected_updated_at is null)
     or statement_row.updated_at is distinct from edit.expected_updated_at then
    raise exception using errcode = '40001', message = 'Le relevé a changé. Rechargez la page.';
  end if;
  perform public.assert_bank_statement_not_frozen(edit.statement_id);

  select * into active_row from public.bank_statement_active_document_versions version
  where version.bank_statement_id = edit.statement_id for update;
  if (active_row.version_id,active_row.revision) is distinct from (edit.previous_version_id,edit.previous_revision) then
    raise exception using errcode = '40001', message = 'Le document actif a changé.';
  end if;
  perform 1 from storage.objects object where object.bucket_id = 'bank-statements'
    and object.name = edit.storage_path and object.id = edit.storage_object_id
    and object.version = edit.storage_object_version for update;
  if not found then raise exception using errcode = '55000', message = 'Le PDF vérifié est absent.'; end if;

  if statement_row.id is null then
    insert into public.bank_statements(id, financial_account_id, statement_start_date, statement_end_date,
      statement_balance, note, storage_path, created_by)
    values(edit.statement_id, edit.account_id, (edit.payload->>'startDate')::date,
      (edit.payload->>'endDate')::date, (edit.payload->>'balance')::numeric, edit.payload->>'note',
      replace(edit.storage_path, '/versions/' || edit.id || '/statement', '/statement'), auth.uid());
  end if;

  keeps_source_history := coalesce(edit.payload->'bankImport'='true'::jsonb,false) or exists (
    select 1 from public.bank_import_document_sources where bank_statement_id = edit.statement_id
  );
  if active_row.version_id is not null then
    if keeps_source_history then
      select max(version_number) + 1 into next_number
      from public.bank_statement_document_versions where bank_statement_id = edit.statement_id;
    else
      select version.storage_path into strict previous_path from public.bank_statement_document_versions version
      where version.id = active_row.version_id and version.bank_statement_id = edit.statement_id
        and version.version_number = 1;
      perform public.queue_bank_statement_file_retirement(edit.statement_id, previous_path, 'replaced');
    end if;
    delete from public.bank_statement_active_document_versions where bank_statement_id = edit.statement_id;
    if not keeps_source_history then
      delete from public.bank_statement_document_versions where id = active_row.version_id;
    end if;
  end if;

  insert into public.bank_statement_document_versions(id, bank_statement_id, version_number, storage_path,
    path_kind, original_file_name, mime_type, file_size, sha256, integrity_status, verified_at, created_by, verified_by,
    previous_version_id, correction_reason)
  values(edit.id, edit.statement_id, next_number, edit.storage_path, 'versioned', btrim(edit.payload->>'fileName'),
    'application/pdf', (edit.payload->>'size')::bigint, edit.payload->>'sha256', 'verified', clock_timestamp(), auth.uid(), auth.uid(),
    case when next_number > 1 then active_row.version_id end,
    case when next_number > 1 then 'Remplacement du PDF courant avec conservation de la source d’import' end);
  insert into public.bank_statement_active_document_versions(bank_statement_id,version_id,revision,updated_by)
  values(edit.statement_id,edit.id,coalesce(active_row.revision,0)+1,auth.uid());

  update public.bank_statements set storage_path = edit.storage_path,
    statement_start_date = (edit.payload->>'startDate')::date,
    statement_end_date = (edit.payload->>'endDate')::date, statement_balance = (edit.payload->>'balance')::numeric,
    note = edit.payload->>'note', original_file_name = btrim(edit.payload->>'fileName'),
    mime_type = 'application/pdf', file_size = (edit.payload->>'size')::bigint
  where id = edit.statement_id;
  update public.bank_statement_file_transitions set state = 'published', completed_at = clock_timestamp()
  where id = edit.id;
end;
$$;

revoke all on function billing_internal.publish_staged_bank_statement_file(uuid)
  from public, anon, authenticated, service_role;
create or replace function public.publish_unreconciled_bank_statement_file(p_edit uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.bank_statement_file_transitions t where id=p_edit and payload->'bankImport'='true'::jsonb) then
    raise exception using errcode='55000', message='Ce PDF doit être publié avec la confirmation d’import.';
  end if;
  perform billing_internal.publish_staged_bank_statement_file(p_edit);
end;
$$;


create table public.bank_import_document_receipts (
  actor_id uuid not null,
  request_id uuid not null,
  manifest_id uuid not null references public.bank_import_manifests(id) on delete restrict,
  request_hash bytea not null,
  result jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (actor_id, request_id)
);
create index bank_import_document_receipts_manifest_idx on public.bank_import_document_receipts(manifest_id);
alter table public.bank_import_document_receipts enable row level security;
revoke all on public.bank_import_document_receipts from public, anon, authenticated, service_role;

do $integration$
declare target regprocedure; definition text;
  anchor constant text := '(''bank_import_document_sources'',''bank_import_manifests'',''manifest_id'',''id''),';
begin
  foreach target in array array['billing_internal.collect_erasure_rows(uuid)'::regprocedure,
    'billing_internal.collect_one_dossier_erasure_rows(uuid)'::regprocedure] loop
    definition := pg_get_functiondef(target);
    if strpos(definition, anchor) = 0 then raise exception 'Point d’intégration de l’effacement introuvable.'; end if;
    execute replace(definition, anchor, anchor || E'\n    '
      || '(''bank_import_document_receipts'',''bank_import_manifests'',''manifest_id'',''id''),');
  end loop;
end
$integration$;

create function public.inspect_bank_import_document(p_person uuid,p_account uuid,p_sha text,p_end date)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform public.assert_writable_bank_statement_account(p_person,p_account);
  if p_sha is null or p_sha !~ '^[a-f0-9]{64}$' or p_end is null then
    raise exception using errcode='22023', message='Empreinte ou date du relevé invalide.';
  end if;
  return jsonb_build_object(
    'bound', (
      select jsonb_build_object('statementId',s.bank_statement_id,'versionId',s.document_version_id)
      from public.bank_import_document_sources s join public.bank_import_manifests m on m.id=s.manifest_id
      where m.protected_person_id=p_person and m.financial_account_id=p_account and m.pdf_sha256=p_sha
    ),
    'exact', (
      select coalesce(jsonb_agg(jsonb_build_object('statementId',b.id,'versionId',v.id,'endDate',b.statement_end_date,
        'number',v.version_number,'name',v.original_file_name) order by b.statement_end_date desc,v.version_number desc,v.id),'[]')
      from public.bank_statement_document_versions v join public.bank_statements b on b.id=v.bank_statement_id
      where b.financial_account_id=p_account and v.sha256=p_sha and v.integrity_status='verified'
    ),
    'candidate', (
      select jsonb_build_object('statementId',b.id,'updatedAt',b.updated_at,'endDate',b.statement_end_date,
        'name',v.original_file_name,'pendingVersionId',case when v.integrity_status='pending_hash' then v.id end,
        'frozen',exists(select 1 from public.bank_reconciliations r where r.bank_statement_id=b.id and r.status='validated')
          or exists(select 1 from public.management_report_bank_statement_document_versions r where r.bank_statement_id=b.id)
          or exists(select 1 from public.bank_statement_document_corrections r where r.bank_statement_id=b.id))
      from public.bank_statements b left join public.bank_statement_active_document_versions a on a.bank_statement_id=b.id
      left join public.bank_statement_document_versions v on v.id=a.version_id
      where b.financial_account_id=p_account and b.statement_end_date=p_end
    ));
end;
$$;

create function public.reserve_bank_import_document(
  p_person uuid,p_account uuid,p_statement uuid,p_expected_updated_at timestamptz,
  p_request uuid,p_payload jsonb
) returns table(id uuid,storage_path text,state text)
language plpgsql security definer set search_path = '' as $$
declare
  sha text := p_payload->>'sha256';
  closing_day date := (p_payload->>'endDate')::date;
  prior public.bank_statement_file_transitions%rowtype;
  statement public.bank_statements%rowtype;
  details jsonb;
begin
  perform public.assert_writable_bank_statement_account(p_person,p_account);
  if sha is null or sha !~ '^[a-f0-9]{64}$' or closing_day is null or p_request is null
     or (p_statement is null) <> (p_expected_updated_at is null) then
    raise exception using errcode='22023', message='Demande de conservation du PDF invalide.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bank-import-document:'||p_account||':'||sha,0));
  perform pg_advisory_xact_lock(hashtextextended('bank-statement-document:'||coalesce(p_statement,p_request),0));
  select * into prior from public.bank_statement_file_transitions t
    where t.requested_by=auth.uid() and t.request_id=p_request;
  if found then
    if (prior.person_id,prior.account_id,prior.statement_id,prior.payload->>'sha256',prior.payload->>'fileName',
        prior.payload->>'size',prior.payload->>'endDate')
      is distinct from (p_person,p_account,coalesce(p_statement,p_request),sha,p_payload->>'fileName',
        p_payload->>'size',p_payload->>'endDate')
      or prior.payload->'bankImport' is distinct from 'true'::jsonb then
      raise exception using errcode='40001', message='Ce reçu de dépôt correspond à une autre demande.';
    end if;
    return query select prior.id, prior.storage_path,
      case when prior.state='reserved' and prior.expires_at <= clock_timestamp() then 'retired' else prior.state end;
    return;
  end if;
  if exists (select 1 from public.bank_statement_file_transitions t where t.account_id=p_account
    and t.payload->'bankImport'='true'::jsonb and t.payload->>'sha256'=sha
    and t.state='reserved' and t.expires_at>clock_timestamp()) then
    raise exception using errcode='40001', message='Un dépôt de ce PDF est déjà réservé.';
  end if;
  details:=public.inspect_bank_import_document(p_person,p_account,sha,closing_day);
  if details->'bound' <> 'null'::jsonb or jsonb_array_length(details->'exact') > 0 then
    raise exception using errcode='40001', message='Ce PDF est déjà enregistré. Relancez la recherche de sa version.';
  end if;
  if p_statement is null and details->'candidate' <> 'null'::jsonb then
    raise exception using errcode='40001', message='Un relevé existe déjà. Confirmez le choix documentaire.';
  end if;
  select * into statement from public.bank_statements b where b.id=p_statement and b.financial_account_id=p_account;
  if p_statement is not null and (not found or statement.statement_end_date<>closing_day) then
    raise exception using errcode='42501', message='Le relevé choisi ne correspond pas au compte ou à la période.';
  end if;
  -- New documents receive the checked transcription metadata. An explicit new version preserves the existing sheet.
  return query select * from public.reserve_unreconciled_bank_statement_file(
    p_person,p_account,coalesce(p_statement,p_request),p_expected_updated_at,p_request,
    jsonb_build_object('bankImport',true,'sha256',sha,'fileName',p_payload->>'fileName','size',p_payload->'size',
      'endDate',closing_day,
      'startDate',case when p_statement is null then (p_payload->>'startDate')::date else statement.statement_start_date end,
      'balance',case when p_statement is null then (p_payload->>'balance')::numeric else statement.statement_balance end,
      'note',statement.note));
end;
$$;

create function public.finalize_bank_import_document(
  p_person uuid,p_account uuid,p_payload jsonb,p_document_only boolean,
  p_reservation uuid,p_statement uuid,p_version uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  request_key uuid := (p_payload->>'requestId')::uuid;
  sha text := p_payload->>'sha256';
  signature bytea;
  receipt public.bank_import_document_receipts%rowtype;
  edit public.bank_statement_file_transitions%rowtype;
  manifest uuid;
  document_statement uuid := p_statement;
  document_version uuid := p_version;
  import_result jsonb;
  result_value jsonb;
begin
  perform public.assert_writable_bank_statement_account(p_person,p_account);
  if actor is null or request_key is null or sha is null or sha !~ '^[a-f0-9]{64}$' or p_document_only is null
     or not ((p_reservation is not null and p_statement is null and p_version is null)
       or (p_reservation is null and p_statement is not null and p_version is not null)) then
    raise exception using errcode='22023',message='Choix documentaire invalide.';
  end if;
  signature:=extensions.digest(jsonb_build_array(p_person,p_account,p_payload,p_document_only,p_reservation,p_statement,p_version)::text,'sha256');
  perform billing_internal.lock_dossier_erasure(p_person);
  lock table public.transactions in share row exclusive mode;
  select * into receipt from public.bank_import_document_receipts r where r.actor_id=actor and r.request_id=request_key;
  if found then
    if receipt.request_hash<>signature then raise exception using errcode='40001',message='Ce reçu correspond à un autre import.'; end if;
    return receipt.result || '{"replayed":true}'::jsonb;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bank-import-document:'||p_account||':'||sha,0));
  if p_reservation is not null then
    select * into edit from public.bank_statement_file_transitions t
      where t.id=p_reservation and t.requested_by=actor and t.person_id=p_person and t.account_id=p_account;
    if not found or edit.payload->'bankImport' is distinct from 'true'::jsonb
       or edit.request_id<>request_key or edit.payload->>'sha256' is distinct from sha
       or edit.payload->>'endDate' is distinct from p_payload->>'end'
       or (edit.expected_updated_at is null and (edit.payload->>'startDate', (edit.payload->>'balance')::numeric)
          is distinct from (p_payload->>'start',(p_payload->>'closing')::numeric/100))
       or edit.state<>'reserved' then
      raise exception using errcode='40001',message='Le candidat ne correspond plus à cet import.';
    end if;
    document_statement:=edit.statement_id;
    document_version:=edit.id;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bank-statement-document:'||document_statement,0));
  if p_reservation is not null then
    lock table public.bank_statements in share row exclusive mode;
    if exists (select 1 from public.bank_statement_document_versions v join public.bank_statements b on b.id=v.bank_statement_id
      where b.financial_account_id=p_account and v.integrity_status='verified' and v.sha256=sha)
       or exists (select 1 from public.bank_import_document_sources s join public.bank_import_manifests m on m.id=s.manifest_id
          where m.financial_account_id=p_account and m.pdf_sha256=sha) then
      raise exception using errcode='40001',message='Ce PDF a déjà été enregistré. Réutilisez sa version.';
    end if;
    perform billing_internal.publish_staged_bank_statement_file(p_reservation);
  end if;

  import_result:=billing_internal.process_bank_import(p_person,p_account,p_payload,p_document_only);
  if import_result->'replayed'='true'::jsonb then
    raise exception using errcode='40001',message='Ce reçu D4 a déjà été utilisé. Réanalysez le PDF.';
  end if;
  select m.id into strict manifest from public.bank_import_manifests m
    where m.protected_person_id=p_person and m.financial_account_id=p_account and m.pdf_sha256=sha;
  perform public.link_bank_import_document(p_person,p_account,manifest,document_statement,document_version);
  result_value:=import_result || jsonb_build_object('statementId',document_statement,'versionId',document_version,'documentOnly',p_document_only);
  insert into public.bank_import_document_receipts(actor_id,request_id,manifest_id,request_hash,result)
    values(actor,request_key,manifest,signature,result_value);
  return result_value;
end;
$$;

revoke all on function public.inspect_bank_import_document(uuid,uuid,text,date),
  public.reserve_bank_import_document(uuid,uuid,uuid,timestamptz,uuid,jsonb),
  public.finalize_bank_import_document(uuid,uuid,jsonb,boolean,uuid,uuid,uuid)
from public, anon, authenticated, service_role;
grant execute on function public.inspect_bank_import_document(uuid,uuid,text,date),
  public.reserve_bank_import_document(uuid,uuid,uuid,timestamptz,uuid,jsonb),
  public.finalize_bank_import_document(uuid,uuid,jsonb,boolean,uuid,uuid,uuid)
to authenticated;
