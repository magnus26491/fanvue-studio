import { config } from '../config';
import { PermanentError, TransientError, readBody, retryAfterMs } from '../errors';

/** POST /api/external/video_v4/submit fields this app sends (Promptchan refuses unknown fields). */
export interface VideoSubmit {
  video_model: 'auto' | 'v4' | 'v4-voice';
  image_id?: string;
  character_image_id?: string;
  model?: string;
  prompt?: string;
  pose?: string;
  aspect?: 'Portrait' | 'Wide' | 'Square';
  seed?: number;
  age_slider?: number;
  dialogue?: string;
  dialogue_tone?: 'neutral' | 'seductive' | 'whisper' | 'playful';
  dialogue_accent?: 'default' | 'american' | 'british' | 'australian' | 'latin' | 'french';
  length?: 6 | 10;
  fps?: 24 | 48;
}

/** POST /api/external/create fields this app sends. */
export interface ImageCreate {
  model: string;
  prompt: string;
  negative_prompt?: string;
  poses?: string[];
  filter?: string;
  emotion?: string;
  aspect?: 'Portrait' | 'Wide' | 'Square';
  count?: number;
  seed?: number;
  character_image_id?: string;
  save_to_gallery?: boolean;
}

export interface ImageResult {
  images?: string[];
  image_urls?: string[];
  image_ids: string[];
  saved?: boolean;
  gems_cost?: number;
  gems?: number;
}

export type VideoResult =
  | { status: 'processing' }
  | { status: 'success'; video: string[]; video_id: string; gems?: number }
  | { status: string; [k: string]: unknown };

interface PromptchanError {
  error?: string;
  code?: string;
  retryable?: boolean;
  reason?: string;
}

export const promptchanEnabled = () => Boolean(config.promptchan.apiKey());

async function call<T>(
  host: string,
  path: string,
  init: { method?: string; body?: unknown; idempotencyKey?: string } = {},
): Promise<T> {
  const key = config.promptchan.apiKey();
  if (!key) throw new PermanentError('PROMPTCHAN_API_KEY is not set');
  const headers: Record<string, string> = { 'x-api-key': key };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey;

  const res = await fetch(new URL(path, host), {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const payload = await readBody(res);
  if (res.ok) return payload as T;

  const e = (typeof payload === 'object' && payload ? payload : {}) as PromptchanError;
  const rid = res.headers.get('x-request-id');
  const msg = `Promptchan ${res.status} ${e.code ?? ''}${e.reason ? ` (${e.reason})` : ''}: ${
    e.error ?? JSON.stringify(payload)
  }${rid ? ` [request ${rid}]` : ''}`;
  if (e.retryable || [429, 502, 503].includes(res.status) || e.code === 'idempotency_in_progress') {
    throw new TransientError(msg, retryAfterMs(res));
  }
  throw new PermanentError(msg);
}

export async function getGemsBalance(): Promise<number | undefined> {
  const acct = await call<Record<string, unknown>>(config.promptchan.imageHost(), '/api/external/account');
  return typeof acct.gems === 'number' ? acct.gems : undefined;
}

export const submitVideo = (body: VideoSubmit, idempotencyKey: string) =>
  call<{ request_id: string; gems_cost?: number }>(config.promptchan.videoHost(), '/api/external/video_v4/submit', {
    method: 'POST',
    body,
    idempotencyKey,
  });

export const getVideoResult = (requestId: string) =>
  call<VideoResult>(config.promptchan.videoHost(), `/api/external/video_v4/result/${encodeURIComponent(requestId)}`);

export const createImage = (body: ImageCreate, idempotencyKey: string) =>
  call<ImageResult>(config.promptchan.imageHost(), '/api/external/create', { method: 'POST', body, idempotencyKey });
