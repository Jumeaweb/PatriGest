-- Retain the existing Test RPC contracts. The Live entry point pins the scope
-- for the duration of one call and uses the same SQL operations.
create table billing_internal.live_stripe_settings (
  context_id uuid primary key references public.billing_stripe_contexts(id),
  processing_enabled boolean not null default false,
  private_checkout_enabled boolean not null default false
);
alter table billing_internal.live_stripe_settings enable row level security;
revoke all on billing_internal.live_stripe_settings from public,anon,authenticated,service_role;

create function billing_internal.stripe_operation_mode()
returns text language sql stable set search_path = '' as $$
  select case when current_setting('patrigest.stripe_operation_mode',true)='live' then 'live' else 'test' end;
$$;
revoke all on function billing_internal.stripe_operation_mode() from public,anon,authenticated,service_role;


create or replace function billing_internal.test_checkout_context(p_owner uuid, p_account text)
returns uuid language sql stable set search_path = '' as $$
  select c.id from public.billing_stripe_contexts c
  join billing_internal.checkout_test_accounts fixture on fixture.context_id=c.id and fixture.owner_id=p_owner and fixture.enabled
  join public.application_user_authorizations u on u.user_id=p_owner and u.status='active' and u.account_mode='autonomous'
  cross join public.billing_runtime_config config
  left join billing_internal.live_stripe_settings live on live.context_id=c.id
  where c.mode=billing_internal.stripe_operation_mode() and c.stripe_account_id=p_account
    and ((c.mode='test' and not config.stripe_sales_enabled) or
      (c.mode='live' and live.processing_enabled and fixture.entitlements_enabled and not exists(
        select 1 from billing_internal.checkout_test_accounts f
        join public.billing_stripe_contexts t on t.id=f.context_id and t.mode='test'
        where f.owner_id=p_owner and f.enabled)))
    and not exists(select 1 from public.platform_administrators a where a.user_id=p_owner)
    and not exists(select 1 from public.billing_purge_jobs j where j.owner_id=p_owner and j.irreversible_at is not null)
    and not exists(select 1 from public.account_trial_purge_requests j
      where j.user_id=p_owner and j.state in ('running','attention_required','completed'))
    and not exists(select 1 from public.account_deletion_document_authorizations a
      where a.account_user_id=p_owner and (a.state='sealed' or (a.state='active' and a.expires_at>statement_timestamp())
        or exists(select 1 from public.account_storage_neutralizations n where n.authorization_id=a.id and n.phase<>'finalized')))
    and not exists(select 1 from public.administrative_account_deletion_authorizations a
      where a.target_user_id=p_owner and (a.state='sealed' or (a.state='active' and a.expires_at>statement_timestamp())));
$$;

create or replace function billing_internal.stripe_test_rights_enabled(p_owner uuid,p_context uuid default null)
returns boolean language sql stable set search_path = '' as $$
  select exists(
    select 1 from billing_internal.checkout_test_accounts f
    join public.billing_stripe_contexts s on s.id=f.context_id and s.mode=billing_internal.stripe_operation_mode()
    where f.owner_id=p_owner and (p_context is null or f.context_id=p_context)
      and f.entitlements_enabled and f.enabled
      and billing_internal.test_checkout_context(p_owner,s.stripe_account_id)=s.id
      and (s.mode='live' or not exists(select 1 from public.billing_runtime_config cfg where cfg.singleton and cfg.commercial_access_enabled))
  );
$$;

create or replace function billing_internal.test_stripe_event_customer(p_account text,p_customer text)
returns uuid language sql stable set search_path = '' as $$
  select c.context_id from public.billing_customers c
  join public.billing_stripe_contexts s on s.id=c.context_id
  where c.stripe_customer_id=p_customer and s.stripe_account_id=p_account and s.mode=billing_internal.stripe_operation_mode()
    and c.context_id=billing_internal.test_checkout_context(c.owner_id,p_account);
$$;

create or replace function public.record_test_checkout_session(p_owner uuid,p_account text,p_attempt uuid,p_session text,p_state text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare scope_id uuid;
  current_offer jsonb;
begin
  if p_state is null or p_state not in ('session_open','awaiting_payment','expired')
    or (p_session is null and p_state<>'expired')
    or (p_session is not null and p_session !~ ('^cs_'||billing_internal.stripe_operation_mode()||'_[A-Za-z0-9]+$'))
    or billing_internal.test_checkout_context(p_owner,p_account) is null then return false; end if;
  perform public.lock_owner_dossier_capacity(p_owner);
  scope_id:=billing_internal.test_checkout_context(p_owner,p_account);
  if p_state='session_open' then
    current_offer:=public.get_test_checkout_offer(p_owner,p_account);
    if current_offer->>'status'<>'ready' then return false; end if;
  end if;
  update public.billing_checkout_attempts a set stripe_checkout_session_id=p_session,state=p_state,
    finished_at=case when p_state='expired' then clock_timestamp() end
  from public.billing_customers c
  where (c.context_id,c.id)=(a.context_id,a.billing_customer_id) and c.owner_id=p_owner
    and a.context_id=scope_id and a.id=p_attempt and a.checkout_origin is not null
    and (p_state<>'session_open' or a.checkout_consent_token=current_offer->>'version')
    and (a.stripe_checkout_session_id is null or a.stripe_checkout_session_id=p_session)
    and (p_session is not null or (a.state='reserved' and a.expires_at<=statement_timestamp()))
    and (a.state in ('reserved','session_open') or (a.state='awaiting_payment' and p_state='awaiting_payment'));
  return found or exists(select 1 from public.billing_checkout_attempts a
    join public.billing_customers c on (c.context_id,c.id)=(a.context_id,a.billing_customer_id)
    where a.context_id=scope_id and c.owner_id=p_owner and a.id=p_attempt
      and (p_state<>'session_open' or a.checkout_consent_token=current_offer->>'version')
      and a.stripe_checkout_session_id is not distinct from p_session and a.state=p_state);
end;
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
    where s.mode=billing_internal.stripe_operation_mode() and s.stripe_account_id=p_account and e.stripe_event_id=p_event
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
  where a.id=p_attempt and a.context_id=s.id and s.mode=billing_internal.stripe_operation_mode() and s.stripe_account_id=p_account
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

create or replace function public.get_test_trial_cancellation_queue(p_account text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) from (
    select c.owner_id as owner,a.id as attempt
    from public.billing_checkout_attempts a
    join public.billing_customers c on (c.context_id,c.id)=(a.context_id,a.billing_customer_id)
    join public.billing_stripe_contexts cx on cx.id=a.context_id
    where cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account and (a.state='cancel_pending' or a.trial_cancel_reconciliation_pending)
      and a.trial_schedule_cancel_requested_at<a.scheduled_for
      and (a.trial_schedule_lease_until is null or a.trial_schedule_lease_until<=statement_timestamp())
      and (a.trial_cancel_retry_after is null or a.trial_cancel_retry_after<=statement_timestamp())
      and billing_internal.test_checkout_context(c.owner_id,p_account)=a.context_id
    order by a.trial_schedule_lease_until nulls first,a.trial_schedule_cancel_requested_at,a.id
    limit 4
  ) q;
$$;

create or replace function public.remember_test_trial_cancel_subscription(p_account text,p_attempt uuid,p_lease uuid,p_subscription text)
returns boolean language sql security definer set search_path = '' as $$
  with updated as (
    update public.billing_checkout_attempts a set trial_cancel_stripe_subscription_id=p_subscription
    from public.billing_stripe_contexts cx
    where cx.id=a.context_id and cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account
      and a.id=p_attempt and (a.state='cancel_pending' or a.trial_cancel_reconciliation_pending) and a.trial_schedule_cancel_requested_at<a.scheduled_for
      and a.trial_schedule_lease=p_lease and a.trial_schedule_lease_until>clock_timestamp()
      and p_subscription ~ '^sub_[A-Za-z0-9]+$'
      and (a.trial_cancel_stripe_subscription_id is null or a.trial_cancel_stripe_subscription_id=p_subscription)
    returning 1
  ) select exists(select 1 from updated);
$$;

create or replace function public.remember_test_trial_cancel_charge(p_account text,p_attempt uuid,p_lease uuid,p_charge text)
returns boolean language sql security definer set search_path = '' as $$
  with updated as (
    update public.billing_checkout_attempts a set trial_cancel_stripe_charge_id=p_charge
    from public.billing_stripe_contexts cx
    where cx.id=a.context_id and cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account
      and a.id=p_attempt and (a.state='cancel_pending' or a.trial_cancel_reconciliation_pending) and a.trial_schedule_cancel_requested_at<a.scheduled_for
      and a.trial_cancel_stripe_subscription_id is not null
      and a.trial_schedule_lease=p_lease and a.trial_schedule_lease_until>clock_timestamp()
      and p_charge ~ '^ch_[A-Za-z0-9]+$'
      and (a.trial_cancel_stripe_charge_id is null or a.trial_cancel_stripe_charge_id=p_charge)
    returning 1
  ) select exists(select 1 from updated);
$$;

create or replace function public.is_test_trial_cancellation_refund(p_account text,p_event text,p_lease uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(
    select 1 from public.billing_stripe_events e
    join public.billing_stripe_contexts cx on cx.id=e.context_id
    join public.billing_customers c on c.context_id=e.context_id and c.stripe_customer_id=e.stripe_customer_id
    join public.billing_checkout_attempts a on (a.context_id,a.billing_customer_id)=(c.context_id,c.id)
    where cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account and e.stripe_event_id=p_event
      and e.event_type='charge.refunded' and e.state='processing' and e.lease_token=p_lease
      and e.lease_until>statement_timestamp() and e.stripe_object_id=a.trial_cancel_stripe_charge_id
      and a.trial_schedule_cancel_requested_at<a.scheduled_for
  );
$$;

create or replace function public.requeue_test_trial_cancellation_for_paid_invoice(p_account text,p_event text,p_lease uuid,p_subscription text)
returns boolean language sql security definer set search_path = '' as $$
  with matched as (
    select a.id from public.billing_stripe_events e
    join public.billing_stripe_contexts cx on cx.id=e.context_id
    join public.billing_customers c on c.context_id=e.context_id and c.stripe_customer_id=e.stripe_customer_id
    join public.billing_checkout_attempts a on (a.context_id,a.billing_customer_id)=(c.context_id,c.id)
    where cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account and e.stripe_event_id=p_event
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

create or replace function public.receive_test_stripe_event(p_account text,p_event text,p_type text,
    p_object text,p_customer text,p_created timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare scope_id uuid; customer_owner uuid;
begin
  if not exists (select 1 from public.billing_stripe_contexts s where s.stripe_account_id=p_account and s.mode=billing_internal.stripe_operation_mode()) then
    raise exception using errcode='22023',message=case when billing_internal.stripe_operation_mode()='test'
      then 'Contexte Stripe Test absent.' else 'Contexte Stripe Live absent.' end;
  end if;
  select c.owner_id into customer_owner from public.billing_customers c join public.billing_stripe_contexts cx on cx.id=c.context_id
  where cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account and c.stripe_customer_id=p_customer;
  if customer_owner is not null then perform public.lock_owner_dossier_capacity(customer_owner); end if;
  if exists(select 1 from public.billing_customers c join public.billing_stripe_contexts cx on cx.id=c.context_id
    where cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account and c.stripe_customer_id=p_customer
      and c.erasure_sealed_at is not null) then
    -- Retain the observation for manual reconciliation without projecting rights.
    if p_type='invoice.paid' and p_object ~ '^in_[A-Za-z0-9]+$' then
      insert into public.billing_stripe_events(context_id,stripe_event_id,event_type,stripe_object_id,stripe_customer_id,
        stripe_created_at,state,processed_at,error_code)
      select c.context_id,p_event,p_type,p_object,p_customer,p_created,'ignored',clock_timestamp(),'ERASURE_LATE_PAYMENT_REVIEW'
      from public.billing_customers c join public.billing_stripe_contexts cx on cx.id=c.context_id
      where cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account and c.stripe_customer_id=p_customer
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

create or replace function public.claim_test_stripe_event(p_account text,p_event text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare item public.billing_stripe_events%rowtype;
begin
  if current_setting('transaction_isolation') not in ('read committed','read uncommitted') then
    raise exception using errcode='25000',message='Le traitement Stripe exige READ COMMITTED.';
  end if;
  select e.* into item
  from public.billing_stripe_events e join public.billing_stripe_contexts s on s.id=e.context_id
  where s.stripe_account_id=p_account and s.mode=billing_internal.stripe_operation_mode() and (p_event is null or e.stripe_event_id=p_event)
    and e.stripe_customer_id is not null and e.stripe_object_id is not null
    and ((e.state in ('pending','retry') and e.available_at<=statement_timestamp())
      or (e.state='processing' and e.lease_until<=statement_timestamp()))
    and not exists(select 1 from public.billing_stripe_events running where running.context_id=e.context_id
      and running.stripe_customer_id=e.stripe_customer_id and running.state='processing' and running.lease_until>statement_timestamp())
  order by e.available_at,e.received_at,e.stripe_event_id limit 1 for update of e skip locked;
  if not found or not pg_try_advisory_xact_lock(hashtextextended('stripe-operation:'||item.context_id||':'||item.stripe_customer_id,0)) then
    return null;
  end if;
  if exists(select 1 from public.billing_stripe_events running where running.context_id=item.context_id
      and running.stripe_customer_id=item.stripe_customer_id and running.state='processing' and running.lease_until>clock_timestamp()) then
    return null;
  end if;
  if billing_internal.test_stripe_event_customer(p_account,item.stripe_customer_id) is distinct from item.context_id then
    update public.billing_stripe_events set state='ignored',lease_token=null,lease_until=null,
      processed_at=clock_timestamp(),error_code='CUSTOMER_OUT_OF_SCOPE'
      where context_id=item.context_id and stripe_event_id=item.stripe_event_id;
    return null;
  end if;
  if item.attempts>=8 then
    update public.billing_stripe_events set state='dead_letter',lease_token=null,lease_until=null,error_code='LEASE_EXPIRED'
      where context_id=item.context_id and stripe_event_id=item.stripe_event_id;
    return null;
  end if;
  update public.billing_stripe_events set state='processing',attempts=attempts+1,
    lease_token=gen_random_uuid(),lease_until=clock_timestamp()+interval '90 seconds'
  where context_id=item.context_id and stripe_event_id=item.stripe_event_id returning * into item;
  return jsonb_build_object('id',item.stripe_event_id,'type',item.event_type,'object',item.stripe_object_id,
    'customer',item.stripe_customer_id,'lease',item.lease_token);
end;
$$;

create or replace function public.finish_test_stripe_event(p_account text,p_event text,p_lease uuid,p_outcome text,p_code text,
  p_attempt uuid default null,p_session text default null,p_session_status text default null,
  p_setup text default null,p_setup_status text default null,p_mode text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  item public.billing_stripe_events%rowtype;
  subject public.billing_customers%rowtype;
  attempt public.billing_checkout_attempts%rowtype;
  outcome text:=p_outcome;
  code text:=p_code;
begin
  if p_outcome is null or p_outcome not in ('processed','ignored','retry') then return false; end if;
  select e.* into item from public.billing_stripe_events e join public.billing_stripe_contexts s on s.id=e.context_id
  where s.mode=billing_internal.stripe_operation_mode() and s.stripe_account_id=p_account and e.stripe_event_id=p_event
    and e.state='processing' and e.lease_token=p_lease and e.lease_until>clock_timestamp() for update of e;
  if not found then return false; end if;
  select * into subject from public.billing_customers c
    where c.context_id=item.context_id and c.stripe_customer_id=item.stripe_customer_id;
  if outcome='processed' and billing_internal.test_stripe_event_customer(p_account,item.stripe_customer_id)=item.context_id then
    perform public.lock_owner_dossier_capacity(subject.owner_id);
  end if;
  if item.lease_until<=clock_timestamp() then return false; end if;
  if billing_internal.test_stripe_event_customer(p_account,item.stripe_customer_id) is distinct from item.context_id then
    outcome:='ignored'; code:='CUSTOMER_OUT_OF_SCOPE';
  end if;
  if outcome='processed' and p_attempt is not null then
    select * into attempt from public.billing_checkout_attempts a
    where a.id=p_attempt and a.context_id=item.context_id and a.billing_customer_id=subject.id
      and a.checkout_origin is not null for update;
    if not found or (attempt.stripe_checkout_session_id is not null and attempt.stripe_checkout_session_id is distinct from p_session)
      or p_session is null or p_session !~ ('^cs_'||billing_internal.stripe_operation_mode()||'_[A-Za-z0-9]+$')
      or p_session_status is null or p_session_status not in ('open','complete','expired')
      or p_mode is distinct from (case when attempt.intent='setup_trial' then 'setup' else 'subscription' end)
      or (attempt.stripe_setup_intent_id is not null and p_setup is not null and attempt.stripe_setup_intent_id<>p_setup)
      or (p_setup is not null and (attempt.intent<>'setup_trial' or p_setup !~ '^seti_[A-Za-z0-9]+$'))
      or ((p_setup is null)<>(p_setup_status is null))
      or (attempt.intent='setup_trial' and p_session_status='complete' and p_setup_status is distinct from 'succeeded') then
      outcome:='ignored'; code:='ATTEMPT_MISMATCH';
    elsif attempt.state in ('reserved','session_open','awaiting_payment')
      and (attempt.stripe_checkout_status is null or attempt.stripe_checkout_status='open' or attempt.stripe_checkout_status=p_session_status)
      and (attempt.state<>'awaiting_payment' or p_session_status='complete')
      and (attempt.stripe_setup_status is null or attempt.stripe_setup_status not in ('succeeded','canceled')
        or p_setup_status is null or attempt.stripe_setup_status=p_setup_status) then
      update public.billing_checkout_attempts seta set stripe_checkout_session_id=p_session,stripe_checkout_status=p_session_status,
        stripe_setup_intent_id=coalesce(p_setup,seta.stripe_setup_intent_id),
        stripe_setup_status=coalesce(p_setup_status,seta.stripe_setup_status),
        state=case p_session_status when 'expired' then 'expired' when 'complete' then 'awaiting_payment' else 'session_open' end,
        finished_at=case when p_session_status='expired' then clock_timestamp() end
      where seta.id=p_attempt;
    else
      outcome:='ignored'; code:='ATTEMPT_TERMINAL';
    end if;
  end if;
  update public.billing_stripe_events e set
    state=case when outcome='retry' and item.attempts>=8 then 'dead_letter' else outcome end,
    error_code=code,lease_token=null,lease_until=null,
    processed_at=case when outcome in ('processed','ignored') then clock_timestamp() end,
    available_at=case when outcome='retry' then clock_timestamp()+make_interval(secs=>least(3600,15*(2^item.attempts)::integer))
      else available_at end
  where e.context_id=item.context_id and e.stripe_event_id=item.stripe_event_id;
  return true;
end;
$$;

create or replace function public.get_test_stripe_event_queue(p_account text)
returns jsonb language sql stable security definer set search_path = '' as $$
  with events as (
    select e.* from public.billing_stripe_events e
    join public.billing_stripe_contexts s on s.id=e.context_id
    where s.mode=billing_internal.stripe_operation_mode() and s.stripe_account_id=p_account
  )
  select jsonb_build_object(
    'ready',coalesce((
      select jsonb_agg(candidate.stripe_event_id order by candidate.available_at,candidate.received_at)
      from (select stripe_event_id,available_at,received_at from events
        where (state in ('pending','retry') and available_at<=statement_timestamp())
          or (state='processing' and lease_until<=statement_timestamp())
        order by available_at,received_at limit 4) candidate
    ),'[]'::jsonb),
    'blocked',(select count(*) from events where state='dead_letter'
      or (state in ('pending','retry','processing') and received_at<=statement_timestamp()-interval '15 minutes')));
$$;

create or replace function public.observe_test_stripe_subscription(p_account text,p_event text,p_lease uuid,p_status text,
    p_ended timestamptz default null,p_cancel timestamptz default null,p_end_reason text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  e public.billing_stripe_events%rowtype;
  subject uuid;
begin
  select ev.* into e from public.billing_stripe_events ev join public.billing_stripe_contexts cx on cx.id=ev.context_id
  where cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account and ev.stripe_event_id=p_event
    and ev.lease_token=p_lease and ev.state='processing' and ev.lease_until>clock_timestamp()
    and ev.event_type like 'customer.subscription.%' for update of ev;
  if not found then return false; end if;
  select c.owner_id into subject from public.billing_customers c
    where c.context_id=e.context_id and c.stripe_customer_id=e.stripe_customer_id;
  if not billing_internal.stripe_test_rights_enabled(subject,e.context_id) then return false; end if;
  perform public.lock_owner_dossier_capacity(subject);
  if e.lease_until<=clock_timestamp() then return false; end if;
  update public.billing_subscriptions s set stripe_status=p_status,cancel_effective_at=p_cancel,
    stripe_ended_at=p_ended,end_reason=case when p_ended is not null then
      case when p_end_reason in ('voluntary','nonpayment') then p_end_reason else 'unknown' end end,
    last_synced_at=clock_timestamp()
  from public.billing_customers c where (c.context_id,c.id)=(s.context_id,s.billing_customer_id)
    and s.context_id=e.context_id and s.stripe_subscription_id=e.stripe_object_id and c.owner_id=subject
    and s.stripe_ended_at is null and s.stripe_status not in ('canceled','incomplete_expired');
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
  cadence billing_internal.subscription_cadence_changes%rowtype;
  paid_at timestamptz;
  from_at timestamptz;
  until_at timestamptz;
  at_now timestamptz;
  invoice_id uuid;
  acceptance text;
  is_initial boolean;
begin
  select ev.* into e from public.billing_stripe_events ev join public.billing_stripe_contexts cx on cx.id=ev.context_id
  where cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account and ev.stripe_event_id=p_event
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
  from_at:=(p_proof->>'from')::timestamptz;
  select * into s from public.billing_subscriptions bs where bs.context_id=a.context_id
    and bs.stripe_subscription_id=p_proof->>'subscription' for update;
  if s.id is not null and (s.billing_customer_id<>c.id or s.checkout_attempt_id is distinct from a.id
      or s.stripe_status in ('canceled','incomplete_expired') or s.stripe_ended_at is not null) then return 'contract_ended'; end if;
  if p_proof->>'transition' is not null then
    select * into cadence from billing_internal.subscription_cadence_changes d
    where d.context_id=s.context_id and d.subscription_id=s.id and d.id::text=p_proof->>'transition'
      and d.effective_at=from_at
      and d.stripe_schedule_id=p_proof->>'schedule'
      and ((d.applied_at is null and d.cancellation_requested_at is null and d.old_price_mapping_id=s.price_mapping_id
            and d.effective_at=(select max(p.paid_until) from billing_internal.accepted_invoice_periods p where p.subscription_id=s.id))
        or (d.applied_at is not null and d.new_price_mapping_id=s.price_mapping_id and exists (
            select 1 from public.billing_invoice_periods i join billing_internal.accepted_invoice_periods p on p.invoice_id=i.id
            where i.context_id=d.context_id and i.billing_subscription_id=d.subscription_id
              and i.stripe_invoice_id=p_proof->>'invoice' and i.stripe_payment_intent_id=p_proof->>'payment'
              and i.billed_from=d.effective_at and i.price_mapping_id=d.new_price_mapping_id)))
      and p_proof->>'reason'='renewal' and a.state='completed';
    if not found then return 'transition_mismatch'; end if;
  end if;
  if p_proof->>'providerReason'='subscription_update' and cadence.id is null then return 'transition_mismatch'; end if;
  select * into strict m from public.billing_price_mappings where context_id=a.context_id
    and id=coalesce(cadence.new_price_mapping_id,s.price_mapping_id,a.price_mapping_id);
  if m.stripe_price_id is distinct from p_proof->>'price' or m.plan_key<>'essential' or m.currency<>'eur'
    or m.amount_cents<>(case m.billing_cycle when 'monthly' then 300 else 3000 end)
    or m.amount_cents is distinct from (p_proof->>'cents')::integer or p_proof->>'currency' is distinct from 'eur'
    or a.checkout_consent_token is null or p_proof->>'status' is distinct from 'active' then return 'proof_mismatch'; end if;
  is_initial:=p_proof->>'reason'='initial';
  if p_proof->>'reason' is null or p_proof->>'reason' not in ('initial','renewal') then return 'proof_mismatch'; end if;
  paid_at:=(p_proof->>'paidAt')::timestamptz;
  until_at:=(p_proof->>'until')::timestamptz;
  if paid_at is null or from_at is null or until_at is null or paid_at>at_now or paid_at<a.consented_at
    or (cadence.id is not null and paid_at<cadence.effective_at)
    or from_at>at_now or until_at<=at_now or until_at<=from_at
    or (p_proof->>'startedAt')::timestamptz>at_now
    or (p_proof->>'cancelAt')::timestamptz<=at_now then return 'period_ineligible'; end if;
  if exists(select 1 from public.billing_invoice_periods ip where ip.context_id=a.context_id
    and ip.stripe_payment_intent_id=p_proof->>'payment' and ip.stripe_invoice_id<>p_proof->>'invoice') then
    return 'payment_already_linked';
  end if;
  if s.id is not null then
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
    if cadence.id is not null then
      update public.billing_subscriptions set price_mapping_id=m.id where id=s.id;
    end if;
    acceptance:=public.billing_accept_verified_invoice_at(invoice_id,at_now);
    if acceptance not in ('applied','already_applied') then
      raise sqlstate 'PZ401';
    end if;
    if cadence.id is not null then
      update billing_internal.subscription_cadence_changes set applied_at=coalesce(applied_at,at_now) where id=cadence.id;
    end if;
  exception when sqlstate 'PZ401' then
    return acceptance;
  end;
  return acceptance;
end;
$$;

create or replace function public.record_test_payment_incident(p_account text,p_event text,p_lease uuid,
  p_intent text,p_kind text,p_status text,p_refunded bigint,p_captured bigint)
returns text language plpgsql security definer set search_path = '' as $$
declare
  item record;
  invoice record;
  category text;
  at_now timestamptz := clock_timestamp();
begin
  select e.*,c.owner_id,c.id as customer_id into item from public.billing_stripe_events e
  join public.billing_stripe_contexts cx on cx.id=e.context_id and cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account
  join public.billing_customers c on c.context_id=e.context_id and c.stripe_customer_id=e.stripe_customer_id
  where e.stripe_event_id=p_event and e.state='processing' and e.lease_token=p_lease and e.lease_until>at_now;
  if not found or not billing_internal.stripe_test_rights_enabled(item.owner_id,item.context_id) then return 'OUT_OF_SCOPE'; end if;
  perform public.lock_owner_dossier_capacity(item.owner_id);
  if not exists (select 1 from public.billing_stripe_events e where e.context_id=item.context_id and e.stripe_event_id=p_event
    and e.lease_token=p_lease and e.lease_until>clock_timestamp()) then return 'OUT_OF_SCOPE'; end if;
  select i.*,p.paid_until, p.applied_at into invoice
  from public.billing_invoice_periods i join billing_internal.accepted_invoice_periods p on p.invoice_id=i.id
  join public.billing_subscriptions s on s.id=i.billing_subscription_id
  where i.context_id=item.context_id and s.billing_customer_id=item.customer_id
    and i.stripe_payment_intent_id=p_intent and i.payment_evidence='stripe_verified';
  if not found then return 'INVOICE_UNLINKED'; end if;
  if item.event_type='charge.refunded' and p_kind='refund' and p_refunded>0
    and p_refunded<=p_captured and p_captured=invoice.amount_due_cents then
    category := case when p_refunded<p_captured then 'refund_partial'
      when at_now>=invoice.paid_until or not exists(select 1 from public.billing_resolve_entitlements_at(item.owner_id,at_now) d
        where d.subscription_id=invoice.billing_subscription_id and d.commercial_state='paid')
        then 'refund_historical' else 'refund_current' end;
  elsif p_kind='dispute' and item.event_type in ('charge.dispute.created','charge.dispute.closed','charge.dispute.updated') then
    category := case when p_status='won' then 'dispute_won'
      when p_status='lost' then 'dispute_lost'
      when p_status='fraud' then 'fraud'
      when p_status='open' then 'dispute_open' end;
  end if;
  if category is null then return 'INCIDENT_INADMISSIBLE'; end if;
  insert into billing_internal.payment_incident_reviews(context_id,stripe_event_id,invoice_id,stripe_object_id,category)
  values(item.context_id,p_event,invoice.id,item.stripe_object_id,category) on conflict do nothing;
  return 'INCIDENT_RECORDED';
end;
$$;

create or replace function public.record_test_payment_incident_details(p_account text,p_event text,p_lease uuid,
  p_intent text,p_kind text,p_status text,p_refunded bigint,p_captured bigint,p_amount bigint,
  p_stripe_reason text,p_stripe_status text,p_reply_by timestamptz)
returns text language plpgsql security definer set search_path = '' as $$
declare
  result text;
  incident billing_internal.payment_incident_reviews%rowtype;
  notice_key text;
  at_now timestamptz := clock_timestamp();
begin
  result:=public.record_test_payment_incident(p_account,p_event,p_lease,p_intent,p_kind,p_status,p_refunded,p_captured);
  if result<>'INCIDENT_RECORDED' then return result; end if;
  update billing_internal.payment_incident_reviews r
  set amount_cents=case when p_amount>=0 then p_amount end,
      stripe_reason=case when p_stripe_reason ~ '^[a-z_]{1,64}$' then p_stripe_reason end,
      stripe_status=case when p_stripe_status ~ '^[a-z_]{1,64}$' then p_stripe_status end,
      reply_by=p_reply_by
  from public.billing_stripe_contexts cx
  where r.context_id=cx.id and cx.mode=billing_internal.stripe_operation_mode() and cx.stripe_account_id=p_account
    and r.stripe_event_id=p_event and r.stripe_status is null
  returning r.* into incident;
  if not found or not exists(select 1 from public.billing_runtime_config where notifications_enabled) then return result; end if;

  notice_key:=concat_ws(':',incident.context_id,incident.stripe_object_id,incident.category,
    case when p_kind='refund' then p_refunded::text end);
  insert into public.billing_notification_jobs(payment_incident_id,payment_incident_key,notification_code,due_at,deadline_at)
  values(incident.id,notice_key,'payment_'||incident.category,at_now,incident.reply_by)
  on conflict (payment_incident_key) do nothing;

  if incident.reply_by>at_now and incident.stripe_status in ('needs_response','warning_needs_response') then
    insert into public.billing_notification_jobs(payment_incident_id,payment_incident_key,notification_code,due_at,deadline_at)
    values(incident.id,concat_ws(':',incident.context_id,incident.stripe_object_id,'reply',extract(epoch from incident.reply_by)),
      'payment_reply_reminder',greatest(at_now,incident.reply_by-interval '24 hours'),incident.reply_by)
    on conflict (payment_incident_key) do nothing;
  end if;
  return result;
end;
$$;

create or replace function public.decide_test_payment_incident(p_review uuid,p_actor uuid,p_disposition text,p_reason text,
  p_account text,p_object text,p_intent text,p_kind text,p_status text,p_refunded bigint,p_captured bigint)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  review record;
  at_now timestamptz;
  decision record;
begin
  if p_disposition is null or p_disposition not in ('maintain','suspend')
    or p_reason is null or length(btrim(p_reason)) not between 1 and 500
    or not exists(select 1 from public.platform_administrators a where a.user_id=p_actor)
    then raise exception using errcode='42501',message='Décision administrative non autorisée.'; end if;
  select r.*,c.owner_id,s.id as subscription_id,cx.stripe_account_id,i.stripe_payment_intent_id,p.paid_until,
    i.amount_due_cents,e.stripe_created_at
  into review from billing_internal.payment_incident_reviews r
  join public.billing_stripe_events e on (e.context_id,e.stripe_event_id)=(r.context_id,r.stripe_event_id)
  join public.billing_invoice_periods i on i.id=r.invoice_id
  join billing_internal.accepted_invoice_periods p on p.invoice_id=i.id
  join public.billing_subscriptions s on s.id=i.billing_subscription_id
  join public.billing_customers c on c.id=s.billing_customer_id
  join public.billing_stripe_contexts cx on cx.id=r.context_id and cx.mode=billing_internal.stripe_operation_mode()
  where r.id=p_review;
  if not found or p_actor=review.owner_id or p_account is distinct from review.stripe_account_id
    or p_object is distinct from review.stripe_object_id or p_intent is distinct from review.stripe_payment_intent_id
    then return false; end if;
  perform public.lock_owner_dossier_capacity(review.owner_id);
  at_now := clock_timestamp();
  if not billing_internal.stripe_test_rights_enabled(review.owner_id,review.context_id) then return false; end if;
  if exists (select 1 from billing_internal.payment_incident_reviews newer
    join public.billing_stripe_events e on (e.context_id,e.stripe_event_id)=(newer.context_id,newer.stripe_event_id)
    where newer.context_id=review.context_id and newer.stripe_object_id=review.stripe_object_id
      and (e.stripe_created_at,newer.observed_at,newer.id)>(review.stripe_created_at,review.observed_at,review.id))
    then return false; end if;
  select * into strict decision from public.billing_resolve_entitlements_at(review.owner_id,at_now);
  if p_disposition='suspend' and (decision.access_source<>'commercial'
    or decision.subscription_id is distinct from review.subscription_id
    or not coalesce((
      (review.category='refund_current' and p_kind='refund' and p_refunded=p_captured
        and p_captured=review.amount_due_cents and review.paid_until>at_now and decision.commercial_state='paid')
      or (review.category='dispute_lost' and p_kind='dispute' and p_status='lost')
      or (review.category='fraud' and p_kind='dispute' and p_status='fraud')
    ),false)) then return false; end if;
  update billing_internal.payment_incident_reviews set disposition=p_disposition,decided_at=at_now,
    decided_by=p_actor,reason=btrim(p_reason) where id=p_review and disposition is null;
  if not found then return false; end if;
  if p_disposition='suspend' then
    insert into billing_internal.billing_contract_access_ends(subscription_id,review_id,effective_at)
    values(review.subscription_id,p_review,at_now);
    perform public.billing_record_lifecycle_at(review.owner_id,at_now);
  end if;
  return true;
end;
$$;

-- Explicit dispatch table, with a fixed session setting and no dynamic SQL.
create function public.run_stripe_live_operation(p_operation text,p_input jsonb)
returns jsonb language plpgsql security definer
set search_path = '' as $$
declare
  input record;
  private_checkout boolean;
  previous_mode text := current_setting('patrigest.stripe_operation_mode',true);
  result jsonb;
begin
  if jsonb_typeof(p_input) is distinct from 'object' then return null; end if;
  select settings.private_checkout_enabled into private_checkout
  from billing_internal.live_stripe_settings settings
  join public.billing_stripe_contexts context on context.id=settings.context_id
    and context.mode='live' and context.stripe_account_id=p_input->>'p_account'
  where settings.processing_enabled;
  if not found then return null; end if;
  if p_operation in ('get_checkout_offer','reserve_checkout') and not private_checkout
    and not exists(select 1 from public.billing_runtime_config where stripe_sales_enabled) then
    return jsonb_build_object('status','disabled');
  end if;
  select * into input from jsonb_to_record(p_input) as args(
    p_owner uuid,
    p_account text,
    p_cycle text,
    p_version text,
    p_origin text,
    p_conversion boolean,
    p_customer text,
    p_attempt uuid,
    p_session text,
    p_state text,
    p_action text,
    p_event text,
    p_lease uuid,
    p_method text,
    p_outcome text,
    p_schedule text,
    p_subscription text,
    p_charge text,
    p_type text,
    p_object text,
    p_created timestamptz,
    p_code text,
    p_session_status text,
    p_setup text,
    p_setup_status text,
    p_mode text,
    p_status text,
    p_ended timestamptz,
    p_cancel timestamptz,
    p_end_reason text,
    p_proof jsonb,
    p_intent text,
    p_kind text,
    p_refunded bigint,
    p_captured bigint,
    p_amount bigint,
    p_stripe_reason text,
    p_stripe_status text,
    p_reply_by timestamptz,
    p_review uuid,
    p_actor uuid,
    p_disposition text,
    p_reason text,
    p_effective timestamptz,
    p_change uuid,
    p_confirm boolean,
    p_resume boolean
  );
  perform set_config('patrigest.stripe_operation_mode','live',true);
  case p_operation
    when 'get_checkout_offer' then result:=to_jsonb(public.get_test_checkout_offer(input.p_owner, input.p_account));
    when 'reserve_checkout' then result:=to_jsonb(public.reserve_test_checkout(input.p_owner, input.p_account, input.p_cycle, input.p_version, input.p_origin, input.p_conversion, input.p_customer));
    when 'get_checkout_attempt' then result:=to_jsonb(public.get_test_checkout_attempt(input.p_owner, input.p_account, input.p_attempt));
    when 'record_checkout_session' then result:=to_jsonb(public.record_test_checkout_session(input.p_owner, input.p_account, input.p_attempt, input.p_session, input.p_state));
    when 'is_stripe_billing_account' then result:=to_jsonb(public.is_test_stripe_billing_account(input.p_owner, input.p_account));
    when 'get_billing_portal_subject' then result:=to_jsonb(public.get_test_billing_portal_subject(input.p_owner, input.p_account));
    when 'get_trial_schedule' then result:=to_jsonb(public.get_test_trial_schedule(input.p_owner, input.p_account));
    when 'claim_trial_schedule' then result:=to_jsonb(public.claim_test_trial_schedule(input.p_account, input.p_action, input.p_owner, input.p_attempt, input.p_event));
    when 'authorize_trial_schedule_create' then result:=to_jsonb(public.authorize_test_trial_schedule_create(input.p_account, input.p_attempt, input.p_lease, input.p_method));
    when 'finish_trial_schedule' then result:=to_jsonb(public.finish_test_trial_schedule(input.p_account, input.p_attempt, input.p_lease, input.p_outcome, input.p_schedule));
    when 'get_trial_cancellation_queue' then result:=to_jsonb(public.get_test_trial_cancellation_queue(input.p_account));
    when 'remember_trial_cancel_subscription' then result:=to_jsonb(public.remember_test_trial_cancel_subscription(input.p_account, input.p_attempt, input.p_lease, input.p_subscription));
    when 'remember_trial_cancel_charge' then result:=to_jsonb(public.remember_test_trial_cancel_charge(input.p_account, input.p_attempt, input.p_lease, input.p_charge));
    when 'is_trial_cancellation_refund' then result:=to_jsonb(public.is_test_trial_cancellation_refund(input.p_account, input.p_event, input.p_lease));
    when 'requeue_trial_cancellation_for_paid_invoice' then result:=to_jsonb(public.requeue_test_trial_cancellation_for_paid_invoice(input.p_account, input.p_event, input.p_lease, input.p_subscription));
    when 'receive_stripe_event' then result:=to_jsonb(public.receive_test_stripe_event(input.p_account, input.p_event, input.p_type, input.p_object, input.p_customer, input.p_created));
    when 'claim_stripe_event' then result:=to_jsonb(public.claim_test_stripe_event(input.p_account, input.p_event));
    when 'finish_stripe_event' then result:=to_jsonb(public.finish_test_stripe_event(input.p_account, input.p_event, input.p_lease, input.p_outcome, input.p_code, input.p_attempt, input.p_session, input.p_session_status, input.p_setup, input.p_setup_status, input.p_mode));
    when 'get_stripe_event_queue' then result:=to_jsonb(public.get_test_stripe_event_queue(input.p_account));
    when 'observe_stripe_subscription' then result:=to_jsonb(public.observe_test_stripe_subscription(input.p_account, input.p_event, input.p_lease, input.p_status, input.p_ended, input.p_cancel, input.p_end_reason));
    when 'get_billing_contract_source' then result:=to_jsonb(public.get_test_billing_contract_source(input.p_account, input.p_customer, input.p_subscription, input.p_attempt));
    when 'project_stripe_invoice' then result:=to_jsonb(public.project_test_stripe_invoice(input.p_account, input.p_event, input.p_lease, input.p_proof));
    when 'record_payment_incident_details' then result:=to_jsonb(public.record_test_payment_incident_details(input.p_account, input.p_event, input.p_lease, input.p_intent, input.p_kind, input.p_status, input.p_refunded, input.p_captured, input.p_amount, input.p_stripe_reason, input.p_stripe_status, input.p_reply_by));
    when 'decide_payment_incident' then result:=to_jsonb(public.decide_test_payment_incident(input.p_review, input.p_actor, input.p_disposition, input.p_reason, input.p_account, input.p_object, input.p_intent, input.p_kind, input.p_status, input.p_refunded, input.p_captured));
    when 'reserve_cadence_change' then result:=to_jsonb(public.reserve_test_cadence_change(input.p_owner, input.p_account, input.p_effective, input.p_cycle));
    when 'bind_cadence_schedule' then result:=to_jsonb(public.bind_test_cadence_schedule(input.p_owner, input.p_account, input.p_change, input.p_schedule, input.p_confirm));
    when 'request_cadence_cancellation' then result:=to_jsonb(public.request_test_cadence_cancellation(input.p_owner, input.p_account, input.p_effective));
    when 'confirm_cadence_cancellation' then result:=to_jsonb(public.confirm_test_cadence_cancellation(input.p_owner, input.p_account, input.p_change, input.p_schedule, coalesce(input.p_resume,false)));
    when 'get_cadence_cancellation_queue' then result:=public.get_test_cadence_cancellation_queue(input.p_account);
    else result:=null;
  end case;
  perform set_config('patrigest.stripe_operation_mode',coalesce(previous_mode,''),true);
  return result;
end;
$$;
revoke all on function public.run_stripe_live_operation(text,jsonb) from public,anon,authenticated;
grant execute on function public.run_stripe_live_operation(text,jsonb) to service_role;
comment on table billing_internal.checkout_test_accounts is
  'Nominative enrollment and retry identity. Live enrollment is isolated by its context and the disabled-by-default Live settings.';

create or replace view billing_internal.classified_payment_incidents as
select r.*,
  (r.mode='test' or exists (
    select 1 from billing_internal.payment_incident_reviews i
    join billing_internal.live_stripe_settings s on s.context_id=i.context_id and s.processing_enabled
    where i.id=r.id and r.mode='live'
  )) and r.current and r.disposition is null
    and r.category in ('refund_current','dispute_lost','fraud') as actionable,
  r.category in ('dispute_open','fraud') as open_dispute
from billing_internal.administrative_payment_incident_rows r;
