-- A trademark notice, as a setting.
--
-- The small print at the very bottom of every page, under the copyright line:
-- which names and logos are the business's trademarks, and that other marks
-- shown (sponsors' logos, for instance) belong to their owners. It is the
-- installation's own wording, so a Site Setting, not code; an installation
-- that sets none shows nothing.

alter table site_settings
  add column trademark_notice text check (trademark_notice is null or btrim(trademark_notice) <> '');

comment on column site_settings.trademark_notice is
  'Shown under the footer''s copyright line on every page. Null: no notice.';

-- Appended last: create or replace view can only add columns at the end. The
-- view keeps its existing grants.
create or replace view site_settings_public as
  select site_name, social_links, default_timezone,
         header_logo_path, footer_logo_path, footer_text, credit_line, sponsors_title,
         accent_color, background_color, display_font, body_font, headline_font,
         trademark_notice
    from site_settings;
