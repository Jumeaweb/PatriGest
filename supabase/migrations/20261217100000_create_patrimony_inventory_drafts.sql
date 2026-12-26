create table public.patrimony_inventories (
  id uuid primary key default gen_random_uuid(),
  protected_person_id uuid not null references public.protected_persons(id) on delete cascade,
  reference_date date not null,
  measure_id uuid references public.protection_measures(id) on delete set null,
  revision integer not null default 1 check (revision > 0),
  created_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default clock_timestamp(),
  unique (protected_person_id, reference_date)
);

create table public.patrimony_inventory_items (
  id uuid primary key default gen_random_uuid(),
  protected_person_id uuid not null references public.protected_persons(id) on delete cascade,
  category text not null check (category in ('vehicle','furniture','appliances','jewelry','valuables','collection','art','receivable','other')),
  designation text not null check (char_length(btrim(designation)) between 1 and 200),
  acquired_on date,
  disposed_on date,
  created_by uuid references auth.users(id) on delete set null,
  check (disposed_on is null or acquired_on is null or disposed_on >= acquired_on)
);

create index patrimony_inventory_items_dossier on public.patrimony_inventory_items(protected_person_id);

create table public.patrimony_inventory_estimates (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.patrimony_inventory_items(id) on delete cascade,
  estimated_on date not null,
  amount numeric(14,2) not null check (amount >= 0),
  entered_by uuid references auth.users(id) on delete set null,
  entered_at timestamptz not null default clock_timestamp()
);

create index patrimony_inventory_estimates_history on public.patrimony_inventory_estimates(item_id, estimated_on desc, entered_at desc);

create table public.patrimony_inventory_lines (
  id uuid primary key default gen_random_uuid(),
  inventory_id uuid not null references public.patrimony_inventories(id) on delete cascade,
  source_key text not null,
  section text not null check (section in ('accounts','property','other','debts')),
  designation text not null check (char_length(btrim(designation)) between 1 and 300),
  category text,
  amount numeric(14,2),
  value_state text not null check (value_state in ('known','unknown','absent','not_applicable')),
  valued_on date,
  provenance text not null,
  source_amount numeric(14,2),
  source_valued_on date,
  source_estimate_id uuid references public.patrimony_inventory_estimates(id) on delete set null,
  presence_uncertain boolean not null default false,
  edited_by uuid references auth.users(id) on delete set null,
  edited_at timestamptz,
  note text check (char_length(note) <= 1500),
  share_percent numeric(5,2) check (share_percent > 0 and share_percent <= 100),
  confirmed_at timestamptz,
  confirmed_by uuid references auth.users(id) on delete set null,
  unique (inventory_id, source_key),
  check ((value_state = 'known') = (amount is not null)),
  check (value_state = 'known' or valued_on is null)
);

alter table public.patrimony_inventories enable row level security;
alter table public.patrimony_inventory_items enable row level security;
alter table public.patrimony_inventory_estimates enable row level security;
alter table public.patrimony_inventory_lines enable row level security;
revoke all on public.patrimony_inventories, public.patrimony_inventory_items,
  public.patrimony_inventory_estimates, public.patrimony_inventory_lines from public, anon, authenticated;
grant select on public.patrimony_inventories, public.patrimony_inventory_items,
  public.patrimony_inventory_estimates, public.patrimony_inventory_lines to authenticated;

create policy inventory_read on public.patrimony_inventories for select to authenticated
  using (public.can_read_protected_person(protected_person_id));
create policy inventory_item_read on public.patrimony_inventory_items for select to authenticated
  using (public.can_read_protected_person(protected_person_id));
create policy inventory_estimate_read on public.patrimony_inventory_estimates for select to authenticated
  using (exists (select 1 from public.patrimony_inventory_items i where i.id = item_id));
create policy inventory_line_read on public.patrimony_inventory_lines for select to authenticated
  using (exists (select 1 from public.patrimony_inventories i where i.id = inventory_id));

-- Same lock as dossier erasure. The collector already follows typed foreign keys.
create function billing_internal.require_inventory_writer(p_dossier uuid)
returns void language plpgsql set search_path = '' as $$
begin
  perform billing_internal.lock_dossier_erasure(p_dossier);
  perform 1 from public.protected_persons d where d.id = p_dossier and d.status = 'active' for update;
  if not found or auth.uid() is null or not public.can_manage_protected_person(p_dossier)
    or exists (select 1 from billing_internal.dossier_erasure_jobs j where j.dossier_id = p_dossier and j.sealed_at is not null)
  then raise exception using errcode = '42501', message = 'Dossier inaccessible en écriture.';
  end if;
end;
$$;

create function billing_internal.inventory_sources(p_dossier uuid, p_date date)
returns table (source_key text, section text, designation text, category text, amount numeric,
  valued_on date, provenance text, presence_uncertain boolean, estimate_id uuid, value_state text)
language sql stable set search_path = '' as $$
  with sources as (
    select 'account:' || a.id as source_key, 'accounts'::text as section, left(a.account_name, 300) as designation,
      null::text as category,
      case when a.account_type in ('life_insurance','other_investment','securities_account')
        then coalesce(v.value, case when a.initial_balance_date <= p_date then a.initial_balance end)
        when a.initial_balance_date <= p_date then a.initial_balance + t.delta end as amount,
      case when a.account_type in ('life_insurance','other_investment','securities_account')
        then coalesce(v.valuation_date, case when a.initial_balance_date <= p_date then a.initial_balance_date end)
        when a.initial_balance_date <= p_date then p_date end as valued_on,
      case when a.account_type in ('life_insurance','other_investment','securities_account')
        then 'Valorisation du placement' else 'Solde du journal à la date de référence' end as provenance,
      a.opening_date is null or a.status = 'closed' and a.closing_date is null as presence_uncertain,
      null::uuid as estimate_id
    from public.financial_accounts a
    left join lateral (
      select av.value, av.valuation_date from public.account_valuations av
      where av.financial_account_id = a.id and av.valuation_date <= p_date
      order by av.valuation_date desc, av.created_at desc, av.id desc limit 1
    ) v on a.account_type in ('life_insurance','other_investment','securities_account')
    left join lateral (
      select coalesce(sum(case when x.transaction_type in ('income','transfer_in') then x.amount else -x.amount end), 0) as delta
      from public.transactions x where x.financial_account_id = a.id and x.cancelled_at is null
        and x.transaction_date <= p_date
    ) t on a.account_type not in ('life_insurance','other_investment','securities_account')
    where a.protected_person_id = p_dossier and (a.opening_date is null or a.opening_date <= p_date)
      and (a.closing_date is null or a.closing_date > p_date)
    union all
    select 'property:' || p.id, 'property', left(p.designation, 300), null,
      case when p.valuation_date <= p_date then p.estimated_value end,
      case when p.valuation_date <= p_date and p.estimated_value is not null then p.valuation_date end,
      'Estimation de la fiche du bien', p.entry_date is null or p.status = 'disposed' and p.disposal_date is null, null
    from public.real_estate_properties p where p.protected_person_id = p_dossier
      and (p.entry_date is null or p.entry_date <= p_date) and (p.disposal_date is null or p.disposal_date > p_date)
    union all
    select 'debt:' || d.id, 'debts', left(d.designation, 300), null,
      coalesce(b.remaining_balance, case when d.current_balance_date <= p_date then d.current_balance end,
        case when d.start_date <= p_date then d.initial_amount end),
      coalesce(b.balance_date, case when d.current_balance_date <= p_date and d.current_balance is not null then d.current_balance_date end,
        case when d.start_date <= p_date and d.initial_amount is not null then d.start_date end),
      'Situation datée de la dette', d.start_date is null or d.status = 'settled' and d.settled_at is null, null
    from public.debts d
    left join lateral (
      select db.remaining_balance, db.balance_date from public.debt_balances db
      where db.debt_id = d.id and db.balance_date <= p_date and db.cancelled_at is null
      order by db.balance_date desc, db.created_at desc, db.id desc limit 1
    ) b on true
    where d.protected_person_id = p_dossier and (d.start_date is null or d.start_date <= p_date)
      and (d.settled_at is null or d.settled_at > p_date)
    union all
    select 'item:' || i.id, 'other', i.designation, i.category, e.amount, e.estimated_on,
      'Registre des biens complémentaires', i.acquired_on is null, e.id
    from public.patrimony_inventory_items i
    left join lateral (
      select x.id, x.amount, x.estimated_on from public.patrimony_inventory_estimates x
      where x.item_id = i.id and x.estimated_on <= p_date
      order by x.estimated_on desc, x.entered_at desc, x.id desc limit 1
    ) e on true
    where i.protected_person_id = p_dossier and (i.acquired_on is null or i.acquired_on <= p_date)
      and (i.disposed_on is null or i.disposed_on > p_date)
  )
  select s.*, case when s.amount is null then 'unknown' else 'known' end from sources s
  union all
  select 'coverage:' || c.section, c.section, 'Situation de la rubrique', null, null, null,
    case when a.category is null then 'Aucune source disponible à cette date' else 'Absence déclarée dans le dossier' end,
    false, null, case when a.category is null then 'unknown' else 'absent' end
  from (values ('accounts',''),('property','real_estate'),('other',''),('debts','active_debt')) c(section, absence_category)
  left join public.patrimony_absence_confirmations a on a.protected_person_id = p_dossier
    and a.category::text = c.absence_category and (a.confirmed_at at time zone 'Europe/Paris')::date = p_date
  where not exists (select 1 from sources s where s.section = c.section);
$$;

create function billing_internal.refresh_inventory_sources(p_inventory uuid, p_dossier uuid, p_date date)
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
  where l.inventory_id = p_inventory and l.source_key not like 'manual:%' and l.edited_at is null
    and not exists (select 1 from saved s where s.source_key = l.source_key);

  update public.patrimony_inventory_lines l set presence_uncertain = true
  where l.inventory_id = p_inventory and l.source_key not like 'manual:%' and l.edited_at is not null
    and not exists (select 1 from billing_internal.inventory_sources(p_dossier, p_date) s where s.source_key = l.source_key);
end;
$$;

create function public.open_patrimony_inventory(p_dossier uuid, p_date date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare draft_id uuid;
begin
  perform billing_internal.require_inventory_writer(p_dossier);
  if p_date is null or not isfinite(p_date) or p_date > (now() at time zone 'Europe/Paris')::date then
    raise exception using errcode = '22023', message = 'Date de référence invalide.';
  end if;
  select i.id into draft_id from public.patrimony_inventories i
  where i.protected_person_id = p_dossier and i.reference_date = p_date;
  if found then return draft_id; end if;
  insert into public.patrimony_inventories(protected_person_id, reference_date, measure_id, created_by)
  select p_dossier, p_date, case when count(*) = 1 then (array_agg(m.id))[1] end, auth.uid()
  from public.protection_measures m where m.protected_person_id = p_dossier
    and coalesce(m.start_date, m.decision_date) <= p_date and (m.end_date is null or m.end_date >= p_date)
  returning id into draft_id;
  perform billing_internal.refresh_inventory_sources(draft_id, p_dossier, p_date);
  return draft_id;
end;
$$;

create function public.change_patrimony_inventory_item(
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
      and (item.disposed_on is null or p_date < item.disposed_on) then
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

create function public.change_patrimony_inventory(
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

revoke all on function billing_internal.require_inventory_writer(uuid),
  billing_internal.inventory_sources(uuid,date), billing_internal.refresh_inventory_sources(uuid,uuid,date)
  from public, anon, authenticated, service_role;
revoke all on function public.open_patrimony_inventory(uuid,date),
  public.change_patrimony_inventory(uuid,uuid,integer,text,jsonb),
  public.change_patrimony_inventory_item(uuid,text,uuid,text,text,date,numeric) from public, anon, authenticated, service_role;
grant execute on function public.open_patrimony_inventory(uuid,date),
  public.change_patrimony_inventory(uuid,uuid,integer,text,jsonb),
  public.change_patrimony_inventory_item(uuid,text,uuid,text,text,date,numeric) to authenticated;

-- Both collectors enumerate relations explicitly before checking the real foreign keys.
do $install$
declare
  collector regprocedure;
  definition text;
  anchor constant text := '(''management_periods'',''protected_persons'',''protected_person_id'',''id''),';
begin
  foreach collector in array array[
    'billing_internal.collect_erasure_rows(uuid)'::regprocedure,
    'billing_internal.collect_one_dossier_erasure_rows(uuid)'::regprocedure
  ] loop
    definition := pg_get_functiondef(collector);
    if strpos(definition, anchor) = 0 then
      raise exception 'Ancrage du collecteur d’effacement introuvable.';
    end if;
    execute replace(definition, anchor, anchor || $edges$
    ('patrimony_inventories','protected_persons','protected_person_id','id'),
    ('patrimony_inventory_items','protected_persons','protected_person_id','id'),
    ('patrimony_inventory_estimates','patrimony_inventory_items','item_id','id'),
    ('patrimony_inventory_lines','patrimony_inventories','inventory_id','id'),$edges$);
  end loop;
end;
$install$;
