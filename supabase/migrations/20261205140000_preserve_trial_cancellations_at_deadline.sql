alter table public.billing_checkout_attempts
  add column trial_cancel_refunded_at timestamptz,
  add column trial_cancel_retry_after timestamptz,
  add column trial_cancel_reconciliation_pending boolean not null default false,
  add column trial_cancel_stripe_charge_id text check (trial_cancel_stripe_charge_id ~ '^ch_[A-Za-z0-9]+$'),
  add column trial_cancel_stripe_subscription_id text
    check (trial_cancel_stripe_subscription_id ~ '^sub_[A-Za-z0-9]+$');

create or replace function public.get_test_trial_schedule(p_owner uuid,p_account text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id',a.id,'cycle',m.billing_cycle,'cents',m.amount_cents,'startsAt',a.scheduled_for,
    'state',case
      when a.trial_cancel_reconciliation_pending then 'cancel_pending'
      when a.state='canceled' and a.trial_cancel_refunded_at is not null then 'refund_confirmed'
      when a.state='canceled' then 'canceled'
      when a.state='cancel_pending' then 'cancel_pending'
      when a.trial_schedule_issue is not null then a.trial_schedule_issue
      when a.state='scheduled' then 'scheduled'
      when a.state='awaiting_payment' and a.scheduled_for<=statement_timestamp()+interval '90 seconds'
        then case when a.trial_schedule_first_request_at is null then 'elapsed' else 'verification' end
      when a.stripe_checkout_status='complete' and a.stripe_setup_status='succeeded' then 'awaiting_payment'
      when a.state='awaiting_payment' then 'verifying_setup'
      else 'session_open' end,
    'canPlan',a.state='awaiting_payment' and a.stripe_checkout_status='complete'
      and a.stripe_setup_status='succeeded'
      and (a.scheduled_for>statement_timestamp()+interval '90 seconds' or a.trial_schedule_first_request_at is not null)
      and coalesce(a.trial_schedule_issue,'') not in ('consent','started'),
    'canCancel',((a.state='cancel_pending' or a.trial_cancel_reconciliation_pending) and a.trial_schedule_cancel_requested_at<a.scheduled_for)
      or (a.state in ('scheduled','awaiting_payment') and a.scheduled_for>statement_timestamp()))
  from public.billing_checkout_attempts a
  join public.billing_customers c on (c.context_id,c.id)=(a.context_id,a.billing_customer_id)
  join public.billing_price_mappings m on (m.context_id,m.id)=(a.context_id,a.price_mapping_id)
  where a.context_id=billing_internal.test_checkout_context(p_owner,p_account) and c.owner_id=p_owner
    and a.intent='setup_trial' and a.checkout_origin is not null
    and a.state in ('reserved','session_open','awaiting_payment','scheduled','cancel_pending','canceled')
  order by a.created_at desc,a.id desc limit 1;
$$;

create or replace function public.claim_test_trial_schedule(p_account text,p_action text,p_owner uuid default null,
  p_attempt uuid default null,p_event text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  a public.billing_checkout_attempts%rowtype;
  customer public.billing_customers%rowtype;
  mapping public.billing_price_mappings%rowtype;
  scope_id uuid;
  offer jsonb;
  subject_id uuid:=p_owner;
  attempt_id uuid:=p_attempt;
  received_at timestamptz;
begin
  if p_action is null or p_action not in ('plan','cancel') then return null; end if;
  if p_event is not null then
    if p_action<>'plan' or p_owner is not null or p_attempt is not null then return null; end if;
    select c.owner_id,t.id into subject_id,attempt_id
    from public.billing_stripe_events e
    join public.billing_stripe_contexts s on s.id=e.context_id
    join public.billing_customers c on c.context_id=s.id and c.stripe_customer_id=e.stripe_customer_id
    join public.billing_checkout_attempts t on (t.context_id,t.billing_customer_id)=(c.context_id,c.id)
    where s.mode='test' and s.stripe_account_id=p_account and e.stripe_event_id=p_event
      and e.state='processed' and e.error_code='CHECKOUT_OBSERVED'
      and ((e.event_type='checkout.session.completed' and e.stripe_object_id=t.stripe_checkout_session_id)
        or (e.event_type like 'setup_intent.%' and e.stripe_object_id=t.stripe_setup_intent_id));
  end if;
  if subject_id is null or attempt_id is null or billing_internal.test_checkout_context(subject_id,p_account) is null then return null; end if;
  perform public.lock_owner_dossier_capacity(subject_id);
  scope_id:=billing_internal.test_checkout_context(subject_id,p_account);
  select * into customer from public.billing_customers c where c.context_id=scope_id and c.owner_id=subject_id;
  select * into a from public.billing_checkout_attempts t where t.id=attempt_id and t.context_id=scope_id
    and t.billing_customer_id=customer.id and t.intent='setup_trial' and t.checkout_origin is not null for update;
  if not found then return null; end if;
  if (p_action='cancel' and a.state='canceled' and not a.trial_cancel_reconciliation_pending) or (p_action='plan' and a.state='scheduled') then
    return jsonb_build_object('status','done');
  end if;
  if p_action='cancel' then
    if a.state not in ('awaiting_payment','scheduled','cancel_pending') and not a.trial_cancel_reconciliation_pending then return null; end if;
    if a.trial_schedule_cancel_requested_at is null then
      received_at:=clock_timestamp();
      if received_at>=a.scheduled_for then return jsonb_build_object('status','elapsed'); end if;
      update public.billing_checkout_attempts t set trial_schedule_cancel_requested_at=received_at,state='cancel_pending'
      where t.id=a.id returning * into a;
    elsif a.trial_schedule_cancel_requested_at>=a.scheduled_for then
      return jsonb_build_object('status','elapsed');
    end if;
  end if;
  if a.trial_schedule_lease_until>clock_timestamp() then
    return jsonb_build_object('status',case when p_action='cancel' then 'accepted' else 'busy' end);
  end if;
  if p_action='plan' then
    if a.state<>'awaiting_payment' or a.stripe_checkout_status is distinct from 'complete'
      or a.stripe_setup_status is distinct from 'succeeded' or a.stripe_setup_intent_id is null
      or a.stripe_checkout_session_id is null then return null; end if;
    if a.trial_schedule_first_request_at is null then
      if a.scheduled_for<=clock_timestamp()+interval '90 seconds' then
        update public.billing_checkout_attempts set trial_schedule_issue='elapsed' where id=a.id;
        return jsonb_build_object('status','elapsed');
      end if;
      offer:=public.get_test_checkout_offer(subject_id,p_account);
      if offer->>'status' is distinct from 'ready' or offer->>'intent' is distinct from 'setup_trial'
        or a.scheduled_for is distinct from (offer->>'scheduledFor')::timestamptz
        or a.checkout_consent_token is null or a.checkout_consent_token is distinct from offer->>'version'
        or a.consent_version<>'essential-checkout-v1' then
        update public.billing_checkout_attempts set trial_schedule_issue='consent' where id=a.id;
        return jsonb_build_object('status','consent');
      end if;
    end if;
  else
    if a.stripe_schedule_id is null and a.trial_schedule_first_request_at is null then
      -- No command capable of creating a schedule was authorized.
      update public.billing_checkout_attempts set state='canceled',finished_at=clock_timestamp(),
        trial_schedule_cancel_requested_at=coalesce(a.trial_schedule_cancel_requested_at,clock_timestamp()),
        trial_schedule_issue=null,trial_schedule_lease=null,trial_schedule_lease_until=null where id=a.id;
      return jsonb_build_object('status','done');
    end if;
  end if;
  select * into strict mapping from public.billing_price_mappings where id=a.price_mapping_id and context_id=scope_id;
  update public.billing_checkout_attempts set trial_schedule_lease=gen_random_uuid(),
    trial_schedule_lease_until=clock_timestamp()+interval '120 seconds',trial_schedule_issue=null
    where id=a.id returning * into a;
  return jsonb_build_object('status','claimed','id',a.id,'lease',a.trial_schedule_lease,
    'customer',customer.stripe_customer_id,'session',a.stripe_checkout_session_id,'setup',a.stripe_setup_intent_id,
    'price',mapping.stripe_price_id,'cycle',mapping.billing_cycle,'start',ceil(extract(epoch from a.scheduled_for))::bigint,
    'schedule',a.stripe_schedule_id,'cancelSubscription',a.trial_cancel_stripe_subscription_id,'firstRequest',a.trial_schedule_first_request_at,'paymentMethod',a.trial_schedule_payment_method,
    'mayCancel',p_action='cancel' and (a.state='cancel_pending' or a.trial_cancel_reconciliation_pending) and a.trial_schedule_cancel_requested_at<a.scheduled_for);
end;
$$;

create or replace function public.finish_test_trial_schedule(p_account text,p_attempt uuid,p_lease uuid,p_outcome text,p_schedule text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_outcome is null or p_outcome not in ('scheduled','canceled','refunded','elapsed','verification','started')
    or ((p_outcome in ('scheduled','canceled','refunded')) and p_schedule is null)
    or (p_schedule is not null and p_schedule !~ '^sub_sched_[A-Za-z0-9]+$') then return false; end if;
  update public.billing_checkout_attempts a set
    state=case when p_outcome in ('refunded','canceled') then 'canceled' when p_outcome='scheduled' then 'scheduled' else a.state end,
    finished_at=case when p_outcome in ('canceled','refunded') then coalesce(a.finished_at,clock_timestamp()) else a.finished_at end,
    trial_cancel_reconciliation_pending=a.trial_cancel_reconciliation_pending and p_outcome not in ('canceled','refunded'),
    trial_cancel_refunded_at=case when p_outcome='refunded' then clock_timestamp() else a.trial_cancel_refunded_at end,
    stripe_schedule_id=coalesce(p_schedule,a.stripe_schedule_id),
    trial_schedule_confirmed_at=case when p_outcome='scheduled'
      then coalesce(a.trial_schedule_confirmed_at,clock_timestamp()) else a.trial_schedule_confirmed_at end,
    trial_schedule_issue=case when p_outcome not in ('scheduled','canceled','refunded') then p_outcome end,
    trial_cancel_retry_after=case when (a.state='cancel_pending' or a.trial_cancel_reconciliation_pending) and p_outcome='verification' then clock_timestamp()+interval '5 minutes' end,
    trial_schedule_lease=null,trial_schedule_lease_until=null
  from public.billing_stripe_contexts s
  where a.id=p_attempt and a.context_id=s.id and s.mode='test' and s.stripe_account_id=p_account
    and a.trial_schedule_lease=p_lease and a.trial_schedule_lease_until>clock_timestamp()
    and (a.state in ('awaiting_payment','cancel_pending','scheduled') or a.trial_cancel_reconciliation_pending)
    and (p_outcome<>'scheduled' or (a.state='awaiting_payment' and a.trial_schedule_first_request_at is not null))
    and (p_outcome not in ('canceled','refunded') or ((a.state='cancel_pending' or a.trial_cancel_reconciliation_pending) and a.trial_schedule_cancel_requested_at<a.scheduled_for))
    and (p_outcome<>'refunded' or a.trial_cancel_stripe_subscription_id is not null)
    and (p_outcome<>'canceled' or not a.trial_cancel_reconciliation_pending)
    and (p_schedule is null or a.stripe_schedule_id is null or a.stripe_schedule_id=p_schedule);
  return found;
end;
$$;

create or replace function public.project_test_stripe_invoice(p_account text,p_event text,p_lease uuid,p_proof jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare
  e public.billing_stripe_events%rowtype;
  c public.billing_customers%rowtype;
  a public.billing_checkout_attempts%rowtype;
  m public.billing_price_mappings%rowtype;
  s public.billing_subscriptions%rowtype;
  paid_at timestamptz;
  from_at timestamptz;
  until_at timestamptz;
  at_now timestamptz;
  invoice_id uuid;
  acceptance text;
  is_initial boolean;
begin
  select ev.* into e from public.billing_stripe_events ev join public.billing_stripe_contexts cx on cx.id=ev.context_id
  where cx.mode='test' and cx.stripe_account_id=p_account and ev.stripe_event_id=p_event
    and ev.lease_token=p_lease and ev.state='processing' and ev.lease_until>clock_timestamp()
    and ev.event_type like 'invoice.%' and ev.stripe_object_id=p_proof->>'invoice' for update of ev;
  if not found then return 'lease_invalid'; end if;
  select * into c from public.billing_customers where context_id=e.context_id and stripe_customer_id=e.stripe_customer_id;
  if not found or not billing_internal.stripe_test_rights_enabled(c.owner_id,c.context_id) then return 'scope_disabled'; end if;
  perform public.lock_owner_dossier_capacity(c.owner_id);
  at_now:=clock_timestamp();
  if e.lease_until<=at_now or not billing_internal.stripe_test_rights_enabled(c.owner_id,c.context_id) then return 'lease_invalid'; end if;
  select * into a from public.billing_checkout_attempts t where t.id=(p_proof->>'attempt')::uuid
    and (t.context_id,t.billing_customer_id)=(c.context_id,c.id) and t.checkout_origin is not null for update;
  if found and a.intent='setup_trial' and a.trial_schedule_cancel_requested_at<a.scheduled_for
    then return 'trial_cancellation_pending'; end if;
  if not found or a.state not in ('awaiting_payment','session_open','scheduled','completed') then return 'attempt_terminal'; end if;
  select * into strict m from public.billing_price_mappings where context_id=a.context_id and id=a.price_mapping_id;
  if m.stripe_price_id is distinct from p_proof->>'price' or m.plan_key<>'essential' or m.currency<>'eur'
    or m.amount_cents<>(case m.billing_cycle when 'monthly' then 300 else 3000 end)
    or m.amount_cents is distinct from (p_proof->>'cents')::integer or p_proof->>'currency' is distinct from 'eur'
    or a.checkout_consent_token is null or p_proof->>'status' is distinct from 'active' then return 'proof_mismatch'; end if;
  is_initial:=p_proof->>'reason'='initial';
  if p_proof->>'reason' is null or p_proof->>'reason' not in ('initial','renewal') then return 'proof_mismatch'; end if;
  paid_at:=(p_proof->>'paidAt')::timestamptz;
  from_at:=(p_proof->>'from')::timestamptz;
  until_at:=(p_proof->>'until')::timestamptz;
  if paid_at is null or from_at is null or until_at is null or paid_at>at_now or paid_at<a.consented_at
    or from_at>at_now or until_at<=at_now or until_at<=from_at
    or (p_proof->>'startedAt')::timestamptz>at_now
    or (p_proof->>'cancelAt')::timestamptz<=at_now then return 'period_ineligible'; end if;
  if exists(select 1 from public.billing_invoice_periods ip where ip.context_id=a.context_id
    and ip.stripe_payment_intent_id=p_proof->>'payment' and ip.stripe_invoice_id<>p_proof->>'invoice') then
    return 'payment_already_linked';
  end if;
  select * into s from public.billing_subscriptions bs where bs.context_id=a.context_id
    and bs.stripe_subscription_id=p_proof->>'subscription' for update;
  if found then
    if s.billing_customer_id<>c.id or s.checkout_attempt_id is distinct from a.id or s.price_mapping_id<>m.id
      or s.stripe_status in ('canceled','incomplete_expired') or s.stripe_ended_at is not null then return 'contract_ended'; end if;
    update public.billing_subscriptions set stripe_status='active',
      cancel_effective_at=(p_proof->>'cancelAt')::timestamptz,last_synced_at=at_now where id=s.id;
  else
    if not is_initial then return 'initial_payment_missing'; end if;
    if exists(select 1 from public.billing_subscriptions b where b.context_id=a.context_id and b.checkout_attempt_id=a.id) then
      return 'attempt_already_linked';
    end if;
    if a.intent='setup_trial' then
      if a.state<>'scheduled' or a.stripe_schedule_id is null or a.stripe_schedule_id is distinct from p_proof->>'schedule'
        or a.scheduled_for>from_at or a.scheduled_for>paid_at or a.stripe_setup_status is distinct from 'succeeded' then
        return 'schedule_mismatch';
      end if;
    elsif a.stripe_checkout_session_id is null or a.stripe_checkout_session_id is distinct from p_proof->>'session'
      or paid_at>=a.expires_at then return 'checkout_mismatch';
    end if;
    insert into public.billing_subscriptions(context_id,billing_customer_id,price_mapping_id,checkout_attempt_id,
      stripe_subscription_id,stripe_status,started_at,cancel_effective_at,last_synced_at)
    values(a.context_id,c.id,m.id,a.id,p_proof->>'subscription','active',(p_proof->>'startedAt')::timestamptz,
      (p_proof->>'cancelAt')::timestamptz,at_now) returning * into s;
  end if;
  insert into public.billing_invoice_periods(context_id,billing_subscription_id,price_mapping_id,stripe_invoice_id,
    billing_reason,stripe_status,billed_from,billed_until,currency,amount_due_cents,stripe_reported_paid_at,
    payment_evidence,payment_verified_at,stripe_payment_intent_id)
  values(a.context_id,s.id,m.id,p_proof->>'invoice',p_proof->>'reason','paid',from_at,until_at,'eur',m.amount_cents,
    paid_at,'stripe_verified',at_now,p_proof->>'payment')
  on conflict(context_id,stripe_invoice_id) do nothing returning id into invoice_id;
  if invoice_id is null then
    select id into invoice_id from public.billing_invoice_periods where context_id=a.context_id
      and stripe_invoice_id=p_proof->>'invoice' and billing_subscription_id=s.id and price_mapping_id=m.id
      and billed_from=from_at and billed_until=until_at and stripe_payment_intent_id=p_proof->>'payment';
    if not found then return 'invoice_conflict'; end if;
  end if;
  -- The existing engine checks the consent on the completed attempt atomically.
  -- Roll back that completion if no paid period was admitted.
  begin
    if a.state<>'completed' then
      update public.billing_checkout_attempts set state='completed',finished_at=at_now
      where id=a.id;
    end if;
    acceptance:=public.billing_accept_verified_invoice_at(invoice_id,at_now);
    if acceptance not in ('applied','already_applied') then
      raise sqlstate 'PZ401';
    end if;
  exception when sqlstate 'PZ401' then
    return acceptance;
  end;
  return acceptance;
end;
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
        union all
        select cx.mode,'TRIAL_CANCELLATION_REVIEW',count(*) from public.billing_checkout_attempts a
        join public.billing_stripe_contexts cx on cx.id=a.context_id
        where (a.state='cancel_pending' or a.trial_cancel_reconciliation_pending) and a.trial_schedule_issue='verification'
        group by cx.mode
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

create function public.get_test_trial_cancellation_queue(p_account text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) from (
    select c.owner_id as owner,a.id as attempt
    from public.billing_checkout_attempts a
    join public.billing_customers c on (c.context_id,c.id)=(a.context_id,a.billing_customer_id)
    join public.billing_stripe_contexts cx on cx.id=a.context_id
    where cx.mode='test' and cx.stripe_account_id=p_account and (a.state='cancel_pending' or a.trial_cancel_reconciliation_pending)
      and a.trial_schedule_cancel_requested_at<a.scheduled_for
      and (a.trial_schedule_lease_until is null or a.trial_schedule_lease_until<=statement_timestamp())
      and (a.trial_cancel_retry_after is null or a.trial_cancel_retry_after<=statement_timestamp())
      and billing_internal.test_checkout_context(c.owner_id,p_account)=a.context_id
    order by a.trial_schedule_lease_until nulls first,a.trial_schedule_cancel_requested_at,a.id
    limit 4
  ) q;
$$;
revoke all on function public.get_test_trial_cancellation_queue(text) from public,anon,authenticated,service_role;
grant execute on function public.get_test_trial_cancellation_queue(text) to service_role;


create function public.remember_test_trial_cancel_subscription(p_account text,p_attempt uuid,p_lease uuid,p_subscription text)
returns boolean language sql security definer set search_path = '' as $$
  with updated as (
    update public.billing_checkout_attempts a set trial_cancel_stripe_subscription_id=p_subscription
    from public.billing_stripe_contexts cx
    where cx.id=a.context_id and cx.mode='test' and cx.stripe_account_id=p_account
      and a.id=p_attempt and (a.state='cancel_pending' or a.trial_cancel_reconciliation_pending) and a.trial_schedule_cancel_requested_at<a.scheduled_for
      and a.trial_schedule_lease=p_lease and a.trial_schedule_lease_until>clock_timestamp()
      and p_subscription ~ '^sub_[A-Za-z0-9]+$'
      and (a.trial_cancel_stripe_subscription_id is null or a.trial_cancel_stripe_subscription_id=p_subscription)
    returning 1
  ) select exists(select 1 from updated);
$$;
revoke all on function public.remember_test_trial_cancel_subscription(text,uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.remember_test_trial_cancel_subscription(text,uuid,uuid,text) to service_role;

create unique index billing_cancel_charge_once_idx on public.billing_checkout_attempts(context_id,trial_cancel_stripe_charge_id)
where trial_cancel_stripe_charge_id is not null;

create function public.remember_test_trial_cancel_charge(p_account text,p_attempt uuid,p_lease uuid,p_charge text)
returns boolean language sql security definer set search_path = '' as $$
  with updated as (
    update public.billing_checkout_attempts a set trial_cancel_stripe_charge_id=p_charge
    from public.billing_stripe_contexts cx
    where cx.id=a.context_id and cx.mode='test' and cx.stripe_account_id=p_account
      and a.id=p_attempt and (a.state='cancel_pending' or a.trial_cancel_reconciliation_pending) and a.trial_schedule_cancel_requested_at<a.scheduled_for
      and a.trial_cancel_stripe_subscription_id is not null
      and a.trial_schedule_lease=p_lease and a.trial_schedule_lease_until>clock_timestamp()
      and p_charge ~ '^ch_[A-Za-z0-9]+$'
      and (a.trial_cancel_stripe_charge_id is null or a.trial_cancel_stripe_charge_id=p_charge)
    returning 1
  ) select exists(select 1 from updated);
$$;
create function public.is_test_trial_cancellation_refund(p_account text,p_event text,p_lease uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(
    select 1 from public.billing_stripe_events e
    join public.billing_stripe_contexts cx on cx.id=e.context_id
    join public.billing_customers c on c.context_id=e.context_id and c.stripe_customer_id=e.stripe_customer_id
    join public.billing_checkout_attempts a on (a.context_id,a.billing_customer_id)=(c.context_id,c.id)
    where cx.mode='test' and cx.stripe_account_id=p_account and e.stripe_event_id=p_event
      and e.event_type='charge.refunded' and e.state='processing' and e.lease_token=p_lease
      and e.lease_until>statement_timestamp() and e.stripe_object_id=a.trial_cancel_stripe_charge_id
      and a.trial_schedule_cancel_requested_at<a.scheduled_for
  );
$$;
revoke all on function public.remember_test_trial_cancel_charge(text,uuid,uuid,text),
  public.is_test_trial_cancellation_refund(text,text,uuid) from public,anon,authenticated,service_role;
grant execute on function public.remember_test_trial_cancel_charge(text,uuid,uuid,text),
  public.is_test_trial_cancellation_refund(text,text,uuid) to service_role;

-- A delayed Stripe invoice may arrive after an initially empty reconciliation.
create function public.requeue_test_trial_cancellation_for_paid_invoice(p_account text,p_event text,p_lease uuid,p_subscription text)
returns boolean language sql security definer set search_path = '' as $$
  with matched as (
    select a.id from public.billing_stripe_events e
    join public.billing_stripe_contexts cx on cx.id=e.context_id
    join public.billing_customers c on c.context_id=e.context_id and c.stripe_customer_id=e.stripe_customer_id
    join public.billing_checkout_attempts a on (a.context_id,a.billing_customer_id)=(c.context_id,c.id)
    where cx.mode='test' and cx.stripe_account_id=p_account and e.stripe_event_id=p_event
      and e.event_type like 'invoice.%' and e.state='processing' and e.lease_token=p_lease
      and e.lease_until>statement_timestamp() and a.trial_cancel_stripe_subscription_id=p_subscription
      and a.trial_schedule_cancel_requested_at<a.scheduled_for
      and a.state in ('cancel_pending','canceled')
  ), requeued as (
    update public.billing_checkout_attempts a set trial_cancel_reconciliation_pending=true,trial_cancel_retry_after=null
    from matched where matched.id=a.id and a.state in ('cancel_pending','canceled')
      and a.trial_cancel_refunded_at is null and not a.trial_cancel_reconciliation_pending
    returning 1
  ) select exists(select 1 from matched);
$$;
revoke all on function public.requeue_test_trial_cancellation_for_paid_invoice(text,text,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.requeue_test_trial_cancellation_for_paid_invoice(text,text,uuid,text) to service_role;
