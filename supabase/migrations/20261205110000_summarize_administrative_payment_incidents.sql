-- Keep the existing detailed list and the summary on the same predicates.
create view billing_internal.classified_payment_incidents as
select r.*,
  r.mode='test' and r.current and r.disposition is null
    and r.category in ('refund_current','dispute_lost','fraud') as actionable,
  r.category in ('dispute_open','fraud') as open_dispute
from billing_internal.administrative_payment_incident_rows r;

revoke all on billing_internal.classified_payment_incidents from public,anon,authenticated,service_role;

create or replace function public.get_administrative_payment_incidents(
  p_filter text default 'all',p_mode text default 'all',p_page integer default 1,p_review uuid default null
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then raise exception using errcode='42501',message='Accès administrateur requis.'; end if;
  if p_filter is null or p_filter not in ('all','decision','partial','total_refund','open','won','lost','treated')
    or p_mode is null or p_mode not in ('all','test','live') or p_page is null or p_page not between 1 and 10000
    then raise exception using errcode='22023',message='Filtre d’incidents invalide.'; end if;
  return (
    with scope as (
      select r.* from billing_internal.classified_payment_incidents r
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

create function public.get_administrative_payment_incident_summary()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then
    raise exception using errcode='42501',message='Accès administrateur requis.';
  end if;

  return (
    with incidents as (
      -- The existing projection marks the latest event per environment/account and Stripe object.
      select mode, case
        when actionable then 'action_required'
        when open_dispute then 'in_progress'
        else 'resolved'
      end as stage
      from billing_internal.classified_payment_incidents
      where current
    ), totals as (
      select env.mode, jsonb_build_object(
        'total',count(i.stage),
        'actionRequired',count(*) filter (where i.stage='action_required'),
        'inProgress',count(*) filter (where i.stage='in_progress'),
        'resolved',count(*) filter (where i.stage='resolved')
      ) as counts
      from (values ('test'),('live')) env(mode)
      left join incidents i on i.mode=env.mode
      group by env.mode
    )
    select jsonb_object_agg(mode,counts) from totals
  );
end;
$$;

revoke all on function public.get_administrative_payment_incident_summary() from public,anon,authenticated,service_role;
grant execute on function public.get_administrative_payment_incident_summary() to authenticated;
