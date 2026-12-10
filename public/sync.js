// Sync view: GitHub repos next to their Forgejo copies. GitHub is the source
// of truth; Forgejo copies should be pull mirrors. Data from /api/sync.
const $ = (sel) => document.querySelector(sel);
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

const STATUS = {
  'in-sync': ['ok', 'In sync'],
  'forgejo-behind': ['warn', 'Forgejo behind'],
  'forgejo-ahead': ['bad', 'Forgejo ahead'],
  diverged: ['bad', 'Diverged'],
  error: ['bad', 'Error'],
};
const BRANCH = {
  'github-ahead': (b) => `+${b.ahead ?? '?'} on GitHub`,
  'forgejo-ahead': (b) => `+${b.behind ?? '?'} on Forgejo`,
  diverged: (b) => `diverged (+${b.ahead ?? '?'} GitHub, +${b.behind ?? '?'} Forgejo)`,
  'github-only': () => 'missing on Forgejo',
  'forgejo-only': () => 'only on Forgejo',
  error: (b) => `error: ${b.error}`,
};

let data = null;
let show = 'drift';
let timer = null;
const notes = {}; // repo -> {text, cls} after an action
const armed = new Set(); // repos whose "Make it a mirror" was tapped once

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  if (res.status === 401) { location.href = '/login'; return null; }
  const out = await res.json().catch(() => ({}));
  if (!res.ok && !('ok' in out)) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

function setBadge(n) {
  const b = $('#sync-badge');
  b.hidden = !n;
  b.textContent = n;
}
window.addEventListener('ops:state', (e) => {
  const t = e.detail.collectors?.sync?.data?.totals;
  setBadge(t ? t.outOfSync : 0);
});

function actionsFor(p, writes) {
  if (!writes) return '';
  const k = esc(p.github.fullName);
  if (p.kind === 'pull-mirror') {
    return p.status === 'in-sync' ? '' : `<button class="btn" data-act="sync" data-repo="${k}">Sync now</button>`;
  }
  return armed.has(p.github.fullName)
    ? `<button class="btn danger" data-act="replace" data-repo="${k}">Tap again: archive the copy and mirror GitHub</button>`
    : `<button class="btn" data-act="arm" data-repo="${k}" title="Forgejo can't convert a repo in place: the current copy is renamed and archived (not deleted), then a pull mirror of GitHub takes its name">Make it a mirror</button>`;
}

function pairCard(p, writes) {
  const [cls, label] = STATUS[p.status] || ['', p.status];
  const off = p.branches.filter((b) => b.state !== 'same');
  const chips = off.slice(0, 6).map((b) =>
    `<span class="chip ${b.state === 'github-ahead' || b.state === 'github-only' ? 'warn' : 'bad'} pii" title="${esc(b.name)}">${esc(b.name)}: ${esc(BRANCH[b.state]?.(b) || b.state)}</span>`).join('');
  const more = off.length > 6 ? `<span class="chip">+${off.length - 6} more</span>` : '';
  const kind = p.kind === 'pull-mirror'
    ? `<span class="pill info" title="Fetches from GitHub every ${esc(p.forgejo.mirrorInterval || '?')}">mirror</span>`
    : p.kind === 'copy' ? '<span class="pill warn" title="A plain copy: nothing keeps it up to date">plain copy</span>' : '';
  const note = notes[p.github.fullName];
  return `
    <div class="card ${cls === 'bad' ? 'attention' : ''}">
      <div class="card-head">
        <h3 class="pii">${esc(p.name)}</h3>
        <div class="badges"><span class="pill ${cls}"><span class="dot"></span>${esc(label)}</span>${kind}</div>
      </div>
      <div class="row"><span class="k">GitHub</span><a class="pii" href="${esc(p.github.url)}" target="_blank" rel="noopener">${esc(p.github.fullName)}</a></div>
      <div class="row"><span class="k">Forgejo</span><a class="pii" href="${esc(p.forgejo.url)}" target="_blank" rel="noopener">${esc(p.forgejo.fullName)}</a></div>
      ${p.forgejo.mirrorUpdated && p.kind === 'pull-mirror' ? `<div class="row"><span class="k">Last mirror fetch</span><span>${ago(p.forgejo.mirrorUpdated)}</span></div>` : ''}
      ${p.branches.length ? `<div class="row"><span class="k">Branches</span><span>${p.branches.length - off.length}/${p.branchTotal ?? p.branches.length} match${p.driftSince ? ` · out of sync ${ago(p.driftSince)}` : ''}</span></div>` : ''}
      ${chips || more ? `<div class="chips">${chips}${more}</div>` : ''}
      ${p.note ? `<div class="muted">${esc(p.note)}</div>` : ''}
      ${p.status === 'forgejo-ahead' || p.status === 'diverged' ? `<div class="reason">Forgejo has commits GitHub doesn't. Push them to GitHub first: ${p.kind === 'copy' ? 'after "Make it a mirror" they stay only in the archived copy' : 'the next mirror sync overwrites them'}.</div>` : ''}
      ${p.autoSynced ? `<div class="muted">Auto-sync asked Forgejo to fetch ${ago(p.autoSynced)}</div>` : ''}
      ${p.errors?.length ? `<div class="error">${esc(p.errors[0])}</div>` : ''}
      ${note ? `<div class="${note.cls}">${esc(note.text)}</div>` : ''}
      <div class="card-actions">${actionsFor(p, writes)}</div>
    </div>`;
}

function render() {
  if (!data) return;
  const setup = $('#sync-setup');
  if (!data.configured) {
    setup.hidden = false;
    setup.innerHTML = `${esc(data.message || 'Forgejo is not set up.')} Add <code>FORGEJO_URL</code> and <code>FORGEJO_TOKEN</code> in the Unraid template (see README, "Forgejo sync").`;
    $('#sync-controls').hidden = true;
    $('#sync-pairs').innerHTML = '';
    $('#sync-missing-panel').hidden = true;
    return;
  }
  setup.hidden = !data.waiting && !data.error;
  setup.textContent = data.waiting ? data.message : data.error ? `Last check failed: ${data.error}` : '';
  $('#sync-controls').hidden = false;
  const s = data.settings || {};
  document.querySelectorAll('#sync-direction button').forEach((b) => b.classList.toggle('on', b.dataset.direction === s.direction));
  $('#sync-auto').checked = Boolean(s.auto);
  $('#sync-auto').disabled = s.direction !== 'github-to-forgejo';
  document.querySelectorAll('#sync-filter button').forEach((b) => b.classList.toggle('on', b.dataset.show === show));
  $('#sync-meta').textContent = `${data.running ? 'checking… · ' : ''}${ago(data.updatedAt)}`;

  const t = data.totals;
  if (!t) { $('#sync-pairs').innerHTML = '<div class="empty">Comparing…</div>'; return; }
  setBadge(t.outOfSync);
  $('#sync-stats').innerHTML = [
    ['Pairs', t.pairs, ''],
    ['In sync', t.inSync, 'ok'],
    ['Forgejo behind', t.behind, t.behind ? 'warn' : ''],
    ['Forgejo ahead / diverged', t.ahead + t.diverged, t.ahead + t.diverged ? 'bad' : ''],
    ['Mirrors', t.mirrors, ''],
    ['Plain copies', t.copies, t.copies ? 'warn' : ''],
  ].map(([l, v, c]) => `<div class="stat ${c}"><div class="label">${esc(l)}</div><div class="value">${esc(v)}</div></div>`).join('');

  const writes = s.direction === 'github-to-forgejo';
  const pairs = show === 'all' ? data.pairs : data.pairs.filter((p) => p.status !== 'in-sync' || p.kind === 'copy');
  $('#sync-pairs').innerHTML = pairs.map((p) => pairCard(p, writes)).join('')
    || `<div class="empty">${show === 'all' ? 'No pairs found.' : 'Everything is in sync and mirrored.'}</div>`;

  const gOnly = data.githubOnly || [];
  const fOnly = data.forgejoOnly || [];
  $('#sync-missing-panel').hidden = !gOnly.length && !fOnly.length;
  $('#sync-missing-meta').textContent = `${gOnly.length} only on GitHub · ${fOnly.length} only on Forgejo`;
  const gRow = (r) => {
    const n = notes[r.fullName];
    return `<div class="item"><div class="item-main"><div class="one-line pii"><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.fullName)}</a>${r.private ? ' <span class="muted">private</span>' : ''}</div>${n ? `<div class="${n.cls}">${esc(n.text)}</div>` : ''}</div>
      ${writes ? `<button class="btn" data-act="create" data-repo="${esc(r.fullName)}">Mirror to Forgejo</button>` : ''}</div>`;
  };
  const fRow = (r) => `<div class="item"><div class="item-main"><div class="one-line pii"><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.fullName)}</a>${r.mirror ? ' <span class="muted">mirror</span>' : ''}</div></div></div>`;
  $('#sync-missing').innerHTML = `
    <div class="card"><div class="card-head"><h3>Only on GitHub</h3></div><div class="list">${gOnly.map(gRow).join('') || '<div class="empty">None</div>'}</div></div>
    <div class="card"><div class="card-head"><h3>Only on Forgejo</h3></div><p class="muted">Not matched to a GitHub repo by name. Set FORGEJO_MAP if the names differ.</p><div class="list">${fOnly.map(fRow).join('') || '<div class="empty">None</div>'}</div></div>`;
}

async function load() {
  try {
    data = await api('GET', '/api/sync');
    render();
  } catch (err) {
    $('#sync-pairs').innerHTML = `<div class="error">${esc(err.message)}</div>`;
  }
}

async function act(btn) {
  const repo = btn.dataset.repo;
  const kind = btn.dataset.act;
  if (kind === 'arm') { armed.add(repo); render(); return; }
  armed.delete(repo);
  btn.disabled = true;
  btn.textContent = 'Working…';
  try {
    const r = await api('POST', '/api/sync/action', { repo, action: kind, confirm: kind === 'replace' });
    notes[repo] = r.ok ? { text: r.message, cls: 'muted' } : { text: r.error, cls: 'error' };
  } catch (err) {
    notes[repo] = { text: err.message, cls: 'error' };
  }
  render();
  setTimeout(load, 10_000);
}

$('#view-sync').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.act) return act(b);
  if (b.dataset.direction) {
    await api('POST', '/api/sync/settings', { direction: b.dataset.direction });
    return load();
  }
  if (b.dataset.show) { show = b.dataset.show; render(); }
});
$('#sync-auto').addEventListener('change', async (e) => {
  await api('POST', '/api/sync/settings', { auto: e.target.checked });
  load();
});

function onRoute() {
  const on = location.hash === '#sync';
  clearInterval(timer);
  if (on) {
    load();
    timer = setInterval(() => { if (!document.hidden) load(); }, 30_000);
  }
}
window.addEventListener('hashchange', onRoute);
onRoute();
