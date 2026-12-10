# jason.gainey.me

Jason Gainey's custom painted mountain bike helmets: pages, Buy Now checkout,
orders, payments and an admin dashboard.

A Vite + React SPA served by a Cloudflare Worker, with Supabase (Postgres,
Auth, Storage, Edge Functions) as the backend. It is a copy of the
`dirtcraftmtb-app` platform run for one organization; read `CLAUDE.md` before
changing anything, and `docs/platform-notes.md` for how the platform works.

## Layout

| Path | What |
|---|---|
| `src/` | The React app (pages, admin screens, page-section renderer) |
| `supabase/migrations/` | The schema. Immutable once applied; new ones via `npx supabase migration new <name>` |
| `supabase/functions/` | Edge Functions (checkout, payments, admin APIs) |
| `supabase/seeds/` | The business data: organization, catalog, painter, pages. See its README |
| `wrangler.jsonc` | The Workers: `jasongainey` (jason.gainey.me) and `dev-jasongainey` (dev.jason.gainey.me) |

## Run it locally

Needs Node 20+ and Docker.

```bash
npm install
npx supabase start            # local stack on ports 564xx, migrations + seeds
npm run media:local           # the seed photos
npx supabase status -o env    # copy API_URL and PUBLISHABLE_KEY into .env.local:
#   VITE_SUPABASE_URL=http://127.0.0.1:56421
#   VITE_SUPABASE_ANON_KEY=sb_publishable_…
#   VITE_SITE_NAME=Jason Gainey
npx supabase functions serve  # Edge Functions (another terminal)
npm run dev
```

## Going live: one-time setup

1. **Supabase projects.** Create two at supabase.com/dashboard: dev and
   production. Copy `.envrc.example` to `.envrc` and fill in an access token
   and both project refs.
2. **Schema.** `set -a && . ./.envrc && set +a`, then
   `npx supabase link --project-ref "$SUPABASE_DEV_REF"` and
   `npx supabase db push`. Do the same for production. After that, connect
   the GitHub repo in each project's **Integrations → GitHub** (dev ↔ `dev`,
   production ↔ `main`) so a push applies new migrations.
3. **Seed data.** `npm run seed:dev && npm run media:dev`, and
   `npm run seed:prod && npm run media:prod`.
4. **Edge Functions.** `npx supabase functions deploy --project-ref <ref>`
   for each project, then set the secrets for each:
   ```bash
   npx supabase secrets set --project-ref <ref> SITE_URL=https://jason.gainey.me \
     SMTP_USER=… SMTP_PASS=…
   ```
   `SITE_URL` is required. The others are for optional features: email over
   SMTP (`SMTP_USER` and an app password in `SMTP_PASS`; `SMTP_HOST` if it
   isn't smtp.gmail.com, and `SMTP_PORT` if it isn't 465 — Edge Functions
   can't connect out on 25 or 587), Google Calendar (`GOOGLE_*`), QuickBooks
   (`QBO_*`) and card BIN lookup (`NEUTRINO_*`).
   The Site Settings sender has to be an address the SMTP login may send as.
5. **Frontend config.** Put each project's URL and publishable key in
   `.env.production` and `.env.dev` (publishable keys are public, so these
   are committed; Cloudflare builds read them).
6. **Auth URLs.** In each Supabase project's Authentication → URL
   Configuration, set the Site URL (`https://jason.gainey.me` for production)
   and add it to the redirect URLs.
7. **Cloudflare (Workers Builds, Git integration).** In the dashboard,
   Workers & Pages → Create → Import a repository → this repo. Create two
   Workers from it:

   | Worker | Branch | Build command | Deploy command |
   |---|---|---|---|
   | `jasongainey` | `main` | `npm run build` | `npx wrangler deploy --env=""` |
   | `dev-jasongainey` | `dev` | `npm run build:dev` | `npx wrangler deploy --env dev` |

   `wrangler.jsonc` attaches jason.gainey.me (production) and dev.jason.gainey.me (dev) as custom
   domains. gainey.me must be a zone on the same Cloudflare account.
8. **First admin.** Sign up on the site, then in the SQL editor:
   `update profiles set role = 'admin' where id = (select id from auth.users where email = '…');`
9. **Payments.** Admin → Payment Methods: enter the Stripe keys and turn
   Stripe on. Point a Stripe webhook at the URL that page shows.

## Deploying

Push `dev` first. Merging to `main` deploys production: Cloudflare rebuilds
the site and Supabase applies any new migrations. Edge Functions are deployed
separately with `npx supabase functions deploy`.
