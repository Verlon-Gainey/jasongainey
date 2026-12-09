import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { Session } from '@supabase/supabase-js';
import { supabase } from '../lib/supabaseClient';
import { SITE_URL } from '../lib/siteUrl';

const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.freebusy',
].join(' ');

// Not linked from the public nav — this is an admin-only utility page,
// reachable directly at /admin/google-connect. A fuller admin panel is a
// future addition; this exists now because the Google Calendar sync/
// freebusy features need a real refresh token on file to do anything.
//
// Admin login here uses Supabase's magic-link email (no password to manage)
// rather than a full login UI — same profiles.role = 'admin' mechanism used
// everywhere else in the app.
export default function AdminGoogleConnect() {
  const [params] = useSearchParams();
  const [session, setSession] = useState<Session | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [magicLinkEmail, setMagicLinkEmail] = useState('');
  const [magicLinkSent, setMagicLinkSent] = useState(false);
  const [coaches, setCoaches] = useState<{ id: string; name: string }[]>([]);
  const [status, setStatus] = useState<string>();

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((_event, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!session) return;
    supabase
      .from('profiles')
      .select('role')
      .eq('id', session.user.id)
      .maybeSingle()
      .then(({ data }) => setIsAdmin(data?.role === 'admin'));
  }, [session]);

  useEffect(() => {
    if (isAdmin) {
      supabase.from('providers_public').select('id, name').then(({ data }) => setCoaches(data ?? []));
    }
  }, [isAdmin]);

  // Handle Google's redirect back with ?code=...&state=<provider_id>
  useEffect(() => {
    const code = params.get('code');
    const coachId = params.get('state');
    if (code && coachId && isAdmin) {
      setStatus('Connecting…');
      supabase.functions
        .invoke('google-oauth-callback', { body: { code, provider_id: coachId } })
        .then(({ error }) => setStatus(error ? `Failed: ${error.message}` : 'Connected!'));
    }
  }, [params, isAdmin]);

  async function sendMagicLink() {
    await supabase.auth.signInWithOtp({ email: magicLinkEmail });
    setMagicLinkSent(true);
  }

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

  if (!session) {
    return (
      <div className="max-w-sm mx-auto px-6 py-16">
        <h1 className="text-xl font-semibold mb-4">Admin Sign In</h1>
        {magicLinkSent ? (
          <p>Check your email for a sign-in link.</p>
        ) : (
          <div className="grid gap-2">
            <input
              className="border rounded px-3 py-2"
              placeholder="Email"
              value={magicLinkEmail}
              onChange={(e) => setMagicLinkEmail(e.target.value)}
            />
            <button className="px-4 py-2 bg-black text-white rounded" onClick={sendMagicLink}>
              Send Sign-In Link
            </button>
          </div>
        )}
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="max-w-sm mx-auto px-6 py-16">
        <p>This account doesn't have admin access.</p>
      </div>
    );
  }

  return (
    <div className="max-w-sm mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-4">Connect Google Calendar</h1>
      {status && <p className="mb-4 text-sm">{status}</p>}
      <div className="grid gap-2">
        {coaches.map((c) => (
          <button
            key={c.id}
            className="border rounded px-4 py-2 text-left"
            onClick={() => connectCoach(c.id)}
          >
            Connect calendars for {c.name}
          </button>
        ))}
      </div>
    </div>
  );
}
