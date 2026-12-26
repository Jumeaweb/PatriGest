begin;
create extension if not exists pgtap with schema extensions;
set local search_path=public,extensions;
select plan(18);

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
select ('d17f0000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,
 'authenticated','authenticated','inventory-follow-up-'||n||'@example.test',now(),'{}','{"first_name":"Marie","last_name":"Fixture"}'
from generate_series(1,4) n;
update public.application_user_authorizations set status='active',
 registration_intent=case when user_id='d17f0000-0000-4000-8000-000000000001' then 'autonomous' else 'collaborator' end,
 account_mode=case when user_id='d17f0000-0000-4000-8000-000000000001' then 'autonomous' else 'collaborator' end
where user_id::text like 'd17f0000-%';
insert into public.protected_persons(id,owner_id,first_name,last_name)
values ('d17f0000-0000-4000-8100-000000000001','d17f0000-0000-4000-8000-000000000001','Camille','Fixture');
insert into public.protected_person_access(protected_person_id,user_id,role,invited_by) values
 ('d17f0000-0000-4000-8100-000000000001','d17f0000-0000-4000-8000-000000000002','manager','d17f0000-0000-4000-8000-000000000001'),
 ('d17f0000-0000-4000-8100-000000000001','d17f0000-0000-4000-8000-000000000003','read_only','d17f0000-0000-4000-8000-000000000001');
insert into public.patrimony_inventories(id,protected_person_id,reference_date,draft_open) values
 ('d17f0000-0000-4000-8200-000000000001','d17f0000-0000-4000-8100-000000000001','2026-03-31',false);
insert into public.patrimony_inventory_versions(id,inventory_id,version_number,draft_revision,validated_by,snapshot) values
 ('d17f0000-0000-4000-8300-000000000001','d17f0000-0000-4000-8200-000000000001',1,1,'d17f0000-0000-4000-8000-000000000001','{"value":100}'),
 ('d17f0000-0000-4000-8300-000000000002','d17f0000-0000-4000-8200-000000000001',2,2,'d17f0000-0000-4000-8000-000000000001','{"value":200}');
create function pg_temp.actor(n int) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub','d17f0000-0000-4000-8000-'||lpad(n::text,12,'0'),true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub','d17f0000-0000-4000-8000-'||lpad(n::text,12,'0'),'role','authenticated')::text,true);
end;
$$;
create function pg_temp.add(n int,kind text, day date, transmission uuid default null, version int default 1)
returns boolean language sql as $$
  select public.record_inventory_follow_up('d17f0000-0000-4000-8100-000000000001',
   ('d17f0000-0000-4000-8300-'||lpad(version::text,12,'0'))::uuid,
   ('d17f0000-0000-4000-8400-'||lpad(n::text,12,'0'))::uuid,kind,day,
   case when kind='transmission' then 'Greffe fictif' end,case when kind='response' then 'Retour fictif' end,transmission,
   case when kind='signature' then 'fixture.pdf' end,case when kind='signature' then 'application/pdf' end,
   case when kind='signature' then 120 end,case when kind='signature' then repeat('a',64) end);
$$;
set local role authenticated;
select pg_temp.actor(1);
select is(pg_temp.add(1,'signature','2026-04-01'),false,'Un PDF signé est d’abord réservé');
select ok(public.can_upload_inventory_follow_up((select storage_path from patrimony_inventory_follow_up where event_type='signature')),'Le déposant a accès au chemin exact');
select ok(not public.can_upload_inventory_follow_up('protected-persons/d17f0000-0000-4000-8100-000000000001/ailleurs'),'Autre chemin refusé');
select throws_ok($$ select public.publish_inventory_follow_up_file('d17f0000-0000-4000-8100-000000000001','d17f0000-0000-4000-8300-000000000001',
 'd17f0000-0000-4000-8400-000000000001','d17f0000-0000-4000-8000-000000000001',repeat('a',64)) $$,
 '42501',null,'Publication directe interdite');
reset role;
insert into storage.objects(id,bucket_id,name,metadata,version)
select 'd17f0000-0000-4000-8500-000000000001','inventory-follow-up',storage_path,'{"size":120,"mimetype":"application/pdf"}','test-object-v1'
from public.patrimony_inventory_follow_up where id='d17f0000-0000-4000-8400-000000000001';
set local role service_role;
select is(public.publish_inventory_follow_up_file('d17f0000-0000-4000-8100-000000000001','d17f0000-0000-4000-8300-000000000001',
 'd17f0000-0000-4000-8400-000000000001','d17f0000-0000-4000-8000-000000000001',repeat('b',64)),false,'Empreinte différentielle refusée');
select is(public.publish_inventory_follow_up_file('d17f0000-0000-4000-8100-000000000001','d17f0000-0000-4000-8300-000000000001',
 'd17f0000-0000-4000-8400-000000000001','d17f0000-0000-4000-8000-000000000001',repeat('a',64)),true,'Publication du fichier exact');
reset role;
select throws_ok($$ update storage.objects set version='remplacement' where id='d17f0000-0000-4000-8500-000000000001' $$,
 '55000','Le document est conservé dans l’historique de l’inventaire.','Le fichier publié ne peut être remplacé');
set local role authenticated;
select pg_temp.actor(2);
select throws_ok($$ select pg_temp.add(6,'signature','2026-04-02') $$,'42501','Version inaccessible en écriture.','Dépôt signé réservé au titulaire');
select ok(pg_temp.add(2,'transmission','2026-04-02'),'Gestionnaire autorisé à déclarer une transmission effective');
select ok(pg_temp.add(2,'transmission','2026-04-02'),'Rejeu idempotent');
select is((select count(*) from patrimony_inventory_follow_up where event_type='transmission'),1::bigint,'Une seule transmission');
select ok(pg_temp.add(3,'acknowledgment','2026-04-03','d17f0000-0000-4000-8400-000000000002'),'Accusé lié à la transmission');
select throws_ok($$ select pg_temp.add(4,'response','2026-04-03','d17f0000-0000-4000-8400-000000000002',2) $$,
 '22023','Transmission ou date de retour incompatible.','Retour sur une autre version refusé');
select pg_temp.actor(3);
select is((select count(*) from public.get_inventory_follow_up_file('d17f0000-0000-4000-8100-000000000001','d17f0000-0000-4000-8300-000000000001',
 'd17f0000-0000-4000-8400-000000000001')),1::bigint,'Lecteur autorisé à consulter le PDF signé');
select throws_ok($$ select pg_temp.add(5,'transmission','2026-04-04') $$,'42501',null,'Lecteur sans écriture');
select pg_temp.actor(4);
select is((select count(*) from patrimony_inventory_follow_up),0::bigint,'Historique invisible au tiers');
reset role;
select is((select jsonb_agg(snapshot->'value' order by version_number) from public.patrimony_inventory_versions
 where inventory_id='d17f0000-0000-4000-8200-000000000001'),'[100,200]'::jsonb,'Instantanés inchangés');
select is((select count(*) from jsonb_array_elements(billing_internal.dossier_erasure_inventory('d17f0000-0000-4000-8100-000000000001')->'objects') o
 where o->>'bucket'='inventory-follow-up'),1::bigint,'Fichier inclus dans l’inventaire d’effacement autorisé');
select * from finish();
rollback;
