-- Google Calendar sync failures were silent: sync-calendar-event returned an
-- error to whichever function called it, and nothing kept a record. They're
-- now recorded in the audit log as their own event type, so the Audit Log
-- and the Admin and Coach dashboards can show them.
alter table audit_log drop constraint audit_log_event_type_check;
alter table audit_log add constraint audit_log_event_type_check
  check (event_type in ('login', 'purchase', 'email', 'config_change', 'order_change', 'calendar_sync'));
