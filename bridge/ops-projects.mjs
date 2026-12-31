#!/usr/bin/env node
// Ops Console project reporter: tells the console about projects that are
// not on GitHub (games, tools, anything that only lives on this PC).
//
//   node ops-projects.mjs C:\code R:\TornadoGame        report once
//   node ops-projects.mjs C:\code --every 30            keep reporting
//   node ops-projects.mjs C:\code --dry-run             print, send nothing
//
// Each folder is either a project itself or a folder of projects. Reported
// per project: name, engine and version, git state, size, when it last
// changed, builds on disk, and the text of its Markdown files (for Docs,
// search and the launch checklist). No other file's contents are sent, and
// nothing on the PC is ever changed. Clones of GitHub repos are left out,
// because the console already reads those from GitHub.
//
// What counts as a project:
//   - an Unreal, Unity, Godot or GameMaker project, or a git repo without a
//     GitHub remote, up to three folders down
//   - a folder directly inside one you listed with a package.json,
//     Cargo.toml, pyproject.toml, .sln and so on
//   - any folder holding an empty file called .ops-project
// A folder holding .ops-ignore is skipped, with everything in it.
//
// The console address and token come from OPS_URL and OPS_BRIDGE_TOKEN,
// ~/.ops-console.json or ~/.claude/settings.json, like ops-hook.mjs. The
// folders can also be listed in ~/.ops-console.json: "projects": ["C:/code"].
// Needs Node 18+. git is optional (without it, git details are left out).
//
// The server runs the same scan on its /code mount, so this file is both a
// script and a module. It must not import anything from the repo.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';

const MAX_DOCS = 60;
const MAX_DOC_BYTES = 256 * 1024;
const MAX_DOCS_BYTES = 1024 * 1024; // per project
const DAY = 86400_000;

// Folders that are generated, downloaded or copies: not walked for size,
// docs or "last changed". Names are compared in lower case.
const GENERATED = ['node_modules', 'dist', 'build', 'builds', 'release', 'releases', 'out', 'target', 'bin', 'obj', 'venv', '__pycache__', 'backup', 'backups', 'coverage', 'vendor'];
const ENGINE_GENERATED = {
  unreal: ['binaries', 'intermediate', 'deriveddatacache', 'saved'],
  unity: ['library', 'temp', 'logs', 'usersettings'],
};
const BUILD_DIRS = new Set(['build', 'builds', 'release', 'releases', 'dist', 'out', 'export', 'exports']);
// Written while a project is merely used, so they don't count as a change.
const NOISE = /\.(log|tmp|bak|pyc|lnk|pid)$/i;
const DOC = /\.(md|markdown|mdx)$/i;
const MANIFESTS = [
  [/^package\.json$/i, 'Node'],
  [/^cargo\.toml$/i, 'Rust'],
  [/^(pyproject\.toml|requirements\.txt|setup\.py)$/i, 'Python'],
  [/^go\.mod$/i, 'Go'],
  [/^pubspec\.yaml$/i, 'Flutter'],
  [/\.(sln|slnx|csproj)$/i, '.NET'],
  [/^cmakelists\.txt$/i, 'C++'],
  [/^(build|settings)\.gradle(\.kts)?$/i, 'Java / Android'],
];
const PLATFORM = [
  ['android', /\.(apk|aab)$/i],
  ['windows', /\.(exe|msi|msix)$/i],
  ['ios', /\.ipa$/i],
  ['macos', /\.(dmg|pkg)$/i],
  ['linux', /\.(appimage|deb|rpm|x86_64)$/i],
];

const readText = (p) => fs.readFile(p, 'utf8').catch(() => '');
const readDir = (p) => fs.readdir(p, { withFileTypes: true }).catch(() => []);
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

function git(args, cwd, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    execFile('git', [
      '-c', 'safe.directory=*', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
      // From Linux, a Windows checkout's CRLFs and file modes would all look changed.
      ...(process.platform === 'win32' ? [] : ['-c', 'core.filemode=false', '-c', 'core.autocrlf=true']),
      '--no-optional-locks', ...args,
    ], { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } },
    (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** Remote hosts and paths from .git/config. Never returns credentials. */
export function parseRemotes(text) {
  const out = [];
  let name = null;
  for (const line of String(text).split(/\r?\n/)) {
    const s = /^\s*\[(.*)\]\s*$/.exec(line);
    if (s) { name = /^remote "(.+)"$/.exec(s[1])?.[1] || null; continue; }
    const u = name && /^\s*url\s*=\s*(.+?)\s*$/.exec(line);
    if (!u) continue;
    const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:\\]{2,})(?::\d+)?[/:](.+?)(?:\.git)?\/?$/i.exec(u[1]);
    out.push(m ? { name, host: m[1].toLowerCase(), repo: m[2].replace(/^\/+/, '') } : { name, host: null, repo: null });
  }
  return out;
}
const onGitHub = (remotes) => remotes.some((r) => /^(ssh\.)?github\.com/.test(r.host || ''));

/** What a folder is, from its direct entries. null = not a project. */
async function identify(dir, entries) {
  const has = (n) => entries.some((e) => e.name.toLowerCase() === n);
  const file = (re) => entries.find((e) => e.isFile() && re.test(e.name))?.name;
  const first = (text, re) => re.exec(text)?.[1]?.trim() || null;
  const out = { engine: null, kind: null, title: null, version: null, strong: true };

  const uproject = file(/\.uproject$/i);
  if (uproject) {
    const ini = await readText(path.join(dir, 'Config', 'DefaultGame.ini'));
    const v = first(await readText(path.join(dir, uproject)), /"EngineAssociation"\s*:\s*"([\d.]+)"/);
    return { ...out, engine: 'unreal', kind: `Unreal${v ? ` ${v}` : ''}`, title: first(ini, /^ProjectName=(.+)$/m), version: first(ini, /^ProjectVersion=(.+)$/m) };
  }
  if (has('projectsettings')) {
    const pv = await readText(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'));
    if (pv) {
      const ps = await readText(path.join(dir, 'ProjectSettings', 'ProjectSettings.asset'));
      const v = first(pv, /m_EditorVersion:\s*(\S+)/);
      return { ...out, engine: 'unity', kind: `Unity${v ? ` ${v}` : ''}`, title: first(ps, /^\s*productName:\s*(.+)$/m), version: first(ps, /^\s*bundleVersion:\s*(.+)$/m) };
    }
  }
  if (has('project.godot')) {
    const g = await readText(path.join(dir, 'project.godot'));
    const v = first(g, /config\/features=PackedStringArray\("([\d.]+)"/);
    return { ...out, engine: 'godot', kind: `Godot${v ? ` ${v}` : ''}`, title: first(g, /^config\/name="(.+)"$/m), version: first(g, /^config\/version="(.+)"$/m) };
  }
  if (file(/\.yyp$/i)) return { ...out, engine: 'gamemaker', kind: 'GameMaker' };

  const manifest = MANIFESTS.find(([re]) => file(re));
  if (manifest) {
    out.kind = manifest[1];
    if (out.kind === 'Node') {
      try {
        const pkg = JSON.parse(await readText(path.join(dir, 'package.json')));
        if (typeof pkg.version === 'string') out.version = pkg.version;
        if (typeof pkg.productName === 'string') out.title = pkg.productName;
      } catch { /* not valid JSON: the folder still counts */ }
    }
  }
  if (has('.git') || has('.ops-project')) return out;
  return manifest ? { ...out, strong: false } : null;
}

/** Size, newest change and docs of a project's own files. */
async function walkSource(dir, engine, budget) {
  const skip = new Set([...GENERATED, ...(ENGINE_GENERATED[engine] || [])]);
  const out = { files: 0, bytes: 0, changedAt: 0, sourceChangedAt: 0, partial: false, docs: [] };
  const docs = [];
  const queue = [''];
  while (queue.length) {
    const rel = queue.shift();
    const files = [];
    for (const e of await readDir(path.join(dir, rel))) {
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && !skip.has(e.name.toLowerCase())) queue.push(rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile()) files.push(rel ? `${rel}/${e.name}` : e.name);
    }
    for (let i = 0; i < files.length; i += 32) {
      if (budget.files <= 0 || Date.now() > budget.until) { out.partial = true; queue.length = 0; break; }
      const part = files.slice(i, i + 32);
      budget.files -= part.length;
      const stats = await Promise.all(part.map((f) => fs.stat(path.join(dir, f)).catch(() => null)));
      stats.forEach((st, k) => {
        if (!st) return;
        const f = part[k];
        out.files += 1;
        out.bytes += st.size;
        if (NOISE.test(f)) return;
        out.changedAt = Math.max(out.changedAt, st.mtimeMs);
        if (DOC.test(f)) docs.push({ path: f, size: st.size, updatedAt: iso(st.mtimeMs) });
        else out.sourceChangedAt = Math.max(out.sourceChangedAt, st.mtimeMs);
      });
    }
  }
  const depth = (p) => p.split('/').length;
  docs.sort((a, b) => depth(a.path) - depth(b.path) || a.path.localeCompare(b.path));
  let left = MAX_DOCS_BYTES;
  for (const d of docs) {
    if (out.docs.length >= MAX_DOCS || d.size > MAX_DOC_BYTES || d.size > left) continue;
    left -= d.size;
    out.docs.push({ ...d, text: await readText(path.join(dir, d.path)) });
  }
  out.docsSkipped = docs.length - out.docs.length;
  return { ...out, changedAt: iso(out.changedAt), sourceChangedAt: iso(out.sourceChangedAt) };
}

/** A build that is a folder: its platform, size and newest file. */
async function folderBuild(dir, budget) {
  let platform = null;
  let bytes = 0;
  let newest = 0;
  let partial = false;
  const queue = [[dir, 0]];
  while (queue.length) {
    const [d, depth] = queue.shift();
    for (const e of await readDir(d)) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        // Playing a build writes saves and logs into it.
        if (!/^(saved|logs?)$/i.test(e.name)) queue.push([p, depth + 1]);
        continue;
      }
      if (!e.isFile()) continue;
      if (budget.files <= 0 || Date.now() > budget.until) { partial = true; queue.length = 0; break; }
      budget.files -= 1;
      if (!platform && depth <= 2) platform = PLATFORM.find(([, re]) => re.test(e.name))?.[0] || null;
      const st = await fs.stat(p).catch(() => null);
      if (!st) continue;
      bytes += st.size;
      newest = Math.max(newest, st.mtimeMs);
    }
  }
  return platform ? { platform, bytes, date: iso(newest), partial } : null;
}

async function findBuilds(dir, entries, budget) {
  const out = [];
  for (const b of entries) {
    if (!b.isDirectory() || !BUILD_DIRS.has(b.name.toLowerCase())) continue;
    const base = path.join(dir, b.name);
    const kids = await readDir(base);
    // A game exported straight into the folder: Game.exe next to Game_Data.
    if (kids.some((k) => k.isFile() && PLATFORM[1][1].test(k.name)) && kids.some((k) => k.isDirectory() && /_data$|^engine$/i.test(k.name))) {
      const r = await folderBuild(base, budget);
      if (r) out.push({ name: b.name, ...r });
      continue;
    }
    for (const k of kids.slice(0, 200)) {
      const name = `${b.name}/${k.name}`;
      if (k.isDirectory()) {
        const r = await folderBuild(path.join(base, k.name), budget);
        if (r) out.push({ name, ...r });
      } else {
        const platform = PLATFORM.find(([, re]) => re.test(k.name))?.[0];
        const st = platform && (await fs.stat(path.join(base, k.name)).catch(() => null));
        if (st) out.push({ name, platform, bytes: st.size, date: iso(st.mtimeMs), partial: false });
      }
    }
  }
  return out.sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 20);
}

async function gitInfo(dir, remotes) {
  const out = { branch: null, dirty: null, unpushed: null, commits: [], total: null, week: null, remotes };
  try {
    const status = await git(['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--ignore-submodules=all'], dir, 120_000);
    out.dirty = 0;
    for (const l of status.split('\n')) {
      if (l.startsWith('# branch.head ')) out.branch = l.slice(14);
      else if (l.startsWith('# branch.ab ')) out.unpushed = Number(/\+(\d+)/.exec(l)?.[1] || 0);
      else if (/^[12u?] /.test(l)) out.dirty += 1;
    }
    const log = await git(['log', '-n', '5', '--format=%h%x00%aI%x00%s'], dir).catch(() => ''); // no commits yet
    out.commits = log.split('\n').filter(Boolean).map((l) => {
      const [sha, date, message] = l.split('\0');
      return { sha, date, message: message.slice(0, 140) };
    });
    if (out.commits.length) {
      out.total = Number(await git(['rev-list', '--count', 'HEAD'], dir));
      out.week = Number(await git(['rev-list', '--count', `--since=${new Date(Date.now() - 7 * DAY).toISOString()}`, 'HEAD'], dir));
    }
  } catch (err) {
    out.error = err.code === 'ENOENT' ? 'git is not installed' : 'git could not read this repo';
  }
  return out;
}

async function describe(dir, entries, id, limits) {
  const budget = { files: limits.maxFiles, until: Date.now() + limits.maxMs };
  const gitDir = entries.some((e) => e.name === '.git' && e.isDirectory());
  const remotes = gitDir ? parseRemotes(await readText(path.join(dir, '.git', 'config'))) : [];
  const source = await walkSource(dir, id.engine, budget);
  return {
    name: path.basename(path.resolve(dir)),
    path: dir,
    kind: id.kind,
    engine: id.engine,
    title: id.title,
    version: id.version,
    git: gitDir ? await gitInfo(dir, remotes) : null,
    builds: await findBuilds(dir, entries, { files: limits.maxFiles, until: Date.now() + limits.maxMs }),
    ...source,
  };
}

/**
 * Finds and describes every project under `roots` that isn't a GitHub clone.
 * A root that can't be read comes back with ok: false, so the console keeps
 * what it knew (an unplugged drive is not a deleted project).
 */
export async function scanProjects(roots, { depth = 3, maxFiles = 200_000, maxMs = 120_000, log = null } = {}) {
  const projects = [];
  const seen = new Set();
  const report = [];

  async function visit(dir, level, root) {
    const entries = await readDir(dir);
    if (entries.some((e) => e.name === '.ops-ignore')) return;
    // A .git *file* is a worktree or submodule of something else.
    if (entries.some((e) => e.name === '.git' && e.isFile())) return;
    if (entries.some((e) => e.name === '.git' && e.isDirectory()) && onGitHub(parseRemotes(await readText(path.join(dir, '.git', 'config'))))) return;
    const id = await identify(dir, entries);
    if (id && (id.strong || level <= 1)) {
      const key = path.resolve(dir).toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      log?.(dir);
      projects.push({ root, ...(await describe(dir, entries, id, { maxFiles, maxMs })) });
      return;
    }
    if (level >= depth) return;
    for (const e of entries) {
      if (e.isDirectory() && !/^[.$]/.test(e.name) && !GENERATED.includes(e.name.toLowerCase()) && e.name !== 'System Volume Information') await visit(path.join(dir, e.name), level + 1, root);
    }
  }

  for (const root of roots) {
    const ok = await fs.readdir(root).then(() => true, () => false);
    report.push({ path: root, ok });
    if (ok) await visit(root, 0, root);
  }
  return { roots: report, projects };
}

// ---- command line -----------------------------------------------------------

async function settings() {
  const read = async (p) => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return {}; } };
  const own = await read(path.join(os.homedir(), '.ops-console.json'));
  const env = (await read(path.join(os.homedir(), '.claude', 'settings.json'))).env || {};
  return {
    url: String(process.env.OPS_URL || own.url || env.OPS_URL || '').replace(/\/$/, ''),
    token: process.env.OPS_BRIDGE_TOKEN || own.token || env.OPS_BRIDGE_TOKEN || '',
    roots: Array.isArray(own.projects) ? own.projects.filter((x) => typeof x === 'string') : [],
  };
}

async function main(argv) {
  const cfg = await settings();
  const dryRun = argv.includes('--dry-run');
  const at = argv.indexOf('--every');
  const every = at === -1 ? 0 : Number(argv[at + 1]);
  if (at !== -1 && !(every >= 1)) throw new Error('--every needs a number of minutes, 1 or more');
  const named = argv.filter((a, i) => !a.startsWith('--') && (at === -1 || i !== at + 1));
  // "C:" alone means the drive's current folder on Windows, not its root.
  const roots = (named.length ? named : cfg.roots).map((r) => path.resolve(/^[a-z]:$/i.test(r) ? `${r}\\` : r));
  if (!roots.length) throw new Error('name at least one folder, for example: node ops-projects.mjs C:\\code');
  if (!dryRun && (!cfg.url || !cfg.token)) throw new Error('no console address or token (set OPS_URL and OPS_BRIDGE_TOKEN, or ~/.ops-console.json)');

  const once = async () => {
    const scan = await scanProjects(roots);
    for (const r of scan.roots.filter((x) => !x.ok)) console.error(`can't read ${r.path}`);
    for (const p of scan.projects) {
      const bits = [p.kind, p.git ? (p.git.remotes.length ? 'git' : 'git, no remote') : 'no git', `${p.files} files`, `${p.docs.length} docs`, p.builds.length ? `${p.builds.length} builds` : ''];
      console.log(`${p.name}  (${bits.filter(Boolean).join(', ')})  ${p.path}`);
    }
    if (dryRun) return console.log(`${scan.projects.length} projects found. Nothing was sent.`);
    const res = await fetch(`${cfg.url}/api/bridge/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ machine: os.hostname(), ...scan }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`the console answered ${res.status}${body.error ? `: ${body.error}` : ''}${res.status === 404 ? ' (it may need updating to 0.16 or newer)' : ''}`);
    return console.log(`Reported ${scan.projects.length} projects. ${body.shown} show as local only.`);
  };

  if (!every) return once();
  for (;;) {
    await once().catch((err) => console.error(err.message)); // console down: try again next time
    await new Promise((r) => setTimeout(r, every * 60_000));
  }
}

// Only when run directly, not when the server imports the scan.
const self = fileURLToPath(import.meta.url);
let direct = false;
try { direct = Boolean(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === pathToFileURL(realpathSync(self)).href; } catch { /* not a file */ }
if (direct) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
