-- Which locations a given coach actually services — a real, separate
-- constraint from service_locations (which locations a SERVICE is
-- offered at). Sourced from wp_amelia_providers_to_periods_location, NOT
-- wp_amelia_providers_to_locations (which only gives a coach's single
-- "default" location, not their real serviceable set — confirmed by
-- checking: enforcing that flat table's data would have produced ZERO
-- bookable combinations for either coach, since neither Jason's nor the
-- test coach's "default" location had any service mapped to it at all).
--
-- Amelia's schema ties this to a per-weekday "period" (a coach could in
-- principle service different locations on different days), but the real
-- data shows no such variation for either coach today — every one of
-- Jason's working days lists the identical 12-location set, and every one
-- of the test coach's lists the identical 2. Modeled here as a plain
-- coach↔location junction table matching that reality, not a
-- coach+day↔location one. Revisit if a coach's serviceable locations ever
-- genuinely need to vary by day of week.

create table coach_locations (
  coach_id uuid not null references coaches(id) on delete cascade,
  location_id uuid not null references locations(id) on delete cascade,
  primary key (coach_id, location_id)
);

alter table coach_locations enable row level security;

create policy "public read coach_locations" on coach_locations for select using (true);
