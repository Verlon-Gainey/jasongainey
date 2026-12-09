-- Adds Organization as a parent structure above Coach. Payment gateway
-- credentials move from a single global set of Edge Function secrets
-- (one Authorize.net account for the whole system) to being owned by an
-- Organization — so two coaches in two different organizations can now
-- have genuinely separate payment configurations, while coaches sharing
-- one organization share its payment config.
--
-- Credentials are stored via Supabase Vault, not plain columns. The
-- Authorize.net Transaction Key is a real secret (equivalent to a
-- password) — storing it as plain text in a normal table column, readable
-- by anyone with database access, isn't appropriate for something that
-- can authorize real charges. Vault encrypts it at rest; only a
-- SECURITY DEFINER function (grants restricted to service_role) can ever
-- read the decrypted value back out.

create table organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  -- Not treated as equally sensitive as the transaction key (closer to a
  -- username than a password in Authorize.net's model) — kept as a plain
  -- column for simplicity. Revisit if that judgment ever seems wrong.
  authnet_api_login_id text,
  -- References vault.secrets(id) — the actual key is never stored here.
  authnet_transaction_key_vault_id uuid,
  authnet_environment text not null default 'sandbox'
    check (authnet_environment in ('sandbox', 'production')),
  created_at timestamptz not null default now()
);

alter table coaches add column organization_id uuid references organizations(id);

-- No public RLS policy — organizations holds payment configuration and
-- should only ever be read by Edge Functions using the service role,
-- same pattern as customers/orders/riders.
alter table organizations enable row level security;

-- Retrieves the decrypted Authorize.net credentials for whichever
-- organization a given coach belongs to. SECURITY DEFINER so it can read
-- vault.decrypted_secrets (normally restricted); execute is revoked from
-- anon/authenticated below so only the service role (which Edge Functions
-- use) can ever call this — never exposed to the browser.
create or replace function get_authnet_credentials(p_coach_id uuid)
returns table (api_login_id text, transaction_key text, environment text)
security definer
set search_path = public
as $$
  select
    o.authnet_api_login_id,
    ds.decrypted_secret,
    o.authnet_environment
  from coaches c
  join organizations o on o.id = c.organization_id
  left join vault.decrypted_secrets ds on ds.id = o.authnet_transaction_key_vault_id
  where c.id = p_coach_id;
$$ language sql stable;

revoke execute on function get_authnet_credentials(uuid) from public, anon, authenticated;

-- Helper for admin use (via Studio's SQL Editor or a future admin UI) to
-- store a new organization's transaction key without ever writing it to
-- this migration file or committing it to git. Usage:
--   select set_organization_authnet_transaction_key(
--     '<organization id>', 'their-real-transaction-key'
--   );
create or replace function set_organization_authnet_transaction_key(
  p_organization_id uuid,
  p_transaction_key text
)
returns void
security definer
set search_path = public
as $$
declare
  v_secret_id uuid;
begin
  v_secret_id := vault.create_secret(p_transaction_key, 'authnet_transaction_key_' || p_organization_id::text);
  update organizations set authnet_transaction_key_vault_id = v_secret_id where id = p_organization_id;
end;
$$ language plpgsql;

revoke execute on function set_organization_authnet_transaction_key(uuid, text) from public, anon, authenticated;
