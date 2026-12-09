-- QuickBooks Online: each organization can connect its QuickBooks company, and
-- its sales are posted there the way Intuit's WooCommerce app posted the old
-- shop's: a Sales Receipt per paid order, a Refund Receipt per package refund,
-- and the receipt voided if a check payment is undone.
--
-- Nothing is pushed from the checkout paths. Several of them create an order
-- as paid in one request and add its lines in the next, so at the moment an
-- order becomes paid its organization can't always be known. Instead
-- sync-quickbooks reconciles: each run, quickbooks_discover queues the paid
-- orders, refunds and undone payments it hasn't seen, and the worker posts
-- what's queued. Any way an order comes to be paid, now or later, is caught.
--
-- Tokens live in Vault, read only through the security definer functions
-- below, the way payment-provider secrets are (migration 0026).

-- ─────────────────────────────────────────────
-- Which organization an order belongs to
-- ─────────────────────────────────────────────

-- Through its package, its lessons' coach (including an extra-rider seat's
-- booking), or its event. App-made orders belong to one organization
-- (create_lesson_checkout refuses to mix them); null until the order's lines
-- exist.
create or replace function order_organization(p_order_id uuid)
returns uuid
language sql
stable
set search_path = public
as $$
  select coalesce(
    (select pp.organization_id
       from order_items oi
       join package_purchases pp on pp.id = oi.package_purchase_id
      where oi.order_id = p_order_id
      limit 1),
    (select pp.organization_id from package_purchases pp where pp.order_id = p_order_id limit 1),
    (select c.organization_id
       from order_items oi
       join bookings b on b.order_item_id = oi.id
       join coaches c on c.id = b.coach_id
      where oi.order_id = p_order_id
      order by b.starts_at, b.id
      limit 1),
    (select c.organization_id
       from order_items oi
       join bookings b on b.id = oi.extends_booking_id
       join coaches c on c.id = b.coach_id
      where oi.order_id = p_order_id
      limit 1),
    (select e.organization_id
       from event_registrations er
       join events e on e.id = er.event_id
      where er.order_id = p_order_id
      limit 1)
  );
$$;

-- ─────────────────────────────────────────────
-- Connections
-- ─────────────────────────────────────────────

create table quickbooks_connections (
  organization_id uuid primary key references organizations(id) on delete cascade,
  -- Which Intuit environment the company is in: development keys only reach
  -- sandbox companies, production keys only real ones.
  environment text not null check (environment in ('sandbox', 'production')),
  realm_id text not null, -- the QuickBooks company id
  company_name text,
  access_token_vault_id uuid,
  access_token_expires_at timestamptz,
  refresh_token_vault_id uuid,
  refresh_token_expires_at timestamptz,
  -- Intuit replaces the refresh token on each refresh, and the old one stops
  -- working, so only one caller may refresh at a time.
  refresh_claimed_until timestamptz,
  status text not null default 'connected' check (status in ('connected', 'needs_reconnect')),
  status_message text,
  -- Sales paid (in the organization's timezone) before this day are never
  -- sent: they reached QuickBooks some other way, e.g. from WooCommerce.
  start_date date not null,
  card_deposit_account_id text,
  card_deposit_account_name text,
  check_deposit_account_id text,
  check_deposit_account_name text,
  -- The income account items created for new services, packages and events
  -- post to.
  income_account_id text,
  income_account_name text,
  connected_at timestamptz not null default now(),
  connected_by uuid references auth.users(id) on delete set null,
  connected_by_name text,
  last_sync_at timestamptz,
  updated_at timestamptz not null default now()
);

alter table quickbooks_connections enable row level security;
grant select, insert, update, delete on quickbooks_connections to service_role;

-- The QuickBooks item each service, package or event posts as, once found or
-- created, so it's looked up once.
create table quickbooks_items (
  organization_id uuid not null references organizations(id) on delete cascade,
  realm_id text not null,
  source_type text not null check (source_type in ('service', 'package', 'event')),
  source_id uuid not null,
  qbo_item_id text not null,
  qbo_item_name text not null,
  created_at timestamptz not null default now(),
  primary key (organization_id, realm_id, source_type, source_id)
);

alter table quickbooks_items enable row level security;
grant select, insert, update, delete on quickbooks_items to service_role;

-- The QuickBooks customer a buyer posts as. Households share an email, so a
-- buyer is their email and name together, as in the people directory.
create table quickbooks_customers (
  organization_id uuid not null references organizations(id) on delete cascade,
  realm_id text not null,
  email_key text not null,
  name_key text not null,
  qbo_customer_id text not null,
  qbo_display_name text,
  created_at timestamptz not null default now(),
  primary key (organization_id, realm_id, email_key, name_key)
);

alter table quickbooks_customers enable row level security;
grant select, insert, update, delete on quickbooks_customers to service_role;

-- ─────────────────────────────────────────────
-- The queue
-- ─────────────────────────────────────────────

create table quickbooks_sync (
  id bigint generated always as identity primary key,
  organization_id uuid not null references organizations(id) on delete cascade,
  realm_id text not null,
  kind text not null check (kind in ('sale', 'refund')),
  order_id uuid not null references orders(id) on delete cascade,
  package_purchase_id uuid references package_purchases(id) on delete cascade,
  -- The day the receipt is dated: paid (or refunded) in the order's timezone.
  txn_date date not null,
  amount_cents integer not null check (amount_cents > 0),
  -- pending: to post. failed: posting failed, retried at next_attempt_at.
  -- synced: in QuickBooks. void_pending: the order isn't paid any more, so
  -- its receipt is to be voided. voided: done (qbo_txn_id null when nothing
  -- had been posted).
  status text not null default 'pending'
    check (status in ('pending', 'failed', 'synced', 'void_pending', 'voided')),
  -- Bumped whenever discovery changes what's wanted, so a worker that was
  -- posting meanwhile doesn't overwrite the new status with its old one.
  version integer not null default 0,
  -- Sent as Intuit's requestid, so a retried create can't post twice.
  request_id uuid not null default gen_random_uuid(),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  claimed_until timestamptz,
  last_attempt_at timestamptz,
  last_error text,
  qbo_txn_id text,
  qbo_doc_number text,
  qbo_customer_id text,
  synced_at timestamptz,
  created_at timestamptz not null default now(),
  unique (order_id, kind),
  check ((kind = 'refund') = (package_purchase_id is not null)),
  check (kind = 'sale' or status in ('pending', 'failed', 'synced')),
  check (status <> 'synced' or qbo_txn_id is not null)
);

create index quickbooks_sync_due on quickbooks_sync (organization_id, next_attempt_at)
  where status in ('pending', 'failed', 'void_pending');
create index quickbooks_sync_recent on quickbooks_sync (organization_id, created_at desc);

alter table quickbooks_sync enable row level security;
grant select, insert, update, delete on quickbooks_sync to service_role;
grant usage, select on sequence quickbooks_sync_id_seq to service_role;

-- ─────────────────────────────────────────────
-- Tokens (Vault)
-- ─────────────────────────────────────────────

create or replace function quickbooks_put_secret(p_vault_id uuid, p_value text, p_name text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_vault_id is null then
    return vault.create_secret(p_value, p_name);
  end if;
  perform vault.update_secret(p_vault_id, p_value);
  return p_vault_id;
end;
$$;

-- Connects (or reconnects) an organization. A different company starts with
-- no accounts chosen, since the old company's accounts mean nothing there.
create or replace function quickbooks_save_connection(
  p_organization_id uuid,
  p_environment text,
  p_realm_id text,
  p_company_name text,
  p_access_token text,
  p_access_token_expires_at timestamptz,
  p_refresh_token text,
  p_refresh_token_expires_at timestamptz,
  p_connected_by uuid,
  p_connected_by_name text,
  p_start_date date
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row quickbooks_connections%rowtype;
  v_suffix text := p_organization_id::text;
begin
  select * into v_row from quickbooks_connections where organization_id = p_organization_id for update;
  if not found then
    insert into quickbooks_connections (
      organization_id, environment, realm_id, company_name,
      access_token_vault_id, access_token_expires_at, refresh_token_vault_id, refresh_token_expires_at,
      start_date, connected_by, connected_by_name
    ) values (
      p_organization_id, p_environment, p_realm_id, p_company_name,
      quickbooks_put_secret(null, p_access_token, 'quickbooks_access_' || v_suffix), p_access_token_expires_at,
      quickbooks_put_secret(null, p_refresh_token, 'quickbooks_refresh_' || v_suffix), p_refresh_token_expires_at,
      p_start_date, p_connected_by, p_connected_by_name
    );
    return;
  end if;

  update quickbooks_connections set
    environment = p_environment,
    realm_id = p_realm_id,
    company_name = p_company_name,
    access_token_vault_id = quickbooks_put_secret(v_row.access_token_vault_id, p_access_token, 'quickbooks_access_' || v_suffix),
    access_token_expires_at = p_access_token_expires_at,
    refresh_token_vault_id = quickbooks_put_secret(v_row.refresh_token_vault_id, p_refresh_token, 'quickbooks_refresh_' || v_suffix),
    refresh_token_expires_at = p_refresh_token_expires_at,
    refresh_claimed_until = null,
    status = 'connected',
    status_message = null,
    connected_at = now(),
    connected_by = p_connected_by,
    connected_by_name = p_connected_by_name,
    updated_at = now()
  where organization_id = p_organization_id;

  if v_row.realm_id is distinct from p_realm_id then
    update quickbooks_connections set
      start_date = p_start_date,
      card_deposit_account_id = null, card_deposit_account_name = null,
      check_deposit_account_id = null, check_deposit_account_name = null,
      income_account_id = null, income_account_name = null
    where organization_id = p_organization_id;
  end if;
end;
$$;

create or replace function quickbooks_tokens(p_organization_id uuid)
returns table (
  realm_id text,
  environment text,
  status text,
  access_token text,
  access_token_expires_at timestamptz,
  refresh_token text
)
language sql
stable
security definer
set search_path = public
as $$
  select c.realm_id, c.environment, c.status, a.decrypted_secret, c.access_token_expires_at, r.decrypted_secret
  from quickbooks_connections c
  left join vault.decrypted_secrets a on a.id = c.access_token_vault_id
  left join vault.decrypted_secrets r on r.id = c.refresh_token_vault_id
  where c.organization_id = p_organization_id;
$$;

-- True when the caller may refresh the tokens now; anyone else waits for it.
create or replace function quickbooks_claim_token_refresh(p_organization_id uuid)
returns boolean
language sql
security definer
set search_path = public
as $$
  with claimed as (
    update quickbooks_connections
    set refresh_claimed_until = now() + interval '30 seconds'
    where organization_id = p_organization_id
      and (refresh_claimed_until is null or refresh_claimed_until < now())
    returning 1
  )
  select exists (select 1 from claimed);
$$;

create or replace function quickbooks_store_tokens(
  p_organization_id uuid,
  p_access_token text,
  p_access_token_expires_at timestamptz,
  p_refresh_token text,
  p_refresh_token_expires_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row quickbooks_connections%rowtype;
begin
  select * into v_row from quickbooks_connections where organization_id = p_organization_id for update;
  if not found then
    return; -- disconnected meanwhile
  end if;
  update quickbooks_connections set
    access_token_vault_id = quickbooks_put_secret(v_row.access_token_vault_id, p_access_token,
      'quickbooks_access_' || p_organization_id::text),
    access_token_expires_at = p_access_token_expires_at,
    refresh_token_vault_id = quickbooks_put_secret(v_row.refresh_token_vault_id, p_refresh_token,
      'quickbooks_refresh_' || p_organization_id::text),
    refresh_token_expires_at = p_refresh_token_expires_at,
    refresh_claimed_until = null,
    updated_at = now()
  where organization_id = p_organization_id;
end;
$$;

-- Forgets the connection and its tokens. The queue is kept as the record of
-- what was sent; mappings are kept per company, so reconnecting the same
-- company picks up where it left off.
create or replace function quickbooks_disconnect(p_organization_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row quickbooks_connections%rowtype;
begin
  delete from quickbooks_connections where organization_id = p_organization_id returning * into v_row;
  if found then
    delete from vault.secrets where id in (v_row.access_token_vault_id, v_row.refresh_token_vault_id);
  end if;
end;
$$;

-- ─────────────────────────────────────────────
-- What a sale's receipt says
-- ─────────────────────────────────────────────

-- A paid order's lines, as they go on its Sales Receipt: its lessons, extra
-- rider seats and package, or for an event order (which has no order items)
-- the event. $0 lines (a package's sessions) are left off. The worker checks
-- they add up to the order's total before posting anything.
create or replace function quickbooks_sale_lines(p_order_id uuid)
returns table (
  source_type text,
  source_id uuid,
  item_name text,
  description text,
  service_date date,
  quantity integer,
  amount_cents integer
)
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
        when oi.package_purchase_id is not null then pp.package_name
        when oi.extends_booking_id is not null then
          s.name || ', extra rider, ' || to_char(xb.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY FMHH12:MI AM')
        else s.name || coalesce(', ' || to_char(b.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY FMHH12:MI AM'), '')
      end as description,
      coalesce((b.starts_at at time zone tz.zone)::date, (xb.starts_at at time zone tz.zone)::date) as service_date,
      oi.quantity as quantity,
      oi.quantity * oi.unit_price_cents as amount_cents
    from order_items oi
    cross join tz
    left join package_purchases pp on pp.id = oi.package_purchase_id
    left join services s on s.id = oi.service_id
    left join lateral (
      select starts_at from bookings where order_item_id = oi.id order by starts_at limit 1
    ) b on true
    left join bookings xb on xb.id = oi.extends_booking_id
    where oi.order_id = p_order_id
      and oi.quantity * oi.unit_price_cents <> 0

    union all

    select
      'event',
      e.id,
      e.name,
      e.name || ', ' || to_char(e.starts_at at time zone tz.zone, 'Dy Mon FMDD, YYYY')
        || case when count(*) > 1 then ' (' || count(*) || ' riders)' else '' end,
      (e.starts_at at time zone tz.zone)::date,
      count(*)::integer,
      o.total_cents
    from event_registrations er
    join events e on e.id = er.event_id
    join orders o on o.id = er.order_id
    cross join tz
    where er.order_id = p_order_id
      and o.total_cents <> 0
      and not exists (select 1 from order_items where order_id = p_order_id)
    group by e.id, e.name, e.starts_at, tz.zone, o.total_cents
  ) lines
  order by service_date nulls first, item_name;
$$;

-- ─────────────────────────────────────────────
-- Discovery
-- ─────────────────────────────────────────────

-- Queues what an organization's QuickBooks should hear about and doesn't
-- yet; returns how many rows it added or changed. Does nothing until the
-- organization is connected and its accounts are chosen.
create or replace function quickbooks_discover(p_organization_id uuid)
returns integer
language plpgsql
set search_path = public
as $$
declare
  c quickbooks_connections%rowtype;
  v_changed integer := 0;
  v_rows integer;
begin
  select * into c from quickbooks_connections where organization_id = p_organization_id;
  if not found or c.status <> 'connected'
     or c.card_deposit_account_id is null or c.check_deposit_account_id is null or c.income_account_id is null then
    return 0;
  end if;

  -- Sales. A paid order that was cancelled without a refund is still a sale.
  -- Event orders made before paid_at was set on them fall back to when they
  -- were made. An order younger than two minutes may still be getting its
  -- lines, so it waits for the next run.
  insert into quickbooks_sync (organization_id, realm_id, kind, order_id, txn_date, amount_cents)
  select c.organization_id, c.realm_id, 'sale', o.id, d.txn_date, o.total_cents
  from orders o
  cross join lateral (
    select (coalesce(o.paid_at, o.created_at) at time zone order_timezone(o.id))::date as txn_date
  ) d
  where (o.status = 'paid' or (o.status in ('cancelled', 'refunded') and o.paid_at is not null))
    and o.total_cents > 0
    and coalesce(o.paid_at, o.created_at) >= c.start_date::timestamptz - interval '1 day'
    and o.created_at < now() - interval '2 minutes'
    and d.txn_date >= c.start_date
    and not exists (select 1 from quickbooks_sync s where s.order_id = o.id and s.kind = 'sale')
    and order_organization(o.id) = c.organization_id
  on conflict (order_id, kind) do nothing;
  get diagnostics v_rows = row_count;
  v_changed := v_changed + v_rows;

  -- Not posted yet: keep its date and amount up to date with the order, e.g.
  -- a check payment corrected after its sale failed. Rows a worker holds are
  -- left to it.
  update quickbooks_sync s
  set txn_date = d.txn_date, amount_cents = o.total_cents
  from orders o
  cross join lateral (
    select (coalesce(o.paid_at, o.created_at) at time zone order_timezone(o.id))::date as txn_date
  ) d
  where o.id = s.order_id
    and s.organization_id = c.organization_id and s.realm_id = c.realm_id
    and s.kind = 'sale' and s.status in ('pending', 'failed') and s.qbo_txn_id is null
    and (s.claimed_until is null or s.claimed_until < now())
    and o.status = 'paid' and o.total_cents > 0
    and (s.txn_date, s.amount_cents) is distinct from (d.txn_date, o.total_cents);
  get diagnostics v_rows = row_count;
  v_changed := v_changed + v_rows;

  -- No longer paid (a check payment undone): void the receipt.
  update quickbooks_sync s
  set status = 'void_pending', version = s.version + 1, attempts = 0, last_error = null, next_attempt_at = now()
  from orders o
  where o.id = s.order_id
    and s.organization_id = c.organization_id and s.realm_id = c.realm_id
    and s.kind = 'sale' and s.status in ('pending', 'failed', 'synced')
    and o.status in ('pending', 'failed');
  get diagnostics v_rows = row_count;
  v_changed := v_changed + v_rows;

  -- Paid again after that: a new receipt, for the new date and amount.
  update quickbooks_sync s
  set status = 'pending', version = s.version + 1, request_id = gen_random_uuid(),
      qbo_txn_id = null, qbo_doc_number = null, synced_at = null,
      attempts = 0, last_error = null, next_attempt_at = now(),
      txn_date = (coalesce(o.paid_at, o.created_at) at time zone order_timezone(o.id))::date,
      amount_cents = o.total_cents
  from orders o
  where o.id = s.order_id
    and s.organization_id = c.organization_id and s.realm_id = c.realm_id
    and s.kind = 'sale' and o.status = 'paid' and o.total_cents > 0
    and (s.status = 'voided' or (s.status = 'void_pending' and s.qbo_txn_id is null));
  get diagnostics v_rows = row_count;
  v_changed := v_changed + v_rows;

  -- Package refunds, for sales that are being sent. A refund of a sale from
  -- before the start date was never this app's to send.
  insert into quickbooks_sync (organization_id, realm_id, kind, order_id, package_purchase_id, txn_date, amount_cents)
  select c.organization_id, c.realm_id, 'refund', pp.order_id, pp.id,
    (pp.refunded_at at time zone order_timezone(pp.order_id))::date, pp.refunded_amount_cents
  from package_purchases pp
  join quickbooks_sync s on s.order_id = pp.order_id and s.kind = 'sale' and s.realm_id = c.realm_id
  where pp.organization_id = c.organization_id
    and pp.status = 'refunded'
    and pp.refunded_amount_cents > 0
    and pp.refunded_at is not null
  on conflict (order_id, kind) do nothing;
  get diagnostics v_rows = row_count;
  v_changed := v_changed + v_rows;

  return v_changed;
end;
$$;

-- ─────────────────────────────────────────────
-- The worker's side of the queue
-- ─────────────────────────────────────────────

-- Takes up to p_limit due rows for five minutes, so two runs never work the
-- same row. A refund waits until its sale is in QuickBooks.
create or replace function quickbooks_claim(p_organization_id uuid, p_limit integer)
returns setof quickbooks_sync
language sql
set search_path = public
as $$
  update quickbooks_sync s
  set claimed_until = now() + interval '5 minutes'
  where s.id in (
    select q.id
    from quickbooks_sync q
    join quickbooks_connections c on c.organization_id = q.organization_id and c.realm_id = q.realm_id
    where q.organization_id = p_organization_id
      and c.status = 'connected'
      and q.status in ('pending', 'failed', 'void_pending')
      and q.next_attempt_at <= now()
      and (q.claimed_until is null or q.claimed_until < now())
      and (q.kind = 'sale' or exists (
        select 1 from quickbooks_sync sale
        where sale.order_id = q.order_id and sale.kind = 'sale' and sale.status = 'synced'
      ))
    order by q.kind = 'refund', q.txn_date, q.id
    limit p_limit
    for update of q skip locked
  )
  returning s.*;
$$;

-- Records a claimed row's outcome. What QuickBooks now holds (the
-- transaction, its number, the customer) is always kept; the status is only
-- set if discovery hasn't changed what's wanted since the claim (p_version).
-- A failure is retried after 5 minutes, doubling up to a day.
create or replace function quickbooks_finish(
  p_id bigint,
  p_version integer,
  p_status text,
  p_qbo_txn_id text,
  p_qbo_doc_number text,
  p_qbo_customer_id text,
  p_error text
)
returns void
language sql
set search_path = public
as $$
  update quickbooks_sync set
    qbo_txn_id = case when p_status = 'voided' then qbo_txn_id else coalesce(p_qbo_txn_id, qbo_txn_id) end,
    qbo_doc_number = coalesce(p_qbo_doc_number, qbo_doc_number),
    qbo_customer_id = coalesce(p_qbo_customer_id, qbo_customer_id),
    status = case when version = p_version then p_status else status end,
    attempts = case when p_error is null then 0 else attempts + 1 end,
    last_error = p_error,
    last_attempt_at = now(),
    next_attempt_at = case
      when p_error is null then now()
      else now() + least(interval '5 minutes' * power(2, least(attempts, 10)), interval '1 day')
    end,
    synced_at = case when p_error is null and p_status in ('synced', 'voided') then now() else synced_at end,
    claimed_until = null
  where id = p_id;
$$;

-- ─────────────────────────────────────────────
-- Schedule
-- ─────────────────────────────────────────────

-- Asks sync-quickbooks to run, the way the payment sweep is asked (migration
-- 0030): the URL and shared secret come from the vault, and nothing happens
-- until both are set.
create or replace function run_quickbooks_sync()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_url text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'quickbooks_sync_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'quickbooks_sync_secret';
  if v_url is null or v_secret is null then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-quickbooks-secret', v_secret),
    timeout_milliseconds := 120000
  );
end;
$$;

select cron.schedule('quickbooks-sync', '2-59/5 * * * *', 'select public.run_quickbooks_sync()');

-- ─────────────────────────────────────────────
-- Grants
-- ─────────────────────────────────────────────

revoke execute on function order_organization(uuid) from public, anon, authenticated;
revoke execute on function quickbooks_put_secret(uuid, text, text) from public, anon, authenticated;
revoke execute on function quickbooks_save_connection(uuid, text, text, text, text, timestamptz, text, timestamptz, uuid, text, date) from public, anon, authenticated;
revoke execute on function quickbooks_tokens(uuid) from public, anon, authenticated;
revoke execute on function quickbooks_claim_token_refresh(uuid) from public, anon, authenticated;
revoke execute on function quickbooks_store_tokens(uuid, text, timestamptz, text, timestamptz) from public, anon, authenticated;
revoke execute on function quickbooks_disconnect(uuid) from public, anon, authenticated;
revoke execute on function quickbooks_sale_lines(uuid) from public, anon, authenticated;
revoke execute on function quickbooks_discover(uuid) from public, anon, authenticated;
revoke execute on function quickbooks_claim(uuid, integer) from public, anon, authenticated;
revoke execute on function quickbooks_finish(bigint, integer, text, text, text, text, text) from public, anon, authenticated;
revoke execute on function run_quickbooks_sync() from public, anon, authenticated;

grant execute on function order_organization(uuid) to service_role;
grant execute on function quickbooks_save_connection(uuid, text, text, text, text, timestamptz, text, timestamptz, uuid, text, date) to service_role;
grant execute on function quickbooks_tokens(uuid) to service_role;
grant execute on function quickbooks_claim_token_refresh(uuid) to service_role;
grant execute on function quickbooks_store_tokens(uuid, text, timestamptz, text, timestamptz) to service_role;
grant execute on function quickbooks_disconnect(uuid) to service_role;
grant execute on function quickbooks_sale_lines(uuid) to service_role;
grant execute on function quickbooks_discover(uuid) to service_role;
grant execute on function quickbooks_claim(uuid, integer) to service_role;
grant execute on function quickbooks_finish(bigint, integer, text, text, text, text, text) to service_role;
