import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { localeOf, normalizeLocale, analyzeTree } from '../server/insights/tree.mjs';
import { parseLocaleFile, coverage } from '../server/insights/i18n.mjs';
import { classifyAsset, classifyArtifact, latestBuilds, parseSizeLimits } from '../server/insights/builds.mjs';
import { parseChecklist } from '../server/insights/checklist.mjs';
import { createInsights, velocityWindows } from '../server/insights/index.mjs';
import { createLocal, parseStatus, parseBranches, parseRemoteUrl, mapHostPath } from '../server/insights/local.mjs';
import { du } from '../server/insights/du.mjs';
import { fakeForge, RELEASES, ARTIFACTS } from './fixtures/insights/repo.mjs';
import { makeCodeFolder } from './fixtures/insights/code-folder.mjs';

test('locale detection across formats', () => {
  assert.equal(normalizeLocale('pt_br'), 'pt-BR');
  assert.equal(normalizeLocale('pt_BR'), 'pt-BR');
  assert.equal(normalizeLocale('zh-hans'), 'zh-Hans');
  assert.equal(normalizeLocale('src'), null);
  assert.deepEqual(localeOf('locales/fr/common.json'), { locale: 'fr', group: 'locales/{L}/common.json', format: 'json' });
  assert.equal(localeOf('i18n/messages.de.json').group, 'i18n/messages.{L}.json');
  assert.equal(localeOf('lib/l10n/app_ja.arb').locale, 'ja');
  assert.equal(localeOf('app/src/main/res/values-pt-rBR/strings.xml').locale, 'pt-BR');
  assert.equal(localeOf('app/src/main/res/values/strings.xml').locale, 'base');
  assert.equal(localeOf('app/src/main/res/values-night/strings.xml'), null);
  assert.equal(localeOf('ios/fr.lproj/Localizable.strings').locale, 'fr');
  assert.equal(localeOf('Resources/Strings.es-MX.resx').locale, 'es-MX');
  assert.equal(localeOf('Resources/Strings.resx').locale, 'base');
  assert.equal(localeOf('src/it/config.json'), null, 'Italian-looking folder outside a locale folder');
  assert.equal(localeOf('node_modules/x/locales/fr.json'), null);
  assert.equal(localeOf('config/locales/fr.yml').locale, 'fr');
});

test('locale parsers count translated keys', () => {
  const y = parseLocaleFile('yaml', 'fr:\n  a: "x"\n  b: ""\n  c:\n    d: y\n  e: |\n    long\n  list:\n    - one\n', 'fr');
  assert.deepEqual([...y], [['a', true], ['b', false], ['c.d', true], ['e', true], ['list', true]]);
  const j = parseLocaleFile('arb', '{"@@locale":"fr","hi":"Salut","@hi":{"description":"x"},"bye":""}', 'fr');
  assert.deepEqual([...j], [['hi', true], ['bye', false]]);
  const chrome = parseLocaleFile('json', '{"title":{"message":"Hi","description":"d"}}', 'fr');
  assert.deepEqual([...chrome], [['title', true]]);
  const s = parseLocaleFile('strings', '/* c */\n"hello" = "Bonjour";\n"bye" = "";\n');
  assert.deepEqual([...s], [['hello', true], ['bye', false]]);
  const r = parseLocaleFile('resx', '<root><data name="A" xml:space="preserve"><value>Hi</value></data><data name="Img" type="System.Drawing"><value>..</value></data><data name="B"><value></value></data></root>');
  assert.deepEqual([...r], [['A', true], ['B', false]]);
  const po = parseLocaleFile('po', 'msgid ""\nmsgstr "Header"\n\nmsgctxt "menu"\nmsgid "Open"\nmsgstr "Ouvrir"\n\n#, fuzzy\nmsgid "Close"\nmsgstr "Fermer"\n\nmsgid "One"\nmsgid_plural "Many"\nmsgstr[0] "Un"\nmsgstr[1] ""\n');
  assert.deepEqual([...po], [['menu\u0004Open', true], ['Close', false], ['One', false]]);
});

test('coverage is measured against the base locale', () => {
  const k = (o) => new Map(Object.entries(o));
  const cov = coverage([
    { format: 'json', files: [
      { locale: 'en', keys: k({ a: true, b: true, c: true, d: true }) },
      { locale: 'fr', keys: k({ a: true, b: true, c: true, d: true, extra: true }) },
      { locale: 'ja', keys: k({ a: true, b: false, c: true }) },
    ] },
  ]);
  assert.equal(cov.base, 'en');
  assert.equal(cov.baseKeys, 4);
  assert.deepEqual(cov.languages.map((l) => [l.locale, l.translated, l.total, l.percent]), [['ja', 2, 4, 50], ['fr', 4, 4, 100]]);
  assert.equal(cov.missing, 2);
});

test('build assets and artifacts are classified per platform', () => {
  assert.equal(classifyAsset('game-1.2.apk'), 'android');
  assert.equal(classifyAsset('game.aab'), 'android');
  assert.equal(classifyAsset('Setup-1.2.exe'), 'windows');
  assert.equal(classifyAsset('Setup-1.2.exe.blockmap'), null);
  assert.equal(classifyAsset('game-windows-x64.zip'), 'windows');
  assert.equal(classifyAsset('game-source.zip'), null);
  assert.equal(classifyAsset('latest.yml'), null);
  assert.equal(classifyArtifact('android-release'), 'android');
  assert.equal(classifyArtifact('build-win64'), 'windows');
  assert.equal(classifyArtifact('coverage-report'), null);
  const best = latestBuilds(RELEASES, ARTIFACTS);
  assert.equal(best.get('android').source, 'release');
  assert.equal(best.get('android').ref, 'v1.0.0');
  assert.equal(best.get('windows').source, 'artifact');
  assert.equal(best.get('windows').ref, 'abc1234');
  const limit = parseSizeLimits('*=200,demo:android=40');
  assert.equal(limit('demo', 'me/demo', 'android'), 40 * 1024 * 1024);
  assert.equal(limit('demo', 'me/demo', 'windows'), 200 * 1024 * 1024);
  assert.equal(parseSizeLimits('')('x', 'me/x', 'android'), null);
});

test('launch checklist parsing', () => {
  const c = parseChecklist('# Launch\n## Store\n- [x] A\n- [ ] B (blocker)\n* [X] C\n## Blockers\n- [ ] D\n## Later\n1. [ ] E\nnot an item\n');
  assert.equal(c.done, 2);
  assert.equal(c.total, 5);
  assert.equal(c.percent, 40);
  assert.equal(c.blockers, 2);
  assert.deepEqual(c.sections.map((s) => [s.title, s.done, s.total]), [['Store', 2, 3], ['Blockers', 0, 1], ['Later', 0, 1]]);
  assert.deepEqual(c.next.map((n) => n.text), ['B (blocker)', 'D', 'E']);
});

test('tree analysis: size, platforms, docs, checklist, locales', async () => {
  const forge = fakeForge();
  const { entries } = await forge.tree();
  const a = analyzeTree(entries);
  assert.equal(a.files, entries.length);
  assert.equal(a.largestFiles[0].path, 'assets/intro.mp4');
  assert.equal(a.largestDirs[0].path, 'assets/');
  assert.deepEqual(a.platforms.map((p) => p.platform), ['android', 'windows']);
  assert.equal(a.checklist, 'LAUNCH_CHECKLIST.md');
  assert.equal(a.docs.pdfs, 1);
  assert.equal(a.docs.markdown, 3);
  assert.deepEqual(a.localeGroups.map((g) => [g.key, g.files.length]).sort(), [
    ['android/app/src/main/res/values-{L}/strings.xml', 2],
    ['locales/{L}.json', 4],
    ['po/{L}.po', 2],
  ]);
  assert.equal(a.languages[0].language, 'TypeScript');
});

const repo = { fullName: 'me/demo', name: 'demo', defaultBranch: 'main', headSha: 'h1', size: 2048, url: 'https://github.com/me/demo', commits: [{ date: '2026-12-10T00:00:00Z' }] };
const memStore = () => ({ data: {}, async read(k) { return this.data[k] ?? null; }, async write(k, v) { this.data[k] = v; } });

test('insights collector: translations, builds, velocity, caching', async () => {
  const forge = fakeForge({ releases: RELEASES, artifacts: ARTIFACTS, behind: { 'v1.0.0': 7 } });
  let repos = [repo];
  const ins = createInsights({ insights: { concurrency: 2, rateReserve: 100, baseLocale: 'en', buildSizeLimits: 'demo:android=40' } }, memStore(), {
    forges: { github: forge },
    getRepos: () => repos,
    getSessions: () => [
      { project: 'demo', agentName: 'Claude', status: 'working', lastActivity: new Date().toISOString() },
      { project: 'other', agentName: 'Claude', status: 'idle', lastActivity: new Date().toISOString() },
    ],
  });
  const data = await ins.collector.run();
  const d = ins.detail(data, 'me/demo');
  const langs = Object.fromEntries(d.commit.i18n.languages.map((l) => [l.locale, l.percent]));
  assert.deepEqual(langs, { ja: 50, 'pt-BR': 100, fr: 100, de: 50 });
  assert.equal(d.commit.checklist.total, 6);
  assert.equal(d.commit.checklist.blockers, 2);
  assert.deepEqual(d.commit.velocity, { day: 2, week: 3, total: 1234 });
  assert.equal(d.agents.active24h, 1);
  const byPlatform = Object.fromEntries(d.builds.map((b) => [b.platform, b]));
  assert.equal(byPlatform.android.state, 'behind');
  assert.equal(byPlatform.android.commitsBehind, 7);
  assert.equal(byPlatform.android.overLimit, true);
  assert.equal(byPlatform.windows.state, 'current');
  const blobsAfterFirst = forge.calls.blob;

  // Same head commit: no tree, blob or commit calls; releases polled again.
  await ins.collector.run();
  assert.equal(forge.calls.tree, 1);
  assert.equal(forge.calls.blob, blobsAfterFirst);
  assert.equal(forge.calls.commits, 1);
  assert.equal(forge.calls.releases, 2);
  assert.equal(forge.calls.compare, 2, 'compares cached per head commit');

  // New head commit: tree again, but unchanged locale files come from cache.
  repos = [{ ...repo, headSha: 'h2' }];
  await ins.collector.run();
  assert.equal(forge.calls.tree, 2);
  assert.equal(forge.calls.blob, blobsAfterFirst + 1, 'only the checklist is re-read');

  const s = ins.collector.summarize(await ins.collector.run());
  assert.equal(s.repos[0].i18n.languages, 4);
  assert.equal(s.repos[0].checklist.percent, 50);
});

test('insights collector keeps old results when the rate limit is low', async () => {
  const forge = { ...fakeForge(), rate: () => ({ remaining: 10, limit: 5000, reset: Date.now() + 60_000 }) };
  const ins = createInsights({ insights: { concurrency: 1, rateReserve: 100, baseLocale: 'en' } }, memStore(), { forges: { github: forge }, getRepos: () => [repo] });
  const data = await ins.collector.run();
  assert.equal(data.deferred, 1);
  assert.equal(forge.calls.tree, 0);
});

test('velocity windows move with time', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  assert.deepEqual(velocityWindows(['2026-12-10T11:00:00Z', '2026-12-08T00:00:00Z', '2026-11-01T00:00:00Z'], now), { day: 1, week: 2 });
});

// ---- local clones -------------------------------------------------------------

test('git output parsers', () => {
  const st = parseStatus('# branch.oid abc\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 a b src/a.js\n1 A. N... 0 100644 100644 a b new file.js\n2 R. N... 100644 100644 100644 a b R100 to.js\tfrom.js\nu UU N... 1 2 3 4 a b c x.js\n? notes.txt\n');
  assert.equal(st.branch, 'main');
  assert.deepEqual([st.ahead, st.behind, st.staged, st.modified, st.untracked, st.conflicts, st.dirty], [2, 1, 2, 1, 1, 1, 5]);
  assert.deepEqual(st.files, ['src/a.js', 'new file.js', 'to.js', 'notes.txt (new)']);
  const br = parseBranches('main\0origin/main\0[ahead 1, behind 2]\0 1700000000\0abc\nwip\0\0\0 1700000000\0def\nold\0origin/old\0[gone]\0 1700000000\0fff\n');
  assert.deepEqual(br.map((b) => [b.name, b.ahead, b.behind, b.upstream, b.gone]), [['main', 1, 2, 'origin/main', false], ['wip', 0, 0, null, false], ['old', 0, 0, 'origin/old', true]]);
  assert.deepEqual(parseRemoteUrl('git@github.com:Me/App.git'), { host: 'github.com', repo: 'Me/App' });
  assert.deepEqual(parseRemoteUrl('https://forgejo.lan:3000/me/app'), { host: 'forgejo.lan', repo: 'me/app' });
});

test('du counts files and skips excluded folders', async () => {
  const { app } = await makeCodeFolder();
  const all = await du(path.join(app, 'assets'));
  assert.equal(all.files, 1);
  assert.ok(all.bytes >= 200_000);
  assert.ok(await mapHostPath('C:/Users/me/code/app/.claude/worktrees/feature', [app]));
});

test('local clones: status, unpushed, remotes, worktrees, sizes, offenders', async () => {
  const { root, code } = await makeCodeFolder();
  const logs = path.join(root, 'claude');
  await fs.mkdir(path.join(logs, 'projects', 'p'), { recursive: true });
  await fs.writeFile(path.join(logs, 'projects', 'p', 's.jsonl'), 'x'.repeat(5000));
  const config = {
    agents: { claudeDir: logs, geminiDir: '', claudeDefaultDir: '', geminiDefaultDir: '' },
    local: { dir: code, depth: 3, refreshSeconds: 600, statusTimeoutMs: 30_000, sizeCacheHours: 6, worktreeStaleDays: 14, maxEntries: 100_000, maxMinutes: 1, scanPaths: [] },
  };
  const local = createLocal(config, memStore(), { getRepos: () => [] });
  const data = await local.collector.run();
  assert.equal(data.configured, true);
  assert.equal(data.clones.length, 1, 'worktrees are not counted as clones');
  const c = data.clones[0];
  assert.deepEqual(c.errors, []);
  assert.equal(c.status.branch, 'main');
  assert.equal(c.status.ahead, 1);
  assert.equal(c.status.modified, 1);
  assert.equal(c.status.untracked, 2, 'new.txt and the .claude/ folder');
  assert.deepEqual(c.unpushed.map((b) => b.name).sort(), ['done', 'main', 'wip']);
  const remotes = Object.fromEntries(c.remotes.map((r) => [r.name, r]));
  assert.equal(remotes.origin.localAhead, 1);
  assert.equal(remotes.forgejo.localAhead, 0);
  assert.equal(c.remotesInSync, false);
  const wt = Object.fromEntries(c.worktrees.map((w) => [w.name, w]));
  assert.equal(wt.done.merged, true);
  assert.equal(wt.done.stale, true);
  assert.equal(wt.feature.merged, false);
  assert.equal(wt.feature.stale, false);
  assert.equal(wt.feature.path, '.claude/worktrees/feature');
  assert.ok(wt.feature.bytes >= 100_000);
  assert.ok(c.disk.git > 0 && c.disk.total > c.disk.git);
  assert.equal(c.disk.folders.some((f) => f.name === '.claude/'), true);
  assert.ok(data.offenders.some((o) => o.label === 'Claude session logs'));
  assert.ok(data.offenders.some((o) => o.label === 'app worktrees'));
  const s = local.collector.summarize(data);
  assert.equal(s.totals.dirty, 1);
  assert.equal(s.clones[0].worktrees, 2);
});

test('local collector without a mounted folder explains how to add one', async () => {
  const config = { agents: { claudeDir: '', geminiDir: '' }, local: { dir: '/nonexistent-code', depth: 2, sizeCacheHours: 1, worktreeStaleDays: 14, maxEntries: 10, maxMinutes: 1, scanPaths: [] } };
  const data = await createLocal(config, memStore()).collector.run();
  assert.equal(data.configured, false);
  assert.match(data.message, /Mount your code folder/);
});
