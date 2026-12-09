-- The wording of the required forms moves into the database, one version at a
-- time, so an org admin can edit it without a deploy.
--
-- Until now the waiver and consent text were constants in the frontend, with a
-- hand-synced copy in supabase/functions/_shared/legalText for the archival
-- PDF. Every organization's riders were shown that one text — which names
-- Dirt Craft MTB — even when signing another organization's form type.
--
-- Three pieces:
--
--   form_templates  One row per required form, written with <<org name>>
--                   where the organization's name goes. It is what a new
--                   organization's forms are generated from, and what an org
--                   admin can start a rewrite from. Site admins edit it.
--
--   form_versions   What an organization's riders actually sign. Immutable:
--                   changing the wording publishes the next version, and the
--                   highest version of a form type is the current one. A
--                   version that has been signed must go on saying exactly
--                   what it said when it was signed, so nothing here is ever
--                   edited in place.
--
--   form_submissions.form_version_id
--                   Which version a signature was given against. Required
--                   for every new app submission, and it must be the current
--                   version: nobody signs a document that has already been
--                   replaced. Legacy rows carry legacy_form_text_id instead,
--                   and rows signed before this migration keep a null — their
--                   archived PDF is the record of what they were shown.
--
-- Sections are jsonb: an array of { heading, body }, where heading is a
-- string or null and body is an array whose entries are either a paragraph
-- (a string) or a bulleted list (an array of strings). That is the shape the
-- old WAIVER_SECTIONS had, minus its "__LIST__a|b" string encoding.

-- ─────────────────────────────────────────────
-- Shape of the text
-- ─────────────────────────────────────────────

create or replace function form_sections_are_valid(p_sections jsonb)
returns boolean
language plpgsql
immutable
as $$
declare
  s jsonb;
  b jsonb;
  item jsonb;
begin
  if jsonb_typeof(p_sections) is distinct from 'array' or jsonb_array_length(p_sections) = 0 then
    return false;
  end if;
  for s in select value from jsonb_array_elements(p_sections) loop
    if jsonb_typeof(s) <> 'object' then return false; end if;
    if exists (select 1 from jsonb_object_keys(s) k where k not in ('heading', 'body')) then return false; end if;
    if coalesce(jsonb_typeof(s -> 'heading'), 'null') <> 'null'
       and not (jsonb_typeof(s -> 'heading') = 'string' and btrim(s ->> 'heading') <> '') then
      return false;
    end if;
    if jsonb_typeof(s -> 'body') is distinct from 'array' or jsonb_array_length(s -> 'body') = 0 then
      return false;
    end if;
    for b in select value from jsonb_array_elements(s -> 'body') loop
      if jsonb_typeof(b) = 'string' then
        if btrim(b #>> '{}') = '' then return false; end if;
      elsif jsonb_typeof(b) = 'array' then
        if jsonb_array_length(b) = 0 then return false; end if;
        for item in select value from jsonb_array_elements(b) loop
          if jsonb_typeof(item) <> 'string' or btrim(item #>> '{}') = '' then return false; end if;
        end loop;
      else
        return false;
      end if;
    end loop;
  end loop;
  return true;
end;
$$;

create or replace function is_required_form_slug(p_slug text)
returns boolean
language sql
immutable
as $$
  select exists (select 1 from required_form_types() r where r.slug = p_slug);
$$;

-- ─────────────────────────────────────────────
-- Templates
-- ─────────────────────────────────────────────

create table form_templates (
  slug            text primary key check (is_required_form_slug(slug)),
  title           text not null check (btrim(title) <> ''),
  subtitle        text check (subtitle is null or btrim(subtitle) <> ''),
  sections        jsonb not null check (form_sections_are_valid(sections)),
  agreement_label text not null check (btrim(agreement_label) <> ''),
  updated_at      timestamptz not null default now(),
  updated_by      uuid references auth.users(id) on delete set null
);

comment on table form_templates is
  'The starting text of each required form, with <<org name>> where the '
  'organization''s name goes. New organizations'' forms are generated from it.';
comment on column form_templates.agreement_label is
  'What the signer affirms: the waiver''s acknowledgment checkbox, or the '
  'consent form''s approve/decline question.';

alter table form_templates enable row level security;
grant select, insert, update, delete on form_templates to service_role;

-- Put an organization's name into template text. The jsonb form substitutes
-- the JSON-escaped name, so a name with a quote or backslash in it cannot
-- break the document.
create or replace function fill_org_name(p_text text, p_org_name text)
returns text
language sql
immutable
as $$
  select replace(p_text, '<<org name>>', p_org_name);
$$;

create or replace function fill_org_name(p_sections jsonb, p_org_name text)
returns jsonb
language sql
immutable
as $$
  select replace(p_sections::text, '<<org name>>', substr(to_jsonb(p_org_name)::text, 2,
                 length(to_jsonb(p_org_name)::text) - 2))::jsonb;
$$;

-- The text every form showed before this migration, with Dirt Craft MTB's
-- name (its only 19 occurrences) replaced by the placeholder. Filled with
-- "Dirt Craft MTB" it reproduces the old constants exactly.
insert into form_templates (slug, title, subtitle, sections, agreement_label) values
(
  'waiver',
  'Liability Waiver & Release of Claims',
  'ASSUMPTION OF RISK, RELEASE OF LIABILITY, AND INDEMNITY AGREEMENT',
  $tpl$[
  {
    "heading": null,
    "body": [
      "PLEASE READ CAREFULLY – THIS IS A LEGALLY BINDING AGREEMENT By signing this document or participating in any <<org name>> activities, you acknowledge and agree to the following terms:"
    ]
  },
  {
    "heading": "1. ACKNOWLEDGMENT OF RISK",
    "body": [
      "I understand and acknowledge that mountain biking is an inherently dangerous sport that involves risks of serious injury, permanent disability, paralysis, and even death. Risks include, but are not limited to:",
      [
        "Falls, crashes, and collisions with objects, other riders, or natural terrain",
        "Equipment failure, including but not limited to bikes, helmets, and protective gear",
        "Exposure to harsh environmental conditions such as heat, cold, wind, rain, or wildlife encounters",
        "Terrain hazards, including loose rocks, roots, drop-offs, jumps, and other unpredictable obstacles",
        "My own physical condition, medical limitations, and ability to participate safely"
      ],
      "I acknowledge that these risks are a natural part of the sport and that <<org name>> cannot eliminate them."
    ]
  },
  {
    "heading": "2. RELEASE OF LIABILITY & WAIVER OF CLAIMS",
    "body": [
      "To the fullest extent permitted by law, I, on behalf of myself, my heirs, assigns, personal representatives, and next of kin, hereby voluntarily waive, release, and discharge <<org name>>, its owners, officers, employees, instructors, agents, representatives, volunteers, and affiliates (collectively, \"Released Parties\") from any and all liability, claims, demands, actions, or causes of action for injuries, damages, or losses, including but not limited to those resulting from:",
      [
        "Personal injury, illness, disability, or death",
        "Property damage or loss",
        "Negligence (except gross negligence) of the Released Parties"
      ],
      "I understand that this waiver includes, but is not limited to, any claims arising from ordinary negligence, improper instruction, failure to warn, unsafe conditions, or lack of protective gear."
    ]
  },
  {
    "heading": "3. ASSUMPTION OF RESPONSIBILITY",
    "body": [
      "I accept full responsibility for:",
      [
        "My own safety and actions while participating in any <<org name>> activity",
        "Ensuring my bike and gear are in safe working condition",
        "Wearing appropriate protective equipment, including but not limited to a helmet",
        "Following all instructions given by <<org name>> instructors and adhering to safety guidelines"
      ],
      "I understand that my failure to follow safety recommendations may increase my risk of injury or harm."
    ]
  },
  {
    "heading": "4. INDEMNIFICATION",
    "body": [
      "I agree to indemnify, defend, and hold harmless <<org name>> and all Released Parties from any claims, damages, legal fees, or liabilities arising out of my participation, whether caused by my own actions, the actions of others, or any conditions of the course or environment."
    ]
  },
  {
    "heading": "5. MEDICAL TREATMENT & INSURANCE",
    "body": [
      "I understand that <<org name>> does not provide medical coverage or insurance. I certify that I have adequate medical insurance or the means to cover medical expenses in case of injury. I also authorize <<org name>> to obtain emergency medical treatment on my behalf if needed, understanding that I am financially responsible for any associated costs."
    ]
  },
  {
    "heading": "6. LEGAL AGREEMENT & SEVERABILITY",
    "body": [
      "I understand that this agreement is legally binding and applies to all present and future participation in <<org name>> activities. If any provision of this waiver is found to be invalid or unenforceable, the remaining provisions shall remain in full force and effect."
    ]
  },
  {
    "heading": "7. PARTICIPANT'S CERTIFICATION",
    "body": [
      "I acknowledge that I have read and understood this agreement. I am voluntarily signing this release and assume all risks associated with mountain biking. I understand that by signing this document, I am giving up legal rights, including the right to sue <<org name>> or seek compensation for injuries."
    ]
  }
]$tpl$,
  'I have read and understand the policy above'
),
(
  'consent',
  'Social Media Consent and Release',
  'PLEASE READ CAREFULLY – THIS IS A LEGALLY BINDING AGREEMENT',
  $tpl$[
  {
    "heading": null,
    "body": [
      "By signing this document or participating in any <<org name>> activities, you acknowledge and agree to the following terms:",
      "I hereby grant permission to <<org name>> to use my photograph(s) and/or video(s) (collectively, \"Media\"), my name and likeness in any official marketing pieces. Marketing pieces include (but are not limited to) news releases, including electronic publications, social media posts, videos, web use, and PowerPoint presentations. I also acknowledge that <<org name>> may choose not to use my Media at this time but may do so at its own discretion at a later date.",
      "I hereby grant to <<org name>> the irrevocable right and permission to edit, alter, copy, publish, distribute and make use of the Media for any lawful purpose. <<org name>> may crop or treat the Media at its sole discretion, and I waive the right to inspect or approve any modifications to the Media either now or in the future. I acknowledge and agree that neither I nor any other person or entity is entitled to any compensation arising from or related to <<org name>>'s use of the Media. I also understand that if my Media is posted on the <<org name>> website or any social media outlets, the Media can be downloaded by any computer user on or off <<org name>> property.",
      "I hereby release and hold harmless <<org name>> from and against any and all claims, causes of action, damages or liability arising from or related to the use of the Media, including, but not limited to, any re-use, distortion, blurring, alteration, optical illusion or use in composite form, either intentionally or otherwise, that may occur or be produced in production of the finished product.",
      "I have read this release before signing below, and I fully understand the contents, meaning and impact of this release. I understand that I am free to address any specific questions regarding this release prior to signing, and I agree that my failure to do so will be interpreted as a free and knowledgeable acceptance of the terms of this release."
    ]
  }
]$tpl$,
  'Social Media Consent and Release (approval is NOT required to attend lessons)'
);

-- ─────────────────────────────────────────────
-- Versions
-- ─────────────────────────────────────────────

create table form_versions (
  id              uuid primary key default gen_random_uuid(),
  form_type_id    uuid not null references form_types(id),
  version         int not null check (version > 0),
  title           text not null check (btrim(title) <> ''),
  subtitle        text check (subtitle is null or btrim(subtitle) <> ''),
  sections        jsonb not null check (form_sections_are_valid(sections)),
  agreement_label text not null check (btrim(agreement_label) <> ''),
  created_at      timestamptz not null default now(),
  -- Null for versions generated from a template rather than written by a
  -- person.
  created_by      uuid references auth.users(id) on delete set null,
  unique (form_type_id, version),
  -- For form_submissions' composite key: a signature's version must be a
  -- version of the form type it was signed under.
  unique (id, form_type_id)
);

comment on table form_versions is
  'The published wording of an organization''s required form. Immutable; the '
  'highest version of a form type is the current one.';

alter table form_versions enable row level security;
grant select, insert, update, delete on form_versions to service_role;

create or replace function forbid_form_version_changes()
returns trigger
language plpgsql
as $$
begin
  -- The one change allowed: created_by going null when its account is
  -- deleted (on delete set null is an UPDATE). The text never changes.
  if tg_op = 'UPDATE'
     and new.created_by is null
     and (new.id, new.form_type_id, new.version, new.title, new.subtitle, new.sections,
          new.agreement_label, new.created_at)
         is not distinct from
         (old.id, old.form_type_id, old.version, old.title, old.subtitle, old.sections,
          old.agreement_label, old.created_at) then
    return new;
  end if;
  raise exception 'a published form version cannot be changed or removed; publish a new version instead';
end;
$$;

create trigger form_versions_are_immutable
  before update or delete on form_versions
  for each row execute function forbid_form_version_changes();

-- Publish the next version of a form type. Locks the form type so two
-- publishes at once get consecutive numbers instead of a unique violation.
create or replace function publish_form_version(
  p_form_type_id uuid,
  p_title text,
  p_subtitle text,
  p_sections jsonb,
  p_agreement_label text,
  p_created_by uuid
)
returns form_versions
language plpgsql
security definer
set search_path = public
as $$
declare
  published form_versions;
begin
  perform 1 from form_types where id = p_form_type_id for update;
  if not found then
    raise exception 'form type % not found', p_form_type_id;
  end if;

  insert into form_versions (form_type_id, version, title, subtitle, sections, agreement_label, created_by)
  values (
    p_form_type_id,
    coalesce((select max(version) from form_versions where form_type_id = p_form_type_id), 0) + 1,
    btrim(p_title),
    nullif(btrim(p_subtitle), ''),
    p_sections,
    btrim(p_agreement_label),
    p_created_by
  )
  returning * into published;
  return published;
end;
$$;

revoke execute on function publish_form_version(uuid, text, text, jsonb, text, uuid) from public, anon, authenticated;
grant execute on function publish_form_version(uuid, text, text, jsonb, text, uuid) to service_role;

-- The current text of every organization's forms, for the public forms page.
-- DISTINCT ON makes the view read-only by construction.
create view current_form_texts as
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
         fv.created_at as published_at
    from form_versions fv
    join form_types ft on ft.id = fv.form_type_id
   where ft.organization_id is not null
   order by fv.form_type_id, fv.version desc;

grant select on current_form_texts to anon, authenticated, service_role;

-- ─────────────────────────────────────────────
-- Organizations get their forms written, not just typed
-- ─────────────────────────────────────────────
-- As in 20260920210000_forms_belong_to_an_organization, plus: any of the
-- organization's form types with no version yet gets version 1 from its
-- template, in the organization's name.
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

  select name into org_name from organizations where id = p_organization_id;

  for f in
    select ft.id as form_type_id, t.*
      from form_types ft
      join form_templates t on t.slug = ft.slug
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

-- ─────────────────────────────────────────────
-- A signature names the version it was given against
-- ─────────────────────────────────────────────

alter table form_submissions
  add column form_version_id uuid,
  add constraint form_submissions_form_version_fkey
    foreign key (form_version_id, form_type_id) references form_versions (id, form_type_id);

comment on column form_submissions.form_version_id is
  'The version of the form''s text that was signed. Required for app '
  'submissions from 20260926163921 on; null on legacy rows (see '
  'legacy_form_text_id) and on earlier rows, whose archived PDF is the record.';

create index idx_form_submissions_form_version on form_submissions (form_version_id);

create or replace function require_current_form_version()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- Legacy imports record their text through legacy_form_text_id.
  if new.legacy_source is not null then
    return new;
  end if;
  if new.form_version_id is null then
    raise exception 'a form submission must record which version of the form was signed';
  end if;
  if new.form_version_id is distinct from (
    select id from form_versions
     where form_type_id = new.form_type_id
     order by version desc
     limit 1
  ) then
    raise exception 'form version % is not the current version of this form', new.form_version_id;
  end if;
  return new;
end;
$$;

create trigger form_submissions_sign_the_current_version
  before insert on form_submissions
  for each row execute function require_current_form_version();

-- Existing organizations get their version 1 now.
do $$
declare org uuid;
begin
  for org in select id from organizations order by created_at, id loop
    perform provide_organization_forms(org);
  end loop;
end;
$$;
