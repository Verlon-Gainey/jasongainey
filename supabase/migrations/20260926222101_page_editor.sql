-- Saving a page, or a menu, whole.
--
-- The page editor sends a page as it should be — its details, its sections in
-- order and each navigation section's buttons — and save_page makes it so in
-- one transaction: the page's sections are replaced with the ones sent. The
-- navigation rule (migration site_pages) is checked when that transaction
-- commits, against the finished page, so a page is never judged half-saved.
-- save_menu does the same for the header or footer menu.
--
-- Both are called by the manage-pages Edge Function, which decides who may
-- change what; neither is callable from the browser.
--
-- A button's shape:
--   { label, target, target_page_id?, target_route?, target_url?,
--     booking_page_key?, media_path?, style?, items?: [button…] }
-- items only on a 'group'. Unknown keys are ignored.

create or replace function insert_navigation_items(
  p_items jsonb, p_menu text, p_page_section_id uuid, p_parent_id uuid
)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_item jsonb;
  v_position int := 0;
  v_id uuid;
begin
  for v_item in select value from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) loop
    v_position := v_position + 1;
    insert into navigation_items (
      menu, page_section_id, parent_id, position, label, target,
      target_page_id, target_route, target_url, booking_page_key, media_path, style
    ) values (
      p_menu, p_page_section_id, p_parent_id, v_position,
      btrim(v_item ->> 'label'),
      v_item ->> 'target',
      nullif(v_item ->> 'target_page_id', '')::uuid,
      nullif(btrim(v_item ->> 'target_route'), ''),
      nullif(btrim(v_item ->> 'target_url'), ''),
      nullif(v_item ->> 'booking_page_key', ''),
      nullif(v_item ->> 'media_path', ''),
      coalesce(nullif(v_item ->> 'style', ''), 'link')
    )
    returning id into v_id;
    if v_item ->> 'target' = 'group' then
      perform insert_navigation_items(v_item -> 'items', null, null, v_id);
    end if;
  end loop;
end;
$$;

-- p_page: { slug, title, description, sections: [{ section_template_key,
-- title, body, media_path, media_alt, settings, items }] }. Returns the page.
create or replace function save_page(p_page_id uuid, p_page jsonb, p_user uuid)
returns pages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_section jsonb;
  v_position int := 0;
  v_section_id uuid;
  v_page pages;
begin
  update pages
     set slug = btrim(p_page ->> 'slug'),
         title = btrim(p_page ->> 'title'),
         description = nullif(btrim(p_page ->> 'description'), ''),
         updated_at = now(),
         updated_by = p_user
   where id = p_page_id
  returning * into v_page;
  if not found then
    raise exception 'Page not found' using errcode = 'P0002';
  end if;

  delete from page_sections where page_id = p_page_id;

  for v_section in select value from jsonb_array_elements(coalesce(p_page -> 'sections', '[]'::jsonb)) loop
    v_position := v_position + 1;
    insert into page_sections (page_id, position, section_template_key, title, body, media_path, media_alt, settings)
    values (
      p_page_id,
      v_position,
      v_section ->> 'section_template_key',
      nullif(btrim(v_section ->> 'title'), ''),
      nullif(btrim(v_section ->> 'body'), ''),
      nullif(v_section ->> 'media_path', ''),
      nullif(btrim(v_section ->> 'media_alt'), ''),
      coalesce(v_section -> 'settings', '{}'::jsonb)
    )
    returning id into v_section_id;
    perform insert_navigation_items(v_section -> 'items', null, v_section_id, null);
  end loop;

  return v_page;
end;
$$;

create or replace function save_menu(p_menu text, p_items jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_menu not in ('header', 'footer') then
    raise exception 'Unknown menu %', p_menu using errcode = '22023';
  end if;
  delete from navigation_items where menu = p_menu;
  perform insert_navigation_items(p_items, p_menu, null, null);
end;
$$;

-- A new page, with the sections its template starts it with.
create or replace function create_page(
  p_slug text, p_title text, p_page_template_key text, p_organization_id uuid, p_coach_id uuid, p_user uuid
)
returns pages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_page pages;
begin
  insert into pages (slug, title, page_template_key, organization_id, coach_id, updated_by)
  values (btrim(p_slug), btrim(p_title), p_page_template_key, p_organization_id, p_coach_id, p_user)
  returning * into v_page;

  insert into page_sections (page_id, position, section_template_key, title, body, settings)
  select v_page.id, pts.position, pts.section_template_key, pts.title, pts.body, pts.settings
    from page_template_sections pts
   where pts.page_template_key = p_page_template_key;

  return v_page;
end;
$$;

revoke execute on function insert_navigation_items(jsonb, text, uuid, uuid) from public, anon, authenticated;
revoke execute on function save_page(uuid, jsonb, uuid) from public, anon, authenticated;
revoke execute on function save_menu(text, jsonb) from public, anon, authenticated;
revoke execute on function create_page(text, text, text, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function insert_navigation_items(jsonb, text, uuid, uuid) to service_role;
grant execute on function save_page(uuid, jsonb, uuid) to service_role;
grant execute on function save_menu(text, jsonb) to service_role;
grant execute on function create_page(text, text, text, uuid, uuid, uuid) to service_role;
