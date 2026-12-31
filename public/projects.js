// Projects view (#projects): one repo at a time, with only the panels that
// apply to it (launch checklist, translations, builds, size, velocity, docs,
// local copy). Code view (#code): local clones from the PC's code folder and
// the largest folders on disk. Also adds repo chips and home tiles.
import { localProject } from './local-ui.js';

const $ = (sel) => document.querySelector(sel);
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
function span(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}
function bytes(n) {
  if (n == null) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i += 1; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}
function count(n) {
  if (n == null) return '–';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return String(n);
}
const pct = (a, b) => (b ? Math.min(100, (a / b) * 100) : 0);
const bar = (p, cls = '') => `<div class="bar ${cls}"><span data-w="${Math.max(0, Math.min(100, p)).toFixed(1)}"></span></div>`;
const level = (p) => (p >= 99.95 ? '' : p >= 90 ? 'warn' : 'bad');
function applyBars(root) {
  root.querySelectorAll('[data-w]').forEach((el) => { el.style.width = `${el.dataset.w}%`; });
}
async function api(method, path, body) {
  const res = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
  if (res.status === 401) { location.href = '/login'; return null; }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(out.error || `HTTP ${res.status}`), { status: res.status });
  return out;
}

let state = null;
const prefs = JSON.parse(localStorage.getItem('ops-projects') || '{}');
const save = () => localStorage.setItem('ops-projects', JSON.stringify(prefs));

// ---- Projects ---------------------------------------------------------------

function repoOptions() {
  const repos = state?.collectors?.github?.data?.repos || [];
  return [...repos].sort((a, b) => String(b.pushedAt).localeCompare(String(a.pushedAt)));
}

function renderPicker() {
  const repos = repoOptions();
  const sel = $('#project-pick');
  const ins = new Map((state?.collectors?.insights?.data?.repos || []).map((r) => [r.fullName, r]));
  const locals = state?.localProjects?.projects || [];
  const hidden = state?.localProjects?.hidden || [];
  const known = [...repos.map((r) => r.fullName), ...[...locals, ...hidden].map((p) => `local:${p.key}`)];
  const current = known.includes(prefs.repo) ? prefs.repo : known[0];
  const option = (p, tags) => `<option value="local:${esc(p.key)}" ${`local:${p.key}` === current ? 'selected' : ''}>${esc(p.name)}${tags ? ` · ${esc(tags)}` : ''}</option>`;
  const group = (label, items) => (items.length ? `<optgroup label="${label}">${items.join('')}</optgroup>` : '');
  const html = repos.map((r) => {
    const i = ins.get(r.fullName);
    const tags = [i?.checklist ? `${i.checklist.percent}% ready` : '', i?.i18n ? `${i.i18n.languages} lang` : '', i?.builds?.length ? i.builds.map((b) => b.label).join('/') : ''].filter(Boolean).join(' · ');
    return `<option value="${esc(r.fullName)}" ${r.fullName === current ? 'selected' : ''}>${esc(r.name)}${tags ? ` · ${esc(tags)}` : ''}</option>`;
  }).join('')
    + group('Local only', locals.map((p) => option(p, [p.checklist ? `${p.checklist.percent}% ready` : '', p.kind].filter(Boolean).join(' · '))))
    + group('Hidden', hidden.map((p) => option(p)));
  if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
  return current;
}

const BUILD = {
  current: ['ok', 'Current'], behind: ['warn', ''], 'not-set-up': ['', 'Not set up'], expired: ['bad', 'Expired'], unknown: ['', 'Built'],
};

function checklistCard(c) {
  if (!c) return '';
  return `<div class="card"><div class="card-head"><h3>Launch readiness</h3><span class="pill ${c.blockers ? 'warn' : c.percent === 100 ? 'ok' : ''}">${c.done}/${c.total} (${c.percent}%)</span></div>
    <div class="muted pii">${esc(c.path)}${c.blockers ? ` · <b class="warn-text">${c.blockers} blocker${c.blockers === 1 ? '' : 's'}</b>` : ''}</div>
    ${bar(c.percent, c.percent === 100 ? '' : 'warn')}
    ${c.sections.slice(0, 8).map((s) => `<div class="row"><span class="pii">${esc(s.title || 'Checklist')}</span><span>${s.done} / ${s.total}${s.blockers ? ` · ${s.blockers} blocking` : ''}</span></div>${bar(pct(s.done, s.total), s.done === s.total ? '' : 'warn')}`).join('')}
    ${c.next.length ? `<h4 class="sub">Next up</h4><ul class="tight">${c.next.slice(0, 5).map((n) => `<li class="pii">${n.blocker ? '<span class="chip bad">blocker</span> ' : ''}${esc(n.text)}</li>`).join('')}</ul>` : ''}
  </div>`;
}

function i18nCard(t) {
  if (!t) return '';
  return `<div class="card"><div class="card-head"><h3>Translation coverage</h3><span class="pill ${t.percent >= 99.95 ? 'ok' : t.percent >= 90 ? 'warn' : 'bad'}">${t.languages.length} language${t.languages.length === 1 ? '' : 's'}</span></div>
    <div class="muted">${count(t.baseKeys)} strings in ${esc(t.base === 'default' ? 'the default locale' : t.base)}${t.missing ? ` · ${count(t.missing)} missing` : ' · all translated'}</div>
    ${t.languages.map((l) => `<div class="row"><span><b>${esc(l.name)}</b> <span class="muted">(${esc(l.locale)})</span></span><span>${count(l.translated)} / ${count(l.total)} (${l.percent}%)</span></div>${bar(l.percent, level(l.percent))}`).join('')}
    <div class="muted small pii">${t.groups.map((g) => esc(g.path)).slice(0, 3).join(' · ')}${t.groups.length > 3 ? ` · +${t.groups.length - 3} more` : ''}</div>
  </div>`;
}

function buildsCard(items, repo) {
  if (!items?.length) return '';
  return `<div class="card"><div class="card-head"><h3>Builds</h3><span class="muted">vs ${esc(repo.defaultBranch || 'main')}</span></div>
    ${items.map((b) => {
      const [cls, text] = BUILD[b.state] || ['', b.state];
      const label = b.state === 'behind' ? `${b.commitsBehind} commit${b.commitsBehind === 1 ? '' : 's'} behind${b.ageBehindMs ? ` · ${span(b.ageBehindMs)}` : ''}` : text;
      const where = b.state === 'not-set-up'
        ? `No build artifacts found${b.evidence ? ` (project has <code class="pii">${esc(b.evidence.split('/').pop())}</code>)` : ''}`
        : `${b.source === 'artifact' ? 'Actions artifact' : b.source === 'prerelease' ? 'Pre-release' : 'Release'} <span class="pii">${esc(b.release || b.name)}</span> · ${ago(b.date)} · ${bytes(b.bytes)}${b.downloads != null ? ` · ${b.downloads} downloads` : ''}`;
      return `<div class="build">
        <div class="row"><b>${esc(b.label)}</b>${b.url ? `<a class="pill ${cls}" href="${esc(b.url)}" target="_blank" rel="noopener">${esc(label)}</a>` : `<span class="pill ${cls}">${esc(label)}</span>`}</div>
        <div class="muted">${where}</div>
        ${b.limit && b.bytes != null ? `<div class="row small"><span class="k">Size limit</span><span>${bytes(b.bytes)} / ${bytes(b.limit)} (${Math.round(pct(b.bytes, b.limit))}%)</span></div>${bar(pct(b.bytes, b.limit), b.overLimit ? 'bad' : pct(b.bytes, b.limit) > 85 ? 'warn' : '')}` : ''}
      </div>`;
    }).join('')}
  </div>`;
}

function sizeCard(r) {
  const s = r.commit?.size;
  if (!s) return '';
  const max = s.largestDirs[0]?.bytes || 1;
  return `<div class="card"><div class="card-head"><h3>Repo size</h3>${s.truncated ? '<span class="pill warn" title="GitHub returned part of the tree">partial</span>' : ''}</div>
    <div class="mini">
      <div><span>On GitHub</span><b>${bytes(r.repoSize)}</b></div>
      <div><span>Files at HEAD</span><b>${bytes(s.tracked)}</b></div>
      <div><span>Tracked files</span><b>${count(s.files)}</b></div>
    </div>
    ${s.assets.length ? `<div class="mini">${s.assets.slice(0, 6).map((a) => `<div><span>${esc(a.kind)}</span><b>${bytes(a.bytes)}</b></div>`).join('')}</div>` : ''}
    <h4 class="sub">Largest folders</h4>
    ${s.largestDirs.slice(0, 6).map((d) => `<div class="row"><span class="pii">${esc(d.path)}</span><span>${bytes(d.bytes)} · ${count(d.files)} files</span></div>${bar(pct(d.bytes, max), 'info')}`).join('')}
    <h4 class="sub">Largest files</h4>
    <ul class="tight">${s.largestFiles.slice(0, 5).map((f) => `<li class="pii"><span class="one-line">${esc(f.path)}</span> <span class="muted">${bytes(f.bytes)}</span></li>`).join('')}</ul>
    <div class="muted small">"On GitHub" includes all history; the rest is the latest commit.</div>
  </div>`;
}

function velocityCard(r) {
  const c = r.commit;
  if (!c) return '';
  const v = c.velocity || {};
  const loc = c.code?.sourceBytes ? Math.round(c.code.sourceBytes / 38) : null;
  const agents = r.agents || {};
  const langMax = c.code?.languages?.[0]?.bytes || 1;
  return `<div class="card"><div class="card-head"><h3>Velocity &amp; codebase</h3><span class="muted">${esc(r.defaultBranch)}</span></div>
    <div class="mini">
      <div><span>Commits 24h</span><b>${count(v.day)}</b></div>
      <div><span>Commits 7d</span><b>${v.week >= 500 ? '500+' : count(v.week)}</b></div>
      <div><span>Total commits</span><b>${count(v.total)}</b></div>
      <div><span>Lines of code</span><b>≈${count(loc)}</b></div>
      <div><span>Source files</span><b>${count(c.code?.sourceFiles)}</b></div>
      <div><span>Agent sessions 24h</span><b>${agents.active24h ?? 0}</b></div>
    </div>
    ${agents.active24h ? `<div class="muted">${Object.entries(agents.byAgent || {}).map(([k, n]) => `${esc(k)} ${n}`).join(' · ')}${agents.working ? ` · ${agents.working} working now` : ''}</div>` : ''}
    ${(c.code?.languages || []).slice(0, 6).map((l) => `<div class="row"><span>${esc(l.language)}</span><span>${count(l.files)} files · ${bytes(l.bytes)}</span></div>${bar(pct(l.bytes, langMax), 'info')}`).join('')}
    <div class="muted small">Lines are estimated from file sizes.</div>
  </div>`;
}

function docsCard(r) {
  const d = r.commit?.docs;
  if (!d || (!d.markdown && !d.pdfs && !r.hasWiki)) return '';
  return `<div class="card"><div class="card-head"><h3>Docs</h3></div>
    <div class="mini">
      <div><span>Markdown</span><b>${count(d.markdown)}</b></div>
      <div><span>PDFs</span><b>${count(d.pdfs)}</b></div>
      <div><span>docs/ folder</span><b>${d.docsDir ? 'Yes' : 'No'}</b></div>
    </div>
    <div class="row"><span class="k">README</span><span>${d.readme ? 'Yes' : 'Missing'}</span></div>
    ${r.hasWiki && r.url ? `<div class="row"><span class="k">Wiki</span><a href="${esc(r.url)}/wiki" target="_blank" rel="noopener">Open wiki</a></div>` : ''}
  </div>`;
}

function localCard(c) {
  if (!c) return '';
  return `<div class="card"><div class="card-head"><h3>On the PC</h3><span class="pill ${c.dirty || c.unpushed ? 'warn' : 'ok'}">${c.dirty ? `${c.dirty} uncommitted` : c.unpushed ? `${c.unpushed} unpushed` : 'clean'}</span></div>
    ${cloneRows(c)}
    <a class="link" href="#code">All local clones</a>
  </div>`;
}

async function renderLocalProject(key, out, meta) {
  let p;
  try {
    p = await api('GET', `/api/projects?key=${encodeURIComponent(key)}`);
  } catch (err) {
    out.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    return;
  }
  if (!p || $('#project-pick').value !== `local:${key}`) return; // moved on while loading
  meta.textContent = `reported ${ago(p.reportedAt)}`;
  out.innerHTML = localProject(p, checklistCard);
  applyBars(out);
}

async function renderProject() {
  if ($('#view-projects').hidden || !state) return;
  const full = renderPicker();
  const out = $('#project');
  const meta = $('#projects-meta');
  const ins = state.collectors.insights;
  const rl = ins?.data?.rateLimit;
  meta.textContent = `${ins?.updatedAt ? `checked ${ago(ins.updatedAt)}` : 'first check running…'}${ins?.data?.deferred ? ` · ${ins.data.deferred} waiting for API limit reset` : ''}${rl?.remaining != null ? ` · API ${rl.remaining}/${rl.limit} left` : ''}`;
  if (!full) { out.innerHTML = '<div class="empty">No repos yet.</div>'; return; }
  if (full.startsWith('local:')) { await renderLocalProject(full.slice(6), out, meta); return; }
  let r;
  try {
    r = await api('GET', `/api/insights?repo=${encodeURIComponent(full)}`);
  } catch (err) {
    out.innerHTML = `<div class="empty">${err.status === 404 ? 'Collecting this repo… (first pass takes a few minutes)' : esc(err.message)}</div>`;
    return;
  }
  if (!r) return;
  const clone = (state.collectors.local?.data?.clones || []).find((c) => c.github?.toLowerCase() === full.toLowerCase());
  const cards = [
    checklistCard(r.commit?.checklist),
    i18nCard(r.commit?.i18n),
    buildsCard(r.builds, r),
    velocityCard(r),
    sizeCard(r),
    localCard(clone),
    docsCard(r),
  ].filter(Boolean);
  out.innerHTML = `
    <div class="project-head">
      <h3 class="pii"><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.fullName)}</a></h3>
      <span class="muted">${r.deferred ? 'waiting for API limit · ' : ''}${r.empty ? 'empty repository · ' : ''}checked ${ago(r.checkedAt)}</span>
    </div>
    ${r.errors?.length ? `<div class="error">${r.errors.map(esc).join('<br>')}</div>` : ''}
    <div class="grid three">${cards.join('') || '<div class="empty">Nothing detected yet.</div>'}</div>`;
  applyBars(out);
}

// ---- Code (local clones) ----------------------------------------------------

function cloneRows(c) {
  const rows = [];
  rows.push(`<div class="row"><span class="k">Branch</span><span class="pii">${esc(c.branch || '–')}${c.ahead ? ` · ${c.ahead} to push` : ''}${c.behind ? ` · ${c.behind} to pull` : ''}</span></div>`);
  if (c.unpushed) rows.push(`<div class="row"><span class="k">Unpushed branches</span><span>${c.unpushed}</span></div>`);
  if (c.worktrees) rows.push(`<div class="row"><span class="k">Worktrees</span><span>${c.worktrees}${c.staleWorktrees ? ` · <b class="warn-text">${c.staleWorktrees} stale</b>` : ''}</span></div>`);
  if (c.bytes != null) rows.push(`<div class="row"><span class="k">On disk</span><span>${bytes(c.bytes)}</span></div>`);
  if (c.remotesInSync === false) rows.push('<div class="row"><span class="k">Mirrors</span><span class="warn-text">remotes disagree</span></div>');
  if (c.notFetched) rows.push('<div class="row"><span class="k">GitHub</span><span class="warn-text">has commits the PC hasn\'t fetched</span></div>');
  return rows.join('');
}

let local = null;
async function loadLocal() {
  try {
    local = await api('GET', '/api/local');
  } catch (err) {
    $('#clones').innerHTML = `<div class="error">${esc(err.message)}</div>`;
    return;
  }
  renderCode();
}

function offendersHtml(list, total) {
  if (!list?.length) return '<div class="empty">Nothing measured yet.</div>';
  const max = list[0].bytes || 1;
  return list.slice(0, total).map((o) => `
    <div class="row"><span class="pii"><b>${esc(o.label)}</b> <span class="muted">${esc(o.path)}</span></span><span class="${o.bytes > 10 * 2 ** 30 ? 'bad-text' : ''}">${o.error ? esc(o.error) : `${bytes(o.bytes)}${o.partial ? '+' : ''}`}</span></div>
    ${bar(pct(o.bytes, max), o.bytes > 10 * 2 ** 30 ? 'bad' : o.bytes > 2 ** 30 ? 'warn' : '')}`).join('');
}

function renderCode() {
  if (!local) return;
  $('#code-meta').textContent = `${local.running ? 'measuring now… · ' : ''}${local.updatedAt ? `measured ${ago(local.updatedAt)}` : 'not measured yet'}${local.partial ? ' · partial (scan budget hit)' : ''}`;
  $('#offenders-full').innerHTML = offendersHtml(local.offenders, 15);
  if (!local.configured) {
    $('#clones').innerHTML = `<div class="hint">${esc(local.message || 'Mount your code folder read-only at /code.')}</div>`;
  } else {
    const t = local.totals || {};
    $('#clones-meta').textContent = `${t.clones} clones · ${t.dirty} with uncommitted work · ${t.unpushed} unpushed branches · ${t.worktrees} worktrees (${bytes(t.worktreeBytes)})`;
    $('#clones').innerHTML = (local.clones || []).map((c, i) => {
      const s = c.status || {};
      const flags = [
        s.dirty ? `<span class="pill warn">${s.dirty} uncommitted</span>` : '',
        c.unpushed?.length ? `<span class="pill warn">${c.unpushed.length} unpushed</span>` : '',
        c.remotesInSync === false ? '<span class="pill bad">mirrors differ</span>' : '',
      ].join('') || '<span class="pill ok">clean</span>';
      const stale = (c.worktrees || []).filter((w) => w.stale);
      return `<div class="card ${c.errors?.length ? 'attention' : ''}">
        <div class="card-head"><h3 class="pii">${esc(c.name)}</h3></div>
        <div class="chips flags">${flags}</div>
        <div class="muted pii">${esc(c.path)}${c.lastFetch ? ` · fetched ${ago(c.lastFetch)}` : ''}</div>
        <div class="row"><span class="k">Branch</span><span class="pii">${esc(s.branch || '–')}${s.ahead ? ` · ${s.ahead} to push` : ''}${s.behind ? ` · ${s.behind} to pull` : ''}</span></div>
        ${s.dirty ? `<div class="row"><span class="k">Changes</span><span>${[s.staged && `${s.staged} staged`, s.modified && `${s.modified} modified`, s.untracked && `${s.untracked} new`, s.conflicts && `${s.conflicts} conflicts`].filter(Boolean).join(' · ')}</span></div>` : ''}
        ${(c.remotes || []).map((r) => `<div class="row"><span class="k pii">${esc(r.name)} <span class="muted">${esc(r.host || '')}</span></span><span>${r.unknown ? 'no ' + esc(c.defaultBranch || 'default') + ' branch' : r.localAhead || r.localBehind ? `${r.localAhead ? `${r.localAhead} to push` : ''}${r.localAhead && r.localBehind ? ' · ' : ''}${r.localBehind ? `${r.localBehind} to pull` : ''}` : 'in sync'}${r.notFetched ? ' · <b class="warn-text">newer on GitHub</b>' : ''}</span></div>`).join('')}
        ${c.worktrees?.length ? `<div class="row"><span class="k">Worktrees</span><span>${c.worktrees.length} · ${bytes(c.disk?.worktrees)}${stale.length ? ` · <b class="warn-text">${stale.length} stale</b>` : ''}</span></div>` : ''}
        ${c.disk ? `<div class="row"><span class="k">On disk</span><span>${bytes(c.disk.total)}${c.disk.partial ? '+' : ''} · .git ${bytes(c.disk.git)}</span></div>` : ''}
        ${c.errors?.length ? `<div class="error">${esc(c.errors[0])}</div>` : ''}
        <button class="link" data-clone="${i}">Details</button>
      </div>`;
    }).join('') || '<div class="empty">No git clones found in the code folder.</div>';
  }
  applyBars($('#view-code'));
}

function showClone(i) {
  const c = local?.clones?.[i];
  if (!c) return;
  const s = c.status || {};
  const li = (items, fn) => (items?.length ? `<ul>${items.map(fn).join('')}</ul>` : '<p class="muted">None</p>');
  $('#clone-detail').innerHTML = `
    <h3 class="pii">${esc(c.name)}</h3><p class="muted pii">${esc(c.path)}${c.github ? ` · ${esc(c.github)}` : ''}</p>
    <h4>Uncommitted (${s.dirty || 0})</h4>${li(s.files, (f) => `<li class="pii">${esc(f)}</li>`)}
    <h4>Unpushed branches</h4>${li(c.unpushed, (b) => `<li class="pii">${esc(b.name)} <span class="muted">${b.noUpstream ? 'never pushed' : b.gone ? 'remote branch deleted' : `${b.ahead} ahead`}</span></li>`)}
    <h4>Behind their upstream</h4>${li(c.behindBranches, (b) => `<li class="pii">${esc(b.name)} <span class="muted">${b.behind} behind</span></li>`)}
    <h4>Worktrees</h4>${li(c.worktrees, (w) => `<li class="pii">${esc(w.branch || w.name)} <span class="muted">${w.bytes != null ? bytes(w.bytes) : 'size ?'} · used ${ago(w.lastUsed)}${w.merged ? ' · merged' : ''}${w.missing ? ' · folder missing' : ''}${w.locked ? ' · locked' : ''}</span>${w.stale ? ' <span class="chip warn">stale</span>' : ''}</li>`)}
    <h4>Largest folders</h4>${li(c.disk?.folders, (f) => `<li class="pii">${esc(f.name)} <span class="muted">${bytes(f.bytes)}${f.partial ? '+' : ''} · ${count(f.files)} files</span></li>`)}
    ${c.errors?.length ? `<h4>Errors</h4>${li(c.errors, (e) => `<li class="error">${esc(e)}</li>`)}` : ''}
    <p class="muted">Read-only: nothing here changes the PC. Ahead/behind is as of the PC's last fetch.</p>`;
  $('#clone-dialog').showModal();
}

// ---- Dashboard extras: offenders panel, repo chips, tiles -------------------

function renderOffenders() {
  const l = state?.collectors?.local;
  const panel = $('#offenders-panel');
  if (!panel) return;
  const list = l?.data?.offenders || [];
  panel.hidden = !list.length;
  if (!list.length) return;
  $('#offenders-meta').textContent = l.running ? 'measuring…' : `measured ${ago(l.updatedAt)}`;
  $('#offenders').innerHTML = offendersHtml(list, 7);
  applyBars($('#offenders'));
}

function repoChips() {
  const ins = new Map((state?.collectors?.insights?.data?.repos || []).map((r) => [r.fullName, r]));
  document.querySelectorAll('#repos button[data-repo]').forEach((btn) => {
    const r = ins.get(btn.dataset.repo);
    const card = btn.closest('.card');
    card.querySelector('.insight-chips')?.remove();
    if (!r) return;
    const chips = [];
    if (r.checklist) chips.push(`<span class="chip ${r.checklist.blockers ? 'warn' : ''}">ready ${r.checklist.percent}%</span>`);
    if (r.i18n) chips.push(`<span class="chip ${r.i18n.percent < 90 ? 'bad' : r.i18n.percent < 99.95 ? 'warn' : ''}">i18n ${r.i18n.percent}%</span>`);
    for (const b of r.builds || []) chips.push(`<span class="chip ${b.state === 'behind' || b.state === 'not-set-up' ? 'warn' : b.state === 'expired' || b.overLimit ? 'bad' : ''}">${esc(b.label)} ${b.state === 'behind' ? `−${b.commitsBehind}` : b.state === 'not-set-up' ? 'not set up' : b.state === 'current' ? '✓' : ''}</span>`);
    if (r.velocity?.week) chips.push(`<span class="chip">${r.velocity.week} commits/7d</span>`);
    if (!chips.length) return;
    const div = document.createElement('div');
    div.className = 'chips insight-chips';
    div.innerHTML = chips.join('');
    btn.before(div);
    const link = document.createElement('a');
    link.className = 'link insight-chips';
    link.href = '#projects';
    link.textContent = 'Project';
    link.addEventListener('click', () => { prefs.repo = btn.dataset.repo; save(); });
    div.append(link);
  });
}

// Tiles for the home grid (public/tiles.js listens for this event).
const tiles = [
  {
    id: 'projects', title: 'Projects', icon: '🧭', href: '#projects', order: 40, section: 'working',
    render(s) {
      const repos = s?.collectors?.insights?.data?.repos;
      if (!repos?.length) return null;
      const lists = repos.filter((r) => r.checklist);
      const behind = repos.flatMap((r) => r.builds || []).filter((b) => b.state === 'behind' || b.state === 'expired').length;
      const blockers = lists.reduce((a, r) => a + r.checklist.blockers, 0);
      return {
        count: blockers || undefined,
        badgeTone: blockers ? 'warn' : undefined,
        line: lists.length ? `${lists.length} launch checklist${lists.length === 1 ? '' : 's'} · ${blockers} blocker${blockers === 1 ? '' : 's'}` : `${repos.length} repos checked`,
        tone: blockers || behind ? 'warn' : 'ok',
        sub: `${behind} build${behind === 1 ? '' : 's'} behind main`,
      };
    },
  },
  {
    id: 'translations', title: 'Translations', icon: '🌐', href: '#projects', order: 41, section: 'working',
    render(s) {
      const repos = (s?.collectors?.insights?.data?.repos || []).filter((r) => r.i18n);
      if (!repos.length) return null;
      const missing = repos.reduce((a, r) => a + (r.i18n.missing || 0), 0);
      const langs = repos.reduce((a, r) => a + r.i18n.languages, 0);
      return { count: missing || undefined, badgeTone: missing ? 'warn' : 'ok', line: missing ? `${count(missing)} strings missing` : 'Fully translated', tone: missing ? 'warn' : 'ok', sub: `${repos.length} repo${repos.length === 1 ? '' : 's'} · ${langs} languages` };
    },
  },
  {
    id: 'code', title: 'Local code', icon: '💻', href: '#code', order: 42, section: 'working',
    render(s) {
      const d = s?.collectors?.local?.data;
      if (!d?.configured) return null;
      const t = d.totals || {};
      const attention = t.dirty + t.unpushed;
      return {
        count: attention || undefined,
        badgeTone: attention ? 'warn' : undefined,
        line: `${t.dirty} uncommitted · ${t.unpushed} unpushed`,
        tone: attention ? 'warn' : 'ok',
        sub: `${t.clones} clones · ${t.worktrees} worktrees${t.staleWorktrees ? ` (${t.staleWorktrees} stale)` : ''}`,
      };
    },
  },
  {
    id: 'disk-offenders', title: 'Disk offenders', icon: '🗄️', href: '#code', order: 43, section: 'working',
    render(s) {
      const o = s?.collectors?.local?.data?.offenders;
      if (!o?.length) return null;
      return { line: `${o[0].label} · ${bytes(o[0].bytes)}`, tone: o[0].bytes > 50 * 2 ** 30 ? 'bad' : 'warn', sub: o.slice(1, 3).map((x) => `${x.label} ${bytes(x.bytes)}`).join(' · ') };
    },
  },
];
window.dispatchEvent(new CustomEvent('ops:tiles', { detail: tiles }));

// ---- wiring -----------------------------------------------------------------

window.addEventListener('ops:state', (e) => {
  state = e.detail;
  repoChips();
  renderOffenders();
  if (!$('#view-projects').hidden) renderProject();
  if (!$('#view-code').hidden && !local) loadLocal();
});
window.addEventListener('hashchange', () => {
  if (location.hash === '#projects') renderProject();
  if (location.hash === '#code') loadLocal();
});
// The repo list re-renders on filter/sort without a new state event.
for (const [sel, ev] of [['#filter', 'input'], ['#sort', 'change'], ['#hide-forks', 'change']]) {
  $(sel)?.addEventListener(ev, () => setTimeout(repoChips, 0));
}
// Runs before the link changes the view, so Projects opens on that project.
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-local-project]');
  if (a) { prefs.repo = `local:${a.dataset.localProject}`; save(); }
});
$('#project').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-hide-local]');
  if (!b) return;
  const key = b.dataset.hideLocal;
  const hidden = !(state.localProjects?.hidden || []).some((p) => p.key === key);
  b.disabled = true;
  try {
    await api('POST', '/api/projects/hide', { key, hidden });
    state = await api('GET', '/api/state') || state;
    renderProject();
  } catch (err) {
    b.disabled = false;
    b.textContent = err.message;
  }
});
$('#project-pick').addEventListener('change', (e) => { prefs.repo = e.target.value; save(); renderProject(); });
$('#clones').addEventListener('click', (e) => { const b = e.target.closest('button[data-clone]'); if (b) showClone(Number(b.dataset.clone)); });
for (const id of ['#recalc', '#recalc-dash']) {
  $(id)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api('POST', '/api/local/recalc', {});
      btn.textContent = 'Measuring…';
      if (location.hash === '#code') setTimeout(loadLocal, 1500);
    } catch (err) {
      btn.textContent = err.message;
    } finally {
      setTimeout(() => { btn.disabled = false; btn.textContent = 'Recalculate sizes'; }, 20_000);
    }
  });
}
setInterval(() => { if (!document.hidden && location.hash === '#code') loadLocal(); }, 30_000);
if (location.hash === '#code') loadLocal();
