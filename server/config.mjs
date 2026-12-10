// All configuration comes from environment variables so the container can be
// configured from docker-compose, the Unraid template, or a .env file.
import path from 'node:path';

const env = process.env;

const int = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : d;
};
const bool = (v, d) => (v == null || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const list = (v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

// "Array=/host/mnt/user,Cache=/host/mnt/cache" -> [{label, path}]
export function parseLabeledPaths(v) {
  return list(v).map((entry) => {
    const i = entry.indexOf('=');
    if (i === -1) return { label: entry, path: entry };
    return { label: entry.slice(0, i).trim(), path: entry.slice(i + 1).trim() };
  });
}

export function loadConfig() {
  const dataDir = path.resolve(env.DATA_DIR || './data');
  return {
    host: env.HOST || '0.0.0.0',
    port: int(env.PORT, 4173),
    dataDir,
    title: env.CONSOLE_TITLE || 'Operations Console',

    // Auth: Cloudflare Access is the recommended front door. OPS_PASSWORD adds
    // an optional second layer inside the app.
    password: env.OPS_PASSWORD || '',
    sessionSecret: env.SESSION_SECRET || '',
    sessionDays: int(env.SESSION_DAYS, 30),
    trustProxy: bool(env.TRUST_PROXY, true),

    github: {
      token: env.GITHUB_TOKEN || '',
      apiUrl: (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, ''),
      // Which repos /user/repos returns: owner, collaborator, organization_member
      affiliation: env.GITHUB_AFFILIATION || 'owner',
      includeForks: bool(env.GITHUB_INCLUDE_FORKS, true),
      includeArchived: bool(env.GITHUB_INCLUDE_ARCHIVED, false),
      exclude: list(env.GITHUB_EXCLUDE), // "owner/name" or "owner/prefix*"
      refreshSeconds: Math.max(60, int(env.GITHUB_REFRESH_SECONDS, 300)),
      branchCompareLimit: int(env.GITHUB_BRANCH_COMPARE_LIMIT, 15),
      concurrency: Math.max(1, int(env.GITHUB_CONCURRENCY, 4)),
    },

    system: {
      disks: parseLabeledPaths(env.DISK_PATHS || 'Data=/data'),
      refreshSeconds: Math.max(10, int(env.SYSTEM_REFRESH_SECONDS, 30)),
      diskWarnPercent: int(env.DISK_WARN_PERCENT, 85),
      diskCritPercent: int(env.DISK_CRIT_PERCENT, 95),
    },

    agents: {
      configFile: env.AGENTS_CONFIG || path.join(dataDir, 'agents.json'),
      claudeDir: (env.CLAUDE_DIR || '').trim(),
      geminiDir: (env.GEMINI_DIR || '').trim(),
      // Used when CLAUDE_DIR / GEMINI_DIR are empty but the folder is mounted
      // at the conventional path (docker-compose and the Unraid template use these).
      claudeDefaultDir: env.CLAUDE_DEFAULT_DIR ?? '/agents/claude',
      geminiDefaultDir: env.GEMINI_DEFAULT_DIR ?? '/agents/gemini',
      ollamaUrl: env.OLLAMA_URL || '',
      refreshSeconds: Math.max(15, int(env.AGENTS_REFRESH_SECONDS, 60)),
    },

    // Stage 3. BRIDGE_TOKEN turns on /api/bridge/* for the Claude Code hook
    // (bridge/ops-hook.mjs). Empty = bridge off; Calls is then triage only.
    bridge: {
      token: (env.BRIDGE_TOKEN || '').trim(),
    },
    calls: { keepDays: int(env.CALLS_KEEP_DAYS, 14) },
    docket: { keepDays: int(env.DOCKET_KEEP_DAYS, 30) },

    // Stage 4: Web Push. Keys are generated into /data/vapid.json on first
    // start; set both VAPID_* vars only to reuse keys from elsewhere.
    notify: {
      vapidPublicKey: (env.VAPID_PUBLIC_KEY || '').trim(),
      vapidPrivateKey: (env.VAPID_PRIVATE_KEY || '').trim(),
      vapidSubject: (env.VAPID_SUBJECT || '').trim(),
      // First-run defaults; both can be changed in the Digest tab.
      timezone: (env.NOTIFY_TZ || env.TZ || '').trim() || 'America/New_York',
      digestTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(env.DIGEST_TIME || '') ? env.DIGEST_TIME : '08:00',
    },

    // End-of-session summaries. Point SUMMARY_LLM_URL at Ollama
    // (http://host:11434) or any OpenAI-compatible server (http://host:1234/v1)
    // and set SUMMARY_LLM_MODEL. Empty = heuristic summaries only. If only the
    // model is set, OLLAMA_URL is used.
    summary: {
      url: (env.SUMMARY_LLM_URL || (env.SUMMARY_LLM_MODEL ? env.OLLAMA_URL : '') || '').trim(),
      model: (env.SUMMARY_LLM_MODEL || '').trim(),
      api: (env.SUMMARY_LLM_API || 'auto').trim().toLowerCase(),
      apiKey: (env.SUMMARY_LLM_KEY || '').trim(),
      timeoutSeconds: Math.max(10, int(env.SUMMARY_TIMEOUT_SECONDS, 120)),
      maxInputChars: Math.max(2000, int(env.SUMMARY_MAX_INPUT_CHARS, 12000)),
      backfillHours: int(env.SUMMARY_BACKFILL_HOURS, 24),
      keepDays: int(env.SUMMARY_KEEP_DAYS, 14),
    },

    feed: {
      windowHours: int(env.FEED_WINDOW_HOURS, 48),
      tailBytes: int(env.FEED_TAIL_KB, 1024) * 1024,
      maxSessions: int(env.FEED_MAX_SESSIONS, 40),
      maxEntriesPerSession: int(env.FEED_MAX_ENTRIES, 200),
      refreshSeconds: Math.max(10, int(env.FEED_REFRESH_SECONDS, 30)),
    },
  };
}
