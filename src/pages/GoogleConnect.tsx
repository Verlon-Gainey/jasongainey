import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { useAuth } from '../lib/authContext';
import { getFunctionErrorMessage } from '../lib/functionError';
import { SITE_URL } from '../lib/siteUrl';

// calendar.calendarlist.readonly added after the fact — CalendarList.list
// (used by list-google-calendars to populate the picker) needs one of
// calendar.readonly / calendar / calendar.calendarlist /
// calendar.calendarlist.readonly, and the original two scopes here never
// covered it. Anyone who connected before this was added needs to
// RECONNECT — Google scopes are locked to what was granted at consent
// time, so an existing refresh token from before this fix genuinely
// doesn't have permission to list calendars, no matter how many times
// "Choose calendars" is retried.
const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
].join(' ');

interface GoogleCalendarOption {
  id: string;
  name: string;
  isPrimary: boolean;
}

// Not linked from the public nav (though now also reachable via the
// role-aware "Admin"/"Coach" nav menu — see App.tsx) — sign-in and the
// admin-or-own-coach access check are both handled by the RequireRole
// guard wrapping this route now, not duplicated here. A coach can connect
// THEIR OWN calendar directly (matching how the original Amelia-based
// site worked), or admin can connect on behalf of any coach.
//
// After a successful OAuth connection, this fetches the coach's real
// Google Calendar list (list-google-calendars) and lets them choose which
// one is the primary booking calendar vs. which others are freebusy-only
// (set-coach-calendars) — previously those only ever got set via
// hardcoded seed data, with no way to actually choose them.
export default function GoogleConnect() {
  const [params] = useSearchParams();
  const { role, coachId: ownCoachId } = useAuth();
  const [coaches, setCoaches] = useState<{ id: string; name: string }[]>([]);
  const [status, setStatus] = useState<string>();

  // Calendar picker state, shown once a coach is connected
  const [pickerCoachId, setPickerCoachId] = useState<string | null>(null);
  const [calendarOptions, setCalendarOptions] = useState<GoogleCalendarOption[] | null>(null);
  const [calendarError, setCalendarError] = useState<string>();
  const [selectedPrimary, setSelectedPrimary] = useState<string>('');
  const [selectedFreebusy, setSelectedFreebusy] = useState<Set<string>>(new Set());
  const [saveStatus, setSaveStatus] = useState<string>();

  // Admin sees every coach to choose from; a coach-role account only ever
  // sees their own row — enforced here in the UI for a sane experience,
  // and again server-side in every function below as the real boundary.
  useEffect(() => {
    if (role === 'admin') {
      supabase.from('providers_public').select('id, name').then(({ data }) => setCoaches(data ?? []));
    } else if (role === 'provider' && ownCoachId) {
      supabase
        .from('providers_public')
        .select('id, name')
        .eq('id', ownCoachId)
        .then(({ data }) => setCoaches(data ?? []));
    }
  }, [role, ownCoachId]);

  async function loadCalendarOptions(coachId: string) {
    setCalendarError(undefined);
    setCalendarOptions(null);
    const { data, error } = await supabase.functions.invoke(
      `list-google-calendars?provider_id=${coachId}`,
      { method: 'GET' },
    );
    if (error) {
      setCalendarError(await getFunctionErrorMessage(error));
      return;
    }
    const options: GoogleCalendarOption[] = data.calendars ?? [];
    setCalendarOptions(options);
    const primaryOption = options.find((c) => c.isPrimary);
    if (primaryOption) setSelectedPrimary(primaryOption.id);
  }

  // Handle Google's redirect back with ?code=...&state=<provider_id>
  useEffect(() => {
    const code = params.get('code');
    const coachId = params.get('state');
    if (code && coachId && role) {
      setStatus('Connecting…');
      supabase.functions
        .invoke('google-oauth-callback', { body: { code, provider_id: coachId } })
        .then(async ({ error }) => {
          if (error) {
            setStatus(`Failed: ${await getFunctionErrorMessage(error)}`);
            return;
          }
          setStatus('Connected!');
          setPickerCoachId(coachId);
          loadCalendarOptions(coachId);
        });
    }
  }, [params, role]);

  function connectCoach(coachId: string) {
    // Must exactly match the redirect URI google-oauth-callback uses and the
    // one registered in Google Cloud. Explicit env var wins; otherwise it's
    // derived from the site URL.
    const redirectUri = import.meta.env.VITE_GOOGLE_OAUTH_REDIRECT_URI || `${SITE_URL}/google-connect`;
    const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', GOOGLE_SCOPES);
    url.searchParams.set('access_type', 'offline'); // required to get a refresh token
    url.searchParams.set('prompt', 'consent'); // required to get a refresh token on repeat connects
    url.searchParams.set('state', coachId);
    window.location.href = url.toString();
  }

  // Lets someone reopen the picker for a coach who's already connected,
  // without going through OAuth again.
  function openPickerFor(coachId: string) {
    setPickerCoachId(coachId);
    setSaveStatus(undefined);
    loadCalendarOptions(coachId);
  }

  function toggleFreebusy(calendarId: string) {
    setSelectedFreebusy((prev) => {
      const next = new Set(prev);
      if (next.has(calendarId)) next.delete(calendarId);
      else next.add(calendarId);
      return next;
    });
  }

  async function saveCalendarSelection() {
    if (!pickerCoachId || !selectedPrimary) return;
    setSaveStatus('Saving…');
    const { error } = await supabase.functions.invoke('set-coach-calendars', {
      body: {
        provider_id: pickerCoachId,
        google_calendar_id: selectedPrimary,
        google_calendar_ids_freebusy: Array.from(selectedFreebusy),
      },
    });
    setSaveStatus(error ? `Failed: ${await getFunctionErrorMessage(error)}` : 'Saved!');
  }

  return (
    <div className="max-w-md mx-auto px-6 py-16">
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-xl font-semibold">Connect Google Calendar</h1>
      </div>
      {status && <p className="mb-4 text-sm">{status}</p>}
      <div className="grid gap-2 mb-6">
        {coaches.map((c) => (
          <div key={c.id} className="flex gap-2">
            <button
              className="flex-1 border rounded px-4 py-2 text-left"
              onClick={() => connectCoach(c.id)}
            >
              Connect calendars for {c.name}
            </button>
            <button
              className="border rounded px-3 py-2 text-sm text-gray-500"
              onClick={() => openPickerFor(c.id)}
            >
              Choose calendars
            </button>
          </div>
        ))}
        {coaches.length === 0 && (
          <p className="text-sm text-gray-500">
            No coach is linked to this account yet — ask an admin to link it.
          </p>
        )}
      </div>

      {pickerCoachId && (
        <div className="border rounded p-4">
          <h2 className="font-medium mb-3">Choose calendars</h2>

          {calendarError && (
            <p className="text-sm text-red-600 mb-2">
              {calendarError} — if this coach hasn't connected yet, click "Connect calendars"
              above first.
            </p>
          )}

          {!calendarOptions && !calendarError && (
            <p className="text-sm text-gray-500">Loading calendars…</p>
          )}

          {calendarOptions && (
            <>
              <p className="text-sm font-medium mb-1">Primary (booking) calendar</p>
              <p className="text-xs text-gray-500 mb-2">
                Bookings get created as events on this calendar.
              </p>
              <div className="grid gap-1 mb-4">
                {calendarOptions.map((cal) => (
                  <label key={cal.id} className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="primary-calendar"
                      checked={selectedPrimary === cal.id}
                      onChange={() => setSelectedPrimary(cal.id)}
                    />
                    {cal.name}
                    {cal.isPrimary && <span className="text-xs text-gray-400">(Google default)</span>}
                  </label>
                ))}
              </div>

              <p className="text-sm font-medium mb-1">Additional calendars for free/busy</p>
              <p className="text-xs text-gray-500 mb-2">
                Checked for conflicts only — nothing ever gets written to these (e.g. a personal
                or another business calendar). The booking calendar above is always checked too:
                anything on it other than booked lessons blocks those times.
              </p>
              <div className="grid gap-1 mb-4">
                {calendarOptions
                  .filter((cal) => cal.id !== selectedPrimary)
                  .map((cal) => (
                    <label key={cal.id} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={selectedFreebusy.has(cal.id)}
                        onChange={() => toggleFreebusy(cal.id)}
                      />
                      {cal.name}
                    </label>
                  ))}
              </div>

              {saveStatus && <p className="text-sm mb-2">{saveStatus}</p>}
              <button
                className="px-4 py-2 bg-black text-white rounded disabled:opacity-50"
                disabled={!selectedPrimary}
                onClick={saveCalendarSelection}
              >
                Save Calendar Settings
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
