'use strict';

const { isReservedWorkerModel } = require('./coding-session-model-adapters');

const PRIORITY = Object.freeze({ resolved: 3, lastCompletedTurn: 2, selection: 1 });
const MODEL_RESULT_PAGE_SIZE = 8;
const MAX_MODEL_RESULT_BYTES = 1024 * 1024;

function concrete(fact, allowNullKind) {
  return !!fact && typeof fact.value === 'string' && fact.value.trim() !== '' && Buffer.byteLength(fact.value.trim(), 'utf8') <= 256 && !fact.value.includes('<synthetic>') && Number.isFinite(fact.observedAtMs) && fact.observedAtMs >= 0 &&
    // A historical row may still HOLD the reserved alias (it is kept for audit), but it
    // is never a compatibility model -- the real selection/turn wins by the existing precedence below.
    !isReservedWorkerModel(fact.value) &&
    (fact.selectionKind === 'concrete' || (allowNullKind && fact.selectionKind === null));
}

function compatibilityModelFact(state) {
  if (!state || typeof state !== 'object') return null;
  const candidates = [
    ['resolved', state.resolved, true],
    ['lastCompletedTurn', state.lastCompletedTurn, true],
    ['selection', state.selection, false],
  ];
  let best = null;
  for (const [key, fact, allowNullKind] of candidates) {
    if (!concrete(fact, allowNullKind)) continue;
    const observedAtMs = Number(fact.observedAtMs);
    const candidate = {
      key,
      fact,
      observedAtMs: Number.isFinite(observedAtMs) && observedAtMs >= 0 ? observedAtMs : 0,
      priority: PRIORITY[key],
    };
    if (!best || candidate.observedAtMs > best.observedAtMs ||
        (candidate.observedAtMs === best.observedAtMs && candidate.priority > best.priority)) best = candidate;
  }
  return best?.fact || null;
}

module.exports = { compatibilityModelFact, MODEL_RESULT_PAGE_SIZE, MAX_MODEL_RESULT_BYTES };
