// Everything we can learn from a repo's file tree alone (one API call per
// commit): size, largest files and folders, languages by extension, docs,
// which platforms the project targets, locale files and a launch checklist.
import path from 'node:path';

const LANG_BY_EXT = {
  js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', jsx: 'JavaScript',
  ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
  py: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', kts: 'Kotlin',
  swift: 'Swift', m: 'Objective-C', mm: 'Objective-C', c: 'C', h: 'C/C++ header', cc: 'C++', cpp: 'C++', cxx: 'C++', hpp: 'C/C++ header',
  cs: 'C#', fs: 'F#', vb: 'Visual Basic', dart: 'Dart', php: 'PHP', lua: 'Lua', gd: 'GDScript', gdshader: 'GDScript',
  scala: 'Scala', ex: 'Elixir', exs: 'Elixir', erl: 'Erlang', hs: 'Haskell', clj: 'Clojure', zig: 'Zig', nim: 'Nim',
  vue: 'Vue', svelte: 'Svelte', astro: 'Astro', html: 'HTML', css: 'CSS', scss: 'SCSS', sass: 'SCSS', less: 'CSS',
  sh: 'Shell', bash: 'Shell', ps1: 'PowerShell', psm1: 'PowerShell', bat: 'Batch', cmd: 'Batch',
  sql: 'SQL', r: 'R', jl: 'Julia', hlsl: 'Shader', glsl: 'Shader', shader: 'Shader', wgsl: 'Shader',
};
const ASSET_KIND = [
  [/\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|tga|psd|exr|hdr|ktx2?|dds)$/i, 'images'],
  [/\.(mp3|wav|ogg|flac|m4a|aac|opus|mp4|webm|mov|mkv|avi)$/i, 'audio/video'],
  [/\.(glb|gltf|fbx|obj|blend|usdz?|dae|3ds|stl)$/i, '3D'],
  [/\.(ttf|otf|woff2?)$/i, 'fonts'],
  [/\.(pdf)$/i, 'pdf'],
  [/\.(zip|7z|rar|tar|gz|tgz|xz|bz2)$/i, 'archives'],
];
// Never interesting for size or language stats.
const VENDORED = /(^|\/)(node_modules|vendor|Pods|\.yarn|bower_components|third_party|thirdparty)\//;

// ---- locales ----------------------------------------------------------------

// ISO 639-1 plus a few 3-letter codes that show up in app translations.
const LANGS = new Set(('af am ar as az be bg bn bs ca cs cy da de el en eo es et eu fa fi fil fr ga gl gu he hi hr hu hy id is it ja ka kk km kn ko ky lo lt lv mk ml mn mr ms my nb ne nl nn no or pa pl ps pt ro ru si sk sl sq sr sv sw ta te th tl tr uk ur uz vi zh zu yue ast ckb').split(' '));
const LOCALE_FILE = /\.(json|ya?ml|po|pot|arb|strings|stringsdict|resx|xml|properties|ftl|toml)$/i;
const LOCALE_DIR_HINT = /(^|\/)(locales?|i18n|l10n|lang|langs|languages|translations?|messages|_locales|res|resources|intl)(\/|$)|\.lproj\//i;

// "pt-BR", "pt_BR", "zh-Hans", "pt-rBR" (Android) -> normalized code or null.
export function normalizeLocale(raw) {
  if (!raw) return null;
  const m = /^([a-z]{2,3})(?:[-_](?:r)?([A-Za-z]{4}|[A-Za-z]{2}|\d{3}))?(?:[-_](?:r)?([A-Z]{2}))?$/.exec(raw);
  if (!m) return null;
  const lang = m[1].toLowerCase();
  if (!LANGS.has(lang)) return null;
  const parts = [lang];
  for (const p of [m[2], m[3]]) {
    if (!p) continue;
    parts.push(p.length === 4 ? p[0].toUpperCase() + p.slice(1).toLowerCase() : p.toUpperCase());
  }
  return parts.join('-');
}

// Works out which locale a path is for, and a "group" key shared by every
// translation of the same file. Returns null for files that aren't locales.
export function localeOf(p) {
  if (!LOCALE_FILE.test(p) || VENDORED.test(p)) return null;
  const segs = p.split('/');
  const file = segs[segs.length - 1];
  const ext = path.extname(file).toLowerCase();

  // Android: res/values[-xx[-rYY]]/strings.xml
  if (ext === '.xml') {
    const dir = segs[segs.length - 2] || '';
    if (!/^(strings|plurals|arrays)\.xml$/.test(file) || !/^values(-|$)/.test(dir) || !segs.includes('res')) return null;
    const suffix = dir.slice('values'.length + 1);
    const code = suffix ? normalizeLocale(suffix.replace(/-r([A-Z]{2})$/, '-$1')) : 'base';
    if (!code) return null; // values-night, values-v21, ...
    return { locale: code, group: [...segs.slice(0, -2), 'values-{L}', file].join('/'), format: 'android' };
  }
  // Apple: xx.lproj/Localizable.strings
  const lproj = segs.findIndex((s) => s.endsWith('.lproj'));
  if (lproj !== -1 && /\.(strings|stringsdict)$/.test(ext)) {
    const raw = segs[lproj].slice(0, -'.lproj'.length);
    const code = raw === 'Base' ? 'base' : normalizeLocale(raw);
    if (!code) return null;
    const g = [...segs]; g[lproj] = '{L}.lproj';
    return { locale: code, group: g.join('/'), format: 'strings' };
  }
  // .NET: Strings.resx (neutral) / Strings.fr-FR.resx
  if (ext === '.resx') {
    const stem = file.slice(0, -5);
    const dot = stem.lastIndexOf('.');
    const code = dot !== -1 ? normalizeLocale(stem.slice(dot + 1)) : null;
    const base = code ? stem.slice(0, dot) : stem;
    return { locale: code || 'base', group: [...segs.slice(0, -1), `${base}.{L}.resx`].join('/'), format: 'resx' };
  }
  // gettext template: the base for every .po next to (or below) it.
  if (ext === '.pot') return { locale: 'base', group: `${segs.slice(0, -1).join('/')}/*.po`, format: 'po', template: true };

  const format = ext === '.po' ? 'po' : ext === '.arb' ? 'arb' : /\.ya?ml$/.test(ext) ? 'yaml' : ext === '.json' ? 'json' : ext.slice(1);
  if (!['po', 'arb', 'yaml', 'json', 'strings', 'properties', 'ftl'].includes(format)) return null;
  // Only look inside folders that look like translation folders (or at .po/.arb,
  // which are always translations), so src/it/... or a de.json config is ignored.
  if (!LOCALE_DIR_HINT.test(p) && !['po', 'arb'].includes(format)) return null;

  // 1) the file name: fr.json, fr-FR.yml, messages.fr.json, app_fr.arb, strings_fr.properties
  const stem = file.slice(0, -ext.length);
  const pieces = stem.split('.');
  const last = pieces[pieces.length - 1];
  let code = normalizeLocale(last);
  if (code) {
    const g = [...pieces.slice(0, -1), '{L}'].join('.') + ext;
    return { locale: code, group: [...segs.slice(0, -1), g].join('/'), format };
  }
  const us = /^(.*?)[_-]([a-z]{2,3}(?:[_-][A-Za-z]{2,4})?)$/.exec(stem);
  if (us && (format === 'arb' || format === 'properties') && (code = normalizeLocale(us[2]))) {
    return { locale: code, group: [...segs.slice(0, -1), `${us[1]}_{L}${ext}`].join('/'), format };
  }
  // 2) a folder: locales/fr/common.json, locale/fr/LC_MESSAGES/app.po
  for (let i = segs.length - 2; i >= 0; i--) {
    code = normalizeLocale(segs[i]);
    if (code) {
      const g = [...segs]; g[i] = '{L}';
      return { locale: code, group: g.join('/'), format };
    }
  }
  return null;
}

// Groups locale files; a group counts only if it has 2+ locales (or a
// gettext template / a single .po, which carries its own msgids).
export function findLocaleGroups(files) {
  const groups = new Map();
  for (const f of files) {
    const loc = localeOf(f.path);
    if (!loc) continue;
    let g = groups.get(loc.group);
    if (!g) groups.set(loc.group, (g = { key: loc.group, format: loc.format, files: [] }));
    g.files.push({ path: f.path, sha: f.sha, size: f.size, locale: loc.locale });
  }
  // gettext: attach each folder's .pot to the .po groups beneath it.
  for (const [key, g] of groups) {
    if (!key.endsWith('/*.po')) continue;
    const dir = key.slice(0, -'/*.po'.length);
    const pot = g.files[0];
    for (const other of groups.values()) {
      if (other.format === 'po' && other !== g && other.key.startsWith(`${dir}/`)) other.files.push({ ...pot, locale: 'base' });
    }
    groups.delete(key);
  }
  return [...groups.values()].filter((g) => {
    const locales = new Set(g.files.map((f) => f.locale));
    return locales.size >= 2 || (g.format === 'po' && g.files.length >= 1);
  });
}

// ---- platforms ---------------------------------------------------------------

const PLATFORM_HINTS = {
  android: [/(^|\/)AndroidManifest\.xml$/, /(^|\/)android\/app\/build\.gradle(\.kts)?$/, /(^|\/)android\/gradlew$/],
  windows: [/\.(sln|csproj|vcxproj|wixproj|wxs|iss|nsi|appxmanifest)$/i, /(^|\/)src-tauri\/tauri\.conf\.json$/, /(^|\/)electron-builder\.(json|ya?ml|js|cjs)$/, /(^|\/)forge\.config\.(js|cjs|ts)$/, /(^|\/)windows\/runner\//],
  ios: [/\.xcodeproj\/project\.pbxproj$/, /(^|\/)ios\/Runner\//, /(^|\/)ios\/App\/App\//],
};

export function detectPlatforms(paths) {
  const out = [];
  for (const [platform, hints] of Object.entries(PLATFORM_HINTS)) {
    const hit = paths.find((p) => !VENDORED.test(p) && hints.some((re) => re.test(p)));
    if (hit) out.push({ platform, evidence: hit });
  }
  return out;
}

// ---- checklist -----------------------------------------------------------------

const CHECKLIST_NAMES = [
  /^(launch|release|readiness|ship|shipping|go[-_]?live|v?1\.0)[-_ ]?(checklist|readiness)?\.md$/i,
  /^checklist\.md$/i,
  /checklist.*\.md$/i,
];
export function findChecklist(paths) {
  const md = paths.filter((p) => p.toLowerCase().endsWith('.md') && !VENDORED.test(p) && !p.startsWith('.claude/'));
  for (const re of CHECKLIST_NAMES) {
    const hits = md.filter((p) => re.test(path.basename(p))).sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    if (hits.length) return hits[0];
  }
  return null;
}

// ---- size, languages, docs ------------------------------------------------------

export function analyzeTree(entries, { truncated = false } = {}) {
  const files = entries.filter((e) => e.type === 'blob');
  const paths = files.map((f) => f.path);
  const dirs = new Map();
  const langs = new Map();
  const assets = new Map();
  let total = 0;
  let sourceFiles = 0;
  let sourceBytes = 0;
  let markdown = 0;
  let pdfs = 0;
  for (const f of files) {
    const size = f.size || 0;
    total += size;
    const top = f.path.includes('/') ? f.path.slice(0, f.path.indexOf('/')) + '/' : '(root files)';
    const d = dirs.get(top) || { path: top, bytes: 0, files: 0 };
    d.bytes += size; d.files += 1;
    dirs.set(top, d);
    if (VENDORED.test(f.path)) continue;
    const ext = path.extname(f.path).slice(1).toLowerCase();
    const lang = LANG_BY_EXT[ext];
    if (lang) {
      const l = langs.get(lang) || { language: lang, files: 0, bytes: 0 };
      l.files += 1; l.bytes += size;
      langs.set(lang, l);
      sourceFiles += 1; sourceBytes += size;
    }
    const kind = ASSET_KIND.find(([re]) => re.test(f.path))?.[1];
    if (kind) {
      const a = assets.get(kind) || { kind, files: 0, bytes: 0 };
      a.files += 1; a.bytes += size;
      assets.set(kind, a);
    }
    if (ext === 'md' || ext === 'mdx') markdown += 1;
    if (ext === 'pdf') pdfs += 1;
  }
  const byBytes = (a, b) => b.bytes - a.bytes;
  return {
    truncated,
    files: files.length,
    bytes: total,
    largestFiles: [...files].sort((a, b) => (b.size || 0) - (a.size || 0)).slice(0, 10).map((f) => ({ path: f.path, bytes: f.size || 0 })),
    largestDirs: [...dirs.values()].sort(byBytes).slice(0, 10),
    languages: [...langs.values()].sort(byBytes).slice(0, 12),
    assets: [...assets.values()].sort(byBytes),
    source: { files: sourceFiles, bytes: sourceBytes },
    docs: {
      markdown,
      pdfs,
      docsDir: paths.some((p) => /^docs?\//i.test(p)),
      readme: paths.some((p) => /^readme(\.\w+)?$/i.test(p)),
    },
    platforms: detectPlatforms(paths),
    checklist: findChecklist(paths),
    localeGroups: findLocaleGroups(files),
  };
}
