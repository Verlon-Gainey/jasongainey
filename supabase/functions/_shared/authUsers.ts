import { SupabaseClient, User } from 'npm:@supabase/supabase-js@2';

// Every sign-in account, for the admin pages that show login status (last
// sign-in, invited but not yet signed in). Requires the service role.
export async function listAuthUsers(supabase: SupabaseClient): Promise<User[]> {
  const users: User[] = [];
  const perPage = 1000;
  for (let page = 1; ; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    users.push(...data.users);
    if (data.users.length < perPage) break;
  }
  return users;
}

export async function findAuthUserByEmail(supabase: SupabaseClient, email: string): Promise<User | null> {
  const target = email.trim().toLowerCase();
  return (await listAuthUsers(supabase)).find((u) => u.email?.toLowerCase() === target) ?? null;
}

// How far a login has got: none yet, invited but never signed in, or active.
export function loginStatus(user: User | null | undefined): 'none' | 'invited' | 'active' {
  if (!user) return 'none';
  return user.last_sign_in_at ? 'active' : 'invited';
}
