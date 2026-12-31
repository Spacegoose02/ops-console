// Repository focus: everything the console knows about one repository, in
// one response, for the #repo/<name> view.
//
// Each part of the console names a repo its own way: the Feed and Calls use
// the agent's working folder ("C:\Code\Racky", "/home/me/racky"), GitHub,
// Sync and Docs use "owner/racky", and the Docket, Inbox and Decisions take
// whatever you typed ("Racky"). repoKey() boils all of them down to the last
// path segment, lowercased, and that is what gets matched.

/** "C:\\Code\\Racky", "/srv/racky/", "Spacegoose02/racky", "Racky" -> "racky". */
export function repoKey(name) {
  const parts = String(name ?? '').trim().split(/[\\/]+/).filter(Boolean);
  const last = parts.at(-1) || '';
  return last.replace(/\.git$/i, '').toLowerCase();
}

/** The part a person reads: the folder or repo name without its parents. */
export function repoLabel(name) {
  const parts = String(name ?? '').trim().split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) || String(name ?? '');
}

const lite = (s) => {
  const { entries, stamp, digestSummary, ...rest } = s;
  return rest;
};

/**
 * Collects one repo's slice of every source. Each source is optional; a
 * missing one comes back as null so the page can leave its panel out.
 */
export function buildFocus(repo, src = {}) {
  const key = repoKey(repo);
  if (!key) return null;
  const is = (v) => v && repoKey(v) === key;

  const ghRepos = src.github?.repos || [];
  const github = ghRepos.find((r) => is(r.fullName)) || null;
  // A project that only lives on a PC (server/projects).
  const local = github ? null : (src.local || []).find((p) => p.key === key) || null;

  const sessions = src.feed ? (src.feed.sessions || []).filter((s) => is(s.project)).map(lite) : null;
  const needsYou = src.feed ? (src.feed.needsYou || []).filter((n) => is(n.project)) : null;

  const callsList = src.calls ? { open: src.calls.open.filter((c) => is(c.project)), recent: src.calls.recent.filter((c) => is(c.project)).slice(0, 10) } : null;
  const docket = src.docket ? src.docket.filter((i) => is(i.project)) : null;
  const inbox = src.inbox ? src.inbox.filter((t) => is(t.project) || is(t.deliveredTo?.project)) : null;
  const handoffs = src.handoffs ? src.handoffs.filter((h) => is(h.project)).slice(0, 30) : null;
  const decisions = src.decisions ? src.decisions.filter((d) => is(d.project)).slice(0, 30) : null;
  const docs = src.docs ? src.docs.filter((d) => is(d.fullName) && (d.markdown || d.pdfs)) : null;

  let sync = null;
  if (src.sync) {
    const d = src.sync;
    const pair = (d.pairs || []).find((p) => is(p.github?.fullName) || is(p.forgejo?.fullName));
    const onlyGh = (d.githubOnly || []).find((r) => is(r.fullName));
    const onlyFj = (d.forgejoOnly || []).find((r) => is(r.fullName));
    sync = { configured: d.configured !== false, pair: pair || null, githubOnly: onlyGh || null, forgejoOnly: onlyFj || null };
  }

  // Names this repo goes by elsewhere, so the page can say what it matched.
  const aliases = new Set();
  if (github) aliases.add(github.fullName);
  for (const s of sessions || []) aliases.add(s.project);

  const lastActivity = [
    github?.pushedAt,
    local?.changedAt,
    ...(sessions || []).map((s) => s.lastActivity),
    ...(handoffs || []).map((h) => h.endedAt),
  ].filter(Boolean).sort().at(-1) || null;

  return {
    key,
    name: repoLabel(sessions?.[0]?.project) || github?.name || local?.name || repoLabel(repo),
    aliases: [...aliases],
    lastActivity,
    github,
    local,
    sessions,
    needsYou,
    calls: callsList,
    docket,
    inbox,
    handoffs,
    decisions,
    docs,
    sync,
    counts: {
      sessions: sessions?.length ?? 0,
      working: sessions?.filter((s) => s.status === 'working').length ?? 0,
      needsYou: callsList ? callsList.open.length : needsYou?.length ?? 0,
      calls: callsList?.open.length ?? 0,
      docket: docket?.filter((i) => i.status !== 'done').length ?? 0,
      inbox: inbox?.filter((t) => t.status === 'queued' || t.status === 'delivered').length ?? 0,
      handoffs: handoffs?.length ?? 0,
      unreviewed: handoffs?.filter((h) => !h.reviewedAt).length ?? 0,
      decisions: decisions?.length ?? 0,
      docs: docs?.reduce((n, d) => n + (d.markdown || 0) + (d.pdfs || 0), 0) ?? 0,
    },
  };
}

/** Every repo key seen anywhere, for the focus view's picker. */
export function knownRepos(src = {}) {
  const seen = new Map();
  const add = (name, at) => {
    const k = repoKey(name);
    if (!k) return;
    const cur = seen.get(k);
    if (!cur) seen.set(k, { key: k, name: repoLabel(name), lastActivity: at || null });
    else if (cur.name === cur.name.toLowerCase()) cur.name = repoLabel(name); // prefer "Racky" over "racky"
    else if (at && (!cur.lastActivity || at > cur.lastActivity)) cur.lastActivity = at;
  };
  for (const r of src.github?.repos || []) add(r.fullName, r.pushedAt);
  for (const p of src.local || []) if (!p.hidden) add(p.name, p.changedAt);
  for (const s of src.feed?.sessions || []) add(s.project, s.lastActivity);
  for (const h of src.handoffs || []) add(h.project, h.endedAt);
  for (const i of src.docket || []) add(i.project, i.updatedAt);
  return [...seen.values()].sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')) || a.key.localeCompare(b.key));
}
