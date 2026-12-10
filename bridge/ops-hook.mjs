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
//   PermissionRequest  -> allow / deny (with your note as the message)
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

const URL_BASE = (process.env.OPS_URL || '').replace(/\/$/, '');
const TOKEN = process.env.OPS_BRIDGE_TOKEN || '';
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

async function main() {
  if (!URL_BASE || !TOKEN) out();
  let input = {};
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    out();
  }
  const event = input.hook_event_name;
  if (event !== 'Stop' && event !== 'PermissionRequest') out();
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
    agent: process.env.OPS_AGENT_NAME || 'Claude Code',
  });
  if (!reg.wait) {
    if (event === 'Stop') await inbox(input);
    out();
  }

  const waitSec = event === 'Stop' ? num(process.env.OPS_WAIT_SECONDS, 540) : num(process.env.OPS_PERMISSION_WAIT, 90);
  const deadline = Date.now() + waitSec * 1000;
  const release = () => api('POST', `/api/bridge/calls/${reg.id}/release`, {}, 2000).catch(() => {});
  // Claude Code kills the hook at its timeout; tell the console first if we can.
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => release().finally(() => out()));

  while (Date.now() < deadline) {
    const left = Math.ceil((deadline - Date.now()) / 1000);
    let r;
    try {
      r = await api('GET', `/api/bridge/calls/${reg.id}?wait=${Math.min(25, left)}`, null, 35_000);
    } catch {
      await new Promise((ok) => setTimeout(ok, 3000)); // console restarting: keep trying
      continue;
    }
    if (r.status === 'open') continue;
    if (r.status !== 'answered') out(); // dismissed, deferred or superseded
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
    const allow = r.behavior === 'allow';
    out({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: allow ? { behavior: 'allow' } : { behavior: 'deny', message: `Your user denied this from their phone, in their own ops console. Their note: ${r.answer}` },
      },
    });
  }
  await release();
  out();
}

main().catch(() => out());
