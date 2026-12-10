// When started as root (the Docker default), make the data folder belong to
// PUID:PGID and then drop to that user, so files on the Unraid share end up
// owned by nobody:users like other appdata.
import fs from 'node:fs/promises';
import path from 'node:path';

async function chownTree(dir, uid, gid) {
  await fs.chown(dir, uid, gid);
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await chownTree(full, uid, gid);
    else await fs.lchown(full, uid, gid);
  }
}

// extraGids: supplementary groups to keep, e.g. the Docker socket's group so
// the container list still works after dropping root (see README).
export async function dropPrivileges(dataDir, env = process.env, extraGids = []) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return null;
  if (env.PUID === '0' || !env.PUID) return null; // explicitly run as root
  const uid = Number(env.PUID);
  const gid = Number(env.PGID ?? env.PUID);
  await fs.mkdir(dataDir, { recursive: true });
  await chownTree(dataDir, uid, gid);
  process.setgroups?.([...new Set([gid, ...extraGids.filter((g) => Number.isInteger(g) && g > 0)])]);
  process.setgid(gid);
  process.setuid(uid);
  return { uid, gid, extraGids };
}
