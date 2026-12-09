import { supabase } from './supabaseClient';
import { getFunctionErrorMessage } from './functionError';

// Calls one of the admin Edge Functions (manage-users, manage-coaches,
// manage-catalog) and returns its JSON, throwing the function's own error
// message on failure.
export async function callAdmin<T>(fn: string, body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke(fn, { body });
  if (error) throw new Error(await getFunctionErrorMessage(error));
  if (data?.error) throw new Error(data.error);
  return data as T;
}

// Every timezone the browser knows, with the US ones first since they're the
// usual choice. supportedValuesOf isn't in the ES2020 types this project
// compiles against; a browser too old to have it offers the US zones and UTC.
const US_TIMEZONES = [
  'America/Los_Angeles',
  'America/Phoenix',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Anchorage',
  'Pacific/Honolulu',
];
const ALL_TIMEZONES = (Intl as unknown as { supportedValuesOf?: (key: 'timeZone') => string[] }).supportedValuesOf?.('timeZone') ?? [];
export const TIMEZONES = [...new Set([...US_TIMEZONES, ...ALL_TIMEZONES, 'UTC'])];

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function centsToDollars(cents: number | null | undefined) {
  return typeof cents === 'number' ? (cents / 100).toFixed(2) : '';
}

// "349", "349.5" or "$349.50" → 34950; null when it isn't a valid amount.
export function dollarsToCents(value: string): number | null {
  const cleaned = value.replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{0,2})?$/.test(cleaned)) return null;
  return Math.round(Number(cleaned) * 100);
}

export function formatDateTime(iso: string | null) {
  if (!iso) return null;
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export const inputClass = 'border rounded px-3 py-2 w-full min-w-0';
