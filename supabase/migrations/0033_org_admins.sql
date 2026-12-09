-- Org admins: coaches who manage their own organization's settings.
--
--   coaches.is_org_admin — set by site admins on the coach's page. An org
--     admin manages, for their own organization only: which lessons it
--     offers and at what price, packages, check payments, scheduling
--     settings (including package validity) and the checkout page message.
--     Site admins (profiles.role = 'admin') can do all of it for every
--     organization. Other coaches keep Orders, Payments, Forms Status,
--     Calendar and their own Google Calendar.
--   Every organization with an active coach keeps at least one active org
--     admin: an organization's first active coach (a new coach, one moved in
--     or one reactivated where there's no org admin) becomes its org admin,
--     and unticking, deactivating, moving or deleting the last one is
--     refused. Existing coaches — each the only coach in their organization —
--     become org admins.
--   is_org_admin_for(organization) — whether the signed-in user may manage
--     that organization; used by row security and the check payment save.
--
-- Check payments become per organization. The allowed lessons and buyers
-- were site-wide lists (migration 0013); each rule now belongs to one
-- organization, and checkout only uses the booked coach's organization's
-- rules. Existing rules are copied to every organization, so what's offered
-- doesn't change. Packages already belong to an organization (0032). The
-- save takes the organization and replaces only its rules; the site-wide
-- versions are dropped, since they would erase every organization's rules.
--
-- Lesson offerings and packages are saved by Edge Functions (service role)
-- after checking the caller is an org admin for that organization:
-- save_organization_offerings, save_package and delete_package.

-- ─────────────────────────────────────────────
-- ORG ADMINS
-- ─────────────────────────────────────────────
alter table coaches add column is_org_admin boolean not null default false;

update coaches set is_org_admin = true;

create or replace function promote_first_org_admin() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.active
     and new.organization_id is not null
     and (tg_op = 'INSERT' or old.organization_id is distinct from new.organization_id or not old.active)
     and not exists (
       select 1 from coaches
       where organization_id = new.organization_id and active and is_org_admin and id <> new.id
     )
  then
    new.is_org_admin := true;
  end if;
  return new;
end;
$$;

create trigger trg_promote_first_org_admin
  before insert or update of organization_id, active on coaches
  for each row execute function promote_first_org_admin();

create or replace function enforce_org_admin_present() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_organization_id uuid;
begin
  foreach v_organization_id in array array_remove(array[
    case when tg_op <> 'INSERT' then old.organization_id end,
    case when tg_op <> 'DELETE' then new.organization_id end
  ], null) loop
    if exists (select 1 from coaches where organization_id = v_organization_id and active)
       and not exists (select 1 from coaches where organization_id = v_organization_id and active and is_org_admin)
    then
      raise exception '% needs at least one active org admin. Make another coach an org admin first.',
        (select name from organizations where id = v_organization_id)
        using errcode = '23514';
    end if;
  end loop;
  return null;
end;
$$;

create trigger trg_enforce_org_admin_present
  after insert or update of organization_id, active, is_org_admin or delete on coaches
  for each row execute function enforce_org_admin_present();

-- Whether the signed-in user may manage this organization: a site admin, or
-- an active org admin coach of it.
create or replace function is_org_admin_for(p_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from profiles where id = auth.uid() and role = 'admin')
      or exists (
        select 1
        from profiles p
        join coaches c on c.id = p.coach_id
        where p.id = auth.uid() and p.role = 'coach'
          and c.organization_id = p_organization_id and c.is_org_admin and c.active
      );
$$;

-- For the dashboard menu: whether the signed-in coach is an org admin.
create or replace function current_coach_is_org_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from profiles p
    join coaches c on c.id = p.coach_id
    where p.id = auth.uid() and p.role = 'coach' and c.is_org_admin and c.active
  );
$$;

revoke execute on function promote_first_org_admin() from public, anon, authenticated;
revoke execute on function enforce_org_admin_present() from public, anon, authenticated;
revoke execute on function is_org_admin_for(uuid) from public, anon;
revoke execute on function current_coach_is_org_admin() from public, anon;
grant execute on function is_org_admin_for(uuid) to authenticated, service_role;
grant execute on function current_coach_is_org_admin() to authenticated;

-- ─────────────────────────────────────────────
-- CHECK PAYMENTS PER ORGANIZATION
-- ─────────────────────────────────────────────
alter table check_payment_services drop constraint check_payment_services_pkey;
alter table check_payment_services add column organization_id uuid references organizations(id) on delete cascade;
insert into check_payment_services (organization_id, service_id, created_at)
select o.id, c.service_id, c.created_at
from check_payment_services c cross join organizations o
where c.organization_id is null;
delete from check_payment_services where organization_id is null;
alter table check_payment_services alter column organization_id set not null;
alter table check_payment_services add primary key (organization_id, service_id);

alter table check_payment_buyers add column organization_id uuid references organizations(id) on delete cascade;
insert into check_payment_buyers (organization_id, name, email, note, created_at)
select o.id, b.name, b.email, b.note, b.created_at
from check_payment_buyers b cross join organizations o
where b.organization_id is null;
delete from check_payment_buyers where organization_id is null;
alter table check_payment_buyers alter column organization_id set not null;
create index check_payment_buyers_organization on check_payment_buyers (organization_id);

drop policy "admins read check_payment_services" on check_payment_services;
drop policy "admins read check_payment_buyers" on check_payment_buyers;
drop policy "admins read check_payment_packages" on check_payment_packages;

create policy "org admins read check_payment_services" on check_payment_services
  for select using (is_org_admin_for(organization_id));
create policy "org admins read check_payment_buyers" on check_payment_buyers
  for select using (is_org_admin_for(organization_id));
create policy "org admins read check_payment_packages" on check_payment_packages
  for select using (exists (select 1 from packages p where p.id = package_id and is_org_admin_for(p.organization_id)));

-- Org admins see their organization's packages, active or not (the public
-- policy only shows active ones).
create policy "org admins read packages" on packages
  for select using (is_org_admin_for(organization_id));
create policy "org admins read package_services" on package_services
  for select using (exists (select 1 from packages p where p.id = package_id and is_org_admin_for(p.organization_id)));

-- Same rule as 0019, with every rule taken from the coach's organization.
create or replace function check_payment_allowed(
  p_service_id uuid,
  p_buyer_name text,
  p_buyer_email text,
  p_coach_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    exists (
      select 1
      from organization_payment_methods m
      join coaches c on c.organization_id = m.organization_id
      where c.id = p_coach_id and m.payment_type = 'check' and m.enabled
    )
    and (
      exists (
        select 1
        from check_payment_services s
        join coaches c on c.organization_id = s.organization_id
        where c.id = p_coach_id and s.service_id = p_service_id
      )
      or exists (
        select 1
        from check_payment_buyers b
        join coaches c on c.organization_id = b.organization_id
        where c.id = p_coach_id
          and (nullif(trim(b.email), '') is null
               or lower(trim(b.email)) = lower(trim(coalesce(p_buyer_email, ''))))
          and (nullif(trim(b.name), '') is null
               or lower(trim(b.name)) = lower(trim(coalesce(p_buyer_name, ''))))
      )
    );
$$;

create or replace function check_payment_allowed_for_package(p_package_id uuid, p_buyer_name text, p_buyer_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    exists (
      select 1
      from organization_payment_methods m
      join packages p on p.organization_id = m.organization_id
      where p.id = p_package_id and m.payment_type = 'check' and m.enabled
    )
    and (
      exists (select 1 from check_payment_packages where package_id = p_package_id)
      or exists (
        select 1
        from check_payment_buyers b
        join packages p on p.organization_id = b.organization_id
        where p.id = p_package_id
          and (nullif(trim(b.email), '') is null
               or lower(trim(b.email)) = lower(trim(coalesce(p_buyer_email, ''))))
          and (nullif(trim(b.name), '') is null
               or lower(trim(b.name)) = lower(trim(coalesce(p_buyer_name, ''))))
      )
    );
$$;

drop function set_check_payment_settings(uuid[], jsonb);
drop function set_check_payment_settings(uuid[], jsonb, uuid[]);

-- Replaces one organization's check payment rules in one transaction and
-- records what changed. Callable from the browser; checks the caller is an
-- org admin for that organization (or a site admin) itself. Packages from
-- another organization are ignored.
create or replace function set_check_payment_settings(
  p_organization_id uuid,
  p_service_ids uuid[],
  p_buyers jsonb,
  p_package_ids uuid[]
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor profiles%rowtype;
  v_organization_name text;
  v_before_services jsonb;
  v_after_services jsonb;
  v_before_packages jsonb;
  v_after_packages jsonb;
  v_before_buyers jsonb;
  v_after_buyers jsonb;
  v_changes jsonb := '[]'::jsonb;
begin
  if not is_org_admin_for(p_organization_id) then
    raise exception 'Org admin access required' using errcode = '42501';
  end if;
  select name into v_organization_name from organizations where id = p_organization_id;
  if not found then
    raise exception 'Organization not found' using errcode = 'P0002';
  end if;
  select * into v_actor from profiles where id = auth.uid();

  select coalesce(jsonb_agg(s.name order by s.name), '[]'::jsonb) into v_before_services
  from check_payment_services c join services s on s.id = c.service_id
  where c.organization_id = p_organization_id;
  select coalesce(jsonb_agg(p.name order by p.name), '[]'::jsonb) into v_before_packages
  from check_payment_packages c join packages p on p.id = c.package_id
  where p.organization_id = p_organization_id;
  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'email', email, 'note', note) order by name, email, note), '[]'::jsonb)
  into v_before_buyers from check_payment_buyers where organization_id = p_organization_id;

  delete from check_payment_services where organization_id = p_organization_id;
  insert into check_payment_services (organization_id, service_id)
  select distinct p_organization_id, unnest(coalesce(p_service_ids, '{}'::uuid[]));

  delete from check_payment_packages c using packages p
  where p.id = c.package_id and p.organization_id = p_organization_id;
  insert into check_payment_packages (package_id)
  select distinct p.id from packages p
  where p.organization_id = p_organization_id and p.id = any(coalesce(p_package_ids, '{}'::uuid[]));

  delete from check_payment_buyers where organization_id = p_organization_id;
  insert into check_payment_buyers (organization_id, name, email, note)
  select p_organization_id, nullif(trim(b ->> 'name'), ''), nullif(trim(b ->> 'email'), ''), nullif(trim(b ->> 'note'), '')
  from jsonb_array_elements(coalesce(p_buyers, '[]'::jsonb)) as b
  -- A blank entry can't match anyone; skip it rather than failing the
  -- whole save on the name-or-email constraint.
  where nullif(trim(b ->> 'name'), '') is not null or nullif(trim(b ->> 'email'), '') is not null;

  select coalesce(jsonb_agg(s.name order by s.name), '[]'::jsonb) into v_after_services
  from check_payment_services c join services s on s.id = c.service_id
  where c.organization_id = p_organization_id;
  select coalesce(jsonb_agg(p.name order by p.name), '[]'::jsonb) into v_after_packages
  from check_payment_packages c join packages p on p.id = c.package_id
  where p.organization_id = p_organization_id;
  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'email', email, 'note', note) order by name, email, note), '[]'::jsonb)
  into v_after_buyers from check_payment_buyers where organization_id = p_organization_id;

  if v_before_services is distinct from v_after_services then
    v_changes := v_changes || jsonb_build_array(jsonb_build_object(
      'field', 'Lessons allowing check payment', 'from', v_before_services, 'to', v_after_services));
  end if;
  if v_before_packages is distinct from v_after_packages then
    v_changes := v_changes || jsonb_build_array(jsonb_build_object(
      'field', 'Packages allowing check payment', 'from', v_before_packages, 'to', v_after_packages));
  end if;
  if v_before_buyers is distinct from v_after_buyers then
    v_changes := v_changes || jsonb_build_array(jsonb_build_object(
      'field', 'Buyers allowing check payment', 'from', v_before_buyers, 'to', v_after_buyers));
  end if;

  if jsonb_array_length(v_changes) > 0 then
    insert into audit_log (event_type, actor_user_id, actor_role, actor_name, actor_email, summary, details)
    values (
      'config_change',
      v_actor.id,
      v_actor.role,
      v_actor.name,
      v_actor.email,
      format('Check payment settings updated for %s: %s lesson(s), %s package(s), %s buyer rule(s)', v_organization_name,
        jsonb_array_length(v_after_services), jsonb_array_length(v_after_packages), jsonb_array_length(v_after_buyers)),
      jsonb_build_object('area', 'check_payments', 'organization_id', p_organization_id,
        'organization_name', v_organization_name, 'changes', v_changes)
    );
  end if;
end;
$$;

revoke execute on function set_check_payment_settings(uuid, uuid[], jsonb, uuid[]) from public, anon;
grant execute on function set_check_payment_settings(uuid, uuid[], jsonb, uuid[]) to authenticated;

-- ─────────────────────────────────────────────
-- LESSON OFFERINGS AND PACKAGES
-- Called only by manage-organization (service role), which checks the
-- caller is an org admin for the organization and records the change.
-- ─────────────────────────────────────────────

-- Which catalog lessons an organization offers and at what price.
--   p_offerings: [{ service_id, offered, price_cents }]
-- A lesson in one of the organization's active packages can't stop being
-- offered: the package couldn't be bought or scheduled.
create or replace function save_organization_offerings(p_organization_id uuid, p_offerings jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_offering jsonb;
  v_service_id uuid;
  v_package_name text;
begin
  if not exists (select 1 from organizations where id = p_organization_id) then
    raise exception 'Organization not found' using errcode = 'P0002';
  end if;

  for v_offering in select * from jsonb_array_elements(coalesce(p_offerings, '[]'::jsonb)) loop
    v_service_id := (v_offering ->> 'service_id')::uuid;
    if not exists (select 1 from services where id = v_service_id) then
      raise exception 'Lesson not found' using errcode = 'P0002';
    end if;
    if coalesce((v_offering ->> 'offered')::boolean, false) then
      if (v_offering ->> 'price_cents') is null or (v_offering ->> 'price_cents')::int < 0 then
        raise exception '%: enter a price of $0.00 or more.', (select name from services where id = v_service_id)
          using errcode = '22023';
      end if;
      insert into organization_services (organization_id, service_id, price_cents, active)
      values (p_organization_id, v_service_id, (v_offering ->> 'price_cents')::int, true)
      on conflict (organization_id, service_id) do update
        set price_cents = excluded.price_cents, active = true, updated_at = now();
    else
      select p.name into v_package_name
      from package_services ps join packages p on p.id = ps.package_id
      where ps.service_id = v_service_id and p.organization_id = p_organization_id and p.active
      order by p.name
      limit 1;
      if v_package_name is not null
         and exists (select 1 from organization_services
                     where organization_id = p_organization_id and service_id = v_service_id and active) then
        raise exception '%: it''s in the % package. Remove it from the package or deactivate the package first.',
          (select name from services where id = v_service_id), v_package_name
          using errcode = '22023';
      end if;
      update organization_services
      set active = false, updated_at = now()
      where organization_id = p_organization_id and service_id = v_service_id and active;
    end if;
  end loop;
end;
$$;

-- Creates or updates a package with its lessons.
--   p_package:  { id?, organization_id, name, description, price_cents, active }
--   p_services: [{ service_id, quantity, min_at_checkout }] in display order
-- Every lesson must be one the organization offers. A package's
-- organization never changes; purchases keep the terms they were bought on.
create or replace function save_package(p_package jsonb, p_services jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid := nullif(p_package ->> 'id', '')::uuid;
  v_organization_id uuid := (p_package ->> 'organization_id')::uuid;
  v_name text := nullif(trim(p_package ->> 'name'), '');
  v_price int := (p_package ->> 'price_cents')::int;
  v_row record;
begin
  if v_id is not null then
    select organization_id into v_organization_id from packages where id = v_id;
    if not found then
      raise exception 'Package not found' using errcode = 'P0002';
    end if;
  elsif not exists (select 1 from organizations where id = v_organization_id) then
    raise exception 'Choose the organization for this package.' using errcode = '22023';
  end if;
  if v_name is null then
    raise exception 'A package needs a name.' using errcode = '22023';
  end if;
  if v_price is null or v_price < 0 then
    raise exception 'Enter a package price of $0.00 or more.' using errcode = '22023';
  end if;
  if jsonb_array_length(coalesce(p_services, '[]'::jsonb)) = 0 then
    raise exception 'Add at least one lesson to the package.' using errcode = '22023';
  end if;

  for v_row in
    select (s ->> 'service_id')::uuid as service_id, (s ->> 'quantity')::int as quantity,
           coalesce((s ->> 'min_at_checkout')::int, 0) as min_at_checkout, sv.name
    from jsonb_array_elements(p_services) s
    left join services sv on sv.id = (s ->> 'service_id')::uuid
  loop
    if v_row.name is null then
      raise exception 'Lesson not found' using errcode = 'P0002';
    end if;
    if not exists (select 1 from organization_services
                   where organization_id = v_organization_id and service_id = v_row.service_id and active) then
      raise exception '%: your organization doesn''t offer this lesson. Offer it on Lesson Pricing first.', v_row.name
        using errcode = '22023';
    end if;
    if v_row.quantity is null or v_row.quantity < 1 then
      raise exception '%: the quantity must be at least 1.', v_row.name using errcode = '22023';
    end if;
    if v_row.min_at_checkout < 0 or v_row.min_at_checkout > v_row.quantity then
      raise exception '%: the number to schedule at checkout must be between 0 and %.', v_row.name, v_row.quantity
        using errcode = '22023';
    end if;
  end loop;
  if (select count(distinct s ->> 'service_id') from jsonb_array_elements(p_services) s) <> jsonb_array_length(p_services) then
    raise exception 'Each lesson can only be in a package once.' using errcode = '22023';
  end if;

  if v_id is null then
    insert into packages (organization_id, name, description, price_cents, active)
    values (v_organization_id, v_name, nullif(trim(p_package ->> 'description'), ''), v_price,
            coalesce((p_package ->> 'active')::boolean, true))
    returning id into v_id;
  else
    update packages
    set name = v_name,
        description = nullif(trim(p_package ->> 'description'), ''),
        price_cents = v_price,
        active = coalesce((p_package ->> 'active')::boolean, active),
        updated_at = now()
    where id = v_id;
  end if;

  delete from package_services where package_id = v_id;
  insert into package_services (package_id, service_id, quantity, min_at_checkout, sort_order)
  select v_id, (s ->> 'service_id')::uuid, (s ->> 'quantity')::int, coalesce((s ->> 'min_at_checkout')::int, 0), ord::int - 1
  from jsonb_array_elements(p_services) with ordinality as t(s, ord);

  return v_id;
end;
$$;

-- Deletes a package nobody has checked out, not even a failed checkout,
-- which keeps its record (a bought one is deactivated instead).
create or replace function delete_package(p_package_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from package_purchases where package_id = p_package_id) then
    raise exception 'This package has been bought, so it can''t be deleted. Deactivate it instead.' using errcode = '55000';
  end if;
  delete from packages where id = p_package_id;
  if not found then
    raise exception 'Package not found' using errcode = 'P0002';
  end if;
end;
$$;

revoke execute on function save_organization_offerings(uuid, jsonb) from public, anon, authenticated;
revoke execute on function save_package(jsonb, jsonb) from public, anon, authenticated;
revoke execute on function delete_package(uuid) from public, anon, authenticated;
grant execute on function save_organization_offerings(uuid, jsonb) to service_role;
grant execute on function save_package(jsonb, jsonb) to service_role;
grant execute on function delete_package(uuid) to service_role;
