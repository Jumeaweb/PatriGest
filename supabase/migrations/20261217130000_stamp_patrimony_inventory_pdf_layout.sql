-- Freeze the layout for future versions without rewriting any existing snapshot.
create function billing_internal.set_patrimony_inventory_pdf_layout()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.snapshot := new.snapshot || jsonb_build_object('pdfLayout', 2);
  if new.snapshot->'issues' = '[]'::jsonb then
    new.snapshot := new.snapshot || jsonb_build_object('reserve', null::text);
  end if;
  return new;
end;
$$;

revoke all on function billing_internal.set_patrimony_inventory_pdf_layout() from public, anon, authenticated, service_role;
create trigger stamp_patrimony_inventory_pdf_layout
before insert on public.patrimony_inventory_versions
for each row execute function billing_internal.set_patrimony_inventory_pdf_layout();

create or replace function billing_internal.inventory_issues(p_inventory uuid)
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
      (case when l.valued_on>d.reference_date or (l.amount is not null and l.valued_on is null) then 'Une date de valorisation est incohérente.' end),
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
      (case when not exists (select 1 from public.patrimony_inventory_lines l where l.inventory_id=d.id) then 'Le brouillon ne comporte aucune ligne.' end,true)
    ) issue(label,blocking) where issue.label is not null
  )
  select coalesce(jsonb_agg(q order by q->>'label',q->>'lineId'),'[]'::jsonb)
  from (
    select jsonb_build_object('label',label,'blocking',label='Une date de valorisation est incohérente.','lineId',id) q from lines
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
