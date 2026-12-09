-- The website's pages, built from sections, and the site's menus.
--
-- Until now every public page was a React component with its words and photos
-- written in. From here a page is data:
--
--   section_templates   The kinds of section a page can hold, each with a
--                       layout the site knows how to draw. 'content' sections
--                       are a title, a photo and text (a hero, photo beside
--                       text, text alone…); the others do something: a row
--                       of navigation buttons, the Required Forms flow, the
--                       coaches' cards, a document such as the Terms, a Book
--                       Now call to action. Built-in ones are created here;
--                       admins can add more of the kinds and layouts that
--                       exist.
--   page_templates      A starting list of sections for a new page.
--   pages               A page at /<slug> (the home page at /), owned by the
--                       site, an organization, or one coach.
--   page_sections       A page's sections in order. A page may use a section
--                       template any number of times, each with its own
--                       content.
--   navigation_items    Buttons and links: the site-wide header and footer
--                       menus, and the buttons in a page's navigation
--                       sections. Each points at a page, an app screen, an
--                       outside address, a Book Now list, or a list the site
--                       builds itself (coach pages, forms, policy pages,
--                       events); a 'group' holds a dropdown of others.
--
-- The one rule every page keeps: a published page has a navigation section
-- with at least one button, so no page is a dead end. It is checked when the
-- transaction commits, so a page can be assembled in any order.
--
-- Photos live in the public site-media storage bucket; a section stores the
-- path. Only the service role writes there (the page editor's Edge Function).

-- ─────────────────────────────────────────────
-- Photos
-- ─────────────────────────────────────────────

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('site-media', 'site-media', true, 20971520,
        array['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml', 'video/mp4', 'video/webm'])
on conflict (id) do nothing;

-- ─────────────────────────────────────────────
-- Section templates
-- ─────────────────────────────────────────────

-- The kinds of section the site can draw, and the layouts of each. The site
-- (src/components/sections) has a renderer for every pair; a new layout
-- needs one there too.
create or replace function section_layout_is_valid(p_kind text, p_layout text)
returns boolean
language sql
immutable
as $$
  select case p_kind
    when 'content'        then p_layout in ('hero', 'media_left', 'media_right', 'media_top', 'text')
    when 'navigation'     then p_layout in ('buttons', 'cards', 'logos')
    when 'required_forms' then p_layout = 'form'
    when 'coach_cards'    then p_layout = 'grid'
    when 'document'       then p_layout = 'page'
    when 'booking'        then p_layout = 'call_to_action'
    else false
  end;
$$;

create table section_templates (
  key         text primary key check (is_form_slug(key)),
  name        text not null check (btrim(name) <> ''),
  kind        text not null,
  layout      text not null,
  description text,
  built_in    boolean not null default false,
  position    int not null default 0,
  constraint section_templates_layout check (section_layout_is_valid(kind, layout))
);

comment on table section_templates is
  'The kinds of section a page can hold. kind decides what it does, layout how '
  'it is drawn. Built-in ones cannot be removed.';

alter table section_templates enable row level security;
grant select, insert, update, delete on section_templates to service_role;

insert into section_templates (key, name, kind, layout, description, built_in, position) values
  ('hero',               'Hero',                   'content',        'hero',           'A full-width photo with the title over it, and text below.', true, 1),
  ('photo-left',         'Photo left, text right', 'content',        'media_left',     'A photo beside the title and text.', true, 2),
  ('photo-right',        'Text left, photo right', 'content',        'media_right',    'The title and text beside a photo.', true, 3),
  ('photo-above',        'Photo above text',       'content',        'media_top',      'A photo, then the title and text.', true, 4),
  ('text',               'Text',                   'content',        'text',           'A title and text, no photo.', true, 5),
  ('navigation-buttons', 'Navigation buttons',     'navigation',     'buttons',        'A row of buttons to other pages.', true, 10),
  ('navigation-cards',   'Navigation cards',       'navigation',     'cards',          'Cards with a photo, each opening another page.', true, 11),
  ('logo-strip',         'Logo strip',             'navigation',     'logos',          'A band of logos, each a link (sponsors, partners).', true, 12),
  ('required-forms',     'Required forms',         'required_forms', 'form',           'The Required Forms flow: check status, then sign.', true, 20),
  ('coach-cards',        'Coach cards',            'coach_cards',    'grid',           'A card for every coach on the site, opening their page.', true, 21),
  ('document',           'Document',               'document',       'page',           'One of the organization''s documents, such as its Terms and Conditions.', true, 22),
  ('book-now',           'Book Now',               'booking',        'call_to_action', 'A call to action opening the booking flow on a chosen list of lessons.', true, 23);

-- ─────────────────────────────────────────────
-- Page templates
-- ─────────────────────────────────────────────

create table page_templates (
  key         text primary key check (is_form_slug(key)),
  name        text not null check (btrim(name) <> ''),
  description text,
  built_in    boolean not null default false,
  position    int not null default 0
);

create table page_template_sections (
  page_template_key    text not null references page_templates(key) on delete cascade on update cascade,
  position             int not null,
  section_template_key text not null references section_templates(key) on update cascade,
  title                text,
  body                 text,
  settings             jsonb not null default '{}',
  primary key (page_template_key, position)
);

comment on table page_templates is
  'Starting points for new pages: the sections a new page is given, with any '
  'starting words. Nothing links a page back to its template once made.';

alter table page_templates enable row level security;
alter table page_template_sections enable row level security;
grant select, insert, update, delete on page_templates, page_template_sections to service_role;

-- ─────────────────────────────────────────────
-- Pages
-- ─────────────────────────────────────────────

create table pages (
  id                uuid primary key default gen_random_uuid(),
  -- Served at /<slug>, and the home page also at /. The same rules as a
  -- document page's address: no route the app already uses.
  slug              text not null unique
                    check (is_form_slug(slug) and not (slug = any (reserved_page_slugs()))),
  title             text not null check (btrim(title) <> ''),
  description       text,
  page_template_key text references page_templates(key) on delete set null on update cascade,
  -- Whose page it is. Null: the site's, which site admins edit. An
  -- organization's page its org admins may edit too.
  organization_id   uuid references organizations(id) on delete cascade,
  -- A coach's own page, one each.
  coach_id          uuid unique references coaches(id) on delete cascade,
  is_home           boolean not null default false,
  status            text not null default 'draft' check (status in ('draft', 'published')),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  updated_by        uuid references auth.users(id) on delete set null,
  constraint pages_coach_page_has_organization check (coach_id is null or organization_id is not null)
);

create unique index pages_one_home on pages ((true)) where is_home;

comment on column pages.status is
  'draft: only the editor shows it. published: public, and it must have a '
  'navigation section with at least one button.';

alter table pages enable row level security;
grant select, insert, update, delete on pages to service_role;

-- A coach's page belongs to the coach's organization.
create or replace function set_coach_page_organization()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.coach_id is not null then
    new.organization_id := (select organization_id from coaches where id = new.coach_id);
  end if;
  return new;
end;
$$;

create trigger pages_coach_page_organization
  before insert or update of coach_id, organization_id on pages
  for each row execute function set_coach_page_organization();

-- ─────────────────────────────────────────────
-- A page's sections
-- ─────────────────────────────────────────────

create table page_sections (
  id                   uuid primary key default gen_random_uuid(),
  page_id              uuid not null references pages(id) on delete cascade,
  position             int not null,
  section_template_key text not null references section_templates(key) on update cascade,
  title                text,
  -- Paragraphs separated by a blank line; "- " starts a bullet; **bold**
  -- and [text](link) as on document pages.
  body                 text,
  -- A path in the site-media bucket.
  media_path           text,
  media_alt            text,
  -- What a built-in section needs: {"document": "<slug>"} for a document,
  -- {"booking_page": "<key>"} for Book Now, {"button_label": "…"}.
  settings             jsonb not null default '{}',
  constraint page_sections_position unique (page_id, position) deferrable initially deferred
);

create index idx_page_sections_page on page_sections (page_id);

alter table page_sections enable row level security;
grant select, insert, update, delete on page_sections to service_role;

-- ─────────────────────────────────────────────
-- Navigation: site menus and page buttons
-- ─────────────────────────────────────────────

create table navigation_items (
  id               uuid primary key default gen_random_uuid(),
  -- Where it sits: one of the site menus, a page's navigation section, or
  -- inside a group (a dropdown).
  menu             text check (menu in ('header', 'footer')),
  page_section_id  uuid references page_sections(id) on delete cascade,
  parent_id        uuid references navigation_items(id) on delete cascade,
  position         int not null default 0,
  label            text not null check (btrim(label) <> ''),
  target           text not null check (target in (
                     'page', 'route', 'url', 'booking', 'group',
                     'coach_pages', 'required_forms', 'document_pages', 'events')),
  -- Deleting a page removes the buttons that open it; the navigation rule
  -- below still refuses it if that would leave another published page with
  -- no buttons.
  target_page_id   uuid references pages(id) on delete cascade,
  -- An app screen, e.g. /events or /login.
  target_route     text check (target_route ~ '^/[^\s]*$'),
  target_url       text check (target_url ~ '^(https://|mailto:)[^\s]+$'),
  booking_page_key text references booking_pages(key) on update cascade,
  -- A logo or card photo, in the site-media bucket.
  media_path       text,
  -- 'button' draws it as a filled button (Book Now); 'link' as a link.
  style            text not null default 'link' check (style in ('link', 'button')),
  constraint navigation_items_one_place check (num_nonnulls(menu, page_section_id, parent_id) = 1),
  constraint navigation_items_target check (
    case target
      when 'page'    then target_page_id is not null and num_nonnulls(target_route, target_url, booking_page_key) = 0
      when 'route'   then target_route is not null and num_nonnulls(target_page_id, target_url, booking_page_key) = 0
      when 'url'     then target_url is not null and num_nonnulls(target_page_id, target_route, booking_page_key) = 0
      when 'booking' then booking_page_key is not null and num_nonnulls(target_page_id, target_route, target_url) = 0
      else num_nonnulls(target_page_id, target_route, target_url, booking_page_key) = 0
    end
  ),
  -- A dropdown holds plain links; groups and self-building lists sit at the
  -- top of a menu or section.
  constraint navigation_items_nesting check (
    parent_id is null or target in ('page', 'route', 'url', 'booking')
  )
);

create index idx_navigation_items_section on navigation_items (page_section_id);
create index idx_navigation_items_parent on navigation_items (parent_id);
create index idx_navigation_items_page on navigation_items (target_page_id);

comment on table navigation_items is
  'The site''s header and footer menus, and the buttons of pages'' navigation '
  'sections. coach_pages, required_forms, document_pages and events are lists '
  'the site builds from its coaches, forms, pages and upcoming events.';

alter table navigation_items enable row level security;
grant select, insert, update, delete on navigation_items to service_role;

-- A group's children must themselves be under a group, and a page's buttons
-- in one of its navigation sections.
create or replace function check_navigation_item_place()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.parent_id is not null
     and (select target from navigation_items where id = new.parent_id) <> 'group' then
    raise exception 'Only a group holds other menu items.' using errcode = '22023';
  end if;
  if new.page_section_id is not null
     and (select st.kind from page_sections ps join section_templates st on st.key = ps.section_template_key
           where ps.id = new.page_section_id) <> 'navigation' then
    raise exception 'Buttons belong in a navigation section.' using errcode = '22023';
  end if;
  return new;
end;
$$;

create trigger navigation_items_in_their_place
  before insert or update of parent_id, page_section_id on navigation_items
  for each row execute function check_navigation_item_place();

-- ─────────────────────────────────────────────
-- No published page is a dead end
-- ─────────────────────────────────────────────

create or replace function page_has_navigation(p_page_id uuid)
returns boolean
language sql
stable
set search_path = public
as $$
  select exists (
    select 1
      from page_sections ps
      join section_templates st on st.key = ps.section_template_key
      join navigation_items ni on ni.page_section_id = ps.id
     where ps.page_id = p_page_id and st.kind = 'navigation'
  );
$$;

create or replace function check_page_navigation()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_page_ids uuid[];
  v_page record;
begin
  if tg_table_name = 'pages' then
    v_page_ids := array[new.id];
  elsif tg_table_name = 'page_sections' then
    v_page_ids := array_remove(array[
      case when tg_op <> 'INSERT' then old.page_id end,
      case when tg_op <> 'DELETE' then new.page_id end
    ], null);
  else
    v_page_ids := array(
      select ps.page_id from page_sections ps
       where ps.id in (
         case when tg_op <> 'INSERT' then old.page_section_id end,
         case when tg_op <> 'DELETE' then new.page_section_id end
       )
    );
  end if;

  for v_page in select id, title from pages where id = any (v_page_ids) and status = 'published' loop
    if not page_has_navigation(v_page.id) then
      raise exception 'The page "%" needs a navigation section with at least one button before it can be published.', v_page.title
        using errcode = '23514';
    end if;
  end loop;
  return null;
end;
$$;

create constraint trigger pages_need_navigation
  after insert or update of status on pages
  deferrable initially deferred
  for each row execute function check_page_navigation();

create constraint trigger page_sections_keep_navigation
  after insert or update or delete on page_sections
  deferrable initially deferred
  for each row execute function check_page_navigation();

create constraint trigger navigation_items_keep_navigation
  after insert or update or delete on navigation_items
  deferrable initially deferred
  for each row execute function check_page_navigation();

-- ─────────────────────────────────────────────
-- What the public site reads
-- ─────────────────────────────────────────────
-- Published pages only, with every link resolved to an address. A link to a
-- page that isn't published is left out rather than shown broken.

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
               'media_path', ni.media_path,
               'href', case ni.target
                         when 'page' then case when p.is_home then '/' else '/' || p.slug end
                         when 'route' then ni.target_route
                         when 'url' then ni.target_url
                       end,
               'booking_page', ni.booking_page_key,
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

-- p_slug null: the home page.
create or replace function site_page(p_slug text)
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
   where p.status = 'published'
     and (case when p_slug is null then p.is_home else p.slug = p_slug end);
$$;

create or replace function site_menus()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'header', navigation_items_json('header', null, null),
    'footer', navigation_items_json('footer', null, null)
  );
$$;

revoke execute on function navigation_items_json(text, uuid, uuid) from public, anon, authenticated;
grant execute on function navigation_items_json(text, uuid, uuid) to service_role;
revoke execute on function site_page(text) from public;
revoke execute on function site_menus() from public;
grant execute on function site_page(text) to anon, authenticated, service_role;
grant execute on function site_menus() to anon, authenticated, service_role;
