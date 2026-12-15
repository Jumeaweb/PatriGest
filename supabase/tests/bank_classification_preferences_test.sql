begin;
create extension if not exists pgtap with schema extensions;
select extensions.plan(17);
insert into auth.users(id,aud,role,email,email_confirmed_at,raw_user_meta_data)
select id::uuid,'authenticated','authenticated',email,now(),jsonb_build_object('patrigest_registration_intent',mode)
from (values
 ('c6100000-0000-4000-8000-000000000001','bank-class-owner@example.test','autonomous'),
 ('c6100000-0000-4000-8000-000000000002','bank-class-other@example.test','autonomous'),
 ('c6100000-0000-4000-8000-000000000003','bank-class-manager@example.test','collaborator'),
 ('c6100000-0000-4000-8000-000000000004','bank-class-reader@example.test','collaborator'),
 ('c6100000-0000-4000-8000-000000000005','bank-class-admin@example.test','autonomous')
) v(id,email,mode);
update public.application_user_authorizations set status='active',account_mode=registration_intent,
  autonomous_registration_status=case when registration_intent='autonomous' then 'active' end
where user_id::text like 'c6100000-%';
insert into public.platform_administrators(user_id) values ('c6100000-0000-4000-8000-000000000005');
insert into public.protected_persons(id,owner_id,first_name,last_name) values
 ('c6200000-0000-4000-8000-000000000001','c6100000-0000-4000-8000-000000000001','Fictif','Classifications'),
 ('c6200000-0000-4000-8000-000000000002','c6100000-0000-4000-8000-000000000002','Fictif','Autre dossier');
insert into public.protected_person_access(protected_person_id,user_id,role,invited_by) values
 ('c6200000-0000-4000-8000-000000000001','c6100000-0000-4000-8000-000000000003','manager','c6100000-0000-4000-8000-000000000001'),
 ('c6200000-0000-4000-8000-000000000001','c6100000-0000-4000-8000-000000000004','read_only','c6100000-0000-4000-8000-000000000001');
select set_config('pat.category',(select id::text from public.categories where is_system and active and official_code is not null and usage='expense' and not requires_precision order by id limit 1),true);
select set_config('pat.precise',(select id::text from public.categories where is_system and active and official_code is not null and usage='expense' and requires_precision order by id limit 1),true);
select set_config('pat.income',(select id::text from public.categories where is_system and active and official_code is not null and usage='income' order by id limit 1),true);
select extensions.ok(not has_table_privilege('anon','public.bank_classification_preferences','select') and
  not has_function_privilege('anon','public.save_bank_classification_preference(uuid,uuid,text,text,uuid,integer)','execute'),'droits anonymes fermés');
set local role authenticated;
select set_config('request.jwt.claim.sub','c6100000-0000-4000-8000-000000000001',true);
select extensions.throws_ok($t$select public.save_bank_classification_preference('c6200000-0000-4000-8000-000000000001',current_setting('pat.income')::uuid,null,'DE98ZZZ09999999999')$t$,'22023',null,'sens incompatible');
select extensions.throws_ok($t$select public.save_bank_classification_preference('c6200000-0000-4000-8000-000000000001',current_setting('pat.precise')::uuid,null,'DE98ZZZ09999999999')$t$,'22023',null,'précision obligatoire');
select extensions.is((public.save_bank_classification_preference('c6200000-0000-4000-8000-000000000001',current_setting('pat.category')::uuid,null,'DE98ABC09999999999')).creditor_ics,'DE98ZZZ09999999999','identité normalisée et préférence créée');
select set_config('pat.pref',(select id::text from public.bank_classification_preferences),true);
select extensions.is((select count(*) from public.bank_label_preferences where protected_person_id='c6200000-0000-4000-8000-000000000001'),0::bigint,'indépendance du libellé');
select extensions.throws_ok($t$update public.bank_classification_preferences set revision=2$t$,'42501',null,'écriture directe refusée');
select set_config('request.jwt.claim.sub','c6100000-0000-4000-8000-000000000002',true);
select extensions.is((select count(*) from public.bank_classification_preferences),0::bigint,'autre dossier isolé');
select set_config('request.jwt.claim.sub','c6100000-0000-4000-8000-000000000004',true);
select extensions.is((select count(*) from public.bank_classification_preferences),0::bigint,'lecteur exclu');
select set_config('request.jwt.claim.sub','c6100000-0000-4000-8000-000000000005',true);
select extensions.is((select count(*) from public.bank_classification_preferences),0::bigint,'administrateur seul exclu');
select set_config('request.jwt.claim.sub','c6100000-0000-4000-8000-000000000003',true);
select extensions.is((public.save_bank_classification_preference('c6200000-0000-4000-8000-000000000001',current_setting('pat.precise')::uuid,'Précision fictive',null,current_setting('pat.pref')::uuid,1)).revision,2,'gestionnaire et révision');
select extensions.throws_ok($t$select public.delete_bank_classification_preference('c6200000-0000-4000-8000-000000000001',current_setting('pat.pref')::uuid,1)$t$,'40001',null,'révision obsolète refusée');
reset role;
select set_config('request.jwt.claim.sub','c6100000-0000-4000-8000-000000000001',true);
update public.protected_persons set status='archived',archived_at=now() where id='c6200000-0000-4000-8000-000000000001';
set local role authenticated;
select extensions.is((select classification_precision from public.bank_classification_preferences),'Précision fictive','lecture archivée');
select extensions.throws_ok($t$select public.delete_bank_classification_preference('c6200000-0000-4000-8000-000000000001',current_setting('pat.pref')::uuid,2)$t$,'55000',null,'écriture archivée refusée');
reset role;
update public.protected_persons set status='active',archived_at=null where id='c6200000-0000-4000-8000-000000000001';
set local role authenticated;
select extensions.lives_ok($t$select public.delete_bank_classification_preference('c6200000-0000-4000-8000-000000000001',current_setting('pat.pref')::uuid,2)$t$,'suppression explicite');
reset role;
select extensions.results_eq($t$select operation || ':' || revision from public.bank_classification_preference_events order by occurred_at$t$,
  array['create:1','update:2','delete:2'],'trace des écritures');
set local role authenticated;
select public.save_bank_classification_preference('c6200000-0000-4000-8000-000000000001',current_setting('pat.category')::uuid,null,'DE98ZZZ09999999999');
select set_config('request.jwt.claim.sub','c6100000-0000-4000-8000-000000000005',true);
select set_config('pat.erasure',public.authorize_dossier_erasure('c6200000-0000-4000-8000-000000000001','Fin de qualification locale')::text,true);
select extensions.ok(public.seal_dossier_erasure((current_setting('pat.erasure')::jsonb->>'job')::uuid,
  current_setting('pat.erasure')::jsonb->>'digest'),'effacement autorisé du dossier');
reset role;
select extensions.ok(not exists(select from public.bank_classification_preferences where protected_person_id='c6200000-0000-4000-8000-000000000001')
  and not exists(select from public.bank_classification_preference_events where protected_person_id='c6200000-0000-4000-8000-000000000001'),
  'préférences et traces effacées avec le dossier');
select * from extensions.finish();
rollback;
