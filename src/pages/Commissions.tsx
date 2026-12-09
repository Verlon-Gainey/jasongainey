import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/button';
import OrganizationSelect, { useSelectedOrganization } from '../components/dashboard/OrganizationSelect';
import { callAdmin, centsToDollars, dollarsToCents, inputClass, TIMEZONES } from '../lib/adminApi';
import {
  BASIS_LABELS,
  METHOD_LABELS,
  PERIOD_LABELS,
  PLACEHOLDERS,
  STATUS_CLASSES,
  STATUS_LABELS,
  describeRate,
  formatUsd,
  rateToBps,
  bareAddresses,
  reportablePeriods,
  splitAddresses,
  type CommissionChoices,
  type CommissionPlan,
  type CommissionReport,
} from '../lib/commissions';

interface ListResponse {
  organizations: { id: string; name: string }[];
  organization: { id: string; name: string; billing_name: string | null; billing_address_lines: string[] } | null;
  can_edit_global: boolean;
  /** This organization's own plans. */
  plans: CommissionPlan[];
  /** Inert definitions a plan can be started from. */
  templates: CommissionPlan[];
  reports: CommissionReport[];
  choices: CommissionChoices;
}

// Commissions (migrations 0044-0047). A commission is a share somebody is
// owed on qualifying bookings, billed on a schedule — a venue's cut of the
// lessons taught there, a referral fee on what a coach sells.
//
// Every commission that actually bills belongs to one organization, which
// owns all of it: the rate, what qualifies, where it goes. A site admin can
// write templates — inert definitions that are never billed against — so an
// organization can start from one rather than from nothing. Two
// organizations starting from the same template can and often will end up
// with different rates, and neither can change the other's.
export default function Commissions() {
  const [data, setData] = useState<ListResponse>();
  const [error, setError] = useState<string>();
  const [selected, select] = useSelectedOrganization(data?.organizations);
  const [editing, setEditing] = useState<Partial<CommissionPlan> | null>(null);

  const load = useCallback(async (organizationId?: string) => {
    setError(undefined);
    try {
      setData(await callAdmin<ListResponse>('manage-commissions', { action: 'list', organization_id: organizationId }));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load(selected || undefined);
  }, [load, selected]);

  // The editor is a panel on this page, not a modal over the plan it opened
  // on, so it survives a change of organization — still holding the other
  // organization's plan, id and all, while the page around it says otherwise.
  // Saving then writes to that organization. Close it with the switch.
  useEffect(() => {
    setEditing(null);
  }, [selected]);

  const livePlans = (data?.plans ?? []).filter((plan) => plan.active);

  return (
    <div className="max-w-5xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Commissions</h1>
      <p className="text-sm text-gray-400 mb-6">
        Shares owed to somebody else on qualifying bookings — a venue's cut of the lessons taught there, a referral fee
        on what is sold. Nothing goes out until a report is reviewed and approved.
      </p>

      {error && (
        <p className="text-sm text-red-400 mb-4" role="alert">
          Couldn't load commissions: {error}
        </p>
      )}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}

      {data && (
        <>
          <OrganizationSelect organizations={data.organizations} value={selected} onChange={select} />

          <Reports reports={data.reports} plans={livePlans} organizationId={selected} onChanged={() => load(selected)} />

          <section className="border border-white/15 rounded p-4 mb-6">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
              <h2 className="font-display font-extrabold text-lg">This organization's commissions</h2>
              <Button onClick={() => setEditing({ organization_id: selected })}>New commission</Button>
            </div>
            {data.plans.length === 0 ? (
              <p className="text-sm text-gray-400">
                None yet. Start one from scratch, or from a template below.
              </p>
            ) : (
              data.plans.map((plan) => (
                <PlanRow key={plan.id} plan={plan} onEdit={() => setEditing(plan)} onChanged={() => load(selected)} />
              ))
            )}
          </section>

          <Templates
            templates={data.templates}
            plans={data.plans}
            organizationId={selected}
            canEditGlobal={data.can_edit_global}
            onEdit={(template) => setEditing(template)}
            onNew={() => setEditing({ organization_id: null })}
            onChanged={() => load(selected)}
          />

          {editing && (
            <PlanEditor
              // The editor takes its opening values once, when it mounts, so
              // a different plan has to be a different editor. Without this,
              // clicking Edit on a second plan while the first is still open
              // keeps the first one's values — and its id, so the save lands
              // on the plan that is no longer on screen.
              key={editing.id ?? `new-${editing.organization_id ?? 'template'}`}
              plan={editing}
              choices={data.choices}
              onClose={() => setEditing(null)}
              onSaved={() => {
                setEditing(null);
                load(selected);
              }}
            />
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

function Reports({
  reports,
  plans,
  organizationId,
  onChanged,
}: {
  reports: CommissionReport[];
  plans: CommissionPlan[];
  organizationId: string;
  onChanged: () => void;
}) {
  const [planId, setPlanId] = useState('');
  const [period, setPeriod] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  const plan = plans.find((p) => p.id === planId) ?? plans[0];
  const periods = plan ? reportablePeriods(plan.period) : [];
  const chosen = periods.find((p) => `${p.year}-${p.index}` === period) ?? periods[0];

  async function generate() {
    if (!plan || !chosen) return;
    setBusy(true);
    setStatus(undefined);
    try {
      const result = await callAdmin<{ total_bookings: number; regenerated: boolean; below_price_range: number }>(
        'generate-commission-report',
        { plan_id: plan.id, organization_id: organizationId, year: chosen.year, period_index: chosen.index },
      );
      setStatus({
        ok: true,
        text:
          result.total_bookings === 0
            ? `Nothing qualified in ${chosen.label}. The report is empty.`
            : `${result.regenerated ? 'Rebuilt' : 'Created'} the ${chosen.label} draft.` +
              (result.below_price_range ? ` ${result.below_price_range} booking(s) fell outside the price range.` : ''),
      });
      onChanged();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    }
    setBusy(false);
  }

  return (
    <section className="border border-white/15 rounded p-4 mb-6">
      <h2 className="font-display font-extrabold text-lg mb-3">Reports</h2>

      {plans.length === 0 ? (
        <p className="text-sm text-gray-400 mb-4">
          No plan is switched on for this organization yet, so there is nothing to report on.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3 mb-2">
            <label className="grid gap-1 text-sm">
              <span className="text-gray-400">Plan</span>
              <select
                className={inputClass}
                value={plan?.id ?? ''}
                onChange={(e) => {
                  setPlanId(e.target.value);
                  setPeriod('');
                }}
              >
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm">
              <span className="text-gray-400">{plan ? PERIOD_LABELS[plan.period] : 'Period'}</span>
              <select className={inputClass} value={chosen ? `${chosen.year}-${chosen.index}` : ''} onChange={(e) => setPeriod(e.target.value)}>
                {periods.map((p) => (
                  <option key={`${p.year}-${p.index}`} value={`${p.year}-${p.index}`}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <Button onClick={generate} isDisabled={busy || !plan}>
              {busy ? 'Working…' : 'Generate draft'}
            </Button>
          </div>
          <p className="text-xs text-gray-400 mb-4">
            Only finished periods can be reported on. Generating again rebuilds a draft from the current orders; a
            report already approved or sent is never rebuilt.
          </p>
        </>
      )}

      {status && (
        <p className={`text-sm mb-3 ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}

      {reports.length === 0 ? (
        <p className="text-sm text-gray-400">No reports yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-gray-400">
              <tr>
                <th className="py-2 pr-4 font-medium">Period</th>
                <th className="py-2 pr-4 font-medium">Plan</th>
                <th className="py-2 pr-4 font-medium">Invoice</th>
                <th className="py-2 pr-4 font-medium text-right">Bookings</th>
                <th className="py-2 pr-4 font-medium text-right">Revenue</th>
                <th className="py-2 pr-4 font-medium text-right">Owed</th>
                <th className="py-2 pr-4 font-medium">Status</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody>
              {reports.map((report) => (
                <tr key={report.id} className="border-t border-white/10">
                  <td className="py-2 pr-4 whitespace-nowrap">{report.period_label}</td>
                  <td className="py-2 pr-4">{report.commission_plans?.name ?? '—'}</td>
                  <td className="py-2 pr-4 whitespace-nowrap">{report.invoice_number}</td>
                  <td className="py-2 pr-4 text-right">{report.total_bookings}</td>
                  <td className="py-2 pr-4 text-right whitespace-nowrap">{formatUsd(report.total_revenue_cents)}</td>
                  <td className="py-2 pr-4 text-right whitespace-nowrap">{formatUsd(report.total_commission_cents)}</td>
                  <td className="py-2 pr-4">
                    <span className={`rounded px-2 py-0.5 text-xs whitespace-nowrap ${STATUS_CLASSES[report.status]}`}>
                      {STATUS_LABELS[report.status]}
                    </span>
                  </td>
                  <td className="py-2 text-right">
                    <Link className="text-brand-gold hover:underline" to={`/commissions/${report.id}`}>
                      Open
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// A commission this organization owns
// ---------------------------------------------------------------------------

function PlanRow({ plan, onEdit, onChanged }: { plan: CommissionPlan; onEdit: () => void; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const missing = [
    plan.report_recipients.length === 0 && 'nobody receives the report',
    !plan.invoice_recipient && 'the invoice has nowhere to go',
    !plan.approver_email && 'nobody is asked to approve it',
  ].filter(Boolean) as string[];

  async function toggle() {
    setBusy(true);
    setError(undefined);
    try {
      await callAdmin('manage-commissions', { action: 'save_plan', plan: { ...plan, active: !plan.active } });
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  }

  return (
    <div className="border border-white/10 rounded p-3 mb-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium">
            {plan.name}{' '}
            {plan.template_id && <span className="text-xs text-gray-400">from a template</span>}
          </p>
          <p className="text-xs text-gray-400">
            {describeRate(plan)} · {PERIOD_LABELS[plan.period].toLowerCase()} ·{' '}
            {plan.basis === 'sale_completed' ? 'on sale' : 'on service'} · owed to {plan.payee?.name || '—'}
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <span className={`text-xs rounded px-2 py-0.5 ${plan.active ? 'bg-green-500/20 text-green-300' : 'bg-white/10 text-gray-400'}`}>
            {plan.active ? 'On' : 'Off'}
          </span>
          <button className="text-sm text-gray-400 hover:underline disabled:opacity-50" disabled={busy} onClick={toggle}>
            {plan.active ? 'Switch off' : 'Switch on'}
          </button>
          <button className="text-sm text-brand-gold hover:underline" onClick={onEdit}>
            Edit
          </button>
        </div>
      </div>

      {missing.length > 0 && (
        <p className="text-xs mt-2 text-brand-gold">Reports can be generated, but not delivered: {missing.join(', ')}.</p>
      )}
      {error && (
        <p className="text-xs mt-2 text-red-400" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Templates to start from
// ---------------------------------------------------------------------------

function Templates({
  templates,
  plans,
  organizationId,
  canEditGlobal,
  onEdit,
  onNew,
  onChanged,
}: {
  templates: CommissionPlan[];
  plans: CommissionPlan[];
  organizationId: string;
  canEditGlobal: boolean;
  onEdit: (template: CommissionPlan) => void;
  onNew: () => void;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();

  async function use(template: CommissionPlan) {
    setBusy(template.id);
    setError(undefined);
    try {
      await callAdmin('manage-commissions', {
        action: 'use_template',
        template_id: template.id,
        organization_id: organizationId,
      });
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(undefined);
  }

  if (templates.length === 0 && !canEditGlobal) return null;

  return (
    <section className="border border-white/15 rounded p-4 mb-6">
      <h2 className="font-display font-extrabold text-lg mb-1">Start from a template</h2>
      <p className="text-sm text-gray-400 mb-3">
        A template is only a starting point — it never bills anyone. Using one makes a copy this organization owns and
        can change, including the rate. Later edits to the template won't touch the copy.
      </p>

      {templates.length === 0 ? (
        <p className="text-sm text-gray-400">No templates yet.</p>
      ) : (
        templates.map((template) => {
          const already = plans.filter((plan) => plan.template_id === template.id).length;
          return (
            <div key={template.id} className="border border-white/10 rounded p-3 mb-3 flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-medium">{template.name}</p>
                <p className="text-xs text-gray-400">
                  {describeRate(template)} · {PERIOD_LABELS[template.period].toLowerCase()} · owed to{' '}
                  {template.payee?.name || '—'}
                  {already > 0 && ` · already used ${already === 1 ? 'once' : `${already} times`} here`}
                </p>
                {template.description && <p className="text-xs text-gray-400 mt-1">{template.description}</p>}
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <Button onClick={() => use(template)} isDisabled={busy === template.id}>
                  {busy === template.id ? 'Copying…' : 'Use this'}
                </Button>
                {canEditGlobal && (
                  <button className="text-sm text-gray-400 hover:underline" onClick={() => onEdit(template)}>
                    Edit template
                  </button>
                )}
              </div>
            </div>
          );
        })
      )}

      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      {canEditGlobal && (
        <button className="text-sm text-brand-gold hover:underline mt-1" onClick={onNew}>
          + New template
        </button>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// The plan editor
// ---------------------------------------------------------------------------

function Picker({
  label,
  hint,
  options,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  options: { id: string; name: string }[];
  value: string[];
  onChange: (next: string[]) => void;
}) {
  const toggle = (id: string) =>
    onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id]);

  return (
    <div className="grid gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <span className="text-xs text-gray-400">{value.length === 0 ? hint : `${value.length} selected`}</span>
      <div className="max-h-40 overflow-y-auto border rounded p-2 grid gap-1">
        {options.length === 0 && <span className="text-xs text-gray-400">Nothing to choose from.</span>}
        {options.map((option) => (
          <label key={option.id} className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={value.includes(option.id)} onChange={() => toggle(option.id)} />
            <span>{option.name}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

function PlanEditor({
  plan,
  choices,
  onClose,
  onSaved,
}: {
  plan: Partial<CommissionPlan>;
  choices: CommissionChoices;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState<Partial<CommissionPlan>>({
    active: true,
    basis: 'service_provided',
    period: 'monthly',
    method: 'percentage',
    // Blank: manage-commissions uses the organization's timezone.
    timezone: '',
    payee: { name: '', lines: [] },
    location_ids: [],
    service_ids: [],
    lesson_category_ids: [],
    provider_ids: [],
    package_ids: [],
    customer_emails: [],
    line_description_source: 'category',
    run_day: 4,
    report_recipients: [],
    ...plan,
  });
  const [rate, setRate] = useState(plan.rate_bps != null ? String(plan.rate_bps / 100) : '10');
  const [amount, setAmount] = useState(centsToDollars(plan.amount_cents));
  const [minimum, setMinimum] = useState(centsToDollars(plan.minimum_cents));
  const [cap, setCap] = useState(centsToDollars(plan.cap_cents));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const set = <K extends keyof CommissionPlan>(key: K, value: CommissionPlan[K]) => {
    setError(undefined);
    setForm((current) => ({ ...current, [key]: value }));
  };

  const shared = form.organization_id === null || form.organization_id === undefined;

  async function save() {
    setSaving(true);
    setError(undefined);
    try {
      await callAdmin('manage-commissions', {
        action: 'save_plan',
        plan: {
          ...form,
          include_commission_income: Boolean(form.include_commission_income),
        run_day: form.run_day ?? 4,
        payee_organization_id: form.payee_organization_id ?? null,
        rate_bps: form.method === 'percentage' ? rateToBps(rate) : null,
          amount_cents: form.method === 'percentage' ? null : dollarsToCents(amount),
          minimum_cents: minimum.trim() ? dollarsToCents(minimum) : null,
          cap_cents: cap.trim() ? dollarsToCents(cap) : null,
        },
      });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
    setSaving(false);
  }

  return (
    <section className="border border-brand-gold/40 rounded p-4 mb-6">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-1">
        <h2 className="font-display font-extrabold text-lg">
          {form.id ? 'Edit' : 'New'} {shared ? 'template' : 'commission'}
        </h2>
        <button className="text-sm text-gray-400 hover:underline" onClick={onClose}>
          Cancel
        </button>
      </div>
      <p className="text-sm text-gray-400 mb-4">
        {shared
          ? 'A template is a starting point only. It never bills anyone — an organization copies it and owns the copy.'
          : 'This commission belongs to this organization alone.'}
      </p>

      <div className="grid gap-4 sm:grid-cols-2 mb-4">
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Name</span>
          <input className={inputClass} value={form.name ?? ''} onChange={(e) => set('name', e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Invoice prefix</span>
          <span className="text-xs text-gray-400">Invoice numbers look like {form.invoice_prefix || 'XX'}-2026-8.</span>
          <input className={inputClass} value={form.invoice_prefix ?? ''} onChange={(e) => set('invoice_prefix', e.target.value)} />
        </label>

        <label className="grid gap-1 text-sm">
          <span className="font-medium">How often</span>
          <select className={inputClass} value={form.period} onChange={(e) => set('period', e.target.value as CommissionPlan['period'])}>
            {Object.entries(PERIOD_LABELS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Generate on day</span>
          <span className="text-xs text-gray-400">
            Of the month after the period ends. Late enough for a cheque posted at the end of the period to have been
            recorded.
          </span>
          <input
            className={inputClass}
            inputMode="numeric"
            value={form.run_day ?? 4}
            onChange={(e) => set('run_day', Number(e.target.value) || 4)}
          />
        </label>

        <label className="grid gap-1 text-sm">
          <span className="font-medium">Earned when</span>
          <select className={inputClass} value={form.basis} onChange={(e) => set('basis', e.target.value as CommissionPlan['basis'])}>
            {Object.entries(BASIS_LABELS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>

        <label className="grid gap-1 text-sm">
          <span className="font-medium">Worked out as</span>
          <select className={inputClass} value={form.method} onChange={(e) => set('method', e.target.value as CommissionPlan['method'])}>
            {Object.entries(METHOD_LABELS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {form.method === 'percentage' ? (
          <label className="grid gap-1 text-sm">
            <span className="font-medium">Rate</span>
            <div className="flex items-center gap-2">
              <input className={inputClass} value={rate} inputMode="decimal" onChange={(e) => setRate(e.target.value)} />
              <span className="text-gray-400">%</span>
            </div>
          </label>
        ) : (
          <label className="grid gap-1 text-sm">
            <span className="font-medium">Amount</span>
            <div className="flex items-center gap-2">
              <span className="text-gray-400">$</span>
              <input className={inputClass} value={amount} inputMode="decimal" onChange={(e) => setAmount(e.target.value)} />
            </div>
          </label>
        )}

        <label className="grid gap-1 text-sm">
          <span className="font-medium">Minimum per period</span>
          <span className="text-xs text-gray-400">Optional. Shown as its own line on the report.</span>
          <input className={inputClass} value={minimum} inputMode="decimal" placeholder="none" onChange={(e) => setMinimum(e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Cap per period</span>
          <span className="text-xs text-gray-400">Optional. Shown as its own line on the report.</span>
          <input className={inputClass} value={cap} inputMode="decimal" placeholder="none" onChange={(e) => setCap(e.target.value)} />
        </label>

        <label className="grid gap-1 text-sm">
          <span className="font-medium">Timezone</span>
          <span className="text-xs text-gray-400">Decides which period a late-evening booking belongs to.</span>
          <select className={inputClass} value={form.timezone ?? ''} onChange={(e) => set('timezone', e.target.value)}>
            {!form.timezone && <option value="">The organization's timezone</option>}
            {TIMEZONES.map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Describe lines by</span>
          <select
            className={inputClass}
            value={form.line_description_source}
            onChange={(e) => set('line_description_source', e.target.value as CommissionPlan['line_description_source'])}
          >
            <option value="category">Category — "Group Lesson"</option>
            <option value="service">Service name — "MTB Private Lesson"</option>
          </select>
        </label>
      </div>

      <h3 className="font-medium text-sm mt-6 mb-1">Who is owed</h3>
      <div className="grid gap-4 sm:grid-cols-2 mb-4">
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Name</span>
          <input
            className={inputClass}
            value={form.payee?.name ?? ''}
            onChange={(e) => set('payee', { name: e.target.value, lines: form.payee?.lines ?? [] })}
          />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Address</span>
          <textarea
            className={`${inputClass} font-mono text-xs`}
            rows={3}
            value={(form.payee?.lines ?? []).join('\n')}
            onChange={(e) => set('payee', { name: form.payee?.name ?? '', lines: e.target.value.split('\n') })}
          />
        </label>
      </div>

      {!shared && (
        <>
          <h3 className="font-medium text-sm mt-6 mb-1">Where it goes</h3>
          <div className="grid gap-4 sm:grid-cols-2 mb-4">
            <label className="grid gap-1 text-sm sm:col-span-2">
              <span className="font-medium">Report recipients</span>
              <span className="text-xs text-gray-400">
                One address per line — whoever is owed the commission. A list pasted from your mail client is split up
                for you.
              </span>
              <textarea
                className={`${inputClass} font-mono text-xs`}
                rows={2}
                value={(form.report_recipients ?? []).join('\n')}
                onChange={(e) => set('report_recipients', e.target.value.split('\n'))}
                onBlur={(e) => set('report_recipients', splitAddresses(e.target.value))}
              />
            </label>
            <label className="grid gap-1 text-sm">
              <span className="font-medium">Invoice goes to</span>
              <span className="text-xs text-gray-400">The address your accounting software takes invoices at.</span>
              <input
                className={inputClass}
                type="email"
                value={form.invoice_recipient ?? ''}
                onChange={(e) => set('invoice_recipient', e.target.value)}
                onBlur={(e) => set('invoice_recipient', splitAddresses(e.target.value)[0] ?? null)}
              />
            </label>
            <label className="grid gap-1 text-sm">
              <span className="font-medium">Approver</span>
              <span className="text-xs text-gray-400">Emailed when a draft is ready.</span>
              <input
                className={inputClass}
                type="email"
                value={form.approver_email ?? ''}
                onChange={(e) => set('approver_email', e.target.value)}
                onBlur={(e) => set('approver_email', splitAddresses(e.target.value)[0] ?? null)}
              />
            </label>
          </div>
        </>
      )}

      <h3 className="font-medium text-sm mt-6 mb-1">What qualifies</h3>
      <p className="text-xs text-gray-400 mb-3">
        Leave a list empty to put no restriction on it. A booking has to match every restriction you do set, and any one
        of the choices within it. Set nothing at all and every booking qualifies.
      </p>
      <div className="grid gap-4 sm:grid-cols-3 mb-4">
        <Picker label="Locations" hint="Any location" options={choices.locations} value={form.location_ids ?? []} onChange={(v) => set('location_ids', v)} />
        <Picker label="Services" hint="Any lesson" options={choices.services} value={form.service_ids ?? []} onChange={(v) => set('service_ids', v)} />
        <Picker label="Categories" hint="Any category" options={choices.lesson_categories} value={form.lesson_category_ids ?? []} onChange={(v) => set('lesson_category_ids', v)} />
        <Picker label="Coaches" hint="Any coach" options={choices.coaches} value={form.provider_ids ?? []} onChange={(v) => set('provider_ids', v)} />
        <Picker label="Packages" hint="Any package" options={choices.packages} value={form.package_ids ?? []} onChange={(v) => set('package_ids', v)} />
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Customers</span>
          <span className="text-xs text-gray-400">
            One email per line. Blank means anyone. A list pasted from your mail client is split up for you.
          </span>
          <textarea
            className={`${inputClass} font-mono text-xs`}
            rows={4}
            value={(form.customer_emails ?? []).join('\n')}
            onChange={(e) => set('customer_emails', e.target.value.split('\n'))}
            onBlur={(e) => set('customer_emails', bareAddresses(e.target.value))}
          />
        </label>
      </div>
      <div className="grid gap-4 sm:grid-cols-4 mb-4">
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Min riders</span>
          <input className={inputClass} inputMode="numeric" placeholder="any" value={form.min_riders ?? ''} onChange={(e) => set('min_riders', e.target.value === '' ? null : Number(e.target.value))} />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Max riders</span>
          <input className={inputClass} inputMode="numeric" placeholder="any" value={form.max_riders ?? ''} onChange={(e) => set('max_riders', e.target.value === '' ? null : Number(e.target.value))} />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Min booking value</span>
          <input className={inputClass} inputMode="decimal" placeholder="any" value={centsToDollars(form.min_price_cents)} onChange={(e) => set('min_price_cents', dollarsToCents(e.target.value))} />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Max booking value</span>
          <input className={inputClass} inputMode="decimal" placeholder="any" value={centsToDollars(form.max_price_cents)} onChange={(e) => set('max_price_cents', dollarsToCents(e.target.value))} />
        </label>
      </div>

      <h3 className="font-medium text-sm mt-6 mb-1">Default wording</h3>
      <p className="text-xs text-gray-400 mb-3">
        Where every report starts. Write it generically — {PLACEHOLDERS.join(', ')} are filled in when a report is
        built, and any report can be re-worded on its own page.
      </p>
      <div className="grid gap-3 mb-4">
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Report heading</span>
          <input className={inputClass} value={form.report_title_template ?? ''} placeholder="{{Organization}} Commission Report – {{MonthYear}}" onChange={(e) => set('report_title_template', e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Invoice description</span>
          <input className={inputClass} value={form.invoice_description_template ?? ''} placeholder="Commission - {{MonthYear}}" onChange={(e) => set('invoice_description_template', e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Report email subject</span>
          <input className={inputClass} value={form.report_email_subject ?? ''} onChange={(e) => set('report_email_subject', e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Report email message</span>
          <textarea className={`${inputClass} min-h-[6rem]`} value={form.report_email_body ?? ''} onChange={(e) => set('report_email_body', e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Invoice email subject</span>
          <input className={inputClass} value={form.invoice_email_subject ?? ''} onChange={(e) => set('invoice_email_subject', e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Invoice email message</span>
          <textarea className={`${inputClass} min-h-[4rem]`} value={form.invoice_email_body ?? ''} onChange={(e) => set('invoice_email_body', e.target.value)} />
        </label>
      </div>

      <label className="flex items-center gap-2 text-sm mb-4">
        <input
          type="checkbox"
          checked={Boolean(form.include_commission_income)}
          onChange={(e) => set('include_commission_income', e.target.checked)}
        />
        <span>
          Also count commission other organizations owe this one — money taken from another organization is revenue
          like any other
        </span>
      </label>

      {!shared && (
        <label className="flex items-center gap-2 text-sm mb-4">
          <input type="checkbox" checked={form.active !== false} onChange={(e) => set('active', e.target.checked)} />
          <span>Switched on (uncheck to stop it billing, keeping its history)</span>
        </label>
      )}

      {error && (
        <p className="text-sm text-red-400 mb-3" role="alert">
          {error}
        </p>
      )}
      <Button onClick={save} isDisabled={saving}>
        {saving ? 'Saving…' : shared ? 'Save template' : 'Save commission'}
      </Button>
    </section>
  );
}
