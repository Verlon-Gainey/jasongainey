// set-coach-calendars
//
// Saves the actual selections made from list-google-calendars' picker:
// which calendar is the primary (booking) calendar, and which others are
// checked for freebusy conflicts only. Same authorization pattern as
// google-oauth-callback / list-google-calendars — a coach can only set
// their own, admin can set any coach's.
//
// Each save that changes the selection is recorded in the admin audit log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { ConfigChange, getActorProfile, recordAuditEvent } from '../_shared/audit.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

interface SetCalendarsRequest {
  provider_id: string;
  google_calendar_id: string; // the chosen primary/booking calendar
  google_calendar_ids_freebusy: string[]; // the chosen additional freebusy-only calendars
}

const sameIds = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((id, i) => id === [...b].sort()[i]);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const auth = await getAuthContext(req, supabase);
  const body: SetCalendarsRequest = await req.json();

  if (!body.provider_id || !body.google_calendar_id) {
    return jsonError('provider_id and google_calendar_id are required', 400);
  }

  const isAdmin = auth.role === 'admin';
  const isSelf = auth.role === 'provider' && auth.coachId === body.provider_id;
  if (!isAdmin && !isSelf) {
    return jsonError('You can only configure your own calendars', 403);
  }

  // The primary calendar's own busy state doesn't need to also appear in
  // the freebusy list — bookings on it are already tracked directly via
  // this app's own `bookings` table, and re-including it here would just
  // mean checking it against itself.
  const freebusyIds = (body.google_calendar_ids_freebusy ?? []).filter(
    (id) => id !== body.google_calendar_id,
  );

  const { data: before } = await supabase
    .from('providers')
    .select('name, google_calendar_id, google_calendar_ids_freebusy')
    .eq('id', body.provider_id)
    .single();

  const { error } = await supabase
    .from('providers')
    .update({
      google_calendar_id: body.google_calendar_id,
      google_calendar_ids_freebusy: freebusyIds,
    })
    .eq('id', body.provider_id);
  if (error) return jsonError(error.message, 500);

  const changes: ConfigChange[] = [];
  if (before?.google_calendar_id !== body.google_calendar_id) {
    changes.push({ field: 'Booking calendar', from: before?.google_calendar_id ?? null, to: body.google_calendar_id });
  }
  const previousFreebusy: string[] = before?.google_calendar_ids_freebusy ?? [];
  if (!sameIds(previousFreebusy, freebusyIds)) {
    changes.push({ field: 'Calendars checked for conflicts', from: previousFreebusy, to: freebusyIds });
  }

  if (changes.length > 0) {
    const actor = await getActorProfile(supabase, auth.userId);
    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary: `Calendar selection updated for ${before?.name ?? 'provider'}`,
      actor_user_id: auth.userId,
      actor_role: auth.role,
      actor_name: actor.name,
      actor_email: actor.email,
      details: {
        area: 'calendar_selection',
        provider_id: body.provider_id,
        provider_name: before?.name ?? null,
        changes,
      },
    });
  }

  return jsonSuccess({ saved: true });
});
