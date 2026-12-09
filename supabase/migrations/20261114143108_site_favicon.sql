-- The browser tab's icon, as a setting.
--
-- The site had no favicon at all: the tab showed the browser's generic icon.
-- It is the installation's own image, so a Site Setting, not a file in the
-- build; an installation that sets none keeps the generic icon.

alter table site_settings
  add column favicon_path text check (favicon_path is null or btrim(favicon_path) <> '');

comment on column site_settings.favicon_path is
  'The browser tab''s icon, in the site-media bucket (a square PNG or SVG). Null: the browser''s own icon.';

-- Appended last: create or replace view can only add columns at the end. The
-- view keeps its existing grants.
create or replace view site_settings_public as
  select site_name, social_links, default_timezone,
         header_logo_path, footer_logo_path, footer_text, credit_line, sponsors_title,
         accent_color, background_color, display_font, body_font, headline_font,
         trademark_notice, favicon_path
    from site_settings;
