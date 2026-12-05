begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();
-- This shared local validation stack contains earlier fictitious recipes.
-- Mask prior candidates only inside the rollback transaction.
update public.billing_purge_jobs set state='canceled',canceled_at=clock_timestamp(),review_lease=null,review_until=null
where state in ('eligible','reserved','attention_required');
update billing_internal.erasure_work set worker_token=coalesce(worker_token,gen_random_uuid()),
  worker_until=clock_timestamp()+interval '10 minutes';
create function pg_temp.fixture(name text) returns uuid language sql immutable as $$
  select md5('pat-erasure-dispatch:'||name)::uuid
$$;
insert into auth.users(id,email,raw_user_meta_data)
select pg_temp.fixture(name),name||'@dispatch.fixture.example','{}'::jsonb from unnest(array['admin','owner']) name;
insert into public.platform_administrators(user_id) values(pg_temp.fixture('admin'));
insert into public.billing_lifecycle_episodes(id,owner_id,kind,episode_key,starts_at)
values(pg_temp.fixture('episode'),pg_temp.fixture('owner'),'trial',pg_temp.fixture('episodeKey'),now()-interval '61 days');
insert into public.billing_purge_jobs(id,owner_id,episode_id,kind,request_key,eligible_at)
values(pg_temp.fixture('job'),pg_temp.fixture('owner'),pg_temp.fixture('episode'),'trial',pg_temp.fixture('request'),now()-interval '1 day');
select extensions.is(public.claim_lifecycle_erasure_dispatch(),null::jsonb,'global purge lock prevents a claim');
select extensions.ok(has_function_privilege('service_role','public.claim_lifecycle_erasure_dispatch()','execute')
  and not has_function_privilege('authenticated','public.claim_lifecycle_erasure_dispatch()','execute')
  and not has_function_privilege('anon','public.finish_lifecycle_erasure_dispatch(uuid,uuid,text)','execute'),
  'dispatch is reserved to the worker');
select set_config('request.jwt.claim.sub',pg_temp.fixture('owner')::text,true);
select extensions.throws_ok('select public.get_billing_operations_health()','42501','Accès administrateur requis.',
  'non administrator cannot read the health projection');
select set_config('request.jwt.claim.sub',pg_temp.fixture('admin')::text,true);

update public.billing_runtime_config set purges_enabled=true;
create temporary table first_dispatch as select public.claim_lifecycle_erasure_dispatch() as value;
select extensions.is((select value->>'job' from first_dispatch),pg_temp.fixture('job')::text,'one due job is claimed');
select extensions.is(public.claim_lifecycle_erasure_dispatch(),null::jsonb,'a second call cannot claim the same job');
select extensions.ok(not public.finish_lifecycle_erasure_dispatch(pg_temp.fixture('job'),gen_random_uuid(),'completed'),
  'a foreign token cannot acknowledge work');
select extensions.ok(not public.finish_lifecycle_erasure_dispatch(pg_temp.fixture('job'),(select (value->>'token')::uuid from first_dispatch),'running'),
  'a worker cannot acknowledge a result as running');
update billing_internal.erasure_dispatch set next_attempt_at=clock_timestamp()-interval '1 second' where job_id=pg_temp.fixture('job');
update public.billing_purge_jobs set state='reserved',reserved_at=clock_timestamp(),review_lease=gen_random_uuid(),
  review_until=clock_timestamp()+interval '1 minute' where id=pg_temp.fixture('job');
select extensions.is(public.claim_lifecycle_erasure_dispatch(),null::jsonb,'an active review lease still blocks an expired dispatch');
update public.billing_purge_jobs set review_until=clock_timestamp()-interval '1 second' where id=pg_temp.fixture('job');
select extensions.is(public.get_billing_operations_health()->'erasures','[{"reason":"interrupted","count":1}]'::jsonb,
  'an expired dispatch in progress is visible to administration');
create temporary table second_dispatch as select public.claim_lifecycle_erasure_dispatch() as value;
select extensions.ok((select a.value->>'token' is distinct from b.value->>'token'
  from first_dispatch a cross join second_dispatch b where b.value is not null),'a stalled job is reserved under a fresh token');
select extensions.ok(not public.finish_lifecycle_erasure_dispatch(pg_temp.fixture('job'),(select (value->>'token')::uuid from first_dispatch),'completed'),
  'the expired claim cannot overwrite the replacement claim');
select extensions.ok(public.finish_lifecycle_erasure_dispatch(pg_temp.fixture('job'),(select (value->>'token')::uuid from second_dispatch),'stripe_unavailable'),
  'deferral records a safe reason and releases the dispatch');
select extensions.is(public.claim_lifecycle_erasure_dispatch(),null::jsonb,'a deferral has a retry delay');
select extensions.is(public.get_billing_operations_health()->'erasures','[{"reason":"stripe_unavailable","count":1}]'::jsonb,
  'a blocked erasure is displayed with its cause');

create temporary table health_baseline as select public.get_billing_operations_health() as value;
insert into public.billing_stripe_contexts(id,stripe_account_id,mode) values(pg_temp.fixture('stripe'),'acct_DispatchFixture','test');
insert into public.billing_stripe_events(context_id,stripe_event_id,event_type,state,stripe_created_at,processed_at,error_code)
values(pg_temp.fixture('stripe'),'evt_DispatchDead','charge.dispute.created','dead_letter',now(),null,'INVOICE_UNLINKED'),
  (pg_temp.fixture('stripe'),'evt_DispatchLate','invoice.paid','ignored',now(),now(),'ERASURE_LATE_PAYMENT_REVIEW');
insert into public.billing_notification_jobs(episode_id,notification_code,due_at,state,attempts)
values(pg_temp.fixture('episode'),'trial_23',now(),'dead_letter',6);
select extensions.is((select jsonb_agg(jsonb_build_object('reason', current.reason, 'delta', current.count-coalesce(previous.count,0)) order by current.reason)
  from jsonb_to_recordset(public.get_billing_operations_health()->'stripe') as current(mode text,reason text,count int)
  left join jsonb_to_recordset((select value->'stripe' from health_baseline)) as previous(mode text,reason text,count int)
  using (mode,reason) where current.mode='test' and current.reason in ('ERASURE_LATE_PAYMENT_REVIEW','INVOICE_UNLINKED')),
  '[{"reason":"ERASURE_LATE_PAYMENT_REVIEW","delta":1},{"reason":"INVOICE_UNLINKED","delta":1}]'::jsonb,
  'terminal Stripe events and payments after sealing are separately visible');
select extensions.is((select current.count-coalesce(previous.count,0)
  from jsonb_to_recordset(public.get_billing_operations_health()->'notifications') as current(reason text,count int)
  left join jsonb_to_recordset((select value->'notifications' from health_baseline)) as previous(reason text,count int)
  using (reason) where current.reason='trial_23'),1,
  'terminal notifications are visible without a recipient');
select extensions.ok(exists(select 1 from public.billing_stripe_events where stripe_event_id='evt_DispatchDead' and state='dead_letter')
  and exists(select 1 from auth.users where id=pg_temp.fixture('owner')),'projection and dispatch have no destructive side effects');

update public.billing_purge_jobs set state='irreversible',irreversible_at=clock_timestamp(),review_lease=null,review_until=null
where id=pg_temp.fixture('job');
insert into billing_internal.erasure_work(job_id,dossiers,confirmation_expires_at,worker_token,worker_until)
values(pg_temp.fixture('job'),array[]::uuid[],now()+interval '1 hour',gen_random_uuid(),now()+interval '1 minute');
update billing_internal.erasure_dispatch set next_attempt_at=clock_timestamp()-interval '1 second' where job_id=pg_temp.fixture('job');
select extensions.is(public.claim_lifecycle_erasure_dispatch(),null::jsonb,'an active destructive worker lease still blocks dispatch');
update billing_internal.erasure_work set worker_until=clock_timestamp()-interval '1 second' where job_id=pg_temp.fixture('job');
select extensions.is(public.claim_lifecycle_erasure_dispatch()->>'job',pg_temp.fixture('job')::text,
  'an interrupted sealed job can be resumed');
select * from extensions.finish();
rollback;
