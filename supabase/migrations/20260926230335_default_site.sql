-- The site a new installation starts with.
--
--   Page templates   Home, About Us, a coach's page, Required Forms, Book Now,
--                    a document (such as the Terms) and a plain content page,
--                    each with its sections and default navigation buttons.
--   create_default_site()
--                    Makes the default pages from them — Home, About Us,
--                    Required Forms, Book Now, the three policies and a page
--                    for every coach — and the header and footer menus. Run
--                    once, from the first-run setup screen or the Pages
--                    screen; never by a migration, so an installation that
--                    already has its own site is not touched.
--   Coach pages      Once a site has pages, every new coach gets a page from
--                    the coach template, at /coaches/<their address>, and the
--                    coach cards show what their page says.
--   Book Now lists   (booking_pages) say what they are for, and admins can
--                    add their own: the code no longer knows their keys.
--   The first admin  claim_first_admin() makes the first signed-in person the
--                    site admin, only while there is none.

-- ─────────────────────────────────────────────
-- Book Now lists describe themselves
-- ─────────────────────────────────────────────

alter table booking_pages add column description text;

update booking_pages b set description = d.description
  from (values
    ('menu', 'The Book Now button in the menu, on computers and phones (and any other link to the booking page)'),
    ('footer', 'The Book Now link in the footer'),
    ('home', 'The Book Now buttons on the home page'),
    ('about', 'The Book Now button on the About Us page'),
    ('dirt-craft', 'The Book Now button on the Dirt Craft page'),
    ('ride-craft', 'The Book Now button on the Ride Craft page'),
    ('trail-craft', 'The Book Now button on the Trail Craft page'),
    ('race-craft', 'The Book Now button on the Race Craft page'),
    ('coach-craft', 'The Book Now button on the Coach Craft page')
  ) as d(key, description)
 where b.key = d.key;

comment on column booking_pages.description is
  'Where this list''s Book Now buttons are, so admins know what they''re choosing.';

-- ─────────────────────────────────────────────
-- Templates can start a navigation section with buttons
-- ─────────────────────────────────────────────
-- Buttons as save_page takes them. A template can't know page ids, so its
-- buttons point at screens (/, /about), Book Now lists or the self-building
-- lists.

alter table page_template_sections add column items jsonb not null default '[]';

-- ─────────────────────────────────────────────
-- Making a page from a template
-- ─────────────────────────────────────────────
-- <<coach name>> in a template's words becomes the coach's name on a coach's
-- page.

drop function if exists create_page(text, text, text, uuid, uuid, uuid);

create or replace function create_page(
  p_slug text, p_title text, p_page_template_key text, p_organization_id uuid, p_coach_id uuid, p_user uuid,
  p_status text default 'draft'
)
returns pages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_page pages;
  v_coach_name text := (select name from coaches where id = p_coach_id);
  v_template record;
  v_section_id uuid;
  fill constant text := '<<coach name>>';
begin
  insert into pages (slug, title, page_template_key, organization_id, coach_id, updated_by)
  values (btrim(p_slug), btrim(p_title), p_page_template_key, p_organization_id, p_coach_id, p_user)
  returning * into v_page;

  for v_template in
    select * from page_template_sections where page_template_key = p_page_template_key order by position
  loop
    insert into page_sections (page_id, position, section_template_key, title, body, settings)
    values (
      v_page.id, v_template.position, v_template.section_template_key,
      replace(v_template.title, fill, coalesce(v_coach_name, '')),
      replace(v_template.body, fill, coalesce(v_coach_name, '')),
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

revoke execute on function create_page(text, text, text, uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function create_page(text, text, text, uuid, uuid, uuid, text) to service_role;

-- A free page address from a wish: the wish itself, or with a prefix, or
-- numbered.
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
  if v_slug = any (reserved_page_slugs()) or exists (select 1 from pages where slug = v_slug) then
    v_slug := p_prefix || '-' || p_wish;
  end if;
  while v_slug = any (reserved_page_slugs()) or exists (select 1 from pages where slug = v_slug) loop
    v_n := v_n + 1;
    v_slug := p_prefix || '-' || p_wish || '-' || v_n;
  end loop;
  return v_slug;
end;
$$;

-- ─────────────────────────────────────────────
-- The templates
-- ─────────────────────────────────────────────

insert into page_templates (key, name, description, built_in, position) values
  ('home',           'Home',           'The front page: a hero, what you do, the coaches, and Book Now.', true, 1),
  ('about',          'About Us',       'Who you are, and your coaches.', true, 2),
  ('coach',          'Coach page',     'One coach: their photo and story, and Book Now with them.', true, 3),
  ('required-forms', 'Required Forms', 'The forms riders sign before they ride.', true, 4),
  ('book-now',       'Book Now',       'An invitation to book, opening the booking flow.', true, 5),
  ('document',       'Document',       'One of the organization''s documents, such as its Terms and Conditions.', true, 6),
  ('content',        'Content page',   'A title and text, to build on.', true, 7);

insert into page_template_sections (page_template_key, position, section_template_key, title, body, settings, items) values
  ('home', 1, 'hero', 'Welcome',
   'Say who you are and what you coach, in a sentence or two.', '{}', '[]'),
  ('home', 2, 'photo-right', 'How we coach',
   'Tell riders what a lesson with you is like, and who it is for.', '{}', '[]'),
  ('home', 3, 'coach-cards', 'Meet the Coaches', null, '{}', '[]'),
  ('home', 4, 'book-now', 'Ready to ride?', 'Book a session today.', '{"booking_page": "home"}', '[]'),
  ('home', 5, 'navigation-buttons', null, null, '{}',
   '[{"label": "About Us", "target": "route", "target_route": "/about"},
     {"label": "Required Forms", "target": "route", "target_route": "/required-forms"},
     {"label": "Book Now", "target": "booking", "booking_page_key": "home", "style": "button"}]'),

  ('about', 1, 'hero', 'About Us', null, '{}', '[]'),
  ('about', 2, 'text', 'Our story', 'Tell riders how you started, and what you believe about coaching.', '{}', '[]'),
  ('about', 3, 'coach-cards', 'Meet the Coaches', null, '{}', '[]'),
  ('about', 4, 'navigation-buttons', null, null, '{}',
   '[{"label": "Home", "target": "route", "target_route": "/"},
     {"label": "Book Now", "target": "booking", "booking_page_key": "about", "style": "button"}]'),

  ('coach', 1, 'photo-left', '<<coach name>>',
   '<<coach name>>''s introduction is on its way. You can book a session with them today.', '{}', '[]'),
  ('coach', 2, 'book-now', 'Ride with <<coach name>>', null, '{"booking_page": "menu"}', '[]'),
  ('coach', 3, 'navigation-buttons', null, null, '{}',
   '[{"label": "About Us", "target": "route", "target_route": "/about"},
     {"label": "Home", "target": "route", "target_route": "/"}]'),

  -- The forms flow has its own heading and introduction.
  ('required-forms', 1, 'required-forms', null, null, '{}', '[]'),
  ('required-forms', 2, 'navigation-buttons', null, null, '{}',
   '[{"label": "Home", "target": "route", "target_route": "/"},
     {"label": "Book Now", "target": "booking", "booking_page_key": "menu", "style": "button"}]'),

  ('book-now', 1, 'hero', 'Book a Lesson', null, '{}', '[]'),
  ('book-now', 2, 'book-now', 'Choose a lesson, a coach and a time', null, '{"booking_page": "menu", "button_label": "Start booking"}', '[]'),
  ('book-now', 3, 'navigation-buttons', null, null, '{}',
   '[{"label": "Home", "target": "route", "target_route": "/"},
     {"label": "About Us", "target": "route", "target_route": "/about"}]'),

  ('document', 1, 'document', null, null, '{}', '[]'),
  ('document', 2, 'navigation-buttons', null, null, '{}',
   '[{"label": "Home", "target": "route", "target_route": "/"}]'),

  ('content', 1, 'text', 'New page', null, '{}', '[]'),
  ('content', 2, 'navigation-buttons', null, null, '{}',
   '[{"label": "Home", "target": "route", "target_route": "/"}]');

-- ─────────────────────────────────────────────
-- A page for every coach
-- ─────────────────────────────────────────────

create or replace function create_coach_page(p_coach_id uuid)
returns pages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_coach coaches;
begin
  select * into v_coach from coaches where id = p_coach_id;
  if v_coach.id is null or exists (select 1 from pages where coach_id = p_coach_id) then
    return null;
  end if;
  return create_page(
    free_page_slug(coalesce(v_coach.slug, 'coach'), 'coach'),
    v_coach.name, 'coach', v_coach.organization_id, v_coach.id, null, 'published'
  );
end;
$$;

revoke execute on function create_coach_page(uuid) from public, anon, authenticated;
grant execute on function create_coach_page(uuid) to service_role;

-- Only once the site is built from pages: before that, the site still shows
-- its built-in coach pages.
create or replace function give_new_coach_a_page()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from pages) and exists (select 1 from page_templates where key = 'coach') then
    perform create_coach_page(new.id);
  end if;
  return new;
end;
$$;

create trigger coaches_get_a_page
  after insert on coaches
  for each row execute function give_new_coach_a_page();

-- ─────────────────────────────────────────────
-- The default site
-- ─────────────────────────────────────────────

create or replace function create_default_site(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_home uuid;
  v_about uuid;
  v_document record;
  v_page pages;
  v_coach uuid;
begin
  if exists (select 1 from pages) then
    raise exception 'The site already has pages. Add more on the Pages screen.' using errcode = '22023';
  end if;

  v_home := (create_page('home', 'Home', 'home', null, null, p_user, 'published')).id;
  update pages set is_home = true where id = v_home;
  v_about := (create_page('about', 'About Us', 'about', null, null, p_user, 'published')).id;
  perform create_page('required-forms', 'Required Forms', 'required-forms', null, null, p_user, 'published');
  perform create_page('book-now', 'Book Now', 'book-now', null, null, p_user, 'published');

  -- A page for each of the site's documents (the policies), showing it.
  for v_document in
    select slug, name from form_templates where placement = 'page' and active order by position, name
  loop
    v_page := create_page(free_page_slug(v_document.slug, 'page'), v_document.name, 'document', null, null, p_user, 'draft');
    update page_sections ps set settings = jsonb_build_object('document', v_document.slug)
      from section_templates st
     where st.key = ps.section_template_key and st.kind = 'document' and ps.page_id = v_page.id;
    update pages set status = 'published' where id = v_page.id;
  end loop;

  for v_coach in select id from coaches order by name loop
    perform create_coach_page(v_coach);
  end loop;

  -- The menus, unless they have been set up already.
  if not exists (select 1 from navigation_items where menu = 'header') then
    perform save_menu('header', jsonb_build_array(
      jsonb_build_object('label', 'Coaches', 'target', 'coach_pages'),
      jsonb_build_object('label', 'About Us', 'target', 'page', 'target_page_id', v_about),
      jsonb_build_object('label', 'Events', 'target', 'events'),
      jsonb_build_object('label', 'Forms', 'target', 'required_forms'),
      jsonb_build_object('label', 'Book Now', 'target', 'booking', 'booking_page_key', 'menu', 'style', 'button')
    ));
  end if;
  if not exists (select 1 from navigation_items where menu = 'footer') then
    perform save_menu('footer', jsonb_build_array(
      jsonb_build_object('label', 'Home', 'target', 'page', 'target_page_id', v_home),
      jsonb_build_object('label', 'Book Now', 'target', 'booking', 'booking_page_key', 'footer'),
      jsonb_build_object('label', 'About Us', 'target', 'page', 'target_page_id', v_about),
      jsonb_build_object('label', 'Forms', 'target', 'required_forms'),
      jsonb_build_object('label', 'Policies', 'target', 'document_pages')
    ));
  end if;
end;
$$;

revoke execute on function create_default_site(uuid) from public, anon, authenticated;
grant execute on function create_default_site(uuid) to service_role;

-- ─────────────────────────────────────────────
-- What the public site reads: pages by address or by coach, and coach cards
-- ─────────────────────────────────────────────

create or replace function page_json(p_page_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'id', p.id,
    'slug', p.slug,
    'title', p.title,
    'description', p.description,
    'is_home', p.is_home,
    'organization_id', p.organization_id,
    'coach_id', p.coach_id,
    'sections', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', ps.id,
        'kind', st.kind,
        'layout', st.layout,
        'title', ps.title,
        'body', ps.body,
        'media_path', ps.media_path,
        'media_alt', ps.media_alt,
        'settings', ps.settings,
        'items', case when st.kind = 'navigation' then navigation_items_json(null, ps.id, null) end
      ) order by ps.position)
        from page_sections ps
        join section_templates st on st.key = ps.section_template_key
       where ps.page_id = p.id
    ), '[]'::jsonb)
  )
    from pages p
   where p.id = p_page_id and p.status = 'published';
$$;

create or replace function site_page(p_slug text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select page_json(id) from pages
   where status = 'published' and (case when p_slug is null then is_home else slug = p_slug end);
$$;

-- A coach's page, by the coach's own address (/coaches/<slug>).
create or replace function site_coach_page(p_coach_slug text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select page_json(p.id)
    from pages p
    join coaches c on c.id = p.coach_id
   where c.slug = p_coach_slug and p.status = 'published';
$$;

-- The coaches on the site, each with what their published page says: its
-- first photo, its first words and its description.
create or replace function site_coaches()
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
    'has_page', p.id is not null,
    'tagline', p.description,
    'photo_path', (select ps.media_path from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1),
    'photo_alt', (select ps.media_alt from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1),
    'intro', (select ps.body from page_sections ps join section_templates st on st.key = ps.section_template_key
               where ps.page_id = p.id and st.kind = 'content' and ps.body is not null order by ps.position limit 1)
  ) order by c.name), '[]'::jsonb)
    from coaches_public c
    left join pages p on p.coach_id = c.id and p.status = 'published'
   where c.active;
$$;

revoke execute on function page_json(uuid) from public, anon, authenticated;
grant execute on function page_json(uuid) to service_role;
revoke execute on function site_coach_page(text) from public;
revoke execute on function site_coaches() from public;
grant execute on function site_coach_page(text) to anon, authenticated, service_role;
grant execute on function site_coaches() to anon, authenticated, service_role;

-- ─────────────────────────────────────────────
-- The first site admin
-- ─────────────────────────────────────────────
-- Anybody signed in may become the site admin while there is none; after
-- that, only an existing admin makes more (Users & Roles).

create or replace function claim_first_admin(p_user uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  lock table profiles in share row exclusive mode;
  if exists (select 1 from profiles where role = 'admin') then
    return false;
  end if;
  update profiles set role = 'admin', coach_id = null where id = p_user;
  return found;
end;
$$;

revoke execute on function claim_first_admin(uuid) from public, anon, authenticated;
grant execute on function claim_first_admin(uuid) to service_role;
