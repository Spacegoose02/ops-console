// End-of-session summaries. When an agent session stops working, this turns
// its transcript into one short "what was done / what changed / what needs
// you" card, using a configurable LLM (Ollama or any OpenAI-compatible
// server). Results are cached in the data volume, keyed by session and the
// transcript's last-modified time, so each finished stretch of work is
// summarized once. Without a model, a heuristic summary built from the
// classified feed is used instead.
import { redact } from '../feed/read.mjs';

const CACHE = 'agent-summaries';
const RETRY_MS = 10 * 60_000;
const NOTIFY_RECENT_MS = 30 * 60_000;

const clip = (t = '', n) => {
  const s = String(t).replace(/\s+\n/g, '\n').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const base = (f) => String(f).split(/[\\/]/).filter(Boolean).slice(-2).join('/');

export function resolveApi(cfg) {
  if (cfg.api === 'ollama' || cfg.api === 'openai') return cfg.api;
  return /\/v1\/?$/.test(cfg.url) || cfg.apiKey ? 'openai' : 'ollama';
}

// ---- input ----------------------------------------------------------------

/**
 * Compact, redacted transcript for the model: your prompts, the agent's
 * end-of-turn messages, pushes/PRs, failures and what it's waiting on. Routine
 * narration is kept short. Built from the end so the newest work always fits.
 */
export function buildTranscript(result, meta = {}, maxChars = 12000) {
  const lines = [];
  for (const e of result.entries) {
    if (e.category === 'prompt') lines.push(`YOU: ${clip(e.text || e.title, 800)}`);
    else if (e.category === 'needs-you') lines.push(`AGENT, WAITING ON YOU: ${clip(e.text || e.title, 1500)}`);
    else if (e.category === 'key' && e.final) lines.push(`AGENT (end of turn): ${clip(e.text || e.title, 2500)}`);
    else if (e.category === 'key' && e.url) lines.push(`PR: ${e.title} ${e.url}`);
    else if (e.category === 'key' && e.isError) lines.push(`ERROR: ${clip(e.text || e.title, 400)}`);
    else if (e.category === 'key') lines.push(`RAN: ${clip(e.title, 200)}`);
    else if (e.category === 'command' && e.isError) lines.push(`RAN (failed): ${clip(e.title, 200)}`);
    else if (e.category === 'routine' && !e.tool && e.text) lines.push(`AGENT: ${clip(e.text, 240)}`);
  }
  const head = [
    meta.project && `Project: ${meta.project}`,
    meta.branch && `Branch: ${meta.branch}`,
    meta.title && `Session title: ${meta.title}`,
    result.digest?.filesChanged?.length && `Files edited: ${result.digest.filesChanged.map(base).join(', ')}`,
  ].filter(Boolean);
  const budget = Math.max(1000, maxChars - head.join('\n').length);
  const kept = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (used + lines[i].length + 1 > budget) {
      kept.unshift('[earlier conversation omitted]');
      break;
    }
    kept.unshift(lines[i]);
    used += lines[i].length + 1;
  }
  return redact([...head, '', ...kept].join('\n'));
}

// ---- heuristic fallback ---------------------------------------------------

// The summary text minus its first line, which is already the headline.
const rest = (s) => {
  if (!s?.text) return '';
  const t = s.text.trim();
  const first = t.split('\n').find((l) => l.trim()) || '';
  return (s.title && s.title.startsWith(first.slice(0, 40)) ? t.slice(t.indexOf(first) + first.length) : t).trim();
};

export function heuristicSummary(result) {
  const s = result.summary;
  const d = result.digest || { filesChanged: [], prs: [], keyCommands: [], errors: 0 };
  const changed = [
    ...d.prs.map((p) => p.title),
    ...d.keyCommands.slice(-3),
    ...(d.filesChanged.length ? [`Edited ${d.filesChanged.length} file${d.filesChanged.length === 1 ? '' : 's'}: ${d.filesChanged.slice(-4).map(base).join(', ')}${d.filesChanged.length > 4 ? ', …' : ''}`] : []),
  ];
  return {
    source: 'heuristic',
    headline: s ? clip(s.title, 140) : result.lastPrompt ? clip(result.lastPrompt, 140) : 'Session ended',
    done: rest(s) ? [clip(rest(s), 600)] : [],
    changed: changed.slice(0, 5),
    needsYou: result.needsYou ? [clip(result.needsYou.reason, 140)] : [],
  };
}

export function formatSummary(s) {
  if (!s) return '';
  const parts = [s.headline];
  if (s.done?.length) parts.push(`Done: ${s.done.join('; ')}`);
  if (s.changed?.length) parts.push(`Changed: ${s.changed.join('; ')}`);
  if (s.needsYou?.length) parts.push(`Needs you: ${s.needsYou.join('; ')}`);
  return parts.join('\n');
}

// ---- model ----------------------------------------------------------------

const SYSTEM = `You summarize one finished session of an AI coding agent for its owner, who reads it on a phone between other tasks.
Reply with JSON only, no prose, in exactly this shape:
{"headline": "one line, at most 12 words, what the session achieved or where it stopped",
 "done": ["up to 4 short items: what the agent actually did"],
 "changed": ["up to 5 short items: files, PRs, pushes, deploys, config; empty if nothing changed"],
 "needs_you": ["up to 3 short items: decisions, approvals, failures or questions waiting on the owner; empty if none"]}
Be concrete and terse. Skip routine steps like reading files or running tests that passed. Never invent anything that is not in the transcript.`;

export function parseModelJson(text) {
  const cleaned = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/g, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('model reply had no JSON');
  const j = JSON.parse(cleaned.slice(start, end + 1));
  const arr = (v, n) => (Array.isArray(v) ? v : v ? [v] : []).map((x) => clip(typeof x === 'string' ? x : JSON.stringify(x), 220)).filter(Boolean).slice(0, n);
  const headline = clip(j.headline || j.summary || '', 160);
  if (!headline) throw new Error('model reply had no headline');
  return { headline, done: arr(j.done, 4), changed: arr(j.changed, 5), needsYou: arr(j.needs_you ?? j.needsYou, 3) };
}

export async function callModel(cfg, transcript, fetchImpl = globalThis.fetch) {
  const api = resolveApi(cfg);
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `Session transcript (oldest first):\n\n${transcript}` },
  ];
  const signal = AbortSignal.timeout(cfg.timeoutSeconds * 1000);
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  const url = cfg.url.replace(/\/+$/, '');

  if (api === 'ollama') {
    const res = await fetchImpl(`${url}/api/chat`, {
      method: 'POST', headers, signal,
      body: JSON.stringify({ model: cfg.model, messages, stream: false, format: 'json', options: { temperature: 0.2 } }),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}: ${clip(await res.text().catch(() => ''), 200)}`);
    const body = await res.json();
    return body.message?.content || '';
  }

  const endpoint = `${/\/v1$/.test(url) ? url : `${url}/v1`}/chat/completions`;
  const send = (extra) => fetchImpl(endpoint, {
    method: 'POST', headers, signal,
    body: JSON.stringify({ model: cfg.model, messages, temperature: 0.2, max_tokens: 600, ...extra }),
  });
  // Not every OpenAI-compatible server knows response_format; retry without it.
  let res = await send({ response_format: { type: 'json_object' } });
  if (res.status === 400 || res.status === 422) res = await send({});
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${clip(await res.text().catch(() => ''), 200)}`);
  const body = await res.json();
  return body.choices?.[0]?.message?.content || '';
}

// ---- summarizer -----------------------------------------------------------

/**
 * @param {object} cfg config.summary
 * @param {import('../lib/store.mjs').Store} store
 * @param {{ fetchImpl?: Function, notify?: Function, now?: () => number, log?: object }} opts
 */
export function createSummarizer(cfg, store, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const now = opts.now || Date.now;
  const log = opts.log || console;
  const enabled = Boolean(cfg.url && cfg.model);
  let cache = {}; // sessionKey -> { stamp, at, model, summary } | { stamp, at, error }
  const queue = new Map(); // sessionKey -> job
  let busy = false;
  let inflight = null;
  const loaded = store.read(CACHE, {}).then((v) => {
    cache = v && typeof v === 'object' ? v : {};
  });

  async function save() {
    const cutoff = now() - cfg.keepDays * 86400_000;
    const entries = Object.entries(cache).filter(([, v]) => Date.parse(v.at) > cutoff);
    entries.sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at));
    cache = Object.fromEntries(entries.slice(0, 500));
    await store.write(CACHE, cache);
  }

  async function notifyDone(job, summary) {
    if (!opts.notify) return;
    if (now() - job.lastActivityMs > NOTIFY_RECENT_MS) return; // backfill, not news
    try {
      await opts.notify('agent-done', {
        title: `${job.agentName} finished · ${job.project || 'session'}`,
        body: formatSummary(summary),
        url: '/#feed',
        key: `agent-done:${job.key}:${job.lastActivity}`,
        repo: job.project || '',
      });
    } catch (err) {
      log.warn?.(`[summary] notify failed: ${err.message}`);
    }
  }

  async function pump() {
    if (busy) return;
    busy = true;
    try {
      while (queue.size) {
        // Newest finished session first.
        const [key, job] = [...queue.entries()].sort((a, b) => b[1].lastActivityMs - a[1].lastActivityMs)[0];
        queue.delete(key);
        inflight = job;
        try {
          const text = await callModel(cfg, job.transcript, fetchImpl);
          const summary = { source: 'model', ...parseModelJson(text) };
          cache[key] = { stamp: job.stamp, at: new Date(now()).toISOString(), model: cfg.model, summary };
          await save();
          await notifyDone(job, summary);
        } catch (err) {
          log.warn?.(`[summary] ${key}: ${err.message}`);
          cache[key] = { stamp: job.stamp, at: new Date(now()).toISOString(), error: err.message };
          await save().catch(() => {});
        } finally {
          inflight = null;
        }
      }
    } finally {
      busy = false;
    }
  }

  return {
    enabled,
    ready: loaded,

    /**
     * Called for each session on every feed refresh. Queues a model summary
     * when a session has stopped working and its transcript changed since the
     * last one. Never blocks the feed on the model.
     */
    consider(session, result, meta) {
      if (!enabled) return;
      if (session.status === 'working' || session.status === 'error') return;
      const lastActivityMs = Date.parse(session.lastActivity) || 0;
      if (now() - lastActivityMs > cfg.backfillHours * 3600_000) return;
      const hit = cache[session.key];
      if (hit && hit.stamp === session.stamp) {
        if (!hit.error || now() - Date.parse(hit.at) < RETRY_MS) return;
      }
      if ([queue.get(session.key), inflight].some((j) => j?.key === session.key && j.stamp === session.stamp)) return;
      queue.set(session.key, {
        key: session.key,
        stamp: session.stamp,
        agentName: session.agentName,
        project: session.project,
        lastActivity: session.lastActivity,
        lastActivityMs,
        transcript: buildTranscript(result, meta, cfg.maxInputChars),
      });
      pump();
    },

    /** The model summary for this exact transcript, and whether one is coming. */
    lookup(session) {
      const hit = cache[session.key];
      const fresh = hit && hit.stamp === session.stamp;
      const pending = [queue.get(session.key), inflight].some((j) => j?.key === session.key && j.stamp === session.stamp);
      return {
        summary: fresh && hit.summary ? hit.summary : null,
        pending,
        error: fresh && hit.error ? hit.error : null,
      };
    },

    status() {
      return { enabled, model: enabled ? cfg.model : null, api: enabled ? resolveApi(cfg) : null, queued: queue.size, busy };
    },

    idle: async () => {
      while (busy || queue.size) await new Promise((r) => setTimeout(r, 5));
    },
  };
}
