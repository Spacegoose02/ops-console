// Feed view: sessions from every agent, sorted into Needs you / Key updates /
// Commands / Routine, with a per-session timeline.
import { esc, ago, repoLink, summaryBlock, inline, isStale, olderGroup } from './repo-ui.js';

const $ = (sel) => document.querySelector(sel);
const POLL_MS = 20_000;
const time = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '');

const prefs = JSON.parse(localStorage.getItem('ops-feed') || '{}');
prefs.cats ??= ['needs-you', 'key', 'prompt'];
const save = () => localStorage.setItem('ops-feed', JSON.stringify(prefs));

let feed = null;
let openSession = null;
let timer = null;

// ---- view switching -------------------------------------------------------
// app.js shows and hides the views; this only starts and stops polling.
function showView() {
  clearInterval(timer);
  if (location.hash === '#feed') {
    load();
    timer = setInterval(() => !document.hidden && load(), POLL_MS);
  }
}
window.addEventListener('hashchange', showView);

function setBadge(n) {
  const b = $('#feed-badge');
  b.hidden = !n;
  b.textContent = n;
}
// Badge from the light summary in /api/state, and from the full feed when open.
window.addEventListener('ops:state', (e) => setBadge(e.detail.collectors.feed?.data?.totals?.needsYou || 0));

// ---- data -----------------------------------------------------------------
async function load() {
  try {
    const res = await fetch('/api/feed', { cache: 'no-store' });
    if (res.status === 401) { location.href = '/login'; return; }
    feed = await res.json();
    setBadge(feed.needsYou?.length || 0);
    render();
    // "Session" on a call jumps here and opens that timeline.
    const want = sessionStorage.getItem('ops-open-session');
    if (want) { sessionStorage.removeItem('ops-open-session'); showSession(want); }
  } catch {
    $('#feed-meta').textContent = 'offline';
  }
}

async function markDone(id, done = true) {
  await fetch('/api/feed/ack', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [id], done }),
  });
  await load();
}

// ---- rendering ------------------------------------------------------------
const STATUS = { 'needs-you': ['bad', 'needs you'], working: ['ok', 'working'], idle: ['', 'idle'], error: ['bad', 'error'] };

function statusPill(s) {
  const [cls, label] = STATUS[s] || ['', s];
  return `<span class="pill ${cls}"><span class="dot"></span>${esc(label)}</span>`;
}

function render() {
  if (!feed) return;
  const t = feed.totals || {};
  $('#feed-meta').textContent = `${t.sessions ?? 0} sessions in the last ${feed.windowHours ?? 48}h · ${t.working ?? 0} working · ${t.key24h ?? 0} key updates today${feed.error ? ' · last read failed' : ''}`;
  $('#needs-meta').textContent = feed.needsYou?.length ? `${feed.needsYou.length} waiting` : '';

  // Agent filter options
  const agents = [...new Set(feed.sessions.map((s) => s.agentName))];
  const sel = $('#agent-filter');
  const cur = prefs.agent || '';
  sel.innerHTML = `<option value="">All agents</option>${agents.map((a) => `<option ${a === cur ? 'selected' : ''}>${esc(a)}</option>`).join('')}`;

  const needCard = (n) => `
      <div class="card attention ${isStale(n.ts) ? 'stale' : ''}">
        <div class="card-head"><h3><span class="agent">${esc(n.agentName)}</span> · ${repoLink(n.project)}</h3><span class="muted">${ago(n.ts)}</span></div>
        <div class="reason">${esc(n.reason)}</div>
        <div class="msg clamp pii">${esc(n.text)}</div>
        <div class="card-actions">
          <button class="btn" data-open="${esc(n.sessionKey)}">Open session</button>
          <a class="btn" href="#calls">Answer</a>
          <button class="btn primary" data-done="${esc(n.id)}">Mark done</button>
        </div>
      </div>`;
  const needs = feed.needsYou || [];
  const fresh = needs.filter((n) => !isStale(n.ts));
  const older = needs.filter((n) => isStale(n.ts));
  $('#needs').innerHTML = needs.length
    ? fresh.map(needCard).join('') + (fresh.length ? '' : '<div class="empty">Nothing new is waiting on you.</div>')
      + olderGroup(older.map(needCard).join(''), older.length, { button: 'Mark all older done', attr: `data-done-all="${esc(older.map((n) => n.id).join(' '))}"` })
    : '<div class="empty">Nothing is waiting on you.</div>';

  const status = prefs.status || 'all';
  document.querySelectorAll('#status-filter .chip-btn').forEach((b) => b.classList.toggle('on', b.dataset.status === status));
  const list = feed.sessions.filter((s) => (status === 'all' || s.status === status) && (!prefs.agent || s.agentName === prefs.agent));

  $('#sessions').innerHTML = list.map(sessionCard).join('') || '<div class="empty">No sessions match. Mount your agent folders and set CLAUDE_DIR / GEMINI_DIR to see them here.</div>';
}

// One tidy card per session: who and where on top, your last message on one
// line, the summary with capped lists, and a footer pinned to the bottom so
// cards in a row line up. Also used by the repo focus view.
export function sessionCard(s) {
  const c = s.counts || {};
  const chips = [[c.key, 'key'], [c.command, 'cmds']].filter(([n]) => n).map(([n, l]) => `<span class="chip">${n} ${l}</span>`).join('');
  return `
    <div class="card sess ${s.status === 'needs-you' ? 'attention' : ''}">
      <div class="card-head">
        <h3><span class="agent">${esc(s.agentName)}</span> · ${repoLink(s.project) || '<span class="muted">no folder</span>'}${s.branch ? ` <span class="branch pii">${esc(s.branch)}</span>` : ''}</h3>
        ${statusPill(s.status)}
      </div>
      ${s.title ? `<div class="sess-title pii">${esc(s.title)}</div>` : ''}
      ${s.lastPrompt ? `<div class="you pii" title="${esc(s.lastPrompt)}"><span class="k">You:</span> ${esc(s.lastPrompt)}</div>` : ''}
      ${sessionSummary(s)}
      ${s.error ? `<div class="error">${esc(s.error)}</div>` : ''}
      <div class="sess-foot">
        <span class="muted">${ago(s.lastActivity)}</span>
        <span class="chips">${chips}</span>
        <button class="link" data-open="${esc(s.key)}">Timeline</button>
      </div>
    </div>`;
}

// One "what happened" block per finished session: the model's summary when
// there is one, otherwise the heuristic. While working, show the latest update.
function sessionSummary(s) {
  const x = s.sessionSummary;
  if (!x) {
    if (s.summary) return `<div class="msg clamp-4 pii">${inline(s.summary.text || s.summary.title)}</div>`;
    return '<div class="muted">No summary yet</div>';
  }
  const tag = x.source === 'model' ? 'AI summary' : s.aiSummaryPending ? 'Summarizing…' : 'Summary';
  return summaryBlock(x, { tag: `<span class="sum-tag ${esc(x.source)}">${tag}</span>` });
}

async function showSession(key) {
  const res = await fetch(`/api/feed?session=${encodeURIComponent(key)}`, { cache: 'no-store' });
  if (!res.ok) return;
  openSession = await res.json();
  renderTimeline();
  const d = $('#session-dialog');
  if (!d.open) d.showModal();
  const last = $('#timeline').lastElementChild;
  if (last) last.scrollIntoView({ block: 'end' });
}

function renderTimeline() {
  const s = openSession;
  if (!s) return;
  $('#session-head').innerHTML = `
    <h3><span class="agent">${esc(s.agentName)}</span> · ${repoLink(s.project)} ${statusPill(s.status)}</h3>
    <div class="muted pii">${esc(s.branch || '')}${s.truncated ? ' · older history not loaded (large log)' : ''}</div>`;
  document.querySelectorAll('#cat-filter .chip-btn').forEach((b) => b.classList.toggle('on', prefs.cats.includes(b.dataset.cat)));
  const shown = s.entries.filter((e) => prefs.cats.includes(e.category));
  $('#timeline').innerHTML = shown.map((e) => `
    <li class="ev ${e.category}${e.isError ? ' err' : ''}">
      <div class="ev-head"><span class="ev-cat">${esc(label(e))}</span><span class="muted">${time(e.ts)}</span></div>
      ${e.category === 'command' || (e.tool && e.category !== 'needs-you' && !e.text)
        ? `<code class="pii">${esc(e.title)}</code>${e.output ? `<pre class="out pii">${esc(e.output)}</pre>` : ''}`
        : `<div class="msg pii">${esc(e.text || e.title)}</div>`}
      ${e.url ? `<a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.url)}</a>` : ''}
      ${e.category === 'needs-you' && s.needsYou ? `<button class="btn primary" data-done="${esc(s.needsYou.id)}" data-undo="${s.needsYou.acked ? '1' : ''}">${s.needsYou.acked ? 'Marked done · undo' : 'Mark done'}</button>` : ''}
    </li>`).join('') || '<li class="muted">Nothing in the selected categories.</li>';
}

function label(e) {
  if (e.category === 'needs-you') return 'Needs you';
  if (e.category === 'prompt') return 'You';
  if (e.category === 'command') return e.isError ? 'Command (failed)' : 'Command';
  if (e.category === 'key') return e.final ? 'Summary' : e.isError ? 'Error' : 'Key update';
  return e.tool ? e.tool : 'Note';
}

// ---- wiring ---------------------------------------------------------------
document.addEventListener('click', async (e) => {
  const open = e.target.closest('[data-open]');
  if (open) return showSession(open.dataset.open);
  const all = e.target.closest('[data-done-all]');
  if (all) {
    e.preventDefault();
    all.disabled = true;
    await fetch('/api/feed/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: all.dataset.doneAll.split(' ').filter(Boolean), done: true }) });
    return load();
  }
  const done = e.target.closest('[data-done]');
  if (done) {
    done.disabled = true;
    await markDone(done.dataset.done, !done.dataset.undo);
    if (openSession) await showSession(openSession.key);
    return;
  }
  const st = e.target.closest('#status-filter [data-status]');
  if (st) { prefs.status = st.dataset.status; save(); return render(); }
  const cat = e.target.closest('#cat-filter [data-cat]');
  if (cat) {
    const c = cat.dataset.cat;
    prefs.cats = prefs.cats.includes(c) ? prefs.cats.filter((x) => x !== c) : [...prefs.cats, c];
    save();
    return renderTimeline();
  }
});
$('#agent-filter').addEventListener('change', (e) => { prefs.agent = e.target.value; save(); render(); });
$('#session-dialog').addEventListener('close', () => { openSession = null; });

showView();
