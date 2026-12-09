-- Provider types: Coach, Painter, and whatever a business adds later, with no
-- code change.
--
--   provider_types — what one is called and more than one ("Coach",
--     "Coaches"), the address segment of their public pages (/coaches/jason),
--     the page template a new provider's page starts from, and an order.
--     Every type gets the same things: a login and dashboard, a public page,
--     commissions.
--   provider_positions — the types each provider holds. A provider is one
--     person in one organization and may hold several types there (a coach
--     who also paints).
--   service_categories.provider_type_id — who provides its services: Lessons
--     are provided by coaches, Painting by painters.
--
-- The database keeps them consistent: a provider provides only services of a
-- type they hold; a type can't be taken from a provider still providing its
-- services; a service category changes type only if everyone providing its
-- services holds the new one; and a type's address segment never collides
-- with a page's address or the app's own routes.
--
-- A provider's page is now made when they take their first type, from that
-- type's template, and answers at /<segment>/<slug> for each type they hold.
-- Their first type (in type order) gives the canonical address.

-- ─────────────────────────────────────────────
-- ADDRESSES THE APP KEEPS FOR ITSELF
-- coach comes back: /coach still redirects to the provider dashboard.
-- ─────────────────────────────────────────────
create or replace function reserved_page_slugs()
returns text[]
language sql
immutable
as $$
  select array[
    'account', 'admin', 'api', 'assets', 'auth', 'booking', 'calendar', 'cart',
    'check-payments', 'checkout', 'checkout-message', 'coach', 'provider', 'providers',
    'commissions', 'confirmation', 'coupons', 'customers', 'dashboard', 'events',
    'forgot-password', 'forms-qr-codes', 'forms-status', 'google-connect', 'lesson-pricing',
    'login', 'manage-riders', 'orders', 'organization-profile', 'packages', 'pages', 'payments',
    'required-forms-popup', 'required-forms-text',
    'scheduling', 'setup', 'sign-up', 'sign-up-success', 'update-password'
  ];
$$;

-- ─────────────────────────────────────────────
-- PROVIDER TYPES AND WHO HOLDS THEM
-- ─────────────────────────────────────────────
create table provider_types (
  id uuid primary key default gen_random_uuid(),
  name text not null check (btrim(name) <> ''),
  name_plural text not null check (btrim(name_plural) <> ''),
  slug text not null unique check (is_form_slug(slug) and not (slug = any (reserved_page_slugs()))),
  page_template_key text not null default 'provider'
    references page_templates(key) on update cascade on delete restrict,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

create unique index provider_types_name_unique on provider_types (lower(name));

-- The public site reads types to build addresses, menus and cards.
alter table provider_types enable row level security;
create policy "public read provider_types" on provider_types for select using (true);
grant select on provider_types to anon, authenticated;
grant select, insert, update, delete on provider_types to service_role;

create table provider_positions (
  provider_id uuid not null references providers(id) on delete cascade,
  provider_type_id uuid not null references provider_types(id) on delete restrict,
  created_at timestamptz not null default now(),
  primary key (provider_id, provider_type_id)
);

create index provider_positions_type on provider_positions (provider_type_id);

alter table provider_positions enable row level security;
create policy "public read provider_positions" on provider_positions for select using (true);
grant select on provider_positions to anon, authenticated;
grant select, insert, update, delete on provider_positions to service_role;

-- Everyone today is a coach, and coaches' pages stay at /coaches/<slug>.
insert into provider_types (name, name_plural, slug, sort_order) values ('Coach', 'Coaches', 'coaches', 1);
insert into provider_positions (provider_id, provider_type_id)
select p.id, t.id from providers p cross join provider_types t;

update page_templates
set description = 'One provider: their photo and story, and Book Now with them.'
where key = 'provider';

alter table service_categories add column provider_type_id uuid references provider_types(id);
update service_categories set provider_type_id = (select id from provider_types where slug = 'coaches');
alter table service_categories alter column provider_type_id set not null;

-- ─────────────────────────────────────────────
-- WHO MAY PROVIDE WHAT
-- ─────────────────────────────────────────────

-- The type that provides a service (through its category's service category).
create or replace function service_provider_type(p_service_id uuid)
returns uuid
language sql
stable
set search_path = public
as $$
  select sc.provider_type_id
  from services s
  join lesson_categories c on c.id = s.category_id
  join service_categories sc on sc.id = c.service_category_id
  where s.id = p_service_id;
$$;

revoke execute on function service_provider_type(uuid) from public, anon, authenticated;
grant execute on function service_provider_type(uuid) to service_role;

create or replace function provider_holds_service_type()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_type uuid := service_provider_type(new.service_id);
begin
  if not exists (select 1 from provider_positions where provider_id = new.provider_id and provider_type_id = v_type) then
    raise exception '% isn''t a %, so they can''t provide %',
      (select name from providers where id = new.provider_id),
      lower((select name from provider_types where id = v_type)),
      (select name from services where id = new.service_id)
      using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke execute on function provider_holds_service_type() from public, anon, authenticated;

-- Providers provide services whether or not they're scheduled (a painter
-- paints helmets), so migration 20261205124515's refusal of unscheduled
-- services here goes. Locations, packages and bookings keep theirs.
drop trigger trg_provider_services_scheduled_only on provider_services;

create trigger trg_provider_services_type_held
  before insert or update on provider_services
  for each row execute function provider_holds_service_type();

-- A type stays while its holder still provides its services.
create or replace function keep_position_while_providing()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- A provider being deleted takes their services with them.
  if not exists (select 1 from providers where id = old.provider_id) then
    return old;
  end if;
  if exists (
    select 1 from provider_services ps
    where ps.provider_id = old.provider_id and service_provider_type(ps.service_id) = old.provider_type_id
  ) then
    raise exception '% still provides % services. Take those off first.',
      (select name from providers where id = old.provider_id),
      lower((select name from provider_types where id = old.provider_type_id))
      using errcode = '22023';
  end if;
  return old;
end;
$$;

revoke execute on function keep_position_while_providing() from public, anon, authenticated;

create trigger trg_provider_positions_keep_while_providing
  before delete on provider_positions
  for each row execute function keep_position_while_providing();

-- A service category changes type only if everyone providing its services
-- already holds the new type.
create or replace function service_category_type_change()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.provider_type_id is distinct from old.provider_type_id and exists (
    select 1
    from provider_services ps
    join services s on s.id = ps.service_id
    join lesson_categories c on c.id = s.category_id
    where c.service_category_id = new.id
      and not exists (select 1 from provider_positions pp
                      where pp.provider_id = ps.provider_id and pp.provider_type_id = new.provider_type_id)
  ) then
    raise exception 'Some providers of % services aren''t %. Give them that type first.',
      new.name, lower((select name_plural from provider_types where id = new.provider_type_id))
      using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke execute on function service_category_type_change() from public, anon, authenticated;

create trigger trg_service_categories_provider_type
  before update of provider_type_id on service_categories
  for each row execute function service_category_type_change();

-- ─────────────────────────────────────────────
-- ADDRESSES
-- A type's segment and a page's address never share a name, so
-- /<segment>/<slug> and /<page> can't be confused, whichever is made first.
-- ─────────────────────────────────────────────
create or replace function provider_type_slug_free()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if exists (select 1 from pages where slug = new.slug) then
    raise exception 'There''s already a page at /%. Choose another address for %.', new.slug, new.name_plural
      using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke execute on function provider_type_slug_free() from public, anon, authenticated;

create trigger trg_provider_types_slug_free
  before insert or update of slug on provider_types
  for each row execute function provider_type_slug_free();

create or replace function page_slug_not_a_provider_type()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_type text;
begin
  select name_plural into v_type from provider_types where slug = new.slug;
  if v_type is not null then
    raise exception '/% is where the % pages are. Choose another address.', new.slug, lower(v_type) || '''' using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke execute on function page_slug_not_a_provider_type() from public, anon, authenticated;

create trigger trg_pages_slug_not_a_provider_type
  before insert or update of slug on pages
  for each row execute function page_slug_not_a_provider_type();

-- A new page's free address steps around type segments too.
create or replace function free_page_slug(p_wish text, p_prefix text)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  v_slug text := p_wish;
  v_n int := 1;
begin
  if v_slug = any (reserved_page_slugs()) or exists (select 1 from pages where slug = v_slug)
     or exists (select 1 from provider_types where slug = v_slug) then
    v_slug := p_prefix || '-' || p_wish;
  end if;
  while v_slug = any (reserved_page_slugs()) or exists (select 1 from pages where slug = v_slug)
        or exists (select 1 from provider_types where slug = v_slug) loop
    v_n := v_n + 1;
    v_slug := p_prefix || '-' || p_wish || '-' || v_n;
  end loop;
  return v_slug;
end;
$$;

-- A provider's first type, in type order: it gives their canonical address.
create or replace function provider_primary_type(p_provider_id uuid)
returns provider_types
language sql
stable
security definer
set search_path = public
as $$
  select t.*
  from provider_positions pp
  join provider_types t on t.id = pp.provider_type_id
  where pp.provider_id = p_provider_id
  order by t.sort_order, t.created_at
  limit 1;
$$;

revoke execute on function provider_primary_type(uuid) from public, anon, authenticated;
grant execute on function provider_primary_type(uuid) to service_role;

-- ─────────────────────────────────────────────
-- PROVIDER PAGES
-- Made when a provider takes their first type, from that type's template
-- (before, every provider got one on being added, before anyone knew what
-- they provide).
-- ─────────────────────────────────────────────
create or replace function create_provider_page(p_provider_id uuid)
returns pages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_provider providers;
  v_template text;
begin
  select * into v_provider from providers where id = p_provider_id;
  if v_provider.id is null or exists (select 1 from pages where provider_id = p_provider_id) then
    return null;
  end if;
  v_template := coalesce((provider_primary_type(p_provider_id)).page_template_key, 'provider');
  return create_page(
    free_page_slug(coalesce(v_provider.slug, 'provider'), 'provider'),
    v_provider.name, v_template, v_provider.organization_id, v_provider.id, null, 'published'
  );
end;
$$;

-- Only the database and Edge Functions make pages.
revoke execute on function create_provider_page(uuid) from public, anon, authenticated;
grant execute on function create_provider_page(uuid) to service_role;

drop trigger providers_get_a_page on providers;

create or replace function give_new_provider_a_page()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from pages) and exists (select 1 from page_templates where key = 'provider') then
    perform create_provider_page(new.provider_id);
  end if;
  return new;
end;
$$;

create trigger provider_positions_give_a_page
  after insert on provider_positions
  for each row execute function give_new_provider_a_page();

-- Providers on the public site: each with their types and canonical address
-- (path), and what their published page says. Unchanged otherwise.
create or replace function site_providers()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'name', c.name,
    'slug', c.slug,
    'organization_id', c.organization_id,
    'type_ids', (select coalesce(jsonb_agg(pp.provider_type_id), '[]'::jsonb)
                 from provider_positions pp where pp.provider_id = c.id),
    'path', '/' || (provider_primary_type(c.id)).slug || '/' || c.slug,
    'has_page', p.id is not null,
    'tagline', p.description,
    'photo_path', coalesce(p.summary_media_path,
      (select ps.media_path from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1)),
    'photo_alt', case when p.summary_media_path is not null then c.name else
      (select ps.media_alt from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1) end,
    'intro', coalesce(p.summary_text,
      (select ps.body from page_sections ps join section_templates st on st.key = ps.section_template_key
        where ps.page_id = p.id and st.kind = 'content' and ps.body is not null order by ps.position limit 1))
  ) order by c.name), '[]'::jsonb)
    from providers_public c
    left join pages p on p.provider_id = c.id and p.status = 'published'
   where c.active
     and exists (select 1 from provider_positions pp where pp.provider_id = c.id);
$$;

-- A provider's published page at /<segment>/<slug>: only for a type they
-- hold. canonical_path is their first type's address, for the page's
-- canonical link when they hold more than one.
drop function site_provider_page(text);

create or replace function site_provider_page(p_type_slug text, p_provider_slug text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select page_json(p.id) || jsonb_build_object(
           'canonical_path', '/' || (provider_primary_type(c.id)).slug || '/' || c.slug)
    from pages p
    join providers c on c.id = p.provider_id
    join provider_positions pp on pp.provider_id = c.id
    join provider_types t on t.id = pp.provider_type_id
   where c.slug = p_provider_slug and t.slug = p_type_slug and p.status = 'published';
$$;

revoke execute on function site_provider_page(text, text) from public;
grant execute on function site_provider_page(text, text) to anon, authenticated, service_role;

-- ─────────────────────────────────────────────
-- MENUS: a "providers' pages" item may list one type only.
-- ─────────────────────────────────────────────
alter table navigation_items
  add column provider_type_id uuid references provider_types(id) on delete set null,
  add constraint navigation_items_provider_type_only_on_provider_pages
    check (provider_type_id is null or target = 'provider_pages');

create or replace function navigation_items_json(p_menu text, p_page_section_id uuid, p_parent_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(item order by position, label), '[]'::jsonb)
    from (
      select ni.position, ni.label,
             jsonb_build_object(
               'label', ni.label,
               'target', ni.target,
               'style', ni.style,
               'icon', ni.icon,
               'media_path', ni.media_path,
               'href', case ni.target
                         when 'page' then case when p.is_home then '/' else '/' || p.slug end
                         when 'route' then ni.target_route
                         when 'url' then ni.target_url
                       end,
               'booking_page', ni.booking_page_key,
               'provider_type_id', ni.provider_type_id,
               'items', case when ni.target = 'group' then navigation_items_json(null, null, ni.id) end
             ) as item
        from navigation_items ni
        left join pages p on p.id = ni.target_page_id
       where ((p_menu is not null and ni.menu = p_menu)
           or (p_page_section_id is not null and ni.page_section_id = p_page_section_id)
           or (p_parent_id is not null and ni.parent_id = p_parent_id))
         -- A page link counts only while that page is published.
         and (ni.target <> 'page' or p.status = 'published')
    ) items;
$$;

create or replace function insert_navigation_items(p_items jsonb, p_menu text, p_page_section_id uuid, p_parent_id uuid)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_item jsonb;
  v_position int := 0;
  v_id uuid;
begin
  for v_item in select value from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) loop
    v_position := v_position + 1;
    insert into navigation_items (
      menu, page_section_id, parent_id, position, label, target,
      target_page_id, target_route, target_url, booking_page_key, media_path, style, icon, provider_type_id
    ) values (
      p_menu, p_page_section_id, p_parent_id, v_position,
      btrim(v_item ->> 'label'),
      v_item ->> 'target',
      nullif(v_item ->> 'target_page_id', '')::uuid,
      nullif(btrim(v_item ->> 'target_route'), ''),
      nullif(btrim(v_item ->> 'target_url'), ''),
      nullif(v_item ->> 'booking_page_key', ''),
      nullif(v_item ->> 'media_path', ''),
      coalesce(nullif(v_item ->> 'style', ''), 'link'),
      nullif(v_item ->> 'icon', ''),
      case when v_item ->> 'target' = 'provider_pages' then nullif(v_item ->> 'provider_type_id', '')::uuid end
    )
    returning id into v_id;
    if v_item ->> 'target' = 'group' then
      perform insert_navigation_items(v_item -> 'items', null, null, v_id);
    end if;
  end loop;
end;
$$;

-- ─────────────────────────────────────────────
-- SAVING A PROVIDER'S TYPES
-- In one go: new types are added before old ones go, so a provider is never
-- left with none in between, and a type they still provide services as is
-- refused by trg_provider_positions_keep_while_providing.
-- ─────────────────────────────────────────────
create or replace function save_provider_positions(p_provider_id uuid, p_type_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from providers where id = p_provider_id) then
    raise exception 'Provider not found' using errcode = 'P0002';
  end if;
  if coalesce(cardinality(p_type_ids), 0) = 0 then
    raise exception 'A provider needs at least one type, such as Coach.' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(p_type_ids) t(id) where not exists (select 1 from provider_types pt where pt.id = t.id)) then
    raise exception 'That provider type no longer exists.' using errcode = '22023';
  end if;

  insert into provider_positions (provider_id, provider_type_id)
  select distinct p_provider_id, t from unnest(p_type_ids) t
  on conflict do nothing;

  delete from provider_positions
  where provider_id = p_provider_id and not (provider_type_id = any (p_type_ids));
end;
$$;

revoke execute on function save_provider_positions(uuid, uuid[]) from public, anon, authenticated;
grant execute on function save_provider_positions(uuid, uuid[]) to service_role;
