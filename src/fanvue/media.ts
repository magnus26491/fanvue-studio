import { PermanentError, TransientError, retryAfterMs, sleep } from '../errors';
import { fanvue } from './client';

interface UploadSession {
  mediaUuid: string;
  uploadId: string;
  partSize: number;
  maxParts: number;
  totalParts: number | null;
}

interface PartUrls {
  partSize: number;
  parts: { partNumber: number; url: string }[];
}

export interface MediaStatus {
  uuid?: string;
  status: 'processing' | 'ready' | 'error' | string;
  errorReason?: string;
}

const URL_BATCH = 10; // signed URLs expire, so fetch them a few parts at a time

async function putPart(url: string, bytes: Uint8Array): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    // No Authorization header here: the URL is pre-signed cloud storage.
    const res = await fetch(url, { method: 'PUT', body: bytes });
    if (res.ok) {
      const etag = res.headers.get('etag');
      if (!etag) throw new PermanentError('Storage accepted a part but returned no ETag');
      return etag;
    }
    if (attempt >= 4 || res.status < 500) {
      throw new TransientError(`Part upload failed with ${res.status}`, retryAfterMs(res));
    }
    await sleep(1000 * 2 ** attempt);
  }
}

/** Uploads a file to the Fanvue vault and returns its mediaUuid (still processing). */
export async function uploadMedia(
  bytes: Uint8Array,
  filename: string,
  name: string,
  mediaType: 'video' | 'image' = 'video',
): Promise<string> {
  const session = await fanvue<UploadSession>({
    method: 'POST',
    path: '/media/uploads',
    body: { name, filename, mediaType, sizeBytes: bytes.byteLength },
  });

  const totalParts = session.totalParts ?? Math.ceil(bytes.byteLength / session.partSize);
  if (totalParts > session.maxParts) {
    throw new PermanentError(`File needs ${totalParts} parts; Fanvue allows ${session.maxParts}`);
  }

  const etags: { PartNumber: number; ETag: string }[] = [];
  for (let from = 1; from <= totalParts; from += URL_BATCH) {
    const to = Math.min(totalParts, from + URL_BATCH - 1);
    const batch = await fanvue<PartUrls>({
      path: `/media/uploads/${session.uploadId}/parts/urls`,
      query: { from, to },
    });
    for (const part of batch.parts) {
      const start = (part.partNumber - 1) * session.partSize;
      const slice = bytes.subarray(start, Math.min(bytes.byteLength, start + session.partSize));
      etags.push({ PartNumber: part.partNumber, ETag: await putPart(part.url, slice) });
    }
  }

  await fanvue({
    method: 'PATCH',
    path: `/media/uploads/${session.uploadId}`,
    body: { parts: etags.sort((a, b) => a.PartNumber - b.PartNumber) },
  });
  return session.mediaUuid;
}

export async function getMediaStatus(mediaUuid: string): Promise<MediaStatus> {
  return fanvue<MediaStatus>({ path: `/media/${mediaUuid}`, query: { variants: 'thumbnail,main' } });
}
