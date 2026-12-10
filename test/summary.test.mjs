import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseClaudeJsonl } from '../server/feed/parse.mjs';
import { classifySession } from '../server/feed/classify.mjs';
import { createFeed } from '../server/feed/index.mjs';
import { Store } from '../server/lib/store.mjs';
import {
  buildTranscript, heuristicSummary, parseModelJson, callModel, createSummarizer, resolveApi, formatSummary,
} from '../server/summary/index.mjs';

const fixture = (f) => new URL(`./fixtures/${f}`, import.meta.url);
const LATER = Date.parse('2026-12-08T12:00:00Z');
const MODEL_REPLY = JSON.stringify({
  headline: 'Added stackable inventory, opened PR #12',
  done: ['Made items stack up to 99'],
  changed: ['PR #12', 'inventory.js'],
  needs_you: ['Pick a sell-back pricing approach'],
});

async function classified() {
  const { meta, events } = parseClaudeJsonl(await fs.readFile(fixture('claude-session.jsonl'), 'utf8'));
  return { meta, result: classifySession(events, { now: LATER }) };
}

const cfg = (over = {}) => ({ url: 'http://ollama:11434', model: 'qwen3:8b', api: 'auto', apiKey: '', timeoutSeconds: 30, maxInputChars: 12000, backfillHours: 24, keepDays: 14, ...over });

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    const r = await handler(url, body, calls.length);
    return { ok: r.status === 200, status: r.status, json: async () => r.json, text: async () => JSON.stringify(r.json || {}) };
  };
  fn.calls = calls;
  return fn;
}

test('transcript keeps prompts, end-of-turn messages and PRs, and redacts secrets', async () => {
  const { meta, result } = await classified();
  result.entries.push({ category: 'prompt', title: 'x', text: 'use token ghp_abcdefghijklmnopqrstuvwxyz123456 please' });
  const t = buildTranscript(result, { project: 'my-game', branch: meta.branch });
  assert.match(t, /Project: my-game/);
  assert.match(t, /YOU: /);
  assert.match(t, /AGENT \(end of turn\): Stackable inventory is done/);
  assert.match(t, /PR: Opened PR #12/);
  assert.match(t, /WAITING ON YOU/);
  assert.ok(!t.includes('ghp_abc'));
  assert.ok(buildTranscript(result, {}, 2000).length < 2600, 'respects the size budget');
});

test('heuristic summary lists files, PRs and what needs you', async () => {
  const { result } = await classified();
  const h = heuristicSummary(result);
  assert.equal(h.source, 'heuristic');
  assert.ok(h.headline);
  assert.ok(h.changed.some((c) => /PR #12/.test(c)));
  assert.ok(h.changed.some((c) => /Edited \d+ file/.test(c)));
  assert.deepEqual(h.needsYou, ['Asked you a question']);
});

test('parseModelJson tolerates fences and think blocks', () => {
  const s = parseModelJson(`<think>hmm</think>\n\`\`\`json\n${MODEL_REPLY}\n\`\`\``);
  assert.equal(s.headline, 'Added stackable inventory, opened PR #12');
  assert.deepEqual(s.needsYou, ['Pick a sell-back pricing approach']);
  assert.throws(() => parseModelJson('no json here'));
  assert.match(formatSummary(s), /Needs you: Pick a sell-back/);
});

test('picks the API from the URL', () => {
  assert.equal(resolveApi(cfg()), 'ollama');
  assert.equal(resolveApi(cfg({ url: 'http://lmstudio:1234/v1' })), 'openai');
  assert.equal(resolveApi(cfg({ api: 'openai' })), 'openai');
});

test('calls Ollama /api/chat in JSON mode', async () => {
  const f = fakeFetch(() => ({ status: 200, json: { message: { content: MODEL_REPLY } } }));
  const out = await callModel(cfg(), 'transcript', f);
  assert.equal(f.calls[0].url, 'http://ollama:11434/api/chat');
  assert.equal(f.calls[0].body.format, 'json');
  assert.equal(f.calls[0].body.stream, false);
  assert.equal(parseModelJson(out).changed.length, 2);
});

test('OpenAI-compatible: sends the key and retries without response_format on 400', async () => {
  const f = fakeFetch((url, body) => (body.response_format
    ? { status: 400, json: { error: 'unsupported' } }
    : { status: 200, json: { choices: [{ message: { content: MODEL_REPLY } }] } }));
  await callModel(cfg({ url: 'http://lmstudio:1234', api: 'openai', apiKey: 'k' }), 't', f);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].url, 'http://lmstudio:1234/v1/chat/completions');
  assert.equal(f.calls[0].headers.Authorization, 'Bearer k');
});

async function feedFixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sum-'));
  const proj = path.join(dir, 'claude', 'projects', '-Users-me-code-my-game');
  await fs.mkdir(proj, { recursive: true });
  const file = path.join(proj, 's1.jsonl');
  await fs.copyFile(fixture('claude-session.jsonl'), file);
  const quiet = new Date(Date.now() - 10 * 60_000);
  await fs.utimes(file, quiet, quiet);
  const store = new Store(path.join(dir, 'data'));
  await store.init();
  const config = {
    agents: { configFile: path.join(dir, 'agents.json'), claudeDir: path.join(dir, 'claude'), geminiDir: '' },
    feed: { windowHours: 48, tailBytes: 1024 * 1024, maxSessions: 10, maxEntriesPerSession: 200, refreshSeconds: 30 },
  };
  await fs.writeFile(config.agents.configFile, JSON.stringify({ agents: [{ id: 'claude', type: 'claude-code', name: 'Claude Code', dir: path.join(dir, 'claude') }] }));
  return { dir, file, store, config };
}

test('feed shows heuristic summaries when no model is configured', async () => {
  const { store, config } = await feedFixture();
  const summarizer = createSummarizer(cfg({ url: '', model: '' }), store);
  const feed = createFeed(config, store, { summarizer });
  const v = feed.view(await feed.collector.run());
  const s = v.sessions[0];
  assert.equal(s.sessionSummary.source, 'heuristic');
  assert.equal(s.aiSummary, null);
  assert.equal(s.aiSummaryPending, false);
  assert.equal(v.summaries.enabled, false);
});

test('model summary is generated once per transcript version, cached, and pushed', async () => {
  const { file, store, config } = await feedFixture();
  const f = fakeFetch(() => ({ status: 200, json: { message: { content: MODEL_REPLY } } }));
  const pushes = [];
  const summarizer = createSummarizer(cfg(), store, { fetchImpl: f, notify: async (type, p) => pushes.push({ type, ...p }), log: {} });
  const feed = createFeed(config, store, { summarizer });

  const data = await feed.collector.run();
  assert.equal(feed.view(data).sessions[0].aiSummaryPending, true);
  await summarizer.idle();
  let s = feed.view(data).sessions[0];
  assert.equal(s.sessionSummary.source, 'model');
  assert.match(s.aiSummary, /^Added stackable inventory/);
  assert.equal(s.aiSummaryPending, false);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].type, 'agent-done');
  assert.equal(pushes[0].key, `agent-done:${s.key}:${s.lastActivity}`);

  // Same transcript: no new model call.
  await feed.collector.run();
  await summarizer.idle();
  assert.equal(f.calls.length, 1);
  assert.ok((await store.read('agent-summaries'))[s.key].summary);

  // Survives a restart via the data volume.
  const again = createSummarizer(cfg(), store, { fetchImpl: f, log: {} });
  const feed2 = createFeed(config, store, { summarizer: again });
  s = feed2.view(await feed2.collector.run()).sessions[0];
  assert.equal(s.sessionSummary.source, 'model');
  assert.equal(f.calls.length, 1);

  // Transcript changed: summarized again.
  await fs.appendFile(file, '\n');
  const quiet = new Date(Date.now() - 5 * 60_000);
  await fs.utimes(file, quiet, quiet);
  await feed2.collector.run();
  await again.idle();
  assert.equal(f.calls.length, 2);
});

test('model failure falls back to the heuristic and does not retry every refresh', async () => {
  const { store, config } = await feedFixture();
  const f = fakeFetch(() => ({ status: 500, json: { error: 'boom' } }));
  const summarizer = createSummarizer(cfg(), store, { fetchImpl: f, log: {} });
  const feed = createFeed(config, store, { summarizer });
  await feed.collector.run();
  await summarizer.idle();
  const data = await feed.collector.run();
  await summarizer.idle();
  assert.equal(f.calls.length, 1);
  assert.equal(feed.view(data).sessions[0].sessionSummary.source, 'heuristic');
});
