-- Saves all of a booking's riders for the manage-riders page: Rider 1 (the
-- primary rider) can be edited but never removed, and every other rider is
-- replaced with the submitted list — all in one transaction.
--
-- Supersedes replace_additional_riders (migration 0016), which only handled
-- additional riders. That function is left in place so the deployed
-- manage-riders function keeps working until it's redeployed to call this
-- one; it can be dropped in a later migration.
--
-- Only the service role (the manage-riders Edge Function, after verifying
-- the caller owns the order) can call this.
create or replace function save_booking_riders(p_booking_id uuid, p_primary jsonb, p_additional jsonb)
returns setof riders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_max_riders int;
  v_primary_id uuid;
  v_new_count int := jsonb_array_length(coalesce(p_additional, '[]'::jsonb));
begin
  select s.max_riders into v_max_riders
  from bookings b join services s on s.id = b.service_id
  where b.id = p_booking_id;
  if v_max_riders is null then
    raise exception 'Booking not found' using errcode = 'P0002';
  end if;

  select id into v_primary_id
  from riders
  where booking_id = p_booking_id and is_primary
  order by created_at
  limit 1;
  if v_primary_id is null then
    raise exception 'Rider 1 is missing from this booking' using errcode = 'P0002';
  end if;

  if 1 + v_new_count > v_max_riders then
    raise exception 'This lesson allows up to % riders', v_max_riders using errcode = 'P0001';
  end if;

  -- Rider 1 is updated in place (never deleted — enforce_rider_rules also
  -- blocks that). A null p_primary leaves Rider 1 unchanged.
  if p_primary is not null then
    if nullif(trim(p_primary ->> 'name'), '') is null or nullif(trim(p_primary ->> 'email'), '') is null then
      raise exception 'Rider 1 needs a name and an email address' using errcode = 'P0001';
    end if;
    update riders
    set name = trim(p_primary ->> 'name'),
        email = lower(trim(p_primary ->> 'email')),
        phone = nullif(trim(p_primary ->> 'phone'), '')
    where id = v_primary_id;
  end if;

  delete from riders where booking_id = p_booking_id and not is_primary;

  insert into riders (booking_id, name, email, phone, is_minor, parent_name, parent_email)
  select
    p_booking_id,
    trim(r ->> 'name'),
    lower(trim(r ->> 'email')),
    nullif(trim(r ->> 'phone'), ''),
    coalesce((r ->> 'is_minor')::boolean, false),
    nullif(trim(r ->> 'parent_name'), ''),
    nullif(lower(trim(r ->> 'parent_email')), '')
  from jsonb_array_elements(coalesce(p_additional, '[]'::jsonb)) as r;

  return query select * from riders where booking_id = p_booking_id order by is_primary desc, created_at;
end;
$$;

revoke execute on function save_booking_riders(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function save_booking_riders(uuid, jsonb, jsonb) to service_role;
