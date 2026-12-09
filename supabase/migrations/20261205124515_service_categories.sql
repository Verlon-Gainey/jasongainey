-- Service categories: the top of the catalog.
--
--   service_categories — Lessons, Painting, … Each one's settings decide how
--     its services behave, so code branches on a setting, never on a name:
--       scheduled — booked on the calendar: a coach, a location, a time, a
--         duration, riders and their required forms. A booking needs every
--         one of those (bookings.coach_id, location_id, starts_at are not
--         null), so they come and go together. An unscheduled service (a
--         custom painted helmet) is bought, not booked: no duration, no
--         locations, no coaches, no packages, no Book Now list.
--       per_organization_pricing — each organization offering a service sets
--         its own price for it (Lesson Pricing). Without it, every
--         organization offering the service charges its default price.
--       item_singular / item_plural — what one of its services is called on
--         screen ("Lesson" / "Lessons", "Service" / "Services").
--   lesson_categories.service_category_id — the categories (Riding lessons,
--     Coaching lessons, Custom lessons, …) now sit inside a service category.
--     The table keeps its name: a dozen functions and embeds use it.
--   services stay the leaves, one category each. duration_minutes is null for
--     an unscheduled service.
--
-- Today's three categories become the Lessons service category; nothing about
-- them changes. Painting and its helmet are Dirt Craft MTB's own data, in
-- supabase/seeds/common/04_services.sql.

-- ─────────────────────────────────────────────
-- SERVICE CATEGORIES
-- ─────────────────────────────────────────────
create table service_categories (
  id uuid primary key default gen_random_uuid(),
  name text not null check (trim(name) <> ''),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  item_singular text not null check (trim(item_singular) <> ''),
  item_plural text not null check (trim(item_plural) <> ''),
  scheduled boolean not null,
  per_organization_pricing boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

create unique index service_categories_name_unique on service_categories (lower(name));

-- The booking flow reads the settings in the browser, to leave unscheduled
-- services out of it. Written only through manage-catalog.
alter table service_categories enable row level security;
create policy "public read service_categories" on service_categories for select using (true);
grant select on service_categories to anon, authenticated;
grant select, insert, update, delete on service_categories to service_role;

insert into service_categories (name, slug, item_singular, item_plural, scheduled, per_organization_pricing, sort_order)
values ('Lessons', 'lessons', 'Lesson', 'Lessons', true, true, 1);

alter table lesson_categories add column service_category_id uuid references service_categories(id);
update lesson_categories set service_category_id = (select id from service_categories where slug = 'lessons');
alter table lesson_categories alter column service_category_id set not null;
create index lesson_categories_service_category on lesson_categories (service_category_id);

alter table services alter column duration_minutes drop not null;

-- ─────────────────────────────────────────────
-- WHAT EACH SETTING REQUIRES
-- ─────────────────────────────────────────────

-- A lesson added without a category goes in the first category of the first
-- service category.
create or replace function set_lesson_default_category()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.category_id is null then
    select c.id into new.category_id
    from lesson_categories c
    join service_categories sc on sc.id = c.service_category_id
    order by sc.sort_order, sc.created_at, c.sort_order, c.created_at
    limit 1;
  end if;
  return new;
end;
$$;

-- A scheduled service has a duration and room for a rider; an unscheduled one
-- has no duration. A service never changes service category: what it was
-- sold or booked as stays true.
create or replace function enforce_service_category_rules()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_service_category uuid;
  v_scheduled boolean;
begin
  select c.service_category_id, sc.scheduled into v_service_category, v_scheduled
  from lesson_categories c
  join service_categories sc on sc.id = c.service_category_id
  where c.id = new.category_id;

  if tg_op = 'UPDATE' and new.category_id is distinct from old.category_id
     and v_service_category is distinct from (select service_category_id from lesson_categories where id = old.category_id) then
    raise exception '% can only move to another category in the same service category', new.name
      using errcode = '22023';
  end if;

  if v_scheduled then
    if new.duration_minutes is null or new.duration_minutes <= 0 then
      raise exception 'The duration must be more than 0 minutes' using errcode = '22023';
    end if;
    if new.max_riders < 1 then
      raise exception 'There must be room for at least 1 rider' using errcode = '22023';
    end if;
  elsif new.duration_minutes is not null then
    raise exception '% isn''t scheduled, so it has no duration', new.name using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke execute on function enforce_service_category_rules() from public, anon, authenticated;

-- Named to sort after trg_services_default_category and
-- trg_services_place_last_in_category (same-event triggers run in name
-- order), so the category is already filled in.
create trigger trg_services_service_category
  before insert or update of category_id, duration_minutes, max_riders on services
  for each row execute function enforce_service_category_rules();

-- Locations, coaches, packages and bookings belong only to scheduled
-- services. TG_ARGV[0] says what was attempted, for the message.
create or replace function refuse_unscheduled_service()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_name text;
  v_scheduled boolean;
begin
  select s.name, sc.scheduled into v_name, v_scheduled
  from services s
  join lesson_categories c on c.id = s.category_id
  join service_categories sc on sc.id = c.service_category_id
  where s.id = new.service_id;

  if not coalesce(v_scheduled, true) then
    raise exception '% isn''t scheduled, so it can''t be %', v_name, tg_argv[0] using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke execute on function refuse_unscheduled_service() from public, anon, authenticated;

create trigger trg_service_locations_scheduled_only
  before insert or update of service_id on service_locations
  for each row execute function refuse_unscheduled_service('offered at a location');

create trigger trg_coach_services_scheduled_only
  before insert or update of service_id on coach_services
  for each row execute function refuse_unscheduled_service('taught by a coach');

create trigger trg_package_services_scheduled_only
  before insert or update of service_id on package_services
  for each row execute function refuse_unscheduled_service('put in a package');

create trigger trg_bookings_scheduled_only
  before insert or update of service_id on bookings
  for each row execute function refuse_unscheduled_service('booked');

-- Book Now lists offer scheduled categories only.
create or replace function refuse_unscheduled_booking_page_category()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_name text;
  v_scheduled boolean;
begin
  select c.name, sc.scheduled into v_name, v_scheduled
  from lesson_categories c
  join service_categories sc on sc.id = c.service_category_id
  where c.id = new.category_id;

  if not coalesce(v_scheduled, true) then
    raise exception 'The services in % aren''t scheduled, so % can''t be on a Book Now list', v_name, v_name
      using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke execute on function refuse_unscheduled_booking_page_category() from public, anon, authenticated;

create trigger trg_booking_page_categories_scheduled_only
  before insert or update of category_id on booking_page_categories
  for each row execute function refuse_unscheduled_booking_page_category();

-- A category with services in it stays in its service category, for the same
-- reason a service does.
create or replace function keep_category_in_service_category()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.service_category_id is distinct from old.service_category_id
     and exists (select 1 from services where category_id = new.id) then
    raise exception '% has services in it, so it stays in its service category', new.name using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke execute on function keep_category_in_service_category() from public, anon, authenticated;

create trigger trg_lesson_categories_service_category
  before update of service_category_id on lesson_categories
  for each row execute function keep_category_in_service_category();

-- Whether a service category is scheduled is fixed once it has services:
-- they were booked, or sold, as one or the other.
create or replace function keep_service_category_scheduling()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.scheduled is distinct from old.scheduled
     and exists (
       select 1 from services s
       join lesson_categories c on c.id = s.category_id
       where c.service_category_id = new.id
     ) then
    raise exception '% has services, so whether it''s scheduled can''t change', new.name using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke execute on function keep_service_category_scheduling() from public, anon, authenticated;

create trigger trg_service_categories_scheduled
  before update of scheduled on service_categories
  for each row execute function keep_service_category_scheduling();

-- ─────────────────────────────────────────────
-- ONE PRICE WHERE ORGANIZATIONS DON'T SET THEIR OWN
-- Without per_organization_pricing, every offering's price is the service's
-- default price, whichever endpoint wrote it.
-- ─────────────────────────────────────────────
create or replace function organization_price_follows_default()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_default int;
  v_per_org boolean;
begin
  select s.price_cents, sc.per_organization_pricing into v_default, v_per_org
  from services s
  join lesson_categories c on c.id = s.category_id
  join service_categories sc on sc.id = c.service_category_id
  where s.id = new.service_id;

  if v_per_org = false then
    new.price_cents := v_default;
  end if;
  return new;
end;
$$;

revoke execute on function organization_price_follows_default() from public, anon, authenticated;

create trigger trg_organization_services_default_price
  before insert or update on organization_services
  for each row execute function organization_price_follows_default();

-- A changed default price reaches every offering that follows it. The
-- update fires the trigger above, which sets the same value.
create or replace function sync_default_price_to_organizations()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  update organization_services o
  set price_cents = new.price_cents, updated_at = now()
  where o.service_id = new.id
    and o.price_cents is distinct from new.price_cents
    and exists (
      select 1 from lesson_categories c
      join service_categories sc on sc.id = c.service_category_id
      where c.id = new.category_id and not sc.per_organization_pricing
    );
  return null;
end;
$$;

revoke execute on function sync_default_price_to_organizations() from public, anon, authenticated;

create trigger trg_services_sync_default_price
  after update of price_cents, category_id on services
  for each row execute function sync_default_price_to_organizations();

-- Turning per-organization pricing off brings every offering in the service
-- category back to its default price.
create or replace function reset_prices_to_default()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.per_organization_pricing and not new.per_organization_pricing then
    update organization_services o
    set price_cents = s.price_cents, updated_at = now()
    from services s
    join lesson_categories c on c.id = s.category_id
    where o.service_id = s.id
      and c.service_category_id = new.id
      and o.price_cents is distinct from s.price_cents;
  end if;
  return null;
end;
$$;

revoke execute on function reset_prices_to_default() from public, anon, authenticated;

create trigger trg_service_categories_reset_prices
  after update of per_organization_pricing on service_categories
  for each row execute function reset_prices_to_default();

-- ─────────────────────────────────────────────
-- SAVING A SERVICE
-- save_lesson (migration 0034) now follows the service category's settings:
-- a scheduled service needs a duration, riders and may have locations; an
-- unscheduled one has none of them. Without per-organization pricing every
-- offering takes the default price. The category is required for a new
-- service, since it decides all of that.
-- ─────────────────────────────────────────────
create or replace function save_lesson(p_lesson jsonb, p_location_ids uuid[], p_offerings jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid := nullif(p_lesson ->> 'id', '')::uuid;
  v_name text := nullif(trim(p_lesson ->> 'name'), '');
  v_duration int := (p_lesson ->> 'duration_minutes')::int;
  v_buffer int := coalesce((p_lesson ->> 'buffer_after_minutes')::int, 0);
  v_max_riders int := (p_lesson ->> 'max_riders')::int;
  v_price int := (p_lesson ->> 'price_cents')::int;
  v_category_id uuid := nullif(p_lesson ->> 'category_id', '')::uuid;
  v_restricted boolean := (p_lesson ->> 'restricted')::boolean;
  v_scheduled boolean;
  v_per_org boolean;
  v_item text;
  v_offering jsonb;
begin
  if v_id is not null then
    select coalesce(v_category_id, category_id) into v_category_id from services where id = v_id;
    if not found then
      raise exception 'Service not found' using errcode = 'P0002';
    end if;
  end if;

  select sc.scheduled, sc.per_organization_pricing, lower(sc.item_singular)
  into v_scheduled, v_per_org, v_item
  from lesson_categories c
  join service_categories sc on sc.id = c.service_category_id
  where c.id = v_category_id;
  if not found then
    raise exception 'Choose a category' using errcode = '22023';
  end if;

  if v_name is null then
    raise exception 'A % needs a name', v_item using errcode = '22023';
  end if;
  if v_scheduled then
    if v_duration is null or v_duration <= 0 then
      raise exception 'The duration must be more than 0 minutes' using errcode = '22023';
    end if;
    if v_buffer < 0 then
      raise exception 'The buffer after a % can''t be negative', v_item using errcode = '22023';
    end if;
    if v_max_riders is null or v_max_riders < 1 then
      raise exception 'A % needs room for at least 1 rider', v_item using errcode = '22023';
    end if;
  else
    if cardinality(coalesce(p_location_ids, '{}')) > 0 then
      raise exception 'Only scheduled services are offered at locations' using errcode = '22023';
    end if;
    v_duration := null;
    v_buffer := 0;
    v_max_riders := 1;
  end if;
  if v_price is null or v_price < 0 then
    raise exception 'The default price can''t be negative' using errcode = '22023';
  end if;

  if v_id is null then
    insert into services (name, description, duration_minutes, buffer_after_minutes, price_cents, max_riders, is_group, category_id, active, restricted)
    values (
      v_name,
      nullif(trim(p_lesson ->> 'description'), ''),
      v_duration,
      v_buffer,
      v_price,
      v_max_riders,
      v_max_riders > 1,
      v_category_id,
      coalesce((p_lesson ->> 'active')::boolean, true),
      coalesce(v_restricted, (select restricted from lesson_categories where id = v_category_id), false)
    )
    returning id into v_id;
  else
    update services
    set name = v_name,
        description = nullif(trim(p_lesson ->> 'description'), ''),
        duration_minutes = v_duration,
        buffer_after_minutes = v_buffer,
        price_cents = v_price,
        max_riders = v_max_riders,
        is_group = v_max_riders > 1,
        category_id = v_category_id,
        active = coalesce((p_lesson ->> 'active')::boolean, active),
        restricted = coalesce(v_restricted, restricted)
    where id = v_id;
  end if;

  delete from service_locations where service_id = v_id;
  insert into service_locations (service_id, location_id)
  select distinct v_id, l from unnest(coalesce(p_location_ids, '{}')) as l;

  for v_offering in select * from jsonb_array_elements(coalesce(p_offerings, '[]'::jsonb)) loop
    if coalesce((v_offering ->> 'offered')::boolean, false) then
      if v_per_org and ((v_offering ->> 'price_cents') is null or (v_offering ->> 'price_cents')::int < 0) then
        raise exception 'Each organization offering a % needs a price', v_item using errcode = '22023';
      end if;
      insert into organization_services (organization_id, service_id, price_cents, active)
      values (
        (v_offering ->> 'organization_id')::uuid,
        v_id,
        case when v_per_org then (v_offering ->> 'price_cents')::int else v_price end,
        true
      )
      on conflict (organization_id, service_id) do update
        set price_cents = excluded.price_cents, active = true, updated_at = now();
    else
      update organization_services
      set active = false, updated_at = now()
      where organization_id = (v_offering ->> 'organization_id')::uuid and service_id = v_id and active;
    end if;
  end loop;

  return v_id;
end;
$$;
