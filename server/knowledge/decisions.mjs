// Decisions Log: every settled call (answered, dismissed or sent to the
// Docket) plus decisions you log by hand. Calls themselves are pruned after
// CALLS_KEEP_DAYS; this log keeps them for good in /data/decisions.json.
import crypto from 'node:crypto';
import { parseQuery, scoreDoc, topN } from './search.mjs';

const FILE = 'decisions';
const MAX_ITEMS = 20_000;
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

export function fromCall(c) {
  if (!c || !c.id || ['open', 'superseded', 'closed'].includes(c.status)) return null;
  return {
    id: c.id,
    source: 'call',
    status: c.status, // answered | dismissed | deferred
    kind: c.kind || 'question',
    question: str(c.text, 8000),
    reason: str(c.reason, 200),
    answer: c.status === 'answered' ? str(c.answer, 8000) : c.status === 'deferred' ? 'Moved to the Docket' : 'Dismissed',
    agent: str(c.agentName, 60) || 'Agent',
    project: str(c.project, 120),
    sessionKey: c.sessionKey || null,
    delivery: c.delivery || null,
    askedAt: c.createdAt || null,
    decidedAt: c.resolvedAt || new Date().toISOString(),
  };
}

export function createDecisions(store) {
  let items = [];
  const loaded = store.read(FILE, { items: [] }).then((v) => {
    items = Array.isArray(v?.items) ? v.items : [];
  });
  let chain = Promise.resolve();
  const save = () => {
    const next = chain.then(() => {
      if (items.length > MAX_ITEMS) items = items.slice(-MAX_ITEMS);
      return store.write(FILE, { items });
    });
    chain = next.catch(() => {});
    return next;
  };

  async function record(call) {
    await loaded;
    const d = fromCall(call);
    if (!d) return null;
    const i = items.findIndex((x) => x.id === d.id);
    if (i === -1) items.push(d);
    else items[i] = { ...items[i], ...d };
    await save();
    return d;
  }

  // Calls settled before this feature existed (or while it was off).
  async function backfill(calls = []) {
    await loaded;
    const have = new Set(items.map((x) => x.id));
    let n = 0;
    for (const c of calls) {
      const d = fromCall(c);
      if (d && !have.has(d.id)) {
        items.push(d);
        n += 1;
      }
    }
    if (n) {
      items.sort((a, b) => String(a.decidedAt).localeCompare(String(b.decidedAt)));
      await save();
    }
    return n;
  }

  async function add(body = {}, { reason = 'Logged by hand', source = 'manual' } = {}) {
    await loaded;
    const question = str(body.question || body.title, 4000).trim();
    const answer = str(body.answer, 8000).trim();
    if (!question || !answer) throw Object.assign(new Error('question and answer are required'), { status: 400 });
    const d = {
      id: `dec_${crypto.randomBytes(6).toString('hex')}`,
      source,
      status: 'answered',
      kind: 'decision',
      question,
      reason,
      answer,
      agent: str(body.agent, 60).trim() || 'You',
      project: str(body.project, 120).trim(),
      askedAt: null,
      decidedAt: new Date().toISOString(),
    };
    items.push(d);
    await save();
    return d;
  }

  async function remove(id) {
    await loaded;
    const before = items.length;
    items = items.filter((x) => x.id !== id);
    if (items.length !== before) await save();
    return { ok: items.length !== before };
  }

  function list({ q = '', project = '', agent = '', limit = 100, offset = 0 } = {}) {
    let rows = items.filter((d) => (!project || d.project === project) && (!agent || d.agent === agent));
    if (q.trim()) {
      const hits = search(q, { rows, limit: 500 });
      rows = hits.map((h) => h.item);
    } else {
      rows = [...rows].sort((a, b) => String(b.decidedAt).localeCompare(String(a.decidedAt)));
    }
    const facets = {
      projects: count(items.map((d) => d.project).filter(Boolean)),
      agents: count(items.map((d) => d.agent)),
    };
    return { total: rows.length, items: rows.slice(offset, offset + Math.min(5000, limit)), facets };
  }

  function search(q, { rows = items, limit = 20 } = {}) {
    const terms = parseQuery(q);
    const out = [];
    for (const d of rows) {
      const s = scoreDoc(terms, { title: d.answer, text: d.question, extra: `${d.project} ${d.agent}` });
      if (s) out.push({ ...s, ts: d.decidedAt, item: d });
    }
    return topN(out, limit);
  }

  function summary() {
    const week = Date.now() - 7 * 86400_000;
    const latest = items.reduce((m, d) => (String(d.decidedAt) > m ? String(d.decidedAt) : m), '');
    return {
      total: items.length,
      last7d: items.filter((d) => Date.parse(d.decidedAt) > week).length,
      latestAt: latest || null,
    };
  }

  return { ready: loaded, record, backfill, add, remove, list, search, summary };
}

function count(values) {
  const m = new Map();
  for (const v of values) m.set(v, (m.get(v) || 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n }));
}
