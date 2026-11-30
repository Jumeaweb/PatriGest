alter table public.bank_statement_document_corrections
  add column verified_candidate_id uuid,
  add column verified_candidate_version text,
  add column verified_candidate_revision bigint;

create or replace function public.can_upload_reserved_bank_statement_file(p_path text)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.can_upload_unreconciled_bank_statement_file(p_path) or exists (
    select 1 from public.bank_statement_document_corrections correction
    join public.bank_statements statement on statement.id = correction.bank_statement_id
    join public.financial_accounts account on account.id = statement.financial_account_id
    join public.protected_persons person on person.id = account.protected_person_id
    join public.bank_statement_active_document_versions active on active.bank_statement_id = statement.id
    where correction.proposed_storage_path = p_path and correction.requested_by = auth.uid()
      and correction.state = 'reserved' and correction.created_at + interval '30 minutes' > statement_timestamp()
      and active.revision = correction.expected_active_revision and active.version_id = correction.previous_version_id
      and person.status = 'active' and person.archived_at is null and public.can_manage_protected_person(person.id)
  );
$$;

create function public.get_bank_statement_correction_upload(p_person uuid, p_account uuid, p_statement uuid, p_operation uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('state', c.state, 'revision', c.row_revision, 'storagePath', c.proposed_storage_path,
    'size', c.proposed_file_size, 'sha256', c.proposed_sha256, 'expiresAt', c.created_at + interval '30 minutes',
    'activeRevision', a.revision)
  from public.bank_statement_document_corrections c
  join public.bank_statements s on s.id = c.bank_statement_id
  join public.financial_accounts f on f.id = s.financial_account_id
  join public.protected_persons p on p.id = f.protected_person_id
  join public.bank_statement_active_document_versions a on a.bank_statement_id = s.id
  where p.id = p_person and f.id = p_account and s.id = p_statement and c.id = p_operation
    and p.status = 'active' and p.archived_at is null and public.can_manage_protected_person(p.id)
    and c.requested_by = auth.uid()
    and exists (select 1 from public.bank_reconciliations r where r.bank_statement_id = s.id and r.status = 'validated');
$$;
revoke all on function public.get_bank_statement_correction_upload(uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.get_bank_statement_correction_upload(uuid,uuid,uuid,uuid) to authenticated;

create function public.attest_bank_statement_correction_upload(p_operation uuid, p_actor uuid, p_revision bigint,
  p_object uuid, p_version text, p_size bigint, p_sha256 text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.bank_statement_document_corrections c
  set verified_candidate_id = p_object, verified_candidate_version = p_version, verified_candidate_revision = p_revision
  where c.id = p_operation and c.requested_by = p_actor and c.row_revision = p_revision
    and c.state = 'reserved' and c.created_at + interval '30 minutes' > clock_timestamp()
    and c.proposed_file_size = p_size and c.proposed_sha256 = p_sha256
    and exists (select 1 from storage.objects o where o.bucket_id = 'bank-statements' and o.name = c.proposed_storage_path
      and o.id = p_object and o.version = p_version and o.metadata->>'mimetype' = 'application/pdf'
      and o.metadata->>'size' = p_size::text);
  return found;
end;
$$;
revoke all on function public.attest_bank_statement_correction_upload(uuid,uuid,bigint,uuid,text,bigint,text) from public,anon,authenticated,service_role;
grant execute on function public.attest_bank_statement_correction_upload(uuid,uuid,bigint,uuid,text,bigint,text) to service_role;

alter function public.finalize_bank_statement_document_correction(uuid,bigint,uuid,text)
  rename to finalize_verified_bank_statement_correction_internal;
revoke all on function public.finalize_verified_bank_statement_correction_internal(uuid,bigint,uuid,text)
  from public,anon,authenticated,service_role;

create function public.finalize_bank_statement_document_correction(p_operation_id uuid, p_expected_operation_revision bigint,
  p_storage_object_id uuid, p_storage_object_version text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c public.bank_statement_document_corrections%rowtype;
  active_revision bigint;
begin
  select * into c from public.bank_statement_document_corrections
    where id = p_operation_id and requested_by = auth.uid() for update;
  if not found or not exists (
    select 1 from public.bank_statements s join public.financial_accounts f on f.id = s.financial_account_id
    join public.protected_persons p on p.id = f.protected_person_id
    where s.id = c.bank_statement_id and p.status = 'active' and p.archived_at is null
    and public.can_manage_protected_person(p.id)
    and exists (select 1 from public.bank_reconciliations r where r.bank_statement_id = s.id and r.status = 'validated')
  ) then
    raise exception using errcode = '42501', message = 'Correction documentaire introuvable ou accès refusé.';
  end if;
  if c.state = 'completed' then
    select revision into strict active_revision from public.bank_statement_active_document_versions
      where bank_statement_id = c.bank_statement_id;
    return jsonb_build_object('operationId', c.id, 'versionId', c.proposed_version_id,
      'state', c.state, 'revision', c.row_revision, 'activeRevision', active_revision);
  end if;
  if c.state <> 'reserved' or c.row_revision is distinct from p_expected_operation_revision then
    raise exception using errcode = '40001', message = 'La correction documentaire a changé. Rechargez son état.';
  end if;
  if c.created_at + interval '30 minutes' <= clock_timestamp() or c.verified_candidate_id is null
    or (c.verified_candidate_id, c.verified_candidate_version, c.verified_candidate_revision)
      is distinct from (p_storage_object_id, p_storage_object_version, p_expected_operation_revision) then
    raise exception using errcode = '55000', message = 'La correction a expiré ou le PDF doit être vérifié par le serveur.';
  end if;
  perform 1 from storage.objects o where o.bucket_id = 'bank-statements' and o.name = c.proposed_storage_path
    and o.id = p_storage_object_id and o.version = p_storage_object_version for share;
  if not found then
    raise exception using errcode = '55000', message = 'Le PDF vérifié a changé.';
  end if;
  return public.finalize_verified_bank_statement_correction_internal(p_operation_id, p_expected_operation_revision,
    p_storage_object_id, p_storage_object_version);
end;
$$;
revoke all on function public.finalize_bank_statement_document_correction(uuid,bigint,uuid,text)
  from public,anon,authenticated,service_role;
grant execute on function public.finalize_bank_statement_document_correction(uuid,bigint,uuid,text) to authenticated;

alter function public.begin_bank_statement_document_correction(uuid,uuid,uuid,bigint,uuid,text,text,bigint,text)
  rename to begin_verified_bank_statement_correction_internal;
revoke all on function public.begin_verified_bank_statement_correction_internal(uuid,uuid,uuid,bigint,uuid,text,text,bigint,text)
  from public,anon,authenticated,service_role;

create function public.begin_bank_statement_document_correction(p_protected_person_id uuid, p_financial_account_id uuid,
  p_statement_id uuid, p_expected_active_revision bigint, p_client_request_id uuid, p_reason text,
  p_file_name text, p_file_size bigint, p_sha256 text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare c public.bank_statement_document_corrections%rowtype;
begin
  perform public.assert_writable_bank_statement_account(p_protected_person_id, p_financial_account_id);
  select * into c from public.bank_statement_document_corrections
    where requested_by = auth.uid() and client_request_id = p_client_request_id for update;
  if found and c.state = 'completed' then
    if c.bank_statement_id is distinct from p_statement_id or not exists
      (select 1 from public.bank_statements where id = p_statement_id and financial_account_id = p_financial_account_id)
      or (c.expected_active_revision, c.reason, c.proposed_file_name, c.proposed_file_size, c.proposed_sha256)
        is distinct from (p_expected_active_revision, btrim(p_reason), btrim(p_file_name), p_file_size, p_sha256) then
      raise exception using errcode = 'P4R04', message = 'La clé d''idempotence est déjà utilisée pour une autre correction.';
    end if;
    return jsonb_build_object('operationId', c.id, 'versionId', c.proposed_version_id,
      'storagePath', c.proposed_storage_path, 'state', c.state, 'revision', c.row_revision,
      'activeRevision', c.expected_active_revision + 1);
  end if;
  if found and c.state = 'reserved' and c.created_at + interval '30 minutes' <= clock_timestamp() then
    raise exception using errcode = '55000', message = 'La réservation a expiré. Relancez la correction avec une nouvelle demande.';
  end if;
  return public.begin_verified_bank_statement_correction_internal(p_protected_person_id, p_financial_account_id,
    p_statement_id, p_expected_active_revision, p_client_request_id, p_reason, p_file_name, p_file_size, p_sha256);
end;
$$;
revoke all on function public.begin_bank_statement_document_correction(uuid,uuid,uuid,bigint,uuid,text,text,bigint,text)
  from public,anon,authenticated,service_role;
grant execute on function public.begin_bank_statement_document_correction(uuid,uuid,uuid,bigint,uuid,text,text,bigint,text) to authenticated;

create function public.reconcile_expired_bank_statement_corrections(p_limit integer default 20)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  correction public.bank_statement_document_corrections%rowtype;
  retired integer := 0;
begin
  for correction in
    select c.* from public.bank_statement_document_corrections c
    where c.created_at + interval '30 minutes' <= clock_timestamp()
      and (c.state = 'reserved' or (c.state = 'cancelled' and exists (
        select 1 from storage.objects o where o.bucket_id = 'bank-statements' and o.name = c.proposed_storage_path
      )))
      and not exists (select 1 from public.bank_statement_document_versions v where v.storage_path = c.proposed_storage_path)
    order by c.created_at limit least(greatest(coalesce(p_limit,20),1),100) for update of c skip locked
  loop
    update public.bank_statement_document_corrections
    set state = 'cancelled', row_revision = row_revision + 1, completed_at = clock_timestamp(),
      last_activity_at = clock_timestamp()
    where id = correction.id and state = 'reserved';
    perform public.queue_bank_statement_file_retirement(correction.bank_statement_id, correction.proposed_storage_path,
      'unpublished');
    retired := retired + 1;
  end loop;
  return retired;
end;
$$;
revoke all on function public.reconcile_expired_bank_statement_corrections(integer) from public,anon,authenticated,service_role;
grant execute on function public.reconcile_expired_bank_statement_corrections(integer) to service_role;
