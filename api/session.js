const { getAdminAuth } = require('./_shared/admin.js');
const { parseBody, setCorsHeaders } = require('./_shared/http.js');

function normalizeUsername(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

function configuredProfiles() {
  const configured = String(process.env.ALLOWED_USERNAMES || '')
    .split(',')
    .map(normalizeUsername)
    .filter(Boolean);
  const unique = [...new Set(configured)];
  if (unique.length !== 2) {
    throw new Error('ALLOWED_USERNAMES must contain exactly two unique usernames');
  }
  return unique;
}

module.exports = async (req, res) => {
  setCorsHeaders(req, res, 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const username = normalizeUsername(parseBody(req).username);
    const profiles = configuredProfiles();
    if (!username || !profiles.includes(username)) {
      return res.status(403).json({ error: 'הפרופיל אינו מורשה' });
    }

    const customToken = await getAdminAuth().createCustomToken(username, {
      profile: true,
      schemaVersion: 1
    });
    return res.status(200).json({
      customToken,
      profile: { id: username, displayName: username }
    });
  } catch (error) {
    console.error('[session] failed:', error);
    return res.status(503).json({ error: 'שירות ההתחברות אינו זמין כרגע' });
  }
};
