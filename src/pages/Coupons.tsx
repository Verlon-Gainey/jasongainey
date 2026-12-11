import { ReactNode, useCallback, useEffect, useState } from 'react';
import { Button } from '../components/ui/button';
import OrganizationSelect, { useSelectedOrganization } from '../components/dashboard/OrganizationSelect';
import { callAdmin, centsToDollars, dollarsToCents, inputClass } from '../lib/adminApi';
import CustomerInput from '../components/CustomerInput';
import { KnownCustomer, useKnownCustomers } from '../lib/knownCustomers';

// Coupons: codes customers enter at checkout for money off (migration
// coupons, manage-coupons). For org admins (their own organization) and site
// admins (any, and coupons that work for every organization). Orders keep what
// they were sold with, so editing a coupon only changes what it does from now
// on. A coupon an order has used can be turned off but not deleted.

interface Coupon {
  id: string;
  organization_id: string | null;
  code: string;
  description: string | null;
  active: boolean;
  discount_type: 'percent' | 'amount';
  percent_bps: number | null;
  amount_cents: number | null;
  amount_per: 'order' | 'item';
  max_discount_cents: number | null;
  min_subtotal_cents: number;
  applies_to_lessons: boolean;
  applies_to_packages: boolean;
  applies_to_events: boolean;
  service_ids: string[];
  lesson_category_ids: string[];
  package_ids: string[];
  event_ids: string[];
  provider_ids: string[];
  location_ids: string[];
  customer_emails: string[];
  starts_on: string | null;
  ends_on: string | null;
  max_uses: number | null;
  max_uses_per_customer: number | null;
  reduces_commission: boolean;
  // Takes the organization's fees off the order too (migration fee_rules).
  waives_fees: boolean;
  uses: number;
  deletable: boolean;
}

interface Option {
  id: string;
  name: string;
  organization_id?: string;
  active?: boolean;
  starts_at?: string;
  status?: string;
}

interface CouponData {
  organizations: { id: string; name: string }[];
  can_manage_every_organization: boolean;
  coupons: Coupon[];
  lessons: Option[];
  lesson_categories: Option[];
  packages: Option[];
  events: Option[];
  coaches: Option[];
  locations: Option[];
}

// The organization picker's entry for coupons that work for every organization.
const EVERY = 'every';

const plural = (count: number, word: string) => (count === 1 ? word : `${word}s`);
const formatDay = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

function discountText(c: Pick<Coupon, 'discount_type' | 'percent_bps' | 'amount_cents' | 'amount_per' | 'max_discount_cents'>) {
  const base =
    c.discount_type === 'percent'
      ? `${(c.percent_bps ?? 0) / 100}% off`
      : `$${centsToDollars(c.amount_cents)} off ${c.amount_per === 'item' ? 'each item' : 'the order'}`;
  return c.max_discount_cents ? `${base}, up to $${centsToDollars(c.max_discount_cents)}` : base;
}

// Where a coupon stands today, in the browser's own calendar: a guide only,
// the server decides by the organization's timezone.
function status(c: Coupon): { label: string; muted: boolean } {
  const today = new Date().toLocaleDateString('en-CA');
  if (!c.active) return { label: 'Off', muted: true };
  if (c.ends_on && today > c.ends_on) return { label: 'Expired', muted: true };
  if (c.max_uses !== null && c.uses >= c.max_uses) return { label: 'Used up', muted: true };
  if (c.starts_on && today < c.starts_on) return { label: `Starts ${formatDay(c.starts_on)}`, muted: true };
  return { label: 'Active', muted: false };
}

export default function Coupons() {
  const [data, setData] = useState<CouponData>();
  const [error, setError] = useState<string>();
  const load = useCallback(async () => {
    try {
      setData(await callAdmin<CouponData>('manage-coupons', { action: 'list' }));
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const choices = data
    ? [
        ...data.organizations,
        ...(data.can_manage_every_organization ? [{ id: EVERY, name: 'Every organization' }] : []),
      ]
    : undefined;
  const [selected, setSelected] = useSelectedOrganization(choices);
  const organizationId = selected === EVERY ? null : selected;
  const [editing, setEditing] = useState<string | 'new'>();
  const [notice, setNotice] = useState<string>();

  const coupons = (data?.coupons ?? []).filter((c) => c.organization_id === organizationId);

  function done(message: string, movedTo?: string | null) {
    setEditing(undefined);
    setNotice(message);
    if (movedTo !== undefined) setSelected(movedTo ?? EVERY);
    load();
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Coupons</h1>
      <p className="text-sm text-gray-400 mb-4">
        Codes customers enter at checkout for money off services, packages or events. Each coupon sets how much it takes
        off, what it applies to, who can use it, when, and how many times. Changes apply to new orders only.
      </p>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load coupons: {error}
        </p>
      )}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {data && choices && (
        <>
          <OrganizationSelect
            organizations={choices}
            value={selected}
            onChange={(id) => {
              setEditing(undefined);
              setNotice(undefined);
              setSelected(id);
            }}
          />
          {selected === EVERY && (
            <p className="text-sm text-gray-400 mb-4">
              These coupons work at every organization's checkout. An organization's own coupon with the same code wins
              over one of these.
            </p>
          )}
          {notice && (
            <p className="text-sm mb-4" role="status">
              {notice}
            </p>
          )}

          {editing === 'new' ? (
            <CouponEditor
              data={data}
              choices={choices}
              organizationId={organizationId}
              onCancel={() => setEditing(undefined)}
              onDone={done}
            />
          ) : (
            <div className="mb-4">
              <Button
                onClick={() => {
                  setNotice(undefined);
                  setEditing('new');
                }}
              >
                + Add coupon
              </Button>
            </div>
          )}

          <ul className="grid gap-3">
            {coupons.map((coupon) =>
              editing === coupon.id ? (
                <li key={coupon.id}>
                  <CouponEditor
                    data={data}
                    choices={choices}
                    organizationId={organizationId}
                    coupon={coupon}
                    onCancel={() => setEditing(undefined)}
                    onDone={done}
                  />
                </li>
              ) : (
                <CouponCard
                  key={coupon.id}
                  data={data}
                  coupon={coupon}
                  onEdit={() => {
                    setNotice(undefined);
                    setEditing(coupon.id);
                  }}
                />
              ),
            )}
            {coupons.length === 0 && editing !== 'new' && (
              <li className="text-sm text-gray-400 border border-white/15 rounded px-4 py-3">No coupons yet.</li>
            )}
          </ul>
        </>
      )}
    </div>
  );
}

function CouponCard({ data, coupon, onEdit }: { data: CouponData; coupon: Coupon; onEdit: () => void }) {
  const names = (options: Option[], ids: string[]) =>
    ids.map((id) => options.find((o) => o.id === id)?.name ?? 'Removed').join(', ');
  const state = status(coupon);
  const appliesTo = [
    coupon.applies_to_lessons && 'lessons',
    coupon.applies_to_packages && 'packages',
    coupon.applies_to_events && 'events',
  ].filter(Boolean) as string[];
  const limits = [
    coupon.service_ids.length > 0 && `Services: ${names(data.lessons, coupon.service_ids)}`,
    coupon.lesson_category_ids.length > 0 && `Categories: ${names(data.lesson_categories, coupon.lesson_category_ids)}`,
    coupon.package_ids.length > 0 && `Packages: ${names(data.packages, coupon.package_ids)}`,
    coupon.event_ids.length > 0 && `Events: ${names(data.events, coupon.event_ids)}`,
    coupon.provider_ids.length > 0 && `Coaches: ${names(data.coaches, coupon.provider_ids)}`,
    coupon.location_ids.length > 0 && `Locations: ${names(data.locations, coupon.location_ids)}`,
    coupon.customer_emails.length > 0 &&
      `Only ${coupon.customer_emails.length} ${plural(coupon.customer_emails.length, 'customer')}`,
    coupon.min_subtotal_cents > 0 && `Minimum spend $${centsToDollars(coupon.min_subtotal_cents)}`,
    coupon.max_uses_per_customer && `${coupon.max_uses_per_customer} ${plural(coupon.max_uses_per_customer, 'use')} per customer`,
    !coupon.reduces_commission && 'Commission on the full price',
    coupon.waives_fees && 'Waives fees',
  ].filter(Boolean) as string[];
  const dates =
    coupon.starts_on || coupon.ends_on
      ? `${coupon.starts_on ? formatDay(coupon.starts_on) : 'Now'} – ${coupon.ends_on ? formatDay(coupon.ends_on) : 'no end'}`
      : null;

  return (
    <li className="border border-white/15 rounded p-4" aria-label={coupon.code}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium break-words">
            <span className="font-mono">{coupon.code.toUpperCase()}</span>
            <span className={`ml-2 rounded px-2 py-0.5 text-xs ${state.muted ? 'bg-white/10' : 'bg-brand-gold text-brand-black'}`}>
              {state.label}
            </span>
          </p>
          <p className="text-sm">
            {discountText(coupon)} · {appliesTo.join(', ')}
          </p>
          <p className="text-sm text-gray-400">
            Used {coupon.uses}
            {coupon.max_uses !== null && ` of ${coupon.max_uses}`} {plural(coupon.max_uses ?? coupon.uses, 'time')}
            {dates && ` · ${dates}`}
          </p>
          {limits.length > 0 && <p className="text-sm text-gray-400 break-words">{limits.join(' · ')}</p>}
          {coupon.description && <p className="text-sm mt-1 whitespace-pre-line break-words">{coupon.description}</p>}
        </div>
        <Button variant="outline" onClick={onEdit}>
          Edit
        </Button>
      </div>
    </li>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <fieldset className="grid gap-2 border-t border-white/10 pt-4">
      <legend className="font-medium pr-2">{title}</legend>
      {hint && <p className="text-xs text-gray-400 -mt-1">{hint}</p>}
      {children}
    </fieldset>
  );
}

// A checklist that narrows the coupon; nothing ticked means no narrowing.
function PickList({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Option[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  if (options.length === 0) return null;
  const toggle = (id: string, on: boolean) => onChange(on ? [...value, id] : value.filter((v) => v !== id));
  return (
    <details className="border border-white/15 rounded px-3 py-2" open={value.length > 0}>
      <summary className="cursor-pointer text-sm">
        {label}: <span className="text-gray-400">{value.length === 0 ? 'any' : `${value.length} chosen`}</span>
      </summary>
      <div className="grid gap-1 mt-2 max-h-60 overflow-y-auto sm:grid-cols-2">
        {options.map((o) => (
          <label key={o.id} className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={value.includes(o.id)} onChange={(e) => toggle(o.id, e.target.checked)} />
            <span className="break-words">
              {o.name}
              {o.starts_at && <span className="text-gray-400"> · {new Date(o.starts_at).toLocaleDateString()}</span>}
              {o.active === false && <span className="text-gray-400"> · inactive</span>}
            </span>
          </label>
        ))}
      </div>
    </details>
  );
}

interface Form {
  code: string;
  description: string;
  active: boolean;
  discount_type: 'percent' | 'amount';
  percent: string;
  amount: string;
  amount_per: 'order' | 'item';
  max_discount: string;
  min_subtotal: string;
  applies_to_lessons: boolean;
  applies_to_packages: boolean;
  applies_to_events: boolean;
  service_ids: string[];
  lesson_category_ids: string[];
  package_ids: string[];
  event_ids: string[];
  provider_ids: string[];
  location_ids: string[];
  customer_emails: string;
  starts_on: string;
  ends_on: string;
  max_uses: string;
  max_uses_per_customer: string;
  reduces_commission: boolean;
  // Takes the organization's fees off the order too (migration fee_rules).
  waives_fees: boolean;
}

function toForm(c?: Coupon): Form {
  return {
    code: c?.code ?? '',
    description: c?.description ?? '',
    active: c?.active ?? true,
    discount_type: c?.discount_type ?? 'percent',
    percent: c?.percent_bps ? String(c.percent_bps / 100) : '',
    amount: c?.amount_cents ? centsToDollars(c.amount_cents) : '',
    amount_per: c?.amount_per ?? 'order',
    max_discount: c?.max_discount_cents ? centsToDollars(c.max_discount_cents) : '',
    min_subtotal: c?.min_subtotal_cents ? centsToDollars(c.min_subtotal_cents) : '',
    applies_to_lessons: c?.applies_to_lessons ?? true,
    applies_to_packages: c?.applies_to_packages ?? true,
    applies_to_events: c?.applies_to_events ?? true,
    service_ids: c?.service_ids ?? [],
    lesson_category_ids: c?.lesson_category_ids ?? [],
    package_ids: c?.package_ids ?? [],
    event_ids: c?.event_ids ?? [],
    provider_ids: c?.provider_ids ?? [],
    location_ids: c?.location_ids ?? [],
    customer_emails: (c?.customer_emails ?? []).join('\n'),
    starts_on: c?.starts_on ?? '',
    ends_on: c?.ends_on ?? '',
    max_uses: c?.max_uses ? String(c.max_uses) : '',
    max_uses_per_customer: c?.max_uses_per_customer ? String(c.max_uses_per_customer) : '',
    reduces_commission: c?.reduces_commission ?? true,
    waives_fees: c?.waives_fees ?? false,
  };
}

function CouponEditor({
  data,
  choices,
  organizationId: startingOrganizationId,
  coupon,
  onCancel,
  onDone,
}: {
  data: CouponData;
  choices: { id: string; name: string }[];
  organizationId: string | null;
  coupon?: Coupon;
  onCancel: () => void;
  onDone: (message: string, movedTo?: string | null) => void;
}) {
  const [form, setForm] = useState<Form>(() => toForm(coupon));
  // Whose checkout takes the code. It can change until an order has used it.
  const [owner, setOwner] = useState<string>(startingOrganizationId ?? EVERY);
  const organizationId = owner === EVERY ? null : owner;
  const canMove = !coupon || coupon.deletable;
  const ownerName = choices.find((c) => c.id === owner)?.name ?? 'this organization';
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));
  const customers = useKnownCustomers(organizationId);
  const [customerSearch, setCustomerSearch] = useState('');
  // A picked customer's email joins the list, once.
  function addCustomer(c: KnownCustomer) {
    setCustomerSearch('');
    setForm((f) => {
      const listed = f.customer_emails.split(/[\s,;]+/).filter(Boolean);
      if (listed.some((e) => e.toLowerCase() === c.email.toLowerCase())) return f;
      return { ...f, customer_emails: [...listed, c.email].join('\n') };
    });
  }

  // What can be picked: this organization's packages, events and coaches (or
  // every organization's, for an every-organization coupon), and the lessons
  // still sold. Anything already chosen stays listed so it can be unticked.
  const ofOrganization = (options: Option[]) =>
    options.filter((o) => organizationId === null || o.organization_id === organizationId);
  const keep = (options: Option[], chosen: string[], show: (o: Option) => boolean) =>
    options.filter((o) => show(o) || chosen.includes(o.id));
  const lessons = keep(data.lessons, form.service_ids, (o) => o.active !== false);
  const packages = keep(ofOrganization(data.packages), form.package_ids, (o) => o.active !== false);
  const events = keep(ofOrganization(data.events), form.event_ids, (o) => o.status === 'open');
  const coaches = keep(ofOrganization(data.coaches), form.provider_ids, (o) => o.active !== false);
  const locations = keep(data.locations, form.location_ids, (o) => o.status !== 'disabled');

  // A blank amount is null; anything else has to read as dollars.
  const optionalCents = (value: string, label: string): number | null | string => {
    if (!value.trim()) return null;
    const cents = dollarsToCents(value);
    return cents === null ? `Enter ${label} as a dollar amount, e.g. 25.00.` : cents;
  };

  async function save() {
    setError(undefined);
    let percentBps: number | null = null;
    let amountCents: number | null = null;
    if (form.discount_type === 'percent') {
      const percent = Number(form.percent);
      if (!form.percent.trim() || !Number.isFinite(percent) || percent <= 0 || percent > 100) {
        return setError('Enter a percentage off between 0 and 100, e.g. 15.');
      }
      percentBps = Math.round(percent * 100);
    } else {
      amountCents = dollarsToCents(form.amount);
      if (!amountCents) return setError('Enter the amount off as a dollar amount, e.g. 25.00.');
    }
    const maxDiscount = optionalCents(form.max_discount, 'the most off one order');
    if (typeof maxDiscount === 'string') return setError(maxDiscount);
    const minSubtotal = optionalCents(form.min_subtotal, 'the minimum spend');
    if (typeof minSubtotal === 'string') return setError(minSubtotal);

    setSaving(true);
    try {
      await callAdmin('manage-coupons', {
        action: 'save',
        coupon: {
          id: coupon?.id,
          organization_id: organizationId,
          code: form.code.trim(),
          description: form.description,
          active: form.active,
          discount_type: form.discount_type,
          percent_bps: percentBps,
          amount_cents: amountCents,
          amount_per: form.amount_per,
          max_discount_cents: maxDiscount,
          min_subtotal_cents: minSubtotal,
          applies_to_lessons: form.applies_to_lessons,
          applies_to_packages: form.applies_to_packages,
          applies_to_events: form.applies_to_events,
          service_ids: form.service_ids,
          lesson_category_ids: form.lesson_category_ids,
          package_ids: form.package_ids,
          event_ids: form.event_ids,
          provider_ids: form.provider_ids,
          location_ids: form.location_ids,
          customer_emails: form.customer_emails.split(/[\s,;]+/).filter(Boolean),
          starts_on: form.starts_on || null,
          ends_on: form.ends_on || null,
          max_uses: form.max_uses.trim() || null,
          max_uses_per_customer: form.max_uses_per_customer.trim() || null,
          reduces_commission: form.reduces_commission,
          waives_fees: form.waives_fees,
        },
      });
      onDone(
        `Coupon ${form.code.trim().toUpperCase()} ${coupon ? 'saved' : 'added'} for ${ownerName}.`,
        organizationId !== startingOrganizationId ? organizationId : undefined,
      );
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  }

  async function remove() {
    if (!coupon || !window.confirm(`Delete the coupon ${coupon.code.toUpperCase()}?`)) return;
    setSaving(true);
    setError(undefined);
    try {
      await callAdmin('manage-coupons', { action: 'delete', coupon_id: coupon.id });
      onDone(`Coupon ${coupon.code.toUpperCase()} deleted.`);
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  }

  const radio = 'flex items-center gap-2 text-sm';

  return (
    <div className="border border-brand-gold/60 rounded p-4 grid gap-4 mb-4">
      <h2 className="font-semibold">{coupon ? `Edit ${coupon.code.toUpperCase()}` : 'New coupon'}</h2>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm sm:col-span-2">
          <span>Organization</span>
          {choices.length > 1 && canMove ? (
            <select
              className={`${inputClass} sm:max-w-sm`}
              value={owner}
              onChange={(e) => {
                setOwner(e.target.value);
                // Packages, events and coaches are each organization's own.
                setForm((f) => ({ ...f, package_ids: [], event_ids: [], provider_ids: [] }));
              }}
            >
              {choices.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="font-medium">{ownerName}</span>
          )}
          <span className="text-xs text-gray-400">
            {owner === EVERY
              ? "Works at every organization's checkout."
              : `Works only for ${ownerName}'s services, packages and events. Customers buying from anyone else are told the code isn't valid.`}
            {!canMove && ' Orders have used it, so it stays with this organization.'}
          </span>
        </label>
        <label className="grid gap-1 text-sm">
          <span>Code</span>
          <input
            className={`${inputClass} font-mono uppercase`}
            value={form.code}
            onChange={(e) => set('code', e.target.value.replace(/\s/g, ''))}
            placeholder="SPRING15"
            maxLength={40}
          />
          <span className="text-xs text-gray-400">Letters, numbers, dashes and underscores. Customers can type it in any case.</span>
        </label>
        <label className="flex items-center gap-2 text-sm sm:mt-6">
          <input type="checkbox" checked={form.active} onChange={(e) => set('active', e.target.checked)} />
          On: customers can use it
        </label>
        <label className="grid gap-1 text-sm sm:col-span-2">
          <span>Note (only staff see this)</span>
          <input
            className={inputClass}
            value={form.description}
            onChange={(e) => set('description', e.target.value)}
            placeholder="What it's for, e.g. Spring newsletter"
          />
        </label>
      </div>

      <Section title="Discount">
        <div className="flex flex-wrap gap-4">
          <label className={radio}>
            <input type="radio" checked={form.discount_type === 'percent'} onChange={() => set('discount_type', 'percent')} />
            Percentage off
          </label>
          <label className={radio}>
            <input type="radio" checked={form.discount_type === 'amount'} onChange={() => set('discount_type', 'amount')} />
            Amount off
          </label>
        </div>
        {form.discount_type === 'percent' ? (
          <label className="grid gap-1 text-sm sm:max-w-xs">
            <span>Percent off</span>
            <input className={inputClass} inputMode="decimal" value={form.percent} onChange={(e) => set('percent', e.target.value)} placeholder="15" />
          </label>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm">
              <span>Amount off ($)</span>
              <input className={inputClass} inputMode="decimal" value={form.amount} onChange={(e) => set('amount', e.target.value)} placeholder="25.00" />
            </label>
            <div className="grid gap-1 text-sm">
              <span>Taken off</span>
              <label className={radio}>
                <input type="radio" checked={form.amount_per === 'order'} onChange={() => set('amount_per', 'order')} />
                Once per order
              </label>
              <label className={radio}>
                <input type="radio" checked={form.amount_per === 'item'} onChange={() => set('amount_per', 'item')} />
                Off each item: every session, package or event registration
              </label>
            </div>
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">
            <span>Most off one order ($, optional)</span>
            <input className={inputClass} inputMode="decimal" value={form.max_discount} onChange={(e) => set('max_discount', e.target.value)} placeholder="No limit" />
          </label>
          <label className="grid gap-1 text-sm">
            <span>Minimum spend ($, optional)</span>
            <input className={inputClass} inputMode="decimal" value={form.min_subtotal} onChange={(e) => set('min_subtotal', e.target.value)} placeholder="None" />
            <span className="text-xs text-gray-400">Counting only what the coupon applies to.</span>
          </label>
        </div>
      </Section>

      <Section title="Applies to" hint="Leave a list with nothing ticked to include all of it.">
        <div className="flex flex-wrap gap-4">
          <label className={radio}>
            <input type="checkbox" checked={form.applies_to_lessons} onChange={(e) => set('applies_to_lessons', e.target.checked)} />
            Services
          </label>
          <label className={radio}>
            <input type="checkbox" checked={form.applies_to_packages} onChange={(e) => set('applies_to_packages', e.target.checked)} />
            Packages
          </label>
          <label className={radio}>
            <input type="checkbox" checked={form.applies_to_events} onChange={(e) => set('applies_to_events', e.target.checked)} />
            Events
          </label>
        </div>
        {form.applies_to_lessons && (
          <>
            <PickList label="Only these services" options={lessons} value={form.service_ids} onChange={(v) => set('service_ids', v)} />
            <PickList
              label="Only services in these categories"
              options={data.lesson_categories}
              value={form.lesson_category_ids}
              onChange={(v) => set('lesson_category_ids', v)}
            />
          </>
        )}
        {form.applies_to_packages && (
          <PickList label="Only these packages" options={packages} value={form.package_ids} onChange={(v) => set('package_ids', v)} />
        )}
        {form.applies_to_events && (
          <PickList label="Only these events" options={events} value={form.event_ids} onChange={(v) => set('event_ids', v)} />
        )}
        {(form.applies_to_lessons || form.applies_to_events) && (
          <>
            <PickList label="Only with these providers" options={coaches} value={form.provider_ids} onChange={(v) => set('provider_ids', v)} />
            <PickList label="Only at these locations" options={locations} value={form.location_ids} onChange={(v) => set('location_ids', v)} />
            <p className="text-xs text-gray-400">Providers and locations narrow services and events. A coupon limited to locations never applies to a service that has none, such as custom painting. A package is matched by the package alone.</p>
          </>
        )}
      </Section>

      <Section title="Who can use it">
        <label className="grid gap-1 text-sm">
          <span>Only these customers (optional)</span>
          <textarea
            className={inputClass}
            rows={3}
            value={form.customer_emails}
            onChange={(e) => set('customer_emails', e.target.value)}
            placeholder="Anyone. Or list email addresses, one per line."
          />
          <span className="text-xs text-gray-400">Matched against the buyer's email. Anyone else is told the code isn't valid.</span>
        </label>
        {customers.length > 0 && (
          <label className="grid gap-1 text-sm">
            <span>Add a customer</span>
            <CustomerInput
              field="name"
              className={inputClass}
              placeholder="Pick a customer to add their email"
              customers={customers}
              value={customerSearch}
              onChange={setCustomerSearch}
              onPick={addCustomer}
            />
          </label>
        )}
      </Section>

      <Section title="When and how often" hint="Dates are in the organization's timezone, and both days count.">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">
            <span>First day (optional)</span>
            <input type="date" className={inputClass} value={form.starts_on} onChange={(e) => set('starts_on', e.target.value)} />
          </label>
          <label className="grid gap-1 text-sm">
            <span>Last day (optional)</span>
            <input type="date" className={inputClass} value={form.ends_on} onChange={(e) => set('ends_on', e.target.value)} />
          </label>
          <label className="grid gap-1 text-sm">
            <span>Total uses (optional)</span>
            <input className={inputClass} inputMode="numeric" value={form.max_uses} onChange={(e) => set('max_uses', e.target.value)} placeholder="Unlimited" />
          </label>
          <label className="grid gap-1 text-sm">
            <span>Uses per customer (optional)</span>
            <input
              className={inputClass}
              inputMode="numeric"
              value={form.max_uses_per_customer}
              onChange={(e) => set('max_uses_per_customer', e.target.value)}
              placeholder="Unlimited"
            />
          </label>
        </div>
        <p className="text-xs text-gray-400">A checkout that isn't finished, or an order that's cancelled, gives its use back.</p>
      </Section>

      <Section title="Commission reports" hint="How a commission plan values a sale made with this coupon.">
        <label className={radio}>
          <input type="radio" checked={form.reduces_commission} onChange={() => set('reduces_commission', true)} />
          On the discounted amount: what the customer actually paid
        </label>
        <label className={radio}>
          <input type="radio" checked={!form.reduces_commission} onChange={() => set('reduces_commission', false)} />
          On the full price, as if no coupon had been used
        </label>
      </Section>

      <Section title="Fees" hint="The fees set up on the Fees page, such as a credit card fee.">
        <label className={radio}>
          <input type="checkbox" checked={form.waives_fees} onChange={(e) => set('waives_fees', e.target.checked)} />
          Waive every fee on an order this coupon is used on
        </label>
      </Section>

      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={save} isDisabled={saving}>
          {saving ? 'Saving…' : coupon ? 'Save coupon' : 'Add coupon'}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={onCancel}>
          Cancel
        </button>
        {coupon &&
          (coupon.deletable ? (
            <button type="button" className="text-sm text-red-400 hover:underline ml-auto" onClick={remove} disabled={saving}>
              Delete coupon
            </button>
          ) : (
            <span className="text-xs text-gray-400 ml-auto">Orders have used it, so it can be turned off but not deleted.</span>
          ))}
      </div>
    </div>
  );
}
