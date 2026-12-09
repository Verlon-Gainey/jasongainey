-- Count a legacy ride as a ride.
--
-- "Lessons ridden" only counted riders on bookings made here, so somebody
-- whose whole history is on the previous website appeared to have ridden
-- nothing. The old site kept no booking records — no date, no coach, no
-- location — but it did record WHO rode on each order, and that is the
-- thing being counted. A ride with no date is still a ride.
--
-- Two corrections, both about not claiming more than the data supports:
--
--   * A cancelled booking is not a ride. It was counted before, here and in
--     the legacy half, so both now exclude one.
--   * A legacy order counts as one ride, never more. Several of them are
--     packages of six or ten lessons, and how many of those sessions the
--     rider actually attended is exactly what the old site did not record.
--     Counting ten would be inventing attendance.

drop function if exists people_directory(text);

create or replace function people_directory(p_search text default null)
returns table (
  norm_email text,
  norm_name text,
  display_name text,
  email text,
  person_id uuid,
  has_account boolean,
  is_legacy boolean,
  app_orders int,
  legacy_orders int,
  -- Times they rode, from both systems. The only count that moves for
  -- someone who has never bought anything.
  lessons int,
  forms int,
  last_seen timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with everyone as (
    select norm_email(c.email) ne, norm_person_name(c.name) nn, c.name dn, c.email em, c.created_at at
      from customers c
    union all
    select norm_email(r.email), norm_person_name(r.name), r.name, r.email, r.created_at
      from riders r
    union all
    select p.norm_email, p.norm_name, p.display_name, p.email, p.created_at
      from persons p
    union all
    select norm_email(fs.rider_email), norm_person_name(fs.rider_name), fs.rider_name, fs.rider_email, fs.signed_at
      from form_submissions fs
    union all
    select norm_email(fs.parent_email), norm_person_name(fs.parent_name), fs.parent_name, fs.parent_email, fs.signed_at
      from form_submissions fs
     where fs.parent_name is not null and fs.parent_email is not null
  ),
  named as (
    select * from everyone where ne <> '' and nn <> ''
  ),
  latest as (
    select distinct on (ne, nn) ne, nn, dn, em, at
      from named order by ne, nn, at desc nulls last
  )
  select
    l.ne,
    l.nn,
    coalesce(p.display_name, l.dn),
    coalesce(p.email, l.em),
    p.id,
    p.profile_id is not null,
    p.id is not null,
    (select count(*)::int from orders o
       join customers c on c.id = o.customer_id
      where norm_email(c.email) = l.ne and norm_person_name(c.name) = l.nn)
    + (select count(distinct oi.order_id)::int
         from riders r
         join bookings b on b.id = r.booking_id
         join order_items oi on oi.id = b.order_item_id
        where norm_email(r.email) = l.ne and norm_person_name(r.name) = l.nn),
    (select count(distinct lr.legacy_order_id)::int from legacy_order_riders lr
      where norm_email(lr.email) = l.ne and norm_person_name(lr.name) = l.nn),
    -- Rides here, plus rides on the old site. A cancelled lesson is not a
    -- ride in either system.
    (select count(*)::int
       from riders r join bookings b on b.id = r.booking_id
      where norm_email(r.email) = l.ne and norm_person_name(r.name) = l.nn
        and b.status <> 'cancelled')
    + (select count(*)::int
         from legacy_order_riders lr join legacy_orders lo on lo.id = lr.legacy_order_id
        where norm_email(lr.email) = l.ne and norm_person_name(lr.name) = l.nn
          and lo.status in ('completed', 'processing')),
    (select count(*)::int from form_submissions fs
      where norm_email(fs.rider_email) = l.ne and norm_person_name(fs.rider_name) = l.nn),
    l.at
  from latest l
  left join persons p on p.norm_email = l.ne and p.norm_name = l.nn
  where p_search is null
     or btrim(p_search) = ''
     or l.ne like '%' || lower(btrim(p_search)) || '%'
     or l.nn like '%' || lower(btrim(p_search)) || '%'
  order by l.at desc nulls last;
$$;

comment on function people_directory(text) is
  'Everyone the business knows, from customers, riders, the legacy import and '
  'signed forms, keyed on (normalized email, normalized name). "lessons" '
  'counts rides in both systems; a legacy order counts once, because the old '
  'site did not record which sessions of a package were attended.';

revoke execute on function people_directory(text) from public, anon, authenticated;
grant execute on function people_directory(text) to service_role;

-- ─────────────────────────────────────────────
-- One person, with their rides from both systems
-- ─────────────────────────────────────────────
create or replace function person_history(p_email text, p_name text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with me as (
    select norm_email(p_email) ne, norm_person_name(p_name) nn
  ),
  identity as (
    select p.* from persons p, me where p.norm_email = me.ne and p.norm_name = me.nn
  )
  select jsonb_build_object(
    'display_name', coalesce((select display_name from identity), btrim(p_name)),
    'email', coalesce((select email from identity), btrim(p_email)),
    'person_id', (select id from identity),
    'has_account', (select profile_id is not null from identity),
    'claimed_at', (select claimed_at from identity),

    -- Orders placed in this system, as buyer or as a rider on one.
    'orders', coalesce((
      select jsonb_agg(x order by x->>'created_at' desc)
      from (
        select distinct jsonb_build_object(
          'source', 'current',
          'id', o.id,
          'order_number', o.order_number,
          'created_at', o.created_at,
          'status', o.status,
          'total_cents', o.total_cents,
          'role', case when norm_email(c.email) = (select ne from me)
                        and norm_person_name(c.name) = (select nn from me)
                       then 'buyer' else 'rider' end
        ) x
        from orders o
        join customers c on c.id = o.customer_id
        left join order_items oi on oi.order_id = o.id
        left join bookings b on b.order_item_id = oi.id
        left join riders r on r.booking_id = b.id
        where (norm_email(c.email) = (select ne from me) and norm_person_name(c.name) = (select nn from me))
           or (norm_email(r.email) = (select ne from me) and norm_person_name(r.name) = (select nn from me))
      ) s
    ), '[]'::jsonb),

    -- Orders imported from the previous website.
    'legacy_orders', coalesce((
      select jsonb_agg(jsonb_build_object(
        'source', 'legacy',
        'id', lo.id,
        'order_number', lo.order_number,
        'created_at', lo.created_at,
        'status', lo.status,
        'total_cents', lo.total_cents,
        'role', case when lr.position = 1 then 'buyer' else 'rider' end
      ) order by lo.created_at desc)
      from legacy_order_riders lr
      join legacy_orders lo on lo.id = lr.legacy_order_id
      where norm_email(lr.email) = (select ne from me) and norm_person_name(lr.name) = (select nn from me)
    ), '[]'::jsonb),

    -- The lessons they actually rode in. Distinct from the orders above,
    -- because somebody who has never bought anything still has a riding
    -- history — and that is the history a coach is usually asking about.
    'bookings', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', b.id,
        'starts_at', b.starts_at,
        'status', b.status,
        'service_name', s.name,
        'coach_name', co.name,
        'timezone', co.timezone,
        'location_name', lo.name,
        'order_number', o.order_number,
        'is_primary', r.is_primary
      ) order by b.starts_at desc)
      from riders r
      join bookings b on b.id = r.booking_id
      join services s on s.id = b.service_id
      join coaches co on co.id = b.coach_id
      left join locations lo on lo.id = b.location_id
      join order_items oi on oi.id = b.order_item_id
      join orders o on o.id = oi.order_id
      where norm_email(r.email) = (select ne from me) and norm_person_name(r.name) = (select nn from me)
        and b.status <> 'cancelled'
    ), '[]'::jsonb),

    -- Rides on the previous website. The old site recorded who rode on each
    -- order and nothing else — no date, no coach, no location — so these
    -- carry the order's date as the nearest thing to when it happened, and
    -- what was bought instead of a lesson name. Cancelled and failed orders
    -- are left out: nobody rode those.
    'legacy_rides', coalesce((
      select jsonb_agg(jsonb_build_object(
        'order_number', lo.order_number,
        'ordered_at', lo.created_at,
        'status', lo.status,
        'role', case when lr.position = 1 then 'buyer' else 'rider' end,
        'purchased', (
          select string_agg(li.name, ', ')
            from legacy_order_items li
           where li.legacy_order_id = lo.id and li.item_type = 'line_item'
        ),
        -- A package sold several lessons on one order; how many were
        -- actually attended is what the old site did not record.
        'covered_lessons', (
          select max(coalesce(li.package_lessons, 1))
            from legacy_order_items li
           where li.legacy_order_id = lo.id and li.item_type = 'line_item'
        )
      ) order by lo.created_at desc)
      from legacy_order_riders lr
      join legacy_orders lo on lo.id = lr.legacy_order_id
      where norm_email(lr.email) = (select ne from me)
        and norm_person_name(lr.name) = (select nn from me)
        and lo.status in ('completed', 'processing')
    ), '[]'::jsonb),

    -- Every form they have signed, newest first. Whether one is still valid
    -- is a question about today, so it is asked of has_valid_form rather than
    -- worked out here.
    'forms', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', fs.id,
        'slug', ft.slug,
        'name', ft.name,
        'signed_at', fs.signed_at,
        'calendar_year', fs.calendar_year,
        'media_consent_approved', fs.media_consent_approved,
        'is_minor', fs.parent_name is not null,
        'parent_name', fs.parent_name,
        'legacy_source', fs.legacy_source,
        'has_document', fs.pdf_storage_path is not null
      ) order by fs.signed_at desc)
      from form_submissions fs
      join form_types ft on ft.id = fs.form_type_id
      where norm_email(fs.rider_email) = (select ne from me)
        and norm_person_name(fs.rider_name) = (select nn from me)
    ), '[]'::jsonb),

    'current_forms', jsonb_build_object(
      'waiver', has_valid_form(p_name, p_email, 'waiver'),
      'consent', has_valid_form(p_name, p_email, 'consent')
    ),

    -- Minors this person signs for, and the adult who signs for them. Only
    -- ever from a minor's own form: a shared email address says nothing about
    -- who is whose parent.
    'children', coalesce((
      select jsonb_agg(jsonb_build_object('person_id', m.id, 'display_name', m.display_name, 'email', m.email))
      from rider_guardians g join persons m on m.id = g.minor_person_id
      where g.guardian_person_id = (select id from identity)
    ), '[]'::jsonb),
    'guardians', coalesce((
      select jsonb_agg(jsonb_build_object('person_id', gp.id, 'display_name', gp.display_name, 'email', gp.email))
      from rider_guardians g join persons gp on gp.id = g.guardian_person_id
      where g.minor_person_id = (select id from identity)
    ), '[]'::jsonb)
  );
$$;

comment on function person_history(text, text) is
  'One person''s orders (both systems), signed forms, current form validity '
  'and guardian links, found by the same (email, name) identity the rest of '
  'the system uses.';

revoke execute on function person_history(text, text) from public, anon, authenticated;
grant execute on function person_history(text, text) to service_role;
