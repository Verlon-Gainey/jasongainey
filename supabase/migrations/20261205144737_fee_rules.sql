-- Fees: amounts an organization adds to its orders on top of the price, such
-- as a 3% credit card fee.
--
-- fee_rules — each organization's rules (Fees page). A rule is a percentage
--   (basis points) of what it applies to, a flat amount once per order, or
--   both, and it applies:
--     · to everything bought, or only to chosen services, categories and
--       service categories (applies_to 'chosen'; packages count only under
--       'all');
--     · always, or only when the order is paid by card (condition 'card');
--       a card rule can skip debit and prepaid cards, and is then charged
--       only when the card processor says the card is a credit card
--       (Stripe reports it; Authorize.net doesn't, so there it never is);
--     · only when what it applies to, after any coupon, is at least
--       min_purchase_cents and at most max_purchase_cents.
--   A rule some order has used can't be deleted (order_fees keeps it), only
--   turned off.
--
-- order_fees — the fees on an order, one visible line per rule, with the
--   rule's name as it was when the order was priced. orders.fee_cents is
--   their sum, and an order's total is now its subtotal, less its discount,
--   plus its fees.
--
-- coupons.waives_fees — a coupon that takes every fee off the order it's
--   used on.
--
-- When fees are worked out (apply_order_fees):
--   · when a checkout's order is made (create_checkout): the rules that
--     always apply. A check order is finished then.
--   · when its card is charged (stripe-create-payment-intent, authnet-charge):
--     again, now with the card rules, since only then is the card's funding
--     known. The customer is charged the new total, and the payment is
--     matched to it at confirm.
-- A fee is on what's left to pay, so an order a coupon made free has none.

-- ---------------------------------------------------------------------------
-- Rules
-- ---------------------------------------------------------------------------

create table fee_rules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 80),
  percent_bps integer check (percent_bps between 1 and 10000),
  flat_cents integer check (flat_cents > 0),
  applies_to text not null default 'all' check (applies_to in ('all', 'chosen')),
  service_ids uuid[] not null default '{}',
  lesson_category_ids uuid[] not null default '{}',
  service_category_ids uuid[] not null default '{}',
  condition text not null default 'always' check (condition in ('always', 'card')),
  skip_debit_and_prepaid boolean not null default false,
  min_purchase_cents integer check (min_purchase_cents >= 0),
  max_purchase_cents integer check (max_purchase_cents > 0),
  active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint fee_rules_has_amount check (percent_bps is not null or flat_cents is not null),
  constraint fee_rules_chosen_names_something check (
    (applies_to = 'all') = (cardinality(service_ids) + cardinality(lesson_category_ids) + cardinality(service_category_ids) = 0)
  ),
  constraint fee_rules_skip_debit_is_for_cards check (not skip_debit_and_prepaid or condition = 'card'),
  constraint fee_rules_purchase_range_in_order check (
    max_purchase_cents is null or min_purchase_cents is null or max_purchase_cents >= min_purchase_cents
  )
);

create index fee_rules_organization_idx on fee_rules (organization_id, sort_order);

alter table fee_rules enable row level security;
grant select, insert, update, delete on fee_rules to service_role;

create table order_fees (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id) on delete cascade,
  fee_rule_id uuid not null references fee_rules(id) on delete restrict,
  name text not null,
  condition text not null check (condition in ('always', 'card')),
  amount_cents integer not null check (amount_cents > 0),
  -- The order its rules come in, for showing the lines.
  position integer not null default 0,
  created_at timestamptz not null default now(),
  constraint order_fees_one_per_rule unique (order_id, fee_rule_id)
);

create index order_fees_rule_idx on order_fees (fee_rule_id);

alter table order_fees enable row level security;
grant select, insert, update, delete on order_fees to service_role;

alter table coupons add column waives_fees boolean not null default false;

-- ---------------------------------------------------------------------------
-- The order's total includes its fees
-- ---------------------------------------------------------------------------

alter table orders add column fee_cents integer not null default 0 check (fee_cents >= 0);

alter table orders drop constraint orders_total_is_subtotal_less_discount;
alter table orders add constraint orders_total_is_subtotal_less_discount_plus_fees
  check (imported_from is not null or total_cents = subtotal_cents - discount_cents + fee_cents);

-- orders.fee_cents is always the sum of its fee lines, so the lines and the
-- total can't disagree. Deferred: apply_order_fees changes both.
create or replace function enforce_order_fee_lines()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_order_id uuid;
  v_fee integer;
  v_lines integer;
begin
  if tg_table_name = 'orders' then
    v_order_id := new.id;
  elsif tg_op = 'DELETE' then
    v_order_id := old.order_id;
  else
    v_order_id := new.order_id;
  end if;

  select fee_cents into v_fee from orders where id = v_order_id;
  if not found then
    return null;
  end if;
  select coalesce(sum(amount_cents), 0) into v_lines from order_fees where order_id = v_order_id;
  if v_lines <> v_fee then
    raise exception 'Order % has fees of % cents but its fee lines add up to % cents.', v_order_id, v_fee, v_lines
      using errcode = '23514';
  end if;
  return null;
end;
$$;

create constraint trigger trg_orders_fee_lines
  after insert or update of fee_cents on orders
  deferrable initially deferred
  for each row execute function enforce_order_fee_lines();

create constraint trigger trg_order_fees_lines
  after insert or update or delete on order_fees
  deferrable initially deferred
  for each row execute function enforce_order_fee_lines();

-- ---------------------------------------------------------------------------
-- Working fees out
-- ---------------------------------------------------------------------------

-- The fees an organization's rules put on these lines, in rule order.
--   p_lines: [{ kind: 'lesson' | 'package', service_id?, package_id?,
--              amount_cents }], each line's amount after any coupon.
--   p_funding: how it's being paid. 'none' is not by card (a check, or not
--     known yet); 'credit', 'debit', 'prepaid' or 'unknown' is a card, with
--     what its processor said about it.
-- Returns [{ fee_rule_id, name, condition, amount_cents }].
create or replace function fee_lines(p_organization_id uuid, p_lines jsonb, p_funding text)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v_rule fee_rules%rowtype;
  v_line jsonb;
  v_base integer;
  v_amount integer;
  v_service_id uuid;
  v_category_id uuid;
  v_service_category_id uuid;
  v_fees jsonb := '[]';
begin
  if p_funding is null or p_funding not in ('none', 'credit', 'debit', 'prepaid', 'unknown') then
    raise exception 'Unknown card funding %', p_funding using errcode = '22023';
  end if;

  for v_rule in
    select * from fee_rules
     where organization_id = p_organization_id and active
     order by sort_order, created_at, id
  loop
    if v_rule.condition = 'card' and p_funding = 'none' then
      continue;
    end if;
    if v_rule.skip_debit_and_prepaid and p_funding <> 'credit' then
      continue;
    end if;

    v_base := 0;
    for v_line in select * from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) loop
      if v_rule.applies_to = 'chosen' then
        if v_line ->> 'kind' <> 'lesson' then
          continue;
        end if;
        v_service_id := (v_line ->> 'service_id')::uuid;
        select s.category_id, c.service_category_id into v_category_id, v_service_category_id
          from services s join lesson_categories c on c.id = s.category_id
         where s.id = v_service_id;
        if not (v_service_id = any (v_rule.service_ids)
                or v_category_id = any (v_rule.lesson_category_ids)
                or v_service_category_id = any (v_rule.service_category_ids)) then
          continue;
        end if;
      end if;
      v_base := v_base + greatest(coalesce((v_line ->> 'amount_cents')::integer, 0), 0);
    end loop;

    if v_base <= 0
       or (v_rule.min_purchase_cents is not null and v_base < v_rule.min_purchase_cents)
       or (v_rule.max_purchase_cents is not null and v_base > v_rule.max_purchase_cents) then
      continue;
    end if;

    v_amount := coalesce(round(v_base::numeric * v_rule.percent_bps / 10000)::integer, 0) + coalesce(v_rule.flat_cents, 0);
    if v_amount > 0 then
      v_fees := v_fees || jsonb_build_object(
        'fee_rule_id', v_rule.id,
        'name', v_rule.name,
        'condition', v_rule.condition,
        'amount_cents', v_amount
      );
    end if;
  end loop;
  return v_fees;
end;
$$;

revoke execute on function fee_lines(uuid, jsonb, text) from public, anon, authenticated;
grant execute on function fee_lines(uuid, jsonb, text) to service_role;

-- Whether the organization's card processor says if a card is credit, debit
-- or prepaid before it's charged: Stripe does, Authorize.net doesn't.
create or replace function card_funding_reported(p_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from organization_payment_methods
     where organization_id = p_organization_id and payment_type = 'stripe' and enabled
  );
$$;

revoke execute on function card_funding_reported(uuid) from public, anon, authenticated;
grant execute on function card_funding_reported(uuid) to service_role;

-- Prices a checkout's order's fees again, for how it's being paid, and puts
-- them on the order: its fee lines, fee_cents and total. Only while it's
-- waiting for payment. Returns { total_cents, fee_cents, card_fee_cents,
-- fees: [{ name, condition, amount_cents }] }; total_cents less
-- card_fee_cents is what the customer was shown before their card was known.
create or replace function apply_order_fees(p_order_id uuid, p_funding text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order orders%rowtype;
  v_waived boolean := false;
  v_lines jsonb;
  v_fees jsonb := '[]';
  v_fee_cents integer;
  v_card_cents integer;
begin
  select * into v_order from orders where id = p_order_id for update;
  if not found then
    raise exception 'Checkout not found' using errcode = 'P0002';
  end if;
  if v_order.status <> 'pending' or v_order.imported_from is not null then
    raise exception 'This checkout is no longer waiting for payment.' using errcode = '55000';
  end if;

  if v_order.coupon_id is not null then
    select waives_fees into v_waived from coupons where id = v_order.coupon_id;
  end if;

  if not coalesce(v_waived, false) then
    select coalesce(jsonb_agg(jsonb_build_object(
             'kind', case when oi.package_purchase_id is not null then 'package' else 'lesson' end,
             'service_id', oi.service_id,
             'package_id', pp.package_id,
             'amount_cents', oi.quantity * oi.unit_price_cents - oi.discount_cents)), '[]')
      into v_lines
      from order_items oi
      left join package_purchases pp on pp.id = oi.package_purchase_id
     where oi.order_id = p_order_id;
    v_fees := fee_lines(order_organization(p_order_id), v_lines, p_funding);
  end if;

  delete from order_fees where order_id = p_order_id;
  insert into order_fees (order_id, fee_rule_id, name, condition, amount_cents, position)
  select p_order_id, (f ->> 'fee_rule_id')::uuid, f ->> 'name', f ->> 'condition', (f ->> 'amount_cents')::integer, n
    from jsonb_array_elements(v_fees) with ordinality as t(f, n);

  select coalesce(sum((f ->> 'amount_cents')::integer), 0),
         coalesce(sum((f ->> 'amount_cents')::integer) filter (where f ->> 'condition' = 'card'), 0)
    into v_fee_cents, v_card_cents
    from jsonb_array_elements(v_fees) f;

  update orders
     set fee_cents = v_fee_cents,
         total_cents = subtotal_cents - discount_cents + v_fee_cents
   where id = p_order_id
  returning * into v_order;

  return jsonb_build_object(
    'total_cents', v_order.total_cents,
    'fee_cents', v_fee_cents,
    'card_fee_cents', v_card_cents,
    'fees', (select coalesce(jsonb_agg(f - 'fee_rule_id'), '[]') from jsonb_array_elements(v_fees) f)
  );
end;
$$;

revoke execute on function apply_order_fees(uuid, text) from public, anon, authenticated;
grant execute on function apply_order_fees(uuid, text) to service_role;

-- Makes a checkout's order (create_lesson_checkout, create_package_checkout
-- or create_service_checkout, by p_kind) and puts the fees that always apply
-- on it, in one transaction. The reply is the create function's, with the
-- total including those fees, fee_cents and fees.
create or replace function create_checkout(p_kind text, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_created jsonb;
  v_fees jsonb;
begin
  v_created := case p_kind
    when 'lesson' then create_lesson_checkout(p)
    when 'package' then create_package_checkout(p)
    when 'service' then create_service_checkout(p)
  end;
  if v_created is null then
    raise exception 'Unknown kind of checkout' using errcode = '22023';
  end if;
  -- Free already: nothing is left to put a fee on.
  if coalesce((v_created ->> 'paid')::boolean, false) then
    return v_created || jsonb_build_object('fee_cents', 0, 'fees', '[]'::jsonb);
  end if;
  v_fees := apply_order_fees((v_created ->> 'order_id')::uuid, 'none');
  return v_created || jsonb_build_object(
    'total_cents', v_fees -> 'total_cents',
    'fee_cents', v_fees -> 'fee_cents',
    'fees', v_fees -> 'fees'
  );
end;
$$;

revoke execute on function create_checkout(text, jsonb) from public, anon, authenticated;
grant execute on function create_checkout(text, jsonb) to service_role;

-- The fees a cart would have, for the checkout page: { fees: [...] } the ones
-- that always apply, and card_fees: [...] the ones paying by card adds, each
-- { name, amount_cents, skips_debit }. A card rule that skips debit and
-- prepaid cards is left out where the processor can't tell them apart, since
-- it's never charged there. p is the checkout quote's { item, sessions,
-- buyer, coupon_code }; a coupon that can't be used is left out (the coupon
-- quote says why).
create or replace function checkout_fee_quote(p jsonb)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v_cart jsonb := checkout_coupon_lines(p);
  v_organization_id uuid := (v_cart ->> 'organization_id')::uuid;
  v_lines jsonb := v_cart -> 'lines';
  v_quote jsonb;
  v_waived boolean := false;
  v_card jsonb;
  v_always jsonb;
  v_reported boolean := card_funding_reported(v_organization_id);
begin
  if nullif(trim(p ->> 'coupon_code'), '') is not null then
    begin
      v_quote := coupon_quote(p ->> 'coupon_code', v_organization_id, p #>> '{buyer,email}', v_lines);
    exception when sqlstate '22023' then
      v_quote := null;
    end;
  end if;
  if v_quote is not null then
    select waives_fees into v_waived from coupons where id = (v_quote ->> 'coupon_id')::uuid;
    select jsonb_agg(l || jsonb_build_object('amount_cents',
             (l ->> 'amount_cents')::integer - coalesce((v_quote -> 'line_discounts' ->> (n - 1)::int)::integer, 0)) order by n)
      into v_lines
      from jsonb_array_elements(v_lines) with ordinality as t(l, n);
  end if;
  if coalesce(v_waived, false) then
    return jsonb_build_object('fees', '[]'::jsonb, 'card_fees', '[]'::jsonb);
  end if;

  v_always := fee_lines(v_organization_id, v_lines, 'none');
  -- A credit card, the most a card can add.
  select coalesce(jsonb_agg(jsonb_build_object(
           'name', f ->> 'name',
           'amount_cents', (f ->> 'amount_cents')::integer,
           'skips_debit', r.skip_debit_and_prepaid)), '[]')
    into v_card
    from jsonb_array_elements(fee_lines(v_organization_id, v_lines, 'credit')) f
    join fee_rules r on r.id = (f ->> 'fee_rule_id')::uuid
   where f ->> 'condition' = 'card'
     and (v_reported or not r.skip_debit_and_prepaid);

  return jsonb_build_object(
    'fees', (select coalesce(jsonb_agg(jsonb_build_object('name', f ->> 'name', 'amount_cents', (f ->> 'amount_cents')::integer)), '[]')
               from jsonb_array_elements(v_always) f),
    'card_fees', v_card
  );
end;
$$;

revoke execute on function checkout_fee_quote(jsonb) from public, anon, authenticated;
grant execute on function checkout_fee_quote(jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- QuickBooks: a fee is a line of its own, posted as an item named for its rule
-- ---------------------------------------------------------------------------

alter table quickbooks_items drop constraint quickbooks_items_source_type_check;
alter table quickbooks_items add constraint quickbooks_items_source_type_check
  check (source_type in ('service', 'package', 'event', 'fee'));

create or replace function quickbooks_sale_lines(p_order_id uuid)
returns table(source_type text, source_id uuid, item_name text, description text, service_date date, quantity integer, amount_cents integer)
language sql
stable
set search_path = public
as $$
  with tz as (select order_timezone(p_order_id) as zone)
  select * from (
    select
      case when oi.package_purchase_id is not null then 'package' else 'service' end as source_type,
      coalesce(pp.package_id, oi.service_id) as source_id,
      coalesce(pp.package_name, s.name) as item_name,
      case
        when oi.description is not null then oi.description
        when oi.package_purchase_id is not null then pp.package_name
        when oi.extends_booking_id is not null then
          s.name || ', extra rider, ' || to_char(xb.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY FMHH12:MI AM')
        else s.name || coalesce(', ' || to_char(b.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY FMHH12:MI AM'), '')
      end
        || case when oi.discount_cents > 0 then ' (coupon ' || o.coupon_code || ')' else '' end as description,
      coalesce((b.starts_at at time zone tz.zone)::date, (xb.starts_at at time zone tz.zone)::date) as service_date,
      oi.quantity as quantity,
      oi.quantity * oi.unit_price_cents - oi.discount_cents as amount_cents
    from order_items oi
    join orders o on o.id = oi.order_id
    cross join tz
    left join package_purchases pp on pp.id = oi.package_purchase_id
    left join services s on s.id = oi.service_id
    left join lateral (
      select starts_at from bookings where order_item_id = oi.id order by starts_at limit 1
    ) b on true
    left join bookings xb on xb.id = oi.extends_booking_id
    where oi.order_id = p_order_id
      and oi.quantity * oi.unit_price_cents - oi.discount_cents <> 0

    union all

    select
      'event',
      e.id,
      e.name,
      e.name || ', ' || to_char(e.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY')
        || case when count(*) > 1 then ' (' || count(*) || ' riders)' else '' end
        || case when o.discount_cents > 0 then ' (coupon ' || o.coupon_code || ')' else '' end,
      (e.starts_at at time zone tz.zone)::date,
      count(*)::integer,
      o.total_cents - o.fee_cents
    from event_registrations er
    join events e on e.id = er.event_id
    join orders o on o.id = er.order_id
    cross join tz
    where er.order_id = p_order_id
      and o.total_cents - o.fee_cents <> 0
      and not exists (select 1 from order_items where order_id = p_order_id)
    group by e.id, e.name, e.starts_at, tz.zone, o.total_cents, o.fee_cents, o.discount_cents, o.coupon_code

    union all

    select 'fee', f.fee_rule_id, r.name, f.name, null::date, 1, f.amount_cents
    from order_fees f
    join fee_rules r on r.id = f.fee_rule_id
    where f.order_id = p_order_id
  ) lines
  -- Fees after the lines they're on.
  order by source_type = 'fee', service_date nulls first, item_name;
$$;
