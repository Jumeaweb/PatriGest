insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('inventory-follow-up','inventory-follow-up',false,10485760,array['application/pdf','image/jpeg','image/png']);

create table public.patrimony_inventory_follow_up (
  id uuid primary key,
  version_id uuid not null references public.patrimony_inventory_versions(id) on delete cascade,
  event_type text not null check (event_type in ('signature','transmission','acknowledgment','response')),
  occurred_on date not null,
  recipient text,
  note text,
  transmission_id uuid references public.patrimony_inventory_follow_up(id),
  recorded_by uuid references auth.users(id) on delete set null,
  recorded_at timestamptz not null default clock_timestamp(),
  published_at timestamptz,
  storage_path text unique,
  file_name text,
  mime_type text,
  size_bytes integer,
  sha256 text,
  object_id uuid,
  object_version text,
  check (coalesce(length(recipient),0) <= 200 and coalesce(length(note),0) <= 1500),
  check (case event_type
    when 'signature' then storage_path is not null and recipient is null and transmission_id is null
    when 'transmission' then recipient is not null and transmission_id is null
    when 'response' then transmission_id is not null and recipient is null and note is not null
    else transmission_id is not null and recipient is null end),
  check (case when storage_path is not null then
    file_name is not null and mime_type is not null and size_bytes is not null and sha256 is not null
    else published_at is not null end),
  check (event_type <> 'signature' or mime_type = 'application/pdf')
);
create index inventory_follow_up_version on public.patrimony_inventory_follow_up(version_id, occurred_on desc, recorded_at desc);
create index inventory_follow_up_object on public.patrimony_inventory_follow_up(object_id) where object_id is not null;
create index inventory_follow_up_parent on public.patrimony_inventory_follow_up(transmission_id) where transmission_id is not null;

alter table public.patrimony_inventory_follow_up enable row level security;
revoke all on public.patrimony_inventory_follow_up from public, anon, authenticated, service_role;
grant select on public.patrimony_inventory_follow_up to authenticated;
create policy inventory_follow_up_read on public.patrimony_inventory_follow_up for select to authenticated
using ((published_at is not null or recorded_by = auth.uid()) and exists (
  select 1 from public.patrimony_inventory_versions v where v.id=version_id
));

create function billing_internal.follow_up_dossier(p_version uuid)
returns uuid language sql stable set search_path = '' as $$
  select i.protected_person_id from public.patrimony_inventory_versions v
  join public.patrimony_inventories i on i.id=v.inventory_id where v.id=p_version;
$$;

create function public.can_upload_inventory_follow_up(p_path text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.patrimony_inventory_follow_up f join public.patrimony_inventory_versions v on v.id=f.version_id
    join public.patrimony_inventories i on i.id=v.inventory_id
    join public.protected_persons d on d.id=i.protected_person_id
    where f.storage_path=p_path and f.recorded_by=auth.uid() and f.published_at is null
      and d.status='active' and f.recorded_at > now()-interval '1 day'
      and public.can_manage_protected_person(d.id)
      and (f.event_type <> 'signature' or d.owner_id=auth.uid())
  );
$$;

create policy inventory_follow_up_upload on storage.objects for insert to authenticated
with check (bucket_id='inventory-follow-up' and public.can_upload_inventory_follow_up(name));

create function billing_internal.protect_inventory_follow_up_object()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.bucket_id='inventory-follow-up' and exists (
    select 1 from public.patrimony_inventory_follow_up f where f.object_id=old.id and f.published_at is not null
  ) then raise exception using errcode='55000',message='Le document est conservé dans l’historique de l’inventaire.'; end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;

create trigger protect_inventory_follow_up_object
before delete or update of id, version, name, bucket_id, metadata on storage.objects
for each row execute function billing_internal.protect_inventory_follow_up_object();

create function public.record_inventory_follow_up(
  p_dossier uuid,p_version uuid,p_id uuid,p_type text,p_date date,p_recipient text,p_note text,
  p_transmission uuid,p_file_name text,p_mime_type text,p_size integer,p_sha256 text
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  actor uuid:=auth.uid();
  entry public.patrimony_inventory_follow_up%rowtype;
  destination text:=nullif(btrim(p_recipient),'');
  message text:=nullif(btrim(p_note),'');
  file_path text;
begin
  perform billing_internal.require_inventory_writer(p_dossier);
  if billing_internal.follow_up_dossier(p_version) is distinct from p_dossier or
    (p_type='signature' and not exists(select 1 from public.protected_persons where id=p_dossier and owner_id=actor))
    then raise exception using errcode='42501',message='Version inaccessible en écriture.'; end if;
  if p_id is null or p_date is null or not isfinite(p_date) or p_date>(now() at time zone 'Europe/Paris')::date then
    raise exception using errcode='22023',message='Date de suivi invalide.';
  end if;
  if p_transmission is not null and not exists (
    select 1 from public.patrimony_inventory_follow_up t where t.id=p_transmission and t.version_id=p_version
    and t.event_type='transmission' and t.published_at is not null and t.occurred_on<=p_date
  ) then raise exception using errcode='22023',message='Transmission ou date de retour incompatible.'; end if;

  if p_file_name is not null then
    if length(btrim(p_file_name)) not between 1 and 200 or p_file_name ~ '[[:cntrl:]]'
      or p_mime_type is null or p_mime_type not in ('application/pdf','image/jpeg','image/png')
      or p_size is null or p_size not between 1 and 10485760 or p_sha256 is null or p_sha256 !~ '^[a-f0-9]{64}$'
    then raise exception using errcode='22023',message='Pièce invalide.'; end if;
    file_path:='protected-persons/'||p_dossier||'/inventaires/'||p_version||'/suivi/'||p_id;
  end if;
  select * into entry from public.patrimony_inventory_follow_up where id=p_id;
  if found then
    if (entry.version_id,entry.event_type,entry.occurred_on,entry.recipient,entry.note,entry.transmission_id,entry.file_name,entry.mime_type,entry.size_bytes,entry.sha256,entry.recorded_by)
      is distinct from (p_version,p_type,p_date,destination,message,p_transmission,p_file_name,p_mime_type,p_size,p_sha256,actor)
    then raise exception using errcode='22023',message='La demande ne correspond plus au dépôt initial.'; end if;
    return entry.published_at is not null;
  end if;
  insert into public.patrimony_inventory_follow_up(id,version_id,event_type,occurred_on,recipient,note,transmission_id,recorded_by,
    storage_path,file_name,mime_type,size_bytes,sha256,published_at)
  values(p_id,p_version,p_type,p_date,destination,message,p_transmission,actor,file_path,p_file_name,p_mime_type,p_size,p_sha256,
    case when file_path is null then clock_timestamp() end);
  return file_path is null;
end;
$$;

create function public.publish_inventory_follow_up_file(
  p_dossier uuid,p_version uuid,p_id uuid,p_actor uuid,p_sha256 text
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  entry public.patrimony_inventory_follow_up%rowtype;
  object storage.objects%rowtype;
  owner uuid;
begin
  perform billing_internal.lock_dossier_erasure(p_dossier);
  select owner_id into owner from public.protected_persons where id=p_dossier and status='active' for update;
  if not found or p_actor is null or not billing_internal.can_manage_dossier_as(p_actor,p_dossier)
    or billing_internal.follow_up_dossier(p_version) is distinct from p_dossier
    or exists(select 1 from billing_internal.dossier_erasure_jobs where dossier_id=p_dossier and sealed_at is not null)
    then raise exception using errcode='42501', message='Version inaccessible en écriture.'; end if;
  select * into entry from public.patrimony_inventory_follow_up where id=p_id and version_id=p_version for update;
  if not found or entry.recorded_by is distinct from p_actor or (entry.event_type='signature' and owner is distinct from p_actor)
    then raise exception using errcode='42501', message='Dépôt inaccessible.'; end if;
  if entry.published_at is not null then return true; end if;
  if entry.sha256 is distinct from p_sha256 then return false; end if;
  select * into object from storage.objects where bucket_id='inventory-follow-up' and name=entry.storage_path for share;
  if not found or object.metadata->>'size' is distinct from entry.size_bytes::text
    or object.metadata->>'mimetype' is distinct from entry.mime_type
    then return false; end if;
  update public.patrimony_inventory_follow_up set published_at=clock_timestamp(),object_id=object.id,object_version=object.version
  where id=entry.id;
  return true;
end;
$$;

create function public.get_inventory_follow_up_file(p_dossier uuid,p_version uuid,p_id uuid)
returns table(path text,name text,mime text)
language sql stable security definer set search_path = '' as $$
  select f.storage_path,f.file_name,f.mime_type
  from public.patrimony_inventory_follow_up f join storage.objects o
    on o.id=f.object_id and o.version is not distinct from f.object_version and o.bucket_id='inventory-follow-up' and o.name=f.storage_path
  where f.id=p_id and f.version_id=p_version and f.published_at is not null
    and billing_internal.follow_up_dossier(p_version)=p_dossier and public.can_read_protected_person(p_dossier);
$$;

revoke all on function billing_internal.follow_up_dossier(uuid),billing_internal.protect_inventory_follow_up_object() from public,anon,authenticated,service_role;
revoke all on function public.can_upload_inventory_follow_up(text),
 public.record_inventory_follow_up(uuid,uuid,uuid,text,date,text,text,uuid,text,text,integer,text),
 public.publish_inventory_follow_up_file(uuid,uuid,uuid,uuid,text),
 public.get_inventory_follow_up_file(uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.can_upload_inventory_follow_up(text),
 public.record_inventory_follow_up(uuid,uuid,uuid,text,date,text,text,uuid,text,text,integer,text),
 public.get_inventory_follow_up_file(uuid,uuid,uuid) to authenticated;
grant execute on function public.publish_inventory_follow_up_file(uuid,uuid,uuid,uuid,text) to service_role;

do $install$
declare collector regprocedure; definition text;
  anchor constant text := '(''patrimony_inventory_versions'',''patrimony_inventories'',''inventory_id'',''id''),';
begin
  foreach collector in array array['billing_internal.collect_erasure_rows(uuid)'::regprocedure,
    'billing_internal.collect_one_dossier_erasure_rows(uuid)'::regprocedure]
  loop
    definition:=pg_get_functiondef(collector);
    if strpos(definition,anchor)=0 then raise exception 'Ancrage du collecteur d’effacement introuvable.'; end if;
    execute replace(definition,anchor,anchor || $edges$
    ('patrimony_inventory_follow_up','patrimony_inventory_versions','version_id','id'),$edges$);
  end loop;
  definition:=pg_get_functiondef('billing_internal.dossier_erasure_paths()'::regprocedure);
    if strpos(definition,'select a.protected_person_id, ''bank-statements'', b.storage_path')=0 then
      raise exception 'Ancrage des chemins d’effacement introuvable.';
    end if;
    execute replace(definition,'select a.protected_person_id, ''bank-statements'', b.storage_path',$paths$
      select i.protected_person_id,'inventory-follow-up',f.storage_path from public.patrimony_inventory_follow_up f
        join public.patrimony_inventory_versions v on v.id=f.version_id
        join public.patrimony_inventories i on i.id=v.inventory_id where f.storage_path is not null
      union all
      select a.protected_person_id, 'bank-statements', b.storage_path$paths$);
end;
$install$;
