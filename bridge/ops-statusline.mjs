#!/usr/bin/env node
// Ops Console status line for Claude Code: reports your exact Claude plan
// usage (5-hour and weekly %) to the console, and prints a short status line.
//
// Claude Code passes the status line command a JSON blob on stdin. On Pro and
// Max plans it includes rate_limits.five_hour / seven_day with used_percentage
// and resets_at, the same numbers /usage shows. That's the only exact source:
// the transcripts have token counts but not the plan's limits.
//
// Settings: ~/.claude/settings.json (see README "Usage meter").
// Env (same as ops-hook.mjs):
//   OPS_URL            e.g. http://192.168.1.10:4173 (LAN address)
//   OPS_BRIDGE_TOKEN   same value as BRIDGE_TOKEN on the container
//   OPS_STATUSLINE_QUIET=1  print nothing (only report)
// Reports at most once a minute unless the numbers change. Never blocks
// Claude Code for more than ~1.5s and never fails loudly.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const URL_BASE = (process.env.OPS_URL || '').replace(/\/$/, '');
const TOKEN = process.env.OPS_BRIDGE_TOKEN || '';
const STAMP = path.join(os.tmpdir(), `ops-statusline-${process.getuid?.() ?? 'u'}.json`);

function readStdin() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
}

const pct = (w) => (w && Number.isFinite(Number(w.used_percentage)) ? Math.round(Number(w.used_percentage)) : null);

async function report(input) {
  const rl = input.rate_limits;
  if (!URL_BASE || !TOKEN || !rl) return;
  const sig = JSON.stringify([pct(rl.five_hour), pct(rl.seven_day), rl.five_hour?.resets_at, rl.seven_day?.resets_at]);
  let last = {};
  try {
    last = JSON.parse(fs.readFileSync(STAMP, 'utf8'));
  } catch {
    /* first run */
  }
  if (last.sig === sig && Date.now() - last.at < 60_000) return;
  try {
    const res = await fetch(`${URL_BASE}/api/bridge/usage`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rate_limits: { five_hour: rl.five_hour, seven_day: rl.seven_day }, version: input.version }),
      signal: AbortSignal.timeout(1500),
    });
    if (res.ok) fs.writeFileSync(STAMP, JSON.stringify({ sig, at: Date.now() }));
  } catch {
    /* console unreachable: try again next time */
  }
}

const input = readStdin();
await report(input);
if (process.env.OPS_STATUSLINE_QUIET !== '1') {
  const parts = [input.model?.display_name].filter(Boolean);
  const five = pct(input.rate_limits?.five_hour);
  const week = pct(input.rate_limits?.seven_day);
  if (five != null) parts.push(`5h ${five}%`);
  if (week != null) parts.push(`7d ${week}%`);
  process.stdout.write(parts.join(' · '));
}
