-- A Buy Now customer is the organization's customer.
--
-- person_organizations is the one definition of who an organization knows
-- (migration scope_people_by_organization). It counted a purchase only
-- through its booking, which was every purchase until services that aren't
-- scheduled (migration unscheduled_purchases): those are bought with no
-- booking, the provider named on the order line instead. So everyone who
-- bought a custom painted helmet was nobody's customer: missing from the
-- organization's Customers page, and from anything else scoped by it.
--
-- Unchanged apart from the new "Bought directly from one of its providers"
-- clause.
CREATE OR REPLACE FUNCTION public.person_organizations(p_name text, p_email text)
 RETURNS TABLE(id uuid, name text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with keys as (select * from person_identity_keys(p_name, p_email))
  select o.id, o.name
    from organizations o
   where
       -- Named on an imported order, as a rider or as its buyer.
       exists (
         select 1 from riders r
         join orders ord on ord.id = r.order_id
         where (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
           and ord.imported_organization_id = o.id
       )
       or exists (
         select 1 from orders ord
         join customers cu on cu.id = ord.customer_id
         where (norm_email(cu.email), norm_person_name(cu.name)) in (select ne, nn from keys)
           and ord.imported_organization_id = o.id
       )
       -- Rode with one of its coaches.
       or exists (
         select 1 from riders r
         join bookings b on b.id = r.booking_id
         join providers c on c.id = b.provider_id
         where (norm_email(r.email), norm_person_name(r.name)) in (select ne, nn from keys)
           and c.organization_id = o.id
       )
       -- Bought from one of its coaches, whoever ended up riding.
       or exists (
         select 1 from orders ord
         join customers cu on cu.id = ord.customer_id
         join order_items oi on oi.order_id = ord.id
         join bookings b on b.order_item_id = oi.id
         join providers c on c.id = b.provider_id
         where (norm_email(cu.email), norm_person_name(cu.name)) in (select ne, nn from keys)
           and c.organization_id = o.id
       )
       -- Bought directly from one of its providers: a purchase with no booking
       -- (a service that isn't scheduled), its provider on the order line.
       or exists (
         select 1 from orders ord
         join customers cu on cu.id = ord.customer_id
         join order_items oi on oi.order_id = ord.id
         join providers p on p.id = oi.provider_id
         where (norm_email(cu.email), norm_person_name(cu.name)) in (select ne, nn from keys)
           and p.organization_id = o.id
       )
       -- Registered for one of its events.
       or exists (
         select 1 from event_registrations er
         join events e on e.id = er.event_id
         where (norm_email(er.email), norm_person_name(er.name)) in (select ne, nn from keys)
           and e.organization_id = o.id
       )
       -- Signed one of its documents — as the rider, or as the parent who
       -- signed for one.
       or exists (
         select 1 from form_submissions fs
         join form_types ft on ft.id = fs.form_type_id
         where ft.organization_id = o.id
           and ((norm_email(fs.rider_email), norm_person_name(fs.rider_name)) in (select ne, nn from keys)
                or (norm_email(fs.parent_email), norm_person_name(fs.parent_name)) in (select ne, nn from keys))
       )
   order by o.name;
$function$;

revoke execute on function person_organizations(text, text) from public, anon, authenticated;
grant execute on function person_organizations(text, text) to service_role;
