-- Payment types become data (they were fixed in migration 0019):
--
--   payment_types — every kind of payment an organization can take, e.g.
--     Authorize.net, Stripe, Check. An organization uses one online (card)
--     payment type at a time; offline types, like checks, are turned on
--     alongside it. Online types have Sandbox and Production environments.
--   payment_type_fields — the fields each type needs: label, input (text,
--     secret or a choice), whether required, format rules (which can differ
--     by environment), whether it has a value per environment, and whether
--     checkout may read it in the browser. Secrets are kept in Vault.
--   organization_payment_values — each organization's values, per
--     environment where the field has one, for every type it has set up.
--     Changing the type or environment in use never touches the others.
--   organization_payment_methods.environment — the environment in use.
--   payment_connection_tests — each connection test run from the Payment
--     Methods page, with a fingerprint of the exact values tested. Turning on
--     a type or environment, or changing the values in use, is only saved
--     after a passing test of those same values in the last 30 minutes.
--
-- The Payment Methods page is built from these definitions, so a new payment
-- type is added by defining it and its fields here. Testing its connection
-- and taking payments with it still need that provider's code.
--
-- The per-provider details tables and the old public view are dropped in
-- migration 0027, once the site no longer reads them.

-- ─────────────────────────────────────────────
-- DEFINITIONS
-- ─────────────────────────────────────────────
create table payment_types (
  key text primary key check (key ~ '^[a-z0-9_]+$'),
  name text not null check (trim(name) <> ''),
  kind text not null check (kind in ('online', 'offline')),
  description text,
  -- Sandbox and Production credentials, with one of them in use.
  environments boolean not null default false,
  active boolean not null default true,
  sort_order int not null default 0,
  unique (key, kind)
);

create table payment_type_fields (
  payment_type text not null references payment_types(key) on delete cascade,
  key text not null check (key ~ '^[a-z0-9_]+$'),
  label text not null check (trim(label) <> ''),
  input text not null check (input in ('text', 'secret', 'select')),
  -- For input 'select': [{"value": "...", "label": "..."}]
  options jsonb check (input <> 'select' or jsonb_typeof(options) = 'array'),
  required boolean not null default true,
  -- A separate value for Sandbox and for Production.
  per_environment boolean not null default false,
  pattern text, -- a regular expression a non-blank value must match
  pattern_message text,
  -- Per-environment overrides: {"sandbox": {"pattern", "message", "placeholder"}, "production": {...}}
  environment_rules jsonb,
  placeholder text,
  help text,
  default_value text,
  -- Readable in the browser at checkout (public keys). Never a secret.
  is_public boolean not null default false check (not (is_public and input = 'secret')),
  sort_order int not null default 0,
  primary key (payment_type, key)
);

alter table payment_types enable row level security;
alter table payment_type_fields enable row level security;
create policy "public read payment_types" on payment_types for select using (true);
create policy "public read payment_type_fields" on payment_type_fields for select using (true);

insert into payment_types (key, name, kind, description, environments, sort_order) values
  ('authnet', 'Authorize.net', 'online', 'Card payments through Authorize.net', true, 1),
  ('stripe', 'Stripe', 'online', 'Card payments through Stripe', true, 2),
  ('check', 'Check', 'offline', 'Pay by check; who is offered it is set on Check Payments', false, 3);

insert into payment_type_fields
  (payment_type, key, label, input, required, per_environment, environment_rules, help, is_public, sort_order)
values
  ('authnet', 'api_login_id', 'API login ID', 'text', true, true, null,
    'Merchant Interface: Account → Settings → API Credentials & Keys', true, 1),
  ('authnet', 'client_key', 'Public client key', 'text', true, true, null,
    'Merchant Interface: Account → Settings → Manage Public Client Key', true, 2),
  ('authnet', 'transaction_key', 'Transaction key', 'secret', true, true, null,
    'Merchant Interface: Account → Settings → API Credentials & Keys', false, 3),
  ('stripe', 'publishable_key', 'Publishable key', 'text', true, true,
    '{"sandbox": {"pattern": "^pk_test_", "message": "A Stripe Sandbox publishable key starts with pk_test_", "placeholder": "pk_test_…"},
      "production": {"pattern": "^pk_live_", "message": "A Stripe Production publishable key starts with pk_live_", "placeholder": "pk_live_…"}}',
    'Stripe Dashboard: Developers → API keys', true, 1),
  ('stripe', 'secret_key', 'Secret key', 'secret', true, true,
    '{"sandbox": {"pattern": "^(sk|rk)_test_", "message": "A Stripe Sandbox secret key starts with sk_test_ or rk_test_"},
      "production": {"pattern": "^(sk|rk)_live_", "message": "A Stripe Production secret key starts with sk_live_ or rk_live_"}}',
    'Stripe Dashboard: Developers → API keys', false, 2);

create or replace function payment_environment_label(p_environment text)
returns text
language sql
immutable
as $$
  select case p_environment when 'sandbox' then 'Sandbox' when 'production' then 'Production' end;
$$;

-- ─────────────────────────────────────────────
-- ORGANIZATIONS' PAYMENT METHODS AND VALUES
-- ─────────────────────────────────────────────
alter table organization_payment_methods drop constraint organization_payment_methods_payment_type_check;
alter table organization_payment_methods
  add column kind text,
  add column environment text check (environment in ('sandbox', 'production'));
update organization_payment_methods m set kind = t.kind from payment_types t where t.key = m.payment_type;
alter table organization_payment_methods
  alter column kind set not null,
  add constraint organization_payment_methods_type_fkey
    foreign key (payment_type, kind) references payment_types (key, kind) on update cascade;

-- One online payment type takes payments per organization.
drop index organization_payment_methods_one_card_processor;
create unique index organization_payment_methods_one_online
  on organization_payment_methods (organization_id)
  where enabled and kind = 'online';

create table organization_payment_values (
  payment_method_id uuid not null,
  payment_type text not null,
  field_key text not null,
  -- 'sandbox' or 'production' for a per-environment field, otherwise 'all'
  environment text not null default 'all' check (environment in ('all', 'sandbox', 'production')),
  value text,
  secret_vault_id uuid, -- vault.secrets(id), for secret fields
  updated_at timestamptz not null default now(),
  primary key (payment_method_id, field_key, environment),
  foreign key (payment_method_id, payment_type)
    references organization_payment_methods (id, payment_type) on delete cascade,
  foreign key (payment_type, field_key)
    references payment_type_fields (payment_type, key) on delete cascade,
  check (value is null or secret_vault_id is null)
);

alter table organization_payment_values enable row level security;

create table payment_connection_tests (
  id bigint generated always as identity primary key,
  organization_id uuid not null references organizations(id) on delete cascade,
  payment_type text not null references payment_types(key) on delete cascade,
  environment text check (environment in ('sandbox', 'production')),
  fingerprint text not null,
  passed boolean not null,
  message text,
  tested_by uuid references auth.users(id) on delete set null,
  tested_by_name text,
  tested_at timestamptz not null default now()
);

create index payment_connection_tests_lookup
  on payment_connection_tests (organization_id, payment_type, environment, tested_at desc);

alter table payment_connection_tests enable row level security;

-- Saved details move over as they are, Vault secrets included, under the
-- environment they were saved for: Authorize.net's environment setting, and
-- Stripe's test or live keys.
update organization_payment_methods m
set environment = a.environment
from authnet_payment_details a
where a.payment_method_id = m.id;

update organization_payment_methods m
set environment = case when s.publishable_key like 'pk_live_%' then 'production' else 'sandbox' end
from stripe_payment_details s
where s.payment_method_id = m.id;

insert into organization_payment_values (payment_method_id, payment_type, field_key, environment, value, secret_vault_id)
select a.payment_method_id, 'authnet', f.key, a.environment,
  case f.key when 'api_login_id' then a.api_login_id when 'client_key' then a.client_key end,
  case f.key when 'transaction_key' then a.transaction_key_vault_id end
from authnet_payment_details a
cross join (values ('api_login_id'), ('client_key'), ('transaction_key')) as f(key)
where f.key <> 'transaction_key' or a.transaction_key_vault_id is not null;

insert into organization_payment_values (payment_method_id, payment_type, field_key, environment, value, secret_vault_id)
select s.payment_method_id, 'stripe', f.key,
  case when s.publishable_key like 'pk_live_%' then 'production' else 'sandbox' end,
  case f.key when 'publishable_key' then s.publishable_key end,
  case f.key when 'secret_key' then s.secret_key_vault_id end
from stripe_payment_details s
cross join (values ('publishable_key'), ('secret_key')) as f(key)
where f.key <> 'secret_key' or s.secret_key_vault_id is not null;

-- ─────────────────────────────────────────────
-- VALUE HELPERS (internal; service role at most)
-- ─────────────────────────────────────────────

-- One field's value for a payment method in an environment, secrets decrypted.
create or replace function payment_method_value(p_payment_method_id uuid, p_field_key text, p_environment text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(v.value, ds.decrypted_secret)
  from organization_payment_values v
  left join vault.decrypted_secrets ds on ds.id = v.secret_vault_id
  where v.payment_method_id = p_payment_method_id
    and v.field_key = p_field_key
    and v.environment in (coalesce(p_environment, 'all'), 'all');
$$;

revoke execute on function payment_method_value(uuid, text, text) from public, anon, authenticated;

-- The values a type would use in an environment, as {field: value}: what's
-- saved, with p_typed (unsaved form values, {field: value}) laid over it. A
-- blank typed secret keeps the saved one; a blank typed text clears it.
create or replace function effective_payment_values(
  p_organization_id uuid,
  p_payment_type text,
  p_environment text,
  p_typed jsonb
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_type payment_types%rowtype;
  v_method_id uuid;
  v_result jsonb := '{}'::jsonb;
  v_field payment_type_fields%rowtype;
  v_typed text;
begin
  select * into v_type from payment_types where key = p_payment_type;
  if not found then
    raise exception 'Unknown payment type: %', p_payment_type using errcode = '22023';
  end if;
  if v_type.environments and coalesce(p_environment, '') not in ('sandbox', 'production') then
    raise exception 'Choose Sandbox or Production for %', v_type.name using errcode = '22023';
  end if;
  if not v_type.environments and p_environment is not null then
    raise exception '% has no environments', v_type.name using errcode = '22023';
  end if;

  select id into v_method_id from organization_payment_methods
  where organization_id = p_organization_id and payment_type = p_payment_type;

  for v_field in select * from payment_type_fields where payment_type = p_payment_type order by sort_order loop
    v_typed := case when coalesce(p_typed, '{}'::jsonb) ? v_field.key
      then nullif(trim(coalesce(p_typed ->> v_field.key, '')), '') end;
    v_result := v_result || jsonb_build_object(v_field.key,
      case
        when not (coalesce(p_typed, '{}'::jsonb) ? v_field.key) then payment_method_value(v_method_id, v_field.key, p_environment)
        when v_field.input = 'secret' then coalesce(v_typed, payment_method_value(v_method_id, v_field.key, p_environment))
        else v_typed
      end);
  end loop;
  return v_result;
end;
$$;

revoke execute on function effective_payment_values(uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function effective_payment_values(uuid, text, text, jsonb) to service_role;

-- A value that breaks its field's rules (format, or a choice not offered),
-- as the message to show; null when every non-blank value is fine.
create or replace function payment_value_format_problem(p_payment_type text, p_environment text, p_values jsonb)
returns text
language sql
stable
set search_path = public
as $$
  select case
    when f.input = 'select' then format('Choose a valid %s for %s', f.label, t.name)
    else coalesce(f.environment_rules -> p_environment ->> 'message', f.pattern_message,
                  format('The %s %s isn''t in the right format', t.name, f.label))
  end
  from payment_type_fields f
  join payment_types t on t.key = f.payment_type
  cross join lateral (select nullif(trim(coalesce(p_values ->> f.key, '')), '') as value) v
  where f.payment_type = p_payment_type
    and v.value is not null
    and (
      (f.input = 'select' and not exists (select 1 from jsonb_array_elements(f.options) o where o ->> 'value' = v.value))
      or (f.input <> 'select' and coalesce(f.environment_rules -> p_environment ->> 'pattern', f.pattern) is not null
          and v.value !~ coalesce(f.environment_rules -> p_environment ->> 'pattern', f.pattern))
    )
  order by f.sort_order
  limit 1;
$$;

revoke execute on function payment_value_format_problem(text, text, jsonb) from public, anon, authenticated;
grant execute on function payment_value_format_problem(text, text, jsonb) to service_role;

-- The required fields still blank in p_values, as "A, B"; null when complete.
create or replace function payment_missing_fields(p_payment_type text, p_values jsonb)
returns text
language sql
stable
set search_path = public
as $$
  select string_agg(f.label, ', ' order by f.sort_order)
  from payment_type_fields f
  where f.payment_type = p_payment_type
    and f.required
    and nullif(trim(coalesce(p_values ->> f.key, '')), '') is null;
$$;

revoke execute on function payment_missing_fields(text, jsonb) from public, anon, authenticated;
grant execute on function payment_missing_fields(text, jsonb) to service_role;

-- Identifies an exact set of values without storing them.
create or replace function payment_values_fingerprint(
  p_organization_id uuid,
  p_payment_type text,
  p_environment text,
  p_values jsonb
)
returns text
language sql
immutable
set search_path = public
as $$
  select encode(extensions.digest(
    p_organization_id::text || '|' || p_payment_type || '|' || coalesce(p_environment, '') || '|' ||
    coalesce((select string_agg(key || '=' || coalesce(value, ''), '|' order by key) from jsonb_each_text(p_values)), ''),
    'sha256'), 'hex');
$$;

revoke execute on function payment_values_fingerprint(uuid, text, text, jsonb) from public, anon, authenticated;

-- Records a connection test of p_values (effective values). Called by the
-- test-payment-connection function after it contacted the provider.
create or replace function record_payment_connection_test(
  p_organization_id uuid,
  p_payment_type text,
  p_environment text,
  p_values jsonb,
  p_passed boolean,
  p_message text,
  p_tested_by uuid,
  p_tested_by_name text
)
returns timestamptz
language sql
security definer
set search_path = public
as $$
  insert into payment_connection_tests
    (organization_id, payment_type, environment, fingerprint, passed, message, tested_by, tested_by_name)
  values
    (p_organization_id, p_payment_type, p_environment,
     payment_values_fingerprint(p_organization_id, p_payment_type, p_environment, p_values),
     p_passed, p_message, p_tested_by, p_tested_by_name)
  returning tested_at;
$$;

revoke execute on function record_payment_connection_test(uuid, text, text, jsonb, boolean, text, uuid, text) from public, anon, authenticated;
grant execute on function record_payment_connection_test(uuid, text, text, jsonb, boolean, text, uuid, text) to service_role;

-- ─────────────────────────────────────────────
-- CHECKOUT (browser): turned-on payment types, the environment in use, and
-- that environment's public values only.
-- ─────────────────────────────────────────────
create view organization_payment_public_values as
select m.organization_id, m.payment_type, m.kind, m.environment, f.key as field_key, v.value
from organization_payment_methods m
left join payment_type_fields f on f.payment_type = m.payment_type and f.is_public
left join organization_payment_values v
  on v.payment_method_id = m.id
  and v.field_key = f.key
  and v.environment = case when f.per_environment then m.environment else 'all' end
where m.enabled;

grant select on organization_payment_public_values to anon, authenticated;

-- The previous public view keeps its columns, now read from the values,
-- until migration 0027 drops it.
create or replace view organization_payment_methods_public as
select
  m.organization_id,
  m.payment_type,
  case when m.payment_type = 'authnet' then m.environment end as authnet_environment,
  case when m.payment_type = 'authnet' then (select value from organization_payment_values where payment_method_id = m.id and field_key = 'api_login_id' and environment = m.environment) end as authnet_api_login_id,
  case when m.payment_type = 'authnet' then (select value from organization_payment_values where payment_method_id = m.id and field_key = 'client_key' and environment = m.environment) end as authnet_client_key,
  case when m.payment_type = 'stripe' then (select value from organization_payment_values where payment_method_id = m.id and field_key = 'publishable_key' and environment = m.environment) end as stripe_publishable_key
from organization_payment_methods m
where m.enabled;

-- ─────────────────────────────────────────────
-- CHARGE-TIME CREDENTIALS (service role)
-- Same names, arguments and results as before, so authnet-charge and
-- stripe-create-payment-intent keep working unchanged — reading the
-- environment in use.
-- ─────────────────────────────────────────────
create or replace function get_authnet_credentials(
  p_coach_id uuid default null,
  p_organization_id uuid default null
)
returns table (api_login_id text, transaction_key text, environment text)
security definer
set search_path = public
as $$
  select
    payment_method_value(m.id, 'api_login_id', m.environment),
    payment_method_value(m.id, 'transaction_key', m.environment),
    coalesce(m.environment, 'sandbox')
  from organization_payment_methods m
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
  select payment_method_value(m.id, 'secret_key', m.environment)
  from organization_payment_methods m
  where m.enabled
    and m.payment_type = 'stripe'
    and m.organization_id = coalesce(
      p_organization_id,
      (select c.organization_id from coaches c where c.id = p_coach_id)
    );
$$ language sql stable;

revoke execute on function get_stripe_credentials(uuid, uuid) from public, anon, authenticated;

-- Every value (secrets decrypted) of an organization's turned-on payment
-- type in the environment in use, plus "environment" — for a new
-- provider's charge function.
create or replace function get_payment_credentials(p_organization_id uuid, p_payment_type text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select effective_payment_values(m.organization_id, m.payment_type, m.environment, '{}'::jsonb)
    || jsonb_build_object('environment', m.environment)
  from organization_payment_methods m
  where m.enabled and m.organization_id = p_organization_id and m.payment_type = p_payment_type;
$$;

revoke execute on function get_payment_credentials(uuid, text) from public, anon, authenticated;
grant execute on function get_payment_credentials(uuid, text) to service_role;

-- ─────────────────────────────────────────────
-- ADMIN: READ AND SAVE
-- Replaces list_/save_organization_payment_methods (migration 0019).
-- ─────────────────────────────────────────────
drop function list_organization_payment_methods();
drop function save_organization_payment_methods(uuid, text, boolean, jsonb, jsonb);
drop function organization_payment_summary(uuid);

-- One organization's payment setup as audit lines, in page order: the online
-- type and environment in use, each offline type on or off, then every saved
-- value. Text values show only their last four characters, secrets only
-- whether one is saved.
create or replace function organization_payment_audit_lines(p_organization_id uuid)
returns table (ord int, field text, shown text)
language sql
stable
set search_path = public
as $$
  select 0, 'Card payments',
    coalesce((select t.name || coalesce(' (' || payment_environment_label(m.environment) || ')', '')
              from organization_payment_methods m join payment_types t on t.key = m.payment_type
              where m.organization_id = p_organization_id and m.enabled and m.kind = 'online'), 'Off')
  union all
  select 1000 + t.sort_order, t.name || ' payments',
    case when exists (select 1 from organization_payment_methods m
                      where m.organization_id = p_organization_id and m.payment_type = t.key and m.enabled)
      then 'On' else 'Off' end
  from payment_types t
  where t.kind = 'offline'
  union all
  select 2000 + t.sort_order * 100 + f.sort_order * 3
           + case v.environment when 'production' then 1 when 'sandbox' then 2 else 0 end,
    t.name || coalesce(' ' || payment_environment_label(v.environment), '') || ' ' || f.label,
    case
      when f.input = 'secret' then case when v.secret_vault_id is not null then 'Saved' end
      when f.input = 'select' then coalesce((select o ->> 'label' from jsonb_array_elements(f.options) o where o ->> 'value' = v.value), v.value)
      else '…' || right(v.value, 4)
    end
  from organization_payment_values v
  join organization_payment_methods m on m.id = v.payment_method_id
  join payment_types t on t.key = v.payment_type
  join payment_type_fields f on f.payment_type = v.payment_type and f.key = v.field_key
  where m.organization_id = p_organization_id;
$$;

revoke execute on function organization_payment_audit_lines(uuid) from public, anon, authenticated;

-- Payment type definitions and every organization's setup, as one document:
--   { types: [{key, name, kind, description, environments, active, fields: [...]}],
--     organizations: [{organization_id, organization_name, online_type,
--       online_environment, offline_types: [keys],
--       values: {type: {environment or "all": {field: {value, saved}}}},
--       tests: {type: {environment or "all": {tested_at, tested_by_name, message}}}}] }
-- Secret values are never returned, only whether one is saved. tests holds
-- each type and environment's latest passing connection test.
create or replace function list_payment_setup()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'admin') then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'types', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', t.key, 'name', t.name, 'kind', t.kind, 'description', t.description,
        'environments', t.environments, 'active', t.active,
        'fields', coalesce((
          select jsonb_agg(jsonb_build_object(
            'key', f.key, 'label', f.label, 'input', f.input, 'options', f.options, 'required', f.required,
            'per_environment', f.per_environment, 'pattern', f.pattern, 'pattern_message', f.pattern_message,
            'environment_rules', f.environment_rules, 'placeholder', f.placeholder, 'help', f.help,
            'default_value', f.default_value) order by f.sort_order, f.key)
          from payment_type_fields f where f.payment_type = t.key), '[]'::jsonb)
      ) order by t.sort_order, t.name)
      from payment_types t), '[]'::jsonb),
    'organizations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'organization_id', o.id,
        'organization_name', o.name,
        'online_type', online.payment_type,
        'online_environment', online.environment,
        'offline_types', coalesce((select jsonb_agg(m.payment_type) from organization_payment_methods m
                                   where m.organization_id = o.id and m.enabled and m.kind = 'offline'), '[]'::jsonb),
        'values', coalesce((
          select jsonb_object_agg(per_type.payment_type, per_type.environments)
          from (
            select m.payment_type, jsonb_object_agg(per_env.environment, per_env.fields) as environments
            from organization_payment_methods m
            join lateral (
              select v.environment, jsonb_object_agg(v.field_key, jsonb_build_object(
                'value', v.value, 'saved', v.value is not null or v.secret_vault_id is not null)) as fields
              from organization_payment_values v
              where v.payment_method_id = m.id
              group by v.environment
            ) per_env on true
            where m.organization_id = o.id
            group by m.payment_type
          ) per_type), '{}'::jsonb),
        'tests', coalesce((
          select jsonb_object_agg(latest.payment_type, latest.environments)
          from (
            select x.payment_type, jsonb_object_agg(x.environment, jsonb_build_object(
              'tested_at', x.tested_at, 'tested_by_name', x.tested_by_name, 'message', x.message)) as environments
            from (
              select distinct on (c.payment_type, c.environment)
                c.payment_type, coalesce(c.environment, 'all') as environment, c.tested_at, c.tested_by_name, c.message
              from payment_connection_tests c
              where c.organization_id = o.id and c.passed
              order by c.payment_type, c.environment, c.tested_at desc
            ) x
            group by x.payment_type
          ) latest), '{}'::jsonb)
      ) order by o.name)
      from organizations o
      left join organization_payment_methods online
        on online.organization_id = o.id and online.enabled and online.kind = 'online'), '[]'::jsonb)
  );
end;
$$;

revoke execute on function list_payment_setup() from public, anon;
grant execute on function list_payment_setup() to authenticated;

-- Saves one organization's payment setup in one transaction:
--   p_online_type   — the online (card) payment type taking payments, or null.
--   p_environment   — 'sandbox' or 'production' for a type with environments.
--   p_offline_types — the offline payment types turned on.
--   p_values        — {type: {"sandbox" | "production" | "all": {field: value}}}
--     for the types being edited. Types, environments and fields left out
--     keep everything saved for them. A blank secret keeps the saved one; a
--     blank text or choice clears it.
-- Turning a type on needs its required fields in the environment in use.
-- Turning on a different online type or environment, or changing the values
-- in use, also needs a passing connection test of exactly those values in
-- the last 30 minutes. What changed is recorded in the audit log.
create or replace function save_organization_payments(
  p_organization_id uuid,
  p_online_type text,
  p_environment text,
  p_offline_types text[],
  p_values jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor profiles%rowtype;
  v_org_name text;
  v_type payment_types%rowtype;
  v_field payment_type_fields%rowtype;
  v_type_key text;
  v_type_values jsonb;
  v_env_key text;
  v_env_values jsonb;
  v_method_id uuid;
  v_value text;
  v_vault_id uuid;
  v_problem text;
  v_missing text;
  v_label text;
  v_live_type text;
  v_live_env text;
  v_live_fingerprint text;
  v_environment text;
  v_effective jsonb;
  v_fingerprint text;
  v_replaced text[] := '{}';
  v_before jsonb;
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

  select coalesce(jsonb_agg(to_jsonb(l)), '[]'::jsonb) into v_before
  from organization_payment_audit_lines(p_organization_id) l;

  select payment_type, environment into v_live_type, v_live_env
  from organization_payment_methods
  where organization_id = p_organization_id and enabled and kind = 'online';
  if v_live_type is not null then
    v_live_fingerprint := payment_values_fingerprint(p_organization_id, v_live_type, v_live_env,
      effective_payment_values(p_organization_id, v_live_type, v_live_env, '{}'::jsonb));
  end if;

  -- Values
  for v_type_key, v_type_values in select key, value from jsonb_each(coalesce(p_values, '{}'::jsonb)) loop
    select * into v_type from payment_types where key = v_type_key;
    if not found then
      raise exception 'Unknown payment type: %', v_type_key using errcode = '22023';
    end if;
    if jsonb_typeof(v_type_values) <> 'object' then
      raise exception 'Values for % should be an object', v_type.name using errcode = '22023';
    end if;

    insert into organization_payment_methods (organization_id, payment_type, kind)
    values (p_organization_id, v_type.key, v_type.kind)
    on conflict (organization_id, payment_type) do update set updated_at = now()
    returning id into v_method_id;

    for v_env_key, v_env_values in select key, value from jsonb_each(v_type_values) loop
      if v_env_key not in ('all', 'sandbox', 'production') or (v_env_key <> 'all' and not v_type.environments) then
        raise exception '% has no % environment', v_type.name, v_env_key using errcode = '22023';
      end if;
      if jsonb_typeof(v_env_values) <> 'object' then
        raise exception 'Values for % should be an object', v_type.name using errcode = '22023';
      end if;
      select k into v_value from jsonb_object_keys(v_env_values) as k
      where k not in (select key from payment_type_fields
                      where payment_type = v_type_key and per_environment = (v_env_key <> 'all'))
      limit 1;
      if v_value is not null then
        raise exception '%', format('%s has no field %s%s', v_type.name, v_value,
          case when v_env_key = 'all' then '' else ' for ' || payment_environment_label(v_env_key) end)
          using errcode = '22023';
      end if;

      v_problem := payment_value_format_problem(v_type_key, nullif(v_env_key, 'all'), v_env_values);
      if v_problem is not null then
        raise exception '%', v_problem using errcode = '22023';
      end if;

      for v_field in
        select * from payment_type_fields
        where payment_type = v_type_key and per_environment = (v_env_key <> 'all')
        order by sort_order
      loop
        continue when not (v_env_values ? v_field.key);
        v_value := nullif(trim(coalesce(v_env_values ->> v_field.key, '')), '');

        if v_field.input = 'secret' then
          continue when v_value is null; -- blank keeps the saved secret
          select secret_vault_id into v_vault_id from organization_payment_values
          where payment_method_id = v_method_id and field_key = v_field.key and environment = v_env_key;
          if v_vault_id is null then
            v_vault_id := vault.create_secret(v_value,
              v_type.key || '_' || v_field.key || '_' || v_env_key || '_' || v_method_id::text);
            insert into organization_payment_values (payment_method_id, payment_type, field_key, environment, secret_vault_id)
            values (v_method_id, v_type.key, v_field.key, v_env_key, v_vault_id)
            on conflict (payment_method_id, field_key, environment) do update
              set value = null, secret_vault_id = excluded.secret_vault_id, updated_at = now();
          elsif payment_method_value(v_method_id, v_field.key, v_env_key) is distinct from v_value then
            perform vault.update_secret(v_vault_id, v_value);
            update organization_payment_values set updated_at = now()
            where payment_method_id = v_method_id and field_key = v_field.key and environment = v_env_key;
            v_replaced := v_replaced
              || (v_type.name || coalesce(' ' || payment_environment_label(nullif(v_env_key, 'all')), '') || ' ' || v_field.label);
          end if;
        elsif v_value is null then
          delete from organization_payment_values
          where payment_method_id = v_method_id and field_key = v_field.key and environment = v_env_key;
        else
          insert into organization_payment_values (payment_method_id, payment_type, field_key, environment, value)
          values (v_method_id, v_type.key, v_field.key, v_env_key, v_value)
          on conflict (payment_method_id, field_key, environment) do update
            set value = excluded.value, updated_at = now()
            where organization_payment_values.value is distinct from excluded.value;
        end if;
      end loop;
    end loop;
  end loop;

  -- The online type and environment in use
  if p_online_type is not null then
    select * into v_type from payment_types
    where key = p_online_type and kind = 'online'
      and (active or key = v_live_type);
    if not found then
      raise exception 'Choose an available card payment type' using errcode = '22023';
    end if;
    v_environment := case when v_type.environments then p_environment end;
    if v_type.environments and coalesce(v_environment, '') not in ('sandbox', 'production') then
      raise exception 'Choose Sandbox or Production for %', v_type.name using errcode = '22023';
    end if;
    v_label := v_type.name || coalesce(' ' || payment_environment_label(v_environment), '');

    v_effective := effective_payment_values(p_organization_id, v_type.key, v_environment, '{}'::jsonb);
    v_missing := payment_missing_fields(v_type.key, v_effective);
    if v_missing is not null then
      raise exception '% needs % before it can take payments', v_label, v_missing using errcode = '22023';
    end if;

    v_fingerprint := payment_values_fingerprint(p_organization_id, v_type.key, v_environment, v_effective);
    if (v_live_type is distinct from v_type.key or v_live_env is distinct from v_environment
        or v_live_fingerprint is distinct from v_fingerprint)
       and not exists (
         select 1 from payment_connection_tests c
         where c.organization_id = p_organization_id and c.payment_type = v_type.key
           and c.environment is not distinct from v_environment
           and c.fingerprint = v_fingerprint and c.passed
           and c.tested_at > now() - interval '30 minutes'
       ) then
      raise exception 'Test the % connection before saving', v_label using errcode = '22023';
    end if;
  end if;

  if exists (
    select 1 from unnest(coalesce(p_offline_types, '{}')) as k
    where not exists (select 1 from payment_types t where t.key = k and t.kind = 'offline')
  ) then
    raise exception 'Unknown offline payment type' using errcode = '22023';
  end if;

  update organization_payment_methods
  set enabled = false, updated_at = now()
  where organization_id = p_organization_id and enabled
    and ((kind = 'online' and payment_type is distinct from p_online_type)
      or (kind = 'offline' and payment_type <> all (coalesce(p_offline_types, '{}'))));

  if p_online_type is not null then
    insert into organization_payment_methods (organization_id, payment_type, kind, enabled, environment)
    values (p_organization_id, p_online_type, 'online', true, v_environment)
    on conflict (organization_id, payment_type) do update
      set enabled = true, environment = excluded.environment, updated_at = now()
      where not organization_payment_methods.enabled
         or organization_payment_methods.environment is distinct from excluded.environment;
  end if;

  for v_type in
    select * from payment_types where kind = 'offline' and key = any (coalesce(p_offline_types, '{}'))
  loop
    v_missing := payment_missing_fields(v_type.key, effective_payment_values(p_organization_id, v_type.key, null, '{}'::jsonb));
    if v_missing is not null then
      raise exception '% needs % before it can take payments', v_type.name, v_missing using errcode = '22023';
    end if;
    insert into organization_payment_methods (organization_id, payment_type, kind, enabled)
    values (p_organization_id, v_type.key, v_type.kind, true)
    on conflict (organization_id, payment_type) do update
      set enabled = true, updated_at = now()
      where not organization_payment_methods.enabled;
  end loop;

  -- Audit
  select coalesce(jsonb_agg(jsonb_build_object('field', c.field, 'from', c.was, 'to', c.now) order by c.ord), '[]'::jsonb)
  into v_changes
  from (
    select coalesce(a.ord, b.ord) as ord, coalesce(a.field, b.field) as field, b.shown as was,
      case when coalesce(a.field, b.field) = any (v_replaced) then 'Replaced' else a.shown end as now
    from organization_payment_audit_lines(p_organization_id) a
    full join jsonb_to_recordset(v_before) as b(ord int, field text, shown text) on b.field = a.field
  ) c
  where c.was is distinct from c.now;

  if jsonb_array_length(v_changes) > 0 then
    insert into audit_log (event_type, actor_user_id, actor_role, actor_name, actor_email, summary, details)
    values (
      'config_change', v_actor.id, v_actor.role, v_actor.name, v_actor.email,
      format('Payment methods updated for %s', v_org_name),
      jsonb_build_object('area', 'payment_methods', 'organization_id', p_organization_id,
        'organization_name', v_org_name, 'changes', v_changes)
    );
  end if;
end;
$$;

revoke execute on function save_organization_payments(uuid, text, text, text[], jsonb) from public, anon;
grant execute on function save_organization_payments(uuid, text, text, text[], jsonb) to authenticated;
