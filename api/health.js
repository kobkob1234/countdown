const { getAdminDatabase } = require('./_shared/admin.js');
const { setCorsHeaders } = require('./_shared/http.js');

const FRESH_MS = 3 * 60 * 1000;

module.exports = async (req, res) => {
  setCorsHeaders(req, res, 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const snapshot = await getAdminDatabase().ref('operations/reminders/latest').once('value');
    const latest = snapshot.val() || {};
    const completedAt = Number(latest.finishedAt || latest.failedAt || latest.startedAt) || 0;
    const ageMs = completedAt ? Math.max(0, Date.now() - completedAt) : null;
    const schedulerFresh = ageMs !== null && ageMs <= FRESH_MS;
    const status = latest.status === 'ok' && schedulerFresh ? 'healthy' : 'degraded';

    return res.status(status === 'healthy' ? 200 : 503).json({
      status,
      schedulerFresh,
      lastRunAt: completedAt ? new Date(completedAt).toISOString() : null,
      ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
      lastResult: {
        status: latest.status || 'missing',
        durationMs: Number(latest.durationMs) || null,
        sent: Number(latest.sent) || 0,
        failed: Number(latest.failed) || 0
      }
    });
  } catch (error) {
    console.error('[health] failed:', error);
    return res.status(503).json({
      status: 'degraded',
      schedulerFresh: false,
      lastRunAt: null,
      ageSeconds: null,
      lastResult: { status: 'unavailable', durationMs: null, sent: 0, failed: 0 }
    });
  }
};
