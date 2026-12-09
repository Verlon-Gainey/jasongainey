-- Restricted access moves from categories to the lesson or package itself.
--
-- A restricted category used to hide its lessons unless a customer was
-- granted the whole category (migration 0024). Now:
--   services.restricted  — this lesson is invitation only. Set for every
--     lesson in a restricted category, so today's visibility carries over.
--     lesson_categories.restricted stays as the default for new lessons in
--     that category; the lesson's own flag is what counts.
--   packages.restricted  — same for a package, and true by default: a new
--     package is invitation only until someone opens it up.
--   lesson_access / package_access — who may see and buy each one, matched
--     by name, email or both, exactly like check payment buyers (0013): an
--     entry with both must match both; one with only a name matches any
--     email with that name, and one with only an email matches any name.
--     Matching ignores capitals and extra spaces. Existing category grants
--     become a grant for each lesson in that category.
--
-- In the browser a customer is their signed-in account: the verified email
-- and the display name they set, so a name-only grant is weaker than one
-- with an email. create-booking and package checkout re-check server-side.
--
-- Site admins manage lesson grants (the catalog is theirs); org admins
-- manage their own packages' grants (manage-organization).

-- ─────────────────────────────────────────────
-- FLAGS
-- ─────────────────────────────────────────────
alter table services add column restricted boolean not null default false;
update services s
set restricted = true
from lesson_categories c
where c.id = s.category_id and c.restricted;

comment on column lesson_categories.restricted is
  'Default for new lessons in this category. Visibility is decided by services.restricted.';

alter table packages add column restricted boolean not null default true;

-- ─────────────────────────────────────────────
-- GRANTS
-- ─────────────────────────────────────────────
create table lesson_access (
  id uuid primary key default gen_random_uuid(),
  service_id uuid not null references services(id) on delete cascade,
  name text,
  email text,
  note text,
  granted_by uuid references auth.users(id) on delete set null,
  granted_at timestamptz not null default now(),
  constraint lesson_access_name_or_email
    check (nullif(trim(name), '') is not null or nullif(trim(email), '') is not null)
);
create index lesson_access_service on lesson_access (service_id);

create table package_access (
  id uuid primary key default gen_random_uuid(),
  package_id uuid not null references packages(id) on delete cascade,
  name text,
  email text,
  note text,
  granted_by uuid references auth.users(id) on delete set null,
  granted_at timestamptz not null default now(),
  constraint package_access_name_or_email
    check (nullif(trim(name), '') is not null or nullif(trim(email), '') is not null)
);
create index package_access_package on package_access (package_id);

-- Every category grant becomes a grant for each lesson in that category.
insert into lesson_access (service_id, email, granted_by, granted_at)
select s.id, a.email, a.granted_by, a.granted_at
from lesson_category_access a
join services s on s.category_id = a.category_id;

alter table lesson_access enable row level security;
alter table package_access enable row level security;

create policy "admins read lesson_access" on lesson_access
  for select using (exists (select 1 from profiles where id = auth.uid() and role = 'admin'));
create policy "org admins read package_access" on package_access
  for select using (exists (select 1 from packages p where p.id = package_id and is_org_admin_for(p.organization_id)));

-- ─────────────────────────────────────────────
-- MATCHING
-- ─────────────────────────────────────────────
-- One grant against one person, by name, email or both (see the header).
create or replace function access_rule_matches(p_rule_name text, p_rule_email text, p_name text, p_email text)
returns boolean
language sql
immutable
as $$
  select (nullif(trim(p_rule_email), '') is null
          or lower(trim(p_rule_email)) = lower(trim(coalesce(p_email, ''))))
     and (nullif(trim(p_rule_name), '') is null
          or lower(regexp_replace(trim(p_rule_name), '\s+', ' ', 'g'))
             = lower(regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g')));
$$;

-- The signed-in customer's display name, for matching name grants.
create or replace function current_person_name()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    nullif(trim(auth.jwt() -> 'user_metadata' ->> 'full_name'), ''),
    (select nullif(trim(name), '') from profiles where id = auth.uid())
  );
$$;

-- Whether the signed-in user may see this lesson: admins always, otherwise a
-- grant matching their account. Callers check services.restricted first.
create or replace function has_lesson_access(p_service_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from profiles where id = auth.uid() and role = 'admin')
    or exists (
      select 1 from lesson_access a
      where a.service_id = p_service_id
        and access_rule_matches(a.name, a.email, current_person_name(), auth.jwt() ->> 'email')
    );
$$;

-- Same for a package; its organization's org admins see it too.
create or replace function has_package_access(p_package_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from packages p where p.id = p_package_id and is_org_admin_for(p.organization_id))
    or exists (
      select 1 from package_access a
      where a.package_id = p_package_id
        and access_rule_matches(a.name, a.email, current_person_name(), auth.jwt() ->> 'email')
    );
$$;

-- Server-side checks for create-booking and package checkout, which run as
-- the service role with the buyer's name and email.
create or replace function person_has_lesson_access(p_name text, p_email text, p_service_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from lesson_access a
    where a.service_id = p_service_id and access_rule_matches(a.name, a.email, p_name, p_email)
  );
$$;

create or replace function person_has_package_access(p_name text, p_email text, p_package_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from package_access a
    where a.package_id = p_package_id and access_rule_matches(a.name, a.email, p_name, p_email)
  );
$$;

grant execute on function access_rule_matches(text, text, text, text) to anon, authenticated, service_role;
revoke execute on function current_person_name() from public;
grant execute on function current_person_name() to authenticated;
-- The read policies call these, so signed-out visitors must be able to run
-- them too: with no account they simply return false, and the lesson or
-- package stays hidden.
grant execute on function has_lesson_access(uuid) to anon, authenticated;
grant execute on function has_package_access(uuid) to anon, authenticated;
-- Same for the org admin check the packages policies use (migration 0033).
grant execute on function is_org_admin_for(uuid) to anon;
revoke execute on function person_has_lesson_access(text, text, uuid) from public, anon, authenticated;
revoke execute on function person_has_package_access(text, text, uuid) from public, anon, authenticated;
grant execute on function person_has_lesson_access(text, text, uuid) to service_role;
grant execute on function person_has_package_access(text, text, uuid) to service_role;

-- ─────────────────────────────────────────────
-- VISIBILITY
-- ─────────────────────────────────────────────
drop policy "public read services" on services;
create policy "public read services" on services
  for select using (active and (not restricted or has_lesson_access(id)));

drop policy "public read active packages" on packages;
create policy "public read active packages" on packages
  for select using (active and (not restricted or has_package_access(id)));

drop policy "public read active package_services" on package_services;
create policy "public read active package_services" on package_services
  for select using (
    exists (
      select 1 from packages p
      where p.id = package_id and p.active and (not p.restricted or has_package_access(p.id))
    )
  );

-- ─────────────────────────────────────────────
-- MANAGING GRANTS
-- ─────────────────────────────────────────────
-- Replaces a lesson's whole grant list, and records what changed. Site
-- admins only; callable from the browser.
create or replace function set_lesson_access(p_service_id uuid, p_rules jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor profiles%rowtype;
  v_lesson_name text;
  v_before jsonb;
  v_after jsonb;
begin
  select * into v_actor from profiles where id = auth.uid() and role = 'admin';
  if not found then
    raise exception 'Admin access required' using errcode = '42501';
  end if;
  select name into v_lesson_name from services where id = p_service_id;
  if v_lesson_name is null then
    raise exception 'Lesson not found' using errcode = 'P0002';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'email', email, 'note', note) order by name, email), '[]'::jsonb)
  into v_before from lesson_access where service_id = p_service_id;

  delete from lesson_access where service_id = p_service_id;
  insert into lesson_access (service_id, name, email, note, granted_by)
  select p_service_id, nullif(trim(r ->> 'name'), ''), nullif(trim(r ->> 'email'), ''), nullif(trim(r ->> 'note'), ''), v_actor.id
  from jsonb_array_elements(coalesce(p_rules, '[]'::jsonb)) as r
  -- An entry with neither a name nor an email can't match anyone.
  where nullif(trim(r ->> 'name'), '') is not null or nullif(trim(r ->> 'email'), '') is not null;

  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'email', email, 'note', note) order by name, email), '[]'::jsonb)
  into v_after from lesson_access where service_id = p_service_id;

  if v_before is distinct from v_after then
    insert into audit_log (event_type, actor_user_id, actor_role, actor_name, actor_email, summary, details)
    values ('config_change', v_actor.id, v_actor.role, v_actor.name, v_actor.email,
      format('Restricted access updated for %s: %s %s', v_lesson_name, jsonb_array_length(v_after),
        case when jsonb_array_length(v_after) = 1 then 'customer' else 'customers' end),
      jsonb_build_object('area', 'lesson_access', 'service_id', p_service_id, 'lesson_name', v_lesson_name,
        'changes', jsonb_build_array(jsonb_build_object('field', 'Customers allowed', 'from', v_before, 'to', v_after))));
  end if;
end;
$$;

-- Replaces a package's whole grant list. Called by manage-organization
-- (service role) after checking the caller is an org admin for it.
create or replace function set_package_access(p_package_id uuid, p_rules jsonb, p_granted_by uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from packages where id = p_package_id) then
    raise exception 'Package not found' using errcode = 'P0002';
  end if;
  delete from package_access where package_id = p_package_id;
  insert into package_access (package_id, name, email, note, granted_by)
  select p_package_id, nullif(trim(r ->> 'name'), ''), nullif(trim(r ->> 'email'), ''), nullif(trim(r ->> 'note'), ''), p_granted_by
  from jsonb_array_elements(coalesce(p_rules, '[]'::jsonb)) as r
  where nullif(trim(r ->> 'name'), '') is not null or nullif(trim(r ->> 'email'), '') is not null;
end;
$$;

revoke execute on function set_lesson_access(uuid, jsonb) from public, anon;
grant execute on function set_lesson_access(uuid, jsonb) to authenticated;
revoke execute on function set_package_access(uuid, jsonb, uuid) from public, anon, authenticated;
grant execute on function set_package_access(uuid, jsonb, uuid) to service_role;

-- A lesson's own invitation-only flag is saved with the rest of the lesson
-- (manage-catalog). New lessons start from their category's default.
create or replace function save_lesson(p_lesson jsonb, p_location_ids uuid[], p_offerings jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid := nullif(p_lesson ->> 'id', '')::uuid;
  v_name text := nullif(trim(p_lesson ->> 'name'), '');
  v_duration int := (p_lesson ->> 'duration_minutes')::int;
  v_buffer int := coalesce((p_lesson ->> 'buffer_after_minutes')::int, 0);
  v_max_riders int := (p_lesson ->> 'max_riders')::int;
  v_price int := (p_lesson ->> 'price_cents')::int;
  v_category_id uuid := nullif(p_lesson ->> 'category_id', '')::uuid;
  v_restricted boolean := (p_lesson ->> 'restricted')::boolean;
  v_offering jsonb;
begin
  if v_name is null then
    raise exception 'A lesson needs a name' using errcode = '22023';
  end if;
  if v_duration is null or v_duration <= 0 then
    raise exception 'The duration must be more than 0 minutes' using errcode = '22023';
  end if;
  if v_buffer < 0 then
    raise exception 'The buffer after a lesson can''t be negative' using errcode = '22023';
  end if;
  if v_max_riders is null or v_max_riders < 1 then
    raise exception 'A lesson needs room for at least 1 rider' using errcode = '22023';
  end if;
  if v_price is null or v_price < 0 then
    raise exception 'The default price can''t be negative' using errcode = '22023';
  end if;

  if v_id is null then
    insert into services (name, description, duration_minutes, buffer_after_minutes, price_cents, max_riders, is_group, category_id, active, restricted)
    values (
      v_name,
      nullif(trim(p_lesson ->> 'description'), ''),
      v_duration,
      v_buffer,
      v_price,
      v_max_riders,
      v_max_riders > 1,
      v_category_id,
      coalesce((p_lesson ->> 'active')::boolean, true),
      coalesce(v_restricted, (select restricted from lesson_categories where id = v_category_id), false)
    )
    returning id into v_id;
  else
    update services
    set name = v_name,
        description = nullif(trim(p_lesson ->> 'description'), ''),
        duration_minutes = v_duration,
        buffer_after_minutes = v_buffer,
        price_cents = v_price,
        max_riders = v_max_riders,
        is_group = v_max_riders > 1,
        category_id = coalesce(v_category_id, category_id),
        active = coalesce((p_lesson ->> 'active')::boolean, active),
        restricted = coalesce(v_restricted, restricted)
    where id = v_id;
    if not found then
      raise exception 'Lesson not found' using errcode = 'P0002';
    end if;
  end if;

  delete from service_locations where service_id = v_id;
  insert into service_locations (service_id, location_id)
  select distinct v_id, l from unnest(coalesce(p_location_ids, '{}')) as l;

  for v_offering in select * from jsonb_array_elements(coalesce(p_offerings, '[]'::jsonb)) loop
    if coalesce((v_offering ->> 'offered')::boolean, false) then
      if (v_offering ->> 'price_cents') is null or (v_offering ->> 'price_cents')::int < 0 then
        raise exception 'Each organization offering a lesson needs a price' using errcode = '22023';
      end if;
      insert into organization_services (organization_id, service_id, price_cents, active)
      values ((v_offering ->> 'organization_id')::uuid, v_id, (v_offering ->> 'price_cents')::int, true)
      on conflict (organization_id, service_id) do update
        set price_cents = excluded.price_cents, active = true, updated_at = now();
    else
      update organization_services
      set active = false, updated_at = now()
      where organization_id = (v_offering ->> 'organization_id')::uuid and service_id = v_id and active;
    end if;
  end loop;

  return v_id;
end;
$$;

-- Packages keep their invitation-only flag with the rest of the package.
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
    insert into packages (organization_id, name, description, price_cents, active, restricted)
    values (v_organization_id, v_name, nullif(trim(p_package ->> 'description'), ''), v_price,
            coalesce((p_package ->> 'active')::boolean, true),
            coalesce((p_package ->> 'restricted')::boolean, true))
    returning id into v_id;
  else
    update packages
    set name = v_name,
        description = nullif(trim(p_package ->> 'description'), ''),
        price_cents = v_price,
        active = coalesce((p_package ->> 'active')::boolean, active),
        restricted = coalesce((p_package ->> 'restricted')::boolean, restricted),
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

-- ─────────────────────────────────────────────
-- THE OLD CATEGORY GRANTS
-- Dropped once the site no longer reads them (create-booking and the
-- Restricted Access page are deployed with this migration).
-- ─────────────────────────────────────────────
drop function if exists set_lesson_category_access(uuid, text[]);
drop function if exists list_lesson_category_access(uuid);
drop function if exists email_has_lesson_category_access(text, uuid);
drop function if exists has_lesson_category_access(uuid);
drop table lesson_category_access;
