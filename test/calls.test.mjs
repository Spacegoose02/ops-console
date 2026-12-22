import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseOptions, askUserQuestionOptions } from '../server/calls/options.mjs';
import { createCalls } from '../server/calls/index.mjs';
import { createDocket } from '../server/docket/index.mjs';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/lib/auth.mjs';
import { Store } from '../server/lib/store.mjs';

const HOOK = fileURLToPath(new URL('../bridge/ops-hook.mjs', import.meta.url));
const tmpStore = async () => {
  const s = new Store(await fs.mkdtemp(path.join(os.tmpdir(), 'ops-calls-')));
  await s.init();
  return s;
};

test('parses lettered options, Option N, and yes/no questions', () => {
  const abc = parseOptions('Two ways to go:\n\nA) Keep JSON files\nB) **Move to SQLite**\nC. Do nothing\n\nWhich do you prefer?');
  assert.deepEqual(abc.map((o) => o.key), ['A', 'B', 'C']);
  assert.equal(abc[1].label, 'Move to SQLite');
  assert.equal(abc[1].answer, 'B) Move to SQLite');
  assert.deepEqual(parseOptions('**Option 1:** ship\n**Option 2:** wait').map((o) => o.label), ['ship', 'wait']);
  assert.deepEqual(parseOptions('Tests pass. Should I open the PR now?').map((o) => o.label), ['Yes', 'No']);
  assert.deepEqual(parseOptions('A. Smith wrote this. Done.'), []);
  assert.deepEqual(askUserQuestionOptions({ questions: [{ question: 'DB?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] }).map((o) => o.answer), ['A) Postgres', 'B) SQLite']);
});

test('docket: add, reorder, status, edit, delete, persisted', async () => {
  const store = await tmpStore();
  const d = createDocket(store);
  const a = await d.add({ title: 'Fix login', project: 'ops' });
  const b = await d.add({ title: 'Write docs' });
  await assert.rejects(d.add({ title: '  ' }), /title required/);
  await d.update(b.id, { move: 'up' });
  assert.deepEqual(d.list().map((i) => i.title), ['Write docs', 'Fix login']);
  await d.update(a.id, { status: 'doing', notes: 'see #12' });
  assert.equal(d.summary().next.title, 'Fix login');
  await d.update(a.id, { status: 'done' });
  assert.ok(d.list().find((i) => i.id === a.id).doneAt);
  await assert.rejects(d.update(a.id, { status: 'nope' }), /bad status/);
  await d.remove(b.id);
  const again = createDocket(store);
  await again.ready;
  assert.deepEqual(again.list().map((i) => [i.title, i.status, i.notes]), [['Fix login', 'done', 'see #12']]);
});

test('bridge call: register, long-poll, answer delivers, feed item cleared', async () => {
  const store = await tmpStore();
  const acked = [];
  const feedView = () => ({ needsYou: [{ id: 'k1:ask-1', sessionKey: 'k1', sessionId: 'S1', agentName: 'Claude Code', project: 'game', reason: 'Asked you a question', text: 'A) x\nB) y', ts: new Date().toISOString() }] });
  const calls = createCalls({ store, feedView, feedAck: async (ids) => acked.push(...ids), docket: createDocket(store) });

  assert.deepEqual(await calls.register({ hook_event_name: 'Stop', session_id: 'S1', last_assistant_message: 'All done, PR is open.' }), { wait: false });
  const { id, wait } = await calls.register({ hook_event_name: 'Stop', session_id: 'S1', cwd: '/home/me/game', last_assistant_message: 'Pick one:\nA) Redis\nB) In-memory\n\nWhich do you want?' });
  assert.ok(wait);
  // The live call hides the transcript copy of the same question.
  const open = calls.list().open;
  assert.equal(open.length, 1);
  assert.equal(open[0].live, true);
  assert.equal(open[0].project, 'game');

  const pending = calls.poll(id, 5000);
  setTimeout(() => calls.resolve(id, { option: 'B', text: 'keep it simple' }), 50);
  const r = await pending;
  assert.equal(r.status, 'answered');
  assert.equal(r.answer, 'B) In-memory\n\nkeep it simple');
  assert.deepEqual(acked, ['k1:ask-1']);
  assert.equal(calls.list().recent[0].delivery, 'live');
  await assert.rejects(calls.resolve(id, { option: 'A' }), /already answered/);
});

test('feed call: answer is saved for copy; permission prompts; defer goes to the docket', async () => {
  const store = await tmpStore();
  const docket = createDocket(store);
  const acked = [];
  const needs = [
    { id: 'k2:ask-9', sessionKey: 'k2', agentName: 'Gemini', project: 'site', reason: 'Asked you a question', text: 'Should I deploy now?', ts: new Date().toISOString() },
    { id: 'k3:ask-2', sessionKey: 'k3', agentName: 'Claude Code', project: 'api', reason: 'Possibly waiting on a permission prompt', text: 'rm -rf build', ts: new Date().toISOString() },
  ];
  const calls = createCalls({ store, docket, feedView: () => ({ needsYou: needs.filter((n) => !acked.includes(n.id)) }), feedAck: async (ids) => acked.push(...ids) });
  const list = calls.list().open;
  assert.deepEqual(list.find((c) => c.id === 'k2:ask-9').options.map((o) => o.label), ['Yes', 'No']);
  assert.deepEqual(list.find((c) => c.id === 'k3:ask-2').options, []);

  const out = await calls.resolve('k2:ask-9', { option: 'yes' });
  assert.equal(out.delivery, 'copy');
  assert.equal(out.answer, 'Yes, go ahead.');
  await calls.resolve('k3:ask-2', { action: 'defer', text: 'look tomorrow' });
  assert.equal(calls.list().open.length, 0);
  const item = docket.list()[0];
  assert.equal(item.project, 'api');
  assert.equal(item.source.type, 'call');
  assert.match(item.notes, /look tomorrow/);
  await assert.rejects(calls.resolve('nope', {}), /no such call/);
});

test('permission requests become Allow/Deny and a plan becomes Approve/Reject', async () => {
  const calls = createCalls({ store: await tmpStore() });
  const p = await calls.register({ hook_event_name: 'PermissionRequest', session_id: 'S', tool_name: 'Bash', tool_input: { command: 'npm publish' } });
  let c = calls.list().open.find((x) => x.id === p.id);
  assert.equal(c.kind, 'permission');
  assert.match(c.text, /npm publish/);
  await calls.resolve(p.id, { option: 'allow' });
  assert.equal((await calls.poll(p.id)).behavior, 'allow');

  const plan = await calls.register({ hook_event_name: 'PermissionRequest', session_id: 'S', tool_name: 'ExitPlanMode', tool_input: { plan: '1. do it' } });
  c = calls.list().open.find((x) => x.id === plan.id);
  assert.deepEqual(c.options.map((o) => o.label), ['Approve', 'Reject']);
  await calls.resolve(plan.id, { text: 'use a branch first' });
  const r = await calls.poll(plan.id);
  assert.equal(r.behavior, 'deny', 'a typed note without picking Approve is a refusal with a message');
});

// ---- HTTP + the real hook script ------------------------------------------
let server;
let base;
let calls;
let docket;
before(async () => {
  const store = await tmpStore();
  docket = createDocket(store);
  calls = createCalls({ store, docket });
  const auth = createAuth({ password: '', secret: 's', sessionDays: 1 });
  const scheduler = { collectors: new Map(), state: {}, snapshot: () => ({}) };
  server = createApp({ config: { title: 'T', bridge: { token: 'tok' } }, scheduler, auth, calls, docket });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const json = (method, body, headers = {}) => ({ method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('bridge needs the token; console APIs need JSON', async () => {
  assert.equal((await fetch(`${base}/api/bridge/ping`)).status, 401);
  assert.equal((await fetch(`${base}/api/bridge/ping`, { headers: { authorization: 'Bearer nope' } })).status, 401);
  assert.equal((await fetch(`${base}/api/bridge/ping`, { headers: { authorization: 'Bearer tok' } })).status, 200);
  assert.equal((await fetch(`${base}/api/docket`, { method: 'POST', body: 'title=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
  const item = await (await fetch(`${base}/api/docket`, json('POST', { title: 'From phone' }))).json();
  assert.equal((await fetch(`${base}/api/docket/${item.id}`, json('PATCH', { status: 'doing' }))).status, 200);
  const agentItem = await (await fetch(`${base}/api/bridge/docket`, json('POST', { title: 'Follow-up from agent', agent: 'Claude Code' }, { authorization: 'Bearer tok' }))).json();
  assert.equal(agentItem.source.type, 'agent');
  const q = await (await fetch(`${base}/api/bridge/docket?status=todo`, { headers: { authorization: 'Bearer tok' } })).json();
  assert.deepEqual(q.items.map((i) => i.title), ['Follow-up from agent']);
  assert.equal((await fetch(`${base}/api/docket/${item.id}`, { method: 'DELETE' })).status, 200);

  const auth = createAuth({ password: '', secret: 's', sessionDays: 1 });
  const off = createApp({ config: { title: 'T' }, scheduler: { snapshot: () => ({}) }, auth, calls, docket });
  await new Promise((r) => off.listen(0, '127.0.0.1', r));
  assert.equal((await fetch(`http://127.0.0.1:${off.address().port}/api/bridge/ping`, { headers: { authorization: 'Bearer tok' } })).status, 404);
  off.close();
});

function runHook(input, env = {}) {
  const child = spawn(process.execPath, [HOOK], { env: { ...process.env, OPS_URL: base, OPS_BRIDGE_TOKEN: 'tok', ...env } });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stdin.end(JSON.stringify(input));
  return new Promise((resolve) => child.on('exit', (code) => resolve({ code, stdout })));
}

async function waitForCall(pred) {
  for (let i = 0; i < 100; i += 1) {
    const r = await (await fetch(`${base}/api/calls`)).json();
    const c = r.open.find(pred);
    if (c) return c;
    await new Promise((ok) => setTimeout(ok, 50));
  }
  throw new Error('call never showed up');
}

test('hook: a question waits for a tap and comes back as a Stop block', async () => {
  const run = runHook({ hook_event_name: 'Stop', session_id: 'H1', cwd: '/x/game', last_assistant_message: 'A) left\nB) right\n\nWhich way?' });
  const c = await waitForCall((x) => x.sessionId === 'H1');
  assert.equal(c.live, true);
  const res = await fetch(`${base}/api/calls/${c.id}`, json('POST', { option: 'B' }));
  assert.equal(res.status, 200);
  const { code, stdout } = await run;
  assert.equal(code, 0);
  const out = JSON.parse(stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /B\) right/);
  assert.equal(calls.list().recent.find((x) => x.id === c.id).delivered, true);
});

test('hook: permission allow, non-questions pass through, dismiss and unreachable exit quietly', async () => {
  const run = runHook({ hook_event_name: 'PermissionRequest', session_id: 'H2', tool_name: 'Bash', tool_input: { command: 'git push' } });
  const c = await waitForCall((x) => x.sessionId === 'H2');
  await fetch(`${base}/api/calls/${c.id}`, json('POST', { option: 'allow' }));
  assert.deepEqual(JSON.parse((await run).stdout).hookSpecificOutput.decision, { behavior: 'allow' });

  assert.equal((await runHook({ hook_event_name: 'Stop', session_id: 'H3', last_assistant_message: 'Done. Pushed to main.' })).stdout, '');

  const run2 = runHook({ hook_event_name: 'Stop', session_id: 'H4', last_assistant_message: 'Should I delete the old branch?' });
  const c2 = await waitForCall((x) => x.sessionId === 'H4');
  await fetch(`${base}/api/calls/${c2.id}`, json('POST', { action: 'dismiss' }));
  assert.equal((await run2).stdout, '');

  const t0 = Date.now();
  const r = await runHook({ hook_event_name: 'Stop', last_assistant_message: 'Should I?' }, { OPS_URL: 'http://127.0.0.1:9' });
  assert.equal(r.stdout, '');
  assert.ok(Date.now() - t0 < 6000);
});

test('hook: gives up after OPS_WAIT_SECONDS and the call drops to triage', async () => {
  const r = await runHook({ hook_event_name: 'Stop', session_id: 'H5', last_assistant_message: 'Want me to merge it?' }, { OPS_WAIT_SECONDS: '1' });
  assert.equal(r.stdout, '');
  const c = (await (await fetch(`${base}/api/calls`)).json()).open.find((x) => x.sessionId === 'H5');
  assert.equal(c.live, false);
});

test('hook (Antigravity): reads the last agent message from the transcript', async () => {
  const { antigravityLastAgentText } = await import('../bridge/ops-hook.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-ag-'));
  const t = path.join(dir, 'transcript.jsonl');
  await fs.writeFile(
    t,
    [
      { type: 'USER_INPUT', userInput: { text: 'add a cat' } },
      { type: 'PLANNER_RESPONSE', plannerResponse: { response: 'Should the cat be orange or black?' } },
      { type: 'TOOL_RESULT', content: 'ok' },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n',
  );
  assert.equal(antigravityLastAgentText(t), 'Should the cat be orange or black?');
  await fs.appendFile(t, `${JSON.stringify({ role: 'user', content: 'orange' })}\n`);
  assert.equal(antigravityLastAgentText(t), '');
  assert.equal(antigravityLastAgentText(path.join(dir, 'missing.jsonl')), '');

  // The shape Antigravity 2.x actually writes.
  const real = path.join(dir, 'real.jsonl');
  await fs.writeFile(
    real,
    [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nAsk me a yes/no question\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini', content: 'Do you prefer coffee over tea?' },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n',
  );
  assert.equal(antigravityLastAgentText(real), 'Do you prefer coffee over tea?');
  await fs.appendFile(real, `${JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'answer: Yes' })}\n`);
  assert.equal(antigravityLastAgentText(real), 'Do you prefer coffee over tea?');
});

test('hook (Antigravity): Stop continues with your answer; ask_question gets it as the reason', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-ag-'));
  const t = path.join(dir, 'transcript.jsonl');
  await fs.writeFile(t, `${JSON.stringify({ role: 'model', content: 'A) tabs\nB) spaces\n\nWhich one?' })}\n`);
  const ag = { conversationId: 'AG1', cwd: '/w/site', workspacePaths: ['/w/site'], transcriptPath: t };
  const run = runHook({ ...ag, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  const c = await waitForCall((x) => x.sessionId === 'AG1');
  assert.equal(c.agentName, 'Antigravity');
  assert.equal(c.project, 'site');
  await fetch(`${base}/api/calls/${c.id}`, json('POST', { option: 'B' }));
  const out = JSON.parse((await run).stdout);
  assert.equal(out.decision, 'continue');
  assert.match(out.reason, /B\) spaces/);

  // Not a normal end of turn, or still busy: let it stop without asking.
  assert.equal(JSON.parse((await runHook({ ...ag, hookEventName: 'Stop', terminationReason: 'USER_CANCELED', fullyIdle: true })).stdout).decision, 'stop');
  assert.equal(JSON.parse((await runHook({ ...ag, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: false })).stdout).decision, 'stop');

  const ask = runHook({
    ...ag,
    conversationId: 'AG2',
    hookEventName: 'PreToolUse',
    toolCall: { id: 't1', name: 'ask_question', args: { questions: [{ question: 'Deploy?', options: ['Now', 'Later'], is_multi_select: false }] } },
  });
  const c2 = await waitForCall((x) => x.sessionId === 'AG2');
  assert.deepEqual(c2.options.map((o) => o.label), ['Now', 'Later']);
  await fetch(`${base}/api/calls/${c2.id}`, json('POST', { option: 'A' }));
  const out2 = JSON.parse((await ask).stdout);
  assert.equal(out2.decision, 'deny');
  assert.match(out2.reason, /A\) Now/);

  // Other tools pass straight through.
  assert.deepEqual(JSON.parse((await runHook({ ...ag, hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: {} } })).stdout), {});
});

test('options: paths and prose are not choices; numbered lists and either/or are', () => {
  assert.deepEqual(parseOptions('Paths:\nC:\\Code\\a\nD:\\Backup\\b\nShould I continue?').map((o) => o.label), ['Yes', 'No']);
  assert.deepEqual(parseOptions('C: 40 GB free\nD: 10 GB free'), []);
  assert.deepEqual(parseOptions('Which one?\n1. SQLite\n2. Postgres').map((o) => o.answer), ['1) SQLite', '2) Postgres']);
  assert.deepEqual(parseOptions('1. Fixed login\n2. Added tests\n\nShould I open the PR?').map((o) => o.label), ['Yes', 'No'], 'a report is not a menu');
  assert.deepEqual(parseOptions('Should I merge now or wait for review?').map((o) => o.label), ['Merge now', 'Wait for review']);
  assert.deepEqual(parseOptions('Should I merge it or not?').map((o) => o.label), ['Yes', 'No']);
});

test('one session can hold several permission prompts; a finished turn closes them', async () => {
  const c = createCalls({ store: await tmpStore() });
  const ask = (command) => c.register({ hook_event_name: 'PermissionRequest', session_id: 'S', tool_name: 'Bash', tool_input: { command } });
  const a = await ask('npm test');
  await ask('npm run lint');
  assert.equal(c.list().open.length, 2);
  await c.resolve(a.id, { option: 'allow' });
  assert.equal((await c.poll(a.id, 10)).behavior, 'allow');
  await c.register({ hook_event_name: 'Stop', session_id: 'S', last_assistant_message: 'All done.' });
  assert.equal(c.list().open.length, 0);
  assert.equal(c.list().recent[0].status, 'closed');
});

test('a call you answered at the terminal closes once the transcript moves on', async () => {
  const c = createCalls({ store: await tmpStore() });
  const { id } = await c.register({ hook_event_name: 'Stop', session_id: 'S', last_assistant_message: 'Should I merge?' });
  const later = new Date(Date.now() + 60_000).toISOString();
  const view = { sessions: [{ sessionId: 'S', entries: [{ category: 'prompt', ts: later }] }] };
  assert.equal(await c.reconcile(view), 0, 'still held by the hook');
  await c.release(id);
  assert.equal(await c.reconcile({ sessions: [{ sessionId: 'S', entries: [{ category: 'needs-you', ts: later }] }] }), 0);
  assert.equal(await c.reconcile(view), 1);
  assert.equal(c.list().open.length, 0);
});

test('docket: arrows step past items in other sections', async () => {
  const d = createDocket(await tmpStore());
  await d.add({ title: 'A' });
  const b = await d.add({ title: 'B' });
  const c = await d.add({ title: 'C' });
  await d.update(b.id, { status: 'done' });
  const todo = () => d.list().filter((i) => i.status === 'todo').map((i) => i.title);
  await d.update(c.id, { move: 'up' });
  assert.deepEqual(todo(), ['C', 'A']);
  await d.update(c.id, { move: 'up' });
  assert.deepEqual(todo(), ['C', 'A'], 'already first');
  await d.update(c.id, { move: 'down' });
  assert.deepEqual(todo(), ['A', 'C']);
});

test('hook: plan approval sends the plan back; Always allow saves only the suggested allow rules', async () => {
  const input = { plan: '1. do it', planFilePath: '/p.md' };
  const plan = runHook({ hook_event_name: 'PermissionRequest', session_id: 'P1', tool_name: 'ExitPlanMode', tool_input: input });
  const c = await waitForCall((x) => x.sessionId === 'P1');
  await fetch(`${base}/api/calls/${c.id}`, json('POST', { option: 'approve' }));
  assert.deepEqual(JSON.parse((await plan).stdout).hookSpecificOutput.decision, { behavior: 'allow', updatedInput: input });

  const rule = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'localSettings' };
  const run = runHook({ hook_event_name: 'PermissionRequest', session_id: 'P2', tool_name: 'Bash', tool_input: { command: 'npm test' }, permission_suggestions: [rule, { type: 'setMode', mode: 'bypassPermissions', destination: 'session' }] });
  const c2 = await waitForCall((x) => x.sessionId === 'P2');
  assert.deepEqual(c2.options.map((o) => o.label), ['Allow', 'Deny', 'Always allow Bash(npm test)']);
  await fetch(`${base}/api/calls/${c2.id}`, json('POST', { option: 'always' }));
  assert.deepEqual(JSON.parse((await run).stdout).hookSpecificOutput.decision, { behavior: 'allow', updatedPermissions: [rule] });
});

test('hook: AskUserQuestion is answered with exact labels, one question or several', async () => {
  const q1 = { question: 'Which DB?', header: 'DB', multiSelect: false, options: [{ label: '**SQLite**', description: 'file' }, { label: 'Postgres', description: 'server' }] };
  const q2 = { question: 'Which extras?', header: 'Extras', multiSelect: true, options: [{ label: 'Tests' }, { label: 'Docs' }] };
  const one = runHook({ hook_event_name: 'PreToolUse', session_id: 'Q1', tool_name: 'AskUserQuestion', tool_input: { questions: [q1] } });
  const c = await waitForCall((x) => x.sessionId === 'Q1');
  await fetch(`${base}/api/calls/${c.id}`, json('POST', { option: 'A' }));
  assert.deepEqual(JSON.parse((await one).stdout).hookSpecificOutput, {
    hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { questions: [q1], answers: { 'Which DB?': '**SQLite**' } },
  });

  const two = runHook({ hook_event_name: 'PreToolUse', session_id: 'Q2', tool_name: 'AskUserQuestion', tool_input: { questions: [q1, q2] } });
  const c2 = await waitForCall((x) => x.sessionId === 'Q2');
  assert.deepEqual(c2.options, []);
  assert.equal((await fetch(`${base}/api/calls/${c2.id}`, json('POST', { answers: [['Postgres'], []] }))).status, 400, 'every question needs an answer');
  await fetch(`${base}/api/calls/${c2.id}`, json('POST', { answers: [['Postgres'], ['Tests', 'Docs']] }));
  assert.deepEqual(JSON.parse((await two).stdout).hookSpecificOutput.updatedInput.answers, { 'Which DB?': 'Postgres', 'Which extras?': 'Tests, Docs' });

  assert.equal((await runHook({ hook_event_name: 'PreToolUse', session_id: 'Q3', tool_name: 'Bash', tool_input: {} })).stdout, '');
});
