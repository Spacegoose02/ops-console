// Live Wiki: one browsable wiki per repo, built from
//   - the README at the root (the wiki's home page),
//   - everything under docs/ (or doc/, wiki/), and READMEs in sub-folders,
//   - the repo's GitHub wiki, when it has one.
// Repo files come from the Docs index (same cache). GitHub wikis have no REST
// API, so they are shallow-cloned with git into /data/wikis/<owner>__<repo>,
// read-only, using the same token, and refreshed every WIKI_REFRESH_HOURS.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { mdToText, parseQuery, scoreDoc, topN } from './search.mjs';
import { IMG_TYPES, cleanPath } from './docs.mjs';

const STATE = 'wiki-state';
const DOC_DIRS = /^(docs?|wiki|documentation)\//i;
const README = /(^|\/)readme\.(md|markdown|mdx)$/i;

export function repoPages(files = []) {
  const pages = [];
  for (const f of files) {
    if (f.kind !== 'md') continue;
    let section = null;
    if (/^readme\.(md|markdown|mdx)$/i.test(f.path)) section = 'home';
    else if (DOC_DIRS.test(f.path)) section = 'docs';
    else if (README.test(f.path)) section = 'readmes';
    else if (/^[^/]+\.(md|markdown|mdx)$/i.test(f.path) && !/^(changelog|license|code_of_conduct|security|contributing)\b/i.test(f.path)) section = 'docs';
    if (!section) continue;
    pages.push({ id: `repo:${f.path}`, path: f.path, section, title: titleFor(f.path) });
  }
  const order = { home: 0, docs: 1, readmes: 2 };
  return pages.sort((a, b) => order[a.section] - order[b.section] || a.path.localeCompare(b.path));
}

// A Racky notebook's pages, in the notebook's own order (sub-pages after their
// parent). A note called Home, Index or README is the wiki's home page.
export function notebookPages(files = []) {
  const kids = new Map();
  for (const f of files) {
    const k = f.parentId && files.some((x) => x.id === f.parentId) ? f.parentId : null;
    if (!kids.has(k)) kids.set(k, []);
    kids.get(k).push(f);
  }
  const order = (a, b) => (a.position ?? Infinity) - (b.position ?? Infinity) || String(a.title).localeCompare(String(b.title));
  const out = [];
  const walk = (parent, depth) => {
    for (const f of (kids.get(parent) || []).sort(order)) {
      const home = depth === 0 && /^(home|index|readme)$/i.test(String(f.title).trim());
      out.push({ id: `repo:${f.path}`, path: f.path, section: home ? 'home' : 'notebook', title: f.title, depth, noteId: f.id, updatedAt: f.updatedAt });
      if (depth < 8) walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out.sort((a, b) => (a.section === 'home' ? 0 : 1) - (b.section === 'home' ? 0 : 1));
}

export function titleFor(p) {
  const base = path.posix.basename(p).replace(/\.(md|markdown|mdx)$/i, '');
  if (/^readme$/i.test(base)) {
    const dir = path.posix.dirname(p);
    return dir === '.' ? 'Home' : `${dir.split('/').pop()} (README)`;
  }
  return base.replace(/[-_]+/g, ' ').replace(/^\d+[\s.]+/, '').trim() || base;
}

const dirName = (fullName) => fullName.replace('/', '__');

export function createWiki(config, store, { docs, getRepos = () => [], exec = execFileP, log = console } = {}) {
  const cfg = config.wiki;
  const root = path.join(config.dataDir, 'wikis');
  let state = { repos: {} }; // fullName -> { checkedAt, ok, pages: [{file, title, mtime}], error }
  const texts = new Map(); // `${repo}:${file}` -> text
  let gitOk = null;

  const loaded = store.read(STATE, { repos: {} }).then(async (v) => {
    state = v?.repos ? v : { repos: {} };
    await loadTexts();
  });

  async function loadTexts() {
    texts.clear();
    for (const [full, w] of Object.entries(state.repos)) {
      for (const p of w.pages || []) {
        const body = await fs.readFile(path.join(root, dirName(full), p.file), 'utf8').catch(() => '');
        if (body) texts.set(`${full}:${p.file}`, mdToText(body).slice(0, config.docs.maxIndexChars));
      }
    }
  }

  async function hasGit() {
    if (gitOk === null) gitOk = await exec('git', ['--version']).then(() => true, () => false);
    return gitOk;
  }

  // The token goes in through git's environment config, never the URL or argv.
  function gitEnv() {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', HOME: root };
    if (config.github.token) {
      const basic = Buffer.from(`x-access-token:${config.github.token}`).toString('base64');
      Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` });
    }
    return env;
  }

  function webBase() {
    const api = config.github.apiUrl;
    if (api === 'https://api.github.com') return 'https://github.com';
    return api.replace(/\/api\/v3$/, '');
  }

  async function syncOne(full) {
    const dir = path.join(root, dirName(full));
    const url = `${webBase()}/${full}.wiki.git`;
    const env = gitEnv();
    const exists = await fs.stat(path.join(dir, '.git')).then(() => true, () => false);
    if (exists) {
      await exec('git', ['-C', dir, 'fetch', '--depth', '1', '--quiet', 'origin'], { env });
      await exec('git', ['-C', dir, 'reset', '--hard', '--quiet', 'FETCH_HEAD'], { env });
    } else {
      await fs.rm(dir, { recursive: true, force: true });
      await exec('git', ['clone', '--depth', '1', '--quiet', url, dir], { env });
    }
    const pages = [];
    async function walk(rel) {
      const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true });
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(r);
        else if (/\.(md|markdown)$/i.test(e.name)) {
          const st = await fs.stat(path.join(dir, r));
          pages.push({ file: r, title: e.name.replace(/\.(md|markdown)$/i, '').replace(/-/g, ' '), mtime: st.mtime.toISOString() });
        }
      }
    }
    await walk('');
    pages.sort((a, b) => (a.title === 'Home' ? -1 : b.title === 'Home' ? 1 : a.title.localeCompare(b.title)));
    return pages;
  }

  async function run() {
    await loaded;
    await fs.mkdir(root, { recursive: true });
    if (!cfg.enabled) return { git: false, message: 'GitHub wikis off (WIKI_GIT=false)', totals: totals() };
    if (!(await hasGit())) return { git: false, message: 'git is not installed in the image, so GitHub wikis are skipped', totals: totals() };
    const repos = getRepos().filter((r) => r.fullName && (config.docs.includeArchived || !r.archived));
    const now = Date.now();
    let synced = 0;
    for (const r of repos) {
      const w = state.repos[r.fullName];
      // Repos without a wiki are retried daily; real wikis every refreshHours.
      const every = (w?.ok ? cfg.refreshHours : 24) * 3600_000;
      if (w && now - Date.parse(w.checkedAt) < every) continue;
      if (synced >= cfg.syncPerRun) break;
      synced += 1;
      try {
        state.repos[r.fullName] = { ok: true, checkedAt: new Date().toISOString(), pages: await syncOne(r.fullName) };
      } catch (err) {
        await fs.rm(path.join(root, dirName(r.fullName)), { recursive: true, force: true }).catch(() => {});
        const msg = /not found|does not exist|404/i.test(String(err.stderr || err.message)) ? 'no wiki' : String(err.stderr || err.message).split('\n')[0].slice(0, 200);
        if (msg !== 'no wiki') log.warn?.(`[wiki] ${r.fullName}: ${msg}`);
        state.repos[r.fullName] = { ok: false, checkedAt: new Date().toISOString(), pages: [], error: msg };
      }
    }
    // Forget repos that are gone.
    const live = new Set(repos.map((r) => r.fullName));
    for (const k of Object.keys(state.repos)) {
      if (!live.has(k)) {
        delete state.repos[k];
        await fs.rm(path.join(root, dirName(k)), { recursive: true, force: true }).catch(() => {});
      }
    }
    await store.write(STATE, state);
    await loadTexts();
    return { git: true, synced, totals: totals() };
  }

  function wikiPages(full) {
    return state.repos[full]?.pages || [];
  }

  function pagesFor(full) {
    const r = docs.repoFiles(full);
    if (r?.source === 'racky') return notebookPages(r.files);
    const fromRepo = r ? repoPages(r.files) : [];
    const fromWiki = wikiPages(full).map((p) => ({ id: `wiki:${p.file}`, path: p.file, section: 'wiki', title: p.title, updatedAt: p.mtime }));
    return [...fromRepo, ...fromWiki];
  }

  function totals() {
    let pages = 0;
    let repos = 0;
    let wikis = 0;
    const names = new Set([...Object.keys(state.repos), ...docs.overview().repos.map((r) => r.fullName)]);
    for (const full of names) {
      const n = pagesFor(full).length;
      pages += n;
      if (n) repos += 1;
      if (wikiPages(full).length) wikis += 1;
    }
    return { pages, repos, wikis };
  }

  function overview() {
    const names = new Set([...Object.keys(state.repos), ...docs.overview().repos.map((r) => r.fullName)]);
    const repos = [...names]
      .map((full) => {
        const pages = pagesFor(full);
        const src = docs.repoFiles(full);
        return {
          fullName: full,
          source: src?.source || 'github',
          title: src?.source ? src.title : null,
          pages: pages.length,
          docs: pages.filter((p) => p.section !== 'wiki').length,
          wiki: pages.filter((p) => p.section === 'wiki').length,
          hasHome: pages.some((p) => p.section === 'home'),
        };
      })
      .filter((r) => r.pages)
      .sort((a, b) => b.pages - a.pages || a.fullName.localeCompare(b.fullName));
    return { repos, totals: totals(), git: gitOk };
  }

  function repo(full) {
    const pages = pagesFor(full);
    if (!pages.length) return null;
    const src = docs.repoFiles(full);
    if (src?.source === 'racky') return { fullName: full, source: 'racky', title: src.title, url: src.url || null, pages, wikiUrl: null };
    if (src?.source === 'local') return { fullName: full, source: 'local', title: src.title, pages, wikiUrl: null };
    return { fullName: full, source: 'github', pages, wikiUrl: wikiPages(full).length ? `${webBase()}/${full}/wiki` : null };
  }

  async function page(full, id) {
    await loaded;
    if (typeof id !== 'string') return null;
    if (id.startsWith('repo:')) {
      const doc = await docs.markdown(full, id.slice(5));
      return doc ? { ...doc, id, title: doc.title || titleFor(doc.path), source: doc.source || 'repo' } : null;
    }
    if (id.startsWith('wiki:')) {
      const file = id.slice(5);
      const p = wikiPages(full).find((x) => x.file === file);
      if (!p) return null;
      const markdown = await fs.readFile(path.join(root, dirName(full), p.file), 'utf8');
      const slug = p.file.replace(/\.(md|markdown)$/i, '');
      return { repo: full, id, path: p.file, title: p.title, source: 'wiki', updatedAt: p.mtime, url: `${webBase()}/${full}/wiki/${encodeURIComponent(slug)}`, markdown };
    }
    return null;
  }

  // Images referenced by wiki pages live in the wiki clone.
  async function raw(full, p) {
    const clean = cleanPath(p);
    if (!clean || !state.repos[full]?.ok) return null;
    const type = IMG_TYPES[path.posix.extname(clean).toLowerCase()];
    if (!type) return null;
    const base = path.join(root, dirName(full));
    const file = path.join(base, clean);
    if (!file.startsWith(base + path.sep)) return null;
    const body = await fs.readFile(file).catch(() => null);
    return body ? { body, type, name: path.basename(file) } : null;
  }

  function search(q, limit = 20) {
    const terms = parseQuery(q);
    const out = [];
    for (const [full, w] of Object.entries(state.repos)) {
      for (const p of w.pages || []) {
        const s = scoreDoc(terms, { title: p.title, text: texts.get(`${full}:${p.file}`) || '', extra: full });
        if (s) out.push({ ...s, ts: p.mtime, repo: full, id: `wiki:${p.file}`, title: p.title });
      }
    }
    return topN(out, limit);
  }

  return {
    ready: loaded,
    collector: { id: 'wiki', intervalSeconds: cfg.intervalSeconds, run, summarize: (d) => ({ ...(d || {}), totals: totals() }) },
    overview,
    repo,
    page,
    raw,
    search,
    totals,
  };
}

function execFileP(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        reject(err);
      } else resolve({ stdout, stderr });
    });
  });
}
