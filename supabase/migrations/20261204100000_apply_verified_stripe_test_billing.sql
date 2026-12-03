-- Test rights are individually opted in. Existing global switches keep their meaning.
alter table billing_internal.checkout_test_accounts add column entitlements_enabled boolean not null default false;

create function billing_internal.stripe_test_rights_enabled(p_owner uuid,p_context uuid default null)
returns boolean language sql stable set search_path = '' as $$
  select exists(
    select 1 from billing_internal.checkout_test_accounts f
    join public.billing_stripe_contexts s on s.id=f.context_id and s.mode='test'
    where f.owner_id=p_owner and (p_context is null or f.context_id=p_context)
      and f.entitlements_enabled and f.enabled
      and billing_internal.test_checkout_context(p_owner,s.stripe_account_id)=s.id
      and not exists(select 1 from public.billing_runtime_config cfg where cfg.singleton and cfg.commercial_access_enabled)
  );
$$;
revoke all on function billing_internal.stripe_test_rights_enabled(uuid,uuid) from public,anon,authenticated,service_role;

create or replace function public.billing_accept_verified_invoice_at(p_invoice uuid, p_at timestamptz)
returns text language plpgsql set search_path = '' as $$
declare
  proof record;
  decision record;
  prior_until timestamptz;
  assignment_id uuid;
  consent_id uuid;
begin
  select customer.owner_id into strict proof
  from public.billing_invoice_periods invoice
  join public.billing_subscriptions subscription on subscription.context_id = invoice.context_id
    and subscription.id = invoice.billing_subscription_id
  join public.billing_customers customer on customer.context_id = subscription.context_id
    and customer.id = subscription.billing_customer_id
  where invoice.id = p_invoice;
  if proof.owner_id is null then return 'owner_ineligible'; end if;
  perform public.lock_owner_dossier_capacity(proof.owner_id);

  if exists (select 1 from billing_internal.accepted_invoice_periods payment where payment.invoice_id = p_invoice) then
    return 'already_applied';
  end if;

  select invoice.*, subscription.stripe_ended_at, subscription.cancel_effective_at,
    subscription.started_at, subscription.checkout_attempt_id,
    subscription.stripe_status as contract_status, subscription.price_mapping_id as contract_price,
    customer.owner_id, context.mode as stripe_mode, price.plan_key, price.amount_cents, price.currency as price_currency
  into strict proof
  from public.billing_invoice_periods invoice
  join public.billing_subscriptions subscription on subscription.context_id = invoice.context_id
    and subscription.id = invoice.billing_subscription_id
  join public.billing_customers customer on customer.context_id = subscription.context_id
    and customer.id = subscription.billing_customer_id
  join public.billing_stripe_contexts context on context.id = subscription.context_id
  join public.billing_price_mappings price on price.context_id = invoice.context_id
    and price.id = invoice.price_mapping_id
  where invoice.id = p_invoice;

  if p_at is null or (proof.stripe_mode <> 'live' and not billing_internal.stripe_test_rights_enabled(proof.owner_id,proof.context_id))
     or proof.payment_evidence <> 'stripe_verified' or proof.payment_verified_at > p_at
     or proof.stripe_status <> 'paid' or proof.stripe_payment_intent_id is null
     or proof.amount_due_cents <> proof.amount_cents or proof.price_mapping_id <> proof.contract_price
     or proof.plan_key <> 'essential' or proof.currency <> proof.price_currency or proof.currency <> 'eur'
     or proof.billing_reason not in ('initial', 'renewal') then
    return 'payment_not_verified';
  end if;
  if not exists (select 1 from public.application_user_authorizations subject
                 where subject.user_id = proof.owner_id and subject.account_mode = 'autonomous'
                   and subject.status = 'active') then
    return 'owner_ineligible';
  end if;
  if proof.billed_from > p_at or proof.started_at > p_at then return 'period_not_started'; end if;
  if proof.billed_until <= p_at then return 'period_expired'; end if;
  if proof.stripe_ended_at <= p_at or proof.cancel_effective_at <= p_at
     or proof.contract_status in ('canceled', 'incomplete_expired') then return 'contract_ended'; end if;
  if exists (select 1 from billing_internal.accepted_invoice_periods payment
    join public.billing_subscriptions subscription on subscription.id = payment.subscription_id
    join public.billing_customers customer on customer.id = subscription.billing_customer_id
    where customer.owner_id = proof.owner_id and payment.applied_at > p_at) then
    return 'out_of_order';
  end if;

  select * into strict decision from public.billing_resolve_entitlements_at(proof.owner_id, p_at);
  if decision.lifecycle_state = 'purge_irreversible' then return 'purge_irreversible'; end if;
  select max(payment.paid_until) into prior_until from billing_internal.accepted_invoice_periods payment
  where payment.subscription_id = proof.billing_subscription_id;

  if prior_until is not null then
    if decision.subscription_id is distinct from proof.billing_subscription_id then return 'contract_replaced'; end if;
    if proof.billing_reason <> 'renewal' or proof.billed_from <> prior_until then return 'period_not_contiguous'; end if;
  else
    if proof.billing_reason <> 'initial' then return 'initial_payment_missing'; end if;
    if exists (select 1 from public.billing_subscriptions current_contract
      where current_contract.id = decision.subscription_id and current_contract.started_at >= proof.started_at) then
      return 'contract_replaced';
    end if;
    if decision.active_dossier_count > 2 then return 'active_dossier_limit_exceeded'; end if;
    if exists (select 1 from public.account_trials trial where trial.user_id = proof.owner_id
               and trial.ends_at > proof.stripe_reported_paid_at) then return 'trial_not_finished'; end if;

    select period.assignment_id into assignment_id
    from public.billing_administrative_periods(proof.owner_id) period
    where period.starts_at <= p_at and (period.ends_at is null or p_at < period.ends_at)
    order by period.starts_at desc, period.assignment_id limit 1;
    if assignment_id is not null then
      -- Only an explicitly versioned conversion consent qualifies. An ordinary
      -- checkout or a payment alone can never displace an administrative grant.
      select attempt.id into consent_id from public.billing_checkout_attempts attempt
      join public.account_administrative_plan_assignments assigned on assigned.id = assignment_id
      where attempt.id = proof.checkout_attempt_id and attempt.price_mapping_id = proof.price_mapping_id
        and attempt.intent = 'subscribe_now' and attempt.state = 'completed'
        and attempt.consented_at <= proof.stripe_reported_paid_at
        and assigned.updated_at <= attempt.consented_at
        and proof.stripe_reported_paid_at < attempt.expires_at
        and attempt.consent_version = 'administrative-to-essential-v1'
        and not exists (select 1 from public.account_administrative_entitlement_overrides entry
          where entry.owner_id = proof.owner_id and entry.base_source = 'administrative'
            and entry.base_reference_id = assignment_id and entry.updated_at > attempt.consented_at);
      if consent_id is null then return 'administrative_consent_required'; end if;
    end if;
  end if;

  perform public.billing_record_lifecycle_at(proof.owner_id, p_at);
  insert into billing_internal.accepted_invoice_periods(
    invoice_id, context_id, subscription_id, applied_at, billed_from, paid_until,
    plan_key, superseded_assignment_id, consent_attempt_id
  ) values (p_invoice, proof.context_id, proof.billing_subscription_id, p_at, proof.billed_from,
    proof.billed_until, proof.plan_key, assignment_id, consent_id);

  insert into public.billing_account_lifecycle(owner_id, first_paid_at, paid_through, trial_converted_at)
  values (proof.owner_id, proof.stripe_reported_paid_at, proof.billed_until, case when exists (
    select 1 from public.account_trials trial where trial.user_id = proof.owner_id and trial.started_at is not null
  ) then p_at end)
  on conflict (owner_id) do update set paid_through = excluded.paid_through,
    revision = billing_account_lifecycle.revision + 1;

  perform public.billing_record_lifecycle_at(proof.owner_id, p_at);
  return 'applied';
end;
$$;

-- A provider event can look up only the exact attempt belonging to its customer.
create function public.get_test_billing_contract_source(p_account text,p_customer text,p_subscription text,p_attempt uuid default null)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('attempt',a.id,'session',a.stripe_checkout_session_id,'schedule',a.stripe_schedule_id,
    'price',m.stripe_price_id,'cycle',m.billing_cycle,'cents',m.amount_cents,'intent',a.intent,'state',a.state,
    'linked',s.id is not null)
  from public.billing_customers c
  join public.billing_checkout_attempts a on (c.context_id,c.id)=(a.context_id,a.billing_customer_id)
  join public.billing_price_mappings m on (m.context_id,m.id)=(a.context_id,a.price_mapping_id)
  left join public.billing_subscriptions s on s.context_id=c.context_id and s.billing_customer_id=c.id
    and s.stripe_subscription_id=p_subscription and s.checkout_attempt_id=a.id
  where c.stripe_customer_id=p_customer and c.context_id=billing_internal.test_checkout_context(c.owner_id,p_account)
    and billing_internal.stripe_test_rights_enabled(c.owner_id,c.context_id) and a.checkout_origin is not null
    and m.plan_key='essential' and m.currency='eur'
    and (s.id is not null or (a.id=p_attempt and a.state in ('awaiting_payment','session_open','scheduled','completed')))
  order by (s.id is not null) desc limit 1;
$$;

create function public.project_test_stripe_invoice(p_account text,p_event text,p_lease uuid,p_proof jsonb)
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

create function public.observe_test_stripe_subscription(p_account text,p_event text,p_lease uuid,p_status text,
    p_ended timestamptz default null,p_cancel timestamptz default null,p_end_reason text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  e public.billing_stripe_events%rowtype;
  subject uuid;
begin
  select ev.* into e from public.billing_stripe_events ev join public.billing_stripe_contexts cx on cx.id=ev.context_id
  where cx.mode='test' and cx.stripe_account_id=p_account and ev.stripe_event_id=p_event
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

create function public.get_test_billing_portal_subject(p_owner uuid,p_account text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('customer',c.stripe_customer_id,'cycle',m.billing_cycle,'cents',m.amount_cents,
    'paidUntil',case when decision.commercial_state='paid' then decision.rights_end_at end,
    'nextAt',paid.paid_until,'cancelAt',s.cancel_effective_at,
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
  where c.owner_id=p_owner and c.context_id=billing_internal.test_checkout_context(p_owner,p_account)
    and billing_internal.stripe_test_rights_enabled(p_owner,c.context_id)
    and exists(select 1 from public.billing_checkout_attempts a
      where a.context_id=c.context_id and a.billing_customer_id=c.id and a.checkout_origin is not null);
$$;

revoke all on function public.get_test_billing_contract_source(text,text,text,uuid),
  public.project_test_stripe_invoice(text,text,uuid,jsonb),
  public.observe_test_stripe_subscription(text,text,uuid,text,timestamptz,timestamptz,text),
  public.get_test_billing_portal_subject(uuid,text)
from public,anon,authenticated,service_role;
grant execute on function public.get_test_billing_contract_source(text,text,text,uuid),
  public.project_test_stripe_invoice(text,text,uuid,jsonb),
  public.observe_test_stripe_subscription(text,text,uuid,text,timestamptz,timestamptz,text),
  public.get_test_billing_portal_subject(uuid,text)
to service_role;

create function public.get_test_stripe_event_queue(p_account text)
returns jsonb language sql stable security definer set search_path = '' as $$
  with events as (
    select e.* from public.billing_stripe_events e
    join public.billing_stripe_contexts s on s.id=e.context_id
    where s.mode='test' and s.stripe_account_id=p_account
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
revoke all on function public.get_test_stripe_event_queue(text) from public,anon,authenticated,service_role;
grant execute on function public.get_test_stripe_event_queue(text) to service_role;

create function public.is_test_stripe_billing_account(p_owner uuid,p_account text)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(billing_internal.stripe_test_rights_enabled(p_owner,billing_internal.test_checkout_context(p_owner,p_account))
    and billing_internal.test_checkout_context(p_owner,p_account) is not null,false);
$$;
revoke all on function public.is_test_stripe_billing_account(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.is_test_stripe_billing_account(uuid,text) to service_role;

-- Apply the existing paid feature and quota gates only while a fixture has
-- an accepted, current Test period. Trial/overdue enforcement is untouched.
create function billing_internal.stripe_test_paid_enabled(p_owner uuid)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.billing_resolve_entitlements_at(p_owner,statement_timestamp()) d
    join public.billing_subscriptions s on s.id=d.subscription_id
    where d.access_source='commercial' and d.commercial_state='paid'
      and billing_internal.stripe_test_rights_enabled(p_owner,s.context_id)
  );
$$;
revoke all on function billing_internal.stripe_test_paid_enabled(uuid) from public,anon,authenticated,service_role;

create or replace function public.get_owned_dossier_quota_gate()
returns table (active_dossier_limit integer, active_dossier_count bigint,
               remaining_dossier_count bigint, block_reason text)
language sql stable security definer set search_path = '' as $$
  select decision.active_dossier_limit, decision.active_dossier_count,
    case when decision.active_dossier_limit is not null then
      greatest(decision.active_dossier_limit::bigint - decision.active_dossier_count, 0::bigint)
    end,
    case
      when decision.access_source = 'none' then 'account_suspended'
      when decision.active_dossier_limit is null then 'configuration_unavailable'
      when decision.active_dossier_count >= decision.active_dossier_limit then 'quota_reached'
    end
  from public.application_user_authorizations subject
  join public.billing_runtime_config config on config.singleton and (config.commercial_access_enabled or billing_internal.stripe_test_paid_enabled(subject.user_id))
  cross join lateral public.billing_resolve_entitlements_at(subject.user_id, clock_timestamp()) decision
  where subject.user_id = auth.uid()
    and subject.status = 'active' and subject.account_mode = 'autonomous'
    and not public.is_platform_admin();
$$;

create or replace function public.resolve_owner_dossier_capacity(p_owner_id uuid)
returns table (
  unlimited boolean,
  active_dossier_limit integer,
  active_dossier_count bigint,
  remaining_dossier_count bigint,
  exceeded_by bigint
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  entitlement record;
  decision record;
begin
  if exists (select 1 from public.billing_runtime_config where commercial_access_enabled) or billing_internal.stripe_test_paid_enabled(p_owner_id) then
    select * into decision from public.billing_resolve_entitlements_at(p_owner_id, clock_timestamp());
    if decision.access_source = 'shared_access' then
      raise exception using errcode = 'P4D02', message = 'Capacité de dossiers indisponible.';
    elsif decision.access_source = 'none' then
      raise exception using errcode = 'P4D04',
        message = 'Vos droits sont suspendus. Consultez Mon compte > Abonnement.';
    elsif decision.active_dossier_limit is null then
      raise exception using errcode = 'P4D03', message = 'Configuration de capacité indisponible.';
    end if;
    return query select false, decision.active_dossier_limit, decision.active_dossier_count,
      greatest(decision.active_dossier_limit::bigint - decision.active_dossier_count, 0::bigint),
      greatest(decision.active_dossier_count - decision.active_dossier_limit::bigint, 0::bigint);
    return;
  end if;
  select * into entitlement
  from public.resolve_effective_account_entitlements(p_owner_id, statement_timestamp());

  if entitlement.account_mode is distinct from 'autonomous'
     or entitlement.effective_active_dossier_limit is null then
    raise exception using
      errcode = 'P4D02',
      message = 'Capacité de dossiers indisponible.';
  end if;

  return query select
    false,
    entitlement.effective_active_dossier_limit,
    entitlement.active_dossier_count,
    greatest(entitlement.effective_active_dossier_limit::bigint - entitlement.active_dossier_count, 0::bigint),
    greatest(entitlement.active_dossier_count - entitlement.effective_active_dossier_limit::bigint, 0::bigint);
end;
$$;

create or replace function public.enforce_protected_person_dossier_capacity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  old_consumes_slot boolean := false;
  new_consumes_slot boolean := false;
begin
  if exists (select 1 from public.billing_runtime_config where commercial_access_enabled) or billing_internal.stripe_test_paid_enabled(case when tg_op='DELETE' then old.owner_id else new.owner_id end) then
    -- Archives release a slot via the existing owner-locked RPC. A direct
    -- deletion can only release a slot. Do not acquire owner after dossier.
    if tg_op = 'DELETE' then
      return old;
    end if;
    if tg_op = 'UPDATE' then
      if new.owner_id is distinct from old.owner_id then
        raise exception using errcode = '42501', message = 'Le propriétaire du dossier ne peut pas être modifié.';
      end if;
      if old.status = 'active' or new.status <> 'active' then
        return new;
      end if;
    end if;

    if caller_id is distinct from new.owner_id or caller_id is null
       or current_setting('role', true) is distinct from 'authenticated'
       or public.is_platform_admin()
       or not exists (
         select 1 from public.application_user_authorizations subject
         where subject.user_id = caller_id and subject.account_mode = 'autonomous'
           and subject.status = 'active'
       ) then
      raise exception using errcode = '42501', message = 'Opération sur le dossier non autorisée.';
    end if;

    perform public.lock_owner_dossier_capacity(new.owner_id);
    perform public.assert_owner_dossier_capacity(new.owner_id);
    return new;
  end if;
  -- Les migrations, pgTAP et restaurations administratives explicites n'ont
  -- pas d'identité JWT. Les parcours applicatifs et PostgREST en ont toujours une.
  if caller_id is null
     or current_setting('role', true) is distinct from 'authenticated' then
    if tg_op = 'DELETE' then
      return old;
    end if;
    return new;
  end if;

  -- La politique RLS existante conserve son message et son autorité pour les
  -- comptes inactifs ; le quota ne doit pas divulguer l'état d'abonnement.
  if not public.is_application_user_active() then
    if tg_op = 'DELETE' then
      return old;
    end if;
    return new;
  end if;

  if tg_op <> 'INSERT' then
    old_consumes_slot := old.status = 'active';
  end if;
  if tg_op <> 'DELETE' then
    new_consumes_slot := new.status = 'active';
  end if;

  if tg_op = 'UPDATE'
     and old.owner_id = new.owner_id
     and old_consumes_slot = new_consumes_slot then
    return new;
  end if;

  if tg_op = 'DELETE' then
    if old_consumes_slot then
      perform public.lock_owner_dossier_capacity(old.owner_id);
    end if;
    return old;
  end if;

  if new.owner_id <> caller_id then
    raise exception using
      errcode = '42501',
      message = 'Opération sur le dossier non autorisée.';
  end if;

  if tg_op = 'UPDATE' and old.owner_id <> new.owner_id then
    perform public.lock_owner_dossier_capacity(
      least(old.owner_id::text, new.owner_id::text)::uuid
    );
    perform public.lock_owner_dossier_capacity(
      greatest(old.owner_id::text, new.owner_id::text)::uuid
    );
  else
    perform public.lock_owner_dossier_capacity(new.owner_id);
  end if;

  if new_consumes_slot
     and (tg_op = 'INSERT' or not old_consumes_slot or old.owner_id <> new.owner_id) then
    perform public.assert_owner_dossier_capacity(new.owner_id);
  end if;

  return new;
end;
$$;

create or replace function public.get_enabled_dossier_billing_features(p_protected_person_id uuid)
returns text[] language sql stable set search_path = '' as $$
  select decision.features
  from public.protected_persons person cross join public.billing_runtime_config config
  cross join lateral public.billing_resolve_entitlements_at(person.owner_id, clock_timestamp()) decision
  where person.id = p_protected_person_id
    and case when person.owner_id = auth.uid() then config.commercial_access_enabled or billing_internal.stripe_test_paid_enabled(person.owner_id)
             else config.shared_access_enforcement_enabled end;
$$;

-- Accepted Test periods are visible only while the same fixture is opted in.
create or replace function public.billing_administrative_periods(p_owner uuid)
returns table (assignment_id uuid, starts_at timestamptz, ends_at timestamptz,
               plan_key text, capacity integer)
language sql stable set search_path = '' as $$
  select assignment.id, coalesce(assignment.valid_from, assignment.created_at),
    least(assignment.valid_until, assignment.revoked_at, assignment.superseded_at,
      (select min(payment.applied_at) from billing_internal.accepted_invoice_periods payment
       join public.billing_stripe_contexts cx on cx.id=payment.context_id
       where payment.superseded_assignment_id=assignment.id
         and (cx.mode='live' or billing_internal.stripe_test_rights_enabled(p_owner,cx.id)))),
    assignment.plan_key, capacity.active_dossier_limit
  from public.account_administrative_plan_assignments assignment
  join public.subscription_dossier_capacities capacity
    on capacity.capacity_key = assignment.dossier_capacity_key
  where assignment.owner_id = p_owner;
$$;

create or replace function public.billing_resolve_entitlements_at(p_owner uuid, p_at timestamptz)
returns table (
  access_source text, base_plan_key text, effective_plan_key text,
  active_dossier_limit integer, active_dossier_count bigint, features text[],
  commercial_state text, stripe_status text, lifecycle_state text,
  rights_end_at timestamptz, grace_ends_at timestamptz,
  retention_started_at timestamptz, retention_until timestamptz,
  purge_eligible boolean, payment_uncertain boolean,
  subscription_id uuid, administrative_assignment_id uuid, administrative_override_id uuid
)
language plpgsql stable set search_path = '' as $$
declare
  subject record;
  contract record;
  paid record;
  assignment record;
  trial public.account_trials%rowtype;
  paid_end timestamptz;
  last_admin_end timestamptz;
  fallback_replaced boolean;
  irreversible boolean;
  feature_keys text[];
  base_limit integer;
begin
  if p_at is null then
    raise exception using errcode = '22004', message = 'Instant de référence obligatoire.';
  end if;

  select mode.account_mode, mode.status into subject
  from public.application_user_authorizations mode where mode.user_id = p_owner;

  access_source := 'none';
  commercial_state := 'none';
  lifecycle_state := 'unavailable';
  features := array[]::text[];
  purge_eligible := false;
  payment_uncertain := false;
  select count(*) into active_dossier_count from public.protected_persons person
  where person.owner_id = p_owner and person.status = 'active';

  if subject.status is distinct from 'active' then
    return next;
    return;
  end if;
  if subject.account_mode = 'collaborator' then
    access_source := 'shared_access';
    lifecycle_state := 'shared_access';
    return next;
    return;
  end if;
  if subject.account_mode is distinct from 'autonomous' then
    return next;
    return;
  end if;

  select exists (
    select 1 from public.billing_purge_jobs job
    where job.owner_id = p_owner and job.irreversible_at <= p_at
  ) into irreversible;
  if irreversible then
    lifecycle_state := 'purge_irreversible';
    return next;
    return;
  end if;

  -- A later accepted contract permanently replaces the preceding one. A
  -- subsequent renewal of the old contract cannot change this ordering.
  select subscription.* into contract
  from public.billing_subscriptions subscription
  join public.billing_customers customer on customer.context_id = subscription.context_id
    and customer.id = subscription.billing_customer_id
  join lateral (
    select min(payment.applied_at) as first_applied_at
    from billing_internal.accepted_invoice_periods payment
    where payment.subscription_id = subscription.id and payment.applied_at <= p_at
  ) activation on activation.first_applied_at is not null
  where customer.owner_id = p_owner
    and exists(select 1 from public.billing_stripe_contexts cx where cx.id=subscription.context_id
      and (cx.mode='live' or billing_internal.stripe_test_rights_enabled(p_owner,cx.id)))
  order by activation.first_applied_at desc, subscription.started_at desc, subscription.id
  limit 1;

  if contract.id is not null then
    subscription_id := contract.id;
    stripe_status := contract.stripe_status;
    select payment.* into strict paid
    from billing_internal.accepted_invoice_periods payment
    where payment.subscription_id = contract.id and payment.applied_at <= p_at
    order by payment.paid_until desc, payment.applied_at desc, payment.invoice_id
    limit 1;

    paid_end := paid.paid_until;
    if contract.end_reason = 'administrative' then
      paid_end := least(paid_end, contract.stripe_ended_at);
    end if;
    if p_at >= paid_end and contract.cancel_effective_at is null and
        (contract.end_reason is null or contract.end_reason = 'nonpayment') then
      grace_ends_at := paid_end + interval '336 hours';
    end if;

    if p_at < paid_end then
      commercial_state := 'paid';
      rights_end_at := paid_end;
    elsif p_at < grace_ends_at then
      commercial_state := 'grace';
      rights_end_at := grace_ends_at;
    else
      commercial_state := 'ended';
      retention_started_at := coalesce(grace_ends_at, paid_end);
    end if;
    if commercial_state in ('paid', 'grace') then
      access_source := 'commercial';
      base_plan_key := paid.plan_key;
      active_dossier_limit := 2;
    end if;
  end if;

  if access_source = 'none' then
    select period.* into assignment
    from public.billing_administrative_periods(p_owner) period
    where period.starts_at <= p_at and (period.ends_at is null or p_at < period.ends_at)
    order by period.starts_at desc, period.assignment_id limit 1;
    if found then
      access_source := 'administrative';
      administrative_assignment_id := assignment.assignment_id;
      base_plan_key := assignment.plan_key;
      active_dossier_limit := assignment.capacity;
      rights_end_at := assignment.ends_at;
      retention_started_at := null;
    end if;
  end if;

  if access_source = 'none' then
    fallback_replaced := contract.id is not null or exists (
      select 1 from billing_internal.transition_access_replacements replacement
      join public.billing_administrative_periods(p_owner) period
        on period.assignment_id = replacement.assignment_id
      where replacement.effective_at <= p_at
    );
    select * into trial from public.account_trials entry where entry.user_id = p_owner;

    if not fallback_replaced then
      if p_at >= trial.started_at and p_at < trial.ends_at then
        access_source := 'trial';
        active_dossier_limit := 2;
        rights_end_at := trial.ends_at;
      elsif exists (select 1 from public.account_trial_legacy_access legacy
                    where legacy.user_id = p_owner and legacy.recorded_at <= p_at) then
        access_source := 'legacy';
        active_dossier_limit := 2;
      elsif trial.started_at is null and exists (
        select 1 from public.account_subscriptions existing
        where existing.owner_id = p_owner and existing.status = 'development'
          and existing.started_at <= p_at and (existing.ended_at is null or p_at < existing.ended_at)
      ) then
        access_source := 'development';
        active_dossier_limit := 2;
      end if;
    end if;

    if access_source = 'none' then
      select max(period.ends_at) into last_admin_end
      from public.billing_administrative_periods(p_owner) period
      where period.ends_at <= p_at and period.ends_at > period.starts_at;
      retention_started_at := greatest(retention_started_at, last_admin_end);
      if retention_started_at is not null then
        retention_until := public.billing_retention_deadline(retention_started_at);
        lifecycle_state := 'retention';
      elsif not fallback_replaced and p_at >= trial.ends_at then
        retention_started_at := trial.ends_at;
        retention_until := trial.deletion_eligible_at;
        lifecycle_state := 'trial_suspended';
      end if;
    end if;
  end if;

  -- Only evidence that requires investigation holds a purge. An ordinary
  -- failed or open invoice is insufficient. A terminal/replaced contract
  -- cannot benefit from or delay the lifecycle through an old invoice.
  select exists (
    select 1 from public.billing_customers customer
    join public.billing_stripe_contexts context on context.id = customer.context_id and context.mode = 'live'
    join public.billing_subscriptions candidate on candidate.context_id = customer.context_id
      and candidate.billing_customer_id = customer.id
    join public.billing_invoice_periods invoice on invoice.billing_subscription_id = candidate.id
    where customer.owner_id = p_owner and invoice.stripe_reported_paid_at <= p_at
      and candidate.started_at <= p_at
      and (candidate.stripe_ended_at is null or p_at < candidate.stripe_ended_at)
      and candidate.stripe_status not in ('canceled', 'incomplete_expired')
      and (candidate.cancel_effective_at is null or p_at < candidate.cancel_effective_at)
      and (contract.id is null or candidate.id = contract.id or candidate.started_at > contract.started_at)
      and not exists (select 1 from billing_internal.accepted_invoice_periods payment
                      where payment.invoice_id = invoice.id and payment.applied_at <= p_at)
  ) into payment_uncertain;

  if access_source = 'none' then
    purge_eligible := coalesce(p_at >= retention_until, false) and not payment_uncertain;
    if purge_eligible then lifecycle_state := 'purge_eligible'; end if;
    return next;
    return;
  end if;

  lifecycle_state := case when commercial_state = 'grace' then 'grace' else 'active' end;
  effective_plan_key := base_plan_key;
  if access_source in ('commercial', 'administrative') then
    base_limit := active_dossier_limit;
    select entry.id, coalesce(entry.feature_plan_key, base_plan_key),
      greatest(base_limit, capacity.active_dossier_limit)
    into administrative_override_id, effective_plan_key, active_dossier_limit
    from public.account_administrative_entitlement_overrides entry
    left join public.subscription_dossier_capacities capacity
      on capacity.capacity_key = entry.dossier_capacity_key
    where entry.owner_id = p_owner and entry.base_source = access_source
      and entry.base_reference_id = case when access_source = 'commercial'
        then contract.account_subscription_id else administrative_assignment_id end
      and entry.created_at <= p_at
      and (least(entry.revoked_at, entry.superseded_at) is null
        or p_at < least(entry.revoked_at, entry.superseded_at))
    order by entry.created_at desc, entry.id limit 1;
    if not found then
      effective_plan_key := base_plan_key;
      active_dossier_limit := base_limit;
    end if;
  end if;

  select coalesce(array_agg(feature.feature_key order by feature.sort_order), array[]::text[])
  into feature_keys
  from public.subscription_features feature
  left join public.subscription_plan_features plan_feature
    on plan_feature.feature_key = feature.feature_key and plan_feature.plan_key = effective_plan_key
  where feature.implementation_status = 'available'
    and (effective_plan_key is null or plan_feature.included)
    and (access_source <> 'trial' or feature.feature_key <> 'data_export');

  features := feature_keys;
  if 'core_management' = any(feature_keys) then
    features := features || array['bank_reconciliation','uploaded_document_upload',
      'uploaded_document_read','uploaded_document_download','management_report_prepare','management_report_screen_preview'];
    if access_source <> 'trial' then
      features := features || array['application_pdf_generate','management_report_finalize','management_report_print'];
    end if;
  end if;
  if 'data_export' = any(feature_keys) then
    features := features || array['csv_export','excel_export','dossier_export','global_zip_export'];
  end if;
  return next;
end;
$$;
