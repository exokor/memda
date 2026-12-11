# Features

[中文版](FEATURES.zh-CN.md)

This project has two products that work together:

- **CTM (Coding Task Manager)** is a browser-based task manager and terminal multiplexer for AI coding agents.
- **Memda** is a local-first personal AI agent. It builds a searchable "second brain" from your work data and exposes it to chat, scheduled jobs, and your coding agents over MCP.

Everything runs on your own machine. Data lives in local SQLite databases (default `~/.memda/data`). LLM providers and integrations talk only to their own services.

> Labels: **(opt-in)** is off by default and needs a flag or configuration. **(experimental)** is new or still changing. **(macOS)** needs macOS.

---

## Part 1: CTM, Coding Task Manager

### 1.1 Supported coding agents
- **First-class launchable agents**: Claude Code, Codex, Gemini CLI, OpenCode, Cursor Agent, Memda, and a plain shell.
- **Approval-prompt detection** for many agent CLIs: Claude Code, Codex (CLI and MCP), Cursor, OpenCode, Gemini, Kimi, Amazon Q, Aider, Cline, and Copilot.
- **Agent CLI version check and auto-update**, with an upgrade planner.
- **Hook installer** for Claude Code, Codex, and OpenCode, plus a bundled skill installer for Claude Code and Codex.
- **Codex integration**: app-server client, approval bridge, and session-store pruning.
- **Claude Desktop import**: fork a Claude Desktop conversation into a resumable Claude Code session.

### 1.2 Sessions and the terminal multiplexer
- **Browser terminal**: node-pty on the server and xterm.js in the browser, over WebSocket. Run many agents side by side.
- **Sessions survive restarts.** Out-of-process session hosts are handed off and re-adopted when the server restarts.
- **Scrollback archive and history replay**, backed by a paged conversation store.
- **Resume and restore**, including rebuilding a session from its stored transcript.
- **Session search**: keyword search plus AI-powered search across all session history.
- **AI auto-titling.** Renames are mirrored back to the provider's own session.
- **Session standup**: a command center that shows which sessions need attention or are waiting on you.
- **Projects and workspaces**: auto-discovery, grouping, and repointing a session to another directory.
- **Per-session git status, token usage, and context-window chips.**
- **Native sub-agent tree**: an agent's sub-agents appear as sidebar rows with a review pane.
- **Image paste and attachments**, dictation input, session export, and starring.

### 1.3 Worktrees
- **Git worktree panel**: create, sync, merge, open a PR, prune, adopt, and recover.
- **Status at a glance**: Ready to merge, Behind main, and Dirty.

### 1.4 Prompts
- **Prompt library**: rich-text editor with folders, tags, version history, diffs, and backups.
- **Send to any session** in one click. Submission is exactly-once, with recovery.
- **Prompt harvest**: pull reusable prompts out of past session history.
- **Usage statistics**: which prompts were used, in which sessions, and how often.
- **Autocomplete** for prompts and skills, plus a prompt copilot panel.

### 1.5 Prompt queue
- **Batch prompts** and send them to a session one at a time. Idle and completion detection decides when to send the next one.
- **Persisted to SQLite**, so the queue survives restarts. It is also available on mobile.

### 1.6 Approvals and permissions
- **Shadow Approver**: learns from your approval history and auto-answers safe permission prompts. Each AI decision carries a confidence score.
  - Tabs: Pending, Learned Rules, Decisions, History Scan, and Blocklist.
- **Bash command analysis** with tree-sitter-bash, used for scoped risk decisions.
- **Rules with risk tiers** (low, medium, high), scoped per project or globally.
- **Rule refinement**: consolidate similar rules and refine them with AI.
- **Permission manager**: search and filter rules, and import or export Claude Code settings files.
- **Safety rails**: blocklist, auto-approval verifier, circuit breaker, and an audit ledger.
- **Approve from your phone** via web push.

### 1.7 Code review
- **Review panel** with inline diffs and comments across multiple repositories, untracked files included.
- **Document review**: comment on rendered Markdown or HTML blocks, and edit the working file.
- **Send a review to a coding session** so the agent implements the feedback. Review also works on mobile.

### 1.8 Mobile and remote access
- **Mobile PWA at `/m/`**: agents, status, search, Memda, and the queue. Includes an offline outbox and auto-reconnect.
- **QR-code phone pairing** and web push notifications.
- **Tunnels**: Microsoft Dev Tunnels, Tailscale (with certificate supervision), and Cloudflare Tunnel + Access.
- **Owner sign-in**: Microsoft OIDC and device credentials.
- **Multi-machine sync and instance switcher.** **(opt-in)**

### 1.9 Insights, usage, and cost
- **Session insights**: AI analysis of your agent usage, with workflow and cost recommendations.
- **Usage accounting** by session, prompt, task, agent, and model, with cache accounting and pricing tables.
- **Budget and billing reports**, a context-window budget, and a built-in OpenTelemetry (OTLP) receiver.

### 1.10 Model routing and delegation
- **Models tab**: model registry, health, gateways, workflows, policies, and measurements.
- **Local model proxy** with Anthropic-style and OpenAI Responses-style endpoints, request budgets, and telemetry.
- **Switch the lead model mid-session** in Claude Code and Codex.
- **Delegated workers**: hand a brief to a worker agent with a chosen model, effort, and sandbox profile. The worker returns a report.
- **Smart routing** across models and agents. **Helper rules** route work to cheaper helper models, checked by a spot-check grader. **(experimental)**

### 1.11 Reliability and operations
- **Restart guard**: refuses to interrupt active sessions unless forced.
- **SQLite owner-writer worker with a read pool**, online backups, and a backups panel.
- **Watchdog and dead-man monitoring**, plus a set of diagnostics endpoints.
- **Update check and apply** from the UI.

---

## Part 2: Memda, personal AI agent

### 2.1 Data sources and ingestion
- **Slack**: OAuth connect, incoming mentions, DMs, and history, with crash-safe cursors, full-history backfill, and live search and thread reading. **(opt-in)**
- **Google Workspace**: Calendar, Gmail, and Drive for multiple accounts, via the `gws` CLI.
- **macOS Calendar (EventKit)**: Google, iCloud, and Outlook calendars, with incremental sync. **(macOS, opt-in)**
- **macOS Mail**: inbox triage, reply drafting, and sending. **(macOS)**
- **iMessage**: reads the local Messages database. **(macOS)**
- **Coding-agent history**: imports Claude Code, Codex, Gemini, and OpenCode session transcripts into memory.
- **Chat exports**: ChatGPT and claude.ai export adapters, plus a plaintext adapter.
- **File ingest**: import a folder of text, code, or CSV files using glob filters.
- **Webhook ingestion** endpoint.
- **Connection health**: periodic probes. When a connection is degraded or needs reconnecting, the jobs that depend on it are paused.
- **Plugin system**: adapters, channels, and LLM providers are manifest-validated plugins. Separately, a small plugin host lets CTM and Memda load environment-specific extensions (credential detectors, managed MCP servers, chat tools, skill directories, approval risk overrides, network policy) from `~/.memda/config.json` or `MEMDA_PLUGINS`. See `packages/shared/plugin-host/README.md`.

### 2.2 Brain: memory and knowledge graph
- **Local SQLite brain**: WAL mode, FTS5, a single writer worker, and a pool of readers.
- **Hybrid search**: full-text search, BM25, and embeddings.
- **Knowledge extraction**: facts and relationships with speaker attribution. Consolidation confirms, supersedes, or adds facts and detects contradictions.
- **Entity linking and normalization**, a knowledge timeline, and entity graph queries.
- **People intelligence**: people, relationships, and communication patterns.
- **Background loops**: think (extraction), reflect (long-form synthesis and daily summaries), backfill (classify and embed old memories), and hourly consolidation.
- **Retention and privacy**: age-based pruning, daily backups, and memory delete and purge.

### 2.3 Chat
- **Grounded chat with citations**, answered from your own data. Streams over SSE and keeps persistent threads.
- **Tool use**: shell, file read and write, patching, LSP, browser automation, and any configured MCP server.
- **Attachments**, dictation refinement, and response-language handling.
- **Workflow routing**: matches a request to a stored workflow and runs it.

### 2.4 Skills (14 bundled)
A skill is a `SKILL.md` file with YAML frontmatter. It runs as a script, an agent, or a CTM-manager skill, and can carry per-skill auth profiles and come from a remote skill registry.

| Skill | Purpose |
|---|---|
| `morning-briefing` | Calendar, Slack, tasks, and open questions in one briefing |
| `weekly-reflection` | Weekly patterns, decisions, and follow-ups |
| `memory-search` | Multi-query memory search with a summary |
| `email-digest` | Mail triage and reply drafting **(macOS)** |
| `google-calendar` | EventKit calendar sync **(macOS)** |
| `gws-workspace` | Google Calendar, Gmail, and Drive via `gws` |
| `slack-backfill` | Full Slack history backfill |
| `file-ingest` | Folder to memories |
| `coding-agent` | Decompose, execute via Claude Code, verify, and deliver |
| `query` | CTM session summary |
| `skill-creator` | Scaffold a new skill |
| `install-skill` | Install skills from a remote registry |
| `model-facts-sync` | Model context-window and cost facts from LiteLLM |
| `meta-harness-proposer` | Propose harness improvements from run traces **(experimental)** |

Skills run on a schedule only when you configure one.

### 2.5 Jobs and the scheduler
- **Data-driven jobs engine**. Actions are prompt, skill, or built-in. Triggers are once, interval, or calendar. Results are delivered to the inbox, a thread, or nowhere (silent).
- **Failure policy**: backoff, auto-pause after repeated failures, and half-open probes.
- **Catch-up after sleep**, run history, run-now, and run artifacts.
- **Resource governor, zombie detection with self-healing, and checkpoint/resume.**

### 2.6 MCP server (38 tools)
- **Transports**: stdio (`packages/agent/bin/memda-mcp-stdio.js`, with a read-only fallback), HTTP (`/mcp`), and a shared gateway that serves one process to many sessions.
- **Memory**: `search_memories`, `remember`, `ask_memda`, `entity_search`, `entity_graph`, `knowledge_query`, `knowledge_timeline`, `list_people`, `get_brief`, and `brain_stats`.
- **Context routing**: `memda_context_hint`, `memda_lookup_context`, `memda_route_query`, `memda_user_profile`, `memda_postflight_check`, `memda_context_pack`, and others.
- **Coding sessions**: `memda_search_sessions`, `memda_get_session`, `memda_ctm_context`, and a session diary.
- **Live sources**: Slack search and thread reading, and iMessage search **(macOS)**.
- **Worker delegation**: delegate an implementation task, then check, stop, or resume the worker.
- **Plugin hooks** for Claude Code and Codex that write session memory automatically.
- **MCP client**: Memda can call external MCP servers, such as Slack and GitHub.

### 2.7 Channels and outbound actions
- **Channels**: iMessage **(macOS)** and Telegram.
- **Outbound actions with policy and approvals**: Slack, mail, calendar, reminders, notifications, and SMS. Every action is logged in a ledger.

### 2.8 Coding orchestration
- **Memda as a coding agent**: turn loop, tool registry, permission service, shell sandbox, snapshots, and a verification ladder.
- **Shell permission rules** in an OpenCode-compatible format (`~/.memda/permissions.json` or `<project>/.memda/permissions.json`).
- **External agent runners**: Claude Code, Codex, and Gemini.
- **Project memory**, `AGENTS.md` bootstrap, LSP integration, and front-end/browser verification.

### 2.9 LLM providers and model management
- **Providers**: Anthropic, OpenAI, Google, DeepSeek, Moonshot, Ollama, LM Studio, and MLX. The Claude CLI and Codex CLI can also serve as backends.
- **Gateways**: Portkey and custom gateway headers.
- **Model catalog** with cost and context facts, a routing policy, fallback chains, retries, and backpressure.
- **Usage and cost accounting.**

### 2.10 Evaluation **(experimental)**
- **Benchmarks**: SWE-bench (Docker), HumanEval, and LiveCodeBench.
- **Comparisons and recall**: head-to-head model comparison and knowledge-recall evals.
- **Weekly eval loop and promotion gating.** **(opt-in)**

### 2.11 Security and reliability
- **Secret redaction, an SSRF guard, an external-network guard, and audit logs.**
- **Usage telemetry** **(opt-in)**: off by default, with no built-in endpoint. To enable pseudonymous usage events (no message content or API keys), set `MEMDA_TELEMETRY=1` and `MEMDA_TELEMETRY_URL`.
- **Process health**: liveness and readiness checks, crash-loop backoff, and a SQLite connection budget.

---

## Part 3: Install and deploy

- **Thin installer** (`create-memda`, macOS only in v1): `install [dir]` fetches the source into `~/memda-oss/source` and runs `npm ci`. Other commands: `update`, `start`, `stop`, `status`, `doctor`, and `uninstall`. Data lives in `~/memda-oss/data`, apart from any existing `~/.memda`. No LaunchAgent is installed.
- **From a clone**: `npm ci` then `npm start`. CTM starts and supervises Memda.
- **MCP auto-configuration** for the coding-agent clients Memda finds. Set `MEMDA_MCP_AUTO_CONFIG=0` to opt out.

## Requirements

- **Node.js** 24.22.0 or later. A source checkout accepts any version at or above that minimum; `.node-version` names the recommended one.
- **OS**: macOS. v1 supports macOS only; features that need macOS-specific APIs are labeled **(macOS)**.
- **Native dependencies**: `node-pty`, `better-sqlite3`, `koffi`, and `puppeteer`.
- **An LLM provider**: an API key, a CLI login (Claude or Codex), or a local model (Ollama, LM Studio, or MLX).
- **Optional accounts**: Slack, Google Workspace (`gws` CLI), Telegram, and a tunnel provider for phone access.
