-- Removes the fixed lesson categories (migration 0018), replaced by
-- lesson_categories, booking page categories and per-category access
-- (migration 0024). Applied separately, after the site stopped using them.

drop function has_custom_category_access();
drop function email_has_custom_category_access(text);
drop function list_custom_category_access();
drop function set_custom_category_access(text[]);
drop table custom_category_access;

alter table services drop column category;
