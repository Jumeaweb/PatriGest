-- PAT-PERSO-01. Close commercial activation and retain historical records.
update public.billing_runtime_config set stripe_sales_enabled=false, commercial_access_enabled=false,
  shared_access_enforcement_enabled=false, notifications_enabled=false, purges_enabled=false;
alter table public.billing_runtime_config add constraint billing_private_mode_disabled check (
  not (stripe_sales_enabled or commercial_access_enabled or shared_access_enforcement_enabled or notifications_enabled or purges_enabled)
);
update public.account_trial_runtime_config set enforcement_enabled=false, automatic_activation_from=null;
alter table public.account_trial_runtime_config add constraint trial_private_mode_disabled
  check (not enforcement_enabled and automatic_activation_from is null);
update billing_internal.live_stripe_settings set processing_enabled=false, private_checkout_enabled=false;
alter table billing_internal.live_stripe_settings add constraint live_private_mode_disabled
  check (not processing_enabled and not private_checkout_enabled);

-- Do not remove historical Test authorization or paid periods. Disable the
-- helpers which allowed that history to drive live business decisions.
create or replace function billing_internal.test_checkout_context(p_owner uuid,p_account text)
returns uuid language sql stable set search_path = '' as $$ select null::uuid $$;
create or replace function billing_internal.stripe_test_rights_enabled(p_owner uuid,p_context uuid default null)
returns boolean language sql stable set search_path = '' as $$ select false $$;
create or replace function billing_internal.stripe_test_paid_enabled(p_owner uuid)
returns boolean language sql stable set search_path = '' as $$ select false $$;
create or replace function billing_internal.test_payment_incident_suspends(p_owner uuid)
returns boolean language sql stable set search_path = '' as $$ select false $$;

create or replace function public.start_account_trial_if_eligible(p_user_id uuid)
returns boolean language sql security definer set search_path = '' as $$ select false $$;
revoke execute on function public.complete_own_autonomous_trial_registration() from authenticated;
revoke execute on function public.record_account_trial_terms_acceptance(uuid,text) from service_role;

create function billing_internal.is_private_test_fixture(p_user_id uuid)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1 from billing_internal.checkout_test_accounts f
    join public.billing_stripe_contexts c on c.id=f.context_id
    where c.mode='test' and f.owner_id=p_user_id
  );
$$;

create table billing_internal.private_account_access_events (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id) on delete set null,
  administrator_id uuid references auth.users(id) on delete set null,
  suspended boolean not null,
  reason text not null check (length(btrim(reason)) between 1 and 500),
  occurred_at timestamptz not null default clock_timestamp()
);
create index private_access_events_user_idx on billing_internal.private_account_access_events(user_id,id desc);
alter table billing_internal.private_account_access_events enable row level security;

create function billing_internal.is_private_account_suspended(p_user_id uuid)
returns boolean language sql stable set search_path = '' as $$
  select coalesce((select e.suspended from billing_internal.private_account_access_events e
    where e.user_id=p_user_id order by e.id desc limit 1),false);
$$;
revoke all on function billing_internal.is_private_test_fixture(uuid), billing_internal.is_private_account_suspended(uuid) from public,anon,authenticated,service_role;
revoke all on billing_internal.private_account_access_events from public,anon,authenticated,service_role;

create or replace function public.has_application_business_access(p_user_id uuid,p_at timestamptz default clock_timestamp())
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_administrators a where a.user_id=p_user_id)
  or exists (
    select 1 from public.application_user_authorizations a
    join auth.users u on u.id=a.user_id
    where a.user_id=p_user_id and a.status='active' and u.email_confirmed_at is not null
      and (u.banned_until is null or u.banned_until<=clock_timestamp())
      and a.account_mode in ('autonomous','collaborator')
      and not billing_internal.is_private_test_fixture(p_user_id)
      and not billing_internal.is_private_account_suspended(p_user_id)
      and not billing_internal.has_sealed_lifecycle_erasure(p_user_id)
  );
$$;

create function public.get_private_application_access()
returns text language sql stable security definer set search_path = '' as $$
  select case
    when auth.uid() is null then 'denied'
    when public.has_application_business_access(auth.uid()) then 'active'
    when billing_internal.is_private_account_suspended(auth.uid()) then 'suspended'
    when not billing_internal.is_private_test_fixture(auth.uid())
      and not billing_internal.has_sealed_lifecycle_erasure(auth.uid())
      and exists (select 1 from public.application_user_authorizations a
                  where a.user_id=auth.uid() and a.status='pending')
      then 'pending'
    else 'denied'
  end;
$$;

create function public.set_private_account_suspension(p_user_id uuid,p_suspended boolean,p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_platform_admin() or p_user_id=auth.uid()
    or exists (select 1 from public.platform_administrators a where a.user_id=p_user_id) then
    raise exception using errcode='42501',message='Accès administrateur requis.';
  end if;
  if p_suspended is null or length(btrim(coalesce(p_reason,''))) not between 1 and 500 then
    raise exception using errcode='22023',message='Un motif est obligatoire.';
  end if;
  perform 1 from public.application_user_authorizations a where a.user_id=p_user_id and a.status='active' for update;
  if not found or billing_internal.is_private_test_fixture(p_user_id)
    or billing_internal.has_sealed_lifecycle_erasure(p_user_id) then
    raise exception using errcode='42501',message='Ce compte ne peut pas être modifié.';
  end if;
  if billing_internal.is_private_account_suspended(p_user_id)=p_suspended then return; end if;
  insert into billing_internal.private_account_access_events(user_id,administrator_id,suspended,reason)
    values(p_user_id,auth.uid(),p_suspended,btrim(p_reason));
end;
$$;

create function public.get_private_account_suspensions(p_user_ids uuid[])
returns table(user_id uuid, suspended boolean, restricted boolean, reason text, occurred_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then raise exception using errcode='42501',message='Accès administrateur requis.'; end if;
  if p_user_ids is null or cardinality(p_user_ids)>25 then raise exception using errcode='22023',message='Liste invalide.'; end if;
  return query
    select u.id,coalesce(e.suspended,false),not public.has_application_business_access(u.id),e.reason,e.occurred_at
    from auth.users u left join lateral (
      select a.suspended,a.reason,a.occurred_at
      from billing_internal.private_account_access_events a where a.user_id=u.id order by a.id desc limit 1
    ) e on true where u.id=any(p_user_ids);
end;
$$;

revoke all on function public.get_private_application_access(), public.set_private_account_suspension(uuid,boolean,text),
  public.get_private_account_suspensions(uuid[]) from public,anon,authenticated,service_role;
grant execute on function public.get_private_application_access(),public.set_private_account_suspension(uuid,boolean,text),
  public.get_private_account_suspensions(uuid[]) to authenticated;

create or replace function public.resolve_owner_dossier_capacity(p_owner_id uuid)
returns table (unlimited boolean,active_dossier_limit integer,active_dossier_count bigint,
               remaining_dossier_count bigint,exceeded_by bigint)
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not public.has_application_business_access(p_owner_id) or not exists (
    select 1 from public.application_user_authorizations a where a.user_id=p_owner_id and a.account_mode='autonomous'
  ) or exists(select 1 from public.platform_administrators a where a.user_id=p_owner_id) then
    raise exception using errcode='P4D02',message='Création ou restauration de dossier non autorisée.';
  end if;
  return query select true,null::integer,count(*),null::bigint,0::bigint
    from public.protected_persons p where p.owner_id=p_owner_id and p.status='active';
end;
$$;

create or replace function public.get_protected_person_feature_capabilities(p_protected_person_id uuid)
returns table(feature_key text,implementation_status text,can_read boolean,can_write boolean,read_denial_reason text,write_denial_reason text)
language plpgsql stable security definer set search_path = '' as $$
declare dossier_role text;
begin
  if not public.can_read_protected_person(p_protected_person_id) then
    raise exception using errcode='42501',message='Dossier introuvable.';
  end if;
  select case when p.owner_id=auth.uid() then 'owner' else a.role end into dossier_role
    from public.protected_persons p left join public.protected_person_access a
      on a.protected_person_id=p.id and a.user_id=auth.uid() where p.id=p_protected_person_id;
  if dossier_role is null then raise exception using errcode='42501',message='Dossier introuvable.'; end if;
  return query
    select f.feature_key,f.implementation_status,d.read_reason is null,d.write_reason is null,d.read_reason,d.write_reason
    from public.subscription_features f
    cross join lateral (select
      case when f.implementation_status='upcoming' then 'feature_upcoming'
           when dossier_role='read_only' and f.feature_key in ('data_export','bank_operation_automation') then 'role_forbidden' end,
      case when f.implementation_status='upcoming' then 'feature_upcoming'
           when f.feature_key='data_export' then 'operation_not_supported'
           when dossier_role='read_only' then 'role_forbidden' end) d(read_reason,write_reason)
    order by case f.feature_key when 'core_management' then 1 when 'existing_accounting_documents' then 2
      when 'data_export' then 3 when 'bank_operation_automation' then 4 when 'central_document_management' then 5 end;
end;
$$;

-- Reuse admin requests for named autonomous invitations. The previous public
-- INSERT policy is closed. Older invitation links remain historical.
alter table public.account_requests add column private_invitation boolean not null default false;
drop policy account_requests_public_insert on public.account_requests;
create policy account_requests_private_admin_insert on public.account_requests
for insert to authenticated with check (
  public.is_platform_admin() and private_invitation and status='approved' and reviewed_by=auth.uid()
  and reviewed_at is not null and invitation_used_at is null
  and invitation_token_hash ~ '^[0-9a-f]{64}$' and invitation_expires_at>now()
);

-- The confirmation/approval boundary applies even when Auth is called
-- directly. The proof is transient and never stored in Auth metadata.
create function billing_internal.require_private_signup_invitation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  proof text := new.raw_user_meta_data->>'patrigest_signup_proof';
  intent text := new.raw_user_meta_data->>'patrigest_registration_intent';
  invitation_id uuid;
begin
  new.raw_user_meta_data := coalesce(new.raw_user_meta_data,'{}'::jsonb) - 'patrigest_signup_proof'
    - 'patrigest_trial_terms_accepted' - 'patrigest_trial_terms_version';
  if session_user <> 'supabase_auth_admin' and current_setting('role',true) is distinct from 'supabase_auth_admin' then
    return new;
  end if;
  if proof ~ '^[0-9a-f]{64}$' and intent='autonomous' then
    update public.account_requests r set invitation_used_at=clock_timestamp()
      where r.private_invitation and r.status='approved' and r.invitation_used_at is null
        and r.invitation_expires_at>clock_timestamp() and r.invitation_token_hash=proof
        and lower(btrim(r.email))=lower(btrim(new.email))
        and exists (select 1 from public.platform_administrators a where a.user_id=r.reviewed_by)
      returning r.id into invitation_id;
  elsif proof ~ '^[0-9a-f]{64}$' and intent='collaborator' then
    select i.id into invitation_id from public.protected_person_invitations i
      join public.protected_persons p on p.id=i.protected_person_id
      where i.token_hash=proof and lower(btrim(i.email))=lower(btrim(new.email))
        and i.accepted_at is null and i.revoked_at is null and i.declined_at is null
        and i.expires_at>clock_timestamp() and p.status='active'
      for update of i;
  end if;
  if invitation_id is null or new.is_anonymous then
    raise exception using errcode='42501',message='Une invitation privée valide est requise.';
  end if;
  return new;
end;
$$;
revoke all on function billing_internal.require_private_signup_invitation() from public,anon,authenticated,service_role;
create trigger auth_users_require_private_signup_invitation
  before insert on auth.users for each row execute function billing_internal.require_private_signup_invitation();

create or replace function public.initialize_application_user_authorization()
returns trigger language plpgsql security definer set search_path = '' as $$
declare intent text := case when new.raw_user_meta_data->>'patrigest_registration_intent'='collaborator'
  then 'collaborator' else 'autonomous' end;
begin
  insert into public.application_user_authorizations(user_id,status,registration_intent,autonomous_registration_status)
    values(new.id,'pending',intent,case when intent='autonomous' then 'pending' end) on conflict(user_id) do nothing;
  return new;
end;
$$;

create or replace function public.review_application_user_registration(p_user_id uuid,p_decision text)
returns text language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_platform_admin() or p_user_id=auth.uid()
    or exists(select 1 from public.platform_administrators a where a.user_id=p_user_id) then
    raise exception using errcode='42501',message='Accès administrateur requis.';
  end if;
  if p_decision is null or p_decision not in ('active','rejected') then
    raise exception using errcode='22023',message='Décision invalide.';
  end if;
  if not exists(select 1 from auth.users u where u.id=p_user_id and u.email_confirmed_at is not null)
    or billing_internal.is_private_test_fixture(p_user_id)
    or billing_internal.has_sealed_lifecycle_erasure(p_user_id) then
    raise exception using errcode='42501',message='Ce compte ne peut pas être activé.';
  end if;
  update public.application_user_authorizations
    set autonomous_registration_status=p_decision,status=p_decision,
      account_mode=case when p_decision='active' then 'autonomous' end,
      status_changed_by=auth.uid(),status_changed_at=clock_timestamp()
    where user_id=p_user_id and registration_intent='autonomous'
      and autonomous_registration_status='pending' and status='pending';
  if not found then raise exception 'Cette inscription a déjà été traitée ou est indisponible.'; end if;
  return p_decision;
end;
$$;

-- Keep irreversible protection for already sealed work. Only the commercial
-- execution entry points lose their service grants.
revoke execute on function public.lifecycle_erasure_recipient(uuid,uuid),
  public.seal_lifecycle_erasure(uuid,uuid,jsonb,text,text),
  public.claim_sealed_lifecycle_erasure(uuid),
  public.claim_subscription_lifecycle_notifications()
  from service_role;
