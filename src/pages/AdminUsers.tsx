import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '../components/ui/button';
import { callAdmin, formatDateTime, inputClass } from '../lib/adminApi';

type Role = 'customer' | 'provider' | 'admin';

interface UserRow {
  id: string;
  email: string | null;
  name: string | null;
  role: Role;
  provider_id: string | null;
  provider_name: string | null;
  created_at: string;
  last_sign_in_at: string | null;
  login_status: 'none' | 'invited' | 'active';
}

interface CoachOption {
  id: string;
  name: string;
  organization_name: string | null;
  login_user_id: string | null;
}

interface UsersData {
  users: UserRow[];
  coaches: CoachOption[];
  current_user_id: string;
}

const ROLE_LABELS: Record<Role, string> = { customer: 'Customer', provider: 'Provider', admin: 'Admin' };

// Users & Roles: every sign-in account with its role, and changing it. A
// coach login must be linked to a coach record (each coach has at most one
// login); an admin login may be, for an admin who also coaches. You can't
// change your own role (your own coach link, yes), and the last admin can't
// be changed — both enforced by manage-users, which also logs every change.
export default function AdminUsers() {
  const [data, setData] = useState<UsersData>();
  const [error, setError] = useState<string>();
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<Role | 'all'>('all');

  const load = useCallback(async () => {
    try {
      setData(await callAdmin<UsersData>('manage-users', { action: 'list' }));
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (data?.users ?? []).filter(
      (u) =>
        (roleFilter === 'all' || u.role === roleFilter) &&
        (!term || [u.email, u.name, u.provider_name].some((v) => v?.toLowerCase().includes(term))),
    );
  }, [data, search, roleFilter]);

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-xl font-semibold">Users & Roles</h1>
      </div>
      <p className="text-sm text-gray-400 mb-6">
        Every account that can sign in. Coaches manage their own organization; admins manage everything. An admin
        who also coaches can be linked to their coach record. To give a new coach a login, add them on Organizations
        & Coaches and send an invite.
      </p>

      <div className="flex flex-wrap gap-3 mb-4">
        <input
          type="search"
          className={`${inputClass} flex-1 basis-56`}
          placeholder="Search by name, email or coach"
          aria-label="Search accounts"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <label className="text-sm flex items-center gap-2">
          <span className="text-gray-400">Role</span>
          <select className="border rounded px-3 py-2" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value as Role | 'all')}>
            <option value="all">All</option>
            <option value="admin">Admins</option>
            <option value="provider">Providers</option>
            <option value="customer">Customers</option>
          </select>
        </label>
      </div>

      {error && <p className="text-sm text-red-400 mb-4">Couldn't load accounts: {error}</p>}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {data && visible.length === 0 && <p className="text-sm text-gray-400">No accounts match.</p>}

      <div className="border rounded divide-y divide-white/10">
        {data &&
          visible.map((user) => (
            <UserRoleRow
              key={user.id}
              user={user}
              coaches={data.coaches}
              isSelf={user.id === data.current_user_id}
              onSaved={load}
            />
          ))}
      </div>
    </div>
  );
}

function UserRoleRow({
  user,
  coaches,
  isSelf,
  onSaved,
}: {
  user: UserRow;
  coaches: CoachOption[];
  isSelf: boolean;
  onSaved: () => void;
}) {
  const [role, setRole] = useState<Role>(user.role);
  const [coachId, setCoachId] = useState(user.provider_id ?? '');
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  useEffect(() => {
    setRole(user.role);
    setCoachId(user.provider_id ?? '');
  }, [user]);

  const hasCoach = role !== 'customer';
  const changed = role !== user.role || (hasCoach && coachId !== (user.provider_id ?? ''));

  async function save() {
    setSaving(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-users', { action: 'set_role', user_id: user.id, role, provider_id: hasCoach ? coachId || null : null });
      setStatus({ ok: true, text: 'Saved!' });
      onSaved();
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const signIn =
    user.login_status === 'active'
      ? `Last signed in ${formatDateTime(user.last_sign_in_at)}`
      : user.login_status === 'invited'
        ? 'Invited — hasn’t signed in yet'
        : 'Never signed in';

  return (
    <div className="grid gap-3 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center" aria-label={user.email ?? user.id}>
      <div className="min-w-0 text-sm">
        <div className="truncate">
          {user.name || user.email}
          {isSelf && <span className="ml-2 text-xs text-gray-400">(you)</span>}
        </div>
        {user.name && <div className="truncate text-gray-400">{user.email}</div>}
        <div className="text-xs text-gray-400">
          {signIn} · joined {new Date(user.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
        </div>
      </div>
      <div className="grid gap-2 sm:justify-items-end">
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="border rounded px-3 py-2 text-sm"
            aria-label="Role"
            value={role}
            disabled={isSelf}
            onChange={(e) => {
              setStatus(undefined);
              setRole(e.target.value as Role);
            }}
          >
            {(Object.keys(ROLE_LABELS) as Role[]).map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </select>
          {hasCoach && (
            <select
              className="border rounded px-3 py-2 text-sm max-w-[16rem]"
              aria-label="Coach record"
              value={coachId}
              onChange={(e) => {
                setStatus(undefined);
                setCoachId(e.target.value);
              }}
            >
              <option value="">{role === 'provider' ? 'Choose provider…' : 'Not a provider'}</option>
              {coaches.map((c) => (
                <option key={c.id} value={c.id} disabled={!!c.login_user_id && c.login_user_id !== user.id}>
                  {c.name}
                  {c.organization_name ? ` — ${c.organization_name}` : ''}
                  {c.login_user_id && c.login_user_id !== user.id ? ' (has a login)' : ''}
                </option>
              ))}
            </select>
          )}
          {changed && (
            <Button onClick={save} isDisabled={saving || (role === 'provider' && !coachId)}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          )}
        </div>
        {isSelf && <p className="text-xs text-gray-400">You can't change your own role.</p>}
        {status && (
          <p className={`text-xs ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
            {status.text}
          </p>
        )}
      </div>
    </div>
  );
}
