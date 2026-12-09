import { supabase } from '../../lib/supabaseClient';
import { Button } from '../ui/button';

// NOT the same Google integration as GoogleConnect.tsx / google-oauth-callback.
// This is customer IDENTITY login via Supabase Auth's built-in Google
// provider — configured in the Supabase Dashboard under Authentication →
// Providers → Google, entirely separate from the manually-built,
// Calendar-scoped OAuth flow coaches use to connect their calendars. Two
// different Google integrations serving two unrelated purposes; don't
// conflate their setup or credentials.
export function GoogleSignInButton({ next }: { next?: string | null }) {
  async function handleGoogleSignIn() {
    const redirectTo = next
      ? `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`
      : `${window.location.origin}/auth/callback`;

    await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo },
    });
  }

  return (
    <Button variant="outline" className="w-full" onClick={handleGoogleSignIn}>
      Continue with Google
    </Button>
  );
}
