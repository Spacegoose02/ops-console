// Live Wiki: a browsable wiki per repo built from its README, docs/ folder,
// sub-folder READMEs and its GitHub wiki. Racky notebooks become a wiki of
// their own pages, nested as in Racky.
//   #wiki                      repos
//   #wiki/owner/repo           the repo's home page
//   #wiki/owner/repo/<page id> a page (repo:path or wiki:file)
import { $, esc, ago, api, route, enc, encPath, resolveRel, rawUrl, rackyTarget } from './knowledge-common.js';
import { renderDoc, interceptAnchors } from './docs.js';

const SECTIONS = { home: 'Home', docs: 'Docs', notebook: 'Pages', readmes: 'Folder READMEs', wiki: 'GitHub wiki' };
let current = null; // { fullName, pages, wikiUrl }

async function showOverview() {
  $('#wiki-crumbs').innerHTML = 'Wiki';
  $('#wiki-body').innerHTML = '<div class="empty">Loading…</div>';
  let o;
  try {
    o = await api('/api/wiki');
  } catch (err) {
    $('#wiki-body').innerHTML = `<div class="error">${esc(err.message)}</div>`;
    return;
  }
  const t = o.totals;
  $('#wiki-meta').textContent = `${t.pages} pages · ${t.repos} repos · ${t.wikis} GitHub wiki${t.wikis === 1 ? '' : 's'}${o.git === false ? ' · git missing, GitHub wikis skipped' : ''}`;
  $('#wiki-body').innerHTML = `
    <div class="toolbar"><input id="wiki-filter" type="search" placeholder="Filter repos…" autocomplete="off"></div>
    <div class="grid three" id="wiki-repos"></div>`;
  const draw = () => {
    const f = $('#wiki-filter').value.toLowerCase();
    const rows = o.repos.filter((r) => !f || r.fullName.toLowerCase().includes(f) || (r.title || '').toLowerCase().includes(f));
    $('#wiki-repos').innerHTML = rows.map((r) => (r.source === 'racky' ? `
      <a class="card doc-repo" href="#wiki/${encPath(r.fullName)}">
        <div class="card-head"><h3 class="pii">${esc(r.title || r.fullName)}</h3><span class="pill info">Racky</span></div>
        <div class="doc-counts"><span><b>${r.pages}</b> pages</span></div>
        <div class="muted pii">${esc(r.fullName)}</div>
      </a>` : `
      <a class="card doc-repo" href="#wiki/${encPath(r.fullName)}">
        <div class="card-head"><h3 class="pii">${esc(r.source === 'local' ? r.title : r.fullName)}</h3>${r.source === 'local' ? '<span class="pill info">local only</span>' : ''}${r.wiki ? '<span class="pill info">wiki</span>' : ''}</div>
        <div class="doc-counts"><span><b>${r.pages}</b> pages</span>${r.wiki ? `<span><b>${r.wiki}</b> wiki</span>` : ''}</div>
        <div class="muted">${r.hasHome ? 'README home' : 'No README'} · ${r.docs} from the ${r.source === 'local' ? 'project' : 'repo'}</div>
      </a>`)).join('') || '<div class="empty">No pages yet. Docs are indexed a minute or two after the repo list loads.</div>';
  };
  $('#wiki-filter').addEventListener('input', draw);
  draw();
}

function nav(pages, activeId) {
  const groups = {};
  for (const p of pages) (groups[p.section] ||= []).push(p);
  return Object.entries(SECTIONS)
    .filter(([k]) => groups[k])
    .map(([k, label]) => `
      <div class="wiki-group"><b>${label}</b>
        ${groups[k].map((p) => `<a href="#wiki/${encPath(current.fullName)}/${enc(p.id)}" class="${p.id === activeId ? 'on' : ''}${p.depth ? ` depth-${Math.min(p.depth, 4)}` : ''}" title="${esc(p.path)}">${esc(p.title)}</a>`).join('')}
      </div>`).join('');
}

// Maps a link inside a page to another wiki page when we have it.
function linkFor(page, href) {
  const pages = current.pages;
  if (page.source === 'racky') {
    const f = rackyTarget(pages.map((p) => ({ ...p, id: p.noteId, pageId: p.id })), { href });
    return f ? { href: `#wiki/${encPath(current.fullName)}/${enc(f.pageId)}` } : null;
  }
  if (page.source === 'wiki') {
    // GitHub wiki links are page slugs: [x](Some-Page) or [[Some Page]].
    const slug = decodeURIComponent(href.split('#')[0]).replace(/\.md$/i, '');
    const hit = pages.find((p) => p.section === 'wiki' && p.path.replace(/\.(md|markdown)$/i, '').toLowerCase() === slug.replace(/ /g, '-').toLowerCase());
    if (hit) return { href: `#wiki/${encPath(current.fullName)}/${enc(hit.id)}` };
    return null;
  }
  const { path: target } = resolveRel(page.path, href);
  const hit = pages.find((p) => p.id === `repo:${target}`);
  if (hit) return { href: `#wiki/${encPath(current.fullName)}/${enc(hit.id)}` };
  if (/\.(md|markdown|mdx|pdf)$/i.test(target)) return { href: `#docs/${encPath(current.fullName)}/${encPath(target)}` };
  return page.url ? { href: `${page.url.split('/blob/')[0]}/blob/${encPath(page.branch || 'HEAD')}/${encPath(target)}`, attrs: ' target="_blank" rel="noopener"' } : null;
}

async function showRepo(repo, id) {
  $('#wiki-crumbs').innerHTML = `<a href="#wiki">Wiki</a><span class="sep">/</span><span class="pii">${esc(current?.fullName === repo && current.title ? current.title : repo)}</span>`;
  if (current?.fullName !== repo) {
    $('#wiki-body').innerHTML = '<div class="empty">Loading…</div>';
    try {
      current = await api(`/api/wiki/repo?repo=${enc(repo)}`);
    } catch (err) {
      $('#wiki-body').innerHTML = `<div class="error">${esc(err.message)}</div>`;
      return;
    }
  }
  const pageId = id || current.pages[0]?.id;
  const meta = current.pages.find((p) => p.id === pageId);
  $('#wiki-meta').textContent = `${current.pages.length} pages`;
  $('#wiki-body').innerHTML = `
    <div class="wiki-layout">
      <details class="wiki-nav" ${window.matchMedia('(min-width: 900px)').matches ? 'open' : ''}>
        <summary>${esc(meta?.title || 'Pages')} <span class="muted">· ${current.pages.length} pages</span></summary>
        ${nav(current.pages, pageId)}
        <div class="wiki-links"><a href="#docs/${encPath(repo)}">${current.source === 'racky' ? 'All pages' : 'All docs &amp; PDFs'}</a>${current.wikiUrl ? `<a href="${esc(current.wikiUrl)}" target="_blank" rel="noopener">GitHub wiki ↗</a>` : ''}${current.source === 'racky' && current.url ? `<a href="${esc(current.url)}" target="_blank" rel="noopener">Open in Racky ↗</a>` : ''}</div>
      </details>
      <div id="wiki-page" class="wiki-page"><div class="empty">Loading…</div></div>
    </div>`;
  if (!pageId) return;
  try {
    const page = await api(`/api/wiki/page?repo=${enc(repo)}&id=${enc(pageId)}`);
    $('#wiki-page').innerHTML = `
      <div class="wiki-title"><h2>${esc(page.title)}</h2><span class="muted">${page.source === 'wiki' ? `GitHub wiki${page.updatedAt ? ` · synced ${esc(ago(page.updatedAt))}` : ''}` : page.source === 'racky' ? `Racky${page.updatedAt ? ` · edited ${esc(ago(page.updatedAt))}` : ''}` : esc(page.path)}</span></div>
      ${page.source === 'racky' ? renderDoc(page, {
        link: (href) => linkFor(page, href),
        wikiLink: (name) => {
          const p = current.pages.find((x) => String(x.title).trim().toLowerCase() === name.split('#')[0].trim().toLowerCase());
          return p ? `#wiki/${encPath(current.fullName)}/${enc(p.id)}` : null;
        },
        wikiTitleFirst: true,
        image: (src) => rawUrl(repo, resolveRel('', src).path),
      }) : renderDoc(page, {
        link: (href) => linkFor(page, href),
        wikiLink: (name) => {
          const r = linkFor({ ...page, source: 'wiki' }, name.replace(/ /g, '-'));
          return r?.href || null;
        },
        image: (src) => (page.source === 'wiki' ? rawUrl(repo, resolveRel(page.path, src).path, true) : rawUrl(repo, resolveRel(page.path, src).path)),
      })}`;
  } catch (err) {
    $('#wiki-page').innerHTML = `<div class="error">${esc(err.message)}</div>`;
  }
}

function sync() {
  const { view, parts } = route();
  if (view !== 'wiki') return;
  const repo = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  if (!repo) {
    current = null;
    showOverview();
  } else showRepo(repo, parts.slice(2).join('/') || null);
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', sync);
sync();
interceptAnchors($('#wiki-body'));
