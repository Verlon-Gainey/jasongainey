import { useSearchParams } from 'react-router-dom';
import { UpdatePasswordForm } from '../components/auth/UpdatePasswordForm';
import { safeNextPath } from '../lib/safeNextPath';
import { useAuth } from '../lib/authContext';
import { homePathForRole } from '../lib/dashboardNav';

// Password reset, and the first stop for a coach accepting an invite
// (?welcome=provider, from manage-coaches' invite link; older invites say coach): they choose a password
// and go on to their Coach dashboard. Afterwards everyone returns to their
// own home (dashboard for admins and coaches).
export default function UpdatePassword() {
  const [params] = useSearchParams();
  const { role } = useAuth();
  const welcomeCoach = ['provider', 'coach'].includes(params.get('welcome') ?? ''); // coach: invites sent before the rename

  return (
    <div className="flex min-h-[70vh] items-center justify-center p-6">
      <div className="w-full max-w-sm">
        {welcomeCoach ? (
          <UpdatePasswordForm
            title="Set your password"
            description="Choose a password for your coach account. You'll sign in with your email and this password."
            redirectTo={safeNextPath(params.get('next'), homePathForRole(role ?? 'provider'))}
          />
        ) : (
          <UpdatePasswordForm redirectTo={homePathForRole(role)} />
        )}
      </div>
    </div>
  );
}
