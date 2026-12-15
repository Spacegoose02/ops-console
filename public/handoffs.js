// Handoffs & Reviews view: every finished session and Inbox task, by day and
// agent, with a "reviewed" mark so the tile counts what you haven't read.
import { repoLink } from './repo-ui.js';
const $ = (sel) => document.querySelector(sel);
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function dayLabel(day) {
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const today = new Date();
  const diff = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - date) / 86400_000);
  const name = date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  return diff === 0 ? `Today · ${name}` : diff === 1 ? `Yesterday · ${name}` : name;
}

const prefs = JSON.parse(localStorage.getItem('ops-handoffs') || '{}');
const savePrefs = () => localStorage.setItem('ops-handoffs', JSON.stringify(prefs));
let data = null;
let searchTimer = null;

function setBadge(n) {
  const b = $('#handoffs-badge');
  if (!b) return;
  b.hidden = !n;
  b.textContent = n;
}
window.addEventListener('ops:state', (e) => setBadge(e.detail.handoffs?.unreviewed || 0));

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

async function load() {
  const qs = new URLSearchParams();
  if (prefs.agent) qs.set('agent', prefs.agent);
  if (prefs.day) qs.set('day', prefs.day);
  if (prefs.unreviewed) qs.set('unreviewed', '1');
  const q = $('#handoffs-q').value.trim();
  if (q) qs.set('q', q);
  qs.set('limit', '300');
  try {
    data = await api('GET', `/api/handoffs?${qs}`);
    if (!data) return;
    setBadge(data.unreviewed);
    render();
  } catch {
    $('#handoffs-meta').textContent = 'offline';
  }
}

const list = (label, items, cls = '') =>
  items?.length ? `<div class="sum-row ${cls}"><span class="k">${label}</span><ul>${items.map((x) => `<li class="pii">${esc(x)}</li>`).join('')}</ul></div>` : '';

function entry(i) {
  const tag = i.source === 'model' ? '<span class="sum-tag model">AI</span>' : i.source === 'inbox' ? '<span class="sum-tag">Task</span>' : '<span class="sum-tag">Auto</span>';
  return `
    <div class="card handoff ${i.reviewedAt ? 'reviewed' : ''}" data-id="${esc(i.id)}">
      <div class="card-head">
        <div class="sum-head">${tag}<strong class="pii">${esc(i.headline)}</strong></div>
        <label class="check review" title="Mark reviewed"><input type="checkbox" data-review ${i.reviewedAt ? 'checked' : ''}> Reviewed</label>
      </div>
      <div class="muted"><span class="agent">${esc(i.agentName)}</span>${i.project ? ` · ${repoLink(i.project)}` : ''}${i.branch ? ` · <span class="pii">${esc(i.branch)}</span>` : ''} · ${time(i.endedAt)}</div>
      <div class="session-sum">
        ${list('Done', i.done, 'clamp')}
        ${list('Changed', i.changed)}
        ${list('Needs you', i.needsYou, 'needs')}
      </div>
      ${i.sessionKey ? `<a class="link" href="#feed" data-session="${esc(i.sessionKey)}">Open session</a>` : i.taskId ? '<a class="link" href="#inbox">Open inbox</a>' : ''}
    </div>`;
}

function render() {
  const d = data;
  $('#handoffs-meta').textContent = `${d.count} kept · ${d.unreviewed} to review`;
  $('#handoffs-agents').innerHTML = [
    `<button class="chip-btn ${!prefs.agent ? 'on' : ''}" data-agent="">All · ${d.count}</button>`,
    ...d.agents.map((a) => `<button class="chip-btn ${prefs.agent === a.id ? 'on' : ''}" data-agent="${esc(a.id)}">${esc(a.name)} · ${a.count}${a.unreviewed ? ` <span class="badge info">${a.unreviewed}</span>` : ''}</button>`),
  ].join('');
  $('#handoffs-unreviewed').checked = Boolean(prefs.unreviewed);
  $('#handoffs-days').innerHTML = [
    `<option value="">All days</option>`,
    ...d.days.map((x) => `<option value="${esc(x.day)}" ${prefs.day === x.day ? 'selected' : ''}>${esc(dayLabel(x.day))} (${x.count})</option>`),
  ].join('');

  const groups = new Map();
  for (const i of d.items) {
    if (!groups.has(i.day)) groups.set(i.day, []);
    groups.get(i.day).push(i);
  }
  $('#handoffs-list').innerHTML = [...groups.entries()].map(([day, items]) => {
    const open = items.filter((i) => !i.reviewedAt).length;
    return `
      <section class="day-group" data-day="${esc(day)}">
        <div class="day-head">
          <h3>${esc(dayLabel(day))} <span class="muted">${items.length}${open ? ` · ${open} to review` : ''}</span></h3>
          ${open ? '<button class="btn small" data-review-day>Mark day reviewed</button>' : ''}
        </div>
        <div class="grid two">${items.map(entry).join('')}</div>
      </section>`;
  }).join('') || `<div class="empty">${d.count ? 'Nothing matches.' : 'No handoffs yet. Each agent session lands here once it finishes.'}</div>`;
  if (d.total > d.items.length) $('#handoffs-list').insertAdjacentHTML('beforeend', `<div class="muted">Showing the newest ${d.items.length} of ${d.total}. Pick a day or search to narrow it.</div>`);
}

function showView() {
  if (location.hash === '#handoffs') load();
}
window.addEventListener('hashchange', showView);
showView();

$('#handoffs-agents').addEventListener('click', (e) => {
  const b = e.target.closest('[data-agent]');
  if (!b) return;
  prefs.agent = b.dataset.agent || '';
  prefs.day = '';
  savePrefs();
  load();
});
$('#handoffs-days').addEventListener('change', (e) => { prefs.day = e.target.value; savePrefs(); load(); });
$('#handoffs-unreviewed').addEventListener('change', (e) => { prefs.unreviewed = e.target.checked; savePrefs(); load(); });
$('#handoffs-q').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(load, 250); });

$('#handoffs-list').addEventListener('click', async (e) => {
  const sess = e.target.closest('[data-session]');
  if (sess) { sessionStorage.setItem('ops-open-session', sess.dataset.session); return; }
  const dayBtn = e.target.closest('[data-review-day]');
  if (dayBtn) {
    const day = dayBtn.closest('[data-day]').dataset.day;
    const ids = data.items.filter((i) => i.day === day && !i.reviewedAt).map((i) => i.id);
    dayBtn.disabled = true;
    await api('POST', '/api/handoffs/review', { ids, reviewed: true }).catch(() => {});
    load();
  }
});
$('#handoffs-list').addEventListener('change', async (e) => {
  const box = e.target.closest('[data-review]');
  if (!box) return;
  const id = box.closest('[data-id]').dataset.id;
  await api('POST', '/api/handoffs/review', { ids: [id], reviewed: box.checked }).catch(() => {});
  load();
});
