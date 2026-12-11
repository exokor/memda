---
name: install-skill
description: Sync skills from a remote Memda skill registry index.
execution: script
entry: run.js
timeout_ms: 60000
allowed_tools: []
tags: [skills, registry]
---

Install or update skills from a registry index URL. The script writes only inside Memda's registry-skills directory and validates each SKILL.md before enabling it.
