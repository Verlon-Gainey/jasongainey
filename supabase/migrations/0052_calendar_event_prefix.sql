-- Calendar Event Prefix: an optional string put in front of every Google
-- Calendar event title an organization's bookings create.
--
-- It exists so a non-production environment can mark its calendar events as
-- test data — set it to 'TEST:' and a coach sees "TEST: MTB Private Lesson
-- — Port Gamble" rather than something indistinguishable from a real
-- appointment on their own calendar.
--
-- Deliberately NOT seeded for production: it is set in seeds/nonprod, and
-- in the current production deployment by hand, because production today is
-- still a pre-launch environment. When production is rebuilt for real it
-- must come up with this null, so the column defaults to null and no
-- migration backfills it.
--
-- Null means no prefix, which is the behaviour every environment had before
-- this column existed.

alter table organizations add column calendar_event_prefix text
  check (calendar_event_prefix is null
         or (trim(calendar_event_prefix) <> '' and char_length(calendar_event_prefix) <= 40));

comment on column organizations.calendar_event_prefix is
  'Optional prefix for Google Calendar event titles, e.g. ''TEST:''. Null means none. Not seeded for production by design - see supabase/seeds/production/README.md.';
