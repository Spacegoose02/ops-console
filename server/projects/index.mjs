// Local-only projects: work that isn't on GitHub, shown beside the repos.
//
// Two sources, both using the scan in bridge/ops-projects.mjs:
//   - PCs that run that script and post to /api/bridge/projects
//   - the code folder mounted at CODE_DIR (/code), scanned here
// The same project on several PCs is one entry with several copies; the copy
// that changed last is the one described. A project whose folder name
// matches a GitHub repo is dropped, because that repo has a card. (The scan
// already leaves out clones with a GitHub remote.)
import fs from 'node:fs/promises';
import { scanProjects } from '../../bridge/ops-projects.mjs';
import { redact } from '../feed/read.mjs';
import { repoKey } from '../focus/index.mjs';
import { findChecklist } from '../insights/tree.mjs';
import { parseChecklist } from '../insights/checklist.mjs';
import { PLATFORM_LABEL } from '../insights/builds.mjs';
import { mdToText, parseQuery, scoreDoc, topN } from '../knowledge/search.mjs';

const REPORTS = 'local-reports';
const SETTINGS = 'local-projects';
const SERVER = 'server';
const PREFIX = 'local';
const MAX_PROJECTS = 200;
const MAX_MACHINES = 20;
// Files saved within a couple of minutes of a build belong to it.
const BUILD_SLACK_MS = 2 * 60_000;

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const num = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
const date = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n).filter((x) => x && typeof x === 'object') : []);

/** Keeps only the known fields of a reported project, with sane sizes. */
export function cleanProject(p) {
  const name = str(p?.name, 120);
  if (!name || !repoKey(name)) return null;
  const g = p.git && typeof p.git === 'object' ? p.git : null;
  return {
    name,
    root: str(p.root, 500),
    path: str(p.path, 500),
    kind: str(p.kind, 60),
    engine: str(p.engine, 30),
    title: str(p.title, 120),
    version: str(p.version, 60),
    files: num(p.files) ?? 0,
    bytes: num(p.bytes) ?? 0,
    partial: p.partial === true,
    changedAt: date(p.changedAt),
    sourceChangedAt: date(p.sourceChangedAt),
    docsSkipped: num(p.docsSkipped) ?? 0,
    git: g && {
      branch: str(g.branch, 200),
      dirty: num(g.dirty),
      unpushed: num(g.unpushed),
      total: num(g.total),
      week: num(g.week),
      error: str(g.error, 200),
      remotes: arr(g.remotes, 10).map((r) => ({ name: str(r.name, 100), host: str(r.host, 200), repo: str(r.repo, 300) })),
      commits: arr(g.commits, 5).map((c) => ({ sha: str(c.sha, 40), date: date(c.date), message: redact(str(c.message, 140) || '') })),
    },
    builds: arr(p.builds, 20)
      .filter((b) => PLATFORM_LABEL[b.platform])
      .map((b) => ({ name: str(b.name, 200), platform: b.platform, bytes: num(b.bytes), date: date(b.date), partial: b.partial === true })),
    docs: arr(p.docs, 60)
      .map((d) => ({ path: str(d.path, 500), size: num(d.size) ?? 0, updatedAt: date(d.updatedAt), text: typeof d.text === 'string' ? redact(d.text.slice(0, 256 * 1024)) : '' }))
      .filter((d) => d.path && /\.(md|markdown|mdx)$/i.test(d.path)),
  };
}

/** The newest build per platform, and whether the source moved on since. */
export function buildStates(p) {
  const best = new Map();
  for (const b of p.builds) {
    const cur = best.get(b.platform);
    if (!cur || String(b.date) > String(cur.date)) best.set(b.platform, b);
  }
  return [...best.values()].map((b) => {
    const behind = b.date && p.sourceChangedAt ? Date.parse(p.sourceChangedAt) - Date.parse(b.date) : null;
    const state = behind == null ? 'unknown' : behind > BUILD_SLACK_MS ? 'behind' : 'current';
    return { ...b, label: PLATFORM_LABEL[b.platform], state, ageBehindMs: state === 'behind' ? behind : 0 };
  });
}

export function createProjects({ store, config, getRepos = () => [], scan = scanProjects, now = () => Date.now() }) {
  let reports = {}; // machine -> { machine, receivedAt, projects }
  let hidden = new Set();
  let writing = Promise.resolve();
  const texts = new WeakMap(); // doc -> plain text for search

  const ready = (async () => {
    reports = (await store.read(REPORTS, {})) || {};
    hidden = new Set((await store.read(SETTINGS, {}))?.hidden || []);
  })();

  function save(name, value) {
    writing = writing.catch(() => {}).then(() => store.write(name, value()));
    return writing;
  }

  async function put(machine, body) {
    const failed = new Set(arr(body.roots, 50).filter((r) => r.ok === false).map((r) => r.path));
    // A folder that couldn't be read this time keeps its last known projects.
    const kept = (reports[machine]?.projects || []).filter((p) => failed.has(p.root));
    const projects = arr(body.projects, MAX_PROJECTS).map(cleanProject).filter(Boolean);
    reports[machine] = { machine, receivedAt: new Date(now()).toISOString(), projects: [...projects, ...kept].slice(0, MAX_PROJECTS) };
    await save(REPORTS, () => reports);
  }

  async function report(body) {
    await ready;
    const machine = str(body.machine, 80);
    if (!machine || !Array.isArray(body.projects)) throw bad('machine and projects are required');
    if (machine === SERVER || machine === '__proto__') throw bad('that machine name is reserved');
    if (!Object.hasOwn(reports, machine) && Object.keys(reports).length >= MAX_MACHINES) throw bad('too many machines', 409);
    await put(machine, body);
    return { ok: true, received: reports[machine].projects.length, shown: list().filter((p) => p.copies.some((c) => c.machine === machine)).length };
  }

  /** Every local-only project, newest first. Includes hidden ones, marked. */
  function list() {
    const repos = getRepos() || [];
    const names = new Set(repos.map((r) => repoKey(r.fullName)));
    const groups = new Map();
    for (const r of Object.values(reports)) {
      for (const p of r.projects) {
        const key = repoKey(p.name);
        if (names.has(key)) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ ...p, machine: r.machine, reportedAt: r.receivedAt });
      }
    }
    return [...groups].map(([key, copies]) => {
      copies.sort((a, b) => String(b.changedAt || '').localeCompare(String(a.changedAt || '')));
      const p = copies[0];
      const file = findChecklist(p.docs.map((d) => d.path));
      const checklist = file ? { path: file, ...parseChecklist(p.docs.find((d) => d.path === file).text) } : null;
      return {
        ...p,
        key,
        fullName: `${PREFIX}/${p.name}`,
        hidden: hidden.has(key),
        builds: buildStates(p),
        checklist: checklist?.total ? checklist : null,
        copies: copies.map((c) => ({ machine: c.machine, path: c.path, changedAt: c.changedAt, reportedAt: c.reportedAt })),
      };
    }).sort((a, b) => String(b.changedAt || '').localeCompare(String(a.changedAt || '')));
  }

  const visible = () => list().filter((p) => !p.hidden);
  // Everything except the doc bodies, which Docs serves one at a time.
  const lite = ({ docs, ...p }) => ({ ...p, docs: docs.map(({ text, ...d }) => d) });

  function get(key) {
    const p = list().find((x) => x.key === repoKey(key));
    return p ? lite(p) : null;
  }

  async function hide(key, on) {
    await ready;
    const k = repoKey(key);
    if (!list().some((p) => p.key === k)) throw bad('no such project', 404);
    if (on) hidden.add(k); else hidden.delete(k);
    await save(SETTINGS, () => ({ hidden: [...hidden] }));
    return { ok: true, key: k, hidden: on };
  }

  // Compact view for /api/state.
  function summary() {
    const all = list();
    return {
      hidden: all.filter((p) => p.hidden).map((p) => ({ key: p.key, name: p.name })),
      projects: all.filter((p) => !p.hidden).map((p) => ({
        key: p.key,
        name: p.name,
        title: p.title,
        kind: p.kind,
        version: p.version,
        machine: p.machine,
        copies: p.copies.length,
        changedAt: p.changedAt,
        reportedAt: p.reportedAt,
        bytes: p.bytes,
        partial: p.partial,
        docs: p.docs.length,
        git: p.git ? { branch: p.git.branch, dirty: p.git.dirty, unpushed: p.git.unpushed, remote: p.git.remotes[0]?.host || null, week: p.git.week, last: p.git.commits[0] || null } : null,
        builds: p.builds.map((b) => ({ platform: b.platform, label: b.label, state: b.state })),
        checklist: p.checklist ? { done: p.checklist.done, total: p.checklist.total, blockers: p.checklist.blockers, percent: p.checklist.percent } : null,
      })),
    };
  }

  // ---- a source for Docs, the Wiki and search (same shape as racky.mjs) ----

  const byName = (fullName) => (typeof fullName === 'string' && fullName.startsWith(`${PREFIX}/`) ? visible().find((p) => p.fullName === fullName) || null : null);
  const docsSource = {
    enabled: true,
    has: (fullName) => Boolean(byName(fullName)),
    overviewRepos: () => visible().filter((p) => p.docs.length).map((p) => ({
      fullName: p.fullName, source: 'local', title: p.name, url: null, private: false, branch: null, pushedAt: p.changedAt, markdown: p.docs.length, pdfs: 0, truncated: p.docsSkipped > 0, error: null,
    })),
    files(fullName) {
      const p = byName(fullName);
      return p && { fullName, source: 'local', title: p.name, url: null, branch: null, truncated: p.docsSkipped > 0, files: p.docs.map((d) => ({ path: d.path, size: d.size, kind: 'md', updatedAt: d.updatedAt })) };
    },
    async markdown(fullName, docPath) {
      const d = byName(fullName)?.docs.find((x) => x.path === docPath);
      return d ? { repo: fullName, path: d.path, source: 'local', branch: null, url: null, updatedAt: d.updatedAt, markdown: d.text } : null;
    },
    raw: async () => null, // only Markdown is reported, never images
    search(q, limit = 20) {
      const terms = parseQuery(q);
      const out = [];
      for (const r of visible()) {
        for (const d of r.docs) {
          if (!texts.has(d)) texts.set(d, mdToText(d.text));
          const s = scoreDoc(terms, { title: d.path, text: texts.get(d), extra: r.name });
          if (s) out.push({ ...s, ts: d.updatedAt, repo: r.fullName, path: d.path, kind: 'md', source: 'local' });
        }
      }
      return topN(out, limit);
    },
    totals: () => {
      const withDocs = visible().filter((p) => p.docs.length);
      return { pages: withDocs.reduce((n, p) => n + p.docs.length, 0), projects: withDocs.length };
    },
    pending: () => 0,
    repoFiles: (fullName) => {
      const p = byName(fullName);
      return p && { fullName, source: 'local', title: p.name, url: null, files: p.docs.map((d) => ({ path: d.path, kind: 'md', size: d.size })) };
    },
  };

  return {
    ready,
    report,
    list: () => list().map(lite),
    get,
    hide,
    summary,
    docsSource,
    // The mounted code folder. PCs report on their own schedule instead.
    collector: {
      id: 'projects',
      intervalSeconds: config.local?.refreshSeconds || 1800,
      async run() {
        await ready;
        const dir = config.local?.dir;
        const mounted = Boolean(dir) && (await fs.readdir(dir).then((x) => x.length > 0, () => false));
        // An unmounted share looks like an empty folder: keep what was known.
        if (mounted) await put(SERVER, await scan([dir], { depth: config.local.depth }));
        return { mounted, machines: Object.values(reports).map((r) => ({ machine: r.machine, receivedAt: r.receivedAt, projects: r.projects.length })) };
      },
    },
  };
}
