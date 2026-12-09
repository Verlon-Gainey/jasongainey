import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { callAdmin } from '../lib/adminApi';

// Customers: everyone the business knows, from four places that never lined
// up before — people who bought, people who only ever rode, people imported
// from the previous website, and people who signed a form and nothing else.
//
// They are matched on normalized email AND normalized name, which is the
// identity rule the whole system uses: a household shares one address, so
// email alone would merge a parent with their child.

interface Person {
  norm_email: string;
  norm_name: string;
  display_name: string;
  email: string;
  person_id: string | null;
  has_account: boolean;
  is_legacy: boolean;
  app_orders: number;
  legacy_orders: number;
  lessons: number;
  forms: number;
  /** Forms signed as the parent on a minor's form. */
  forms_for_minors: number;
  /** Other people with this same name at a different address. */
  same_name_others: number;
  /** The organizations this person has dealt with. */
  organizations: string[];
  /** Other identities merged into this record, as each was written. */
  also_known_as: Identity[];
  last_seen: string | null;
}

/** Which record to open after a merge or an undo changed the list. */
interface Reopen {
  person_id?: string | null;
  name: string;
  email: string;
}

interface Identity {
  name: string;
  email: string;
  norm_name: string;
  norm_email: string;
}

const sameRecord = (a: Person, b: Person) => a.norm_email === b.norm_email && a.norm_name === b.norm_name;

/** A name or email this person is known by — their own or a merged one — contains the term. */
const matches = (p: Person, term: string) =>
  p.norm_name.includes(term) ||
  p.norm_email.includes(term) ||
  p.also_known_as.some((i) => i.norm_name.includes(term) || i.norm_email.includes(term));

interface SameName {
  display_name: string;
  email: string;
  rides: number;
  forms: number;
}

interface OrderRow {
  source: 'current' | 'legacy';
  id: string;
  order_number: number;
  created_at: string;
  status: string;
  total_cents: number;
  role: 'buyer' | 'rider';
  /** Set when this was recorded under a merged identity. */
  as: RecordedAs | null;
}

interface BookingRow {
  id: string;
  starts_at: string;
  status: string;
  service_name: string;
  provider_name: string;
  timezone: string | null;
  location_name: string | null;
  order_number: number;
  is_primary: boolean;
  as: RecordedAs | null;
}

interface FormRow {
  id: string;
  slug: string;
  name: string;
  signed_at: string;
  calendar_year: number;
  /** 'choice': an approve/decline form, whose answer is media_consent_approved. */
  response: 'acknowledge' | 'choice' | 'none';
  media_consent_approved: boolean | null;
  is_minor: boolean;
  parent_name: string | null;
  legacy_source: string | null;
  has_document: boolean;
  as: RecordedAs | null;
}

interface LegacyRide {
  order_number: number;
  ordered_at: string;
  status: string;
  role: 'buyer' | 'rider';
  purchased: string | null;
  /** Lessons the order covered, when it was a package sold as one product. */
  covered_lessons: number | null;
  as: RecordedAs | null;
}

/** The name and email something was recorded under, when it was a merged identity. */
interface RecordedAs {
  name: string;
  email: string;
}

/** " · signed as Bob Smith <bob@…>" — only for something recorded under a merged identity. */
function As({ as, verb }: { as: RecordedAs | null; verb: string }) {
  if (!as) return null;
  return (
    <span className="text-sky-200">
      {' '}
      · {verb} as {as.name} <span className="break-all">&lt;{as.email}&gt;</span>
    </span>
  );
}

interface Related {
  person_id: string;
  display_name: string;
  email: string;
}

interface History {
  display_name: string;
  email: string;
  person_id: string | null;
  has_account: boolean | null;
  claimed_at: string | null;
  /** Every order, imported ones included (source 'legacy'). */
  orders: OrderRow[];
  bookings: BookingRow[];
  legacy_rides: LegacyRide[];
  forms: FormRow[];
  /**
   * Form status per organization. The required forms name the organization
   * being released and are written in its words, so somebody who rides with
   * two organizations genuinely has two answers — a waiver signed for one
   * says nothing about the other.
   */
  current_forms: {
    organization_id: string;
    organization: string;
    /** Each form the organization requires, and whether theirs is valid now. */
    forms: { slug: string; name: string; validity: 'calendar_year' | 'once'; valid: boolean }[];
  }[];
  organizations: { id: string; name: string }[];
  children: Related[];
  guardians: Related[];
  /** Identities merged into this record, and the reason given for each. */
  merged: { norm_email: string; norm_name: string; reason: string }[];
  /** Merges into this record still in effect, newest first. */
  merges: MergeRecord[];
}

interface MergeRecord {
  id: string;
  created_at: string;
  merged_norm_email: string;
  merged_norm_name: string;
  reason: string;
  /** Only the newest merge into a record can be undone; the rest wait their turn. */
  undoable: boolean;
  identities: { norm_email: string; norm_name: string }[];
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

// Legacy product names carry markup: "FOCF Special Event <br> 1.5 Hour Race
// Craft Lesson <br>August 8th". Stored as the old site wrote it — that is the
// record — and tidied only for display.
const plain = (value: string) => value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

// Without a lesson's own timezone, in the viewer's: these are records of when
// something happened, not the day a lesson falls on.
const day = (iso: string, timeZone?: string | null) =>
  new Date(iso).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: timeZone ?? undefined,
  });

const dayTime = (iso: string, timeZone?: string | null) =>
  new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: timeZone ?? undefined,
  });

export default function AdminCustomers() {
  const [people, setPeople] = useState<Person[]>();

  // Whether to name each person's organization in the list. A site admin sees
  // every organization's people and needs to tell them apart; an org admin
  // sees only their own, where the label would be on every row and say
  // nothing.
  const showOrganizations = new Set((people ?? []).flatMap((p) => p.organizations)).size > 1;
  const [error, setError] = useState<string>();
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Person>();

  const load = useCallback(async () => {
    try {
      const data = await callAdmin<{ people: Person[] }>('manage-customers', { action: 'list' });
      // Alphabetical by the whole name as shown, ignoring case; people who
      // share a name are told apart by email.
      const sorted = [...data.people].sort(
        (a, b) =>
          a.display_name.localeCompare(b.display_name, 'en', { sensitivity: 'base' }) ||
          a.email.localeCompare(b.email, 'en', { sensitivity: 'base' }),
      );
      setPeople(sorted);
      return sorted;
    } catch (e) {
      setError((e as Error).message);
      return [];
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return people ?? [];
    return (people ?? []).filter((p) => matches(p, term));
  }, [people, search]);

  if (error) return <p className="text-red-400">Couldn't load customers: {error}</p>;
  if (!people) return <p className="text-gray-400">Loading…</p>;

  return (
    <div>
      <h1 className="font-display font-extrabold text-2xl mb-1">Customers</h1>
      <p className="text-sm text-gray-400 mb-4">
        Everyone who has bought, ridden, or signed a form — including people imported from the previous website.
        Matched on name and email together, so a household stays several people.
      </p>

      {/* Above the list, not below it: with a few hundred people, a panel
          rendered after the rows opens far below the fold and a click looks
          like it did nothing. */}
      {selected && (
        <PersonPanel
          person={selected}
          people={people}
          onClose={() => setSelected(undefined)}
          // A merge removes a record and moves history, so the directory is
          // read again rather than patched — then the kept record is opened,
          // so what the merge did is the next thing on screen.
          onMerged={async (kept) => {
            setSelected(undefined);
            const fresh = await load();
            setSelected(
              fresh.find((p) => kept.person_id != null && p.person_id === kept.person_id) ??
                fresh.find(
                  (p) => p.email.toLowerCase() === kept.email.toLowerCase() && p.display_name === kept.name,
                ),
            );
          }}
        />
      )}

      <input
        className="border border-white/30 rounded px-3 py-2 w-full max-w-md mb-4"
        placeholder="Search by name or email"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />

      <p className="text-xs text-gray-500 mb-2">
        {visible.length} of {people.length}
      </p>

      <div className="grid gap-2">
        {visible.slice(0, 200).map((p) => (
          <button
            key={`${p.norm_email}|${p.norm_name}`}
            type="button"
            onClick={() => setSelected(p)}
            aria-pressed={selected !== undefined && sameRecord(selected, p)}
            className={`border rounded p-3 text-left hover:border-brand-gold/50 ${
              selected !== undefined && sameRecord(selected, p)
                ? 'border-brand-gold/70 bg-white/5'
                : 'border-white/15'
            }`}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium">{p.display_name}</span>
              <span className="text-xs text-gray-400 break-all">{p.email}</span>
            </div>
            <div className="text-xs text-gray-400 mt-1 flex flex-wrap gap-x-3">
              <Activity p={p} />
              {/* Only worth the space once the list spans more than one, which
                  it does not for an org admin — they are all their own. */}
              {showOrganizations &&
                p.organizations.map((name) => (
                  <span key={name} className="text-gray-300">
                    {name}
                  </span>
                ))}
              {p.has_account && <span className="text-green-300">has an account</span>}
              {p.same_name_others > 0 && (
                <span className="text-amber-200">
                  shares this name with {p.same_name_others} other{p.same_name_others === 1 ? '' : 's'}
                </span>
              )}
            </div>
            {p.also_known_as.length > 0 && (
              <div className="text-xs text-gray-500 mt-1 break-all">
                also recorded as {p.also_known_as.map((i) => `${i.name} <${i.email}>`).join(', ')}
              </div>
            )}
          </button>
        ))}
        {visible.length > 200 && (
          <p className="text-xs text-gray-500">Showing the first 200. Narrow the search to see others.</p>
        )}
        {visible.length === 0 && <p className="text-gray-400">Nobody matches that.</p>}
      </div>

    </div>
  );
}

/** What a person has done, as the list and the merge comparison both show it. */
function Activity({ p }: { p: Person }) {
  const none =
    p.app_orders === 0 && p.lessons === 0 && p.legacy_orders === 0 && p.forms === 0 && p.forms_for_minors === 0;
  return (
    <>
      {p.app_orders > 0 && <span>{p.app_orders} order{p.app_orders === 1 ? '' : 's'}</span>}
      {p.lessons > 0 && <span>{p.lessons} lesson{p.lessons === 1 ? '' : 's'} ridden</span>}
      {p.legacy_orders > 0 && (
        <span className="text-amber-200">
          {p.legacy_orders} legacy order{p.legacy_orders === 1 ? '' : 's'}
        </span>
      )}
      {p.forms > 0 && <span>{p.forms} form{p.forms === 1 ? '' : 's'}</span>}
      {p.forms_for_minors > 0 && (
        <span>
          signed {p.forms_for_minors} form{p.forms_for_minors === 1 ? '' : 's'} for a child
        </span>
      )}
      {none && <span>no activity recorded</span>}
    </>
  );
}

/**
 * Two records, one person — and which of them is the correct one.
 *
 * Any two records, not only two that share a name: a nickname, a typo, a
 * maiden name or a parent's email typed on a child's booking are all things
 * only somebody who knows the customer can see. So this never suggests; it
 * lays the two side by side and asks.
 *
 * Whichever is kept becomes the record's own name and address. The other
 * still finds them, so a waiver signed under it still counts, and its orders,
 * forms and family links show under the kept record from then on.
 *
 * A reason is required, because six months later "why are these one person?"
 * is a real question and the answer should not be "somebody clicked".
 */
function MergeWithAnother({
  person,
  people,
  other,
  setOther,
  onMerged,
}: {
  person: Person;
  people: Person[];
  other: Person | undefined;
  setOther: (p: Person | undefined) => void;
  onMerged: (kept: Reopen) => void;
}) {
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState('');
  const [keep, setKeep] = useState<'this' | 'other'>();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // A candidate chosen from the same-name list opens this straight away.
  useEffect(() => {
    if (other) setOpen(true);
    setKeep(undefined);
    setError(undefined);
  }, [other]);

  const found = useMemo(() => {
    const t = term.trim().toLowerCase();
    if (t.length < 2) return [];
    return people.filter((p) => !sameRecord(p, person) && matches(p, t)).slice(0, 8);
  }, [people, person, term]);

  function close() {
    setOpen(false);
    setOther(undefined);
    setTerm('');
    setReason('');
    setKeep(undefined);
    setError(undefined);
  }

  if (!open) {
    return (
      <div>
        <button type="button" className="text-sm text-brand-gold hover:underline" onClick={() => setOpen(true)}>
          Merge with another record…
        </button>
      </div>
    );
  }

  const kept = keep === 'this' ? person : keep === 'other' ? other : undefined;
  const merged = keep === 'this' ? other : keep === 'other' ? person : undefined;
  // Two logins would be two people's accounts; the database refuses that, and
  // saying so before anyone writes a reason is kinder.
  const bothHaveAccounts = person.has_account && other?.has_account;

  async function merge() {
    if (!kept || !merged) return;
    if (!reason.trim()) {
      setError('Say why they are the same person.');
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await callAdmin('manage-customers', {
        action: 'merge',
        keep_name: kept.display_name,
        keep_email: kept.email,
        merge_name: merged.display_name,
        merge_email: merged.email,
        reason: reason.trim(),
      });
      onMerged({ name: kept.display_name, email: kept.email });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="border border-white/20 rounded p-3">
      <div className="flex items-baseline justify-between gap-3 mb-2">
        <h3 className="text-gray-400 text-xs uppercase tracking-wide">Merge with another record</h3>
        <button type="button" className="text-xs text-gray-300 hover:text-brand-gold" onClick={close}>
          Cancel
        </button>
      </div>

      {!other && (
        <>
          <input
            className="border border-white/30 rounded px-3 py-2 w-full max-w-md mb-2"
            placeholder="Find the other record by name or email"
            value={term}
            autoFocus
            onChange={(e) => setTerm(e.target.value)}
          />
          {term.trim().length >= 2 && found.length === 0 && <p className="text-gray-400">Nobody matches that.</p>}
          <div className="grid gap-1">
            {found.map((p) => (
              <button
                key={`${p.norm_email}|${p.norm_name}`}
                type="button"
                className="text-left border border-white/15 rounded px-3 py-2 hover:border-brand-gold/50"
                onClick={() => setOther(p)}
              >
                <span className="font-medium">{p.display_name}</span>{' '}
                <span className="text-xs text-gray-400 break-all">{p.email}</span>
                <span className="text-xs text-gray-400 flex flex-wrap gap-x-3">
                  <Activity p={p} />
                </span>
              </button>
            ))}
          </div>
        </>
      )}

      {other && (
        <>
          <p className="text-gray-300 mb-2">Which one is correct? That name and email is what the record will show.</p>
          <div className="grid sm:grid-cols-2 gap-2 mb-3">
            {([
              ['this', person],
              ['other', other],
            ] as const).map(([side, p]) => (
              <label
                key={side}
                className={`border rounded p-3 cursor-pointer ${
                  keep === side ? 'border-brand-gold/70 bg-white/5' : 'border-white/15 hover:border-brand-gold/50'
                }`}
              >
                <span className="flex items-center gap-2 mb-1">
                  <input
                    type="radio"
                    name="keep"
                    checked={keep === side}
                    onChange={() => setKeep(side)}
                  />
                  <span className="text-xs text-gray-400">This one is correct</span>
                </span>
                <span className="block font-medium">{p.display_name}</span>
                <span className="block text-xs text-gray-400 break-all">{p.email}</span>
                <span className="text-xs text-gray-400 flex flex-wrap gap-x-3 mt-1">
                  <Activity p={p} />
                  {p.has_account && <span className="text-green-300">has an account</span>}
                </span>
                {p.also_known_as.length > 0 && (
                  <span className="block text-xs text-gray-500 mt-1 break-all">
                    also recorded as {p.also_known_as.map((i) => `${i.name} <${i.email}>`).join(', ')}
                  </span>
                )}
              </label>
            ))}
          </div>

          {bothHaveAccounts && (
            <p className="text-amber-300 mb-2">
              Both records have their own login, so they belong to two accounts. They can't be merged here.
            </p>
          )}

          {kept && merged && !bothHaveAccounts && (
            <>
              <p className="text-gray-300 mb-2">
                <span className="text-brand-cream">
                  {merged.display_name} &lt;{merged.email}&gt;
                </span>{' '}
                will be merged into{' '}
                <span className="text-brand-cream">
                  {kept.display_name} &lt;{kept.email}&gt;
                </span>
                . Its orders, forms and family links will show there, and anything signed under it still counts.
              </p>
              <textarea
                className="border border-white/30 rounded px-3 py-2 w-full mb-2"
                rows={2}
                placeholder="Why are they the same person? (required)"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
              <button
                type="button"
                className="bg-brand-gold text-black font-medium rounded px-4 py-2 disabled:opacity-50"
                disabled={busy || !reason.trim()}
                onClick={merge}
              >
                {busy ? 'Merging…' : 'Merge'}
              </button>
            </>
          )}

          <button
            type="button"
            className="text-xs text-gray-300 hover:text-brand-gold ml-3"
            onClick={() => setOther(undefined)}
          >
            Choose a different record
          </button>
          {error && <p className="text-red-400 mt-2">{error}</p>}
        </>
      )}
    </div>
  );
}

/**
 * Take a merge back. Everything it moved returns to the record it came from,
 * both records get their own names back, and the merge stays in the history
 * as undone. Newest first: the page offers it only on the latest merge.
 */
function UndoMerge({
  merge,
  person,
  identity,
  onUndone,
}: {
  merge: MergeRecord;
  person: Person;
  identity: Identity;
  onUndone: (reopen: Reopen) => void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function undo() {
    setBusy(true);
    setError(undefined);
    try {
      await callAdmin('manage-customers', {
        action: 'undo_merge',
        merge_id: merge.id,
        name: person.display_name,
        email: person.email,
        reason: reason.trim(),
      });
      // The kept record may have its earlier name back, so it is found again
      // by id rather than by the name it had a moment ago.
      onUndone({ person_id: person.person_id, name: person.display_name, email: person.email });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button type="button" className="text-brand-gold hover:underline ml-2" onClick={() => setOpen(true)}>
        undo merge
      </button>
    );
  }

  return (
    <div className="border border-white/20 rounded p-3 mt-2 mb-2">
      <p className="text-gray-300 mb-2">
        <span className="text-brand-cream">
          {identity.name} &lt;{identity.email}&gt;
        </span>{' '}
        will be a separate record again, with its own name, orders, forms and family links. Merged{' '}
        {day(merge.created_at)}: {merge.reason}
      </p>
      <textarea
        className="border border-white/30 rounded px-3 py-2 w-full mb-2"
        rows={2}
        placeholder="Why was the merge wrong? (required)"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <button
        type="button"
        className="bg-brand-gold text-black font-medium rounded px-4 py-2 disabled:opacity-50"
        disabled={busy || !reason.trim()}
        onClick={undo}
      >
        {busy ? 'Undoing…' : 'Undo merge'}
      </button>
      <button
        type="button"
        className="text-xs text-gray-300 hover:text-brand-gold ml-3"
        onClick={() => {
          setOpen(false);
          setReason('');
          setError(undefined);
        }}
      >
        Cancel
      </button>
      {error && <p className="text-red-400 mt-2">{error}</p>}
    </div>
  );
}

function PersonPanel({
  person,
  people,
  onClose,
  onMerged,
}: {
  person: Person;
  people: Person[];
  onClose: () => void;
  onMerged: (kept: Reopen) => void;
}) {
  const [history, setHistory] = useState<History>();
  const [mergeWith, setMergeWith] = useState<Person>();
  const [sameName, setSameName] = useState<SameName[]>([]);
  const [error, setError] = useState<string>();
  const panel = useRef<HTMLElement>(null);

  // Clicking a row far down the list should not leave the answer off screen.
  useEffect(() => {
    panel.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [person]);

  useEffect(() => {
    setHistory(undefined);
    callAdmin<{ person: History }>('manage-customers', {
      action: 'get',
      email: person.email,
      name: person.display_name,
    })
      .then((d) => setHistory(d.person))
      .catch((e) => setError((e as Error).message));

    setSameName([]);
    setMergeWith(undefined);
    if (person.same_name_others > 0) {
      callAdmin<{ people: SameName[] }>('manage-customers', { action: 'same_name', name: person.display_name })
        .then((d) => setSameName(d.people))
        .catch(() => setSameName([]));
    }
  }, [person]);

  const orders = [...(history?.orders ?? [])].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));

  return (
    <section
      ref={panel}
      className="mb-6 border border-white/20 rounded p-4 scroll-mt-4"
      aria-label={`History for ${person.display_name}`}
    >
      <div className="flex items-baseline justify-between gap-3 mb-3">
        <div>
          <h2 className="font-display font-extrabold text-xl">{person.display_name}</h2>
          <p className="text-sm text-gray-400 break-all">{person.email}</p>
        </div>
        <button type="button" className="text-sm text-gray-300 hover:text-brand-gold" onClick={onClose}>
          Close
        </button>
      </div>

      {error && <p className="text-red-400">{error}</p>}
      {!history && !error && <p className="text-gray-400">Loading…</p>}

      {history && (
        <div className="grid gap-5 text-sm">
          <div className="grid gap-1 text-xs">
            {history.current_forms.length === 0 && (
              <span className="text-gray-400">No forms on file.</span>
            )}
            {history.current_forms.map((org) => (
              <div key={org.organization_id} className="flex flex-wrap items-center gap-x-4 gap-y-1">
                {/* Named even when there is only one, because which
                    organization a signature covers is the whole point of it. */}
                <span className="text-gray-300">{org.organization}</span>
                {org.forms.map((form) => (
                  <Badge key={form.slug} ok={form.valid} label={form.validity === 'calendar_year' ? `${form.name} this year` : form.name} />
                ))}
              </div>
            ))}
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {history.has_account && <span className="text-green-300">Has an account</span>}
              {person.is_legacy && <span className="text-amber-200">Known from the previous website</span>}
            </div>
          </div>

          {/* A name under two addresses is either one person who changed
              email or two people who share a name, and only a human can tell
              which. Showing them side by side makes that answerable. */}
          {sameName.length > 1 && (
            <div className="border border-amber-500/40 bg-amber-600/10 rounded p-3">
              <h3 className="text-amber-200 text-xs uppercase tracking-wide mb-1">
                This name appears {sameName.length} times
              </h3>
              <p className="text-gray-300 mb-2">
                They are kept apart because identity here is email <em>and</em> name — households share one address,
                so a parent and child are two people. If two of these are the same person, compare and merge them;
                nothing is ever merged on its own.
              </p>
              {sameName.map((o) => (
                <div
                  key={o.email}
                  className={o.email === person.email ? 'text-brand-cream' : 'text-gray-300'}
                >
                  {o.display_name} <span className="break-all">{o.email}</span>
                  <span className="text-gray-400">
                    {' '}
                    · {o.rides} ride{o.rides === 1 ? '' : 's'} · {o.forms} form{o.forms === 1 ? '' : 's'}
                    {o.email === person.email && ' · shown above'}
                  </span>
                  {o.email !== person.email && (() => {
                    const candidate = people.find(
                      (p) => p.email.toLowerCase() === o.email.toLowerCase() && p.display_name === o.display_name,
                    );
                    return (
                      candidate && (
                        <button
                          type="button"
                          className="text-brand-gold hover:underline ml-2"
                          onClick={() => setMergeWith(candidate)}
                        >
                          compare and merge
                        </button>
                      )
                    );
                  })()}
                </div>
              ))}
            </div>
          )}

          {person.also_known_as.length > 0 && (
            <div>
              <h3 className="text-gray-400 text-xs uppercase tracking-wide mb-1">Also recorded as</h3>
              {person.also_known_as.map((i) => {
                const why = history.merged.find(
                  (m) => m.norm_email === i.norm_email && m.norm_name === i.norm_name,
                )?.reason;
                const merge = history.merges.find((m) =>
                  m.identities.some((k) => k.norm_email === i.norm_email && k.norm_name === i.norm_name),
                );
                const mergedHere =
                  merge?.merged_norm_email === i.norm_email && merge?.merged_norm_name === i.norm_name;
                return (
                  <div key={`${i.norm_email}|${i.norm_name}`} className="text-gray-300">
                    {i.name} <span className="break-all">&lt;{i.email}&gt;</span>
                    {why && <span className="text-gray-400"> · {why}</span>}
                    {merge && mergedHere && merge.undoable && (
                      <UndoMerge merge={merge} person={person} identity={i} onUndone={onMerged} />
                    )}
                    {merge && mergedHere && !merge.undoable && (
                      <span className="text-gray-500"> · undo the newer merge first</span>
                    )}
                    {!merge && (
                      <span className="text-gray-500">
                        {' '}
                        · can't be undone here (merged before undo existed, or by the import)
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <MergeWithAnother
            person={person}
            people={people}
            other={mergeWith}
            setOther={setMergeWith}
            onMerged={onMerged}
          />

          {/* Who signs for whom. Only ever from a minor's own form — a shared
              email address says nothing about who is whose parent. */}
          {(history.children.length > 0 || history.guardians.length > 0) && (
            <div>
              <h3 className="text-gray-400 text-xs uppercase tracking-wide mb-1">Family</h3>
              {history.guardians.map((g) => (
                <div key={g.person_id}>
                  Signed for by <span className="text-brand-cream">{g.display_name}</span>
                </div>
              ))}
              {history.children.map((c) => (
                <div key={c.person_id}>
                  Signs for <span className="text-brand-cream">{c.display_name}</span>
                </div>
              ))}
            </div>
          )}

          <div>
            <h3 className="text-gray-400 text-xs uppercase tracking-wide mb-1">
              Lessons ridden ({history.bookings.length + history.legacy_rides.length})
            </h3>
            {history.bookings.length === 0 && history.legacy_rides.length === 0 && (
              <p className="text-gray-400">None recorded.</p>
            )}
            {history.bookings.map((b) => (
              <div key={b.id} className="text-gray-300">
                {dayTime(b.starts_at, b.timezone)} · {b.service_name} · {b.provider_name}
                {b.location_name && ` · ${b.location_name}`}
                {b.status !== 'confirmed' && b.status !== 'completed' && (
                  <span className="text-amber-300"> · {b.status}</span>
                )}
                <As as={b.as} verb="rode" />
                <Link className="text-brand-gold hover:underline ml-2" to={`/orders?q=${b.order_number}`}>
                  #{b.order_number}
                </Link>
              </div>
            ))}

            {/* The previous website recorded who rode and nothing else — no
                date, no coach, no location. The order's date is the nearest
                thing to when it happened, and saying so beats leaving the
                ride out. */}
            {history.legacy_rides.map((r, i) => (
              <div key={`${r.order_number}-${i}`} className="text-gray-300">
                <span className="text-gray-400">Ordered {day(r.ordered_at)}</span>
                {r.purchased && ` · ${plain(r.purchased)}`}
                {r.covered_lessons && r.covered_lessons > 1 && (
                  <span className="text-gray-400"> · package of {r.covered_lessons}</span>
                )}
                <Link className="text-brand-gold hover:underline ml-2" to={`/orders?q=${r.order_number}`}>
                  #{r.order_number}
                </Link>
                <span className="text-amber-200"> · legacy, no lesson date recorded</span>
                <As as={r.as} verb={`${r.role} on #${r.order_number}`} />
              </div>
            ))}

            {history.legacy_rides.some((r) => (r.covered_lessons ?? 1) > 1) && (
              <p className="text-gray-500 text-xs mt-1">
                A package counts as one ride here: the previous website recorded the purchase, not which of its
                sessions were attended.
              </p>
            )}
          </div>

          <div>
            <h3 className="text-gray-400 text-xs uppercase tracking-wide mb-1">Orders ({orders.length})</h3>
            {orders.length === 0 && <p className="text-gray-400">None.</p>}
            {orders.map((o) => (
              <div key={`${o.source}-${o.id}`} className="text-gray-300">
                <Link className="text-brand-gold hover:underline" to={`/orders?q=${o.order_number}`}>
                  #{o.order_number}
                </Link>{' '}
                {day(o.created_at)} · {money(o.total_cents)} · {o.status} · as {o.role}
                {o.source === 'legacy' && <span className="text-amber-200"> · legacy</span>}
                <As as={o.as} verb={`${o.role} on #${o.order_number}`} />
              </div>
            ))}
          </div>

          <div>
            <h3 className="text-gray-400 text-xs uppercase tracking-wide mb-1">Forms ({history.forms.length})</h3>
            {history.forms.length === 0 && <p className="text-gray-400">None signed.</p>}
            {history.forms.map((f) => (
              <div key={f.id} className="text-gray-300">
                {f.name} · {day(f.signed_at)} · {f.calendar_year}
                {f.response === 'choice' && (
                  <span className={f.media_consent_approved ? 'text-gray-300' : 'text-amber-300'}>
                    {' '}
                    · {f.media_consent_approved ? 'approved' : 'declined'}
                  </span>
                )}
                {f.is_minor && <span className="text-gray-400"> · minor, signed by {f.parent_name}</span>}
                {f.legacy_source && <span className="text-amber-200"> · legacy ({f.legacy_source})</span>}
                {!f.has_document && <span className="text-gray-500"> · no document</span>}
                <As as={f.as} verb="signed" />
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function Badge({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={ok ? 'text-green-300' : 'text-amber-300'}>
      {ok ? '✓' : '✗'} {label}
    </span>
  );
}
