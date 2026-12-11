# Architecture

This is the onboarding map of the repository: what runs, how the pieces talk, where data
lives, and where to make a change. It describes mechanisms, not every module; when it and
the code disagree, the code wins and this file should be fixed.

## The shape in one picture

```
 Browser (dashboard, /m/ PWA)          Coding agents (claude, codex, ...)
        │  HTTP + WebSocket                    │ PTY            │ MCP (stdio / HTTP)
        ▼                                      ▼                ▼
┌──────────────────────────────────┐    ┌───────────────────────────────────────┐
│ CTM server  (packages/ctm)       │    │ Memda daemon  (memda)               │
│  HTTP route table, WS router     │───►│  HTTP API  /api/memda/*  and /mcp    │
│  sessions + session hosts (PTY)  │    │  scheduler → jobs engine, loops       │
│  worker threads / child workers  │◄───│  skills, channels, adapters           │
│  model proxy, usage ledger       │    │  LLM registry + routing               │
│  supervises Memda               │    │  brain owner / read workers           │
└───────────────┬──────────────────┘    └──────────────────┬────────────────────┘
                ▼                                          ▼
   ~/.memda/data/task-manager.db, core.db,        ~/.memda/data/memda-brain.db
   usage.db, telemetry.db, scrollback, images     (memories, knowledge, jobs, models)
```

Both processes are plain Node.js (`http.createServer`, no web framework), use SQLite through
`better-sqlite3` in WAL mode, and bind to `127.0.0.1` by default. One user, one machine: this
is a personal workbench, not a multi-tenant service.

## CTM: the coding workbench

`packages/ctm/` is the process the user starts (`npm start`). It serves the dashboard
and its API on `CTM_PORT` (default 3456).

**Sessions and terminals.** A session is a coding-agent CLI (Claude Code, Codex, Gemini CLI,
OpenCode, Cursor Agent, Memda, or a shell) running in a PTY. PTYs live in out-of-process
session hosts (`workers/session-host-process.js` and its pool), so restarting the CTM server
does not kill running agents: the new server re-adopts the hosts. Agent-specific behaviour
(launch arguments, resume, transcript location, approval-prompt detection) lives in
[`packages/ctm/providers/`](packages/ctm/providers/) and the agent definitions
in `tools/lib/`. Session-creation logic, including delegated worker sessions, is in
[`lib/session-create/`](packages/ctm/lib/session-create/).

**HTTP API.** Routes are registered in a route table
([`lib/api-router.js`](packages/ctm/lib/api-router.js)) by modules under
[`lib/api/`](packages/ctm/lib/api/) (sessions, worktrees, models, usage, setup,
permissions, ...). Each module exposes `configure(deps)` for its dependencies and calls
`registerApiRoutes()` with exact, prefix, or regex routes. Some handlers still live in the
main server module and are being moved into these modules; a route must exist in exactly one
place (`packages/ctm/tests-integration/api-router-parity.test.js`).

**WebSocket.** The dashboard keeps one WebSocket to CTM. Messages are declared in
[`protocol/`](packages/ctm/protocol/) (`ws-schema.json`, generated docs in
`ws-schema.md`), handlers are registered through `lib/ws-router.js` and
[`lib/ws/`](packages/ctm/lib/ws/), and terminal screen state is streamed as diffed
frames by [`lib/state-sync/`](packages/ctm/lib/state-sync/).

**Off the main thread.** The CTM event loop must stay responsive to keystrokes, so heavy work
runs in [`workers/`](packages/ctm/workers/): a single database owner (writer) worker,
a read pool, a headless-terminal worker, the usage-ledger writer, transcript archiving, online
backups, worktree operations, the shell-command analyser (tree-sitter-bash), and a watchdog.

**Database.** CTM's schema and queries are in the `db` module plus `lib/migrations/`
(versioned `vNN-*.js` steps; the ladder stops at the first failure). Tables are split by
domain (`lib/db-domains.js`): small, latency-critical session state; large append-only
transcript and conversation streams; and telemetry that may lag. All writes go through the
owner worker; reads use the read pool.

**Cost and routing.** [`lib/usage-ledger/`](packages/ctm/lib/usage-ledger/) parses
Claude and Codex transcripts into one row per model call (tokens, cache
reads and writes, list-price cost) and rolls them up by session, task, and model.
[`lib/model-proxy/`](packages/ctm/lib/model-proxy/) is a local proxy with Anthropic-
and OpenAI-Responses-style endpoints; delegated workers get a scoped token whose request,
output-token, and time budgets the proxy enforces (`request-budget.js`). CTM-launched Claude
Code and Codex sessions get a reduced MCP server set by default (the `core` profile).

**Supervising Memda.** `lib/memda-supervisor.js` spawns the Memda daemon, restarts it with
backoff when it crashes, reaps orphaned children, and serves the start, stop, and restart
endpoints (`/api/start/memda`, `/api/stop/memda`, `/api/restart/memda`,
`/api/services/status`). Restart endpoints require an `X-CTM-Restart-Requester` header, and a
CTM restart refuses to interrupt active sessions unless forced.

**Remote access and mobile.** The mobile PWA is in
[`public/m/`](packages/ctm/public/m/). Phone access goes through Microsoft Dev Tunnels,
Cloudflare Tunnel + Access, or Tailscale (`tools/lib/*tunnel*`, `tools/lib/cloudflare-*`), with owner
sign-in and web push notifications.

## Memda: the memory and agent daemon

`packages/agent/` is a long-running daemon on `MEMDA_PORT` (default `CTM_PORT + 1`). Its entry point
is `agent.js`; the HTTP server is `server.js` with route modules in
[`packages/agent/http/`](packages/agent/http/).

**Brain.** The brain is one SQLite database, `memda-brain.db`, with FTS5 full-text indexes
and `sqlite-vec` vectors. The schema and migrations live in [`packages/agent/brain/`](packages/agent/brain/)
(`schema.js` is the fresh-install baseline, `migrations.js` the forward-only ladder), next to
per-domain stores such as `job-store.js`, `inbox-store.js`, and `memories.js`; each surface
store (jobs, inbox, policies, approvals, connections, chat threads) is the only writer of its
tables. Writes go through a single owner process
(`workers/brain-owner-worker.js`) guarded by a cross-process write lock; status and snapshot
reads use a small read-only process pool. Script skills that need to write call back into the
daemon over an internal RPC endpoint instead of taking the lock themselves.

**Process model.** Besides the main thread, Memda runs a fixed set of helpers, each with one
job: the brain owner writer, brain read workers, a `worker_threads` runtime pool per scheduler
lane (job bodies and MCP tool calls run here), an event-loop watchdog, single writers for the
action-memory and coding-journal stores, a telemetry worker, and the shared MCP gateway.
Forked children watch for parent death, because macOS has no `PDEATHSIG`.

**Scheduler and jobs.** [`packages/agent/lib/scheduler.js`](packages/agent/lib/scheduler.js) runs named,
registered system jobs with an interval, a pool (`llm`, `io`, `embedding`, `task`,
`maintenance`, ...), persisted state, catch-up after sleep, and backoff. The system jobs
include:

| Job | What it does |
|---|---|
| `ingest` | Polls enabled adapters (Slack, iMessage, coding-agent memory files, ...) into memories |
| `conversation-subscriber` | Projects coding-session transcripts into memory |
| `think` | Extracts knowledge and relationships from new memories, links entities, consolidates |
| `reflect` | Long-form synthesis and daily summaries |
| `backfill` | Classifies and embeds older memories |
| `memory-consolidation`, `brain-retention`, `daily-backup`, `wal-checkpoint` | Upkeep |
| `model-facts-sync` | Refreshes model context-window and price facts |
| `connections` | Probes each connected integration and records its health |
| `jobs` | The jobs engine (below) |

The work for `ingest`, `think`, `reflect`, and `backfill` lives in
[`packages/agent/loops/`](packages/agent/loops/); despite the directory name these are ordinary scheduler
jobs with no loop of their own. They never call each other; they share state only through
the brain.

The **jobs engine** ([`packages/agent/jobs/`](packages/agent/jobs/)) is the owner-visible scheduled work.
A row in `jobs` has an action (`prompt`, `skill`, or `builtin`), a trigger (`once`,
`interval`, `calendar`), a delivery (`inbox`, `thread`, `silent`), and optionally a required
connection. Each tick the engine asks one decision function (`job-dispatch-decision.js`)
which job may run (backoff, auto-pause after repeated failures, half-open probes, connection
gating) and runs at most one; every dispatch writes one `job_runs` row. A successful run with `inbox` delivery posts one
inbox item; a failed run leaves a run artifact. Slack inbound handling is itself a built-in
system job.

**Skills.** [`packages/agent/skills/`](packages/agent/skills/) loads `SKILL.md` directories from the bundled
set (`skills/_bundled/`), `~/.memda/skills/`, workspace `.memda/skills/`, and plugin
directories. A skill runs as a script (child process, read-only brain handle) or as an agent
(an LLM turn with the skill's tools). Skills have no schedule of their own; a schedule is a
job row.

**Sources, adapters, and channels.** [`packages/agent/sources/`](packages/agent/sources/) parses coding-agent
transcripts (Claude Code, Codex, Gemini, OpenCode). [`packages/agent/adapters/`](packages/agent/adapters/)
ingest external data (Slack, iMessage, ChatGPT and claude.ai exports, plaintext) and
[`packages/agent/channels/`](packages/agent/channels/) carry two-way conversations (Telegram, iMessage).
Adapters and channels are discovered from a `*.plugin.json` manifest next to the module.
Outbound actions (send a message, create an event) go through
[`packages/agent/actions/`](packages/agent/actions/), which applies an action policy and, when needed, an
approval, and records every action in a ledger.

**LLM layer.** [`packages/agent/llm/`](packages/agent/llm/) holds the providers (Anthropic, OpenAI, Google,
DeepSeek, Moonshot, Ollama, LM Studio, MLX, and the Claude and Codex CLIs as backends), each
with a `*.plugin.json` manifest; the model catalog and facts; and routing. `model-roles.js`
maps every task name to one of three roles (`chat`, `coding`, `background`) and resolves which
configured model a call uses, so unattended work can run on a cheaper model.
`cache-policy.js` applies provider-specific prompt caching. Model facts (what a model can do
and costs) and routes (which provider and model Memda actually calls) are kept in separate
tables with separate writers.

**Helper rules.** [`packages/agent/lib/helper-rules/`](packages/agent/lib/helper-rules/) implements
lead-cost routing for coding sessions: a wait watcher and an exploration hand-off that route
work to helper models. Every rule cell records labelled outcomes; a pure evaluator turns the
trailing window into `on`, `off`, or `probe`, so a rule that stops paying for itself switches
itself off, and a spot-check grader samples hand-offs.

**MCP server.** `mcp-server.js` and the tool registry expose memory search, knowledge and
entity queries, cross-session lookup, context hints, and worker delegation to coding agents.
Transports: HTTP at `/mcp` on the Memda port, stdio through `packages/agent/bin/memda-mcp-stdio.js`,
and a shared gateway process that serves many sessions without crossing the daemon's event
loop. On start, Memda registers itself with the MCP clients it detects unless
`MEMDA_MCP_AUTO_CONFIG=0`.

**Coding orchestration.** [`packages/agent/coding/`](packages/agent/coding/) and the coding orchestrator run
Memda as a coding agent itself: tool registry, permission service, shell sandbox, snapshots,
and verification. Shell permission rules use an OpenCode-compatible format
(`~/.memda/permissions.json` or `<project>/.memda/permissions.json`).

## How the two processes talk

- **Browser → Memda goes through CTM.** CTM proxies `/api/memda/*` to the daemon
  (`lib/api/memda-bridge.js`, `lib/memda-client.js`), so the dashboard has one origin and one
  auth boundary. CTM-local Memda endpoints that must work while the daemon is down use the
  `/api/memda/...` spelling.
- **Memda → CTM.** Memda calls CTM's API for session data and actions
  (`packages/agent/lib/ctm-endpoint.js` resolves where CTM is). Delegation is one example: the
  `memda_delegate_implementation` MCP tool calls `POST /api/sessions/delegate`, CTM creates
  the worker session and its budgeted model-proxy token, and the lead polls with
  `memda_worker_status` / `memda_worker_wait`.
- **Through files.** Coding-agent transcripts written by the CLIs are read by both: CTM for
  session history and the usage ledger, Memda for memory.
- **Shared code.** Both import [`packages/shared/`](packages/shared/) (an npm workspace): the plugin host,
  storage contracts, usage and pricing helpers, SQLite ownership and write-lock primitives,
  network guards, and the WebSocket and release protocol definitions.

## Data and configuration locations

| Path | Contents |
|---|---|
| `~/.memda/data/` (`CTM_DATA_DIR`, `MEMDA_DATA_DIR`) | `task-manager.db`, `core.db`, `usage.db`, `telemetry.db` (CTM); `memda-brain.db` (Memda); backups, logs, images, scrollback, session-host state |
| `<repo>/.env` | Provider keys and settings written by the setup page (template: `.env.example`) |
| `packages/agent/memda-config.json` | Memda owner profile, adapters, intervals (created on first run) |
| `~/.memda/config.json` | Plugin list (`plugins`) |
| `~/.memda/skills/` | User skills |
| `~/.memda/permissions.json` | Memda shell permission rules |
| `~/.claude.json`, `~/.codex/config.toml`, `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` | Entries Memda adds for MCP auto-configuration |

## Extension points

The [plugin host](packages/shared/plugin-host/README.md) is shared by both processes. A plugin is a
module with `activate(api)`; plugins come from `~/.memda/config.json`, `MEMDA_PLUGINS`, or
installed packages with a `memda` manifest. API version 1 lets a plugin:

- register credential detectors and auth methods (gateway discovery at boot, setup UI);
- register managed MCP servers for the shared gateway;
- add restricted hosts and dev-network allowlist entries;
- add Memda chat tools and prompt fragments;
- add skill directories and MCP-based skill suggestions;
- override approval risk levels for tool-name patterns;
- mark CLI wrappers that the Google Workspace router should not treat as the real `gws`.

With no plugins configured every registry is empty and core behaves as shipped. Core code
never imports a plugin's files; a plugin depends only on this API.

Separately, Memda's providers, adapters, and channels are manifest-described modules
([`packages/agent/plugins/`](packages/agent/plugins/) validates the manifests), and skills are directories.
Adding one of those does not require editing a central list.

## Frontend

The dashboard ([`packages/ctm/public/`](packages/ctm/public/)) is static HTML,
CSS, and JavaScript with no bundler or build step. Pages load ordinary `<script>` files from
`public/js/` in a fixed order; modules share state through a small set of window-level
namespaces. xterm.js is vendored. The server serves a snapshot of `public/` taken at boot, so
frontend changes need a restart (dev instances serve files live). Other pages: `setup.html`,
`prompts.html`, `usage.html`, and the mobile app under `public/m/`.

## Design guardrails

- **Coordinate through data, not through a manager.** Jobs and loops share state through the
  brain and the scheduler; no LLM "coordinator" decides which job runs. Registries (skills,
  harnesses, triggers, sources, auth profiles) are flat lookups that plug into existing
  dispatch, not layers above it.
- **Skills are the unit of agency.** No planner-agent-calls-executor-agent role play; skills
  that need to cooperate do it through memory and inbox items. Tools are scoped per skill
  rather than chosen at run time from hundreds of options. Known exceptions: the coding
  controller layer under `packages/agent/coding/` and the orchestrator's planner, executor, and
  reviewer pipeline.
- **One writer per table, one decision function per policy.** Job dispatch, retries, and
  health each have one implementation that callers ask, rather than re-deriving state.
- **Keep the main thread free.** In both processes, database writes, heavy reads, and
  job bodies run in workers; the main thread handles I/O and dispatch.
- **Fail visible.** Every `catch` either rethrows, handles, reports, or carries an
  `/* expected: <reason> */` comment; a lint enforces it.

## Repository layout

| Path | What lives there |
|---|---|
| `packages/ctm/` | CTM server (`server.js`, `server/`, `server-state.js`), `lib/` (domain modules, `api/`, `ws/`, `state-sync/`, `usage-ledger/`, `model-proxy/`, `session-create/`, `migrations/`), `providers/`, `workers/`, `protocol/`, `public/` |
| `packages/agent/` | Memda daemon: `brain/`, `jobs/`, `loops/`, `skills/`, `llm/`, `adapters/`, `channels/`, `sources/`, `actions/`, `coding/`, `http/`, `tools/lib/`, `workers/`, `tools/` (MCP stdio entry) |
| `packages/shared/` | Code used by both, including `plugin-host/` and `storage/` |
| `packages/installer/` | `create-memda`: thin installer (clone/download, `npm ci`, start/stop/doctor/update/uninstall) |
| `docs/site/` | Documentation site (Astro Starlight; content in `src/content/docs/`) |
| `tools/` | Dev launcher (`dev.sh`), test gate, lints, publishing, maintenance scripts |
| `lint/`, `tests/`, `tests-integration/` | Repo-level lint baselines and tests for the tooling itself |

## Tests and tooling

- **Runner.** Node's built-in test runner, launched through each project's runner:
  `packages/ctm/bin/run-test-suite.js` and `packages/agent/tests/run-hermetic.js`. Both run
  files with an isolated `HOME`, data directory, and temp directory, so tests never touch a
  real installation.
- **Tiers by directory.** `tests/` (unit: hermetic, mock timers, in-memory SQLite),
  `tests-integration/` (real child processes and timers), `tests-e2e/` (browser and
  end-to-end), plus `tests-slow/`. Select with `--tier unit|integration|e2e`.
- **Flakes.** A failing file is rerun once in isolation; a pass on rerun is reported as
  `FLAKY` and recorded, not hidden. Known-flaky tests are quarantined with evidence in
  `<project>/tests/quarantine.json` (`tools/deflake.sh` produces the evidence).
- **Lint chains.** `npm run lint` in each project runs a set of ratchet lints (file size,
  silent catches, dependency rules, env-flag reads, source pins, ...). Ratchets only move down;
  baselines and goldens are changed only by their regeneration scripts, in isolated commits.
- **Commit gate.** `bash tools/test-gate.sh --commit` selects the affected tests and lints for
  a change. [AGENTS.md](AGENTS.md) has the full rules.
- **Dev instances.** `bash tools/dev.sh` starts CTM and Memda on free ports with a separate
  data directory (empty, or a read-only snapshot with `--refresh`), so you can test without
  touching the instance you use every day.
