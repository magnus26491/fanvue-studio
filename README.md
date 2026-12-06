# Studio

Private dashboard and worker for an AI persona on Fanvue:
create photos and videos of one consistent character on Promptchan, review them, and post
them to Fanvue as free teasers, paid singles or bundles, on a schedule.

## How it works

```
Create (photos / videos / by link)
   -> Promptchan renders (videos one a minute, Gems balance checked)
   -> Review: approve or reject            (nothing reaches Fanvue unapproved)
   -> uploaded to the Fanvue vault -> "ready" in Library
Library: tick ready items -> Posts: price preset, caption, schedule -> Fanvue post
```

One Railway service runs both the web dashboard and the worker; all state is in Postgres,
so restarts and redeploys resume where they stopped. Keep it at one replica.

## Railway variables (service `studio`)

| Variable | |
|---|---|
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `DASHBOARD_PASSWORD` | Login password. Change it any time. |
| `SESSION_SECRET` | Long random string. Changing it logs everyone out. |
| `FANVUE_CLIENT_ID`, `FANVUE_CLIENT_SECRET` | From the Fanvue app (type: API only). |
| `PROMPTCHAN_API_KEY` | Optional; without it use "Add something you made yourself". |
| `REQUIRE_APPROVAL` | `true` (default): every item waits in Review. |
| `DISCLOSURE_TAG` | Added to captions (default `#AI`). |
| `PROMPTCHAN_MIN_GEMS` | Stop generating below this balance (default 50). |
| `FANVUE_TOKEN_AUTH` | Set to `post` if connecting Fanvue fails with `invalid_client`. |
| `FANVUE_PATH_PREFIX` | Set to `/v1` if Fanvue answers 404/410 on uploads or posts. |

Fanvue app redirect URI: `https://<your-domain>/oauth/callback`.

## First run

1. Log in, click **Connect Fanvue** (top right), approve.
2. Settings → Persona: copy the reference portrait prompt, make her on the Promptchan
   website, save the best image, paste its image id into **Character image id**.
3. Paste the bio into your Fanvue profile (it says she's AI, which Fanvue requires).
4. Create a first batch of photos, review, build a free teaser post.

## Safety rails built in

- Password login, signed session cookies, lockout after 8 wrong passwords, `noindex`.
- Persona age must be 21+; every prompt carries a negative prompt against young-looking output.
- `#AI` disclosure on every caption; nothing posts without your approval.
- Video submits use idempotency keys (no double charges); post creation is never retried
  on an ambiguous error (no double posts).
