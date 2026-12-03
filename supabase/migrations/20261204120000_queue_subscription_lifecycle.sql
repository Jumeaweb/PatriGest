-- No jobs are created by this migration. The existing flags guard each run.
alter table public.billing_notification_jobs
  add column deadline_at timestamptz,
  add column expires_at timestamptz,
  add column first_attempt_at timestamptz;

create table billing_internal.lifecycle_scan_position (
  singleton boolean primary key default true check (singleton),
  after_owner uuid
);
insert into billing_internal.lifecycle_scan_position default values;
alter table billing_internal.lifecycle_scan_position enable row level security;
revoke all on billing_internal.lifecycle_scan_position from public, anon, authenticated, service_role;

create function billing_internal.civil_day_offset(p_at timestamptz, p_days integer)
returns timestamptz language sql immutable strict set search_path = '' as $$
  select ((p_at at time zone 'Europe/Paris') + make_interval(days => p_days)) at time zone 'Europe/Paris';
$$;

create function billing_internal.sync_subscription_lifecycle(p_owner uuid, p_at timestamptz)
returns void language plpgsql set search_path = '' as $$
declare
  decision record;
  config public.billing_runtime_config%rowtype;
  trial public.account_trials%rowtype;
  plan record;
  enforced_trial boolean;
  applied_commercial boolean;
  trial_episode_start timestamptz;
  retention_start timestamptz;
  assignment_start timestamptz;
  assignment_end timestamptz;
  active_codes uuid[] := array[]::uuid[];
  purge_on boolean;
begin
  select * into strict config from public.billing_runtime_config;
  if not (config.notifications_enabled or config.purges_enabled) then return; end if;
  if not exists (select 1 from public.application_user_authorizations a
    where a.user_id=p_owner and a.status='active' and a.account_mode='autonomous')
    or exists (select 1 from public.platform_administrators a where a.user_id=p_owner) then
    update public.billing_notification_jobs j set state='canceled', canceled_at=p_at,
      lease_token=null, lease_until=null
    from public.billing_lifecycle_episodes e where j.episode_id=e.id and e.owner_id=p_owner
      and (j.state in ('pending','retry') or (j.state='reserved' and j.lease_until<=p_at));
    return;
  end if;
  perform public.lock_owner_dossier_capacity(p_owner);
  select * into strict decision from public.billing_resolve_entitlements_at(p_owner,p_at);
  select * into trial from public.account_trials t where t.user_id=p_owner;
  select enforcement_enabled into strict enforced_trial from public.account_trial_runtime_config;
  applied_commercial := config.commercial_access_enabled;

  if (decision.access_source='trial' or (decision.access_source='none'
    and decision.retention_until=trial.deletion_eligible_at))
    and trial.started_at<=p_at then
    trial_episode_start := trial.started_at;
    insert into public.billing_lifecycle_episodes(owner_id,kind,episode_key,starts_at)
    values(p_owner,'trial',gen_random_uuid(),trial_episode_start) on conflict do nothing;
  end if;

  if applied_commercial then
    perform public.billing_record_lifecycle_at(p_owner,p_at);
    if decision.access_source='none' and decision.retention_until is not null
      and decision.retention_until is distinct from trial.deletion_eligible_at then
      retention_start := decision.retention_started_at;
    end if;
    select p.starts_at,p.ends_at into assignment_start,assignment_end
    from public.billing_administrative_periods(p_owner) p
    where p.ends_at is not null and p.ends_at>p.starts_at
      and (p.assignment_id=decision.administrative_assignment_id
        or (decision.access_source='none' and p.ends_at=retention_start))
    order by p.starts_at desc limit 1;
    if assignment_start is not null then
      insert into public.billing_lifecycle_episodes(owner_id,kind,episode_key,starts_at)
      values(p_owner,'administrative',gen_random_uuid(),assignment_start) on conflict do nothing;
    end if;
  end if;

  if config.notifications_enabled then
    -- Overdue reminders expire after 48 hours or at the next milestone.
    -- A recovery message belongs to the exact renewal that was paid.
    for plan in
      select e.id as episode_id, n.code, n.due, n.deadline,
        least(n.due+interval '48 hours',n.cutoff) as expires
      from public.billing_lifecycle_episodes e
      cross join lateral (
        select v.* from (values
          ('trial_started',trial.started_at,trial.ends_at,trial.ends_at),
          ('trial_23',billing_internal.civil_day_offset(trial.ends_at,-7),trial.ends_at,billing_internal.civil_day_offset(trial.ends_at,-3)),
          ('trial_27',billing_internal.civil_day_offset(trial.ends_at,-3),trial.ends_at,trial.ends_at),
          ('trial_suspended',trial.ends_at,trial.deletion_eligible_at,billing_internal.civil_day_offset(trial.deletion_eligible_at,-7)),
          ('trial_53',billing_internal.civil_day_offset(trial.deletion_eligible_at,-7),trial.deletion_eligible_at,billing_internal.civil_day_offset(trial.deletion_eligible_at,-1)),
          ('trial_59',billing_internal.civil_day_offset(trial.deletion_eligible_at,-1),trial.deletion_eligible_at,trial.deletion_eligible_at)
        ) v(code,due,deadline,cutoff)
        where e.kind='trial' and e.starts_at=trial_episode_start
          and (v.due<trial.ends_at or ((enforced_trial or applied_commercial) and p_at>=trial.ends_at))
        union all
        select v.* from (values
          ('renewal_failed',e.renewal_due_at,e.grace_ends_at,e.renewal_due_at+interval '168 hours'),
          ('renewal_7',e.renewal_due_at+interval '168 hours',e.grace_ends_at,e.renewal_due_at+interval '312 hours'),
          ('renewal_13',e.renewal_due_at+interval '312 hours',e.grace_ends_at,e.grace_ends_at),
          ('renewal_suspended',e.grace_ends_at,decision.retention_until,e.grace_ends_at+interval '48 hours')
        ) v(code,due,deadline,cutoff)
        where applied_commercial and e.kind='renewal_arrears' and e.closed_at is null
          and e.billing_subscription_id=decision.subscription_id and e.grace_ends_at=decision.grace_ends_at
          and (v.code<>'renewal_suspended' or decision.access_source='none')
        union all
        select 'renewal_restored', min(p.applied_at), null::timestamptz, min(p.applied_at)+interval '48 hours'
        from billing_internal.accepted_invoice_periods p
        where applied_commercial and e.kind='renewal_arrears' and e.closed_at is not null
          and e.billing_subscription_id=decision.subscription_id and decision.commercial_state='paid'
          and p.subscription_id=e.billing_subscription_id and p.billed_from=e.renewal_due_at
          and p.applied_at>=e.renewal_due_at and p.applied_at<=p_at having count(*)>0
        union all
        select v.* from (values
          ('retention_started',e.starts_at,e.retention_until,billing_internal.civil_day_offset(e.retention_until,-30)),
          ('retention_30',billing_internal.civil_day_offset(e.retention_until,-30),e.retention_until,billing_internal.civil_day_offset(e.retention_until,-7)),
          ('retention_7',billing_internal.civil_day_offset(e.retention_until,-7),e.retention_until,e.retention_until-interval '24 hours'),
          ('retention_1',e.retention_until-interval '24 hours',e.retention_until,e.retention_until)
        ) v(code,due,deadline,cutoff)
        where e.kind='retention' and e.starts_at=retention_start and e.closed_at is null and not decision.payment_uncertain
        union all
        select v.* from (values
          ('administrative_30',greatest(assignment_start,billing_internal.civil_day_offset(assignment_end,-30)),
            assignment_end,billing_internal.civil_day_offset(assignment_end,-7)),
          ('administrative_7',greatest(assignment_start,billing_internal.civil_day_offset(assignment_end,-7)),assignment_end,assignment_end),
          ('administrative_suspended',assignment_end,decision.retention_until,assignment_end+interval '48 hours')
        ) v(code,due,deadline,cutoff)
        where e.kind='administrative' and e.starts_at=assignment_start
          and (v.code<>'administrative_suspended' or decision.access_source='none')
      ) n
      where e.owner_id=p_owner and n.due<=p_at and p_at<least(n.due+interval '48 hours',n.cutoff)
    loop
      insert into public.billing_notification_jobs(episode_id,notification_code,due_at,deadline_at,expires_at)
      values(plan.episode_id,plan.code,plan.due,plan.deadline,plan.expires)
      on conflict (episode_id,notification_code) do nothing;
      active_codes := array_append(active_codes, (select j.id from public.billing_notification_jobs j
        where j.episode_id=plan.episode_id and j.notification_code=plan.code));
    end loop;
    update public.billing_notification_jobs j set state='canceled',canceled_at=p_at,
      lease_token=null,lease_until=null
    from public.billing_lifecycle_episodes e
    where j.episode_id=e.id and e.owner_id=p_owner and not (j.id=any(active_codes))
      and (j.state in ('pending','retry') or (j.state='reserved' and j.lease_until<=p_at));
  end if;

  purge_on := config.purges_enabled and decision.purge_eligible and not decision.payment_uncertain
    and (retention_start is not null or (trial_episode_start is not null and (enforced_trial or applied_commercial)));
  if purge_on then
    insert into public.billing_purge_jobs(owner_id,episode_id,kind,request_key,eligible_at)
    select p_owner,e.id,e.kind,gen_random_uuid(),decision.retention_until
    from public.billing_lifecycle_episodes e where e.owner_id=p_owner and e.closed_at is null
      and ((e.kind='retention' and e.starts_at=retention_start) or
           (e.kind='trial' and e.starts_at=trial_episode_start))
    on conflict do nothing;
  elsif decision.access_source<>'none' then
    update public.billing_purge_jobs j set state='canceled',canceled_at=p_at
    where j.owner_id=p_owner and j.irreversible_at is null
      and j.state in ('eligible','reserved','attention_required');
  end if;
end;
$$;

create function public.claim_subscription_lifecycle_notifications()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  cursor_owner uuid;
  next_owner uuid;
  owner_row record;
  target record;
  work public.billing_notification_jobs%rowtype;
  recipient text;
  output jsonb := '[]'::jsonb;
  at_now timestamptz := clock_timestamp();
  notices_on boolean;
begin
  select c.notifications_enabled into notices_on from public.billing_runtime_config c
  where c.notifications_enabled or c.purges_enabled;
  if not found then return output; end if;
  select after_owner into cursor_owner from billing_internal.lifecycle_scan_position for update skip locked;
  if not found then return output; end if;
  for owner_row in select a.user_id from public.application_user_authorizations a
    where a.status='active' and a.account_mode='autonomous'
      and (cursor_owner is null or a.user_id>cursor_owner)
    order by a.user_id limit 40
  loop
    perform billing_internal.sync_subscription_lifecycle(owner_row.user_id,at_now);
    next_owner := owner_row.user_id;
  end loop;
  update billing_internal.lifecycle_scan_position set after_owner=next_owner;
  if not notices_on then return output; end if;

  for target in select j.id,e.owner_id from public.billing_notification_jobs j
    join public.billing_lifecycle_episodes e on e.id=j.episode_id
    where (j.state in ('pending','retry') and j.due_at<=at_now)
      or (j.state='reserved' and j.lease_until<=at_now)
    order by j.due_at,j.id limit 8
  loop
    -- Resynchronize just before claiming and keep the lock order owner/job.
    perform billing_internal.sync_subscription_lifecycle(target.owner_id,at_now);
    select * into work from public.billing_notification_jobs j where j.id=target.id for update;
    if work.state not in ('pending','retry','reserved') or work.lease_until>at_now then continue; end if;
    if work.attempts>=6 or work.first_attempt_at+interval '23 hours'<=at_now then
      update public.billing_notification_jobs set state='dead_letter',
        lease_token=null,lease_until=null where id=work.id;
      continue;
    end if;
    select u.email into recipient from auth.users u
    where u.id=target.owner_id and u.email_confirmed_at is not null and length(u.email)>0;
    if not found then
      update public.billing_notification_jobs set state='canceled',canceled_at=at_now,
        lease_token=null,lease_until=null where id=target.id;
      continue;
    end if;
    -- Keep recipient data out of the outbox. The provider rejects a different
    -- recipient on replay if an email change follows a successful delivery.
    update public.billing_notification_jobs j set state='reserved',attempts=j.attempts+1,
      first_attempt_at=coalesce(j.first_attempt_at,at_now),lease_token=gen_random_uuid(),
      lease_until=at_now+interval '2 minutes'
    where j.id=work.id returning j.* into work;
    output := output || jsonb_build_array(jsonb_build_object('id',work.id,'lease',work.lease_token,
      'key',work.idempotency_key,'email',recipient,'code',work.notification_code,'deadline',work.deadline_at));
  end loop;
  return output;
end;
$$;

create function public.finish_subscription_lifecycle_notification(p_id uuid,p_lease uuid,p_sent boolean)
returns boolean language sql security definer set search_path = '' as $$
  with updated as (
    update public.billing_notification_jobs j set
      state=case when p_sent then 'sent' else 'retry' end,
      sent_at=case when p_sent then clock_timestamp() end,
      due_at=case when p_sent then j.due_at else clock_timestamp()+interval '10 minutes' end,
      lease_token=null,lease_until=null
    where j.id=p_id and j.lease_token=p_lease and j.state='reserved' and j.lease_until>clock_timestamp()
    returning 1
  ) select exists(select 1 from updated);
$$;

revoke all on function billing_internal.civil_day_offset(timestamptz,integer),
  billing_internal.sync_subscription_lifecycle(uuid,timestamptz),
  public.claim_subscription_lifecycle_notifications(),
  public.finish_subscription_lifecycle_notification(uuid,uuid,boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_subscription_lifecycle_notifications(),
  public.finish_subscription_lifecycle_notification(uuid,uuid,boolean) to service_role;
