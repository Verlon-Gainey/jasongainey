import { useEffect, useState } from 'react';
import { Button } from '../components/ui/button';
import { callAdmin, inputClass, TIMEZONES } from '../lib/adminApi';

interface Profile {
  id: string;
  name: string;
  timezone: string;
  contact_email: string | null;
  reply_to_email: string | null;
  email_signoff: string | null;
  legal_name: string | null;
  mailing_address_lines: string[];
}

// Organization Profile (migration site_settings): who the organization is to
// its customers — its timezone, the address customers write to, where replies
// to its email go and how that email ends, and its legal name and mailing
// address. Org admins edit their own; site admins every organization's. Saves
// go through update-organization-settings, which records the change.
export default function OrganizationProfile() {
  const [organizations, setOrganizations] = useState<Profile[]>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    callAdmin<{ organizations: Profile[] }>('update-organization-settings', { action: 'list_profiles' })
      .then((data) => setOrganizations(data.organizations))
      .catch((e) => setError((e as Error).message));
  }, []);

  return (
    <div className="max-w-2xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Organization Profile</h1>
      <p className="text-sm text-gray-400 mb-6">
        How {organizations && organizations.length > 1 ? 'each organization' : 'your organization'} appears to customers: in
        its email, at checkout and in its policies.
      </p>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load the profile: {error}
        </p>
      )}
      {!organizations && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {organizations?.map((organization) => <ProfileForm key={organization.id} organization={organization} />)}
      {organizations?.length === 0 && <p className="text-sm text-gray-400">No organizations found.</p>}
    </div>
  );
}

// The address is edited as one block, a line per line of the address.
const toForm = (p: Profile) => ({
  timezone: p.timezone,
  contact_email: p.contact_email ?? '',
  reply_to_email: p.reply_to_email ?? '',
  email_signoff: p.email_signoff ?? '',
  legal_name: p.legal_name ?? '',
  mailing_address: p.mailing_address_lines.join('\n'),
});

function ProfileForm({ organization }: { organization: Profile }) {
  const [saved, setSaved] = useState(() => toForm(organization));
  const [form, setForm] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  const changed = JSON.stringify(form) !== JSON.stringify(saved);
  const timezones = TIMEZONES.includes(form.timezone) ? TIMEZONES : [form.timezone, ...TIMEZONES];
  const set = (values: Partial<typeof form>) => {
    setStatus(undefined);
    setForm({ ...form, ...values });
  };

  async function save() {
    setSaving(true);
    setStatus(undefined);
    try {
      const result = await callAdmin<{ organization: Profile }>('update-organization-settings', {
        action: 'save_profile',
        organization_id: organization.id,
        timezone: form.timezone,
        contact_email: form.contact_email,
        reply_to_email: form.reply_to_email,
        email_signoff: form.email_signoff,
        legal_name: form.legal_name,
        mailing_address_lines: form.mailing_address.split('\n'),
      });
      const next = toForm(result.organization);
      setSaved(next);
      setForm(next);
      setStatus({ ok: true, text: 'Saved!' });
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="border border-white/15 rounded p-4 mb-4 grid gap-3" aria-label={organization.name}>
      <h2 className="font-medium">{organization.name}</h2>

      <label className="grid gap-1 text-sm">
        <span>Timezone</span>
        <span className="text-xs text-gray-400">
          A new coach or commission plan starts in it, and it decides which year a signed form counts for and the day a
          check was received.
        </span>
        <select className={inputClass} value={form.timezone} onChange={(e) => set({ timezone: e.target.value })}>
          {timezones.map((tz) => (
            <option key={tz} value={tz}>
              {tz}
            </option>
          ))}
        </select>
      </label>

      <label className="grid gap-1 text-sm">
        <span>Contact email</span>
        <span className="text-xs text-gray-400">Where customers are told to write, at checkout and in the policies.</span>
        <input type="email" className={inputClass} value={form.contact_email} placeholder="info@example.com" onChange={(e) => set({ contact_email: e.target.value })} />
      </label>

      <label className="grid gap-1 text-sm">
        <span>Reply-to email</span>
        <span className="text-xs text-gray-400">
          Where replies to the organization's email go. Blank: they go to the site's sender address.
        </span>
        <input type="email" className={inputClass} value={form.reply_to_email} onChange={(e) => set({ reply_to_email: e.target.value })} />
      </label>

      <label className="grid gap-1 text-sm">
        <span>Email sign-off</span>
        <span className="text-xs text-gray-400">
          How email to customers ends. Blank: "Best regards," and {organization.name}.
        </span>
        <textarea
          className="border rounded px-3 py-2 min-h-[4rem] w-full min-w-0"
          value={form.email_signoff}
          placeholder={`Best regards,\n${organization.name}`}
          onChange={(e) => set({ email_signoff: e.target.value })}
        />
      </label>

      <label className="grid gap-1 text-sm">
        <span>Legal name</span>
        <span className="text-xs text-gray-400">As on the organization's policies and invoices. Blank: {organization.name}.</span>
        <input className={inputClass} value={form.legal_name} onChange={(e) => set({ legal_name: e.target.value })} />
      </label>

      <label className="grid gap-1 text-sm">
        <span>Mailing address</span>
        <span className="text-xs text-gray-400">One line per line of the address.</span>
        <textarea
          className="border rounded px-3 py-2 min-h-[4rem] w-full min-w-0"
          value={form.mailing_address}
          onChange={(e) => set({ mailing_address: e.target.value })}
        />
      </label>

      {status && (
        <p className={`text-sm ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
      <div>
        <Button onClick={save} isDisabled={saving || !changed}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </section>
  );
}
