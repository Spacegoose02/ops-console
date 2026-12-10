import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  usageRecord, createClaudeUsageReader, sumWindow, guessFiveHourWindow, weeklyWindow, weighted, HOUR, WEEK,
} from '../server/usage/claude.mjs';
import { claudeWindows, calibrate, cleanRateLimits, createUsage } from '../server/usage/index.mjs';
import { Store } from '../server/lib/store.mjs';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'ops-usage-'));
const line = (id, ts, u, model = 'claude-opus-4-5') => JSON.stringify({
  type: 'assistant', timestamp: new Date(ts).toISOString(), requestId: `r${id}`,
  message: { id: `m${id}`, model, role: 'assistant', content: [], usage: { input_tokens: u[0], output_tokens: u[1], cache_creation_input_tokens: u[2] || 0, cache_read_input_tokens: u[3] || 0 } },
});

test('usageRecord reads assistant usage and skips everything else', () => {
  const r = usageRecord(line(1, Date.parse('2026-12-08T10:00:00Z'), [10, 20, 30, 40]));
  assert.deepEqual([r.key, r.input, r.output, r.cacheWrite, r.cacheRead], ['m1:r1', 10, 20, 30, 40]);
  assert.equal(usageRecord('{"type":"user","message":{"content":"usage"}}'), null);
  assert.equal(usageRecord('not json "usage" "assistant"'), null);
  assert.equal(usageRecord(line(2, Date.now(), [1, 1], '<synthetic>')), null);
  assert.equal(weighted({ input: 100, output: 100, cacheWrite: 100, cacheRead: 100 }), 100 + 500 + 125 + 10);
});

test('reader dedupes repeated lines and reads only what was appended', async () => {
  const dir = await tmp();
  const proj = path.join(dir, 'projects', '-home-me-game');
  await fs.mkdir(path.join(proj, 's1', 'subagents'), { recursive: true });
  const now = Date.now();
  const f = path.join(proj, 's1.jsonl');
  // Same message written twice (one line per content block): counted once.
  await fs.writeFile(f, `${line(1, now - 60_000, [100, 10])}\n${line(1, now - 60_000, [100, 50])}\n{"type":"user"}\n`);
  await fs.writeFile(path.join(proj, 's1', 'subagents', 'a.jsonl'), `${line(9, now - 30_000, [5, 5])}\n`);
  const reader = createClaudeUsageReader();
  let { records } = await reader.read(dir, now);
  assert.equal(records.length, 2);
  assert.equal(records.find((r) => r.key === 'm1:r1').output, 50);

  // Partial last line is left for the next run.
  await fs.appendFile(f, line(2, now - 10_000, [7, 7]).slice(0, 40));
  ({ records } = await reader.read(dir, now));
  assert.equal(records.length, 2);
  await fs.appendFile(f, `${line(2, now - 10_000, [7, 7]).slice(40)}\n`);
  ({ records } = await reader.read(dir, now));
  assert.equal(records.length, 3);

  // Old records drop out.
  ({ records } = await reader.read(dir, now + 9 * 24 * HOUR));
  assert.equal(records.length, 0);
});

test('5-hour window guess and weekly anchoring', () => {
  const t0 = Date.parse('2026-12-08T10:17:00Z');
  const recs = [{ ts: t0 }, { ts: t0 + 2 * HOUR }, { ts: t0 + 6 * HOUR }];
  const g = guessFiveHourWindow(recs, t0 + 6.5 * HOUR);
  assert.equal(new Date(g.start).toISOString(), '2026-12-08T16:00:00.000Z');
  assert.equal(guessFiveHourWindow(recs, t0 + 12 * HOUR), null);

  const reset = Date.parse('2026-12-01T08:00:00Z');
  const w = weeklyWindow(reset, Date.parse('2026-12-10T00:00:00Z'));
  assert.equal(new Date(w.end).toISOString(), '2026-12-15T08:00:00.000Z');
  assert.equal(w.end - w.start, WEEK);
  assert.equal(weeklyWindow(null, 1e12).anchored, false);
});

test('exact reports win while fresh, then calibrated estimates take over', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const rec = (ts, out) => ({ key: String(ts), ts, model: 'm', input: 0, output: out, cacheWrite: 0, cacheRead: 0 });
  const records = [rec(now - 2 * HOUR, 1000), rec(now - HOUR, 1000)]; // 10,000 weighted
  const exact = cleanRateLimits({ five_hour: { used_percentage: 20, resets_at: (now + 2 * HOUR) / 1000 }, seven_day: { used_percentage: 4, resets_at: (now + 3 * 24 * HOUR) / 1000 } });
  for (const k of Object.keys(exact)) exact[k].receivedAt = now - 60_000;

  let w = claudeWindows(records, { exact, now });
  assert.equal(w.fiveHour.percent.source, 'exact');
  assert.equal(w.fiveHour.percent.value, 20);
  assert.equal(w.fiveHour.anchored, true);
  assert.equal(w.weekly.anchored, true);

  const cal = calibrate(records, exact, {});
  assert.equal(cal.five_hour.perPercent, 500); // 10,000 weighted tokens = 20%
  assert.equal(cal.seven_day, undefined); // under 5%: too noisy to calibrate

  // 20 minutes later, 1000 more output tokens: estimate moves on its own.
  const later = now + 20 * 60_000;
  w = claudeWindows([...records, rec(later - 1000, 1000)], { exact, calibration: cal, now: later });
  assert.equal(w.fiveHour.percent.source, 'calibrated');
  assert.equal(w.fiveHour.percent.value, 30);
  assert.equal(w.weekly.percent, null);

  // A configured budget beats calibration.
  w = claudeWindows(records, { calibration: cal, budgets: { weekly: 100_000 }, now: later });
  assert.equal(w.weekly.percent.source, 'budget');
  assert.equal(w.weekly.percent.value, 10);
});

test('usage collector stores bridge reports and reads gemini and transcripts', async () => {
  const dir = await tmp();
  const claude = path.join(dir, 'claude', 'projects', 'p');
  await fs.mkdir(claude, { recursive: true });
  const now = Date.now();
  await fs.writeFile(path.join(claude, 's.jsonl'), `${line(1, now - 60_000, [100, 100])}\n`);
  const chats = path.join(dir, 'gemini', 'tmp', 'abc', 'chats');
  await fs.mkdir(chats, { recursive: true });
  await fs.writeFile(path.join(chats, 'c.json'), JSON.stringify({ messages: [
    { type: 'user', timestamp: new Date(now - 1000).toISOString() },
    { type: 'gemini', timestamp: new Date(now - 1000).toISOString(), tokens: { input: 10, output: 5, total: 15 } },
  ] }));
  const store = new Store(path.join(dir, 'data'));
  await store.init();
  const config = {
    usage: { refreshSeconds: 60, fiveHourBudget: 0, weeklyBudget: 0, warnPercent: 80 },
    agents: { claudeDir: path.join(dir, 'claude'), geminiDir: path.join(dir, 'gemini') },
  };
  const u = createUsage(config, store);
  assert.deepEqual(await u.report({ rate_limits: {} }), { ok: true, stored: false });
  await u.report({ rate_limits: { five_hour: { used_percentage: 42, resets_at: Math.floor(now / 1000) + 3600 } }, version: '2.1.300' });
  const data = await u.collector.run();
  assert.equal(data.claude.fiveHour.percent.value, 42);
  assert.equal(data.claude.fiveHour.messages, 1);
  assert.equal(data.gemini.fiveHour.messages, 1);
  assert.equal(data.gemini.fiveHour.tokens, 15);
  assert.equal(data.antigravity, null);
  assert.deepEqual(u.collector.digest(data)[0], { text: 'Claude 5-hour: 42%', level: 'ok' });
  assert.equal((await store.read('usage-exact')).five_hour.usedPercentage, 42);
});
