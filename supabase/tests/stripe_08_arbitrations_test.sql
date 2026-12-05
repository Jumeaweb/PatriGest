begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();
create function pg_temp.f(n text) returns uuid language sql immutable as $$select md5('stripe-decisions:'||n)::uuid$$;
create function pg_temp.signup(n text,intent text,accepted boolean) returns void language sql as $$
  insert into auth.users(id,email,raw_user_meta_data)
  select pg_temp.f(n),n||'@decisions.fixture.example',jsonb_build_object(
    'patrigest_registration_intent',intent,'patrigest_trial_terms_accepted',accepted,
    'patrigest_trial_terms_version',current_terms_version) from public.account_trial_runtime_config
$$;
select pg_temp.signup('manual','autonomous',true);
update auth.users set email_confirmed_at=clock_timestamp() where id=pg_temp.f('manual');
select extensions.is((select status from public.application_user_authorizations where user_id=pg_temp.f('manual')),
  'pending','the automatic launch switch defaults to off');
update public.account_trial_runtime_config set automatic_activation_from=clock_timestamp();
select pg_temp.signup('auto','autonomous',true);
select pg_temp.signup('no-consent','autonomous',false);
select pg_temp.signup('collaborator','collaborator',true);
update auth.users set email_confirmed_at=clock_timestamp() where id in (pg_temp.f('auto'),pg_temp.f('no-consent'),pg_temp.f('collaborator'));
select extensions.is((select status from public.application_user_authorizations where user_id=pg_temp.f('auto')),
  'active','confirming a consenting autonomous account activates it');
select extensions.ok((select started_at is not null and ends_at=started_at+interval '30 days'
  and deletion_eligible_at=started_at+interval '60 days' from public.account_trials where user_id=pg_temp.f('auto')),
  'one free trial is started with its original J30 and J60');
update auth.users set email_confirmed_at=clock_timestamp() where id=pg_temp.f('auto');
select extensions.is((select count(*) from public.account_trial_events where user_id=pg_temp.f('auto') and event_type='trial_started'),
  1::bigint,'confirmation replay cannot restart the trial');
select extensions.is((select count(*) from public.account_trials where user_id in (pg_temp.f('manual'),pg_temp.f('no-consent'),pg_temp.f('collaborator'))),
  0::bigint,'old confirmations, lack of consent and collaborator registration create no automatic trial');
select extensions.is((select status from public.application_user_authorizations where user_id=pg_temp.f('collaborator')),
  'pending','collaborator activation still requires the invitation');

select pg_temp.signup('archive-admin','autonomous',false);
insert into public.platform_administrators(user_id) values(pg_temp.f('archive-admin'));
select set_config('request.jwt.claim.sub',pg_temp.f('archive-admin')::text,true);
select extensions.throws_ok('select public.list_jumeaweb_accounting_documents()','42501',
  'Habilitation d’archivage comptable requise.','administrator needs a separate archive permission');
insert into billing_internal.accounting_archivists(user_id) values(pg_temp.f('archive-admin'));
create temporary table archive_fixture as select public.archive_jumeaweb_accounting_document('invoice','FIXTURE-2025-01',
  '2025-01-01','2025-12-31',convert_to('%PDF- fixture','UTF8')) as document;
select extensions.is(public.archive_jumeaweb_accounting_document('invoice','FIXTURE-2025-01',
  '2025-01-01','2025-12-31',convert_to('%PDF- fixture','UTF8')),(select document from archive_fixture),'archive ingestion is idempotent');
select extensions.is(public.read_jumeaweb_accounting_document((select document from archive_fixture)),
  convert_to('%PDF- fixture','UTF8'),'original bytes are available independently of Stripe');
select extensions.ok(not public.expire_jumeaweb_accounting_document((select document from archive_fixture)),
  'a retained piece cannot be expired early');
create temporary table old_archive as select public.archive_jumeaweb_accounting_document('credit_note','OLD-FIXTURE',
  '2013-01-01','2013-12-31',convert_to('%PDF- previous','UTF8')) as document;
select extensions.ok(public.set_jumeaweb_accounting_hold((select document from old_archive),true),'an authorized hold can be set');
select extensions.ok(not public.expire_jumeaweb_accounting_document((select document from old_archive)),'hold overrides expiry');
select public.set_jumeaweb_accounting_hold((select document from old_archive),false);
select extensions.ok(public.expire_jumeaweb_accounting_document((select document from old_archive)),
  'only an expired and released piece can be removed');
select extensions.ok(not has_table_privilege('authenticated','billing_internal.accounting_documents','SELECT'),
  'clients have no direct access to original documents');

insert into public.billing_lifecycle_episodes(id,owner_id,kind,episode_key,starts_at)
values(pg_temp.f('episode'),pg_temp.f('manual'),'trial',pg_temp.f('episode-key'),now()-interval '61 days');
insert into public.billing_purge_jobs(id,owner_id,episode_id,kind,request_key,state,eligible_at,reserved_at,irreversible_at)
values(pg_temp.f('erasure'),pg_temp.f('manual'),pg_temp.f('episode'),'trial',pg_temp.f('request'),
  'irreversible',now()-interval '2 days',now()-interval '2 days',now()-interval '2 days');
insert into billing_internal.erasure_work(job_id,dossiers,confirmation_ciphertext,confirmation_expires_at)
values(pg_temp.f('erasure'),array[]::uuid[],'fixture-ciphertext',now()-interval '1 day');
select public.clear_expired_lifecycle_confirmation();
select extensions.is((select confirmation_ciphertext from billing_internal.erasure_work where job_id=pg_temp.f('erasure')),
  'fixture-ciphertext','cleanup does not start the delivery clock before effective deletion');
update public.billing_purge_jobs set state='completed',completed_at=now() where id=pg_temp.f('erasure');
select extensions.is((select confirmation_expires_at from billing_internal.erasure_work where job_id=pg_temp.f('erasure')),
  now()+interval '72 hours','the email expires 72 hours after completion');
update billing_internal.erasure_work set confirmation_expires_at=now()-interval '1 second' where job_id=pg_temp.f('erasure');
select public.clear_expired_lifecycle_confirmation();
select extensions.ok((select confirmation_ciphertext is null and confirmation_failed_at is not null
  from billing_internal.erasure_work where job_id=pg_temp.f('erasure')),
  'expired delivery removes ciphertext and retains only a technical failure');
select * from extensions.finish();
rollback;
