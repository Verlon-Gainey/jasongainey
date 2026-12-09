-- set_provider_slug (migration providers_in_several_organizations) checks a
-- web address against every other person's records. An insert that will hit
-- ON CONFLICT (id) DO NOTHING — re-running the seeds — still runs BEFORE
-- INSERT triggers first, with a fresh person_id, so the existing record with
-- the same id — or that person's other records — looked like another person
-- using the address, and the insert failed instead of being skipped. So the
-- person is the existing record's, when the id is already taken.
create or replace function set_provider_slug()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_base text;
  v_slug text;
  v_n int := 1;
  v_person uuid := coalesce((select person_id from providers where id = new.id), new.person_id);
begin
  if new.slug is null then
    v_base := coalesce(nullif(trim(both '-' from regexp_replace(lower(new.name), '[^a-z0-9]+', '-', 'g')), ''), 'provider');
    v_slug := v_base;
    while exists (select 1 from providers where slug = v_slug and person_id <> v_person and id <> new.id) loop
      v_n := v_n + 1;
      v_slug := v_base || '-' || v_n;
    end loop;
    new.slug := v_slug;
  elsif exists (select 1 from providers where slug = new.slug and person_id <> v_person and id <> new.id) then
    raise exception 'Another provider already uses the web address "%".', new.slug
      using errcode = '23505', constraint = 'providers_slug_key';
  end if;
  return new;
end;
$$;
