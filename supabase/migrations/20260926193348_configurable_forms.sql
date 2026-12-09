-- Forms are records, not a fixed pair.
--
-- Until now the required forms were exactly two, written into code:
-- required_form_types() returned the waiver and the consent form, and every
-- layer branched on those two slugs — the waiver has an acknowledgment
-- checkbox, the consent form an approve/decline answer, both are signed once
-- a calendar year. Now each form carries those facts as settings, and the
-- waiver and consent form are simply the first two forms.
--
--   placement   'required'  signed by every rider before they ride, on the
--                           Required Forms page and in the booking flow
--               'page'      a document the website shows, read rather than
--                           signed (Terms, Privacy, Cancellation policies)
--   response    what the signer does to a required form:
--               'acknowledge'  ticks the agreement statement (the waiver)
--               'choice'       approves or declines it, either answer being a
--                              completed form (the consent form); the answer
--                              is form_submissions.media_consent_approved
--               'none'         nothing: a page is read, not signed
--   validity    how long a required form's signature lasts:
--               'calendar_year'  until the end of the calendar year, in the
--                                organization's timezone (the rule until now)
--               'once'           for good
--               'per_order'      for the one order it was signed for
--                                (form_submissions.order_id)
--   checkout_acceptance
--               a page the customer agrees to at checkout
--
-- Site admins write templates (form_templates) that every organization gets
-- its own copy of, which the organization's admins then word as they like.
-- An organization's admins can also add forms of their own, with no template
-- behind them. Either way the settings live on the organization's form
-- (form_types); a template's settings are what a new organization's copy
-- starts with.
--
-- A form is never deleted once anybody has signed it — it is switched off
-- (active = false) — so every signature keeps the document it was given
-- against.

-- ─────────────────────────────────────────────
-- The settings, and which combinations make a form
-- ─────────────────────────────────────────────

create or replace function form_settings_are_valid(
  p_placement text, p_response text, p_validity text, p_checkout_acceptance boolean
)
returns boolean
language sql
immutable
as $$
  select case p_placement
    when 'required' then p_response in ('acknowledge', 'choice')
                     and p_validity in ('calendar_year', 'once', 'per_order')
                     and not p_checkout_acceptance
    when 'page'     then p_response = 'none' and p_validity is null
    else false
  end;
$$;

-- Lowercase words joined by hyphens: it is the form's ?form= in a link, and a
-- page's web address.
create or replace function is_form_slug(p_slug text)
returns boolean
language sql
immutable
as $$
  select p_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(p_slug) <= 60;
$$;

-- ─────────────────────────────────────────────
-- Templates
-- ─────────────────────────────────────────────

alter table form_templates
  drop constraint form_templates_slug_check,
  drop constraint form_templates_agreement_label_check,
  add column name                text,
  add column placement           text not null default 'required',
  add column response            text not null default 'acknowledge',
  add column validity            text default 'calendar_year',
  add column checkout_acceptance boolean not null default false,
  add column position            int not null default 0,
  add column active              boolean not null default true,
  alter column agreement_label drop not null;

update form_templates set name = 'Liability Waiver', response = 'acknowledge', position = 1 where slug = 'waiver';
update form_templates set name = 'Social Media Consent & Release', response = 'choice', position = 2 where slug = 'consent';
-- Anything else would be a template this migration doesn't know; name it
-- after its title so the column can be required.
update form_templates set name = title where name is null;

alter table form_templates
  alter column name set not null,
  alter column placement drop default,
  alter column response drop default,
  alter column validity drop default,
  add constraint form_templates_slug_format check (is_form_slug(slug)),
  add constraint form_templates_name_check check (btrim(name) <> ''),
  add constraint form_templates_settings check (form_settings_are_valid(placement, response, validity, checkout_acceptance)),
  -- A signed form has a statement to agree to; a page has none.
  add constraint form_templates_agreement_label_check check (
    case when response = 'none' then agreement_label is null
         else agreement_label is not null and btrim(agreement_label) <> '' end
  );

comment on table form_templates is
  'Site-wide forms: every organization gets its own copy (form_types), worded '
  'from this text with <<org name>> where its name goes. Site admins edit it. '
  'Settings here are what a new organization''s copy starts with.';

-- ─────────────────────────────────────────────
-- Each organization's forms
-- ─────────────────────────────────────────────

alter table form_types
  add column template_slug       text references form_templates(slug) on update cascade,
  add column placement           text,
  add column response            text,
  add column validity            text,
  add column checkout_acceptance boolean not null default false,
  add column position            int not null default 0,
  add column active              boolean not null default true;

-- The two forms there have been, as they have always behaved. Every row is one
-- of them today; the fallback is only there so the columns can be required.
update form_types
   set template_slug = (select slug from form_templates t where t.slug = form_types.slug),
       placement = 'required',
       response = case when slug = 'consent' then 'choice' else 'acknowledge' end,
       validity = 'calendar_year',
       position = case slug when 'waiver' then 1 when 'consent' then 2 else 3 end;

alter table form_types
  alter column placement set not null,
  alter column response set not null,
  add constraint form_types_slug_format check (is_form_slug(slug)),
  add constraint form_types_name_check check (btrim(name) <> ''),
  add constraint form_types_settings check (form_settings_are_valid(placement, response, validity, checkout_acceptance));

comment on column form_types.template_slug is
  'The site-wide template this form is the organization''s copy of; null for a '
  'form the organization added itself.';
comment on column form_types.active is
  'Whether the form is in use. A form somebody has signed is never deleted, '
  'only switched off.';

-- ─────────────────────────────────────────────
-- Versions: a page has no agreement statement
-- ─────────────────────────────────────────────

alter table form_versions
  drop constraint form_versions_agreement_label_check,
  alter column agreement_label drop not null,
  add constraint form_versions_agreement_label_check check (agreement_label is null or btrim(agreement_label) <> '');

create or replace function publish_form_version(
  p_form_type_id uuid, p_title text, p_subtitle text, p_sections jsonb, p_agreement_label text, p_created_by uuid
)
returns form_versions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_response text;
  v_label text := nullif(btrim(p_agreement_label), '');
  published form_versions;
begin
  select response into v_response from form_types where id = p_form_type_id for update;
  if not found then
    raise exception 'form type % not found', p_form_type_id;
  end if;
  if v_response = 'none' then
    v_label := null;
  elsif v_label is null then
    raise exception 'A form that is signed needs the statement the signer agrees to.' using errcode = '22023';
  end if;

  insert into form_versions (form_type_id, version, title, subtitle, sections, agreement_label, created_by)
  values (
    p_form_type_id,
    coalesce((select max(version) from form_versions where form_type_id = p_form_type_id), 0) + 1,
    btrim(p_title),
    nullif(btrim(p_subtitle), ''),
    p_sections,
    v_label,
    p_created_by
  )
  returning * into published;
  return published;
end;
$$;

-- ─────────────────────────────────────────────
-- Submissions: the answer a form asks for, and the order a per-order form is for
-- ─────────────────────────────────────────────

alter table form_submissions
  add column order_id uuid references orders(id);

create index idx_form_submissions_order on form_submissions (order_id) where order_id is not null;

comment on column form_submissions.media_consent_approved is
  'The answer to a form whose response is ''choice'' (approve = true); null for '
  'every other form. Named for the consent form, the first such form.';
comment on column form_submissions.order_id is
  'The order a ''per_order'' form was signed for; null for every other form.';

-- Replaces the waiver/consent rule with one read from the form itself.
drop trigger trg_form_submissions_consent_answer on form_submissions;
drop function enforce_form_submission_consent_answer();

create or replace function enforce_form_submission_answer()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_form form_types%rowtype;
begin
  select * into v_form from form_types where id = new.form_type_id;
  -- Legacy rows are history, imported as they were signed.
  if new.legacy_source is not null then
    return new;
  end if;
  if v_form.placement <> 'required' then
    raise exception '% is a page to read, not a form to sign', v_form.name using errcode = '22023';
  end if;
  if v_form.response = 'choice' and new.media_consent_approved is null then
    raise exception '% needs an approve or decline answer', v_form.name using errcode = '22023';
  end if;
  if v_form.response <> 'choice' and new.media_consent_approved is not null then
    raise exception '% has no approve or decline answer', v_form.name using errcode = '22023';
  end if;
  if v_form.validity = 'per_order' and new.order_id is null then
    raise exception '% is signed for an order; open it from the order''s link', v_form.name using errcode = '22023';
  end if;
  if v_form.validity <> 'per_order' and new.order_id is not null then
    new.order_id := null;
  end if;
  return new;
end;
$$;

create trigger trg_form_submissions_answer
  before insert or update of form_type_id, media_consent_approved, order_id on form_submissions
  for each row execute function enforce_form_submission_answer();

-- ─────────────────────────────────────────────
-- Whether somebody's signature covers them
-- ─────────────────────────────────────────────
-- By the form's own validity: this calendar year, ever, or for the order
-- named. formsStatus.ts (riderForms) applies the same rules from the other
-- side; the two must agree.

drop function if exists has_valid_form(text, text, text, uuid);

create or replace function has_valid_form(
  p_name text, p_email text, p_form_slug text, p_organization_id uuid, p_order_id uuid default null
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  with target as (select resolve_person_key(p_name, p_email) as person_id),
       form as (
         select id, validity from form_types
          where organization_id = p_organization_id and slug = p_form_slug and placement = 'required'
       ),
       this_year as (
         select extract(year from now() at time zone coalesce(
           (select timezone from organizations where id = p_organization_id),
           (select default_timezone from site_settings)
         ))::int as year
       ),
       covering as (
         select fs.rider_name, fs.rider_email
           from form_submissions fs
           join form f on f.id = fs.form_type_id
          where case f.validity
                  when 'calendar_year' then fs.calendar_year = (select year from this_year)
                  when 'once' then true
                  when 'per_order' then p_order_id is not null and fs.order_id = p_order_id
                end
       )
  select norm_email(p_email) <> ''
     and norm_person_name(p_name) <> ''
     and p_organization_id is not null
     and (
       -- This exact identity signed.
       exists (
         select 1 from covering c
          where norm_email(c.rider_email) = norm_email(p_email)
            and norm_person_name(c.rider_name) = norm_person_name(p_name)
       )
       -- Or somebody with authority has said another identity is the same
       -- person, and THAT identity signed.
       or exists (
         select 1 from covering c
          where (select person_id from target) is not null
            and resolve_person_key(c.rider_name, c.rider_email) = (select person_id from target)
       )
     );
$$;

revoke execute on function has_valid_form(text, text, text, uuid, uuid) from public;
grant execute on function has_valid_form(text, text, text, uuid, uuid) to anon, authenticated, service_role;

-- Signatures a coach might link to a rider: for a yearly form, that year's;
-- for any other, whenever they were given.
create or replace function form_signature_candidates(
  p_name text, p_email text, p_year int, p_organization_id uuid
)
returns table (kind text, rider_name text, rider_email text, slug text, signed_at timestamptz, already_linked boolean)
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
  where (ft.validity <> 'calendar_year' or fs.calendar_year = p_year)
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
      where e.form_type_id = ft.id
        and (ft.validity <> 'calendar_year' or e.calendar_year = p_year)
        and norm_email(e.rider_email) = norm_email(p_email)
        and norm_person_name(e.rider_name) = norm_person_name(p_name)
    )
  order by 1, 5 desc;
$$;

-- ─────────────────────────────────────────────
-- Giving an organization its forms: every active template
-- ─────────────────────────────────────────────

create or replace function provide_organization_forms(p_organization_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  org_name text;
  f record;
begin
  -- Claiming rather than creating matters for the first organization: its
  -- riders' existing signatures point at those row ids, and moving the rows
  -- keeps every one of them valid.
  update form_types ft
     set organization_id = p_organization_id
   where ft.organization_id is null
     and ft.slug in (select slug from form_templates where active)
     and not exists (
       select 1 from form_types mine
        where mine.organization_id = p_organization_id and mine.slug = ft.slug
     );

  insert into form_types (organization_id, slug, name, template_slug, placement, response, validity, checkout_acceptance, position)
  select p_organization_id, t.slug, t.name, t.slug, t.placement, t.response, t.validity, t.checkout_acceptance, t.position
    from form_templates t
   where t.active
     and not exists (
       select 1 from form_types ft
        where ft.organization_id = p_organization_id and ft.slug = t.slug
     );

  select name into org_name from organizations where id = p_organization_id;

  for f in
    select ft.id as form_type_id, t.*
      from form_types ft
      join form_templates t on t.slug = ft.template_slug
     where ft.organization_id = p_organization_id
       and not exists (select 1 from form_versions v where v.form_type_id = ft.id)
  loop
    perform publish_form_version(
      f.form_type_id,
      fill_org_name(f.title, org_name),
      fill_org_name(f.subtitle, org_name),
      fill_org_name(f.sections, org_name),
      fill_org_name(f.agreement_label, org_name),
      null
    );
  end loop;
end;
$$;

-- A new template reaches every organization at once, worded in its name.
create or replace function give_organizations_the_new_template()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
begin
  if new.active then
    for v_org in select id from organizations loop
      perform provide_organization_forms(v_org);
    end loop;
  end if;
  return null;
end;
$$;

create trigger form_templates_reach_every_organization
  after insert or update of active on form_templates
  for each row execute function give_organizations_the_new_template();

drop function if exists is_required_form_slug(text);
drop function if exists required_form_types();

-- ─────────────────────────────────────────────
-- What the public pages read
-- ─────────────────────────────────────────────
-- Only forms in use. Columns are appended: create or replace view cannot
-- reorder them.

create or replace view current_form_texts as
  select distinct on (fv.form_type_id)
         ft.organization_id,
         ft.slug,
         ft.name as form_name,
         fv.id as form_version_id,
         fv.version,
         fv.title,
         fv.subtitle,
         fv.sections,
         fv.agreement_label,
         fv.created_at as published_at,
         ft.id as form_type_id,
         ft.placement,
         ft.response,
         ft.validity,
         ft.checkout_acceptance,
         ft.position
    from form_versions fv
    join form_types ft on ft.id = fv.form_type_id
   where ft.organization_id is not null
     and ft.active
   order by fv.form_type_id, fv.version desc;

-- ─────────────────────────────────────────────
-- A person's forms, per organization: its own list, not waiver and consent
-- ─────────────────────────────────────────────
-- Unchanged but for current_forms, which now lists each form the
-- organization requires, and each signed form saying what kind it is.
create or replace function person_history(p_email text, p_name text, p_organization_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with keys as (
    select * from person_identity_keys(p_name, p_email)
  ),
  identity as (
    select p.* from persons p where p.id = resolve_person_key(p_name, p_email)
  ),
  -- The identity the record is shown under. Anything recorded under another
  -- is labelled with the name it was recorded as.
  own as (
    select coalesce((select norm_email from identity), norm_email(p_email)) ne,
           coalesce((select norm_name from identity), norm_person_name(p_name)) nn
  )
  select jsonb_build_object(
    'display_name', coalesce((select display_name from identity), btrim(p_name)),
    'email', coalesce((select email from identity), btrim(p_email)),
    'person_id', (select id from identity),
    'has_account', (select profile_id is not null from identity),
    'claimed_at', (select claimed_at from identity),

    -- Orders placed in this system, as buyer or as a rider on one.
    'orders', coalesce((
      select jsonb_agg(x order by x->>'created_at' desc)
      from (
        select distinct jsonb_build_object(
          'source', 'current',
          'id', o.id,
          'order_number', o.order_number,
          'created_at', o.created_at,
          'status', o.status,
          'total_cents', o.total_cents,
          'role', case when (norm_email(c.email), norm_person_name(c.name)) in (select ne, nn from keys)
                       then 'buyer' else 'rider' end,
          'as', case
                  when (norm_email(c.email), norm_person_name(c.name)) in (select ne, nn from keys) then
                    case when (norm_email(c.email), norm_person_name(c.name)) not in (select ne, nn from own)
                         then jsonb_build_object('name', btrim(c.name), 'email', btrim(c.email)) end
                  when (norm_email(r.email), norm_person_name(r.name)) not in (select ne, nn from own)
                    then jsonb_build_object('name', btrim(r.name), 'email', btrim(r.email))
                end
        ) x
        from orders o
        join customers c on c.id = o.customer_id
        left join order_items oi on oi.order_id = o.id
        left join bookings b on b.order_item_id = oi.id
        left join riders r on r.booking_id = b.id
        where (norm_email(c.email), norm_person_name(c.name)) in (select ne, nn from keys)
           or (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
      ) s
    ), '[]'::jsonb),

    -- Orders imported from the previous website. Once each: a person named
    -- on one order twice — buyer and rider, or under two identities now
    -- merged — bought it once, and is its buyer if either line says so.
    'legacy_orders', coalesce((
      select jsonb_agg(jsonb_build_object(
        'source', 'legacy',
        'id', x.id,
        'order_number', x.order_number,
        'created_at', x.created_at,
        'status', x.status,
        'total_cents', x.total_cents,
        'role', case when x.position = 1 then 'buyer' else 'rider' end,
        'as', case when (norm_email(x.rider_email), norm_person_name(x.rider_name)) not in (select ne, nn from own)
                   then jsonb_build_object('name', btrim(x.rider_name), 'email', btrim(x.rider_email)) end
      ) order by x.created_at desc)
      from (
        select distinct on (lo.id) lo.*, lr.position, lr.name rider_name, lr.email rider_email
          from legacy_order_riders lr
          join legacy_orders lo on lo.id = lr.legacy_order_id
         where (norm_email(lr.email), norm_person_name(lr.name)) in (select ne, nn from keys)
         order by lo.id, lr.position
      ) x
    ), '[]'::jsonb),

    -- The lessons they actually rode in.
    'bookings', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', b.id,
        'starts_at', b.starts_at,
        'status', b.status,
        'service_name', s.name,
        'coach_name', co.name,
        'timezone', co.timezone,
        'location_name', lo.name,
        'order_number', o.order_number,
        'is_primary', r.is_primary,
        'as', case when (norm_email(r.email), norm_person_name(r.name)) not in (select ne, nn from own)
                   then jsonb_build_object('name', btrim(r.name), 'email', btrim(r.email)) end
      ) order by b.starts_at desc)
      from riders r
      join bookings b on b.id = r.booking_id
      join services s on s.id = b.service_id
      join coaches co on co.id = b.coach_id
      left join locations lo on lo.id = b.location_id
      join order_items oi on oi.id = b.order_item_id
      join orders o on o.id = oi.order_id
      where (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
        and b.status <> 'cancelled'
    ), '[]'::jsonb),

    -- Rides on the previous website: the order's date, and what was bought.
    -- Cancelled and failed orders are left out: nobody rode those.
    'legacy_rides', coalesce((
      select jsonb_agg(jsonb_build_object(
        'order_number', lo.order_number,
        'ordered_at', lo.created_at,
        'status', lo.status,
        'role', case when lr.position = 1 then 'buyer' else 'rider' end,
        'as', case when (norm_email(lr.email), norm_person_name(lr.name)) not in (select ne, nn from own)
                   then jsonb_build_object('name', btrim(lr.name), 'email', btrim(lr.email)) end,
        'purchased', (
          select string_agg(li.name, ', ')
            from legacy_order_items li
           where li.legacy_order_id = lo.id and li.item_type = 'line_item'
        ),
        'covered_lessons', (
          select max(coalesce(li.package_lessons, 1))
            from legacy_order_items li
           where li.legacy_order_id = lo.id and li.item_type = 'line_item'
        )
      ) order by lo.created_at desc)
      from legacy_order_riders lr
      join legacy_orders lo on lo.id = lr.legacy_order_id
      where (norm_email(lr.email), norm_person_name(lr.name)) in (select ne, nn from keys)
        and lo.status in ('completed', 'processing')
    ), '[]'::jsonb),

    -- Every form they have signed, under any of their identities.
    'forms', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', fs.id,
        'slug', ft.slug,
        'name', ft.name,
        'signed_at', fs.signed_at,
        'calendar_year', fs.calendar_year,
        'response', ft.response,
        'media_consent_approved', fs.media_consent_approved,
        'is_minor', fs.parent_name is not null,
        'parent_name', fs.parent_name,
        'legacy_source', fs.legacy_source,
        'organization', org.name,
        'has_document', fs.pdf_storage_path is not null,
        'as', case when (norm_email(fs.rider_email), norm_person_name(fs.rider_name)) not in (select ne, nn from own)
                   then jsonb_build_object('name', btrim(fs.rider_name), 'email', btrim(fs.rider_email)) end
      ) order by fs.signed_at desc)
      from form_submissions fs
      join form_types ft on ft.id = fs.form_type_id
      left join organizations org on org.id = ft.organization_id
      where (norm_email(fs.rider_email), norm_person_name(fs.rider_name)) in (select ne, nn from keys)
        and (p_organization_id is null or ft.organization_id = p_organization_id)
    ), '[]'::jsonb),

    -- Whether their forms are good FOR AN ORGANIZATION: each form it
    -- requires, by that form's own validity. has_valid_form already follows
    -- a merge. A form signed per order has no answer outside an order, so it
    -- isn't listed.
    'current_forms', coalesce((
      select jsonb_agg(jsonb_build_object(
        'organization_id', po.id,
        'organization', po.name,
        'forms', coalesce((
          select jsonb_agg(jsonb_build_object(
            'slug', ft.slug,
            'name', ft.name,
            'validity', ft.validity,
            'valid', has_valid_form(p_name, p_email, ft.slug, po.id)
          ) order by ft.position, ft.name)
          from form_types ft
          where ft.organization_id = po.id and ft.placement = 'required' and ft.active
            and ft.validity <> 'per_order'
        ), '[]'::jsonb)
      ) order by po.name)
      from person_organizations(p_name, p_email) po
      where p_organization_id is null or po.id = p_organization_id
    ), '[]'::jsonb),

    'children', coalesce((
      select jsonb_agg(jsonb_build_object('person_id', m.id, 'display_name', m.display_name, 'email', m.email))
      from rider_guardians g join persons m on m.id = g.minor_person_id
      where g.guardian_person_id = (select id from identity)
    ), '[]'::jsonb),
    'organizations', coalesce((
      select jsonb_agg(jsonb_build_object('id', po.id, 'name', po.name) order by po.name)
      from person_organizations(p_name, p_email) po
      where p_organization_id is null or po.id = p_organization_id
    ), '[]'::jsonb),
    'guardians', coalesce((
      select jsonb_agg(jsonb_build_object('person_id', gp.id, 'display_name', gp.display_name, 'email', gp.email))
      from rider_guardians g join persons gp on gp.id = g.guardian_person_id
      where g.minor_person_id = (select id from identity)
    ), '[]'::jsonb),

    -- The identities merged into this person, and the reason given for each.
    'merged', coalesce((
      select jsonb_agg(jsonb_build_object(
        'norm_email', a.norm_email, 'norm_name', a.norm_name, 'reason', a.reason
      ) order by a.norm_name, a.norm_email)
      from person_aliases a
      where a.person_id = (select id from identity)
    ), '[]'::jsonb)
  );
$function$;
