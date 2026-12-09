import { useState } from 'react';
import { ProfileForm } from '../components/auth/ProfileForm';
import { UpdatePasswordForm } from '../components/auth/UpdatePasswordForm';
import { LogoutButton } from '../components/auth/LogoutButton';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { useAuth } from '../lib/authContext';
import { dashboardSections } from '../lib/dashboardNav';

export default function Account() {
  const [passwordUpdated, setPasswordUpdated] = useState(false);
  // Shown inside the dashboard, whose sidebar has Sign out; until the role
  // is known, Sign out is here.
  const { role } = useAuth();
  const inDashboard = !!dashboardSections(role);

  return (
    <div className="mx-auto flex max-w-md flex-col gap-6 p-6 py-16">
      <ProfileForm />

      {passwordUpdated ? (
        <Card>
          <CardHeader>
            <CardTitle>Change password</CardTitle>
            <CardDescription>Update the password for your account</CardDescription>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-green-500">Password updated.</p>
          </CardContent>
        </Card>
      ) : (
        <UpdatePasswordForm onSuccess={() => setPasswordUpdated(true)} />
      )}

      {!inDashboard && <LogoutButton />}
    </div>
  );
}
