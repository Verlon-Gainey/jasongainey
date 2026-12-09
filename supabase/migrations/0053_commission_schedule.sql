-- Running commission reports on a schedule.
--
-- One job, waking once a day, asking each active plan whether its turn has
-- come. That is simpler than a job per plan and it copes with plans of
-- different shapes: a monthly plan and an annual one want the same treatment,
-- just on different days.
--
-- A plan runs a few days after its period ends rather than the moment it
-- does. The legacy Port Gamble invoice for August was dated 9/4, so run_day
-- defaults to the 4th — late enough for a cheque posted at the end of the
-- month to have been recorded, which matters a great deal for a sale-based
-- plan that only counts orders actually paid.
--
-- The job only ever GENERATES. Nothing is sent by a schedule: a draft is
-- built and the approver is emailed, and a person decides. That is the same
-- rule as everywhere else here, and it is why a scheduled run can be wrong
-- without being expensive.
--
-- Two bounds on which periods are due, and both matter:
--
--   * It looks BACK three periods rather than only at the newest, so a
--     database that was down on the 4th still produces August's report on
--     the 5th instead of skipping it forever.
--
--   * It will not go back past the plan's own creation. Without that, an
--     annual plan created today would immediately want 2023, 2024 and 2025,
--     and the first scheduled run would produce three backdated invoices for
--     years in which the commission did not exist. A plan created half way
--     through August still gets August, which is what somebody switching a
--     commission on mid-period expects; one created in September does not.

alter table commission_plans
  add column run_day integer not null default 4
    check (run_day between 1 and 28);

comment on column commission_plans.run_day is
  'Day of the month after a period ends on which its report is generated. '
  'Capped at 28 so it exists in February. Late enough that a cheque posted at '
  'the end of the period has been recorded, which a sale-based plan depends '
  'on since it only counts orders actually paid.';

-- ---------------------------------------------------------------------------
-- What is due
-- ---------------------------------------------------------------------------

-- Every reference to a table column is qualified through an alias: the OUT
-- parameters below are named after columns these queries also use, and
-- unqualified Postgres cannot tell which is meant.
create or replace function commission_due_runs(p_now timestamptz default now())
returns table (
  plan_id uuid,
  organization_id uuid,
  year integer,
  period_index integer,
  period_label text,
  due_on date
)
language plpgsql
stable
set search_path = public
as $$
declare
  v_plan record;
  v_today date;
  v_created_on date;
  v_year int;
  v_index int;
  v_back int;
  v_period record;
  v_due date;
begin
  for v_plan in
    select p.* from commission_plans p where p.active and p.organization_id is not null
  loop
    -- Each plan's own clock decides what day it is for that plan.
    v_today := (p_now at time zone v_plan.timezone)::date;
    v_created_on := (v_plan.created_at at time zone v_plan.timezone)::date;

    -- The most recently finished period, then the two before it.
    for v_back in 0..2 loop
      if v_plan.period = 'monthly' then
        v_year := extract(year from (date_trunc('month', v_today) - make_interval(months => v_back + 1)))::int;
        v_index := extract(month from (date_trunc('month', v_today) - make_interval(months => v_back + 1)))::int;
      elsif v_plan.period = 'quarterly' then
        v_year := extract(year from (date_trunc('quarter', v_today) - make_interval(months => (v_back + 1) * 3)))::int;
        v_index := extract(quarter from (date_trunc('quarter', v_today) - make_interval(months => (v_back + 1) * 3)))::int;
      else
        v_year := extract(year from v_today)::int - (v_back + 1);
        v_index := 1;
      end if;

      select * into v_period from commission_period(v_plan.period, v_year, v_index);

      -- run_day days into the month the period ended in.
      v_due := v_period.period_end + (v_plan.run_day - 1);

      if v_today >= v_due
         -- The plan has to have existed while the period was still running.
         and v_created_on < v_period.period_end
         and not exists (
           select 1 from commission_reports r
           where r.plan_id = v_plan.id
             and r.organization_id = v_plan.organization_id
             and r.period_start = v_period.period_start
         )
      then
        plan_id := v_plan.id;
        organization_id := v_plan.organization_id;
        year := v_year;
        period_index := v_index;
        period_label := v_period.period_label;
        due_on := v_due;
        return next;
      end if;
    end loop;
  end loop;
end;
$$;

comment on function commission_due_runs(timestamptz) is
  'Active plans whose finished period has reached its run day, has no report '
  'yet, and ended after the plan was created. Looks back three periods, so a '
  'missed run catches up without inventing history.';

-- ---------------------------------------------------------------------------
-- The job
-- ---------------------------------------------------------------------------

-- Asks generate-commission-report to build each due draft, the same way the
-- payment sweep asks its function to run (migration 0030): the URL and the
-- shared secret come from the vault, and nothing happens at all until both
-- are set, so an environment that has not been configured stays quiet rather
-- than erroring once a day.
create or replace function run_commission_reports()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_url text;
  v_secret text;
  v_run record;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'commission_schedule_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'commission_schedule_secret';
  if v_url is null or v_secret is null then
    return;
  end if;

  for v_run in select * from commission_due_runs() loop
    perform net.http_post(
      url := v_url,
      body := jsonb_build_object(
        'plan_id', v_run.plan_id,
        'organization_id', v_run.organization_id,
        'year', v_run.year,
        'period_index', v_run.period_index
      ),
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-commission-secret', v_secret),
      timeout_milliseconds := 120000
    );
  end loop;
end;
$$;

revoke execute on function run_commission_reports() from public, anon, authenticated;
revoke execute on function commission_due_runs(timestamptz) from public, anon;
grant execute on function commission_due_runs(timestamptz) to service_role;

-- Once a day, early, on the database's clock. Which plans actually run is
-- decided inside, on each plan's own timezone.
select cron.schedule(
  'commission-reports',
  '20 9 * * *',
  $$select public.run_commission_reports()$$
);
