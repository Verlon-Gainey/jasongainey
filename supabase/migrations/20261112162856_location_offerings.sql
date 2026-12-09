-- What a location offers is now edited one location at a time: a card per
-- location on the Locations page, holding both its lessons
-- (service_locations) and its bike types (bike_type_locations). The
-- whole-grid save from 20261112155540 is replaced by this one, which saves a
-- single location's two lists together.

drop function save_location_grid(text, jsonb);

create or replace function save_location_offerings(p_location_id uuid, p_service_ids uuid[], p_bike_type_ids uuid[])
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
  insert into bike_type_locations (bike_type_id, location_id)
  select distinct b, p_location_id from unnest(coalesce(p_bike_type_ids, '{}')) as b;
end;
$$;

revoke execute on function save_location_offerings(uuid, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function save_location_offerings(uuid, uuid[], uuid[]) to service_role;
