// Calls view: decisions agents are waiting on, with one-tap answers.
// "Live" calls come from the Claude Code hook and are delivered straight back
// into the session. The rest come from the Feed (read-only transcripts): your
// answer is saved and copied so you can paste it where the agent runs.
import { repoLink, isStale, olderGroup } from './repo-ui.js';
const $ = (sel) => document.querySelector(sel);
const POLL_MS = 5_000;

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

let data = null;
let timer = null;
let copyBox = null; // { answer, agentName, project } after a non-live answer
const drafts = {}; // call id -> typed text, kept across re-renders
const openReply = new Set();
const picks = {}; // call id -> [labels picked per question], for question forms

function setBadge(n) {
  const b = $('#calls-badge');
  b.hidden = !n;
  b.textContent = n;
  if (navigator.setAppBadge) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
}
window.addEventListener('ops:state', (e) => {
  const s = e.detail;
  setBadge(s.calls?.open ?? s.collectors.feed?.data?.totals?.needsYou ?? 0);
});

async function load() {
  try {
    const res = await fetch('/api/calls', { cache: 'no-store' });
    if (res.status === 401) { location.href = '/login'; return; }
    data = await res.json();
    setBadge(data.open.length);
    window.dispatchEvent(new CustomEvent('ops:calls', { detail: { open: data.open.length } }));
    render();
  } catch {
    $('#calls-meta').textContent = 'offline';
  }
}

async function resolve(id, body) {
  const res = await fetch(`/api/calls/${encodeURIComponent(id)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

// A live call has an agent holding for it, so it never goes stale.
const stale = (c) => !c.live && isStale(c.createdAt);

const KIND = { question: 'Question', plan: 'Plan', permission: 'Permission' };

// AskUserQuestion with several questions, or a pick-many one: pick per
// question, then send them together.
const hasForm = (c) => c.questions?.length > 1 || c.questions?.some((q) => q.multiSelect);
function questionForm(c) {
  const mine = picks[c.id] || [];
  const ready = c.questions.every((q, i) => mine[i]?.length);
  return `<div class="qform">${c.questions.map((q, i) => `
    <div class="qform-q" role="group" aria-label="${esc(q.question)}">
      <div class="pii"><b>${esc(q.question)}</b>${q.multiSelect ? ' <span class="muted">pick any</span>' : ''}</div>
      <div class="options">${q.options.map((o, k) => `<button class="btn opt" aria-pressed="${Boolean(mine[i]?.includes(o.label))}" data-pick="${esc(c.id)}" data-q="${i}" data-o="${k}" title="${esc(o.description)}">${esc(o.label)}</button>`).join('')}</div>
    </div>`).join('')}
    <button class="btn primary" data-answers="${esc(c.id)}" ${ready ? '' : 'disabled'}>Send answers</button>
  </div>`;
}

function callCard(c) {
  // A feed permission prompt can't be answered remotely: say so plainly.
  const terminalOnly = c.kind === 'permission' && !c.live;
  const options = (c.options || []).map((o) => `
    <button class="btn opt ${o.behavior === 'deny' || o.always ? '' : 'primary'}" data-call="${esc(c.id)}" data-option="${esc(o.key)}" title="${esc(o.answer)}">${esc(o.label)}</button>`).join('');
  const replyOpen = openReply.has(c.id);
  return `
    <div class="card call ${c.live ? 'live' : 'attention'}${stale(c) ? ' stale' : ''}">
      <div class="card-head">
        <h3><span class="agent">${esc(c.agentName)}</span> · ${repoLink(c.project)}</h3>
        <span class="badges">
          ${c.live ? '<span class="pill ok" title="The agent is holding for your answer"><span class="dot"></span>live</span>' : '<span class="pill" title="Your answer is saved and copied for you to paste"><span class="dot"></span>triage</span>'}
          <span class="muted">${ago(c.createdAt)}</span>
        </span>
      </div>
      <div class="reason">${esc(KIND[c.kind] || '')}${c.reason ? ` · ${esc(c.reason)}` : ''}</div>
      ${hasForm(c) ? questionForm(c) : `<div class="msg clamp pii" data-expand>${esc(c.text)}</div>`}
      ${terminalOnly ? '<div class="muted">Approve this one at the terminal. Add the PermissionRequest hook to answer these from here.</div>' : ''}
      ${options ? `<div class="options">${options}</div>` : ''}
      ${replyOpen ? `
        <div class="reply">
          <textarea data-draft="${esc(c.id)}" rows="3" maxlength="4000" placeholder="${options ? 'Add a note, or type your own answer' : 'Type your answer'}">${esc(drafts[c.id] || '')}</textarea>
          <button class="btn primary" data-send="${esc(c.id)}">Send</button>
        </div>` : ''}
      <div class="card-actions call-actions">
        ${terminalOnly || hasForm(c) ? '' : `<button class="btn ghost small" data-reply="${esc(c.id)}">${replyOpen ? 'Hide reply' : 'Reply…'}</button>`}
        <button class="btn ghost small" data-defer="${esc(c.id)}" title="Add to the Docket and let the agent stop">Later</button>
        <button class="btn ghost small" data-dismiss="${esc(c.id)}">${terminalOnly ? 'Handled' : 'Dismiss'}</button>
        ${c.sessionKey ? `<a class="link session-link" href="#feed" data-session="${esc(c.sessionKey)}">Session →</a>` : ''}
      </div>
    </div>`;
}

const OUTCOME = {
  answered: (c) => (c.delivery === 'live' ? (c.delivered ? 'sent to agent' : 'sending…') : 'answered · pasted by you'),
  deferred: () => 'moved to Docket',
  dismissed: () => 'dismissed',
  closed: () => 'settled at the terminal',
  superseded: () => 'replaced by a newer question',
};

function render() {
  if (!data) return;
  const live = data.open.filter((c) => c.live).length;
  $('#calls-meta').textContent = data.open.length ? `${data.open.length} open${live ? ` · ${live} live` : ''}` : '';
  const hint = $('#bridge-hint');
  hint.hidden = data.bridge;
  hint.innerHTML = 'Agent folders are read-only, so answers here are saved and copied for you to paste. Set <code>BRIDGE_TOKEN</code> and add the Claude Code hook (README, "Answer agents from Calls") to send them straight to the agent.';

  const copy = copyBox ? `
    <div class="card copybox">
      <div class="card-head"><h3>Paste this into ${esc(copyBox.agentName)} · <span class="pii">${esc(copyBox.project || '')}</span></h3>
        <button class="btn ghost" data-closecopy>×</button></div>
      <div class="msg pii">${esc(copyBox.answer)}</div>
      <div class="card-actions"><button class="btn primary" data-copy>${copyBox.copied ? 'Copied ✓' : 'Copy'}</button></div>
    </div>` : '';

  const fresh = data.open.filter((c) => !stale(c));
  const older = data.open.filter(stale);
  $('#calls').innerHTML = copy + (fresh.map(callCard).join('') || (copy ? '' : `<div class="empty">${older.length ? 'Nothing new is waiting on you.' : 'No open calls. Nothing is waiting on you.'}</div>`))
    + olderGroup(older.map(callCard).join(''), older.length, { button: 'Dismiss all older', attr: `data-dismiss-all="${older.map((c) => encodeURIComponent(c.id)).join(' ')}"` });

  $('#calls-recent').innerHTML = data.recent.map((c) => `
    <div class="item">
      <div class="item-main">
        <div><span class="agent">${esc(c.agentName)}</span> · ${repoLink(c.project)} <span class="muted">· ${ago(c.resolvedAt)}</span></div>
        <div class="muted pii one-line">${esc((c.text || '').split('\n').find((l) => l.trim() && !/^plan ready/i.test(l)) || '')}</div>
        ${c.answer ? `<div class="pii one-line">→ ${esc(c.answer)}</div>` : ''}
      </div>
      <span class="pill ${c.status === 'answered' ? 'ok' : ''}">${esc((OUTCOME[c.status] || (() => c.status))(c))}</span>
    </div>`).join('') || '<div class="empty">Nothing decided yet.</div>';
}

async function act(btn, id, body, call) {
  btn.disabled = true;
  try {
    const out = await resolve(id, body);
    delete drafts[id];
    delete picks[id];
    openReply.delete(id);
    if (out.status === 'answered' && out.delivery !== 'live') {
      copyBox = { answer: out.answer, agentName: out.agentName, project: out.project };
      // Copy right away while we still have the user's tap.
      navigator.clipboard?.writeText(out.answer).then(() => { copyBox.copied = true; render(); }).catch(() => {});
    }
  } catch (err) {
    btn.disabled = false;
    alertInline(call, err.message);
    return;
  }
  await load();
}

function alertInline(card, msg) {
  if (!card) return;
  card.querySelector('.error')?.remove();
  card.insertAdjacentHTML('beforeend', `<div class="error">${esc(msg)}</div>`);
}

$('#view-calls').addEventListener('click', async (e) => {
  const t = e.target;
  const card = t.closest('.call');
  const opt = t.closest('[data-option]');
  if (opt) return act(opt, opt.dataset.call, { action: 'answer', option: opt.dataset.option, text: drafts[opt.dataset.call] || '' }, card);
  const pick = t.closest('[data-pick]');
  if (pick) {
    const c = data.open.find((x) => x.id === pick.dataset.pick);
    const i = Number(pick.dataset.q);
    const q = c?.questions?.[i];
    if (!q) return;
    const label = q.options[Number(pick.dataset.o)].label;
    const mine = (picks[c.id] ||= []);
    const had = mine[i] || [];
    mine[i] = had.includes(label) ? had.filter((x) => x !== label) : q.multiSelect ? [...had, label] : [label];
    render();
    document.querySelector(`[data-pick="${CSS.escape(c.id)}"][data-q="${i}"][data-o="${pick.dataset.o}"]`)?.focus();
    return;
  }
  const all = t.closest('[data-answers]');
  if (all) return act(all, all.dataset.answers, { action: 'answer', answers: picks[all.dataset.answers] }, card);
  const send = t.closest('[data-send]');
  if (send) return act(send, send.dataset.send, { action: 'answer', text: drafts[send.dataset.send] || '' }, card);
  const reply = t.closest('[data-reply]');
  if (reply) {
    const id = reply.dataset.reply;
    if (openReply.has(id)) openReply.delete(id); else openReply.add(id);
    render();
    document.querySelector(`[data-draft="${CSS.escape(id)}"]`)?.focus();
    return;
  }
  const defer = t.closest('[data-defer]');
  if (defer) return act(defer, defer.dataset.defer, { action: 'defer', text: drafts[defer.dataset.defer] || '' }, card);
  const dall = t.closest('[data-dismiss-all]');
  if (dall) {
    e.preventDefault();
    dall.disabled = true;
    for (const id of dall.dataset.dismissAll.split(' ').filter(Boolean)) {
      await resolve(decodeURIComponent(id), { action: 'dismiss' }).catch(() => {});
    }
    return load();
  }
  const dismiss = t.closest('[data-dismiss]');
  if (dismiss) return act(dismiss, dismiss.dataset.dismiss, { action: 'dismiss' }, card);
  const sess = t.closest('[data-session]');
  if (sess) sessionStorage.setItem('ops-open-session', sess.dataset.session);
  if (t.closest('[data-copy]') && copyBox) {
    try { await navigator.clipboard.writeText(copyBox.answer); copyBox.copied = true; } catch { copyBox.copied = false; }
    return render();
  }
  if (t.closest('[data-closecopy]')) { copyBox = null; return render(); }
  const msg = t.closest('[data-expand]');
  if (msg) msg.classList.toggle('clamp');
});
$('#view-calls').addEventListener('input', (e) => {
  const d = e.target.closest('[data-draft]');
  if (d) drafts[d.dataset.draft] = d.value;
});

function sync() {
  clearInterval(timer);
  if (location.hash === '#calls') {
    load();
    // Pause while typing so a re-render doesn't steal focus.
    timer = setInterval(() => {
      if (document.hidden || document.activeElement?.matches?.('[data-draft]')) return;
      load();
    }, POLL_MS);
  }
}
window.addEventListener('hashchange', sync);
sync();
