-- Deleting a coach, the same way a lesson (0036) and a location (0037) can be.
--
-- Coaches were never deletable: bookings point at them, and bookings.coach_id
-- is not null with no cascade (migration 0001), so removing a coach with any
-- history behind them would take the orders built on those bookings with it.
-- A coach added by mistake, or one who never took a lesson, can now go
-- outright.
--
-- A coach who HAS bookings is retired rather than refused: made inactive and
-- stripped of org admin rights. That's what an admin would otherwise have to
-- do by hand — it takes the coach out of booking and out of their
-- organization's settings while leaving every past order intact.
--
-- What goes with a deleted coach: their weekly hours, the lessons they teach
-- and where they teach them (all already `on delete cascade`), and their
-- Google Calendar tokens, which live on the coach row. Their login is
-- unlinked rather than deleted — the person keeps their account, it just
-- stops being a coach login, which means dropping back to the customer role:
-- profiles_coach_role_requires_coach_id (migration 0009) ties role = 'coach'
-- and coach_id together in both directions, so clearing one without the other
-- is refused. Payment attempts keep their record and lose the coach reference
-- (`on delete set null`).
--
-- Either way the database still insists that every organization with an
-- active coach keeps an active org admin (trg_enforce_org_admin_present,
-- migration 0033, which already fires on delete as well as on update).
-- Deleting or retiring the last one is refused, naming the organization and
-- saying to make another coach an org admin first.
--
-- Called by manage-coaches (service role) for site admins, which records what
-- happened in the audit log.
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
    update profiles set role = 'customer', coach_id = null where coach_id = p_coach_id;
    delete from coaches where id = p_coach_id;
    return jsonb_build_object('outcome', 'deleted', 'name', v_name, 'bookings', 0);
  end if;

  update coaches set active = false, is_org_admin = false where id = p_coach_id;
  return jsonb_build_object('outcome', 'retired', 'name', v_name, 'bookings', v_bookings);
end;
$$;

revoke execute on function delete_coach(uuid) from public, anon, authenticated;
grant execute on function delete_coach(uuid) to service_role;
