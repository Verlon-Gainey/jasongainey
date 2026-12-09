-- A log of every call the app makes to QuickBooks and every sync failure, kept
-- a year, so a problem can be traced and shared with Intuit support. Each
-- entry carries Intuit's intuit_tid, the response header support uses to find
-- one request. The QuickBooks page downloads an organization's log as CSV.
--
-- What it never holds: tokens, request bodies (they carry customers' names,
-- emails and addresses) or query text. A failure keeps QuickBooks' response
-- body, which is Intuit's error and nothing of the customer's.

create table quickbooks_api_log (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  organization_id uuid references organizations(id) on delete cascade,
  realm_id text,
  -- The queue row being worked when the call was made, if any.
  sync_id bigint references quickbooks_sync(id) on delete set null,
  -- e.g. 'POST salesreceipt', 'GET query', 'token refresh', or 'sync sale'
  -- for a failure the app found itself before calling QuickBooks.
  operation text not null,
  http_status integer,
  intuit_tid text,
  duration_ms integer,
  succeeded boolean not null,
  error_code text,
  error_message text,
  error_detail jsonb
);

create index quickbooks_api_log_organization on quickbooks_api_log (organization_id, created_at desc);
create index quickbooks_api_log_age on quickbooks_api_log (created_at);

alter table quickbooks_api_log enable row level security;
grant select, insert, update, delete on quickbooks_api_log to service_role;
grant usage, select on sequence quickbooks_api_log_id_seq to service_role;

select cron.schedule(
  'quickbooks-api-log-purge',
  '40 9 * * *',
  $$delete from public.quickbooks_api_log where created_at < now() - interval '1 year'$$
);

-- The intuit_tid of the last call made for each queue row: the one that
-- posted or voided it, or the one that failed. Shown beside a failure on
-- the QuickBooks page.
alter table quickbooks_sync add column last_intuit_tid text;

comment on column quickbooks_sync.last_intuit_tid is
  'intuit_tid response header of the last QuickBooks call made for this row; null when the last attempt failed before reaching QuickBooks.';

-- quickbooks_finish (migration quickbooks_sync) takes the intuit_tid too.
-- Each attempt records its own, null included, so an old id never sits next
-- to a newer error.
drop function quickbooks_finish(bigint, integer, text, text, text, text, text);

create function quickbooks_finish(
  p_id bigint,
  p_version integer,
  p_status text,
  p_qbo_txn_id text,
  p_qbo_doc_number text,
  p_qbo_customer_id text,
  p_error text,
  p_intuit_tid text
)
returns void
language sql
set search_path = public
as $$
  update quickbooks_sync set
    qbo_txn_id = case when p_status = 'voided' then qbo_txn_id else coalesce(p_qbo_txn_id, qbo_txn_id) end,
    qbo_doc_number = coalesce(p_qbo_doc_number, qbo_doc_number),
    qbo_customer_id = coalesce(p_qbo_customer_id, qbo_customer_id),
    status = case when version = p_version then p_status else status end,
    attempts = case when p_error is null then 0 else attempts + 1 end,
    last_error = p_error,
    last_intuit_tid = p_intuit_tid,
    last_attempt_at = now(),
    next_attempt_at = case
      when p_error is null then now()
      else now() + least(interval '5 minutes' * power(2, least(attempts, 10)), interval '1 day')
    end,
    synced_at = case when p_error is null and p_status in ('synced', 'voided') then now() else synced_at end,
    claimed_until = null
  where id = p_id;
$$;

revoke execute on function quickbooks_finish(bigint, integer, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function quickbooks_finish(bigint, integer, text, text, text, text, text, text) to service_role;
