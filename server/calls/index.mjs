// Stage 3: Calls, the decisions agents are waiting on.
//
// Two sources:
//   feed    Needs-you items the Feed spots in transcripts. The agent folders
//           are mounted read-only, so the console can't write back into a
//           session. Answering one records your decision, clears the item
//           and hands you the text to paste where the agent is running.
//   bridge  Calls posted live by the optional Claude Code hook
//           (bridge/ops-hook.mjs). The hook holds the agent open and polls
//           the console, so a tap here goes straight back into the session.
import path from 'node:path';
import crypto from 'node:crypto';
import { looksLikeAsk } from '../feed/classify.mjs';
import { redact } from '../feed/read.mjs';
import { parseOptions, askUserQuestionOptions, PLAN_OPTIONS, PERMISSION_OPTIONS } from './options.mjs';

const FILE = 'calls';
const LIVE_MS = 45_000; // a hook that polled this recently is still holding the agent
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const clip = (t = '', n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

export function createCalls({ store, feedView = () => null, feedAck = async () => {}, docket, keepDays = 14, maxWaitSeconds = 3600 }) {
  let calls = [];
  const loaded = store.read(FILE, { calls: [] }).then((v) => {
    calls = Array.isArray(v?.calls) ? v.calls : [];
  });
  const waiters = new Map(); // call id -> Set of resolve()
  const newListeners = [];
  let chain = Promise.resolve();
  const save = () => {
    const next = chain.then(async () => {
      const cutoff = Date.now() - keepDays * 86400_000;
      calls = calls.filter((c) => c.status === 'open' || Date.parse(c.resolvedAt || c.createdAt) > cutoff).slice(-300);
      await store.write(FILE, { calls });
    });
    chain = next.catch(() => {});
    return next;
  };
  const wake = (id) => {
    for (const fn of waiters.get(id) || []) fn();
    waiters.delete(id);
  };
  const isLive = (c) => Boolean(c.source === 'bridge' && c.status === 'open' && c.lastPolledAt && Date.now() - Date.parse(c.lastPolledAt) < LIVE_MS);

  // ---- bridge side --------------------------------------------------------
  async function register(body = {}) {
    await loaded;
    const event = str(body.hook_event_name || body.event, 40);
    const sessionId = str(body.session_id, 120);
    const cwd = str(body.cwd, 500);
    let kind;
    let text;
    let options;
    if (event === 'Stop' || event === 'SubagentStop') {
      text = str(body.last_assistant_message, 20000);
      if (!text.trim() || !looksLikeAsk(text)) return { wait: false };
      kind = 'question';
      options = parseOptions(text);
    } else if (event === 'PermissionRequest') {
      const tool = str(body.tool_name, 80);
      const input = body.tool_input && typeof body.tool_input === 'object' ? body.tool_input : {};
      if (tool === 'ExitPlanMode') {
        kind = 'plan';
        text = `Plan ready for approval:\n\n${str(input.plan, 20000)}`;
        options = PLAN_OPTIONS;
      } else if (tool === 'AskUserQuestion') {
        kind = 'question';
        text = (input.questions || []).map((q) => q.question).join('\n\n') || 'The agent is asking you a question.';
        options = askUserQuestionOptions(input);
      } else {
        kind = 'permission';
        const detail = input.command || input.file_path || input.path || input.url || input.pattern || JSON.stringify(input).slice(0, 400);
        text = `${tool} wants to run:\n\n${detail}`;
        options = PERMISSION_OPTIONS;
      }
    } else {
      throw Object.assign(new Error('unsupported event'), { status: 400 });
    }
    text = redact(text);

    const now = new Date().toISOString();
    // A newer question from the same session replaces any older open one.
    const same = calls.find((c) => c.status === 'open' && c.source === 'bridge' && c.sessionId === sessionId && c.text === text);
    if (same) {
      same.lastPolledAt = now;
      await save();
      return { id: same.id, wait: true };
    }
    for (const c of calls) {
      if (c.status === 'open' && c.source === 'bridge' && sessionId && c.sessionId === sessionId) {
        c.status = 'superseded';
        c.resolvedAt = now;
        wake(c.id);
      }
    }
    const call = {
      id: `c_${crypto.randomBytes(8).toString('hex')}`,
      source: 'bridge',
      event,
      kind,
      sessionId,
      agentName: str(body.agent, 60) || 'Claude Code',
      project: cwd ? path.basename(cwd) : '',
      reason: { question: 'Asked you a question', plan: 'Plan waiting for approval', permission: 'Wants permission' }[kind],
      text: clip(text, 8000),
      options,
      createdAt: now,
      lastPolledAt: now,
      status: 'open',
    };
    calls.push(call);
    await save();
    // Fire-and-forget: the phone alert must never hold up the hook.
    for (const fn of newListeners) Promise.resolve().then(() => fn({ ...call, live: true })).catch(() => {});
    return { id: call.id, wait: true };
  }

  // Long poll: resolves as soon as the call is answered, or after waitMs.
  async function poll(id, waitMs = 25_000) {
    await loaded;
    let call = calls.find((c) => c.id === id);
    if (!call) return null;
    if (call.status === 'open') {
      call.lastPolledAt = new Date().toISOString();
      await new Promise((resolve) => {
        const set = waiters.get(id) || new Set();
        const done = () => { clearTimeout(t); set.delete(done); resolve(); };
        const t = setTimeout(done, Math.min(waitMs, 30_000));
        set.add(done);
        waiters.set(id, set);
      });
      call = calls.find((c) => c.id === id);
      if (call.status === 'open') call.lastPolledAt = new Date().toISOString();
    }
    if (call.status === 'answered' && !call.delivered) {
      call.delivered = true;
      call.deliveredAt = new Date().toISOString();
      await save();
    }
    return { id: call.id, status: call.status, answer: call.answer, behavior: call.behavior };
  }

  // The hook gave up waiting (timeout or the user typed at the terminal).
  async function release(id) {
    await loaded;
    const call = calls.find((c) => c.id === id);
    if (call && call.status === 'open') {
      call.lastPolledAt = null;
      await save();
    }
    return { ok: Boolean(call) };
  }

  // ---- console side -------------------------------------------------------
  function feedCalls() {
    const v = feedView();
    if (!v?.needsYou) return [];
    const bridged = new Set(calls.filter((c) => c.status === 'open' && c.source === 'bridge' && c.sessionId).map((c) => c.sessionId));
    const handled = new Set(calls.filter((c) => c.source === 'feed').map((c) => c.id));
    return v.needsYou
      .filter((n) => !(n.sessionId && bridged.has(n.sessionId)) && !handled.has(n.id))
      .map((n) => {
        const kind = /plan/i.test(n.reason) ? 'plan' : /permission/i.test(n.reason) ? 'permission' : 'question';
        return {
          id: n.id,
          source: 'feed',
          kind,
          sessionKey: n.sessionKey,
          sessionId: n.sessionId || null,
          agentName: n.agentName,
          project: n.project,
          reason: n.reason,
          text: n.text,
          // A stuck permission prompt can only be answered at the terminal.
          options: kind === 'plan' ? PLAN_OPTIONS : kind === 'question' ? parseOptions(n.text) : [],
          createdAt: n.ts,
          status: 'open',
        };
      });
  }

  function list() {
    const open = [
      ...calls.filter((c) => c.status === 'open').map((c) => ({ ...c, live: isLive(c) })),
      ...feedCalls().map((c) => ({ ...c, live: false })),
    ].sort((a, b) => Number(b.live) - Number(a.live) || Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
    const recent = calls
      .filter((c) => c.status !== 'open')
      .sort((a, b) => Date.parse(b.resolvedAt || b.createdAt) - Date.parse(a.resolvedAt || a.createdAt))
      .slice(0, 25);
    return { open, recent };
  }

  function summary() {
    const { open } = list();
    return { open: open.length, live: open.filter((c) => c.live).length };
  }

  /**
   * action: 'answer' (with option key or free text), 'dismiss', or 'defer'
   * (adds it to the Docket and lets the agent stop).
   */
  async function resolve(id, { action = 'answer', option, text } = {}) {
    await loaded;
    let call = calls.find((c) => c.id === id);
    if (!call) {
      const fromFeed = feedCalls().find((c) => c.id === id);
      if (!fromFeed) throw Object.assign(new Error('no such call (it may have been answered already)'), { status: 404 });
      call = { ...fromFeed };
      calls.push(call);
    }
    if (call.status !== 'open') throw Object.assign(new Error(`already ${call.status}`), { status: 409 });
    const wasLive = isLive(call);
    const now = new Date().toISOString();

    if (action === 'answer') {
      const opt = option ? call.options?.find((o) => o.key === option) : null;
      if (option && !opt) throw Object.assign(new Error('unknown option'), { status: 400 });
      const free = str(text, 4000).trim();
      const answer = opt && free ? `${opt.answer}\n\n${free}` : opt ? opt.answer : free;
      if (!answer) throw Object.assign(new Error('pick an option or type an answer'), { status: 400 });
      call.status = 'answered';
      call.answer = answer;
      // A typed reply to a plan or permission prompt with no option picked
      // goes back as a refusal carrying your message.
      call.behavior = opt?.behavior ?? (call.kind === 'question' ? undefined : 'deny');
    } else if (action === 'dismiss') {
      call.status = 'dismissed';
    } else if (action === 'defer') {
      if (!docket) throw Object.assign(new Error('docket unavailable'), { status: 500 });
      const item = await docket.add(
        {
          title: clip(firstLine(call.text) || call.reason || 'Agent question', 200),
          notes: [call.text, str(text, 4000).trim()].filter(Boolean).join('\n\n— note —\n'),
          project: call.project || '',
        },
        { type: 'call', ref: call.id, agent: call.agentName, sessionKey: call.sessionKey || null },
      );
      call.status = 'deferred';
      call.docketId = item.id;
    } else {
      throw Object.assign(new Error('bad action'), { status: 400 });
    }
    call.resolvedAt = now;
    call.delivery = call.source === 'bridge' && wasLive && call.status === 'answered' ? 'live' : call.status === 'answered' ? 'copy' : null;
    wake(call.id);

    // Clear the matching Feed item so it stops nagging there too.
    const v = feedView();
    const feedIds = new Set();
    if (call.source === 'feed') feedIds.add(call.id);
    if (call.sessionId && v?.needsYou) for (const n of v.needsYou) if (n.sessionId === call.sessionId) feedIds.add(n.id);
    if (feedIds.size) await feedAck([...feedIds], true);
    await save();
    return { ...call, live: false };
  }

  // fn(call) runs after the bridge registers a new call (stage 4 alerts).
  const onNew = (fn) => newListeners.push(fn);

  return { ready: loaded, register, poll, release, list, summary, resolve, onNew };
}

const firstLine = (t = '') => (t.split('\n').find((l) => l.trim() && !/^plan ready/i.test(l)) || '').replace(/^[#*\s]+/, '').trim();
