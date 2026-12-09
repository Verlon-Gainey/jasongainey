-- Admin audit log: logins, completed purchases, emails sent, and config
-- changes made through the admin pages, shown at /admin/audit-log.
--
-- Entries are written only server-side — by the login trigger and the
-- check-payment settings function below (SECURITY DEFINER), and by the
-- Edge Functions using the service role — never from the browser: there
-- are no insert/update/delete policies, so the log can't be edited or
-- forged by clients. Only admins can read it.

create table audit_log (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  event_type text not null check (event_type in ('login', 'purchase', 'email', 'config_change')),
  -- Who did it (or, for emails, who it was sent to). actor_user_id is null
  -- for guest purchases and emails; role is the role at the time.
  actor_user_id uuid references auth.users(id) on delete set null,
  actor_role text check (actor_role in ('admin', 'coach', 'customer')),
  actor_name text,
  actor_email text,
  summary text not null,
  -- Event-specific facts (e.g. service and rider count, email type and
  -- delivery status, changed fields with old and new values).
  details jsonb not null default '{}'::jsonb,
  order_id uuid references orders(id) on delete set null
);

create index audit_log_recent_idx on audit_log (id desc);
create index audit_log_type_recent_idx on audit_log (event_type, id desc);

alter table audit_log enable row level security;

create policy "admins read audit_log" on audit_log
  for select using (exists (select 1 from profiles where id = auth.uid() and role = 'admin'));

-- ─────────────────────────────────────────────
-- LOGINS
-- Every sign-in (password, magic link, Google) creates an auth.sessions
-- row; token refreshes don't, so this records exactly one entry per login.
-- Same pattern as handle_new_user's trigger on auth.users (migration 0010).
-- Wrapped so a logging failure can never block the sign-in itself.
-- ─────────────────────────────────────────────
create or replace function log_auth_session_login()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_profile profiles%rowtype;
  v_email text;
  v_provider text;
begin
  begin
    select * into v_profile from profiles where id = new.user_id;
    select email, raw_app_meta_data ->> 'provider' into v_email, v_provider from auth.users where id = new.user_id;

    insert into audit_log (event_type, actor_user_id, actor_role, actor_name, actor_email, summary, details)
    values (
      'login',
      new.user_id,
      coalesce(v_profile.role, 'customer'),
      v_profile.name,
      coalesce(v_profile.email, v_email),
      initcap(coalesce(v_profile.role, 'customer')) || ' signed in: ' || coalesce(v_profile.name, v_profile.email, v_email, 'unknown user'),
      jsonb_build_object(
        'provider', v_provider,
        'ip', host(new.ip),
        'user_agent', new.user_agent,
        'session_id', new.id
      )
    );
  exception when others then
    raise warning 'audit log: could not record login for user %: %', new.user_id, sqlerrm;
  end;
  return new;
end;
$$;

drop trigger if exists on_auth_session_created on auth.sessions;
create trigger on_auth_session_created
  after insert on auth.sessions
  for each row execute function log_auth_session_login();

-- ─────────────────────────────────────────────
-- CONFIG CHANGES: check payment settings
-- Same behavior as migration 0013's version, now also recording what
-- changed (lessons and buyer rules, before and after) in the same
-- transaction as the save. Nothing is logged when a save changes nothing.
-- ─────────────────────────────────────────────
create or replace function set_check_payment_settings(p_service_ids uuid[], p_buyers jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor profiles%rowtype;
  v_before_services jsonb;
  v_after_services jsonb;
  v_before_buyers jsonb;
  v_after_buyers jsonb;
  v_changes jsonb := '[]'::jsonb;
begin
  select * into v_actor from profiles where id = auth.uid() and role = 'admin';
  if not found then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(s.name order by s.name), '[]'::jsonb) into v_before_services
  from check_payment_services c join services s on s.id = c.service_id;
  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'email', email, 'note', note) order by name, email, note), '[]'::jsonb)
  into v_before_buyers from check_payment_buyers;

  delete from check_payment_services where true;
  insert into check_payment_services (service_id)
  select distinct unnest(coalesce(p_service_ids, '{}'::uuid[]));

  delete from check_payment_buyers where true;
  insert into check_payment_buyers (name, email, note)
  select nullif(trim(b ->> 'name'), ''), nullif(trim(b ->> 'email'), ''), nullif(trim(b ->> 'note'), '')
  from jsonb_array_elements(coalesce(p_buyers, '[]'::jsonb)) as b
  -- A blank entry can't match anyone; skip it rather than failing the
  -- whole save on the name-or-email constraint.
  where nullif(trim(b ->> 'name'), '') is not null or nullif(trim(b ->> 'email'), '') is not null;

  select coalesce(jsonb_agg(s.name order by s.name), '[]'::jsonb) into v_after_services
  from check_payment_services c join services s on s.id = c.service_id;
  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'email', email, 'note', note) order by name, email, note), '[]'::jsonb)
  into v_after_buyers from check_payment_buyers;

  if v_before_services is distinct from v_after_services then
    v_changes := v_changes || jsonb_build_array(jsonb_build_object(
      'field', 'Lessons allowing check payment', 'from', v_before_services, 'to', v_after_services));
  end if;
  if v_before_buyers is distinct from v_after_buyers then
    v_changes := v_changes || jsonb_build_array(jsonb_build_object(
      'field', 'Buyers allowing check payment', 'from', v_before_buyers, 'to', v_after_buyers));
  end if;

  if jsonb_array_length(v_changes) > 0 then
    insert into audit_log (event_type, actor_user_id, actor_role, actor_name, actor_email, summary, details)
    values (
      'config_change',
      v_actor.id,
      v_actor.role,
      v_actor.name,
      v_actor.email,
      format('Check payment settings updated: %s lesson(s), %s buyer rule(s)',
        jsonb_array_length(v_after_services), jsonb_array_length(v_after_buyers)),
      jsonb_build_object('area', 'check_payments', 'changes', v_changes)
    );
  end if;
end;
$$;

revoke execute on function set_check_payment_settings(uuid[], jsonb) from public, anon;
grant execute on function set_check_payment_settings(uuid[], jsonb) to authenticated;
