-- Site settings, and the organization details that were written into the code.
--
-- The first step in making this installation something another business can
-- stand up for itself: the values that said "Dirt Craft MTB" in code move
-- into the database, where an admin page sets them.
--
--   site_settings   One row for the whole installation: the site's name, who
--                   its email comes from, its social links, and the timezone a
--                   new organization starts in. Site admins edit it.
--
--   organizations   Each organization gets a timezone, a public contact
--                   address, a reply-to address and an email sign-off. Its
--                   legal name and mailing address are the existing
--                   billing_name and billing_address_lines, which until now
--                   only the commission invoices read.
--
-- Timezones now fall back coach → organization → site. Until now every
-- organization was assumed to be in Pacific time: the year a signed form
-- counts for, the day a check payment was received, and the default for a new
-- coach or commission plan were all 'America/Los_Angeles' in code. Each now
-- uses the organization's own timezone. Every existing organization is given
-- Pacific, so nothing changes for them until an admin says otherwise.
--
-- Dirt Craft MTB's values are carried over below, from the constants the code
-- used, so this site sends and shows exactly what it did. A fresh installation
-- has no Dirt Craft MTB and gets none of them; it is set up from the admin
-- pages instead.

-- ─────────────────────────────────────────────
-- Shapes
-- ─────────────────────────────────────────────

-- One address, the same rule as EMAIL_PATTERN in _shared/emailAddress.ts.
create or replace function is_email_address(p_value text)
returns boolean
language sql
immutable
as $$
  select p_value ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$';
$$;

-- The platforms the footer has an icon for. Adding one means adding its icon
-- in src/lib/socialLinks.tsx too.
create or replace function social_platforms()
returns text[]
language sql
immutable
as $$
  select array['instagram', 'facebook', 'youtube', 'tiktok', 'strava', 'x', 'linkedin'];
$$;

-- An array of { platform, url }, in the order the footer shows them: a known
-- platform, at most once, and an https address.
create or replace function social_links_are_valid(p_links jsonb)
returns boolean
language plpgsql
immutable
as $$
declare
  v_link jsonb;
  v_seen text[] := '{}';
begin
  if jsonb_typeof(p_links) is distinct from 'array' then
    return false;
  end if;
  for v_link in select value from jsonb_array_elements(p_links) loop
    if jsonb_typeof(v_link) <> 'object' then return false; end if;
    if exists (select 1 from jsonb_object_keys(v_link) k where k not in ('platform', 'url')) then return false; end if;
    if jsonb_typeof(v_link -> 'platform') is distinct from 'string'
       or not ((v_link ->> 'platform') = any (social_platforms()))
       or (v_link ->> 'platform') = any (v_seen) then
      return false;
    end if;
    if jsonb_typeof(v_link -> 'url') is distinct from 'string'
       or (v_link ->> 'url') !~ '^https://[^\s/]+\.[^\s]+$' then
      return false;
    end if;
    v_seen := v_seen || (v_link ->> 'platform');
  end loop;
  return true;
end;
$$;

-- ─────────────────────────────────────────────
-- Site settings
-- ─────────────────────────────────────────────

create table site_settings (
  -- Exactly one row: the key can only be true.
  id                 boolean primary key default true constraint site_settings_one_row check (id),
  site_name          text not null check (btrim(site_name) <> ''),
  -- Who the site's email comes from. Null until set: sending then fails, and
  -- says why in the audit log, rather than going out from a made-up address.
  email_from_name    text check (email_from_name is null or (btrim(email_from_name) <> '' and email_from_name !~ '[<>"\r\n]')),
  email_from_address text check (email_from_address is null or is_email_address(email_from_address)),
  social_links       jsonb not null default '[]' check (social_links_are_valid(social_links)),
  default_timezone   text not null check (now() at time zone default_timezone is not null),
  updated_at         timestamptz not null default now(),
  updated_by         uuid references auth.users(id) on delete set null
);

comment on table site_settings is
  'Settings for the whole installation, one row. Site admins edit it on the '
  'Site Settings page (manage-site-settings).';
comment on column site_settings.site_name is
  'The site''s name: in email subjects, payment descriptions and the footer.';
comment on column site_settings.email_from_address is
  'The From address of every email the site sends. Its domain must be verified '
  'with Resend; manage-site-settings checks that when it is saved.';
comment on column site_settings.social_links is
  'The footer''s social links, in order: [{ platform, url }]. Platforms are '
  'social_platforms().';
comment on column site_settings.default_timezone is
  'The timezone a new organization starts in.';

alter table site_settings enable row level security;
-- No insert or delete, even for the service role: the one row is created here
-- and there must never be zero or two.
grant select, update on site_settings to service_role;

-- A fresh installation starts in UTC, which is visibly wrong rather than
-- plausibly wrong until someone sets it. An existing one has run on Pacific
-- time all along.
insert into site_settings (site_name, default_timezone)
select coalesce((select name from organizations where is_site_organization), 'New site'),
       case when exists (select 1 from organizations) then 'America/Los_Angeles' else 'UTC' end;

-- What the public site reads: nothing about who email comes from.
create view site_settings_public as
  select site_name, social_links, default_timezone
    from site_settings;

grant select on site_settings_public to anon, authenticated, service_role;

-- ─────────────────────────────────────────────
-- Organizations
-- ─────────────────────────────────────────────

alter table organizations
  add column timezone       text,
  add column contact_email  text check (contact_email is null or is_email_address(contact_email)),
  add column reply_to_email text check (reply_to_email is null or is_email_address(reply_to_email)),
  add column email_signoff  text check (email_signoff is null or btrim(email_signoff) <> '');

-- What the code assumed for every organization until now.
update organizations set timezone = 'America/Los_Angeles';

alter table organizations
  alter column timezone set not null,
  add constraint organizations_timezone_valid check (now() at time zone timezone is not null);

comment on column organizations.timezone is
  'Where the organization works. The default for its new coaches and commission '
  'plans, the year its signed forms count for, and the day its check payments '
  'were received are all read in it. A new organization starts in '
  'site_settings.default_timezone.';
comment on column organizations.contact_email is
  'The address customers are told to write to: the footer (for the site '
  'organization), checkout, and the organization''s policies.';
comment on column organizations.reply_to_email is
  'Where replies to the organization''s email go. Null: no Reply-To, so a reply '
  'goes to the site''s From address.';
comment on column organizations.email_signoff is
  'How the organization''s email to customers ends, e.g. "Best regards,\nJason". '
  'Null: "Best regards," and the organization''s name.';
comment on column organizations.billing_name is
  'The organization''s legal name: on its policies, its invoices'' Bill To '
  'block, and (for the site organization) the footer. Falls back to '
  'organizations.name when not set.';
comment on column organizations.billing_address_lines is
  'The organization''s mailing address, in display order: its policies, its '
  'invoices'' Bill To block, and (for the site organization) the footer.';

create or replace function set_organization_timezone()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.timezone is null then
    new.timezone := (select default_timezone from site_settings);
  end if;
  return new;
end;
$$;

create trigger organizations_start_in_the_site_timezone
  before insert on organizations
  for each row execute function set_organization_timezone();

-- Columns are appended: create or replace view cannot reorder them.
create or replace view organizations_public as
  select id, name, booking_max_advance_days, booking_min_notice_hours,
         booking_slot_interval_minutes, cancellation_cutoff_hours,
         checkout_message, package_validity_days, is_site_organization,
         timezone, contact_email, billing_name as legal_name,
         billing_address_lines as mailing_address_lines
    from organizations;

-- ─────────────────────────────────────────────
-- New coaches and commission plans start in their organization's timezone
-- ─────────────────────────────────────────────
-- The column defaults were Pacific. A default cannot look anything up, so a
-- trigger fills the gap instead; NOT NULL is checked after it runs.

alter table coaches alter column timezone drop default;
alter table commission_plans alter column timezone drop default;

create or replace function set_timezone_from_organization()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.timezone is null then
    new.timezone := coalesce(
      (select timezone from organizations where id = new.organization_id),
      (select default_timezone from site_settings)
    );
  end if;
  return new;
end;
$$;

create trigger coaches_start_in_their_organization_timezone
  before insert on coaches
  for each row execute function set_timezone_from_organization();

-- A global plan (no organization) starts in the site's timezone.
create trigger commission_plans_start_in_their_organization_timezone
  before insert on commission_plans
  for each row execute function set_timezone_from_organization();

-- ─────────────────────────────────────────────
-- The year a signed form counts for, in its organization's timezone
-- ─────────────────────────────────────────────
-- A form is signed for an organization, so its year is read on that
-- organization's clock. formsCalendarYear in _shared/formsStatus.ts reads a
-- lesson's year the same way; the two must agree or a lesson and a signature
-- at the same instant fall in different years. Rows already stamped keep
-- their year: every organization is in Pacific today, which is what they were
-- stamped in.

create or replace function form_type_timezone(p_form_type_id uuid)
returns text
language sql
stable
set search_path = public
as $$
  select coalesce(
    (select o.timezone from form_types ft join organizations o on o.id = ft.organization_id
      where ft.id = p_form_type_id),
    (select default_timezone from site_settings)
  );
$$;

revoke execute on function form_type_timezone(uuid) from public, anon, authenticated;
grant execute on function form_type_timezone(uuid) to service_role;

create or replace function set_form_submission_calendar_year()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.calendar_year := extract(year from new.signed_at at time zone form_type_timezone(new.form_type_id))::int;
  return new;
end;
$$;

create or replace function has_valid_form(
  p_name text, p_email text, p_form_slug text, p_organization_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  with target as (select resolve_person_key(p_name, p_email) as person_id),
       this_year as (
         select extract(year from now() at time zone coalesce(
           (select timezone from organizations where id = p_organization_id),
           (select default_timezone from site_settings)
         ))::int as year
       )
  select norm_email(p_email) <> ''
     and norm_person_name(p_name) <> ''
     and p_organization_id is not null
     and (
       -- The rule as it has always been: this exact identity signed.
       exists (
         select 1 from form_submissions fs
         join form_types ft on ft.id = fs.form_type_id
         where norm_email(fs.rider_email) = norm_email(p_email)
           and norm_person_name(fs.rider_name) = norm_person_name(p_name)
           and ft.slug = p_form_slug
           and ft.organization_id = p_organization_id
           and fs.calendar_year = (select year from this_year)
       )
       -- Or somebody with authority has said another identity is the same
       -- person, and THAT identity signed.
       or exists (
         select 1 from form_submissions fs
         join form_types ft on ft.id = fs.form_type_id
         where ft.slug = p_form_slug
           and ft.organization_id = p_organization_id
           and fs.calendar_year = (select year from this_year)
           and (select person_id from target) is not null
           and resolve_person_key(fs.rider_name, fs.rider_email) = (select person_id from target)
       )
     );
$$;

-- ─────────────────────────────────────────────
-- The day a check was received, in the order's timezone
-- ─────────────────────────────────────────────

-- The timezone an order's days are counted in: its first lesson's coach, as
-- manage-orders has always counted them; otherwise the organization of its
-- event or package; otherwise the site's.
create or replace function order_timezone(p_order_id uuid)
returns text
language sql
stable
set search_path = public
as $$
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
    (select default_timezone from site_settings)
  );
$$;

revoke execute on function order_timezone(uuid) from public, anon, authenticated;
grant execute on function order_timezone(uuid) to service_role;

create or replace function record_check_payment(p_order_id uuid, p_check_number text, p_amount_cents integer, p_received_on date, p_recorded_by uuid, p_recorded_by_name text)
returns check_payments
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order orders%rowtype;
  v_row check_payments%rowtype;
begin
  select * into v_order from orders where id = p_order_id for update;
  if not found then
    raise exception 'Order not found' using errcode = 'P0002';
  end if;
  if v_order.payment_provider is distinct from 'check' then
    raise exception 'This order wasn''t paid by check.' using errcode = '22023';
  end if;
  if v_order.status <> 'pending' then
    raise exception 'Only an unpaid check order can be marked paid.' using errcode = '22023';
  end if;
  if p_amount_cents is null or p_amount_cents < 0 then
    raise exception 'The check amount can''t be negative.' using errcode = '22023';
  end if;
  if p_received_on is null then
    raise exception 'Enter the day the check was received.' using errcode = '22023';
  end if;

  insert into check_payments (order_id, check_number, amount_cents, received_on, recorded_by, recorded_by_name)
  values (p_order_id, nullif(trim(coalesce(p_check_number, '')), ''), p_amount_cents, p_received_on, p_recorded_by, p_recorded_by_name)
  on conflict (order_id) do update
    set check_number = excluded.check_number,
        amount_cents = excluded.amount_cents,
        received_on = excluded.received_on,
        recorded_by = excluded.recorded_by,
        recorded_by_name = excluded.recorded_by_name,
        recorded_at = now()
  returning * into v_row;

  update orders
  set status = 'paid',
      paid_at = (p_received_on::timestamp at time zone order_timezone(p_order_id))
  where id = p_order_id;
  return v_row;
end;
$$;

-- ─────────────────────────────────────────────
-- Dirt Craft MTB's values, from the code that used to hold them
-- ─────────────────────────────────────────────
-- Only where Dirt Craft MTB exists, and only into empty fields: an installation
-- that has already set something keeps it. supabase/seeds/common carries the
-- same values for a database built from scratch.

update site_settings
   set email_from_name = coalesce(email_from_name, 'Dirt Craft MTB'),
       email_from_address = coalesce(email_from_address, 'bookings@dirtcraftmtb.com'),
       social_links = case when social_links = '[]'::jsonb then '[
         {"platform": "instagram", "url": "https://www.instagram.com/dirtcraftmtb"},
         {"platform": "facebook", "url": "https://www.facebook.com/share/16Es8eQzJv/"},
         {"platform": "youtube", "url": "https://youtube.com/@dirtcraftmtbcoaching"}
       ]'::jsonb else social_links end
 where exists (select 1 from organizations where id = '4b1e6a3a-2f5a-4b8b-9a7a-6b1c9d2e3f4a');

update organizations
   set contact_email = coalesce(contact_email, 'info@dirtcraftmtb.com'),
       email_signoff = coalesce(email_signoff, E'Best regards,\nJason'),
       billing_name = coalesce(billing_name, 'Dirt Craft MTB LLC'),
       billing_address_lines = case when billing_address_lines = '{}'
                                    then array['100 N Howard St. STE R', 'Spokane, WA 99201']
                                    else billing_address_lines end
 where id = '4b1e6a3a-2f5a-4b8b-9a7a-6b1c9d2e3f4a';
