-- Scheduling configuration, scoped to Organization (not global, not
-- per-coach) — matches the existing payment-gateway-per-organization
-- precedent, and means a future second organization could have different
-- booking rules without a schema change.
--
-- Defaults chosen to match current hardcoded behavior / real published
-- policy, so applying this migration doesn't silently change behavior
-- for any organization until an admin actually edits a setting:
--   - booking_max_advance_days: 30 (the number originally discussed)
--   - booking_min_notice_hours: 0 (no minimum today — unrestricted)
--   - booking_slot_interval_minutes: 60 (matches the current hardcoded
--     SLOT_INTERVAL_MINUTES constant in get-availability)
--   - cancellation_cutoff_hours: 24 (matches the real, already-published
--     Cancellation Policy page's "24 hours' notice" rule) — not consumed
--     by any feature yet, since cancel/reschedule itself is still
--     deferred; stored now so that feature won't need its own migration
--     later just to add this one column

alter table organizations
  add column booking_max_advance_days int not null default 30,
  add column booking_min_notice_hours int not null default 0,
  add column booking_slot_interval_minutes int not null default 60,
  add column cancellation_cutoff_hours int not null default 24;

-- Safe to expose publicly (organizations_public, migrations 0007/0008) —
-- none of these are sensitive, and the booking flow's own availability
-- checks need to be consistent with what an admin actually configured.
create or replace view organizations_public as
select
  id,
  name,
  payment_provider,
  stripe_publishable_key,
  booking_max_advance_days,
  booking_min_notice_hours,
  booking_slot_interval_minutes,
  cancellation_cutoff_hours
from organizations;

grant select on organizations_public to anon, authenticated;
