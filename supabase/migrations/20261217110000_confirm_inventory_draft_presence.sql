-- Keep dossier source dates intact. Presence is declared for a draft line.
alter table public.patrimony_inventory_lines
  add column presence_confirmed_at timestamptz,
  add column presence_confirmed_by uuid references auth.users(id) on delete set null;

create or replace function billing_internal.refresh_inventory_sources(p_inventory uuid, p_dossier uuid, p_date date)
returns void language plpgsql set search_path = '' as $$
begin
  with prepared as materialized (
    select s.* from billing_internal.inventory_sources(p_dossier, p_date) s
    where not (s.source_key like 'coverage:%' and exists (
      select 1 from public.patrimony_inventory_lines l
      where l.inventory_id = p_inventory and l.section = s.section and l.source_key like 'manual:%'
    ))
  ), saved as (
    insert into public.patrimony_inventory_lines as l (
      inventory_id, source_key, section, designation, category, amount, value_state, valued_on, provenance,
      source_amount, source_valued_on, source_estimate_id, presence_uncertain
    )
    select p_inventory, s.source_key, s.section, s.designation, s.category, s.amount, s.value_state,
      s.valued_on, s.provenance, s.amount, s.valued_on, s.estimate_id, s.presence_uncertain from prepared s
    on conflict (inventory_id, source_key) do update set
      designation = excluded.designation, category = excluded.category, provenance = excluded.provenance,
      source_amount = excluded.source_amount, source_valued_on = excluded.source_valued_on,
      source_estimate_id = excluded.source_estimate_id, presence_uncertain = excluded.presence_uncertain,
      presence_confirmed_at = case when excluded.presence_uncertain and l.presence_uncertain then l.presence_confirmed_at end,
      presence_confirmed_by = case when excluded.presence_uncertain and l.presence_uncertain then l.presence_confirmed_by end,
      amount = case when l.edited_at is null then excluded.amount else l.amount end,
      value_state = case when l.edited_at is null then excluded.value_state else l.value_state end,
      valued_on = case when l.edited_at is null then excluded.valued_on else l.valued_on end,
      confirmed_at = case when l.edited_at is not null or
        (l.source_amount, l.source_valued_on, l.source_estimate_id) is not distinct from
        (excluded.source_amount, excluded.source_valued_on, excluded.source_estimate_id) then l.confirmed_at end,
      confirmed_by = case when l.edited_at is not null or
        (l.source_amount, l.source_valued_on, l.source_estimate_id) is not distinct from
        (excluded.source_amount, excluded.source_valued_on, excluded.source_estimate_id) then l.confirmed_by end
    returning source_key
  )
  delete from public.patrimony_inventory_lines l
  where l.inventory_id = p_inventory and l.source_key not like 'manual:%'
    and (l.edited_at is null or l.source_key like 'coverage:%')
    and not exists (select 1 from saved s where s.source_key = l.source_key);

  update public.patrimony_inventory_lines l set presence_uncertain = true, presence_confirmed_at = null, presence_confirmed_by = null
  where l.inventory_id = p_inventory and l.source_key not like 'manual:%' and l.edited_at is not null
    and not exists (select 1 from billing_internal.inventory_sources(p_dossier, p_date) s where s.source_key = l.source_key);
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

