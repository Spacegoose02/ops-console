import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/lib/auth.mjs';

let server;
let base;
const scheduler = {
  collectors: new Map([['system', {}]]),
  ran: 0,
  snapshot: () => ({ system: { data: { ok: 1 } } }),
  async run() { this.ran += 1; },
};

before(async () => {
  const auth = createAuth({ password: 'pw', secret: 's', sessionDays: 1 });
  server = createApp({ config: { title: 'T', trustProxy: true }, scheduler, auth });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('health is public, state needs login', async () => {
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  assert.equal((await fetch(`${base}/api/state`)).status, 401);
  const page = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/login');
  assert.equal((await fetch(`${base}/login`)).status, 200);
  assert.equal((await fetch(`${base}/styles.css`)).status, 200);
});

test('login flow sets a cookie that unlocks the API', async () => {
  const bad = await fetch(`${base}/login`, { method: 'POST', body: 'password=wrong', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(bad.headers.get('location'), '/login?e=bad');
  const ok = await fetch(`${base}/login`, {
    method: 'POST', body: 'password=pw', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-proto': 'https' },
  });
  const cookie = ok.headers.get('set-cookie');
  assert.match(cookie, /ops_session=.+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/);
  const headers = { cookie: cookie.split(';')[0] };
  const state = await (await fetch(`${base}/api/state`, { headers })).json();
  assert.equal(state.title, 'T');
  assert.deepEqual(state.collectors.system.data, { ok: 1 });
  assert.equal((await fetch(`${base}/`, { headers })).status, 200);

  assert.equal((await fetch(`${base}/api/refresh`, { method: 'POST', headers })).status, 200);
  assert.equal((await fetch(`${base}/api/refresh`, { method: 'POST', headers })).status, 429, 'cooldown');
  assert.equal(scheduler.ran, 1);
});

test('static serving blocks path traversal', async () => {
  const auth = createAuth({ password: '', secret: 's', sessionDays: 1 });
  const s = createApp({ config: { title: 'T' }, scheduler, auth });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const res = await fetch(`http://127.0.0.1:${s.address().port}/..%2fpackage.json`);
  assert.ok([403, 404].includes(res.status));
  s.close();
});

test('feed endpoints: list hides routine, session detail, ack needs JSON', async () => {
  const acked = [];
  const data = { sessions: [{ key: 'k1', entries: [{ category: 'key' }, { category: 'routine' }] }], needsYou: [], totals: {} };
  const feed = { view: (d) => d, async ack(ids, done) { acked.push([ids, done]); } };
  const sched = { ...scheduler, state: { feed: { data, updatedAt: 'now' } } };
  const auth = createAuth({ password: '', secret: 's', sessionDays: 1 });
  const s = createApp({ config: { title: 'T' }, scheduler: sched, auth, feed });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${s.address().port}`;
  const list = await (await fetch(`${b}/api/feed`)).json();
  assert.equal(list.sessions[0].entries.length, 1);
  const one = await (await fetch(`${b}/api/feed?session=k1`)).json();
  assert.equal(one.entries.length, 2);
  assert.equal((await fetch(`${b}/api/feed?session=nope`)).status, 404);
  assert.equal((await fetch(`${b}/api/feed/ack`, { method: 'POST', body: 'ids=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
  const ok = await fetch(`${b}/api/feed/ack`, { method: 'POST', body: JSON.stringify({ ids: ['a'] }), headers: { 'content-type': 'application/json' } });
  assert.equal(ok.status, 200);
  assert.deepEqual(acked, [[['a'], true]]);
  s.close();
});

test('alert and digest endpoints', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Store } = await import('../server/lib/store.mjs');
  const { createNotifier } = await import('../server/notify/index.mjs');
  const store = new Store(await fs.mkdtemp(path.join(os.tmpdir(), 'ops-http-')));
  await store.init();
  const notifier = createNotifier({ store, log: {} });
  let runs = 0;
  const digest = { list: async () => ({ items: [{ headline: '1 merged' }] }), run: async ({ push }) => { runs += 1; return { headline: 'x', push }; } };
  const auth = createAuth({ password: '', secret: 's', sessionDays: 1 });
  const s = createApp({ config: { title: 'T' }, scheduler, auth, notifier, digest });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${s.address().port}`;
  const json = { 'content-type': 'application/json' };

  const info = await (await fetch(`${b}/api/notify`)).json();
  assert.match(info.publicKey, /^[A-Za-z0-9_-]{87}$/);
  assert.equal(info.settings.digest.time, '08:00');
  const bad = await fetch(`${b}/api/notify/settings`, { method: 'POST', headers: json, body: JSON.stringify({ quiet: { start: 'late' } }) });
  assert.equal(bad.status, 400);
  const ok = await (await fetch(`${b}/api/notify/settings`, { method: 'POST', headers: json, body: JSON.stringify({ quiet: { enabled: true } }) })).json();
  assert.equal(ok.settings.quiet.enabled, true);
  assert.equal((await fetch(`${b}/api/notify/subscribe`, { method: 'POST', headers: json, body: JSON.stringify({ endpoint: 'nope' }) })).status, 400);
  assert.equal((await fetch(`${b}/api/notify/settings`, { method: 'POST', body: 'x=1' })).status, 415);
  assert.equal((await (await fetch(`${b}/api/notify/test`, { method: 'POST', headers: json, body: '{}' })).json()).reason, 'no devices');

  assert.equal((await (await fetch(`${b}/api/digest`)).json()).items[0].headline, '1 merged');
  const run = await (await fetch(`${b}/api/digest/run`, { method: 'POST', headers: json, body: JSON.stringify({}) })).json();
  assert.equal(run.push, false);
  assert.equal(runs, 1);
  assert.equal((await (await fetch(`${b}/api/state`)).json()).digest, '1 merged');
  s.close();
});
