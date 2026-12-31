// Docs & PDFs: every Markdown and PDF file across your repos, plus Racky
// notebooks (as racky/<notebook>) when RACKY_URL is set.
//   #docs                      repos with counts
//   #docs/owner/repo           that repo's files
//   #docs/owner/repo/a/b.md    styled Markdown, or the PDF inline
import { $, esc, ago, bytes, api, route, enc, encPath, resolveRel, rawUrl, rackyTarget } from './knowledge-common.js';
import { renderMarkdown } from './markdown.js';

let overview = null;
let kindFilter = 'all';
const fileCache = new Map(); // repo -> files response

function crumbs(repo, p) {
  const parts = [`<a href="#docs">Docs</a>`];
  if (repo) parts.push(`<a href="#docs/${encPath(repo)}" class="pii">${esc(repo)}</a>`);
  if (p) parts.push(`<span>${esc(p)}</span>`);
  $('#docs-crumbs').innerHTML = parts.join('<span class="sep">/</span>');
}

async function showOverview() {
  crumbs();
  $('#docs-body').innerHTML = overview ? '' : '<div class="empty">Loading…</div>';
  try {
    overview = await api('/api/docs');
  } catch (err) {
    $('#docs-body').innerHTML = `<div class="error">${esc(err.message)}</div>`;
    return;
  }
  const t = overview.totals;
  $('#docs-meta').textContent = `${t.markdown} Markdown · ${t.pdfs} PDFs · ${t.repos} repos${t.racky ? ` · ${t.racky.notebooks} Racky notebook${t.racky.notebooks === 1 ? '' : 's'}` : ''}${t.local?.projects ? ` · ${t.local.projects} local project${t.local.projects === 1 ? '' : 's'}` : ''}${t.updatedAt ? ` · indexed ${ago(t.updatedAt)}` : ''}${overview.pending ? ` · ${overview.pending} still downloading` : ''}`;
  const repos = overview.repos.filter((r) => (kindFilter === 'pdf' ? r.pdfs : kindFilter === 'md' ? r.markdown : r.markdown + r.pdfs));
  $('#docs-body').innerHTML = `
    <div class="toolbar">
      <div class="chipset" id="docs-kind">
        ${[['all', 'All'], ['md', 'Markdown'], ['pdf', 'PDFs']].map(([k, l]) => `<button class="chip-btn ${kindFilter === k ? 'on' : ''}" data-kind="${k}">${l}</button>`).join('')}
      </div>
    </div>
    ${repos.length ? `<div class="grid three">${repos.map((r) => (r.source === 'racky' ? notebookCard(r) : `
      <a class="card doc-repo" href="#docs/${encPath(r.fullName)}">
        <div class="card-head"><h3 class="pii">${esc(r.source === 'local' ? r.title : r.fullName)}</h3>${r.private ? '<span class="pill">private</span>' : ''}${r.source === 'local' ? '<span class="pill info">local only</span>' : ''}</div>
        <div class="doc-counts">
          <span><b>${r.markdown}</b> Markdown</span>
          <span><b>${r.pdfs}</b> PDF${r.pdfs === 1 ? '' : 's'}</span>
        </div>
        <div class="muted">${r.branch ? `${esc(r.branch)} · ` : ''}${r.source === 'local' ? 'changed' : 'pushed'} ${esc(ago(r.pushedAt))}${r.truncated ? ' · partly indexed' : ''}</div>
        ${r.error ? `<div class="error">${esc(r.error)}</div>` : ''}
      </a>`)).join('')}</div>`
    : `<div class="empty">${t.updatedAt ? 'No Markdown or PDF files found.' : 'The first index runs a minute or two after the repo list loads.'}</div>`}`;
}

function notebookCard(r) {
  return `
      <a class="card doc-repo" href="#docs/${encPath(r.fullName)}">
        <div class="card-head"><h3 class="pii">${esc(r.title || r.fullName)}</h3><span class="pill info">Racky</span></div>
        <div class="doc-counts"><span><b>${r.markdown}</b> page${r.markdown === 1 ? '' : 's'}</span></div>
        <div class="muted pii">${esc(r.fullName)}${r.pushedAt ? ` · updated ${esc(ago(r.pushedAt))}` : ''}</div>
        ${r.error ? `<div class="error">${esc(r.error)}</div>` : ''}
      </a>`;
}

async function repoFiles(repo) {
  if (!fileCache.has(repo)) fileCache.set(repo, await api(`/api/docs/files?repo=${enc(repo)}`));
  return fileCache.get(repo);
}

async function showRepo(repo) {
  crumbs(repo);
  $('#docs-body').innerHTML = '<div class="empty">Loading…</div>';
  let r;
  try {
    fileCache.delete(repo);
    r = await repoFiles(repo);
  } catch (err) {
    $('#docs-body').innerHTML = `<div class="error">${esc(err.message)}</div>`;
    return;
  }
  const md = r.files.filter((f) => f.kind === 'md').length;
  const racky = r.source === 'racky';
  $('#docs-meta').textContent = racky ? `${md} pages${r.title ? ` · ${r.title}` : ''}` : `${md} Markdown · ${r.files.length - md} PDFs`;
  $('#docs-body').innerHTML = `
    <div class="toolbar">
      <input id="docs-filter" type="search" placeholder="Filter files…" autocomplete="off">
      <a class="btn" href="#wiki/${encPath(repo)}">Open as wiki</a>
      ${r.url ? `<a class="btn ghost" href="${esc(r.url)}" target="_blank" rel="noopener">${racky ? 'Racky' : 'GitHub'} ↗</a>` : ''}
    </div>
    <div id="docs-files" class="list"></div>`;
  const draw = () => {
    const f = $('#docs-filter').value.toLowerCase();
    const rows = r.files.filter((x) => !f || x.path.toLowerCase().includes(f) || (x.title || '').toLowerCase().includes(f));
    let lastDir = null;
    $('#docs-files').innerHTML = rows.map((x) => {
      const dir = x.path.includes('/') ? x.path.slice(0, x.path.lastIndexOf('/')) : '';
      const head = dir !== lastDir ? `<h4 class="group">${esc(dir || '/')}</h4>` : '';
      lastDir = dir;
      return `${head}<a class="item" href="#docs/${encPath(repo)}/${encPath(x.path)}"><span class="kind ${x.kind}">${x.kind === 'pdf' ? 'PDF' : 'MD'}</span><div class="item-main one-line">${esc(x.title || x.path.split('/').pop())}</div><span class="muted">${esc(racky ? ago(x.updatedAt) : bytes(x.size))}</span></a>`;
    }).join('') || '<div class="empty">No files match.</div>';
  };
  $('#docs-filter').addEventListener('input', draw);
  draw();
}

async function showFile(repo, p) {
  crumbs(repo, p);
  $('#docs-meta').textContent = '';
  if (/\.pdf$/i.test(p)) {
    const url = rawUrl(repo, p);
    $('#docs-body').innerHTML = `
      <div class="toolbar"><a class="btn" href="${esc(url)}" target="_blank" rel="noopener">Open full screen</a><a class="btn ghost" href="${esc(url)}" download>Download</a></div>
      <iframe class="pdf-frame" src="${esc(url)}" title="${esc(p)}"></iframe>`;
    return;
  }
  $('#docs-body').innerHTML = '<div class="empty">Loading…</div>';
  try {
    const doc = await api(`/api/docs/file?repo=${enc(repo)}&path=${enc(p)}`);
    if (doc.source === 'racky') {
      const { files } = await repoFiles(repo);
      const to = (f) => (f ? `#docs/${encPath(repo)}/${encPath(f.path)}` : null);
      crumbs(repo, doc.title || p);
      $('#docs-body').innerHTML = renderDoc(doc, {
        link: (href) => { const h = to(rackyTarget(files, { href })); return h ? { href: h } : null; },
        wikiLink: (name) => to(rackyTarget(files, { title: name })),
        wikiTitleFirst: true,
        image: (src) => rawUrl(repo, resolveRel('', src).path),
      });
      return;
    }
    $('#docs-body').innerHTML = renderDoc(doc, {
      link: (href) => {
        const { path: target, frag } = resolveRel(doc.path, href);
        if (/\.(md|markdown|mdx|pdf)$/i.test(target)) return { href: `#docs/${encPath(repo)}/${encPath(target)}` };
        return doc.url ? { href: `${doc.url.split('/blob/')[0]}/blob/${encPath(doc.branch)}/${encPath(target)}`, attrs: ' target="_blank" rel="noopener"' } : null;
      },
      image: (src) => rawUrl(repo, resolveRel(doc.path, src).path),
    });
  } catch (err) {
    $('#docs-body').innerHTML = `<div class="error">${esc(err.message)}</div>`;
  }
}

// Shared with the wiki view.
export function renderDoc(doc, opts) {
  const { html, headings } = renderMarkdown(doc.markdown, opts);
  const toc = headings.filter((h) => h.level <= 3);
  return `
    <div class="doc-layout">
      <article class="md">${html}</article>
      ${toc.length > 2 ? `<nav class="doc-toc"><b>On this page</b>${toc.map((h) => `<a class="l${h.level}" href="#md-${esc(h.id)}" data-anchor="md-${esc(h.id)}">${esc(h.text)}</a>`).join('')}</nav>` : ''}
    </div>
    ${doc.url ? `<div class="muted doc-foot"><a href="${esc(doc.url)}" target="_blank" rel="noopener">${doc.source === 'racky' ? 'Open in Racky' : 'View on GitHub'} ↗</a></div>` : ''}`;
}

// In-page anchors would change the hash (and the view), so scroll instead.
export function interceptAnchors(root) {
  root.addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="#md-"]');
    if (!a) return;
    e.preventDefault();
    document.getElementById(a.getAttribute('href').slice(1))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

function sync() {
  const { view, parts } = route();
  if (view !== 'docs') return;
  const repo = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  const p = parts.slice(2).join('/');
  if (!repo) showOverview();
  else if (!p) showRepo(repo);
  else showFile(repo, p);
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', sync);
sync();

interceptAnchors($('#docs-body'));
$('#docs-body').addEventListener('click', (e) => {
  const b = e.target.closest('[data-kind]');
  if (!b) return;
  kindFilter = b.dataset.kind;
  showOverview();
});
