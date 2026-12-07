-- fanvue-studio schema. Safe to run repeatedly.

create table if not exists oauth_tokens (
  id                integer primary key default 1 check (id = 1),
  access_token      text,
  access_expires_at timestamptz,
  refresh_token     text not null,
  updated_at        timestamptz not null default now()
);

-- Persona, price presets and caption snippets, edited from the dashboard.
create table if not exists settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);

-- One row per video or photo.
-- status: pending -> submitted (videos) -> generated -> review -> approved -> uploading -> ready
--         or rejected / failed.  With REQUIRE_APPROVAL=false, generated goes straight to approved.
create table if not exists media_items (
  id                     bigserial primary key,
  kind                   text not null check (kind in ('video', 'image')),
  label                  text not null,
  source                 jsonb not null,
  status                 text not null default 'pending',
  idempotency_key        uuid not null default gen_random_uuid(),
  promptchan_request_id  text,
  promptchan_video_id    text,
  promptchan_image_id    text,
  preview_url            text,
  image_bytes            bytea,
  gems_cost              numeric,
  fanvue_media_uuid      text,
  attempts               integer not null default 0,
  last_error             text,
  next_attempt_at        timestamptz not null default now(),
  locked_until           timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create index if not exists media_items_due_idx on media_items (status, next_attempt_at);
-- image_bytes holds any file kept in the database (generated photos, and uploads until they
-- reach Fanvue); mime is its content type.
alter table media_items add column if not exists mime text;

-- One row per Fanvue post (one or many media, free or priced).
-- status: queued -> posted, or failed / cancelled.
create table if not exists posts (
  id               bigserial primary key,
  caption          text,
  price_cents      integer,
  audience         text not null check (audience in ('subscribers', 'followers-and-subscribers')),
  publish_at       timestamptz,
  media_ids        bigint[] not null,
  preview_media_id bigint,
  status           text not null default 'queued',
  fanvue_post_uuid text,
  attempts         integer not null default 0,
  last_error       text,
  next_attempt_at  timestamptz not null default now(),
  locked_until     timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index if not exists posts_due_idx on posts (status, next_attempt_at);

create table if not exists kv (
  key   text primary key,
  value text not null
);
