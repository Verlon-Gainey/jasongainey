-- Adds coach_services — which services a given coach actually teaches
-- (replaces wp_amelia_providers_to_services). Source data had per-provider
-- price/capacity fields, but every row matched the service-level values
-- exactly with no actual divergence — modeled here as a plain junction
-- table rather than duplicating price/capacity as a second source of
-- truth. Revisit if a future coach ever needs a different price for the
-- same service.

create table coach_services (
  coach_id uuid not null references coaches(id) on delete cascade,
  service_id uuid not null references services(id) on delete cascade,
  primary key (coach_id, service_id)
);

alter table coach_services enable row level security;

create policy "public read coach_services" on coach_services for select using (true);
