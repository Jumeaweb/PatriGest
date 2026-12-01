alter table public.transaction_proof_replacement_retirements
  add column started_at timestamptz;

-- Serialize new references with retirement and preserve all existing references.
create function public.reject_retired_transaction_proof_reference()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if (new.proof_version_id, new.storage_path) is not distinct from (old.proof_version_id, old.storage_path) then
      return new;
    end if;
  end if;
  perform 1 from public.transaction_proof_versions v
    where v.id = new.proof_version_id or v.storage_path = new.storage_path
    order by v.id for share;
  if exists (
    select 1 from public.transaction_proof_versions v
    where (v.id = new.proof_version_id or v.storage_path = new.storage_path)
      and v.lifecycle_state in ('superseded_pending_deletion', 'deleted')
  ) then
    raise exception using errcode = 'P4S05', message = 'Cette version de justificatif est en retrait.';
  end if;
  return new;
end;
$$;
revoke all on function public.reject_retired_transaction_proof_reference() from public, anon, authenticated, service_role;

create trigger transaction_documents_reject_retired_version
  before insert or update of proof_version_id, storage_path on public.transaction_documents
  for each row execute function public.reject_retired_transaction_proof_reference();
create trigger transaction_document_history_reject_retired_version
  before insert or update of proof_version_id, storage_path on public.transaction_document_history
  for each row execute function public.reject_retired_transaction_proof_reference();

create function public.reconcile_transaction_proof_retirement(
  p_protected_person_id uuid, p_id uuid, p_by_operation boolean, p_confirm boolean
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  retirement public.transaction_proof_replacement_retirements%rowtype;
  old_version public.transaction_proof_versions%rowtype;
  document public.transaction_proof_documents%rowtype;
  expected_path text;
  object_count bigint;
  matching_count bigint;
begin
  if p_id is null or p_protected_person_id is null or p_by_operation is null or p_confirm is null then
    raise exception using errcode = '22023', message = 'Cible de retrait invalide.';
  end if;
  begin
    select r.* into strict retirement
    from public.transaction_proof_replacement_retirements r
    join public.transaction_proof_documents d on d.id = r.proof_document_id
    join public.document_operations op on op.id = r.operation_id
      and op.protected_person_id = d.protected_person_id and op.business_entity_id = d.transaction_id
      and op.business_entity_type = 'transaction' and op.workflow = 'transaction_proof_replace' and op.state = 'completed'
    join public.transaction_proof_version_reservations res on res.operation_id = op.id
      and res.proof_document_id = d.id and res.proof_version_id = r.replacement_version_id and res.state = 'completed'
    where d.protected_person_id = p_protected_person_id
      and ((p_by_operation and r.operation_id = p_id) or (not p_by_operation and r.id = p_id))
    for update of r;
  exception when no_data_found then
    if p_by_operation and exists (
      select 1 from public.document_operations op where op.id = p_id and op.protected_person_id = p_protected_person_id
        and op.workflow = 'transaction_proof_create' and op.state = 'completed'
    ) then return jsonb_build_object('state', 'completed'); end if;
    raise exception using errcode = 'P4S05', message = 'Fiche de retrait introuvable.';
  end;
  select * into strict document from public.transaction_proof_documents where id = retirement.proof_document_id;
  select v.* into strict old_version from public.transaction_proof_versions v
    where v.id = retirement.superseded_version_id and v.proof_document_id = document.id
    for update;
  if retirement.state = 'completed' and old_version.lifecycle_state = 'deleted' then
    return jsonb_build_object('state', 'completed');
  end if;

  expected_path := case old_version.path_kind when 'legacy' then
    'protected-persons/' || document.protected_person_id || '/transactions/' || document.transaction_id || '/proof'
  else public.build_transaction_proof_version_path(document.protected_person_id, document.transaction_id, document.id, old_version.id) end;
  if retirement.state <> 'pending_secure_deletion'
     or old_version.lifecycle_state <> 'superseded_pending_deletion'
     or old_version.replacement_operation_id is distinct from retirement.operation_id
     or old_version.storage_path <> expected_path or old_version.storage_object_id is null
     or nullif(btrim(old_version.storage_object_version), '') is null
     or not exists (select 1 from public.transaction_proof_versions v
       where v.id = retirement.replacement_version_id and v.proof_document_id = document.id
         and v.version_number > old_version.version_number)
     or exists (select 1 from public.transaction_documents x
       where x.proof_version_id = old_version.id or x.storage_path = expected_path)
     or exists (select 1 from public.transaction_document_history x
       where x.proof_version_id = old_version.id or x.storage_path = expected_path)
     or exists (select 1 from public.document_object_locks l
       where l.bucket_id = 'transaction-proofs' and l.object_path = expected_path)
     or exists (select 1 from public.document_operation_backups b
       where b.original_bucket_id = 'transaction-proofs' and b.original_object_path = expected_path
         and b.state in ('upload_pending', 'verified', 'attention_required')) then
    raise exception using errcode = 'P4S05', message = 'Cette version doit être conservée ou son retrait est incohérent.';
  end if;

  select count(*), count(*) filter (where o.id = old_version.storage_object_id and o.version = old_version.storage_object_version)
  into object_count, matching_count
  from storage.objects o where o.bucket_id = 'transaction-proofs' and o.name = expected_path;
  if object_count <> matching_count or object_count > 1 then
    raise exception using errcode = 'P4S04', message = 'L’identité Storage de la version a changé.';
  end if;
  if p_confirm then
    if retirement.started_at is null or object_count <> 0 then
      raise exception using errcode = 'P4S04', message = 'Le retrait Storage ne peut pas être confirmé.';
    end if;
    update public.transaction_proof_versions set lifecycle_state = 'deleted', availability_status = 'missing'
      where id = old_version.id;
    update public.transaction_proof_replacement_retirements
      set state = 'completed', completed_at = clock_timestamp() where id = retirement.id;
    return jsonb_build_object('state', 'completed');
  end if;

  if retirement.started_at is null then
    if object_count = 0 then
      raise exception using errcode = 'P4S04', message = 'Le fichier est absent avant le début du retrait.';
    end if;
    update public.transaction_proof_replacement_retirements set started_at = clock_timestamp() where id = retirement.id;
  end if;
  return jsonb_build_object('state', case when object_count = 0 then 'absent' else 'ready' end,
    'path', expected_path, 'objectId', old_version.storage_object_id, 'version', old_version.storage_object_version);
end;
$$;
revoke all on function public.reconcile_transaction_proof_retirement(uuid, uuid, boolean, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.reconcile_transaction_proof_retirement(uuid, uuid, boolean, boolean) to service_role;
