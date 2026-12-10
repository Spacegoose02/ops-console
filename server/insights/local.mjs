// Local working copies: the code folder from the PC, mounted read-only (for
// example an SMB share at /code). For each git clone: uncommitted and
// untracked files, branches ahead/behind their upstream, unpushed branches,
// how each remote (GitHub, Forgejo...) compares to the local default branch,
// worktrees with age and size, and real on-disk size by folder. Also builds
// the "largest disk offenders" list from clones, agent logs and any extra
// DISK_SCAN_PATHS.
//
// Everything is read-only: git runs with --no-optional-locks so it never
// writes the index, and nothing is fetched. Ahead/behind is as of the PC's
// last fetch (shown as "fetched ... ago").
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { du, duChildren, Budget } from './du.mjs';

const DAY = 86400_000;
const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', 'target', 'build', 'dist', 'Library', '.gradle', 'obj', 'bin']);

// Settings that make a Windows checkout read cleanly from Linux: CRLF files
// and SMB permission bits shouldn't show as modified.
const GIT_FLAGS = [
  '-c', 'safe.directory=*',
  '-c', 'core.filemode=false',
  '-c', 'core.autocrlf=true',
  '-c', 'core.checkStat=minimal',
  '-c', 'core.trustctime=false',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '--no-optional-locks',
];

export function git(args, { cwd, env = {}, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', [...GIT_FLAGS, ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...env },
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        err.message = err.killed ? `timed out after ${Math.round(timeoutMs / 1000)}s` : (stderr || err.message).trim().split('\n').pop();
        return reject(err);
      }
      resolve(stdout);
    });
  });
}

// `git status --porcelain=v2 --branch` -> counts.
export function parseStatus(text) {
  const out = { branch: null, upstream: null, ahead: 0, behind: 0, staged: 0, modified: 0, untracked: 0, conflicts: 0, files: [] };
  for (const line of text.split('\n')) {
    if (line.startsWith('# branch.head ')) out.branch = line.slice(14);
    else if (line.startsWith('# branch.upstream ')) out.upstream = line.slice(18);
    else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) [out.ahead, out.behind] = [Number(m[1]), Number(m[2])];
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const xy = line.slice(2, 4);
      if (xy[0] !== '.') out.staged += 1;
      if (xy[1] !== '.') out.modified += 1;
      if (out.files.length < 20) out.files.push(line.split(' ').slice(line.startsWith('2 ') ? 9 : 8).join(' ').split('\t')[0]);
    } else if (line.startsWith('u ')) out.conflicts += 1;
    else if (line.startsWith('? ')) {
      out.untracked += 1;
      if (out.files.length < 20) out.files.push(`${line.slice(2)} (new)`);
    }
  }
  out.dirty = out.staged + out.modified + out.untracked + out.conflicts;
  return out;
}

// `for-each-ref refs/heads` with NUL-separated fields.
export function parseBranches(text) {
  return text.split('\n').filter(Boolean).map((l) => {
    const [name, upstream, track, date, sha] = l.split('\0');
    const ahead = Number(/ahead (\d+)/.exec(track)?.[1] || 0);
    const behind = Number(/behind (\d+)/.exec(track)?.[1] || 0);
    return { name, upstream: upstream || null, gone: /gone/.test(track), ahead, behind, date: date ? new Date(Number(date) * 1000).toISOString() : null, sha };
  });
}

// "git@github.com:me/x.git", "https://git.lan/me/x" -> {host, repo:"me/x"}
export function parseRemoteUrl(url) {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[/:](.+?)(?:\.git)?\/?$/i.exec(String(url || '').trim());
  return m ? { host: m[1].toLowerCase(), repo: m[2].replace(/^\/+/, '') } : { host: null, repo: null };
}

// A worktree's gitdir file holds a path on the PC (C:/code/x/.claude/...).
// Map it into the container by finding the longest tail that exists here.
export async function mapHostPath(hostPath, roots) {
  const segs = String(hostPath).replace(/\\/g, '/').replace(/^[A-Za-z]:/, '').split('/').filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    for (const root of roots) {
      const p = path.join(root, ...segs.slice(i));
      try {
        await fs.access(p);
        return p;
      } catch { /* keep trimming */ }
    }
  }
  return null;
}

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}
const mtime = async (p) => { try { return (await fs.stat(p)).mtimeMs; } catch { return null; } };

// Finds clones up to `depth` folders below root. A folder with a .git
// *directory* is a clone (a .git *file* is a worktree or submodule).
export async function findClones(root, depth = 3) {
  const out = [];
  async function walk(dir, d) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.name === '.git' && e.isDirectory())) { out.push(dir); return; }
    if (d >= depth) return;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), d + 1);
    }
  }
  await walk(root, 0);
  return out.sort();
}

export function createLocal(config, store, { getRepos = () => [], log = console } = {}) {
  const cfg = config.local;
  const sizeCache = new Map(); // path -> {at, result}
  let force = false;

  async function sized(p, opts) {
    const hit = sizeCache.get(p);
    if (!force && hit && Date.now() - hit.at < cfg.sizeCacheHours * 3600_000) return hit.result;
    const result = await du(p, opts);
    if (!result.partial) sizeCache.set(p, { at: Date.now(), result });
    return result;
  }

  async function worktrees(clone, defaultRef, budget) {
    const metaDir = path.join(clone, '.git', 'worktrees');
    let names;
    try { names = await fs.readdir(metaDir); } catch { return []; }
    const out = [];
    for (const name of names) {
      const meta = path.join(metaDir, name);
      const gitdir = (await fs.readFile(path.join(meta, 'gitdir'), 'utf8').catch(() => '')).trim();
      const head = (await fs.readFile(path.join(meta, 'HEAD'), 'utf8').catch(() => '')).trim();
      const branch = head.startsWith('ref: refs/heads/') ? head.slice(16) : null;
      const locked = await exists(path.join(meta, 'locked'));
      const touched = Math.max(await mtime(path.join(meta, 'index')) || 0, await mtime(path.join(meta, 'HEAD')) || 0) || null;
      const dir = gitdir ? await mapHostPath(path.dirname(gitdir.replace(/\\/g, '/')), [clone, cfg.dir]) : null;
      let merged = null;
      if (defaultRef) {
        const sha = branch ? `refs/heads/${branch}` : head;
        try {
          await git(['merge-base', '--is-ancestor', sha, defaultRef], { cwd: clone, timeoutMs: 15_000 });
          merged = true;
        } catch (err) {
          merged = err.code === 1 ? false : null;
        }
      }
      const size = dir ? await sized(dir, { budget }) : null;
      const ageDays = touched ? (Date.now() - touched) / DAY : null;
      out.push({
        name,
        branch,
        detached: !branch,
        locked,
        path: dir ? path.relative(clone, dir) || '.' : null,
        missing: !dir,
        lastUsed: touched ? new Date(touched).toISOString() : null,
        bytes: size?.bytes ?? null,
        partial: Boolean(size?.partial),
        merged,
        stale: !locked && (merged === true || !dir || (ageDays != null && ageDays > cfg.worktreeStaleDays)),
      });
    }
    return out.sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
  }

  async function clone(dir, byRemote, budget) {
    const rel = path.relative(cfg.dir, dir) || path.basename(dir);
    const out = { name: path.basename(dir), path: rel, errors: [] };
    const run = (args, timeoutMs) => git(args, { cwd: dir, timeoutMs });
    try {
      out.status = parseStatus(await run(['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--ignore-submodules=all'], cfg.statusTimeoutMs));
    } catch (err) {
      out.errors.push(`status: ${err.message}`);
    }
    try {
      out.branches = parseBranches(await run(['for-each-ref', 'refs/heads', '--format=%(refname:short)%00%(upstream:short)%00%(upstream:track)%00%(committerdate:unix)%00%(objectname:short)'], 30_000));
    } catch (err) {
      out.errors.push(`branches: ${err.message}`);
      out.branches = [];
    }
    out.unpushed = out.branches.filter((b) => b.ahead > 0 || !b.upstream || b.gone).map((b) => ({ name: b.name, ahead: b.ahead, noUpstream: !b.upstream, gone: b.gone }));
    out.behindBranches = out.branches.filter((b) => b.behind > 0).map((b) => ({ name: b.name, behind: b.behind }));
    out.lastFetch = await mtime(path.join(dir, '.git', 'FETCH_HEAD')).then((t) => (t ? new Date(t).toISOString() : null));

    // Remotes: which forge each is, and how its default branch compares.
    let defaultBranch = null;
    try {
      const head = (await run(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], 10_000).catch(() => '')).trim();
      defaultBranch = head ? head.replace(/^origin\//, '') : (out.branches.find((b) => ['main', 'master'].includes(b.name))?.name || null);
      const urls = await run(['remote', '-v'], 10_000);
      const remotes = new Map();
      for (const l of urls.split('\n')) {
        const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(l);
        if (m) remotes.set(m[1], { name: m[1], ...parseRemoteUrl(m[2]) });
      }
      out.remotes = [];
      for (const r of remotes.values()) {
        const ref = `refs/remotes/${r.name}/${defaultBranch}`;
        const item = { name: r.name, host: r.host, repo: r.repo, forge: /github\.com$/.test(r.host || '') ? 'github' : 'other' };
        if (defaultBranch) {
          try {
            const [l, rr] = (await run(['rev-list', '--left-right', '--count', `${defaultBranch}...${ref}`], 20_000)).trim().split(/\s+/).map(Number);
            item.localAhead = l; // local default branch commits the remote lacks
            item.localBehind = rr;
            item.sha = (await run(['rev-parse', ref], 10_000)).trim();
          } catch { item.unknown = true; }
        }
        // Does the PC have the newest commit GitHub knows about?
        const gh = byRemote.get(`${r.host}/${r.repo}`.toLowerCase());
        if (gh) {
          out.github = gh.fullName;
          if (gh.headSha && item.sha !== gh.headSha) {
            const have = await run(['cat-file', '-e', `${gh.headSha}^{commit}`], 10_000).then(() => true, () => false);
            item.notFetched = !have;
          }
        }
        out.remotes.push(item);
      }
      // Mirrors (e.g. GitHub and Forgejo) that disagree.
      const withSha = out.remotes.filter((r) => r.sha);
      out.remotesInSync = withSha.length < 2 || withSha.every((r) => r.sha === withSha[0].sha);
    } catch (err) {
      out.errors.push(`remotes: ${err.message}`);
    }
    out.defaultBranch = defaultBranch;

    const defaultRef = defaultBranch ? `refs/heads/${defaultBranch}` : null;
    out.worktrees = await worktrees(dir, defaultRef, budget);

    // On-disk size: .git and each top-level folder, worktrees measured apart.
    const wtPaths = new Set(out.worktrees.filter((w) => w.path && w.path !== '.').map((w) => path.join(dir, w.path)));
    const gitDir = await sized(path.join(dir, '.git'), { budget });
    const children = force || !sizeCache.has(`${dir}#children`) || Date.now() - sizeCache.get(`${dir}#children`).at > cfg.sizeCacheHours * 3600_000
      ? await duChildren(dir, { budget, exclude: new Set([path.join(dir, '.git'), ...wtPaths]) })
      : sizeCache.get(`${dir}#children`).result;
    if (!children.children.some((c) => c.partial)) sizeCache.set(`${dir}#children`, { at: Date.now(), result: children });
    const worktreeBytes = out.worktrees.reduce((a, w) => a + (w.bytes || 0), 0);
    out.disk = {
      total: gitDir.bytes + worktreeBytes + children.children.reduce((a, c) => a + c.bytes, 0),
      git: gitDir.bytes,
      worktrees: worktreeBytes,
      folders: children.children.slice(0, 12).map((c) => ({ name: c.name, bytes: c.bytes, files: c.files, partial: c.partial })),
      partial: gitDir.partial || children.children.some((c) => c.partial) || out.worktrees.some((w) => w.partial),
    };
    return out;
  }

  // Agent logs and other big folders that aren't clones.
  async function extraPaths(budget) {
    const list = [];
    const agentDirs = [
      ['Claude session logs', config.agents.claudeDir || config.agents.claudeDefaultDir, 'projects'],
      ['Gemini / Antigravity data', config.agents.geminiDir || config.agents.geminiDefaultDir, ''],
    ];
    for (const [label, root, sub] of agentDirs) {
      if (!root) continue;
      const p = sub ? path.join(root, sub) : root;
      if (await exists(p)) list.push({ label, path: p });
    }
    for (const x of cfg.scanPaths) {
      if (x.path.endsWith('/*')) {
        const parent = x.path.slice(0, -2);
        const kids = await fs.readdir(parent, { withFileTypes: true }).catch(() => []);
        for (const k of kids) if (k.isDirectory()) list.push({ label: `${x.label}: ${k.name}`, path: path.join(parent, k.name) });
      } else list.push(x);
    }
    const out = [];
    for (const x of list) {
      const r = await sized(x.path, { budget });
      out.push({ label: x.label, path: x.path, bytes: r.bytes, files: r.files, partial: r.partial, error: r.error });
    }
    return out;
  }

  async function run() {
    const configured = cfg.dir && (await exists(cfg.dir));
    const budget = new Budget({ maxEntries: cfg.maxEntries, maxMs: cfg.maxMinutes * 60_000 });
    const byRemote = new Map((getRepos() || []).map((r) => [`github.com/${r.fullName}`.toLowerCase(), r]));
    const clones = [];
    if (configured) {
      for (const dir of await findClones(cfg.dir, cfg.depth)) {
        try {
          clones.push(await clone(dir, byRemote, budget));
        } catch (err) {
          log.warn?.(`[local] ${dir}: ${err.message}`);
          clones.push({ name: path.basename(dir), path: path.relative(cfg.dir, dir), errors: [err.message] });
        }
      }
    }
    const extra = await extraPaths(budget);
    force = false;

    // Largest offenders across everything measured.
    const offenders = [...extra];
    for (const c of clones) {
      if (!c.disk) continue;
      if (c.disk.worktrees) offenders.push({ label: `${c.name} worktrees`, path: `${c.path}/.claude/worktrees`, bytes: c.disk.worktrees, count: c.worktrees.length });
      offenders.push({ label: `${c.name} .git history`, path: `${c.path}/.git`, bytes: c.disk.git });
      for (const f of c.disk.folders.filter((x) => x.name.endsWith('/')).slice(0, 3)) offenders.push({ label: `${c.name}/${f.name}`, path: `${c.path}/${f.name}`, bytes: f.bytes, partial: f.partial });
    }
    offenders.sort((a, b) => (b.bytes || 0) - (a.bytes || 0));

    return {
      configured: Boolean(configured),
      dir: cfg.dir,
      message: configured ? null : `Mount your code folder read-only at ${cfg.dir || '/code'} to see local clones (see README)`,
      clones,
      offenders: offenders.slice(0, 15),
      partial: budget.spent,
      totals: {
        clones: clones.length,
        dirty: clones.filter((c) => c.status?.dirty).length,
        unpushed: clones.reduce((a, c) => a + (c.unpushed?.length || 0), 0),
        worktrees: clones.reduce((a, c) => a + (c.worktrees?.length || 0), 0),
        staleWorktrees: clones.reduce((a, c) => a + (c.worktrees?.filter((w) => w.stale).length || 0), 0),
        worktreeBytes: clones.reduce((a, c) => a + (c.disk?.worktrees || 0), 0),
        outOfSync: clones.filter((c) => c.remotesInSync === false).length,
      },
    };
  }

  // Compact view for /api/state; /api/local has everything.
  function summarize(data) {
    if (!data) return data;
    return {
      configured: data.configured,
      dir: data.dir,
      message: data.message,
      totals: data.totals,
      offenders: data.offenders,
      partial: data.partial,
      clones: (data.clones || []).map((c) => ({
        name: c.name,
        path: c.path,
        github: c.github || null,
        dirty: c.status?.dirty || 0,
        branch: c.status?.branch || null,
        ahead: c.status?.ahead || 0,
        behind: c.status?.behind || 0,
        unpushed: c.unpushed?.length || 0,
        worktrees: c.worktrees?.length || 0,
        staleWorktrees: c.worktrees?.filter((w) => w.stale).length || 0,
        bytes: c.disk?.total ?? null,
        remotesInSync: c.remotesInSync ?? null,
        notFetched: (c.remotes || []).some((r) => r.notFetched),
        errors: c.errors?.length || 0,
      })),
    };
  }

  return {
    recalc() { force = true; },
    collector: { id: 'local', intervalSeconds: cfg.refreshSeconds, run, summarize },
  };
}
