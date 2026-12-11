import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/button';
import OrganizationSelect, { useSelectedOrganization } from '../components/dashboard/OrganizationSelect';
import { callAdmin, centsToDollars, dollarsToCents, inputClass } from '../lib/adminApi';
import CustomerInput from '../components/CustomerInput';
import { useKnownCustomers } from '../lib/knownCustomers';
import {
  CatalogPackage,
  OrganizationCatalog,
  PackagePurchase,
  offeredLessons,
  useOrganizationCatalog,
} from '../lib/organizationCatalog';

interface LessonRow {
  service_id: string;
  quantity: string;
  min_at_checkout: string;
}

interface AccessRule {
  name: string;
  email: string;
  note: string;
}

interface PackageForm {
  name: string;
  description: string;
  price: string;
  active: boolean;
  restricted: boolean;
  lessons: LessonRow[];
  access: AccessRule[];
}

const BLANK_RULE: AccessRule = { name: '', email: '', note: '' };

const plural = (count: number, word: string) => (count === 1 ? word : `${word}s`);

// Packages: bundles of an organization's lessons — a quantity of each — sold
// at one price. The buyer schedules at least each lesson's "at checkout"
// number when buying and the rest later from their account, before the
// package expires (Scheduling → package validity). For org admins (their own
// organization) and site admins (any). A package can only include lessons
// the organization offers (Lesson Pricing). Purchases keep the terms they were
// bought on, so editing a package only affects new purchases; one that's been
// bought can be deactivated but not deleted. A package is invitation only
// until you open it to everyone: only the customers listed on it can see or
// buy it, matched by name, email or both (migration 0034).
export default function Packages() {
  const { data, error, reload } = useOrganizationCatalog();
  const [organizationId, setOrganizationId] = useSelectedOrganization(data?.organizations);
  const [editing, setEditing] = useState<string | 'new'>();
  const [notice, setNotice] = useState<string>();

  const packages = (data?.packages ?? []).filter((p) => p.organization_id === organizationId);

  function done(message: string) {
    setEditing(undefined);
    setNotice(message);
    reload();
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Packages</h1>
      <p className="text-sm text-gray-400 mb-4">
        A package bundles lessons your organization offers, with a quantity of each, sold at one price. Buyers schedule
        at least the "at checkout" number of each lesson when they buy, and the rest later from their account. Changes
        apply to new purchases only.
      </p>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load packages: {error}
        </p>
      )}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {data && (
        <>
          <OrganizationSelect
            organizations={data.organizations}
            value={organizationId}
            onChange={(id) => {
              setEditing(undefined);
              setNotice(undefined);
              setOrganizationId(id);
            }}
          />
          {notice && (
            <p className="text-sm mb-4" role="status">
              {notice}
            </p>
          )}

          {offeredLessons(data, organizationId, true).length === 0 ? (
            <p className="text-sm border border-white/15 rounded px-4 py-3 mb-4">
              This organization doesn't offer any lessons yet.{' '}
              <Link to={`/lesson-pricing?org=${organizationId}`} className="text-brand-gold hover:underline">
                Choose lessons on Service Pricing
              </Link>{' '}
              before creating a package.
            </p>
          ) : editing === 'new' ? (
            <PackageEditor catalog={data} organizationId={organizationId} onCancel={() => setEditing(undefined)} onDone={done} />
          ) : (
            <div className="mb-4">
              <Button
                onClick={() => {
                  setNotice(undefined);
                  setEditing('new');
                }}
              >
                + Add package
              </Button>
            </div>
          )}

          <ul className="grid gap-3">
            {packages.map((pkg) =>
              editing === pkg.id ? (
                <li key={pkg.id}>
                  <PackageEditor
                    catalog={data}
                    organizationId={organizationId}
                    pkg={pkg}
                    onCancel={() => setEditing(undefined)}
                    onDone={done}
                  />
                </li>
              ) : (
                <PackageCard
                  key={pkg.id}
                  catalog={data}
                  pkg={pkg}
                  onEdit={() => {
                    setNotice(undefined);
                    setEditing(pkg.id);
                  }}
                  onRefunded={done}
                />
              ),
            )}
            {packages.length === 0 && editing !== 'new' && (
              <li className="text-sm text-gray-400 border border-white/15 rounded px-4 py-3">No packages yet.</li>
            )}
          </ul>
        </>
      )}
    </div>
  );
}

function PackageCard({
  catalog,
  pkg,
  onEdit,
  onRefunded,
}: {
  catalog: OrganizationCatalog;
  pkg: CatalogPackage;
  onEdit: () => void;
  onRefunded: (message: string) => void;
}) {
  const lessonName = (id: string) => catalog.lessons.find((l) => l.id === id)?.name ?? 'Lesson';
  const sessions = pkg.services.reduce((total, s) => total + s.quantity, 0);
  const purchases = catalog.purchases.filter((p) => p.package_id === pkg.id);
  const [refunding, setRefunding] = useState<PackagePurchase>();
  return (
    <li className="border border-white/15 rounded p-4" aria-label={pkg.name}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium break-words">
            {pkg.name}
            {!pkg.active && <span className="ml-2 rounded px-2 py-0.5 text-xs bg-white/10">Inactive</span>}
            <span className="ml-2 rounded px-2 py-0.5 text-xs bg-white/10 font-normal">
              {pkg.restricted
                ? `Invitation only · ${pkg.access.length} ${plural(pkg.access.length, 'customer')}`
                : 'Everyone'}
            </span>
          </p>
          <p className="text-sm text-gray-400">
            ${centsToDollars(pkg.price_cents)} · {sessions} {plural(sessions, 'session')} · bought {pkg.purchase_count}{' '}
            {plural(pkg.purchase_count, 'time')}
          </p>
          {pkg.description && <p className="text-sm mt-1 whitespace-pre-line break-words">{pkg.description}</p>}
        </div>
        <Button variant="outline" onClick={onEdit}>
          Edit
        </Button>
      </div>
      <ul className="mt-3 grid gap-1 text-sm">
        {pkg.services.map((s) => (
          <li key={s.service_id} className="break-words">
            {s.quantity} × {lessonName(s.service_id)}{' '}
            <span className="text-gray-400">
              · {s.min_at_checkout === 0 ? 'none required at checkout' : `at least ${s.min_at_checkout} at checkout`}
            </span>
          </li>
        ))}
      </ul>

      {purchases.length > 0 && (
        <div className="mt-4 border-t border-white/10 pt-3">
          <p className="text-xs uppercase tracking-wide text-gray-400 mb-2">Purchases</p>
          <ul className="grid gap-2 text-sm">
            {purchases.map((purchase) => (
              <li key={purchase.purchase_id} className="grid gap-1">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="break-words">
                    {purchase.buyer_name ?? 'Customer'}
                    {purchase.buyer_email && <span className="text-gray-400"> · {purchase.buyer_email}</span>}
                    {purchase.order_number && <span className="text-gray-400"> · Order #{purchase.order_number}</span>}
                  </span>
                  {purchase.status === 'refunded' ? (
                    <span className="text-gray-400">
                      Refunded {purchase.refunded_amount_cents !== null && `$${centsToDollars(purchase.refunded_amount_cents)}`}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="text-brand-gold hover:underline"
                      onClick={() => setRefunding(refunding?.purchase_id === purchase.purchase_id ? undefined : purchase)}
                    >
                      Record refund
                    </button>
                  )}
                </div>
                <div className="text-gray-400">
                  {purchase.credits.map((c) => `${c.remaining} of ${c.quantity} ${c.service_name} left`).join(' · ')}
                  {purchase.expires_at && ` · ${purchase.expired ? 'expired' : 'use by'} ${new Date(purchase.expires_at).toLocaleDateString()}`}
                </div>
                {purchase.refund_note && <div className="text-gray-400 break-words">Note: {purchase.refund_note}</div>}
                {refunding?.purchase_id === purchase.purchase_id && (
                  <RefundForm
                    purchase={purchase}
                    onCancel={() => setRefunding(undefined)}
                    onDone={(message) => {
                      setRefunding(undefined);
                      onRefunded(message);
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

// Refunds happen outside the system — here we record what was refunded, stop
// the remaining credits being used, and optionally cancel sessions still to
// come.
function RefundForm({
  purchase,
  onCancel,
  onDone,
}: {
  purchase: PackagePurchase;
  onCancel: () => void;
  onDone: (message: string) => void;
}) {
  const [amount, setAmount] = useState(centsToDollars(purchase.price_cents));
  const [note, setNote] = useState('');
  const [cancelFuture, setCancelFuture] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function save() {
    const cents = dollarsToCents(amount);
    if (cents === null) return setError('Enter the amount refunded as a dollar amount, e.g. 1047.00.');
    setSaving(true);
    setError(undefined);
    try {
      const result = await callAdmin<{ cancelled_bookings: number }>('manage-organization', {
        action: 'refund_purchase',
        purchase_id: purchase.purchase_id,
        amount_cents: cents,
        note,
        cancel_future: cancelFuture,
      });
      onDone(
        `Refund of $${centsToDollars(cents)} recorded for ${purchase.buyer_name ?? 'the customer'}.${
          result.cancelled_bookings ? ` ${result.cancelled_bookings} upcoming session(s) cancelled.` : ''
        }`,
      );
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  }

  return (
    <div className="border border-white/15 rounded p-3 grid gap-2 mt-1">
      <p className="text-xs text-gray-400">
        No money moves here — refund it in your payment processor, then record it so the remaining sessions can't be
        used.
      </p>
      <label className="grid gap-1">
        <span>Amount refunded ($)</span>
        <input className={inputClass} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <label className="grid gap-1">
        <span>Note (optional)</span>
        <input className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why it was refunded" />
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={cancelFuture} onChange={(e) => setCancelFuture(e.target.checked)} />
        Cancel their sessions still to come
      </label>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={save} isDisabled={saving}>
          {saving ? 'Saving…' : 'Record refund'}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function PackageEditor({
  catalog,
  organizationId,
  pkg,
  onCancel,
  onDone,
}: {
  catalog: OrganizationCatalog;
  organizationId: string;
  pkg?: CatalogPackage;
  onCancel: () => void;
  onDone: (message: string) => void;
}) {
  const offered = offeredLessons(catalog, organizationId, true);
  const customers = useKnownCustomers(organizationId);
  const updateAccess = (index: number, change: Partial<AccessRule>) =>
    setForm((prev) => ({ ...prev, access: prev.access.map((a, j) => (j === index ? { ...a, ...change } : a)) }));
  // Lessons already in the package stay listed even if no longer offered, so
  // they can be seen and removed.
  const choices = [
    ...offered,
    ...catalog.lessons.filter((l) => pkg?.services.some((s) => s.service_id === l.id) && !offered.some((o) => o.id === l.id)),
  ];
  const [form, setForm] = useState<PackageForm>(() => ({
    name: pkg?.name ?? '',
    description: pkg?.description ?? '',
    price: pkg ? centsToDollars(pkg.price_cents) : '',
    active: pkg?.active ?? true,
    restricted: pkg?.restricted ?? true,
    access: pkg?.access ?? [],
    lessons: pkg
      ? pkg.services.map((s) => ({
          service_id: s.service_id,
          quantity: String(s.quantity),
          min_at_checkout: String(s.min_at_checkout),
        }))
      : [{ service_id: offered[0]?.id ?? '', quantity: '1', min_at_checkout: '1' }],
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const lessonName = (id: string) => catalog.lessons.find((l) => l.id === id)?.name ?? 'A lesson';
  const unused = choices.filter((c) => !form.lessons.some((l) => l.service_id === c.id));
  const separatePrice = form.lessons.reduce((total, row) => {
    const lesson = offered.find((o) => o.id === row.service_id);
    const quantity = Number(row.quantity);
    return lesson && Number.isInteger(quantity) && quantity > 0 ? total + lesson.price_cents * quantity : total;
  }, 0);

  const setLesson = (index: number, patch: Partial<LessonRow>) =>
    setForm((prev) => ({ ...prev, lessons: prev.lessons.map((l, i) => (i === index ? { ...l, ...patch } : l)) }));

  async function save() {
    setError(undefined);
    const price = dollarsToCents(form.price);
    if (!form.name.trim()) return setError('Give the package a name.');
    if (price === null) return setError('Enter the package price as a dollar amount, e.g. 999.00.');
    if (form.lessons.length === 0) return setError('Add at least one lesson.');
    for (const row of form.lessons) {
      const quantity = Number(row.quantity);
      const min = Number(row.min_at_checkout);
      if (!Number.isInteger(quantity) || quantity < 1) return setError(`${lessonName(row.service_id)}: the quantity must be at least 1.`);
      if (!Number.isInteger(min) || min < 0 || min > quantity) {
        return setError(`${lessonName(row.service_id)}: the number at checkout must be between 0 and ${quantity}.`);
      }
    }
    setSaving(true);
    try {
      await callAdmin('manage-organization', {
        action: 'save_package',
        package: {
          id: pkg?.id,
          organization_id: organizationId,
          name: form.name,
          description: form.description,
          price_cents: price,
          active: form.active,
          restricted: form.restricted,
        },
        services: form.lessons.map((l) => ({
          service_id: l.service_id,
          quantity: Number(l.quantity),
          min_at_checkout: Number(l.min_at_checkout),
        })),
        access: form.access.filter((a) => a.name.trim() || a.email.trim()),
      });
      onDone(`${pkg ? 'Saved' : 'Added'} ${form.name.trim()}.`);
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  }

  async function remove() {
    if (!pkg || !window.confirm(`Delete ${pkg.name}? This can't be undone.`)) return;
    setSaving(true);
    setError(undefined);
    try {
      await callAdmin('manage-organization', { action: 'delete_package', package_id: pkg.id });
      onDone(`Deleted ${pkg.name}.`);
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  }

  return (
    <section className="border border-brand-gold/60 rounded p-4 grid gap-4" aria-label={pkg ? `Edit ${pkg.name}` : 'New package'}>
      <h2 className="font-medium">{pkg ? `Edit ${pkg.name}` : 'New package'}</h2>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <label className="grid gap-1 text-sm">
          <span>Name</span>
          <input className={inputClass} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </label>
        <label className="grid gap-1 text-sm">
          <span>Price ($)</span>
          <input className={inputClass} inputMode="decimal" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} />
        </label>
      </div>
      <label className="grid gap-1 text-sm">
        <span>Description (optional)</span>
        <textarea
          className="border rounded px-3 py-2 min-h-[4rem] w-full min-w-0"
          value={form.description}
          onChange={(e) => setForm({ ...form, description: e.target.value })}
        />
      </label>

      <fieldset className="grid gap-2">
        <legend className="text-sm font-medium mb-1">Lessons</legend>
        {form.lessons.map((row, index) => (
          <div
            key={index}
            className="grid gap-2 items-end sm:grid-cols-[minmax(0,1fr)_6rem_8rem_auto] border-b border-white/10 pb-2 sm:border-0 sm:pb-0"
          >
            <label className="grid gap-1 text-sm min-w-0">
              <span className="sm:sr-only">Lesson</span>
              <select
                className="border rounded px-3 py-2 w-full min-w-0"
                value={row.service_id}
                onChange={(e) => setLesson(index, { service_id: e.target.value })}
              >
                {choices
                  .filter((c) => c.id === row.service_id || !form.lessons.some((l) => l.service_id === c.id))
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                      {offered.some((o) => o.id === c.id) ? '' : ' (not offered)'}
                    </option>
                  ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm">
              <span>Quantity</span>
              <input
                className={inputClass}
                inputMode="numeric"
                value={row.quantity}
                onChange={(e) => setLesson(index, { quantity: e.target.value })}
              />
            </label>
            <label className="grid gap-1 text-sm">
              <span>At checkout</span>
              <input
                className={inputClass}
                inputMode="numeric"
                value={row.min_at_checkout}
                onChange={(e) => setLesson(index, { min_at_checkout: e.target.value })}
              />
            </label>
            <button
              type="button"
              className="text-sm text-gray-400 hover:text-red-400 justify-self-start px-1 py-2 disabled:opacity-40"
              disabled={form.lessons.length === 1}
              onClick={() => setForm((prev) => ({ ...prev, lessons: prev.lessons.filter((_, i) => i !== index) }))}
            >
              Remove
            </button>
          </div>
        ))}
        {unused.length > 0 && (
          <button
            type="button"
            className="text-sm text-gray-300 hover:text-brand-gold justify-self-start"
            onClick={() =>
              setForm((prev) => ({
                ...prev,
                lessons: [...prev.lessons, { service_id: unused[0].id, quantity: '1', min_at_checkout: '0' }],
              }))
            }
          >
            + Add lesson
          </button>
        )}
        <p className="text-xs text-gray-400">
          "At checkout" is how many of that lesson the buyer must schedule when buying (0 lets them schedule all of them
          later).
          {separatePrice > 0 && <> Bought separately at your prices, these lessons cost ${centsToDollars(separatePrice)}.</>}
        </p>
      </fieldset>

      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} />
        Active — customers can buy this package
      </label>

      <fieldset className="grid gap-2">
        <legend className="text-sm font-medium mb-1">Who can see it</legend>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name={`visibility-${pkg?.id ?? 'new'}`}
            checked={form.restricted}
            onChange={() => setForm({ ...form, restricted: true })}
          />
          Invitation only — just the customers listed below
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name={`visibility-${pkg?.id ?? 'new'}`}
            checked={!form.restricted}
            onChange={() => setForm({ ...form, restricted: false })}
          />
          Everyone
        </label>
        {form.restricted && (
          <>
            <p className="text-xs text-gray-400">
              Fill in a name, an email, or both. With both, the customer must match both. Email is checked against their
              signed-in account; a name they set themselves.
            </p>
            {form.access.map((rule, i) => (
              <div key={i} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] items-center">
                <CustomerInput
                  field="name"
                  className={inputClass}
                  placeholder="Customer name"
                  aria-label="Customer name"
                  customers={customers}
                  value={rule.name}
                  onChange={(name) => updateAccess(i, { name })}
                  onPick={(c) => updateAccess(i, { name: c.name, email: c.email })}
                />
                <CustomerInput
                  field="email"
                  className={inputClass}
                  placeholder="Customer email"
                  aria-label="Customer email"
                  customers={customers}
                  value={rule.email}
                  onChange={(email) => updateAccess(i, { email })}
                  onPick={(c) => updateAccess(i, { name: c.name, email: c.email })}
                />
                <input
                  className={inputClass}
                  placeholder="Note (optional)"
                  aria-label="Note"
                  value={rule.note}
                  onChange={(e) => updateAccess(i, { note: e.target.value })}
                />
                <button
                  type="button"
                  className="text-sm text-gray-400 hover:text-red-400 justify-self-start px-1 py-2"
                  onClick={() => setForm((prev) => ({ ...prev, access: prev.access.filter((_, j) => j !== i) }))}
                >
                  Remove
                </button>
              </div>
            ))}
            {form.access.length === 0 && <p className="text-sm text-gray-400">Nobody can see this package yet.</p>}
            <button
              type="button"
              className="text-sm text-gray-300 hover:text-brand-gold justify-self-start"
              onClick={() => setForm((prev) => ({ ...prev, access: [...prev.access, { ...BLANK_RULE }] }))}
            >
              + Add customer
            </button>
          </>
        )}
      </fieldset>

      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={save} isDisabled={saving}>
          {saving ? 'Saving…' : pkg ? 'Save package' : 'Add package'}
        </Button>
        <Button variant="outline" onClick={onCancel} isDisabled={saving}>
          Cancel
        </Button>
        {pkg &&
          (pkg.deletable ? (
            <button type="button" className="text-sm text-red-400 hover:underline disabled:opacity-50" disabled={saving} onClick={remove}>
              Delete package
            </button>
          ) : (
            <span className="text-xs text-gray-400">
              {pkg.purchase_count > 0 ? `Bought ${pkg.purchase_count} ${plural(pkg.purchase_count, 'time')}` : 'Checked out before'}, so it
              can be deactivated but not deleted.
            </span>
          ))}
      </div>
    </section>
  );
}
