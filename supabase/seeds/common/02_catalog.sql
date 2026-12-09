-- ─────────────────────────────────────────────
-- WHAT IS SOLD — every environment
-- ─────────────────────────────────────────────
-- Custom Painting: a service category that isn't scheduled (migration
-- service_categories): its services are bought through Buy Now, not booked,
-- so they have no duration or locations. Painters provide them (provider
-- types), with pages at /painters/<slug>. Ids match dirtcraftmtb.

-- A painter's page is about their painting, so painters' pages start from a
-- template of their own.
insert into page_templates (key, name, description, built_in, position) values
  ('painter', 'Painter page', 'One painter: their work, and Buy Now from them.', false, 8)
on conflict (key) do nothing;

insert into page_template_sections (page_template_key, position, section_template_key, title, body, settings, items)
select * from (values
  ('painter', 1, 'photo-left', '<<provider name>>',
   'A word from <<provider name>> about their painting is on its way. You can order a custom paint job from them today.',
   '{}'::jsonb, '[]'::jsonb),
  ('painter', 2, 'book-now', 'Order from <<provider name>>', null, '{"booking_page": "menu"}'::jsonb, '[]'::jsonb),
  ('painter', 3, 'navigation-buttons', null, null, '{}'::jsonb,
   '[{"label": "Home", "target": "route", "target_route": "/"}]'::jsonb)
) v(page_template_key, position, section_template_key, title, body, settings, items)
where not exists (select 1 from page_template_sections where page_template_key = 'painter');

insert into provider_types (id, name, name_plural, slug, page_template_key, sort_order) values
  ('0837e5b6-8a60-437e-b01b-57b9bcaf547e', 'Painter', 'Painters', 'painters', 'painter', 2)
on conflict (id) do nothing;

insert into service_categories (id, name, slug, item_singular, item_plural, scheduled, per_organization_pricing, sort_order, provider_type_id) values
  ('da9222f8-3bbb-4f27-a114-e63f46845163', 'Custom Painting', 'custom-painting', 'Service', 'Services', false, false, 2, '0837e5b6-8a60-437e-b01b-57b9bcaf547e')
on conflict (id) do nothing;

insert into lesson_categories (id, name, slug, restricted, service_category_id, sort_order)
select '3e320974-a6b2-4337-b414-accedbac4891', 'Helmets', 'helmets', false, 'da9222f8-3bbb-4f27-a114-e63f46845163',
       (select coalesce(max(sort_order), 0) + 1 from lesson_categories)
on conflict (id) do nothing;

-- Custom Painted Helmet, $1,500.00.
insert into services (id, name, description, duration_minutes, buffer_after_minutes, price_cents, is_group, max_riders, active, restricted, category_id) values
  ('3a677328-814d-4b2c-9297-0c4b3a3fae12', 'Custom Painted Helmet', null, null, 0, 150000, false, 1, true, false, '3e320974-a6b2-4337-b414-accedbac4891')
on conflict (id) do nothing;

-- On every Buy Now list: the menu, the footer and Home.
insert into booking_page_categories (page_key, category_id)
select key, '3e320974-a6b2-4337-b414-accedbac4891' from booking_pages where key in ('menu', 'footer', 'home')
on conflict do nothing;

-- The organization offers it, at the one price everyone charges (a trigger
-- sets it to the service's default).
insert into organization_services (organization_id, service_id, price_cents, active) values
  ('e1d0e51a-7c3b-4d2a-9f6e-2b8c4a1d5e70', '3a677328-814d-4b2c-9297-0c4b3a3fae12', 0, true)
on conflict (organization_id, service_id) do nothing;
