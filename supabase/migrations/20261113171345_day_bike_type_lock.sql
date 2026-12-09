-- ─────────────────────────────────────────────
-- ONE LOCATION AND ONE BIKE TYPE PER COACH PER DAY
-- ─────────────────────────────────────────────
-- A coach's day was already locked to the location of its first booking
-- (get_locked_location, 0022/0032). It is now locked to that booking's bike
-- type too: once a lesson is booked on a day, the coach's other lessons that
-- day are at the same location on the same bike type.
--
-- get_day_lock answers both at once, so the month calendar asks once per day
-- rather than twice. get_locked_location stays for the Edge Functions
-- deployed before this one; nothing new should call it.
create or replace function get_day_lock(p_coach_id uuid, p_date date, p_exclude_booking_id uuid default null)
returns table (location_id uuid, bike_type_id uuid)
language sql
stable
set search_path = public
as $$
  select b.location_id, b.bike_type_id
  from bookings b
  join coaches c on c.id = b.coach_id
  where b.coach_id = p_coach_id
    and b.status in ('confirmed', 'pending_payment')
    and (b.starts_at at time zone c.timezone)::date = p_date
    and (p_exclude_booking_id is null or b.id <> p_exclude_booking_id)
  order by b.starts_at
  limit 1;
$$;

revoke execute on function get_day_lock(uuid, date, uuid) from public, anon, authenticated;
grant execute on function get_day_lock(uuid, date, uuid) to service_role;

-- The availability functions only offer slots that keep to the lock, but a
-- slot can be offered to two buyers at once, and a cart's sessions are not
-- bookings until checkout. This is the backstop: a held or confirmed booking
-- may not put its coach in a second place, or on a second bike type, on its
-- local day. Refused as 23P01, the code checkout and rescheduling already
-- report as "that time was just taken".
create or replace function enforce_coach_day_lock()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_day date;
  v_other record;
begin
  if new.status not in ('confirmed', 'pending_payment') then
    return new;
  end if;

  select (new.starts_at at time zone c.timezone)::date into v_day
  from coaches c where c.id = new.coach_id;

  -- Two checkouts for the same coach and day take turns, so neither misses
  -- the other's booking.
  perform pg_advisory_xact_lock(hashtextextended('coach_day:' || new.coach_id || ':' || v_day, 0));

  select b.location_id, b.bike_type_id into v_other
  from bookings b
  join coaches c on c.id = b.coach_id
  where b.coach_id = new.coach_id
    and b.id <> new.id
    and b.status in ('confirmed', 'pending_payment')
    and (b.starts_at at time zone c.timezone)::date = v_day
    and (b.location_id <> new.location_id or b.bike_type_id <> new.bike_type_id)
  limit 1;

  if found then
    raise exception 'This coach is already booked that day %.',
      case when v_other.location_id <> new.location_id then 'at another location' else 'on another bike type' end
      using errcode = '23P01';
  end if;
  return new;
end;
$$;

revoke execute on function enforce_coach_day_lock() from public, anon, authenticated;

create trigger trg_enforce_coach_day_lock
  before insert or update of coach_id, starts_at, location_id, bike_type_id, status on bookings
  for each row execute function enforce_coach_day_lock();
