// Small, safe Markdown renderer (GitHub-flavoured subset): headings, lists
// with task boxes, tables, fenced code, quotes, links, images, [[wiki links]].
// All text is escaped first and only our own tags are produced. Raw HTML is
// dropped except <img> and <br>, which READMEs use a lot.
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function slugify(text) {
  return String(text).toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-');
}

// Only http(s), mailto, in-page anchors and relative links survive.
export function safeUrl(u) {
  const s = String(u || '').trim();
  if (/^(https?:|mailto:)/i.test(s)) return s;
  if (/^[a-z][\w+.-]*:/i.test(s)) return null;
  return s;
}

/**
 * opts.link(href)  -> { href, attrs? } for relative links (null = leave)
 * opts.image(src)  -> URL for relative images
 * opts.wikiLink(name) -> href for [[Page]]
 * opts.wikiTitleFirst  -> [[Page|Label]] (Racky) instead of [[Label|Page]] (GitHub wiki)
 */
export function renderMarkdown(src, opts = {}) {
  const ids = new Map();
  const headings = [];
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '').replace(/^---\n[\s\S]*?\n---\n/, '').split('\n');
  const html = blocks(lines, 0);
  return { html, headings };

  function blocks(ls) {
    const out = [];
    let i = 0;
    let para = [];
    const flush = () => {
      if (para.length) out.push(`<p>${inline(para.join('\n'))}</p>`);
      para = [];
    };
    while (i < ls.length) {
      const line = ls[i];
      let m;
      if (!line.trim()) { flush(); i += 1; continue; }
      // Fenced code
      if ((m = line.match(/^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)/))) {
        flush();
        const fence = m[2];
        const body = [];
        i += 1;
        while (i < ls.length && !ls[i].trimStart().startsWith(fence)) body.push(ls[i++]);
        i += 1;
        const lang = m[3] ? ` data-lang="${esc(m[3])}"` : '';
        out.push(`<pre class="md-code"${lang}><code>${esc(body.join('\n'))}</code></pre>`);
        continue;
      }
      // ATX heading
      if ((m = line.match(/^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/))) {
        flush();
        out.push(heading(m[1].length, m[2]));
        i += 1;
        continue;
      }
      // Setext heading
      if (para.length === 0 && i + 1 < ls.length && /^ {0,3}(=+|-+)\s*$/.test(ls[i + 1]) && !/^\s*[-*+]\s/.test(line) && line.trim()) {
        out.push(heading(ls[i + 1].trim()[0] === '=' ? 1 : 2, line.trim()));
        i += 2;
        continue;
      }
      // Horizontal rule
      if (/^ {0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push('<hr>'); i += 1; continue; }
      // Blockquote
      if (/^ {0,3}>/.test(line)) {
        flush();
        const body = [];
        while (i < ls.length && ls[i].trim() && /^ {0,3}>/.test(ls[i])) body.push(ls[i++].replace(/^ {0,3}> ?/, ''));
        const alert = body[0]?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i);
        if (alert) body.shift();
        out.push(`<blockquote${alert ? ` class="md-alert ${alert[1].toLowerCase()}"` : ''}>${alert ? `<b>${esc(alert[1][0] + alert[1].slice(1).toLowerCase())}</b>` : ''}${blocks(body)}</blockquote>`);
        continue;
      }
      // Table
      if (line.includes('|') && i + 1 < ls.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(ls[i + 1])) {
        flush();
        const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
        const head = cells(line);
        const align = cells(ls[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
        i += 2;
        const rows = [];
        while (i < ls.length && ls[i].trim() && ls[i].includes('|')) rows.push(cells(ls[i++]));
        const td = (tag, c, j) => `<${tag}${align[j] ? ` class="al-${align[j]}"` : ''}>${inline(c)}</${tag}>`;
        out.push(`<div class="md-table"><table><thead><tr>${head.map((c, j) => td('th', c, j)).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, j) => td('td', r[j] ?? '', j)).join('')}</tr>`).join('')}</tbody></table></div>`);
        continue;
      }
      // Lists
      if ((m = line.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+/))) {
        flush();
        const r = list(ls, i);
        out.push(r.html);
        i = r.next;
        continue;
      }
      // Indented code (only outside a paragraph)
      if (!para.length && /^( {4}|\t)/.test(line)) {
        const body = [];
        while (i < ls.length && (/^( {4}|\t)/.test(ls[i]) || !ls[i].trim())) body.push(ls[i++].replace(/^( {4}|\t)/, ''));
        while (body.length && !body[body.length - 1].trim()) body.pop();
        out.push(`<pre class="md-code"><code>${esc(body.join('\n'))}</code></pre>`);
        continue;
      }
      para.push(line);
      i += 1;
    }
    flush();
    return out.join('\n');
  }

  function list(ls, start) {
    const indentOf = (l) => l.match(/^\s*/)[0].replace(/\t/g, '    ').length;
    const first = ls[start].match(/^(\s*)([-*+]|\d{1,9}[.)])\s+/);
    const base = indentOf(ls[start]);
    const ordered = /\d/.test(first[2]);
    const startNum = ordered ? parseInt(first[2], 10) : 1;
    const items = [];
    let i = start;
    let cur = null;
    while (i < ls.length) {
      const l = ls[i];
      const m = l.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/);
      if (m && indentOf(l) === base && /\d/.test(m[2]) === ordered) {
        cur = { lines: [m[3]] };
        items.push(cur);
        i += 1;
        continue;
      }
      if (!l.trim()) {
        // A blank line ends the list unless the next line is indented or another item.
        const nx = ls[i + 1];
        if (nx !== undefined && (indentOf(nx) > base || (nx.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+/) && indentOf(nx) === base))) {
          cur?.lines.push('');
          i += 1;
          continue;
        }
        break;
      }
      if (indentOf(l) > base && cur) {
        cur.lines.push(l.slice(Math.min(indentOf(l), base + 2)).replace(/^ {0,2}/, ''));
        i += 1;
        continue;
      }
      if (m && indentOf(l) < base) break;
      if (cur && !m && !/^\s*(#|>|```)/.test(l)) {
        cur.lines.push(l.trim()); // lazy continuation
        i += 1;
        continue;
      }
      break;
    }
    const tag = ordered ? 'ol' : 'ul';
    const lis = items.map((it) => {
      let text = it.lines.join('\n');
      let box = '';
      const t = text.match(/^\[([ xX])\]\s+/);
      if (t) {
        box = `<input type="checkbox" disabled${t[1] !== ' ' ? ' checked' : ''}> `;
        text = text.slice(t[0].length);
      }
      const inner = it.lines.length === 1 ? inline(text) : blocks(text.split('\n')).replace(/^<p>([\s\S]*?)<\/p>/, '$1');
      return `<li${box ? ' class="task"' : ''}>${box}${inner}</li>`;
    });
    const startAttr = ordered && startNum !== 1 ? ` start="${startNum}"` : '';
    return { html: `<${tag}${startAttr}>${lis.join('')}</${tag}>`, next: i };
  }

  function heading(level, text) {
    let id = slugify(text) || 'section';
    const n = ids.get(id) || 0;
    ids.set(id, n + 1);
    if (n) id = `${id}-${n}`;
    headings.push({ level, id, text: text.replace(/[*_`]/g, '') });
    return `<h${level} id="md-${esc(id)}">${inline(text)}</h${level}>`;
  }

  function linkTag(href, label, title = '') {
    let url = safeUrl(href);
    if (url == null) return label;
    let attrs = '';
    if (url.startsWith('#')) url = `#md-${slugify(decodeURIComponent(url.slice(1)))}`;
    else if (/^(https?:|mailto:)/i.test(url)) attrs = ' target="_blank" rel="noopener noreferrer"';
    else if (opts.link) {
      const r = opts.link(url);
      if (r) { url = r.href; attrs = r.attrs || ''; }
    }
    return `<a href="${esc(url)}"${attrs}${title ? ` title="${esc(title)}"` : ''}>${label}</a>`;
  }
  function imgTag(src, alt) {
    let url = safeUrl(src);
    if (url == null || /^mailto:/i.test(url)) return esc(alt);
    if (!/^https?:/i.test(url)) url = opts.image ? opts.image(url) : url;
    if (!url) return esc(alt);
    return `<img src="${esc(url)}" alt="${esc(alt)}" loading="lazy">`;
  }

  function inline(text) {
    // Pull code spans and raw <img>/<br> out first so nothing inside them is touched.
    const stash = [];
    const keep = (h) => `\u0000${stash.push(h) - 1}\u0000`;
    let s = String(text)
      .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, __, code) => keep(`<code>${esc(code.trim())}</code>`))
      .replace(/<img\b[^>]*>/gi, (tag) => {
        const src = tag.match(/\bsrc\s*=\s*["']?([^"'\s>]+)/i)?.[1];
        const alt = tag.match(/\balt\s*=\s*["']([^"']*)/i)?.[1] || '';
        return src ? keep(imgTag(src, alt)) : '';
      })
      .replace(/<br\s*\/?>/gi, () => keep('<br>'))
      .replace(/<\/?[a-z][^>]*>/gi, '');
    s = esc(s);
    // Images, links (with nested image), autolinks, wiki links.
    s = s.replace(/!\[([^\]]*)\]\(\s*(&lt;)?([^\s)]+?)(&gt;)?(?:\s+&quot;([^&]*)&quot;)?\s*\)/g, (_, alt, _a, src) => keep(imgTag(unesc(src), unesc(alt))));
    s = s.replace(/\[([^\]]+)\]\(\s*(&lt;)?([^\s)]+?)(&gt;)?(?:\s+&quot;([^&]*)&quot;)?\s*\)/g, (_, label, _a, href, _b, title) => keep(linkTag(unesc(href), label, title ? unesc(title) : '')));
    s = s.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => {
      // GitHub wiki: [[Page]] or [[Label|Page]]; Racky: [[Page]] or [[Page|Label]]
      const label = opts.wikiTitleFirst ? b || a : a;
      const page = (opts.wikiTitleFirst ? a : b || a).trim();
      const href = opts.wikiLink ? opts.wikiLink(unesc(page)) : null;
      return href ? keep(`<a href="${esc(href)}">${label}</a>`) : label;
    });
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?'"])/g, (_, pre, url) => pre + keep(linkTag(unesc(url), url)));
    s = s
      .replace(/\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '<strong>$2</strong>')
      .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>')
      .replace(/ {2,}\n|\\\n/g, '<br>\n');
    return s.replace(/\u0000(\d+)\u0000/g, (_, n) => stash[Number(n)]).replace(/\u0000(\d+)\u0000/g, (_, n) => stash[Number(n)]);
  }
}

function unesc(s) {
  return String(s).replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);
}
