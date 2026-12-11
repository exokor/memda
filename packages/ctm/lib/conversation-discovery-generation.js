'use strict';

// Thin
// orchestrator over lib/conversation-discovery-lap.js (the watermark's lap
// tracking) and lib/conversation-discovery-generation-log.js (the per-generation
// instrumentation line) so api-prompts.js's _ensureConversationDiscovery and _drainImportLanes
// each make one short call instead of inlining the bookkeeping — kept under this file's
// file-size-lint ceiling.

const { DISCOVERY_LAP_SETTING, parseDiscoveryLap, advanceDiscoveryLap } = require('./conversation-discovery-lap');
const {
  buildDiscoveryGenerationAggregate, shouldLogDiscoveryGeneration, resetDiscoveryGenerationLogStateForTest,
} = require('./conversation-discovery-generation-log');

// Advances the lap for this page (persisting it via `db`), builds the generation aggregate, and
// logs it (throttled). `cur` is the caller's prior `_sharedDiscovery` (or null on the first ever
// call) — this computes the next generation number itself so the caller does not need to. Returns
// `{ generation, lap, discoveryGeneration }`. `warn`/`log` default to console.warn/console.log
// (injectable for tests).
async function recordDiscoveryGeneration({
  db, cur, walkCursor, now, scanStart, pageTruncated, lapComplete, candidates, lastScanAt,
  normalizeProvider, warn = console.warn, log = console.log,
}) {
  const generation = (cur ? cur.generation : 0) + 1;
  const priorLap = walkCursor === null ? null : parseDiscoveryLap(db.getSetting(DISCOVERY_LAP_SETTING, ''));
  const lap = advanceDiscoveryLap({ walkCursor, priorLap, nowMs: now(), scanStart, pageTruncated, lapComplete });
  try {
    await db.setSetting(DISCOVERY_LAP_SETTING, JSON.stringify(lap));
  } catch (e) {
    // HANDLE: an unpersisted lap record just means the completing page falls back to its own
    // scanStart (the pre-lap behavior — safe) rather than crashing discovery.
    warn(`[auto-import] failed to persist discovery lap: ${e.message}`);
  }
  const discoveryGeneration = buildDiscoveryGenerationAggregate({
    candidates, generation, lapComplete, pageTruncated, incomplete: candidates.incomplete,
    lastScanAt, normalizeProvider,
  });
  if (shouldLogDiscoveryGeneration(Date.now())) {
    log(JSON.stringify(discoveryGeneration));
  }
  return { generation, lap, discoveryGeneration };
}

// Everything _ensureConversationDiscovery needs to fold into `_sharedDiscovery` EXCEPT
// `firstImport`/`refresh` (those come from `_partitionImportLanes(candidates)`, a pre-existing
// api-prompts.js helper unrelated to this module, so the caller still builds those two fields itself).
// Bundling the rest here means the api-prompts.js call site never has to restate every
// `_sharedDiscovery` field — it just spreads this return value.
async function buildDiscoverySnapshot({
  db, cur, walkCursor, now, scanStart, pageTruncated, lapComplete, candidates, lastScanAt,
  normalizeProvider, allFilesLength,
}) {
  const { generation, lap, discoveryGeneration } = await recordDiscoveryGeneration({
    db, cur, walkCursor, now, scanStart, pageTruncated, lapComplete, candidates, lastScanAt, normalizeProvider,
  });
  return {
    builtAt: now(),
    generation,
    scanStart,
    lastScanAtAtBuild: lastScanAt,
    total: allFilesLength,
    advanced: false,
    lapComplete,
    lapStartScanAt: lap.startScanAt,
    discoveryGeneration,
  };
}

// The value _drainImportLanes commits to `conversation_import_last_scan_at` on a
// completed lap — the LAP's first-page scanStart (`disc.lapStartScanAt`), not the completing
// page's own `disc.scanStart`, so files touched mid-lap still re-qualify on the next lap instead
// of looking "already scanned as of now". Falls back to `disc.scanStart` when `lapStartScanAt` is
// missing (e.g. an older in-memory `disc` built before lap tracking).
function resolveDiscoveryWatermark(disc) {
  return Number.isFinite(disc.lapStartScanAt) ? disc.lapStartScanAt : disc.scanStart;
}

// Persists resolveDiscoveryWatermark(disc) to conversation_import_last_scan_at. The caller
// (_drainImportLanes) decides WHETHER to call this (its own hitLimit/lane/lapComplete gate stays
// there, since that is core drain control flow) and sets `disc.advanced = true` itself afterward.
async function commitDiscoveryWatermark(db, disc) {
  const watermark = resolveDiscoveryWatermark(disc);
  try {
    await db.setSetting('conversation_import_last_scan_at', watermark);
  } catch {
    /* expected: watermark persistence failure leaves the setting stale for this tick; disc.advanced is still set so the in-memory generation doesn't re-scan, and the next successful write catches the watermark up */
  }
}

// Test seam: DISCOVERY_MAX_FILES_PER_PASS is env-read at module load in api-prompts.js, a
// per-process global other tests would see, so a test proving multi-page lap behavior on a small
// fixture passes maxFilesPerPass through options instead. Falls back to `defaultMax` (the real
// constant) for every production caller.
function resolveDiscoveryPageSize(maxFilesPerPass, defaultMax) {
  return Number.isFinite(maxFilesPerPass) && maxFilesPerPass > 0 ? maxFilesPerPass : defaultMax;
}

module.exports = {
  recordDiscoveryGeneration,
  buildDiscoverySnapshot,
  resolveDiscoveryWatermark,
  commitDiscoveryWatermark,
  resolveDiscoveryPageSize,
  resetDiscoveryGenerationLogStateForTest,
};
