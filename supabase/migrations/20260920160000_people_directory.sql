-- Who the business knows, in one list.
--
-- A person shows up in four places and has never been a thing you could look
-- up:
--
--   customers          whoever paid for an order
--   riders             whoever was on a lesson
--   persons            the legacy import's people (migration 20260920034154)
--   form_submissions   whoever signed a waiver, and the parent who signed for
--                      a minor
--
-- The same human is usually in several, under the same identity rule the rest
-- of the system uses: normalized email AND normalized name. Email alone is
-- not an identity here — households share one address, parent and child
-- included — which is the rule has_valid_form enforces (20260920005230) and
-- the legacy import keyed on.
--
-- These two functions are the reading side of that. Nothing writes here, and
-- there is no new storage: the directory is derived every time, so it cannot
-- drift from the tables it summarises.

-- Dropped rather than replaced: adding a column to the returned table is a
-- new signature, not a replacement.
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
  -- Lessons ridden, which is the only count that moves for someone who has
  -- never bought anything — a child on a parent's order, or a rider a friend
  -- paid for.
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
    -- Buyers of orders placed here.
    select norm_email(c.email) ne, norm_person_name(c.name) nn, c.name dn, c.email em, c.created_at at
      from customers c
    union all
    -- Riders on lessons booked here.
    select norm_email(r.email), norm_person_name(r.name), r.name, r.email, r.created_at
      from riders r
    union all
    -- People the legacy import knows, including ones who only ever signed.
    select p.norm_email, p.norm_name, p.display_name, p.email, p.created_at
      from persons p
    union all
    -- Whoever signed a form, from either system.
    select norm_email(fs.rider_email), norm_person_name(fs.rider_name), fs.rider_name, fs.rider_email, fs.signed_at
      from form_submissions fs
    union all
    -- And the parent who signed for a minor, who is a person in their own
    -- right even if they never rode.
    select norm_email(fs.parent_email), norm_person_name(fs.parent_name), fs.parent_name, fs.parent_email, fs.signed_at
      from form_submissions fs
     where fs.parent_name is not null and fs.parent_email is not null
  ),
  named as (
    select * from everyone where ne <> '' and nn <> ''
  ),
  -- The spelling from the most recent sighting wins, the same way the legacy
  -- import picks a display name.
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
    (select count(*)::int from riders r
      where norm_email(r.email) = l.ne and norm_person_name(r.name) = l.nn),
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
  'signed forms, keyed on (normalized email, normalized name). Derived on '
  'every call — there is no people table to fall out of step.';

revoke execute on function people_directory(text) from public, anon, authenticated;
grant execute on function people_directory(text) to service_role;

-- ─────────────────────────────────────────────
-- One person, everything about them
-- ─────────────────────────────────────────────
-- Returned as jsonb because the four parts have nothing in common and a row
-- shape wide enough for all of them would be mostly nulls.
--
-- Orders come from both systems and are labelled by which: an order placed
-- here can be rescheduled and re-crewed, a legacy one cannot, and the screen
-- has to be able to tell them apart.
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
