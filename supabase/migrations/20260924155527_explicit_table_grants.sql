-- Grant table access explicitly, instead of relying on Supabase's defaults.
--
-- Until now every table and view created in public was automatically granted
-- everything to anon, authenticated and service_role. From 2026-10-30
-- Supabase stops doing that, and the change applies to anything built fresh
-- from these migrations: a local db reset, a preview branch, a rebuilt
-- production. Replayed then, every migration before this one would leave its
-- tables with no grants at all, and every Edge Function would fail with
-- "permission denied": the service role bypasses RLS, but not grants.
--
-- So this migration states the access each role actually needs. It is the
-- same on an existing database as on a fresh one.
--
-- It also closes two holes the blanket grants opened:
--
--   * coaches_public and organizations_public are plain single-table views,
--     so Postgres makes them updatable, and a view runs with its owner's
--     rights, so RLS on the table underneath never applies. With the default
--     grants, anyone holding the anon key could update, insert or delete
--     rows in coaches and organizations through them. They are now
--     read-only.
--
--   * profiles had an UPDATE policy letting a user edit their own row, and
--     authenticated held UPDATE on every column, role included. So any
--     signed-in customer could make themselves a site admin. Nothing in the
--     app writes profiles as the user (Edge Functions do it on the service
--     role), so the grant and the policy are both gone.

-- Match what Supabase will do from 2026-10-30 now, so a migration that
-- forgets its grants fails in development today rather than on a fresh
-- build later.
alter default privileges for role postgres in schema public
  revoke all on tables from anon, authenticated, service_role;

-- ─────────────────────────────────────────────
-- service_role: Edge Functions and the scheduler, everything.
-- ─────────────────────────────────────────────

grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

-- ─────────────────────────────────────────────
-- anon and authenticated: only what the browser reads directly.
-- ─────────────────────────────────────────────

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

-- Every table with a SELECT policy, so RLS decides which rows come back.
-- order_items has no policy of its own; it is here because the bookings and
-- riders policies read it, and a policy needs its caller to hold SELECT on
-- every table it looks at. RLS still hides all of its rows.
grant select on
  audit_log,
  booking_page_categories,
  booking_pages,
  bookings,
  check_payment_buyers,
  check_payment_packages,
  check_payment_services,
  coach_locations,
  coach_services,
  events,
  lesson_access,
  lesson_categories,
  locations,
  order_items,
  orders,
  organization_services,
  package_access,
  package_services,
  packages,
  payment_type_fields,
  payment_types,
  profiles,
  riders,
  service_locations,
  services
  to anon, authenticated;

-- The customer history tables are for signed-in customers only, as set in
-- 20260920034154_legacy_migration. person_aliases and legacy_form_texts stay
-- service-role only.
grant select on
  persons,
  rider_guardians,
  legacy_orders,
  legacy_order_items,
  legacy_order_riders
  to authenticated;

-- The public views, read-only.
grant select on
  coaches_public,
  organizations_public,
  organization_payment_public_values
  to anon, authenticated;

drop policy "users update own profile" on profiles;
