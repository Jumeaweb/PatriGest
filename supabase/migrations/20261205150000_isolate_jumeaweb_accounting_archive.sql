-- L'archive Jumeaweb ne dépend d'aucun compte client, dossier ou fournisseur de paiement.
create table billing_internal.accounting_archivists (
  user_id uuid primary key references auth.users(id) on delete cascade
);
create table billing_internal.accounting_documents (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('invoice','credit_note','payment_evidence')),
  reference text not null check (reference ~ '^[A-Za-z0-9][A-Za-z0-9./_-]{0,119}$'),
  issued_on date not null,
  period_closed_on date not null check (period_closed_on>=issued_on),
  retain_until date not null check (retain_until=(period_closed_on+interval '10 years')::date),
  retention_hold boolean not null default false,
  content bytea not null check (octet_length(content) between 5 and 4194304
    and substring(content from 1 for 5)=convert_to('%PDF-','UTF8')),
  sha256 text not null check (sha256=encode(extensions.digest(content,'sha256'),'hex')),
  archived_at timestamptz not null default clock_timestamp(),
  unique(kind,reference)
);
alter table billing_internal.accounting_archivists enable row level security;
alter table billing_internal.accounting_documents enable row level security;
revoke all on billing_internal.accounting_archivists,billing_internal.accounting_documents
from public,anon,authenticated,service_role;

create function billing_internal.require_accounting_archivist()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_platform_admin()
    or not exists(select 1 from billing_internal.accounting_archivists where user_id=auth.uid())
  then raise exception using errcode='42501',message='Habilitation d’archivage comptable requise.'; end if;
end;
$$;
revoke all on function billing_internal.require_accounting_archivist() from public,anon,authenticated,service_role;

create function public.archive_jumeaweb_accounting_document(p_kind text,p_reference text,p_issued_on date,p_period_closed_on date,p_content bytea)
returns uuid language plpgsql security definer set search_path = '' as $$
declare archived billing_internal.accounting_documents%rowtype;
begin
  perform billing_internal.require_accounting_archivist();
  insert into billing_internal.accounting_documents(kind,reference,issued_on,period_closed_on,retain_until,content,sha256)
  values(p_kind,p_reference,p_issued_on,p_period_closed_on,(p_period_closed_on+interval '10 years')::date,
    p_content,encode(extensions.digest(p_content,'sha256'),'hex'))
  on conflict(kind,reference) do nothing;
  select * into strict archived from billing_internal.accounting_documents where kind=p_kind and reference=p_reference;
  if (archived.issued_on,archived.period_closed_on,archived.content) is distinct from (p_issued_on,p_period_closed_on,p_content)
    then raise exception using errcode='22023',message='Une pièce différente possède déjà cette référence.'; end if;
  return archived.id;
end;
$$;
create function public.read_jumeaweb_accounting_document(p_id uuid)
returns bytea language plpgsql stable security definer set search_path = '' as $$
begin
  perform billing_internal.require_accounting_archivist();
  return (select content from billing_internal.accounting_documents where id=p_id);
end;
$$;
create function public.list_jumeaweb_accounting_documents(p_after uuid default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform billing_internal.require_accounting_archivist();
  return coalesce((select jsonb_agg(to_jsonb(d) order by d.id) from (
    select id,kind,reference,issued_on,period_closed_on,retain_until,retention_hold,sha256
    from billing_internal.accounting_documents where p_after is null or id>p_after order by id limit 50
  ) d),'[]'::jsonb);
end;
$$;
create function public.set_jumeaweb_accounting_hold(p_id uuid,p_hold boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform billing_internal.require_accounting_archivist();
  update billing_internal.accounting_documents set retention_hold=p_hold where id=p_id;
  return found;
end;
$$;
create function public.expire_jumeaweb_accounting_document(p_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform billing_internal.require_accounting_archivist();
  delete from billing_internal.accounting_documents where id=p_id and not retention_hold
    and retain_until<(statement_timestamp() at time zone 'Europe/Paris')::date;
  return found;
end;
$$;
revoke all on function public.archive_jumeaweb_accounting_document(text,text,date,date,bytea),
  public.read_jumeaweb_accounting_document(uuid),public.list_jumeaweb_accounting_documents(uuid),
  public.set_jumeaweb_accounting_hold(uuid,boolean),public.expire_jumeaweb_accounting_document(uuid)
from public,anon,authenticated,service_role;
grant execute on function public.archive_jumeaweb_accounting_document(text,text,date,date,bytea),
  public.read_jumeaweb_accounting_document(uuid),public.list_jumeaweb_accounting_documents(uuid),
  public.set_jumeaweb_accounting_hold(uuid,boolean),public.expire_jumeaweb_accounting_document(uuid)
to authenticated;
