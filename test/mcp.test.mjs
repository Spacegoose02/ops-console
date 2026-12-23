import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/lib/auth.mjs';
import { createCalls } from '../server/calls/index.mjs';
import { createDocket } from '../server/docket/index.mjs';
import { createInbox } from '../server/inbox/index.mjs';
import { createDecisions } from '../server/knowledge/decisions.mjs';
import { createBackups, restoreBackup } from '../server/backup/index.mjs';
import { Store } from '../server/lib/store.mjs';

let server;
let base;
let calls;
let docket;
let store;
const newStore = async () => {
  const s = new Store(await fs.mkdtemp(path.join(os.tmpdir(), 'ops-mcp-')));
  await s.init();
  return s;
};
before(async () => {
  store = await newStore();
  docket = createDocket(store);
  calls = createCalls({ store, docket });
  const decisions = createDecisions(store);
  const knowledge = {
    decisions,
    docs: { overview: () => ({ repos: [] }), markdown: async () => null },
    search: (q) => ({ decisions: decisions.search(q).map((r) => r.item), docs: [], wiki: [] }),
  };
  const scheduler = { collectors: new Map(), state: { github: { data: { repos: [{ name: 'app', fullName: 'me/app', ci: { state: 'failing' }, pulls: [] }] } } }, snapshot: () => ({}) };
  server = createApp({
    config: { title: 'T', bridge: { token: 'tok' } }, scheduler, auth: createAuth({ password: 'pw', secret: 's', sessionDays: 1 }),
    calls, docket, inbox: createInbox({ store }), knowledge, backups: createBackups(store, { version: 'x' }),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const headers = { 'content-type': 'application/json', authorization: 'Bearer tok' };
const post = (body, h = headers, signal) => fetch(`${base}/mcp`, { method: 'POST', headers: h, body: JSON.stringify(body), signal });
const rpc = async (method, params) => (await post({ jsonrpc: '2.0', id: 1, method, params })).json();
const tool = async (name, args = {}) => {
  const { result } = await rpc('tools/call', { name, arguments: args });
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
};
const openCall = async () => {
  for (let i = 0; i < 100; i += 1) {
    const c = calls.list().open[0];
    if (c) return c;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('no call');
};

test('mcp: needs the token, does the handshake, lists tools', async () => {
  assert.equal((await post({}, { 'content-type': 'application/json' })).status, 401);
  assert.equal((await fetch(`${base}/mcp`, { headers })).status, 405);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.equal((await rpc('server/discover')).error.code, -32601);
  const { result } = await rpc('tools/list');
  assert.ok(result.tools.every((t) => t.description && t.inputSchema.type === 'object'));
  assert.ok(result.tools.some((t) => t.name === 'ask_user'));
});

test('mcp: decisions, repo status and the docket', async () => {
  await tool('log_decision', { question: 'Which database?', answer: 'SQLite', project: 'app' });
  assert.equal((await tool('list_decisions', { project: 'me/app' })).decisions[0].answer, 'SQLite');
  assert.equal((await tool('search_knowledge', { query: 'database' })).decisions[0].answer, 'SQLite');
  assert.equal((await tool('get_repo_status')).repos[0].ci, 'failing');
  assert.equal((await tool('get_repo_status', { repo: 'app' })).github.fullName, 'me/app');
  const item = await tool('add_docket_item', { title: 'Fix CI', project: 'app' });
  assert.equal((await tool('update_docket_item', { id: item.id, status: 'done' })).status, 'done');
  assert.deepEqual((await tool('list_docket')).items, []);
  assert.match((await tool('update_docket_item', { id: item.id, status: 'nope' })).error, /one of/);
  assert.match((await tool('add_docket_item', {})).error, /title is required/);
  assert.match((await tool('read_doc', { repo: 'x', path: 'y' })).error, /no such document/);
});

test('mcp: ask_user streams until you tap, and a dropped client keeps the answer for later', async () => {
  const ask = (args, signal) => post({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'ask_user', arguments: args, _meta: { progressToken: 'p' } } }, headers, signal);
  const pending = ask({ question: 'Ship it?', options: ['Ship', 'Wait'], project: 'app' });
  const c = await openCall();
  assert.equal(c.live, true);
  assert.deepEqual(c.options.map((o) => o.label), ['Ship', 'Wait']);
  await calls.resolve(c.id, { option: 'A' });
  const body = await (await pending).text();
  assert.match(body, /notifications\/progress/);
  const last = JSON.parse(body.trim().split('\n').at(-1).slice(6));
  assert.equal(JSON.parse(last.result.content[0].text).answer, 'Ship');

  const gone = new AbortController();
  const res = await ask({ question: 'Still there?' }, gone.signal);
  const c2 = await openCall();
  gone.abort();
  await res.text().catch(() => {});
  await new Promise((r) => setTimeout(r, 50));
  await calls.resolve(c2.id, { text: 'yes' });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!calls.list().recent.find((x) => x.id === c2.id).delivered);
  const again = await (await post({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'wait_for_answer', arguments: { question_id: c2.id } } })).text();
  assert.match(again, /yes/);

  const none = await (await ask({ question: 'Anyone?', wait_seconds: 0 })).text();
  assert.match(none, /waiting/);
});

test('backup: needs a login, leaves out secrets, restores', async () => {
  assert.equal((await fetch(`${base}/api/backup`)).status, 401);
  await store.write('vapid', { privateKey: 'k' });
  const b = createBackups(store, { version: 'x' });
  assert.equal((await b.collector.run()).count, 1);
  assert.equal((await b.collector.run()).count, 1, 'one a day');
  const backup = JSON.parse(await fs.readFile(path.join(store.dir, 'backups', (await b.list())[0]), 'utf8'));
  assert.ok(backup.files.docket && !backup.files.vapid);
  const other = await newStore();
  await restoreBackup(other, { ...backup, files: { ...backup.files, vapid: { privateKey: 'evil' } } });
  assert.deepEqual(await other.read('docket'), backup.files.docket);
  assert.equal(await other.read('vapid'), null);
  await assert.rejects(restoreBackup(other, { files: {} }), /not an ops-console backup/);
});
