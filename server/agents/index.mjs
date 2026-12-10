// Pluggable agent adapters. Each adapter type is a factory that takes its
// settings and returns { id, name, kind, status() }. status() resolves to:
//   { state: 'active'|'idle'|'offline'|'unconfigured'|'error',
//     lastActivity?: ISO string, summary: string, details?: [{label, value}] }
//
// Adding a provider (Codex, a local LLM server, ...) means adding one file
// here and one entry in AGENT_TYPES. Later stages extend the contract with
// optional feed() (stage 2: session transcripts) and quota() methods.
import fs from 'node:fs/promises';
import path from 'node:path';
import { claudeCode } from './claude-code.mjs';
import { geminiCli } from './gemini-cli.mjs';
import { antigravity, findAntigravityDb } from './antigravity.mjs';
import { ollama } from './ollama.mjs';
import { openaiCompatible } from './openai-compatible.mjs';

export const AGENT_TYPES = {
  'claude-code': claudeCode,
  'gemini-cli': geminiCli,
  antigravity,
  ollama,
  'openai-compatible': openaiCompatible,
};

const isDir = (p) => fs.stat(p).then((s) => s.isDirectory(), () => false);

// The env var wins; else the conventional mount point if it exists; else ''.
export async function resolveAgentDir(explicit, fallback) {
  if (explicit) return explicit;
  if (fallback && (await isDir(fallback))) return fallback;
  return '';
}

// agents.json in the data folder wins; otherwise build a default list from
// the CLAUDE_DIR / GEMINI_DIR / OLLAMA_URL env vars.
export async function loadAgentDefinitions(cfg) {
  try {
    const raw = JSON.parse(await fs.readFile(cfg.configFile, 'utf8'));
    if (Array.isArray(raw)) return raw;
    if (Array.isArray(raw.agents)) return raw.agents;
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[agents] could not read ${cfg.configFile}: ${err.message}`);
  }
  // ~/.gemini can hold Gemini CLI sessions (tmp/), Antigravity's index
  // (antigravity/), or both. Show a card for each one that is there.
  const geminiDir = await resolveAgentDir(cfg.geminiDir, cfg.geminiDefaultDir);
  const hasAntigravity = Boolean(await findAntigravityDb(geminiDir));
  const hasGeminiCli = geminiDir ? await isDir(path.join(geminiDir, 'tmp')) : false;
  return [
    { id: 'claude', type: 'claude-code', name: 'Claude Code', dir: await resolveAgentDir(cfg.claudeDir, cfg.claudeDefaultDir) },
    ...(hasGeminiCli || !hasAntigravity ? [{ id: 'gemini', type: 'gemini-cli', name: 'Gemini', dir: geminiDir }] : []),
    ...(hasAntigravity ? [{ id: 'antigravity', type: 'antigravity', name: 'Antigravity', dir: geminiDir }] : []),
    ...(cfg.ollamaUrl ? [{ id: 'ollama', type: 'ollama', name: 'Local LLM (Ollama)', url: cfg.ollamaUrl }] : []),
  ];
}

export function createAgentsCollector(config) {
  const cfg = config.agents;
  return {
    id: 'agents',
    intervalSeconds: cfg.refreshSeconds,
    async run() {
      const defs = await loadAgentDefinitions(cfg);
      const agents = await Promise.all(
        defs
          .filter((d) => d.enabled !== false)
          .map(async (def) => {
            const factory = AGENT_TYPES[def.type];
            const base = { id: def.id || def.type, name: def.name || def.type, kind: def.type };
            if (!factory) return { ...base, state: 'error', summary: `Unknown adapter type "${def.type}"` };
            try {
              return { ...base, ...(await factory(def).status()) };
            } catch (err) {
              return { ...base, state: 'error', summary: err.message };
            }
          }),
      );
      return { agents, types: Object.keys(AGENT_TYPES) };
    },
  };
}
