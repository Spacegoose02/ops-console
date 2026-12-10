// The morning digest: what merged, what's failing, what's waiting on you.
// Built from data the collectors already hold, plus one GitHub call per repo
// pushed in the last day (to find merged PRs). Kept in /data/digests.json
// (last 14) and pushed once a day at the time set in Alerts.
import { GitHubClient, mapLimit } from '../lib/github.mjs';
import { localClock } from './index.mjs';

const clip = (t = '', n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const oneLine = (t = '') => String(t).replace(/\s+/g, ' ').trim();
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const LATE_MINUTES = 180; // server was down at digest time: still build it, but don't push hours late

export async function mergedPulls(client, repos, sinceMs, concurrency = 4) {
  const active = repos.filter((r) => r.fullName && !r.archived && Date.parse(r.pushedAt) >= sinceMs);
  const lists = await mapLimit(active, concurrency, async (r) => {
    try {
      const { data } = await client.get(`/repos/${r.fullName}/pulls?state=closed&sort=updated&direction=desc&per_page=30`, { allow: [404, 403] });
      return (data || [])
        .filter((p) => p.merged_at && Date.parse(p.merged_at) >= sinceMs)
        .map((p) => ({ repo: r.name, number: p.number, title: p.title, url: p.html_url, author: p.user?.login, mergedAt: p.merged_at }));
    } catch {
      return [];
    }
  });
  return lists.flat().sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
}

/**
 * @returns {{ at, date, headline, counts, sections: [{ id, title, items: [{ text, sub?, url?, level? }], note? }] }}
 */
export async function buildDigest({ scheduler, calls, docket, feed, client, timezone = 'America/New_York', now = Date.now() }) {
  const since = now - 24 * 3600_000;
  const st = (id) => scheduler.state[id] || {};
  const gh = st('github').data;
  const repos = gh?.repos || [];

  // Merged
  const merged = { id: 'merged', title: 'Merged in the last 24 hours', items: [] };
  if (!gh) merged.note = 'No GitHub data yet.';
  else if (!gh.configured) merged.note = 'GitHub is not set up (GITHUB_TOKEN).';
  else if (client) {
    for (const p of await mergedPulls(client, repos, since)) {
      merged.items.push({ text: `${p.repo} #${p.number} ${p.title}`, sub: p.author || '', url: p.url, level: 'ok' });
    }
  }

  // Failing
  const failing = { id: 'failing', title: 'Failing', items: [] };
  for (const r of repos.filter((x) => x.ci?.state === 'failing')) {
    failing.items.push({ text: `${r.name}: CI failing on ${r.defaultBranch}`, sub: r.ci.name || '', url: r.ci.url, level: 'bad' });
  }
  for (const d of st('system').data?.disks || []) {
    if (d.warn) failing.items.push({ text: `${d.label} disk at ${d.percent}%`, sub: `${(d.free / 1e9).toFixed(1)} GB free`, level: d.percent >= 95 ? 'bad' : 'warn' });
    if (d.error) failing.items.push({ text: `${d.label} disk unreadable`, sub: d.error, level: 'warn' });
  }
  for (const a of st('agents').data?.agents || []) {
    if (a.state === 'offline' || a.state === 'error') failing.items.push({ text: `${a.name} is ${a.state}`, sub: clip(a.summary || '', 120), level: 'warn' });
  }
  for (const [id, s] of Object.entries(scheduler.state)) {
    if (s.error) failing.items.push({ text: `${id} watcher failing`, sub: clip(s.error, 120), level: 'warn' });
  }

  // Waiting on you
  const waiting = { id: 'waiting', title: 'Waiting on you', items: [] };
  for (const c of calls?.list().open || []) {
    waiting.items.push({ text: `${c.agentName || 'Agent'}${c.project ? ` · ${c.project}` : ''}: ${c.reason || 'question'}`, sub: clip(oneLine(c.text), 140), url: '/#calls', level: 'warn' });
  }
  const openPrs = repos.flatMap((r) => (r.pulls || []).filter((p) => !p.draft).map((p) => ({ ...p, repo: r.name })));
  openPrs.sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  for (const p of openPrs.slice(0, 8)) {
    waiting.items.push({ text: `PR ${p.repo} #${p.number} ${p.title}`, sub: p.author || '', url: p.url });
  }
  if (openPrs.length > 8) waiting.items.push({ text: `+${openPrs.length - 8} more open PRs` });
  if (docket) {
    const items = docket.list();
    for (const i of items.filter((x) => x.status === 'doing')) waiting.items.push({ text: `Doing: ${i.title}`, sub: i.project || '', url: '/#docket' });
    const todo = items.filter((x) => x.status === 'todo').length;
    if (todo) waiting.items.push({ text: `${plural(todo, 'item')} to do on the Docket`, url: '/#docket' });
  }

  // Agents
  const agents = { id: 'agents', title: 'Agent work (24 hours)', items: [] };
  const fd = st('feed').data;
  const view = fd && feed ? feed.view(fd) : fd;
  const recent = (view?.sessions || []).filter((s) => Date.parse(s.lastActivity) >= since);
  for (const s of recent.slice(0, 8)) {
    const what = s.aiSummary ? oneLine(s.aiSummary).split(/(?<=[.!?])\s/)[0] : s.summary?.title || s.lastPrompt || '';
    agents.items.push({ text: `${s.agentName}${s.project ? ` · ${s.project}` : ''}`, sub: clip(oneLine(what), 160), url: '/#feed' });
  }
  if (recent.length > 8) agents.items.push({ text: `+${recent.length - 8} more sessions` });

  // Anything other collectors want to add: collector.digest(data) -> [{ text, sub?, level?, url? }]
  const health = { id: 'health', title: 'Health', items: [] };
  for (const [id, c] of scheduler.collectors) {
    if (typeof c.digest !== 'function') continue;
    try {
      const lines = (await c.digest(scheduler.state[id]?.data)) || [];
      for (const l of lines) {
        const item = { text: String(l.text || ''), sub: l.sub ? String(l.sub) : '', url: l.url, level: l.level };
        if (l.level === 'bad' || l.level === 'warn') failing.items.push(item);
        else health.items.push(item);
      }
    } catch (err) {
      health.items.push({ text: `${id}: digest failed`, sub: err.message, level: 'warn' });
    }
  }

  const counts = { merged: merged.items.length, failing: failing.items.length, waiting: waiting.items.filter((i) => i.level === 'warn').length + openPrs.length };
  const headline = [
    `${counts.merged} merged`,
    counts.failing ? `${counts.failing} failing` : 'nothing failing',
    `${counts.waiting} waiting on you`,
  ].join(' · ');
  return {
    at: new Date(now).toISOString(),
    date: localClock(timezone, now).date,
    headline,
    counts,
    sections: [merged, failing, waiting, agents, health].filter((s) => s.items.length || s.note || ['merged', 'failing', 'waiting'].includes(s.id)),
  };
}

export function pushText(d) {
  const lines = [];
  const fail = d.sections.find((s) => s.id === 'failing')?.items || [];
  const wait = d.sections.find((s) => s.id === 'waiting')?.items || [];
  for (const i of fail.slice(0, 2)) lines.push(`✗ ${i.text}`);
  for (const i of wait.filter((x) => x.level === 'warn').slice(0, 2)) lines.push(`• ${i.text}`);
  return [d.headline, ...lines].join('\n');
}

export function createDigest({ store, scheduler, calls, docket, feed, notifier, notify, config = {}, log = console, now = () => Date.now() }) {
  const client = config.github?.token ? new GitHubClient({ token: config.github.token, apiUrl: config.github.apiUrl }) : null;
  let saved = { items: [], lastDate: null };
  const ready = store.read('digests').then((v) => {
    if (v) saved = { items: v.items || [], lastDate: v.lastDate || null };
  });
  let running = null;

  async function run({ push = false, scheduled = false } = {}) {
    await ready;
    if (running) return running;
    running = (async () => {
      const tz = notifier.settings.timezone;
      const d = await buildDigest({ scheduler, calls, docket, feed, client, timezone: tz, now: now() });
      d.scheduled = scheduled;
      saved.items = [d, ...saved.items.filter((x) => x.at !== d.at)].slice(0, 14);
      if (scheduled) saved.lastDate = d.date;
      await store.write('digests', saved);
      if (push) {
        d.push = await notify('digest', { title: 'Morning digest', body: pushText(d), url: '/#digest', key: d.date + (scheduled ? '' : `:${d.at}`), bypassQuiet: true });
      }
      return d;
    })().finally(() => { running = null; });
    return running;
  }

  // Called every minute by the notifier.
  async function maybeRun(t = now()) {
    await ready;
    const s = notifier.settings;
    if (!s.digest.enabled) return null;
    const clock = localClock(s.timezone, t);
    const [h, m] = s.digest.time.split(':').map(Number);
    const target = h * 60 + m;
    if (saved.lastDate === clock.date || clock.minutes < target) return null;
    const late = clock.minutes - target > LATE_MINUTES;
    if (late) log.warn?.(`[digest] ${clock.date}: missed ${s.digest.time}, building without a push`);
    return run({ push: !late, scheduled: true });
  }

  return {
    ready,
    run,
    maybeRun,
    async list() {
      await ready;
      return { items: saved.items, lastDate: saved.lastDate };
    },
  };
}
