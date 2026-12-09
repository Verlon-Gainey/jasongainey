# DirtCraft MTB — Supabase Schema & Architecture Design

Based on the WordPress database export and custom plugin code review (rider-manager, amelia-smart-location-lock, ivy-url-prefill-adapter).

---

## 1. Core Postgres Schema

```sql
-- ─────────────────────────────────────────────
-- COACHES / STAFF
-- ─────────────────────────────────────────────
create table coaches (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text,
  timezone text not null default 'America/Phoenix',
  google_calendar_id text,            -- booking calendar (writes go here)
  google_calendar_ids_freebusy text[], -- all 3 calendars, read-only freebusy
  google_refresh_token text,           -- store encrypted / in Vault
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- weekly recurring working hours per coach
create table coach_weekly_hours (
  id uuid primary key default gen_random_uuid(),
  coach_id uuid not null references coaches(id),
  day_of_week smallint not null check (day_of_week between 0 and 6), -- 0=Sun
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

-- which locations a service can be booked at (replaces wp_service_location_map)
create table service_locations (
  service_id uuid not null references services(id),
  location_id uuid not null references locations(id),
  primary key (service_id, location_id)
);

-- ─────────────────────────────────────────────
-- CUSTOMERS (buyer) — email is NOT unique
-- ─────────────────────────────────────────────
create table customers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null,          -- no unique constraint (fixes plus-addressing hack)
  phone text,
  created_at timestamptz not null default now()
);
create index on customers (email);  -- for lookup convenience only, not uniqueness

-- ─────────────────────────────────────────────
-- ORDERS / PAYMENTS
-- ─────────────────────────────────────────────
create table orders (
  id uuid primary key default gen_random_uuid(),
  order_number bigint generated always as identity, -- human-friendly sequential
  customer_id uuid not null references customers(id),
  status text not null default 'pending'
    check (status in ('pending','paid','failed','refunded','cancelled')),
  subtotal_cents int not null,
  total_cents int not null,
  authnet_transaction_id text,
  notes text,
  created_at timestamptz not null default now()
);

create table order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id),
  service_id uuid not null references services(id),
  quantity int not null default 1,
  unit_price_cents int not null
);

-- ─────────────────────────────────────────────
-- BOOKINGS
-- ─────────────────────────────────────────────
create table bookings (
  id uuid primary key default gen_random_uuid(),
  order_item_id uuid not null references order_items(id),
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

-- One row per coach/date/location combination that currently has a booking.
-- Enforces "only one location per day" at the DB level via unique index below.
create table daily_location_claims (
  id uuid primary key default gen_random_uuid(),
  coach_id uuid not null references coaches(id),
  claim_date date not null,
  location_id uuid not null references locations(id),
  booking_id uuid not null references bookings(id),
  unique (coach_id, claim_date)  -- <-- enforces the daily lock, race-condition safe
);
-- On booking cancellation: decide whether to delete the claim row (lock releases)
-- or keep it (lock persists). Flagged as an open question below.

-- ─────────────────────────────────────────────
-- RIDERS (per booking — supports minors/parents, shared emails)
-- ─────────────────────────────────────────────
create table riders (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references bookings(id),
  name text not null,
  email text not null,           -- no unique constraint
  phone text,
  is_minor boolean not null default false,
  parent_name text,
  parent_email text,
  is_primary boolean not null default false, -- the first rider added to a booking;
                                              -- mirrors old "first rider cannot be
                                              -- deleted" rule (enforce in app/trigger,
                                              -- see note below)
  created_at timestamptz not null default now()
);

-- Enforce capacity + primary-rider protection at write time (replaces
-- RiderManager::deleteRider's guard + the maxCapacity checks scattered
-- across admin/AJAX/self-service rider editing):
--
--   1. Before insert: count existing riders for booking_id; reject if
--      count >= services.max_riders (joined via bookings.service_id).
--   2. Before delete: reject if the target row is the booking's
--      is_primary = true rider.
--   3. On first insert for a booking: set is_primary = true.
--
-- Implement as a Postgres trigger (`enforce_rider_rules`) or in the
-- `manage-riders` Edge Function — trigger is safer since both the
-- self-service page and any future admin tool share the same guarantee.

-- ─────────────────────────────────────────────
-- EVENTS (fixed date/location/capacity signups — distinct from lessons)
-- ─────────────────────────────────────────────
-- Right-sized version of Amelia's (unused-in-production) Events subsystem:
-- one-off only (no recurring), single price/capacity (no ticket tiers),
-- no waiting list — matches how Events was actually used (a WooCommerce
-- product with fixed stock as a capacity cap), but modeled properly at
-- the DB level instead of overloading inventory count.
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
  event_id uuid not null references events(id),
  order_id uuid references orders(id),   -- payment via the same checkout/Authorize.net flow
  name text not null,
  email text not null,          -- no unique constraint, same as riders
  phone text,
  is_minor boolean not null default false,
  parent_name text,
  parent_email text,
  created_at timestamptz not null default now()
);

-- Capacity enforcement (replaces WooCommerce stock-as-capacity hack):
-- reject insert if count(event_registrations for event_id) >= events.capacity.
-- Implement as a trigger, same pattern as the rider max_riders check above.
--
-- Forms: event registrants use the SAME waiver/consent flow as lesson
-- riders (confirmed) — form_submissions is already keyed on rider_email +
-- rider_name + form_type + calendar_year, so no schema change is needed.
-- send-required-forms-email must fire for event registrations too, not
-- just lesson bookings (see Edge Functions table below).
--
-- ─────────────────────────────────────────────
-- REQUIRED FORMS (waiver, consent) — per calendar year
-- ─────────────────────────────────────────────
create table form_types (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,     -- 'waiver' | 'consent'
  name text not null
);

create table form_submissions (
  id uuid primary key default gen_random_uuid(),
  rider_email text not null,     -- keyed on email+name, not rider_id
                                  -- (a rider may re-appear across bookings/years)
  rider_name text not null,
  form_type_id uuid not null references form_types(id),
  signed_at timestamptz not null default now(),
  calendar_year int not null generated always as (extract(year from signed_at)) stored,
  signature_data jsonb not null,  -- drawn signature: stored as SVG path data or
                                   -- base64 PNG from a signature-pad component
                                   -- (e.g. signature_pad library), not typed text
  ip_address inet,
  parent_name text,              -- populated if rider was a minor at signing time
  parent_email text
);
create index on form_submissions (lower(rider_email), form_type_id, calendar_year);

-- Migration-only: seed one row per rider/form-type found to have a PDF
-- under /rider-documents/{year}/ in the old system, dated appropriately.
-- No ongoing logic needed after that one-time seed (see notes below).
```

**Form completion check** (replaces `rm_has_valid_waiver` / `rm_has_valid_consent`):

```sql
select exists (
  select 1 from form_submissions
  where lower(rider_email) = lower($1)
    and form_type_id = $2
    and calendar_year = extract(year from now())
);
```

---

## 2. Availability engine (replaces Amelia + amelia-smart-location-lock)

Since we're generating slots ourselves, the entire "15-minute grid to work around Amelia's bug" hack goes away. The real rule set, applied when computing open slots for a coach/date:

1. Generate candidate slots at the **actual desired interval** (e.g. hourly) within `coach_weekly_hours` for that day of week.
2. **Daily location lock**: if `daily_location_claims` has a row for `(coach_id, date)`, only offer slots at that row's `location_id`.
3. **Sunset − 1h cutoff**: compute sunset for the location's lat/long (a small JS/TS port of `date_sun_info`, or a lightweight sunset-calc library) and drop any slot whose end time exceeds `sunset − 1 hour`.
4. **Internal conflicts**: drop slots overlapping an existing `bookings` row for that coach (service duration + buffer_before/after).
5. **External busy (other 2 calendars)**: query Google Calendar freebusy directly for the coach's other two calendar IDs; drop slots within `duration + 2h buffer` of any busy block. (This replaces the grid-inference hack — with real freebusy access, it's a straightforward interval check.)

This logic is a good fit for a Supabase Edge Function (`get-availability`) called by the booking UI, since it needs the Google Calendar API and server-side date math.

**Decided:** on cancellation, the `daily_location_claims` row for that date/coach is deleted (or derived live from active bookings) so the day reopens to any location. Implementation: either delete the claim row in the same transaction that cancels the booking, or skip the separate table entirely and compute the day's claimed location on the fly from `bookings` where `status = 'confirmed'` — simpler, avoids a second table to keep in sync, and gives the same "release on cancel" behavior for free.

---

## 3. Edge Functions (replacing WordPress hooks/webhooks)

| Function | Replaces | Trigger |
|---|---|---|
| `get-availability` | Amelia + amelia-smart-location-lock | Booking UI slot picker |
| `create-booking` | Amelia booking creation + WooCommerce order | Checkout submit |
| `authnet-charge` | WooCommerce + Authorize.net | Checkout submit |
| `send-required-forms-email` | FluentCRM webhook (hash `764df60b…`) + Action Scheduler stagger | On order paid, once per rider (lesson bookings) **and** once per registrant (event sign-ups) |
| `submit-form` | IvyForms submission + webhook (hash `0f83fb16…`) | Waiver/Consent form submit — writes `form_submissions` directly, no round-trip to a CRM needed |
| `sync-calendar-event` | rider-manager-google-calendar.php | On booking create/update — writes enriched event (rider names, forms links) to the coach's booking calendar |
| `google-oauth-callback` | rm_direct_google_event_update's inline refresh + new one-time admin connect flow | Admin authorizes a coach's calendars via `/google-connect`; token refresh itself lives in `_shared/googleAuth.ts`, used internally by `get-availability` and `sync-calendar-event` |
| `manage-riders` | rider-manager-manage-riders.php shortcode + rm_manage_riders_load / rm_save_riders AJAX | Public self-service page — customer enters order number, can view/add/edit/remove riders post-purchase (subject to capacity + primary-rider rules above), triggers `sync-calendar-event` on save |

**Self-service rider editing** carries forward as a real route (e.g. `/manage-riders/:orderId`), not just an internal admin tool. Same link-security note as the required-forms page applies: prefer a signed/expiring token over a bare, guessable order number in the URL.

Since FluentCRM's *only* confirmed job in the current system is "send an email with a link, tagged by a webhook" for required-forms — plus one historical one-off manual campaign to Event registrants — this is a strong candidate to replace outright with a transactional email call (e.g. Resend) from `send-required-forms-email`, rather than keeping FluentCRM as an external dependency. A future one-off event announcement becomes a simple admin action (query registrants for an event, send a bulk email) rather than something requiring a CRM's automation engine.

**Decision: drop FluentCRM.** Both confirmed use cases — automated required-forms notifications and occasional manual event announcements — are covered by a direct transactional email integration plus a simple "email all registrants for this event" admin action, with no ongoing external CRM dependency.

---

## 4. Migration notes

- **Scope: full historical migration** — all past orders, bookings, and riders migrate, not just active/upcoming. This means the email-normalization and PDF-bridge steps below apply across the entire historical dataset, not just recent records.
- **Email plus-addressing**: do not carry into new schema. During migration, normalize `jane+michael@example.com` back to `jane@example.com` in imported `riders`/`customers` rows — the new schema doesn't need the workaround since email isn't a unique key.
- **PDF-bridge form completions**: one-time seed into `form_submissions` from the `/rider-documents/{year}/` PDF filenames, then discard the logic.
- **Gravity Forms / MailPoet / Newsletter tables**: confirmed dead — exclude from migration entirely unless you tell me otherwise.
- **Order numbering**: current WooCommerce order IDs are referenced in emails/calendar links already sent to customers; consider preserving them as a `legacy_order_number` column for continuity rather than starting the new `order_number` sequence at 1. This matters more now that full history is migrating — old links/emails still referencing WooCommerce order IDs should keep resolving correctly.

---

## 5. Decisions log

All four original open questions are now resolved:

1. **Daily-lock release on cancel** → release (implemented as: derive the claimed location live from active bookings, or delete the claim row on cancellation).
2. **FluentCRM scope** → confirmed sole uses are required-forms notifications + one historical manual event announcement → **drop FluentCRM**, replace with direct transactional email + a simple bulk-email admin action for event announcements.
3. **Historical migration depth** → **full history** (all past orders/bookings/riders migrate, including email-plus-addressing normalization and PDF-bridge seeding across the entire dataset, not just recent records).
4. **Signature format** → **drawn signature pad**, stored as SVG/base64 in `form_submissions.signature_data`.

Plus one new scope item surfaced along the way — **Events** (Section 1) — now designed as a right-sized version of Amelia's unused Events subsystem: one-off only, single price/capacity, no waiting list, same waiver/consent forms as lessons.

No outstanding open questions at this point — ready to move into project scaffolding.
