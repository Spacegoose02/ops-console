// Sorts a session's normalized events into the feed categories:
//   needs-you  the agent asked you something or is stuck waiting on approval
//   key        end-of-turn summaries, PRs, pushes, errors
//   command    shell commands the agent ran
//   routine    everything in between (mid-turn narration, reads, edits)
//   prompt     your own messages, kept for context in the timeline
//
// The idea: an agent narrates every step, but the last message of each turn
// is the summary you actually want. That one becomes a key update; the rest
// is routine.

const SHELL_TOOLS = new Set(['Bash', 'run_shell_command', 'shell', 'exec_command', 'local_shell']);
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'write_file', 'replace', 'edit', 'apply_patch']);
const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode', 'ask_user']);
// Subagents run for as long as their work takes; nothing about them being
// quiet means a prompt is waiting.
const AGENT_TOOLS = new Set(['Task', 'Agent', 'Workflow']);
const MIN = 60_000;

/**
 * How long a tool call can go without a result before "it's waiting on a
 * permission prompt" is the likelier story than "it's still running".
 * Claude Code ends a Bash call at its timeout (2 minutes unless the call says
 * otherwise), so only silence past that is suspicious.
 */
export function quietLimitMs(ev, base = 2 * MIN) {
  if (ev.awaiting) return base; // Gemini CLI says so itself
  if (AGENT_TOOLS.has(ev.tool)) return Infinity;
  if (ev.tool === 'Bash') return Math.max(base, Number(ev.input?.timeout) || 2 * MIN) + MIN;
  if (SHELL_TOOLS.has(ev.tool)) return 15 * MIN;
  if (/^mcp__/.test(ev.tool || '')) return 10 * MIN;
  return base;
}
const AGENT_BUSY_MS = 60 * MIN;

const KEY_COMMAND = /\b(git\s+push|gh\s+pr\s+(create|merge)|git\s+tag|npm\s+publish|docker\s+push|deploy)\b/;

const ASK_PATTERNS = [
  /\b(should I|shall I|would you like|do you want|want me to|which (option|one|approach|do you)|please (confirm|choose|pick|review|approve|decide)|your call|waiting (for|on) (you|your)|need(s)? your (input|decision|approval|go-ahead)|before I (proceed|continue|go ahead)|can you (confirm|check|provide|share))\b/i,
];
// Two choices in a row (A and B), so one stray "C: drive cleaned" isn't a question.
const CHOICE = (letter) => new RegExp(`^\\s*(?:[-*]\\s*)?(\\*\\*)?(option\\s+)?${letter}[).:](\\*\\*)?\\s+\\S`, 'im');
const CHOICE_A = CHOICE('A');
const CHOICE_B = CHOICE('B');
const POLITE_CLOSERS = /\b(let me know if (you|there)|feel free to|happy to help)\b[^?]*\??\s*$/i;

export function looksLikeAsk(text = '') {
  const tail = text.trim().slice(-500);
  if (!tail) return false;
  const lastLines = tail.split('\n').slice(-6).join('\n');
  const endsWithQuestion = /\?\s*(\**)?\s*$/.test(lastLines) || /\?\s*\n/.test(lastLines);
  if (ASK_PATTERNS.some((re) => re.test(tail))) return true;
  const recent = text.trim().slice(-2500);
  if (CHOICE_B.test(recent) && CHOICE_A.test(recent)) return true;
  if (endsWithQuestion && !POLITE_CLOSERS.test(lastLines)) return true;
  return false;
}

// Prompts delivered by a harness or orchestrator arrive wrapped in markup
// (<wake reason="…"><message …>text</message><system-note>…</system-note>).
// Keep only what a person said: the triggering <message>, else the last one,
// else the text with the machine blocks removed. Returns '' when nothing
// human is left (a status ping), so callers can treat it as automated.
const MACHINE_BLOCKS = /<(system-note|system-reminder|session-context|untrusted-[\w-]+|command-[\w-]+|local-command-[\w-]+)\b[^>]*>[\s\S]*?<\/\1[^>]*>/gi;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#34': '"' };
const decode = (s) => s.replace(/&(amp|lt|gt|quot|apos|#39|#34);/g, (_, k) => ENTITIES[k]);
export function cleanPrompt(text = '') {
  const s = String(text ?? '');
  if (!/<\/?(wake|message|relay|coordinator-relay|note|system-note|system-reminder|session-context)\b/i.test(s)) return s.trim();
  const msgs = [...s.matchAll(/<message\b([^>]*)>([\s\S]*?)<\/message>/gi)]
    .filter((m) => !/\bfrom="system"/i.test(m[1]) && m[2].trim());
  const pick = msgs.findLast((m) => /\btrigger="true"/i.test(m[1])) || msgs.at(-1);
  const note = s.match(/<note>([\s\S]*?)<\/note>/i);
  const raw = pick ? pick[2] : note ? note[1] : s.replace(MACHINE_BLOCKS, '');
  return decode(raw.replace(MACHINE_BLOCKS, '').replace(/<\/?[a-z][\w-]*(\s[^>]*)?>/gi, ' '))
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

const firstLine = (t = '', n = 160) => {
  const line = t.trim().split('\n').find((l) => l.trim()) || '';
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};
const clip = (t = '', n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

function describeTool(ev) {
  const i = ev.input || {};
  if (SHELL_TOOLS.has(ev.tool)) return i.command || i.cmd || (Array.isArray(i.command) ? i.command.join(' ') : '');
  const file = i.file_path || i.path || i.notebook_path || i.absolute_path || i.filePath;
  if (file) return `${ev.tool} ${file}`;
  if (i.pattern) return `${ev.tool} ${i.pattern}`;
  if (i.url) return `${ev.tool} ${i.url}`;
  if (i.query) return `${ev.tool} ${i.query}`;
  if (i.description) return `${ev.tool}: ${i.description}`;
  return ev.tool;
}

function askText(ev) {
  const i = ev.input || {};
  if (ev.tool === 'ExitPlanMode') return `Plan ready for approval:\n\n${i.plan || ''}`;
  if (Array.isArray(i.questions)) {
    return i.questions
      .map((q) => `${q.question}${q.options ? `\n${q.options.map((o, k) => `  ${String.fromCharCode(65 + k)}) ${o.label || o}`).join('\n')}` : ''}`)
      .join('\n\n');
  }
  return i.question || i.prompt || 'The agent is asking you a question.';
}

/**
 * @param {Array} events normalized events, oldest first
 * @param {{ now?: number, lastModified?: number, workingMinutes?: number, idleMinutes?: number }} opts
 */
export function classifySession(events, opts = {}) {
  const now = opts.now ?? Date.now();
  const lastTs = Math.max(opts.lastModified || 0, ...events.map((e) => Date.parse(e.ts) || 0));
  const quietMs = now - lastTs;
  const stalledMs = (opts.idleMinutes ?? 2) * 60_000;

  const results = new Map(events.filter((e) => e.type === 'result').map((e) => [e.toolUseId, e]));
  // Quiet because a command or subagent is still running counts as working.
  const last = events.at(-1);
  const running = last?.type === 'tool' && !results.has(last.id) && !ASK_TOOLS.has(last.tool) && !last.awaiting;
  const busyMs = running ? Math.min(quietLimitMs(last, stalledMs), AGENT_BUSY_MS) : 0;
  const working = quietMs < Math.max((opts.workingMinutes ?? 3) * 60_000, busyMs);

  // The last assistant text of each turn is its summary. A closed turn (one
  // followed by your next message) always has one. The open turn's last text
  // only counts once the agent has gone quiet or nothing came after it.
  const finalText = new Set();
  const lastIdx = events.length - 1;
  let lastText = -1;
  events.forEach((e, i) => {
    if (e.type === 'prompt') {
      if (lastText >= 0) finalText.add(lastText);
      lastText = -1;
    } else if (e.type === 'text' && e.role === 'assistant') lastText = i;
  });
  if (lastText >= 0 && (!working || lastText === lastIdx)) finalText.add(lastText);

  const entries = [];
  events.forEach((e, i) => {
    const base = { id: e.id || `i${i}`, ts: e.ts };
    if (e.type === 'prompt') {
      const said = cleanPrompt(e.text);
      entries.push({ ...base, category: 'prompt', auto: !said, title: said ? firstLine(said) : 'Automated message', text: clip(said || e.text, 2000) });
    } else if (e.type === 'text') {
      const isFinal = finalText.has(i);
      entries.push({ ...base, category: isFinal ? 'key' : 'routine', final: isFinal, title: firstLine(e.text), text: clip(e.text, isFinal ? 6000 : 600) });
    } else if (e.type === 'tool') {
      const res = results.get(e.id);
      const desc = describeTool(e);
      if (ASK_TOOLS.has(e.tool)) {
        entries.push({ ...base, category: res ? 'routine' : 'key', tool: e.tool, title: firstLine(askText(e)), text: clip(askText(e), 4000), answered: Boolean(res) });
      } else if (SHELL_TOOLS.has(e.tool)) {
        entries.push({ ...base, category: KEY_COMMAND.test(desc) ? 'key' : 'command', tool: e.tool, title: clip(firstLine(desc, 200), 200), text: clip(desc, 1500), isError: res?.isError, output: res?.text ? clip(res.text, 600) : undefined });
      } else {
        entries.push({ ...base, category: 'routine', tool: e.tool, edit: EDIT_TOOLS.has(e.tool), title: clip(desc, 200), isError: res?.isError });
      }
    } else if (e.type === 'pr') {
      entries.push({ ...base, category: 'key', title: e.text, url: e.url });
    } else if (e.type === 'error') {
      entries.push({ ...base, category: 'key', isError: true, title: `Error: ${firstLine(e.text)}`, text: clip(e.text, 1500) });
    }
  });

  // Does the session need you right now?
  let needsYou = null;
  const lastEvent = events[lastIdx];
  if (lastEvent) {
    if (lastEvent.type === 'tool' && !results.has(lastEvent.id)) {
      if (ASK_TOOLS.has(lastEvent.tool)) {
        needsYou = { reason: lastEvent.tool === 'ExitPlanMode' ? 'Plan waiting for approval' : 'Asked you a question', text: clip(askText(lastEvent), 4000) };
      } else if (quietMs > quietLimitMs(lastEvent, stalledMs)) {
        needsYou = { reason: 'Possibly waiting on a permission prompt', text: describeTool(lastEvent) };
      }
    } else if (lastEvent.type === 'text' && lastEvent.role === 'assistant' && !working && looksLikeAsk(lastEvent.text)) {
      needsYou = { reason: 'Asked you a question', text: clip(lastEvent.text, 6000) };
    }
    if (needsYou) {
      needsYou.id = `ask-${lastEvent.id || lastIdx}`;
      needsYou.ts = lastEvent.ts;
      const entry = entries.findLast((x) => x.id === (lastEvent.id || `i${lastIdx}`));
      if (entry) entry.category = 'needs-you';
    }
  }

  const lastKey = entries.findLast((x) => x.category === 'key' && x.final) || entries.findLast((x) => x.category === 'key');
  const lastPrompt = entries.findLast((x) => x.category === 'prompt' && !x.auto);
  const counts = { 'needs-you': 0, key: 0, routine: 0, command: 0, prompt: 0 };

  // What the session touched, for end-of-session summaries.
  const files = new Set();
  for (const e of events) {
    if (e.type !== 'tool' || !EDIT_TOOLS.has(e.tool)) continue;
    const i = e.input || {};
    const f = i.file_path || i.path || i.notebook_path || i.absolute_path || i.filePath;
    if (f) files.add(String(f));
  }
  const digest = {
    filesChanged: [...files].slice(-40),
    prs: entries.filter((x) => x.url && x.category === 'key').map((x) => ({ title: x.title, url: x.url })),
    keyCommands: entries.filter((x) => x.category === 'key' && x.tool && SHELL_TOOLS.has(x.tool)).map((x) => x.title).slice(-10),
    errors: entries.filter((x) => x.isError).length,
  };
  for (const x of entries) counts[x.category] += 1;

  return {
    status: needsYou ? 'needs-you' : working ? 'working' : 'idle',
    lastActivity: lastTs ? new Date(lastTs).toISOString() : null,
    needsYou,
    summary: lastKey ? { title: lastKey.title, text: lastKey.text, ts: lastKey.ts } : null,
    lastPrompt: lastPrompt ? lastPrompt.title : null,
    counts,
    digest,
    entries,
  };
}
