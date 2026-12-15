create table public.bank_classification_preferences (
  id uuid primary key default gen_random_uuid(),
  protected_person_id uuid not null references public.protected_persons(id) on delete cascade,
  identity_version smallint not null default 1 check (identity_version = 1),
  creditor_ics text not null check (billing_internal.normalize_bank_label_ics(creditor_ics) is not distinct from creditor_ics),
  official_category_id uuid not null references public.categories(id),
  classification_precision text check (classification_precision is null or
    (classification_precision = btrim(classification_precision) and
      char_length(classification_precision) between 1 and 160 and classification_precision !~ '[[:cntrl:]]')),
  revision integer not null default 1 check (revision > 0),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  created_by uuid not null,
  updated_by uuid not null,
  unique (protected_person_id, identity_version, creditor_ics)
);

create index bank_classification_preferences_category_idx on public.bank_classification_preferences(official_category_id);

create table public.bank_classification_preference_events (
  id uuid primary key default gen_random_uuid(),
  protected_person_id uuid not null references public.protected_persons(id) on delete cascade,
  preference_id uuid not null,
  actor_id uuid not null,
  occurred_at timestamptz not null default clock_timestamp(),
  operation text not null check (operation in ('create', 'update', 'delete')),
  revision integer not null check (revision > 0)
);

create index bank_classification_preference_events_dossier_idx
  on public.bank_classification_preference_events(protected_person_id);

alter table public.bank_classification_preferences enable row level security;
alter table public.bank_classification_preference_events enable row level security;
revoke all on public.bank_classification_preferences, public.bank_classification_preference_events
  from public, anon, authenticated, service_role;
grant select on public.bank_classification_preferences to authenticated;
create policy bank_classification_preferences_read on public.bank_classification_preferences
for select to authenticated using (public.can_manage_protected_person(protected_person_id));

create function public.save_bank_classification_preference(
  p_dossier_id uuid, p_category_id uuid, p_precision text default null,
  p_ics text default null, p_preference_id uuid default null, p_expected_revision integer default null
)
returns public.bank_classification_preferences language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := billing_internal.require_bank_label_preference_writer(p_dossier_id);
  value public.bank_classification_preferences;
  normalized_ics text;
  clean_precision text := nullif(btrim(p_precision), '');
  needs_precision boolean;
begin
  -- V1 identifies SEPA debits only.
  select requires_precision into needs_precision from public.categories
  where id = p_category_id and active and is_system and owner_id is null
    and official_code is not null and official_category_id is null and usage = 'expense'
  for share;
  if not found or needs_precision <> (clean_precision is not null)
    or char_length(clean_precision) > 160 or clean_precision ~ '[[:cntrl:]]'
    or (clean_precision is not null and clean_precision !~ '[^[:space:]]') then
    raise exception using errcode = '22023', message = 'Rubrique ou précision incompatible.';
  end if;
  if p_preference_id is null then
    normalized_ics := billing_internal.normalize_bank_label_ics(p_ics);
    if p_expected_revision is not null or normalized_ics is null then
      raise exception using errcode = '22023', message = 'Identité bancaire invalide.';
    end if;
    insert into public.bank_classification_preferences(protected_person_id, creditor_ics, official_category_id,
      classification_precision, created_by, updated_by)
    values (p_dossier_id, normalized_ics, p_category_id, clean_precision, actor, actor)
    on conflict (protected_person_id, identity_version, creditor_ics) do nothing returning * into value;
  else
    if p_ics is not null or p_expected_revision is null or p_expected_revision < 1 then
      raise exception using errcode = '22023', message = 'Révision invalide.';
    end if;
    update public.bank_classification_preferences set official_category_id = p_category_id,
      classification_precision = clean_precision, revision = revision + 1, updated_at = clock_timestamp(), updated_by = actor
    where id = p_preference_id and protected_person_id = p_dossier_id and revision = p_expected_revision
    returning * into value;
  end if;
  if value.id is null then raise exception using errcode = '40001', message = 'Préférence modifiée. Actualisez la liste.'; end if;
  insert into public.bank_classification_preference_events(protected_person_id, preference_id, actor_id, operation, revision)
  values (p_dossier_id, value.id, actor, case when p_preference_id is null then 'create' else 'update' end, value.revision);
  return value;
end;
$$;

create function public.delete_bank_classification_preference(p_dossier_id uuid, p_preference_id uuid, p_expected_revision integer)
returns void language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := billing_internal.require_bank_label_preference_writer(p_dossier_id);
  removed uuid;
begin
  if p_preference_id is null or p_expected_revision is null or p_expected_revision < 1 then
    raise exception using errcode = '22023', message = 'Révision invalide.';
  end if;
  delete from public.bank_classification_preferences
  where id = p_preference_id and protected_person_id = p_dossier_id and revision = p_expected_revision returning id into removed;
  if removed is null then raise exception using errcode = '40001', message = 'Préférence modifiée. Actualisez la liste.'; end if;
  insert into public.bank_classification_preference_events(protected_person_id, preference_id, actor_id, operation, revision)
  values (p_dossier_id, removed, actor, 'delete', p_expected_revision);
end;
$$;

revoke all on function public.save_bank_classification_preference(uuid,uuid,text,text,uuid,integer),
  public.delete_bank_classification_preference(uuid,uuid,integer) from public, anon, authenticated, service_role;
grant execute on function public.save_bank_classification_preference(uuid,uuid,text,text,uuid,integer),
  public.delete_bank_classification_preference(uuid,uuid,integer) to authenticated;

do $install$
declare
  target regprocedure;
  definition text;
  anchor constant text := '(''bank_label_preference_events'',''protected_persons'',''protected_person_id'',''id''),';
begin
  foreach target in array array['billing_internal.collect_erasure_rows(uuid)'::regprocedure,
    'billing_internal.collect_one_dossier_erasure_rows(uuid)'::regprocedure] loop
    definition := pg_get_functiondef(target);
    if (length(definition) - length(replace(definition, anchor, ''))) <> length(anchor) then
      raise exception 'Point d’intégration de l’effacement introuvable ou ambigu.';
    end if;
    execute replace(definition, anchor, anchor || E'\n    '
      || '(''bank_classification_preferences'',''protected_persons'',''protected_person_id'',''id''),' || E'\n    '
      || '(''bank_classification_preference_events'',''protected_persons'',''protected_person_id'',''id''),');
  end loop;
end;
$install$;
