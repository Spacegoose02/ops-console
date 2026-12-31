// MCP server at POST /mcp, so agents can use the console as a tool: search
// past decisions and docs, read a repo's status, work the Docket and Inbox,
// and ask you a question with fixed options.
//
// Streamable HTTP without sessions: every request stands alone, so a console
// restart never breaks a connected agent. Plain calls answer with JSON.
// ask_user and wait_for_answer answer with an event stream, because they can
// wait minutes for your tap and the client needs to hear something meanwhile.
// Same bearer token as the hook (BRIDGE_TOKEN).
import { redact } from '../feed/read.mjs';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const KEEPALIVE_MS = 20_000;
const DEFAULT_WAIT = 300;
const MAX_WAIT = 1800;

const clip = (t, n) => { const s = String(t ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const text = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, minimum, maximum) => ({ type: 'integer', description, minimum, maximum });
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

const INSTRUCTIONS =
  "The user's own operations console. Before asking the user something, check search_knowledge and list_decisions: " +
  'they may have settled it already. When you do need a decision, use ask_user with short, distinct options; it ' +
  'reaches their phone. Put follow-up work you are not doing now on the Docket.';

export function createMcp({ version, calls, docket, inbox, knowledge, focus, log = console }) {
  const docketItem = (i) => ({ id: i.id, title: i.title, project: i.project, status: i.status, notes: clip(i.notes, 2000), updatedAt: i.updatedAt });

  async function waitFor(id, seconds, signal) {
    const deadline = Date.now() + seconds * 1000;
    while (!signal.aborted) {
      const left = deadline - Date.now();
      const r = await calls.poll(id, Math.max(0, Math.min(5000, left)), { deliver: () => !signal.aborted });
      if (!r) throw bad('no such question');
      if (r.status === 'answered') return { question_id: id, status: 'answered', answer: r.answer };
      if (r.status !== 'open') {
        return { question_id: id, status: r.status, note: r.status === 'deferred' ? 'The user put this on their Docket for later. Carry on without it or stop here.' : 'The user closed the question without answering. Do not ask it again.' };
      }
      if (left <= 0) break;
    }
    await calls.release(id);
    return { question_id: id, status: 'waiting', note: 'No answer yet. The question stays in the console; call wait_for_answer with this question_id to keep waiting.' };
  }

  const waitSeconds = int(`How long to wait for the answer (default ${DEFAULT_WAIT}).`, 0, MAX_WAIT);
  const tools = [
    calls && {
      name: 'ask_user',
      description: "Ask the user a question and wait for the answer. It shows up on their phone with one button per option. Use it for decisions that are theirs to make, not for progress updates.",
      inputSchema: schema({
        question: text('The question, short and self-contained: they may not have the conversation in front of them.', { maxLength: 2000 }),
        options: { type: 'array', description: 'Two to six short, distinct answers. Leave out for a free-text answer.', items: { type: 'string', maxLength: 200 }, maxItems: 6 },
        context: text('What they need to know to decide.', { maxLength: 6000 }),
        project: text('Repository or folder name this is about.'),
        agent: text('Your name as the user knows it, such as "Claude Code".'),
        wait_seconds: waitSeconds,
      }, ['question']),
      annotations: WRITE,
      stream: true,
      async run(a, { signal, client }) {
        const { id } = await calls.ask({ ...a, agent: a.agent || client });
        return waitFor(id, a.wait_seconds ?? DEFAULT_WAIT, signal);
      },
    },
    calls && {
      name: 'wait_for_answer',
      description: 'Keep waiting for a question that ask_user returned as "waiting".',
      inputSchema: schema({ question_id: text('The question_id from ask_user.'), wait_seconds: waitSeconds }, ['question_id']),
      annotations: READ,
      stream: true,
      run: (a, { signal }) => waitFor(a.question_id, a.wait_seconds ?? DEFAULT_WAIT, signal),
    },
    knowledge && {
      name: 'search_knowledge',
      description: "Search the user's past decisions, the docs in all their repositories, and wikis.",
      inputSchema: schema({ query: text('Words to look for.'), scope: text('Where to look (default all).', { enum: ['all', 'decisions', 'docs', 'wiki'] }), limit: int('Results per source (default 8).', 1, 25) }, ['query']),
      annotations: READ,
      run(a) {
        const limit = a.limit || 8;
        const scopes = !a.scope || a.scope === 'all' ? ['decisions', 'docs', 'wiki'] : [a.scope];
        const r = Object.fromEntries(scopes.map((s) => [s, knowledge.search(a.query, s, limit)[s]]));
        if (r.decisions) r.decisions = r.decisions.map(decision);
        return r;
      },
    },
    knowledge && {
      name: 'read_doc',
      description: 'Read one Markdown file found with search_knowledge.',
      inputSchema: schema({ repo: text('The "repo" of the result, such as "owner/name".'), path: text('The "path" of the result.') }, ['repo', 'path']),
      annotations: READ,
      async run(a) {
        const d = await knowledge.docs.markdown(a.repo, a.path);
        if (!d) throw bad('no such document');
        return { repo: d.repo ?? a.repo, path: d.path ?? a.path, url: d.url, markdown: clip(d.markdown, 60_000) };
      },
    },
    knowledge && {
      name: 'list_decisions',
      description: "The user's settled decisions, newest first.",
      inputSchema: schema({ project: text('Only this repository.'), limit: int('How many (default 20).', 1, 100) }),
      annotations: READ,
      run(a) {
        const key = repoKey(a.project);
        const items = knowledge.decisions.list({ limit: 5000 }).items.filter((d) => !key || repoKey(d.project) === key);
        return { total: items.length, decisions: items.slice(0, a.limit || 20).map(decision) };
      },
    },
    knowledge && {
      name: 'log_decision',
      description: 'Record a decision the user made in this conversation, so later sessions can find it. Only log what they actually decided.',
      inputSchema: schema({ question: text('What was being decided.'), answer: text('What the user decided.'), project: text('Repository it applies to.'), agent: text('Your name.') }, ['question', 'answer']),
      annotations: WRITE,
      run: async (a, { client }) => decision(await knowledge.decisions.add({ ...a, question: redact(a.question), answer: redact(a.answer), agent: a.agent || client }, { reason: 'Logged by an agent', source: 'agent' })),
    },
    focus && {
      name: 'get_repo_status',
      description: 'CI, open pull requests, unmerged branches, open questions, agent sessions and Docket items for one repository, or the state of a project that only lives on a PC. Without a repo, lists every repository with its CI state.',
      inputSchema: schema({ repo: text('Repository name.') }),
      annotations: READ,
      run(a) {
        const f = focus(a.repo || '');
        if (!a.repo) return f;
        const g = f.github;
        return {
          repo: f.name,
          lastActivity: f.lastActivity,
          github: g ? {
            fullName: g.fullName, url: g.url, defaultBranch: g.defaultBranch, ci: g.ci, openIssues: g.openIssues,
            commits: g.commits, pulls: g.pulls,
            unmergedBranches: (g.branches?.items || []).filter((b) => b.ahead > 0),
            errors: g.errors,
          } : null,
          localOnly: f.local ? { kind: f.local.kind, version: f.local.version, machine: f.local.machine, path: f.local.path, changedAt: f.local.changedAt, git: f.local.git, builds: f.local.builds, checklist: f.local.checklist, docs: f.local.docs.map((d) => d.path), docsRepo: f.local.fullName } : null,
          openQuestions: (f.calls?.open || []).map((c) => ({ agent: c.agentName, question: clip(c.text, 600), askedAt: c.createdAt })),
          sessions: (f.sessions || []).slice(0, 8).map((s) => ({ agent: s.agentName, status: s.status, branch: s.branch, lastActivity: s.lastActivity, summary: s.sessionSummary?.headline || s.summary?.title || null })),
          docket: (f.docket || []).filter((i) => i.status !== 'done').map(docketItem),
        };
      },
    },
    docket && {
      name: 'list_docket',
      description: "The user's work queue, in their order.",
      inputSchema: schema({ status: text('Default: everything not done.', { enum: ['todo', 'doing', 'done'] }), project: text('Only this repository.') }),
      annotations: READ,
      run(a) {
        const key = repoKey(a.project);
        return { items: docket.list().filter((i) => (a.status ? i.status === a.status : i.status !== 'done') && (!key || repoKey(i.project) === key)).map(docketItem) };
      },
    },
    docket && {
      name: 'add_docket_item',
      description: 'Add work to the bottom of the queue.',
      inputSchema: schema({ title: text('One line.', { maxLength: 300 }), notes: text('Details.', { maxLength: 8000 }), project: text('Repository name.'), agent: text('Your name.') }, ['title']),
      annotations: WRITE,
      run: async (a, { client }) => docketItem(await docket.add({ title: a.title, notes: a.notes, project: a.project }, { type: 'agent', agent: clip(a.agent || client, 60) || null })),
    },
    docket && {
      name: 'update_docket_item',
      description: 'Move an item to doing or done, or replace its notes.',
      inputSchema: schema({ id: text('The item id (d_…).'), status: text('New status.', { enum: ['todo', 'doing', 'done'] }), notes: text('Replaces the notes.', { maxLength: 8000 }) }, ['id']),
      annotations: WRITE,
      run: async ({ id, ...patch }) => docketItem(await docket.update(id, patch)),
    },
    inbox && {
      name: 'list_tasks',
      description: "Tasks the user sent to an agent's inbox.",
      inputSchema: schema({ agent: text('Agent id, such as "claude" or "antigravity".'), status: text('Default queued.', { enum: ['queued', 'delivered', 'done'] }) }),
      annotations: READ,
      run: (a) => ({ tasks: inbox.list({ agent: a.agent, status: a.status || 'queued' }).slice(-50) }),
    },
    inbox && {
      name: 'claim_task',
      description: 'Take the oldest queued task for an agent. Report on it with report_task when you finish.',
      inputSchema: schema({ agent: text('Agent id.'), project: text('Your repository; tasks for other repositories are skipped.') }, ['agent']),
      annotations: WRITE,
      run: async (a) => ({ task: (await inbox.claim({ agent: a.agent, cwd: a.project || '' })).task }),
    },
    inbox && {
      name: 'report_task',
      description: 'Finish a task you claimed, with a short summary for the user.',
      inputSchema: schema({ id: text('The task id (t_…).'), result: text('What you did.', { maxLength: 20000 }) }, ['id', 'result']),
      annotations: WRITE,
      run: async (a) => { const t = await inbox.report(a.id, { result: a.result }); return { id: t.id, status: t.status }; },
    },
  ].filter(Boolean);
  const byName = new Map(tools.map((t) => [t.name, t]));

  const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  async function callTool(tool, args, ctx) {
    try {
      validate(tool.inputSchema, args);
      const out = await tool.run(args, ctx);
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] };
    } catch (err) {
      if (!err.status) log.error?.(`[mcp] ${tool.name}: ${err.stack || err.message}`);
      return { isError: true, content: [{ type: 'text', text: err.status ? err.message : 'internal error' }] };
    }
  }

  /** Handles one authenticated request. `send` is app.mjs's JSON responder. */
  async function handle(req, res, { send, readJson }) {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { Allow: 'POST' });
    let msg;
    try {
      msg = await readJson(req, 256 * 1024);
    } catch (err) {
      return send(res, err.status || 400, fail(null, -32700, err.message));
    }
    if (Array.isArray(msg) || msg.jsonrpc !== '2.0') return send(res, 400, fail(null, -32600, 'expected one JSON-RPC message'));
    if (msg.id === undefined || msg.id === null || !msg.method) {
      res.writeHead(202);
      return res.end(); // a notification, or a reply to something we never ask
    }
    const { id, method, params = {} } = msg;
    if (method === 'initialize') {
      return send(res, 200, reply(id, {
        protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'ops-console', title: 'Ops Console', version },
        instructions: INSTRUCTIONS,
      }));
    }
    if (method === 'ping') return send(res, 200, reply(id, {}));
    if (method === 'tools/list') {
      return send(res, 200, reply(id, { tools: tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) }));
    }
    if (method !== 'tools/call') return send(res, 200, fail(id, -32601, `unknown method ${clip(method, 80)}`));
    const tool = byName.get(params.name);
    if (!tool) return send(res, 200, fail(id, -32602, `unknown tool ${clip(params.name, 80)}`));
    const args = params.arguments ?? {};
    const gone = new AbortController();
    const ctx = { signal: gone.signal, client: 'Agent' };
    if (!tool.stream) return send(res, 200, reply(id, await callTool(tool, args, ctx)));

    // The agent gave up or its session ended: stop holding the question.
    res.on('close', () => { if (!res.writableEnded) gone.abort(); });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const event = (m) => { if (!res.destroyed) res.write(`event: message\ndata: ${JSON.stringify(m)}\n\n`); };
    const token = params._meta?.progressToken;
    let n = 0;
    const beat = () => {
      n += 1;
      if (token !== undefined) event({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: n, message: 'Waiting for the user' } });
      else if (!res.destroyed) res.write(': waiting\n\n');
    };
    beat();
    const timer = setInterval(beat, KEEPALIVE_MS);
    try {
      event(reply(id, await callTool(tool, args, ctx)));
    } finally {
      clearInterval(timer);
      res.end();
    }
  }

  return { handle, tools: tools.map((t) => t.name) };
}

const repoKey = (name) => (String(name ?? '').trim().split(/[\\/]+/).filter(Boolean).at(-1) || '').replace(/\.git$/i, '').toLowerCase();
const decision = (d) => ({ question: clip(d.question, 1200), answer: clip(d.answer, 1200), project: d.project, agent: d.agent, decidedAt: d.decidedAt });

// The small part of JSON Schema the tools above use.
function validate(s, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw bad('arguments must be an object');
  for (const k of s.required) if (args[k] === undefined || args[k] === '') throw bad(`${k} is required`);
  for (const [k, v] of Object.entries(args)) {
    const p = s.properties[k];
    if (!p) throw bad(`unknown argument ${clip(k, 60)}`);
    const ok = p.type === 'integer' ? Number.isInteger(v) && v >= p.minimum && v <= p.maximum
      : p.type === 'array' ? Array.isArray(v) && v.length <= p.maxItems && v.every((x) => typeof x === 'string')
        : typeof v === 'string' && (!p.enum || p.enum.includes(v));
    if (!ok) throw bad(`${k} must be ${p.enum ? `one of ${p.enum.join(', ')}` : p.type === 'integer' ? `a whole number from ${p.minimum} to ${p.maximum}` : p.type === 'array' ? `a list of up to ${p.maxItems} strings` : 'text'}`);
  }
}
