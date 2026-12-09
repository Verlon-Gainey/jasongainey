-- Two things in one migration since they're directly related:
--
-- 1. FIXES A REAL PRE-EXISTING GAP: `coaches` never had Row Level Security
--    enabled in any prior migration — meaning it's been fully publicly
--    readable this whole time, including `google_refresh_token`, a live
--    OAuth credential. Anyone with the public anon key could currently
--    run `select google_refresh_token from coaches` directly. Fixed by
--    enabling RLS with no public policy, same lockdown as every other
--    table holding sensitive columns.
--
-- 2. Since locking down `coaches` breaks existing public reads (the
--    booking flow selects active coaches; the checkout screen now also
--    needs a coach's organization name), narrow public VIEWS expose only
--    genuinely safe columns. Views run with their owner's privileges by
--    default (bypassing RLS as the table owner), then simply don't expose
--    columns not selected — the standard Postgres pattern for "let the
--    public see some columns of a locked-down table, never others."

alter table coaches enable row level security;
-- No public policy on the base table — all public reads go through
-- coaches_public below instead.

create view coaches_public as
select id, name, timezone, organization_id, active
from coaches;

grant select on coaches_public to anon, authenticated;

-- Organizations already had RLS enabled with no public policy (migration
-- 0005) — this view is what lets the checkout screen show "You will see
-- a payment to <organization name>" without ever exposing
-- authnet_api_login_id or the vault secret reference.
create view organizations_public as
select id, name
from organizations;

grant select on organizations_public to anon, authenticated;
