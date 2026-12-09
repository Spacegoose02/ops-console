// Gemini CLI (and tools built on it, such as Antigravity) keep per-project
// session data under ~/.gemini/tmp/<project-hash>/. Mount ~/.gemini
// read-only and set GEMINI_DIR (or "dir" in agents.json).
import path from 'node:path';
import { scanActivity, dirExists, activityState } from './file-activity.mjs';

export function geminiCli(def) {
  const root = def.dir;
  return {
    async status() {
      if (!root) return { state: 'unconfigured', summary: 'Set GEMINI_DIR to a read-only mount of ~/.gemini' };
      if (!(await dirExists(root))) return { state: 'offline', summary: `Folder not found: ${root}` };
      const tmp = (await dirExists(path.join(root, 'tmp'))) ? path.join(root, 'tmp') : root;
      const files = await scanActivity(tmp, { match: (f) => /\.(json|jsonl)$/.test(f), maxDepth: 4 });
      const dayAgo = Date.now() - 86400_000;
      const recent = files.filter((f) => f.mtime > dayAgo);
      const projects = new Set(recent.map((f) => f.rel.split(path.sep)[0]));
      const latest = files[0]?.mtime;
      return {
        state: activityState(latest),
        lastActivity: latest ? new Date(latest).toISOString() : null,
        summary: `${projects.size} project${projects.size === 1 ? '' : 's'} active in 24h`,
        details: [{ label: 'Session files', value: files.length }],
      };
    },
  };
}
