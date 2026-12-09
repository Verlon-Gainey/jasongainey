import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { Button } from '../components/ui/button';
import { GoogleSignInButton } from '../components/auth/GoogleSignInButton';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';

type Mode = 'password' | 'magic-link';

// Both password and magic-link sign-in live on this one page now — used
// to be split across three places (this page for customers, plus
// separate ad-hoc magic-link forms duplicated on GoogleConnect.tsx and
// AdminSettings.tsx). Anyone — customer, coach, or admin — can pick
// whichever they prefer; role is resolved after sign-in via useAuth(),
// not by which form was used to get there.
export default function Login() {
  const [mode, setMode] = useState<Mode>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [magicLinkSent, setMagicLinkSent] = useState(false);
  const [params] = useSearchParams();
  const next = params.get('next');

  async function handlePasswordLogin(e: React.FormEvent) {
    e.preventDefault();
    setIsLoading(true);
    setError(null);

    try {
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      // RedirectIfAuthenticated (around this page) moves on once signed in:
      // to ?next=, or to the Admin or Coach dashboard or home page by role.
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setIsLoading(false);
    }
  }

  async function handleMagicLink(e: React.FormEvent) {
    e.preventDefault();
    setIsLoading(true);
    setError(null);

    try {
      const redirectTo = next
        ? `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`
        : `${window.location.origin}/auth/callback`;
      const { error } = await supabase.auth.signInWithOtp({ email, options: { emailRedirectTo: redirectTo } });
      if (error) throw error;
      setMagicLinkSent(true);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <div className="flex min-h-[70vh] items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <Card>
          <CardHeader>
            <CardTitle>Sign in</CardTitle>
            <CardDescription>
              {mode === 'password'
                ? 'Enter your email below to sign in to your account'
                : "We'll email you a link to sign in — no password needed"}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {magicLinkSent ? (
              <p className="text-sm text-brand-cream-muted">
                Check your email for a sign-in link.
              </p>
            ) : mode === 'password' ? (
              <form onSubmit={handlePasswordLogin}>
                <div className="flex flex-col gap-6">
                  <div className="grid gap-2">
                    <Label htmlFor="email">Email</Label>
                    <Input
                      id="email"
                      type="email"
                      placeholder="m@example.com"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </div>
                  <div className="grid gap-2">
                    <div className="flex items-center">
                      <Label htmlFor="password">Password</Label>
                      <Link
                        to="/forgot-password"
                        className="ml-auto text-sm underline text-brand-cream-muted hover:text-brand-gold"
                      >
                        Forgot your password?
                      </Link>
                    </div>
                    <Input
                      id="password"
                      type="password"
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </div>
                  {error && <p className="text-sm text-red-500">{error}</p>}
                  <Button type="submit" className="w-full" isDisabled={isLoading}>
                    {isLoading ? 'Signing in…' : 'Sign in'}
                  </Button>
                  <div className="flex items-center gap-2 text-xs text-brand-gray before:h-px before:flex-1 before:bg-white/20 after:h-px after:flex-1 after:bg-white/20">
                    or
                  </div>
                  <GoogleSignInButton next={next} />
                  <button
                    type="button"
                    className="text-sm text-center underline text-brand-cream-muted"
                    onClick={() => setMode('magic-link')}
                  >
                    Sign in with a magic link instead
                  </button>
                </div>
                <div className="mt-4 text-center text-sm text-brand-cream-muted">
                  Don't have an account?{' '}
                  <Link to="/sign-up" className="underline text-brand-gold">
                    Sign up
                  </Link>
                </div>
              </form>
            ) : (
              <form onSubmit={handleMagicLink}>
                <div className="flex flex-col gap-6">
                  <div className="grid gap-2">
                    <Label htmlFor="magic-link-email">Email</Label>
                    <Input
                      id="magic-link-email"
                      type="email"
                      placeholder="m@example.com"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </div>
                  {error && <p className="text-sm text-red-500">{error}</p>}
                  <Button type="submit" className="w-full" isDisabled={isLoading}>
                    {isLoading ? 'Sending…' : 'Send Sign-In Link'}
                  </Button>
                  <button
                    type="button"
                    className="text-sm text-center underline text-brand-cream-muted"
                    onClick={() => setMode('password')}
                  >
                    Use a password instead
                  </button>
                </div>
              </form>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
