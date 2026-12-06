function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}
const optional = (name: string, fallback: string) => process.env[name] ?? fallback;
function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  return v === undefined ? fallback : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}
function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${v}"`);
  return n;
}

export const config = {
  port: () => num('PORT', 8080),
  databaseUrl: () => required('DATABASE_URL'),
  /** Public address of the dashboard, e.g. https://studio-production-xxxx.up.railway.app */
  publicUrl: () =>
    process.env.PUBLIC_URL ??
    (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${num('PORT', 8080)}`),

  dashboard: {
    password: () => required('DASHBOARD_PASSWORD'),
    sessionSecret: () => required('SESSION_SECRET'),
  },

  fanvue: {
    configured: () => Boolean(process.env.FANVUE_CLIENT_ID && process.env.FANVUE_CLIENT_SECRET),
    clientId: () => required('FANVUE_CLIENT_ID'),
    clientSecret: () => required('FANVUE_CLIENT_SECRET'),
    redirectUri: () => optional('FANVUE_REDIRECT_URI', `${config.publicUrl()}/oauth/callback`),
    tokenAuth: () => optional('FANVUE_TOKEN_AUTH', 'basic') as 'basic' | 'post',
    scopes: () =>
      optional('FANVUE_SCOPES', 'openid offline_access offline read:self read:media write:media read:post write:post'),
    apiBase: () => optional('FANVUE_API_BASE', 'https://api.fanvue.com'),
    pathPrefix: () => optional('FANVUE_PATH_PREFIX', ''),
    apiVersion: () => optional('FANVUE_API_VERSION', '2025-06-26'),
    authBase: () => optional('FANVUE_AUTH_BASE', 'https://auth.fanvue.com'),
  },

  promptchan: {
    apiKey: () => process.env.PROMPTCHAN_API_KEY,
    imageHost: () => optional('PROMPTCHAN_IMAGE_HOST', 'https://prod.aicloudnetservices.com'),
    videoHost: () => optional('PROMPTCHAN_VIDEO_HOST', 'https://film.aicloudnetservices.com'),
    minGemsReserve: () => num('PROMPTCHAN_MIN_GEMS', 50),
  },

  pipeline: {
    requireApproval: () => bool('REQUIRE_APPROVAL', true),
    disclosureTag: () => optional('DISCLOSURE_TAG', '#AI'),
    maxAttempts: () => num('MAX_ATTEMPTS', 8),
    pollIntervalMs: () => num('POLL_INTERVAL_MS', 4000),
    postLeadHours: () => num('POST_LEAD_HOURS', 72),
  },
};
