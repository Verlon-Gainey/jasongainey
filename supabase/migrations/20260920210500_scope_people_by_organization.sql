-- Who an organization knows, and who it does not.
--
-- The Customers page listed every person in the installation. With one
-- organization that was the same list either way; with two it would show an
-- org admin the other organization's riders, which is somebody else's
-- customer list.
--
-- "Known to an organization" is not a column anybody maintains — it is what
-- the records already say. Five things put a person in front of an
-- organization: they rode for one of its coaches, they bought a lesson from
-- one, they were named on one of its imported orders, they registered for one
-- of its events, or they signed one of its forms.
--
-- That last one was the whole difficulty. Scoping the directory the first
-- time hid 106 of 225 people on real data, because their only dealing with
-- the business was signing a waiver and form_submissions could not say whose
-- waiver it was. That is fixed in the migration before this one rather than
-- here: a form type belongs to an organization now, so signing a document is
-- a dealing with the organization that wrote it, and all 106 come back
-- attached to the organization they were always attached to.

-- Every imported order was placed with an organization; 20260920200000 filled
-- them in. Saying so here stops the next import leaving one blank, which would
-- quietly drop its riders out of the directory.
alter table legacy_orders alter column organization_id set not null;

-- The one definition of who an organization knows, so the directory, a
-- person's history and anything added later cannot drift into three different
-- answers.
create or replace function person_organizations(p_name text, p_email text)
returns table (id uuid, name text)
language sql
stable
security definer
set search_path = public
as $$
  with me as (select norm_email(p_email) ne, norm_person_name(p_name) nn)
  select o.id, o.name
    from organizations o, me
   where me.ne <> '' and me.nn <> ''
     and (
       -- Named on an imported order.
       exists (
         select 1 from legacy_order_riders lr
         join legacy_orders lo on lo.id = lr.legacy_order_id
         where norm_email(lr.email) = me.ne and norm_person_name(lr.name) = me.nn
           and lo.organization_id = o.id
       )
       -- Rode with one of its coaches.
       or exists (
         select 1 from riders r
         join bookings b on b.id = r.booking_id
         join coaches c on c.id = b.coach_id
         where norm_email(r.email) = me.ne and norm_person_name(r.name) = me.nn
           and c.organization_id = o.id
       )
       -- Bought from one of its coaches, whoever ended up riding.
       or exists (
         select 1 from orders ord
         join customers cu on cu.id = ord.customer_id
         join order_items oi on oi.order_id = ord.id
         join bookings b on b.order_item_id = oi.id
         join coaches c on c.id = b.coach_id
         where norm_email(cu.email) = me.ne and norm_person_name(cu.name) = me.nn
           and c.organization_id = o.id
       )
       -- Registered for one of its events.
       or exists (
         select 1 from event_registrations er
         join events e on e.id = er.event_id
         where norm_email(er.email) = me.ne and norm_person_name(er.name) = me.nn
           and e.organization_id = o.id
       )
       -- Signed one of its documents — as the rider, or as the parent who
       -- signed for one.
       or exists (
         select 1 from form_submissions fs
         join form_types ft on ft.id = fs.form_type_id
         where ft.organization_id = o.id
           and ((norm_email(fs.rider_email) = me.ne and norm_person_name(fs.rider_name) = me.nn)
                or (norm_email(fs.parent_email) = me.ne and norm_person_name(fs.parent_name) = me.nn))
       )
     )
   order by o.name;
$$;

revoke execute on function person_organizations(text, text) from public, anon, authenticated;
grant execute on function person_organizations(text, text) to service_role;

-- ─────────────────────────────────────────────
-- The directory
-- ─────────────────────────────────────────────
-- Adds the organizations each person is known to, and an optional filter on
-- them: passed null (a site admin) it is the whole installation, passed an
-- organization it is that organization's people and nobody else's.
--
-- Event registrations join the sources it draws people from as well. They
-- were missing, so anybody whose only dealing was registering for an event
-- did not appear at all.
drop function if exists people_directory(text);

create or replace function people_directory(
  p_search text default null, p_organization_id uuid default null
)
returns table (
  norm_email text, norm_name text, display_name text, email text, person_id uuid,
  has_account boolean, is_legacy boolean, app_orders int, legacy_orders int,
  lessons int, forms int, same_name_others int, organizations text[],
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
    select norm_email(r.email), norm_person_name(r.name), r.name, r.email, r.created_at from riders r
    union all
    select p.norm_email, p.norm_name, p.display_name, p.email, p.created_at from persons p
    union all
    select norm_email(fs.rider_email), norm_person_name(fs.rider_name), fs.rider_name,
           fs.rider_email, fs.signed_at
      from form_submissions fs
    union all
    select norm_email(fs.parent_email), norm_person_name(fs.parent_name), fs.parent_name,
           fs.parent_email, fs.signed_at
      from form_submissions fs
     where fs.parent_name is not null and fs.parent_email is not null
    union all
    select norm_email(lr.email), norm_person_name(lr.name), lr.name, lr.email, lo.created_at
      from legacy_order_riders lr join legacy_orders lo on lo.id = lr.legacy_order_id
    union all
    select norm_email(er.email), norm_person_name(er.name), er.name, er.email, er.created_at
      from event_registrations er
  ),
  named as (select * from everyone where ne <> '' and nn <> ''),
  latest as (
    select distinct on (ne, nn) ne, nn, dn, em, at
      from named order by ne, nn, at desc nulls last
  )
  select
    l.ne, l.nn, coalesce(p.display_name, l.dn), coalesce(p.email, l.em), p.id,
    p.profile_id is not null, p.id is not null,
    (select count(*)::int from orders o join customers c on c.id = o.customer_id
      where norm_email(c.email) = l.ne and norm_person_name(c.name) = l.nn)
    + (select count(distinct oi.order_id)::int from riders r
         join bookings b on b.id = r.booking_id
         join order_items oi on oi.id = b.order_item_id
        where norm_email(r.email) = l.ne and norm_person_name(r.name) = l.nn),
    (select count(distinct lr.legacy_order_id)::int from legacy_order_riders lr
      where norm_email(lr.email) = l.ne and norm_person_name(lr.name) = l.nn),
    (select count(*)::int from riders r join bookings b on b.id = r.booking_id
      where norm_email(r.email) = l.ne and norm_person_name(r.name) = l.nn
        and b.status <> 'cancelled')
    + (select count(*)::int from legacy_order_riders lr
         join legacy_orders lo on lo.id = lr.legacy_order_id
        where norm_email(lr.email) = l.ne and norm_person_name(lr.name) = l.nn
          and lo.status in ('completed', 'processing')),
    (select count(*)::int from form_submissions fs
      where norm_email(fs.rider_email) = l.ne and norm_person_name(fs.rider_name) = l.nn),
    (select count(*)::int from (select distinct ne, nn from named) o
      where o.nn = l.nn and o.ne <> l.ne),
    (select coalesce(array_agg(po.name), '{}') from person_organizations(l.nn, l.ne) po),
    l.at
  from latest l
  left join persons p on p.norm_email = l.ne and p.norm_name = l.nn
  where (p_search is null or btrim(p_search) = ''
         or l.ne like '%' || lower(btrim(p_search)) || '%'
         or l.nn like '%' || lower(btrim(p_search)) || '%')
    and (p_organization_id is null
         or exists (select 1 from person_organizations(l.nn, l.ne) po where po.id = p_organization_id))
  order by l.at desc nulls last;
$$;

revoke execute on function people_directory(text, uuid) from public, anon, authenticated;
grant execute on function people_directory(text, uuid) to service_role;

-- ─────────────────────────────────────────────
-- One person's history
-- ─────────────────────────────────────────────
-- Recreated because has_valid_form now needs to be told whose forms it
-- means. Rather than pick one organization and call the answer "their form
-- status", current_forms reports one row per organization the person is
-- known to: a rider who trains with two organizations genuinely has two
-- answers, and last year they would have been told the wrong one.
--
-- Passed an organization, it reports only that one, which is what an org
-- admin should see. Passed null, a site admin sees every organization the
-- person deals with.
drop function if exists person_history(text, text);

create or replace function person_history(
  p_email text, p_name text, p_organization_id uuid default null
)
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
        'organization', org.name,
        'has_document', fs.pdf_storage_path is not null
      ) order by fs.signed_at desc)
      from form_submissions fs
      join form_types ft on ft.id = fs.form_type_id
      left join organizations org on org.id = ft.organization_id
      where norm_email(fs.rider_email) = (select ne from me)
        and norm_person_name(fs.rider_name) = (select nn from me)
        and (p_organization_id is null or ft.organization_id = p_organization_id)
    ), '[]'::jsonb),

    -- Whether their forms are good FOR AN ORGANIZATION. A signature under
    -- another organization's waiver releases that organization and says
    -- nothing here.
    'current_forms', coalesce((
      select jsonb_agg(jsonb_build_object(
        'organization_id', po.id,
        'organization', po.name,
        'waiver', has_valid_form(p_name, p_email, 'waiver', po.id),
        'consent', has_valid_form(p_name, p_email, 'consent', po.id)
      ) order by po.name)
      from person_organizations(p_name, p_email) po
      where p_organization_id is null or po.id = p_organization_id
    ), '[]'::jsonb),

    -- Minors this person signs for, and the adult who signs for them. Only
    -- ever from a minor's own form: a shared email address says nothing about
    -- who is whose parent.
    'children', coalesce((
      select jsonb_agg(jsonb_build_object('person_id', m.id, 'display_name', m.display_name, 'email', m.email))
      from rider_guardians g join persons m on m.id = g.minor_person_id
      where g.guardian_person_id = (select id from identity)
    ), '[]'::jsonb),
    -- The organizations this viewer may see this person through. Empty means
    -- the viewer's organization has never dealt with them, which is how the
    -- caller tells "not yours" from "not found" — and answers both the same.
    'organizations', coalesce((
      select jsonb_agg(jsonb_build_object('id', po.id, 'name', po.name) order by po.name)
      from person_organizations(p_name, p_email) po
      where p_organization_id is null or po.id = p_organization_id
    ), '[]'::jsonb),
    'guardians', coalesce((
      select jsonb_agg(jsonb_build_object('person_id', gp.id, 'display_name', gp.display_name, 'email', gp.email))
      from rider_guardians g join persons gp on gp.id = g.guardian_person_id
      where g.minor_person_id = (select id from identity)
    ), '[]'::jsonb)
  );
$$;

revoke execute on function person_history(text, text, uuid) from public, anon, authenticated;
grant execute on function person_history(text, text, uuid) to service_role;

-- ─────────────────────────────────────────────
-- Everyone carrying one name
-- ─────────────────────────────────────────────
-- Scoped for the same reason as the directory: this is what an admin looks at
-- before deciding two records are one person, and an org admin should be
-- deciding that about their own people.
drop function if exists people_sharing_name(text);

create or replace function people_sharing_name(p_name text, p_organization_id uuid default null)
returns table (display_name text, email text, rides int, forms int)
language sql
stable
security definer
set search_path = public
as $$
  with named as (
    select norm_email(c.email) ne, norm_person_name(c.name) nn, c.name dn, c.email em from customers c
    union all select norm_email(r.email), norm_person_name(r.name), r.name, r.email from riders r
    union all select p.norm_email, p.norm_name, p.display_name, p.email from persons p
    union all select norm_email(f.rider_email), norm_person_name(f.rider_name), f.rider_name, f.rider_email
                from form_submissions f
    union all select norm_email(lr.email), norm_person_name(lr.name), lr.name, lr.email
                from legacy_order_riders lr
  ),
  distinct_people as (
    select distinct on (ne, nn) ne, nn, dn, em from named
     where nn = norm_person_name(p_name) and ne <> '' and nn <> ''
     order by ne, nn
  )
  select
    d.dn,
    d.em,
    (select count(*)::int from legacy_order_riders lr
       join legacy_orders lo on lo.id = lr.legacy_order_id
      where norm_email(lr.email) = d.ne and norm_person_name(lr.name) = d.nn
        and lo.status in ('completed', 'processing'))
    + (select count(*)::int from riders r join bookings b on b.id = r.booking_id
        where norm_email(r.email) = d.ne and norm_person_name(r.name) = d.nn and b.status <> 'cancelled'),
    (select count(*)::int from form_submissions fs
      where norm_email(fs.rider_email) = d.ne and norm_person_name(fs.rider_name) = d.nn)
  from distinct_people d
  where p_organization_id is null
     or exists (select 1 from person_organizations(d.nn, d.ne) po where po.id = p_organization_id)
  order by d.em;
$$;

revoke execute on function people_sharing_name(text, uuid) from public, anon, authenticated;
grant execute on function people_sharing_name(text, uuid) to service_role;

-- Whether an organization knows somebody, for the guard on merging: an org
-- admin merges their own people's records, not another organization's.
create or replace function organization_knows_person(
  p_organization_id uuid, p_name text, p_email text
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select p_organization_id is null
      or exists (select 1 from person_organizations(p_name, p_email) po where po.id = p_organization_id);
$$;

revoke execute on function organization_knows_person(uuid, text, text) from public, anon, authenticated;
grant execute on function organization_knows_person(uuid, text, text) to service_role;
