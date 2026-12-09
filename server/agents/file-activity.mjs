// Shared helper for CLI agents that write session files to disk. It only
// lists directories and reads mtimes; it never opens transcript contents.
import fs from 'node:fs/promises';
import path from 'node:path';

export async function scanActivity(root, { match = () => true, maxDepth = 4, maxEntries = 20000 } = {}) {
  const files = [];
  let seen = 0;
  async function walk(dir, depth) {
    if (depth > maxDepth || seen > maxEntries) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      seen += 1;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full, depth + 1);
      else if (e.isFile() && match(full)) {
        try {
          const st = await fs.stat(full);
          files.push({ path: full, rel: path.relative(root, full), mtime: st.mtimeMs, size: st.size });
        } catch {
          /* file vanished */
        }
      }
    }
  }
  await walk(root, 0);
  files.sort((a, b) => b.mtime - a.mtime);
  return files;
}

export async function dirExists(dir) {
  if (!dir) return false;
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

export function activityState(latestMs, activeMinutes = 10) {
  if (!latestMs) return 'idle';
  return Date.now() - latestMs < activeMinutes * 60_000 ? 'active' : 'idle';
}
