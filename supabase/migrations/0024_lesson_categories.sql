-- Lesson categories become a managed list (they were three fixed values on
-- services.category, migration 0018):
--
--   lesson_categories — name, a slug for links, an order, and whether the
--     category is restricted (its lessons hidden unless a customer has been
--     granted access to that category, as Custom was).
--   services.category_id — each lesson's one category.
--   booking_pages / booking_page_categories — which categories each Book Now
--     link offers: the menu (desktop and phone; also any plain /booking link),
--     the footer, the home page, About Us, Dirt Craft and each craft page.
--     Restricted categories aren't chosen per page; customers with access see
--     them on every page.
--   lesson_category_access — per-category access grants, replacing
--     custom_category_access.
--
-- Today's setup carries over unchanged. The old services.category column,
-- custom_category_access and its functions are dropped in migration 0025,
-- once the site no longer uses them.

-- ─────────────────────────────────────────────
-- CATEGORIES
-- ─────────────────────────────────────────────
create table lesson_categories (
  id uuid primary key default gen_random_uuid(),
  name text not null check (trim(name) <> ''),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  restricted boolean not null default false,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

create unique index lesson_categories_name_unique on lesson_categories (lower(name));

alter table lesson_categories enable row level security;
create policy "public read lesson_categories" on lesson_categories for select using (true);

insert into lesson_categories (name, slug, restricted, sort_order) values
  ('Riding lessons', 'riding', false, 1),
  ('Coaching lessons', 'coaching', false, 2),
  ('Custom lessons', 'custom', true, 3);

alter table services add column category_id uuid references lesson_categories(id);

update services s
set category_id = c.id
from lesson_categories c
where c.slug = case s.category when 'riding lessons' then 'riding' when 'coaching lessons' then 'coaching' else 'custom' end;

alter table services alter column category_id set not null;

-- A lesson added without a category goes in the first category.
create or replace function set_lesson_default_category()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.category_id is null then
    select id into new.category_id from lesson_categories order by sort_order, created_at limit 1;
  end if;
  return new;
end;
$$;

create trigger trg_services_default_category
  before insert on services
  for each row execute function set_lesson_default_category();

-- ─────────────────────────────────────────────
-- BOOK NOW PAGES
-- ─────────────────────────────────────────────
create table booking_pages (
  key text primary key,
  label text not null,
  sort_order int not null default 0
);

insert into booking_pages (key, label, sort_order) values
  ('menu', 'Menu', 1),
  ('footer', 'Footer', 2),
  ('home', 'Home Page', 3),
  ('about', 'About Us', 4),
  ('dirt-craft', 'Dirt Craft', 5),
  ('ride-craft', 'Ride Craft', 6),
  ('trail-craft', 'Trail Craft', 7),
  ('race-craft', 'Race Craft', 8),
  ('coach-craft', 'Coach Craft', 9);

create table booking_page_categories (
  page_key text not null references booking_pages(key) on delete cascade,
  category_id uuid not null references lesson_categories(id) on delete cascade,
  primary key (page_key, category_id)
);

insert into booking_page_categories (page_key, category_id)
select p.page_key, c.id
from (values
  ('menu', 'riding'), ('menu', 'coaching'),
  ('footer', 'riding'), ('footer', 'coaching'),
  ('home', 'riding'), ('home', 'coaching'),
  ('about', 'riding'), ('about', 'coaching'),
  ('dirt-craft', 'riding'), ('dirt-craft', 'coaching'),
  ('ride-craft', 'riding'), ('trail-craft', 'riding'), ('race-craft', 'riding'),
  ('coach-craft', 'coaching')
) as p(page_key, slug)
join lesson_categories c on c.slug = p.slug;

alter table booking_pages enable row level security;
alter table booking_page_categories enable row level security;
create policy "public read booking_pages" on booking_pages for select using (true);
create policy "public read booking_page_categories" on booking_page_categories for select using (true);

-- Replaces each given page's categories in one transaction.
-- p_pages: { "<page key>": ["<category id>", ...] }
create or replace function save_booking_page_categories(p_pages jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key text;
  v_ids jsonb;
begin
  for v_key, v_ids in select key, value from jsonb_each(coalesce(p_pages, '{}'::jsonb)) loop
    if not exists (select 1 from booking_pages where key = v_key) then
      raise exception 'Unknown Book Now page: %', v_key using errcode = '22023';
    end if;
    if exists (
      select 1 from jsonb_array_elements_text(v_ids) as t(id)
      join lesson_categories c on c.id = t.id::uuid
      where c.restricted
    ) then
      raise exception 'Restricted categories show on every Book Now page to customers with access, so they aren''t chosen per page'
        using errcode = '22023';
    end if;
    delete from booking_page_categories where page_key = v_key;
    insert into booking_page_categories (page_key, category_id)
    select distinct v_key, t.id::uuid from jsonb_array_elements_text(v_ids) as t(id);
  end loop;
end;
$$;

revoke execute on function save_booking_page_categories(jsonb) from public, anon, authenticated;
grant execute on function save_booking_page_categories(jsonb) to service_role;

-- ─────────────────────────────────────────────
-- ACCESS TO RESTRICTED CATEGORIES
-- ─────────────────────────────────────────────
create table lesson_category_access (
  category_id uuid not null references lesson_categories(id) on delete cascade,
  email text not null check (email = lower(trim(email)) and email <> ''),
  granted_by uuid references auth.users(id) on delete set null,
  granted_at timestamptz not null default now(),
  primary key (category_id, email)
);

insert into lesson_category_access (category_id, email, granted_by, granted_at)
select c.id, a.email, a.granted_by, a.granted_at
from custom_category_access a
cross join lesson_categories c
where c.slug = 'custom';

alter table lesson_category_access enable row level security;
create policy "admins read lesson_category_access" on lesson_category_access
  for select using (exists (select 1 from profiles where id = auth.uid() and role = 'admin'));

-- Whether the signed-in user may see a category's lessons: always for an
-- unrestricted category (checked by the caller), and for a restricted one
-- when they're an admin or their email was granted that category.
create or replace function has_lesson_category_access(p_category_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from profiles where id = auth.uid() and role = 'admin')
    or exists (
      select 1 from lesson_category_access a
      where a.category_id = p_category_id
        and a.email = lower(trim(coalesce(auth.jwt() ->> 'email', '')))
    );
$$;

-- Server-side check for create-booking, which runs as the service role.
create or replace function email_has_lesson_category_access(p_email text, p_category_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from lesson_category_access
    where category_id = p_category_id and email = lower(trim(coalesce(p_email, '')))
  );
$$;

revoke execute on function email_has_lesson_category_access(text, uuid) from public, anon, authenticated;
grant execute on function email_has_lesson_category_access(text, uuid) to service_role;

drop policy "public read services" on services;
create policy "public read services" on services
  for select using (
    active = true
    and exists (
      select 1 from lesson_categories c
      where c.id = services.category_id
        and (not c.restricted or has_lesson_category_access(c.id))
    )
  );

-- Everyone who could be granted a category: past buyers and account holders,
-- one row per email, with whether they have access to this category.
create or replace function list_lesson_category_access(p_category_id uuid)
returns table (email text, name text, has_account boolean, allowed boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'admin') then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  return query
  with people as (
    select lower(trim(c.email)) as email, c.name, c.created_at as seen_at, false as has_account
    from customers c
    where coalesce(trim(c.email), '') <> ''
    union all
    select lower(trim(p.email)), p.name, p.created_at, true
    from profiles p
    where p.role = 'customer' and coalesce(trim(p.email), '') <> ''
    union all
    select a.email, null, a.granted_at, false
    from lesson_category_access a
    where a.category_id = p_category_id
  )
  select
    people.email,
    (array_agg(people.name order by people.seen_at desc) filter (where coalesce(trim(people.name), '') <> ''))[1],
    bool_or(people.has_account),
    exists (select 1 from lesson_category_access a where a.category_id = p_category_id and a.email = people.email)
  from people
  group by people.email
  order by 2 nulls last, 1;
end;
$$;

revoke execute on function list_lesson_category_access(uuid) from public, anon;
grant execute on function list_lesson_category_access(uuid) to authenticated;

-- Replaces a category's whole grant list and records what changed.
create or replace function set_lesson_category_access(p_category_id uuid, p_emails text[])
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor profiles%rowtype;
  v_category_name text;
  v_before text[];
  v_after text[];
begin
  select * into v_actor from profiles where id = auth.uid() and role = 'admin';
  if not found then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  select name into v_category_name from lesson_categories where id = p_category_id;
  if v_category_name is null then
    raise exception 'Category not found' using errcode = 'P0002';
  end if;

  select coalesce(array_agg(email order by email), '{}') into v_before
  from lesson_category_access where category_id = p_category_id;

  delete from lesson_category_access
  where category_id = p_category_id
    and email <> all (select lower(trim(e)) from unnest(coalesce(p_emails, '{}')) as e);

  insert into lesson_category_access (category_id, email, granted_by)
  select distinct p_category_id, lower(trim(e)), v_actor.id
  from unnest(coalesce(p_emails, '{}')) as e
  where coalesce(trim(e), '') <> ''
  on conflict (category_id, email) do nothing;

  select coalesce(array_agg(email order by email), '{}') into v_after
  from lesson_category_access where category_id = p_category_id;

  if v_before is distinct from v_after then
    insert into audit_log (event_type, actor_user_id, actor_role, actor_name, actor_email, summary, details)
    values (
      'config_change',
      v_actor.id,
      v_actor.role,
      v_actor.name,
      v_actor.email,
      format('Access to %s updated: %s allowed', v_category_name, coalesce(array_length(v_after, 1), 0)),
      jsonb_build_object(
        'area', 'lesson_category_access',
        'category_id', p_category_id,
        'category_name', v_category_name,
        'changes', jsonb_build_array(jsonb_build_object(
          'field', format('Customers allowed to see %s', v_category_name),
          'from', to_jsonb(v_before),
          'to', to_jsonb(v_after)))
      )
    );
  end if;
end;
$$;

revoke execute on function set_lesson_category_access(uuid, text[]) from public, anon;
grant execute on function set_lesson_category_access(uuid, text[]) to authenticated;

-- ─────────────────────────────────────────────
-- LESSON SAVES
-- save_lesson (migration 0021) now takes category_id. A category name from
-- an older caller ('riding lessons', 'coaching lessons', 'custom') is still
-- understood, so saves keep working while the site is being deployed.
-- ─────────────────────────────────────────────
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
  v_offering jsonb;
begin
  if v_category_id is null and nullif(p_lesson ->> 'category', '') is not null then
    select id into v_category_id from lesson_categories
    where slug = case p_lesson ->> 'category'
      when 'riding lessons' then 'riding'
      when 'coaching lessons' then 'coaching'
      when 'custom' then 'custom'
    end;
  end if;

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
  if v_category_id is not null and not exists (select 1 from lesson_categories where id = v_category_id) then
    raise exception 'Choose a category for this lesson' using errcode = '22023';
  end if;

  if v_id is null then
    insert into services (name, description, duration_minutes, buffer_after_minutes, price_cents, max_riders, is_group, category_id, active)
    values (
      v_name,
      nullif(trim(p_lesson ->> 'description'), ''),
      v_duration,
      v_buffer,
      v_price,
      v_max_riders,
      v_max_riders > 1,
      v_category_id,
      coalesce((p_lesson ->> 'active')::boolean, true)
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
        active = coalesce((p_lesson ->> 'active')::boolean, active)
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

revoke execute on function save_lesson(jsonb, uuid[], jsonb) from public, anon, authenticated;
grant execute on function save_lesson(jsonb, uuid[], jsonb) to service_role;
