import { useEffect, useState } from 'react';
import { callAdmin } from './adminApi';

// What the signed-in staff member's dashboard is about (get-dashboard's
// offerings): whether any active provider in scope provides a scheduled
// service (lessons), and whether there are events. Lesson-focused parts of the
// dashboard — its menu links, upcoming lessons, lesson counts — are shown only
// when there are lessons; riders' forms parts when there are lessons or events.
// A site admin's scope is every organization; a provider's is their own.
export interface DashboardOfferings {
  lessons: boolean;
  events: boolean;
}

// One request per signed-in staff member per page load: the sidebar and the
// dashboard home both ask. Cleared on sign-out or a switch of provider record.
let pending: { key: string; promise: Promise<DashboardOfferings | undefined> } | undefined;

function fetchOfferings(key: string): Promise<DashboardOfferings | undefined> {
  if (pending?.key !== key) {
    pending = {
      key,
      promise: callAdmin<{ offerings: DashboardOfferings }>('get-dashboard', { action: 'scope' }).then(
        (data) => data.offerings,
        () => undefined,
      ),
    };
  }
  return pending.promise;
}

/**
 * Undefined until known, or if it can't be found out: callers then show
 * everything rather than hide something a lesson business needs.
 * `key` changes whenever the answer could (who is signed in, which provider
 * record they're working as); null skips the request (not staff).
 */
export function useDashboardOfferings(key: string | null): DashboardOfferings | undefined {
  const [offerings, setOfferings] = useState<DashboardOfferings>();

  useEffect(() => {
    setOfferings(undefined);
    if (!key) return;
    let active = true;
    fetchOfferings(key).then((value) => {
      if (active) setOfferings(value);
    });
    return () => {
      active = false;
    };
  }, [key]);

  return offerings;
}
