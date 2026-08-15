const DEFAULT_WEB_ORIGIN = 'https://kobkob1234.github.io';

function allowedOrigins() {
  return new Set(
    String(process.env.ALLOWED_WEB_ORIGINS || DEFAULT_WEB_ORIGIN)
      .split(',')
      .map((value) => value.trim().replace(/\/$/, ''))
      .filter(Boolean)
  );
}

function setCorsHeaders(req, res, methods = 'GET, POST, OPTIONS') {
  const origin = String(req.headers.origin || '').replace(/\/$/, '');
  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);
  const resolvedOrigin = isLocal || allowedOrigins().has(origin)
    ? origin
    : DEFAULT_WEB_ORIGIN;

  res.setHeader('Access-Control-Allow-Origin', resolvedOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-API-Key');
  res.setHeader('Cache-Control', 'no-store');
}

function parseBody(req) {
  if (!req.body) return {};
  if (Buffer.isBuffer(req.body)) {
    try { return JSON.parse(req.body.toString('utf8')); } catch { return {}; }
  }
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  return typeof req.body === 'object' ? req.body : {};
}

module.exports = { parseBody, setCorsHeaders };
