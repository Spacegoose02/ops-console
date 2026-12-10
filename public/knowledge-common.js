// Helpers shared by the Decisions, Docs and Wiki views.
export const $ = (sel, root = document) => root.querySelector(sel);

export const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
export const when = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');

export function bytes(n) {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i += 1; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

export async function api(path, init) {
  const res = await fetch(path, { cache: 'no-store', ...init });
  if (res.status === 401) { location.href = '/login'; throw new Error('unauthorized'); }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

// "#wiki/owner/repo/xyz" -> ['wiki', 'owner', 'repo', 'xyz'] (decoded)
export function route() {
  const h = location.hash.slice(1);
  const [pathPart, query = ''] = h.split('?');
  const parts = pathPart.split('/').map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  return { view: parts[0], parts: parts.slice(1), params: new URLSearchParams(query) };
}
export const enc = (s) => encodeURIComponent(s);
export const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

// Resolves a relative link against the folder of the current file.
export function resolveRel(fromPath, href) {
  const [p, frag = ''] = href.split('#');
  const base = p.startsWith('/') ? [] : fromPath.split('/').slice(0, -1);
  for (const seg of p.replace(/^\/+/, '').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') base.pop();
    else base.push(seg);
  }
  let out = base.join('/');
  try { out = decodeURIComponent(out); } catch { /* keep */ }
  return { path: out, frag };
}

export const rawUrl = (repo, p, wiki = false) => `/api/docs/raw?repo=${enc(repo)}&path=${enc(p)}${wiki ? '&wiki=1' : ''}`;

// Highlights search terms inside already-escaped text.
export function mark(escaped, q) {
  const terms = (q.match(/"[^"]+"|\S+/g) || []).map((t) => t.replace(/"/g, '')).filter((t) => t.length > 1);
  if (!terms.length) return escaped;
  const re = new RegExp(`(${terms.map((t) => esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return escaped.replace(re, '<mark>$1</mark>');
}

// Bar widths through the DOM: the CSP forbids inline styles.
export function applyBars(root = document) {
  root.querySelectorAll('[data-w]').forEach((el) => { el.style.width = `${el.dataset.w}%`; });
}

// Racky notes link to each other by id (`/n/<id>`, also `/#/n/<id>` or a full
// URL to the same server) and by title (`[[Title]]`, `[[Title#Heading]]`).
// Returns the matching file from the notebook, or null.
export function rackyTarget(files, { href, title } = {}) {
  if (href) {
    const id = /^(?:[a-z]+:\/\/[^/]+)?\/(?:#\/)?n\/([A-Za-z0-9_-]{8,64})\b/i.exec(href)?.[1];
    return id ? files.find((f) => f.id === id) || null : null;
  }
  const t = String(title || '').split('#')[0].trim().toLowerCase();
  return t ? files.find((f) => String(f.title).trim().toLowerCase() === t) || null : null;
}
