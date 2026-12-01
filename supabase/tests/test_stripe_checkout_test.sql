begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

insert into auth.users(id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
select id, 'authenticated', 'authenticated', 'checkout-' || ord || '@example.test', now(), '{}', '{}'
from unnest(array[
  'f0450000-0000-4000-8000-000000000001'::uuid,
  'f0450000-0000-4000-8000-000000000002',
  'f0450000-0000-4000-8000-000000000003',
  'f0450000-0000-4000-8000-000000000004',
  'f0450000-0000-4000-8000-000000000005'
]) with ordinality as users(id,ord);
update public.application_user_authorizations set status=case when user_id='f0450000-0000-4000-8000-000000000004' then 'pending' else 'active' end,
  registration_intent=case when user_id='f0450000-0000-4000-8000-000000000003' then 'collaborator' else 'autonomous' end,
  account_mode=case when user_id='f0450000-0000-4000-8000-000000000003' then 'collaborator'
    when user_id='f0450000-0000-4000-8000-000000000004' then null else 'autonomous' end
where user_id::text like 'f0450000-%';
insert into public.account_trials(user_id,terms_version,terms_accepted_at,started_at,ends_at,deletion_eligible_at)
values ('f0450000-0000-4000-8000-000000000001','fixture',now()-interval '10 days',now()-interval '10 days',now()+interval '20 days',now()+interval '50 days'),
       ('f0450000-0000-4000-8000-000000000002','fixture',now()-interval '35 days',now()-interval '35 days',now()-interval '5 days',now()+interval '25 days');
insert into public.account_administrative_plan_assignments(owner_id,plan_key,billing_period,dossier_capacity_key,reason,created_by,created_at,updated_at)
values ('f0450000-0000-4000-8000-000000000002','essential','monthly','included','fixture','f0450000-0000-4000-8000-000000000005',now(),now());
insert into public.billing_stripe_contexts(id,stripe_account_id,mode) values
('f0450000-0000-4000-8100-000000000001','acct_checkoutFixture','test'),
('f0450000-0000-4000-8100-000000000002','acct_checkoutFixture','live');
insert into billing_internal.checkout_test_accounts(context_id,owner_id)
select 'f0450000-0000-4000-8100-000000000001',user_id
from public.application_user_authorizations
where user_id::text like 'f0450000-%' and user_id<>'f0450000-0000-4000-8000-000000000005';
insert into public.billing_price_mappings(context_id,stripe_price_id,plan_key,billing_cycle,currency,amount_cents,sale_enabled) values
('f0450000-0000-4000-8100-000000000001','price_fixtureMonthly','essential','monthly','eur',300,true),
('f0450000-0000-4000-8100-000000000001','price_fixtureAnnual','essential','annual','eur',3000,true);

select extensions.ok(
  not has_function_privilege('authenticated','public.reserve_test_checkout(uuid,text,text,text,text,boolean,text)','EXECUTE')
  and not has_function_privilege('anon','public.get_test_checkout_attempt(uuid,text,uuid)','EXECUTE')
  and has_function_privilege('service_role','public.record_test_checkout_session(uuid,text,uuid,text,text)','EXECUTE'),
  'les RPC Checkout sont réservées au serveur');
select extensions.is(public.get_test_checkout_offer('f0450000-0000-4000-8000-000000000003','acct_checkoutFixture')->>'status',
  'disabled','un collaborateur est refusé même sur la liste de recette');
select extensions.is(public.get_test_checkout_offer('f0450000-0000-4000-8000-000000000004','acct_checkoutFixture')->>'status',
  'disabled','un compte non validé est refusé');
select extensions.is(public.get_test_checkout_offer('f0450000-0000-4000-8000-000000000005','acct_checkoutFixture')->>'status',
  'disabled','un compte hors de la liste de recette est refusé');

create temporary table checkout_fixture(owner uuid, offer jsonb, reservation jsonb);
insert into checkout_fixture(owner,offer)
select user_id,public.get_test_checkout_offer(user_id,'acct_checkoutFixture')
from public.account_trials where user_id::text like 'f0450000-%';
select extensions.is((select offer->>'intent' from checkout_fixture where owner='f0450000-0000-4000-8000-000000000001'),
  'setup_trial','un essai actif utilise setup');
select extensions.is((select (offer->>'scheduledFor')::timestamptz from checkout_fixture where owner='f0450000-0000-4000-8000-000000000001'),
  (select ends_at from public.account_trials where user_id='f0450000-0000-4000-8000-000000000001'),'l’échéance de l’essai est conservée à l’identique');
select extensions.is((select offer->>'intent' from checkout_fixture where owner='f0450000-0000-4000-8000-000000000002'),
  'subscribe_now','une reprise après essai utilise le paiement immédiat');
select extensions.is((select public.reserve_test_checkout(owner,'acct_checkoutFixture','annual',offer->>'version','https://patrigest.fr',false)->>'status'
  from checkout_fixture where owner='f0450000-0000-4000-8000-000000000002'),'changed','le consentement à la conversion est obligatoire');
select extensions.is((select public.reserve_test_checkout(owner,'acct_checkoutFixture','price_forged',offer->>'version','https://patrigest.fr',false)->>'status'
  from checkout_fixture where owner='f0450000-0000-4000-8000-000000000001'),'configuration','un tarif soumis par le navigateur est refusé');

update checkout_fixture set reservation=public.reserve_test_checkout(owner,'acct_checkoutFixture','monthly',offer->>'version','https://patrigest.fr',false)
where owner='f0450000-0000-4000-8000-000000000001';
select extensions.is((select reservation->>'key' from checkout_fixture where owner='f0450000-0000-4000-8000-000000000001'),
  (select public.reserve_test_checkout(owner,'acct_checkoutFixture','monthly',offer->>'version','https://patrigest.fr',false)->>'key'
  from checkout_fixture where owner='f0450000-0000-4000-8000-000000000001'),'la réservation client conserve la même clé');
update checkout_fixture set reservation=public.reserve_test_checkout(owner,'acct_checkoutFixture',
  case when offer->>'intent'='setup_trial' then 'monthly' else 'annual' end,offer->>'version','https://patrigest.fr',
  (offer->>'conversion')::boolean,case when offer->>'intent'='setup_trial' then 'cus_fixtureTrial' else 'cus_fixtureImmediate' end);
select extensions.is((select reservation#>>'{attempt,stripePrice}' from checkout_fixture where owner='f0450000-0000-4000-8000-000000000002'),
  'price_fixtureAnnual','la périodicité annuelle sélectionne le tarif serveur correspondant');
select extensions.is((select public.reserve_test_checkout(owner,'acct_checkoutFixture','annual',offer->>'version',
  'https://patrigest.fr',false)->>'compatible' from checkout_fixture where owner='f0450000-0000-4000-8000-000000000001'),
  'false','une autre périodicité ne réserve pas de deuxième tentative');
select extensions.is((select count(*) from public.billing_checkout_attempts where context_id='f0450000-0000-4000-8100-000000000001'),2::bigint,
  'une seule tentative ouverte existe par client');
select extensions.ok((select public.record_test_checkout_session(owner,'acct_checkoutFixture',
  (reservation#>>'{attempt,id}')::uuid,'cs_test_trial','session_open') from checkout_fixture
  where owner='f0450000-0000-4000-8000-000000000001'),'la session ouverte est associée une fois au compte propriétaire');
select extensions.ok((select not public.record_test_checkout_session(owner,'acct_checkoutFixture',
  (reservation#>>'{attempt,id}')::uuid,'cs_test_other','session_open') from checkout_fixture
  where owner='f0450000-0000-4000-8000-000000000001'),'une autre session ne peut pas écraser la session associée');
select extensions.ok((select not public.record_test_checkout_session(owner,'acct_checkoutFixture',
  (reservation#>>'{attempt,id}')::uuid,'cs_live_wrong','session_open') from checkout_fixture
  where owner='f0450000-0000-4000-8000-000000000001'),'une session live est refusée');
select extensions.ok((select public.record_test_checkout_session(owner,'acct_checkoutFixture',
  (reservation#>>'{attempt,id}')::uuid,'cs_test_fixture','awaiting_payment') from checkout_fixture
  where owner='f0450000-0000-4000-8000-000000000002'),'une confirmation Stripe reste en attente de preuve de paiement');
select extensions.ok((select public.get_test_checkout_attempt('f0450000-0000-4000-8000-000000000001','acct_checkoutFixture',
  (reservation#>>'{attempt,id}')::uuid) is null from checkout_fixture where owner='f0450000-0000-4000-8000-000000000002'),
  'un autre compte ne peut pas récupérer la tentative');
select extensions.is((select status from public.account_administrative_plan_assignments where owner_id='f0450000-0000-4000-8000-000000000002'),
  'active','l’attribution administrative est conservée après le retour');
select extensions.is((select count(*) from public.billing_subscriptions where context_id='f0450000-0000-4000-8100-000000000001'),0::bigint,
  'Checkout ne crée aucun droit commercial ni projection d’abonnement');
select extensions.ok((select not stripe_sales_enabled and not commercial_access_enabled and not shared_access_enforcement_enabled
  and not notifications_enabled and not purges_enabled from public.billing_runtime_config),'les cinq indicateurs globaux restent désactivés');
select * from extensions.finish();
rollback;
