-- ─────────────────────────────────────────────
-- THE WEBSITE — every environment
-- ─────────────────────────────────────────────
-- The pages and menus, copied from the Jason Gainey organization's pages on
-- dirtcraftmtb dev. Its landing page becomes this site's home page. The hero
-- photo is supabase/seeds/media/site-media/pages/…, which
-- scripts/upload-media.sh puts in the site-media bucket (SQL can't).
--
-- All or nothing, once: if the site has any page already, none of this runs,
-- so re-seeding never overwrites what an admin has since changed.
do $site$
declare
  home    constant uuid := 'e1d0a9e0-0000-4000-8000-000000000001';
  painter constant uuid := '92cd80c3-aff2-4939-a491-fb1cea2903bf';
  terms   constant uuid := 'e1d0a9e0-0000-4000-8000-000000000002';
  privacy constant uuid := 'e1d0a9e0-0000-4000-8000-000000000003';
  cancel  constant uuid := 'e1d0a9e0-0000-4000-8000-000000000004';
  jason   constant uuid := 'e1d0a50e-3f2c-4b7a-8d19-6c5e4f3a2b10';
  org     constant uuid := 'e1d0e51a-7c3b-4d2a-9f6e-2b8c4a1d5e70';
  painters constant uuid := '0837e5b6-8a60-437e-b01b-57b9bcaf547e';
  s uuid;
  c uuid;
begin
  if exists (select 1 from pages) then
    return;
  end if;

  insert into pages (id, slug, title, description, is_home, organization_id, provider_id, provider_type_id, page_template_key) values
    (home,    'home',                 'Jason Gainey',         'Custom painted helmets', true, null, null, null, null),
    (painter, 'jason-gainey-painter', 'Jason Gainey',         null, false, org, jason, painters, 'provider'),
    (terms,   'terms-and-conditions', 'Terms and Conditions', null, false, null, null, null, null),
    (privacy, 'privacy-policy',       'Privacy Policy',       null, false, null, null, null, null),
    (cancel,  'cancellation-policy',  'Cancellation Policy',  null, false, null, null, null, null);

  -- ── Home ─────────────────────────────────────
  insert into page_sections (page_id, position, section_template_key, title, body, media_path, settings) values
    (home, 1, 'hero', 'Jason Gainey', null, 'pages/b47ba44a-eba0-4173-80ce-c3e06507b8d4.jpg', '{}'),
    (home, 2, 'centered-text', 'Custom painted helmets, painted to order',
     $t$Every helmet is painted by hand, one at a time, to your design.

Tell us what you have in mind in the order notes when you check out, and your painter will be in touch.$t$, null, '{}');
  insert into page_sections (page_id, position, section_template_key, settings)
    values (home, 3, 'navigation-buttons', '{"align": "center"}') returning id into s;
  perform insert_navigation_items(jsonb_build_array(
    jsonb_build_object('label', 'Buy Now', 'target', 'booking', 'booking_page_key', 'menu', 'style', 'button', 'icon', 'circle')
  ), null, s, null);

  -- ── Jason's painter page ─────────────────────
  insert into page_sections (page_id, position, section_template_key, title, body, settings) values
    (painter, 1, 'photo-left', 'Jason Gainey',
     'Jason Gainey''s introduction is on its way. You can purchase a custom painted helmet from them today.', '{}'),
    (painter, 2, 'book-now', 'Get your custom painted helmet by Jason Gainey', null, '{"booking_page": "menu"}');
  insert into page_sections (page_id, position, section_template_key, settings)
    values (painter, 3, 'navigation-buttons', '{}') returning id into s;
  perform insert_navigation_items(jsonb_build_array(
    jsonb_build_object('label', 'Home', 'target', 'route', 'target_route', '/', 'style', 'link')
  ), null, s, null);

  -- ── The policies: the organization's own documents, and a way home ──
  insert into page_sections (page_id, position, section_template_key, title, settings) values
    (terms,   1, 'banner',   'Terms and Conditions', '{}'),
    (terms,   2, 'document', null, '{"document": "terms-and-conditions"}'),
    (privacy, 1, 'banner',   'Privacy Policy',       '{}'),
    (privacy, 2, 'document', null, '{"document": "privacy-policy"}'),
    (cancel,  1, 'banner',   'Cancellation Policy',  '{}'),
    (cancel,  2, 'document', null, '{"document": "cancellation-policy", "tone": "muted"}');
  for c in select unnest(array[terms, privacy, cancel]) loop
    insert into page_sections (page_id, position, section_template_key, settings)
      values (c, 10, 'navigation-buttons', '{"align": "center"}') returning id into s;
    perform insert_navigation_items(jsonb_build_array(
      jsonb_build_object('label', 'Home', 'target', 'page', 'target_page_id', home, 'style', 'button', 'icon', 'up'),
      jsonb_build_object('label', 'Buy Now', 'target', 'booking', 'booking_page_key', 'menu', 'style', 'button', 'icon', 'circle')
    ), null, s, null);
  end loop;

  update pages set status = 'published' where id in (home, painter, terms, privacy, cancel);

  -- ── Menus ────────────────────────────────────
  perform save_menu('header', jsonb_build_array(
    jsonb_build_object('label', 'Painters', 'target', 'provider_pages', 'provider_type_id', painters),
    jsonb_build_object('label', 'Buy Now', 'target', 'booking', 'booking_page_key', 'menu', 'style', 'button')
  ));
  perform save_menu('footer', jsonb_build_array(
    jsonb_build_object('label', 'Home', 'target', 'page', 'target_page_id', home),
    jsonb_build_object('label', 'Buy Now', 'target', 'booking', 'booking_page_key', 'footer'),
    jsonb_build_object('label', 'Policies', 'target', 'document_pages')
  ));
end;
$site$;
