import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAuth, parseCookies } from '../server/lib/auth.mjs';
import { Store } from '../server/lib/store.mjs';
import { parseLabeledPaths } from '../server/config.mjs';
import { createGitHubCollector, matchesExclude, ciState } from '../server/collectors/github.mjs';
import { diskUsage } from '../server/collectors/system.mjs';
import { createAgentsCollector } from '../server/agents/index.mjs';
import { decodeProject } from '../server/agents/claude-code.mjs';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'ops-test-'));

test('auth issues and verifies signed sessions', () => {
  const auth = createAuth({ password: 'hunter2', secret: 's', sessionDays: 1 });
  const token = auth.issue();
  assert.ok(auth.verify(token));
  assert.ok(!auth.verify(token.slice(0, -2) + 'xx'));
  assert.ok(!createAuth({ password: 'p', secret: 'other', sessionDays: 1 }).verify(token));
  assert.ok(auth.checkPassword('hunter2'));
  assert.ok(!auth.checkPassword('nope'));
  assert.ok(auth.isAuthed({ headers: { cookie: `ops_session=${token}` } }));
  assert.ok(!auth.isAuthed({ headers: {} }));
});

test('auth is off without a password and locks out after 5 failures', () => {
  assert.ok(createAuth({ password: '', secret: 's', sessionDays: 1 }).isAuthed({ headers: {} }));
  const auth = createAuth({ password: 'x', secret: 's', sessionDays: 1 });
  for (let i = 0; i < 5; i++) auth.recordFailure('1.2.3.4');
  assert.ok(auth.throttled('1.2.3.4'));
  assert.ok(!auth.throttled('5.6.7.8'));
});

test('parseCookies and parseLabeledPaths', () => {
  assert.deepEqual(parseCookies('a=1; b=two'), { a: '1', b: 'two' });
  assert.deepEqual(parseLabeledPaths('Array=/mnt/user, /data'), [
    { label: 'Array', path: '/mnt/user' },
    { label: '/data', path: '/data' },
  ]);
});

test('store writes atomically and reads back', async () => {
  const s = new Store(await tmp());
  await s.init();
  assert.equal(await s.read('missing', 'fb'), 'fb');
  await s.write('thing', { a: 1 });
  assert.deepEqual(await s.read('thing'), { a: 1 });
  assert.throws(() => s.file('../evil'));
});

test('exclude patterns and CI state', () => {
  assert.ok(matchesExclude('Me/old-thing', ['me/old-*']));
  assert.ok(matchesExclude('me/x', ['me/x']));
  assert.ok(!matchesExclude('me/xy', ['me/x']));
  assert.equal(ciState([]).state, 'none');
  assert.equal(ciState([{ status: 'in_progress' }]).state, 'running');
  assert.equal(ciState([{ status: 'completed', conclusion: 'failure' }]).state, 'failing');
  assert.equal(ciState([{ status: 'completed', conclusion: 'success' }]).state, 'passing');
});

function fakeGitHub(routes) {
  const calls = [];
  const fetchImpl = async (url, { headers }) => {
    const u = new URL(url);
    const key = u.pathname + u.search;
    calls.push({ key, headers });
    const hit = Object.entries(routes).find(([k]) => key.startsWith(k));
    const [status, body, extra = {}] = hit ? hit[1] : [404, { message: 'nf' }];
    return new Response(status === 304 ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '0', ...extra },
    });
  };
  return { fetchImpl, calls };
}

test('github collector discovers repos and builds health', async () => {
  const repo = (name, extra = {}) => ({
    id: name.length, name, full_name: `me/${name}`, owner: { login: 'me' }, html_url: `https://github.com/me/${name}`,
    default_branch: 'main', pushed_at: '2026-12-01T00:00:00Z', open_issues_count: 3, private: true, fork: false, archived: false, ...extra,
  });
  const { fetchImpl, calls } = fakeGitHub({
    '/user/repos': [200, [repo('alpha'), repo('beta', { archived: true }), repo('gamma', { fork: true })]],
    '/repos/me/alpha/commits': [200, [{ sha: 'abcdef1234', commit: { message: 'Fix it\n\nbody', author: { name: 'Me', date: new Date().toISOString() } }, author: { login: 'me' }, html_url: 'u' }]],
    '/repos/me/gamma/commits': [409, { message: 'Git Repository is empty.' }],
    '/repos/me/alpha/pulls': [200, [{ number: 7, title: 'PR', draft: false, user: { login: 'me' }, head: { ref: 'feat' }, updated_at: 'x', html_url: 'p' }]],
    '/repos/me/gamma/pulls': [200, []],
    '/repos/me/alpha/actions/runs': [200, { workflow_runs: [{ status: 'completed', conclusion: 'failure', name: 'CI', html_url: 'r' }] }],
    '/repos/me/gamma/actions/runs': [200, { workflow_runs: [] }],
    '/repos/me/alpha/branches': [200, [{ name: 'main', commit: { sha: 'abcdef1234' } }, { name: 'feat', commit: { sha: '999999999' } }]],
    '/repos/me/alpha/compare/main...feat': [200, { ahead_by: 2, behind_by: 1, status: 'diverged' }],
  });
  const config = {
    github: { token: 't', apiUrl: 'https://api.github.test', affiliation: 'owner', includeForks: true, includeArchived: false, exclude: [], refreshSeconds: 300, branchCompareLimit: 5, concurrency: 2 },
  };
  const c = createGitHubCollector(config, { fetchImpl, log: { warn() {} } });
  const out = await c.run();
  assert.equal(out.repos.length, 2, 'archived repo filtered out');
  const alpha = out.repos.find((r) => r.name === 'alpha');
  assert.equal(alpha.ci.state, 'failing');
  assert.equal(alpha.pulls.length, 1);
  assert.equal(alpha.openIssues, 2, 'PRs subtracted from issue count');
  assert.equal(alpha.commits[0].message, 'Fix it');
  assert.deepEqual(alpha.branches.items[0], { name: 'feat', sha: '9999999', ahead: 2, behind: 1, status: 'diverged' });
  const gamma = out.repos.find((r) => r.name === 'gamma');
  assert.ok(gamma.empty);
  assert.equal(out.totals.failing, 1);
  assert.equal(out.totals.commits24h, 1);
  assert.equal(out.rateLimit.remaining, 4999);
  assert.ok(calls.every((x) => x.headers.Authorization === 'Bearer t'));

  // Second run: unchanged branch must not trigger another compare call.
  const before = calls.filter((x) => x.key.includes('/compare/')).length;
  await c.run();
  assert.equal(calls.filter((x) => x.key.includes('/compare/')).length, before);
});

test('github collector without token reports unconfigured', async () => {
  const c = createGitHubCollector({ github: { token: '', refreshSeconds: 300 } });
  const out = await c.run();
  assert.equal(out.configured, false);
});

test('disk usage reports a real path and a missing one', async () => {
  const ok = await diskUsage({ label: 'tmp', path: os.tmpdir() });
  assert.ok(ok.total > 0 && ok.percent >= 0);
  const bad = await diskUsage({ label: 'x', path: '/definitely/not/here' });
  assert.equal(bad.error, 'ENOENT');
});

test('agents collector reads claude session activity from disk', async () => {
  const dir = await tmp();
  const proj = path.join(dir, 'projects', '-home-me-code-mygame');
  await fs.mkdir(proj, { recursive: true });
  await fs.writeFile(path.join(proj, 'abc.jsonl'), '{}\n');
  const c = createAgentsCollector({
    agents: { configFile: path.join(dir, 'none.json'), claudeDir: dir, geminiDir: '', ollamaUrl: '', refreshSeconds: 60 },
  });
  const { agents } = await c.run();
  const claude = agents.find((a) => a.id === 'claude');
  assert.equal(claude.state, 'active');
  assert.match(claude.summary, /1 session/);
  assert.equal(agents.find((a) => a.id === 'gemini').state, 'unconfigured');
  assert.equal(decodeProject('-home-me-code-mygame'), 'mygame');
});

test('agents fall back to the conventional mount when the env var is empty', async () => {
  const dir = await tmp();
  await fs.mkdir(path.join(dir, 'projects', '-C-Users-me-code-app'), { recursive: true });
  await fs.writeFile(path.join(dir, 'projects', '-C-Users-me-code-app', 's.jsonl'), '{}\n');
  const c = createAgentsCollector({
    agents: {
      configFile: path.join(dir, 'none.json'), claudeDir: '', geminiDir: '', ollamaUrl: '', refreshSeconds: 60,
      claudeDefaultDir: dir, geminiDefaultDir: path.join(dir, 'not-mounted'),
    },
  });
  const { agents } = await c.run();
  assert.equal(agents.find((a) => a.id === 'claude').state, 'active');
  const gemini = agents.find((a) => a.id === 'gemini');
  assert.equal(gemini.state, 'unconfigured');
  assert.match(gemini.summary, /\/agents\/gemini/);
});

test('agents.json overrides defaults and flags unknown types', async () => {
  const dir = await tmp();
  const file = path.join(dir, 'agents.json');
  await fs.writeFile(file, JSON.stringify({ agents: [{ id: 'x', type: 'nope' }, { id: 'y', type: 'ollama', enabled: false }] }));
  const c = createAgentsCollector({ agents: { configFile: file, refreshSeconds: 60 } });
  const { agents } = await c.run();
  assert.equal(agents.length, 1);
  assert.equal(agents[0].state, 'error');
});

test('ciState counts each workflow, so a passing deploy cannot hide failing tests', () => {
  const run = (workflow_id, conclusion, extra = {}) => ({ workflow_id, name: `w${workflow_id}`, status: 'completed', conclusion, updated_at: '2026-12-20T00:00:00Z', ...extra });
  assert.equal(ciState([run(1, 'success'), run(2, 'failure')]).state, 'failing');
  assert.equal(ciState([run(2, 'success'), run(2, 'failure')]).state, 'passing', 'fixed since');
  assert.equal(ciState([run(1, null, { status: 'in_progress' }), run(2, 'success')]).state, 'running');
  assert.equal(ciState([run(1, 'success'), run(3, 'failure', { updated_at: '2026-11-01T00:00:00Z' })]).state, 'passing', 'long-gone workflow');
});

test('lockout also counts the connection, so a faked proxy header does not dodge it', () => {
  const a = createAuth({ password: 'x', secret: 's', sessionDays: 1 });
  for (let i = 0; i < 25; i += 1) {
    assert.equal(a.throttled(`1.1.1.${i}`, '192.168.1.9'), false);
    a.recordFailure(`1.1.1.${i}`, '192.168.1.9');
  }
  assert.equal(a.throttled('2.2.2.2', '192.168.1.9'), true);
  assert.equal(a.throttled('2.2.2.2', '192.168.1.10'), false);
  assert.deepEqual(parseCookies('other=100%; a=1'), { other: '100%', a: '1' });
});
