alter table billing_internal.payment_incident_reviews
  add column amount_cents bigint check (amount_cents>=0),
  add column stripe_reason text,
  add column stripe_status text,
  add column reply_by timestamptz;

alter table public.billing_notification_jobs
  alter column episode_id drop not null,
  add column payment_incident_id uuid references billing_internal.payment_incident_reviews(id),
  add column payment_incident_key text unique,
  add column payment_incident_recipient text,
  add constraint billing_notification_jobs_single_source check (
    (episode_id is not null and payment_incident_id is null and payment_incident_key is null and payment_incident_recipient is null)
    or (episode_id is null and payment_incident_id is not null and payment_incident_key is not null)
  );

create index payment_incident_reviews_object_idx
  on billing_internal.payment_incident_reviews(context_id,stripe_object_id);

create view billing_internal.administrative_payment_incident_rows as
select r.id,r.stripe_object_id,r.category,r.disposition,r.reason as decision_reason,r.decided_at,
  r.amount_cents,i.amount_due_cents,i.currency,r.stripe_reason,r.stripe_status,r.reply_by,
  cx.mode,e.stripe_created_at as occurred_at,u.email,
  row_number() over (partition by r.context_id,r.stripe_object_id
    order by e.stripe_created_at desc,r.observed_at desc,r.id desc)=1 as current
from billing_internal.payment_incident_reviews r
join public.billing_stripe_events e on (e.context_id,e.stripe_event_id)=(r.context_id,r.stripe_event_id)
join public.billing_stripe_contexts cx on cx.id=r.context_id
join public.billing_invoice_periods i on i.id=r.invoice_id
join public.billing_subscriptions s on s.id=i.billing_subscription_id
join public.billing_customers c on c.id=s.billing_customer_id
left join auth.users u on u.id=c.owner_id;

create function public.get_administrative_payment_incidents(
  p_filter text default 'all',p_mode text default 'all',p_page integer default 1,p_review uuid default null
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then raise exception using errcode='42501',message='Accès administrateur requis.'; end if;
  if p_filter is null or p_filter not in ('all','decision','partial','total_refund','open','won','lost','treated')
    or p_mode is null or p_mode not in ('all','test','live') or p_page is null or p_page not between 1 and 10000
    then raise exception using errcode='22023',message='Filtre d’incidents invalide.'; end if;
  return (
    with scope as (
      select r.*, r.mode='test' and r.current and r.disposition is null
        and r.category in ('refund_current','dispute_lost','fraud') as actionable,
        r.category in ('dispute_open','fraud') as open_dispute
      from billing_internal.administrative_payment_incident_rows r
      where (p_mode='all' or r.mode=p_mode) and (p_review is null or r.id=p_review)
    ), filtered as (
      select s.* from scope s where case p_filter
        when 'decision' then s.actionable
        when 'partial' then s.category='refund_partial'
        when 'total_refund' then s.category in ('refund_current','refund_historical')
        when 'open' then s.current and s.open_dispute
        when 'won' then s.current and s.category='dispute_won'
        when 'lost' then s.current and s.category='dispute_lost'
        when 'treated' then s.disposition is not null
        else true end
    ), page as (
      select * from filtered order by occurred_at desc,id offset (p_page-1)*25 limit 25
    )
    select jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(page) order by occurred_at desc,id) from page),'[]'),
      'total',(select count(*) from filtered),'counts',(select jsonb_build_object(
        'all',count(*),'decision',count(*) filter(where actionable),'partial',count(*) filter(where category='refund_partial'),
        'total_refund',count(*) filter(where category in ('refund_current','refund_historical')),
        'open',count(*) filter(where current and open_dispute),'won',count(*) filter(where current and category='dispute_won'),
        'lost',count(*) filter(where current and category='dispute_lost'),'treated',count(*) filter(where disposition is not null)) from scope))
  );
end;
$$;

create function public.record_test_payment_incident_details(p_account text,p_event text,p_lease uuid,
  p_intent text,p_kind text,p_status text,p_refunded bigint,p_captured bigint,p_amount bigint,
  p_stripe_reason text,p_stripe_status text,p_reply_by timestamptz)
returns text language plpgsql security definer set search_path = '' as $$
declare
  result text;
  incident billing_internal.payment_incident_reviews%rowtype;
  notice_key text;
  at_now timestamptz := clock_timestamp();
begin
  result:=public.record_test_payment_incident(p_account,p_event,p_lease,p_intent,p_kind,p_status,p_refunded,p_captured);
  if result<>'INCIDENT_RECORDED' then return result; end if;
  update billing_internal.payment_incident_reviews r
  set amount_cents=case when p_amount>=0 then p_amount end,
      stripe_reason=case when p_stripe_reason ~ '^[a-z_]{1,64}$' then p_stripe_reason end,
      stripe_status=case when p_stripe_status ~ '^[a-z_]{1,64}$' then p_stripe_status end,
      reply_by=p_reply_by
  from public.billing_stripe_contexts cx
  where r.context_id=cx.id and cx.mode='test' and cx.stripe_account_id=p_account
    and r.stripe_event_id=p_event and r.stripe_status is null
  returning r.* into incident;
  if not found or not exists(select 1 from public.billing_runtime_config where notifications_enabled) then return result; end if;

  notice_key:=concat_ws(':',incident.context_id,incident.stripe_object_id,incident.category,
    case when p_kind='refund' then p_refunded::text end);
  insert into public.billing_notification_jobs(payment_incident_id,payment_incident_key,notification_code,due_at,deadline_at)
  values(incident.id,notice_key,'payment_'||incident.category,at_now,incident.reply_by)
  on conflict (payment_incident_key) do nothing;

  if incident.reply_by>at_now and incident.stripe_status in ('needs_response','warning_needs_response') then
    insert into public.billing_notification_jobs(payment_incident_id,payment_incident_key,notification_code,due_at,deadline_at)
    values(incident.id,concat_ws(':',incident.context_id,incident.stripe_object_id,'reply',extract(epoch from incident.reply_by)),
      'payment_reply_reminder',greatest(at_now,incident.reply_by-interval '24 hours'),incident.reply_by)
    on conflict (payment_incident_key) do nothing;
  end if;
  return result;
end;
$$;

create function public.claim_payment_incident_notifications(p_recipient text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  work public.billing_notification_jobs%rowtype;
  output jsonb := '[]'::jsonb;
  at_now timestamptz := clock_timestamp();
begin
  if p_recipient is null or length(p_recipient)>254 or p_recipient !~ '^[^[:space:]@]+@[^[:space:]@]+$'
    or not exists(select 1 from public.billing_runtime_config where notifications_enabled) then return output; end if;

  for work in select j.* from public.billing_notification_jobs j
    where j.payment_incident_id is not null and ((j.state in ('pending','retry') and j.due_at<=at_now)
      or (j.state='reserved' and j.lease_until<=at_now))
    order by j.due_at,j.id limit 8 for update of j skip locked
  loop
    if work.notification_code='payment_reply_reminder' and (work.deadline_at<=at_now or not exists(
      select 1 from billing_internal.payment_incident_reviews origin
      join billing_internal.administrative_payment_incident_rows latest on latest.stripe_object_id=origin.stripe_object_id and latest.current
      join billing_internal.payment_incident_reviews r on r.id=latest.id and r.context_id=origin.context_id
      where origin.id=work.payment_incident_id and latest.reply_by=work.deadline_at
        and latest.stripe_status in ('needs_response','warning_needs_response'))) then
      update public.billing_notification_jobs set state='canceled',canceled_at=at_now,
        lease_token=null,lease_until=null where id=work.id;
      continue;
    end if;
    if work.attempts>=6 or work.first_attempt_at+interval '23 hours'<=at_now then
      update public.billing_notification_jobs set state='dead_letter',lease_token=null,lease_until=null where id=work.id;
      continue;
    end if;
    update public.billing_notification_jobs j set state='reserved',attempts=j.attempts+1,
      first_attempt_at=coalesce(j.first_attempt_at,at_now),lease_token=gen_random_uuid(),lease_until=at_now+interval '2 minutes',
      payment_incident_recipient=coalesce(j.payment_incident_recipient,p_recipient)
    where j.id=work.id returning j.* into work;
    output:=output||jsonb_build_array(jsonb_build_object('id',work.id,'lease',work.lease_token,'key',work.idempotency_key,
      'email',work.payment_incident_recipient,'code',work.notification_code,'deadline',work.deadline_at,
      'mode',(select cx.mode from billing_internal.payment_incident_reviews r
        join public.billing_stripe_contexts cx on cx.id=r.context_id where r.id=work.payment_incident_id)));
  end loop;
  return output;
end;
$$;

revoke all on billing_internal.administrative_payment_incident_rows from public,anon,authenticated,service_role;
revoke all on function public.get_administrative_payment_incidents(text,text,integer,uuid),
  public.record_test_payment_incident_details(text,text,uuid,text,text,text,bigint,bigint,bigint,text,text,timestamptz),
  public.claim_payment_incident_notifications(text) from public,anon,authenticated,service_role;
grant execute on function public.get_administrative_payment_incidents(text,text,integer,uuid) to authenticated;
grant execute on function public.record_test_payment_incident_details(text,text,uuid,text,text,text,bigint,bigint,bigint,text,text,timestamptz),
  public.claim_payment_incident_notifications(text) to service_role;
