// Google Antigravity keeps its conversation index in a SQLite database:
// ~/.gemini/antigravity/conversation_summaries.db. The table
// conversation_summaries has one row per conversation (title, step count,
// times, status) and the full-text index conversations_fts holds the user and
// agent message text in chunks, with byte offsets that split it per step.
// The full transcripts (conversations/<id>.db, brain/) are protobuf blobs we
// don't read.
//
// Mount ~/.gemini read-only and set GEMINI_DIR (or "dir" in agents.json);
// pointing "dir" at ~/.gemini/antigravity works too.
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { dirExists, activityState } from './file-activity.mjs';

const DB_NAME = 'conversation_summaries.db';

export async function findAntigravityDb(dir) {
  if (!dir) return null;
  for (const p of [path.join(dir, 'antigravity', DB_NAME), path.join(dir, DB_NAME)]) {
    try {
      if ((await fs.stat(p)).isFile()) return p;
    } catch {
      /* not here */
    }
  }
  return null;
}

// "2026-12-08 02:51:38.043865+00:00" -> ms. Go's zero time means "never".
export function parseAgTime(v) {
  if (!v || String(v).startsWith('0001-')) return 0;
  const s = String(v).trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : 0;
}

const nsToIso = (ns) => {
  const n = Number(ns);
  return n > 0 ? new Date(n / 1e6).toISOString() : null;
};

// Splits one chunk's body text into per-step pieces using its offsets JSON
// ([[step, byteOffset], ...]).
export function splitBody(body, offsetsJson) {
  let offsets;
  try {
    // Stored as a BLOB, which node:sqlite returns as a Uint8Array.
    const raw = offsetsJson instanceof Uint8Array ? Buffer.from(offsetsJson).toString('utf8') : offsetsJson;
    offsets = JSON.parse(raw || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(offsets) || !body) return [];
  const buf = Buffer.from(String(body), 'utf8');
  return offsets.map(([step, start], i) => {
    const end = i + 1 < offsets.length ? offsets[i + 1][1] : buf.length;
    return { step, text: buf.subarray(start, end).toString('utf8').trim() };
  });
}

// The database is live (WAL mode) and the mount is read-only, so we query a
// private copy, refreshed only when the source files change.
const copies = new Map(); // dbPath -> { sig, file }

async function openCopy(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  const stat = async (p) => fs.stat(p).then((s) => s, () => null);
  const [db, wal] = await Promise.all([stat(dbPath), stat(`${dbPath}-wal`)]);
  if (!db) throw new Error(`${DB_NAME} not found`);
  const sig = `${db.mtimeMs}:${db.size}:${wal?.mtimeMs || 0}:${wal?.size || 0}`;
  let entry = copies.get(dbPath);
  if (!entry || entry.sig !== sig) {
    const base = path.join(os.tmpdir(), `ops-console-ag-${crypto.createHash('sha1').update(dbPath).digest('hex').slice(0, 10)}.db`);
    await Promise.all(['-wal', '-shm'].map((s) => fs.rm(base + s, { force: true })));
    await fs.copyFile(dbPath, base);
    if (wal?.size) await fs.copyFile(`${dbPath}-wal`, `${base}-wal`);
    entry = { sig, file: base };
    copies.set(dbPath, entry);
  }
  return new DatabaseSync(entry.file);
}

function projectName(row) {
  const uri = String(row.workspace_uris || '').split(/[\s,;]+/).find(Boolean);
  if (uri) {
    const clean = decodeURIComponent(uri.replace(/^file:\/+/, '')).replace(/[\\/]+$/, '');
    const name = clean.split(/[\\/]/).pop();
    if (name) return name;
  }
  return row.title || 'Antigravity';
}

// Builds the normalized event list (see feed/parse.mjs) for one conversation.
export function antigravityEvents(row, chunks) {
  const events = [];
  const fallbackTs = new Date(parseAgTime(row.last_modified_time) || Date.now()).toISOString();
  for (const c of chunks) {
    const ts = nsToIso(c.last_step_created_at) || fallbackTs;
    const pieces = [
      ...splitBody(c.user_body, c.user_offsets).map((p) => ({ ...p, role: 'user', type: 'prompt' })),
      ...splitBody(c.agent_body, c.agent_offsets).map((p) => ({ ...p, role: 'assistant', type: 'text' })),
    ].sort((a, b) => a.step - b.step);
    for (const p of pieces) {
      if (p.text) events.push({ ts, id: `s${p.step}-${p.role[0]}`, role: p.role, type: p.type, text: p.text });
    }
  }
  if (!events.length && row.preview) {
    events.push({ ts: fallbackTs, id: 'preview', role: 'user', type: 'prompt', text: row.preview });
  }
  return events;
}

const TOP_LEVEL = `parent_conversation_id = '' AND nesting_depth = 0 AND killed = 0`;

export function antigravity(def) {
  const root = def.dir;
  return {
    async sessions({ sinceMs }) {
      const dbPath = await findAntigravityDb(root);
      if (!dbPath) return [];
      const db = await openCopy(dbPath);
      let rows;
      try {
        rows = db
          .prepare(`SELECT * FROM conversation_summaries WHERE ${TOP_LEVEL} ORDER BY last_modified_time DESC LIMIT 100`)
          .all()
          .map((r) => ({ ...r, mtime: parseAgTime(r.last_modified_time) }))
          .filter((r) => r.mtime >= sinceMs);
      } finally {
        db.close();
      }
      return rows.map((row) => ({
        file: `${dbPath}#${row.conversation_id}`,
        rel: row.conversation_id,
        mtime: row.mtime,
        size: Number(row.step_count) || 0,
        project: projectName(row),
        async parse() {
          const conn = await openCopy(dbPath);
          let chunks = [];
          try {
            chunks = conn
              .prepare(
                `SELECT c1 AS chunk, c6 AS last_step_created_at, c8 AS user_offsets, c9 AS agent_offsets, c13 AS user_body, c14 AS agent_body
                 FROM conversations_fts_content WHERE c0 = ? AND c1 >= 0 ORDER BY c1`,
              )
              .all(row.conversation_id);
          } catch {
            /* older databases without the search index: fall back to the preview */
          } finally {
            conn.close();
          }
          return {
            meta: { cwd: null, branch: null, sessionId: row.conversation_id, title: row.title || null },
            events: antigravityEvents(row, chunks),
            truncated: false,
          };
        },
      }));
    },
    async status() {
      if (!root) return { state: 'unconfigured', summary: 'No folder: mount ~/.gemini read-only at /agents/gemini, or set GEMINI_DIR' };
      if (!(await dirExists(root))) return { state: 'offline', summary: `Folder not found: ${root}` };
      const dbPath = await findAntigravityDb(root);
      if (!dbPath) return { state: 'idle', summary: `No antigravity/${DB_NAME} under ${root}` };
      const db = await openCopy(dbPath);
      let rows;
      try {
        rows = db
          .prepare(`SELECT title, last_modified_time, not_fully_idle, status FROM conversation_summaries WHERE ${TOP_LEVEL}`)
          .all()
          .map((r) => ({ ...r, mtime: parseAgTime(r.last_modified_time) }))
          .sort((a, b) => b.mtime - a.mtime);
      } finally {
        db.close();
      }
      const dayAgo = Date.now() - 86400_000;
      const recent = rows.filter((r) => r.mtime > dayAgo);
      const latest = rows[0]?.mtime;
      const running = rows.some((r) => Number(r.not_fully_idle) || /RUNNING/.test(r.status || ''));
      return {
        state: running ? 'active' : activityState(latest),
        lastActivity: latest ? new Date(latest).toISOString() : null,
        summary: `${recent.length} conversation${recent.length === 1 ? '' : 's'} active in 24h`,
        details: [
          { label: 'Conversations', value: rows.length },
          { label: 'Latest', value: rows.find((r) => r.title)?.title || 'none' },
        ],
      };
    },
  };
}

// For the usage meter: conversations touched since sinceMs and their step
// counts. Antigravity keeps no token counts or quota on disk, so this is
// activity, not usage.
export async function antigravityActivity(dir, sinceMs) {
  const dbPath = await findAntigravityDb(dir);
  if (!dbPath) return null;
  const db = await openCopy(dbPath);
  try {
    return db
      .prepare(`SELECT conversation_id, step_count, last_modified_time FROM conversation_summaries WHERE ${TOP_LEVEL}`)
      .all()
      .map((r) => ({ id: r.conversation_id, steps: Number(r.step_count) || 0, mtime: parseAgTime(r.last_modified_time) }))
      .filter((r) => r.mtime >= sinceMs);
  } finally {
    db.close();
  }
}
