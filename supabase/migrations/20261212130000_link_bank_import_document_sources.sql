create table public.bank_import_document_sources (
  manifest_id uuid primary key references public.bank_import_manifests(id) on delete restrict,
  bank_statement_id uuid not null,
  document_version_id uuid not null unique,
  linked_at timestamptz not null default clock_timestamp(),
  foreign key (document_version_id, bank_statement_id)
    references public.bank_statement_document_versions(id, bank_statement_id) on delete restrict
);

create index bank_import_document_sources_statement_idx
  on public.bank_import_document_sources(bank_statement_id);

alter table public.bank_import_document_sources enable row level security;
revoke all on public.bank_import_document_sources from public, anon, authenticated, service_role;
grant select on public.bank_import_document_sources to authenticated;

create policy bank_import_document_sources_read on public.bank_import_document_sources for select to authenticated
using (exists (
  select 1 from public.bank_statements b
  join public.financial_accounts a on a.id = b.financial_account_id
  where b.id = bank_import_document_sources.bank_statement_id and public.can_read_protected_person(a.protected_person_id)
));

create function billing_internal.bank_import_document_scope_protected(
  p_dossier uuid, p_account uuid, p_start date, p_end date
) returns boolean language sql stable set search_path = '' as $$
  select exists (select 1 from public.management_periods p where p.protected_person_id = p_dossier and p.status = 'closed'
    and p.start_date <= p_end and p_start <= p.end_date)
  or exists (select 1 from public.management_reports r where r.protected_person_id = p_dossier and r.finalized_at is not null
    and r.period_start <= p_end and p_start <= r.period_end)
  or exists (select 1 from public.bank_reconciliations r join public.bank_statements b on b.id = r.bank_statement_id
    where b.financial_account_id = p_account and r.status = 'validated' and p_start <= b.statement_end_date);
$$;
revoke all on function billing_internal.bank_import_document_scope_protected(uuid,uuid,date,date)
  from public, anon, authenticated, service_role;

create function public.link_bank_import_document(
  p_dossier uuid, p_account uuid, p_manifest uuid, p_statement uuid, p_version uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  manifest public.bank_import_manifests%rowtype;
  source public.bank_import_document_sources%rowtype;
  statement public.bank_statements%rowtype;
  document public.bank_statement_document_versions%rowtype;
  object storage.objects%rowtype;
  document_path text;
  account_status text;
  closes_on date;
begin
  if auth.uid() is null or not public.can_manage_protected_person(p_dossier) then
    raise exception using errcode = '42501', message = 'Origine documentaire introuvable ou accès refusé.';
  end if;

  -- Same journal gate as D4. Take the documentary lock before locking its tables.
  perform billing_internal.lock_dossier_erasure(p_dossier);
  lock table public.transactions in share row exclusive mode;
  perform pg_advisory_xact_lock(hashtextextended('bank-statement-document:' || p_statement, 0));
  lock table public.protected_persons, public.protected_person_access, public.application_user_authorizations,
    public.financial_accounts, public.management_periods, public.management_reports,
    public.bank_statements, public.bank_reconciliations in share mode;

  if not public.can_manage_protected_person(p_dossier)
     or not exists (select 1 from public.protected_persons where id = p_dossier and status = 'active' and archived_at is null)
     or exists (select 1 from billing_internal.dossier_erasure_jobs where dossier_id = p_dossier and sealed_at is not null) then
    raise exception using errcode = '42501', message = 'Dossier indisponible pour l’association documentaire.';
  end if;
  select a.status::text, a.closing_date into account_status, closes_on from public.financial_accounts a
    where a.id = p_account and a.protected_person_id = p_dossier;
  if not found then
    raise exception using errcode = '42501', message = 'Origine documentaire introuvable ou accès refusé.';
  end if;
  select * into manifest from public.bank_import_manifests
    where id = p_manifest and protected_person_id = p_dossier and financial_account_id = p_account for update;
  if not found then
    raise exception using errcode = '42501', message = 'Origine documentaire introuvable ou accès refusé.';
  end if;
  select * into source from public.bank_import_document_sources where manifest_id = manifest.id;
  if found then
    if (source.bank_statement_id, source.document_version_id) is distinct from (p_statement, p_version) then
      raise exception using errcode = '40001', message = 'Ce manifeste est déjà lié à une autre version.';
    end if;
    return jsonb_build_object('manifestId', manifest.id, 'versionId', source.document_version_id, 'replayed', true);
  end if;

  select * into statement from public.bank_statements where id = p_statement and financial_account_id = p_account;
  if not found then
    raise exception using errcode = '42501', message = 'Origine documentaire introuvable ou accès refusé.';
  end if;
  if account_status <> 'active' or closes_on is not null
     or not exists (select 1 from public.bank_import_occurrences where manifest_id = manifest.id)
     or exists (
       select 1 from public.bank_import_occurrences o join public.transactions t on t.id = o.transaction_id
       where o.manifest_id = manifest.id and t.financial_account_id <> p_account
     ) then
    raise exception using errcode = '55000', message = 'Compte clôturé ou occurrences associables indisponibles.';
  end if;

  if exists (
    with scope as (
      select coalesce(statement.statement_start_date, statement.statement_end_date) lo, statement.statement_end_date hi
      union all
      select d.day, d.day from public.bank_import_occurrences o
        join public.transactions t on t.id = o.transaction_id
        cross join lateral (values (t.transaction_date), ((o.source_fields->>0)::date)) d(day)
        where o.manifest_id = manifest.id and d.day is not null
    )
    select 1 from scope s where billing_internal.bank_import_document_scope_protected(p_dossier, p_account, s.lo, s.hi)
  ) then
    raise exception using errcode = '55000', message = 'La période est protégée contre une première association.';
  end if;

  select v.storage_path into document_path from public.bank_statement_document_versions v
    where v.id = p_version and v.bank_statement_id = p_statement;
  if not found then
    raise exception using errcode = '42501', message = 'Origine documentaire introuvable ou accès refusé.';
  end if;
  -- Match Storage mutation order: object row first, then its version row.
  select * into object from storage.objects where bucket_id = 'bank-statements' and name = document_path for update;
  if not found or object.version is null or object.archived_at is not null
      or coalesce(object.is_delete_marker, false) or coalesce(object.is_versioned, false) then
    raise exception using errcode = '55000', message = 'Le PDF source n’est pas disponible.';
  end if;
  select * into document from public.bank_statement_document_versions v
    where v.id = p_version and v.bank_statement_id = p_statement for update;
  if not found or document.storage_path is distinct from document_path or document.integrity_status <> 'verified'
     or document.sha256 is distinct from manifest.pdf_sha256
     or object.metadata->>'size' is distinct from document.file_size::text
     or lower(object.metadata->>'mimetype') is distinct from 'application/pdf'
     or exists (select 1 from public.bank_statement_file_retirements r
       where r.storage_path = document_path and r.removed_at is null) then
    raise exception using errcode = '55000', message = 'L’intégrité du PDF source n’est pas établie.';
  end if;

  insert into public.bank_import_document_sources(manifest_id, bank_statement_id, document_version_id)
    values (manifest.id, statement.id, document.id);
  return jsonb_build_object('manifestId', manifest.id, 'versionId', document.id, 'replayed', false);
end;
$$;
revoke all on function public.link_bank_import_document(uuid,uuid,uuid,uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function public.link_bank_import_document(uuid,uuid,uuid,uuid,uuid) to authenticated;

create function billing_internal.guard_bank_import_origin() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' and public.lifecycle_erasure_delete_guard(tg_relid, to_jsonb(old)) then return old; end if;
  if tg_table_name = 'bank_import_document_sources' then
    raise exception using errcode = '55000', message = 'L’association à la source bancaire est définitive.';
  end if;
  if tg_table_name = 'bank_import_occurrences' then
    if exists (select 1 from public.bank_import_document_sources where manifest_id = old.manifest_id) then
      raise exception using errcode = '55000', message = 'La traçabilité de l’occurrence bancaire est protégée.';
    end if;
  elsif tg_table_name = 'bank_import_manifests' then
    if exists (select 1 from public.bank_import_document_sources where manifest_id = old.id) then
      raise exception using errcode = '55000', message = 'Le manifeste lié à la source bancaire est protégé.';
    end if;
  elsif tg_table_name = 'bank_statements' then
    if exists (select 1 from public.bank_import_document_sources where bank_statement_id = old.id) then
      raise exception using errcode = '55000', message = 'Le relevé conserve une source d’import bancaire.';
    end if;
  elsif exists (
    select 1 from public.bank_import_document_sources where document_version_id = old.id
  ) then
    if tg_op = 'DELETE' then
      raise exception using errcode = '55000', message = 'Le PDF source de l’import bancaire est protégé.';
    elsif to_jsonb(new) - 'created_by' - 'verified_by' <> to_jsonb(old) - 'created_by' - 'verified_by' then
      raise exception using errcode = '55000', message = 'Le PDF source de l’import bancaire est protégé.';
    end if;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create trigger bank_import_document_source_immutable before update or delete on public.bank_import_document_sources
for each row execute function billing_internal.guard_bank_import_origin();
create trigger bank_import_manifest_source_immutable before update or delete on public.bank_import_manifests
for each row execute function billing_internal.guard_bank_import_origin();
create trigger bank_import_occurrence_source_immutable before update or delete on public.bank_import_occurrences
for each row execute function billing_internal.guard_bank_import_origin();
create trigger bank_import_statement_source_immutable before delete on public.bank_statements
for each row execute function billing_internal.guard_bank_import_origin();
create trigger bank_import_version_source_immutable before update or delete on public.bank_statement_document_versions
for each row execute function billing_internal.guard_bank_import_origin();

create function billing_internal.guard_bank_import_source_object() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (
    select 1 from public.bank_import_document_sources source
    join public.bank_statement_document_versions v on v.id = source.document_version_id
    where v.storage_path = old.name
  ) then
    raise exception using errcode = '55000', message = 'L’objet du PDF source est protégé.';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create trigger bank_import_source_object_immutable before update or delete on storage.objects
for each row when (old.bucket_id = 'bank-statements')
execute function billing_internal.guard_bank_import_source_object();

revoke all on function billing_internal.guard_bank_import_origin(),
  billing_internal.guard_bank_import_source_object() from public, anon, authenticated, service_role;

do $integration$
declare
  target regprocedure;
  definition text;
  anchor constant text := '(''bank_import_receipts'',''bank_import_manifests'',''manifest_id'',''id''),';
begin
  foreach target in array array['billing_internal.collect_erasure_rows(uuid)'::regprocedure,
    'billing_internal.collect_one_dossier_erasure_rows(uuid)'::regprocedure] loop
    definition := pg_get_functiondef(target);
    if strpos(definition, anchor) = 0 then raise exception 'Point d’intégration de l’effacement introuvable.'; end if;
    execute replace(definition, anchor, anchor || E'\n    '
      || '(''bank_import_document_sources'',''bank_import_manifests'',''manifest_id'',''id''),');
  end loop;
end
$integration$;

create function billing_internal.prevent_bank_import_source_retirement() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (
    select 1 from public.bank_import_document_sources s
    join public.bank_statement_document_versions v on v.id = s.document_version_id
    where v.storage_path = new.storage_path
  ) then
    raise exception using errcode = '55000', message = 'Le retrait d’un PDF source est interdit.';
  end if;
  return new;
end;
$$;
create trigger bank_import_source_before_retirement before insert on public.bank_statement_file_retirements
for each row execute function billing_internal.prevent_bank_import_source_retirement();
revoke all on function billing_internal.prevent_bank_import_source_retirement()
from public, anon, authenticated, service_role;

-- D4 already holds the dossier and journal gates when it inserts occurrences.
create function billing_internal.check_new_linked_bank_import_occurrence() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (
    select 1 from public.bank_import_document_sources s
    join public.bank_import_manifests m on m.id = s.manifest_id
    join public.bank_statements b on b.id = s.bank_statement_id
    join public.financial_accounts a on a.id = m.financial_account_id
    join public.transactions t on t.id = new.transaction_id
    where s.manifest_id = new.manifest_id
      and (t.financial_account_id <> a.id or a.status <> 'active' or a.closing_date is not null
        or billing_internal.bank_import_document_scope_protected(m.protected_person_id, a.id,
          coalesce(b.statement_start_date, b.statement_end_date), b.statement_end_date)
        or billing_internal.bank_import_document_scope_protected(m.protected_person_id, a.id, t.transaction_date, t.transaction_date)
        or billing_internal.bank_import_document_scope_protected(m.protected_person_id, a.id,
          (new.source_fields->>0)::date, (new.source_fields->>0)::date))
  ) then
    raise exception using errcode = '55000', message = 'La période est protégée contre une première association.';
  end if;
  return new;
end;
$$;
create trigger bank_import_occurrence_document_scope before insert on public.bank_import_occurrences
for each row execute function billing_internal.check_new_linked_bank_import_occurrence();

create function billing_internal.prevent_linked_bank_import_account_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (
    select 1 from public.bank_import_occurrences o join public.bank_import_document_sources s on s.manifest_id = o.manifest_id
    where o.transaction_id = old.id
  ) then
    raise exception using errcode = '55000', message = 'Le compte d’une opération liée à un PDF source est protégé.';
  end if;
  return new;
end;
$$;
create trigger bank_import_occurrence_account_immutable before update of financial_account_id on public.transactions
for each row when (old.financial_account_id is distinct from new.financial_account_id)
execute function billing_internal.prevent_linked_bank_import_account_change();
revoke all on function billing_internal.check_new_linked_bank_import_occurrence(),
  billing_internal.prevent_linked_bank_import_account_change() from public, anon, authenticated, service_role;

-- Keep the existing provisional workflow unless the statement has a pinned import source.
create or replace function public.publish_unreconciled_bank_statement_file(p_edit uuid)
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

  keeps_source_history := exists (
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

create or replace function public.detach_unreconciled_bank_statement_file(p_person uuid,p_account uuid,p_statement uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  active_row public.bank_statement_active_document_versions%rowtype;
  previous_path text;
begin
  perform public.assert_writable_bank_statement_account(p_person,p_account);
  perform pg_advisory_xact_lock(hashtextextended('bank-statement-document:' || p_statement, 0));
  perform 1 from public.bank_statements where id = p_statement and financial_account_id = p_account for update;
  if not found then raise exception using errcode = '42501', message = 'Relevé introuvable ou accès refusé.'; end if;
  perform public.assert_writable_bank_statement_account(p_person,p_account);
  perform public.assert_bank_statement_not_frozen(p_statement);
  if exists (select 1 from public.bank_import_document_sources where bank_statement_id = p_statement) then
    raise exception using errcode = '55000', message = 'Le relevé conserve une source d’import bancaire.';
  end if;
  select * into active_row from public.bank_statement_active_document_versions where bank_statement_id = p_statement for update;
  if not found then return; end if;
  select version.storage_path into strict previous_path from public.bank_statement_document_versions version
  where version.id = active_row.version_id and version.bank_statement_id = p_statement and version.version_number = 1;
  perform public.queue_bank_statement_file_retirement(p_statement,previous_path,'deleted');
  delete from public.bank_statement_active_document_versions where bank_statement_id = p_statement;
  delete from public.bank_statement_document_versions where id = active_row.version_id;
  update public.bank_statements set original_file_name = null, mime_type = null, file_size = null where id = p_statement;
end;
$$;
