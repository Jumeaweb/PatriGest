create table billing_internal.erasure_dispatch (
  job_id uuid primary key references public.billing_purge_jobs(id) on delete cascade,
  token uuid not null,
  next_attempt_at timestamptz not null,
  outcome text not null check (outcome in (
    'running', 'completed', 'already_completed', 'incomplete', 'not_ready', 'document_operations',
    'stripe_unavailable', 'stripe_scope', 'stripe_inventory', 'stripe_contract', 'stripe_payment',
    'seal_declined', 'confirmation_unconfirmed', 'worker_error'
  ))
);
alter table billing_internal.erasure_dispatch enable row level security;
revoke all on billing_internal.erasure_dispatch from public, anon, authenticated, service_role;

-- The dispatch token paces attempts. The original owner, review and worker locks
-- remain authoritative for sealing and all destructive operations.
create function public.claim_lifecycle_erasure_dispatch()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  at_now timestamptz := clock_timestamp();
  candidate uuid;
  claim_token uuid := gen_random_uuid();
begin
  if not exists (select 1 from public.billing_runtime_config where purges_enabled) then return null; end if;
  select j.id into candidate
  from public.billing_purge_jobs j
  left join billing_internal.erasure_work w on w.job_id=j.id
  left join billing_internal.erasure_dispatch d on d.job_id=j.id
  where coalesce(d.next_attempt_at, '-infinity'::timestamptz)<=at_now
    and coalesce(j.review_until,'-infinity'::timestamptz)<=at_now
    and coalesce(w.worker_until,'-infinity'::timestamptz)<=at_now
    and (
      (j.state in ('eligible','attention_required','reserved') and j.owner_id is not null and j.eligible_at<=at_now)
      or (j.state='irreversible' and w.job_id is not null)
      or (j.state='completed' and w.confirmation_ciphertext is not null and w.confirmation_expires_at>at_now)
    )
  order by case when j.state in ('irreversible','completed') then 0 else 1 end,
    coalesce(d.next_attempt_at,j.eligible_at),j.id
  limit 1 for update of j skip locked;
  if not found then return null; end if;

  insert into billing_internal.erasure_dispatch(job_id,token,next_attempt_at,outcome)
  values(candidate,claim_token,at_now+interval '5 minutes','running')
  on conflict (job_id) do update set token=excluded.token,next_attempt_at=excluded.next_attempt_at,outcome='running'
  where billing_internal.erasure_dispatch.next_attempt_at<=at_now;
  if not found then return null; end if;
  return jsonb_build_object('job',candidate,'token',claim_token);
end;
$$;

create function public.finish_lifecycle_erasure_dispatch(p_job uuid,p_token uuid,p_outcome text)
returns boolean language sql security definer set search_path = '' as $$
  with updated as (
    update billing_internal.erasure_dispatch d
    set outcome=p_outcome,
      next_attempt_at=clock_timestamp()+case
        when p_outcome in ('completed','already_completed','incomplete') then interval '0 seconds'
        else interval '15 minutes' end
    where d.job_id=p_job and d.token=p_token and d.outcome='running' and p_outcome<>'running'
      and d.next_attempt_at>clock_timestamp()
    returning 1
  ) select exists(select 1 from updated);
$$;

revoke all on function public.claim_lifecycle_erasure_dispatch(),
  public.finish_lifecycle_erasure_dispatch(uuid,uuid,text) from public, anon, authenticated, service_role;
grant execute on function public.claim_lifecycle_erasure_dispatch(),
  public.finish_lifecycle_erasure_dispatch(uuid,uuid,text) to service_role;

create function public.get_billing_operations_health()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then
    raise exception using errcode='42501',message='Accès administrateur requis.';
  end if;

  return jsonb_build_object(
    'erasureEnabled',(select purges_enabled from public.billing_runtime_config where singleton),
    'stripe',coalesce((
      select jsonb_agg(to_jsonb(s) order by s.mode,s.reason) from (
        select c.mode,coalesce(e.error_code,'UNKNOWN') as reason,count(*) as count
        from public.billing_stripe_events e join public.billing_stripe_contexts c on c.id=e.context_id
        where e.state='dead_letter' or (e.state='ignored' and e.error_code='ERASURE_LATE_PAYMENT_REVIEW')
        group by c.mode,coalesce(e.error_code,'UNKNOWN')
      ) s
    ),'[]'::jsonb),
    'notifications',coalesce((
      select jsonb_agg(to_jsonb(n) order by n.reason) from (
        select j.notification_code as reason,count(*) as count from public.billing_notification_jobs j
        where j.state='dead_letter' group by j.notification_code
      ) n
    ),'[]'::jsonb),
    'erasures',coalesce((
      select jsonb_agg(to_jsonb(x) order by x.reason) from (
        select a.reason,count(*) as count from (
          select case
            when d.outcome='running' then 'interrupted'
            when d.outcome not in ('completed','already_completed','incomplete') then d.outcome
            when j.state='attention_required' then 'review_required'
            when j.state='reserved' then 'review_interrupted'
            when j.state='irreversible' and d.outcome is distinct from 'incomplete' then 'resume_required'
            when j.state='completed' and w.confirmation_ciphertext is not null then 'confirmation_unconfirmed'
          end as reason
          from public.billing_purge_jobs j
          left join billing_internal.erasure_work w on w.job_id=j.id
          left join billing_internal.erasure_dispatch d on d.job_id=j.id
          where j.state in ('attention_required','reserved','irreversible','completed')
            and (j.review_until is null or j.review_until<=statement_timestamp())
            and (w.worker_until is null or w.worker_until<=statement_timestamp())
            and (d.outcome is distinct from 'running' or d.next_attempt_at<=statement_timestamp())
            and (j.state<>'completed' or w.confirmation_sent_at is null)
        ) a where a.reason is not null group by a.reason
      ) x
    ),'[]'::jsonb)
  );
end;
$$;

revoke all on function public.get_billing_operations_health() from public, anon, authenticated, service_role;
grant execute on function public.get_billing_operations_health() to authenticated;
