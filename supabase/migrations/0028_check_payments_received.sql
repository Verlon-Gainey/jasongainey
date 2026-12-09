-- Recording that a check arrived for a check order (migration 0013 books
-- them unpaid). Coaches record it for their own organization's orders and
-- admins for any, from the Orders screen (manage-orders).
--
--   check_payments — the received check for an order: optional check
--     number, the amount (the order total unless entered otherwise), the
--     day it was received, and who recorded it.
--
-- Recording a check marks the order paid; undoing it (a bounced check, or a
-- mistake) removes the record and returns the order to unpaid. Both happen
-- in one transaction through the functions below, and every change is in
-- the audit log (written by manage-orders).

create table check_payments (
  order_id uuid primary key references orders(id) on delete cascade,
  check_number text check (check_number is null or trim(check_number) <> ''),
  amount_cents int not null check (amount_cents >= 0),
  received_on date not null,
  recorded_by uuid references auth.users(id) on delete set null,
  recorded_by_name text,
  recorded_at timestamptz not null default now()
);

alter table check_payments enable row level security;

-- Records the check and marks the order paid. Only an unpaid check order.
create or replace function record_check_payment(
  p_order_id uuid,
  p_check_number text,
  p_amount_cents int,
  p_received_on date,
  p_recorded_by uuid,
  p_recorded_by_name text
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

  update orders set status = 'paid' where id = p_order_id;
  return v_row;
end;
$$;

revoke execute on function record_check_payment(uuid, text, int, date, uuid, text) from public, anon, authenticated;
grant execute on function record_check_payment(uuid, text, int, date, uuid, text) to service_role;

-- Removes the recorded check and returns the order to unpaid. Returns the
-- removed record (for the audit log).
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
  update orders set status = 'pending' where id = p_order_id;
  return v_row;
end;
$$;

revoke execute on function undo_check_payment(uuid) from public, anon, authenticated;
grant execute on function undo_check_payment(uuid) to service_role;
