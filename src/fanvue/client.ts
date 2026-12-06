import { config } from '../config';
import { PermanentError, TransientError, readBody, retryAfterMs, sleep } from '../errors';
import { getAccessToken } from './auth';

export interface FanvueRequest {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /**
   * Whether a 502 may be retried. Only safe for reads: Fanvue's docs say a 502 gives
   * no guarantee the write didn't happen, so a retried post could publish twice.
   */
  idempotent?: boolean;
}

const MAX_TRIES = 5;

export async function fanvue<T>(req: FanvueRequest): Promise<T> {
  const url = new URL(config.fanvue.pathPrefix() + req.path, config.fanvue.apiBase());
  for (const [k, v] of Object.entries(req.query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  const method = req.method ?? 'GET';
  const idempotent = req.idempotent ?? method === 'GET';

  let refreshed = false;
  for (let attempt = 1; ; attempt++) {
    const token = await getAccessToken(refreshed);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'X-Fanvue-API-Version': config.fanvue.apiVersion(),
    };
    if (req.body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetch(url, {
      method,
      headers,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
    });

    if (res.ok) {
      if (res.status === 204) return undefined as T;
      return (await readBody(res)) as T;
    }

    const payload = await readBody(res);
    const detail = `${method} ${url.pathname} -> ${res.status}: ${JSON.stringify(payload)}`;

    // Expired token: refresh once and retry.
    if (res.status === 401 && !refreshed) {
      refreshed = true;
      continue;
    }
    // 429 and 503 are refused before any work is done, so they are safe to retry even for writes.
    const retryable = res.status === 429 || res.status === 503 || (res.status === 502 && idempotent);
    if (retryable) {
      if (attempt >= MAX_TRIES) throw new TransientError(detail, retryAfterMs(res));
      await sleep(retryAfterMs(res) ?? Math.min(30_000, 1000 * 2 ** attempt));
      continue;
    }
    if (res.status >= 500) throw new TransientError(detail);
    throw new PermanentError(detail);
  }
}
