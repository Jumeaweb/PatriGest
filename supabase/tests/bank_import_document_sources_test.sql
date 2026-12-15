begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

create function pg_temp.d5_id(label text) returns uuid language sql immutable as $$
  select md5('bank-import-d5b:' || label)::uuid
$$;
create function pg_temp.as_d5(label text) returns text language sql as $$
  select set_config('request.jwt.claim.sub',pg_temp.d5_id(label)::text,true)
$$;
create function pg_temp.d5_path(label text, account text default 'account', dossier text default 'person')
returns text language sql as $$
  select 'protected-persons/' || pg_temp.d5_id(dossier) || '/accounts/' || pg_temp.d5_id(account)
    || '/statements/' || pg_temp.d5_id(label) || '/statement'
$$;
insert into auth.users(id,aud,role,email,email_confirmed_at,raw_user_meta_data)
select pg_temp.d5_id(name),'authenticated','authenticated','d5b-'||name||'@example.test',now(),
  jsonb_build_object('patrigest_registration_intent',case when name='reader' then 'collaborator' else 'autonomous' end)
from unnest(array['owner','other','reader','admin']) name;
update public.application_user_authorizations set status='active',
  account_mode='autonomous',autonomous_registration_status='active'
where user_id in (pg_temp.d5_id('owner'),pg_temp.d5_id('other'));
update public.application_user_authorizations set status='active',account_mode='collaborator'
where user_id=pg_temp.d5_id('reader');
insert into public.platform_administrators(user_id) values (pg_temp.d5_id('admin'));

insert into public.protected_persons(id,owner_id,first_name,last_name)
values (pg_temp.d5_id('person'),pg_temp.d5_id('owner'),'Fictif','Source'),
       (pg_temp.d5_id('other-person'),pg_temp.d5_id('other'),'Fictif','Tiers');
insert into public.protected_person_access(protected_person_id,user_id,role,invited_by)
values (pg_temp.d5_id('person'),pg_temp.d5_id('reader'),'read_only',pg_temp.d5_id('owner'));
insert into public.financial_accounts(id,protected_person_id,account_name,account_type,institution_name,account_reference,initial_balance,initial_balance_date)
select pg_temp.d5_id(a),pg_temp.d5_id(p),a,'checking','SG','00000000001',10,'2025-01-01'
from (values ('account','person'),('same-dossier-account','person'),('other-account','other-person')) f(a,p);

create function pg_temp.d5_statement(label text, start_date date, end_date date,
  sha text, account text default 'account', dossier text default 'person', actor text default 'owner')
returns void language plpgsql as $$
declare version_id uuid;
begin
  insert into public.bank_statements(id,financial_account_id,statement_start_date,statement_end_date,statement_balance,
    storage_path,original_file_name,mime_type,file_size,created_by)
  values(pg_temp.d5_id(label),pg_temp.d5_id(account),start_date,end_date,10,pg_temp.d5_path(label,account,dossier),
    'fixture.pdf','application/pdf',100,pg_temp.d5_id(actor));
  insert into storage.objects(id,bucket_id,name,version,metadata)
  values(pg_temp.d5_id(label||'-object'),'bank-statements',pg_temp.d5_path(label,account,dossier),
    'd5b-fixture','{"size":100,"mimetype":"application/pdf"}');
  if sha is not null then
    select version.id into version_id from public.bank_statement_document_versions version
      where version.bank_statement_id=pg_temp.d5_id(label);
    perform public.verify_bank_statement_document_version_integrity(version_id,pg_temp.d5_id(label||'-object'),'d5b-fixture',repeat(sha,64));
  end if;
end;
$$;
select pg_temp.d5_statement('original','2025-03-01','2025-03-31','a');
select pg_temp.d5_statement('duplicate','2025-04-01','2025-04-30','a');
select pg_temp.d5_statement('mismatch','2025-05-01','2025-05-31','b');
select pg_temp.d5_statement('pending','2025-06-01','2025-06-30',null);
select pg_temp.d5_statement('own-other','2025-03-01','2025-03-31','a','same-dossier-account');
select pg_temp.d5_statement('foreign','2025-03-01','2025-03-31','a','other-account','other-person','other');

create function pg_temp.d5_version(label text) returns uuid language sql stable as $$
  select version_id from public.bank_statement_active_document_versions where bank_statement_id=pg_temp.d5_id(label)
$$;
create function pg_temp.d5_line(slot int, mode text, candidates jsonb default '[]')
returns jsonb language sql as $$
  select jsonb_build_object('key','p:1:'||slot||':120','source',jsonb_build_array('2025-03-20','2025-03-20',100,'debit','Source identique',null),
    'position',1000001+slot*2,'mode',mode,'verified',true,'date','2025-03-20','valueDate','2025-03-20','direction','debit','cents',100,
    'label','Gestion personnalisée','distinct',jsonb_array_length(candidates)>0,'candidates',candidates,
    'existing',null,'category',null,'precision',null);
$$;
create function pg_temp.d5_import(req text, rows jsonb)
returns jsonb language sql as $$
  select public.confirm_bank_import(pg_temp.d5_id('person'),pg_temp.d5_id('account'),
    jsonb_build_object('requestId',pg_temp.d5_id(req),'confirmed',true,'sha256',repeat('a',64),'accountType','current',
    'accountReference','00000000001','start','2025-03-01','end','2025-03-31','opening',1000,
    'closing',800,'debit',200,'credit',0,'checkpoints','[]'::jsonb,'rows',rows));
$$;
create temp table d5_keys(key text primary key, id uuid);
insert into d5_keys select label,pg_temp.d5_version(label)
from unnest(array['original','duplicate','mismatch','pending','own-other','foreign']) label;
grant select on d5_keys to authenticated;
create function pg_temp.d5_link(label text, version_label text default null)
returns jsonb language sql as $$
  select public.link_bank_import_document(pg_temp.d5_id('person'),pg_temp.d5_id('account'),
    (select id from d5_keys where key='manifest'),pg_temp.d5_id(label),
    (select id from d5_keys where key=coalesce(version_label,label)))
$$;
create temp table d5_candidate(id uuid,storage_path text,state text);
grant select,insert on d5_candidate to authenticated;
create temp table d5_job(payload jsonb);
grant select,insert on d5_job to authenticated, service_role;
do $$ begin execute format('grant usage on schema %s to authenticated, service_role',pg_my_temp_schema()::regnamespace); end $$;

set local role authenticated;
select pg_temp.as_d5('owner');
select extensions.is(pg_temp.d5_import('first',jsonb_build_array(pg_temp.d5_line(10,'import'),pg_temp.d5_line(20,'omit')))->>'count','1',
  'D4 enregistre le lot partiel sans document');
reset role;
insert into d5_keys select 'manifest',id from public.bank_import_manifests where financial_account_id=pg_temp.d5_id('account');
insert into d5_keys select 'prior-transaction',transaction_id from public.bank_import_occurrences
  where manifest_id=(select id from d5_keys where key='manifest');

-- End of shared fictitious fixture.
select extensions.is((select count(*) from public.bank_import_document_sources),0::bigint,'aucune liaison rétroactive');
select extensions.ok(not has_table_privilege('authenticated','public.bank_import_document_sources','insert')
  and not has_table_privilege('service_role','public.bank_import_document_sources','delete')
  and not has_function_privilege('anon','public.link_bank_import_document(uuid,uuid,uuid,uuid,uuid)','execute')
  and not has_function_privilege('service_role','public.link_bank_import_document(uuid,uuid,uuid,uuid,uuid)','execute'),
  'écritures directes, anonyme et rôle de service exclus');
set local role authenticated;
select pg_temp.as_d5('other');
select extensions.throws_ok($t$select pg_temp.d5_link('original')$t$,'42501',null,'tiers refusé');
select pg_temp.as_d5('reader');
select extensions.throws_ok($t$select pg_temp.d5_link('original')$t$,'42501',null,'lecteur refusé en écriture');
select pg_temp.as_d5('owner');
select extensions.throws_ok($t$select pg_temp.d5_link('own-other')$t$,'42501',null,'autre compte du même dossier refusé');
select extensions.throws_ok($t$select pg_temp.d5_link('foreign')$t$,'42501',null,'autre dossier refusé');
select extensions.throws_ok($t$select pg_temp.d5_link('original','duplicate')$t$,'42501',null,'version d’une autre fiche refusée');
select extensions.throws_ok($t$select pg_temp.d5_link('mismatch')$t$,'55000',null,'empreinte différente refusée');
select extensions.throws_ok($t$select pg_temp.d5_link('pending')$t$,'55000',null,'empreinte non vérifiée refusée');
reset role;

update public.protected_persons set status='archived',archived_at=now() where id=pg_temp.d5_id('person');
set local role authenticated;
select extensions.throws_ok($t$select pg_temp.d5_link('original')$t$,'42501',null,'dossier archivé refusé');
reset role;
update public.protected_persons set status='active',archived_at=null where id=pg_temp.d5_id('person');
update public.financial_accounts set status='closed',closing_date='2025-03-31' where id=pg_temp.d5_id('account');
set local role authenticated;
select extensions.throws_ok($t$select pg_temp.d5_link('original')$t$,'55000',null,'compte clôturé refusé');
reset role;
update public.financial_accounts set status='active',closing_date=null where id=pg_temp.d5_id('account');
insert into public.management_periods(id,protected_person_id,start_date,end_date,status,closed_at)
values (pg_temp.d5_id('period'),pg_temp.d5_id('person'),'2025-03-15','2025-03-21','closed',now());
set local role authenticated;
select extensions.throws_ok($t$select pg_temp.d5_link('original')$t$,'55000',null,'exercice clôturé refusé');
reset role;
delete from public.management_periods where id=pg_temp.d5_id('period');
create function pg_temp.d5_protected(kind text) returns text language plpgsql as $$
declare outcome text;
begin
  if kind='report' then
    insert into public.management_reports(id,protected_person_id,report_year,period_start,period_end,status,generated_at,finalized_at,created_by)
    values (pg_temp.d5_id('report'),pg_temp.d5_id('person'),2025,'2025-03-15','2025-03-21','finalized',now(),now(),pg_temp.d5_id('owner'));
  else
    insert into public.bank_reconciliations(id,bank_statement_id,created_by)
    values (pg_temp.d5_id('reconciliation'),pg_temp.d5_id('duplicate'),pg_temp.d5_id('owner'));
    update public.bank_statements set statement_balance=9 where id=pg_temp.d5_id('duplicate');
  end if;
  set local role authenticated;
  if kind='reconciliation' then perform public.validate_bank_reconciliation(pg_temp.d5_id('reconciliation')); end if;
  begin
    perform pg_temp.d5_link('original');
    outcome := 'accepté';
  exception when others then outcome := sqlstate;
  end;
  raise sqlstate 'PDB99';
exception when sqlstate 'PDB99' then return outcome;
end;
$$;
select extensions.is(pg_temp.d5_protected('report'),'55000','CRG définitif refusé');
select extensions.is(pg_temp.d5_protected('reconciliation'),'55000','rapprochement validé refusé');

set local role authenticated;
select extensions.is(pg_temp.d5_link('original')->>'replayed','false','association exacte initiale');
select extensions.is(pg_temp.d5_link('original')->>'replayed','true','rejeu sans modification');
select extensions.throws_ok($t$select pg_temp.d5_link('duplicate')$t$,'40001',null,'réaffectation refusée même à SHA égal');
select extensions.is(pg_temp.d5_import('second',jsonb_build_array(pg_temp.d5_line(10,'known'),
  pg_temp.d5_line(20,'import',jsonb_build_array((select id from d5_keys where key='prior-transaction')))))->>'count','1',
  'deuxième import partiel D4 et même association');
select extensions.is((select count(*) from public.bank_import_document_sources),1::bigint,'aucune source supplémentaire');
select pg_temp.as_d5('reader');
select extensions.is((select count(*) from public.bank_import_document_sources),1::bigint,'lecture du lien autorisée au lecteur du dossier');
select pg_temp.as_d5('other');
select extensions.is((select count(*) from public.bank_import_document_sources),0::bigint,'lien invisible au tiers');
select pg_temp.as_d5('owner');
reset role;
insert into public.management_periods(id,protected_person_id,start_date,end_date,status,closed_at)
values (pg_temp.d5_id('later-close'),pg_temp.d5_id('person'),'2025-03-15','2025-03-21','closed',now());
set local role authenticated;
select extensions.is(pg_temp.d5_link('original')->>'replayed','true','une clôture ultérieure conserve le lien existant');
select pg_temp.as_d5('reader');
select extensions.is((select count(*) from public.bank_import_document_sources),1::bigint,'le lien reste consultable après clôture');
select pg_temp.as_d5('owner');
reset role;
delete from public.management_periods where id=pg_temp.d5_id('later-close');
set local role authenticated;

select extensions.throws_ok($t$select public.detach_unreconciled_bank_statement_file(pg_temp.d5_id('person'),
  pg_temp.d5_id('account'),pg_temp.d5_id('original'))$t$,'55000',null,'retrait ordinaire refusé');
select extensions.throws_ok($t$select public.delete_unreconciled_bank_statement(pg_temp.d5_id('person'),
  pg_temp.d5_id('account'),pg_temp.d5_id('original'))$t$,'55000',null,'suppression du relevé refusée');
insert into d5_candidate select * from public.reserve_unreconciled_bank_statement_file(
  pg_temp.d5_id('person'),pg_temp.d5_id('account'),pg_temp.d5_id('original'),
  (select updated_at from public.bank_statements where id=pg_temp.d5_id('original')),pg_temp.d5_id('replace-request'),
  '{"startDate":"2025-03-01","endDate":"2025-03-31","balance":10,"fileName":"replacement.pdf","size":100}'::jsonb
  || jsonb_build_object('sha256',repeat('c',64)));
reset role;
insert into storage.objects(id,bucket_id,name,version,metadata)
select pg_temp.d5_id('replacement-object'),'bank-statements',storage_path,'d5b-replacement',
  '{"size":100,"mimetype":"application/pdf"}' from d5_candidate;
select extensions.ok(public.verify_staged_bank_statement_file((select id from d5_candidate),
  pg_temp.d5_id('replacement-object'),'d5b-replacement',repeat('c',64)),'candidat attesté');
set local role authenticated;
select extensions.lives_ok($t$select public.publish_unreconciled_bank_statement_file((select id from d5_candidate))$t$,
  'remplacement explicite compatible avec le lien');
select extensions.is((select version_number from public.get_bank_statement_document_history(pg_temp.d5_id('original')) where is_active),
  2,'la nouvelle version devient courante');
select extensions.is((select document_version_id from public.bank_import_document_sources), (select id from d5_keys where key='original'),
  'le lien conserve la version exacte numéro 1');
reset role;
select extensions.is((select version from storage.objects where id=pg_temp.d5_id('original-object')),'d5b-fixture',
  'l’ancien objet reste au catalogue avec la même version');
select extensions.is((select count(*) from public.bank_statement_file_retirements where storage_path=pg_temp.d5_path('original')),
  0::bigint,'aucune fiche de retrait pour la source');
select extensions.throws_ok($t$update storage.objects set version='changée' where id=pg_temp.d5_id('original-object')$t$,'55000',null,
  'écrasement Storage interdit même hors RLS');
select extensions.throws_ok($t$delete from storage.objects where id=pg_temp.d5_id('original-object')$t$,'42501',null,
  'suppression SQL brute interdite par Storage');
select extensions.throws_ok($t$delete from public.bank_statement_document_versions where id=(select id from d5_keys where key='original')$t$,
  '55000',null,'suppression directe de version interdite');
select extensions.throws_ok($t$delete from public.bank_import_document_sources where manifest_id=(select id from d5_keys where key='manifest')$t$,
  '55000',null,'lien immuable hors effacement autorisé');
select extensions.throws_ok($t$update public.bank_import_occurrences set source_key='altéré' where manifest_id=(select id from d5_keys where key='manifest')$t$,
  '55000',null,'occurrences protégées');
select extensions.throws_ok($t$update public.bank_import_manifests set pdf_sha256=repeat('b',64) where id=(select id from d5_keys where key='manifest')$t$,
  '55000',null,'empreinte du manifeste lié immuable');
select extensions.throws_ok($t$select public.queue_bank_statement_file_retirement(pg_temp.d5_id('original'),pg_temp.d5_path('original'),'replaced')$t$,
  '55000',null,'nettoyage différé ne peut planifier le retrait de la source');
select extensions.throws_ok($t$update public.transactions set financial_account_id=pg_temp.d5_id('same-dossier-account')
  where id=(select id from d5_keys where key='prior-transaction')$t$,'55000',null,'opération liée ne peut pas changer de compte');

set local role authenticated;
select pg_temp.as_d5('admin');
insert into d5_job select public.authorize_dossier_erasure(pg_temp.d5_id('person'),'Qualification locale de l’effacement D5B');
select extensions.ok(public.seal_dossier_erasure((select (payload->>'job')::uuid from d5_job),
  (select payload->>'digest' from d5_job)), 'effacement relationnel et scellement autorisés');
reset role;
select extensions.is((select count(*) from public.bank_import_document_sources),0::bigint,'aucun lien orphelin après scellement');
select extensions.is((select count(*) from billing_internal.dossier_erasure_objects where object_id=pg_temp.d5_id('original-object')),
  1::bigint,'le fichier source exact est dans l’inventaire scellé');
select extensions.is((select count(*) from storage.objects where id=pg_temp.d5_id('foreign-object')),
  1::bigint,'objet du dossier tiers préservé');
select * from extensions.finish();
rollback;
