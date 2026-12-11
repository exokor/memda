---
name: model-facts-sync
description: >
  Sync model context-window and cost FACTS from LiteLLM's community-maintained
  pricing database into Memda's brain — the model_facts table only. Never
  touches model_registry route rows.
version: 1.0.0
author: memda
execution: script
entry: run.js
trigger:
  type: manual
tags: [models, facts, registry, litellm]
permissions:
  - brain:write
  - network:read
---
# Model Facts Sync

## What This Skill Does

Fetches the latest model context-window and pricing data from LiteLLM's
open-source catalog and writes it into Memda's brain `model_facts` table —
the one home for model FACTS (context window, cost), separate from
`model_registry`'s route rows. This skill **never writes model_registry**: no
route row's cost/context columns are touched, and no new route row is ever
minted from a catalog key. (The predecessor pricing-sync skill did both —
including a Phase 2 that minted route rows from bare catalog keys, which
could orphan route rows for catalog-key models; a one-shot migration repaired them.
This skill replaces it in place.)

## How It Works

1. Fetch `model_prices_and_context_window.json` from LiteLLM's GitHub repo.
2. Fold every catalog key down to one row per canonical model id (an alias
   key like `vertex_ai/claude-opus-5@default` collapses to `claude-opus-5`).
3. Upsert each row into `model_facts` via `upsertModelFacts` (source
   `litellm`) — a `manual` fact is never overwritten by this sync, and a
   `provider-api` fact's context window outranks an incoming LiteLLM value.
4. Record `model_facts_sync:last_success_at` / `last_error` in the brain kv
   store.

## Schedule

The skill itself carries no cadence — cadence lives on `jobs` rows. The daily
sync is the built-in daemon job (`model-facts-sync`, ~24h); this SKILL.md is the
manual/on-demand entry point into the same code, and running it does not change
the daemon's schedule. `MEMDA_MODEL_FACTS_SYNC=0` disables the daemon.

## Data Source

LiteLLM maintains a community-updated JSON file covering 300+ models from
OpenAI, Anthropic, Google, Mistral, Cohere, and more:
https://github.com/BerriAI/litellm
