// Stage 2 collector: reads recent sessions from every agent adapter that
// offers sessions(), classifies them, and keeps per-item "done" marks so a
// Needs-you item you've handled stops nagging.
import path from 'node:path';
import crypto from 'node:crypto';
import { AGENT_TYPES, loadAgentDefinitions } from '../agents/index.mjs';
import { cachedParse, redact } from './read.mjs';
import { classifySession } from './classify.mjs';

const ACKS = 'feed-acks';

export function createFeed(config, store) {
  const cfg = config.feed;
  let acks = {};
  const loaded = store.read(ACKS, {}).then((v) => {
    acks = v || {};
  });

  async function saveAcks() {
    // Keep the file small: forget marks older than two weeks.
    const cutoff = Date.now() - 14 * 86400_000;
    for (const [k, v] of Object.entries(acks)) if (Date.parse(v) < cutoff) delete acks[k];
    await store.write(ACKS, acks);
  }

  function sanitizeEntry(e) {
    const out = { ...e };
    for (const k of ['title', 'text', 'output']) if (out[k]) out[k] = redact(out[k]);
    return out;
  }

  async function run() {
    await loaded;
    const defs = (await loadAgentDefinitions(config.agents)).filter((d) => d.enabled !== false);
    const sinceMs = Date.now() - cfg.windowHours * 3600_000;
    const candidates = [];
    for (const def of defs) {
      const adapter = AGENT_TYPES[def.type]?.(def);
      if (!adapter?.sessions) continue;
      try {
        const list = await adapter.sessions({ sinceMs, tailBytes: cfg.tailBytes });
        for (const s of list) candidates.push({ ...s, agentId: def.id || def.type, agentName: def.name || def.type, kind: def.type });
      } catch (err) {
        console.warn(`[feed] ${def.id}: ${err.message}`);
      }
    }
    candidates.sort((a, b) => b.mtime - a.mtime);

    const sessions = [];
    for (const c of candidates.slice(0, cfg.maxSessions)) {
      let parsed;
      try {
        parsed = await cachedParse(c.file, c, () => c.parse());
      } catch (err) {
        sessions.push({ key: keyFor(c), agentId: c.agentId, agentName: c.agentName, project: c.project, status: 'error', error: err.message, lastActivity: new Date(c.mtime).toISOString(), entries: [] });
        continue;
      }
      if (!parsed.events.length) continue;
      const result = classifySession(parsed.events, { lastModified: c.mtime });
      const key = keyFor(c);
      const entries = result.entries.slice(-cfg.maxEntriesPerSession).map((e) => sanitizeEntry({ ...e, id: `${key}:${e.id}` }));
      sessions.push({
        key,
        agentId: c.agentId,
        agentName: c.agentName,
        kind: c.kind,
        project: parsed.meta.cwd ? path.basename(parsed.meta.cwd) : c.project,
        branch: parsed.meta.branch,
        sessionId: parsed.meta.sessionId || null,
        title: parsed.meta.title ? redact(parsed.meta.title) : null,
        truncated: parsed.truncated,
        status: result.status,
        lastActivity: result.lastActivity,
        needsYou: result.needsYou ? sanitizeEntry({ ...result.needsYou, id: `${key}:${result.needsYou.id}` }) : null,
        summary: result.summary ? sanitizeEntry(result.summary) : null,
        lastPrompt: result.lastPrompt ? redact(result.lastPrompt) : null,
        counts: result.counts,
        entries,
      });
    }
    return { sessions, windowHours: cfg.windowHours };
  }

  // Applies "done" marks. Called on every read so marks show up immediately.
  function view(data) {
    if (!data) return data;
    const sessions = data.sessions.map((s) => {
      const acked = Boolean(s.needsYou && acks[s.needsYou.id]);
      return { ...s, needsYou: s.needsYou ? { ...s.needsYou, acked } : null, status: s.status === 'needs-you' && acked ? 'idle' : s.status };
    });
    const needsYou = sessions
      .filter((s) => s.needsYou && !s.needsYou.acked)
      .map((s) => ({ ...s.needsYou, sessionKey: s.key, sessionId: s.sessionId || null, agentName: s.agentName, project: s.project }));
    const totals = { sessions: sessions.length, needsYou: needsYou.length, working: 0, key24h: 0 };
    const dayAgo = Date.now() - 86400_000;
    for (const s of sessions) {
      if (s.status === 'working') totals.working += 1;
      totals.key24h += s.entries.filter((e) => e.category === 'key' && Date.parse(e.ts) > dayAgo).length;
    }
    return { ...data, sessions, needsYou, totals };
  }

  return {
    collector: {
      id: 'feed',
      intervalSeconds: cfg.refreshSeconds,
      run,
      // /api/state carries only this light summary; /api/feed has the rest.
      summarize(data) {
        const v = view(data);
        if (!v) return v;
        return {
          totals: v.totals,
          needsYou: v.needsYou.slice(0, 20),
          sessions: v.sessions.slice(0, 12).map(({ entries, ...rest }) => rest),
        };
      },
    },
    view,
    async ack(ids, done = true) {
      await loaded;
      for (const id of ids) {
        if (done) acks[id] = new Date().toISOString();
        else delete acks[id];
      }
      await saveAcks();
    },
  };
}

function keyFor(c) {
  return `${c.agentId}-${crypto.createHash('sha1').update(c.file).digest('hex').slice(0, 10)}`;
}
