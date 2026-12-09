-- has_valid_form was defined as a plain SQL function, which runs with the
-- CALLING user's permissions, not elevated ones. Since form_submissions
-- has RLS enabled with no anonymous-read policy (by design — only Edge
-- Functions using the service role were meant to touch it directly), and
-- the required-forms status check calls this function straight from the
-- browser with the public anon key, Postgres evaluated the function's
-- internal query as that anonymous role — RLS silently hid the row, and
-- the function returned false even when a submission genuinely existed.
--
-- Fix: SECURITY DEFINER makes the function run with the privileges of
-- whoever defined it (bypassing RLS internally), while still only ever
-- exposing a single boolean to the caller — never any raw row data, so
-- this doesn't reopen the access-control gap RLS exists to close.
-- search_path is pinned explicitly, standard practice for SECURITY
-- DEFINER functions to prevent a malicious search_path from redirecting
-- unqualified table references elsewhere.

create or replace function has_valid_form(p_email text, p_form_slug text)
returns boolean
security definer
set search_path = public
as $$
  select exists (
    select 1 from form_submissions fs
    join form_types ft on ft.id = fs.form_type_id
    where lower(fs.rider_email) = lower(p_email)
      and ft.slug = p_form_slug
      and fs.calendar_year = extract(year from now() at time zone 'utc')::int
  );
$$ language sql stable;
