alter table public.transaction_proof_upload_verifications
  drop constraint transaction_proof_upload_verifications_operation_id_fkey,
  add constraint transaction_proof_upload_verifications_operation_id_fkey
    foreign key (operation_id) references public.transaction_proof_version_reservations(operation_id) on delete cascade;

-- A cleanup worker may repeat this operation after a late upload. It must
-- remove the returned object via Storage, never by deleting its catalog row.
create function public.reconcile_expired_transaction_proof_uploads(p_limit int default 20)
returns table(storage_path text, object_id uuid, object_version text)
language plpgsql security definer set search_path = '' as $$
declare candidate record;
  batch_size int := least(100,greatest(1,coalesce(p_limit,20)));
begin
  for candidate in
    select op.id from public.document_operations op
    join public.transaction_proof_version_reservations r on r.operation_id=op.id
    where r.state='reserved' and op.state='reserved' and r.expires_at<=statement_timestamp()
    order by r.expires_at,op.id limit batch_size for update of op skip locked
  loop
    update public.transaction_proof_version_reservations r
      set state='cancelled' where r.operation_id=candidate.id and r.state='reserved';
    if found then
      perform public.transition_document_operation(candidate.id,'reserved','cancelled');
    end if;
  end loop;

  return query select r.storage_path,o.id,o.version from public.transaction_proof_version_reservations r
    join public.document_operations op on op.id=r.operation_id
    join storage.objects o on o.bucket_id='transaction-proofs' and o.name=r.storage_path
    where r.state='cancelled' and op.state='cancelled' and r.expires_at<=statement_timestamp()
      and not exists (select 1 from public.transaction_proof_versions v where v.storage_path=r.storage_path)
      and not exists (select 1 from public.transaction_documents d where d.storage_path=r.storage_path)
      and not exists (select 1 from public.transaction_document_history h where h.storage_path=r.storage_path)
    order by r.expires_at,r.operation_id limit batch_size;
end;
$$;
revoke all on function public.reconcile_expired_transaction_proof_uploads(int) from public, anon, authenticated, service_role;
grant execute on function public.reconcile_expired_transaction_proof_uploads(int) to service_role;
