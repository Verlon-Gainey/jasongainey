-- A waiver is a particular organization's document.
--
-- form_types held two rows for the whole installation — one "Liability
-- Waiver", one "Social Media Consent & Release" — created in 0001 when there
-- was one organization and no reason to ask whose they were. That is wrong in
-- a way that matters more than most modelling mistakes: the waiver names the
-- organization being released and is written in its words, so a rider who
-- signed Coaching by Taylor's waiver has released Coaching by Taylor and
-- nobody else. Under the old shape their signature satisfied Dirt Craft's
-- gate too, and a coach would have been told a rider was covered when no
-- document anywhere said so.
--
-- So a form type belongs to an organization, and every question asked about
-- signatures — has_valid_form, the candidates a coach is offered, a person's
-- history — has to say whose forms it means.
--
-- The awkward part is the ordering. form_types rows are created by migration
-- 0001; organizations arrive in seed data, which runs afterwards (and never
-- runs at all on a `db push`). So at this point in a fresh database there is
-- no organization for the 0001 rows to belong to. Rather than invent one, the
-- column is nullable and a null means UNCLAIMED — a form type left over from
-- before organizations existed. The first organization created claims them,
-- every organization after that gets its own, and a submission may never be
-- recorded against an unclaimed type. On an existing database the backfill at
-- the bottom does the claiming immediately, so the null state is one a
-- populated database never sits in.

alter table form_types
  add column organization_id uuid references organizations(id);

comment on column form_types.organization_id is
  'Whose document this is. Null only for the pre-organization rows from '
  'migration 0001, until the first organization claims them; a submission '
  'against a null-organization form type is refused.';

-- Was unique on slug alone, which is exactly the assumption being removed.
alter table form_types drop constraint form_types_slug_key;
alter table form_types add constraint form_types_organization_slug_key
  unique (organization_id, slug);

-- Nulls are distinct to a unique constraint, so that one does not stop a
-- second unclaimed "waiver" appearing. There must only ever be the one set
-- inherited from 0001.
create unique index form_types_unclaimed_slug_key
  on form_types (slug) where organization_id is null;

-- The forms every organization requires of its riders, in one place, matching
-- REQUIRED_FORMS in supabase/functions/_shared/formsStatus.ts. Names are the
-- 0001 wording, unchanged.
create or replace function required_form_types()
returns table (slug text, name text)
language sql
immutable
as $$
  values ('waiver', 'Liability Waiver'), ('consent', 'Social Media Consent & Release');
$$;

-- Give an organization its forms: adopt the unclaimed 0001 rows if they are
-- still going, otherwise create its own. Idempotent, so it is safe to run
-- over organizations that already have theirs.
create or replace function provide_organization_forms(p_organization_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Claiming rather than creating matters for the first organization: its
  -- riders' existing signatures point at those row ids, and moving the rows
  -- under the organization keeps every one of them attached to the document
  -- that was actually signed. Creating fresh rows instead would leave every
  -- historic signature belonging to nobody.
  update form_types ft
     set organization_id = p_organization_id
   where ft.organization_id is null
     and ft.slug in (select r.slug from required_form_types() r)
     and not exists (
       select 1 from form_types mine
        where mine.organization_id = p_organization_id and mine.slug = ft.slug
     );

  insert into form_types (organization_id, slug, name)
  select p_organization_id, r.slug, r.name
    from required_form_types() r
   where not exists (
     select 1 from form_types ft
      where ft.organization_id = p_organization_id and ft.slug = r.slug
   );
end;
$$;

revoke execute on function provide_organization_forms(uuid) from public, anon, authenticated;
grant execute on function provide_organization_forms(uuid) to service_role;

-- An organization gets its forms by existing, not by somebody remembering to
-- create them. This is the whole answer to "manage org assignment correctly
-- as new orgs get added": adding an organization is the only step.
create or replace function give_new_organization_its_forms()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform provide_organization_forms(new.id);

  -- The first organization is also the one whose site this is, which is what
  -- the public waiver and consent pages sign when no other organization is
  -- named. Later organizations are onboarded onto that site and do not take
  -- it over.
  if not exists (select 1 from organizations where is_site_organization) then
    update organizations set is_site_organization = true where id = new.id;
  end if;
  return new;
end;
$$;

alter table organizations
  add column is_site_organization boolean not null default false;

comment on column organizations.is_site_organization is
  'Whose site this installation is. The public forms pages sign this '
  'organization''s documents when no other is named. Exactly one.';

create unique index organizations_one_site_organization
  on organizations ((true)) where is_site_organization;

create trigger organizations_get_their_forms
  after insert on organizations
  for each row execute function give_new_organization_its_forms();

-- The public view the site reads, so the forms pages can tell whose document
-- they are presenting.
create or replace view organizations_public as
  select id, name, booking_max_advance_days, booking_min_notice_hours,
         booking_slot_interval_minutes, cancellation_cutoff_hours,
         checkout_message, package_validity_days, is_site_organization
    from organizations;

-- A signature has to be against somebody's document.
create or replace function forbid_unclaimed_form_type()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if (select organization_id from form_types where id = new.form_type_id) is null then
    raise exception 'form type % belongs to no organization yet; create the organization first',
      new.form_type_id;
  end if;
  return new;
end;
$$;

create trigger form_submissions_need_a_claimed_form_type
  before insert on form_submissions
  for each row execute function forbid_unclaimed_form_type();

-- ─────────────────────────────────────────────
-- Every question about signatures now names an organization
-- ─────────────────────────────────────────────
-- The old three-argument form is dropped rather than kept with a default.
-- A default would have to be some organization, and every caller that failed
-- to think about which one would silently get that answer — which is the bug
-- this migration exists to remove. Better that they fail to compile.
drop function if exists has_valid_form(text, text, text);

create or replace function has_valid_form(
  p_name text, p_email text, p_form_slug text, p_organization_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  with target as (select resolve_person_key(p_name, p_email) as person_id)
  select norm_email(p_email) <> ''
     and norm_person_name(p_name) <> ''
     and p_organization_id is not null
     and (
       -- The rule as it has always been: this exact identity signed.
       exists (
         select 1 from form_submissions fs
         join form_types ft on ft.id = fs.form_type_id
         where norm_email(fs.rider_email) = norm_email(p_email)
           and norm_person_name(fs.rider_name) = norm_person_name(p_name)
           and ft.slug = p_form_slug
           and ft.organization_id = p_organization_id
           and fs.calendar_year = extract(year from now() at time zone 'America/Los_Angeles')::int
       )
       -- Or somebody with authority has said another identity is the same
       -- person, and THAT identity signed.
       or exists (
         select 1 from form_submissions fs
         join form_types ft on ft.id = fs.form_type_id
         where ft.slug = p_form_slug
           and ft.organization_id = p_organization_id
           and fs.calendar_year = extract(year from now() at time zone 'America/Los_Angeles')::int
           and (select person_id from target) is not null
           and resolve_person_key(fs.rider_name, fs.rider_email) = (select person_id from target)
       )
     );
$$;

revoke execute on function has_valid_form(text, text, text, uuid) from public;
grant execute on function has_valid_form(text, text, text, uuid) to anon, authenticated, service_role;

-- Candidates are offered to a coach to judge, so they are the coach's
-- organization's signatures. A signature under another organization's waiver
-- is not a candidate for this one: it releases somebody else.
drop function if exists form_signature_candidates(text, text, int);

create or replace function form_signature_candidates(
  p_name text, p_email text, p_year int, p_organization_id uuid
)
returns table (
  kind text, rider_name text, rider_email text, slug text,
  signed_at timestamptz, already_linked boolean
)
language sql
stable
security definer
set search_path = public
as $$
  select
    case when norm_person_name(fs.rider_name) = norm_person_name(p_name)
         then 'same_name' else 'same_email' end,
    fs.rider_name,
    fs.rider_email,
    ft.slug,
    fs.signed_at,
    resolve_person_key(fs.rider_name, fs.rider_email) is not null
      and resolve_person_key(fs.rider_name, fs.rider_email) = resolve_person_key(p_name, p_email)
  from form_submissions fs
  join form_types ft on ft.id = fs.form_type_id
  where fs.calendar_year = p_year
    and ft.organization_id = p_organization_id
    and norm_email(p_email) <> '' and norm_person_name(p_name) <> ''
    -- One side matches and the other does not; an exact match is not a
    -- candidate, it is an answer.
    and (
      (norm_person_name(fs.rider_name) = norm_person_name(p_name) and norm_email(fs.rider_email) <> norm_email(p_email))
      or (norm_email(fs.rider_email) = norm_email(p_email) and norm_person_name(fs.rider_name) <> norm_person_name(p_name))
    )
    -- Nothing to resolve for a form this rider has already signed properly.
    and not exists (
      select 1 from form_submissions e
      join form_types eft on eft.id = e.form_type_id
      where eft.slug = ft.slug and eft.organization_id = ft.organization_id
        and e.calendar_year = p_year
        and norm_email(e.rider_email) = norm_email(p_email)
        and norm_person_name(e.rider_name) = norm_person_name(p_name)
    )
  order by 1, 5 desc;
$$;

revoke execute on function form_signature_candidates(text, text, int, uuid) from public, anon, authenticated;
grant execute on function form_signature_candidates(text, text, int, uuid) to service_role;

create index idx_form_types_organization on form_types (organization_id);

-- Existing databases: the organizations are already here, so the claiming
-- happens now rather than waiting for an insert that will never come. Oldest
-- first, because the 0001 rows are the ones that organization has been using
-- all along — every signature in the table was taken under them.
do $$
declare org uuid;
begin
  for org in select id from organizations order by created_at, id loop
    perform provide_organization_forms(org);
  end loop;

  if exists (select 1 from organizations)
     and not exists (select 1 from organizations where is_site_organization) then
    update organizations set is_site_organization = true
     where id = (select id from organizations order by created_at, id limit 1);
  end if;
end;
$$;
