// Backup freshness: for each configured folder, find the newest file (up to
// three levels down, so dated run folders like ab_20261208_030001/ work) and
// compare its age with the folder's max age.
//
// Also flags a run that marked itself as failed: if the newest entry at the
// top of the folder has "fail" in its name (the Appdata Backup plugin's
// convention for a run that went wrong), the backup counts as failed even if
// it's recent.
import fs from 'node:fs/promises';
import path from 'node:path';

async function newestFile(dir, depth, budget) {
  let best = null;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (budget.left-- <= 0) break;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 0) {
        const sub = await newestFile(full, depth - 1, budget);
        if (sub && (!best || sub.mtime > best.mtime)) best = sub;
      }
    } else if (e.isFile()) {
      try {
        const st = await fs.stat(full);
        if (!best || st.mtimeMs > best.mtime) best = { path: full, mtime: st.mtimeMs, size: st.size };
      } catch {
        /* vanished */
      }
    }
  }
  return best;
}

async function newestTopEntry(dir) {
  let best = null;
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    try {
      const st = await fs.stat(path.join(dir, e.name));
      if (!best || st.mtimeMs > best.mtime) best = { name: e.name, mtime: st.mtimeMs };
    } catch {
      /* vanished */
    }
  }
  return best;
}

export async function checkBackup({ label, path: dir, maxAgeHours }, defaultMaxAgeHours, now = Date.now()) {
  const maxAge = maxAgeHours || defaultMaxAgeHours;
  const base = { label, path: dir, maxAgeHours: maxAge };
  try {
    const st = await fs.stat(dir);
    if (!st.isDirectory()) return { ...base, state: 'missing', problem: 'Not a folder' };
  } catch (err) {
    return { ...base, state: 'missing', problem: err.code === 'ENOENT' ? 'Folder not found (is it mounted?)' : err.code || err.message };
  }
  const newest = await newestFile(dir, 3, { left: 20000 });
  if (!newest) return { ...base, state: 'stale', problem: 'No backup files found' };
  const top = await newestTopEntry(dir);
  const ageHours = (now - newest.mtime) / 3600_000;
  const out = {
    ...base,
    latestAt: new Date(newest.mtime).toISOString(),
    latestFile: path.relative(dir, newest.path),
    ageHours: Math.round(ageHours * 10) / 10,
  };
  if (top && /fail/i.test(top.name)) return { ...out, state: 'failed', problem: `Latest run is marked failed: ${top.name}` };
  if (ageHours > maxAge) return { ...out, state: 'stale', problem: `Newest file is ${Math.round(ageHours)}h old (max ${maxAge}h)` };
  return { ...out, state: 'ok' };
}
