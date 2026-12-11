-- ─────────────────────────────────────────────
-- AN INVITATION-ONLY SERVICE FOLLOWS THE SIGNED-IN ACCOUNT
-- Buy Now and the cart offer an invitation-only service to the signed-in
-- account granted it (granted_lesson_ids), but create_service_checkout
-- (migration 20261211143258) checked only the buyer typed in at checkout,
-- which for a service is the billing name and email. A granted customer
-- paying with any other name on the card was refused. Checkout now accepts
-- the signed-in account's grant too (checkout sends it as account_id).
-- ─────────────────────────────────────────────

-- Whether the account (its name and email, as current_person_name reads
-- them) was granted the service on Restricted Access.
create or replace function account_has_lesson_access(p_user_id uuid, p_service_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select p_user_id is not null and exists (
    select 1
    from auth.users u
    left join profiles pr on pr.id = u.id
    where u.id = p_user_id
      and person_has_lesson_access(
        coalesce(nullif(trim(u.raw_user_meta_data ->> 'full_name'), ''), nullif(trim(pr.name), '')),
        u.email,
        p_service_id)
  );
$$;

revoke execute on function account_has_lesson_access(uuid, uuid) from public, anon, authenticated;
grant execute on function account_has_lesson_access(uuid, uuid) to service_role;

create or replace function create_service_checkout(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_service services%rowtype;
  v_payment text := p ->> 'payment_provider';
  v_profile_id uuid := nullif(p ->> 'profile_id', '')::uuid;
  v_provider_id uuid := nullif(p ->> 'provider_id', '')::uuid;
  v_quantity int;
  v_organization_id uuid;
  v_price int;
  v_total int;
  v_customer_id uuid;
  v_order orders%rowtype;
  v_billing jsonb := coalesce(p -> 'billing', '{}'::jsonb);
  v_quote jsonb;
  v_discount int := 0;
  v_free boolean := false;
begin
  if v_payment is null or v_payment not in ('authnet', 'stripe', 'check') then
    raise exception 'Choose a payment method.' using errcode = '22023';
  end if;
  begin
    v_quantity := coalesce(nullif(p ->> 'quantity', '')::int, 1);
  exception when others then
    raise exception 'Choose how many you want.' using errcode = '22023';
  end;
  if v_quantity < 1 then
    raise exception 'Choose how many you want.' using errcode = '22023';
  end if;
  if v_quantity > max_sessions_per_order() then
    raise exception 'You can order at most % at a time.', max_sessions_per_order() using errcode = '22023';
  end if;

  select s.* into v_service
    from services s
    join lesson_categories c on c.id = s.category_id
    join service_categories sc on sc.id = c.service_category_id
   where s.id = (p ->> 'service_id')::uuid and s.active and not sc.scheduled;
  if not found then
    raise exception 'This service isn''t available to order.' using errcode = 'P0002';
  end if;
  -- An invitation-only service needs a buyer who was granted it: the
  -- signed-in account (as Buy Now and the cart judge it), or the name and
  -- email typed in as the buyer.
  if v_service.restricted
     and not account_has_lesson_access(nullif(p ->> 'account_id', '')::uuid, v_service.id)
     and not person_has_lesson_access(p -> 'buyer' ->> 'name', p -> 'buyer' ->> 'email', v_service.id) then
    raise exception 'This service isn''t available to order.' using errcode = '42501';
  end if;

  select p2.organization_id into v_organization_id
    from providers p2 join organizations o on o.id = p2.organization_id
   where p2.id = v_provider_id and p2.active and o.active;
  v_price := lesson_price_cents(v_service.id, v_provider_id);
  if v_organization_id is null or v_price is null then
    raise exception '%: this service isn''t available from this provider.', v_service.name using errcode = '22023';
  end if;
  v_total := v_price * v_quantity;

  if nullif(trim(p ->> 'coupon_code'), '') is not null then
    v_quote := coupon_quote(p ->> 'coupon_code', v_organization_id, p -> 'buyer' ->> 'email',
                            checkout_coupon_lines(jsonb_build_object(
                              'kind', 'service', 'service_id', v_service.id,
                              'provider_id', v_provider_id, 'quantity', v_quantity)) -> 'lines');
    v_discount := (v_quote ->> 'discount_cents')::int;
    v_free := v_total - v_discount = 0;
  end if;

  v_customer_id := package_order_customer(p -> 'buyer');

  insert into orders (
    customer_id, profile_id, status, subtotal_cents, discount_cents, total_cents, payment_provider, notes, terms_accepted_at,
    paid_at, coupon_id, coupon_code, discount_reduces_commission,
    billing_first_name, billing_last_name, billing_company, billing_address_line1, billing_address_line2,
    billing_city, billing_state, billing_postal_code, billing_country, billing_phone, billing_email
  )
  values (
    v_customer_id, v_profile_id, case when v_free then 'paid' else 'pending' end,
    v_total, v_discount, v_total - v_discount, case when v_free then 'coupon' else v_payment end,
    nullif(trim(p ->> 'notes'), ''), now(),
    case when v_free then now() end,
    (v_quote ->> 'coupon_id')::uuid, v_quote ->> 'code', coalesce((v_quote ->> 'reduces_commission')::boolean, true),
    nullif(trim(v_billing ->> 'first_name'), ''), nullif(trim(v_billing ->> 'last_name'), ''),
    nullif(trim(v_billing ->> 'company'), ''), nullif(trim(v_billing ->> 'address_line1'), ''),
    nullif(trim(v_billing ->> 'address_line2'), ''), nullif(trim(v_billing ->> 'city'), ''),
    nullif(trim(v_billing ->> 'state'), ''), nullif(trim(v_billing ->> 'postal_code'), ''),
    nullif(trim(v_billing ->> 'country'), ''), nullif(trim(v_billing ->> 'phone'), ''),
    nullif(trim(v_billing ->> 'email'), '')
  )
  returning * into v_order;

  -- The line's discount is the sum of its units' (coupon_quote prices each).
  insert into order_items (order_id, service_id, provider_id, quantity, unit_price_cents, discount_cents)
  values (
    v_order.id, v_service.id, v_provider_id, v_quantity, v_price,
    coalesce((select sum(d::int) from jsonb_array_elements_text(v_quote -> 'line_discounts') d), 0)
  );

  return jsonb_build_object(
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'organization_id', v_organization_id,
    'subtotal_cents', v_total,
    'discount_cents', v_discount,
    'total_cents', v_total - v_discount,
    'paid', v_free,
    'booking_ids', '[]'::jsonb
  );
end;
$$;

revoke execute on function create_service_checkout(jsonb) from public, anon, authenticated;
grant execute on function create_service_checkout(jsonb) to service_role;
