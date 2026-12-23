// Agent Inboxes view: send a task to an agent and follow it until the agent
// reports back. Claude Code picks tasks up through the bridge hook; other
// agents queue them for you to paste (or for a script to pull).
const $ = (sel) => document.querySelector(sel);
const POLL_MS = 15_000;
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

let data = { tasks: [], agents: [], summary: { pending: 0, owed: 0 }, bridge: false };
let picked = sessionStorage.getItem('ops-inbox-agent') || localStorage.getItem('ops-inbox-agent') || '';
let timer = null;
let flash = '';

function setBadge(n) {
  const b = $('#inbox-badge');
  if (!b) return;
  b.hidden = !n;
  b.textContent = n;
}
window.addEventListener('ops:state', (e) => {
  const i = e.detail.inbox;
  if (i) setBadge(i.pending + i.owed);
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
    const out = await api('GET', '/api/inbox');
    if (!out) return;
    data = out;
    setBadge(out.summary.pending + out.summary.owed);
    render();
  } catch {
    $('#inbox-meta').textContent = 'offline';
  }
}

function deliveryHint(agent, project) {
  if (!agent) return 'No agents yet: the dashboard shows an agent card once its folder is mounted.';
  if (agent.delivery === 'bridge') {
    return `Goes to the next ${esc(agent.name)} session${project ? ` in <b>${esc(project)}</b>` : ''} that ends its turn, through the bridge hook. Its summary comes back here when it finishes.`;
  }
  if (agent.kind === 'claude-code') {
    return 'The bridge is off (set BRIDGE_TOKEN and install bridge/ops-hook.mjs), so this is queued: copy it into a session, then tap Sent.';
  }
  return `Queued for ${esc(agent.name)}. Copy it into the agent and tap Sent, or let a script pull it from <code>/api/bridge/inbox?agent=${esc(agent.id)}</code>.`;
}

function renderComposer() {
  const agents = data.agents;
  if (!agents.find((a) => a.id === picked)) picked = agents[0]?.id || '';
  $('#inbox-agents').innerHTML = agents.map((a) =>
    `<button type="button" class="chip-btn ${a.id === picked ? 'on' : ''}" data-pick="${esc(a.id)}">${esc(a.name)}${a.delivery === 'bridge' ? ' · live' : ''}</button>`).join('');
  const agent = agents.find((a) => a.id === picked);
  $('#inbox-hint').innerHTML = deliveryHint(agent, $('#inbox-project').value.trim());
  $('#inbox-send').disabled = !agent;
  // Suggest projects the agents worked in recently.
  const projects = [...new Set(data.tasks.map((t) => t.project).filter(Boolean))];
  $('#inbox-projects').innerHTML = projects.map((p) => `<option value="${esc(p)}">`).join('');
}

const STATUS = {
  queued: ['warn', 'Queued'],
  delivered: ['info', 'Working on it'],
  done: ['ok', 'Done'],
  cancelled: ['', 'Cancelled'],
};

function taskCard(t) {
  const [cls, label] = t.stuck ? ['bad', 'Stuck'] : STATUS[t.status];
  const agent = data.agents.find((a) => a.id === t.agent);
  const actions = [];
  if (t.status === 'queued' || t.status === 'delivered') actions.push(`<button class="btn" data-act="copy">Copy</button>`);
  if (t.status === 'queued' && agent?.delivery !== 'bridge') actions.push(`<button class="btn" data-act="sent">Sent</button>`);
  if (t.status === 'queued' || t.status === 'delivered') actions.push(`<button class="btn primary" data-act="done">Done</button>`, `<button class="btn ghost danger" data-act="cancel">Cancel</button>`);
  if (t.status === 'done' || t.status === 'cancelled' || t.status === 'delivered') actions.push(`<button class="btn ghost" data-act="requeue">Send again</button>`);
  if (t.status === 'done' || t.status === 'cancelled') actions.push(`<button class="btn ghost danger" data-act="delete">Delete</button>`);
  const when = t.status === 'queued' ? `queued ${ago(t.createdAt)}`
    : t.status === 'delivered' ? `${t.delivery === 'bridge' ? 'picked up' : 'sent'} ${ago(t.deliveredAt)}${t.deliveredTo?.project ? ` in ${esc(t.deliveredTo.project)}` : ''}`
      : `${t.status} ${ago(t.doneAt)}${t.closedBy === 'agent' ? ' · reported by agent' : ''}`;
  return `
    <div class="card task ${t.status}" data-task="${esc(t.id)}">
      <div class="card-head">
        <h3 class="pii">${esc(t.title)}</h3>
        <span class="pill ${cls}"><span class="dot"></span>${label}</span>
      </div>
      <div class="muted"><span class="agent">${esc(t.agentName)}</span>${t.project ? ` · <span class="pii">${esc(t.project)}</span>` : ''} · ${when}</div>
      ${t.stuck ? `<div class="error">${esc(t.stuck)} Check what it finished, then send it again or mark it done.</div>` : ''}
      ${t.text !== t.title ? `<div class="msg clamp pii" data-expand>${esc(t.text)}</div>` : ''}
      ${t.result ? `<div class="result"><div class="k">Result</div><div class="msg clamp pii" data-expand>${esc(t.result)}</div></div>` : ''}
      <div class="card-actions">${actions.join('')}</div>
    </div>`;
}

function render() {
  renderComposer();
  const s = data.summary;
  $('#inbox-meta').textContent = `${s.pending} queued · ${s.owed} owed${data.bridge ? '' : ' · bridge off'}`;
  const by = (st) => data.tasks.filter((t) => st.includes(t.status));
  const open = [...by(['queued']), ...by(['delivered'])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const closed = by(['done', 'cancelled']).sort((a, b) => Date.parse(b.doneAt || b.updatedAt) - Date.parse(a.doneAt || a.updatedAt)).slice(0, 30);
  $('#inbox-open').innerHTML = open.map(taskCard).join('') || '<div class="empty">All inboxes clear.</div>';
  $('#inbox-closed').innerHTML = closed.map(taskCard).join('') || '<div class="empty">Nothing finished yet.</div>';
  $('#inbox-flash').textContent = flash;
  $('#inbox-flash').hidden = !flash;
}

function showView() {
  clearInterval(timer);
  if (location.hash === '#inbox') {
    load();
    timer = setInterval(() => !document.hidden && load(), POLL_MS);
    setTimeout(() => $('#inbox-text')?.focus(), 50);
  }
}
window.addEventListener('hashchange', showView);
showView();

$('#inbox-agents').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pick]');
  if (!b) return;
  picked = b.dataset.pick;
  localStorage.setItem('ops-inbox-agent', picked);
  sessionStorage.removeItem('ops-inbox-agent');
  renderComposer();
});
$('#inbox-project').addEventListener('input', () => renderComposer());

$('#inbox-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('#inbox-text').value.trim();
  if (!text || !picked) return;
  const btn = $('#inbox-send');
  btn.disabled = true;
  try {
    const t = await api('POST', '/api/inbox', { agent: picked, text, project: $('#inbox-project').value.trim() });
    $('#inbox-text').value = '';
    flash = `Sent to ${t.agentName}.`;
    setTimeout(() => { flash = ''; render(); }, 4000);
    await load();
  } catch (err) {
    flash = err.message;
    render();
  } finally {
    btn.disabled = false;
  }
});
// Cmd/Ctrl+Enter sends.
$('#inbox-text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('#inbox-form').requestSubmit();
});

for (const sel of ['#inbox-open', '#inbox-closed']) {
  $(sel).addEventListener('click', async (e) => {
    const card = e.target.closest('[data-task]');
    if (!card) return;
    const ex = e.target.closest('[data-expand]');
    if (ex) { ex.classList.toggle('clamp'); return; }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const t = data.tasks.find((x) => x.id === card.dataset.task);
    const act = btn.dataset.act;
    try {
      if (act === 'copy') {
        await navigator.clipboard.writeText(t.project ? `[${t.project}] ${t.text}` : t.text);
        btn.textContent = 'Copied';
        return;
      }
      btn.disabled = true;
      if (act === 'delete') await api('DELETE', `/api/inbox/${t.id}`);
      else await api('POST', `/api/inbox/${t.id}`, { action: act });
      await load();
    } catch (err) {
      btn.disabled = false;
      flash = err.message;
      render();
    }
  });
}
