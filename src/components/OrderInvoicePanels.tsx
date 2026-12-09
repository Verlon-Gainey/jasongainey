import { useEffect, useMemo, useState } from 'react';
import { Button } from './ui/button';
import {
  CalendarEvent,
  dayIn,
  eventWhen,
  invoicePayUrl,
  linkCalendarEvents,
  loadCalendarEvents,
  sendInvoice,
} from '../lib/invoices';

// The Orders screen's invoice panels (migration provider_invoices): sending
// an unpaid invoice to the customer, and linking an order's sessions to
// events the provider made by hand on their Google Calendar.

interface PanelProps<T> {
  order: T;
  onClose: () => void;
  onFinished: (message: string) => void;
}

export function SendInvoicePanel({
  order,
  onClose,
  onFinished,
}: PanelProps<{ id: string; order_number: number; invoice_token: string; invoice_sent_at: string | null; customers: { name: string; email: string } | null }>) {
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();
  const payUrl = invoicePayUrl(order.invoice_token);

  async function send() {
    setSaving(true);
    setError(undefined);
    try {
      const { emailed } = await sendInvoice(order.id, message);
      if (!emailed) throw new Error("The email couldn't be sent. The Audit Log has the reason.");
      onFinished(`Invoice #${order.order_number} emailed to ${order.customers?.email ?? 'the customer'}.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(payUrl);
      setCopied(true);
    } catch {
      setError("Couldn't copy the link: select it and copy it yourself.");
    }
  }

  return (
    <section className="mt-4 border-t border-white/10 pt-4" aria-label="Send invoice">
      <h3 className="font-medium mb-1">{order.invoice_sent_at ? 'Send invoice again' : 'Send invoice'}</h3>
      <p className="text-sm text-gray-400 mb-4">
        Emails {order.customers?.email ?? 'the customer'} the sessions, the amount due and a link to pay by card.
        {order.invoice_sent_at
          ? ` Last sent ${new Date(order.invoice_sent_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.`
          : ' The riders get their required-forms email with it.'}
      </p>
      <label className="grid gap-1 text-sm mb-3">
        <span className="font-medium">Message to the customer (optional)</span>
        <textarea className="border rounded px-3 py-2 min-h-20" value={message} onChange={(e) => setMessage(e.target.value)} />
      </label>
      <div className="text-sm mb-4">
        <span className="text-gray-400">Pay link: </span>
        <span className="break-all">{payUrl}</span>{' '}
        <button type="button" className="text-brand-gold hover:underline" onClick={copy}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {error && (
        <p className="text-sm text-red-400 mb-3" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={send} isDisabled={saving}>
          {saving ? 'Sending…' : 'Email invoice'}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={onClose}>
          Close
        </button>
      </div>
    </section>
  );
}

export interface LinkableSession {
  id: string;
  label: string;
  starts_at: string;
  ends_at: string;
  provider_id: string;
  provider_name: string;
  timezone: string;
  google_calendar_event_id: string | null;
}

/**
 * Each scheduled session on the order next to the events on its provider's
 * calendar that day. Choosing one makes that the session's event: it's
 * rewritten with the session's details (and moved to its time), and an event
 * the app had added for the session is removed.
 */
export function LinkEventsPanel({
  order,
  sessions,
  onClose,
  onFinished,
}: PanelProps<{ id: string; order_number: number }> & { sessions: LinkableSession[] }) {
  // Events by provider, covering every session's day.
  const [events, setEvents] = useState<Map<string, CalendarEvent[]>>();
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const providers = useMemo(() => {
    const byProvider = new Map<string, LinkableSession[]>();
    for (const s of sessions) byProvider.set(s.provider_id, [...(byProvider.get(s.provider_id) ?? []), s]);
    return byProvider;
  }, [sessions]);

  useEffect(() => {
    let current = true;
    Promise.all(
      [...providers.entries()].map(async ([providerId, list]) => {
        const days = list.map((s) => dayIn(s.starts_at, s.timezone)).sort();
        const { events } = await loadCalendarEvents(providerId, days[0], days[days.length - 1]);
        return [providerId, events] as const;
      }),
    )
      .then((loaded) => {
        if (!current) return;
        const map = new Map(loaded);
        setEvents(map);
        // Start each session on the unlinked event at its exact time, if any.
        const start: Record<string, string> = {};
        for (const s of sessions) {
          const match = (map.get(s.provider_id) ?? []).find(
            (e) => !e.linked && e.starts_at === new Date(s.starts_at).toISOString() && e.id !== s.google_calendar_event_id,
          );
          if (match) start[s.id] = match.id;
        }
        setChoices(start);
      })
      .catch((e) => current && setError((e as Error).message));
    return () => {
      current = false;
    };
  }, [providers, sessions]);

  const links = Object.entries(choices)
    .filter(([, eventId]) => eventId)
    .map(([booking_id, calendar_event_id]) => ({ booking_id, calendar_event_id }));
  const chosen = links.map((l) => l.calendar_event_id);
  const duplicate = new Set(chosen).size !== chosen.length;

  async function save() {
    setSaving(true);
    setError(undefined);
    try {
      const { linked } = await linkCalendarEvents(order.id, links);
      const failed = linked.filter((l) => !l.synced).length;
      onFinished(
        `${linked.length} ${linked.length === 1 ? 'session' : 'sessions'} on order #${order.order_number} linked to calendar events.` +
          (failed ? ` ${failed} couldn't be updated on Google Calendar yet: the Audit Log has the reason.` : ''),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="mt-4 border-t border-white/10 pt-4" aria-label="Link calendar events">
      <h3 className="font-medium mb-1">Link calendar events to order #{order.order_number}</h3>
      <p className="text-sm text-gray-400 mb-4">
        Pick the event you made by hand for each session. It's updated with everything a booked session's event shows:
        the service, location, riders and their forms links. An event at a different time is moved to the session's time,
        and an event the site had added for the session is removed.
      </p>
      {!events && !error && <p className="text-sm text-gray-400">Loading calendar events…</p>}
      {events && (
        <div className="grid gap-3 mb-4 text-sm">
          {sessions.map((s) => {
            const sameDay = (events.get(s.provider_id) ?? []).filter(
              (e) => dayIn(e.starts_at, s.timezone) === dayIn(s.starts_at, s.timezone),
            );
            const current = sameDay.find((e) => e.id === s.google_calendar_event_id);
            const options = sameDay.filter((e) => e.id !== s.google_calendar_event_id && (!e.linked || e.linked.booking_id === s.id));
            const picked = options.find((e) => e.id === choices[s.id]);
            return (
              <div key={s.id} className="grid gap-1">
                <div>
                  <span className="font-medium">{s.label}</span> ·{' '}
                  <span className="text-gray-300">{eventWhen(s.starts_at, s.ends_at, s.timezone)}</span> ·{' '}
                  <span className="text-gray-400">{s.provider_name}</span>
                </div>
                {current && <div className="text-gray-400">Now on the calendar as “{current.summary || '(no title)'}”.</div>}
                {options.length === 0 ? (
                  <div className="text-gray-400">No other events on {s.provider_name}'s calendar that day.</div>
                ) : (
                  <select
                    className="border rounded px-3 py-2 min-w-0"
                    aria-label={`Calendar event for ${s.label}`}
                    value={choices[s.id] ?? ''}
                    onChange={(e) => setChoices((prev) => ({ ...prev, [s.id]: e.target.value }))}
                  >
                    <option value="">Leave as it is</option>
                    {options.map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.summary || '(no title)'} · {eventWhen(e.starts_at, e.ends_at, s.timezone)}
                      </option>
                    ))}
                  </select>
                )}
                {picked && picked.starts_at !== new Date(s.starts_at).toISOString() && (
                  <div className="text-amber-300">This event is at a different time: it will be moved to the session's time.</div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {duplicate && <p className="text-sm text-red-400 mb-3">Each session needs its own event.</p>}
      {error && (
        <p className="text-sm text-red-400 mb-3" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={save} isDisabled={saving || links.length === 0 || duplicate}>
          {saving ? 'Linking…' : 'Link and update events'}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={onClose}>
          Close
        </button>
      </div>
    </section>
  );
}
