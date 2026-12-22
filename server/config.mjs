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

// "Appdata=/backups/appdata|48" -> [{label, path, maxAgeHours: 48}]
export function parseBackupPaths(v) {
  return parseLabeledPaths(v).map(({ label, path: p }) => {
    const m = p.match(/^(.*?)\|(\d+)\s*h?$/i);
    const clean = (s) => s.replace(/\|.*$/, '').trim();
    return m ? { label: clean(label), path: m[1].trim(), maxAgeHours: Number(m[2]) } : { label, path: p };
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
    // Only these proxy addresses may set the client IP headers. Empty = any.
    trustedProxies: list(env.TRUSTED_PROXIES),
    // Host names the console answers to ("ops.example.com,192.168.1.10"). Empty = any.
    allowedHosts: list(env.ALLOWED_HOSTS).map((h) => h.toLowerCase()),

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

    // Forgejo (or Gitea) copies of the GitHub repos, for the Sync view.
    forgejo: {
      url: (env.FORGEJO_URL || '').trim().replace(/\/+$/, ''),
      token: (env.FORGEJO_TOKEN || '').trim(),
    },
    // GitHub is the source of truth; Forgejo copies are pull mirrors of it.
    sync: {
      // github-to-forgejo (default) or off (compare and alert only). The
      // Sync tab can change it; the saved choice wins over this.
      direction: (env.SYNC_DIRECTION || 'github-to-forgejo').trim().toLowerCase(),
      auto: bool(env.SYNC_AUTO, true), // ask a mirror to fetch when it falls behind
      refreshSeconds: Math.max(60, int(env.SYNC_REFRESH_SECONDS, 300)),
      graceMinutes: Math.max(0, int(env.SYNC_GRACE_MINUTES, 60)),
      branchLimit: Math.max(1, int(env.SYNC_BRANCH_LIMIT, 30)),
      map: list(env.FORGEJO_MAP), // "ghOwner/name=fjOwner/name" when names differ
      mirrorOwner: (env.FORGEJO_MIRROR_OWNER || '').trim(), // default: the token's user
      mirrorInterval: (env.FORGEJO_MIRROR_INTERVAL || '1h0m0s').trim(),
      // Token Forgejo uses to clone private GitHub repos. Default GITHUB_TOKEN
      // (read-only is enough).
      cloneToken: (env.FORGEJO_CLONE_TOKEN || '').trim(),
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
    // Agent Inboxes: tasks sent from the console. Finished tasks are
    // forgotten after INBOX_KEEP_DAYS (they stay in Handoffs).
    inbox: { keepDays: int(env.INBOX_KEEP_DAYS, 30) },
    // Handoffs & Reviews: dated end-of-session summaries per agent.
    handoffs: { keepDays: int(env.HANDOFF_KEEP_DAYS, 90) },
    // Watchers bar: when pending / owed / held counts turn overdue.
    watchers: {
      pendingMinutes: Math.max(1, int(env.WATCH_PENDING_OVERDUE_MINUTES, 30)),
      owedMinutes: Math.max(1, int(env.WATCH_OWED_OVERDUE_MINUTES, 120)),
      heldMinutes: Math.max(1, int(env.WATCH_HELD_OVERDUE_MINUTES, 30)),
      // An Inbox task whose session went silent this long ago is flagged.
      stuckMinutes: Math.max(5, int(env.WATCH_STUCK_MINUTES, 20)),
    },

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

    // Usage meter. Claude Max limits are not published as token counts, so
    // the meter is an estimate from transcript usage fields, calibrated by
    // exact percentages that bridge/ops-statusline.mjs reports when installed.
    usage: {
      refreshSeconds: Math.max(30, int(env.USAGE_REFRESH_SECONDS, 120)),
      // Optional fixed budgets in weighted tokens (see README). 0 = calibrate
      // from the status line reports instead.
      fiveHourBudget: int(env.CLAUDE_5H_BUDGET, 0),
      weeklyBudget: int(env.CLAUDE_WEEKLY_BUDGET, 0),
      warnPercent: int(env.USAGE_WARN_PERCENT, 80),
    },

    // Container and backup health.
    health: {
      // unix:///var/run/docker.sock (read-only mount) or
      // tcp://docker-socket-proxy:2375. Empty = container list off.
      dockerHost: (env.DOCKER_HOST ?? '').trim(),
      watch: list(env.DOCKER_WATCH), // always expected to be running
      ignore: list(env.DOCKER_IGNORE), // never flagged
      refreshSeconds: Math.max(15, int(env.HEALTH_REFRESH_SECONDS, 60)),
      // "Appdata=/backups/appdata|192,Flash=/backups/flash" (|hours optional)
      backups: parseBackupPaths(env.BACKUP_PATHS),
      backupMaxAgeHours: int(env.BACKUP_MAX_AGE_HOURS, 192),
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

    // Docs & PDFs and the Live Wiki, indexed from GitHub with the same token.
    docs: {
      refreshSeconds: Math.max(120, int(env.DOCS_REFRESH_SECONDS, 900)),
      fetchPerRun: Math.max(10, int(env.DOCS_FETCH_PER_RUN, 300)), // Markdown blobs per run (rate limit)
      maxMarkdownBytes: int(env.DOCS_MAX_MD_KB, 1024) * 1024,
      maxIndexChars: int(env.DOCS_MAX_INDEX_CHARS, 200_000),
      maxPdfMb: int(env.DOCS_MAX_PDF_MB, 50),
      maxFilesPerRepo: int(env.DOCS_MAX_FILES_PER_REPO, 2000),
      cacheMb: Math.max(50, int(env.DOCS_CACHE_MB, 1024)),
      includeArchived: bool(env.DOCS_INCLUDE_ARCHIVED, false),
      // Folder names skipped anywhere in a path.
      skip: env.DOCS_SKIP ? list(env.DOCS_SKIP).map((s) => (s.endsWith('/') ? s : `${s}/`)) : undefined,
    },
    // Racky notebooks as a read-only docs source (Docs, Wiki and search).
    // A `read` API token is enough: only GET requests are made.
    racky: {
      url: (env.RACKY_URL || '').trim().replace(/\/+$/, ''),
      token: (env.RACKY_TOKEN || '').trim(),
      publicUrl: (env.RACKY_PUBLIC_URL || '').trim().replace(/\/+$/, ''), // links to notes, when the browser uses another address
      notebooks: list(env.RACKY_NOTEBOOKS), // slugs or ids; empty = every notebook the token can read
      refreshSeconds: Math.max(60, int(env.RACKY_REFRESH_SECONDS, 600)),
    },
    wiki: {
      enabled: bool(env.WIKI_GIT, true), // shallow-clone GitHub wikis with git
      refreshHours: Math.max(1, int(env.WIKI_REFRESH_HOURS, 6)),
      intervalSeconds: 600,
      syncPerRun: Math.max(1, int(env.WIKI_SYNC_PER_RUN, 10)),
    },
    // Search across decisions, docs, wikis and past agent chats.
    search: {
      chatDays: int(env.SEARCH_CHAT_DAYS, 90),
      chatTailBytes: int(env.SEARCH_CHAT_TAIL_KB, 4096) * 1024,
      chatMaxChars: int(env.SEARCH_CHAT_MAX_CHARS, 48_000),
      chatMaxSessions: int(env.SEARCH_CHAT_MAX_SESSIONS, 1500),
      chatParsePerRun: Math.max(5, int(env.SEARCH_CHAT_PARSE_PER_RUN, 60)),
      chatRefreshSeconds: Math.max(60, int(env.SEARCH_CHAT_REFRESH_SECONDS, 300)),
    },

    // Per-repo insights (translations, builds, size, velocity, checklist).
    insights: {
      refreshSeconds: Math.max(120, int(env.INSIGHTS_REFRESH_SECONDS, 900)),
      concurrency: Math.max(1, int(env.INSIGHTS_CONCURRENCY, 3)),
      // Repos keep their last result when fewer API requests than this are left.
      rateReserve: int(env.INSIGHTS_RATE_RESERVE, 500),
      baseLocale: (env.I18N_BASE_LOCALE || 'en').trim(),
      // "*=200,my-app:android=150" in MB. Empty = no limit bars.
      buildSizeLimits: env.BUILD_SIZE_LIMITS || '',
    },

    // Local clones from the PC's code folder (mounted read-only) and the
    // largest-folders list.
    local: {
      dir: (env.CODE_DIR ?? '/code').trim(),
      depth: Math.max(1, int(env.CODE_SCAN_DEPTH, 3)),
      refreshSeconds: Math.max(300, int(env.LOCAL_REFRESH_SECONDS, 1800)),
      statusTimeoutMs: Math.max(10, int(env.GIT_STATUS_TIMEOUT_SECONDS, 120)) * 1000,
      sizeCacheHours: Math.max(0, int(env.SIZE_CACHE_HOURS, 6)),
      worktreeStaleDays: int(env.WORKTREE_STALE_DAYS, 14),
      maxEntries: int(env.SIZE_SCAN_MAX_FILES, 3_000_000),
      maxMinutes: int(env.SIZE_SCAN_MAX_MINUTES, 15),
      // "Codex logs=/agents/codex/sessions,Renders=/host/mnt/user/art/*"
      // (a trailing /* lists each subfolder on its own).
      scanPaths: parseLabeledPaths(env.DISK_SCAN_PATHS),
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
