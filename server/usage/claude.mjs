// Claude usage from Claude Code transcripts.
//
// Every assistant line in ~/.claude/projects/**/<session>.jsonl carries the
// API's usage block (input, output, cache write and cache read tokens).
// Claude Code writes one line per content block, all with the same message
// id and request id, so records are deduped on that pair.
//
// Anthropic doesn't publish Max plan limits as token counts, and the limits
// weigh models and token types differently, so anything computed here is an
// estimate. The exact percentages come from Claude Code itself, through
// bridge/ops-statusline.mjs (see usage/index.mjs).
import fs from 'node:fs/promises';
import path from 'node:path';
import { scanActivity, dirExists } from '../agents/file-activity.mjs';

export const HOUR = 3600_000;
export const FIVE_HOURS = 5 * HOUR;
export const WEEK = 7 * 24 * HOUR;
const KEEP_MS = WEEK + 24 * HOUR;

// Relative weights of each token type, from the API's price ratios (the same
// for every current model). Cache reads are cheap, output is expensive.
export const WEIGHTS = { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 };

export function weighted(t) {
  return Math.round(
    t.input * WEIGHTS.input + t.output * WEIGHTS.output + t.cacheWrite * WEIGHTS.cacheWrite + t.cacheRead * WEIGHTS.cacheRead,
  );
}

// One JSONL line -> usage record, or null. Cheap string check first so the
// many non-usage lines are never JSON-parsed.
export function usageRecord(line) {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return null;
  let d;
  try {
    d = JSON.parse(line);
  } catch {
    return null;
  }
  const u = d?.message?.usage;
  if (d?.type !== 'assistant' || !u) return null;
  const ts = Date.parse(d.timestamp);
  if (!Number.isFinite(ts)) return null;
  const model = String(d.message.model || 'unknown');
  if (model === '<synthetic>') return null; // local error messages, not API calls
  return {
    key: `${d.message.id || d.uuid}:${d.requestId || ''}`,
    ts,
    model,
    input: Number(u.input_tokens) || 0,
    output: Number(u.output_tokens) || 0,
    cacheWrite: Number(u.cache_creation_input_tokens) || 0,
    cacheRead: Number(u.cache_read_input_tokens) || 0,
  };
}

// Reads only what was appended since the last run. Files are kept by path
// with their inode, size and read offset; a shrunk or replaced file is read
// again from the start (bounded by maxInitialBytes).
export function createClaudeUsageReader({ maxInitialBytes = 256 * 1024 * 1024, chunkBytes = 4 * 1024 * 1024 } = {}) {
  const files = new Map(); // path -> { ino, offset, records: Map }

  async function readFile(file, st) {
    let entry = files.get(file);
    if (!entry || entry.ino !== st.ino || st.size < entry.offset) {
      entry = { ino: st.ino, offset: Math.max(0, st.size - maxInitialBytes), records: new Map(), skipPartial: st.size > maxInitialBytes };
      files.set(file, entry);
    }
    if (st.size === entry.offset) return entry;
    const fh = await fs.open(file, 'r');
    try {
      let pos = entry.offset;
      let carry = '';
      const buf = Buffer.alloc(chunkBytes);
      while (pos < st.size) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(chunkBytes, st.size - pos), pos);
        if (!bytesRead) break;
        pos += bytesRead;
        const text = carry + buf.subarray(0, bytesRead).toString('utf8');
        const lines = text.split('\n');
        carry = lines.pop();
        if (entry.skipPartial) {
          lines.shift(); // started mid-file: the first line is a fragment
          entry.skipPartial = false;
        }
        for (const line of lines) {
          const r = usageRecord(line);
          if (r) entry.records.set(r.key, r);
        }
      }
      // An unterminated last line may still be being written: leave it for
      // the next run.
      entry.offset = pos - Buffer.byteLength(carry, 'utf8');
    } finally {
      await fh.close();
    }
    return entry;
  }

  return {
    // Returns every usage record from the last 8 days, deduped across files
    // (a resumed session can repeat earlier lines).
    async read(root, now = Date.now()) {
      if (!root || !(await dirExists(root))) return { records: [], files: 0, error: root ? `Folder not found: ${root}` : null };
      const base = (await dirExists(path.join(root, 'projects'))) ? path.join(root, 'projects') : root;
      // Depth 4 reaches subagent transcripts (<project>/<session>/subagents/*.jsonl).
      const all = await scanActivity(base, { match: (f) => f.endsWith('.jsonl'), maxDepth: 4 });
      const recent = all.filter((f) => f.mtime >= now - KEEP_MS);
      const seen = new Set(recent.map((f) => f.path));
      for (const p of files.keys()) if (!seen.has(p)) files.delete(p);
      const merged = new Map();
      for (const f of recent) {
        let st;
        try {
          st = await fs.stat(f.path);
          const entry = await readFile(f.path, st);
          for (const [k, r] of entry.records) {
            if (r.ts < now - KEEP_MS) entry.records.delete(k);
            else merged.set(k, r);
          }
        } catch {
          /* vanished or unreadable: skip this round */
        }
      }
      return { records: [...merged.values()].sort((a, b) => a.ts - b.ts), files: recent.length, error: null };
    },
  };
}

const emptyTokens = () => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });

export function sumWindow(records, start, end) {
  const tokens = emptyTokens();
  const byModel = {};
  let messages = 0;
  for (const r of records) {
    if (r.ts < start || r.ts >= end) continue;
    messages += 1;
    for (const k of Object.keys(tokens)) tokens[k] += r[k];
    const m = (byModel[r.model] ||= { ...emptyTokens(), messages: 0 });
    m.messages += 1;
    for (const k of Object.keys(tokens)) m[k] += r[k];
  }
  const models = Object.entries(byModel)
    .map(([model, t]) => ({ model, messages: t.messages, weighted: weighted(t) }))
    .sort((a, b) => b.weighted - a.weighted);
  return { tokens, weighted: weighted(tokens), messages, models };
}

// The 5-hour window starts with the first message after the previous one
// ran out. Claude's own start time isn't in the transcripts, so round down to
// the hour like other usage tools do. Returns null when no window is open.
export function guessFiveHourWindow(records, now) {
  let start = null;
  for (const r of records) {
    if (r.ts > now) break;
    if (start == null || r.ts >= start + FIVE_HOURS) start = Math.floor(r.ts / HOUR) * HOUR;
  }
  return start != null && now < start + FIVE_HOURS ? { start, end: start + FIVE_HOURS } : null;
}

// Weekly window: anchored on the last reset time Claude Code reported (the
// week repeats every 7 days), else a rolling 7 days.
export function weeklyWindow(resetsAtMs, now) {
  if (resetsAtMs) {
    let end = resetsAtMs;
    while (end <= now) end += WEEK;
    while (end - WEEK > now) end -= WEEK;
    return { start: end - WEEK, end, anchored: true };
  }
  return { start: now - WEEK, end: now, anchored: false };
}
