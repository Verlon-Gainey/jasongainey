-- Removes the payment columns from organizations (migrations 0005, 0008),
-- replaced by organization_payment_methods and its per-provider details
-- tables (migration 0019). Applied separately, after the site stopped
-- reading these columns, so checkout never broke mid-deploy.

-- organizations_public exposed payment_provider and stripe_publishable_key;
-- a view can't lose columns through create or replace, so it's rebuilt
-- with only the scheduling settings still read from it.
drop view organizations_public;
create view organizations_public as
select
  id,
  name,
  booking_max_advance_days,
  booking_min_notice_hours,
  booking_slot_interval_minutes,
  cancellation_cutoff_hours
from organizations;

grant select on organizations_public to anon, authenticated;

-- Replaced by save_organization_payment_methods (Payment Methods admin page).
drop function set_organization_authnet_transaction_key(uuid, text);
drop function set_organization_stripe_secret_key(uuid, text);

alter table organizations
  drop column payment_provider,
  drop column authnet_api_login_id,
  drop column authnet_transaction_key_vault_id,
  drop column authnet_environment,
  drop column stripe_publishable_key,
  drop column stripe_secret_key_vault_id;
