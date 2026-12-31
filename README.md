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
| **Needs you** | The agent ended its turn with a question or A/B/C options, called `AskUserQuestion`, has a plan waiting (`ExitPlanMode`), or stopped on a tool call for longer than it should take (usually a permission prompt). Shell commands get their own timeout plus a minute, and a running subagent never counts. |
| **Key updates** | The last message of each turn, which is the agent's own summary, plus PRs opened, `git push`, deploys and errors. |
| **Commands** | Shell commands it ran, with a short output preview. |
| **Routine** | Mid-turn narration, file reads and edits. It's hidden by default. |

Each session card shows your last message and the latest summary. **Timeline** opens the whole session, and you can filter it by category. **Mark done** clears a Needs-you item, and the mark is kept in `/data/feed-acks.json`. The app icon badge shows the count where the platform supports badges.

### Session summaries

Agents narrate every step, so most of a transcript is noise. When a session stops working (it goes idle or is waiting on you), its Feed card switches to one short summary with three parts: **Done**, **Changed** (files, PRs, pushes) and **Needs you**.

Point `SUMMARY_LLM_URL` and `SUMMARY_LLM_MODEL` at a model to have it write these. Ollama (`http://192.168.1.50:11434`, model like `qwen3:8b`) and any OpenAI-compatible server (LM Studio, vLLM, llama.cpp, OpenRouter; give the URL with `/v1`) both work. Summaries are generated in the background, one at a time, newest first, and never hold up the Feed. Each one is cached in `/data/agent-summaries.json` against the transcript's size and modified time, so a session is summarized once per finished stretch of work and again only after it changes. Card tags show **AI summary**, **Summarizing…** while one is on its way, or **Summary** for the built-in fallback. The fallback, used when no model is set or a call fails, is the agent's last end-of-turn message plus the PRs, pushes and files it changed. Failed calls are retried after 10 minutes. On first start only sessions from the last `SUMMARY_BACKFILL_HOURS` are sent to the model. The transcript excerpt is redacted (see below) before it leaves the container.

When push notifications are set up, a finished session with a model summary sends one "work finished" push carrying that summary.

Transcripts are read strictly read-only and tail-bounded. Only the last `FEED_TAIL_KB` (1 MB by default) of each file is read, so multi-GB logs are fine. Parses are cached by file size and time, and common secrets (GitHub, OpenAI, AWS and Google keys, bearer tokens, `password=`) are redacted before anything is sent to the browser. Gemini's project folders are hashes. To name them, add `"projects": { "<hash>": "my-game" }` to the Gemini entry in `agents.json`.

### Repository focus

Click a repository name on a Feed, Calls, Handoffs or Docket card to open **#repo/<name>**, a page for that repo alone: its open calls, agent sessions, GitHub PRs, commits and unmerged branches, handoffs, Docket items, Agent Inbox tasks, decisions, docs and Sync state. The picker at the top switches repos. Names are matched by their last path segment, case-insensitively, so `C:\Code\Racky`, `Spacegoose02/racky` and a Docket item tagged `Racky` all land on the same page. `GET /api/focus?repo=<name>` returns the same data as JSON, and `GET /api/focus` lists every repo seen.

Prompts that arrive wrapped in harness markup (`<wake …><message …>…</message><system-note>…`) show only what the person wrote, and a prompt with nothing human in it is shown as "Automated message" and never becomes the card's "You:" line.

### Search and jump

Press **⌕** in the header, **Ctrl+K** (⌘K on a Mac) or **/** anywhere outside a text box. Type to jump to any view or repository focus page; the last row searches decisions, docs, wikis and past chats. Arrow keys move, Enter opens.

On the focus page every section folds. What you fold is remembered per section, so a Sessions list you keep closed stays closed on every repo. Sessions shows the newest three with a "Show more" button.

On the Dashboard, repository cards show one line of counts with the zeros left out, and the list starts on **Needs a look** (failing CI, errors, open PRs or unmerged branches). **All** shows every repo, and typing in the filter always searches all of them.

## Stage 3: Calls & Docket

**Calls** lists every decision an agent is waiting on, with one-tap answers. Lettered choices (`A) … B) …`, `Option 1: …`) and `AskUserQuestion` options become buttons, a yes/no question ("Should I open the PR?") gets Yes / No, a plan gets Approve / Reject, and a permission prompt gets Allow / Deny. **Reply…** adds a note or a free-text answer, **Later** moves the call to the Docket, and **Dismiss** clears it.

The agent folders are mounted read-only, so the console can't write into a session on its own. Each call is one of two kinds:

| Kind | Where it comes from | What a tap does |
| --- | --- | --- |
| **live** | The optional Claude Code hook (below) posted it and is holding the agent open. | Your answer goes straight back into the session and the agent carries on. |
| **triage** | The Feed spotted a question in a transcript, or the hook stopped waiting. | Your answer is saved, the Needs-you item is cleared, and the answer is copied so you can paste it where the agent runs. A stuck permission prompt can only be approved at the terminal. |

Gemini CLI and Antigravity calls are always triage.

### One queue for everything that needs you

The **Calls** view is also the single "needs you" queue. A row of counts at the top (calls, to review, broken) jumps to each part. Below the open calls are **To review** (finished agent sessions and Inbox tasks you haven't read yet, with one-tap **Reviewed** and **Mark all reviewed**) and **Broken** (failing CI on a default branch, containers down, failed backups and nearly full disks).

### Older items

A triage call or Feed Needs-you item that has waited more than 12 hours folds into an **Older** group at the bottom, dimmed, with **Dismiss all older** (Calls) or **Mark all older done** (Feed). Live calls never go stale, since an agent is holding for them.

### On a phone

Below 600px wide the header shrinks to one row (the live pill becomes a dot and Refresh becomes ↻) and a bottom bar holds Home, Calls, Feed and Docket with their badges. **More** opens a sheet with every other view and Log out, and shows a dot when one of those views has a badge. Pull down from the top of any view to refresh it.

**Docket** is your work queue: Doing on top, To do in your order, Done kept for 30 days. Tap the circle to move an item along (To do → Doing → Done), the arrows to reorder, and the item to edit its title, project and notes. Items also arrive from **Later** on a call and from agents through the bridge. Calls and the Docket are stored in `/data/calls.json` and `/data/docket.json`.

### Answer agents from Calls (Claude Code hook)

1. Pick a long random token and set it as `BRIDGE_TOKEN` on the container (for example `openssl rand -hex 24`).
2. Copy `bridge/ops-hook.mjs` to the machine where Claude Code runs, for example `~/.claude/ops-hook.mjs`. It needs Node 18 or newer and nothing else.
3. Add this to `~/.claude/settings.json`, using the console's LAN address (Cloudflare Access would block the hook):

```json
{
  "env": {
    "OPS_URL": "http://192.168.1.10:4173",
    "OPS_BRIDGE_TOKEN": "<same as BRIDGE_TOKEN>"
  },
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "command", "command": "node ~/.claude/ops-hook.mjs", "timeout": 600 }] }
    ],
    "PermissionRequest": [
      { "matcher": "Bash|ExitPlanMode", "hooks": [{ "type": "command", "command": "node ~/.claude/ops-hook.mjs", "timeout": 120 }] }
    ],
    "PreToolUse": [
      { "matcher": "AskUserQuestion", "hooks": [{ "type": "command", "command": "node ~/.claude/ops-hook.mjs", "timeout": 120 }] }
    ]
  }
}
```

How it behaves:

- **Stop** fires when Claude ends its turn. If the last message isn't a question, the hook exits at once. If it is, the call shows up as **live** and the hook waits up to `OPS_WAIT_SECONDS` (default 540) for your tap, then hands your answer back as the next instruction.
- **PermissionRequest** is optional. It sends the matched prompts to your phone for up to `OPS_PERMISSION_WAIT` seconds (default 90). While it waits, the prompt doesn't show in the terminal, so keep the matcher narrow or leave this hook out if you mostly sit at the desk.
  When Claude Code suggests a rule for the command, an **Always allow** button saves that rule as well.
- **PreToolUse on `AskUserQuestion`** sends Claude's multiple-choice questions to your phone for up to `OPS_PERMISSION_WAIT` seconds. One question gets one-tap buttons; several, or a pick-many one, get a small form. Unanswered, the question shows in the terminal as usual.
- A call you answer at the terminal instead closes by itself once the session moves on.
- If the console is unreachable, the call is dismissed, or the wait runs out, the hook exits quietly and Claude Code behaves exactly as if it weren't installed. The call then stays in Calls as triage.

### Answer Antigravity from Calls

The same `ops-hook.mjs` works as a Google Antigravity hook (App, IDE or CLI). Antigravity hooks can't set environment variables, so the hook reads `OPS_URL` and `OPS_BRIDGE_TOKEN` from the `env` block of `~/.claude/settings.json` if Claude Code is set up on that machine, or else from `~/.ops-console.json`:

```json
{ "url": "http://192.168.1.10:4173", "token": "<same as BRIDGE_TOKEN>" }
```

Then create `~/.gemini/config/hooks.json` (merge into it if it exists), and fully restart Antigravity:

```json
{
  "ops-console": {
    "Stop": [
      { "type": "command", "command": "node ~/.claude/ops-hook.mjs", "timeout": 600 }
    ],
    "PreToolUse": [
      { "matcher": "ask_question", "hooks": [{ "type": "command", "command": "node ~/.claude/ops-hook.mjs", "timeout": 120 }] }
    ]
  }
}
```

On Windows, write the full path (`C:/Users/<you>/.claude/ops-hook.mjs`). Set `timeout` explicitly: Antigravity's default is 30 seconds, which would cut the wait short.

- **Stop** fires when the agent's turn ends. Antigravity doesn't pass the last message, so the hook reads it from the conversation's `transcript.jsonl` (or, failing that, from `conversation_summaries.db`). If it's a question, it shows up in Calls as **live** from **Antigravity**, and your tap comes back as `{"decision":"continue"}` with your answer. Turns that were cancelled, errored, or still have background work running are left alone.
- **PreToolUse on `ask_question`** sends Antigravity's multiple-choice questions to your phone for up to `OPS_PERMISSION_WAIT` seconds. Your tap answers it (the tool call is skipped and the agent gets your answer instead). If you don't answer, the question shows in Antigravity as usual.
- Like the Claude Code hook, anything unexpected (console unreachable, dismissed, timed out) lets Antigravity carry on as if the hook weren't there.

### Give agents the console as a tool (MCP)

With `BRIDGE_TOKEN` set, the console is an MCP server at `/mcp`. Add it to Claude Code once, for every project:

```sh
claude mcp add --transport http --scope user ops http://192.168.1.10:4173/mcp --header "Authorization: Bearer <BRIDGE_TOKEN>"
```

| Tools | What they do |
| --- | --- |
| `ask_user`, `wait_for_answer` | Ask you a question with fixed options. It lands in Calls and on your phone as a live call, and the agent waits up to 5 minutes by default (30 at most). |
| `search_knowledge`, `read_doc`, `list_decisions`, `log_decision` | Search and read what you already decided and documented, and record new decisions. |
| `get_repo_status` | CI, pull requests, unmerged branches, open questions and sessions for one repo, or the state of a local-only project. |
| `list_docket`, `add_docket_item`, `update_docket_item` | Read the Docket, add to it, and move items to doing or done. |
| `list_tasks`, `claim_task`, `report_task` | Work an Agent Inbox without the hook. |

Anyone with the token can read your decisions and every doc the console indexes, including those from private repos, so treat it like a password. Past agent chats are not exposed.

Agents can also queue work with the same token: `POST /api/bridge/docket` with `{"title": "...", "project": "...", "agent": "..."}`, read the queue with `GET /api/bridge/docket?status=todo`, and update an item with `PATCH /api/bridge/docket/<id>` and `{"status": "done"}`.

## Stage 4: Phone alerts & the morning digest

The console pushes alerts to your phone with Web Push, straight from the server (VAPID, no Firebase account, no extra dependency). Turn them on in the **Digest** tab → **Phone alerts** → **Turn on alerts**, then **Send a test**.

> **iPhone / iPad:** Safari only delivers Web Push to an installed web app (iOS 16.4 or newer). Open the console in Safari, tap Share → **Add to Home Screen**, open **Ops** from the Home Screen, and turn alerts on from there. Turning them on in a normal Safari tab doesn't work. Android Chrome and desktop browsers work either way.

| Alert | When |
| --- | --- |
| Agent needs you | A new open call: a live question from the hook (sent the moment it arrives), or a Needs-you item the Feed spots. Tapping opens Calls. |
| Agent finished work | A Feed session goes from working to quiet. The body is the agent's last summary (or the AI summary when that module has one). |
| Inbox task stuck | The session working on an Inbox task went silent for `WATCH_STUCK_MINUTES` without reporting back. |
| CI failing | Default-branch CI on a repo turns red. Every workflow counts, and a repo that stays red alerts once. |
| Watcher or agent down | A collector fails 3 runs in a row or hangs, or an agent adapter goes offline. |
| Container down / Backup problems / Usage limits | Sent by the container-health and usage modules through the same API. |
| Disk space | A disk crosses `DISK_WARN_PERCENT`, then again at `DISK_CRIT_PERCENT` (critical is urgent). |
| Morning digest | Once a day (below). |

Each type has its own toggle. **Quiet hours** hold alerts and deliver them as one bundle when quiet hours end; "let urgent ones through" lets critical ones (like a nearly full disk) ring anyway. **Hide details on the lock screen** sends only the alert type. Repeats are deduped: the same failure alerts once until it recovers. The last 100 alerts are listed under **Recent alerts**.

**Morning digest.** Every day at 8:00 AM (America/New_York by default, both changeable in the Digest tab) the console builds a digest and pushes a one-line summary: what merged in the last 24 hours, what's failing (CI, disks, agents, watchers, containers and backups), and what's waiting on you (open calls, open PRs, Docket). Tap it to open the **Digest** view, which keeps the last 14 days. **Make one now** builds one on demand without a push. If the server was down at digest time, it builds the digest when it's back but only pushes if it's less than 3 hours late.

The VAPID key pair is created on first start and kept in `/data/vapid.json`. Keep it: new keys mean every device has to turn alerts on again. Devices, settings and alert history are in `/data/push-subs.json`, `/data/notify-settings.json` and `/data/notify-state.json`. The container needs outbound HTTPS to the push services (`fcm.googleapis.com`, `web.push.apple.com`, `*.push.services.mozilla.com`). Behind Cloudflare Access, a tapped alert opens the app normally; if your Access session has expired you'll see the Access login first.

### Answer from the notification

A live call with one or two choices (Allow / Deny, Approve / Reject, Yes / No, A / B) carries those as buttons on the alert. Tapping one sends the answer straight to the agent without opening the app, then shows "Sent: Allow" (or why it couldn't send). Android and desktop browsers show these buttons; iOS doesn't show notification buttons, so a tap there opens Calls as before.

### Muting a repo

Each repo's focus page has an **Alerts on / Alerts muted** button. A muted repo sends no phone alerts of any type (its calls still show in the console), and the alert log records them as `muted`. The list is under **Muted repos** in the Digest view's alert settings, where you can unmute. Modules that send alerts pass `repo` in the payload to take part.

### Sending alerts from other modules

```js
import { notify } from '../notify/bus.mjs';

notify('container-down', { title: 'plex stopped', body: 'Exited (137)', url: '/#dashboard', key: 'plex' });
notify.clear('container-down', 'plex'); // recovered: the next failure alerts again
```

`key` dedupes (same type and key alert once per repeat window until cleared), `url` is where a tap opens, and `urgent: true` passes quiet hours when that's allowed. Unknown types go under "Other alerts". A collector can also add lines to the digest with an optional `digest(data)` method returning `[{ text, sub?, level: 'ok'|'warn'|'bad', url? }]`; `warn` and `bad` lines land under Failing.

## Stage 5: Watchers, Agent Inboxes, Handoffs and the tile home

The dashboard now opens on three things.

**Watchers** (top bar, tap the title to fold it). One card per agent:

- **Watcher alive / down / not set up.** Alive means the console can still read that agent's activity. Down means its folder or endpoint is gone, or the agent check stopped running.
- **pending**: Inbox tasks queued for it that it hasn't picked up. **owed**: tasks it picked up and hasn't reported back on. **held**: open Calls from it, where it is holding and waiting on you. Each shows how long the oldest one has waited and turns red past `WATCH_PENDING_OVERDUE_MINUTES` (30), `WATCH_OWED_OVERDUE_MINUTES` (120) or `WATCH_HELD_OVERDUE_MINUTES` (30). A card with anything overdue or a down watcher is highlighted.
- Under the cards, service pills: the console itself, the collectors (red if any check is failing), the phone alert check, each backup in `BACKUP_PATHS`, and the Claude bridge with the last time the hook called in.

**Working now** is a tile home screen: Calls & Holds, Docket, Agent Feed, Agent Inboxes, Handoffs & Reviews, Digest & Alerts, Usage, Containers & Backups and Repositories, each with a count and a status line. **Hold any tile for 3 seconds** (a bar fills along its bottom), then drag it to a new spot. On a keyboard, focus a tile and press Alt+Arrow. The order is saved on the server, so your phone and desktop match. **Reset tiles** puts the default order back.

**Agent Inboxes** (Inbox tab, or tap an agent's watcher card). Pick an agent, write the task, optionally name the project folder it's for, and send.

- **Claude Code**, with the bridge hook installed: the next Claude Code session that ends its turn without a question (in that project, if you named one) gets the task as its next instruction and keeps working. The next time that session ends its turn, its final message is saved as the task's result and the task moves to Done. You get an "Agent finished work" alert, and the result lands in Handoffs. Nothing else to install; it's the same Stop hook as Calls. Set `OPS_AGENT_ID` in the hook's env if your Claude Code card has a different id than `claude`, or `OPS_INBOX=0` to stop a machine from picking up tasks.
- **Antigravity and other agents** get a queue. Tap **Copy**, paste it into the agent, and tap **Sent**; tap **Done** when it's finished. Or let a script do it with the bridge token: `GET /api/bridge/inbox?agent=antigravity` lists queued tasks, `POST /api/bridge/inbox/claim` with `{"agent_id":"antigravity"}` takes the oldest one, and `POST /api/bridge/inbox/<id>/report` with `{"result":"..."}` finishes it.

Note that a Claude Code session only picks up tasks when it ends a turn. An idle session that is already sitting at the prompt won't see a task until you type something in it; a new session picks one up at the end of its first turn.

**Handoffs & Reviews** (Handoffs tab) keeps every finished session's end-of-session summary (the model's when there is one) and every Inbox result, one entry per session per day, for `HANDOFF_KEEP_DAYS` (90). Filter by agent or day, search across headlines, what was done, what changed and what needs you, and tick **Reviewed** (or **Mark day reviewed**). The tile counts what you haven't reviewed.

### Adding tiles from another module

```js
import { registerTile } from '/tiles.js';

registerTile({
  id: 'decisions',           // stable: it's the saved layout key
  title: 'Decisions Log',
  icon: '🗂️',
  href: '#decisions',
  order: 65,                 // default position; built-ins use 10..90
  section: 'working',        // or your own, named with registerSection({ id, title, order })
  render(state) {            // state = /api/state; return null to hide the tile
    const d = state.knowledge?.decisions;
    return d ? { count: d.total, line: `${d.last7d} this week`, tone: 'ok', sub: 'Searchable decisions' } : null;
  },
});
```

`render` returns `{ count, badgeTone, line, tone, sub }`; tones are `ok`, `warn`, `bad` or `info`, and all text is escaped. A classic script can use `(window.__opsTiles ||= []).push(def)` instead, in any load order.

## Decisions Log, Docs & PDFs, Live Wiki

**Decisions** keeps every call you settle, for good: the question, your answer (or "Dismissed" / "Moved to the Docket"), the agent, the repo and when. Calls themselves are pruned after `CALLS_KEEP_DAYS`; the log in `/data/decisions.json` is not. Calls settled before this feature existed are copied in on start. **Log a decision** adds one by hand, and you can filter by repo and agent.

The search box (on the Decisions view, and the **Lookup** bar on the dashboard) searches four things at once, with a chip to narrow it:

| Source | What's searched |
| --- | --- |
| Decisions | Answers, questions, repo and agent. |
| Docs & PDFs | Markdown text, and PDF file names and paths (not PDF text). Racky notebook pages too, when set up. |
| Wiki | GitHub wiki pages. |
| Past chats | Your prompts and the agents' replies (not tool output) from Claude Code, Gemini CLI and Antigravity, going back `SEARCH_CHAT_DAYS`. Opening a hit shows the conversation with the matches marked. |

**Docs** lists every Markdown and PDF file in every repo the GitHub token can see, with counts per repo. Markdown is rendered with GitHub-style tables, task lists, code blocks, callouts and images from the repo. PDFs open inline (with **Open full screen**, which iOS handles better than an inline frame). How it stays cheap on the API:

- One tree call per repo, and only after the repo was pushed (it uses `pushed_at` from the repo list).
- Files are downloaded by blob SHA into `/data/docs-cache/` and never again until they change. Markdown is downloaded while indexing (at most `DOCS_FETCH_PER_RUN` files per run, so a first index of many repos spreads over a few runs); PDFs the first time you open one. The cache is kept under `DOCS_CACHE_MB`.
- `node_modules/`, `vendor/`, `dist/`, `build/` and similar folders are skipped (`DOCS_SKIP` to change the list).

**Wiki** turns each repo into a browsable wiki: the root README is the home page, then everything under `docs/` (or `doc/`, `wiki/`), top-level Markdown files, sub-folder READMEs, and the repo's **GitHub wiki** when it has one. Links between pages stay inside the wiki. GitHub wikis have no REST API, so the container shallow-clones `<repo>.wiki.git` with `git` into `/data/wikis/` (read-only, with the same token passed through git's environment, never the URL) and refreshes it every `WIKI_REFRESH_HOURS`. Repos without a wiki are re-checked once a day. If a private repo's wiki never shows up, the token can't read it over git; `WIKI_GIT=false` turns the clones off.

### Racky notebooks

Notebooks from [Racky](https://github.com/Spacegoose02/racky) can sit next to your repos as a docs source. Set `RACKY_URL` and `RACKY_TOKEN` (a **read** token from Racky's Settings, `rk_...`; the console only ever makes GET requests). Each notebook then shows up:

- in **Docs** as `racky/<notebook>`, one page per note, with sub-pages in their parent's folder;
- in the **Wiki** with the notebook's own page order and nesting (a note called Home, Index or README is the home page);
- in **search**, under Docs & PDFs.

`[[Wiki links]]` and links to other notes (`/n/<id>`) stay inside the console, images in notes are fetched with the token, and every page links back to **Open in Racky**. End-to-end encrypted notebooks are skipped. Each run makes one list call per notebook and downloads only notes whose version changed (cached in `/data/racky-cache/`).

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

`OPS_PASSWORD` is an optional second layer inside the app (signed session cookie, 5 wrong tries locks that IP out for 5 minutes). **Set it if anything on your network can reach the port without going through Access**, which is the case whenever the container publishes the port. Without it, any device on the LAN can open the console and, with the bridge on, send tasks your agents will carry out. The Watchers bar shows **No password set** until you do.

Two optional extras: `TRUSTED_PROXIES` (the address of Nginx Proxy Manager) makes the console ignore client-IP headers from anyone else, and `ALLOWED_HOSTS` makes it answer only to the host names you list, which stops DNS rebinding from web pages. Include the LAN address your hook uses.

### 5. Install on your phone

Open the URL in Safari (iOS) or Chrome (Android), sign in, then Share → **Add to Home Screen**. On iOS this step is required for phone alerts: turn them on from the Home Screen app, not from a Safari tab (see Stage 4).

## Backups of the console's own data

Decisions, Docket, calls, Inbox, Handoffs and settings exist only in `/data`. Once a day they are written to `/data/backups/ops-console-<date>.json` (newest 14 kept), and **Download backup** on the dashboard's Server panel saves the same file to your device. Keys, tokens and push devices are left out. The daily files sit on the same disk as the data, so keep `appdata` in your normal backups too.

To restore, stop the container and run (it saves what was there first):

```sh
docker run --rm -v /mnt/user/appdata/ops-console:/data ghcr.io/spacegoose02/ops-console:latest \
  node server/backup/restore.mjs /data/backups/ops-console-2026-12-22.json
```

## Usage meter

The **Usage** panel shows Claude plan usage for the 5-hour window and the week, plus Gemini CLI and Antigravity activity. Each Claude card says where its number comes from:

| Badge | Source | How exact |
| --- | --- | --- |
| **exact** | Claude Code's own `rate_limits` (the same % as `/usage`), sent by the status line script below in the last 10 minutes. | Exact. Counts everything on your plan, including claude.ai chat and other machines. |
| **estimate** | Tokens from the transcripts in `/agents/claude`, turned into a % using the ratio seen at the last exact report (or your `CLAUDE_5H_BUDGET` / `CLAUDE_WEEKLY_BUDGET`). | Approximate. Only sees sessions in the mounted folder, and weighs token types by API price ratios (output 5×, cache write 1.25×, cache read 0.1×), which is a guess at how Anthropic counts. |
| **tokens only** | Transcript tokens with no exact report or budget yet. | Token counts are exact, but there's no %: Anthropic doesn't publish Max limits as token counts. |

Without exact reports, the 5-hour window is guessed (it starts at the first message after the last window ran out, rounded down to the hour) and the week is a rolling 7 days. Once the status line has reported, both windows use Claude's real reset times.

Google keeps no quota or limit data on disk, so Gemini and Antigravity show activity only: Antigravity conversations and steps from its index, and Gemini CLI replies (with token counts where the CLI recorded them).

### Exact numbers: the status line

1. Set `BRIDGE_TOKEN` on the container (the same token the Calls hook uses).
2. Copy `bridge/ops-statusline.mjs` to the machine where Claude Code runs, for example `~/.claude/ops-statusline.mjs`.
3. In `~/.claude/settings.json`, next to the `env` block from the Calls section:

```json
{
  "env": { "OPS_URL": "http://192.168.1.10:4173", "OPS_BRIDGE_TOKEN": "<same as BRIDGE_TOKEN>" },
  "statusLine": { "type": "command", "command": "node ~/.claude/ops-statusline.mjs", "refreshInterval": 60 }
}
```

It prints `Opus · 5h 37% · 7d 22%` as your status line and posts the numbers to the console at most once a minute. If you already have a status line, set `OPS_STATUSLINE_QUIET=1` and call this script from yours with the same stdin. `rate_limits` is only present on Pro, Max and Ultra plans, after the session's first reply.

The console sends a `usage` alert when either window passes `USAGE_WARN_PERCENT` (80 by default).

## Containers & backups

The **Containers & backups** panel lists every Docker container with its state, uptime, restart count and health check, and checks that each backup folder has a recent file.

A container is **watched** once the console has seen it running, plus anything in `DOCKER_WATCH`. A watched container that stops, loops on restart or fails its health check is flagged **down** and sends a `container-down` alert. If you stopped it on purpose, tap **Intentionally stopped** and it's left alone until it runs again. Containers that were already stopped when the console first saw them aren't flagged. `DOCKER_IGNORE` hides containers from alerts entirely.

A backup folder is flagged when its newest file (up to three folders down, so dated run folders work) is older than its max age, or when the newest run folder has "fail" in its name, which is how the Appdata Backup plugin marks a failed run. That sends a `backup-failed` alert.

```
BACKUP_PATHS=Appdata=/backups/appdata|192,Flash=/backups/flash|48
```

Mount each host folder read-only (the template has a slot for the Appdata Backup destination, usually `/mnt/user/backups/appdata`).

### Docker access and its security tradeoff

The console only ever sends `GET` requests to Docker. But **mounting `/var/run/docker.sock` read-only doesn't make the Docker API read-only**: `:ro` only stops the file from being replaced, and anything that can open the socket can create, start or exec into containers, which is root on the host. If someone got code running inside ops-console, the socket would hand them the whole server.

Two ways to set it up:

1. **Socket proxy (recommended).** Run [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) with `CONTAINERS=1` and `POST=0`, which only lets `GET /containers/...` through, and set `DOCKER_HOST=tcp://dockerproxy:2375` on ops-console. Leave the socket path in the template empty. On Unraid: add `ghcr.io/tecnativa/docker-socket-proxy` from Community Apps or the Docker tab, mount `/var/run/docker.sock` into it read-only, set those two variables, and put both containers on the same custom network (or use the proxy's IP). Don't publish the proxy's port.
2. **Socket mount (simpler).** Keep the template's `/var/run/docker.sock` mapping. The console adds the socket's group to its process when it drops to `PUID:PGID`, so it can read the socket without running as root. If the socket belongs to group 0 on your box, that won't work: use the proxy instead of running the container as root.

Push alerts (`container-down`, `backup-failed`, `usage`) go through the stage 4 alert bus when it's installed. Until then they're logged once per problem in the container log. Both collectors also provide `digest()` lines for the daily summary.

## Projects

The **Projects** tab shows one repo at a time, with only the panels that apply to it. Each repo card on the dashboard also gets small chips (ready %, i18n %, builds, commits this week).

- **Launch readiness**: from a checklist Markdown file in the repo (`LAUNCH_CHECKLIST.md`, `RELEASE_CHECKLIST.md`, `CHECKLIST.md`, `docs/launch-checklist.md` and similar). `- [x]` items count as done, grouped by heading. An open item is a blocker when it says "blocker", "blocking", "P0" or 🚫, or sits under a heading that does.
- **Translation coverage**: locale files are found automatically (JSON, YAML, gettext `.po`/`.pot`, Flutter `.arb`, Apple `.strings`, .NET `.resx`, Android `res/values-xx/strings.xml`, `.properties`, Fluent `.ftl`). Each language is measured against the base locale: the project's explicit default (Android `values/`, `Base.lproj`, neutral `.resx`, `.pot`), else `I18N_BASE_LOCALE` (`en`). Empty strings and fuzzy `.po` entries count as missing.
- **Builds**: the newest Android (`.apk`, `.aab`), Windows (`.exe`, `.msi`, `.msix`, or a zip named for Windows), iOS, macOS and Linux build from GitHub Releases and Actions artifacts (artifacts are matched by name, e.g. `android-release`, `windows-x64`), with how many commits on the default branch it's missing. A platform the project targets (an `AndroidManifest.xml`, a `.sln`, Tauri, Electron builder...) with no builds shows **Not set up**. `BUILD_SIZE_LIMITS=*=200,myapp:android=150` (MB) adds a size bar.
- **Velocity & codebase**: commits on the default branch in 24 hours, 7 days and in total, source files and estimated lines of code by language, and agent sessions in that repo in the last day (from the Feed).
- **Repo size**: size on GitHub (with history), size of the latest commit, largest folders and files, and how much is images, audio/video, 3D and PDFs.
- **Docs**: Markdown and PDF counts, `docs/` folder, README, wiki.

API use: everything that depends on a commit (file tree, locale files, checklist, commit counts) is fetched once per new commit; releases and artifacts are polled with ETags, which don't count against the rate limit when nothing changed. If fewer than `INSIGHTS_RATE_RESERVE` (500) requests are left, repos keep their last result until the limit resets. The pass runs every 15 minutes (`INSIGHTS_REFRESH_SECONDS`).

## Local-only projects

Games and tools that aren't on GitHub show beside your repos: a card on the dashboard marked **local only** (and a **Local only** filter), an entry in **Projects**, a focus page, and their Markdown files in **Docs**, **Wiki** and search. Each one shows its engine and version, git state (including **no version control**), size, when it last changed, its launch checklist, and whether the newest build on disk is older than the source.

Run the reporter on each PC that has projects:

1. `BRIDGE_TOKEN` must be set on the container (see "Answer agents from Calls").
2. Copy `bridge/ops-projects.mjs` to the PC, for example `~/.claude/ops-projects.mjs`. It needs Node 18 or newer. It uses the same address and token as `ops-hook.mjs`, so if the hook works there is nothing else to set. Otherwise create `~/.ops-console.json` with `{ "url": "http://192.168.1.10:4173", "token": "<BRIDGE_TOKEN>" }`.
3. See what it finds, without sending anything: `node ~/.claude/ops-projects.mjs C:\code R:\TornadoGame --dry-run`
4. Run it without `--dry-run` to report.

To keep it up to date on Windows, run this once in PowerShell. It reports every 30 minutes while you're signed in:

```powershell
schtasks /Create /TN "Ops Console projects" /SC MINUTE /MO 30 /TR "conhost.exe --headless node $HOME\.claude\ops-projects.mjs C:\code R:\TornadoGame"
```

On Linux or macOS use cron, or `--every 30` to keep one process running. Folders can also be listed once in `~/.ops-console.json` as `"projects": ["C:/code", "R:/TornadoGame"]`.

What counts as a project: an Unreal, Unity, Godot or GameMaker project or a git repo without a GitHub remote, up to three folders down; and a folder directly inside one you listed that has a `package.json`, `Cargo.toml`, `pyproject.toml`, `.sln` or similar. Put an empty file called `.ops-project` in a folder to include it anyway, or `.ops-ignore` to leave it out. You can also **Hide** a project in the Projects view, and bring it back from the **Hidden** group in the picker.

- Clones of GitHub repos are left out, and so is a project whose folder has the same name as one of your GitHub repos. Put a project on GitHub later and its card switches over by itself.
- The same folder name on two PCs is one project; the copy that changed last is the one described, and both are listed under **Where it lives**.
- Sent to the console: names, paths, sizes, dates, the last five commit messages, and the text of Markdown files (up to 60 files and 1 MB per project, with common secrets redacted). No other file's contents leave the PC, and nothing on it is changed.
- A folder that can't be read (an unplugged drive) keeps its last known projects.
- Code mounted at `/code` (below) is scanned for local-only projects too, every `LOCAL_REFRESH_SECONDS`, with no script needed.

## Local code

Mount your code folder from the PC read-only at `/code` and the **Code** tab shows every git clone in it (up to three folders down):

- uncommitted, staged and new files, and commits to push or pull on the current branch
- branches that were never pushed, are ahead of their upstream, or whose remote branch was deleted
- each remote (GitHub, Forgejo...) compared with the local default branch, and a **mirrors differ** flag when two remotes disagree, plus a note when GitHub has commits the PC hasn't fetched yet
- worktrees with branch, last use and size; a worktree is **stale** when its branch is merged, its folder is gone, or it's unused for `WORKTREE_STALE_DAYS` (14)
- real on-disk size: `.git`, worktrees and each top-level folder

On Unraid, share the folder from Windows, mount it with Unassigned Devices (it appears under `/mnt/remotes/...`) and put that path in the template's **Code folder** slot. Everything is read-only: git runs with `--no-optional-locks` so it never touches the index, and nothing is fetched, so ahead/behind is as of the PC's last fetch. Windows line endings and SMB file modes are ignored so they don't show as changes. Reading status over SMB can be slow on very large repos; each repo gets `GIT_STATUS_TIMEOUT_SECONDS` (120).

**Largest disk offenders** (dashboard and Code tab) ranks worktrees, `.git` folders and big folders from the clones, Claude session logs (`/agents/claude/projects`), the Gemini folder, and any `DISK_SCAN_PATHS` (`Label=/path`, a trailing `/*` lists each subfolder). Sizes are cached for `SIZE_CACHE_HOURS` (6); **Recalculate sizes** measures again. A scan stops at `SIZE_SCAN_MAX_FILES` / `SIZE_SCAN_MAX_MINUTES` and marks sizes it didn't finish with `+`.

## Forgejo sync

If you keep copies of your GitHub repos on a self-hosted Forgejo (or Gitea),
the **Sync** tab pairs each GitHub repo with its Forgejo twin and shows, per
branch, whether they point at the same commit or which side is ahead. GitHub
is the source of truth: each Forgejo copy should be a **pull mirror** that
fetches from GitHub on a timer. The console never pushes code itself; it asks
Forgejo's own mirroring to do the work.

What each pair can show:

| Status | Meaning |
| --- | --- |
| In sync | Every branch matches. |
| Forgejo behind | GitHub has newer commits. Normal for a short while after a push. |
| Forgejo ahead | Someone pushed to Forgejo directly. Push those commits to GitHub. |
| Diverged | Both sides have commits the other lacks. |

A **plain copy** (a Forgejo repo that isn't a mirror) is flagged too, because
nothing keeps it up to date.

Actions (only with the direction set to **GitHub → Forgejo**; **Watch only**
compares and alerts but never changes anything):

- **Sync now** asks a pull mirror to fetch from GitHub immediately. With
  *Auto-sync* on, this happens by itself when a mirror falls behind (at most
  once per 15 minutes per repo).
- **Make it a mirror** turns a plain copy into a mirror. Forgejo can't convert
  a repo in place, so the copy is renamed to `<name>-pre-mirror-<date>` and
  archived (nothing is deleted), and a new pull mirror of the GitHub repo takes
  its name. Issues or PRs you had on the Forgejo copy stay in the archived one.
- **Mirror to Forgejo** creates a pull mirror for a GitHub repo that has no
  Forgejo copy yet.

A pair that stays out of sync longer than `SYNC_GRACE_MINUTES` sends a
"Forgejo out of sync" phone alert (toggle it in the Digest tab). Drift that
already existed when you first turn this on is recorded, not alerted.

Setup:

1. In Forgejo, **Settings → Applications → Generate new token**, with
   `read:user` and `write:repository` (`read:repository` is enough for Watch
   only).
2. Set `FORGEJO_URL` (e.g. `http://192.168.1.10:3000`) and `FORGEJO_TOKEN` in
   the Unraid template.
3. Repos are matched by name. If a Forgejo copy has a different name or owner,
   add it to `FORGEJO_MAP` as `ghOwner/name=fjOwner/name`.

For private repos, Forgejo needs a GitHub token to clone. The console hands
Forgejo `FORGEJO_CLONE_TOKEN`, or `GITHUB_TOKEN` when that is empty, when it
creates a mirror. A read-only token is enough; Forgejo stores it with the
mirror.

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
| `OPS_PASSWORD` | – | In-app password. Set it if the port is reachable on your network. |
| `TRUSTED_PROXIES` | any | Proxy addresses whose client-IP headers count. |
| `ALLOWED_HOSTS` | any | Host names the console answers to, comma separated. |
| `WATCH_STUCK_MINUTES` | `20` | When an Inbox task whose session went silent is flagged. |
| `CLAUDE_DIR`, `GEMINI_DIR`, `OLLAMA_URL` | – | Quick agent setup. If `CLAUDE_DIR` / `GEMINI_DIR` are empty, `/agents/claude` and `/agents/gemini` are used when mounted. For more control use `/data/agents.json`. |
| `FEED_WINDOW_HOURS` | `48` | How far back the Feed looks. |
| `FEED_TAIL_KB` | `1024` | Max bytes read from the end of each transcript. |
| `FEED_MAX_SESSIONS` | `40` | Most recent sessions shown. |
| `SUMMARY_LLM_URL`, `SUMMARY_LLM_MODEL` | – | Model for end-of-session summaries. Empty = heuristic summaries. With only the model set, `OLLAMA_URL` is used. |
| `SUMMARY_LLM_API` | `auto` | `ollama` or `openai`. `auto` picks `openai` when the URL ends in `/v1` or a key is set. |
| `SUMMARY_LLM_KEY` | – | Bearer key for OpenAI-compatible servers that need one. |
| `SUMMARY_TIMEOUT_SECONDS` / `SUMMARY_BACKFILL_HOURS` | `120` / `24` | Per-call timeout, and how far back to summarize on first start. |
| `BRIDGE_TOKEN` | – | Turns on `/api/bridge/*` for the Claude Code hook. Empty = Calls is triage only. |
| `CALLS_KEEP_DAYS` / `DOCKET_KEEP_DAYS` | `14` / `30` | How long decided calls and finished Docket items are kept. |
| `INBOX_KEEP_DAYS` / `HANDOFF_KEEP_DAYS` | `30` / `90` | How long finished Inbox tasks and Handoffs entries are kept. |
| `WATCH_PENDING_OVERDUE_MINUTES` / `WATCH_OWED_OVERDUE_MINUTES` / `WATCH_HELD_OVERDUE_MINUTES` | `30` / `120` / `30` | When the Watchers counts turn overdue. |
| `DOCS_REFRESH_SECONDS` | `900` | How often repos are checked for new or changed docs. |
| `DOCS_FETCH_PER_RUN` / `DOCS_CACHE_MB` | `300` / `1024` | Markdown files downloaded per run, and the size cap of `/data/docs-cache`. |
| `DOCS_MAX_PDF_MB` / `DOCS_MAX_MD_KB` | `50` / `1024` | Largest PDF and Markdown file the console will fetch. |
| `DOCS_SKIP` | `node_modules,vendor,…` | Folder names skipped anywhere in a path. |
| `DOCS_INCLUDE_ARCHIVED` | `false` | Index archived repos too. |
| `WIKI_GIT` / `WIKI_REFRESH_HOURS` | `true` / `6` | Clone GitHub wikis with git, and how often to refresh them. |
| `RACKY_URL` / `RACKY_TOKEN` | – | Racky server address and a read API token. Both set = Racky notebooks in Docs, Wiki and search. |
| `RACKY_PUBLIC_URL` | `$RACKY_URL` | Address used for **Open in Racky** links, when the browser reaches Racky somewhere else. |
| `RACKY_NOTEBOOKS` | all | Comma-separated notebook slugs (or ids) to include. |
| `RACKY_REFRESH_SECONDS` | `600` | How often notebooks are checked for changed notes. |
| `SEARCH_CHAT_DAYS` | `90` | How far back past agent chats are searchable. `0` turns chat search off. |
| `SEARCH_CHAT_TAIL_KB` | `4096` | Max bytes read from the end of each transcript for search. |
| `DISK_CRIT_PERCENT` | `95` | Second, urgent disk alert. |
| `DIGEST_TIME`, `NOTIFY_TZ` | `08:00`, `$TZ` or `America/New_York` | First-run defaults for the digest; change them later in the Digest tab. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | generated | Only to reuse keys from elsewhere (web-push format). Otherwise kept in `/data/vapid.json`. |
| `VAPID_SUBJECT` | repo URL | Contact URL or `mailto:` sent to push services. |
| `FORGEJO_URL`, `FORGEJO_TOKEN` | – | Forgejo or Gitea base URL and token. Empty = Sync tab off. |
| `SYNC_DIRECTION` | `github-to-forgejo` | Or `off` (watch only). The choice in the Sync tab wins once made. |
| `SYNC_AUTO` | `true` | Ask a mirror to fetch when it falls behind GitHub. |
| `SYNC_GRACE_MINUTES` | `60` | How long a pair may be out of sync before it alerts. |
| `SYNC_REFRESH_SECONDS` / `SYNC_BRANCH_LIMIT` | `300` / `30` | Check interval, and branches compared per pair. |
| `FORGEJO_MAP` | – | `ghOwner/name=fjOwner/name` pairs when names differ. |
| `FORGEJO_MIRROR_OWNER` | token's user | User or org that new mirrors are created under. |
| `FORGEJO_MIRROR_INTERVAL` | `1h0m0s` | How often new mirrors fetch on their own. |
| `FORGEJO_CLONE_TOKEN` | `GITHUB_TOKEN` | GitHub token Forgejo uses to clone private repos. |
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
  calls/               open decisions, option parsing, hook bridge
  docket/              work queue
  inbox/               Agent Inboxes: tasks sent to agents, claim/report
  handoffs/            dated end-of-session summaries and task results
  watchers/            the Watchers bar (pure function of the other modules)
  notify/              web push (webpush.mjs), notify() bus, watch (alerts from collectors), digest
  usage/               Claude usage from transcripts + exact status line reports
  projects/            local-only projects: PC reports, merging, docs source
  health/              Docker containers (read-only API client) and backup freshness
  knowledge/           Decisions Log, docs index, wiki clones, Racky notebooks, chat search
bridge/ops-hook.mjs    Claude Code hook that delivers answers from Calls
bridge/ops-statusline.mjs  Claude Code status line that reports exact plan usage
bridge/ops-projects.mjs  finds projects that aren't on GitHub and reports them (also run by the server on /code)
public/                PWA (index.html, app.js, tiles.js, watchers.js, feed.js, calls.js, docket.js, inbox.js, handoffs.js, usage.js, health.js, digest.js, styles.css, sw.js, manifest)
unraid/                Unraid Docker template
```

A collector is any object with `id`, `intervalSeconds` and an async `run()`. The scheduler runs it, keeps the latest result in memory, writes it to `/data/state-<id>.json` and serves everything from `GET /api/state`. Later stages add collectors (feed, calls, docket, alerts) and routes without touching the existing ones.
