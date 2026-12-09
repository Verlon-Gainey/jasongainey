import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { callAdmin, centsToDollars, DAY_NAMES, formatDateTime, inputClass, TIMEZONES } from '../lib/adminApi';
import { LOGIN_LABELS } from './AdminOrganizations';

interface CoachData {
  coach: {
    id: string;
    name: string;
    email: string | null;
    timezone: string;
    active: boolean;
    is_org_admin: boolean;
    organization_id: string | null;
    organization_name: string | null;
    organization_active: boolean;
    slug: string;
    type_ids: string[];
    path: string | null;
    calendar_connected: boolean;
  };
  login: { status: 'none' | 'invited' | 'active'; email: string | null; last_sign_in_at: string | null };
  organizations: { id: string; name: string }[];
  provider_types: ProviderTypeRow[];
  /** Every record of this person, one per organization, this one included. */
  records: { id: string; active: boolean; organization_id: string | null; organization_name: string | null; type_ids: string[] }[];
  lessons: {
    id: string;
    name: string;
    category_id: string;
    service_category_name: string;
    provider_type_id: string | null;
    scheduled: boolean;
    active: boolean;
    offered: boolean;
    price_cents: number | null;
    teaches: boolean;
  }[];
  locations: { id: string; name: string; status: string; teaches: boolean }[];
  hours: HoursRow[];
}

interface ProviderTypeRow {
  id: string;
  name: string;
  name_plural: string;
  slug: string;
}

interface HoursRow {
  day_of_week: number;
  start_time: string;
  end_time: string;
}

type Status = { ok: boolean; text: string } | undefined;

function StatusLine({ status }: { status: Status }) {
  if (!status) return null;
  return (
    <p className={`text-sm ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
      {status.text}
    </p>
  );
}

// One provider: profile and the provider types they hold (Coach, Painter…),
// login (with invite), and what they provide — services of the types they
// hold that their organization offers and, for scheduled services, where and
// during which weekly hours (in their own timezone). Availability for
// customers is computed from exactly these.
export default function AdminCoach() {
  const { coachId } = useParams();
  const [data, setData] = useState<CoachData>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      setData(await callAdmin<CoachData>('manage-coaches', { action: 'get_provider', provider_id: coachId }));
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [coachId]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <Link to="/admin/organizations" className="text-sm text-gray-400 hover:text-brand-gold block mb-3">
        ← Organizations & Providers
      </Link>
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-xl font-semibold">{data?.coach.name ?? 'Provider'}</h1>
      </div>
      {error && <p className="text-sm text-red-400 mb-4">Couldn't load this provider: {error}</p>}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {data && (
        <div className="grid gap-6">
          <ProfileSection data={data} onSaved={load} />
          <RecordsSection data={data} />
          <LoginSection data={data} onSent={load} />
          <TeachingSection key={data.coach.organization_id ?? 'none'} data={data} onSaved={load} />
          <RemoveSection data={data} onRetired={load} />
        </div>
      )}
    </div>
  );
}

// Removing a provider. One who has never been booked is deleted outright,
// along with their hours, lessons and locations; their login is unlinked but
// keeps working as an ordinary account. One with bookings can't go without
// taking those orders with them, so they're retired instead — inactive and no
// longer an org admin — which is what this page's two checkboxes would
// otherwise be used for. The database decides which of the two happens
// (delete_provider, migration 0038), so this doesn't guess.
function RemoveSection({ data, onRetired }: { data: CoachData; onRetired: () => void }) {
  const navigate = useNavigate();
  const [working, setWorking] = useState(false);
  const [status, setStatus] = useState<Status>();

  async function remove() {
    const confirmed = window.confirm(
      `Remove ${data.coach.name}?\n\nIf they've never been booked they'll be deleted outright. If they have bookings, ` +
        `those orders have to keep their provider, so they'll be made inactive and no longer an org admin instead.\n\n` +
        `This can't be undone.`,
    );
    if (!confirmed) return;
    setWorking(true);
    setStatus(undefined);
    try {
      const result = await callAdmin<{ outcome: 'deleted' | 'retired'; bookings: number; name: string }>(
        'manage-coaches',
        { action: 'delete_provider', provider_id: data.coach.id },
      );
      if (result.outcome === 'deleted') {
        navigate('/admin/organizations');
        return;
      }
      setStatus({
        ok: true,
        text:
          `${result.name} has ${result.bookings} ${result.bookings === 1 ? 'booking' : 'bookings'}, so the record stays ` +
          `for those orders. They're now inactive and no longer an org admin.`,
      });
      onRetired();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setWorking(false);
    }
  }

  return (
    <section className="border border-red-400/40 rounded p-4 grid gap-3" aria-label="Remove provider">
      <h2 className="font-medium">Remove provider</h2>
      <p className="text-sm text-gray-400">
        Deletes {data.coach.name} along with their working hours, services and locations. Their login keeps working as an
        ordinary account. If they already have bookings, the record has to stay so those orders keep their provider — they'll
        be made inactive and lose org admin rights instead.
      </p>
      <div>
        <Button
          variant="outline"
          className="border-red-400/60 text-red-300 hover:border-red-400 hover:text-red-200"
          onClick={remove}
          isDisabled={working}
        >
          {working ? 'Removing…' : 'Remove provider'}
        </Button>
      </div>
      <StatusLine status={status} />
    </section>
  );
}

function ProfileSection({ data, onSaved }: { data: CoachData; onSaved: () => void }) {
  const initial = {
    name: data.coach.name,
    email: data.coach.email ?? '',
    timezone: data.coach.timezone,
    organization_id: data.coach.organization_id ?? '',
    active: data.coach.active,
    is_org_admin: data.coach.is_org_admin,
    slug: data.coach.slug,
    provider_type_ids: data.provider_types.filter((t) => data.coach.type_ids.includes(t.id)).map((t) => t.id),
  };
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>();
  useEffect(() => setForm(initial), [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const timezones = TIMEZONES.includes(form.timezone) ? TIMEZONES : [form.timezone, ...TIMEZONES];
  const changed = JSON.stringify(form) !== JSON.stringify(initial);
  const heldTypes = data.provider_types.filter((t) => form.provider_type_ids.includes(t.id));
  const pageLive = data.coach.active && data.coach.organization_active && data.coach.type_ids.length > 0;

  function toggleType(id: string) {
    const ids = form.provider_type_ids.includes(id)
      ? form.provider_type_ids.filter((t) => t !== id)
      : [...form.provider_type_ids, id];
    // Kept in type order, so the first is always the canonical address.
    setForm({ ...form, provider_type_ids: data.provider_types.filter((t) => ids.includes(t.id)).map((t) => t.id) });
  }

  async function save() {
    setSaving(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-coaches', { action: 'save_provider', provider_id: data.coach.id, ...form });
      setStatus({ ok: true, text: 'Saved!' });
      onSaved();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="border rounded p-4 grid gap-3" aria-label="Profile">
      <h2 className="font-medium">Profile</h2>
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
          <select className="border rounded px-3 py-2" value={form.organization_id} onChange={(e) => setForm({ ...form, organization_id: e.target.value })}>
            <option value="">Choose…</option>
            {data.organizations
              .filter((o) => o.id === data.coach.organization_id || !data.records.some((r) => r.organization_id === o.id))
              .map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          <span>Timezone</span>
          <select className="border rounded px-3 py-2" value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })}>
            {timezones.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="grid gap-1 text-sm sm:col-span-2">
          <legend className="mb-1">Provider types</legend>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {data.provider_types.map((t) => (
              <label key={t.id} className="flex items-center gap-2">
                <input type="checkbox" checked={form.provider_type_ids.includes(t.id)} onChange={() => toggleType(t.id)} />
                <span>{t.name}</span>
              </label>
            ))}
          </div>
          <span className="text-xs text-gray-400">
            They can provide the services of each type they hold, and have a page under each. Set up types on{' '}
            <Link to="/admin/provider-types" className="underline hover:text-brand-gold">
              Provider Types
            </Link>
            .
          </span>
        </fieldset>
        <label className="grid gap-1 text-sm sm:col-span-2">
          <span>Web page address</span>
          <span className="flex items-center gap-1">
            <span className="text-gray-400">/{heldTypes[0]?.slug ?? '…'}/</span>
            <input
              className={inputClass}
              value={form.slug}
              placeholder="made from their name"
              onChange={(e) => setForm({ ...form, slug: e.target.value })}
            />
          </span>
          <span className="text-xs text-gray-400">
            Lowercase letters, numbers and hyphens. Leave blank to make it from their name. Changing it breaks links to
            the old address.
            {heldTypes.length > 1 && (
              <>
                {' '}
                They have a page for each type, written separately on the Pages screen:{' '}
                {heldTypes.slice(1).map((t) => `/${t.slug}/${form.slug || '…'}`).join(', ')} as well.
              </>
            )}
          </span>
        </label>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} />
        <span>
          Active — customers can book this provider, and see them on the website
          {pageLive && data.coach.path && (
            <>
              {' '}
              (
              <Link to={data.coach.path} className="underline hover:text-brand-gold">
                their page
              </Link>
              )
            </>
          )}
          {!data.coach.organization_active && (
            <span className="block text-xs text-gray-400">
              {data.coach.organization_name ?? 'Their organization'} is inactive, so this provider can't be booked or seen
              on the website whatever this says.
            </span>
          )}
        </span>
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={form.is_org_admin}
          onChange={(e) => setForm({ ...form, is_org_admin: e.target.checked })}
        />
        <span>
          Org admin — manages {data.coach.organization_name ?? 'their organization'}'s pricing, packages, check
          payments, scheduling settings and checkout page message
          <span className="block text-xs text-gray-400">
            Every organization with an active provider needs at least one active org admin. To change the only one,
            make another provider an org admin first.
          </span>
        </span>
      </label>
      <StatusLine status={status} />
      <div>
        <Button onClick={save} isDisabled={saving || !changed}>
          {saving ? 'Saving…' : 'Save profile'}
        </Button>
      </div>
      <p className="text-xs text-gray-400">
        Calendar: {data.coach.calendar_connected ? 'connected' : 'not connected'} —{' '}
        <Link to="/google-connect" className="underline hover:text-brand-gold">
          Connect Calendars
        </Link>
      </p>
    </section>
  );
}

// The same person providing for other organizations: a record in each,
// sharing their name, email, web address, timezone, calendar and login. Each
// organization's types, services, hours and org admin are on its own record.
function RecordsSection({ data }: { data: CoachData }) {
  const navigate = useNavigate();
  const free = data.organizations.filter((o) => !data.records.some((r) => r.organization_id === o.id));
  const [organizationId, setOrganizationId] = useState('');
  const [typeIds, setTypeIds] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [status, setStatus] = useState<Status>();
  const typeNames = (ids: string[]) =>
    data.provider_types
      .filter((t) => ids.includes(t.id))
      .map((t) => t.name)
      .join(', ') || 'No type yet';

  async function add() {
    setAdding(true);
    setStatus(undefined);
    try {
      const result = await callAdmin<{ provider_id: string }>('manage-coaches', {
        action: 'add_record',
        provider_id: data.coach.id,
        organization_id: organizationId,
        provider_type_ids: typeIds,
      });
      navigate(`/admin/providers/${result.provider_id}`);
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setAdding(false);
    }
  }

  return (
    <section className="border rounded p-4 grid gap-3" aria-label="Organizations">
      <h2 className="font-medium">Organizations</h2>
      <p className="text-sm text-gray-400">
        {data.coach.name} can provide for more than one organization. Their name, email, web address, timezone, calendar
        and login are shared; types, services, hours and org admin are set for each organization.
      </p>
      <ul className="grid gap-1 text-sm">
        {data.records.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center gap-2">
            {r.id === data.coach.id ? (
              <span className="font-medium">{r.organization_name ?? 'No organization'}</span>
            ) : (
              <Link to={`/admin/providers/${r.id}`} className="font-medium text-brand-gold hover:underline">
                {r.organization_name ?? 'No organization'}
              </Link>
            )}
            <span className="text-gray-400">
              · {typeNames(r.type_ids)}
              {!r.active && ' · inactive'}
              {r.id === data.coach.id && ' · this page'}
            </span>
          </li>
        ))}
      </ul>
      {free.length > 0 && (
        <div className="grid gap-2 border-t border-white/10 pt-3">
          <span className="text-sm">Add another organization</span>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
            <select
              className="border rounded px-3 py-2"
              aria-label="Organization"
              value={organizationId}
              onChange={(e) => setOrganizationId(e.target.value)}
            >
              <option value="">Choose…</option>
              {free.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
            {data.provider_types.map((t) => (
              <label key={t.id} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={typeIds.includes(t.id)}
                  onChange={(e) =>
                    setTypeIds(e.target.checked ? [...typeIds, t.id] : typeIds.filter((id) => id !== t.id))
                  }
                />
                <span>{t.name}</span>
              </label>
            ))}
            <Button onClick={add} isDisabled={adding || !organizationId || !typeIds.length}>
              {adding ? 'Adding…' : 'Add'}
            </Button>
          </div>
        </div>
      )}
      <StatusLine status={status} />
    </section>
  );
}

function LoginSection({ data, onSent }: { data: CoachData; onSent: () => void }) {
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<Status>();
  const { login } = data;

  async function sendInvite() {
    setSending(true);
    setStatus(undefined);
    try {
      const result = await callAdmin<{ sent: boolean; email: string; new_account: boolean }>('manage-coaches', {
        action: 'invite',
        provider_id: data.coach.id,
      });
      setStatus(
        result.sent
          ? { ok: true, text: `${result.new_account ? 'Invite' : 'Sign-in link'} emailed to ${result.email}.` }
          : { ok: false, text: `The email to ${result.email} could not be sent — check the Audit Log.` },
      );
      onSent();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSending(false);
    }
  }

  const description =
    login.status === 'active'
      ? `Signs in as ${login.email}. Last signed in ${formatDateTime(login.last_sign_in_at)}.`
      : login.status === 'invited'
        ? `Invite sent to ${login.email}, not accepted yet.`
        : `No login yet. The invite goes to ${data.coach.email ?? 'the provider’s email (add one above)'}.`;

  return (
    <section className="border rounded p-4 grid gap-3" aria-label="Login">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-medium">Login</h2>
        <span className={`rounded px-2 py-0.5 text-xs ${login.status === 'active' ? 'bg-green-700/80 text-white' : 'bg-white/10'}`}>
          {LOGIN_LABELS[login.status]}
        </span>
      </div>
      <p className="text-sm text-gray-300">{description}</p>
      <StatusLine status={status} />
      {login.status !== 'active' && (
        <div>
          <Button onClick={sendInvite} isDisabled={sending || !data.coach.email}>
            {sending ? 'Sending…' : login.status === 'invited' ? 'Resend invite' : 'Send invite'}
          </Button>
        </div>
      )}
    </section>
  );
}

function TeachingSection({ data, onSaved }: { data: CoachData; onSaved: () => void }) {
  const [lessonIds, setLessonIds] = useState(() => new Set(data.lessons.filter((l) => l.teaches).map((l) => l.id)));
  const [locationIds, setLocationIds] = useState(() => new Set(data.locations.filter((l) => l.teaches).map((l) => l.id)));
  const [hours, setHours] = useState<HoursRow[]>(data.hours);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>();

  useEffect(() => {
    setLessonIds(new Set(data.lessons.filter((l) => l.teaches).map((l) => l.id)));
    setLocationIds(new Set(data.locations.filter((l) => l.teaches).map((l) => l.id)));
    setHours(data.hours);
  }, [data]);

  function toggle(set: Set<string>, id: string, update: (next: Set<string>) => void) {
    setStatus(undefined);
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    update(next);
  }

  function updateHours(index: number, field: 'start_time' | 'end_time', value: string) {
    setStatus(undefined);
    setHours((prev) => prev.map((h, i) => (i === index ? { ...h, [field]: value } : h)));
  }

  async function save() {
    setSaving(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-coaches', {
        action: 'save_teaching',
        provider_id: data.coach.id,
        service_ids: [...lessonIds],
        location_ids: [...locationIds],
        hours,
      });
      setStatus({ ok: true, text: 'Saved!' });
      onSaved();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const orgName = data.coach.organization_name ?? 'their organization';
  // Services of the types they hold (as saved), plus any they still provide.
  const services = data.lessons.filter(
    (l) => (l.provider_type_id && data.coach.type_ids.includes(l.provider_type_id)) || l.teaches,
  );
  const groups = [...new Set(services.map((l) => l.service_category_name))].map((name) => ({
    name,
    services: services.filter((l) => l.service_category_name === name),
  }));
  // Locations and hours matter only for scheduled services; a provider of
  // unscheduled ones alone (a painter, say) skips them, unless some are left
  // over to clear.
  const scheduling =
    services.some((l) => l.scheduled && lessonIds.has(l.id)) || locationIds.size > 0 || hours.length > 0;

  return (
    <section className="border rounded p-4 grid gap-5" aria-label="Services">
      <div>
        <h2 className="font-medium">Services</h2>
        <p className="text-sm text-gray-400">
          {scheduling
            ? `Customers can book this provider only for these services, at these locations, during these hours (${data.coach.timezone}).`
            : 'Customers can choose this provider only for these services.'}
        </p>
      </div>

      {data.coach.type_ids.length === 0 && (
        <p className="text-sm text-gray-400">Choose their provider types in the profile above and save it first.</p>
      )}
      {groups.map((group) => (
        <fieldset key={group.name}>
          <legend className="text-sm font-medium mb-2">{group.name}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {group.services.map((lesson) => (
              <label key={lesson.id} className={`flex items-start gap-2 text-sm ${lesson.offered ? '' : 'text-gray-500'}`}>
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={lessonIds.has(lesson.id)}
                  disabled={!lesson.offered && !lessonIds.has(lesson.id)}
                  onChange={() => toggle(lessonIds, lesson.id, setLessonIds)}
                />
                <span>
                  {lesson.name}
                  <span className="block text-xs text-gray-400">
                    {lesson.offered ? `$${centsToDollars(lesson.price_cents)} at ${orgName}` : `Not offered by ${orgName}`}
                    {!lesson.active && ' · inactive'}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      ))}
      {groups.length > 0 && (
        <p className="text-xs text-gray-400 -mt-3">
          Which services an organization offers, and its price, is set on{' '}
          <Link to="/admin/lessons" className="underline hover:text-brand-gold">
            Services
          </Link>
          .
        </p>
      )}

      {scheduling && (
        <>
          <fieldset>
            <legend className="text-sm font-medium mb-2">Locations</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {data.locations.map((location) => (
                <label key={location.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={locationIds.has(location.id)} onChange={() => toggle(locationIds, location.id, setLocationIds)} />
                  <span>
                    {location.name}
                    {location.status !== 'visible' && <span className="text-xs text-gray-400"> · {location.status}</span>}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset>
            <legend className="text-sm font-medium mb-2">Weekly hours</legend>
            <div className="grid gap-2">
              {DAY_NAMES.map((day, dayIndex) => {
                const rows = hours.map((h, i) => ({ h, i })).filter(({ h }) => h.day_of_week === dayIndex);
                return (
                  <div key={day} className="grid gap-2 sm:grid-cols-[7rem_minmax(0,1fr)] sm:items-start">
                    <div className="text-sm pt-2">{day}</div>
                    <div className="grid gap-2">
                      {rows.length === 0 && <p className="text-sm text-gray-500 pt-2">Not working</p>}
                      {rows.map(({ h, i }) => (
                        <div key={i} className="flex flex-wrap items-center gap-2">
                          <input
                            type="time"
                            className="border rounded px-2 py-1.5"
                            aria-label={`${day} start`}
                            value={h.start_time}
                            onChange={(e) => updateHours(i, 'start_time', e.target.value)}
                          />
                          <span className="text-gray-400">to</span>
                          <input
                            type="time"
                            className="border rounded px-2 py-1.5"
                            aria-label={`${day} end`}
                            value={h.end_time}
                            onChange={(e) => updateHours(i, 'end_time', e.target.value)}
                          />
                          <button
                            type="button"
                            className="text-sm text-gray-400 hover:text-red-400"
                            onClick={() => {
                              setStatus(undefined);
                              setHours((prev) => prev.filter((_, j) => j !== i));
                            }}
                          >
                            Remove
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        className="text-sm text-gray-300 hover:text-brand-gold justify-self-start"
                        onClick={() => {
                          setStatus(undefined);
                          setHours((prev) => [...prev, { day_of_week: dayIndex, start_time: '10:00', end_time: '17:00' }]);
                        }}
                      >
                        + Add hours
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </fieldset>
        </>
      )}

      <StatusLine status={status} />
      <div>
        <Button onClick={save} isDisabled={saving}>
          {saving ? 'Saving…' : 'Save services'}
        </Button>
      </div>
    </section>
  );
}
