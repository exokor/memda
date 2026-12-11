'use strict';
const S = require('../state');



function authorityFor({ id = 'ctm-1', agentType = 'claude', providerSessionId = 'thread-1', generation = 2 } = {}) {
  return { ctmSessionId: id, agentType, providerSessionId, processGeneration: generation };
}

function modelLedger(owner, { modelId = 'claude-opus-5', providerId = 'anthropic' } = {}) {
  return {
    ctmSessionId: owner.ctmSessionId, agentType: owner.agentType,
    providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration,
    revision: 4,
    selection: { value: modelId, providerId, source: 'transcript:identity', selectionKind: 'concrete', observedAtMs: 1700000000000 },
    resolved: null, lastCompletedTurn: null,
  };
}

function typedSession({ owner, health, modelId = 'claude-opus-5', providerId = 'anthropic', ...rest }) {
  const resolvedOwner = owner === null ? null : (owner || authorityFor());
  const resolvedHealth = health !== undefined
    ? health
    : { status: 'current', reason: null, owner: resolvedOwner, lastSuccessRevision: 4 };
  return {
    id: resolvedOwner ? resolvedOwner.ctmSessionId : 'ctm-1',
    agentType: resolvedOwner ? resolvedOwner.agentType : 'claude',
    cmd: resolvedOwner ? resolvedOwner.agentType : 'claude',
    standupStatus: 'idle',
    lastActivity: S.NOW - 1000,
    model_state: resolvedOwner ? modelLedger(resolvedOwner, { modelId, providerId }) : null,
    // The raw payload field keeps its usual meaning; the TYPED authority is what decides the label,
    // so a stale/foreign raw id can never headline a card.
    model_id: modelId,
    model_owner: resolvedOwner,
    model_observation_health: resolvedHealth,
    model_switch_event: null,
    ...rest,
  };
}
exports.authorityFor = authorityFor;
exports.modelLedger = modelLedger;
exports.typedSession = typedSession;
