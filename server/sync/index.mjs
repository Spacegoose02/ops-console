// GitHub <-> Forgejo sync. GitHub is the source of truth; each Forgejo copy
// should be a pull mirror of its GitHub twin.
//
// Every run it pairs the GitHub repos (from the github collector) with the
// Forgejo repos, compares branch heads on both sides and labels each pair:
//   in-sync         every branch points at the same commit
//   forgejo-behind  GitHub has commits Forgejo doesn't (normal for a moment
//                   after a push; a mirror catches up on its own interval)
//   forgejo-ahead   Forgejo has commits GitHub doesn't (someone pushed there)
//   diverged        both have commits the other lacks
// and alerts (notify 'repo-drift') when a pair stays out of sync past a grace
// period. With the direction set to github-to-forgejo it can also:
//   sync     ask a Forgejo pull mirror to fetch now (done automatically when
//            it falls behind, unless auto is off)
//   create   make a pull mirror on Forgejo for a GitHub repo it lacks
//   replace  rename + archive a plain Forgejo copy, then recreate it as a
//            pull mirror (Forgejo can't convert a repo in place)
// The console never pushes code itself; Forgejo's own mirroring does that.
//
// Files in /data: sync-settings.json (direction, auto), sync-state.json
// (drift timers, alert marks, last auto-sync per repo).
import { GitHubClient, mapLimit } from '../lib/github.mjs';

export const DIRECTIONS = ['github-to-forgejo', 'off'];
const AUTO_SYNC_EVERY_MS = 15 * 60_000;
const lc = (s) => String(s || '').toLowerCase();

// "ghOwner/name=fjOwner/name,..." -> Map(lower gh full -> fj full)
export function parseRepoMap(list = []) {
  const m = new Map();
  for (const entry of list) {
    const i = entry.indexOf('=');
    if (i > 0) m.set(lc(entry.slice(0, i).trim()), entry.slice(i + 1).trim());
  }
  return m;
}

function githubFullFromUrl(url) {
  const m = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(String(url || ''));
  return m ? lc(m[1]) : null;
}

// Pure: match GitHub repos to Forgejo repos. Order of preference: explicit
// map, a Forgejo mirror whose original URL is the GitHub repo, then the same
// name (same owner first, mirrors before plain copies).
export function pairRepos(ghRepos, fjRepos, map = new Map()) {
  const used = new Set();
  const byFull = new Map(fjRepos.map((r) => [lc(r.fullName), r]));
  const byOrigin = new Map();
  const byName = new Map();
  for (const r of fjRepos) {
    const o = githubFullFromUrl(r.originalUrl);
    if (o && !byOrigin.has(o)) byOrigin.set(o, r);
    const k = lc(r.name);
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(r);
  }
  const pairs = [];
  const githubOnly = [];
  for (const gh of ghRepos) {
    const key = lc(gh.fullName);
    let fj = null;
    let how = null;
    const mapped = map.get(key);
    if (mapped) { fj = byFull.get(lc(mapped)) || null; how = 'map'; }
    if (!fj && byOrigin.has(key) && !used.has(byOrigin.get(key).fullName)) { fj = byOrigin.get(key); how = 'mirror-url'; }
    if (!fj) {
      const cands = (byName.get(lc(gh.name)) || []).filter((r) => !used.has(r.fullName) && !r.archived);
      cands.sort((a, b) => (lc(b.owner) === lc(gh.owner)) - (lc(a.owner) === lc(gh.owner)) || b.mirror - a.mirror);
      if (cands[0]) { fj = cands[0]; how = 'name'; }
    }
    if (fj) {
      used.add(fj.fullName);
      pairs.push({ github: gh, forgejo: fj, matchedBy: how });
    } else githubOnly.push(gh);
  }
  const forgejoOnly = fjRepos.filter((r) => !used.has(r.fullName) && !r.archived);
  return { pairs, githubOnly, forgejoOnly };
}

// Pure: overall pair status from per-branch results.
export function pairStatus(branches) {
  let ghAhead = false;
  let fjAhead = false;
  for (const b of branches) {
    if (b.state === 'github-ahead' || b.state === 'github-only') ghAhead = true;
    else if (b.state === 'forgejo-ahead' || b.state === 'forgejo-only') fjAhead = true;
    else if (b.state === 'diverged') { ghAhead = true; fjAhead = true; }
  }
  if (ghAhead && fjAhead) return 'diverged';
  if (ghAhead) return 'forgejo-behind';
  if (fjAhead) return 'forgejo-ahead';
  return 'in-sync';
}

export function defaultSyncSettings(cfg = {}) {
  return { direction: DIRECTIONS.includes(cfg.direction) ? cfg.direction : 'github-to-forgejo', auto: cfg.auto !== false };
}

export function createSync({ config, store, source, notify, githubState, fetchImpl, log = console, now = () => Date.now() }) {
  const cfg = config.sync;
  const gh = new GitHubClient({ token: config.github.token, apiUrl: config.github.apiUrl, fetchImpl });
  const repoMap = parseRepoMap(cfg.map);
  const cmpCache = new Map(); // "gh:fj:ghSha:fjSha" -> branch result
  let settings = defaultSyncSettings(cfg);
  let st = { drift: {}, autoSync: {}, primed: false };
  let lastPairs = null; // last pairing, for actions
  let mirrorOwner = cfg.mirrorOwner || null;

  const ready = Promise.all([
    store.read('sync-settings').then((v) => { if (v) settings = { ...settings, ...v }; }),
    store.read('sync-state').then((v) => { if (v) st = { ...st, ...v }; }),
  ]);

  async function githubBranches(full) {
    const list = await gh.getAll(`/repos/${full}/branches?per_page=100`, 3);
    return Object.fromEntries(list.map((b) => [b.name, b.commit.sha]));
  }

  async function compareBranch(pair, name, ghSha, fjSha) {
    if (!fjSha) return { name, state: 'github-only', github: ghSha };
    if (!ghSha) return { name, state: 'forgejo-only', forgejo: fjSha };
    if (ghSha === fjSha) return { name, state: 'same', github: ghSha, forgejo: fjSha };
    const key = `${pair.github.fullName}:${pair.forgejo.fullName}:${ghSha}:${fjSha}`;
    if (cmpCache.has(key)) return cmpCache.get(key);
    const out = { name, github: ghSha, forgejo: fjSha };
    // GitHub knows Forgejo's commit: GitHub can say who is ahead.
    const { status, data } = await gh.get(`/repos/${pair.github.fullName}/compare/${fjSha}...${ghSha}`, { allow: [404, 422] });
    if (status === 200 && data) {
      out.ahead = data.ahead_by; // GitHub ahead of Forgejo
      out.behind = data.behind_by; // Forgejo ahead of GitHub
      out.state = data.status === 'ahead' ? 'github-ahead' : data.status === 'behind' ? 'forgejo-ahead' : data.status === 'identical' ? 'same' : 'diverged';
    } else {
      // Forgejo has commits GitHub never saw. Ask Forgejo for the counts.
      const fjAhead = await source.compare(pair.forgejo.fullName, ghSha, fjSha);
      const ghAhead = fjAhead ? await source.compare(pair.forgejo.fullName, fjSha, ghSha) : null;
      if (fjAhead && ghAhead && ghAhead.ahead === 0) Object.assign(out, { state: 'forgejo-ahead', behind: fjAhead.ahead, ahead: 0 });
      else Object.assign(out, { state: 'diverged', behind: fjAhead?.ahead ?? null, ahead: ghAhead?.ahead ?? null });
    }
    cmpCache.set(key, out);
    if (cmpCache.size > 2000) cmpCache.delete(cmpCache.keys().next().value);
    return out;
  }

  async function checkPair(pair) {
    const { github: g, forgejo: f } = pair;
    const out = {
      name: g.name,
      github: { fullName: g.fullName, url: g.url, defaultBranch: g.defaultBranch, private: g.private },
      forgejo: { fullName: f.fullName, url: f.url, defaultBranch: f.defaultBranch, mirror: f.mirror, mirrorInterval: f.mirrorInterval, mirrorUpdated: f.mirrorUpdated, private: f.private },
      matchedBy: pair.matchedBy,
      kind: f.mirror ? 'pull-mirror' : 'copy',
      branches: [],
      errors: [],
    };
    if (g.empty || f.empty) {
      out.status = g.empty && f.empty ? 'in-sync' : g.empty ? 'forgejo-ahead' : 'forgejo-behind';
      out.note = g.empty && f.empty ? 'Both empty' : g.empty ? 'Empty on GitHub' : 'Empty on Forgejo';
      return out;
    }
    let ghB;
    let fjB;
    try {
      [ghB, fjB] = await Promise.all([githubBranches(g.fullName), source.branches(f.fullName)]);
    } catch (err) {
      out.status = 'error';
      out.errors.push(err.message);
      return out;
    }
    const names = [...new Set([...Object.keys(ghB), ...Object.keys(fjB)])];
    names.sort((a, b) => (b === g.defaultBranch) - (a === g.defaultBranch) || a.localeCompare(b));
    out.branchTotal = names.length;
    for (const name of names.slice(0, cfg.branchLimit)) {
      try {
        out.branches.push(await compareBranch(pair, name, ghB[name], fjB[name]));
      } catch (err) {
        out.branches.push({ name, state: 'error', error: err.message });
        out.errors.push(`${name}: ${err.message}`);
      }
    }
    out.status = pairStatus(out.branches);
    if (g.defaultBranch !== f.defaultBranch) out.note = `Default branch differs (${g.defaultBranch} vs ${f.defaultBranch})`;
    return out;
  }

  const human = {
    'forgejo-behind': 'Forgejo is behind GitHub',
    'forgejo-ahead': 'Forgejo has commits GitHub lacks',
    diverged: 'GitHub and Forgejo diverged',
  };

  async function alerts(pairs) {
    const t = now();
    const graceMs = cfg.graceMinutes * 60_000;
    const due = [];
    const seen = new Set();
    for (const p of pairs) {
      const k = p.github.fullName;
      seen.add(k);
      const drifted = human[p.status];
      if (!drifted) {
        if (st.drift[k]) {
          if (st.drift[k].alerted) await notify.clear('repo-drift', k);
          delete st.drift[k];
        }
        continue;
      }
      const d = st.drift[k] || (st.drift[k] = { since: new Date(t).toISOString(), status: p.status, alerted: !st.primed });
      d.status = p.status;
      p.driftSince = d.since;
      // A plain copy that is behind is expected until it is made a mirror;
      // alert for it once, like anything else.
      if (!d.alerted && t - Date.parse(d.since) >= graceMs) due.push(p);
    }
    for (const k of Object.keys(st.drift)) if (!seen.has(k)) delete st.drift[k];
    if (due.length > 3) {
      await notify('repo-drift', {
        title: `${due.length} repos out of sync with Forgejo`,
        body: due.slice(0, 6).map((p) => p.name).join(', '),
        url: '/#sync',
        key: `bundle:${due.map((p) => p.github.fullName).sort().join(',')}`,
      });
    } else {
      for (const p of due) {
        const main = p.branches.find((b) => b.name === p.github.defaultBranch);
        const n = main && main.state !== 'same' ? ` (${p.github.defaultBranch}: +${main.ahead ?? '?'} on GitHub, +${main.behind ?? '?'} on Forgejo)` : '';
        await notify('repo-drift', { title: `Out of sync: ${p.name}`, body: `${human[p.status]}${n}`, url: '/#sync', key: p.github.fullName, repo: p.name });
      }
    }
    for (const p of due) st.drift[p.github.fullName].alerted = true;
  }

  async function autoSync(pairs) {
    if (settings.direction !== 'github-to-forgejo' || !settings.auto) return;
    const t = now();
    for (const p of pairs) {
      if (p.kind !== 'pull-mirror' || p.status !== 'forgejo-behind') continue;
      const last = st.autoSync[p.github.fullName] || 0;
      if (t - last < AUTO_SYNC_EVERY_MS) continue;
      st.autoSync[p.github.fullName] = t;
      try {
        await source.mirrorSync(p.forgejo.fullName);
        p.autoSynced = new Date(t).toISOString();
      } catch (err) {
        p.errors.push(`auto sync: ${err.message}`);
      }
    }
  }

  async function run() {
    await ready;
    if (!source.configured) {
      return { configured: false, message: 'Set FORGEJO_URL and FORGEJO_TOKEN to compare your Forgejo copies with GitHub.', settings };
    }
    const ghData = githubState()?.data;
    if (!ghData?.configured || !Array.isArray(ghData.repos)) {
      return { configured: true, waiting: true, message: 'Waiting for the GitHub list…', settings };
    }
    const started = now();
    // Repos the GitHub collector failed to read have no default branch; skip them.
    const ghRepos = ghData.repos.filter((r) => r.fullName && r.defaultBranch);
    const fjRepos = await source.listRepos();
    const { pairs, githubOnly, forgejoOnly } = pairRepos(ghRepos, fjRepos, repoMap);
    lastPairs = { pairs, githubOnly };
    const checked = await mapLimit(pairs, config.github.concurrency || 4, (p) =>
      checkPair(p).catch((err) => ({ name: p.github.name, github: { fullName: p.github.fullName, url: p.github.url }, forgejo: { fullName: p.forgejo.fullName, url: p.forgejo.url }, status: 'error', branches: [], errors: [err.message] })),
    );
    await autoSync(checked);
    await alerts(checked);
    st.primed = true;
    await store.write('sync-state', st);
    const rank = { diverged: 0, 'forgejo-ahead': 1, error: 2, 'forgejo-behind': 3, 'in-sync': 4 };
    checked.sort((a, b) => (rank[a.status] ?? 5) - (rank[b.status] ?? 5) || a.name.localeCompare(b.name));
    const totals = { pairs: checked.length, inSync: 0, behind: 0, ahead: 0, diverged: 0, errors: 0, mirrors: 0, copies: 0, githubOnly: githubOnly.length, forgejoOnly: forgejoOnly.length };
    for (const p of checked) {
      if (p.status === 'in-sync') totals.inSync += 1;
      else if (p.status === 'forgejo-behind') totals.behind += 1;
      else if (p.status === 'forgejo-ahead') totals.ahead += 1;
      else if (p.status === 'diverged') totals.diverged += 1;
      else totals.errors += 1;
      if (p.kind === 'pull-mirror') totals.mirrors += 1;
      else if (p.kind === 'copy') totals.copies += 1;
    }
    totals.outOfSync = checked.length - totals.inSync;
    return {
      configured: true,
      forgejoUrl: source.url,
      settings,
      pairs: checked,
      githubOnly: githubOnly.map((r) => ({ name: r.name, fullName: r.fullName, url: r.url, private: r.private })),
      forgejoOnly: forgejoOnly.map((r) => ({ name: r.name, fullName: r.fullName, url: r.url, mirror: r.mirror })),
      totals,
      tookMs: now() - started,
    };
  }

  function findPair(fullName) {
    return lastPairs?.pairs.find((p) => lc(p.github.fullName) === lc(fullName)) || null;
  }

  async function ownerForMirrors() {
    if (!mirrorOwner) mirrorOwner = await source.whoami();
    return mirrorOwner;
  }

  function mirrorArgs(g, owner, name) {
    return {
      cloneUrl: `${String(g.url).replace(/\/+$/, '')}.git`,
      owner,
      name,
      private: g.private,
      description: g.description || '',
      authToken: cfg.cloneToken || config.github.token,
      interval: cfg.mirrorInterval,
    };
  }

  // action: 'sync' | 'create' | 'replace'
  async function action(fullName, kind, { confirm = false } = {}) {
    await ready;
    if (!source.configured) return { ok: false, error: 'Forgejo is not set up' };
    if (settings.direction !== 'github-to-forgejo') return { ok: false, error: 'Syncing is off. Pick "GitHub to Forgejo" first.' };
    if (!lastPairs) return { ok: false, error: 'No comparison yet, try again in a moment' };
    try {
      if (kind === 'sync') {
        const p = findPair(fullName);
        if (!p) return { ok: false, error: 'No Forgejo copy for that repo' };
        if (!p.forgejo.mirror) return { ok: false, error: 'This Forgejo copy is not a mirror. Use "Make it a mirror" first.' };
        await source.mirrorSync(p.forgejo.fullName);
        st.autoSync[p.github.fullName] = now();
        return { ok: true, message: 'Forgejo is fetching from GitHub' };
      }
      if (kind === 'create') {
        const g = lastPairs.githubOnly.find((r) => lc(r.fullName) === lc(fullName));
        if (!g) return { ok: false, error: 'That repo already has a Forgejo copy' };
        const owner = await ownerForMirrors();
        const made = await source.createPullMirror(mirrorArgs(g, owner, g.name));
        return { ok: true, message: `Created ${made.fullName} as a mirror`, forgejo: made.fullName };
      }
      if (kind === 'replace') {
        const p = findPair(fullName);
        if (!p) return { ok: false, error: 'No Forgejo copy for that repo' };
        if (p.forgejo.mirror) return { ok: false, error: 'Already a mirror' };
        if (!confirm) return { ok: false, error: 'confirm required' };
        const [owner, name] = p.forgejo.fullName.split('/');
        const stamp = new Date(now()).toISOString().slice(0, 10).replace(/-/g, '');
        const oldName = `${name}-pre-mirror-${stamp}`;
        await source.renameAndArchive(p.forgejo.fullName, oldName);
        try {
          const made = await source.createPullMirror(mirrorArgs(p.github, owner, name));
          return { ok: true, message: `${made.fullName} is now a mirror. The old copy is archived as ${owner}/${oldName}.`, forgejo: made.fullName, archived: `${owner}/${oldName}` };
        } catch (err) {
          // Put the old copy back so nothing is lost.
          await source.client.patch(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(oldName)}`, { archived: false }).catch(() => {});
          await source.client.patch(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(oldName)}`, { name }).catch(() => {});
          throw err;
        }
      }
      return { ok: false, error: 'unknown action' };
    } catch (err) {
      log.warn?.(`[sync] ${kind} ${fullName}: ${err.message}`);
      const hint = err.status === 403 || err.status === 401 ? ' (the Forgejo token needs write:repository)' : '';
      return { ok: false, error: `${err.message}${hint}` };
    }
  }

  async function updateSettings(input = {}) {
    await ready;
    if (DIRECTIONS.includes(input.direction)) settings.direction = input.direction;
    if (typeof input.auto === 'boolean') settings.auto = input.auto;
    await store.write('sync-settings', settings);
    return settings;
  }

  return {
    ready,
    action,
    updateSettings,
    get settings() { return settings; },
    collector: {
      id: 'sync',
      intervalSeconds: cfg.refreshSeconds,
      run,
      // /api/state only carries the totals; /api/sync has the full list.
      summarize: (data) => (data ? { configured: data.configured, waiting: data.waiting, message: data.message, totals: data.totals, settings: data.settings } : data),
    },
  };
}
