begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
select ('69820000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,
  'authenticated','authenticated','erasure-'||n||'@example.test',now(),'{}','{}'
from generate_series(1,3) n;
insert into public.platform_administrators(user_id) values ('69820000-0000-4000-8000-000000000001');
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id='69820000-0000-4000-8000-000000000002';
update public.application_user_authorizations set status='active',registration_intent='collaborator',account_mode='collaborator'
where user_id='69820000-0000-4000-8000-000000000003';
insert into public.account_subscriptions(owner_id,status,started_at)
values ('69820000-0000-4000-8000-000000000002','development',now());

insert into public.protected_persons(id,owner_id,first_name,last_name) values
('69820000-0000-4000-8100-000000000001','69820000-0000-4000-8000-000000000002','Synthetic','Target'),
('69820000-0000-4000-8100-000000000002','69820000-0000-4000-8000-000000000002','Synthetic','Other');
insert into public.protected_person_access(protected_person_id,user_id,role,invited_by) values
('69820000-0000-4000-8100-000000000001','69820000-0000-4000-8000-000000000003','manager','69820000-0000-4000-8000-000000000002');
insert into public.financial_accounts(id,protected_person_id,account_type,institution_name,account_name,initial_balance,initial_balance_date)
values('69820000-0000-4000-8200-000000000001','69820000-0000-4000-8100-000000000001','checking','Banque test','Compte test',0,'2026-01-01');
insert into public.transactions(id,financial_account_id,transaction_date,transaction_type,label,amount)
values('69820000-0000-4000-8300-000000000001','69820000-0000-4000-8200-000000000001','2026-01-02','expense','Essai',10);
insert into public.bank_statements(id,financial_account_id,statement_end_date,statement_balance,storage_path,original_file_name,mime_type,file_size,created_by)
values('69820000-0000-4000-8300-000000000002','69820000-0000-4000-8200-000000000001','2026-01-31',-10,
 'protected-persons/69820000-0000-4000-8100-000000000001/accounts/69820000-0000-4000-8200-000000000001/statements/69820000-0000-4000-8300-000000000002/statement','fixture-bank.pdf','application/pdf',40,'69820000-0000-4000-8000-000000000002');
insert into public.bank_statement_file_retirements(storage_object_id,storage_object_version,statement_id,storage_path,reason,removed_at)
values('69820000-0000-4000-8300-000000000003','old-version','69820000-0000-4000-8300-000000000002',
 'protected-persons/69820000-0000-4000-8100-000000000001/previous.pdf','replaced',now());
insert into public.management_reports(id,protected_person_id,report_year,period_start,period_end,status,created_by)
values('69820000-0000-4000-8300-000000000004','69820000-0000-4000-8100-000000000001',2026,'2026-01-01','2026-12-31','ready',
 '69820000-0000-4000-8000-000000000002');
insert into public.document_operations(id,protected_person_id,initiated_by,initiator_subject_id,workflow,business_entity_type,
  business_entity_id,client_request_id,state,target_signature,closed_at)
values('69820000-0000-4000-8400-000000000001','69820000-0000-4000-8100-000000000001',
  '69820000-0000-4000-8000-000000000003','69820000-0000-4000-8000-000000000003',
  'transaction_proof_replace','transaction','69820000-0000-4000-8300-000000000001',gen_random_uuid(),'completed','["private@example.test"]',now());
insert into public.document_operation_targets(id,operation_id,ordinal,bucket_id,object_path,target_role,forward_action,expected_exists)
values('69820000-0000-4000-8500-000000000001','69820000-0000-4000-8400-000000000001',1,'transaction-proofs',
 'protected-persons/69820000-0000-4000-8100-000000000001/fixture.pdf','primary','insert',false);
insert into public.document_operation_events(id,operation_id,sequence_number,target_id,event_type,outcome,actor_id,actor_kind,
  observed_object_id,observed_sha256,observed_size)
values('69820000-0000-4000-8600-000000000001','69820000-0000-4000-8400-000000000001',1,
  '69820000-0000-4000-8500-000000000001','object_observed','success','69820000-0000-4000-8000-000000000003',
  'user',gen_random_uuid(),repeat('a',64),1024);

-- Catalog-only fixture. Physical Storage API behavior is tested separately.
insert into storage.objects(bucket_id,name,version)
values ('transaction-proofs','protected-persons/69820000-0000-4000-8100-000000000001/fixture.pdf','fixture-version'),
 ('bank-statements','protected-persons/69820000-0000-4000-8100-000000000001/accounts/69820000-0000-4000-8200-000000000001/statements/69820000-0000-4000-8300-000000000002/statement','fixture-bank-version');

create table public.dossier_erasure_test_external(person_id uuid references public.protected_persons(id));
insert into public.dossier_erasure_test_external values ('69820000-0000-4000-8100-000000000001');
create temporary table erasure_auth(payload jsonb);
grant all on erasure_auth to authenticated, service_role;
create temporary table erasure_token(payload jsonb);
grant all on erasure_token to service_role;
select extensions.ok(not has_function_privilege('anon','public.authorize_dossier_erasure(uuid,text)','execute')
  and not has_function_privilege('service_role','public.seal_dossier_erasure(uuid,text)','execute')
  and not has_function_privilege('authenticated','public.claim_dossier_erasure_storage(uuid)','execute'),
  'les droits de décision et d’exécution Storage sont séparés');

set local role authenticated;
select set_config('request.jwt.claim.sub','69820000-0000-4000-8000-000000000003',true);
select extensions.throws_ok($$ select public.authorize_dossier_erasure('69820000-0000-4000-8100-000000000001','Fin de la recette isolée') $$,
  '42501','Accès administrateur requis.','un collaborateur gestionnaire ne peut pas autoriser');
select set_config('request.jwt.claim.sub','69820000-0000-4000-8000-000000000001',true);
select extensions.throws_ok($$ select public.authorize_dossier_erasure('69820000-0000-4000-8100-000000000001','Fin de la recette isolée') $$,
  '23503','Dépendance hors périmètre de purge.','une dépendance externe arrête l’autorisation');
reset role;
drop table public.dossier_erasure_test_external;
update public.bank_statement_file_retirements set removed_at=null where storage_object_id='69820000-0000-4000-8300-000000000003';
set local role authenticated;
select extensions.throws_ok($$ select public.authorize_dossier_erasure('69820000-0000-4000-8100-000000000001','Fin de la recette isolée') $$,
  'P0001','Une fiche de retrait doit être clôturée avant l’effacement.','un retrait ancien non confirmé empêche le scellement');
reset role;
update public.bank_statement_file_retirements set removed_at=now() where storage_object_id='69820000-0000-4000-8300-000000000003';
set local role authenticated;
insert into erasure_auth select public.authorize_dossier_erasure('69820000-0000-4000-8100-000000000001','Fin de la recette isolée');
select extensions.is((select payload->>'objects' from erasure_auth),'2','l’inventaire contient les deux objets référencés');
select extensions.throws_ok($$ select public.seal_dossier_erasure((payload->>'job')::uuid,'not-approved') from erasure_auth $$,
  '42501','Autorisation d’effacement incompatible.','un autre inventaire est refusé');
reset role;

update public.protected_persons set first_name='Modified' where id='69820000-0000-4000-8100-000000000001';
set local role authenticated;
select extensions.throws_ok($$ select public.seal_dossier_erasure((payload->>'job')::uuid,payload->>'digest') from erasure_auth $$,
  'P0001','Inventaire modifié depuis l’autorisation.','une modification après autorisation force une nouvelle revue');
update erasure_auth set payload=public.authorize_dossier_erasure('69820000-0000-4000-8100-000000000001','Fin de la recette isolée');
select extensions.ok((select public.seal_dossier_erasure((payload->>'job')::uuid,payload->>'digest') from erasure_auth),
  'le scellement est indépendant de la purge globale');
reset role;
select extensions.is((select count(*) from public.protected_persons where id in
 ('69820000-0000-4000-8100-000000000001','69820000-0000-4000-8100-000000000002')),1::bigint,'seul le dossier autorisé disparaît');
select extensions.ok(not exists(select from public.transactions where id='69820000-0000-4000-8300-000000000001')
  and not exists(select from public.protected_person_access where protected_person_id='69820000-0000-4000-8100-000000000001'),
  'les opérations et partages du dossier sont effacés');
select extensions.ok(not exists(select from public.bank_statements where id='69820000-0000-4000-8300-000000000002')
  and not exists(select from public.management_reports where id='69820000-0000-4000-8300-000000000004'),
  'le relevé et le compte de gestion ciblés sont effacés');
select extensions.ok(exists(select from public.bank_statement_file_retirements where storage_object_id='69820000-0000-4000-8300-000000000003'
  and dossier_erasure_job_id is not null and removed_at is not null and reason='replaced'
  and storage_path like 'erasure-audit/%' and storage_object_version is null), 'la fiche de retrait est conservée et minimisée');
select extensions.ok(exists(select from auth.users where id='69820000-0000-4000-8000-000000000002'),
  'le propriétaire et l’autre dossier ne sont pas inclus dans l’effacement');
select extensions.ok(exists(select from public.document_operation_events e join public.document_operations o on o.id=e.operation_id
  join public.document_operation_targets t on (t.id,t.operation_id)=(e.target_id,e.operation_id)
  where e.id='69820000-0000-4000-8600-000000000001' and e.actor_kind='user' and e.actor_id is null
  and e.event_type='object_observed' and e.observed_object_id is null and e.observed_sha256 is null and e.observed_size is null
  and o.protected_person_id is null and o.initiated_by is null and o.target_signature='[]'
  and t.object_path not like '%fixture.pdf'), 'les mêmes identifiants d’audit survivent avec le contenu minimisé');
select extensions.throws_ok($$ delete from public.document_operation_events where id='69820000-0000-4000-8600-000000000001' $$,
  '42501','Le journal documentaire détaché est immuable.','même une suppression SQL ordinaire ne retire plus la trace');
select extensions.throws_ok($$ insert into storage.objects(bucket_id,name) values
  ('transaction-proofs','protected-persons/69820000-0000-4000-8100-000000000001/nouveau.pdf') $$,
  '55000','Un effacement documentaire est en cours.','le catalogue empêche une nouvelle écriture concurrente après scellement');

set local role service_role;
insert into erasure_token select public.claim_dossier_erasure_storage((payload->>'job')::uuid) from erasure_auth;
select extensions.is((select public.claim_dossier_erasure_storage((payload->>'job')::uuid)->>'state' from erasure_auth),
  'busy','un seul exécuteur peut obtenir le bail');
select extensions.is((select count(*) from erasure_auth a,erasure_token t,
  lateral public.list_dossier_erasure_storage((a.payload->>'job')::uuid,(t.payload->>'token')::uuid)),2::bigint,
  'seuls les deux objets scellés sont présentés au worker');
select extensions.ok(not (select public.finish_dossier_erasure_storage((a.payload->>'job')::uuid,(t.payload->>'token')::uuid,true)
  from erasure_auth a,erasure_token t),'la clôture est refusée tant que l’objet subsiste');
select extensions.ok((select public.finish_dossier_erasure_storage((a.payload->>'job')::uuid,(t.payload->>'token')::uuid,false)
  from erasure_auth a,erasure_token t),'un échec partiel libère le bail pour une reprise');
select extensions.is((select public.claim_dossier_erasure_storage((payload->>'job')::uuid)->>'state' from erasure_auth),
  'claimed','le même traitement peut être repris');
reset role;
select extensions.ok((select not purges_enabled from public.billing_runtime_config where singleton),'la purge globale est restée inactive');
select * from extensions.finish();
rollback;
