-- More ways to draw a section, a framed page, and a page's summary.
--
-- The layouts Dirt Craft MTB's hand-built pages used, as section layouts any
-- site can use:
--
--   video_hero      a looping background video behind an outlined title, a
--                   line or two in the headline font, and a button
--   banner          a darkened photo behind a huge faint title (a tall one
--                   puts the title at the foot of the photo)
--   photo_headline  a gold-framed photo beside a large headline, with the
--                   text below
--   feature         a centred title, a photo, a quote in italics, then text
--   centered        a centred title and text
--   video_embed     an embedded video (YouTube or Vimeo) with a linked title
--
-- Any content section may end in a button (settings.cta_label with
-- settings.cta_booking_page or settings.cta_href); navigation buttons may
-- carry an arrow (icon) and a light style.
--
-- A page may be framed: its sections drawn inside one gold-bordered card, as
-- the Crafts pages are. And a page has a summary — a photo and a sentence or
-- two — that cards linking to it use, such as the coach cards.

create or replace function section_layout_is_valid(p_kind text, p_layout text)
returns boolean
language sql
immutable
as $$
  select case p_kind
    when 'content'        then p_layout in ('hero', 'media_left', 'media_right', 'media_top', 'text',
                                            'video_hero', 'banner', 'photo_headline', 'feature', 'centered', 'video_embed')
    when 'navigation'     then p_layout in ('buttons', 'cards', 'logos')
    when 'required_forms' then p_layout = 'form'
    when 'coach_cards'    then p_layout = 'grid'
    when 'document'       then p_layout = 'page'
    when 'booking'        then p_layout = 'call_to_action'
    else false
  end;
$$;

insert into section_templates (key, name, kind, layout, description, built_in, position) values
  ('video-hero',     'Video hero',       'content', 'video_hero',     'A looping video behind an outlined title, a line or two, and a button.', true, 6),
  ('banner',         'Banner',           'content', 'banner',         'A darkened photo behind a huge faint title, with lines under it.', true, 7),
  ('photo-headline', 'Photo headline',   'content', 'photo_headline', 'A framed photo beside a large headline, the text below.', true, 8),
  ('feature',        'Feature',          'content', 'feature',        'A centred title, a photo, a quote, then the text.', true, 9),
  ('centered-text',  'Centred text',     'content', 'centered',       'A centred title and text.', true, 9),
  ('video',          'Video',            'content', 'video_embed',    'An embedded YouTube or Vimeo video with a linked title.', true, 9);

-- ─────────────────────────────────────────────
-- Buttons: an arrow, and a light style
-- ─────────────────────────────────────────────

alter table navigation_items
  add column icon text check (icon in ('left', 'right', 'up', 'circle')),
  drop constraint navigation_items_style_check,
  add constraint navigation_items_style_check check (style in ('link', 'button', 'light'));

comment on column navigation_items.icon is
  'An arrow drawn with the label: left/right/up before or after it, circle (a circled arrow) after it.';

create or replace function insert_navigation_items(
  p_items jsonb, p_menu text, p_page_section_id uuid, p_parent_id uuid
)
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
      target_page_id, target_route, target_url, booking_page_key, media_path, style, icon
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
      nullif(v_item ->> 'icon', '')
    )
    returning id into v_id;
    if v_item ->> 'target' = 'group' then
      perform insert_navigation_items(v_item -> 'items', null, null, v_id);
    end if;
  end loop;
end;
$$;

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

-- ─────────────────────────────────────────────
-- Framed pages, and a page's summary
-- ─────────────────────────────────────────────

alter table pages
  add column framed             boolean not null default false,
  add column summary_media_path text,
  add column summary_text       text check (summary_text is null or btrim(summary_text) <> '');

comment on column pages.framed is 'Draw the page''s sections inside one gold-bordered card.';
comment on column pages.summary_media_path is 'The photo cards linking to this page show (the coach cards).';
comment on column pages.summary_text is 'The words cards linking to this page show.';

create or replace function save_page(p_page_id uuid, p_page jsonb, p_user uuid)
returns pages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_section jsonb;
  v_position int := 0;
  v_section_id uuid;
  v_page pages;
begin
  update pages
     set slug = btrim(p_page ->> 'slug'),
         title = btrim(p_page ->> 'title'),
         description = nullif(btrim(p_page ->> 'description'), ''),
         framed = coalesce((p_page ->> 'framed')::boolean, false),
         summary_media_path = nullif(p_page ->> 'summary_media_path', ''),
         summary_text = nullif(btrim(p_page ->> 'summary_text'), ''),
         updated_at = now(),
         updated_by = p_user
   where id = p_page_id
  returning * into v_page;
  if not found then
    raise exception 'Page not found' using errcode = 'P0002';
  end if;

  delete from page_sections where page_id = p_page_id;

  for v_section in select value from jsonb_array_elements(coalesce(p_page -> 'sections', '[]'::jsonb)) loop
    v_position := v_position + 1;
    insert into page_sections (page_id, position, section_template_key, title, body, media_path, media_alt, settings)
    values (
      p_page_id,
      v_position,
      v_section ->> 'section_template_key',
      nullif(btrim(v_section ->> 'title'), ''),
      nullif(btrim(v_section ->> 'body'), ''),
      nullif(v_section ->> 'media_path', ''),
      nullif(btrim(v_section ->> 'media_alt'), ''),
      coalesce(v_section -> 'settings', '{}'::jsonb)
    )
    returning id into v_section_id;
    perform insert_navigation_items(v_section -> 'items', null, v_section_id, null);
  end loop;

  return v_page;
end;
$$;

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
    'framed', p.framed,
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

-- Coach cards take the page's summary first, else its first photo and words.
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
    'photo_path', coalesce(p.summary_media_path,
      (select ps.media_path from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1)),
    'photo_alt', case when p.summary_media_path is not null then c.name else
      (select ps.media_alt from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1) end,
    'intro', coalesce(p.summary_text,
      (select ps.body from page_sections ps join section_templates st on st.key = ps.section_template_key
        where ps.page_id = p.id and st.kind = 'content' and ps.body is not null order by ps.position limit 1))
  ) order by c.name), '[]'::jsonb)
    from coaches_public c
    left join pages p on p.coach_id = c.id and p.status = 'published'
   where c.active;
$$;
