-- Payment methods per organization, normalized out of the organizations
-- table (migrations 0005 and 0008 put every provider's fields there).
--
--   organization_payment_methods — one row per organization and payment
--     type (authnet, stripe, check), with whether it's turned on.
--   authnet_payment_details / stripe_payment_details — each card
--     processor's own fields, one row per payment method of that type. The
--     composite foreign key on (payment_method_id, payment_type) guarantees
--     a details row can only belong to a payment method of its own type.
--
-- An organization can store details for both card processors, but only one
-- takes card payments at a time. Check payments are turned on per
-- organization; the lesson and buyer rules (migration 0013) still decide
-- who is offered them within an organization that accepts checks.
--
-- Secret keys stay in Vault; the details tables hold only the Vault id.
-- The public keys checkout needs in the browser (Authorize.net's API login
-- ID and public client key, Stripe's publishable key) are stored per
-- organization too — Accept.js previously used one site-wide login ID and
-- client key from build settings, whatever organization was charging.
--
-- The old organizations payment columns are dropped in migration 0020,
-- once the site no longer reads them.

create table organization_payment_methods (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  payment_type text not null check (payment_type in ('authnet', 'stripe', 'check')),
  enabled boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, payment_type),
  unique (id, payment_type)
);

-- Only one card processor takes payments per organization.
create unique index organization_payment_methods_one_card_processor
  on organization_payment_methods (organization_id)
  where enabled and payment_type in ('authnet', 'stripe');

create table authnet_payment_details (
  payment_method_id uuid primary key,
  payment_type text not null default 'authnet' check (payment_type = 'authnet'),
  environment text not null default 'sandbox' check (environment in ('sandbox', 'production')),
  api_login_id text not null check (trim(api_login_id) <> ''),
  client_key text not null check (trim(client_key) <> ''),
  transaction_key_vault_id uuid, -- vault.secrets(id)
  updated_at timestamptz not null default now(),
  foreign key (payment_method_id, payment_type)
    references organization_payment_methods (id, payment_type) on delete cascade
);

create table stripe_payment_details (
  payment_method_id uuid primary key,
  payment_type text not null default 'stripe' check (payment_type = 'stripe'),
  publishable_key text not null check (publishable_key ~ '^pk_(test|live)_'),
  secret_key_vault_id uuid, -- vault.secrets(id)
  updated_at timestamptz not null default now(),
  foreign key (payment_method_id, payment_type)
    references organization_payment_methods (id, payment_type) on delete cascade
);

-- No client policies: checkout reads the public view below, charges read
-- secrets through the SECURITY DEFINER lookups, and admins go through
-- list_/save_organization_payment_methods.
alter table organization_payment_methods enable row level security;
alter table authnet_payment_details enable row level security;
alter table stripe_payment_details enable row level security;

-- What checkout needs in the browser: the organization's turned-on payment
-- types and their public keys. Never any secret.
create view organization_payment_methods_public as
select
  m.organization_id,
  m.payment_type,
  a.environment as authnet_environment,
  a.api_login_id as authnet_api_login_id,
  a.client_key as authnet_client_key,
  s.publishable_key as stripe_publishable_key
from organization_payment_methods m
left join authnet_payment_details a on a.payment_method_id = m.id
left join stripe_payment_details s on s.payment_method_id = m.id
where m.enabled;

grant select on organization_payment_methods_public to anon, authenticated;

-- ─────────────────────────────────────────────
-- CHARGE-TIME CREDENTIAL LOOKUPS
-- Same names, arguments and results as before (migrations 0006, 0008), so
-- authnet-charge and stripe-create-payment-intent keep working unchanged —
-- now only for the organization's turned-on processor.
-- ─────────────────────────────────────────────
create or replace function get_authnet_credentials(
  p_coach_id uuid default null,
  p_organization_id uuid default null
)
returns table (api_login_id text, transaction_key text, environment text)
security definer
set search_path = public
as $$
  select a.api_login_id, ds.decrypted_secret, a.environment
  from organization_payment_methods m
  join authnet_payment_details a on a.payment_method_id = m.id
  left join vault.decrypted_secrets ds on ds.id = a.transaction_key_vault_id
  where m.enabled
    and m.payment_type = 'authnet'
    and m.organization_id = coalesce(
      p_organization_id,
      (select c.organization_id from coaches c where c.id = p_coach_id)
    );
$$ language sql stable;

revoke execute on function get_authnet_credentials(uuid, uuid) from public, anon, authenticated;

create or replace function get_stripe_credentials(
  p_coach_id uuid default null,
  p_organization_id uuid default null
)
returns table (secret_key text)
security definer
set search_path = public
as $$
  select ds.decrypted_secret
  from organization_payment_methods m
  join stripe_payment_details s on s.payment_method_id = m.id
  left join vault.decrypted_secrets ds on ds.id = s.secret_key_vault_id
  where m.enabled
    and m.payment_type = 'stripe'
    and m.organization_id = coalesce(
      p_organization_id,
      (select c.organization_id from coaches c where c.id = p_coach_id)
    );
$$ language sql stable;

revoke execute on function get_stripe_credentials(uuid, uuid) from public, anon, authenticated;

-- ─────────────────────────────────────────────
-- CHECK PAYMENTS
-- Offered only when the coach's organization accepts checks AND the lesson
-- or buyer rules allow it. Replaces the 3-argument version from 0013.
-- ─────────────────────────────────────────────
drop function check_payment_allowed(uuid, text, text);
create or replace function check_payment_allowed(
  p_service_id uuid,
  p_buyer_name text,
  p_buyer_email text,
  p_coach_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    exists (
      select 1
      from organization_payment_methods m
      join coaches c on c.organization_id = m.organization_id
      where c.id = p_coach_id and m.payment_type = 'check' and m.enabled
    )
    and (
      exists (select 1 from check_payment_services where service_id = p_service_id)
      or exists (
        select 1
        from check_payment_buyers b
        where (nullif(trim(b.email), '') is null
               or lower(trim(b.email)) = lower(trim(coalesce(p_buyer_email, ''))))
          and (nullif(trim(b.name), '') is null
               or lower(trim(b.name)) = lower(trim(coalesce(p_buyer_name, ''))))
      )
    );
$$;

grant execute on function check_payment_allowed(uuid, text, text, uuid) to anon, authenticated;

-- ─────────────────────────────────────────────
-- ADMIN: READ AND SAVE
-- ─────────────────────────────────────────────

-- One organization's payment setup as a single row. Secrets are reported
-- only as saved or not. Internal: called by the admin functions below.
create or replace function organization_payment_summary(p_organization_id uuid)
returns table (
  card_processor text,
  check_enabled boolean,
  authnet_environment text,
  authnet_api_login_id text,
  authnet_client_key text,
  authnet_has_transaction_key boolean,
  stripe_publishable_key text,
  stripe_has_secret_key boolean
)
language sql
stable
set search_path = public
as $$
  select
    (select m.payment_type from organization_payment_methods m
     where m.organization_id = p_organization_id and m.enabled and m.payment_type in ('authnet', 'stripe')),
    coalesce((select m.enabled from organization_payment_methods m
              where m.organization_id = p_organization_id and m.payment_type = 'check'), false),
    a.environment,
    a.api_login_id,
    a.client_key,
    coalesce(a.transaction_key_vault_id is not null, false),
    s.publishable_key,
    coalesce(s.secret_key_vault_id is not null, false)
  from (select 1) as one
  left join organization_payment_methods am on am.organization_id = p_organization_id and am.payment_type = 'authnet'
  left join authnet_payment_details a on a.payment_method_id = am.id
  left join organization_payment_methods sm on sm.organization_id = p_organization_id and sm.payment_type = 'stripe'
  left join stripe_payment_details s on s.payment_method_id = sm.id;
$$;

revoke execute on function organization_payment_summary(uuid) from public, anon, authenticated;

create or replace function list_organization_payment_methods()
returns table (
  organization_id uuid,
  organization_name text,
  card_processor text,
  check_enabled boolean,
  authnet_environment text,
  authnet_api_login_id text,
  authnet_client_key text,
  authnet_has_transaction_key boolean,
  stripe_publishable_key text,
  stripe_has_secret_key boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'admin') then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  return query
  select o.id, o.name, s.*
  from organizations o
  cross join lateral organization_payment_summary(o.id) s
  order by o.name;
end;
$$;

revoke execute on function list_organization_payment_methods() from public, anon;
grant execute on function list_organization_payment_methods() to authenticated;

-- Saves one organization's payment setup in one transaction:
--   p_card_processor — 'authnet', 'stripe', or null for no card payments.
--     A processor can only be turned on once its details and secret key
--     are saved.
--   p_check_enabled  — whether the organization accepts checks.
--   p_authnet        — null leaves Authorize.net untouched, otherwise
--     {environment, api_login_id, client_key, transaction_key}; a blank
--     transaction_key keeps the saved one.
--   p_stripe         — null leaves Stripe untouched, otherwise
--     {publishable_key, secret_key}; a blank secret_key keeps the saved one.
-- What changed is recorded in the audit log; keys appear only as their last
-- four characters, and secrets only as saved or replaced.
create or replace function save_organization_payment_methods(
  p_organization_id uuid,
  p_card_processor text,
  p_check_enabled boolean,
  p_authnet jsonb,
  p_stripe jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor profiles%rowtype;
  v_org_name text;
  v_before record;
  v_after record;
  v_method_id uuid;
  v_vault_id uuid;
  v_secret text;
  v_environment text;
  v_publishable text;
  v_changes jsonb;
begin
  select * into v_actor from profiles where id = auth.uid() and role = 'admin';
  if not found then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  select name into v_org_name from organizations where id = p_organization_id;
  if v_org_name is null then
    raise exception 'Organization not found' using errcode = 'P0002';
  end if;
  if p_card_processor is not null and p_card_processor not in ('authnet', 'stripe') then
    raise exception 'Unknown card processor' using errcode = '22023';
  end if;

  select * into v_before from organization_payment_summary(p_organization_id);

  -- Authorize.net details
  if p_authnet is not null then
    v_environment := coalesce(nullif(trim(p_authnet ->> 'environment'), ''), 'sandbox');
    if v_environment not in ('sandbox', 'production') then
      raise exception 'Unknown Authorize.net environment' using errcode = '22023';
    end if;
    if nullif(trim(p_authnet ->> 'api_login_id'), '') is null or nullif(trim(p_authnet ->> 'client_key'), '') is null then
      raise exception 'Authorize.net needs an API login ID and a public client key' using errcode = '22023';
    end if;

    insert into organization_payment_methods (organization_id, payment_type)
    values (p_organization_id, 'authnet')
    on conflict (organization_id, payment_type) do update set updated_at = now()
    returning id into v_method_id;

    insert into authnet_payment_details (payment_method_id, environment, api_login_id, client_key)
    values (v_method_id, v_environment, trim(p_authnet ->> 'api_login_id'), trim(p_authnet ->> 'client_key'))
    on conflict (payment_method_id) do update
      set environment = excluded.environment,
          api_login_id = excluded.api_login_id,
          client_key = excluded.client_key,
          updated_at = now();

    v_secret := nullif(trim(p_authnet ->> 'transaction_key'), '');
    if v_secret is not null then
      select transaction_key_vault_id into v_vault_id from authnet_payment_details where payment_method_id = v_method_id;
      if v_vault_id is null then
        v_vault_id := vault.create_secret(v_secret, 'authnet_transaction_key_' || v_method_id::text);
        update authnet_payment_details set transaction_key_vault_id = v_vault_id where payment_method_id = v_method_id;
      else
        perform vault.update_secret(v_vault_id, v_secret);
      end if;
    end if;
  end if;

  -- Stripe details
  if p_stripe is not null then
    v_publishable := nullif(trim(p_stripe ->> 'publishable_key'), '');
    if v_publishable is null or v_publishable !~ '^pk_(test|live)_' then
      raise exception 'Stripe needs a publishable key starting with pk_test_ or pk_live_' using errcode = '22023';
    end if;
    v_secret := nullif(trim(p_stripe ->> 'secret_key'), '');
    if v_secret is not null then
      if v_secret !~ '^(sk|rk)_(test|live)_' then
        raise exception 'The Stripe secret key should start with sk_test_ or sk_live_' using errcode = '22023';
      end if;
      if substring(v_secret from '_(test|live)_') <> substring(v_publishable from '_(test|live)_') then
        raise exception 'The Stripe publishable and secret keys must both be test keys or both be live keys' using errcode = '22023';
      end if;
    end if;

    insert into organization_payment_methods (organization_id, payment_type)
    values (p_organization_id, 'stripe')
    on conflict (organization_id, payment_type) do update set updated_at = now()
    returning id into v_method_id;

    insert into stripe_payment_details (payment_method_id, publishable_key)
    values (v_method_id, v_publishable)
    on conflict (payment_method_id) do update
      set publishable_key = excluded.publishable_key,
          updated_at = now();

    if v_secret is not null then
      select secret_key_vault_id into v_vault_id from stripe_payment_details where payment_method_id = v_method_id;
      if v_vault_id is null then
        v_vault_id := vault.create_secret(v_secret, 'stripe_secret_key_' || v_method_id::text);
        update stripe_payment_details set secret_key_vault_id = v_vault_id where payment_method_id = v_method_id;
      else
        perform vault.update_secret(v_vault_id, v_secret);
      end if;
    end if;
  end if;

  -- Card processor: turn the other one off first (one at a time).
  update organization_payment_methods
  set enabled = false, updated_at = now()
  where organization_id = p_organization_id
    and payment_type in ('authnet', 'stripe')
    and enabled
    and payment_type is distinct from p_card_processor;

  if p_card_processor = 'authnet' and not exists (
    select 1 from organization_payment_methods m
    join authnet_payment_details a on a.payment_method_id = m.id
    where m.organization_id = p_organization_id and m.payment_type = 'authnet' and a.transaction_key_vault_id is not null
  ) then
    raise exception 'Authorize.net needs an API login ID, public client key and transaction key before it can take card payments' using errcode = '22023';
  end if;
  if p_card_processor = 'stripe' and not exists (
    select 1 from organization_payment_methods m
    join stripe_payment_details s on s.payment_method_id = m.id
    where m.organization_id = p_organization_id and m.payment_type = 'stripe' and s.secret_key_vault_id is not null
  ) then
    raise exception 'Stripe needs a publishable key and secret key before it can take card payments' using errcode = '22023';
  end if;
  if p_card_processor is not null then
    update organization_payment_methods
    set enabled = true, updated_at = now()
    where organization_id = p_organization_id and payment_type = p_card_processor and not enabled;
  end if;

  -- Checks
  insert into organization_payment_methods (organization_id, payment_type, enabled)
  values (p_organization_id, 'check', coalesce(p_check_enabled, false))
  on conflict (organization_id, payment_type) do update
    set enabled = excluded.enabled, updated_at = now()
    where organization_payment_methods.enabled is distinct from excluded.enabled;

  select * into v_after from organization_payment_summary(p_organization_id);

  select coalesce(jsonb_agg(jsonb_build_object('field', t.field, 'from', t.was, 'to', t.now) order by t.ord), '[]'::jsonb)
  into v_changes
  from (values
    (1, 'Card payments',
      case v_before.card_processor when 'authnet' then 'Authorize.net' when 'stripe' then 'Stripe' else 'Off' end,
      case v_after.card_processor when 'authnet' then 'Authorize.net' when 'stripe' then 'Stripe' else 'Off' end),
    (2, 'Check payments',
      case when v_before.check_enabled then 'On' else 'Off' end,
      case when v_after.check_enabled then 'On' else 'Off' end),
    (3, 'Authorize.net environment', v_before.authnet_environment, v_after.authnet_environment),
    (4, 'Authorize.net API login ID', '…' || right(v_before.authnet_api_login_id, 4), '…' || right(v_after.authnet_api_login_id, 4)),
    (5, 'Authorize.net public client key', '…' || right(v_before.authnet_client_key, 4), '…' || right(v_after.authnet_client_key, 4)),
    (6, 'Authorize.net transaction key',
      case when v_before.authnet_has_transaction_key then 'Saved' else 'Not set' end,
      case when nullif(trim(p_authnet ->> 'transaction_key'), '') is not null
        then case when v_before.authnet_has_transaction_key then 'Replaced' else 'Saved' end
        else case when v_after.authnet_has_transaction_key then 'Saved' else 'Not set' end end),
    (7, 'Stripe publishable key', '…' || right(v_before.stripe_publishable_key, 4), '…' || right(v_after.stripe_publishable_key, 4)),
    (8, 'Stripe secret key',
      case when v_before.stripe_has_secret_key then 'Saved' else 'Not set' end,
      case when nullif(trim(p_stripe ->> 'secret_key'), '') is not null
        then case when v_before.stripe_has_secret_key then 'Replaced' else 'Saved' end
        else case when v_after.stripe_has_secret_key then 'Saved' else 'Not set' end end)
  ) as t(ord, field, was, now)
  where t.was is distinct from t.now;

  if jsonb_array_length(v_changes) > 0 then
    insert into audit_log (event_type, actor_user_id, actor_role, actor_name, actor_email, summary, details)
    values (
      'config_change',
      v_actor.id,
      v_actor.role,
      v_actor.name,
      v_actor.email,
      format('Payment methods updated for %s', v_org_name),
      jsonb_build_object('area', 'payment_methods', 'organization_id', p_organization_id,
        'organization_name', v_org_name, 'changes', v_changes)
    );
  end if;
end;
$$;

revoke execute on function save_organization_payment_methods(uuid, text, boolean, jsonb, jsonb) from public, anon;
grant execute on function save_organization_payment_methods(uuid, text, boolean, jsonb, jsonb) to authenticated;

-- ─────────────────────────────────────────────
-- EXISTING DATA
-- ─────────────────────────────────────────────

-- Each organization's declared card processor becomes a payment method,
-- off until its details are complete.
insert into organization_payment_methods (organization_id, payment_type, enabled)
select id, payment_provider, false from organizations
on conflict (organization_id, payment_type) do nothing;

-- Saved Stripe keys move over as they are, and Stripe is turned on where
-- both keys were saved. Authorize.net details can't move: its public client
-- key was never stored per organization, so it's entered on the new
-- Payment Methods page.
insert into stripe_payment_details (payment_method_id, publishable_key, secret_key_vault_id)
select m.id, o.stripe_publishable_key, o.stripe_secret_key_vault_id
from organizations o
join organization_payment_methods m on m.organization_id = o.id and m.payment_type = 'stripe'
where o.stripe_publishable_key ~ '^pk_(test|live)_'
on conflict (payment_method_id) do nothing;

update organization_payment_methods m
set enabled = true
from stripe_payment_details s
where s.payment_method_id = m.id and s.secret_key_vault_id is not null;

-- Check payments were site-wide rules; keep them offered by accepting
-- checks in every organization when any rule exists.
insert into organization_payment_methods (organization_id, payment_type, enabled)
select o.id, 'check', exists (select 1 from check_payment_services) or exists (select 1 from check_payment_buyers)
from organizations o
on conflict (organization_id, payment_type) do nothing;
