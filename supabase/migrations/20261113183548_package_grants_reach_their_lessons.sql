-- A package a customer may buy makes its lessons visible to them, even an
-- invitation-only lesson they were never granted on its own.
--
-- Package checkout already asks only about the package (0035), and
-- redeeming a credit asks about neither. The browser was the blocker: the
-- services read policy (0034) hid an invitation-only lesson from anyone
-- without a lesson grant, so Book Now couldn't load the package's lessons and
-- dropped the package. Granting a package now reaches the lessons inside it.
--
-- A lesson is now readable when it is open, granted directly, or part of
--   * an active package the customer may see: open to everyone, or granted
--     to them (has_package_access, which also lets the package's own org
--     admins through), or
--   * a package they have already bought, so its credits stay schedulable
--     after the grant is taken away.
--
-- Reading a lesson is not the same as being offered it on its own. Book Now
-- lists an invitation-only lesson by itself only when its id is in
-- granted_lesson_ids(), which is the direct grants alone, exactly what
-- lesson checkout accepts (person_has_lesson_access, 0035). Every other
-- invitation-only lesson it reads is there only for the packages that contain
-- it.

create or replace function has_lesson_access_through_package(p_service_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
      select 1
      from package_services ps
      join packages p on p.id = ps.package_id
      where ps.service_id = p_service_id
        and p.active
        and (not p.restricted or has_package_access(p.id))
    )
    or exists (
      select 1
      from package_purchase_items i
      join package_purchases pp on pp.id = i.purchase_id
      where i.service_id = p_service_id
        and auth.uid() is not null
        and pp.profile_id = auth.uid()
    );
$$;

revoke execute on function has_lesson_access_through_package(uuid) from public;
-- The read policy calls it, so signed-out visitors need it too; with no
-- account it reaches only lessons in open packages.
grant execute on function has_lesson_access_through_package(uuid) to anon, authenticated;

drop policy "public read services" on services;
create policy "public read services" on services
  for select using (
    active and (not restricted or has_lesson_access(id) or has_lesson_access_through_package(id))
  );

-- The invitation-only lessons granted to the signed-in customer by their own
-- entries in lesson_access and nothing else, for the same reason as
-- granted_package_ids (20260926150526). The services table can't answer it:
-- it now also returns lessons reached through a package, and
-- has_lesson_access lets site admins see every lesson, which lesson checkout
-- would then refuse.
create or replace function granted_lesson_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select distinct a.service_id
  from lesson_access a
  where auth.uid() is not null
    and access_rule_matches(a.name, a.email, current_person_name(), auth.jwt() ->> 'email');
$$;

revoke execute on function granted_lesson_ids() from public, anon, authenticated;
grant execute on function granted_lesson_ids() to authenticated;
