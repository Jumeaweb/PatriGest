begin;
create extension if not exists pgtap with schema extensions;
select extensions.plan(12);
insert into auth.users(id,aud,role,email,email_confirmed_at,raw_user_meta_data)
select id::uuid,'authenticated','authenticated',email,now(),jsonb_build_object('patrigest_registration_intent',mode)
from (values
 ('c6100000-0000-4000-8000-000000000001','bank-name-owner@example.test','autonomous'),
 ('c6100000-0000-4000-8000-000000000002','bank-name-other@example.test','autonomous'),
 ('c6100000-0000-4000-8000-000000000004','bank-name-reader@example.test','collaborator')
) v(id,email,mode);
update public.application_user_authorizations set status='active',account_mode=registration_intent,
  autonomous_registration_status=case when registration_intent='autonomous' then 'active' end
where user_id::text like 'c6100000-%';
insert into public.protected_persons(id,owner_id,first_name,last_name) values
 ('c6200000-0000-4000-8000-000000000001','c6100000-0000-4000-8000-000000000001','Fictif','Nom du créancier');
insert into public.protected_person_access(protected_person_id,user_id,role,invited_by) values
 ('c6200000-0000-4000-8000-000000000001','c6100000-0000-4000-8000-000000000004','read_only','c6100000-0000-4000-8000-000000000001');
select set_config('pat.category',(select id::text from public.categories where is_system and active and official_code is not null and usage='expense' and not requires_precision order by id limit 1),true);
select set_config('pat.precise',(select id::text from public.categories where is_system and active and official_code is not null and usage='expense' and requires_precision order by id limit 1),true);
select extensions.ok(not has_function_privilege('anon','public.save_bank_label_preference_with_creditor_name(uuid,text,text,text,uuid,integer)','execute')
  and not has_function_privilege('service_role','public.save_bank_classification_preference_with_creditor_name(uuid,uuid,text,text,text,uuid,integer)','execute'),'RPC limitées à authenticated');
set local role authenticated;
select set_config('request.jwt.claim.sub','c6100000-0000-4000-8000-000000000001',true);
select extensions.is((public.save_bank_label_preference('c6200000-0000-4000-8000-000000000001','Libellé historique','DE98ZZZ09999999999')).creditor_name,null,'une ancienne préférence reste sans nom');
select set_config('pat.lp',(select id::text from public.bank_label_preferences where protected_person_id='c6200000-0000-4000-8000-000000000001'),true);
select extensions.is((public.save_bank_label_preference_with_creditor_name('c6200000-0000-4000-8000-000000000001','Libellé historique','Atelier des Planètes',null,current_setting('pat.lp')::uuid,1)).creditor_name,'Atelier des Planètes','nom ajouté sur mémorisation explicite');
select extensions.is((public.save_bank_classification_preference_with_creditor_name('c6200000-0000-4000-8000-000000000001',current_setting('pat.precise')::uuid,'Atelier des Planètes','Précision fictive','DE98ZZZ09999999999')).creditor_name,'Atelier des Planètes','nom associé à la classification');
select set_config('pat.cp',(select id::text from public.bank_classification_preferences where protected_person_id='c6200000-0000-4000-8000-000000000001'),true);
select extensions.is((public.save_bank_label_preference_with_creditor_name('c6200000-0000-4000-8000-000000000001','Libellé ponctuel',null,null,current_setting('pat.lp')::uuid,2)).creditor_name,'Atelier des Planètes','édition sans nom préserve le nom');
select extensions.throws_ok($t$select public.save_bank_classification_preference_with_creditor_name('c6200000-0000-4000-8000-000000000001',current_setting('pat.category')::uuid,'Autre Nom',null,null,current_setting('pat.cp')::uuid,2)$t$,'40001',null,'révision obsolète refusée');
select extensions.throws_ok($t$select public.save_bank_classification_preference_with_creditor_name('c6200000-0000-4000-8000-000000000001',current_setting('pat.category')::uuid,'123',null,null,current_setting('pat.cp')::uuid,1)$t$,'23514',null,'nom invalide refusé');
select extensions.is((select revision from public.bank_classification_preferences where id=current_setting('pat.cp')::uuid),1,'refus atomique, révision intacte');
select extensions.is((select classification_precision from public.bank_classification_preferences where id=current_setting('pat.cp')::uuid),'Précision fictive','libellé et classification indépendants');
select set_config('request.jwt.claim.sub','c6100000-0000-4000-8000-000000000004',true);
select extensions.throws_ok($t$select public.save_bank_label_preference_with_creditor_name('c6200000-0000-4000-8000-000000000001','Essai','Atelier des Planètes','DE98ZZZ09999999999')$t$,'42501',null,'lecteur exclu');
select set_config('request.jwt.claim.sub','c6100000-0000-4000-8000-000000000002',true);
select extensions.is((select count(*) from public.bank_label_preferences where protected_person_id='c6200000-0000-4000-8000-000000000001'),0::bigint,'nom isolé par dossier');
reset role;
select extensions.is((select count(*) from public.bank_classification_preference_events where preference_id=current_setting('pat.cp')::uuid),1::bigint,'trace unique, écriture invalide annulée');
select * from extensions.finish();
rollback;
