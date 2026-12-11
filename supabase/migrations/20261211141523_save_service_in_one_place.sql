-- ─────────────────────────────────────────────
-- A SERVICE, SET UP IN ONE PLACE
-- Adding a service used to take three pages: Categories for a new category,
-- Services for the service and the organizations offering it, and each
-- provider's page to say who provides it. save_service does all of it in one
-- transaction, so the Services page can:
--   * make a new category in the service's service category, when one is
--     named (p_new_category: { name, restricted });
--   * save the service, its locations and organizations (save_lesson);
--   * set exactly who provides it (p_provider_ids), when given. A provider
--     who doesn't yet hold the service category's provider type is given it,
--     since trg_provider_services_type_held would otherwise refuse them.
-- p_provider_ids null leaves the providers as they are.
-- ─────────────────────────────────────────────

create or replace function save_service(
  p_lesson jsonb,
  p_location_ids uuid[],
  p_offerings jsonb,
  p_provider_ids uuid[],
  p_new_category jsonb
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lesson jsonb := coalesce(p_lesson, '{}'::jsonb);
  v_id uuid;
  v_type uuid;
  v_category_name text;
  v_service_category uuid;
  v_base text;
  v_slug text;
  v_n int := 1;
  v_category_id uuid;
begin
  if p_new_category is not null then
    v_category_name := nullif(trim(p_new_category ->> 'name'), '');
    v_service_category := nullif(p_new_category ->> 'service_category_id', '')::uuid;
    if v_category_name is null then
      raise exception 'Name the new category' using errcode = '22023';
    end if;
    if not exists (select 1 from service_categories where id = v_service_category) then
      raise exception 'Service category not found' using errcode = 'P0002';
    end if;
    if exists (select 1 from lesson_categories where lower(name) = lower(v_category_name)) then
      raise exception 'Another category is already called %', v_category_name using errcode = '23505';
    end if;

    v_base := coalesce(nullif(trim(both '-' from regexp_replace(lower(v_category_name), '[^a-z0-9]+', '-', 'g')), ''), 'category');
    v_slug := v_base;
    while exists (select 1 from lesson_categories where slug = v_slug) loop
      v_n := v_n + 1;
      v_slug := v_base || '-' || v_n;
    end loop;

    insert into lesson_categories (name, slug, restricted, sort_order, service_category_id)
    values (
      v_category_name,
      v_slug,
      coalesce((p_new_category ->> 'restricted')::boolean, false),
      (select coalesce(max(sort_order), 0) + 1 from lesson_categories),
      v_service_category
    )
    returning id into v_category_id;

    v_lesson := v_lesson || jsonb_build_object('category_id', v_category_id);
  end if;

  v_id := save_lesson(v_lesson, p_location_ids, p_offerings);

  if p_provider_ids is not null then
    v_type := service_provider_type(v_id);

    if exists (select 1 from unnest(p_provider_ids) p(id) where not exists (select 1 from providers where providers.id = p.id)) then
      raise exception 'Provider not found' using errcode = 'P0002';
    end if;

    insert into provider_positions (provider_id, provider_type_id)
    select distinct p, v_type from unnest(p_provider_ids) p
    on conflict do nothing;

    delete from provider_services
    where service_id = v_id and not (provider_id = any (p_provider_ids));

    insert into provider_services (provider_id, service_id)
    select distinct p, v_id from unnest(p_provider_ids) p
    on conflict do nothing;
  end if;

  return v_id;
end;
$$;

revoke execute on function save_service(jsonb, uuid[], jsonb, uuid[], jsonb) from public, anon, authenticated;
grant execute on function save_service(jsonb, uuid[], jsonb, uuid[], jsonb) to service_role;
