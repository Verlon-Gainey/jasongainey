-- Legacy migration schema: people, legacy WooCommerce order history, and the
-- legacy-form columns on form_submissions.
--
-- Background. The old dirtcraftmtb.com WordPress site holds ~80 WooCommerce
-- orders (2136–4665), Gravity Forms waivers and media consents for 2025/2026,
-- and IvyForms waivers and consents for 2026. All of it is imported by the
-- `migration/` CLI — a local Node pipeline, not an Edge Function — which is
-- the only writer of every table created here.
--
-- Three shapes of data, three different jobs:
--
--   persons            the thing the legacy site never had. WooCommerce knew
--                      buyers, Gravity/Ivy knew riders, and nothing joined
--                      them. A person is (normalized email, normalized name)
--                      — NOT email alone: households here share one address,
--                      parent and child included. That is the same identity
--                      rule the forms gate already uses (20260920012659), and
--                      it is reused verbatim rather than restated.
--
--   legacy_orders      read-only history. Deliberately NOT public.orders: the
--   legacy_order_*     usage-fee and commission reports scan `orders`, and
--                      these lessons were booked and delivered outside this
--                      system, so they must never reach those reports. There
--                      is also nothing to point order_items at — no service
--                      or package row exists for a 2025 legacy product.
--
--   form_submissions   extended, not duplicated. A legacy waiver has to
--   + legacy_form_texts satisfy has_valid_form() exactly like a new one, so it
--                      lives in the same table; the legacy_* columns record
--                      where it came from and stay null for app rows.
--
-- Everything here is deny-by-default RLS with no write policies at all: the
-- loader runs on the service role, which bypasses RLS entirely.

-- ─────────────────────────────────────────────
-- PEOPLE
-- ─────────────────────────────────────────────
-- id is supplied by the loader, not defaulted: legacy rows get a deterministic
-- uuidv5 of their canonical key, so a rerun against a fresher snapshot updates
-- the same row instead of inserting a twin. Rows created by the app pass
-- gen_random_uuid() themselves.
create table public.persons (
  id            uuid primary key,
  display_name  text not null,          -- original spelling, most recent source wins
  email         text not null,
  -- The key. Generated, so it cannot drift from display_name/email, and stored,
  -- so it can carry the unique constraint. Both normalizers are IMMUTABLE for
  -- exactly this reason.
  norm_name     text generated always as (norm_person_name(display_name)) stored,
  norm_email    text generated always as (norm_email(email)) stored,
  -- The household login that claimed this person. One auth user per email
  -- address is a Supabase invariant, so every person sharing an email can only
  -- ever be claimed by the same login — which is the intended behaviour, not a
  -- limitation: that login IS the household.
  profile_id    uuid references public.profiles(id) on delete set null,
  claimed_at    timestamptz,
  source        text not null check (source in ('legacy', 'app')),
  created_at    timestamptz not null default now(),
  constraint persons_key_unique unique (norm_email, norm_name),
  -- Same policy as form_submissions_rider_identity_not_blank: an identity that
  -- normalizes to nothing matches nobody, so it must not be storable.
  constraint persons_nonempty check (norm_email <> '' and norm_name <> '')
);
create index idx_persons_profile on public.persons (profile_id) where profile_id is not null;

comment on table public.persons is
  'One human. Keyed on (norm_email, norm_name) because households share an '
  'email address; email alone is not an identity here. profile_id is the '
  'household login that claimed this person — the loader never overwrites it.';

-- Alternate keys that resolve to an existing person: the output of a human
-- decision in migration/config/rider-merges.json (a typo on one 2025 waiver,
-- a maiden name, and so on). The pipeline never writes that file itself, and
-- there is no fuzzy matching anywhere — a near-miss is a review item, not an
-- automatic merge.
create table public.person_aliases (
  norm_email text not null,
  norm_name  text not null,
  person_id  uuid not null references public.persons(id) on delete cascade,
  reason     text not null,
  primary key (norm_email, norm_name)
);
create index idx_person_aliases_person on public.person_aliases (person_id);

-- Guardian → minor, asserted only by a minor's own form submission: the form
-- required parent name and email for a minor and forbade them for an adult,
-- so it is the one trustworthy statement of the relationship in the legacy
-- data. A shared email never implies it.
create table public.rider_guardians (
  guardian_person_id   uuid not null references public.persons(id) on delete cascade,
  minor_person_id      uuid not null references public.persons(id) on delete cascade,
  -- The latest submission asserting this pair, for provenance when a human
  -- asks why the link exists.
  source_submission_id uuid not null references public.form_submissions(id),
  primary key (guardian_person_id, minor_person_id),
  check (guardian_person_id <> minor_person_id)
);
create index idx_rider_guardians_minor on public.rider_guardians (minor_person_id);

-- ─────────────────────────────────────────────
-- LEGACY ORDER HISTORY (read-only)
-- ─────────────────────────────────────────────
-- WooCommerce ran with HPOS enabled, so these come from wp_wc_orders and
-- friends rather than wp_posts. Money arrives as decimal strings and is
-- converted to integer cents by the loader — the repo rule is that no float
-- goes near a total, and that holds for imported totals too.
create table public.legacy_orders (
  id                         uuid primary key,       -- legacyId('wc_order', <wc id>)
  -- The WooCommerce order ID, which was also the number printed for the
  -- customer: no sequential-numbering plugin was ever installed. Legacy IDs
  -- stop at 4665 and public.orders restarts at 6000 (below), so a number
  -- identifies exactly one system with a 1335-wide gap in between.
  order_number               bigint not null unique check (order_number < 6000),
  invoice_number             text,                   -- _wcpdf_invoice_number, on ~11 orders
  status                     text not null check (status in ('completed','processing','cancelled','failed','on-hold','pending')),
  created_at                 timestamptz not null,   -- wc date_created_gmt
  paid_at                    timestamptz,            -- wc_order_operational_data.date_paid_gmt
  currency                   text not null,
  total_cents                integer not null,
  tax_cents                  integer not null default 0,
  discount_cents             integer not null default 0,
  payment_method             text,
  payment_method_title       text,
  -- The only card data kept: type and last four, neither sensitive under PCI,
  -- both useful when a customer asks which card paid. Nothing else exists in
  -- the source to keep.
  authnet_charge_id          text,
  authnet_authorization_code text,
  authnet_cc_type            text,
  authnet_cc_last4           text,
  authnet_charge_captured    boolean,
  buyer_person_id            uuid references public.persons(id),
  billing_first_name text, billing_last_name text, billing_company text,
  billing_address_line1 text, billing_address_line2 text, billing_city text,
  billing_state text, billing_postal_code text, billing_country text,
  billing_email text, billing_phone text,
  customer_note              text,
  -- sha256 of the canonical extracted record. Lets a rerun tell "unchanged"
  -- from "changed since the last snapshot" without diffing every column.
  source_hash                text not null,
  imported_at                timestamptz not null default now()
);
create index idx_legacy_orders_buyer on public.legacy_orders (buyer_person_id);

comment on table public.legacy_orders is
  'WooCommerce order history, imported read-only. Deliberately separate from '
  'public.orders: the location-usage-fee and commission reports scan orders, '
  'and these lessons were sold and delivered outside this system.';

create table public.legacy_order_items (
  id               uuid primary key,                 -- legacyId('wc_order_item', <order_item_id>)
  legacy_order_id  uuid not null references public.legacy_orders(id) on delete cascade,
  wc_order_item_id bigint not null unique,
  item_type        text not null check (item_type in ('line_item','coupon','shipping','fee','tax')),
  name             text not null,                    -- order_item_name; the coupon code on a coupon line
  product_id       bigint,
  variation_id     bigint,
  quantity         integer,
  subtotal_cents   integer,
  total_cents      integer,
  tax_cents        integer,
  -- Every item meta key that does NOT start with '_' — session-duration,
  -- customer, Color, Size, and the one _tm_epo blob under _tm_epo_raw. All
  -- legacy lines are services; Color/Size are leftovers of a product template
  -- and are kept as attributes only, never interpreted.
  attributes       jsonb not null default '{}'::jsonb,

  -- Which kind of event, if this line was one. The legacy site sold both
  -- through the same WooCommerce product mechanism and never distinguished
  -- them, but the history plainly contains both:
  --
  --   internal — eight separate orders for "FOCF Special Event — 1.5 Hour
  --              Race Craft Lesson — August 8th": eight riders each buying a
  --              slot at one event Dirt Craft ran.
  --   external — two orders for "Boise Mtn Bike Festival Coaching": one
  --              agreed fee, twice, for working somebody else's festival.
  --
  -- Null means an ordinary lesson, which is most of them. The classification
  -- comes from migration/config/legacy-events.json, a file a human writes and
  -- the pipeline only reads — nothing here guesses from a product name.
  event_kind       text check (event_kind in ('internal', 'external')),
  -- The event those lines belong to, spelled once. Legacy product names carry
  -- the date, the duration and stray markup ("FOCF Special Event <br> 1.5
  -- Hour Race Craft Lesson <br>August 8th"), so grouping on the raw name
  -- would be grouping on a typo.
  event_name       text,

  -- Neither is any use without the other: a kind with no name cannot be
  -- grouped, and a name with no kind says nothing about how it was sold.
  constraint legacy_order_items_event_shape
    check ((event_kind is null) = (event_name is null)),

  -- A line is one thing or the other. A package of extra seats is not a
  -- shape the legacy site ever sold, and if one turns up it deserves a human
  -- rather than an arithmetic surprise.
  constraint legacy_order_items_extension_shape
    check (not is_rider_extension or package_lessons is null),

  -- How many lessons ONE of this line is, when the line was a package sold as
  -- a single product. The early packages were built that way — one
  -- WooCommerce product, quantity 1, with the real count buried in the title
  -- ("Custom Private Lesson - Eric - 6 lessons - $1800", "10 Lesson Bundle").
  -- Counting those lines at face value would report 13 lessons sold where 70
  -- were.
  --
  -- Null means the line is what it appears to be. As with event_kind, the
  -- value comes from a human-written rule in
  -- migration/config/legacy-packages.json and never from parsing the title:
  -- the same titles also say "10 Riders - 2 Lessons" and "4 Hours", so the
  -- first number in a title is as likely to be riders or hours as lessons.
  package_lessons  integer check (package_lessons > 0),

  -- An extra rider on a lesson that was already full, which the legacy site
  -- sold as a one-off product per occurrence ("Custom Private Lesson - Jim
  -- Brown - 4th Rider - $158", a fourth seat on a three-rider $475 lesson).
  -- The current system has a first-class shape for this — an order item
  -- carrying extends_booking_id — but that needs a booking to point at, and
  -- legacy orders deliberately create none. So the history records what the
  -- line WAS, and the figure it feeds is "seats sold", not "lessons taught":
  -- no lesson happened for this money, somebody just joined one.
  is_rider_extension boolean not null default false,

  -- What the line actually sold, which is the number any "services sold"
  -- figure has to add up. Generated, so it cannot drift from the two things
  -- it multiplies — and only for line_item rows, since a coupon or a shipping
  -- line sells no service at all.
  -- A rider extension sold no lesson at all, so it counts as none: counting
  -- it as one would inflate lessons taught by exactly the number of people
  -- who joined somebody else's.
  services_sold    integer generated always as (
    case when item_type <> 'line_item' then null
         when is_rider_extension then 0
         else coalesce(quantity, 1) * coalesce(package_lessons, 1)
    end) stored
);
create index idx_legacy_order_items_event
  on public.legacy_order_items (event_kind, event_name) where event_kind is not null;
create index idx_legacy_order_items_order on public.legacy_order_items (legacy_order_id);

comment on column public.legacy_order_items.total_cents is
  'For a coupon line this is the discount stored as a POSITIVE number '
  '(WooCommerce discount_amount), not a negative adjustment.';

-- The riders on a legacy order. Position 1 is always the buyer: the legacy
-- checkout required the person paying to be riding, and additional riders were
-- a separate repeated field (_additional_riders) that did not include them.
create table public.legacy_order_riders (
  id               uuid primary key,                 -- legacyId('wc_order_rider', '<wc id>:<position>')
  legacy_order_id  uuid not null references public.legacy_orders(id) on delete cascade,
  position         integer not null check (position >= 1),
  name             text not null,
  email            text not null,
  person_id        uuid not null references public.persons(id),
  source           text not null check (source in ('billing','additional_riders')),
  unique (legacy_order_id, position),
  -- Position 1 came from billing and nothing else did. Stated as an invariant
  -- rather than left to whichever transform writes the row today.
  check ((position = 1) = (source = 'billing')),
  -- A rider who cannot be identified cannot be matched to a waiver, so an
  -- unusable identity must not be storable — same policy as persons.
  constraint legacy_order_riders_identity_not_blank
    check (norm_email(email) <> '' and norm_person_name(name) <> '')
);
create index idx_legacy_order_riders_person on public.legacy_order_riders (person_id);
create index idx_legacy_order_riders_order on public.legacy_order_riders (legacy_order_id);

-- ─────────────────────────────────────────────
-- LEGACY FORMS
-- ─────────────────────────────────────────────
-- The wording each legacy rider agreed to, captured from the form definition
-- at extraction time. Gravity's revision table (wp_gf_form_revisions) is empty
-- for both forms, so for Gravity this is the CURRENT definition and the note
-- says so; the 2026 originals in rider-documents/ are the authoritative record
-- of what was on screen. For Ivy both forms were last edited 2026-06-09 17:14,
-- before the first entry at 2026-06-10 09:36, so the captured text is provably
-- the text every Ivy rider signed.
create table public.legacy_form_texts (
  id             uuid primary key,      -- legacyId('form_text', '<source>:<formId>:<sha256>')
  legacy_source  text not null check (legacy_source in ('gravity','ivy')),
  legacy_form_id integer not null,
  html           text not null,
  sha256         text not null,
  captured_at    timestamptz not null,
  note           text
);
create unique index idx_legacy_form_texts_key
  on public.legacy_form_texts (legacy_source, legacy_form_id, sha256);

-- form_submissions gains provenance columns and keeps everything else. A
-- legacy waiver is a waiver: it must satisfy has_valid_form() through the same
-- rider_name/rider_email/calendar_year path as a form signed today, so it goes
-- in the same table rather than a parallel one. Every column below is null on
-- an app-created row.
alter table public.form_submissions
  add column legacy_source       text check (legacy_source in ('gravity','ivy')),
  add column legacy_form_id      integer,
  add column legacy_entry_id     bigint,
  add column legacy_order_ref    text,     -- Gravity's own "Order Number" field (19/20); Ivy had none
  add column legacy_form_text_id uuid references public.legacy_form_texts(id),
  add column is_minor_inferred   boolean not null default false,
  add column pdf_source          text check (pdf_source in ('submitted','gravity_manual_download','generated_at_migration')),
  -- sha256 of the PDF bytes. A dedicated column rather than a key inside
  -- signature_data: it belongs to pdf_storage_path, which is also a column,
  -- and a retention question ("is the file we hold the file we imported?")
  -- should be answerable in SQL without digging through jsonb.
  add column pdf_sha256          text,
  add column source_hash         text,
  -- One row per legacy entry, and rerunning the loader updates it in place.
  -- Both columns are null on app rows and NULLs are distinct, so this
  -- constrains legacy rows only.
  add constraint form_submissions_legacy_unique unique (legacy_source, legacy_entry_id),
  add constraint form_submissions_legacy_complete check (
    (legacy_source is null and legacy_entry_id is null and legacy_form_id is null)
    or (legacy_source is not null and legacy_entry_id is not null
        and legacy_form_id is not null and source_hash is not null));

comment on column public.form_submissions.pdf_storage_path is
  'Path within the signed-documents storage bucket to the permanent PDF. For '
  'an app submission this is the PDF this system rendered at signing time. For '
  'a legacy row it is either the original downloaded from Gravity Forms (2026 '
  'only — no 2025 originals exist) or a PDF generated during migration from '
  'the IvyForms entry; pdf_source says which, and it is null when no PDF could '
  'be produced.';

comment on column public.form_submissions.signature_data is
  'App rows: { "image": "<data url>" }. Legacy rows: { "legacy": true, '
  '"source": "gravity"|"ivy", "rider": { "path", "sha256" } | null, "parent": '
  '{ "path", "sha256" } | null } — the images live in the signed-documents '
  'bucket, not inline, and a party who did not sign is null.';

comment on column public.form_submissions.is_minor_inferred is
  'True when the legacy minor/adult radio was missing (7 entries, April 2025) '
  'and minor status was inferred from the presence of parent fields.';

-- ─────────────────────────────────────────────
-- Invariants the legacy forms already enforced, now enforced here
-- ─────────────────────────────────────────────
-- Both legacy form engines required parent name AND email for a minor and
-- prohibited both for an adult, and "minor" means exactly "parent_name is not
-- null" throughout this system. Half-filled parent data would therefore be a
-- rider we cannot classify. Check existing rows before constraining them:
-- a violation is a fact about real data that a human has to see, not something
-- to silently allow.
do $$
declare v_bad bigint;
begin
  select count(*) into v_bad from public.form_submissions
   where not ((parent_name is null and parent_email is null)
              or (norm_person_name(parent_name) <> '' and norm_email(parent_email) <> ''));
  if v_bad > 0 then
    raise exception 'form_submissions_parent_fields: % existing row(s) have one parent field without the other. Fix the data (or decide the rule is wrong) before applying this migration.', v_bad;
  end if;
end $$;

-- NOT VALID then VALIDATE: the validating scan takes only a SHARE UPDATE
-- EXCLUSIVE lock, so adding the constraint never blocks a form submission
-- even once this table is large.
alter table public.form_submissions add constraint form_submissions_parent_fields check (
  (parent_name is null and parent_email is null)
  or (norm_person_name(parent_name) <> '' and norm_email(parent_email) <> '')) not valid;
alter table public.form_submissions validate constraint form_submissions_parent_fields;

-- The consent answer is a trigger rather than a check constraint because it
-- depends on form_types.slug, which lives in another table.
do $$
declare v_bad bigint;
begin
  select count(*) into v_bad
    from public.form_submissions fs join public.form_types ft on ft.id = fs.form_type_id
   where (ft.slug = 'consent' and fs.media_consent_approved is null)
      or (ft.slug = 'waiver'  and fs.media_consent_approved is not null);
  if v_bad > 0 then
    raise exception 'consent answer rule: % existing row(s) violate it. submit-form already writes media_consent_approved only for the consent form, so this means something else wrote these — stop and look, do not change app behaviour to match.', v_bad;
  end if;
end $$;

create or replace function enforce_form_submission_consent_answer() returns trigger
language plpgsql
as $$
declare v_slug text;
begin
  select slug into v_slug from form_types where id = new.form_type_id;
  if v_slug = 'consent' and new.media_consent_approved is null then
    raise exception 'media_consent_approved is required on a consent submission';
  end if;
  if v_slug = 'waiver' and new.media_consent_approved is not null then
    raise exception 'media_consent_approved must be null on a waiver submission';
  end if;
  return new;
end $$;

create trigger trg_form_submissions_consent_answer
  before insert or update on public.form_submissions
  for each row execute function enforce_form_submission_consent_answer();

-- ─────────────────────────────────────────────
-- Legacy rows are immutable
-- ─────────────────────────────────────────────
-- A signed waiver is a record of something a person did on a date. Nothing in
-- the app has any business editing or deleting one, and if a legacy form ever
-- appears to have CHANGED between snapshots the loader stops rather than
-- overwriting it (a human decides). The loader is the one writer allowed
-- through, and it says so explicitly with `set local app.legacy_load = 'on'`
-- inside its transaction — `set local`, so the permission cannot outlive it.
create or replace function forbid_legacy_form_submission_change() returns trigger
language plpgsql
as $$
begin
  if coalesce(current_setting('app.legacy_load', true), 'off') = 'on' then
    return case tg_op when 'DELETE' then old else new end;
  end if;
  raise exception 'form_submissions % is a legacy record (% entry %) and cannot be %',
    old.id, old.legacy_source, old.legacy_entry_id, lower(tg_op);
end $$;

create trigger trg_form_submissions_legacy_immutable
  before update or delete on public.form_submissions
  for each row when (old.legacy_source is not null)
  execute function forbid_legacy_form_submission_change();

-- ─────────────────────────────────────────────
-- ORDER NUMBERING
-- ─────────────────────────────────────────────
-- Legacy WooCommerce numbers run 2136–4665 and are printed on invoices and
-- emails customers still hold. public.orders.order_number is an identity
-- starting at 1, so without this the two ranges would collide and "order 2200"
-- would be ambiguous forever. 6000 leaves room for the numbers still being
-- issued by the legacy site until cutover.
--
-- greatest(6000, max+1) so this is safe to apply to an environment that has
-- already issued numbers of its own; it can only ever move the sequence
-- forward. On production, confirm with a human first if orders is non-empty —
-- the value is safe, but the gap it creates should be a decision, not a
-- surprise.
do $$
declare v bigint;
begin
  select greatest(6000, coalesce(max(order_number), 0) + 1) into v from public.orders;
  execute format('alter table public.orders alter column order_number restart with %s', v);
  raise notice 'orders.order_number now restarts at %', v;
end $$;

comment on column public.orders.legacy_order_number is
  'Fixed display reference, used by nonprod seeds for stable report fixtures. '
  'Legacy WooCommerce orders are stored in legacy_orders, not here.';

-- ─────────────────────────────────────────────
-- RLS
-- ─────────────────────────────────────────────
-- Deny by default, as every table in this database is. The loader runs on the
-- service role and bypasses all of it; there is no insert, update or delete
-- policy anywhere below, on purpose.
alter table public.persons             enable row level security;
alter table public.person_aliases      enable row level security;
alter table public.rider_guardians     enable row level security;
alter table public.legacy_orders       enable row level security;
alter table public.legacy_order_items  enable row level security;
alter table public.legacy_order_riders enable row level security;
alter table public.legacy_form_texts   enable row level security;

revoke all on public.persons, public.person_aliases, public.rider_guardians,
              public.legacy_orders, public.legacy_order_items,
              public.legacy_order_riders, public.legacy_form_texts
  from anon, authenticated;
grant select on public.persons, public.rider_guardians, public.legacy_orders,
                public.legacy_order_items, public.legacy_order_riders
  to authenticated;

-- A customer's own person rows, and the minors they are guardian for. Both
-- halves go through SECURITY DEFINER helpers: a policy on persons that reads
-- persons is infinite recursion, and so is a policy on legacy_orders that
-- reads legacy_order_riders whose own policy reads legacy_orders.
create or replace function is_my_person(p_person_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from persons p where p.id = p_person_id and p.profile_id = auth.uid());
$$;

-- A minor claimed by nobody is still part of the household that signed for
-- them: the guardian link is the only statement of that, and without this a
-- parent could see the link but not the child it points at.
create or replace function is_my_dependent(p_person_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from rider_guardians g
    join persons gp on gp.id = g.guardian_person_id
    where g.minor_person_id = p_person_id
      and gp.profile_id = auth.uid()
  );
$$;

create or replace function legacy_order_visible(p_order_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from legacy_orders o
    where o.id = p_order_id
      and (
        exists (select 1 from profiles pr where pr.id = auth.uid() and pr.role = 'admin')
        or (
          -- A customer sees an order that happened. cancelled/failed/pending/
          -- on-hold are admin-only: showing a customer a failed charge from
          -- 2025 with no way to act on it invites support questions about
          -- money that was never taken.
          o.status in ('completed','processing')
          and (
            exists (select 1 from persons bp where bp.id = o.buyer_person_id and bp.profile_id = auth.uid())
            or exists (
              select 1 from legacy_order_riders r
              join persons p on p.id = r.person_id
              where r.legacy_order_id = o.id and p.profile_id = auth.uid())
          )
        )
      )
  );
$$;

revoke execute on function is_my_person(uuid), is_my_dependent(uuid), legacy_order_visible(uuid) from public;
grant execute on function is_my_person(uuid), is_my_dependent(uuid), legacy_order_visible(uuid)
  to anon, authenticated, service_role;

create policy "customers read own persons" on public.persons
  for select using (
    is_my_person(id)
    or is_my_dependent(id)
    or exists (select 1 from profiles where id = auth.uid() and role = 'admin')
  );

create policy "guardians read own links" on public.rider_guardians
  for select using (
    is_my_person(guardian_person_id)
    or exists (select 1 from profiles where id = auth.uid() and role = 'admin')
  );

create policy "customers read own legacy orders" on public.legacy_orders
  for select using (legacy_order_visible(id));

create policy "legacy order items follow the order" on public.legacy_order_items
  for select using (legacy_order_visible(legacy_order_id));

create policy "legacy order riders follow the order" on public.legacy_order_riders
  for select using (legacy_order_visible(legacy_order_id));

-- person_aliases and legacy_form_texts have no customer-facing use at all:
-- an alias is an admin's merge decision, and the form text is shown through
-- the PDF, not the table. Admin-only, and no grant to authenticated above.
create policy "admins read person aliases" on public.person_aliases
  for select using (exists (select 1 from profiles where id = auth.uid() and role = 'admin'));
create policy "admins read legacy form texts" on public.legacy_form_texts
  for select using (exists (select 1 from profiles where id = auth.uid() and role = 'admin'));

-- form_submissions keeps no policies at all (0001): reads go through
-- has_valid_form() and the Edge Functions on the service role. Nothing here
-- changes that.

-- ─────────────────────────────────────────────
-- ACCOUNT CLAIMING
-- ─────────────────────────────────────────────
-- After a legacy import, a returning customer signs up with the email they
-- always used and finds their family already in the database. These two
-- functions are the whole server side of that; the UI is a separate PR.
--
-- Both require a CONFIRMED email. Without that check, signing up with someone
-- else's address — no verification needed to attempt it — would hand over
-- their waivers, their children and their order history. The confirmation is
-- the only proof that the person typing the address can receive mail at it.
create or replace function list_claimable_persons()
returns table (id uuid, display_name text)
language sql
stable
security definer
set search_path = public
as $$
  select p.id, p.display_name
  from persons p
  where p.profile_id is null
    and p.norm_email = (
      select norm_email(u.email)
      from auth.users u
      where u.id = auth.uid() and u.email_confirmed_at is not null
    )
  order by p.display_name;
$$;

comment on function list_claimable_persons() is
  'Unclaimed persons at the signed-in user''s confirmed email address. An '
  'unconfirmed or signed-out caller gets nothing: the subquery yields NULL and '
  'nothing equals NULL (norm_email is never empty — persons_nonempty).';

-- All or nothing, and deliberately uninformative when it fails: the caller
-- learns only that the set it asked for was not entirely claimable, never
-- which id was already claimed or belongs to another address.
create or replace function claim_persons(p_person_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = public
as $$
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
  return v_claimed;
end $$;

revoke execute on function list_claimable_persons() from public;
revoke execute on function claim_persons(uuid[]) from public;
grant execute on function list_claimable_persons() to authenticated;
grant execute on function claim_persons(uuid[]) to authenticated;
