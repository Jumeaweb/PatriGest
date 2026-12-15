alter table public.bank_label_preferences
  add column creditor_name text check (creditor_name is null or (
    creditor_name = btrim(creditor_name) and char_length(creditor_name) between 1 and 90
    and creditor_name !~ '[[:cntrl:]]' and creditor_name ~ '[[:alpha:]]'
  ));

alter table public.bank_classification_preferences
  add column creditor_name text check (creditor_name is null or (
    creditor_name = btrim(creditor_name) and char_length(creditor_name) between 1 and 90
    and creditor_name !~ '[[:cntrl:]]' and creditor_name ~ '[[:alpha:]]'
  ));

-- Reuse authorization, revision checks and the audit in the existing save functions.
-- The optional description is written in the same transaction, within the same revision.
create function public.save_bank_label_preference_with_creditor_name(
  p_dossier_id uuid, p_label text, p_creditor_name text,
  p_ics text default null, p_preference_id uuid default null, p_expected_revision integer default null
)
returns public.bank_label_preferences
language plpgsql security definer set search_path = '' as $$
declare
  saved public.bank_label_preferences;
begin
  saved := public.save_bank_label_preference(p_dossier_id, p_label, p_ics, p_preference_id, p_expected_revision);
  if p_creditor_name is not null then
    update public.bank_label_preferences set creditor_name = p_creditor_name
    where id = saved.id returning * into saved;
  end if;
  return saved;
end;
$$;

create function public.save_bank_classification_preference_with_creditor_name(
  p_dossier_id uuid, p_category_id uuid, p_creditor_name text, p_precision text default null,
  p_ics text default null, p_preference_id uuid default null, p_expected_revision integer default null
)
returns public.bank_classification_preferences
language plpgsql security definer set search_path = '' as $$
declare
  saved public.bank_classification_preferences;
begin
  saved := public.save_bank_classification_preference(p_dossier_id, p_category_id, p_precision,
    p_ics, p_preference_id, p_expected_revision);
  if p_creditor_name is not null then
    update public.bank_classification_preferences set creditor_name = p_creditor_name
    where id = saved.id returning * into saved;
  end if;
  return saved;
end;
$$;

revoke all on function public.save_bank_label_preference_with_creditor_name(uuid,text,text,text,uuid,integer),
  public.save_bank_classification_preference_with_creditor_name(uuid,uuid,text,text,text,uuid,integer)
  from public, anon, authenticated, service_role;
grant execute on function public.save_bank_label_preference_with_creditor_name(uuid,text,text,text,uuid,integer),
  public.save_bank_classification_preference_with_creditor_name(uuid,uuid,text,text,text,uuid,integer)
  to authenticated;
