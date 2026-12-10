// Racky notebooks as a docs source, read-only.
//
// Racky (a self-hosted notebook app) keeps every note as Markdown and has a
// REST API with read-only tokens. Each notebook shows up in Docs, the Live
// Wiki and search as `racky/<notebook-slug>`, its notes as `<slug>.md`, with
// sub-pages under their parent's folder (`parent/child.md`).
//
//  - One list call per notebook per run (excerpts only, 200 notes a page).
//  - A note's Markdown is fetched only when its version changed, and kept in
//    /data/racky-cache/<sha1 of id and version>.
//  - End-to-end encrypted notebooks and notes are skipped: the server can't
//    read them, and neither should we.
//  - Only GET requests are ever made, so a `read` token is enough.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { mdToText, parseQuery, scoreDoc, topN } from './search.mjs';

const INDEX = 'racky-index';
export const PREFIX = 'racky';
const CIPHER = /^racky-e2e:/;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'image/avif']);

export class RackyClient {
  constructor({ url, token, fetchImpl = globalThis.fetch, timeoutMs = 20_000 }) {
    this.base = String(url || '').replace(/\/+$/, '');
    this.token = token;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async #req(p, { maxBytes } = {}) {
    const res = await this.fetch(`${this.base}${p}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'ops-console', 'X-Racky-Source': 'api', Authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = text.slice(0, 200);
      try { msg = JSON.parse(text).message || msg; } catch { /* plain text */ }
      const err = new Error(`Racky ${res.status}: ${msg}`);
      err.status = res.status;
      throw err;
    }
    if (maxBytes && Number(res.headers.get('content-length')) > maxBytes) throw Object.assign(new Error('file too large'), { status: 413 });
    return res;
  }

  async json(p) {
    return (await this.#req(p)).json();
  }

  async bytes(p, maxBytes) {
    const res = await this.#req(p, { maxBytes });
    const body = Buffer.from(await res.arrayBuffer());
    if (maxBytes && body.length > maxBytes) throw Object.assign(new Error('file too large'), { status: 413 });
    return { body, type: (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() };
  }

  notebooks() {
    return this.json('/api/notebooks').then((d) => d.notebooks || []);
  }

  // Every live note in a notebook, without content.
  async notes(notebookId, maxPages = 50) {
    const out = [];
    let before = '';
    for (let page = 0; page < maxPages; page += 1) {
      const d = await this.json(`/api/notes?notebook=${encodeURIComponent(notebookId)}&limit=200${before ? `&before=${encodeURIComponent(before)}` : ''}`);
      out.push(...(d.notes || []));
      if (!d.nextCursor) break;
      before = d.nextCursor;
    }
    return out;
  }

  note(id) {
    return this.json(`/api/notes/${encodeURIComponent(id)}`);
  }
}

const safeSeg = (s) => String(s || '').toLowerCase().replace(/[^\w.-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 80);

// Paths from the parent chain: parent pages become folders. Notes whose
// parent is missing (trashed, or in another notebook) sit at the top.
export function notePaths(notes) {
  const byId = new Map(notes.map((n) => [n.id, n]));
  const seg = new Map(notes.map((n) => [n.id, safeSeg(n.slug) || safeSeg(n.id) || 'page']));
  const out = new Map();
  const taken = new Set();
  const sorted = [...notes].sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity) || String(a.title).localeCompare(String(b.title)));
  for (const n of sorted) {
    const parts = [seg.get(n.id)];
    const seen = new Set([n.id]);
    for (let p = byId.get(n.parentId); p && !seen.has(p.id) && parts.length < 8; p = byId.get(p.parentId)) {
      seen.add(p.id);
      parts.unshift(seg.get(p.id));
    }
    let base = parts.join('/');
    if (taken.has(base)) base = `${base}-${safeSeg(n.id).slice(0, 8)}`;
    taken.add(base);
    out.set(n.id, `${base}.md`);
  }
  return out;
}

export function createRacky(config, store, { client = null, log = console } = {}) {
  const cfg = config.racky || {};
  const enabled = Boolean(cfg.url && cfg.token);
  const rk = enabled ? client || new RackyClient({ url: cfg.url, token: cfg.token }) : null;
  const web = String(cfg.publicUrl || cfg.url || '').replace(/\/+$/, '');
  const maxMd = config.docs.maxMarkdownBytes;
  const cacheDir = path.join(config.dataDir, 'racky-cache');
  let index = { notebooks: {} }; // `racky/<slug>` -> { fullName, id, slug, title, url, updatedAt, files: [...] }
  const texts = new Map(); // `${fullName}:${path}` -> plain text
  let lastStats = null;

  const loaded = store.read(INDEX, { notebooks: {} }).then(async (v) => {
    index = v?.notebooks ? v : { notebooks: {} };
    await fs.mkdir(cacheDir, { recursive: true }).catch(() => {});
    await loadTexts();
  });

  const keyOf = (f) => crypto.createHash('sha1').update(`${f.id}\0${f.version}`).digest('hex');
  const cacheFile = (key) => path.join(cacheDir, key);
  const readCache = (key) => fs.readFile(cacheFile(key)).catch(() => null);
  async function putCache(key, buf) {
    const tmp = `${cacheFile(key)}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, cacheFile(key));
  }

  async function loadTexts() {
    texts.clear();
    for (const nb of Object.values(index.notebooks)) {
      for (const f of nb.files || []) {
        const buf = await readCache(keyOf(f));
        if (buf) texts.set(`${nb.fullName}:${f.path}`, mdToText(buf.toString('utf8')).slice(0, config.docs.maxIndexChars));
      }
    }
  }

  async function content(f) {
    const key = keyOf(f);
    const hit = await readCache(key);
    if (hit) return hit;
    const n = await rk.note(f.id);
    const md = typeof n.content === 'string' ? n.content : '';
    if (CIPHER.test(md)) throw new Error('encrypted');
    const buf = Buffer.from(md, 'utf8');
    if (buf.length > maxMd) throw Object.assign(new Error('note too large'), { status: 413 });
    await putCache(key, buf);
    return buf;
  }

  const wanted = (nb) => !cfg.notebooks?.length || cfg.notebooks.includes(nb.slug) || cfg.notebooks.includes(nb.id);

  async function run() {
    await loaded;
    if (!enabled) return { configured: false, totals: totals() };
    const all = await rk.notebooks();
    const next = {};
    const errors = [];
    let skipped = 0;
    for (const nb of all) {
      if (nb.deletedAt || !wanted(nb)) continue;
      if (nb.encryption) {
        skipped += 1;
        continue;
      }
      const fullName = `${PREFIX}/${safeSeg(nb.slug) || safeSeg(nb.id)}`;
      try {
        const notes = (await rk.notes(nb.id)).filter((n) => !n.deletedAt && !CIPHER.test(n.title || '') && !CIPHER.test(n.excerpt ?? n.content ?? ''));
        const paths = notePaths(notes);
        const files = notes
          .map((n) => ({
            id: n.id,
            path: paths.get(n.id),
            title: n.title || n.slug || 'Untitled',
            version: n.version,
            kind: 'md',
            noteKind: n.kind,
            size: 0,
            updatedAt: n.updatedAt,
            parentId: n.parentId || null,
            position: n.position ?? null,
          }))
          .sort((a, b) => a.path.localeCompare(b.path))
          .slice(0, config.docs.maxFilesPerRepo);
        const prev = new Map((index.notebooks[fullName]?.files || []).map((f) => [f.id, f]));
        for (const f of files) {
          const p = prev.get(f.id);
          if (p && p.version === f.version) f.size = p.size;
        }
        next[fullName] = {
          fullName,
          id: nb.id,
          slug: nb.slug,
          title: nb.title || nb.slug,
          description: nb.description || '',
          url: web ? `${web}/nb/${encodeURIComponent(nb.slug)}` : null,
          updatedAt: files.reduce((m, f) => (f.updatedAt > m ? f.updatedAt : m), nb.updatedAt || ''),
          files,
          fetchedAt: new Date().toISOString(),
        };
      } catch (err) {
        errors.push(`${nb.slug}: ${err.message}`);
        next[fullName] = index.notebooks[fullName] ? { ...index.notebooks[fullName], error: err.message } : { fullName, id: nb.id, slug: nb.slug, title: nb.title, files: [], error: err.message };
      }
    }
    index = { notebooks: next, updatedAt: new Date().toISOString() };

    // Download changed notes within the shared per-run budget.
    let budget = config.docs.fetchPerRun;
    let pending = 0;
    for (const nb of Object.values(index.notebooks)) {
      for (const f of nb.files) {
        if (texts.has(`${nb.fullName}:${f.path}`) && (await readCache(keyOf(f)))) continue;
        if (budget <= 0) {
          pending += 1;
          continue;
        }
        budget -= 1;
        try {
          f.size = (await content(f)).length;
          delete f.error;
        } catch (err) {
          f.error = err.message;
        }
      }
    }
    await store.write(INDEX, index);
    await loadTexts();
    await prune().catch((err) => log.warn?.(`[racky] prune: ${err.message}`));
    lastStats = { pending, skipped, errors: errors.slice(0, 10) };
    return { configured: true, totals: totals(), ...lastStats };
  }

  // Drops cached versions no note points to any more.
  async function prune() {
    const keep = new Set();
    for (const nb of Object.values(index.notebooks)) for (const f of nb.files || []) keep.add(keyOf(f));
    for (const n of await fs.readdir(cacheDir).catch(() => [])) {
      if (n.startsWith('att-')) continue;
      if (!keep.has(n)) await fs.rm(path.join(cacheDir, n), { force: true });
    }
  }

  function totals() {
    let pages = 0;
    let notebooks = 0;
    for (const nb of Object.values(index.notebooks)) {
      pages += nb.files?.length || 0;
      if (nb.files?.length) notebooks += 1;
    }
    return { pages, notebooks };
  }

  // Entries shaped like the GitHub ones in the Docs overview.
  function overviewRepos() {
    return Object.values(index.notebooks).map((nb) => ({
      fullName: nb.fullName,
      source: 'racky',
      title: nb.title,
      url: nb.url,
      private: false,
      branch: null,
      pushedAt: nb.updatedAt || null,
      markdown: nb.files?.length || 0,
      pdfs: 0,
      truncated: false,
      error: nb.error || null,
    }));
  }

  const nbOf = (fullName) => (typeof fullName === 'string' ? index.notebooks[fullName] || null : null);
  const has = (fullName) => Boolean(nbOf(fullName));
  const noteUrl = (f) => (web ? `${web}/n/${encodeURIComponent(f.id)}` : null);

  function files(fullName) {
    const nb = nbOf(fullName);
    if (!nb) return null;
    return {
      fullName,
      source: 'racky',
      title: nb.title,
      url: nb.url,
      branch: null,
      truncated: false,
      files: nb.files.map((f) => ({ path: f.path, size: f.size, kind: 'md', title: f.title, id: f.id, updatedAt: f.updatedAt })),
    };
  }

  async function markdown(fullName, p) {
    await loaded;
    const nb = nbOf(fullName);
    const f = nb?.files.find((x) => x.path === p);
    if (!f || !enabled) return null;
    const buf = await content(f);
    return { repo: fullName, path: f.path, title: f.title, id: f.id, source: 'racky', branch: null, url: noteUrl(f), updatedAt: f.updatedAt, markdown: buf.toString('utf8') };
  }

  // Images in notes are Racky attachments (`/api/attachments/<id>`). They
  // need the token, so they come through here, and only when they are images.
  async function raw(fullName, p) {
    await loaded;
    const m = /^api\/attachments\/([A-Za-z0-9_-]{4,64})$/.exec(p || '');
    if (!m || !has(fullName) || !enabled) return null;
    const key = `att-${m[1]}`;
    let hit = await readCache(key);
    let type = hit ? (await readCache(`${key}.type`))?.toString('utf8') : null;
    if (!hit || !type) {
      let r;
      try {
        r = await rk.bytes(`/api/attachments/${m[1]}`, 20 * 1024 * 1024);
      } catch (err) {
        if (err.status === 404 || err.status === 403) return null;
        throw err;
      }
      if (!IMAGE_TYPES.has(r.type)) return null;
      await putCache(key, r.body);
      await putCache(`${key}.type`, Buffer.from(r.type));
      hit = r.body;
      type = r.type;
    }
    if (!IMAGE_TYPES.has(type)) return null;
    return { body: hit, type, name: `${m[1]}.${type.split('/')[1].replace('svg+xml', 'svg')}` };
  }

  function search(q, limit = 20) {
    const terms = parseQuery(q);
    const out = [];
    for (const nb of Object.values(index.notebooks)) {
      for (const f of nb.files || []) {
        const s = scoreDoc(terms, { title: f.title, text: texts.get(`${nb.fullName}:${f.path}`) || '', extra: `${nb.title} ${f.path}` });
        if (s) out.push({ ...s, ts: f.updatedAt, repo: nb.fullName, path: f.path, title: f.title, kind: 'md', source: 'racky' });
      }
    }
    return topN(out, limit);
  }

  return {
    ready: loaded,
    enabled,
    collector: {
      id: 'racky',
      intervalSeconds: cfg.refreshSeconds || 600,
      run,
      summarize: (d) => (d ? { ...d, totals: totals() } : { totals: totals() }),
    },
    has,
    overviewRepos,
    files,
    markdown,
    raw,
    search,
    totals,
    pending: () => lastStats?.pending || 0,
    repoFiles: (fullName) => {
      const nb = nbOf(fullName);
      return nb ? { ...nb, source: 'racky' } : null;
    },
  };
}
