begin;

create extension if not exists pgtap with schema extensions;
select extensions.plan(11);

select extensions.ok(
  not has_table_privilege('authenticated','public.expense_proof_uploads','SELECT')
  and not has_table_privilege('authenticated','public.expense_proof_uploads','UPDATE'),
  'le brouillon ne peut être lu ni modifié directement');
select extensions.ok(
  not has_function_privilege('authenticated','public.attest_expense_proof_upload(uuid,uuid,uuid,text,text,bigint,text)','EXECUTE')
  and not has_function_privilege('anon','public.attest_expense_proof_upload(uuid,uuid,uuid,text,text,bigint,text)','EXECUTE')
  and has_function_privilege('service_role','public.attest_expense_proof_upload(uuid,uuid,uuid,text,text,bigint,text)','EXECUTE'),
  'seule la session serveur atteste les octets');
select extensions.ok(not has_function_privilege('authenticated',
  'public.create_financial_transaction_at_id(uuid,uuid,date,text,text,numeric,uuid,uuid,text,text,uuid,uuid)','EXECUTE'),
  'le chemin interne de création reste privé');

insert into auth.users(instance_id,id,aud,role,email,encrypted_password,email_confirmed_at,
  raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
values ('00000000-0000-0000-0000-000000000000','e0120000-0000-4000-8000-000000000001',
  'authenticated','authenticated','expense-proof-local@example.test','test',now(),'{}','{}',now(),now());
update public.application_user_authorizations set status='active',status_changed_at=now(),
  registration_intent='autonomous',account_mode='autonomous'
where user_id='e0120000-0000-4000-8000-000000000001';
insert into public.protected_persons(id,owner_id,first_name,last_name)
values ('e0120000-0000-4000-8100-000000000001','e0120000-0000-4000-8000-000000000001','Fixture','Dépense');
insert into public.financial_accounts(id,protected_person_id,account_type,institution_name,account_name,initial_balance,initial_balance_date)
values ('e0120000-0000-4000-8300-000000000001','e0120000-0000-4000-8100-000000000001','checking','Fixture','Transport',0,'2026-01-01');

set local role authenticated;
select set_config('request.jwt.claim.sub','e0120000-0000-4000-8000-000000000001',true);
select set_config('test.expense_proof_draft', public.reserve_expense_proof_upload(
  'e0120000-0000-4000-8100-000000000001','e0120000-0000-4000-8600-000000000001',
  '{"financialAccountId":"e0120000-0000-4000-8300-000000000001","transactionDate":"2026-09-15","label":"Transport","amount":42}'::jsonb,
  'application/pdf',10,repeat('e',64))::text,true);
select extensions.is((select count(*) from public.transactions where financial_account_id='e0120000-0000-4000-8300-000000000001'),
  0::bigint,'réserver laisse le journal vide');
select extensions.throws_ok($$select public.publish_expense_proof_upload('e0120000-0000-4000-8100-000000000001',
  (current_setting('test.expense_proof_draft')::jsonb->>'reservationId')::uuid)$$,
  '55000','Le justificatif a expiré ou n’a pas été vérifié.',
  'la publication ne peut précéder la vérification');
reset role;

insert into storage.objects(id,bucket_id,name,owner_id,metadata,user_metadata,version)
values ('e0120000-0000-4000-8700-000000000001','transaction-proofs',
  current_setting('test.expense_proof_draft')::jsonb->>'storagePath','e0120000-0000-4000-8000-000000000001',
  '{"size":10,"mimetype":"application/pdf"}',jsonb_build_object('sha256',repeat('e',64)),'fixture-v1');
set local role service_role;
select extensions.ok(public.attest_expense_proof_upload((current_setting('test.expense_proof_draft')::jsonb->>'reservationId')::uuid,
  'e0120000-0000-4000-8000-000000000001','e0120000-0000-4000-8700-000000000001','fixture-v1','application/pdf',10,repeat('e',64)),
  'le rôle serveur peut attester le candidat de la fixture');
reset role;

insert into public.management_periods(id,protected_person_id,start_date,end_date,status,closed_at)
values ('e0120000-0000-4000-8500-000000000001','e0120000-0000-4000-8100-000000000001','2026-09-01','2026-09-30','closed',now());
set local role authenticated;
select extensions.throws_like($$select public.publish_expense_proof_upload('e0120000-0000-4000-8100-000000000001',
  (current_setting('test.expense_proof_draft')::jsonb->>'reservationId')::uuid)$$,
  '%exercice clôturé%','la clôture intervenue après réservation bloque la publication');
select extensions.is((select count(*) from public.transactions where financial_account_id='e0120000-0000-4000-8300-000000000001'),
  0::bigint,'le refus après attestation ne produit aucune opération');
reset role;
delete from public.management_periods where id='e0120000-0000-4000-8500-000000000001';

set local role authenticated;
select extensions.is((public.publish_expense_proof_upload('e0120000-0000-4000-8100-000000000001',
  (current_setting('test.expense_proof_draft')::jsonb->>'reservationId')::uuid)->>'published'),
  'true','la publication autorisée confirme la dépense et le document');
select extensions.is((public.publish_expense_proof_upload('e0120000-0000-4000-8100-000000000001',
  (current_setting('test.expense_proof_draft')::jsonb->>'reservationId')::uuid)->>'published'),
  'true','le rejeu de la même publication confirme le résultat');
reset role;
select extensions.is((select count(*) from public.transactions t join public.transaction_documents d on d.transaction_id=t.id
  where t.financial_account_id='e0120000-0000-4000-8300-000000000001' and t.amount=42),
  1::bigint,'le journal et la référence documentaire contiennent une seule opération complète');

select * from extensions.finish();
rollback;
