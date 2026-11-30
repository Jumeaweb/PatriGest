-- Existing pending reservations retain their original lifetime. New ones are time-bound.
alter table public.bank_statement_file_transitions add column expires_at timestamptz;
alter table public.bank_statement_file_transitions alter column expires_at set default (clock_timestamp() + interval '30 minutes');

create or replace function public.can_upload_unreconciled_bank_statement_file(p_path text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.bank_statement_file_transitions t
    join public.protected_persons person on person.id = t.person_id
    join public.financial_accounts account on account.id = t.account_id and account.protected_person_id = person.id
    where t.storage_path = p_path and t.state = 'reserved' and t.requested_by = auth.uid()
      and (t.expires_at is null or t.expires_at > statement_timestamp())
      and person.status = 'active' and person.archived_at is null
      and public.can_manage_protected_person(person.id)
  );
$$;

create function public.guard_bank_statement_transport_deadline()
returns trigger language plpgsql set search_path = '' as $$
begin
  if old.state = 'reserved' and old.expires_at <= clock_timestamp()
     and (new.state = 'published' or (new.storage_object_id, new.storage_object_version)
       is distinct from (old.storage_object_id, old.storage_object_version)) then
    raise exception using errcode = '55000', message = 'La réservation du PDF a expiré.';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_bank_statement_transport_deadline() from public, anon, authenticated, service_role;

create trigger bank_statement_transport_deadline
before update on public.bank_statement_file_transitions
for each row execute function public.guard_bank_statement_transport_deadline();

create function public.get_unreconciled_bank_statement_upload(p_person uuid, p_account uuid, p_edit uuid)
returns table (statement_id uuid, storage_path text, state text, expires_at timestamptz, file_size bigint, sha256 text)
language plpgsql security definer set search_path = '' as $$
begin
  perform public.assert_writable_bank_statement_account(p_person, p_account);
  return query select edit.statement_id, edit.storage_path, edit.state, edit.expires_at,
    (edit.payload->>'size')::bigint, edit.payload->>'sha256'
    from public.bank_statement_file_transitions edit
    where edit.id = p_edit and edit.requested_by = auth.uid() and edit.person_id = p_person and edit.account_id = p_account;
end;
$$;
revoke all on function public.get_unreconciled_bank_statement_upload(uuid,uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_unreconciled_bank_statement_upload(uuid,uuid,uuid) to authenticated;

-- Retirement is a separate operation. Revisit retired rows with a physical
-- object so an upload that finishes after a first sweep can still be retired.
create function public.reconcile_expired_bank_statement_uploads(p_limit integer default 20)
returns table (statement_id uuid)
language plpgsql security definer set search_path = '' as $$
declare target record;
begin
  for target in
    select edit.id, edit.statement_id
    from public.bank_statement_file_transitions edit
    where (edit.state = 'reserved' and edit.expires_at <= statement_timestamp())
       or (edit.state = 'retired' and exists (
         select 1 from storage.objects object
         where object.bucket_id = 'bank-statements' and object.name = edit.storage_path
       ))
    order by edit.created_at, edit.id
    limit least(100, greatest(1, coalesce(p_limit, 20)))
  loop
    if public.reconcile_unpublished_bank_statement_file(target.id) = 'retired' then
      statement_id := target.statement_id;
      return next;
    end if;
  end loop;
end;
$$;
revoke all on function public.reconcile_expired_bank_statement_uploads(integer) from public, anon, authenticated, service_role;
grant execute on function public.reconcile_expired_bank_statement_uploads(integer) to service_role;
