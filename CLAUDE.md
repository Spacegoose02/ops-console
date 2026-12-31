# Ops Console

Self-hosted operations console for one person: GitHub repos, server health, and what AI agents are doing. Runs as one container on Unraid, used mostly from a phone.

## Commands

- `npm test` runs everything (Node's test runner, about 3 seconds). One file: `node --test test/calls.test.mjs`.
- `DATA_DIR=/tmp/ops PORT=4199 npm start` runs it with no setup. Every integration is off until its variable is set.

## Rules

- **No npm dependencies and no build step**, server or browser. Use `node:` modules and plain ES modules.
- Node 20+ on the server. `bridge/*.mjs` runs on the user's PC with Node 18+, as a single copied file, so it can't import anything from this repo.
- Agent folders, the code folder and Docker are **read-only**. The console never writes to GitHub.
- Anything from a transcript goes through `redact()` (`server/feed/read.mjs`) before it leaves the server.
- All text put into HTML goes through `esc()`. The CSP forbids inline styles and scripts; set widths from JS (`data-w`).
- State-changing endpoints read their body with `readJson`, which also blocks cross-site form posts.
- The hook must never break an agent: on any error or timeout it exits quietly.

## Layout

| Path | What it is |
| --- | --- |
| `server/index.mjs` | Wires everything together. Start here. |
| `server/app.mjs` | Every HTTP route, auth, static files. |
| `server/lib/scheduler.mjs` | Runs collectors (`{ id, intervalSeconds, run, summarize?, digest? }`) and saves each result as `state-<id>.json`. |
| `server/feed/` | Transcripts to sessions. `classify.mjs` decides "needs you", "working" and "idle". |
| `server/calls/` | Questions waiting on the user. `options.mjs` turns text into buttons. |
| `server/mcp/` | The MCP server agents connect to. |
| `server/notify/` | Web Push. `watch.mjs` turns collector changes into alerts. |
| `server/focus/` | One repo's slice of everything. `repoKey()` matches names across sources. |
| `server/knowledge/` | Decisions, docs, wikis, chat search. |
| `server/inbox/`, `docket/`, `handoffs/` | Tasks for agents, the user's queue, finished work. |
| `server/projects/` | Projects that aren't on GitHub: reports from PCs plus a scan of `/code`. |
| `bridge/ops-hook.mjs` | Claude Code and Antigravity hook. |
| `bridge/ops-projects.mjs` | Finds local-only projects. A script on the PC and a module the server imports. |
| `public/` | One module per view, loaded by `index.html`. They share `/api/state` through the `ops:state` event. |

## When you change something

- New setting: `server/config.mjs`, `.env.example`, the README table, and `unraid/ops-console.xml` if people will set it.
- New file in `public/`: add it to `SHELL` in `public/sw.js`. Any change in `public/`: bump `CACHE` there.
- New data that only the console has: add it to `FILES` in `server/backup/index.mjs`. Never add keys or tokens.
- New alert type: `TYPES` in `server/notify/index.mjs`, sent with `notify(type, { key })`. `key` is what dedupes it.
- Changes to `bridge/` only reach the user when they copy the file to their PC again. Say so in the PR.
- Release: bump `version` in `package.json`.
