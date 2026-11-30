alter table public.transaction_proof_version_reservations
  add column expires_at timestamptz,
  add column transport_file jsonb;
alter table public.transaction_proof_version_reservations
  alter column expires_at set default (clock_timestamp() + interval '30 minutes');

create table public.transaction_proof_upload_verifications (
  operation_id uuid primary key references public.transaction_proof_version_reservations(operation_id),
  actor_id uuid not null,
  operation_revision bigint not null,
  transaction_revision bigint not null,
  storage_object_id uuid not null,
  storage_object_version text not null,
  mime_type text not null check (mime_type in ('application/pdf','image/jpeg','image/png')),
  file_size bigint not null check (file_size between 1 and 10485760),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  verified_at timestamptz not null default clock_timestamp()
);
alter table public.transaction_proof_upload_verifications enable row level security;
revoke all on public.transaction_proof_upload_verifications from public, anon, authenticated, service_role;

create function public.transaction_proof_upload_live(p_path text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.transaction_proof_version_reservations r
    join public.document_operations o on o.id=r.operation_id
    where r.storage_path=p_path and r.state='reserved' and o.initiator_subject_id=auth.uid()
      and (r.expires_at is null or r.expires_at > statement_timestamp()));
$$;
revoke all on function public.transaction_proof_upload_live(text) from public, anon, authenticated, service_role;
grant execute on function public.transaction_proof_upload_live(text) to authenticated;

create policy transaction_proofs_upload_deadline on storage.objects as restrictive for insert to authenticated
with check (bucket_id <> 'transaction-proofs' or public.transaction_proof_upload_live(name));
create policy transaction_proofs_no_browser_update on storage.objects as restrictive for update to authenticated
using (bucket_id <> 'transaction-proofs') with check (bucket_id <> 'transaction-proofs');
create policy transaction_proofs_no_browser_delete on storage.objects as restrictive for delete to authenticated
using (bucket_id <> 'transaction-proofs');

create function public.get_transaction_proof_upload(p_person uuid, p_transaction uuid, p_operation uuid, p_file jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.transaction_proof_version_reservations%rowtype;
  op public.document_operations%rowtype;
begin
  perform public.assert_document_operation_opening_access(p_person);
  select * into op from public.document_operations where id=p_operation for update;
  select * into r from public.transaction_proof_version_reservations where operation_id=p_operation for update;
  if r.operation_id is null or r.protected_person_id<>p_person or r.transaction_id<>p_transaction
     or op.initiator_subject_id is distinct from auth.uid() or op.initiator_kind<>'user' then
    raise exception using errcode='42501',message='Réservation de justificatif introuvable.';
  end if;
  if p_file is not null then
    if jsonb_typeof(p_file)<>'object' or coalesce(p_file->>'size','') !~ '^[1-9][0-9]{0,7}$'
       or (p_file->>'size')::bigint>10485760 or coalesce(p_file->>'sha256','') !~ '^[0-9a-f]{64}$'
       or coalesce(p_file->>'mime','') not in ('application/pdf','image/jpeg','image/png') then
      raise exception using errcode='22023',message='Métadonnées du candidat invalides.';
    end if;
    if r.transport_file is not null and r.transport_file is distinct from p_file then
      raise exception using errcode='22023',message='La demande est déjà associée à un autre fichier.';
    end if;
    if r.transport_file is null and r.state='reserved' then
      if r.expires_at is not null and r.expires_at<=clock_timestamp() then
        raise exception using errcode='55000',message='La réservation du justificatif a expiré.';
      end if;
      update public.transaction_proof_version_reservations set transport_file=p_file where operation_id=p_operation;
      r.transport_file := p_file;
    end if;
  end if;
  return jsonb_build_object('state',r.state,'storagePath',r.storage_path,'operationRevision',op.row_revision,
    'expiresAt',r.expires_at,'file',r.transport_file);
end;
$$;
revoke all on function public.get_transaction_proof_upload(uuid,uuid,uuid,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.get_transaction_proof_upload(uuid,uuid,uuid,jsonb) to authenticated;

-- Called only by a server that downloaded and hashed the candidate bytes.
create function public.record_transaction_proof_upload_verification(
  p_operation uuid, p_actor uuid, p_revision bigint, p_object uuid, p_version text,
  p_mime text, p_size bigint, p_sha256 text
) returns boolean language plpgsql security definer set search_path = '' as $$
declare r public.transaction_proof_version_reservations%rowtype;
  op public.document_operations%rowtype;
begin
  select * into op from public.document_operations where id=p_operation for update;
  select * into r from public.transaction_proof_version_reservations where operation_id=p_operation for update;
  if r.operation_id is null or r.state<>'reserved' or op.state<>'reserved'
     or p_actor is null or op.initiator_subject_id is distinct from p_actor or op.initiator_kind<>'user'
     or op.row_revision is distinct from p_revision or (r.expires_at is not null and r.expires_at<=clock_timestamp())
     or (r.transport_file is not null and r.transport_file is distinct from jsonb_build_object('mime',p_mime,'size',p_size,'sha256',p_sha256)) then
    return false;
  end if;
  perform 1 from storage.objects o where o.bucket_id='transaction-proofs' and o.name=r.storage_path
    and o.id=p_object and o.version=p_version and o.metadata->>'size'=p_size::text and o.metadata->>'mimetype'=p_mime for share;
  if not found then return false; end if;
  insert into public.transaction_proof_upload_verifications(operation_id,actor_id,operation_revision,
    transaction_revision,storage_object_id,storage_object_version,mime_type,file_size,sha256)
    values(p_operation,p_actor,p_revision,r.expected_transaction_revision,p_object,p_version,p_mime,p_size,p_sha256)
  on conflict (operation_id) do nothing;
  return exists (select 1 from public.transaction_proof_upload_verifications v where v.operation_id=p_operation
    and (v.actor_id,v.operation_revision,v.transaction_revision,v.storage_object_id,v.storage_object_version,v.mime_type,v.file_size,v.sha256)
       is not distinct from (p_actor,p_revision,r.expected_transaction_revision,p_object,p_version,p_mime,p_size,p_sha256));
end;
$$;
revoke all on function public.record_transaction_proof_upload_verification(uuid,uuid,bigint,uuid,text,text,bigint,text)
from public, anon, authenticated, service_role;
grant execute on function public.record_transaction_proof_upload_verification(uuid,uuid,bigint,uuid,text,text,bigint,text) to service_role;

-- Guard the actual publication, including callers of the historical RPC.
create function public.require_transaction_proof_upload_verification()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.path_kind <> 'versioned' or new.lifecycle_state <> 'current' then return new; end if;
  if not exists (
    select 1 from public.transaction_proof_version_reservations r
    join public.document_operations op on op.id=r.operation_id
    join public.transaction_proof_upload_verifications v on v.operation_id=r.operation_id
    where r.proof_version_id=new.id and r.storage_path=new.storage_path and r.proof_document_id=new.proof_document_id
      and r.state='reserved' and op.state='reserved'
      and (r.expires_at is null or r.expires_at>clock_timestamp())
      and v.actor_id=auth.uid() and v.actor_id=op.initiator_subject_id
      and v.operation_revision=op.row_revision and v.transaction_revision=r.expected_transaction_revision
      and v.storage_object_id=new.storage_object_id and v.storage_object_version=new.storage_object_version
      and v.mime_type=new.mime_type and v.file_size=new.file_size and v.sha256=new.sha256
  ) then
    raise exception using errcode='P4S04',message='Le justificatif ne possède pas de vérification serveur valide.';
  end if;
  return new;
end;
$$;
revoke all on function public.require_transaction_proof_upload_verification() from public, anon, authenticated, service_role;
create trigger transaction_proof_require_upload_verification before insert on public.transaction_proof_versions
for each row execute function public.require_transaction_proof_upload_verification();
