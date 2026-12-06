begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
values ('f0950000-0000-4000-8000-000000000001','authenticated','authenticated','scope-live@example.test',now(),'{}','{}'),
       ('f0950000-0000-4000-8000-000000000002','authenticated','authenticated','scope-test@example.test',now(),'{}','{}');
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id in ('f0950000-0000-4000-8000-000000000001','f0950000-0000-4000-8000-000000000002');
insert into public.billing_stripe_contexts(id,stripe_account_id,mode) values
  ('f0950000-0000-4000-8100-000000000001','acct_modesFixture','live'),
  ('f0950000-0000-4000-8100-000000000002','acct_modesFixture','test');
insert into billing_internal.live_stripe_settings(context_id) values ('f0950000-0000-4000-8100-000000000001');
insert into billing_internal.checkout_test_accounts(context_id,owner_id,entitlements_enabled) values
  ('f0950000-0000-4000-8100-000000000001','f0950000-0000-4000-8000-000000000001',true),
  ('f0950000-0000-4000-8100-000000000002','f0950000-0000-4000-8000-000000000002',true);
insert into public.billing_customers(context_id,owner_id,stripe_customer_id) values
  ('f0950000-0000-4000-8100-000000000001','f0950000-0000-4000-8000-000000000001','cus_liveScope'),
  ('f0950000-0000-4000-8100-000000000002','f0950000-0000-4000-8000-000000000002','cus_testScope');

select extensions.ok(not has_function_privilege('authenticated','public.run_stripe_live_operation(text,jsonb)','execute')
  and not has_function_privilege('anon','public.run_stripe_live_operation(text,jsonb)','execute')
  and has_function_privilege('service_role','public.run_stripe_live_operation(text,jsonb)','execute'),
  'le répartiteur Live est exclusivement serveur');
select extensions.ok(public.run_stripe_live_operation('get_stripe_event_queue','{"p_account":"acct_modesFixture"}') is null,
  'un contexte Live inscrit mais désactivé ne traite aucun événement');
select extensions.is(public.get_test_stripe_event_queue('acct_modesFixture')->'ready','[]'::jsonb,
  'le registre Test reste disponible sans configuration Live');

update billing_internal.live_stripe_settings set processing_enabled=true
where context_id='f0950000-0000-4000-8100-000000000001';
select extensions.is(public.run_stripe_live_operation('get_checkout_offer',
  '{"p_account":"acct_modesFixture","p_owner":"f0950000-0000-4000-8000-000000000001"}')->>'status',
  'disabled','un webhook Live actif ne suffit pas pour autoriser les achats');
select extensions.ok(public.run_stripe_live_operation('get_stripe_event_queue','{"p_account":"acct_other"}') is null,
  'le fournisseur Stripe doit correspondre au context Live configuré');

create temporary table scoped_input as
select jsonb_build_object('p_account','acct_modesFixture','p_event','evt_modes','p_type','invoice.paid',
  'p_object','in_modes','p_customer','cus_liveScope','p_created',now()) data;
select extensions.is(public.run_stripe_live_operation('receive_stripe_event',(select data from scoped_input)),
  'true'::jsonb,'une livraison Live est enregistrée dans son contexte');
select extensions.is(public.run_stripe_live_operation('receive_stripe_event',(select data||'{"p_customer":"cus_testScope"}' from scoped_input)),
  'false'::jsonb,'le répartiteur Live ignore un client inscrit uniquement dans Test');
select extensions.ok(not public.receive_test_stripe_event('acct_modesFixture','evt_crossMode','invoice.paid','in_modes','cus_liveScope',now()),
  'le webhook Test ne connaît pas les clients Live même si le compte Stripe a le même identifiant');
select extensions.ok(public.receive_test_stripe_event('acct_modesFixture','evt_modes','invoice.paid','in_modes','cus_testScope',now()),
  'un même identifiant évènementiel peut exister dans les deux contextes sans collision');
select extensions.is((select count(*) from public.billing_stripe_events where stripe_event_id='evt_modes'),2::bigint,
  'les événements restent séparés par contexte');
create temporary table scoped_claim as
select public.run_stripe_live_operation('claim_stripe_event','{"p_account":"acct_modesFixture","p_event":"evt_modes"}') live,
  public.claim_test_stripe_event('acct_modesFixture','evt_modes') test;
select extensions.is((select live->>'customer' from scoped_claim),'cus_liveScope','réservation Live dans son contexte');
select extensions.is((select test->>'customer' from scoped_claim),'cus_testScope','le mode Test est restauré après appel Live');
select extensions.is(public.run_stripe_live_operation('finish_stripe_event',(select jsonb_build_object(
  'p_account','acct_modesFixture','p_event','evt_modes','p_lease',test->>'lease','p_outcome','processed','p_code','OBSERVED_ONLY') from scoped_claim)),
  'false'::jsonb,'un bail Test ne peut pas terminer un événement Live');
select extensions.is(public.run_stripe_live_operation('project_stripe_invoice',(select jsonb_build_object(
  'p_account','acct_modesFixture','p_event','evt_modes','p_lease',test->>'lease','p_proof',jsonb_build_object('invoice','in_modes')) from scoped_claim)),
  '"lease_invalid"'::jsonb,'un bail Test ne peut jamais accepter une facture Live');
select extensions.is((select count(*) from billing_internal.accepted_invoice_periods p
  where p.context_id='f0950000-0000-4000-8100-000000000001'),0::bigint,'aucune période Live ne provient du registre Test');

insert into public.billing_price_mappings(id,context_id,stripe_price_id,plan_key,billing_cycle,currency,amount_cents,sale_enabled) values
  ('f0950000-0000-4000-8300-000000000001','f0950000-0000-4000-8100-000000000002','price_scopeMonth','essential','monthly','eur',300,true),
  ('f0950000-0000-4000-8300-000000000002','f0950000-0000-4000-8100-000000000002','price_scopeYear','essential','annual','eur',3000,true);
insert into public.billing_checkout_attempts(id,context_id,billing_customer_id,price_mapping_id,intent,state,consent_version,
  consented_at,expires_at,finished_at,stripe_checkout_session_id,checkout_origin,checkout_consent_token)
select 'f0950000-0000-4000-8400-000000000001',context_id,id,'f0950000-0000-4000-8300-000000000001','subscribe_now',
  'completed','fixture',now()-interval '10 minutes',now()+interval '1 hour',now(),'cs_test_scope','https://patrigest.fr',repeat('1',32)
from public.billing_customers where stripe_customer_id='cus_testScope';
insert into public.billing_subscriptions(id,context_id,billing_customer_id,price_mapping_id,checkout_attempt_id,
  stripe_subscription_id,stripe_status,started_at)
select 'f0950000-0000-4000-8500-000000000001',context_id,billing_customer_id,price_mapping_id,id,'sub_scope','active',now()-interval '5 minutes'
from public.billing_checkout_attempts where stripe_checkout_session_id='cs_test_scope';
insert into public.billing_invoice_periods(id,context_id,billing_subscription_id,price_mapping_id,stripe_invoice_id,billing_reason,
  stripe_status,billed_from,billed_until,currency,amount_due_cents,stripe_reported_paid_at,payment_evidence,payment_verified_at,stripe_payment_intent_id)
select 'f0950000-0000-4000-8600-000000000001',context_id,id,price_mapping_id,'in_scope','initial','paid',started_at,
  now()+interval '1 month','eur',300,started_at,'stripe_verified',started_at,'pi_scope'
from public.billing_subscriptions where stripe_subscription_id='sub_scope';
select extensions.is(public.billing_accept_verified_invoice_at('f0950000-0000-4000-8600-000000000001',clock_timestamp()),
  'applied','la fixture possède une période déjà payée');
create temporary table scoped_cadence as
select (public.reserve_test_cadence_change('f0950000-0000-4000-8000-000000000002','acct_modesFixture',now()+interval '1 month','annual')->>'id')::uuid id;
select extensions.ok(public.bind_test_cadence_schedule('f0950000-0000-4000-8000-000000000002','acct_modesFixture',
  (select id from scoped_cadence),'sub_sched_scope',false),'la programmation prend un bail pendant son appel au prestataire');
select extensions.ok(public.request_test_cadence_cancellation('f0950000-0000-4000-8000-000000000002','acct_modesFixture',now()+interval '1 month') is null,
  'la demande attend pendant l’écriture du calendrier');
select extensions.ok(public.bind_test_cadence_schedule('f0950000-0000-4000-8000-000000000002','acct_modesFixture',
  (select id from scoped_cadence),'sub_sched_scope',true),'la confirmation termine le bail de programmation');
select extensions.is(public.request_test_cadence_cancellation('f0950000-0000-4000-8000-000000000002','acct_modesFixture',now()+interval '1 month')->>'schedule',
  'sub_sched_scope','la demande durable désigne exactement le calendrier à annuler');
select extensions.is(jsonb_array_length(public.get_test_cadence_cancellation_queue('acct_modesFixture')),1,
  'la reprise Test voit uniquement la demande encore non confirmée');
select extensions.is(public.run_stripe_live_operation('get_cadence_cancellation_queue','{"p_account":"acct_modesFixture"}'),
  '[]'::jsonb,'la reprise Live ne voit pas la demande Test');
select extensions.ok(public.reserve_test_cadence_change('f0950000-0000-4000-8000-000000000002','acct_modesFixture',now()+interval '1 month','annual') is null,
  'le nouveau tarif ne peut être armé de nouveau après consentement à la résiliation');
select extensions.ok(public.confirm_test_cadence_cancellation('f0950000-0000-4000-8000-000000000002','acct_modesFixture',
  (select id from scoped_cadence),'sub_sched_scope'),'la confirmation retire la demande de la file sans affecter la période payée');
select extensions.is(jsonb_array_length(public.get_test_cadence_cancellation_queue('acct_modesFixture')),0,'la reprise est idempotente après confirmation');
select extensions.ok(public.confirm_test_cadence_cancellation('f0950000-0000-4000-8000-000000000002','acct_modesFixture',
  (select id from scoped_cadence),'sub_sched_scope',true),'la reprise du renouvellement conserve la trace de résiliation');
select extensions.is((select price_mapping_id from public.billing_subscriptions where stripe_subscription_id='sub_scope'),
  'f0950000-0000-4000-8300-000000000001'::uuid,'le renouvellement repris conserve le prix actuellement payé');
select * from extensions.finish();
rollback;
