-- Adds Stripe as a second payment provider alongside Authorize.net.
-- Organizations now declare which provider they use; each has its own
-- credential shape (Stripe's Secret Key via Vault, same sensitivity
-- treatment as Authorize.net's Transaction Key — its Publishable Key is
-- safe to expose publicly, same as Stripe's own design intent).

alter table organizations
  add column payment_provider text not null default 'authnet'
    check (payment_provider in ('authnet', 'stripe'));

alter table organizations add column stripe_publishable_key text; -- safe to expose publicly
alter table organizations add column stripe_secret_key_vault_id uuid; -- references vault.secrets(id)

create or replace function get_stripe_credentials(
  p_coach_id uuid default null,
  p_organization_id uuid default null
)
returns table (secret_key text)
security definer
set search_path = public
as $$
  select ds.decrypted_secret
  from organizations o
  left join vault.decrypted_secrets ds on ds.id = o.stripe_secret_key_vault_id
  where o.id = coalesce(
    p_organization_id,
    (select c.organization_id from coaches c where c.id = p_coach_id)
  );
$$ language sql stable;

revoke execute on function get_stripe_credentials(uuid, uuid) from public, anon, authenticated;

-- Mirrors set_organization_authnet_transaction_key — run by hand in
-- Studio's SQL Editor, never committed to git:
--   select set_organization_stripe_secret_key('<org id>', 'sk_live_...');
create or replace function set_organization_stripe_secret_key(
  p_organization_id uuid,
  p_secret_key text
)
returns void
security definer
set search_path = public
as $$
declare
  v_secret_id uuid;
begin
  v_secret_id := vault.create_secret(p_secret_key, 'stripe_secret_key_' || p_organization_id::text);
  update organizations set stripe_secret_key_vault_id = v_secret_id where id = p_organization_id;
end;
$$ language plpgsql;

revoke execute on function set_organization_stripe_secret_key(uuid, text) from public, anon, authenticated;

-- organizations_public (migration 0007) needs to expose payment_provider
-- and stripe_publishable_key too — the frontend needs to know which
-- payment UI to render (Accept.js card fields vs. Stripe Elements) and,
-- for Stripe, the publishable key needed client-side. Both are safe to
-- expose; the Stripe Secret Key and Authorize.net Transaction Key never
-- leave the Vault-backed lookup functions above.
create or replace view organizations_public as
select id, name, payment_provider, stripe_publishable_key
from organizations;

grant select on organizations_public to anon, authenticated;

-- "authnet_transaction_id" stopped being an accurate name the moment a
-- second provider existed — it might hold a Stripe PaymentIntent ID now.
-- Renamed generically, plus a new column recording which provider was
-- actually used for that order (useful for support/reporting regardless
-- of what the linked coach's organization is configured to today).
alter table orders rename column authnet_transaction_id to payment_transaction_id;
alter table orders add column payment_provider text
  check (payment_provider in ('authnet', 'stripe'));
