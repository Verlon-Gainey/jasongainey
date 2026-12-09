/* eslint-disable react-refresh/only-export-components */
import * as React from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { supabase } from './supabaseClient';

export type Role = 'customer' | 'admin' | 'provider';

/** One organization this login provides for (my_provider_records). */
export interface ProviderRecord {
  provider_id: string;
  organization_id: string | null;
  organization_name: string | null;
  is_current: boolean;
}

interface AuthContextValue {
  user: User | null;
  session: Session | null;
  loading: boolean;
  // Extended from the original {user, session, loading}-only version —
  // role/coachId used to be fetched separately, ad-hoc, in THREE different
  // places (GoogleConnect.tsx, AdminSettings.tsx, and nowhere at all in
  // the main nav, which is why it couldn't show role-aware links before).
  // One fetch, one source of truth, used everywhere now.
  role: Role | null; // null while loading or if signed out
  coachId: string | null; // which coach this login IS: always for a coach, optionally for an admin
  // May manage an organization's pricing, packages and settings (migration
  // 0033): site admins, and org admin coaches. The server checks it again.
  isOrgAdmin: boolean;
  // Every organization this person provides for: a record in each, sharing
  // one login (migration 20261205140616). coachId is the one they're working
  // as now; switching changes it, and every org-scoped page follows.
  providerRecords: ProviderRecord[];
  switchProviderRecord: (providerId: string) => Promise<void>;
}

const AuthContext = React.createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = React.useState<Session | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [role, setRole] = React.useState<Role | null>(null);
  const [coachId, setCoachId] = React.useState<string | null>(null);
  const [isOrgAdmin, setIsOrgAdmin] = React.useState(false);
  const [providerRecords, setProviderRecords] = React.useState<ProviderRecord[]>([]);

  React.useEffect(() => {
    // A session saved in this browser can outlive the server's: signing out
    // everywhere from another device, a password change, or a removed
    // account leaves an access token here that still looks valid until it
    // expires. The site would show Dashboard while every server call refuses
    // it ("Coach or admin access required"). So the saved session is checked
    // with the auth server on load and whenever the tab becomes visible
    // again; if the server no longer knows it, it's signed out here too.
    // A network failure (offline) keeps the session.
    let lastVerified = 0;
    async function verifySession() {
      lastVerified = Date.now();
      const { data } = await supabase.auth.getSession();
      if (!data.session) return null;
      const { error } = await supabase.auth.getUser();
      const rejected =
        !!error && (error.name === 'AuthSessionMissingError' || [401, 403, 404].includes(error.status ?? 0));
      if (rejected) {
        await supabase.auth.signOut({ scope: 'local' });
        return null;
      }
      return data.session;
    }

    // Don't show signed-in links until the saved session is confirmed (or
    // the check takes too long to wait for).
    let settled = false;
    const settle = (value: Session | null) => {
      if (settled) return;
      settled = true;
      setSession(value);
      setLoading(false);
    };
    verifySession().then(settle, () => supabase.auth.getSession().then(({ data }) => settle(data.session)));
    const fallback = window.setTimeout(() => supabase.auth.getSession().then(({ data }) => settle(data.session)), 5000);

    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!settled && session) return; // the first check decides the initial state
      settled = true;
      setSession(session);
      setLoading(false);
    });

    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastVerified > 60_000) verifySession();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      window.clearTimeout(fallback);
      document.removeEventListener('visibilitychange', onVisible);
      data.subscription.unsubscribe();
    };
  }, []);

  // Fetched whenever the signed-in user changes — not on every render,
  // and cleared immediately on sign-out rather than left stale.
  React.useEffect(() => {
    if (!session?.user) {
      setRole(null);
      setCoachId(null);
      setIsOrgAdmin(false);
      setProviderRecords([]);
      return;
    }
    supabase
      .from('profiles')
      .select('role, provider_id')
      .eq('id', session.user.id)
      .maybeSingle()
      .then(async ({ data }) => {
        const nextRole = (data?.role as Role) ?? 'customer';
        const orgAdmin =
          nextRole === 'admin' ||
          (nextRole === 'provider' && (await supabase.rpc('current_provider_is_org_admin')).data === true);
        const records = data?.provider_id ? (await supabase.rpc('my_provider_records')).data : null;
        setProviderRecords((records as ProviderRecord[] | null) ?? []);
        setIsOrgAdmin(orgAdmin);
        setCoachId(data?.provider_id ?? null);
        setRole(nextRole);
      });
  }, [session?.user?.id]);

  // Every page loaded its data for the old organization, so start afresh.
  const switchProviderRecord = React.useCallback(async (providerId: string) => {
    const { error } = await supabase.rpc('switch_provider_record', { p_provider_id: providerId });
    if (error) throw new Error(error.message);
    window.location.reload();
  }, []);

  const value = React.useMemo(
    () => ({ session, user: session?.user ?? null, loading, role, coachId, isOrgAdmin, providerRecords, switchProviderRecord }),
    [session, loading, role, coachId, isOrgAdmin, providerRecords, switchProviderRecord],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => {
  const context = React.useContext(AuthContext);
  // Throws immediately if a component using useAuth() isn't wrapped in
  // AuthProvider — catches a missed-provider mistake right away instead of
  // silently handing back stale defaults that mask the real bug.
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
