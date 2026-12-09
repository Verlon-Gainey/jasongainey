-- A parent who signed for their child did something.
--
-- The directory draws people from the parent on a minor's form, and
-- person_organizations counts that signature as a dealing with the
-- organization — but its `forms` column only ever matched the RIDER on a form.
-- A parent whose only contact with the business was signing their child's
-- waiver was therefore listed, attached to the right organization, and
-- described as "no activity recorded". On the first real legacy load that was
-- 21 people, every one of them a guardian of a rider.
--
-- Counted separately rather than folded into `forms`: "signed 2 forms" and
-- "signed 2 forms for a child" are different facts, and the second is what
-- tells an admin why a person with no rides is on the list at all.

drop function if exists people_directory(text, uuid);

create or replace function people_directory(
  p_search text default null, p_organization_id uuid default null
)
returns table (
  norm_email text, norm_name text, display_name text, email text, person_id uuid,
  has_account boolean, is_legacy boolean, app_orders int, legacy_orders int,
  lessons int, forms int, forms_for_minors int, same_name_others int, organizations text[],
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
    -- Signed as the parent on a minor's form.
    (select count(*)::int from form_submissions fs
      where fs.parent_name is not null and fs.parent_email is not null
        and norm_email(fs.parent_email) = l.ne and norm_person_name(fs.parent_name) = l.nn),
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
