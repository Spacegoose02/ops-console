// Search from anywhere: ⌕ in the header, Ctrl+K / Cmd+K, or "/" when you're
// not typing. Jumps to any view or repository as you type, and Enter on the
// last row searches decisions, docs, wikis and past chats (#decisions?q=…).
import { esc, repoKey, repoHref } from './repo-ui.js';
const $ = (sel) => document.querySelector(sel);

const dlg = $('#palette');
const input = $('#palette-q');
const list = $('#palette-results');
let repos = []; // { key, name }
let rows = [];
let sel = 0;

function views() {
  return [...document.querySelectorAll('.tabs .tab')].map((t) => ({
    kind: 'View',
    label: t.dataset.view === 'dashboard' ? 'Home (Dashboard)' : t.firstChild.textContent.trim(),
    href: `#${t.dataset.view}`,
  }));
}

function addRepos(names) {
  const seen = new Set(repos.map((r) => r.key));
  for (const name of names) {
    const key = repoKey(name);
    if (key && !seen.has(key)) { seen.add(key); repos.push({ key, name: String(name).split(/[\\/]/).pop() }); }
  }
}
window.addEventListener('ops:state', (e) => addRepos((e.detail.collectors.github?.data?.repos || []).map((r) => r.name)));
async function loadFocusRepos() {
  try {
    const res = await fetch('/api/focus', { cache: 'no-store' });
    if (res.ok) addRepos(((await res.json()).repos || []).map((r) => r.name));
  } catch { /* offline: GitHub repos from the state are enough */ }
}

/** Plain subsequence-free match: every word must appear somewhere. */
const matches = (text, q) => q.split(/\s+/).every((w) => text.toLowerCase().includes(w));

function build() {
  const q = input.value.trim().toLowerCase();
  const v = views().filter((x) => !q || matches(x.label, q));
  const r = repos.filter((x) => !q || matches(x.name, q))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, q ? 8 : 5)
    .map((x) => ({ kind: 'Repo', label: x.name, href: repoHref(x.key) }));
  rows = [...(q ? r.concat(v) : v.concat(r))];
  if (q) rows.push({ kind: 'Search', label: `Search decisions, docs, wikis and chats for “${input.value.trim()}”`, href: `#decisions?q=${encodeURIComponent(input.value.trim())}` });
  sel = Math.min(sel, Math.max(0, rows.length - 1));
  list.innerHTML = rows.map((x, i) => `
    <li><a href="${esc(x.href)}" class="${i === sel ? 'on' : ''}" data-i="${i}"><span class="kind">${esc(x.kind)}</span><span class="pii">${esc(x.label)}</span></a></li>`).join('')
    || '<li class="muted">No matches</li>';
}

function open() {
  if (dlg.open) return;
  input.value = '';
  sel = 0;
  build();
  dlg.showModal();
  input.focus();
  loadFocusRepos().then(build);
}
function go(i) {
  const x = rows[i];
  if (!x) return;
  dlg.close();
  location.hash = x.href.slice(1);
}

$('#search-btn').addEventListener('click', open);
input.addEventListener('input', () => { sel = 0; build(); });
input.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % Math.max(1, rows.length);
    build();
    list.querySelector('a.on')?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    go(sel);
  }
});
list.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-i]');
  if (!a) return;
  e.preventDefault();
  go(Number(a.dataset.i));
});
dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });

document.addEventListener('keydown', (e) => {
  const typing = e.target.closest?.('input, textarea, select, [contenteditable="true"]');
  if ((e.key === 'k' || e.key === 'K') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); open(); }
  else if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); open(); }
});
