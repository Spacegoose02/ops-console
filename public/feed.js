// Feed view: sessions from every agent, sorted into Needs you / Key updates /
// Commands / Routine, with a per-session timeline.
const $ = (sel) => document.querySelector(sel);
const POLL_MS = 20_000;

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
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

  $('#needs').innerHTML = feed.needsYou?.length
    ? feed.needsYou.map((n) => `
      <div class="card attention">
        <div class="card-head"><h3>${esc(n.agentName)} · <span class="pii">${esc(n.project)}</span></h3><span class="muted">${ago(n.ts)}</span></div>
        <div class="reason">${esc(n.reason)}</div>
        <div class="msg clamp pii">${esc(n.text)}</div>
        <div class="card-actions">
          <button class="btn" data-open="${esc(n.sessionKey)}">Open session</button>
          <a class="btn" href="#calls">Answer</a>
          <button class="btn primary" data-done="${esc(n.id)}">Mark done</button>
        </div>
      </div>`).join('')
    : '<div class="empty">Nothing is waiting on you.</div>';

  const status = prefs.status || 'all';
  document.querySelectorAll('#status-filter .chip-btn').forEach((b) => b.classList.toggle('on', b.dataset.status === status));
  const list = feed.sessions.filter((s) => (status === 'all' || s.status === status) && (!prefs.agent || s.agentName === prefs.agent));

  $('#sessions').innerHTML = list.map((s) => `
    <div class="card ${s.status === 'needs-you' ? 'attention' : ''}">
      <div class="card-head">
        <h3><span class="agent">${esc(s.agentName)}</span> · <span class="pii">${esc(s.project)}</span>${s.branch ? ` <span class="muted pii">${esc(s.branch)}</span>` : ''}</h3>
        ${statusPill(s.status)}
      </div>
      ${s.title ? `<div class="muted pii">${esc(s.title)}</div>` : ''}
      ${s.lastPrompt ? `<div class="you pii"><span class="k">You:</span> ${esc(s.lastPrompt)}</div>` : ''}
      ${sessionSummary(s)}
      ${s.error ? `<div class="error">${esc(s.error)}</div>` : ''}
      <div class="row"><span class="k">${ago(s.lastActivity)}</span>
        <span class="chips">
          ${s.counts ? `<span class="chip">${s.counts.key} key</span><span class="chip">${s.counts.command} cmds</span><span class="chip">${s.counts.routine} routine</span>` : ''}
        </span>
      </div>
      <button class="link" data-open="${esc(s.key)}">Timeline</button>
    </div>`).join('') || '<div class="empty">No sessions match. Mount your agent folders and set CLAUDE_DIR / GEMINI_DIR to see them here.</div>';
}

// One "what happened" block per finished session: the model's summary when
// there is one, otherwise the heuristic. While working, show the latest update.
function sessionSummary(s) {
  const x = s.sessionSummary;
  if (!x) {
    if (s.summary) return `<div class="msg clamp pii">${esc(s.summary.text || s.summary.title)}</div>`;
    return '<div class="muted">No summary yet</div>';
  }
  const list = (label, items, cls = '') => (items?.length
    ? `<div class="sum-row ${cls}"><span class="k">${label}</span><ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul></div>`
    : '');
  const tag = x.source === 'model' ? 'AI summary' : s.aiSummaryPending ? 'Summarizing…' : 'Summary';
  return `<div class="session-sum pii">
      <div class="sum-head"><span class="sum-tag ${x.source}">${tag}</span><strong>${esc(x.headline)}</strong></div>
      ${list('Done', x.done, x.source === 'heuristic' ? 'clamp' : '')}
      ${list('Changed', x.changed)}
      ${list('Needs you', x.needsYou, 'needs')}
    </div>`;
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
    <h3>${esc(s.agentName)} · <span class="pii">${esc(s.project)}</span> ${statusPill(s.status)}</h3>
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
