import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { useAuth } from '../lib/authContext';
import { callAdmin } from '../lib/adminApi';

interface SetupStatus {
  has_admin: boolean;
  has_pages: boolean;
  is_admin: boolean;
}

// The steps to stand the site up, in the order they matter. Each is an admin
// page that already exists; this only puts them in one place.
const STEPS: { to: string; label: string; what: string }[] = [
  { to: '/admin/site-settings', label: 'Site Settings', what: "The site's name, who its email comes from, its social links and timezone." },
  { to: '/admin/organizations', label: 'Organizations & Providers', what: 'Add your organization and its providers, and invite them to sign in.' },
  { to: '/organization-profile', label: 'Organization Profile', what: 'Contact and legal details, which your policies are written with.' },
  { to: '/admin/locations', label: 'Locations', what: 'Where scheduled services, such as lessons, take place.' },
  { to: '/admin/lessons', label: 'Services', what: 'What you offer, such as lessons or custom painting, and the price.' },
  { to: '/admin/bike-types', label: 'Bike Types', what: 'The bikes customers choose between, such as MTB and E-MTB.' },
  { to: '/admin/payment-methods', label: 'Payment Methods', what: 'Your card processor, or checks.' },
  { to: '/required-forms-text', label: 'Forms', what: 'The waiver, consent form and policies, in your words.' },
  { to: '/pages', label: 'Pages', what: 'Your pages: replace the starting words and photos with your own.' },
  { to: '/admin/menus', label: 'Menus', what: 'The header and footer.' },
];

// First run (migration default_site): the first person to sign in becomes the
// site admin, then makes the starting pages and menus, then works through the
// setup steps. Once there is an admin, this page only helps that admin.
export default function SiteSetup() {
  const { user, loading } = useAuth();
  const [status, setStatus] = useState<SetupStatus>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();

  async function load() {
    try {
      setStatus(await callAdmin<SetupStatus>('site-setup', { action: 'status' }));
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message });
    }
  }

  useEffect(() => {
    if (!loading) load();
  }, [loading, user?.id]);

  async function act(action: 'claim_admin' | 'create_default_site', done: string) {
    setBusy(true);
    setMessage(undefined);
    try {
      await callAdmin('site-setup', { action });
      // The new role arrives with a fresh session; a reload picks it up.
      if (action === 'claim_admin') window.location.reload();
      else {
        setMessage({ ok: true, text: done });
        await load();
      }
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-3xl mx-auto px-6 py-16">
      <h1 className="text-2xl font-semibold mb-6">Set up the site</h1>
      {!status && !message && <p className="text-sm text-gray-400">Loading…</p>}
      {message && (
        <p className={`text-sm mb-4 ${message.ok ? '' : 'text-red-400'}`} role={message.ok ? 'status' : 'alert'}>
          {message.text}
        </p>
      )}

      {status && !status.has_admin && (
        <section className="border border-white/15 rounded p-4 grid gap-3">
          <h2 className="font-medium">1. Become the site admin</h2>
          <p className="text-sm text-gray-300">
            This site has no admin yet. The first person to claim it becomes the site admin, and can then make anybody
            else an admin or a coach.
          </p>
          {user ? (
            <div>
              <Button onClick={() => act('claim_admin', '')} isDisabled={busy}>
                {busy ? 'Working…' : `Make ${user.email} the site admin`}
              </Button>
            </div>
          ) : (
            <p className="text-sm">
              <Link to="/sign-up" className="text-brand-gold hover:underline">
                Create an account
              </Link>{' '}
              or{' '}
              <Link to="/login?next=/setup" className="text-brand-gold hover:underline">
                sign in
              </Link>
              , then come back here.
            </p>
          )}
        </section>
      )}

      {status?.has_admin && !status.is_admin && (
        <p className="text-sm text-gray-300">This site is set up. Its admin manages it from the dashboard.</p>
      )}

      {status?.is_admin && (
        <>
          {!status.has_pages && (
            <section className="border border-white/15 rounded p-4 grid gap-3 mb-6">
              <h2 className="font-medium">Make the starting pages</h2>
              <p className="text-sm text-gray-300">
                Home, About Us, Required Forms, Buy Now and your policies, a page for each coach, and the header and footer
                menus — all with starting words to replace with your own.
              </p>
              <div>
                <Button onClick={() => act('create_default_site', 'The starting pages and menus are ready.')} isDisabled={busy}>
                  {busy ? 'Working…' : 'Make the starting pages'}
                </Button>
              </div>
            </section>
          )}
          <h2 className="font-medium mb-3">Then, in this order</h2>
          <ol className="grid gap-2">
            {STEPS.map((step, i) => (
              <li key={step.to} className="border border-white/15 rounded px-4 py-3 text-sm">
                <Link to={step.to} className="font-medium text-brand-gold hover:underline">
                  {i + 1}. {step.label}
                </Link>
                <span className="text-gray-400"> — {step.what}</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}
