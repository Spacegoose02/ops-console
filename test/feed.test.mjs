import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseClaudeJsonl, parseGeminiSession } from '../server/feed/parse.mjs';
import { classifySession, looksLikeAsk } from '../server/feed/classify.mjs';
import { readTail, redact } from '../server/feed/read.mjs';
import { createFeed } from '../server/feed/index.mjs';
import { Store } from '../server/lib/store.mjs';

const fixture = (f) => new URL(`./fixtures/${f}`, import.meta.url);
const LATER = Date.parse('2026-12-08T12:00:00Z');

test('parses Claude Code JSONL, skipping sidechains and harness text', async () => {
  const { meta, events } = parseClaudeJsonl(await fs.readFile(fixture('claude-session.jsonl'), 'utf8'));
  assert.equal(meta.cwd, '/Users/me/code/my-game');
  assert.equal(meta.branch, 'feature/inventory');
  assert.ok(!events.some((e) => e.text === 'subagent noise'));
  assert.ok(!events.some((e) => /system-reminder/.test(e.text || '')));
  assert.equal(events.filter((e) => e.type === 'prompt').length, 2);
  assert.equal(events.find((e) => e.type === 'pr').url, 'https://github.com/me/my-game/pull/12');
});

test('end-of-turn text is a key update, narration is routine, and a final question needs you', async () => {
  const { events } = parseClaudeJsonl(await fs.readFile(fixture('claude-session.jsonl'), 'utf8'));
  const r = classifySession(events, { now: LATER });
  const byTitle = (t) => r.entries.find((e) => e.title.startsWith(t));
  assert.equal(byTitle('Stackable inventory is done').category, 'key');
  assert.equal(byTitle("I'll start by reading").category, 'routine');
  assert.equal(byTitle('Now running the tests').category, 'routine');
  assert.equal(byTitle('npm test').category, 'command');
  assert.equal(byTitle('git push').category, 'key');
  assert.equal(byTitle('Edit ').category, 'routine');
  assert.equal(byTitle('Opened PR #12').category, 'key');
  assert.equal(r.status, 'needs-you');
  assert.match(r.needsYou.text, /Which one do you want/);
  assert.equal(byTitle('There are two ways').category, 'needs-you');
  assert.equal(r.lastPrompt, 'Now add a sell-back price for items');
});

test('a session that is still writing is "working", not needs-you', async () => {
  const { events } = parseClaudeJsonl(await fs.readFile(fixture('claude-session.jsonl'), 'utf8'));
  const r = classifySession(events, { now: Date.parse('2026-12-08T11:01:00Z') });
  assert.equal(r.status, 'working');
  assert.equal(r.needsYou, null);
});

test('AskUserQuestion and ExitPlanMode need you right away', () => {
  const events = [
    { ts: '2026-12-08T10:00:00Z', id: 'p', role: 'user', type: 'prompt', text: 'plan it' },
    { ts: '2026-12-08T10:00:10Z', id: 't', role: 'assistant', type: 'tool', tool: 'ExitPlanMode', input: { plan: '1. do x\n2. do y' } },
  ];
  const r = classifySession(events, { now: Date.parse('2026-12-08T10:00:20Z') });
  assert.equal(r.status, 'needs-you');
  assert.equal(r.needsYou.reason, 'Plan waiting for approval');
  assert.match(r.needsYou.text, /do x/);
});

test('Gemini session with a tool awaiting approval needs you once quiet', async () => {
  const { events } = parseGeminiSession(JSON.parse(await fs.readFile(fixture('gemini-session.json'), 'utf8')));
  const r = classifySession(events, { now: LATER });
  assert.equal(r.status, 'needs-you');
  assert.equal(r.needsYou.reason, 'Possibly waiting on a permission prompt');
  assert.match(r.needsYou.text, /check-i18n/);
  assert.equal(r.entries.find((e) => e.tool === 'read_file').category, 'routine');
});

test('question detection ignores polite closers', () => {
  assert.ok(looksLikeAsk('Done. Should I also update the docs?'));
  assert.ok(looksLikeAsk('Options:\nA) keep it\nB) drop it'));
  assert.ok(!looksLikeAsk('All done, tests pass.'));
  assert.ok(!looksLikeAsk('Done. Let me know if you want anything else?'));
});

test('readTail reads only the end of big files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tail-'));
  const f = path.join(dir, 'big.jsonl');
  await fs.writeFile(f, Array.from({ length: 1000 }, (_, i) => JSON.stringify({ i })).join('\n'));
  const { text, truncated } = await readTail(f, 200);
  assert.ok(truncated);
  assert.ok(text.length <= 200);
  text.split('\n').forEach((l) => JSON.parse(l)); // no partial first line
});

test('redact hides common secrets', () => {
  const out = redact('token ghp_abcdefghijklmnopqrstuvwxyz123456 and API_KEY=supersecretvalue and Bearer abcdefghijklmnopqrstuvwxyz');
  assert.ok(!out.includes('ghp_abc'));
  assert.ok(!out.includes('supersecretvalue'));
  assert.ok(!out.includes('abcdefghijklmnopqrstuvwxyz'));
});

test('feed collector reads both agents and done-marks clear needs-you', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'feed-'));
  const claudeDir = path.join(dir, 'claude');
  const geminiDir = path.join(dir, 'gemini');
  await fs.mkdir(path.join(claudeDir, 'projects', '-Users-me-code-my-game'), { recursive: true });
  await fs.copyFile(fixture('claude-session.jsonl'), path.join(claudeDir, 'projects', '-Users-me-code-my-game', 's1.jsonl'));
  await fs.mkdir(path.join(geminiDir, 'tmp', 'abc123def456', 'chats'), { recursive: true });
  await fs.copyFile(fixture('gemini-session.json'), path.join(geminiDir, 'tmp', 'abc123def456', 'chats', 'session-1.json'));
  // Make the files look quiet (modified 10 minutes ago).
  const old = new Date(Date.now() - 10 * 60_000);
  await fs.utimes(path.join(claudeDir, 'projects', '-Users-me-code-my-game', 's1.jsonl'), old, old);
  await fs.utimes(path.join(geminiDir, 'tmp', 'abc123def456', 'chats', 'session-1.json'), old, old);

  const store = new Store(path.join(dir, 'data'));
  await store.init();
  const config = {
    agents: { configFile: path.join(dir, 'none.json'), claudeDir, geminiDir, ollamaUrl: '' },
    feed: { windowHours: 48, tailBytes: 1024 * 1024, maxSessions: 10, maxEntriesPerSession: 200, refreshSeconds: 30 },
  };
  config.agents.configFile = path.join(dir, 'agents.json');
  await fs.writeFile(config.agents.configFile, JSON.stringify({ agents: [
    { id: 'claude', type: 'claude-code', name: 'Claude Code', dir: claudeDir },
    { id: 'gemini', type: 'gemini-cli', name: 'Gemini', dir: geminiDir, projects: { abc123def456: 'my-game-i18n' } },
  ] }));

  const feed = createFeed(config, store);
  const data = await feed.collector.run();
  const v = feed.view(data);
  assert.equal(v.sessions.length, 2);
  const claude = v.sessions.find((s) => s.agentId === 'claude');
  assert.equal(claude.project, 'my-game');
  assert.equal(claude.branch, 'feature/inventory');
  assert.equal(v.sessions.find((s) => s.agentId === 'gemini').project, 'my-game-i18n');
  assert.equal(v.totals.needsYou, 2);

  await feed.ack([claude.needsYou.id]);
  const v2 = feed.view(data);
  assert.equal(v2.totals.needsYou, 1);
  assert.equal(v2.sessions.find((s) => s.agentId === 'claude').status, 'idle');
  assert.ok((await store.read('feed-acks'))[claude.needsYou.id]);

  const summary = feed.collector.summarize(data);
  assert.ok(summary.sessions.every((s) => !s.entries), 'state summary carries no entries');
});

test('a long command or subagent is work, not a permission prompt', () => {
  const now = Date.now();
  const at = (tool, input, minutes, extra = {}) => {
    const ts = new Date(now - minutes * 60_000).toISOString();
    return classifySession([{ ts, type: 'tool', role: 'assistant', id: 'x', tool, input, ...extra }], { now, lastModified: Date.parse(ts) });
  };
  assert.equal(at('Bash', { command: 'npm run build' }, 2.5).status, 'working');
  assert.equal(at('Bash', { command: 'npm run build', timeout: 600_000 }, 9).status, 'working');
  assert.equal(at('Bash', { command: 'npm publish' }, 4).status, 'needs-you');
  assert.equal(at('Agent', { description: 'research' }, 30).status, 'working');
  assert.equal(at('Agent', { description: 'research' }, 90).status, 'idle');
  assert.equal(at('Edit', { file_path: 'a' }, 2.5).status, 'needs-you');
  assert.equal(at('run_shell_command', { command: 'rm x' }, 2.5, { awaiting: true }).status, 'needs-you');
  assert.ok(!looksLikeAsk('Cleaned up.\nC: drive has 40 GB free\nAll done.'));
});
