-- The guarded row set only exists inside the SQL erasure transaction. Ordinary
-- deletes, including service_role deletes outside this RPC, cannot populate it.
alter table public.billing_customers add column erasure_sealed_at timestamptz;

create table billing_internal.erasure_rows (
  transaction_id xid8 not null,
  relation oid not null,
  locator tid not null,
  fingerprint bytea not null,
  primary key (transaction_id,relation,locator)
);
create index erasure_rows_fingerprint_idx on billing_internal.erasure_rows(transaction_id,relation,fingerprint);

create table billing_internal.erasure_work (
  job_id uuid primary key references public.billing_purge_jobs(id),
  dossiers uuid[] not null,
  confirmation_ciphertext text,
  confirmation_expires_at timestamptz not null,
  confirmation_sent_at timestamptz,
  worker_token uuid,
  worker_until timestamptz,
  check ((worker_token is null)=(worker_until is null))
);
create table billing_internal.erasure_objects (
  job_id uuid not null references billing_internal.erasure_work(job_id) on delete cascade,
  bucket text not null,
  path text not null,
  object_id uuid not null,
  version text,
  primary key (job_id,bucket,path)
);
alter table billing_internal.erasure_rows enable row level security;
alter table billing_internal.erasure_work enable row level security;
alter table billing_internal.erasure_objects enable row level security;
revoke all on billing_internal.erasure_rows,billing_internal.erasure_work,billing_internal.erasure_objects
  from public,anon,authenticated,service_role;

create function public.lifecycle_erasure_delete_guard(p_relation oid,p_row jsonb)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(
    select 1 from billing_internal.erasure_rows s
    where s.transaction_id=pg_current_xact_id_if_assigned() and s.relation=p_relation
      and s.fingerprint=extensions.digest(p_row::text,'sha256')
  );
$$;
revoke all on function public.lifecycle_erasure_delete_guard(oid,jsonb) from public;
grant execute on function public.lifecycle_erasure_delete_guard(oid,jsonb) to anon,authenticated,service_role;

-- Each path below establishes the owning dossier. Other links are checked
-- afterwards against the actual FK graph, never used to broaden ownership.
create function billing_internal.collect_erasure_rows(p_owner uuid)
returns void language plpgsql set search_path = '' as $$
declare
  edge record;
  predicate text;
  outside_scope boolean;
  tx xid8 := pg_current_xact_id();
begin
  insert into billing_internal.erasure_rows
  select tx,'public.protected_persons'::regclass,p.ctid,extensions.digest(to_jsonb(p)::text,'sha256')
  from (select d.*,d.ctid as locator from public.protected_persons d where d.owner_id=p_owner for update) locked
  join public.protected_persons p on p.ctid=locked.locator;

  for edge in select * from (values
    ('protection_measures','protected_persons','protected_person_id','id'),
    ('management_periods','protected_persons','protected_person_id','id'),
    ('financial_accounts','protected_persons','protected_person_id','id'),
    ('transfers','protected_persons','protected_person_id','id'),
    ('protected_person_access','protected_persons','protected_person_id','id'),
    ('protected_person_invitations','protected_persons','protected_person_id','id'),
    ('proof_reference_counters','protected_persons','protected_person_id','id'),
    ('proof_reference_assignments','protected_persons','protected_person_id','id'),
    ('real_estate_properties','protected_persons','protected_person_id','id'),
    ('property_events','protected_persons','protected_person_id','id'),
    ('debts','protected_persons','protected_person_id','id'),
    ('management_reports','protected_persons','protected_person_id','id'),
    ('property_sale_price_corrections','protected_persons','protected_person_id','id'),
    ('property_event_changes','protected_persons','protected_person_id','id'),
    ('property_archive_changes','protected_persons','protected_person_id','id'),
    ('patrimony_absence_confirmations','protected_persons','protected_person_id','id'),
    ('protected_person_archive_changes','protected_persons','protected_person_id','id'),
    ('document_operations','protected_persons','protected_person_id','id'),
    ('document_operation_backups','protected_persons','protected_person_id','id'),
    ('debt_status_changes','protected_persons','protected_person_id','id'),
    ('debt_balance_changes','protected_persons','protected_person_id','id'),
    ('financial_operation_requests','protected_persons','protected_person_id','id'),
    ('transaction_changes','protected_persons','protected_person_id','id'),
    ('transfer_changes','protected_persons','protected_person_id','id'),
    ('transaction_document_history','protected_persons','protected_person_id','id'),
    ('transaction_banking_impacts','protected_persons','protected_person_id','id'),
    ('transaction_proof_documents','protected_persons','protected_person_id','id'),
    ('transaction_proof_version_reservations','protected_persons','protected_person_id','id'),
    ('expense_proof_uploads','protected_persons','person_id','id'),
    ('administrative_document_physical_observations','protected_persons','protected_person_id','id'),
    ('administrative_document_physical_verification_requests','protected_persons','protected_person_id','id'),
    ('bank_statement_file_transitions','protected_persons','person_id','id'),
    ('bank_statement_deletion_receipts','protected_persons','person_id','id'),
    ('account_valuations','financial_accounts','financial_account_id','id'),
    ('transactions','financial_accounts','financial_account_id','id'),
    ('bank_statements','financial_accounts','financial_account_id','id'),
    ('bank_statement_document_versions','bank_statements','bank_statement_id','id'),
    ('bank_statement_active_document_versions','bank_statements','bank_statement_id','id'),
    ('bank_statement_document_corrections','bank_statements','bank_statement_id','id'),
    ('bank_reconciliations','bank_statements','bank_statement_id','id'),
    ('bank_statement_file_retirements','bank_statements','statement_id','id'),
    ('bank_reconciliation_outstanding_transactions','bank_reconciliations','bank_reconciliation_id','id'),
    ('transaction_banking_impact_acknowledgements','bank_reconciliations','bank_reconciliation_id','id'),
    ('transaction_documents','transactions','transaction_id','id'),
    ('transaction_proof_versions','transaction_proof_documents','proof_document_id','id'),
    ('transaction_proof_replacement_retirements','transaction_proof_documents','proof_document_id','id'),
    ('transaction_proof_upload_verifications','transaction_proof_version_reservations','operation_id','operation_id'),
    ('debt_balances','debts','debt_id','id'),
    ('management_report_documents','management_reports','management_report_id','id'),
    ('management_report_transmissions','management_reports','management_report_id','id'),
    ('management_report_approvals','management_reports','management_report_id','id'),
    ('management_report_difficulties','management_reports','management_report_id','id'),
    ('management_report_account_selections','management_reports','management_report_id','id'),
    ('management_report_file_retirements','management_reports','report_id','id'),
    ('management_report_final_verifications','management_reports','report_id','id'),
    ('management_report_bank_statement_document_versions','management_report_documents','management_report_document_id','id'),
    ('document_operation_targets','document_operations','operation_id','id'),
    ('document_object_locks','document_operations','operation_id','id'),
    ('document_operation_events','document_operations','operation_id','id'),
    ('account_storage_neutralizations','document_operations','operation_id','id'),
    ('administrative_account_deletion_events','document_operations','operation_id','id'),
    ('document_repair_authorizations','document_operations','operation_id','id'),
    ('document_repair_events','document_operations','operation_id','id'),
    ('document_repair_exceptional_recoveries','document_operations','operation_id','id'),
    ('document_repair_items','document_repair_authorizations','authorization_id','id'),
    ('document_repair_observations','document_repair_authorizations','authorization_id','id'),
    ('document_repair_exceptional_activations','document_repair_exceptional_recoveries','recovery_id','id'),
    ('document_repair_exceptional_events','document_repair_exceptional_recoveries','recovery_id','id'),
    ('document_storage_mutation_permits','document_operation_targets','target_id','id'),
    ('document_storage_mutation_permit_events','document_storage_mutation_permits','permit_id','id')
  ) as rules(child_table,parent_table,child_key,parent_key)
  loop
    execute format(
      'insert into billing_internal.erasure_rows
       select $1,%L::regclass,c.ctid,extensions.digest(to_jsonb(c)::text,''sha256'')
       from public.%I c join public.%I p on c.%I=p.%I
       join billing_internal.erasure_rows s on s.transaction_id=$1 and s.relation=%L::regclass and s.locator=p.ctid
       for update of c',
      'public.'||edge.child_table,edge.child_table,edge.parent_table,edge.child_key,edge.parent_key,'public.'||edge.parent_table
    ) using tx;
  end loop;

  -- The predicates use real typed foreign keys, including composite keys.
  -- Refuse the entire transaction if a foreign dossier would be changed.
  for edge in
    select c.oid,c.conrelid,c.confrelid,c.conname,c.conkey,c.confkey
    from pg_constraint c
    where c.contype='f' and exists(
      select 1 from billing_internal.erasure_rows s where s.transaction_id=tx and s.relation=c.confrelid)
  loop
    select string_agg(format('c.%I=p.%I',child.attname,parent.attname),' and ' order by k.idx)
    into predicate from unnest(edge.conkey,edge.confkey) with ordinality as k(child_num,parent_num,idx)
    join pg_attribute child on child.attrelid=edge.conrelid and child.attnum=k.child_num
    join pg_attribute parent on parent.attrelid=edge.confrelid and parent.attnum=k.parent_num;
    execute format('select exists(
      select 1 from %s c join %s p on %s
      join billing_internal.erasure_rows s on s.transaction_id=$1 and s.relation=$2 and s.locator=p.ctid
      where not exists(select 1 from billing_internal.erasure_rows h
        where h.transaction_id=$1 and h.relation=$3 and h.locator=c.ctid))',
      edge.conrelid::regclass,edge.confrelid::regclass,predicate)
    into outside_scope using tx,edge.confrelid,edge.conrelid;
    if outside_scope then
      raise exception using errcode='23503',message='Dépendance hors périmètre de purge.',detail=edge.conname;
    end if;
  end loop;
end;
$$;

-- Only these DELETE branches are extended. Definitions, grants and every
-- other operation are retained. The trusted guard matches the exact OLD row.
do $install$
declare name text; original text; revised text;
begin
  foreach name in array array[
    'enforce_active_protected_person_row_write','enforce_protected_person_dossier_capacity',
    'enforce_active_protected_person_business_write','protect_reconciled_account_valuation',
    'cleanup_draft_bank_reconciliation_outstanding_transaction','prevent_closed_period_transaction_change',
    'verify_transfer_pair_integrity','enforce_archived_protected_person_access_write',
    'enforce_archived_protected_person_invitation_write','reject_cancelled_transaction_document_mutation',
    'protect_archived_property_events','protect_closed_period_property_event','protect_debt_balance_audit_lifecycle',
    'protect_validated_bank_statement_delete','cleanup_unfrozen_bank_statement_document_versions',
    'record_management_report_project_retirement','protect_management_report_account_selection',
    'protect_bank_reconciliation','protect_bank_reconciliation_outstanding_transaction',
    'prevent_property_sale_price_correction_change','prevent_property_event_change_mutation',
    'protect_property_archive_change','protect_protected_person_archive_change','protect_document_operation_audit_rows',
    'protect_document_repair_authorization','protect_document_repair_item','protect_document_repair_exceptional_recovery',
    'protect_document_storage_mutation_permit','prevent_debt_status_change_mutation',
    'prevent_debt_balance_change_mutation','protect_financial_operation_audit_rows','protect_bank_statement_document_immutable_rows',
    'reject_administrative_document_physical_observation_mutation'
  ] loop
    original := pg_get_functiondef(('public.'||name||'()')::regprocedure);
    revised := regexp_replace(original,E'\n[[:blank:]]*begin[[:blank:]]*\n',
      E'\nbegin\n  if tg_op = ''DELETE'' and public.lifecycle_erasure_delete_guard(tg_relid,to_jsonb(old)) then\n    return old;\n  end if;\n','i');
    if revised=original then raise exception 'Point de contrôle inconnu pour %.',name; end if;
    execute revised;
  end loop;
end
$install$;

do $install$
declare original text; revised text;
begin
  original := pg_get_functiondef('public.protect_bank_statement_document_storage_version()'::regprocedure);
  revised := regexp_replace(original,E'\n[[:blank:]]*begin[[:blank:]]*\n',
    E'\nbegin\n  if tg_op = ''UPDATE'' and new.owner is null and new.owner_id is null\n'
    || E'     and to_jsonb(new)-''owner''-''owner_id''-''updated_at''-''path_tokens''=to_jsonb(old)-''owner''-''owner_id''-''updated_at''-''path_tokens''\n'
    || E'     and public.lifecycle_erasure_delete_guard(tg_relid,to_jsonb(old)) then return new; end if;\n','i');
  if revised=original then raise exception 'Point de contrôle Storage inconnu.'; end if;
  execute revised;
end
$install$;

create function public.lifecycle_erasure_recipient(p_job uuid,p_review_lease uuid)
returns text language sql stable security definer set search_path = '' as $$
  select u.email from public.billing_purge_jobs j join auth.users u on u.id=j.owner_id
  where j.id=p_job and j.state='reserved' and j.review_lease=p_review_lease
    and j.review_until>statement_timestamp() and j.irreversible_at is null and u.email_confirmed_at is not null;
$$;

create function public.seal_lifecycle_erasure(p_job uuid,p_review_lease uuid,p_stripe_subjects jsonb,
  p_expected_email text,p_confirmation_ciphertext text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  job public.billing_purge_jobs%rowtype;
  config public.billing_runtime_config%rowtype;
  decision record;
  actual_subjects jsonb;
  dossier_ids uuid[];
  actual_email text;
  contact_email text;
  at_now timestamptz;
  tx xid8 := pg_current_xact_id();
  auth_reference record;
  blocks_auth_delete boolean;
begin
  select * into strict config from public.billing_runtime_config where singleton for share;
  if not config.purges_enabled then return false; end if;
  select * into job from public.billing_purge_jobs where id=p_job;
  if not found or job.owner_id is null then return false; end if;
  perform public.lock_owner_dossier_capacity(job.owner_id);
  select * into job from public.billing_purge_jobs where id=p_job for update;
  at_now := clock_timestamp();
  if job.state<>'reserved' or job.review_lease is distinct from p_review_lease or job.review_until<=at_now
    or p_review_lease is null or job.irreversible_at is not null
    or not (config.commercial_access_enabled or (job.kind='trial' and
      exists(select 1 from public.account_trial_runtime_config where enforcement_enabled)))
    or exists(select 1 from public.platform_administrators a where job.owner_id in (a.user_id,a.appointed_by))
    then return false; end if;
  select * into strict decision from public.billing_resolve_entitlements_at(job.owner_id,at_now);
  if decision.access_source<>'none' or decision.payment_uncertain or not decision.purge_eligible
    or decision.retention_until is distinct from job.eligible_at
    or not exists(select 1 from public.billing_lifecycle_episodes e
      where e.id=job.episode_id and e.owner_id=job.owner_id and e.kind=job.kind and e.closed_at is null)
    then return false; end if;
  select u.email,case when u.email_confirmed_at is not null then u.email end into actual_email,contact_email
  from auth.users u where u.id=job.owner_id for update;
  if not found or contact_email is distinct from p_expected_email
    or (contact_email is null)<>(p_confirmation_ciphertext is null)
    or length(p_confirmation_ciphertext)>1024 then return false; end if;

  select coalesce(jsonb_agg(jsonb_build_object('account',cx.stripe_account_id,'mode',cx.mode,
    'customer',c.stripe_customer_id,'acceptedInvoices',coalesce((
      select jsonb_agg(i.stripe_invoice_id) from public.billing_subscriptions s
      join public.billing_invoice_periods i on i.billing_subscription_id=s.id
      join billing_internal.accepted_invoice_periods p on p.invoice_id=i.id
      where s.billing_customer_id=c.id
    ),'[]'::jsonb))),'[]'::jsonb) into actual_subjects
  from public.billing_customers c join public.billing_stripe_contexts cx on cx.id=c.context_id where c.owner_id=job.owner_id;
  if p_stripe_subjects is null or not (actual_subjects @> p_stripe_subjects and p_stripe_subjects @> actual_subjects)
    or exists(select 1 from public.billing_stripe_events e join public.billing_customers c
      on (c.context_id,c.stripe_customer_id)=(e.context_id,e.stripe_customer_id)
      where c.owner_id=job.owner_id and e.event_type ~ '^(checkout|customer\.subscription|subscription_schedule|invoice|charge)\.'
        and e.state in ('pending','retry','processing','dead_letter'))
    then return false; end if;

  perform billing_internal.collect_erasure_rows(job.owner_id);
  select coalesce(array_agg(p.id order by p.id),array[]::uuid[]) into dossier_ids from public.protected_persons p
  where p.owner_id=job.owner_id;
  if exists(select 1 from public.document_operations o where o.protected_person_id=any(dossier_ids)
    and o.state not in ('completed','compensated','cancelled','administratively_resolved'))
    or exists(select 1 from public.bank_statement_file_transitions t where t.person_id=any(dossier_ids) and t.state='reserved' and t.expires_at>at_now)
    or exists(select 1 from public.expense_proof_uploads t where t.person_id=any(dossier_ids) and t.expires_at>at_now)
    then raise exception 'Une opération documentaire est encore active.'; end if;
  insert into billing_internal.erasure_work(job_id,dossiers,confirmation_ciphertext,confirmation_expires_at)
  values(p_job,dossier_ids,p_confirmation_ciphertext,at_now+interval '20 hours');
  insert into billing_internal.erasure_objects(job_id,bucket,path,object_id,version)
  select p_job,o.bucket_id,o.name,o.id,o.version from storage.objects o
  where (split_part(o.name,'/',1)='protected-persons' and split_part(o.name,'/',2)=any(dossier_ids::text[]))
    or (o.bucket_id='document-operation-backups' and exists(
      select 1 from public.document_operation_backups b where b.protected_person_id=any(dossier_ids) and b.recovery_object_path=o.name))
  for update of o;
  if exists(select 1 from billing_internal.erasure_objects m join storage.objects o on o.id=m.object_id
    where m.job_id=p_job and (to_jsonb(o)->>'is_versioned'='true' or to_jsonb(o)->>'is_delete_marker'='true'
      or to_jsonb(o)->>'archived_at' is not null))
    then raise exception 'Le compartiment possède un historique Storage natif non admissible.'; end if;

  -- Keep assets in foreign dossiers byte-for-byte, including their ID and
  -- version. Relinquish only the legacy uploader ownership metadata.
  insert into billing_internal.erasure_rows
  select tx,'storage.objects'::regclass,o.ctid,extensions.digest(to_jsonb(o)::text,'sha256')
  from storage.objects o where (o.owner=job.owner_id or o.owner_id=job.owner_id::text)
    and not exists(select 1 from billing_internal.erasure_objects m where m.job_id=p_job and m.object_id=o.id)
    and split_part(o.name,'/',1)='protected-persons'
    and exists(select 1 from public.protected_persons p where p.id::text=split_part(o.name,'/',2) and p.owner_id<>job.owner_id)
  for update of o;
  update storage.objects o set owner=null,owner_id=null
  from billing_internal.erasure_rows a where a.transaction_id=tx and a.relation='storage.objects'::regclass and a.locator=o.ctid;
  delete from billing_internal.erasure_rows a where a.transaction_id=tx and a.relation='storage.objects'::regclass;
  if exists(select 1 from storage.objects o where (o.owner=job.owner_id or o.owner_id=job.owner_id::text)
    and not exists(select 1 from billing_internal.erasure_objects m where m.job_id=p_job and m.object_id=o.id))
    then raise exception 'Un objet associé au compte est hors inventaire.'; end if;

  -- Retained billing evidence must not depend on the free administrative grant.
  update billing_internal.accepted_invoice_periods p set superseded_assignment_id=null
  from public.account_administrative_plan_assignments a where p.superseded_assignment_id=a.id and a.owner_id=job.owner_id;
  delete from billing_internal.transition_access_replacements r using public.account_administrative_plan_assignments a
  where r.assignment_id=a.id and a.owner_id=job.owner_id;
  delete from public.account_trial_purge_requests where user_id=job.owner_id;
  if actual_email is not null then
    insert into billing_internal.erasure_rows
    select tx,'public.protected_person_invitations'::regclass,i.ctid,extensions.digest(to_jsonb(i)::text,'sha256')
    from public.protected_person_invitations i where lower(btrim(i.email))=lower(btrim(actual_email))
    for update of i
    on conflict do nothing;
  end if;
  insert into billing_internal.erasure_rows
  select tx,'public.protected_person_access'::regclass,a.ctid,extensions.digest(to_jsonb(a)::text,'sha256')
  from public.protected_person_access a where a.user_id=job.owner_id for update of a
  on conflict do nothing;
  perform billing_internal.delete_erasure_rows();
  set constraints all immediate;
  delete from billing_internal.erasure_rows r where r.transaction_id=tx;
  delete from public.bank_statement_file_retirements r
    where split_part(r.storage_path,'/',1)='protected-persons' and split_part(r.storage_path,'/',2)=any(dossier_ids::text[]);
  delete from public.management_report_file_retirements r
    where split_part(r.storage_path,'/',1)='protected-persons' and split_part(r.storage_path,'/',2)=any(dossier_ids::text[]);
  if actual_email is not null then
    delete from public.account_requests r where lower(btrim(r.email))=lower(btrim(actual_email));
  end if;
  -- Abort before commit if any surviving Auth reference cannot be detached.
  for auth_reference in
    select fk.conrelid::regclass as relation, attribute.attname as column_name
    from pg_constraint fk join pg_attribute attribute on attribute.attrelid=fk.conrelid and attribute.attnum=fk.conkey[1]
    join pg_attribute target on target.attrelid=fk.confrelid and target.attnum=fk.confkey[1]
    where fk.contype='f' and fk.confrelid='auth.users'::regclass and target.attname='id'
      and cardinality(fk.conkey)=1 and (fk.confdeltype in ('a','r') or (fk.confdeltype='n' and attribute.attnotnull))
  loop
    execute format('select exists(select 1 from %s where %I=$1)',auth_reference.relation,auth_reference.column_name)
      into blocks_auth_delete using job.owner_id;
    if blocks_auth_delete then
      raise exception using message='Une référence à un compte Auth doit être préservée avant scellement.',
        detail=format('%s.%I',auth_reference.relation,auth_reference.column_name);
    end if;
  end loop;
  update public.billing_customers set erasure_sealed_at=at_now where owner_id=job.owner_id;
  update public.billing_purge_jobs set state='irreversible',irreversible_at=at_now,review_lease=null,review_until=null
  where id=p_job;
  return true;
end;
$$;

create function billing_internal.delete_erasure_rows()
returns void language plpgsql set search_path = '' as $$
declare
  tx xid8 := pg_current_xact_id();
  remaining oid[];
  target oid;
  expected bigint;
  deleted bigint;
begin
  select array_agg(distinct s.relation) into remaining from billing_internal.erasure_rows s where s.transaction_id=tx;
  while cardinality(remaining)>0 loop
    select r into target from unnest(remaining) r where not exists(
      select 1 from pg_constraint c where c.contype='f' and c.confrelid=r
        and c.conrelid<>r and c.conrelid=any(remaining)) order by r limit 1;
    if target is null then raise exception 'Cycle de références non pris en charge.'; end if;
    select count(*) into expected from billing_internal.erasure_rows s where s.transaction_id=tx and s.relation=target;
    execute format('delete from %s c using billing_internal.erasure_rows s
      where s.transaction_id=$1 and s.relation=$2 and s.locator=c.ctid',target::regclass)
    using tx,target;
    get diagnostics deleted=row_count;
    if deleted<>expected then raise exception 'Le périmètre des lignes à effacer a changé.'; end if;
    remaining := array_remove(remaining,target);
  end loop;
end;
$$;

create function public.claim_sealed_lifecycle_erasure(p_job uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare work billing_internal.erasure_work%rowtype;
  job public.billing_purge_jobs%rowtype;
begin
  select * into job from public.billing_purge_jobs where id=p_job for update;
  if not found or job.state not in ('irreversible','completed') then return null; end if;
  select * into work from billing_internal.erasure_work where job_id=p_job for update;
  if not found then return null; end if;
  if job.state='completed' and (work.confirmation_ciphertext is null or work.confirmation_expires_at<=clock_timestamp()) then
    update billing_internal.erasure_work set confirmation_ciphertext=null where job_id=p_job;
    return jsonb_build_object('state','done');
  end if;
  if work.worker_until>clock_timestamp() then return null; end if;
  update billing_internal.erasure_work set worker_token=gen_random_uuid(),worker_until=clock_timestamp()+interval '2 minutes'
  where job_id=p_job returning * into work;
  return jsonb_build_object('state',job.state,'token',work.worker_token);
end;
$$;

create function public.list_sealed_lifecycle_erasure_objects(p_job uuid,p_token uuid)
returns table(bucket text,path text)
language plpgsql security definer set search_path = '' as $$
begin
  update billing_internal.erasure_work w set worker_until=clock_timestamp()+interval '2 minutes'
  from public.billing_purge_jobs j where w.job_id=p_job and w.worker_token=p_token and w.worker_until>clock_timestamp()
    and j.id=w.job_id and j.state='irreversible';
  if not found then raise exception 'Le bail de purge est perdu.'; end if;
  if exists(select 1 from billing_internal.erasure_objects m join storage.objects o on (o.bucket_id,o.name)=(m.bucket,m.path)
    where m.job_id=p_job and (m.object_id<>o.id or m.version is distinct from o.version))
    then raise exception 'Un objet scellé a changé d’identité.'; end if;
  return query select m.bucket,m.path from billing_internal.erasure_objects m
  join storage.objects o on (o.bucket_id,o.name)=(m.bucket,m.path)
  where m.job_id=p_job order by m.bucket,m.path limit 30;
end;
$$;

create function billing_internal.erasure_inventory_empty(p_job uuid)
returns boolean language sql stable set search_path = '' as $$
  select exists(
    select 1 from billing_internal.erasure_work w join public.billing_purge_jobs j on j.id=w.job_id
    where w.job_id=p_job
      and not exists(select 1 from storage.objects o where
        (split_part(o.name,'/',1)='protected-persons' and split_part(o.name,'/',2)=any(w.dossiers::text[]))
        or o.owner=j.owner_id or o.owner_id=j.owner_id::text)
      and not exists(select 1 from billing_internal.erasure_objects m
        join storage.objects o on (o.bucket_id,o.name)=(m.bucket,m.path) or o.id=m.object_id where m.job_id=p_job)
      and not exists(select 1 from public.protected_persons d where d.owner_id=j.owner_id or d.id=any(w.dossiers))
  );
$$;

create function public.lifecycle_erasure_auth_target(p_job uuid,p_token uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare target uuid;
begin
  select j.owner_id into target from public.billing_purge_jobs j join billing_internal.erasure_work w on w.job_id=j.id
  where j.id=p_job and j.state='irreversible' and w.worker_token=p_token and w.worker_until>clock_timestamp();
  if not found or not billing_internal.erasure_inventory_empty(p_job)
    then raise exception 'L’effacement des données et objets doit être vérifié avant Auth.'; end if;
  return target;
end;
$$;

create function billing_internal.protect_lifecycle_erasure_auth_delete()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists(select 1 from public.billing_purge_jobs j where j.owner_id=old.id and j.state='irreversible'
    and not billing_internal.erasure_inventory_empty(j.id))
    then raise exception 'La purge scellée possède encore des données ou objets.'; end if;
  return old;
end;
$$;
create trigger auth_users_require_completed_lifecycle_inventory before delete on auth.users
for each row execute function billing_internal.protect_lifecycle_erasure_auth_delete();

create function public.complete_lifecycle_erasure(p_job uuid,p_token uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare state_now text;
  target uuid;
  envelope text;
begin
  select j.state,j.owner_id into state_now,target from public.billing_purge_jobs j
  join billing_internal.erasure_work w on w.job_id=j.id
  where j.id=p_job and j.state in ('irreversible','completed')
    and w.worker_token=p_token and w.worker_until>clock_timestamp() for update of j,w;
  if not found or target is not null or not billing_internal.erasure_inventory_empty(p_job)
    then raise exception 'La suppression Auth ou documentaire est encore incomplète.'; end if;
  if state_now='irreversible' then
    update public.billing_purge_jobs set state='completed',completed_at=clock_timestamp() where id=p_job;
    delete from billing_internal.erasure_objects where job_id=p_job;
  end if;
  update billing_internal.erasure_work w set dossiers=array[]::uuid[],
    confirmation_ciphertext=case when w.confirmation_expires_at>clock_timestamp() then w.confirmation_ciphertext end
  where w.job_id=p_job returning w.confirmation_ciphertext into envelope;
  return envelope;
end;
$$;

create function public.release_sealed_lifecycle_erasure(p_job uuid,p_token uuid,p_confirmation_sent boolean)
returns boolean language sql security definer set search_path = '' as $$
  with updated as (
    update billing_internal.erasure_work w set worker_token=null,worker_until=null,
      confirmation_ciphertext=case when p_confirmation_sent then null else w.confirmation_ciphertext end,
      confirmation_sent_at=case when p_confirmation_sent then clock_timestamp() else w.confirmation_sent_at end
    from public.billing_purge_jobs j where w.job_id=p_job and w.worker_token=p_token and j.id=w.job_id
      and (not p_confirmation_sent or (j.state='completed' and w.confirmation_ciphertext is not null))
    returning 1
  ) select exists(select 1 from updated);
$$;

create function public.clear_expired_lifecycle_confirmation()
returns void language sql security definer set search_path = '' as $$
  update billing_internal.erasure_work set confirmation_ciphertext=null
  where confirmation_ciphertext is not null and confirmation_expires_at<=clock_timestamp();
$$;

create function billing_internal.has_sealed_lifecycle_erasure(p_owner uuid)
returns boolean language sql stable set search_path = '' as $$
  select exists(select 1 from public.billing_purge_jobs j where j.owner_id=p_owner and j.irreversible_at is not null);
$$;

create function billing_internal.block_sealed_lifecycle_recovery()
returns trigger language plpgsql security definer set search_path = '' as $$
declare target uuid := coalesce(to_jsonb(new)->>'owner_id',to_jsonb(new)->>'user_id',to_jsonb(new)->>'id')::uuid;
begin
  if exists(select 1 from public.billing_purge_jobs j where j.owner_id=target and j.state in ('reserved','irreversible')) then
    perform public.lock_owner_dossier_capacity(target);
    if billing_internal.has_sealed_lifecycle_erasure(target) then
      raise exception using errcode='42501',message='La suppression de ce compte a atteint son étape irréversible.';
    end if;
  end if;
  return new;
end;
$$;
create trigger protected_persons_block_sealed_erasure before insert on public.protected_persons
for each row execute function billing_internal.block_sealed_lifecycle_recovery();
create trigger administrative_plan_block_sealed_erasure before insert on public.account_administrative_plan_assignments
for each row execute function billing_internal.block_sealed_lifecycle_recovery();
create trigger administrative_override_block_sealed_erasure before insert on public.account_administrative_entitlement_overrides
for each row execute function billing_internal.block_sealed_lifecycle_recovery();
create trigger auth_users_block_sealed_erasure_email before update of email on auth.users
for each row when (old.email is distinct from new.email) execute function billing_internal.block_sealed_lifecycle_recovery();

revoke all on function billing_internal.has_sealed_lifecycle_erasure(uuid),billing_internal.block_sealed_lifecycle_recovery()
  from public,anon,authenticated,service_role;

revoke all on function billing_internal.collect_erasure_rows(uuid),billing_internal.delete_erasure_rows(),
  billing_internal.erasure_inventory_empty(uuid),billing_internal.protect_lifecycle_erasure_auth_delete(),
  public.lifecycle_erasure_recipient(uuid,uuid),public.seal_lifecycle_erasure(uuid,uuid,jsonb,text,text),
  public.claim_sealed_lifecycle_erasure(uuid),public.list_sealed_lifecycle_erasure_objects(uuid,uuid),
  public.lifecycle_erasure_auth_target(uuid,uuid),public.complete_lifecycle_erasure(uuid,uuid),
  public.release_sealed_lifecycle_erasure(uuid,uuid,boolean),public.clear_expired_lifecycle_confirmation()
  from public,anon,authenticated,service_role;
grant execute on function public.lifecycle_erasure_recipient(uuid,uuid),public.seal_lifecycle_erasure(uuid,uuid,jsonb,text,text),
  public.claim_sealed_lifecycle_erasure(uuid),public.list_sealed_lifecycle_erasure_objects(uuid,uuid),
  public.lifecycle_erasure_auth_target(uuid,uuid),public.complete_lifecycle_erasure(uuid,uuid),
  public.release_sealed_lifecycle_erasure(uuid,uuid,boolean),public.clear_expired_lifecycle_confirmation() to service_role;

create or replace function public.has_application_business_access(
  p_user_id uuid, p_at timestamptz default clock_timestamp()
) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_administrators admin where admin.user_id = p_user_id)
  or exists (
    select 1 from public.application_user_authorizations subject
    cross join public.account_trial_runtime_config trial
    cross join public.billing_runtime_config billing
    where subject.user_id = p_user_id and subject.status = 'active'
    and not billing_internal.has_sealed_lifecycle_erasure(subject.user_id)
    and not billing_internal.test_payment_incident_suspends(subject.user_id)
    and case
      when subject.account_mode = 'collaborator' then true
      when billing.commercial_access_enabled and subject.account_mode = 'autonomous' then exists (
        select 1 from public.billing_resolve_entitlements_at(p_user_id, clock_timestamp()) decision
        where decision.access_source <> 'none'
      )
      else not trial.enforcement_enabled or exists (
        select 1 from public.resolve_effective_account_entitlements(p_user_id, p_at) entitlement
        where entitlement.access_source <> 'none'
      )
    end
  );
$$;

create or replace function public.current_commercial_access_restricted()
returns boolean language sql stable security definer set search_path = '' as $$
  select not public.has_application_business_access(subject.user_id)
  from public.application_user_authorizations subject
  cross join public.billing_runtime_config config
  where subject.user_id = auth.uid() and subject.account_mode = 'autonomous'
    and (billing_internal.has_sealed_lifecycle_erasure(subject.user_id) or config.commercial_access_enabled or billing_internal.test_payment_incident_suspends(subject.user_id));
$$;

create or replace function public.get_current_subscription_lifecycle()
returns jsonb language sql stable security definer set search_path = '' as $$
  select case
    when subject.account_mode = 'collaborator' then jsonb_build_object(
      'suspendedSharedDossiers', (
        select count(*) from public.protected_person_access access
        join public.protected_persons person on person.id = access.protected_person_id
        where access.user_id = subject.user_id and person.status = 'active'
          and not billing_internal.can_read_dossier_as(subject.user_id, person.id)
      ))
    when subject.account_mode = 'autonomous' and (billing_internal.has_sealed_lifecycle_erasure(subject.user_id) or config.commercial_access_enabled
      or billing_internal.stripe_test_paid_enabled(subject.user_id)
      or billing_internal.test_payment_incident_suspends(subject.user_id)
      or (trial.enforcement_enabled and decision.lifecycle_state in ('trial_suspended', 'purge_eligible')
        and decision.retention_until = history.deletion_eligible_at))
    then jsonb_build_object(
      'state', decision.lifecycle_state, 'source', decision.access_source,
      'graceUntil', decision.grace_ends_at, 'rightsUntil', decision.rights_end_at,
      'suspendedAt', decision.retention_started_at, 'retentionUntil', decision.retention_until)
  end
  from public.application_user_authorizations subject
  cross join public.billing_runtime_config config
  cross join public.account_trial_runtime_config trial
  cross join lateral public.billing_resolve_entitlements_at(subject.user_id, statement_timestamp()) decision
  left join public.account_trials history on history.user_id = subject.user_id
  where subject.user_id = auth.uid() and subject.status = 'active'
    and not exists (select 1 from public.platform_administrators a where a.user_id = subject.user_id);
$$;

create or replace function public.receive_test_stripe_event(p_account text,p_event text,p_type text,
    p_object text,p_customer text,p_created timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare scope_id uuid; customer_owner uuid;
begin
  if not exists (select 1 from public.billing_stripe_contexts s where s.stripe_account_id=p_account and s.mode='test') then
    raise exception using errcode='22023',message='Contexte Stripe Test absent.';
  end if;
  select c.owner_id into customer_owner from public.billing_customers c join public.billing_stripe_contexts cx on cx.id=c.context_id
  where cx.mode='test' and cx.stripe_account_id=p_account and c.stripe_customer_id=p_customer;
  if customer_owner is not null then perform public.lock_owner_dossier_capacity(customer_owner); end if;
  if exists(select 1 from public.billing_customers c join public.billing_stripe_contexts cx on cx.id=c.context_id
    where cx.mode='test' and cx.stripe_account_id=p_account and c.stripe_customer_id=p_customer
      and c.erasure_sealed_at is not null) then
    -- Retain the observation for manual reconciliation without projecting rights.
    if p_type='invoice.paid' and p_object ~ '^in_[A-Za-z0-9]+$' then
      insert into public.billing_stripe_events(context_id,stripe_event_id,event_type,stripe_object_id,stripe_customer_id,
        stripe_created_at,state,processed_at,error_code)
      select c.context_id,p_event,p_type,p_object,p_customer,p_created,'ignored',clock_timestamp(),'ERASURE_LATE_PAYMENT_REVIEW'
      from public.billing_customers c join public.billing_stripe_contexts cx on cx.id=c.context_id
      where cx.mode='test' and cx.stripe_account_id=p_account and c.stripe_customer_id=p_customer
        and c.erasure_sealed_at is not null
      on conflict do nothing;
    end if;
    return false;
  end if;
  scope_id:=billing_internal.test_stripe_event_customer(p_account,p_customer);
  if scope_id is null then return false; end if;
  insert into public.billing_stripe_events(context_id,stripe_event_id,event_type,stripe_object_id,stripe_customer_id,stripe_created_at)
  values(scope_id,p_event,p_type,p_object,p_customer,p_created)
  on conflict (context_id,stripe_event_id) do nothing;
  if not exists(select 1 from public.billing_stripe_events e
    where e.context_id=scope_id and e.stripe_event_id=p_event
      and (e.event_type,e.stripe_object_id,e.stripe_customer_id,e.stripe_created_at)=(p_type,p_object,p_customer,p_created)) then
    raise exception using errcode='22023',message='Événement Stripe contradictoire.';
  end if;
  return true;
end;
$$;
