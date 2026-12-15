// Shared bits for anything that shows a repository name or a session summary:
// the clickable repo link that opens the focus view (#repo/<name>), and the
// tidy summary block used on Feed and focus cards.
export const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const segs = (name) => String(name ?? '').trim().split(/[\\/]+/).filter(Boolean);
/** Same rule as the server: last path segment, lowercased. */
export const repoKey = (name) => (segs(name).at(-1) || '').replace(/\.git$/i, '').toLowerCase();
/** "C:\\Code\\Racky" -> "Racky". */
export const repoLabel = (name) => segs(name).at(-1) || String(name ?? '');
export const repoHref = (name) => `#repo/${encodeURIComponent(repoKey(name))}`;

/** A repo name that opens its focus view. The full path stays in the tooltip. */
export function repoLink(name, cls = '') {
  if (!name || !repoKey(name)) return '';
  return `<a class="repo-link pii ${cls}" href="${repoHref(name)}" title="${esc(name)} · open this repo's focus view">${esc(repoLabel(name))}</a>`;
}

/** Waiting items older than this fold into an "Older" group (Calls, Feed). */
export const STALE_HOURS = 12;
export const isStale = (iso, now = Date.now()) => Boolean(iso) && now - Date.parse(iso) > STALE_HOURS * 3600_000;

/** Wraps older cards in a folded group with a bulk-clear button. */
export function olderGroup(cardsHtml, n, { button, attr }) {
  if (!n) return '';
  return `<details class="older-group">
    <summary><span>Older · ${n}</span><span class="muted">waiting more than ${STALE_HOURS}h</span><button type="button" class="btn ghost small" ${attr}>${button}</button></summary>
    <div class="grid two">${cardsHtml}</div>
  </details>`;
}

export function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

// Summaries are written in Markdown-ish prose. Show **bold** and `code`,
// turn [text](link) into its text, and drop leading list markers, so a card
// reads as sentences instead of syntax.
export function inline(text) {
  const t = String(text ?? '')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')
    .replace(/\[([^\]]+)\]\((?:file:\/\/\/?|[a-z]+:\/\/)[^)]*\)/gi, '$1');
  return esc(t)
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

// "git fetch … && git log …", "npm test 2>&1 | tail" and the like.
const COMMANDISH = /(&&|\|\||\s\|\s|2>&1|^\s*(git|gh|npm|npx|node|pnpm|yarn|docker|cd|ls|cat|grep|curl|python3?|pwsh|powershell)\s)/i;
export const isCommand = (s) => COMMANDISH.test(String(s ?? ''));

/**
 * The "what happened" block: headline, then Done / Changed / Needs you with
 * each list capped. Shell commands collapse to one monospace line each
 * (full text in the tooltip). `max` caps items per list.
 */
export function summaryBlock(x, { tag = '', max = 3, clampDone = 3 } = {}) {
  if (!x) return '';
  const item = (i) => (isCommand(i)
    ? `<li class="cmd" title="${esc(i)}"><code>${esc(String(i).replace(/\s+/g, ' '))}</code></li>`
    : `<li class="clamp-${clampDone}">${inline(i)}</li>`);
  const list = (label, items, cls = '') => {
    if (!items?.length) return '';
    const shown = items.slice(0, max);
    const more = items.length - shown.length;
    return `<div class="sum-row ${cls}"><span class="k">${label}</span><ul>${shown.map(item).join('')}${more > 0 ? `<li class="more">+${more} more in the timeline</li>` : ''}</ul></div>`;
  };
  // Files and PRs first; raw commands are the least readable, so they go last.
  const changed = [...(x.changed || [])].sort((a, b) => isCommand(a) - isCommand(b));
  return `<div class="session-sum pii">
      <div class="sum-head">${tag}<strong class="headline">${inline(x.headline)}</strong></div>
      ${list('Done', x.done, 'done')}
      ${list('Changed', changed, 'changed')}
      ${list('Needs you', x.needsYou, 'needs')}
    </div>`;
}
