import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../../lib/supabaseClient';
import { Button } from '../ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Input } from '../ui/input';
import { Label } from '../ui/label';

// Reusable form — used standalone (wrapped in a centering layout by
// pages/UpdatePassword.tsx) and embedded directly inside the account page,
// which has its own layout. Keeping the page-level wrapper OUT of this
// component is what makes both uses work without duplicating the form.
// title/description/redirectTo let the same form welcome an invited coach
// ("Set your password") instead of a password reset.
export function UpdatePasswordForm({
  onSuccess,
  title = 'Reset Your Password',
  description = 'Please enter your new password below.',
  redirectTo = '/',
}: {
  onSuccess?: () => void;
  title?: string;
  description?: string;
  redirectTo?: string;
}) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const navigate = useNavigate();

  async function handleUpdatePassword(e: React.FormEvent) {
    e.preventDefault();
    setIsLoading(true);
    setError(null);

    try {
      const { error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      if (onSuccess) onSuccess();
      else navigate(redirectTo);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleUpdatePassword}>
          <div className="flex flex-col gap-6">
            <div className="grid gap-2">
              <Label htmlFor="password">New password</Label>
              <Input
                id="password"
                type="password"
                placeholder="New password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            {error && <p className="text-sm text-red-500">{error}</p>}
            <Button type="submit" className="w-full" isDisabled={isLoading}>
              {isLoading ? 'Saving…' : 'Save new password'}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
