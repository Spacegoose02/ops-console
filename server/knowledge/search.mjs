// Tiny full-text matcher shared by decisions, docs, wiki and past chats.
// Every term must appear (case-insensitive); quoted phrases stay together.
// No index structure: the corpora here are a few MB to a few tens of MB,
// which a linear scan handles in milliseconds.

export function parseQuery(q = '') {
  const terms = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m;
  while ((m = re.exec(String(q).slice(0, 300)))) {
    const t = (m[1] || m[2]).toLowerCase().trim();
    if (t) terms.push(t);
  }
  return terms.slice(0, 8);
}

/**
 * Scores one document. Returns null when any term is missing.
 * fields: { title?, text?, extra? } — title hits count more.
 */
export function scoreDoc(terms, { title = '', text = '', extra = '' }) {
  if (!terms.length) return null;
  const t = title.toLowerCase();
  const x = text.toLowerCase();
  const e = extra.toLowerCase();
  let score = 0;
  let firstHit = -1;
  for (const term of terms) {
    const inTitle = t.includes(term);
    const at = x.indexOf(term);
    const inExtra = e.includes(term);
    if (!inTitle && at === -1 && !inExtra) return null;
    if (inTitle) score += 10;
    if (inExtra) score += 3;
    if (at !== -1) {
      score += 1 + Math.min(5, countOf(x, term, at));
      if (firstHit === -1 || at < firstHit) firstHit = at;
    }
  }
  return { score, snippet: snippet(text, firstHit, terms) };
}

function countOf(hay, needle, from) {
  let n = 0;
  for (let i = from; i !== -1 && n < 6; i = hay.indexOf(needle, i + needle.length)) n += 1;
  return n;
}

// ~220 characters around the first hit, on word boundaries.
export function snippet(text = '', at = 0, terms = [], width = 220) {
  if (!text) return '';
  const start = Math.max(0, (at < 0 ? 0 : at) - Math.floor(width / 3));
  let s = text.slice(start, start + width);
  if (start > 0) s = `…${s.replace(/^\S*\s/, '')}`;
  if (start + width < text.length) s = `${s.replace(/\s\S*$/, '')}…`;
  return s.replace(/\s+/g, ' ').trim();
}

export function topN(results, n = 20) {
  return results.sort((a, b) => b.score - a.score || String(b.ts || '').localeCompare(String(a.ts || ''))).slice(0, n);
}

// Markdown to plain text, good enough for search and snippets.
export function mdToText(md = '') {
  return String(md)
    .replace(/```[\s\S]*?```/g, (b) => b.replace(/```\w*/g, ' '))
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[#>\s*+-]+/gm, '')
    .replace(/[*_`|]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
