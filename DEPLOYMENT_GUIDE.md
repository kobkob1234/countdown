# Production deployment and migration

This release keeps GitHub Pages for the PWA, Vercel Hobby for APIs, Firebase
Realtime Database for data, and cron-job.org as the single one-minute scheduler.
GitHub Actions is a manual smoke/recovery tool only.

The calculated quotas and hard runtime guardrails are documented in
[`REMINDER_FREE_TIER_BUDGET.md`](REMINDER_FREE_TIER_BUDGET.md). Recheck them if
the project grows beyond two profiles or five devices per profile.

## 1. Create staging first

Create a separate Firebase project with two synthetic profiles. Enable:

- Realtime Database
- Firebase Authentication
- Web Push credentials (VAPID)

Deploy the included rules to staging before loading any data:

```bash
firebase use YOUR_STAGING_PROJECT
firebase deploy --only database
```

Do not deploy the new rules to production until the session API is live: the
browser must obtain a Firebase custom token before the rules will admit it.

## 2. Configure Vercel

Create a Firebase service-account key and add these environment variables to
the Vercel project. Never commit their values.

| Variable | Required | Purpose |
| --- | --- | --- |
| `FIREBASE_SERVICE_ACCOUNT` | yes | Complete service-account JSON |
| `FIREBASE_DATABASE_URL` | yes | Realtime Database URL |
| `ALLOWED_USERNAMES` | yes | Exactly two comma-separated existing usernames |
| `CRON_API_KEY` | yes | Random 32-byte-or-longer scheduler secret |
| `VAPID_PUBLIC_KEY` | yes | Web Push public key |
| `VAPID_PRIVATE_KEY` | yes | Web Push private key |
| `VAPID_SUBJECT` | yes | A `mailto:` contact or site URL |
| `APP_URL` | yes | GitHub Pages PWA URL, including its subpath |
| `ALLOWED_WEB_ORIGINS` | recommended | Comma-separated browser origins allowed to call the APIs |
| `NOTIFICATION_ACTION_API_URL` | recommended | `https://YOUR-VERCEL-DOMAIN/api/notification-action` |
| `NOTIFICATION_ACTION_TOKEN_SECRET` | recommended | Random 32-byte secret; falls back to the VAPID private key |

Set the browser API base before the app starts if the production Vercel domain
is not `https://counter-anti.vercel.app`:

```html
<script>window.COUNTDOWN_CONFIG = { apiBaseUrl: 'https://YOUR-VERCEL-DOMAIN' };</script>
```

The production API deployment must be publicly reachable. Disable Vercel
Deployment Protection for the production domain only; every sensitive route
still enforces its own Firebase token, one-time action token, or `x-api-key`.
Preview deployments may remain protected.

The server exposes:

- `POST /api/session`
- `POST /api/cron`
- `POST /api/notification-action`
- `POST /api/push/test`
- `GET /api/health`

## 3. Configure cron-job.org

Create one cron job with:

| Setting | Value |
| --- | --- |
| URL | `https://YOUR-VERCEL-DOMAIN/api/cron` |
| Method | `POST` |
| Header | `x-api-key: YOUR_CRON_API_KEY` |
| Schedule | Every minute |
| Timeout | 30 seconds |
| Failure/recovery alerts | Enabled |

Do not place the secret in the URL or query string. Remove any older cron jobs
and disable any scheduled GitHub Actions sender so there is only one production
trigger.

The function stops before the 30-second timeout, catches up at most 15 minutes,
and records a sanitized heartbeat for the in-app health panel.

## 4. Back up and migrate data

Export production immediately before applying a migration:

```bash
npm run data:export -- --out backups/production-before-v2.json
```

The backup is written with owner-only file permissions. Keep it outside source
control and copy it to protected storage.

Preview the migration first:

```bash
npm run data:migrate:v2
```

Review its counts and warnings. Only then apply it:

```bash
npm run data:migrate:v2 -- --apply
```

The migration is restartable, preserves IDs and user paths, converts planner
arrays into per-block records, and keeps legacy copies. The client dual-reads
legacy data for one release but writes only schema version 2. Keep the legacy
backup read-only for at least seven stable days.

Exam HTML is not blindly re-saved by the server migration. The authenticated
client reads the legacy snapshot once and writes validated structured exam data.
Confirm exam counts and content for both profiles before legacy removal.

## 5. Build and deploy the PWA

```bash
npm ci
npm test
npm run lint
npm run typecheck
npm run build
npm run test:rules
```

`test:rules` starts the local Realtime Database Emulator and requires Java 21
or newer. Pull requests run the same sequence automatically in the `Quality
checks` GitHub workflow, including an isolated Java runtime.

Publish `dist/` through the existing GitHub Pages workflow. The Vite build uses
relative asset URLs, so it remains valid under the repository subpath. The
generated service worker caches the actual hashed build assets and offers a
non-blocking update action instead of reloading while a user may be editing.

## 6. Production verification

For each of the two profiles:

1. Sign in with the existing username.
2. Install the PWA on Android Chrome and enable notifications.
3. Open the notification-health panel and confirm permission, installation,
   subscription, device check-in, and a fresh scheduler run.
4. Use the round-trip test button.
5. Test shared-event and private-task reminders while visible, backgrounded,
   swiped away, and with the screen locked.
6. Confirm snooze affects only the tapping profile and complete cannot update
   the other profile's task.

Run at least 20 timed deliveries. Record arrival latency and verify at least 95%
arrive within 120 seconds, with no duplicate on the same device. Treat a stale
health heartbeat, cron failure email, or a failed test push as a release blocker.

## 7. Rollback

- Redeploy the previous GitHub Pages and Vercel releases.
- Leave legacy nodes in place during the dual-read window.
- Restore the pre-migration export only after comparing the target paths; never
  overwrite newer production writes wholesale.
- Re-enable the previous database rules only together with the previous client.

Username-only access intentionally remains weak identity verification. The
allowlist blocks public listing, arbitrary usernames, cross-profile private data,
and unauthenticated operational writes, but knowledge of either allowed username
is still enough to impersonate that profile.
