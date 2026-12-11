---
name: skill-creator
description: Create a new Memda skill scaffold with validated SKILL.md frontmatter.
execution: script
entry: run.js
timeout_ms: 30000
allowed_tools: []
tags: [skills, development]
---

Create a new Memda skill directory from a name, description, and optional target directory. The script writes a minimal SKILL.md and validates the frontmatter before returning.
