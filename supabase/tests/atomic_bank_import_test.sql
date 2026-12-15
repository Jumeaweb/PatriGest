begin;
create extension if not exists pgtap with schema extensions;
select extensions.plan(30);

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_user_meta_data)
select id::uuid,'authenticated','authenticated',email,now(),jsonb_build_object('patrigest_registration_intent','autonomous')
from (values ('c8100000-0000-4000-8000-000000000001','import-owner@example.test'),
  ('c8100000-0000-4000-8000-000000000002','import-other@example.test'),
  ('c8100000-0000-4000-8000-000000000003','import-admin@example.test')) fixtures(id,email);
update public.application_user_authorizations set status='active',account_mode='autonomous',autonomous_registration_status='active'
where user_id::text like 'c8100000-%';
insert into public.platform_administrators(user_id) values ('c8100000-0000-4000-8000-000000000003');
insert into public.protected_persons(id,owner_id,first_name,last_name)
values ('c8200000-0000-4000-8000-000000000001','c8100000-0000-4000-8000-000000000001','Fictif','Import'),
  ('c8200000-0000-4000-8000-000000000002','c8100000-0000-4000-8000-000000000002','Fictif','Tiers');
insert into public.financial_accounts(id,protected_person_id,account_name,account_type,institution_name,account_reference,initial_balance,initial_balance_date)
values ('c8300000-0000-4000-8000-000000000001','c8200000-0000-4000-8000-000000000001','Compte fictif','checking','SG','00000000001',10,'2025-01-01');
select set_config('pat.category',(select id::text from public.categories where is_system and active and official_code is not null
  and usage='expense' and requires_precision order by id limit 1),true);

create function pg_temp.line(slot int, mode text, candidates jsonb default '[]', day text default '2025-03-20')
returns jsonb language sql as $$
  select jsonb_build_object('key','p:1:'||slot||':120','source',jsonb_build_array(day,day,100,'debit','Source identique',null),
    'position',1000001+slot*2,'mode',mode,'verified',true,'date',day,'valueDate',day,'direction','debit','cents',100,
    'label','Gestion personnalisée','distinct',jsonb_array_length(candidates)>0,'candidates',candidates,
    'existing',null,'category',null,'precision',null);
$$;
create function pg_temp.payload(letter text, rows jsonb, req text default 'c8400000-0000-4000-8000-000000000001')
returns jsonb language sql as $$
  select jsonb_build_object('requestId',req,'confirmed',true,'sha256',repeat(letter,64),'accountType','current',
    'accountReference','00000000001','start','2025-03-01','end','2025-03-31','opening',1000,
    'closing',1000-100*jsonb_array_length(rows),'debit',100*jsonb_array_length(rows),'credit',null,
    'checkpoints','[]'::jsonb,'rows',rows);
$$;
create function pg_temp.run(p jsonb) returns jsonb language sql as $$
  select public.confirm_bank_import('c8200000-0000-4000-8000-000000000001','c8300000-0000-4000-8000-000000000001',p);
$$;
do $$ begin execute format('grant usage on schema %s to authenticated',pg_my_temp_schema()::regnamespace); end $$;

select extensions.ok(not has_function_privilege('anon','public.confirm_bank_import(uuid,uuid,jsonb)','execute')
  and not has_table_privilege('authenticated','public.bank_import_occurrences','insert'),'permissions RPC et RLS');
set local role authenticated;
select set_config('request.jwt.claim.sub','c8100000-0000-4000-8000-000000000002',true);
select extensions.throws_ok($t$select pg_temp.run(pg_temp.payload('a',jsonb_build_array(pg_temp.line(10,'import'))))$t$,'42501',null,'tiers refusé');
select set_config('request.jwt.claim.sub','c8100000-0000-4000-8000-000000000001',true);
select set_config('pat.first',pg_temp.payload('a',jsonb_build_array(pg_temp.line(10,'import'),pg_temp.line(20,'omit')))::text,true);
select extensions.throws_ok($t$select pg_temp.run(jsonb_set(current_setting('pat.first')::jsonb,'{accountReference}','"99999999"'))$t$,'22023',null,'discordance du compte refusée');
select extensions.throws_ok($t$select pg_temp.run(jsonb_set(current_setting('pat.first')::jsonb,'{debit}','0'))$t$,'22023',null,'zéro imprimé incohérent refusé');
select extensions.throws_ok($t$select pg_temp.run(jsonb_set(current_setting('pat.first')::jsonb,'{checkpoints}','[{"before":1000030,"balance":500}]'))$t$,'22023',null,'écart intermédiaire refusé');
select extensions.is(pg_temp.run(current_setting('pat.first')::jsonb)->>'count','1','import partiel');
select extensions.is(pg_temp.run(current_setting('pat.first')::jsonb)->>'replayed','true','rejeu et réponse perdue');
select extensions.is((select count(*) from public.transactions where financial_account_id='c8300000-0000-4000-8000-000000000001'),1::bigint,'pas de doublon après rejeu');
select set_config('pat.existing',(select transaction_id::text from public.bank_import_occurrences where source_key='p:1:10:120'),true);
select set_config('pat.remaining',pg_temp.payload('a',jsonb_build_array(
  pg_temp.line(20,'import',jsonb_build_array(current_setting('pat.existing'))),pg_temp.line(10,'known')),
  'c8400000-0000-4000-8000-000000000002')::text,true);
select extensions.throws_ok($t$select pg_temp.run(jsonb_set(current_setting('pat.remaining')::jsonb,'{rows,0,source,4}','"OCR corrige"'))$t$,'40001',null,'correction OCR sur le même PDF : rapprochement ambigu');
select extensions.throws_ok($t$select pg_temp.run(pg_temp.payload('a',jsonb_build_array(pg_temp.line(10,'known'))))$t$,'40001',null,'occurrence manquante');
select extensions.throws_ok($t$select pg_temp.run(pg_temp.payload('a',jsonb_build_array(pg_temp.line(10,'known'),pg_temp.line(20,'omit'),pg_temp.line(30,'omit'))))$t$,'40001',null,'occurrence supplémentaire');
select extensions.is(pg_temp.run(current_setting('pat.remaining')::jsonb)->>'count','1','ordre différent accepté et deuxième occurrence distincte importée');
select extensions.is((select count(*) from public.transactions where financial_account_id='c8300000-0000-4000-8000-000000000001' and official_category_id is null),2::bigint,'deux occurrences identiques, import à classer');
select extensions.ok(exists(select 1 from public.bank_import_occurrences i join public.transactions t on t.id=i.transaction_id
  where i.source_fields->>4='Source identique' and t.label='Gestion personnalisée' and i.reviewed_value_date='2025-03-20'),'origine et libellé personnalisé séparés');
select extensions.throws_ok($t$select pg_temp.run(pg_temp.payload('b',jsonb_build_array(pg_temp.line(10,'omit'),pg_temp.line(20,'import','[]','2025-03-25'))))$t$,'40001',null,'une non-sélection ne résout pas un doublon');
select extensions.throws_ok($t$select pg_temp.run(pg_temp.payload('c',jsonb_build_array(pg_temp.line(10,'import','[]','2025-03-25'),
  pg_temp.line(20,'import','[]','2025-03-26') || jsonb_build_object('category',current_setting('pat.category')))))$t$,'22023',null,'précision obligatoire et lot annulé');
select extensions.is((select count(*) from public.transactions where financial_account_id='c8300000-0000-4000-8000-000000000001'),2::bigint,'atomicité : aucune écriture du lot rejeté');
select extensions.is((select count(*) from public.bank_reconciliations),0::bigint,'aucun rapprochement automatique');
reset role;

update public.protected_persons set status='archived',archived_at=now() where id='c8200000-0000-4000-8000-000000000001';
set local role authenticated;
select extensions.throws_ok($t$select pg_temp.run(pg_temp.payload('c',jsonb_build_array(pg_temp.line(10,'import','[]','2025-03-25'))))$t$,'42501',null,'dossier archivé protégé');
reset role;
update public.protected_persons set status='active',archived_at=null where id='c8200000-0000-4000-8000-000000000001';
set local role authenticated;
select extensions.lives_ok($t$select public.cancel_financial_transaction('c8200000-0000-4000-8000-000000000001',current_setting('pat.existing')::uuid,1,
 'Annulation fictive de qualification','c8400000-0000-4000-8000-000000000009')$t$,'annulation par procédure existante');
select extensions.ok(exists(select 1 from public.bank_import_occurrences i join public.transactions t on t.id=i.transaction_id
  where t.id=current_setting('pat.existing')::uuid and t.cancelled_at is not null),'occurrence annulée conservée');
select extensions.throws_ok($t$select pg_temp.run(current_setting('pat.first')::jsonb || '{"requestId":"c8400000-0000-4000-8000-000000000010"}')$t$,'40001',null,'annulation sans recréation');
select set_config('request.jwt.claim.sub','c8100000-0000-4000-8000-000000000003',true);
select extensions.throws_ok($t$select public.authorize_dossier_erasure('c8200000-0000-4000-8000-000000000001','Fin de qualification locale')$t$,'P0001','Un autre journal d’audit exige une qualification dédiée.','protection de l’audit d’annulation préservée');
reset role;
insert into public.protected_persons(id,owner_id,first_name,last_name)
values ('c8200000-0000-4000-8000-000000000003','c8100000-0000-4000-8000-000000000001','Fictif','Effacement');
insert into public.financial_accounts(id,protected_person_id,account_name,account_type,institution_name,account_reference,initial_balance,initial_balance_date)
values ('c8300000-0000-4000-8000-000000000003','c8200000-0000-4000-8000-000000000003','Compte fictif','checking','SG','00000000001',10,'2025-01-01');
set local role authenticated;
select set_config('request.jwt.claim.sub','c8100000-0000-4000-8000-000000000001',true);
select extensions.is(public.confirm_bank_import('c8200000-0000-4000-8000-000000000003','c8300000-0000-4000-8000-000000000003',
  pg_temp.payload('e',jsonb_build_array(pg_temp.line(10,'import')),'c8400000-0000-4000-8000-000000000011'))->>'count','1','import de la fixture à effacer');
select set_config('request.jwt.claim.sub','c8100000-0000-4000-8000-000000000003',true);
select set_config('pat.erasure',public.authorize_dossier_erasure('c8200000-0000-4000-8000-000000000003','Fin de qualification locale')::text,true);
select extensions.ok(public.seal_dossier_erasure((current_setting('pat.erasure')::jsonb->>'job')::uuid,
  current_setting('pat.erasure')::jsonb->>'digest'),'effacement autorisé du dossier importé');
reset role;
update public.financial_accounts set status='closed',closing_date='2025-03-31'
where id='c8300000-0000-4000-8000-000000000001';
set local role authenticated;
select set_config('request.jwt.claim.sub','c8100000-0000-4000-8000-000000000001',true);
select extensions.throws_ok($t$select pg_temp.run(pg_temp.payload('f',jsonb_build_array(pg_temp.line(10,'import'))))$t$,'22023',null,'compte clôturé refusé');
reset role;
update public.financial_accounts set status='active',closing_date=null
where id='c8300000-0000-4000-8000-000000000001';
insert into public.management_periods(id,protected_person_id,start_date,end_date,status,closed_at)
values ('c8600000-0000-4000-8000-000000000001','c8200000-0000-4000-8000-000000000001','2025-03-01','2025-03-05','closed',now());
insert into public.management_reports(id,protected_person_id,report_year,period_start,period_end,status,generated_at,finalized_at,created_by)
values ('c8600000-0000-4000-8000-000000000002','c8200000-0000-4000-8000-000000000001',2025,'2025-03-15','2025-03-31','finalized',now(),now(),'c8100000-0000-4000-8000-000000000001');
insert into public.bank_statements(id,financial_account_id,statement_end_date,statement_balance,storage_path,created_by)
values ('c8600000-0000-4000-8000-000000000003','c8300000-0000-4000-8000-000000000001','2025-03-10',10,'d4-fixture', 'c8100000-0000-4000-8000-000000000001');
insert into public.bank_reconciliations(id,bank_statement_id,created_by)
values ('c8600000-0000-4000-8000-000000000004','c8600000-0000-4000-8000-000000000003','c8100000-0000-4000-8000-000000000001');
set local role authenticated;
select extensions.lives_ok($t$select public.validate_bank_reconciliation('c8600000-0000-4000-8000-000000000004')$t$,'validation du rapprochement de la fixture');
select extensions.throws_ok($t$select pg_temp.run(pg_temp.payload('f',jsonb_build_array(pg_temp.line(10,'import','[]','2025-03-04'))))$t$,'55000',null,'exercice clôturé');
select extensions.throws_ok($t$select pg_temp.run(pg_temp.payload('f',jsonb_build_array(pg_temp.line(10,'import','[]','2025-03-10'))))$t$,'55000',null,'rapprochement validé');
select extensions.throws_ok($t$select pg_temp.run(pg_temp.payload('f',jsonb_build_array(pg_temp.line(10,'import','[]','2025-03-20'))))$t$,'55000',null,'CRG définitif');
reset role;
select * from extensions.finish();
rollback;
