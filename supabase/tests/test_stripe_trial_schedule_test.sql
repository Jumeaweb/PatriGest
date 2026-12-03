begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
values ('f0470000-0000-4000-8000-000000000001','authenticated','authenticated','schedule-owner@example.test',now(),'{}','{}'),
       ('f0470000-0000-4000-8000-000000000002','authenticated','authenticated','schedule-other@example.test',now(),'{}','{}');
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id::text like 'f0470000-%';
insert into public.billing_stripe_contexts(id,stripe_account_id,mode) values
('f0470000-0000-4000-8100-000000000001','acct_scheduleFixture','test');
insert into billing_internal.checkout_test_accounts(context_id,owner_id)
values ('f0470000-0000-4000-8100-000000000001','f0470000-0000-4000-8000-000000000001');
insert into public.account_trials(user_id,terms_version,terms_accepted_at,started_at,ends_at,deletion_eligible_at)
values ('f0470000-0000-4000-8000-000000000001','fixture',now()-interval '10 days',now()-interval '10 days',
  now()+interval '20 days',now()+interval '50 days');
insert into public.billing_price_mappings(context_id,stripe_price_id,plan_key,billing_cycle,currency,amount_cents,sale_enabled)
values ('f0470000-0000-4000-8100-000000000001','price_scheduleAnnual','essential','annual','eur',3000,true);

create temporary table schedule_fixture as
select user_id as owner,ends_at,public.get_test_checkout_offer(user_id,'acct_scheduleFixture')->>'version' as consent,
  null::uuid as attempt, null::uuid as lease
from public.account_trials where user_id='f0470000-0000-4000-8000-000000000001';
update schedule_fixture set attempt=(public.reserve_test_checkout(owner,'acct_scheduleFixture','annual',consent,
  'https://patrigest.fr',false,'cus_scheduleOwner')#>>'{attempt,id}')::uuid;

select extensions.ok(
  not has_function_privilege('authenticated','public.claim_test_trial_schedule(text,text,uuid,uuid,text)','EXECUTE')
  and not has_function_privilege('anon','public.finish_test_trial_schedule(text,uuid,uuid,text,text)','EXECUTE')
  and has_function_privilege('service_role','public.authorize_test_trial_schedule_create(text,uuid,uuid,text)','EXECUTE'),
  'seul le serveur pilote le calendrier');
select extensions.ok((select public.claim_test_trial_schedule('acct_scheduleFixture','plan',owner,attempt) is null
  from schedule_fixture),'une session incomplète ne peut pas programmer');
update public.billing_checkout_attempts set state='awaiting_payment',stripe_checkout_session_id='cs_test_schedule',
  stripe_checkout_status='complete',stripe_setup_intent_id='seti_schedule',stripe_setup_status='succeeded',
  checkout_consent_token=null where id=(select attempt from schedule_fixture);
select extensions.is((select public.claim_test_trial_schedule('acct_scheduleFixture','plan',owner,attempt)->>'status'
  from schedule_fixture),'consent','une preuve de consentement manquante est refusée');
update public.billing_checkout_attempts set checkout_consent_token=repeat('0',32) where id=(select attempt from schedule_fixture);
select extensions.is((select public.claim_test_trial_schedule('acct_scheduleFixture','plan',owner,attempt)->>'status'
  from schedule_fixture),'consent','un consentement contradictoire est refusé');
update public.billing_checkout_attempts set checkout_consent_token=(select consent from schedule_fixture)
  where id=(select attempt from schedule_fixture);
select extensions.ok((select public.claim_test_trial_schedule('acct_scheduleFixture','plan',
  'f0470000-0000-4000-8000-000000000002',attempt) is null from schedule_fixture),'une tentative étrangère est refusée');

select public.receive_test_stripe_event('acct_scheduleFixture','evt_schedule','setup_intent.succeeded',
  'seti_schedule','cus_scheduleOwner',now());
select extensions.ok(public.claim_test_trial_schedule('acct_scheduleFixture','plan',p_event=>'evt_schedule') is null,
  'un événement asynchrone non vérifié ne peut pas programmer');
update public.billing_stripe_events set state='processed',processed_at=clock_timestamp(),error_code='CHECKOUT_OBSERVED'
where stripe_event_id='evt_schedule';
create temporary table schedule_claim as select public.claim_test_trial_schedule('acct_scheduleFixture','plan',p_event=>'evt_schedule') as job;
update schedule_fixture set lease=(select (job->>'lease')::uuid from schedule_claim);
select extensions.is((select job->>'status' from schedule_claim),'claimed','une tentative vérifiée peut être reprise');
select extensions.is((select (job->>'start')::bigint from schedule_claim),
  (select ceil(extract(epoch from ends_at))::bigint from schedule_fixture),'l’arrondi Stripe ne commence jamais avant la fin d’essai');
select extensions.is((select public.claim_test_trial_schedule('acct_scheduleFixture','plan',owner,attempt)->>'status'
  from schedule_fixture),'busy','une deuxième demande ne réserve pas de nouvelle création');
select extensions.is((select public.claim_test_trial_schedule('acct_scheduleFixture','cancel',owner,attempt)->>'status'
  from schedule_fixture),'busy','la création en cours exclut une annulation concurrente');
select extensions.ok((select not public.authorize_test_trial_schedule_create('acct_scheduleFixture',attempt,gen_random_uuid(),'pm_schedule')
  from schedule_fixture),'un faux bail ne peut pas autoriser Stripe');
select extensions.ok((select public.authorize_test_trial_schedule_create('acct_scheduleFixture',attempt,lease,'pm_schedule')
  from schedule_fixture),'le worker autorisé fige le moyen de paiement');
select extensions.ok((select not public.authorize_test_trial_schedule_create('acct_scheduleFixture',attempt,lease,'pm_other')
  from schedule_fixture),'une reprise ne change pas les paramètres Stripe');
select extensions.ok((select public.finish_test_trial_schedule('acct_scheduleFixture',attempt,lease,'scheduled','sub_sched_fixture')
  from schedule_fixture),'le calendrier confirmé est conservé');
select extensions.is((select public.get_test_trial_schedule(owner,'acct_scheduleFixture')->>'state' from schedule_fixture),
  'scheduled','le tableau affiche uniquement le calendrier confirmé');
select extensions.is((select public.claim_test_trial_schedule('acct_scheduleFixture','plan',p_event=>'evt_schedule')->>'status'),
  'done','un événement répété ne crée rien');
select extensions.is((select public.reserve_test_checkout(owner,'acct_scheduleFixture','annual',consent,'https://patrigest.fr',false)
  #>>'{attempt,id}' from schedule_fixture),(select attempt::text from schedule_fixture),'Checkout conserve la tentative déjà programmée');

update schedule_fixture f set lease=(public.claim_test_trial_schedule('acct_scheduleFixture','cancel',f.owner,f.attempt)->>'lease')::uuid;
select extensions.is((select public.get_test_trial_schedule(owner,'acct_scheduleFixture')->>'state' from schedule_fixture),
  'cancel_pending','une demande ne confirme pas encore l’annulation');
select extensions.is((select public.claim_test_trial_schedule('acct_scheduleFixture','plan',owner,attempt)->>'status'
  from schedule_fixture),'busy','une annulation en cours exclut une nouvelle création');
update public.billing_checkout_attempts set trial_schedule_lease_until=clock_timestamp()-interval '1 second'
where id=(select attempt from schedule_fixture);
select extensions.ok((select not public.finish_test_trial_schedule('acct_scheduleFixture',attempt,lease,'canceled','sub_sched_fixture')
  from schedule_fixture),'un bail expiré ne confirme aucune annulation');
update schedule_fixture f set lease=(public.claim_test_trial_schedule('acct_scheduleFixture','cancel',f.owner,f.attempt)->>'lease')::uuid;
select extensions.ok((select lease is not null from schedule_fixture),'une annulation interrompue obtient un nouveau bail');
select extensions.ok((select public.finish_test_trial_schedule('acct_scheduleFixture',attempt,lease,'canceled','sub_sched_fixture')
  from schedule_fixture),'l’annulation confirmée clôture la tentative');
select extensions.is((select public.claim_test_trial_schedule('acct_scheduleFixture','cancel',owner,attempt)->>'status'
  from schedule_fixture),'done','l’annulation répétée est idempotente');
select extensions.ok((select (public.reserve_test_checkout(owner,'acct_scheduleFixture','annual',consent,'https://patrigest.fr',false)
  #>>'{attempt,id}')::uuid<>attempt from schedule_fixture),'une nouvelle souscription explicite est possible après annulation');
select extensions.ok((select t.ends_at=f.ends_at from schedule_fixture f join public.account_trials t on t.user_id=f.owner),
  'l’essai reste inchangé');
select extensions.is((select count(*) from public.billing_subscriptions where context_id='f0470000-0000-4000-8100-000000000001'),
  0::bigint,'aucun abonnement ni droit commercial n’est projeté');
select * from extensions.finish();
rollback;
