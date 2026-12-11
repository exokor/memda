'use strict';

// Kill redundant per-activation replay work.
//
// Two independent decisions live here, both pure (no fs/DB/timers/session objects touched)
//
//   1. decideReplaySkip — a re-activated (deferred -> live) session re-feeds its whole
//      scrollback snapshot into a fresh headless xterm and re-serializes it (server.js's
//      _restoreScrollbackFromSnapshotFile / _hydrateRestoredScrollbackInBackground), even when
//      the session object already carries a fully-serialized, non-dirty cache from a PRIOR
//      activation whose output marker (_snapshotOutputMarker: `${outputBytes}:${lifecycleGen}`)
//      is still current — i.e. no PTY byte has been produced since that cache was written. This
//      is redundant with the snapshot already cached/sent.
//
//   2. buildComposedMemoKey / decideComposedMemoReuse — _composeCodexRolloutResp already
//      memoizes the RENDER of rollout history per (agentType, sourceKey, lookupId, version,
//      cols, historyLineCap) via session._codexHistoryRenderCache. But every call still redoes
//      the seam/pad compute + string concatenation of (potentially multi-MB) historyAnsi +
//      liveViewportData on the main thread, even when the composed OUTPUT would be byte-
//      identical to the last compose (same render + same live viewport + same shape flags).
//      This second-level memo key captures every input the compose call is a pure function of.
//
//
//
//
//
//
//
//
// Both are gated by the caller behind CTM_RESUME_REPLAY_DEDUP (default ON, '0' = kill
// switch, same idiom as CTM_RESUME_FASTREADY) — `enabled` is threaded through as a plain
// argument here so the decision functions stay flag-agnostic and trivially testable.

// Should the caller skip the headless re-feed + re-serialize and instead serve the
// session's already-cached serialized snapshot? Only true when ALL of:
//   - the feature is enabled,
//   - there IS cached serialized data,
//   - the cache is not marked dirty (a dirty cache is known-stale — e.g. a lifecycle event, a
//     resize, or a prior stale-marker detection already invalidated it),
//   - the cache is not the raw-bootstrap INTERIM cache (that cache has no cols/rows/grid shape;
//     downstream code assumes a real serialize will still happen — see _applyRestoreScrollbackCacheFields
//     in server.js, which always stamps interim:true, dirty:true together),
//   - the cache's stored output marker equals the CURRENT output marker, i.e. no PTY byte and no
//     terminal-lifecycle change has happened since the cache was written.
function decideReplaySkip({ enabled, hasCachedData, cacheDirty, cacheInterim, cachedMarker, currentMarker } = {}) {
  if (!enabled) return { skip: false, reason: 'disabled' };
  if (!hasCachedData) return { skip: false, reason: 'no-cached-data' };
  if (cacheDirty) return { skip: false, reason: 'cache-dirty' };
  if (cacheInterim) return { skip: false, reason: 'cache-interim' };
  const cached = cachedMarker == null ? '' : String(cachedMarker);
  const current = currentMarker == null ? '' : String(currentMarker);
  if (!cached || !current || cached !== current) return { skip: false, reason: 'marker-mismatch' };
  return { skip: true, reason: 'cache-fresh' };
}

// FNV-1a 32-bit — fast, deterministic, dependency-free. Not cryptographic; this is a change-
// detection key for a per-session in-memory memo, not a security boundary, so collision
// resistance needs to be "good enough for one session's compose history", not adversarial-safe.
function hashViewport(str) {
  const text = str == null ? '' : String(str);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // Unsigned hex, fixed width.
  return (h >>> 0).toString(16).padStart(8, '0');
}

// The exact input tuple _composeCodexRolloutResp's compose step is a pure function of,
// once the render itself (historyAnsi) is resolved. Two composes with the same key produce
// byte-identical output (same historyAnsi via renderKey, same viewport via viewportHash, same
// shape flags), so the second one never needs to run _composeCodexHistorySnapshot again.
function buildComposedMemoKey({ renderKey, viewportHash, rows, durable, reflow, scrollbackRows } = {}) {
  return [
    String(renderKey || ''),
    String(viewportHash || ''),
    Number(rows) || 0,
    durable ? 1 : 0,
    reflow ? 1 : 0,
    Number(scrollbackRows) || 0,
  ].join('|');
}

function decideComposedMemoReuse({ enabled, memoKey, lastMemoKey, hasComposedPayload } = {}) {
  if (!enabled) return false;
  if (!hasComposedPayload) return false;
  if (!memoKey || !lastMemoKey) return false;
  return memoKey === lastMemoKey;
}

// The restore-repaint hold's absolute-release cap. The reduced cap is smaller than the legacy
// default, both behind the same flag. An
// explicit CTM_STATE_SYNC_RESTORE_MAX_MS env override always wins over either default (checked
// by the caller, not here — this only resolves which DEFAULT applies).
function resolveRestoreRepaintHoldCapMs({ enabled, reducedMs, legacyMs } = {}) {
  const reduced = Number(reducedMs);
  const legacy = Number(legacyMs);
  if (enabled && Number.isFinite(reduced) && reduced > 0) return reduced;
  return Number.isFinite(legacy) && legacy > 0 ? legacy : 2500;
}

module.exports = {
  decideReplaySkip,
  hashViewport,
  buildComposedMemoKey,
  decideComposedMemoReuse,
  resolveRestoreRepaintHoldCapMs,
};
