import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { callAdmin, inputClass } from '../lib/adminApi';
import type { LessonCategory, ServiceCategory } from './AdminLessons';

interface CategoryLesson {
  id: string;
  name: string;
  category_id: string;
  active: boolean;
}

interface BookingPage {
  key: string;
  label: string;
  /** Where its Buy Now buttons are (booking_pages.description). */
  description: string | null;
  category_ids: string[];
}

interface ProviderTypeOption {
  id: string;
  name: string;
  name_plural: string;
}

interface CatalogData {
  service_categories: ServiceCategory[];
  provider_types: ProviderTypeOption[];
  categories: LessonCategory[];
  lessons: CategoryLesson[];
  booking_pages: BookingPage[];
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

// Categories: the service categories (Lessons, Painting) with the settings
// that decide how their services behave; inside each, its categories (add,
// rename, reorder, restrict, remove once empty), each category's services
// with a way to move them within the service category; and which categories
// each Buy Now link offers. A restricted category's services are hidden
// unless a customer is granted access (Restricted Lesson Access); those
// customers see them on every Buy Now page, so restricted categories aren't
// chosen per page.
export default function AdminLessonCategories() {
  const [data, setData] = useState<CatalogData>();
  const [error, setError] = useState<string>();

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

  return (
    <div className="max-w-4xl">
      <h1 className="text-xl font-semibold mb-2">Categories</h1>
      <p className="text-sm text-gray-400 mb-6">
        The catalog has three levels: service categories (such as Lessons), the categories inside each, and the services
        in each category. A service category's settings decide how its services behave. The arrows set the order
        customers see. Choose which categories each Buy Now link offers below. A restricted category's services are
        only shown to customers granted access on{' '}
        <Link to="/admin/lesson-access" className="underline hover:text-brand-gold">
          Restricted Access
        </Link>
        .
      </p>

      {error && <p className="text-sm text-red-400 mb-4">Couldn't load categories: {error}</p>}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}

      {data && (
        <div className="grid gap-8">
          <ServiceCategoriesSection data={data} onChanged={load} />
          <CategoriesSection data={data} onChanged={load} />
          <BookingPagesSection data={data} onSaved={load} />
        </div>
      )}
    </div>
  );
}

interface ServiceCategoryForm {
  name: string;
  item_singular: string;
  item_plural: string;
  scheduled: boolean;
  per_organization_pricing: boolean;
  provider_type_id: string;
}

const formOf = (sc?: ServiceCategory): ServiceCategoryForm => ({
  name: sc?.name ?? '',
  item_singular: sc?.item_singular ?? 'Service',
  item_plural: sc?.item_plural ?? 'Services',
  scheduled: sc?.scheduled ?? false,
  per_organization_pricing: sc?.per_organization_pricing ?? false,
  provider_type_id: sc?.provider_type_id ?? '',
});

// The settings every service in a service category follows. Scheduled
// services are booked on the calendar (a provider, a location, a time, riders
// and their forms); the others are bought outright. The database refuses to
// change scheduling once the service category has services. Its provider type
// says who provides its services: a provider must hold that type.
function ServiceCategorySettings({
  form,
  onChange,
  schedulingLocked,
  providerTypes,
}: {
  form: ServiceCategoryForm;
  onChange: (form: ServiceCategoryForm) => void;
  schedulingLocked: boolean;
  providerTypes: ProviderTypeOption[];
}) {
  const set = (field: 'name' | 'item_singular' | 'item_plural') => (e: { target: { value: string } }) =>
    onChange({ ...form, [field]: e.target.value });
  return (
    <div className="grid gap-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <label className="grid gap-1 text-sm">
          <span>Name</span>
          <input className={inputClass} value={form.name} onChange={set('name')} placeholder="e.g. Painting" />
        </label>
        <label className="grid gap-1 text-sm">
          <span>One service is called</span>
          <input className={inputClass} value={form.item_singular} onChange={set('item_singular')} placeholder="e.g. Lesson" />
        </label>
        <label className="grid gap-1 text-sm">
          <span>More than one are called</span>
          <input className={inputClass} value={form.item_plural} onChange={set('item_plural')} placeholder="e.g. Lessons" />
        </label>
      </div>
      <label className="grid gap-1 text-sm sm:max-w-xs">
        <span>Provided by</span>
        <select
          className="border rounded px-3 py-2"
          value={form.provider_type_id}
          onChange={(e) => onChange({ ...form, provider_type_id: e.target.value })}
        >
          {!form.provider_type_id && <option value="">Choose…</option>}
          {providerTypes.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name_plural}
            </option>
          ))}
        </select>
        <span className="text-xs text-gray-400">
          Types are set up on{' '}
          <Link to="/admin/provider-types" className="underline hover:text-brand-gold">
            Provider Types
          </Link>
          .
        </span>
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={form.scheduled}
          disabled={schedulingLocked}
          onChange={(e) => onChange({ ...form, scheduled: e.target.checked })}
        />
        <span>
          Scheduled — booked on the calendar with a provider, at a location, for a length of time, with riders and their
          forms. Otherwise its services are bought outright.
          {schedulingLocked && (
            <span className="block text-xs text-gray-400">Fixed now that it has services.</span>
          )}
        </span>
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={form.per_organization_pricing}
          onChange={(e) => onChange({ ...form, per_organization_pricing: e.target.checked })}
        />
        <span>
          Each organization sets its own price. Otherwise every organization offering a service charges its default
          price.
        </span>
      </label>
    </div>
  );
}

function ServiceCategoriesSection({ data, onChanged }: { data: CatalogData; onChanged: () => void }) {
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newForm, setNewForm] = useState<ServiceCategoryForm>(formOf());

  async function run(action: () => Promise<unknown>, success: string, after?: () => void) {
    setBusy(true);
    setStatus(undefined);
    try {
      await action();
      setStatus({ ok: true, text: success });
      after?.();
      onChanged();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  function move(index: number, direction: -1 | 1) {
    const ids = data.service_categories.map((c) => c.id);
    const target = index + direction;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    run(() => callAdmin('manage-catalog', { action: 'reorder_service_categories', service_category_ids: ids }), 'Order saved.');
  }

  return (
    <section aria-labelledby="service-categories-heading">
      <h2 id="service-categories-heading" className="font-medium mb-3">
        Service categories
      </h2>
      <ol className="grid gap-3">
        {data.service_categories.map((sc, index) => (
          <ServiceCategoryRow
            key={sc.id}
            serviceCategory={sc}
            position={index}
            count={data.service_categories.length}
            providerTypes={data.provider_types}
            busy={busy}
            onMove={move}
            onChanged={onChanged}
          />
        ))}
      </ol>
      <div className="mt-2">
        <StatusLine status={status} />
      </div>
      {adding ? (
        <form
          className="border border-white/15 rounded p-4 mt-4 grid gap-3"
          aria-label="Add service category"
          onSubmit={(e) => {
            e.preventDefault();
            run(
              () => callAdmin('manage-catalog', { action: 'save_service_category', ...newForm }),
              `Added ${newForm.name.trim()}. Add a category to it below, then its services on Services.`,
              () => {
                setAdding(false);
                setNewForm(formOf());
              },
            );
          }}
        >
          <h3 className="font-medium">Add service category</h3>
          <ServiceCategorySettings
            form={newForm}
            onChange={setNewForm}
            schedulingLocked={false}
            providerTypes={data.provider_types}
          />
          <div className="flex items-center gap-3">
            <Button type="submit" isDisabled={busy || !newForm.name.trim() || !newForm.provider_type_id}>
              {busy ? 'Adding…' : 'Add service category'}
            </Button>
            <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="mt-4">
          <Button onClick={() => setAdding(true)}>+ Add service category</Button>
        </div>
      )}
    </section>
  );
}

function ServiceCategoryRow({
  serviceCategory,
  position,
  count,
  providerTypes,
  busy,
  onMove,
  onChanged,
}: {
  serviceCategory: ServiceCategory;
  position: number;
  count: number;
  providerTypes: ProviderTypeOption[];
  busy: boolean;
  onMove: (index: number, direction: -1 | 1) => void;
  onChanged: () => void;
}) {
  const [form, setForm] = useState(() => formOf(serviceCategory));
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>();

  useEffect(() => setForm(formOf(serviceCategory)), [serviceCategory]);

  const original = formOf(serviceCategory);
  const changed = (Object.keys(form) as (keyof ServiceCategoryForm)[]).some((k) =>
    typeof form[k] === 'string' ? String(form[k]).trim() !== original[k] : form[k] !== original[k],
  );
  const removeBlocked =
    serviceCategory.category_count > 0
      ? `Remove its ${serviceCategory.category_count} ${serviceCategory.category_count === 1 ? 'category' : 'categories'} first.`
      : count <= 1
        ? "The last service category can't be removed."
        : null;

  async function run(action: () => Promise<unknown>, success: string) {
    setSaving(true);
    setStatus(undefined);
    try {
      await action();
      setStatus({ ok: true, text: success });
      onChanged();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <li className="border border-white/15 rounded p-4" aria-label={serviceCategory.name}>
      <div className="grid gap-3 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-start">
        <div className="flex sm:flex-col gap-1">
          <button
            type="button"
            className="border border-white/20 rounded px-2 py-1 text-sm disabled:opacity-30"
            aria-label={`Move ${serviceCategory.name} up`}
            disabled={busy || position === 0}
            onClick={() => onMove(position, -1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="border border-white/20 rounded px-2 py-1 text-sm disabled:opacity-30"
            aria-label={`Move ${serviceCategory.name} down`}
            disabled={busy || position === count - 1}
            onClick={() => onMove(position, 1)}
          >
            ↓
          </button>
        </div>
        <div className="grid gap-3 min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded px-2 py-0.5 bg-white/10">{serviceCategory.scheduled ? 'Scheduled' : 'Bought outright'}</span>
            <span className="text-gray-400">
              {serviceCategory.category_count} {serviceCategory.category_count === 1 ? 'category' : 'categories'} ·{' '}
              {serviceCategory.service_count}{' '}
              {(serviceCategory.service_count === 1 ? serviceCategory.item_singular : serviceCategory.item_plural).toLowerCase()}
            </span>
          </div>
          <ServiceCategorySettings
            form={form}
            onChange={setForm}
            schedulingLocked={serviceCategory.service_count > 0}
            providerTypes={providerTypes}
          />
          <div className="flex flex-wrap items-center gap-3 text-sm">
            {changed && (
              <Button
                onClick={() =>
                  run(
                    () =>
                      callAdmin('manage-catalog', {
                        action: 'save_service_category',
                        service_category_id: serviceCategory.id,
                        ...form,
                      }),
                    'Saved!',
                  )
                }
                isDisabled={saving || !form.name.trim()}
              >
                {saving ? 'Saving…' : 'Save'}
              </Button>
            )}
            <button
              type="button"
              className="text-red-400 hover:underline disabled:text-gray-500 disabled:no-underline"
              disabled={saving || !!removeBlocked}
              title={removeBlocked ?? undefined}
              onClick={() => {
                if (window.confirm(`Remove the ${serviceCategory.name} service category?`)) {
                  run(
                    () => callAdmin('manage-catalog', { action: 'delete_service_category', service_category_id: serviceCategory.id }),
                    'Removed.',
                  );
                }
              }}
            >
              Remove
            </button>
          </div>
          {removeBlocked && <p className="text-xs text-gray-400">{removeBlocked}</p>}
          <StatusLine status={status} />
        </div>
      </div>
    </li>
  );
}

function CategoriesSection({ data, onChanged }: { data: CatalogData; onChanged: () => void }) {
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);

  // The list arrives ordered by service category, then category; arrows
  // only swap neighbours within the same service category.
  async function move(index: number, direction: -1 | 1) {
    const ids = data.categories.map((c) => c.id);
    const target = index + direction;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    setBusy(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-catalog', { action: 'reorder_categories', category_ids: ids });
      onChanged();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="categories-heading">
      <h2 id="categories-heading" className="font-medium mb-3">
        Categories
      </h2>
      <div className="grid gap-6">
        {data.service_categories.map((serviceCategory) => {
          const inGroup = data.categories.filter((c) => c.service_category_id === serviceCategory.id);
          return (
            <div key={serviceCategory.id} aria-label={`${serviceCategory.name} categories`}>
              <h3 className="text-sm font-medium text-gray-300 mb-2">{serviceCategory.name}</h3>
              <ol className="grid gap-3">
                {inGroup.map((category) => {
                  const index = data.categories.indexOf(category);
                  return (
                    <CategoryRow
                      key={category.id}
                      category={category}
                      serviceCategory={serviceCategory}
                      position={index}
                      first={inGroup[0] === category}
                      last={inGroup[inGroup.length - 1] === category}
                      categoryCount={data.categories.length}
                      categories={inGroup}
                      lessons={data.lessons.filter((l) => l.category_id === category.id)}
                      busy={busy}
                      onMove={move}
                      onChanged={onChanged}
                    />
                  );
                })}
              </ol>
              {inGroup.length === 0 && <p className="text-sm text-gray-400">No categories yet.</p>}
            </div>
          );
        })}
      </div>
      <div className="mt-2">
        <StatusLine status={status} />
      </div>
      <AddCategory serviceCategories={data.service_categories} onAdded={onChanged} />
    </section>
  );
}

function CategoryRow({
  category,
  serviceCategory,
  position,
  first,
  last,
  categoryCount,
  categories,
  lessons,
  busy,
  onMove,
  onChanged,
}: {
  category: LessonCategory;
  serviceCategory: ServiceCategory;
  position: number;
  first: boolean;
  last: boolean;
  categoryCount: number;
  categories: LessonCategory[];
  lessons: CategoryLesson[];
  busy: boolean;
  onMove: (index: number, direction: -1 | 1) => void;
  onChanged: () => void;
}) {
  const [name, setName] = useState(category.name);
  const [restricted, setRestricted] = useState(category.restricted);
  const [showLessons, setShowLessons] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>();

  useEffect(() => {
    setName(category.name);
    setRestricted(category.restricted);
  }, [category]);

  const one = serviceCategory.item_singular.toLowerCase();
  const many = serviceCategory.item_plural.toLowerCase();
  const changed = name.trim() !== category.name || restricted !== category.restricted;
  const removeBlocked =
    lessons.length > 0
      ? `Move its ${lessons.length} ${lessons.length === 1 ? one : many} to another category first.`
      : categoryCount <= 1
        ? "The last category can't be removed."
        : null;

  function moveLesson(index: number, direction: -1 | 1) {
    const ids = lessons.map((l) => l.id);
    const target = index + direction;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    run(
      () => callAdmin('manage-catalog', { action: 'reorder_lessons', category_id: category.id, lesson_ids: ids }),
      'Order saved.',
    );
  }

  async function run(action: () => Promise<unknown>, success: string) {
    setSaving(true);
    setStatus(undefined);
    try {
      await action();
      setStatus({ ok: true, text: success });
      onChanged();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <li className="border border-white/15 rounded p-4" aria-label={category.name}>
      <div className="grid gap-3 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-start">
        <div className="flex sm:flex-col gap-1">
          <button
            type="button"
            className="border border-white/20 rounded px-2 py-1 text-sm disabled:opacity-30"
            aria-label={`Move ${category.name} up`}
            disabled={busy || first}
            onClick={() => onMove(position, -1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="border border-white/20 rounded px-2 py-1 text-sm disabled:opacity-30"
            aria-label={`Move ${category.name} down`}
            disabled={busy || last}
            onClick={() => onMove(position, 1)}
          >
            ↓
          </button>
        </div>

        <div className="grid gap-3 min-w-0">
          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
            <input
              className={inputClass}
              aria-label={`Name of ${category.name}`}
              value={name}
              onChange={(e) => {
                setStatus(undefined);
                setName(e.target.value);
              }}
            />
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {category.restricted && <span className="rounded px-2 py-0.5 bg-amber-400 text-brand-black font-medium">Restricted</span>}
              <span className="text-gray-400">
                {lessons.length} {lessons.length === 1 ? one : many}
              </span>
            </div>
          </div>

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={restricted}
              onChange={(e) => {
                setStatus(undefined);
                setRestricted(e.target.checked);
              }}
            />
            <span>
              Restricted — its {many} are only shown to customers granted access
              {restricted && !category.restricted && category.scheduled && (
                <span className="block text-xs text-gray-400">Saving takes it off every Buy Now page.</span>
              )}
            </span>
          </label>

          <div className="flex flex-wrap items-center gap-3 text-sm">
            {changed && (
              <Button
                onClick={() =>
                  run(
                    () => callAdmin('manage-catalog', { action: 'save_category', category_id: category.id, name, restricted }),
                    'Saved!',
                  )
                }
                isDisabled={saving || !name.trim()}
              >
                {saving ? 'Saving…' : 'Save'}
              </Button>
            )}
            <button
              type="button"
              className="text-brand-gold hover:underline"
              aria-expanded={showLessons}
              onClick={() => setShowLessons((open) => !open)}
            >
              {showLessons ? `Hide ${many}` : `Show ${many}`}
            </button>
            <button
              type="button"
              className="text-red-400 hover:underline disabled:text-gray-500 disabled:no-underline"
              disabled={saving || !!removeBlocked}
              title={removeBlocked ?? undefined}
              onClick={() => {
                if (window.confirm(`Remove the ${category.name} category?`)) {
                  run(() => callAdmin('manage-catalog', { action: 'delete_category', category_id: category.id }), 'Removed.');
                }
              }}
            >
              Remove
            </button>
          </div>
          {removeBlocked && <p className="text-xs text-gray-400">{removeBlocked}</p>}
          <StatusLine status={status} />

          {showLessons && (
            <div className="border-t border-white/10 pt-3">
              {lessons.length === 0 ? (
                <p className="text-sm text-gray-400">No {many} in this category.</p>
              ) : (
                <ul className="grid gap-2">
                  {lessons.map((lesson, index) => (
                    <li
                      key={lesson.id}
                      className="grid gap-2 grid-cols-[auto_minmax(0,1fr)] sm:grid-cols-[auto_minmax(0,1fr)_14rem] items-center text-sm"
                    >
                      <span className="flex gap-1">
                        <button
                          type="button"
                          className="border border-white/20 rounded px-2 py-0.5 disabled:opacity-30"
                          aria-label={`Move ${lesson.name} up`}
                          disabled={saving || busy || index === 0}
                          onClick={() => moveLesson(index, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="border border-white/20 rounded px-2 py-0.5 disabled:opacity-30"
                          aria-label={`Move ${lesson.name} down`}
                          disabled={saving || busy || index === lessons.length - 1}
                          onClick={() => moveLesson(index, 1)}
                        >
                          ↓
                        </button>
                      </span>
                      <span className="min-w-0">
                        {lesson.name}
                        {!lesson.active && <span className="text-xs text-gray-400"> · inactive</span>}
                      </span>
                      <select
                        className="border rounded px-3 py-2 col-span-2 sm:col-span-1"
                        aria-label={`Category for ${lesson.name}`}
                        value={lesson.category_id}
                        disabled={saving}
                        onChange={(e) => {
                          const target = categories.find((c) => c.id === e.target.value);
                          run(
                            () => callAdmin('manage-catalog', { action: 'move_lesson', lesson_id: lesson.id, category_id: e.target.value }),
                            `Moved ${lesson.name} to ${target?.name ?? 'the new category'}.`,
                          );
                        }}
                      >
                        {categories.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

function AddCategory({ serviceCategories, onAdded }: { serviceCategories: ServiceCategory[]; onAdded: () => void }) {
  const [serviceCategoryId, setServiceCategoryId] = useState(serviceCategories[0]?.id ?? '');
  const [name, setName] = useState('');
  const [restricted, setRestricted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>();

  async function add(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-catalog', { action: 'save_category', name, restricted, service_category_id: serviceCategoryId });
      setStatus({ ok: true, text: `Added ${name.trim()}.` });
      setName('');
      setRestricted(false);
      onAdded();
    } catch (err) {
      setStatus({ ok: false, text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={add} className="border border-white/15 rounded p-4 mt-4 grid gap-3" aria-label="Add category">
      <h3 className="font-medium">Add category</h3>
      <label className="grid gap-1 text-sm">
        <span>In service category</span>
        <select className="border rounded px-3 py-2" value={serviceCategoryId} onChange={(e) => setServiceCategoryId(e.target.value)}>
          {serviceCategories.map((sc) => (
            <option key={sc.id} value={sc.id}>
              {sc.name}
            </option>
          ))}
        </select>
      </label>
      <input
        className={inputClass}
        placeholder="Category name"
        aria-label="New category name"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={restricted} onChange={(e) => setRestricted(e.target.checked)} />
        Restricted — only shown to customers granted access
      </label>
      <StatusLine status={status} />
      <div>
        <Button type="submit" isDisabled={saving || !name.trim() || !serviceCategoryId}>
          {saving ? 'Adding…' : 'Add category'}
        </Button>
      </div>
      {!restricted && (
        <p className="text-xs text-gray-400">A new category isn't on any Buy Now link until you tick it below.</p>
      )}
    </form>
  );
}

function BookingPagesSection({ data, onSaved }: { data: CatalogData; onSaved: () => void }) {
  // Scheduled or not: Buy Now books the one and simply sells the other.
  const open = data.categories.filter((c) => !c.restricted);
  const restricted = data.categories.filter((c) => c.restricted);
  const initial = () => Object.fromEntries(data.booking_pages.map((p) => [p.key, new Set(p.category_ids)]));
  const [chosen, setChosen] = useState<Record<string, Set<string>>>(initial);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>();

  useEffect(() => setChosen(initial()), [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const changed = data.booking_pages.some((p) => {
    const now = chosen[p.key] ?? new Set();
    return now.size !== p.category_ids.length || p.category_ids.some((id) => !now.has(id));
  });

  function toggle(pageKey: string, categoryId: string) {
    setStatus(undefined);
    setChosen((prev) => {
      const next = new Set(prev[pageKey]);
      if (next.has(categoryId)) next.delete(categoryId);
      else next.add(categoryId);
      return { ...prev, [pageKey]: next };
    });
  }

  async function save() {
    setSaving(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-catalog', {
        action: 'save_booking_pages',
        pages: Object.fromEntries(Object.entries(chosen).map(([key, ids]) => [key, [...ids]])),
      });
      setStatus({ ok: true, text: 'Saved!' });
      onSaved();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="pages-heading">
      <h2 id="pages-heading" className="font-medium mb-1">
        Buy Now links
      </h2>
      <p className="text-sm text-gray-400 mb-3">
        Which categories each Buy Now link offers.
        {restricted.length > 0 && (
          <>
            {' '}
            Restricted categories ({restricted.map((c) => c.name).join(', ')}) show on every link, but only to customers
            granted access.
          </>
        )}
      </p>
      <div className="grid gap-3">
        {data.booking_pages.map((page) => {
          const selected = chosen[page.key] ?? new Set<string>();
          return (
            <fieldset key={page.key} className="border border-white/15 rounded p-4">
              <legend className="px-1 font-medium">{page.label}</legend>
              <div className="flex flex-wrap items-start gap-3 mb-2">
                <p className="text-xs text-gray-400">{page.description ?? ''}</p>
                {page.key !== 'menu' && (
                  <button
                    type="button"
                    className="text-xs text-red-400 hover:underline ml-auto"
                    onClick={async () => {
                      if (!window.confirm(`Remove the ${page.label} Buy Now list?`)) return;
                      try {
                        await callAdmin('manage-catalog', { action: 'delete_booking_page', key: page.key });
                        onSaved();
                      } catch (e) {
                        setStatus({ ok: false, text: (e as Error).message });
                      }
                    }}
                  >
                    Remove list
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
                {open.map((category) => (
                  <label key={category.id} className="flex items-center gap-2">
                    <input type="checkbox" checked={selected.has(category.id)} onChange={() => toggle(page.key, category.id)} />
                    {category.name}
                  </label>
                ))}
              </div>
              {open.every((c) => !selected.has(c.id)) && (
                <p className="text-xs text-amber-300 mt-2" role="note">
                  No categories chosen: this Buy Now link offers no services except restricted ones to customers with
                  access.
                </p>
              )}
            </fieldset>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-3 mt-3">
        <Button onClick={save} isDisabled={saving || !changed}>
          {saving ? 'Saving…' : 'Save Buy Now links'}
        </Button>
        <StatusLine status={status} />
      </div>
      <AddBookingPage onAdded={onSaved} />
    </section>
  );
}

// A new Buy Now list, for a Buy Now button on a page being built. Its
// buttons are chosen in the page editor; its lessons here.
function AddBookingPage({ onAdded }: { onAdded: () => void }) {
  const [label, setLabel] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>();

  async function add(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-catalog', { action: 'add_booking_page', label, description });
      setLabel('');
      setDescription('');
      onAdded();
    } catch (err) {
      setStatus({ ok: false, text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={add} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] mt-6 border-t border-white/10 pt-4" aria-label="Add a Buy Now list">
      <input className={inputClass} placeholder="New list, e.g. Summer camp" aria-label="List name" value={label} onChange={(e) => setLabel(e.target.value)} />
      <input
        className={inputClass}
        placeholder="Where its Buy Now buttons are"
        aria-label="Where its buttons are"
        value={description}
        onChange={(e) => setDescription(e.target.value)}
      />
      <Button type="submit" isDisabled={saving || !label.trim()}>
        {saving ? 'Adding…' : '+ Add list'}
      </Button>
      <div className="sm:col-span-3">
        <StatusLine status={status} />
      </div>
    </form>
  );
}
