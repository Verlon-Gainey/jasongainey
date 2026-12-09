-- Bike type becomes its own choice, beside the lesson, instead of being part
-- of the lesson's name. "MTB Private Lesson" and "E-MTB Private Lesson" become
-- one lesson, Private Lesson, and the customer picks MTB or E-MTB alongside
-- the coach, lesson and location.
--
-- Where each bike type can be ridden is its own grid, bike_type_locations,
-- beside the lesson grid (service_locations). A lesson is offered at a
-- location on a bike type only when both grids allow that location. Coaches
-- and prices stay per lesson: every coach taught both bike types of each
-- lesson, at the same price, when this was written.
--
-- Each booking records its bike type.

-- ─────────────────────────────────────────────
-- BIKE TYPES
-- ─────────────────────────────────────────────
create table bike_types (
  id uuid primary key default gen_random_uuid(),
  name text not null check (trim(name) <> ''),
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);
create unique index bike_types_name_unique on bike_types (lower(trim(name)));

-- Read by the booking page directly, like lessons and locations; written only
-- by manage-catalog on the service role.
alter table bike_types enable row level security;
create policy "public read bike types" on bike_types for select using (true);
grant select on bike_types to anon, authenticated;
grant select, insert, update, delete on bike_types to service_role;

-- A new bike type goes to the end of the list, whichever endpoint wrote it.
create or replace function place_bike_type_last()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  select coalesce(max(sort_order), 0) + 1 into new.sort_order from bike_types;
  return new;
end;
$$;

revoke execute on function place_bike_type_last() from public, anon, authenticated;

create trigger trg_bike_types_place_last
  before insert on bike_types
  for each row execute function place_bike_type_last();

-- The two bike types every existing lesson and booking is one of. Fixed ids so
-- the seed files can name them.
insert into bike_types (id, name) values ('3e38f6a1-7162-4c00-a29f-44d19ab8de31', 'MTB');
insert into bike_types (id, name) values ('a37a8e19-4051-4113-94c9-ab0e7bb60e08', 'E-MTB');

-- ─────────────────────────────────────────────
-- WHERE EACH BIKE TYPE CAN BE RIDDEN
-- ─────────────────────────────────────────────
create table bike_type_locations (
  bike_type_id uuid not null references bike_types(id) on delete cascade,
  location_id uuid not null references locations(id) on delete cascade,
  primary key (bike_type_id, location_id)
);
create index bike_type_locations_location on bike_type_locations (location_id);

-- Public like service_locations: the booking page reads it directly.
alter table bike_type_locations enable row level security;
create policy "public read bike type locations" on bike_type_locations for select using (true);
grant select on bike_type_locations to anon, authenticated;
grant select, insert, update, delete on bike_type_locations to service_role;

-- Each bike type goes where a lesson named for it was taught.
insert into bike_type_locations (bike_type_id, location_id)
select distinct
  case when s.name ~* 'e-mtb'
       then 'a37a8e19-4051-4113-94c9-ab0e7bb60e08'::uuid
       else '3e38f6a1-7162-4c00-a29f-44d19ab8de31'::uuid end,
  sl.location_id
from service_locations sl
join services s on s.id = sl.service_id;

-- ─────────────────────────────────────────────
-- EACH BOOKING'S BIKE TYPE
-- ─────────────────────────────────────────────
-- No cascade: a bike type that has been booked can't be deleted.
alter table bookings add column bike_type_id uuid references bike_types(id);

update bookings b
set bike_type_id = case when s.name ~* 'e-mtb'
                        then 'a37a8e19-4051-4113-94c9-ab0e7bb60e08'::uuid
                        else '3e38f6a1-7162-4c00-a29f-44d19ab8de31'::uuid end
from services s
where s.id = b.service_id;

alter table bookings alter column bike_type_id set not null;

-- ─────────────────────────────────────────────
-- MERGE EACH E-MTB LESSON INTO ITS MTB TWIN
-- ─────────────────────────────────────────────
-- "X E-MTB Y" folds into "X MTB Y" in the same category, which is then renamed
-- "X Y". Everything that named the E-MTB lesson names the merged one; its
-- bookings already carry E-MTB as their bike type, and its locations are in
-- bike_type_locations under E-MTB (above).
--
-- The two triggers below compare a row's lesson with another table's, which is
-- briefly out of step while both sides are being repointed; they are back on
-- before this transaction ends.
alter table bookings disable trigger trg_enforce_package_booking;
alter table order_items disable trigger trg_order_items_extension;

do $$
declare
  pair record;
begin
  for pair in
    select e.id as from_id, m.id as to_id
    from services e
    join services m
      on m.name = regexp_replace(e.name, 'E-MTB', 'MTB')
     and m.category_id = e.category_id
     and m.id <> e.id
    where e.name ~ 'E-MTB'
  loop
    -- Where it's taught: everywhere either was.
    insert into service_locations (service_id, location_id)
    select pair.to_id, location_id from service_locations where service_id = pair.from_id
    on conflict do nothing;
    delete from service_locations where service_id = pair.from_id;

    -- Who teaches it, who sells it at what price (the MTB lesson's price is
    -- kept where both had one), who may pay by check.
    insert into coach_services (coach_id, service_id)
    select coach_id, pair.to_id from coach_services where service_id = pair.from_id
    on conflict do nothing;
    delete from coach_services where service_id = pair.from_id;

    insert into organization_services (organization_id, service_id, price_cents, active, created_at, updated_at)
    select organization_id, pair.to_id, price_cents, active, created_at, updated_at
    from organization_services where service_id = pair.from_id
    on conflict (organization_id, service_id) do update
      set active = organization_services.active or excluded.active;
    delete from organization_services where service_id = pair.from_id;

    insert into check_payment_services (organization_id, service_id, created_at)
    select organization_id, pair.to_id, created_at from check_payment_services where service_id = pair.from_id
    on conflict do nothing;
    delete from check_payment_services where service_id = pair.from_id;

    update lesson_access set service_id = pair.to_id where service_id = pair.from_id;

    -- Packages: a package with both lessons now has one, holding both counts.
    update package_services t
    set quantity = t.quantity + f.quantity,
        min_at_checkout = t.min_at_checkout + f.min_at_checkout
    from package_services f
    where f.service_id = pair.from_id and t.service_id = pair.to_id and t.package_id = f.package_id;
    delete from package_services f
    where f.service_id = pair.from_id
      and exists (select 1 from package_services t where t.package_id = f.package_id and t.service_id = pair.to_id);
    update package_services set service_id = pair.to_id where service_id = pair.from_id;

    -- Bought packages likewise, with the sessions already booked from the
    -- E-MTB credit moved onto the merged one.
    update package_purchase_items t
    set quantity = t.quantity + f.quantity,
        min_at_checkout = t.min_at_checkout + f.min_at_checkout
    from package_purchase_items f
    where f.service_id = pair.from_id and t.service_id = pair.to_id and t.purchase_id = f.purchase_id;
    update bookings b
    set package_purchase_item_id = t.id
    from package_purchase_items f
    join package_purchase_items t on t.purchase_id = f.purchase_id and t.service_id = pair.to_id
    where f.service_id = pair.from_id and b.package_purchase_item_id = f.id;
    delete from package_purchase_items f
    where f.service_id = pair.from_id
      and exists (select 1 from package_purchase_items t where t.purchase_id = f.purchase_id and t.service_id = pair.to_id);
    update package_purchase_items set service_id = pair.to_id where service_id = pair.from_id;

    -- History.
    update bookings set service_id = pair.to_id where service_id = pair.from_id;
    update order_items set service_id = pair.to_id where service_id = pair.from_id;
    update payment_attempts set service_id = pair.to_id where service_id = pair.from_id;

    -- Commission plans that name either lesson name the merged one, once.
    update commission_plans
    set service_ids = array(
      select distinct case when id = pair.from_id then pair.to_id else id end from unnest(service_ids) as id
    )
    where pair.from_id = any(service_ids);

    delete from services where id = pair.from_id;
    update services set name = trim(regexp_replace(name, '\s*\mMTB\M\s*', ' ')) where id = pair.to_id;
  end loop;
end;
$$;

alter table bookings enable trigger trg_enforce_package_booking;
alter table order_items enable trigger trg_order_items_extension;

-- ─────────────────────────────────────────────
-- SAVING A GRID
-- ─────────────────────────────────────────────
-- Replaces one whole grid at once (the Locations page saves a grid in one go):
-- p_kind 'lessons' is service_locations, 'bike_types' bike_type_locations;
-- p_pairs is [{location_id, id}] where id is the lesson or the bike type.
create or replace function save_location_grid(p_kind text, p_pairs jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_kind = 'lessons' then
    delete from service_locations where true;
    insert into service_locations (service_id, location_id)
    select distinct (p ->> 'id')::uuid, (p ->> 'location_id')::uuid
    from jsonb_array_elements(coalesce(p_pairs, '[]'::jsonb)) as p;
  elsif p_kind = 'bike_types' then
    delete from bike_type_locations where true;
    insert into bike_type_locations (bike_type_id, location_id)
    select distinct (p ->> 'id')::uuid, (p ->> 'location_id')::uuid
    from jsonb_array_elements(coalesce(p_pairs, '[]'::jsonb)) as p;
  else
    raise exception 'Unknown grid %', p_kind using errcode = '22023';
  end if;
end;
$$;

revoke execute on function save_location_grid(text, jsonb) from public, anon, authenticated;
grant execute on function save_location_grid(text, jsonb) to service_role;

-- ─────────────────────────────────────────────
-- BOOKING A SESSION: ITS BIKE TYPE
-- ─────────────────────────────────────────────
-- Each session in a checkout carries bike_type_id, and both grids have to
-- allow the session's location: the lesson is taught there, and the bike type
-- can be ridden there. The booking page and the availability
-- re-check already see to this; these are the backstop for every new booking.
create or replace function session_bike_type(p_service_id uuid, p_session jsonb, p_service_name text)
returns uuid
language plpgsql
stable
set search_path = public
as $$
declare
  v_bike_type_id uuid := nullif(p_session ->> 'bike_type_id', '')::uuid;
begin
  if v_bike_type_id is null then
    raise exception '%: choose a bike type.', p_service_name using errcode = '22023';
  end if;
  if not exists (
    select 1 from service_locations
    where service_id = p_service_id and location_id = (p_session ->> 'location_id')::uuid
  ) or not exists (
    select 1 from bike_type_locations
    where bike_type_id = v_bike_type_id and location_id = (p_session ->> 'location_id')::uuid
  ) then
    raise exception '%: isn''t taught at that location on that bike type.', p_service_name using errcode = '22023';
  end if;
  return v_bike_type_id;
end;
$$;

revoke execute on function session_bike_type(uuid, jsonb, text) from public, anon, authenticated;

create or replace function lesson_session_insert(p_order_id uuid, p_service_id uuid, p_price_cents integer, p_session jsonb, p_status text)
returns uuid
language plpgsql
set search_path = public
as $$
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

  insert into bookings (order_item_id, coach_id, location_id, service_id, bike_type_id, starts_at, ends_at, status)
  values (
    v_order_item_id,
    (p_session ->> 'coach_id')::uuid,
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
$$;

create or replace function package_session_insert(p_order_id uuid, p_item_id uuid, p_service_id uuid, p_session jsonb, p_status text)
returns uuid
language plpgsql
set search_path = public
as $$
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
  if lesson_price_cents(p_service_id, (p_session ->> 'coach_id')::uuid) is null then
    raise exception '%: this lesson isn''t available with this coach.', v_service_name using errcode = '22023';
  end if;
  if jsonb_array_length(coalesce(p_session -> 'riders', '[]'::jsonb)) = 0 then
    raise exception '%: at least one rider is required.', v_service_name using errcode = '22023';
  end if;
  v_bike_type_id := session_bike_type(p_service_id, p_session, v_service_name);

  insert into order_items (order_id, service_id, quantity, unit_price_cents)
  values (p_order_id, p_service_id, 1, 0)
  returning id into v_order_item_id;

  insert into bookings (order_item_id, coach_id, location_id, service_id, bike_type_id, starts_at, ends_at, status, package_purchase_item_id)
  values (
    v_order_item_id,
    (p_session ->> 'coach_id')::uuid,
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
$$;
