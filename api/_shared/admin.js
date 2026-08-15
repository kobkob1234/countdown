const admin = require('firebase-admin');

const FIREBASE_DATABASE_URL = process.env.FIREBASE_DATABASE_URL
  || 'https://countdown-463de-default-rtdb.firebaseio.com';

function ensureAdmin() {
  if (admin.apps.length) return admin;

  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (raw) {
    let serviceAccount;
    try {
      serviceAccount = JSON.parse(raw);
    } catch (error) {
      throw new Error(`FIREBASE_SERVICE_ACCOUNT is not valid JSON: ${error.message}`, { cause: error });
    }

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: FIREBASE_DATABASE_URL
    });
  } else {
    admin.initializeApp({
      credential: admin.credential.applicationDefault(),
      databaseURL: FIREBASE_DATABASE_URL
    });
  }

  return admin;
}

function getAdminDatabase() {
  return ensureAdmin().database();
}

function getAdminAuth() {
  return ensureAdmin().auth();
}

module.exports = { ensureAdmin, getAdminAuth, getAdminDatabase };
