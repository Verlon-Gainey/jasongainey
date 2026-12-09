-- ─────────────────────────────────────────────
-- THE ORGANIZATION — every environment
-- ─────────────────────────────────────────────
-- Jason Gainey: custom painted helmets. Copied from the "Jason Gainey"
-- organization on the dirtcraftmtb dev project (same id), where it began as
-- Epic1Designs. It is the only organization here, so it becomes the site
-- organization as it is created (migration forms_belong_to_an_organization).
--
-- Its details are in the insert, not only the update below: creating the
-- organization writes its policies from the page templates, filled in with
-- its name, legal name, email and address as they stand at that moment.
insert into organizations (id, name, timezone, contact_email, billing_name, billing_address_lines)
values ('e1d0e51a-7c3b-4d2a-9f6e-2b8c4a1d5e70', 'Jason Gainey', 'America/Los_Angeles',
        'jasonegainey@gmail.com', 'Jason Gainey', array['2539 Aztec Dr NW # B', 'Olympia, WA 98502'])
on conflict (id) do nothing;

update organizations
   set contact_email = coalesce(contact_email, 'jasonegainey@gmail.com'),
       email_signoff = coalesce(email_signoff, E'Best regards,\nJason')
 where id = 'e1d0e51a-7c3b-4d2a-9f6e-2b8c4a1d5e70';

-- The site itself. Only empty / default fields are filled, so re-running
-- never undoes what an admin set on the Site Settings page.
-- Email is sent from jason@gainey.me: gainey.me must be verified as a sending
-- domain with the email provider (Resend) before it will deliver.
update site_settings
   set site_name = case when site_name = 'New site' then 'Jason Gainey' else site_name end,
       default_timezone = case when default_timezone = 'UTC' then 'America/Los_Angeles' else default_timezone end,
       email_from_name = coalesce(email_from_name, 'Jason Gainey'),
       email_from_address = coalesce(email_from_address, 'jason@gainey.me');

-- Payment methods: check on (as on dev), Stripe off until its keys are
-- entered on the Payment Methods page.
insert into organization_payment_methods (organization_id, payment_type, kind, enabled)
select chosen.organization_id, chosen.payment_type, t.kind, chosen.enabled
from (values
  ('e1d0e51a-7c3b-4d2a-9f6e-2b8c4a1d5e70'::uuid, 'check', true),
  ('e1d0e51a-7c3b-4d2a-9f6e-2b8c4a1d5e70'::uuid, 'stripe', false)
) as chosen(organization_id, payment_type, enabled)
join payment_types t on t.key = chosen.payment_type
on conflict (organization_id, payment_type) do nothing;

-- A 3% card fee, skipped for debit and prepaid cards (as on dev).
insert into fee_rules (id, organization_id, name, percent_bps, applies_to, condition, skip_debit_and_prepaid, active, sort_order)
values ('0a084ae5-dedd-4e0d-81f4-544ee6364f2d', 'e1d0e51a-7c3b-4d2a-9f6e-2b8c4a1d5e70',
        'Credit Card fee', 300, 'all', 'card', true, true, 0)
on conflict (id) do nothing;
