-- Remove the "WSCL Advanced MTB Lesson - Up to 20 riders" service.
--
-- It came across in the original Amelia import but is not valid data — it
-- was never a real bookable offering. It has also been dropped from the
-- seed files (supabase/seeds/common), so a fresh database never creates it
-- again; this migration clears it from databases already seeded.
--
-- Its three dependent rows (coach_services, organization_services,
-- service_locations) all carry `on delete cascade` and go with it. The
-- tables that would genuinely matter — bookings, order_items,
-- package_services, package_purchase_items — reference services with the
-- default RESTRICT, so the guard below turns what would be an opaque
-- foreign-key violation into a clear refusal. Verified empty in both dev
-- and production before writing this, but the guard keeps the migration
-- honest wherever else it runs.
do $$
declare
  wscl_id constant uuid := '1a3163d1-4325-45f6-869e-f19d3cfec376';
  in_use  bigint;
begin
  if not exists (select 1 from services where id = wscl_id) then
    return; -- already gone, or a database seeded after the row was dropped
  end if;

  select
      (select count(*) from bookings               where service_id = wscl_id)
    + (select count(*) from order_items            where service_id = wscl_id)
    + (select count(*) from package_services       where service_id = wscl_id)
    + (select count(*) from package_purchase_items where service_id = wscl_id)
  into in_use;

  if in_use > 0 then
    raise exception
      'Refusing to delete the WSCL service: % booking/order/package row(s) still reference it. Reassign or remove them first.',
      in_use;
  end if;

  -- payment_attempts.service_id is ON DELETE SET NULL, so any attempt rows
  -- survive with the service forgotten rather than blocking the delete.
  delete from services where id = wscl_id;
end $$;
