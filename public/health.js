// Containers & backups panel. Renders from /api/state (the 'ops:state'
// event); "Intentionally stopped" stops watching a stopped container.
const $ = (sel) => document.querySelector(sel);
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
function since(iso) {
  if (!iso) return '–';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  return d ? `${d}d ${h}h` : h ? `${h}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 60)}m`;
}

const LEVEL = { bad: 'bad', warn: 'warn', ok: 'ok', off: '', ignored: '' };
let showAll = false;

function containerRow(c) {
  const state = c.state === 'running'
    ? `up ${since(c.startedAt)}${c.health ? ` · ${esc(c.health)}` : ''}`
    : c.state === 'missing' ? 'missing' : `${esc(c.state)}${c.finishedAt ? ` ${ago(c.finishedAt)}` : ''}`;
  const restarts = c.restartCount ? ` · ${c.restartCount} restart${c.restartCount === 1 ? '' : 's'}` : '';
  return `
    <div class="item ctr ${c.level}">
      <span class="pill ${LEVEL[c.level] || ''}"><span class="dot"></span></span>
      <div class="item-main">
        <div class="one-line pii"><b>${esc(c.name)}</b> <span class="muted">${state}${restarts}</span></div>
        ${c.problem ? `<div class="reason">${esc(c.problem)}</div>` : ''}
      </div>
      ${c.level === 'bad' && c.state !== 'running' && c.state !== 'missing' ? `<button class="btn ghost" data-unwatch="${esc(c.name)}" title="Stop flagging it until it runs again">Intentionally stopped</button>` : ''}
    </div>`;
}

function render(state) {
  const h = state.collectors.health;
  const el = $('#health');
  if (!h?.data) { el.innerHTML = `<div class="empty">${h?.error ? esc(h.error) : 'Collecting…'}</div>`; return; }
  const { containers: ctr, backups, totals } = h.data;
  $('#health-meta').textContent = `${totals.down ? `${totals.down} down · ` : ''}${ago(h.updatedAt)}`;

  let ctrHtml;
  if (!ctr.configured) ctrHtml = `<div class="empty">${esc(ctr.message)}</div>`;
  else if (ctr.error) ctrHtml = `<div class="error">${esc(ctr.error)}</div>`;
  else {
    const visible = showAll ? ctr.items : ctr.items.filter((c) => c.level === 'bad' || c.level === 'warn' || c.state === 'running');
    const hidden = ctr.items.length - visible.length;
    ctrHtml = `<div class="list">${visible.map(containerRow).join('') || '<div class="empty">No containers</div>'}</div>
      ${hidden || showAll ? `<button class="link" id="ctr-all">${showAll ? 'Hide stopped' : `Show ${hidden} stopped`}</button>` : ''}`;
  }
  const down = ctr.items?.filter((c) => c.level === 'bad').length || 0;

  const bk = backups.length
    ? backups.map((b) => `
      <div class="item">
        <span class="pill ${b.state === 'ok' ? 'ok' : 'bad'}"><span class="dot"></span></span>
        <div class="item-main">
          <div class="one-line"><b>${esc(b.label)}</b> <span class="muted">${b.latestAt ? `last ${ago(b.latestAt)} · max ${b.maxAgeHours}h` : esc(b.path)}</span></div>
          ${b.problem ? `<div class="reason">${esc(b.problem)}</div>` : ''}
        </div>
      </div>`).join('')
    : '<div class="empty">No backup folders: set BACKUP_PATHS (see README)</div>';

  el.innerHTML = `
    <div class="card ${down ? 'attention' : ''}">
      <div class="card-head"><h3>Containers</h3><span class="pill ${down ? 'bad' : ctr.configured && !ctr.error ? 'ok' : ''}">${ctr.configured && !ctr.error ? `${totals.running}/${totals.total} running${down ? ` · ${down} down` : ''}` : 'off'}</span></div>
      ${ctrHtml}
    </div>
    <div class="card ${backups.some((b) => b.state !== 'ok') ? 'attention' : ''}">
      <div class="card-head"><h3>Backups</h3></div>
      <div class="list">${bk}</div>
    </div>`;
}

let last = null;
window.addEventListener('ops:state', (e) => { last = e.detail; render(last); });

$('#health').addEventListener('click', async (e) => {
  if (e.target.id === 'ctr-all') { showAll = !showAll; if (last) render(last); return; }
  const b = e.target.closest('button[data-unwatch]');
  if (!b) return;
  b.disabled = true;
  const res = await fetch(`/api/health/containers/${encodeURIComponent(b.dataset.unwatch)}/unwatch`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  if (!res.ok) { b.textContent = (await res.json().catch(() => ({}))).error || 'Failed'; return; }
  const st = await fetch('/api/state', { cache: 'no-store' }).then((r) => r.json());
  last = st;
  render(st);
});
