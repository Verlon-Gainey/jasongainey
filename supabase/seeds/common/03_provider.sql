-- ─────────────────────────────────────────────
-- THE PAINTER — every environment
-- ─────────────────────────────────────────────
-- Jason, the organization's painter and its org admin (same id as his
-- painter record on dirtcraftmtb dev).
insert into providers (id, organization_id, name, email, timezone, slug, active, is_org_admin)
values ('e1d0a50e-3f2c-4b7a-8d19-6c5e4f3a2b10', 'e1d0e51a-7c3b-4d2a-9f6e-2b8c4a1d5e70',
        'Jason Gainey', 'jasonegainey@gmail.com', 'America/Los_Angeles', 'jason-gainey', true, true)
on conflict (id) do nothing;

insert into provider_positions (provider_id, provider_type_id) values
  ('e1d0a50e-3f2c-4b7a-8d19-6c5e4f3a2b10', '0837e5b6-8a60-437e-b01b-57b9bcaf547e')
on conflict do nothing;

insert into provider_services (provider_id, service_id) values
  ('e1d0a50e-3f2c-4b7a-8d19-6c5e4f3a2b10', '3a677328-814d-4b2c-9297-0c4b3a3fae12')
on conflict (provider_id, service_id) do nothing;
