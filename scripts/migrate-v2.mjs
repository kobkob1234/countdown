import crypto from 'node:crypto';
import { adminDatabase } from './firebase-admin.mjs';

const apply = process.argv.includes('--apply');
const db = adminDatabase();
const snapshot = await db.ref('users').once('value');
const users = snapshot.val() || {};
const now = Date.now();
const nowIso = new Date(now).toISOString();
const migrationId = 'v2';
const patch = {};
let plannerUsers = 0;
let examBackups = 0;

function stableBlockId(block, index) {
  if (block?.id) return String(block.id);
  const source = `${block?.date || ''}|${block?.start || ''}|${block?.title || ''}|${index}`;
  return `legacy-${crypto.createHash('sha256').update(source).digest('hex').slice(0, 16)}`;
}

for (const [userId, user] of Object.entries(users)) {
  const planner = user?.plannerBlocks;
  const legacyItems = Array.isArray(planner) ? planner : (Array.isArray(planner?.items) ? planner.items : null);
  if (legacyItems) {
    const entities = {};
    legacyItems.forEach((block, index) => {
      const id = stableBlockId(block, index);
      entities[id] = {
        ...(block || {}), id, schemaVersion: 2,
        createdAt: block?.createdAt || nowIso,
        updatedAt: nowIso,
        revision: Math.max(1, Number(block?.revision) || 0),
        timeZone: 'Asia/Jerusalem'
      };
    });
    patch[`legacyBackup/v1/users/${userId}/plannerBlocks`] = { data: planner, backedUpAt: now, retainUntil: now + 7 * 86400000 };
    patch[`users/${userId}/plannerBlocks`] = { schemaVersion: 2, updatedAt: now, items: entities };
    plannerUsers += 1;
  }

  const exam = user?.examMode;
  if (exam && exam.schemaVersion !== 2) {
    patch[`legacyBackup/v1/users/${userId}/examMode`] = { data: exam, backedUpAt: now, retainUntil: now + 7 * 86400000 };
    examBackups += 1;
  }
}

patch[`operations/migrations/${migrationId}`] = {
  status: apply ? 'applied' : 'dry-run',
  updatedAt: now,
  plannerUsers,
  examBackups,
  examStatus: 'backed-up-awaiting-typed-client-conversion'
};

console.log(JSON.stringify({ apply, plannerUsers, examBackups, writes: Object.keys(patch).length }, null, 2));
if (!apply) {
  console.log('Dry run only. Export production first, then rerun with --apply.');
} else {
  await db.ref().update(patch);
  console.log('Migration v2 applied atomically.');
}
