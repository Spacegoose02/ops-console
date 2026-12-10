import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { parseDockerHost, createDockerClient, normalizeContainer } from '../server/health/docker.mjs';
import { assessContainers, createHealth } from '../server/health/index.mjs';
import { checkBackup } from '../server/health/backups.mjs';
import { parseBackupPaths } from '../server/config.mjs';
import { Store } from '../server/lib/store.mjs';
import { _setBus } from '../server/lib/notify-hook.mjs';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'ops-health-'));

test('parseDockerHost and parseBackupPaths', () => {
  assert.deepEqual(parseDockerHost('unix:///var/run/docker.sock'), { socketPath: '/var/run/docker.sock' });
  assert.deepEqual(parseDockerHost('tcp://dockerproxy:2375'), { host: 'dockerproxy', port: 2375 });
  assert.equal(parseDockerHost(''), null);
  assert.throws(() => parseDockerHost('ssh://x'));
  assert.deepEqual(parseBackupPaths('Appdata=/backups/ab|48, Flash=/backups/flash'), [
    { label: 'Appdata', path: '/backups/ab', maxAgeHours: 48 },
    { label: 'Flash', path: '/backups/flash' },
  ]);
});

const ctr = (name, state, extra = {}) => ({ name, state, exitCode: state === 'running' ? 0 : 1, restartCount: 0, health: null, ...extra });

test('assessContainers flags watched containers that stop, loop or fail health', () => {
  const items = assessContainers([
    ctr('plex', 'running'),
    ctr('sonarr', 'exited'),
    ctr('old', 'exited'),
    ctr('db', 'running', { health: 'unhealthy' }),
    ctr('flappy', 'restarting'),
    ctr('web', 'running', { restartCount: 3 }),
    ctr('noisy', 'exited'),
  ], {
    expected: { sonarr: 't', plex: 't', noisy: 't' },
    watch: ['nginx'],
    ignore: ['noisy'],
    previous: { web: { restartCount: 1 } },
  });
  const by = Object.fromEntries(items.map((c) => [c.name, c]));
  assert.equal(by.plex.level, 'ok');
  assert.equal(by.sonarr.level, 'bad');
  assert.match(by.sonarr.problem, /exited with code 1/);
  assert.equal(by.old.level, 'off');
  assert.equal(by.db.level, 'bad');
  assert.equal(by.flappy.level, 'bad');
  assert.equal(by.web.level, 'warn');
  assert.equal(by.noisy.level, 'ignored');
  assert.equal(by.nginx.problem, 'Not found (removed or renamed?)');
  assert.equal(items[0].level, 'bad');
});

test('docker client talks to the API over a unix socket, GET only', async () => {
  const dir = await tmp();
  const sock = path.join(dir, 'docker.sock');
  const methods = new Set();
  const server = http.createServer((req, res) => {
    methods.add(req.method);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/containers/json?all=1') {
      return res.end(JSON.stringify([{ Id: 'abcdef1234567890', Names: ['/plex'], Image: 'plex:latest', State: 'running', Status: 'Up 2 hours (healthy)' }]));
    }
    if (req.url.startsWith('/containers/abcdef1234567890/json')) {
      return res.end(JSON.stringify({ RestartCount: 2, State: { Status: 'running', StartedAt: '2026-12-10T00:00:00Z', FinishedAt: '0001-01-01T00:00:00Z', ExitCode: 0, Health: { Status: 'healthy' } }, HostConfig: { RestartPolicy: { Name: 'unless-stopped' } } }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((r) => server.listen(sock, r));
  try {
    const list = await createDockerClient(`unix://${sock}`).containers();
    assert.deepEqual(list[0], {
      id: 'abcdef123456', name: 'plex', image: 'plex:latest', state: 'running', status: 'Up 2 hours (healthy)', health: 'healthy',
      startedAt: '2026-12-10T00:00:00Z', finishedAt: null, exitCode: 0, oomKilled: false, restartCount: 2, restartPolicy: 'unless-stopped',
    });
    assert.deepEqual([...methods], ['GET']);
  } finally {
    server.close();
  }
  assert.equal(normalizeContainer({ Id: 'x', Names: ['/a'], State: 'exited', Status: 'Exited (0)' }, null).restartCount, null);
});

test('checkBackup: fresh, stale, failed and missing', async () => {
  const dir = await tmp();
  const now = Date.now();
  const run = path.join(dir, 'ab_20261208_030001');
  await fs.mkdir(run);
  await fs.writeFile(path.join(run, 'plex.tar.gz'), 'x');
  assert.equal((await checkBackup({ label: 'A', path: dir }, 24, now)).state, 'ok');
  assert.equal((await checkBackup({ label: 'A', path: dir, maxAgeHours: 1 }, 24, now + 3 * 3600_000)).state, 'stale');
  assert.equal((await checkBackup({ label: 'A', path: path.join(dir, 'nope') }, 24, now)).state, 'missing');
  const failed = path.join(dir, 'ab_20261209_030001-failed');
  await fs.mkdir(failed);
  const later = new Date(now + 1000);
  await fs.utimes(failed, later, later);
  assert.equal((await checkBackup({ label: 'A', path: dir }, 24, now)).state, 'failed');
});

test('health collector watches containers once seen running and alerts through the bus', async () => {
  const dir = await tmp();
  const store = new Store(dir);
  await store.init();
  const sent = [];
  const cleared = [];
  const bus = (type, payload) => sent.push([type, payload.key]);
  bus.clear = (type, key) => cleared.push([type, key]);
  _setBus(bus);
  let states = { plex: 'running', sonarr: 'running' };
  const dockerFactory = () => ({ containers: async () => Object.entries(states).map(([name, state]) => ctr(name, state)) });
  const backupDir = path.join(dir, 'bk');
  const config = { health: { dockerHost: 'tcp://proxy:2375', watch: [], ignore: [], refreshSeconds: 60, backups: [{ label: 'Appdata', path: backupDir }], backupMaxAgeHours: 24 } };
  const h = createHealth(config, store, { dockerFactory });
  let data = await h.collector.run();
  assert.equal(data.totals.running, 2);
  assert.equal(data.totals.down, 1); // the backup folder is missing
  assert.deepEqual(sent, [['backup-failed', 'Appdata']]);

  states = { plex: 'running', sonarr: 'exited' };
  data = await h.collector.run();
  assert.equal(data.containers.items[0].name, 'sonarr');
  assert.equal(data.containers.items[0].level, 'bad');
  assert.ok(sent.some(([t, k]) => t === 'container-down' && k === 'sonarr'));
  assert.ok(h.collector.digest(data)[0].text.includes('sonarr'));

  assert.equal((await h.unwatch('sonarr')).changed, true);
  data = await h.collector.run();
  assert.equal(data.containers.items.find((c) => c.name === 'sonarr').level, 'off');
  assert.ok(cleared.some(([t, k]) => t === 'container-down' && k === 'sonarr'));
  _setBus(undefined);
});
