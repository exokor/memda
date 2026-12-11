---
name: my-script
description: Runs a custom Node.js script
version: 0.1.0
execution: script
entry: run.js
trigger:
  type: manual
tags: [automation]
config:
  input_path:
    type: string
    description: "Path to input file or directory"
---

# Script Runner

This skill executes `run.js` in the skill directory. The script receives
configuration via the `MEMDA_SKILL_CONFIG` environment variable (JSON).

Create a `run.js` file alongside this SKILL.md with your logic.
