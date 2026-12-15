// Docket view: your work queue. Doing on top, then To do in your order.
// Items can come from you, from a call you pushed to "Later", or from an
// agent through the bridge.
import { repoHref } from './repo-ui.js';
const $ = (sel) => document.querySelector(sel);

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

let items = [];
let show = 'open';
let editing = null;

function setBadge(n) {
  const b = $('#docket-badge');
  b.hidden = !n;
  b.textContent = n;
}
window.addEventListener('ops:state', (e) => {
  const c = e.detail.docket?.counts;
  if (c) setBadge(c.todo + c.doing);
});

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
  try {
    const out = await api('GET', '/api/docket');
    if (!out) return;
    items = out.items;
    setBadge(out.summary.counts.todo + out.summary.counts.doing);
    render();
  } catch {
    $('#docket-meta').textContent = 'offline';
  }
}

const SOURCE = { call: 'from a call', agent: 'added by agent' };
const NEXT = { todo: 'doing', doing: 'done', done: 'todo' };
const STATUS_LABEL = { todo: 'To do', doing: 'Doing', done: 'Done' };

function row(i, idx, list) {
  return `
    <div class="item docket-item ${i.status}" data-id="${esc(i.id)}">
      <button class="status-btn ${i.status}" data-status="${esc(i.id)}" title="Move to ${STATUS_LABEL[NEXT[i.status]]}" aria-label="${STATUS_LABEL[i.status]}, tap for ${STATUS_LABEL[NEXT[i.status]]}">${i.status === 'done' ? '✓' : i.status === 'doing' ? '▶' : ''}</button>
      <div class="item-main" data-edit="${esc(i.id)}">
        <div class="pii">${esc(i.title)}</div>
        <div class="chips">
          ${i.project ? `<a class="chip pii" href="${repoHref(i.project)}" title="Open this repo's focus view">${esc(i.project)}</a>` : ''}
          ${SOURCE[i.source?.type] ? `<span class="chip">${esc(SOURCE[i.source.type])}${i.source.agent ? ` · ${esc(i.source.agent)}` : ''}</span>` : ''}
          ${i.notes ? '<span class="chip">notes</span>' : ''}
          <span class="chip">${i.status === 'done' ? `done ${ago(i.doneAt)}` : ago(i.createdAt)}</span>
        </div>
      </div>
      ${i.status === 'done' ? '' : `
      <div class="move">
        <button class="icon-btn" data-move="up" data-mid="${esc(i.id)}" ${idx === 0 ? 'disabled' : ''} aria-label="Move up">▲</button>
        <button class="icon-btn" data-move="down" data-mid="${esc(i.id)}" ${idx === list.length - 1 ? 'disabled' : ''} aria-label="Move down">▼</button>
      </div>`}
    </div>`;
}

function section(title, list, empty) {
  if (!list.length) return empty ? `<h4>${esc(title)}</h4><div class="empty">${esc(empty)}</div>` : '';
  return `<h4>${esc(title)} · ${list.length}</h4>${list.map(row).join('')}`;
}

function render() {
  const doing = items.filter((i) => i.status === 'doing');
  const todo = items.filter((i) => i.status === 'todo');
  const done = items.filter((i) => i.status === 'done').sort((a, b) => Date.parse(b.doneAt) - Date.parse(a.doneAt));
  $('#docket-meta').textContent = `${doing.length} doing · ${todo.length} to do · ${done.length} done`;
  document.querySelectorAll('#docket-filter .chip-btn').forEach((b) => b.classList.toggle('on', b.dataset.show === show));
  if (show === 'done') {
    $('#docket-doing').innerHTML = section('Done (last 30 days)', done, 'Nothing finished yet.');
    $('#docket-todo').innerHTML = '';
  } else {
    $('#docket-doing').innerHTML = section('Doing', doing);
    $('#docket-todo').innerHTML = section('To do', todo, doing.length ? 'Queue is empty.' : 'Nothing queued. Add work above, or tap "Later" on a call.');
  }
}

async function mutate(fn) {
  try {
    await fn();
  } catch (err) {
    $('#docket-meta').textContent = err.message;
  }
  await load();
}

$('#docket-add').addEventListener('submit', (e) => {
  e.preventDefault();
  const title = $('#docket-title').value.trim();
  if (!title) return;
  const project = $('#docket-project').value.trim();
  $('#docket-title').value = '';
  mutate(() => api('POST', '/api/docket', { title, project }));
});

$('#view-docket').addEventListener('click', (e) => {
  const t = e.target;
  if (t.closest('a[href^="#repo/"]')) return; // project chip opens the repo focus view
  const f = t.closest('#docket-filter [data-show]');
  if (f) { show = f.dataset.show; return render(); }
  const st = t.closest('[data-status]');
  if (st) {
    const item = items.find((i) => i.id === st.dataset.status);
    if (item) return mutate(() => api('PATCH', `/api/docket/${item.id}`, { status: NEXT[item.status] }));
  }
  const mv = t.closest('[data-move]');
  if (mv) return mutate(() => api('PATCH', `/api/docket/${mv.dataset.mid}`, { move: mv.dataset.move }));
  const ed = t.closest('[data-edit]');
  if (ed) openEditor(ed.dataset.edit);
});

function openEditor(id) {
  editing = items.find((i) => i.id === id);
  if (!editing) return;
  const f = $('#docket-edit');
  f.elements.title.value = editing.title;
  f.elements.project.value = editing.project || '';
  f.elements.notes.value = editing.notes || '';
  $('#docket-dialog').showModal();
}
$('#docket-dialog').addEventListener('close', () => {
  const d = $('#docket-dialog');
  const f = $('#docket-edit');
  if (d.returnValue === 'save' && editing) {
    const id = editing.id;
    const patch = { title: f.elements.title.value, project: f.elements.project.value, notes: f.elements.notes.value };
    mutate(() => api('PATCH', `/api/docket/${id}`, patch));
  }
  d.returnValue = '';
  editing = null;
});
$('#docket-delete').addEventListener('click', () => {
  if (!editing) return;
  const id = editing.id;
  editing = null;
  $('#docket-dialog').close();
  mutate(() => api('DELETE', `/api/docket/${id}`));
});

function sync() {
  if (location.hash === '#docket') load();
}
window.addEventListener('hashchange', sync);
sync();
