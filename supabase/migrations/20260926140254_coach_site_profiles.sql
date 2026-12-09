-- Coaches on the public site, and an Active switch for organizations.
--
-- Every active coach of an active organization is on the public site: a card
-- on About Us, an entry in the header's Coaches menu, and a page at
-- /coaches/<slug>. Until someone writes that coach's page in code
-- (src/lib/coaches.ts) the card and the page say "Coming Soon".
--
-- organizations.active works like coaches.active one level up: switching an
-- organization off takes all its coaches off the booking page and the site,
-- whatever each coach's own setting; switched on, each coach's own Active
-- decides. Neither touches staff logins or org admin rights.

alter table organizations add column active boolean not null default true;

-- ─────────────────────────────────────────────
-- A web address for every coach
-- ─────────────────────────────────────────────
-- Lowercase words joined by hyphens, unique. Made from the name when none is
-- given (jane-doe, then jane-doe-2…), so a coach added any way at all — the
-- admin page, a seed — has one; an admin can change it.

alter table coaches
  add column slug text,
  add constraint coaches_slug_key unique (slug),
  add constraint coaches_slug_format check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$');

create function set_coach_slug() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_base text;
  v_slug text;
  v_n int := 1;
begin
  if new.slug is not null then
    return new;
  end if;
  v_base := coalesce(nullif(trim(both '-' from regexp_replace(lower(new.name), '[^a-z0-9]+', '-', 'g')), ''), 'coach');
  v_slug := v_base;
  while exists (select 1 from coaches where slug = v_slug and id <> new.id) loop
    v_n := v_n + 1;
    v_slug := v_base || '-' || v_n;
  end loop;
  new.slug := v_slug;
  return new;
end;
$$;

-- On update only when slug is being set, so clearing it makes a fresh one
-- and nothing else about a coach moves their address.
create trigger trg_set_coach_slug
  before insert or update of slug on coaches
  for each row execute function set_coach_slug();

-- Existing coaches: Jason keeps the address his page was built for; anyone
-- else gets one from their name, one statement each so each sees the last.
update coaches set slug = 'jason-gainey' where id = 'd6566e81-baf4-4d10-ad70-3e85b43ceff7';
do $$
declare
  r record;
begin
  for r in select id from coaches where slug is null order by created_at, id loop
    update coaches set slug = null where id = r.id;
  end loop;
end;
$$;

alter table coaches alter column slug set not null;

-- ─────────────────────────────────────────────
-- What the public sees
-- ─────────────────────────────────────────────
-- active is now the coach's own setting AND their organization's, so the
-- booking page and the site both drop every coach of a switched-off
-- organization. A column's expression can change under create or replace;
-- slug is new, so it goes at the end. The join also makes the view
-- non-updatable; its grants (select only, from
-- 20260924155527_explicit_table_grants) carry over.
create or replace view coaches_public as
select c.id, c.name, c.timezone, c.organization_id, c.active and coalesce(o.active, true) as active, c.slug
from coaches c
left join organizations o on o.id = c.organization_id;
