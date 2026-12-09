-- Resolving a stranded card charge by hand.
--
-- A charge with no order is voided or refunded automatically (migration
-- 0030), and one that couldn't be reversed is retried hourly by the sweep and
-- shown on the dashboard until it succeeds. Some never can: a $0
-- authorization holds nothing to void, and a charge already refunded in the
-- processor's own dashboard is gone before we ask. Those reminders had no way
-- to end.
--
-- An admin can now mark such an attempt resolved, with a note saying why. A
-- resolved attempt is left out of the dashboard reminder and of "Needs
-- attention", and the sweep stops retrying it. It is not a reversal: the
-- status is untouched, so the record still says what the processor said.
-- Resolving and reopening are both recorded in the audit log.

alter table payment_attempts
  add column resolved_at timestamptz,
  add column resolved_by uuid references profiles(id) on delete set null,
  add column resolved_by_name text,
  add column resolution_note text;

-- A dismissal is only trustworthy with its reason attached, so the two live
-- or die together rather than relying on the endpoint that writes them.
alter table payment_attempts add constraint payment_attempts_resolution_note
  check ((resolved_at is null) = (nullif(btrim(coalesce(resolution_note, '')), '') is null));

comment on column payment_attempts.resolved_at is
  'Set when an admin dismissed a charge that cannot be reversed; excludes it from the dashboard reminder and the sweep.';
