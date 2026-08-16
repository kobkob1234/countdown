/**
 * Shared push-reminder core.
 *
 * Imported by BOTH entry points so the reminder logic can never drift:
 *   - api/cron.js                         (Vercel serverless / cron-job.org)
 *   - tools/push-sender/send-reminders.mjs (GitHub Actions)
 *
 * `db` (firebase-admin database) and `webpush` are INJECTED via initCore(),
 * so this module requires no third-party node_modules of its own and resolves
 * cleanly from either location. Each entry point does its own credential/VAPID
 * setup and calls initCore() before runCheck().
 */
const crypto = require('crypto');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Config read from env (identical env-var names in both environments).
const TRIGGER_WINDOW_MS = process.env.TRIGGER_WINDOW_MS;
const DRY_RUN = process.env.DRY_RUN;
const NOTIFICATION_ACTION_API_URL = String(process.env.NOTIFICATION_ACTION_API_URL || '').trim();
const ACTION_TOKEN_SECRET = String(
  process.env.NOTIFICATION_ACTION_TOKEN_SECRET || process.env.VAPID_PRIVATE_KEY || ''
).trim();
const REMIND_AGAIN_DELAY_MINUTES = Number.parseInt(process.env.REMIND_AGAIN_DELAY_MINUTES || '10', 10) || 10;
const REMIND_AGAIN_TOKEN_TTL_MS = 30 * 60 * 1000;        // 30 min (token lifetime)
const REMIND_AGAIN_SENDING_STALE_MS = 3 * 60 * 1000;     // 3 min (recover orphaned 'sending' items)
const MAX_CONFIGURED_USERS = 2;
const MAX_SUBSCRIPTIONS_PER_USER = Math.min(
  Math.max(Number.parseInt(process.env.MAX_PUSH_DEVICES_PER_USER || '5', 10) || 5, 1),
  5
);
const MAX_REMINDER_READ_BYTES = 128 * 1024;

function normalizeAppUrl(input) {
  const u = new URL(input || 'http://localhost/');
  u.hash = '';
  u.search = '';
  if (!u.pathname.endsWith('/')) u.pathname = `${u.pathname}/`;
  return u;
}

const MAX_CATCH_UP_MS = 15 * 60 * 1000;
const requestedWindowMs = Number.parseInt(TRIGGER_WINDOW_MS || '120000', 10);
const WINDOW_MS = Math.min(Math.max(requestedWindowMs || 120000, 60000), MAX_CATCH_UP_MS);
// At one invocation per minute, a 7.5-second ceiling on a 2 GB Hobby function
// is 180 GB-hours per 30 days. That leaves half of Vercel's 360 GB-hour allowance
// for cold starts, health checks, session calls, push tests and maintenance.
const MAX_RUN_BUDGET_MS = 7500;
const RUN_BUDGET_MS = Math.min(
  Math.max(Number.parseInt(process.env.REMINDER_RUN_BUDGET_MS || '6500', 10) || 6500, 3000),
  MAX_RUN_BUDGET_MS
);
const isDryRun = String(DRY_RUN || '').toLowerCase() === 'true';

// Injected by initCore() before runCheck() / cleanupOldPushSent() are called.
let db = null;
let webpush = null;
let APP_URL = normalizeAppUrl('http://localhost/');
let activeRunDeadline = Infinity;
let activeReadBytes = 0;

function initCore({ db: database, webpush: wp, appUrl }) {
  db = database;
  webpush = wp;
  APP_URL = normalizeAppUrl(appUrl);
}

function normalizeUserId(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

function configuredUserIds() {
  const targetUser = normalizeUserId(process.env.PUSH_TARGET_USER);
  if (targetUser) return [targetUser];

  const configured = String(process.env.ALLOWED_USERNAMES || '')
    .split(',')
    .map(normalizeUserId)
    .filter(Boolean);
  const unique = [...new Set(configured)];
  if (unique.length !== MAX_CONFIGURED_USERS) {
    throw new Error('ALLOWED_USERNAMES must contain exactly two unique usernames');
  }
  return unique;
}

async function readReminderPath(path) {
  const snapshot = await db.ref(path).once('value');
  const value = snapshot.val();
  try {
    activeReadBytes += Buffer.byteLength(JSON.stringify(value ?? null), 'utf8');
  } catch {
    activeReadBytes = MAX_REMINDER_READ_BYTES;
  }
  return value;
}

function hasRunCapacity(reserveMs = 1000) {
  return Date.now() < activeRunDeadline - reserveMs
    && activeReadBytes <= MAX_REMINDER_READ_BYTES;
}

function isValidSubscription(sub) {
  return sub && typeof sub.endpoint === 'string' && sub.keys && sub.keys.p256dh && sub.keys.auth;
}

function hashKey(input) {
  return crypto.createHash('sha256').update(String(input || '')).digest('base64url');
}

function parseIsoMillis(iso) {
  const t = Date.parse(String(iso || ''));
  return Number.isFinite(t) ? t : null;
}

// Helper to get offset for a specific date in a specific timezone
function getZoneOffsetMs(dateObj, timeZone = 'Asia/Jerusalem') {
  try {
    const str = dateObj.toLocaleString('en-US', { timeZone, timeZoneName: 'longOffset' });
    const match = str.match(/GMT([+-]\d+)(?::(\d+))?/);
    if (!match) return 0;
    const hours = Number(match[1]);
    const minutes = Number(match[2] || 0);
    return (hours * 60 + (hours < 0 ? -minutes : minutes)) * 60 * 1000;
  } catch {
    // DST-aware fallback for Israel: UTC+2 in winter, UTC+3 in summer
    // Israel DST roughly runs from last Friday of March to last Sunday of October
    const month = dateObj.getMonth(); // 0-indexed
    const isLikelySummer = month >= 3 && month <= 9; // April (3) through October (9)
    return isLikelySummer ? 3 * 60 * 60 * 1000 : 2 * 60 * 60 * 1000;
  }
}

function parsePlannerStart(block) {
  if (!block) return null;
  // Fix #7: Prefer ISO8601 startAt if available (includes timezone)
  if (block.startAt) {
    const ts = parseIsoMillis(block.startAt);
    if (Number.isFinite(ts)) return ts;
  }
  if (!block.date || !block.start) return null;
  const parts = String(block.date).split('-').map(Number);
  if (parts.length !== 3) return null;
  const [year, month, day] = parts;
  if (!year || !month || !day) return null;
  const [h, m] = String(block.start).split(':').map(Number);
  if (!Number.isFinite(h)) return null;

  // We interpret the planner date/time to be in Israel Time (Wall Time).
  // First, construct a UTC date with these exact components.
  const wallDate = new Date(Date.UTC(year, month - 1, day, h, Number.isFinite(m) ? m : 0, 0, 0));

  // Find the offset of this time in Israel
  const israelOffsetMs = getZoneOffsetMs(wallDate);

  // Subtract offset to get the actual UTC timestamp
  return Number.isNaN(wallDate.getTime()) ? null : wallDate.getTime() - israelOffsetMs;
}

function formatPlannerWhen(startMs) {
  if (!Number.isFinite(startMs)) return '';
  try {
    return new Date(startMs).toLocaleString('he-IL', {
      timeZone: 'Asia/Jerusalem',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return new Date(startMs).toISOString();
  }
}

function isImportedEvent(evt) {
  if (!evt) return false;
  if (evt.externalId) return true;
  return typeof evt.notes === 'string' && evt.notes.includes('[Imported');
}

const RECURRENCE_UNIT_LABELS = {
  days: true, weeks: true, months: true, years: true
};

function parseRecurrenceValue(value) {
  if (!value) return { type: 'none' };
  if (typeof value === 'string') {
    if (value === 'none') return { type: 'none' };
    if (value.startsWith('custom:')) {
      const parts = value.split(':');
      const interval = Number.parseInt(parts[1], 10);
      const unit = parts[2];
      if (Number.isFinite(interval) && interval > 0 && RECURRENCE_UNIT_LABELS[unit]) {
        return { type: 'custom', interval, unit };
      }
      return { type: 'none' };
    }
    return { type: value };
  }
  if (typeof value === 'object' && value.type === 'custom') {
    const interval = Number.parseInt(value.interval, 10);
    const unit = value.unit;
    if (Number.isFinite(interval) && interval > 0 && RECURRENCE_UNIT_LABELS[unit]) {
      return { type: 'custom', interval, unit };
    }
  }
  return { type: 'none' };
}

function addMonthsClamped(date, amount) {
  const next = new Date(date);
  const originalDay = next.getDate();
  next.setDate(1);
  next.setMonth(next.getMonth() + amount);
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
  next.setDate(Math.min(originalDay, lastDay));
  return next;
}

function addYearsClamped(date, amount) {
  const next = new Date(date);
  const month = next.getMonth();
  const day = next.getDate();
  next.setDate(1);
  next.setFullYear(next.getFullYear() + amount);
  next.setMonth(month);
  const lastDay = new Date(next.getFullYear(), month + 1, 0).getDate();
  next.setDate(Math.min(day, lastDay));
  return next;
}

function getOccurrencesToCheck(baseIso, recurrence, nowMs, maxReminderMs) {
  const parsedRecurrence = parseRecurrenceValue(recurrence);
  const type = parsedRecurrence.type || 'none';
  if (type === 'none') return [new Date(baseIso)];

  let base = baseIso ? new Date(baseIso) : new Date();
  if (Number.isNaN(base.getTime())) return [];

  const advance = (date) => {
    const next = new Date(date);
    switch (type) {
      case 'daily': next.setDate(next.getDate() + 1); break;
      case 'weekdays':
        do { next.setDate(next.getDate() + 1); } while (next.getDay() === 5 || next.getDay() === 6);
        break;
      case 'weekly': next.setDate(next.getDate() + 7); break;
      case 'biweekly': next.setDate(next.getDate() + 14); break;
      case 'monthly': return addMonthsClamped(next, 1);
      case 'yearly': return addYearsClamped(next, 1);
      case 'custom':
        if (!parsedRecurrence.interval || !parsedRecurrence.unit) return null;
        if (parsedRecurrence.unit === 'days') next.setDate(next.getDate() + parsedRecurrence.interval);
        else if (parsedRecurrence.unit === 'weeks') next.setDate(next.getDate() + (parsedRecurrence.interval * 7));
        else if (parsedRecurrence.unit === 'months') return addMonthsClamped(next, parsedRecurrence.interval);
        else if (parsedRecurrence.unit === 'years') return addYearsClamped(next, parsedRecurrence.interval);
        else return null;
        break;
      default: return null;
    }
    return next;
  };

  const maxFutureTime = nowMs + maxReminderMs + 2 * WINDOW_MS;
  const occurrences = [base];
  
  let next = advance(base);
  let iterations = 0;
  
  while (next && next.getTime() <= maxFutureTime && iterations < 10000) {
    occurrences.push(next);
    next = advance(next);
    iterations++;
  }
  
  return occurrences;
}

function formatReminderOffset(minutes) {
  const m = Number(minutes) || 0;
  if (m >= 10080) {
    const weeks = Math.round(m / 10080);
    return weeks === 1 ? 'שבוע' : `${weeks} שבועות`;
  }
  if (m >= 1440) {
    const days = Math.round(m / 1440);
    return days === 1 ? 'יום' : `${days} ימים`;
  }
  if (m >= 60) {
    const hours = Math.round(m / 60);
    return hours === 1 ? 'שעה' : `${hours} שעות`;
  }
  return m === 1 ? 'דקה' : `${m} דקות`;
}

function normalizeTaskReminders(reminders, legacyReminder = null) {
  const MAX_REMINDERS = 3;
  const MAX_MINUTES = 10080;
  const source = [];
  if (Array.isArray(reminders)) source.push(...reminders);
  if (legacyReminder !== null && legacyReminder !== undefined && legacyReminder !== '') source.push(legacyReminder);

  const unique = [];
  source.forEach((value) => {
    const minutes = Number.parseInt(value, 10);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_MINUTES) return;
    if (!unique.includes(minutes)) unique.push(minutes);
  });

  unique.sort((a, b) => a - b);
  return unique.slice(0, MAX_REMINDERS);
}

async function claimOnce(path) {
  const ref = db.ref(path);
  const now = Date.now();
  const SENDING_STALE_MS = 5 * 60 * 1000; // 5 minutes - allow takeover of stale claims
  // Unique run ID to verify we own the claim after transaction
  const runId = `${process.pid}-${now}-${Math.random().toString(36).slice(2, 8)}`;

  const res = await ref.transaction((cur) => {
    // Already sent successfully - skip
    if (cur && cur.status === 'sent') return undefined;

    // Terminal device states never retry.
    if (cur && (cur.status === 'invalid-subscription' || cur.status === 'expired')) return undefined;

    // Another process claimed it - check if stale
    if (cur && cur.status === 'sending') {
      const ts = Number(cur.ts) || 0;
      // If claim is recent, don't take over
      if (ts && (now - ts) < SENDING_STALE_MS) return undefined;
      // Otherwise, take over the stale claim (log it)
      console.log(`[push] Taking over stale claim at ${path} (age: ${Math.round((now - ts) / 1000)}s)`);
    }

    return { status: 'sending', ts: now, runId };
  });

  // Verify we actually own the claim (prevents race where two instances both "committed")
  if (res.committed) {
    const snap = await ref.once('value');
    const val = snap.val();
    if (!val || val.runId !== runId) {
      // Another process won the race
      return { committed: false, ref };
    }
  }

  return { committed: !!res.committed, ref };
}

async function markSent(ref, extra = {}) {
  await ref.set({ status: 'sent', ts: Date.now(), ...extra });
}

// Fix #10: Mark as transient (retryable) for 5xx errors, failed only for permanent 4xx
async function markFailed(ref, statusCode, extra = {}) {
  const isPermanent = statusCode === 404 || statusCode === 410;
  const status = isPermanent ? 'invalid-subscription' : 'retryable';
  await ref.set({ status, ts: Date.now(), ...extra });
}

// ============================================
// Remind-Again helpers
// ============================================

/**
 * Write a one-time token to Firebase and return the raw token string.
 * Returns null if the server action endpoint is not configured.
 */
function buildActionToken(secret, userId, context = {}) {
  if (!secret || !userId) return null;
  const tokenScope = JSON.stringify({
    userId,
    type: String(context.type || ''),
    taskId: String(context.taskId || ''),
    subjectId: String(context.subjectId || ''),
    eventId: String(context.eventId || ''),
    plannerBlockId: String(context.plannerBlockId || ''),
    occurrence: String(context.occurrence || ''),
    baseDedupeKey: String(context.baseDedupeKey || ''),
    allowedActions: [...(context.allowedActions || ['snooze', 'complete'])].sort()
  });
  return crypto.createHmac('sha256', secret)
    .update(`notification-action:${tokenScope}`)
    .digest('base64url');
}

async function issueRemindAgainToken(userId, context = {}) {
  if (!userId || !NOTIFICATION_ACTION_API_URL || !ACTION_TOKEN_SECRET) return null;
  // A stable HMAC gives one opaque raw token per user/occurrence. Repeated cron
  // scans inside the catch-up window therefore reuse the same hashed record
  // instead of creating up to 15 orphaned tokens for one reminder.
  const token = buildActionToken(ACTION_TOKEN_SECRET, userId, context);
  const tokenHash = crypto.createHash('sha256').update(`notification-action:${token}`).digest('base64url');
  const now = Date.now();
  await db.ref(`users/${userId}/notificationActionTokens/${tokenHash}`).transaction((current) => {
    if (current) return;
    return {
      status: 'pending',
      userId,
      createdAt: now,
      expiresAt: now + REMIND_AGAIN_TOKEN_TTL_MS,
      allowedActions: context.allowedActions || ['snooze', 'complete'],
      ...context
    };
  });
  return token;
}

/** Build notification action list, optionally including the snooze button. */
function buildTaskActions() {
  // The snooze button is ALWAYS offered. With a server token the SW performs a
  // durable server-side snooze; without one it falls back to an in-app (local)
  // snooze. Order matters: most platforms (Android) render only the first 2
  // actions, and the notification body is already tappable to open the app, so
  // "View" is listed last.
  return [
    { action: 'remind-again-10', title: 'הזכר בעוד 10 דקות' },
    { action: 'complete', title: 'הושלם' },
    { action: 'view', title: 'פתיחה' }
  ];
}

function buildUrl(pathname = '/', params = {}) {
  const rawPath = String(pathname || '.');
  const relPath = rawPath === '/' ? '.' : rawPath.replace(/^\/+/, '') || '.';
  const u = new URL(relPath, APP_URL);
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === '') continue;
    u.searchParams.set(k, String(v));
  }
  return u.toString();
}

async function sendToSubscription({ userId, subKey, subscription, payload, dedupeKey, deadlineAt = Infinity }) {
  // Delivery is claimed per device. This is essential: one successful device
  // must never suppress a retry for another device that failed transiently.
  const sentHash = hashKey(dedupeKey);
  const perSubPath = `users/${userId}/deliveryAttempts/${sentHash}/${subKey}`;
  const { committed, ref } = await claimOnce(perSubPath);
  if (!committed) return { skipped: true };

  if (isDryRun) {
    console.log(`[DRY_RUN] Would send to user=${userId} sub=${subKey.slice(0, 8)}...`);
    await markSent(ref, { dryRun: true, dedupeKey });
    return { ok: true, dryRun: true };
  }

  // Retry logic for transient failures
  const MAX_RETRIES = 3;
  const RETRY_STATUS_CODES = [429, 500, 502, 503, 504];

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    if (Date.now() >= deadlineAt - 1200) {
      await markFailed(ref, null, { message: 'run_budget_exhausted', dedupeKey, attempts: attempt - 1 });
      return { ok: false, retryable: true, message: 'run_budget_exhausted' };
    }
    try {
      await webpush.sendNotification(subscription, JSON.stringify(payload), {
        headers: {
          'Urgency': 'high'
        }
      });
      await markSent(ref, { dedupeKey, attempt });
      if (attempt > 1) {
        console.log(`[push] Success on attempt ${attempt} for user=${userId}`);
      }
      return { ok: true };
    } catch (err) {
      const statusCode = err?.statusCode;
      const message = err?.message || String(err);

      // Check if this is a retryable error
      if (RETRY_STATUS_CODES.includes(statusCode) && attempt < MAX_RETRIES && Date.now() < deadlineAt - 2500) {
        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000); // Exponential backoff, max 10s
        console.log(`[push] Retry ${attempt}/${MAX_RETRIES} in ${delay}ms for user=${userId} (status=${statusCode})`);
        await sleep(delay);
        continue;
      }

      // Non-retryable or max retries reached
      await markFailed(ref, statusCode || null, { message, dedupeKey, attempts: attempt });
      console.warn(`[push] Failed user=${userId} sub=${subKey.slice(0, 8)}... status=${statusCode || 'unknown'} msg=${message.slice(0, 100)}`);

      // Cleanup expired subscriptions (410 Gone / 404 Not Found)
      if (statusCode === 410 || statusCode === 404) {
        console.log(`[push] Removing expired subscription for user=${userId}`);
        await db.ref(`users/${userId}/pushSubscriptions/${subKey}`).remove().catch((e) => {
          console.warn('[push] Failed to remove expired sub:', e.message);
        });
      }
      return { ok: false, statusCode, message };
    }
  }
}

async function sendNotificationToUser(userId, subs, payload, dedupeKey, deadlineAt = activeRunDeadline) {
  let sentAny = false;
  let skippedAny = false;
  let failed = 0;
  let sent = 0;

  const sentHash = hashKey(dedupeKey);
  const userSentPath = `users/${userId}/pushSentGlobal/${sentHash}`;
  const globalRef = db.ref(userSentPath);

  // Send to ALL VAPID subscriptions (don't break on first)
  if (subs && subs.length > 0) {
    const results = await Promise.allSettled(
      subs.map(({ subKey, sub }) =>
        sendToSubscription({ userId, subKey, subscription: sub, payload, dedupeKey, deadlineAt })
      )
    );
    for (const r of results) {
      const v = r.status === 'fulfilled' ? r.value : null;
      if (!v) { failed += 1; continue; }
      if (v.ok) { sentAny = true; sent += 1; }
      else if (v.skipped) { skippedAny = true; }
      else { failed += 1; }
    }
  }

  // Do not rewrite metrics every minute when every device was already claimed.
  if (sent > 0 || failed > 0) {
    await globalRef.set({
      status: failed > 0 ? 'partial' : 'sent',
      ts: Date.now(),
      dedupeKey,
      sent,
      failed,
      skipped: skippedAny
    }).catch(() => {});
  }

  return { sentAny, skippedAny, failed, sent };
}

function shouldTrigger(nowMs, targetMs, reminderMinutes) {
  const rem = Number.parseInt(reminderMinutes || '0', 10) || 0;
  if (!rem) return false;
  if (!Number.isFinite(targetMs)) return false;
  const triggerAt = targetMs - rem * 60000;
  return nowMs >= triggerAt && nowMs < triggerAt + WINDOW_MS;
}

function lateByMs(nowMs, targetMs, reminderMinutes) {
  const triggerAt = targetMs - (Number.parseInt(reminderMinutes || '0', 10) || 0) * 60000;
  return Math.max(0, nowMs - triggerAt);
}

async function loadUsersWithSubscriptions() {
  const out = [];
  for (const userId of configuredUserIds()) {
    if (!hasRunCapacity()) break;
    const pushSubs = await readReminderPath(`users/${userId}/pushSubscriptions`) || {};
    const subs = Object.entries(pushSubs)
      .map(([subKey, entry]) => ({ subKey, entry }))
      .filter(({ entry }) => isValidSubscription(entry?.sub))
      .sort((a, b) => {
        const aTs = Number(a.entry?.lastCheckInAt || a.entry?.updatedAt || a.entry?.createdAt) || 0;
        const bTs = Number(b.entry?.lastCheckInAt || b.entry?.updatedAt || b.entry?.createdAt) || 0;
        return bTs - aTs;
      })
      .slice(0, MAX_SUBSCRIPTIONS_PER_USER)
      .map(({ subKey, entry }) => ({ subKey, sub: entry.sub }));
    for (const [subKey, entry] of Object.entries(pushSubs)) {
      const sub = entry?.sub;
      if (!isValidSubscription(sub)) {
        await db.ref(`users/${userId}/pushSubscriptions/${subKey}`).remove().catch(() => {});
      }
    }
    if (subs.length === 0) continue;
    out.push({ userId, subs });
  }
  return out;
}

async function loadTasksForUser(userId) {
  const data = await readReminderPath(`users/${userId}/tasks`) || {};
  return Object.entries(data).map(([id, t]) => ({ id, ...(t || {}) }));
}

async function loadPlannerBlocksForUser(userId) {
  const data = await readReminderPath(`users/${userId}/plannerBlocks`);
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.items)) return data.items;
  if (data.items && typeof data.items === 'object') {
    return Object.entries(data.items).map(([id, block]) => ({ id, ...(block || {}) }));
  }
  if (data.entities && typeof data.entities === 'object') {
    return Object.entries(data.entities).map(([id, block]) => ({ id, ...(block || {}) }));
  }
  return [];
}

async function loadSharedSubjects() {
  const data = await readReminderPath('sharedSubjects') || {};
  return Object.entries(data).map(([id, s]) => ({ id, ...(s || {}) }));
}

async function loadSharedEvents() {
  const data = await readReminderPath('events') || {};
  return Object.entries(data).map(([id, e]) => ({ id, ...(e || {}) }));
}

async function runCheck() {
  const nowMs = Date.now();
  const runId = `${nowMs}-${crypto.randomBytes(5).toString('hex')}`;
  activeRunDeadline = nowMs + RUN_BUDGET_MS;
  activeReadBytes = 0;
  console.log(`[${new Date(nowMs).toISOString()}] Checking...`);

  await db.ref('operations/reminders/latest').set({
    runId,
    status: 'running',
    startedAt: nowMs,
    windowMs: WINDOW_MS,
    expiresAt: nowMs + (7 * 24 * 60 * 60 * 1000)
  });

  const users = await loadUsersWithSubscriptions();
  const sharedEvents = hasRunCapacity() ? await loadSharedEvents() : [];
  const sharedSubjects = hasRunCapacity() ? await loadSharedSubjects() : [];

  // Log subscription details for debugging
  const totalSubs = users.reduce((sum, u) => sum + u.subs.length, 0);
  console.log(`[push] Loaded ${users.length} users with ${totalSubs} total subscriptions`);
  users.forEach(u => console.log(`[push]   - ${u.userId}: ${u.subs.length} subscription(s)`));

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  // Shared events -> all users/subscriptions
  for (const evt of sharedEvents) {
    if (!hasRunCapacity()) break;
    if (isImportedEvent(evt) && !evt.reminderUserSet) continue;
    const reminderMinutes = Number.parseInt(evt.reminder || '0', 10) || 0;
    const eventTimeMs = parseIsoMillis(evt.date);
    if (!shouldTrigger(nowMs, eventTimeMs, reminderMinutes)) continue;

    const offset = formatReminderOffset(reminderMinutes);
    const isLate = lateByMs(nowMs, eventTimeMs, reminderMinutes) > 120000;
    const dedupeKey = `event|${evt.id}|${evt.date}|${reminderMinutes}`;

    // Built per-user so each payload can carry remindAgainUserId — the SW needs
    // it to record an in-app snooze under the right user (no server token).
    for (const { userId, subs } of users) {
      const payload = {
        title: evt.name || 'אירוע',
        body: `${isLate ? 'תזכורת באיחור · ' : ''}האירוע מתחיל בעוד ${offset}`,
        tag: `event-${evt.id}`,
        dedupeKey,
        url: buildUrl('/', {}),
        requireInteraction: true,
        renotify: true,
        actions: [
          { action: 'remind-again-10', title: 'הזכר בעוד 10 דקות' },
          { action: 'view', title: 'פתיחה' }
        ],
        // Local-snooze context (events have no server token, so the SW snoozes in-app).
        remindKind: 'event',
        eventId: evt.id,
        remindAgainUserId: userId,
        remindAgainOccurrence: evt.date || '',
        remindAgainMinutes: String(REMIND_AGAIN_DELAY_MINUTES)
      };
      try {
        const token = await issueRemindAgainToken(userId, {
          type: 'event',
          eventId: evt.id,
          occurrence: evt.date || '',
          baseDedupeKey: dedupeKey,
          title: evt.name || 'אירוע',
          allowedActions: ['snooze'],
          payload
        });
        if (token) Object.assign(payload, {
          notificationActionToken: token,
          notificationActionEndpoint: NOTIFICATION_ACTION_API_URL,
          notificationActionUserId: userId
        });
      } catch (error) {
        console.warn('[notification-action] Failed to issue event token:', error.message);
      }
      const res = await sendNotificationToUser(userId, subs, payload, dedupeKey);
      if (res.sentAny) sent += res.sent;
      else if (res.skippedAny) skipped += 1;
      failed += res.failed;
    }
  }

  // Per-user tasks -> user subscriptions only
  for (const { userId, subs } of users) {
    if (!hasRunCapacity()) break;
    const tasks = await loadTasksForUser(userId);
    for (const task of tasks) {
      if (!hasRunCapacity()) break;
      if (task.completed && !task.recurrence) continue;
      const reminderMinutesList = normalizeTaskReminders(task.reminders, task.reminder);
      if (!reminderMinutesList.length) continue;
      
      const maxReminderMs = Math.max(...reminderMinutesList) * 60000;
      const occurrencesToCheck = getOccurrencesToCheck(task.dueDate, task.recurrence, nowMs, maxReminderMs);

      for (const occurrenceDate of occurrencesToCheck) {
        if (!hasRunCapacity()) break;
        const dueMs = occurrenceDate.getTime();
        const dueDateIso = occurrenceDate.toISOString();
        
        if (task.completedOccurrences && task.completedOccurrences.includes(dueDateIso)) {
           continue;
        }

        for (const reminderMinutes of reminderMinutesList) {
          if (!hasRunCapacity()) break;
          if (!shouldTrigger(nowMs, dueMs, reminderMinutes)) continue;

          const offset = formatReminderOffset(reminderMinutes);
          const isLate = lateByMs(nowMs, dueMs, reminderMinutes) > 120000;
          const dedupeKey = `task|${userId}|${task.id}|${dueDateIso}|${reminderMinutes}`;

        // Issue a one-time notification-action token (no-op if the endpoint is not configured).
        let remindAgainToken = null;
        try {
          remindAgainToken = await issueRemindAgainToken(userId, {
            type: 'task',
            taskId: task.id,
            occurrence: dueDateIso,
            baseDedupeKey: dedupeKey,
            baseUrl: APP_URL.toString(),
            title: task.title || 'Task'
          });
        } catch (e) {
          console.warn('[remind-again] Failed to issue token for task:', e.message);
        }

        const payload = {
          title: task.title || 'משימה',
          body: `${isLate ? 'תזכורת באיחור · ' : ''}${task.recurrence ? 'משימה חוזרת' : 'משימה'} בעוד ${offset}`,
          tag: `task-${task.id}-${reminderMinutes}`,
          dedupeKey,
          url: buildUrl('/', {}),
          completeUrl: buildUrl('/', { completeTask: task.id, user: userId }),
          requireInteraction: true,
          renotify: true,
          actions: buildTaskActions(!!remindAgainToken),
          // Local-snooze context — always present so the SW can snooze in-app
          // even when no server token is available.
          remindKind: 'task',
          remindAgainUserId: userId,
          remindAgainTaskId: task.id,
          remindAgainOccurrence: dueDateIso,
          remindAgainMinutes: String(REMIND_AGAIN_DELAY_MINUTES),
          ...(remindAgainToken ? {
            notificationActionToken: remindAgainToken,
            notificationActionEndpoint: NOTIFICATION_ACTION_API_URL,
            notificationActionUserId: userId,
            remindAgainSubjectId: ''
          } : {})
        };

        const res = await sendNotificationToUser(userId, subs, payload, dedupeKey);
        if (res.sentAny) sent += res.sent;
        else if (res.skippedAny) skipped += 1;
        failed += res.failed;
        } // end reminderMinutes loop
      } // end occurrencesToCheck loop
    } // end task loop
  } // end users loop

  // Per-user planner blocks -> user subscriptions only
  for (const { userId, subs } of users) {
    if (!hasRunCapacity()) break;
    const blocks = await loadPlannerBlocksForUser(userId);
    for (const block of blocks) {
      if (!hasRunCapacity()) break;
      if (!block || block.completed) continue;
      const reminderMinutes = Number.parseInt(block.reminder || '0', 10) || 0;
      if (!reminderMinutes) continue;
      const startMs = parsePlannerStart(block);
      if (!shouldTrigger(nowMs, startMs, reminderMinutes)) continue;

      const blockKey = block.id || hashKey(`${block.title || ''}|${block.date || ''}|${block.start || ''}`);
      const whenStr = formatPlannerWhen(startMs);
      const title = block.title || 'פעילות';
      const isLate = lateByMs(nowMs, startMs, reminderMinutes) > 120000;
      const body = whenStr
        ? `${isLate ? 'תזכורת באיחור · ' : ''}${whenStr}`
        : `${isLate ? 'תזכורת באיחור · ' : ''}מתחיל בקרוב`;
      const dedupeKey = `planner|${userId}|${blockKey}|${block.startAt || block.date || ''}|${block.start || ''}|${reminderMinutes}`;
      const payload = {
        title,
        body,
        tag: `planner-${blockKey}`,
        dedupeKey,
        url: buildUrl('/', {}),
        requireInteraction: true,
        renotify: true,
        actions: [
          { action: 'remind-again-10', title: 'הזכר בעוד 10 דקות' },
          { action: 'view', title: 'פתיחה' }
        ],
        // Local-snooze context (planner blocks have no server token).
        remindKind: 'planner',
        remindAgainUserId: userId,
        remindAgainTaskId: blockKey,
        remindAgainOccurrence: block.startAt || block.date || '',
        remindAgainMinutes: String(REMIND_AGAIN_DELAY_MINUTES)
      };
      try {
        const token = await issueRemindAgainToken(userId, {
          type: 'planner',
          plannerBlockId: blockKey,
          occurrence: block.startAt || block.date || '',
          baseDedupeKey: dedupeKey,
          title,
          allowedActions: ['snooze'],
          payload
        });
        if (token) Object.assign(payload, {
          notificationActionToken: token,
          notificationActionEndpoint: NOTIFICATION_ACTION_API_URL,
          notificationActionUserId: userId
        });
      } catch (error) {
        console.warn('[notification-action] Failed to issue planner token:', error.message);
      }

      const res = await sendNotificationToUser(userId, subs, payload, dedupeKey);
      if (res.sentAny) sent += res.sent;
      else if (res.skippedAny) skipped += 1;
      failed += res.failed;
    }
  }

  // Shared subject tasks -> send to owner and all shared users
  for (const subject of sharedSubjects) {
    if (!hasRunCapacity()) break;
    const subjectTasks = subject.tasks || {};
    const owner = subject.owner;
    const members = subject.members || {};
    const allUsers = [owner, ...Object.keys(members)].filter(Boolean);

    for (const [taskId, task] of Object.entries(subjectTasks)) {
      if (!hasRunCapacity()) break;
      if (!task || (task.completed && !task.recurrence)) continue;
      const reminderMinutesList = normalizeTaskReminders(task.reminders, task.reminder);
      if (!reminderMinutesList.length) continue;
      
      const maxReminderMs = Math.max(...reminderMinutesList) * 60000;
      const occurrencesToCheck = getOccurrencesToCheck(task.dueDate, task.recurrence, nowMs, maxReminderMs);

      for (const occurrenceDate of occurrencesToCheck) {
        if (!hasRunCapacity()) break;
        const dueMs = occurrenceDate.getTime();
        const sharedDueDateIso = occurrenceDate.toISOString();
        
        if (task.completedOccurrences && task.completedOccurrences.includes(sharedDueDateIso)) {
           continue;
        }

        for (const reminderMinutes of reminderMinutesList) {
          if (!hasRunCapacity()) break;
          if (!shouldTrigger(nowMs, dueMs, reminderMinutes)) continue;

          const offset = formatReminderOffset(reminderMinutes);
          const isLate = lateByMs(nowMs, dueMs, reminderMinutes) > 120000;
          // Send to each user who has active access to this shared subject
        for (const userId of allUsers) {
          if (!hasRunCapacity()) break;
          // Verify user still has access (owner always has access, members must be active)
          if (userId !== owner) {
            const memberEntry = members[userId];
            // Skip removed/inactive members
            if (!memberEntry || memberEntry === false || memberEntry.removed) continue;
          }
          const userEntry = users.find(u => u.userId === userId);
          if (!userEntry) continue;

          const dedupeKey = `shared-task|${userId}|${subject.id}|${taskId}|${sharedDueDateIso}|${reminderMinutes}`;

          // Issue a one-time remind-again token
          let remindAgainToken = null;
          try {
            remindAgainToken = await issueRemindAgainToken(userId, {
              type: 'shared-task',
              taskId,
              subjectId: subject.id,
              occurrence: sharedDueDateIso,
              baseDedupeKey: dedupeKey,
              baseUrl: APP_URL.toString(),
              title: task.title || 'Task'
            });
          } catch (e) {
            console.warn('[remind-again] Failed to issue token for shared task:', e.message);
          }

          const payload = {
            title: task.title || 'משימה משותפת',
            body: `${isLate ? 'תזכורת באיחור · ' : ''}משימה משותפת בעוד ${offset}`,
            tag: `shared-task-${taskId}-${reminderMinutes}`,
            dedupeKey,
            url: buildUrl('/', {}),
            completeUrl: buildUrl('/', { completeTask: taskId, user: userId, sharedSubject: subject.id }),
            requireInteraction: true,
            renotify: true,
            actions: buildTaskActions(!!remindAgainToken),
            // Local-snooze context — always present so the SW can snooze in-app
            // even when no server token is available.
            remindKind: 'shared-task',
            remindAgainUserId: userId,
            remindAgainTaskId: taskId,
            remindAgainSubjectId: subject.id,
            remindAgainOccurrence: sharedDueDateIso,
            remindAgainMinutes: String(REMIND_AGAIN_DELAY_MINUTES),
            ...(remindAgainToken ? {
              notificationActionToken: remindAgainToken,
              notificationActionEndpoint: NOTIFICATION_ACTION_API_URL,
              notificationActionUserId: userId
            } : {})
          };
          const res = await sendNotificationToUser(userId, userEntry.subs, payload, dedupeKey);
          if (res.sentAny) sent += res.sent;
          else if (res.skippedAny) skipped += 1;
          failed += res.failed;
          } // end allUsers loop
        } // end reminderMinutes loop
      } // end occurrencesToCheck loop
    } // end subjectTasks loop
  } // end sharedSubjects loop

  // Process the legacy remind-again queue for one-release compatibility.
  if (hasRunCapacity()) {
    const raResult = await processRemindAgainQueue(users, nowMs);
    sent += raResult.sent;
    skipped += raResult.skipped;
    failed += raResult.failed;
  }

  // Process the generic snooze queue (written DIRECTLY by the service worker
  // when "remind in 10 min" is tapped — re-sends the captured payload, so the
  // snooze works for any reminder kind without ever opening the app).
  if (hasRunCapacity()) {
    const sqResult = await processSnoozeQueue(users, nowMs);
    sent += sqResult.sent;
    skipped += sqResult.skipped;
    failed += sqResult.failed;
  }

  const finishedAt = Date.now();
  const result = {
    runId,
    status: finishedAt >= activeRunDeadline - 1000
      ? 'budget-exhausted'
      : activeReadBytes > MAX_REMINDER_READ_BYTES
        ? 'data-budget-exhausted'
        : 'ok',
    startedAt: nowMs,
    finishedAt,
    durationMs: finishedAt - nowMs,
    sent,
    skipped,
    failed,
    subscriptions: totalSubs,
    windowMs: WINDOW_MS,
    dataReadBytes: activeReadBytes,
    dataReadBudgetBytes: MAX_REMINDER_READ_BYTES,
    expiresAt: finishedAt + (7 * 24 * 60 * 60 * 1000)
  };
  await db.ref().update({
    'operations/reminders/latest': result,
    [`operations/reminders/runs/${runId}`]: result
  });
  console.log(`[${new Date().toISOString()}] Result: Sent ${sent}, Skipped ${skipped}, Failed ${failed}`);
  return result;
}

// ============================================
// Snooze Queue Processor
// Reads users/<uid>/snoozeQueue written directly by the service worker and
// re-sends the stored payload when due. Kind-agnostic: it just replays the
// captured notification, so task/event/planner snoozes all work and the app
// is never opened.
// ============================================
async function processSnoozeQueue(users, nowMs) {
  let sent = 0, skipped = 0, failed = 0;
  const TERMINAL_KEEP_MS = 60 * 60 * 1000; // tidy up sent/expired items after 1h

  for (const { userId, subs } of users) {
    if (!hasRunCapacity()) break;
    const items = await readReminderPath(`users/${userId}/snoozeQueue`) || {};

    // Recover items stuck in 'sending' from a crashed prior run.
    for (const [id, item] of Object.entries(items)) {
      if (!hasRunCapacity()) break;
      if (!item || item.status !== 'sending') continue;
      const updatedAt = Number(item.updatedAt) || 0;
      if (updatedAt && (nowMs - updatedAt) <= REMIND_AGAIN_SENDING_STALE_MS) continue;
      await db.ref(`users/${userId}/snoozeQueue/${id}`).transaction((cur) => {
        if (!cur || cur.status !== 'sending') return;
        if ((nowMs - (Number(cur.updatedAt) || 0)) <= REMIND_AGAIN_SENDING_STALE_MS) return;
        return { ...cur, status: 'pending', updatedAt: nowMs };
      }).catch(() => {});
      items[id] = { ...item, status: 'pending', updatedAt: nowMs };
    }

    for (const [id, item] of Object.entries(items)) {
      if (!hasRunCapacity()) break;
      if (!item) continue;
      const itemRef = db.ref(`users/${userId}/snoozeQueue/${id}`);

      // Tidy up old terminal items so the queue can't grow unbounded.
      if (item.status !== 'pending') {
        const updatedAt = Number(item.updatedAt) || 0;
        if (updatedAt && (nowMs - updatedAt) > TERMINAL_KEEP_MS) {
          await itemRef.remove().catch(() => {});
        }
        continue;
      }

      const dueAt = Number(item.dueAt) || 0;
      if (dueAt > nowMs) continue;

      const expiresAt = Number(item.expiresAt) || 0;
      if (expiresAt && expiresAt < nowMs) {
        await itemRef.update({ status: 'expired', updatedAt: nowMs }).catch(() => {});
        skipped++;
        continue;
      }

      // Atomic claim — prevents double-send across overlapping cron runs.
      const claim = await itemRef.transaction((cur) => {
        if (!cur || cur.status !== 'pending') return;
        if ((Number(cur.dueAt) || 0) > nowMs) return;
        const ce = Number(cur.expiresAt) || 0;
        if (ce && ce < nowMs) return { ...cur, status: 'expired', updatedAt: nowMs };
        return { ...cur, status: 'sending', updatedAt: nowMs };
      });
      if (!claim.committed) continue;
      const current = claim.snapshot.val() || {};
      if (current.status !== 'sending') { skipped++; continue; }

      const payload = (current.payload && typeof current.payload === 'object') ? { ...current.payload } : null;
      if (!payload) {
        await itemRef.update({ status: 'failed', reason: 'no_payload', updatedAt: Date.now() }).catch(() => {});
        failed++;
        continue;
      }
      if (subs.length === 0) {
        await itemRef.update({ status: 'failed', reason: 'no_subscriptions', updatedAt: Date.now() }).catch(() => {});
        failed++;
        continue;
      }

      // Unique dedupe key so this re-send isn't suppressed by the original.
      const dedupeKey = `snooze|${userId}|${id}`;
      payload.dedupeKey = dedupeKey;
      try {
        const nextToken = await issueRemindAgainToken(userId, {
          type: current.type || payload.remindKind || 'notification',
          eventId: payload.eventId || '',
          plannerBlockId: payload.remindAgainTaskId || '',
          occurrence: payload.remindAgainOccurrence || '',
          baseDedupeKey: dedupeKey,
          title: payload.title || 'תזכורת',
          allowedActions: ['snooze'],
          payload: { ...payload }
        });
        if (nextToken) Object.assign(payload, {
          notificationActionToken: nextToken,
          notificationActionEndpoint: NOTIFICATION_ACTION_API_URL,
          notificationActionUserId: userId
        });
      } catch (error) {
        console.warn('[notification-action] Failed to issue follow-up snooze token:', error.message);
      }

      const res = await sendNotificationToUser(userId, subs, payload, dedupeKey);
      if (res.sentAny || res.skippedAny) {
        await itemRef.update({ status: 'sent', sentAt: Date.now(), updatedAt: Date.now() }).catch(() => {});
        if (res.sentAny) sent++; else skipped++;
      } else {
        await itemRef.update({ status: 'failed', reason: 'send_failed', updatedAt: Date.now() }).catch(() => {});
        failed++;
      }
    }
  }

  if (sent + failed > 0) {
    console.log(`[snooze-queue] Sent ${sent}, Skipped ${skipped}, Failed ${failed}`);
  }
  return { sent, skipped, failed };
}

// ============================================
// Remind-Again Queue Processor
// Reads legacy Firebase remindAgainQueue records and sends snoozed
// notifications via VAPID web-push. New actions use snoozeQueue instead.
// ============================================
async function processRemindAgainQueue(users, nowMs) {
  let sent = 0, skipped = 0, failed = 0;

  for (const { userId, subs } of users) {
    if (!hasRunCapacity()) break;
    const queueItems = await readReminderPath(`users/${userId}/remindAgainQueue`) || {};

    // Recover any items stuck in 'sending' from a crashed prior run
    for (const [queueId, item] of Object.entries(queueItems)) {
      if (!hasRunCapacity()) break;
      if (!item || item.status !== 'sending') continue;
      const updatedAt = Number(item.updatedAt) || 0;
      if (!updatedAt || (nowMs - updatedAt) <= REMIND_AGAIN_SENDING_STALE_MS) continue;
      await db.ref(`users/${userId}/remindAgainQueue/${queueId}`).transaction((cur) => {
        if (!cur || cur.status !== 'sending') return;
        if ((nowMs - (Number(cur.updatedAt) || 0)) <= REMIND_AGAIN_SENDING_STALE_MS) return;
        return { ...cur, status: 'pending', updatedAt: nowMs };
      }).catch(() => {});
      queueItems[queueId] = { ...item, status: 'pending', updatedAt: nowMs };
    }

    for (const [queueId, item] of Object.entries(queueItems)) {
      if (!hasRunCapacity()) break;
      if (!item || item.status !== 'pending') continue;

      const dueAt = Number(item.dueAt) || 0;
      if (dueAt > nowMs) continue;

      const expiresAt = Number(item.expiresAt) || 0;
      const itemRef = db.ref(`users/${userId}/remindAgainQueue/${queueId}`);

      if (expiresAt && expiresAt < nowMs) {
        await itemRef.update({ status: 'expired', updatedAt: nowMs }).catch(() => {});
        skipped++;
        continue;
      }

      // Atomic claim — prevents double-send across overlapping workflow runs
      const claim = await itemRef.transaction((cur) => {
        if (!cur || cur.status !== 'pending') return;
        if ((Number(cur.dueAt) || 0) > nowMs) return;
        const curExpires = Number(cur.expiresAt) || 0;
        if (curExpires && curExpires < nowMs) return { ...cur, status: 'expired', updatedAt: nowMs };
        return { ...cur, status: 'sending', updatedAt: nowMs };
      });
      if (!claim.committed) continue;
      const currentItem = claim.snapshot.val() || {};
      if (currentItem.status !== 'sending') { skipped++; continue; }

      // Load the task to verify it's still active
      let task = null;
      try {
        if (currentItem.type === 'shared-task' && currentItem.subjectId && currentItem.taskId) {
          task = await readReminderPath(`sharedSubjects/${currentItem.subjectId}/tasks/${currentItem.taskId}`);
        } else if (currentItem.taskId) {
          task = await readReminderPath(`users/${userId}/tasks/${currentItem.taskId}`);
        }
      } catch (e) {
        console.warn('[remind-again] Failed to load task:', e.message);
      }

      if (!task || (task.completed && !task.recurrence)) {
        await itemRef.update({ status: 'cancelled', updatedAt: Date.now(), reason: 'task_not_active' }).catch(() => {});
        skipped++;
        continue;
      }

      const taskTitle = task.title || currentItem.title || 'Task';
      const occurrenceKey = currentItem.occurrence || (task.dueDate ? new Date(task.dueDate).toISOString() : '');
      const dedupeBase = currentItem.baseDedupeKey || `remind-again|${userId}|${currentItem.taskId || ''}|${occurrenceKey}`;
      const dedupeKey = `${dedupeBase}|again|${queueId}`;

      // Issue a new token so the user can snooze the snoozed reminder too
      let remindAgainToken = null;
      try {
        remindAgainToken = await issueRemindAgainToken(userId, {
          type: currentItem.type || 'task',
          taskId: currentItem.taskId,
          subjectId: currentItem.subjectId || '',
          occurrence: occurrenceKey,
          baseDedupeKey: dedupeKey,
          baseUrl: currentItem.baseUrl || APP_URL.toString(),
          title: taskTitle
        });
      } catch (e) {
        console.warn('[remind-again] Failed to issue follow-up token:', e.message);
      }

      const baseUrl = currentItem.baseUrl || APP_URL.toString();
      const completeParams = new URLSearchParams({ completeTask: String(currentItem.taskId || ''), user: userId });
      if (currentItem.subjectId) completeParams.set('sharedSubject', String(currentItem.subjectId));
      if (occurrenceKey) completeParams.set('occurrence', occurrenceKey);

      const payload = {
        title: taskTitle,
        body: `Snoozed reminder: Due in 10 minutes`,
        tag: `remind-again-${currentItem.taskId || queueId}`,
        dedupeKey,
        url: baseUrl,
        completeUrl: `${new URL('?', APP_URL).href.replace('?', '')}?${completeParams.toString()}`,
        requireInteraction: true,
        renotify: true,
        actions: buildTaskActions(!!remindAgainToken),
        // Local-snooze context — always present so a snoozed reminder can be
        // snoozed again in-app even if a follow-up server token wasn't issued.
        remindKind: currentItem.type === 'shared-task' ? 'shared-task' : 'task',
        remindAgainTaskId: String(currentItem.taskId || ''),
        remindAgainSubjectId: String(currentItem.subjectId || ''),
        remindAgainOccurrence: occurrenceKey,
        remindAgainMinutes: String(REMIND_AGAIN_DELAY_MINUTES),
        ...(remindAgainToken ? {
          notificationActionToken: remindAgainToken,
          notificationActionEndpoint: NOTIFICATION_ACTION_API_URL,
          notificationActionUserId: userId
        } : {})
      };

      if (subs.length === 0) {
        await itemRef.update({ status: 'failed', updatedAt: Date.now(), reason: 'no_subscriptions' }).catch(() => {});
        failed++;
        continue;
      }

      const res = await sendNotificationToUser(userId, subs, payload, dedupeKey);
      const anyOk = res.sentAny;
      const anySkipped = res.skippedAny;

      if (anyOk || anySkipped) {
        await itemRef.update({ status: 'sent', sentAt: Date.now(), updatedAt: Date.now() }).catch(() => {});
        if (anyOk) sent++; else skipped++;
      } else {
        await itemRef.update({ status: 'failed', updatedAt: Date.now(), reason: 'send_failed' }).catch(() => {});
        failed++;
      }
    }
  }

  if (sent + failed > 0) {
    console.log(`[remind-again] Queue: Sent ${sent}, Skipped ${skipped}, Failed ${failed}`);
  }
  return { sent, skipped, failed };
}

async function cleanupOldPushSent({ deadlineAt = Date.now() + 3000 } = {}) {
  const CLEANUP_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
  const CLEANUP_LEASE_STALE_MS = 15 * 60 * 1000;
  const MAX_DELETES_PER_RUN = 600;
  const now = Date.now();
  const cutoffTs = now - CLEANUP_AGE_MS;
  if (now >= deadlineAt - 1000) return { skipped: true, reason: 'run_budget' };

  const leaseRef = db.ref('operations/reminders/maintenance/cleanup');
  const lease = await leaseRef.transaction((current) => {
    const completedAt = Number(current?.completedAt) || 0;
    const startedAt = Number(current?.startedAt) || 0;
    if (completedAt && now - completedAt < CLEANUP_INTERVAL_MS) return;
    if (current?.status === 'running' && startedAt && now - startedAt < CLEANUP_LEASE_STALE_MS) return;
    return { status: 'running', startedAt: now };
  });
  if (!lease.committed) return { skipped: true, reason: 'not_due' };

  const deletes = {};
  let truncated = false;
  const queueDelete = (path) => {
    if (Object.keys(deletes).length >= MAX_DELETES_PER_RUN) {
      truncated = true;
      return false;
    }
    deletes[path] = null;
    return true;
  };
  const outOfTime = () => Date.now() >= deadlineAt - 1000;

  try {
    for (const userId of configuredUserIds()) {
      if (outOfTime() || truncated) break;
      const nestedCollections = ['pushSent', 'deliveryAttempts'];
      for (const collection of nestedCollections) {
        if (outOfTime() || truncated) break;
        const snapshot = await db.ref(`users/${userId}/${collection}`).once('value');
        for (const [parentKey, records] of Object.entries(snapshot.val() || {})) {
          for (const [recordKey, record] of Object.entries(records || {})) {
            if (Number(record?.ts) && Number(record.ts) < cutoffTs) {
              if (!queueDelete(`users/${userId}/${collection}/${parentKey}/${recordKey}`)) break;
            }
          }
          if (truncated) break;
        }
      }

      const directCollections = [
        'pushSentGlobal',
        'notificationActionTokens',
        'remindAgainTokens',
        'snoozeQueue',
        'remindAgainQueue'
      ];
      for (const collection of directCollections) {
        if (outOfTime() || truncated) break;
        const snapshot = await db.ref(`users/${userId}/${collection}`).once('value');
        for (const [recordKey, record] of Object.entries(snapshot.val() || {})) {
          const terminalAt = Number(record?.usedAt || record?.updatedAt || record?.ts) || 0;
          const expired = Number(record?.expiresAt) > 0 && Number(record.expiresAt) < now;
          const oldTerminal = terminalAt > 0 && terminalAt < cutoffTs;
          if (expired || oldTerminal) {
            if (!queueDelete(`users/${userId}/${collection}/${recordKey}`)) break;
          }
        }
      }
    }

    for (const path of ['operations/reminders/runs', 'operations/pushTests', 'operations/pushTestRateLimits']) {
      if (outOfTime() || truncated) break;
      const snapshot = await db.ref(path).once('value');
      for (const [id, record] of Object.entries(snapshot.val() || {})) {
        if (Number(record?.expiresAt) > 0 && Number(record.expiresAt) < now) {
          if (!queueDelete(`${path}/${id}`)) break;
        }
      }
    }

    const cleaned = Object.keys(deletes).length;
    if (cleaned > 0) await db.ref().update(deletes);
    await leaseRef.set({
      status: outOfTime() ? 'budget-exhausted' : 'ok',
      startedAt: now,
      completedAt: Date.now(),
      cleaned,
      truncated
    });
    if (cleaned > 0) console.log(`[cleanup] Removed ${cleaned} expired operational records`);
    return { skipped: false, cleaned, truncated };
  } catch (e) {
    await leaseRef.set({ status: 'failed', startedAt: now, completedAt: Date.now() }).catch(() => {});
    console.warn('[cleanup] Error cleaning reminder records:', e.message);
    return { skipped: false, cleaned: 0, error: true };
  }
}

module.exports = {
  initCore,
  runCheck,
  cleanupOldPushSent,
  _test: {
    addMonthsClamped,
    getOccurrencesToCheck,
    parsePlannerStart,
    sendNotificationToUser,
    shouldTrigger,
    windowMs: WINDOW_MS,
    runBudgetMs: RUN_BUDGET_MS,
    maxRunBudgetMs: MAX_RUN_BUDGET_MS,
    maxConfiguredUsers: MAX_CONFIGURED_USERS,
    maxSubscriptionsPerUser: MAX_SUBSCRIPTIONS_PER_USER,
    maxReminderReadBytes: MAX_REMINDER_READ_BYTES,
    buildActionToken
  }
};
