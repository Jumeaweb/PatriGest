alter table public.billing_checkout_attempts
  add column stripe_checkout_status text check (stripe_checkout_status in ('open','complete','expired')),
  add column stripe_setup_status text check (stripe_setup_status in (
    'requires_payment_method','requires_confirmation','requires_action','processing','canceled','succeeded'
  ));

create function billing_internal.test_stripe_event_customer(p_account text,p_customer text)
returns uuid language sql stable set search_path = '' as $$
  select c.context_id from public.billing_customers c
  join public.billing_stripe_contexts s on s.id=c.context_id
  where c.stripe_customer_id=p_customer and s.stripe_account_id=p_account and s.mode='test'
    and c.context_id=billing_internal.test_checkout_context(c.owner_id,p_account);
$$;

create function public.receive_test_stripe_event(p_account text,p_event text,p_type text,
    p_object text,p_customer text,p_created timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare scope_id uuid;
begin
  if not exists (select 1 from public.billing_stripe_contexts s where s.stripe_account_id=p_account and s.mode='test') then
    raise exception using errcode='22023',message='Contexte Stripe Test absent.';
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

-- A lease serializes re-reads for each test customer, even across event types.
-- The transaction lock prevents two workers from starting overlapping leases.
create function public.claim_test_stripe_event(p_account text,p_event text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare item public.billing_stripe_events%rowtype;
begin
  if current_setting('transaction_isolation') not in ('read committed','read uncommitted') then
    raise exception using errcode='25000',message='Le traitement Stripe exige READ COMMITTED.';
  end if;
  select e.* into item
  from public.billing_stripe_events e join public.billing_stripe_contexts s on s.id=e.context_id
  where s.stripe_account_id=p_account and s.mode='test' and (p_event is null or e.stripe_event_id=p_event)
    and e.stripe_customer_id is not null and e.stripe_object_id is not null
    and ((e.state in ('pending','retry') and e.available_at<=statement_timestamp())
      or (e.state='processing' and e.lease_until<=statement_timestamp()))
    and not exists(select 1 from public.billing_stripe_events running where running.context_id=e.context_id
      and running.stripe_customer_id=e.stripe_customer_id and running.state='processing' and running.lease_until>statement_timestamp())
  order by e.available_at,e.received_at,e.stripe_event_id limit 1 for update of e skip locked;
  if not found or not pg_try_advisory_xact_lock(hashtextextended('stripe-test:'||item.context_id||':'||item.stripe_customer_id,0)) then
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

create function public.finish_test_stripe_event(p_account text,p_event text,p_lease uuid,p_outcome text,p_code text,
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
  where s.mode='test' and s.stripe_account_id=p_account and e.stripe_event_id=p_event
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
      or p_session is null or p_session !~ '^cs_test_[A-Za-z0-9]+$'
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

revoke all on function billing_internal.test_stripe_event_customer(text,text),
  public.receive_test_stripe_event(text,text,text,text,text,timestamptz), public.claim_test_stripe_event(text,text),
  public.finish_test_stripe_event(text,text,uuid,text,text,uuid,text,text,text,text,text)
from public, anon, authenticated, service_role;
grant execute on function public.receive_test_stripe_event(text,text,text,text,text,timestamptz),
  public.claim_test_stripe_event(text,text),public.finish_test_stripe_event(text,text,uuid,text,text,uuid,text,text,text,text,text)
to service_role;
