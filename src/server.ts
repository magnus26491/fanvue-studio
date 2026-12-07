import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import express, { NextFunction, Request, Response } from 'express';
import { config } from './config';
import { db, kvGet } from './db';
import { authorizeUrl, exchangeCode, isConnected, makePkce } from './fanvue/auth';
import { VideoSubmit, getVideoResult, promptchanEnabled } from './promptchan/client';
import { Settings, getSettings, saveSetting } from './settings';
import { MediaSource } from './worker';

// ---------- sessions (signed cookies, no server state) ----------
const SESSION_HOURS = 24 * 7;

function sign(value: string): string {
  const mac = createHmac('sha256', config.dashboard.sessionSecret()).update(value).digest('base64url');
  return `${value}.${mac}`;
}
function unsign(signed: string | undefined): string | undefined {
  if (!signed) return undefined;
  const i = signed.lastIndexOf('.');
  if (i < 0) return undefined;
  const value = signed.slice(0, i);
  const a = Buffer.from(sign(value));
  const b = Buffer.from(signed);
  return a.length === b.length && timingSafeEqual(a, b) ? value : undefined;
}
function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}
function setCookie(res: Response, name: string, value: string, maxAgeSec: number) {
  const secure = config.publicUrl().startsWith('https') ? '; Secure' : '';
  res.append(
    'Set-Cookie',
    `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`,
  );
}
function loggedIn(req: Request): boolean {
  const v = unsign(readCookie(req, 'sid'));
  return Boolean(v && Number(v) > Date.now());
}

const failures = new Map<string, { n: number; until: number }>();
function passwordOk(given: string): boolean {
  const a = createHmac('sha256', 'pw').update(given).digest();
  const b = createHmac('sha256', 'pw').update(config.dashboard.password()).digest();
  return timingSafeEqual(a, b);
}

const loginPage = (error = '') => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Studio login</title>
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:grid;place-items:center;height:100vh;margin:0}
form{background:#1c1c1f;padding:2rem;border-radius:12px;width:min(320px,90vw)}input,button{width:100%;padding:.7rem;margin-top:.8rem;border-radius:8px;border:1px solid #333;background:#222;color:#eee;font-size:1rem;box-sizing:border-box}
button{background:#e2466b;border:0;font-weight:600;cursor:pointer}.e{color:#ff8a8a;margin-top:.8rem}</style></head>
<body><form method="post" action="/login"><h2 style="margin:0">Studio</h2>
<input type="password" name="password" placeholder="Password" autofocus required>
<button>Log in</button>${error ? `<div class="e">${error}</div>` : ''}</form></body></html>`;

// ---------- validation helpers ----------
class BadRequest extends Error {}
const str = (v: unknown, name: string, max: number, required = true): string | undefined => {
  if (v === undefined || v === null || v === '') {
    if (required) throw new BadRequest(`${name} is required`);
    return undefined;
  }
  if (typeof v !== 'string' || v.length > max) throw new BadRequest(`${name} must be text under ${max} characters`);
  return v.trim();
};
const int = (v: unknown, name: string, min: number, max: number, fallback?: number): number => {
  if ((v === undefined || v === null || v === '') && fallback !== undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new BadRequest(`${name} must be a whole number ${min}-${max}`);
  return n;
};
const oneOf = <T extends string>(v: unknown, name: string, options: readonly T[], fallback?: T): T => {
  if ((v === undefined || v === '') && fallback !== undefined) return fallback;
  if (!options.includes(v as T)) throw new BadRequest(`${name} must be one of ${options.join(', ')}`);
  return v as T;
};

async function insertMedia(kind: 'video' | 'image', label: string, source: MediaSource): Promise<string> {
  const r = await db().query<{ id: string }>(
    'insert into media_items (kind, label, source) values ($1, $2, $3) returning id',
    [kind, label, JSON.stringify(source)],
  );
  return r.rows[0]!.id;
}

// ---------- app ----------
export function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '200kb' }));
  app.use(express.urlencoded({ extended: false, limit: '10kb' }));
  app.use((_req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  app.get('/healthz', (_req, res) => res.send('ok'));
  app.get('/robots.txt', (_req, res) => res.type('text').send('User-agent: *\nDisallow: /\n'));

  app.get('/login', (_req, res) => res.send(loginPage()));
  app.post('/login', (req, res) => {
    const ip = req.ip ?? 'unknown';
    const f = failures.get(ip);
    if (f && f.n >= 8 && f.until > Date.now()) return res.status(429).send(loginPage('Too many attempts. Try again in 15 minutes.'));
    if (!passwordOk(String(req.body?.password ?? ''))) {
      failures.set(ip, { n: (f && f.until > Date.now() ? f.n : 0) + 1, until: Date.now() + 15 * 60_000 });
      return res.status(401).send(loginPage('Wrong password.'));
    }
    failures.delete(ip);
    setCookie(res, 'sid', sign(String(Date.now() + SESSION_HOURS * 3_600_000)), SESSION_HOURS * 3600);
    res.redirect('/');
  });
  app.post('/logout', (_req, res) => {
    setCookie(res, 'sid', '', 0);
    res.redirect('/login');
  });

  // Everything below needs a session.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (loggedIn(req)) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Log in again' });
    res.redirect('/login');
  });

  app.use(express.static(join(__dirname, '..', 'public'), { index: 'index.html' }));

  // ---- Fanvue connection ----
  app.get('/connect/fanvue', (_req, res) => {
    if (!config.fanvue.configured()) return res.status(400).send('Set FANVUE_CLIENT_ID and FANVUE_CLIENT_SECRET on Railway first.');
    const { verifier, challenge } = makePkce();
    const state = randomBytes(16).toString('hex');
    setCookie(res, 'oauth', sign(`${state}:${verifier}`), 600);
    res.redirect(authorizeUrl(challenge, state));
  });
  app.get('/oauth/callback', async (req, res) => {
    try {
      if (req.query.error) throw new BadRequest(`Fanvue said: ${req.query.error} ${req.query.error_description ?? ''}`);
      const saved = unsign(readCookie(req, 'oauth'));
      const [state, verifier] = (saved ?? '').split(':');
      if (!state || state !== req.query.state || !verifier) throw new BadRequest('Sign-in expired or mismatched. Try Connect Fanvue again.');
      await exchangeCode(String(req.query.code ?? ''), verifier);
      setCookie(res, 'oauth', '', 0);
      res.redirect('/?connected=1');
    } catch (e) {
      res.status(400).send(`Could not connect Fanvue: ${e instanceof Error ? e.message : e}. <a href="/">Back</a>`);
    }
  });

  // ---- state & settings ----
  app.get('/api/state', async (_req, res) => {
    const [settings, connected, gems, counts] = await Promise.all([
      getSettings(),
      isConnected(),
      kvGet('promptchan_gems'),
      db().query<{ status: string; n: string }>('select status, count(*) n from media_items group by status'),
    ]);
    res.json({
      fanvueConfigured: config.fanvue.configured(),
      fanvueConnected: connected,
      redirectUri: config.fanvue.configured() ? config.fanvue.redirectUri() : `${config.publicUrl()}/oauth/callback`,
      promptchanEnabled: promptchanEnabled(),
      gems: gems === undefined ? null : Number(gems),
      requireApproval: config.pipeline.requireApproval(),
      disclosureTag: config.pipeline.disclosureTag(),
      mediaCounts: Object.fromEntries(counts.rows.map((r) => [r.status, Number(r.n)])),
      settings,
    });
  });

  app.put('/api/settings/:key', async (req, res) => {
    const key = oneOf(req.params.key, 'setting', ['persona', 'prices', 'captions'] as const);
    const value = req.body as Settings[typeof key];
    if (key === 'persona') {
      const p = value as Settings['persona'];
      if (!p || typeof p !== 'object') throw new BadRequest('persona must be an object');
      if (!Number.isInteger(p.age) || p.age < 21) throw new BadRequest('Persona age must be 21 or over');
    }
    if (key === 'prices') {
      const list = value as Settings['prices'];
      if (!Array.isArray(list)) throw new BadRequest('prices must be a list');
      for (const x of list) if (!Number.isInteger(x.cents) || (x.cents !== 0 && x.cents < 300)) throw new BadRequest(`${x.label}: price must be 0 or at least 300 cents`);
    }
    if (key === 'captions' && !(Array.isArray(value) && value.every((c) => typeof c === 'string'))) {
      throw new BadRequest('captions must be a list of text');
    }
    await saveSetting(key, value);
    res.json({ ok: true });
  });

  // ---- media ----
  app.get('/api/media', async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status.split(',') : null;
    const r = await db().query(
      `select id, kind, label, status, source, promptchan_image_id, gems_cost, fanvue_media_uuid, attempts, last_error,
              created_at, (image_bytes is not null or preview_url is not null) as has_preview
       from media_items ${status ? 'where status = any($1)' : ''} order by id desc limit 300`,
      status ? [status] : [],
    );
    res.json(r.rows);
  });

  app.get('/api/media/:id/preview', async (req, res) => {
    const r = await db().query<{ kind: string; image_bytes: Buffer | null; mime: string | null; preview_url: string | null; source: MediaSource; promptchan_request_id: string | null }>(
      'select kind, image_bytes, mime, preview_url, source, promptchan_request_id from media_items where id = $1',
      [req.params.id],
    );
    const m = r.rows[0];
    if (!m) return res.status(404).end();
    res.setHeader('Cache-Control', 'private, max-age=300');
    if (m.image_bytes) return res.type(m.mime ?? 'image/jpeg').send(m.image_bytes);
    let url = m.preview_url;
    if (req.query.refresh && m.source.type === 'promptchan-video' && m.promptchan_request_id) {
      const fresh = await getVideoResult(m.promptchan_request_id).catch(() => undefined);
      if (fresh && 'video' in fresh && Array.isArray(fresh.video) && fresh.video[0]) {
        url = fresh.video[0];
        await db().query('update media_items set preview_url = $2 where id = $1', [req.params.id, url]);
      } else {
        return res.status(404).end();
      }
    }
    if (!url) return res.status(404).end();
    res.redirect(url);
  });

  app.post('/api/media/photos', async (req, res) => {
    if (!promptchanEnabled()) throw new BadRequest('Add PROMPTCHAN_API_KEY on Railway to generate photos');
    const { persona } = await getSettings();
    const prompt = str(req.body.prompt, 'prompt', 3000)!;
    const count = int(req.body.count, 'count', 1, 8, 4);
    const aspect = oneOf(req.body.aspect, 'aspect', ['Portrait', 'Wide', 'Square'] as const, 'Portrait');
    const label = str(req.body.label, 'label', 80, false) ?? prompt.slice(0, 60);
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(
        await insertMedia('image', label, {
          type: 'promptchan-image',
          image: {
            model: persona.imageModel,
            prompt: `${persona.lookPrompt}, ${prompt}`,
            negative_prompt: persona.negativePrompt || undefined,
            aspect,
            character_image_id: persona.characterImageId || undefined,
          },
        }),
      );
    }
    res.json({ ids });
  });

  app.post('/api/media/videos', async (req, res) => {
    if (!promptchanEnabled()) throw new BadRequest('Add PROMPTCHAN_API_KEY on Railway to generate videos');
    const { persona } = await getSettings();
    const prompt = str(req.body.prompt, 'motion prompt', 3000)!;
    const model = oneOf(req.body.videoModel, 'video model', ['v4', 'v4-voice'] as const, 'v4');
    const count = int(req.body.count, 'count', 1, 5, 1);
    const label = str(req.body.label, 'label', 80, false) ?? prompt.slice(0, 60);
    const fromMediaId = req.body.fromMediaId ? String(req.body.fromMediaId) : undefined;

    const video: VideoSubmit = { video_model: model, prompt };
    if (fromMediaId) {
      const r = await db().query<{ promptchan_image_id: string | null }>('select promptchan_image_id from media_items where id = $1', [fromMediaId]);
      const imageId = r.rows[0]?.promptchan_image_id;
      if (!imageId) throw new BadRequest('That photo has no Promptchan id, so it cannot be animated');
      video.image_id = imageId;
    } else {
      video.model = persona.imageModel;
      video.prompt = `${persona.lookPrompt}, ${prompt}`;
      video.age_slider = Math.max(21, persona.age);
      if (persona.characterImageId) video.character_image_id = persona.characterImageId;
      video.aspect = oneOf(req.body.aspect, 'aspect', ['Portrait', 'Wide', 'Square'] as const, 'Portrait');
    }
    if (model === 'v4-voice') {
      video.dialogue = str(req.body.dialogue, 'spoken line', 400, false);
      video.dialogue_tone = oneOf(req.body.tone, 'tone', ['neutral', 'seductive', 'whisper', 'playful'] as const, 'playful');
      video.dialogue_accent = oneOf(req.body.accent, 'accent', ['default', 'american', 'british', 'australian', 'latin', 'french'] as const, 'british');
      video.length = int(req.body.length, 'length', 6, 10, 6) === 10 ? 10 : 6;
      video.fps = 24;
      if (video.aspect === 'Square') video.aspect = 'Portrait';
    }
    const ids: string[] = [];
    for (let i = 0; i < count; i++) ids.push(await insertMedia('video', label, { type: 'promptchan-video', video }));
    res.json({ ids });
  });

  // Upload a file made elsewhere (e.g. on the Promptchan website). The body is the raw file.
  // You chose it yourself, so it skips Review and goes straight to the Fanvue vault.
  const UPLOAD_TYPES: Record<string, 'video' | 'image'> = {
    'video/mp4': 'video', 'video/quicktime': 'video', 'video/webm': 'video',
    'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image',
  };
  app.post('/api/media/upload', express.raw({ type: () => true, limit: '300mb' }), async (req, res) => {
    const mime = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    const kind = UPLOAD_TYPES[mime];
    if (!kind) throw new BadRequest(`Unsupported file type "${mime || 'unknown'}". Use MP4/MOV/WebM video or JPG/PNG/WebP photos.`);
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || body.length === 0) throw new BadRequest('The file is empty');
    const rawName = decodeURIComponent(String(req.headers['x-filename'] ?? 'upload'));
    const filename = rawName.replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'upload';
    const label = str(req.headers['x-label'] ? decodeURIComponent(String(req.headers['x-label'])) : undefined, 'label', 80, false) ?? filename;
    const r = await db().query<{ id: string }>(
      `insert into media_items (kind, label, source, status, image_bytes, mime)
       values ($1, $2, $3, 'approved', $4, $5) returning id`,
      [kind, label, JSON.stringify({ type: 'upload', filename }), body, mime],
    );
    res.json({ ids: [r.rows[0]!.id], kind });
  });

  app.post('/api/media/url', async (req, res) => {
    const url = str(req.body.url, 'url', 2000)!;
    if (!/^https:\/\//.test(url)) throw new BadRequest('Use a direct https link');
    const kind = oneOf(req.body.kind, 'kind', ['video', 'image'] as const, 'video');
    const id = await insertMedia(kind, str(req.body.label, 'label', 80, false) ?? 'Added by link', { type: 'url', url });
    res.json({ ids: [id] });
  });

  app.post('/api/media/:id/:action', async (req, res) => {
    const action = oneOf(req.params.action, 'action', ['approve', 'reject', 'retry'] as const);
    const sql = {
      approve: `update media_items set status = 'approved', next_attempt_at = now() where id = $1 and status = 'review'`,
      reject: `update media_items set status = 'rejected' where id = $1 and status in ('review', 'failed', 'pending')`,
      retry: `update media_items set status = case when fanvue_media_uuid is not null then 'uploading'
                when preview_url is not null or image_bytes is not null then 'approved' else 'pending' end,
              attempts = 0, last_error = null, next_attempt_at = now(), locked_until = null,
              idempotency_key = case when preview_url is null and image_bytes is null then gen_random_uuid() else idempotency_key end
              where id = $1 and status = 'failed'`,
    }[action];
    const r = await db().query(sql, [req.params.id]);
    res.json({ changed: r.rowCount });
  });

  // ---- posts ----
  app.get('/api/posts', async (_req, res) => {
    const r = await db().query('select * from posts order by id desc limit 200');
    res.json(r.rows);
  });

  app.post('/api/posts', async (req, res) => {
    const ids = Array.isArray(req.body.mediaIds) ? req.body.mediaIds.map(String) : [];
    if (ids.length < 1 || ids.length > 40) throw new BadRequest('Pick between 1 and 40 media items');
    const price = int(req.body.priceCents, 'price', 0, 100_000, 0);
    if (price !== 0 && price < 300) throw new BadRequest('A paid post must cost at least $3.00');
    const audience = oneOf(req.body.audience, 'audience', ['subscribers', 'followers-and-subscribers'] as const, 'subscribers');
    const caption = str(req.body.caption, 'caption', 4800, false) ?? null;
    let publishAt: Date | null = null;
    if (req.body.publishAt) {
      publishAt = new Date(String(req.body.publishAt));
      if (Number.isNaN(publishAt.getTime())) throw new BadRequest('Publish time is not a valid date');
    }
    const previewId = req.body.previewMediaId ? String(req.body.previewMediaId) : null;
    if (previewId && price === 0) throw new BadRequest('A free preview only makes sense on a paid post');

    const found = await db().query('select id from media_items where id = any($1) and status not in ($2, $3)', [ids, 'failed', 'rejected']);
    if (found.rowCount !== ids.length) throw new BadRequest('Some of those media items are missing, failed or rejected');

    const r = await db().query<{ id: string }>(
      `insert into posts (caption, price_cents, audience, publish_at, media_ids, preview_media_id)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [caption, price || null, audience, publishAt, ids, previewId],
    );
    res.json({ id: r.rows[0]!.id });
  });

  app.post('/api/posts/:id/:action', async (req, res) => {
    const action = oneOf(req.params.action, 'action', ['cancel', 'retry'] as const);
    const r = await db().query(
      action === 'cancel'
        ? `update posts set status = 'cancelled' where id = $1 and status in ('queued', 'failed')`
        : `update posts set status = 'queued', attempts = 0, last_error = null, next_attempt_at = now(), locked_until = null
           where id = $1 and status = 'failed'`,
      [req.params.id],
    );
    res.json({ changed: r.rowCount });
  });

  // ---- errors ----
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof BadRequest) return res.status(400).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
  });

  return app;
}
