---
name: coding-agent
description: Autonomous coding agent — decomposes requests into subtasks, executes via Claude Code, verifies, and delivers
version: 1.0.0
execution: script
entry: run.js
trigger:
  type: manual
permissions: [brain:read, brain:write, shell:exec, mcp:call]
tags: [coding, orchestration, automation]
---

# Coding Agent

Accepts a coding request, breaks it into subtasks, executes each via headless Claude Code sessions, verifies with tests and code review, then commits and reports back.

Triggered manually via chat, Slack, API, or task UI.
