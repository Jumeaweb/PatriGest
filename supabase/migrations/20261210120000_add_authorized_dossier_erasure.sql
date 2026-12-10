create table billing_internal.dossier_erasure_jobs (
  id uuid primary key default gen_random_uuid(),
  dossier_id uuid unique,
  authorized_by uuid not null,
  reason text not null check (char_length(btrim(reason)) between 12 and 500),
  inventory_digest text not null,
  authorized_at timestamptz not null default clock_timestamp(),
  sealed_at timestamptz,
  completed_at timestamptz,
  audit_count bigint,
  audit_digest text,
  worker_token uuid,
  worker_until timestamptz,
  check ((worker_token is null) = (worker_until is null)),
  check ((completed_at is null) = (dossier_id is not null)),
  check (completed_at is null or sealed_at is not null)
);

create table billing_internal.dossier_erasure_objects (
  job_id uuid not null references billing_internal.dossier_erasure_jobs(id),
  bucket text not null,
  path text not null,
  object_id uuid not null,
  object_version text,
  primary key (job_id, bucket, path),
  unique (bucket, path)
);

alter table billing_internal.dossier_erasure_jobs enable row level security;
alter table billing_internal.dossier_erasure_objects enable row level security;
revoke all on billing_internal.dossier_erasure_jobs, billing_internal.dossier_erasure_objects
  from public, anon, authenticated, service_role;

alter table public.document_operations
  alter column protected_person_id drop not null,
  add column dossier_erasure_job_id uuid references billing_internal.dossier_erasure_jobs(id),
  add constraint document_operations_dossier_or_erasure
    check ((protected_person_id is null) <> (dossier_erasure_job_id is null));

alter table public.bank_statement_file_retirements
  add column dossier_erasure_job_id uuid references billing_internal.dossier_erasure_jobs(id);
alter table public.management_report_file_retirements
  add column dossier_erasure_job_id uuid references billing_internal.dossier_erasure_jobs(id);

-- Reuse the reviewed dependency graph and its check for external FK references.
-- Install a dossier-rooted variant and leave the account-purge function intact.
do $install$
declare original text; revised text;
begin
  original := pg_get_functiondef('billing_internal.collect_erasure_rows(uuid)'::regprocedure);
  if position('collect_erasure_rows(p_owner uuid)' in original) = 0 or position('d.owner_id=p_owner' in original) = 0 then
    raise exception 'Le point d’entrée du collecteur a changé.';
  end if;
  revised := replace(original, 'collect_erasure_rows(p_owner uuid)', 'collect_one_dossier_erasure_rows(p_dossier uuid)');
  revised := replace(revised, 'd.owner_id=p_owner', 'd.id=p_dossier');
  if position('p_owner' in revised) > 0 then raise exception 'Le collecteur dépend encore du propriétaire.'; end if;
  execute revised;
end;
$install$;

-- Derive object ownership from document references, independently of Storage uploader.
create function billing_internal.dossier_erasure_paths()
returns table(dossier_id uuid, bucket text, path text)
language sql stable set search_path = '' as $$
  select a.protected_person_id, 'bank-statements', b.storage_path
    from public.bank_statements b join public.financial_accounts a on a.id=b.financial_account_id
  union all
  select a.protected_person_id, 'bank-statements', v.storage_path
    from public.bank_statement_document_versions v join public.bank_statements b on b.id=v.bank_statement_id
    join public.financial_accounts a on a.id=b.financial_account_id
  union all
  select a.protected_person_id, 'bank-statements', c.proposed_storage_path
    from public.bank_statement_document_corrections c join public.bank_statements b on b.id=c.bank_statement_id
    join public.financial_accounts a on a.id=b.financial_account_id
  union all
  select t.person_id, 'bank-statements', t.storage_path from public.bank_statement_file_transitions t
  union all
  select m.protected_person_id, 'management-reports', d.storage_path
    from public.management_report_documents d join public.management_reports m on m.id=d.management_report_id
  union all
  select d.protected_person_id, 'transaction-proofs', v.storage_path
    from public.transaction_proof_versions v join public.transaction_proof_documents d on d.id=v.proof_document_id
  union all
  select a.protected_person_id, 'transaction-proofs', d.storage_path
    from public.transaction_documents d join public.transactions t on t.id=d.transaction_id
    join public.financial_accounts a on a.id=t.financial_account_id
  union all
  select r.protected_person_id, 'transaction-proofs', r.storage_path from public.transaction_proof_version_reservations r
  union all
  select b.protected_person_id, 'document-operation-backups', b.recovery_object_path from public.document_operation_backups b
  union all
  select o.protected_person_id, t.bucket_id, t.object_path from public.document_operation_targets t
    join public.document_operations o on o.id=t.operation_id where o.protected_person_id is not null;
$$;

create function billing_internal.lock_dossier_erasure(p_dossier uuid)
returns void language sql set search_path = '' as $$
  select pg_advisory_xact_lock(hashtextextended('dossier-erasure:' || p_dossier::text, 0));
$$;

create function billing_internal.require_dossier_erasure_administrator()
returns uuid language plpgsql stable set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_platform_admin() then
    raise exception using errcode='42501', message='Accès administrateur requis.';
  end if;
  return auth.uid();
end;
$$;

-- Coordinated with the SQL seal. No policy or deletion trigger is bypassed.
create function billing_internal.protect_sealed_dossier_erasure_storage()
returns trigger language plpgsql security definer set search_path = '' as $$
declare new_dossier uuid; old_dossier uuid; new_operation uuid; old_operation uuid;
begin
  if split_part(new.name,'/',1)='protected-persons'
    and split_part(new.name,'/',2) ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    new_dossier := split_part(new.name,'/',2)::uuid;
  end if;
  if tg_op='UPDATE' and split_part(old.name,'/',1)='protected-persons'
    and split_part(old.name,'/',2) ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    old_dossier := split_part(old.name,'/',2)::uuid;
  end if;
  if new.bucket_id='document-operation-backups' and new.name ~ '^operations/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/' then
    new_operation := split_part(new.name,'/',2)::uuid;
    select o.protected_person_id into new_dossier from public.document_operations o where o.id=new_operation;
  end if;
  if tg_op='UPDATE' and old.bucket_id='document-operation-backups'
    and old.name ~ '^operations/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/' then
    old_operation := split_part(old.name,'/',2)::uuid;
    select o.protected_person_id into old_dossier from public.document_operations o where o.id=old_operation;
  end if;
  -- Acquire only the relevant locks, in canonical order for moves between dossiers.
  perform billing_internal.lock_dossier_erasure(p.id)
  from (select distinct id from unnest(array[new_dossier,old_dossier]) u(id) where id is not null order by id) p;
  if exists(select from billing_internal.dossier_erasure_jobs j
            where j.dossier_id in (new_dossier,old_dossier) and j.sealed_at is not null)
     or exists(select from public.document_operations o where o.id in (new_operation,old_operation)
              and o.dossier_erasure_job_id is not null)
     or exists(select from billing_internal.dossier_erasure_objects o
               where (o.bucket,o.path)=(new.bucket_id,new.name)
                  or (tg_op='UPDATE' and (o.bucket,o.path)=(old.bucket_id,old.name))) then
    raise exception using errcode='55000', message='Un effacement documentaire est en cours.';
  end if;
  return new;
end;
$$;

create trigger dossier_erasure_protect_storage_writes
before insert or update on storage.objects for each row
execute function billing_internal.protect_sealed_dossier_erasure_storage();

create function billing_internal.dossier_erasure_inventory(p_dossier uuid)
returns jsonb language plpgsql set search_path = '' as $$
declare tx xid8 := pg_current_xact_id(); manifest jsonb; fingerprint text; row_count bigint;
begin
  perform billing_internal.lock_dossier_erasure(p_dossier);
  perform billing_internal.collect_one_dossier_erasure_rows(p_dossier);
  if not exists(select from billing_internal.erasure_rows r
                where r.transaction_id=tx and r.relation='public.protected_persons'::regclass) then
    raise exception 'Dossier introuvable.';
  end if;

  if exists(select from public.document_operations o where o.protected_person_id=p_dossier
    and o.state not in ('completed','compensated','cancelled','administratively_resolved'))
    or exists(select from public.bank_statement_file_transitions t where t.person_id=p_dossier and t.state='reserved' and t.expires_at>clock_timestamp())
    or exists(select from public.expense_proof_uploads t where t.person_id=p_dossier and t.expires_at>clock_timestamp()) then
    raise exception 'Une opération documentaire est encore active.';
  end if;

  -- Workflows with a different audit contract must be supported explicitly before erasure.
  if exists(select from billing_internal.erasure_rows r where r.transaction_id=tx and r.relation=any(array[
      'public.administrative_account_deletion_events'::regclass,
      'public.document_repair_events'::regclass,
      'public.document_repair_exceptional_events'::regclass,
      'public.document_storage_mutation_permit_events'::regclass,
      'public.transaction_changes'::regclass,
      'public.transfer_changes'::regclass,
      'public.property_event_changes'::regclass,
      'public.property_sale_price_corrections'::regclass,
      'public.property_archive_changes'::regclass,
      'public.protected_person_archive_changes'::regclass,
      'public.debt_status_changes'::regclass,
      'public.debt_balance_changes'::regclass,
      'public.transaction_document_history'::regclass
    ])) then
    raise exception 'Un autre journal d’audit exige une qualification dédiée.';
  end if;

  if exists(select from storage.objects o where
       (split_part(o.name,'/',1)='protected-persons' and split_part(o.name,'/',2)=p_dossier::text)
       and not exists(select from billing_internal.dossier_erasure_paths() p
                      where p.dossier_id=p_dossier and (p.bucket,p.path)=(o.bucket_id,o.name))) then
    raise exception 'Un objet du dossier est sans référence reconnue.';
  end if;

  if exists (
    select from billing_internal.erasure_rows r join public.bank_statement_file_retirements b on b.ctid=r.locator
    where r.transaction_id=tx and r.relation='public.bank_statement_file_retirements'::regclass
      and (b.removed_at is null or exists(select from storage.objects o where o.bucket_id='bank-statements' and o.name=b.storage_path))
  ) or exists (
    select from billing_internal.erasure_rows r join public.management_report_file_retirements m on m.ctid=r.locator
    where r.transaction_id=tx and r.relation='public.management_report_file_retirements'::regclass
      and (m.removed_at is null or exists(select from storage.objects o where o.bucket_id='management-reports' and o.name=m.storage_path))
  ) then raise exception 'Une fiche de retrait doit être clôturée avant l’effacement.'; end if;

  if exists(select from billing_internal.dossier_erasure_paths() p
      join billing_internal.dossier_erasure_paths() q on (q.bucket,q.path)=(p.bucket,p.path)
      where p.dossier_id=p_dossier and q.dossier_id is distinct from p_dossier) then
    raise exception 'Un objet est référencé hors dossier.';
  end if;

  if exists (
    select from (
      select 'bank-statements' as bucket,b.storage_path as path
      from public.bank_statements b join public.financial_accounts a on a.id=b.financial_account_id
      where a.protected_person_id=p_dossier and b.storage_path is not null
      union all
      select 'bank-statements',v.storage_path from public.bank_statement_document_versions v
      join public.bank_statements b on b.id=v.bank_statement_id join public.financial_accounts a on a.id=b.financial_account_id
      where a.protected_person_id=p_dossier
      union all
      select 'management-reports',d.storage_path from public.management_report_documents d
      join public.management_reports m on m.id=d.management_report_id where m.protected_person_id=p_dossier
      union all
      select 'transaction-proofs',v.storage_path from public.transaction_proof_versions v
      join public.transaction_proof_documents d on d.id=v.proof_document_id
      where d.protected_person_id=p_dossier and v.availability_status='available'
    ) required where not exists(select from storage.objects o where (o.bucket_id,o.name)=(required.bucket,required.path))
  ) then raise exception 'Un document publié est absent du catalogue Storage.'; end if;

  with owned as (
    select distinct p.bucket,p.path from billing_internal.dossier_erasure_paths() p where p.dossier_id=p_dossier
  ), locked as (
    select o.bucket_id as bucket,o.name as path,o.id,o.version,
           coalesce(o.is_versioned,false) or coalesce(o.is_delete_marker,false) or o.archived_at is not null
           or (o.bucket_id<>'document-operation-backups' and
              (split_part(o.name,'/',1),split_part(o.name,'/',2)) is distinct from ('protected-persons',p_dossier::text)) as invalid
    from storage.objects o join owned r on (r.bucket,r.path)=(o.bucket_id,o.name) for update of o
  )
  select coalesce(jsonb_agg(to_jsonb(l) order by l.bucket,l.path),'[]'::jsonb) into manifest from locked l;
  if exists(select from jsonb_to_recordset(manifest) as j(invalid boolean) where j.invalid) then
    raise exception 'Identité, chemin ou version native Storage incompatible.';
  end if;

  select count(*), encode(extensions.digest(coalesce(string_agg(
    r.relation::text||':'||encode(r.fingerprint,'hex'), ',' order by r.relation,r.fingerprint),''), 'sha256'),'hex')
  into row_count,fingerprint from billing_internal.erasure_rows r where r.transaction_id=tx;
  return jsonb_build_object('objects',manifest,'rows',row_count,'digest',
     encode(extensions.digest(fingerprint || manifest::text,'sha256'),'hex'));
end;
$$;

create function billing_internal.dossier_erasure_audit(p_dossier uuid,p_job uuid)
returns table(events bigint,digest text)
language sql stable set search_path = '' as $$
  select count(*), encode(extensions.digest(coalesce(jsonb_agg(
    jsonb_build_array(e.id,e.operation_id,e.target_id,e.sequence_number,e.event_type,e.outcome,e.actor_kind,e.occurred_at)
    order by e.operation_id,e.sequence_number),'[]'::jsonb)::text,'sha256'),'hex')
  from public.document_operation_events e join public.document_operations o on o.id=e.operation_id
  where o.protected_person_id=p_dossier or o.dossier_erasure_job_id=p_job;
$$;

-- Permit only this one transition out of a terminal operation, under the same
-- transaction-bound row guard used for the authorized business deletion.
do $install$
declare original text; revised text;
begin
  original := pg_get_functiondef('public.validate_document_operation_update()'::regprocedure);
  revised := regexp_replace(original,E'\nbegin\n',E'\nbegin\n'
    || E'  if new.dossier_erasure_job_id is distinct from old.dossier_erasure_job_id then\n'
    || E'    if old.dossier_erasure_job_id is null and new.protected_person_id is null\n'
    || E'       and new.state in (''completed'',''compensated'',''cancelled'',''administratively_resolved'')\n'
    || E'       and public.lifecycle_erasure_delete_guard(tg_relid,to_jsonb(old)) then return new; end if;\n'
    || E'    raise exception using errcode=''42501'', message=''Détachement documentaire non autorisé.'';\n'
    || E'  end if;\n','i');
  if revised=original then raise exception 'Le verrou de l’opération documentaire a changé.'; end if;
  execute revised;
end;
$install$;

create function billing_internal.freeze_erased_document_audit()
returns trigger language plpgsql security definer set search_path = '' as $$
declare operation uuid;
begin
  if tg_table_name='document_operations' then operation:=old.id; else operation:=old.operation_id; end if;
  if exists(select from public.document_operations o where o.id=operation and o.dossier_erasure_job_id is not null) then
    raise exception using errcode='42501', message='Le journal documentaire détaché est immuable.';
  end if;
  return case when tg_op='DELETE' then old else new end;
end;
$$;

create trigger dossier_erasure_freeze_operations before update or delete on public.document_operations
for each row execute function billing_internal.freeze_erased_document_audit();
create trigger dossier_erasure_freeze_targets before update or delete on public.document_operation_targets
for each row execute function billing_internal.freeze_erased_document_audit();
create trigger dossier_erasure_freeze_events before update or delete on public.document_operation_events
for each row execute function billing_internal.freeze_erased_document_audit();

create function billing_internal.freeze_erased_document_retirement()
returns trigger language plpgsql set search_path = '' as $$
begin
  if old.dossier_erasure_job_id is not null then
    raise exception using errcode='42501', message='La fiche de retrait détachée est immuable.';
  end if;
  return case when tg_op='DELETE' then old else new end;
end;
$$;
create trigger dossier_erasure_freeze_bank_retirement before update or delete on public.bank_statement_file_retirements
for each row execute function billing_internal.freeze_erased_document_retirement();
create trigger dossier_erasure_freeze_report_retirement before update or delete on public.management_report_file_retirements
for each row execute function billing_internal.freeze_erased_document_retirement();

create function public.authorize_dossier_erasure(p_dossier uuid,p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid:=billing_internal.require_dossier_erasure_administrator(); snapshot jsonb; job uuid;
begin
  if p_dossier is null or p_reason is null or char_length(btrim(p_reason)) not between 12 and 500 then
    raise exception using errcode='22023', message='Dossier et motif explicite requis.';
  end if;
  snapshot:=billing_internal.dossier_erasure_inventory(p_dossier);
  insert into billing_internal.dossier_erasure_jobs(dossier_id,authorized_by,reason,inventory_digest)
  values(p_dossier,actor,btrim(p_reason),snapshot->>'digest')
  on conflict(dossier_id) do update set authorized_by=excluded.authorized_by,reason=excluded.reason,
    inventory_digest=excluded.inventory_digest,authorized_at=clock_timestamp()
  where billing_internal.dossier_erasure_jobs.sealed_at is null
  returning id into job;
  if job is null then raise exception 'Un effacement est déjà scellé.'; end if;
  delete from billing_internal.erasure_rows r where r.transaction_id=pg_current_xact_id();
  return jsonb_build_object('job',job,'digest',snapshot->>'digest','rows',snapshot->'rows','objects',
    jsonb_array_length(snapshot->'objects'));
end;
$$;

create function public.seal_dossier_erasure(p_job uuid,p_reviewed_digest text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  actor uuid:=billing_internal.require_dossier_erasure_administrator();
  job billing_internal.dossier_erasure_jobs%rowtype;
  snapshot jsonb; audit_before record; audit_after record;
  tx xid8:=pg_current_xact_id();
begin
  select * into job from billing_internal.dossier_erasure_jobs j where j.id=p_job;
  if not found or job.authorized_by<>actor or p_reviewed_digest is distinct from job.inventory_digest then
    raise exception using errcode='42501', message='Autorisation d’effacement incompatible.';
  end if;
  if job.sealed_at is not null then return true; end if;
  perform billing_internal.lock_dossier_erasure(job.dossier_id);
  select * into job from billing_internal.dossier_erasure_jobs j where j.id=p_job for update;
  if job.authorized_by<>actor or p_reviewed_digest is distinct from job.inventory_digest then
    raise exception using errcode='42501', message='Autorisation d’effacement modifiée.';
  end if;
  if job.sealed_at is not null then return true; end if;
  if job.authorized_at<clock_timestamp()-interval '30 minutes' then raise exception 'Autorisation expirée.'; end if;
  snapshot:=billing_internal.dossier_erasure_inventory(job.dossier_id);
  if snapshot->>'digest' is distinct from p_reviewed_digest then raise exception 'Inventaire modifié depuis l’autorisation.'; end if;

  insert into billing_internal.dossier_erasure_objects(job_id,bucket,path,object_id,object_version)
  select p_job,x.bucket,x.path,x.id,x.version
  from jsonb_to_recordset(snapshot->'objects') as x(bucket text,path text,id uuid,version text);
  select * into audit_before from billing_internal.dossier_erasure_audit(job.dossier_id,null);
  update public.document_operation_events e set actor_id=null, observed_object_id=null,
    observed_object_version=null, observed_sha256=null, observed_size=null, safe_code=null
  from public.document_operations o where o.id=e.operation_id and o.protected_person_id=job.dossier_id;
  update public.document_operation_targets t set object_path='protected-persons/'||p_job::text||'/audit/'||t.id::text
  from public.document_operations o where o.id=t.operation_id and o.protected_person_id=job.dossier_id;
  update public.document_operations o set protected_person_id=null,dossier_erasure_job_id=p_job,
    initiated_by=null,initiator_subject_id=o.id,business_entity_id=o.id,client_request_id=o.id,target_signature='[]',
    safe_error_code=null,resolution_reason=null,resolution_by=null,resolution_at=null
  where o.protected_person_id=job.dossier_id;
  select * into audit_after from billing_internal.dossier_erasure_audit(null,p_job);
  if audit_before.events<>audit_after.events or audit_before.digest<>audit_after.digest then
    raise exception 'L’intégrité des événements d’audit a changé.';
  end if;
  update public.bank_statement_file_retirements b set dossier_erasure_job_id=p_job,
    storage_path='erasure-audit/'||p_job::text||'/'||b.storage_object_id::text,
    statement_id=b.storage_object_id,storage_object_version=null
  from billing_internal.erasure_rows r where r.transaction_id=tx
    and r.relation='public.bank_statement_file_retirements'::regclass and r.locator=b.ctid;
  update public.management_report_file_retirements m set dossier_erasure_job_id=p_job,
    storage_path='erasure-audit/'||p_job::text||'/'||m.storage_object_id::text,report_id=m.storage_object_id
  from billing_internal.erasure_rows r where r.transaction_id=tx
    and r.relation='public.management_report_file_retirements'::regclass and r.locator=m.ctid;
  delete from billing_internal.erasure_rows r where r.transaction_id=tx and r.relation=any(array[
    'public.document_operations'::regclass,'public.document_operation_targets'::regclass,'public.document_operation_events'::regclass,
    'public.bank_statement_file_retirements'::regclass,'public.management_report_file_retirements'::regclass
  ]);
  if exists(select from public.document_object_locks l join public.document_operations o on o.id=l.operation_id
            where o.dossier_erasure_job_id=p_job) then raise exception 'Une opération possède toujours un verrou documentaire.'; end if;
  perform billing_internal.delete_erasure_rows();
  set constraints all immediate;
  delete from billing_internal.erasure_rows r where r.transaction_id=tx;
  update billing_internal.dossier_erasure_jobs j set sealed_at=clock_timestamp(),
    audit_count=audit_before.events,audit_digest=audit_before.digest where j.id=p_job;
  return true;
end;
$$;

create function public.claim_dossier_erasure_storage(p_job uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare job billing_internal.dossier_erasure_jobs%rowtype;
begin
  select * into job from billing_internal.dossier_erasure_jobs j where j.id=p_job for update;
  if not found or job.sealed_at is null then raise exception 'Effacement non scellé.'; end if;
  if job.completed_at is not null then return jsonb_build_object('state','done'); end if;
  if job.worker_until>clock_timestamp() then return jsonb_build_object('state','busy'); end if;
  update billing_internal.dossier_erasure_jobs j set worker_token=gen_random_uuid(),worker_until=clock_timestamp()+interval '2 minutes'
  where j.id=p_job returning * into job;
  return jsonb_build_object('state','claimed','token',job.worker_token);
end;
$$;

create function public.list_dossier_erasure_storage(p_job uuid,p_token uuid)
returns table(bucket text,path text)
language plpgsql security definer set search_path = '' as $$
begin
  update billing_internal.dossier_erasure_jobs j set worker_until=clock_timestamp()+interval '2 minutes'
  where j.id=p_job and j.worker_token=p_token and j.worker_until>clock_timestamp() and j.completed_at is null;
  if not found then raise exception 'Le bail de retrait est perdu.'; end if;
  if exists(select from billing_internal.dossier_erasure_objects m join storage.objects o on (m.bucket,m.path)=(o.bucket_id,o.name)
      where m.job_id=p_job and (m.object_id<>o.id or m.object_version is distinct from o.version
        or o.archived_at is not null or coalesce(o.is_versioned,false) or coalesce(o.is_delete_marker,false))) then
    raise exception 'Un objet scellé a changé d’identité ou de version.';
  end if;
  return query select m.bucket,m.path from billing_internal.dossier_erasure_objects m
    join storage.objects o on (m.bucket,m.path)=(o.bucket_id,o.name)
    where m.job_id=p_job order by m.bucket,m.path limit 30;
end;
$$;

create function public.finish_dossier_erasure_storage(p_job uuid,p_token uuid,p_complete boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
declare job billing_internal.dossier_erasure_jobs%rowtype; actual record;
begin
  select * into job from billing_internal.dossier_erasure_jobs j where j.id=p_job and j.worker_token=p_token
    and j.worker_until>clock_timestamp() and j.completed_at is null for update;
  if not found then return false; end if;
  if p_complete is true then
    if exists(select from billing_internal.dossier_erasure_objects m join storage.objects o on (m.bucket,m.path)=(o.bucket_id,o.name)
        where m.job_id=p_job)
      or exists(select from storage.objects o
                where split_part(o.name,'/',1)='protected-persons' and split_part(o.name,'/',2)=job.dossier_id::text)
      or exists(select from public.protected_persons d where d.id=job.dossier_id) then return false; end if;
    select * into actual from billing_internal.dossier_erasure_audit(null,p_job);
    if actual.events<>job.audit_count or actual.digest<>job.audit_digest then raise exception 'Audit détaché incohérent.'; end if;
    delete from billing_internal.dossier_erasure_objects m where m.job_id=p_job;
    update billing_internal.dossier_erasure_jobs j set completed_at=clock_timestamp(),dossier_id=null,
      worker_token=null,worker_until=null where j.id=p_job;
  else
    update billing_internal.dossier_erasure_jobs j set worker_token=null,worker_until=null where j.id=p_job;
  end if;
  return true;
end;
$$;

revoke all on function billing_internal.collect_one_dossier_erasure_rows(uuid),
  billing_internal.dossier_erasure_paths(),billing_internal.lock_dossier_erasure(uuid),
  billing_internal.require_dossier_erasure_administrator(),billing_internal.protect_sealed_dossier_erasure_storage(),
  billing_internal.dossier_erasure_inventory(uuid),billing_internal.dossier_erasure_audit(uuid,uuid),
  billing_internal.freeze_erased_document_audit(),billing_internal.freeze_erased_document_retirement()
from public,anon,authenticated,service_role;
revoke all on function public.authorize_dossier_erasure(uuid,text),public.seal_dossier_erasure(uuid,text),
  public.claim_dossier_erasure_storage(uuid),public.list_dossier_erasure_storage(uuid,uuid),
  public.finish_dossier_erasure_storage(uuid,uuid,boolean)
from public,anon,authenticated,service_role;
grant execute on function public.authorize_dossier_erasure(uuid,text),public.seal_dossier_erasure(uuid,text) to authenticated;
grant execute on function public.claim_dossier_erasure_storage(uuid),public.list_dossier_erasure_storage(uuid,uuid),
  public.finish_dossier_erasure_storage(uuid,uuid,boolean) to service_role;
