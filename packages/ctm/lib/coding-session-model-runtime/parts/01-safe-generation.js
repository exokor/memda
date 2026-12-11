'use strict';
const S = require('../state');

 // 'dsh' has a native owner (bound from ACP config options at session start; no PTY, no argv model)

function modelProviderEnv(session) { const source = session?._launchEnvOverrides; const result = {}; for (const key of S.MODEL_PROVIDER_ENV_KEYS) if (typeof source?.[key] === 'string') result[key] = source[key]; return result; }

function safeGenerationValue(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  const generation = Number(value);
  return Number.isSafeInteger(generation) ? generation : null;
}
/*
 * A MODEL owner generation
 * must be EXPLICIT. A supported legacy host adoption can produce a live native session with a real
 * provider id and no model receipt at all (`_modelProcessGeneration` undefined); substituting
 * `_ptySpawnedAt`/`createdAt` there would mint a plausible-looking owner out of a wall-clock timestamp
 * and let ordinary model-state bind/persist/adoption run against it. So only the explicit value is
 * accepted — `0` is a legitimate generation, a missing/invalid one is NO owner (the terminal keeps
 * working; the model envelope stays an explicit unknown and the historical ledger stays qualified).
 */
function safeGeneration(session) { return safeGenerationValue(session?._modelProcessGeneration); }

function projectModelState(session) { const fact = S.compatibilityModelFact(session?.model_state); return fact ? { model_id: fact.value, model_provider: fact.providerId || (fact.value === session.model_id ? session.model_provider : '') || '' } : null; }

function snapshot(session, agentType) {
  if (S.detectAgentType(session?.cmd || '') !== agentType) return null;
  const routeOwner = session?._leadRouteTokenOwnership || null;
  return S.buildOwner({
    ctmSessionId: String(session?.id || '').trim(),
    agentType,
    providerSessionId: String((agentType === 'codex' ? session?._providerResumeId : '') || session?._claudeSessionId || session?.agentSessionId || session?.sessionToken || '').trim(),
    processGeneration: safeGeneration(session),
    profileFingerprint: routeOwner?.profileFingerprint || null,
    factsRevision: routeOwner?.factsRevision || null,
    routeId: routeOwner?.routeId || session?.lead_route?.route_id || null,
  });
}

function sameOwner(a, b) {
  return !!a && !!b && a.ctmSessionId === b.ctmSessionId && a.agentType === b.agentType &&
    a.providerSessionId === b.providerSessionId && a.processGeneration === b.processGeneration;
}

function ownerTuple(state) {
  return state ? {
    ctmSessionId: state.ctmSessionId, agentType: state.agentType,
    providerSessionId: state.providerSessionId, processGeneration: state.processGeneration,
  } : null;
}

// A qualified receipt: the right harness, an exact non-null provider thread. sanitizedRecipe()
// already fixed the key set/order, so a JSON comparison of two sanitized recipes is exact.
function validAdoptionRecipe(recipe, harness) {
  return !!recipe && recipe.harness === harness
    && typeof recipe.providerThreadId === 'string' && recipe.providerThreadId.length > 0;
}

function sameRecipe(a, b) {
  return !!a && !!b && JSON.stringify(a) === JSON.stringify(b);
}

function cleanError(error) { return String(error?.message || error || 'unknown error').slice(0, 200); }
exports.modelProviderEnv = modelProviderEnv;
exports.safeGenerationValue = safeGenerationValue;
exports.safeGeneration = safeGeneration;
exports.projectModelState = projectModelState;
exports.snapshot = snapshot;
exports.sameOwner = sameOwner;
exports.ownerTuple = ownerTuple;
exports.validAdoptionRecipe = validAdoptionRecipe;
exports.sameRecipe = sameRecipe;
exports.cleanError = cleanError;
