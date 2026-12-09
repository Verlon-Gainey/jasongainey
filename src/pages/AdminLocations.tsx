import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '../components/ui/button';
import { callAdmin, inputClass } from '../lib/adminApi';

export interface Location {
  id: string;
  name: string;
  address: string | null;
  latitude: number;
  longitude: number;
  status: 'visible' | 'hidden' | 'disabled';
  // Why this location can't be deleted, if it can't: lessons booked or
  // events held there. Hide or disable those instead.
  blocked_from_deleting?: string | null;
  lesson_count: number;
  provider_count: number;
}

const STATUS_LABELS: Record<Location['status'], string> = {
  visible: 'Visible',
  hidden: 'Hidden',
  disabled: 'Disabled',
};

const BLANK = { name: '', address: '', coordinates: '', status: 'visible' as Location['status'] };
type LocationForm = typeof BLANK;

// One "latitude, longitude" field, the way Google Maps copies a point
// ("47.0379, -123.0632"), split here into the two numbers manage-catalog
// checks. Null when it isn't two comma-separated values.
function splitCoordinates(value: string): { latitude: string; longitude: string } | null {
  const parts = value.split(',').map((p) => p.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { latitude: parts[0], longitude: parts[1] };
}

// Locations: the trail locations lessons happen at. Coordinates set the
// sunset cutoff for lesson times. Locations aren't deleted, since bookings
// and events point at them — hide one to take it out of the booking flow.
// Each location's card also holds what it offers: the lessons taught there
// and the bike types that can be ridden there, saved together. A customer can
// book a lesson at a location only on a bike type allowed there. A bike type
// can also be restricted at a location: still bookable, but the customer is
// told so at checkout and the coach approves each booking. Which coaches
// teach where is set on each coach's page.

// A lesson or a bike type, as a chip on a location's card.
interface Offering {
  id: string;
  name: string;
  location_ids: string[];
  // Bike types only: where it is restricted rather than simply allowed.
  restricted_location_ids?: string[];
  active?: boolean;
}

type BikeAccess = 'allowed' | 'restricted';
export default function AdminLocations() {
  const [locations, setLocations] = useState<Location[]>();
  const [lessons, setLessons] = useState<Offering[]>([]);
  const [bikeTypes, setBikeTypes] = useState<Offering[]>([]);
  const [error, setError] = useState<string>();
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<string | 'new'>();
  const [notice, setNotice] = useState<string>();

  const load = useCallback(async () => {
    try {
      const data = await callAdmin<{
        locations: Location[];
        lessons: (Offering & { scheduled: boolean })[];
        bike_types: Offering[];
      }>('manage-catalog', { action: 'list' });
      setLocations(data.locations);
      // Only scheduled services happen at a location.
      setLessons(data.lessons.filter((l) => l.scheduled));
      setBikeTypes(data.bike_types);
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (locations ?? []).filter((l) => !term || l.name.toLowerCase().includes(term) || l.address?.toLowerCase().includes(term));
  }, [locations, search]);

  const [moving, setMoving] = useState(false);
  const searching = search.trim() !== '';

  // Swaps a location with its neighbour in the full list. Arrows are off
  // while searching, when the neighbour on screen isn't the real one.
  async function move(index: number, direction: -1 | 1) {
    const ids = (locations ?? []).map((l) => l.id);
    const target = index + direction;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    setMoving(true);
    setNotice(undefined);
    try {
      await callAdmin('manage-catalog', { action: 'reorder_locations', location_ids: ids });
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setMoving(false);
    }
  }

  function saved(message: string) {
    setEditing(undefined);
    setNotice(message);
    load();
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-xl font-semibold">Locations</h1>
      </div>
      <p className="text-sm text-gray-400 mb-6">
        Where lessons happen. Coordinates set the sunset cutoff for lesson times. The arrows set the order customers
        see them in when booking. Hide a location to take it out of booking; locations can't be deleted because past
        bookings use them. Under each location, tap the lessons taught there and the bike types that can be ridden
        there, then Save; a lesson can be booked at a location only on a bike type allowed there. A restricted bike
        type is still bookable, but the customer is told so at checkout and the coach approves each booking.
      </p>

      <div className="flex flex-wrap gap-3 mb-4">
        <input
          type="search"
          className={`${inputClass} flex-1 basis-56`}
          placeholder="Search locations"
          aria-label="Search locations"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button onClick={() => { setNotice(undefined); setEditing('new'); }}>+ Add location</Button>
      </div>

      {notice && (
        <p className="text-sm mb-4 border border-green-700/60 bg-green-900/30 rounded px-3 py-2" role="status">
          {notice}
        </p>
      )}
      {error && <p className="text-sm text-red-400 mb-4">Couldn't load locations: {error}</p>}
      {!locations && !error && <p className="text-sm text-gray-400">Loading…</p>}

      {editing === 'new' && <LocationEditor onCancel={() => setEditing(undefined)} onSaved={saved} />}

      <div className="border rounded divide-y divide-white/10">
        {visible.map((location, index) =>
          editing === location.id ? (
            <LocationEditor key={location.id} location={location} onCancel={() => setEditing(undefined)} onSaved={saved} />
          ) : (
            <div key={location.id} className="px-4 py-3 text-sm" aria-label={location.name}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex flex-col gap-1">
                  <button
                    type="button"
                    className="border border-white/20 rounded px-2 py-0.5 disabled:opacity-30"
                    aria-label={`Move ${location.name} up`}
                    title={searching ? 'Clear the search to reorder' : undefined}
                    disabled={moving || searching || index === 0}
                    onClick={() => move(index, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="border border-white/20 rounded px-2 py-0.5 disabled:opacity-30"
                    aria-label={`Move ${location.name} down`}
                    title={searching ? 'Clear the search to reorder' : undefined}
                    disabled={moving || searching || index === visible.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    ↓
                  </button>
                </div>
                <div className="min-w-0">
                  <div className="font-medium">{location.name}</div>
                  <div className="text-gray-400">{location.address || 'No address'}</div>
                  <div className="text-xs text-gray-400">
                    {location.lesson_count} {location.lesson_count === 1 ? 'lesson' : 'lessons'} · {location.provider_count}{' '}
                    {location.provider_count === 1 ? 'provider' : 'providers'} ·{' '}
                    <a
                      href={`https://www.google.com/maps?q=${location.latitude},${location.longitude}`}
                      target="_blank"
                      rel="noreferrer"
                      className="underline hover:text-brand-gold"
                    >
                      Map
                    </a>
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <span className={`rounded px-2 py-0.5 text-xs ${location.status === 'visible' ? 'bg-green-700/80 text-white' : 'bg-white/10'}`}>
                  {STATUS_LABELS[location.status]}
                </span>
                <button type="button" className="text-brand-gold hover:underline" onClick={() => { setNotice(undefined); setEditing(location.id); }}>
                  Edit
                </button>
              </div>
            </div>
            <LocationOfferings
              location={location}
              lessons={lessons}
              bikeTypes={bikeTypes}
              onSaved={(message) => { setNotice(message); load(); }}
            />
            </div>
          ),
        )}
      </div>
    </div>
  );
}

// What one location offers: its lessons and its bike types, as chips that
// toggle on and off, saved together. Chips wrap, so the card stays narrow
// however many lessons there are.
function LocationOfferings({
  location,
  lessons,
  bikeTypes,
  onSaved,
}: {
  location: Location;
  lessons: Offering[];
  bikeTypes: Offering[];
  onSaved: (message: string) => void;
}) {
  const savedLessons = useMemo(
    () => new Set(lessons.filter((l) => l.location_ids.includes(location.id)).map((l) => l.id)),
    [lessons, location.id],
  );
  const savedBikes = useMemo(
    () =>
      new Map<string, BikeAccess>(
        bikeTypes
          .filter((b) => b.location_ids.includes(location.id))
          .map((b) => [b.id, b.restricted_location_ids?.includes(location.id) ? 'restricted' : 'allowed']),
      ),
    [bikeTypes, location.id],
  );
  const [lessonIds, setLessonIds] = useState(savedLessons);
  const [bikeIds, setBikeIds] = useState(savedBikes);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => setLessonIds(savedLessons), [savedLessons]);
  useEffect(() => setBikeIds(savedBikes), [savedBikes]);

  const differs = (a: Set<string>, b: Set<string>) => a.size !== b.size || [...a].some((id) => !b.has(id));
  const bikesDiffer = (a: Map<string, BikeAccess>, b: Map<string, BikeAccess>) =>
    a.size !== b.size || [...a].some(([id, access]) => b.get(id) !== access);
  const dirty = differs(lessonIds, savedLessons) || bikesDiffer(bikeIds, savedBikes);
  // A bike type goes allowed → restricted → not allowed → allowed.
  const cycleBike = (id: string) =>
    setBikeIds((prev) => {
      const next = new Map(prev);
      const access = prev.get(id);
      if (!access) next.set(id, 'allowed');
      else if (access === 'allowed') next.set(id, 'restricted');
      else next.delete(id);
      return next;
    });
  const toggle = (set: (fn: (prev: Set<string>) => Set<string>) => void, id: string) =>
    set((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  async function save() {
    setSaving(true);
    setError(undefined);
    try {
      await callAdmin('manage-catalog', {
        action: 'save_location_offerings',
        location_id: location.id,
        service_ids: [...lessonIds],
        bike_type_ids: [...bikeIds.keys()],
        restricted_bike_type_ids: [...bikeIds].filter(([, access]) => access === 'restricted').map(([id]) => id),
      });
      onSaved(`Saved what ${location.name} offers.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const chips = (label: string, items: Offering[], selected: Set<string>, onToggle: (id: string) => void) => (
    <div className="grid gap-1.5 sm:grid-cols-[6rem_minmax(0,1fr)] sm:items-start">
      <span className="text-xs text-gray-400 sm:pt-1">{label}</span>
      {items.length === 0 ? (
        <span className="text-xs text-gray-400">None set up yet.</span>
      ) : (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={`${label} at ${location.name}`}>
          {items.map((item) => {
            const on = selected.has(item.id);
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={on}
                disabled={saving}
                onClick={() => onToggle(item.id)}
                className={`rounded-full border px-3 py-1 text-xs ${
                  on ? 'border-brand-gold bg-brand-gold text-brand-black' : 'border-white/20 text-gray-300 hover:border-white/50'
                } ${item.active === false ? 'opacity-60' : ''}`}
                title={item.active === false ? 'Inactive lesson' : undefined}
              >
                {on ? '✓ ' : ''}
                {item.name}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );

  return (
    <div className="mt-3 grid gap-2 border-t border-white/10 pt-3">
      {chips('Lessons', lessons, lessonIds, (id) => toggle(setLessonIds, id))}
      <div className="grid gap-1.5 sm:grid-cols-[6rem_minmax(0,1fr)] sm:items-start">
        <span className="text-xs text-gray-400 sm:pt-1">Bike types</span>
        {bikeTypes.length === 0 ? (
          <span className="text-xs text-gray-400">None set up yet.</span>
        ) : (
          <div className="grid gap-1">
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={`Bike types at ${location.name}`}>
              {bikeTypes.map((bike) => {
                const access = bikeIds.get(bike.id);
                const state = access === 'restricted' ? 'restricted' : access ? 'allowed' : 'not allowed';
                return (
                  <button
                    key={bike.id}
                    type="button"
                    disabled={saving}
                    onClick={() => cycleBike(bike.id)}
                    aria-label={`${bike.name}: ${state}. Change.`}
                    className={`rounded-full border px-3 py-1 text-xs ${
                      access === 'allowed'
                        ? 'border-brand-gold bg-brand-gold text-brand-black'
                        : access === 'restricted'
                          ? 'border-amber-400 border-dashed text-amber-300'
                          : 'border-white/20 text-gray-400 line-through hover:border-white/50'
                    }`}
                  >
                    {access === 'allowed' ? '✓ ' : access === 'restricted' ? '⚠ ' : ''}
                    {bike.name}
                    {access === 'restricted' && ' · restricted'}
                  </button>
                );
              })}
            </div>
            <span className="text-xs text-gray-400">
              Tap to change: allowed → restricted (bookable, coach approves each booking) → not allowed.
            </span>
          </div>
        )}
      </div>
      {(dirty || error) && (
        <div className="flex flex-wrap items-center gap-3">
          {dirty && (
            <>
              <Button isDisabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</Button>
              <button
                type="button"
                className="text-xs text-gray-400 hover:text-white"
                onClick={() => { setLessonIds(savedLessons); setBikeIds(savedBikes); }}
              >
                Undo changes
              </button>
            </>
          )}
          {error && <p className="text-xs text-red-400" role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}

function LocationEditor({
  location,
  onCancel,
  onSaved,
}: {
  location?: Location;
  onCancel: () => void;
  onSaved: (message: string) => void;
}) {
  const [form, setForm] = useState<LocationForm>(() =>
    location
      ? {
          name: location.name,
          address: location.address ?? '',
          coordinates: `${location.latitude}, ${location.longitude}`,
          status: location.status,
        }
      : BLANK,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function save(e: FormEvent) {
    e.preventDefault();
    const coordinates = splitCoordinates(form.coordinates);
    if (!coordinates) {
      setError('Enter the coordinates as latitude, longitude — e.g. 47.0379, -123.0632.');
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      const { name, address, status } = form;
      await callAdmin('manage-catalog', { action: 'save_location', location_id: location?.id, name, address, status, ...coordinates });
      onSaved(location ? `Saved ${form.name.trim()}.` : `Added ${form.name.trim()}.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!location) return;
    if (!window.confirm(`Delete ${location.name}? This can't be undone.`)) return;
    setSaving(true);
    setError(undefined);
    try {
      await callAdmin('manage-catalog', { action: 'delete_location', location_id: location.id });
      onSaved(`Deleted ${location.name}.`);
    } catch (err) {
      setError((err as Error).message);
      setSaving(false);
    }
  }

  const set = (field: keyof LocationForm) => (e: { target: { value: string } }) => setForm({ ...form, [field]: e.target.value });

  return (
    <form onSubmit={save} className="grid gap-3 p-4 border-l-2 border-brand-gold bg-white/5" aria-label={location ? `Edit ${location.name}` : 'Add location'}>
      <h2 className="font-medium">{location ? `Edit ${location.name}` : 'Add location'}</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">
          <span>Name</span>
          <input className={inputClass} value={form.name} onChange={set('name')} />
        </label>
        <label className="grid gap-1 text-sm">
          <span>Status</span>
          <select className="border rounded px-3 py-2" value={form.status} onChange={set('status')}>
            <option value="visible">Visible — offered for booking</option>
            <option value="hidden">Hidden — not offered for booking</option>
            <option value="disabled">Disabled — retired</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm sm:col-span-2">
          <span>Address</span>
          <input className={inputClass} value={form.address} onChange={set('address')} />
        </label>
        <label className="grid gap-1 text-sm sm:col-span-2">
          <span>Coordinates (latitude, longitude)</span>
          <input
            className={inputClass}
            value={form.coordinates}
            onChange={set('coordinates')}
            placeholder="e.g. 47.0379, -123.0632"
            aria-describedby="location-coordinates-hint"
          />
          <span id="location-coordinates-hint" className="text-xs text-gray-400">
            Paste from Google Maps: right-click the spot and click the coordinates to copy them.
          </span>
        </label>
      </div>
      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" isDisabled={saving}>
          {saving ? 'Saving…' : location ? 'Save location' : 'Add location'}
        </Button>
        <button type="button" className="text-sm text-gray-400 hover:text-white" onClick={onCancel}>
          Cancel
        </button>
        {location &&
          (location.blocked_from_deleting ? (
            <span className="text-xs text-gray-400">
              {location.blocked_from_deleting} Hide or disable it instead.
            </span>
          ) : (
            <button
              type="button"
              className="text-sm text-red-400 hover:underline disabled:opacity-50"
              disabled={saving}
              onClick={remove}
            >
              Delete location
            </button>
          ))}
      </div>
    </form>
  );
}
