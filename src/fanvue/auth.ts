import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config';
import { db, withTransaction } from '../db';
import { PermanentError, TransientError, readBody } from '../errors';

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

export function makePkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function authorizeUrl(challenge: string, state: string): string {
  const u = new URL('/oauth2/auth', config.fanvue.authBase());
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', config.fanvue.clientId());
  u.searchParams.set('redirect_uri', config.fanvue.redirectUri());
  u.searchParams.set('scope', config.fanvue.scopes());
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

async function tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
  const body = new URLSearchParams(params);
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (config.fanvue.tokenAuth() === 'basic') {
    const creds = `${encodeURIComponent(config.fanvue.clientId())}:${encodeURIComponent(config.fanvue.clientSecret())}`;
    headers.Authorization = `Basic ${Buffer.from(creds).toString('base64')}`;
  } else {
    body.set('client_id', config.fanvue.clientId());
    body.set('client_secret', config.fanvue.clientSecret());
  }
  const res = await fetch(new URL('/oauth2/token', config.fanvue.authBase()), { method: 'POST', headers, body });
  const payload = await readBody(res);
  if (!res.ok) {
    const msg = `Fanvue token endpoint ${res.status}: ${JSON.stringify(payload)}`;
    if (res.status >= 500) throw new TransientError(msg);
    throw new PermanentError(msg);
  }
  return payload as TokenResponse;
}

export async function exchangeCode(code: string, verifier: string): Promise<void> {
  const t = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.fanvue.redirectUri(),
    code_verifier: verifier,
  });
  if (!t.refresh_token) {
    throw new PermanentError('No refresh token returned: give the Fanvue app the offline_access scope.');
  }
  await db().query(
    `insert into oauth_tokens (id, access_token, access_expires_at, refresh_token, updated_at)
     values (1, $1, now() + make_interval(secs => $2), $3, now())
     on conflict (id) do update set access_token = excluded.access_token,
       access_expires_at = excluded.access_expires_at, refresh_token = excluded.refresh_token, updated_at = now()`,
    [t.access_token, t.expires_in ?? 3600, t.refresh_token],
  );
}

export async function isConnected(): Promise<boolean> {
  const r = await db().query('select 1 from oauth_tokens where id = 1');
  return (r.rowCount ?? 0) > 0;
}

/** Refresh tokens are single-use: refresh under a row lock and commit the new one in the same transaction. */
export async function getAccessToken(forceRefresh = false): Promise<string> {
  return withTransaction(async (c) => {
    const r = await c.query<{ access_token: string | null; access_expires_at: Date | null; refresh_token: string }>(
      'select access_token, access_expires_at, refresh_token from oauth_tokens where id = 1 for update',
    );
    const row = r.rows[0];
    if (!row) throw new TransientError('Fanvue is not connected yet (use Connect Fanvue on the dashboard)', 600_000);
    if (!forceRefresh && row.access_token && row.access_expires_at && row.access_expires_at.getTime() - Date.now() > 60_000) {
      return row.access_token;
    }
    const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: row.refresh_token });
    await c.query(
      `update oauth_tokens set access_token = $1, access_expires_at = now() + make_interval(secs => $2),
         refresh_token = $3, updated_at = now() where id = 1`,
      [t.access_token, t.expires_in ?? 3600, t.refresh_token ?? row.refresh_token],
    );
    return t.access_token;
  });
}
