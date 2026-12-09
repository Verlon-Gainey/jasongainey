import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { callAdmin, inputClass } from '../lib/adminApi';
import SamePersonChoice, { type Identity } from '../components/SamePersonChoice';

interface FormStatus {
  slug: string;
  label: string;
  /** 'choice': an approve/decline form, whose decline still completes it. */
  response: 'acknowledge' | 'choice';
  completed: boolean;
  signed_at: string | null;
  media_consent_approved: boolean | null;
}

const isDeclined = (f: FormStatus | undefined) => !!f && f.response === 'choice' && f.completed && f.media_consent_approved === false;

interface RiderStatus {
  name: string;
  email: string;
  forms: FormStatus[];
  complete: boolean;
}

interface LessonStatus {
  booking_id: string;
  service_name: string;
  starts_at: string;
  status: string;
  timezone: string;
  provider_name: string | null;
  organization_id: string | null;
  location_name: string | null;
  year: number;
  riders: RiderStatus[];
  riders_complete: number;
}

interface Candidate {
  /** same_name — this rider at another address. same_email — somebody else at theirs. */
  kind: 'same_name' | 'same_email';
  rider_name: string;
  rider_email: string;
  slug: string;
  signed_at: string;
  already_linked: boolean;
}

interface FormsStatusData {
  order: { id: string; order_number: number; status: string; customer_name: string | null };
  forms: { slug: FormStatus['slug']; label: string }[];
  lessons: LessonStatus[];
  /** "bookingId|name|email" → signatures that might be this rider's. */
  candidates: Record<string, Candidate[]>;
}

/**
 * Signatures that are probably this rider's, and the decision that makes one
 * count.
 *
 * The two kinds are not the same risk and are not presented as though they
 * were. The same NAME at another address is nearly always the rider, and is
 * offered as a button. The same ADDRESS under another name is usually a
 * household member — very often the parent who signed for a child — and
 * linking it would do exactly what matching on email alone used to do. That
 * one is shown for information, with no button.
 */
function NearMisses({
  candidates,
  rider,
  formNames,
  onLinked,
}: {
  /** slug → the form's name, for saying which form a signature is on. */
  formNames: Record<string, string>;
  candidates: Candidate[];
  rider: RiderStatus;
  onLinked: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (candidates.length === 0) return null;

  const sameName = candidates.filter((c) => c.kind === 'same_name' && !c.already_linked);
  const sameEmail = candidates.filter((c) => c.kind === 'same_email');

  async function merge(keep: Identity, mergeInto: Identity, reason: string) {
    setBusy(true);
    setError(undefined);
    try {
      await callAdmin('get-forms-status', {
        action: 'merge',
        keep_name: keep.name,
        keep_email: keep.email,
        merge_name: mergeInto.name,
        merge_email: mergeInto.email,
        reason,
      });
      onLinked();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 text-xs">
      {sameName.map((c) => (
        <div key={`${c.rider_email}-${c.slug}`} className="text-amber-200">
          Signed the {formNames[c.slug] ?? c.slug} as <span className="break-all">{c.rider_email}</span>{' '}
          on {formatDate(c.signed_at)}
          <span className="ml-2">
            <SamePersonChoice
              signed={{ name: c.rider_name, email: c.rider_email }}
              listed={{ name: rider.name, email: rider.email }}
              reason="Signed with a different email address; confirmed on the Forms Status page"
              onMerge={merge}
              busy={busy}
            />
          </span>
        </div>
      ))}
      {sameName.length > 0 && (
        <div className="text-gray-400 mt-1">
          The address on the signature is usually the right one — they typed it themselves. Whichever is kept
          becomes the record's name and address; the other still finds them.
        </div>
      )}
      {sameEmail.length > 0 && (
        <div className="text-gray-400 mt-1">
          Somebody else signed at this address ({[...new Set(sameEmail.map((c) => c.rider_name))].join(', ')}). That is
          usually a household member, so it is not offered as a match — if this rider genuinely signed, correct their
          name or email on Manage Riders instead.
        </div>
      )}
      {error && <div className="text-red-400 mt-1">{error}</div>}
    </div>
  );
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatLessonTime(iso: string, timeZone: string) {
  return new Date(iso).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  });
}

// Forms Status: one place for a coach to confirm every rider on an order has
// completed their required forms for the lesson's year. Linked from each
// lesson's Google Calendar event (?order=6003); coaches see their own
// organization's orders, admins any.
export default function FormsStatus() {
  const [params, setParams] = useSearchParams();
  const orderParam = params.get('order') ?? '';
  const [orderInput, setOrderInput] = useState(orderParam);
  const [data, setData] = useState<FormsStatusData>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (orderNumber: string) => {
    setLoading(true);
    setError(undefined);
    try {
      setData(await callAdmin<FormsStatusData>('get-forms-status', { order_number: orderNumber }));
    } catch (e) {
      setData(undefined);
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setOrderInput(orderParam);
    if (orderParam) load(orderParam);
    else setData(undefined);
  }, [orderParam, load]);

  function lookUp(e: FormEvent) {
    e.preventDefault();
    const value = orderInput.trim().replace(/^#/, '');
    if (value === orderParam) load(value);
    else setParams(value ? { order: value } : {});
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-xl font-semibold">Forms Status</h1>
      </div>
      <p className="text-sm text-gray-400 mb-6">
        Whether every rider on an order has completed the Liability Waiver and Social Media Consent for the year of
        their lesson.
      </p>

      <form onSubmit={lookUp} className="flex flex-wrap gap-3 mb-6">
        <input
          className={`${inputClass} max-w-[14rem]`}
          inputMode="numeric"
          placeholder="Order number"
          aria-label="Order number"
          value={orderInput}
          onChange={(e) => setOrderInput(e.target.value)}
        />
        <Button type="submit" isDisabled={loading || !orderInput.trim()}>
          {loading ? 'Loading…' : data && orderInput.trim().replace(/^#/, '') === orderParam ? 'Refresh' : 'Look up'}
        </Button>
      </form>

      {error && <p className="text-sm text-red-400 mb-4" role="alert">{error}</p>}

      {data && (
        <>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-4">
            <h2 className="font-display font-extrabold text-lg">Order #{data.order.order_number}</h2>
            {data.order.customer_name && <span className="text-sm text-gray-400">{data.order.customer_name}</span>}
            {data.order.status === 'cancelled' && (
              <span className="rounded px-2 py-0.5 text-xs bg-red-700/80 text-white">Cancelled</span>
            )}
            <Link to="/orders" className="text-sm text-brand-gold hover:underline">
              Orders
            </Link>
          </div>

          <div className="grid gap-6">
            {data.lessons.map((lesson) => {
              const total = lesson.riders.length;
              const allComplete = total > 0 && lesson.riders_complete === total;
              // Answered an approve/decline form (such as the Social Media
              // Consent) with decline: completed, but not approved.
              const declinedRiders = lesson.riders
                .map((r) => ({ name: r.name, forms: r.forms.filter(isDeclined).map((f) => f.label) }))
                .filter((r) => r.forms.length > 0);
              return (
                <section key={lesson.booking_id} className="border rounded p-4" aria-label={`${lesson.service_name} forms`}>
                  <h3 className="font-medium">{lesson.service_name}</h3>
                  <p className="text-sm text-gray-300">
                    {formatLessonTime(lesson.starts_at, lesson.timezone)}
                    {lesson.location_name && ` · ${lesson.location_name}`}
                    {lesson.provider_name && ` · ${lesson.provider_name}`}
                    {lesson.status === 'cancelled' && ' · cancelled'}
                  </p>

                  <p
                    className={`text-sm mt-3 mb-4 rounded px-3 py-2 border ${
                      allComplete ? 'border-green-700/60 bg-green-900/30' : 'border-amber-600/60 bg-amber-900/30'
                    }`}
                    role="status"
                  >
                    {total === 0
                      ? 'No riders on this lesson yet.'
                      : allComplete
                        ? `All ${total} ${total === 1 ? 'rider has' : 'riders have'} completed their required forms for ${lesson.year}.`
                        : `${total - lesson.riders_complete} of ${total} ${total === 1 ? 'rider still needs' : 'riders still need'} forms for ${lesson.year}.`}
                  </p>

                  {declinedRiders.length > 0 && (
                    <p className="text-sm -mt-2 mb-4 rounded px-3 py-2 border border-amber-400/70 bg-amber-900/30">
                      <span className="text-amber-300 font-bold">*</span> Declined:{' '}
                      {declinedRiders.map((r) => `${r.name} (${r.forms.join(', ')})`).join('; ')}
                    </p>
                  )}

                  <ol className="divide-y divide-white/10 border rounded">
                    {lesson.riders.map((rider, i) => (
                      <li key={`${rider.email}-${i}`} className="grid gap-2 px-4 py-3 text-sm sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]" aria-label={`Rider ${i + 1}`}>
                        <div className="min-w-0">
                          <div className="font-medium">
                            Rider {i + 1}: {rider.name}
                          </div>
                          <div className="text-gray-400 truncate">{rider.email}</div>
                          {!rider.complete && (
                            <a
                              href={
                                `/required-forms?name=${encodeURIComponent(rider.name)}&email=${encodeURIComponent(rider.email)}` +
                                (lesson.organization_id ? `&org=${lesson.organization_id}` : '') +
                                `&order=${data.order.id}`
                              }
                              target="_blank"
                              rel="noreferrer"
                              className="text-xs text-brand-gold hover:underline"
                            >
                              Rider's forms page
                            </a>
                          )}
                          {!rider.complete && (
                            <NearMisses
                              candidates={data.candidates?.[`${lesson.booking_id}|${rider.name}|${rider.email}`] ?? []}
                              rider={rider}
                              formNames={Object.fromEntries(data.forms.map((f) => [f.slug, f.label]))}
                              onLinked={() => load(String(data.order.order_number))}
                            />
                          )}
                        </div>
                        <ul className="grid gap-1">
                          {rider.forms.map((status) => {
                            const declined = isDeclined(status);
                            return (
                              <li key={status.slug} className="flex flex-wrap items-center gap-2">
                                <span
                                  className={`rounded px-2 py-0.5 text-xs font-medium ${
                                    declined
                                      ? 'bg-amber-400 text-brand-black'
                                      : status?.completed
                                        ? 'bg-green-700/80 text-white'
                                        : 'bg-red-700/80 text-white'
                                  }`}
                                >
                                  {declined ? 'Signed · declined' : status?.completed ? 'Signed' : 'Missing'}
                                </span>
                                <span>{status.label}</span>
                                {status.completed && status.signed_at && (
                                  <span className="text-xs text-gray-400">{formatDate(status.signed_at)}</span>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </li>
                    ))}
                  </ol>
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
