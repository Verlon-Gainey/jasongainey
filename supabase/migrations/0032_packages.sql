-- Packages: a bundle of lessons with a quantity per lesson, sold at one
-- price. The buyer schedules some sessions at checkout and the rest later
-- from their account.
--
--   packages / package_services — the definition, per organization: each
--     lesson's quantity and how many must be scheduled at checkout. Admins
--     manage them (manage-packages).
--   package_purchases / package_purchase_items — what a buyer bought, owned
--     by their account (buying requires signing in). The name, price and
--     each lesson's quantity and checkout minimum are copied at purchase, so
--     editing the package later never changes what was bought. expires_at
--     is purchased_at + the organization's package_validity_days at that
--     moment; changing the setting only affects new purchases. Expired is
--     worked out from expires_at, not stored.
--   A purchase is an order: the order carries the customer, payment, emails
--     and the Orders screen. Its lines are the package (priced) and one $0
--     line per session. Scheduling a credit later makes its own $0 order.
--
-- Credits: one booking uses one credit, however many riders it has (riders
-- follow the lesson's max riders, and changing them never touches credits).
-- Usage is derived, never counted: a purchase item's bookings that aren't
-- cancelled, plus cancelled ones whose credit was forfeited (staff choose
-- that when cancelling, e.g. a no-show; customer cancellations never
-- forfeit). If lessons are ever priced per rider, this credit logic must be
-- revisited.
--
-- Card checkout holds its sessions while the card is charged:
-- create_package_checkout makes the order (unpaid), purchase (pending) and
-- sessions (pending_payment); confirm_package_checkout activates them once
-- the charge is approved, or fail_package_checkout marks them failed and
-- cancels the sessions, freeing the slots and keeping the record. A check
-- checkout (allowed per package, lesson or buyer) is active and confirmed
-- straight away, with the order unpaid until the check is recorded, as for
-- lessons.
--
-- bookings_no_coach_overlap: the database now refuses a coach's held or
-- confirmed booking that overlaps another. Availability is still checked
-- when a slot is chosen (travel time, Google Calendar busy time and one
-- location per day stay there); this closes the gap between choosing a slot
-- and saving it, for single lessons and reschedules as much as packages.

create extension if not exists btree_gist with schema extensions;

-- ─────────────────────────────────────────────
-- ORGANIZATION SETTING
-- ─────────────────────────────────────────────
alter table organizations add column package_validity_days int not null default 365
  check (package_validity_days between 1 and 3650);

create or replace view organizations_public as
select
  id,
  name,
  booking_max_advance_days,
  booking_min_notice_hours,
  booking_slot_interval_minutes,
  cancellation_cutoff_hours,
  checkout_message,
  package_validity_days
from organizations;

grant select on organizations_public to anon, authenticated;

-- ─────────────────────────────────────────────
-- DEFINITIONS
-- ─────────────────────────────────────────────
create table packages (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null check (trim(name) <> ''),
  description text,
  price_cents int not null check (price_cents >= 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index packages_organization on packages (organization_id);

create table package_services (
  package_id uuid not null references packages(id) on delete cascade,
  service_id uuid not null references services(id),
  quantity int not null check (quantity >= 1),
  min_at_checkout int not null default 0,
  sort_order int not null default 0,
  primary key (package_id, service_id),
  constraint package_services_min_within_quantity check (min_at_checkout between 0 and quantity)
);

alter table packages enable row level security;
alter table package_services enable row level security;

-- Active packages are public, like lessons and their prices.
create policy "public read active packages" on packages for select using (active);
create policy "public read active package_services" on package_services for select
  using (exists (select 1 from packages p where p.id = package_id and p.active));

-- ─────────────────────────────────────────────
-- PURCHASES
-- Read and written only by Edge Functions (service role).
-- ─────────────────────────────────────────────
create table package_purchases (
  id uuid primary key default gen_random_uuid(),
  package_id uuid not null references packages(id),
  organization_id uuid not null references organizations(id),
  order_id uuid not null unique references orders(id) on delete cascade,
  profile_id uuid not null references profiles(id),
  package_name text not null,
  price_cents int not null check (price_cents >= 0),
  status text not null default 'pending' check (status in ('pending', 'active', 'failed', 'refunded')),
  purchased_at timestamptz,
  expires_at timestamptz,
  refunded_at timestamptz,
  refunded_amount_cents int check (refunded_amount_cents >= 0),
  refund_note text,
  refunded_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint package_purchases_dates_once_bought
    check (status in ('pending', 'failed') or (purchased_at is not null and expires_at is not null)),
  constraint package_purchases_refund_recorded
    check (status <> 'refunded' or refunded_at is not null)
);
create index package_purchases_profile on package_purchases (profile_id);

create table package_purchase_items (
  id uuid primary key default gen_random_uuid(),
  purchase_id uuid not null references package_purchases(id) on delete cascade,
  service_id uuid not null references services(id),
  quantity int not null check (quantity >= 1),
  min_at_checkout int not null check (min_at_checkout between 0 and quantity),
  unique (purchase_id, service_id)
);

alter table package_purchases enable row level security;
alter table package_purchase_items enable row level security;

-- ─────────────────────────────────────────────
-- ORDERS, BOOKINGS, PAYMENT ATTEMPTS
-- ─────────────────────────────────────────────
-- An order line is a lesson or a package.
alter table order_items
  alter column service_id drop not null,
  add column package_purchase_id uuid references package_purchases(id) on delete cascade,
  add constraint order_items_lesson_or_package check ((service_id is null) <> (package_purchase_id is null));

-- A session scheduled with a package credit has no payment of its own.
alter table orders drop constraint orders_payment_provider_check;
alter table orders add constraint orders_payment_provider_check
  check (payment_provider in ('authnet', 'stripe', 'check', 'package_credit'));

alter table bookings
  add column package_purchase_item_id uuid references package_purchase_items(id),
  add column credit_forfeited boolean not null default false,
  drop constraint bookings_status_check,
  add constraint bookings_status_check
    check (status in ('pending_payment', 'confirmed', 'cancelled', 'completed', 'no_show')),
  add constraint bookings_forfeit_only_when_cancelled check (not credit_forfeited or status = 'cancelled'),
  add constraint bookings_no_coach_overlap
    exclude using gist (coach_id with =, tstzrange(starts_at, ends_at) with &&)
    where (status in ('pending_payment', 'confirmed'));
create index bookings_package_item on bookings (package_purchase_item_id) where package_purchase_item_id is not null;

-- A package session must be the purchased lesson, with a coach from the
-- package's organization.
create or replace function enforce_package_booking() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_service_id uuid;
  v_organization_id uuid;
begin
  if new.package_purchase_item_id is null then
    return new;
  end if;
  select i.service_id, p.organization_id into v_service_id, v_organization_id
  from package_purchase_items i join package_purchases p on p.id = i.purchase_id
  where i.id = new.package_purchase_item_id;
  if v_service_id is distinct from new.service_id then
    raise exception 'A package session must be the lesson its credit is for.';
  end if;
  if not exists (select 1 from coaches where id = new.coach_id and organization_id = v_organization_id) then
    raise exception 'A package session must be with a coach from the package''s organization.';
  end if;
  return new;
end;
$$;

create trigger trg_enforce_package_booking
  before insert or update of package_purchase_item_id, service_id, coach_id on bookings
  for each row execute function enforce_package_booking();

alter table payment_attempts drop constraint payment_attempts_purpose_check;
alter table payment_attempts add constraint payment_attempts_purpose_check
  check (purpose in ('lesson', 'event', 'package'));
alter table payment_attempts add column package_id uuid references packages(id) on delete set null;

-- Held sessions lock the coach's location for the day too (see 0022).
create or replace function get_locked_location(p_coach_id uuid, p_date date, p_exclude_booking_id uuid default null)
returns uuid as $$
  select b.location_id
  from bookings b
  join coaches c on c.id = b.coach_id
  where b.coach_id = p_coach_id
    and b.status in ('confirmed', 'pending_payment')
    and (b.starts_at at time zone coalesce(c.timezone, 'America/Los_Angeles'))::date = p_date
    and (p_exclude_booking_id is null or b.id <> p_exclude_booking_id)
  order by b.starts_at
  limit 1;
$$ language sql stable;

-- ─────────────────────────────────────────────
-- CHECK PAYMENTS FOR PACKAGES
-- Offered for a package when its organization accepts checks and either
-- the package or the buyer is allowed (buyer rules as in 0013).
-- ─────────────────────────────────────────────
create table check_payment_packages (
  package_id uuid primary key references packages(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table check_payment_packages enable row level security;
create policy "admins read check_payment_packages" on check_payment_packages
  for select using (exists (select 1 from profiles where id = auth.uid() and role = 'admin'));

create or replace function check_payment_allowed_for_package(p_package_id uuid, p_buyer_name text, p_buyer_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    exists (
      select 1
      from organization_payment_methods m
      join packages p on p.organization_id = m.organization_id
      where p.id = p_package_id and m.payment_type = 'check' and m.enabled
    )
    and (
      exists (select 1 from check_payment_packages where package_id = p_package_id)
      or exists (
        select 1
        from check_payment_buyers b
        where (nullif(trim(b.email), '') is null
               or lower(trim(b.email)) = lower(trim(coalesce(p_buyer_email, ''))))
          and (nullif(trim(b.name), '') is null
               or lower(trim(b.name)) = lower(trim(coalesce(p_buyer_name, ''))))
      )
    );
$$;

grant execute on function check_payment_allowed_for_package(uuid, text, text) to anon, authenticated;

-- The 0014 save, now with the package list. The two-argument version stays
-- (leaving packages untouched) until the Check Payments page calls this one.
create or replace function set_check_payment_settings(p_service_ids uuid[], p_buyers jsonb, p_package_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor profiles%rowtype;
  v_before_services jsonb;
  v_after_services jsonb;
  v_before_packages jsonb;
  v_after_packages jsonb;
  v_before_buyers jsonb;
  v_after_buyers jsonb;
  v_changes jsonb := '[]'::jsonb;
begin
  select * into v_actor from profiles where id = auth.uid() and role = 'admin';
  if not found then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(s.name order by s.name), '[]'::jsonb) into v_before_services
  from check_payment_services c join services s on s.id = c.service_id;
  select coalesce(jsonb_agg(p.name order by p.name), '[]'::jsonb) into v_before_packages
  from check_payment_packages c join packages p on p.id = c.package_id;
  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'email', email, 'note', note) order by name, email, note), '[]'::jsonb)
  into v_before_buyers from check_payment_buyers;

  delete from check_payment_services where true;
  insert into check_payment_services (service_id)
  select distinct unnest(coalesce(p_service_ids, '{}'::uuid[]));

  delete from check_payment_packages where true;
  insert into check_payment_packages (package_id)
  select distinct unnest(coalesce(p_package_ids, '{}'::uuid[]));

  delete from check_payment_buyers where true;
  insert into check_payment_buyers (name, email, note)
  select nullif(trim(b ->> 'name'), ''), nullif(trim(b ->> 'email'), ''), nullif(trim(b ->> 'note'), '')
  from jsonb_array_elements(coalesce(p_buyers, '[]'::jsonb)) as b
  where nullif(trim(b ->> 'name'), '') is not null or nullif(trim(b ->> 'email'), '') is not null;

  select coalesce(jsonb_agg(s.name order by s.name), '[]'::jsonb) into v_after_services
  from check_payment_services c join services s on s.id = c.service_id;
  select coalesce(jsonb_agg(p.name order by p.name), '[]'::jsonb) into v_after_packages
  from check_payment_packages c join packages p on p.id = c.package_id;
  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'email', email, 'note', note) order by name, email, note), '[]'::jsonb)
  into v_after_buyers from check_payment_buyers;

  if v_before_services is distinct from v_after_services then
    v_changes := v_changes || jsonb_build_array(jsonb_build_object(
      'field', 'Lessons allowing check payment', 'from', v_before_services, 'to', v_after_services));
  end if;
  if v_before_packages is distinct from v_after_packages then
    v_changes := v_changes || jsonb_build_array(jsonb_build_object(
      'field', 'Packages allowing check payment', 'from', v_before_packages, 'to', v_after_packages));
  end if;
  if v_before_buyers is distinct from v_after_buyers then
    v_changes := v_changes || jsonb_build_array(jsonb_build_object(
      'field', 'Buyers allowing check payment', 'from', v_before_buyers, 'to', v_after_buyers));
  end if;

  if jsonb_array_length(v_changes) > 0 then
    insert into audit_log (event_type, actor_user_id, actor_role, actor_name, actor_email, summary, details)
    values (
      'config_change',
      v_actor.id,
      v_actor.role,
      v_actor.name,
      v_actor.email,
      format('Check payment settings updated: %s lesson(s), %s package(s), %s buyer rule(s)',
        jsonb_array_length(v_after_services), jsonb_array_length(v_after_packages), jsonb_array_length(v_after_buyers)),
      jsonb_build_object('area', 'check_payments', 'changes', v_changes)
    );
  end if;
end;
$$;

revoke execute on function set_check_payment_settings(uuid[], jsonb, uuid[]) from public, anon;
grant execute on function set_check_payment_settings(uuid[], jsonb, uuid[]) to authenticated;

-- ─────────────────────────────────────────────
-- CREDITS
-- Everything below is called only by Edge Functions (service role), which
-- check who is asking, re-check availability and handle payment first.
-- ─────────────────────────────────────────────

-- Credits used on a purchase item (see the header for what counts).
create or replace function package_credits_used(p_item_id uuid)
returns int
language sql
stable
set search_path = public
as $$
  select count(*)::int
  from bookings
  where package_purchase_item_id = p_item_id
    and (status <> 'cancelled' or credit_forfeited);
$$;

-- A customer row for a buyer, as every order has (email isn't unique).
create or replace function package_order_customer(p_buyer jsonb)
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_id uuid;
begin
  if nullif(trim(p_buyer ->> 'name'), '') is null or nullif(trim(p_buyer ->> 'email'), '') is null then
    raise exception 'The buyer''s name and email are required.' using errcode = '22023';
  end if;
  insert into customers (name, email, phone)
  values (trim(p_buyer ->> 'name'), trim(p_buyer ->> 'email'), nullif(trim(p_buyer ->> 'phone'), ''))
  returning id into v_id;
  return v_id;
end;
$$;

-- One session on an order: its $0 line, the booking and its riders. The
-- lesson must be offered by the coach's organization and taught by the
-- coach. Overlaps are refused by bookings_no_coach_overlap (SQLSTATE 23P01)
-- and rider limits by enforce_rider_rules.
create or replace function package_session_insert(
  p_order_id uuid,
  p_item_id uuid,
  p_service_id uuid,
  p_session jsonb,
  p_status text
)
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_order_item_id uuid;
  v_booking_id uuid;
  v_service_name text;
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

  insert into order_items (order_id, service_id, quantity, unit_price_cents)
  values (p_order_id, p_service_id, 1, 0)
  returning id into v_order_item_id;

  insert into bookings (order_item_id, coach_id, location_id, service_id, starts_at, ends_at, status, package_purchase_item_id)
  values (
    v_order_item_id,
    (p_session ->> 'coach_id')::uuid,
    (p_session ->> 'location_id')::uuid,
    p_service_id,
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

-- Buys a package: order (unpaid), purchase and its items, the package line,
-- and the sessions scheduled at checkout.
--   p: { package_id, profile_id, payment_provider ('authnet'|'stripe'|'check'),
--        buyer: {name, email, phone}, billing?: {first_name, last_name, company,
--        address_line1, address_line2, city, state, postal_code, country, phone,
--        email}, notes?, sessions: [{ service_id, coach_id, location_id,
--        starts_at, ends_at, riders: [...] }] }
-- Card: purchase pending, sessions pending_payment (held) until
-- confirm_package_checkout or fail_package_checkout. Check: active and
-- confirmed now. Each lesson's sessions must number between its checkout
-- minimum and its quantity; errors name the lesson.
create or replace function create_package_checkout(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_package packages%rowtype;
  v_provider text := p ->> 'payment_provider';
  v_is_check boolean := (p ->> 'payment_provider') = 'check';
  v_profile_id uuid := (p ->> 'profile_id')::uuid;
  v_validity int;
  v_customer_id uuid;
  v_order orders%rowtype;
  v_purchase_id uuid;
  v_expires_at timestamptz;
  v_rule record;
  v_count int;
  v_session jsonb;
  v_item_id uuid;
  v_booking_ids uuid[] := '{}';
  v_billing jsonb := coalesce(p -> 'billing', '{}'::jsonb);
begin
  if v_provider is null or v_provider not in ('authnet', 'stripe', 'check') then
    raise exception 'Choose a payment method.' using errcode = '22023';
  end if;
  if not exists (select 1 from profiles where id = v_profile_id) then
    raise exception 'Sign in to buy a package.' using errcode = '42501';
  end if;

  select * into v_package from packages where id = (p ->> 'package_id')::uuid and active;
  if not found then
    raise exception 'This package isn''t available.' using errcode = 'P0002';
  end if;
  select package_validity_days into v_validity from organizations where id = v_package.organization_id;

  if exists (
    select 1 from jsonb_array_elements(coalesce(p -> 'sessions', '[]'::jsonb)) s
    where not exists (
      select 1 from package_services ps
      where ps.package_id = v_package.id and ps.service_id = (s ->> 'service_id')::uuid
    )
  ) then
    raise exception 'A session is for a lesson that isn''t in this package.' using errcode = '22023';
  end if;

  for v_rule in
    select ps.service_id, ps.quantity, ps.min_at_checkout, s.name
    from package_services ps join services s on s.id = ps.service_id
    where ps.package_id = v_package.id
    order by ps.sort_order, s.name
  loop
    select count(*) into v_count
    from jsonb_array_elements(coalesce(p -> 'sessions', '[]'::jsonb)) s
    where (s ->> 'service_id')::uuid = v_rule.service_id;
    if v_count < v_rule.min_at_checkout then
      raise exception '%: schedule at least % at checkout (% scheduled).', v_rule.name, v_rule.min_at_checkout, v_count
        using errcode = '22023';
    end if;
    if v_count > v_rule.quantity then
      raise exception '%: this package includes % (% scheduled).', v_rule.name, v_rule.quantity, v_count
        using errcode = '22023';
    end if;
  end loop;

  v_customer_id := package_order_customer(p -> 'buyer');

  insert into orders (
    customer_id, profile_id, status, subtotal_cents, total_cents, payment_provider, notes, terms_accepted_at,
    billing_first_name, billing_last_name, billing_company, billing_address_line1, billing_address_line2,
    billing_city, billing_state, billing_postal_code, billing_country, billing_phone, billing_email
  )
  values (
    v_customer_id, v_profile_id, 'pending', v_package.price_cents, v_package.price_cents, v_provider,
    nullif(trim(p ->> 'notes'), ''), now(),
    nullif(trim(v_billing ->> 'first_name'), ''), nullif(trim(v_billing ->> 'last_name'), ''),
    nullif(trim(v_billing ->> 'company'), ''), nullif(trim(v_billing ->> 'address_line1'), ''),
    nullif(trim(v_billing ->> 'address_line2'), ''), nullif(trim(v_billing ->> 'city'), ''),
    nullif(trim(v_billing ->> 'state'), ''), nullif(trim(v_billing ->> 'postal_code'), ''),
    nullif(trim(v_billing ->> 'country'), ''), nullif(trim(v_billing ->> 'phone'), ''),
    nullif(trim(v_billing ->> 'email'), '')
  )
  returning * into v_order;

  if v_is_check then
    v_expires_at := now() + make_interval(days => v_validity);
  end if;

  insert into package_purchases (package_id, organization_id, order_id, profile_id, package_name, price_cents,
                                 status, purchased_at, expires_at)
  values (v_package.id, v_package.organization_id, v_order.id, v_profile_id, v_package.name, v_package.price_cents,
          case when v_is_check then 'active' else 'pending' end,
          case when v_is_check then now() end, v_expires_at)
  returning id into v_purchase_id;

  insert into package_purchase_items (purchase_id, service_id, quantity, min_at_checkout)
  select v_purchase_id, service_id, quantity, min_at_checkout
  from package_services where package_id = v_package.id;

  insert into order_items (order_id, package_purchase_id, quantity, unit_price_cents)
  values (v_order.id, v_purchase_id, 1, v_package.price_cents);

  for v_session in select * from jsonb_array_elements(coalesce(p -> 'sessions', '[]'::jsonb))
  loop
    select id into v_item_id from package_purchase_items
    where purchase_id = v_purchase_id and service_id = (v_session ->> 'service_id')::uuid;
    if v_is_check and (v_session ->> 'starts_at')::timestamptz >= v_expires_at then
      raise exception 'A session is after this package expires.' using errcode = '22023';
    end if;
    v_booking_ids := v_booking_ids || package_session_insert(
      v_order.id, v_item_id, (v_session ->> 'service_id')::uuid, v_session,
      case when v_is_check then 'confirmed' else 'pending_payment' end
    );
  end loop;

  return jsonb_build_object(
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'purchase_id', v_purchase_id,
    'price_cents', v_package.price_cents,
    'organization_id', v_package.organization_id,
    'booking_ids', to_jsonb(v_booking_ids)
  );
end;
$$;

-- The card charge for a held package checkout was approved: the purchase
-- becomes active (expiring package_validity_days from now), its sessions
-- are confirmed and the order is paid.
create or replace function confirm_package_checkout(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_purchase package_purchases%rowtype;
  v_expires_at timestamptz;
  v_booking_ids uuid[];
begin
  select * into v_purchase from package_purchases where order_id = p_order_id for update;
  if not found then
    raise exception 'Package checkout not found.' using errcode = 'P0002';
  end if;
  if v_purchase.status <> 'pending' then
    raise exception 'This package checkout is no longer waiting for payment.' using errcode = '55000';
  end if;

  select now() + make_interval(days => package_validity_days) into v_expires_at
  from organizations where id = v_purchase.organization_id;

  if exists (
    select 1 from bookings b join order_items oi on oi.id = b.order_item_id
    where oi.order_id = p_order_id and b.status = 'pending_payment' and b.starts_at >= v_expires_at
  ) then
    raise exception 'A session is after this package expires.' using errcode = '22023';
  end if;

  update package_purchases set status = 'active', purchased_at = now(), expires_at = v_expires_at
  where id = v_purchase.id;

  with confirmed as (
    update bookings b set status = 'confirmed'
    from order_items oi
    where oi.id = b.order_item_id and oi.order_id = p_order_id and b.status = 'pending_payment'
    returning b.id
  )
  select coalesce(array_agg(id), '{}') into v_booking_ids from confirmed;

  update orders set status = 'paid' where id = p_order_id;

  return jsonb_build_object('purchase_id', v_purchase.id, 'expires_at', v_expires_at, 'booking_ids', to_jsonb(v_booking_ids));
end;
$$;

-- A held package checkout didn't complete (declined card, abandoned): kept
-- for history, marked failed, its sessions cancelled so the slots are free.
-- Returns false when it wasn't pending (already confirmed or failed).
create or replace function fail_package_checkout(p_order_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_purchase package_purchases%rowtype;
begin
  select * into v_purchase from package_purchases where order_id = p_order_id for update;
  if not found or v_purchase.status <> 'pending' then
    return false;
  end if;

  update bookings b set status = 'cancelled'
  from order_items oi
  where oi.id = b.order_item_id and oi.order_id = p_order_id and b.status = 'pending_payment';
  update package_purchases set status = 'failed' where id = v_purchase.id;
  update orders set status = 'failed' where id = p_order_id;
  return true;
end;
$$;

-- Schedules one session with a credit, as a $0 order. The purchase item is
-- locked so two requests can't use the last credit twice.
--   p: { item_id, profile_id, buyer: {name, email, phone},
--        session: { coach_id, location_id, starts_at, ends_at, riders: [...] } }
create or replace function redeem_package_credit(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item package_purchase_items%rowtype;
  v_purchase package_purchases%rowtype;
  v_service_name text;
  v_customer_id uuid;
  v_order orders%rowtype;
  v_booking_id uuid;
begin
  select * into v_item from package_purchase_items where id = (p ->> 'item_id')::uuid for update;
  if found then
    select * into v_purchase from package_purchases where id = v_item.purchase_id;
  end if;
  if not found or v_purchase.profile_id is distinct from (p ->> 'profile_id')::uuid then
    raise exception 'Package not found.' using errcode = 'P0002';
  end if;
  select name into v_service_name from services where id = v_item.service_id;

  if v_purchase.status <> 'active' then
    raise exception 'This package can''t be used (%).', v_purchase.status using errcode = '55000';
  end if;
  if (p -> 'session' ->> 'starts_at')::timestamptz >= v_purchase.expires_at then
    raise exception '%: the session must be before this package expires.', v_service_name using errcode = '22023';
  end if;
  if package_credits_used(v_item.id) >= v_item.quantity then
    raise exception '%: no credits left in this package.', v_service_name using errcode = '55000';
  end if;

  v_customer_id := package_order_customer(p -> 'buyer');
  insert into orders (customer_id, profile_id, status, subtotal_cents, total_cents, payment_provider, terms_accepted_at)
  values (v_customer_id, v_purchase.profile_id, 'paid', 0, 0, 'package_credit', now())
  returning * into v_order;

  v_booking_id := package_session_insert(v_order.id, v_item.id, v_item.service_id, p -> 'session', 'confirmed');

  return jsonb_build_object(
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'booking_id', v_booking_id,
    'credits_left', v_item.quantity - package_credits_used(v_item.id)
  );
end;
$$;

-- Records a refund made outside the system; no further credits can be
-- used. Cancelling future sessions is a separate choice (manage-packages).
create or replace function refund_package_purchase(
  p_purchase_id uuid,
  p_amount_cents int,
  p_note text,
  p_refunded_by uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
begin
  select status into v_status from package_purchases where id = p_purchase_id for update;
  if not found then
    raise exception 'Package purchase not found.' using errcode = 'P0002';
  end if;
  if v_status <> 'active' then
    raise exception 'Only an active package can be refunded (this one is %).', v_status using errcode = '55000';
  end if;
  if p_amount_cents is null or p_amount_cents < 0 then
    raise exception 'Enter the amount refunded.' using errcode = '22023';
  end if;
  update package_purchases
  set status = 'refunded', refunded_at = now(), refunded_amount_cents = p_amount_cents,
      refund_note = nullif(trim(p_note), ''), refunded_by = p_refunded_by
  where id = p_purchase_id;
end;
$$;

revoke execute on function package_credits_used(uuid) from public, anon, authenticated;
revoke execute on function package_order_customer(jsonb) from public, anon, authenticated;
revoke execute on function package_session_insert(uuid, uuid, uuid, jsonb, text) from public, anon, authenticated;
revoke execute on function create_package_checkout(jsonb) from public, anon, authenticated;
revoke execute on function confirm_package_checkout(uuid) from public, anon, authenticated;
revoke execute on function fail_package_checkout(uuid) from public, anon, authenticated;
revoke execute on function redeem_package_credit(jsonb) from public, anon, authenticated;
revoke execute on function refund_package_purchase(uuid, int, text, uuid) from public, anon, authenticated;
revoke execute on function enforce_package_booking() from public, anon, authenticated;

grant execute on function package_credits_used(uuid) to service_role;
grant execute on function create_package_checkout(jsonb) to service_role;
grant execute on function confirm_package_checkout(uuid) to service_role;
grant execute on function fail_package_checkout(uuid) to service_role;
grant execute on function redeem_package_credit(jsonb) to service_role;
grant execute on function refund_package_purchase(uuid, int, text, uuid) to service_role;
