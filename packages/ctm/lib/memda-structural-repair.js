'use strict';

function shouldForceStructuralRebuild(projection = {}, env = process.env) {
  if (env.CTM_MEMDA_STRUCTURAL_AUTOREPAIR === '0') return false;
  if (projection.valid !== false || String(projection.status || '') !== 'invalid_structural') return false;
  const generation = Number(projection.rowGeneration || 0);
  if (generation <= 0) return false;
  const attempted = Number(projection.diagnostics?.forcedRebuild?.rowGeneration || -1);
  return attempted !== generation;
}

// repairMemdaHistoryProjectionManifests is a BULK db-owner op: the registry's
// assertDbOwnerOpDispatch refuses any lane but 'low' for it ("bulk DB owner
// operations must use the low lane"). A viewed repair must therefore ask for
// 'low' too; asking for 'high' would make the dispatch refuse and the rebuild
// never run. "Viewed" is carried by the request class (admission/priority
// inside the low lane), never by a lane the registry will not admit.
function structuralRepairDispatchOptions({ viewed = false } = {}) {
  return viewed
    ? { priority: 'low', requestClass: 'interactive' }
    : { priority: 'low', requestClass: 'background' };
}

function structuralRepairRetryDelay(delayMs, { viewed = false } = {}) {
  const delay = Math.max(0, Number(delayMs) || 0);
  return viewed ? Math.min(60_000, delay) : delay;
}

module.exports = {
  shouldForceStructuralRebuild,
  structuralRepairDispatchOptions,
  structuralRepairRetryDelay,
};
