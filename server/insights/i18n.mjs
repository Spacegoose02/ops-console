// Translation coverage. Each locale file is parsed into the set of keys that
// have a non-empty translation; a language's coverage is how many of the base
// locale's keys it has. gettext .po files carry their own msgids, so there
// coverage is translated / total entries.

const nonEmpty = (v) => typeof v === 'string' ? v.trim() !== '' : v != null;

// Flattens nested JSON into dotted keys. ARB metadata ("@key", "@@locale")
// and Chrome's {"key": {"message": "..."}} shape are handled.
function jsonKeys(obj, prefix = '', out = new Map()) {
  if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith('@')) continue;
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (typeof v.message === 'string' && Object.keys(v).every((x) => ['message', 'description', 'placeholders'].includes(x))) out.set(key, nonEmpty(v.message));
      else jsonKeys(v, key, out);
    } else if (Array.isArray(v)) out.set(key, v.length > 0);
    else out.set(key, nonEmpty(v));
  }
  return out;
}

// Small indentation-based YAML reader: enough for translation files
// (nested maps of scalars, block scalars, simple lists).
function yamlKeys(text) {
  const out = new Map();
  const stack = []; // [{indent, key}]
  let block = null; // {indent, key}
  for (const raw of text.split(/\r?\n/)) {
    if (block) {
      const ind = raw.match(/^ */)[0].length;
      if (raw.trim() === '' || ind > block.indent) {
        if (raw.trim()) out.set(block.key, true);
        continue;
      }
      block = null;
    }
    if (!raw.trim() || raw.trim().startsWith('#') || raw.startsWith('---')) continue;
    const indent = raw.match(/^ */)[0].length;
    const line = raw.trim();
    if (line === '-' || line.startsWith('- ')) {
      // list items belong to the key above
      if (stack.length) out.set(stack.map((x) => x.key).join('.'), true);
      continue;
    }
    const m = /^("([^"]*)"|'([^']*)'|[^:#]+?)\s*:(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const k = m[2] ?? m[3] ?? m[1].trim();
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const key = [...stack.map((s) => s.key), k].join('.');
    let v = (m[4] ?? '').replace(/\s+#.*$/, '').trim();
    if (v === '') {
      stack.push({ indent, key: k });
      out.set(key, null); // provisional: a map, or a list below
      continue;
    }
    if (/^[|>][-+]?$/.test(v)) { block = { indent, key }; out.set(key, false); continue; }
    v = v.replace(/^["']|["']$/g, '');
    out.set(key, v !== '' && v !== '~' && v !== 'null');
  }
  // Keys that turned out to be maps have children; drop them. A key with no
  // children and no value is an empty list or empty value.
  const keys = [...out.keys()];
  for (const k of keys) {
    if (out.get(k) !== null) continue;
    if (keys.some((x) => x.startsWith(`${k}.`))) out.delete(k);
    else out.set(k, false);
  }
  return out;
}

function poEntries(text) {
  const out = new Map();
  let cur = null;
  let field = null;
  let pendingFuzzy = false;
  const flush = () => {
    if (cur && cur.id !== '') {
      out.set(cur.ctx ? `${cur.ctx}\u0004${cur.id}` : cur.id, !cur.fuzzy && cur.strs.length > 0 && cur.strs.every((s) => s !== ''));
    }
    cur = null;
  };
  const start = () => {
    flush();
    cur = { id: '', ctx: '', strs: [], fuzzy: pendingFuzzy };
    pendingFuzzy = false;
  };
  const str = (s) => {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#,')) { if (/\bfuzzy\b/.test(line)) pendingFuzzy = true; continue; }
    if (line === '' || line.startsWith('#')) continue;
    let m;
    if ((m = /^msgctxt\s+(".*")$/.exec(line))) { start(); cur.ctx = str(m[1]); field = 'ctx'; }
    else if ((m = /^msgid\s+(".*")$/.exec(line))) { if (field !== 'ctx' || !cur) start(); cur.id = str(m[1]); field = 'id'; }
    else if (/^msgid_plural\s/.test(line)) field = 'plural';
    else if ((m = /^msgstr(?:\[\d+\])?\s+(".*")$/.exec(line)) && cur) { cur.strs.push(str(m[1])); field = 'str'; }
    else if (/^".*"$/.test(line) && cur) {
      const s = str(line);
      if (field === 'id') cur.id += s;
      else if (field === 'ctx') cur.ctx += s;
      else if (field === 'str') cur.strs[cur.strs.length - 1] += s;
    }
  }
  flush();
  return out;
}

function androidKeys(text) {
  const out = new Map();
  const re = /<(string|plurals|string-array)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g;
  let m;
  while ((m = re.exec(text))) {
    const attrs = m[2];
    const name = /\bname="([^"]+)"/.exec(attrs)?.[1];
    if (!name || /translatable="false"/.test(attrs)) continue;
    const body = (m[4] || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').trim();
    out.set(name, body !== '');
  }
  return out;
}

function appleStringsKeys(text) {
  const out = new Map();
  const re = /^\s*"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"\s*;/gm;
  let m;
  while ((m = re.exec(text))) out.set(m[1], m[2] !== '');
  return out;
}

function resxKeys(text) {
  const out = new Map();
  const re = /<data\s+([^>]*?)>([\s\S]*?)<\/data>/g;
  let m;
  while ((m = re.exec(text))) {
    if (/\btype=|mimetype=/.test(m[1])) continue; // embedded resources, not strings
    const name = /\bname="([^"]+)"/.exec(m[1])?.[1];
    const value = /<value>([\s\S]*?)<\/value>/.exec(m[2])?.[1] ?? '';
    if (name) out.set(name, value.trim() !== '');
  }
  return out;
}

function propertiesKeys(text) {
  const out = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([^#!\s][^=:]*?)\s*[=:]\s*(.*)$/.exec(line);
    if (m) out.set(m[1], m[2].trim() !== '');
  }
  return out;
}

function ftlKeys(text) {
  const out = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-zA-Z][\w-]*)\s*=\s*(.*)$/.exec(line);
    if (m) out.set(m[1], true);
  }
  return out;
}

// Returns Map<key, translated:boolean>.
export function parseLocaleFile(format, text, locale) {
  text = text.replace(/^\uFEFF/, '');
  let keys;
  switch (format) {
    case 'json':
    case 'arb':
      keys = jsonKeys(JSON.parse(text));
      break;
    case 'yaml':
      keys = yamlKeys(text);
      break;
    case 'po': keys = poEntries(text); break;
    case 'android': keys = androidKeys(text); break;
    case 'strings': keys = appleStringsKeys(text); break;
    case 'resx': keys = resxKeys(text); break;
    case 'properties': keys = propertiesKeys(text); break;
    case 'ftl': keys = ftlKeys(text); break;
    default: keys = new Map();
  }
  // Rails/i18next files often nest everything under the locale code: "fr: ...".
  if (['json', 'yaml'].includes(format) && locale && locale !== 'base') {
    const prefixes = [locale, locale.replace('-', '_'), locale.split('-')[0]];
    const p = prefixes.find((x) => [...keys.keys()].every((k) => k.startsWith(`${x}.`)));
    if (p && keys.size) keys = new Map([...keys].map(([k, v]) => [k.slice(p.length + 1), v]));
  }
  return keys;
}

// Picks the base locale of a group: an explicit base (Android "values",
// Base.lproj, neutral .resx, .pot), then the configured one, then English,
// then whichever has the most keys.
export function pickBase(locales, preferred = 'en') {
  if (locales.has('base')) return 'base';
  for (const c of [preferred, preferred.split('-')[0], 'en', 'en-US', 'en-GB']) if (locales.has(c)) return c;
  return [...locales.entries()].sort((a, b) => b[1].size - a[1].size)[0]?.[0] ?? null;
}

// groups: [{format, files:[{locale, keys:Map}]}] -> per-language coverage,
// summed over every group so a project with 3 namespaces reads as one number.
export function coverage(groups, { baseLocale = 'en' } = {}) {
  const langs = new Map(); // locale -> {translated, total, files}
  let baseName = null;
  let baseKeys = 0;
  for (const g of groups) {
    const byLocale = new Map();
    for (const f of g.files) {
      if (!f.keys) continue;
      const prev = byLocale.get(f.locale);
      byLocale.set(f.locale, prev ? new Map([...prev, ...f.keys]) : f.keys);
    }
    if (g.format === 'po') {
      for (const [loc, keys] of byLocale) {
        if (loc === 'base') continue;
        const ids = byLocale.get('base') ? [...byLocale.get('base').keys()] : [...keys.keys()];
        add(loc, ids.filter((k) => keys.get(k)).length, ids.length);
      }
      continue;
    }
    const base = pickBase(byLocale, baseLocale);
    if (!base) continue;
    const bk = [...byLocale.get(base).keys()];
    baseKeys += bk.length;
    baseName = baseName || (base === 'base' ? 'default' : base);
    for (const [loc, keys] of byLocale) {
      if (loc === base) continue;
      add(loc, bk.filter((k) => keys.get(k)).length, bk.length);
    }
  }
  function add(loc, translated, total) {
    const l = langs.get(loc) || { locale: loc, translated: 0, total: 0, files: 0 };
    l.translated += translated; l.total += total; l.files += 1;
    langs.set(loc, l);
  }
  const languages = [...langs.values()]
    .map((l) => ({ ...l, percent: l.total ? Math.round((l.translated / l.total) * 1000) / 10 : 100 }))
    .sort((a, b) => a.percent - b.percent || a.locale.localeCompare(b.locale));
  const t = languages.reduce((a, l) => [a[0] + l.translated, a[1] + l.total], [0, 0]);
  return {
    base: baseName,
    baseKeys,
    languages,
    percent: t[1] ? Math.round((t[0] / t[1]) * 1000) / 10 : null,
    missing: t[1] - t[0],
  };
}

const NAMES = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['en'], { type: 'language' }) : null;
export function languageName(code) {
  try { return NAMES?.of(code) || code; } catch { return code; }
}
