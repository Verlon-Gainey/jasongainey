// manage-users
//
// Admin-only. Backs the Users & Roles page: every sign-in account with its
// role, last sign-in and, for coaches, which coach record the login belongs
// to — and changing an account's role. An admin may also be a coach: an admin
// login can be linked to a coach record too (optional, where a coach's is
// required).
//
// Guard rails: an admin can't change their own role (so nobody locks
// themselves out), the last admin can't be changed to another role, and a
// coach record has at most one login. Changes are recorded in the audit log.
//
// POST actions:
//   list      — accounts and the coach records a login can be linked to
//   set_role  — { user_id, role, provider_id? }

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { listAuthUsers, loginStatus } from '../_shared/authUsers.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const ROLE_LABELS = { customer: 'Customer', provider: 'Provider', admin: 'Admin' } as const;
type Role = keyof typeof ROLE_LABELS;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const auth = await getAuthContext(req, supabase);
  if (auth.role !== 'admin') return jsonError('Admin access required', 403);

  const body = await req.json();

  if (body.action === 'list') {
    const [users, profilesResult, coachesResult] = await Promise.all([
      listAuthUsers(supabase),
      supabase.from('profiles').select('id, role, name, email, provider_id'),
      supabase.from('providers').select('id, name, organizations(name)').order('name'),
    ]);
    const profiles = new Map((profilesResult.data ?? []).map((p) => [p.id, p]));
    const coaches = (coachesResult.data ?? []) as any[];
    const coachNames = new Map(coaches.map((c) => [c.id, c.name]));

    const rows = users
      .map((u) => {
        const profile = profiles.get(u.id);
        return {
          id: u.id,
          email: u.email ?? profile?.email ?? null,
          name: profile?.name ?? (u.user_metadata?.full_name as string | undefined) ?? null,
          role: (profile?.role ?? 'customer') as Role,
          provider_id: profile?.provider_id ?? null,
          provider_name: profile?.provider_id ? coachNames.get(profile.provider_id) ?? null : null,
          created_at: u.created_at,
          last_sign_in_at: u.last_sign_in_at ?? null,
          login_status: loginStatus(u),
        };
      })
      .sort((a, b) => String(a.email).localeCompare(String(b.email)));

    const loginByCoach = new Map(rows.filter((r) => r.provider_id).map((r) => [r.provider_id, r.id]));
    return jsonSuccess({
      users: rows,
      coaches: coaches.map((c) => ({
        id: c.id,
        name: c.name,
        organization_name: c.organizations?.name ?? null,
        login_user_id: loginByCoach.get(c.id) ?? null,
      })),
      current_user_id: auth.userId,
    });
  }

  if (body.action === 'set_role') {
    const { user_id, role, provider_id } = body as { user_id?: string; role?: string; provider_id?: string | null };
    if (!user_id || !role || !(role in ROLE_LABELS)) return jsonError('user_id and a valid role are required', 400);

    const { data: profile } = await supabase
      .from('profiles')
      .select('id, role, name, email, provider_id')
      .eq('id', user_id)
      .maybeSingle();
    if (!profile) return jsonError('Account not found', 404);
    // Your own coach link is fine to change; your own role isn't.
    if (user_id === auth.userId && role !== profile.role) return jsonError("You can't change your own role.", 400);

    // A coach login must name its coach; an admin login may; a customer can't.
    const newCoachId = role === 'customer' ? null : provider_id || null;
    let newCoachName: string | null = null;
    if (role === 'provider' && !newCoachId) return jsonError('Choose which provider this login belongs to.', 400);
    if (newCoachId) {
      const { data: coach } = await supabase.from('providers').select('id, name').eq('id', newCoachId).maybeSingle();
      if (!coach) return jsonError('Provider not found', 404);
      const { data: otherLogin } = await supabase
        .from('profiles')
        .select('email')
        .eq('provider_id', newCoachId)
        .neq('id', user_id)
        .maybeSingle();
      if (otherLogin) return jsonError(`${coach.name} already has a login (${otherLogin.email}).`, 409);
      newCoachName = coach.name;
    }

    if (profile.role === 'admin' && role !== 'admin') {
      const { count } = await supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('role', 'admin');
      if ((count ?? 0) <= 1) return jsonError("The last admin can't be changed to another role.", 409);
    }

    if (profile.role === role && profile.provider_id === newCoachId) return jsonSuccess({ updated: false });

    const { error } = await supabase.from('profiles').update({ role, provider_id: newCoachId }).eq('id', user_id);
    if (error) return jsonError(error.message, 500);

    let oldCoachName: string | null = null;
    if (profile.provider_id) {
      const { data: oldCoach } = await supabase.from('providers').select('name').eq('id', profile.provider_id).maybeSingle();
      oldCoachName = oldCoach?.name ?? null;
    }
    const describe = (r: string, coachName: string | null) =>
      `${ROLE_LABELS[r as Role] ?? r}${coachName ? ` (${coachName})` : ''}`;

    // Some profiles have no email saved; the sign-in account always does.
    const { data: account } = await supabase.auth.admin.getUserById(user_id);
    const accountEmail = profile.email ?? account?.user?.email ?? null;

    const actor = await getActorProfile(supabase, auth.userId);
    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary: `Role changed for ${accountEmail ?? profile.name ?? 'an account'}`,
      actor_user_id: auth.userId,
      actor_role: auth.role,
      actor_name: actor.name,
      actor_email: actor.email,
      details: {
        area: 'users_roles',
        user_id,
        changes: [{ field: `Role for ${accountEmail ?? profile.name ?? 'account'}`, from: describe(profile.role, oldCoachName), to: describe(role, newCoachName) }],
      },
    });

    return jsonSuccess({ updated: true });
  }

  return jsonError('Unknown action', 400);
});
