// Server health: disk usage for each configured mount, plus memory, load and
// uptime. Inside Docker, /proc reports the host's memory and load, which is
// what you want to see for an Unraid box.
import fs from 'node:fs/promises';
import os from 'node:os';

async function memInfo() {
  try {
    const text = await fs.readFile('/proc/meminfo', 'utf8');
    const kb = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(text)?.[1] || 0) * 1024;
    const total = kb('MemTotal');
    const available = kb('MemAvailable') || kb('MemFree');
    return { total, used: total - available, available };
  } catch {
    const total = os.totalmem();
    return { total, used: total - os.freemem(), available: os.freemem() };
  }
}

export async function diskUsage({ label, path }) {
  try {
    const s = await fs.statfs(path);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    const used = total - s.bfree * s.bsize;
    // Same formula as df: reserved blocks count as neither used nor free.
    const percent = used + free > 0 ? Math.round((used / (used + free)) * 1000) / 10 : 0;
    return { label, path, total, free, used, percent };
  } catch (err) {
    return { label, path, error: err.code || err.message };
  }
}

export function createSystemCollector(config) {
  const cfg = config.system;
  return {
    id: 'system',
    intervalSeconds: cfg.refreshSeconds,
    async run() {
      const disks = await Promise.all(cfg.disks.map(diskUsage));
      for (const d of disks) d.warn = d.percent >= cfg.diskWarnPercent;
      return {
        hostname: process.env.HOST_LABEL || os.hostname(),
        uptimeSeconds: os.uptime(),
        load: os.loadavg(),
        cpus: os.cpus().length,
        memory: await memInfo(),
        disks,
        diskWarnPercent: cfg.diskWarnPercent,
      };
    },
  };
}
