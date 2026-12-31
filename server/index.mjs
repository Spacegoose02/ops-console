import crypto from 'node:crypto';
import { loadConfig } from './config.mjs';
import { Store } from './lib/store.mjs';
import { createAuth } from './lib/auth.mjs';
import { Scheduler } from './lib/scheduler.mjs';
import { createApp } from './app.mjs';
import { createGitHubCollector } from './collectors/github.mjs';
import { createSystemCollector } from './collectors/system.mjs';
import { createAgentsCollector } from './agents/index.mjs';
import { createFeed } from './feed/index.mjs';
import { createSummarizer } from './summary/index.mjs';
import { createCalls } from './calls/index.mjs';
import { createDocket } from './docket/index.mjs';
import { dropPrivileges } from './lib/privileges.mjs';
import { createNotifier, validTimezone } from './notify/index.mjs';
import { attachNotifier, notify } from './notify/bus.mjs';
import { createWatch } from './notify/watch.mjs';
import { createDigest } from './notify/digest.mjs';
import { createUsage } from './usage/index.mjs';
import { createHealth, resolveDockerHost } from './health/index.mjs';
import { createInbox } from './inbox/index.mjs';
import { createHandoffs } from './handoffs/index.mjs';
import { createLayout } from './lib/layout.mjs';
import { createKnowledge } from './knowledge/index.mjs';
import fs from 'node:fs/promises';
import { createInsights } from './insights/index.mjs';
import { githubForge } from './insights/forge-github.mjs';
import { createLocal } from './insights/local.mjs';
import { createForgejoSource } from './sources/forgejo.mjs';
import { createSync } from './sync/index.mjs';
import { createBackups } from './backup/index.mjs';
import { createProjects } from './projects/index.mjs';

const config = loadConfig();
// Keep the Docker socket's group when dropping root, so the container list
// can still read it. A TCP socket proxy needs no group.
const dockerHost = await resolveDockerHost(config.health.dockerHost);
const socketGid = dockerHost.startsWith('unix://')
  ? await fs.stat(dockerHost.slice('unix://'.length)).then((s) => s.gid, () => null)
  : null;
const dropped = await dropPrivileges(config.dataDir, process.env, socketGid ? [socketGid] : []);
if (dropped) console.log(`running as uid ${dropped.uid}, gid ${dropped.gid}${socketGid ? `, docker socket group ${socketGid}` : ''}`);
const store = new Store(config.dataDir);
await store.init();

// Keep the session secret stable across restarts so logins survive updates.
let secret = config.sessionSecret;
if (!secret) {
  const saved = await store.read('secret');
  secret = saved?.sessionSecret || crypto.randomBytes(32).toString('hex');
  if (!saved) await store.write('secret', { sessionSecret: secret });
}
const auth = createAuth({ password: config.password, secret, sessionDays: config.sessionDays });

const scheduler = new Scheduler(store);
const github = createGitHubCollector(config);
scheduler.register(github);
scheduler.register(createSystemCollector(config));
scheduler.register(createAgentsCollector(config));
// Summaries send their own "work finished" push once the model is done.
const summarizer = createSummarizer(config.summary, store, { notify });
const feed = createFeed(config, store, { summarizer });
scheduler.register(feed.collector);
const docket = createDocket(store, config.docket);
if (!validTimezone(config.notify.timezone)) {
  console.warn(`[notify] unknown time zone "${config.notify.timezone}", using America/New_York`);
  config.notify.timezone = 'America/New_York';
}
const notifier = createNotifier({ store, config: config.notify });
await notifier.ready;
attachNotifier(notifier);
const calls = createCalls({
  store,
  docket,
  feedView: () => feed.view(scheduler.state.feed?.data),
  feedAck: (ids, done) => feed.ack(ids, done),
  keepDays: config.calls.keepDays,
});
const usage = createUsage(config, store);
scheduler.register(usage.collector);
const health = createHealth(config, store);
scheduler.register(health.collector);
// Per-repo insights reuse the GitHub collector's repo list and client (one
// rate limit). Forgejo or another forge adds its adapter to `forges`.
const repoList = () => scheduler.state.github?.data?.repos || null;
const insights = createInsights(config, store, {
  forges: { github: githubForge(github.client) },
  getRepos: repoList,
  getSessions: () => feed.view(scheduler.state.feed?.data)?.sessions || [],
});
scheduler.register(insights.collector);
const local = createLocal(config, store, { getRepos: repoList });
scheduler.register(local.collector);
// Projects that aren't on GitHub, reported by bridge/ops-projects.mjs or found in /code.
const projects = createProjects({ store, config, getRepos: repoList });
scheduler.register(projects.collector);
// Handoffs: a dated log of every finished session's summary and every
// Agent Inbox result. It reads the Feed, so it runs as its own collector.
const handoffs = createHandoffs({ store, keepDays: config.handoffs.keepDays, timezone: () => notifier.settings.timezone });
const inbox = createInbox({
  store,
  keepDays: config.inbox.keepDays,
  onDone: async (t) => {
    await handoffs.recordTask(t);
    await notify('agent-done', { title: `${t.agentName} finished a task`, body: `${t.title}${t.result ? `\n${t.result.slice(0, 300)}` : ''}`, url: '/#inbox', key: `task:${t.id}` });
  },
});
scheduler.register({
  id: 'handoffs',
  intervalSeconds: 60,
  async run() {
    await handoffs.ingest(feed.view(scheduler.state.feed?.data));
    return handoffs.summary();
  },
});
const forgejo = createForgejoSource(config.forgejo);
const sync = createSync({ config, store, source: forgejo, notify, githubState: () => scheduler.state.github });
scheduler.register(sync.collector);
// The first comparison needs the GitHub list; run it as soon as that lands.
scheduler.onUpdate((id, s) => {
  if (id === 'github' && s.data?.configured && (!scheduler.state.sync.data || scheduler.state.sync.data.waiting)) scheduler.run('sync');
});
// Decisions Log, Docs & PDFs, Live Wiki and search.
const knowledge = createKnowledge(config, store, { getRepos: () => scheduler.state.github?.data?.repos || [], local: projects.docsSource });
for (const c of knowledge.collectors) scheduler.register(c);
{
  // Every settled call lands in the Decisions Log, including older ones still in calls.json.
  const resolveCall = calls.resolve;
  calls.resolve = async (...args) => {
    const r = await resolveCall(...args);
    await knowledge.decisions.record(r).catch((err) => console.warn(`[decisions] ${err.message}`));
    return r;
  };
  const saved = await store.read('calls', { calls: [] });
  await knowledge.decisions.backfill(saved?.calls || []);
}
const { version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
const backups = createBackups(store, { version, timezone: () => notifier.settings.timezone });
scheduler.register(backups.collector);
await scheduler.restore();
scheduler.start();

// Stage 4: phone alerts (watch turns collector changes into notify() calls)
// and the morning digest. Both run off the notifier's one-minute tick.
const watch = createWatch({ store, scheduler, calls, feed, inbox, notify, config });
// Close calls you settled at the terminal before the alert check looks at them.
scheduler.onUpdate((id, s) => (id === 'feed' && s.data ? calls.reconcile(feed.view(s.data)) : null));
scheduler.onUpdate((id, s) => watch.onUpdate(id, s));
calls.onNew(() => watch.onNewCall());
const digest = createDigest({ store, scheduler, calls, docket, feed, notifier, notify, config });
notifier.onTick((t) => watch.checkHung(t));
notifier.onTick((t) => digest.maybeRun(t));
// The Watchers bar shows the alert check as alive while this keeps ticking.
const alertsTick = { at: new Date().toISOString() };
notifier.onTick(() => { alertsTick.at = new Date().toISOString(); });
await watch.prime();
notifier.start();

const server = createApp({ config, scheduler, auth, feed, calls, docket, usage, health, notifier, digest, inbox, handoffs, alertsTick, layout: createLayout(store), sync, insights, local, knowledge, backups, projects });
// The docs index needs the repo list; on a first boot that arrives after the
// first docs run, so run it again once the GitHub collector has had a go.
setTimeout(() => { scheduler.run('docs').then(() => scheduler.run('wiki')); }, 90_000).unref();
server.listen(config.port, config.host, () => {
  console.log(`ops-console listening on http://${config.host}:${config.port}`);
  console.log(`  data dir: ${config.dataDir}`);
  console.log(`  github:   ${config.github.token ? 'token set' : 'NO TOKEN (set GITHUB_TOKEN)'}`);
  console.log(`  forgejo:  ${forgejo.configured ? `${config.forgejo.url} (sync ${sync.settings.direction})` : 'off (set FORGEJO_URL and FORGEJO_TOKEN)'}`);
  console.log(`  password: ${auth.enabled ? 'on' : 'off (rely on Cloudflare Access)'}`);
  if (!auth.enabled && config.bridge.token) console.warn('  WARNING:  no OPS_PASSWORD, so anyone who can reach this port can send tasks to your agents');
  console.log(`  claude:   ${config.agents.claudeDir || `(CLAUDE_DIR empty, will try ${config.agents.claudeDefaultDir})`}`);
  console.log(`  bridge:   ${config.bridge.token ? 'on (Claude Code hook can deliver answers)' : 'off (set BRIDGE_TOKEN to answer agents live)'}`);
  console.log(`  gemini:   ${config.agents.geminiDir || `(GEMINI_DIR empty, will try ${config.agents.geminiDefaultDir})`}`);
  console.log(`  alerts:   web push on, digest ${notifier.settings.digest.enabled ? `at ${notifier.settings.digest.time}` : 'off'} (${notifier.settings.timezone})`);
  console.log(`  docker:   ${dockerHost || 'off (mount /var/run/docker.sock read-only or set DOCKER_HOST)'}`);
  console.log(`  backups:  ${config.health.backups.map((b) => b.label).join(', ') || 'none (set BACKUP_PATHS)'}`);
  console.log(`  code:     ${config.local.dir || 'off'} (local clones, read-only)`);
  console.log(`  docs:     ${config.github.token ? `every ${config.docs.refreshSeconds}s, wikis ${config.wiki.enabled ? 'via git' : 'off'}` : 'off (needs GITHUB_TOKEN)'}`);
  console.log(`  summary:  ${summarizer.enabled ? `${config.summary.model} via ${config.summary.url}` : 'heuristic (set SUMMARY_LLM_URL and SUMMARY_LLM_MODEL for model summaries)'}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    scheduler.stop();
    notifier.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
