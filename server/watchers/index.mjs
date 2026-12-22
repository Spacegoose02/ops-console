// Watchers: one card per agent and one pill per service, so the top of the
// dashboard answers "is everything still being watched, and who owes whom?"
//
// Per agent:
//   watcher  alive  the console can read the agent's activity (active/idle)
//            down   its folder or endpoint is gone, or the agent check fails
//            off    not set up
//   pending  Agent Inbox tasks queued for it, not picked up yet
//   owed     tasks it picked up and hasn't reported back on
//   held     open Calls from it: it is holding, waiting on you
// Each count turns overdue past its threshold (WATCH_*_OVERDUE_MINUTES).
//
// Pure function of the inputs, so it's cheap to call on every /api/state.

const ALIVE = new Set(['active', 'idle']);
const DOWN = new Set(['offline', 'error']);
const ageMin = (iso, now) => (iso ? (now - Date.parse(iso)) / 60_000 : 0);

export function buildWatchers({
  agentsState = {},
  agentsIntervalSeconds = 60,
  inbox = null,
  openCalls = [],
  collectors = {},
  health = null,
  alerts = null,
  bridge = null,
  consoleInfo = null,
  auth = null,
  thresholds = {},
  now = Date.now(),
} = {}) {
  const t = { pendingMinutes: 30, owedMinutes: 120, heldMinutes: 30, ...thresholds };
  const list = agentsState.data?.agents || [];
  // The agent check itself stopped: every watcher is in doubt.
  const stale = !agentsState.updatedAt || now - Date.parse(agentsState.updatedAt) > Math.max(5 * 60_000, agentsIntervalSeconds * 3000);
  const byAgent = inbox?.byAgent || {};

  // Calls carry the agent's display name; a bridge call with a custom
  // OPS_AGENT_NAME belongs to the first Claude Code agent.
  const owner = (c) => list.find((a) => a.id === c.agentId || a.name === c.agentName) || (c.source === 'bridge' ? list.find((a) => a.kind === 'claude-code') : null);
  const heldFor = (a) => openCalls.filter((c) => owner(c)?.id === a.id);

  const agents = list.map((a) => {
    const box = byAgent[a.id] || { pending: 0, owed: 0 };
    const held = heldFor(a);
    const oldestHeld = held.reduce((m, c) => (!m || c.createdAt < m ? c.createdAt : m), null);
    const counts = {
      pending: box.pending || 0,
      pendingMinutes: box.oldestPendingAt ? Math.round(ageMin(box.oldestPendingAt, now)) : null,
      owed: box.owed || 0,
      owedMinutes: box.oldestOwedAt ? Math.round(ageMin(box.oldestOwedAt, now)) : null,
      held: held.length,
      heldMinutes: oldestHeld ? Math.round(ageMin(oldestHeld, now)) : null,
      live: held.filter((c) => c.live).length,
    };
    const overdue = {
      pending: counts.pending > 0 && counts.pendingMinutes >= t.pendingMinutes,
      owed: counts.owed > 0 && counts.owedMinutes >= t.owedMinutes,
      held: counts.held > 0 && counts.heldMinutes >= t.heldMinutes,
    };
    const watcher = stale ? 'down' : ALIVE.has(a.state) ? 'alive' : DOWN.has(a.state) ? 'down' : 'off';
    const attention = watcher === 'down' || overdue.pending || overdue.owed || overdue.held;
    return {
      id: a.id,
      name: a.name,
      kind: a.kind,
      state: a.state,
      watcher,
      problem: stale ? 'Agent check has not run recently' : watcher === 'down' ? a.summary || a.state : null,
      lastActivity: a.lastActivity || null,
      counts,
      overdue,
      attention,
    };
  });

  const services = [];
  if (consoleInfo) {
    services.push({ id: 'console', label: `Console :${consoleInfo.port}`, detail: `v${consoleInfo.version} · up ${fmtUp(consoleInfo.uptimeSeconds)}`, level: 'ok' });
  }
  if (auth === 'off') {
    // With the bridge on, an open port also lets anyone queue work for Claude Code.
    services.push({
      id: 'password',
      label: 'No password set',
      detail: bridge?.enabled
        ? 'Anyone who can reach this port can send tasks to your agents. Set OPS_PASSWORD.'
        : 'Anyone who can reach this port can open the console. Set OPS_PASSWORD.',
      level: bridge?.enabled ? 'bad' : 'warn',
    });
  }
  const failing = Object.entries(collectors).filter(([, s]) => s?.error);
  services.push(failing.length
    ? { id: 'checks', label: `${failing.length} check${failing.length === 1 ? '' : 's'} failing`, detail: failing.map(([id, s]) => `${id}: ${s.error}`).join('; '), level: 'bad' }
    : { id: 'checks', label: 'Checks OK', detail: `${Object.keys(collectors).length} collectors`, level: 'ok' });
  if (alerts) {
    const tickAge = alerts.lastTickAt ? ageMin(alerts.lastTickAt, now) : null;
    const level = tickAge == null || tickAge > 5 ? 'bad' : alerts.devices ? 'ok' : 'warn';
    services.push({
      id: 'alerts',
      label: level === 'bad' ? 'Alerts check stalled' : alerts.devices ? 'Alerts check OK' : 'Alerts: no devices',
      detail: `${alerts.devices} device${alerts.devices === 1 ? '' : 's'}${alerts.held ? ` · ${alerts.held} held for quiet hours` : ''}`,
      level,
      href: '#digest',
    });
  }
  for (const b of health?.backups || []) {
    services.push({
      id: `backup:${b.label}`,
      label: `Backup ${b.label}`,
      detail: b.state === 'ok' ? `${Math.round(b.ageHours)}h old` : b.problem || b.state,
      level: b.state === 'ok' ? 'ok' : 'bad',
      href: '#health-panel',
    });
  }
  if (bridge) {
    services.push(bridge.enabled
      ? { id: 'bridge', label: 'Claude bridge', detail: bridge.lastSeenAt ? `last call ${fmtAgo(bridge.lastSeenAt, now)}` : 'no hook calls yet', level: bridge.lastSeenAt ? 'ok' : 'warn' }
      : { id: 'bridge', label: 'Claude bridge off', detail: 'Set BRIDGE_TOKEN to deliver tasks and answers live', level: '' });
  }

  const alive = agents.filter((a) => a.watcher === 'alive').length;
  const attention = agents.filter((a) => a.attention).length + services.filter((s) => s.level === 'bad').length;
  return { agents, services, alive, total: agents.filter((a) => a.watcher !== 'off').length, attention, thresholds: t };
}

function fmtUp(sec = 0) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  return d ? `${d}d ${h}h` : h ? `${h}h ${Math.floor((sec % 3600) / 60)}m` : `${Math.floor(sec / 60)}m`;
}
function fmtAgo(iso, now) {
  const m = ageMin(iso, now);
  if (m < 1) return 'just now';
  if (m < 60) return `${Math.round(m)}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}
