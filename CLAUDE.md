# Working in this repo

This is jason.gainey.me: Jason Gainey's custom painted helmets. It is a copy of the
`dirtcraftmtb-app` platform (Verlon-Gainey/dirtcraftmtb-app, branch `dev` at `dc598fd`, 2026-12-08),
run for one organization. The two repos are independent: a platform fix made in one has to be
ported to the other by hand. Migrations copied from it keep their original names, so porting a
migration means copying the file unchanged, under the same name.

Local Supabase runs on ports 564xx (`supabase/config.toml`), so it can run beside dirtcraftmtb
(543xx) and loamstar (554xx).

Conventions that aren't obvious from the code, and that have cost real time when missed.

## Migrations

**Create them with `supabase migration new <name>`.** That produces a timestamped file
(`20260919185431_name.sql`). Never hand-number one.

Files `0001`–`0053` are the old sequential scheme and stay exactly as they are; timestamps sort
after them, so the two coexist without anything being renamed.

The reason is parallel work. Several Claude sessions run against this repo at once, and two of them
hand-numbering will both reach for the same next number — which happened on 2026-09-19, when two
different `0051_*.sql` files met at `db push`. Timestamps make that impossible without any
coordination between sessions.

**A migration is immutable once applied anywhere, local or remote.** Supabase tracks history by the
filename, so editing an applied file is silently skipped and the environments drift apart. Every
change, however small, is a new file.

The one exception: a file that has never been applied under its current name — a brand-new
migration being renumbered, or one still only in the working tree — can still be rewritten. If a
migration and its follow-up fixes are all unpushed, collapse them into one correct file rather than
shipping the broken version plus patches, and reset the local objects first so the collapsed
version is tested as a genuine fresh apply.

## Deploying

**`git push` deploys migrations.** Supabase's GitHub integration applies new migrations when a
branch is pushed: `dev` → the dev project, `main` → production. The same push makes Cloudflare
rebuild that branch's site. So pushing `main` *is* a production deploy, and it takes every
migration that has reached `dev` along with it.

- Deploy to `dev` first, always. Production (`main`, a "Merge branch 'dev'" commit) only when
  asked. Before merging, check what production would take:
  `npx supabase db push --project-ref "$SUPABASE_PROD_REF" --dry-run`.
- Test a migration locally with a fresh `npx supabase db reset` **before** pushing. A migration
  is immutable once applied, and a push now applies it with no further step.
- After a push, confirm the migration actually ran (the Supabase integration's check on the
  commit, or the dashboard). A failed migration does not fail the `git push`.
- Edge Functions are **not** deployed by the push: `supabase functions deploy` is still its own
  step.
- Source `.envrc` first for any CLI command against a remote project
  (`set -a && . ./.envrc && set +a`); it holds the access token and the two project refs (`.envrc.example`). Link the repo to **dev**.

`db push` never runs the seed files on a remote project, and Supabase documents seeding only for
newly created preview branches, so dev and production are seeded with `npm run seed:dev` /
`seed:prod`; see `supabase/seeds/README.md`.

## Edge Functions

- **An Edge Function may not import from outside `supabase/functions/`.** Shared code goes in
  `supabase/functions/_shared/`. Reaching outside produces a CORS error at runtime, not a build
  failure, so it fails in a thoroughly misleading way.
- Admin functions authorise with `getStaffAccess` / `canManageOrganization` from
  `_shared/staffAccess.ts`. Answer "not found" and "not yours" identically, so an anonymous caller
  can't tell a real id from an invented one.
- A function the scheduler calls needs `verify_jwt = false` in `config.toml` and proves itself with
  a shared secret header instead — see `sweep-payments`.

## The database

- **Every table is RLS deny-by-default.** There are almost no policies: admin access goes through
  Edge Functions on the service role, which bypasses RLS. Adding a table means enabling RLS and
  writing no policy, not opening it up.
- **Grant every new table explicitly, in the migration that creates it.** Supabase no longer
  grants new tables to anyone (from 2026-10-30, and `20260924155527_explicit_table_grants` turned
  that on here already), so a table without grants is unreachable, even to Edge Functions:
  the service role bypasses RLS, not grants. Always
  `grant select, insert, update, delete on <table> to service_role;` (plus `usage, select` on
  any sequence). Grant `anon` / `authenticated` only what the browser reads directly, alongside the
  RLS policy that allows it, and nothing more. Never `grant all … to anon, authenticated`: a view
  runs with its owner's rights, so a write grant on a simple view lets anyone rewrite the table
  under it.
- Invariants that must never be violated belong in a **check constraint or trigger**, not only in
  the endpoint that happens to write them today.
- Functions called over RPC need `grant execute … to service_role`; `revoke … from public, anon,
  authenticated` first, since `PUBLIC` gets execute by default.

## Money and time

- **Money is integer cents**, rates are **basis points** (1000 = 10%). No floats anywhere near a
  total.
- Where a figure is printed in a table above its own total, the total is the **sum of the rounded
  lines**, so the column adds up. Period-level adjustments get their own visible line rather than
  bending the total.
- A date that decides which period something belongs to is stored as a **`date`**, worked out in
  the relevant timezone, so no later conversion can shift it across a boundary. Local time is not
  UTC, and `pg_cron` runs in UTC.

## Site and organization settings

This codebase is meant to be stood up for other businesses, so **no brand, contact or legal value goes
in code**. The site's name, email sender, social links and default timezone are `site_settings`
(Site Settings page); each organization's timezone, contact and reply-to addresses, sign-off, legal
name and address are on `organizations` (Organization Profile page). Read them through
`_shared/siteSettings.ts` or `src/lib/siteSettings.ts`. Timezones fall back provider → organization →
site; never write `'America/Los_Angeles'` as a default. The only build-time copy is `VITE_SITE_NAME`,
for `index.html`'s title.

Public pages are website pages (`pages`, `page_sections`, `navigation_items`), built on the Pages
screen, not React components: a new kind of section is a layout in `section_layout_is_valid` plus
its branch in `src/components/sections/Section.tsx`. Jason Gainey's own pages are seed data
(`supabase/seeds/common/04_site.sql`), with their photos under `supabase/seeds/media/` — after a
`db reset`, run `npm run media:local` or the local pages show empty photo frames.

## Frontend

- `supabase-js` hides an Edge Function's real error behind a generic message. Always surface it
  with `getFunctionErrorMessage` (`src/lib/functionError.ts`), or via `callAdmin` in
  `src/lib/adminApi.ts`, which already does.
- Org-scoped admin pages live at unprefixed routes (`/commissions`, `/scheduling`) under
  `RequireRole allow={['provider','admin']} orgAdmin`. `/admin/*` is site-admin only.
