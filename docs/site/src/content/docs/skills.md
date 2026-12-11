---
title: Skill Catalog
---

Memda ships with the 14 bundled skills below, in `packages/agent/skills/_bundled/`.
A skill has no schedule of its own: every bundled skill runs when you trigger it
(from chat, the Memda tab, or a job). Requirements are checked before dispatch,
so integrations without their required credentials or tools do not execute.

## Running skills on a schedule

Create a job whose action is the skill. A job has an action (`prompt`, `skill`, or
`builtin`), a trigger (`once`, `interval`, or `calendar`), and a delivery target.

```bash
curl -s -X POST http://localhost:3456/api/memda/jobs \
  -H 'Content-Type: application/json' \
  -d '{"name":"Calendar sync","action_kind":"skill","action_ref":"google-calendar",
       "trigger_kind":"interval","trigger_spec":"every 30m"}'
```

Interval specs look like `every 30m`; calendar specs look like `daily at 07:00`; a `once` job takes
an ISO timestamp. Failing jobs back off and pause themselves after repeated failures.

## Bundled Skills

### coding-agent
**Trigger:** manual | **Execution:** script

Decomposes coding requests into subtasks, executes them with a coding agent,
verifies the result, and reports completion.

### email-digest
**Trigger:** manual | **Execution:** agent

Reads, summarizes, and manages mail through the configured mail tools.

### file-ingest
**Trigger:** manual | **Execution:** script

Imports text-based local files into Memda's searchable memory store.

### google-calendar
**Trigger:** manual | **Execution:** script

Syncs macOS Calendar events into Memda's memory store.

### gws-workspace
**Trigger:** manual | **Execution:** script

Syncs Calendar, Gmail, and Drive through the Google Workspace CLI.

### install-skill
**Trigger:** manual | **Execution:** script

Synchronizes skills from a configured Memda skill registry.

### memory-search
**Trigger:** manual | **Execution:** agent

Searches and summarizes memories, conversations, and knowledge.

### meta-harness-proposer
**Trigger:** manual | **Execution:** agent

Proposes Meta-Harness candidates from local run traces and iteration reports.

### model-facts-sync
**Trigger:** manual (the daemon also runs it daily and at boot) | **Execution:** script

Syncs model context-window and cost facts from LiteLLM into the brain's
model_facts table — never touches the model registry's route rows. Set
`MEMDA_MODEL_FACTS_SYNC=0` to disable the daemon run.

### morning-briefing
**Trigger:** manual | **Execution:** script

Summarizes upcoming meetings, pending work, and recent activity.

### query
**Trigger:** manual | **Execution:** CTM manager

Shows the Auto Manager session summary and availability list.

### skill-creator
**Trigger:** manual | **Execution:** script

Creates a new skill scaffold with validated `SKILL.md` metadata.

### slack-backfill
**Trigger:** manual | **Execution:** script | **Requires:** `SLACK_OWNER_USER_ID`

Imports historical Slack messages with checkpointed pagination.

### weekly-reflection
**Trigger:** manual | **Execution:** agent

Analyzes the past week for decisions, patterns, insights, and follow-ups.

## Creating Custom Skills

Skills are defined as `SKILL.md` files with YAML frontmatter. Put user-owned
skills in `~/.memda/skills/<skill-name>/SKILL.md`. Plugins can add further
skill directories.

### Minimal Example

```yaml
---
name: my-skill
description: What this skill does
version: 1.0.0
execution: script
entry: run.js
trigger:
  type: manual
tags: [custom]
permissions:
  - brain:write
---
# My Skill

Additional documentation here.
```

### Execution Modes

**Script mode** (`execution: script`) runs the declared entry file and captures
its output. Use it for deterministic ingestion, synchronization, and automation.

**Agent mode** (`execution: agent`) uses the Markdown body as the agent prompt.
Use it for synthesis and tasks that require judgment.

### Key Conventions

- **Requirements:** Declare required binaries, environment variables, or MCP
  servers under `requires` so preflight can block unavailable integrations.
- **Deduplication:** Use `source` and `source_id` when writing memories.
- **Exit codes:** Use 0 for success and non-zero for failure.
- **Config:** Read per-run JSON from `MEMDA_SKILL_CONFIG`.
