// Disk usage walker. Never follows symlinks, counts allocated blocks when the
// filesystem reports them (like du) and stops at a shared budget, so a huge
// tree over SMB can't stall the container. Results say when they're partial.
import fs from 'node:fs/promises';
import path from 'node:path';

export class Budget {
  constructor({ maxEntries = 3_000_000, maxMs = 10 * 60_000 } = {}) {
    this.left = maxEntries;
    this.deadline = Date.now() + maxMs;
  }
  get spent() { return this.left <= 0 || Date.now() > this.deadline; }
}

const sizeOf = (st) => (st.blocks > 0 ? st.blocks * 512 : st.size);

// exclude: absolute paths to skip (they're measured separately).
export async function du(root, { budget = new Budget(), exclude = new Set(), concurrency = 16 } = {}) {
  const out = { path: root, bytes: 0, files: 0, dirs: 0, partial: false, newest: 0 };
  let st;
  try {
    st = await fs.lstat(root);
  } catch (err) {
    return { ...out, error: err.code || err.message };
  }
  if (!st.isDirectory()) return { ...out, bytes: sizeOf(st), files: 1, newest: st.mtimeMs };
  const queue = [root];
  async function worker() {
    while (queue.length) {
      if (budget.spent) { out.partial = true; return; }
      const dir = queue.pop();
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue; // unreadable folder: skip it, keep the rest
      }
      out.dirs += 1;
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (exclude.has(p)) continue;
        budget.left -= 1;
        if (e.isDirectory()) { queue.push(p); continue; }
        if (e.isSymbolicLink()) continue;
        try {
          const s = await fs.lstat(p);
          out.bytes += sizeOf(s);
          out.files += 1;
          if (s.mtimeMs > out.newest) out.newest = s.mtimeMs;
        } catch { /* vanished */ }
      }
    }
  }
  // Workers pick up folders as others push them; loop until the queue drains.
  while (queue.length && !budget.spent) await Promise.all(Array.from({ length: concurrency }, worker));
  if (queue.length) out.partial = true;
  return out;
}

// One level of breakdown: each child of `root` measured on its own.
export async function duChildren(root, opts = {}) {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    return { error: err.code || err.message, children: [] };
  }
  const children = [];
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const p = path.join(root, e.name);
    if (opts.exclude?.has(p)) continue;
    const r = await du(p, opts);
    children.push({ name: e.name + (e.isDirectory() ? '/' : ''), ...r });
  }
  children.sort((a, b) => b.bytes - a.bytes);
  return { children };
}
