-- A note on the column, because the failure it causes is baffling.
--
-- order_items.extends_booking_id (migration 20260920130116) is the SECOND
-- foreign key between order_items and bookings. PostgREST resolves an
-- embedded relation by finding exactly one relationship between two tables,
-- so from the moment that column existed, every query shaped like
--
--     .from('orders').select('order_items(bookings(...))')
--     .from('bookings').select('order_items(...)')
--
-- began returning HTTP 300 with PGRST201, "Could not embed because more than
-- one relationship was found". That is not a 4xx and not a 5xx, and in the
-- browser it surfaces as "Edge Function returned a non-2xx status code",
-- which says nothing about foreign keys. It took out the Orders screen, the
-- dashboard, the calendar, session cancellation, calendar sync and the
-- required-forms email at once — none of which had changed.
--
-- The fix is to name the relationship at every embed:
--
--     order_items(bookings!bookings_order_item_id_fkey(...))
--     bookings → order_items!bookings_order_item_id_fkey(...)
--
-- and where a join hint is used, both:
--
--     order_items!bookings_order_item_id_fkey!inner(...)
--
-- Adding another foreign key between two already-related tables will do this
-- again, silently, to code that was written long before. Before adding one,
-- grep the other table's name inside select strings.
comment on column order_items.extends_booking_id is
  'Set on an order item that buys extra rider slots on an existing booking '
  'rather than a lesson of its own. quantity is the number of slots; the item '
  'creates no booking, because no second lesson happens. '
  'NOTE: this is the second foreign key between order_items and bookings, so '
  'every PostgREST embed between those two tables must name its relationship '
  '(bookings!bookings_order_item_id_fkey or '
  'order_items!bookings_order_item_id_fkey) or it fails with PGRST201.';
