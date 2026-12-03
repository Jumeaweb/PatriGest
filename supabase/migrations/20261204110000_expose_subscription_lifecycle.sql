-- Keep the existing feature switches and access entry points.
create or replace function billing_internal.can_read_dossier_as(p_user_id uuid, p_person_id uuid)
returns boolean language sql stable set search_path = '' as $$
  select p_user_id is not null
    and public.has_application_business_access(p_user_id, statement_timestamp())
    and exists (
      select 1 from public.protected_persons person
      cross join public.billing_runtime_config config
      cross join public.account_trial_runtime_config trial
      where person.id = p_person_id and (
        person.owner_id = p_user_id or (
          exists (select 1 from public.protected_person_access access
            where access.protected_person_id = person.id and access.user_id = p_user_id)
          and case when config.shared_access_enforcement_enabled then exists (
            select 1 from public.billing_resolve_entitlements_at(person.owner_id, statement_timestamp()) decision
            where decision.access_source in ('trial', 'commercial', 'administrative', 'legacy', 'development')
          ) when trial.enforcement_enabled then
            public.has_application_business_access(person.owner_id, statement_timestamp())
          else true end
        )
      )
    );
$$;

create function public.get_current_subscription_lifecycle()
returns jsonb language sql stable security definer set search_path = '' as $$
  select case
    when subject.account_mode = 'collaborator' then jsonb_build_object(
      'suspendedSharedDossiers', (
        select count(*) from public.protected_person_access access
        join public.protected_persons person on person.id = access.protected_person_id
        where access.user_id = subject.user_id and person.status = 'active'
          and not billing_internal.can_read_dossier_as(subject.user_id, person.id)
      ))
    when subject.account_mode = 'autonomous' and (config.commercial_access_enabled
      or billing_internal.stripe_test_paid_enabled(subject.user_id)
      or (trial.enforcement_enabled and decision.lifecycle_state in ('trial_suspended', 'purge_eligible')
        and decision.retention_until = history.deletion_eligible_at))
    then jsonb_build_object(
      'state', decision.lifecycle_state, 'source', decision.access_source,
      'graceUntil', decision.grace_ends_at, 'rightsUntil', decision.rights_end_at,
      'suspendedAt', decision.retention_started_at, 'retentionUntil', decision.retention_until)
  end
  from public.application_user_authorizations subject
  cross join public.billing_runtime_config config
  cross join public.account_trial_runtime_config trial
  cross join lateral public.billing_resolve_entitlements_at(subject.user_id, statement_timestamp()) decision
  left join public.account_trials history on history.user_id = subject.user_id
  where subject.user_id = auth.uid() and subject.status = 'active'
    and not exists (select 1 from public.platform_administrators a where a.user_id = subject.user_id);
$$;

revoke all on function public.get_current_subscription_lifecycle() from public, anon, authenticated, service_role;
grant execute on function public.get_current_subscription_lifecycle() to authenticated;
