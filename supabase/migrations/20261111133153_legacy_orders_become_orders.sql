-- Legacy WooCommerce orders become real orders.
--
-- 20260920034154 kept the old site's orders in their own tables
-- (legacy_orders, legacy_order_items, legacy_order_riders) so they could never
-- reach the reports that scan public.orders. Those reports turn out to need
-- no fence: the location-usage-fee and commission queries all start from
-- bookings, and an imported order has none, so it stays out of them on its
-- own. What the separate tables cost instead was a second order shape every
-- screen, search and person query had to know about.
--
-- So an imported order is now an ordinary order with no scheduling data:
--
--   orders        its WooCommerce number IS its order_number (the identity
--                 restarts at 6000, so the two ranges never meet), and
--                 imported_from / imported_organization_id say where it came
--                 from. It syncs to QuickBooks like any other order.
--   order_items   each line points at the current service a human mapped its
--                 product to (migration/config/legacy-services.json), and
--                 keeps the product's own title in description.
--   riders        hang off the order itself, because there is no booking for
--                 them to hang off. Only an imported order may carry them.
--
-- The legacy tables were written only by the migration/ loader, which is run
-- again after this to refill orders. Their contents are not carried across.

-- ─────────────────────────────────────────────
-- ORDERS
-- ─────────────────────────────────────────────
alter table public.orders
  add column imported_from text check (imported_from in ('legacy_site')),
  -- The organization whose site the order came off. An app order's
  -- organization comes from its bookings, packages or events; an imported
  -- order has none of those, so it is stated once, here.
  add column imported_organization_id uuid references public.organizations(id),
  -- sha256 of the extracted WooCommerce record, so a rerun can tell an order
  -- that changed on the old site from one that did not.
  add column import_source_hash text,
  -- What the old site recorded that this schema has no column for: its own
  -- status, invoice number, coupon codes, tax, card type and last four.
  add column import_details jsonb,
  add constraint orders_import_complete check (
    (imported_from is null and imported_organization_id is null
     and import_source_hash is null and import_details is null)
    or (imported_from is not null and imported_organization_id is not null
        and import_source_hash is not null and import_details is not null
        -- The number customers hold is the one it is filed under, and it is
        -- below where this system's own numbering starts.
        and legacy_order_number is not null and order_number = legacy_order_number
        and order_number < 6000));

-- An imported order sets its own number (overriding system value), so the
-- identity alone no longer guarantees uniqueness.
create unique index orders_order_number_key on public.orders (order_number);
create index idx_orders_imported_organization on public.orders (imported_organization_id)
  where imported_organization_id is not null;

comment on column public.orders.imported_from is
  'Set on an order imported from another system (legacy_site: the old '
  'WooCommerce site). Null on every order this app took.';
comment on column public.orders.legacy_order_number is
  'The WooCommerce order number of an imported order (equal to order_number), '
  'or a fixed display reference set by nonprod seeds.';

-- ─────────────────────────────────────────────
-- ORDER ITEMS
-- ─────────────────────────────────────────────
alter table public.order_items add column description text;
comment on column public.order_items.description is
  'What the line was sold as, when that is not simply its service: the '
  'product title of an imported line. Null on lines this app sold.';

-- ─────────────────────────────────────────────
-- RIDERS
-- ─────────────────────────────────────────────
alter table public.riders
  alter column booking_id drop not null,
  add column order_id uuid references public.orders(id) on delete cascade,
  add constraint riders_booking_or_order check ((booking_id is null) <> (order_id is null));
create index idx_riders_order on public.riders (order_id) where order_id is not null;

comment on column public.riders.order_id is
  'Set instead of booking_id on a rider of an imported order, which has no '
  'bookings. enforce_rider_rules allows it on imported orders only.';

-- Riders without a booking are an imported order's, and nothing else's: an
-- app order's riders are always on a lesson.
create or replace function public.enforce_rider_rules()
 returns trigger
 language plpgsql
as $function$
declare
  v_allowance int;
  v_current_count int;
  v_is_primary boolean;
begin
  if tg_op = 'INSERT' then
    if new.booking_id is null then
      if not exists (select 1 from orders where id = new.order_id and imported_from is not null) then
        raise exception 'A rider without a booking can only be on an imported order';
      end if;
      return new;
    end if;

    v_allowance := booking_rider_allowance(new.booking_id);

    select count(*) into v_current_count from riders where booking_id = new.booking_id;

    if v_allowance is null then
      raise exception 'Booking % does not exist', new.booking_id;
    end if;
    if v_current_count >= v_allowance then
      raise exception 'Booking % is at max capacity (%)', new.booking_id, v_allowance;
    end if;

    if v_current_count = 0 then
      new.is_primary := true;
    end if;

    return new;
  end if;

  if tg_op = 'DELETE' then
    -- An imported order's riders go with the order.
    if old.booking_id is null then
      return old;
    end if;
    select is_primary into v_is_primary from riders where id = old.id;
    if v_is_primary then
      raise exception 'The primary rider on a booking cannot be deleted.';
    end if;
    return old;
  end if;

  return null;
end;
$function$;

drop policy "customers read own riders" on public.riders;
create policy "customers read own riders" on public.riders
  for select using (
    exists (
      select 1 from orders o
      left join order_items oi on oi.order_id = o.id
      left join bookings b on b.order_item_id = oi.id
      where (b.id = riders.booking_id or o.id = riders.order_id)
        and (o.profile_id = auth.uid()
             or exists (select 1 from profiles where profiles.id = auth.uid() and profiles.role = 'admin'))
    )
  );

-- ─────────────────────────────────────────────
-- AN ORDER'S ORGANIZATION AND TIMEZONE
-- ─────────────────────────────────────────────
create or replace function public.order_organization(p_order_id uuid)
 returns uuid
 language sql
 stable
 set search_path to 'public'
as $function$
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
       join coaches c on c.id = b.coach_id
      where oi.order_id = p_order_id
      order by b.starts_at, b.id
      limit 1),
    (select c.organization_id
       from order_items oi
       join bookings b on b.id = oi.extends_booking_id
       join coaches c on c.id = b.coach_id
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

create or replace function public.order_timezone(p_order_id uuid)
 returns text
 language sql
 stable
 set search_path to 'public'
as $function$
  select coalesce(
    (select c.timezone
       from order_items oi
       join bookings b on b.order_item_id = oi.id
       join coaches c on c.id = b.coach_id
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

-- ─────────────────────────────────────────────
-- QUICKBOOKS: an imported line is described by its own title
-- ─────────────────────────────────────────────
create or replace function public.quickbooks_sale_lines(p_order_id uuid)
 returns table(source_type text, source_id uuid, item_name text, description text, service_date date, quantity integer, amount_cents integer)
 language sql
 stable
 set search_path to 'public'
as $function$
  with tz as (select order_timezone(p_order_id) as zone)
  select * from (
    select
      case when oi.package_purchase_id is not null then 'package' else 'service' end as source_type,
      coalesce(pp.package_id, oi.service_id) as source_id,
      coalesce(pp.package_name, s.name) as item_name,
      case
        when oi.description is not null then oi.description
        when oi.package_purchase_id is not null then pp.package_name
        when oi.extends_booking_id is not null then
          s.name || ', extra rider, ' || to_char(xb.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY FMHH12:MI AM')
        else s.name || coalesce(', ' || to_char(b.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY FMHH12:MI AM'), '')
      end as description,
      coalesce((b.starts_at at time zone tz.zone)::date, (xb.starts_at at time zone tz.zone)::date) as service_date,
      oi.quantity as quantity,
      oi.quantity * oi.unit_price_cents as amount_cents
    from order_items oi
    cross join tz
    left join package_purchases pp on pp.id = oi.package_purchase_id
    left join services s on s.id = oi.service_id
    left join lateral (
      select starts_at from bookings where order_item_id = oi.id order by starts_at limit 1
    ) b on true
    left join bookings xb on xb.id = oi.extends_booking_id
    where oi.order_id = p_order_id
      and oi.quantity * oi.unit_price_cents <> 0

    union all

    select
      'event',
      e.id,
      e.name,
      e.name || ', ' || to_char(e.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY')
        || case when count(*) > 1 then ' (' || count(*) || ' riders)' else '' end,
      (e.starts_at at time zone tz.zone)::date,
      count(*)::integer,
      o.total_cents
    from event_registrations er
    join events e on e.id = er.event_id
    join orders o on o.id = er.order_id
    cross join tz
    where er.order_id = p_order_id
      and o.total_cents <> 0
      and not exists (select 1 from order_items where order_id = p_order_id)
    group by e.id, e.name, e.starts_at, tz.zone, o.total_cents
  ) lines
  order by service_date nulls first, item_name;
$function$;

-- ─────────────────────────────────────────────
-- PEOPLE: imported orders are orders now
-- ─────────────────────────────────────────────
-- In each function below, the old legacy_order_* reads become reads of
-- orders. An imported order's riders are riders with an order_id; "rode"
-- on one means the order was paid, as completed/processing meant before.

create or replace function public.person_organizations(p_name text, p_email text)
 returns table(id uuid, name text)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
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
$function$;

create or replace function public.people_directory(p_search text default null::text, p_organization_id uuid default null::uuid)
 returns table(norm_email text, norm_name text, display_name text, email text, person_id uuid, has_account boolean, is_legacy boolean, app_orders integer, legacy_orders integer, lessons integer, forms integer, forms_for_minors integer, same_name_others integer, organizations text[], also_known_as jsonb, last_seen timestamp with time zone)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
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
        where o.imported_from is null
          and norm_email(c.email) = l.ne and norm_person_name(c.name) = l.nn)
      + (select count(distinct oi.order_id)::int from riders r
           join bookings b on b.id = r.booking_id
           join order_items oi on oi.id = b.order_item_id
          where norm_email(r.email) = l.ne and norm_person_name(r.name) = l.nn) app_orders,
      -- Imported orders they were named on. The buyer is always rider one,
      -- except on the few bought by a company, which have no person to name.
      (select count(distinct r.order_id)::int from riders r
        where r.order_id is not null
          and norm_email(r.email) = l.ne and norm_person_name(r.name) = l.nn) legacy_orders,
      (select count(*)::int from riders r join bookings b on b.id = r.booking_id
        where norm_email(r.email) = l.ne and norm_person_name(r.name) = l.nn
          and b.status <> 'cancelled')
      + (select count(*)::int from riders r
           join orders o on o.id = r.order_id
          where norm_email(r.email) = l.ne and norm_person_name(r.name) = l.nn
            and o.status = 'paid') lessons,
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
$function$;

create or replace function public.people_sharing_name(p_name text, p_organization_id uuid default null::uuid)
 returns table(display_name text, email text, rides integer, forms integer)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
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
  ),
  counted as (
    select
      d.*,
      resolve_person_key(d.nn, d.ne) pid,
      (select count(*)::int from riders r
         join orders o on o.id = r.order_id
        where norm_email(r.email) = d.ne and norm_person_name(r.name) = d.nn
          and o.status = 'paid')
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
$function$;

create or replace function public.person_history(p_email text, p_name text, p_organization_id uuid default null::uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public'
as $function$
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

-- ─────────────────────────────────────────────
-- CLAIMING: a claimed person's imported orders become theirs to see
-- ─────────────────────────────────────────────
-- An app order is the customer's through orders.profile_id, set at checkout.
-- An imported order had no login behind it; the person a returning customer
-- claims is the nearest thing, so claiming the buyer hands over the order.
-- The loader does the same for persons already claimed when it runs.
create or replace function public.claim_persons(p_person_ids uuid[])
 returns integer
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_email   text;
  v_ids     uuid[];
  v_claimed integer;
begin
  select norm_email(u.email) into v_email
    from auth.users u
   where u.id = auth.uid() and u.email_confirmed_at is not null;
  if v_email is null or v_email = '' then
    raise exception 'a confirmed email address is required to claim a person';
  end if;

  select array_agg(distinct x) into v_ids from unnest(coalesce(p_person_ids, '{}'::uuid[])) as x;
  if v_ids is null then
    return 0;
  end if;

  update persons p
     set profile_id = auth.uid(),
         claimed_at = now()
   where p.id = any(v_ids)
     and p.profile_id is null
     and p.norm_email = v_email;
  get diagnostics v_claimed = row_count;

  if v_claimed <> array_length(v_ids, 1) then
    raise exception 'one or more of those people cannot be claimed by this account';
  end if;

  update orders o
     set profile_id = auth.uid()
    from customers c
   where c.id = o.customer_id
     and o.imported_from is not null
     and o.profile_id is null
     and resolve_person_key(c.name, c.email) = any(v_ids);

  return v_claimed;
end $function$;

-- ─────────────────────────────────────────────
-- MERGES: nothing points at a person from an order any more
-- ─────────────────────────────────────────────
-- Orders and riders find their person by (email, name) through the alias
-- table, like every app order always has, so a merge has no order rows to
-- re-point and an undo none to put back. person_merges.moved_order_riders and
-- moved_order_buyers stay for the merges already recorded; new ones are empty.

CREATE OR REPLACE FUNCTION public.merge_person_identities(p_keep_name text, p_keep_email text, p_merge_name text, p_merge_email text, p_reason text, p_actor text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_person uuid;
  v_existing uuid;
  v_created boolean := false;
  v_kept_before jsonb;
  v_merged_person jsonb;
  v_old_name text;
  v_old_email text;
  v_alias_keys jsonb;
  v_alias_rows jsonb;
  v_riders uuid[] := '{}';
  v_buyers uuid[] := '{}';
  v_guardians_before jsonb := '[]';
  v_guardians_added jsonb := '[]';
  v_aliases_moved jsonb := '[]';
  v_claim_moved boolean := false;
  v_keep_key text := norm_email(p_keep_email) || '|' || norm_person_name(p_keep_name);
  v_merge_key text := norm_email(p_merge_email) || '|' || norm_person_name(p_merge_name);
begin
  if norm_email(p_keep_email) = '' or norm_person_name(p_keep_name) = ''
     or norm_email(p_merge_email) = '' or norm_person_name(p_merge_name) = '' then
    raise exception 'Both identities need a name and an email address' using errcode = 'P0001';
  end if;
  if v_keep_key = v_merge_key then
    raise exception 'Those are the same identity' using errcode = 'P0001';
  end if;
  if btrim(coalesce(p_reason, '')) = '' then
    raise exception 'Say why they are the same person' using errcode = 'P0001';
  end if;

  v_person := resolve_person_key(p_keep_name, p_keep_email);
  if v_person is null then
    insert into persons (id, display_name, email, source)
    values (gen_random_uuid(), btrim(p_keep_name), lower(btrim(p_keep_email)), 'app')
    returning id into v_person;
    v_created := true;
  else
    select to_jsonb(p) into v_kept_before from persons p where p.id = v_person;
  end if;

  -- Already the same person is allowed: that is choosing the other spelling
  -- of a merged record as the correct one, and nothing moves but the name.
  v_existing := resolve_person_key(p_merge_name, p_merge_email);

  -- Every alias key this merge may rewrite, and those rows as they are now.
  select display_name, email into v_old_name, v_old_email from persons where id = v_person;
  v_alias_keys := jsonb_build_array(
    jsonb_build_object('norm_email', norm_email(p_keep_email), 'norm_name', norm_person_name(p_keep_name)),
    jsonb_build_object('norm_email', norm_email(p_merge_email), 'norm_name', norm_person_name(p_merge_name)),
    jsonb_build_object('norm_email', norm_email(v_old_email), 'norm_name', norm_person_name(v_old_name))
  );
  select coalesce(jsonb_agg(to_jsonb(a)), '[]') into v_alias_rows
    from person_aliases a
   where exists (select 1 from jsonb_array_elements(v_alias_keys) k
                  where k->>'norm_email' = a.norm_email and k->>'norm_name' = a.norm_name);

  if v_existing is not null and v_existing <> v_person then
    if exists (
      select 1 from persons a, persons b
      where a.id = v_existing and b.id = v_person
        and a.profile_id is not null and b.profile_id is not null
        and a.profile_id <> b.profile_id
    ) then
      raise exception 'Both identities have been claimed by different accounts. Sort that out first.'
        using errcode = '55000';
    end if;

    select to_jsonb(p) into v_merged_person from persons p where p.id = v_existing;

    -- Guardian links as they were, then the ones re-pointed at the kept
    -- person. Undo deletes the second set and restores the first.
    select coalesce(jsonb_agg(to_jsonb(g)), '[]') into v_guardians_before
      from rider_guardians g
     where g.guardian_person_id = v_existing or g.minor_person_id = v_existing;

    with moved as (
      update rider_guardians set guardian_person_id = v_person
       where guardian_person_id = v_existing and minor_person_id <> v_person
         and not exists (select 1 from rider_guardians g
                          where g.guardian_person_id = v_person and g.minor_person_id = rider_guardians.minor_person_id)
      returning guardian_person_id, minor_person_id
    ) select v_guardians_added || coalesce(jsonb_agg(to_jsonb(moved)), '[]') into v_guardians_added from moved;
    with moved as (
      update rider_guardians set minor_person_id = v_person
       where minor_person_id = v_existing and guardian_person_id <> v_person
         and not exists (select 1 from rider_guardians g
                          where g.minor_person_id = v_person and g.guardian_person_id = rider_guardians.guardian_person_id)
      returning guardian_person_id, minor_person_id
    ) select v_guardians_added || coalesce(jsonb_agg(to_jsonb(moved)), '[]') into v_guardians_added from moved;
    delete from rider_guardians where guardian_person_id = v_existing or minor_person_id = v_existing;

    with moved as (
      update person_aliases set person_id = v_person where person_id = v_existing
      returning norm_email, norm_name
    ) select coalesce(jsonb_agg(to_jsonb(moved)), '[]') into v_aliases_moved from moved;

    with moved as (
      update persons p set profile_id = q.profile_id, claimed_at = q.claimed_at
        from persons q
       where p.id = v_person and q.id = v_existing
         and p.profile_id is null and q.profile_id is not null
      returning p.id
    ) select exists (select 1 from moved) into v_claim_moved;

    delete from persons where id = v_existing;
  end if;

  if norm_email(v_old_email) <> norm_email(p_keep_email)
     or norm_person_name(v_old_name) <> norm_person_name(p_keep_name) then
    update persons
       set display_name = btrim(p_keep_name), email = lower(btrim(p_keep_email))
     where id = v_person;

    insert into person_aliases (norm_email, norm_name, person_id, reason)
    values (
      norm_email(v_old_email),
      norm_person_name(v_old_name),
      v_person,
      'Previously the record''s own name; kept as an alias when '
        || btrim(p_keep_name) || ' <' || lower(btrim(p_keep_email)) || '> was chosen as correct'
        || case when p_actor is null then '' else ' — ' || p_actor end
    )
    on conflict (norm_email, norm_name) do update set person_id = excluded.person_id;
  end if;

  delete from person_aliases
   where norm_email = norm_email(p_keep_email) and norm_name = norm_person_name(p_keep_name);

  insert into person_aliases (norm_email, norm_name, person_id, reason)
  values (
    norm_email(p_merge_email),
    norm_person_name(p_merge_name),
    v_person,
    btrim(p_reason) || case when p_actor is null then '' else ' — ' || p_actor end
  )
  on conflict (norm_email, norm_name) do update
    set person_id = excluded.person_id, reason = excluded.reason;

  insert into person_merges (
    kept_person_id, merged_norm_email, merged_norm_name, merged_person, kept_before, kept_created,
    moved_order_riders, moved_order_buyers, guardians_before, guardians_added, aliases_moved,
    claim_moved, alias_keys, alias_rows_before, reason, actor
  ) values (
    v_person, norm_email(p_merge_email), norm_person_name(p_merge_name), v_merged_person, v_kept_before,
    v_created, v_riders, v_buyers, v_guardians_before, v_guardians_added, v_aliases_moved,
    v_claim_moved, v_alias_keys, v_alias_rows, btrim(p_reason), p_actor
  );

  return v_person;
end;
$function$

;

CREATE OR REPLACE FUNCTION public.undo_person_merge(p_merge_id uuid, p_reason text, p_actor text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  m person_merges%rowtype;
  v_loser uuid;
begin
  if btrim(coalesce(p_reason, '')) = '' then
    raise exception 'Say why the merge was wrong' using errcode = 'P0001';
  end if;

  select * into m from person_merges where id = p_merge_id for update;
  if not found or m.undone_at is not null then
    raise exception 'That merge is not there to undo' using errcode = 'P0002';
  end if;

  -- The kept person has to still be the person this merge made.
  perform 1 from persons where id = m.kept_person_id for update;
  if not found then
    raise exception 'This record has since been merged into another. Undo that merge first.'
      using errcode = '55000';
  end if;
  if exists (
    select 1 from person_merges later
     where later.kept_person_id = m.kept_person_id and later.undone_at is null
       and later.seq > m.seq
  ) then
    raise exception 'A later merge into this record has to be undone first.' using errcode = '55000';
  end if;
  if m.claim_moved and exists (
    select 1 from persons p where p.id = m.kept_person_id
       and p.profile_id is distinct from (m.merged_person->>'profile_id')::uuid
  ) then
    raise exception 'The account on this record has changed since the merge. Sort that out first.'
      using errcode = '55000';
  end if;

  -- 1. The alias rows the merge rewrote go away; they are restored in step 5.
  delete from person_aliases a
   where exists (select 1 from jsonb_array_elements(m.alias_keys) k
                  where k->>'norm_email' = a.norm_email and k->>'norm_name' = a.norm_name);

  -- 2. The kept person gets their own name back — and, if the merge brought
  --    an account over, loses it — before the merged person needs that key.
  if m.kept_created then
    null;  -- removed in step 7, once nothing points at it
  else
    update persons
       set display_name = m.kept_before->>'display_name',
           email = m.kept_before->>'email',
           profile_id = case when m.claim_moved then null else profile_id end,
           claimed_at = case when m.claim_moved then null else claimed_at end
     where id = m.kept_person_id;
  end if;

  -- 3. The merged person comes back with the id they had, so every row that
  --    pointed at them before can point at them again.
  if m.merged_person is not null then
    v_loser := (m.merged_person->>'id')::uuid;
    insert into persons (id, display_name, email, profile_id, claimed_at, source, created_at)
    values (
      v_loser,
      m.merged_person->>'display_name',
      m.merged_person->>'email',
      (m.merged_person->>'profile_id')::uuid,
      (m.merged_person->>'claimed_at')::timestamptz,
      m.merged_person->>'source',
      (m.merged_person->>'created_at')::timestamptz
    );


    -- 4. Guardian links: the re-pointed ones go, the originals return.
    delete from rider_guardians g
     where exists (select 1 from jsonb_array_elements(m.guardians_added) x
                    where (x->>'guardian_person_id')::uuid = g.guardian_person_id
                      and (x->>'minor_person_id')::uuid = g.minor_person_id);
    insert into rider_guardians (guardian_person_id, minor_person_id, source_submission_id)
    select (x->>'guardian_person_id')::uuid, (x->>'minor_person_id')::uuid, (x->>'source_submission_id')::uuid
      from jsonb_array_elements(m.guardians_before) x
      -- A person a later merge removed cannot be linked to; skip rather than fail.
     where exists (select 1 from persons where id = (x->>'guardian_person_id')::uuid)
       and exists (select 1 from persons where id = (x->>'minor_person_id')::uuid)
    on conflict do nothing;

    update person_aliases a set person_id = v_loser
      from jsonb_array_elements(m.aliases_moved) x
     where a.norm_email = x->>'norm_email' and a.norm_name = x->>'norm_name'
       and a.person_id = m.kept_person_id;
  end if;

  -- 5. The alias rows as they were before the merge.
  insert into person_aliases (norm_email, norm_name, person_id, reason)
  select x->>'norm_email', x->>'norm_name', (x->>'person_id')::uuid, x->>'reason'
    from jsonb_array_elements(m.alias_rows_before) x
   where exists (select 1 from persons where id = (x->>'person_id')::uuid)
  on conflict (norm_email, norm_name) do update
    set person_id = excluded.person_id, reason = excluded.reason;

  -- 6. Recorded before 7 so the record of the undo survives even if the
  --    person it names is removed.
  update person_merges
     set undone_at = now(), undone_reason = btrim(p_reason), undone_by = p_actor
   where id = m.id;

  -- 7. A person that only existed because of this merge goes, provided
  --    nothing has come to depend on it since.
  if m.kept_created
     and not exists (select 1 from person_aliases where person_id = m.kept_person_id)
     and not exists (select 1 from persons where id = m.kept_person_id and profile_id is not null) then
    delete from persons where id = m.kept_person_id;
  end if;

  return m.kept_person_id;
end;
$function$

;

-- ─────────────────────────────────────────────
-- THE LEGACY ORDER TABLES GO
-- ─────────────────────────────────────────────
drop table public.legacy_order_riders;
drop table public.legacy_order_items;
drop table public.legacy_orders;
drop function public.legacy_order_visible(uuid);
