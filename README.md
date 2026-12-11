# CTM + Memda

A local workbench for running and supervising AI coding agents, plus a personal memory and
agent daemon that those agents (and you) can query.

- **CTM** (Coding Task Manager) is a browser dashboard and terminal multiplexer. It launches
  Claude Code, Codex, Gemini CLI, OpenCode, and Cursor Agent sessions, keeps them alive
  across restarts, surfaces their permission prompts, manages git worktrees, and records what
  every model call costs.
- **Memda** is a daemon that builds a local, searchable memory from your coding sessions and
  any sources you connect. It answers questions in a chat UI, runs skills and scheduled jobs,
  and exposes its memory to your coding agents over MCP.

Everything runs on your machine. State lives in local SQLite databases under
`~/.memda/data`; network traffic goes to the LLM providers and integrations you configure.
Usage telemetry and remote feedback upload are off by default, and there is no built-in
endpoint: to enable telemetry, set `MEMDA_TELEMETRY=1` and `MEMDA_TELEMETRY_URL`. See
[Telemetry](docs/site/src/content/docs/guides/configuration.md#telemetry).

## Features

### Sessions and approvals
- Browser terminals (node-pty + xterm.js over WebSocket) for many agents side by side.
  Sessions run in out-of-process session hosts and are re-adopted when the server restarts.
- History replay, keyword and AI-assisted search across sessions, AI auto-titling, and a
  standup view of the sessions that are waiting on you.
- Permission prompts are detected for many agent CLIs (Claude Code, Codex, Cursor,
  OpenCode, Gemini, Kimi, Amazon Q, Aider, Cline, Copilot) and can be answered from the
  dashboard or your phone.
- Shadow Approver: learns from your past approvals and can auto-answer prompts it rates as
  safe. Bash commands are parsed with tree-sitter; rules carry a low/medium/high risk level
  and a project or global scope; a blocklist, a verifier, and an audit ledger sit around it.

### Worktrees, prompts, and review
- Worktree panel: create, sync, merge, open a PR, prune, and recover git worktrees.
- Prompt library with folders, tags, and version history; a prompt queue that sends prompts
  one at a time as the session goes idle.
- Review panel with inline diffs and comments across repositories; send the review back to a
  session for the agent to implement.

### AI cost and model routing
- **Usage ledger**: every model call is recorded with input, output, cache-read, and
  cache-write tokens and a cost estimate at list price, rolled up by session, task, agent,
  and model ([`packages/ctm/lib/usage-ledger/`](packages/ctm/lib/usage-ledger/)).
- **Delegation to worker models**: a lead session can hand a brief to a worker agent on a
  cheaper model (the `memda_delegate_implementation` MCP tool). Workers call models through
  a local proxy that enforces per-worker request, output-token, and time budgets
  ([`packages/ctm/lib/model-proxy/`](packages/ctm/lib/model-proxy/)).
- **Lean MCP context**: CTM-launched Claude Code and Codex sessions start with a `core` MCP
  profile (only the `memda` and `codebase-memory-mcp` servers) instead of every server in
  your global config. Opt up per session or with `CTM_MCP_PROFILE=full`.
- **Cheaper background work**: unattended tasks (titles, summaries, knowledge extraction,
  approval checks) resolve to a separate `background` model role, which you can point at a
  smaller model ([`packages/agent/llm/model-roles.js`](packages/agent/llm/model-roles.js)). Memda's own
  provider calls use prompt caching where the provider supports it.
- **Helper rules** (experimental): a wait watcher and an exploration hand-off route parts of
  a lead session's work to helper models. Each rule tracks its outcomes and switches itself
  off when it stops paying for itself; you can veto or re-enable a rule in the Models tab
  ([`packages/agent/lib/helper-rules/`](packages/agent/lib/helper-rules/)).
- Models tab: provider and gateway registry, health, routing policy, and fallback chains.

### Memory and search
- Memda imports Claude Code, Codex, Gemini, and OpenCode transcripts, and optionally Slack,
  Google Workspace (through the `gws` CLI), macOS Calendar, Mail, and Messages, ChatGPT and
  claude.ai exports, and folders of files.
- Background jobs extract facts and relationships, link entities, and consolidate
  duplicates. Search combines SQLite FTS5 and vector embeddings.
- An MCP server (stdio and HTTP) gives coding agents memory search, cross-session lookup,
  and worker-delegation tools.
- Chat in the dashboard answers from your own data with citations and can call local tools
  and any MCP server you configure.

### Skills and jobs
- A skill is a directory with a `SKILL.md` (YAML frontmatter plus instructions) that runs as
  a script or as an LLM agent. Bundled skills live in
  [`packages/agent/skills/_bundled/`](packages/agent/skills/_bundled/); your own go in `~/.memda/skills/`.
- Bundled skills run only when you trigger them. To run one on a schedule, create a job:
  a job has a prompt, skill, or built-in action; a once, interval, or calendar trigger; and
  delivers its result to the inbox, a chat thread, or nowhere. Failing jobs back off and
  auto-pause.

### Mobile
- A mobile PWA at `/m/` for sessions, approvals, search, the prompt queue, and Memda chat,
  with web push notifications and QR-code pairing.
- Remote access through Microsoft Dev Tunnels, Cloudflare Tunnel + Access, or Tailscale.

## Requirements

| | |
|---|---|
| OS | macOS. v1 supports macOS only. |
| Node.js | 24.22.0 or later (`engines.node` in `package.json`). [`.node-version`](.node-version) names the recommended version (currently 25.2.1, the one the maintainers test daily); `fnm use` and `nvm use` pick it up. `npm ci` refuses anything older than the minimum. Native modules are built for the Node you ran `npm ci` with, so run CTM and the tests under that same Node, or run `npm rebuild` after switching. `fnm install`, `nvm install`, and Homebrew all work. |
| Build tools | Usually none. `node-pty` ships macOS prebuilt binaries and `better-sqlite3` tries a prebuilt binary first. If no prebuilt binary matches your Node version, `npm ci` falls back to compiling, which needs the Xcode Command Line Tools (`xcode-select --install`). `create-memda doctor` warns when they are missing. |
| LLM access | At least one of: an Anthropic or OpenAI API key, a logged-in Claude Code or Codex CLI, or a local model server (Ollama, LM Studio, MLX) |
| Coding agents | The CLIs you want to launch (`claude`, `codex`, `gemini`, `opencode`, `cursor-agent`), installed and on your `PATH` |

## Quick start

macOS only (v1), Node.js 24.22.0 or later. Pick one path.

**Installer** (once the package is published; see the installer README for the `--repo` and
`--source` options):

```bash
npx create-memda install     # fetches the source into ~/memda-oss/source and runs npm ci
npx create-memda start       # starts CTM, which starts Memda, in the background (port 3456)
```

It keeps its data in `~/memda-oss/data`, so it never touches an existing `~/.memda`. It does
not register a LaunchAgent: after you restart your Mac, run `start` again. `update` replaces the
source and re-runs `npm ci`; stop the service first. See
[`packages/installer/README.md`](packages/installer/README.md) for `update`, `stop`, `status`,
`doctor` and `uninstall`.

**From a clone:**

```bash
git clone <repo-url> memda && cd memda
fnm use            # or: nvm use (reads .nvmrc); any Node >= 24.22.0 also works
npm ci             # one install for every workspace
npm start          # runs node packages/ctm/server.js
```

In the clone path, `npm start` runs the CTM server in the foreground. CTM starts and supervises the Memda
daemon; you do not start Memda yourself.

Open **http://localhost:3456/setup.html** to add a provider key or choose a CLI login, set
your name and timezone, and connect optional integrations. Then work from
**http://localhost:3456**.

On Windows, run the install inside WSL2: see [Windows 11 + WSL2 setup](packages/ctm/docs/windows-wsl-setup.md) for systemd, nvm, the per-user install, proxy, phone access and pasting from Firefox.

To run a local model (Ollama, LM Studio, vLLM), see [Local models](packages/ctm/docs/local-models.md).

Memda runs as its own process. Stop it with `npm run stop`, then stop CTM with Ctrl+C.
`curl -s http://localhost:3456/api/services/status` shows both services.

### What it changes outside the checkout

- Databases, logs, and backups go to `~/.memda/data` (override with `CTM_DATA_DIR` and
  `MEMDA_DATA_DIR`; the installer sets both to `~/memda-oss/data`). Settings entered on the
  setup page are written to `.env` at the repository root (see [`.env.example`](.env.example));
  for an installer-made install that is `~/memda-oss/source/.env` (`update` carries it over).
- Memda registers itself as an MCP server with the coding clients it finds (Claude Code,
  Codex, Cursor, Windsurf, Claude Desktop) and adds a short memory-routing block to
  `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. Set `MEMDA_MCP_AUTO_CONFIG=0` to opt out. The registered stdio bridge finds its instance's
  port through `packages/agent/.mcp-endpoint.json` (inside the checkout, gitignored), which
  Memda writes whenever it runs MCP auto-config.
- When you turn on live session status in the dashboard, CTM installs hooks into the Claude
  Code, Codex, or OpenCode configuration.

## Ports

| Service | Default | Variable |
|---|---|---|
| CTM dashboard and API | `3456` | `CTM_PORT` |
| Memda API and MCP endpoint (`/mcp`) | `CTM_PORT + 1` (`3457`) | `MEMDA_PORT` |
| OAuth proxy | `3459` | `OAUTH_PROXY_PORT` |
| Native-lead listener (loopback HTTPS) | OAuth proxy port + 1 (`3460`) | follows `OAUTH_PROXY_PORT` |
| MCP gateway | `3458` | `MEMDA_MCP_GATEWAY_PORT` |

The OAuth proxy, the native-lead listener, and the MCP gateway are helper listeners that
Memda or CTM starts. Their defaults do not follow `CTM_PORT`, so a second instance on the same
machine needs its own `OAUTH_PROXY_PORT` and `MEMDA_MCP_GATEWAY_PORT` (the installer sets them to
`CTM_PORT + 2` and `CTM_PORT + 4`, which puts the native-lead listener at `CTM_PORT + 3`; it also
points the gateway's admin token file into the install's data directory). CTM binds to `127.0.0.1` unless you set `CTM_HOST`. CTM proxies
`/api/memda/*` to the Memda daemon, so the browser only talks to CTM.

## Configuration

The setup page covers most settings. For environment variables, the Memda config file, and
integration setup, see the
[configuration guide](docs/site/src/content/docs/guides/configuration.md). Common variables:

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Anthropic API key (not needed with a CLI login or a gateway) |
| `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS_B64` | Send Anthropic calls through a gateway |
| `CTM_PORT`, `MEMDA_PORT`, `CTM_HOST` | Listeners |
| `CTM_DATA_DIR`, `MEMDA_DATA_DIR` | Data directories (default `~/.memda/data`) |
| `CTM_MCP_PROFILE` | MCP profile for CTM-launched sessions: `core` (default), `full`, or `none` |
| `MEMDA_MCP_AUTO_CONFIG` | `0` stops Memda from writing MCP and instruction entries into client configs |
| `MEMDA_TELEMETRY`, `MEMDA_TELEMETRY_URL` | Usage telemetry is off by default; set `MEMDA_TELEMETRY=1` and an ingest URL to enable it |

## Plugins

CTM and Memda share a small plugin host for environment-specific behaviour that should not
live in core: credential detectors and auth methods, managed MCP servers, Memda chat tools
and prompt fragments, skill directories, approval risk overrides, and network policy. List
plugins in `~/.memda/config.json` (`{ "plugins": ["/path/to/plugin"] }`) or in
`MEMDA_PLUGINS`. The API is documented in
[`packages/shared/plugin-host/README.md`](packages/shared/plugin-host/README.md).

With the installer, `create-memda install --plugin <spec>` (repeatable) or, later,
`create-memda plugin add <spec>` installs a plugin into `<install>/plugins`, where `update`
keeps it; `<spec>` is anything `npm install` accepts. A plugin runs with your privileges, so
install only specs you trust. See [`packages/installer/README.md`](packages/installer/README.md#plugins).

Memda also loads its LLM providers, ingestion adapters, and channels (Telegram, iMessage)
as modules described by a `*.plugin.json` manifest next to each module.

## Architecture

Two Node.js processes, no web framework. CTM (`packages/ctm/`) serves the dashboard,
owns the PTYs, and keeps session state in SQLite. It supervises Memda (`packages/agent/`), which owns
the memory database, the scheduler and jobs engine, skills, channels, LLM routing, and the
MCP server. The frontend is plain HTML, CSS, and JavaScript with no build step. Code used by
both lives in `packages/shared/`.

[ARCHITECTURE.md](ARCHITECTURE.md) covers the process model, how the two processes talk,
data locations, extension points, and the repository layout.

## Development

```bash
bash tools/dev.sh --fresh                              # throwaway instance: free ports, empty DBs
(cd packages/ctm && npm test)                 # CTM lint chain + tests
(cd packages/agent && npm test)                              # Memda lint chain + tests
(cd packages/ctm && node bin/run-test-suite.js --tier unit)
(cd packages/agent && node tests/run-hermetic.js --tier unit)
```

Develop against a `tools/dev.sh` instance rather than the instance you use day to day: it picks
free ports and a separate data directory and prints the URL to use. Tests use Node's built-in
test runner. [AGENTS.md](AGENTS.md) describes test tiers, quarantine rules, and the commit
gate (`bash tools/test-gate.sh --commit`). Contribution guidelines are in
[CONTRIBUTING.md](CONTRIBUTING.md). Git hooks are not installed by `npm ci`; run
`bash tools/install-hooks.sh` once if you want the pre-commit and commit-msg checks locally. Large source files are split into an entry plus sections;
see [docs/contributing/split-files.md](docs/contributing/split-files.md) before editing one. What CI runs, and how to reproduce it locally, is in
[docs/contributing/ci.md](docs/contributing/ci.md).

## License

[MIT](LICENSE)
