-- Payment records: reversals, the Stripe webhook, and the scheduled sweep.
--
--   payment_attempts gains its reversal. When a charge's order couldn't be
--     created, or no order used the charge within 30 minutes, it's voided or
--     refunded (functions/_shared/paymentReversal.ts) and recorded here and in
--     the audit log under the new 'payment' event type. A reversal that fails
--     keeps its error, is retried hourly, and shows on the dashboards.
--   run_payment_sweep() — scheduled every 5 minutes with pg_cron — calls the
--     sweep-payments function through pg_net. It does nothing until that
--     function's URL and shared secret are saved in Vault as
--     payment_sweep_url and payment_sweep_secret, which are set for each
--     environment at deploy time, never in a migration.
--   payment_types.webhook_path — the function that receives a provider's
--     webhooks; the Payment Methods page shows its URL. Stripe gets an
--     optional webhook signing secret per environment.

do $$
declare
  v_name text;
begin
  select conname into v_name
  from pg_constraint
  where conrelid = 'public.audit_log'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%event_type%';
  execute format('alter table audit_log drop constraint %I', v_name);
end;
$$;

alter table audit_log add constraint audit_log_event_type_check
  check (event_type in ('login', 'purchase', 'email', 'config_change', 'order_change', 'calendar_sync', 'payment'));

-- ─────────────────────────────────────────────
-- REVERSALS
-- ─────────────────────────────────────────────
alter table payment_attempts
  add column reversal_reason text check (reversal_reason in ('booking_failed', 'no_order_after_30_minutes', 'staff_retry')),
  add column reversal_transaction_id text, -- Authorize.net void/refund transId or Stripe refund id
  add column reversed_at timestamptz,
  add column reversal_attempted_at timestamptz,
  add column reversal_error text;

create index payment_attempts_without_order on payment_attempts (created_at) where order_id is null;

-- Every value of a payment type in one environment, secrets decrypted,
-- whether or not it's the type in use: a charge is reversed with the
-- credentials it was made with.
create or replace function payment_credentials_for(p_organization_id uuid, p_payment_type text, p_environment text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select effective_payment_values(p_organization_id, p_payment_type, p_environment, '{}'::jsonb);
$$;

revoke execute on function payment_credentials_for(uuid, text, text) from public, anon, authenticated;
grant execute on function payment_credentials_for(uuid, text, text) to service_role;

-- ─────────────────────────────────────────────
-- WEBHOOKS
-- ─────────────────────────────────────────────
alter table payment_types add column webhook_path text check (webhook_path is null or webhook_path ~ '^[a-z0-9-]+$');
update payment_types set webhook_path = 'stripe-webhook' where key = 'stripe';

insert into payment_type_fields
  (payment_type, key, label, input, required, per_environment, environment_rules, help, is_public, sort_order)
values
  ('stripe', 'webhook_secret', 'Webhook signing secret', 'secret', false, true,
    '{"sandbox": {"pattern": "^whsec_", "message": "A Stripe webhook signing secret starts with whsec_"},
      "production": {"pattern": "^whsec_", "message": "A Stripe webhook signing secret starts with whsec_"}}',
    'Stripe Dashboard: Developers → Webhooks → your endpoint → Signing secret', false, 3);

-- The Payment Methods page's data, now with each type's webhook_path
-- (otherwise as in migration 0026).
create or replace function list_payment_setup()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'admin') then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'types', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', t.key, 'name', t.name, 'kind', t.kind, 'description', t.description,
        'environments', t.environments, 'active', t.active, 'webhook_path', t.webhook_path,
        'fields', coalesce((
          select jsonb_agg(jsonb_build_object(
            'key', f.key, 'label', f.label, 'input', f.input, 'options', f.options, 'required', f.required,
            'per_environment', f.per_environment, 'pattern', f.pattern, 'pattern_message', f.pattern_message,
            'environment_rules', f.environment_rules, 'placeholder', f.placeholder, 'help', f.help,
            'default_value', f.default_value) order by f.sort_order, f.key)
          from payment_type_fields f where f.payment_type = t.key), '[]'::jsonb)
      ) order by t.sort_order, t.name)
      from payment_types t), '[]'::jsonb),
    'organizations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'organization_id', o.id,
        'organization_name', o.name,
        'online_type', online.payment_type,
        'online_environment', online.environment,
        'offline_types', coalesce((select jsonb_agg(m.payment_type) from organization_payment_methods m
                                   where m.organization_id = o.id and m.enabled and m.kind = 'offline'), '[]'::jsonb),
        'values', coalesce((
          select jsonb_object_agg(per_type.payment_type, per_type.environments)
          from (
            select m.payment_type, jsonb_object_agg(per_env.environment, per_env.fields) as environments
            from organization_payment_methods m
            join lateral (
              select v.environment, jsonb_object_agg(v.field_key, jsonb_build_object(
                'value', v.value, 'saved', v.value is not null or v.secret_vault_id is not null)) as fields
              from organization_payment_values v
              where v.payment_method_id = m.id
              group by v.environment
            ) per_env on true
            where m.organization_id = o.id
            group by m.payment_type
          ) per_type), '{}'::jsonb),
        'tests', coalesce((
          select jsonb_object_agg(latest.payment_type, latest.environments)
          from (
            select x.payment_type, jsonb_object_agg(x.environment, jsonb_build_object(
              'tested_at', x.tested_at, 'tested_by_name', x.tested_by_name, 'message', x.message)) as environments
            from (
              select distinct on (c.payment_type, c.environment)
                c.payment_type, coalesce(c.environment, 'all') as environment, c.tested_at, c.tested_by_name, c.message
              from payment_connection_tests c
              where c.organization_id = o.id and c.passed
              order by c.payment_type, c.environment, c.tested_at desc
            ) x
            group by x.payment_type
          ) latest), '{}'::jsonb)
      ) order by o.name)
      from organizations o
      left join organization_payment_methods online
        on online.organization_id = o.id and online.enabled and online.kind = 'online'), '[]'::jsonb)
  );
end;
$$;

revoke execute on function list_payment_setup() from public, anon;
grant execute on function list_payment_setup() to authenticated;

-- ─────────────────────────────────────────────
-- SCHEDULED SWEEP
-- ─────────────────────────────────────────────
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron with schema pg_catalog;

create or replace function run_payment_sweep()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_url text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'payment_sweep_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'payment_sweep_secret';
  if v_url is null or v_secret is null then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-sweep-secret', v_secret),
    timeout_milliseconds := 60000
  );
end;
$$;

revoke execute on function run_payment_sweep() from public, anon, authenticated;

select cron.schedule('sweep-payments', '*/5 * * * *', 'select public.run_payment_sweep()');
