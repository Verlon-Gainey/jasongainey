-- Enables self-service Google Calendar connection: each coach
-- authenticates their OWN account and connects only their OWN calendar,
-- rather than funneling every coach through a single admin doing it on
-- their behalf. Matches how the original Amelia-based site actually
-- worked — each provider logged in and connected their own account.
--
-- Admin still CAN connect on behalf of any coach (useful for a coach who
-- isn't comfortable doing the OAuth flow themselves), but it's no longer
-- the only path.

alter table profiles drop constraint if exists profiles_role_check;
alter table profiles add constraint profiles_role_check
  check (role in ('customer', 'admin', 'coach'));

alter table profiles add column coach_id uuid references coaches(id);

-- A coach-role profile must be linked to exactly one coach; customer/admin
-- profiles have no coach_id. Enforced here rather than left to application
-- code, since this is a real security boundary (which coach a login can
-- authorize calendar access for).
alter table profiles add constraint profiles_coach_role_requires_coach_id
  check (
    (role = 'coach' and coach_id is not null)
    or (role != 'coach' and coach_id is null)
  );
