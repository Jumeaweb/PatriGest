-- Reserve and inventory a single reviewed job without crossing the erasure barrier.
alter table public.billing_purge_jobs
  add column review_lease uuid,
  add column review_until timestamptz,
  add constraint billing_purge_review_lease_pair check ((review_lease is null)=(review_until is null));

create function public.reserve_lifecycle_erasure_review(p_job uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  job public.billing_purge_jobs%rowtype;
  config public.billing_runtime_config%rowtype;
  at_now timestamptz;
  decision record;
  dossiers uuid[];
  lease uuid;
begin
  select * into strict config from public.billing_runtime_config;
  if not config.purges_enabled then return null; end if;
  select * into job from public.billing_purge_jobs where id=p_job;
  if not found or job.owner_id is null or job.irreversible_at is not null then return null; end if;
  perform public.lock_owner_dossier_capacity(job.owner_id);
  select * into job from public.billing_purge_jobs where id=p_job for update;
  at_now := clock_timestamp();
  if job.state not in ('eligible','reserved','attention_required') or job.review_until>at_now
    or job.eligible_at>at_now or job.irreversible_at is not null
    or exists(select 1 from public.platform_administrators a where job.owner_id in (a.user_id,a.appointed_by))
    or not (config.commercial_access_enabled or (job.kind='trial' and
      exists(select 1 from public.account_trial_runtime_config t where t.enforcement_enabled)))
    then return null; end if;
  select * into strict decision from public.billing_resolve_entitlements_at(job.owner_id,at_now);
  if decision.access_source<>'none' or decision.payment_uncertain or not decision.purge_eligible
    or decision.retention_until is distinct from job.eligible_at
    or not exists(select 1 from public.billing_lifecycle_episodes e
      where e.id=job.episode_id and e.owner_id=job.owner_id and e.kind=job.kind and e.closed_at is null)
    then return null; end if;

  select coalesce(array_agg(p.id order by p.id),array[]::uuid[]) into dossiers from public.protected_persons p
  where p.owner_id=job.owner_id;
  lease := gen_random_uuid();
  update public.billing_purge_jobs set state='reserved',reserved_at=coalesce(reserved_at,at_now),
    review_lease=lease,review_until=at_now+interval '2 minutes' where id=p_job;
  return jsonb_build_object(
    'lease',lease,'deadline',job.eligible_at,'dossiers',cardinality(dossiers),
    'objects',(select count(*) from storage.objects o where
      (split_part(o.name,'/',1)='protected-persons' and split_part(o.name,'/',2)=any(dossiers::text[]))
      or (o.bucket_id='document-operation-backups' and exists(
        select 1 from public.document_operation_backups b where b.protected_person_id=any(dossiers)
          and b.recovery_object_path=o.name))),
    'operationsPending',(select count(*) from public.document_operations o where o.protected_person_id=any(dossiers)
      and o.state not in ('completed','compensated','cancelled','administratively_resolved')),
    'customers',coalesce((
      select jsonb_agg(jsonb_build_object('account',cx.stripe_account_id,'mode',cx.mode,'customer',c.stripe_customer_id,
        'acceptedInvoices', coalesce((
          select jsonb_agg(i.stripe_invoice_id) from public.billing_subscriptions s
          join public.billing_invoice_periods i on i.billing_subscription_id=s.id
          join billing_internal.accepted_invoice_periods p on p.invoice_id=i.id
          where s.billing_customer_id=c.id
        ),'[]'::jsonb)))
      from public.billing_customers c join public.billing_stripe_contexts cx on cx.id=c.context_id
      where c.owner_id=job.owner_id
    ),'[]'::jsonb));
end;
$$;

create function public.list_lifecycle_erasure_storage(p_job uuid,p_lease uuid,p_after uuid default null)
returns table(object_id uuid,bucket text,path text,version text)
language sql stable security definer set search_path = '' as $$
  with dossiers as (
    select p.id from public.billing_purge_jobs j join public.protected_persons p on p.owner_id=j.owner_id
    cross join public.billing_runtime_config config
    cross join lateral public.billing_resolve_entitlements_at(j.owner_id,statement_timestamp()) decision
    where j.id=p_job and j.state='reserved' and j.review_lease=p_lease and j.review_until>statement_timestamp()
      and j.irreversible_at is null and config.purges_enabled and decision.purge_eligible and not decision.payment_uncertain
      and decision.retention_until=j.eligible_at
  )
  select o.id,o.bucket_id,o.name,o.version from storage.objects o
  where (p_after is null or o.id>p_after) and (
    (split_part(o.name,'/',1)='protected-persons' and exists(
      select 1 from dossiers p where p.id::text=split_part(o.name,'/',2)))
    or (o.bucket_id='document-operation-backups' and exists(
      select 1 from public.document_operation_backups b join dossiers p on p.id=b.protected_person_id
      where b.recovery_object_path=o.name))
  ) order by o.id limit 100;
$$;

create function public.finish_lifecycle_erasure_review(p_job uuid,p_lease uuid)
returns boolean language sql security definer set search_path = '' as $$
  with updated as (
    update public.billing_purge_jobs j set state='attention_required',review_lease=null,review_until=null
    where j.id=p_job and j.review_lease=p_lease and j.review_until>clock_timestamp()
      and j.state='reserved' and j.irreversible_at is null returning 1
  ) select exists(select 1 from updated);
$$;

revoke all on function public.reserve_lifecycle_erasure_review(uuid),
  public.finish_lifecycle_erasure_review(uuid,uuid),public.list_lifecycle_erasure_storage(uuid,uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.reserve_lifecycle_erasure_review(uuid),
  public.finish_lifecycle_erasure_review(uuid,uuid),public.list_lifecycle_erasure_storage(uuid,uuid,uuid) to service_role;
