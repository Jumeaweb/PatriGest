begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();
create function pg_temp.fixture_id(name text) returns uuid language sql immutable as $$
  select md5('pat-erasure-review:'||name)::uuid
$$;
insert into auth.users(id,email,raw_user_meta_data)
select pg_temp.fixture_id(name),name||'@erasure.fixture.example','{}'::jsonb from unnest(array['subscriber','other']) name;
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id in (pg_temp.fixture_id('subscriber'),pg_temp.fixture_id('other'));
insert into public.protected_persons(id,owner_id,first_name,last_name)
values (pg_temp.fixture_id('first'),pg_temp.fixture_id('subscriber'),'Fixture','Un'),
       (pg_temp.fixture_id('second'),pg_temp.fixture_id('subscriber'),'Fixture','Deux'),
       (pg_temp.fixture_id('foreign'),pg_temp.fixture_id('other'),'Fixture','Autre');
insert into storage.objects(bucket_id,name,owner_id)
select 'bank-statements','protected-persons/'||pg_temp.fixture_id(name)||'/fixture.pdf',
  pg_temp.fixture_id('subscriber')::text
from unnest(array['first','second','foreign']) name;
insert into public.account_trials(user_id,terms_version,terms_accepted_at,started_at,ends_at,deletion_eligible_at)
values (pg_temp.fixture_id('subscriber'),'fixture',now()-interval '61 days',now()-interval '61 days',now()-interval '31 days',now()-interval '1 day');
insert into public.billing_lifecycle_episodes(id,owner_id,kind,episode_key,starts_at)
values(pg_temp.fixture_id('episode'),pg_temp.fixture_id('subscriber'),'trial',pg_temp.fixture_id('episodeKey'),now()-interval '61 days');
insert into public.billing_purge_jobs(id,owner_id,episode_id,kind,request_key,eligible_at)
values(pg_temp.fixture_id('job'),pg_temp.fixture_id('subscriber'),pg_temp.fixture_id('episode'),'trial',pg_temp.fixture_id('request'),now()-interval '1 day');
select extensions.is(public.reserve_lifecycle_erasure_review(pg_temp.fixture_id('job')),null::jsonb,
  'review reservation stays unavailable with purge enforcement off');
update public.billing_runtime_config set purges_enabled=true;
update public.account_trial_runtime_config set enforcement_enabled=true;
create temporary table erasure_result as select public.reserve_lifecycle_erasure_review(pg_temp.fixture_id('job')) doc;
select extensions.is((select (doc->>'dossiers')::integer from erasure_result),2,'the inventory includes exactly the two owned dossiers');
select extensions.is((select (doc->>'objects')::integer from erasure_result),2,
  'the object uploaded by the target to a different owner dossier is excluded');
select extensions.ok((select count(*)=2 and bool_and(path<>'protected-persons/'||pg_temp.fixture_id('foreign')||'/fixture.pdf')
  from public.list_lifecycle_erasure_storage(pg_temp.fixture_id('job'),(select (doc->>'lease')::uuid from erasure_result))),
  'the leased inventory returns the exact objects and isolates the other owner');
select extensions.is((select count(*) from public.list_lifecycle_erasure_storage(pg_temp.fixture_id('job'),gen_random_uuid())),
  0::bigint,'the object manifest is unavailable with a foreign lease');
select extensions.is(public.reserve_lifecycle_erasure_review(pg_temp.fixture_id('job')),null::jsonb,
  'another worker cannot reserve the reviewed job during its lease');
select extensions.ok(not public.finish_lifecycle_erasure_review(pg_temp.fixture_id('job'),gen_random_uuid()),
  'the wrong lease cannot complete review');
update public.billing_purge_jobs set review_until=clock_timestamp()-interval '1 second' where id=pg_temp.fixture_id('job');
create temporary table erasure_retry as select public.reserve_lifecycle_erasure_review(pg_temp.fixture_id('job')) doc;
select extensions.ok((select (r.doc->>'lease') is distinct from (f.doc->>'lease')
  and (r.doc->>'objects')=(f.doc->>'objects') from erasure_retry r cross join erasure_result f),
  'a review interrupted before completion can recover under a fresh lease');
select extensions.ok(not public.finish_lifecycle_erasure_review(pg_temp.fixture_id('job'),(select (doc->>'lease')::uuid from erasure_result)),
  'a superseded lease cannot record completion');
select extensions.ok(public.finish_lifecycle_erasure_review(pg_temp.fixture_id('job'),(select (doc->>'lease')::uuid from erasure_retry)),
  'the reviewed inventory remains reversible and requires action');
select extensions.ok((select state='attention_required' and irreversible_at is null and review_lease is null
  from public.billing_purge_jobs where id=pg_temp.fixture_id('job')),
  'finishing preflight cannot cross the erasure barrier');
select extensions.ok(exists(select 1 from storage.objects where name='protected-persons/'||pg_temp.fixture_id('foreign')||'/fixture.pdf')
  and exists(select 1 from auth.users where id=pg_temp.fixture_id('subscriber')),
  'preflight leaves both Auth and foreign Storage untouched');
insert into public.account_administrative_plan_assignments(owner_id,plan_key,billing_period,dossier_capacity_key,reason,created_by)
values(pg_temp.fixture_id('subscriber'),'essential','monthly','included','reprise de recette',pg_temp.fixture_id('other'));
select extensions.is(public.reserve_lifecycle_erasure_review(pg_temp.fixture_id('job')),null::jsonb,
  'an administrative recovery after review prevents any new reservation');
select extensions.ok(not has_function_privilege('authenticated','public.reserve_lifecycle_erasure_review(uuid)','execute'),
  'an authenticated user cannot access the review inventory');
select * from extensions.finish();
rollback;
