// Per-repo insights: translation coverage, builds per platform, size,
// codebase velocity, docs and a launch checklist. Runs after the GitHub
// collector and reuses its repo list.
//
// API cost: everything that depends only on the commit (tree, locale files,
// checklist, commit counts) is fetched once per new head commit. Releases and
// artifacts are polled with ETags, so an unchanged repo costs no rate limit.
// Below RATE_RESERVE requests left, repos keep their last result until reset.
import { mapLimit } from '../lib/github.mjs';
import { analyzeTree } from './tree.mjs';
import { parseLocaleFile, coverage, languageName } from './i18n.mjs';
import { latestBuilds, parseSizeLimits, PLATFORM_LABEL } from './builds.mjs';
import { parseChecklist } from './checklist.mjs';

const DAY = 86400_000;
const MAX_LOCALE_FILES = 200;
const MAX_LOCALE_BYTES = 2 * 1024 * 1024;

// Small LRU for parsed locale blobs (blob sha -> Map), so a commit that
// touches one language only re-downloads that one file.
class Lru extends Map {
  constructor(max) { super(); this.max = max; }
  get(k) { const v = super.get(k); if (v !== undefined) { super.delete(k); super.set(k, v); } return v; }
  set(k, v) { super.delete(k); super.set(k, v); while (this.size > this.max) this.delete(this.keys().next().value); return this; }
}

export function velocityWindows(dates = [], now = Date.now()) {
  const t = dates.map((d) => Date.parse(d)).filter(Number.isFinite);
  return { day: t.filter((x) => now - x < DAY).length, week: t.filter((x) => now - x < 7 * DAY).length };
}

export function createInsights(config, store, { forges, getRepos, getSessions = () => [], log = console } = {}) {
  const cfg = { waitForReposTries: 90, ...config.insights };
  const sizeLimit = parseSizeLimits(cfg.buildSizeLimits);
  const blobCache = new Lru(600);
  const compareCache = new Lru(2000);
  let last = null; // fullName -> insight

  async function previous() {
    if (last) return last;
    const saved = await store.read('state-insights');
    last = new Map((saved?.data?.repos || []).map((r) => [r.fullName, r]));
    return last;
  }

  async function translations(forge, repo, groups) {
    let fetched = 0;
    const out = [];
    for (const g of groups) {
      const files = [];
      for (const f of g.files) {
        if (fetched >= MAX_LOCALE_FILES || (f.size || 0) > MAX_LOCALE_BYTES) { files.push({ ...f, keys: null, skipped: true }); continue; }
        let keys = blobCache.get(`${g.format}:${f.locale}:${f.sha}`);
        if (!keys) {
          try {
            keys = parseLocaleFile(g.format, await forge.blobText(repo.fullName, f.sha), f.locale);
          } catch (err) {
            keys = new Map();
            log.warn?.(`[insights] ${repo.fullName} ${f.path}: ${err.message}`);
          }
          fetched += 1;
          blobCache.set(`${g.format}:${f.locale}:${f.sha}`, keys);
        }
        files.push({ ...f, keys });
      }
      out.push({ ...g, files });
    }
    const cov = coverage(out, { baseLocale: cfg.baseLocale });
    if (!cov.languages.length) return null;
    return {
      ...cov,
      languages: cov.languages.map((l) => ({ ...l, name: languageName(l.locale) })),
      groups: groups.map((g) => ({ path: g.key, format: g.format, locales: g.files.length })),
    };
  }

  // Everything that only changes with the head commit.
  async function perCommit(forge, repo) {
    const tree = await forge.tree(repo.fullName, repo.headSha);
    const a = analyzeTree(tree.entries, { truncated: tree.truncated });
    const out = {
      size: {
        tracked: a.bytes,
        files: a.files,
        largestFiles: a.largestFiles,
        largestDirs: a.largestDirs,
        assets: a.assets,
        truncated: a.truncated,
      },
      code: { languages: a.languages, sourceFiles: a.source.files, sourceBytes: a.source.bytes },
      docs: a.docs,
      expectedPlatforms: a.platforms,
      i18n: null,
      checklist: null,
    };
    if (a.localeGroups.length) out.i18n = await translations(forge, repo, a.localeGroups);
    if (a.checklist) {
      const entry = tree.entries.find((e) => e.path === a.checklist);
      try {
        out.checklist = { path: a.checklist, ...parseChecklist(await forge.blobText(repo.fullName, entry.sha)) };
        if (!out.checklist.total) out.checklist = null;
      } catch (err) {
        log.warn?.(`[insights] ${repo.fullName} checklist: ${err.message}`);
      }
    }
    const since = new Date(Date.now() - 7 * DAY).toISOString();
    out.velocity = {
      dates: await forge.commitDates(repo.fullName, repo.defaultBranch, since),
      total: await forge.totalCommits(repo.fullName, repo.defaultBranch),
    };
    return out;
  }

  async function builds(forge, repo, expected) {
    const [releases, artifacts] = await Promise.all([forge.releases(repo.fullName), forge.artifacts(repo.fullName)]);
    const best = latestBuilds(releases, artifacts);
    const platforms = new Set([...best.keys(), ...expected.map((e) => e.platform)]);
    const headDate = repo.commits?.[0]?.date || null;
    const items = [];
    for (const platform of platforms) {
      const b = best.get(platform);
      const limit = sizeLimit(repo.name, repo.fullName, platform);
      if (!b) {
        items.push({ platform, label: PLATFORM_LABEL[platform], state: 'not-set-up', evidence: expected.find((e) => e.platform === platform)?.evidence, limit });
        continue;
      }
      let behind = null;
      if (b.ref && repo.headSha) {
        const key = `${repo.fullName}:${b.ref}:${repo.headSha}`;
        behind = compareCache.get(key);
        if (behind === undefined) {
          try {
            const c = await forge.compare(repo.fullName, b.ref, repo.defaultBranch);
            behind = c.ahead; // commits on the default branch the build doesn't have
          } catch {
            behind = null;
          }
          compareCache.set(key, behind);
        }
      }
      const state = b.expired ? 'expired' : behind === 0 ? 'current' : behind > 0 ? 'behind' : 'unknown';
      items.push({
        ...b,
        label: PLATFORM_LABEL[platform],
        state,
        commitsBehind: behind,
        // How much older the build is than the newest commit.
        ageBehindMs: headDate && behind ? Math.max(0, Date.parse(headDate) - Date.parse(b.date)) : 0,
        limit,
        overLimit: limit ? b.bytes > limit : false,
      });
    }
    const order = ['android', 'windows', 'ios', 'macos', 'linux'];
    items.sort((x, y) => order.indexOf(x.platform) - order.indexOf(y.platform));
    return items;
  }

  function sessionsFor(repo, sessions) {
    const name = repo.name.toLowerCase();
    const cutoff = Date.now() - DAY;
    const mine = sessions.filter((s) => {
      const p = String(s.project || '').toLowerCase();
      return p && (p === name || p.startsWith(`${name}-`) || p.startsWith(`${name}_`)) && Date.parse(s.lastActivity) > cutoff;
    });
    const byAgent = {};
    for (const s of mine) byAgent[s.agentName] = (byAgent[s.agentName] || 0) + 1;
    return { active24h: mine.length, working: mine.filter((s) => s.status === 'working').length, byAgent };
  }

  async function insight(repo, prev, sessions) {
    const forge = forges[repo.forge || 'github'];
    if (!forge) return { fullName: repo.fullName, error: `no adapter for ${repo.forge}` };
    const base = {
      fullName: repo.fullName,
      name: repo.name,
      url: repo.url,
      forge: forge.id,
      defaultBranch: repo.defaultBranch,
      headSha: repo.headSha,
      repoSize: repo.size != null ? repo.size * 1024 : null, // GitHub reports KB, includes history
      hasWiki: Boolean(repo.hasWiki),
      checkedAt: new Date().toISOString(),
      errors: [],
    };
    if (!repo.headSha) return { ...base, empty: true };
    let commit = prev?.headSha === repo.headSha && prev.commit ? prev.commit : null;
    if (!commit) {
      try {
        commit = await perCommit(forge, repo);
      } catch (err) {
        base.errors.push(`tree: ${err.message}`);
        commit = prev?.commit || null;
      }
    }
    let buildItems = prev?.builds || [];
    try {
      buildItems = await builds(forge, repo, commit?.expectedPlatforms || []);
    } catch (err) {
      base.errors.push(`builds: ${err.message}`);
    }
    return { ...base, commit, builds: buildItems, agents: sessionsFor(repo, sessions) };
  }

  async function run() {
    let repos = getRepos();
    // At startup the GitHub collector may still be on its first pass.
    for (let i = 0; !repos && i < cfg.waitForReposTries; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      repos = getRepos();
    }
    if (!repos) return { configured: false, repos: [], message: 'Waiting for the repo list' };
    const prev = await previous();
    const sessions = getSessions() || [];
    let deferred = 0;
    const results = await mapLimit(repos, cfg.concurrency, async (repo) => {
      const p = prev.get(repo.fullName);
      const rate = forges[repo.forge || 'github']?.rate?.();
      if (rate?.remaining != null && rate.remaining < cfg.rateReserve && Date.now() < rate.reset) {
        deferred += 1;
        return p ? { ...p, deferred: true, agents: sessionsFor(repo, sessions) } : { fullName: repo.fullName, name: repo.name, deferred: true, errors: [] };
      }
      try {
        return await insight(repo, p, sessions);
      } catch (err) {
        log.warn?.(`[insights] ${repo.fullName}: ${err.message}`);
        return { ...(p || { fullName: repo.fullName, name: repo.name }), errors: [err.message] };
      }
    });
    last = new Map(results.map((r) => [r.fullName, r]));
    return { configured: true, repos: results, deferred, rateLimit: forges.github?.rate?.() || null };
  }

  // Compact per-repo view for /api/state (chips and tiles).
  function summarize(data) {
    if (!data?.repos) return data;
    const now = Date.now();
    return {
      configured: data.configured,
      deferred: data.deferred,
      rateLimit: data.rateLimit,
      repos: data.repos.map((r) => ({
        fullName: r.fullName,
        name: r.name,
        i18n: r.commit?.i18n ? { percent: r.commit.i18n.percent, languages: r.commit.i18n.languages.length, missing: r.commit.i18n.missing } : null,
        builds: (r.builds || []).map((b) => ({ platform: b.platform, label: b.label, state: b.state, commitsBehind: b.commitsBehind, overLimit: b.overLimit })),
        checklist: r.commit?.checklist ? { done: r.commit.checklist.done, total: r.commit.checklist.total, blockers: r.commit.checklist.blockers, percent: r.commit.checklist.percent } : null,
        velocity: r.commit?.velocity ? { ...velocityWindows(r.commit.velocity.dates, now), total: r.commit.velocity.total } : null,
        tracked: r.commit?.size?.tracked ?? null,
        repoSize: r.repoSize ?? null,
        agents: r.agents?.active24h || 0,
      })),
    };
  }

  // Full detail for one repo (the Projects view).
  function detail(data, fullName) {
    const r = data?.repos?.find((x) => x.fullName === fullName);
    if (!r) return null;
    const v = r.commit?.velocity;
    return { ...r, commit: r.commit ? { ...r.commit, velocity: v ? { ...velocityWindows(v.dates), total: v.total } : null } : null };
  }

  return {
    detail,
    collector: { id: 'insights', intervalSeconds: cfg.refreshSeconds, run, summarize },
  };
}
