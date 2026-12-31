// Local-only projects (not on GitHub): the dashboard card, the panels on the
// Projects view and the section on a repo's focus page.
import { esc, ago, inline, repoHref } from './repo-ui.js';

export function bytes(n) {
  if (n == null) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i += 1; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}
const days = (ms) => { const h = Math.round(ms / 3600_000); return h < 1 ? 'under 1h' : h < 48 ? `${h}h` : `${Math.round(h / 24)}d`; };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const where = (m) => (m === 'server' ? 'code folder on the server' : m);
const docsHref = (p) => `#docs/local/${encodeURIComponent(p.name)}`;

/** Uncommitted or unpushed work, in words. No git at all is its own state. */
function gitText(g) {
  if (!g) return ['warn', 'no version control'];
  if (g.error) return ['warn', g.error];
  if (g.dirty) return ['warn', `${g.dirty} uncommitted`];
  if (g.unpushed) return ['warn', `${g.unpushed} to push`];
  return ['', 'all committed'];
}
export const localNeedsLook = (p) => Boolean(p.git?.dirty || p.git?.unpushed);
/** A PC that hasn't reported for days shows old facts. */
const staleReport = (p) => Date.now() - Date.parse(p.reportedAt) > 2 * 86400_000;

const buildChip = (b) => `<span class="chip ${b.state === 'behind' ? 'warn' : ''}">${esc(b.label)} build ${b.state === 'behind' ? 'out of date' : b.state === 'current' ? '✓' : ''}</span>`;

export function localRepoCard(p) {
  const [cls, text] = gitText(p.git);
  const chips = [
    p.checklist ? `<span class="chip ${p.checklist.blockers ? 'warn' : ''}">ready ${p.checklist.percent}%</span>` : '',
    ...p.builds.map(buildChip),
    p.docs ? `<a class="chip" href="${docsHref(p)}">${plural(p.docs, 'doc')}</a>` : '',
  ].join('');
  const last = p.git?.last;
  return `
      <div class="card">
        <div class="card-head">
          <h3 class="pii"><a href="${repoHref(p.key)}">${esc(p.name)}</a></h3>
          <div class="badges"><span class="pill info">local only</span></div>
        </div>
        <div class="row"><span class="k">${esc([p.kind, p.version].filter(Boolean).join(' · ') || 'Project')}</span><span>changed ${ago(p.changedAt) || '–'}</span></div>
        ${last ? `<div class="commit pii"><b>${esc(last.message)}</b> · ${ago(last.date)}</div>` : ''}
        <div class="counts"><span class="${cls}">${esc(text)}</span> · ${bytes(p.bytes)}${p.partial ? '+' : ''}</div>
        <div class="muted pii">on ${esc(where(p.machine))}${p.copies > 1 ? ` and ${plural(p.copies - 1, 'other copy', 'other copies')}` : ''}${staleReport(p) ? ` · <span class="warn-text">last reported ${ago(p.reportedAt)}</span>` : ''}</div>
        ${chips ? `<div class="chips">${chips}</div>` : ''}
        <a class="link" href="#projects" data-local-project="${esc(p.key)}">Project</a>
      </div>`;
}

function buildRows(items) {
  return items.map((b) => {
    const [cls, label] = b.state === 'behind' ? ['warn', `source is ${days(b.ageBehindMs)} newer`] : b.state === 'current' ? ['ok', 'Current'] : ['', 'Built'];
    return `<div class="build"><div class="row"><b>${esc(b.label)}</b><span class="pill ${cls}">${label}</span></div>
      <div class="muted"><span class="pii">${esc(b.name)}</span> · ${ago(b.date)} · ${bytes(b.bytes)}${b.partial ? '+' : ''}</div></div>`;
  }).join('');
}

const commits = (g) => (g?.commits?.length ? `<h4 class="sub">Recent commits</h4><ul class="tight">${g.commits.map((c) => `<li class="pii"><code>${esc(c.sha)}</code> ${esc(c.message)} <span class="muted">${ago(c.date)}</span></li>`).join('')}</ul>` : '');

function stateRows(p) {
  const g = p.git;
  const [cls, text] = gitText(g);
  const remote = g?.remotes?.[0];
  return `
    <div class="row"><span class="k">Git</span><span class="${cls ? `${cls}-text` : ''}">${esc(text)}</span></div>
    ${g ? `<div class="row"><span class="k">Branch</span><span class="pii">${esc(g.branch || '–')}${g.total != null ? ` · ${plural(g.total, 'commit')}` : ''}${g.week ? ` · ${g.week} this week` : ''}</span></div>
    <div class="row"><span class="k">Remote</span><span class="pii">${remote ? esc([remote.host, remote.repo].filter(Boolean).join('/') || remote.name) : '<span class="warn-text">none</span>'}</span></div>` : ''}
    <div class="row"><span class="k">Source files</span><span>${p.files.toLocaleString()} · ${bytes(p.bytes)}${p.partial ? '+' : ''}</span></div>
    <div class="row"><span class="k">Last change</span><span>${ago(p.changedAt) || '–'}</span></div>`;
}

const copyRows = (p) => p.copies.map((c, i) => `<div class="local-copy"><div class="row"><b class="pii">${esc(where(c.machine))}</b><span class="muted">${p.copies.length > 1 && i === 0 ? 'newest · ' : ''}changed ${ago(c.changedAt) || '–'}</span></div>
    <div class="muted pii">${esc(c.path)}</div><div class="muted small">reported ${ago(c.reportedAt)}</div></div>`).join('');

/** The Projects view for one local project. `checklistCard` is shared with GitHub repos. */
export function localProject(p, checklistCard) {
  const card = (title, body, extra = '') => `<div class="card"><div class="card-head"><h3>${title}</h3>${extra}</div>${body}</div>`;
  return `
    <div class="project-head">
      <h3 class="pii"><a href="${repoHref(p.key)}">${esc(p.title && p.title !== p.name ? `${p.title} (${p.name})` : p.name)}</a></h3>
      <span><span class="pill info">local only</span> <button class="btn ghost small" data-hide-local="${esc(p.key)}">${p.hidden ? 'Show in console' : 'Hide'}</button></span>
    </div>
    <div class="grid three">
      ${checklistCard(p.checklist)}
      ${p.builds.length ? card('Builds', buildRows(p.builds), '<span class="muted">vs source</span>') : ''}
      ${card('State', stateRows(p) + commits(p.git), `<span class="muted">${esc([p.kind, p.version].filter(Boolean).join(' · '))}</span>`)}
      ${card('Where it lives', copyRows(p))}
      ${p.docs.length ? card('Docs', `<ul class="tight">${p.docs.slice(0, 8).map((d) => `<li class="pii"><a href="${docsHref(p)}/${d.path.split('/').map(encodeURIComponent).join('/')}">${esc(d.path)}</a> <span class="muted">${ago(d.updatedAt)}</span></li>`).join('')}</ul>
        <a class="link" href="${docsHref(p)}">${p.docs.length > 8 ? `All ${p.docs.length} docs` : 'Open in Docs'}</a>${p.docsSkipped ? `<div class="muted small">${plural(p.docsSkipped, 'larger or extra file')} not sent by the PC.</div>` : ''}`) : ''}
    </div>`;
}

/** The focus page's section, in place of the GitHub one. */
export function localFocus(p) {
  return `${stateRows(p)}
    ${p.checklist ? `<div class="row"><span class="k">Launch readiness</span><span>${p.checklist.done}/${p.checklist.total} (${p.checklist.percent}%)</span></div>${p.checklist.next?.[0] ? `<div class="muted pii">Next: ${inline(p.checklist.next[0].text)}</div>` : ''}` : ''}
    ${p.builds.length ? `<h4 class="group">Builds</h4>${buildRows(p.builds)}` : ''}
    ${commits(p.git)}
    <h4 class="group">Where it lives</h4>${copyRows(p)}
    <a class="link" href="#projects" data-local-project="${esc(p.key)}">Open project →</a>`;
}
