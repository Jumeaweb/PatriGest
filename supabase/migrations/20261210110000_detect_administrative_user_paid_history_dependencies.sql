create function public.list_administrative_user_paid_history_dependencies(p_user_ids uuid[])
returns table (user_id uuid)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.platform_administrators a where a.user_id = auth.uid()) then
    raise exception using errcode = '42501', message = 'Accès administrateur requis.';
  end if;

  if p_user_ids is null or cardinality(p_user_ids) > 25 or array_position(p_user_ids, null) is not null then
    raise exception using errcode = '22023', message = 'Liste de comptes invalide.';
  end if;

  return query
  select distinct a.owner_id
  from public.account_administrative_plan_assignments a
  where a.owner_id = any(p_user_ids)
    and exists (
      select 1 from billing_internal.accepted_invoice_periods p
      where p.superseded_assignment_id = a.id
    );
end;
$$;

revoke all on function public.list_administrative_user_paid_history_dependencies(uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.list_administrative_user_paid_history_dependencies(uuid[]) to authenticated;
