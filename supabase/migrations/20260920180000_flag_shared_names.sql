-- A name that appears twice is not a bug, and should not look like one.
--
-- Identity here is normalized email AND normalized name, because households
-- share one address — a parent and child on the same inbox are two people.
-- The consequence is that one NAME can legitimately appear under two
-- addresses, and 22 names in the imported data do (review category R3).
--
-- Each is one of two things, and only a person can tell which: the same
-- human who changed email address, or two humans who share a name. The
-- screen now says a name is shared and shows the others side by side, so the
-- question is answerable rather than merely confusing. A genuine duplicate is
-- resolved by a line in migration/config/rider-merges.json and a reload —
-- the pipeline never merges anybody on its own.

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
  -- How many OTHER people carry the same name at a different address. Not a
  -- fault: identity here is email and name together, because households
  -- share an address. But a name appearing twice looks like a bug unless the
  -- screen says otherwise, and 22 names in the imported data do.
  same_name_others int,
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
    (select count(*)::int from (select distinct ne, nn from named) o
      where o.nn = l.nn and o.ne <> l.ne),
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
-- Who else carries this name
-- ─────────────────────────────────────────────
-- So the answer to "why is this person here twice?" is on the page rather
-- than in somebody's head. If they are one person who changed address, the
-- fix is a line in migration/config/rider-merges.json and a reload; if they
-- are two people who share a name, nothing needs doing.
create or replace function people_sharing_name(p_name text)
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
  order by d.em;
$$;

revoke execute on function people_sharing_name(text) from public, anon, authenticated;
grant execute on function people_sharing_name(text) to service_role;
