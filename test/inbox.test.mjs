import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInbox, stalledTasks } from '../server/inbox/index.mjs';
import { createHandoffs, dayOf } from '../server/handoffs/index.mjs';
import { buildWatchers } from '../server/watchers/index.mjs';
import { createLayout } from '../server/lib/layout.mjs';
import { createCalls } from '../server/calls/index.mjs';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/lib/auth.mjs';
import { Store } from '../server/lib/store.mjs';

const HOOK = fileURLToPath(new URL('../bridge/ops-hook.mjs', import.meta.url));
const tmpStore = async () => {
  const s = new Store(await fs.mkdtemp(path.join(os.tmpdir(), 'ops-inbox-')));
  await s.init();
  return s;
};
const AGENTS = [{ id: 'claude', name: 'Claude Code' }, { id: 'antigravity', name: 'Antigravity' }];

test('inbox: add, claim by agent and project, close on next turn end', async () => {
  const done = [];
  const inbox = createInbox({ store: await tmpStore(), onDone: (t) => done.push(t) });
  await assert.rejects(inbox.add({ agent: 'nope', text: 'x' }, { agents: AGENTS }), /unknown agent/);
  await assert.rejects(inbox.add({ agent: 'claude', text: '  ' }, { agents: AGENTS }), /write the task/);
  const a = await inbox.add({ agent: 'claude', text: 'Fix the login bug\nDetails here', project: 'web' }, { agents: AGENTS });
  const b = await inbox.add({ agent: 'claude', text: 'Bump deps' }, { agents: AGENTS });
  await inbox.add({ agent: 'antigravity', text: 'Draw icons' }, { agents: AGENTS });
  assert.equal(a.title, 'Fix the login bug');
  assert.equal(a.agentName, 'Claude Code');
  assert.deepEqual(inbox.summary().byAgent.claude.pending, 2);

  // A session in another project skips the project-scoped task.
  const r1 = await inbox.claim({ agent: 'claude', sessionId: 's1', cwd: '/home/me/api' });
  assert.equal(r1.task.id, b.id);
  // A session in "web" gets the web task.
  const r2 = await inbox.claim({ agent: 'claude', sessionId: 's2', cwd: '/home/me/Web' });
  assert.equal(r2.task.id, a.id);
  assert.equal((await inbox.claim({ agent: 'claude', sessionId: 's3', cwd: '/x' })).task, null);
  assert.equal(inbox.summary().owed, 2);

  // s1 ends its next turn: its final message is the result.
  const r3 = await inbox.claim({ agent: 'claude', sessionId: 's1', cwd: '/home/me/api', lastMessage: 'Bumped 4 deps, tests pass. token ghp_abcdefghijklmnopqrstuvwxyz0123456789' });
  assert.equal(r3.closed, 1);
  const closed = inbox.list({ status: 'done' })[0];
  assert.equal(closed.id, b.id);
  assert.match(closed.result, /Bumped 4 deps/);
  assert.doesNotMatch(closed.result, /ghp_abcdefghijklmnop/, 'secrets are redacted');
  assert.equal(done.length, 1);

  // Console actions.
  const ag = inbox.list({ agent: 'antigravity' })[0];
  await assert.rejects(inbox.update(ag.id, { action: 'bogus' }), /bad action/);
  assert.equal((await inbox.update(ag.id, { action: 'sent' })).status, 'delivered');
  assert.equal((await inbox.update(ag.id, { action: 'done', result: 'Icons in /art' })).status, 'done');
  assert.equal(done.length, 2);
  assert.equal((await inbox.update(ag.id, { action: 'requeue' })).status, 'queued');
  assert.equal(inbox.list({ agent: 'antigravity' })[0].result, undefined);
  const rep = await inbox.report(a.id, { status: 'done', result: 'Fixed' });
  assert.equal(rep.closedBy, 'agent');
  await assert.rejects(inbox.report(a.id, {}), /already done/);
  await inbox.remove(a.id);
  await assert.rejects(inbox.remove(a.id), /no such task/);
});

test('handoffs: one entry per session per day, model beats heuristic, review and search', async () => {
  let now = Date.parse('2026-12-09T15:00:00Z');
  const h = createHandoffs({ store: await tmpStore(), timezone: () => 'America/Chicago', now: () => now });
  const session = (over = {}) => ({
    key: 'claude-abc', agentId: 'claude', agentName: 'Claude Code', project: 'web', branch: 'main', status: 'idle',
    lastActivity: '2026-12-09T14:00:00Z',
    sessionSummary: { source: 'heuristic', headline: 'Fixed login', done: ['Patched auth'], changed: ['auth.js'], needsYou: [] },
    ...over,
  });
  assert.equal((await h.ingest({ sessions: [session(), session({ key: 'w', status: 'working' })] })).count, 1);
  assert.equal((await h.ingest({ sessions: [session()] })).count, 0, 'unchanged');
  await h.ingest({ sessions: [session({ sessionSummary: { source: 'model', headline: 'Login fixed and deployed', done: [], changed: [], needsYou: ['Approve deploy'] } })] });
  await h.ingest({ sessions: [session()] }); // a late heuristic doesn't replace the model one
  let q = h.query();
  assert.equal(q.count, 1);
  assert.equal(q.items[0].headline, 'Login fixed and deployed');
  assert.equal(q.items[0].day, '2026-12-09');
  assert.equal(q.unreviewed, 1);

  // Same session working again the next day is a new entry.
  await h.ingest({ sessions: [session({ lastActivity: '2026-12-10T16:00:00Z' })] });
  await h.recordTask({ id: 't_1', agent: 'antigravity', agentName: 'Antigravity', title: 'Draw icons', result: 'Done, in /art', doneAt: '2026-12-10T17:00:00Z', closedBy: 'agent' });
  now = Date.parse('2026-12-10T18:00:00Z');
  q = h.query();
  assert.equal(q.count, 3);
  assert.equal(q.today, 2);
  assert.deepEqual(q.days.map((d) => d.day), ['2026-12-10', '2026-12-09']);
  assert.deepEqual(q.agents.map((a) => [a.id, a.count]), [['claude', 2], ['antigravity', 1]]);
  assert.equal(h.query({ agent: 'antigravity' }).items[0].headline, 'Task: Draw icons');
  assert.equal(h.query({ q: 'approve DEPLOY' }).total, 1);
  assert.equal(h.query({ day: '2026-12-09' }).total, 1);

  await h.review([q.items[0].id, q.items[1].id]);
  assert.equal(h.summary().unreviewed, 1);
  assert.equal(h.query({ unreviewed: true }).total, 1);
  await h.review([q.items[0].id], false);
  assert.equal(h.summary().unreviewed, 2);
  assert.equal(dayOf(Date.parse('2026-12-10T03:00:00Z'), 'America/Chicago'), '2026-12-09');
});

test('watchers: alive/down, counts, overdue, services', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const minsAgo = (m) => new Date(now - m * 60_000).toISOString();
  const w = buildWatchers({
    now,
    agentsState: {
      updatedAt: minsAgo(1),
      data: { agents: [
        { id: 'claude', name: 'Claude Code', kind: 'claude-code', state: 'active', lastActivity: minsAgo(2) },
        { id: 'antigravity', name: 'Antigravity', kind: 'antigravity', state: 'offline', summary: 'Folder not found' },
        { id: 'ollama', name: 'Ollama', kind: 'ollama', state: 'unconfigured' },
      ] },
    },
    inbox: { byAgent: { claude: { pending: 1, owed: 2, oldestPendingAt: minsAgo(5), oldestOwedAt: minsAgo(200) } } },
    openCalls: [
      { agentName: 'Claude Code', source: 'bridge', createdAt: minsAgo(45), live: true },
      { agentName: 'Mine', source: 'bridge', createdAt: minsAgo(1) }, // custom OPS_AGENT_NAME
      { agentName: 'Antigravity', source: 'feed', createdAt: minsAgo(3) },
    ],
    collectors: { github: { error: null }, system: { error: 'boom' } },
    health: { backups: [{ label: 'Appdata', state: 'ok', ageHours: 5 }, { label: 'Flash', state: 'stale', problem: '9 days old' }] },
    alerts: { devices: 1, held: 0, lastTickAt: minsAgo(1) },
    bridge: { enabled: true, lastSeenAt: minsAgo(3) },
    consoleInfo: { port: 4173, version: '1.0.0', uptimeSeconds: 7200 },
  });
  const [claude, ag, ol] = w.agents;
  assert.equal(claude.watcher, 'alive');
  assert.deepEqual([claude.counts.pending, claude.counts.owed, claude.counts.held, claude.counts.live], [1, 2, 2, 1]);
  assert.deepEqual(claude.overdue, { pending: false, owed: true, held: true });
  assert.ok(claude.attention);
  assert.equal(ag.watcher, 'down');
  assert.equal(ag.problem, 'Folder not found');
  assert.equal(ag.counts.held, 1);
  assert.equal(ol.watcher, 'off');
  assert.equal(w.alive, 1);
  assert.equal(w.total, 2);
  const svc = Object.fromEntries(w.services.map((s) => [s.id, s.level]));
  assert.deepEqual(svc, { console: 'ok', checks: 'bad', alerts: 'ok', 'backup:Appdata': 'ok', 'backup:Flash': 'bad', bridge: 'ok' });
  assert.equal(w.attention, 4); // claude, antigravity, failing check, Flash backup

  const stale = buildWatchers({ now, agentsState: { updatedAt: minsAgo(30), data: { agents: [{ id: 'c', name: 'C', state: 'active' }] } } });
  assert.equal(stale.agents[0].watcher, 'down');
});

test('layout: save, validate, reset', async () => {
  const store = await tmpStore();
  const l = createLayout(store);
  await l.set('working', ['inbox', 'calls', 'inbox']);
  assert.deepEqual((await l.get()).sections.working, ['inbox', 'calls']);
  await assert.rejects(l.set('working', ['bad id!']), /tile ids/);
  await assert.rejects(l.set('../x', []), /bad section/);
  assert.deepEqual((await createLayout(store).get()).sections.working, ['inbox', 'calls'], 'persisted');
  await l.reset();
  assert.deepEqual((await l.get()).sections, {});
});

// ---- HTTP + the bridge hook -------------------------------------------------
let server;
let base;
let inbox;
before(async () => {
  const store = await tmpStore();
  inbox = createInbox({ store });
  const handoffs = createHandoffs({ store });
  const calls = createCalls({ store });
  const scheduler = {
    collectors: new Map([['agents', { intervalSeconds: 60 }]]),
    state: { agents: { updatedAt: new Date().toISOString(), data: { agents: [{ id: 'claude', name: 'Claude Code', kind: 'claude-code', state: 'idle' }, { id: 'antigravity', name: 'Antigravity', kind: 'antigravity', state: 'idle' }] } } },
    snapshot: () => ({}),
  };
  const auth = createAuth({ password: '', secret: 's', sessionDays: 1 });
  server = createApp({ config: { title: 'T', port: 4173, bridge: { token: 'tok' }, watchers: {} }, scheduler, auth, calls, inbox, handoffs, layout: createLayout(store) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function runHook(input, env = {}) {
  const child = spawn(process.execPath, [HOOK], { env: { ...process.env, OPS_URL: base, OPS_BRIDGE_TOKEN: 'tok', ...env } });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stdin.end(JSON.stringify(input));
  return new Promise((resolve) => child.on('exit', (code) => resolve({ code, stdout })));
}

test('HTTP: inbox, handoffs, layout and watchers in state', async () => {
  const bad = await fetch(`${base}/api/inbox`, json('POST', { agent: 'ghost', text: 'hi' }));
  assert.equal(bad.status, 400);
  const form = await fetch(`${base}/api/inbox`, { method: 'POST', body: 'agent=claude&text=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.status, 415);
  const t = await (await fetch(`${base}/api/inbox`, json('POST', { agent: 'antigravity', text: 'Sketch the logo' }))).json();
  const list = await (await fetch(`${base}/api/inbox`)).json();
  assert.deepEqual(list.agents.map((a) => [a.id, a.delivery]), [['claude', 'bridge'], ['antigravity', 'queue']]);
  assert.equal(list.tasks.length, 1);
  assert.equal((await (await fetch(`${base}/api/inbox/${t.id}`, json('POST', { action: 'sent' }))).json()).status, 'delivered');

  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.inbox.owed, 1);
  assert.equal(state.watchers.agents.find((a) => a.id === 'antigravity').counts.owed, 1);
  assert.equal(state.watchers.alive, 2);
  assert.ok(state.watchers.services.some((s) => s.id === 'console'));

  assert.equal((await fetch(`${base}/api/layout`, json('PUT', { section: 'working', order: ['inbox', 'calls'] }))).status, 200);
  assert.deepEqual((await (await fetch(`${base}/api/layout`)).json()).sections.working, ['inbox', 'calls']);
  assert.equal((await fetch(`${base}/api/layout`, json('DELETE', {}))).status, 200);
  assert.deepEqual((await (await fetch(`${base}/api/layout`)).json()).sections, {});

  assert.equal((await (await fetch(`${base}/api/handoffs`)).json()).count, 0);
  assert.equal((await fetch(`${base}/api/handoffs/review`, json('POST', { ids: [] }))).status, 400);

  // Other agents can pull and report through the bridge.
  assert.equal((await fetch(`${base}/api/bridge/inbox?agent=antigravity`)).status, 401);
  const auth = { Authorization: 'Bearer tok' };
  const pulled = await (await fetch(`${base}/api/bridge/inbox?agent=antigravity&status=delivered`, { headers: auth })).json();
  assert.equal(pulled.tasks[0].id, t.id);
  const rep = await fetch(`${base}/api/bridge/inbox/${t.id}/report`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ result: 'Logo in /art' }) });
  assert.equal((await rep.json()).status, 'done');
});

test('hook: a turn end with no question picks up the next Claude task, the next one reports back', async () => {
  const t = await (await fetch(`${base}/api/inbox`, json('POST', { agent: 'claude', text: 'Run the migrations', project: 'api' }))).json();
  // Wrong project: nothing to do, the hook exits quietly.
  const none = await runHook({ hook_event_name: 'Stop', session_id: 'sX', cwd: '/w/web', last_assistant_message: 'All set.' });
  assert.equal(none.stdout, '');
  const got = await runHook({ hook_event_name: 'Stop', session_id: 's9', cwd: '/w/api', last_assistant_message: 'Finished the refactor.' });
  const out = JSON.parse(got.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /Run the migrations/);
  assert.equal(inbox.list().find((x) => x.id === t.id).status, 'delivered');
  // OPS_INBOX=0 opts out.
  await fetch(`${base}/api/inbox`, json('POST', { agent: 'claude', text: 'Another' }));
  assert.equal((await runHook({ hook_event_name: 'Stop', session_id: 'sY', cwd: '/w/api', last_assistant_message: 'ok' }, { OPS_INBOX: '0' })).stdout, '');
  // The next turn end of s9 closes the task with its summary (and picks up the next one).
  const next = await runHook({ hook_event_name: 'Stop', session_id: 's9', cwd: '/w/api', last_assistant_message: 'Migrations applied: 3 tables.' });
  const done = inbox.list().find((x) => x.id === t.id);
  assert.equal(done.status, 'done');
  assert.equal(done.result, 'Migrations applied: 3 tables.');
  assert.match(JSON.parse(next.stdout).reason, /Another/);
});

test('a task whose session went silent is flagged as stuck', () => {
  const now = Date.now();
  const ago = (m) => new Date(now - m * 60_000).toISOString();
  const t = (id, sessionId, m) => ({ id, agent: 'claude', status: 'delivered', delivery: 'bridge', deliveredAt: ago(m), deliveredTo: { sessionId } });
  const s = (sessionId, status, m) => ({ sessionId, agentId: 'claude', status, lastActivity: ago(m) });
  const tasks = [t('dead', 'a', 60), t('busy', 'b', 60), t('asks', 'c', 60), t('gone', 'z', 90), t('new', 'y', 5)];
  const out = stalledTasks(tasks, [s('a', 'idle', 40), s('b', 'working', 40), s('c', 'needs-you', 40)], { now });
  assert.deepEqual(Object.keys(out).sort(), ['dead', 'gone']);
  assert.deepEqual(stalledTasks(tasks, [], { now }), {});
});
