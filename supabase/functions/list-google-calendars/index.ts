// list-google-calendars
//
// After a coach connects via google-oauth-callback, nothing previously
// let anyone choose WHICH of their Google Calendars should be the booking
// calendar vs. the freebusy-only ones — those only ever got set via
// hardcoded seed data. This fetches the coach's real calendar list so the
// frontend can present an actual picker.
//
// Same authorization pattern as google-oauth-callback: a coach can only
// list their own calendars, admin can list any coach's.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { getValidAccessToken } from '../_shared/googleAuth.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const auth = await getAuthContext(req, supabase);
  const url = new URL(req.url);
  const coachId = url.searchParams.get('provider_id');
  if (!coachId) return jsonError('provider_id is required', 400);

  const isAdmin = auth.role === 'admin';
  const isSelf = auth.role === 'provider' && auth.coachId === coachId;
  if (!isAdmin && !isSelf) {
    return jsonError('You can only list your own calendars', 403);
  }

  const { data: coach, error: coachError } = await supabase
    .from('providers')
    .select('google_refresh_token')
    .eq('id', coachId)
    .single();
  if (coachError || !coach?.google_refresh_token) {
    return jsonError('This coach has not connected a Google account yet', 400);
  }

  try {
    const accessToken = await getValidAccessToken(coach.google_refresh_token);
    const response = await fetch('https://www.googleapis.com/calendar/v3/users/me/calendarList', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      return jsonError(`Google Calendar list request failed: ${await response.text()}`, 502);
    }
    const result = await response.json();

    const calendars = (result.items ?? []).map((item: any) => ({
      id: item.id,
      name: item.summary,
      isPrimary: !!item.primary,
    }));

    return jsonSuccess({ calendars });
  } catch (e: any) {
    return jsonError(e.message, 500);
  }
});
