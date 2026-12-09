-- ─────────────────────────────────────────────
-- A PAGE PER PROVIDER TYPE
-- A person holding several types (Jason: coach and painter) had one page,
-- answering at every type's address, so /painters/jason-gainey showed his
-- coach page. Now each type a person holds has its own page, made from that
-- type's template and written separately: /coaches/jason-gainey is about his
-- coaching, /painters/jason-gainey about his painting.
--
--   pages.provider_type_id — which of the person's types the page is for.
--     A provider's page has one; no other page does. One page per person per
--     type, kept by provider_page_type().
--   The page hangs off the record that holds the type, so its Buy Now sells
--     that organization's services (Jason's painter page, Epic1Designs').
--   A type taken from a provider keeps its page, unshown, should they take
--     it again.
-- ─────────────────────────────────────────────

alter table pages drop constraint pages_provider_id_key;

alter table pages add column provider_type_id uuid references provider_types(id) on delete restrict;

-- Existing pages are for the first type their record holds, or else the
-- person's first type: the one whose address was canonical.
update pages pg
   set provider_type_id = coalesce(
     (select pp.provider_type_id
        from provider_positions pp
        join provider_types t on t.id = pp.provider_type_id
       where pp.provider_id = pg.provider_id
       order by t.sort_order, t.created_at
       limit 1),
     (person_primary_type((select person_id from providers where id = pg.provider_id))).id,
     (select id from provider_types order by sort_order, created_at limit 1))
 where pg.provider_id is not null;

alter table pages
  add constraint pages_provider_page_has_type check ((provider_id is null) = (provider_type_id is null));

create unique index pages_provider_type on pages (provider_id, provider_type_id) where provider_id is not null;

-- A provider's page saved without a type (a seed, an older caller) is for
-- the first type its record holds that the person has no page for yet. And
-- a person has one page per type, across all their records.
create or replace function provider_page_type()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_person uuid;
begin
  if new.provider_id is null then
    return new;
  end if;
  select person_id into v_person from providers where id = new.provider_id;

  if new.provider_type_id is null then
    select pp.provider_type_id into new.provider_type_id
      from provider_positions pp
      join provider_types t on t.id = pp.provider_type_id
     where pp.provider_id = new.provider_id
       and not exists (
         select 1 from pages pg join providers r on r.id = pg.provider_id
          where r.person_id = v_person and pg.provider_type_id = pp.provider_type_id and pg.id <> new.id)
     order by t.sort_order, t.created_at
     limit 1;
  end if;

  if exists (
    select 1 from pages pg join providers r on r.id = pg.provider_id
     where r.person_id = v_person and pg.provider_type_id = new.provider_type_id and pg.id <> new.id
  ) then
    raise exception '% already has a % page.',
      (select name from providers where id = new.provider_id),
      lower((select name from provider_types where id = new.provider_type_id))
      using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke execute on function provider_page_type() from public, anon, authenticated;

create trigger pages_provider_page_type
  before insert or update of provider_id, provider_type_id on pages
  for each row execute function provider_page_type();

-- ─────────────────────────────────────────────
-- MAKING PAGES
-- ─────────────────────────────────────────────

-- create_page takes the type a provider's page is for.
drop function create_page(text, text, text, uuid, uuid, uuid, text);

create or replace function create_page(
  p_slug text, p_title text, p_page_template_key text, p_organization_id uuid, p_provider_id uuid, p_user uuid,
  p_status text default 'draft', p_provider_type_id uuid default null
)
returns pages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_page pages;
  v_provider_name text := (select name from providers where id = p_provider_id);
  v_template record;
  v_section_id uuid;
  fill constant text := '<<provider name>>';
begin
  insert into pages (slug, title, page_template_key, organization_id, provider_id, provider_type_id, updated_by)
  values (btrim(p_slug), btrim(p_title), p_page_template_key, p_organization_id, p_provider_id, p_provider_type_id, p_user)
  returning * into v_page;

  for v_template in
    select * from page_template_sections where page_template_key = p_page_template_key order by position
  loop
    insert into page_sections (page_id, position, section_template_key, title, body, settings)
    values (
      v_page.id, v_template.position, v_template.section_template_key,
      replace(v_template.title, fill, coalesce(v_provider_name, '')),
      replace(v_template.body, fill, coalesce(v_provider_name, '')),
      v_template.settings
    )
    returning id into v_section_id;
    perform insert_navigation_items(v_template.items, null, v_section_id, null);
  end loop;

  if p_status = 'published' then
    update pages set status = 'published' where id = v_page.id returning * into v_page;
  end if;
  return v_page;
end;
$$;

revoke execute on function create_page(text, text, text, uuid, uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function create_page(text, text, text, uuid, uuid, uuid, text, uuid) to service_role;

-- A provider's page for one type they hold, from that type's template,
-- unless the person has one for it already. The person's first page takes
-- their web address as its own; later ones add the type (jason-gainey-painter).
create or replace function create_provider_page(p_provider_id uuid, p_provider_type_id uuid)
returns pages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_provider providers;
  v_type provider_types;
  v_wish text;
begin
  select * into v_provider from providers where id = p_provider_id;
  select * into v_type from provider_types where id = p_provider_type_id;
  if v_provider.id is null or v_type.id is null
     or not exists (select 1 from provider_positions where provider_id = p_provider_id and provider_type_id = p_provider_type_id)
     or exists (
       select 1 from pages pg join providers r on r.id = pg.provider_id
        where r.person_id = v_provider.person_id and pg.provider_type_id = p_provider_type_id)
  then
    return null;
  end if;

  v_wish := coalesce(v_provider.slug, 'provider');
  if exists (select 1 from pages pg join providers r on r.id = pg.provider_id where r.person_id = v_provider.person_id) then
    v_wish := v_wish || '-' || coalesce(nullif(trim(both '-' from regexp_replace(lower(v_type.name), '[^a-z0-9]+', '-', 'g')), ''), 'page');
  end if;

  return create_page(
    free_page_slug(v_wish, 'provider'),
    v_provider.name, v_type.page_template_key, v_provider.organization_id, v_provider.id, null, 'published', v_type.id
  );
end;
$$;

revoke execute on function create_provider_page(uuid, uuid) from public, anon, authenticated;
grant execute on function create_provider_page(uuid, uuid) to service_role;

-- A page for each type a record holds that its person has none for (the
-- default site and the seeds call this). Returns the last one made.
create or replace function create_provider_page(p_provider_id uuid)
returns pages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_type uuid;
  v_made pages;
  v_page pages;
begin
  for v_type in
    select pp.provider_type_id
      from provider_positions pp
      join provider_types t on t.id = pp.provider_type_id
     where pp.provider_id = p_provider_id
     order by t.sort_order, t.created_at
  loop
    v_made := create_provider_page(p_provider_id, v_type);
    if v_made.id is not null then
      v_page := v_made;
    end if;
  end loop;
  return v_page;
end;
$$;

revoke execute on function create_provider_page(uuid) from public, anon, authenticated;
grant execute on function create_provider_page(uuid) to service_role;

-- Taking a type gives its page.
create or replace function give_new_provider_a_page()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from pages) then
    perform create_provider_page(new.provider_id, new.provider_type_id);
  end if;
  return new;
end;
$$;

-- A record that is deleted hands each of its pages to another of the
-- person's records, one holding the page's type if there is one.
create or replace function hand_over_to_other_record()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_other uuid;
begin
  select id into v_other from providers
   where person_id = old.person_id and id <> old.id
   order by active desc, created_at
   limit 1;
  if v_other is not null then
    update pages pg
       set provider_id = coalesce(
         (select r.id
            from providers r
            join provider_positions pp on pp.provider_id = r.id and pp.provider_type_id = pg.provider_type_id
           where r.person_id = old.person_id and r.id <> old.id
           order by r.active desc, r.created_at
           limit 1),
         v_other)
     where pg.provider_id = old.id;
    update profiles set provider_id = v_other where provider_id = old.id;
  end if;
  return old;
end;
$$;

-- Everyone already holding a type they have no page for gets one, once the
-- site is built from pages: the record holding it, the active one first.
do $$
declare
  v record;
begin
  if exists (select 1 from pages) then
    for v in
      select distinct on (p.person_id, pp.provider_type_id) p.id as provider_id, pp.provider_type_id
        from providers p
        join provider_positions pp on pp.provider_id = p.id
       order by p.person_id, pp.provider_type_id, p.active desc, p.created_at
    loop
      perform create_provider_page(v.provider_id, v.provider_type_id);
    end loop;
  end if;
end;
$$;

-- ─────────────────────────────────────────────
-- THE PUBLIC SITE
-- ─────────────────────────────────────────────

-- One entry per person seen on the site, as before, and now under pages one
-- per type they hold: its address, the record it is provided through, and
-- what its published page says, for that type's menus and cards. The
-- top-level fields are their first type's, as before.
create or replace function site_providers()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with seen as (
    select c.id, c.name, c.slug, c.organization_id, p.person_id, p.created_at
      from providers_public c
      join providers p on p.id = c.id
     where c.active
       and exists (select 1 from provider_positions pp where pp.provider_id = c.id)
  ),
  -- Each type each person holds, through the record whose page it is, or
  -- else their first record holding it.
  held as (
    select distinct on (s.person_id, pp.provider_type_id)
           s.person_id, pp.provider_type_id as type_id, s.id as provider_id, s.slug
      from seen s
      join provider_positions pp on pp.provider_id = s.id
      left join pages pg on pg.provider_id = s.id and pg.provider_type_id = pp.provider_type_id and pg.status = 'published'
     order by s.person_id, pp.provider_type_id, (pg.id is null), s.created_at
  ),
  entries as (
    select h.person_id, h.provider_id, t.sort_order, t.created_at as type_created,
           jsonb_build_object(
             'type_id', t.id,
             'provider_id', h.provider_id,
             'path', '/' || t.slug || '/' || h.slug,
             'has_page', p.id is not null,
             'tagline', p.description,
             'photo_path', coalesce(p.summary_media_path,
               (select ps.media_path from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1)),
             'photo_alt', case when p.summary_media_path is not null then (select name from providers where id = h.provider_id) else
               (select ps.media_alt from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1) end,
             'intro', coalesce(p.summary_text,
               (select ps.body from page_sections ps join section_templates st on st.key = ps.section_template_key
                 where ps.page_id = p.id and st.kind = 'content' and ps.body is not null order by ps.position limit 1))
           ) as entry
      from held h
      join provider_types t on t.id = h.type_id
      left join lateral (
        select pg.* from pages pg join providers r on r.id = pg.provider_id
         where r.person_id = h.person_id and pg.provider_type_id = h.type_id and pg.status = 'published'
         limit 1
      ) p on true
  ),
  people as (
    select e.person_id,
           (array_agg(e.entry order by e.sort_order, e.type_created))[1] as first_entry,
           jsonb_agg(e.entry order by e.sort_order, e.type_created) as pages
      from entries e
     group by e.person_id
  )
  select coalesce(jsonb_agg(
    (pe.first_entry - 'type_id' - 'provider_id') || jsonb_build_object(
      'id', s.id,
      'name', s.name,
      'slug', s.slug,
      'organization_id', s.organization_id,
      'organization_ids', (select jsonb_agg(distinct o.organization_id) from seen o where o.person_id = pe.person_id),
      'type_ids', (select jsonb_agg(e -> 'type_id') from jsonb_array_elements(pe.pages) e),
      'pages', pe.pages
    ) order by s.name), '[]'::jsonb)
    from people pe
    join seen s on s.id = (pe.first_entry ->> 'provider_id')::uuid;
$$;

revoke execute on function site_providers() from public;
grant execute on function site_providers() to anon, authenticated, service_role;

-- A person's page for one type, at /<type>/<slug>, while one of their
-- records holds that type. Each type's page is its own canonical address.
create or replace function site_provider_page(p_type_slug text, p_provider_slug text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select page_json(pg.id) || jsonb_build_object('canonical_path', '/' || t.slug || '/' || c.slug)
    from pages pg
    join providers c on c.id = pg.provider_id
    join provider_types t on t.id = pg.provider_type_id
   where c.slug = p_provider_slug
     and t.slug = p_type_slug
     and pg.status = 'published'
     and exists (
       select 1
         from providers r
         join provider_positions pp on pp.provider_id = r.id
        where r.person_id = c.person_id and pp.provider_type_id = t.id
     )
   limit 1;
$$;

revoke execute on function site_provider_page(text, text) from public;
grant execute on function site_provider_page(text, text) to anon, authenticated, service_role;
