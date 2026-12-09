import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { safeNextPath } from '../lib/safeNextPath';
import { homePathForRole } from '../lib/dashboardNav';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';

export default function AuthCallback() {
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;
    const next = new URLSearchParams(window.location.search).get('next');

    supabase.auth.getSession().then(async ({ data, error }) => {
      if (cancelled) return;

      if (error || !data.session) {
        navigate('/login', { replace: true });
        return;
      }

      // Without ?next=, admins and coaches go to their dashboard.
      const { data: profile } = await supabase
        .from('profiles')
        .select('role')
        .eq('id', data.session.user.id)
        .maybeSingle();
      if (cancelled) return;
      navigate(safeNextPath(next, homePathForRole(profile?.role)), { replace: true });
    });

    return () => {
      cancelled = true;
    };
  }, [navigate]);

  return (
    <div className="flex min-h-[70vh] items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <Card>
          <CardHeader>
            <CardTitle>Signing you in…</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-brand-cream-muted">Please wait a moment.</p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
