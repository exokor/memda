'use strict';

const SESSION_AGGREGATE_SCHEMA_VERSION = 5;
const MAX_SESSION_VIEWERS = 256;
const BASELINE_DISPOSITIONS = new Set(['seed', 'delta', 'unchanged', 'unavailable']);
const BASELINE_DECISIONS = new Set([
  'seed', 'seed-skip-fp', 'seed-skip-l0', 'seed-skip-dup', 'seed-skip-empty',
  'unchanged', 'unavailable',
]);

function validViewerClientId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
  if (['__proto__', 'prototype', 'constructor'].includes(value)) return false;
  return /^[A-Za-z0-9._:-]+$/.test(value);
}

function viewerKey(clientId, socketGeneration) {
  return `${String(clientId || '')}@${Number(socketGeneration) || 0}`;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function cloneAggregateState(state) {
  return JSON.parse(JSON.stringify(state));
}

function createViewerRecord({ clientId, socketGeneration }) {
  return {
    viewerKey: viewerKey(clientId, socketGeneration),
    clientId: String(clientId),
    socketGeneration: Number(socketGeneration),
    connected: true,
    role: 'secondary',
    visibility: 'hidden',
    visibilityGeneration: 0,
    dimensions: null,
    dimensionSource: 'default',
    dimensionObservedAtMs: 0,
    lastInteractionAtMs: 0,
    activation: {
      epoch: 0,
      phase: 'detached',
      authorityGeneration: 0,
      baseline: null,
      painted: false,
    },
  };
}

function createSessionAggregateState({ sessionId = '' } = {}) {
  return deepFreeze({
    schemaVersion: SESSION_AGGREGATE_SCHEMA_VERSION,
    sessionId: String(sessionId || ''),
    revision: 0,
    provider: { alive: false, status: 'unknown', processGeneration: 0 },
    history: { generation: 0, identity: null },
    ownerGeneration: 0,
    primaryViewerKey: null,
    primaryClaimedAtMs: 0,
    geometryOwner: null,
    inputOwner: null,
    viewers: {},
  });
}

function validOwner(state, owner) {
  if (owner === null) return true;
  if (!owner || typeof owner !== 'object') return false;
  if (!Number.isSafeInteger(owner.generation) || owner.generation <= 0) return false;
  const viewer = state.viewers?.[owner.clientId];
  return !!(viewer
    && viewer.connected
    && viewer.viewerKey === owner.viewerKey
    && viewer.socketGeneration === owner.socketGeneration);
}

function validOwnerMetadata(owner) {
  return !!owner
    && Number.isSafeInteger(owner.measurementId) && owner.measurementId > 0
    && Number.isSafeInteger(owner.layoutEpoch) && owner.layoutEpoch > 0
    && Number.isSafeInteger(owner.claimedAtMs) && owner.claimedAtMs >= 0
    && Number.isSafeInteger(owner.lastInteractionAtMs) && owner.lastInteractionAtMs >= 0
    && Number.isSafeInteger(owner.forcedConvergenceEpoch) && owner.forcedConvergenceEpoch >= 0;
}

function assertExactKeys(value, allowed, label) {
  const keys = Object.keys(value || {});
  const unknown = keys.filter(key => !allowed.includes(key));
  const missing = allowed.filter(key => !Object.prototype.hasOwnProperty.call(value || {}, key));
  if (unknown.length || missing.length) {
    throw new Error(`SessionAggregate snapshot ${label} fields are invalid`);
  }
}

function validDimensionsRecord(value) {
  return value === null || !!(value
    && Number.isSafeInteger(value.rows) && value.rows > 0 && value.rows <= 1000
    && Number.isSafeInteger(value.cols) && value.cols > 0 && value.cols <= 1000);
}

function validBoundedString(value, maxLength = 256) {
  return typeof value === 'string' && value.length <= maxLength;
}

function validHistoryIdentity(value) {
  return !!value
    && validBoundedString(value.transcriptHwm)
    && validBoundedString(value.lineage);
}

function baselineDecisionMatches(disposition, decision) {
  if (disposition === 'seed') return decision === 'seed' || decision.startsWith('seed-skip-');
  if (disposition === 'delta') return decision === 'seed';
  return disposition === decision;
}

function validBaseline(value) {
  if (!value || !['offered', 'accepted'].includes(value.status)) return false;
  if (!BASELINE_DISPOSITIONS.has(value.disposition)) return false;
  if (!/^[a-f0-9]{32}$/.test(value.receiptToken)) return false;
  if (!Number.isSafeInteger(value.historyGeneration) || value.historyGeneration <= 0) return false;
  if (!Number.isSafeInteger(value.processGeneration) || value.processGeneration < 0) return false;
  if (!validBoundedString(value.transcriptHwm)
      || !validBoundedString(value.lineage)
      || !validBoundedString(value.seedId)
      || !validBoundedString(value.prefixFp)) return false;
  if (!Number.isSafeInteger(value.cols) || value.cols <= 0 || value.cols > 1000) return false;
  if (!Number.isSafeInteger(value.rowHwm) || value.rowHwm < 0
      || !Number.isSafeInteger(value.sourceRowHwm) || value.sourceRowHwm < 0) return false;
  if (!Number.isSafeInteger(value.authorityGeneration) || value.authorityGeneration <= 0
      || !Number.isSafeInteger(value.epoch) || value.epoch <= 0) return false;
  if (value.status === 'offered') return value.decision === '';
  return BASELINE_DECISIONS.has(value.decision)
    && baselineDecisionMatches(value.disposition, value.decision);
}

function validActivation(value) {
  const phases = new Set(['detached', 'baseline-pending', 'presented', 'ready']);
  if (!value || !phases.has(value.phase)) return false;
  if (!Number.isSafeInteger(value.epoch) || value.epoch < 0) return false;
  if (!Number.isSafeInteger(value.authorityGeneration) || value.authorityGeneration < 0) return false;
  if (typeof value.painted !== 'boolean') return false;
  if (value.baseline !== null) {
    if (!validBaseline(value.baseline)) return false;
    if (value.baseline.authorityGeneration !== value.authorityGeneration
        || value.baseline.epoch !== value.epoch) return false;
  }
  if (value.phase === 'detached') {
    return value.epoch === 0 && value.authorityGeneration === 0 && value.baseline === null && value.painted === false;
  }
  if (value.epoch <= 0 || value.authorityGeneration <= 0) return false;
  if (value.phase === 'baseline-pending') {
    return (value.baseline === null || value.baseline.status === 'offered') && value.painted === false;
  }
  if (value.phase === 'presented') {
    return value.baseline?.status === 'accepted' && value.painted === false;
  }
  return value.phase === 'ready' && value.baseline?.status === 'accepted' && value.painted === true;
}

function rehydrateSessionAggregateState(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('SessionAggregate snapshot must be an object');
  }
  const state = snapshot;
  assertExactKeys(state, [
    'schemaVersion', 'sessionId', 'revision', 'provider', 'history',
    'ownerGeneration', 'primaryViewerKey', 'primaryClaimedAtMs',
    'geometryOwner', 'inputOwner', 'viewers',
  ], 'aggregate');
  if (state.schemaVersion !== SESSION_AGGREGATE_SCHEMA_VERSION) {
    throw new Error('SessionAggregate snapshot schemaVersion mismatch');
  }
  if (typeof state.sessionId !== 'string' || !state.sessionId || state.sessionId.length > 256) {
    throw new Error('SessionAggregate snapshot requires bounded sessionId');
  }
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) {
    throw new Error('SessionAggregate snapshot revision is invalid');
  }
  if (!Number.isSafeInteger(state.ownerGeneration) || state.ownerGeneration < 0) {
    throw new Error('SessionAggregate snapshot ownerGeneration is invalid');
  }
  assertExactKeys(state.provider, ['alive', 'status', 'processGeneration'], 'provider');
  if (!['unknown', 'ready', 'exited'].includes(state.provider.status)
      || typeof state.provider.alive !== 'boolean'
      || state.provider.alive !== (state.provider.status === 'ready')
      || !Number.isSafeInteger(state.provider.processGeneration)
      || state.provider.processGeneration < 0) {
    throw new Error('SessionAggregate snapshot provider is invalid');
  }
  assertExactKeys(state.history, ['generation', 'identity'], 'history');
  if (!Number.isSafeInteger(state.history.generation) || state.history.generation < 0) {
    throw new Error('SessionAggregate snapshot history is invalid');
  }
  if ((state.history.generation === 0) !== (state.history.identity === null)
      || (state.history.identity !== null && !validHistoryIdentity(state.history.identity))) {
    throw new Error('SessionAggregate snapshot history identity is invalid');
  }
  if (state.history.identity !== null) {
    assertExactKeys(
      state.history.identity,
      ['transcriptHwm', 'lineage'],
      'history identity',
    );
  }
  if (!state.viewers || typeof state.viewers !== 'object' || Array.isArray(state.viewers)) {
    throw new Error('SessionAggregate snapshot viewers must be an object');
  }
  if (state.primaryViewerKey !== null && typeof state.primaryViewerKey !== 'string') {
    throw new Error('SessionAggregate snapshot primary viewer is invalid');
  }
  if (!Number.isSafeInteger(state.primaryClaimedAtMs) || state.primaryClaimedAtMs < 0
      || (state.primaryViewerKey === null && state.primaryClaimedAtMs !== 0)) {
    throw new Error('SessionAggregate snapshot primary viewer time is invalid');
  }
  const viewerEntries = Object.entries(state.viewers);
  if (viewerEntries.length > MAX_SESSION_VIEWERS) throw new Error('SessionAggregate snapshot has too many viewers');
  let maxBaselineGeneration = 0;
  for (const [clientId, viewer] of viewerEntries) {
    assertExactKeys(viewer, [
      'viewerKey', 'clientId', 'socketGeneration', 'connected', 'role',
      'visibility', 'visibilityGeneration', 'dimensions', 'dimensionSource',
      'dimensionObservedAtMs', 'lastInteractionAtMs', 'activation',
    ], `viewer ${clientId}`);
    if (!validViewerClientId(clientId) || viewer.clientId !== clientId
        || viewer.viewerKey !== viewerKey(clientId, viewer.socketGeneration)) {
      throw new Error(`SessionAggregate snapshot viewer identity is invalid: ${clientId}`);
    }
    if (!Number.isSafeInteger(viewer.socketGeneration) || viewer.socketGeneration <= 0) {
      throw new Error(`SessionAggregate snapshot socket generation is invalid: ${clientId}`);
    }
    if (typeof viewer.connected !== 'boolean') {
      throw new Error(`SessionAggregate snapshot connected flag is invalid: ${clientId}`);
    }
    if (!viewer.connected && viewer.visibility !== 'hidden') {
      throw new Error(`SessionAggregate snapshot disconnected viewer visibility is invalid: ${clientId}`);
    }
    if (!['primary', 'secondary'].includes(viewer.role)) {
      throw new Error(`SessionAggregate snapshot role is invalid: ${clientId}`);
    }
    if (!['visible', 'hidden'].includes(viewer.visibility)) {
      throw new Error(`SessionAggregate snapshot visibility is invalid: ${clientId}`);
    }
    if (!Number.isSafeInteger(viewer.visibilityGeneration) || viewer.visibilityGeneration < 0) {
      throw new Error(`SessionAggregate snapshot visibility generation is invalid: ${clientId}`);
    }
    if (viewer.dimensions !== null) assertExactKeys(viewer.dimensions, ['rows', 'cols'], `dimensions ${clientId}`);
    if (!validDimensionsRecord(viewer.dimensions)) {
      throw new Error(`SessionAggregate snapshot dimensions are invalid: ${clientId}`);
    }
    if (!['default', 'measured', 'receipt'].includes(viewer.dimensionSource)
        || !Number.isSafeInteger(viewer.dimensionObservedAtMs) || viewer.dimensionObservedAtMs < 0
        || !Number.isSafeInteger(viewer.lastInteractionAtMs) || viewer.lastInteractionAtMs < 0) {
      throw new Error(`SessionAggregate snapshot viewer geometry metadata is invalid: ${clientId}`);
    }
    assertExactKeys(viewer.activation, [
      'epoch', 'phase', 'authorityGeneration', 'baseline', 'painted',
    ], `activation ${clientId}`);
    if (viewer.activation.baseline !== null) {
      assertExactKeys(viewer.activation.baseline, [
        'status', 'disposition', 'receiptToken', 'historyGeneration',
        'processGeneration', 'transcriptHwm', 'lineage', 'seedId', 'prefixFp',
        'cols', 'rowHwm', 'sourceRowHwm', 'authorityGeneration', 'epoch', 'decision',
      ], `baseline ${clientId}`);
      maxBaselineGeneration = Math.max(maxBaselineGeneration, viewer.activation.baseline.historyGeneration);
    }
    if (!validActivation(viewer.activation)) {
      throw new Error(`SessionAggregate snapshot activation is invalid: ${clientId}`);
    }
    if (viewer.activation.authorityGeneration > state.ownerGeneration) {
      throw new Error(`SessionAggregate snapshot activation authority is invalid: ${clientId}`);
    }
  }
  if (state.history.generation < maxBaselineGeneration) {
    throw new Error('SessionAggregate snapshot history trails a viewer baseline');
  }
  for (const [label, owner] of [['geometryOwner', state.geometryOwner], ['inputOwner', state.inputOwner]]) {
    if (owner !== null) {
      assertExactKeys(owner, [
        'viewerKey', 'clientId', 'socketGeneration', 'generation', 'rows', 'cols',
        'measurementId', 'layoutEpoch', 'claimedAtMs', 'lastInteractionAtMs',
        'forcedConvergenceEpoch',
      ], label);
    }
  }
  if (!validOwner(state, state.geometryOwner) || !validOwner(state, state.inputOwner)) {
    throw new Error('SessionAggregate snapshot owner is stale');
  }
  if ((state.geometryOwner && !validOwnerMetadata(state.geometryOwner))
      || (state.inputOwner && !validOwnerMetadata(state.inputOwner))) {
    throw new Error('SessionAggregate snapshot owner metadata is invalid');
  }
  if (JSON.stringify(state.geometryOwner) !== JSON.stringify(state.inputOwner)) {
    throw new Error('SessionAggregate snapshot geometry/input ownership diverged');
  }
  if (state.primaryViewerKey !== null) {
    const primary = Object.values(state.viewers).find(viewer => viewer.viewerKey === state.primaryViewerKey);
    if (!primary?.connected || primary.role !== 'primary') {
      throw new Error('SessionAggregate snapshot primary viewer is stale');
    }
  }
  if (state.geometryOwner) {
    if (state.geometryOwner.generation !== state.ownerGeneration
        || !validDimensionsRecord({ rows: state.geometryOwner.rows, cols: state.geometryOwner.cols })) {
      throw new Error('SessionAggregate snapshot owner generation or dimensions are invalid');
    }
    const ownerViewer = state.viewers[state.geometryOwner.clientId];
    if (!ownerViewer.dimensions
        || ownerViewer.dimensions.rows !== state.geometryOwner.rows
        || ownerViewer.dimensions.cols !== state.geometryOwner.cols) {
      throw new Error('SessionAggregate snapshot owner dimensions diverged from viewer');
    }
    for (const viewer of Object.values(state.viewers)) {
      const expectedRole = viewer.connected && viewer.viewerKey === state.primaryViewerKey
        ? 'primary'
        : 'secondary';
      if (viewer.role !== expectedRole) throw new Error('SessionAggregate snapshot viewer role diverged from owner');
    }
    if (state.primaryViewerKey !== state.geometryOwner.viewerKey) {
      throw new Error('SessionAggregate snapshot primary viewer diverged from owner');
    }
  } else if (Object.values(state.viewers).some(viewer => (
    viewer.role === 'primary' && viewer.viewerKey !== state.primaryViewerKey
  ))) {
    throw new Error('SessionAggregate snapshot primary viewer role is invalid');
  }

  const cleanViewers = {};
  for (const [clientId, viewer] of viewerEntries) {
    cleanViewers[clientId] = {
      viewerKey: viewer.viewerKey,
      clientId: viewer.clientId,
      socketGeneration: viewer.socketGeneration,
      connected: viewer.connected,
      role: viewer.role,
      visibility: viewer.visibility,
      visibilityGeneration: viewer.visibilityGeneration,
      dimensions: viewer.dimensions ? { rows: viewer.dimensions.rows, cols: viewer.dimensions.cols } : null,
      dimensionSource: viewer.dimensionSource,
      dimensionObservedAtMs: viewer.dimensionObservedAtMs,
      lastInteractionAtMs: viewer.lastInteractionAtMs,
      activation: {
        epoch: viewer.activation.epoch,
        phase: viewer.activation.phase,
        authorityGeneration: viewer.activation.authorityGeneration,
        baseline: viewer.activation.baseline ? {
          status: viewer.activation.baseline.status,
          disposition: viewer.activation.baseline.disposition,
          receiptToken: viewer.activation.baseline.receiptToken,
          historyGeneration: viewer.activation.baseline.historyGeneration,
          processGeneration: viewer.activation.baseline.processGeneration,
          transcriptHwm: viewer.activation.baseline.transcriptHwm,
          lineage: viewer.activation.baseline.lineage,
          seedId: viewer.activation.baseline.seedId,
          prefixFp: viewer.activation.baseline.prefixFp,
          cols: viewer.activation.baseline.cols,
          rowHwm: viewer.activation.baseline.rowHwm,
          sourceRowHwm: viewer.activation.baseline.sourceRowHwm,
          authorityGeneration: viewer.activation.baseline.authorityGeneration,
          epoch: viewer.activation.baseline.epoch,
          decision: viewer.activation.baseline.decision,
        } : null,
        painted: viewer.activation.painted,
      },
    };
  }
  const copyOwner = owner => owner ? {
    viewerKey: owner.viewerKey,
    clientId: owner.clientId,
    socketGeneration: owner.socketGeneration,
    generation: owner.generation,
    rows: owner.rows,
    cols: owner.cols,
    measurementId: owner.measurementId,
    layoutEpoch: owner.layoutEpoch,
    claimedAtMs: owner.claimedAtMs,
    lastInteractionAtMs: owner.lastInteractionAtMs,
    forcedConvergenceEpoch: owner.forcedConvergenceEpoch,
  } : null;
  return deepFreeze({
    schemaVersion: state.schemaVersion,
    sessionId: state.sessionId,
    revision: state.revision,
    provider: {
      alive: state.provider.alive,
      status: state.provider.status,
      processGeneration: state.provider.processGeneration,
    },
    history: {
      generation: state.history.generation,
      identity: state.history.identity ? {
        transcriptHwm: state.history.identity.transcriptHwm,
        lineage: state.history.identity.lineage,
      } : null,
    },
    ownerGeneration: state.ownerGeneration,
    primaryViewerKey: state.primaryViewerKey,
    primaryClaimedAtMs: state.primaryClaimedAtMs,
    geometryOwner: copyOwner(state.geometryOwner),
    inputOwner: copyOwner(state.inputOwner),
    viewers: cleanViewers,
  });
}

module.exports = {
  MAX_SESSION_VIEWERS,
  SESSION_AGGREGATE_SCHEMA_VERSION,
  cloneAggregateState,
  createSessionAggregateState,
  createViewerRecord,
  deepFreeze,
  rehydrateSessionAggregateState,
  baselineDecisionMatches,
  validViewerClientId,
  viewerKey,
};
