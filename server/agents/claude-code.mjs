// Claude Code writes one JSONL transcript per session under
// ~/.claude/projects/<encoded-project-path>/<session-id>.jsonl.
// Mount that folder read-only and set CLAUDE_DIR (or "dir" in agents.json).
import path from 'node:path';
import { scanActivity, dirExists, activityState } from './file-activity.mjs';
import { readTail } from '../feed/read.mjs';
import { parseClaudeJsonl } from '../feed/parse.mjs';

export function decodeProject(dirName) {
  // "-Users-me-code-mygame" -> "mygame"
  const parts = dirName.split('-').filter(Boolean);
  return parts[parts.length - 1] || dirName;
}

export function claudeCode(def) {
  const root = def.dir;
  const projectsRoot = async () =>
    (await dirExists(path.join(root, 'projects'))) ? path.join(root, 'projects') : root;
  return {
    // Stage 2: recent session files, each with a lazy, tail-bounded parser.
    async sessions({ sinceMs, tailBytes }) {
      if (!root || !(await dirExists(root))) return [];
      const files = await scanActivity(await projectsRoot(), { match: (f) => f.endsWith('.jsonl'), maxDepth: 2 });
      return files
        .filter((f) => f.mtime >= sinceMs)
        .map((f) => ({
          file: f.path,
          rel: f.rel,
          mtime: f.mtime,
          size: f.size,
          project: decodeProject(f.rel.split(path.sep)[0]),
          async parse() {
            const { text, truncated } = await readTail(f.path, tailBytes);
            return { ...parseClaudeJsonl(text), truncated };
          },
        }));
    },
    async status() {
      if (!root) return { state: 'unconfigured', summary: 'No folder: mount ~/.claude read-only at /agents/claude, or set CLAUDE_DIR' };
      if (!(await dirExists(root))) return { state: 'offline', summary: `Folder not found: ${root}` };
      const projectsDir = await projectsRoot();
      const files = await scanActivity(projectsDir, { match: (f) => f.endsWith('.jsonl'), maxDepth: 2 });
      const dayAgo = Date.now() - 86400_000;
      const recent = files.filter((f) => f.mtime > dayAgo);
      const projects = new Map();
      for (const f of recent) {
        const p = decodeProject(f.rel.split(path.sep)[0]);
        projects.set(p, (projects.get(p) || 0) + 1);
      }
      const latest = files[0]?.mtime;
      return {
        state: activityState(latest),
        lastActivity: latest ? new Date(latest).toISOString() : null,
        summary: `${recent.length} session${recent.length === 1 ? '' : 's'} active in 24h`,
        details: [
          { label: 'Sessions (all time)', value: files.length },
          { label: 'Projects (24h)', value: [...projects.keys()].slice(0, 6).join(', ') || 'none' },
        ],
      };
    },
  };
}
