import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/lib/store.mjs';
import { parseQuery, scoreDoc, mdToText } from '../server/knowledge/search.mjs';
import { createDecisions, fromCall } from '../server/knowledge/decisions.mjs';
import { pickDocs, cleanPath } from '../server/knowledge/docs.mjs';
import { repoPages, titleFor } from '../server/knowledge/wiki.mjs';
import { extractMessages } from '../server/knowledge/chats.mjs';
import { createKnowledge } from '../server/knowledge/index.mjs';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/lib/auth.mjs';
import { renderMarkdown } from '../public/markdown.js';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'ops-know-'));
const fixture = (f) => new URL(`./fixtures/${f}`, import.meta.url);
const SHA = (n) => String(n).repeat(40).slice(0, 40);

test('query parsing and scoring', () => {
  assert.deepEqual(parseQuery('Save "loot table" v2'), ['save', 'loot table', 'v2']);
  const hit = scoreDoc(['loot table'], { title: 'Design', text: 'We moved the Loot Table into JSON.' });
  assert.ok(hit.score > 0);
  assert.match(hit.snippet, /Loot Table/);
  assert.equal(scoreDoc(['loot', 'missing'], { text: 'loot' }), null);
  assert.ok(scoreDoc(['design'], { title: 'Design' }).score > scoreDoc(['design'], { text: 'design' }).score);
  assert.equal(mdToText('# Title\n\n[link](http://x) and `code`').includes('link and'), true);
});

test('decisions: settled calls are logged, searched and backfilled', async () => {
  const store = new Store(await tmp());
  await store.init();
  const d = createDecisions(store);
  assert.equal(fromCall({ id: 'c_1', status: 'open' }), null);
  await d.record({ id: 'c_1', status: 'answered', kind: 'question', text: 'Use SQLite or JSON for saves?', answer: 'JSON, one file per slot', agentName: 'Claude Code', project: 'my-game', createdAt: '2026-12-01T00:00:00Z', resolvedAt: '2026-12-01T00:05:00Z' });
  await d.record({ id: 'c_1', status: 'answered', text: 'Use SQLite or JSON for saves?', answer: 'JSON, one file per slot', agentName: 'Claude Code', project: 'my-game', resolvedAt: '2026-12-01T00:05:00Z' });
  const n = await d.backfill([
    { id: 'c_1', status: 'answered', answer: 'dup' },
    { id: 'c_2', status: 'deferred', text: 'Refactor the renderer?', agentName: 'Antigravity', project: 'site', resolvedAt: '2026-12-02T00:00:00Z' },
    { id: 'c_3', status: 'open', text: 'still open' },
  ]);
  assert.equal(n, 1);
  const manual = await d.add({ question: 'Ship v1 on Friday?', answer: 'Yes', project: 'my-game' });
  assert.match(manual.id, /^dec_/);
  await assert.rejects(d.add({ question: 'x' }), /required/);

  const all = d.list();
  assert.equal(all.total, 3);
  assert.equal(all.items[0].id, manual.id); // newest first
  assert.equal(all.items.find((x) => x.id === 'c_2').answer, 'Moved to the Docket');
  assert.equal(d.list({ project: 'my-game' }).total, 2);
  assert.equal(d.search('sqlite saves')[0].item.id, 'c_1');
  assert.equal(d.summary().total, 3);

  // Persisted
  const again = createDecisions(store);
  await again.ready;
  assert.equal(again.list().total, 3);
  assert.equal((await again.remove('c_2')).ok, true);
  assert.equal(again.list().total, 2);
});

test('docs: picks Markdown and PDFs, skips vendored folders, rejects traversal', () => {
  const tree = [
    { type: 'blob', path: 'README.md', sha: SHA(1), size: 10 },
    { type: 'blob', path: 'docs/guide.markdown', sha: SHA(2), size: 10 },
    { type: 'blob', path: 'docs/spec.PDF', sha: SHA(3), size: 10 },
    { type: 'blob', path: 'node_modules/x/README.md', sha: SHA(4), size: 10 },
    { type: 'blob', path: 'src/a/vendor/b.md', sha: SHA(5), size: 10 },
    { type: 'blob', path: 'src/app.js', sha: SHA(6), size: 10 },
    { type: 'tree', path: 'docs', sha: SHA(7) },
  ];
  assert.deepEqual(pickDocs(tree).map((f) => `${f.kind}:${f.path}`), ['md:README.md', 'md:docs/guide.markdown', 'pdf:docs/spec.PDF']);
  assert.equal(cleanPath('../etc/passwd'), null);
  assert.equal(cleanPath('a/../../b'), null);
  assert.equal(cleanPath('/docs/./x.md'), 'docs/x.md');
});

test('wiki: pages from README, docs and folder READMEs', () => {
  const pages = repoPages([
    { kind: 'md', path: 'README.md' },
    { kind: 'md', path: 'docs/01-setup.md' },
    { kind: 'md', path: 'server/README.md' },
    { kind: 'md', path: 'CHANGELOG.md' },
    { kind: 'md', path: 'src/notes/random.md' },
    { kind: 'pdf', path: 'docs/a.pdf' },
  ]);
  assert.deepEqual(pages.map((p) => `${p.section}:${p.title}`), ['home:Home', 'docs:setup', 'readmes:server (README)']);
  assert.equal(titleFor('docs/getting_started.md'), 'getting started');
});

test('chat search keeps the newest prompts and replies, redacted', () => {
  const msgs = extractMessages([
    { type: 'prompt', text: 'old question' },
    { type: 'tool', role: 'assistant', tool: 'Bash' },
    { type: 'text', role: 'assistant', text: 'token=ghp_abcdefghijklmnopqrstuvwxyz0123' },
    { type: 'prompt', text: 'x'.repeat(30) },
  ], 40);
  assert.equal(msgs.length, 2);
  assert.match(msgs[0].text, /\[redacted\]/);
  assert.equal(msgs[0].role, 'agent');
});

// A fake GitHub: one repo with a README (linking an image), a doc and a PDF.
function fakeGitHub() {
  const files = {
    [SHA(1)]: Buffer.from('# Ops\n\nSee the [guide](docs/guide.md).\n\n![logo](img/logo.png)\n\nWe chose the **loot table** format.'),
    [SHA(2)]: Buffer.from('# Guide\n\n## Install\n\nRun it.'),
    [SHA(3)]: Buffer.from('%PDF-1.4 fake'),
  };
  const calls = { tree: 0, blob: 0, contents: 0 };
  return {
    calls,
    rate: {},
    async get(url, { allow = [] } = {}) {
      if (url.startsWith('/repos/me/app/git/trees/main')) {
        calls.tree += 1;
        return { status: 200, data: { sha: 'tree1', truncated: false, tree: [
          { type: 'blob', path: 'README.md', sha: SHA(1), size: files[SHA(1)].length },
          { type: 'blob', path: 'docs/guide.md', sha: SHA(2), size: files[SHA(2)].length },
          { type: 'blob', path: 'docs/manual.pdf', sha: SHA(3), size: files[SHA(3)].length },
        ] } };
      }
      if (allow.includes(404)) return { status: 404, data: null };
      throw new Error(`unexpected ${url}`);
    },
    async raw(url) {
      const m = url.match(/git\/blobs\/([a-f0-9]+)$/);
      if (m) { calls.blob += 1; return files[m[1]]; }
      if (url.startsWith('/repos/me/app/contents/img/logo.png?ref=main')) { calls.contents += 1; return Buffer.from('PNG'); }
      throw Object.assign(new Error('404'), { status: 404 });
    },
  };
}

// Fake git: "clones" a wiki with two pages and an image.
function fakeExec(log = []) {
  return async (cmd, args) => {
    log.push(args.join(' '));
    if (args[0] === '--version') return { stdout: 'git version 2' };
    if (args[0] === 'clone') {
      const dir = args[args.length - 1];
      if (args.includes('https://github.com/me/empty.wiki.git')) throw Object.assign(new Error('fail'), { stderr: 'remote: Repository not found.' });
      await fs.mkdir(path.join(dir, '.git'), { recursive: true });
      await fs.mkdir(path.join(dir, 'images'), { recursive: true });
      await fs.writeFile(path.join(dir, 'Home.md'), '# Welcome\n\nGo to [[Build Steps]].');
      await fs.writeFile(path.join(dir, 'Build-Steps.md'), 'Install the **dust sink** first.');
      await fs.writeFile(path.join(dir, 'images', 'a.png'), 'PNG');
      return { stdout: '' };
    }
    return { stdout: '' };
  };
}

async function makeKnowledge() {
  const dir = await tmp();
  const store = new Store(dir);
  await store.init();
  const claudeDir = path.join(dir, 'claude');
  await fs.mkdir(path.join(claudeDir, 'projects', '-Users-me-code-my-game'), { recursive: true });
  await fs.copyFile(fixture('claude-session.jsonl'), path.join(claudeDir, 'projects', '-Users-me-code-my-game', 's1.jsonl'));
  const config = {
    dataDir: dir,
    github: { token: 't', apiUrl: 'https://api.github.com' },
    agents: { configFile: path.join(dir, 'none.json'), claudeDir, geminiDir: '', geminiDefaultDir: '', ollamaUrl: '' },
    docs: { refreshSeconds: 900, fetchPerRun: 100, maxMarkdownBytes: 1 << 20, maxIndexChars: 100000, maxPdfMb: 5, maxFilesPerRepo: 100, cacheMb: 100, includeArchived: false },
    wiki: { enabled: true, refreshHours: 6, intervalSeconds: 600, syncPerRun: 5 },
    search: { chatDays: 3650, chatTailBytes: 1 << 20, chatMaxChars: 48000, chatMaxSessions: 100, chatParsePerRun: 10, chatRefreshSeconds: 300 },
  };
  const gh = fakeGitHub();
  const execLog = [];
  const repos = [
    { fullName: 'me/app', defaultBranch: 'main', pushedAt: '2026-12-01T00:00:00Z', url: 'https://github.com/me/app', private: true, errors: [] },
    { fullName: 'me/empty', defaultBranch: 'main', pushedAt: '2026-12-01T00:00:00Z', url: 'https://github.com/me/empty', errors: [] },
  ];
  const k = createKnowledge(config, store, { getRepos: () => repos, client: gh, exec: fakeExec(execLog), log: { warn() {} } });
  await k.ready;
  for (const c of k.collectors) await c.run();
  return { k, gh, execLog, store, config, repos };
}

test('docs index, Markdown, PDFs, images and the wiki end to end', async () => {
  const { k, gh, execLog, config, repos } = await makeKnowledge();

  const o = k.docs.overview();
  assert.deepEqual(o.totals, { markdown: 2, pdfs: 1, repos: 1, updatedAt: o.totals.updatedAt });
  assert.equal(gh.calls.blob, 2); // Markdown fetched up front, the PDF on demand
  const doc = await k.docs.markdown('me/app', 'README.md');
  assert.match(doc.markdown, /loot table/);
  assert.equal(doc.url, 'https://github.com/me/app/blob/main/README.md');
  assert.equal(await k.docs.markdown('me/app', '../secret.md'), null);
  assert.equal(await k.docs.markdown('other/repo', 'README.md'), null);
  const pdf = await k.docs.raw('me/app', 'docs/manual.pdf');
  assert.equal(pdf.type, 'application/pdf');
  await k.docs.raw('me/app', 'docs/manual.pdf');
  assert.equal(gh.calls.blob, 3); // cached after the first open
  const img = await k.docs.raw('me/app', 'img/logo.png');
  assert.equal(img.type, 'image/png');
  assert.equal(await k.docs.raw('me/app', 'src/app.js'), null);

  // Unchanged pushed_at: no new tree call.
  await k.docs.collector.run();
  assert.equal(gh.calls.tree, 1);
  repos[0].pushedAt = '2026-12-02T00:00:00Z';
  await k.docs.collector.run();
  assert.equal(gh.calls.tree, 2);

  // Wiki: README home + docs page + 2 GitHub wiki pages; empty wiki is skipped.
  const w = k.wiki.repo('me/app');
  assert.deepEqual(w.pages.map((p) => p.id), ['repo:README.md', 'repo:docs/guide.md', 'wiki:Home.md', 'wiki:Build-Steps.md']);
  assert.equal(w.pages.filter((p) => p.section === 'wiki').length, 2);
  assert.equal(w.pages.find((p) => p.section === 'wiki').title, 'Home');
  assert.equal(k.wiki.repo('me/empty'), null);
  assert.ok(execLog.some((l) => l.includes('clone --depth 1 --quiet https://github.com/me/app.wiki.git')));
  assert.ok(!execLog.some((l) => l.includes('x-access-token')), 'token never on the command line');
  const page = await k.wiki.page('me/app', 'wiki:Build-Steps.md');
  assert.match(page.markdown, /dust sink/);
  assert.equal(page.url, 'https://github.com/me/app/wiki/Build-Steps');
  assert.equal(await k.wiki.page('me/app', 'wiki:../../etc/passwd'), null);
  assert.equal((await k.wiki.raw('me/app', 'images/a.png')).type, 'image/png');
  assert.equal(await k.wiki.raw('me/app', '../../decisions.json'), null);
  assert.deepEqual(k.wiki.totals(), { pages: 4, repos: 1, wikis: 1 });

  // Search across everything.
  await k.decisions.record({ id: 'c_9', status: 'answered', text: 'Which loot table format?', answer: 'CSV', agentName: 'Claude Code', project: 'app', resolvedAt: new Date().toISOString() });
  const r = k.search('loot table');
  assert.equal(r.decisions[0].id, 'c_9');
  assert.equal(r.docs[0].path, 'README.md');
  assert.equal(k.search('dust sink').wiki[0].id, 'wiki:Build-Steps.md');
  const chats = k.search('stackable inventory').chats;
  assert.equal(chats.length, 1);
  assert.equal(chats[0].project, 'my-game');
  const chat = k.chats.get(chats[0].key);
  assert.equal(chat.messages[0].role, 'user');
  assert.equal(k.search('stackable', 'docs').chats.length, 0);

  const s = k.summary();
  assert.equal(s.docs.markdown, 2);
  assert.equal(s.wiki.pages, 4);
  assert.equal(s.chats.sessions, 1);
  assert.ok(config);
});

test('knowledge HTTP routes', async () => {
  const { k } = await makeKnowledge();
  const auth = createAuth({ password: '', secret: 's', sessionDays: 1 });
  const scheduler = { collectors: new Map(), snapshot: () => ({}), async run() {} };
  const server = createApp({ config: { title: 'T', trustProxy: true }, scheduler, auth, knowledge: k });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const state = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state.knowledge.docs.pdfs, 1);

    const pdf = await fetch(`${base}/api/docs/raw?repo=me/app&path=docs/manual.pdf`);
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(pdf.headers.get('x-frame-options'), 'SAMEORIGIN');
    const img = await fetch(`${base}/api/docs/raw?repo=me/app&path=img/logo.png`);
    assert.match(img.headers.get('content-security-policy'), /sandbox/);
    assert.equal(img.headers.get('x-frame-options'), 'DENY');
    assert.equal((await fetch(`${base}/api/docs/raw?repo=me/app&path=../x.png`)).status, 404);

    const file = await (await fetch(`${base}/api/docs/file?repo=me/app&path=docs/guide.md`)).json();
    assert.match(file.markdown, /Install/);
    assert.equal((await fetch(`${base}/api/docs/files?repo=me/app`)).status, 200);
    assert.equal((await fetch(`${base}/api/wiki/page?repo=me/app&id=${encodeURIComponent('wiki:Home.md')}`)).status, 200);
    assert.equal((await fetch(`${base}/api/search`)).status, 400);
    const r = await (await fetch(`${base}/api/search?q=guide&scope=docs`)).json();
    assert.ok(r.docs.length >= 1);

    const add = await fetch(`${base}/api/decisions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'Q', answer: 'A' }) });
    assert.equal(add.status, 200);
    const form = await fetch(`${base}/api/decisions`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'question=Q&answer=A' });
    assert.equal(form.status, 415);
    const list = await (await fetch(`${base}/api/decisions`)).json();
    assert.equal(list.total, 1);
    assert.equal((await fetch(`${base}/api/decisions/${list.items[0].id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
  } finally {
    server.close();
  }
});

test('markdown renderer: GFM subset, and nothing unsafe gets through', () => {
  const { html, headings } = renderMarkdown([
    '# Title', '', 'Some **bold** and `code` and ~~gone~~.', '',
    '| A | B |', '|---|--:|', '| 1 | 2 |', '',
    '- [x] done', '- [ ] todo', '  - nested', '',
    '```js', 'const a = "<b>";', '```', '',
    '> [!WARNING]', '> Careful', '',
    '<script>alert(1)</script>', '<img src="x.png" onerror="alert(1)">', '',
    '[bad](javascript:alert(1)) [ok](https://example.com) [rel](docs/a.md) [[Wiki Page]]',
    '![pic](img/p.png)',
  ].join('\n'), {
    link: (h) => ({ href: `#docs/${h}` }),
    image: (s) => `/raw/${s}`,
    wikiLink: (n) => `#wiki/${n}`,
  });
  assert.equal(headings[0].id, 'title');
  assert.match(html, /<h1 id="md-title">Title<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<del>gone<\/del>/);
  assert.match(html, /<table>/);
  assert.match(html, /class="al-right"/);
  assert.match(html, /<input type="checkbox" disabled checked>/);
  assert.match(html, /<ul><li>nested<\/li><\/ul>/);
  assert.match(html, /const a = &quot;&lt;b&gt;&quot;;/);
  assert.match(html, /md-alert warning/);
  assert.doesNotMatch(html, /<script/);
  assert.doesNotMatch(html, /onerror/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /<img src="\/raw\/x.png" alt="" loading="lazy">/);
  assert.match(html, /href="https:\/\/example.com" target="_blank"/);
  assert.match(html, /href="#docs\/docs\/a.md"/);
  assert.match(html, /href="#wiki\/Wiki Page"/);
  assert.match(html, /<img src="\/raw\/img\/p.png" alt="pic"/);
});
