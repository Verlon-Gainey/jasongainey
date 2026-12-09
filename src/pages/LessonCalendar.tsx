import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button } from '../components/ui/button';
import FormsBadge, { type OrderFormsSummary } from '../components/FormsBadge';
import { useAuth } from '../lib/authContext';
import { callAdmin } from '../lib/adminApi';

interface CalendarLesson {
  booking_id: string;
  starts_at: string;
  ends_at: string;
  timezone: string;
  date: string; // YYYY-MM-DD in the coach's timezone
  service_name: string;
  location_id: string | null;
  location_name: string | null;
  provider_id: string | null;
  provider_name: string | null;
  organization_name: string | null;
  order_number: number | null;
  order_status: string | null;
  payment_provider: string | null;
  buyer: { name: string; email: string } | null;
  is_buyer: boolean;
  riders: { name: string; email: string }[];
  forms: OrderFormsSummary | null;
  // Customers: a package session far enough ahead to cancel themselves.
  can_cancel?: boolean;
}

export interface PackageCredit {
  item_id: string;
  service_id: string;
  service_name: string;
  duration_minutes: number | null;
  max_riders: number;
  quantity: number;
  used: number;
  remaining: number;
}

export interface CustomerPackage {
  purchase_id: string;
  name: string;
  organization_id: string;
  purchased_at: string | null;
  expires_at: string | null;
  expired: boolean;
  credits: PackageCredit[];
}

interface CalendarData {
  role: 'admin' | 'provider' | 'customer';
  own_provider_id?: string | null;
  coaches: { id: string; name: string; active: boolean; organization_name: string | null }[];
  locations?: { id: string; name: string }[];
  lessons: CalendarLesson[];
  // Customers: the packages they've bought, with credits left to schedule.
  packages?: CustomerPackage[];
  // Customers: lessons can't be matched without the account's name and a
  // confirmed email address.
  needs_name?: boolean;
  needs_email?: boolean;
}

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ALL_COACHES = 'all';
const CHIPS_PER_DAY = 3;
const CHIP_RIDERS = 3; // riders named on a lesson in the month grid

const pad = (n: number) => String(n).padStart(2, '0');
const plural = (count: number, word: string, many = `${word}s`) => (count === 1 ? word : many);
const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const shiftMonth = (month: string, by: number) => {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
};
// A YYYY-MM-DD date for display, without shifting it through any timezone.
const calendarDate = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' });
const formatTime = (iso: string, timeZone: string, options: Intl.DateTimeFormatOptions = {}) =>
  new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone, ...options });

// Several people can share an email address, so a customer is a name and
// email together, ignoring case and extra spaces.
const customerKey = (person: { name: string; email: string }) =>
  `${person.name.toLowerCase().trim().replace(/\s+/g, ' ')}|${person.email.toLowerCase().trim()}`;

// Whether a lesson involves this customer, as the buyer or a rider.
function involves(lesson: CalendarLesson, key: string) {
  return (lesson.buyer && customerKey(lesson.buyer) === key) || lesson.riders.some((r) => customerKey(r) === key);
}

// Calendar (/calendar): a month of scheduled lessons, with the chosen day's
// (or the whole month's) lessons listed below. Admins see every lesson and
// coaches their organization's, both filterable by coach, location and
// customer (buyer or rider, by name and email); a coach starts on their own
// lessons.
// Customers see only lessons they bought, ride in, or their minor children
// ride in (see get-calendar). Month, day and filters live in the URL.
export default function LessonCalendar() {
  const { role, user } = useAuth();
  const [params, setParams] = useSearchParams();
  const today = localToday();
  const month = /^\d{4}-\d{2}$/.test(params.get('month') ?? '') ? params.get('month')! : today.slice(0, 7);
  const selectedDay = params.get('day')?.startsWith(month) ? params.get('day')! : '';
  const customerFilter = params.get('customer') ?? '';
  const locationFilter = params.get('location') ?? '';
  const [data, setData] = useState<CalendarData>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string>();

  const isStaff = role === 'admin' || role === 'provider';
  // A coach starts on their own lessons; "All coaches" is kept explicitly.
  const coachParam = params.get('provider') ?? params.get('coach');
  const coachFilter = coachParam ?? (role === 'provider' ? data?.own_provider_id ?? '' : '');

  const update = (changes: Record<string, string | null>) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const [key, value] of Object.entries(changes)) {
          if (value) next.set(key, value);
          else next.delete(key);
        }
        return next;
      },
      { replace: true },
    );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await callAdmin<CalendarData>('get-calendar', { month }));
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [month]);

  useEffect(() => {
    load();
  }, [load]);

  // A customer cancelling one of their own package sessions: the credit comes
  // back, so it can be booked again from My packages. The server checks the
  // organization's cancellation cutoff again.
  async function cancelSession(lesson: CalendarLesson) {
    const when = `${calendarDate(lesson.date, { weekday: 'long', month: 'long', day: 'numeric' })} at ${formatTime(
      lesson.starts_at,
      lesson.timezone,
    )}`;
    if (!window.confirm(`Cancel ${lesson.service_name} on ${when}? The session goes back into your package to rebook.`)) {
      return;
    }
    setNotice(undefined);
    setError(undefined);
    try {
      await callAdmin('cancel-session', { booking_id: lesson.booking_id });
      setNotice(`Cancelled ${lesson.service_name} on ${when}. That session is back in your package.`);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const byCoach = useMemo(
    () =>
      (data?.lessons ?? []).filter(
        (l) =>
          (!coachFilter || coachFilter === ALL_COACHES || l.provider_id === coachFilter) &&
          (!locationFilter || l.location_id === locationFilter),
      ),
    [data, coachFilter, locationFilter],
  );
  const lessons = useMemo(
    () => (customerFilter ? byCoach.filter((l) => involves(l, customerFilter)) : byCoach),
    [byCoach, customerFilter],
  );

  // Everyone who bought or rides in this month's lessons for the chosen coach and location.
  const customers = useMemo(() => {
    const found = new Map<string, { name: string; email: string }>();
    for (const lesson of byCoach) {
      for (const person of [...(lesson.buyer ? [lesson.buyer] : []), ...lesson.riders]) {
        const key = customerKey(person);
        if (!found.has(key)) found.set(key, { name: person.name.trim(), email: person.email.trim() });
      }
    }
    // Keep a chosen customer listed in months they have no lessons.
    if (customerFilter && !found.has(customerFilter)) {
      const [name, email] = customerFilter.split('|');
      found.set(customerFilter, { name, email });
    }
    return [...found]
      .map(([key, person]) => ({ key, ...person }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
  }, [byCoach, customerFilter]);

  const lessonsByDay = useMemo(() => {
    const days = new Map<string, CalendarLesson[]>();
    for (const lesson of lessons) days.set(lesson.date, [...(days.get(lesson.date) ?? []), lesson]);
    return days;
  }, [lessons]);

  const coaches = data?.coaches ?? [];
  const locations = data?.locations ?? [];
  const showOrganization = role === 'admin' && new Set(coaches.map((c) => c.organization_name)).size > 1;
  const oneCoach = !!coachFilter && coachFilter !== ALL_COACHES;
  const listed = selectedDay ? lessonsByDay.get(selectedDay) ?? [] : lessons;
  const monthLabel = calendarDate(`${month}-01`, { month: 'long', year: 'numeric' });

  return (
    <div className="max-w-6xl">
      <h1 className="text-xl font-semibold mb-1">{isStaff ? 'Calendar' : 'My lessons'}</h1>
      <p className="text-sm text-gray-400 mb-4">
        {role === 'admin'
          ? 'Scheduled lessons for every organization.'
          : role === 'provider'
            ? "Scheduled lessons for your organization's coaches."
            : 'Lessons you booked or ride in, and lessons for your minor children.'}{' '}
        Times are shown in each coach's timezone.
      </p>

      <div className="flex flex-wrap items-end gap-3 mb-6">
        {isStaff && (
          <>
            <label className="text-sm grid gap-1 min-w-0">
              <span className="text-gray-400">Coach</span>
              <select
                className="border rounded px-3 py-2 max-w-full"
                value={coachFilter || ALL_COACHES}
                onChange={(e) => update({ coach: e.target.value === ALL_COACHES && role === 'admin' ? null : e.target.value })}
              >
                <option value={ALL_COACHES}>All coaches</option>
                {coaches.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.id === data?.own_provider_id ? ' (you)' : ''}
                    {showOrganization && c.organization_name ? ` · ${c.organization_name}` : ''}
                    {c.active ? '' : ' · inactive'}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm grid gap-1 min-w-0">
              <span className="text-gray-400">Location</span>
              <select
                className="border rounded px-3 py-2 max-w-full"
                value={locationFilter}
                onChange={(e) => update({ location: e.target.value || null })}
              >
                <option value="">All locations</option>
                {locations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm grid gap-1 min-w-0">
              <span className="text-gray-400">Customer</span>
              <select
                className="border rounded px-3 py-2 max-w-full"
                value={customerFilter}
                onChange={(e) => update({ customer: e.target.value || null })}
              >
                <option value="">All customers</option>
                {customers.map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.name} ({c.email})
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <Button variant="outline" onClick={load} isDisabled={loading}>
          {loading ? 'Loading…' : 'Refresh'}
        </Button>
      </div>

      {error && (
        <p className="text-sm text-red-400 mb-6" role="alert">
          Couldn't load the calendar: {error}
        </p>
      )}
      {notice && (
        <p className="text-sm border border-white/15 rounded px-4 py-3 mb-6" role="status">
          {notice}
        </p>
      )}
      {(data?.needs_name || data?.needs_email) && (
        <p className="text-sm border border-[#fab219] rounded px-4 py-3 mb-6" role="status">
          {data.needs_email
            ? 'Confirm your email address to see your lessons.'
            : 'Add your name to see your lessons. It needs to match the name used when booking or signing forms.'}{' '}
          {data.needs_name && !data.needs_email && (
            <Link to="/account" className="text-brand-gold hover:underline">
              Go to My Account
            </Link>
          )}
        </p>
      )}

      {(data?.packages?.length ?? 0) > 0 && (
        <section aria-labelledby="packages-heading" className="mb-8">
          <h2 id="packages-heading" className="font-medium mb-3">
            My packages
          </h2>
          <ul className="grid gap-3">
            {data!.packages!.map((pkg) => (
              <li key={pkg.purchase_id} className="border border-white/15 rounded p-4">
                <p className="font-medium">
                  {pkg.name}
                  {pkg.expired && <span className="ml-2 rounded px-2 py-0.5 text-xs bg-white/10">Expired</span>}
                </p>
                {pkg.expires_at && (
                  <p className="text-sm text-gray-400">
                    {pkg.expired ? 'Expired' : 'Use by'} {calendarDate(pkg.expires_at.slice(0, 10), { month: 'long', day: 'numeric', year: 'numeric' })}
                  </p>
                )}
                <ul className="mt-2 grid gap-2">
                  {pkg.credits.map((credit) => (
                    <li key={credit.item_id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <span>
                        {credit.service_name}
                        <span className="text-gray-400">
                          {' · '}
                          {credit.remaining} of {credit.quantity} left to schedule
                        </span>
                      </span>
                      {credit.remaining > 0 && !pkg.expired && (
                        <Link
                          to={`/booking?credit=${credit.item_id}`}
                          className="rounded px-3 py-1 bg-brand-gold text-brand-black font-display font-extrabold text-sm hover:opacity-90"
                        >
                          Schedule a session
                        </Link>
                      )}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-labelledby="month-heading" className="mb-8">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <h2 id="month-heading" className="font-display font-extrabold text-lg">
            {monthLabel}
            <span className="ml-2 font-sans font-normal text-sm text-gray-400">
              {lessons.length} {plural(lessons.length, 'lesson')}
            </span>
          </h2>
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label="Previous month"
              onClick={() => update({ month: shiftMonth(month, -1), day: null })}
              className="px-3 py-1 border border-white/30 rounded hover:border-brand-gold"
            >
              ‹
            </button>
            <button
              type="button"
              onClick={() => update({ month: null, day: null })}
              className="px-3 py-1 border border-white/30 rounded text-sm hover:border-brand-gold"
            >
              Today
            </button>
            <button
              type="button"
              aria-label="Next month"
              onClick={() => update({ month: shiftMonth(month, 1), day: null })}
              className="px-3 py-1 border border-white/30 rounded hover:border-brand-gold"
            >
              ›
            </button>
          </div>
        </div>

        <MonthGrid
          month={month}
          today={today}
          selectedDay={selectedDay}
          lessonsByDay={lessonsByDay}
          showCoach={isStaff && !oneCoach}
          onSelectDay={(day) => update({ day: day === selectedDay ? null : day })}
        />
      </section>

      <section aria-labelledby="list-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-3 mb-3">
          <h2 id="list-heading" className="font-medium">
            {selectedDay ? calendarDate(selectedDay, { weekday: 'long', month: 'long', day: 'numeric' }) : `All of ${monthLabel}`}
          </h2>
          {selectedDay && (
            <button type="button" className="text-sm text-gray-300 hover:text-brand-gold" onClick={() => update({ day: null })}>
              Show the whole month
            </button>
          )}
        </div>
        {!data && loading ? (
          <p className="text-sm text-gray-400">Loading…</p>
        ) : listed.length === 0 ? (
          <p className="text-sm text-gray-400 border border-white/15 rounded px-4 py-3">
            {selectedDay ? 'No lessons this day.' : 'No lessons this month.'}
          </p>
        ) : (
          <ol className="border border-white/15 rounded divide-y divide-white/10">
            {listed.map((lesson) => (
              <LessonRow
                key={lesson.booking_id}
                lesson={lesson}
                role={role}
                showDate={!selectedDay}
                showOrganization={showOrganization}
                email={user?.email ?? ''}
                onCancel={cancelSession}
              />
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

function MonthGrid({
  month,
  today,
  selectedDay,
  lessonsByDay,
  showCoach,
  onSelectDay,
}: {
  month: string;
  today: string;
  selectedDay: string;
  lessonsByDay: Map<string, CalendarLesson[]>;
  showCoach: boolean;
  onSelectDay: (day: string) => void;
}) {
  const [year, monthNum] = month.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const startWeekday = new Date(Date.UTC(year, monthNum - 1, 1)).getUTCDay();
  const cells: (string | null)[] = [
    ...Array<null>(startWeekday).fill(null),
    ...Array.from({ length: daysInMonth }, (_, i) => `${month}-${pad(i + 1)}`),
  ];

  return (
    <div>
      <div className="grid grid-cols-7 gap-1 text-center text-xs text-gray-400 mb-1" aria-hidden="true">
        {WEEKDAY_LABELS.map((d) => (
          <div key={d}>{d}</div>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-1">
        {cells.map((day, i) => {
          if (!day) return <div key={`blank-${i}`} />;
          const dayLessons = lessonsByDay.get(day) ?? [];
          const selected = day === selectedDay;
          const label = `${calendarDate(day, { weekday: 'long', month: 'long', day: 'numeric' })}: ${
            dayLessons.length === 0 ? 'no lessons' : `${dayLessons.length} ${plural(dayLessons.length, 'lesson')}`
          }`;
          return (
            <button
              key={day}
              type="button"
              aria-label={label}
              aria-pressed={selected}
              onClick={() => onSelectDay(day)}
              className={`min-h-14 sm:min-h-24 min-w-0 rounded border p-1 text-left align-top transition-colors flex flex-col gap-1 ${
                selected
                  ? 'border-brand-gold bg-brand-gold/10'
                  : dayLessons.length > 0
                    ? 'border-white/25 hover:border-brand-gold'
                    : 'border-white/10 hover:border-white/30'
              }`}
            >
              <span
                className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs tabular-nums ${
                  day === today ? 'bg-brand-gold text-brand-black font-bold' : dayLessons.length > 0 ? 'text-white' : 'text-gray-500'
                }`}
              >
                {Number(day.slice(-2))}
              </span>
              {dayLessons.length > 0 && (
                <>
                  {/* Phones: a count. Wider screens: the first few lessons. */}
                  <span className="sm:hidden self-start rounded bg-brand-gold px-1.5 text-xs font-bold text-brand-black">
                    {dayLessons.length}
                  </span>
                  <span className="hidden sm:grid gap-0.5 min-w-0 w-full">
                    {dayLessons.slice(0, CHIPS_PER_DAY).map((lesson) => {
                      const riders = lesson.riders.slice(0, CHIP_RIDERS);
                      const moreRiders = lesson.riders.length - riders.length;
                      return (
                        <span
                          key={lesson.booking_id}
                          className="block min-w-0 rounded bg-white/10 px-1 py-0.5 text-xs leading-tight"
                          title={[
                            `${formatTime(lesson.starts_at, lesson.timezone)} ${lesson.service_name}`,
                            lesson.provider_name,
                            lesson.location_name,
                            lesson.riders.map((r) => r.name).join(', '),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        >
                          <span className="block truncate">
                            <span className="tabular-nums text-brand-gold">
                              {formatTime(lesson.starts_at, lesson.timezone).replace(':00', '').replace(' ', '').toLowerCase()}
                            </span>{' '}
                            {showCoach && lesson.provider_name ? lesson.provider_name : lesson.service_name}
                          </span>
                          {lesson.location_name && <span className="block truncate text-gray-300">{lesson.location_name}</span>}
                          {riders.map((rider, i) => (
                            <span key={i} className="block truncate text-gray-400">
                              {rider.name}
                            </span>
                          ))}
                          {moreRiders > 0 && <span className="block text-gray-400">+{moreRiders} more</span>}
                        </span>
                      );
                    })}
                    {dayLessons.length > CHIPS_PER_DAY && (
                      <span className="text-xs text-gray-400 px-1">+{dayLessons.length - CHIPS_PER_DAY} more</span>
                    )}
                  </span>
                </>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function LessonRow({
  lesson,
  role,
  showDate,
  showOrganization,
  email,
  onCancel,
}: {
  lesson: CalendarLesson;
  role: string | null;
  showDate: boolean;
  showOrganization: boolean;
  email: string;
  onCancel?: (lesson: CalendarLesson) => void;
}) {
  const isStaff = role === 'admin' || role === 'provider';
  const time = `${formatTime(lesson.starts_at, lesson.timezone)} – ${formatTime(lesson.ends_at, lesson.timezone, {
    timeZoneName: 'short',
  })}`;
  const paid = lesson.order_status === 'paid';
  const riderNames = lesson.riders.map((r) => r.name).join(', ');

  return (
    <li
      className="grid gap-2 px-4 py-3 text-sm md:grid-cols-[11rem_minmax(0,1fr)_auto] md:items-center"
      aria-label={`${calendarDate(lesson.date, { month: 'short', day: 'numeric' })} ${time} ${lesson.service_name}`}
    >
      <div className="tabular-nums">
        {showDate && (
          <div className="font-medium">{calendarDate(lesson.date, { weekday: 'short', month: 'short', day: 'numeric' })}</div>
        )}
        <div className={showDate ? 'text-gray-400' : 'font-medium'}>{time}</div>
      </div>
      <div className="min-w-0">
        <div>{lesson.service_name}</div>
        <div className="text-gray-400">
          {[lesson.location_name, lesson.provider_name, showOrganization ? lesson.organization_name : null]
            .filter(Boolean)
            .join(' · ')}
        </div>
        <div className="text-gray-400 break-words">
          {isStaff && lesson.buyer && <>Booked by {lesson.buyer.name} · </>}
          {lesson.riders.length === 0
            ? 'No riders yet'
            : `${lesson.riders.length === 1 ? 'Rider' : 'Riders'}: ${riderNames}`}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 md:justify-end">
        {isStaff && lesson.order_number && lesson.forms && (
          <FormsBadge orderNumber={lesson.order_number} forms={lesson.forms} />
        )}
        {(isStaff || lesson.is_buyer) && lesson.order_status && (
          <span className={`rounded px-2 py-0.5 text-xs font-medium ${paid ? 'bg-green-700/80 text-white' : 'bg-white/10'}`}>
            {paid ? 'Paid' : lesson.payment_provider === 'check' ? 'Unpaid · check' : 'Unpaid'}
          </span>
        )}
        {isStaff && lesson.order_number && (
          <Link to={`/orders?q=${lesson.order_number}`} className="text-brand-gold hover:underline">
            Order #{lesson.order_number}
          </Link>
        )}
        {!isStaff && lesson.is_buyer && lesson.order_number && new Date(lesson.starts_at) > new Date() && (
          <Link
            to={`/manage-riders?order=${lesson.order_number}&email=${encodeURIComponent(email)}`}
            className="text-brand-gold hover:underline"
          >
            Manage riders · Order #{lesson.order_number}
          </Link>
        )}
        {!isStaff && lesson.can_cancel && onCancel && (
          <button type="button" className="text-sm text-red-400 hover:underline" onClick={() => onCancel(lesson)}>
            Cancel
          </button>
        )}
      </div>
    </li>
  );
}
