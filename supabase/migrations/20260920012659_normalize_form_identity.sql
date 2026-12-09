-- Follow-up to 20260920005230, which is applied on local, dev and production
-- and so is left exactly as it is.
--
-- Three gaps in the forms gate, all on the email side or on emptiness:
--
-- 1. has_valid_form trimmed the email PARAMETER but compared it against a bare
--    lower(rider_email) — the column side was never trimmed. A row stored with
--    a stray space would simply never match. submit-form inserts body.email
--    verbatim (no trim anywhere), so nothing upstream guarantees otherwise.
--    Email now gets its own normalizer, used on both sides and in the index,
--    rather than trusting whichever writer happens to be in front of it.
--
-- 2. Both sides coalesce null to '', so an unidentified caller normalized to
--    the same '' as a blank stored value and the two matched. submit-form
--    rejects '' but not '   ' — whitespace is truthy in JS — so a blank rider
--    name was reachable. An empty identity now matches nobody, by guard.
--
-- 3. access_rule_matches still spelled the normalization out by hand. There is
--    now exactly one definition of each half of "same person" in the database.
--
-- NOTE on emptiness, which is deliberately NOT shared between the two callers:
--   * In access_rule_matches an empty RULE field is a wildcard — a grant that
--     names only an email constrains only the email.
--   * In has_valid_form an empty INPUT is a rejection — a rider who cannot be
--     identified has not signed anything.
-- Same normalizers, opposite policies. Sharing the first must not quietly
-- share the second.

-- ─────────────────────────────────────────────
-- Normalizers
-- ─────────────────────────────────────────────
-- IMMUTABLE so both can be indexed. (norm_person_name was already immutable
-- in 20260920005230 and is unchanged here; it is repeated only so this file
-- shows the pair together.)
create or replace function norm_email(p_email text)
returns text
language sql
immutable
as $$
  select lower(trim(coalesce(p_email, '')));
$$;

create or replace function norm_person_name(p_name text)
returns text
language sql
immutable
as $$
  select lower(regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g'));
$$;

revoke execute on function norm_email(text) from public;
grant execute on function norm_email(text) to anon, authenticated, service_role;

-- One definition of "same person". Semantics are unchanged: an empty rule
-- field still constrains nothing, including the '\t' case, where trim removes
-- spaces only and the field therefore still counts as set.
create or replace function access_rule_matches(p_rule_name text, p_rule_email text, p_name text, p_email text)
returns boolean
language sql
immutable
as $$
  select (norm_email(p_rule_email) = ''
          or norm_email(p_rule_email) = norm_email(p_email))
     and (norm_person_name(p_rule_name) = ''
          or norm_person_name(p_rule_name) = norm_person_name(p_name));
$$;

-- ─────────────────────────────────────────────
-- The gate
-- ─────────────────────────────────────────────
-- Header unchanged from 20260920005230 and deliberately so: STABLE, SECURITY
-- DEFINER (form_submissions is RLS deny-by-default and this is called from the
-- browser on the anon key), search_path pinned to public.
create or replace function has_valid_form(p_name text, p_email text, p_form_slug text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select norm_email(p_email) <> ''
     and norm_person_name(p_name) <> ''
     and exists (
       select 1 from form_submissions fs
       join form_types ft on ft.id = fs.form_type_id
       where norm_email(fs.rider_email) = norm_email(p_email)
         and norm_person_name(fs.rider_name) = norm_person_name(p_name)
         and ft.slug = p_form_slug
         and fs.calendar_year = extract(year from now() at time zone 'America/Los_Angeles')::int
     );
$$;

-- Unchanged, restated so the grants are visible beside the function they
-- protect. The callers are both in the browser on the anon key — the
-- /required-forms status check and the booking flow's riders step — so this
-- cannot narrow to service_role without routing those through an Edge
-- Function. PUBLIC stays revoked.
revoke execute on function has_valid_form(text, text, text) from public;
grant execute on function has_valid_form(text, text, text) to anon, authenticated, service_role;

-- Column sides now match the function's expressions exactly, so the lookup
-- stays an index scan.
drop index if exists idx_form_submissions_lookup;
create index idx_form_submissions_lookup
  on form_submissions (norm_email(rider_email), norm_person_name(rider_name), form_type_id, calendar_year);

-- ─────────────────────────────────────────────
-- Make a blank identity unstorable, not just unmatchable
-- ─────────────────────────────────────────────
-- The guard above stops a blank identity being ACCEPTED; this stops it being
-- written in the first place, which is where such an invariant belongs rather
-- than in whichever endpoint happens to write the table today. No existing row
-- on local, dev or production violates it.
alter table form_submissions
  add constraint form_submissions_rider_identity_not_blank
  check (norm_email(rider_email) <> '' and norm_person_name(rider_name) <> '');
