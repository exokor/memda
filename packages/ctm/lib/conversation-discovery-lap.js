'use strict';

// Pulled
// out of api-prompts.js's _ensureConversationDiscovery to keep that file under its
// file-size-lint ceiling. Pure bookkeeping over a small JSON-shaped lap record — no DB access
// (the caller owns db.getSetting/db.setSetting so every other _ensureConversationDiscovery
// setting read/write stays in one place).
//
// A "lap" is the full walk of the corpus, which can span many bounded discovery pages. It starts
// when the walk cursor is null (top of the corpus — either a genuinely fresh boot, or the PRIOR
// lap fully completing, which is exactly when the walk cursor resets to null — see
// _ensureConversationDiscovery's `nextWalkCursor` assignment) and completes on whichever later
// page finally returns pageTruncated:false with candidates.incomplete:false, regardless of how
// many pages it took to get there. The watermark advance in _drainImportLanes commits to
// THIS lap's `startScanAt` (the scan-start of the lap's FIRST page) once it completes and both
// lanes have drained — not whichever page's own scanStart happened to be the completing one —
// so files touched mid-lap still re-qualify on the next lap instead of being silently treated as
// "already scanned as of now". Persisted (not just in api-prompts.js's in-memory
// `_sharedDiscovery` cache) so a lap survives a db-owner worker restart mid-walk.
const DISCOVERY_LAP_SETTING = 'conversation_discovery_lap';

function parseDiscoveryLap(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && Number.isFinite(parsed.startScanAt) && Number.isFinite(parsed.startedAtMs)) return parsed;
  } catch { /* expected: a corrupt/foreign lap value is treated as "no lap yet" (start a fresh one at this page) rather than throwing */ }
  return null;
}

// walkCursor === null means THIS page starts a lap (see module comment above). `priorLap` is
// whatever parseDiscoveryLap() returned for the setting as of THIS page (null if this page
// starts a fresh lap, or none was ever persisted). Returns the lap record the caller should
// persist for this page.
function advanceDiscoveryLap({
  walkCursor, priorLap, nowMs, scanStart, pageTruncated, lapComplete,
}) {
  const lapStarting = walkCursor === null;
  const lap = (lapStarting ? null : priorLap)
    || { startedAtMs: nowMs, startScanAt: scanStart, pagesTruncated: 0, complete: false };
  if (pageTruncated) lap.pagesTruncated += 1;
  lap.complete = lapComplete;
  return lap;
}

module.exports = { DISCOVERY_LAP_SETTING, parseDiscoveryLap, advanceDiscoveryLap };
