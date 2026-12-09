import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../../lib/authContext';
import { homePathForRole } from '../../lib/dashboardNav';
import { safeNextPath } from '../../lib/safeNextPath';

// Wraps the sign-in, sign-up and forgot-password pages: someone already
// signed in is sent on — to the page that asked them to sign in (?next=), or
// else to their home: the Admin or Coach dashboard, or the home page for
// customers. This is also what moves someone on right after a password
// sign-in, once their role has loaded.
export function RedirectIfAuthenticated() {
  const { user, role, loading } = useAuth();
  const location = useLocation();

  if (loading) return null;

  if (user) {
    const next = new URLSearchParams(location.search).get('next');
    // The role loads just after the session; wait for it unless a specific
    // page was asked for.
    if (!role && !safeNextPath(next, '')) return null;
    return <Navigate to={safeNextPath(next, homePathForRole(role))} replace />;
  }

  return <Outlet />;
}
