-- Deleting a location, the same way a lesson can be deleted (0036).
--
-- Locations were never deletable — bookings and events point at them, so
-- they're hidden or disabled instead (migration 0001). That still holds for
-- any location with history; one added by mistake, or never used, can now go:
--   bookings — a lesson happened or is booked there
--   events   — an event is or was held there
-- Which coaches teach there and which lessons are taught there go with it
-- (both already `on delete cascade`).
--
-- Called by manage-catalog (service role) for site admins, which records the
-- deletion in the audit log.
create or replace function delete_location(p_location_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
begin
  select name into v_name from locations where id = p_location_id;
  if v_name is null then
    raise exception 'Location not found' using errcode = 'P0002';
  end if;

  if exists (select 1 from bookings where location_id = p_location_id) then
    raise exception '% has lessons booked there, so it can''t be deleted. Hide or disable it instead.', v_name
      using errcode = '55000';
  end if;
  if exists (select 1 from events where location_id = p_location_id) then
    raise exception '% has events there, so it can''t be deleted. Hide or disable it instead.', v_name
      using errcode = '55000';
  end if;

  delete from locations where id = p_location_id;
end;
$$;

revoke execute on function delete_location(uuid) from public, anon, authenticated;
grant execute on function delete_location(uuid) to service_role;
