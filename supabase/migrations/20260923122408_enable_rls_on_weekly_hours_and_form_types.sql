-- Close the two tables 0001_init left open.
--
-- coach_weekly_hours and form_types were created without row level security,
-- and the default grants give anon and authenticated full access to every
-- table in public. So anyone holding the public anon key could read, rewrite
-- or truncate either one over the REST API: wipe every coach's availability,
-- or rename or remove the form types that has_valid_form gates bookings on.
--
-- Only Edge Functions read these tables, on the service role, which bypasses
-- RLS. So they get the same treatment as every other table: RLS on and no
-- policy, so all other access is denied.

alter table coach_weekly_hours enable row level security;
alter table form_types enable row level security;
