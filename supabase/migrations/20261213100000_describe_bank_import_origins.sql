-- D5D: persist review totals only after the existing atomic contract succeeds.
create table public.bank_import_manifest_reviews (
  manifest_id uuid primary key references public.bank_import_manifests(id) on delete restrict,
  period_start date not null,
  period_end date not null check (period_end >= period_start),
  detected_count integer not null check (detected_count >= 0),
  retained_count integer check (retained_count >= 0),
  retained_keys_hash bytea not null
);
alter table public.bank_import_manifest_reviews enable row level security;
revoke all on public.bank_import_manifest_reviews from public, anon, authenticated, service_role;

alter function billing_internal.process_bank_import(uuid,uuid,jsonb,boolean)
  rename to process_bank_import_core;

create function billing_internal.process_bank_import(p_dossier_id uuid, p_account_id uuid, p_payload jsonb, p_document_only boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  result jsonb;
begin
  result := billing_internal.process_bank_import_core(p_dossier_id,p_account_id,p_payload,p_document_only);
  if not (result->>'replayed')::boolean then
    insert into public.bank_import_manifest_reviews as review
      (manifest_id,period_start,period_end,detected_count,retained_count,retained_keys_hash)
    select m.id,(p_payload->>'start')::date,(p_payload->>'end')::date,totals.detected,totals.retained,totals.keys_hash
    from public.bank_import_manifests m
    cross join lateral (
      select count(*) filter (where r->>'key' like 'p:%')::integer as detected,
        count(*) filter (where r->>'mode' <> 'removed')::integer as retained,
        extensions.digest(coalesce(jsonb_agg(r->>'key' order by r->>'key')
          filter (where r->>'mode' <> 'removed'),'[]'::jsonb)::text,'sha256') as keys_hash
      from jsonb_array_elements(p_payload->'rows') r
    ) totals
    where m.protected_person_id=p_dossier_id and m.financial_account_id=p_account_id
      and m.pdf_sha256=p_payload->>'sha256'
    on conflict (manifest_id) do update set retained_count=null
      where review.retained_keys_hash <> excluded.retained_keys_hash and review.retained_count is not null;
  end if;
  return result;
end;
$$;
revoke all on function billing_internal.process_bank_import(uuid,uuid,jsonb,boolean)
  from public, anon, authenticated, service_role;

-- Rebind the existing public entry point explicitly. The D5C PL/pgSQL finalizer resolves the wrapper by name.
create or replace function public.confirm_bank_import(p_dossier_id uuid, p_account_id uuid, p_payload jsonb)
returns jsonb language sql security definer set search_path = '' as $$
  select billing_internal.process_bank_import(p_dossier_id,p_account_id,p_payload,false);
$$;

create function public.get_transaction_bank_import_origins(p_person uuid,p_transaction uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'manifestId',m.id,'accountId',m.financial_account_id,'imported',o.imported,
    'periodStart',coalesce(r.period_start,b.statement_start_date),
    'periodEnd',coalesce(r.period_end,b.statement_end_date),
    'valueDate',coalesce(o.reviewed_value_date::text,o.source_fields->>1),'originalLabel',o.source_fields->>4,
    'page',case when o.source_key ~ '^p:[0-9]+:' then split_part(o.source_key,':',2) end,
    'statementId',b.id,'versionId',v.id,'versionNumber',v.version_number,
    'currentVersionNumber',cv.version_number
  ) order by m.created_at,m.id),'[]'::jsonb)
  from public.bank_import_occurrences o
  join public.bank_import_manifests m on m.id=o.manifest_id and m.protected_person_id=p_person
  join public.transactions t on t.id=o.transaction_id and t.financial_account_id=m.financial_account_id
  join public.financial_accounts a on a.id=t.financial_account_id and a.protected_person_id=p_person
  left join public.bank_import_manifest_reviews r on r.manifest_id=m.id
  left join public.bank_import_document_sources s on s.manifest_id=m.id
  left join public.bank_statements b on b.id=s.bank_statement_id and b.financial_account_id=a.id
  left join public.bank_statement_document_versions v on v.id=s.document_version_id and v.bank_statement_id=b.id
  left join public.bank_statement_active_document_versions av on av.bank_statement_id=b.id
  left join public.bank_statement_document_versions cv on cv.id=av.version_id and cv.bank_statement_id=b.id
  where t.id=p_transaction and auth.uid() is not null and public.can_read_protected_person(p_person);
$$;

create function public.get_bank_statement_import_origins(p_person uuid,p_account uuid,p_statement uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'manifestId',m.id,'versionId',v.id,'versionNumber',v.version_number,
    'isCurrent',coalesce(av.version_id=v.id,false),
    'detected',r.detected_count,'imported',ops.imported,'recognized',ops.recognized,
    'remaining',case when r.retained_count >= ops.treated then r.retained_count-ops.treated end,
    'operations',ops.items
  ) order by v.version_number,m.id),'[]'::jsonb)
  from public.bank_statements b
  join public.financial_accounts a on a.id=b.financial_account_id and a.id=p_account and a.protected_person_id=p_person
  join public.bank_import_document_sources s on s.bank_statement_id=b.id
  join public.bank_statement_document_versions v on v.id=s.document_version_id and v.bank_statement_id=b.id
  join public.bank_import_manifests m on m.id=s.manifest_id and m.financial_account_id=a.id and m.protected_person_id=p_person
  left join public.bank_statement_active_document_versions av on av.bank_statement_id=b.id
  left join public.bank_import_manifest_reviews r on r.manifest_id=m.id
  cross join lateral (
    select count(*) as treated,count(*) filter (where o.imported) as imported,
      count(*) filter (where not o.imported) as recognized,
      coalesce(jsonb_agg(jsonb_build_object('id',t.id,'label',t.label,'date',t.transaction_date,
        'cancelled',t.cancelled_at is not null,'imported',o.imported)
        order by t.transaction_date,t.id),'[]'::jsonb) as items
    from public.bank_import_occurrences o
    join public.transactions t on t.id=o.transaction_id and t.financial_account_id=a.id
    where o.manifest_id=m.id
  ) ops
  where b.id=p_statement and auth.uid() is not null and public.can_read_protected_person(p_person);
$$;

revoke all on function public.get_transaction_bank_import_origins(uuid,uuid),
  public.get_bank_statement_import_origins(uuid,uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_transaction_bank_import_origins(uuid,uuid),
  public.get_bank_statement_import_origins(uuid,uuid,uuid) to authenticated;

do $integration$
declare
  target regprocedure;
  definition text;
  anchor constant text := '(''bank_import_document_receipts'',''bank_import_manifests'',''manifest_id'',''id''),';
begin
  foreach target in array array['billing_internal.collect_erasure_rows(uuid)'::regprocedure,
    'billing_internal.collect_one_dossier_erasure_rows(uuid)'::regprocedure] loop
    definition := pg_get_functiondef(target);
    if strpos(definition,anchor)=0 then raise exception 'Point intégration effacement absent.'; end if;
    execute replace(definition,anchor,anchor || E'\n    '
      || '(''bank_import_manifest_reviews'',''bank_import_manifests'',''manifest_id'',''id''),');
  end loop;
end;
$integration$;
