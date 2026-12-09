-- Coaches become providers (decided 2026-12-05).
--
-- A provider is a person in an organization who provides services: a coach
-- for lessons, a painter for painting. Coach is one provider type among
-- them (the next migration), so every database name that said coach now
-- says provider:
--   coaches → providers, coaches_public → providers_public,
--   coach_services / coach_locations / coach_weekly_hours → provider_*,
--   every coach_id / coach_ids column → provider_id / provider_ids,
--   bookings.needs_coach_approval / coach_approved_* → *provider*,
--   functions, parameters, constraints, indexes, triggers and policies alike,
--   the login role 'coach' → 'provider', the 'coach' page template →
--   'provider', the 'coach-cards' section → 'provider-cards', and the
--   'coach_pages' navigation target → 'provider_pages'.
--
-- Business content keeps its words: the Coach Craft page, a "Coaches" menu
-- label, the coaching lessons category, and messages about lessons.
--
-- Generated from the catalog: each function is the one migrations up to
-- 20261205124515 left, with its identifiers renamed. Functions whose
-- parameters or result columns are renamed are dropped and created again,
-- with their grants.

set check_function_bodies = off;

-- ─────────────────────────────────────────────
-- CHECKS THAT NAME A COACH VALUE come off first, while the values change;
-- they go back on, renamed, at the end.
-- ─────────────────────────────────────────────
alter table audit_log drop constraint audit_log_actor_role_check;
alter table navigation_items drop constraint navigation_items_target_check;
alter table profiles drop constraint profiles_coach_role_requires_coach_id;
alter table profiles drop constraint profiles_role_check;

-- ─────────────────────────────────────────────
-- TABLES, THE VIEW AND COLUMNS
-- ─────────────────────────────────────────────
alter table coach_locations rename to provider_locations;
alter table coach_services rename to provider_services;
alter table coach_weekly_hours rename to provider_weekly_hours;
alter table coaches rename to providers;
alter view coaches_public rename to providers_public;
alter table bookings rename column coach_approved_at to provider_approved_at;
alter table bookings rename column coach_approved_by to provider_approved_by;
alter table bookings rename column coach_id to provider_id;
alter table bookings rename column needs_coach_approval to needs_provider_approval;
alter table provider_locations rename column coach_id to provider_id;
alter table provider_services rename column coach_id to provider_id;
alter table provider_weekly_hours rename column coach_id to provider_id;
alter table commission_plans rename column coach_ids to provider_ids;
alter table coupons rename column coach_ids to provider_ids;
alter table events rename column coach_id to provider_id;
alter table pages rename column coach_id to provider_id;
alter table payment_attempts rename column coach_id to provider_id;
alter table profiles rename column coach_id to provider_id;
alter table rider_seat_requests rename column decided_by_coach_id to decided_by_provider_id;

-- ─────────────────────────────────────────────
-- CONSTRAINTS, INDEXES, TRIGGERS AND POLICIES
-- ─────────────────────────────────────────────
alter table bookings rename constraint bookings_coach_id_fkey to bookings_provider_id_fkey;
alter table bookings rename constraint bookings_no_coach_overlap to bookings_no_provider_overlap;
alter table provider_locations rename constraint coach_locations_coach_id_fkey to provider_locations_provider_id_fkey;
alter table provider_locations rename constraint coach_locations_location_id_fkey to provider_locations_location_id_fkey;
alter table provider_locations rename constraint coach_locations_pkey to provider_locations_pkey;
alter table provider_services rename constraint coach_services_coach_id_fkey to provider_services_provider_id_fkey;
alter table provider_services rename constraint coach_services_pkey to provider_services_pkey;
alter table provider_services rename constraint coach_services_service_id_fkey to provider_services_service_id_fkey;
alter table provider_weekly_hours rename constraint coach_weekly_hours_coach_id_fkey to provider_weekly_hours_provider_id_fkey;
alter table provider_weekly_hours rename constraint coach_weekly_hours_day_of_week_check to provider_weekly_hours_day_of_week_check;
alter table provider_weekly_hours rename constraint coach_weekly_hours_pkey to provider_weekly_hours_pkey;
alter table providers rename constraint coaches_organization_id_fkey to providers_organization_id_fkey;
alter table providers rename constraint coaches_pkey to providers_pkey;
alter table providers rename constraint coaches_slug_format to providers_slug_format;
alter table providers rename constraint coaches_slug_key to providers_slug_key;
alter table events rename constraint events_coach_id_fkey to events_provider_id_fkey;
alter table pages rename constraint pages_coach_id_fkey to pages_provider_id_fkey;
alter table pages rename constraint pages_coach_id_key to pages_provider_id_key;
alter table pages rename constraint pages_coach_page_has_organization to pages_provider_page_has_organization;
alter table payment_attempts rename constraint payment_attempts_coach_id_fkey to payment_attempts_provider_id_fkey;
alter table profiles rename constraint profiles_coach_id_fkey to profiles_provider_id_fkey;
alter table rider_seat_requests rename constraint rider_seat_requests_decided_by_coach_id_fkey to rider_seat_requests_decided_by_provider_id_fkey;
alter index idx_bookings_coach_date rename to idx_bookings_provider_date;
alter index idx_events_coach rename to idx_events_provider;
alter index profiles_coach_id_key rename to profiles_provider_id_key;
alter trigger trg_set_coach_slug on providers rename to trg_set_provider_slug;
alter trigger coaches_start_in_their_organization_timezone on providers rename to providers_start_in_their_organization_timezone;
alter trigger pages_coach_page_organization on pages rename to pages_provider_page_organization;
alter trigger coaches_get_a_page on providers rename to providers_get_a_page;
alter trigger trg_enforce_coach_day_lock on bookings rename to trg_enforce_provider_day_lock;
alter trigger trg_coach_services_scheduled_only on provider_services rename to trg_provider_services_scheduled_only;
alter policy "public read coach_services" on provider_services rename to "public read provider_services";
alter policy "public read coach_locations" on provider_locations rename to "public read provider_locations";

-- ─────────────────────────────────────────────
-- FUNCTIONS
-- A function keeps its grants when only its name or body changes. One whose
-- parameters or result columns are renamed has to be dropped and created
-- again, so its grants are given again after it.
-- ─────────────────────────────────────────────
drop function approve_booking(p_booking_id uuid, p_coach_id uuid);
drop function check_payment_allowed(p_service_id uuid, p_buyer_name text, p_buyer_email text, p_coach_id uuid);
drop function coach_pending_booking_approvals(p_coach_id uuid);
drop function coach_pending_seat_requests(p_coach_id uuid);
drop function create_coach_page(p_coach_id uuid);
drop function create_page(p_slug text, p_title text, p_page_template_key text, p_organization_id uuid, p_coach_id uuid, p_user uuid, p_status text);
alter function current_coach_is_org_admin() rename to current_provider_is_org_admin;
drop function decide_rider_seat_request(p_request_id uuid, p_coach_id uuid, p_approve boolean, p_reason text);
drop function delete_coach(p_coach_id uuid);
alter function enforce_coach_day_lock() rename to enforce_provider_day_lock;
drop function external_event_matches_plan(p_plan commission_plans, p_location_id uuid, p_coach_id uuid);
drop function extra_rider_price_cents(p_service_id uuid, p_coach_id uuid);
drop function get_authnet_credentials(p_coach_id uuid);
drop function get_authnet_credentials(p_coach_id uuid, p_organization_id uuid);
drop function get_day_lock(p_coach_id uuid, p_date date, p_exclude_booking_id uuid);
drop function get_locked_location(p_coach_id uuid, p_date date, p_exclude_booking_id uuid);
drop function get_stripe_credentials(p_coach_id uuid, p_organization_id uuid);
alter function give_new_coach_a_page() rename to give_new_provider_a_page;
drop function lesson_price_cents(p_service_id uuid, p_coach_id uuid);
drop function save_coach_teaching(p_coach_id uuid, p_service_ids uuid[], p_location_ids uuid[], p_hours jsonb);
alter function set_coach_page_organization() rename to set_provider_page_organization;
alter function set_coach_slug() rename to set_provider_slug;
drop function site_coach_page(p_coach_slug text);
alter function site_coaches() rename to site_providers;

CREATE OR REPLACE FUNCTION public.approve_booking(p_booking_id uuid, p_provider_id uuid)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_booking bookings%rowtype;
begin
  select * into v_booking from bookings
  where id = p_booking_id and provider_id = p_provider_id and needs_provider_approval
  for update;
  if not found then
    raise exception 'Booking not found' using errcode = 'P0002';
  end if;
  if v_booking.provider_approved_at is not null then
    raise exception 'This lesson is already approved.' using errcode = '55000';
  end if;
  if v_booking.status <> 'confirmed' then
    raise exception 'Only a booked lesson can be approved.' using errcode = '55000';
  end if;

  update bookings
  set provider_approved_at = now(), provider_approved_by = p_provider_id
  where id = p_booking_id;
  return now();
end;
$function$;

CREATE OR REPLACE FUNCTION public.booking_extra_rider_price_cents(p_booking_id uuid)
 RETURNS integer
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select extra_rider_price_cents(b.service_id, b.provider_id)
  from bookings b where b.id = p_booking_id;
$function$;

CREATE OR REPLACE FUNCTION public.booking_matches_plan(p_plan commission_plans, p_booking_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select exists (
    select 1
    from bookings b
    join services s on s.id = b.service_id
    join providers c on c.id = b.provider_id
    join order_items oi on oi.id = b.order_item_id
    join orders o on o.id = oi.order_id
    join customers cu on cu.id = o.customer_id
    left join package_purchase_items ppi on ppi.id = b.package_purchase_item_id
    left join package_purchases pp on pp.id = ppi.purchase_id
    left join (select r.booking_id, count(*)::int as riders from riders r group by r.booking_id) rb
      on rb.booking_id = b.id
    where b.id = p_booking_id
      and b.status <> 'cancelled'
      and c.organization_id = p_plan.organization_id
      and (cardinality(p_plan.location_ids) = 0 or b.location_id = any (p_plan.location_ids))
      and (cardinality(p_plan.service_ids) = 0 or b.service_id = any (p_plan.service_ids))
      and (cardinality(p_plan.lesson_category_ids) = 0 or s.category_id = any (p_plan.lesson_category_ids))
      and (cardinality(p_plan.provider_ids) = 0 or b.provider_id = any (p_plan.provider_ids))
      and (cardinality(p_plan.package_ids) = 0 or pp.package_id = any (p_plan.package_ids))
      and (cardinality(p_plan.customer_emails) = 0 or lower(cu.email) = any (p_plan.customer_emails))
      and (p_plan.min_riders is null or coalesce(rb.riders, 0) >= p_plan.min_riders)
      and (p_plan.max_riders is null or coalesce(rb.riders, 0) <= p_plan.max_riders)
  );
$function$;

CREATE OR REPLACE FUNCTION public.check_payment_allowed(p_service_id uuid, p_buyer_name text, p_buyer_email text, p_provider_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select
    exists (
      select 1
      from organization_payment_methods m
      join providers c on c.organization_id = m.organization_id
      where c.id = p_provider_id and m.payment_type = 'check' and m.enabled
    )
    and (
      exists (
        select 1
        from check_payment_services s
        join providers c on c.organization_id = s.organization_id
        where c.id = p_provider_id and s.service_id = p_service_id
      )
      or exists (
        select 1
        from check_payment_buyers b
        join providers c on c.organization_id = b.organization_id
        where c.id = p_provider_id
          and (nullif(trim(b.email), '') is null
               or lower(trim(b.email)) = lower(trim(coalesce(p_buyer_email, ''))))
          and (nullif(trim(b.name), '') is null
               or lower(trim(b.name)) = lower(trim(coalesce(p_buyer_name, ''))))
      )
    );
$function$;

CREATE OR REPLACE FUNCTION public.checkout_coupon_lines(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
declare
  v_package_id uuid := nullif(coalesce(p #>> '{item,package_id}', p ->> 'package_id'), '')::uuid;
  v_service_id uuid := nullif(coalesce(p #>> '{item,service_id}', p ->> 'service_id'), '')::uuid;
  v_package packages%rowtype;
  v_organization_id uuid;
  v_lines jsonb := '[]';
  v_session jsonb;
begin
  if v_package_id is not null then
    select * into v_package from packages where id = v_package_id and active;
    if not found then
      raise exception 'This package isn''t available.' using errcode = 'P0002';
    end if;
    return jsonb_build_object(
      'organization_id', v_package.organization_id,
      'lines', jsonb_build_array(jsonb_build_object(
        'kind', 'package', 'package_id', v_package.id, 'amount_cents', v_package.price_cents))
    );
  end if;

  for v_session in select * from jsonb_array_elements(coalesce(p -> 'sessions', '[]'::jsonb)) loop
    if v_organization_id is null then
      select organization_id into v_organization_id from providers where id = (v_session ->> 'provider_id')::uuid;
    end if;
    v_lines := v_lines || jsonb_build_object(
      'kind', 'lesson',
      'service_id', v_service_id,
      'provider_id', v_session ->> 'provider_id',
      'location_id', v_session ->> 'location_id',
      'amount_cents', coalesce(lesson_price_cents(v_service_id, (v_session ->> 'provider_id')::uuid), 0)
    );
  end loop;
  return jsonb_build_object('organization_id', v_organization_id, 'lines', v_lines);
end;
$function$;

CREATE OR REPLACE FUNCTION public.claim_first_admin(p_user uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  lock table profiles in share row exclusive mode;
  if exists (select 1 from profiles where role = 'admin') then
    return false;
  end if;
  update profiles set role = 'admin', provider_id = null where id = p_user;
  return found;
end;
$function$;

CREATE OR REPLACE FUNCTION public.provider_pending_booking_approvals(p_provider_id uuid)
 RETURNS TABLE(booking_id uuid, starts_at timestamp with time zone, service_name text, bike_type_name text, location_name text, order_number bigint, customer_name text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select b.id, b.starts_at, s.name, bt.name, l.name, o.order_number, c.name
  from bookings b
  join services s on s.id = b.service_id
  join bike_types bt on bt.id = b.bike_type_id
  left join locations l on l.id = b.location_id
  left join order_items oi on oi.id = b.order_item_id
  left join orders o on o.id = oi.order_id
  left join customers c on c.id = o.customer_id
  where b.provider_id = p_provider_id
    and b.needs_provider_approval
    and b.provider_approved_at is null
    and b.status = 'confirmed'
    and b.starts_at > now()
  order by b.starts_at;
$function$;

CREATE OR REPLACE FUNCTION public.provider_pending_seat_requests(p_provider_id uuid)
 RETURNS TABLE(id uuid, booking_id uuid, starts_at timestamp with time zone, service_name text, location_name text, rider_name text, rider_email text, requested_by_name text, price_cents integer, seated_riders integer, created_at timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select r.id, r.booking_id, b.starts_at, s.name, l.name,
         r.rider_name, r.rider_email, r.requested_by_name, r.price_cents,
         (select count(*)::int from riders ri where ri.booking_id = b.id),
         r.created_at
  from rider_seat_requests r
  join bookings b on b.id = r.booking_id
  join services s on s.id = b.service_id
  left join locations l on l.id = b.location_id
  where r.status = 'pending'
    and b.provider_id = p_provider_id
    and b.status <> 'cancelled'
    and b.starts_at > now()
  order by b.starts_at;
$function$;

CREATE OR REPLACE FUNCTION public.commission_report_candidates(p_plan_id uuid, p_organization_id uuid, p_period_start date, p_period_end date)
 RETURNS TABLE(kind text, booking_id uuid, order_id uuid, event_id uuid, occurred_on date, order_ref text, description text, rider_count integer, source_total_cents integer, booking_count integer, booking_index integer, is_package boolean, problem text)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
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

  -- ---------- sale_completed: one line per paid order ----------
  if v_plan.basis = 'sale_completed' then
    return query
    select
      'order'::text,
      null::uuid,
      o.id,
      null::uuid,
      (o.paid_at at time zone v_plan.timezone)::date,
      coalesce(o.legacy_order_number, o.order_number)::text,
      (
        select count(*)::text || ' × ' || string_agg(distinct s.name, ', ')
        from bookings b2
        join order_items oi2 on oi2.id = b2.order_item_id
        join services s on s.id = b2.service_id
        where oi2.order_id = o.id and b2.status <> 'cancelled'
      ),
      coalesce((
        select count(*)::int from riders r
        join bookings b3 on b3.id = r.booking_id
        join order_items oi3 on oi3.id = b3.order_item_id
        where oi3.order_id = o.id and b3.status <> 'cancelled'
      ), 0),
      (o.total_cents + case when o.discount_reduces_commission then 0 else o.discount_cents end),
      1,
      0,
      exists (select 1 from package_purchases pp where pp.order_id = o.id),
      null::text
    from orders o
    where o.paid_at is not null
      and (o.paid_at at time zone v_plan.timezone)::date >= p_period_start
      and (o.paid_at at time zone v_plan.timezone)::date < p_period_end
      and o.status not in ('cancelled', 'failed')
      and (o.total_cents + case when o.discount_reduces_commission then 0 else o.discount_cents end) > 0
      and (
        exists (
          select 1
          from bookings b
          join order_items oi on oi.id = b.order_item_id
          join services s on s.id = b.service_id
          join providers c on c.id = b.provider_id
          join customers cu on cu.id = o.customer_id
          left join package_purchase_items ppi on ppi.id = b.package_purchase_item_id
          left join package_purchases pp on pp.id = ppi.purchase_id
          left join (select r.booking_id, count(*)::int as riders from riders r group by r.booking_id) rb
            on rb.booking_id = b.id
          where oi.order_id = o.id
            and b.status <> 'cancelled'
            and c.organization_id = p_organization_id
            and (cardinality(v_plan.location_ids) = 0 or b.location_id = any (v_plan.location_ids))
            and (cardinality(v_plan.service_ids) = 0 or b.service_id = any (v_plan.service_ids))
            and (cardinality(v_plan.lesson_category_ids) = 0 or s.category_id = any (v_plan.lesson_category_ids))
            and (cardinality(v_plan.provider_ids) = 0 or b.provider_id = any (v_plan.provider_ids))
            and (cardinality(v_plan.package_ids) = 0 or pp.package_id = any (v_plan.package_ids))
            and (cardinality(v_plan.customer_emails) = 0 or lower(cu.email) = any (v_plan.customer_emails))
            and (v_plan.min_riders is null or coalesce(rb.riders, 0) >= v_plan.min_riders)
            and (v_plan.max_riders is null or coalesce(rb.riders, 0) <= v_plan.max_riders)
        )
        -- NEW: or the order sells extra rider slots on a booking that does.
        or exists (
          select 1
          from order_items ext
          where ext.order_id = o.id
            and ext.extends_booking_id is not null
            and booking_matches_plan(v_plan, ext.extends_booking_id)
        )
      )

    union all
    select
      'external_event'::text,
      null::uuid,
      null::uuid,
      e.id,
      e.fee_received_on,
      left(e.id::text, 8),
      e.host_name || ' — ' || e.name,
      0,
      e.fee_cents,
      1,
      0,
      false,
      null::text
    from events e
    join providers c on c.id = e.provider_id
    where e.kind = 'external'
      and e.status <> 'cancelled'
      and e.fee_received_on is not null
      and e.fee_received_on >= p_period_start
      and e.fee_received_on < p_period_end
      and e.fee_cents > 0
      and coalesce(e.organization_id, c.organization_id) = p_organization_id
      and external_event_matches_plan(v_plan, e.location_id, e.provider_id)
    order by 5, 3;

  -- ---------- service_provided: one line per lesson taught ----------
  else
    return query
    with
    package_bookings as (
      select
        b.id as booking_id,
        pp.id as purchase_id,
        pp.package_id,
        -- What was paid for the package, or its full price when the coupon
        -- used on it leaves commission alone (migration coupons).
        pp.price_cents + coalesce((
          select case when o.discount_reduces_commission then 0 else oi.discount_cents end
          from order_items oi join orders o on o.id = oi.order_id
          where oi.package_purchase_id = pp.id
          limit 1
        ), 0) as price_cents,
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
    )
    select
      'booking'::text,
      b.id,
      oi.order_id,
      null::uuid,
      (b.starts_at at time zone v_plan.timezone)::date,
      coalesce(o.legacy_order_number, o.order_number)::text,
      case
        when v_plan.line_description_source = 'service' then s.name
        when s.name ilike '%group%' then 'Group Lesson'
        else 'Private Lesson'
      end,
      coalesce(rb.riders, 0),
      case when pb.booking_id is not null then pb.price_cents else (o.total_cents + case when o.discount_reduces_commission then 0 else o.discount_cents end) end,
      case when pb.booking_id is not null then pc.credits else ob.bookings end,
      case when pb.booking_id is not null then pb.idx::int else ob.idx::int end,
      pb.booking_id is not null,
      case
        when b.status = 'pending_payment'
          then 'This lesson is still held for a checkout that was never finished.'
        when coalesce(case when pb.booking_id is not null then pc.credits else ob.bookings end, 0) < 1
          then 'No bookings could be counted on this order, so there is nothing to divide by.'
        when coalesce(case when pb.booking_id is not null then pb.price_cents else (o.total_cents + case when o.discount_reduces_commission then 0 else o.discount_cents end) end, 0) < 1
          then 'This order has no amount to divide, so the booking has no value.'
        else null
      end
    from bookings b
    join order_items oi on oi.id = b.order_item_id
    join orders o on o.id = oi.order_id
    join services s on s.id = b.service_id
    join providers c on c.id = b.provider_id
    join customers cu on cu.id = o.customer_id
    left join package_bookings pb on pb.booking_id = b.id
    left join package_credits pc on pc.purchase_id = pb.purchase_id
    left join order_bookings ob on ob.booking_id = b.id
    left join riders_per_booking rb on rb.booking_id = b.id
    where c.organization_id = p_organization_id
      and (b.starts_at at time zone v_plan.timezone)::date >= p_period_start
      and (b.starts_at at time zone v_plan.timezone)::date < p_period_end
      and b.status <> 'cancelled'
      and o.status not in ('cancelled', 'failed')
      and (cardinality(v_plan.location_ids) = 0 or b.location_id = any (v_plan.location_ids))
      and (cardinality(v_plan.service_ids) = 0 or b.service_id = any (v_plan.service_ids))
      and (cardinality(v_plan.lesson_category_ids) = 0 or s.category_id = any (v_plan.lesson_category_ids))
      and (cardinality(v_plan.provider_ids) = 0 or b.provider_id = any (v_plan.provider_ids))
      and (cardinality(v_plan.package_ids) = 0 or pb.package_id = any (v_plan.package_ids))
      and (cardinality(v_plan.customer_emails) = 0 or lower(cu.email) = any (v_plan.customer_emails))
      and (v_plan.min_riders is null or coalesce(rb.riders, 0) >= v_plan.min_riders)
      and (v_plan.max_riders is null or coalesce(rb.riders, 0) <= v_plan.max_riders)

    union all
    select
      'external_event'::text,
      null::uuid,
      null::uuid,
      e.id,
      (e.starts_at at time zone v_plan.timezone)::date,
      left(e.id::text, 8),
      e.host_name || ' — ' || e.name,
      0,
      e.fee_cents,
      1,
      0,
      false,
      null::text
    from events e
    join providers c on c.id = e.provider_id
    where e.kind = 'external'
      and e.status <> 'cancelled'
      and (e.starts_at at time zone v_plan.timezone)::date >= p_period_start
      and (e.starts_at at time zone v_plan.timezone)::date < p_period_end
      and e.fee_cents > 0
      and coalesce(e.organization_id, c.organization_id) = p_organization_id
      and external_event_matches_plan(v_plan, e.location_id, e.provider_id)
    order by 5, 2;
  end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.coupon_quote(p_code text, p_organization_id uuid, p_buyer_email text, p_lines jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
declare
  v_coupon coupons%rowtype;
  v_today date;
  v_uses record;
  v_line jsonb;
  v_n integer := jsonb_array_length(coalesce(p_lines, '[]'::jsonb));
  v_amounts integer[] := '{}';
  v_weights integer[] := '{}';
  v_eligible_total integer := 0;
  v_discount integer;
  v_shares integer[];
  v_kind text;
  v_ok boolean;
  v_category uuid;
  i integer := 0;
  v_invalid constant text := 'That coupon code isn''t valid.';
begin
  if nullif(trim(p_code), '') is null then
    raise exception 'Enter a coupon code.' using errcode = '22023';
  end if;

  -- The organization's own code first, then an every-organization one.
  select * into v_coupon
  from coupons
  where lower(code) = lower(trim(p_code))
    and (organization_id = p_organization_id or organization_id is null)
  order by organization_id nulls last
  limit 1;
  if not found or not v_coupon.active then
    raise exception '%', v_invalid using errcode = '22023';
  end if;
  if cardinality(v_coupon.customer_emails) > 0
     and not (lower(trim(coalesce(p_buyer_email, ''))) = any (v_coupon.customer_emails)) then
    raise exception '%', v_invalid using errcode = '22023';
  end if;

  v_today := (now() at time zone coalesce(
    (select timezone from organizations where id = p_organization_id),
    (select default_timezone from site_settings)
  ))::date;
  if v_coupon.starts_on is not null and v_today < v_coupon.starts_on then
    raise exception 'That coupon can be used from %.', to_char(v_coupon.starts_on, 'FMMonth FMDD, YYYY') using errcode = '22023';
  end if;
  if v_coupon.ends_on is not null and v_today > v_coupon.ends_on then
    raise exception 'That coupon expired on %.', to_char(v_coupon.ends_on, 'FMMonth FMDD, YYYY') using errcode = '22023';
  end if;

  select * into v_uses from coupon_uses(v_coupon.id, p_buyer_email);
  if v_coupon.max_uses is not null and v_uses.total >= v_coupon.max_uses then
    raise exception 'That coupon has been used up.' using errcode = '22023';
  end if;
  if v_coupon.max_uses_per_customer is not null and v_uses.by_buyer >= v_coupon.max_uses_per_customer then
    raise exception 'You''ve already used that coupon as many times as it allows.' using errcode = '22023';
  end if;

  for v_line in select * from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) loop
    i := i + 1;
    v_kind := v_line ->> 'kind';
    v_amounts[i] := greatest(coalesce((v_line ->> 'amount_cents')::integer, 0), 0);
    if v_kind = 'lesson' then
      select category_id into v_category from services where id = (v_line ->> 'service_id')::uuid;
      v_ok := v_coupon.applies_to_lessons
        and (cardinality(v_coupon.service_ids) = 0 or (v_line ->> 'service_id')::uuid = any (v_coupon.service_ids))
        and (cardinality(v_coupon.lesson_category_ids) = 0 or v_category = any (v_coupon.lesson_category_ids))
        and (cardinality(v_coupon.provider_ids) = 0 or (v_line ->> 'provider_id')::uuid = any (v_coupon.provider_ids))
        and (cardinality(v_coupon.location_ids) = 0 or (v_line ->> 'location_id')::uuid = any (v_coupon.location_ids));
    elsif v_kind = 'package' then
      v_ok := v_coupon.applies_to_packages
        and (cardinality(v_coupon.package_ids) = 0 or (v_line ->> 'package_id')::uuid = any (v_coupon.package_ids));
    elsif v_kind = 'event' then
      v_ok := v_coupon.applies_to_events
        and (cardinality(v_coupon.event_ids) = 0 or (v_line ->> 'event_id')::uuid = any (v_coupon.event_ids))
        and (cardinality(v_coupon.provider_ids) = 0 or (v_line ->> 'provider_id')::uuid = any (v_coupon.provider_ids))
        and (cardinality(v_coupon.location_ids) = 0 or (v_line ->> 'location_id')::uuid = any (v_coupon.location_ids));
    else
      v_ok := false;
    end if;
    v_weights[i] := case when coalesce(v_ok, false) then v_amounts[i] else 0 end;
    v_eligible_total := v_eligible_total + v_weights[i];
  end loop;

  if v_eligible_total = 0 then
    raise exception 'That coupon doesn''t apply to anything in your order.' using errcode = '22023';
  end if;
  if v_eligible_total < v_coupon.min_subtotal_cents then
    raise exception 'That coupon needs at least $% of eligible purchases in your order.',
      to_char(v_coupon.min_subtotal_cents / 100.0, 'FM999,999,990.00') using errcode = '22023';
  end if;

  if v_coupon.discount_type = 'percent' then
    v_discount := round(v_eligible_total::numeric * v_coupon.percent_bps / 10000);
    if v_coupon.max_discount_cents is not null then
      v_discount := least(v_discount, v_coupon.max_discount_cents);
    end if;
    v_shares := allocate_cents(v_discount, v_weights);
  elsif v_coupon.amount_per = 'order' then
    v_discount := least(v_coupon.amount_cents, v_eligible_total);
    if v_coupon.max_discount_cents is not null then
      v_discount := least(v_discount, v_coupon.max_discount_cents);
    end if;
    v_shares := allocate_cents(v_discount, v_weights);
  else
    -- So much off each line it applies to, never more than the line.
    v_shares := '{}';
    v_discount := 0;
    for i in 1..v_n loop
      v_shares[i] := case when v_weights[i] > 0 then least(v_coupon.amount_cents, v_weights[i]) else 0 end;
      v_discount := v_discount + v_shares[i];
    end loop;
    if v_coupon.max_discount_cents is not null and v_discount > v_coupon.max_discount_cents then
      v_discount := v_coupon.max_discount_cents;
      v_shares := allocate_cents(v_discount, v_shares);
    end if;
  end if;

  return jsonb_build_object(
    'coupon_id', v_coupon.id,
    'code', upper(v_coupon.code),
    'discount_cents', v_discount,
    'reduces_commission', v_coupon.reduces_commission,
    'line_discounts', to_jsonb(coalesce(v_shares, '{}')),
    'description', coupon_description(v_coupon)
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.create_provider_page(p_provider_id uuid)
 RETURNS pages
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_provider providers;
begin
  select * into v_provider from providers where id = p_provider_id;
  if v_provider.id is null or exists (select 1 from pages where provider_id = p_provider_id) then
    return null;
  end if;
  return create_page(
    free_page_slug(coalesce(v_provider.slug, 'provider'), 'provider'),
    v_provider.name, 'provider', v_provider.organization_id, v_provider.id, null, 'published'
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.create_default_site(p_user uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_home uuid;
  v_about uuid;
  v_document record;
  v_page pages;
  v_provider uuid;
begin
  if exists (select 1 from pages) then
    raise exception 'The site already has pages. Add more on the Pages screen.' using errcode = '22023';
  end if;

  v_home := (create_page('home', 'Home', 'home', null, null, p_user, 'published')).id;
  update pages set is_home = true where id = v_home;
  v_about := (create_page('about', 'About Us', 'about', null, null, p_user, 'published')).id;
  perform create_page('required-forms', 'Required Forms', 'required-forms', null, null, p_user, 'published');
  perform create_page('book-now', 'Book Now', 'book-now', null, null, p_user, 'published');

  -- A page for each of the site's documents (the policies), showing it.
  for v_document in
    select slug, name from form_templates where placement = 'page' and active order by position, name
  loop
    v_page := create_page(free_page_slug(v_document.slug, 'page'), v_document.name, 'document', null, null, p_user, 'draft');
    update page_sections ps set settings = jsonb_build_object('document', v_document.slug)
      from section_templates st
     where st.key = ps.section_template_key and st.kind = 'document' and ps.page_id = v_page.id;
    update pages set status = 'published' where id = v_page.id;
  end loop;

  for v_provider in select id from providers order by name loop
    perform create_provider_page(v_provider);
  end loop;

  -- The menus, unless they have been set up already.
  if not exists (select 1 from navigation_items where menu = 'header') then
    perform save_menu('header', jsonb_build_array(
      jsonb_build_object('label', 'Coaches', 'target', 'provider_pages'),
      jsonb_build_object('label', 'About Us', 'target', 'page', 'target_page_id', v_about),
      jsonb_build_object('label', 'Events', 'target', 'events'),
      jsonb_build_object('label', 'Forms', 'target', 'required_forms'),
      jsonb_build_object('label', 'Book Now', 'target', 'booking', 'booking_page_key', 'menu', 'style', 'button')
    ));
  end if;
  if not exists (select 1 from navigation_items where menu = 'footer') then
    perform save_menu('footer', jsonb_build_array(
      jsonb_build_object('label', 'Home', 'target', 'page', 'target_page_id', v_home),
      jsonb_build_object('label', 'Book Now', 'target', 'booking', 'booking_page_key', 'footer'),
      jsonb_build_object('label', 'About Us', 'target', 'page', 'target_page_id', v_about),
      jsonb_build_object('label', 'Forms', 'target', 'required_forms'),
      jsonb_build_object('label', 'Policies', 'target', 'document_pages')
    ));
  end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.create_lesson_checkout(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_service services%rowtype;
  v_provider text := p ->> 'payment_provider';
  v_is_check boolean := (p ->> 'payment_provider') = 'check';
  v_profile_id uuid := nullif(p ->> 'profile_id', '')::uuid;
  v_sessions jsonb := coalesce(p -> 'sessions', '[]'::jsonb);
  v_count int := jsonb_array_length(v_sessions);
  v_session jsonb;
  v_organization_id uuid;
  v_session_organization_id uuid;
  v_price int;
  v_total int := 0;
  v_customer_id uuid;
  v_order orders%rowtype;
  v_booking_ids uuid[] := '{}';
  v_booking_id uuid;
  v_billing jsonb := coalesce(p -> 'billing', '{}'::jsonb);
  v_quote jsonb;
  v_discount int := 0;
  v_free boolean := false;
  v_index int := 0;
begin
  if v_provider is null or v_provider not in ('authnet', 'stripe', 'check') then
    raise exception 'Choose a payment method.' using errcode = '22023';
  end if;
  select * into v_service from services where id = (p ->> 'service_id')::uuid and active;
  if not found then
    raise exception 'This lesson isn''t available.' using errcode = 'P0002';
  end if;
  if v_count = 0 then
    raise exception 'Schedule at least one session.' using errcode = '22023';
  end if;
  if v_count > max_sessions_per_order() then
    raise exception 'You can book at most % sessions at a time.', max_sessions_per_order() using errcode = '22023';
  end if;
  -- An invitation-only lesson needs a signed-in customer who was granted it.
  if v_service.restricted
     and not person_has_lesson_access(p -> 'buyer' ->> 'name', p -> 'buyer' ->> 'email', v_service.id) then
    raise exception 'This lesson is not available' using errcode = '42501';
  end if;

  for v_session in select * from jsonb_array_elements(v_sessions) loop
    select organization_id into v_session_organization_id from providers where id = (v_session ->> 'provider_id')::uuid;
    if v_organization_id is null then
      v_organization_id := v_session_organization_id;
    elsif v_session_organization_id is distinct from v_organization_id then
      raise exception 'Every session has to be with providers from the same organization.' using errcode = '22023';
    end if;
    v_price := lesson_price_cents(v_service.id, (v_session ->> 'provider_id')::uuid);
    if v_price is null then
      raise exception '%: this service isn''t available from this provider.', v_service.name using errcode = '22023';
    end if;
    v_total := v_total + v_price;
  end loop;

  if nullif(trim(p ->> 'coupon_code'), '') is not null then
    v_quote := coupon_quote(p ->> 'coupon_code', v_organization_id, p -> 'buyer' ->> 'email',
                            checkout_coupon_lines(p) -> 'lines');
    v_discount := (v_quote ->> 'discount_cents')::int;
    v_free := v_total - v_discount = 0;
  end if;

  v_customer_id := package_order_customer(p -> 'buyer');

  insert into orders (
    customer_id, profile_id, status, subtotal_cents, discount_cents, total_cents, payment_provider, notes, terms_accepted_at,
    paid_at, coupon_id, coupon_code, discount_reduces_commission,
    billing_first_name, billing_last_name, billing_company, billing_address_line1, billing_address_line2,
    billing_city, billing_state, billing_postal_code, billing_country, billing_phone, billing_email
  )
  values (
    v_customer_id, v_profile_id, case when v_free then 'paid' else 'pending' end,
    v_total, v_discount, v_total - v_discount, case when v_free then 'coupon' else v_provider end,
    nullif(trim(p ->> 'notes'), ''), now(),
    case when v_free then now() end,
    (v_quote ->> 'coupon_id')::uuid, v_quote ->> 'code', coalesce((v_quote ->> 'reduces_commission')::boolean, true),
    nullif(trim(v_billing ->> 'first_name'), ''), nullif(trim(v_billing ->> 'last_name'), ''),
    nullif(trim(v_billing ->> 'company'), ''), nullif(trim(v_billing ->> 'address_line1'), ''),
    nullif(trim(v_billing ->> 'address_line2'), ''), nullif(trim(v_billing ->> 'city'), ''),
    nullif(trim(v_billing ->> 'state'), ''), nullif(trim(v_billing ->> 'postal_code'), ''),
    nullif(trim(v_billing ->> 'country'), ''), nullif(trim(v_billing ->> 'phone'), ''),
    nullif(trim(v_billing ->> 'email'), '')
  )
  returning * into v_order;

  for v_session in select * from jsonb_array_elements(v_sessions) loop
    v_booking_id := lesson_session_insert(
      v_order.id,
      v_service.id,
      lesson_price_cents(v_service.id, (v_session ->> 'provider_id')::uuid),
      v_session,
      case when v_is_check or v_free then 'confirmed' else 'pending_payment' end
    );
    v_booking_ids := v_booking_ids || v_booking_id;
    if v_quote is not null then
      update order_items set discount_cents = (v_quote -> 'line_discounts' ->> v_index)::int
      where id = (select order_item_id from bookings where id = v_booking_id);
    end if;
    v_index := v_index + 1;
  end loop;

  return jsonb_build_object(
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'organization_id', v_organization_id,
    'subtotal_cents', v_total,
    'discount_cents', v_discount,
    'total_cents', v_total - v_discount,
    'paid', v_free,
    'booking_ids', to_jsonb(v_booking_ids)
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.create_page(p_slug text, p_title text, p_page_template_key text, p_organization_id uuid, p_provider_id uuid, p_user uuid, p_status text DEFAULT 'draft'::text)
 RETURNS pages
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_page pages;
  v_provider_name text := (select name from providers where id = p_provider_id);
  v_template record;
  v_section_id uuid;
  fill constant text := '<<provider name>>';
begin
  insert into pages (slug, title, page_template_key, organization_id, provider_id, updated_by)
  values (btrim(p_slug), btrim(p_title), p_page_template_key, p_organization_id, p_provider_id, p_user)
  returning * into v_page;

  for v_template in
    select * from page_template_sections where page_template_key = p_page_template_key order by position
  loop
    insert into page_sections (page_id, position, section_template_key, title, body, settings)
    values (
      v_page.id, v_template.position, v_template.section_template_key,
      replace(v_template.title, fill, coalesce(v_provider_name, '')),
      replace(v_template.body, fill, coalesce(v_provider_name, '')),
      v_template.settings
    )
    returning id into v_section_id;
    perform insert_navigation_items(v_template.items, null, v_section_id, null);
  end loop;

  if p_status = 'published' then
    update pages set status = 'published' where id = v_page.id returning * into v_page;
  end if;
  return v_page;
end;
$function$;

CREATE OR REPLACE FUNCTION public.current_provider_is_org_admin()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists (
    select 1
    from profiles p
    join providers c on c.id = p.provider_id
    where p.id = auth.uid() and p.role = 'provider' and c.is_org_admin and c.active
  );
$function$;

CREATE OR REPLACE FUNCTION public.decide_rider_seat_request(p_request_id uuid, p_provider_id uuid, p_approve boolean, p_reason text DEFAULT NULL::text)
 RETURNS rider_seat_requests
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_request rider_seat_requests;
  v_booking bookings%rowtype;
begin
  select * into v_request from rider_seat_requests where id = p_request_id for update;
  if not found then
    raise exception 'Request not found' using errcode = 'P0002';
  end if;
  if v_request.status <> 'pending' then
    raise exception 'That request has already been answered' using errcode = '55000';
  end if;

  select * into v_booking from bookings where id = v_request.booking_id;
  if v_booking.provider_id <> p_provider_id then
    -- Same message a missing request gets: a coach poking at ids learns
    -- nothing about other coaches' lessons.
    raise exception 'Request not found' using errcode = 'P0002';
  end if;
  if v_booking.status = 'cancelled' then
    raise exception 'That lesson was cancelled' using errcode = 'P0001';
  end if;
  if v_booking.starts_at <= now() then
    raise exception 'That lesson has already started' using errcode = 'P0001';
  end if;

  update rider_seat_requests
     set status = case when p_approve then 'approved' else 'declined' end,
         decided_at = now(),
         decided_by_provider_id = p_provider_id,
         decline_reason = case when p_approve then null else nullif(trim(p_reason), '') end
   where id = p_request_id
   returning * into v_request;

  return v_request;
end;
$function$;

CREATE OR REPLACE FUNCTION public.delete_provider(p_provider_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_name text;
  v_bookings int;
begin
  select name into v_name from providers where id = p_provider_id;
  if v_name is null then
    raise exception 'Provider not found' using errcode = 'P0002';
  end if;

  select count(*) into v_bookings from bookings where provider_id = p_provider_id;

  if v_bookings = 0 then
    update profiles
       set role = case when role = 'provider' then 'customer' else role end,
           provider_id = null
     where provider_id = p_provider_id;
    delete from providers where id = p_provider_id;
    return jsonb_build_object('outcome', 'deleted', 'name', v_name, 'bookings', 0);
  end if;

  update providers set active = false, is_org_admin = false where id = p_provider_id;
  return jsonb_build_object('outcome', 'retired', 'name', v_name, 'bookings', v_bookings);
end;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_provider_day_lock()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_day date;
  v_other record;
begin
  if new.status not in ('confirmed', 'pending_payment') then
    return new;
  end if;

  select (new.starts_at at time zone c.timezone)::date into v_day
  from providers c where c.id = new.provider_id;

  -- Two checkouts for the same coach and day take turns, so neither misses
  -- the other's booking.
  perform pg_advisory_xact_lock(hashtextextended('provider_day:' || new.provider_id || ':' || v_day, 0));

  select b.location_id, b.bike_type_id into v_other
  from bookings b
  join providers c on c.id = b.provider_id
  where b.provider_id = new.provider_id
    and b.id <> new.id
    and b.status in ('confirmed', 'pending_payment')
    and (b.starts_at at time zone c.timezone)::date = v_day
    and (b.location_id <> new.location_id or b.bike_type_id <> new.bike_type_id)
  limit 1;

  if found then
    raise exception 'This provider is already booked that day %.',
      case when v_other.location_id <> new.location_id then 'at another location' else 'on another bike type' end
      using errcode = '23P01';
  end if;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_org_admin_present()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_organization_id uuid;
begin
  foreach v_organization_id in array array_remove(array[
    case when tg_op <> 'INSERT' then old.organization_id end,
    case when tg_op <> 'DELETE' then new.organization_id end
  ], null) loop
    if exists (select 1 from providers where organization_id = v_organization_id and active)
       and not exists (select 1 from providers where organization_id = v_organization_id and active and is_org_admin)
    then
      raise exception '% needs at least one active org admin. Make another provider an org admin first.',
        (select name from organizations where id = v_organization_id)
        using errcode = '23514';
    end if;
  end loop;
  return null;
end;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_package_booking()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_service_id uuid;
  v_organization_id uuid;
begin
  if new.package_purchase_item_id is null then
    return new;
  end if;
  select i.service_id, p.organization_id into v_service_id, v_organization_id
  from package_purchase_items i join package_purchases p on p.id = i.purchase_id
  where i.id = new.package_purchase_item_id;
  if v_service_id is distinct from new.service_id then
    raise exception 'A package session must be the lesson its credit is for.';
  end if;
  if not exists (select 1 from providers where id = new.provider_id and organization_id = v_organization_id) then
    raise exception 'A package session must be with a provider from the package''s organization.';
  end if;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.event_coupon_quote(p_event_id uuid, p_code text, p_buyer_email text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
declare
  v_event events%rowtype;
  v_quote jsonb;
begin
  select * into v_event from events where id = p_event_id;
  if not found then
    raise exception 'Event not found.' using errcode = 'P0002';
  end if;
  v_quote := coupon_quote(p_code, v_event.organization_id, p_buyer_email, jsonb_build_array(jsonb_build_object(
    'kind', 'event', 'event_id', v_event.id, 'provider_id', v_event.provider_id, 'location_id', v_event.location_id,
    'amount_cents', coalesce(v_event.price_cents, 0))));
  return v_quote || jsonb_build_object(
    'subtotal_cents', coalesce(v_event.price_cents, 0),
    'total_cents', coalesce(v_event.price_cents, 0) - (v_quote ->> 'discount_cents')::integer
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.external_event_matches_plan(p_plan commission_plans, p_location_id uuid, p_provider_id uuid)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  select (cardinality(p_plan.location_ids) = 0 or p_location_id = any (p_plan.location_ids))
     and (cardinality(p_plan.provider_ids) = 0 or p_provider_id = any (p_plan.provider_ids))
     and cardinality(p_plan.service_ids) = 0
     and cardinality(p_plan.lesson_category_ids) = 0
     and cardinality(p_plan.package_ids) = 0
     and cardinality(p_plan.customer_emails) = 0
     and p_plan.min_riders is null
     and p_plan.max_riders is null;
$function$;

CREATE OR REPLACE FUNCTION public.extra_rider_price_cents(p_service_id uuid, p_provider_id uuid)
 RETURNS integer
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select round(
    coalesce(lesson_price_cents(p_service_id, p_provider_id), s.price_cents)::numeric
    / greatest(s.max_riders, 1)
  )::int
  from services s where s.id = p_service_id;
$function$;

CREATE OR REPLACE FUNCTION public.get_authnet_credentials(p_provider_id uuid)
 RETURNS TABLE(api_login_id text, transaction_key text, environment text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select
    o.authnet_api_login_id,
    ds.decrypted_secret,
    o.authnet_environment
  from providers c
  join organizations o on o.id = c.organization_id
  left join vault.decrypted_secrets ds on ds.id = o.authnet_transaction_key_vault_id
  where c.id = p_provider_id;
$function$;

CREATE OR REPLACE FUNCTION public.get_authnet_credentials(p_provider_id uuid DEFAULT NULL::uuid, p_organization_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(api_login_id text, transaction_key text, environment text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select
    payment_method_value(m.id, 'api_login_id', m.environment),
    payment_method_value(m.id, 'transaction_key', m.environment),
    coalesce(m.environment, 'sandbox')
  from organization_payment_methods m
  where m.enabled
    and m.payment_type = 'authnet'
    and m.organization_id = coalesce(
      p_organization_id,
      (select c.organization_id from providers c where c.id = p_provider_id)
    );
$function$;

CREATE OR REPLACE FUNCTION public.get_day_lock(p_provider_id uuid, p_date date, p_exclude_booking_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(location_id uuid, bike_type_id uuid)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select b.location_id, b.bike_type_id
  from bookings b
  join providers c on c.id = b.provider_id
  where b.provider_id = p_provider_id
    and b.status in ('confirmed', 'pending_payment')
    and (b.starts_at at time zone c.timezone)::date = p_date
    and (p_exclude_booking_id is null or b.id <> p_exclude_booking_id)
  order by b.starts_at
  limit 1;
$function$;

CREATE OR REPLACE FUNCTION public.get_locked_location(p_provider_id uuid, p_date date, p_exclude_booking_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE sql
 STABLE
AS $function$
  select b.location_id
  from bookings b
  join providers c on c.id = b.provider_id
  where b.provider_id = p_provider_id
    and b.status in ('confirmed', 'pending_payment')
    and (b.starts_at at time zone coalesce(c.timezone, 'America/Los_Angeles'))::date = p_date
    and (p_exclude_booking_id is null or b.id <> p_exclude_booking_id)
  order by b.starts_at
  limit 1;
$function$;

CREATE OR REPLACE FUNCTION public.get_stripe_credentials(p_provider_id uuid DEFAULT NULL::uuid, p_organization_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(secret_key text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select payment_method_value(m.id, 'secret_key', m.environment)
  from organization_payment_methods m
  where m.enabled
    and m.payment_type = 'stripe'
    and m.organization_id = coalesce(
      p_organization_id,
      (select c.organization_id from providers c where c.id = p_provider_id)
    );
$function$;

CREATE OR REPLACE FUNCTION public.give_new_provider_a_page()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if exists (select 1 from pages) and exists (select 1 from page_templates where key = 'provider') then
    perform create_provider_page(new.id);
  end if;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.is_org_admin_for(p_organization_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists (select 1 from profiles where id = auth.uid() and role = 'admin')
      or exists (
        select 1
        from profiles p
        join providers c on c.id = p.provider_id
        where p.id = auth.uid() and p.role = 'provider'
          and c.organization_id = p_organization_id and c.is_org_admin and c.active
      );
$function$;

CREATE OR REPLACE FUNCTION public.lesson_price_cents(p_service_id uuid, p_provider_id uuid)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select os.price_cents
  from providers c
  join organization_services os on os.organization_id = c.organization_id and os.service_id = p_service_id and os.active
  join provider_services cs on cs.provider_id = c.id and cs.service_id = p_service_id
  join services s on s.id = p_service_id and s.active
  where c.id = p_provider_id;
$function$;

CREATE OR REPLACE FUNCTION public.lesson_session_insert(p_order_id uuid, p_service_id uuid, p_price_cents integer, p_session jsonb, p_status text)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_order_item_id uuid;
  v_booking_id uuid;
  v_service_name text;
  v_max_riders int;
  v_bike_type_id uuid;
  v_rider_count int := jsonb_array_length(coalesce(p_session -> 'riders', '[]'::jsonb));
  v_extra int;
  v_buyer_name text;
  v_buyer_email text;
  v_starts_at timestamptz := (p_session ->> 'starts_at')::timestamptz;
  v_ends_at timestamptz := (p_session ->> 'ends_at')::timestamptz;
  v_rider jsonb;
  v_index int := 0;
begin
  select name, max_riders into v_service_name, v_max_riders from services where id = p_service_id;
  -- Who is asking: the person whose order this is. Already in hand, so the
  -- caller does not have to pass the buyer down a second time.
  select c.name, c.email into v_buyer_name, v_buyer_email
  from orders o join customers c on c.id = o.customer_id
  where o.id = p_order_id;
  if v_starts_at is null or v_ends_at is null or v_ends_at <= v_starts_at then
    raise exception '%: the session needs a start before its end.', v_service_name using errcode = '22023';
  end if;
  if v_rider_count = 0 then
    raise exception '%: at least one rider is required.', v_service_name using errcode = '22023';
  end if;
  v_bike_type_id := session_bike_type(p_service_id, p_session, v_service_name);

  v_extra := greatest(v_rider_count - v_max_riders, 0);
  if v_extra > max_extra_riders() then
    raise exception '%: this lesson takes % riders, and at most % more can be asked for.',
      v_service_name, v_max_riders, max_extra_riders() using errcode = '22023';
  end if;

  insert into order_items (order_id, service_id, quantity, unit_price_cents)
  values (p_order_id, p_service_id, 1, p_price_cents)
  returning id into v_order_item_id;

  insert into bookings (order_item_id, provider_id, location_id, service_id, bike_type_id, starts_at, ends_at, status)
  values (
    v_order_item_id,
    (p_session ->> 'provider_id')::uuid,
    (p_session ->> 'location_id')::uuid,
    p_service_id,
    v_bike_type_id,
    v_starts_at,
    v_ends_at,
    p_status
  )
  returning id into v_booking_id;

  for v_rider in select * from jsonb_array_elements(p_session -> 'riders') loop
    if v_index < v_max_riders then
      insert into riders (booking_id, name, email, phone, is_minor, parent_name, parent_email)
      values (
        v_booking_id,
        trim(v_rider ->> 'name'),
        trim(v_rider ->> 'email'),
        nullif(trim(v_rider ->> 'phone'), ''),
        coalesce((v_rider ->> 'is_minor')::boolean, false),
        nullif(trim(v_rider ->> 'parent_name'), ''),
        nullif(trim(v_rider ->> 'parent_email'), '')
      );
    else
      -- Beyond the lesson's size: asked for, not sold. Nothing is charged
      -- for these on this order.
      perform request_rider_seat(
        v_booking_id,
        jsonb_build_object(
          'name', coalesce(nullif(trim(v_buyer_name), ''), trim(v_rider ->> 'name')),
          'email', coalesce(nullif(trim(v_buyer_email), ''), trim(v_rider ->> 'email'))
        ),
        v_rider
      );
    end if;
    v_index := v_index + 1;
  end loop;

  return v_booking_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.order_organization(p_order_id uuid)
 RETURNS uuid
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select coalesce(
    (select pp.organization_id
       from order_items oi
       join package_purchases pp on pp.id = oi.package_purchase_id
      where oi.order_id = p_order_id
      limit 1),
    (select pp.organization_id from package_purchases pp where pp.order_id = p_order_id limit 1),
    (select c.organization_id
       from order_items oi
       join bookings b on b.order_item_id = oi.id
       join providers c on c.id = b.provider_id
      where oi.order_id = p_order_id
      order by b.starts_at, b.id
      limit 1),
    (select c.organization_id
       from order_items oi
       join bookings b on b.id = oi.extends_booking_id
       join providers c on c.id = b.provider_id
      where oi.order_id = p_order_id
      limit 1),
    (select e.organization_id
       from event_registrations er
       join events e on e.id = er.event_id
      where er.order_id = p_order_id
      limit 1),
    (select o.imported_organization_id from orders o where o.id = p_order_id)
  );
$function$;

CREATE OR REPLACE FUNCTION public.order_timezone(p_order_id uuid)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select coalesce(
    (select c.timezone
       from order_items oi
       join bookings b on b.order_item_id = oi.id
       join providers c on c.id = b.provider_id
      where oi.order_id = p_order_id
      order by b.starts_at, b.id
      limit 1),
    (select o.timezone
       from event_registrations er
       join events e on e.id = er.event_id
       join organizations o on o.id = e.organization_id
      where er.order_id = p_order_id
      limit 1),
    (select o.timezone
       from package_purchases pp
       join organizations o on o.id = pp.organization_id
      where pp.order_id = p_order_id
      limit 1),
    (select org.timezone
       from orders ord
       join organizations org on org.id = ord.imported_organization_id
      where ord.id = p_order_id),
    (select default_timezone from site_settings)
  );
$function$;

CREATE OR REPLACE FUNCTION public.package_session_insert(p_order_id uuid, p_item_id uuid, p_service_id uuid, p_session jsonb, p_status text)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_order_item_id uuid;
  v_booking_id uuid;
  v_service_name text;
  v_bike_type_id uuid;
  v_starts_at timestamptz := (p_session ->> 'starts_at')::timestamptz;
  v_ends_at timestamptz := (p_session ->> 'ends_at')::timestamptz;
begin
  select name into v_service_name from services where id = p_service_id;
  if v_starts_at is null or v_ends_at is null or v_ends_at <= v_starts_at then
    raise exception '%: the session needs a start before its end.', v_service_name using errcode = '22023';
  end if;
  if lesson_price_cents(p_service_id, (p_session ->> 'provider_id')::uuid) is null then
    raise exception '%: this service isn''t available from this provider.', v_service_name using errcode = '22023';
  end if;
  if jsonb_array_length(coalesce(p_session -> 'riders', '[]'::jsonb)) = 0 then
    raise exception '%: at least one rider is required.', v_service_name using errcode = '22023';
  end if;
  v_bike_type_id := session_bike_type(p_service_id, p_session, v_service_name);

  insert into order_items (order_id, service_id, quantity, unit_price_cents)
  values (p_order_id, p_service_id, 1, 0)
  returning id into v_order_item_id;

  insert into bookings (order_item_id, provider_id, location_id, service_id, bike_type_id, starts_at, ends_at, status, package_purchase_item_id)
  values (
    v_order_item_id,
    (p_session ->> 'provider_id')::uuid,
    (p_session ->> 'location_id')::uuid,
    p_service_id,
    v_bike_type_id,
    v_starts_at,
    v_ends_at,
    p_status,
    p_item_id
  )
  returning id into v_booking_id;

  insert into riders (booking_id, name, email, phone, is_minor, parent_name, parent_email)
  select v_booking_id, trim(r.name), trim(r.email), nullif(trim(r.phone), ''), coalesce(r.is_minor, false),
         nullif(trim(r.parent_name), ''), nullif(trim(r.parent_email), '')
  from jsonb_to_recordset(p_session -> 'riders')
    as r(name text, email text, phone text, is_minor boolean, parent_name text, parent_email text);

  return v_booking_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.page_json(p_page_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select jsonb_build_object(
    'id', p.id,
    'slug', p.slug,
    'title', p.title,
    'description', p.description,
    'is_home', p.is_home,
    'framed', p.framed,
    'organization_id', p.organization_id,
    'provider_id', p.provider_id,
    'sections', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', ps.id,
        'kind', st.kind,
        'layout', st.layout,
        'title', ps.title,
        'body', ps.body,
        'media_path', ps.media_path,
        'media_alt', ps.media_alt,
        'settings', ps.settings,
        'items', case when st.kind = 'navigation' then navigation_items_json(null, ps.id, null) end
      ) order by ps.position)
        from page_sections ps
        join section_templates st on st.key = ps.section_template_key
       where ps.page_id = p.id
    ), '[]'::jsonb)
  )
    from pages p
   where p.id = p_page_id and p.status = 'published';
$function$;

CREATE OR REPLACE FUNCTION public.person_history(p_email text, p_name text, p_organization_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with keys as (
    select * from person_identity_keys(p_name, p_email)
  ),
  identity as (
    select p.* from persons p where p.id = resolve_person_key(p_name, p_email)
  ),
  -- The identity the record is shown under. Anything recorded under another
  -- is labelled with the name it was recorded as.
  own as (
    select coalesce((select norm_email from identity), norm_email(p_email)) ne,
           coalesce((select norm_name from identity), norm_person_name(p_name)) nn
  )
  select jsonb_build_object(
    'display_name', coalesce((select display_name from identity), btrim(p_name)),
    'email', coalesce((select email from identity), btrim(p_email)),
    'person_id', (select id from identity),
    'has_account', (select profile_id is not null from identity),
    'claimed_at', (select claimed_at from identity),

    -- Every order they were the buyer or a rider on, imported ones included
    -- (source 'legacy'). An imported order's riders are on the order itself.
    'orders', coalesce((
      select jsonb_agg(x order by x->>'created_at' desc)
      from (
        select distinct jsonb_build_object(
          'source', case when o.imported_from is not null then 'legacy' else 'current' end,
          'id', o.id,
          'order_number', o.order_number,
          'created_at', o.created_at,
          'status', o.status,
          'total_cents', o.total_cents,
          'role', case when (norm_email(c.email), norm_person_name(c.name)) in (select ne, nn from keys)
                       then 'buyer' else 'rider' end,
          'as', case
                  when (norm_email(c.email), norm_person_name(c.name)) in (select ne, nn from keys) then
                    case when (norm_email(c.email), norm_person_name(c.name)) not in (select ne, nn from own)
                         then jsonb_build_object('name', btrim(c.name), 'email', btrim(c.email)) end
                  when (norm_email(r.email), norm_person_name(r.name)) not in (select ne, nn from own)
                    then jsonb_build_object('name', btrim(r.name), 'email', btrim(r.email))
                end
        ) x
        from orders o
        join customers c on c.id = o.customer_id
        left join order_items oi on oi.order_id = o.id
        left join bookings b on b.order_item_id = oi.id
        left join riders r on r.booking_id = b.id or r.order_id = o.id
        where (norm_email(c.email), norm_person_name(c.name)) in (select ne, nn from keys)
           or (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
      ) s
    ), '[]'::jsonb),

    -- The lessons they actually rode in.
    'bookings', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', b.id,
        'starts_at', b.starts_at,
        'status', b.status,
        'service_name', s.name,
        'provider_name', co.name,
        'timezone', co.timezone,
        'location_name', lo.name,
        'order_number', o.order_number,
        'is_primary', r.is_primary,
        'as', case when (norm_email(r.email), norm_person_name(r.name)) not in (select ne, nn from own)
                   then jsonb_build_object('name', btrim(r.name), 'email', btrim(r.email)) end
      ) order by b.starts_at desc)
      from riders r
      join bookings b on b.id = r.booking_id
      join services s on s.id = b.service_id
      join providers co on co.id = b.provider_id
      left join locations lo on lo.id = b.location_id
      join order_items oi on oi.id = b.order_item_id
      join orders o on o.id = oi.order_id
      where (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
        and b.status <> 'cancelled'
    ), '[]'::jsonb),

    -- Rides on the previous website: the order's date, and what was bought.
    -- Only paid orders: nobody rode a cancelled or failed one.
    'legacy_rides', coalesce((
      select jsonb_agg(jsonb_build_object(
        'order_number', o.order_number,
        'ordered_at', o.created_at,
        'status', o.status,
        'role', case when r.is_primary then 'buyer' else 'rider' end,
        'as', case when (norm_email(r.email), norm_person_name(r.name)) not in (select ne, nn from own)
                   then jsonb_build_object('name', btrim(r.name), 'email', btrim(r.email)) end,
        'purchased', (
          select string_agg(coalesce(oi.description, s.name), ', ' order by oi.id)
            from order_items oi
            left join services s on s.id = oi.service_id
           where oi.order_id = o.id
        ),
        'covered_lessons', (
          select max(oi.quantity) from order_items oi where oi.order_id = o.id
        )
      ) order by o.created_at desc)
      from riders r
      join orders o on o.id = r.order_id
      where (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
        and o.status = 'paid'
    ), '[]'::jsonb),

    -- Every form they have signed, under any of their identities.
    'forms', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', fs.id,
        'slug', ft.slug,
        'name', ft.name,
        'signed_at', fs.signed_at,
        'calendar_year', fs.calendar_year,
        'response', ft.response,
        'media_consent_approved', fs.media_consent_approved,
        'is_minor', fs.parent_name is not null,
        'parent_name', fs.parent_name,
        'legacy_source', fs.legacy_source,
        'organization', org.name,
        'has_document', fs.pdf_storage_path is not null,
        'as', case when (norm_email(fs.rider_email), norm_person_name(fs.rider_name)) not in (select ne, nn from own)
                   then jsonb_build_object('name', btrim(fs.rider_name), 'email', btrim(fs.rider_email)) end
      ) order by fs.signed_at desc)
      from form_submissions fs
      join form_types ft on ft.id = fs.form_type_id
      left join organizations org on org.id = ft.organization_id
      where (norm_email(fs.rider_email), norm_person_name(fs.rider_name)) in (select ne, nn from keys)
        and (p_organization_id is null or ft.organization_id = p_organization_id)
    ), '[]'::jsonb),

    -- Whether their forms are good FOR AN ORGANIZATION: each form it
    -- requires, by that form's own validity. has_valid_form already follows
    -- a merge. A form signed per order has no answer outside an order, so it
    -- isn't listed.
    'current_forms', coalesce((
      select jsonb_agg(jsonb_build_object(
        'organization_id', po.id,
        'organization', po.name,
        'forms', coalesce((
          select jsonb_agg(jsonb_build_object(
            'slug', ft.slug,
            'name', ft.name,
            'validity', ft.validity,
            'valid', has_valid_form(p_name, p_email, ft.slug, po.id)
          ) order by ft.position, ft.name)
          from form_types ft
          where ft.organization_id = po.id and ft.placement = 'required' and ft.active
            and ft.validity <> 'per_order'
        ), '[]'::jsonb)
      ) order by po.name)
      from person_organizations(p_name, p_email) po
      where p_organization_id is null or po.id = p_organization_id
    ), '[]'::jsonb),

    'children', coalesce((
      select jsonb_agg(jsonb_build_object('person_id', m.id, 'display_name', m.display_name, 'email', m.email))
      from rider_guardians g join persons m on m.id = g.minor_person_id
      where g.guardian_person_id = (select id from identity)
    ), '[]'::jsonb),
    'organizations', coalesce((
      select jsonb_agg(jsonb_build_object('id', po.id, 'name', po.name) order by po.name)
      from person_organizations(p_name, p_email) po
      where p_organization_id is null or po.id = p_organization_id
    ), '[]'::jsonb),
    'guardians', coalesce((
      select jsonb_agg(jsonb_build_object('person_id', gp.id, 'display_name', gp.display_name, 'email', gp.email))
      from rider_guardians g join persons gp on gp.id = g.guardian_person_id
      where g.minor_person_id = (select id from identity)
    ), '[]'::jsonb),

    -- The identities merged into this person, and the reason given for each.
    'merged', coalesce((
      select jsonb_agg(jsonb_build_object(
        'norm_email', a.norm_email, 'norm_name', a.norm_name, 'reason', a.reason
      ) order by a.norm_name, a.norm_email)
      from person_aliases a
      where a.person_id = (select id from identity)
    ), '[]'::jsonb)
  );
$function$;

CREATE OR REPLACE FUNCTION public.person_organizations(p_name text, p_email text)
 RETURNS TABLE(id uuid, name text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with keys as (select * from person_identity_keys(p_name, p_email))
  select o.id, o.name
    from organizations o
   where
       -- Named on an imported order, as a rider or as its buyer.
       exists (
         select 1 from riders r
         join orders ord on ord.id = r.order_id
         where (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
           and ord.imported_organization_id = o.id
       )
       or exists (
         select 1 from orders ord
         join customers cu on cu.id = ord.customer_id
         where (norm_email(cu.email), norm_person_name(cu.name)) in (select ne, nn from keys)
           and ord.imported_organization_id = o.id
       )
       -- Rode with one of its coaches.
       or exists (
         select 1 from riders r
         join bookings b on b.id = r.booking_id
         join providers c on c.id = b.provider_id
         where (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
           and c.organization_id = o.id
       )
       -- Bought from one of its coaches, whoever ended up riding.
       or exists (
         select 1 from orders ord
         join customers cu on cu.id = ord.customer_id
         join order_items oi on oi.order_id = ord.id
         join bookings b on b.order_item_id = oi.id
         join providers c on c.id = b.provider_id
         where (norm_email(cu.email), norm_person_name(cu.name)) in (select ne, nn from keys)
           and c.organization_id = o.id
       )
       -- Registered for one of its events.
       or exists (
         select 1 from event_registrations er
         join events e on e.id = er.event_id
         where (norm_email(er.email), norm_person_name(er.name)) in (select ne, nn from keys)
           and e.organization_id = o.id
       )
       -- Signed one of its documents — as the rider, or as the parent who
       -- signed for one.
       or exists (
         select 1 from form_submissions fs
         join form_types ft on ft.id = fs.form_type_id
         where ft.organization_id = o.id
           and ((norm_email(fs.rider_email), norm_person_name(fs.rider_name)) in (select ne, nn from keys)
                or (norm_email(fs.parent_email), norm_person_name(fs.parent_name)) in (select ne, nn from keys))
       )
   order by o.name;
$function$;

CREATE OR REPLACE FUNCTION public.promote_first_org_admin()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
begin
  if new.active
     and new.organization_id is not null
     and (tg_op = 'INSERT' or old.organization_id is distinct from new.organization_id or not old.active)
     and not exists (
       select 1 from providers
       where organization_id = new.organization_id and active and is_org_admin and id <> new.id
     )
  then
    new.is_org_admin := true;
  end if;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.reserved_page_slugs()
 RETURNS text[]
 LANGUAGE sql
 IMMUTABLE
AS $function$
  select array[
    'account', 'admin', 'api', 'assets', 'auth', 'booking', 'calendar', 'cart',
    'check-payments', 'checkout', 'checkout-message', 'provider', 'providers',
    'commissions', 'confirmation', 'coupons', 'customers', 'dashboard', 'events',
    'forgot-password', 'forms-qr-codes', 'forms-status', 'google-connect', 'lesson-pricing',
    'login', 'manage-riders', 'orders', 'organization-profile', 'packages', 'pages', 'payments',
    'required-forms-popup', 'required-forms-text',
    'scheduling', 'setup', 'sign-up', 'sign-up-success', 'update-password'
  ];
$function$;

CREATE OR REPLACE FUNCTION public.save_provider_teaching(p_provider_id uuid, p_service_ids uuid[], p_location_ids uuid[], p_hours jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_organization_id uuid;
  v_row jsonb;
begin
  select organization_id into v_organization_id from providers where id = p_provider_id;
  if not found then
    raise exception 'Provider not found' using errcode = 'P0002';
  end if;

  if exists (
    select 1 from unnest(coalesce(p_service_ids, '{}')) as s(service_id)
    where not exists (
      select 1 from organization_services os
      where os.service_id = s.service_id and os.organization_id = v_organization_id and os.active
    )
  ) then
    raise exception 'A provider can only provide services their organization offers' using errcode = '22023';
  end if;

  for v_row in select * from jsonb_array_elements(coalesce(p_hours, '[]'::jsonb)) loop
    if (v_row ->> 'day_of_week') is null
       or (v_row ->> 'day_of_week')::int not between 0 and 6
       or nullif(v_row ->> 'start_time', '') is null
       or nullif(v_row ->> 'end_time', '') is null
       or (v_row ->> 'start_time')::time >= (v_row ->> 'end_time')::time then
      raise exception 'Each working-hours row needs a start time before its end time' using errcode = '22023';
    end if;
  end loop;

  if exists (
    select 1
    from jsonb_array_elements(coalesce(p_hours, '[]'::jsonb)) with ordinality as a(v, i)
    join jsonb_array_elements(coalesce(p_hours, '[]'::jsonb)) with ordinality as b(v, j) on a.i < b.j
    where (a.v ->> 'day_of_week') = (b.v ->> 'day_of_week')
      and (a.v ->> 'start_time')::time < (b.v ->> 'end_time')::time
      and (b.v ->> 'start_time')::time < (a.v ->> 'end_time')::time
  ) then
    raise exception 'Working hours on the same day overlap' using errcode = '22023';
  end if;

  delete from provider_services where provider_id = p_provider_id;
  insert into provider_services (provider_id, service_id)
  select distinct p_provider_id, s from unnest(coalesce(p_service_ids, '{}')) as s;

  delete from provider_locations where provider_id = p_provider_id;
  insert into provider_locations (provider_id, location_id)
  select distinct p_provider_id, l from unnest(coalesce(p_location_ids, '{}')) as l;

  delete from provider_weekly_hours where provider_id = p_provider_id;
  insert into provider_weekly_hours (provider_id, day_of_week, start_time, end_time)
  select p_provider_id, (h ->> 'day_of_week')::smallint, (h ->> 'start_time')::time, (h ->> 'end_time')::time
  from jsonb_array_elements(coalesce(p_hours, '[]'::jsonb)) as h;
end;
$function$;

CREATE OR REPLACE FUNCTION public.section_layout_is_valid(p_kind text, p_layout text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  select case p_kind
    when 'content'        then p_layout in ('hero', 'media_left', 'media_right', 'media_top', 'text',
                                            'video_hero', 'banner', 'photo_headline', 'feature', 'centered', 'video_embed')
    when 'navigation'     then p_layout in ('buttons', 'cards', 'logos')
    when 'required_forms' then p_layout = 'form'
    when 'provider_cards'    then p_layout = 'grid'
    when 'document'       then p_layout = 'page'
    when 'booking'        then p_layout = 'call_to_action'
    else false
  end;
$function$;

CREATE OR REPLACE FUNCTION public.set_booking_needs_approval()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
begin
  new.needs_provider_approval := exists (
    select 1 from bike_type_locations
    where bike_type_id = new.bike_type_id
      and location_id = new.location_id
      and access = 'restricted'
  );
  new.provider_approved_at := null;
  new.provider_approved_by := null;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.set_provider_page_organization()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
begin
  if new.provider_id is not null then
    new.organization_id := (select organization_id from providers where id = new.provider_id);
  end if;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.set_provider_slug()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_base text;
  v_slug text;
  v_n int := 1;
begin
  if new.slug is not null then
    return new;
  end if;
  v_base := coalesce(nullif(trim(both '-' from regexp_replace(lower(new.name), '[^a-z0-9]+', '-', 'g')), ''), 'provider');
  v_slug := v_base;
  while exists (select 1 from providers where slug = v_slug and id <> new.id) loop
    v_n := v_n + 1;
    v_slug := v_base || '-' || v_n;
  end loop;
  new.slug := v_slug;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.site_provider_page(p_provider_slug text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select page_json(p.id)
    from pages p
    join providers c on c.id = p.provider_id
   where c.slug = p_provider_slug and p.status = 'published';
$function$;

CREATE OR REPLACE FUNCTION public.site_providers()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'name', c.name,
    'slug', c.slug,
    'organization_id', c.organization_id,
    'has_page', p.id is not null,
    'tagline', p.description,
    'photo_path', coalesce(p.summary_media_path,
      (select ps.media_path from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1)),
    'photo_alt', case when p.summary_media_path is not null then c.name else
      (select ps.media_alt from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1) end,
    'intro', coalesce(p.summary_text,
      (select ps.body from page_sections ps join section_templates st on st.key = ps.section_template_key
        where ps.page_id = p.id and st.kind = 'content' and ps.body is not null order by ps.position limit 1))
  ) order by c.name), '[]'::jsonb)
    from providers_public c
    left join pages p on p.provider_id = c.id and p.status = 'published'
   where c.active;
$function$;

revoke all on function approve_booking(p_booking_id uuid, p_provider_id uuid) from public;
grant execute on function approve_booking(p_booking_id uuid, p_provider_id uuid) to service_role;
revoke all on function check_payment_allowed(p_service_id uuid, p_buyer_name text, p_buyer_email text, p_provider_id uuid) from public;
grant execute on function check_payment_allowed(p_service_id uuid, p_buyer_name text, p_buyer_email text, p_provider_id uuid) to public;
grant execute on function check_payment_allowed(p_service_id uuid, p_buyer_name text, p_buyer_email text, p_provider_id uuid) to anon;
grant execute on function check_payment_allowed(p_service_id uuid, p_buyer_name text, p_buyer_email text, p_provider_id uuid) to authenticated;
grant execute on function check_payment_allowed(p_service_id uuid, p_buyer_name text, p_buyer_email text, p_provider_id uuid) to service_role;
revoke all on function provider_pending_booking_approvals(p_provider_id uuid) from public;
grant execute on function provider_pending_booking_approvals(p_provider_id uuid) to service_role;
revoke all on function provider_pending_seat_requests(p_provider_id uuid) from public;
grant execute on function provider_pending_seat_requests(p_provider_id uuid) to service_role;
revoke all on function create_provider_page(p_provider_id uuid) from public;
grant execute on function create_provider_page(p_provider_id uuid) to service_role;
revoke all on function create_page(p_slug text, p_title text, p_page_template_key text, p_organization_id uuid, p_provider_id uuid, p_user uuid, p_status text) from public;
grant execute on function create_page(p_slug text, p_title text, p_page_template_key text, p_organization_id uuid, p_provider_id uuid, p_user uuid, p_status text) to service_role;
revoke all on function decide_rider_seat_request(p_request_id uuid, p_provider_id uuid, p_approve boolean, p_reason text) from public;
grant execute on function decide_rider_seat_request(p_request_id uuid, p_provider_id uuid, p_approve boolean, p_reason text) to service_role;
revoke all on function delete_provider(p_provider_id uuid) from public;
grant execute on function delete_provider(p_provider_id uuid) to service_role;
revoke all on function external_event_matches_plan(p_plan commission_plans, p_location_id uuid, p_provider_id uuid) from public;
grant execute on function external_event_matches_plan(p_plan commission_plans, p_location_id uuid, p_provider_id uuid) to service_role;
revoke all on function extra_rider_price_cents(p_service_id uuid, p_provider_id uuid) from public;
grant execute on function extra_rider_price_cents(p_service_id uuid, p_provider_id uuid) to anon;
grant execute on function extra_rider_price_cents(p_service_id uuid, p_provider_id uuid) to authenticated;
grant execute on function extra_rider_price_cents(p_service_id uuid, p_provider_id uuid) to service_role;
revoke all on function get_authnet_credentials(p_provider_id uuid) from public;
grant execute on function get_authnet_credentials(p_provider_id uuid) to service_role;
revoke all on function get_authnet_credentials(p_provider_id uuid, p_organization_id uuid) from public;
grant execute on function get_authnet_credentials(p_provider_id uuid, p_organization_id uuid) to service_role;
revoke all on function get_day_lock(p_provider_id uuid, p_date date, p_exclude_booking_id uuid) from public;
grant execute on function get_day_lock(p_provider_id uuid, p_date date, p_exclude_booking_id uuid) to service_role;
revoke all on function get_locked_location(p_provider_id uuid, p_date date, p_exclude_booking_id uuid) from public;
grant execute on function get_locked_location(p_provider_id uuid, p_date date, p_exclude_booking_id uuid) to public;
grant execute on function get_locked_location(p_provider_id uuid, p_date date, p_exclude_booking_id uuid) to anon;
grant execute on function get_locked_location(p_provider_id uuid, p_date date, p_exclude_booking_id uuid) to authenticated;
grant execute on function get_locked_location(p_provider_id uuid, p_date date, p_exclude_booking_id uuid) to service_role;
revoke all on function get_stripe_credentials(p_provider_id uuid, p_organization_id uuid) from public;
grant execute on function get_stripe_credentials(p_provider_id uuid, p_organization_id uuid) to service_role;
revoke all on function lesson_price_cents(p_service_id uuid, p_provider_id uuid) from public;
grant execute on function lesson_price_cents(p_service_id uuid, p_provider_id uuid) to public;
grant execute on function lesson_price_cents(p_service_id uuid, p_provider_id uuid) to anon;
grant execute on function lesson_price_cents(p_service_id uuid, p_provider_id uuid) to authenticated;
grant execute on function lesson_price_cents(p_service_id uuid, p_provider_id uuid) to service_role;
revoke all on function save_provider_teaching(p_provider_id uuid, p_service_ids uuid[], p_location_ids uuid[], p_hours jsonb) from public;
grant execute on function save_provider_teaching(p_provider_id uuid, p_service_ids uuid[], p_location_ids uuid[], p_hours jsonb) to service_role;
revoke all on function site_provider_page(p_provider_slug text) from public;
grant execute on function site_provider_page(p_provider_slug text) to anon;
grant execute on function site_provider_page(p_provider_slug text) to authenticated;
grant execute on function site_provider_page(p_provider_slug text) to service_role;

-- ─────────────────────────────────────────────
-- STORED VALUES
-- ─────────────────────────────────────────────
update profiles set role = 'provider' where role = 'coach';
update audit_log set actor_role = 'provider' where actor_role = 'coach';
update navigation_items set target = 'provider_pages' where target = 'coach_pages';
-- Templates' keys cascade to the pages and sections made from them.
update page_templates set key = 'provider', name = 'Provider page' where key = 'coach';
update section_templates set key = 'provider-cards', kind = 'provider_cards', name = 'Provider cards' where key = 'coach-cards';
update page_template_sections set title = replace(title, '<<coach name>>', '<<provider name>>'), body = replace(body, '<<coach name>>', '<<provider name>>') where title like '%<<coach name>>%' or body like '%<<coach name>>%';
update audit_log set details = jsonb_set(details, '{area}', '"providers"') where details ->> 'area' = 'coaches';

-- Run the deferred checks the updates above queued (navigation_items_keep_navigation
-- and others): a table with pending trigger events can't be altered.
set constraints all immediate;

alter table audit_log add constraint audit_log_actor_role_check CHECK ((actor_role = ANY (ARRAY['admin'::text, 'provider'::text, 'customer'::text])));
alter table navigation_items add constraint navigation_items_target_check CHECK ((target = ANY (ARRAY['page'::text, 'route'::text, 'url'::text, 'booking'::text, 'group'::text, 'provider_pages'::text, 'required_forms'::text, 'document_pages'::text, 'events'::text])));
alter table profiles add constraint profiles_provider_role_requires_provider_id CHECK ((((role = 'provider'::text) AND (provider_id IS NOT NULL)) OR ((role = 'customer'::text) AND (provider_id IS NULL)) OR (role = 'admin'::text)));
alter table profiles add constraint profiles_role_check CHECK ((role = ANY (ARRAY['customer'::text, 'admin'::text, 'provider'::text])));

reset check_function_bodies;
