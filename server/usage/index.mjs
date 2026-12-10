// Usage meter: Claude Max 5-hour and weekly windows, plus Gemini CLI and
// Antigravity activity.
//
// Three sources, from most to least exact:
//   exact      Claude Code's own rate_limits (used %, reset time), posted by
//              bridge/ops-statusline.mjs. Shown as-is while fresh.
//   calibrated Weighted tokens from the transcripts, turned into a % using
//              the ratio seen at the last exact report.
//   budget     Weighted tokens against CLAUDE_5H_BUDGET / CLAUDE_WEEKLY_BUDGET
//              if you set them.
// Without any of those the meter shows token totals and no percentage.
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveAgentDir } from '../agents/index.mjs';
import { scanActivity, dirExists } from '../agents/file-activity.mjs';
import { antigravityActivity } from '../agents/antigravity.mjs';
import { createClaudeUsageReader, sumWindow, guessFiveHourWindow, weeklyWindow, FIVE_HOURS, WEEK, HOUR } from './claude.mjs';
import { alert, recover } from '../lib/notify-hook.mjs';

const EXACT_FRESH_MS = 10 * 60_000;
const MIN_CALIBRATION_PCT = 5;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

// Validates the statusline JSON's rate_limits block.
export function cleanRateLimits(rl) {
  const out = {};
  for (const k of ['five_hour', 'seven_day']) {
    const w = rl?.[k];
    const pct = num(w?.used_percentage);
    const resets = num(w?.resets_at);
    if (pct == null || resets == null) continue;
    out[k] = { usedPercentage: Math.max(0, Math.min(1000, pct)), resetsAt: resets * 1000 };
  }
  return out;
}

function percentFor(win, { exact, calibration, budget, now }) {
  if (exact && now - exact.receivedAt < EXACT_FRESH_MS && exact.resetsAt > now) {
    return { value: exact.usedPercentage, source: 'exact', at: new Date(exact.receivedAt).toISOString() };
  }
  if (budget > 0) return { value: (win.weighted / budget) * 100, source: 'budget' };
  if (calibration?.perPercent > 0) {
    return { value: win.weighted / calibration.perPercent, source: 'calibrated', at: new Date(calibration.at).toISOString() };
  }
  return null;
}

// Pure: records + saved exact reports + calibration -> both windows.
export function claudeWindows(records, { exact = {}, calibration = {}, budgets = {}, now = Date.now() } = {}) {
  const five = exact.five_hour;
  const week = exact.seven_day;

  // 5-hour: Claude's reset time when we have it, else a guess.
  let fiveWin;
  if (five && five.resetsAt > now && five.resetsAt - FIVE_HOURS <= now) fiveWin = { start: five.resetsAt - FIVE_HOURS, end: five.resetsAt, anchored: true };
  else {
    const g = guessFiveHourWindow(records, now);
    fiveWin = g ? { ...g, anchored: false } : null;
  }
  const weekWin = weeklyWindow(week?.resetsAt, now);

  const fiveHour = fiveWin
    ? { ...fiveWin, ...sumWindow(records, fiveWin.start, Math.min(now + 1, fiveWin.end)) }
    : { start: null, end: null, anchored: false, ...sumWindow([], 0, 0) };
  fiveHour.percent = fiveWin ? percentFor(fiveHour, { exact: five, calibration: calibration.five_hour, budget: budgets.fiveHour, now }) : { value: 0, source: 'idle' };
  const weekly = { ...weekWin, ...sumWindow(records, weekWin.start, now + 1) };
  weekly.percent = percentFor(weekly, { exact: week, calibration: calibration.seven_day, budget: budgets.weekly, now });
  return { fiveHour, weekly };
}

// When a new exact report has arrived, record how many weighted tokens one
// percent was worth at that moment. Returns the updated calibration.
export function calibrate(records, exact, calibration = {}) {
  const next = { ...calibration };
  for (const [k, len] of [['five_hour', FIVE_HOURS], ['seven_day', WEEK]]) {
    const e = exact?.[k];
    if (!e || e.usedPercentage < MIN_CALIBRATION_PCT) continue;
    if (next[k]?.at >= e.receivedAt) continue;
    const start = e.resetsAt - len;
    const w = sumWindow(records, start, e.receivedAt + 1).weighted;
    if (w > 0) next[k] = { perPercent: w / e.usedPercentage, at: e.receivedAt };
  }
  return next;
}

// Gemini CLI: tmp/<hash>/chats/*.json. Newer versions record a tokens block
// on each model message; older ones only have the messages.
async function geminiCliUsage(dir, now) {
  const tmp = path.join(dir, 'tmp');
  if (!(await dirExists(tmp))) return null;
  const files = (await scanActivity(tmp, { match: (f) => f.includes(`${path.sep}chats${path.sep}`) && f.endsWith('.json'), maxDepth: 3 }))
    .filter((f) => f.mtime >= now - WEEK && f.size < 32 * 1024 * 1024);
  const win = (ms) => ({ since: now - ms, messages: 0, tokens: 0, hasTokens: false });
  const out = { fiveHour: win(FIVE_HOURS), day: win(24 * HOUR), week: win(WEEK) };
  for (const f of files) {
    let doc;
    try {
      doc = JSON.parse(await fs.readFile(f.path, 'utf8'));
    } catch {
      continue;
    }
    for (const m of doc?.messages || []) {
      if (m.type !== 'gemini') continue;
      const ts = Date.parse(m.timestamp);
      const t = Number(m.tokens?.total ?? (Number(m.tokens?.input) || 0) + (Number(m.tokens?.output) || 0)) || 0;
      for (const w of Object.values(out)) {
        if (ts >= w.since) {
          w.messages += 1;
          w.tokens += t;
          if (m.tokens) w.hasTokens = true;
        }
      }
    }
  }
  return out;
}

async function antigravityUsage(dir, now) {
  const rows = await antigravityActivity(dir, now - WEEK).catch(() => null);
  if (!rows) return null;
  const win = (ms) => {
    const r = rows.filter((x) => x.mtime >= now - ms);
    return { conversations: r.length, steps: r.reduce((a, x) => a + x.steps, 0) };
  };
  return { fiveHour: win(FIVE_HOURS), day: win(24 * HOUR), week: win(WEEK) };
}

export function createUsage(config, store, { reader = createClaudeUsageReader() } = {}) {
  const cfg = config.usage;
  const budgets = { fiveHour: cfg.fiveHourBudget, weekly: cfg.weeklyBudget };
  let exact = null; // { five_hour, seven_day, version, receivedAt }
  let calibration = null;
  const loaded = (async () => {
    exact = (await store.read('usage-exact')) || {};
    calibration = (await store.read('usage-calibration')) || {};
  })();

  async function checkThresholds(claude) {
    for (const [type, w, label] of [['usage-5h', claude.fiveHour, '5-hour'], ['usage-weekly', claude.weekly, 'weekly']]) {
      const pct = w.percent?.value;
      const key = `${type}:${w.anchored || type === 'usage-5h' ? w.end : 'rolling'}`;
      if (pct != null && pct >= cfg.warnPercent && w.percent.source !== 'idle') {
        await alert('usage', {
          title: `Claude ${label} limit at ${Math.round(pct)}%`,
          body: `${w.percent.source === 'exact' ? 'Reported by Claude Code' : 'Estimated'}${w.end ? `, resets ${new Date(w.end).toISOString()}` : ''}`,
          url: '/#dashboard',
          key,
        });
      } else if (pct != null) await recover('usage', key);
    }
  }

  const collector = {
    id: 'usage',
    intervalSeconds: cfg.refreshSeconds,
    async run() {
      await loaded;
      const now = Date.now();
      const claudeDir = await resolveAgentDir(config.agents.claudeDir, config.agents.claudeDefaultDir);
      const geminiDir = await resolveAgentDir(config.agents.geminiDir, config.agents.geminiDefaultDir);
      const { records, files, error } = await reader.read(claudeDir, now);

      const nextCal = calibrate(records, exact, calibration);
      if (JSON.stringify(nextCal) !== JSON.stringify(calibration)) {
        calibration = nextCal;
        await store.write('usage-calibration', calibration);
      }
      const claude = {
        configured: Boolean(claudeDir),
        error,
        files,
        ...claudeWindows(records, { exact, calibration, budgets, now }),
        exact: exact?.receivedAt ? { at: new Date(exact.receivedAt).toISOString(), version: exact.version || null } : null,
      };
      await checkThresholds(claude);
      return {
        claude,
        gemini: geminiDir ? await geminiCliUsage(geminiDir, now).catch(() => null) : null,
        antigravity: geminiDir ? await antigravityUsage(geminiDir, now) : null,
        warnPercent: cfg.warnPercent,
      };
    },
    digest(data) {
      const c = data?.claude;
      if (!c) return [];
      const line = (label, w) => {
        const p = w?.percent?.value;
        if (p == null) return null;
        return { text: `Claude ${label}: ${Math.round(p)}%${w.percent.source === 'exact' ? '' : ' (est.)'}`, level: p >= 95 ? 'bad' : p >= cfg.warnPercent ? 'warn' : 'ok' };
      };
      return [line('5-hour', c.fiveHour), line('weekly', c.weekly)].filter(Boolean);
    },
  };

  return {
    collector,
    // Called from /api/bridge/usage with the status line's JSON.
    async report(body) {
      await loaded;
      const limits = cleanRateLimits(body?.rate_limits);
      if (!Object.keys(limits).length) return { ok: true, stored: false };
      const receivedAt = Date.now();
      for (const k of Object.keys(limits)) limits[k].receivedAt = receivedAt;
      exact = { ...exact, ...limits, version: String(body.version || '').slice(0, 40) || null, receivedAt };
      await store.write('usage-exact', exact);
      return { ok: true, stored: true };
    },
  };
}
