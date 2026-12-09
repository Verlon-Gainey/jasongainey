import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { callAdmin, inputClass, TIMEZONES } from '../lib/adminApi';

interface Organization {
  id: string;
  name: string;
  active: boolean;
  /** A new provider starts in it. */
  timezone: string;
  provider_count: number;
}

interface CoachSummary {
  id: string;
  name: string;
  email: string | null;
  timezone: string;
  active: boolean;
  is_org_admin: boolean;
  organization_id: string | null;
  slug: string;
  /** Shared by a person's records in different organizations. */
  person_id: string;
  type_ids: string[];
  /** Their canonical web page, under their first type. */
  path: string | null;
  calendar_connected: boolean;
  login: { status: 'none' | 'invited' | 'active'; email: string | null; last_sign_in_at: string | null };
}

interface ProviderTypeSummary {
  id: string;
  name: string;
  name_plural: string;
}

interface ListData {
  organizations: Organization[];
  coaches: CoachSummary[];
  provider_types: ProviderTypeSummary[];
}

export const LOGIN_LABELS = { none: 'No login', invited: 'Invite sent', active: 'Can sign in' } as const;

// Organizations & Providers: add, rename and switch organizations on or off,
// see every provider with their types, login and calendar status, and add a
// provider — optionally emailing them an invite to set up their login right
// away. Each provider's services, locations and hours are on their own page.
//
// Active, for an organization and for a provider, is what customers see:
// every active provider of an active organization can be booked and is on the
// public site, with a page under each provider type they hold.
export default function AdminOrganizations() {
  const [data, setData] = useState<ListData>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const load = useCallback(async () => {
    try {
      setData(await callAdmin<ListData>('manage-coaches', { action: 'list' }));
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const groups = data
    ? [
        ...data.organizations.map((o) => ({
          id: o.id,
          name: o.name,
          active: o.active,
          coaches: data.coaches.filter((c) => c.organization_id === o.id),
        })),
        { id: '', name: 'No organization', active: true, coaches: data.coaches.filter((c) => !c.organization_id) },
      ].filter((g) => g.id || g.coaches.length > 0)
    : [];

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-xl font-semibold">Organizations & Providers</h1>
      </div>
      <p className="text-sm text-gray-400 mb-6">
        Organizations own their providers, payment methods and scheduling settings. Org admins manage their own
        organization. Customers can book, and see on the website, every active provider of an active organization.
      </p>

      {error && <p className="text-sm text-red-400 mb-4">Couldn't load organizations: {error}</p>}
      {notice && (
        <p className="text-sm mb-4 border border-green-700/60 bg-green-900/30 rounded px-3 py-2" role="status">
          {notice}
        </p>
      )}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}

      {data && (
        <>
          <section className="border rounded p-4 mb-6" aria-label="Organizations">
            <h2 className="font-medium mb-3">Organizations</h2>
            <div className="grid gap-3">
              {data.organizations.map((org) => (
                <OrganizationRow key={org.id} org={org} onSaved={load} />
              ))}
              <AddOrganization onAdded={(name) => { setNotice(`Added ${name}.`); load(); }} />
            </div>
          </section>

          <AddCoach organizations={data.organizations} providerTypes={data.provider_types} onAdded={(message) => { setNotice(message); load(); }} />

          {groups.map((group) => (
            <section key={group.id || 'none'} className="mb-6" aria-label={`Providers — ${group.name}`}>
              <h2 className="font-medium mb-2">
                Providers — {group.name}
                {!group.active && <span className="ml-2 text-xs font-normal text-gray-400">organization inactive</span>}
              </h2>
              {group.coaches.length === 0 ? (
                <p className="text-sm text-gray-400">No providers yet.</p>
              ) : (
                <div className="border rounded divide-y divide-white/10">
                  {group.coaches.map((coach) => (
                    <div key={coach.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm" aria-label={coach.name}>
                      <div className="min-w-0">
                        <Link to={`/admin/providers/${coach.id}`} className="font-medium hover:text-brand-gold">
                          {coach.name}
                        </Link>
                        <div className="text-gray-400 truncate">{coach.email ?? 'No email'}</div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        {data.provider_types
                          .filter((t) => coach.type_ids.includes(t.id))
                          .map((t) => (
                            <span key={t.id} className="rounded px-2 py-0.5 bg-white/10">
                              {t.name}
                            </span>
                          ))}
                        {data.coaches
                          .filter((other) => other.person_id === coach.person_id && other.id !== coach.id)
                          .map((other) => (
                            <Link key={other.id} to={`/admin/providers/${other.id}`} className="rounded px-2 py-0.5 bg-white/10 hover:text-brand-gold">
                              Also at {data.organizations.find((o) => o.id === other.organization_id)?.name ?? 'no organization'}
                            </Link>
                          ))}
                        {!coach.active && <span className="rounded px-2 py-0.5 bg-white/10">Inactive</span>}
                        {coach.is_org_admin && <span className="rounded px-2 py-0.5 bg-white/10">Org admin</span>}
                        <span className={`rounded px-2 py-0.5 ${coach.login.status === 'active' ? 'bg-green-700/80 text-white' : 'bg-white/10'}`}>
                          {LOGIN_LABELS[coach.login.status]}
                        </span>
                        <span className="rounded px-2 py-0.5 bg-white/10">
                          {coach.calendar_connected ? 'Calendar connected' : 'Calendar not connected'}
                        </span>
                        {coach.active && group.active && coach.path && (
                          <Link to={coach.path} className="text-brand-gold hover:underline text-sm">
                            Web page
                          </Link>
                        )}
                        <Link to={`/admin/providers/${coach.id}`} className="text-brand-gold hover:underline text-sm">
                          Manage
                        </Link>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          ))}
        </>
      )}
    </div>
  );
}

function OrganizationRow({ org, onSaved }: { org: Organization; onSaved: () => void }) {
  const [name, setName] = useState(org.name);
  const [active, setActive] = useState(org.active);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();
  useEffect(() => setName(org.name), [org.name]);
  useEffect(() => setActive(org.active), [org.active]);
  const changed = name.trim() !== org.name || active !== org.active;

  async function save() {
    setSaving(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-coaches', { action: 'save_organization', organization_id: org.id, name, active });
      setStatus({ ok: true, text: 'Saved!' });
      onSaved();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <input className={inputClass} aria-label={`Name of ${org.name}`} value={name} onChange={(e) => setName(e.target.value)} />
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="flex items-center gap-1.5" title="Off: none of its providers can be booked or appear on the website">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
          Active
        </label>
        {changed && (
          <Button onClick={save} isDisabled={saving || !name.trim()}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        )}
        <span className="text-gray-400">
          {org.provider_count} {org.provider_count === 1 ? 'provider' : 'providers'}
        </span>
        <Link to="/admin/payment-methods" className="text-brand-gold hover:underline">
          Payments
        </Link>
        <Link to="/admin/settings" className="text-brand-gold hover:underline">
          Scheduling
        </Link>
      </div>
      {status && (
        <p className={`text-xs sm:col-span-2 ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
    </div>
  );
}

function AddOrganization({ onAdded }: { onAdded: (name: string) => void }) {
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function add(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      await callAdmin('manage-coaches', { action: 'save_organization', name });
      onAdded(name.trim());
      setName('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={add} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] border-t border-white/10 pt-3">
      <input className={inputClass} placeholder="New organization name" aria-label="New organization name" value={name} onChange={(e) => setName(e.target.value)} />
      <Button type="submit" isDisabled={saving || !name.trim()}>
        {saving ? 'Adding…' : '+ Add organization'}
      </Button>
      {error && <p className="text-xs text-red-400 sm:col-span-2" role="alert">{error}</p>}
    </form>
  );
}

function AddCoach({
  organizations,
  providerTypes,
  onAdded,
}: {
  organizations: Organization[];
  providerTypes: ProviderTypeSummary[];
  onAdded: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // The timezone follows the organization chosen, which a provider can then differ from.
  const blank = { name: '', email: '', timezone: '', organization_id: '', provider_type_ids: [] as string[], invite: true };
  const [form, setForm] = useState(blank);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function add(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      const { provider_id } = await callAdmin<{ provider_id: string }>('manage-coaches', {
        action: 'save_provider',
        name: form.name,
        email: form.email,
        timezone: form.timezone,
        organization_id: form.organization_id,
        provider_type_ids: form.provider_type_ids,
        active: true,
      });
      let message = `Added ${form.name.trim()}.`;
      if (form.invite) {
        try {
          const invite = await callAdmin<{ sent: boolean; email: string }>('manage-coaches', { action: 'invite', provider_id });
          message += invite.sent
            ? ` An invite was emailed to ${invite.email}.`
            : ` The invite email to ${invite.email} could not be sent — check the Audit Log, then resend it from the provider's page.`;
        } catch (inviteError) {
          message += ` The invite wasn't sent: ${(inviteError as Error).message}`;
        }
      }
      onAdded(message);
      setForm(blank);
      setOpen(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <div className="mb-6">
        <Button onClick={() => setOpen(true)}>+ Add provider</Button>
      </div>
    );
  }

  return (
    <form onSubmit={add} className="border rounded p-4 mb-6 grid gap-3" aria-label="Add provider">
      <h2 className="font-medium">Add provider</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">
          <span>Name</span>
          <input className={inputClass} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </label>
        <label className="grid gap-1 text-sm">
          <span>Email</span>
          <input type="email" className={inputClass} value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        </label>
        <label className="grid gap-1 text-sm">
          <span>Organization</span>
          <select
            className="border rounded px-3 py-2"
            value={form.organization_id}
            onChange={(e) => {
              const organization = organizations.find((o) => o.id === e.target.value);
              setForm({ ...form, organization_id: e.target.value, timezone: organization?.timezone ?? form.timezone });
            }}
          >
            <option value="">Choose…</option>
            {organizations.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          <span>Timezone</span>
          <select className="border rounded px-3 py-2" value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })}>
            {!form.timezone && <option value="">Choose the organization first</option>}
            {TIMEZONES.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="grid gap-1 text-sm sm:col-span-2">
          <legend className="mb-1">Provider types</legend>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {providerTypes.map((t) => (
              <label key={t.id} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.provider_type_ids.includes(t.id)}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      provider_type_ids: e.target.checked
                        ? [...form.provider_type_ids, t.id]
                        : form.provider_type_ids.filter((id) => id !== t.id),
                    })
                  }
                />
                <span>{t.name}</span>
              </label>
            ))}
          </div>
        </fieldset>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={form.invite} onChange={(e) => setForm({ ...form, invite: e.target.checked })} />
        Email an invite to set up their login
      </label>
      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          isDisabled={saving || !form.name.trim() || !form.email.trim() || !form.organization_id || !form.provider_type_ids.length}
        >
          {saving ? 'Adding…' : 'Add provider'}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      <p className="text-xs text-gray-400">After adding, set their services (and, for scheduled ones, locations and hours) on their page.</p>
    </form>
  );
}
