import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button } from '../components/ui/button';
import FormsBadge from '../components/FormsBadge';
import { useAuth } from '../lib/authContext';
import { callAdmin } from '../lib/adminApi';
import { supabase } from '../lib/supabaseClient';
import { getFunctionErrorMessage } from '../lib/functionError';
import type { DashboardOfferings } from '../lib/dashboardOfferings';
import { dashboardSections } from '../lib/dashboardNav';
import SamePersonChoice, { type Identity } from '../components/SamePersonChoice';

type Severity = 'critical' | 'warning';

interface AttentionItem {
  kind: string;
  severity: Severity;
  title: string;
  detail?: string;
  action?: { label: string; to: string };
  // A row is usually just something to read, sometimes a link. A seat
  // request is answered where it is read: the coach says yes or no without
  // going to find the lesson first.
  items: {
    text: string;
    to?: string;
    decide?: { request_id: string; rider_name: string };
    // A lesson on a restricted bike type, approved from here.
    approve?: { booking_id: string };
    // A rider whose signature is under another email: confirming it is the
    // same person makes the form count.
    link?: { signed_name: string; signed_email: string; listed_name: string; listed_email: string };
  }[];
}

interface UpcomingLesson {
  booking_id: string;
  starts_at: string;
  timezone: string;
  service_name: string;
  location_name: string | null;
  provider_name: string | null;
  organization_name: string | null;
  order_number: number | null;
  order_status: string | null;
  payment_provider: string | null;
  riders_total: number;
  riders_complete: number;
  declined: number;
  declined_forms: string[];
}

interface Numbers {
  week_start: string;
  week_end: string;
  month_start: string;
  lessons_this_week: number;
  lessons_this_month: number;
  revenue_this_month_cents: number;
  paid_orders_this_month: number;
  outstanding_checks_count: number;
  outstanding_checks_cents: number;
}

interface DashboardData {
  role: 'admin' | 'provider';
  organizations: { id: string; name: string }[];
  organization_id: string | null;
  organization_name: string | null;
  timezone: string;
  // Whether the organization (or site) shown offers lessons or events.
  // Missing from an older get-dashboard: everything is shown.
  offerings?: DashboardOfferings;
  attention: AttentionItem[];
  upcoming: UpcomingLesson[];
  numbers: Numbers;
}

// Status colors are reserved for state and always ship with an icon and a
// text label, never color alone.
const STATUS = {
  critical: { label: 'Action needed', badge: 'bg-[#d03b3b] text-white', icon: 'text-[#ec6b6b]' },
  warning: { label: 'Check', badge: 'bg-[#fab219] text-brand-black', icon: 'text-[#fab219]' },
} as const;
const COLLAPSED_ROWS = 5;

const plural = (count: number, word: string, many = `${word}s`) => (count === 1 ? word : many);
const money = (cents: number) =>
  `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// A YYYY-MM-DD date for display, without shifting it through any timezone.
const calendarDate = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' });

function formatWhen(iso: string, timeZone: string) {
  return new Date(iso).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  });
}

// Admin (/admin) and Provider (/provider) dashboard home: what needs attention,
// the next 7 days of lessons, this week's and month's numbers, then every
// section of the dashboard. The lesson parts, and links that only apply to
// lessons, show only where a scheduled service is offered (offerings).
// Providers see their own organization; admins see every organization or
// filter to one (?org=).
export default function DashboardHome() {
  const { role, user, isOrgAdmin } = useAuth();
  const [params, setParams] = useSearchParams();
  const organizationFilter = params.get('org') ?? '';
  const [data, setData] = useState<DashboardData>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(
        await callAdmin<DashboardData>('get-dashboard', organizationFilter ? { organization_id: organizationFilter } : {}),
      );
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [organizationFilter]);

  useEffect(() => {
    load();
  }, [load]);

  // The cards follow the organization chosen above, once the dashboard says
  // what it offers.
  const sections = (dashboardSections(role, isOrgAdmin, data?.offerings) ?? [])
    .map((section) => ({ ...section, links: section.links.filter((link) => !link.end) }))
    .filter((section) => section.links.length > 0);
  const isAdmin = role === 'admin';
  const offersLessons = data?.offerings?.lessons ?? true;
  const offersRiders = offersLessons || (data?.offerings?.events ?? true);

  return (
    <div className="max-w-5xl">
      <h1 className="text-xl font-semibold mb-1">{isAdmin ? 'Admin dashboard' : 'Provider dashboard'}</h1>
      <p className="text-sm text-gray-400 mb-4">
        {isAdmin
          ? data?.organization_name
            ? `Showing ${data.organization_name}.`
            : 'Showing every organization.'
          : data?.organization_name
            ? `${data.organization_name}.`
            : "Your organization's orders and forms."}
        {user?.email && <> Signed in as {user.email}.</>}
      </p>

      <div className="flex flex-wrap items-center gap-3 mb-8">
        {isAdmin && (data?.organizations.length ?? 0) > 1 && (
          <label className="text-sm flex items-center gap-2">
            <span className="text-gray-400">Organization</span>
            <select
              className="border rounded px-3 py-2"
              value={organizationFilter}
              onChange={(e) => setParams(e.target.value ? { org: e.target.value } : {})}
            >
              <option value="">All organizations</option>
              {data!.organizations.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <Button variant="outline" onClick={load} isDisabled={loading}>
          {loading ? 'Loading…' : 'Refresh'}
        </Button>
      </div>

      {/* Below the organization picker: a site admin's QR codes are the
          chosen organization's, so the choice comes first. */}
      {/* Rider forms only matter where riders sign them: lessons or events. */}
      {offersRiders && (
        <FormsQrBanner
          organizationId={isAdmin ? organizationFilter : ''}
          needsOrganization={isAdmin && !organizationFilter && (data?.organizations.length ?? 0) > 1}
        />
      )}

      {error && (
        <p className="text-sm text-red-400 mb-6" role="alert">
          Couldn't load the dashboard: {error}
        </p>
      )}
      {!data && loading && <p className="text-sm text-gray-400 mb-6">Loading…</p>}

      {data && (
        <>
          <AttentionSection items={data.attention} onChanged={load} />
          {/* Lessons only where a scheduled service is offered. */}
          {offersLessons && (
            <UpcomingSection lessons={data.upcoming} showOrganization={isAdmin && !data.organization_id} />
          )}
          <NumbersSection numbers={data.numbers} timezone={data.timezone} lessons={offersLessons} />
        </>
      )}

      <section aria-labelledby="sections-heading" className="mt-2">
        <h2 id="sections-heading" className="font-medium mb-3">
          All sections
        </h2>
        <div className="grid gap-6">
          {sections.map((section, i) => (
            <div key={section.title ?? i}>
              {section.title && <h3 className="text-xs uppercase tracking-wide text-gray-400 mb-2">{section.title}</h3>}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {section.links.map((link) => (
                  <Link
                    key={link.to}
                    to={
                      link.orgScoped && isAdmin && organizationFilter
                        ? `${link.to}?org=${encodeURIComponent(organizationFilter)}`
                        : link.to
                    }
                    className="block border border-white/15 rounded p-4 hover:border-brand-gold transition-colors"
                  >
                    <span className="block font-medium text-brand-gold">{link.label}</span>
                    <span className="block text-sm text-gray-400 mt-1">{link.description}</span>
                  </Link>
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

// Quick access to the rider forms' QR codes, right at the top of both the
// admin and coach dashboards: a coach pulls this up on their phone at the
// trailhead, so it shouldn't take a hunt through the menu. The codes are one
// organization's forms: a coach's own, or for a site admin the organization
// chosen here, handed on so the QR page doesn't ask again.
function FormsQrBanner({ organizationId, needsOrganization }: { organizationId: string; needsOrganization: boolean }) {
  return (
    <section
      aria-labelledby="forms-qr-heading"
      className="mb-8 border border-brand-gold/60 bg-brand-gold/5 rounded p-4 flex flex-wrap items-center justify-between gap-4"
    >
      <div className="min-w-0">
        <h2 id="forms-qr-heading" className="font-medium text-brand-gold">
          Rider forms · QR codes
        </h2>
        <p className="text-sm text-gray-400 mt-1">
          {needsOrganization
            ? 'Each organization has its own forms — choose one above to show its codes.'
            : 'Show a code for riders to scan, or print it: Liability Waiver and Social Media Consent & Release.'}
        </p>
      </div>
      <Link
        to={organizationId ? `/forms-qr-codes?org=${encodeURIComponent(organizationId)}` : '/forms-qr-codes'}
        className="shrink-0 px-4 py-2 rounded bg-brand-gold text-brand-black font-display font-extrabold text-sm hover:opacity-90 transition-opacity"
      >
        Open QR codes
      </Link>
    </section>
  );
}

function StatusIcon({ severity }: { severity: Severity | 'good' }) {
  if (severity === 'good') {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0 text-[#0ca30c]">
        <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" />
        <path d="M7.5 12.5l3 3 6-6.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true" className={`shrink-0 mt-0.5 ${STATUS[severity].icon}`}>
      {severity === 'critical' ? (
        <>
          <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" />
          <path d="M12 7v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          <circle cx="12" cy="16.5" r="1.2" fill="currentColor" />
        </>
      ) : (
        <>
          <path d="M12 3l10 18H2L12 3z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
          <path d="M12 10v5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          <circle cx="12" cy="18" r="1.1" fill="currentColor" />
        </>
      )}
    </svg>
  );
}

/**
 * Yes or no to one extra rider, from the dashboard.
 *
 * Only the coach teaching the lesson can answer, which the server enforces —
 * this is just the two buttons. A decline can carry a reason, because "not
 * this time" with nothing after it is a worse answer than the coach usually
 * means.
 */
function DecideSeatRequest({
  decide,
  onChanged,
}: {
  decide: { request_id: string; rider_name: string };
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function answer(approve: boolean) {
    if (!approve) {
      const confirmed = window.confirm(`Decline ${decide.rider_name}? They'll be emailed, and nothing is charged.`);
      if (!confirmed) return;
    }
    const reason = approve ? undefined : window.prompt('Anything to tell them? (optional)') ?? undefined;
    setBusy(true);
    setError(undefined);
    const { error: callError } = await supabase.functions.invoke('decide-seat-request', {
      body: { request_id: decide.request_id, approve, reason },
    });
    setBusy(false);
    if (callError) {
      setError(await getFunctionErrorMessage(callError, 'That request could not be answered.'));
      return;
    }
    onChanged();
  }

  return (
    <span className="ml-2 inline-flex items-center gap-3">
      <button
        type="button"
        className="text-brand-gold hover:underline disabled:opacity-50"
        disabled={busy}
        onClick={() => answer(true)}
      >
        Approve
      </button>
      <button
        type="button"
        className="text-gray-300 hover:text-red-400 disabled:opacity-50"
        disabled={busy}
        onClick={() => answer(false)}
      >
        Decline
      </button>
      {error && <span className="text-red-400">{error}</span>}
    </span>
  );
}

/**
 * Approving a lesson booked on a bike type restricted at its location. The
 * server checks this coach is the one teaching it. There is no decline: a
 * lesson that can't go ahead is changed or cancelled from its order.
 */
function ApproveBooking({ approve, onChanged }: { approve: { booking_id: string }; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function confirmApproval() {
    if (!window.confirm('Approve this lesson? The customer will be emailed that their booking is accepted.')) return;
    setBusy(true);
    setError(undefined);
    const { error: callError } = await supabase.functions.invoke('approve-booking', {
      body: { booking_id: approve.booking_id },
    });
    setBusy(false);
    if (callError) {
      setError(await getFunctionErrorMessage(callError, 'That lesson could not be approved.'));
      return;
    }
    onChanged();
  }

  return (
    <span className="ml-2 inline-flex items-center gap-3">
      <button
        type="button"
        className="text-brand-gold hover:underline disabled:opacity-50"
        disabled={busy}
        onClick={confirmApproval}
      >
        Approve
      </button>
      {error && <span className="text-red-400">{error}</span>}
    </span>
  );
}

/**
 * "Yes, that is the same person" — from the dashboard, in one press.
 *
 * It records a decision rather than loosening a rule: the two records become
 * one, the one not kept still resolves to it, and has_valid_form follows.
 * Everything else still matches on name AND email, and nothing is ever
 * merged automatically.
 *
 * Which of the two is kept is the coach's choice. The signature is offered
 * first because a rider fills in their own waiver, while the rider line was
 * typed by whoever did the booking — but only the person looking at the two
 * can actually tell.
 */
function LinkRiderIdentity({
  link,
  onChanged,
}: {
  link: { signed_name: string; signed_email: string; listed_name: string; listed_email: string };
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function merge(keep: Identity, mergeInto: Identity, reason: string) {
    setBusy(true);
    setError(undefined);
    const { error: callError } = await supabase.functions.invoke('get-forms-status', {
      body: {
        action: 'merge',
        keep_name: keep.name,
        keep_email: keep.email,
        merge_name: mergeInto.name,
        merge_email: mergeInto.email,
        reason,
      },
    });
    setBusy(false);
    if (callError) {
      setError(await getFunctionErrorMessage(callError, "That couldn't be merged."));
      return;
    }
    onChanged();
  }

  return (
    <span className="ml-2 inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      <SamePersonChoice
        signed={{ name: link.signed_name, email: link.signed_email }}
        listed={{ name: link.listed_name, email: link.listed_email }}
        reason="Signed with a different email address; confirmed from the dashboard"
        onMerge={merge}
        busy={busy}
      />
      {error && <span className="text-red-400">{error}</span>}
    </span>
  );
}

function AttentionSection({ items, onChanged }: { items: AttentionItem[]; onChanged: () => void }) {
  return (
    <section aria-labelledby="attention-heading" className="mb-10">
      <h2 id="attention-heading" className="font-medium mb-3">
        Needs attention
      </h2>
      {items.length === 0 ? (
        <p className="flex items-center gap-2 text-sm border border-white/15 rounded px-4 py-3" role="status">
          <StatusIcon severity="good" />
          Nothing needs attention right now.
        </p>
      ) : (
        <ul className="grid gap-3">
          {items.map((item) => (
            <AttentionCard key={item.kind} item={item} onChanged={onChanged} />
          ))}
        </ul>
      )}
    </section>
  );
}

function AttentionCard({ item, onChanged }: { item: AttentionItem; onChanged: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const status = STATUS[item.severity];
  const rows = expanded ? item.items : item.items.slice(0, COLLAPSED_ROWS);
  const hidden = item.items.length - rows.length;

  return (
    <li className="border border-white/15 rounded p-4" aria-label={item.title}>
      <div className="flex flex-wrap items-start gap-3">
        <StatusIcon severity={item.severity} />
        <div className="min-w-0 flex-1 basis-56">
          <p className="font-medium">{item.title}</p>
          {item.detail && <p className="text-sm text-gray-400">{item.detail}</p>}
          {rows.length > 0 && (
            <ul className="mt-2 grid gap-1 text-sm">
              {rows.map((row, i) => (
                <li key={i} className="break-words">
                  {row.to ? (
                    <Link to={row.to} className="text-brand-gold hover:underline">
                      {row.text}
                    </Link>
                  ) : (
                    <span className="text-gray-200">{row.text}</span>
                  )}
                  {row.decide && <DecideSeatRequest decide={row.decide} onChanged={onChanged} />}
                  {row.approve && <ApproveBooking approve={row.approve} onChanged={onChanged} />}
                  {row.link && <LinkRiderIdentity link={row.link} onChanged={onChanged} />}
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-sm">
            {(hidden > 0 || expanded) && item.items.length > COLLAPSED_ROWS && (
              <button type="button" className="text-gray-300 hover:text-brand-gold" onClick={() => setExpanded((e) => !e)}>
                {expanded ? 'Show fewer' : `Show all ${item.items.length}`}
              </button>
            )}
            {item.action && (
              <Link to={item.action.to} className="text-brand-gold hover:underline">
                {item.action.label} →
              </Link>
            )}
          </div>
        </div>
        <span className={`shrink-0 rounded px-2 py-0.5 text-xs font-medium ${status.badge}`}>{status.label}</span>
      </div>
    </li>
  );
}

function UpcomingSection({ lessons, showOrganization }: { lessons: UpcomingLesson[]; showOrganization: boolean }) {
  return (
    <section aria-labelledby="upcoming-heading" className="mb-10">
      <h2 id="upcoming-heading" className="font-medium mb-3">
        Upcoming lessons <span className="text-sm font-normal text-gray-400">· next 7 days</span>
      </h2>
      {lessons.length === 0 ? (
        <p className="text-sm text-gray-400 border border-white/15 rounded px-4 py-3">No lessons in the next 7 days.</p>
      ) : (
        <ol className="border border-white/15 rounded divide-y divide-white/10">
          {lessons.map((lesson) => {
            const when = formatWhen(lesson.starts_at, lesson.timezone);
            const paid = lesson.order_status === 'paid';
            return (
              <li
                key={lesson.booking_id}
                className="grid gap-2 px-4 py-3 text-sm md:grid-cols-[10.5rem_minmax(0,1fr)_auto] md:items-center"
                aria-label={`${when} ${lesson.service_name}`}
              >
                <div className="font-medium tabular-nums">{when}</div>
                <div className="min-w-0">
                  <div>{lesson.service_name}</div>
                  <div className="text-gray-400">
                    {[
                      lesson.location_name,
                      lesson.provider_name,
                      showOrganization ? lesson.organization_name : null,
                      `${lesson.riders_total} ${plural(lesson.riders_total, 'rider')}`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 md:justify-end">
                  {lesson.order_number && (
                    <FormsBadge
                      orderNumber={lesson.order_number}
                      forms={{
                        complete: lesson.riders_total > 0 && lesson.riders_complete === lesson.riders_total,
                        riders_total: lesson.riders_total,
                        riders_complete: lesson.riders_complete,
                        declined: lesson.declined,
                        declined_forms: lesson.declined_forms,
                      }}
                    />
                  )}
                  <span className={`rounded px-2 py-0.5 text-xs font-medium ${paid ? 'bg-green-700/80 text-white' : 'bg-white/10'}`}>
                    {paid ? 'Paid' : lesson.payment_provider === 'check' ? 'Unpaid · check' : 'Unpaid'}
                  </span>
                  {lesson.order_number && (
                    <Link to={`/orders?q=${lesson.order_number}`} className="text-brand-gold hover:underline">
                      Order #{lesson.order_number}
                    </Link>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

function NumbersSection({ numbers, timezone, lessons }: { numbers: Numbers; timezone: string; lessons: boolean }) {
  const lessonTiles = [
    {
      label: 'Lessons this week',
      value: String(numbers.lessons_this_week),
      note: `${calendarDate(numbers.week_start, { weekday: 'short', month: 'short', day: 'numeric' })} – ${calendarDate(numbers.week_end, { weekday: 'short', month: 'short', day: 'numeric' })}`,
    },
    {
      label: 'Lessons this month',
      value: String(numbers.lessons_this_month),
      note: calendarDate(numbers.month_start, { month: 'long', year: 'numeric' }),
    },
  ];
  const tiles = [
    ...(lessons ? lessonTiles : []),
    {
      label: 'Revenue this month',
      value: money(numbers.revenue_this_month_cents),
      note: `${numbers.paid_orders_this_month} paid ${plural(numbers.paid_orders_this_month, 'order')}`,
    },
    {
      label: 'Outstanding checks',
      value: money(numbers.outstanding_checks_cents),
      note: `${numbers.outstanding_checks_count} unpaid check ${plural(numbers.outstanding_checks_count, 'order')}`,
    },
  ];

  return (
    <section aria-labelledby="numbers-heading" className="mb-10">
      <h2 id="numbers-heading" className="font-medium mb-3">
        Numbers
      </h2>
      <dl className={`grid gap-3 grid-cols-2 ${lessons ? 'lg:grid-cols-4' : ''}`}>
        {tiles.map((tile) => (
          <div key={tile.label} className="border border-white/15 rounded p-4 min-w-0">
            <dt className="text-sm text-gray-400">{tile.label}</dt>
            <dd className="mt-1 font-sans text-2xl sm:text-3xl font-semibold text-white break-words">{tile.value}</dd>
            <dd className="mt-1 text-xs text-gray-400">{tile.note}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-xs text-gray-400">
        {lessons && <>Lessons are counted by lesson date; weeks run Monday to Sunday ({timezone.replace('_', ' ')} time). </>}
        Revenue is paid orders placed this month.
      </p>
    </section>
  );
}
