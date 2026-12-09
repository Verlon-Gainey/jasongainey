-- ─────────────────────────────────────────────
-- ONE PERSON, SEVERAL ORGANIZATIONS
-- A provider record belongs to one organization, and everything that is the
-- organization's business stays on it: provider types held there, services,
-- locations, weekly hours, org admin, commissions, bookings. A person who
-- provides for several organizations (Jason: coach at one, painter at
-- another) has a record in each, sharing a person_id.
--
-- What belongs to the person is kept the same on all of them: name, email,
-- web address (slug), timezone and Google calendar, so one login, one
-- calendar and one public page serve them all. Changing it on one record
-- changes it on the others (keep_person_in_step).
-- ─────────────────────────────────────────────

alter table providers add column person_id uuid not null default gen_random_uuid();
create index providers_person on providers (person_id);

-- One record per organization per person.
alter table providers
  add constraint providers_one_record_per_organization unique (person_id, organization_id);

-- The web address is the person's: records of one person share it, and no
-- one else may use it.
alter table providers drop constraint providers_slug_key;
create index providers_slug on providers (slug);

create or replace function set_provider_slug()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_base text;
  v_slug text;
  v_n int := 1;
begin
  if new.slug is null then
    v_base := coalesce(nullif(trim(both '-' from regexp_replace(lower(new.name), '[^a-z0-9]+', '-', 'g')), ''), 'provider');
    v_slug := v_base;
    while exists (select 1 from providers where slug = v_slug and person_id <> new.person_id) loop
      v_n := v_n + 1;
      v_slug := v_base || '-' || v_n;
    end loop;
    new.slug := v_slug;
  elsif exists (select 1 from providers where slug = new.slug and person_id <> new.person_id) then
    raise exception 'Another provider already uses the web address "%".', new.slug
      using errcode = '23505', constraint = 'providers_slug_key';
  end if;
  return new;
end;
$$;

-- A new record for someone who already has one takes the person's details
-- from it, so it can't start out of step.
create or replace function copy_person_to_new_record()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_person providers;
begin
  select * into v_person from providers where person_id = new.person_id limit 1;
  if v_person.id is not null then
    new.name := v_person.name;
    new.email := v_person.email;
    new.slug := v_person.slug;
    new.timezone := v_person.timezone;
    new.google_calendar_id := v_person.google_calendar_id;
    new.google_calendar_ids_freebusy := v_person.google_calendar_ids_freebusy;
    new.google_refresh_token := v_person.google_refresh_token;
  end if;
  return new;
end;
$$;

revoke execute on function copy_person_to_new_record() from public, anon, authenticated;

-- Runs before the organization-timezone and slug triggers (alphabetical).
create trigger provider_records_copy_their_person
  before insert on providers
  for each row execute function copy_person_to_new_record();

create or replace function keep_person_in_step()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  update providers p
     set name = new.name,
         email = new.email,
         slug = new.slug,
         timezone = new.timezone,
         google_calendar_id = new.google_calendar_id,
         google_calendar_ids_freebusy = new.google_calendar_ids_freebusy,
         google_refresh_token = new.google_refresh_token
   where p.person_id = new.person_id
     and p.id <> new.id
     and (p.name, p.email, p.slug, p.timezone, p.google_calendar_id, p.google_calendar_ids_freebusy, p.google_refresh_token)
         is distinct from
         (new.name, new.email, new.slug, new.timezone, new.google_calendar_id, new.google_calendar_ids_freebusy, new.google_refresh_token);
  return null;
end;
$$;

revoke execute on function keep_person_in_step() from public, anon, authenticated;

create trigger trg_providers_keep_person_in_step
  after update of name, email, slug, timezone, google_calendar_id, google_calendar_ids_freebusy, google_refresh_token
  on providers
  for each row execute function keep_person_in_step();

-- A person's records may not be merged or split by editing person_id: a
-- record joins a person only when it is made.
create or replace function person_id_is_fixed()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'A provider record can''t move to another person.' using errcode = '22023';
end;
$$;

revoke execute on function person_id_is_fixed() from public, anon, authenticated;

create trigger trg_providers_person_id_fixed
  before update of person_id on providers
  for each row when (new.person_id is distinct from old.person_id)
  execute function person_id_is_fixed();

-- ─────────────────────────────────────────────
-- ONE PAGE PER PERSON
-- The page hangs off one of their records. A record that is deleted hands
-- its page, and any login pointing at it, to another of the person's.
-- ─────────────────────────────────────────────
create or replace function create_provider_page(p_provider_id uuid)
returns pages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_provider providers;
  v_template text;
begin
  select * into v_provider from providers where id = p_provider_id;
  if v_provider.id is null or exists (
    select 1 from pages pg join providers p on p.id = pg.provider_id where p.person_id = v_provider.person_id
  ) then
    return null;
  end if;
  v_template := coalesce((provider_primary_type(p_provider_id)).page_template_key, 'provider');
  return create_page(
    free_page_slug(coalesce(v_provider.slug, 'provider'), 'provider'),
    v_provider.name, v_template, v_provider.organization_id, v_provider.id, null, 'published'
  );
end;
$$;

revoke execute on function create_provider_page(uuid) from public, anon, authenticated;
grant execute on function create_provider_page(uuid) to service_role;

create or replace function hand_over_to_other_record()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_other uuid;
begin
  select id into v_other from providers
   where person_id = old.person_id and id <> old.id
   order by active desc, created_at
   limit 1;
  if v_other is not null then
    update pages set provider_id = v_other where provider_id = old.id;
    update profiles set provider_id = v_other where provider_id = old.id;
  end if;
  return old;
end;
$$;

revoke execute on function hand_over_to_other_record() from public, anon, authenticated;

create trigger trg_providers_hand_over_before_delete
  before delete on providers
  for each row execute function hand_over_to_other_record();

-- Deleting a record whose person has another keeps their login a provider
-- login (hand_over_to_other_record moved it); otherwise as before.
create or replace function delete_provider(p_provider_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_provider providers;
  v_bookings int;
begin
  select * into v_provider from providers where id = p_provider_id;
  if v_provider.id is null then
    raise exception 'Provider not found' using errcode = 'P0002';
  end if;

  select count(*) into v_bookings from bookings where provider_id = p_provider_id;

  if v_bookings = 0 then
    if not exists (select 1 from providers where person_id = v_provider.person_id and id <> p_provider_id) then
      update profiles
         set role = case when role = 'provider' then 'customer' else role end,
             provider_id = null
       where provider_id = p_provider_id;
    end if;
    delete from providers where id = p_provider_id;
    return jsonb_build_object('outcome', 'deleted', 'name', v_provider.name, 'bookings', 0);
  end if;

  update providers set active = false, is_org_admin = false where id = p_provider_id;
  return jsonb_build_object('outcome', 'retired', 'name', v_provider.name, 'bookings', v_bookings);
end;
$$;

revoke execute on function delete_provider(uuid) from public, anon, authenticated;
grant execute on function delete_provider(uuid) to service_role;

-- ─────────────────────────────────────────────
-- THE PUBLIC SITE SEES PEOPLE
-- ─────────────────────────────────────────────

-- A person's first type, in type order, among their records' types.
create or replace function person_primary_type(p_person_id uuid)
returns provider_types
language sql
stable
security definer
set search_path = public
as $$
  select t.*
  from providers p
  join provider_positions pp on pp.provider_id = p.id
  join provider_types t on t.id = pp.provider_type_id
  where p.person_id = p_person_id
  order by t.sort_order, t.created_at
  limit 1;
$$;

revoke execute on function person_primary_type(uuid) from public, anon, authenticated;
grant execute on function person_primary_type(uuid) to service_role;

create or replace function provider_primary_type(p_provider_id uuid)
returns provider_types
language sql
stable
security definer
set search_path = public
as $$
  select person_primary_type((select person_id from providers where id = p_provider_id));
$$;

revoke execute on function provider_primary_type(uuid) from public, anon, authenticated;
grant execute on function provider_primary_type(uuid) to service_role;

-- One entry per person seen on the site (an active record in an active
-- organization, holding a type). id is the record their page hangs off, or
-- else their first such record; type_ids and organization_ids cover every
-- record that is seen.
create or replace function site_providers()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with seen as (
    select c.id, c.name, c.slug, c.organization_id, p.person_id, p.created_at
      from providers_public c
      join providers p on p.id = c.id
     where c.active
       and exists (select 1 from provider_positions pp where pp.provider_id = c.id)
  ),
  people as (
    select distinct on (s.person_id) s.person_id, s.id, s.name, s.slug, s.organization_id
      from seen s
      left join pages pg on pg.provider_id = s.id and pg.status = 'published'
     order by s.person_id, (pg.id is null), s.created_at
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'name', c.name,
    'slug', c.slug,
    'organization_id', c.organization_id,
    'organization_ids', (select jsonb_agg(distinct s.organization_id) from seen s where s.person_id = c.person_id),
    'type_ids', (select coalesce(jsonb_agg(distinct pp.provider_type_id), '[]'::jsonb)
                 from seen s join provider_positions pp on pp.provider_id = s.id where s.person_id = c.person_id),
    'path', '/' || (person_primary_type(c.person_id)).slug || '/' || c.slug,
    'has_page', p.id is not null,
    'tagline', p.description,
    'photo_path', coalesce(p.summary_media_path,
      (select ps.media_path from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1)),
    'photo_alt', case when p.summary_media_path is not null then c.name else
      (select ps.media_alt from page_sections ps where ps.page_id = p.id and ps.media_path is not null order by ps.position limit 1) end,
    'intro', coalesce(p.summary_text,
      (select ps.body from page_sections ps join section_templates st on st.key = ps.section_template_key
        where ps.page_id = p.id and st.kind = 'content' and ps.body is not null order by ps.position limit 1))
  ) order by c.name), '[]'::jsonb)
    from people c
    left join pages p on p.provider_id in (select id from providers where person_id = c.person_id) and p.status = 'published';
$$;

revoke execute on function site_providers() from public;
grant execute on function site_providers() to anon, authenticated, service_role;

-- A person's page, at /<type>/<slug> for any type one of their records holds.
create or replace function site_provider_page(p_type_slug text, p_provider_slug text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select page_json(pg.id) || jsonb_build_object(
           'canonical_path', '/' || (person_primary_type(c.person_id)).slug || '/' || c.slug)
    from pages pg
    join providers c on c.id = pg.provider_id
   where c.slug = p_provider_slug
     and pg.status = 'published'
     and exists (
       select 1
         from providers r
         join provider_positions pp on pp.provider_id = r.id
         join provider_types t on t.id = pp.provider_type_id
        where r.person_id = c.person_id and t.slug = p_type_slug
     )
   limit 1;
$$;

revoke execute on function site_provider_page(text, text) from public;
grant execute on function site_provider_page(text, text) to anon, authenticated, service_role;

-- ─────────────────────────────────────────────
-- ONE LOGIN, SEVERAL ORGANIZATIONS
-- profiles.provider_id is the record the login is working as now; a person
-- with several switches between them, and every org-scoped screen follows.
-- ─────────────────────────────────────────────
create or replace function my_provider_records()
returns table (provider_id uuid, organization_id uuid, organization_name text, is_current boolean)
language sql
stable
security definer
set search_path = public
as $$
  select r.id, r.organization_id, o.name, r.id = pr.provider_id
    from profiles pr
    join providers me on me.id = pr.provider_id
    join providers r on r.person_id = me.person_id
    left join organizations o on o.id = r.organization_id
   where pr.id = auth.uid()
   order by o.name;
$$;

revoke execute on function my_provider_records() from public, anon;
grant execute on function my_provider_records() to authenticated, service_role;

create or replace function switch_provider_record(p_provider_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update profiles pr
     set provider_id = p_provider_id
   where pr.id = auth.uid()
     and exists (
       select 1 from providers me join providers r on r.person_id = me.person_id
        where me.id = pr.provider_id and r.id = p_provider_id
     );
  if not found then
    raise exception 'That isn''t one of your organizations.' using errcode = '42501';
  end if;
end;
$$;

revoke execute on function switch_provider_record(uuid) from public, anon;
grant execute on function switch_provider_record(uuid) to authenticated, service_role;

-- ─────────────────────────────────────────────
-- ONE PERSON, ONE PLACE AT A TIME
-- bookings_no_provider_overlap keeps one record's bookings apart; this keeps
-- a person's bookings apart across their records too. The lock on the person
-- stops two organizations booking them for the same time at once.
-- ─────────────────────────────────────────────
create or replace function person_not_double_booked()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_person uuid;
begin
  if new.status not in ('pending_payment', 'confirmed') then
    return new;
  end if;
  select person_id into v_person from providers where id = new.provider_id;
  perform pg_advisory_xact_lock(hashtext('person:' || v_person::text));
  if exists (
    select 1
      from bookings b
      join providers p on p.id = b.provider_id
     where p.person_id = v_person
       and b.provider_id <> new.provider_id
       and b.id <> new.id
       and b.status in ('pending_payment', 'confirmed')
       and tstzrange(b.starts_at, b.ends_at) && tstzrange(new.starts_at, new.ends_at)
  ) then
    raise exception 'The provider is already booked for another organization at that time.'
      using errcode = '23P01';
  end if;
  return new;
end;
$$;

revoke execute on function person_not_double_booked() from public, anon, authenticated;

create trigger trg_bookings_person_not_double_booked
  before insert or update of provider_id, starts_at, ends_at, status on bookings
  for each row execute function person_not_double_booked();
