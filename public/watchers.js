// Watchers bar: is every agent still being watched, and who owes whom.
// Renders from /api/state (the 'ops:state' event).
const $ = (sel) => document.querySelector(sel);
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const stamp = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never');
function dur(min) {
  if (min == null) return '';
  if (min < 60) return `${min}m`;
  if (min < 1440) return `${Math.round(min / 60)}h`;
  return `${Math.round(min / 1440)}d`;
}

const WATCHER = { alive: ['ok', 'Watcher alive'], down: ['bad', 'Watcher down'], off: ['', 'Not set up'] };
const DOT = { active: 'ok', idle: 'info', offline: 'bad', error: 'bad', unconfigured: '' };

function count(n, word, minutes, overdue) {
  const cls = overdue ? 'bad' : n ? 'warn' : '';
  const age = n && minutes != null ? ` (${dur(minutes)})` : '';
  return `<span class="wc ${cls}">${n} ${word}${age}${overdue ? ' · overdue' : ''}</span>`;
}

function card(a) {
  const [wcls, wtext] = WATCHER[a.watcher] || ['', a.watcher];
  const c = a.counts;
  return `
    <a class="watcher ${a.attention ? 'attention' : ''}" href="#inbox" data-agent="${esc(a.id)}">
      <div class="watcher-head">
        <b class="${DOT[a.state] || ''}"><span class="dot"></span> ${esc(a.name)}</b>
        <span class="tag ${wcls}">${esc(wtext)}</span>
      </div>
      <div class="watcher-counts">
        ${count(c.pending, 'pending', c.pendingMinutes, a.overdue.pending)} ·
        ${count(c.owed, 'owed', c.owedMinutes, a.overdue.owed)} ·
        ${count(c.held, 'held', c.heldMinutes, a.overdue.held)}
      </div>
      <div class="muted">${a.problem ? `<span class="error">${esc(a.problem)}</span>` : `last ${esc(stamp(a.lastActivity))} · ${esc(a.state)}`}</div>
    </a>`;
}

function render(state) {
  const w = state.watchers;
  const box = $('#watchers');
  if (!box) return;
  box.hidden = !w;
  if (!w) return;
  box.classList.toggle('attention', w.attention > 0);
  $('#watchers-title').textContent = `Watchers · ${w.alive} of ${w.total} alive${w.attention ? ` (${w.attention} need${w.attention === 1 ? 's' : ''} attention)` : ''}`;
  const backups = w.services.filter((s) => s.id.startsWith('backup:'));
  $('#watchers-meta').textContent = [
    w.services.find((s) => s.id === 'alerts')?.label,
    backups.length ? `Backups ${backups.every((b) => b.level === 'ok') ? 'OK' : 'need a look'}` : '',
  ].filter(Boolean).join(' · ');
  $('#watcher-cards').innerHTML = w.agents.map(card).join('') || '<div class="empty">No agents configured. Mount ~/.claude or add agents.json.</div>';
  $('#watcher-services').innerHTML = w.services.map((s) => {
    const tag = s.href ? 'a' : 'span';
    return `<${tag} class="pill ${esc(s.level)}" ${s.href ? `href="${esc(s.href)}"` : ''} title="${esc(s.detail || '')}"><span class="dot"></span>${esc(s.label)}${s.detail && s.id.startsWith('backup:') ? ` · ${esc(s.detail)}` : ''}</${tag}>`;
  }).join('');
}

// Tapping an agent opens its inbox with that agent picked.
$('#watcher-cards')?.addEventListener('click', (e) => {
  const a = e.target.closest('[data-agent]');
  if (a) sessionStorage.setItem('ops-inbox-agent', a.dataset.agent);
});

const details = $('#watchers');
if (details) {
  details.open = localStorage.getItem('ops-watchers-closed') !== '1';
  details.addEventListener('toggle', () => localStorage.setItem('ops-watchers-closed', details.open ? '0' : '1'));
}

window.addEventListener('ops:state', (e) => render(e.detail));
