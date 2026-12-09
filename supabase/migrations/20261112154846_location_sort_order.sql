-- Locations get an order, set on the Locations page, that every list of them
-- follows (the booking page's Location dropdown first), then by name.
--
-- No grant changes: locations is already granted select to anon and
-- authenticated at table level, which covers the new column.

alter table locations add column sort_order int not null default 0;

-- Existing locations keep the order they appeared in before: by name.
update locations l
set sort_order = ranked.position
from (select id, row_number() over (order by name, id) as position from locations) ranked
where ranked.id = l.id;

-- A new location goes to the end of the list, whichever endpoint wrote it.
create or replace function place_location_last()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  select coalesce(max(sort_order), 0) + 1 into new.sort_order from locations;
  return new;
end;
$$;

revoke execute on function place_location_last() from public, anon, authenticated;

create trigger trg_locations_place_last
  before insert on locations
  for each row execute function place_location_last();
