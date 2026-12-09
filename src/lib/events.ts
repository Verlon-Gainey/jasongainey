import { useEffect, useState } from 'react';
import { supabase } from './supabaseClient';

// Whether there is any event to show. RLS already limits a public read to
// open/sold_out events, so this count is exactly what the Events page would
// list — when it's zero the page is empty and the menu item is dropped.
// Cached at module level because both the desktop header and the mobile menu
// ask, and one count per page load is enough.
let pending: Promise<boolean> | undefined;

function fetchHasEvents(): Promise<boolean> {
  pending ??= Promise.resolve(
    supabase.from('events').select('id', { count: 'exact', head: true }),
  ).then(
    ({ count, error }) => !error && (count ?? 0) > 0,
    () => false,
  );
  return pending;
}

/**
 * Undefined until the count comes back, so callers can leave the Events item
 * out rather than show one that may vanish a moment later.
 */
export function useHasEvents(): boolean | undefined {
  const [hasEvents, setHasEvents] = useState<boolean>();

  useEffect(() => {
    let active = true;
    fetchHasEvents().then((value) => {
      if (active) setHasEvents(value);
    });
    return () => {
      active = false;
    };
  }, []);

  return hasEvents;
}
