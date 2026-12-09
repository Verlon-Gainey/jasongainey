// manage-quickbooks
//
// The QuickBooks page: connecting an organization's QuickBooks company,
// choosing where its sales post, and watching what's been sent. Every action
// is for org admins (site admins for any organization, org admin coaches for
// their own). The sending itself is sync-quickbooks, on a schedule; "Send now"
// and "Retry" run the same code straight away.
//
// POST actions:
//   list           — the organizations the caller manages, each with its
//                    connection (no tokens) and how many sales are waiting or
//                    failed; plus whether QuickBooks is set up for this site
//   authorize_url  — { organization_id } the Intuit consent page to send the
//                    browser to
//   connect        — { code, realm_id, state } from Intuit's redirect. state
//                    says which organization, and must have been issued to
//                    this same user
//   accounts       — { organization_id } the company's deposit and income
//                    accounts, to choose from
//   save_settings  — { organization_id, card_deposit_account_id,
//                    check_deposit_account_id, income_account_id, start_date }
//   activity       — { organization_id, problems_only? } recent queue rows
//   log            — { organization_id, days?, errors_only? } the call log
//                    (migration quickbooks_api_log), newest first, for the
//                    page to download as CSV; at most a year
//   sync_now       — { organization_id } send what's waiting now
//   retry          — { organization_id, id? } retry one failed row, or all
//   disconnect     — { organization_id }
//
// Connecting, disconnecting and settings changes are recorded in the audit
// log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { canManageOrganization, getStaffAccess, StaffAccess } from '../_shared/staffAccess.ts';
import { ConfigChange, getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import {
  appBase,
  authorizeUrl,
  companyName,
  exchangeCode,
  intuitTidOf,
  listAccounts,
  QuickBooksClient,
  quickBooksConfigured,
  quickBooksEnvironment,
  revokeToken,
  verifyState,
} from '../_shared/quickbooks/client.ts';
import { syncOrganization } from '../_shared/quickbooks/sync.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const CONNECTION_SELECT =
  'organization_id, environment, realm_id, company_name, status, status_message, start_date, ' +
  'card_deposit_account_id, card_deposit_account_name, check_deposit_account_id, check_deposit_account_name, ' +
  'income_account_id, income_account_name, connected_at, connected_by_name, last_sync_at, refresh_token_expires_at';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Today in a timezone, as YYYY-MM-DD.
function today(timezone: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

async function audit(staff: StaffAccess, summary: string, organizationId: string, changes: ConfigChange[]) {
  const actor = await getActorProfile(supabase, staff.userId);
  await recordAuditEvent(supabase, {
    event_type: 'config_change',
    summary,
    actor_user_id: staff.userId,
    actor_role: staff.role === 'service' ? null : staff.role,
    actor_name: actor.name,
    actor_email: actor.email,
    details: { area: 'quickbooks', organization_id: organizationId, changes },
  });
}

// An error from Intuit for the page, with its intuit_tid for quoting to
// Intuit support.
function intuitFailure(e: unknown) {
  const tid = intuitTidOf(e);
  return jsonError(`${(e as Error).message}${tid ? ` (intuit_tid ${tid})` : ''}`, 502);
}

async function organizationName(organizationId: string) {
  const { data } = await supabase.from('organizations').select('name').eq('id', organizationId).maybeSingle();
  return data?.name ?? 'organization';
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const staff = await getStaffAccess(req, supabase);
  if (!staff?.isOrgAdmin) return jsonError('Only organization admins can manage QuickBooks.', 403);

  const body = await req.json().catch(() => ({}));
  const action = String(body.action ?? '');

  if (action === 'list') {
    let query = supabase.from('organizations').select('id, name').order('name');
    if (staff.organizationId) query = query.eq('id', staff.organizationId);
    const { data: organizations, error } = await query;
    if (error) return jsonError(error.message, 500);

    const ids = (organizations ?? []).map((o) => o.id);
    const { data: connections } = await supabase.from('quickbooks_connections').select(CONNECTION_SELECT).in('organization_id', ids);
    const byOrganization = new Map((connections ?? []).map((c: any) => [c.organization_id, c]));

    const result = [];
    for (const organization of organizations ?? []) {
      const connection = byOrganization.get(organization.id) ?? null;
      let waiting = 0;
      let failed = 0;
      if (connection) {
        const count = async (statuses: string[]) => {
          const { count } = await supabase
            .from('quickbooks_sync')
            .select('id', { count: 'exact', head: true })
            .eq('organization_id', organization.id)
            .eq('realm_id', connection.realm_id)
            .in('status', statuses);
          return count ?? 0;
        };
        waiting = await count(['pending', 'void_pending']);
        failed = await count(['failed']);
      }
      result.push({ ...organization, connection, waiting, failed });
    }
    return jsonSuccess({
      configured: quickBooksConfigured(),
      environment: quickBooksEnvironment(),
      organizations: result,
    });
  }

  if (!quickBooksConfigured()) return jsonError('QuickBooks is not set up for this site yet.', 503);

  if (action === 'connect') {
    const organizationId = await verifyState(body.state, staff.userId);
    // Not found and not yours look the same.
    if (!organizationId || !canManageOrganization(staff, organizationId)) {
      return jsonError('This QuickBooks sign-in has expired or was started by someone else. Connect again.', 400);
    }
    const code = String(body.code ?? '');
    const realmId = String(body.realm_id ?? '');
    if (!code || !/^\d+$/.test(realmId)) return jsonError('QuickBooks did not send back a company to connect.', 400);

    try {
      const tokens = await exchangeCode({ supabase, organizationId, realmId }, code);
      const { data: organization } = await supabase.from('organizations').select('name, timezone').eq('id', organizationId).single();
      const actor = await getActorProfile(supabase, staff.userId);
      const { error } = await supabase.rpc('quickbooks_save_connection', {
        p_organization_id: organizationId,
        p_environment: quickBooksEnvironment(),
        p_realm_id: realmId,
        p_company_name: null,
        p_access_token: tokens.access_token,
        p_access_token_expires_at: tokens.access_token_expires_at,
        p_refresh_token: tokens.refresh_token,
        p_refresh_token_expires_at: tokens.refresh_token_expires_at,
        p_connected_by: staff.userId,
        p_connected_by_name: actor.name ?? actor.email,
        p_start_date: today(organization?.timezone ?? 'UTC'),
      });
      if (error) return jsonError(error.message, 500);

      const client = await QuickBooksClient.forOrganization(supabase, organizationId);
      const name = await companyName(client).catch(() => null);
      await supabase.from('quickbooks_connections').update({ company_name: name }).eq('organization_id', organizationId);

      await audit(staff, `QuickBooks connected for ${organization?.name ?? 'organization'}`, organizationId, [
        { field: 'QuickBooks company', from: null, to: name ?? realmId },
      ]);
      return jsonSuccess({ organization_id: organizationId, company_name: name });
    } catch (e) {
      return intuitFailure(e);
    }
  }

  const organizationId = String(body.organization_id ?? '');
  if (!canManageOrganization(staff, organizationId)) return jsonError('Organization not found.', 404);

  if (action === 'authorize_url') {
    return jsonSuccess({ url: await authorizeUrl(organizationId, staff.userId) });
  }

  if (action === 'log') {
    const days = Math.min(Math.max(Math.round(Number(body.days) || 30), 1), 366);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const PAGE = 1000;
    const rows: unknown[] = [];
    // The log isn't scoped to the current company: a reconnect to another
    // one keeps the history.
    for (let from = 0; from < 50 * PAGE; from += PAGE) {
      let query = supabase
        .from('quickbooks_api_log')
        .select(
          'created_at, operation, succeeded, http_status, intuit_tid, error_code, error_message, error_detail, ' +
            'duration_ms, realm_id, sync_id, quickbooks_sync(kind, orders(order_number))',
        )
        .eq('organization_id', organizationId)
        .gte('created_at', since)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, from + PAGE - 1);
      if (body.errors_only) query = query.eq('succeeded', false);
      const { data, error } = await query;
      if (error) return jsonError(error.message, 500);
      rows.push(...(data ?? []));
      if ((data ?? []).length < PAGE) break;
    }
    return jsonSuccess({ rows, days });
  }

  const { data } = await supabase.from('quickbooks_connections').select(CONNECTION_SELECT).eq('organization_id', organizationId).maybeSingle();
  const connection = data as any;
  if (!connection) return jsonError('QuickBooks is not connected for this organization.', 404);

  if (action === 'accounts') {
    try {
      const client = await QuickBooksClient.forOrganization(supabase, organizationId);
      return jsonSuccess(await listAccounts(client));
    } catch (e) {
      return intuitFailure(e);
    }
  }

  if (action === 'save_settings') {
    const startDate = String(body.start_date ?? '');
    if (!DATE_PATTERN.test(startDate) || Number.isNaN(Date.parse(startDate))) return jsonError('Enter the first day to send sales from.', 400);

    let accounts;
    try {
      accounts = await listAccounts(await QuickBooksClient.forOrganization(supabase, organizationId));
    } catch (e) {
      return intuitFailure(e);
    }
    const pick = (list: { id: string; name: string }[], id: unknown, label: string) => {
      const account = list.find((a) => a.id === String(id ?? ''));
      if (!account) throw new Error(`Choose ${label}.`);
      return account;
    };
    let card, check, income;
    try {
      card = pick(accounts.deposit, body.card_deposit_account_id, 'the account card payments are deposited to');
      check = pick(accounts.deposit, body.check_deposit_account_id, 'the account check payments are deposited to');
      income = pick(accounts.income, body.income_account_id, 'the income account for new products and services');
    } catch (e) {
      return jsonError((e as Error).message, 400);
    }

    const next = {
      card_deposit_account_id: card.id,
      card_deposit_account_name: card.name,
      check_deposit_account_id: check.id,
      check_deposit_account_name: check.name,
      income_account_id: income.id,
      income_account_name: income.name,
      start_date: startDate,
    };
    const changes: ConfigChange[] = [];
    const compare = (field: string, from: unknown, to: unknown) => {
      if (from !== to) changes.push({ field, from, to });
    };
    compare('Card payments deposit to', connection.card_deposit_account_name, card.name);
    compare('Check payments deposit to', connection.check_deposit_account_name, check.name);
    compare('Income account for new items', connection.income_account_name, income.name);
    compare('Send sales paid on or after', connection.start_date, startDate);
    if (!changes.length) return jsonSuccess({ saved: false });

    const { error } = await supabase
      .from('quickbooks_connections')
      .update({ ...next, updated_at: new Date().toISOString() })
      .eq('organization_id', organizationId);
    if (error) return jsonError(error.message, 500);
    await audit(staff, `QuickBooks settings changed for ${await organizationName(organizationId)}`, organizationId, changes);
    return jsonSuccess({ saved: true });
  }

  if (action === 'activity') {
    let query = supabase
      .from('quickbooks_sync')
      .select(
        'id, kind, status, txn_date, amount_cents, attempts, last_error, last_attempt_at, next_attempt_at, ' +
          'qbo_txn_id, qbo_doc_number, last_intuit_tid, synced_at, created_at, orders(order_number)',
      )
      .eq('organization_id', organizationId)
      .eq('realm_id', connection.realm_id)
      .order('created_at', { ascending: false })
      .limit(100);
    if (body.problems_only) query = query.not('last_error', 'is', null).neq('status', 'synced').neq('status', 'voided');
    const { data, error } = await query;
    if (error) return jsonError(error.message, 500);
    return jsonSuccess({ rows: data ?? [], app_base: appBase(connection.environment) });
  }

  if (action === 'retry') {
    let query = supabase
      .from('quickbooks_sync')
      .update({ next_attempt_at: new Date().toISOString() })
      .eq('organization_id', organizationId)
      .in('status', ['failed', 'void_pending']);
    if (body.id) query = query.eq('id', body.id);
    const { error } = await query;
    if (error) return jsonError(error.message, 500);
    return jsonSuccess(await syncOrganization(supabase, organizationId));
  }

  if (action === 'sync_now') {
    return jsonSuccess(await syncOrganization(supabase, organizationId));
  }

  if (action === 'disconnect') {
    const { data: tokens } = await supabase.rpc('quickbooks_tokens', { p_organization_id: organizationId });
    const refreshToken = tokens?.[0]?.refresh_token;
    if (refreshToken) await revokeToken({ supabase, organizationId, realmId: connection.realm_id }, refreshToken);
    const { error } = await supabase.rpc('quickbooks_disconnect', { p_organization_id: organizationId });
    if (error) return jsonError(error.message, 500);
    await audit(staff, `QuickBooks disconnected for ${await organizationName(organizationId)}`, organizationId, [
      { field: 'QuickBooks company', from: connection.company_name ?? connection.realm_id, to: null },
    ]);
    return jsonSuccess({ disconnected: true });
  }

  return jsonError('Unknown action', 400);
});
