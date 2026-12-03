begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
values ('f0480000-0000-4000-8000-000000000001','authenticated','authenticated','paid-owner@example.test',now(),'{}','{}'),
       ('f0480000-0000-4000-8000-000000000002','authenticated','authenticated','paid-other@example.test',now(),'{}','{}');
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id::text like 'f0480000-%';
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
  'startedAt',now()-interval '3 minutes','paidAt',now()-interval '2 minutes','from',now()-interval '3 minutes','until',now()+interval '1 month') doc,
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
update public.billing_subscriptions set stripe_status='canceled',stripe_ended_at=now(),end_reason='voluntary'
where stripe_subscription_id='sub_paidFixture';
select extensions.is((select public.project_test_stripe_invoice('acct_paidFixture','evt_paidFixture',lease,doc) from proof),
  'contract_ended','une facture tardive ne rouvre aucun contrat annulé');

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
  'invoice','in_scheduledPaid','subscription','sub_scheduledPaid','schedule','sub_sched_paid','payment','pi_scheduledPaid'),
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
