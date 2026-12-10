// Container and backup health.
//
// Containers: every container the Docker API lists, with state, uptime,
// restart count and health check. A container is "watched" once it has been
// seen running (or if it's in DOCKER_WATCH); a watched container that stops,
// restarts in a loop or turns unhealthy is flagged as down until it's back,
// or until you mark it as intentionally stopped.
//
// Backups: freshness of each BACKUP_PATHS folder (see backups.mjs).
import fs from 'node:fs/promises';
import { createDockerClient } from './docker.mjs';
import { checkBackup } from './backups.mjs';
import { alert, recover } from '../lib/notify-hook.mjs';

const DEFAULT_SOCKET = '/var/run/docker.sock';

export async function resolveDockerHost(configured) {
  if (configured) return configured;
  try {
    if ((await fs.stat(DEFAULT_SOCKET)).isSocket()) return `unix://${DEFAULT_SOCKET}`;
  } catch {
    /* not mounted */
  }
  return '';
}

const matches = (name, patterns) =>
  patterns.some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p));

// Pure: decides each container's level and problem.
//   level: ok | warn | bad | off (stopped, not watched) | ignored
export function assessContainers(containers, { expected = {}, watch = [], ignore = [], previous = {} } = {}) {
  const out = containers.map((c) => {
    const watched = matches(c.name, watch) || Boolean(expected[c.name]);
    if (matches(c.name, ignore)) return { ...c, watched: false, level: 'ignored' };
    const prev = previous[c.name];
    const restartedBy = prev?.restartCount != null && c.restartCount != null ? c.restartCount - prev.restartCount : 0;
    let level = 'ok';
    let problem = null;
    if (c.state === 'restarting') [level, problem] = ['bad', 'Restart loop'];
    else if (c.state === 'running' && c.health === 'unhealthy') [level, problem] = ['bad', 'Health check failing'];
    else if (c.state !== 'running' && watched) {
      const how = c.oomKilled ? 'killed (out of memory)' : c.exitCode != null ? `exited with code ${c.exitCode}` : c.state;
      [level, problem] = ['bad', `Stopped: ${how}`];
    } else if (c.state !== 'running') level = 'off';
    else if (restartedBy > 0) [level, problem] = ['warn', `Restarted ${restartedBy}× since last check`];
    return { ...c, watched, level, problem };
  });
  for (const name of watch) {
    if (name.endsWith('*') || out.some((c) => c.name === name)) continue;
    out.push({ name, state: 'missing', watched: true, level: 'bad', problem: 'Not found (removed or renamed?)' });
  }
  const order = { bad: 0, warn: 1, ok: 2, off: 3, ignored: 4 };
  return out.sort((a, b) => order[a.level] - order[b.level] || a.name.localeCompare(b.name));
}

export function createHealth(config, store, { dockerFactory = createDockerClient } = {}) {
  const cfg = config.health;
  let expected = null; // name -> ISO time first seen running
  let previous = {}; // name -> last container record (for restart deltas)
  const ready = (async () => {
    expected = (await store.read('health-expected')) || {};
  })();

  async function containers() {
    const host = await resolveDockerHost(cfg.dockerHost);
    if (!host) return { configured: false, items: [], message: 'Mount /var/run/docker.sock read-only or set DOCKER_HOST to a socket proxy (see README)' };
    let list;
    try {
      list = await dockerFactory(host).containers();
    } catch (err) {
      return { configured: true, host: host.replace(/^unix:\/\//, ''), items: [], error: err.message };
    }
    let changed = false;
    for (const c of list) {
      if (c.state === 'running' && !expected[c.name]) {
        expected[c.name] = new Date().toISOString();
        changed = true;
      }
    }
    // Forget containers that no longer exist.
    const names = new Set(list.map((c) => c.name));
    for (const n of Object.keys(expected)) if (!names.has(n)) { delete expected[n]; changed = true; }
    if (changed) await store.write('health-expected', expected);
    const items = assessContainers(list, { expected, watch: cfg.watch, ignore: cfg.ignore, previous });
    previous = Object.fromEntries(list.map((c) => [c.name, c]));
    return { configured: true, host: host.replace(/^unix:\/\//, ''), items };
  }

  async function notifyChanges(data) {
    for (const c of data.containers.items) {
      if (c.level === 'bad') {
        await alert('container-down', { title: `${c.name}: ${c.problem}`, body: c.image || '', url: '/#dashboard', key: c.name });
      } else if (c.level === 'ok' || c.level === 'off' || c.level === 'ignored') {
        await recover('container-down', c.name);
      }
    }
    for (const b of data.backups) {
      if (b.state === 'ok') await recover('backup-failed', b.label);
      else await alert('backup-failed', { title: `Backup ${b.label}: ${b.state}`, body: b.problem || '', url: '/#dashboard', key: b.label });
    }
  }

  const collector = {
    id: 'health',
    intervalSeconds: cfg.refreshSeconds,
    async run() {
      await ready;
      const [ctr, backups] = await Promise.all([
        containers(),
        Promise.all(cfg.backups.map((b) => checkBackup(b, cfg.backupMaxAgeHours))),
      ]);
      const data = {
        containers: ctr,
        backups,
        totals: {
          running: ctr.items.filter((c) => c.state === 'running').length,
          total: ctr.items.length,
          down: ctr.items.filter((c) => c.level === 'bad').length + backups.filter((b) => b.state !== 'ok').length,
        },
      };
      await notifyChanges(data);
      return data;
    },
    digest(data) {
      if (!data) return [];
      const lines = [];
      const bad = data.containers?.items?.filter((c) => c.level === 'bad') || [];
      if (data.containers?.configured) {
        lines.push(bad.length
          ? { text: `Containers down: ${bad.map((c) => c.name).join(', ')}`, level: 'bad' }
          : { text: `Containers: ${data.totals.running}/${data.totals.total} running, none down`, level: 'ok' });
      }
      for (const b of data.backups || []) {
        lines.push({ text: `Backup ${b.label}: ${b.state === 'ok' ? `${Math.round(b.ageHours)}h old` : b.problem}`, level: b.state === 'ok' ? 'ok' : 'bad' });
      }
      return lines;
    },
  };

  return {
    collector,
    // "Intentionally stopped": stop watching a container until it runs again.
    async unwatch(name) {
      await ready;
      if (matches(name, cfg.watch)) return { ok: false, error: 'This container is in DOCKER_WATCH; remove it there' };
      if (!expected[name]) return { ok: true, changed: false };
      delete expected[name];
      await store.write('health-expected', expected);
      await recover('container-down', name);
      return { ok: true, changed: true };
    },
  };
}
