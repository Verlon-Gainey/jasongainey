import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { Button } from '../components/ui/button';
import OrganizationSelect, { useSelectedOrganization } from '../components/dashboard/OrganizationSelect';
import { inputClass } from '../lib/adminApi';
import CustomerInput from '../components/CustomerInput';
import { useKnownCustomers } from '../lib/knownCustomers';
import { OrganizationCatalog, offeredLessons, useOrganizationCatalog } from '../lib/organizationCatalog';

interface BuyerRule {
  name: string;
  email: string;
  note: string;
}

const BLANK_BUYER: BuyerRule = { name: '', email: '', note: '' };

// Check payments, per organization (migration 0033). Checkout offers "Check
// payments" when the organization accepts checks (Payment Methods) and the
// lesson or package being bought is enabled below, or the buyer matches one
// of the organization's buyer entries — see check_payment_allowed and
// check_payment_allowed_for_package, which create-booking re-checks. Buyer
// matching is case-insensitive; an entry with both a name and an email
// requires both to match.
//
// For org admins (their own organization) and site admins (any). Saves
// replace the organization's rules atomically through the
// set_check_payment_settings RPC, which checks org admin rights itself.
export default function AdminCheckPayments() {
  const { data, error } = useOrganizationCatalog();
  const [organizationId, setOrganizationId] = useSelectedOrganization(data?.organizations);

  return (
    <div className="max-w-3xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Check Payments</h1>
      <p className="text-sm text-gray-400 mb-4">
        Checkout offers "Check payments" when the service or package being bought is enabled below, or when the buyer
        matches one of the buyer entries. Check orders are booked as unpaid. Checks must also be turned on for the
        organization under Payment Methods.
      </p>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load check payments: {error}
        </p>
      )}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {data && (
        <>
          <OrganizationSelect organizations={data.organizations} value={organizationId} onChange={setOrganizationId} />
          {organizationId && <CheckPaymentRules key={organizationId} catalog={data} organizationId={organizationId} />}
        </>
      )}
    </div>
  );
}

function CheckPaymentRules({ catalog, organizationId }: { catalog: OrganizationCatalog; organizationId: string }) {
  const lessons = offeredLessons(catalog, organizationId);
  const packages = catalog.packages.filter((p) => p.organization_id === organizationId);
  const [lessonIds, setLessonIds] = useState<Set<string>>(new Set());
  const [packageIds, setPackageIds] = useState<Set<string>>(new Set());
  const [buyers, setBuyers] = useState<BuyerRule[]>([]);
  const customers = useKnownCustomers(organizationId);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  useEffect(() => {
    Promise.all([
      supabase.from('check_payment_services').select('service_id').eq('organization_id', organizationId),
      supabase.from('check_payment_packages').select('package_id, packages!inner(organization_id)').eq('packages.organization_id', organizationId),
      supabase.from('check_payment_buyers').select('name, email, note').eq('organization_id', organizationId).order('created_at'),
    ]).then(([lessonRows, packageRows, buyerRows]) => {
      const failed = [lessonRows, packageRows, buyerRows].find((r) => r.error);
      if (failed?.error) setStatus({ ok: false, text: `Couldn't load the rules: ${failed.error.message}` });
      setLessonIds(new Set((lessonRows.data ?? []).map((r) => r.service_id)));
      setPackageIds(new Set((packageRows.data ?? []).map((r) => r.package_id)));
      setBuyers((buyerRows.data ?? []).map((b) => ({ name: b.name ?? '', email: b.email ?? '', note: b.note ?? '' })));
      setLoading(false);
    });
  }, [organizationId]);

  const toggle = (set: Set<string>, update: (next: Set<string>) => void, id: string) => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    update(next);
  };

  function updateBuyer(index: number, change: Partial<BuyerRule>) {
    setBuyers((prev) => prev.map((b, i) => (i === index ? { ...b, ...change } : b)));
  }

  async function save() {
    // A row with neither a name nor an email can't match anyone — drop it
    // here too, so the page shows exactly what was saved.
    const cleaned = buyers.filter((b) => b.name.trim() || b.email.trim());
    setSaving(true);
    setStatus(undefined);
    const { error } = await supabase.rpc('set_check_payment_settings', {
      p_organization_id: organizationId,
      // Only lessons the organization still offers are kept.
      p_service_ids: [...lessonIds].filter((id) => lessons.some((l) => l.id === id)),
      p_buyers: cleaned,
      p_package_ids: [...packageIds],
    });
    setSaving(false);
    if (error) {
      setStatus({ ok: false, text: error.message });
    } else {
      setBuyers(cleaned);
      setStatus({ ok: true, text: 'Saved!' });
    }
  }

  if (loading) return <p className="text-sm text-gray-400">Loading…</p>;

  return (
    <>
      <section className="border border-white/15 rounded p-4 mb-4" aria-labelledby="check-lessons">
        <h2 id="check-lessons" className="font-medium mb-3">
          Services
        </h2>
        <div className="grid gap-2">
          {lessons.map((l) => (
            <label key={l.id} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={lessonIds.has(l.id)} onChange={() => toggle(lessonIds, setLessonIds, l.id)} />
              {l.name}
            </label>
          ))}
          {lessons.length === 0 && (
            <p className="text-sm text-gray-400">
              No services offered yet —{' '}
              <Link to={`/lesson-pricing?org=${organizationId}`} className="underline hover:text-brand-gold">
                Service Pricing
              </Link>
              .
            </p>
          )}
        </div>
      </section>

      <section className="border border-white/15 rounded p-4 mb-4" aria-labelledby="check-packages">
        <h2 id="check-packages" className="font-medium mb-3">
          Packages
        </h2>
        <div className="grid gap-2">
          {packages.map((p) => (
            <label key={p.id} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={packageIds.has(p.id)} onChange={() => toggle(packageIds, setPackageIds, p.id)} />
              {p.name}
              {!p.active && <span className="rounded px-2 py-0.5 text-xs bg-white/10">Inactive</span>}
            </label>
          ))}
          {packages.length === 0 && <p className="text-sm text-gray-400">No packages yet.</p>}
        </div>
      </section>

      <section className="border border-white/15 rounded p-4 mb-4" aria-labelledby="check-buyers">
        <h2 id="check-buyers" className="font-medium mb-1">
          Buyers
        </h2>
        <p className="text-sm text-gray-400 mb-3">Fill in a name, an email, or both. With both, the buyer must match both.</p>
        {buyers.map((b, i) => (
          <div key={i} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] items-center mb-2">
            <CustomerInput
              field="name"
              className={inputClass}
              placeholder="Buyer name"
              aria-label="Buyer name"
              customers={customers}
              value={b.name}
              onChange={(name) => updateBuyer(i, { name })}
              onPick={(c) => updateBuyer(i, { name: c.name, email: c.email })}
            />
            <CustomerInput
              field="email"
              className={inputClass}
              placeholder="Buyer email"
              aria-label="Buyer email"
              customers={customers}
              value={b.email}
              onChange={(email) => updateBuyer(i, { email })}
              onPick={(c) => updateBuyer(i, { name: c.name, email: c.email })}
            />
            <input className={inputClass} placeholder="Note (optional)" aria-label="Note" value={b.note} onChange={(e) => updateBuyer(i, { note: e.target.value })} />
            <button
              type="button"
              className="text-sm text-gray-400 hover:text-red-500 justify-self-start px-1"
              onClick={() => setBuyers((prev) => prev.filter((_, j) => j !== i))}
            >
              Remove
            </button>
          </div>
        ))}
        <button type="button" className="text-sm text-gray-300 hover:text-brand-gold" onClick={() => setBuyers((prev) => [...prev, { ...BLANK_BUYER }])}>
          + Add buyer
        </button>
      </section>

      {status && (
        <p className={`text-sm mb-2 ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
      <Button onClick={save} isDisabled={saving}>
        {saving ? 'Saving…' : 'Save'}
      </Button>
    </>
  );
}
