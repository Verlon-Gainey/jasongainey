import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { callAdmin, inputClass } from '../lib/adminApi';

export interface BikeType {
  id: string;
  name: string;
  sort_order: number;
  // Where it can be ridden: set on each location's card on Locations.
  location_ids: string[];
  // Why it can't be deleted, if it can't: lessons have been booked on it.
  blocked_from_deleting: string | null;
}

// The bike types customers choose between, in the order the booking page
// lists them. Where each can be ridden is set on Locations. One that has been
// booked can't be deleted; take it off every location instead and it stops
// being offered.
export default function AdminBikeTypes() {
  const [bikeTypes, setBikeTypes] = useState<BikeType[]>();
  const [loadError, setLoadError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [newName, setNewName] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; name: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      const data = await callAdmin<{ bike_types: BikeType[] }>('manage-catalog', { action: 'list' });
      setBikeTypes(data.bike_types);
      setLoadError(undefined);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function run(body: Record<string, unknown>, message: string) {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await callAdmin('manage-catalog', body);
      setNotice(message);
      await load();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add(e: FormEvent) {
    e.preventDefault();
    const name = newName.trim();
    if (name && (await run({ action: 'save_bike_type', name }, `Added ${name}.`))) setNewName('');
  }

  async function rename(e: FormEvent) {
    e.preventDefault();
    if (!renaming) return;
    const name = renaming.name.trim();
    if (await run({ action: 'save_bike_type', bike_type_id: renaming.id, name }, `Saved ${name}.`)) setRenaming(undefined);
  }

  function move(index: number, direction: -1 | 1) {
    const ids = (bikeTypes ?? []).map((b) => b.id);
    const target = index + direction;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    run({ action: 'reorder_bike_types', bike_type_ids: ids }, 'Bike types reordered.');
  }

  function remove(bike: BikeType) {
    if (!window.confirm(`Delete ${bike.name}? This can't be undone.`)) return;
    run({ action: 'delete_bike_type', bike_type_id: bike.id }, `Deleted ${bike.name}.`);
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Bike Types</h1>
      <p className="text-sm text-gray-400 mb-6">
        Customers choose one beside the lesson when booking. Where each can be ridden is set on{' '}
        <Link to="/admin/locations" className="text-brand-gold hover:underline">Locations</Link>, beside each location's
        lessons.
      </p>
      {notice && (
        <p className="text-sm mb-4 border border-green-700/60 bg-green-900/30 rounded px-3 py-2" role="status">
          {notice}
        </p>
      )}
      {loadError && <p className="text-sm text-red-400 mb-4">Couldn't load bike types: {loadError}</p>}
      {!bikeTypes && !loadError && <p className="text-sm text-gray-400">Loading…</p>}

      <ul className="grid gap-2 mb-4">
        {(bikeTypes ?? []).map((bike, index) => (
          <li key={bike.id} className="border rounded px-4 py-2 text-sm flex flex-wrap items-center justify-between gap-3">
            {renaming?.id === bike.id ? (
              <form onSubmit={rename} className="flex flex-wrap items-center gap-2">
                <input
                  className={inputClass}
                  aria-label="Bike type name"
                  value={renaming.name}
                  onChange={(e) => setRenaming({ id: bike.id, name: e.target.value })}
                  autoFocus
                />
                <Button type="submit" isDisabled={busy || !renaming.name.trim()}>Save</Button>
                <button type="button" className="text-gray-400 hover:text-white" onClick={() => setRenaming(undefined)}>
                  Cancel
                </button>
              </form>
            ) : (
              <span>
                <span className="font-medium">{bike.name}</span>
                <span className="text-gray-400">
                  {' '}· at {bike.location_ids.length} {bike.location_ids.length === 1 ? 'location' : 'locations'}
                </span>
              </span>
            )}
            <span className="flex items-center gap-3">
              <button type="button" aria-label={`Move ${bike.name} up`} className="text-gray-400 hover:text-white disabled:opacity-30" disabled={busy || index === 0} onClick={() => move(index, -1)}>
                ↑
              </button>
              <button type="button" aria-label={`Move ${bike.name} down`} className="text-gray-400 hover:text-white disabled:opacity-30" disabled={busy || index === (bikeTypes?.length ?? 0) - 1} onClick={() => move(index, 1)}>
                ↓
              </button>
              <button type="button" className="text-brand-gold hover:underline" onClick={() => setRenaming({ id: bike.id, name: bike.name })}>
                Rename
              </button>
              {bike.blocked_from_deleting ? (
                <span className="text-xs text-gray-400" title={bike.blocked_from_deleting}>Booked — can't delete</span>
              ) : (
                <button type="button" className="text-red-400 hover:underline disabled:opacity-50" disabled={busy} onClick={() => remove(bike)}>
                  Delete
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>
      <form onSubmit={add} className="flex flex-wrap items-center gap-2">
        <input className={inputClass} aria-label="New bike type" placeholder="New bike type" value={newName} onChange={(e) => setNewName(e.target.value)} />
        <Button type="submit" isDisabled={busy || !newName.trim()}>+ Add bike type</Button>
      </form>
      {error && <p className="text-sm text-red-400 mt-2" role="alert">{error}</p>}
    </div>
  );
}
