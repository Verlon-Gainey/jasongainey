-- A site admin can also be a coach.
--
-- profiles.role is one value, and profiles_coach_role_requires_coach_id
-- (migration 0009) allowed a coach_id only on role = 'coach'. So someone who
-- runs the site and also teaches had to pick: admin, and lose their own
-- calendar, seat requests and dashboard as a coach; or coach, and lose site
-- admin.
--
-- Now an admin profile MAY carry a coach_id: the coach record that login is.
-- Admin rights are unchanged (every organization), and the coach link turns
-- on what is about the coach themselves — their seat requests to answer,
-- "(you)" on the calendar, their own calendar warning on the dashboard.
-- A coach login still must have a coach_id, and a customer never has one.
alter table profiles drop constraint profiles_coach_role_requires_coach_id;
alter table profiles add constraint profiles_coach_role_requires_coach_id
  check (
    (role = 'coach' and coach_id is not null)
    or (role = 'customer' and coach_id is null)
    or role = 'admin'
  );

-- A coach record has at most one login. manage-users and manage-coaches
-- already refuse a second one; with admins now able to hold a coach link too
-- there are more ways in, so the database holds the line.
create unique index profiles_coach_id_key on profiles (coach_id) where coach_id is not null;

-- delete_coach (0038) unlinked a deleted coach's login by dropping it to
-- customer. For an admin who is also that coach, that would take away site
-- admin; they only lose the coach link.
create or replace function delete_coach(p_coach_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
  v_bookings int;
begin
  select name into v_name from coaches where id = p_coach_id;
  if v_name is null then
    raise exception 'Coach not found' using errcode = 'P0002';
  end if;

  select count(*) into v_bookings from bookings where coach_id = p_coach_id;

  if v_bookings = 0 then
    update profiles
       set role = case when role = 'coach' then 'customer' else role end,
           coach_id = null
     where coach_id = p_coach_id;
    delete from coaches where id = p_coach_id;
    return jsonb_build_object('outcome', 'deleted', 'name', v_name, 'bookings', 0);
  end if;

  update coaches set active = false, is_org_admin = false where id = p_coach_id;
  return jsonb_build_object('outcome', 'retired', 'name', v_name, 'bookings', v_bookings);
end;
$$;

revoke execute on function delete_coach(uuid) from public, anon, authenticated;
grant execute on function delete_coach(uuid) to service_role;
