// HTTP layer: static PWA files, a small JSON API and the optional login page.
// Built on node:http only, so the image has no runtime dependencies.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildWatchers } from './watchers/index.mjs';
import { buildFocus, knownRepos } from './focus/index.mjs';
import { createMcp } from './mcp/index.mjs';
import { stalledTasks } from './inbox/index.mjs';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const VERSION = JSON.parse(
  await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Paths reachable without a session (login page needs its own assets, and
// the manifest/icons so iOS can install the PWA from the login screen).
const PUBLIC_PATHS = new Set(['/login', '/login.js', '/api/health', '/styles.css', '/manifest.webmanifest', '/favicon.svg']);

export function createApp({ config, scheduler, auth, feed, calls, docket, usage, health, notifier, digest, inbox, handoffs, alertsTick, layout, sync, insights, local, knowledge, backups, projects }) {
  const refreshCooldownMs = 30_000;
  let lastManualRefresh = 0;
  let bridgeSeenAt = null;

  // Every source the focus page and the MCP get_repo_status tool draw on.
  function focusSources() {
    const st = scheduler.state || {};
    return {
      github: st.github?.data || null,
      local: projects ? projects.list() : null,
      feed: feed ? feed.view(st.feed?.data) || { sessions: [], needsYou: [] } : null,
      calls: calls ? calls.list() : null,
      docket: docket ? docket.list() : null,
      inbox: inbox ? inbox.list() : null,
      handoffs: handoffs ? handoffs.query({ limit: 500 }).items : null,
      decisions: knowledge ? knowledge.decisions.list({ limit: 2000 }).items : null,
      docs: knowledge ? knowledge.docs.overview().repos : null,
      sync: sync && st.sync?.data?.configured ? st.sync.data : null,
    };
  }
  const mcp = createMcp({
    version: VERSION,
    calls,
    docket,
    inbox,
    knowledge,
    focus(repo) {
      const src = focusSources();
      if (repo) return buildFocus(repo.slice(0, 300), src);
      const ci = new Map((src.github?.repos || []).map((r) => [r.name?.toLowerCase(), r]));
      return { repos: knownRepos(src).map((r) => ({ name: r.name, lastActivity: r.lastActivity, ci: ci.get(r.key)?.ci?.state || null, openPulls: ci.get(r.key)?.pulls?.length ?? null })) };
    },
  });

  // Agents you can send Inbox tasks to, and how each one gets them.
  function inboxAgents() {
    const list = scheduler.state?.agents?.data?.agents || [];
    return list
      .filter((a) => a.state !== 'unconfigured' || a.kind === 'claude-code')
      .map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        delivery: a.kind === 'claude-code' && config.bridge?.token ? 'bridge' : 'queue',
      }));
  }

  async function watchers() {
    const alerts = notifier ? await notifier.view('') : null;
    return buildWatchers({
      agentsState: scheduler.state?.agents || {},
      agentsIntervalSeconds: scheduler.collectors?.get?.('agents')?.intervalSeconds || 60,
      inbox: inbox ? inbox.summary() : null,
      openCalls: calls ? calls.list().open : [],
      collectors: Object.fromEntries(Object.entries(scheduler.state || {}).map(([id, s]) => [id, { error: s.error }])),
      health: scheduler.state?.health?.data || null,
      alerts: alerts ? { devices: alerts.devices.length, held: alerts.held, lastTickAt: alertsTick?.at || null } : null,
      bridge: calls ? { enabled: Boolean(config.bridge?.token), lastSeenAt: bridgeSeenAt } : null,
      auth: auth.enabled ? 'on' : 'off',
      consoleInfo: { port: config.port, version: VERSION, uptimeSeconds: Math.round(process.uptime()) },
      thresholds: config.watchers,
    });
  }

  const peer = (req) => String(req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
  function clientIp(req) {
    // TRUSTED_PROXIES names the addresses whose headers count; empty = any.
    if (config.trustProxy && (!config.trustedProxies?.length || config.trustedProxies.includes(peer(req)))) {
      const cf = req.headers['cf-connecting-ip'];
      if (cf) return String(cf);
      const xff = req.headers['x-forwarded-for'];
      if (xff) return String(xff).split(',')[0].trim();
    }
    return peer(req);
  }
  const isHttps = (req) =>
    config.trustProxy ? req.headers['x-forwarded-proto'] === 'https' : Boolean(req.socket.encrypted);

  function send(res, status, body, headers = {}) {
    const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
    const payload = isObj ? JSON.stringify(body) : body;
    res.writeHead(status, {
      'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    });
    res.end(payload);
  }

  async function readBody(req, limit = 16 * 1024) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  // Every state-changing API takes JSON only, so a cross-site form post
  // (which can't set this content type) never reaches it.
  async function readJson(req, limit) {
    if (!String(req.headers['content-type']).startsWith('application/json')) {
      throw Object.assign(new Error('expected JSON'), { status: 415 });
    }
    try {
      const v = JSON.parse(await readBody(req, limit));
      if (!v || typeof v !== 'object') throw new Error();
      return v;
    } catch (err) {
      if (err.status) throw err;
      throw Object.assign(new Error('bad JSON'), { status: 400 });
    }
  }

  function bridgeAuthed(req) {
    const token = config.bridge?.token;
    if (!token) return false;
    const m = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    if (!m) return false;
    const a = crypto.createHash('sha256').update(m[1].trim()).digest();
    const b = crypto.createHash('sha256').update(token).digest();
    return crypto.timingSafeEqual(a, b);
  }

  // /api/bridge/*: called by the Claude Code hook on the machine where the
  // agent runs, with a bearer token instead of the browser session.
  async function handleBridge(req, res, url) {
    const p = url.pathname;
    if (!config.bridge?.token || !calls) return send(res, 404, { error: 'bridge disabled (set BRIDGE_TOKEN)' });
    const ip = clientIp(req);
    if (auth.throttled(ip, peer(req))) return send(res, 429, { error: 'too many attempts' });
    if (!bridgeAuthed(req)) {
      auth.recordFailure(ip, peer(req));
      return send(res, 401, { error: 'bad bridge token' });
    }
    bridgeSeenAt = new Date().toISOString();
    if (p === '/mcp') return mcp.handle(req, res, { send, readJson });
    if (p === '/api/bridge/ping') return send(res, 200, { ok: true, version: VERSION });
    // Agent Inboxes. The Claude Code hook claims on every turn end; other
    // agents (or your own scripts) can poll GET and claim/report the same way.
    if (inbox && p === '/api/bridge/inbox' && req.method === 'GET') {
      const agent = url.searchParams.get('agent') || '';
      return send(res, 200, { tasks: inbox.list({ agent, status: url.searchParams.get('status') || 'queued' }) });
    }
    if (inbox && p === '/api/bridge/inbox/claim' && req.method === 'POST') {
      const b = await readJson(req, 256 * 1024);
      return send(res, 200, await inbox.claim({
        agent: b.agent_id || b.agent,
        sessionId: b.session_id,
        cwd: b.cwd,
        lastMessage: typeof b.last_assistant_message === 'string' ? b.last_assistant_message : '',
        closeOnly: b.close_only === true,
      }));
    }
    const im = p.match(/^\/api\/bridge\/inbox\/(t_[a-f0-9]+)\/report$/);
    if (inbox && im && req.method === 'POST') {
      const b = await readJson(req, 256 * 1024);
      return send(res, 200, await inbox.report(im[1], { status: b.status || 'done', result: typeof b.result === 'string' ? b.result : '' }));
    }
    // Claude Code status line (bridge/ops-statusline.mjs): exact rate limits.
    if (p === '/api/bridge/usage' && req.method === 'POST' && usage) {
      return send(res, 200, await usage.report(await readJson(req, 64 * 1024)));
    }
    // Projects that aren't on GitHub (bridge/ops-projects.mjs).
    if (projects && p === '/api/bridge/projects' && req.method === 'POST') {
      return send(res, 200, await projects.report(await readJson(req, 32 * 1024 * 1024)));
    }
    if (p === '/api/bridge/calls' && req.method === 'POST') {
      return send(res, 200, await calls.register(await readJson(req, 256 * 1024)));
    }
    let m = p.match(/^\/api\/bridge\/calls\/(c_[a-f0-9]+)$/);
    if (m && req.method === 'GET') {
      const wait = Math.max(0, Math.min(30, Number(url.searchParams.get('wait')) || 0)) * 1000;
      const r = await calls.poll(m[1], wait);
      return r ? send(res, 200, r) : send(res, 404, { error: 'no such call' });
    }
    m = p.match(/^\/api\/bridge\/calls\/(c_[a-f0-9]+)\/release$/);
    if (m && req.method === 'POST') return send(res, 200, await calls.release(m[1]));
    if (p === '/api/bridge/docket' && docket) {
      if (req.method === 'GET') {
        const status = url.searchParams.get('status');
        const project = url.searchParams.get('project');
        return send(res, 200, { items: docket.list().filter((i) => (!status || i.status === status) && (!project || i.project === project)) });
      }
      if (req.method === 'POST') {
        const body = await readJson(req, 64 * 1024);
        return send(res, 200, await docket.add(body, { type: 'agent', agent: String(body.agent || '').slice(0, 60) || null }));
      }
    }
    m = p.match(/^\/api\/bridge\/docket\/(d_[a-f0-9]+)$/);
    if (m && docket && req.method === 'PATCH') {
      const { status, notes } = await readJson(req, 64 * 1024);
      return send(res, 200, await docket.update(m[1], { ...(status !== undefined ? { status } : {}), ...(notes !== undefined ? { notes } : {}) }));
    }
    return send(res, 404, { error: 'not found' });
  }

  async function serveStatic(req, res, urlPath) {
    let rel = urlPath === '/' ? '/index.html' : urlPath;
    if (rel === '/login') rel = '/login.html';
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
    try {
      const body = await fs.readFile(file);
      const ext = path.extname(file);
      const etag = `"${crypto.createHash('sha1').update(body).digest('base64url')}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag });
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': TYPES[ext] || 'application/octet-stream',
        // Always revalidate; the service worker handles offline caching.
        'Cache-Control': 'no-cache',
        ETag: etag,
      });
      res.end(body);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'EISDIR') return send(res, 404, 'Not found');
      throw err;
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (config.allowedHosts?.length && p !== '/api/health') {
      const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
      if (!config.allowedHosts.includes(host)) return send(res, 421, { error: 'unknown host (see ALLOWED_HOSTS)' });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: https://avatars.githubusercontent.com; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    );

    if (p === '/api/health') return send(res, 200, { ok: true, version: VERSION });

    if (p === '/login' && req.method === 'POST') {
      if (!auth.enabled) return send(res, 302, '', { Location: '/' });
      const ip = clientIp(req);
      if (auth.throttled(ip, peer(req))) return send(res, 302, '', { Location: '/login?e=locked' });
      const form = new URLSearchParams(await readBody(req));
      if (auth.checkPassword(form.get('password'))) {
        auth.recordSuccess(ip, peer(req));
        return send(res, 302, '', { Location: '/', 'Set-Cookie': auth.cookieHeader(auth.issue(), isHttps(req)) });
      }
      auth.recordFailure(ip, peer(req));
      return send(res, 302, '', { Location: '/login?e=bad' });
    }
    if (p === '/logout') {
      return send(res, 302, '', { Location: auth.enabled ? '/login' : '/', 'Set-Cookie': auth.cookieHeader('', isHttps(req)) });
    }

    if (p.startsWith('/api/bridge/') || p === '/mcp') return handleBridge(req, res, url);

    if (!auth.isAuthed(req) && !PUBLIC_PATHS.has(p) && !p.startsWith('/icons/')) {
      if (p.startsWith('/api/')) return send(res, 401, { error: 'unauthorized' });
      return send(res, 302, '', { Location: '/login' });
    }

    if (p === '/api/state' && req.method === 'GET') {
      return send(res, 200, {
        version: VERSION,
        title: config.title,
        serverTime: new Date().toISOString(),
        authEnabled: auth.enabled,
        collectors: scheduler.snapshot(),
        calls: calls ? calls.summary() : null,
        docket: docket ? docket.summary() : null,
        bridge: Boolean(config.bridge?.token),
        digest: digest ? (await digest.list()).items[0]?.headline || null : null,
        inbox: inbox ? inbox.summary() : null,
        handoffs: handoffs ? handoffs.summary() : null,
        watchers: await watchers(),
        knowledge: knowledge ? knowledge.summary() : null,
        localProjects: projects ? projects.summary() : null,
      });
    }

    // Decisions, Docket, Inbox and the rest of what only the console knows.
    if (backups && p === '/api/backup' && req.method === 'GET') {
      return send(res, 200, await backups.build(), { 'Content-Disposition': `attachment; filename="${backups.fileName()}"` });
    }

    if (p === '/api/refresh' && req.method === 'POST') {
      const now = Date.now();
      if (now - lastManualRefresh < refreshCooldownMs) {
        return send(res, 429, { error: 'Refreshed recently, try again shortly' });
      }
      lastManualRefresh = now;
      const only = url.searchParams.get('collector');
      // Slow collectors (disk walks, per-repo insights) run in the background.
      const SLOW = new Set(['local', 'insights', 'projects']);
      const ids = only ? [only] : [...scheduler.collectors.keys()].filter((id) => id !== 'local' && id !== 'projects');
      ids.filter((id) => SLOW.has(id)).forEach((id) => scheduler.run(id));
      await Promise.all(ids.filter((id) => !SLOW.has(id)).map((id) => scheduler.run(id)));
      return send(res, 200, { ok: true });
    }

    if (p === '/api/feed' && req.method === 'GET' && feed) {
      const st = scheduler.state.feed || {};
      const v = feed.view(st.data) || { sessions: [], needsYou: [], totals: {} };
      const key = url.searchParams.get('session');
      if (key) {
        const session = v.sessions.find((s) => s.key === key);
        return session ? send(res, 200, session) : send(res, 404, { error: 'no such session' });
      }
      // The list view drops routine entries to stay light on a phone.
      const sessions = v.sessions.map((s) => ({ ...s, entries: s.entries.filter((e) => e.category !== 'routine') }));
      return send(res, 200, { ...v, sessions, updatedAt: st.updatedAt, error: st.error });
    }

    // One repository's slice of everything: #repo/<name>.
    if (p === '/api/focus' && req.method === 'GET') {
      const src = focusSources();
      const repo = (url.searchParams.get('repo') || '').slice(0, 300);
      if (!repo) return send(res, 200, { repos: knownRepos(src) });
      const out = buildFocus(repo, src);
      return out ? send(res, 200, out) : send(res, 400, { error: 'repo required' });
    }

    if (p === '/api/feed/ack' && req.method === 'POST' && feed) {
      // Requiring JSON means a cross-site form post can't reach this.
      if (!String(req.headers['content-type']).startsWith('application/json')) return send(res, 415, { error: 'expected JSON' });
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, { error: 'bad JSON' });
      }
      const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).filter((x) => typeof x === 'string' && x.length < 300);
      if (!ids.length) return send(res, 400, { error: 'ids required' });
      await feed.ack(ids, body.done !== false);
      return send(res, 200, { ok: true });
    }

    if (p === '/api/calls' && req.method === 'GET' && calls) {
      return send(res, 200, { ...calls.list(), bridge: Boolean(config.bridge?.token) });
    }
    let m = p.match(/^\/api\/calls\/([^/]{1,600})$/);
    if (m && req.method === 'POST' && calls) {
      let id;
      try { id = decodeURIComponent(m[1]); } catch { return send(res, 400, { error: 'bad id' }); }
      const body = await readJson(req);
      return send(res, 200, await calls.resolve(id, body));
    }

    if (p === '/api/docket' && docket) {
      if (req.method === 'GET') return send(res, 200, { items: docket.list(), summary: docket.summary() });
      if (req.method === 'POST') return send(res, 200, await docket.add(await readJson(req, 64 * 1024)));
    }
    m = p.match(/^\/api\/docket\/(d_[a-f0-9]+)$/);
    if (m && docket) {
      if (req.method === 'PATCH') return send(res, 200, await docket.update(m[1], await readJson(req, 64 * 1024)));
      if (req.method === 'DELETE') return send(res, 200, await docket.remove(m[1]));
    }

    // Stage 4: phone alerts and the morning digest.
    if (notifier) {
      if (p === '/api/notify' && req.method === 'GET') {
        return send(res, 200, await notifier.view(url.searchParams.get('endpoint') || ''));
      }
      if (p === '/api/notify/settings' && req.method === 'POST') {
        return send(res, 200, { settings: await notifier.updateSettings(await readJson(req)) });
      }
      if (p === '/api/notify/subscribe' && req.method === 'POST') {
        return send(res, 200, await notifier.subscribe(await readJson(req)));
      }
      if (p === '/api/notify/unsubscribe' && req.method === 'POST') {
        const body = await readJson(req);
        return send(res, 200, await notifier.unsubscribe({ endpoint: String(body.endpoint || ''), id: String(body.id || '') }));
      }
      if (p === '/api/notify/test' && req.method === 'POST') {
        const body = await readJson(req);
        return send(res, 200, await notifier.test(typeof body.endpoint === 'string' ? body.endpoint : ''));
      }
    }
    if (digest) {
      if (p === '/api/digest' && req.method === 'GET') return send(res, 200, await digest.list());
      if (p === '/api/digest/run' && req.method === 'POST') {
        const body = await readJson(req);
        return send(res, 200, await digest.run({ push: body.push === true }));
      }
    }

    if (p === '/api/insights' && req.method === 'GET' && insights) {
      const st = scheduler.state.insights || {};
      const repo = url.searchParams.get('repo');
      if (!repo) return send(res, 200, { ...(scheduler.snapshot().insights || {}) });
      const d = insights.detail(st.data, repo);
      return d ? send(res, 200, { ...d, updatedAt: st.updatedAt }) : send(res, 404, { error: 'no insights for that repo yet' });
    }
    // Local-only projects: one in full, or show / hide it.
    if (projects && p === '/api/projects' && req.method === 'GET') {
      const key = url.searchParams.get('key');
      if (!key) return send(res, 200, { projects: projects.list() });
      const d = projects.get(key.slice(0, 300));
      return d ? send(res, 200, d) : send(res, 404, { error: 'no such project' });
    }
    if (projects && p === '/api/projects/hide' && req.method === 'POST') {
      const body = await readJson(req);
      return send(res, 200, await projects.hide(String(body.key || '').slice(0, 300), body.hidden !== false));
    }
    if (p === '/api/local' && req.method === 'GET' && local) {
      const st = scheduler.state.local || {};
      return send(res, 200, { ...(st.data || {}), updatedAt: st.updatedAt, running: st.running, error: st.error });
    }
    if (p === '/api/local/recalc' && req.method === 'POST' && local) {
      await readJson(req);
      const st = scheduler.state.local;
      if (st?.running) return send(res, 202, { ok: true, running: true });
      local.recalc();
      scheduler.run('local'); // can take minutes on a big share; the page polls
      return send(res, 202, { ok: true, running: true });
    }

    // Agent Inboxes
    if (inbox && p === '/api/inbox') {
      if (req.method === 'GET') {
        const stuck = stalledTasks(inbox.list(), feed?.view(scheduler.state?.feed?.data)?.sessions, { minutes: config.watchers?.stuckMinutes });
        return send(res, 200, { tasks: inbox.list().map((t) => (stuck[t.id] ? { ...t, stuck: stuck[t.id] } : t)), agents: inboxAgents(), summary: inbox.summary(), bridge: Boolean(config.bridge?.token) });
      }
      if (req.method === 'POST') return send(res, 200, await inbox.add(await readJson(req, 64 * 1024), { agents: inboxAgents() }));
    }
    m = p.match(/^\/api\/inbox\/(t_[a-f0-9]+)$/);
    if (inbox && m) {
      if (req.method === 'POST') return send(res, 200, await inbox.update(m[1], await readJson(req, 64 * 1024)));
      if (req.method === 'DELETE') return send(res, 200, await inbox.remove(m[1]));
    }

    // Handoffs & Reviews
    if (handoffs && p === '/api/handoffs' && req.method === 'GET') {
      const sp = url.searchParams;
      return send(res, 200, handoffs.query({
        agent: sp.get('agent') || '',
        day: sp.get('day') || '',
        q: (sp.get('q') || '').slice(0, 200),
        unreviewed: sp.get('unreviewed') === '1',
        limit: Number(sp.get('limit')) || 200,
      }));
    }
    if (handoffs && p === '/api/handoffs/review' && req.method === 'POST') {
      const body = await readJson(req, 64 * 1024);
      const ids = (Array.isArray(body.ids) ? body.ids : []).filter((x) => typeof x === 'string' && x.length < 300).slice(0, 1000);
      if (!ids.length) return send(res, 400, { error: 'ids required' });
      return send(res, 200, await handoffs.review(ids, body.reviewed !== false));
    }

    // Tile home layout
    if (layout && p === '/api/layout') {
      if (req.method === 'GET') return send(res, 200, await layout.get());
      if (req.method === 'PUT') {
        const body = await readJson(req, 16 * 1024);
        return send(res, 200, await layout.set(body.section || 'working', body.order));
      }
      if (req.method === 'DELETE') {
        await readJson(req);
        return send(res, 200, await layout.reset(url.searchParams.get('section') || ''));
      }
    }

    // GitHub <-> Forgejo sync.
    if (sync && p === '/api/sync' && req.method === 'GET') {
      const st = scheduler.state.sync || {};
      return send(res, 200, { ...(st.data || {}), settings: sync.settings, updatedAt: st.updatedAt, running: st.running, error: st.error });
    }
    if (sync && p === '/api/sync/settings' && req.method === 'POST') {
      const settings = await sync.updateSettings(await readJson(req));
      scheduler.run('sync');
      return send(res, 200, { settings });
    }
    if (sync && p === '/api/sync/action' && req.method === 'POST') {
      const body = await readJson(req);
      const repo = typeof body.repo === 'string' ? body.repo.slice(0, 300) : '';
      if (!repo || !['sync', 'create', 'replace'].includes(body.action)) return send(res, 400, { error: 'repo and action required' });
      const r = await sync.action(repo, body.action, { confirm: body.confirm === true });
      if (r.ok) setTimeout(() => scheduler.run('sync'), body.action === 'sync' ? 8000 : 3000).unref?.();
      return send(res, r.ok ? 200 : 409, r);
    }
    m = p.match(/^\/api\/health\/containers\/([\w.-]{1,128})\/unwatch$/);
    if (m && req.method === 'POST' && health) {
      await readJson(req);
      const r = await health.unwatch(m[1]);
      if (r.changed) await scheduler.run('health');
      return send(res, r.ok ? 200 : 409, r);
    }

    if (knowledge && /^\/api\/(decisions|docs|wiki|search)(\/|$)/.test(p)) {
      const handled = await knowledge.handle(req, res, url, { send, readJson });
      if (handled !== false) return handled;
    }

    if (p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return serveStatic(req, res, p);
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'internal error' });
      else res.end();
    });
  });
}
