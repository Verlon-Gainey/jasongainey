# Seed layers

Every environment gets the **common** layer, then its own folder on top:

| Layer          | Local | Dev | Production | Contents |
|----------------|:-----:|:---:|:----------:|----------|
| `common/`      |  ✓    |  ✓  |     ✓      | The real business: the Jason Gainey organization (the site organization), its payment methods and 3% card fee, the Custom Painting category and its Custom Painted Helmet ($1,500), Jason as its painter, and the site's pages and menus. |
| `local/`       |  ✓    |     |            | Rows only for a local database. Empty today. |
| `dev/`         |       |  ✓  |            | Rows only for the dev project. Empty today. |
| `production/`  |       |     |     ✓      | Rows only for production. Empty today. |

All of `common/` was copied from the "Jason Gainey" organization on the
dirtcraftmtb dev project (2026-12-08), keeping its ids.

Files inside a layer run in filename order, so any file may reference what
an earlier one created.

## Applying them

**Local**: automatic. `supabase/config.toml` lists `./seeds/common/*.sql` and
`./seeds/local/*.sql` under `[db.seed]`, so `npx supabase db reset` applies
both. Then run `npm run media:local` for the photos.

**Dev / production**: `db push` never runs seed files, so use the script:

```bash
npm run seed:dev      # common + dev → dev project
npm run seed:prod     # common + production → production (asks you to confirm)
npm run media:dev     # / media:prod: upload the photos under media/
```

`scripts/seed.sh` sends the combined SQL through the Supabase Management API
using `SUPABASE_ACCESS_TOKEN` and `SUPABASE_DEV_REF` / `SUPABASE_PROD_REF`
from the gitignored `.envrc`.

## The production rule

`common/` reaches production, so it holds exactly one organization (Jason
Gainey) and its one painter (Jason), with production values only. Test
fixtures go in `local/` or `dev/`.

## Photos and other files

SQL can't put a file in a storage bucket, so the seed's files live under
`media/<bucket>/` and `scripts/upload-media.sh` uploads them to the same path
in that bucket (replacing what's there, so it's safe to re-run).

## Writing seed rows

Every insert must be safe to re-run (`on conflict ... do nothing`, or an
idempotent `update`). The scripts apply the whole layer every time, against
databases that already hold real data. `04_site.sql` builds the pages only
when there are none, so re-seeding never overwrites an admin's edits.

Never put credentials here. Payment keys are entered on the Payment Methods
admin page.
