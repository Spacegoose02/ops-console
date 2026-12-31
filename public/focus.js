// Repository focus view (#repo/<name>): one repo's sessions, calls, docket,
// handoffs, inbox tasks, decisions, docs, sync state and GitHub health on a
// single page. Reached by clicking a repo name anywhere in the console.
import { esc, ago, inline, repoHref } from './repo-ui.js';
import { sessionCard } from './feed.js';
import { localFocus } from './local-ui.js';

const $ = (sel) => document.querySelector(sel);
const POLL_MS = 20_000;

let data = null;
let repos = [];
let current = '';
let timer = null;
let muted = null; // repo keys with alerts off; null until loaded or when alerts are off

const want = () => {
  const m = location.hash.match(/^#repo\/([^?]*)/);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
};

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (res.status === 401) { location.href = '/login'; return null; }
  return res.json();
}

async function load() {
  const repo = want();
  if (repo == null) return;
  try {
    const [d, list, alerts] = await Promise.all([
      repo ? getJson(`/api/focus?repo=${encodeURIComponent(repo)}`) : null,
      repos.length ? { repos } : getJson('/api/focus'),
      muted ? null : fetch('/api/notify', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (alerts?.settings) muted = alerts.settings.muted || [];
    repos = list?.repos || repos;
    if (repo !== want()) return; // moved on while loading
    data = d;
    current = repo;
    render();
  } catch {
    $('#focus-meta').textContent = 'offline';
  }
}

function showView() {
  clearInterval(timer);
  if (want() == null) return;
  if (want() !== current) {
    data = null;
    allSessions = false;
    $('#focus-body').innerHTML = '<div class="empty">Loading…</div>';
    window.scrollTo(0, 0);
  }
  load();
  timer = setInterval(() => !document.hidden && load(), POLL_MS);
}
window.addEventListener('hashchange', showView);

// ---- rendering ------------------------------------------------------------
const CI = { passing: ['ok', 'CI passing'], failing: ['bad', 'CI failing'], running: ['info', 'CI running'], cancelled: ['warn', 'CI cancelled'], none: ['', 'no CI'] };
const SYNC = { 'in-sync': ['ok', 'In sync'], 'forgejo-behind': ['warn', 'Forgejo behind'], 'forgejo-ahead': ['bad', 'Forgejo ahead'], diverged: ['bad', 'Diverged'], error: ['bad', 'Sync error'] };
const DOCKET = { doing: ['info', 'Doing'], todo: ['', 'To do'], done: ['ok', 'Done'] };
const INBOX = { queued: ['', 'Queued'], delivered: ['info', 'Delivered'], done: ['ok', 'Done'], cancelled: ['', 'Cancelled'] };
const pill = ([cls, label]) => `<span class="pill ${cls}">${esc(label)}</span>`;
const ext = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener">${text}</a>`;

// Sections fold. What you fold is remembered per section (not per repo), so
// a long Sessions list you keep closed stays closed on every repo page.
const folded = new Set(JSON.parse(localStorage.getItem('ops-focus-folded') || '[]'));
const saveFolded = () => localStorage.setItem('ops-focus-folded', JSON.stringify([...folded]));
const SESSIONS_SHOWN = 3;
let allSessions = false;

function panel(title, body, { meta = '', more = '', cls = '', id = '' } = {}) {
  const key = id || `focus-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`;
  return `<details class="panel fold ${cls}" id="${key}" data-fold="${key}"${folded.has(key) ? '' : ' open'}>
    <summary class="panel-head"><h2>${title}</h2><span class="muted">${meta}${more ? ` · ${more}` : ''}</span></summary>
    ${body}
  </details>`;
}

function picker() {
  const opts = repos.map((r) => `<option value="${esc(r.key)}" ${r.key === data?.key ? 'selected' : ''}>${esc(r.name)}</option>`);
  if (data && !repos.some((r) => r.key === data.key)) opts.unshift(`<option selected>${esc(data.name)}</option>`);
  return `<select id="focus-pick" aria-label="Switch repository">${opts.join('')}</select>`;
}

function stat(label, n, href, cls = '') {
  return href ? `<a class="${cls}" href="${href}"><span>${label}</span><b>${n}</b></a>` : `<div class="${cls}"><span>${label}</span><b>${n}</b></div>`;
}

function render() {
  const d = data;
  if (!d) {
    $('#focus-head').innerHTML = `<div><a class="crumb" href="#feed">← Feed</a><h2>Pick a repository</h2></div>${picker()}`;
    $('#focus-body').innerHTML = repos.length
      ? `<div class="focus-list">${repos.map((r) => `<li><a href="${repoHref(r.key)}"><b>${esc(r.name)}</b></a> <span class="muted">${ago(r.lastActivity)}</span></li>`).join('')}</div>`
      : '<div class="empty">No repositories seen yet.</div>';
    return;
  }
  const g = d.github;
  const c = d.counts;
  const [ciCls, ciText] = CI[g?.ci?.state] || ['', g?.ci?.state ? `CI ${g.ci.state}` : ''];
  const others = d.aliases.filter((a) => a.toLowerCase() !== d.name.toLowerCase());
  $('#focus-meta').textContent = d.lastActivity ? `active ${ago(d.lastActivity)}` : '';
  $('#focus-head').innerHTML = `
    <div>
      <a class="crumb" href="#feed">← Feed</a>
      <h2><span class="pii">${esc(d.name)}</span>
        ${g ? ext(g.url, '<span class="pill">GitHub ↗</span>') : ''}
        ${d.local ? pill(['info', 'local only']) : ''}
        ${ciText ? (g.ci?.url ? `<a class="pill ${ciCls}" href="${esc(g.ci.url)}" target="_blank" rel="noopener">${ciText}</a>` : pill([ciCls, ciText])) : ''}
        ${c.working ? pill(['ok', `${c.working} working`]) : ''}
        ${muted ? `<button class="pill mute-btn ${muted.includes(d.key) ? 'warn' : ''}" data-mute="${esc(d.key)}" title="Phone alerts for this repo">${muted.includes(d.key) ? '🔕 Alerts muted' : '🔔 Alerts on'}</button>` : ''}
      </h2>
      ${others.length ? `<div class="muted focus-aka pii">Also seen as ${others.map(esc).join(', ')}</div>` : ''}
      ${g?.description ? `<div class="muted focus-aka pii">${esc(g.description)}</div>` : ''}
    </div>
    ${picker()}
    <div class="focus-stats">
      ${stat('Needs you', c.needsYou, c.needsYou ? '#focus-needs' : '', c.needsYou ? 'bad' : '')}
      ${stat('Sessions', c.sessions, '#focus-sessions')}
      ${g ? stat('Open PRs', g.pulls?.length ?? 0, '#focus-github', g.pulls?.length ? 'warn' : '') : ''}
      ${g ? stat('Issues', g.openIssues ?? 0, `${esc(g.url)}/issues`) : ''}
      ${stat('Docket', c.docket, '#focus-docket')}
      ${stat('Handoffs', c.handoffs, '#focus-handoffs', c.unreviewed ? 'warn' : '')}
      ${stat('Decisions', c.decisions, '#focus-decisions')}
      ${stat('Docs', c.docs, '#focus-docs')}
    </div>`;

  const sections = [];
  const empty = [];
  const add = (has, name, html) => (has ? sections.push(html()) : empty.push(name));

  add(d.calls?.open.length || d.needsYou?.length, 'open calls', () => panel('Needs you', `<ul class="focus-list">${
    (d.calls?.open.length ? d.calls.open : d.needsYou).map((x) => `<li>
      <div class="line"><span><span class="agent">${esc(x.agentName)}</span> · ${esc(x.reason || x.kind || 'question')}</span><span class="muted">${ago(x.createdAt || x.ts)}</span></div>
      <div class="msg clamp-4 pii">${inline(x.text)}</div>
    </li>`).join('')}</ul><a class="link" href="#calls">Answer in Calls →</a>`, { cls: 'wide', id: 'focus-needs' }));

  add(d.sessions?.length, 'agent sessions', () => panel('Sessions', `<div class="grid two">${d.sessions.slice(0, allSessions ? undefined : SESSIONS_SHOWN).map(sessionCard).join('')}</div>${d.sessions.length > SESSIONS_SHOWN ? `<button class="btn ghost small more-sessions" data-more-sessions>${allSessions ? 'Show fewer' : `Show ${d.sessions.length - SESSIONS_SHOWN} more`}</button>` : ''}`, { meta: `${c.sessions} in the Feed window`, cls: 'wide', id: 'focus-sessions' }));

  if (g) {
    const drift = (g.branches?.items || []).filter((b) => b.ahead > 0);
    sections.push(panel('GitHub', `
      <h4 class="group">Open pull requests</h4>
      ${g.pulls?.length ? `<ul class="focus-list">${g.pulls.map((p) => `<li><div class="line"><span>${ext(p.url, `#${p.number} ${esc(p.title)}`)}${p.draft ? ' <span class="chip">draft</span>' : ''}</span><span class="muted">${ago(p.updatedAt)}</span></div></li>`).join('')}</ul>` : '<div class="focus-empty">None open.</div>'}
      <h4 class="group">Recent commits on ${esc(g.defaultBranch || 'default branch')}</h4>
      ${g.commits?.length ? `<ul class="focus-list">${g.commits.slice(0, 6).map((x) => `<li><div class="line"><span>${ext(x.url, `<code>${esc(x.sha)}</code>`)} ${esc(x.message)}</span><span class="muted">${ago(x.date)}</span></div></li>`).join('')}</ul>` : '<div class="focus-empty">No commits found.</div>'}
      ${drift.length ? `<h4 class="group">Branches with unmerged work</h4><div class="chips">${drift.map((b) => `<span class="chip pii">${esc(b.name)} +${b.ahead}/−${b.behind}</span>`).join('')}</div>` : ''}
    `, { meta: `pushed ${ago(g.pushedAt)}`, id: 'focus-github' }));
  } else if (d.local) sections.push(panel('On the PC', localFocus(d.local), { meta: esc([d.local.kind, d.local.version].filter(Boolean).join(' · ')), id: 'focus-local' }));
  else empty.push('a GitHub repo');

  add(d.handoffs?.length, 'handoffs', () => panel('Handoffs', `<ul class="focus-list">${d.handoffs.slice(0, 10).map((h) => `<li>
      <div class="line"><strong class="pii">${inline(h.headline)}</strong><span class="muted">${ago(h.endedAt)}</span></div>
      ${h.done?.[0] ? `<div class="muted clamp pii">${inline(h.done[0])}</div>` : ''}
      ${h.reviewedAt ? '' : '<span class="chip warn">to review</span>'}
    </li>`).join('')}</ul><a class="link" href="#handoffs">All handoffs →</a>`, { meta: `${c.unreviewed} to review`, id: 'focus-handoffs' }));

  add(d.docket?.length, 'docket items', () => panel('Docket', `<ul class="focus-list">${d.docket.map((i) => `<li><div class="line"><span class="pii">${esc(i.title)}</span>${pill(DOCKET[i.status] || ['', i.status])}</div>${i.notes ? `<div class="muted pii">${esc(i.notes)}</div>` : ''}</li>`).join('')}</ul><a class="link" href="#docket">Open Docket →</a>`, { meta: `${c.docket} open`, id: 'focus-docket' }));

  add(d.inbox?.length, 'inbox tasks', () => panel('Agent inbox', `<ul class="focus-list">${d.inbox.map((t) => `<li><div class="line"><span class="pii">${esc(t.title)}</span>${pill(INBOX[t.status] || ['', t.status])}</div><span class="muted">${esc(t.agentName)} · ${ago(t.updatedAt)}</span></li>`).join('')}</ul><a class="link" href="#inbox">Open Inbox →</a>`, { id: 'focus-inbox' }));

  add(d.decisions?.length, 'decisions', () => panel('Decisions', `<ul class="focus-list">${d.decisions.slice(0, 10).map((x) => `<li>
      <div class="msg clamp-4 pii">${inline(x.question)}</div>
      <div class="line"><strong class="pii">→ ${esc(x.answer)}</strong><span class="muted">${ago(x.decidedAt)}</span></div>
    </li>`).join('')}</ul><a class="link" href="#decisions?q=${encodeURIComponent(d.name)}">Search the log →</a>`, { id: 'focus-decisions' }));

  add(d.docs?.length, 'docs', () => panel('Docs & PDFs', `<ul class="focus-list">${d.docs.map((r) => `<li><div class="line"><a href="#docs/${r.fullName.split('/').map(encodeURIComponent).join('/')}" class="pii">${esc(r.fullName)}</a><span class="muted">${r.markdown} Markdown · ${r.pdfs} PDF</span></div></li>`).join('')}</ul>`, { id: 'focus-docs' }));

  const sp = d.sync?.pair;
  if (sp) {
    sections.push(panel('Sync', `<ul class="focus-list"><li>
      <div class="line"><span>${ext(sp.github.url, 'GitHub')} ↔ ${ext(sp.forgejo.url, esc(sp.forgejo.fullName))}</span>${pill(SYNC[sp.status] || ['', sp.status])}</div>
      <span class="muted">${sp.kind === 'pull-mirror' ? 'Pull mirror' : 'Separate copy'}${sp.note ? ` · ${esc(sp.note)}` : ''}</span>
    </li></ul><a class="link" href="#sync">Open Sync →</a>`, { id: 'focus-sync' }));
  } else if (d.sync?.githubOnly) {
    sections.push(panel('Sync', '<div class="focus-empty">No Forgejo copy yet.</div><a class="link" href="#sync">Open Sync →</a>', { id: 'focus-sync' }));
  }

  $('#focus-body').innerHTML = `<div class="focus-grid">${sections.join('')}</div>${empty.length ? `<p class="focus-empty">Nothing here yet for: ${empty.join(', ')}.</p>` : ''}`;
}

// ---- wiring ---------------------------------------------------------------
document.addEventListener('change', (e) => {
  if (e.target.id === 'focus-pick') location.hash = repoHref(e.target.value);
});
// In-page jumps (#focus-docket) must not leave the view.
document.addEventListener('click', (e) => {
  const a = e.target.closest('#view-repo a[href^="#focus-"]');
  if (!a) return;
  e.preventDefault();
  const el = document.getElementById(a.getAttribute('href').slice(1));
  if (!el) return;
  if (el.matches('details') && !el.open) el.open = true; // the toggle handler forgets the fold
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
document.addEventListener('click', async (e) => {
  const b = e.target.closest('#view-repo [data-mute]');
  if (!b || !muted) return;
  const key = b.dataset.mute;
  const next = muted.includes(key) ? muted.filter((k) => k !== key) : [...muted, key];
  b.disabled = true;
  try {
    const res = await fetch('/api/notify/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ muted: next }) });
    if (res.ok) muted = (await res.json()).settings.muted || next;
  } finally {
    render();
  }
});
document.addEventListener('toggle', (e) => {
  const key = e.target.dataset?.fold;
  if (!key) return;
  if (e.target.open) folded.delete(key); else folded.add(key);
  saveFolded();
}, true);
document.addEventListener('click', (e) => {
  if (!e.target.closest('#view-repo [data-more-sessions]')) return;
  allSessions = !allSessions;
  render();
});

showView();
