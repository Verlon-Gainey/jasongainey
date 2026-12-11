import { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { callAdmin, centsToDollars } from '../lib/adminApi';
import { CalendarEvent, dayIn, eventWhen, loadCalendarEvents } from '../lib/invoices';

// New Invoice: a provider schedules sessions for a customer and bills them
// (manage-invoices, migration provider_invoices). Sessions come from events
// already on the provider's Google Calendar, which then show the session's
// details instead of a second event being added, or are typed in for times
// that aren't on the calendar yet. Each is priced as at checkout; the
// organization's fees are added when the invoice is made.

interface Options {
  providers: {
    id: string;
    name: string;
    timezone: string;
    organization_name: string | null;
    calendar_connected: boolean;
    location_ids: string[];
  }[];
  offers: { provider_id: string; service_id: string; price_cents: number }[];
  services: { id: string; name: string; duration_minutes: number; max_riders: number; location_ids: string[] }[];
  locations: { id: string; name: string }[];
  bike_types: { id: string; name: string; location_ids: string[] }[];
  own_provider_id: string | null;
}

interface Session {
  key: string;
  calendar_event_id: string | null;
  /** The event's title, for a session made from one. */
  event_summary: string | null;
  starts_at: string;
  ends_at: string;
  service_id: string;
  location_id: string;
  bike_type_id: string;
}

interface KnownCustomer {
  name: string;
  email: string;
  phone: string | null;
}

interface Rider {
  name: string;
  email: string;
}

interface Created {
  order_id: string;
  order_number: number;
  total_cents: number;
  emailed: boolean | null;
}

const today = () => new Intl.DateTimeFormat('en-CA').format(new Date());
const addDays = (day: string, days: number) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

// A wall-clock date and time in a timezone, as an instant.
function zonedInstant(day: string, time: string, timeZone: string) {
  const guess = new Date(`${day}T${time}:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(guess);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asLocal = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return new Date(guess.getTime() - (asLocal - guess.getTime()));
}

let nextKey = 0;
const newKey = () => `s${++nextKey}`;

export default function NewInvoice() {
  const [options, setOptions] = useState<Options>();
  const [loadError, setLoadError] = useState<string>();
  const [providerId, setProviderId] = useState('');
  const [from, setFrom] = useState(today());
  const [to, setTo] = useState(addDays(today(), 60));
  const [events, setEvents] = useState<CalendarEvent[]>();
  const [eventsTimezone, setEventsTimezone] = useState<string>();
  const [eventsError, setEventsError] = useState<string>();
  const [eventsLoading, setEventsLoading] = useState(false);
  const [showLinked, setShowLinked] = useState(false);

  const [sessions, setSessions] = useState<Session[]>([]);
  const [defaults, setDefaults] = useState({ service_id: '', location_id: '', bike_type_id: '' });
  const [manualDay, setManualDay] = useState(today());
  const [manualTime, setManualTime] = useState('10:00');

  const [customer, setCustomer] = useState({ name: '', email: '', phone: '' });
  // Existing customers to pick from; a new one can still be typed in.
  const [knownCustomers, setKnownCustomers] = useState<KnownCustomer[]>([]);
  const [ridersAreCustomer, setRidersAreCustomer] = useState(true);
  const [riders, setRiders] = useState<Rider[]>([{ name: '', email: '' }]);
  const [notes, setNotes] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState<'send' | 'save'>();
  const [error, setError] = useState<string>();
  const [created, setCreated] = useState<Created>();

  useEffect(() => {
    callAdmin<Options>('manage-invoices', { action: 'options' })
      .then((loaded) => {
        setOptions(loaded);
        const own = loaded.providers.find((p) => p.id === loaded.own_provider_id);
        setProviderId((own ?? loaded.providers[0])?.id ?? '');
      })
      .catch((e) => setLoadError((e as Error).message));
    // Without the list the fields still take a new customer, so a failure here
    // isn't worth stopping the page for.
    callAdmin<{ customers: KnownCustomer[] }>('manage-invoices', { action: 'customers' })
      .then((loaded) => setKnownCustomers(loaded.customers))
      .catch(() => setKnownCustomers([]));
  }, []);

  const customerLabel = (c: KnownCustomer) => `${c.name} <${c.email}>`;
  const knownByEmail = (email: string) =>
    knownCustomers.find((c) => c.email.toLowerCase() === email.trim().toLowerCase());
  const existingCustomer = customer.email.trim() ? knownByEmail(customer.email) : undefined;

  // Picking a suggestion fills in the rest; anything else is typed as is.
  function chooseByName(value: string) {
    const picked = knownCustomers.find((c) => customerLabel(c) === value);
    if (picked) setCustomer({ name: picked.name, email: picked.email, phone: picked.phone ?? customer.phone });
    else setCustomer({ ...customer, name: value });
  }
  function chooseByEmail(value: string) {
    const picked = knownByEmail(value);
    if (picked && picked.email === value) {
      setCustomer({ name: picked.name, email: picked.email, phone: picked.phone ?? customer.phone });
    } else {
      setCustomer({ ...customer, email: value });
    }
  }

  const provider = options?.providers.find((p) => p.id === providerId);
  const timezone = provider?.timezone ?? 'UTC';

  const offers = useMemo(
    () => (options?.offers ?? []).filter((o) => o.provider_id === providerId),
    [options, providerId],
  );
  const servicesOffered = useMemo(
    () => (options?.services ?? []).filter((s) => offers.some((o) => o.service_id === s.id)),
    [options, offers],
  );
  const priceOf = (serviceId: string) => offers.find((o) => o.service_id === serviceId)?.price_cents ?? null;

  // Where a service is taught by this provider, and on which bikes there.
  const locationsFor = useCallback(
    (serviceId: string) => {
      const service = options?.services.find((s) => s.id === serviceId);
      if (!service || !provider) return [];
      return (options?.locations ?? []).filter(
        (l) =>
          service.location_ids.includes(l.id) &&
          provider.location_ids.includes(l.id) &&
          (options?.bike_types ?? []).some((b) => b.location_ids.includes(l.id)),
      );
    },
    [options, provider],
  );
  const bikeTypesAt = useCallback(
    (locationId: string) => (options?.bike_types ?? []).filter((b) => b.location_ids.includes(locationId)),
    [options],
  );

  // A choice that no longer fits falls back to the first that does.
  const fit = useCallback(
    (s: { service_id: string; location_id: string; bike_type_id: string }) => {
      const service_id = servicesOffered.some((x) => x.id === s.service_id) ? s.service_id : servicesOffered[0]?.id ?? '';
      const locations = locationsFor(service_id);
      const location_id = locations.some((l) => l.id === s.location_id) ? s.location_id : locations[0]?.id ?? '';
      const bikes = bikeTypesAt(location_id);
      const bike_type_id = bikes.some((b) => b.id === s.bike_type_id) ? s.bike_type_id : bikes[0]?.id ?? '';
      return { service_id, location_id, bike_type_id };
    },
    [servicesOffered, locationsFor, bikeTypesAt],
  );

  // A new provider: their own offerings and calendar, so start over.
  useEffect(() => {
    setSessions([]);
    setEvents(undefined);
    setEventsError(undefined);
  }, [providerId]);
  useEffect(() => {
    setDefaults((d) => fit(d));
  }, [fit]);

  const loadEvents = useCallback(async () => {
    if (!provider?.calendar_connected) return;
    setEventsLoading(true);
    setEventsError(undefined);
    try {
      const loaded = await loadCalendarEvents(provider.id, from, to);
      setEvents(loaded.events);
      setEventsTimezone(loaded.timezone);
    } catch (e) {
      setEventsError((e as Error).message);
    } finally {
      setEventsLoading(false);
    }
  }, [provider, from, to]);

  useEffect(() => {
    loadEvents();
    // Only when the provider changes; the range has its own button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider?.id]);

  function toggleEvent(event: CalendarEvent) {
    setSessions((prev) => {
      if (prev.some((s) => s.calendar_event_id === event.id)) return prev.filter((s) => s.calendar_event_id !== event.id);
      return [
        ...prev,
        {
          key: newKey(),
          calendar_event_id: event.id,
          event_summary: event.summary,
          starts_at: event.starts_at,
          ends_at: event.ends_at,
          ...fit(defaults),
        },
      ].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
    });
    // The first event with a guest suggests who the customer is.
    const guest = event.attendees[0];
    if (guest && !customer.name && !customer.email) {
      setCustomer((c) => ({ ...c, name: guest.name ?? '', email: guest.email }));
    }
  }

  function addManualSession() {
    const choice = fit(defaults);
    const service = options?.services.find((s) => s.id === choice.service_id);
    if (!service || !manualDay || !manualTime) return;
    const start = zonedInstant(manualDay, manualTime, timezone);
    const end = new Date(start.getTime() + service.duration_minutes * 60_000);
    setSessions((prev) =>
      [
        ...prev,
        { key: newKey(), calendar_event_id: null, event_summary: null, starts_at: start.toISOString(), ends_at: end.toISOString(), ...choice },
      ].sort((a, b) => a.starts_at.localeCompare(b.starts_at)),
    );
  }

  function updateSession(key: string, change: Partial<Session>) {
    setSessions((prev) => prev.map((s) => (s.key === key ? { ...s, ...fit({ ...s, ...change }) } : s)));
  }

  function changeDefaults(change: Partial<typeof defaults>) {
    const next = fit({ ...defaults, ...change });
    setDefaults(next);
    // A series is usually all the same: the choice applies to every session.
    setSessions((prev) => prev.map((s) => ({ ...s, ...next })));
  }

  const subtotal = sessions.reduce((sum, s) => sum + (priceOf(s.service_id) ?? 0), 0);
  const sessionRiders: Rider[] = ridersAreCustomer ? [{ name: customer.name, email: customer.email }] : riders;

  async function create(send: boolean) {
    setError(undefined);
    if (!customer.name.trim() || !customer.email.trim()) {
      setError("Enter the customer's name and email address.");
      return;
    }
    if (sessions.length === 0) {
      setError('Add at least one session.');
      return;
    }
    if (sessionRiders.some((r) => !r.name.trim() || !r.email.trim())) {
      setError('Every rider needs a name and an email address.');
      return;
    }
    setSaving(send ? 'send' : 'save');
    try {
      const result = await callAdmin<Created>('manage-invoices', {
        action: 'create',
        customer,
        notes: notes.trim() || null,
        send,
        message: message.trim() || null,
        sessions: sessions.map((s) => ({
          service_id: s.service_id,
          provider_id: providerId,
          location_id: s.location_id,
          bike_type_id: s.bike_type_id,
          starts_at: s.starts_at,
          ends_at: s.ends_at,
          calendar_event_id: s.calendar_event_id,
          riders: sessionRiders.map((r) => ({ name: r.name.trim(), email: r.email.trim() })),
        })),
      });
      setCreated(result);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(undefined);
    }
  }

  if (loadError) return <Frame><p className="text-sm text-red-400">Couldn't load: {loadError}</p></Frame>;
  if (!options) return <Frame><p className="text-sm text-gray-400">Loading…</p></Frame>;

  if (created) {
    return (
      <Frame>
        <div className="border border-green-700/60 bg-green-900/30 rounded p-4 text-sm grid gap-2" role="status">
          <p className="font-medium">
            Invoice #{created.order_number} created for {customer.name}: ${centsToDollars(created.total_cents)}.
          </p>
          <p>
            {created.emailed === true
              ? `Emailed to ${customer.email}.`
              : created.emailed === false
                ? "The email couldn't be sent: the Audit Log has the reason. Send it again from Orders."
                : 'Not emailed yet: send it from Orders when you are ready.'}{' '}
            The sessions are booked and on {provider?.name}'s calendar.
          </p>
          <div className="flex flex-wrap gap-4">
            <Link to={`/orders?q=${created.order_number}`} className="text-brand-gold hover:underline">
              Open order #{created.order_number}
            </Link>
            <button
              type="button"
              className="text-brand-gold hover:underline"
              onClick={() => {
                setCreated(undefined);
                setSessions([]);
                setCustomer({ name: '', email: '', phone: '' });
                setNotes('');
                setMessage('');
                loadEvents();
              }}
            >
              New invoice
            </button>
          </div>
        </div>
      </Frame>
    );
  }

  const shownEvents = (events ?? []).filter((e) => showLinked || !e.linked);
  const eventTz = eventsTimezone ?? timezone;

  return (
    <Frame>
      <section className="grid gap-3 mb-8 text-sm">
        <h2 className="font-medium text-base">Provider</h2>
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid gap-1">
            <span className="text-gray-400">Sessions with</span>
            <select className="border rounded px-3 py-2" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
              {options.providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.organization_name && options.providers.some((o) => o.organization_name !== p.organization_name)
                    ? ` (${p.organization_name})`
                    : ''}
                </option>
              ))}
            </select>
          </label>
        </div>
        {servicesOffered.length === 0 && <p className="text-amber-300">{provider?.name} has no scheduled services priced yet.</p>}
      </section>

      <section className="grid gap-3 mb-8 text-sm">
        <h2 className="font-medium text-base">Sessions</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid gap-1 content-start">
            <span className="text-gray-400">Service</span>
            <select className="border rounded px-3 py-2 min-w-0" value={defaults.service_id} onChange={(e) => changeDefaults({ service_id: e.target.value })}>
              {servicesOffered.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · ${centsToDollars(priceOf(s.id))}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1 content-start">
            <span className="text-gray-400">Location</span>
            <select className="border rounded px-3 py-2 min-w-0" value={defaults.location_id} onChange={(e) => changeDefaults({ location_id: e.target.value })}>
              {locationsFor(defaults.service_id).map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1 content-start">
            <span className="text-gray-400">Bike type</span>
            <select className="border rounded px-3 py-2 min-w-0" value={defaults.bike_type_id} onChange={(e) => changeDefaults({ bike_type_id: e.target.value })}>
              {bikeTypesAt(defaults.location_id).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="text-gray-400">These apply to every session. Change one session below if it differs.</p>

        <div className="border border-white/15 rounded p-3 grid gap-3">
          <div className="font-medium">From {provider?.name}'s calendar</div>
          {!provider?.calendar_connected ? (
            <p className="text-gray-400">
              {provider?.name} hasn't connected a Google Calendar, so add sessions by date and time below.
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-end gap-3">
                <label className="grid gap-1">
                  <span className="text-gray-400">From</span>
                  <input type="date" className="border rounded px-3 py-2" value={from} onChange={(e) => setFrom(e.target.value)} />
                </label>
                <label className="grid gap-1">
                  <span className="text-gray-400">To</span>
                  <input type="date" className="border rounded px-3 py-2" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
                </label>
                <Button variant="outline" onClick={loadEvents} isDisabled={eventsLoading}>
                  {eventsLoading ? 'Loading…' : 'Show events'}
                </Button>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={showLinked} onChange={(e) => setShowLinked(e.target.checked)} />
                  Show events already linked to an order
                </label>
              </div>
              {eventsError && <p className="text-red-400" role="alert">{eventsError}</p>}
              {events && shownEvents.length === 0 && <p className="text-gray-400">No events to show in those dates.</p>}
              {shownEvents.length > 0 && (
                <ul className="grid gap-1 max-h-96 overflow-y-auto">
                  {shownEvents.map((e) => {
                    const chosen = sessions.some((s) => s.calendar_event_id === e.id);
                    return (
                      <li key={e.id}>
                        <label className={`flex items-start gap-2 ${e.linked ? 'text-gray-500' : ''}`}>
                          <input
                            type="checkbox"
                            className="mt-1"
                            checked={chosen}
                            disabled={!!e.linked}
                            onChange={() => toggleEvent(e)}
                          />
                          <span>
                            <span className="font-medium">{e.summary || '(no title)'}</span>{' '}
                            <span className="text-gray-300">{eventWhen(e.starts_at, e.ends_at, eventTz)}</span>
                            {e.recurring && <span className="text-gray-400"> · repeating</span>}
                            {e.attendees.length > 0 && (
                              <span className="text-gray-400"> · {e.attendees.map((a) => a.name ?? a.email).join(', ')}</span>
                            )}
                            {e.linked && (
                              <span>
                                {' '}
                                · order #{e.linked.order_number}
                                {e.linked.customer_name ? ` (${e.linked.customer_name})` : ''}
                              </span>
                            )}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <label className="grid gap-1">
            <span className="text-gray-400">Or a session on</span>
            <input type="date" className="border rounded px-3 py-2" value={manualDay} onChange={(e) => setManualDay(e.target.value)} />
          </label>
          <label className="grid gap-1">
            <span className="text-gray-400">at</span>
            <input type="time" className="border rounded px-3 py-2" value={manualTime} onChange={(e) => setManualTime(e.target.value)} />
          </label>
          <Button variant="outline" onClick={addManualSession} isDisabled={!defaults.service_id}>
            Add session
          </Button>
        </div>

        {sessions.length > 0 && (
          <ol className="grid gap-3">
            {sessions.map((s, index) => (
              <li key={s.key} className="border border-white/15 rounded p-3 grid gap-2">
                <div className="flex flex-wrap justify-between gap-2">
                  <span>
                    <span className="font-medium">Session {index + 1}</span> ·{' '}
                    <span className="text-gray-300">{eventWhen(s.starts_at, s.ends_at, timezone)}</span>
                    <span className="text-gray-400">
                      {s.calendar_event_id ? ` · from “${s.event_summary || '(no title)'}”` : ' · a new calendar event'}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="text-red-400 hover:underline"
                    onClick={() => setSessions((prev) => prev.filter((x) => x.key !== s.key))}
                  >
                    Remove
                  </button>
                </div>
                <div className="grid gap-2 sm:grid-cols-3">
                  <select
                    className="border rounded px-3 py-2 min-w-0"
                    aria-label={`Session ${index + 1} service`}
                    value={s.service_id}
                    onChange={(e) => updateSession(s.key, { service_id: e.target.value })}
                  >
                    {servicesOffered.map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name} · ${centsToDollars(priceOf(x.id))}
                      </option>
                    ))}
                  </select>
                  <select
                    className="border rounded px-3 py-2 min-w-0"
                    aria-label={`Session ${index + 1} location`}
                    value={s.location_id}
                    onChange={(e) => updateSession(s.key, { location_id: e.target.value })}
                  >
                    {locationsFor(s.service_id).map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                  <select
                    className="border rounded px-3 py-2 min-w-0"
                    aria-label={`Session ${index + 1} bike type`}
                    value={s.bike_type_id}
                    onChange={(e) => updateSession(s.key, { bike_type_id: e.target.value })}
                  >
                    {bikeTypesAt(s.location_id).map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </div>
              </li>
            ))}
          </ol>
        )}
        {sessions.length > 0 && (
          <p>
            {sessions.length} {sessions.length === 1 ? 'session' : 'sessions'} · ${centsToDollars(subtotal)}
            <span className="text-gray-400"> plus any fees your organization adds to every order</span>
          </p>
        )}
        {sessions.some((s) => dayIn(s.starts_at, timezone) < today()) && (
          <p className="text-amber-300">Some sessions are in the past. They'll still be booked and billed.</p>
        )}
      </section>

      <section className="grid gap-3 mb-8 text-sm">
        <h2 className="font-medium text-base">Customer</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid gap-1 content-start">
            <span className="text-gray-400">Name</span>
            <input
              className="border rounded px-3 py-2 min-w-0"
              list="invoice-customer-names"
              autoComplete="off"
              placeholder={knownCustomers.length ? 'Pick a customer or type a new one' : undefined}
              value={customer.name}
              onChange={(e) => chooseByName(e.target.value)}
            />
            <datalist id="invoice-customer-names">
              {knownCustomers.map((c) => (
                <option key={c.email} value={customerLabel(c)} />
              ))}
            </datalist>
          </label>
          <label className="grid gap-1 content-start">
            <span className="text-gray-400">Email</span>
            <input
              type="email"
              className="border rounded px-3 py-2 min-w-0"
              list="invoice-customer-emails"
              autoComplete="off"
              value={customer.email}
              onChange={(e) => chooseByEmail(e.target.value)}
            />
            <datalist id="invoice-customer-emails">
              {knownCustomers.map((c) => (
                <option key={c.email} value={c.email} label={c.name} />
              ))}
            </datalist>
          </label>
          <label className="grid gap-1 content-start">
            <span className="text-gray-400">Phone (optional)</span>
            <input type="tel" className="border rounded px-3 py-2 min-w-0" value={customer.phone} onChange={(e) => setCustomer({ ...customer, phone: e.target.value })} />
          </label>
        </div>
        {customer.email.trim() && (
          <p className="text-xs text-gray-400 -mt-1">
            {existingCustomer ? `Existing customer: ${existingCustomer.name}` : 'New customer: they will be added when the invoice is created.'}
          </p>
        )}
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={ridersAreCustomer} onChange={(e) => setRidersAreCustomer(e.target.checked)} />
          The customer is the only rider
        </label>
        {!ridersAreCustomer && (
          <div className="grid gap-2">
            <span className="text-gray-400">Riders in every session</span>
            {riders.map((r, i) => (
              <div key={i} className="flex flex-wrap gap-2">
                <input
                  className="border rounded px-3 py-2 min-w-0 flex-1"
                  placeholder="Name"
                  aria-label={`Rider ${i + 1} name`}
                  value={r.name}
                  onChange={(e) => setRiders(riders.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                />
                <input
                  type="email"
                  className="border rounded px-3 py-2 min-w-0 flex-1"
                  placeholder="Email"
                  aria-label={`Rider ${i + 1} email`}
                  value={r.email}
                  onChange={(e) => setRiders(riders.map((x, j) => (j === i ? { ...x, email: e.target.value } : x)))}
                />
                {riders.length > 1 && (
                  <button type="button" className="text-red-400 hover:underline" onClick={() => setRiders(riders.filter((_, j) => j !== i))}>
                    Remove
                  </button>
                )}
              </div>
            ))}
            <button type="button" className="text-brand-gold hover:underline justify-self-start" onClick={() => setRiders([...riders, { name: '', email: '' }])}>
              Add a rider
            </button>
          </div>
        )}
      </section>

      <section className="grid gap-3 mb-6 text-sm">
        <label className="grid gap-1">
          <span className="text-gray-400">Notes on the order (optional, not emailed)</span>
          <textarea className="border rounded px-3 py-2 min-h-16" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </label>
        <label className="grid gap-1">
          <span className="text-gray-400">Message in the invoice email (optional)</span>
          <textarea className="border rounded px-3 py-2 min-h-16" value={message} onChange={(e) => setMessage(e.target.value)} />
        </label>
      </section>

      {error && (
        <p className="text-sm text-red-400 mb-3" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => create(true)} isDisabled={!!saving}>
          {saving === 'send' ? 'Creating…' : 'Create and email invoice'}
        </Button>
        <Button variant="outline" onClick={() => create(false)} isDisabled={!!saving}>
          {saving === 'save' ? 'Creating…' : 'Create without emailing'}
        </Button>
      </div>
      <p className="text-sm text-gray-400 mt-3">
        The sessions are booked as soon as the invoice is created, and each calendar event you picked is updated with the
        session's details. The customer pays by card from the link in the email, or you record their check on Orders.
      </p>
    </Frame>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-xl font-semibold">New invoice</h1>
        <Link to="/orders" className="text-sm text-brand-gold hover:underline">
          Orders
        </Link>
      </div>
      <p className="text-sm text-gray-400 mb-8">
        Schedule sessions for a customer and send them an invoice to pay. Pick events you already put on your calendar,
        or add times that aren't on it yet.
      </p>
      {children}
    </div>
  );
}
