import { useEffect, useState } from 'react';
import { Button } from '../components/ui/button';
import OrganizationSelect, { useSelectedOrganization } from '../components/dashboard/OrganizationSelect';
import { callAdmin, centsToDollars, dollarsToCents, inputClass } from '../lib/adminApi';
import { formatDuration } from '../lib/bookingDetails';
import { OrganizationCatalog, useOrganizationCatalog } from '../lib/organizationCatalog';

interface Row {
  service_id: string;
  offered: boolean;
  price: string;
}

// Lesson Pricing: which lessons from the shared catalog an organization
// offers, and what its customers pay for each. For org admins (their own
// organization) and site admins (any). A coach can only teach, and a package
// can only include, a lesson their organization offers. The catalog itself —
// names, durations, riders, locations — is managed by site admins on Services.
export default function LessonPricing() {
  const { data, error, reload } = useOrganizationCatalog();
  const [organizationId, setOrganizationId] = useSelectedOrganization(data?.organizations);

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Service Pricing</h1>
      <p className="text-sm text-gray-400 mb-4">
        Choose the services your organization offers and set each price. That's the price customers pay when they buy
        from your providers. A service that isn't offered can't be bought, provided or put in a package. Services
        with one price everywhere, set on Services, aren't listed here.
      </p>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load service pricing: {error}
        </p>
      )}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {data && (
        <>
          <OrganizationSelect organizations={data.organizations} value={organizationId} onChange={setOrganizationId} />
          {organizationId && <PricingForm key={organizationId} catalog={data} organizationId={organizationId} onSaved={reload} />}
        </>
      )}
    </div>
  );
}

// Only the services each organization prices for itself.
const pricedHere = (catalog: OrganizationCatalog) => catalog.lessons.filter((lesson) => lesson.per_organization_pricing);

function rowsFor(catalog: OrganizationCatalog, organizationId: string): Row[] {
  return pricedHere(catalog).map((lesson) => {
    const offering = lesson.offerings.find((o) => o.organization_id === organizationId);
    return {
      service_id: lesson.id,
      offered: !!offering?.offered,
      price: centsToDollars(offering?.price_cents ?? lesson.default_price_cents),
    };
  });
}

function PricingForm({
  catalog,
  organizationId,
  onSaved,
}: {
  catalog: OrganizationCatalog;
  organizationId: string;
  onSaved: () => void;
}) {
  const saved = rowsFor(catalog, organizationId);
  const [rows, setRows] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();
  useEffect(() => setRows(rowsFor(catalog, organizationId)), [catalog, organizationId]);

  const changed = JSON.stringify(rows) !== JSON.stringify(saved);
  const update = (serviceId: string, patch: Partial<Row>) => {
    setStatus(undefined);
    setRows((prev) => prev.map((r) => (r.service_id === serviceId ? { ...r, ...patch } : r)));
  };

  async function save() {
    const lessonName = (id: string) => catalog.lessons.find((l) => l.id === id)?.name ?? 'A service';
    const bad = rows.find((r) => r.offered && dollarsToCents(r.price) === null);
    if (bad) {
      setStatus({ ok: false, text: `${lessonName(bad.service_id)}: enter the price as a dollar amount, e.g. 349.00.` });
      return;
    }
    setSaving(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-organization', {
        action: 'save_offerings',
        organization_id: organizationId,
        offerings: rows.map((r) => ({
          service_id: r.service_id,
          offered: r.offered,
          price_cents: r.offered ? dollarsToCents(r.price) : null,
        })),
      });
      setStatus({ ok: true, text: 'Saved!' });
      onSaved();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="Services offered" className="grid gap-4">
      <ul className="border border-white/15 rounded divide-y divide-white/10">
        {pricedHere(catalog).map((lesson) => {
          const row = rows.find((r) => r.service_id === lesson.id)!;
          return (
            <li key={lesson.id} className="grid gap-3 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_10rem] sm:items-center">
              <label className="flex items-start gap-3 text-sm min-w-0">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={row.offered}
                  onChange={(e) => update(lesson.id, { offered: e.target.checked })}
                />
                <span className="min-w-0">
                  <span className="block font-medium break-words">
                    {lesson.name}
                    {!lesson.active && <span className="ml-2 rounded px-2 py-0.5 text-xs bg-white/10">Inactive in catalog</span>}
                  </span>
                  <span className="block text-gray-400">
                    {[
                      lesson.category,
                      lesson.scheduled && formatDuration(lesson.duration_minutes),
                      lesson.scheduled && `up to ${lesson.max_riders} ${lesson.max_riders === 1 ? 'rider' : 'riders'}`,
                      `default $${centsToDollars(lesson.default_price_cents)}`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
              </label>
              <label className="grid gap-1 text-sm">
                <span className="sr-only">{lesson.name} price</span>
                <span className="flex items-center gap-2">
                  <span className={row.offered ? '' : 'text-gray-500'}>$</span>
                  <input
                    className={inputClass}
                    inputMode="decimal"
                    aria-label={`${lesson.name} price`}
                    disabled={!row.offered}
                    value={row.price}
                    onChange={(e) => update(lesson.id, { price: e.target.value })}
                  />
                </span>
              </label>
            </li>
          );
        })}
        {pricedHere(catalog).length === 0 && <li className="px-4 py-3 text-sm text-gray-400">No services are priced by each organization.</li>}
      </ul>

      {status && (
        <p className={`text-sm ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
      <div>
        <Button onClick={save} isDisabled={saving || !changed}>
          {saving ? 'Saving…' : 'Save pricing'}
        </Button>
      </div>
    </section>
  );
}
