-- PAT-STRIPE-03. Checkout is limited to explicitly enrolled autonomous test accounts.
create table billing_internal.checkout_test_accounts (
  context_id uuid not null references public.billing_stripe_contexts(id),
  owner_id uuid not null references auth.users(id) on delete cascade,
  customer_request_key uuid not null default gen_random_uuid() unique,
  customer_requested_at timestamptz,
  enabled boolean not null default true,
  primary key (context_id, owner_id)
);
alter table billing_internal.checkout_test_accounts enable row level security;
revoke all on billing_internal.checkout_test_accounts from public, anon, authenticated, service_role;

alter table public.billing_checkout_attempts
  add column checkout_origin text,
  add column checkout_consent_token text;

create function billing_internal.test_checkout_context(p_owner uuid, p_account text)
returns uuid language sql stable set search_path = '' as $$
  select c.id from public.billing_stripe_contexts c
  join billing_internal.checkout_test_accounts fixture on fixture.context_id=c.id and fixture.owner_id=p_owner and fixture.enabled
  join public.application_user_authorizations u on u.user_id=p_owner and u.status='active' and u.account_mode='autonomous'
  join public.billing_runtime_config config on config.singleton and not config.stripe_sales_enabled
  where c.mode='test' and c.stripe_account_id=p_account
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

create function public.get_test_checkout_offer(p_owner uuid, p_account text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  scope_id uuid := billing_internal.test_checkout_context(p_owner,p_account);
  now_at timestamptz := statement_timestamp();
  trial public.account_trials%rowtype;
  assignment public.account_administrative_plan_assignments%rowtype;
  decision record;
  scheduled_for timestamptz;
  intent text;
  cycles jsonb;
  mapped_prices jsonb;
  consent_token text;
begin
  if scope_id is null then return jsonb_build_object('status','disabled'); end if;
  select * into decision from public.billing_resolve_entitlements_at(p_owner,now_at);
  select * into trial from public.account_trials where user_id=p_owner;
  select * into assignment from public.account_administrative_plan_assignments
    where id=decision.administrative_assignment_id;
  if exists(select 1 from public.billing_customers c join public.billing_subscriptions s
      on (s.context_id,s.billing_customer_id)=(c.context_id,c.id)
      where c.owner_id=p_owner and s.stripe_status not in ('canceled','incomplete_expired'))
    or exists(select 1 from public.account_subscriptions s where s.owner_id=p_owner and s.plan_key is not null
      and (s.status in ('active','past_due') or (s.status='canceled' and s.current_period_ends_at>now_at))
      and (s.ended_at is null or s.ended_at>now_at)) then
    return jsonb_build_object('status','existing');
  end if;
  if not exists(select 1 from billing_internal.check_essential_dossier_capacity(p_owner) capacity where capacity.compatible) then
    return jsonb_build_object('status','capacity');
  end if;
  if trial.started_at<=now_at and trial.ends_at>now_at then
    if assignment.id is not null then return jsonb_build_object('status','trial_assignment'); end if;
    intent:='setup_trial';
    scheduled_for:=trial.ends_at;
  elsif trial.ends_at<=now_at or assignment.id is not null
    or decision.commercial_state='ended'
    or exists(select 1 from public.account_subscriptions s where s.owner_id=p_owner and s.plan_key is not null
      and (s.status='ended' or s.ended_at<=now_at or (s.status='canceled' and s.current_period_ends_at<=now_at))) then
    intent:='subscribe_now';
  else
    return jsonb_build_object('status','ineligible');
  end if;
  select jsonb_agg(mapping.billing_cycle order by mapping.billing_cycle),
    jsonb_agg(jsonb_build_array(mapping.id,mapping.stripe_price_id,mapping.amount_cents) order by mapping.billing_cycle)
  into cycles,mapped_prices
  from public.billing_price_mappings mapping where mapping.context_id=scope_id
    and mapping.plan_key='essential' and mapping.sale_enabled and mapping.retired_at is null;
  if cycles is null then return jsonb_build_object('status','configuration'); end if;
  consent_token:=md5(jsonb_build_array(intent,scheduled_for,assignment.id,assignment.updated_at,
    (select max(o.updated_at) from public.account_administrative_entitlement_overrides o where o.owner_id=p_owner
      and o.base_source='administrative' and o.base_reference_id=assignment.id),mapped_prices)::text);
  return jsonb_build_object('status','ready','intent',intent,'scheduledFor',scheduled_for,
    'conversion',assignment.id is not null,'version',consent_token,'cycles',cycles);
end;
$$;

create function billing_internal.test_checkout_attempt_payload(a public.billing_checkout_attempts)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id',a.id,'intent',a.intent,'state',a.state,'scheduledFor',a.scheduled_for,
    'consentedAt',a.consented_at,'expiresAt',a.expires_at,'key',a.idempotency_key,'sessionId',a.stripe_checkout_session_id,
    'origin',a.checkout_origin,'stripeCustomer',c.stripe_customer_id,'stripePrice',m.stripe_price_id,'cycle',m.billing_cycle)
  from public.billing_customers c join public.billing_price_mappings m on m.context_id=c.context_id
  where (c.context_id,c.id)=(a.context_id,a.billing_customer_id) and m.id=a.price_mapping_id;
$$;

create function public.reserve_test_checkout(p_owner uuid,p_account text,p_cycle text,p_version text,p_origin text,
    p_conversion boolean,p_customer text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  scope_id uuid;
  offer jsonb;
  fixture billing_internal.checkout_test_accounts%rowtype;
  customer public.billing_customers%rowtype;
  mapping public.billing_price_mappings%rowtype;
  attempt public.billing_checkout_attempts%rowtype;
  now_at timestamptz := date_trunc('second',statement_timestamp());
begin
  if current_setting('transaction_isolation') not in ('read committed','read uncommitted') then
    raise exception using errcode='25000',message='Checkout requiert READ COMMITTED.';
  end if;
  if billing_internal.test_checkout_context(p_owner,p_account) is null then return jsonb_build_object('status','disabled'); end if;
  perform public.lock_owner_dossier_capacity(p_owner);
  scope_id:=billing_internal.test_checkout_context(p_owner,p_account);
  if scope_id is null then return jsonb_build_object('status','disabled'); end if;
  offer:=public.get_test_checkout_offer(p_owner,p_account);
  if offer->>'status'<>'ready' then return offer; end if;
  if p_version is distinct from offer->>'version' or p_conversion is distinct from (offer->>'conversion')::boolean then
    return jsonb_build_object('status','changed');
  end if;
  if p_cycle is null or p_cycle not in ('monthly','annual') then return jsonb_build_object('status','configuration'); end if;
  select * into mapping from public.billing_price_mappings m
  where m.context_id=scope_id and m.plan_key='essential' and m.billing_cycle=p_cycle
    and m.currency='eur' and m.amount_cents=case p_cycle when 'monthly' then 300 else 3000 end
    and m.sale_enabled and m.retired_at is null for share;
  if not found or p_origin is null or length(p_origin)>255
     or p_origin !~ '^(https://[a-zA-Z0-9.-]+(:[0-9]+)?|http://(localhost|127[.]0[.]0[.]1)(:[0-9]+)?)$' then
    return jsonb_build_object('status','configuration');
  end if;
  select * into fixture from billing_internal.checkout_test_accounts f
    where f.context_id=scope_id and f.owner_id=p_owner and f.enabled for update;
  if not found then return jsonb_build_object('status','disabled'); end if;
  select * into customer from public.billing_customers c where c.context_id=scope_id and c.owner_id=p_owner;
  if customer.id is null then
    if fixture.customer_requested_at is null then
      update billing_internal.checkout_test_accounts set customer_requested_at=now_at
        where context_id=scope_id and owner_id=p_owner returning * into fixture;
    end if;
    -- Never try a second creation after Stripe's idempotency window.
    if fixture.customer_requested_at<=now_at-interval '23 hours' then return jsonb_build_object('status','customer_review'); end if;
    if p_customer is null then return jsonb_build_object('status','customer','key',fixture.customer_request_key); end if;
    insert into public.billing_customers(context_id,owner_id,stripe_customer_id)
      values(scope_id,p_owner,p_customer) returning * into customer;
  elsif p_customer is not null and p_customer<>customer.stripe_customer_id then
    return jsonb_build_object('status','customer_review');
  end if;
  select * into attempt from public.billing_checkout_attempts a
    where a.context_id=scope_id and a.billing_customer_id=customer.id and a.finished_at is null for update;
  if found then
    if attempt.checkout_origin is null then return jsonb_build_object('status','pending'); end if;
    return jsonb_build_object('status','attempt','attempt',billing_internal.test_checkout_attempt_payload(attempt),
      'compatible',attempt.price_mapping_id=mapping.id and attempt.intent=offer->>'intent'
        and attempt.checkout_consent_token=p_version
        and attempt.scheduled_for is not distinct from (offer->>'scheduledFor')::timestamptz
        and attempt.consent_version=case when p_conversion then 'administrative-to-essential-v1' else 'essential-checkout-v1' end);
  end if;
  insert into public.billing_checkout_attempts(context_id,billing_customer_id,price_mapping_id,intent,consent_version,
    consented_at,scheduled_for,expires_at,checkout_origin,checkout_consent_token)
  values(scope_id,customer.id,mapping.id,offer->>'intent',case when p_conversion then 'administrative-to-essential-v1' else 'essential-checkout-v1' end,
    statement_timestamp(),(offer->>'scheduledFor')::timestamptz,now_at+interval '2 hours',p_origin,p_version)
  returning * into attempt;
  return jsonb_build_object('status','attempt','compatible',true,'attempt',billing_internal.test_checkout_attempt_payload(attempt));
end;
$$;

create function public.get_test_checkout_attempt(p_owner uuid,p_account text,p_attempt uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select billing_internal.test_checkout_attempt_payload(a)
  from public.billing_checkout_attempts a join public.billing_customers c on (c.context_id,c.id)=(a.context_id,a.billing_customer_id)
  where a.context_id=billing_internal.test_checkout_context(p_owner,p_account) and c.owner_id=p_owner and a.id=p_attempt
    and a.checkout_origin is not null;
$$;

create function public.record_test_checkout_session(p_owner uuid,p_account text,p_attempt uuid,p_session text,p_state text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare scope_id uuid;
  current_offer jsonb;
begin
  if p_state is null or p_state not in ('session_open','awaiting_payment','expired')
    or (p_session is null and p_state<>'expired')
    or (p_session is not null and p_session !~ '^cs_test_[A-Za-z0-9]+$')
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

revoke all on function billing_internal.test_checkout_context(uuid,text),
  billing_internal.test_checkout_attempt_payload(public.billing_checkout_attempts)
from public, anon, authenticated, service_role;
revoke all on function public.get_test_checkout_offer(uuid,text), public.reserve_test_checkout(uuid,text,text,text,text,boolean,text),
  public.get_test_checkout_attempt(uuid,text,uuid),public.record_test_checkout_session(uuid,text,uuid,text,text)
from public, anon, authenticated, service_role;
grant execute on function public.get_test_checkout_offer(uuid,text), public.reserve_test_checkout(uuid,text,text,text,text,boolean,text),
  public.get_test_checkout_attempt(uuid,text,uuid),public.record_test_checkout_session(uuid,text,uuid,text,text)
to service_role;
