# Platform notes (inherited from dirtcraftmtb-app)

> Development notes for the shared platform, written while building Dirt Craft MTB's site. They
> describe the code this repo was copied from; Dirt Craft-specific details (its coaches, lessons,
> locations, seeds) do not apply here.

## Original title: DirtCraft MTB — Supabase / Vite / React rebuild

Scaffold generated from the architecture design in `docs/schema-design.md`,
based on a full read-through of the WordPress site's database export and
custom plugins (`rider-manager`, `amelia-smart-location-lock`,
`ivy-url-prefill-adapter`).

## Structure

```
supabase/
  migrations/0001_init.sql   — full schema: coaches, locations, services,
                                bookings, riders, events, form_submissions,
                                RLS policies, and the DB triggers that
                                enforce capacity + primary-rider protection
  functions/                 — one Edge Function per backend responsibility
    get-availability/        — the booking availability engine (location
                                lock, sunset cutoff, external-calendar buffer)
    create-booking/
    authnet-charge/          — Authorize.net integration (needs real mode
                                confirmed: Accept.js vs Accept Hosted vs AIM)
    send-required-forms-email/  — replaces FluentCRM (dropped, see decisions
                                   log in schema-design.md §5)
    submit-form/              — replaces IvyForms + its FluentCRM webhook
    sync-calendar-event/       — enriches the coach's Google Calendar event
    google-oauth-callback/
    manage-riders/             — public self-service rider editing
    register-event/            — new: Events feature (right-sized from
                                  Amelia's unused Events subsystem)
src/
  pages/                     — one route per page in the site's public IA
  components/SignaturePad.tsx
  lib/supabaseClient.ts
  lib/bookingCart.ts         — replaces PHP $_SESSION staging in the
                                multi-step booking flow
```

## What's implemented vs. stubbed

Real logic: the full DB schema and triggers, the availability engine's
slot-generation and filtering rules, the booking/checkout/forms data flow
end to end, and the Events feature.

Stubbed with `TODO` comments — needs real credentials/decisions before
production use:
- Full admin panel / customer "my orders" dashboard (the `profiles.role`
  foundation and the one-off `/google-connect` magic-link page exist,
  but there's no general admin UI or customer account dashboard yet)
- Visual design (this scaffold is functional, not styled — see
  `frontend-design` notes for the next pass)

## Waiver & consent legal text (resolved)

**Known bug, fixed in migration `0004`**: the status check on
`/required-forms` always showed "Complete Now" even for a genuinely
completed submission. Cause: `has_valid_form` queried `form_submissions`
(RLS-protected, no anon-read policy by design) but was a plain SQL
function running with the *calling* user's permissions — called directly
from the browser with the anon key, its internal query got silently
blocked by RLS and always returned false. Fixed with `SECURITY DEFINER`,
which still only ever exposes a boolean, never raw row data.

Both forms ported verbatim from the live IvyForms HTML — text, field
structure, and minor-path behavior all confirmed against the actual site,
not assumed:

- The wording is in the database, not the code — see "Editable form text"
  below. `src/components/FormDocument.tsx` renders it.
- `src/pages/RequiredForms.tsx` renders both, handling their genuine
  structural differences rather than treating them as the same shape:
  - **Waiver**: single acknowledgment checkbox, no separate decision
  - **Consent**: no checkbox at all — instead an explicit approve/decline
    radio ("approval is NOT required to attend lessons"), whose choice is
    stored on `form_submissions.media_consent_approved`. Declining still
    counts as a completed submission for the yearly requirement.
  - Field label wording differs slightly between the two ("Rider Name" vs
    "Rider Full name", "years old" vs "years of age") — preserved exactly
    rather than unified, since these are legally-facing labels
  - Both: a conditional Parent/Guardian Name+Email pair on the minor path,
    and the signature relabels "Rider Signature" → "Parent Signature"
    accordingly (confirmed for the waiver; assumed for consent's adult path
    since that snapshot wasn't captured, but the two forms use an identical
    age-radio component)

## Permanent signed-document PDFs (resolved)

`form_submissions` previously only stored structured fields (name, email,
signature image, timestamp, form type) — never the actual legal text that
was on screen at signing time. If that text is ever edited later, there'd
be no way to reconstruct what a given person actually agreed to. Fixed:

- `_shared/generateSignedDocumentPdf.ts` — renders a real PDF (title, full
  legal text with proper word-wrapping, rider/parent info, IP address,
  consent approve/decline, and the embedded signature image) using
  `pdf-lib` (pure TS, no native deps — a real requirement in a Deno Edge
  Function, since a headless-browser approach isn't viable here)
- `submit-form` generates and uploads this PDF to a new private Storage
  bucket (`signed-documents`, migration `0003`) immediately after every
  submission, then links it back via `form_submissions.pdf_storage_path`.
  Generation is best-effort — a PDF failure doesn't block the person's
  submission or booking, but does leave `pdf_storage_path` null, which
  **needs monitoring/alerting in production** since a signed form with no
  archival PDF defeats the point of this feature
- `get-form-pdf` — admin-only retrieval, returns a short-lived (10 min)
  signed URL rather than a permanent public link, since these are private
  legal documents containing PII
- The PDF's legal text is read from the signed `form_versions` row, not
  from code (see "Editable form text" below). It used to be a hand-synced
  copy under `_shared/legalText/`, because an Edge Function can't import
  from `src/`.

## Editable form text

Migration `20260926163921_required_form_text_versions` moved the waiver and
consent wording into the database so org admins can edit it at
`/required-forms-text` (dashboard → Organization → Required Forms):

- `form_templates` — one row per form, with `<<org name>>` where the
  organization's name goes. A new organization's forms are generated from
  it automatically; org admins can also "Start from template". Site admins
  edit the templates on the same page.
- `form_versions` — each organization's published text, immutable.
  Publishing adds the next version; the highest is the one riders sign
  (`current_form_texts` is the public read-only view).
- `form_submissions.form_version_id` — the version signed. Required for
  every new app submission, and it must be the current version. Rows signed
  before the migration keep a null (their PDF is the record); legacy rows
  use `legacy_form_text_id`.
- A site admin's page shows the organization chosen at the top of the admin
  dashboard (handed over as `?org=`), like Forms QR Codes.
- Publishing a new version doesn't make riders who already signed this year
  sign again.

**New function added — remember `config.toml` is locally-managed** (see
"Applying a new zip download" below): add this manually to your working
copy rather than expecting a bulk sync to bring it in:
```toml
[functions.get-form-pdf]
verify_jwt = false
```

## Sunset calculation (resolved)

`supabase/functions/_shared/sunset.ts` implements the standard low-precision
solar-position formulas (the same public-domain astronomy math behind most
sunrise/sunset libraries) — no external API, no cost, accurate to within
about a minute. `get-availability` uses it directly to enforce the
sunset-minus-1-hour cutoff per location.

## Google Calendar (resolved, self-service as of migration 0009)

Real freebusy queries and calendar event sync are implemented:

- `supabase/functions/_shared/googleAuth.ts` — token refresh, one-time code
  exchange, and the freebusy query call
- `supabase/functions/google-oauth-callback/` — completes the OAuth
  handshake and stores the refresh token on `coaches.google_refresh_token`
- `supabase/functions/list-google-calendars/` + `set-coach-calendars/` —
  after connecting, the coach's REAL Google Calendar list is fetched and
  presented as an actual picker, letting them choose which calendar is
  the primary (booking) one and which others are freebusy-only. Previously
  those two fields only ever got set via hardcoded seed data — there was
  no way to actually choose them after connecting, a real gap
- `src/pages/GoogleConnect.tsx` (`/google-connect`, not linked from the
  public nav) — where a coach or admin signs in via magic link and
  authorizes calendar access
- `get-availability` and `sync-calendar-event` both use the stored refresh
  token; if a coach hasn't connected yet, they degrade gracefully (no
  external conflicts assumed / calendar sync skipped) rather than failing
  bookings outright

**Self-service, not admin-only**: originally every coach's calendar had to
be connected by a single admin — feedback correctly pointed out this
doesn't match how the original Amelia-based site worked (each provider
authenticated their own account) and shouldn't be centralized. Now:
`profiles.coach_id` (migration `0009`) links a login directly to one
specific coach, and `google-oauth-callback` enforces — server-side, not
just in the UI — that a coach-role login can only ever connect **their
own** calendar (`profiles.coach_id` must match the `coach_id` in the
request). Admin still can connect on behalf of any coach, for a coach
who'd rather not do the OAuth flow themselves; that path just isn't the
only one now.

**Bootstrapping a coach's self-service account** (same manual pattern as
bootstrapping an admin — no self-serve signup flow exists):
1. The coach signs in once via `/google-connect`'s magic link, using their
   own email — this creates their `auth.users` row.
2. Find their `auth.users.id` in Studio's Authentication → Users tab.
3. Run in SQL Editor:
   ```sql
   insert into profiles (id, role, coach_id)
   values ('<their auth.users id>', 'coach', '<their row in coaches>');
   ```
4. They can now sign back in at `/google-connect` and see only their own
   "Connect calendars for [name]" button.

**Choosing the actual calendars** (new): once connected — either freshly
via OAuth or by clicking "Choose calendars" next to an already-connected
coach — a picker shows every calendar the coach's Google account has
access to. One radio selection sets the primary/booking calendar; any
number of checkboxes set the freebusy-only ones (the primary calendar is
excluded from that list automatically, since its own busy state is
already tracked directly through this app's `bookings` table — including
it in the freebusy check too would just mean checking it against itself).
`set-coach-calendars` enforces the same admin-or-self authorization as
`google-oauth-callback`.

**New functions need manual `config.toml` additions** (locally-managed,
same as every other function so far):
```toml
[functions.list-google-calendars]
verify_jwt = false

[functions.set-coach-calendars]
verify_jwt = false
```

**Deploy** — both are new functions, no schema change this time:
```bash
npx supabase functions deploy list-google-calendars
npx supabase functions deploy set-coach-calendars
```

**Needed before this works end to end**: a Google Cloud project with the
Calendar API enabled and OAuth consent screen configured, then set these as
Supabase Edge Function secrets (`supabase secrets set …`, not in `.env`
since they're server-side only):
```
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_OAUTH_REDIRECT_URI=https://v2.dirtcraftmtb.com/google-connect
SITE_URL=https://v2.dirtcraftmtb.com
```
Then visit `/google-connect` (as the coach themselves, or as an admin) and
connect each coach's calendars (the booking calendar + the two others used
only for freebusy).

## Visual design (first pass applied)

Real brand tokens applied, based on Elementor's Global Colors/Fonts panel
(exact values, not guessed):

- **Colors** (`tailwind.config.js` → `theme.colors.brand`): black primary,
  white text, `#C08D1D` gold as the one accent, cream/tan secondary tones
  (`#EDE0D4`, `#DDD4CC`, `#A48971`) for contrast sections
- **Type**: Mohave (Google Font, extra-bold/black weights) for every
  heading, Roboto for body — loaded via `index.html`
- Applied so far: nav, footer, policy-link bar (all in `App.tsx`), and the
  full Home page

**Crafts pages — layout corrected against real screenshots (twice)**:
Dirt Craft (the parent) and its 4 children (Ride/Trail/Race/Coach) turned
out to be genuinely different layouts, not the same template:
- **Dirt Craft** (standalone, `DirtCraft.tsx` — does NOT use
  `CraftPageCard`): logo+title paired inline, ends with a 4-card gallery
  linking to each child craft plus a Home/Book Now button bar (Home uses a
  plain up-arrow icon, Book Now the circled arrow — see
  `components/icons.tsx`)
- **Ride/Trail/Race/Coach Craft** (`CraftPageCard.tsx`, shared): logo sits
  alone top-left, title separately, a single portrait photo below the
  header, quote below that photo — corrected from an earlier version that
  paired logo+title inline with no separate photo, which was wrong
- The bottom of the 4 child pages is now also confirmed, and corrected once
  more after initial feedback: `CraftPageCard` takes optional
  `previousCraft`/`nextCraft` props, rendering (in order) previous sibling
  ← → Dirt Craft ↑ (parent, always) → next sibling → → Book Now (circled
  →). Ride Craft has no previous, Coach Craft has no next. **Only Book
  Now's arrow is circled** — every other directional arrow (prev/parent/
  next) is plain, per confirmed feedback; my first pass wrongly circled
  the "next" arrow too.
- **Cascading nav menus** (`components/NavDropdown.tsx`): real click-to-open
  dropdowns for Crafts (5 items), Forms (3 items), and Policies (3 items),
  in both the header and footer nav, backed by a shared `lib/navItems.ts`
  so the navs stay in sync. Closes on outside click, Escape, or item click.
  Forms' own click still goes to the existing name/email → status-check
  flow (`/required-forms`, via the "Required Forms" item); Waiver and
  Consent jump directly into that specific form via `?form=waiver` /
  `?form=consent`, skipping the status check, with name/email
  intentionally left blank rather than prefilled from anywhere.

**Deliberately not yet applied**: the 3 Policy pages, About, booking flow,
forms, checkout — still on the old plain black/white styling. The 5 Crafts
pages ARE now done, confirmed against a real screenshot of the live Dirt
Craft page — this revealed a layout pattern the color/font panel alone
didn't show: every Crafts page sits inside a gold-bordered card on black,
with the logo repeated beside the title (see `CraftPageCard.tsx`, shared
across all 5 rather than duplicated). The hero headline's exact typography
(Cardo 700, 72px, 2px white text-stroke over a near-transparent fill) was
confirmed against the live widget's own CSS — corrected from an earlier
guess (Playfair Display) that turned out wrong. The "Welcome to Dirt Craft
MTB", "Collaboration over Competition", and final CTA sections on Home,
plus the entire footer, were also corrected against real screenshots — same
image+Cardo-headline pattern throughout Home; the footer turned out to be a
gold "Supported By" band with real sponsor LOGO images (now the partners'
actual files, not text), a 3-column info
section with icon badges, and a full nav bar repeated at the very bottom.
Real imagery is now self-hosted in `src/assets/images` (imported through
`src/lib/images.ts`): originals pulled from the live WordPress media
library, resized and converted to WebP, and placed where the live site
uses them — Home, the Crafts pages, the footer logos, the header logo,
and the lesson thumbnail in cart/checkout. Home's hero plays the live
site's `Bike-Check-Intro.mp4` as a muted background loop, re-encoded
silent at 720p (VP9 WebM ~3.6 MB plus an H.264 MP4 ~4.9 MB for Safari)
from the ~30 MB original, which exceeded Cloudflare's 25 MB static-asset
limit. Still to do: the policy page banners. The About page has been rebuilt against the live
page (hero, photo headings, and Freehub Magazine's "Never Grow Up" film
embedded, using the Permanent Marker / Libre Baskerville title lockup).

Ported from the live site (`https://dev.dirtcraftmtb.com`) via direct fetch —
Home, About, the five Crafts pages (Dirt/Ride/Trail/Race/Coach), and the
three Policy pages (Terms, Privacy, Cancellation). The footer (sponsor
logos, socials, contact info) is centralized in `SiteFooter.tsx` instead of
duplicated per page the way the WordPress source does it.

**Two things this surfaced that need a decision, not just content:**

1. **Lesson expiration** (Terms §3): purchased lessons/packages expire
   1 year from purchase date if unused, non-refundable after. Not yet
   implemented anywhere in the schema — needs an `expires_at` check on
   orders/order_items before this rule can actually be enforced.
2. **Cancellation Policy** page is the real source of truth for the
   cancel/reschedule feature deferred earlier: 24h notice cutoff, no cash
   refunds (lesson credit instead), 60-day credit expiration, no-show
   forfeits the credit entirely, weather/instructor-initiated cancellations
   reschedule free at staff discretion. Use this page's exact rules when
   that feature gets built rather than re-deriving them.

**One correction made during porting**: the live Privacy Policy states
payments are processed by "Stripe or PayPal" — confirmed incorrect against
the database export (the real processor is Authorize.net) — corrected in
`PrivacyPolicy.tsx` rather than ported verbatim, since it's a legal
document. Flag if the original wording should be restored for some reason.

**New feature surfaced, not yet designed**: a "custom private lesson" flow
— an unlisted, admin-shared purchase link for a bespoke lesson
package/price, invisible to the general public and not tied to the
standard service catalog. No schema or Edge Function exists for this yet;
needs the same kind of design pass as cancel/reschedule (how an admin
creates one, what makes the link unguessable, one-time vs. reusable).

The current production site's WooCommerce checkout loads
`js.authorize.net/v1/Accept.js` (confirmed from the database export) via a
plugin called "Secure Gateway for Authorize.net and WooCommerce" — so
**Accept.js is the confirmed, already-proven integration mode**, not a
choice to be made. Implemented end to end:

- `src/lib/acceptJs.ts` — loads the Accept.js script for the charging
  organization's environment (sandbox or production) and tokenizes card data
  client-side with that organization's API login ID and public client key
  (entered on the Payment Methods admin page, stored in
  `organization_payment_methods`) into an opaque `dataDescriptor`/`dataValue` pair
- `src/components/CardFields.tsx` — reusable card input component, used by
  both `Checkout.tsx` (lesson bookings) and `EventDetail.tsx` (event
  registration)
- `supabase/functions/authnet-charge/` — takes only the opaque token, never
  raw card data, and calls Authorize.net's `createTransactionRequest` API

Card numbers never reach our own server at any point — only the tokenized
opaque data does — which keeps this in the simplest PCI compliance tier
(SAQ A), same as the current production setup.

**Still needed before going live**: real API Login ID / Transaction Key
(server-side) and Public Client Key (client-side) from the Authorize.net
Merchant Interface, and a decision on when to flip `VITE_AUTHNET_ENV` and
`AUTHNET_ENDPOINT` from sandbox to production together (they must match, or
tokens will be rejected).

## Access control

- **Waiver/consent forms are public and ungated** — reachable from the site
  nav, completable by anyone with or without a booking. `name`/`email` in
  the emailed link are prefill convenience only (same role the old
  `ivy-url-prefill-adapter` served), never an access token.
- **Accounts & roles**: a `profiles` table ties a Supabase Auth user to a
  `role` (`customer` or `admin`) — admin is just a role value on the same
  mechanism customers use, not a separate system. `orders.profile_id` is
  nullable, so **guest checkout remains fully supported** — creating an
  account is optional, not required to purchase.
- **manage-riders** recognizes three tiers, in order: admin (any order) →
  logged-in customer viewing their own linked order (no email needed) →
  guest (order number + email, both must match). All failure paths return
  the same generic error so a wrong guess doesn't reveal which check failed.
- Once accounts exist, RLS policies on `orders`/`bookings`/`riders` let a
  customer read their own data directly (`profile_id = auth.uid()`) —
  meaningful now that real user sessions exist, versus everything routing
  through the service role as it does today for guest-only flows.

**Not yet built** — foundation is in place, UI and remaining logic are next
steps whenever you're ready:
- Login/signup UI (Supabase Auth has the pieces; no page wired up yet)
- A customer "my orders" dashboard using the new RLS-backed reads
- Cancel/reschedule flows — genuinely new functionality (Amelia never
  exposed self-service cancel/reschedule), needs its own policy questions
  (cutoff windows, refund handling, whether the daily-location-lock release
  logic needs to fire on reschedule too)
- Linking a newly created account to that person's past guest orders by
  matching email

## Booking flow: riding mode + rider cap (new)

`BookingFlow.tsx`'s buyer/rider step now starts with a required radio:
"I'll be riding" vs. "I'm buying for someone else."

- **"I'll be riding"** — the buyer's own name/email/phone become Rider 1
  automatically, kept in sync live as they type. Rider 1 is intentionally
  not shown as a separate editable block in this mode — there'd be nothing
  to edit that isn't already captured by the buyer fields above it.
- **"I'm buying for someone else"** — Rider 1 starts blank and must be
  filled in explicitly, separate from the buyer's own info. Switching
  between modes resets Rider 1 accordingly each time, so a leftover copy
  of the buyer's info can't accidentally get submitted as if it belonged
  to someone else.
- **Rider count is now actually capped** at the selected service's
  `max_riders` — previously "+ Add another rider" had no limit in the UI
  at all (the database trigger already enforced it server-side, but
  nothing stopped someone from filling out a 4th rider's info only to
  have the whole submission rejected at checkout). The button disappears
  once the cap is reached, with a running "X of Y max" count shown above
  the rider list.

**Real pricing bug fixed in the same pass**: service prices are flat group
prices (e.g. $349 for up to 3 riders on "MTB Private Lesson"), not
per-rider — `Checkout.tsx` was multiplying `price_cents` by rider count,
overcharging every group booking with more than one rider.
`create-booking` had the same assumption baked into the database write
too: `order_items.unit_price_cents` was computed as `total / rider count`
with `quantity = rider count`, which only holds if `unit_price × quantity
= total` — an identity that silently broke the moment a booking had more
than one rider. Fixed: one lesson booked = one line item
(`quantity = 1`, `unit_price_cents` = the flat service price). Rider
headcount was already tracked correctly via the `riders` table itself; it
never needed to be encoded into `order_items` a second time.

**Deploy**: this touched `create-booking`'s code, not just the frontend:
```bash
npx supabase functions deploy create-booking
```

## Real timezone bug in get-availability (fixed)

`coach_weekly_hours` stores LOCAL wall-clock times (Jason's "10:00" means
10am Pacific), but the slot-generation code was treating those digits as
if they were already UTC — appending `Z` directly rather than converting.
10:00 UTC − 7 hours (PDT offset in October) = **3:00 AM Pacific**, which is
exactly the wrong, narrow window of repeated 3am/4am slots this surfaced
as (one location's worth of bad slots repeated across every location the
service is offered at, which is why so many appeared).

Fixed with real timezone conversion (`_shared` wasn't touched — the fix
lives directly in `get-availability`, since nothing else needed it yet):
- `getTimezoneOffsetMinutes()` / `zonedTimeToUtc()` — uses
  `Intl.DateTimeFormat` (Deno ships full ICU/timezone data) to correctly
  convert a coach's local wall-clock time to the right UTC instant for a
  *specific* date, handling DST automatically rather than a fixed offset
  table that would be wrong half the year
- `getDayOfWeekInTimezone()` — day-of-week for looking up
  `coach_weekly_hours` is now determined in the coach's own timezone too,
  not UTC or the server's ambient timezone (a date near midnight can fall
  on a different calendar day depending which zone you ask from)
- **A second, related bug found while fixing this**: the existing-bookings
  conflict check filtered by a naive UTC date-string range. Since slots
  now correctly span into the next UTC calendar date for evening local
  hours (which the original bug's narrow 3am-ish window never actually
  triggered), that naive range could have started silently missing real
  double-booking conflicts. Fixed to bound by the coach's actual local day
  instead.

**Deploy**:
```bash
npx supabase functions deploy get-availability
```

## Booking flow: mutually-filtering Coach/Lesson/Location dropdowns (current design)

This went through two intermediate designs before landing here, based on
direct feedback each time — worth knowing the actual current behavior
rather than either of those:
1. First built as a fixed linear sequence (service → location →
   date/time → buyer → riders)
2. Then coach selection was added as a first step in that same sequence
3. **Now**: matching how the original system actually worked — Coach,
   Lesson, and Location are **three dropdowns on one screen that mutually
   filter each other**, not a fixed order at all. Picking any one narrows
   the other two to valid combinations; clearing a selection widens the
   other two back out based on whatever's still selected.

No single table encodes all three dimensions (coach × service ×
location) together — `coach_services`, `coach_locations`, and
`service_locations` are each pairwise. Each dropdown's available options
are computed by intersecting against whichever of the *other two* are
currently selected, entirely client-side (all three reference tables are
small — coaches, services, locations — so the whole dataset loads once on
page load and every recompute is instant, no server round-trip per
selection change).

**The subtle part, handled explicitly**: if a change to one dropdown makes
a *different* dropdown's current selection invalid — e.g. picking a coach
who doesn't teach the currently-selected lesson — that other selection is
cleared automatically. Without this, the UI could silently end up
displaying an impossible combination rather than reacting to it.

**Auto-select added on top of this**: whenever exactly one option remains
valid for a field that's still unset, it selects automatically — whether
that's because the other two selections narrowed it down to one, or
simply because there's only one active coach system-wide to begin with
(the same rule; with nothing else picked yet, "available" already equals
"everything active," so no special-casing was needed for that case). This
can cascade through multiple render passes: auto-selecting a coach might
itself narrow Location down to one, which then auto-selects too, and so
on until nothing more changes — verified this actually converges rather
than assumed it, by tracing a real example against the real seed data
before building it.

Once a coach, service, and location are all selected, the flow proceeds
to date/time: a real month calendar now, not a plain date input — see
below.

## Back navigation through the whole booking flow (new)

Covers the full chain requested: **Checkout ← Cart ← Riders ← Your
Information ← Date/Time ← Coach/Lesson/Location selection**.

- **Within `BookingFlow.tsx`** (selection/datetime/buyer/riders): plain
  `setStep(...)` back buttons — no data loss going backward, since all
  four steps live in one mounted component and share the same React
  state the whole time.
- **Cart → back into the flow** is the real part: navigating from `/cart`
  to `/booking` normally *remounts* `BookingFlow.tsx` fresh, which would
  otherwise lose every selection. Fixed with a restoration effect: on
  mount, if the cart (sessionStorage, single-item, already fully
  populated by the time someone reaches Cart — that's literally what "Add
  to Cart" writes) has a complete booking, every field gets restored into
  local state and the flow resumes at the **riders** step rather than
  starting over at 'selection'. From there the new internal Back buttons
  cover the rest of the chain.
- **Riding mode isn't stored directly in the cart**, so it's inferred on
  restore: if Rider 1 exactly matches the buyer (name + email), that's
  what `selectRidingMode('self')` produces, so it's treated as riding
  solo; otherwise "buying for someone else." Getting this right matters —
  guessing wrong would make the existing riding-mode-sync effect
  overwrite Rider 1 the moment the step renders.
- **`Checkout.tsx` → `/cart`** and **`Cart.tsx` → `/booking`** are both
  plain links; no restoration logic needed on either of those, since
  Checkout doesn't hold any state beyond what's already in the cart, and
  Cart's own restoration is what the BookingFlow effect above handles.

## Riders step: required-forms gate for solo riders (new)

When "I'll be riding" is selected, the buyer IS the rider — so their own
required-forms status (checked via the same `has_valid_form` RPC
`/required-forms` itself uses, no new function needed) now gates
checkout directly. Shown *before* the rider-details section.

**Restyled to match a real reference screenshot** of the original
system's actual UI: a card titled "Required Forms," each form as its own
row (label left, colored status badge right) — green "✓ Completed" when
done, a red button ("Complete Waiver" / "Complete Consent" — confirmed
against a second reference screenshot as form-specific labels, not a
generic "Complete Now") opening that specific form when not.

**Auto-refresh on completion, not just a manual recheck button**: opens
in a real popup window (`window.open(...)`, not just a new tab), and
`RequiredForms.tsx` now posts a message to its opener the instant a
submission actually succeeds — `BookingFlow.tsx` listens for this
(origin-checked) and re-runs the status check immediately, rather than
waiting for the person to click "Recheck status" themselves. A fallback
also rechecks when the popup window closes, in case `postMessage` doesn't
fire for some reason but the form was genuinely completed before closing.
The popup also closes itself (`window.close()`) right after sending that
message, since its job is done — only when `window.opener` genuinely
exists, so a normal tab someone navigated to directly is never closed
out from under them.

**Three real fixes on top of the above, based on direct testing feedback**:
1. **No header/footer in the popup** — new route,
   `/required-forms-popup`, reuses the exact same `RequiredForms`
   component but sits *outside* the main `Layout` wrapper in `App.tsx`
   entirely, rather than trying to conditionally hide the header/footer
   from within the page itself. The regular `/required-forms` route (full
   site chrome, used by the Forms nav dropdown) is completely unaffected
   — only `BookingFlow.tsx`'s popup buttons use the new route.
2. **Prefill reversed from an earlier deliberate decision**: direct-entry
   mode originally never prefilled name/email on purpose, since it's also
   reachable from the Forms nav dropdown where the clicker isn't
   necessarily the named person. That reasoning doesn't apply here —
   `BookingFlow.tsx` already knows exactly who's filling the form out, so
   withholding it was just extra typing for no real benefit. Now passed
   as `?name=&email=` and genuinely used (previously the code explicitly
   forced these blank whenever `?form=` was present, regardless of what
   was passed).
3. **The popup didn't actually close on submit before** — `postMessage`
   was being sent, but nothing ever called `window.close()`. Added
   alongside the message send.

- **"Add to Cart" is disabled** until both forms show complete — but
  **only when riding solo**. "I'm buying for someone else" never checks
  or gates on this at all, since the buyer isn't the one attending.
- **Adding more riders stays fully available regardless** — the forms
  gate only blocks the final submit button, not the rest of the page. A
  buyer riding solo with an incomplete waiver can still add a 2nd, 3rd
  rider; they just can't proceed to cart until their own forms are done.

## Month calendar with color-coded availability (new)

Built from a real reference screenshot of the original system's actual
UI, not guessed at. Replaces the plain `<input type="date">` with a full
month grid: solid gold = selected date, gold outline = has availability
(clickable), muted/disabled = genuinely no availability that day (not
selectable at all, rather than clickable-but-then-empty).

**New function: `get-month-availability`** — reports only whether ANY
slot exists per day, not the full slot list (that's still
`get-availability`'s job, called once a specific day is actually
clicked). Requires a specific `location_id`; by the time someone reaches
the calendar, coach/service/location are already chosen via the
mutually-filtering dropdowns, so a month view without one specific
location wouldn't correspond to anything real.

**Real refactor, not just an addition**: the exact per-day slot
computation (timezone conversion, sunset cutoff, conflict checking — each
independently found to have real bugs earlier in this build) is extracted
into `_shared/availabilityCore.ts`, shared by both functions verbatim
rather than duplicated. Two identical copies of that logic would have
been a real risk — a future fix to one could easily miss the other.

**The actual efficiency win**: calling `get-availability` once per day to
render a month view would mean up to 31 separate Google Calendar API
calls. `get-month-availability` instead fetches existing bookings and
Google Calendar freebusy for the **entire month in one query/call each**,
then loops through each day reusing that already-fetched data — the daily
location-lock check is the one thing still done per-day (a cheap RPC, not
worth reimplementing in JS just to batch it, given the risk of drifting
from the canonical DB-side definition).

**New function needs manual `config.toml` addition**:
```toml
[functions.get-month-availability]
verify_jwt = false
```

**Deploy**: `get-availability`'s behavior is unchanged (same refactor,
same output), but it did move to import shared code, so it needs
redeploying alongside the new function:
```bash
npx supabase functions deploy get-availability
npx supabase functions deploy get-month-availability
```

## coach_locations (new) — not every coach can teach at every location

Real, separate constraint from `service_locations` (which locations a
*service* is offered at): which locations a *coach* actually services.
Sourced from `wp_amelia_providers_to_periods_location`, **not**
`wp_amelia_providers_to_locations`, which only gave each coach a single
"default" location — enforcing that flat table's data literally would
have produced zero bookable combinations for either coach (neither
Jason's nor the test coach's "default" location had any service mapped to
it at all). The richer source data (tied to per-weekday "periods" in
Amelia's schema) shows every one of Jason's working days lists the
identical 12-location set, and every one of the test coach's lists the
identical 2 — no actual day-to-day variation exists in the real data, so
`coach_locations` is a plain coach↔location table, not
coach+day↔location. Revisit if a coach's serviceable locations ever
genuinely need to vary by day of week.

- `get-availability` now intersects `service_locations` with
  `coach_locations` before generating any slots — a location only
  survives if the service is offered there **and** this specific coach
  services it
- `BookingFlow.tsx`'s location-picker step does the same intersection
  client-side, so a customer is never shown a location the assigned coach
  can't actually teach at in the first place
- Real seed data: Jason services 360, Darrington, Galby, Lord Hill Park,
  Montesano, Northslope, Port Gamble, Raging River, SBH, Swan, Tehaleh,
  Tiger

**Deploy**: schema change plus `get-availability`'s logic change:
```bash
npx supabase db push
npx supabase functions deploy get-availability
```

## Admin-configurable scheduling settings (new)

Previously several real business rules were hardcoded directly in
`get-availability`: no limit at all on how far in advance a lesson could
be booked, no minimum notice window, and a fixed 1-hour slot interval
(`SLOT_INTERVAL_MINUTES`). Now all three — plus a cancellation cutoff for
the still-deferred cancel/reschedule feature — are real, admin-editable
settings.

**Scoped to Organization, not global and not per-coach** (migration
`0011`) — matches the existing payment-gateway-per-organization
precedent. Defaults match prior hardcoded behavior exactly, so applying
the migration doesn't silently change anything until an admin actually
edits a value:
- `booking_max_advance_days` — 30
- `booking_min_notice_hours` — 0 (unrestricted, matching there having
  been no limit before)
- `booking_slot_interval_minutes` — 60 (matches the old hardcoded
  constant)
- `cancellation_cutoff_hours` — 24 (matches the real, already-published
  Cancellation Policy page's 24-hour rule) — **not enforced anywhere
  yet**, since cancel/reschedule itself is still deferred; stored now so
  that feature won't need its own migration later just to add this one
  column

**`src/pages/AdminSettings.tsx`** (`/admin/settings`, not linked from the
public nav) — admin-only (unlike `/google-connect`, which also allows
coach logins; scheduling rules are business-wide decisions, not something
an individual coach should control). Same magic-link sign-in as
`/google-connect` — since Supabase Auth sessions persist across pages,
signing in on either page also signs you in on the other.

**`update-organization-settings`** — the only new Edge Function; reading
settings happens directly through `organizations_public` (not sensitive),
so a dedicated function only exists for the write side, which needs real
admin authorization.

**A specific behavior was deliberately preserved, not just made
configurable**: candidate slot start times are always anchored to the
start of business hours and stepped forward by the interval — never
resynced to wherever the last conflict happens to end. E.g. with a 9am
open and one-hour intervals, a conflict ending at 10:15 still produces
11:00 as the next candidate, not 10:15 itself. This was already how the
loop worked before this change (confirmed by reading the actual code, not
assumed); making the interval configurable was implemented carefully to
preserve that exact anchoring rather than accidentally switching to a
different, more common "next slot right after the last conflict" pattern.

**Needed in Supabase Dashboard before `/admin/settings` is usable**: the
admin using it needs a `profiles` row with `role = 'admin'` — same manual
bootstrap step documented earlier for `/google-connect`.

**New function needs manual `config.toml` addition**:
```toml
[functions.update-organization-settings]
verify_jwt = false
```

**Deploy**: schema change plus a new function plus `get-availability`'s
behavior change, all at once:
```bash
npx supabase db push
npx supabase functions deploy get-availability
npx supabase functions deploy update-organization-settings
```

## Migrations

**Once a migration file has been applied anywhere (local or remote),
never edit it again.** Supabase tracks which migrations have run by
*filename*, not by content — editing an already-applied file gets silently
ignored by `db push`, since it only checks "have I seen this filename
before," not "did the contents change." Every schema change, no matter how
small, needs its own new file (`0002_...`, `0003_...`, etc.).

## Google Calendar scope fix (real bug found via the error-message fix below)

`list-google-calendars` needs one of `calendar.readonly` / `calendar` /
`calendar.calendarlist` / `calendar.calendarlist.readonly` to call
`CalendarList.list` — the original OAuth scope list (`calendar.events` +
`calendar.freebusy`, set when only event sync and freebusy were built)
never covered it, since the calendar-picker feature was added later
without revisiting the scopes its own API call needed. Fixed by adding
`calendar.calendarlist.readonly` to `GOOGLE_SCOPES` in `GoogleConnect.tsx`.

**Anyone who connected before this fix needs to fully reconnect** — click
"Connect calendars for [name]" again (not just "Choose calendars"), since
Google scopes are locked to what was actually granted at consent time. An
existing refresh token from before this fix genuinely lacks permission to
list calendars no matter how many times the picker is retried; only a
fresh OAuth round-trip grants the new scope.

## Real Edge Function error messages (fixed, was systemic)

Every function here returns a specific, useful message via `jsonError()`
when something goes wrong — but nothing in the frontend was ever actually
reading it. `supabase-js` wraps any non-2xx Edge Function response in a
generic `FunctionsHttpError` whose `.message` is always the same fixed
string ("Edge Function returned a non-2xx status code"), regardless of
what the function actually said. The real message sits in the response
body, which needs an explicit `await error.context.json()` to read — six
files across the app were all silently showing this same unhelpful
generic text (or, in `RequiredForms.tsx`'s case, showing **nothing at
all** on failure) instead of the real reason.

Fixed once, centrally: **`src/lib/functionError.ts`** — 
`getFunctionErrorMessage(error, fallback)` extracts the real body message
if present, falls back to `error.message` for a plain JS `Error` (e.g.
Stripe's own client-side errors, unrelated to this problem), or the
fallback string as a last resort. Applied in `Checkout.tsx`,
`EventDetail.tsx`, `GoogleConnect.tsx`, and `RequiredForms.tsx` (which
also got an error message added where there was previously no feedback
whatsoever on a failed submission). `ManageRiders.tsx` was deliberately
**not** changed — it always shows the same generic message on purpose, to
avoid letting someone enumerate valid order numbers by trial and error.

**Still open**: `BookingFlow.tsx`'s availability check still silently
shows "No availability this date" on any failure, including a genuine
error from `get-availability` — same underlying class of problem, not
addressed in this pass.

## Customer accounts (new)

A full email/password + Google sign-in flow for customers, adapted from a
reference implementation you provided — restyled to match the existing
brand (gold/black, Mohave headings, the gold-bordered card language
already used elsewhere) rather than the reference's shadcn/ui theme, and
rewired from the `react-router` package to this project's actual
`react-router-dom` v6.

- **`src/lib/authContext.tsx`** — `AuthProvider`/`useAuth()`, session state
  available app-wide. Throws if `useAuth()` is used outside the provider,
  so a missing-provider mistake fails loudly instead of silently handing
  back stale defaults.
- **Pages**: `Login`, `SignUp`, `SignUpSuccess`, `ForgotPassword`,
  `UpdatePassword`, `AuthCallback`, `Account` (profile + password change +
  sign out)
- **Route guards**: `RequireAuth` (redirects to `/login?next=...` if not
  signed in — `safeNextPath.ts` validates that param is a same-origin
  relative path, since it's attacker-controllable and an unvalidated
  redirect target is a real open-redirect risk), `RedirectIfAuthenticated`
  (bounces signed-in users away from `/login`, `/sign-up`,
  `/forgot-password`)

## Unified auth + role-aware nav (new, replaces 3 duplicated implementations)

Previously "check who's signed in and what role they have" was
implemented **three separate times**: `authContext.tsx` (knew *if*
someone was signed in, no concept of role at all), and ad-hoc
copy-pasted magic-link-sign-in-plus-role-fetch logic duplicated across
both `GoogleConnect.tsx` and `AdminSettings.tsx`. Consolidated into one:

- **`authContext.tsx`** now also exposes `role` (`'customer' | 'admin' |
  'coach'`) and `coachId`, fetched once whenever the signed-in user
  changes — any component can just ask, instead of re-implementing the
  `profiles` lookup
- **`components/auth/RequireRole.tsx`** — generic guard taking an `allow`
  array of roles; replaces the bespoke sign-in-form-plus-role-check that
  used to live directly inside `GoogleConnect.tsx` and
  `AdminSettings.tsx`. Both pages lost most of their code as a result —
  they now just consume `useAuth()` for the info they need
- **`/login` supports both password and magic-link sign-in on one page**
  now (a mode toggle), rather than magic-link being a separate mechanism
  only available on the admin/coach pages. Anyone — customer, coach, or
  admin — can use either; which one they pick has no bearing on their
  role, which is resolved after sign-in via `profiles`, not by which form
  was used
- **The main nav is now genuinely role-aware**: signed-out shows "Sign
  In"; a plain customer shows "Account"; a `coach`-role login shows
  "Connect My Calendar" (linking directly to `/google-connect`); an
  `admin`-role login shows a full "Admin" dropdown (Scheduling Settings,
  Connect Calendars, My Account) — reusing the existing `NavDropdown`
  component rather than building new UI for it
- Since Supabase Auth sessions persist across the whole site regardless
  of which page's form was used, an admin who signs in via `/login` is
  immediately recognized on `/google-connect` and `/admin/settings` too —
  no separate admin login required anymore
- **A real, long-standing gap finally closed**: nothing in this app ever
  auto-created a `profiles` row before now — every admin/coach account so
  far required a manual SQL insert. Migration `0010` adds the standard
  Supabase-documented trigger on `auth.users` that creates a `profiles`
  row (defaulting to `role = 'customer'`) automatically on signup. Manual
  role upgrades (admin/coach) are still manual — this trigger only ever
  creates customer rows.

**Two separate Google integrations, don't confuse them**:
- `components/auth/GoogleSignInButton.tsx` — customer **identity** login,
  via Supabase Auth's built-in Google provider (configured in the Supabase
  Dashboard → Authentication → Providers → Google)
- `pages/GoogleConnect.tsx` — coach **Calendar** access, a manually-built
  OAuth flow with Calendar-specific scopes (see the Google Calendar
  section above)

Different purposes, different credentials, different code paths — nothing
is shared between them.

**Needed in the Supabase Dashboard before this works**:
1. Authentication → Providers → enable Google, with its own OAuth Client
   ID/Secret (can reuse the same Google Cloud project as the Calendar
   integration, or use a separate one — either works, they're unrelated)
2. Authentication → URL Configuration → add these to the Redirect URLs
   allowlist, or Supabase rejects them outright:
   - `https://v2.dirtcraftmtb.com/auth/callback`
   - `https://v2.dirtcraftmtb.com/update-password`

   (Use the site's current public address — `https://v2.dirtcraftmtb.com`
   today — and set the Site URL on that same page to match.)

**What this doesn't include yet**: a real "my orders" dashboard for
customers to view/manage their bookings — `Account.tsx` only covers
profile editing, password change, and sign out. This is the
authentication *foundation* that feature would sit on top of, not that
feature itself.

**Deploy**: schema change only this time (the new trigger) — no Edge
Function changes:
```bash
npx supabase db push
```

## Organizations (new — payment gateway config)

Added a parent structure above `coaches`: `organizations` (migration
`0005`), with `authnet_api_login_id`/`authnet_environment` as plain
columns but the actual Authorize.net **Transaction Key stored via
Supabase Vault**, not a plain column — it's a real secret (equivalent to a
password), not something that belongs in a normal, plainly-readable table.
Only a `SECURITY DEFINER` function (`get_authnet_credentials`, execute
revoked from anon/authenticated) can read the decrypted value back out,
and only the service role Edge Functions use can call it.

- `coaches.organization_id` — a booking's payment credentials resolve
  through the coach
- `events.organization_id` (migration `0006`) — events aren't tied to a
  specific coach, so they resolve their organization directly instead
- `authnet-charge` now requires either `coach_id` or `organization_id` in
  the request (whichever the caller has) and looks up that organization's
  credentials — previously it read one global set of Edge Function
  secrets shared by everyone. **This means two coaches in two different
  organizations now have genuinely separate payment configs**, while
  coaches sharing one organization share its config.

**Setting real credentials** can't go in a migration file (nothing
committed to git should contain a real transaction key) — run this by
hand in the target project's SQL Editor once you have real values:
```sql
update organizations
set authnet_api_login_id = 'your-real-api-login-id'
where id = '<organization id>';

select set_organization_authnet_transaction_key(
  '<organization id>',
  'your-real-transaction-key'
);
```

**Seed data**: one real organization ("Dirt Craft MTB") is seeded, linked
to Jason — but with no credentials set (that's the manual step above).
Until they're set, any real charge attempt against Jason correctly fails
with "Payment configuration is not set up," rather than silently trying
to charge with nothing. The test coach fixture is deliberately left with
`organization_id = null` — if it's ever activated, a real charge attempt
against it fails the same way rather than accidentally using Jason's
credentials.

**Redeploy `authnet-charge` after applying these migrations** — this was
a function code change, not just a schema change:
```bash
npx supabase db push
npx supabase functions deploy authnet-charge
```

**Migration `0007` fixes a real pre-existing gap found while adding the
"you will see a payment to..." checkout notice**: `coaches` never had RLS
enabled in any prior migration — fully publicly readable this whole time,
including `google_refresh_token`, a live OAuth credential. Fixed by
enabling RLS with no public policy (same lockdown as every other sensitive
table), and adding two narrow views for legitimate public reads:
`coaches_public` (id, name, timezone, organization_id, active — nothing
sensitive) and `organizations_public` (id, name only — never the payment
fields). `BookingFlow.tsx` and `GoogleConnect.tsx` were updated to
query these views instead of the now-locked-down base table.

Checkout (`Checkout.tsx` for bookings, `EventDetail.tsx` for events) now
resolves and displays the organization's name before payment via these
same public views — never touching the base `organizations` table
directly from the browser.

## Stripe as a second payment provider (new)

Organizations can now be configured for **either** Authorize.net or
Stripe (`organizations.payment_provider`), each with its own credentials:
Stripe's Secret Key goes through Vault exactly like Authorize.net's
Transaction Key (`get_stripe_credentials`, `set_organization_stripe_secret_key`
— same pattern, migration `0008`); its Publishable Key is safe to expose
publicly (Stripe's own design intent) and is exposed via
`organizations_public`.

**Stripe's integration shape is genuinely different from Authorize.net's**,
not just a different set of credentials — there's no single "tokenize
then charge" call:
- `stripe-create-payment-intent` creates a PaymentIntent server-side using
  the resolved organization's Secret Key, and returns a `client_secret`
- The frontend (`StripeCardFields.tsx`, mirroring `CardFields.tsx`'s
  imperative-handle shape) then confirms payment **directly against
  Stripe's own servers** using that `client_secret` — this Edge Function
  is never involved in that second step, and never sees raw card data
  either way, same PCI posture as Accept.js
- Loaded via a plain `<script>` tag (`lib/stripeJs.ts`), same approach as
  `acceptJs.ts`, rather than adding `@stripe/stripe-js` as an npm
  dependency — keeps both integrations consistent

`Checkout.tsx` and `EventDetail.tsx` both fetch the relevant organization's
`payment_provider` first and render the matching card UI (`CardFields` or
`StripeCardFields`), branching the whole charge flow accordingly.

**Renamed**: `orders.authnet_transaction_id` → `orders.payment_transaction_id`,
since it might now hold a Stripe PaymentIntent ID instead. A new
`orders.payment_provider` column records which provider was actually used
for that specific order — useful for support/reporting regardless of
what the linked coach's organization is configured to *today*.

**Seed data**: a second organization ("Beyond The Bikes") is seeded
using Stripe, with Joseph Tucker as its coach — so both payment
paths get real exercise in testing, not just Authorize.net. Same rule as
before: real Stripe credentials go in by hand via SQL Editor, never
committed to git.

**One honest gap, worth knowing about**: this trusts the client's
`confirmCardPayment` result directly, the same way the Authorize.net flow
trusts its own client-reported charge result. A more robust production
setup would confirm payment success server-side via Stripe webhooks
rather than the client's report alone — not implemented here, flagged as
a real thing to revisit before this handles significant real transaction
volume.

**New function needs manual `config.toml` addition** (locally-managed,
same as every other function so far):
```toml
[functions.stripe-create-payment-intent]
verify_jwt = false
```

**Deploy steps** — this touched schema, a new function, and existing
functions' request shape:
```bash
npx supabase db push
npx supabase functions deploy authnet-charge
npx supabase functions deploy create-booking
npx supabase functions deploy register-event
npx supabase functions deploy stripe-create-payment-intent
```

## QuickBooks Online (sales sync)

Each organization connects its QuickBooks Online company on the **QuickBooks** page
(`/quickbooks`, org admins). From the day it chooses, every paid order is posted as a
**Sales Receipt** (customer, a line per lesson, seat, package or event, dated the day it was
paid in the order's timezone, numbered with the order number). Each package refund becomes a
**Refund Receipt**, and undoing a check payment voids its receipt. That's the shape Intuit's
WooCommerce app posted, so turn that app off when this takes over. Lesson and event refunds
aren't recorded in the app, so they're entered in QuickBooks by hand.

How it works: migration `20261111120830_quickbooks_sync`. `sync-quickbooks` runs every 5
minutes (pg_cron → `run_quickbooks_sync()`). Each run, `quickbooks_discover` queues what's new
into `quickbooks_sync`, and the worker (`_shared/quickbooks/sync.ts`) posts it. Failures stay
queued with their error and back off up to a day; the page shows them and has Retry. Tokens
live in Vault.

Every call to Intuit, and every failure the sync finds itself, goes in `quickbooks_api_log`
with Intuit's `intuit_tid` (migration `20261112031634_quickbooks_api_log`), kept a year. The
page downloads an organization's log as CSV for troubleshooting, Intuit support included, and
shows the `intuit_tid` beside each failure. The log never holds tokens, request bodies or
customer details.

**Setup, per environment:**

1. In the Intuit developer portal, the app's redirect URI must be
   `<site>/quickbooks-connect` (locally the dev server's address, e.g. `http://localhost:5180/quickbooks-connect`).
   Development keys only reach sandbox companies. Production keys need Intuit's app
   assessment first.
2. Edge Function secrets (locally in `supabase/functions/.env`, which is gitignored):
   ```
   QBO_CLIENT_ID=...
   QBO_CLIENT_SECRET=...
   QBO_ENVIRONMENT=sandbox            # or production, matching the keys
   QBO_REDIRECT_URI=...               # optional; defaults to SITE_URL + /quickbooks-connect
   QUICKBOOKS_SYNC_SECRET=<random>
   ```
3. Deploy `manage-quickbooks` and `sync-quickbooks` (`supabase functions deploy …`).
4. Point the schedule at the function. Nothing runs until both of these exist:
   ```sql
   select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/sync-quickbooks', 'quickbooks_sync_url');
   select vault.create_secret('<same QUICKBOOKS_SYNC_SECRET>', 'quickbooks_sync_secret');
   ```

## Seed data

`supabase/seeds/` has real coaches/locations/services/service_locations/
coach_services data, pulled directly from the original Amelia Booking
tables in the WordPress database export — not placeholder values.

Every environment gets the **common** layer, then its own layers on top:

| Layer         | Local | Dev | Production | Contents |
|---------------|:-----:|:---:|:----------:|----------|
| `common/`     |  ✓    |  ✓  |     ✓      | Dirt Craft MTB, Jason, the 15 Washington locations, the 4 services and their mappings |
| `nonprod/`    |  ✓    |  ✓  |            | The dev project's other organization (Beyond The Bikes on Stripe) with its coach, hours, lessons and mappings, and the August 2026 Port Gamble bookings for commissions testing |
| `local/`      |  ✓    |     |            | Local-only rows. Empty today |
| `dev/`        |       |  ✓  |            | Dev-only rows. Empty today |
| `production/` |       |     |     ✓      | Production-only rows. Empty today |

Production therefore holds exactly one organization and one coach; the test
fixtures cannot reach it.

- **Local**: applies automatically on `supabase db reset` — `config.toml`'s
  `[db.seed]` lists `common`, `nonprod`, then `local`.
- **Remote**: `db push` does NOT run seed files. Use
  `npm run seed:dev` or `npm run seed:prod` (see `supabase/seeds/README.md`),
  which concatenates the layers and sends them through the Management API.
  `source .envrc` first. Safe to re-run; every insert uses
  `ON CONFLICT DO NOTHING`.

**Two coaches seeded** (one outside production): Jason (real, active, real Google Calendar IDs
pulled from `wp_amelia_providers_to_google_calendar` — the OAuth token
itself was deliberately NOT copied over; get a fresh one via
`/google-connect`), and a second, **inactive** test fixture
(`verlon@gainey.me`, Eastern timezone vs. Jason's Pacific) kept
specifically for testing availability across timezones — not a real coach,
flip `active` to `true` only when actually testing against it.

**`coach_services`** (new table, from `wp_amelia_providers_to_services`)
restricts which services each coach actually teaches — `get-availability`
now checks this and returns no slots if a coach doesn't teach the
requested service, closing a real gap where that check was claimed in a
comment but never actually implemented.

One known data-quality issue carried over from the source system, flagged
in the seed files themselves rather than silently fixed: **Darrington has no
service mapped to it** — nothing is bookable there in production. Unknown
whether that's intentional. (Olympia and Nashville, likewise unmapped, were
left out of the seed.)

Not seeded: `coach_weekly_hours` (working-hours windows) — wasn't part of
this request and wasn't found in a directly portable form in the export;
needed before the availability engine can generate real slots.

## coach_weekly_hours (resolved)

Was empty this whole time — meaning `get-availability` returned zero
slots for every single date, since it checks working hours before doing
anything date-specific (before location, before sunset, before Google
Calendar). Real data was actually there all along in
`wp_amelia_providers_to_weekdays`; the earlier note above claiming it
"wasn't found in a portable form" was simply wrong — nobody had actually
checked that specific table until this bug surfaced.

**One real assumption, not independently confirmed**: Amelia's `dayIndex`
convention is assumed to be 1=Monday...7=Sunday (ISO 8601), converted to
this schema's `day_of_week` (0=Sunday...6=Saturday). This produces
Thu/Fri/Sat/Sun 10am–8pm for Jason — plausible for a coaching business
whose customers mostly have weekday jobs, but unverified. If Jason's
actual working days turn out to be different, the raw source values were
`userId 8: dayIndex 4,5,6,7 → 10:00–20:00` and
`userId 18: dayIndex 1,2,3,4,5 → 08:00–18:00`.



```bash
npm install
cp .env.example .env   # fill in your Supabase project URL/anon key
supabase db push       # apply migrations/0001_init.sql
supabase functions deploy
npm run dev
```

## Applying a new zip download

Use `scripts/apply-update.sh` rather than manually re-running the
extract/rsync/review process each time:

```bash
./scripts/apply-update.sh                     # auto-detects the newest .zip
                                                # in /mnt/c/Users/verlo/Downloads
./scripts/apply-update.sh dirtcraftmtb-app.zip # or name one explicitly
```

It copies the zip into WSL's native filesystem, extracts it, and `rsync`s
the contents into this project — **excluding** `.git`, `node_modules`,
`.env`, `.env.local`, `supabase/.temp`, and `supabase/config.toml`, so a
bulk update never clobbers anything locally managed. It stops after
showing `git status` — committing stays a manual, deliberate step.
