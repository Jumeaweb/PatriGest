begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_user_meta_data)
select id::uuid,'authenticated','authenticated',email,now(),jsonb_build_object('patrigest_registration_intent',mode)
from (values
 ('c5100000-0000-4000-8000-000000000001','bank-label-owner@example.test','autonomous'),
 ('c5100000-0000-4000-8000-000000000002','bank-label-other@example.test','autonomous'),
 ('c5100000-0000-4000-8000-000000000003','bank-label-manager@example.test','collaborator'),
 ('c5100000-0000-4000-8000-000000000004','bank-label-reader@example.test','collaborator'),
 ('c5100000-0000-4000-8000-000000000005','bank-label-admin@example.test','autonomous')
) v(id,email,mode);

update public.application_user_authorizations set status='active',account_mode=registration_intent,
  autonomous_registration_status=case when registration_intent='autonomous' then 'active' end
where user_id::text like 'c5100000-%';
insert into public.platform_administrators(user_id) values ('c5100000-0000-4000-8000-000000000005');
insert into public.protected_persons(id,owner_id,first_name,last_name) values
 ('c5200000-0000-4000-8000-000000000001','c5100000-0000-4000-8000-000000000001','Fictif','Libelles'),
 ('c5200000-0000-4000-8000-000000000002','c5100000-0000-4000-8000-000000000002','Fictif','Autre dossier');
insert into public.protected_person_access(protected_person_id,user_id,role,invited_by) values
 ('c5200000-0000-4000-8000-000000000001','c5100000-0000-4000-8000-000000000003','manager','c5100000-0000-4000-8000-000000000001'),
 ('c5200000-0000-4000-8000-000000000001','c5100000-0000-4000-8000-000000000004','read_only','c5100000-0000-4000-8000-000000000001');

select extensions.ok(not has_table_privilege('anon','public.bank_label_preferences','select'), 'aucune lecture anonyme');
select extensions.ok(not has_function_privilege('anon','public.save_bank_label_preference(uuid,text,text,uuid,integer)','execute'), 'aucune écriture anonyme');
select extensions.ok(not has_function_privilege('service_role','public.delete_bank_label_preference(uuid,uuid,integer)','execute'), 'aucun contournement par la clé de service');

set local role authenticated;
select set_config('request.jwt.claim.sub','c5100000-0000-4000-8000-000000000001',true);
select extensions.throws_ok($t$select public.save_bank_label_preference('c5200000-0000-4000-8000-000000000001','Invalide','DE97ZZZ09999999999')$t$,'22023',null,'contrôle MOD 97');
select extensions.throws_ok($t$select public.save_bank_label_preference('c5200000-0000-4000-8000-000000000001',repeat('x',161),'DE98ZZZ09999999999')$t$,'22023',null,'le libellé est borné');
select extensions.is((public.save_bank_label_preference('c5200000-0000-4000-8000-000000000001',' Assurance fictive ','de98 abc 09999999999')).creditor_ics,
  'DE98ZZZ09999999999','le propriétaire crée et normalise la préférence');
select set_config('pat_test.preference',(select id::text from public.bank_label_preferences),true);
select extensions.throws_ok($t$select public.save_bank_label_preference('c5200000-0000-4000-8000-000000000001','Autre','DE98ZZZ09999999999')$t$,'40001',null,'unicité sans écrasement');
select extensions.throws_ok($t$update public.bank_label_preferences set label='Direct'$t$,'42501',null,'aucune mise à jour directe');
select extensions.throws_ok($t$select * from public.bank_label_preference_events$t$,'42501',null,'audit inaccessible à un client ordinaire');

reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub','c5100000-0000-4000-8000-000000000001',true);
select extensions.is((select label from public.bank_label_preferences),'Assurance fictive','préférence retrouvée après renouvellement du contexte client');

select set_config('request.jwt.claim.sub','c5100000-0000-4000-8000-000000000002',true);
select extensions.is((select count(*) from public.bank_label_preferences),0::bigint,'isolation entre propriétaires');
select extensions.throws_ok($t$select public.save_bank_label_preference('c5200000-0000-4000-8000-000000000002','Tiers',null,current_setting('pat_test.preference')::uuid,1)$t$,'40001',null,'un identifiant connu ne permet pas de modifier un autre dossier');
select extensions.lives_ok($t$select public.save_bank_label_preference('c5200000-0000-4000-8000-000000000002','Autre dossier','DE98ZZZ09999999999')$t$,'le même créancier peut être enregistré séparément');
select set_config('request.jwt.claim.sub','c5100000-0000-4000-8000-000000000004',true);
select extensions.is((select count(*) from public.bank_label_preferences),0::bigint,'le lecteur ne consulte pas les préférences');
select extensions.throws_ok($t$select public.delete_bank_label_preference('c5200000-0000-4000-8000-000000000001',current_setting('pat_test.preference')::uuid,1)$t$,'42501',null,'le lecteur ne peut pas supprimer');
select set_config('request.jwt.claim.sub','c5100000-0000-4000-8000-000000000005',true);
select extensions.is((select count(*) from public.bank_label_preferences),0::bigint,'le rôle administrateur seul ne donne pas accès');

select set_config('request.jwt.claim.sub','c5100000-0000-4000-8000-000000000003',true);
select extensions.is((select count(*) from public.bank_label_preferences),1::bigint,'le gestionnaire ne voit que son dossier partagé');
select extensions.is((public.save_bank_label_preference('c5200000-0000-4000-8000-000000000001','Contrat fictif',null,current_setting('pat_test.preference')::uuid,1)).revision,2,'le gestionnaire modifie le libellé');
select extensions.throws_ok($t$select public.delete_bank_label_preference('c5200000-0000-4000-8000-000000000001',current_setting('pat_test.preference')::uuid,1)$t$,'40001',null,'une suppression concurrente obsolète est refusée');
select extensions.throws_ok($t$select public.save_bank_label_preference('c5200000-0000-4000-8000-000000000001','Obsolète',null,current_setting('pat_test.preference')::uuid,1)$t$,'40001',null,'une modification concurrente obsolète est refusée');

reset role;
select set_config('request.jwt.claim.sub','c5100000-0000-4000-8000-000000000001',true);
update public.protected_persons set status='archived',archived_at=now() where id='c5200000-0000-4000-8000-000000000001';
set local role authenticated;
select set_config('request.jwt.claim.sub','c5100000-0000-4000-8000-000000000003',true);
select extensions.is((select label from public.bank_label_preferences),'Contrat fictif','préférence archivée consultable');
select extensions.throws_ok($t$select public.delete_bank_label_preference('c5200000-0000-4000-8000-000000000001',current_setting('pat_test.preference')::uuid,2)$t$,'55000',null,'dossier archivé non modifiable');

reset role;
select set_config('request.jwt.claim.sub','c5100000-0000-4000-8000-000000000001',true);
update public.protected_persons set status='active',archived_at=null where id='c5200000-0000-4000-8000-000000000001';
set local role authenticated;
select set_config('request.jwt.claim.sub','c5100000-0000-4000-8000-000000000003',true);
select extensions.lives_ok($t$select public.delete_bank_label_preference('c5200000-0000-4000-8000-000000000001',current_setting('pat_test.preference')::uuid,2)$t$,'le gestionnaire retire la préférence');
select extensions.is((select count(*) from public.bank_label_preferences),0::bigint,'la préférence supprimée ne revient pas');
reset role;

select extensions.results_eq(
  $t$select operation || ':' || revision from public.bank_label_preference_events where preference_id=current_setting('pat_test.preference')::uuid order by occurred_at$t$,
  array['create:1','update:2','delete:2'],'audit exact des seules écritures abouties');
select extensions.ok(exists(select 1 from public.bank_label_preference_events where preference_id=current_setting('pat_test.preference')::uuid
 and actor_id='c5100000-0000-4000-8000-000000000003' and operation='delete'),'acteur de la suppression traçable');


set local role authenticated;
select extensions.lives_ok($t$select public.save_bank_label_preference('c5200000-0000-4000-8000-000000000001','À effacer avec le dossier','DE98ZZZ09999999999')$t$,'préférence active avant effacement');
select set_config('request.jwt.claim.sub','c5100000-0000-4000-8000-000000000005',true);
select set_config('pat_test.authorization',public.authorize_dossier_erasure('c5200000-0000-4000-8000-000000000001','Fin de qualification locale')::text,true);
select extensions.ok(public.seal_dossier_erasure((current_setting('pat_test.authorization')::jsonb->>'job')::uuid,
  current_setting('pat_test.authorization')::jsonb->>'digest'),'effacement autorisé du dossier fictif');
reset role;
select extensions.is((select count(*) from public.bank_label_preferences where protected_person_id='c5200000-0000-4000-8000-000000000001'),0::bigint,'préférences du dossier effacées');
select extensions.is((select count(*) from public.bank_label_preference_events where protected_person_id='c5200000-0000-4000-8000-000000000001'),0::bigint,'traces du dossier effacées');
select extensions.is((select label from public.bank_label_preferences where protected_person_id='c5200000-0000-4000-8000-000000000002'),'Autre dossier','préférence du tiers préservée');
select * from extensions.finish();
rollback;
