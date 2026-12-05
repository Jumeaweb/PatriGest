begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();
create function pg_temp.fixture_id(name text) returns uuid language sql immutable as $$
  select md5('pat-incident:'||name)::uuid
$$;
insert into auth.users(id,email,raw_user_meta_data)
select pg_temp.fixture_id(name),name||'@incident.fixture.example','{}'::jsonb from unnest(array['subscriber','admin']) name;
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id in (pg_temp.fixture_id('subscriber'),pg_temp.fixture_id('admin'));
insert into public.platform_administrators(user_id) values(pg_temp.fixture_id('admin'));
insert into public.protected_persons(id,owner_id,first_name,last_name)
values(pg_temp.fixture_id('dossier'),pg_temp.fixture_id('subscriber'),'Fixture','Incident');
insert into public.billing_stripe_contexts(id,stripe_account_id,mode) values(pg_temp.fixture_id('context'),'acct_IncidentFixture','test');
insert into billing_internal.checkout_test_accounts(context_id,owner_id,entitlements_enabled)
values(pg_temp.fixture_id('context'),pg_temp.fixture_id('subscriber'),true);
insert into public.billing_customers(id,context_id,owner_id,stripe_customer_id)
values(pg_temp.fixture_id('customer'),pg_temp.fixture_id('context'),pg_temp.fixture_id('subscriber'),'cus_IncidentFixture');
insert into public.billing_price_mappings(id,context_id,stripe_price_id,plan_key,billing_cycle,currency,amount_cents)
values(pg_temp.fixture_id('price'),pg_temp.fixture_id('context'),'price_IncidentFixture','essential','monthly','eur',300);
insert into public.billing_subscriptions(id,context_id,billing_customer_id,price_mapping_id,stripe_subscription_id,stripe_status,started_at)
values(pg_temp.fixture_id('subscription'),pg_temp.fixture_id('context'),pg_temp.fixture_id('customer'),pg_temp.fixture_id('price'),
 'sub_IncidentFixture','active',now()-interval '31 days');
insert into public.billing_invoice_periods(id,context_id,billing_subscription_id,price_mapping_id,stripe_invoice_id,
  billing_reason,stripe_status,billed_from,billed_until,currency,amount_due_cents,stripe_reported_paid_at,
  payment_evidence,payment_verified_at,stripe_payment_intent_id)
select pg_temp.fixture_id(name),pg_temp.fixture_id('context'),pg_temp.fixture_id('subscription'),pg_temp.fixture_id('price'),
  'in_Incident'||name,reason,'paid',starts,ends,'eur',300,starts,'stripe_verified',starts,'pi_Incident'||name
from (values('Old','initial',now()-interval '31 days',now()-interval '1 day'),
            ('Current','renewal',now()-interval '1 day',now()+interval '29 days')) as v(name,reason,starts,ends);
insert into billing_internal.accepted_invoice_periods(invoice_id,context_id,subscription_id,applied_at,billed_from,paid_until,plan_key)
select id,context_id,billing_subscription_id,billed_from,billed_from,billed_until,'essential'
from public.billing_invoice_periods where context_id=pg_temp.fixture_id('context');

create function pg_temp.incident(event text, kind text, object text, intent text, status text, amount bigint, observed timestamptz)
returns text language plpgsql as $$
declare lease uuid; outcome text;
begin
  perform public.receive_test_stripe_event('acct_IncidentFixture',event,
    case when kind='refund' then 'charge.refunded' when status in ('won','lost') then 'charge.dispute.closed' else 'charge.dispute.created' end,
    object,'cus_IncidentFixture',observed);
  lease := (public.claim_test_stripe_event('acct_IncidentFixture',event)->>'lease')::uuid;
  outcome := public.record_test_payment_incident('acct_IncidentFixture',event,lease,intent,kind,status,amount,300);
  perform public.finish_test_stripe_event('acct_IncidentFixture',event,lease,'processed',outcome);
  return outcome;
end;
$$;

select extensions.is(pg_temp.incident('evt_IncidentPartial','refund','ch_IncidentCurrent','pi_IncidentCurrent','refund',50,now()-interval '1 hour'),
  'INCIDENT_RECORDED','partial refund is recorded');
select extensions.is(pg_temp.incident('evt_IncidentOld','refund','ch_IncidentOld','pi_IncidentOld','refund',300,now()-interval '2 hours'),
  'INCIDENT_RECORDED','historical refund is recorded');
select extensions.is(pg_temp.incident('evt_IncidentFull','refund','ch_IncidentCurrent','pi_IncidentCurrent','refund',300,now()),
  'INCIDENT_RECORDED','current refund is recorded without changing entitlement');
select extensions.is(pg_temp.incident('evt_IncidentOpen','dispute','du_IncidentCurrent','pi_IncidentCurrent','open',0,now()-interval '1 hour'),
  'INCIDENT_RECORDED','open dispute is surfaced');
select extensions.is(pg_temp.incident('evt_IncidentWon','dispute','du_IncidentCurrent','pi_IncidentCurrent','won',0,now()-interval '40 minutes'),
  'INCIDENT_RECORDED','won dispute is recorded');
select extensions.is(pg_temp.incident('evt_IncidentLost','dispute','du_IncidentCurrent','pi_IncidentCurrent','lost',0,now()),
  'INCIDENT_RECORDED','lost dispute waits for a decision');
select extensions.is(pg_temp.incident('evt_IncidentFraud','dispute','du_IncidentFraud','pi_IncidentCurrent','fraud',0,now()),
  'INCIDENT_RECORDED','fraud waits for an explicit decision');
select extensions.is((select count(*) from billing_internal.payment_incident_reviews
  where context_id=pg_temp.fixture_id('context')),7::bigint,'all cases have an audit row');
select extensions.is((select access_source from public.billing_resolve_entitlements_at(pg_temp.fixture_id('subscriber'),clock_timestamp())),
  'commercial','receiving any incident alone leaves the current paid rights intact');

create function pg_temp.incident_with_details(event_id text, event_type text, object_id text,
  kind text, status text, stripe_status text, refund bigint, amount bigint, deadline timestamptz, observed timestamptz)
returns text language plpgsql as $$
declare lease uuid; outcome text;
begin
  perform public.receive_test_stripe_event('acct_IncidentFixture',event_id,event_type,object_id,'cus_IncidentFixture',observed);
  lease := (public.claim_test_stripe_event('acct_IncidentFixture',event_id)->>'lease')::uuid;
  outcome := public.record_test_payment_incident_details('acct_IncidentFixture',event_id,lease,'pi_IncidentCurrent',
    kind,status,refund,300,amount,'fraudulent',stripe_status,deadline);
  perform public.finish_test_stripe_event('acct_IncidentFixture',event_id,lease,'processed',outcome);
  return outcome;
end;
$$;

select extensions.is(pg_temp.incident_with_details('evt_DisabledNotice','charge.refunded','ch_DisabledNotice',
  'refund','refund','succeeded',50,50,null,now()-interval '3 minutes'),'INCIDENT_RECORDED','incidents are recorded while notifications are disabled');
select extensions.is((select count(*) from public.billing_notification_jobs where payment_incident_id is not null),0::bigint,'disabled configuration queues no notification');
update public.billing_runtime_config set notifications_enabled=true;
select extensions.is(pg_temp.incident_with_details('evt_NoticeCreated','charge.dispute.created','du_Notice',
  'dispute','fraud','needs_response',0,250,now()+interval '10 hours',now()-interval '2 minutes'),'INCIDENT_RECORDED','records payment incident details');
select extensions.is(pg_temp.incident_with_details('evt_NoticeUpdated','charge.dispute.updated','du_Notice',
  'dispute','fraud','needs_response',0,250,now()+interval '10 hours',now()-interval '1 minute'),'INCIDENT_RECORDED','technical update is still traceable');
select extensions.is((select count(*) from public.billing_notification_jobs where payment_incident_id is not null),2::bigint,'same status and deadline deduplicate notification and reminder');
select extensions.is(pg_temp.incident_with_details('evt_NoticeClosed','charge.dispute.closed','du_Notice',
  'dispute','won','won',0,250,now()+interval '10 hours',now()),'INCIDENT_RECORDED','records the final Stripe status');

create temporary table incident_email_claim as
select item from jsonb_array_elements(public.claim_payment_incident_notifications('fixture@example.test')) as x(item);
select extensions.is((select count(*) from incident_email_claim),2::bigint,'opening and outcome emails are reserved but closed dispute reminder is canceled');
select extensions.is((select state from public.billing_notification_jobs where notification_code='payment_reply_reminder'),
  'canceled','reminder is stale immediately after closure');
select extensions.ok((select bool_and(public.finish_subscription_lifecycle_notification((item->>'id')::uuid,(item->>'lease')::uuid,false))
  from incident_email_claim),'existing queue finalizer retries both notices');
update public.billing_notification_jobs set due_at=clock_timestamp() where payment_incident_id is not null and state='retry';
select extensions.ok((select bool_and(retry->>'key'=c.item->>'key' and retry->>'email'='fixture@example.test')
  from jsonb_array_elements(public.claim_payment_incident_notifications('other@example.test')) retry
  join incident_email_claim c on retry->>'id'=c.item->>'id'),'retry keeps idempotency key and recipient');
update public.billing_runtime_config set notifications_enabled=false;
select extensions.is(jsonb_array_length(public.claim_payment_incident_notifications('fixture@example.test')),0,'claim is disabled by the global flag');

select set_config('request.jwt.claim.sub',pg_temp.fixture_id('subscriber')::text,true);
select extensions.throws_ok('select public.get_administrative_payment_incidents()', '42501','Accès administrateur requis.','non administrators cannot read the projection');
select set_config('request.jwt.claim.sub',pg_temp.fixture_id('admin')::text,true);
select extensions.is(public.get_administrative_payment_incidents('won','test',1)->'items'->0->>'amount_cents','250','projection exposes incident amount and environment filter');
select extensions.is(public.get_administrative_payment_incidents('all','live',1)->>'total','0','test incidents never appear in the production filter');
select extensions.ok(not has_function_privilege('authenticated','public.claim_payment_incident_notifications(text)','execute'),'browser accounts cannot claim email jobs');
select set_config('request.jwt.claim.sub','',true);

select extensions.is(pg_temp.incident_with_details('evt_SummaryOpen','charge.dispute.created','du_SummaryOpen',
  'dispute','open','needs_response',0,200,now()+interval '1 day',now()),'INCIDENT_RECORDED','records an incident in progress');
select set_config('request.jwt.claim.sub',pg_temp.fixture_id('subscriber')::text,true);
select extensions.throws_ok('select public.get_administrative_payment_incident_summary()', '42501',
  'Accès administrateur requis.','non administrators cannot read the summary');
select extensions.ok(not has_function_privilege('anon','public.get_administrative_payment_incident_summary()','execute'),
  'anonymous users cannot call the summary');
select set_config('request.jwt.claim.sub',pg_temp.fixture_id('admin')::text,true);
select extensions.is(public.get_administrative_payment_incident_summary()->'test',
  '{"total":7,"actionRequired":3,"inProgress":1,"resolved":3}'::jsonb,
  'latest observations partition distinct incidents into actionable, open and resolved');
select extensions.is(public.get_administrative_payment_incident_summary()->'test'->>'actionRequired',
  public.get_administrative_payment_incidents('decision','test',1)->>'total',
  'the summary decision count agrees with the detailed list');
select extensions.is(public.get_administrative_payment_incident_summary()->'live',
  '{"total":0,"actionRequired":0,"inProgress":0,"resolved":0}'::jsonb,
  'empty production returns zeroes and excludes all Test incidents');

insert into public.billing_stripe_contexts(id,stripe_account_id,mode)
values(pg_temp.fixture_id('summary-live'),'acct_SummaryLive','live');
insert into public.billing_customers(id,context_id,owner_id,stripe_customer_id)
values(pg_temp.fixture_id('live-customer'),pg_temp.fixture_id('summary-live'),pg_temp.fixture_id('subscriber'),'cus_SummaryLive');
insert into public.billing_price_mappings(id,context_id,stripe_price_id,plan_key,billing_cycle,currency,amount_cents)
values(pg_temp.fixture_id('live-price'),pg_temp.fixture_id('summary-live'),'price_SummaryLive','essential','monthly','eur',300);
insert into public.billing_subscriptions(id,context_id,billing_customer_id,price_mapping_id,stripe_subscription_id,stripe_status,started_at)
values(pg_temp.fixture_id('live-subscription'),pg_temp.fixture_id('summary-live'),pg_temp.fixture_id('live-customer'),
  pg_temp.fixture_id('live-price'),'sub_SummaryLive','active',now()-interval '1 day');
insert into public.billing_invoice_periods(id,context_id,billing_subscription_id,price_mapping_id,stripe_invoice_id,
  billing_reason,stripe_status,billed_from,billed_until,currency,amount_due_cents,stripe_reported_paid_at,
  payment_evidence,payment_verified_at,stripe_payment_intent_id)
values(pg_temp.fixture_id('live-invoice'),pg_temp.fixture_id('summary-live'),pg_temp.fixture_id('live-subscription'),
  pg_temp.fixture_id('live-price'),'in_SummaryLive','initial','paid',now()-interval '1 day',now()+interval '29 days',
  'eur',300,now()-interval '1 day','stripe_verified',now()-interval '1 day','pi_SummaryLive');
insert into public.billing_stripe_events(context_id,stripe_event_id,event_type,stripe_object_id,state,stripe_created_at,processed_at)
values(pg_temp.fixture_id('summary-live'),'evt_SummaryLive','charge.dispute.created','du_SummaryOpen','processed',now(),now());
insert into billing_internal.payment_incident_reviews(context_id,stripe_event_id,invoice_id,stripe_object_id,category)
values(pg_temp.fixture_id('summary-live'),'evt_SummaryLive',pg_temp.fixture_id('live-invoice'),'du_SummaryOpen','dispute_open');
select extensions.is(public.get_administrative_payment_incident_summary(),
  '{"test":{"total":7,"actionRequired":3,"inProgress":1,"resolved":3},"live":{"total":1,"actionRequired":0,"inProgress":1,"resolved":0}}'::jsonb,
  'the same object identifier in different environments is counted separately');
select set_config('request.jwt.claim.sub','',true);

create function pg_temp.decide(event text, kind text, status text, amount bigint, disposition text default 'suspend')
returns boolean language sql as $$
  select public.decide_test_payment_incident(r.id,pg_temp.fixture_id('admin'),$5,'preuve vérifiée',
   'acct_IncidentFixture',r.stripe_object_id,i.stripe_payment_intent_id,kind,status,amount,300)
  from billing_internal.payment_incident_reviews r join public.billing_invoice_periods i on i.id=r.invoice_id
  where r.context_id=pg_temp.fixture_id('context') and r.stripe_event_id=event
$$;
create function pg_temp.probe_decision(event text, kind text, status text, amount bigint)
returns boolean language plpgsql as $$
declare allowed boolean;
begin
  allowed := pg_temp.decide(event,kind,status,amount);
  raise exception using errcode='PTSTR',message='Rollback fixture decision';
exception when sqlstate 'PTSTR' then
  return allowed;
end;
$$;
select extensions.ok(not pg_temp.decide('evt_IncidentPartial','refund','refund',50),'partial refund cannot suspend');
select extensions.ok(not pg_temp.decide('evt_IncidentOld','refund','refund',300),'historical refund cannot suspend');
select extensions.ok(not pg_temp.decide('evt_IncidentWon','dispute','won',0),'won or superseded dispute cannot suspend');
select extensions.ok(not pg_temp.decide('evt_IncidentLost','dispute','won',0),'fresh Stripe status must still support the decision');
select extensions.ok(pg_temp.probe_decision('evt_IncidentFull','refund','refund',300),'fully refunded current period permits an explicit decision');
select extensions.ok(pg_temp.probe_decision('evt_IncidentLost','dispute','lost',0),'verified lost dispute permits an explicit decision');
select extensions.ok(pg_temp.decide('evt_IncidentFraud','dispute','fraud',0),'administrator can suspend after verifying fraud');
select extensions.ok(not pg_temp.decide('evt_IncidentFraud','dispute','fraud',0),'repeating the decision has no effect');
select extensions.ok((select access_source='none' and grace_ends_at is null
  and retention_until=public.billing_retention_deadline(retention_started_at)
  from public.billing_resolve_entitlements_at(pg_temp.fixture_id('subscriber'),clock_timestamp())),
  'administrative suspension starts 12 civil months of retention without a new grace period');
select extensions.ok((select disposition='suspend' and reason='preuve vérifiée' and decided_by=pg_temp.fixture_id('admin')
  from billing_internal.payment_incident_reviews where stripe_event_id='evt_IncidentFraud'),
  'administrative reason and author are recorded');
select extensions.ok((select stripe_status='active' and stripe_ended_at is null
  from public.billing_subscriptions where id=pg_temp.fixture_id('subscription')),
  'Stripe state is preserved separately from the local decision');
select extensions.ok(pg_temp.decide('evt_IncidentFull','refund','refund',300,'maintain'),
  'the refund leaves the action queue after an explicit decision');
select extensions.ok(pg_temp.decide('evt_IncidentLost','dispute','lost',0,'maintain'),
  'the final closed dispute leaves the action queue after an explicit decision');
select set_config('request.jwt.claim.sub',pg_temp.fixture_id('admin')::text,true);
select extensions.is(public.get_administrative_payment_incident_summary()->'test',
  '{"total":7,"actionRequired":0,"inProgress":2,"resolved":5}'::jsonb,
  'the actionable count reaches zero without removing incidents or hiding open disputes');
select extensions.is(public.get_administrative_payment_incidents('decision','test',1)->>'total','0',
  'the detailed decision queue also reaches zero');
select set_config('request.jwt.claim.sub',pg_temp.fixture_id('subscriber')::text,true);
select extensions.ok(public.current_commercial_access_restricted()
  and not public.can_read_protected_person(pg_temp.fixture_id('dossier')),
  'the named Test decision blocks the page and dossier policy with the global flags off');
select extensions.is(public.get_current_subscription_lifecycle()->>'state','retention',
  'the suspended user sees the retention state');
select set_config('request.jwt.claim.sub','',true);
select extensions.ok(not has_function_privilege('authenticated',
  'public.decide_test_payment_incident(uuid,uuid,text,text,text,text,text,text,text,bigint,bigint)','execute'),
  'clients cannot submit a provider assessment directly');

select * from extensions.finish();
rollback;
