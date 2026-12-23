// Agent Inboxes: tasks you send to an agent from the console.
//
// A task moves queued -> delivered -> done (or cancelled):
//   queued     waiting for the agent to pick it up ("pending" on Watchers)
//   delivered  the agent has it and owes you a result ("owed")
//   done       the agent reported back, or you marked it done
//
// Delivery depends on the agent:
//   Claude Code  the bridge hook (bridge/ops-hook.mjs) claims the oldest
//                queued task when a session ends its turn, and hands it to
//                Claude as its next instruction. The next time that session
//                ends a turn, its final message is recorded as the result.
//   anything     a script can pull with GET /api/bridge/inbox?agent=<id>,
//   else         claim with POST /api/bridge/inbox/claim and report with
//                POST /api/bridge/inbox/<id>/report. Or copy the task from
//                the console, paste it into the agent, and mark it sent.
import crypto from 'node:crypto';
import path from 'node:path';
import { redact } from '../feed/read.mjs';

const FILE = 'inbox';
export const STATUSES = ['queued', 'delivered', 'done', 'cancelled'];
const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const clip = (t = '', n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const err = (status, message) => Object.assign(new Error(message), { status });
const firstLine = (t) => (t.split('\n').find((l) => l.trim()) || '').replace(/^[#*\s]+/, '').trim();
const sameProject = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/**
 * Tasks an agent picked up through the hook and then went silent on. The hook
 * reports back when the session ends its turn, so a quiet session with the
 * task still open was closed, crashed or lost its connection.
 * @returns {Record<string, string>} task id -> what happened
 */
export function stalledTasks(tasks, sessions, { minutes = 20, now = Date.now() } = {}) {
  const out = {};
  if (!sessions?.length) return out; // no Feed: nothing to judge by
  const limit = (minutes || 20) * 60_000;
  for (const t of tasks) {
    const sid = t.deliveredTo?.sessionId;
    if (t.status !== 'delivered' || t.delivery !== 'bridge' || !sid) continue;
    const s = sessions.find((x) => x.sessionId === sid);
    if (s) {
      if (s.status !== 'working' && s.status !== 'needs-you' && now - Math.max(Date.parse(s.lastActivity) || 0, Date.parse(t.deliveredAt)) > limit) out[t.id] = 'The session stopped without reporting back.';
    } else if (sessions.some((x) => x.agentId === t.agent) && now - Date.parse(t.deliveredAt) > Math.max(limit, 60 * 60_000)) {
      out[t.id] = 'The session that took this is gone.';
    }
  }
  return out;
}

export function createInbox({ store, keepDays = 30, now = () => Date.now(), onDone = null, log = console }) {
  let tasks = [];
  const loaded = store.read(FILE, { tasks: [] }).then((v) => {
    tasks = Array.isArray(v?.tasks) ? v.tasks : [];
  });
  let chain = Promise.resolve();
  // Serialize every change so a claim and a tap never interleave.
  const mutate = (fn) => {
    const next = chain.then(async () => {
      await loaded;
      const out = await fn();
      const cutoff = now() - keepDays * 86400_000;
      tasks = tasks.filter((t) => t.status === 'queued' || t.status === 'delivered' || Date.parse(t.doneAt || t.updatedAt) > cutoff).slice(-500);
      await store.write(FILE, { tasks });
      return out;
    });
    chain = next.catch(() => {});
    return next;
  };
  const iso = () => new Date(now()).toISOString();
  const finished = async (t) => {
    if (!onDone) return;
    try {
      await onDone({ ...t });
    } catch (e) {
      log.warn?.(`[inbox] onDone: ${e.message}`);
    }
  };

  function list({ agent, status } = {}) {
    return tasks
      .filter((t) => (!agent || t.agent === agent) && (!status || t.status === status))
      .map((t) => ({ ...t }));
  }

  async function add(input = {}, { agents = [] } = {}) {
    const agent = str(input.agent, 60);
    const text = str(input.text, 8000);
    if (!agent) throw err(400, 'pick an agent');
    if (!text) throw err(400, 'write the task');
    const known = agents.find((a) => a.id === agent);
    if (agents.length && !known) throw err(400, `unknown agent "${agent}"`);
    return mutate(() => {
      const t = {
        id: `t_${crypto.randomBytes(6).toString('hex')}`,
        agent,
        agentName: known?.name || agent,
        title: clip(firstLine(text), 140),
        text,
        project: str(input.project, 120),
        status: 'queued',
        createdAt: iso(),
        updatedAt: iso(),
      };
      tasks.push(t);
      return { ...t };
    });
  }

  /**
   * Called by the bridge when an agent session ends a turn. First closes any
   * task this session was working on (its final message is the result), then
   * hands it the oldest queued task for this agent and project, if any.
   */
  async function claim({ agent, sessionId = '', cwd = '', lastMessage = '', closeOnly = false } = {}) {
    agent = str(agent, 60);
    if (!agent) throw err(400, 'agent required');
    sessionId = str(sessionId, 120);
    const project = cwd ? path.basename(str(cwd, 500)) : '';
    const closed = [];
    const out = await mutate(() => {
      if (sessionId && lastMessage) {
        for (const t of tasks) {
          if (t.status === 'delivered' && t.agent === agent && t.deliveredTo?.sessionId === sessionId) {
            t.status = 'done';
            t.doneAt = iso();
            t.updatedAt = t.doneAt;
            t.result = clip(redact(str(lastMessage, 20000)), 4000);
            t.closedBy = 'agent';
            closed.push({ ...t });
          }
        }
      }
      if (closeOnly) return { task: null };
      const next = tasks.find((t) => t.status === 'queued' && t.agent === agent && (!t.project || (project && sameProject(t.project, project))));
      if (!next) return { task: null };
      next.status = 'delivered';
      next.deliveredAt = iso();
      next.updatedAt = next.deliveredAt;
      next.delivery = 'bridge';
      next.deliveredTo = { sessionId: sessionId || null, project: project || null };
      return { task: { id: next.id, title: next.title, text: next.text, project: next.project } };
    });
    for (const t of closed) await finished(t);
    return { ...out, closed: closed.length };
  }

  /** A script (or the agent itself) reports a task's result. */
  async function report(id, { status = 'done', result = '' } = {}) {
    if (!['done', 'cancelled'].includes(status)) throw err(400, 'status must be done or cancelled');
    let done = null;
    const out = await mutate(() => {
      const t = tasks.find((x) => x.id === id);
      if (!t) throw err(404, 'no such task');
      if (t.status === 'done' || t.status === 'cancelled') throw err(409, `already ${t.status}`);
      t.status = status;
      t.doneAt = iso();
      t.updatedAt = t.doneAt;
      t.result = clip(redact(str(result, 20000)), 4000);
      t.closedBy = 'agent';
      if (status === 'done') done = { ...t };
      return { ...t };
    });
    if (done) await finished(done);
    return out;
  }

  /** Console actions: sent (you pasted it yourself), done, cancel, requeue. */
  async function update(id, { action, result } = {}) {
    let done = null;
    const out = await mutate(() => {
      const t = tasks.find((x) => x.id === id);
      if (!t) throw err(404, 'no such task');
      const at = iso();
      if (action === 'sent') {
        if (t.status !== 'queued') throw err(409, `already ${t.status}`);
        Object.assign(t, { status: 'delivered', deliveredAt: at, delivery: 'manual', deliveredTo: null });
      } else if (action === 'done') {
        if (t.status === 'done') throw err(409, 'already done');
        Object.assign(t, { status: 'done', doneAt: at, closedBy: 'you' });
        const note = str(result, 4000);
        if (note) t.result = note;
        done = { ...t };
      } else if (action === 'cancel') {
        if (t.status === 'done' || t.status === 'cancelled') throw err(409, `already ${t.status}`);
        Object.assign(t, { status: 'cancelled', doneAt: at, closedBy: 'you' });
      } else if (action === 'requeue') {
        Object.assign(t, { status: 'queued', createdAt: at });
        for (const k of ['deliveredAt', 'deliveredTo', 'delivery', 'doneAt', 'result', 'closedBy']) delete t[k];
      } else {
        throw err(400, 'bad action');
      }
      t.updatedAt = at;
      return { ...t };
    });
    if (done) await finished(done);
    return out;
  }

  async function remove(id) {
    return mutate(() => {
      const before = tasks.length;
      tasks = tasks.filter((t) => t.id !== id);
      if (tasks.length === before) throw err(404, 'no such task');
      return { ok: true };
    });
  }

  /** Per-agent counts for Watchers and the tile. */
  function summary() {
    const byAgent = {};
    let pending = 0;
    let owed = 0;
    const dayAgo = now() - 86400_000;
    let done24h = 0;
    for (const t of tasks) {
      const a = (byAgent[t.agent] ||= { pending: 0, owed: 0, oldestPendingAt: null, oldestOwedAt: null });
      if (t.status === 'queued') {
        pending += 1;
        a.pending += 1;
        if (!a.oldestPendingAt || t.createdAt < a.oldestPendingAt) a.oldestPendingAt = t.createdAt;
      } else if (t.status === 'delivered') {
        owed += 1;
        a.owed += 1;
        if (!a.oldestOwedAt || t.deliveredAt < a.oldestOwedAt) a.oldestOwedAt = t.deliveredAt;
      } else if (t.status === 'done' && Date.parse(t.doneAt) > dayAgo) {
        done24h += 1;
      }
    }
    return { pending, owed, done24h, byAgent };
  }

  return { ready: loaded, list, add, claim, report, update, remove, summary };
}
