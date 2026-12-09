// Shared Google OAuth logic — used by get-availability (freebusy),
// sync-calendar-event (event writes), and google-oauth-callback (the
// one-time admin connect flow). Not a standalone deployable function.

const GOOGLE_CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID')!;
const GOOGLE_CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET')!;

/** Exchanges a stored refresh token for a short-lived access token. */
export async function getValidAccessToken(refreshToken: string): Promise<string> {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  if (!response.ok) {
    throw new Error(`Google token refresh failed: ${await response.text()}`);
  }
  const data = await response.json();
  return data.access_token;
}

/**
 * One-time exchange of the authorization code Google redirects back with
 * (after the admin approves calendar access) for a refresh token. The
 * refresh token is what gets stored long-term on coaches.google_refresh_token
 * — access tokens are short-lived and never persisted.
 */
export async function exchangeCodeForRefreshToken(
  code: string,
  redirectUri: string,
): Promise<string> {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    }),
  });
  if (!response.ok) {
    throw new Error(`Google code exchange failed: ${await response.text()}`);
  }
  const data = await response.json();
  if (!data.refresh_token) {
    // Google only returns a refresh_token on the FIRST consent, or if the
    // request includes prompt=consent + access_type=offline. If this
    // happens, the admin needs to revoke prior access at
    // myaccount.google.com/permissions and reconnect.
    throw new Error(
      'Google did not return a refresh token. Revoke prior access and reconnect with prompt=consent.',
    );
  }
  return data.refresh_token;
}

interface FreeBusyBlock {
  start: string;
  end: string;
}

/** Queries freebusy across one or more calendar IDs for a single access token. */
export async function queryFreeBusy(
  accessToken: string,
  calendarIds: string[],
  timeMin: string,
  timeMax: string,
): Promise<FreeBusyBlock[]> {
  if (calendarIds.length === 0) return [];

  const response = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      timeMin,
      timeMax,
      items: calendarIds.map((id) => ({ id })),
    }),
  });
  if (!response.ok) {
    throw new Error(`Google freebusy query failed: ${await response.text()}`);
  }
  const data = await response.json();

  const blocks: FreeBusyBlock[] = [];
  for (const calendarId of calendarIds) {
    const busy = data.calendars?.[calendarId]?.busy ?? [];
    for (const b of busy) blocks.push({ start: b.start, end: b.end });
  }
  return blocks;
}
