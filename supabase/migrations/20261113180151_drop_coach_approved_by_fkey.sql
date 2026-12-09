-- bookings.coach_approved_by (20261113174256) referenced coaches, giving
-- bookings a second relationship to coaches beside coach_id. PostgREST then
-- refuses every bookings → coaches(...) embed as ambiguous, which is how the
-- app reads a booking's coach (the dashboard, emails, calendar sync, orders).
--
-- The column only records who approved; approve_booking writes it with the
-- booking's own coach. It keeps the id without the foreign key, so coach_id
-- stays the one relationship.
alter table bookings drop constraint bookings_coach_approved_by_fkey;
