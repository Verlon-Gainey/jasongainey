-- Global plans become templates, and organizations own their own instances.
--
-- The previous shape had a global plan an organization enrolled in, sharing
-- the plan's rate and criteria with everyone else on it. That turned out to
-- be the wrong idea: two organizations teaching at the same venue may well
-- have negotiated different percentages, and neither should be able to
-- change what the other owes.
--
-- So a plan with organization_id null is now purely a TEMPLATE. It is never
-- active, never produces a report, and nobody is billed against it. It exists
-- so a site admin can set up "Venue use fee" once, with sensible criteria and
-- wording, and an organization can start from it instead of from nothing.
--
-- Copying a template produces an ordinary plan owned by that organization,
-- which its admins own outright — rate, criteria, wording, recipients, all of
-- it. template_id records where it came from, for reference only: later edits
-- to the template never reach back into a copy, because a copy is somebody's
-- agreed commercial terms and must not move under them.
--
-- That removes the need for enrolments entirely. An organization's plan IS
-- its participation, and `active` is what switches it on and off, so the
-- settings that lived on the enrolment move onto the plan itself.

-- ---------------------------------------------------------------------------
-- Delivery settings move onto the plan
-- ---------------------------------------------------------------------------

alter table commission_plans
  add column template_id uuid references commission_plans(id) on delete set null,
  add column report_recipients text[] not null default '{}',
  add column invoice_recipient text,
  add column approver_email text;

comment on column commission_plans.organization_id is
  'Null: a template — inert, never billed, there to be copied. Set: a real '
  'plan owned by that organization, which its admins own outright.';
comment on column commission_plans.template_id is
  'The template this plan was copied from, for reference. Editing that '
  'template never changes this plan: a copy is agreed commercial terms.';

-- ---------------------------------------------------------------------------
-- Turn each enrolment into a plan the organization owns
-- ---------------------------------------------------------------------------

do $$
declare
  v_enrolment record;
  v_template commission_plans%rowtype;
  v_new_id uuid;
begin
  if to_regclass('public.commission_enrolments') is null then
    return;
  end if;

  for v_enrolment in execute 'select * from commission_enrolments' loop
    select * into v_template from commission_plans where id = v_enrolment.plan_id;
    continue when not found;

    -- An organization that had made its own plan already owns it; only a
    -- shared one needs copying.
    if v_template.organization_id is not null then
      update commission_plans
      set report_recipients = v_enrolment.report_recipients,
          invoice_recipient = v_enrolment.invoice_recipient,
          approver_email = v_enrolment.approver_email,
          active = v_enrolment.enabled and v_template.active
      where id = v_template.id;
      continue;
    end if;

    insert into commission_plans (
      organization_id, template_id, name, description, active, basis, period, timezone,
      payee, invoice_prefix, method, rate_bps, tiers, amount_cents, minimum_cents, cap_cents,
      location_ids, service_ids, lesson_category_ids, coach_ids, package_ids, customer_emails,
      min_riders, max_riders, min_price_cents, max_price_cents, line_description_source,
      report_title_template, invoice_description_template,
      report_email_subject, report_email_body, invoice_email_subject, invoice_email_body,
      report_recipients, invoice_recipient, approver_email
    )
    values (
      v_enrolment.organization_id, v_template.id, v_template.name, v_template.description,
      v_enrolment.enabled, v_template.basis, v_template.period, v_template.timezone,
      v_template.payee, v_template.invoice_prefix, v_template.method, v_template.rate_bps,
      v_template.tiers, v_template.amount_cents, v_template.minimum_cents, v_template.cap_cents,
      v_template.location_ids, v_template.service_ids, v_template.lesson_category_ids,
      v_template.coach_ids, v_template.package_ids, v_template.customer_emails,
      v_template.min_riders, v_template.max_riders, v_template.min_price_cents, v_template.max_price_cents,
      v_template.line_description_source,
      -- Wording the organization had chosen for itself wins over the template's.
      coalesce(v_enrolment.report_title_template, v_template.report_title_template),
      coalesce(v_enrolment.invoice_description_template, v_template.invoice_description_template),
      coalesce(v_enrolment.report_email_subject, v_template.report_email_subject),
      coalesce(v_enrolment.report_email_body, v_template.report_email_body),
      coalesce(v_enrolment.invoice_email_subject, v_template.invoice_email_subject),
      coalesce(v_enrolment.invoice_email_body, v_template.invoice_email_body),
      v_enrolment.report_recipients, v_enrolment.invoice_recipient, v_enrolment.approver_email
    )
    returning id into v_new_id;

    -- Any report already made against the shared plan belongs to the copy.
    update commission_reports
    set plan_id = v_new_id
    where plan_id = v_template.id and organization_id = v_enrolment.organization_id;
  end loop;

  -- A template is inert from here on.
  update commission_plans set active = false where organization_id is null;
end $$;

drop table if exists commission_enrolments;

-- ---------------------------------------------------------------------------
-- A template can never be billed against
-- ---------------------------------------------------------------------------

create or replace function commission_report_plan_is_owned()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_owner uuid;
begin
  select organization_id into v_owner from commission_plans where id = new.plan_id;
  if v_owner is null then
    raise exception 'That commission is a template. Copy it to this organization before reporting on it.'
      using errcode = '55000';
  end if;
  if v_owner <> new.organization_id then
    raise exception 'That commission belongs to another organization.' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger commission_reports_plan_is_owned
  before insert or update of plan_id, organization_id on commission_reports
  for each row
  execute function commission_report_plan_is_owned();

revoke execute on function commission_report_plan_is_owned() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Candidates: a plan is its organization's, and there is no enrolment
-- ---------------------------------------------------------------------------

create or replace function commission_report_candidates(
  p_plan_id uuid,
  p_organization_id uuid,
  p_period_start date,
  p_period_end date
)
returns table (
  booking_id uuid,
  occurred_on date,
  order_ref text,
  description text,
  service_name text,
  category text,
  rider_count int,
  source_total_cents int,
  booking_count int,
  booking_index int,
  is_package boolean,
  problem text
)
language plpgsql
stable
set search_path = public
as $$
declare
  v_plan commission_plans%rowtype;
begin
  select * into v_plan from commission_plans where id = p_plan_id;
  if not found then
    raise exception 'Commission plan not found.' using errcode = 'P0002';
  end if;
  if v_plan.organization_id is null then
    raise exception 'That commission is a template. Copy it to this organization before reporting on it.'
      using errcode = '55000';
  end if;
  if v_plan.organization_id <> p_organization_id then
    raise exception 'That commission belongs to another organization.' using errcode = '42501';
  end if;

  return query
  with
  package_bookings as (
    select
      b.id as booking_id,
      pp.id as purchase_id,
      pp.package_id,
      pp.price_cents,
      row_number() over (partition by pp.id order by b.starts_at, b.id) - 1 as idx
    from bookings b
    join package_purchase_items ppi on ppi.id = b.package_purchase_item_id
    join package_purchases pp on pp.id = ppi.purchase_id
  ),
  package_credits as (
    select ppi.purchase_id, sum(ppi.quantity)::int as credits
    from package_purchase_items ppi
    group by ppi.purchase_id
  ),
  order_bookings as (
    select
      b.id as booking_id,
      row_number() over (partition by oi.order_id order by b.starts_at, b.id) - 1 as idx,
      count(*) over (partition by oi.order_id)::int as bookings
    from bookings b
    join order_items oi on oi.id = b.order_item_id
    where b.package_purchase_item_id is null
  ),
  riders_per_booking as (
    select r.booking_id, count(*)::int as riders from riders r group by r.booking_id
  ),
  dated as (
    select
      b.id,
      case
        when v_plan.basis = 'sale_completed' then (o.paid_at at time zone v_plan.timezone)::date
        else (b.starts_at at time zone v_plan.timezone)::date
      end as on_date
    from bookings b
    join order_items oi on oi.id = b.order_item_id
    join orders o on o.id = oi.order_id
  )
  select
    b.id,
    d.on_date,
    coalesce(o.legacy_order_number, o.order_number)::text,
    case
      when v_plan.line_description_source = 'service' then s.name
      when s.name ilike '%group%' then 'Group Lesson'
      else 'Private Lesson'
    end,
    s.name,
    case when s.name ilike '%group%' then 'Group Lesson' else 'Private Lesson' end,
    coalesce(rb.riders, 0),
    case when pb.booking_id is not null then pb.price_cents else o.total_cents end,
    case when pb.booking_id is not null then pc.credits else ob.bookings end,
    case when pb.booking_id is not null then pb.idx::int else ob.idx::int end,
    pb.booking_id is not null,
    case
      when b.status = 'pending_payment'
        then 'This lesson is still held for a checkout that was never finished.'
      when coalesce(case when pb.booking_id is not null then pc.credits else ob.bookings end, 0) < 1
        then 'No bookings could be counted on this order, so there is nothing to divide by.'
      when coalesce(case when pb.booking_id is not null then pb.price_cents else o.total_cents end, 0) < 1
        then 'This order has no amount to divide, so the booking has no value.'
      else null
    end
  from bookings b
  join order_items oi on oi.id = b.order_item_id
  join orders o on o.id = oi.order_id
  join services s on s.id = b.service_id
  join coaches c on c.id = b.coach_id
  join customers cu on cu.id = o.customer_id
  join dated d on d.id = b.id
  left join package_bookings pb on pb.booking_id = b.id
  left join package_credits pc on pc.purchase_id = pb.purchase_id
  left join order_bookings ob on ob.booking_id = b.id
  left join riders_per_booking rb on rb.booking_id = b.id
  where c.organization_id = p_organization_id
    and d.on_date is not null
    and d.on_date >= p_period_start
    and d.on_date < p_period_end
    and b.status <> 'cancelled'
    and o.status not in ('cancelled', 'failed')
    and (cardinality(v_plan.location_ids) = 0 or b.location_id = any (v_plan.location_ids))
    and (cardinality(v_plan.service_ids) = 0 or b.service_id = any (v_plan.service_ids))
    and (cardinality(v_plan.lesson_category_ids) = 0 or s.category_id = any (v_plan.lesson_category_ids))
    and (cardinality(v_plan.coach_ids) = 0 or b.coach_id = any (v_plan.coach_ids))
    and (cardinality(v_plan.package_ids) = 0 or pb.package_id = any (v_plan.package_ids))
    and (cardinality(v_plan.customer_emails) = 0 or lower(cu.email) = any (v_plan.customer_emails))
    and (v_plan.min_riders is null or coalesce(rb.riders, 0) >= v_plan.min_riders)
    and (v_plan.max_riders is null or coalesce(rb.riders, 0) <= v_plan.max_riders)
  order by d.on_date, b.id;
end;
$$;

revoke execute on function commission_report_candidates(uuid, uuid, date, date) from public, anon, authenticated;
grant execute on function commission_report_candidates(uuid, uuid, date, date) to service_role;
