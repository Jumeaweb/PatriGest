alter table public.patrimony_inventories
  add column draft_open boolean not null default true,
  add column correction_reason text,
  add column formalities jsonb not null default '{}'::jsonb;

alter table public.patrimony_inventory_lines add column right_nature text
  check (right_nature is null or char_length(right_nature) <= 120);

create table public.patrimony_inventory_versions (
  id uuid primary key default gen_random_uuid(),
  inventory_id uuid not null references public.patrimony_inventories(id) on delete cascade,
  version_number integer not null check (version_number > 0),
  draft_revision integer not null,
  validated_at timestamptz not null default clock_timestamp(),
  validated_by uuid not null,
  snapshot jsonb not null,
  unique (inventory_id, version_number),
  unique (inventory_id, draft_revision)
);

create table public.patrimony_inventory_evidence (
  id uuid primary key default gen_random_uuid(),
  inventory_id uuid not null references public.patrimony_inventories(id) on delete cascade,
  line_id uuid references public.patrimony_inventory_lines(id) on delete cascade,
  version_id uuid references public.patrimony_inventory_versions(id) on delete cascade,
  bank_version_id uuid references public.bank_statement_document_versions(id),
  proof_version_id uuid references public.transaction_proof_versions(id),
  object_id uuid not null,
  object_version text,
  check (num_nonnulls(bank_version_id, proof_version_id) = 1),
  check (num_nonnulls(line_id, version_id) = 1)
);
create unique index patrimony_inventory_draft_evidence_unique
  on public.patrimony_inventory_evidence(line_id, bank_version_id, proof_version_id) nulls not distinct where line_id is not null;
create index patrimony_inventory_evidence_object on public.patrimony_inventory_evidence(object_id) where version_id is not null;
create index patrimony_inventory_evidence_bank on public.patrimony_inventory_evidence(bank_version_id) where bank_version_id is not null;
create index patrimony_inventory_evidence_proof on public.patrimony_inventory_evidence(proof_version_id) where proof_version_id is not null;

alter table public.patrimony_inventory_versions enable row level security;
alter table public.patrimony_inventory_evidence enable row level security;
revoke all on public.patrimony_inventory_versions, public.patrimony_inventory_evidence from public, anon, authenticated, service_role;
grant select on public.patrimony_inventory_versions to authenticated;
grant select (id, inventory_id, line_id, version_id, bank_version_id, proof_version_id) on public.patrimony_inventory_evidence to authenticated;
create policy inventory_version_read on public.patrimony_inventory_versions for select to authenticated
using (exists (select 1 from public.patrimony_inventories i where i.id = inventory_id));
create policy inventory_evidence_read on public.patrimony_inventory_evidence for select to authenticated
using (exists (select 1 from public.patrimony_inventories i where i.id = inventory_id));

create function billing_internal.protect_inventory_evidence_object()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.patrimony_inventory_evidence e where e.object_id = old.id and e.version_id is not null) then
    raise exception using errcode = '55000', message = 'Ce fichier est référencé par un inventaire validé.';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
create trigger preserve_inventory_evidence_object
before delete or update of id, version, name, bucket_id, metadata on storage.objects
for each row execute function billing_internal.protect_inventory_evidence_object();

-- Resolve exact, available private versions for this dossier. Paths remain internal.
create function billing_internal.inventory_documents(p_dossier uuid)
returns table (kind text, document_id uuid, name text, version_number integer,
  bucket text, path text, sha256 text, object_id uuid, object_version text)
language sql stable set search_path = '' as $$
  select 'bank', v.id, v.original_file_name, v.version_number, o.bucket_id, o.name, v.sha256, o.id, o.version
  from public.bank_statement_document_versions v
  join public.bank_statements s on s.id = v.bank_statement_id
  join public.financial_accounts a on a.id = s.financial_account_id
  join storage.objects o on o.bucket_id = 'bank-statements' and o.name = v.storage_path
  where a.protected_person_id = p_dossier and v.integrity_status = 'verified' and v.sha256 is not null
  union all
  select 'proof', v.id, v.file_name, v.version_number, o.bucket_id, o.name, v.sha256, o.id, o.version
  from public.transaction_proof_versions v
  join public.transaction_proof_documents d on d.id = v.proof_document_id
  join storage.objects o on o.bucket_id = 'transaction-proofs' and o.name = v.storage_path
    and o.id = v.storage_object_id and o.version is not distinct from v.storage_object_version
  where d.protected_person_id = p_dossier and v.lifecycle_state in ('current','historical')
    and v.availability_status = 'available' and v.sha256 is not null;
$$;

create function public.list_patrimony_inventory_documents(p_dossier uuid)
returns table (kind text, document_id uuid, name text, version_number integer)
language sql stable security definer set search_path = '' as $$
  select d.kind,d.document_id,d.name,d.version_number from billing_internal.inventory_documents(p_dossier) d
  where public.can_read_protected_person(p_dossier);
$$;

create function public.get_patrimony_inventory_evidence(p_dossier uuid,p_version uuid,p_evidence uuid)
returns table (bucket text, path text, name text)
language sql stable security definer set search_path = '' as $$
  select o.bucket_id, o.name, doc->>'name'
  from public.patrimony_inventory_evidence e
  join public.patrimony_inventories i on i.id=e.inventory_id
  join public.patrimony_inventory_versions v on v.inventory_id=i.id and v.id=e.version_id
  join storage.objects o on o.id=e.object_id and o.version is not distinct from e.object_version
  cross join lateral jsonb_array_elements(v.snapshot->'documents') doc
  where i.protected_person_id=p_dossier and v.id=p_version and e.id=p_evidence
    and doc->>'id'=e.id::text and public.can_read_protected_person(p_dossier);
$$;

create function billing_internal.inventory_measure_candidates(p_dossier uuid,p_date date)
returns setof public.protection_measures language sql stable set search_path = '' as $$
  select m.* from public.protection_measures m where m.protected_person_id=p_dossier
    and (coalesce(m.start_date,m.decision_date) is null or coalesce(m.start_date,m.decision_date)<=p_date)
    and (m.end_date is null or m.end_date>=p_date);
$$;

create function billing_internal.inventory_issues(p_inventory uuid)
returns jsonb language sql stable set search_path = '' as $$
  with draft as (
    select i.*, m.measure_type, coalesce(m.measure_type in ('guardianship','reinforced_curatorship'),false) as official
    from public.patrimony_inventories i left join public.protection_measures m on m.id=i.measure_id
    where i.id=p_inventory
  ), lines as (
    select l.id, issue.label from public.patrimony_inventory_lines l cross join draft d
    cross join lateral (values
      (case when l.value_state='unknown' then (case when l.source_key like 'coverage:%' then 'Présence de biens à confirmer' else 'Valeur inconnue' end) end),
      (case when l.presence_uncertain and l.presence_confirmed_at is null then 'Présence à confirmer' end),
      (case when l.valued_on<d.reference_date and l.amount is not null and l.confirmed_at is null then 'Estimation ancienne à confirmer' end),
      (case when l.share_percent is not null and l.share_percent<>100 and nullif(btrim(l.right_nature),'') is null then 'Nature du droit à préciser' end),
      (case when l.edited_at is not null and l.source_key not like 'coverage:%' and l.source_key not like 'manual:%'
        and (l.amount,l.valued_on) is distinct from (l.source_amount,l.source_valued_on)
        and nullif(btrim(l.note),'') is null then 'Provenance ou motif de la correction à préciser' end)
    ) issue(label)
    where l.inventory_id=d.id and issue.label is not null
  ), formal as (
    select issue.label,issue.blocking from draft d cross join lateral (values
      (case when not exists (select 1 from billing_internal.inventory_measure_candidates(d.protected_person_id,d.reference_date) m where m.id=d.measure_id)
        then 'Confirmez une mesure applicable à la date de référence.' end,true),
      (case when d.official and not (
        coalesce(nullif(btrim(d.formalities->>'officer'),''),'')<>''
        or (nullif(btrim(d.formalities->>'witness1'),'') is not null and nullif(btrim(d.formalities->>'witness2'),'') is not null
          and lower(btrim(d.formalities->>'witness1')) <> lower(btrim(d.formalities->>'witness2'))))
        then 'Indiquez l’officier public ou ministériel, ou deux témoins distincts (article 1253 CPC).' end,false),
      (case when d.official and coalesce(d.formalities->>'protectedAttendance','') not in ('present','not_present')
        then 'Renseignez la présence de la personne protégée (article 1253 CPC).' end,false),
      (case when d.official and coalesce(d.formalities->>'budget','') <> 'prepared'
        then 'Budget prévisionnel à joindre (article 503 du Code civil).' end,false),
      (case when not exists (select 1 from public.patrimony_inventory_lines l where l.inventory_id=d.id) then 'Le brouillon ne comporte aucune ligne.' end,true),
      (case when exists (select 1 from public.patrimony_inventory_lines l where l.inventory_id=d.id
        and (l.valued_on>d.reference_date or (l.amount is not null and l.valued_on is null))) then 'Une date de valorisation est incohérente.' end,true)
    ) issue(label,blocking) where issue.label is not null
  )
  select coalesce(jsonb_agg(q order by q->>'label',q->>'lineId'),'[]'::jsonb)
  from (
    select jsonb_build_object('label',label,'blocking',false,'lineId',id) q from lines
    union all select jsonb_build_object('label',label,'blocking',blocking) from formal
    union all
    select jsonb_build_object('label','Justificatif indisponible : actualisez son association.','blocking',true,'lineId',e.line_id)
    from public.patrimony_inventory_evidence e cross join draft d
    where e.inventory_id=d.id and e.line_id is not null and not exists (
      select 1 from billing_internal.inventory_documents(d.protected_person_id) v
      where v.document_id=coalesce(e.bank_version_id,e.proof_version_id)
        and v.kind=case when e.bank_version_id is not null then 'bank' else 'proof' end
        and v.object_id=e.object_id and v.object_version is not distinct from e.object_version
    )
  ) problems;
$$;

create function public.get_patrimony_inventory_review(p_dossier uuid,p_inventory uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare draft public.patrimony_inventories%rowtype;
begin
  select * into draft from public.patrimony_inventories where id=p_inventory and protected_person_id=p_dossier;
  if not found or not public.can_read_protected_person(p_dossier) then
    raise exception using errcode='42501',message='Inventaire inaccessible.';
  end if;
  return jsonb_build_object('issues',billing_internal.inventory_issues(draft.id),'measures',(
    select coalesce(jsonb_agg(jsonb_build_object('id',m.id,'type',m.measure_type,'start',coalesce(m.start_date,m.decision_date),
      'end',m.end_date,'reference',m.case_reference) order by coalesce(m.start_date,m.decision_date),m.id),'[]'::jsonb)
    from billing_internal.inventory_measure_candidates(p_dossier,draft.reference_date) m
  ));
end;
$$;

create function public.prepare_patrimony_inventory_validation(
  p_dossier uuid,p_inventory uuid,p_revision integer,p_action text,p_input jsonb
) returns integer language plpgsql security definer set search_path = '' as $$
declare
  draft public.patrimony_inventories%rowtype;
  picked uuid;
  evidence record;
  formal jsonb;
  key text;
  required_line uuid;
begin
  perform billing_internal.require_inventory_writer(p_dossier);
  select * into draft from public.patrimony_inventories where id=p_inventory and protected_person_id=p_dossier for update;
  if not found then raise exception using errcode='42501',message='Inventaire inaccessible.'; end if;
  if p_revision is distinct from draft.revision then raise exception using errcode='40001',message='Révision du brouillon obsolète.'; end if;
  if not draft.draft_open then raise exception using errcode='PIV02',message='Inventaire déjà validé.'; end if;
  if p_action='measure' then
    picked:=(p_input->>'measureId')::uuid;
    if not exists (select 1 from billing_internal.inventory_measure_candidates(p_dossier,draft.reference_date) where id=picked) then
      raise exception using errcode='22023',message='Mesure incompatible avec la date.';
    end if;
    update public.patrimony_inventories set measure_id=picked where id=draft.id;
  elsif p_action='formalities' then
    formal:='{}'::jsonb;
    foreach key in array array['officer','witness1','witness2','protectedAttendance','counsel','deputy','otherAttendees','budget','prescriptions'] loop
      if length(coalesce(p_input->>key,''))>500 then raise exception using errcode='22023',message='Champ de formalité trop long.'; end if;
      formal:=formal || jsonb_build_object(key,btrim(coalesce(p_input->>key,'')));
    end loop;
    update public.patrimony_inventories set formalities=formal where id=draft.id;
  elsif p_action='link' or p_action='unlink' or p_action='right' then
    required_line:=(p_input->>'lineId')::uuid;
    if not exists (select 1 from public.patrimony_inventory_lines l where l.inventory_id=draft.id and l.id=required_line and l.source_key not like 'coverage:%') then
      raise exception using errcode='42501',message='Ligne inaccessible.';
    end if;
    if p_action='link' then
      select * into evidence from billing_internal.inventory_documents(p_dossier)
      where kind=p_input->>'kind' and document_id=(p_input->>'documentId')::uuid;
      if not found then raise exception using errcode='42501',message='Version documentaire inaccessible.'; end if;
      insert into public.patrimony_inventory_evidence(inventory_id,line_id,bank_version_id,proof_version_id,object_id,object_version)
      values(draft.id,required_line,case when evidence.kind='bank' then evidence.document_id end,
        case when evidence.kind='proof' then evidence.document_id end,evidence.object_id,evidence.object_version)
      on conflict do nothing;
    elsif p_action='unlink' then
      delete from public.patrimony_inventory_evidence
      where inventory_id=draft.id and line_id=required_line and id=(p_input->>'evidenceId')::uuid;
    else
      update public.patrimony_inventory_lines set right_nature=nullif(btrim(p_input->>'nature'),'') where id=required_line;
    end if;
  else raise exception using errcode='22023',message='Action inconnue.';
  end if;
  update public.patrimony_inventories set revision=revision+1,updated_at=clock_timestamp()
  where id=draft.id returning revision into p_revision;
  return p_revision;
end;
$$;

create function public.finish_patrimony_inventory(
  p_dossier uuid,p_inventory uuid,p_revision integer,p_action text,p_reason text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  draft public.patrimony_inventories%rowtype;
  person public.protected_persons%rowtype;
  measure public.protection_measures%rowtype;
  version_id uuid;
  next_number integer;
  issues jsonb;
  total_assets numeric;
  total_debts numeric;
  partial_total boolean;
  frozen_lines jsonb;
  frozen_documents jsonb;
  holder text;
  actor_name text;
  reason text:=nullif(btrim(p_reason),'');
begin
  perform billing_internal.require_inventory_writer(p_dossier);
  select * into person from public.protected_persons where id=p_dossier;
  if person.owner_id is distinct from auth.uid() then raise exception using errcode='42501',message='Seul le titulaire du dossier peut valider.'; end if;
  select * into draft from public.patrimony_inventories where id=p_inventory and protected_person_id=p_dossier for update;
  if not found then raise exception using errcode='42501',message='Inventaire inaccessible.'; end if;
  if p_action='validate' then
    select v.id into version_id from public.patrimony_inventory_versions v where v.inventory_id=draft.id and v.draft_revision=p_revision;
    if found then return version_id; end if;
  end if;
  if p_revision is distinct from draft.revision then raise exception using errcode='40001',message='Révision du brouillon obsolète.'; end if;
  if p_action='rectify' then
    if draft.draft_open or reason is null or length(reason)>1500 then raise exception using errcode='PIV02',message='Indiquez le motif de la rectification.'; end if;
    update public.patrimony_inventories set draft_open=true,revision=revision+1,correction_reason=reason,updated_at=clock_timestamp() where id=draft.id;
    return draft.id;
  end if;
  if p_action is distinct from 'validate' or not draft.draft_open then raise exception using errcode='PIV02',message='Inventaire déjà validé.'; end if;
  if draft.reference_date>(now() at time zone 'Europe/Paris')::date then raise exception using errcode='PIV02',message='Date de référence invalide.'; end if;

  -- Hold the verified object until the frozen references are visible to the Storage trigger.
  perform 1 from storage.objects o join public.patrimony_inventory_evidence e on e.object_id=o.id
    where e.inventory_id=draft.id and e.line_id is not null order by o.id for share of o;
  issues:=billing_internal.inventory_issues(draft.id);
  if exists (select 1 from jsonb_array_elements(issues) issue where (issue->>'blocking')::boolean) then
    raise exception using errcode='PIV02',message='Corrigez les points bloquants avant la validation.';
  end if;
  if length(coalesce(reason,''))>1500 or (jsonb_array_length(issues)>0 and reason is null) then
    raise exception using errcode='PIV03',message='Un motif est obligatoire pour valider avec réserves.';
  end if;
  select m.* into measure from public.protection_measures m where m.id=draft.measure_id and m.protected_person_id=p_dossier for share;
  if not found or not exists (select 1 from billing_internal.inventory_measure_candidates(p_dossier,draft.reference_date) m where m.id=measure.id) then
    raise exception using errcode='PIV02',message='La mesure n’est plus applicable à la date de référence.';
  end if;
  select nullif(btrim(concat_ws(' ',p.first_name,p.last_name)),'') into actor_name from public.profiles p where p.id=auth.uid();
  holder:=coalesce(nullif(btrim(concat_ws(' ',measure.representative_first_name,measure.representative_last_name)),''),actor_name);
  if holder is null or actor_name is null then raise exception using errcode='PIV02',message='Renseignez l’identité du titulaire avant validation.'; end if;

  select coalesce(sum(round(l.amount*coalesce(l.share_percent,100))) filter(where l.section<>'debts'),0),
    coalesce(sum(round(l.amount*coalesce(l.share_percent,100))) filter(where l.section='debts'),0),
    coalesce(bool_or(l.value_state='unknown' or (l.presence_uncertain and l.presence_confirmed_at is null)),false),
    jsonb_agg(to_jsonb(l) - 'edited_by' - 'presence_confirmed_by' - 'confirmed_by' order by l.section,l.designation,l.id)
  into total_assets,total_debts,partial_total,frozen_lines
  from public.patrimony_inventory_lines l where l.inventory_id=draft.id;
  if greatest(abs(total_assets),abs(total_debts),abs(total_assets-total_debts)) > 9007199254740991 then
    raise exception using errcode='PIV02',message='Les totaux dépassent la précision prise en charge.';
  end if;
  select coalesce(max(v.version_number),0)+1 into next_number from public.patrimony_inventory_versions v where v.inventory_id=draft.id;
  version_id:=gen_random_uuid();
  -- Keep the exact link UUID in the immutable snapshot for authorized downloads.
  select coalesce(jsonb_agg(jsonb_build_object('id',gen_random_uuid(),'lineId',e.line_id,'kind',d.kind,
    'documentId',d.document_id,'name',d.name,'version',d.version_number,'sha256',d.sha256,
    'objectId',d.object_id,'objectVersion',d.object_version) order by e.line_id,d.kind,d.document_id),'[]'::jsonb)
  into frozen_documents
  from public.patrimony_inventory_evidence e join billing_internal.inventory_documents(p_dossier) d
    on d.kind=case when e.bank_version_id is null then 'proof' else 'bank' end
    and d.document_id=coalesce(e.bank_version_id,e.proof_version_id)
    and d.object_id=e.object_id and d.object_version is not distinct from e.object_version
  where e.inventory_id=draft.id and e.line_id is not null;
  if jsonb_array_length(frozen_documents)<>(select count(*) from public.patrimony_inventory_evidence e where e.inventory_id=draft.id and e.line_id is not null) then
    raise exception using errcode='PIV02',message='Une version documentaire a changé. Vérifiez le justificatif.';
  end if;
  insert into public.patrimony_inventory_versions(id,inventory_id,version_number,draft_revision,validated_by,snapshot)
  values(version_id,draft.id,next_number,p_revision,auth.uid(),jsonb_build_object(
    'referenceDate',draft.reference_date,'person',concat_ws(' ',person.first_name,person.last_name),'birthDate',person.birth_date,
    'measure',jsonb_build_object('id',measure.id,'type',measure.measure_type,'start',measure.start_date,'end',measure.end_date,
      'decision',measure.decision_date,'reference',measure.case_reference,'court',nullif(concat_ws(' ',measure.court_name,measure.court_city),'')),
    'holder',holder,'author',actor_name,'lines',frozen_lines,'issues',issues,'reserve',reason,
    'correctionReason',draft.correction_reason,'formalities',draft.formalities,
    'totals',jsonb_build_object('assets',total_assets,'debts',total_debts,'net',total_assets-total_debts,'partial',partial_total),
    'documents',frozen_documents));
  insert into public.patrimony_inventory_evidence(id,inventory_id,version_id,bank_version_id,proof_version_id,object_id,object_version)
  select (x->>'id')::uuid,draft.id,version_id,
    case when x->>'kind'='bank' then (x->>'documentId')::uuid end,
    case when x->>'kind'='proof' then (x->>'documentId')::uuid end,
    (x->>'objectId')::uuid,x->>'objectVersion'
  from jsonb_array_elements(frozen_documents) x;
  update public.patrimony_inventories set draft_open=false,revision=revision+1,updated_at=clock_timestamp() where id=draft.id;
  return version_id;
end;
$$;

revoke all on function billing_internal.protect_inventory_evidence_object(),
 billing_internal.inventory_documents(uuid),billing_internal.inventory_measure_candidates(uuid,date),
 billing_internal.inventory_issues(uuid) from public,anon,authenticated,service_role;
revoke all on function public.list_patrimony_inventory_documents(uuid),public.get_patrimony_inventory_evidence(uuid,uuid,uuid),
 public.get_patrimony_inventory_review(uuid,uuid),public.prepare_patrimony_inventory_validation(uuid,uuid,integer,text,jsonb),
 public.finish_patrimony_inventory(uuid,uuid,integer,text,text) from public,anon,authenticated,service_role;
grant execute on function public.list_patrimony_inventory_documents(uuid),public.get_patrimony_inventory_evidence(uuid,uuid,uuid),
 public.get_patrimony_inventory_review(uuid,uuid),public.prepare_patrimony_inventory_validation(uuid,uuid,integer,text,jsonb),
 public.finish_patrimony_inventory(uuid,uuid,integer,text,text) to authenticated;

do $install$
declare collector regprocedure; definition text;
  anchor constant text := '(''patrimony_inventory_lines'',''patrimony_inventories'',''inventory_id'',''id''),';
begin
  foreach collector in array array['billing_internal.collect_erasure_rows(uuid)'::regprocedure,
    'billing_internal.collect_one_dossier_erasure_rows(uuid)'::regprocedure]
  loop
    definition:=pg_get_functiondef(collector);
    if strpos(definition,anchor)=0 then raise exception 'Ancrage du collecteur d’effacement introuvable.'; end if;
    execute replace(definition,anchor,anchor || $edges$
    ('patrimony_inventory_versions','patrimony_inventories','inventory_id','id'),
    ('patrimony_inventory_evidence','patrimony_inventories','inventory_id','id'),$edges$);
  end loop;
end;
$install$;

create or replace function public.change_patrimony_inventory_item(
  p_dossier uuid, p_action text, p_item uuid, p_category text, p_designation text, p_date date, p_amount numeric
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare item public.patrimony_inventory_items%rowtype;
begin
  perform billing_internal.require_inventory_writer(p_dossier);
  if p_date is not null and (not isfinite(p_date) or p_date > (now() at time zone 'Europe/Paris')::date) then
    raise exception using errcode = '22023', message = 'Date invalide.';
  end if;
  if p_action = 'add' then
    insert into public.patrimony_inventory_items(protected_person_id, category, designation, acquired_on, created_by)
    values (p_dossier, p_category, btrim(p_designation), p_date, auth.uid()) returning * into item;
  else
    select * into item from public.patrimony_inventory_items
      where id = p_item and protected_person_id = p_dossier for update;
    if not found then raise exception using errcode = '42501', message = 'Bien inaccessible.'; end if;
    if p_action = 'estimate' and p_amount is not null and p_date is not null
      and (item.acquired_on is null or p_date >= item.acquired_on)
      and (item.disposed_on is null or p_date <= item.disposed_on) then
      insert into public.patrimony_inventory_estimates(item_id, estimated_on, amount, entered_by)
      values(item.id, p_date, p_amount, auth.uid());
    elsif p_action = 'dispose' and p_date is not null and item.disposed_on is null
      and (item.acquired_on is null or p_date >= item.acquired_on) then
      update public.patrimony_inventory_items set disposed_on = p_date where id = item.id;
    else raise exception using errcode = '22023', message = 'Action ou date incompatible avec le bien.';
    end if;
  end if;
  return item.id;
end;
$$;

create or replace function public.change_patrimony_inventory(
  p_dossier uuid, p_inventory uuid, p_revision integer, p_action text, p_input jsonb
)
returns integer language plpgsql security definer set search_path = '' as $$
<<input_values>>
declare
  draft public.patrimony_inventories%rowtype;
  line public.patrimony_inventory_lines%rowtype;
  amount numeric;
  valued_on date;
  value_state text;
  source text;
  category text;
  section text;
  item_id uuid;
  estimate_id uuid;
  acquired_on date;
begin
  perform billing_internal.require_inventory_writer(p_dossier);
  select * into draft from public.patrimony_inventories where id = p_inventory and protected_person_id = p_dossier for update;
  if not found then raise exception using errcode = '42501', message = 'Inventaire inaccessible.'; end if;
  if not draft.draft_open then raise exception using errcode='PIV02',message='Inventaire déjà validé.'; end if;
  if p_revision is distinct from draft.revision then
    raise exception using errcode = '40001', message = 'Ce brouillon a changé. Rechargez la page avant de réessayer.';
  end if;
  if p_action = 'refresh' then
    perform billing_internal.refresh_inventory_sources(draft.id, p_dossier, draft.reference_date);
  elsif p_action = 'presence' then
    -- A declaration is scoped to this draft and cannot restore a dated-out item.
    update public.patrimony_inventory_lines l
    set presence_confirmed_at = clock_timestamp(), presence_confirmed_by = auth.uid()
    where l.inventory_id = draft.id and l.id = (p_input->>'lineId')::uuid
      and l.presence_uncertain and l.presence_confirmed_at is null
      and exists (
        select 1 from billing_internal.inventory_sources(p_dossier, draft.reference_date) s
        where s.source_key = l.source_key and s.presence_uncertain
      );
    if not found then
      raise exception using errcode = 'PIV01', message = 'La source a changé. Actualisez le brouillon avant de confirmer la présence.';
    end if;
  elsif p_action = 'confirm' then
    update public.patrimony_inventory_lines l set confirmed_at = clock_timestamp(), confirmed_by = auth.uid()
    where l.inventory_id = draft.id and l.amount is not null and l.valued_on < draft.reference_date and l.confirmed_at is null;
  elsif p_action in ('edit', 'add') then
    amount := (p_input->>'amount')::numeric;
    valued_on := (p_input->>'valuedOn')::date;
    value_state := p_input->>'valueState';
    if value_state is null or value_state not in ('known','unknown','absent','not_applicable')
      or ((value_state = 'known') <> (amount is not null))
      or ((amount is null) <> (valued_on is null))
      or (valued_on is not null and (not isfinite(valued_on) or valued_on > draft.reference_date))
      or (amount is not null and (abs(amount) > 999999999999.99 or amount <> round(amount,2))) then
      raise exception using errcode = '22023', message = 'Valeur ou date d’estimation invalide.';
    end if;
    if p_action = 'edit' then
      select * into line from public.patrimony_inventory_lines l where l.id = (p_input->>'lineId')::uuid and l.inventory_id = draft.id;
      if not found then raise exception using errcode = '42501', message = 'Ligne inaccessible.'; end if;
      if (line.source_key like 'coverage:%' and amount is not null)
        or (amount < 0 and line.section <> 'accounts') then
        raise exception using errcode = '22023', message = 'Valeur incompatible avec cette rubrique.';
      end if;
      update public.patrimony_inventory_lines l set amount = input_values.amount,
        valued_on = input_values.valued_on, value_state = input_values.value_state,
        note = nullif(btrim(p_input->>'note'), ''), share_percent = (p_input->>'sharePercent')::numeric,
        edited_by = auth.uid(), edited_at = clock_timestamp(),
        confirmed_at = case when (l.amount,l.valued_on) is not distinct from
          (input_values.amount,input_values.valued_on) then l.confirmed_at end,
        confirmed_by = case when (l.amount,l.valued_on) is not distinct from
          (input_values.amount,input_values.valued_on) then l.confirmed_by end
      where l.id = line.id;
    else
      category := p_input->>'category';
      section := p_input->>'section';
      if section is null or section not in ('accounts','property','other','debts') or (amount < 0 and section <> 'accounts')
        or value_state not in ('known','unknown')
        or (section = 'other' and (category is null or category not in (
          'vehicle','furniture','appliances','jewelry','valuables','collection','art','receivable','other'
        ))) then raise exception using errcode = '22023', message = 'Complément invalide.'; end if;
      source := 'manual:' || gen_random_uuid();
      if p_input->>'keep' = 'true' then
        if section <> 'other' then raise exception using errcode = '22023', message = 'Ce bien relève d’un autre registre.'; end if;
        acquired_on := (p_input->>'acquiredOn')::date;
        if acquired_on is not null and (acquired_on > draft.reference_date or valued_on < acquired_on) then
          raise exception using errcode = '22023', message = 'Date d’acquisition incompatible.';
        end if;
        item_id := public.change_patrimony_inventory_item(p_dossier,'add',null,category,p_input->>'designation',acquired_on,null);
        if amount is not null then
          insert into public.patrimony_inventory_estimates(item_id,estimated_on,amount,entered_by)
          values (item_id,valued_on,amount,auth.uid()) returning id into estimate_id;
        end if;
        source := 'item:' || item_id;
      end if;
      delete from public.patrimony_inventory_lines l
      where l.inventory_id = draft.id and l.source_key = 'coverage:' || input_values.section;
      insert into public.patrimony_inventory_lines(
        inventory_id,source_key,section,designation,category,amount,value_state,valued_on,provenance,
        source_amount,source_valued_on,source_estimate_id,edited_by,edited_at,presence_uncertain
      ) values (
        draft.id,source,section,btrim(p_input->>'designation'),category,amount,value_state,valued_on,
        case when item_id is null then 'Complément de cet inventaire' else 'Registre des biens complémentaires' end,
        case when item_id is not null then amount end,case when item_id is not null then valued_on end,estimate_id,
        case when item_id is null then auth.uid() end,case when item_id is null then clock_timestamp() end,
        item_id is not null and acquired_on is null
      );
    end if;
  else raise exception using errcode = '22023', message = 'Action inconnue.';
  end if;
  update public.patrimony_inventories set revision = revision + 1, updated_at = clock_timestamp() where id = draft.id
  returning revision into p_revision;
  return p_revision;
end;
$$;
