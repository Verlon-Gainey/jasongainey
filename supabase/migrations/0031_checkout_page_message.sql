-- Checkout Page Message: each organization's own message, shown in a gold
-- frame on the checkout page for its lessons. It replaces the one fixed
-- scheduling notice every checkout showed. Coaches set it for their own
-- organization and admins for any (update-organization-settings); blank is
-- stored as null and checkout then shows no message or frame at all.

alter table organizations add column checkout_message text
  check (checkout_message is null or (trim(checkout_message) <> '' and char_length(checkout_message) <= 500));

-- Checkout keeps showing today's notice until someone changes it.
update organizations
set checkout_message = 'Scheduling is currently three to six weeks out dependent on rider flexibility with location and time';

-- Public, like the scheduling settings: checkout reads it in the browser.
create or replace view organizations_public as
select
  id,
  name,
  booking_max_advance_days,
  booking_min_notice_hours,
  booking_slot_interval_minutes,
  cancellation_cutoff_hours,
  checkout_message
from organizations;

grant select on organizations_public to anon, authenticated;
