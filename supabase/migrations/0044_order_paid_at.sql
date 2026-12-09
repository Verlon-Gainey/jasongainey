-- When an order was actually paid.
--
-- Commission can be earned on either of two dates: the day the service was
-- provided, or the day the sale completed. The first is the booking's own
-- start time and has always been available. The second was not recorded
-- anywhere: orders carry created_at and a status, and nothing in between.
--
-- For a card order the gap is seconds, so created_at would have been close
-- enough. For a check order it is not: the order is created and its lessons
-- confirmed the moment it is booked, and the cheque turns up weeks later.
-- Commissioning on created_at would bill for orders that were never paid at
-- all, and put paid ones in the wrong period.
--
-- So paid_at is set wherever an order becomes paid, and cleared wherever that
-- is undone. Everything else about payment is unchanged.

alter table orders
  add column paid_at timestamptz;

comment on column orders.paid_at is
  'When this order became paid. Null while it is pending, failed or cancelled. '
  'Set by confirm_checkout (card), record_check_payment (cheque) and at '
  'creation for zero-value package-credit orders; cleared by '
  'undo_check_payment. Used by sale-completed commission plans.';

create index orders_paid_at_idx on orders (paid_at) where paid_at is not null;

-- ---------------------------------------------------------------------------
-- Backfill
-- ---------------------------------------------------------------------------

-- Cheques know the day they arrived; that is the payment date, not the day
-- someone got round to recording it.
update orders o
set paid_at = (cp.received_on::timestamp at time zone 'America/Los_Angeles')
from check_payments cp
where cp.order_id = o.id and o.status = 'paid' and o.paid_at is null;

-- Card orders: the approved charge that paid for them.
update orders o
set paid_at = pa.created_at
from payment_attempts pa
where pa.order_id = o.id
  and pa.status = 'approved'
  and o.status = 'paid'
  and o.paid_at is null;

-- Anything else already paid — package-credit orders, and older rows with no
-- attempt recorded — falls back to when the order was made. For a
-- package-credit order that is exactly right: it is created paid, at zero.
update orders
set paid_at = created_at
where status = 'paid' and paid_at is null;

-- ---------------------------------------------------------------------------
-- Set it from here on
-- ---------------------------------------------------------------------------

-- Card checkout: unchanged except that becoming paid now records when.
create or replace function confirm_checkout(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_purchase package_purchases%rowtype;
  v_status text;
  v_expires_at timestamptz;
  v_booking_ids uuid[];
begin
  select status into v_status from orders where id = p_order_id for update;
  if not found then
    raise exception 'Checkout not found.' using errcode = 'P0002';
  end if;
  if v_status <> 'pending' then
    raise exception 'This checkout is no longer waiting for payment.' using errcode = '55000';
  end if;

  select * into v_purchase from package_purchases where order_id = p_order_id for update;
  if found then
    if v_purchase.status <> 'pending' then
      raise exception 'This checkout is no longer waiting for payment.' using errcode = '55000';
    end if;
    select now() + make_interval(days => package_validity_days) into v_expires_at
    from organizations where id = v_purchase.organization_id;
    if exists (
      select 1 from bookings b join order_items oi on oi.id = b.order_item_id
      where oi.order_id = p_order_id and b.status = 'pending_payment' and b.starts_at >= v_expires_at
    ) then
      raise exception 'A session is after this package expires.' using errcode = '22023';
    end if;
    update package_purchases set status = 'active', purchased_at = now(), expires_at = v_expires_at
    where id = v_purchase.id;
  end if;

  with confirmed as (
    update bookings b set status = 'confirmed'
    from order_items oi
    where oi.id = b.order_item_id and oi.order_id = p_order_id and b.status = 'pending_payment'
    returning b.id
  )
  select coalesce(array_agg(id), '{}') into v_booking_ids from confirmed;

  update orders set status = 'paid', paid_at = now() where id = p_order_id;

  return jsonb_build_object('purchase_id', v_purchase.id, 'expires_at', v_expires_at, 'booking_ids', to_jsonb(v_booking_ids));
end;
$$;

-- Cheque received: paid on the day it arrived, which is what the books say
-- and what a sale-completed commission should use.
create or replace function record_check_payment(
  p_order_id uuid, p_check_number text, p_amount_cents integer, p_received_on date,
  p_recorded_by uuid, p_recorded_by_name text
)
returns check_payments
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order orders%rowtype;
  v_row check_payments%rowtype;
begin
  select * into v_order from orders where id = p_order_id for update;
  if not found then
    raise exception 'Order not found' using errcode = 'P0002';
  end if;
  if v_order.payment_provider is distinct from 'check' then
    raise exception 'This order wasn''t paid by check.' using errcode = '22023';
  end if;
  if v_order.status <> 'pending' then
    raise exception 'Only an unpaid check order can be marked paid.' using errcode = '22023';
  end if;
  if p_amount_cents is null or p_amount_cents < 0 then
    raise exception 'The check amount can''t be negative.' using errcode = '22023';
  end if;
  if p_received_on is null then
    raise exception 'Enter the day the check was received.' using errcode = '22023';
  end if;

  insert into check_payments (order_id, check_number, amount_cents, received_on, recorded_by, recorded_by_name)
  values (p_order_id, nullif(trim(coalesce(p_check_number, '')), ''), p_amount_cents, p_received_on, p_recorded_by, p_recorded_by_name)
  on conflict (order_id) do update
    set check_number = excluded.check_number,
        amount_cents = excluded.amount_cents,
        received_on = excluded.received_on,
        recorded_by = excluded.recorded_by,
        recorded_by_name = excluded.recorded_by_name,
        recorded_at = now()
  returning * into v_row;

  update orders
  set status = 'paid',
      paid_at = (p_received_on::timestamp at time zone 'America/Los_Angeles')
  where id = p_order_id;
  return v_row;
end;
$$;

-- Undoing a cheque puts the order back to unpaid, so it has no payment date.
-- Returns the deleted row, as it always has.
create or replace function undo_check_payment(p_order_id uuid)
returns check_payments
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order orders%rowtype;
  v_row check_payments%rowtype;
begin
  select * into v_order from orders where id = p_order_id for update;
  if not found then
    raise exception 'Order not found' using errcode = 'P0002';
  end if;
  if v_order.payment_provider is distinct from 'check' or v_order.status <> 'paid' then
    raise exception 'Only a paid check order can be returned to unpaid.' using errcode = '22023';
  end if;

  delete from check_payments where order_id = p_order_id returning * into v_row;
  update orders set status = 'pending', paid_at = null where id = p_order_id;
  return v_row;
end;
$$;

-- A package-credit order is created already paid, at zero.
create or replace function redeem_package_credit(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item package_purchase_items%rowtype;
  v_purchase package_purchases%rowtype;
  v_service_name text;
  v_customer_id uuid;
  v_order orders%rowtype;
  v_booking_id uuid;
begin
  select * into v_item from package_purchase_items where id = (p ->> 'item_id')::uuid for update;
  if found then
    select * into v_purchase from package_purchases where id = v_item.purchase_id;
  end if;
  if not found or v_purchase.profile_id is distinct from (p ->> 'profile_id')::uuid then
    raise exception 'Package not found.' using errcode = 'P0002';
  end if;
  select name into v_service_name from services where id = v_item.service_id;

  if v_purchase.status <> 'active' then
    raise exception 'This package can''t be used (%).', v_purchase.status using errcode = '55000';
  end if;
  if (p -> 'session' ->> 'starts_at')::timestamptz >= v_purchase.expires_at then
    raise exception '%: the session must be before this package expires.', v_service_name using errcode = '22023';
  end if;
  if package_credits_used(v_item.id) >= v_item.quantity then
    raise exception '%: no credits left in this package.', v_service_name using errcode = '55000';
  end if;

  v_customer_id := package_order_customer(p -> 'buyer');
  insert into orders (customer_id, profile_id, status, subtotal_cents, total_cents, payment_provider,
                      terms_accepted_at, paid_at)
  values (v_customer_id, v_purchase.profile_id, 'paid', 0, 0, 'package_credit', now(), now())
  returning * into v_order;

  v_booking_id := package_session_insert(v_order.id, v_item.id, v_item.service_id, p -> 'session', 'confirmed');

  return jsonb_build_object(
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'booking_id', v_booking_id,
    'credits_left', v_item.quantity - package_credits_used(v_item.id)
  );
end;
$$;

grant execute on function confirm_checkout(uuid) to service_role;
grant execute on function record_check_payment(uuid, text, int, date, uuid, text) to service_role;
grant execute on function undo_check_payment(uuid) to service_role;
revoke execute on function redeem_package_credit(jsonb) from public, anon, authenticated;
grant execute on function redeem_package_credit(jsonb) to service_role;
