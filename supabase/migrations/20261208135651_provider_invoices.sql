-- Invoices: a provider schedules sessions for a customer and sends them a
-- bill, instead of the customer booking and paying at checkout.
--
-- An invoice is an ordinary order that a provider made (manage-invoices):
-- its sessions are confirmed as soon as it's made, like a check order's,
-- and it stays pending until the customer pays it from the link in the
-- invoice email (/invoice/<token>) or the provider records a check. Until
-- then it has no payment_provider: the customer picks one by paying.
--
-- Sessions are often already on the provider's calendar as events they made
-- by hand. A session made from one of those (or linked to one later) adopts
-- the event: google_calendar_event_id points at it, and sync-calendar-event
-- rewrites it with everything a booked session's event carries.

alter table orders
  add column invoice_token uuid unique,
  add column invoice_sent_at timestamptz,
  -- Who made it. No foreign key: a second orders → profiles key would break
  -- PostgREST's embeds of profiles from orders.
  add column invoice_created_by uuid,
  add constraint orders_invoice_not_imported check (invoice_token is null or imported_from is null),
  add constraint orders_invoice_fields_need_token check (
    invoice_token is not null or (invoice_sent_at is null and invoice_created_by is null)
  );

comment on column orders.invoice_token is
  'Set on an order a provider made and invoiced: the secret in the pay link emailed to the customer.';

-- One booked session per calendar event, so linking an event that already
-- belongs to another session is refused instead of two sessions fighting
-- over what it says.
create unique index bookings_one_session_per_calendar_event
  on bookings (google_calendar_event_id)
  where google_calendar_event_id is not null and status in ('pending_payment', 'confirmed');

-- A checkout nobody finished is released by the sweep, and by the checkout
-- page when a card is declined. An invoice isn't a checkout: its sessions
-- were scheduled by the provider and stay booked while it's unpaid, however
-- many cards are declined on its pay page.
create or replace function public.fail_checkout(p_order_id uuid)
 returns boolean
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_status text;
  v_invoice uuid;
begin
  select status, invoice_token into v_status, v_invoice from orders where id = p_order_id for update;
  if not found or v_status <> 'pending' or v_invoice is not null then
    return false;
  end if;

  -- A card checkout's sessions are held; a check order's are confirmed as
  -- soon as it's made, so releasing one has to cancel those too.
  update bookings b set status = 'cancelled'
  from order_items oi
  where oi.id = b.order_item_id and oi.order_id = p_order_id
    and b.status in ('pending_payment', 'confirmed');
  update package_purchases set status = 'failed' where order_id = p_order_id and status = 'pending';
  update orders set status = 'failed' where id = p_order_id;
  return true;
end;
$function$;

-- p: { organization_id?, created_by, customer: { name, email, phone? }, notes?,
--      sessions: [{ service_id, provider_id, location_id, bike_type_id,
--                   starts_at, ends_at, riders: [...], calendar_event_id? }] }
--
-- The provider chose these times, so the customer booking rules (working
-- hours, buffers, the calendar's busy time, which a hand-made event is) are
-- not asked again; what the database itself guarantees still holds: no two
-- sessions of a provider overlap, one location and bike type a day, and no
-- rider is in two places at once. Each session is priced as it would be at
-- checkout, and the organization's fees go on as for any order. organization_id,
-- when given, is the only organization the sessions may belong to.
create or replace function public.create_invoice_order(p jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_sessions jsonb := coalesce(p -> 'sessions', '[]'::jsonb);
  v_count int := jsonb_array_length(coalesce(p -> 'sessions', '[]'::jsonb));
  v_session jsonb;
  v_service services%rowtype;
  v_organization_id uuid;
  v_session_organization_id uuid;
  v_price int;
  v_total int := 0;
  v_customer_id uuid;
  v_order orders%rowtype;
  v_booking_id uuid;
  v_booking_ids uuid[] := '{}';
  v_event_id text;
  v_fees jsonb;
  v_index int := 0;
begin
  if v_count = 0 then
    raise exception 'Add at least one session.' using errcode = '22023';
  end if;
  if v_count > 50 then
    raise exception 'An invoice can have at most 50 sessions.' using errcode = '22023';
  end if;

  for v_session in select * from jsonb_array_elements(v_sessions) loop
    v_index := v_index + 1;
    select * into v_service from services where id = nullif(v_session ->> 'service_id', '')::uuid and active;
    if not found then
      raise exception 'Session %: choose a service that''s offered.', v_index using errcode = '22023';
    end if;
    select organization_id into v_session_organization_id
    from providers where id = nullif(v_session ->> 'provider_id', '')::uuid;
    if v_session_organization_id is null then
      raise exception 'Session %: choose a provider.', v_index using errcode = '22023';
    end if;
    if v_organization_id is null then
      v_organization_id := v_session_organization_id;
    elsif v_session_organization_id is distinct from v_organization_id then
      raise exception 'Every session has to be with providers from the same organization.' using errcode = '22023';
    end if;
    v_price := lesson_price_cents(v_service.id, (v_session ->> 'provider_id')::uuid);
    if v_price is null then
      raise exception 'Session %: % isn''t offered by this provider.', v_index, v_service.name using errcode = '22023';
    end if;
    v_total := v_total + v_price;
  end loop;

  if nullif(p ->> 'organization_id', '') is not null and (p ->> 'organization_id')::uuid <> v_organization_id then
    raise exception 'Provider not found.' using errcode = 'P0002';
  end if;

  v_customer_id := package_order_customer(p -> 'customer');

  insert into orders (
    customer_id, status, subtotal_cents, discount_cents, total_cents, payment_provider, notes,
    invoice_token, invoice_created_by
  )
  values (
    v_customer_id, 'pending', v_total, 0, v_total, null, nullif(trim(p ->> 'notes'), ''),
    gen_random_uuid(), nullif(p ->> 'created_by', '')::uuid
  )
  returning * into v_order;

  for v_session in select * from jsonb_array_elements(v_sessions) loop
    v_booking_id := lesson_session_insert(
      v_order.id,
      (v_session ->> 'service_id')::uuid,
      lesson_price_cents((v_session ->> 'service_id')::uuid, (v_session ->> 'provider_id')::uuid),
      v_session,
      'confirmed'
    );
    v_event_id := nullif(trim(v_session ->> 'calendar_event_id'), '');
    if v_event_id is not null then
      update bookings set google_calendar_event_id = v_event_id where id = v_booking_id;
    end if;
    v_booking_ids := v_booking_ids || v_booking_id;
  end loop;

  v_fees := apply_order_fees(v_order.id, 'none');

  return jsonb_build_object(
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'organization_id', v_organization_id,
    'subtotal_cents', v_total,
    'total_cents', v_fees -> 'total_cents',
    'fee_cents', v_fees -> 'fee_cents',
    'booking_ids', to_jsonb(v_booking_ids)
  );
end;
$function$;

-- The card fees paying this order by card would add, for its pay page: the
-- most a card adds (a credit card's), each saying whether debit cards skip
-- it. As checkout_fee_quote, but for an order that already exists.
create or replace function public.order_card_fee_quote(p_order_id uuid)
 returns jsonb
 language plpgsql
 stable
 set search_path to 'public'
as $function$
declare
  v_order orders%rowtype;
  v_organization_id uuid := order_organization(p_order_id);
  v_waived boolean := false;
  v_lines jsonb;
  v_reported boolean := card_funding_reported(order_organization(p_order_id));
begin
  select * into v_order from orders where id = p_order_id;
  if not found then
    raise exception 'Order not found' using errcode = 'P0002';
  end if;
  if v_order.coupon_id is not null then
    select waives_fees into v_waived from coupons where id = v_order.coupon_id;
  end if;
  if coalesce(v_waived, false) then
    return '[]'::jsonb;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'kind', case when oi.package_purchase_id is not null then 'package' else 'lesson' end,
           'service_id', oi.service_id,
           'package_id', pp.package_id,
           'amount_cents', oi.quantity * oi.unit_price_cents - oi.discount_cents)), '[]')
    into v_lines
    from order_items oi
    left join package_purchases pp on pp.id = oi.package_purchase_id
   where oi.order_id = p_order_id;

  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'name', f ->> 'name',
             'amount_cents', (f ->> 'amount_cents')::integer,
             'skips_debit', r.skip_debit_and_prepaid)), '[]')
      from jsonb_array_elements(fee_lines(v_organization_id, v_lines, 'credit')) f
      join fee_rules r on r.id = (f ->> 'fee_rule_id')::uuid
     where f ->> 'condition' = 'card'
       and (v_reported or not r.skip_debit_and_prepaid)
  );
end;
$function$;

-- A check can settle an invoice too: the customer never chose a payment
-- method, so recording their check is what makes it a check order.
create or replace function public.record_check_payment(p_order_id uuid, p_check_number text, p_amount_cents integer, p_received_on date, p_recorded_by uuid, p_recorded_by_name text)
 returns check_payments
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_order orders%rowtype;
  v_row check_payments%rowtype;
begin
  select * into v_order from orders where id = p_order_id for update;
  if not found then
    raise exception 'Order not found' using errcode = 'P0002';
  end if;
  if v_order.payment_provider is distinct from 'check'
     and not (v_order.invoice_token is not null and v_order.payment_provider is null) then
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
      payment_provider = 'check',
      paid_at = (p_received_on::timestamp at time zone order_timezone(p_order_id))
  where id = p_order_id;
  return v_row;
end;
$function$;

revoke all on function public.create_invoice_order(jsonb) from public, anon, authenticated;
revoke all on function public.order_card_fee_quote(uuid) from public, anon, authenticated;
grant execute on function public.create_invoice_order(jsonb) to service_role;
grant execute on function public.order_card_fee_quote(uuid) to service_role;
