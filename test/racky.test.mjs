import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/lib/store.mjs';
import { RackyClient, notePaths } from '../server/knowledge/racky.mjs';
import { notebookPages } from '../server/knowledge/wiki.mjs';
import { createKnowledge } from '../server/knowledge/index.mjs';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/lib/auth.mjs';
import { renderMarkdown } from '../public/markdown.js';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

// A tiny Racky server: notebooks, notes (excerpts in lists, content by id), attachments.
function fakeRacky() {
  const calls = { list: 0, note: 0, att: 0, methods: new Set(), auth: new Set() };
  const notebooks = [
    { id: 'nb1', slug: 'ops', title: 'Ops runbooks', updatedAt: '2026-12-01T00:00:00Z', encryption: null },
    { id: 'nb2', slug: 'secret', title: 'Diary', encryption: { v: 1 } },
  ];
  const notes = {
    nb1: [
      { id: 'n_home', slug: 'home', title: 'Home', version: 1, position: 0, parentId: null, updatedAt: '2026-12-01T00:00:00Z', content: '# Home\n\nSee [[Backups|the backup page]] and ![chart](/api/attachments/att1).' },
      { id: 'n_back', slug: 'backups', title: 'Backups', version: 3, position: 1, parentId: null, updatedAt: '2026-12-02T00:00:00Z', content: 'Restic runs nightly to the dust sink. [Restore](/n/n_restore_x)' },
      { id: 'n_restore_x', slug: 'restore', title: 'Restore', version: 1, position: 0, parentId: 'n_back', updatedAt: '2026-12-02T00:00:00Z', content: 'Mount the snapshot first.' },
      { id: 'n_enc', slug: 'x', title: 'racky-e2e:v1:abc', version: 1, parentId: null, updatedAt: '2026-12-02T00:00:00Z', content: 'racky-e2e:v1:zzz' },
    ],
    nb2: [{ id: 'n_s', slug: 's', title: 'racky-e2e:v1:q', version: 1, content: 'racky-e2e:v1:q' }],
  };
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
  async function fetchImpl(url, init = {}) {
    calls.methods.add(init.method || 'GET');
    calls.auth.add(init.headers?.Authorization);
    const u = new URL(url);
    if (u.pathname === '/api/notebooks') return json({ notebooks });
    if (u.pathname === '/api/notes') {
      calls.list += 1;
      const list = notes[u.searchParams.get('notebook')] || [];
      return json({ notes: list.map(({ content, ...n }) => ({ ...n, excerpt: content.slice(0, 280) })), nextCursor: null });
    }
    let m = /^\/api\/notes\/([\w-]+)$/.exec(u.pathname);
    if (m) {
      calls.note += 1;
      const n = Object.values(notes).flat().find((x) => x.id === m[1]);
      return n ? json(n) : json({ error: 'not_found' }, 404);
    }
    m = /^\/api\/attachments\/(\w+)$/.exec(u.pathname);
    if (m) {
      calls.att += 1;
      if (m[1] === 'att1') return new Response(PNG, { headers: { 'content-type': 'image/png' } });
      if (m[1] === 'zip1') return new Response('PK', { headers: { 'content-type': 'application/zip' } });
      return json({ error: 'not_found' }, 404);
    }
    return json({ error: 'not_found' }, 404);
  }
  return { fetchImpl, calls, notes };
}

async function makeKnowledge() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-racky-'));
  const store = new Store(dir);
  await store.init();
  const config = {
    dataDir: dir,
    github: { token: '', apiUrl: 'https://api.github.com' },
    agents: { configFile: path.join(dir, 'none.json'), claudeDir: '', geminiDir: '', geminiDefaultDir: '', ollamaUrl: '' },
    docs: { refreshSeconds: 900, fetchPerRun: 100, maxMarkdownBytes: 1 << 20, maxIndexChars: 100000, maxPdfMb: 5, maxFilesPerRepo: 100, cacheMb: 100, includeArchived: false },
    wiki: { enabled: false, refreshHours: 6, intervalSeconds: 600, syncPerRun: 5 },
    search: { chatDays: 30, chatTailBytes: 1 << 20, chatMaxChars: 48000, chatMaxSessions: 100, chatParsePerRun: 10, chatRefreshSeconds: 300 },
    racky: { url: 'https://notes.example', token: 'rk_read', publicUrl: 'https://notes.example.net', notebooks: [], refreshSeconds: 600 },
  };
  const fake = fakeRacky();
  const rackyClient = new RackyClient({ url: config.racky.url, token: config.racky.token, fetchImpl: fake.fetchImpl });
  const k = createKnowledge(config, store, { getRepos: () => [], rackyClient, log: { warn() {} } });
  await k.ready;
  for (const c of k.collectors) await c.run();
  return { k, fake, config, store };
}

test('notePaths: sub-pages sit in their parent folder, duplicates stay unique', () => {
  const p = notePaths([
    { id: 'a1', slug: 'Guide', title: 'Guide' },
    { id: 'b1', slug: 'setup', parentId: 'a1' },
    { id: 'c1', slug: 'deep', parentId: 'b1' },
    { id: 'd1', slug: 'orphan', parentId: 'gone' },
    { id: 'e1', slug: '../../etc' },
    { id: 'f1', slug: 'setup', parentId: 'a1' },
  ]);
  assert.equal(p.get('a1'), 'guide.md');
  assert.equal(p.get('b1'), 'guide/setup.md');
  assert.equal(p.get('c1'), 'guide/setup/deep.md');
  assert.equal(p.get('d1'), 'orphan.md');
  assert.ok(!p.get('e1').includes('..'));
  assert.notEqual(p.get('f1'), p.get('b1'));
});

test('notebookPages: Home first, then the notebook order with depth', () => {
  const pages = notebookPages([
    { id: 'b', path: 'b.md', title: 'B', position: 1 },
    { id: 'c', path: 'b/c.md', title: 'C', parentId: 'b', position: 0 },
    { id: 'a', path: 'a.md', title: 'A', position: 0 },
    { id: 'h', path: 'home.md', title: 'Home', position: 5 },
  ]);
  assert.deepEqual(pages.map((p) => [p.title, p.depth, p.section]), [['Home', 0, 'home'], ['A', 0, 'notebook'], ['B', 0, 'notebook'], ['C', 1, 'notebook']]);
});

test('Racky notebooks in Docs, Wiki and search, read-only', async () => {
  const { k, fake } = await makeKnowledge();

  // Encrypted notebook and note are left out.
  const o = k.docs.overview();
  const nb = o.repos.find((r) => r.fullName === 'racky/ops');
  assert.equal(nb.source, 'racky');
  assert.equal(nb.markdown, 3);
  assert.ok(!o.repos.some((r) => r.fullName === 'racky/secret'));
  assert.deepEqual(o.totals.racky, { pages: 3, notebooks: 1 });
  assert.equal(o.totals.markdown, 3);
  assert.equal(fake.calls.note, 3);

  const files = k.docs.files('racky/ops');
  assert.deepEqual(files.files.map((f) => f.path).sort(), ['backups.md', 'backups/restore.md', 'home.md']);
  const doc = await k.docs.markdown('racky/ops', 'backups.md');
  assert.match(doc.markdown, /dust sink/);
  assert.equal(doc.title, 'Backups');
  assert.equal(doc.url, 'https://notes.example.net/n/n_back');
  assert.equal(await k.docs.markdown('racky/ops', '../backups.md'), null);
  assert.equal(fake.calls.note, 3, 'served from the cache');

  // Unchanged versions: no note downloads; a new version: one.
  await k.racky.collector.run();
  assert.equal(fake.calls.note, 3);
  fake.notes.nb1[1].version = 4;
  fake.notes.nb1[1].content = 'Restic runs hourly now.';
  await k.racky.collector.run();
  assert.equal(fake.calls.note, 4);
  assert.match((await k.docs.markdown('racky/ops', 'backups.md')).markdown, /hourly/);

  // Images come through with the token; other attachments and paths don't.
  const img = await k.docs.raw('racky/ops', 'api/attachments/att1');
  assert.equal(img.type, 'image/png');
  await k.docs.raw('racky/ops', 'api/attachments/att1');
  assert.equal(fake.calls.att, 1);
  assert.equal(await k.docs.raw('racky/ops', 'api/attachments/zip1'), null);
  assert.equal(await k.docs.raw('racky/ops', 'api/notebooks'), null);

  // Wiki.
  const w = k.wiki.repo('racky/ops');
  assert.equal(w.source, 'racky');
  assert.equal(w.title, 'Ops runbooks');
  assert.deepEqual(w.pages.map((p) => p.title), ['Home', 'Backups', 'Restore']);
  const page = await k.wiki.page('racky/ops', 'repo:backups/restore.md');
  assert.equal(page.title, 'Restore');
  assert.equal(page.source, 'racky');

  // Search: by text and by title.
  const r = k.search('hourly');
  assert.equal(r.docs[0].repo, 'racky/ops');
  assert.equal(r.docs[0].title, 'Backups');
  assert.equal(k.search('restore').docs[0].path, 'backups/restore.md');

  // Only reads, always with the token.
  assert.deepEqual([...fake.calls.methods], ['GET']);
  assert.deepEqual([...fake.calls.auth], ['Bearer rk_read']);
});

test('Racky off when not configured', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-racky-'));
  const store = new Store(dir);
  await store.init();
  const config = {
    dataDir: dir,
    github: { token: '' },
    agents: { configFile: path.join(dir, 'none.json'), claudeDir: '', geminiDir: '', geminiDefaultDir: '', ollamaUrl: '' },
    docs: { fetchPerRun: 10, maxMarkdownBytes: 1 << 20, maxIndexChars: 1000, maxFilesPerRepo: 10, cacheMb: 50 },
    wiki: { enabled: false },
    search: { chatDays: 1, chatTailBytes: 1024, chatMaxChars: 100, chatMaxSessions: 1, chatParsePerRun: 1, chatRefreshSeconds: 60 },
    racky: { url: '', token: '' },
  };
  const k = createKnowledge(config, store, { getRepos: () => [] });
  await k.ready;
  assert.equal(k.racky.enabled, false);
  assert.ok(!k.collectors.some((c) => c.id === 'racky'));
  assert.equal(k.docs.totals().racky, undefined);
});

test('Racky routes and links', async () => {
  const { k } = await makeKnowledge();
  const auth = createAuth({ password: '', secret: 's', sessionDays: 1 });
  const scheduler = { collectors: new Map(), snapshot: () => ({}), async run() {} };
  const server = createApp({ config: { title: 'T', trustProxy: true }, scheduler, auth, knowledge: k });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const file = await (await fetch(`${base}/api/docs/file?repo=racky/ops&path=home.md`)).json();
    assert.equal(file.source, 'racky');
    const img = await fetch(`${base}/api/docs/raw?repo=racky/ops&path=${encodeURIComponent('api/attachments/att1')}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.match(img.headers.get('content-security-policy'), /sandbox/);
    const wiki = await (await fetch(`${base}/api/wiki`)).json();
    assert.ok(wiki.repos.some((r) => r.fullName === 'racky/ops' && r.source === 'racky'));
  } finally {
    server.close();
  }

  // Racky wiki links are [[Title|Label]].
  const { html } = renderMarkdown('See [[Backups|the backup page]].', { wikiTitleFirst: true, wikiLink: (n) => `#to/${n}` });
  assert.match(html, /<a href="#to\/Backups">the backup page<\/a>/);
  const gh = renderMarkdown('See [[the page|Build-Steps]].', { wikiLink: (n) => `#to/${n}` });
  assert.match(gh.html, /<a href="#to\/Build-Steps">the page<\/a>/);
});
