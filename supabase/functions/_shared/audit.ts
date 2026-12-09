import { SupabaseClient } from 'npm:@supabase/supabase-js@2';

// Admin audit log (migration 0014). Logins are recorded by a database
// trigger on auth.sessions and check-payment settings by their SQL function;
// purchases, emails and the other config changes are recorded here, from
// the Edge Functions that perform them, using the service role (the table
// has no client write policies).

export type AuditEventType =
  | 'login'
  | 'purchase'
  | 'email'
  | 'config_change'
  | 'order_change'
  | 'calendar_sync'
  | 'payment'
  | 'commission';

export interface AuditEvent {
  event_type: AuditEventType;
  summary: string;
  details?: Record<string, unknown>;
  actor_user_id?: string | null;
  actor_role?: 'admin' | 'provider' | 'customer' | null;
  actor_name?: string | null;
  actor_email?: string | null;
  order_id?: string | null;
}

// One changed setting, for config_change entries' details.changes.
export interface ConfigChange {
  field: string;
  from: unknown;
  to: unknown;
}

// Best-effort by design: a failure to write the audit entry is logged to
// the function logs but never fails the purchase, email or save it describes.
export async function recordAuditEvent(supabase: SupabaseClient, event: AuditEvent): Promise<void> {
  try {
    const { error } = await supabase.from('audit_log').insert({ ...event, details: event.details ?? {} });
    if (error) console.error('audit log insert failed:', error.message);
  } catch (e) {
    console.error('audit log insert failed:', e);
  }
}

// Name and email of the signed-in user making a change, for the log entry.
export async function getActorProfile(
  supabase: SupabaseClient,
  userId: string | null,
): Promise<{ name: string | null; email: string | null }> {
  if (!userId) return { name: null, email: null };
  const { data } = await supabase.from('profiles').select('name, email').eq('id', userId).maybeSingle();
  return { name: data?.name ?? null, email: data?.email ?? null };
}
