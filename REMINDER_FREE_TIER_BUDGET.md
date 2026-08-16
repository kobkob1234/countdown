# Reminder free-tier budget

This project is intentionally sized for two trusted profiles on free service
plans. The production scheduler is one cron-job.org job that calls the Vercel
`POST /api/cron` endpoint once per minute.

## Monthly envelope

| Resource | Designed maximum | Free allowance | Guardrail |
| --- | ---: | ---: | --- |
| Vercel function invocations | 43,200 / 30 days | 1,000,000 | One production scheduler; GitHub Actions is manual only |
| Vercel scheduler memory | 180 GB-hours | 360 GB-hours | 7.5s core ceiling on the fixed 2 GB Hobby function |
| Vercel cron wall time | 12 seconds | 5 minutes with Fluid Compute | `vercel.json` hard stop; cron-job.org stops at 30 seconds |
| Firebase simultaneous connections | At most 12 reminder-related devices/server connections | 100 | Exactly two users and at most five push devices per user |
| Firebase Realtime Database storage | Operational records retained for seven days | 1 GB | Six-hour cleanup lease and 600 batched deletions per cleanup |
| Firebase downloads | Narrow per-user paths only | 10 GB/month | Never scan the whole `users` tree during minute runs |
| cron-job.org executions | 60/hour | 60/hour | Exactly one job, every minute |
| GitHub Actions scheduled usage | 0 | Public standard runners are free | `workflow_dispatch` only; no continuous loop |

The 180 GB-hour scheduler estimate is deliberately based on every one of the
43,200 monthly runs consuming the full core deadline. Normal runs should be far
shorter. The remaining half of the Vercel Hobby memory allowance is reserved for
cold starts, maintenance, sessions, health checks, action taps and push tests.

## Runtime protections

- `ALLOWED_USERNAMES` must contain exactly two unique usernames. The sender
  refuses to scan an unbounded public user collection.
- At most five valid VAPID subscriptions are processed per profile, newest
  first. Invalid subscription records are removed.
- The reminder catch-up window is capped at 15 minutes and the core run budget
  is capped at 7.5 seconds even if an environment variable asks for more.
- Delivery claims are per occurrence and per device. A successful device is not
  resent while a failed device remains independently retryable.
- Notification action tokens are deterministic opaque HMACs for an occurrence,
  stored only as hashes, so repeat scans do not create duplicate token records.
- Cleanup runs at most once every six hours, reads only operational subpaths,
  batches deletions, and stops at 600 records per pass.
- Operational runs and push tests expire after seven days. Snooze and action
  records are also removed after expiry.

## External plan references

- Vercel Hobby limits: https://vercel.com/docs/plans/hobby
- Vercel Functions usage: https://vercel.com/docs/functions/usage-and-pricing
- Vercel cron limitations: https://vercel.com/docs/cron-jobs/usage-and-pricing
- Firebase Realtime Database pricing: https://firebase.google.com/pricing
- Firebase Realtime Database limits: https://firebase.google.com/docs/database/usage/limits
- cron-job.org FAQ: https://cron-job.org/en/faq/
- GitHub Actions billing: https://docs.github.com/en/actions/concepts/billing-and-usage

These quotas can change. Recheck this budget before a major rollout or when the
number of profiles/devices changes. Vercel and Firebase usage alerts should stay
enabled; a quota warning is a release incident, not a reason to silently skip
reminders.
