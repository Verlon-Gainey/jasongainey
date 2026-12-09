-- Admin tools: lesson prices per organization, and atomic saves for a
-- coach's teaching setup and for lessons.
--
-- Lesson prices per organization. The lesson catalog (services) stays one
-- shared list that admins manage; each organization chooses which lessons it
-- offers and sets its own price for them. services.price_cents becomes the
-- default price when an organization starts offering a lesson — the price a
-- customer pays is organization_services.price_cents for the coach's
-- organization.
--
-- A coach can only be booked for a lesson their organization offers (and
-- has active) and they teach (coach_services).

create table organization_services (
  organization_id uuid not null references organizations(id) on delete cascade,
  service_id uuid not null references services(id) on delete cascade,
  price_cents int not null check (price_cents >= 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (organization_id, service_id)
);

alter table organization_services enable row level security;

-- Prices are public, same as services.
create policy "public read organization_services" on organization_services for select using (true);

comment on column services.price_cents is
  'Default price when an organization starts offering this lesson. The price charged is organization_services.price_cents.';

-- Each organization offers the lessons its coaches already teach, at
-- today's price, so nothing changes for customers.
insert into organization_services (organization_id, service_id, price_cents)
select distinct c.organization_id, cs.service_id, s.price_cents
from coach_services cs
join coaches c on c.id = cs.coach_id
join services s on s.id = cs.service_id
where c.organization_id is not null
on conflict (organization_id, service_id) do nothing;

-- The price of a lesson with a given coach: their organization's active
-- price, or null when the organization doesn't offer it or the coach
-- doesn't teach it. Used for charges and bookings, and by the cart and
-- checkout to show the price. SECURITY DEFINER because coaches is locked
-- down (migration 0007); it only ever returns a public price.
create or replace function lesson_price_cents(p_service_id uuid, p_coach_id uuid)
returns int
language sql
stable
security definer
set search_path = public
as $$
  select os.price_cents
  from coaches c
  join organization_services os on os.organization_id = c.organization_id and os.service_id = p_service_id and os.active
  join coach_services cs on cs.coach_id = c.id and cs.service_id = p_service_id
  join services s on s.id = p_service_id and s.active
  where c.id = p_coach_id;
$$;

grant execute on function lesson_price_cents(uuid, uuid) to anon, authenticated, service_role;

-- ─────────────────────────────────────────────
-- ADMIN SAVES
-- Called only by the admin Edge Functions (service role), which check the
-- admin role and record the change in the audit log. Each save replaces
-- the related rows in one transaction.
-- ─────────────────────────────────────────────

-- A coach's lessons, locations and weekly hours. Lessons must be ones the
-- coach's organization offers; hours need a start before their end and
-- can't overlap on the same day. p_hours: [{day_of_week, start_time, end_time}].
create or replace function save_coach_teaching(
  p_coach_id uuid,
  p_service_ids uuid[],
  p_location_ids uuid[],
  p_hours jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_organization_id uuid;
  v_row jsonb;
begin
  select organization_id into v_organization_id from coaches where id = p_coach_id;
  if not found then
    raise exception 'Coach not found' using errcode = 'P0002';
  end if;

  if exists (
    select 1 from unnest(coalesce(p_service_ids, '{}')) as s(service_id)
    where not exists (
      select 1 from organization_services os
      where os.service_id = s.service_id and os.organization_id = v_organization_id and os.active
    )
  ) then
    raise exception 'A coach can only teach lessons their organization offers' using errcode = '22023';
  end if;

  for v_row in select * from jsonb_array_elements(coalesce(p_hours, '[]'::jsonb)) loop
    if (v_row ->> 'day_of_week') is null
       or (v_row ->> 'day_of_week')::int not between 0 and 6
       or nullif(v_row ->> 'start_time', '') is null
       or nullif(v_row ->> 'end_time', '') is null
       or (v_row ->> 'start_time')::time >= (v_row ->> 'end_time')::time then
      raise exception 'Each working-hours row needs a start time before its end time' using errcode = '22023';
    end if;
  end loop;

  if exists (
    select 1
    from jsonb_array_elements(coalesce(p_hours, '[]'::jsonb)) with ordinality as a(v, i)
    join jsonb_array_elements(coalesce(p_hours, '[]'::jsonb)) with ordinality as b(v, j) on a.i < b.j
    where (a.v ->> 'day_of_week') = (b.v ->> 'day_of_week')
      and (a.v ->> 'start_time')::time < (b.v ->> 'end_time')::time
      and (b.v ->> 'start_time')::time < (a.v ->> 'end_time')::time
  ) then
    raise exception 'Working hours on the same day overlap' using errcode = '22023';
  end if;

  delete from coach_services where coach_id = p_coach_id;
  insert into coach_services (coach_id, service_id)
  select distinct p_coach_id, s from unnest(coalesce(p_service_ids, '{}')) as s;

  delete from coach_locations where coach_id = p_coach_id;
  insert into coach_locations (coach_id, location_id)
  select distinct p_coach_id, l from unnest(coalesce(p_location_ids, '{}')) as l;

  delete from coach_weekly_hours where coach_id = p_coach_id;
  insert into coach_weekly_hours (coach_id, day_of_week, start_time, end_time)
  select p_coach_id, (h ->> 'day_of_week')::smallint, (h ->> 'start_time')::time, (h ->> 'end_time')::time
  from jsonb_array_elements(coalesce(p_hours, '[]'::jsonb)) as h;
end;
$$;

revoke execute on function save_coach_teaching(uuid, uuid[], uuid[], jsonb) from public, anon, authenticated;
grant execute on function save_coach_teaching(uuid, uuid[], uuid[], jsonb) to service_role;

-- A lesson in the shared catalog, where it's offered, and which
-- organizations offer it at what price. Returns the lesson id (new or
-- existing). p_lesson: {id?, name, description, duration_minutes,
-- buffer_after_minutes, category, max_riders, price_cents, active};
-- p_offerings: [{organization_id, offered, price_cents}]. An organization
-- that stops offering a lesson keeps its price row, turned off.
create or replace function save_lesson(p_lesson jsonb, p_location_ids uuid[], p_offerings jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid := nullif(p_lesson ->> 'id', '')::uuid;
  v_name text := nullif(trim(p_lesson ->> 'name'), '');
  v_duration int := (p_lesson ->> 'duration_minutes')::int;
  v_buffer int := coalesce((p_lesson ->> 'buffer_after_minutes')::int, 0);
  v_max_riders int := (p_lesson ->> 'max_riders')::int;
  v_price int := (p_lesson ->> 'price_cents')::int;
  v_offering jsonb;
begin
  if v_name is null then
    raise exception 'A lesson needs a name' using errcode = '22023';
  end if;
  if v_duration is null or v_duration <= 0 then
    raise exception 'The duration must be more than 0 minutes' using errcode = '22023';
  end if;
  if v_buffer < 0 then
    raise exception 'The buffer after a lesson can''t be negative' using errcode = '22023';
  end if;
  if v_max_riders is null or v_max_riders < 1 then
    raise exception 'A lesson needs room for at least 1 rider' using errcode = '22023';
  end if;
  if v_price is null or v_price < 0 then
    raise exception 'The default price can''t be negative' using errcode = '22023';
  end if;

  if v_id is null then
    insert into services (name, description, duration_minutes, buffer_after_minutes, price_cents, max_riders, is_group, category, active)
    values (
      v_name,
      nullif(trim(p_lesson ->> 'description'), ''),
      v_duration,
      v_buffer,
      v_price,
      v_max_riders,
      v_max_riders > 1,
      coalesce(nullif(p_lesson ->> 'category', ''), 'riding lessons'),
      coalesce((p_lesson ->> 'active')::boolean, true)
    )
    returning id into v_id;
  else
    update services
    set name = v_name,
        description = nullif(trim(p_lesson ->> 'description'), ''),
        duration_minutes = v_duration,
        buffer_after_minutes = v_buffer,
        price_cents = v_price,
        max_riders = v_max_riders,
        is_group = v_max_riders > 1,
        category = coalesce(nullif(p_lesson ->> 'category', ''), category),
        active = coalesce((p_lesson ->> 'active')::boolean, active)
    where id = v_id;
    if not found then
      raise exception 'Lesson not found' using errcode = 'P0002';
    end if;
  end if;

  delete from service_locations where service_id = v_id;
  insert into service_locations (service_id, location_id)
  select distinct v_id, l from unnest(coalesce(p_location_ids, '{}')) as l;

  for v_offering in select * from jsonb_array_elements(coalesce(p_offerings, '[]'::jsonb)) loop
    if coalesce((v_offering ->> 'offered')::boolean, false) then
      if (v_offering ->> 'price_cents') is null or (v_offering ->> 'price_cents')::int < 0 then
        raise exception 'Each organization offering a lesson needs a price' using errcode = '22023';
      end if;
      insert into organization_services (organization_id, service_id, price_cents, active)
      values ((v_offering ->> 'organization_id')::uuid, v_id, (v_offering ->> 'price_cents')::int, true)
      on conflict (organization_id, service_id) do update
        set price_cents = excluded.price_cents, active = true, updated_at = now();
    else
      update organization_services
      set active = false, updated_at = now()
      where organization_id = (v_offering ->> 'organization_id')::uuid and service_id = v_id and active;
    end if;
  end loop;

  return v_id;
end;
$$;

revoke execute on function save_lesson(jsonb, uuid[], jsonb) from public, anon, authenticated;
grant execute on function save_lesson(jsonb, uuid[], jsonb) to service_role;
