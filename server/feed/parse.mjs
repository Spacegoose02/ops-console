// Turns agent-specific transcript formats into one normalized event list:
//   { ts, role: 'user'|'assistant'|'system', type, text?, tool?, input?, isError?, id? }
// type is one of: 'prompt' (a real user message), 'text' (assistant prose),
// 'tool' (a tool call), 'result' (a tool result), 'pr' (a PR was opened),
// 'error', 'info'.

const asText = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (typeof c === 'string' ? c : c?.type === 'text' ? c.text : '')).join('\n');
  }
  return '';
};

// Claude Code: one JSON object per line in ~/.claude/projects/<dir>/<session>.jsonl
export function parseClaudeJsonl(text) {
  const events = [];
  const meta = { cwd: null, branch: null, sessionId: null, title: null };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.isSidechain) continue; // subagent chatter, not the main conversation
    if (d.cwd) meta.cwd = d.cwd;
    if (d.gitBranch) meta.branch = d.gitBranch;
    if (d.sessionId) meta.sessionId = d.sessionId;
    const ts = d.timestamp;
    const id = d.uuid;

    if (d.type === 'summary' && d.summary) {
      meta.title = d.summary;
      continue;
    }
    if (d.type === 'pr-link' && d.prUrl) {
      events.push({ ts, id: `pr-${d.prNumber}`, role: 'assistant', type: 'pr', text: `Opened PR #${d.prNumber} in ${d.prRepository}`, url: d.prUrl });
      continue;
    }
    const msg = d.message;
    if (!msg) continue;

    if (d.type === 'user') {
      if (typeof msg.content === 'string') {
        if (d.isMeta || isHarnessText(msg.content)) continue;
        events.push({ ts, id, role: 'user', type: 'prompt', text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const c of msg.content) {
          if (c.type === 'tool_result') {
            events.push({ ts, id: `${id}-r-${c.tool_use_id}`, role: 'user', type: 'result', toolUseId: c.tool_use_id, isError: Boolean(c.is_error), text: asText(c.content).slice(0, 2000) });
          } else if (c.type === 'text' && !d.isMeta && !isHarnessText(c.text)) {
            events.push({ ts, id, role: 'user', type: 'prompt', text: c.text });
          }
        }
      }
    } else if (d.type === 'assistant') {
      const content = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: asText(msg.content) }];
      content.forEach((c, i) => {
        if (c.type === 'text' && c.text?.trim()) {
          events.push({ ts, id: `${id}-${i}`, role: 'assistant', type: 'text', text: c.text });
        } else if (c.type === 'tool_use') {
          events.push({ ts, id: c.id || `${id}-${i}`, role: 'assistant', type: 'tool', tool: c.name, input: c.input || {} });
        }
      });
    } else if (d.type === 'system' && d.level === 'error') {
      events.push({ ts, id, role: 'system', type: 'error', text: d.content || 'Error' });
    }
  }
  return { meta, events };
}

// Claude Code injects command wrappers and reminders as user-role text.
function isHarnessText(t = '') {
  const s = t.trimStart();
  return s.startsWith('<command-') || s.startsWith('<local-command') || s.startsWith('<system-reminder>') || s.startsWith('Caveat:');
}

// Gemini CLI: ~/.gemini/tmp/<project-hash>/chats/session-*.json, one JSON
// document per session with a messages array.
export function parseGeminiSession(doc) {
  const events = [];
  const meta = { cwd: null, branch: null, sessionId: doc.sessionId || null, title: null, projectHash: doc.projectHash };
  for (const [i, m] of (doc.messages || []).entries()) {
    const ts = m.timestamp || doc.lastUpdated;
    const id = m.id || `m${i}`;
    const text = asText(m.content);
    if (m.type === 'user') {
      if (text.trim()) events.push({ ts, id, role: 'user', type: 'prompt', text });
    } else if (m.type === 'gemini' || m.type === 'model') {
      if (text.trim()) events.push({ ts, id, role: 'assistant', type: 'text', text });
      for (const [j, call] of (m.toolCalls || []).entries()) {
        const callId = call.id || `${id}-t${j}`;
        events.push({ ts: call.timestamp || ts, id: callId, role: 'assistant', type: 'tool', tool: call.name, input: call.args || {}, ...(call.status === 'awaiting_approval' ? { awaiting: true } : {}) });
        if (call.status && call.status !== 'awaiting_approval') {
          events.push({ ts: call.timestamp || ts, id: `${callId}-r`, role: 'user', type: 'result', toolUseId: callId, isError: call.status === 'error' });
        }
      }
    } else if (m.type === 'error') {
      events.push({ ts, id, role: 'system', type: 'error', text });
    } else if (m.type === 'info' || m.type === 'warning') {
      events.push({ ts, id, role: 'system', type: 'info', text });
    }
  }
  return { meta, events };
}
