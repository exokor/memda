# Changelog

## 0.13.1

- `npx create-memda install` works again on a fresh machine; it no longer fails with `Received null` while looking for an earlier install's home directory.
- Choosing the Claude CLI provider in the setup wizard saves again instead of failing with `Cannot delete property`.
- `create-memda start` runs CTM on a Node whose ABI matches the installed `node_modules`, and refuses by name, pointing at `create-memda update`, when none does.
- `create-memda service` works for an installer-made install: the service carries the install's port, data directory and Node, and `start`, `stop` and `status` control that service.
- A slow Memda native-module check at boot is retried with backoff and reported as a timeout, not as a broken native dependency.
- Every module in the published `create-memda` package loads on its own: CTM's launch guard no longer throws when `@memda/shared` is vendored instead of installed.

## 0.13.0

- Privacy cleanup: placeholder project names in tests replaced with invented generic names, and comments that pointed at private design docs now say what the code does.
- A failed remote worker clear says why in plain words, with one notice per click; the leadless worker group's clear shows its progress.
- An image chip and its send notice always agree.
- A demoted LAN origin keeps its tunnel.
- Test-slot broker: a free slot is granted before the admission expiry refuses.
- New bare-reference ratchet for `design-tag-lint`, with tighter design-tag baselines.

## 0.12.0

- Privacy cleanup: session data, private names and internal design tags removed from code, tests and comments, with synthetic placeholders in fixtures.
- New `real-life-lint` check, run at commit, in the test gate and in `lint:oss`, that refuses real-life examples in tests, code and docs; exceptions need the user's own approval.
- CTM no longer runs out of heap on large Claude transcripts: the token-usage scan and its cache are bounded.
- Remote sessions no longer freeze in a hub-to-machine reconnect loop over the relay.
- Inline `[Image #N]` tokens in the phone and Conv composers; a terminal send delivers its images or refuses, never drops them.
- The Conv catch-up banner can be dismissed and no longer stalls after a push.
- Programs: relaunched and resumed lanes are confirmed or reported, never silent; a lane stuck on an unanswered screen reaches its EM within minutes; unattended sessions answer Claude Code's resume menu.
- Landing queue: expired quarantine rows no longer count as test coverage, a still-red test's quarantine is renewed, and a required privacy guard that did not run refuses admission.
- Test-slot broker: an interactive reserve keeps CPU slots for session gates, and waits behind progressing work keep their admission clock.
- The Memda native-module repair no longer replaces a symlinked workspace `node_modules`.

## 0.11.0

- First public release of CTM and Memda as one open-source repository.
- Install with `npx create-memda install`; the installer and both daemons share one version from this release on.
- Run coding-agent sessions across your own machines from one hub, with paired-machine pairing, review and approvals.
- Keep a private memory and knowledge graph on your machine, shared across your paired machines.

## 0.10.5

- Approve or reject a paired machine's phone pairing request from the hub, which names the machine it is for and keeps watching across restarts.
- Resume a shell session in its folder on the machine that owns it, and read its terminal output from Review.
- Review inactive sessions before cleaning them up, with their worktree and workspace context and a search, at any inactivity age.
- Keep Memda running after a restart that raced its startup, instead of respawning it into its own port.
- Judge an off-goal permission request by its purpose rather than its location, so ordinary system commands are no longer held as out of project.
- Share scoped knowledge automatically across CTM clients, and keep a paired machine's Codex transcript and terminal width steady from the hub.
- Keep CTM's own SQLite locks across its startup checks, so history no longer reports disk I/O errors on Linux machines.

## 0.10.4

- Fix an installed Memda refusing to start, update or reinstall after a reboot or macOS update with `MANAGED_RUNTIME_INVALID`. The recorded runtime fingerprint included the disk's device number, which macOS can renumber; it no longer does, and existing installs verify again without reinstalling.
- Review documents owned by a paired machine from the hub, on desktop and phone, and let the Review page follow the Computers selection.
- Show a paired machine's own recent and default folders when starting a session on it.
- Finish "Sending prompt…" on the hub for prompts sent to a paired machine's session.
- Keep memory sync between machines running when one entry cannot be applied.
- Open long wrapped URLs in the terminal in full.

## 0.10.3 (2026-11-02)

- Work across machines from one hub: Recent Sessions, sidebar search and Standup search list every paired machine's own sessions, with a Computers filter, and a session link from any machine opens that session from the machine that owns it.
- Share Memda memory across paired machines, so each machine sees the same memories and knowledge.
- Send the hub's Claude and Codex skills to paired machines, review skills a machine adds, and keep paired machines updated from the hub.
- Let a session on a paired machine ask to read the hub's sessions and files, run commands on it, or use its browser tools, only after you approve it for an hour or always, for one session or all of them.
- Add DeepSeek Harness as an agent, and let OpenCode sessions switch models while keeping their conversation and wait for you when they need a permission.
- Make backup retention a setting (default 3 days) and add a Stop button for a session's background shell.
- Reduce typing delay and hub CPU use, and improve session restore after restarts.

## 0.10.2 (2026-10-26)

- Run sessions on other machines from one CTM: pair a machine, pick it when starting a session, and sign its coding agents in from the hub page.
- Show each session's own name, as written by Claude or Codex, consistently across the desktop and phone views.
- Keep the model proxy running across CTM restarts so in-flight model calls are not dropped.
- Improve session resume and restore after restarts, background-shell status, worker waits and delegation notices.
- Add publication dates and view counts to blog posts.

## 0.10.1 (2026-10-22)

- Improve Codex session-history rendering and handoff between native and routed models.
- Improve usage accounting, model attribution, and safeguards around agent login prompts.
- Refresh the npm overview with CTM workflows, shared context, and current installation guidance.
- Add illustrated delegation guides covering setup, review, and cost savings.
- Source checkouts accept any Node 24.22.0 or later (previously exactly 25.2.1); `.node-version` stays the recommended version, and the test runners now refuse a `node_modules` tree built for a different Node ABI.

## 0.10.0 (2026-10-21)

- Rename CTM to **Coding Task Manager**, with source and packaged runtime under `packages/ctm/`.

- Prepare separate supported public Node 24.22.0/npm 11.19.1 runtimes while preserving the source checkout's Node 25.2.1 pin.
- Bind install, update, backup, native inspection and recovery to the actual captured runtime and resolved data directories; preserve existing failure evidence when finalization is uncertain.
- Preserve unrelated MCP client configuration and explicit opt-outs during conservative, serialized configuration updates.
- Refresh dependencies and retain reviewed proxy-package patches with reproducible source and provenance checks.
- Build the public container from the complete runtime surface and re-authenticate its retained runtime before application startup.
- Require qualification before the explicit archive publication workflow; directory publication no longer rebuilds after readiness checks.
- Update the website and installation documentation. A new notarized Mac application remains pending.

Published to npm after scoped archive, install, upgrade, restart and native-module qualification.

## 0.1.1 (2026-04-02)

### Fixed
- Correct author metadata in skill and specification documents.
- Deprecate npm 0.1.0 in favour of 0.1.1.

## 0.1.0 (2026-04-02)

### Added
- **Browser-based setup wizard** — auto-detects owner name from `git config` and timezone from system; first visit redirects to `/setup.html` for API key and Slack OAuth
- **`npx create-memda` scaffolder** — zero-prompt install with bundled template
- **Documentation site** — quickstart, configuration, Claude Code integration, skill catalog, API reference
- **README.md** — architecture diagram, quickstart, config table, API overview
- **Claude Code skill registry** — `claude-code-skill.md` for MCP server integration
- **Security hardening** — input validation on setup save, .env injection protection, body size limits, API key format checks, cached `needsSetup()`

### Changed
- Owner-specific values are read from environment variables (`SLACK_OWNER_USER_ID`, `SLACK_OWNER_HANDLE`, `MEMDA_OWNER_NAME`).
- Default data directory is now `~/.memda/data`.
- Test fixtures use synthetic data.

## Pre-release (2026-01 to 2026-04)

### Memda Agent
- Private memory and knowledge graph on your machine, with contradiction detection, a reflect loop and knowledge extraction.
- Pluggable channels — iMessage, Slack DM, and agent-to-agent messaging.
- A chat interface with tool use, confidence scoring and an actions UI.
- Bundled skills (calendar, Slack, email, morning briefing, memory search) and an MCP client for calling external servers.
- A SQLite brain database, ingest and think loops, and conversation persistence.
- Cloud deployment: a container image and an HTTP server.

### Coding Task Manager (CTM)
- Terminal multiplexer for Claude Code sessions
- Rich-text prompt editor with versioning, folders, composite prompts
- Code review module with diff viewer and inline comments
- AI-powered session search and analysis
- Permission manager with natural language rules
- Task dashboard with recurring tasks and live logs
