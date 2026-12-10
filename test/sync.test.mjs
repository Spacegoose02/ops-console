import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pairRepos, pairStatus, parseRepoMap, createSync } from '../server/sync/index.mjs';
import { createForgejoSource } from '../server/sources/forgejo.mjs';
import { Store } from '../server/lib/store.mjs';

const gh = (name, extra = {}) => ({ name, fullName: `me/${name}`, owner: 'me', url: `https://github.com/me/${name}`, defaultBranch: 'main', private: true, ...extra });
const fj = (name, extra = {}) => ({ name, fullName: `me/${name}`, owner: 'me', url: `https://git.local/me/${name}`, defaultBranch: 'main', mirror: false, originalUrl: '', archived: false, ...extra });

test('pairRepos prefers the map, then a mirror of the GitHub URL, then the name', () => {
  const r = pairRepos(
    [gh('a'), gh('b'), gh('c'), gh('d')],
    [
      fj('a'),
      fj('b-mirror', { fullName: 'me/b-mirror', mirror: true, originalUrl: 'https://github.com/me/b.git' }),
      fj('b'),
      fj('renamed', { fullName: 'other/renamed' }),
      fj('extra'),
      fj('d', { archived: true }),
    ],
    parseRepoMap(['me/c=other/renamed']),
  );
  const by = Object.fromEntries(r.pairs.map((p) => [p.github.name, [p.forgejo.fullName, p.matchedBy]]));
  assert.deepEqual(by.a, ['me/a', 'name']);
  assert.deepEqual(by.b, ['me/b-mirror', 'mirror-url']);
  assert.deepEqual(by.c, ['other/renamed', 'map']);
  assert.deepEqual(r.githubOnly.map((x) => x.name), ['d']);
  assert.deepEqual(r.forgejoOnly.map((x) => x.name).sort(), ['b', 'extra']);
});

test('pairStatus', () => {
  assert.equal(pairStatus([{ state: 'same' }]), 'in-sync');
  assert.equal(pairStatus([{ state: 'same' }, { state: 'github-ahead' }, { state: 'github-only' }]), 'forgejo-behind');
  assert.equal(pairStatus([{ state: 'forgejo-only' }]), 'forgejo-ahead');
  assert.equal(pairStatus([{ state: 'github-ahead' }, { state: 'forgejo-ahead' }]), 'diverged');
  assert.equal(pairStatus([{ state: 'diverged' }]), 'diverged');
});

// A fake GitHub + Forgejo pair of servers behind one fetch.
function world() {
  const calls = [];
  const fjRepos = [
    { id: 1, full_name: 'me/synced', name: 'synced', owner: { login: 'me' }, html_url: 'https://git.local/me/synced', default_branch: 'main', mirror: true, original_url: 'https://github.com/me/synced.git', mirror_interval: '1h0m0s' },
    { id: 2, full_name: 'me/behind', name: 'behind', owner: { login: 'me' }, html_url: 'https://git.local/me/behind', default_branch: 'main', mirror: true, original_url: 'https://github.com/me/behind' },
    { id: 3, full_name: 'me/copy', name: 'copy', owner: { login: 'me' }, html_url: 'https://git.local/me/copy', default_branch: 'main', mirror: false },
  ];
  const ghBranches = {
    'me/synced': [{ name: 'main', commit: { sha: 'aaa' } }],
    'me/behind': [{ name: 'main', commit: { sha: 'b2' } }, { name: 'feat', commit: { sha: 'f1' } }],
    'me/copy': [{ name: 'main', commit: { sha: 'c1' } }],
  };
  const fjBranches = {
    'me/synced': [{ name: 'main', commit: { id: 'aaa' } }],
    'me/behind': [{ name: 'main', commit: { id: 'b1' } }],
    'me/copy': [{ name: 'main', commit: { id: 'cX' } }],
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method || 'GET';
    calls.push(`${method} ${u.host}${u.pathname}`);
    if (u.host === 'api.github.com') {
      let m = u.pathname.match(/^\/repos\/(me\/[^/]+)\/branches$/);
      if (m) return json(ghBranches[m[1]]);
      m = u.pathname.match(/^\/repos\/me\/behind\/compare\/b1\.\.\.b2$/);
      if (m) return json({ status: 'ahead', ahead_by: 2, behind_by: 0 });
      return json({ message: 'Not Found' }, 404); // GitHub never saw cX
    }
    assert.equal(opts.headers.Authorization, 'token fjtok');
    let m;
    if (u.pathname === '/api/v1/user/repos') return json(u.searchParams.get('page') === '1' ? fjRepos : []);
    if (u.pathname === '/api/v1/user') return json({ login: 'me' });
    if ((m = u.pathname.match(/^\/api\/v1\/repos\/(me\/[^/]+)\/branches$/))) return json(fjBranches[m[1]] || []);
    if (u.pathname === '/api/v1/repos/me/copy/compare/c1...cX') return json({ total_commits: 1 });
    if (u.pathname === '/api/v1/repos/me/copy/compare/cX...c1') return json({ total_commits: 0 });
    if (method === 'POST' && u.pathname.endsWith('/mirror-sync')) return new Response(null, { status: 200 });
    if (method === 'PATCH') return json({});
    if (method === 'POST' && u.pathname === '/api/v1/repos/migrate') {
      const b = JSON.parse(opts.body);
      return json({ id: 9, full_name: `${b.repo_owner}/${b.repo_name}`, name: b.repo_name, owner: { login: b.repo_owner }, mirror: b.mirror, html_url: 'x', _body: b });
    }
    return json({ message: 'nope' }, 404);
  };
  return { calls, fetchImpl };
}

test('sync run compares, auto-syncs a lagging mirror, alerts after the grace period, and acts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-sync-'));
  const store = new Store(dir);
  await store.init();
  const { calls, fetchImpl } = world();
  const sent = [];
  const notify = async (type, p) => { sent.push([type, p.title]); };
  notify.clear = async () => {};
  let t = Date.parse('2026-12-10T00:00:00Z');
  const config = {
    github: { token: 'ghtok', apiUrl: 'https://api.github.com', concurrency: 2 },
    sync: { direction: 'github-to-forgejo', auto: true, graceMinutes: 60, branchLimit: 30, map: [], mirrorInterval: '1h0m0s' },
  };
  const ghState = { data: { configured: true, repos: [gh('synced'), gh('behind'), gh('copy'), gh('newone', { description: 'd' })] } };
  const source = createForgejoSource({ url: 'https://git.local/', token: 'fjtok' }, { fetchImpl });
  const sync = createSync({ config, store, source, notify, githubState: () => ghState, fetchImpl, now: () => t, log: {} });

  const d = await sync.collector.run();
  const by = Object.fromEntries(d.pairs.map((p) => [p.name, p]));
  assert.equal(by.synced.status, 'in-sync');
  assert.equal(by.behind.status, 'forgejo-behind');
  assert.deepEqual(by.behind.branches.map((b) => [b.name, b.state, b.ahead]), [['main', 'github-ahead', 2], ['feat', 'github-only', undefined]]);
  assert.equal(by.copy.status, 'forgejo-ahead');
  assert.equal(by.copy.kind, 'copy');
  assert.equal(by.copy.branches[0].behind, 1);
  assert.deepEqual(d.githubOnly.map((r) => r.name), ['newone']);
  assert.equal(d.totals.outOfSync, 2);
  assert.ok(calls.includes('POST git.local/api/v1/repos/me/behind/mirror-sync'), 'lagging mirror asked to fetch');
  assert.ok(by.behind.autoSynced);
  assert.equal(sent.length, 0, 'first run only records existing drift');
  assert.ok(sync.collector.summarize(d).totals);

  // Something drifts later: alert only after the grace period.
  ghState.data.repos[0] = gh('synced');
  t += 60_000;
  const fjSynced = calls.length;
  // Move GitHub's synced main ahead.
  const origFetch = fetchImpl;
  const sync2 = createSync({
    config, store, source, notify, githubState: () => ghState, now: () => t, log: {},
    fetchImpl: async (url, opts) => {
      if (String(url).endsWith('/repos/me/synced/branches?per_page=100')) return new Response(JSON.stringify([{ name: 'main', commit: { sha: 'aab' } }]), { status: 200 });
      if (String(url).includes('/repos/me/synced/compare/aaa...aab')) return new Response(JSON.stringify({ status: 'ahead', ahead_by: 1, behind_by: 0 }), { status: 200 });
      return origFetch(url, opts);
    },
  });
  await sync2.collector.run();
  assert.equal(sent.length, 0, 'within grace');
  t += 61 * 60_000;
  await sync2.collector.run();
  assert.deepEqual(sent, [['repo-drift', 'Out of sync: synced']]);
  assert.ok(calls.length > fjSynced);

  // Actions.
  const create = await sync2.action('me/newone', 'create');
  assert.equal(create.ok, true, create.error);
  const migrate = calls.filter((c) => c === 'POST git.local/api/v1/repos/migrate');
  assert.equal(migrate.length, 1);
  assert.equal((await sync2.action('me/copy', 'replace')).error, 'confirm required');
  const rep = await sync2.action('me/copy', 'replace', { confirm: true });
  assert.equal(rep.ok, true, rep.error);
  assert.match(rep.archived, /^me\/copy-pre-mirror-\d{8}$/);
  assert.ok(calls.includes('PATCH git.local/api/v1/repos/me/copy'));
  assert.match((await sync2.action('me/copy', 'sync')).error, /not a mirror/);
  assert.equal((await sync2.action('me/behind', 'sync')).ok, true);

  // Watch only: no writes.
  await sync2.updateSettings({ direction: 'off' });
  assert.match((await sync2.action('me/behind', 'sync')).error, /Syncing is off/);
  assert.equal((await store.read('sync-settings')).direction, 'off');
});

test('sync reports when Forgejo is not configured', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-sync-'));
  const store = new Store(dir);
  await store.init();
  const notify = async () => {};
  notify.clear = async () => {};
  const sync = createSync({
    config: { github: { token: '', apiUrl: 'https://api.github.com' }, sync: { direction: 'github-to-forgejo', map: [] } },
    store, notify, source: createForgejoSource({ url: '', token: '' }), githubState: () => null,
  });
  const d = await sync.collector.run();
  assert.equal(d.configured, false);
});
