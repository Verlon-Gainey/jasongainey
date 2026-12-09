-- Every card payment attempt, recorded by the server.
--
-- authnet-charge and stripe-create-payment-intent write a row before they
-- contact the gateway and update it with the outcome: approved, declined,
-- held for review, or an error, with the gateway's codes and message. Card
-- data never reaches the server (Accept.js and Stripe.js tokenize it), and
-- credentials are never stored here.
--
-- create-booking and register-event only create a card-paid order for an
-- approved attempt of the same organization and amount that no other order
-- has used: they reserve it (claimed_at) before creating the order, link it
-- (order_id) once the order exists, and release it if the order couldn't
-- be created. Previously they trusted whatever transaction ID the browser
-- sent. Stripe attempts are confirmed with Stripe before they're accepted,
-- since the card is confirmed between the browser and Stripe.

create table payment_attempts (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  organization_id uuid references organizations(id) on delete set null,
  payment_type text not null check (payment_type in ('authnet', 'stripe')),
  environment text check (environment in ('sandbox', 'production')),
  purpose text not null check (purpose in ('lesson', 'event')),
  coach_id uuid references coaches(id) on delete set null,
  service_id uuid references services(id) on delete set null,
  event_id uuid references events(id) on delete set null,
  amount_cents int not null check (amount_cents >= 0),
  -- processing: sent to the gateway, no answer yet
  -- pending:    Stripe PaymentIntent created, card not confirmed yet
  status text not null default 'processing'
    check (status in ('processing', 'pending', 'approved', 'declined', 'held', 'error', 'voided', 'refunded')),
  transaction_id text, -- Authorize.net transId or Stripe PaymentIntent id
  auth_code text,
  response_code text,
  reason_code text,
  message text,
  avs_result text,
  cvv_result text,
  card_brand text,
  card_last4 text,
  gateway_response jsonb, -- the gateway's reply, without credentials
  customer_email text,
  claimed_at timestamptz,
  order_id uuid references orders(id) on delete set null
);

create unique index payment_attempts_transaction
  on payment_attempts (payment_type, transaction_id)
  where transaction_id is not null;
create index payment_attempts_organization on payment_attempts (organization_id, created_at desc);
create index payment_attempts_order on payment_attempts (order_id);

alter table payment_attempts enable row level security;
