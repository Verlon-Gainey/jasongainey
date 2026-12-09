-- Card BIN lookup: Authorize.net says whether a card is credit, debit or prepaid
--
-- Authorize.net doesn't report a card's funding, so until now a fee that skips
-- debit and prepaid cards (a credit card surcharge) was never charged there.
-- The card's BIN (its first 6–8 digits) now says: the checkout page sends it
-- with the Accept.js token, and authnet-charge looks it up with a BIN lookup
-- service (_shared/binLookup.ts) before pricing the card fees. A BIN alone
-- isn't cardholder data, so nothing here is in PCI scope.

-- What the lookup service said about a BIN, so a checkout's preview and its
-- charge cost one lookup, not two, and a busy day can't run through the
-- service's daily quota. Only definite answers are kept; a BIN the service
-- doesn't know is looked up again next time. Rows go stale after 30 days
-- (binLookup.ts), as issuers move ranges between products.
create table card_bins (
  bin text primary key check (bin ~ '^[0-9]{6,8}$'),
  funding text not null check (funding in ('credit', 'debit', 'prepaid')),
  card_brand text,
  looked_up_at timestamptz not null default now()
);

alter table card_bins enable row level security;
grant select, insert, update, delete on card_bins to service_role;

-- What the charge was priced for, so a card fee on an order can be traced to
-- the funding that allowed it. Null for attempts made before this, and for
-- charges that aren't a checkout's.
alter table payment_attempts
  add column card_funding text check (card_funding in ('credit', 'debit', 'prepaid', 'unknown'));

-- Both card processors now say whether a card is credit, debit or prepaid
-- before it's charged: Stripe itself, Authorize.net through the BIN lookup.
-- (Where the lookup isn't configured or can't answer, the funding is
-- 'unknown' and a fee that skips debit cards isn't charged: never surcharge a
-- card that might be debit.)
create or replace function card_funding_reported(p_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from organization_payment_methods
     where organization_id = p_organization_id and payment_type in ('stripe', 'authnet') and enabled
  );
$$;

revoke execute on function card_funding_reported(uuid) from public, anon, authenticated;
grant execute on function card_funding_reported(uuid) to service_role;
