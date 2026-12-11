'use strict';

// Warm-plan reuse. A launch plan built by the launch-plan-pool worker is valid
// for as long as none of the inputs it was built from have moved. Re-activating
// the same session within a few minutes — the common "closed the tab, reopened
// it" or "flaky network reconnect" case — should reuse the last plan verbatim
// instead of paying another worker round trip.
//
// This module is the PURE half of that decision: given the four invalidation
// inputs (see buildWarmPlanKey), decide whether a stored plan is still good.
// Gathering those inputs (an async transcript stat, the codex config.toml
// mtime, ...) is the caller's job — this module never touches fs/DB itself so
// it stays trivially unit-testable and reusable from any thread.

const DEFAULT_MAX_AGE_MS = 5 * 60 * 1000; // "a re-activation within minutes"
const DEFAULT_MAX_ENTRIES = 500;

// Folds every invalidation input into one string key. Any single input moving
// (a new transcript turn, a different launch cwd, an edited codex config.toml,
// a CLI re-discovery) produces a different key, which is a guaranteed miss —
// there is no separate "is this still valid" check beyond key equality.
function buildWarmPlanKey({
  transcriptMtimeMs = 0,
  transcriptSize = 0,
  cwd = '',
  codexConfigMtimeMs = 0,
  cliVersionStamp = '',
  // The launch plan's argv now depends on the session's resolved MCP profile, so the
  // profile is an invalidation input like any other. Without it, flipping a session to
  // 'none' and re-activating within the 5-minute warm window would replay the cached
  // full-MCP argv and silently ignore the setting. Defaults to '' so a caller that never
  // sets a profile keeps a stable key.
  mcpProfile = '',
  // The REQUESTED launch (cmd, argv, model) the plan is built from. A plan is a function of the
  // argv it was handed, so a restore asking for `--session <id>` must never be served the plan of
  // the earlier fresh launch: an OpenCode tab has no CTM transcript, so the other inputs never move
  // after its first prompt.
  requestedLaunch = '',
} = {}) {
  return [
    Number(transcriptMtimeMs) || 0,
    Number(transcriptSize) || 0,
    String(cwd || ''),
    Number(codexConfigMtimeMs) || 0,
    String(cliVersionStamp || ''),
    String(mcpProfile || ''),
    String(requestedLaunch || ''),
  ].join('\u241F');
}

function createWarmPlanCache({ maxAgeMs = DEFAULT_MAX_AGE_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = Date.now } = {}) {
  const store = new Map(); // sessionId -> { key, plan, storedAt }

  // Returns the stored plan for `sessionId` only when its key matches AND it
  // was stored within maxAgeMs — both conditions are needed: an unchanged key
  // past its age is treated as stale on the theory that "minutes" is a
  // deliberate ceiling on how long a config change elsewhere (env, secrets,
  // an operator edit that doesn't touch any of the four tracked inputs) can go
  // unnoticed, not just a courtesy.
  function get(sessionId, key) {
    const entry = store.get(sessionId);
    if (!entry || entry.key !== key) return null;
    if (now() - entry.storedAt > maxAgeMs) return null;
    return entry.plan;
  }

  function set(sessionId, key, plan) {
    store.delete(sessionId); // refresh LRU recency
    store.set(sessionId, { key, plan, storedAt: now() });
    while (store.size > maxEntries) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  }

  function invalidate(sessionId) {
    store.delete(sessionId);
  }

  return {
    get,
    set,
    invalidate,
    clear: () => store.clear(),
    get size() { return store.size; },
  };
}

module.exports = { buildWarmPlanKey, createWarmPlanCache, DEFAULT_MAX_AGE_MS, DEFAULT_MAX_ENTRIES };
