import { createClient, SupabaseClient } from 'npm:@supabase/supabase-js@2';

export interface AuthContext {
  userId: string | null;
  role: 'customer' | 'admin' | 'provider' | null;
  coachId: string | null; // which coach this login IS: always for a coach, optionally for an admin
}

/**
 * Resolves the requester's identity from the Authorization header, if any.
 * Returns { userId: null, role: null, coachId: null } for anonymous/guest
 * requests — most functions (checkout, forms, guest manage-riders lookup)
 * work fine with no auth context at all, so this never throws, just
 * reports what it found.
 */
export async function getAuthContext(req: Request, supabase: SupabaseClient): Promise<AuthContext> {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) return { userId: null, role: null, coachId: null };

  const jwt = authHeader.replace('Bearer ', '');
  const { data: userData, error } = await supabase.auth.getUser(jwt);
  if (error || !userData?.user) return { userId: null, role: null, coachId: null };

  const { data: profile } = await supabase
    .from('profiles')
    .select('role, provider_id')
    .eq('id', userData.user.id)
    .maybeSingle();

  return {
    userId: userData.user.id,
    role: (profile?.role as 'customer' | 'admin' | 'provider') ?? 'customer',
    coachId: profile?.provider_id ?? null,
  };
}
