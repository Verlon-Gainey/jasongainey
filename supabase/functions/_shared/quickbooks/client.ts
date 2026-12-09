// QuickBooks Online: Intuit's OAuth, the organization's tokens (Vault, through
// the functions in migration quickbooks_sync), and the Accounting API.
//
// One Intuit app serves every organization; its keys are the QBO_CLIENT_ID and
// QBO_CLIENT_SECRET secrets, and QBO_ENVIRONMENT says which Intuit environment
// they belong to ('sandbox' for development keys, 'production'). Each
// organization connects its own company and has its own tokens.

import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { getSiteUrl } from '../siteUrl.ts';

const AUTHORIZE_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const SCOPE = 'com.intuit.quickbooks.accounting';
const MINOR_VERSION = '75';
const STATE_LIFETIME_MS = 15 * 60 * 1000;

export type QuickBooksEnvironment = 'sandbox' | 'production';

export function quickBooksConfigured() {
  return Boolean(Deno.env.get('QBO_CLIENT_ID') && Deno.env.get('QBO_CLIENT_SECRET'));
}

export function quickBooksEnvironment(): QuickBooksEnvironment {
  return Deno.env.get('QBO_ENVIRONMENT') === 'production' ? 'production' : 'sandbox';
}

function credentials() {
  const id = Deno.env.get('QBO_CLIENT_ID');
  const secret = Deno.env.get('QBO_CLIENT_SECRET');
  if (!id || !secret) throw new Error('QuickBooks is not set up for this site (QBO_CLIENT_ID / QBO_CLIENT_SECRET).');
  return { id, secret };
}

// Must exactly match a redirect URI registered on the Intuit app.
export function redirectUri() {
  return Deno.env.get('QBO_REDIRECT_URI')?.trim() || `${getSiteUrl()}/quickbooks-connect`;
}

function apiBase(environment: QuickBooksEnvironment) {
  return environment === 'production' ? 'https://quickbooks.api.intuit.com' : 'https://sandbox-quickbooks.api.intuit.com';
}

// Where a transaction opens in QuickBooks itself, for links on the admin page.
export function appBase(environment: QuickBooksEnvironment) {
  return environment === 'production' ? 'https://app.qbo.intuit.com' : 'https://app.sandbox.qbo.intuit.com';
}

// ─────────────────────────────────────────────
// OAuth state: which organization and user a consent is for, signed so the
// callback can't be pointed at somebody else's organization.
// ─────────────────────────────────────────────

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sign(payload: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(credentials().secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payload))));
}

export async function authorizeUrl(organizationId: string, userId: string | null) {
  const payload = base64url(encoder.encode(JSON.stringify({ o: organizationId, u: userId, e: Date.now() + STATE_LIFETIME_MS })));
  const state = `${payload}.${await sign(payload)}`;
  const params = new URLSearchParams({
    client_id: credentials().id,
    response_type: 'code',
    scope: SCOPE,
    redirect_uri: redirectUri(),
    state,
  });
  return `${AUTHORIZE_URL}?${params}`;
}

// The organization a returned state was issued for, or null if it's forged,
// expired, or was issued to someone else.
export async function verifyState(state: string, userId: string | null): Promise<string | null> {
  const [payload, signature] = String(state ?? '').split('.');
  if (!payload || !signature || (await sign(payload)) !== signature) return null;
  try {
    const decoded = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    if (typeof decoded.o !== 'string' || decoded.u !== userId || !(decoded.e > Date.now())) return null;
    return decoded.o;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────
// The call log (migration quickbooks_api_log)
// ─────────────────────────────────────────────

// Who a call is made for, so it's logged against them.
export interface CallContext {
  supabase: SupabaseClient;
  organizationId: string | null;
  realmId?: string | null;
  syncId?: number | null;
}

// Every error from Intuit carries the intuit_tid of the response, when there
// was one, for quoting to Intuit support.
export class QuickBooksError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null, readonly intuitTid: string | null = null) {
    super(message);
  }
}

// Intuit's answer to a token request that was refused for good: the
// connection was revoked, or the refresh token expired.
export class ReconnectNeeded extends QuickBooksError {
  constructor(message: string, intuitTid: string | null = null) {
    super(message, 0, null, intuitTid);
  }
}

export function intuitTidOf(e: unknown): string | null {
  return e instanceof QuickBooksError ? e.intuitTid : null;
}

interface LogEntry {
  operation: string;
  http_status?: number | null;
  intuit_tid?: string | null;
  duration_ms?: number | null;
  succeeded: boolean;
  error_code?: string | null;
  error_message?: string | null;
  error_detail?: unknown;
}

// Writes one entry to the call log and a line to the function's own logs.
// Best effort: a log that can't be written never fails the work it records.
export async function logCall(context: CallContext, entry: LogEntry) {
  const line = `QuickBooks ${entry.operation} → ${entry.http_status ?? 'no response'} intuit_tid=${entry.intuit_tid ?? '-'}`;
  if (entry.succeeded) console.log(line);
  else console.error(`${line}: ${entry.error_message ?? ''}`);
  try {
    const { error } = await context.supabase.from('quickbooks_api_log').insert({
      organization_id: context.organizationId,
      realm_id: context.realmId ?? null,
      sync_id: context.syncId ?? null,
      ...entry,
      error_detail: entry.error_detail ?? null,
    });
    if (error) console.error('QuickBooks call log insert failed:', error.message);
  } catch (e) {
    console.error('QuickBooks call log insert failed:', e);
  }
}

// Makes one HTTP call to Intuit and logs it. `failure` says whether the
// answer is an error, and what it says. Throws a QuickBooksError for a
// failed answer or no answer at all.
async function loggedFetch(
  context: CallContext,
  operation: string,
  url: string,
  init: RequestInit,
  failure: (response: Response, data: any) => { code: string | null; message: string } | null,
): Promise<{ response: Response; data: any; intuitTid: string | null }> {
  const started = Date.now();
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (e) {
    const message = `QuickBooks couldn't be reached: ${(e as Error).message}`;
    await logCall(context, { operation, duration_ms: Date.now() - started, succeeded: false, error_message: message });
    throw new QuickBooksError(message, 0, null);
  }
  const intuitTid = response.headers.get('intuit_tid');
  const data = await response.json().catch(() => null);
  const problem = failure(response, data);
  await logCall(context, {
    operation,
    http_status: response.status,
    intuit_tid: intuitTid,
    duration_ms: Date.now() - started,
    succeeded: !problem,
    error_code: problem?.code ?? null,
    error_message: problem?.message ?? null,
    error_detail: problem ? data : null,
  });
  return { response, data, intuitTid };
}

// ─────────────────────────────────────────────
// Tokens
// ─────────────────────────────────────────────

export interface TokenSet {
  access_token: string;
  access_token_expires_at: string;
  refresh_token: string;
  refresh_token_expires_at: string | null;
}

async function tokenRequest(context: CallContext, body: Record<string, string>): Promise<TokenSet> {
  const { id, secret } = credentials();
  const operation = body.grant_type === 'refresh_token' ? 'token refresh' : 'token exchange';
  const tokenError = (response: Response, data: any) =>
    response.ok ? null : { code: data?.error ?? null, message: data?.error_description || data?.error || `HTTP ${response.status}` };
  const { response, data, intuitTid } = await loggedFetch(
    context,
    operation,
    TOKEN_URL,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${id}:${secret}`)}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(body),
    },
    tokenError,
  );
  const problem = tokenError(response, data);
  if (problem) {
    if (problem.code === 'invalid_grant') throw new ReconnectNeeded(`QuickBooks refused the connection: ${problem.message}`, intuitTid);
    throw new QuickBooksError(`QuickBooks token request failed: ${problem.message}`, response.status, problem.code, intuitTid);
  }
  const now = Date.now();
  return {
    access_token: data.access_token,
    access_token_expires_at: new Date(now + Number(data.expires_in ?? 3600) * 1000).toISOString(),
    refresh_token: data.refresh_token,
    refresh_token_expires_at: data.x_refresh_token_expires_in
      ? new Date(now + Number(data.x_refresh_token_expires_in) * 1000).toISOString()
      : null,
  };
}

export function exchangeCode(context: CallContext, code: string) {
  return tokenRequest(context, { grant_type: 'authorization_code', code, redirect_uri: redirectUri() });
}

// Best effort: a disconnect goes ahead even if Intuit can't be reached.
export async function revokeToken(context: CallContext, refreshToken: string) {
  const { id, secret } = credentials();
  try {
    await loggedFetch(
      context,
      'token revoke',
      REVOKE_URL,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${btoa(`${id}:${secret}`)}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ token: refreshToken }),
      },
      (response) => (response.ok ? null : { code: null, message: `HTTP ${response.status}` }),
    );
  } catch {
    // logged
  }
}

interface StoredTokens {
  realm_id: string;
  environment: QuickBooksEnvironment;
  status: string;
  access_token: string | null;
  access_token_expires_at: string | null;
  refresh_token: string | null;
}

async function storedTokens(supabase: SupabaseClient, organizationId: string): Promise<StoredTokens | null> {
  const { data, error } = await supabase.rpc('quickbooks_tokens', { p_organization_id: organizationId });
  if (error) throw new Error(error.message);
  return (data as StoredTokens[])?.[0] ?? null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Whether an access token is still good for a couple of minutes and isn't
// the one QuickBooks just turned away.
function usable(tokens: StoredTokens, rejected: string | null) {
  return Boolean(
    tokens.access_token &&
      tokens.access_token !== rejected &&
      tokens.access_token_expires_at &&
      new Date(tokens.access_token_expires_at).getTime() - Date.now() > 2 * 60 * 1000,
  );
}

async function connectedTokens(supabase: SupabaseClient, organizationId: string) {
  const tokens = await storedTokens(supabase, organizationId);
  if (!tokens) throw new ReconnectNeeded('QuickBooks is not connected.');
  if (tokens.status !== 'connected') throw new ReconnectNeeded('QuickBooks needs to be reconnected.');
  return tokens;
}

// A usable access token, refreshing it when it has under two minutes left
// (or is `rejected`, the one QuickBooks just refused). Intuit replaces the
// refresh token on each refresh and the old one stops working, so only the
// caller that claims the refresh does it, with the tokens as they are once
// it holds the claim; anyone else waits for the new tokens.
async function accessToken(supabase: SupabaseClient, organizationId: string, rejected: string | null = null): Promise<StoredTokens> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const current = await connectedTokens(supabase, organizationId);
    if (usable(current, rejected)) return current;

    const { data: claimed, error } = await supabase.rpc('quickbooks_claim_token_refresh', { p_organization_id: organizationId });
    if (error) throw new Error(error.message);
    if (!claimed) {
      await sleep(1000);
      continue;
    }
    const tokens = await connectedTokens(supabase, organizationId).catch(async (e) => {
      await supabase.from('quickbooks_connections').update({ refresh_claimed_until: null }).eq('organization_id', organizationId);
      throw e;
    });
    if (usable(tokens, rejected)) {
      await supabase.from('quickbooks_connections').update({ refresh_claimed_until: null }).eq('organization_id', organizationId);
      return tokens;
    }
    try {
      const next = await tokenRequest(
        { supabase, organizationId, realmId: tokens.realm_id },
        { grant_type: 'refresh_token', refresh_token: tokens.refresh_token ?? '' },
      );
      const { error: saveError } = await supabase.rpc('quickbooks_store_tokens', {
        p_organization_id: organizationId,
        p_access_token: next.access_token,
        p_access_token_expires_at: next.access_token_expires_at,
        p_refresh_token: next.refresh_token,
        p_refresh_token_expires_at: next.refresh_token_expires_at,
      });
      if (saveError) throw new Error(saveError.message);
      return { ...tokens, access_token: next.access_token, access_token_expires_at: next.access_token_expires_at };
    } catch (e) {
      if (e instanceof ReconnectNeeded) {
        await supabase
          .from('quickbooks_connections')
          .update({ status: 'needs_reconnect', status_message: e.message, refresh_claimed_until: null })
          .eq('organization_id', organizationId);
      } else {
        await supabase.from('quickbooks_connections').update({ refresh_claimed_until: null }).eq('organization_id', organizationId);
      }
      throw e;
    }
  }
  throw new Error('Timed out waiting for the QuickBooks connection to refresh.');
}

// ─────────────────────────────────────────────
// The Accounting API
// ─────────────────────────────────────────────

function faultMessage(data: any, status: number): { message: string; code: string | null } {
  const error = data?.Fault?.Error?.[0];
  if (error) {
    const detail = error.Detail && error.Detail !== error.Message ? `: ${error.Detail}` : '';
    return { message: `${error.Message ?? 'QuickBooks error'}${detail}`, code: error.code ?? null };
  }
  return { message: data?.message || `QuickBooks answered HTTP ${status}`, code: null };
}

// A string literal for a QuickBooks query.
export function quoteQuery(value: string) {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export class QuickBooksClient {
  // The queue row being worked, so calls are logged against it.
  syncId: number | null = null;
  // intuit_tid of the last call, succeeded or not.
  lastIntuitTid: string | null = null;

  private constructor(
    private readonly supabase: SupabaseClient,
    readonly organizationId: string,
    private tokens: StoredTokens,
  ) {}

  static async forOrganization(supabase: SupabaseClient, organizationId: string) {
    return new QuickBooksClient(supabase, organizationId, await accessToken(supabase, organizationId));
  }

  get environment() {
    return this.tokens.environment;
  }

  get realmId() {
    return this.tokens.realm_id;
  }

  async request(method: 'GET' | 'POST', path: string, options: { body?: unknown; params?: Record<string, string> } = {}) {
    const params = new URLSearchParams({ minorversion: MINOR_VERSION, ...(options.params ?? {}) });
    const url = `${apiBase(this.tokens.environment)}/v3/company/${this.tokens.realm_id}/${path}?${params}`;
    // The log names the call by its path (ids only), never its query or body.
    const operation = `${method} ${path}`;
    const failure = (response: Response, data: any) => (!response.ok || data?.Fault ? faultMessage(data, response.status) : null);
    for (let attempt = 0; ; attempt++) {
      const { response, data, intuitTid } = await loggedFetch(
        { supabase: this.supabase, organizationId: this.organizationId, realmId: this.tokens.realm_id, syncId: this.syncId },
        operation,
        url,
        {
          method,
          headers: {
            Authorization: `Bearer ${this.tokens.access_token}`,
            Accept: 'application/json',
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: options.body ? JSON.stringify(options.body) : undefined,
        },
        failure,
      ).catch((e) => {
        this.lastIntuitTid = null;
        throw e;
      });
      this.lastIntuitTid = intuitTid;
      // An access token can be revoked before it expires; refresh once.
      if (response.status === 401 && attempt === 0) {
        this.tokens = await accessToken(this.supabase, this.organizationId, this.tokens.access_token);
        continue;
      }
      const problem = failure(response, data);
      if (problem) throw new QuickBooksError(problem.message, response.status, problem.code, intuitTid);
      return data;
    }
  }

  async query<T = any>(entity: string, sql: string): Promise<T[]> {
    const data = await this.request('GET', 'query', { params: { query: sql } });
    return data?.QueryResponse?.[entity] ?? [];
  }
}

// The company's name, for the admin page.
export async function companyName(client: QuickBooksClient): Promise<string | null> {
  const data = await client.request('GET', `companyinfo/${client.realmId}`);
  return data?.CompanyInfo?.CompanyName ?? null;
}

export interface QuickBooksAccount {
  id: string;
  name: string;
  type: string;
}

// Accounts a payment can be deposited to, and income accounts for new items.
export async function listAccounts(client: QuickBooksClient) {
  const accounts = await client.query('Account', 'select * from Account where Active = true maxresults 1000');
  const shape = (a: any): QuickBooksAccount => ({ id: String(a.Id), name: a.FullyQualifiedName ?? a.Name, type: a.AccountType });
  const byName = (a: QuickBooksAccount, b: QuickBooksAccount) => a.name.localeCompare(b.name);
  return {
    deposit: accounts.filter((a) => ['Bank', 'Other Current Asset'].includes(a.AccountType)).map(shape).sort(byName),
    income: accounts.filter((a) => a.AccountType === 'Income').map(shape).sort(byName),
  };
}
