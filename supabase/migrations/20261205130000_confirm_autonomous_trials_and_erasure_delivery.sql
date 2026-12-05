alter table public.account_trial_runtime_config
  add column automatic_activation_from timestamptz;

create function billing_internal.start_confirmed_autonomous_trial()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  settings public.account_trial_runtime_config%rowtype;
begin
  if new.email_confirmed_at is null then return new; end if;
  if tg_op='UPDATE' and old.email_confirmed_at is not null then return new; end if;
  select * into strict settings from public.account_trial_runtime_config where singleton;
  if settings.automatic_activation_from is null or new.email_confirmed_at<settings.automatic_activation_from
    or clock_timestamp()<settings.automatic_activation_from
    or new.raw_user_meta_data->>'patrigest_registration_intent' is distinct from 'autonomous'
    or new.raw_user_meta_data->>'patrigest_trial_terms_accepted' is distinct from 'true'
    or new.raw_user_meta_data->>'patrigest_trial_terms_version' is distinct from settings.current_terms_version
    or exists(select 1 from public.platform_administrators where user_id=new.id)
    or not exists(select 1 from public.application_user_authorizations
      where user_id=new.id and status='pending' and autonomous_registration_status='pending'
        and registration_intent='autonomous' and account_mode is null)
  then return new; end if;

  perform public.record_account_trial_terms_acceptance(new.id,settings.current_terms_version);
  update public.application_user_authorizations set status='active',autonomous_registration_status='active',
    account_mode='autonomous',status_changed_at=clock_timestamp(),status_changed_by=null
  where user_id=new.id and status='pending' and autonomous_registration_status='pending'
    and registration_intent='autonomous' and account_mode is null;
  return new;
exception
  when sqlstate 'P4M01' or sqlstate 'P4M02' or sqlstate 'P4M03' or sqlstate 'P4M04' or sqlstate 'P4T03' then
    -- Keep confirmation usable for administrative review if mode or consent conflicts.
    return new;
end;
$$;
revoke all on function billing_internal.start_confirmed_autonomous_trial() from public,anon,authenticated,service_role;

-- Runs after the existing on_auth_user_authorization_created trigger on INSERT.
create trigger zz_auth_start_confirmed_autonomous_trial
after insert or update of email_confirmed_at on auth.users
for each row execute function billing_internal.start_confirmed_autonomous_trial();

alter table billing_internal.erasure_work
  add column confirmation_failed_at timestamptz,
  add column confirmation_attempted_at timestamptz,
  add column confirmation_attempt_token uuid;

create function billing_internal.start_erasure_confirmation_window()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.state is distinct from 'completed' and new.state='completed' then
    update billing_internal.erasure_work set confirmation_expires_at=new.completed_at+interval '72 hours'
    where job_id=new.id and confirmation_ciphertext is not null;
  end if;
  return new;
end;
$$;
revoke all on function billing_internal.start_erasure_confirmation_window() from public,anon,authenticated,service_role;
create trigger billing_purge_start_confirmation_window after update of state on public.billing_purge_jobs
for each row execute function billing_internal.start_erasure_confirmation_window();

create or replace function public.clear_expired_lifecycle_confirmation()
returns void language sql security definer set search_path = '' as $$
  update billing_internal.erasure_work w set confirmation_ciphertext=null,confirmation_failed_at=clock_timestamp(),
    confirmation_attempted_at=null,confirmation_attempt_token=null
  from public.billing_purge_jobs j where j.id=w.job_id and j.state='completed'
    and w.confirmation_ciphertext is not null and w.confirmation_expires_at<=clock_timestamp();
$$;

-- An ambiguous provider response can be replayed only during its idempotency window.
-- A positively rejected send resets the ambiguity marker and may retry until 72 h.
create function public.mark_lifecycle_erasure_delivery(p_job uuid,p_token uuid,p_phase text)
returns boolean language sql security definer set search_path = '' as $$
  with updated as (
    update billing_internal.erasure_work w
    set confirmation_attempted_at=case
      when p_phase='rejected' then null else coalesce(confirmation_attempted_at,clock_timestamp()) end,
      confirmation_attempt_token=case when p_phase='rejected' then null else coalesce(confirmation_attempt_token,p_token) end
    from public.billing_purge_jobs j where j.id=w.job_id and j.state='completed' and w.job_id=p_job
      and w.worker_token=p_token and w.worker_until>clock_timestamp() and w.confirmation_ciphertext is not null
      and w.confirmation_expires_at>clock_timestamp()
      and ((p_phase='rejected' and w.confirmation_attempt_token=p_token) or (p_phase='attempt'
        and (w.confirmation_attempted_at is null or w.confirmation_attempted_at>clock_timestamp()-interval '23 hours')))
    returning 1
  ) select exists(select 1 from updated);
$$;
revoke all on function public.mark_lifecycle_erasure_delivery(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.mark_lifecycle_erasure_delivery(uuid,uuid,text) to service_role;

create or replace function public.claim_sealed_lifecycle_erasure(p_job uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare work billing_internal.erasure_work%rowtype;
  job public.billing_purge_jobs%rowtype;
begin
  select * into job from public.billing_purge_jobs where id=p_job for update;
  if not found or job.state not in ('irreversible','completed') then return null; end if;
  select * into work from billing_internal.erasure_work where job_id=p_job for update;
  if not found then return null; end if;
  if job.state='completed' and (work.confirmation_ciphertext is null or work.confirmation_expires_at<=clock_timestamp()) then
    update billing_internal.erasure_work set confirmation_ciphertext=null,confirmation_failed_at=case when confirmation_ciphertext is not null then clock_timestamp() else confirmation_failed_at end, confirmation_attempted_at=null,confirmation_attempt_token=null where job_id=p_job;
    return jsonb_build_object('state','done');
  end if;
  if work.worker_until>clock_timestamp() then return null; end if;
  update billing_internal.erasure_work set worker_token=gen_random_uuid(),worker_until=clock_timestamp()+interval '2 minutes'
  where job_id=p_job returning * into work;
  return jsonb_build_object('state',job.state,'token',work.worker_token);
end;
$$;

create or replace function public.release_sealed_lifecycle_erasure(p_job uuid,p_token uuid,p_confirmation_sent boolean)
returns boolean language sql security definer set search_path = '' as $$
  with updated as (
    update billing_internal.erasure_work w set worker_token=null,worker_until=null,
      confirmation_ciphertext=case when p_confirmation_sent then null else w.confirmation_ciphertext end,
      confirmation_attempted_at=case when p_confirmation_sent then null else w.confirmation_attempted_at end,
      confirmation_attempt_token=case when p_confirmation_sent then null else w.confirmation_attempt_token end,
      confirmation_sent_at=case when p_confirmation_sent then clock_timestamp() else w.confirmation_sent_at end
    from public.billing_purge_jobs j where w.job_id=p_job and w.worker_token=p_token and j.id=w.job_id
      and (not p_confirmation_sent or (j.state='completed' and w.confirmation_ciphertext is not null))
    returning 1
  ) select exists(select 1 from updated);
$$;

create or replace function public.get_billing_operations_health()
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
            when w.confirmation_failed_at is not null then 'confirmation_expired'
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
