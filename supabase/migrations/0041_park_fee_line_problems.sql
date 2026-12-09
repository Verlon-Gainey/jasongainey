-- A report line that couldn't be priced has to say so, and has to stop the
-- report being approved.
--
-- The legacy script filtered unpriceable lessons out of the report entirely:
-- a failed WooCommerce lookup returned null, the null was dropped, and the
-- county was invoiced for less than it was owed with nothing anywhere saying
-- so. The whole point of the rewrite is that this is loud instead.
--
-- park_fee_report_lines.excluded already exists, but it means something
-- different: an admin deliberately dropped a line and said why. A problem is
-- the system saying it couldn't work the price out. Keeping them apart
-- matters, because an excluded line is resolved and a problem line is not.
--
-- The resolution path is the same either way: an admin either fixes the
-- underlying order and regenerates the draft, or excludes the line with a
-- note explaining the decision. Until one of those happens, the report can't
-- be approved and so can't be sent.

alter table park_fee_report_lines
  add column problem text;

comment on column park_fee_report_lines.problem is
  'Why this lesson could not be priced, as a sentence for an admin to act on. '
  'Null when the line is fine. A line with a problem blocks approval unless '
  'an admin excludes it with a note.';

-- ---------------------------------------------------------------------------
-- Approval is blocked while any problem is unresolved.
-- ---------------------------------------------------------------------------

-- Enforced in the database rather than only in the function that approves,
-- so no future code path — a fix-up script, a second approve button, a retry
-- — can send a report that quietly under-bills the county.
create or replace function park_fee_report_approvable()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_unresolved int;
  v_first text;
begin
  -- Only when a report is actually moving into approval. Regenerating a
  -- draft, or a delivery moving approved -> sending -> sent, is untouched.
  if new.status <> 'approved' or old.status = 'approved' then
    return new;
  end if;

  select count(*), min(problem) into v_unresolved, v_first
  from park_fee_report_lines
  where report_id = new.id and problem is not null and not excluded;

  if v_unresolved > 0 then
    raise exception
      'This report has % lesson(s) that could not be priced, so it cannot be approved. First: %',
      v_unresolved, v_first
      using errcode = '55000';
  end if;

  return new;
end;
$$;

create trigger park_fee_reports_approvable
  before update on park_fee_reports
  for each row
  execute function park_fee_report_approvable();

revoke execute on function park_fee_report_approvable() from public, anon, authenticated;
