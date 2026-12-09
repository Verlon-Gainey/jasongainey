-- New orders are numbered from 6000, so their numbers (shown in order
-- confirmation emails and used by manage-riders) never overlap the old
-- WooCommerce order numbers customers may still have (which reached the
-- 4000s).
--
-- Only ever moves the counter forward: if orders already exist at or above
-- 6000, numbering continues after the highest one. Existing orders keep
-- their numbers.
select setval(
  pg_get_serial_sequence('orders', 'order_number'),
  greatest(5999, (select coalesce(max(order_number), 0) from orders)),
  true
);
