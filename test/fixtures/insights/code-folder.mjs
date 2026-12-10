// Builds a code folder like the PC's: one clone with two remotes (GitHub and
// Forgejo stand-ins), unpushed commits, uncommitted files and two worktrees
// whose gitdir files hold Windows paths.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString();

export async function makeCodeFolder() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ops-code-'));
  const code = path.join(root, 'code');
  const remotes = path.join(root, 'remotes');
  await fs.mkdir(code);
  await fs.mkdir(remotes);
  // Two bare "forges" for one project.
  sh(remotes, 'init', '-q', '--bare', '-b', 'main', 'gh.git');
  sh(remotes, 'init', '-q', '--bare', '-b', 'main', 'fj.git');
  const app = path.join(code, 'app');
  sh(code, 'init', '-q', '-b', 'main', 'app');
  await fs.writeFile(path.join(app, 'a.txt'), 'one\n');
  await fs.mkdir(path.join(app, 'assets'));
  await fs.writeFile(path.join(app, 'assets', 'big.bin'), Buffer.alloc(200_000, 1));
  sh(app, 'add', '.');
  sh(app, 'commit', '-qm', 'one');
  sh(app, 'remote', 'add', 'origin', path.join(remotes, 'gh.git'));
  sh(app, 'remote', 'add', 'forgejo', path.join(remotes, 'fj.git'));
  sh(app, 'push', '-q', 'origin', 'main');
  sh(app, 'push', '-q', 'forgejo', 'main');
  sh(app, 'branch', '-u', 'origin/main');
  await fs.writeFile(path.join(app, 'b.txt'), 'two\n');
  sh(app, 'add', '.');
  sh(app, 'commit', '-qm', 'two');
  sh(app, 'push', '-q', 'forgejo', 'main'); // forgejo ahead of origin
  sh(app, 'checkout', '-q', '-b', 'wip');
  await fs.writeFile(path.join(app, 'c.txt'), 'three\n');
  sh(app, 'add', '.');
  sh(app, 'commit', '-qm', 'three');
  sh(app, 'checkout', '-q', 'main');
  // Worktrees: one merged (stale), one with unmerged work.
  sh(app, 'worktree', 'add', '-q', '.claude/worktrees/done', '-b', 'done');
  sh(app, 'worktree', 'add', '-q', '.claude/worktrees/feature', 'wip');
  await fs.writeFile(path.join(app, '.claude', 'worktrees', 'feature', 'blob.bin'), Buffer.alloc(100_000, 2));
  // Uncommitted work.
  await fs.writeFile(path.join(app, 'a.txt'), 'changed\n');
  await fs.writeFile(path.join(app, 'new.txt'), 'new\n');
  // Worktree gitdir paths as written on the PC (Windows paths).
  for (const name of ['done', 'feature']) {
    await fs.writeFile(path.join(app, '.git', 'worktrees', name, 'gitdir'), `C:/Users/me/code/app/.claude/worktrees/${name}/.git\n`);
  }
  return { root, code, app };
}

