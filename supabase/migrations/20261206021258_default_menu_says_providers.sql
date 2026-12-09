-- The menus a new site starts with (create_default_site) call the
-- self-building providers' pages list "Providers", not "Coaches": it now
-- cascades by provider type (Coaches, Painters, …), so the top level names
-- them all. Sites already made keep whatever their menus say.
CREATE OR REPLACE FUNCTION public.create_default_site(p_user uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_home uuid;
  v_about uuid;
  v_document record;
  v_page pages;
  v_provider uuid;
begin
  if exists (select 1 from pages) then
    raise exception 'The site already has pages. Add more on the Pages screen.' using errcode = '22023';
  end if;

  v_home := (create_page('home', 'Home', 'home', null, null, p_user, 'published')).id;
  update pages set is_home = true where id = v_home;
  v_about := (create_page('about', 'About Us', 'about', null, null, p_user, 'published')).id;
  perform create_page('required-forms', 'Required Forms', 'required-forms', null, null, p_user, 'published');
  perform create_page('book-now', 'Book Now', 'book-now', null, null, p_user, 'published');

  -- A page for each of the site's documents (the policies), showing it.
  for v_document in
    select slug, name from form_templates where placement = 'page' and active order by position, name
  loop
    v_page := create_page(free_page_slug(v_document.slug, 'page'), v_document.name, 'document', null, null, p_user, 'draft');
    update page_sections ps set settings = jsonb_build_object('document', v_document.slug)
      from section_templates st
     where st.key = ps.section_template_key and st.kind = 'document' and ps.page_id = v_page.id;
    update pages set status = 'published' where id = v_page.id;
  end loop;

  for v_provider in select id from providers order by name loop
    perform create_provider_page(v_provider);
  end loop;

  -- The menus, unless they have been set up already.
  if not exists (select 1 from navigation_items where menu = 'header') then
    perform save_menu('header', jsonb_build_array(
      jsonb_build_object('label', 'Providers', 'target', 'provider_pages'),
      jsonb_build_object('label', 'About Us', 'target', 'page', 'target_page_id', v_about),
      jsonb_build_object('label', 'Events', 'target', 'events'),
      jsonb_build_object('label', 'Forms', 'target', 'required_forms'),
      jsonb_build_object('label', 'Book Now', 'target', 'booking', 'booking_page_key', 'menu', 'style', 'button')
    ));
  end if;
  if not exists (select 1 from navigation_items where menu = 'footer') then
    perform save_menu('footer', jsonb_build_array(
      jsonb_build_object('label', 'Home', 'target', 'page', 'target_page_id', v_home),
      jsonb_build_object('label', 'Book Now', 'target', 'booking', 'booking_page_key', 'footer'),
      jsonb_build_object('label', 'About Us', 'target', 'page', 'target_page_id', v_about),
      jsonb_build_object('label', 'Forms', 'target', 'required_forms'),
      jsonb_build_object('label', 'Policies', 'target', 'document_pages')
    ));
  end if;
end;
$function$

;
