-- Deleting a lesson from the catalog.
--
-- Until now a lesson could only be deactivated, which keeps it out of the
-- booking flow but leaves it on the Lessons page forever — awkward for one
-- added by mistake or never sold. A lesson can be deleted only when nothing
-- depends on it:
--   bookings / order_items        — it was booked or sold; the history has to
--     stay, so deactivate it instead
--   package_services              — a package includes it; take it out of the
--     package first (or delete the package)
--   package_purchase_items        — a package sold with it in
-- Its setup goes with it: which organizations offer it, which coaches teach
-- it, where it's taught, its check payment rule and its access grants (all
-- already `on delete cascade`).
--
-- Called by manage-catalog (service role) for site admins, which records the
-- deletion in the audit log.
create or replace function delete_lesson(p_service_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
  v_bookings int;
  v_package text;
begin
  select name into v_name from services where id = p_service_id;
  if v_name is null then
    raise exception 'Lesson not found' using errcode = 'P0002';
  end if;

  select count(*) into v_bookings
  from bookings where service_id = p_service_id;
  if v_bookings = 0 then
    select count(*) into v_bookings from order_items where service_id = p_service_id;
  end if;
  if v_bookings > 0 then
    raise exception '% has been booked, so it can''t be deleted. Deactivate it instead.', v_name using errcode = '55000';
  end if;

  select p.name into v_package
  from package_services ps join packages p on p.id = ps.package_id
  where ps.service_id = p_service_id
  order by p.name
  limit 1;
  if v_package is not null then
    raise exception '% is in the % package. Remove it from the package first.', v_name, v_package using errcode = '55000';
  end if;

  if exists (select 1 from package_purchase_items where service_id = p_service_id) then
    raise exception '% was sold in a package, so it can''t be deleted. Deactivate it instead.', v_name
      using errcode = '55000';
  end if;

  delete from services where id = p_service_id;
end;
$$;

revoke execute on function delete_lesson(uuid) from public, anon, authenticated;
grant execute on function delete_lesson(uuid) to service_role;
