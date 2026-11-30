create table public.expense_proof_uploads (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid not null,
  -- Keep the technical receipt available for candidate cleanup after dossier deletion.
  person_id uuid not null,
  request_id uuid not null,
  transaction_id uuid not null unique default gen_random_uuid(),
  document_id uuid not null unique default gen_random_uuid(),
  version_id uuid not null unique default gen_random_uuid(),
  intent jsonb not null,
  mime_type text not null check (mime_type in ('application/pdf','image/jpeg','image/png')),
  file_size bigint not null check (file_size between 1 and 10485760),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null default (clock_timestamp()+interval '30 minutes'),
  state text not null default 'reserved' check (state in ('reserved','published','cancelled')),
  storage_object_id uuid,
  storage_object_version text,
  unique(actor_id,request_id)
);
alter table public.expense_proof_uploads enable row level security;
revoke all on public.expense_proof_uploads from public,anon,authenticated,service_role;

create function public.expense_proof_upload_path(d public.expense_proof_uploads)
returns text language sql immutable set search_path = '' as $$
  select public.build_transaction_proof_version_path(d.person_id,d.transaction_id,d.document_id,d.version_id);
$$;
revoke all on function public.expense_proof_upload_path(public.expense_proof_uploads) from public,anon,authenticated,service_role;

create function public.can_upload_expense_proof_candidate(p_path text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.expense_proof_uploads d
    where d.actor_id=auth.uid() and d.state='reserved' and d.expires_at>statement_timestamp()
      and public.expense_proof_upload_path(d)=p_path and public.can_manage_protected_person(d.person_id));
$$;
revoke all on function public.can_upload_expense_proof_candidate(text) from public,anon,authenticated,service_role;
grant execute on function public.can_upload_expense_proof_candidate(text) to authenticated;

alter policy transaction_proofs_require_reserved_insert on storage.objects
with check (bucket_id <> 'transaction-proofs' or public.can_upload_reserved_transaction_proof_version(bucket_id,name)
  or public.can_upload_expense_proof_candidate(name));
alter policy transaction_proofs_upload_deadline on storage.objects
with check (bucket_id <> 'transaction-proofs' or public.transaction_proof_upload_live(name)
  or public.can_upload_expense_proof_candidate(name));
create policy expense_proof_candidate_insert on storage.objects for insert to authenticated
with check (bucket_id='transaction-proofs' and owner_id=auth.uid()::text and public.can_upload_expense_proof_candidate(name));

create function public.reserve_expense_proof_upload(p_person uuid,p_request uuid,p_intent jsonb,p_mime text,p_size bigint,p_sha text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare draft public.expense_proof_uploads%rowtype;
begin
  perform public.assert_document_operation_opening_access(p_person);
  if jsonb_typeof(p_intent) is distinct from 'object' or octet_length(p_intent::text)>4096
     or not exists(select 1 from public.financial_accounts a where a.protected_person_id=p_person and a.id=(p_intent->>'financialAccountId')::uuid) then
    raise exception using errcode='22023',message='Métadonnées de la dépense invalides.';
  end if;
  insert into public.expense_proof_uploads(actor_id,person_id,request_id,intent,mime_type,file_size,sha256)
    values(auth.uid(),p_person,p_request,p_intent,p_mime,p_size,p_sha) on conflict(actor_id,request_id) do nothing;
  select * into strict draft from public.expense_proof_uploads where actor_id=auth.uid() and request_id=p_request for update;
  if (draft.person_id,draft.intent,draft.mime_type,draft.file_size,draft.sha256) is distinct from (p_person,p_intent,p_mime,p_size,p_sha) then
    raise exception using errcode='22023',message='La demande est déjà associée à une autre dépense ou à un autre fichier.';
  end if;
  if draft.state='cancelled' or (draft.state='reserved' and draft.expires_at<=clock_timestamp()) then
    raise exception using errcode='55000',message='La réservation du justificatif a expiré.';
  end if;
  return jsonb_build_object('reservationId',draft.id,'published',draft.state='published','storagePath',
    case when draft.state='reserved' then public.expense_proof_upload_path(draft) end);
end;
$$;
revoke all on function public.reserve_expense_proof_upload(uuid,uuid,jsonb,text,bigint,text) from public,anon,authenticated,service_role;
grant execute on function public.reserve_expense_proof_upload(uuid,uuid,jsonb,text,bigint,text) to authenticated;

create function public.get_expense_proof_upload(p_person uuid,p_draft uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare draft public.expense_proof_uploads%rowtype;
begin
  perform public.assert_document_operation_opening_access(p_person);
  select * into strict draft from public.expense_proof_uploads where actor_id=auth.uid() and person_id=p_person and id=p_draft;
  return jsonb_build_object('state',draft.state,'expiresAt',draft.expires_at,'storagePath',public.expense_proof_upload_path(draft),
    'intent',draft.intent,'mime',draft.mime_type,'size',draft.file_size,'sha256',draft.sha256);
end;
$$;
revoke all on function public.get_expense_proof_upload(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.get_expense_proof_upload(uuid,uuid) to authenticated;

create function public.attest_expense_proof_upload(p_draft uuid,p_actor uuid,p_object uuid,p_version text,p_mime text,p_size bigint,p_sha text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.expense_proof_uploads d set storage_object_id=p_object,storage_object_version=p_version
  where d.id=p_draft and d.actor_id=p_actor and d.state='reserved' and d.expires_at>clock_timestamp()
    and (d.mime_type,d.file_size,d.sha256)=(p_mime,p_size,p_sha)
    and (d.storage_object_id is null or (d.storage_object_id,d.storage_object_version)=(p_object,p_version))
    and exists(select 1 from storage.objects o where o.bucket_id='transaction-proofs' and o.name=public.expense_proof_upload_path(d)
      and o.id=p_object and o.version=p_version and o.metadata->>'size'=p_size::text and o.metadata->>'mimetype'=p_mime);
  return found;
end;
$$;
revoke all on function public.attest_expense_proof_upload(uuid,uuid,uuid,text,text,bigint,text) from public,anon,authenticated,service_role;
grant execute on function public.attest_expense_proof_upload(uuid,uuid,uuid,text,text,bigint,text) to service_role;

create function public.create_financial_transaction_at_id(
  p_protected_person_id uuid, p_financial_account_id uuid, p_transaction_date date,
  p_transaction_type text, p_label text, p_amount numeric, p_category_id uuid,
  p_official_category_id uuid, p_classification_precision text, p_comment text,
  p_request_id uuid, p_fixed_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor_id uuid := auth.uid(); request_row public.financial_operation_requests%rowtype;
  intent jsonb; transaction_row public.transactions%rowtype; account_person_id uuid;
begin
  intent := jsonb_build_object('account',p_financial_account_id,'date',p_transaction_date,'type',p_transaction_type,
    'label',p_label,'amount',p_amount,'category',p_category_id,'officialCategory',p_official_category_id,
    'precision',p_classification_precision,'comment',p_comment);
  if actor_id is null or not public.can_manage_protected_person(p_protected_person_id) then
    raise exception using errcode = '42501', message = 'Dossier introuvable ou accès refusé.';
  end if;
  request_row := public.claim_financial_operation_request(actor_id,p_request_id,p_protected_person_id,'transaction_create',intent);
  if request_row.completed_at is not null then
    return jsonb_build_object('id',request_row.result_entity_id,'revision',request_row.result_revision,'replayed',true);
  end if;
  if p_transaction_type not in ('income','expense') then
    raise exception using errcode = '22023', message = 'Le type d’opération est invalide.';
  end if;
  if p_transaction_date > current_date then
    raise exception using errcode = '22007', message = 'La date d’une opération réelle ne peut pas être future.';
  end if;
  select protected_person_id into account_person_id from public.financial_accounts where id=p_financial_account_id;
  if account_person_id is distinct from p_protected_person_id then
    raise exception using errcode = '23503', message = 'Compte introuvable dans ce dossier.';
  end if;
  insert into public.transactions(
    id,financial_account_id,transaction_date,transaction_type,label,amount,category_id,
    accounting_nature,official_category_id,classification_precision,comment
  ) values (
    coalesce(p_fixed_id,gen_random_uuid()),p_financial_account_id,p_transaction_date,p_transaction_type,btrim(p_label),p_amount,p_category_id,
    'ordinary',p_official_category_id,nullif(btrim(p_classification_precision),''),nullif(btrim(p_comment),'')
  ) returning * into transaction_row;
  perform public.complete_financial_operation_request(actor_id,p_request_id,'transaction',transaction_row.id,transaction_row.revision);
  return jsonb_build_object('id',transaction_row.id,'revision',transaction_row.revision,'replayed',false);
end;
$$;
revoke all on function public.create_financial_transaction_at_id(uuid,uuid,date,text,text,numeric,uuid,uuid,text,text,uuid,uuid) from public,anon,authenticated,service_role;

create or replace function public.create_financial_transaction(
  p_protected_person_id uuid, p_financial_account_id uuid, p_transaction_date date,
  p_transaction_type text, p_label text, p_amount numeric, p_category_id uuid,
  p_official_category_id uuid, p_classification_precision text, p_comment text, p_request_id uuid
) returns jsonb language sql security definer set search_path = '' as $$
  select public.create_financial_transaction_at_id(p_protected_person_id,p_financial_account_id,p_transaction_date,
    p_transaction_type,p_label,p_amount,p_category_id,p_official_category_id,p_classification_precision,p_comment,p_request_id,null);
$$;

create function public.publish_expense_proof_upload(p_person uuid,p_draft uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  d public.expense_proof_uploads%rowtype;
  tx public.transactions%rowtype;
  assignment public.proof_reference_assignments%rowtype;
  v_operation uuid := gen_random_uuid();
  v_target uuid := gen_random_uuid();
  v_path text;
  v_filename text;
  v_target_signature jsonb;
  v_result jsonb;
  v_date date;
begin
  perform public.assert_document_operation_opening_access(p_person);
  select * into strict d from public.expense_proof_uploads
    where id=p_draft and person_id=p_person and actor_id=auth.uid() for update;
  if d.state='published' then return jsonb_build_object('published',true,'transactionId',d.transaction_id); end if;
  if d.state<>'reserved' or d.expires_at<=clock_timestamp() or d.storage_object_id is null then
    raise exception using errcode='55000',message='Le justificatif a expiré ou n’a pas été vérifié.';
  end if;
  v_path:=public.expense_proof_upload_path(d);
  perform 1 from storage.objects o where o.bucket_id='transaction-proofs' and o.name=v_path
    and o.id=d.storage_object_id and o.version=d.storage_object_version for share;
  if not found then raise exception using errcode='P4S04',message='Le justificatif vérifié a changé.'; end if;

  v_date:=(d.intent->>'transactionDate')::date;
  perform 1 from public.financial_accounts a where a.id=(d.intent->>'financialAccountId')::uuid
    and a.protected_person_id=p_person and a.account_type not in ('life_insurance','other_investment','securities_account')
    and v_date>=a.initial_balance_date and (a.opening_date is null or v_date>=a.opening_date)
    and (a.closing_date is null or v_date<=a.closing_date) for share;
  if not found then raise exception using errcode='22023',message='Date ou compte incompatible avec la dépense.'; end if;

  v_result:=public.create_financial_transaction_at_id(p_person,(d.intent->>'financialAccountId')::uuid,v_date,'expense',
    d.intent->>'label',(d.intent->>'amount')::numeric,(d.intent->>'resolvedCategoryId')::uuid,
    (d.intent->>'officialCategoryId')::uuid,d.intent->>'resolvedPrecision',d.intent->>'comment',d.request_id,d.transaction_id);
  if (v_result->>'id')::uuid is distinct from d.transaction_id then
    raise exception using errcode='23505',message='Cette demande a déjà servi à créer une autre opération.';
  end if;
  select * into strict tx from public.transactions where id=d.transaction_id;
  select * into strict assignment from public.proof_reference_assignments a
    where a.transaction_id=tx.id and a.ended_at is null for update;

  -- The draft reserved a fresh canonical path before the transaction existed.
  -- Materialize that reservation in the existing audited DOC2 engine now.
  v_target_signature:=jsonb_build_array(jsonb_build_object('ordinal',1,'bucket_id','transaction-proofs',
    'object_path',v_path,'target_role','destination','forward_action','insert','compensation_action','delete','expected_exists',false));
  insert into public.document_operations(id,protected_person_id,initiated_by,initiator_subject_id,workflow,
    business_entity_type,business_entity_id,client_request_id,target_signature)
  values(v_operation,p_person,d.actor_id,d.actor_id,'transaction_proof_create','transaction',tx.id,d.request_id,v_target_signature);
  insert into public.document_operation_targets(id,operation_id,ordinal,bucket_id,object_path,target_role,
    forward_action,compensation_action,expected_exists)
  values(v_target,v_operation,1,'transaction-proofs',v_path,'destination','insert','delete',false);
  insert into public.document_object_locks(bucket_id,object_path,target_id,operation_id)
  values('transaction-proofs',v_path,v_target,v_operation);
  perform public.append_document_operation_event(v_operation,null,'reserved','success',null);

  insert into public.transaction_proof_version_reservations(operation_id,protected_person_id,transaction_id,intent,
    proof_document_id,proof_version_id,expense_reference_assignment_id,proof_reference,version_number,
    storage_path,expected_transaction_revision,created_by,expires_at,transport_file)
  values(v_operation,p_person,tx.id,'create',d.document_id,d.version_id,assignment.id,assignment.proof_reference,1,
    v_path,tx.revision,d.actor_id,d.expires_at,jsonb_build_object('mime',d.mime_type,'size',d.file_size,'sha256',d.sha256));
  if not public.record_transaction_proof_upload_verification(v_operation,d.actor_id,1,d.storage_object_id,
      d.storage_object_version,d.mime_type,d.file_size,d.sha256) then
    raise exception using errcode='P4S04',message='La vérification serveur du justificatif a changé.';
  end if;
  v_filename:=assignment.proof_reference || ' - ' || left(regexp_replace(tx.label,'[^[:alnum:] ._—-]',' ','g'),90) ||
    case d.mime_type when 'application/pdf' then '.pdf' when 'image/jpeg' then '.jpg' else '.png' end;
  perform public.finalize_transaction_proof_version(v_operation,1,v_filename,d.mime_type,d.file_size,d.sha256,d.storage_object_id);
  update public.expense_proof_uploads set state='published' where id=d.id;
  return jsonb_build_object('published',true,'transactionId',tx.id);
end;
$$;
revoke all on function public.publish_expense_proof_upload(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.publish_expense_proof_upload(uuid,uuid) to authenticated;

create function public.reconcile_expired_expense_proof_uploads(p_limit integer default 20)
returns table(storage_path text,object_id uuid,object_version text)
language plpgsql security definer set search_path = '' as $$
declare v_limit integer:=least(100,greatest(1,coalesce(p_limit,20)));
begin
  update public.expense_proof_uploads d set state='cancelled'
    where d.id in (select candidate.id from public.expense_proof_uploads candidate
      where candidate.state='reserved' and candidate.expires_at<=statement_timestamp()
      order by candidate.expires_at,candidate.id limit v_limit for update skip locked);
  return query select o.name,o.id,o.version from public.expense_proof_uploads d
    join storage.objects o on o.bucket_id='transaction-proofs' and o.name=public.expense_proof_upload_path(d)
    where d.state='cancelled' and not exists(select 1 from public.transaction_proof_versions v where v.storage_path=o.name)
      and not exists(select 1 from public.transaction_documents t where t.storage_path=o.name)
      and not exists(select 1 from public.transaction_document_history h where h.storage_path=o.name)
    order by d.expires_at,d.id limit v_limit;
end;
$$;
revoke all on function public.reconcile_expired_expense_proof_uploads(integer) from public,anon,authenticated,service_role;
grant execute on function public.reconcile_expired_expense_proof_uploads(integer) to service_role;
