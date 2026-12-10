# Ops Console

A private, self-hosted operations console for one person running a lot of repos and AI agents. It shows every GitHub repo you own (latest commits, CI, open PRs and issues, branches with unmerged work), your server's disks, memory and load, and what each AI agent has been doing. It installs as a PWA on your phone.

It is deliberately small: Node.js with zero npm dependencies, no database (state is atomic JSON files in `/data`), and a vanilla HTML/CSS/JS frontend with no build step.

## What is in stage 1

| Area | What you see |
| --- | --- |
| Repositories | Every repo the token can see, found through the GitHub API. Per repo: CI state on the default branch, last commit, open PRs and issues, and each branch's ahead/behind count against the default branch. Filter, sort by "needs attention", and a details sheet per repo. |
| Server | Free space for each mount you list in `DISK_PATHS`, host memory, load average and uptime. |
| Agents | Pluggable adapters. Claude Code, Gemini CLI and Antigravity show recent session activity from a read-only mount of their folders. Ollama and any OpenAI-compatible server (LM Studio, vLLM, llama.cpp) show reachability and models. |
| PWA | Add to Home Screen on iOS or Android. Opens full screen, caches the app shell, privacy toggle (◉) blurs names for screenshots. |

## Stage 2: the Feed

The **Feed** tab reads recent session transcripts from every agent that supports it (Claude Code, Gemini CLI and Antigravity today) and sorts what happened:

| Category | What lands there |
| --- | --- |
| **Needs you** | The agent ended its turn with a question or A/B/C options, called `AskUserQuestion`, has a plan waiting (`ExitPlanMode`), or stopped on a tool call with no result for 2+ minutes (usually a permission prompt). |
| **Key updates** | The last message of each turn, which is the agent's own summary, plus PRs opened, `git push`, deploys and errors. |
| **Commands** | Shell commands it ran, with a short output preview. |
| **Routine** | Mid-turn narration, file reads and edits. It's hidden by default. |

Each session card shows your last message and the latest summary. **Timeline** opens the whole session, and you can filter it by category. **Mark done** clears a Needs-you item, and the mark is kept in `/data/feed-acks.json`. The app icon badge shows the count where the platform supports badges.

Transcripts are read strictly read-only and tail-bounded. Only the last `FEED_TAIL_KB` (1 MB by default) of each file is read, so multi-GB logs are fine. Parses are cached by file size and time, and common secrets (GitHub, OpenAI, AWS and Google keys, bearer tokens, `password=`) are redacted before anything is sent to the browser. Gemini's project folders are hashes. To name them, add `"projects": { "<hash>": "my-game" }` to the Gemini entry in `agents.json`.

Antigravity keeps its conversations in a binary format, so the feed can't read them yet. Replying to a session from the console is a later step.

Planned stages, which the code is already shaped for:

3. **Calls & Docket:** open decisions with one-tap answers and a work queue, stored as Markdown/JSON in `/data`.
4. **Phone alerts:** Web Push (VAPID) from the service worker when a watcher dies, CI breaks or an agent needs you.

## Deploy on Unraid

### 1. Create a read-only GitHub token

Use a **fine-grained** token: GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token.

- Resource owner: your account
- Repository access: **All repositories** (so new repos show up on their own)
- Repository permissions, all **Read-only**: Metadata, Contents, Pull requests, Issues, Actions, Commit statuses

The console never writes to GitHub.

### 2. Run the container

**Option A: Compose Manager plugin (simplest, builds on the server)**

```sh
cd /mnt/user/appdata
git clone https://github.com/Spacegoose02/ops-console.git ops-console-src
cd ops-console-src
cp .env.example .env      # then set GITHUB_TOKEN (and OPS_PASSWORD if you want it)
docker compose up -d --build
```

Update later with `git pull && docker compose up -d --build`.

**Option B: Unraid Docker tab with the template**

The CI workflow publishes `ghcr.io/spacegoose02/ops-console:latest` on every push to `main`. Because the repo is private, the image is private too, so either log in once on the Unraid terminal with `docker login ghcr.io -u Spacegoose02` (password: a classic token with `read:packages`), or make the package public in GitHub's package settings.

Then copy `unraid/ops-console.xml` to `/boot/config/plugins/dockerMan/templates-user/my-ops-console.xml`, go to Docker → Add Container, pick **ops-console** from the template list, fill in the token, and apply.

Either way, persistent state lives in `/mnt/user/appdata/ops-console`. The container starts as root only long enough to give that folder to `PUID:PGID` (default `99:100`, nobody:users), then drops to that user.

### 3. Nginx Proxy Manager

Add a Proxy Host:

- Domain: `ops.yourdomain.com`
- Forward to: `http://<unraid-ip>:4173` (or the container name if NPM shares its Docker network)
- Websockets: not needed
- SSL: your Cloudflare origin cert or Let's Encrypt (DNS challenge), Force SSL on

The app trusts `X-Forwarded-Proto` and `CF-Connecting-IP` from the proxy (`TRUST_PROXY=true`, default) so secure cookies and the login lockout work behind NPM.

### 4. Cloudflare Access (recommended front door)

In Cloudflare Zero Trust → Access → Applications → Add a self-hosted app for `ops.yourdomain.com`. Add a policy that allows only your email, with one-time PIN or your identity provider plus MFA. Keep the DNS record proxied (orange cloud).

Leave `/api/health` covered too; Unraid's healthcheck calls the container directly, not through Cloudflare.

`OPS_PASSWORD` is an optional second layer inside the app (signed session cookie, 5 wrong tries locks that IP out for 5 minutes). Use it if the port is ever reachable without going through Access.

### 5. Install on your phone

Open the URL in Safari (iOS) or Chrome (Android), sign in, then Share → **Add to Home Screen**.

## Configuration

All settings are environment variables; see `.env.example` for the full list.

| Variable | Default | Meaning |
| --- | --- | --- |
| `GITHUB_TOKEN` | – | Read-only token. Required for repo data. |
| `GITHUB_AFFILIATION` | `owner` | Add `collaborator,organization_member` to include repos you don't own. |
| `GITHUB_INCLUDE_FORKS` / `GITHUB_INCLUDE_ARCHIVED` | `true` / `false` | Repo filters. |
| `GITHUB_EXCLUDE` | – | `owner/name` or `owner/prefix*`, comma separated. |
| `GITHUB_REFRESH_SECONDS` | `300` | Polls use ETags, so unchanged data doesn't count against the 5,000/hour limit. |
| `GITHUB_BRANCH_COMPARE_LIMIT` | `15` | Branches compared per repo. Results are cached by commit SHA. |
| `DISK_PATHS` | `Data=/data` | `Label=/container/path` pairs. Mount host paths read-only. |
| `DISK_WARN_PERCENT` | `85` | Disk bar turns red above this. |
| `OPS_PASSWORD` | – | Optional in-app password. |
| `CLAUDE_DIR`, `GEMINI_DIR`, `OLLAMA_URL` | – | Quick agent setup. If `CLAUDE_DIR` / `GEMINI_DIR` are empty, `/agents/claude` and `/agents/gemini` are used when mounted. For more control use `/data/agents.json`. |
| `FEED_WINDOW_HOURS` | `48` | How far back the Feed looks. |
| `FEED_TAIL_KB` | `1024` | Max bytes read from the end of each transcript. |
| `FEED_MAX_SESSIONS` | `40` | Most recent sessions shown. |
| `PUID`, `PGID` | `99`, `100` | Owner of files in `/data`. |

### Agents

Agents are adapters in `server/agents/`. Copy `agents.example.json` to `/mnt/user/appdata/ops-console/agents.json` to list as many as you like:

```json
{ "agents": [
  { "id": "claude", "type": "claude-code", "name": "Claude Code", "dir": "/agents/claude" },
  { "id": "gemini", "type": "gemini-cli", "name": "Gemini", "dir": "/agents/gemini" },
  { "id": "antigravity", "type": "antigravity", "name": "Antigravity", "dir": "/agents/gemini" },
  { "id": "ollama", "type": "ollama", "name": "Local LLM", "url": "http://192.168.1.50:11434" }
] }
```

Claude Code and Gemini CLI write their session files on whichever machine runs them. If that's your desktop rather than the Unraid box, sync `~/.claude/projects` and `~/.gemini/tmp` to a share (Syncthing works well) and mount that share read-only at `/agents/...`. The adapters only read directory listings and file times in stage 1; they never open transcripts.

Antigravity keeps its conversation index in `~/.gemini/antigravity/conversation_summaries.db`. Mounting `~/.gemini` at `/agents/gemini` is enough: the console adds an Antigravity card when it finds that file, and a Gemini CLI card only when `~/.gemini/tmp` exists. It reads titles and the text of your messages and the agent's replies from that index (from a private copy, since the mount is read-only). Tool calls and images aren't in the index, so they don't show.

To add a provider, write `server/agents/<name>.mjs` exporting a factory that returns `{ status() }` (and optionally `sessions()` for the Feed, returning files plus a `parse()` that yields normalized events; see `server/feed/parse.mjs`), and register it in `AGENT_TYPES` in `server/agents/index.mjs`.

## Develop

```sh
GITHUB_TOKEN=... DISK_PATHS="Root=/" npm run dev   # http://localhost:4173
npm test
```

### Layout

```
server/
  index.mjs            boot: config, privileges, collectors, http
  app.mjs              routes, static files, login
  config.mjs           env vars
  lib/                 store (atomic JSON), auth, scheduler, GitHub client
  collectors/          github, system  (each: { id, intervalSeconds, run() })
  agents/              pluggable agent adapters (status(), sessions())
  feed/                transcript parsing, classification, done-marks
public/                PWA (index.html, app.js, feed.js, styles.css, sw.js, manifest)
unraid/                Unraid Docker template
```

A collector is any object with `id`, `intervalSeconds` and an async `run()`. The scheduler runs it, keeps the latest result in memory, writes it to `/data/state-<id>.json` and serves everything from `GET /api/state`. Later stages add collectors (feed, calls, docket, alerts) and routes without touching the existing ones.
