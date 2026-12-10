// Gemini CLI (and tools built on it, such as Antigravity) keep per-project
// session data under ~/.gemini/tmp/<project-hash>/. Mount ~/.gemini
// read-only and set GEMINI_DIR (or "dir" in agents.json).
import path from 'node:path';
import fs from 'node:fs/promises';
import { scanActivity, dirExists, activityState } from './file-activity.mjs';
import { parseGeminiSession } from '../feed/parse.mjs';

export function geminiCli(def) {
  const root = def.dir;
  // Gemini's project folders are hashes of the project path; agents.json can
  // map them to names: "projects": { "<hash>": "my-game" }.
  const names = def.projects || {};
  return {
    // Stage 2: chat sessions under tmp/<hash>/chats/*.json. These are single
    // JSON documents, so a file larger than the cap is skipped, not tailed.
    async sessions({ sinceMs, tailBytes }) {
      if (!root || !(await dirExists(root))) return [];
      const tmp = (await dirExists(path.join(root, 'tmp'))) ? path.join(root, 'tmp') : root;
      const files = await scanActivity(tmp, { match: (f) => f.includes(`${path.sep}chats${path.sep}`) && f.endsWith('.json'), maxDepth: 3 });
      return files
        .filter((f) => f.mtime >= sinceMs)
        .map((f) => {
          const hash = f.rel.split(path.sep)[0];
          return {
            file: f.path,
            rel: f.rel,
            mtime: f.mtime,
            size: f.size,
            project: names[hash] || hash.slice(0, 8),
            async parse() {
              if (f.size > tailBytes * 4) return { meta: {}, events: [], truncated: true, skipped: 'file too large' };
              return { ...parseGeminiSession(JSON.parse(await fs.readFile(f.path, 'utf8'))), truncated: false };
            },
          };
        });
    },
    async status() {
      if (!root) return { state: 'unconfigured', summary: 'No folder: mount ~/.gemini read-only at /agents/gemini, or set GEMINI_DIR' };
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
