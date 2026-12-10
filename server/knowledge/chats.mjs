// Past agent chats for search: your prompts and the agents' replies (no tool
// output) from Claude Code JSONL, Gemini CLI and Antigravity, going back
// SEARCH_CHAT_DAYS. Transcripts are read the same tail-bounded, read-only way
// as the Feed, redacted, and kept in /data/chat-index.json so a restart
// doesn't re-read every log. A session is re-read only when it changes.
import crypto from 'node:crypto';
import path from 'node:path';
import { AGENT_TYPES, loadAgentDefinitions } from '../agents/index.mjs';
import { redact } from '../feed/read.mjs';
import { parseQuery, scoreDoc, topN } from './search.mjs';

const FILE = 'chat-index';

export function sessionKey(agentId, file) {
  return `${agentId}-${crypto.createHash('sha1').update(file).digest('hex').slice(0, 10)}`;
}

// Keeps the newest messages that fit in maxChars.
export function extractMessages(events = [], maxChars = 48_000) {
  const msgs = [];
  for (const e of events) {
    if (e.type === 'prompt' && e.text?.trim()) msgs.push({ role: 'user', ts: e.ts || null, text: redact(e.text.trim()).slice(0, 6000) });
    else if (e.type === 'text' && e.role === 'assistant' && e.text?.trim()) msgs.push({ role: 'agent', ts: e.ts || null, text: redact(e.text.trim()).slice(0, 6000) });
  }
  const out = [];
  let used = 0;
  for (let i = msgs.length - 1; i >= 0 && used < maxChars; i -= 1) {
    out.unshift(msgs[i]);
    used += msgs[i].text.length;
  }
  return out;
}

export function createChats(config, store, { log = console } = {}) {
  const cfg = config.search;
  let sessions = {}; // key -> { key, agentId, agentName, project, title, lastActivity, stamp, messages, text }
  const loaded = store.read(FILE, { sessions: {} }).then((v) => {
    sessions = v?.sessions || {};
    for (const s of Object.values(sessions)) s.text = joinText(s.messages);
  });

  const joinText = (messages = []) => messages.map((m) => m.text).join('\n');

  async function run() {
    await loaded;
    if (!cfg.chatDays) return { sessions: 0, message: 'Chat search off (SEARCH_CHAT_DAYS=0)' };
    const defs = (await loadAgentDefinitions(config.agents)).filter((d) => d.enabled !== false);
    const sinceMs = Date.now() - cfg.chatDays * 86400_000;
    const seen = new Set();
    let parsed = 0;
    let pending = 0;
    for (const def of defs) {
      const adapter = AGENT_TYPES[def.type]?.(def);
      if (!adapter?.sessions) continue;
      let list = [];
      try {
        list = await adapter.sessions({ sinceMs, tailBytes: cfg.chatTailBytes });
      } catch (err) {
        log.warn?.(`[chats] ${def.id}: ${err.message}`);
        continue;
      }
      list.sort((a, b) => b.mtime - a.mtime);
      for (const c of list) {
        const agentId = def.id || def.type;
        const key = sessionKey(agentId, c.file);
        seen.add(key);
        const stamp = `${c.mtime}:${c.size ?? ''}`;
        if (sessions[key]?.stamp === stamp) continue;
        if (parsed >= cfg.chatParsePerRun) {
          pending += 1;
          continue;
        }
        parsed += 1;
        try {
          const p = await c.parse();
          const messages = extractMessages(p.events, cfg.chatMaxChars);
          if (!messages.length) {
            sessions[key] = { key, stamp, agentId, empty: true };
            continue;
          }
          sessions[key] = {
            key,
            stamp,
            agentId,
            agentName: def.name || def.type,
            project: p.meta?.cwd ? path.basename(p.meta.cwd) : c.project || '',
            title: p.meta?.title ? redact(p.meta.title).slice(0, 200) : null,
            lastActivity: new Date(c.mtime).toISOString(),
            truncated: Boolean(p.truncated),
            messages,
            text: joinText(messages),
          };
        } catch (err) {
          log.warn?.(`[chats] ${c.file}: ${err.message}`);
          sessions[key] = { key, stamp, agentId, empty: true, error: err.message };
        }
      }
    }
    // Drop sessions that aged out or whose files are gone, and cap the total.
    for (const k of Object.keys(sessions)) if (!seen.has(k)) delete sessions[k];
    const live = Object.values(sessions).filter((s) => !s.empty);
    if (live.length > cfg.chatMaxSessions) {
      live.sort((a, b) => String(a.lastActivity).localeCompare(String(b.lastActivity)));
      for (const s of live.slice(0, live.length - cfg.chatMaxSessions)) delete sessions[s.key];
    }
    if (parsed) {
      const out = {};
      for (const [k, s] of Object.entries(sessions)) {
        const { text, ...rest } = s;
        out[k] = rest;
      }
      await store.write(FILE, { sessions: out });
    }
    return { sessions: count(), parsed, pending, days: cfg.chatDays };
  }

  const count = () => Object.values(sessions).filter((s) => !s.empty).length;

  function search(q, limit = 20) {
    const terms = parseQuery(q);
    const out = [];
    for (const s of Object.values(sessions)) {
      if (s.empty) continue;
      const r = scoreDoc(terms, { title: s.title || '', text: s.text || '', extra: `${s.project} ${s.agentName}` });
      if (r) out.push({ ...r, ts: s.lastActivity, key: s.key, agent: s.agentName, project: s.project, title: s.title });
    }
    return topN(out, limit);
  }

  function get(key) {
    const s = sessions[key];
    if (!s || s.empty) return null;
    const { text, ...rest } = s;
    return rest;
  }

  return {
    ready: loaded,
    collector: { id: 'chats', intervalSeconds: cfg.chatRefreshSeconds, run, summarize: (d) => ({ ...(d || {}), sessions: count() }) },
    search,
    get,
    count,
  };
}
