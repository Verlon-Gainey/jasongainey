-- Required-forms gating: identify a rider by name AND email, and decide the
-- calendar year in Pacific time rather than UTC.
--
-- Two separate bugs, both in the same gate:
--
-- 1. has_valid_form(p_email, p_form_slug) matched on email alone. Households
--    share one email address here — that is the norm, not an edge case — so
--    one member signing the waiver cleared the gate for everyone else at that
--    address. Riders are identified by name + email everywhere else (see
--    access_rule_matches, migration 0034); this brings the forms gate in line.
--
-- 2. The calendar year was computed `at time zone 'utc'`, in both the storage
--    trigger and the validity check. A form signed the evening of Dec 31
--    Pacific was stamped with the FOLLOWING year, and from 4pm Pacific on
--    Dec 31 the check started demanding next year's form — the two failures
--    compound into "I signed it an hour ago and it says I haven't".

-- ─────────────────────────────────────────────
-- Shared name normalization
-- ─────────────────────────────────────────────
-- Extracted verbatim from access_rule_matches so the forms gate and the
-- lesson/package access grants can never drift apart on what counts as the
-- same person. Immutable, so it can be indexed.
create or replace function norm_person_name(p_name text)
returns text
language sql
immutable
as $$
  select lower(regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g'));
$$;

-- Same rule as before, now expressed through the shared function.
create or replace function access_rule_matches(p_rule_name text, p_rule_email text, p_name text, p_email text)
returns boolean
language sql
immutable
as $$
  select (nullif(trim(p_rule_email), '') is null
          or lower(trim(p_rule_email)) = lower(trim(coalesce(p_email, ''))))
     and (nullif(trim(p_rule_name), '') is null
          or norm_person_name(p_rule_name) = norm_person_name(p_name));
$$;

revoke execute on function norm_person_name(text) from public;
grant execute on function norm_person_name(text) to anon, authenticated, service_role;

-- ─────────────────────────────────────────────
-- Calendar year in Pacific time
-- ─────────────────────────────────────────────
create or replace function set_form_submission_calendar_year() returns trigger as $$
begin
  new.calendar_year := extract(year from new.signed_at at time zone 'America/Los_Angeles')::int;
  return new;
end;
$$ language plpgsql;

-- The trigger fires only on insert or update OF signed_at, so rows already
-- stamped under the UTC rule would keep their old value forever. Recompute
-- them here. (Writing calendar_year directly does not re-fire the trigger,
-- which is what we want — this assignment is the correction.)
update form_submissions
   set calendar_year = extract(year from signed_at at time zone 'America/Los_Angeles')::int
 where calendar_year is distinct from extract(year from signed_at at time zone 'America/Los_Angeles')::int;

-- ─────────────────────────────────────────────
-- The gate itself
-- ─────────────────────────────────────────────
-- DROP rather than CREATE OR REPLACE: a new argument list makes an overload,
-- not a replacement, and the email-only version would stay callable — and
-- keep silently passing the whole household — for anything we missed.
drop function if exists has_valid_form(text, text);

-- SECURITY DEFINER for the reason migration 0004 gives: form_submissions is
-- RLS deny-by-default and this is called from the browser with the anon key,
-- so the function must read the table as its definer. It still returns only a
-- boolean, never a row.
create or replace function has_valid_form(p_name text, p_email text, p_form_slug text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from form_submissions fs
    join form_types ft on ft.id = fs.form_type_id
    -- Column sides written exactly as idx_form_submissions_lookup indexes
    -- them, so this stays an index lookup.
    where lower(fs.rider_email) = lower(trim(coalesce(p_email, '')))
      and norm_person_name(fs.rider_name) = norm_person_name(p_name)
      and ft.slug = p_form_slug
      and fs.calendar_year = extract(year from now() at time zone 'America/Los_Angeles')::int
  );
$$;

-- PUBLIC gets execute by default; revoke before granting deliberately.
-- The real callers are the browser (the /required-forms status check and the
-- booking flow's riders step), both on the anon key — it cannot be narrowed
-- to service_role without routing those through an Edge Function.
revoke execute on function has_valid_form(text, text, text) from public;
grant execute on function has_valid_form(text, text, text) to anon, authenticated, service_role;

-- Matches the new lookup: email, then normalized name.
drop index if exists idx_form_submissions_lookup;
create index idx_form_submissions_lookup
  on form_submissions (lower(rider_email), norm_person_name(rider_name), form_type_id, calendar_year);

-- ─────────────────────────────────────────────
-- Coach timezone default
-- ─────────────────────────────────────────────
-- Every coach on local, dev and production is already on an explicit
-- timezone and none is on Phoenix, so this changes no existing row — it just
-- stops the next coach created without one from silently landing in Arizona,
-- which observes no DST and would be an hour off for half the year.
alter table coaches alter column timezone set default 'America/Los_Angeles';
