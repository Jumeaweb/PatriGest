-- PAT-STRIPE-04B. An unfinished Checkout already excludes another attempt
-- for the same customer. Keep that exclusion during uncertain Stripe writes.
alter table public.billing_checkout_attempts
  add column trial_schedule_first_request_at timestamptz,
  add column trial_schedule_confirmed_at timestamptz,
  add column trial_schedule_cancel_requested_at timestamptz,
  add column trial_schedule_payment_method text check (trial_schedule_payment_method ~ '^pm_[A-Za-z0-9]+$'),
  add column trial_schedule_lease uuid,
  add column trial_schedule_lease_until timestamptz,
  add column trial_schedule_issue text check (trial_schedule_issue in ('consent','elapsed','verification','started')),
  add constraint billing_trial_schedule_lease_pair check (
    (trial_schedule_lease is null) = (trial_schedule_lease_until is null)
    and (trial_schedule_first_request_at is null) = (trial_schedule_payment_method is null)
  );

create function public.get_test_trial_schedule(p_owner uuid,p_account text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id',a.id,'cycle',m.billing_cycle,'cents',m.amount_cents,'startsAt',a.scheduled_for,
    'state',case
      when a.state='canceled' then 'canceled'
      when a.trial_schedule_issue is not null then a.trial_schedule_issue
      when a.state='cancel_pending' then 'cancel_pending'
      when a.state='scheduled' and a.scheduled_for<=statement_timestamp()+interval '90 seconds' then 'verification'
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
    'canCancel',(a.state in ('scheduled','cancel_pending') and coalesce(a.trial_schedule_issue,'')<>'started')
      or (a.state='awaiting_payment'
      and a.scheduled_for>statement_timestamp()+interval '90 seconds'))
  from public.billing_checkout_attempts a
  join public.billing_customers c on (c.context_id,c.id)=(a.context_id,a.billing_customer_id)
  join public.billing_price_mappings m on (m.context_id,m.id)=(a.context_id,a.price_mapping_id)
  where a.context_id=billing_internal.test_checkout_context(p_owner,p_account) and c.owner_id=p_owner
    and a.intent='setup_trial' and a.checkout_origin is not null
    and a.state in ('reserved','session_open','awaiting_payment','scheduled','cancel_pending','canceled')
  order by a.created_at desc,a.id desc limit 1;
$$;

create function public.claim_test_trial_schedule(p_account text,p_action text,p_owner uuid default null,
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
  if (p_action='cancel' and a.state='canceled') or (p_action='plan' and a.state='scheduled') then
    return jsonb_build_object('status','done');
  end if;
  if a.trial_schedule_lease_until>clock_timestamp() then return jsonb_build_object('status','busy'); end if;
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
    if a.state not in ('awaiting_payment','scheduled','cancel_pending') then return null; end if;
    if a.state='awaiting_payment' and a.scheduled_for<=clock_timestamp()+interval '90 seconds' then
      return jsonb_build_object('status','elapsed');
    end if;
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
    trial_schedule_lease_until=clock_timestamp()+interval '120 seconds',trial_schedule_issue=null,
    trial_schedule_cancel_requested_at=case when p_action='cancel' and a.scheduled_for>clock_timestamp()+interval '90 seconds'
      then coalesce(a.trial_schedule_cancel_requested_at,clock_timestamp()) else a.trial_schedule_cancel_requested_at end,
    state=case when p_action='cancel' and a.scheduled_for>clock_timestamp()+interval '90 seconds'
      then 'cancel_pending' else state end
    where id=a.id returning * into a;
  return jsonb_build_object('status','claimed','id',a.id,'lease',a.trial_schedule_lease,
    'customer',customer.stripe_customer_id,'session',a.stripe_checkout_session_id,'setup',a.stripe_setup_intent_id,
    'price',mapping.stripe_price_id,'cycle',mapping.billing_cycle,'start',ceil(extract(epoch from a.scheduled_for))::bigint,
    'schedule',a.stripe_schedule_id,'firstRequest',a.trial_schedule_first_request_at,'paymentMethod',a.trial_schedule_payment_method,
    'mayCancel',p_action='cancel' and a.state='cancel_pending' and a.scheduled_for>clock_timestamp()+interval '90 seconds');
end;
$$;

create function public.authorize_test_trial_schedule_create(p_account text,p_attempt uuid,p_lease uuid,p_method text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  a public.billing_checkout_attempts%rowtype;
  subject_id uuid;
  offer jsonb;
begin
  if p_method is null or p_method !~ '^pm_[A-Za-z0-9]+$' then return false; end if;
  select c.owner_id into subject_id from public.billing_checkout_attempts t join public.billing_customers c
    on (c.context_id,c.id)=(t.context_id,t.billing_customer_id) where t.id=p_attempt;
  if subject_id is null then return false; end if;
  perform public.lock_owner_dossier_capacity(subject_id);
  select * into a from public.billing_checkout_attempts t where t.id=p_attempt and
    t.context_id=billing_internal.test_checkout_context(subject_id,p_account) and t.state='awaiting_payment'
    and t.trial_schedule_lease=p_lease and t.trial_schedule_lease_until>clock_timestamp()+interval '15 seconds'
    and t.scheduled_for>clock_timestamp()+interval '90 seconds' for update;
  if not found or (a.trial_schedule_first_request_at is not null and
    (a.trial_schedule_first_request_at<=clock_timestamp()-interval '23 hours' or a.trial_schedule_payment_method is distinct from p_method))
    then return false; end if;
  offer:=public.get_test_checkout_offer(subject_id,p_account);
  if offer->>'status' is distinct from 'ready' or offer->>'intent' is distinct from 'setup_trial'
    or a.scheduled_for is distinct from (offer->>'scheduledFor')::timestamptz
    or a.checkout_consent_token is null or a.checkout_consent_token is distinct from offer->>'version'
    or a.consent_version<>'essential-checkout-v1' then return false; end if;
  update public.billing_checkout_attempts set
    trial_schedule_first_request_at=coalesce(a.trial_schedule_first_request_at,clock_timestamp()),
    trial_schedule_payment_method=p_method where id=a.id;
  return true;
end;
$$;

create function public.finish_test_trial_schedule(p_account text,p_attempt uuid,p_lease uuid,p_outcome text,p_schedule text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_outcome is null or p_outcome not in ('scheduled','canceled','elapsed','verification','started')
    or ((p_outcome in ('scheduled','canceled')) and p_schedule is null)
    or (p_schedule is not null and p_schedule !~ '^sub_sched_[A-Za-z0-9]+$') then return false; end if;
  update public.billing_checkout_attempts a set
    state=case when p_outcome in ('scheduled','canceled') then p_outcome else a.state end,
    finished_at=case when p_outcome='canceled' then clock_timestamp() else a.finished_at end,
    stripe_schedule_id=coalesce(p_schedule,a.stripe_schedule_id),
    trial_schedule_confirmed_at=case when p_outcome='scheduled'
      then coalesce(a.trial_schedule_confirmed_at,clock_timestamp()) else a.trial_schedule_confirmed_at end,
    trial_schedule_issue=case when p_outcome not in ('scheduled','canceled') then p_outcome end,
    trial_schedule_lease=null,trial_schedule_lease_until=null
  from public.billing_stripe_contexts s
  where a.id=p_attempt and a.context_id=s.id and s.mode='test' and s.stripe_account_id=p_account
    and a.trial_schedule_lease=p_lease and a.trial_schedule_lease_until>clock_timestamp()
    and a.state in ('awaiting_payment','cancel_pending','scheduled')
    and (p_outcome<>'scheduled' or (a.state='awaiting_payment' and a.trial_schedule_first_request_at is not null))
    and (p_outcome<>'canceled' or a.state in ('cancel_pending','scheduled'))
    and (p_schedule is null or a.stripe_schedule_id is null or a.stripe_schedule_id=p_schedule);
  return found;
end;
$$;

revoke all on function public.get_test_trial_schedule(uuid,text),
  public.claim_test_trial_schedule(text,text,uuid,uuid,text),
  public.authorize_test_trial_schedule_create(text,uuid,uuid,text),
  public.finish_test_trial_schedule(text,uuid,uuid,text,text)
from public, anon, authenticated, service_role;
grant execute on function public.get_test_trial_schedule(uuid,text),
  public.claim_test_trial_schedule(text,text,uuid,uuid,text),
  public.authorize_test_trial_schedule_create(text,uuid,uuid,text),
  public.finish_test_trial_schedule(text,uuid,uuid,text,text)
to service_role;
