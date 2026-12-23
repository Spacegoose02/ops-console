// Restores a backup into DATA_DIR. Stop the console first: it keeps its data
// in memory and would write over the restored files.
//   node server/backup/restore.mjs /data/backups/ops-console-2026-12-22.json
import fs from 'node:fs/promises';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { buildBackup, restoreBackup } from './index.mjs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node server/backup/restore.mjs <backup.json>');
  process.exit(1);
}
const dir = path.resolve(process.env.DATA_DIR || './data');
const store = new Store(dir);
await store.init();
const owner = await fs.stat(dir);
try {
  const backup = JSON.parse(await fs.readFile(file, 'utf8'));
  // Keep what's there now, in case this was the wrong file.
  const undo = path.join(dir, `before-restore-${Date.now()}.json`);
  await fs.writeFile(undo, JSON.stringify(await buildBackup(store)));
  const names = await restoreBackup(store, backup);
  // Run as root in the container, the files must still belong to the app's user.
  if (process.getuid?.() === 0) for (const f of [undo, ...names.map((n) => store.file(n))]) await fs.chown(f, owner.uid, owner.gid);
  console.log(`Restored ${names.join(', ')} from ${backup.createdAt}. The previous data is in ${undo}.`);
} catch (err) {
  console.error(`Nothing restored: ${err.message}`);
  process.exit(1);
}
