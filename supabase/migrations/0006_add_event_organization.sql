-- Events aren't tied to a specific coach (only a location), so they get
-- their own direct organization_id rather than resolving one through a
-- coach the way bookings do. get_authnet_credentials is generalized to
-- accept either a coach_id (bookings) or an organization_id (events)
-- directly.

alter table events add column organization_id uuid references organizations(id);

create or replace function get_authnet_credentials(
  p_coach_id uuid default null,
  p_organization_id uuid default null
)
returns table (api_login_id text, transaction_key text, environment text)
security definer
set search_path = public
as $$
  select
    o.authnet_api_login_id,
    ds.decrypted_secret,
    o.authnet_environment
  from organizations o
  left join vault.decrypted_secrets ds on ds.id = o.authnet_transaction_key_vault_id
  where o.id = coalesce(
    p_organization_id,
    (select c.organization_id from coaches c where c.id = p_coach_id)
  );
$$ language sql stable;

revoke execute on function get_authnet_credentials(uuid, uuid) from public, anon, authenticated;
