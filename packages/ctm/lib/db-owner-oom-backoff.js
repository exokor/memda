'use strict';

// ctm-db-worker (harvest/lifecycle) OOM containment. A worker can die repeatedly
// in one day (OOM loop) taking runIncrementalLifecycleRefresh/listPendingConversationUpdates
// batches down with it, with nothing adapting the batch size that (partly) drove the OOM.
//
// On the SECOND consecutive memory-limit-shaped death, halve every tracked batch size; the
// halving is monotonic and persists in memory for the rest of the process (never auto-restored
// on a later success — only a restart resets it), floored so a batch never reaches zero.
// Kill switch: CTM_DBWORKER_OOM_BACKOFF (default ON).
function createDbOwnerOomBackoff({
  logger = console,
  threshold = Math.max(1, Number(process.env.CTM_DBWORKER_OOM_THRESHOLD) || 2),
} = {}) {
  const enabled = process.env.CTM_DBWORKER_OOM_BACKOFF !== '0';
  let consecutiveDeaths = 0;
  let halvings = 0;
  const loggedAt = new Set(); // `${name}:${halvings}` already logged, so getBatchSize can be called every tick

  function recordDeath() {
    if (!enabled) return;
    consecutiveDeaths += 1;
    if (consecutiveDeaths < threshold * (halvings + 1)) return;
    halvings += 1;
    logger?.error?.(
      `[ctm-db-worker] OOM x${consecutiveDeaths} — halving tracked batch sizes (halving #${halvings})`
    );
  }

  // A clean recovery (worker back to healthy) breaks the CONSECUTIVE streak so a later,
  // isolated death doesn't immediately re-trigger a halving — it does NOT undo an already
  // -applied halving (that stays until restart).
  function recordSuccess() {
    consecutiveDeaths = 0;
  }

  function getBatchSize(name, defaultValue, floor = 1) {
    const base = Math.max(floor, Math.trunc(Number(defaultValue) || floor));
    if (!enabled || halvings <= 0) return base;
    const value = Math.max(floor, Math.floor(base / (2 ** halvings)));
    const key = `${name}:${halvings}`;
    if (value !== base && !loggedAt.has(key)) {
      loggedAt.add(key);
      logger?.error?.(`[ctm-db-worker] OOM x${consecutiveDeaths} — halving batch '${name}' to ${value}`);
    }
    return value;
  }

  function getStatus() {
    return { enabled, consecutiveDeaths, halvings, threshold };
  }

  return { recordDeath, recordSuccess, getBatchSize, getStatus };
}

module.exports = { createDbOwnerOomBackoff };
