---
name: query
description: Show the Auto Manager session summary and availability list
version: 1.0.0
execution: ctm-manager
agents: [memda]
invocation: /
capabilities: [smart-routing.query, sessions.read]
tags: [smart-routing, sessions, manager]
---

# Query

Use `/query` in a Memda Auto Manager session to show the current CTM session list, availability, summary source, and session links.

Optional filters:
- `/query available` shows only sessions that can receive a routed prompt now.
- `/query codex`, `/query claude`, or `/query memda` shows sessions for one coding agent.
- `/query codex available` combines both filters.

This skill is handled by CTM's smart-routing manager through its `smart-routing.query` capability because the manager owns the live session table and dispatchability checks.
