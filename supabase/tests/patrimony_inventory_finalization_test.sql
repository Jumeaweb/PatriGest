begin;

insert into auth.users(
  instance_id,id,aud,role,email,encrypted_password,email_confirmed_at,
  confirmation_token,recovery_token,email_change_token_new,email_change,
  email_change_token_current,reauthentication_token,raw_app_meta_data,
  raw_user_meta_data,created_at,updated_at
) values
('00000000-0000-0000-0000-000000000000','d1760000-0000-4000-8000-000000000001','authenticated','authenticated','pat-inventaire-01d-sql-owner@example.test',extensions.crypt('fixture-sql-no-login',extensions.gen_salt('bf')),now(),'','','','','','','{"provider":"email","providers":["email"]}','{"first_name":"Olivia","last_name":"Validation"}',now(),now()),
('00000000-0000-0000-0000-000000000000','d1760000-0000-4000-8000-000000000002','authenticated','authenticated','pat-inventaire-01d-sql-manager@example.test',extensions.crypt('fixture-sql-no-login',extensions.gen_salt('bf')),now(),'','','','','','','{"provider":"email","providers":["email"]}','{"first_name":"Marc","last_name":"Validation"}',now(),now()),
('00000000-0000-0000-0000-000000000000','d1760000-0000-4000-8000-000000000003','authenticated','authenticated','pat-inventaire-01d-sql-reader@example.test',extensions.crypt('fixture-sql-no-login',extensions.gen_salt('bf')),now(),'','','','','','','{"provider":"email","providers":["email"]}','{"first_name":"Léa","last_name":"Validation"}',now(),now());

insert into auth.identities(provider_id,user_id,identity_data,provider,last_sign_in_at,created_at,updated_at,id) values
('pat-inventaire-01d-sql-owner@example.test','d1760000-0000-4000-8000-000000000001','{"sub":"d1760000-0000-4000-8000-000000000001","email":"pat-inventaire-01d-sql-owner@example.test"}','email',now(),now(),now(),'d1760000-0000-4000-8900-000000000001'),
('pat-inventaire-01d-sql-manager@example.test','d1760000-0000-4000-8000-000000000002','{"sub":"d1760000-0000-4000-8000-000000000002","email":"pat-inventaire-01d-sql-manager@example.test"}','email',now(),now(),now(),'d1760000-0000-4000-8900-000000000002'),
('pat-inventaire-01d-sql-reader@example.test','d1760000-0000-4000-8000-000000000003','{"sub":"d1760000-0000-4000-8000-000000000003","email":"pat-inventaire-01d-sql-reader@example.test"}','email',now(),now(),now(),'d1760000-0000-4000-8900-000000000003');

update public.application_user_authorizations
set status='active',status_changed_at=now(),registration_intent=case when user_id='d1760000-0000-4000-8000-000000000001' then 'autonomous' else 'collaborator' end,account_mode=case when user_id='d1760000-0000-4000-8000-000000000001' then 'autonomous' else 'collaborator' end
where user_id in ('d1760000-0000-4000-8000-000000000001','d1760000-0000-4000-8000-000000000002','d1760000-0000-4000-8000-000000000003');

insert into public.protected_persons(id,owner_id,first_name,last_name)
values('d1760000-0000-4000-8100-000000000101','d1760000-0000-4000-8000-000000000001','Camille','Inventaire fictif');
insert into public.protected_person_access(id,protected_person_id,user_id,role,invited_by) values
('d1760000-0000-4000-8200-000000000201','d1760000-0000-4000-8100-000000000101','d1760000-0000-4000-8000-000000000002','manager','d1760000-0000-4000-8000-000000000001'),
('d1760000-0000-4000-8200-000000000202','d1760000-0000-4000-8100-000000000101','d1760000-0000-4000-8000-000000000003','read_only','d1760000-0000-4000-8000-000000000001');
insert into public.financial_accounts(id,protected_person_id,account_type,institution_name,account_name,initial_balance,initial_balance_date,opening_date,status)
values('d1760000-0000-4000-8300-000000000301','d1760000-0000-4000-8100-000000000101','checking','Banque fictive','Compte de validation',100,'2026-01-01','2026-01-01','active');

update public.profiles set last_seen_version = '1.0.0' where id::text like 'd1760000-0000-4000-8000-00000000000%';
update public.financial_accounts set initial_balance_date='2026-03-31',opening_date='2026-03-31' where id='d1760000-0000-4000-8300-000000000301';

insert into public.financial_accounts(id,protected_person_id,account_type,institution_name,account_name,initial_balance,initial_balance_date,opening_date,status,closing_date)
values
('d1760000-0000-4000-8300-000000000302','d1760000-0000-4000-8100-000000000101','checking','Banque fictive','Compte clôturé',0,'2026-01-01','2026-01-01','closed','2026-03-31'),
('d1760000-0000-4000-8300-000000000303','d1760000-0000-4000-8100-000000000101','life_insurance','Banque fictive','Placement fictif',700,'2026-01-01','2026-01-01','active',null);
insert into public.account_valuations(financial_account_id,valuation_date,value) values
('d1760000-0000-4000-8300-000000000303','2026-02-01',800),
('d1760000-0000-4000-8300-000000000303','2026-04-01',1000);
insert into public.real_estate_properties(protected_person_id,property_type,designation,entry_date,estimated_value,valuation_date)
values('d1760000-0000-4000-8100-000000000101','apartment','Appartement fictif','2026-03-31',140000,'2026-04-01');
insert into public.debts(protected_person_id,debt_type,creditor,designation,start_date,initial_amount)
values('d1760000-0000-4000-8100-000000000101','bank_loan','Banque fictive','Dette fictive','2026-02-01',500);

create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(32);
select ok(not has_table_privilege('service_role','public.patrimony_inventory_versions','UPDATE'), 'Le rôle de service ne peut pas modifier les instantanés');
insert into public.protection_measures(id,protected_person_id,measure_type,start_date,case_reference,representative_first_name,representative_last_name)
values('d1760000-0000-4000-8400-000000000001','d1760000-0000-4000-8100-000000000101','guardianship','2026-01-01','FICTIF-01E','Olivia','Validation');
insert into public.bank_statements(id,financial_account_id,statement_start_date,statement_end_date,statement_balance,storage_path,original_file_name,mime_type,file_size,created_by)
values ('d1760000-0000-4000-8400-000000000020','d1760000-0000-4000-8300-000000000301','2026-03-01','2026-03-31',100,
 'protected-persons/d1760000-0000-4000-8100-000000000101/accounts/d1760000-0000-4000-8300-000000000301/statements/d1760000-0000-4000-8400-000000000020/statement',
 'preuve-01e-fictive.pdf','application/pdf',121,'d1760000-0000-4000-8000-000000000001');
insert into storage.objects(id,bucket_id,name,owner_id,metadata,version)
select 'd1760000-0000-4000-8700-000000000020','bank-statements',storage_path,'d1760000-0000-4000-8000-000000000001',
 '{"size":121,"mimetype":"application/pdf"}','test-inv-v1'
from public.bank_statements where id='d1760000-0000-4000-8400-000000000020';
set local role service_role;
select public.verify_bank_statement_document_version_integrity(
 (select id from public.bank_statement_document_versions where bank_statement_id='d1760000-0000-4000-8400-000000000020'),
 'd1760000-0000-4000-8700-000000000020','test-inv-v1',repeat('2',64));
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000001',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000001","role":"authenticated"}',true);
create temp table fixture_inventory_ids as
select public.open_patrimony_inventory('d1760000-0000-4000-8100-000000000101','2026-03-31') id;
select is((select measure_id from patrimony_inventories where id=(select id from fixture_inventory_ids)),
 'd1760000-0000-4000-8400-000000000001'::uuid,'Mesure applicable rattachée');
select throws_ok(format('select public.finish_patrimony_inventory(%L,%L,1,%L,%L)',
 'd1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),'validate',''),
 'PIV03','Un motif est obligatoire pour valider avec réserves.','Motif requis pour un inventaire incomplet');
select is((select count(*) from public.list_patrimony_inventory_documents('d1760000-0000-4000-8100-000000000101')),1::bigint,'Version documentaire vérifiée proposée');
select is(public.prepare_patrimony_inventory_validation('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),1,'link',
 jsonb_build_object('lineId',(select id from patrimony_inventory_lines where designation='Compte de validation'),
 'kind','bank','documentId',(select document_id from public.list_patrimony_inventory_documents('d1760000-0000-4000-8100-000000000101')))),2,'Association de la version exacte');
create temp table fixture_inventory_version as
select public.finish_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),2,'validate','Estimation immobilière à compléter') id;
select is(public.finish_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),2,'validate','Estimation immobilière à compléter'),
 (select id from fixture_inventory_version),'Rejeu retourne exactement la même version');
select is((select snapshot->'totals'->>'net' from patrimony_inventory_versions where id=(select id from fixture_inventory_version)), '40000','Total figé en centimes');
select is((select count(*) from public.patrimony_inventory_evidence e where e.version_id=(select id from fixture_inventory_version)),1::bigint,'Pièce figée avec la version');

select is((select snapshot->'documents'->0->>'sha256' from patrimony_inventory_versions where id=(select id from fixture_inventory_version)),
 repeat('2',64),'L’empreinte de la version exacte est figée');
select is((select name from public.get_patrimony_inventory_evidence('d1760000-0000-4000-8100-000000000101',
 (select id from fixture_inventory_version),(select id from public.patrimony_inventory_evidence where version_id=(select id from fixture_inventory_version)))),
 'preuve-01e-fictive.pdf','Le téléchargement résout la pièce de cette version');
select is((select count(*) from public.get_patrimony_inventory_evidence('d1760000-0000-4000-8100-000000000999',
 (select id from fixture_inventory_version),(select id from public.patrimony_inventory_evidence where version_id=(select id from fixture_inventory_version)))),
 0::bigint,'Aucune pièce délivrée sous le chemin d’un autre dossier');
select throws_ok(format('select public.change_patrimony_inventory(%L,%L,3,%L,%L)',
 'd1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),'refresh','{}'),
 'PIV02','Inventaire déjà validé.','Écriture sur le brouillon figé refusée');
select throws_ok($$ update public.patrimony_inventory_versions set snapshot='{}' $$,
 '42501',null,'Instantané non modifiable directement');
grant select on fixture_inventory_ids to authenticated;
select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000002',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000002","role":"authenticated"}',true);
select throws_ok(format('select public.finish_patrimony_inventory(%L,%L,3,%L,%L)',
 'd1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),'rectify','Test gestionnaire'),
 '42501','Seul le titulaire du dossier peut valider.','Gestionnaire sans droit de rectifier');
reset role;
select throws_ok($$ update storage.objects set version='remplacement-interdit' where id='d1760000-0000-4000-8700-000000000020' $$,
 '55000','Ce fichier est référencé par un inventaire validé.','Octets de la pièce figée protégés contre le remplacement');
set local role authenticated;
select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000001',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000001","role":"authenticated"}',true);
select is(public.finish_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),3,'rectify','Correction de la valeur initiale'),
 (select id from fixture_inventory_ids),'Rectification du même inventaire');
select is(public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),4,'edit',
 jsonb_build_object('lineId',(select id from patrimony_inventory_lines where designation='Compte de validation'),
 'amount',125,'valueState','known','valuedOn','2026-03-31','note','Correction fictive')),5,'Nouvelle valeur dans la rectification');
select ok(public.finish_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),5,'validate','Estimation immobilière à compléter') is not null,'Deuxième version figée');
select is((select array_agg(v.snapshot->'totals'->>'net' order by v.version_number) from public.patrimony_inventory_versions v),
 array['40000','42500']::text[],'La nouvelle version préserve les montants de la première');
select is((select initial_balance from public.financial_accounts where account_name='Compte de validation' and protected_person_id='d1760000-0000-4000-8100-000000000101'),
 100::numeric,'Le compte patrimonial source est inchangé');
reset role;
select billing_internal.collect_one_dossier_erasure_rows('d1760000-0000-4000-8100-000000000101');
select is((select count(*) from billing_internal.erasure_rows where transaction_id=pg_current_xact_id() and relation='public.patrimony_inventory_versions'::regclass),2::bigint,'Les deux versions sont incluses dans l’effacement autorisé');
select is((select count(*) from billing_internal.erasure_rows where transaction_id=pg_current_xact_id() and relation='public.patrimony_inventory_evidence'::regclass),3::bigint,'Les trois liens de preuve sont inclus dans le périmètre');

delete from billing_internal.erasure_rows where transaction_id=pg_current_xact_id();
set local role authenticated;
select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000001',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000001","role":"authenticated"}',true);
select public.open_patrimony_inventory('d1760000-0000-4000-8100-000000000101','2025-01-01');
select throws_ok(format('select public.finish_patrimony_inventory(%L,%L,1,%L,%L)',
 'd1760000-0000-4000-8100-000000000101',(select id from patrimony_inventories where reference_date='2025-01-01'),'validate','Je déclare une réserve'),
 'PIV02','Corrigez les points bloquants avant la validation.','Mesure absente bloquante même avec un motif de réserves');

select public.finish_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),6,'rectify','Compléter les éléments matériels');
select public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),7,'edit',
 jsonb_build_object('lineId',(select id from patrimony_inventory_lines where inventory_id=(select id from fixture_inventory_ids) and designation='Appartement fictif'),
 'amount',140000,'valueState','known','valuedOn','2026-03-31','note','Estimation datée du 31 mars'));
select public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),8,'edit',
 jsonb_build_object('lineId',(select id from patrimony_inventory_lines where inventory_id=(select id from fixture_inventory_ids) and source_key='coverage:other'),
 'valueState','absent'));
select public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),9,'confirm','{}');
select public.prepare_patrimony_inventory_validation('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),10,'formalities',
 '{"officer":"Officier de recette","budget":"prepared","protectedAttendance":"present"}');
select is(jsonb_array_length(public.get_patrimony_inventory_review('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids))->'issues'),0,'Inventaire complet après qualification');
select ok(public.finish_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from fixture_inventory_ids),11,'validate','Motif repris de l’ancienne version') is not null,
 'Validation normale sans confirmation ni réserve supplémentaire');
select is((select snapshot->>'reserve' from patrimony_inventory_versions where version_number=3),null::text,'Les réserves levées ne sont pas reprises');

select is((select snapshot->>'pdfLayout' from patrimony_inventory_versions where id=(select id from fixture_inventory_version)),
 '2','Le nouveau layout est inscrit dans le nouvel instantané');

set local role authenticated;
select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000001',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000001","role":"authenticated"}',true);
insert into public.bank_reconciliations(id,bank_statement_id,created_by) values
 ('d1760000-0000-4000-8500-000000000020','d1760000-0000-4000-8400-000000000020','d1760000-0000-4000-8000-000000000001');
select public.validate_bank_reconciliation('d1760000-0000-4000-8500-000000000020');
select public.begin_bank_statement_document_correction(
 'd1760000-0000-4000-8100-000000000101','d1760000-0000-4000-8300-000000000301',
 'd1760000-0000-4000-8400-000000000020',1,'d1760000-0000-4000-8600-000000000021',
 'Remplacement fictif du document source','nouveau-releve-fictif.pdf',140,repeat('b',64));
reset role;
insert into storage.objects(id,bucket_id,name,owner_id,metadata,version)
select 'd1760000-0000-4000-8700-000000000021','bank-statements',proposed_storage_path,
 'd1760000-0000-4000-8000-000000000001','{"size":140,"mimetype":"application/pdf"}','test-inv-v2'
from public.bank_statement_document_corrections where client_request_id='d1760000-0000-4000-8600-000000000021';
select public.attest_bank_statement_correction_upload(
 (select id from public.bank_statement_document_corrections where client_request_id='d1760000-0000-4000-8600-000000000021'),
 'd1760000-0000-4000-8000-000000000001',0,'d1760000-0000-4000-8700-000000000021','test-inv-v2',140,repeat('b',64));
set local role authenticated;
select lives_ok($$ select public.finalize_bank_statement_document_correction(
 (select id from public.bank_statement_document_corrections where client_request_id='d1760000-0000-4000-8600-000000000021'),
 0,'d1760000-0000-4000-8700-000000000021','test-inv-v2') $$,'Le remplacement versionné de la source est autorisé');
select is((select revision from public.bank_statement_active_document_versions where bank_statement_id='d1760000-0000-4000-8400-000000000020'),
 2::bigint,'Le relevé courant utilise une nouvelle révision');
select is((select name from public.get_patrimony_inventory_evidence('d1760000-0000-4000-8100-000000000101',
 (select id from fixture_inventory_version),(select id from public.patrimony_inventory_evidence where version_id=(select id from fixture_inventory_version)))),
 'preuve-01e-fictive.pdf','L’inventaire historique garde le PDF original après remplacement de la source');
select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000003',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000003","role":"authenticated"}',true);
select is((select count(*) from public.get_patrimony_inventory_evidence('d1760000-0000-4000-8100-000000000101',
 (select id from fixture_inventory_version),(select id from public.patrimony_inventory_evidence where version_id=(select id from fixture_inventory_version)))),
 1::bigint,'Le lecteur partagé conserve accès à la pièce historique');
create temp table historical_evidence_access as select id from public.patrimony_inventory_evidence where version_id=(select id from fixture_inventory_version);
select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000099',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000099","role":"authenticated"}',true);
select is((select count(*) from public.get_patrimony_inventory_evidence('d1760000-0000-4000-8100-000000000101',
 (select id from fixture_inventory_version), (select id from historical_evidence_access))),
 0::bigint,'Un tiers ne peut résoudre aucune pièce du dossier');
reset role;
select * from finish();
rollback;
