// Docs & PDFs: indexes Markdown and PDF files across every repo the GitHub
// collector found, through the read-only token.
//
//  - One recursive tree call per repo, and only when the repo was pushed
//    since the last look (pushed_at from the GitHub collector).
//  - File bodies are fetched by blob sha and cached in /data/docs-cache/<sha>.
//    A sha never changes for the same content, so each file is downloaded
//    once until it is edited.
//  - Markdown is fetched during indexing (for search). PDFs are fetched the
//    first time you open one.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { GitHubClient, mapLimit } from '../lib/github.mjs';
import { mdToText, parseQuery, scoreDoc, topN } from './search.mjs';

const INDEX = 'docs-index';
const MD_RE = /\.(md|markdown|mdx)$/i;
const PDF_RE = /\.pdf$/i;
export const IMG_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
};
export const DEFAULT_SKIP = ['node_modules/', 'vendor/', '.git/', 'dist/', 'build/', 'target/', '.venv/', 'venv/', 'Pods/', 'third_party/', 'bower_components/'];

export function docKind(p) {
  if (MD_RE.test(p)) return 'md';
  if (PDF_RE.test(p)) return 'pdf';
  return null;
}

// Picks the files worth indexing out of a git tree listing.
export function pickDocs(tree = [], skip = DEFAULT_SKIP) {
  const out = [];
  for (const t of tree) {
    if (t.type !== 'blob') continue;
    const kind = docKind(t.path);
    if (!kind) continue;
    const p = `/${t.path}`;
    if (skip.some((s) => p.includes(`/${s}`))) continue;
    out.push({ path: t.path, sha: t.sha, size: t.size ?? 0, kind });
  }
  // Top-level files first, then folders, alphabetically.
  const top = (p) => (p.includes('/') ? 1 : 0);
  return out.sort((a, b) => top(a.path) - top(b.path) || a.path.localeCompare(b.path));
}

const validRepo = (r) => typeof r === 'string' && /^[\w.-]+\/[\w.-]+$/.test(r);
export function cleanPath(p) {
  if (typeof p !== 'string' || !p || p.length > 1000) return null;
  const n = path.posix.normalize(p.replace(/^\/+/, ''));
  if (n.startsWith('..') || n.includes('\0') || n === '.') return null;
  return n;
}

// `racky` (optional, from racky.mjs) adds Racky notebooks as `racky/<slug>`
// entries next to the repos, and `local` (server/projects) adds local-only
// projects as `local/<name>`; every lookup for those names goes to them.
export function createDocs(config, store, { getRepos = () => [], client = null, racky = null, local = null, log = console } = {}) {
  const sources = [racky, local].filter(Boolean);
  const sourceOf = (fullName) => sources.find((s) => s.has(fullName));
  const cfg = config.docs;
  const gh = client || new GitHubClient(config.github);
  const cacheDir = path.join(config.dataDir, 'docs-cache');
  let index = { repos: {} };
  const texts = new Map(); // `${repo}:${path}` -> plain text (Markdown only)
  let lastStats = null;

  const loaded = store.read(INDEX, { repos: {} }).then(async (v) => {
    index = v && v.repos ? v : { repos: {} };
    await fs.mkdir(cacheDir, { recursive: true }).catch(() => {});
    await loadTexts();
  });

  const cacheFile = (key) => path.join(cacheDir, key);
  async function cached(key) {
    try {
      const buf = await fs.readFile(cacheFile(key));
      const now = new Date();
      fs.utimes(cacheFile(key), now, now).catch(() => {});
      return buf;
    } catch {
      return null;
    }
  }
  async function putCache(key, buf) {
    const tmp = `${cacheFile(key)}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, cacheFile(key));
  }

  async function blob(fullName, sha, maxBytes) {
    if (!/^[a-f0-9]{40,64}$/.test(sha)) throw Object.assign(new Error('bad sha'), { status: 400 });
    const hit = await cached(sha);
    if (hit) return hit;
    const buf = await gh.raw(`/repos/${fullName}/git/blobs/${sha}`, { maxBytes });
    await putCache(sha, buf);
    return buf;
  }

  async function loadTexts() {
    texts.clear();
    for (const r of Object.values(index.repos)) {
      for (const f of r.files || []) {
        if (f.kind !== 'md') continue;
        const buf = await cached(f.sha);
        if (buf) texts.set(`${r.fullName}:${f.path}`, mdToText(buf.toString('utf8')).slice(0, cfg.maxIndexChars));
      }
    }
  }

  async function indexRepo(repo, prev) {
    const branch = repo.defaultBranch;
    if (!branch) return { fullName: repo.fullName, files: [], error: 'empty repository' };
    const { status, data } = await gh.get(`/repos/${repo.fullName}/git/trees/${encodeURIComponent(branch)}?recursive=1`, { allow: [404, 409] });
    if (status !== 200 || !data) return { fullName: repo.fullName, branch, pushedAt: repo.pushedAt, files: [], fetchedAt: new Date().toISOString() };
    if (prev && prev.treeSha === data.sha) return { ...prev, pushedAt: repo.pushedAt };
    return {
      fullName: repo.fullName,
      url: repo.url,
      private: Boolean(repo.private),
      branch,
      pushedAt: repo.pushedAt,
      treeSha: data.sha,
      truncated: Boolean(data.truncated),
      files: pickDocs(data.tree, cfg.skip).slice(0, cfg.maxFilesPerRepo),
      fetchedAt: new Date().toISOString(),
    };
  }

  async function run() {
    await loaded;
    if (!config.github.token) return { configured: false, message: 'Set GITHUB_TOKEN to index docs.', totals: totals() };
    const repos = getRepos().filter((r) => r.fullName && !r.errors?.length && (cfg.includeArchived || !r.archived));
    if (!repos.length) return { configured: true, message: 'Waiting for the repo list.', totals: totals(), repos: [] };

    const next = {};
    const errors = [];
    await mapLimit(repos, 3, async (repo) => {
      const prev = index.repos[repo.fullName];
      const fresh = prev && !prev.error && prev.pushedAt === repo.pushedAt && prev.branch === repo.defaultBranch;
      if (fresh) {
        next[repo.fullName] = { ...prev, url: repo.url, private: Boolean(repo.private) };
        return;
      }
      try {
        next[repo.fullName] = await indexRepo(repo, prev);
      } catch (err) {
        errors.push(`${repo.fullName}: ${err.message}`);
        next[repo.fullName] = prev ? { ...prev, error: err.message } : { fullName: repo.fullName, files: [], error: err.message };
      }
    });
    index = { repos: next, updatedAt: new Date().toISOString() };

    // Fetch Markdown bodies we don't have yet, newest repos first, within budget.
    let budget = cfg.fetchPerRun;
    let pending = 0;
    for (const repo of repos) {
      const r = index.repos[repo.fullName];
      for (const f of r?.files || []) {
        if (f.kind !== 'md' || f.size > cfg.maxMarkdownBytes) continue;
        if (texts.has(`${r.fullName}:${f.path}`) && (await cached(f.sha))) continue;
        if (budget <= 0) {
          pending += 1;
          continue;
        }
        budget -= 1;
        try {
          await blob(r.fullName, f.sha, cfg.maxMarkdownBytes);
        } catch (err) {
          f.error = err.message;
        }
      }
    }
    await store.write(INDEX, index);
    await loadTexts();
    await prune().catch((err) => log.warn?.(`[docs] prune: ${err.message}`));
    lastStats = { pending, errors: errors.slice(0, 10) };
    return { configured: true, totals: totals(), pending, errors: lastStats.errors, rate: gh.rate };
  }

  // Keeps the cache under DOCS_CACHE_MB, dropping the least recently used.
  async function prune() {
    const limit = cfg.cacheMb * 1024 * 1024;
    const names = await fs.readdir(cacheDir).catch(() => []);
    const files = [];
    let total = 0;
    for (const n of names) {
      const st = await fs.stat(path.join(cacheDir, n)).catch(() => null);
      if (!st?.isFile()) continue;
      if (n.endsWith('.tmp') && Date.now() - st.mtimeMs > 3600_000) {
        await fs.rm(path.join(cacheDir, n), { force: true });
        continue;
      }
      total += st.size;
      files.push({ n, size: st.size, t: st.mtimeMs });
    }
    if (total <= limit) return;
    const keep = new Set();
    for (const r of Object.values(index.repos)) for (const f of r.files || []) if (f.kind === 'md') keep.add(f.sha);
    files.sort((a, b) => a.t - b.t);
    for (const f of files) {
      if (total <= limit * 0.9) break;
      if (keep.has(f.n)) continue;
      await fs.rm(path.join(cacheDir, f.n), { force: true });
      total -= f.size;
    }
  }

  function totals() {
    let markdown = 0;
    let pdfs = 0;
    let repos = 0;
    for (const r of Object.values(index.repos)) {
      const md = (r.files || []).filter((f) => f.kind === 'md').length;
      const pdf = (r.files || []).filter((f) => f.kind === 'pdf').length;
      markdown += md;
      pdfs += pdf;
      if (md + pdf) repos += 1;
    }
    const out = { markdown, pdfs, repos, updatedAt: index.updatedAt || null };
    if (racky?.enabled) {
      const t = racky.totals();
      out.markdown += t.pages;
      out.racky = t;
    }
    if (local) {
      const t = local.totals();
      out.markdown += t.pages;
      out.local = t;
    }
    return out;
  }

  function overview() {
    const repos = Object.values(index.repos)
      .map((r) => ({
        fullName: r.fullName,
        url: r.url,
        private: r.private,
        branch: r.branch,
        pushedAt: r.pushedAt,
        markdown: (r.files || []).filter((f) => f.kind === 'md').length,
        pdfs: (r.files || []).filter((f) => f.kind === 'pdf').length,
        truncated: r.truncated,
        error: r.error || null,
      }))
      .concat(sources.flatMap((s) => s.overviewRepos()))
      .sort((a, b) => b.markdown + b.pdfs - (a.markdown + a.pdfs) || a.fullName.localeCompare(b.fullName));
    return { repos, totals: totals(), pending: (lastStats?.pending || 0) + sources.reduce((n, s) => n + s.pending(), 0) };
  }

  const repoOf = (fullName) => (validRepo(fullName) ? index.repos[fullName] : null);
  const fileOf = (fullName, p) => {
    const clean = cleanPath(p);
    return clean ? repoOf(fullName)?.files?.find((f) => f.path === clean) : null;
  };

  function files(fullName) {
    const other = sourceOf(fullName);
    if (other) return other.files(fullName);
    const r = repoOf(fullName);
    if (!r) return null;
    return { fullName: r.fullName, url: r.url, branch: r.branch, truncated: r.truncated, files: r.files.map(({ path: p, size, kind }) => ({ path: p, size, kind })) };
  }

  async function markdown(fullName, p) {
    await loaded;
    const other = sourceOf(fullName);
    if (other) return other.markdown(fullName, cleanPath(p));
    const r = repoOf(fullName);
    const f = fileOf(fullName, p);
    if (!r || !f || f.kind !== 'md') return null;
    const buf = await blob(r.fullName, f.sha, cfg.maxMarkdownBytes);
    return {
      repo: r.fullName,
      path: f.path,
      branch: r.branch,
      url: r.url ? `${r.url}/blob/${encodeURIComponent(r.branch)}/${f.path.split('/').map(encodeURIComponent).join('/')}` : null,
      markdown: buf.toString('utf8'),
    };
  }

  // PDFs (by index) and images (any path in the repo, for Markdown).
  async function raw(fullName, p) {
    await loaded;
    const other = sourceOf(fullName);
    if (other) return other.raw(fullName, cleanPath(p));
    const r = repoOf(fullName);
    const clean = cleanPath(p);
    if (!r || !clean) return null;
    const f = fileOf(fullName, clean);
    if (f?.kind === 'pdf') {
      return { body: await blob(r.fullName, f.sha, cfg.maxPdfMb * 1024 * 1024), type: 'application/pdf', name: path.posix.basename(f.path) };
    }
    const type = IMG_TYPES[path.posix.extname(clean).toLowerCase()];
    if (!type) return null;
    const key = crypto.createHash('sha1').update(`${r.fullName}\0${r.treeSha}\0${clean}`).digest('hex');
    let body = await cached(key);
    if (!body) {
      const ref = encodeURIComponent(r.branch);
      body = await gh.raw(`/repos/${r.fullName}/contents/${clean.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`, { maxBytes: 20 * 1024 * 1024 });
      await putCache(key, body);
    }
    return { body, type, name: path.posix.basename(clean) };
  }

  function search(q, limit = 20) {
    const terms = parseQuery(q);
    const out = [];
    for (const r of Object.values(index.repos)) {
      for (const f of r.files || []) {
        const text = f.kind === 'md' ? texts.get(`${r.fullName}:${f.path}`) || '' : '';
        const s = scoreDoc(terms, { title: f.path, text, extra: r.fullName });
        if (s) out.push({ ...s, ts: r.pushedAt, repo: r.fullName, path: f.path, kind: f.kind });
      }
    }
    for (const s of sources) out.push(...s.search(q, limit));
    return topN(out, limit);
  }

  return {
    ready: loaded,
    collector: {
      id: 'docs',
      intervalSeconds: cfg.refreshSeconds,
      run,
      summarize: (d) => (d ? { ...d, totals: totals() } : { totals: totals() }),
    },
    overview,
    files,
    markdown,
    raw,
    search,
    totals,
    repoFiles: (fullName) => sourceOf(fullName)?.repoFiles(fullName) || repoOf(fullName),
    blob,
  };
}
