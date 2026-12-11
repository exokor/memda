---
sidebar:
  order: 1
title: Getting Started
---

Get CTM and Memda running, then finish setup in the browser. CTM is the dashboard and terminal
multiplexer; it starts and supervises the Memda daemon, so you only start one thing.

## Prerequisites

- **macOS.** v1 supports macOS only.
- **Node.js** 24.22.0 or later (the version in `.node-version`, currently 25.2.1, is the one the maintainers test).
- **A model source**: an Anthropic or OpenAI API key, a logged-in Claude Code or Codex CLI, or a local model server (Ollama, LM Studio, MLX).
- **Xcode Command Line Tools** are needed only if `npm ci` has to compile a native module because no prebuilt binary matches your Node version (`xcode-select --install`).

## Install

### Option 1: the installer

Once the package is published:

```bash
npx create-memda install      # fetches the source into ~/memda-oss/source and runs npm ci
npx create-memda start        # starts CTM, which starts Memda, in the background
```

Data lives in `~/memda-oss/data`, apart from any existing `~/.memda`. The installer does not
register a LaunchAgent, so run `start` again after you restart your Mac. `status`, `stop`, `update`, `doctor`, and
`uninstall` are also available; see `packages/installer/README.md`.

To add a plugin (for example your organisation's private one), pass `--plugin <spec>` to
`install`, or run `npx create-memda plugin add <spec>` later. See
[Plugins](/guides/configuration/#plugins) and `packages/shared/plugin-host/README.md`.

### Option 2: from a clone

```bash
git clone https://github.com/exokor/memda.git memda
cd memda
npm ci
npm start
```

`npm start` runs the CTM server in the foreground. On first run it creates `.env` (with your
name from `git config user.name`) and `packages/agent/memda-config.json`.

## Browser setup

Open **http://localhost:3456** and choose **Setup** in the navigation.

1. **AI Configuration.** Paste a provider key (Anthropic has API Key, Claude Code CLI, and OAuth
   Proxy options), or open the provider list for the others. Keys are stored locally in `.env`.
   Provider Health shows whether each one works.
2. **Owner.** Check your name; it is pre-filled from `git config user.name`.
3. **Integrations** (all optional): connect Slack with OAuth, and configure Google Workspace
   through the `gws` CLI and macOS Calendar. The setup page also has **Access** (phone and remote
   access), **Backups**, and **Advanced** tabs.

Then work from the dashboard.

## What you will see

The main navigation has Sessions, Prompts, Code Review, Memda, Models, and a More menu with
Insights, Permissions, and Worktrees.

- **Sessions**: browser terminals for Claude Code, Codex, Gemini CLI, OpenCode, Cursor Agent, and a plain shell.
- **Prompts**: a prompt library with folders, tags, and versions, and a queue that sends prompts as sessions go idle.
- **Code Review**: inline diffs and comments, sent back to a session.
- **Memda**: chat that answers from your own memory, with citations.
- **Models**: provider and gateway registry, health, routing, and fallback chains.

Try asking Memda:

```
What did I decide about the migration plan last week?
Summarize my Slack conversations from yesterday.
Run the morning-briefing skill.
```

Memda starts with an empty brain and improves as it ingests your data.

## Background loops

While running, Memda repeats these loops (intervals are configurable, see [Configuration](/guides/configuration/)):

| Loop | Default interval | What it does |
|---|---|---|
| Ingest | 60 s | Pulls in new data from connected sources and coding sessions |
| Think | 2 min | Extracts knowledge from recent memories |
| Reflect | 1 hr | Daily summaries and contradiction handling |
| Jobs | 30 s | Runs due jobs (at most one per tick) |

Bundled skills do not run on a schedule by themselves. Create a job to run one on an interval;
see [Skills](/skills/).

## Stop it

Installer: `npx create-memda stop`. From a clone: `npm run stop` stops Memda, then press
Ctrl+C in the terminal running `npm start`. `curl -s http://localhost:3456/api/services/status`
shows both services.

## Next steps

- [Configuration](/guides/configuration/): ports, data directories, providers, plugins
- [Skills](/skills/): bundled skills and how to write your own
- [API Reference](/api/): HTTP endpoints
- [Claude Code integration](/guides/claude-code/): use Memda from your coding agent
