import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth, Role } from '../../lib/authContext';

interface Props {
  allow: Role[];
  // Also require org admin rights (site admins always have them).
  orgAdmin?: boolean;
}

// Redirects to /login if not signed in at all, or shows an inline message
// if signed in but not one of the allowed roles (rather than redirecting
// again, which would loop pointlessly back through /login for someone
// who's already authenticated, just not authorized for this page).
export function RequireRole({ allow, orgAdmin }: Props) {
  const { user, role, loading, isOrgAdmin } = useAuth();
  const location = useLocation();

  if (loading) return null;

  if (!user) {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }

  // Signed in, role still being looked up: show nothing rather than flash
  // the no-access message at someone who does have access.
  if (!role) return null;

  if (!allow.includes(role) || (orgAdmin && !isOrgAdmin)) {
    return (
      <div className="max-w-sm mx-auto px-6 py-16">
        <p>This account doesn't have access to this page.</p>
      </div>
    );
  }

  return <Outlet />;
}
