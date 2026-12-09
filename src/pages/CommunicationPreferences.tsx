import { useEffect, useState } from 'react';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { useAuth } from '../lib/authContext';
import { useSiteSettings } from '../lib/siteSettings';
import { supabase } from '../lib/supabaseClient';

// A signed-in customer's say over the email they get (migration
// communication_preferences). Booking emails are part of the service and
// always go out; marketing email is off until the customer opts in here.
// The choice is saved through set_marketing_email_opt_in, which also records
// the change, since profiles is read-only to the browser.
export default function CommunicationPreferences() {
  const { user } = useAuth();
  const site = useSiteSettings();
  const [loaded, setLoaded] = useState(false);
  const [saved, setSaved] = useState<{ optIn: boolean; at: string | null }>({ optIn: false, at: null });
  const [optIn, setOptIn] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  useEffect(() => {
    if (!user) return;
    supabase
      .from('profiles')
      .select('marketing_email_opt_in, marketing_email_updated_at')
      .eq('id', user.id)
      .maybeSingle()
      .then(({ data, error: loadError }) => {
        if (loadError) setError(loadError.message);
        const current = { optIn: data?.marketing_email_opt_in ?? false, at: data?.marketing_email_updated_at ?? null };
        setSaved(current);
        setOptIn(current.optIn);
        setLoaded(true);
      });
  }, [user]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSuccess(false);
    const { data, error: saveError } = await supabase.rpc('set_marketing_email_opt_in', { p_opt_in: optIn });
    setSaving(false);
    if (saveError) {
      setError(saveError.message);
      return;
    }
    setSaved({ optIn, at: (data as string | null) ?? new Date().toISOString() });
    setSuccess(true);
  }

  const from = site?.site_name ? `from ${site.site_name}` : 'from us';
  const unchanged = optIn === saved.optIn && saved.at !== null;

  return (
    <div className="mx-auto flex max-w-md flex-col gap-6 p-6 py-16">
      <Card>
        <CardHeader>
          <CardTitle>Communications</CardTitle>
          <CardDescription>Choose which emails you get {from}{user?.email ? ` at ${user.email}` : ''}.</CardDescription>
        </CardHeader>
        <CardContent>
          {!loaded ? (
            <p className="text-sm text-brand-cream-muted">Loading…</p>
          ) : (
            <form onSubmit={handleSave} className="flex flex-col gap-6">
              <label className="flex items-start gap-3 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={optIn}
                  onChange={(e) => {
                    setOptIn(e.target.checked);
                    setSuccess(false);
                  }}
                />
                <span>
                  <span className="font-bold">News and offers</span>
                  <span className="block text-brand-cream-muted">
                    Occasional emails about new lessons, events, clinics and promotions. You can change this at any time.
                  </span>
                </span>
              </label>

              <div className="rounded border border-white/20 p-4 text-sm">
                <p className="font-bold">Booking emails</p>
                <p className="text-brand-cream-muted">
                  Confirmations, changes, cancellations and required forms for lessons you book or ride in are always
                  sent, since they're part of the service.
                </p>
              </div>

              {saved.at && (
                <p className="text-xs text-brand-cream-muted">
                  {saved.optIn ? 'Subscribed' : 'Unsubscribed'} on {new Date(saved.at).toLocaleDateString(undefined, { dateStyle: 'long' })}.
                </p>
              )}
              {error && <p className="text-sm text-red-500">{error}</p>}
              {success && <p className="text-sm text-green-500">Preferences saved.</p>}
              <Button type="submit" isDisabled={saving || unchanged}>
                {saving ? 'Saving…' : 'Save preferences'}
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
