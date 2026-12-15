// The Calls view doubles as the one "needs you" queue: open calls on top
// (calls.js), then finished agent work you haven't reviewed yet, then things
// that are broken (failing CI, containers down, failed backups, full disks).
import { esc, ago, repoLink } from './repo-ui.js';
const $ = (sel) => document.querySelector(sel);
const POLL_MS = 15_000;

let review = [];
let broken = [];
let openCalls = 0;
let timer = null;

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  if (res.status === 401) { location.href = '/login'; return null; }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

/** Everything broken right now, worst first, from the /api/state snapshot. */
export function brokenItems(state) {
  const out = [];
  const c = state?.collectors || {};
  for (const r of c.github?.data?.repos || []) {
    if (r.ci?.state === 'failing') out.push({ level: 'bad', what: 'CI failing', repo: r.name, detail: r.commits?.[0]?.message || '', url: r.ci.url || r.url, at: r.pushedAt });
  }
  const h = c.health?.data;
  for (const k of h?.containers?.items || []) {
    if (k.level === 'bad') out.push({ level: 'bad', what: 'Container down', name: k.name, detail: k.problem || k.status || k.state || '', url: '#dashboard' });
  }
  for (const b of h?.backups || []) {
    if (b.state !== 'ok') out.push({ level: 'warn', what: 'Backup', name: b.label, detail: b.problem || b.state, url: '#dashboard' });
  }
  for (const d of c.system?.data?.disks || []) {
    if (d.warn) out.push({ level: 'warn', what: 'Disk nearly full', name: d.label, detail: `${d.percent}% used`, url: '#dashboard' });
  }
  return out;
}

function renderSummary() {
  const parts = [
    [openCalls, 'call', 'calls', 'bad', '#calls'],
    [review.length, 'to review', 'to review', 'info', '#review-panel'],
    [broken.length, 'broken', 'broken', 'warn', '#broken-panel'],
  ].filter(([n]) => n);
  $('#queue-summary').innerHTML = parts.length
    ? parts.map(([n, one, many, cls, href]) => `<a class="pill ${cls}" href="${href}" data-jump><b>${n}</b> ${n === 1 ? one : many}</a>`).join('')
    : '<span class="pill ok"><span class="dot"></span>Nothing needs you</span>';
}

function renderReview() {
  $('#review-panel').hidden = !review.length;
  $('#review-meta').textContent = review.length ? `${review.length} finished, newest first` : '';
  $('#review-list').innerHTML = review.slice(0, 20).map((i) => `
    <div class="item review-item" data-id="${esc(i.id)}">
      <div class="item-main">
        <div class="one-line pii"><b>${esc(i.headline)}</b></div>
        <div class="muted"><span class="agent">${esc(i.agentName)}</span>${i.project ? ` · ${repoLink(i.project)}` : ''} · ${ago(i.endedAt)}${i.needsYou?.length ? ' · <span class="needs-flag">asks something</span>' : ''}</div>
      </div>
      ${i.sessionKey ? `<a class="btn ghost small" href="#feed" data-session="${esc(i.sessionKey)}">Open</a>` : ''}
      <button class="btn small" data-reviewed="${esc(i.id)}">Reviewed</button>
    </div>`).join('') + (review.length > 20 ? `<div class="muted">and ${review.length - 20} more in Handoffs</div>` : '');
}

function renderBroken() {
  $('#broken-panel').hidden = !broken.length;
  $('#broken-meta').textContent = broken.length ? `${broken.length}` : '';
  $('#broken-list').innerHTML = broken.map((b) => `
    <div class="item broken ${b.level}">
      <span class="pill ${b.level}">${esc(b.what)}</span>
      <div class="item-main">
        <div class="one-line">${b.repo ? repoLink(b.repo) : `<b class="pii">${esc(b.name)}</b>`}</div>
        ${b.detail ? `<div class="muted one-line pii">${esc(b.detail)}</div>` : ''}
      </div>
      ${b.url && !b.url.startsWith('#') ? `<a class="btn ghost small" href="${esc(b.url)}" target="_blank" rel="noopener">Open</a>` : ''}
    </div>`).join('');
}

function render() { renderSummary(); renderReview(); renderBroken(); }

async function loadReview() {
  try {
    const d = await api('GET', '/api/handoffs?unreviewed=1&limit=100');
    if (!d) return;
    review = d.items || [];
    render();
  } catch { /* the Handoffs module may be off */ }
}

window.addEventListener('ops:state', (e) => {
  broken = brokenItems(e.detail);
  openCalls = e.detail.calls?.open ?? 0;
  if (location.hash.startsWith('#calls')) render();
});

window.addEventListener('ops:calls', (e) => { openCalls = e.detail.open; renderSummary(); });

$('#view-calls').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-reviewed]');
  if (btn) {
    btn.disabled = true;
    const id = btn.dataset.reviewed;
    try {
      await api('POST', '/api/handoffs/review', { ids: [id] });
      review = review.filter((i) => i.id !== id);
      render();
    } catch { btn.disabled = false; }
    return;
  }
  if (e.target.closest('#review-all')) {
    const ids = review.map((i) => i.id);
    if (!ids.length) return;
    try { await api('POST', '/api/handoffs/review', { ids }); review = []; render(); } catch { /* keep the list */ }
    return;
  }
  const sess = e.target.closest('.review-item [data-session]');
  if (sess) sessionStorage.setItem('ops-open-session', sess.dataset.session);
  const jump = e.target.closest('[data-jump]');
  if (jump) {
    e.preventDefault();
    document.querySelector(jump.getAttribute('href'))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
});

function sync() {
  clearInterval(timer);
  if (location.hash !== '#calls') return;
  loadReview();
  timer = setInterval(() => { if (!document.hidden) loadReview(); }, POLL_MS);
}
window.addEventListener('hashchange', sync);
sync();
