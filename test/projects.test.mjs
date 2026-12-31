import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { scanProjects, parseRemotes } from '../bridge/ops-projects.mjs';
import { createProjects, cleanProject, buildStates } from '../server/projects/index.mjs';
import { createKnowledge } from '../server/knowledge/index.mjs';
import { buildFocus, knownRepos } from '../server/focus/index.mjs';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/lib/auth.mjs';
import { Store } from '../server/lib/store.mjs';
import { loadConfig } from '../server/config.mjs';

const tmp = (n) => fs.mkdtemp(path.join(os.tmpdir(), `ops-${n}-`));
async function put(root, files) {
  for (const [p, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true });
    await fs.writeFile(path.join(root, p), body);
  }
}
const sh = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' });

async function pcFolder() {
  const root = await tmp('pc');
  await put(root, {
    // Unreal, no git: the shape of a real game folder.
    'StormGame/StormGame.uproject': '{ "EngineAssociation": "5.8" }',
    'StormGame/Config/DefaultGame.ini': '[/Script/EngineSettings.GeneralProjectSettings]\r\nProjectName=Storm\r\nProjectVersion=0.27\r\n',
    'StormGame/HANDOFF.md': '# Handoff\nThe funnel sirens work.\n',
    'StormGame/LAUNCH_CHECKLIST.md': '- [x] Trailer\n- [ ] Store page (blocker)\n',
    'StormGame/Source/a.cpp': 'int a;',
    'StormGame/Saved/restore_1/README.md': '# old copy',
    'StormGame/Intermediate/big.bin': Buffer.alloc(5000),
    'StormGame/Builds/Windows/StormGame.exe': 'exe',
    'StormGame/Builds/Windows/StormGame/Content/x.pak': Buffer.alloc(1000),
    // Unity, two folders down.
    'games/city/ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 6000.7.1f1\n',
    'games/city/ProjectSettings/ProjectSettings.asset': '  productName: City Builder\n  bundleVersion: 1.0\n',
    'games/city/Library/README.md': '# generated',
    // A manifest only counts directly inside the listed folder.
    'tool/package.json': '{"name":"tool","version":"1.2.0"}',
    'stuff/downloaded/package.json': '{}',
    // Not projects.
    'patches/one.patch': 'x',
    'keys/README.txt': 'x',
    'skipme/.ops-ignore': '',
    'skipme/project.godot': 'config/name="Skip"',
    'marked/.ops-project': '',
  });
  for (const [name, url] of [['cloned', 'https://user:hunter22@github.com/me/cloned.git'], ['private-git', null]]) {
    await put(root, { [`${name}/README.md`]: `# ${name}` });
    sh(path.join(root, name), 'init', '-q', '-b', 'main');
    sh(path.join(root, name), 'add', '.');
    sh(path.join(root, name), 'commit', '-qm', 'first');
    if (url) sh(path.join(root, name), 'remote', 'add', 'origin', url);
  }
  await put(root, { 'private-git/new.py': 'x' });
  return root;
}

test('the scan finds projects that are not GitHub clones and skips the rest', async () => {
  const root = await pcFolder();
  const missing = path.join(root, 'nope');
  const { roots, projects } = await scanProjects([root, missing]);
  assert.deepEqual(roots.map((r) => r.ok), [true, false]);
  assert.deepEqual(projects.map((p) => p.name).sort(), ['StormGame', 'city', 'marked', 'private-git', 'tool']);
  const by = Object.fromEntries(projects.map((p) => [p.name, p]));

  const storm = by.StormGame;
  assert.equal(storm.kind, 'Unreal 5.8');
  assert.equal(storm.title, 'Storm');
  assert.equal(storm.version, '0.27');
  assert.equal(storm.git, null);
  assert.deepEqual(storm.docs.map((d) => d.path), ['HANDOFF.md', 'LAUNCH_CHECKLIST.md'], 'no docs from Saved');
  assert.ok(storm.bytes < 5000, 'generated folders are not counted');
  assert.equal(storm.builds.length, 1);
  assert.equal(storm.builds[0].platform, 'windows');
  assert.equal(storm.builds[0].name, 'Builds/Windows');
  assert.equal(storm.builds[0].bytes, 1003);

  assert.equal(by.city.kind, 'Unity 6000.7.1f1');
  assert.equal(by.city.title, 'City Builder');
  assert.equal(by.city.docs.length, 0);
  assert.equal(by.tool.version, '1.2.0');
  assert.equal(by['private-git'].git.dirty, 1);
  assert.equal(by['private-git'].git.commits[0].message, 'first');
  assert.equal(by['private-git'].git.total, 1);
});

test('a listed folder can be the project itself', async () => {
  const root = await pcFolder();
  const { projects } = await scanProjects([path.join(root, 'StormGame')]);
  assert.deepEqual(projects.map((p) => p.name), ['StormGame']);
});

test('remotes never carry credentials', () => {
  const r = parseRemotes('[remote "origin"]\n\turl = https://me:tok_secret@git.lan:3000/me/x.git\n[branch "main"]\n[remote "gh"]\n\turl = git@github.com:me/x.git\n');
  assert.deepEqual(r, [{ name: 'origin', host: 'git.lan', repo: 'me/x' }, { name: 'gh', host: 'github.com', repo: 'me/x' }]);
});

test('the script runs on its own and --dry-run needs no console', async () => {
  const root = await pcFolder();
  const alone = path.join(await tmp('alone'), 'ops-projects.mjs');
  await fs.copyFile(new URL('../bridge/ops-projects.mjs', import.meta.url), alone);
  const env = { PATH: process.env.PATH, HOME: path.dirname(alone), USERPROFILE: path.dirname(alone) };
  assert.match(execFileSync(process.execPath, [alone, root, '--dry-run'], { env }).toString(), /StormGame .*Unreal 5\.8, no git.*\n[\s\S]*5 projects found/);
  assert.throws(() => execFileSync(process.execPath, [alone, root], { env, stdio: 'pipe' }), /no console address or token/);
});

const P = (name, changedAt, extra = {}) => ({ name, root: 'C:\\code', path: `C:\\code\\${name}`, changedAt, sourceChangedAt: changedAt, docs: [], builds: [], ...extra });

async function setup({ repos = [], scan, dir = '' } = {}) {
  const store = new Store(await tmp('proj'));
  await store.init();
  const make = () => createProjects({ store, config: { local: { dir, depth: 3 } }, getRepos: () => repos, scan });
  return { store, make, projects: make() };
}

test('reports merge across PCs, drop GitHub repos and survive a restart', async () => {
  const { make, projects } = await setup({ repos: [{ fullName: 'me/OnGitHub' }] });
  await projects.report({ machine: 'desk', projects: [P('Storm', '2026-12-24T00:00:00Z', { version: '0.20' }), P('ongithub', '2026-12-01T00:00:00Z')] });
  const r = await projects.report({ machine: 'laptop', projects: [P('storm', '2026-12-30T00:00:00Z', { version: '0.27' })] });
  assert.deepEqual(r, { ok: true, received: 1, shown: 1 });
  const [p, ...rest] = projects.list();
  assert.equal(rest.length, 0);
  assert.equal(p.version, '0.27', 'the newest copy is described');
  assert.deepEqual(p.copies.map((c) => c.machine), ['laptop', 'desk']);

  await projects.hide('storm', true);
  const again = make();
  await again.ready;
  assert.equal(again.summary().projects.length, 0);
  assert.deepEqual(again.summary().hidden, [{ key: 'storm', name: 'storm' }]);
  await again.hide('storm', false);
  assert.equal(again.summary().projects.length, 1);
  await assert.rejects(again.hide('nope', true), /no such project/);
});

test('an unreadable folder keeps its projects, a removed one drops them', async () => {
  const { projects } = await setup();
  const roots = [{ path: 'R:\\', ok: true }, { path: 'C:\\code', ok: true }];
  await projects.report({ machine: 'pc', roots, projects: [P('Storm', '2026-12-30T00:00:00Z', { root: 'R:\\' }), P('Tool', '2026-12-29T00:00:00Z')] });
  await projects.report({ machine: 'pc', roots: [{ path: 'R:\\', ok: false }, roots[1]], projects: [] });
  assert.deepEqual(projects.list().map((p) => p.name), ['Storm']);
  await projects.report({ machine: 'pc', roots, projects: [] });
  assert.equal(projects.list().length, 0);
});

test('the mounted code folder is scanned, and an unmounted one keeps what was known', async () => {
  const dir = await pcFolder();
  const { projects } = await setup({ dir });
  assert.equal((await projects.collector.run()).mounted, true);
  assert.equal(projects.list().length, 5);
  assert.equal(projects.list()[0].machine, 'server');
  await fs.rm(dir, { recursive: true });
  assert.equal((await projects.collector.run()).mounted, false);
  assert.equal(projects.list().length, 5);
});

test('cleanProject keeps known fields and redacts docs and commits', () => {
  assert.equal(cleanProject({ name: '' }), null);
  assert.equal(cleanProject(null), null);
  const token = `ghp_${'a'.repeat(30)}`;
  const p = cleanProject({ name: 'x', evil: 1, bytes: -5, changedAt: 'soon', builds: [{ platform: 'toaster' }], docs: [{ path: 'a.md', text: `key ${token}` }, { path: '.env', text: 'x' }], git: { commits: [{ message: token }], remotes: 'no' } });
  assert.equal(p.evil, undefined);
  assert.equal(p.bytes, 0);
  assert.equal(p.changedAt, null);
  assert.equal(p.builds.length, 0);
  assert.deepEqual(p.docs.map((d) => d.text), ['key [redacted]']);
  assert.equal(p.git.commits[0].message, '[redacted]');
});

test('a build is out of date once the source is newer', () => {
  const b = (date) => ({ platform: 'windows', date });
  const at = (sourceChangedAt, builds) => buildStates({ sourceChangedAt, builds });
  assert.equal(at('2026-12-30T10:00:00Z', [b('2026-12-30T09:59:00Z')])[0].state, 'current');
  const r = at('2026-12-30T10:00:00Z', [b('2026-12-01T00:00:00Z'), b('2026-12-30T08:00:00Z')]);
  assert.equal(r.length, 1, 'newest per platform');
  assert.equal(r[0].state, 'behind');
  assert.equal(r[0].ageBehindMs, 2 * 3600_000);
});

test('local docs work in Docs, the Wiki and search; focus lists the project', async () => {
  const { store, projects } = await setup();
  const text = '# Storm\nThe funnel sirens work.';
  await projects.report({ machine: 'pc', projects: [P('Storm Game', '2026-12-30T00:00:00Z', { docs: [{ path: 'README.md', text, size: 30 }, { path: 'CHECKLIST.md', text: '- [x] a\n- [ ] b' }] })] });
  const config = { ...loadConfig(), dataDir: store.dir };
  const k = createKnowledge(config, store, { local: projects.docsSource, log: { warn() {} } });
  await k.ready;
  assert.equal(k.docs.overview().repos[0].fullName, 'local/Storm Game');
  assert.equal(k.docs.totals().local.pages, 2);
  assert.equal((await k.docs.markdown('local/Storm Game', 'README.md')).markdown, text);
  assert.equal(await k.docs.markdown('local/Storm Game', '../x.md'), null);
  assert.equal(k.wiki.repo('local/Storm Game').pages[0].section, 'home');
  assert.equal(k.search('funnel').docs[0].repo, 'local/Storm Game');
  assert.equal(projects.get('storm game').checklist.percent, 50);

  const src = { local: projects.list(), docs: k.docs.overview().repos, github: { repos: [] } };
  const f = buildFocus('C:\\code\\Storm Game', src);
  assert.equal(f.local.name, 'Storm Game');
  assert.equal(f.counts.docs, 2);
  assert.equal(f.local.docs[0].text, undefined, 'bodies stay out of the list');
  assert.ok(knownRepos(src).some((r) => r.key === 'storm game'));

  await projects.hide('storm game', true);
  assert.equal(k.search('funnel').docs.length, 0, 'hiding hides the docs too');
});

test('HTTP: the script reports with the bridge token, the page reads and hides', async () => {
  const { projects } = await setup();
  const scheduler = { collectors: new Map(), state: {}, snapshot: () => ({}), async run() {} };
  const app = createApp({ config: { title: 'T', bridge: { token: 'tok' } }, scheduler, auth: createAuth({ password: '', secret: 's', sessionDays: 1 }), calls: { summary: () => ({}), list: () => ({ open: [], recent: [] }) }, projects });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  const json = { 'content-type': 'application/json' };
  try {
    assert.equal((await fetch(`${base}/api/bridge/projects`, { method: 'POST', headers: json, body: '{}' })).status, 401);
    const root = await pcFolder();
    const out = await new Promise((resolve, reject) => {
      execFile(process.execPath, [new URL('../bridge/ops-projects.mjs', import.meta.url).pathname, root], { env: { ...process.env, OPS_URL: base, OPS_BRIDGE_TOKEN: 'tok' } }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    });
    assert.match(out, /Reported 5 projects\. 5 show as local only/);
    const state = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state.localProjects.projects.length, 5);
    const one = await (await fetch(`${base}/api/projects?key=stormgame`)).json();
    assert.equal(one.checklist.blockers, 1);
    assert.equal((await fetch(`${base}/api/projects?key=nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/projects/hide`, { method: 'POST', body: 'key=stormgame' })).status, 415);
    assert.equal((await fetch(`${base}/api/projects/hide`, { method: 'POST', headers: json, body: '{"key":"stormgame"}' })).status, 200);
    assert.equal((await (await fetch(`${base}/api/state`)).json()).localProjects.projects.length, 4);
  } finally {
    app.close();
  }
});
