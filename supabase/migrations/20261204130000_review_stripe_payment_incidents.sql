create table billing_internal.payment_incident_reviews (
  id uuid primary key default gen_random_uuid(),
  context_id uuid not null,
  stripe_event_id text not null,
  invoice_id uuid not null references public.billing_invoice_periods(id),
  stripe_object_id text not null,
  category text not null check (category in ('refund_partial','refund_historical','refund_current',
    'dispute_open','dispute_won','dispute_lost','fraud')),
  observed_at timestamptz not null default clock_timestamp(),
  disposition text check (disposition in ('maintain','suspend')),
  decided_at timestamptz,
  decided_by uuid references auth.users(id) on delete set null,
  reason text check (length(btrim(reason)) between 1 and 500),
  unique (context_id,stripe_event_id),
  foreign key (context_id,stripe_event_id) references public.billing_stripe_events(context_id,stripe_event_id)
);

create table billing_internal.billing_contract_access_ends (
  subscription_id uuid primary key references public.billing_subscriptions(id),
  review_id uuid not null unique references billing_internal.payment_incident_reviews(id),
  effective_at timestamptz not null
);
alter table billing_internal.payment_incident_reviews enable row level security;
alter table billing_internal.billing_contract_access_ends enable row level security;
revoke all on billing_internal.payment_incident_reviews,billing_internal.billing_contract_access_ends
  from public,anon,authenticated,service_role;

create function public.record_test_payment_incident(p_account text,p_event text,p_lease uuid,
  p_intent text,p_kind text,p_status text,p_refunded bigint,p_captured bigint)
returns text language plpgsql security definer set search_path = '' as $$
declare
  item record;
  invoice record;
  category text;
  at_now timestamptz := clock_timestamp();
begin
  select e.*,c.owner_id,c.id as customer_id into item from public.billing_stripe_events e
  join public.billing_stripe_contexts cx on cx.id=e.context_id and cx.mode='test' and cx.stripe_account_id=p_account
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

create function public.list_test_payment_incidents()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then raise exception using errcode='42501',message='Accès administrateur requis.'; end if;
  return coalesce((
    select jsonb_agg(to_jsonb(row_data) order by row_data.observed_at desc) from (
      select r.id,r.stripe_event_id,r.stripe_object_id,r.category,r.observed_at,r.disposition,
        c.owner_id,u.email,
        not exists (select 1 from billing_internal.payment_incident_reviews newer
          join public.billing_stripe_events en on (en.context_id,en.stripe_event_id)=(newer.context_id,newer.stripe_event_id)
          where newer.context_id=r.context_id and newer.stripe_object_id=r.stripe_object_id
            and (en.stripe_created_at,newer.observed_at,newer.id)>(e.stripe_created_at,r.observed_at,r.id)) as current
      from billing_internal.payment_incident_reviews r
      join public.billing_stripe_events e on (e.context_id,e.stripe_event_id)=(r.context_id,r.stripe_event_id)
      join public.billing_invoice_periods i on i.id=r.invoice_id
      join public.billing_subscriptions s on s.id=i.billing_subscription_id
      join public.billing_customers c on c.id=s.billing_customer_id
      left join auth.users u on u.id=c.owner_id
      order by r.observed_at desc limit 50
    ) row_data
  ),'[]'::jsonb);
end;
$$;

create function public.decide_test_payment_incident(p_review uuid,p_actor uuid,p_disposition text,p_reason text,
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
  join public.billing_stripe_contexts cx on cx.id=r.context_id and cx.mode='test'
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

revoke all on function public.record_test_payment_incident(text,text,uuid,text,text,text,bigint,bigint),
  public.decide_test_payment_incident(uuid,uuid,text,text,text,text,text,text,text,bigint,bigint),
  public.list_test_payment_incidents() from public,anon,authenticated,service_role;
grant execute on function public.record_test_payment_incident(text,text,uuid,text,text,text,bigint,bigint),
  public.decide_test_payment_incident(uuid,uuid,text,text,text,text,text,text,text,bigint,bigint) to service_role;
grant execute on function public.list_test_payment_incidents() to authenticated;

-- Only a named Test account and its selected contract can impose a Test restriction.
create function billing_internal.test_payment_incident_suspends(p_owner uuid)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1 from billing_internal.checkout_test_accounts f
    cross join lateral public.billing_resolve_entitlements_at(p_owner,statement_timestamp()) d
    join billing_internal.billing_contract_access_ends x on x.subscription_id=d.subscription_id
    join public.billing_subscriptions s on s.id=x.subscription_id and s.context_id=f.context_id
    where f.owner_id=p_owner and billing_internal.stripe_test_rights_enabled(p_owner,f.context_id)
      and d.access_source='none' and x.effective_at<=statement_timestamp()
  );
$$;
revoke all on function billing_internal.test_payment_incident_suspends(uuid) from public,anon,authenticated,service_role;

-- Keep Stripe timestamps intact. Only the local administrative decision ends entitlement.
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
  reviewed_end timestamptz;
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
    select e.effective_at into reviewed_end from billing_internal.billing_contract_access_ends e
    where e.subscription_id=contract.id and e.effective_at<=p_at;
    paid_end := least(paid_end,reviewed_end);
    if p_at >= paid_end and reviewed_end is null and contract.cancel_effective_at is null and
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

create or replace function public.has_application_business_access(
  p_user_id uuid, p_at timestamptz default clock_timestamp()
) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_administrators admin where admin.user_id = p_user_id)
  or exists (
    select 1 from public.application_user_authorizations subject
    cross join public.account_trial_runtime_config trial
    cross join public.billing_runtime_config billing
    where subject.user_id = p_user_id and subject.status = 'active'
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
    and (config.commercial_access_enabled or billing_internal.test_payment_incident_suspends(subject.user_id));
$$;

create or replace function billing_internal.can_read_dossier_as(p_user_id uuid, p_person_id uuid)
returns boolean language sql stable set search_path = '' as $$
  select p_user_id is not null
    and public.has_application_business_access(p_user_id, statement_timestamp())
    and exists (
      select 1 from public.protected_persons person
      cross join public.billing_runtime_config config
      cross join public.account_trial_runtime_config trial
      where person.id = p_person_id and (
        person.owner_id = p_user_id or (
          exists (select 1 from public.protected_person_access access
            where access.protected_person_id = person.id and access.user_id = p_user_id)
          and not billing_internal.test_payment_incident_suspends(person.owner_id)
          and case when config.shared_access_enforcement_enabled then exists (
            select 1 from public.billing_resolve_entitlements_at(person.owner_id, statement_timestamp()) decision
            where decision.access_source in ('trial', 'commercial', 'administrative', 'legacy', 'development')
          ) when trial.enforcement_enabled then
            public.has_application_business_access(person.owner_id, statement_timestamp())
          else true end
        )
      )
    );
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
    when subject.account_mode = 'autonomous' and (config.commercial_access_enabled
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
