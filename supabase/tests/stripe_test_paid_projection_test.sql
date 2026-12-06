begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
values ('f0480000-0000-4000-8000-000000000001','authenticated','authenticated','paid-owner@example.test',now(),'{}','{}'),
       ('f0480000-0000-4000-8000-000000000002','authenticated','authenticated','paid-other@example.test',now(),'{}','{}'),
       ('f0480000-0000-4000-8000-000000000003','authenticated','authenticated','paid-reader@example.test',now(),'{}','{}');
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id in ('f0480000-0000-4000-8000-000000000001','f0480000-0000-4000-8000-000000000002');
update public.application_user_authorizations set status='active',registration_intent='collaborator',account_mode='collaborator'
where user_id='f0480000-0000-4000-8000-000000000003';
insert into public.billing_stripe_contexts(id,stripe_account_id,mode) values ('f0480000-0000-4000-8100-000000000001','acct_paidFixture','test');
insert into billing_internal.checkout_test_accounts(context_id,owner_id)
values ('f0480000-0000-4000-8100-000000000001','f0480000-0000-4000-8000-000000000001');
insert into public.account_trials(user_id,terms_version,terms_accepted_at,started_at,ends_at,deletion_eligible_at)
values ('f0480000-0000-4000-8000-000000000001','fixture',now()-interval '31 days',now()-interval '31 days',now()-interval '1 day',now()+interval '29 days');
insert into public.billing_customers(id,context_id,owner_id,stripe_customer_id)
values ('f0480000-0000-4000-8200-000000000001','f0480000-0000-4000-8100-000000000001','f0480000-0000-4000-8000-000000000001','cus_paidOwner');
insert into public.billing_price_mappings(id,context_id,stripe_price_id,plan_key,billing_cycle,currency,amount_cents,sale_enabled)
values ('f0480000-0000-4000-8300-000000000001','f0480000-0000-4000-8100-000000000001','price_paidMonth','essential','monthly','eur',300,true);
insert into public.billing_checkout_attempts(id,context_id,billing_customer_id,price_mapping_id,intent,state,consent_version,
  consented_at,expires_at,stripe_checkout_session_id,checkout_origin,checkout_consent_token)
values ('f0480000-0000-4000-8400-000000000001','f0480000-0000-4000-8100-000000000001','f0480000-0000-4000-8200-000000000001',
  'f0480000-0000-4000-8300-000000000001','subscribe_now','awaiting_payment','essential-checkout-v1',now()-interval '10 minutes',
  now()+interval '110 minutes','cs_test_paid','https://patrigest.fr',repeat('1',32));
create temporary table proof as
select jsonb_build_object('attempt','f0480000-0000-4000-8400-000000000001','session','cs_test_paid','price','price_paidMonth',
  'invoice','in_paidFixture','subscription','sub_paidFixture','payment','pi_paidFixture','status','active','currency','eur','cents',300,'reason','initial',
  'startedAt',now()-interval '3 minutes','paidAt',now()-interval '2 minutes','from',now()-interval '3 minutes','until',now()+interval '3 seconds') doc,
  null::uuid lease;
select public.receive_test_stripe_event('acct_paidFixture','evt_paidFixture','invoice.paid','in_paidFixture','cus_paidOwner',now());
update proof set lease=(public.claim_test_stripe_event('acct_paidFixture','evt_paidFixture')->>'lease')::uuid;

select extensions.ok(not has_function_privilege('authenticated','public.project_test_stripe_invoice(text,text,uuid,jsonb)','execute')
  and not has_function_privilege('anon','public.get_test_billing_portal_subject(uuid,text)','execute')
  and has_function_privilege('service_role','public.project_test_stripe_invoice(text,text,uuid,jsonb)','execute'),
  'les preuves et le portail utilisent des RPC réservées au serveur');
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_paidFixture',lease,doc) from proof),
  'scope_disabled','la liste Checkout seule ne permet pas de projeter un droit Test');
update billing_internal.checkout_test_accounts set entitlements_enabled=true where owner_id='f0480000-0000-4000-8000-000000000001';
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_paidFixture',gen_random_uuid(),doc) from proof),
  'lease_invalid','un événement non réservé est refusé');
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_paidFixture',lease,doc||'{"cents":30}'::jsonb) from proof),
  'proof_mismatch','une preuve de montant incompatible est refusée');
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_paidFixture',lease,doc) from proof),
  'applied','le premier paiement immédiat prouvé est accepté');
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_paidFixture',lease,doc) from proof),
  'already_applied','le rejeu ne crée pas une seconde période payée');
select extensions.is((select access_source from public.billing_resolve_entitlements_at('f0480000-0000-4000-8000-000000000001',clock_timestamp())),
  'commercial','la preuve ouvre le droit via le moteur existant');
select extensions.is((select active_dossier_limit from public.resolve_owner_dossier_capacity('f0480000-0000-4000-8000-000000000001')),
  2,'le plafond du compte de recette payé est de deux dossiers');
select extensions.ok((select trial_converted_at is not null from public.billing_account_lifecycle
  where owner_id='f0480000-0000-4000-8000-000000000001'),'la conversion de l’essai est tracée sans changer son calendrier');
select extensions.ok(public.get_test_billing_portal_subject('f0480000-0000-4000-8000-000000000002','acct_paidFixture') is null,
  'un autre compte ne peut obtenir le client Stripe');
select extensions.is(public.get_test_billing_portal_subject('f0480000-0000-4000-8000-000000000001','acct_paidFixture')->>'customer',
  'cus_paidOwner','le portail reçoit le seul client associé au compte');

insert into public.billing_price_mappings(id,context_id,stripe_price_id,plan_key,billing_cycle,currency,amount_cents,sale_enabled)
values ('f0480000-0000-4000-8300-000000000002','f0480000-0000-4000-8100-000000000001','price_paidYear','essential','annual','eur',3000,true);
select extensions.ok(not has_function_privilege('authenticated','public.reserve_test_cadence_change(uuid,text,timestamptz,text)','execute')
  and not has_function_privilege('anon','public.bind_test_cadence_schedule(uuid,text,uuid,text,boolean)','execute')
  and has_function_privilege('service_role','public.reserve_test_cadence_change(uuid,text,timestamptz,text)','execute'),
  'seul le serveur peut réserver et rattacher un changement');
select extensions.ok(public.reserve_test_cadence_change('f0480000-0000-4000-8000-000000000002','acct_paidFixture',now()+interval '3 seconds','annual') is null,
  'un autre compte ne peut pas réserver la périodicité');
create temporary table cadence as select public.reserve_test_cadence_change(
  'f0480000-0000-4000-8000-000000000001','acct_paidFixture',now()+interval '3 seconds','annual') data;
select extensions.is((select data->>'newPrice' from cadence),'price_paidYear','le tarif cible vient des correspondances du même contexte');
select extensions.is(public.reserve_test_cadence_change('f0480000-0000-4000-8000-000000000001','acct_paidFixture',now()+interval '3 seconds','annual'),
  (select data from cadence),'la même demande retourne la même réservation');
select extensions.ok(public.bind_test_cadence_schedule('f0480000-0000-4000-8000-000000000001','acct_paidFixture',
  (select (data->>'id')::uuid from cadence),'sub_sched_switch',false),'le calendrier est rattaché à la réservation');
select extensions.ok(not public.bind_test_cadence_schedule('f0480000-0000-4000-8000-000000000001','acct_paidFixture',
  (select (data->>'id')::uuid from cadence),'sub_sched_foreign',true),'un autre calendrier ne remplace pas celui réservé');
select extensions.is((select price_mapping_id from public.billing_subscriptions where stripe_subscription_id='sub_paidFixture'),
  'f0480000-0000-4000-8300-000000000001'::uuid,'le rattachement seul ne modifie pas le contrat payé');
select public.finish_test_stripe_event('acct_paidFixture','evt_paidFixture',lease,'processed','APPLIED') from proof;
select public.receive_test_stripe_event('acct_paidFixture','evt_switchPaid','invoice.paid','in_switchPaid','cus_paidOwner',now());
create temporary table switched as select doc||jsonb_build_object('invoice','in_switchPaid','payment','pi_switchPaid','price','price_paidYear',
  'schedule','sub_sched_switch','cents',3000,'reason','renewal','from',now()+interval '3 seconds','paidAt',now()+interval '3 seconds',
  'until',now()+interval '5 seconds','transition',(select data->>'id' from cadence),'providerReason','subscription_update') doc,
  (public.claim_test_stripe_event('acct_paidFixture','evt_switchPaid')->>'lease')::uuid lease from proof;
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_switchPaid',lease,doc) from switched),
  'period_ineligible','aucune période ne peut être ouverte avant la date consentie');
select set_config('request.jwt.claim.sub','f0480000-0000-4000-8000-000000000001',true);
set local role authenticated;
insert into public.protected_persons(id,owner_id,first_name,last_name)
values ('f0480000-0000-4000-8700-000000000001','f0480000-0000-4000-8000-000000000001','Fixture','Partage valide'),
  ('f0480000-0000-4000-8700-000000000002','f0480000-0000-4000-8000-000000000001','Fixture','Partage révoqué');
reset role;
insert into public.protected_person_access(protected_person_id,user_id,role,invited_by)
values ('f0480000-0000-4000-8700-000000000001','f0480000-0000-4000-8000-000000000003','read_only','f0480000-0000-4000-8000-000000000001'),
  ('f0480000-0000-4000-8700-000000000002','f0480000-0000-4000-8000-000000000003','manager','f0480000-0000-4000-8000-000000000001');
delete from public.protected_person_access where protected_person_id='f0480000-0000-4000-8700-000000000002';
select set_config('request.jwt.claim.sub','',true);
select pg_sleep(greatest(0,extract(epoch from now()+interval '3 seconds'-clock_timestamp()))::double precision);
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_switchPaid',lease,doc-'transition') from switched),
  'transition_mismatch','une facture Stripe subscription_update sans transition réservée reste rejetée');
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_switchPaid',lease,doc||'{"schedule":"sub_sched_foreign"}'::jsonb) from switched),
  'transition_mismatch','un calendrier étranger ne peut justifier le nouveau prix');
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_switchPaid',lease,doc) from switched),
  'applied','la période payée au nouveau tarif est acceptée à la frontière exacte');
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_switchPaid',lease,doc) from switched),
  'already_applied','le rejeu de la même transition reste idempotent');
select extensions.is((select price_mapping_id from public.billing_subscriptions where stripe_subscription_id='sub_paidFixture'),
  'f0480000-0000-4000-8300-000000000002'::uuid,'le tarif du contrat ne change qu’après validation de la nouvelle période');
select extensions.is((select price_mapping_id from public.billing_invoice_periods where stripe_invoice_id='in_paidFixture'),
  'f0480000-0000-4000-8300-000000000001'::uuid,'le tarif historique est conservé sur la facture initiale');
select extensions.is((select price_mapping_id from public.billing_checkout_attempts where stripe_checkout_session_id='cs_test_paid'),
  'f0480000-0000-4000-8300-000000000001'::uuid,'le consentement du Checkout initial reste inchangé');
update public.billing_subscriptions set stripe_status='canceled',stripe_ended_at=now()+interval '5 seconds',
  cancel_effective_at=now()+interval '5 seconds',end_reason='voluntary'
where stripe_subscription_id='sub_paidFixture';
select pg_sleep(greatest(0,extract(epoch from now()+interval '5 seconds'-clock_timestamp()))::double precision);
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_switchPaid',lease,doc) from switched),
  'contract_ended','une facture tardive ne rouvre aucun contrat annulé');
select extensions.is(public.get_test_checkout_offer('f0480000-0000-4000-8000-000000000001','acct_paidFixture')->>'intent',
  'subscribe_now','la conservation commerciale permet une nouvelle souscription sans nouvel essai');
select public.billing_record_lifecycle_at('f0480000-0000-4000-8000-000000000001',clock_timestamp());
insert into public.billing_purge_jobs(owner_id,episode_id,kind,request_key,eligible_at)
select owner_id,id,kind,gen_random_uuid(),retention_until from public.billing_lifecycle_episodes
where owner_id='f0480000-0000-4000-8000-000000000001' and kind='retention' and closed_at is null;
update public.billing_runtime_config set shared_access_enforcement_enabled=true;
select set_config('request.jwt.claim.sub','f0480000-0000-4000-8000-000000000003',true);
set local role authenticated;
select extensions.ok(not public.can_read_protected_person('f0480000-0000-4000-8700-000000000001'),
  'le partage valide est temporairement inaccessible pendant la conservation');
reset role;
select set_config('request.jwt.claim.sub','',true);
select public.finish_test_stripe_event('acct_paidFixture','evt_switchPaid',lease,'processed','APPLIED') from switched;
insert into public.billing_checkout_attempts(id,context_id,billing_customer_id,price_mapping_id,intent,state,consent_version,
  consented_at,expires_at,stripe_checkout_session_id,checkout_origin,checkout_consent_token)
values ('f0480000-0000-4000-8400-000000000003','f0480000-0000-4000-8100-000000000001','f0480000-0000-4000-8200-000000000001',
  'f0480000-0000-4000-8300-000000000001','subscribe_now','awaiting_payment','essential-checkout-v1',now()+interval '5 seconds',
  now()+interval '110 minutes','cs_test_returned','https://patrigest.fr',repeat('3',32));
select public.receive_test_stripe_event('acct_paidFixture','evt_returnedPaid','invoice.paid','in_returnedPaid','cus_paidOwner',now());
create temporary table resubscribed as select doc||jsonb_build_object('attempt','f0480000-0000-4000-8400-000000000003',
  'session','cs_test_returned','invoice','in_returnedPaid','subscription','sub_returned','payment','pi_returnedPaid',
  'startedAt',now()+interval '5 seconds','paidAt',now()+interval '5 seconds','from',now()+interval '5 seconds','until',now()+interval '1 month') doc,
  (public.claim_test_stripe_event('acct_paidFixture','evt_returnedPaid')->>'lease')::uuid lease from proof;
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_returnedPaid',lease,doc) from resubscribed),
  'applied','un nouveau paiement prouvé rétablit les droits sur un nouveau contrat');
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_returnedPaid',lease,doc) from resubscribed),
  'already_applied','le nouveau paiement ne peut être attribué deux fois');
select extensions.is((select active_dossier_limit from public.resolve_owner_dossier_capacity('f0480000-0000-4000-8000-000000000001')),
  2,'la capacité Essentiel originale est rétablie');
select extensions.is((select ends_at from public.account_trials where user_id='f0480000-0000-4000-8000-000000000001'),
  now()-interval '1 day','le réabonnement ne modifie pas la date de fin de l’essai historique');
select extensions.is((select state from public.billing_purge_jobs where owner_id='f0480000-0000-4000-8000-000000000001'),
  'canceled','un effacement encore réversible est annulé après paiement vérifié');
select set_config('request.jwt.claim.sub','f0480000-0000-4000-8000-000000000003',true);
set local role authenticated;
select extensions.ok(public.can_read_protected_person('f0480000-0000-4000-8700-000000000001')
  and not public.can_manage_protected_person('f0480000-0000-4000-8700-000000000001'),
  'le partage en lecture seule redevient accessible avec son rôle initial');
select extensions.ok(not public.can_read_protected_person('f0480000-0000-4000-8700-000000000002'),
  'le partage révoqué ne réapparaît pas');
reset role;
select set_config('request.jwt.claim.sub','',true);
update public.billing_runtime_config set shared_access_enforcement_enabled=false;

insert into public.account_trials(user_id,terms_version,terms_accepted_at,started_at,ends_at,deletion_eligible_at)
values ('f0480000-0000-4000-8000-000000000002','fixture',now()-interval '31 days',now()-interval '31 days',now()-interval '1 day',now()+interval '29 days');
insert into billing_internal.checkout_test_accounts(context_id,owner_id,entitlements_enabled)
values ('f0480000-0000-4000-8100-000000000001','f0480000-0000-4000-8000-000000000002',true);
insert into public.billing_customers(id,context_id,owner_id,stripe_customer_id)
values ('f0480000-0000-4000-8200-000000000002','f0480000-0000-4000-8100-000000000001','f0480000-0000-4000-8000-000000000002','cus_paidScheduled');
insert into public.billing_checkout_attempts(id,context_id,billing_customer_id,price_mapping_id,intent,state,consent_version,
  consented_at,scheduled_for,expires_at,stripe_checkout_session_id,stripe_setup_status,stripe_schedule_id,checkout_origin,checkout_consent_token)
values ('f0480000-0000-4000-8400-000000000002','f0480000-0000-4000-8100-000000000001','f0480000-0000-4000-8200-000000000002',
  'f0480000-0000-4000-8300-000000000001','setup_trial','scheduled','essential-checkout-v1',now()-interval '3 days',now()-interval '1 day',
  now()-interval '3 days'+interval '2 hours','cs_test_scheduled','succeeded','sub_sched_paid','https://patrigest.fr',repeat('2',32));
select public.receive_test_stripe_event('acct_paidFixture','evt_scheduledPaid','invoice.paid','in_scheduledPaid','cus_paidScheduled',now());
update proof set doc=doc||jsonb_build_object('attempt','f0480000-0000-4000-8400-000000000002','session','cs_test_scheduled',
  'invoice','in_scheduledPaid','subscription','sub_scheduledPaid','schedule','sub_sched_paid','payment','pi_scheduledPaid','until',now()+interval '1 month'),
  lease=(public.claim_test_stripe_event('acct_paidFixture','evt_scheduledPaid')->>'lease')::uuid;
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_scheduledPaid',lease,
  doc||jsonb_build_object('paidAt',now()-interval '2 days')) from proof),'schedule_mismatch',
  'un calendrier ne peut donner de droit avec un paiement antérieur à la fin de l’essai');
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_scheduledPaid',lease,doc) from proof),
  'applied','une première facture après le début du calendrier convertit l’essai');
select extensions.is((select ends_at from public.account_trials where user_id='f0480000-0000-4000-8000-000000000002'),
  now()-interval '1 day','la date initiale de l’essai reste strictement identique');
update billing_internal.checkout_test_accounts set entitlements_enabled=false where owner_id='f0480000-0000-4000-8000-000000000002';
select extensions.ok((select access_source<>'commercial'
  from public.billing_resolve_entitlements_at('f0480000-0000-4000-8000-000000000002',clock_timestamp())),
  'retirer l’activation nominative exclut la preuve Test des droits effectifs');
select extensions.ok((select not stripe_sales_enabled and not commercial_access_enabled and not shared_access_enforcement_enabled
  and not notifications_enabled and not purges_enabled from public.billing_runtime_config),'les cinq indicateurs globaux restent désactivés');
select * from extensions.finish();
rollback;
