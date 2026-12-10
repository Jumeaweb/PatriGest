begin;
create extension if not exists pgtap with schema extensions;
grant usage on schema extensions to supabase_auth_admin;
select extensions.no_plan();

insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
select id,'authenticated','authenticated',email,now(),'{}',jsonb_build_object('patrigest_registration_intent',mode)
from (values
 ('c1100000-0000-4000-8000-000000000001'::uuid,'pat-perso-admin@example.test','autonomous'),
 ('c1100000-0000-4000-8000-000000000002','pat-perso-owner@example.test','autonomous'),
 ('c1100000-0000-4000-8000-000000000003','pat-perso-other@example.test','autonomous'),
 ('c1100000-0000-4000-8000-000000000004','pat-perso-guest@example.test','collaborator'),
 ('c1100000-0000-4000-8000-000000000005','pat-perso-test@example.test','autonomous')
) v(id,email,mode);

insert into public.platform_administrators(user_id)
values('c1100000-0000-4000-8000-000000000001');
update public.application_user_authorizations
set status='active',account_mode=registration_intent,
  autonomous_registration_status=case when registration_intent='autonomous' then 'active' end
where user_id in ('c1100000-0000-4000-8000-000000000002','c1100000-0000-4000-8000-000000000003',
                   'c1100000-0000-4000-8000-000000000004','c1100000-0000-4000-8000-000000000005');

insert into public.billing_stripe_contexts(id,stripe_account_id,mode)
values('c1200000-0000-4000-8000-000000000001','acct_privateFixture','test');
insert into billing_internal.checkout_test_accounts(context_id,owner_id)
values('c1200000-0000-4000-8000-000000000001','c1100000-0000-4000-8000-000000000005');
select extensions.ok(not public.has_application_business_access('c1100000-0000-4000-8000-000000000005'),
 'un ancien compte de recette Stripe Test ne reçoit pas de droits privés');
select extensions.ok(not public.start_account_trial_if_eligible('c1100000-0000-4000-8000-000000000002'),
 'aucun essai ne démarre');
select extensions.ok(billing_internal.test_checkout_context('c1100000-0000-4000-8000-000000000005','acct_privateFixture') is null,
 'l’ancien Checkout Test est fermé malgré l’inscription nominative');
select extensions.ok(not has_function_privilege('authenticated','public.complete_own_autonomous_trial_registration()','execute')
 and not has_function_privilege('service_role','public.claim_sealed_lifecycle_erasure(uuid)','execute'),
 'les RPC d’essai et d’effacement ne peuvent plus être utilisées par les anciens appelants');
select extensions.throws_ok($t$update public.billing_runtime_config set stripe_sales_enabled=true$t$,
 '23514',null,'le verrou commercial ne peut pas être réactivé par une simple mise à jour');

set local role supabase_auth_admin;
select extensions.throws_ok($t$insert into auth.users(id,aud,role,email,raw_user_meta_data)
values('c1100000-0000-4000-8000-000000000006','authenticated','authenticated','pat-perso-new@example.test','{}')$t$,
 '42501','Une invitation privée valide est requise.','une inscription directe non invitée est refusée par PostgreSQL');
reset role;

set local role authenticated;
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000002',true);
select extensions.throws_ok($t$insert into public.account_requests(email,first_name,last_name)
values('pat-perso-new@example.test','Fictif','Autonome')$t$,'42501',null,'une demande publique directe est refusée');
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000001',true);
select extensions.lives_ok($t$insert into public.account_requests(email,first_name,last_name,status,reviewed_by,reviewed_at,private_invitation,invitation_token_hash,invitation_expires_at)
values('pat-perso-new@example.test','Fictif','Autonome','approved',auth.uid(),now(),true,repeat('b',64),now()+interval '1 day')$t$,
 'un administrateur peut émettre une invitation privée');
reset role;
set local role supabase_auth_admin;
select extensions.throws_ok($t$insert into auth.users(id,aud,role,email,raw_user_meta_data)
values('c1100000-0000-4000-8000-000000000006','authenticated','authenticated','pat-perso-wrong@example.test',
jsonb_build_object('patrigest_registration_intent','autonomous','patrigest_signup_proof',repeat('b',64)))$t$,
 '42501','Une invitation privée valide est requise.','le lien ne fonctionne pas avec une autre adresse');
insert into auth.users(id,aud,role,email,raw_user_meta_data)
values('c1100000-0000-4000-8000-000000000006','authenticated','authenticated','pat-perso-new@example.test',
jsonb_build_object('patrigest_registration_intent','autonomous','patrigest_signup_proof',repeat('b',64)));
select extensions.throws_ok($t$insert into auth.users(id,aud,role,email,raw_user_meta_data)
values('c1100000-0000-4000-8000-000000000007','authenticated','authenticated','pat-perso-new@example.test',
jsonb_build_object('patrigest_registration_intent','autonomous','patrigest_signup_proof',repeat('b',64)))$t$,
 '42501','Une invitation privée valide est requise.','le lien a été consommé atomiquement');
reset role;
select extensions.ok(not public.has_application_business_access('c1100000-0000-4000-8000-000000000006'),
 'la création Auth ne donne aucun droit métier');
select extensions.ok(not (select raw_user_meta_data ? 'patrigest_signup_proof' from auth.users where id='c1100000-0000-4000-8000-000000000006'),
 'la preuve ne persiste pas dans les métadonnées Auth');

set local role authenticated;
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000002',true);
select extensions.is(public.get_private_application_access(),'active','un autonome confirmé et autorisé accède sans essai');
select extensions.throws_ok($t$select public.set_private_account_suspension('c1100000-0000-4000-8000-000000000003',true,'motif test')$t$,
 '42501','Accès administrateur requis.','un utilisateur ordinaire ne peut pas suspendre un autre compte');
select extensions.lives_ok($t$insert into public.protected_persons(id,owner_id,first_name,last_name)
select ('c1300000-0000-4000-8000-00000000000'||n)::uuid,auth.uid(),'Fictif','Dossier '||n from generate_series(1,3) n$t$,
 'la création de trois dossiers actifs entraîne zéro blocage commercial');
select extensions.is((select count(*) from public.protected_persons where owner_id=auth.uid()),3::bigint,'les trois dossiers sont visibles');
reset role;

insert into public.protected_person_invitations(protected_person_id,email,role,token_hash,expires_at,invited_by)
values('c1300000-0000-4000-8000-000000000001','pat-perso-newguest@example.test','manager',repeat('c',64),now()+interval '1 day',
 'c1100000-0000-4000-8000-000000000002');
set local role supabase_auth_admin;
select extensions.lives_ok($t$insert into auth.users(id,aud,role,email,raw_user_meta_data)
values('c1100000-0000-4000-8000-000000000008','authenticated','authenticated','pat-perso-newguest@example.test',
jsonb_build_object('patrigest_registration_intent','collaborator','patrigest_signup_proof',repeat('c',64)))$t$,
 'une invitation à un dossier reste utilisable par le nouveau collaborateur');
reset role;
update auth.users set email_confirmed_at=now() where id='c1100000-0000-4000-8000-000000000008';
set local role authenticated;
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000008',true);
select set_config('request.jwt.claims','{"sub":"c1100000-0000-4000-8000-000000000008","email":"pat-perso-newguest@example.test"}',true);
select extensions.is(public.get_private_application_access(),'pending','le collaborateur doit encore accepter explicitement le partage');
select extensions.lives_ok($t$select public.accept_protected_person_invitation(repeat('c',64))$t$,'le collaborateur peut accepter l’invitation confirmée');
select extensions.ok(public.can_manage_protected_person('c1300000-0000-4000-8000-000000000001'),'le rôle gestionnaire attribué par le partage est conservé');
select set_config('request.jwt.claims','{}',true);
reset role;

insert into public.protected_person_access(protected_person_id,user_id,role,invited_by)
values ('c1300000-0000-4000-8000-000000000001','c1100000-0000-4000-8000-000000000004','read_only','c1100000-0000-4000-8000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000003',true);
select extensions.ok(not public.can_read_protected_person('c1300000-0000-4000-8000-000000000001'),
 'un autre autonome ne lit pas le dossier');
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000004',true);
select extensions.ok(public.can_read_protected_person('c1300000-0000-4000-8000-000000000001')
 and not public.can_manage_protected_person('c1300000-0000-4000-8000-000000000001'),
 'une invitation acceptée en lecture conserve les restrictions d’écriture');
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000002',true);
select extensions.ok((select can_generate and can_finalize and can_print from public.get_management_report_commercial_capabilities('c1300000-0000-4000-8000-000000000001')),
 'le propriétaire peut générer, finaliser et imprimer sans abonnement');
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000001',true);
select extensions.throws_ok($t$select public.review_application_user_registration('c1100000-0000-4000-8000-000000000006','active')$t$,
 '42501','Ce compte ne peut pas être activé.','la confirmation e-mail est obligatoire avant activation');
select extensions.throws_ok($t$select public.set_private_account_suspension('c1100000-0000-4000-8000-000000000002',true,'  ')$t$,
 '22023','Un motif est obligatoire.','un motif non vide est obligatoire');
select public.set_private_account_suspension('c1100000-0000-4000-8000-000000000002',true,'Première décision fictive');
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000002',true);
select extensions.is(public.get_private_application_access(),'suspended','la suspension administrative est visible');
select extensions.is((select count(*) from public.protected_persons where owner_id=auth.uid()),0::bigint,'RLS refuse la lecture après suspension');
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000001',true);
select public.set_private_account_suspension('c1100000-0000-4000-8000-000000000002',false,'Rétablissement fictif');
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000002',true);
select extensions.is(public.get_private_application_access(),'active','le rétablissement restaure les accès existants');
reset role;

update auth.users set email_confirmed_at=now() where id='c1100000-0000-4000-8000-000000000006';
set local role authenticated;
select set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000001',true);
select extensions.is(public.review_application_user_registration('c1100000-0000-4000-8000-000000000006','active'),
 'active','une activation administrative confirmée ne nécessite aucun essai');
reset role;
select extensions.is((select count(*) from billing_internal.private_account_access_events where user_id='c1100000-0000-4000-8000-000000000002'),
 2::bigint,'suspension et rétablissement sont tous deux tracés');
select * from extensions.finish();
rollback;
