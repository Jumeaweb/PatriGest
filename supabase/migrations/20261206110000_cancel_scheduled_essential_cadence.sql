-- Cancellation takes precedence over a future cadence phase. Keep the reservation as audit history.
alter table billing_internal.subscription_cadence_changes
  add column planning_lease_until timestamptz,
  add column cancellation_requested_at timestamptz,
  add column cancellation_confirmed_at timestamptz,
  add column renewal_resumed_at timestamptz,
  add check (cancellation_confirmed_at is null or cancellation_requested_at is not null),
  add check (renewal_resumed_at is null or cancellation_confirmed_at is not null);

create or replace function public.reserve_test_cadence_change(p_owner uuid, p_account text, p_effective timestamptz, p_cycle text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  scope_id uuid;
  contract public.billing_subscriptions%rowtype;
  old_price public.billing_price_mappings%rowtype;
  new_price public.billing_price_mappings%rowtype;
  change billing_internal.subscription_cadence_changes%rowtype;
  decision record;
  customer text;
  origin_schedule text;
begin
  perform public.lock_owner_dossier_capacity(p_owner);
  scope_id := billing_internal.test_checkout_context(p_owner, p_account);
  if scope_id is null or not billing_internal.stripe_test_rights_enabled(p_owner, scope_id)
      or p_effective <= clock_timestamp() or p_cycle not in ('monthly','annual') then return null; end if;
  select * into decision from public.billing_resolve_entitlements_at(p_owner, clock_timestamp());
  if decision.commercial_state <> 'paid' or decision.access_source <> 'commercial'
      or decision.rights_end_at is distinct from p_effective then return null; end if;
  select s.* into contract from public.billing_subscriptions s
  join public.billing_customers c on (c.context_id,c.id)=(s.context_id,s.billing_customer_id)
  where s.id=decision.subscription_id and s.context_id=scope_id and c.owner_id=p_owner
    and s.stripe_status='active' and s.stripe_ended_at is null and s.cancel_effective_at is null for update of s;
  if not found then return null; end if;
  select a.stripe_schedule_id into origin_schedule from public.billing_checkout_attempts a
  where a.id=contract.checkout_attempt_id and a.context_id=scope_id and a.billing_customer_id=contract.billing_customer_id
    and a.intent='setup_trial' and a.state='completed';
  select stripe_customer_id into strict customer from public.billing_customers where id=contract.billing_customer_id;
  select * into strict old_price from public.billing_price_mappings where id=contract.price_mapping_id;
  if old_price.plan_key<>'essential' or old_price.currency<>'eur' or old_price.billing_cycle=p_cycle
      or old_price.amount_cents<>(case old_price.billing_cycle when 'monthly' then 300 else 3000 end) then return null; end if;
  select * into change from billing_internal.subscription_cadence_changes
    where context_id=scope_id and subscription_id=contract.id and effective_at=p_effective;
  if found then
    select * into strict new_price from public.billing_price_mappings where id=change.new_price_mapping_id;
    if change.cancellation_requested_at is not null or new_price.billing_cycle<>p_cycle or change.old_price_mapping_id<>old_price.id then return null; end if;
  else
    select * into new_price from public.billing_price_mappings
    where context_id=scope_id and plan_key='essential' and currency='eur' and billing_cycle=p_cycle
      and sale_enabled and retired_at is null;
    if not found then return null; end if;
    insert into billing_internal.subscription_cadence_changes(context_id,subscription_id,old_price_mapping_id,new_price_mapping_id,effective_at)
      values(scope_id,contract.id,old_price.id,new_price.id,p_effective) returning * into change;
  end if;
  return jsonb_build_object('id',change.id,'customer',customer,'subscription',contract.stripe_subscription_id,
    'oldPrice',old_price.stripe_price_id,'newPrice',new_price.stripe_price_id,'cycle',p_cycle,'cents',new_price.amount_cents,
    'effective',extract(epoch from change.effective_at),'schedule',change.stripe_schedule_id,
    'originSchedule',origin_schedule,'attempt',contract.checkout_attempt_id);
end;
$$;

create or replace function public.bind_test_cadence_schedule(p_owner uuid, p_account text, p_change uuid, p_schedule text, p_confirm boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  scope_id uuid;
begin
  perform public.lock_owner_dossier_capacity(p_owner);
  scope_id := billing_internal.test_checkout_context(p_owner,p_account);
  if scope_id is null or not billing_internal.stripe_test_rights_enabled(p_owner,scope_id)
      or p_schedule is null or p_schedule !~ '^sub_sched_[A-Za-z0-9]+$' then return false; end if;
  update billing_internal.subscription_cadence_changes d
    set stripe_schedule_id=p_schedule,
      planning_lease_until=case when p_confirm then null else clock_timestamp()+interval '60 seconds' end,
      confirmed_at=case when p_confirm then coalesce(d.confirmed_at,clock_timestamp()) else d.confirmed_at end
  from public.billing_subscriptions s join public.billing_customers c on (c.context_id,c.id)=(s.context_id,s.billing_customer_id)
  where d.cancellation_requested_at is null and d.id=p_change and d.context_id=scope_id and d.subscription_id=s.id and c.owner_id=p_owner
    and (d.stripe_schedule_id is null or d.stripe_schedule_id=p_schedule)
    and (p_confirm or ((d.planning_lease_until is null or d.planning_lease_until<=clock_timestamp()) and d.effective_at>clock_timestamp() and s.stripe_status='active'
      and s.stripe_ended_at is null and s.cancel_effective_at is null and s.price_mapping_id=d.old_price_mapping_id));
  return found;
end;
$$;

create or replace function public.get_test_billing_contract_source(p_account text,p_customer text,p_subscription text,p_attempt uuid default null)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('attempt',a.id,'session',a.stripe_checkout_session_id,'schedule',a.stripe_schedule_id,
    'price',m.stripe_price_id,'cycle',m.billing_cycle,'cents',m.amount_cents,'intent',a.intent,'state',a.state,
    'linked',s.id is not null,'transition',case when d.id is not null then jsonb_build_object(
      'id',d.id,'schedule',d.stripe_schedule_id,'effective',extract(epoch from d.effective_at),
      'price',next_price.stripe_price_id,'cycle',next_price.billing_cycle,'cents',next_price.amount_cents) end,
    'lastTransition',applied.proof)
  from public.billing_customers c
  join public.billing_checkout_attempts a on (c.context_id,c.id)=(a.context_id,a.billing_customer_id)
  left join public.billing_subscriptions s on s.context_id=c.context_id and s.billing_customer_id=c.id
    and s.stripe_subscription_id=p_subscription and s.checkout_attempt_id=a.id
  join public.billing_price_mappings m on (m.context_id,m.id)=(a.context_id,coalesce(s.price_mapping_id,a.price_mapping_id))
  left join billing_internal.subscription_cadence_changes d on d.context_id=s.context_id and d.subscription_id=s.id
    and d.cancellation_requested_at is null and d.old_price_mapping_id=s.price_mapping_id and d.applied_at is null and d.stripe_schedule_id is not null
    and d.effective_at=(select max(p.paid_until) from billing_internal.accepted_invoice_periods p where p.subscription_id=s.id)
  left join public.billing_price_mappings next_price on next_price.id=d.new_price_mapping_id and next_price.context_id=d.context_id
  left join lateral (
    select jsonb_build_object('id',history.id,'schedule',history.stripe_schedule_id,
      'effective',extract(epoch from history.effective_at),'price',m.stripe_price_id,'cycle',m.billing_cycle,'cents',m.amount_cents) proof
    from billing_internal.subscription_cadence_changes history
    join public.billing_price_mappings m on (m.context_id,m.id)=(history.context_id,history.new_price_mapping_id)
    where history.context_id=s.context_id and history.subscription_id=s.id and history.applied_at is not null
      and history.new_price_mapping_id=s.price_mapping_id
    order by history.effective_at desc limit 1
  ) applied on true
  where c.stripe_customer_id=p_customer and c.context_id=billing_internal.test_checkout_context(c.owner_id,p_account)
    and billing_internal.stripe_test_rights_enabled(c.owner_id,c.context_id) and a.checkout_origin is not null
    and m.plan_key='essential' and m.currency='eur'
    and (s.id is not null or (a.id=p_attempt and a.state in ('awaiting_payment','session_open','scheduled','completed')))
  order by (s.id is not null) desc limit 1;
$$;

create or replace function public.get_test_billing_portal_subject(p_owner uuid,p_account text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('customer',c.stripe_customer_id,'cycle',m.billing_cycle,'cents',m.amount_cents,
    'paidUntil',case when decision.commercial_state='paid' then decision.rights_end_at end,
    'nextAt',paid.paid_until,'cancelAt',case when d.cancellation_confirmed_at is not null and d.renewal_resumed_at is null
      then d.effective_at else s.cancel_effective_at end,
    'cadenceChange',case when d.stripe_schedule_id is not null and (d.confirmed_at is not null or d.cancellation_requested_at is not null)
        and d.renewal_resumed_at is null then jsonb_build_object(
      'cycle',next_price.billing_cycle,'cents',next_price.amount_cents,'effective',d.effective_at,
      'cancelPending',d.cancellation_requested_at is not null and d.cancellation_confirmed_at is null,
      'cancelConfirmed',d.cancellation_confirmed_at is not null) end,
    'paymentFailed',coalesce((select e.event_type='invoice.payment_failed' from public.billing_stripe_events e
      where e.context_id=c.context_id and e.stripe_customer_id=c.stripe_customer_id and e.state='processed'
        and e.event_type in ('invoice.payment_failed','invoice.paid','invoice.voided','invoice.marked_uncollectible')
      order by e.stripe_created_at desc,e.received_at desc limit 1),false),
    'paid',decision.commercial_state='paid' and decision.access_source='commercial')
  from public.billing_customers c
  cross join lateral public.billing_resolve_entitlements_at(p_owner,statement_timestamp()) decision
  left join public.billing_subscriptions s on s.id=decision.subscription_id and s.context_id=c.context_id
  left join public.billing_price_mappings m on m.id=s.price_mapping_id and m.context_id=c.context_id
  left join lateral (select max(ap.paid_until) as paid_until
    from billing_internal.accepted_invoice_periods ap where ap.subscription_id=s.id) paid on true
  left join billing_internal.subscription_cadence_changes d on d.context_id=s.context_id and d.subscription_id=s.id
    and d.effective_at=paid.paid_until and d.old_price_mapping_id=s.price_mapping_id and d.applied_at is null
  left join public.billing_price_mappings next_price on next_price.id=d.new_price_mapping_id and next_price.context_id=d.context_id
  where c.owner_id=p_owner and c.context_id=billing_internal.test_checkout_context(p_owner,p_account)
    and billing_internal.stripe_test_rights_enabled(p_owner,c.context_id)
    and exists(select 1 from public.billing_checkout_attempts a
      where a.context_id=c.context_id and a.billing_customer_id=c.id and a.checkout_origin is not null);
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

create function public.request_test_cadence_cancellation(p_owner uuid,p_account text,p_effective timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  scope_id uuid;
  change billing_internal.subscription_cadence_changes%rowtype;
  decision record;
  contract public.billing_subscriptions%rowtype;
  customer text;
  price text;
  target text;
begin
  perform public.lock_owner_dossier_capacity(p_owner);
  scope_id:=billing_internal.test_checkout_context(p_owner,p_account);
  if scope_id is null or p_effective is null or p_effective<=clock_timestamp()
    or not billing_internal.stripe_test_rights_enabled(p_owner,scope_id) then return null; end if;
  select * into decision from public.billing_resolve_entitlements_at(p_owner,clock_timestamp());
  if decision.commercial_state<>'paid' or decision.access_source<>'commercial'
    or decision.rights_end_at is distinct from p_effective then return null; end if;
  select s.* into contract from public.billing_subscriptions s
  join public.billing_customers c on (c.context_id,c.id)=(s.context_id,s.billing_customer_id)
  where s.id=decision.subscription_id and s.context_id=scope_id and c.owner_id=p_owner
    and s.stripe_status='active' and s.stripe_ended_at is null for update of s;
  if not found then return null; end if;
  update billing_internal.subscription_cadence_changes d
    set cancellation_requested_at=coalesce(d.cancellation_requested_at,clock_timestamp())
  where d.context_id=scope_id and d.subscription_id=contract.id and d.effective_at=p_effective
    and d.stripe_schedule_id is not null and d.applied_at is null and d.old_price_mapping_id=contract.price_mapping_id
    and d.renewal_resumed_at is null and (d.planning_lease_until is null or d.planning_lease_until<=clock_timestamp())
  returning * into change;
  if not found then return null; end if;
  select c.stripe_customer_id into strict customer from public.billing_customers c where c.id=contract.billing_customer_id;
  select m.stripe_price_id into strict price from public.billing_price_mappings m where m.id=contract.price_mapping_id;
  select m.stripe_price_id into strict target from public.billing_price_mappings m where m.id=change.new_price_mapping_id;
  return jsonb_build_object('id',change.id,'schedule',change.stripe_schedule_id,'customer',customer,
    'subscription',contract.stripe_subscription_id,'price',price,'target',target,'attempt',contract.checkout_attempt_id,
    'effective',extract(epoch from change.effective_at));
end;
$$;

create function public.confirm_test_cadence_cancellation(p_owner uuid,p_account text,p_change uuid,p_schedule text,p_resume boolean default false)
returns boolean language plpgsql security definer set search_path = '' as $$
declare scope_id uuid;
begin
  perform public.lock_owner_dossier_capacity(p_owner);
  scope_id:=billing_internal.test_checkout_context(p_owner,p_account);
  if scope_id is null or not billing_internal.stripe_test_rights_enabled(p_owner,scope_id) then return false; end if;
  update billing_internal.subscription_cadence_changes d
  set cancellation_confirmed_at=coalesce(d.cancellation_confirmed_at,clock_timestamp()),
    renewal_resumed_at=case when p_resume then coalesce(d.renewal_resumed_at,clock_timestamp()) else d.renewal_resumed_at end
  from public.billing_subscriptions s join public.billing_customers c on (c.context_id,c.id)=(s.context_id,s.billing_customer_id)
  where d.id=p_change and d.context_id=scope_id and d.subscription_id=s.id and c.owner_id=p_owner
    and d.stripe_schedule_id=p_schedule and d.cancellation_requested_at is not null and d.applied_at is null
    and (not coalesce(p_resume,false) or d.cancellation_confirmed_at is not null);
  return found;
end;
$$;

create function public.get_test_cadence_cancellation_queue(p_account text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('owner',pending.owner_id,'effective',pending.effective_at)),'[]'::jsonb)
  from (
    select c.owner_id,d.effective_at from billing_internal.subscription_cadence_changes d
    join public.billing_subscriptions s on (s.context_id,s.id)=(d.context_id,d.subscription_id)
    join public.billing_customers c on (c.context_id,c.id)=(s.context_id,s.billing_customer_id)
    where d.context_id=billing_internal.test_checkout_context(c.owner_id,p_account)
      and billing_internal.stripe_test_rights_enabled(c.owner_id,d.context_id)
      and d.cancellation_requested_at is not null and d.cancellation_confirmed_at is null and d.applied_at is null
      and d.effective_at>statement_timestamp() and d.old_price_mapping_id=s.price_mapping_id
    order by d.effective_at,d.id limit 4
  ) pending;
$$;

revoke all on function public.request_test_cadence_cancellation(uuid,text,timestamptz),
  public.confirm_test_cadence_cancellation(uuid,text,uuid,text,boolean),
  public.get_test_cadence_cancellation_queue(text) from public,anon,authenticated;
grant execute on function public.request_test_cadence_cancellation(uuid,text,timestamptz),
  public.confirm_test_cadence_cancellation(uuid,text,uuid,text,boolean),
  public.get_test_cadence_cancellation_queue(text) to service_role;
