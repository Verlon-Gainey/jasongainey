-- Saves a booking's additional riders (everyone except the primary rider)
-- in one transaction, for the manage-riders page.
--
-- The manage-riders function previously deleted the additional riders and
-- then inserted the new list as two separate calls, so if the insert failed
-- (e.g. over the lesson's rider limit) the deleted riders were simply lost.
-- Here the delete and insert commit or roll back together, and the limit is
-- checked up front with a clear message. The primary rider is never touched
-- (enforce_rider_rules also blocks deleting it).
--
-- Only the service role (the manage-riders Edge Function, after verifying
-- the caller owns the order) can call this.
create or replace function replace_additional_riders(p_booking_id uuid, p_riders jsonb)
returns setof riders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_max_riders int;
  v_primary_count int;
  v_new_count int := jsonb_array_length(coalesce(p_riders, '[]'::jsonb));
begin
  select s.max_riders into v_max_riders
  from bookings b join services s on s.id = b.service_id
  where b.id = p_booking_id;
  if v_max_riders is null then
    raise exception 'Booking not found' using errcode = 'P0002';
  end if;

  select count(*) into v_primary_count from riders where booking_id = p_booking_id and is_primary;

  if v_primary_count + v_new_count > v_max_riders then
    raise exception 'This lesson allows up to % riders', v_max_riders using errcode = 'P0001';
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
  from jsonb_array_elements(coalesce(p_riders, '[]'::jsonb)) as r;

  return query select * from riders where booking_id = p_booking_id order by is_primary desc, created_at;
end;
$$;

revoke execute on function replace_additional_riders(uuid, jsonb) from public, anon, authenticated;
grant execute on function replace_additional_riders(uuid, jsonb) to service_role;
