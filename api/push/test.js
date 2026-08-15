const crypto = require('node:crypto');
const webpush = require('web-push');
const { getAdminAuth, getAdminDatabase } = require('../_shared/admin.js');
const { setCorsHeaders } = require('../_shared/http.js');

function bearerToken(req) {
  const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : '';
}

function isValidSubscription(value) {
  return value?.endpoint && value?.keys?.p256dh && value?.keys?.auth;
}

module.exports = async (req, res) => {
  setCorsHeaders(req, res, 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const decoded = await getAdminAuth().verifyIdToken(bearerToken(req));
    if (!decoded?.uid || decoded.profile !== true) return res.status(403).json({ error: 'Forbidden' });

    const privateKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
    const publicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
    if (!privateKey || !publicKey) return res.status(503).json({ error: 'Push is not configured' });
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', publicKey, privateKey);

    const db = getAdminDatabase();
    const snapshot = await db.ref(`users/${decoded.uid}/pushSubscriptions`).once('value');
    const entries = Object.entries(snapshot.val() || {}).filter(([, value]) => isValidSubscription(value?.sub));
    if (!entries.length) return res.status(409).json({ error: 'No active device subscription' });

    const deliveryId = `test-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
    const payload = JSON.stringify({
      title: 'בדיקת תזכורות',
      body: 'הבדיקה הושלמה בהצלחה. התראות Web Push פעילות במכשיר.',
      tag: deliveryId,
      dedupeKey: deliveryId,
      url: process.env.APP_URL || '/',
      requireInteraction: false,
      renotify: false,
      actions: [{ action: 'view', title: 'פתיחה' }]
    });

    const results = await Promise.all(entries.map(async ([subKey, entry]) => {
      try {
        await webpush.sendNotification(entry.sub, payload, { headers: { Urgency: 'high' } });
        return { subKey, status: 'sent' };
      } catch (error) {
        if (error?.statusCode === 404 || error?.statusCode === 410) {
          await db.ref(`users/${decoded.uid}/pushSubscriptions/${subKey}`).remove().catch(() => {});
          return { subKey, status: 'invalid-subscription' };
        }
        return { subKey, status: 'retryable' };
      }
    }));

    const summary = {
      deliveryId,
      requestedAt: Date.now(),
      sent: results.filter((item) => item.status === 'sent').length,
      failed: results.filter((item) => item.status !== 'sent').length,
      expiresAt: Date.now() + (7 * 24 * 60 * 60 * 1000)
    };
    await db.ref(`operations/pushTests/${deliveryId}`).set({ ...summary, userId: decoded.uid, results });
    return res.status(summary.sent ? 200 : 503).json(summary);
  } catch (error) {
    console.error('[push-test] failed:', error);
    return res.status(401).json({ error: 'Authentication or push test failed' });
  }
};
