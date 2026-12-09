-- DirtCraft MTB — initial schema
-- Generated from architecture design doc; see /docs/schema-design.md in repo root.

create extension if not exists pgcrypto;

-- ─────────────────────────────────────────────
-- COACHES / STAFF
-- ─────────────────────────────────────────────
create table coaches (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text,
  timezone text not null default 'America/Phoenix',
  google_calendar_id text,
  google_calendar_ids_freebusy text[] not null default '{}',
  google_refresh_token text, -- set via the one-time admin OAuth connect flow;
                              -- consider migrating to Supabase Vault before
                              -- storing a real production token here
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table coach_weekly_hours (
  id uuid primary key default gen_random_uuid(),
  coach_id uuid not null references coaches(id) on delete cascade,
  day_of_week smallint not null check (day_of_week between 0 and 6),
  start_time time not null,
  end_time time not null
);

-- ─────────────────────────────────────────────
-- LOCATIONS
-- ─────────────────────────────────────────────
create table locations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  address text,
  latitude numeric(9,6) not null,
  longitude numeric(9,6) not null,
  status text not null default 'visible' check (status in ('visible','hidden','disabled')),
  created_at timestamptz not null default now()
);

-- ─────────────────────────────────────────────
-- SERVICES (lessons)
-- ─────────────────────────────────────────────
create table services (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text,
  duration_minutes int not null,
  buffer_before_minutes int not null default 0,
  buffer_after_minutes int not null default 0,
  price_cents int not null,
  is_group boolean not null default false,
  max_riders int not null default 1,
  active boolean not null default true
);

create table service_locations (
  service_id uuid not null references services(id) on delete cascade,
  location_id uuid not null references locations(id) on delete cascade,
  primary key (service_id, location_id)
);

-- ─────────────────────────────────────────────
-- CUSTOMERS (buyer) — email intentionally NOT unique
-- ─────────────────────────────────────────────
create table customers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null,
  phone text,
  created_at timestamptz not null default now()
);
create index idx_customers_email on customers (lower(email));

-- ─────────────────────────────────────────────
-- ORDERS / PAYMENTS
-- ─────────────────────────────────────────────
create table orders (
  id uuid primary key default gen_random_uuid(),
  order_number bigint generated always as identity,
  legacy_order_number bigint, -- preserves old WooCommerce order ID for migrated rows
  customer_id uuid not null references customers(id),
  status text not null default 'pending'
    check (status in ('pending','paid','failed','refunded','cancelled')),
  subtotal_cents int not null,
  total_cents int not null,
  authnet_transaction_id text,
  notes text,
  created_at timestamptz not null default now()
);
create index idx_orders_customer on orders (customer_id);

create table order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id) on delete cascade,
  service_id uuid not null references services(id),
  quantity int not null default 1,
  unit_price_cents int not null
);

-- ─────────────────────────────────────────────
-- BOOKINGS
-- ─────────────────────────────────────────────
create table bookings (
  id uuid primary key default gen_random_uuid(),
  order_item_id uuid not null references order_items(id) on delete cascade,
  coach_id uuid not null references coaches(id),
  location_id uuid not null references locations(id),
  service_id uuid not null references services(id),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  status text not null default 'confirmed'
    check (status in ('confirmed','cancelled','completed','no_show')),
  google_calendar_event_id text,
  created_at timestamptz not null default now()
);
create index idx_bookings_coach_date on bookings (coach_id, starts_at);

-- ─────────────────────────────────────────────
-- RIDERS
-- ─────────────────────────────────────────────
create table riders (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references bookings(id) on delete cascade,
  name text not null,
  email text not null,
  phone text,
  is_minor boolean not null default false,
  parent_name text,
  parent_email text,
  is_primary boolean not null default false,
  created_at timestamptz not null default now()
);
create index idx_riders_email on riders (lower(email));

-- Enforce capacity + protect the primary rider from deletion.
create or replace function enforce_rider_rules() returns trigger as $$
declare
  v_max_riders int;
  v_current_count int;
  v_is_primary boolean;
begin
  if tg_op = 'INSERT' then
    select s.max_riders into v_max_riders
    from bookings b join services s on s.id = b.service_id
    where b.id = new.booking_id;

    select count(*) into v_current_count from riders where booking_id = new.booking_id;

    if v_current_count >= v_max_riders then
      raise exception 'Booking % is at max capacity (%)', new.booking_id, v_max_riders;
    end if;

    if v_current_count = 0 then
      new.is_primary := true;
    end if;

    return new;
  end if;

  if tg_op = 'DELETE' then
    select is_primary into v_is_primary from riders where id = old.id;
    if v_is_primary then
      raise exception 'The primary rider on a booking cannot be deleted.';
    end if;
    return old;
  end if;

  return null;
end;
$$ language plpgsql;

create trigger trg_riders_insert
  before insert on riders
  for each row execute function enforce_rider_rules();

create trigger trg_riders_delete
  before delete on riders
  for each row execute function enforce_rider_rules();

-- ─────────────────────────────────────────────
-- DAILY LOCATION LOCK
-- (derived live from active bookings — no separate table needed;
--  releases automatically when a booking is cancelled)
-- ─────────────────────────────────────────────
create or replace function get_locked_location(p_coach_id uuid, p_date date)
returns uuid as $$
  select location_id from bookings
  where coach_id = p_coach_id
    and status = 'confirmed'
    and starts_at::date = p_date
  limit 1;
$$ language sql stable;

-- ─────────────────────────────────────────────
-- EVENTS
-- ─────────────────────────────────────────────
create table events (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  location_id uuid references locations(id),
  capacity int not null,
  price_cents int not null,
  status text not null default 'open'
    check (status in ('open','sold_out','cancelled','completed')),
  created_at timestamptz not null default now()
);

create table event_registrations (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references events(id) on delete cascade,
  order_id uuid references orders(id),
  name text not null,
  email text not null,
  phone text,
  is_minor boolean not null default false,
  parent_name text,
  parent_email text,
  created_at timestamptz not null default now()
);
create index idx_event_registrations_email on event_registrations (lower(email));

create or replace function enforce_event_capacity() returns trigger as $$
declare
  v_capacity int;
  v_current_count int;
begin
  select capacity into v_capacity from events where id = new.event_id;
  select count(*) into v_current_count from event_registrations where event_id = new.event_id;

  if v_current_count >= v_capacity then
    raise exception 'Event % is at capacity (%)', new.event_id, v_capacity;
  end if;

  return new;
end;
$$ language plpgsql;

create trigger trg_event_registrations_insert
  before insert on event_registrations
  for each row execute function enforce_event_capacity();

-- ─────────────────────────────────────────────
-- REQUIRED FORMS (waiver, consent) — per calendar year
-- ─────────────────────────────────────────────
create table form_types (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null
);
insert into form_types (slug, name) values
  ('waiver', 'Liability Waiver'),
  ('consent', 'Social Media Consent & Release');

create table form_submissions (
  id uuid primary key default gen_random_uuid(),
  rider_email text not null,
  rider_name text not null,
  form_type_id uuid not null references form_types(id),
  signed_at timestamptz not null default now(),
  -- NOT a generated column: extract(year from timestamptz) depends on
  -- session timezone, which Postgres correctly refuses to allow in a
  -- GENERATED ALWAYS AS expression (must be immutable). Computed via
  -- trigger instead, pinned to UTC so it's consistent regardless of any
  -- session's timezone setting.
  calendar_year int not null default 0,
  signature_data jsonb not null,
  ip_address inet,
  parent_name text,
  parent_email text,
  -- Only meaningful for the consent form: the actual approve/decline
  -- decision. NULL for waiver rows. Declining still counts as a completed
  -- submission for the yearly-requirement check — the consent form's own
  -- label states approval isn't required to attend lessons.
  media_consent_approved boolean
);

create or replace function set_form_submission_calendar_year() returns trigger as $$
begin
  new.calendar_year := extract(year from new.signed_at at time zone 'utc')::int;
  return new;
end;
$$ language plpgsql;

create trigger trg_form_submissions_calendar_year
  before insert or update of signed_at on form_submissions
  for each row execute function set_form_submission_calendar_year();

create index idx_form_submissions_lookup
  on form_submissions (lower(rider_email), form_type_id, calendar_year);

-- Form completion check (replaces rm_has_valid_waiver / rm_has_valid_consent)
create or replace function has_valid_form(p_email text, p_form_slug text)
returns boolean as $$
  select exists (
    select 1 from form_submissions fs
    join form_types ft on ft.id = fs.form_type_id
    where lower(fs.rider_email) = lower(p_email)
      and ft.slug = p_form_slug
      and fs.calendar_year = extract(year from now() at time zone 'utc')::int
  );
$$ language sql stable;

-- ─────────────────────────────────────────────
-- ROW LEVEL SECURITY
-- ─────────────────────────────────────────────
-- Public-facing tables: locations/services/events are readable by anyone.
-- Everything with personal data (customers/orders/riders/bookings/
-- event_registrations/form_submissions) is written only via Edge Functions
-- using the service role — RLS denies direct anon read/write by default.
alter table locations enable row level security;
alter table services enable row level security;
alter table service_locations enable row level security;
alter table events enable row level security;
alter table customers enable row level security;
alter table orders enable row level security;
alter table order_items enable row level security;
alter table bookings enable row level security;
alter table riders enable row level security;
alter table event_registrations enable row level security;
alter table form_submissions enable row level security;

create policy "public read locations" on locations for select using (status = 'visible');
create policy "public read services" on services for select using (active = true);
create policy "public read service_locations" on service_locations for select using (true);
create policy "public read events" on events for select using (status in ('open','sold_out'));

-- No public policies on customers/orders/bookings/riders/event_registrations/
-- form_submissions — all access goes through Edge Functions (service role key),
-- which apply their own authorization (order number + email match, etc.),
-- OR the RLS policies below for authenticated customers/admins.

-- ─────────────────────────────────────────────
-- ACCOUNTS & ROLES
-- ─────────────────────────────────────────────
-- Ties a Supabase Auth user to a role. Both customers and admins go through
-- this same table — admin is just role = 'admin', not a separate mechanism.
-- Guest checkout remains fully supported: orders.profile_id is nullable, so
-- a purchase never requires an account. A customer who later creates an
-- account can be linked to their past guest orders by matching email at
-- account-creation time (an Edge Function concern, not a schema one).
create table profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'customer' check (role in ('customer','admin')),
  name text,
  email text,
  created_at timestamptz not null default now()
);
alter table profiles enable row level security;

create policy "users read own profile" on profiles
  for select using (auth.uid() = id);
create policy "users update own profile" on profiles
  for update using (auth.uid() = id);

-- Link orders to an account, when one exists.
alter table orders add column profile_id uuid references profiles(id);

-- Authenticated customers can read their own orders/bookings/riders directly;
-- admins can read everything. Guest orders (profile_id is null) are still
-- only reachable via the manage-riders Edge Function's order+email check —
-- there's no account to grant RLS access through.
create policy "customers read own orders" on orders
  for select using (
    profile_id = auth.uid()
    or exists (select 1 from profiles where id = auth.uid() and role = 'admin')
  );

create policy "customers read own bookings" on bookings
  for select using (
    exists (
      select 1 from order_items oi
      join orders o on o.id = oi.order_id
      where oi.id = bookings.order_item_id
        and (o.profile_id = auth.uid()
             or exists (select 1 from profiles where id = auth.uid() and role = 'admin'))
    )
  );

create policy "customers read own riders" on riders
  for select using (
    exists (
      select 1 from bookings b
      join order_items oi on oi.id = b.order_item_id
      join orders o on o.id = oi.order_id
      where b.id = riders.booking_id
        and (o.profile_id = auth.uid()
             or exists (select 1 from profiles where id = auth.uid() and role = 'admin'))
    )
  );
