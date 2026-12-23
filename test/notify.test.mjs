import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { encryptPayload, vapidHeader, generateVapidKeys, vapidKeyObject } from '../server/notify/webpush.mjs';
import { createNotifier, inQuietHours, localClock, sanitizeSettings, defaultSettings } from '../server/notify/index.mjs';
import { createWatch, finishedSessions, ciTurnedRed, diskLevel, callActions } from '../server/notify/watch.mjs';
import { buildDigest, createDigest, pushText } from '../server/notify/digest.mjs';
import { Store } from '../server/lib/store.mjs';
import { Scheduler } from '../server/lib/scheduler.mjs';

const b64u = (b) => Buffer.from(b).toString('base64url');
const tmpStore = async () => {
  const s = new Store(await fs.mkdtemp(path.join(os.tmpdir(), 'ops-notify-')));
  await s.init();
  return s;
};

// What the browser does with an aes128gcm push (RFC 8291), for checking.
function decrypt(body, uaEcdh, authSecret) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const shared = uaEcdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaEcdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const data = body.subarray(21 + idlen);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(data.subarray(-16));
  const plain = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  assert.equal(plain.at(-1), 2, 'last-record delimiter');
  return plain.subarray(0, -1).toString();
}

function fakeDevice() {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ua, auth, sub: { endpoint: `https://push.example.com/send/${crypto.randomBytes(6).toString('hex')}`, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) } } };
}

function fakeFetch(statusFor = () => 201) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, ...opts });
    const status = statusFor(url, calls.length);
    return { ok: status < 300, status, text: async () => '' };
  };
  fn.calls = calls;
  return fn;
}

test('payload encryption matches the RFC 8291 test vector', () => {
  const as = crypto.createECDH('prime256v1');
  as.setPrivateKey(Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'));
  const out = encryptPayload('When I grow up, I want to be a watermelon', {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  }, { salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), ecdh: as });
  assert.equal(b64u(out), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('encrypted payload round-trips for a fresh device', () => {
  const dev = fakeDevice();
  const body = encryptPayload(JSON.stringify({ title: 'hi ✓' }), dev.sub.keys);
  assert.deepEqual(JSON.parse(decrypt(body, dev.ua, dev.auth)), { title: 'hi ✓' });
});

test('VAPID header carries a verifiable ES256 JWT for the push origin', () => {
  const keys = generateVapidKeys();
  vapidKeyObject(keys);
  const h = vapidHeader('https://fcm.googleapis.com/fcm/send/abc', keys, 'mailto:me@example.com', { now: 1_700_000_000_000 });
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h);
  assert.ok(m);
  assert.equal(m[4], keys.publicKey);
  const claims = JSON.parse(Buffer.from(m[2], 'base64url'));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.exp, 1_700_000_000 + 12 * 3600);
  const pub = Buffer.from(keys.publicKey, 'base64url');
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3], 'base64url')));
});

test('quiet hours wrap midnight in the chosen time zone', () => {
  const q = { enabled: true, start: '22:00', end: '07:00' };
  const tz = 'America/New_York';
  // 2026-12-10 03:30 UTC = 22:30 EST
  assert.equal(inQuietHours(q, tz, Date.parse('2026-12-10T03:30:00Z')), true);
  // 12:00 UTC = 07:00 EST: quiet just ended
  assert.equal(inQuietHours(q, tz, Date.parse('2026-12-10T12:00:00Z')), false);
  assert.equal(inQuietHours({ ...q, enabled: false }, tz, Date.parse('2026-12-10T03:30:00Z')), false);
  assert.equal(inQuietHours({ enabled: true, start: '13:00', end: '14:00' }, 'UTC', Date.parse('2026-12-10T13:59:00Z')), true);
  assert.deepEqual(localClock(tz, Date.parse('2026-12-10T03:30:00Z')), { date: '2026-12-09', minutes: 22 * 60 + 30 });
});

test('settings are validated', () => {
  const base = defaultSettings();
  assert.equal(base.digest.time, '08:00');
  assert.equal(base.timezone, 'America/New_York');
  const s = sanitizeSettings({ types: { 'ci-failing': false, bogus: false }, quiet: { enabled: true, start: '23:15' }, timezone: 'Europe/Berlin' }, base);
  assert.equal(s.types['ci-failing'], false);
  assert.equal('bogus' in s.types, false);
  assert.equal(s.quiet.start, '23:15');
  assert.equal(s.timezone, 'Europe/Berlin');
  assert.throws(() => sanitizeSettings({ digest: { time: '8am' } }, base), /HH:MM/);
  assert.throws(() => sanitizeSettings({ timezone: 'Mars/Base' }, base), /time zone/);
});

test('notifier: subscribe, push, dedupe, toggles, gone devices', async () => {
  const store = await tmpStore();
  const dev = fakeDevice();
  const dead = fakeDevice();
  const fetchImpl = fakeFetch((url) => (url === dead.sub.endpoint ? 410 : 201));
  const n = createNotifier({ store, fetchImpl, log: {} });
  await n.ready;
  assert.equal((await store.read('vapid')).publicKey, n.publicKey, 'keys persisted');
  await assert.rejects(n.subscribe({ subscription: { endpoint: 'http://insecure', keys: dev.sub.keys } }), /bad endpoint/);
  await n.subscribe({ subscription: dev.sub, label: 'phone' });
  await n.subscribe({ subscription: dead.sub, label: 'old' });

  const r = await n.notify('ci-failing', { title: 'CI failing: app', body: 'build', url: '/#dashboard', key: 'app:1' });
  assert.equal(r.sent, 1);
  assert.equal(r.removed, 1, 'a 410 forgets the device');
  const req = fetchImpl.calls.find((c) => c.url === dev.sub.endpoint);
  assert.equal(req.headers['Content-Encoding'], 'aes128gcm');
  assert.match(req.headers.Authorization, /^vapid t=/);
  const msg = JSON.parse(decrypt(req.body, dev.ua, dev.auth));
  assert.equal(msg.title, 'CI failing: app');
  assert.equal(msg.url, '/#dashboard');
  assert.equal(msg.tag, 'ci-failing:app:1');

  assert.equal((await n.notify('ci-failing', { title: 'again', key: 'app:1' })).reason, 'duplicate');
  await n.clear('ci-failing', 'app:1');
  assert.equal((await n.notify('ci-failing', { title: 'again', key: 'app:1' })).sent, 1, 'clear re-arms');

  await n.updateSettings({ types: { 'agent-done': false } });
  assert.equal((await n.notify('agent-done', { title: 'x' })).reason, 'off');
  assert.equal((await n.notify('something-new', { title: 'custom' })).sent, 1, 'unknown types go under system');

  await n.updateSettings({ hideDetails: true });
  await n.notify('needs-you', { title: 'secret project', body: 'secret text', key: 'k' });
  const last = JSON.parse(decrypt(fetchImpl.calls.at(-1).body, dev.ua, dev.auth));
  assert.equal(last.title, 'Agent needs you');
  assert.doesNotMatch(last.body, /secret/);

  const v = await n.view(dev.sub.endpoint);
  assert.equal(v.devices.length, 1);
  assert.equal(v.devices[0].current, true);
  assert.equal('endpoint' in v.devices[0], false, 'endpoints stay on the server');
  assert.ok(v.log.length >= 3);
});

test('notifier: quiet hours hold alerts and release one bundle', async () => {
  const store = await tmpStore();
  const dev = fakeDevice();
  const fetchImpl = fakeFetch();
  let t = Date.parse('2026-12-10T04:00:00Z'); // 23:00 New York
  const n = createNotifier({ store, fetchImpl, log: {}, now: () => t });
  await n.subscribe({ subscription: dev.sub });
  await n.updateSettings({ quiet: { enabled: true, start: '22:00', end: '07:00', urgent: true } });
  assert.equal((await n.notify('ci-failing', { title: 'a', key: '1' })).held, true);
  assert.equal((await n.notify('disk', { title: 'b', key: '2' })).held, true);
  assert.equal((await n.notify('disk', { title: 'critical', key: '3', urgent: true })).sent, 1, 'urgent gets through');
  assert.equal((await n.notify('digest', { title: 'digest', key: 'd', bypassQuiet: true })).sent, 1);
  assert.equal(fetchImpl.calls.length, 2);
  await n.tick();
  assert.equal(fetchImpl.calls.length, 2, 'still quiet');
  t = Date.parse('2026-12-10T12:05:00Z'); // 07:05
  await n.tick();
  assert.equal(fetchImpl.calls.length, 3);
  const msg = JSON.parse(decrypt(fetchImpl.calls[2].body, dev.ua, dev.auth));
  assert.equal(msg.title, '2 alerts during quiet hours');
  assert.match(msg.body, /• a\n• b/);
  assert.equal((await n.view()).held, 0);
});

test('detectors', () => {
  assert.deepEqual(finishedSessions({ a: 'working', b: 'idle' }, [{ key: 'a', status: 'idle' }, { key: 'b', status: 'idle' }, { key: 'c', status: 'idle' }]).map((s) => s.key), ['a']);
  const repos = [{ fullName: 'o/a', ci: { state: 'failing' } }, { fullName: 'o/b', ci: { state: 'failing' } }, { fullName: 'o/c', ci: { state: 'failing' } }];
  assert.deepEqual(ciTurnedRed({ 'o/a': 'passing', 'o/b': 'failing' }, repos).map((r) => r.fullName), ['o/a'], 'new repos and already-red ones stay quiet');
  assert.equal(diskLevel({ percent: 80 }, 'ok', 85, 95), 'ok');
  assert.equal(diskLevel({ percent: 86 }, 'ok', 85, 95), 'warn');
  assert.equal(diskLevel({ percent: 84 }, 'warn', 85, 95), 'warn', 'hysteresis');
  assert.equal(diskLevel({ percent: 82 }, 'warn', 85, 95), 'ok');
  assert.equal(diskLevel({ percent: 96 }, 'warn', 85, 95), 'crit');
});

function harness() {
  const sent = [];
  const cleared = [];
  const notify = async (type, p) => { sent.push({ type, ...p }); return { sent: 1 }; };
  notify.clear = async (type, key) => { cleared.push(`${type}|${key}`); };
  return { sent, cleared, notify };
}

test('watch: first sight primes, later changes alert', async () => {
  const store = await tmpStore();
  const { sent, cleared, notify } = harness();
  let open = [{ id: 'old', agentName: 'Claude Code', project: 'x', reason: 'Asked you a question', text: 'A or B?' }];
  const calls = { list: () => ({ open }) };
  let sessions = [{ key: 's1', status: 'working', agentName: 'Claude Code', project: 'app', lastActivity: 't1' }];
  const feed = { view: () => ({ sessions, needsYou: [] }) };
  const scheduler = { state: { feed: { data: {} } }, collectors: new Map() };
  const w = createWatch({ store, scheduler, calls, feed, notify, config: {} });

  await w.onUpdate('feed', { data: {} });
  await w.onUpdate('github', { data: { configured: true, repos: [{ fullName: 'o/a', name: 'a', ci: { state: 'passing' } }] } });
  await w.onUpdate('system', { data: { diskWarnPercent: 85, disks: [{ label: 'Array', percent: 70, free: 1e12, total: 4e12, path: '/x' }] } });
  await w.onUpdate('agents', { data: { agents: [{ id: 'ollama', name: 'Ollama', state: 'idle' }] } });
  assert.equal(sent.length, 0, 'nothing on first sight');

  open = [...open, { id: 'c_new', live: true, sessionId: 'sess', agentName: 'Claude Code', project: 'app', reason: 'Plan waiting for approval', text: 'Plan ready' }];
  sessions = [{ key: 's1', status: 'idle', agentName: 'Claude Code', project: 'app', lastActivity: 't2', summary: { title: 'Opened PR #7' } }];
  await w.onUpdate('feed', { data: {} });
  await w.onUpdate('github', { data: { configured: true, repos: [{ fullName: 'o/a', name: 'a', defaultBranch: 'main', ci: { state: 'failing', name: 'CI', url: 'u1' } }] } });
  await w.onUpdate('system', { data: { diskWarnPercent: 85, disks: [{ label: 'Array', percent: 96, free: 1e11, total: 4e12, path: '/x' }] } });
  await w.onUpdate('agents', { data: { agents: [{ id: 'ollama', name: 'Ollama', state: 'offline', summary: 'Unreachable' }] } });

  const types = sent.map((s) => s.type);
  assert.deepEqual(types, ['needs-you', 'agent-done', 'ci-failing', 'disk', 'watcher-down']);
  assert.equal(sent[0].key, 'c_new', 'one alert per call, not per session');
  assert.match(sent[0].title, /Waiting on you: Claude Code · app/);
  assert.equal(sent[1].key, 'agent-done:s1:t2');
  assert.equal(sent[1].body, 'Opened PR #7');
  assert.equal(sent[3].urgent, true);

  // Pending AI summary: the summaries module sends it, not us.
  sessions = [{ key: 's2', status: 'working' }];
  await w.onUpdate('feed', { data: {} });
  sessions = [{ key: 's2', status: 'idle', aiSummaryPending: true }];
  await w.onUpdate('feed', { data: {} });
  assert.equal(sent.length, 5);

  // Collector failing three runs in a row, then recovering.
  for (let i = 0; i < 3; i += 1) await w.onUpdate('github', { error: 'GitHub 502' });
  assert.equal(sent.at(-1).key, 'collector:github');
  await w.onUpdate('agents', { data: { agents: [{ id: 'ollama', name: 'Ollama', state: 'active' }] } });
  assert.ok(cleared.includes('watcher-down|agent:ollama'));

  // State survives a restart: nothing re-alerts.
  const w2 = createWatch({ store, scheduler, calls, feed, notify, config: {} });
  const before = sent.length;
  await w2.onUpdate('feed', { data: {} });
  assert.equal(sent.length, before);
});

test('scheduler tells listeners about every run', async () => {
  const store = await tmpStore();
  const sch = new Scheduler(store, { log: {} });
  sch.register({ id: 'x', intervalSeconds: 60, run: async () => ({ v: 1 }) });
  const seen = [];
  sch.onUpdate((id, s) => seen.push([id, s.data]));
  await sch.run('x');
  assert.deepEqual(seen, [['x', { v: 1 }]]);
});

function digestFixture() {
  const now = Date.parse('2026-12-10T13:00:00Z');
  const scheduler = {
    collectors: new Map([['github', {}], ['backups', { digest: () => [{ text: 'Backup ok', level: 'ok' }, { text: 'Backup of appdata overdue', level: 'warn' }] }]]),
    state: {
      github: { data: { configured: true, repos: [
        { fullName: 'o/app', name: 'app', defaultBranch: 'main', pushedAt: '2026-12-10T10:00:00Z', ci: { state: 'failing', name: 'CI', url: 'https://github.com/o/app/actions/runs/1' }, pulls: [{ number: 9, title: 'Add thing', url: 'https://github.com/o/app/pull/9', updatedAt: '2026-12-09T00:00:00Z', author: 'me' }, { number: 10, draft: true, title: 'wip' }] },
        { fullName: 'o/old', name: 'old', pushedAt: '2026-01-01T00:00:00Z', ci: { state: 'passing' }, pulls: [] },
      ] } },
      system: { data: { disks: [{ label: 'Cache', percent: 91, free: 5e10, warn: true }] } },
      agents: { data: { agents: [{ name: 'Ollama', state: 'offline', summary: 'down' }] } },
      feed: { data: { sessions: [{ key: 's', agentName: 'Claude Code', project: 'app', lastActivity: '2026-12-10T06:00:00Z', aiSummary: 'Fixed login. Also tests.' }] } },
      backups: { data: {} },
    },
  };
  const calls = { list: () => ({ open: [{ agentName: 'Claude Code', project: 'app', reason: 'Asked you a question', text: 'Ship it?' }] }) };
  const docket = { list: () => [{ title: 'Write docs', status: 'doing' }, { title: 'a', status: 'todo' }, { title: 'b', status: 'todo' }] };
  const requested = [];
  const client = {
    async get(p) {
      requested.push(p);
      return { data: [
        { number: 8, title: 'Fix CI', html_url: 'https://github.com/o/app/pull/8', merged_at: '2026-12-10T02:00:00Z', user: { login: 'me' } },
        { number: 7, title: 'Old', merged_at: '2026-12-01T00:00:00Z' },
        { number: 6, title: 'Closed unmerged', merged_at: null },
      ] };
    },
  };
  return { now, scheduler, calls, docket, client, requested };
}

test('digest: merged, failing, waiting, agents, extra collector lines', async () => {
  const f = digestFixture();
  const d = await buildDigest({ ...f, feed: null });
  assert.deepEqual(f.requested, ['/repos/o/app/pulls?state=closed&sort=updated&direction=desc&per_page=30'], 'only repos pushed in the last day');
  assert.equal(d.date, '2026-12-10');
  const sec = Object.fromEntries(d.sections.map((s) => [s.id, s.items.map((i) => i.text)]));
  assert.deepEqual(sec.merged, ['app #8 Fix CI']);
  assert.deepEqual(sec.failing, ['app: CI failing on main', 'Cache disk at 91%', 'Ollama is offline', 'Backup of appdata overdue']);
  assert.deepEqual(sec.waiting, ['Claude Code · app: Asked you a question', 'PR app #9 Add thing', 'Doing: Write docs', '2 items to do on the Docket']);
  assert.deepEqual(sec.agents, ['Claude Code · app']);
  assert.equal(d.sections.find((s) => s.id === 'agents').items[0].sub, 'Fixed login.');
  assert.deepEqual(sec.health, ['Backup ok']);
  assert.equal(d.headline, '1 merged · 4 failing · 2 waiting on you');
  assert.match(pushText(d), /^1 merged · 4 failing · 2 waiting on you\n✗ app: CI failing on main/);
});

test('digest: runs once a day at the set time, pushes unless hours late', async () => {
  const f = digestFixture();
  const store = await tmpStore();
  const pushes = [];
  const notify = async (type, p) => { pushes.push({ type, ...p }); return { sent: 1 }; };
  let t = Date.parse('2026-12-10T12:59:00Z'); // 07:59 New York
  const notifier = { settings: defaultSettings() };
  const dg = createDigest({ store, scheduler: f.scheduler, calls: f.calls, docket: f.docket, notifier, notify, config: {}, log: {}, now: () => t });
  assert.equal(await dg.maybeRun(t), null);
  t = Date.parse('2026-12-10T13:00:00Z');
  const d = await dg.maybeRun(t);
  assert.ok(d);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].type, 'digest');
  assert.equal(pushes[0].url, '/#digest');
  assert.equal(pushes[0].bypassQuiet, true);
  t += 60_000;
  assert.equal(await dg.maybeRun(t), null, 'once a day');
  // Next day, server was down until the afternoon: build, no push.
  t = Date.parse('2026-12-11T19:00:00Z');
  assert.ok(await dg.maybeRun(t));
  assert.equal(pushes.length, 1);
  assert.equal((await dg.list()).items.length, 2);
  notifier.settings.digest.enabled = false;
  t = Date.parse('2026-12-12T13:00:00Z');
  assert.equal(await dg.maybeRun(t), null);
});

test('a live bridge call fires onNew right away', async () => {
  const { createCalls } = await import('../server/calls/index.mjs');
  const calls = createCalls({ store: await tmpStore() });
  const seen = [];
  calls.onNew((c) => seen.push(c));
  await calls.register({ hook_event_name: 'Stop', session_id: 's1', cwd: '/x/app', last_assistant_message: 'Should I open the PR?' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].project, 'app');
  assert.equal(seen[0].live, true);
});

test('notifier: muted repos and answer buttons on live calls', async () => {
  const store = await tmpStore();
  const dev = fakeDevice();
  const fetchImpl = fakeFetch(() => 201);
  const n = createNotifier({ store, fetchImpl, log: {} });
  await n.ready;
  await n.subscribe({ subscription: dev.sub, label: 'phone' });

  const s = await n.updateSettings({ muted: ['C:\\Code\\Racky', 'Spacegoose02/racky', 'my-game.git', 42] });
  assert.deepEqual(s.muted, ['racky', 'my-game'], 'stored as repo keys, deduped, junk dropped');
  assert.equal((await n.notify('ci-failing', { title: 'x', key: 'r1', repo: 'Racky' })).reason, 'muted');
  assert.equal((await n.notify('ci-failing', { title: 'x', key: 'r2', repo: 'other' })).sent, 1);
  assert.equal((await n.notify('ci-failing', { title: 'x', key: 'r3' })).sent, 1, 'alerts with no repo are never muted');
  assert.equal((await n.view('')).log.find((l) => l.status === 'muted')?.type, 'ci-failing');

  await n.notify('needs-you', { title: 'Waiting', key: 'c1', call: 'call-1', actions: [{ action: 'opt:allow', title: 'Allow' }, { action: 'opt:deny', title: 'Deny' }, { action: 'x', title: 'Third' }] });
  const msg = JSON.parse(decrypt(fetchImpl.calls.at(-1).body, dev.ua, dev.auth));
  assert.equal(msg.call, 'call-1');
  assert.deepEqual(msg.actions.map((a) => a.action), ['opt:allow', 'opt:deny']);

  const opts = [{ key: 'allow', label: 'Allow' }, { key: 'deny', label: 'Deny' }];
  assert.deepEqual(callActions({ id: 'a', live: true, options: opts }).actions.map((a) => a.action), ['opt:allow', 'opt:deny']);
  assert.deepEqual(callActions({ id: 'a', live: false, options: opts }), {}, 'triage calls need the app');
  assert.deepEqual(callActions({ id: 'a', live: true, options: [...opts, { key: 'c', label: 'C' }] }), {}, 'three choices need the app');
});

test('watch: a red repo that re-runs and fails again alerts once', async () => {
  const sent = [];
  const notify = async (type) => { sent.push(type); };
  notify.clear = async () => {};
  const w = createWatch({ store: await tmpStore(), scheduler: { state: {}, collectors: new Map() }, notify });
  for (const state of ['passing', 'running', 'failing', 'running', 'failing', 'passing', 'failing']) {
    await w.onUpdate('github', { data: { configured: true, repos: [{ fullName: 'o/a', name: 'a', ci: { state, url: String(Math.random()) } }] } });
  }
  assert.deepEqual(sent, ['ci-failing', 'ci-failing']);
});

test('Always allow stays off the notification buttons', () => {
  const opts = [{ key: 'allow', label: 'Allow' }, { key: 'deny', label: 'Deny' }, { key: 'always', label: 'Always', always: true }];
  assert.deepEqual(callActions({ id: 'c', live: true, options: opts }).actions.map((a) => a.title), ['Allow', 'Deny']);
});
