import { config } from './config';
import { db, kvGet, kvSet } from './db';
import { PermanentError, TransientError, sleep } from './errors';
import { getMediaStatus, uploadMedia } from './fanvue/media';
import { Audience, createPost } from './fanvue/posts';
import { ImageCreate, VideoSubmit, createImage, getGemsBalance, getVideoResult, submitVideo } from './promptchan/client';

export type MediaSource =
  | { type: 'promptchan-video'; video: VideoSubmit }
  | { type: 'promptchan-image'; image: ImageCreate }
  | { type: 'url'; url: string }
  | { type: 'upload'; filename: string };

interface MediaRow {
  id: string;
  kind: 'video' | 'image';
  label: string;
  source: MediaSource;
  status: string;
  idempotency_key: string;
  promptchan_request_id: string | null;
  preview_url: string | null;
  image_bytes: Buffer | null;
  fanvue_media_uuid: string | null;
  attempts: number;
}

interface PostRow {
  id: string;
  caption: string | null;
  price_cents: number | null;
  audience: Audience;
  publish_at: Date | null;
  media_ids: string[];
  preview_media_id: string | null;
  attempts: number;
}

type Outcome = { kind: 'advance'; status: string; set?: Record<string, unknown> } | { kind: 'wait'; ms: number };

const MEDIA_WORKING = ['pending', 'submitted', 'approved', 'uploading'];
const SUBMIT_GAP_MS = 61_000; // Promptchan: one video submit a minute
const log = (what: string, msg: string) => console.log(`${new Date().toISOString()} [${what}] ${msg}`);

export function withDisclosure(caption: string | null | undefined): string {
  const tag = config.pipeline.disclosureTag();
  const text = (caption ?? '').trim();
  if (!tag || text.toLowerCase().includes(tag.toLowerCase())) return text;
  return text ? `${text}\n\n${tag}` : tag;
}

async function claim<T>(table: 'media_items' | 'posts', statuses: string[]): Promise<T | undefined> {
  const r = await db().query(
    `update ${table} set locked_until = now() + interval '15 minutes'
     where id = (select id from ${table}
       where status = any($1) and next_attempt_at <= now() and (locked_until is null or locked_until < now())
       order by next_attempt_at asc, id asc limit 1 for update skip locked)
     returning *`,
    [statuses],
  );
  return r.rows[0] as T | undefined;
}

async function save(table: 'media_items' | 'posts', id: string, fields: Record<string, unknown>) {
  const keys = Object.keys(fields);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`);
  await db().query(
    `update ${table} set ${[...sets, 'updated_at = now()', 'locked_until = null'].join(', ')} where id = $1`,
    [id, ...keys.map((k) => fields[k])],
  );
}

async function ensureGems(): Promise<Outcome | undefined> {
  const gems = await getGemsBalance();
  if (gems !== undefined) await kvSet('promptchan_gems', String(gems));
  if (gems !== undefined && gems < config.promptchan.minGemsReserve()) return { kind: 'wait', ms: 3_600_000 };
  return undefined;
}

const afterGenerate = () => (config.pipeline.requireApproval() ? 'review' : 'approved');

async function mediaBytes(m: MediaRow): Promise<Uint8Array | 'expired'> {
  if (m.image_bytes) return new Uint8Array(m.image_bytes);
  if (!m.preview_url) throw new PermanentError('Nothing to upload');
  const res = await fetch(m.preview_url);
  if ((res.status === 403 || res.status === 404 || res.status === 400) && m.source.type === 'promptchan-video') {
    return 'expired';
  }
  if (!res.ok) throw new TransientError(`Download answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function mediaStep(m: MediaRow): Promise<Outcome> {
  switch (m.status) {
    case 'pending': {
      const src = m.source;
      if (src.type === 'url') return { kind: 'advance', status: afterGenerate(), set: { preview_url: src.url } };
      if (src.type === 'upload') return { kind: 'advance', status: 'approved' }; // normally inserted as approved
      const low = await ensureGems();
      if (low) {
        log(`media ${m.id}`, 'Gems below reserve; waiting an hour');
        return low;
      }
      if (src.type === 'promptchan-video') {
        const gap = Date.now() - Number((await kvGet('promptchan_last_submit')) ?? 0);
        if (gap < SUBMIT_GAP_MS) return { kind: 'wait', ms: SUBMIT_GAP_MS - gap };
        await kvSet('promptchan_last_submit', String(Date.now()));
        const sub = await submitVideo(src.video, m.idempotency_key);
        log(`media ${m.id}`, `video submitted (${sub.request_id})`);
        return {
          kind: 'advance',
          status: 'submitted',
          set: { promptchan_request_id: sub.request_id, gems_cost: sub.gems_cost ?? null },
        };
      }
      const img = await createImage({ ...src.image, count: 1, save_to_gallery: true }, m.idempotency_key);
      // A gallery save answers with signed links (image_urls) instead of base64 images.
      let bytes: Buffer;
      if (img.images?.[0]) {
        bytes = Buffer.from(img.images[0].replace(/^data:[^,]+,/, ''), 'base64');
      } else if (img.image_urls?.[0]) {
        const dl = await fetch(img.image_urls[0]);
        if (!dl.ok) throw new TransientError(`Saved image download answered ${dl.status}`);
        bytes = Buffer.from(await dl.arrayBuffer());
      } else {
        throw new PermanentError('Promptchan returned no image');
      }
      log(`media ${m.id}`, `photo generated (${img.image_ids?.[0] ?? 'no id'})`);
      if (typeof img.gems === 'number') await kvSet('promptchan_gems', String(img.gems));
      return {
        kind: 'advance',
        status: afterGenerate(),
        set: {
          image_bytes: bytes,
          mime: 'image/jpeg',
          promptchan_image_id: img.image_ids?.[0] ?? null,
          gems_cost: img.gems_cost ?? null,
        },
      };
    }

    case 'submitted': {
      const r = await getVideoResult(m.promptchan_request_id as string);
      if (r.status === 'processing') return { kind: 'wait', ms: 20_000 };
      if (r.status === 'success' && 'video' in r && Array.isArray(r.video) && r.video[0]) {
        log(`media ${m.id}`, 'video ready for review');
        return {
          kind: 'advance',
          status: afterGenerate(),
          set: { preview_url: r.video[0], promptchan_video_id: r.video_id },
        };
      }
      throw new PermanentError(`Promptchan render did not succeed: ${JSON.stringify(r)}`);
    }

    case 'approved': {
      const bytes = await mediaBytes(m);
      if (bytes === 'expired') {
        // Promptchan links last 48 h: fetch a fresh one, then come back here.
        const r = await getVideoResult(m.promptchan_request_id as string);
        if (r.status === 'success' && 'video' in r && Array.isArray(r.video) && r.video[0]) {
          await save('media_items', m.id, { preview_url: r.video[0] });
          return { kind: 'wait', ms: 0 };
        }
        throw new PermanentError('Video link expired and no fresh link was available');
      }
      const filename =
        m.source.type === 'upload' ? m.source.filename : `media-${m.id}.${m.kind === 'image' ? 'jpg' : 'mp4'}`;
      const uuid = await uploadMedia(bytes, filename, m.label.slice(0, 80), m.kind);
      log(`media ${m.id}`, `uploaded to Fanvue vault (${uuid})`);
      return { kind: 'advance', status: 'uploading', set: { fanvue_media_uuid: uuid } };
    }

    case 'uploading': {
      const s = await getMediaStatus(m.fanvue_media_uuid as string);
      if (s.status === 'ready') {
        // Uploaded videos now live in the Fanvue vault: drop the database copy to keep Postgres small.
        return { kind: 'advance', status: 'ready', set: m.kind === 'video' ? { image_bytes: null } : {} };
      }
      if (s.status === 'error') throw new PermanentError(`Fanvue media error: ${s.errorReason ?? 'unknown'}`);
      return { kind: 'wait', ms: 15_000 };
    }
  }
  throw new PermanentError(`Unexpected media status ${m.status}`);
}

async function postStep(p: PostRow): Promise<Outcome> {
  const r = await db().query<{ id: string; status: string; fanvue_media_uuid: string | null }>(
    'select id, status, fanvue_media_uuid from media_items where id = any($1)',
    [p.media_ids],
  );
  const bad = r.rows.filter((x) => ['failed', 'rejected'].includes(x.status));
  if (bad.length || r.rows.length !== p.media_ids.length) {
    throw new PermanentError(`Media ${bad.map((b) => b.id).join(', ') || '(missing)'} failed or was rejected`);
  }
  if (r.rows.some((x) => x.status !== 'ready')) return { kind: 'wait', ms: 30_000 };

  const now = Date.now();
  const publishAt = p.publish_at?.getTime();
  const lead = config.pipeline.postLeadHours() * 3_600_000;
  if (publishAt && publishAt - lead > now) return { kind: 'wait', ms: Math.min(publishAt - lead - now, 3_600_000) };

  const byId = new Map(r.rows.map((x) => [String(x.id), x.fanvue_media_uuid as string]));
  const preview = p.preview_media_id ? byId.get(String(p.preview_media_id)) : undefined;
  const post = await createPost({
    text: withDisclosure(p.caption),
    mediaUuids: p.media_ids.map((id) => byId.get(String(id)) as string),
    mediaPreviewUuid: preview,
    price: p.price_cents && p.price_cents > 0 ? p.price_cents : undefined,
    audience: p.audience,
    publishAt: publishAt && publishAt > now + 60_000 ? new Date(publishAt).toISOString() : undefined,
  });
  log(`post ${p.id}`, `created on Fanvue (${post.uuid})`);
  return { kind: 'advance', status: 'posted', set: { fanvue_post_uuid: post.uuid } };
}

async function run<T extends { id: string; status?: string; attempts: number }>(
  table: 'media_items' | 'posts',
  row: T,
  step: (r: T) => Promise<Outcome>,
) {
  const label = `${table === 'posts' ? 'post' : 'media'} ${row.id}`;
  try {
    const out = await step(row);
    if (out.kind === 'advance') {
      await save(table, row.id, { ...out.set, status: out.status, attempts: 0, last_error: null, next_attempt_at: new Date() });
    } else {
      await save(table, row.id, { next_attempt_at: new Date(Date.now() + out.ms) });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const attempts = row.attempts + 1;
    if (err instanceof PermanentError || attempts >= config.pipeline.maxAttempts()) {
      log(label, `FAILED: ${msg}`);
      await save(table, row.id, { status: 'failed', attempts, last_error: msg });
      return;
    }
    const wait =
      err instanceof TransientError && err.retryAfterMs !== undefined
        ? err.retryAfterMs
        : Math.min(3_600_000, 30_000 * 2 ** (attempts - 1));
    log(label, `retry in ${Math.round(wait / 1000)}s: ${msg}`);
    await save(table, row.id, { attempts, last_error: msg, next_attempt_at: new Date(Date.now() + wait) });
  }
}

/** Does at most one unit of work. Returns false when nothing was due. */
export async function tick(): Promise<boolean> {
  const m = await claim<MediaRow>('media_items', MEDIA_WORKING);
  if (m) {
    await run('media_items', m, mediaStep);
    return true;
  }
  const p = await claim<PostRow>('posts', ['queued']);
  if (p) {
    await run('posts', p, postStep);
    return true;
  }
  return false;
}

export async function workerLoop(shouldStop: () => boolean) {
  while (!shouldStop()) {
    const worked = await tick().catch((err) => {
      console.error('worker error', err);
      return false;
    });
    if (!worked) await sleep(config.pipeline.pollIntervalMs());
  }
}
