// Decisions Log and search. The log lists every settled call (and decisions
// logged by hand); the search box covers decisions, docs, wikis and past
// agent chats. The dashboard's search bar lands here too (#decisions?q=…).
import { $, esc, ago, when, api, route, enc, encPath, mark } from './knowledge-common.js';

const PAGE = 100;
let list = null;
let shown = PAGE;
let scope = 'all';
let lastQ = '';
const open = new Set();

// ---- search ---------------------------------------------------------------
async function runSearch(q) {
  lastQ = q;
  const box = $('#ks-results');
  if (!q) { box.innerHTML = ''; $('#ks-meta').textContent = ''; return; }
  box.innerHTML = '<div class="empty">Searching…</div>';
  try {
    const r = await api(`/api/search?q=${enc(q)}&scope=${scope}&limit=15`);
    if (q !== lastQ) return;
    renderResults(r, q);
  } catch (err) {
    box.innerHTML = `<div class="error">${esc(err.message)}</div>`;
  }
}

function renderResults(r, q) {
  const groups = [
    ['decisions', 'Decisions', r.decisions, (d) => `
      <button class="item hit" data-decision="${esc(d.id)}">
        <div class="item-main">
          <div><b>${mark(esc(d.answer), q)}</b></div>
          <div class="muted">${mark(esc(d.snippet || d.question), q)}</div>
          <div class="chips"><span class="chip">${esc(d.agent)}</span>${d.project ? `<span class="chip pii">${esc(d.project)}</span>` : ''}<span class="chip">${esc(ago(d.decidedAt))}</span></div>
        </div>
      </button>`],
    ['docs', 'Docs & PDFs', r.docs, (d) => `
      <a class="item hit" href="#docs/${encPath(d.repo)}/${encPath(d.path)}">
        <span class="kind ${d.kind}">${d.kind === 'pdf' ? 'PDF' : 'MD'}</span>
        <div class="item-main">
          <div class="one-line"><b>${mark(esc(d.title || d.path), q)}</b></div>
          ${d.snippet ? `<div class="muted">${mark(esc(d.snippet), q)}</div>` : ''}
          <div class="chips"><span class="chip pii">${esc(d.repo)}</span>${d.source === 'racky' ? '<span class="chip">Racky</span>' : ''}${d.source === 'local' ? '<span class="chip">local only</span>' : ''}</div>
        </div>
      </a>`],
    ['wiki', 'Wiki', r.wiki, (d) => `
      <a class="item hit" href="#wiki/${encPath(d.repo)}/${enc(d.id)}">
        <span class="kind wiki">W</span>
        <div class="item-main">
          <div><b>${mark(esc(d.title), q)}</b></div>
          ${d.snippet ? `<div class="muted">${mark(esc(d.snippet), q)}</div>` : ''}
          <div class="chips"><span class="chip pii">${esc(d.repo)}</span></div>
        </div>
      </a>`],
    ['chats', 'Past agent chats', r.chats, (d) => `
      <button class="item hit" data-chat="${esc(d.key)}">
        <span class="kind chat">${esc((d.agent || '?')[0])}</span>
        <div class="item-main">
          <div class="one-line"><b>${esc(d.title || d.project || 'Session')}</b></div>
          <div class="muted">${mark(esc(d.snippet), q)}</div>
          <div class="chips"><span class="chip">${esc(d.agent)}</span>${d.project ? `<span class="chip pii">${esc(d.project)}</span>` : ''}<span class="chip">${esc(ago(d.ts))}</span></div>
        </div>
      </button>`],
  ].filter(([key]) => scope === 'all' || scope === key);
  const total = groups.reduce((n, g) => n + g[2].length, 0);
  $('#ks-meta').textContent = `${total} result${total === 1 ? '' : 's'}`;
  $('#ks-results').innerHTML = total
    ? groups.filter((g) => g[2].length).map(([, title, rows, fn]) => `<h4 class="group">${title} <span class="muted">${rows.length}</span></h4><div class="list">${rows.map(fn).join('')}</div>`).join('')
    : `<div class="empty">Nothing matches “${esc(q)}”.</div>`;
}

async function showChat(key, q) {
  const dlg = $('#chat-dialog');
  $('#chat-body').innerHTML = '<div class="empty">Loading…</div>';
  dlg.showModal();
  try {
    const s = await api(`/api/search/chat?key=${enc(key)}`);
    $('#chat-head').innerHTML = `<h3>${esc(s.title || s.project || 'Session')}</h3><div class="muted">${esc(s.agentName)}${s.project ? ` · <span class="pii">${esc(s.project)}</span>` : ''} · ${esc(when(s.lastActivity))}${s.truncated ? ' · latest part only' : ''}</div>`;
    $('#chat-body').innerHTML = s.messages.map((m) => `
      <li class="ev ${m.role === 'user' ? 'prompt' : 'key'}">
        <div class="ev-head"><span>${m.role === 'user' ? 'You' : esc(s.agentName)}</span><span>${esc(m.ts ? when(m.ts) : '')}</span></div>
        <div class="msg">${mark(esc(m.text), q)}</div>
      </li>`).join('');
    $('#chat-body mark')?.scrollIntoView({ block: 'center' });
  } catch (err) {
    $('#chat-body').innerHTML = `<div class="error">${esc(err.message)}</div>`;
  }
}

// ---- log ------------------------------------------------------------------
async function loadLog() {
  const project = $('#dec-project').value;
  const agent = $('#dec-agent').value;
  try {
    list = await api(`/api/decisions?limit=2000&project=${enc(project)}&agent=${enc(agent)}`);
    renderLog();
  } catch (err) {
    $('#dec-meta').textContent = err.message;
  }
}

function fillSelect(sel, rows, label) {
  const cur = sel.value;
  sel.innerHTML = `<option value="">${label}</option>${rows.map((r) => `<option value="${esc(r.name)}">${esc(r.name)} (${r.n})</option>`).join('')}`;
  sel.value = rows.some((r) => r.name === cur) ? cur : '';
}

const STATUS = { answered: ['Answered', 'ok'], dismissed: ['Dismissed', ''], deferred: ['Docket', 'info'] };

function renderLog() {
  const s = list.summary;
  $('#dec-meta').textContent = `${s.total} settled · ${s.last7d} this week`;
  fillSelect($('#dec-project'), list.facets.projects, 'All repos');
  fillSelect($('#dec-agent'), list.facets.agents, 'All agents');
  const rows = list.items.slice(0, shown);
  $('#dec-list').innerHTML = rows.length
    ? rows.map((d) => {
      const [label, tone] = d.source === 'manual' ? ['Logged', 'info'] : STATUS[d.status] || [d.status, ''];
      const isOpen = open.has(d.id);
      return `
      <div class="item decision ${isOpen ? 'open' : ''}" data-id="${esc(d.id)}">
        <div class="item-main">
          <div class="dec-answer ${isOpen ? '' : 'one-line'}"><b>${esc(d.answer)}</b></div>
          <div class="muted ${isOpen ? 'msg' : 'one-line'}">${esc(d.question)}</div>
          <div class="chips">
            <span class="pill ${tone}">${esc(label)}</span>
            <span class="chip">${esc(d.agent)}</span>
            ${d.project ? `<span class="chip pii">${esc(d.project)}</span>` : ''}
            <span class="chip" title="${esc(when(d.decidedAt))}">${esc(when(d.decidedAt))}</span>
            ${d.delivery === 'live' ? '<span class="chip">sent live</span>' : ''}
          </div>
          ${isOpen ? `<div class="card-actions">${d.askedAt ? `<span class="muted">Asked ${esc(when(d.askedAt))}</span>` : ''}<button class="btn ghost danger" data-del="${esc(d.id)}">Remove</button><button class="btn" data-copy="${esc(d.id)}">Copy answer</button></div>` : ''}
        </div>
      </div>`;
    }).join('')
    : '<div class="empty">No settled decisions yet. Answer a call, or log one by hand.</div>';
  $('#dec-more').hidden = list.items.length <= shown;
}

// ---- wiring ---------------------------------------------------------------
function sync() {
  const { view, params } = route();
  if (view !== 'decisions') return;
  const q = params.get('q') || '';
  if (q && q !== $('#ks-q').value) $('#ks-q').value = q;
  if (q && q !== lastQ) runSearch(q);
  loadLog();
}
window.addEventListener('hashchange', sync);
sync();

$('#ks-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#ks-q').value.trim();
  history.replaceState(null, '', q ? `#decisions?q=${enc(q)}` : '#decisions');
  runSearch(q);
});
$('#ks-scope').addEventListener('click', (e) => {
  const b = e.target.closest('[data-scope]');
  if (!b) return;
  scope = b.dataset.scope;
  document.querySelectorAll('#ks-scope .chip-btn').forEach((x) => x.classList.toggle('on', x === b));
  if (lastQ) runSearch(lastQ);
});
$('#ks-results').addEventListener('click', (e) => {
  const c = e.target.closest('[data-chat]');
  if (c) return showChat(c.dataset.chat, lastQ);
  const d = e.target.closest('[data-decision]');
  if (d) {
    open.add(d.dataset.decision);
    if (list) renderLog();
    document.querySelector(`.decision[data-id="${CSS.escape(d.dataset.decision)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
});

// The dashboard search bar (and any other "global" search form).
document.querySelectorAll('form[data-global-search]').forEach((f) =>
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = f.querySelector('input').value.trim();
    if (!q) return;
    $('#ks-q').value = q;
    lastQ = '';
    location.hash = `#decisions?q=${enc(q)}`;
  }));

$('#dec-project').addEventListener('change', () => { shown = PAGE; loadLog(); });
$('#dec-agent').addEventListener('change', () => { shown = PAGE; loadLog(); });
$('#dec-more').addEventListener('click', () => { shown += PAGE; renderLog(); });
$('#dec-list').addEventListener('click', async (e) => {
  const del = e.target.closest('[data-del]');
  if (del) {
    if (!confirm('Remove this decision from the log?')) return;
    await api(`/api/decisions/${enc(del.dataset.del)}`, { method: 'DELETE' }).catch((err) => alert(err.message));
    return loadLog();
  }
  const cp = e.target.closest('[data-copy]');
  if (cp) {
    const d = list.items.find((x) => x.id === cp.dataset.copy);
    navigator.clipboard?.writeText(d?.answer || '').then(() => { cp.textContent = 'Copied'; }, () => {});
    return;
  }
  const row = e.target.closest('.decision');
  if (!row) return;
  open.has(row.dataset.id) ? open.delete(row.dataset.id) : open.add(row.dataset.id);
  renderLog();
});

$('#dec-new').addEventListener('click', () => {
  const f = $('#dec-add');
  f.hidden = !f.hidden;
  if (!f.hidden) f.question.focus();
});
$('#dec-add').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  if (e.submitter?.value === 'cancel') { f.hidden = true; return; }
  try {
    await api('/api/decisions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: f.question.value, answer: f.answer.value, project: f.project.value }),
    });
    f.reset();
    f.hidden = true;
    loadLog();
  } catch (err) {
    alert(err.message);
  }
});
