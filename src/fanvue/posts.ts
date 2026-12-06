import { fanvue } from './client';

export type Audience = 'subscribers' | 'followers-and-subscribers';

export interface CreatePostInput {
  text?: string;
  mediaUuids?: string[];
  mediaPreviewUuid?: string;
  /** Cents. Fanvue's minimum is 300 and a price needs media attached. */
  price?: number;
  audience: Audience;
  /** ISO 8601. Fanvue publishes the post at this time. */
  publishAt?: string;
  expiresAt?: string;
}

export interface Post {
  uuid: string;
  publishAt: string | null;
  publishedAt: string | null;
}

export async function createPost(input: CreatePostInput): Promise<Post> {
  // Not idempotent: a 502 is not retried here, to avoid publishing twice.
  return fanvue<Post>({ method: 'POST', path: '/posts', body: input, idempotent: false });
}
