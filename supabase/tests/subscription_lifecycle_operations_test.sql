begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
values ('f0670000-0000-4000-8000-000000000001','authenticated','authenticated','lifecycle-owner@fixture.example',now(),'{}','{}'),
       ('f0670000-0000-4000-8000-000000000002','authenticated','authenticated','lifecycle-other@fixture.example',now(),'{}','{}');
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id::text like 'f0670000-%';
insert into public.account_trials(user_id,terms_version,terms_accepted_at,started_at,ends_at,deletion_eligible_at)
values ('f0670000-0000-4000-8000-000000000001','fixture','2027-01-01 10:00+00','2027-01-01 10:00+00','2027-01-31 10:00+00','2027-03-02 10:00+00');

select extensions.is(public.claim_subscription_lifecycle_notifications(),'[]'::jsonb,
  'flags disabled: scheduler is a no-op');
select extensions.ok(not has_function_privilege('authenticated','public.claim_subscription_lifecycle_notifications()','execute')
  and not has_function_privilege('anon','public.finish_subscription_lifecycle_notification(uuid,uuid,boolean)','execute')
  and has_function_privilege('service_role','public.claim_subscription_lifecycle_notifications()','execute'),
  'only the service can lease and finish the jobs');
select extensions.ok(has_function_privilege('authenticated','public.get_current_subscription_lifecycle()','execute')
  and not has_function_privilege('anon','public.get_current_subscription_lifecycle()','execute'),
  'status projection is authenticated and bound to auth.uid()');

update public.billing_runtime_config set notifications_enabled=true,purges_enabled=true;
update public.account_trial_runtime_config set enforcement_enabled=true;
create temporary view fixture_lifecycle_jobs as
select j.* from public.billing_notification_jobs j join public.billing_lifecycle_episodes e on e.id=j.episode_id
where e.owner_id='f0670000-0000-4000-8000-000000000001';

select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-01-01 10:00+00');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-01-01 11:00+00');
select extensions.is((select count(*)::int from fixture_lifecycle_jobs where notification_code='trial_started'),1,'J0 is idempotent');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-01-24 10:00+00');
select extensions.is((select state from fixture_lifecycle_jobs where notification_code='trial_started'),'canceled','expired reminders are dropped');
select extensions.is((select state from fixture_lifecycle_jobs where notification_code='trial_23'),'pending','J23 is queued');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-01-28 10:00+00');
select extensions.is((select state from fixture_lifecycle_jobs where notification_code='trial_27'),'pending','J27 is queued');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-01-31 10:00+00');
select extensions.is((select state from fixture_lifecycle_jobs where notification_code='trial_suspended'),'pending','J30 is suspended without first payment');
select extensions.is((select lifecycle_state from public.billing_resolve_entitlements_at('f0670000-0000-4000-8000-000000000001','2027-01-31 10:00+00')),
  'trial_suspended','the trial has no renewal grace period');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-02-23 10:00+00');
select extensions.is((select state from fixture_lifecycle_jobs where notification_code='trial_53'),'pending','J53 is queued');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-03-01 10:00+00');
select extensions.is((select state from fixture_lifecycle_jobs where notification_code='trial_59'),'pending','J59 is queued');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-03-02 10:00+00');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-03-02 12:00+00');
select extensions.is((select count(*)::int from public.billing_purge_jobs where owner_id='f0670000-0000-4000-8000-000000000001'
  and state='eligible' and irreversible_at is null),1,'J60 creates a single reversible candidate');
select extensions.ok(exists(select 1 from auth.users where id='f0670000-0000-4000-8000-000000000001'),
  'evaluation leaves Auth intact');

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
values ('f0670000-0000-4000-8000-000000000003','authenticated','authenticated','lifecycle-mail@fixture.example',now(),'{}','{}');
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id='f0670000-0000-4000-8000-000000000003';
insert into public.account_trials(user_id,terms_version,terms_accepted_at,started_at,ends_at,deletion_eligible_at)
values ('f0670000-0000-4000-8000-000000000003','fixture',now(),now(),now()+interval '30 days',now()+interval '60 days');
update billing_internal.lifecycle_scan_position set after_owner='f0670000-0000-4000-8000-000000000002';
create temporary table first_claim as select j.* from jsonb_to_recordset(public.claim_subscription_lifecycle_notifications())
  as j(id uuid,lease uuid,key uuid,email text,code text) where j.email='lifecycle-mail@fixture.example';
select extensions.is((select code from first_claim),'trial_started','a confirmed fixture can receive a leased reminder');
select extensions.is((select count(*)::int from jsonb_to_recordset(public.claim_subscription_lifecycle_notifications()) as j(id uuid)
  where j.id=(select id from first_claim)),0,'a concurrent tick cannot lease the same active job');
select extensions.ok(not public.finish_subscription_lifecycle_notification((select id from first_claim),gen_random_uuid(),true),
  'a stale lease cannot mark a notification as sent');
select extensions.ok(public.finish_subscription_lifecycle_notification((select id from first_claim),(select lease from first_claim),false),
  'a transport failure schedules a retry');
update public.billing_notification_jobs set due_at=clock_timestamp()-interval '1 second' where id=(select id from first_claim);
create temporary table retry_claim as select j.* from jsonb_to_recordset(public.claim_subscription_lifecycle_notifications())
  as j(id uuid,lease uuid,key uuid) where j.id=(select id from first_claim);
select extensions.is((select key from retry_claim),(select key from first_claim),'the provider idempotency key is reused');
select extensions.ok((select r.lease<>f.lease from retry_claim r join first_claim f using(id)),'retry has a new lease');
select extensions.ok(public.finish_subscription_lifecycle_notification((select id from retry_claim),(select lease from retry_claim),true),
  'only the current lease can complete delivery');
select extensions.ok((select state='sent' and attempts=2 from public.billing_notification_jobs where id=(select id from retry_claim))
  and not exists(select 1 from information_schema.columns where table_schema='public' and table_name='billing_notification_jobs'
    and column_name in ('delivery_address','email','email_hash')),
  'sent notification retains status without retaining the recipient address');

insert into public.account_administrative_plan_assignments(owner_id,plan_key,billing_period,dossier_capacity_key,reason,created_by,
  created_at,valid_from,valid_until)
values ('f0670000-0000-4000-8000-000000000001','essential','monthly','included','reprise de recette',
 'f0670000-0000-4000-8000-000000000002','2027-03-03 10:00+00','2027-03-03 10:00+00','2027-06-01 10:00+00');
update public.billing_runtime_config set commercial_access_enabled=true;
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-03-03 10:00+00');
select extensions.ok((select state='canceled' and irreversible_at is null from public.billing_purge_jobs
  where owner_id='f0670000-0000-4000-8000-000000000001'), 'administrative recovery cancels the reversible purge');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-05-02 10:00+00');
select extensions.ok(exists(select 1 from fixture_lifecycle_jobs where notification_code='administrative_30' and state='pending'),
  'finite assignment sends the 30 day notice');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-05-25 10:00+00');
select extensions.ok(exists(select 1 from fixture_lifecycle_jobs where notification_code='administrative_7' and state='pending'),
  'finite assignment sends the 7 day notice');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2027-06-01 10:00+00');
select extensions.ok(exists(select 1 from fixture_lifecycle_jobs where notification_code='administrative_suspended' and state='pending'),
  'finite assignment expiry is reported only when rights end');
select extensions.is((select retention_until from public.billing_resolve_entitlements_at(
  'f0670000-0000-4000-8000-000000000001','2027-06-01 10:00+00')),
  '2028-06-01 10:00+00'::timestamptz, 'new administrative rights give a new civil 12-month retention');
select extensions.ok(exists(select 1 from fixture_lifecycle_jobs where notification_code='retention_started'
  and deadline_at='2028-06-01 10:00+00'), 'initial retention notice provides the projected deadline');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2028-05-02 10:00+00');
select extensions.ok(exists(select 1 from fixture_lifecycle_jobs where notification_code='retention_30' and state='pending'),
  'retention reminder is queued 30 days before the deadline');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2028-05-25 10:00+00');
select extensions.ok(exists(select 1 from fixture_lifecycle_jobs where notification_code='retention_7' and state='pending'),
  'retention reminder is queued 7 days before the deadline');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000001','2028-05-31 10:00+00');
select extensions.ok(exists(select 1 from fixture_lifecycle_jobs where notification_code='retention_1' and state='pending'),
  'last retention reminder is queued 24 hours before the deadline');

insert into public.billing_stripe_contexts(id,stripe_account_id,mode)
values ('f0670000-0000-4000-8100-000000000001','acct_LifecycleFixture','live');
insert into public.billing_customers(id,context_id,owner_id,stripe_customer_id)
values ('f0670000-0000-4000-8200-000000000001','f0670000-0000-4000-8100-000000000001',
  'f0670000-0000-4000-8000-000000000002','cus_LifecycleFixture');
insert into public.billing_price_mappings(id,context_id,stripe_price_id,plan_key,billing_cycle,currency,amount_cents)
values ('f0670000-0000-4000-8300-000000000001','f0670000-0000-4000-8100-000000000001','price_LifecycleFixture','essential','monthly','eur',300);
insert into public.billing_subscriptions(id,context_id,billing_customer_id,price_mapping_id,stripe_subscription_id,stripe_status,started_at)
values ('f0670000-0000-4000-8400-000000000001','f0670000-0000-4000-8100-000000000001','f0670000-0000-4000-8200-000000000001',
 'f0670000-0000-4000-8300-000000000001','sub_LifecycleFixture','active','2027-03-26 10:00+00');
insert into public.billing_invoice_periods(id,context_id,billing_subscription_id,price_mapping_id,stripe_invoice_id,
  billing_reason,stripe_status,billed_from,billed_until,currency,amount_due_cents,stripe_reported_paid_at,
  payment_evidence,payment_verified_at,stripe_payment_intent_id)
values ('f0670000-0000-4000-8500-000000000001','f0670000-0000-4000-8100-000000000001','f0670000-0000-4000-8400-000000000001',
 'f0670000-0000-4000-8300-000000000001','in_LifecycleInitial','initial','paid','2027-03-26 10:00+00','2027-04-26 10:00+00',
 'eur',300,'2027-03-26 10:00+00','stripe_verified','2027-03-26 10:00+00','pi_LifecycleInitial'),
 ('f0670000-0000-4000-8500-000000000002','f0670000-0000-4000-8100-000000000001','f0670000-0000-4000-8400-000000000001',
 'f0670000-0000-4000-8300-000000000001','in_LifecycleLater','renewal','paid','2027-04-26 10:00+00','2027-05-26 10:00+00',
 'eur',300,'2027-05-11 10:00+00','stripe_verified','2027-05-11 10:00+00','pi_LifecycleLater');
select extensions.is(public.billing_accept_verified_invoice_at('f0670000-0000-4000-8500-000000000001','2027-03-26 10:00+00'),
  'applied','the initial period is accepted');
create temporary view fixture_renewal_jobs as
select j.* from public.billing_notification_jobs j join public.billing_lifecycle_episodes e on e.id=j.episode_id
where e.owner_id='f0670000-0000-4000-8000-000000000002';
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000002','2027-04-26 10:00+00');
select extensions.ok(exists(select 1 from fixture_renewal_jobs where notification_code='renewal_failed' and state='pending'),'renewal J0 queued');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000002','2027-05-03 10:00+00');
select extensions.ok(exists(select 1 from fixture_renewal_jobs where notification_code='renewal_7' and state='pending'),'renewal J7 queued');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000002','2027-05-09 10:00+00');
select extensions.ok(exists(select 1 from fixture_renewal_jobs where notification_code='renewal_13' and state='pending'),'renewal J13 queued');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000002','2027-05-10 10:00+00');
select extensions.is((select access_source from public.billing_resolve_entitlements_at(
  'f0670000-0000-4000-8000-000000000002','2027-05-10 09:59:59.999999+00')),'commercial','rights continue strictly before 336 hours');
select extensions.ok(exists(select 1 from fixture_renewal_jobs where notification_code='renewal_suspended' and state='pending'),'renewal J14 queued');
select extensions.is((select retention_started_at from public.billing_resolve_entitlements_at(
  'f0670000-0000-4000-8000-000000000002','2027-05-10 10:00+00')),
  '2027-05-10 10:00+00'::timestamptz,'retention starts exactly when renewal grace expires');
select extensions.is(public.billing_accept_verified_invoice_at('f0670000-0000-4000-8500-000000000002','2027-05-11 10:00+00'),
  'applied','late admissible renewal restores rights');
select billing_internal.sync_subscription_lifecycle('f0670000-0000-4000-8000-000000000002','2027-05-11 10:00+00');
select extensions.ok(exists(select 1 from fixture_renewal_jobs where notification_code='renewal_restored' and state='pending')
  and exists(select 1 from fixture_renewal_jobs where notification_code='renewal_suspended' and state='canceled'),
  'renewal closes obsolete notices and announces restored rights');

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
values ('f0670000-0000-4000-8000-000000000004','authenticated','authenticated','lifecycle-expired@fixture.example',now(),'{}','{}'),
       ('f0670000-0000-4000-8000-000000000005','authenticated','authenticated','lifecycle-collaborator@fixture.example',now(),
        '{}','{"patrigest_registration_intent":"collaborator"}');
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id='f0670000-0000-4000-8000-000000000004';
update public.application_user_authorizations set status='active',account_mode='collaborator',registration_intent='collaborator'
where user_id='f0670000-0000-4000-8000-000000000005';
update public.billing_runtime_config set commercial_access_enabled=false,shared_access_enforcement_enabled=false;
insert into public.protected_persons(id,owner_id,first_name,last_name)
values ('f0670000-0000-4000-8600-000000000001','f0670000-0000-4000-8000-000000000004','Fixture','Expirée'),
       ('f0670000-0000-4000-8600-000000000002','f0670000-0000-4000-8000-000000000003','Fixture','Active');
insert into public.protected_person_access(protected_person_id,user_id,role,invited_by)
values ('f0670000-0000-4000-8600-000000000001','f0670000-0000-4000-8000-000000000005','manager','f0670000-0000-4000-8000-000000000004'),
       ('f0670000-0000-4000-8600-000000000002','f0670000-0000-4000-8000-000000000005','read_only','f0670000-0000-4000-8000-000000000003');
insert into public.account_trials(user_id,terms_version,terms_accepted_at,started_at,ends_at,deletion_eligible_at)
values ('f0670000-0000-4000-8000-000000000004','fixture',now()-interval '31 days',now()-interval '31 days',
  now()-interval '1 day',now()+interval '29 days');
select set_config('request.jwt.claim.sub','f0670000-0000-4000-8000-000000000005',true);
set local role authenticated;
select extensions.ok(not public.can_read_protected_person('f0670000-0000-4000-8600-000000000001'),
  'expired owner denies the manager even with separate trial enforcement only');
select extensions.ok(public.can_read_protected_person('f0670000-0000-4000-8600-000000000002')
  and not public.can_manage_protected_person('f0670000-0000-4000-8600-000000000002'),
  'a different owner and read-only role remain unaffected');
select extensions.is(public.get_current_subscription_lifecycle(),'{"suspendedSharedDossiers":1}'::jsonb,
  'collaborator sees only an aggregate of their unavailable dossiers');
select extensions.is((select count(*) from public.protected_persons
  where id='f0670000-0000-4000-8600-000000000001'),0::bigint,'RLS hides the suspended dossier');
reset role;
select set_config('request.jwt.claim.sub','',true);
select extensions.is((select count(*) from public.protected_person_access
  where user_id='f0670000-0000-4000-8000-000000000005'),2::bigint,'suspension preserves both stored grants');
update public.account_trial_runtime_config set enforcement_enabled=false;
select set_config('request.jwt.claim.sub','f0670000-0000-4000-8000-000000000005',true);
select extensions.ok(public.can_manage_protected_person('f0670000-0000-4000-8600-000000000001'),
  'the rollback flag preserves the existing manager access');

select * from extensions.finish();
rollback;
