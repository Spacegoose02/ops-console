// Turns collector results into alerts. After every collector run it compares
// the new data with what it saw last time and calls notify() for changes:
//
//   feed     new open call / Needs-you item  -> needs-you
//            session went working -> idle    -> agent-done
//   github   default-branch CI turned red    -> ci-failing
//   system   disk crossed warn / critical    -> disk
//   agents   agent went offline / error      -> watcher-down
//   any      collector failed 3 runs in a row, or a run hung -> watcher-down
//
// What it has seen is kept in /data/notify-watch.json, so a restart neither
// re-alerts old items nor misses changes that happened while it was down.
// The first time a source is seen, it only records (no alert storm on install).

import { stalledTasks } from '../inbox/index.mjs';

const clip = (t = '', n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const oneLine = (t = '') => String(t).replace(/\s+/g, ' ').trim();
const FAIL_RUNS = 3;
const SETTLED = new Set(['passing', 'failing', 'none']);

// ---- pure detectors (exported for tests) ----------------------------------

/**
 * Notification buttons for a live call with one or two choices (Allow / Deny,
 * Approve / Reject, Yes / No, A / B). Triage calls get none: their answer has
 * to be pasted by hand, so it needs the app anyway.
 */
export function callActions(c) {
  // "Always allow" is left for the app: two buttons fit, and it changes a rule.
  const opts = (c.options || []).filter((o) => !o.always);
  if (!c.live || !opts.length || opts.length > 2) return {};
  return { call: c.id, actions: opts.map((o) => ({ action: `opt:${o.key}`, title: o.label })) };
}

export function newCalls(seen, open) {
  return open.filter((c) => !seen[c.id]);
}

export function finishedSessions(prev, sessions) {
  return sessions.filter((s) => prev[s.key] === 'working' && s.status === 'idle');
}

export function ciTurnedRed(prev, repos) {
  return repos.filter((r) => r.ci?.state === 'failing' && prev[r.fullName] && prev[r.fullName] !== 'failing');
}

export function diskLevel(d, prevLevel, warn, crit) {
  if (d.error || d.percent == null) return prevLevel || 'ok';
  if (d.percent >= crit) return 'crit';
  if (d.percent >= warn) return 'warn';
  // Hysteresis: a disk hovering at the line doesn't flap.
  if (prevLevel && prevLevel !== 'ok' && d.percent >= warn - 2) return 'warn';
  return 'ok';
}

const RANK = { ok: 0, warn: 1, crit: 2 };
const DOWN = new Set(['offline', 'error']);
const UP = new Set(['active', 'idle']);

export function createWatch({ store, scheduler, calls, feed, inbox = null, notify, config = {}, log = console }) {
  let st = { calls: {}, sessions: {}, ci: {}, disks: {}, agents: {}, failures: {}, primed: {} };
  const ready = store.read('notify-watch').then((v) => {
    if (v) st = { ...st, ...v };
  });
  const save = () => store.write('notify-watch', st);
  const critPercent = config.system?.diskCritPercent ?? 95;

  function feedView() {
    const data = scheduler.state.feed?.data;
    return data && feed ? feed.view(data) : null;
  }

  async function checkCalls() {
    if (!calls) return;
    const { open } = calls.list();
    const primed = st.primed.calls;
    for (const c of newCalls(st.calls, open)) {
      st.calls[c.id] = Date.now();
      if (!primed) continue;
      const who = [c.agentName, c.project].filter(Boolean).join(' · ');
      await notify('needs-you', {
        title: `${c.live ? 'Waiting on you' : 'Needs you'}: ${who || 'agent'}`,
        body: `${c.reason || 'Asked you something'}. ${clip(oneLine(c.text), 220)}`,
        url: '/#calls',
        // Per call, so a follow-up question always alerts. Calls already folds
        // the hook's and the Feed's copy of one question into a single call.
        key: c.id,
        repo: c.project || '',
        ...callActions(c),
      });
    }
    // Forget ids that are no longer open (keeps the file small).
    const openIds = new Set(open.map((c) => c.id));
    for (const id of Object.keys(st.calls)) if (!openIds.has(id)) delete st.calls[id];
    st.primed.calls = true;
  }

  async function checkSessions() {
    const v = feedView();
    if (!v) return;
    const primed = st.primed.sessions;
    for (const s of finishedSessions(st.sessions, v.sessions)) {
      if (!primed || s.aiSummaryPending) continue; // the summaries module sends it when ready
      const body = s.aiSummary || s.summary?.title || s.summary?.text || 'Finished its turn.';
      await notify('agent-done', {
        title: `${s.agentName} finished${s.project ? ` · ${s.project}` : ''}`,
        body: clip(oneLine(body), 300),
        url: '/#feed',
        key: `agent-done:${s.key}:${s.lastActivity}`,
        repo: s.project || '',
      });
    }
    st.sessions = Object.fromEntries(v.sessions.map((s) => [s.key, s.status]));
    st.primed.sessions = true;
  }

  async function checkTasks() {
    const v = feedView();
    if (!inbox || !v) return;
    const tasks = inbox.list();
    for (const [id, why] of Object.entries(stalledTasks(tasks, v.sessions, { minutes: config.watchers?.stuckMinutes }))) {
      const t = tasks.find((x) => x.id === id);
      await notify('task-stuck', {
        title: `${t.agentName} went silent on a task`,
        body: `${clip(t.title, 140)}. ${why} Open the Inbox to send it again.`,
        url: '/#inbox',
        key: `${id}:${t.deliveredAt}`,
        repo: t.project || t.deliveredTo?.project || '',
      });
    }
  }

  async function checkGithub(data) {
    if (!data?.configured) return;
    for (const r of ciTurnedRed(st.ci, data.repos)) {
      await notify('ci-failing', {
        title: `CI failing: ${r.name}`,
        body: `${r.ci.name || 'Workflow'} on ${r.defaultBranch}${r.commits?.[0] ? ` · ${clip(r.commits[0].message, 120)}` : ''}`,
        url: '/#dashboard',
        key: `${r.fullName}:${r.ci.url || ''}`,
        repo: r.name,
      });
    }
    // Only a finished result counts: a red repo that is re-running is still red.
    for (const r of data.repos) {
      if (r.ci?.state && (SETTLED.has(r.ci.state) || !st.ci[r.fullName])) st.ci[r.fullName] = r.ci.state;
    }
  }

  async function checkSystem(data) {
    if (!data?.disks) return;
    const warn = data.diskWarnPercent ?? 85;
    for (const d of data.disks) {
      const prev = st.disks[d.label];
      const level = diskLevel(d, prev, warn, critPercent);
      if (prev && RANK[level] > RANK[prev]) {
        await notify('disk', {
          title: `${d.label} disk ${level === 'crit' ? 'almost full' : 'filling up'}: ${d.percent}%`,
          body: `${(d.free / 1e9).toFixed(1)} GB free of ${(d.total / 1e9).toFixed(0)} GB (${d.path})`,
          url: '/#dashboard',
          key: `${d.label}:${level}`,
          urgent: level === 'crit',
        });
      }
      if (level === 'ok' && prev && prev !== 'ok') {
        await notify.clear('disk', `${d.label}:warn`);
        await notify.clear('disk', `${d.label}:crit`);
      }
      st.disks[d.label] = level;
    }
  }

  async function checkAgents(data) {
    for (const a of data?.agents || []) {
      const prev = st.agents[a.id];
      if (DOWN.has(a.state) && UP.has(prev)) {
        await notify('watcher-down', { title: `${a.name} is ${a.state}`, body: clip(a.summary || '', 300), url: '/#dashboard', key: `agent:${a.id}` });
      } else if (UP.has(a.state) && DOWN.has(prev)) {
        await notify.clear('watcher-down', `agent:${a.id}`);
      }
      st.agents[a.id] = a.state;
    }
  }

  async function checkCollector(id, s) {
    if (s.error) {
      st.failures[id] = (st.failures[id] || 0) + 1;
      if (st.failures[id] === FAIL_RUNS) {
        await notify('watcher-down', { title: `${id} watcher is failing`, body: clip(s.error, 300), url: '/#dashboard', key: `collector:${id}` });
      }
    } else if (st.failures[id]) {
      st.failures[id] = 0;
      await notify.clear('watcher-down', `collector:${id}`);
    }
  }

  async function onUpdate(id, s) {
    await ready;
    await checkCollector(id, s);
    if (!s.error) {
      if (id === 'feed') {
        await checkCalls();
        await checkSessions();
        await checkTasks();
      } else if (id === 'github') await checkGithub(s.data);
      else if (id === 'system') await checkSystem(s.data);
      else if (id === 'agents') await checkAgents(s.data);
    }
    await save();
  }

  // Runs every minute: a collector stuck in one run never reports an error.
  async function checkHung(now = Date.now()) {
    await ready;
    for (const [id, c] of scheduler.collectors) {
      const s = scheduler.state[id];
      const limit = Math.max(10 * 60_000, c.intervalSeconds * 3000);
      if (s?.running && s.lastAttempt && now - Date.parse(s.lastAttempt) > limit) {
        await notify('watcher-down', { title: `${id} watcher is stuck`, body: `No result for ${Math.round((now - Date.parse(s.lastAttempt)) / 60_000)} minutes.`, url: '/#dashboard', key: `hung:${id}` });
      } else if (!s?.running) {
        await notify.clear('watcher-down', `hung:${id}`);
      }
    }
  }

  return {
    ready,
    onUpdate,
    // On a fresh install, remember what is already open so only new items alert.
    async prime() {
      await ready;
      if (calls?.ready) await calls.ready;
      if (!st.primed.calls) await checkCalls();
      await save();
    },
    checkHung,
    // A bridge call is a live agent waiting: alert right away instead of at
    // the next Feed refresh.
    async onNewCall() {
      await ready;
      await checkCalls();
      await save();
    },
  };
}
