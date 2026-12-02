begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
values ('f0460000-0000-4000-8000-000000000001','authenticated','authenticated','hook-owner@example.test',now(),'{}','{}'),
       ('f0460000-0000-4000-8000-000000000002','authenticated','authenticated','hook-third@example.test',now(),'{}','{}');
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id::text like 'f0460000-%';
insert into public.billing_stripe_contexts(id,stripe_account_id,mode) values
('f0460000-0000-4000-8100-000000000001','acct_hookFixture','test'),
('f0460000-0000-4000-8100-000000000002','acct_liveFixture','live');
insert into billing_internal.checkout_test_accounts(context_id,owner_id)
select 'f0460000-0000-4000-8100-000000000001',id from auth.users where id::text like 'f0460000-%';
insert into public.billing_customers(id,context_id,owner_id,stripe_customer_id) values
('f0460000-0000-4000-8200-000000000001','f0460000-0000-4000-8100-000000000001','f0460000-0000-4000-8000-000000000001','cus_hookOwner'),
('f0460000-0000-4000-8200-000000000002','f0460000-0000-4000-8100-000000000001','f0460000-0000-4000-8000-000000000002','cus_hookThird');
insert into public.billing_price_mappings(id,context_id,stripe_price_id,plan_key,billing_cycle,currency,amount_cents,sale_enabled) values
('f0460000-0000-4000-8300-000000000001','f0460000-0000-4000-8100-000000000001','price_hook','essential','annual','eur',3000,true);
insert into public.billing_checkout_attempts(id,context_id,billing_customer_id,price_mapping_id,intent,consent_version,
  consented_at,scheduled_for,expires_at,checkout_origin)
values ('f0460000-0000-4000-8400-000000000001','f0460000-0000-4000-8100-000000000001','f0460000-0000-4000-8200-000000000001',
  'f0460000-0000-4000-8300-000000000001','setup_trial','fixture',now(),now()+interval '10 days',now()+interval '2 hours','https://patrigest.fr'),
       ('f0460000-0000-4000-8400-000000000002','f0460000-0000-4000-8100-000000000001','f0460000-0000-4000-8200-000000000002',
  'f0460000-0000-4000-8300-000000000001','setup_trial','fixture',now(),now()+interval '10 days',now()+interval '2 hours','https://patrigest.fr');

select extensions.ok(not has_function_privilege('authenticated','public.receive_test_stripe_event(text,text,text,text,text,timestamptz)','execute')
  and not has_function_privilege('anon','public.claim_test_stripe_event(text,text)','execute')
  and has_function_privilege('service_role','public.claim_test_stripe_event(text,text)','execute'),'les RPC webhook sont réservées au serveur');
select extensions.throws_ok($$ select public.receive_test_stripe_event('acct_liveFixture','evt_hookLive',
  'checkout.session.completed','cs_test_hook','cus_hookOwner',now()) $$,'22023','Contexte Stripe Test absent.','un contexte live ne reçoit aucun événement');
select extensions.ok(not public.receive_test_stripe_event('acct_hookFixture','evt_hookOther','invoice.paid','in_other','cus_outside',now()),
  'un ancien client Stripe hors recette ne rentre pas dans la file');

select extensions.ok(public.receive_test_stripe_event('acct_hookFixture','evt_hookComplete','checkout.session.completed','cs_test_hook','cus_hookOwner',now()),
  'la réception est persistée');
select extensions.ok(public.receive_test_stripe_event('acct_hookFixture','evt_hookComplete','checkout.session.completed','cs_test_hook','cus_hookOwner',now()),
  'le doublon est acquitté');
select extensions.is((select count(*) from public.billing_stripe_events where stripe_event_id='evt_hookComplete'),1::bigint,'le doublon ne crée aucune seconde ligne');
select extensions.throws_ok($$ select public.receive_test_stripe_event('acct_hookFixture','evt_hookComplete',
  'checkout.session.completed','cs_test_other','cus_hookOwner',now()) $$,'22023','Événement Stripe contradictoire.','un doublon contradictoire est refusé');

create temporary table current_hook as select public.claim_test_stripe_event('acct_hookFixture','evt_hookComplete') as work;
select extensions.ok((select work is not null from current_hook),'le worker reçoit une réservation');
select extensions.ok(public.claim_test_stripe_event('acct_hookFixture','evt_hookComplete') is null,'un autre worker ne traite pas la même réservation');
select extensions.ok(public.receive_test_stripe_event('acct_hookFixture','evt_hookOlder','setup_intent.created','seti_hook','cus_hookOwner',now()-interval '1 minute'),
  'un événement plus ancien est accepté');
select extensions.ok(public.claim_test_stripe_event('acct_hookFixture','evt_hookOlder') is null,'deux événements du même client ne sont pas traités ensemble');
select extensions.ok(not public.finish_test_stripe_event('acct_hookFixture','evt_hookComplete',gen_random_uuid(),'processed','FIXTURE'),
  'un autre jeton ne peut pas terminer le traitement');
select extensions.ok((select public.finish_test_stripe_event('acct_hookFixture','evt_hookComplete',(work->>'lease')::uuid,'retry','STRIPE_READ_FAILED') from current_hook),
  'une erreur temporaire préserve la possibilité de reprendre');
select extensions.ok(public.claim_test_stripe_event('acct_hookFixture','evt_hookComplete') is null,'le délai de reprise est opposable');
update public.billing_stripe_events set available_at=now() where stripe_event_id='evt_hookComplete';
update current_hook set work=public.claim_test_stripe_event('acct_hookFixture','evt_hookComplete');
select extensions.ok((select public.finish_test_stripe_event('acct_hookFixture','evt_hookComplete',(work->>'lease')::uuid,'processed','CHECKOUT_OBSERVED',
  'f0460000-0000-4000-8400-000000000001','cs_test_hook','complete','seti_hook','succeeded','setup') from current_hook),
  'le SetupIntent et la session relus sont synchronisés ensemble');
select extensions.ok((select stripe_setup_intent_id='seti_hook' and stripe_setup_status='succeeded' and stripe_checkout_status='complete'
  and state='awaiting_payment' and stripe_schedule_id is null from public.billing_checkout_attempts where id='f0460000-0000-4000-8400-000000000001'),
  'la session terminée reste sans abonnement ni calendrier');

update current_hook set work=public.claim_test_stripe_event('acct_hookFixture','evt_hookOlder');
select extensions.ok((select public.finish_test_stripe_event('acct_hookFixture','evt_hookOlder',(work->>'lease')::uuid,'processed','CHECKOUT_OBSERVED',
  'f0460000-0000-4000-8400-000000000001','cs_test_hook','open','seti_hook','requires_action','setup') from current_hook),
  'une observation obsolète est consommée');
select extensions.is((select error_code from public.billing_stripe_events where stripe_event_id='evt_hookOlder'),'ATTEMPT_TERMINAL',
  'une observation tardive ne rouvre pas la session');

select extensions.ok(public.receive_test_stripe_event('acct_hookFixture','evt_hookMismatch','checkout.session.completed','cs_test_hook','cus_hookOwner',now()),
  'une nouvelle livraison sert à vérifier les rattachements');
update current_hook set work=public.claim_test_stripe_event('acct_hookFixture','evt_hookMismatch');
select extensions.ok((select public.finish_test_stripe_event('acct_hookFixture','evt_hookMismatch',(work->>'lease')::uuid,'processed','CHECKOUT_OBSERVED',
  'f0460000-0000-4000-8400-000000000002','cs_test_hook','complete','seti_hook','succeeded','setup') from current_hook),
  'le traitement croisé est classé sans effet');
select extensions.is((select error_code from public.billing_stripe_events where stripe_event_id='evt_hookMismatch'),'ATTEMPT_MISMATCH',
  'le client ne peut pas faire évoluer la tentative d’un autre compte');
select extensions.ok((select state='reserved' and stripe_checkout_session_id is null
  from public.billing_checkout_attempts where id='f0460000-0000-4000-8400-000000000002'),'le compte tiers demeure intact');
select extensions.ok(public.receive_test_stripe_event('acct_hookFixture','evt_hookCrash','invoice.paid','in_hook','cus_hookThird',now()),
  'une facture de recette est recevable pour observation');
update current_hook set work=public.claim_test_stripe_event('acct_hookFixture','evt_hookCrash');
update public.billing_stripe_events set lease_until=clock_timestamp()-interval '1 second' where stripe_event_id='evt_hookCrash';
create temporary table reclaimed_hook as select public.claim_test_stripe_event('acct_hookFixture','evt_hookCrash') as work;
select extensions.ok((select a.work->>'lease' <> b.work->>'lease' from current_hook a cross join reclaimed_hook b),
  'une réservation interrompue est reprise avec un nouveau jeton');
select extensions.ok((select not public.finish_test_stripe_event('acct_hookFixture','evt_hookCrash',(work->>'lease')::uuid,'processed','FIXTURE') from current_hook),
  'le worker interrompu ne peut plus terminer le traitement');
select extensions.ok((select public.finish_test_stripe_event('acct_hookFixture','evt_hookCrash',(work->>'lease')::uuid,'processed','OBSERVED_ONLY') from reclaimed_hook),
  'la facture observée ne modifie aucun droit');
select extensions.is((select count(*) from public.billing_subscriptions where context_id='f0460000-0000-4000-8100-000000000001'),0::bigint,
  'aucun abonnement projeté par les webhooks Test');
select extensions.is((select count(*) from billing_internal.accepted_invoice_periods where context_id='f0460000-0000-4000-8100-000000000001'),0::bigint,
  'aucun paiement ou droit commercial accepté');
select * from extensions.finish();
rollback;
