-- Closes a real gap that's existed since profiles was first added: NOTHING
-- automatically creates a profiles row when someone signs up. Every
-- admin/coach account so far required a manual SQL insert (see the
-- bootstrapping instructions elsewhere in this README) — workable for a
-- handful of staff accounts, completely unworkable for real customer
-- self-signup. This is the standard, Supabase-documented pattern: a
-- trigger on auth.users that creates the matching profiles row
-- automatically, defaulting to role = 'customer'.
--
-- Admin/coach accounts still need the manual role upgrade afterward (this
-- trigger only ever creates 'customer' rows) — that part doesn't change.

create or replace function handle_new_user()
returns trigger
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, role, name, email)
  values (
    new.id,
    'customer',
    new.raw_user_meta_data->>'full_name',
    new.email
  )
  on conflict (id) do nothing;
  return new;
end;
$$ language plpgsql;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();
