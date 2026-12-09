import { useEffect, useState } from 'react';
import { Button } from '../components/ui/button';
import { callAdmin, inputClass } from '../lib/adminApi';

interface OrgSettings {
  id: string;
  name: string;
  booking_max_advance_days: number;
  booking_min_notice_hours: number;
  booking_slot_interval_minutes: number;
  cancellation_cutoff_hours: number;
  package_validity_days: number;
}

type SettingKey = Exclude<keyof OrgSettings, 'id' | 'name'>;

const FIELDS: { key: SettingKey; label: string; help?: string; min: number; max?: number; step?: number }[] = [
  { key: 'booking_max_advance_days', label: 'Max days in advance a lesson can be booked', min: 0 },
  { key: 'booking_min_notice_hours', label: 'Minimum notice required before a lesson (hours)', min: 0 },
  {
    key: 'booking_slot_interval_minutes',
    label: 'Time slot interval (minutes)',
    help: 'Start times are stepped by this interval from the start of working hours.',
    min: 5,
    step: 5,
  },
  {
    key: 'cancellation_cutoff_hours',
    label: 'Cancellation/reschedule cutoff (hours)',
    help: 'How close to a lesson customers will be able to cancel. Not used yet: customer cancellation arrives with packages.',
    min: 0,
  },
  {
    key: 'package_validity_days',
    label: 'Package validity (days)',
    help: 'How long after purchase a package’s lessons must be taken. Changing it applies to packages bought from then on.',
    min: 1,
    max: 3650,
  },
];

// Scheduling settings (migrations 0011 and 0032), per organization: the
// booking window, notice, time slots, cancellation cutoff and package
// validity. For org admins — their own organization — and site admins, who
// see every organization's. Saves go through update-organization-settings,
// which checks who may change which organization and records the change.
export default function AdminSettings() {
  const [orgs, setOrgs] = useState<OrgSettings[]>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    callAdmin<{ organizations: OrgSettings[] }>('update-organization-settings', { action: 'list_settings' })
      .then((data) => setOrgs(data.organizations))
      .catch((e) => setError((e as Error).message));
  }, []);

  return (
    <div className="max-w-2xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-6">Scheduling Settings</h1>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load the settings: {error}
        </p>
      )}
      {!orgs && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {orgs?.map((org) => <OrganizationSettings key={org.id} org={org} />)}
      {orgs?.length === 0 && <p className="text-sm text-gray-400">No organizations found.</p>}
    </div>
  );
}

function OrganizationSettings({ org }: { org: OrgSettings }) {
  const [saved, setSaved] = useState(org);
  const [form, setForm] = useState(() => Object.fromEntries(FIELDS.map((f) => [f.key, String(org[f.key])])) as Record<SettingKey, string>);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  const changed = FIELDS.some((f) => form[f.key] !== String(saved[f.key]));

  async function save() {
    const values = {} as Record<SettingKey, number>;
    for (const field of FIELDS) {
      const value = Number(form[field.key]);
      if (!Number.isInteger(value) || value < field.min || (field.max !== undefined && value > field.max)) {
        setStatus({
          ok: false,
          text: `${field.label}: enter a whole number ${field.max !== undefined ? `from ${field.min} to ${field.max}` : `of ${field.min} or more`}.`,
        });
        return;
      }
      values[field.key] = value;
    }
    setSaving(true);
    setStatus(undefined);
    try {
      await callAdmin('update-organization-settings', { organization_id: org.id, ...values });
      setSaved({ ...saved, ...values });
      setStatus({ ok: true, text: 'Saved!' });
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="border border-white/15 rounded p-4 mb-4 grid gap-3" aria-label={org.name}>
      <h2 className="font-medium">{org.name}</h2>
      {FIELDS.map((field) => (
        <label key={field.key} className="grid gap-1 text-sm">
          <span>{field.label}</span>
          {field.help && <span className="text-xs text-gray-400">{field.help}</span>}
          <input
            type="number"
            min={field.min}
            max={field.max}
            step={field.step ?? 1}
            className={inputClass}
            value={form[field.key]}
            onChange={(e) => {
              setStatus(undefined);
              setForm({ ...form, [field.key]: e.target.value });
            }}
          />
        </label>
      ))}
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
