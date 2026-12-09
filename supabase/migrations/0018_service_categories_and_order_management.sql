-- Service categories, admin-granted access to custom lessons, and order
-- changes made from the Orders screen.
--
-- Categories: every service belongs to exactly one of riding lessons,
-- coaching lessons or custom. Each Book Now link offers a set of categories
-- (see src/lib/serviceCategories.ts); custom is never offered by default.
--
-- Custom access: an admin grants it per customer email. Anyone signed in
-- with a granted email also sees custom lessons, on top of whatever that
-- page offers. This is enforced by the services read policy, so custom
-- lessons never reach a browser that isn't allowed to see them — signed
-- out visitors can't see them at all.

-- ─────────────────────────────────────────────
-- SERVICE CATEGORIES
-- ─────────────────────────────────────────────
alter table services add column category text not null default 'riding lessons'
  check (category in ('riding lessons', 'coaching lessons', 'custom'));

update services set category = 'coaching lessons' where name ilike 'Coach the Coach%';

-- ─────────────────────────────────────────────
-- CUSTOM LESSON ACCESS
-- Keyed by email rather than account: past buyers exist only as order
-- records, so a grant applies whenever they sign in with that email,
-- including after signing up later.
-- ─────────────────────────────────────────────
create table custom_category_access (
  email text primary key check (email = lower(trim(email)) and email <> ''),
  granted_by uuid references auth.users(id) on delete set null,
  granted_at timestamptz not null default now()
);

alter table custom_category_access enable row level security;

create policy "admins read custom_category_access" on custom_category_access
  for select using (exists (select 1 from profiles where id = auth.uid() and role = 'admin'));

-- Whether the signed-in user may see custom lessons. SECURITY DEFINER so
-- the services policy can check the grant list without exposing it.
create or replace function has_custom_category_access()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from custom_category_access
    where email = lower(trim(coalesce(auth.jwt() ->> 'email', '')))
  )
  or exists (select 1 from profiles where id = auth.uid() and role = 'admin');
$$;

-- Server-side check for create-booking, which runs as the service role and
-- so has no auth.jwt() of the buyer.
create or replace function email_has_custom_category_access(p_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from custom_category_access where email = lower(trim(coalesce(p_email, ''))));
$$;

revoke execute on function email_has_custom_category_access(text) from public, anon, authenticated;
grant execute on function email_has_custom_category_access(text) to service_role;

drop policy "public read services" on services;
create policy "public read services" on services
  for select using (active = true and (category <> 'custom' or has_custom_category_access()));

-- Everyone who could be granted access: past buyers and account holders,
-- one row per email, with the most recent name we have for them.
create or replace function list_custom_category_access()
returns table (email text, name text, has_account boolean, allowed boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'admin') then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  return query
  with people as (
    select lower(trim(c.email)) as email, c.name, c.created_at as seen_at, false as has_account
    from customers c
    where coalesce(trim(c.email), '') <> ''
    union all
    select lower(trim(p.email)), p.name, p.created_at, true
    from profiles p
    where p.role = 'customer' and coalesce(trim(p.email), '') <> ''
    union all
    select a.email, null, a.granted_at, false
    from custom_category_access a
  )
  select
    people.email,
    (array_agg(people.name order by people.seen_at desc) filter (where coalesce(trim(people.name), '') <> ''))[1],
    bool_or(people.has_account),
    exists (select 1 from custom_category_access a where a.email = people.email)
  from people
  group by people.email
  order by 2 nulls last, 1;
end;
$$;

revoke execute on function list_custom_category_access() from public, anon;
grant execute on function list_custom_category_access() to authenticated;

-- Replaces the whole grant list and records what changed in the audit log,
-- same pattern as set_check_payment_settings (migration 0014).
create or replace function set_custom_category_access(p_emails text[])
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor profiles%rowtype;
  v_before text[];
  v_after text[];
  v_added jsonb;
  v_removed jsonb;
begin
  select * into v_actor from profiles where id = auth.uid() and role = 'admin';
  if not found then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  select coalesce(array_agg(email order by email), '{}') into v_before from custom_category_access;

  delete from custom_category_access
  where email <> all (select lower(trim(e)) from unnest(coalesce(p_emails, '{}')) as e);

  insert into custom_category_access (email, granted_by)
  select distinct lower(trim(e)), v_actor.id
  from unnest(coalesce(p_emails, '{}')) as e
  where coalesce(trim(e), '') <> ''
  on conflict (email) do nothing;

  select coalesce(array_agg(email order by email), '{}') into v_after from custom_category_access;

  select coalesce(jsonb_agg(e order by e), '[]'::jsonb) into v_added
  from unnest(v_after) as e where e <> all (v_before);
  select coalesce(jsonb_agg(e order by e), '[]'::jsonb) into v_removed
  from unnest(v_before) as e where e <> all (v_after);

  if jsonb_array_length(v_added) > 0 or jsonb_array_length(v_removed) > 0 then
    insert into audit_log (event_type, actor_user_id, actor_role, actor_name, actor_email, summary, details)
    values (
      'config_change',
      v_actor.id,
      v_actor.role,
      v_actor.name,
      v_actor.email,
      format('Custom lesson access updated: %s allowed', coalesce(array_length(v_after, 1), 0)),
      jsonb_build_object(
        'area', 'custom_category_access',
        'changes', jsonb_build_array(jsonb_build_object('field', 'Customers allowed to see custom lessons', 'from', to_jsonb(v_before), 'to', to_jsonb(v_after))),
        'added', v_added,
        'removed', v_removed
      )
    );
  end if;
end;
$$;

revoke execute on function set_custom_category_access(text[]) from public, anon;
grant execute on function set_custom_category_access(text[]) to authenticated;

-- ─────────────────────────────────────────────
-- ORDER CHANGES
-- Coach and admin edits and cancellations from the Orders screen are
-- recorded in the audit log as their own event type.
-- ─────────────────────────────────────────────
alter table audit_log drop constraint audit_log_event_type_check;
alter table audit_log add constraint audit_log_event_type_check
  check (event_type in ('login', 'purchase', 'email', 'config_change', 'order_change'));

-- ─────────────────────────────────────────────
-- RESCHEDULING
-- Coaches and admins reschedule with the same availability rules customers
-- book with. The booking being moved must not count against its own new
-- time (its day's location lock, adjacency block and conflicts), so the
-- lock lookup can leave one booking out.
-- ─────────────────────────────────────────────
drop function get_locked_location(uuid, date);
create or replace function get_locked_location(p_coach_id uuid, p_date date, p_exclude_booking_id uuid default null)
returns uuid as $$
  select location_id from bookings
  where coach_id = p_coach_id
    and status = 'confirmed'
    and starts_at::date = p_date
    and (p_exclude_booking_id is null or id <> p_exclude_booking_id)
  limit 1;
$$ language sql stable;
