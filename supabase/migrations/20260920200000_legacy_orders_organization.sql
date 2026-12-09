-- Legacy orders belong to Dirt Craft MTB. Say so.
--
-- The previous website ran one business, and the new one will too at
-- go-live; the second organization in dev exists to prove the multi-org
-- paths work. Until now legacy_orders carried no organization, and the
-- consequence was a run of "we cannot tell" rules:
--
--   * the Orders screen showed legacy orders to site admins only, because
--     there was no honest way to decide whether one was in a coach's scope
--   * the Customers directory could not be scoped at all
--
-- Both were caution standing in for a fact nobody had written down. Writing
-- it down is better than assuming it at four different call sites.
--
-- Backfilled from the organization the seeds create in every environment. If
-- it is missing — a database built without seeds — the column simply stays
-- null and the old admin-only behaviour is what happens, which is the safe
-- direction for a scoping rule to fail in.
alter table legacy_orders
  add column organization_id uuid references organizations(id);

comment on column legacy_orders.organization_id is
  'The organization that sold this, which for every imported order is the '
  'one that ran the previous website. Set so scoping rules can treat a '
  'legacy order like any other rather than special-casing it.';

update legacy_orders
   set organization_id = '4b1e6a3a-2f5a-4b8b-9a7a-6b1c9d2e3f4a'
 where organization_id is null
   and exists (select 1 from organizations where id = '4b1e6a3a-2f5a-4b8b-9a7a-6b1c9d2e3f4a');

create index idx_legacy_orders_organization
  on legacy_orders (organization_id) where organization_id is not null;
