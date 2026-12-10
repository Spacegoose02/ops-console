// Handoffs & Reviews: a dated log of what each agent handed back.
//
// Every finished session's end-of-session summary (the model's when there is
// one, else the heuristic one) is kept here, one entry per session per day,
// along with the results of Agent Inbox tasks. The Feed only looks back
// FEED_WINDOW_HOURS; this log keeps HANDOFF_KEEP_DAYS so you can look up what
// happened last Tuesday. Marking an entry reviewed clears it from the count.
import { redact } from '../feed/read.mjs';

const FILE = 'handoffs';
const MAX_ITEMS = 3000;
const clip = (t = '', n) => {
  const s = String(t ?? '').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const arr = (v, n, len = 300) => (Array.isArray(v) ? v : []).map((x) => clip(redact(String(x)), len)).filter(Boolean).slice(0, n);

/** YYYY-MM-DD in the given time zone. */
export function dayOf(ms, timeZone) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

export function createHandoffs({ store, keepDays = 90, timezone = () => undefined, now = () => Date.now() }) {
  let items = [];
  const loaded = store.read(FILE, { items: [] }).then((v) => {
    items = Array.isArray(v?.items) ? v.items : [];
  });
  let chain = Promise.resolve();
  const mutate = (fn) => {
    const next = chain.then(async () => {
      await loaded;
      const out = await fn();
      if (out?.changed === false) return out;
      const cutoff = now() - keepDays * 86400_000;
      items = items.filter((i) => Date.parse(i.endedAt) > cutoff);
      items.sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt));
      items = items.slice(0, MAX_ITEMS);
      await store.write(FILE, { items });
      return out;
    });
    chain = next.catch(() => {});
    return next;
  };

  function upsert(entry) {
    const i = items.findIndex((x) => x.id === entry.id);
    if (i === -1) {
      items.push(entry);
      return true;
    }
    const old = items[i];
    // Keep a model summary over a heuristic one of the same stretch of work.
    if (old.endedAt === entry.endedAt && (old.source === 'model' || old.source === entry.source)) return false;
    if (Date.parse(entry.endedAt) < Date.parse(old.endedAt)) return false;
    // New work since you reviewed it: it needs a fresh look.
    const reviewedAt = old.reviewedAt && old.endedAt === entry.endedAt ? old.reviewedAt : undefined;
    items[i] = { ...entry, ...(reviewedAt ? { reviewedAt } : {}) };
    return true;
  }

  /** Records finished sessions from feed.view(). Returns how many changed. */
  async function ingest(view) {
    const sessions = view?.sessions || [];
    const tz = timezone();
    return mutate(() => {
      let n = 0;
      for (const s of sessions) {
        if (s.status === 'working' || s.status === 'error') continue;
        const sum = s.sessionSummary;
        if (!sum?.headline || !s.lastActivity) continue;
        const ms = Date.parse(s.lastActivity);
        const day = dayOf(ms, tz);
        const ok = upsert({
          id: `s:${s.key}:${day}`,
          kind: 'session',
          day,
          endedAt: new Date(ms).toISOString(),
          sessionKey: s.key,
          agentId: s.agentId,
          agentName: s.agentName,
          project: clip(s.project, 120),
          branch: clip(s.branch, 120) || null,
          title: s.title ? clip(redact(s.title), 200) : null,
          source: sum.source === 'model' ? 'model' : 'heuristic',
          headline: clip(redact(sum.headline), 200),
          done: arr(sum.done, 4, 600),
          changed: arr(sum.changed, 5),
          needsYou: arr(sum.needsYou, 3),
        });
        if (ok) n += 1;
      }
      return n ? { changed: true, count: n } : { changed: false, count: 0 };
    });
  }

  /** Records a finished Agent Inbox task. */
  async function recordTask(t) {
    const ms = Date.parse(t.doneAt) || now();
    return mutate(() => {
      upsert({
        id: `t:${t.id}`,
        kind: 'task',
        day: dayOf(ms, timezone()),
        endedAt: new Date(ms).toISOString(),
        taskId: t.id,
        agentId: t.agent,
        agentName: t.agentName,
        project: clip(t.project || t.deliveredTo?.project || '', 120),
        source: 'inbox',
        headline: clip(`Task: ${t.title}`, 200),
        done: t.result ? [clip(t.result, 1200)] : [],
        changed: [],
        needsYou: [],
        closedBy: t.closedBy || null,
      });
      return { changed: true };
    });
  }

  async function review(ids, reviewed = true) {
    const want = new Set(ids);
    return mutate(() => {
      let n = 0;
      const at = new Date(now()).toISOString();
      for (const i of items) {
        if (!want.has(i.id)) continue;
        if (reviewed && !i.reviewedAt) { i.reviewedAt = at; n += 1; }
        if (!reviewed && i.reviewedAt) { delete i.reviewedAt; n += 1; }
      }
      return n ? { changed: true, count: n } : { changed: false, count: 0 };
    });
  }

  function query({ agent = '', day = '', q = '', unreviewed = false, limit = 200 } = {}) {
    const needle = String(q).toLowerCase().trim();
    const match = (i) =>
      (!agent || i.agentId === agent) &&
      (!day || i.day === day) &&
      (!unreviewed || !i.reviewedAt) &&
      (!needle || [i.headline, i.project, i.title, i.branch, ...i.done, ...i.changed, ...i.needsYou].some((x) => x && x.toLowerCase().includes(needle)));
    const hits = items.filter(match);
    const days = {};
    for (const i of items.filter((x) => !agent || x.agentId === agent)) days[i.day] = (days[i.day] || 0) + 1;
    return {
      items: hits.slice(0, Math.max(1, Math.min(500, limit))),
      total: hits.length,
      days: Object.entries(days).sort((a, b) => b[0].localeCompare(a[0])).map(([d, count]) => ({ day: d, count })),
      ...summary(),
    };
  }

  function summary() {
    const agents = {};
    let unreviewed = 0;
    const today = dayOf(now(), timezone());
    let todayCount = 0;
    for (const i of items) {
      const a = (agents[i.agentId] ||= { id: i.agentId, name: i.agentName, count: 0, unreviewed: 0 });
      a.count += 1;
      if (!i.reviewedAt) { a.unreviewed += 1; unreviewed += 1; }
      if (i.day === today) todayCount += 1;
    }
    return {
      count: items.length,
      unreviewed,
      today: todayCount,
      latestAt: items[0]?.endedAt || null,
      agents: Object.values(agents).sort((a, b) => b.count - a.count),
    };
  }

  return { ready: loaded, ingest, recordTask, review, query, summary };
}
