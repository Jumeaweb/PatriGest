begin;
create extension if not exists pgtap with schema extensions;
select extensions.no_plan();

create function pg_temp.ux_id(label text) returns uuid language sql immutable as $$
  select md5('bank-import-ux:' || label)::uuid
$$;
insert into auth.users(id,aud,role,email,email_confirmed_at,raw_user_meta_data)
values(pg_temp.ux_id('owner'),'authenticated','authenticated','bank-import-ux@example.test',now(),
       '{"patrigest_registration_intent":"autonomous"}');
update public.application_user_authorizations set status='active',account_mode='autonomous',autonomous_registration_status='active'
where user_id=pg_temp.ux_id('owner');
insert into public.protected_persons(id,owner_id,first_name,last_name)
values(pg_temp.ux_id('person'),pg_temp.ux_id('owner'),'Fictif','Import UX');
insert into public.financial_accounts(id,protected_person_id,account_name,account_type,institution_name,account_reference,initial_balance,initial_balance_date)
values(pg_temp.ux_id('account'),pg_temp.ux_id('person'),'Fictif','checking','SG','00000000001',10,'2025-01-01');
insert into public.management_periods(id,protected_person_id,start_date,end_date,status,closed_at)
values(pg_temp.ux_id('protected'),pg_temp.ux_id('person'),'2025-03-21','2025-03-21','closed',now());

create function pg_temp.ux_line(slot int,mode text,day text,candidates jsonb default '[]') returns jsonb language sql as $$
  select jsonb_build_object('key','p:1:'||slot||':120','source',jsonb_build_array(day,day,100,'debit','Source synthétique',null),
    'position',1000001+slot*2,'mode',mode,'verified',mode='import','date',case when mode='omit' then null else day end,
    'valueDate',day,'direction','debit','cents',case when mode='omit' then null else 100 end,
    'label','Gestion fictive','distinct',jsonb_array_length(candidates)>0,'candidates',candidates,
    'existing',null,'category',null,'precision',null);
$$;
create function pg_temp.ux_payload(req text,letter text,rows jsonb) returns jsonb language sql as $$
  select jsonb_build_object('requestId',pg_temp.ux_id(req),'confirmed',true,'reviewMode','selection','sha256',repeat(letter,64),
    'accountType','current','accountReference','00000000001','start','2025-03-01','end','2025-03-31',
    'opening',1000,'closing',null,'debit',500,'credit',0,
    'checkpoints',jsonb_build_array(jsonb_build_object('before',1000060,'balance',600)),'rows',rows);
$$;
create function pg_temp.ux_import(payload jsonb) returns jsonb language sql as $$
  select public.confirm_bank_import(pg_temp.ux_id('person'),pg_temp.ux_id('account'),payload)
$$;
create temp table ux_payloads(key text primary key,payload jsonb);
grant all on ux_payloads to authenticated;

set local role authenticated;
select set_config('request.jwt.claim.sub',pg_temp.ux_id('owner')::text,true);
select extensions.lives_ok($t$select public.create_financial_transaction(pg_temp.ux_id('person'),pg_temp.ux_id('account'),
  '2025-03-20','expense','Dépense manuelle fictive',1,null,null,null,null,pg_temp.ux_id('manual'))$t$,'dépense préexistante');
insert into ux_payloads values('partiel',pg_temp.ux_payload('partiel','a',jsonb_build_array(
  pg_temp.ux_line(10,'import','2025-03-19'),pg_temp.ux_line(20,'omit','2025-03-20'),pg_temp.ux_line(30,'omit','2025-03-21'))));
select extensions.is(pg_temp.ux_import((select payload from ux_payloads where key='partiel'))->>'debit','100',
  'seule la ligne validée est enregistrée malgré écart de couverture, clôture absente, doublon ignoré et période close sur une autre ligne');
select extensions.is(pg_temp.ux_import((select payload from ux_payloads where key='partiel'))->>'replayed','true','rejeu identique');
select extensions.is((select count(*) from public.transactions where financial_account_id=pg_temp.ux_id('account')),2::bigint,'deux écritures dont la saisie manuelle');

insert into ux_payloads select 'reprise',pg_temp.ux_payload('reprise','a',jsonb_build_array(
  pg_temp.ux_line(10,'known','2025-03-19'),pg_temp.ux_line(20,'import','2025-03-20',jsonb_build_array(id)),pg_temp.ux_line(30,'omit','2025-03-21')))
from public.transactions where financial_account_id=pg_temp.ux_id('account') and label='Dépense manuelle fictive';
select extensions.throws_ok($t$select pg_temp.ux_import(jsonb_set((select payload from ux_payloads where key='reprise'),'{rows,1,distinct}','false'))$t$,
  '40001',null,'doublon sélectionné sans choix explicite refusé');
select extensions.throws_ok($t$select pg_temp.ux_import(jsonb_set((select payload from ux_payloads where key='reprise'),'{rows,1,verified}','false'))$t$,
  '22023',null,'opération retenue sans validation refusée');
select extensions.throws_ok($t$select pg_temp.ux_import(jsonb_set((select payload from ux_payloads where key='reprise'),'{rows,0,source,4}','"OCR altéré"'))$t$,
  '40001',null,'changement ambigu de la lecture refusé');
select extensions.is(pg_temp.ux_import((select payload from ux_payloads where key='reprise'))->>'count','1',
  'reprise du même manifeste incomplet sans recréer la première ligne');
select extensions.is((select count(*) from public.transactions where financial_account_id=pg_temp.ux_id('account')),3::bigint,'une écriture supplémentaire uniquement');
select extensions.is((select count(*) from public.bank_import_occurrences o join public.bank_import_manifests m on m.id=o.manifest_id
  where m.financial_account_id=pg_temp.ux_id('account')),2::bigint,'ligne protégée ignorée toujours inédite');
select extensions.throws_ok($t$select pg_temp.ux_import(pg_temp.ux_payload('locked','b',
  jsonb_build_array(pg_temp.ux_line(30,'import','2025-03-21'))))$t$,'55000',null,'la période clôturée reste protégée pour une écriture');
select extensions.throws_ok($t$select pg_temp.ux_import((jsonb_set(jsonb_set(pg_temp.ux_payload('legacy','c',
  jsonb_build_array(pg_temp.ux_line(10,'import','2025-03-19'))),'{closing}','900'),'{debit}','500')-'reviewMode'))$t$,
  '22023','Les totaux bancaires soumis ne concordent pas.','les anciens clients gardent le contrôle de concordance');
select extensions.is((select count(*) from public.bank_statements where financial_account_id=pg_temp.ux_id('account')),0::bigint,'aucun PDF créé par le parcours sans conservation');
reset role;
select extensions.is((select retained_count from public.bank_import_manifest_reviews r join public.bank_import_manifests m on m.id=r.manifest_id
  where m.financial_account_id=pg_temp.ux_id('account')),3,'les lignes ignorées restent dans le manifeste');
select * from extensions.finish();
rollback;
