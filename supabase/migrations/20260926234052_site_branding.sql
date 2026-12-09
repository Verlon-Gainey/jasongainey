-- The site's look, as settings.
--
-- The logos, the footer's words, the sponsors band, the colours and the
-- fonts were Dirt Craft MTB's, written into the code. They become Site
-- Settings (and, for the sponsors, a third menu of logo links), so another
-- installation shows its own. An installation that sets nothing gets no
-- logo (the site name instead), no footer words, no sponsors band, and the
-- default colours and fonts.

-- The fonts the site can load. A font here is one Google Fonts serves; the
-- site builds the stylesheet link from the three chosen.
create or replace function site_fonts()
returns text[]
language sql
immutable
as $$
  select array[
    'Mohave', 'Roboto', 'Cardo', 'Inter', 'Montserrat', 'Oswald', 'Bebas Neue', 'Lora',
    'Playfair Display', 'Open Sans', 'Lato', 'Merriweather', 'Libre Baskerville', 'Source Sans 3'
  ];
$$;

alter table site_settings
  add column header_logo_path text,
  add column footer_logo_path text,
  -- The words beside the footer's logo, and the small line at the very bottom.
  add column footer_text      text check (footer_text is null or btrim(footer_text) <> ''),
  add column credit_line      text check (credit_line is null or btrim(credit_line) <> ''),
  -- The heading over the sponsors band (the 'sponsors' menu).
  add column sponsors_title   text check (sponsors_title is null or btrim(sponsors_title) <> ''),
  add column accent_color     text not null default '#C08D1D' check (accent_color ~ '^#[0-9A-Fa-f]{6}$'),
  add column background_color text not null default '#000000' check (background_color ~ '^#[0-9A-Fa-f]{6}$'),
  add column display_font     text not null default 'Mohave' check (display_font = any (site_fonts())),
  add column body_font        text not null default 'Roboto' check (body_font = any (site_fonts())),
  add column headline_font    text not null default 'Cardo' check (headline_font = any (site_fonts()));

comment on column site_settings.header_logo_path is 'The header''s logo, in the site-media bucket. Null: the site name.';
comment on column site_settings.accent_color is 'Buttons, headings and links (#rrggbb).';
comment on column site_settings.display_font is 'Headings and buttons.';
comment on column site_settings.headline_font is 'Large display lines: heroes and photo headlines.';

create or replace view site_settings_public as
  select site_name, social_links, default_timezone,
         header_logo_path, footer_logo_path, footer_text, credit_line, sponsors_title,
         accent_color, background_color, display_font, body_font, headline_font
    from site_settings;

-- The sponsors band: a menu of logo links shown above the footer on every page.
alter table navigation_items drop constraint navigation_items_menu_check;
alter table navigation_items add constraint navigation_items_menu_check check (menu in ('header', 'footer', 'sponsors'));

create or replace function save_menu(p_menu text, p_items jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_menu not in ('header', 'footer', 'sponsors') then
    raise exception 'Unknown menu %', p_menu using errcode = '22023';
  end if;
  delete from navigation_items where menu = p_menu;
  perform insert_navigation_items(p_items, p_menu, null, null);
end;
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
    'footer', navigation_items_json('footer', null, null),
    'sponsors', navigation_items_json('sponsors', null, null)
  );
$$;
