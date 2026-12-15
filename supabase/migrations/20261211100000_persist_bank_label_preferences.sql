create function billing_internal.normalize_bank_label_ics(p_input text)
returns text language plpgsql immutable strict set search_path = '' as $$
declare
  value text;
  check_value text;
  character_code integer;
  remainder integer := 0;
begin
  if char_length(p_input) > 80 then return null; end if;
  value := upper(regexp_replace(p_input collate "C", '[[:space:]]', '', 'g'));
  if value collate "C" !~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{4,31}$' then return null; end if;
  check_value := substr(value, 8) || left(value, 4);
  for i in 1..char_length(check_value) loop
    character_code := ascii(substr(check_value, i, 1));
    remainder := case when character_code >= 65 then (remainder * 100 + character_code - 55) % 97
      else (remainder * 10 + character_code - 48) % 97 end;
  end loop;
  if remainder <> 1 then return null; end if;
  return left(value, 4) || 'ZZZ' || substr(value, 8);
end;
$$;

create table public.bank_label_preferences (
  id uuid primary key default gen_random_uuid(),
  protected_person_id uuid not null references public.protected_persons(id) on delete cascade,
  identity_version smallint not null default 1 check (identity_version = 1),
  creditor_ics text not null check (billing_internal.normalize_bank_label_ics(creditor_ics) is not distinct from creditor_ics),
  label text not null check (label = btrim(label) and char_length(label) between 1 and 160 and label !~ '[[:cntrl:]]'),
  revision integer not null default 1 check (revision > 0),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  created_by uuid not null,
  updated_by uuid not null,
  unique (protected_person_id, identity_version, creditor_ics)
);

-- No label, bank document content, or identity is copied into the audit.
create table public.bank_label_preference_events (
  id uuid primary key default gen_random_uuid(),
  protected_person_id uuid not null references public.protected_persons(id) on delete cascade,
  preference_id uuid not null,
  actor_id uuid not null,
  occurred_at timestamptz not null default clock_timestamp(),
  operation text not null check (operation in ('create', 'update', 'delete')),
  revision integer not null check (revision > 0)
);
create index bank_label_preference_events_dossier_idx on public.bank_label_preference_events(protected_person_id);

alter table public.bank_label_preferences enable row level security;
alter table public.bank_label_preference_events enable row level security;
revoke all on public.bank_label_preferences, public.bank_label_preference_events from public, anon, authenticated, service_role;
grant select on public.bank_label_preferences to authenticated;
create policy bank_label_preferences_read on public.bank_label_preferences
for select to authenticated using (public.can_manage_protected_person(protected_person_id));

create function billing_internal.require_bank_label_preference_writer(p_dossier_id uuid)
returns uuid language plpgsql set search_path = '' as $$
declare
  actor uuid := auth.uid();
  active_dossier boolean;
begin
  if actor is null or p_dossier_id is null or not public.can_manage_protected_person(p_dossier_id) then
    raise exception using errcode = '42501', message = 'Accès au dossier refusé.';
  end if;
  perform billing_internal.lock_dossier_erasure(p_dossier_id);
  select p.status = 'active' and p.archived_at is null into active_dossier
  from public.protected_persons p where p.id = p_dossier_id for update;
  if active_dossier is null or not public.can_manage_protected_person(p_dossier_id) then
    raise exception using errcode = '42501', message = 'Accès au dossier refusé.';
  end if;
  if not active_dossier or exists (select 1 from billing_internal.dossier_erasure_jobs
    where dossier_id = p_dossier_id and sealed_at is not null) then
    raise exception using errcode = '55000', message = 'Ce dossier ne permet aucune modification.';
  end if;
  return actor;
end;
$$;

create function public.save_bank_label_preference(
  p_dossier_id uuid, p_label text, p_ics text default null,
  p_preference_id uuid default null, p_expected_revision integer default null
)
returns public.bank_label_preferences language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := billing_internal.require_bank_label_preference_writer(p_dossier_id);
  value public.bank_label_preferences;
  normalized_ics text;
  clean_label text := btrim(p_label);
begin
  if clean_label is null or char_length(clean_label) not between 1 and 160
    or clean_label !~ '[^[:space:]]' or clean_label ~ '[[:cntrl:]]' then
    raise exception using errcode = '22023', message = 'Libellé invalide.';
  end if;
  if p_preference_id is null then
    normalized_ics := billing_internal.normalize_bank_label_ics(p_ics);
    if p_expected_revision is not null or normalized_ics is null then
      raise exception using errcode = '22023', message = 'Identité bancaire invalide.';
    end if;
    insert into public.bank_label_preferences(protected_person_id, creditor_ics, label, created_by, updated_by)
    values (p_dossier_id, normalized_ics, clean_label, actor, actor)
    on conflict (protected_person_id, identity_version, creditor_ics) do nothing returning * into value;
  else
    if p_ics is not null or p_expected_revision is null or p_expected_revision < 1 then
      raise exception using errcode = '22023', message = 'Révision invalide.';
    end if;
    update public.bank_label_preferences set label = clean_label, revision = revision + 1,
      updated_at = clock_timestamp(), updated_by = actor
    where id = p_preference_id and protected_person_id = p_dossier_id and revision = p_expected_revision
    returning * into value;
  end if;
  if value.id is null then raise exception using errcode = '40001', message = 'Préférence modifiée. Actualisez la liste.'; end if;
  insert into public.bank_label_preference_events(protected_person_id, preference_id, actor_id, operation, revision)
  values (p_dossier_id, value.id, actor, case when p_preference_id is null then 'create' else 'update' end, value.revision);
  return value;
end;
$$;

create function public.delete_bank_label_preference(p_dossier_id uuid, p_preference_id uuid, p_expected_revision integer)
returns void language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := billing_internal.require_bank_label_preference_writer(p_dossier_id);
  removed uuid;
begin
  if p_preference_id is null or p_expected_revision is null or p_expected_revision < 1 then
    raise exception using errcode = '22023', message = 'Révision invalide.';
  end if;
  delete from public.bank_label_preferences
  where id = p_preference_id and protected_person_id = p_dossier_id and revision = p_expected_revision returning id into removed;
  if removed is null then raise exception using errcode = '40001', message = 'Préférence modifiée. Actualisez la liste.'; end if;
  insert into public.bank_label_preference_events(protected_person_id, preference_id, actor_id, operation, revision)
  values (p_dossier_id, removed, actor, 'delete', p_expected_revision);
end;
$$;

revoke all on function billing_internal.normalize_bank_label_ics(text), billing_internal.require_bank_label_preference_writer(uuid),
  public.save_bank_label_preference(uuid,text,text,uuid,integer), public.delete_bank_label_preference(uuid,uuid,integer)
  from public, anon, authenticated, service_role;
grant execute on function public.save_bank_label_preference(uuid,text,text,uuid,integer),
  public.delete_bank_label_preference(uuid,uuid,integer) to authenticated;

-- Extend the closed dependency graph of both existing erasure procedures.
do $install$
declare
  target regprocedure;
  definition text;
  anchor constant text := '(''financial_accounts'',''protected_persons'',''protected_person_id'',''id''),';
begin
  foreach target in array array['billing_internal.collect_erasure_rows(uuid)'::regprocedure,
    'billing_internal.collect_one_dossier_erasure_rows(uuid)'::regprocedure] loop
    definition := pg_get_functiondef(target);
    if (length(definition) - length(replace(definition, anchor, ''))) <> length(anchor) then
      raise exception 'Point d’intégration de l’effacement introuvable ou ambigu.';
    end if;
    execute replace(definition, anchor, anchor || E'\n    '
      || '(''bank_label_preferences'',''protected_persons'',''protected_person_id'',''id''),' || E'\n    '
      || '(''bank_label_preference_events'',''protected_persons'',''protected_person_id'',''id''),');
  end loop;
end;
$install$;
