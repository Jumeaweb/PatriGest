begin;
create extension if not exists pgtap with schema extensions;
select extensions.plan(14);

insert into auth.users(id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values ('69810000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'admin-6981@example.test', now(), '{}', '{}'),
       ('69810000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'paid-6981@example.test', now(), '{}', '{}'),
       ('69810000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'other-6981@example.test', now(), '{}', '{}');
insert into public.platform_administrators(user_id) values ('69810000-0000-4000-8000-000000000001');
update public.application_user_authorizations set status = 'active', registration_intent = 'autonomous', account_mode = 'autonomous'
where user_id in ('69810000-0000-4000-8000-000000000002', '69810000-0000-4000-8000-000000000003');
insert into public.account_administrative_plan_assignments(id, owner_id, plan_key, billing_period, dossier_capacity_key, reason, created_by)
values ('69810000-0000-4000-8000-000000000004', '69810000-0000-4000-8000-000000000002', 'essential', 'monthly', 'included', 'Fixture', '69810000-0000-4000-8000-000000000001'),
       ('69810000-0000-4000-8000-000000000005', '69810000-0000-4000-8000-000000000003', 'essential', 'monthly', 'included', 'Fixture', '69810000-0000-4000-8000-000000000001');
insert into public.billing_stripe_contexts(id, stripe_account_id, mode)
values ('69810000-0000-4000-8000-000000000010', 'acct_adminPaidHistoryFixture', 'test');
insert into public.billing_customers(id, context_id, owner_id, stripe_customer_id)
values ('69810000-0000-4000-8000-000000000011', '69810000-0000-4000-8000-000000000010', '69810000-0000-4000-8000-000000000002', 'cus_adminPaidHistoryFixture');
insert into public.billing_price_mappings(id, context_id, stripe_price_id, plan_key, billing_cycle, currency, amount_cents, sale_enabled)
values ('69810000-0000-4000-8000-000000000012', '69810000-0000-4000-8000-000000000010', 'price_adminPaidHistoryFixture', 'essential', 'monthly', 'eur', 300, false);
insert into public.billing_checkout_attempts(id, context_id, billing_customer_id, price_mapping_id, intent, state, consent_version, consented_at, expires_at, stripe_checkout_session_id)
values ('69810000-0000-4000-8000-000000000013', '69810000-0000-4000-8000-000000000010', '69810000-0000-4000-8000-000000000011',
        '69810000-0000-4000-8000-000000000012', 'subscribe_now', 'awaiting_payment', 'fixture', now(), now() + interval '1 hour', 'cs_test_adminPaidHistoryFixture');
insert into public.billing_subscriptions(id, context_id, billing_customer_id, price_mapping_id, stripe_subscription_id, stripe_status, started_at)
values ('69810000-0000-4000-8000-000000000014', '69810000-0000-4000-8000-000000000010', '69810000-0000-4000-8000-000000000011',
        '69810000-0000-4000-8000-000000000012', 'sub_adminPaidHistoryFixture', 'active', now());
insert into public.billing_invoice_periods(id, context_id, billing_subscription_id, price_mapping_id, stripe_invoice_id, billing_reason,
  stripe_status, billed_from, billed_until, currency, amount_due_cents, stripe_reported_paid_at, payment_evidence, payment_verified_at)
values ('69810000-0000-4000-8000-000000000015', '69810000-0000-4000-8000-000000000010', '69810000-0000-4000-8000-000000000014',
        '69810000-0000-4000-8000-000000000012', 'in_adminPaidHistoryFixture', 'initial', 'paid', now(), now() + interval '1 month', 'eur', 300, now(), 'stripe_verified', now());
insert into billing_internal.accepted_invoice_periods(invoice_id, context_id, subscription_id, applied_at, billed_from, paid_until, plan_key, superseded_assignment_id, consent_attempt_id)
values ('69810000-0000-4000-8000-000000000015', '69810000-0000-4000-8000-000000000010', '69810000-0000-4000-8000-000000000014', now(),
        now(), now() + interval '1 month', 'essential', '69810000-0000-4000-8000-000000000004', '69810000-0000-4000-8000-000000000013');

select extensions.ok(not has_function_privilege('anon', 'public.list_administrative_user_paid_history_dependencies(uuid[])', 'execute'), 'anon ne possède pas EXECUTE');
select extensions.ok(not has_function_privilege('service_role', 'public.list_administrative_user_paid_history_dependencies(uuid[])', 'execute'), 'service_role ne possède pas EXECUTE');
select set_config('request.jwt.claim.sub', '69810000-0000-4000-8000-000000000003', true);
set local role authenticated;
select extensions.throws_ok($$ select * from public.list_administrative_user_paid_history_dependencies(array['69810000-0000-4000-8000-000000000002'::uuid]) $$,
  '42501', 'Accès administrateur requis.', 'refuse un compte authentifié non administrateur');
select set_config('request.jwt.claim.sub', '69810000-0000-4000-8000-000000000001', true);
select extensions.results_eq($$ select user_id from public.list_administrative_user_paid_history_dependencies(array[
  '69810000-0000-4000-8000-000000000002'::uuid, '69810000-0000-4000-8000-000000000002'::uuid, '69810000-0000-4000-8000-000000000003'::uuid]) $$,
  $$ values ('69810000-0000-4000-8000-000000000002'::uuid) $$, 'renvoie uniquement et une seule fois le compte bloqué');
select extensions.is_empty($$ select * from public.list_administrative_user_paid_history_dependencies(array['69810000-0000-4000-8000-000000000003'::uuid]) $$,
  'ne divulgue pas un compte qui ne figure pas dans la requête');
select extensions.throws_ok($$ select * from public.list_administrative_user_paid_history_dependencies(array_fill(gen_random_uuid(), array[26])) $$,
  '22023', 'Liste de comptes invalide.', 'refuse plus de 25 identifiants');
reset role;

select extensions.throws_ok($$ delete from public.account_administrative_plan_assignments where id = '69810000-0000-4000-8000-000000000004' $$,
  '23503', null, 'la clé étrangère empêche toujours la suppression de l’attribution référencée');
create temporary table period_before as select to_jsonb(p) - 'superseded_assignment_id' as snapshot from billing_internal.accepted_invoice_periods p
where invoice_id = '69810000-0000-4000-8000-000000000015';
update billing_internal.accepted_invoice_periods p set superseded_assignment_id = null
from public.account_administrative_plan_assignments a
where p.superseded_assignment_id = a.id and a.owner_id = '69810000-0000-4000-8000-000000000002'
  and p.invoice_id = '69810000-0000-4000-8000-000000000015';
select extensions.is((select to_jsonb(p) - 'superseded_assignment_id' from billing_internal.accepted_invoice_periods p
  where p.invoice_id = '69810000-0000-4000-8000-000000000015'), (select snapshot from period_before), 'le détachement préserve toutes les autres données de la période acceptée');
select extensions.ok(exists(select 1 from public.account_administrative_plan_assignments where id = '69810000-0000-4000-8000-000000000005'),
  'l’attribution du compte tiers est intacte');
select extensions.ok((select payment_evidence = 'stripe_verified' from public.billing_invoice_periods where id = '69810000-0000-4000-8000-000000000015'),
  'la facture reste vérifiée');
set local role authenticated;
select extensions.is_empty($$ select * from public.list_administrative_user_paid_history_dependencies(array['69810000-0000-4000-8000-000000000002'::uuid]) $$,
  'la dépendance disparaît du précontrôle après détachement');
reset role;
select set_config('request.jwt.claim.sub', '', true);
select extensions.lives_ok($$ delete from auth.users where id = '69810000-0000-4000-8000-000000000002' $$,
  'le volet SQL de la suppression Auth est débloqué après détachement');
select extensions.ok(not exists(select 1 from public.profiles where id = '69810000-0000-4000-8000-000000000002'),
  'le profil de la fixture est retiré');
select extensions.ok(exists(select 1 from billing_internal.accepted_invoice_periods p join public.billing_invoice_periods f on f.id = p.invoice_id
  where p.invoice_id = '69810000-0000-4000-8000-000000000015' and f.payment_evidence = 'stripe_verified'),
  'la période acceptée et la preuve de paiement survivent à la suppression Auth');
select * from extensions.finish();
rollback;
