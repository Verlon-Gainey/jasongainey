import { useEffect, useState } from 'react';
import { callAdmin } from './adminApi';
import { useAuth } from './authContext';

// What the signed-in staff member's dashboard is about (get-dashboard's
// offerings): whether any active provider in scope provides a scheduled
// service (lessons), and whether there are events. Lesson-focused parts of the
// dashboard — its menu links, upcoming lessons, lesson counts — are shown only
// when there are lessons; riders' forms parts when there are lessons or events.
// A site admin's scope is every organization, or the one asked about; a
// provider's is always their own.
export interface DashboardOfferings {
  lessons: boolean;
  events: boolean;
}

// One request per signed-in staff member and organization per page load: the
// sidebar and the pages both ask. The key changes on sign-out or a switch of
// provider record, so a stale answer is never reused.

const cache = new Map<string, Promise<DashboardOfferings | undefined>>();

function fetchOfferings(key: string, organizationId: string): Promise<DashboardOfferings | undefined> {
  const cacheKey = `${key}|${organizationId}`;
  if (!cache.has(cacheKey)) {
    cache.set(
      cacheKey,
      callAdmin<{ offerings: DashboardOfferings }>('get-dashboard', {
        action: 'scope',
        ...(organizationId ? { organization_id: organizationId } : {}),
      }).then(
        (data) => data.offerings,
        () => undefined,
      ),
    );
  }
  return cache.get(cacheKey)!;
}

/**
 * Undefined until known, or if it can't be found out: callers then show
 * everything rather than hide something a lesson business needs.
 * `key` changes whenever the answer could (who is signed in, which provider
 * record they're working as); null skips the request (not staff).
 * `organizationId` narrows a site admin's question to one organization.
 */
export function useDashboardOfferings(key: string | null, organizationId = ''): DashboardOfferings | undefined {
  const [offerings, setOfferings] = useState<DashboardOfferings>();

  useEffect(() => {
    setOfferings(undefined);
    if (!key) return;
    let active = true;
    fetchOfferings(key, organizationId).then((value) => {
      if (active) setOfferings(value);
    });
    return () => {
      active = false;
    };
  }, [key, organizationId]);

  return offerings;
}

/** What the signed-in staff member's view offers: every organization for a
 * site admin (or `organizationId`), their own for a provider. Undefined for
 * anyone else, and until known. */
export function useStaffOfferings(organizationId = ''): DashboardOfferings | undefined {
  const { role, user, coachId } = useAuth();
  const staff = role === 'admin' || role === 'provider';
  return useDashboardOfferings(staff && user ? `${user.id}:${coachId ?? ''}` : null, organizationId);
}
