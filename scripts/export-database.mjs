import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { adminDatabase } from './firebase-admin.mjs';

const outputDirectory = resolve(process.cwd(), 'backups');
const stamp = new Date().toISOString().replaceAll(':', '-');
const outputPath = resolve(outputDirectory, `firebase-${stamp}.json`);
const snapshot = await adminDatabase().ref().once('value');
await mkdir(outputDirectory, { recursive: true });
await writeFile(outputPath, `${JSON.stringify(snapshot.val() || {}, null, 2)}\n`, { mode: 0o600 });
console.log(`Firebase export written to ${outputPath}`);
