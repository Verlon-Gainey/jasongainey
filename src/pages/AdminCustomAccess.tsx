import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { Button } from '../components/ui/button';
import { inputClass } from '../lib/adminApi';
import CustomerInput from '../components/CustomerInput';
import { useKnownCustomers } from '../lib/knownCustomers';

interface AccessRule {
  name: string;
  email: string;
  note: string;
}

interface RestrictedLesson {
  id: string;
  name: string;
}

const BLANK_RULE: AccessRule = { name: '', email: '', note: '' };

// Restricted Access (migration 0034): for each invitation-only lesson, which
// customers may see and book it. A customer is matched by name, email or
// both — an entry with both must match both — ignoring capitals and extra
// spaces, against their signed-in account. The lesson stays hidden from
// everyone else, on every Book Now link, and create-booking re-checks it.
//
// A lesson is made invitation only on the Services page. Packages have their
// own list, set by their organization's org admins on the Packages page.
//
// Saves replace one lesson's whole list through set_lesson_access, which
// checks the site admin role itself and records the change in the audit log.
export default function AdminCustomAccess() {
  const [params, setParams] = useSearchParams();
  const [lessons, setLessons] = useState<RestrictedLesson[]>();
  const [error, setError] = useState<string>();

  const requested = params.get('lesson');
  const lessonId = lessons?.some((l) => l.id === requested) ? requested! : lessons?.[0]?.id ?? '';

  useEffect(() => {
    supabase
      .from('services')
      .select('id, name')
      .eq('restricted', true)
      .order('name')
      .then(({ data, error: loadError }) => {
        if (loadError) setError(loadError.message);
        setLessons(data ?? []);
      });
  }, []);

  return (
    <div className="max-w-3xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Restricted Access</h1>
      <p className="text-sm text-gray-400 mb-6">
        Invitation-only services are hidden from everyone except the customers listed here, who see them on every Buy
        Now link once signed in. Mark a service invitation only on{' '}
        <Link to="/admin/lessons" className="text-brand-gold hover:underline">
          Services
        </Link>
        . Packages have their own list, on the Packages page.
      </p>

      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load the services: {error}
        </p>
      )}
      {!lessons && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {lessons?.length === 0 && <p className="text-sm text-gray-400">No services are invitation only.</p>}

      {lessons && lessons.length > 0 && (
        <>
          {lessons.length > 1 && (
            <label className="text-sm flex flex-wrap items-center gap-2 mb-4">
              <span className="text-gray-400">Service</span>
              <select
                className="border rounded px-3 py-2 max-w-full"
                value={lessonId}
                onChange={(e) => setParams({ lesson: e.target.value }, { replace: true })}
              >
                {lessons.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {lessonId && <LessonRules key={lessonId} lesson={lessons.find((l) => l.id === lessonId)!} />}
        </>
      )}
    </div>
  );
}

function LessonRules({ lesson }: { lesson: RestrictedLesson }) {
  const [rules, setRules] = useState<AccessRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();
  const customers = useKnownCustomers();

  useEffect(() => {
    supabase
      .from('lesson_access')
      .select('name, email, note')
      .eq('service_id', lesson.id)
      .order('granted_at')
      .then(({ data, error }) => {
        if (error) setStatus({ ok: false, text: `Couldn't load the list: ${error.message}` });
        setRules((data ?? []).map((r) => ({ name: r.name ?? '', email: r.email ?? '', note: r.note ?? '' })));
        setLoading(false);
      });
  }, [lesson.id]);

  function update(index: number, change: Partial<AccessRule>) {
    setStatus(undefined);
    setRules((prev) => prev.map((r, i) => (i === index ? { ...r, ...change } : r)));
  }

  async function save() {
    // An entry with neither a name nor an email can't match anyone — drop it
    // here too, so the page shows exactly what was saved.
    const cleaned = rules.filter((r) => r.name.trim() || r.email.trim());
    setSaving(true);
    setStatus(undefined);
    const { error } = await supabase.rpc('set_lesson_access', { p_service_id: lesson.id, p_rules: cleaned });
    setSaving(false);
    if (error) {
      setStatus({ ok: false, text: error.message });
    } else {
      setRules(cleaned);
      setStatus({ ok: true, text: cleaned.length === 0 ? 'Saved. Nobody can see this service.' : 'Saved!' });
    }
  }

  if (loading) return <p className="text-sm text-gray-400">Loading…</p>;

  return (
    <section className="border border-white/15 rounded p-4" aria-label={`Customers allowed ${lesson.name}`}>
      <h2 className="font-medium mb-1">{lesson.name}</h2>
      <p className="text-sm text-gray-400 mb-3">
        Fill in a name, an email, or both. With both, the customer must match both. Email is checked against their
        signed-in account; a name they set themselves.
      </p>
      {rules.map((rule, i) => (
        <div key={i} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] items-center mb-2">
          <CustomerInput
            field="name"
            className={inputClass}
            placeholder="Customer name"
            aria-label="Customer name"
            customers={customers}
            value={rule.name}
            onChange={(name) => update(i, { name })}
            onPick={(c) => update(i, { name: c.name, email: c.email })}
          />
          <CustomerInput
            field="email"
            className={inputClass}
            placeholder="Customer email"
            aria-label="Customer email"
            customers={customers}
            value={rule.email}
            onChange={(email) => update(i, { email })}
            onPick={(c) => update(i, { name: c.name, email: c.email })}
          />
          <input className={inputClass} placeholder="Note (optional)" aria-label="Note" value={rule.note} onChange={(e) => update(i, { note: e.target.value })} />
          <button
            type="button"
            className="text-sm text-gray-400 hover:text-red-500 justify-self-start px-1"
            onClick={() => setRules((prev) => prev.filter((_, j) => j !== i))}
          >
            Remove
          </button>
        </div>
      ))}
      {rules.length === 0 && <p className="text-sm text-gray-400 mb-2">Nobody can see this service yet.</p>}
      <button type="button" className="text-sm text-gray-300 hover:text-brand-gold" onClick={() => setRules((prev) => [...prev, { ...BLANK_RULE }])}>
        + Add customer
      </button>

      {status && (
        <p className={`text-sm mt-3 ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
      <div className="mt-3">
        <Button onClick={save} isDisabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </section>
  );
}
