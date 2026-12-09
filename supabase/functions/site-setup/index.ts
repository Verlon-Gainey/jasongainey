// site-setup
//
// First run of a new installation (migration default_site): the first person
// to sign in becomes the site admin, and the site admin makes the default
// pages and menus.
//
// POST actions:
//   status              — { has_admin, has_pages, is_admin }: what is left to
//                         do. Anybody may ask.
//   claim_admin         — the signed-in caller becomes the site admin, only
//                         while the installation has none
//   create_default_site — site admins only, only while there are no pages:
//                         Home, About Us, Required Forms, Book Now, the
//                         policies, a page per coach, and the menus
//
// Both changes are recorded in the admin audit log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { getActorProfile, recordAuditEvent } from '../_shared/audit.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const auth = await getAuthContext(req, supabase);
  const body = await req.json().catch(() => ({}));

  const audit = async (summary: string, role: 'admin', details: Record<string, unknown>) => {
    const actor = await getActorProfile(supabase, auth.userId);
    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary,
      actor_user_id: auth.userId,
      actor_role: role,
      actor_name: actor.name,
      actor_email: actor.email,
      details: { area: 'site_setup', ...details },
    });
  };

  if (body.action === 'status') {
    const [{ count: admins }, { count: pages }] = await Promise.all([
      supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('role', 'admin'),
      supabase.from('pages').select('id', { count: 'exact', head: true }),
    ]);
    return jsonSuccess({ has_admin: (admins ?? 0) > 0, has_pages: (pages ?? 0) > 0, is_admin: auth.role === 'admin' });
  }

  if (body.action === 'claim_admin') {
    if (!auth.userId) return jsonError('Sign in first.', 401);
    const { data: claimed, error } = await supabase.rpc('claim_first_admin', { p_user: auth.userId });
    if (error) return jsonError(error.message, 500);
    if (!claimed) return jsonError('This site already has an admin. Ask them to give you access on Users & Roles.', 409);
    await audit('First site admin set up', 'admin', { changes: [{ field: 'Site admin', from: null, to: auth.userId }] });
    return jsonSuccess({ claimed: true });
  }

  if (body.action === 'create_default_site') {
    if (auth.role !== 'admin') return jsonError('Site admin access required', 403);
    const { error } = await supabase.rpc('create_default_site', { p_user: auth.userId });
    if (error) return jsonError(error.message, error.code === '22023' ? 409 : 500);
    await audit('Default site pages and menus created', 'admin', { changes: [{ field: 'Pages', from: null, to: 'The default site' }] });
    return jsonSuccess({ created: true });
  }

  return jsonError('Unknown action', 400);
});
