// Tile home: the "Working now" grid on the dashboard, and the registry any
// module can add tiles to.
//
//   import { registerTile } from '/tiles.js';
//   registerTile({
//     id: 'decisions',            // stable: it is the saved layout key
//     title: 'Decisions Log',
//     icon: '🗂️',                 // emoji or 1-3 characters
//     href: '#decisions',         // where a tap goes
//     order: 70,                  // default position (built-ins use 10..90)
//     section: 'working',         // 'working' (default) or another section id
//     render(state) {             // state = /api/state JSON; null hides it
//       return { count, badgeTone, line, tone, sub };
//     },
//   });
//
// Without importing: (window.__opsTiles ||= []).push(def, ...) in any load
// order, or window.dispatchEvent(new CustomEvent('ops:tiles', { detail: def | [defs] }))
// once this module has loaded (it is the first module script in index.html).
// Sections other than 'working' get their own heading; name one with
// registerSection({ id, title, order }).
//
// Hold a tile for 3 seconds to pick it up, then drag it to a new spot. The
// order is saved on the server (/api/layout) so every device shows the same.
const HOLD_MS = 3000;
const MOVE_CANCEL_PX = 10;

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const TONES = new Set(['ok', 'warn', 'bad', 'info']);
const tone = (t) => (TONES.has(t) ? t : '');

const defs = new Map();
const sections = new Map([['working', { id: 'working', title: 'Working now', order: 0 }]]);
let state = null;
let layout = JSON.parse(localStorage.getItem('ops-layout') || 'null') || { sections: {} };
let dragging = null;

export function registerTile(def) {
  if (!def || typeof def.id !== 'string' || !/^[\w.:-]{1,60}$/.test(def.id) || typeof def.render !== 'function') {
    console.warn('[tiles] ignored a tile without a valid id or render()', def);
    return;
  }
  defs.set(def.id, { section: 'working', order: 100, icon: '•', ...def });
  schedule();
}

export function registerSection(sec) {
  if (!sec?.id || !/^[\w.:-]{1,60}$/.test(sec.id)) return;
  sections.set(sec.id, { order: 50, title: sec.id, ...sec });
  schedule();
}

window.addEventListener('ops:tiles', (e) => [].concat(e.detail || []).forEach(registerTile));
// Tiles queued before this module ran: (window.__opsTiles ||= []).push(def, ...)
// works in any script order. After load, push() registers straight away.
const early = Array.isArray(window.__opsTiles) ? window.__opsTiles.flat() : [];
window.__opsTiles = { push: (...d) => d.flat().forEach(registerTile) };
early.forEach(registerTile);
window.addEventListener('ops:tile-sections', (e) => [].concat(e.detail || []).forEach(registerSection));
window.addEventListener('ops:state', (e) => { state = e.detail; schedule(); });

let pending = false;
function schedule() {
  if (pending) return;
  pending = true;
  queueMicrotask(() => { pending = false; render(); });
}

// ---- built-in tiles --------------------------------------------------------
const n = (v) => (Number.isFinite(v) ? v : 0);
const plural = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

registerTile({
  id: 'calls', title: 'Calls & Holds', icon: '❓', href: '#calls', order: 10,
  render(s) {
    const open = n(s.calls?.open ?? s.collectors?.feed?.data?.totals?.needsYou);
    const live = n(s.calls?.live);
    const held = (s.watchers?.agents || []).reduce((a, g) => a + n(g.counts?.held), 0);
    return {
      count: open,
      badgeTone: open ? 'bad' : '',
      line: open ? `${open} waiting${live ? ` · ${live} live` : ''}` : 'Nobody is waiting on you',
      tone: open ? 'warn' : 'ok',
      sub: held ? `${plural(held, 'agent call')} on hold` : s.bridge ? 'Answer from here, straight back into the session' : 'Triage only: set BRIDGE_TOKEN to answer live',
    };
  },
});

registerTile({
  id: 'docket', title: 'Docket', icon: '📌', href: '#docket', order: 20,
  render(s) {
    const c = s.docket?.counts;
    if (!c) return null;
    const open = n(c.todo) + n(c.doing);
    return {
      count: open,
      line: open ? `${c.doing} doing · ${c.todo} to do` : 'Docket is clear',
      tone: c.doing ? 'info' : 'ok',
      sub: s.docket.next ? `Next: ${s.docket.next.title}` : `${n(c.done)} done recently`,
    };
  },
});

registerTile({
  id: 'feed', title: 'Agent Feed', icon: '📡', href: '#feed', order: 30,
  render(s) {
    const f = s.collectors?.feed?.data;
    if (!f) return null;
    const t = f.totals || {};
    const latest = (f.sessions || [])[0];
    const byAgent = {};
    for (const x of f.sessions || []) byAgent[x.agentName] = (byAgent[x.agentName] || 0) + 1;
    return {
      count: n(t.key24h),
      line: t.working ? `${t.working} working now` : latest ? `${latest.agentName} · ${ago(latest.lastActivity)}` : 'No recent sessions',
      tone: t.working ? 'ok' : 'info',
      sub: Object.entries(byAgent).map(([k, v]) => `${k} ${v}`).join(' · ') || 'Key updates from every agent',
    };
  },
});

registerTile({
  id: 'inbox', title: 'Agent Inboxes', icon: '📥', href: '#inbox', order: 40,
  render(s) {
    const i = s.inbox;
    if (!i) return null;
    const names = (s.watchers?.agents || []).filter((a) => a.watcher !== 'off').map((a) => a.name);
    const overdue = (s.watchers?.agents || []).some((a) => a.overdue?.pending || a.overdue?.owed);
    return {
      count: i.pending + i.owed,
      badgeTone: overdue ? 'bad' : '',
      line: i.pending || i.owed ? `${i.pending} queued · ${i.owed} owed` : 'All inboxes clear',
      tone: overdue ? 'bad' : i.pending || i.owed ? 'warn' : 'ok',
      sub: names.length ? `Send tasks to ${names.join(', ')}` : 'Send a task to an agent',
    };
  },
});

registerTile({
  id: 'handoffs', title: 'Handoffs & Reviews', icon: '📋', href: '#handoffs', order: 50,
  render(s) {
    const h = s.handoffs;
    if (!h) return null;
    return {
      count: h.unreviewed,
      badgeTone: h.unreviewed ? 'info' : '',
      line: h.unreviewed ? `${h.unreviewed} to review · ${h.today} today` : `${h.today} today · all reviewed`,
      tone: h.unreviewed ? 'info' : 'ok',
      sub: h.agents.map((a) => `${a.name} ${a.count}`).join(' · ') || 'Date-indexed summaries per agent',
    };
  },
});

registerTile({
  id: 'digest', title: 'Digest & Alerts', icon: '🌅', href: '#digest', order: 60,
  render(s) {
    const al = (s.watchers?.services || []).find((x) => x.id === 'alerts');
    if (!s.digest && !al) return null;
    return {
      line: al ? al.label : 'Morning digest',
      tone: al?.level || 'info',
      sub: s.digest || 'No digest yet',
    };
  },
});

registerTile({
  id: 'usage', title: 'Usage & Quotas', icon: '⏳', href: '#usage-panel', order: 70,
  render(s) {
    const u = s.collectors?.usage?.data;
    const five = u?.claude?.fiveHour?.percent;
    const week = u?.claude?.weekly?.percent;
    if (!five && !week) return null;
    const warn = u.warnPercent ?? 80;
    const top = Math.max(five?.value || 0, week?.value || 0);
    const fmt = (p) => (p ? `${p.source === 'exact' ? '' : '≈'}${Math.round(p.value)}%` : '–');
    return {
      count: fmt(top === (five?.value || 0) ? five : week),
      badgeTone: top >= 95 ? 'bad' : top >= warn ? 'warn' : '',
      line: `Claude 5h ${fmt(five)} · week ${fmt(week)}`,
      tone: top >= 95 ? 'bad' : top >= warn ? 'warn' : 'ok',
      sub: 'Plan limits and token use per agent',
    };
  },
});

registerTile({
  id: 'health', title: 'Containers & Backups', icon: '🛟', href: '#health-panel', order: 80,
  render(s) {
    const h = s.collectors?.health?.data;
    if (!h) return null;
    const t = h.totals || {};
    const backups = h.backups || [];
    return {
      count: n(t.down),
      badgeTone: t.down ? 'bad' : '',
      line: t.down ? `${plural(t.down, 'problem')}` : 'Everything up',
      tone: t.down ? 'bad' : 'ok',
      sub: [t.total != null ? `${n(t.running)}/${n(t.total)} containers running` : '', backups.length ? plural(backups.length, 'backup') : ''].filter(Boolean).join(' · '),
    };
  },
});

registerTile({
  id: 'repos', title: 'Repositories', icon: '🗃️', href: '#repos-panel', order: 90,
  render(s) {
    const t = s.collectors?.github?.data?.totals;
    if (!t) return null;
    return {
      count: n(t.openPulls),
      line: t.failing ? `${t.failing} failing CI` : `${n(t.commits24h)} commits in 24h`,
      tone: t.failing ? 'bad' : 'ok',
      sub: `${n(t.repos)} repos · ${n(t.openPulls)} open PRs · ${n(t.openIssues)} issues`,
    };
  },
});

// ---- layout ----------------------------------------------------------------
function ordered(sectionId) {
  const list = [...defs.values()].filter((d) => d.section === sectionId);
  const saved = layout.sections?.[sectionId] || [];
  const pos = (d) => {
    const i = saved.indexOf(d.id);
    return i === -1 ? Infinity : i;
  };
  return list.sort((a, b) => pos(a) - pos(b) || a.order - b.order || a.title.localeCompare(b.title));
}

async function loadLayout() {
  try {
    const res = await fetch('/api/layout', { cache: 'no-store' });
    if (!res.ok) return;
    layout = await res.json();
    localStorage.setItem('ops-layout', JSON.stringify(layout));
    schedule();
  } catch {}
}

async function saveLayout(sectionId, order) {
  layout.sections = { ...layout.sections, [sectionId]: order };
  localStorage.setItem('ops-layout', JSON.stringify(layout));
  try {
    await fetch('/api/layout', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ section: sectionId, order }) });
  } catch {}
}

async function resetLayout() {
  layout = { sections: {} };
  localStorage.removeItem('ops-layout');
  render();
  try {
    await fetch('/api/layout', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  } catch {}
}

// ---- render ----------------------------------------------------------------
function tileHtml(d) {
  let v;
  try {
    v = state ? d.render(state) : null;
  } catch (err) {
    console.warn(`[tiles] ${d.id}:`, err);
    v = { line: 'Could not render', tone: 'bad' };
  }
  if (!v) return '';
  const count = v.count != null && v.count !== '' ? `<span class="tile-count ${tone(v.badgeTone)}">${esc(v.count)}</span>` : '';
  return `
    <a class="home-tile" href="${esc(d.href || '#')}" data-tile="${esc(d.id)}" draggable="false">
      <span class="tile-icon" aria-hidden="true">${esc(d.icon)}</span>
      <span class="tile-body">
        <span class="tile-title">${esc(d.title)}</span>
        ${v.line ? `<span class="tile-line ${tone(v.tone)}"><span class="dot"></span>${esc(v.line)}</span>` : ''}
        ${v.sub ? `<span class="tile-sub pii">${esc(v.sub)}</span>` : ''}
      </span>
      ${count}
      <span class="tile-hold" aria-hidden="true"></span>
    </a>`;
}

function render() {
  const root = document.querySelector('#tile-home');
  if (!root || dragging) return;
  const secs = [...sections.values()].sort((a, b) => a.order - b.order);
  root.innerHTML = secs.map((sec) => {
    const tiles = ordered(sec.id).map(tileHtml).filter(Boolean).join('');
    if (!tiles) return '';
    const first = sec.id === secs[0].id;
    return `
      <section class="tile-section" data-section="${esc(sec.id)}">
        <div class="tile-section-head">
          <h2>${esc(sec.title)}</h2>
          ${first ? '<span class="muted hold-hint">Hold any tile 3s to move</span><button class="btn small" id="tiles-reset" type="button">Reset tiles</button>' : ''}
        </div>
        <div class="tile-grid">${tiles}</div>
      </section>`;
  }).join('');
}

// ---- hold to rearrange -----------------------------------------------------
let hold = null; // { tile, timer, x, y, pointerId }
let suppressClick = false;

function cancelHold() {
  if (!hold) return;
  clearTimeout(hold.timer);
  hold.tile.classList.remove('holding');
  hold = null;
}

function startDrag(tile, pointerId) {
  const grid = tile.parentElement;
  dragging = { tile, grid, section: tile.closest('.tile-section').dataset.section, pointerId };
  tile.classList.remove('holding');
  tile.classList.add('lifted');
  grid.classList.add('arranging');
  navigator.vibrate?.(30);
  suppressClick = true;
}

function moveDrag(x, y) {
  const { tile, grid } = dragging;
  tile.style.visibility = 'hidden';
  const over = document.elementFromPoint(x, y)?.closest('.home-tile');
  tile.style.visibility = '';
  if (!over || over === tile || over.parentElement !== grid) return;
  const tiles = [...grid.children];
  const from = tiles.indexOf(tile);
  const to = tiles.indexOf(over);
  grid.insertBefore(tile, from < to ? over.nextSibling : over);
}

function endDrag() {
  const { tile, grid, section } = dragging;
  tile.classList.remove('lifted');
  grid.classList.remove('arranging');
  dragging = null;
  // Keep hidden tiles (render() returned null) in their saved place too.
  const shown = [...grid.querySelectorAll('.home-tile')].map((t) => t.dataset.tile);
  const hidden = ordered(section).map((d) => d.id).filter((id) => !shown.includes(id));
  saveLayout(section, [...shown, ...hidden]);
  render();
}

document.addEventListener('pointerdown', (e) => {
  const tile = e.target.closest?.('.home-tile');
  if (!tile || e.button > 0 || dragging) return;
  cancelHold();
  hold = { tile, x: e.clientX, y: e.clientY, pointerId: e.pointerId };
  tile.classList.add('holding');
  hold.timer = setTimeout(() => {
    const h = hold;
    hold = null;
    if (h) startDrag(h.tile, h.pointerId);
  }, HOLD_MS);
});

document.addEventListener('pointermove', (e) => {
  if (dragging) {
    if (e.pointerId === dragging.pointerId) moveDrag(e.clientX, e.clientY);
    return;
  }
  if (hold && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > MOVE_CANCEL_PX) cancelHold();
});

for (const type of ['pointerup', 'pointercancel']) {
  document.addEventListener(type, (e) => {
    if (dragging && e.pointerId === dragging.pointerId) endDrag();
    else cancelHold();
  });
}

// While a tile is lifted, a finger drag moves the tile instead of the page.
document.addEventListener('touchmove', (e) => { if (dragging) e.preventDefault(); }, { passive: false });
// No long-press menu or text selection on tiles.
document.addEventListener('contextmenu', (e) => { if (e.target.closest?.('.home-tile')) e.preventDefault(); });

document.addEventListener('click', (e) => {
  if (e.target.closest?.('#tiles-reset')) { resetLayout(); return; }
  const tile = e.target.closest?.('.home-tile');
  if (tile && suppressClick) {
    e.preventDefault();
    suppressClick = false;
  }
}, true);

// Keyboard: focus a tile, then Alt+Arrow moves it.
document.addEventListener('keydown', (e) => {
  const tile = e.target.closest?.('.home-tile');
  if (!tile || !e.altKey || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
  e.preventDefault();
  const grid = tile.parentElement;
  const back = e.key === 'ArrowLeft' || e.key === 'ArrowUp';
  const sib = back ? tile.previousElementSibling : tile.nextElementSibling;
  if (!sib) return;
  grid.insertBefore(tile, back ? sib : sib.nextSibling);
  tile.focus();
  const section = tile.closest('.tile-section').dataset.section;
  const shown = [...grid.querySelectorAll('.home-tile')].map((t) => t.dataset.tile);
  saveLayout(section, [...shown, ...ordered(section).map((d) => d.id).filter((id) => !shown.includes(id))]);
});

loadLayout();
