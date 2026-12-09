-- Lessons get their own order within their category, set on the Lesson
-- Categories page. Lists show categories by lesson_categories.sort_order, then
-- lessons by this, then by name.
--
-- No grant changes: services is already granted select to anon and
-- authenticated at table level, which covers the new column.

alter table services add column sort_order int not null default 0;

-- Existing lessons keep the order they appeared in before: by name, within
-- each category.
update services s
set sort_order = ranked.position
from (
  select id, row_number() over (partition by category_id order by name, id) as position
  from services
) ranked
where ranked.id = s.id;

-- A new lesson, or one moved to another category, goes to the end of its
-- category, whichever endpoint wrote it.
create or replace function place_lesson_last_in_category()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' or new.category_id is distinct from old.category_id then
    select coalesce(max(sort_order), 0) + 1 into new.sort_order
    from services
    where category_id = new.category_id and id <> new.id;
  end if;
  return new;
end;
$$;

revoke execute on function place_lesson_last_in_category() from public, anon, authenticated;

-- Named to sort after trg_services_default_category (same-event triggers run in
-- name order), so the category is already filled in.
create trigger trg_services_place_last_in_category
  before insert or update of category_id on services
  for each row execute function place_lesson_last_in_category();
