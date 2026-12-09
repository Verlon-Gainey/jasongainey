-- A merged record is one person, everywhere it is shown.
--
-- merge_person_identities (20260920211000) records that two identities are
-- one human: the loser becomes an alias of the person kept. has_valid_form
-- has followed aliases since 20260920190000, so a waiver signed under either
-- identity counts. Nothing else did. The Customers list, a person's history
-- and the organization scoping all matched one exact (email, name), so after
-- a merge:
--
--   * both records were still listed, because the loser's forms and orders
--     are still recorded under the name and email they were given;
--   * the kept record's counts and history left out everything done under
--     the other identity.
--
-- A merge could only be made between two records that shared a name, which
-- hid most of that. Merging any two records makes it the common case.
--
-- The fix is one definition of "every identity this person has been
-- recorded under" — person_identity_keys — and everything that asks about a
-- person asking with it. Source rows are still never rewritten: a signature
-- stays under the name it was signed with.

-- ─────────────────────────────────────────────
-- Every identity a person is recorded under
-- ─────────────────────────────────────────────
-- The identity asked about, plus — when it belongs to a person — that
-- person's own identity and every alias merged into them. Identities nobody
-- has linked come back as themselves alone, so an unmerged person is asked
-- about exactly as before.
create or replace function person_identity_keys(p_name text, p_email text)
returns table (ne text, nn text)
language sql
stable
security definer
set search_path = public
as $$
  with me as (
    select norm_email(p_email) ne, norm_person_name(p_name) nn,
           resolve_person_key(p_name, p_email) person_id
  )
  select me.ne, me.nn from me where me.ne <> '' and me.nn <> ''
  union
  select p.norm_email, p.norm_name from persons p, me where p.id = me.person_id
  union
  select a.norm_email, a.norm_name from person_aliases a, me where a.person_id = me.person_id;
$$;

revoke execute on function person_identity_keys(text, text) from public, anon, authenticated;
grant execute on function person_identity_keys(text, text) to service_role;

-- ─────────────────────────────────────────────
-- Who an organization knows
-- ─────────────────────────────────────────────
-- Same five dealings as 20260920210500, matched across every identity of the
-- person. A rider merged into their correct record is still known to the
-- organization their old spelling signed for.
create or replace function person_organizations(p_name text, p_email text)
returns table (id uuid, name text)
language sql
stable
security definer
set search_path = public
as $$
  with keys as (select * from person_identity_keys(p_name, p_email))
  select o.id, o.name
    from organizations o
   where
       -- Named on an imported order.
       exists (
         select 1 from legacy_order_riders lr
         join legacy_orders lo on lo.id = lr.legacy_order_id
         where (norm_email(lr.email), norm_person_name(lr.name)) in (select ne, nn from keys)
           and lo.organization_id = o.id
       )
       -- Rode with one of its coaches.
       or exists (
         select 1 from riders r
         join bookings b on b.id = r.booking_id
         join coaches c on c.id = b.coach_id
         where (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
           and c.organization_id = o.id
       )
       -- Bought from one of its coaches, whoever ended up riding.
       or exists (
         select 1 from orders ord
         join customers cu on cu.id = ord.customer_id
         join order_items oi on oi.order_id = ord.id
         join bookings b on b.order_item_id = oi.id
         join coaches c on c.id = b.coach_id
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
$$;

revoke execute on function person_organizations(text, text) from public, anon, authenticated;
grant execute on function person_organizations(text, text) to service_role;

-- ─────────────────────────────────────────────
-- The directory
-- ─────────────────────────────────────────────
-- Every identity is counted as before, then identities belonging to the same
-- person are folded into one row that carries the person's own name and
-- email — the one an admin chose as correct — with the others listed in
-- also_known_as. An identity nobody has linked is still its own row.
drop function if exists people_directory(text, uuid);

create or replace function people_directory(
  p_search text default null, p_organization_id uuid default null
)
returns table (
  norm_email text, norm_name text, display_name text, email text, person_id uuid,
  has_account boolean, is_legacy boolean, app_orders int, legacy_orders int,
  lessons int, forms int, forms_for_minors int, same_name_others int, organizations text[],
  also_known_as jsonb, last_seen timestamptz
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
  ),
  -- One row per identity, with its own activity and the person it belongs
  -- to, following a merge. Same precedence as resolve_person_key.
  identities as (
    select
      l.ne, l.nn, l.dn, l.em, l.at,
      coalesce(p.id, a.person_id) pid,
      (select count(*)::int from orders o join customers c on c.id = o.customer_id
        where norm_email(c.email) = l.ne and norm_person_name(c.name) = l.nn)
      + (select count(distinct oi.order_id)::int from riders r
           join bookings b on b.id = r.booking_id
           join order_items oi on oi.id = b.order_item_id
          where norm_email(r.email) = l.ne and norm_person_name(r.name) = l.nn) app_orders,
      (select count(distinct lr.legacy_order_id)::int from legacy_order_riders lr
        where norm_email(lr.email) = l.ne and norm_person_name(lr.name) = l.nn) legacy_orders,
      (select count(*)::int from riders r join bookings b on b.id = r.booking_id
        where norm_email(r.email) = l.ne and norm_person_name(r.name) = l.nn
          and b.status <> 'cancelled')
      + (select count(*)::int from legacy_order_riders lr
           join legacy_orders lo on lo.id = lr.legacy_order_id
          where norm_email(lr.email) = l.ne and norm_person_name(lr.name) = l.nn
            and lo.status in ('completed', 'processing')) lessons,
      (select count(*)::int from form_submissions fs
        where norm_email(fs.rider_email) = l.ne and norm_person_name(fs.rider_name) = l.nn) forms,
      -- Signed as the parent on a minor's form.
      (select count(*)::int from form_submissions fs
        where fs.parent_name is not null and fs.parent_email is not null
          and norm_email(fs.parent_email) = l.ne and norm_person_name(fs.parent_name) = l.nn) forms_for_minors,
      (select count(*)::int from form_submissions fs
        where fs.legacy_source is not null
          and ((norm_email(fs.rider_email) = l.ne and norm_person_name(fs.rider_name) = l.nn)
               or (norm_email(fs.parent_email) = l.ne and norm_person_name(fs.parent_name) = l.nn))) legacy_forms
    from latest l
    left join persons p on p.norm_email = l.ne and p.norm_name = l.nn
    left join person_aliases a on a.norm_email = l.ne and a.norm_name = l.nn
  ),
  grouped as (
    select
      coalesce(i.pid::text, i.ne || '|' || i.nn) grp,
      (array_agg(i.pid))[1] pid,
      (array_agg(i.ne order by i.at desc nulls last))[1] ne,
      (array_agg(i.nn order by i.at desc nulls last))[1] nn,
      (array_agg(i.dn order by i.at desc nulls last))[1] dn,
      (array_agg(i.em order by i.at desc nulls last))[1] em,
      sum(i.app_orders)::int app_orders,
      sum(i.legacy_orders)::int legacy_orders,
      sum(i.lessons)::int lessons,
      sum(i.forms)::int forms,
      sum(i.forms_for_minors)::int forms_for_minors,
      sum(i.legacy_forms)::int legacy_forms,
      max(i.at) at,
      jsonb_agg(jsonb_build_object('name', i.dn, 'email', i.em, 'norm_name', i.nn, 'norm_email', i.ne)
                order by i.at desc nulls last) ids
    from identities i
    group by 1
  ),
  -- The person's own name and email are the ones an admin chose as correct;
  -- every other identity of theirs is listed beside it.
  shaped as (
    select
      g.*,
      coalesce(p.norm_email, g.ne) out_ne,
      coalesce(p.norm_name, g.nn) out_nn,
      coalesce(p.display_name, g.dn) out_dn,
      coalesce(p.email, g.em) out_em,
      p.profile_id,
      p.source,
      coalesce((
        select jsonb_agg(x) from jsonb_array_elements(g.ids) x
         where not (x->>'norm_email' = coalesce(p.norm_email, g.ne)
                    and x->>'norm_name' = coalesce(p.norm_name, g.nn))
      ), '[]'::jsonb) aka
    from grouped g
    left join persons p on p.id = g.pid
  )
  select
    s.out_ne, s.out_nn, s.out_dn, s.out_em, s.pid,
    s.profile_id is not null,
    coalesce(s.source = 'legacy', false) or s.legacy_orders > 0 or s.legacy_forms > 0,
    s.app_orders, s.legacy_orders, s.lessons, s.forms, s.forms_for_minors,
    (select count(*)::int from shaped o where o.out_nn = s.out_nn and o.grp <> s.grp),
    (select coalesce(array_agg(po.name), '{}') from person_organizations(s.out_nn, s.out_ne) po),
    s.aka,
    s.at
  from shaped s
  where (p_search is null or btrim(p_search) = ''
         or s.out_ne like '%' || lower(btrim(p_search)) || '%'
         or s.out_nn like '%' || lower(btrim(p_search)) || '%'
         or exists (select 1 from jsonb_array_elements(s.aka) x
                     where x->>'norm_email' like '%' || lower(btrim(p_search)) || '%'
                        or x->>'norm_name' like '%' || lower(btrim(p_search)) || '%'))
    and (p_organization_id is null
         or exists (select 1 from person_organizations(s.out_nn, s.out_ne) po where po.id = p_organization_id))
  order by s.at desc nulls last;
$$;

revoke execute on function people_directory(text, uuid) from public, anon, authenticated;
grant execute on function people_directory(text, uuid) to service_role;

-- ─────────────────────────────────────────────
-- One person's history
-- ─────────────────────────────────────────────
-- 20260920210500's history, asked across every identity of the person, plus
-- the identities merged into them and why.
--
-- Every entry recorded under an identity other than the person's own carries
-- `as`: the name and email it was recorded with. A merge does not rewrite
-- the record — the waiver still says what the rider typed on the day — so
-- the history says so too: "signed as Bob Smith", "rider on #1234 as …".
drop function if exists person_history(text, text, uuid);

create or replace function person_history(
  p_email text, p_name text, p_organization_id uuid default null
)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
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
        left join riders r on r.booking_id = b.id
        where (norm_email(c.email), norm_person_name(c.name)) in (select ne, nn from keys)
           or (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
      ) s
    ), '[]'::jsonb),

    -- Orders imported from the previous website. Once each: a person named
    -- on one order twice — buyer and rider, or under two identities now
    -- merged — bought it once, and is its buyer if either line says so.
    'legacy_orders', coalesce((
      select jsonb_agg(jsonb_build_object(
        'source', 'legacy',
        'id', x.id,
        'order_number', x.order_number,
        'created_at', x.created_at,
        'status', x.status,
        'total_cents', x.total_cents,
        'role', case when x.position = 1 then 'buyer' else 'rider' end,
        'as', case when (norm_email(x.rider_email), norm_person_name(x.rider_name)) not in (select ne, nn from own)
                   then jsonb_build_object('name', btrim(x.rider_name), 'email', btrim(x.rider_email)) end
      ) order by x.created_at desc)
      from (
        select distinct on (lo.id) lo.*, lr.position, lr.name rider_name, lr.email rider_email
          from legacy_order_riders lr
          join legacy_orders lo on lo.id = lr.legacy_order_id
         where (norm_email(lr.email), norm_person_name(lr.name)) in (select ne, nn from keys)
         order by lo.id, lr.position
      ) x
    ), '[]'::jsonb),

    -- The lessons they actually rode in.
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
        'is_primary', r.is_primary,
        'as', case when (norm_email(r.email), norm_person_name(r.name)) not in (select ne, nn from own)
                   then jsonb_build_object('name', btrim(r.name), 'email', btrim(r.email)) end
      ) order by b.starts_at desc)
      from riders r
      join bookings b on b.id = r.booking_id
      join services s on s.id = b.service_id
      join coaches co on co.id = b.coach_id
      left join locations lo on lo.id = b.location_id
      join order_items oi on oi.id = b.order_item_id
      join orders o on o.id = oi.order_id
      where (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
        and b.status <> 'cancelled'
    ), '[]'::jsonb),

    -- Rides on the previous website: the order's date, and what was bought.
    -- Cancelled and failed orders are left out: nobody rode those.
    'legacy_rides', coalesce((
      select jsonb_agg(jsonb_build_object(
        'order_number', lo.order_number,
        'ordered_at', lo.created_at,
        'status', lo.status,
        'role', case when lr.position = 1 then 'buyer' else 'rider' end,
        'as', case when (norm_email(lr.email), norm_person_name(lr.name)) not in (select ne, nn from own)
                   then jsonb_build_object('name', btrim(lr.name), 'email', btrim(lr.email)) end,
        'purchased', (
          select string_agg(li.name, ', ')
            from legacy_order_items li
           where li.legacy_order_id = lo.id and li.item_type = 'line_item'
        ),
        'covered_lessons', (
          select max(coalesce(li.package_lessons, 1))
            from legacy_order_items li
           where li.legacy_order_id = lo.id and li.item_type = 'line_item'
        )
      ) order by lo.created_at desc)
      from legacy_order_riders lr
      join legacy_orders lo on lo.id = lr.legacy_order_id
      where (norm_email(lr.email), norm_person_name(lr.name)) in (select ne, nn from keys)
        and lo.status in ('completed', 'processing')
    ), '[]'::jsonb),

    -- Every form they have signed, under any of their identities.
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

    -- Whether their forms are good FOR AN ORGANIZATION. has_valid_form
    -- already follows a merge.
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
$$;

revoke execute on function person_history(text, text, uuid) from public, anon, authenticated;
grant execute on function person_history(text, text, uuid) to service_role;

-- ─────────────────────────────────────────────
-- Everyone carrying one name
-- ─────────────────────────────────────────────
-- Folded by person too, so two spellings already merged are shown once,
-- under the record that was kept, rather than offered for merging again.
drop function if exists people_sharing_name(text, uuid);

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
  ),
  counted as (
    select
      d.*,
      resolve_person_key(d.nn, d.ne) pid,
      (select count(*)::int from legacy_order_riders lr
         join legacy_orders lo on lo.id = lr.legacy_order_id
        where norm_email(lr.email) = d.ne and norm_person_name(lr.name) = d.nn
          and lo.status in ('completed', 'processing'))
      + (select count(*)::int from riders r join bookings b on b.id = r.booking_id
          where norm_email(r.email) = d.ne and norm_person_name(r.name) = d.nn and b.status <> 'cancelled') rides,
      (select count(*)::int from form_submissions fs
        where norm_email(fs.rider_email) = d.ne and norm_person_name(fs.rider_name) = d.nn) forms
    from distinct_people d
  ),
  grouped as (
    select coalesce(c.pid::text, c.ne || '|' || c.nn) grp,
           (array_agg(c.pid))[1] pid,
           (array_agg(c.ne))[1] ne, (array_agg(c.nn))[1] nn,
           (array_agg(c.dn))[1] dn, (array_agg(c.em))[1] em,
           sum(c.rides)::int rides, sum(c.forms)::int forms
      from counted c
     group by 1
  )
  select coalesce(p.display_name, g.dn), coalesce(p.email, g.em), g.rides, g.forms
  from grouped g
  left join persons p on p.id = g.pid
  where p_organization_id is null
     or exists (select 1 from person_organizations(coalesce(p.norm_name, g.nn), coalesce(p.norm_email, g.ne)) po
                 where po.id = p_organization_id)
  order by 2;
$$;

revoke execute on function people_sharing_name(text, uuid) from public, anon, authenticated;
grant execute on function people_sharing_name(text, uuid) to service_role;
