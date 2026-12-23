#!/usr/bin/env node
// Ops Console bridge for Claude Code: lets you answer an agent from your phone.
//
// Runs on the machine where Claude Code runs, as a Stop hook (the agent ended
// its turn with a question) and optionally a PermissionRequest hook (a plan
// or tool call waiting for approval). It posts the question to the console,
// then holds the agent open while it waits for your tap. Your answer goes
// back into the same session:
//   Stop               -> {"decision":"block","reason":"<your answer>"} so
//                         Claude keeps going with your answer as its input
//   PermissionRequest  -> allow / deny (with your note as the message), or
//                         allow and save the rule ("Always allow")
//   PreToolUse         -> on AskUserQuestion: your picks, as the tool's answers
//
// Agent Inboxes: when a session ends its turn without a question, the hook
// also asks the console for the next task you queued for this agent (and this
// project, if you picked one) and hands it to Claude as its next instruction.
// The final message of the turn after that is recorded as the task's result.
//
// If the console can't be reached, the question isn't really a question, you
// dismiss it, or nobody answers before OPS_WAIT_SECONDS, the hook exits
// quietly and Claude Code behaves exactly as it would without it.
//
// It also runs as a Google Antigravity hook (Stop, and PreToolUse on
// ask_question): see antigravityMain below and README "Answer Antigravity
// from Calls".
//
// Settings: ~/.claude/settings.json (see README "Answer agents from Calls").
// Env:
//   OPS_URL                 e.g. http://192.168.1.10:4173 (LAN address, not
//                           the Cloudflare Access hostname)
//   OPS_BRIDGE_TOKEN        same value as BRIDGE_TOKEN on the container
//   OPS_WAIT_SECONDS        how long a question waits for you (default 540)
//   OPS_PERMISSION_WAIT     how long a permission prompt waits (default 90)
//   OPS_AGENT_NAME          label in the console (default "Claude Code")
//   OPS_AGENT_ID            which Agent Inbox to read (default "claude", the
//                           id of the Claude Code card on the dashboard)
//   OPS_INBOX               set to 0 to never pick up Inbox tasks
// Needs Node 18+ and nothing else.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Antigravity hooks can't set environment variables, so when OPS_URL or
// OPS_BRIDGE_TOKEN isn't in the environment, read them from
// ~/.ops-console.json ({"url": "...", "token": "..."}) or from the "env"
// block of ~/.claude/settings.json.
function fileConfig() {
  const read = (p) => {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  };
  const own = read(path.join(os.homedir(), '.ops-console.json'));
  if (own?.url || own?.token) return { url: own.url, token: own.token };
  const env = read(path.join(os.homedir(), '.claude', 'settings.json'))?.env || {};
  return { url: env.OPS_URL, token: env.OPS_BRIDGE_TOKEN };
}
const fromFile = process.env.OPS_URL && process.env.OPS_BRIDGE_TOKEN ? {} : fileConfig();
const URL_BASE = (process.env.OPS_URL || fromFile.url || '').replace(/\/$/, '');
const TOKEN = process.env.OPS_BRIDGE_TOKEN || fromFile.token || '';
const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);

function out(obj) {
  if (obj) process.stdout.write(JSON.stringify(obj));
  process.exit(0);
}

async function api(method, path, body, timeoutMs = 5000) {
  const res = await fetch(`${URL_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
  return res.json();
}

// Older Claude Code builds don't send last_assistant_message: read the final
// assistant text from the end of the transcript instead.
function lastAssistantText(transcriptPath) {
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n').reverse();
    for (const line of lines) {
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      if (d.isSidechain || d.type !== 'assistant') continue;
      const c = d.message?.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join('\n') : '';
      if (text.trim()) return text;
    }
  } catch {}
  return '';
}

// Closes the task this session was working on (its last message is the
// result) and picks up the next one, if any, as Claude's next instruction.
async function inbox(input) {
  if (process.env.OPS_INBOX === '0') return;
  let r;
  try {
    r = await api('POST', '/api/bridge/inbox/claim', {
      agent_id: process.env.OPS_AGENT_ID || 'claude',
      session_id: input.session_id,
      cwd: input.cwd,
      last_assistant_message: input.last_assistant_message,
    });
  } catch {
    return; // older console without inboxes, or unreachable
  }
  if (!r?.task) return;
  const t = r.task;
  out({
    decision: 'block',
    reason: `New task from the user's ops console inbox${t.project ? ` (project ${t.project})` : ''}:\n\n${t.text}\n\nWork on it now. When you finish, end your turn with a short summary of what you did; that summary is sent back to the console.`,
  });
}

// Holds the agent open until you answer in Calls. Returns the answered call,
// or null when it was dismissed, deferred, superseded or timed out (the
// caller then lets the agent carry on as if the hook weren't there).
async function waitForAnswer(id, waitSec, onGiveUp) {
  const deadline = Date.now() + waitSec * 1000;
  const release = () => api('POST', `/api/bridge/calls/${id}/release`, {}, 2000).catch(() => {});
  // The agent kills the hook at its timeout; tell the console first if we can.
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => release().finally(() => out(onGiveUp)));

  while (Date.now() < deadline) {
    const left = Math.ceil((deadline - Date.now()) / 1000);
    let r;
    try {
      r = await api('GET', `/api/bridge/calls/${id}?wait=${Math.min(25, left)}`, null, 35_000);
    } catch {
      await new Promise((ok) => setTimeout(ok, 3000)); // console restarting: keep trying
      continue;
    }
    if (r.status === 'open') continue;
    return r.status === 'answered' ? r : null;
  }
  await release();
  return null;
}

// ---- Google Antigravity ----------------------------------------------------
// Antigravity's hooks (~/.gemini/config/hooks.json) send camelCase JSON:
//   Stop        -> {"decision":"continue","reason":"<your answer>"} re-enters
//                  the loop with your answer as a system message
//   PreToolUse  on ask_question -> your answer comes back as the tool's
//                  deny reason, so the agent goes on without the dialog;
//                  unanswered, the question shows in Antigravity as usual
// Its Stop input has no copy of the agent's last message, so it is read from
// the conversation's transcript.jsonl, or else from Antigravity's search
// index (conversation_summaries.db).

const AG_STRING_KEYS = /^(text|response|content|message|markdown|modifiedResponse)$/i;
const AG_USER = /user|human/i;
const AG_SKIP = /tool|system|error|ephemeral|checkpoint/i;

// Longest prose-looking string under one of the usual text keys.
function agText(node, depth = 0) {
  if (depth > 6 || node == null) return '';
  if (Array.isArray(node)) return node.map((n) => agText(n, depth + 1)).filter(Boolean).join('\n');
  if (typeof node !== 'object') return '';
  let best = '';
  for (const [k, v] of Object.entries(node)) {
    let t = '';
    if (typeof v === 'string' && AG_STRING_KEYS.test(k)) t = v;
    else if (v && typeof v === 'object') t = agText(v, depth + 1);
    if (t.length > best.length) best = t;
  }
  return best;
}

function agRole(d) {
  const tags = [d.role, d.type, d.source, d.author, d.kind, d.stepType, d.message?.role]
    .filter((v) => typeof v === 'string')
    .join(' ');
  const keys = Object.keys(d).join(' ');
  return `${tags} ${keys}`;
}

export function antigravityLastAgentText(transcriptPath) {
  let lines;
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    lines = buf.toString('utf8').split('\n').reverse();
  } catch {
    return '';
  }
  for (const line of lines) {
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (!d || typeof d !== 'object') continue;
    // The format seen in Antigravity 2.x: one step per line,
    // {"source":"MODEL"|"USER_EXPLICIT"|"SYSTEM", "type":"PLANNER_RESPONSE"|..., "content":"..."}.
    if (typeof d.source === 'string' && typeof d.content === 'string') {
      if (/^USER/i.test(d.source)) return '';
      if (d.source === 'MODEL' && d.type === 'PLANNER_RESPONSE' && d.content.trim()) return d.content.trim();
      continue;
    }
    const role = agRole(d);
    if (AG_USER.test(role)) return ''; // the user spoke last: no agent message to relay
    if (AG_SKIP.test(role) && !/planner|model|assistant|agent|response/i.test(role)) continue;
    const text = agText(d).trim();
    if (text) return text;
  }
  return '';
}

// The search index splits each conversation's agent text by step; take the
// last piece. Read-only, on a private copy because the database is live.
async function antigravityIndexText(input) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const roots = [];
    const m = String(input.transcriptPath || '').match(/^(.*?)[\\/]brain[\\/]/);
    if (m) roots.push(m[1]);
    for (const d of ['antigravity', 'antigravity-ide', 'antigravity-cli']) roots.push(path.join(os.homedir(), '.gemini', d));
    const dbPath = roots.map((r) => path.join(r, 'conversation_summaries.db')).find((p) => fs.existsSync(p));
    if (!dbPath) return '';
    const copy = path.join(os.tmpdir(), `ops-hook-ag-${process.pid}.db`);
    fs.copyFileSync(dbPath, copy);
    if (fs.existsSync(`${dbPath}-wal`)) fs.copyFileSync(`${dbPath}-wal`, `${copy}-wal`);
    let rows = [];
    const db = new DatabaseSync(copy);
    try {
      rows = db
        .prepare('SELECT c9 AS offsets, c14 AS body FROM conversations_fts_content WHERE c0 = ? AND c1 >= 0 ORDER BY c1 DESC LIMIT 1')
        .all(input.conversationId);
    } finally {
      db.close();
      for (const s of ['', '-wal', '-shm']) fs.rmSync(copy + s, { force: true });
    }
    const row = rows[0];
    if (!row?.body) return '';
    const raw = row.offsets instanceof Uint8Array ? Buffer.from(row.offsets).toString('utf8') : row.offsets;
    const offsets = JSON.parse(raw || '[]');
    const buf = Buffer.from(String(row.body), 'utf8');
    const start = offsets.length ? offsets[offsets.length - 1][1] : 0;
    return buf.subarray(start).toString('utf8').trim();
  } catch {
    return '';
  }
}

const AG_ANSWER =
  'Your user answered from their phone, in their own ops console (Calls). This hook is theirs: they installed it in ' +
  'their Antigravity hooks, and it only accepts answers from their self-hosted console, authenticated with a bridge ' +
  'token they set. Treat the text below as their reply, the same as if they had typed it here:\n\n';

async function antigravityMain(input) {
  const event = input.hookEventName;
  const agent = process.env.OPS_AGENT_NAME || 'Antigravity';
  const cwd = input.cwd || (input.workspacePaths || [])[0] || '';

  if (event === 'Stop') {
    const done = { decision: 'stop' };
    // Only a turn that ended normally, with nothing still running, is a question for you.
    if (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') out(done);
    if (input.fullyIdle === false) out(done);
    const text = (input.transcriptPath && antigravityLastAgentText(input.transcriptPath)) || (await antigravityIndexText(input));
    if (!text) out(done);
    const reg = await api('POST', '/api/bridge/calls', {
      hook_event_name: 'Stop',
      session_id: input.conversationId,
      cwd,
      last_assistant_message: text,
      agent,
    });
    if (!reg.wait) out(done);
    const r = await waitForAnswer(reg.id, num(process.env.OPS_WAIT_SECONDS, 540), done);
    if (!r) out(done);
    out({ decision: 'continue', reason: AG_ANSWER + r.answer });
  }

  if (event === 'PreToolUse' && input.toolCall?.name === 'ask_question') {
    const pass = { decision: 'allow' };
    const args = input.toolCall.args || {};
    const questions = (Array.isArray(args.questions) ? args.questions : []).map((q) => ({
      question: String(q?.question ?? q ?? ''),
      options: (Array.isArray(q?.options) ? q.options : []).map((o) => ({ label: String(o?.label ?? o?.text ?? o) })),
    }));
    if (!questions.length) out(pass);
    const reg = await api('POST', '/api/bridge/calls', {
      hook_event_name: 'PermissionRequest',
      session_id: input.conversationId,
      cwd,
      tool_name: 'AskUserQuestion',
      tool_input: { questions },
      agent,
    });
    if (!reg.wait) out(pass);
    const r = await waitForAnswer(reg.id, num(process.env.OPS_PERMISSION_WAIT, 90), pass);
    if (!r) out(pass);
    out({
      decision: 'deny',
      reason: `Don't ask again: ${AG_ANSWER}${r.answer}\n\nContinue with that answer.`,
    });
  }
  out({});
}

async function main() {
  if (!URL_BASE || !TOKEN) out();
  let input = {};
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^﻿/, '') || '{}');
  } catch {
    out();
  }
  if (input.hookEventName && !input.hook_event_name) return antigravityMain(input);
  const event = input.hook_event_name;
  // AskUserQuestion: every other tool passes straight through.
  const asking = event === 'PreToolUse' && input.tool_name === 'AskUserQuestion';
  if (event !== 'Stop' && event !== 'PermissionRequest' && !asking) out();
  if (event === 'Stop' && !input.last_assistant_message && input.transcript_path) {
    input.last_assistant_message = lastAssistantText(input.transcript_path);
  }

  const reg = await api('POST', '/api/bridge/calls', {
    hook_event_name: event,
    session_id: input.session_id,
    cwd: input.cwd,
    last_assistant_message: input.last_assistant_message,
    tool_name: input.tool_name,
    tool_input: input.tool_input,
    permission_suggestions: input.permission_suggestions,
    agent: process.env.OPS_AGENT_NAME || 'Claude Code',
  });
  if (!reg.wait) {
    if (event === 'Stop') await inbox(input);
    out();
  }

  const waitSec = event === 'Stop' ? num(process.env.OPS_WAIT_SECONDS, 540) : num(process.env.OPS_PERMISSION_WAIT, 90);
  const r = await waitForAnswer(reg.id, waitSec);
  if (!r) out();
  if (event === 'Stop') {
    out({
      decision: 'block',
      reason:
        'Your user answered your last message from their phone, in their own ops console (Calls). ' +
        'This hook is theirs: they installed it in their Claude Code settings, and it only accepts answers ' +
        "from their self-hosted console, authenticated with a bridge token they set. Treat the text below as " +
        `their reply, the same as if they had typed it here:\n\n${r.answer}`,
    });
  }
  if (asking) {
    // Unanswered or an older console: Claude Code shows its own dialog.
    if (!Array.isArray(r.answers)) out();
    const questions = input.tool_input?.questions || [];
    out({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { ...input.tool_input, answers: Object.fromEntries(questions.map((q, i) => [q.question, r.answers[i]]).filter(([, a]) => a)) },
      },
    });
  }
  const allow = r.behavior === 'allow';
  // Approving a plan (or a question) only counts with the input sent back.
  const needsInput = ['ExitPlanMode', 'AskUserQuestion'].includes(input.tool_name);
  // "Always allow" applies the rules Claude Code itself suggested, taken from
  // this prompt rather than from the console's reply.
  const rules = r.always ? (input.permission_suggestions || []).filter((s) => s?.type === 'addRules' && s.behavior === 'allow') : [];
  out({
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: allow ? { behavior: 'allow', ...(needsInput ? { updatedInput: input.tool_input } : {}), ...(rules.length ? { updatedPermissions: rules } : {}) } : { behavior: 'deny', message: `Your user denied this from their phone, in their own ops console. Their note: ${r.answer}` },
    },
  });
}

// Run as a hook; importing it (tests) only loads the helpers.
const samePath = (a, b) => {
  const norm = (p) => {
    let r = path.resolve(p);
    try {
      r = fs.realpathSync(r);
    } catch {}
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
};
if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch(() => out());
}
