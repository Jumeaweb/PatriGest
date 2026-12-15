begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

create function pg_temp.c_id(label text) returns uuid language sql immutable as $$
  select md5('bank-import-d5c:' || label)::uuid
$$;
insert into auth.users(id,aud,role,email,email_confirmed_at,raw_user_meta_data)
values(pg_temp.c_id('owner'),'authenticated','authenticated','d5c-pgtap@example.test',now(),
       '{"patrigest_registration_intent":"autonomous"}');
update public.application_user_authorizations set status='active',account_mode='autonomous',autonomous_registration_status='active'
where user_id=pg_temp.c_id('owner');
insert into public.protected_persons(id,owner_id,first_name,last_name)
values(pg_temp.c_id('person'),pg_temp.c_id('owner'),'Fictif','D5C');
insert into public.financial_accounts(id,protected_person_id,account_name,account_type,institution_name,account_reference,initial_balance,initial_balance_date)
values(pg_temp.c_id('account'),pg_temp.c_id('person'),'Fictif','checking','SG','00000000001',10,'2025-01-01');

create function pg_temp.c_line(slot int,mode text,day text,candidates jsonb default '[]',chosen uuid default null)
returns jsonb language sql as $$
  select jsonb_build_object('key','p:1:'||slot||':120','source',jsonb_build_array(day,day,100,'debit','Source synthétique',null),
    'position',1000001+slot*2,'mode',mode,'verified',true,'date',day,'valueDate',day,'direction','debit','cents',100,
    'label','Gestion fictive','distinct',jsonb_array_length(candidates)>0,'candidates',candidates,
    'existing',chosen,'category',null,'precision',null);
$$;
create function pg_temp.c_payload(req text,letter text,start_day text,end_day text,rows jsonb) returns jsonb language sql as $$
  select jsonb_build_object('requestId',pg_temp.c_id(req),'confirmed',true,'sha256',repeat(letter,64),'accountType','current',
    'accountReference','00000000001','start',start_day,'end',end_day,'opening',1000,
    'closing',1000-100*jsonb_array_length(rows),'debit',100*jsonb_array_length(rows),'credit',0,
    'checkpoints','[]'::jsonb,'rows',rows);
$$;
create temp table c_inputs(label text primary key,payload jsonb);
create temp table c_candidates(label text primary key,id uuid,storage_path text,state text);
create temp table c_outputs(label text primary key,result jsonb);
grant all on c_inputs,c_candidates,c_outputs to authenticated;

create function pg_temp.c_reserve(label text,existing uuid default null) returns void language sql as $$
  insert into c_candidates select c_reserve.label,r.* from c_inputs i
  cross join lateral public.reserve_bank_import_document(pg_temp.c_id('person'),pg_temp.c_id('account'),existing,
    (select updated_at from public.bank_statements where id=existing),(i.payload->>'requestId')::uuid,
    jsonb_build_object('sha256',i.payload->>'sha256','startDate',i.payload->>'start','endDate',i.payload->>'end',
      'balance',(i.payload->>'closing')::numeric/100,'size',100,'fileName',c_reserve.label||'.pdf')) r
  where i.label=c_reserve.label;
$$;
create function pg_temp.c_attest(label text) returns boolean language plpgsql as $$
declare c c_candidates%rowtype; item uuid; sha text;
begin
  select * into strict c from c_candidates candidate where candidate.label=c_attest.label;
  select i.payload->>'sha256' into sha from c_inputs i where i.label=c_attest.label;
  insert into storage.objects(bucket_id,name,version,metadata)
    values('bank-statements',c.storage_path,'synthetic-v1','{"mimetype":"application/pdf","size":100}')
    returning id into item;
  return public.verify_staged_bank_statement_file(c.id,item,'synthetic-v1',sha);
end;
$$;
create function pg_temp.c_confirm(label text,only_pdf boolean default false,existing text default null)
returns jsonb language sql as $$
  select public.finalize_bank_import_document(pg_temp.c_id('person'),pg_temp.c_id('account'),p.payload,only_pdf,
    c.id,(o.result->>'statementId')::uuid,(o.result->>'versionId')::uuid)
  from c_inputs p left join c_candidates c on c.label=p.label and existing is null
  left join c_outputs o on o.label=existing where p.label=c_confirm.label
$$;

insert into c_inputs values ('partial',pg_temp.c_payload('partial','a','2025-03-01','2025-03-31',
  jsonb_build_array(pg_temp.c_line(10,'import','2025-03-20'),pg_temp.c_line(20,'omit','2025-03-21'))));
select extensions.ok(not has_table_privilege('authenticated','public.bank_import_document_receipts','insert')
  and not has_function_privilege('authenticated','billing_internal.process_bank_import(uuid,uuid,jsonb,boolean)','execute')
  and not has_function_privilege('authenticated','billing_internal.publish_staged_bank_statement_file(uuid)','execute'),
  'fonctions internes et reçus réservés');
set local role authenticated;
select set_config('request.jwt.claim.sub',pg_temp.c_id('owner')::text,true);
select extensions.lives_ok($t$select pg_temp.c_reserve('partial')$t$,'candidat D5C réservé');
select extensions.throws_ok($t$select public.publish_unreconciled_bank_statement_file((select id from c_candidates where label='partial'))$t$,
  '55000',null,'publication ordinaire du candidat D5C refusée');
select extensions.throws_ok($t$select pg_temp.c_confirm('partial')$t$,'55000',null,'PDF absent ou non attesté refusé');
insert into c_inputs select 'competing',jsonb_set(payload,'{requestId}',to_jsonb(pg_temp.c_id('competing'))) from c_inputs where label='partial';
select extensions.throws_ok($t$select pg_temp.c_reserve('competing')$t$,'40001',null,'deuxième dépôt du même PDF refusé');
reset role;

select extensions.ok(pg_temp.c_attest('partial'),'candidat attesté dans le catalogue local');
set local role authenticated;
update c_inputs set payload=jsonb_set(payload,'{rows,0,label}','""') where label='partial';
select extensions.throws_ok($t$select pg_temp.c_confirm('partial')$t$,'22023',null,'une erreur D4 annule la publication');
select extensions.is((select count(*) from public.bank_statements where financial_account_id=pg_temp.c_id('account')),0::bigint,
  'aucun relevé publié après erreur SQL');
select extensions.is((select count(*) from public.transactions where financial_account_id=pg_temp.c_id('account')),0::bigint,
  'aucune opération créée après erreur SQL');
reset role;
select extensions.is((select state from public.bank_statement_file_transitions where id=(select id from c_candidates where label='partial')),
  'reserved','le candidat du lot annulé reste récupérable');
set local role authenticated;
update c_inputs set payload=jsonb_set(payload,'{rows,0,label}','"Gestion fictive"') where label='partial';
insert into c_outputs values ('partial',pg_temp.c_confirm('partial'));
select extensions.is((select result->>'count' from c_outputs where label='partial'),'1','import partiel et document publiés ensemble');
select extensions.is(public.get_bank_statement_import_origins(pg_temp.c_id('person'),pg_temp.c_id('account'),
  (select (result->>'statementId')::uuid from c_outputs where label='partial'))->0->>'remaining','1','D5D une occurrence restant après import partiel');
select extensions.is(public.get_bank_statement_import_origins(pg_temp.c_id('person'),pg_temp.c_id('account'),
  (select (result->>'statementId')::uuid from c_outputs where label='partial'))->0->>'detected','2','D5D deux lignes détectées');
select extensions.is(pg_temp.c_confirm('partial')->>'replayed','true','reçu retrouvé après perte de réponse');
select extensions.is((select count(*) from public.bank_import_document_sources),1::bigint,'version source liée exactement une fois');
insert into c_inputs values ('attach-too-soon',pg_temp.c_payload('attach-too-soon','a','2025-03-01','2025-03-31',
  jsonb_build_array(pg_temp.c_line(10,'known','2025-03-20'),pg_temp.c_line(20,'omit','2025-03-21'))));
select extensions.throws_ok($t$select pg_temp.c_confirm('attach-too-soon',true,'partial')$t$,
  '40001',null,'PDF seul refusé si une occurrence reste à traiter');

insert into c_inputs values ('rest',pg_temp.c_payload('rest','a','2025-03-01','2025-03-31',
  jsonb_build_array(pg_temp.c_line(10,'known','2025-03-20'),pg_temp.c_line(20,'import','2025-03-21'))));
select extensions.is(pg_temp.c_confirm('rest',false,'partial')->>'count','1','import du reste et réutilisation de la version exacte');
select extensions.is((select count(*) from public.bank_statement_document_versions v join public.bank_statements b on b.id=v.bank_statement_id
  where b.financial_account_id=pg_temp.c_id('account')),1::bigint,'aucune version de plus après reprise partielle');
select extensions.is(public.get_bank_statement_import_origins(pg_temp.c_id('person'),pg_temp.c_id('account'),
  (select (result->>'statementId')::uuid from c_outputs where label='partial'))->0->>'remaining','0','D5D zéro confirmé après traitement complet');
insert into c_inputs values ('without-file',pg_temp.c_payload('without-file','b','2025-04-01','2025-04-30',
  jsonb_build_array(pg_temp.c_line(10,'import','2025-04-20'))));
select extensions.is(public.confirm_bank_import(pg_temp.c_id('person'),pg_temp.c_id('account'),
  (select payload from c_inputs where label='without-file'))->>'count','1','D4 sans PDF reste disponible');
select extensions.is((select count(*) from public.bank_statements where financial_account_id=pg_temp.c_id('account')),1::bigint,
  'import sans PDF ne publie pas de relevé');
select extensions.is(public.get_transaction_bank_import_origins(pg_temp.c_id('person'),
  (select id from public.transactions where financial_account_id=pg_temp.c_id('account') and transaction_date='2025-04-20'))->0->>'periodEnd',
  '2025-04-30','D5D période connue même sans PDF');
select extensions.is(public.get_transaction_bank_import_origins(pg_temp.c_id('person'),
  (select id from public.transactions where financial_account_id=pg_temp.c_id('account') and transaction_date='2025-04-20'))->0->>'versionId',
  null::text,'D5D aucune version fictive pour un import sans PDF');
insert into c_inputs values ('later',pg_temp.c_payload('later','b','2025-04-01','2025-04-30',
  jsonb_build_array(pg_temp.c_line(10,'known','2025-04-20'))));
select extensions.throws_ok($t$select pg_temp.c_confirm('later',true,'partial')$t$,'55000',null,'version incorrecte refusée');
select extensions.lives_ok($t$select pg_temp.c_reserve('later')$t$,'réservation du PDF seul');
reset role;
select extensions.ok(pg_temp.c_attest('later'),'attestation du PDF seul');

insert into public.management_periods(id,protected_person_id,start_date,end_date,status,closed_at)
values(pg_temp.c_id('closed'),pg_temp.c_id('person'),'2025-04-01','2025-04-30','closed',now());
set local role authenticated;
select extensions.throws_ok($t$select pg_temp.c_confirm('later',true)$t$,'55000',null,'R14 bloque même le PDF seul');
reset role;
delete from public.management_periods where id=pg_temp.c_id('closed');
set local role authenticated;
update c_inputs set payload=jsonb_set(payload,'{rows,0,source,4}','"OCR modifié"') where label='later';
select extensions.throws_ok($t$select pg_temp.c_confirm('later',true)$t$,'40001',null,'la transcription source doit correspondre au digest D4');
update c_inputs set payload=jsonb_set(payload,'{rows,0,source,4}','"Source synthétique"') where label='later';
insert into c_outputs values ('later',pg_temp.c_confirm('later',true));
select extensions.is((select result->>'count' from c_outputs where label='later'),'0','PDF seul sans opération créée');
select extensions.is(pg_temp.c_confirm('later',true)->>'replayed','true','reçu documentaire seul rejouable');
select extensions.is((select count(*) from public.transactions where financial_account_id=pg_temp.c_id('account')),3::bigint,
  'écritures historiques inchangées');
select extensions.is((public.inspect_bank_import_document(pg_temp.c_id('person'),pg_temp.c_id('account'),repeat('a',64),'2025-03-31')->'bound'->>'versionId'),
  (select result->>'versionId' from c_outputs where label='partial'),'la recherche donne la version liée');
insert into c_inputs
select 'replacement',pg_temp.c_payload('replacement','c','2025-03-01','2025-03-31',jsonb_build_array(
  pg_temp.c_line(10,'existing','2025-03-20',jsonb_build_array(id),id),pg_temp.c_line(20,'import','2025-03-22')))
from public.transactions where financial_account_id=pg_temp.c_id('account') and transaction_date='2025-03-20';
select extensions.throws_ok($t$select pg_temp.c_reserve('replacement')$t$,'40001',null,'aucun remplacement automatique');
select extensions.lives_ok($t$select pg_temp.c_reserve('replacement',(select (result->>'statementId')::uuid from c_outputs where label='partial'))$t$,
  'nouvelle version réservée par choix explicite');
reset role;
select extensions.ok(pg_temp.c_attest('replacement'),'nouvelle version attestée');
set local role authenticated;
insert into c_outputs values ('replacement',pg_temp.c_confirm('replacement'));
select extensions.is((select result->>'count' from c_outputs where label='replacement'),'1','opération reconnue et nouvelle écriture dans le même lot');
select extensions.is((select count(*) from public.bank_import_occurrences o join public.bank_import_manifests m on m.id=o.manifest_id
  where m.pdf_sha256=repeat('c',64) and m.financial_account_id=pg_temp.c_id('account') and not o.imported),1::bigint,'opération reconnue tracée');
select extensions.is((select count(*) from public.bank_reconciliations r join public.bank_statements b on b.id=r.bank_statement_id
  where b.financial_account_id=pg_temp.c_id('account')),0::bigint,'aucun rapprochement automatique');
reset role;
select extensions.is(public.reconcile_unpublished_bank_statement_file((select id from c_candidates where label='partial')),
  'published','réconciliation ne touche pas à un PDF publié');
select extensions.ok(exists(select 1 from storage.objects where name=(select storage_path from c_candidates where label='partial')),
  'objet de la version source toujours présent');
set local role authenticated;
-- Manual publication predates the import. Reuse proves the attested identity without another candidate.
insert into c_inputs values ('already',pg_temp.c_payload('already','e','2025-06-01','2025-06-30',
  jsonb_build_array(pg_temp.c_line(10,'import','2025-06-20'))));
insert into c_candidates
select 'manual',r.* from public.reserve_unreconciled_bank_statement_file(pg_temp.c_id('person'),pg_temp.c_id('account'),
  pg_temp.c_id('manual'),null,pg_temp.c_id('manual-request'),
  jsonb_build_object('startDate','2025-06-01','endDate','2025-06-30','balance',9,
    'fileName','manual.pdf','size',100,'sha256',repeat('e',64))) r;
insert into c_inputs select 'manual',payload from c_inputs where label='already';
reset role;
select extensions.ok(pg_temp.c_attest('manual'),'un PDF manuel identique peut être attesté');
set local role authenticated;
select public.publish_unreconciled_bank_statement_file((select id from c_candidates where label='manual'));
insert into c_outputs select 'manual',jsonb_build_object('statementId',pg_temp.c_id('manual'),'versionId',id)
  from c_candidates where label='manual';
select extensions.is(jsonb_array_length(public.inspect_bank_import_document(pg_temp.c_id('person'),pg_temp.c_id('account'),
  repeat('e',64),'2025-06-30')->'exact'),1,'la version manuelle exacte est proposée sans liaison préalable');
select extensions.is(pg_temp.c_confirm('already',false,'manual')->>'count','1','la version manuelle vérifiée est réutilisée');
select extensions.is((select count(*) from public.bank_statement_document_versions where bank_statement_id=pg_temp.c_id('manual')),
  1::bigint,'réutiliser le PDF manuel ne crée aucune version');
insert into c_inputs values ('abandoned',pg_temp.c_payload('abandoned','d','2025-05-01','2025-05-31',
  jsonb_build_array(pg_temp.c_line(10,'import','2025-05-20'))));
select pg_temp.c_reserve('abandoned');
reset role;
select pg_temp.c_attest('abandoned');
update public.bank_statement_file_transitions set expires_at=now()-interval '1 second'
where id=(select id from c_candidates where label='abandoned');
set local role authenticated;
select extensions.throws_ok($t$select pg_temp.c_confirm('abandoned')$t$,'55000',null,'réservation expirée non publiable');
reset role;
select extensions.is(public.reconcile_unpublished_bank_statement_file((select id from c_candidates where label='abandoned')),
  'retired','candidat abandonné retiré par la procédure ciblée');
select extensions.is((select count(*) from public.list_retired_bank_statement_files(pg_temp.c_id('abandoned'))),1::bigint,
  'seul le candidat expiré est éligible au retrait Storage');
-- D5D: current state, scoped readers and erasure of the review metadata.
create function pg_temp.c_origins() returns jsonb language sql as $$
  select public.get_bank_statement_import_origins(pg_temp.c_id('person'),pg_temp.c_id('account'),
    (select (result->>'statementId')::uuid from c_outputs where label='partial'));
$$;
insert into auth.users(id,aud,role,email,email_confirmed_at,raw_user_meta_data)
select pg_temp.c_id(name),'authenticated','authenticated','d5d-'||name||'@example.test',now(),
  jsonb_build_object('patrigest_registration_intent',case when name='reader' then 'collaborator' else 'autonomous' end)
from unnest(array['reader','outsider','admin']) name;
update public.application_user_authorizations set status='active',account_mode='collaborator' where user_id=pg_temp.c_id('reader');
update public.application_user_authorizations set status='active',account_mode='autonomous',autonomous_registration_status='active'
where user_id=pg_temp.c_id('outsider');
insert into public.platform_administrators(user_id) values (pg_temp.c_id('admin'));
insert into public.protected_person_access(protected_person_id,user_id,role,invited_by)
values (pg_temp.c_id('person'),pg_temp.c_id('reader'),'read_only',pg_temp.c_id('owner'));
select extensions.ok(not has_table_privilege('authenticated','public.bank_import_manifest_reviews','select')
  and not has_table_privilege('authenticated','public.bank_import_manifest_reviews','update')
  and not has_function_privilege('anon','public.get_transaction_bank_import_origins(uuid,uuid)','execute')
  and not has_function_privilege('authenticated','billing_internal.process_bank_import_core(uuid,uuid,jsonb,boolean)','execute'),
  'D5D lecture ciblée et contrôles d’écriture conservés');

create temp table c_erasure(result jsonb);
grant all on c_erasure to authenticated;
set local role authenticated;
select set_config('request.jwt.claim.sub',pg_temp.c_id('owner')::text,true);
select extensions.is(jsonb_array_length(pg_temp.c_origins()),2,'D5D deux lectures séparées sans addition');
select extensions.is(pg_temp.c_origins()->0->>'isCurrent','false','D5D version initiale conservée et historique');
select extensions.is(pg_temp.c_origins()->1->>'isCurrent','true','D5D version courante distincte');
select extensions.is(pg_temp.c_origins()->1->>'recognized','1','D5D opération existante reconnue');
select extensions.is((select origin->>'versionId' from jsonb_array_elements(public.get_transaction_bank_import_origins(pg_temp.c_id('person'),
  (select id from public.transactions where financial_account_id=pg_temp.c_id('account') and transaction_date='2025-03-20'))) origin
  where (origin->>'imported')::boolean),
  (select result->>'versionId' from c_outputs where label='partial'),'D5D le lien source reste exact après remplacement');
select extensions.is(public.get_transaction_bank_import_origins(pg_temp.c_id('person'),
  (select id from public.transactions where financial_account_id=pg_temp.c_id('account') and transaction_date='2025-03-20'))->0->>'originalLabel',
  'Source synthétique','D5D libellé original séparé du libellé de gestion');
select extensions.lives_ok($t$select public.cancel_financial_transaction(pg_temp.c_id('person'),
  (select id from public.transactions where financial_account_id=pg_temp.c_id('account') and transaction_date='2025-03-21'),1,
  'Qualification historique D5D',pg_temp.c_id('cancel-request'))$t$,'D5D annulation ordinaire autorisée');
select extensions.is(pg_temp.c_origins()->0->'operations'->1->>'cancelled','true','D5D occurrence annulée identifiée');
select extensions.is(pg_temp.c_origins()->0->>'remaining','0','D5D occurrence annulée toujours traitée');
select set_config('request.jwt.claim.sub',pg_temp.c_id('reader')::text,true);
select extensions.is(jsonb_array_length(pg_temp.c_origins()),2,'D5D lecteur autorisé');
select set_config('pat.d5d_transaction',(select id::text from public.transactions where financial_account_id=pg_temp.c_id('account') limit 1),true);
select set_config('request.jwt.claim.sub',pg_temp.c_id('outsider')::text,true);
select extensions.is(pg_temp.c_origins(),'[]'::jsonb,'D5D tiers exclu des lectures');
select extensions.is(public.get_transaction_bank_import_origins(pg_temp.c_id('person'),
  current_setting('pat.d5d_transaction')::uuid),
  '[]'::jsonb,'D5D tiers exclu des origines par opération');
reset role;

delete from public.bank_import_manifest_reviews where manifest_id=(select id from public.bank_import_manifests
  where financial_account_id=pg_temp.c_id('account') and pdf_sha256=repeat('a',64));
insert into public.management_periods(id,protected_person_id,start_date,end_date,status,closed_at)
values(pg_temp.c_id('closed-source'),pg_temp.c_id('person'),'2025-03-01','2025-03-31','closed',now());
update public.protected_person_archive_runtime_config set lifecycle_enabled=true where singleton;
set local role authenticated;
select set_config('request.jwt.claim.sub',pg_temp.c_id('owner')::text,true);
select public.archive_protected_person(pg_temp.c_id('person'),
  (select archive_revision from public.protected_persons where id=pg_temp.c_id('person')),'Qualification locale D5D');
select set_config('request.jwt.claim.sub',pg_temp.c_id('reader')::text,true);
select extensions.is(jsonb_array_length(pg_temp.c_origins()),2,'D5D lecture après archivage et clôture');
select extensions.is(pg_temp.c_origins()->0->>'remaining',null::text,'D5D reste historique inconnu');
select extensions.is(pg_temp.c_origins()->0->>'imported','2','D5D historique importé connu malgré un total inconnu');
select set_config('request.jwt.claim.sub',pg_temp.c_id('admin')::text,true);
select extensions.throws_ok($t$select public.authorize_dossier_erasure(pg_temp.c_id('person'),'Qualification locale D5D')$t$,
  'P0001','Un autre journal d’audit exige une qualification dédiée.','D5D conservation du garde-fou des journaux spécialisés');
reset role;
insert into public.protected_persons(id,owner_id,first_name,last_name)
values(pg_temp.c_id('erase-person'),pg_temp.c_id('owner'),'Fictif','Effacement D5D');
insert into public.financial_accounts(id,protected_person_id,account_name,account_type,institution_name,account_reference,initial_balance,initial_balance_date)
values(pg_temp.c_id('erase-account'),pg_temp.c_id('erase-person'),'Fictif','checking','SG','00000000001',10,'2025-01-01');
set local role authenticated;
select set_config('request.jwt.claim.sub',pg_temp.c_id('owner')::text,true);
select public.confirm_bank_import(pg_temp.c_id('erase-person'),pg_temp.c_id('erase-account'),
  pg_temp.c_payload('erase-source','f','2025-04-01','2025-04-30',jsonb_build_array(pg_temp.c_line(10,'import','2025-04-20'))));
reset role;
select extensions.is((select count(*) from public.bank_import_manifest_reviews r join public.bank_import_manifests m
  on m.id=r.manifest_id where m.financial_account_id=pg_temp.c_id('erase-account')),1::bigint,'D5D métadonnées présentes avant effacement');
set local role authenticated;
select set_config('request.jwt.claim.sub',pg_temp.c_id('admin')::text,true);
insert into c_erasure select public.authorize_dossier_erasure(pg_temp.c_id('erase-person'),'Qualification locale D5D');
select extensions.ok(public.seal_dossier_erasure((select (result->>'job')::uuid from c_erasure),
  (select result->>'digest' from c_erasure)),'D5D effacement autorisé et scellement');
reset role;
select extensions.is((select count(*) from public.bank_import_manifest_reviews r left join public.bank_import_manifests m
  on m.id=r.manifest_id where m.id is null or m.financial_account_id=pg_temp.c_id('erase-account')),0::bigint,'D5D aucune métadonnée de lecture orpheline');
select * from extensions.finish();
rollback;
