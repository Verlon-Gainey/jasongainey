-- An extra rider is the coach's call, not the customer's.
--
-- Selling a seat beyond the lesson's size changes the lesson: a private
-- lesson for three becomes one for four, and whether that still works is
-- something only the person teaching it knows. So the seat is no longer
-- bought on demand — it is REQUESTED, the coach approves or declines, and
-- only then is there anything to pay for.
--
-- The order that follows from that:
--
--   1. The customer asks, from the booking flow or from Manage Riders.
--      Nothing is charged and nobody is seated. The price is quoted now and
--      honoured later, so a catalogue change between asking and paying
--      cannot move the number the customer was shown.
--   2. The coach — the one teaching that lesson, and nobody else — approves
--      or declines it from their dashboard. They are emailed when it arrives.
--   3. On approval the customer is emailed and can pay. Paying creates the
--      order item that buys the slot and seats the rider, through the same
--      add_rider_extension the admin path uses.
--   4. On decline the customer is emailed and that is the end of it. No card
--      was taken, so there is nothing to refund and no fee to swallow.
--
-- A request nobody answers before the lesson starts is moot rather than
-- expired-by-cron: every path below refuses to act on a lesson that has
-- begun, and the dashboard only shows requests for lessons still to come.

create table rider_seat_requests (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references bookings(id) on delete cascade,

  -- Who asked. The buyer, usually — the reply goes here.
  requested_by_name  text not null,
  requested_by_email text not null,

  -- Who would take the seat. Held here rather than in riders until it is
  -- paid for: a rider row is somebody who IS on the lesson.
  rider_name         text not null,
  rider_email        text not null,
  rider_phone        text,
  rider_is_minor     boolean not null default false,
  rider_parent_name  text,
  rider_parent_email text,

  -- Quoted when the request is made and charged unchanged when it is paid.
  price_cents integer not null check (price_cents >= 0),

  status text not null default 'pending'
    check (status in ('pending', 'approved', 'declined', 'paid')),
  decided_at timestamptz,
  decided_by_coach_id uuid references coaches(id),
  decline_reason text,
  -- The order that paid for the seat, once one has.
  order_id uuid references orders(id),
  paid_at timestamptz,

  created_at timestamptz not null default now(),

  -- A decision is a coach, a time and a status, together or not at all.
  constraint rider_seat_requests_decision check (
    (status = 'pending') = (decided_at is null)
    and (decided_at is null) = (decided_by_coach_id is null)),
  -- Paid means there is an order behind it; anything else means there is not.
  constraint rider_seat_requests_payment check (
    (status = 'paid') = (order_id is not null)
    and (order_id is null) = (paid_at is null)),
  constraint rider_seat_requests_decline_reason check (
    status = 'declined' or decline_reason is null),
  constraint rider_seat_requests_identity check (
    btrim(rider_name) <> '' and btrim(rider_email) <> ''
    and btrim(requested_by_name) <> '' and btrim(requested_by_email) <> '')
);

create index idx_rider_seat_requests_booking on rider_seat_requests (booking_id);
-- The dashboard's question: what is waiting for me?
create index idx_rider_seat_requests_pending on rider_seat_requests (status) where status = 'pending';

comment on table rider_seat_requests is
  'A customer asking to put one more rider on a lesson than it allows. The '
  'coach teaching it decides; payment only happens after approval, and the '
  'rider is seated only once paid.';

alter table rider_seat_requests enable row level security;
-- No policies: the Edge Functions reach this on the service role, as they do
-- for orders and bookings, and apply their own authorization.

-- ─────────────────────────────────────────────
-- Asking
-- ─────────────────────────────────────────────
-- Refused when the lesson has started or been cancelled, when the lesson
-- still has room (nothing to buy — just add the rider), when the seats
-- already sold plus the ones already asked for would pass the cap, and when
-- the same person is already waiting on an answer.
create or replace function request_rider_seat(p_booking_id uuid, p_requester jsonb, p_rider jsonb)
returns rider_seat_requests
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking bookings%rowtype;
  v_seated int;
  v_allowance int;
  v_outstanding int;
  v_sold int;
  v_request rider_seat_requests;
  v_rider_email text := lower(nullif(trim(p_rider ->> 'email'), ''));
  v_rider_name text := nullif(trim(p_rider ->> 'name'), '');
begin
  select * into v_booking from bookings where id = p_booking_id;
  if not found then
    raise exception 'Lesson not found' using errcode = 'P0002';
  end if;
  if v_booking.status = 'cancelled' then
    raise exception 'That lesson was cancelled' using errcode = 'P0001';
  end if;
  if v_booking.starts_at <= now() then
    raise exception 'That lesson has already started' using errcode = 'P0001';
  end if;
  if v_rider_name is null or v_rider_email is null then
    raise exception 'An extra rider needs a name and an email address' using errcode = 'P0001';
  end if;

  select count(*) into v_seated from riders where booking_id = p_booking_id;
  v_allowance := booking_rider_allowance(p_booking_id);
  if v_seated < v_allowance then
    raise exception 'This lesson still has room — add the rider rather than buying a seat'
      using errcode = 'P0001';
  end if;

  -- The cap counts what has been sold and what is still waiting on an answer,
  -- so three people cannot each be told yes for the last seat.
  v_sold := v_allowance - (select s.max_riders from services s where s.id = v_booking.service_id);
  select count(*) into v_outstanding
  from rider_seat_requests
  where booking_id = p_booking_id and status in ('pending', 'approved');
  if v_sold + v_outstanding >= max_extra_riders() then
    raise exception 'This lesson can take at most % extra riders, and they are all spoken for',
      max_extra_riders() using errcode = 'P0001';
  end if;

  if exists (
    select 1 from rider_seat_requests
    where booking_id = p_booking_id
      and lower(rider_email) = v_rider_email
      and status in ('pending', 'approved')
  ) then
    raise exception 'There is already a request for that rider on this lesson' using errcode = 'P0001';
  end if;

  insert into rider_seat_requests (
    booking_id, requested_by_name, requested_by_email,
    rider_name, rider_email, rider_phone, rider_is_minor, rider_parent_name, rider_parent_email,
    price_cents
  )
  values (
    p_booking_id,
    nullif(trim(p_requester ->> 'name'), ''),
    lower(nullif(trim(p_requester ->> 'email'), '')),
    v_rider_name,
    v_rider_email,
    nullif(trim(p_rider ->> 'phone'), ''),
    coalesce((p_rider ->> 'is_minor')::boolean, false),
    nullif(trim(p_rider ->> 'parent_name'), ''),
    nullif(lower(trim(p_rider ->> 'parent_email')), ''),
    booking_extra_rider_price_cents(p_booking_id)
  )
  returning * into v_request;

  return v_request;
end;
$$;

-- ─────────────────────────────────────────────
-- Deciding
-- ─────────────────────────────────────────────
-- The coach teaching the lesson, and nobody else. Not an admin: the question
-- is whether this coach can take another rider on this ride, and an admin
-- answering it on their behalf is a guess wearing authority.
create or replace function decide_rider_seat_request(
  p_request_id uuid,
  p_coach_id uuid,
  p_approve boolean,
  p_reason text default null
)
returns rider_seat_requests
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request rider_seat_requests;
  v_booking bookings%rowtype;
begin
  select * into v_request from rider_seat_requests where id = p_request_id for update;
  if not found then
    raise exception 'Request not found' using errcode = 'P0002';
  end if;
  if v_request.status <> 'pending' then
    raise exception 'That request has already been answered' using errcode = '55000';
  end if;

  select * into v_booking from bookings where id = v_request.booking_id;
  if v_booking.coach_id <> p_coach_id then
    -- Same message a missing request gets: a coach poking at ids learns
    -- nothing about other coaches' lessons.
    raise exception 'Request not found' using errcode = 'P0002';
  end if;
  if v_booking.status = 'cancelled' then
    raise exception 'That lesson was cancelled' using errcode = 'P0001';
  end if;
  if v_booking.starts_at <= now() then
    raise exception 'That lesson has already started' using errcode = 'P0001';
  end if;

  update rider_seat_requests
     set status = case when p_approve then 'approved' else 'declined' end,
         decided_at = now(),
         decided_by_coach_id = p_coach_id,
         decline_reason = case when p_approve then null else nullif(trim(p_reason), '') end
   where id = p_request_id
   returning * into v_request;

  return v_request;
end;
$$;

-- ─────────────────────────────────────────────
-- Paying
-- ─────────────────────────────────────────────
-- Only after approval, only at the price quoted, and only once. The order is
-- created and paid by the caller through the usual checkout machinery; this
-- turns an approved request into a bought slot and a seated rider.
create or replace function pay_rider_seat_request(p_request_id uuid, p_order_id uuid)
returns riders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request rider_seat_requests;
  v_booking bookings%rowtype;
  v_rider riders;
begin
  select * into v_request from rider_seat_requests where id = p_request_id for update;
  if not found then
    raise exception 'Request not found' using errcode = 'P0002';
  end if;
  if v_request.status = 'paid' then
    raise exception 'That seat has already been paid for' using errcode = '55000';
  end if;
  if v_request.status <> 'approved' then
    raise exception 'That request has not been approved' using errcode = '55000';
  end if;

  select * into v_booking from bookings where id = v_request.booking_id;
  if v_booking.status = 'cancelled' then
    raise exception 'That lesson was cancelled' using errcode = 'P0001';
  end if;
  if v_booking.starts_at <= now() then
    raise exception 'That lesson has already started' using errcode = 'P0001';
  end if;

  v_rider := add_rider_extension(
    v_request.booking_id,
    p_order_id,
    jsonb_build_object(
      'name', v_request.rider_name,
      'email', v_request.rider_email,
      'phone', v_request.rider_phone,
      'is_minor', v_request.rider_is_minor,
      'parent_name', v_request.rider_parent_name,
      'parent_email', v_request.rider_parent_email
    )
  );

  update rider_seat_requests
     set status = 'paid', order_id = p_order_id, paid_at = now()
   where id = p_request_id;

  return v_rider;
end;
$$;

-- ─────────────────────────────────────────────
-- What is waiting for a coach
-- ─────────────────────────────────────────────
-- Requests on this coach's lessons that have not happened yet. A request
-- nobody answered before the lesson started simply stops appearing — there
-- is nothing useful left to decide.
create or replace function coach_pending_seat_requests(p_coach_id uuid)
returns table (
  id uuid,
  booking_id uuid,
  starts_at timestamptz,
  service_name text,
  location_name text,
  rider_name text,
  rider_email text,
  requested_by_name text,
  price_cents integer,
  seated_riders integer,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select r.id, r.booking_id, b.starts_at, s.name, l.name,
         r.rider_name, r.rider_email, r.requested_by_name, r.price_cents,
         (select count(*)::int from riders ri where ri.booking_id = b.id),
         r.created_at
  from rider_seat_requests r
  join bookings b on b.id = r.booking_id
  join services s on s.id = b.service_id
  left join locations l on l.id = b.location_id
  where r.status = 'pending'
    and b.coach_id = p_coach_id
    and b.status <> 'cancelled'
    and b.starts_at > now()
  order by b.starts_at;
$$;

revoke execute on function request_rider_seat(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function request_rider_seat(uuid, jsonb, jsonb) to service_role;
revoke execute on function decide_rider_seat_request(uuid, uuid, boolean, text) from public, anon, authenticated;
grant execute on function decide_rider_seat_request(uuid, uuid, boolean, text) to service_role;
revoke execute on function pay_rider_seat_request(uuid, uuid) from public, anon, authenticated;
grant execute on function pay_rider_seat_request(uuid, uuid) to service_role;
revoke execute on function coach_pending_seat_requests(uuid) from public, anon, authenticated;
grant execute on function coach_pending_seat_requests(uuid) to service_role;

-- ─────────────────────────────────────────────
-- Asking from the booking flow
-- ─────────────────────────────────────────────
-- Somebody adding riders while booking can run out of room before they run
-- out of people. The lesson is still booked and paid for now, with the riders
-- that fit; the ones that do not become pending requests, cost nothing yet,
-- and wait for the coach.
--
-- Splitting them HERE rather than in the browser means the client cannot
-- decide who gets a seat and who gets a request — the first max_riders of the
-- list are seated, in the order the customer entered them, and the rest ask.
-- create_lesson_checkout needs no change: it prices lessons, and a request
-- costs nothing until the coach says yes.
drop function if exists lesson_session_insert(uuid, uuid, int, jsonb, text);

create or replace function lesson_session_insert(
  p_order_id uuid,
  p_service_id uuid,
  p_price_cents int,
  p_session jsonb,
  p_status text
)
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_order_item_id uuid;
  v_booking_id uuid;
  v_service_name text;
  v_max_riders int;
  v_rider_count int := jsonb_array_length(coalesce(p_session -> 'riders', '[]'::jsonb));
  v_extra int;
  v_buyer_name text;
  v_buyer_email text;
  v_starts_at timestamptz := (p_session ->> 'starts_at')::timestamptz;
  v_ends_at timestamptz := (p_session ->> 'ends_at')::timestamptz;
  v_rider jsonb;
  v_index int := 0;
begin
  select name, max_riders into v_service_name, v_max_riders from services where id = p_service_id;
  -- Who is asking: the person whose order this is. Already in hand, so the
  -- caller does not have to pass the buyer down a second time.
  select c.name, c.email into v_buyer_name, v_buyer_email
  from orders o join customers c on c.id = o.customer_id
  where o.id = p_order_id;
  if v_starts_at is null or v_ends_at is null or v_ends_at <= v_starts_at then
    raise exception '%: the session needs a start before its end.', v_service_name using errcode = '22023';
  end if;
  if v_rider_count = 0 then
    raise exception '%: at least one rider is required.', v_service_name using errcode = '22023';
  end if;

  v_extra := greatest(v_rider_count - v_max_riders, 0);
  if v_extra > max_extra_riders() then
    raise exception '%: this lesson takes % riders, and at most % more can be asked for.',
      v_service_name, v_max_riders, max_extra_riders() using errcode = '22023';
  end if;

  insert into order_items (order_id, service_id, quantity, unit_price_cents)
  values (p_order_id, p_service_id, 1, p_price_cents)
  returning id into v_order_item_id;

  insert into bookings (order_item_id, coach_id, location_id, service_id, starts_at, ends_at, status)
  values (
    v_order_item_id,
    (p_session ->> 'coach_id')::uuid,
    (p_session ->> 'location_id')::uuid,
    p_service_id,
    v_starts_at,
    v_ends_at,
    p_status
  )
  returning id into v_booking_id;

  for v_rider in select * from jsonb_array_elements(p_session -> 'riders') loop
    if v_index < v_max_riders then
      insert into riders (booking_id, name, email, phone, is_minor, parent_name, parent_email)
      values (
        v_booking_id,
        trim(v_rider ->> 'name'),
        trim(v_rider ->> 'email'),
        nullif(trim(v_rider ->> 'phone'), ''),
        coalesce((v_rider ->> 'is_minor')::boolean, false),
        nullif(trim(v_rider ->> 'parent_name'), ''),
        nullif(trim(v_rider ->> 'parent_email'), '')
      );
    else
      -- Beyond the lesson's size: asked for, not sold. Nothing is charged
      -- for these on this order.
      perform request_rider_seat(
        v_booking_id,
        jsonb_build_object(
          'name', coalesce(nullif(trim(v_buyer_name), ''), trim(v_rider ->> 'name')),
          'email', coalesce(nullif(trim(v_buyer_email), ''), trim(v_rider ->> 'email'))
        ),
        v_rider
      );
    end if;
    v_index := v_index + 1;
  end loop;

  return v_booking_id;
end;
$$;

