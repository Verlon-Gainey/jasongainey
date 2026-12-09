// sync-quickbooks
//
// Runs every 5 minutes, called by pg_cron through run_quickbooks_sync()
// (migration quickbooks_sync) with the shared x-quickbooks-secret header,
// which must match this function's QUICKBOOKS_SYNC_SECRET.
//
// For each organization connected to QuickBooks, queues the sales, refunds
// and undone payments it hasn't sent yet and posts them (see
// _shared/quickbooks/sync.ts). Failures stay on the queue with their error
// and are retried with a growing delay; the QuickBooks page shows them.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { syncOrganization } from '../_shared/quickbooks/sync.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const expected = Deno.env.get('QUICKBOOKS_SYNC_SECRET');
  if (!expected) return jsonError('The QuickBooks sync is not configured', 503);
  if (req.headers.get('x-quickbooks-secret') !== expected) return jsonError('Not allowed', 401);

  const { data: connections, error } = await supabase
    .from('quickbooks_connections')
    .select('organization_id')
    .eq('status', 'connected');
  if (error) return jsonError(error.message, 500);

  const results: Record<string, unknown> = {};
  for (const { organization_id } of connections ?? []) {
    results[organization_id] = await syncOrganization(supabase, organization_id);
  }
  return jsonSuccess({ organizations: results });
});
