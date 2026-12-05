begin;
create extension if not exists pgtap with schema extensions;
select extensions.plan(21);

create function pg_temp.fixture(name text) returns uuid language sql immutable as $$
  select md5('pat-operation-anomaly-review:'||name)::uuid
$$;
insert into auth.users(id,email,raw_user_meta_data)
select pg_temp.fixture(name),name||'@operation-review.fixture.example','{}'::jsonb from unnest(array['admin','owner']) name;
insert into public.platform_administrators(user_id) values(pg_temp.fixture('admin'));
insert into public.billing_stripe_contexts(id,stripe_account_id,mode)
values(pg_temp.fixture('test'),'acct_OperationAnomalyReview','test'),
  (pg_temp.fixture('live'),'acct_OperationAnomalyReview','live');
insert into public.billing_stripe_events(context_id,stripe_event_id,event_type,state,stripe_created_at,error_code)
values(pg_temp.fixture('test'),'evt_OperationAnomalyReview','invoice.paid','dead_letter',now(),'INVOICE_UNLINKED'),
  (pg_temp.fixture('live'),'evt_OperationAnomalyReview','invoice.paid','dead_letter',now(),'INVOICE_UNLINKED');
insert into public.billing_lifecycle_episodes(id,owner_id,kind,episode_key,starts_at)
values(pg_temp.fixture('episode'),pg_temp.fixture('owner'),'trial',pg_temp.fixture('episodeKey'),now()-interval '61 days');
insert into public.billing_notification_jobs(id,episode_id,notification_code,due_at,state,attempts)
values(pg_temp.fixture('notification'),pg_temp.fixture('episode'),'trial_23',now(),'dead_letter',6);
insert into public.billing_purge_jobs(id,owner_id,episode_id,kind,request_key,eligible_at,state)
values(pg_temp.fixture('job'),pg_temp.fixture('owner'),pg_temp.fixture('episode'),'trial',pg_temp.fixture('request'),now()-interval '1 day','attention_required');

create temporary table anomaly_fixture as
select * from billing_internal.operation_anomalies where source_id in (
  pg_temp.fixture('test')::text || '/evt_OperationAnomalyReview',
  pg_temp.fixture('live')::text || '/evt_OperationAnomalyReview',
  pg_temp.fixture('notification')::text, pg_temp.fixture('job')::text
);
grant select on anomaly_fixture to authenticated;

select extensions.is((select count(*) from anomaly_fixture),4::bigint,'all four technical anomalies have distinct identities');
select extensions.ok(
  not has_function_privilege('anon','public.review_billing_operation_anomaly(text,text)','execute')
  and not has_function_privilege('service_role','public.review_billing_operation_anomaly(text,text)','execute')
  and has_function_privilege('authenticated','public.review_billing_operation_anomaly(text,text)','execute'),
  'only authenticated callers may reach review authorization');
select extensions.ok(
  (select relrowsecurity from pg_class where oid='billing_internal.operation_anomaly_reviews'::regclass)
  and not has_table_privilege('authenticated','billing_internal.operation_anomaly_reviews','SELECT,INSERT,UPDATE,DELETE')
  and not has_table_privilege('service_role','billing_internal.operation_anomaly_reviews','SELECT,INSERT,UPDATE,DELETE')
  and not has_table_privilege('authenticated','billing_internal.operation_anomalies','SELECT'),
  'review records and the internal view have no direct privileges');

set local role authenticated;
select set_config('request.jwt.claim.sub',pg_temp.fixture('owner')::text,true);
select extensions.throws_ok('select public.get_billing_operations_health()','42501','Accès administrateur requis.',
  'non administrator cannot read the projection');
select extensions.throws_ok(
  $$select public.review_billing_operation_anomaly((select id from anomaly_fixture where mode='test'),'Non autorisé')$$,
  '42501','Accès administrateur requis.','non administrator cannot review an anomaly');
select set_config('request.jwt.claim.sub',pg_temp.fixture('admin')::text,true);
select extensions.is((select count(*) from jsonb_array_elements(public.get_billing_operations_health()->'anomalies') a
  join anomaly_fixture f on f.id=a->>'id' where a->'review'='null'::jsonb),4::bigint,
  'all four anomalies initially await review, including INVOICE_UNLINKED');
select extensions.throws_ok(
  $$select public.review_billing_operation_anomaly((select id from anomaly_fixture where mode='test'),E' \n\t ')$$,
  '22023','Un commentaire de 1 à 500 caractères est requis.','whitespace alone is not a review comment');
select extensions.throws_ok(
  $$select public.review_billing_operation_anomaly((select id from anomaly_fixture where mode='test'),repeat('x',501))$$,
  '22023','Un commentaire de 1 à 500 caractères est requis.','oversized comment is refused');
select extensions.ok(not public.review_billing_operation_anomaly(repeat('0',64),'Inconnue'),'unknown anomaly cannot be reviewed');
select extensions.ok(public.review_billing_operation_anomaly(
  (select id from anomaly_fixture where mode='test'),' Première vérification '),'administrator can review the Test anomaly');
select extensions.ok(public.review_billing_operation_anomaly(
  (select id from anomaly_fixture where mode='test'),'Autre commentaire'),'repeated submission is idempotent');
select extensions.ok(public.review_billing_operation_anomaly(
  (select id from anomaly_fixture where kind='erasure'),'Toujours bloqué'),'administrator can review the blocked erasure');
select extensions.is((select count(*) from jsonb_array_elements(public.get_billing_operations_health()->'anomalies') a
  join anomaly_fixture f on f.id=a->>'id' where a->'review'='null'::jsonb),2::bigint,'two distinct anomalies still await review');
select extensions.is((select count(*) from jsonb_array_elements(public.get_billing_operations_health()->'anomalies') a
  join anomaly_fixture f on f.id=a->>'id' where a->'review'<>'null'::jsonb),2::bigint,'reviewed anomalies stay in the technical projection');
select extensions.is((select a->'review' from jsonb_array_elements(public.get_billing_operations_health()->'anomalies') a
  join anomaly_fixture f on f.id=a->>'id' where f.mode='live'),'null'::jsonb,'production review is independent from Test');
reset role;

select extensions.is((select comment from billing_internal.operation_anomaly_reviews
  where anomaly_id=(select id from anomaly_fixture where mode='test')),
  'Première vérification','original trimmed comment is immutable');
select extensions.ok(exists(select 1 from billing_internal.operation_anomaly_reviews r
  join anomaly_fixture f on f.id=r.anomaly_id where f.mode='test' and r.mode='test' and r.reason='INVOICE_UNLINKED'
    and r.reviewed_by=pg_temp.fixture('admin') and r.reviewed_at>=transaction_timestamp()),'trace contains actor, timestamp, reason and environment');
select extensions.is((select state from public.billing_purge_jobs where id=pg_temp.fixture('job')),'attention_required',
  'review does not unblock an erasure');
select extensions.ok(exists(select 1 from public.billing_stripe_events where context_id=pg_temp.fixture('test')
  and stripe_event_id='evt_OperationAnomalyReview' and state='dead_letter' and attempts=0),'review does not replay a Stripe event');
select extensions.is((select count(*) from billing_internal.operation_anomaly_reviews
  where anomaly_id in (select id from anomaly_fixture)),2::bigint,'one immutable review per anomaly');

update public.billing_stripe_events set attempts=1 where context_id=pg_temp.fixture('test') and stripe_event_id='evt_OperationAnomalyReview';
select extensions.ok(exists(select 1 from billing_internal.operation_anomalies a
  join anomaly_fixture f on a.source_id=f.source_id
  left join billing_internal.operation_anomaly_reviews r on r.anomaly_id=a.id
  where f.mode='test' and a.id<>f.id and r.anomaly_id is null),'a new technical failure occurrence raises a new review alert');

select * from extensions.finish();
rollback;
