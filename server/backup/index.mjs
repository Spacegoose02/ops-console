// Backups of what only the console knows: decisions, Docket, calls, Inbox,
// Handoffs and settings. Everything else in /data is a cache of GitHub, the
// transcripts or Docker and rebuilds itself. Keys, tokens and push devices
// are left out, so a downloaded backup isn't a way in.
//
// One file a day goes to /data/backups (the newest 14 are kept), and the
// dashboard has a download button. Restore with server/backup/restore.mjs.
import fs from 'node:fs/promises';
import path from 'node:path';

export const FILES = ['decisions', 'docket', 'calls', 'inbox', 'handoffs', 'feed-acks', 'layout', 'notify-settings', 'sync-settings', 'health-expected', 'digests', 'local-projects'];
const KEEP = 14;
const NAME = /^ops-console-\d{4}-\d{2}-\d{2}\.json$/;

export async function buildBackup(store, { version = null, now = Date.now() } = {}) {
  const files = {};
  for (const f of FILES) {
    const v = await store.read(f);
    if (v !== null) files[f] = v;
  }
  return { format: 'ops-console-backup', formatVersion: 1, createdAt: new Date(now).toISOString(), version, files };
}

/** Writes a backup's files back. Throws before touching anything if it's not one. */
export async function restoreBackup(store, backup) {
  if (backup?.format !== 'ops-console-backup' || backup.formatVersion !== 1 || !backup.files || typeof backup.files !== 'object') {
    throw new Error('not an ops-console backup');
  }
  const names = Object.keys(backup.files).filter((f) => FILES.includes(f) && backup.files[f] && typeof backup.files[f] === 'object');
  for (const f of names) await store.write(f, backup.files[f]);
  return names;
}

export function createBackups(store, { version, timezone = () => 'UTC', now = () => Date.now() } = {}) {
  const dir = path.join(store.dir, 'backups');
  const list = async () => (await fs.readdir(dir).catch(() => [])).filter((f) => NAME.test(f)).sort().reverse();
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: timezone(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now()));

  return {
    list,
    build: () => buildBackup(store, { version, now: now() }),
    fileName: () => `ops-console-${today()}.json`,
    collector: {
      id: 'selfbackup',
      intervalSeconds: 3600,
      async run() {
        await fs.mkdir(dir, { recursive: true });
        const name = `ops-console-${today()}.json`;
        const target = path.join(dir, name);
        if (!(await fs.stat(target).catch(() => null))) {
          await fs.writeFile(`${target}.tmp`, JSON.stringify(await buildBackup(store, { version, now: now() })));
          await fs.rename(`${target}.tmp`, target);
        }
        const files = await list();
        for (const f of files.slice(KEEP)) await fs.rm(path.join(dir, f), { force: true });
        return { latest: files[0] || null, count: Math.min(files.length, KEEP) };
      },
    },
  };
}
