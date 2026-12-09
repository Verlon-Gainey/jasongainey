// google-oauth-callback
//
// Completes the OAuth flow connecting a coach's Google account — either
// self-service (a coach connecting THEIR OWN calendar, matching how the
// original Amelia-based site worked: each provider logged in and
// connected their own account) or admin-assisted (an admin connecting on
// behalf of a coach who isn't comfortable doing the OAuth flow
// themselves). Either way, Google redirects back here with a `code` after
// consent, which gets exchanged for a refresh token and stored on the
// coach's row.
//
// Authorization: a coach can ONLY ever connect their own calendar
// (profiles.provider_id must match the provider_id in the request) — this is a
// real security boundary, not just a UI nicety, so it's enforced here
// server-side. Admin bypasses that restriction and can connect any coach.
//
// Each successful connection is recorded in the admin audit log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { exchangeCodeForRefreshToken } from '../_shared/googleAuth.ts';
import { getSiteUrl } from '../_shared/siteUrl.ts';
import { getActorProfile, recordAuditEvent } from '../_shared/audit.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

// Must exactly match the redirect URI the frontend sent to Google (and the
// one registered in Google Cloud). An explicit GOOGLE_OAUTH_REDIRECT_URI
// wins; otherwise it's derived from SITE_URL, the same way the frontend
// derives it from VITE_SITE_URL.
function getRedirectUri() {
  return Deno.env.get('GOOGLE_OAUTH_REDIRECT_URI')?.trim() || `${getSiteUrl()}/google-connect`;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const auth = await getAuthContext(req, supabase);
  const { code, provider_id } = await req.json();
  if (!code || !provider_id) return jsonError('code and provider_id are required', 400);

  const isAdmin = auth.role === 'admin';
  const isSelf = auth.role === 'provider' && auth.coachId === provider_id;
  if (!isAdmin && !isSelf) {
    return jsonError('You can only connect your own calendar', 403);
  }

  try {
    const refreshToken = await exchangeCodeForRefreshToken(code, getRedirectUri());
    const { data: coach, error } = await supabase
      .from('providers')
      .update({ google_refresh_token: refreshToken })
      .eq('id', provider_id)
      .select('name')
      .single();
    if (error) return jsonError(error.message, 500);

    const actor = await getActorProfile(supabase, auth.userId);
    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary: `Google Calendar account connected for ${coach?.name ?? 'provider'}`,
      actor_user_id: auth.userId,
      actor_role: auth.role,
      actor_name: actor.name,
      actor_email: actor.email,
      details: {
        area: 'calendar_connection',
        provider_id,
        provider_name: coach?.name ?? null,
        changes: [{ field: 'Google Calendar account', from: null, to: 'Connected' }],
      },
    });

    return jsonSuccess({ connected: true });
  } catch (e: any) {
    return jsonError(e.message, 500);
  }
});
