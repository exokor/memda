---
sidebar:
  order: 2
title: Configuration
---

CTM and Memda are configured from four places. Most people only need the first one.

| Where | What it holds |
|---|---|
| The **Setup** page in the dashboard (`http://localhost:3456`, nav item "Setup") | Provider keys, owner name, integrations. It writes the `.env` file below. |
| `.env` at the repository root | Environment variables loaded at startup. Variables already set in your shell win. |
| `packages/agent/memda-config.json` | Memda daemon settings (owner, adapters, loop intervals). Created on first run and gitignored. |
| `~/.memda/config.json` | The `plugins` list for the shared plugin host. |

For an installer-made install the repository root is `~/memda-oss/source`, so the file is
`~/memda-oss/source/.env`. `update` carries `.env` (and the MCP endpoint record) over when it replaces `source/`.

## The data directory

Databases, logs, backups, and attachments live in one directory.

| Variable | Default | Notes |
|---|---|---|
| `CTM_DATA_DIR` | `~/.memda/data` | CTM resolves `CTM_DATA_DIR`, then `MEMDA_DATA_DIR`, then the default. |
| `MEMDA_DATA_DIR` | `~/.memda/data` | Memda's brain database and backups. |

Set both to the same value to move everything. The installer sets both to `~/memda-oss/data`
so it never shares data with a hand-run checkout.

## Ports and binding

| Variable | Default | Description |
|---|---|---|
| `CTM_PORT` | `3456` | Dashboard and API. |
| `MEMDA_PORT` | `CTM_PORT + 1` | Memda API and MCP endpoint (`/mcp`). |
| `OAUTH_PROXY_PORT` | `3459` | Local OAuth proxy helper. The native-lead listener uses this port plus one. |
| `MEMDA_MCP_GATEWAY_PORT` | `3458` | Local MCP gateway. The installer sets it to `CTM_PORT + 4`. |
| `CTM_HOST` | `127.0.0.1` | Bind address. Unsafe values are ignored with a warning. |

If you run a second instance on the same machine, give it its own `OAUTH_PROXY_PORT` and `MEMDA_MCP_GATEWAY_PORT` as well.

## Models and providers

Memda needs at least one model source. Pick one:

- **Provider API key.** Add it on the Setup page, or put it in `.env`. The Setup page offers
  Anthropic, OpenAI, Google Gemini, DeepSeek, Moonshot / Kimi, Z.AI, TypeSafe AI, and Ollama (local).
- **A logged-in CLI.** The built-in auth methods are `api_key`, `claude_cli`, `codex_cli`,
  `gemini_cli`, and `oauth_proxy`. If you already use Claude Code or Codex, you may not need a key.
  The `gemini_cli` method refreshes a token your own `gemini` CLI created by reusing the OAuth client
  identity published inside the locally installed `@google/gemini-cli` package. That is the Gemini CLI's
  public client identity, not one registered to Memda. Reading it is on by default; set
  `MEMDA_GEMINI_CLI_OAUTH=0` to stop Memda reading the installed CLI.
- **A local model server** such as Ollama, LM Studio, or MLX. Ollama defaults to
  `http://localhost:11434`; override with `OLLAMA_BASE_URL`.

| Variable | Description |
|---|---|
| `ANTHROPIC_API_KEY` | Anthropic API key. Not needed with a CLI login or a gateway. |
| `ANTHROPIC_BASE_URL` | Send Anthropic calls through a gateway (for example Portkey). |
| `ANTHROPIC_AUTH_TOKEN` | Bearer token for the gateway. |
| `ANTHROPIC_CUSTOM_HEADERS_B64` | Base64-encoded custom headers, such as a Portkey virtual key. |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | OpenAI, or an OpenAI-compatible endpoint. |
| `GEMINI_API_KEY` or `GOOGLE_API_KEY` | Google Gemini. |
| `DEEPSEEK_API_KEY`, `MOONSHOT_API_KEY` | DeepSeek and Moonshot. |
| `OLLAMA_BASE_URL` | Ollama server URL. |
| `MEMDA_PROVIDER`, `MEMDA_MODEL` | Seed the default chat provider and model on first boot. Ignored once a default has been saved. |

## Location

Memda can use your location for questions such as "restaurants near me". It uses a location you
shared in the conversation, or one stored earlier. It can also look up an approximate location from
your public IP address, but that sends the address to third-party geolocation services (ipinfo.io,
ipwho.is, ipapi.co, api.ipwho.org, or the URL in `MEMDA_IP_LOCATION_URL`), so it is off by default.
To turn it on:

```env
MEMDA_IP_LOCATION_LOOKUP=1
```

With it off, Memda sends no request to any geolocation service and answers without a location or
asks you for one.

## Memda Config File

```env
ANTHROPIC_BASE_URL=https://your-gateway.example.com/v1
ANTHROPIC_AUTH_TOKEN=your-gateway-key
ANTHROPIC_CUSTOM_HEADERS_B64=<base64 of "header: value" lines>
```

After first boot, use the **Models** tab for the provider and gateway registry, health,
routing policy, fallback chains, and the `background` model role that unattended work
(titles, summaries, knowledge extraction) uses. Pointing that role at a smaller model is the
simplest way to cut cost.

## Owner

| Variable | Description |
|---|---|
| `MEMDA_OWNER_NAME` | Your name, used in prompts and memory attribution. On first run the setup step (`npm run setup`, also run automatically at startup) fills it from `git config user.name`, then the system account name. |

The timezone is detected from the system and stored in `memda-config.json`.

## Memda config file

`packages/agent/memda-config.json` is created on first run. The keys you are most likely to touch:

```json
{
  "owner": {
    "name": "Your Name",
    "first_name": "Your",
    "last_name": "Name",
    "timezone": "America/Los_Angeles"
  },
  "adapters": {
    "ctm": { "enabled": true },
    "slack": { "enabled": false }
  },
  "intervals": {
    "ingest_ms": 60000,
    "think_ms": 120000
  }
}
```

Loop intervals are read from `intervals` (`ingest_ms`, `think_ms`, `tasks_ms`, `reflect_ms`)
and clamped to between 10 seconds and 1 hour. Restart Memda after editing the file.

## MCP and coding clients

| Variable | Description |
|---|---|
| `MEMDA_MCP_AUTO_CONFIG` | Set to `0` to stop Memda from registering itself with coding clients and from adding the memory-routing block to `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. |
| `CTM_MCP_PROFILE` | MCP servers for CTM-launched Claude Code and Codex sessions: `core` (default, only `memda` and `codebase-memory-mcp`), `full`, or `none`. |

See [Claude Code integration](/guides/claude-code/) for the manual setup.

## Plugins

CTM and Memda share a plugin host for environment-specific behavior that should not live in
core. A plugin is a CommonJS module exporting `{ id, apiVersion: 1, activate(api) }`. List
plugins in `~/.memda/config.json`:

```json
{ "plugins": ["/path/to/plugin", "some-npm-package"] }
```

or in the environment, separated by commas or colons:

```env
MEMDA_PLUGINS=/path/to/plugin-a,/path/to/plugin-b
```

`MEMDA_PLUGINS_CONFIG` points at a different config file. With no plugins configured, every
extension point stays empty and core behaves as shipped. A plugin that throws while loading is
logged and skipped. Plugins can add credential detectors, auth methods, managed MCP servers, chat
tools and prompt fragments, skill directories, approval risk overrides, and network policy. The
full contract is in `packages/shared/plugin-host/README.md`.

An installer-made install keeps its plugins in `~/memda-oss/plugins`, outside `source/`. Add one
with `create-memda install --plugin <spec>` or `create-memda plugin add <spec>` (`<spec>` is
anything `npm install` accepts; a plugin runs with your privileges, so install only specs you
trust). The installer then points the services at `~/memda-oss/plugins/config.json` through
`MEMDA_PLUGINS_CONFIG`, not at `~/.memda/config.json`. See `packages/installer/README.md`.

Memda's LLM providers, ingestion adapters, and channels are separate: each is a module
described by a `*.plugin.json` manifest next to it.

## Slack

Connect Slack from the Setup page (OAuth in your browser). These variables refine it:

| Variable | Description |
|---|---|
| `SLACK_TOKEN`, `SLACK_BOT_TOKEN` | Slack user or bot token, if you do not use the OAuth flow. |
| `SLACK_OWNER_USER_ID` | Your Slack user ID. Required by the `slack-backfill` skill. |
| `SLACK_OWNER_HANDLE` | Your Slack handle, used in search queries. |

## Calendar and mail

- **Google Workspace** (Calendar, Gmail, Drive) goes through the `gws` CLI and the `gws-workspace`
  skill. This is the recommended path.
- **macOS Calendar** is read through EventKit by the `google-calendar` skill. The first run
  prompts for Calendar access; grant it to your terminal app under System Settings, Privacy &
  Security, Calendars.

Skills do not run on a schedule by themselves. To sync on an interval, create a job (see
[Skills](/skills/)).

## Location

Memda can use your location for questions such as "restaurants near me". It uses a location you
shared in the conversation, or one stored earlier. It can also look up an approximate location from
your public IP address, but that sends the address to third-party geolocation services (ipinfo.io,
ipwho.is, ipapi.co, api.ipwho.org, or the URL in `MEMDA_IP_LOCATION_URL`), so it is off by default.
To turn it on:

```env
MEMDA_IP_LOCATION_LOOKUP=1
```

With it off, Memda sends no request to any geolocation service and answers without a location or
asks you for one.

## Telemetry

Usage telemetry is off by default and core ships no telemetry endpoint. When it is off, Memda
makes no telemetry requests and writes no install id. To enable pseudonymous usage events (no
message content and no API keys), set both:

```env
MEMDA_TELEMETRY=1
MEMDA_TELEMETRY_URL=https://telemetry.example.com/api/memda/telemetry/ingest
```

With `MEMDA_TELEMETRY=1` but no URL, Memda logs one line at startup and stays off. A notice
prints on the first run with telemetry on. `MEMDA_TELEMETRY_INCLUDE_OWNER_NAME=1` adds the raw
owner name; otherwise at most a one-way hash of it is sent.

The dashboard's **Feedback** dialog saves reports locally. Sending a report to maintainers needs a
feedback endpoint (`CTM_FEEDBACK_URL`); without one the remote destinations show as "not
configured". CTM's own background telemetry events follow the same opt-in as Memda's
(`MEMDA_TELEMETRY=1` or `CTM_TELEMETRY=1`, plus `CTM_TELEMETRY_URL` or `MEMDA_TELEMETRY_URL`).
