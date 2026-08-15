const configuredApiBase = String(
  window.COUNTDOWN_CONFIG?.apiBaseUrl
  || localStorage.getItem('countdown_api_base_url')
  || (location.hostname.endsWith('github.io') ? 'https://counter-anti.vercel.app' : '')
).trim().replace(/\/$/, '');

export const API_BASE_URL = configuredApiBase;

export function apiUrl(path) {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE_URL}${normalizedPath}`;
}
