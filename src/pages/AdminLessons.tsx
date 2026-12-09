import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { callAdmin, centsToDollars, dollarsToCents, inputClass } from '../lib/adminApi';
import type { Location } from './AdminLocations';

interface Lesson {
  id: string;
  name: string;
  description: string | null;
  // null for a service that isn't scheduled.
  duration_minutes: number | null;
  buffer_after_minutes: number;
  category_id: string;
  service_category_id: string;
  scheduled: boolean;
  max_riders: number;
  price_cents: number;
  active: boolean;
  restricted: boolean;
  // Why this lesson can't be deleted, if it can't: booked, sold, or in a
  // package. Deactivate those instead.
  blocked_from_deleting: string | null;
  location_ids: string[];
  offerings: { organization_id: string; price_cents: number; active: boolean }[];
}

// A category (lesson_categories), inside one service category.
export interface LessonCategory {
  id: string;
  name: string;
  slug: string;
  restricted: boolean;
  sort_order: number;
  service_category_id: string;
  scheduled: boolean;
  lesson_count: number;
}

// The top of the catalog (migration 20261205124515). Its settings decide how
// its services behave; the screens follow them rather than its name.
export interface ServiceCategory {
  id: string;
  name: string;
  slug: string;
  item_singular: string;
  item_plural: string;
  scheduled: boolean;
  per_organization_pricing: boolean;
  provider_type_id: string;
  sort_order: number;
  category_count: number;
  service_count: number;
}

interface CatalogData {
  lessons: Lesson[];
  service_categories: ServiceCategory[];
  categories: LessonCategory[];
  locations: Location[];
  organizations: { id: string; name: string }[];
}

// Services: the shared catalog, grouped by service category (Lessons,
// Painting, …). Each service has a default price and organizations choose
// whether to offer it; where the service category lets organizations set
// their own price, that's what their customers pay. Scheduled services also
// have a duration, riders and locations; customers choose a bike type (MTB,
// E-MTB) beside a lesson, from the list on Bike Types. Invitation-only
// services are only shown to customers granted access.
export default function AdminLessons() {
  const [data, setData] = useState<CatalogData>();
  const [error, setError] = useState<string>();
  // A service's id, or `new:<service category id>`.
  const [editing, setEditing] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const load = useCallback(async () => {
    try {
      setData(await callAdmin<CatalogData>('manage-catalog', { action: 'list' }));
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  function saved(message: string) {
    setEditing(undefined);
    setNotice(message);
    load();
  }

  const orgNames = new Map((data?.organizations ?? []).map((o) => [o.id, o.name]));
  const categoryNames = new Map(
    (data?.categories ?? []).map((c) => [c.id, c.restricted ? `${c.name} (restricted)` : c.name]),
  );

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-xl font-semibold">Services</h1>
      </div>
      <p className="text-sm text-gray-400 mb-6">
        The catalog shared by every organization, by service category. Service categories and their categories, and
        the settings that decide how their services behave, are on{' '}
        <Link to="/admin/lesson-categories" className="text-brand-gold hover:underline">Categories</Link>. Where
        organizations set their own price, they do it on Service Pricing. For scheduled services, each location's
        services and bike types are set together on{' '}
        <Link to="/admin/locations" className="text-brand-gold hover:underline">Locations</Link>; a scheduled service
        can be booked at a location only on a bike type allowed there.
      </p>

      {notice && (
        <p className="text-sm mb-4 border border-green-700/60 bg-green-900/30 rounded px-3 py-2" role="status">
          {notice}
        </p>
      )}
      {error && <p className="text-sm text-red-400 mb-4">Couldn't load services: {error}</p>}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}

      <div className="grid gap-10">
        {data?.service_categories.map((serviceCategory) => {
          const inGroup = data.lessons.filter((l) => l.service_category_id === serviceCategory.id);
          const hasCategory = data.categories.some((c) => c.service_category_id === serviceCategory.id);
          return (
            <section key={serviceCategory.id} aria-label={serviceCategory.name}>
              <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                <h2 className="text-lg font-semibold">{serviceCategory.name}</h2>
                {hasCategory ? (
                  <Button
                    onClick={() => {
                      setNotice(undefined);
                      setEditing(`new:${serviceCategory.id}`);
                    }}
                  >
                    + Add {serviceCategory.item_singular.toLowerCase()}
                  </Button>
                ) : (
                  <span className="text-xs text-gray-400">
                    Add a category to it on{' '}
                    <Link to="/admin/lesson-categories" className="text-brand-gold hover:underline">Categories</Link> first.
                  </span>
                )}
              </div>
              {editing === `new:${serviceCategory.id}` && (
                <LessonEditor data={data} serviceCategory={serviceCategory} onCancel={() => setEditing(undefined)} onSaved={saved} />
              )}
              {inGroup.length === 0 && editing !== `new:${serviceCategory.id}` && (
                <p className="text-sm text-gray-400">No {serviceCategory.item_plural.toLowerCase()} yet.</p>
              )}
              <div className="grid gap-3">
                {inGroup.map((lesson) => (
                  <ServiceCard
                    key={lesson.id}
                    lesson={lesson}
                    data={data}
                    serviceCategory={serviceCategory}
                    editing={editing === lesson.id}
                    categoryNames={categoryNames}
                    orgNames={orgNames}
                    onEdit={() => {
                      setNotice(undefined);
                      setEditing(lesson.id);
                    }}
                    onCancel={() => setEditing(undefined)}
                    onSaved={saved}
                  />
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function ServiceCard({
  lesson,
  data,
  serviceCategory,
  editing,
  categoryNames,
  orgNames,
  onEdit,
  onCancel,
  onSaved,
}: {
  lesson: Lesson;
  data: CatalogData;
  serviceCategory: ServiceCategory;
  editing: boolean;
  categoryNames: Map<string, string>;
  orgNames: Map<string, string>;
  onEdit: () => void;
  onCancel: () => void;
  onSaved: (message: string) => void;
}) {
  if (editing) {
    return <LessonEditor data={data} serviceCategory={serviceCategory} lesson={lesson} onCancel={onCancel} onSaved={onSaved} />;
  }
  const offered = lesson.offerings.filter((o) => o.active);
  return (
    <article className="border rounded p-4 text-sm" aria-label={lesson.name}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-medium">{lesson.name}</h3>
          <div className="text-gray-400">
            {[
              categoryNames.get(lesson.category_id) ?? 'No category',
              serviceCategory.scheduled &&
                `${lesson.duration_minutes} min + ${lesson.buffer_after_minutes} min buffer · up to ${lesson.max_riders} ${lesson.max_riders === 1 ? 'rider' : 'riders'}`,
              `${serviceCategory.per_organization_pricing ? 'default ' : ''}$${centsToDollars(lesson.price_cents)}`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </div>
        <div className="flex items-center gap-3">
          {!lesson.active && <span className="rounded px-2 py-0.5 text-xs bg-white/10">Inactive</span>}
          <button type="button" className="text-brand-gold hover:underline" onClick={onEdit}>
            Edit
          </button>
        </div>
      </div>
      <div className="text-gray-300 mt-2">
        {offered.length === 0
          ? 'Not offered by any organization'
          : `Offered by ${offered
              .map((o) =>
                serviceCategory.per_organization_pricing
                  ? `${orgNames.get(o.organization_id) ?? 'Unknown'} ($${centsToDollars(o.price_cents)})`
                  : (orgNames.get(o.organization_id) ?? 'Unknown'),
              )
              .join(', ')}`}
      </div>
      {serviceCategory.scheduled && (
        <div className="text-xs text-gray-400">
          At {lesson.location_ids.length} {lesson.location_ids.length === 1 ? 'location' : 'locations'}
        </div>
      )}
    </article>
  );
}

function LessonEditor({
  data,
  serviceCategory,
  lesson,
  onCancel,
  onSaved,
}: {
  data: CatalogData;
  serviceCategory: ServiceCategory;
  lesson?: Lesson;
  onCancel: () => void;
  onSaved: (message: string) => void;
}) {
  const categories = data.categories.filter((c) => c.service_category_id === serviceCategory.id);
  const { scheduled, per_organization_pricing: perOrgPricing } = serviceCategory;
  const one = serviceCategory.item_singular.toLowerCase();
  const [form, setForm] = useState({
    name: lesson?.name ?? '',
    description: lesson?.description ?? '',
    duration_minutes: String(lesson?.duration_minutes ?? 120),
    buffer_after_minutes: String(lesson?.buffer_after_minutes ?? 30),
    category_id: lesson?.category_id ?? categories[0]?.id ?? '',
    max_riders: String(lesson?.max_riders ?? 3),
    price: centsToDollars(lesson?.price_cents ?? null),
    active: lesson?.active ?? true,
    restricted: lesson?.restricted ?? false,
  });
  const [locationIds, setLocationIds] = useState(() => new Set(lesson?.location_ids ?? []));
  const [offerings, setOfferings] = useState(() =>
    data.organizations.map((org) => {
      const existing = lesson?.offerings.find((o) => o.organization_id === org.id);
      return {
        organization_id: org.id,
        name: org.name,
        offered: !!existing?.active,
        price: centsToDollars(existing?.price_cents ?? lesson?.price_cents ?? null),
      };
    }),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const locations = useMemo(() => [...data.locations].sort((a, b) => a.name.localeCompare(b.name)), [data.locations]);

  async function remove() {
    if (!lesson) return;
    if (!window.confirm(`Delete ${lesson.name}? This can't be undone.`)) return;
    setSaving(true);
    setError(undefined);
    try {
      await callAdmin('manage-catalog', { action: 'delete_lesson', lesson_id: lesson.id });
      onSaved(`Deleted ${lesson.name}.`);
    } catch (err) {
      setError((err as Error).message);
      setSaving(false);
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(undefined);
    const price = dollarsToCents(form.price);
    if (price === null) {
      setError('Enter the default price as a dollar amount, e.g. 349.00.');
      return;
    }
    const offeringPrices = offerings.map((o) => ({
      ...o,
      cents: o.offered ? (perOrgPricing ? dollarsToCents(o.price || form.price) : price) : null,
    }));
    const badOffering = offeringPrices.find((o) => o.offered && o.cents === null);
    if (badOffering) {
      setError(`Enter ${badOffering.name}'s price as a dollar amount.`);
      return;
    }

    setSaving(true);
    try {
      await callAdmin('manage-catalog', {
        action: 'save_lesson',
        lesson: {
          id: lesson?.id,
          name: form.name,
          description: form.description,
          ...(scheduled
            ? {
                duration_minutes: Number(form.duration_minutes),
                buffer_after_minutes: Number(form.buffer_after_minutes),
                max_riders: Number(form.max_riders),
              }
            : {}),
          category_id: form.category_id,
          price_cents: price,
          active: form.active,
          restricted: form.restricted,
        },
        location_ids: scheduled ? [...locationIds] : [],
        offerings: offeringPrices.map((o) => ({ organization_id: o.organization_id, offered: o.offered, price_cents: o.cents })),
      });
      onSaved(lesson ? `Saved ${form.name.trim()}.` : `Added ${form.name.trim()}.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const set = (field: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [field]: e.target.value });

  return (
    <form onSubmit={save} className="grid gap-4 p-4 border rounded border-brand-gold bg-white/5 mb-3" aria-label={lesson ? `Edit ${lesson.name}` : `Add ${one}`}>
      <h3 className="font-medium">{lesson ? `Edit ${lesson.name}` : `Add ${one}`}</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm sm:col-span-2">
          <span>Name</span>
          <input className={inputClass} value={form.name} onChange={set('name')} />
        </label>
        <label className="grid gap-1 text-sm sm:col-span-2">
          <span>Description (optional)</span>
          <textarea className={`${inputClass} min-h-[4rem]`} value={form.description} onChange={set('description')} />
        </label>
        <label className="grid gap-1 text-sm">
          <span>Category</span>
          <select className="border rounded px-3 py-2" value={form.category_id} onChange={set('category_id')}>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name}
                {category.restricted ? ' — restricted' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          <span>{perOrgPricing ? 'Default price ($)' : 'Price ($)'}</span>
          <input className={inputClass} inputMode="decimal" value={form.price} onChange={set('price')} />
        </label>
        {scheduled && (
          <>
            <label className="grid gap-1 text-sm">
              <span>Duration (minutes)</span>
              <input type="number" min={1} className={inputClass} value={form.duration_minutes} onChange={set('duration_minutes')} />
            </label>
            <label className="grid gap-1 text-sm">
              <span>Buffer after (minutes)</span>
              <input type="number" min={0} className={inputClass} value={form.buffer_after_minutes} onChange={set('buffer_after_minutes')} />
            </label>
            <label className="grid gap-1 text-sm">
              <span>Max riders</span>
              <input type="number" min={1} className={inputClass} value={form.max_riders} onChange={set('max_riders')} />
            </label>
          </>
        )}
        <label className="flex items-center gap-2 text-sm self-end pb-2">
          <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} />
          Active — can be {scheduled ? 'booked' : 'bought'}
        </label>
        <label className="flex items-start gap-2 text-sm self-end pb-2">
          <input
            type="checkbox"
            className="mt-1"
            checked={form.restricted}
            onChange={(e) => setForm({ ...form, restricted: e.target.checked })}
          />
          <span>
            Invitation only — hidden unless the customer is listed on{' '}
            <Link to={`/admin/lesson-access?lesson=${lesson?.id ?? ''}`} className="text-brand-gold hover:underline">
              Restricted Access
            </Link>
          </span>
        </label>
      </div>

      <fieldset>
        <legend className="text-sm font-medium mb-2">Organizations offering this {one}</legend>
        {!perOrgPricing && (
          <p className="text-xs text-gray-400 mb-2">Every organization offering it charges the price above.</p>
        )}
        <div className="grid gap-2">
          {offerings.map((o, i) => (
            <div key={o.organization_id} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_10rem] sm:items-center">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={o.offered}
                  onChange={(e) => setOfferings((prev) => prev.map((x, j) => (j === i ? { ...x, offered: e.target.checked } : x)))}
                />
                {o.name}
              </label>
              {perOrgPricing && (
                <input
                  className={inputClass}
                  inputMode="decimal"
                  aria-label={`${o.name} price`}
                  placeholder={form.price || 'Price'}
                  disabled={!o.offered}
                  value={o.price}
                  onChange={(e) => setOfferings((prev) => prev.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)))}
                />
              )}
            </div>
          ))}
        </div>
      </fieldset>

      {scheduled && (
        <fieldset>
          <legend className="text-sm font-medium mb-2">Offered at</legend>
          <p className="text-xs text-gray-400 mb-2">
            Also set location by location on{' '}
            <Link to="/admin/locations" className="text-brand-gold hover:underline">Locations</Link>, beside the bike types
            each one allows. Customers can book it at a location only on a bike type allowed there.
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            {locations.map((location) => (
              <label key={location.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={locationIds.has(location.id)}
                  onChange={() =>
                    setLocationIds((prev) => {
                      const next = new Set(prev);
                      if (next.has(location.id)) next.delete(location.id);
                      else next.add(location.id);
                      return next;
                    })
                  }
                />
                <span>
                  {location.name}
                  {location.status !== 'visible' && <span className="text-xs text-gray-400"> · {location.status}</span>}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" isDisabled={saving}>
          {saving ? 'Saving…' : lesson ? `Save ${one}` : `Add ${one}`}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={onCancel}>
          Cancel
        </button>
        {lesson &&
          (lesson.blocked_from_deleting ? (
            <span className="text-xs text-gray-400">
              {lesson.blocked_from_deleting} Untick Active to stop it being {scheduled ? 'booked' : 'bought'}.
            </span>
          ) : (
            <button
              type="button"
              className="text-sm text-red-400 hover:underline disabled:opacity-50"
              disabled={saving}
              onClick={remove}
            >
              Delete {one}
            </button>
          ))}
      </div>
    </form>
  );
}
