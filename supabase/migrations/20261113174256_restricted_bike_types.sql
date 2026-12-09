-- A bike type at a location was ridable or not. It now has three levels:
--
--   allowed     — booked like any other lesson
--   restricted  — still bookable, but the customer is told the bike type is
--                 restricted there, and the coach has to approve the lesson
--                 before it is accepted (the coach reaches out with the
--                 options for completing it)
--   not allowed — no row; the location isn't offered on that bike type at all
--
-- Restricted is a row in bike_type_locations like allowed, so availability,
-- session_bike_type and the day lock, which only ask whether a row exists,
-- carry on offering it unchanged.

alter table bike_type_locations
  add column access text not null default 'allowed'
    check (access in ('allowed', 'restricted'));

comment on column bike_type_locations.access is
  'allowed, or restricted: bookable, but each booking needs its coach''s approval. No row means not allowed.';

-- E-MTB (its fixed id from 20261112155540) was not allowed at several
-- locations only because there was no middle ground. Of those, Fall Creek
-- stays not allowed; every other one becomes restricted. On a fresh database
-- there are no locations yet and this does nothing: the seed files carry the
-- same grid.
insert into bike_type_locations (bike_type_id, location_id, access)
select 'a37a8e19-4051-4113-94c9-ab0e7bb60e08', l.id, 'restricted'
from locations l
where exists (select 1 from bike_types where id = 'a37a8e19-4051-4113-94c9-ab0e7bb60e08')
  and l.id <> 'e63ae982-f960-481c-81cc-b6203954ac75'
  and l.name !~* '^\s*fall creek'
on conflict (bike_type_id, location_id) do nothing;

-- ─────────────────────────────────────────────
-- SAVING ONE LOCATION'S OFFERINGS
-- ─────────────────────────────────────────────
-- p_bike_type_ids is every bike type ridable there; p_restricted_bike_type_ids
-- the ones among them that are restricted. The restricted list defaults to
-- empty, so a caller still passing three arguments keeps working (and saves
-- everything as allowed).
drop function save_location_offerings(uuid, uuid[], uuid[]);

create or replace function save_location_offerings(
  p_location_id uuid,
  p_service_ids uuid[],
  p_bike_type_ids uuid[],
  p_restricted_bike_type_ids uuid[] default '{}'
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from locations where id = p_location_id) then
    raise exception 'Location not found' using errcode = 'P0002';
  end if;

  delete from service_locations where location_id = p_location_id;
  insert into service_locations (service_id, location_id)
  select distinct s, p_location_id from unnest(coalesce(p_service_ids, '{}')) as s;

  delete from bike_type_locations where location_id = p_location_id;
  insert into bike_type_locations (bike_type_id, location_id, access)
  select distinct b, p_location_id,
         case when b = any(coalesce(p_restricted_bike_type_ids, '{}')) then 'restricted' else 'allowed' end
  from unnest(coalesce(p_bike_type_ids, '{}')) as b;
end;
$$;

revoke execute on function save_location_offerings(uuid, uuid[], uuid[], uuid[]) from public, anon, authenticated;
grant execute on function save_location_offerings(uuid, uuid[], uuid[], uuid[]) to service_role;

-- ─────────────────────────────────────────────
-- A BOOKING THAT NEEDS ITS COACH'S APPROVAL
-- ─────────────────────────────────────────────
-- Set when the booking is made, from the level its bike type had at its
-- location then. The customer still pays at checkout and the time is held;
-- the lesson is accepted once the coach approves it. Staff moving a booking
-- later don't set it again: that move is already a staff decision.
alter table bookings
  add column needs_coach_approval boolean not null default false,
  add column coach_approved_at timestamptz,
  add column coach_approved_by uuid references coaches(id) on delete set null,
  add constraint bookings_approval_only_when_needed
    check (needs_coach_approval or (coach_approved_at is null and coach_approved_by is null));

comment on column bookings.needs_coach_approval is
  'Booked on a bike type restricted at its location: accepted once coach_approved_at is set.';

-- Every new booking, whichever checkout path wrote it.
create or replace function set_booking_needs_approval()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.needs_coach_approval := exists (
    select 1 from bike_type_locations
    where bike_type_id = new.bike_type_id
      and location_id = new.location_id
      and access = 'restricted'
  );
  new.coach_approved_at := null;
  new.coach_approved_by := null;
  return new;
end;
$$;

revoke execute on function set_booking_needs_approval() from public, anon, authenticated;

create trigger trg_set_booking_needs_approval
  before insert on bookings
  for each row execute function set_booking_needs_approval();

-- ─────────────────────────────────────────────
-- THE COACH'S ANSWER
-- ─────────────────────────────────────────────
-- Only the coach teaching the lesson approves it, and only while it is booked
-- and paid for or confirmed by check (not a checkout still being paid). An
-- unknown booking, another coach's, or one that needs no approval are all
-- the same "not found".
create or replace function approve_booking(p_booking_id uuid, p_coach_id uuid)
returns timestamptz
language plpgsql
set search_path = public
as $$
declare
  v_booking bookings%rowtype;
begin
  select * into v_booking from bookings
  where id = p_booking_id and coach_id = p_coach_id and needs_coach_approval
  for update;
  if not found then
    raise exception 'Booking not found' using errcode = 'P0002';
  end if;
  if v_booking.coach_approved_at is not null then
    raise exception 'This lesson is already approved.' using errcode = '55000';
  end if;
  if v_booking.status <> 'confirmed' then
    raise exception 'Only a booked lesson can be approved.' using errcode = '55000';
  end if;

  update bookings
  set coach_approved_at = now(), coach_approved_by = p_coach_id
  where id = p_booking_id;
  return now();
end;
$$;

revoke execute on function approve_booking(uuid, uuid) from public, anon, authenticated;
grant execute on function approve_booking(uuid, uuid) to service_role;

-- What a coach has waiting for their approval, soonest first. A lesson that
-- has already started isn't asked about any more.
create or replace function coach_pending_booking_approvals(p_coach_id uuid)
returns table (
  booking_id uuid,
  starts_at timestamptz,
  service_name text,
  bike_type_name text,
  location_name text,
  order_number bigint,
  customer_name text
)
language sql
stable
set search_path = public
as $$
  select b.id, b.starts_at, s.name, bt.name, l.name, o.order_number, c.name
  from bookings b
  join services s on s.id = b.service_id
  join bike_types bt on bt.id = b.bike_type_id
  left join locations l on l.id = b.location_id
  left join order_items oi on oi.id = b.order_item_id
  left join orders o on o.id = oi.order_id
  left join customers c on c.id = o.customer_id
  where b.coach_id = p_coach_id
    and b.needs_coach_approval
    and b.coach_approved_at is null
    and b.status = 'confirmed'
    and b.starts_at > now()
  order by b.starts_at;
$$;

revoke execute on function coach_pending_booking_approvals(uuid) from public, anon, authenticated;
grant execute on function coach_pending_booking_approvals(uuid) to service_role;
