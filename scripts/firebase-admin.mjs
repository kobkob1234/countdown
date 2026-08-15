import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getDatabase } from 'firebase-admin/database';

export function adminDatabase() {
  const existing = getApps()[0];
  if (existing) return getDatabase(existing);
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  const credential = raw ? cert(JSON.parse(raw)) : applicationDefault();
  const app = initializeApp({
    credential,
    databaseURL: process.env.FIREBASE_DATABASE_URL
      || 'https://countdown-463de-default-rtdb.firebaseio.com'
  });
  return getDatabase(app);
}
