---
sidebar:
  order: 3
title: Claude Code Integration
---

Memda is an MCP server. Claude Code (and Codex, Cursor, Windsurf, and Claude Desktop) can call it to search your memory, look up past coding sessions, and delegate work to cheaper worker models.

## Automatic setup

When Memda starts it registers itself with the coding clients it finds, using the stdio
transport (`packages/agent/bin/memda-mcp-stdio.js`), and adds a short memory-routing block to
`~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. To opt out, start with
`MEMDA_MCP_AUTO_CONFIG=0`.

CTM-launched Claude Code and Codex sessions start with a lean `core` MCP profile that includes
only `memda` and `codebase-memory-mcp`. Change it per session, or set `CTM_MCP_PROFILE=full`
(or `none`).

## Manual setup

If you opted out, or your client was not detected, add a stdio server that runs the script from
your install. For an installer-made install the script is under `~/memda-oss/source`:

```json
{
  "mcpServers": {
    "memda": {
      "command": "node",
      "args": ["/absolute/path/to/packages/agent/bin/memda-mcp-stdio.js"]
    }
  }
}
```

Memda also serves MCP over HTTP at `http://localhost:3457/mcp` (the `MEMDA_PORT`, which is
`CTM_PORT + 1` by default) when it is running, for clients that prefer HTTP.

## Available tools

Memda exposes 38 tools. The groups you will use most:

| Group | Tools |
|---|---|
| Memory | `search_memories`, `remember`, `ask_memda`, `entity_search`, `entity_graph`, `knowledge_query`, `knowledge_timeline`, `list_people`, `get_brief`, `brain_stats` |
| Context routing | `memda_context_hint`, `memda_lookup_context`, `memda_route_query`, `memda_user_profile`, `memda_postflight_check`, `memda_context_pack`, `memda_memory_status`, `memda_live_capabilities`, `memda_list_sources` |
| Coding sessions | `memda_search_sessions`, `memda_get_session`, `memda_ctm_context`, `memda_diary_write`, `memda_diary_read` |
| Worker delegation | `memda_delegate_implementation`, `memda_worker_status`, `memda_worker_wait`, `memda_resume_worker`, `memda_stop_worker`, `memda_list_worker_routes` |
| Live sources | `memda_slack_search`, `memda_slack_read_thread`, `memda_slack_read_permalink`, and on macOS `memda_imessage_search`, `memda_imessage_read_chat`, `memda_imessage_list_chats` |

Which tools you can actually use depends on what you have connected. `memda_live_capabilities`
reports it without reading private content.

## Example prompts

- "Search my memories for the database migration discussion."
- "What did we decide about the auth rewrite in last week's sessions?"
- "Remember that I prefer Tailwind over Bootstrap."
- "Delegate this refactor to a worker on a cheaper model, then review its report."

## Telling Claude when to use Memda

The automatic setup already adds a routing block. If you manage `CLAUDE.md` yourself, add a
note like this to a project:

```markdown
## Memda memory

Memda is connected as an MCP server. Use it for private or remembered context:
prior sessions, decisions, people, and projects. Prefer it over guessing.
```
