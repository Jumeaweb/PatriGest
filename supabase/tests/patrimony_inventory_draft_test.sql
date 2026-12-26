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
select plan(38);
set local role authenticated;
select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000001',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000001","role":"authenticated"}',true);
create temp table inventory_test_ids (id uuid);
insert into inventory_test_ids select public.open_patrimony_inventory('d1760000-0000-4000-8100-000000000101','2026-03-31');
select is(public.open_patrimony_inventory('d1760000-0000-4000-8100-000000000101','2026-03-31'), (select id from inventory_test_ids), 'Même dossier et date, même brouillon');
select is((select amount from patrimony_inventory_lines where designation='Compte de validation'), 100::numeric, 'Compte ouvert le jour de référence inclus');
select is((select count(*) from patrimony_inventory_lines where designation='Compte clôturé'), 0::bigint, 'Compte clôturé le jour de référence exclu');
select is((select amount from patrimony_inventory_lines where designation='Placement fictif'), 800::numeric, 'Seule la valorisation passée est reprise');
select is((select amount from patrimony_inventory_lines where designation='Appartement fictif'), null::numeric, 'Une estimation immobilière future reste inconnue');
select is((select amount from patrimony_inventory_lines where designation='Dette fictive'), 500::numeric, 'Situation de dette ancienne datée');
select is(public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from inventory_test_ids),1,'edit',
  jsonb_build_object('lineId',(select id from patrimony_inventory_lines where designation='Compte de validation'),
  'amount',0,'valueState','known','valuedOn','2026-03-31')), 2, 'Zéro saisi validé comme valeur connue');
select throws_ok(format('select public.change_patrimony_inventory(%L,%L,1,%L,%L)',
 'd1760000-0000-4000-8100-000000000101',(select id from inventory_test_ids),'refresh','{}'),'40001',
 'Ce brouillon a changé. Rechargez la page avant de réessayer.', 'Révision obsolète refusée');
select is(public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from inventory_test_ids),2,'refresh','{}'), 3, 'Rafraîchissement autorisé');
select is((select amount from patrimony_inventory_lines where designation='Compte de validation'),0::numeric, 'Correction manuelle conservée');
select is((select count(*) from patrimony_inventory_lines where designation='Compte de validation'),1::bigint, 'Pas de doublon après actualisation');
select is(public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from inventory_test_ids),3,'add',
  '{"section":"other","category":"furniture","designation":"Lot historique","amount":12,"valueState":"known","valuedOn":"2026-03-31","keep":false}'),
  4, 'Complément historique enregistré');
select is((select count(*) from patrimony_inventory_items),0::bigint,'Aucune création implicite dans le registre');
select is(public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from inventory_test_ids),4,'add',
  '{"section":"other","category":"art","designation":"Tableau permanent","amount":95,"valueState":"known","valuedOn":"2026-03-31","keep":true,"acquiredOn":"2026-01-01"}'),
  5, 'Création permanente et estimation atomiques');
select lives_ok($$ select public.change_patrimony_inventory_item('d1760000-0000-4000-8100-000000000101','estimate',
  (select id from patrimony_inventory_items where designation='Tableau permanent'),null,null,'2026-07-01',120) $$, 'Nouvelle estimation ajoutée');
select lives_ok($$ select public.open_patrimony_inventory('d1760000-0000-4000-8100-000000000101','2026-08-01') $$, 'Autre situation à date');
select is((select l.amount from patrimony_inventory_lines l join patrimony_inventories d on d.id=l.inventory_id
  where d.reference_date='2026-08-01' and l.designation='Tableau permanent'),120::numeric,'Le bien permanent et sa bonne estimation sont repris');
select is((select count(*) from patrimony_inventory_lines l join patrimony_inventories d on d.id=l.inventory_id
  where d.reference_date='2026-08-01' and l.designation='Lot historique'),0::bigint,'Le complément local reste dans son inventaire');
select is(public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from inventory_test_ids),5,'confirm','{}'),6,'Confirmation groupée');
select is((select count(*) from patrimony_inventory_lines where inventory_id=(select id from inventory_test_ids)
  and designation in ('Placement fictif','Dette fictive') and confirmed_at is not null),2::bigint,'Seules les valeurs proposées sont confirmées');

select is(public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from inventory_test_ids),6,'add',
  '{"section":"other","category":"vehicle","designation":"Véhicule sans date","amount":42,"valueState":"known","valuedOn":"2026-03-31","keep":true}'),7,'Bien permanent sans date d’acquisition');
select is((select presence_uncertain from patrimony_inventory_lines where designation='Véhicule sans date'),true,'Présence à confirmer');
select is(public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from inventory_test_ids),7,'presence',
  jsonb_build_object('lineId',(select id from patrimony_inventory_lines where designation='Véhicule sans date'))),8,'Présence déclarée dans le brouillon');
select is(public.change_patrimony_inventory('d1760000-0000-4000-8100-000000000101',(select id from inventory_test_ids),8,'refresh','{}'),9,'Actualisation après déclaration');
select ok((select presence_confirmed_at is not null from patrimony_inventory_lines where designation='Véhicule sans date'),'Présence conservée après actualisation');
select is((select acquired_on from patrimony_inventory_items where designation='Véhicule sans date'),null::date,'La date d’acquisition reste inconnue');
select lives_ok($$ select public.change_patrimony_inventory_item('d1760000-0000-4000-8100-000000000101','dispose',
  (select id from patrimony_inventory_items where designation='Tableau permanent'),null,null,'2026-09-01',null) $$, 'Cession du bien permanent');
select lives_ok($$ select public.change_patrimony_inventory_item('d1760000-0000-4000-8100-000000000101','estimate',
  (select id from patrimony_inventory_items where designation='Tableau permanent'),null,null,'2026-08-31',125) $$, 'Estimation historique avant la cession possible');
select throws_ok($$ select public.change_patrimony_inventory_item('d1760000-0000-4000-8100-000000000101','estimate',
  (select id from patrimony_inventory_items where designation='Tableau permanent'),null,null,'2026-09-02',126) $$,
  '22023','Action ou date incompatible avec le bien.','Estimation après la cession refusée');
select lives_ok($$ select public.change_patrimony_inventory_item('d1760000-0000-4000-8100-000000000101','estimate',
  (select id from patrimony_inventory_items where designation='Tableau permanent'),null,null,'2026-09-01',126) $$,
  'Estimation autorisée le jour de la cession');
select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000003',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000003","role":"authenticated"}',true);
select is((select count(*) from patrimony_inventories),2::bigint,'Lecture seule sur les brouillons partagés');
select throws_ok($$select public.open_patrimony_inventory('d1760000-0000-4000-8100-000000000101','2026-03-30')$$,
  '42501','Dossier inaccessible en écriture.','Lecteur sans écriture');
select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000002',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000002","role":"authenticated"}',true);
select lives_ok($$select public.open_patrimony_inventory('d1760000-0000-4000-8100-000000000101','2026-03-30')$$,'Gestionnaire autorisé à préparer');

select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000099',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000099","role":"authenticated"}',true);
select is((select count(*) from patrimony_inventory_lines),0::bigint,'Tiers sans accès aux lignes');
select throws_ok($$ select public.open_patrimony_inventory('d1760000-0000-4000-8100-000000000101','2026-03-30') $$,
  '42501','Dossier inaccessible en écriture.','Tiers sans accès à la mutation');
reset role;
select billing_internal.collect_one_dossier_erasure_rows('d1760000-0000-4000-8100-000000000101');
select is((select count(distinct relation) from billing_internal.erasure_rows
  where transaction_id=pg_current_xact_id() and relation in ('public.patrimony_inventories'::regclass,'public.patrimony_inventory_items'::regclass,
    'public.patrimony_inventory_estimates'::regclass,'public.patrimony_inventory_lines'::regclass)), 4::bigint, 'Les quatre tables figurent dans le périmètre d’effacement');
delete from billing_internal.erasure_rows where transaction_id=pg_current_xact_id();
update public.protected_person_archive_runtime_config set lifecycle_enabled=true;
set local role authenticated;
select set_config('request.jwt.claim.sub','d1760000-0000-4000-8000-000000000001',true);
select set_config('request.jwt.claims','{"sub":"d1760000-0000-4000-8000-000000000001","role":"authenticated"}',true);
select public.archive_protected_person('d1760000-0000-4000-8100-000000000101',1,'Archivage de recette');
select is((select count(*) from patrimony_inventories),3::bigint,'Dossier archivé consultable');
select throws_ok($$ select public.open_patrimony_inventory('d1760000-0000-4000-8100-000000000101','2026-03-30') $$,
  '42501','Dossier inaccessible en écriture.','Dossier archivé en lecture seule');
select * from finish();
rollback;
