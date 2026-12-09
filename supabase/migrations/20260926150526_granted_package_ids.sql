-- The invitation-only packages the signed-in customer has been granted, by
-- their own entries in package_access and nothing else.
--
-- The packages table can't answer this: org admins read every package of
-- their organization (0033), and has_package_access lets them through too,
-- so a restricted package would show on Book Now to a staff member who was
-- never granted it — and who checkout would then refuse, since it checks
-- only the grants (0035). Book Now lists a restricted package only when its
-- id is in this set, matching what checkout will accept.
create or replace function granted_package_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select distinct a.package_id
  from package_access a
  where auth.uid() is not null
    and access_rule_matches(a.name, a.email, current_person_name(), auth.jwt() ->> 'email');
$$;

revoke execute on function granted_package_ids() from public, anon, authenticated;
grant execute on function granted_package_ids() to authenticated;
