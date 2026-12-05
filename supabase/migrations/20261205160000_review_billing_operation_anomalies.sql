create table billing_internal.operation_anomaly_reviews (
  anomaly_id text primary key check (anomaly_id ~ '^[0-9a-f]{64}$'),
  kind text not null check (kind in ('stripe', 'notification', 'erasure')),
  source_id text not null,
  reason text not null,
  mode text check (mode in ('test', 'live')),
  reviewed_at timestamptz not null default clock_timestamp(),
  reviewed_by uuid not null,
  comment text not null check (char_length(comment) between 1 and 500 and comment !~ '^[[:space:]]*$'),
  check ((kind = 'stripe') = (mode is not null))
);
alter table billing_internal.operation_anomaly_reviews enable row level security;
revoke all on billing_internal.operation_anomaly_reviews from public, anon, authenticated, service_role;

-- The identity includes the source and technical occurrence, never an owner or a recipient.
-- A later attempt or a different reason cannot inherit an earlier review.
create view billing_internal.operation_anomalies as
select encode(sha256(convert_to(jsonb_build_array(a.kind,a.source_id,a.occurrence,a.reason,a.mode)::text,'UTF8')),'hex') as id,
  a.kind,a.source_id,a.reason,a.mode
from (
  select 'stripe' as kind, e.context_id::text || '/' || e.stripe_event_id as source_id,
    jsonb_build_array(e.state,e.attempts,e.received_at at time zone 'UTC') as occurrence,
    coalesce(e.error_code,'UNKNOWN') as reason,c.mode
  from public.billing_stripe_events e join public.billing_stripe_contexts c on c.id=e.context_id
  where e.state='dead_letter' or (e.state='ignored' and e.error_code='ERASURE_LATE_PAYMENT_REVIEW')
  union all
  select 'stripe',a.id::text,
    jsonb_build_array(a.trial_schedule_cancel_requested_at at time zone 'UTC'),
    'TRIAL_CANCELLATION_REVIEW',c.mode
  from public.billing_checkout_attempts a join public.billing_stripe_contexts c on c.id=a.context_id
  where (a.state='cancel_pending' or a.trial_cancel_reconciliation_pending) and a.trial_schedule_issue='verification'
  union all
  select 'notification',j.id::text,jsonb_build_array(j.attempts),j.notification_code,null
  from public.billing_notification_jobs j where j.state='dead_letter'
  union all
  select 'erasure',j.id::text,jsonb_build_array(j.state,j.reserved_at at time zone 'UTC',d.token),
    case
      when w.confirmation_failed_at is not null then 'confirmation_expired'
      when d.outcome='running' then 'interrupted'
      when d.outcome not in ('completed','already_completed','incomplete') then d.outcome
      when j.state='attention_required' then 'review_required'
      when j.state='reserved' then 'review_interrupted'
      when j.state='irreversible' and d.outcome is distinct from 'incomplete' then 'resume_required'
      when j.state='completed' and w.confirmation_ciphertext is not null then 'confirmation_unconfirmed'
    end,null
  from public.billing_purge_jobs j
  left join billing_internal.erasure_work w on w.job_id=j.id
  left join billing_internal.erasure_dispatch d on d.job_id=j.id
  where j.state in ('attention_required','reserved','irreversible','completed')
    and (j.review_until is null or j.review_until<=statement_timestamp())
    and (w.worker_until is null or w.worker_until<=statement_timestamp())
    and (d.outcome is distinct from 'running' or d.next_attempt_at<=statement_timestamp())
    and (j.state<>'completed' or w.confirmation_sent_at is null)
) a where a.reason is not null;
revoke all on billing_internal.operation_anomalies from public, anon, authenticated, service_role;

create or replace function public.get_billing_operations_health()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then
    raise exception using errcode='42501',message='Accès administrateur requis.';
  end if;

  return (
    with anomalies as materialized (select * from billing_internal.operation_anomalies)
    select jsonb_build_object(
      'erasureEnabled',(select purges_enabled from public.billing_runtime_config where singleton),
      'stripe',coalesce((
        select jsonb_agg(to_jsonb(s) order by s.mode,s.reason) from (
          select mode,reason,count(*) as count from anomalies where kind='stripe' group by mode,reason
        ) s
      ),'[]'::jsonb),
      'notifications',coalesce((
        select jsonb_agg(to_jsonb(n) order by n.reason) from (
          select reason,count(*) as count from anomalies where kind='notification' group by reason
        ) n
      ),'[]'::jsonb),
      'erasures',coalesce((
        select jsonb_agg(to_jsonb(e) order by e.reason) from (
          select reason,count(*) as count from anomalies where kind='erasure' group by reason
        ) e
      ),'[]'::jsonb),
      'anomalies',coalesce((
        select jsonb_agg(jsonb_build_object(
          'id',a.id,'kind',a.kind,'reason',a.reason,'mode',a.mode,'source',a.source_id,
          'review',case when r.anomaly_id is not null then jsonb_build_object(
            'at',r.reviewed_at,'administrator',r.reviewed_by,'comment',r.comment
          ) end
        ) order by (r.anomaly_id is not null),a.kind,a.mode,a.reason,a.id)
        from anomalies a left join billing_internal.operation_anomaly_reviews r on r.anomaly_id=a.id
      ),'[]'::jsonb)
    )
  );
end;
$$;

create function public.review_billing_operation_anomaly(p_anomaly_id text,p_comment text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  cleaned_comment text := regexp_replace(p_comment,'^[[:space:]]+|[[:space:]]+$','','g');
begin
  if actor is null or not public.is_platform_admin() then
    raise exception using errcode='42501',message='Accès administrateur requis.';
  end if;
  if p_anomaly_id is null or p_anomaly_id !~ '^[0-9a-f]{64}$'
    or cleaned_comment is null or char_length(cleaned_comment) not between 1 and 500 then
    raise exception using errcode='22023',message='Un commentaire de 1 à 500 caractères est requis.';
  end if;

  insert into billing_internal.operation_anomaly_reviews(anomaly_id,kind,source_id,reason,mode,reviewed_by,comment)
  select a.id,a.kind,a.source_id,a.reason,a.mode,actor,cleaned_comment
  from billing_internal.operation_anomalies a where a.id=p_anomaly_id
  on conflict (anomaly_id) do nothing;
  return exists(select 1 from billing_internal.operation_anomaly_reviews where anomaly_id=p_anomaly_id);
end;
$$;
revoke all on function public.review_billing_operation_anomaly(text,text) from public, anon, authenticated, service_role;
grant execute on function public.review_billing_operation_anomaly(text,text) to authenticated;
