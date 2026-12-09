-- Each organization's landing page: one of its own website pages, chosen on
-- the Pages screen ("Make this <organization>'s page"), which the
-- Organizations menu opens. An organization without one, or whose page is
-- unpublished, still gets Buy Now with only its services (migration buy_now).
--
-- Like the home page, it's a flag on the page, at most one per organization,
-- and only on a page the organization owns that isn't a provider's page.

alter table pages add column is_organization_home boolean not null default false;

alter table pages add constraint pages_organization_home_is_organizations
  check (not is_organization_home or (organization_id is not null and provider_id is null));

create unique index pages_one_organization_home on pages (organization_id) where is_organization_home;

-- The Organizations menu: every organization with something to buy (a
-- service one of its active providers provides and it offers) or a
-- published landing page, with that page's address when it has one.
create or replace function site_organizations()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', o.id,
    'name', o.name,
    'page_slug', p.slug
  ) order by o.name), '[]'::jsonb)
    from organizations o
    left join pages p on p.organization_id = o.id and p.is_organization_home and p.status = 'published'
   where o.active
     and (p.id is not null or exists (
       select 1
         from providers pr
         join provider_services ps on ps.provider_id = pr.id
         join organization_services os on os.organization_id = o.id and os.service_id = ps.service_id and os.active
        where pr.organization_id = o.id and pr.active
     ));
$$;

revoke execute on function site_organizations() from public, anon, authenticated;
grant execute on function site_organizations() to anon, authenticated, service_role;

-- The section that holds a Buy Now button.
update section_templates set name = 'Buy Now' where key = 'book-now' and name = 'Book Now';
