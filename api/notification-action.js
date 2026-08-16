const crypto = require('node:crypto');
const { getAdminDatabase } = require('./_shared/admin.js');
const { parseBody, setCorsHeaders } = require('./_shared/http.js');

const DEFAULT_DELAY_MINUTES = 10;
const MAX_DELAY_MINUTES = 60;
const QUEUE_TTL_MS = 24 * 60 * 60 * 1000;

function cleanId(value) {
  return String(value || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(`notification-action:${token}`).digest('base64url');
}

function allowed(record, action) {
  const actions = Array.isArray(record?.allowedActions) ? record.allowedActions : ['snooze'];
  return actions.includes(action);
}

async function consumeToken(db, userId, token, action) {
  const tokenHash = hashToken(token);
  const tokenRef = db.ref(`users/${userId}/notificationActionTokens/${tokenHash}`);
  const now = Date.now();
  const result = await tokenRef.transaction((current) => {
    if (!current || current.status !== 'pending') return;
    if (Number(current.expiresAt) < now || !allowed(current, action)) return;
    return { ...current, status: 'processing', action, processingAt: now };
  });
  if (!result.committed) return null;
  return { tokenHash, record: result.snapshot.val() || {} };
}

async function snooze(db, userId, tokenHash, record, requestedMinutes) {
  const delayMinutes = Number.isFinite(requestedMinutes) && requestedMinutes > 0
    ? Math.min(requestedMinutes, MAX_DELAY_MINUTES)
    : DEFAULT_DELAY_MINUTES;
  const now = Date.now();
  const dueAt = now + delayMinutes * 60000;

  if (record.payload && typeof record.payload === 'object') {
    await db.ref(`users/${userId}/snoozeQueue/${tokenHash}`).set({
      schemaVersion: 1,
      mutationId: tokenHash,
      status: 'pending',
      type: record.type || 'notification',
      payload: record.payload,
      dueAt,
      requestedAt: now,
      updatedAt: now,
      expiresAt: now + QUEUE_TTL_MS
    });
  } else {
    await db.ref(`users/${userId}/remindAgainQueue/${tokenHash}`).set({
      schemaVersion: 1,
      mutationId: tokenHash,
      status: 'pending',
      type: record.type || 'task',
      taskId: cleanId(record.taskId),
      subjectId: cleanId(record.subjectId),
      occurrence: String(record.occurrence || ''),
      baseDedupeKey: String(record.baseDedupeKey || ''),
      baseUrl: String(record.baseUrl || ''),
      title: String(record.title || ''),
      delayMinutes,
      dueAt,
      requestedAt: now,
      updatedAt: now,
      expiresAt: now + QUEUE_TTL_MS
    });
  }
  return { dueAt, delayMinutes };
}

async function complete(db, userId, record) {
  const taskId = cleanId(record.taskId);
  const subjectId = cleanId(record.subjectId);
  if (!taskId || !['task', 'shared-task'].includes(record.type)) {
    throw new Error('Token has no completable task');
  }

  const taskPath = record.type === 'shared-task'
    ? `sharedSubjects/${subjectId}/tasks/${taskId}`
    : `users/${userId}/tasks/${taskId}`;
  const now = Date.now();
  const result = await db.ref(taskPath).transaction((task) => {
    if (!task) return;
    const next = {
      ...task,
      updatedAt: new Date(now).toISOString(),
      revision: (Number(task.revision) || 0) + 1
    };
    if (task.recurrence && record.occurrence) {
      const completed = Array.isArray(task.completedOccurrences) ? task.completedOccurrences : [];
      next.completedOccurrences = [...new Set([...completed, String(record.occurrence)])];
    } else {
      next.completed = true;
      next.completedAt = new Date(now).toISOString();
    }
    return next;
  });
  if (!result.committed) throw new Error('Task no longer exists');
  return { taskId, occurrence: String(record.occurrence || '') || null };
}

module.exports = async (req, res) => {
  setCorsHeaders(req, res, 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let consumed = null;
  let db = null;
  try {
    const body = parseBody(req);
    const token = String(body.token || '').trim();
    const userId = cleanId(body.userId);
    const action = body.action === 'complete' ? 'complete' : body.action === 'snooze' ? 'snooze' : '';
    if (!token || !userId || !action) return res.status(400).json({ error: 'Missing token, userId, or action' });

    db = getAdminDatabase();
    consumed = await consumeToken(db, userId, token, action);
    if (!consumed) return res.status(409).json({ error: 'Token is invalid, expired, used, or disallows this action' });

    const result = action === 'complete'
      ? await complete(db, userId, consumed.record)
      : await snooze(db, userId, consumed.tokenHash, consumed.record, Number.parseInt(body.minutes, 10));
    await db.ref(`users/${userId}/notificationActionTokens/${consumed.tokenHash}`).update({
      status: 'used',
      usedAt: Date.now()
    });
    return res.status(200).json({ ok: true, action, ...result });
  } catch (error) {
    console.error('[notification-action] failed:', error);
    if (db && consumed) {
      await db.ref(`users/${cleanId(parseBody(req).userId)}/notificationActionTokens/${consumed.tokenHash}`)
        .transaction((current) => current?.status === 'processing'
          ? { ...current, status: 'pending', action: null, processingAt: null }
          : current)
        .catch(() => {});
    }
    return res.status(409).json({ error: error.message || 'Notification action failed' });
  }
};
