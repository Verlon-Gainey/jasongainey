-- The one-location-per-day lock grouped bookings by starts_at::date, which is
-- the date in the database's timezone (UTC) — not the coach's. A lesson
-- starting after 5pm Pacific landed on the next UTC date, so its own day
-- wasn't locked to its location and the following day wrongly was. Bookings
-- are now grouped by their date in the coach's timezone, the same local day
-- the availability functions use.
create or replace function get_locked_location(p_coach_id uuid, p_date date, p_exclude_booking_id uuid default null)
returns uuid as $$
  select b.location_id
  from bookings b
  join coaches c on c.id = b.coach_id
  where b.coach_id = p_coach_id
    and b.status = 'confirmed'
    and (b.starts_at at time zone coalesce(c.timezone, 'America/Los_Angeles'))::date = p_date
    and (p_exclude_booking_id is null or b.id <> p_exclude_booking_id)
  order by b.starts_at
  limit 1;
$$ language sql stable;
