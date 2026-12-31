// Dashboard client: polls /api/state and renders it. No framework, no build.
import { localRepoCard, localNeedsLook } from './local-ui.js';

const $ = (sel) => document.querySelector(sel);
const POLL_MS = 30_000;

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
function bytes(n) {
  if (n == null) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i += 1; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}
function duration(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  return d ? `${d}d ${h}h` : `${h}h ${Math.floor((sec % 3600) / 60)}m`;
}

let state = null;
let lastFetch = 0;

const prefs = JSON.parse(localStorage.getItem('ops-prefs') || '{}');
const savePrefs = () => localStorage.setItem('ops-prefs', JSON.stringify(prefs));

async function load() {
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (res.status === 401) { location.href = '/login'; return; }
    state = await res.json();
    lastFetch = Date.now();
    render();
  } catch {
    setLive('offline', 'bad');
  }
}

function setLive(text, cls = '') {
  const el = $('#live');
  el.className = `pill ${cls}`;
  el.innerHTML = `<span class="dot"></span><span class="live-text">${esc(text)}</span>`;
  el.title = text;
}
function tickLive() {
  if (!lastFetch) return;
  const s = Math.round((Date.now() - lastFetch) / 1000);
  if (s > 120) setLive(`stale · ${ago(new Date(lastFetch).toISOString())}`, 'warn');
  else setLive(`live · updated ${s}s`, 'ok');
}

function render() {
  document.title = state.title;
  $('#title').textContent = state.title;
  $('#logout').hidden = !state.authEnabled;
  const c = state.collectors;
  renderStats(c);
  renderServer(c.system);
  renderAgents(c.agents);
  renderRepos(c.github);
  applyBars();
  window.dispatchEvent(new CustomEvent('ops:state', { detail: state }));
  tickLive();
}

// Bar widths are set through the DOM because the CSP forbids inline styles.
function applyBars() {
  document.querySelectorAll('[data-w]').forEach((el) => { el.style.width = `${el.dataset.w}%`; });
}

function stat(label, value, cls = '') {
  return `<div class="stat ${cls}"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div></div>`;
}

function renderStats(c) {
  const t = c.github?.data?.totals || {};
  const disks = (c.system?.data?.disks || []).filter((d) => !d.error);
  const worst = disks.reduce((a, d) => (d.percent > (a?.percent ?? -1) ? d : a), null);
  const active = (c.agents?.data?.agents || []).filter((a) => a.state === 'active').length;
  const calls = state.calls?.open ?? c.feed?.data?.totals?.needsYou;
  const queued = state.docket ? state.docket.counts.todo + state.docket.counts.doing : null;
  const five = c.usage?.data?.claude?.fiveHour?.percent;
  const warnPct = c.usage?.data?.warnPercent ?? 80;
  const down = c.health?.data?.totals?.down;
  $('#stats').innerHTML = [
    `<a class="stat ${calls ? 'bad' : ''}" href="#calls"><div class="label">Open calls</div><div class="value">${calls ?? '–'}</div></a>`,
    `<a class="stat" href="#docket"><div class="label">Docket</div><div class="value">${queued ?? '–'}</div></a>`,
    five && five.source !== 'idle' ? stat('Claude 5h', `${five.source === 'exact' ? '' : '≈'}${Math.round(five.value)}%`, five.value >= 95 ? 'bad' : five.value >= warnPct ? 'warn' : '') : '',
    down != null ? `<a class="stat ${down ? 'bad' : ''}" href="#health-panel"><div class="label">Down</div><div class="value">${down}</div></a>` : '',
    stat('Repos', t.repos ?? '–'),
    stat('Open PRs', t.openPulls ?? '–', t.openPulls ? 'warn' : ''),
    stat('Failing CI', t.failing ?? '–', t.failing ? 'bad' : ''),
    stat('Open issues', t.openIssues ?? '–'),
    stat('Commits 24h', t.commits24h ?? '–'),
    stat('Agents active', active),
    worst ? stat(`${worst.label} free`, bytes(worst.free), worst.warn ? 'bad' : '') : '',
  ].join('');
}

function renderServer(s) {
  const d = s?.data;
  if (!d) { $('#server').innerHTML = `<div class="empty">${s?.error ? esc(s.error) : 'Collecting…'}</div>`; return; }
  $('#server-meta').textContent = `${d.hostname} · up ${duration(d.uptimeSeconds)} · ${ago(s.updatedAt)}`;
  const memPct = d.memory.total ? (d.memory.used / d.memory.total) * 100 : 0;
  const loadPct = (d.load[0] / d.cpus) * 100;
  const level = (p, warn = 75, bad = 90) => (p >= bad ? 'bad' : p >= warn ? 'warn' : '');
  const disks = d.disks.map((k) => k.error
    ? `<div class="row"><span>${esc(k.label)}</span><span class="error">${esc(k.error)} (${esc(k.path)})</span></div>`
    : `<div class="row"><span>${esc(k.label)}</span><span>${bytes(k.free)} free / ${bytes(k.total)} (${k.percent}%)</span></div>
       <div class="bar ${k.warn ? 'bad' : level(k.percent, 70, d.diskWarnPercent)}"><span data-w="${Math.min(100, k.percent)}"></span></div>`).join('');
  $('#server').innerHTML = `
    <div class="card"><div class="card-head"><h3>Disks</h3></div>${disks || '<div class="empty">No disks configured (DISK_PATHS)</div>'}</div>
    <div class="card"><div class="card-head"><h3>Runtime</h3></div>
      <div class="row"><span>Memory</span><span>${bytes(d.memory.used)} / ${bytes(d.memory.total)}</span></div>
      <div class="bar ${level(memPct)}"><span data-w="${memPct.toFixed(1)}"></span></div>
      <div class="row"><span>Load (1m / 5m / 15m)</span><span>${d.load.map((x) => x.toFixed(2)).join(' / ')} · ${d.cpus} cores</span></div>
      <div class="bar ${level(loadPct)}"><span data-w="${Math.min(100, loadPct).toFixed(1)}"></span></div>
    </div>`;
}

const AGENT_CLS = { active: 'ok', idle: 'info', offline: 'bad', error: 'bad', unconfigured: '' };

function renderAgents(a) {
  const list = a?.data?.agents;
  if (!list) { $('#agents').innerHTML = `<div class="empty">${a?.error ? esc(a.error) : 'Collecting…'}</div>`; return; }
  $('#agents-meta').textContent = `adapters: ${a.data.types.join(', ')}`;
  $('#agents').innerHTML = list.map((g) => `
    <div class="card">
      <div class="card-head"><h3>${esc(g.name)}</h3><span class="pill ${AGENT_CLS[g.state] || ''}"><span class="dot"></span>${esc(g.state)}</span></div>
      <div class="muted">${esc(g.summary || '')}</div>
      ${g.lastActivity ? `<div class="row"><span class="k">Last activity</span><span>${ago(g.lastActivity)}</span></div>` : ''}
      ${(g.details || []).map((x) => `<div class="row"><span class="k">${esc(x.label)}</span><span class="pii">${esc(x.value)}</span></div>`).join('')}
    </div>`).join('');
}

const CI = {
  passing: ['ok', 'CI passing'], failing: ['bad', 'CI failing'], running: ['info', 'CI running'],
  none: ['', 'no CI'], cancelled: ['warn', 'CI cancelled'], unknown: ['', 'CI ?'],
};

function attentionScore(r) {
  return (r.ci?.state === 'failing' ? 100 : 0) + (r.pulls?.length || 0) * 5 + (r.errors?.length ? 50 : 0) + (r.openIssues || 0);
}

/** A repo worth a look: failing CI, errors, open PRs, unmerged branches, or unsaved work in a local project. */
function needsLook(r) {
  if (r.local) return localNeedsLook(r);
  return r.ci?.state === 'failing' || r.errors?.length || r.pulls?.length || (r.branches?.items || []).some((b) => b.ahead > 0);
}

// One line of counts that leaves out the zeros.
function counts(r, drift) {
  const n = (v, one, many) => `${v} ${v === 1 ? one : many}`;
  const parts = [
    r.pulls?.length ? `<span class="warn">${n(r.pulls.length, 'open PR', 'open PRs')}</span>` : '',
    r.openIssues ? n(r.openIssues, 'issue', 'issues') : '',
    drift.length ? n(drift.length, 'unmerged branch', 'unmerged branches') : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : '<span class="muted">Nothing open</span>';
}

function renderRepos(g) {
  const d = g?.data;
  if (!d) { $('#repos').innerHTML = `<div class="empty">${g?.error ? esc(g.error) : 'Collecting…'}</div>`; return; }
  const locals = (state.localProjects?.projects || []).map((p) => ({ ...p, local: true, fullName: p.name, description: `${p.title || ''} ${p.kind || ''}`, pushedAt: p.changedAt }));
  if (!d.configured && !locals.length) { $('#repos').innerHTML = `<div class="empty">${esc(d.message)}</div>`; return; }
  const rl = d.rateLimit || {};
  $('#repos-meta').textContent = !d.configured ? d.message : `${ago(g.updatedAt)}${g.error ? ' · last refresh failed' : ''} · API ${rl.remaining ?? '?'}/${rl.limit ?? '?'} left`;

  const q = ($('#filter').value || '').toLowerCase();
  let repos = [...d.repos, ...locals].filter((r) => !q || r.fullName.toLowerCase().includes(q) || (r.description || '').toLowerCase().includes(q));
  if (prefs.hideForks) repos = repos.filter((r) => !r.fork);
  const sort = prefs.sort || 'pushed';
  if (sort === 'pushed' && locals.length) repos.sort((a, b) => String(b.pushedAt || '').localeCompare(String(a.pushedAt || '')));
  if (sort === 'name') repos.sort((a, b) => a.name.localeCompare(b.name));
  if (sort === 'prs') repos.sort((a, b) => (b.pulls?.length || 0) - (a.pulls?.length || 0));
  if (sort === 'attention') repos.sort((a, b) => attentionScore(b) - attentionScore(a));
  // By default only repos with something to look at; "All" shows the rest.
  const busy = repos.filter(needsLook);
  const localOnly = repos.filter((r) => r.local);
  const scope = q ? 'all' : prefs.repoScope === 'local' && localOnly.length ? 'local' : prefs.repoScope === 'all' || !busy.length ? 'all' : 'busy';
  $('#repo-scope').innerHTML = `
    <button class="chip-btn ${scope === 'busy' ? 'on' : ''}" data-scope="busy" ${busy.length ? '' : 'disabled'}>Needs a look · ${busy.length}</button>
    <button class="chip-btn ${scope === 'all' ? 'on' : ''}" data-scope="all">All · ${repos.length}</button>
    ${localOnly.length ? `<button class="chip-btn ${scope === 'local' ? 'on' : ''}" data-scope="local">Local only · ${localOnly.length}</button>` : ''}`;
  if (scope === 'busy') repos = busy;
  if (scope === 'local') repos = localOnly;

  $('#repos').innerHTML = repos.map((r) => {
    if (r.local) return localRepoCard(r);
    const [ciCls, ciText] = CI[r.ci?.state] || ['', `CI ${r.ci?.state || '?'}`];
    const last = r.commits?.[0];
    const drift = (r.branches?.items || []).filter((b) => b.ahead > 0);
    const chips = drift.slice(0, 4).map((b) =>
      `<span class="chip ${b.behind > 50 ? 'warn' : ''} pii" title="${esc(b.name)}: ${b.ahead} ahead, ${b.behind} behind ${esc(r.defaultBranch)}">${esc(b.name)} +${b.ahead}/−${b.behind}</span>`).join('');
    const attention = r.ci?.state === 'failing' || r.errors?.length;
    return `
      <div class="card ${attention ? 'attention' : ''}">
        <div class="card-head">
          <h3 class="pii"><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.name)}</a></h3>
          <div class="badges">
            ${r.ci?.url ? `<a class="pill ${ciCls}" href="${esc(r.ci.url)}" target="_blank" rel="noopener">${ciText}</a>` : `<span class="pill ${ciCls}">${ciText}</span>`}
            ${r.private ? '<span class="pill">private</span>' : ''}${r.fork ? '<span class="pill">fork</span>' : ''}
          </div>
        </div>
        <div class="row"><span class="k">${esc(r.defaultBranch || '')}${r.language ? ` · ${esc(r.language)}` : ''}</span><span>pushed ${ago(r.pushedAt)}</span></div>
        ${last ? `<div class="commit pii"><b>${esc(last.message)}</b> · ${esc(last.author || '')} · ${ago(last.date)}</div>` : `<div class="commit">${r.empty ? 'Empty repository' : 'No commits found'}</div>`}
        <div class="counts">${counts(r, drift)}</div>
        ${chips ? `<div class="chips">${chips}</div>` : ''}
        ${r.errors?.length ? `<div class="error">${esc(r.errors[0])}</div>` : ''}
        <button class="link" data-repo="${esc(r.fullName)}">Details</button>
      </div>`;
  }).join('') || '<div class="empty">No repos match.</div>';
}

function showRepo(fullName) {
  const r = state?.collectors.github.data.repos.find((x) => x.fullName === fullName);
  if (!r) return;
  const li = (items, fn) => (items?.length ? `<ul>${items.map(fn).join('')}</ul>` : '<p class="muted">None</p>');
  $('#repo-detail').innerHTML = `
    <h3 class="pii"><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.fullName)}</a></h3>
    <p class="muted pii">${esc(r.description || '')}</p>
    <h4>Open pull requests</h4>
    ${li(r.pulls, (p) => `<li class="pii"><a href="${esc(p.url)}" target="_blank" rel="noopener">#${p.number} ${esc(p.title)}</a>${p.draft ? ' <span class="chip">draft</span>' : ''} <span class="muted">· ${esc(p.author)} · ${ago(p.updatedAt)}</span></li>`)}
    <h4>Recent commits on ${esc(r.defaultBranch)}</h4>
    ${li(r.commits, (c) => `<li class="pii"><a href="${esc(c.url)}" target="_blank" rel="noopener"><code>${esc(c.sha)}</code></a> ${esc(c.message)} <span class="muted">· ${esc(c.author)} · ${ago(c.date)}</span></li>`)}
    <h4>Branches vs ${esc(r.defaultBranch)}${r.branches && r.branches.total > r.branches.compared ? ` (first ${r.branches.compared} of ${r.branches.total})` : ''}</h4>
    ${li(r.branches?.items, (b) => `<li class="pii">${esc(b.name)} <span class="muted">${b.error ? `compare failed (${esc(b.error)})` : `+${b.ahead} ahead · −${b.behind} behind`}</span></li>`)}
    ${r.errors?.length ? `<h4>Errors</h4>${li(r.errors, (e) => `<li class="error">${esc(e)}</li>`)}` : ''}`;
  $('#repo-dialog').showModal();
}

// Views: #feed, #calls, #docket, anything else is the dashboard. Each view's
// module starts and stops its own polling on hashchange.
const VIEWS = ['dashboard', 'feed', 'calls', 'docket', 'inbox', 'handoffs', 'digest', 'sync', 'projects', 'code', 'decisions', 'docs', 'wiki', 'repo'];
function showView() {
  // "#docs/owner/repo/file.md", "#repo/racky" and "#decisions?q=…" belong to their view.
  const h = location.hash.slice(1).split(/[/?]/)[0];
  const v = VIEWS.includes(h) ? h : 'dashboard';
  for (const name of VIEWS) $(`#view-${name}`).hidden = name !== v;
  document.querySelectorAll('.tab, .bottombar [data-view]').forEach((t) => t.classList.toggle('on', t.dataset.view === v));
  // On a phone, views that aren't on the bottom bar light up "More".
  const bottom = [...document.querySelectorAll('.bottombar [data-view]')].map((t) => t.dataset.view);
  $('#more-btn')?.classList.toggle('on', !bottom.includes(v) && v !== 'repo');
}
window.addEventListener('hashchange', showView);
showView();

// Wiring
$('#filter').addEventListener('input', () => state && renderRepos(state.collectors.github));
$('#sort').value = prefs.sort || 'pushed';
$('#sort').addEventListener('change', (e) => { prefs.sort = e.target.value; savePrefs(); renderRepos(state.collectors.github); });
$('#hide-forks').checked = Boolean(prefs.hideForks);
$('#hide-forks').addEventListener('change', (e) => { prefs.hideForks = e.target.checked; savePrefs(); renderRepos(state.collectors.github); });
$('#repo-scope').addEventListener('click', (e) => {
  const b = e.target.closest('[data-scope]');
  if (!b) return;
  prefs.repoScope = b.dataset.scope;
  savePrefs();
  renderRepos(state.collectors.github);
});
$('#repos').addEventListener('click', (e) => { const b = e.target.closest('button[data-repo]'); if (b) showRepo(b.dataset.repo); });

const setPrivacy = (on) => { document.body.classList.toggle('privacy', on); $('#privacy').setAttribute('aria-pressed', String(on)); };
setPrivacy(Boolean(prefs.privacy));
$('#privacy').addEventListener('click', () => { prefs.privacy = !prefs.privacy; savePrefs(); setPrivacy(prefs.privacy); });

$('#refresh').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const lbl = btn.querySelector('.lbl');
  btn.disabled = true;
  btn.classList.add('spinning');
  lbl.textContent = 'Refreshing…';
  try {
    const res = await fetch('/api/refresh', { method: 'POST' });
    if (res.status === 429) lbl.textContent = 'Just refreshed';
    await load();
  } finally {
    setTimeout(() => { btn.disabled = false; btn.classList.remove('spinning'); lbl.textContent = 'Refresh'; }, 1500);
  }
});

document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - lastFetch > 10_000) load(); });
setInterval(() => { if (!document.hidden) load(); }, POLL_MS);
setInterval(tickLive, 1000);
load();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  // A tapped alert asks an already-open app to switch views.
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'open' && typeof e.data.url === 'string') {
      const u = new URL(e.data.url, location.origin);
      if (u.origin === location.origin) location.hash = u.hash;
    }
  });
}
