'use strict';

const {
  MAX_SESSION_VIEWERS,
  baselineDecisionMatches,
  cloneAggregateState,
  createViewerRecord,
  deepFreeze,
  validViewerClientId,
  viewerKey,
} = require('./aggregate-state');

const AGGREGATE_EVENT_TYPES = Object.freeze([
  'provider-observed',
  'viewer-connected',
  'viewer-disconnected',
  'viewer-visibility-changed',
  'viewer-dimensions-observed',
  'viewer-interacted',
  'primary-viewer-selected',
  'primary-viewer-cleared',
  'geometry-claimed',
  'geometry-owner-revoked',
  'activation-started',
  'baseline-offered',
  'baseline-accepted',
  'baseline-retry-requested',
  'paint-observed',
  'session-detached',
]);
const EVENT_TYPES = new Set(AGGREGATE_EVENT_TYPES);
const EVENT_FIELDS = Object.freeze({
  'provider-observed': ['type', 'sessionId', 'processGeneration', 'status'],
  'viewer-connected': ['type', 'sessionId', 'clientId', 'socketGeneration'],
  'viewer-disconnected': ['type', 'sessionId', 'clientId', 'socketGeneration'],
  'viewer-visibility-changed': ['type', 'sessionId', 'clientId', 'socketGeneration', 'visibility'],
  'viewer-dimensions-observed': [
    'type', 'sessionId', 'clientId', 'socketGeneration', 'rows', 'cols', 'source', 'observedAtMs',
  ],
  'viewer-interacted': ['type', 'sessionId', 'clientId', 'socketGeneration', 'atMs'],
  'primary-viewer-selected': ['type', 'sessionId', 'clientId', 'socketGeneration', 'claimedAtMs'],
  'primary-viewer-cleared': ['type', 'sessionId', 'clientId', 'socketGeneration'],
  'geometry-claimed': [
    'type', 'sessionId', 'clientId', 'socketGeneration', 'ownerGeneration', 'rows', 'cols',
    'measurementId', 'layoutEpoch', 'claimedAtMs', 'lastInteractionAtMs',
    'forcedConvergenceEpoch',
  ],
  'geometry-owner-revoked': ['type', 'sessionId', 'clientId', 'socketGeneration', 'ownerGeneration'],
  'activation-started': ['type', 'sessionId', 'clientId', 'socketGeneration', 'ownerGeneration', 'epoch'],
  'baseline-offered': [
    'type', 'sessionId', 'clientId', 'socketGeneration', 'ownerGeneration', 'epoch',
    'previousHistoryGeneration', 'historyGeneration', 'processGeneration',
    'transcriptHwm', 'lineage', 'seedId', 'prefixFp', 'cols', 'rowHwm', 'sourceRowHwm',
    'disposition', 'receiptToken',
  ],
  'baseline-accepted': [
    'type', 'sessionId', 'clientId', 'socketGeneration', 'ownerGeneration', 'epoch',
    'receiptToken', 'decision',
  ],
  'baseline-retry-requested': [
    'type', 'sessionId', 'clientId', 'socketGeneration', 'ownerGeneration', 'epoch',
    'receiptToken', 'reason',
  ],
  'paint-observed': ['type', 'sessionId', 'clientId', 'socketGeneration', 'ownerGeneration', 'epoch'],
  'session-detached': ['type', 'sessionId'],
});

function violation(code, event) {
  return Object.freeze({ code, eventType: String(event?.type || '') });
}

function result(state, violations = []) {
  return Object.freeze({
    state,
    changed: false,
    violations: Object.freeze(violations),
  });
}

function commit(state, next) {
  next.revision = state.revision + 1;
  return Object.freeze({
    state: deepFreeze(next),
    changed: true,
    violations: Object.freeze([]),
  });
}

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validDimensions(event) {
  return positiveInt(event.rows) && positiveInt(event.cols)
    && Number(event.rows) <= 1000 && Number(event.cols) <= 1000;
}

function boundedString(value, maxLength = 256) {
  return typeof value === 'string' && value.length <= maxLength;
}

function validBaselineOffer(event) {
  return ['seed', 'delta', 'unchanged', 'unavailable'].includes(event.disposition)
    && /^[a-f0-9]{32}$/.test(event.receiptToken)
    && nonNegativeInt(event.processGeneration)
    && boundedString(event.transcriptHwm)
    && boundedString(event.lineage)
    && boundedString(event.seedId)
    && boundedString(event.prefixFp)
    && positiveInt(event.cols) && event.cols <= 1000
    && nonNegativeInt(event.rowHwm)
    && nonNegativeInt(event.sourceRowHwm);
}

function historyIdentity(event) {
  return {
    transcriptHwm: event.transcriptHwm,
    lineage: event.lineage,
  };
}

function sameHistoryIdentity(a, b) {
  return !!a && !!b
    && a.transcriptHwm === b.transcriptHwm
    && a.lineage === b.lineage;
}

function baselineMatchesOffer(current, event) {
  return !!current
    && current.receiptToken === event.receiptToken
    && current.disposition === event.disposition
    && current.historyGeneration === event.historyGeneration
    && current.processGeneration === event.processGeneration
    && current.transcriptHwm === event.transcriptHwm
    && current.lineage === event.lineage
    && current.seedId === event.seedId
    && current.prefixFp === event.prefixFp
    && current.cols === event.cols
    && current.rowHwm === event.rowHwm
    && current.sourceRowHwm === event.sourceRowHwm
    && current.authorityGeneration === event.ownerGeneration
    && current.epoch === event.epoch;
}

function baselineFence(state, event) {
  const selected = viewerForEvent(state, event);
  if (selected.error) return { error: selected.error };
  if (!positiveInt(event.ownerGeneration)) return { error: 'invalid-owner-generation' };
  if (!positiveInt(event.epoch)) return { error: 'invalid-activation-epoch' };
  const activation = selected.viewer.activation;
  if (event.ownerGeneration !== state.ownerGeneration
      || event.ownerGeneration !== activation.authorityGeneration) {
    return { error: 'stale-owner-generation' };
  }
  if (event.epoch !== activation.epoch) return { error: 'stale-activation-epoch' };
  return { viewer: selected.viewer, activation };
}

function viewerForEvent(state, event, { allowDisconnected = false } = {}) {
  if (!validViewerClientId(event.clientId) || !positiveInt(event.socketGeneration)) {
    return { error: 'invalid-viewer-identity' };
  }
  const viewer = state.viewers[event.clientId];
  if (!viewer) return { error: 'unknown-viewer' };
  if (viewer.socketGeneration !== event.socketGeneration) {
    return { error: 'stale-socket-generation' };
  }
  if (!viewer.connected && !allowDisconnected) return { error: 'viewer-disconnected' };
  return { viewer };
}

function nonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function geometryMetadata(event, generation) {
  return {
    measurementId: positiveInt(event.measurementId) ? Number(event.measurementId) : generation,
    layoutEpoch: positiveInt(event.layoutEpoch) ? Number(event.layoutEpoch) : generation,
    claimedAtMs: nonNegativeInt(event.claimedAtMs) ? Number(event.claimedAtMs) : 0,
    lastInteractionAtMs: nonNegativeInt(event.lastInteractionAtMs)
      ? Number(event.lastInteractionAtMs) : 0,
    forcedConvergenceEpoch: nonNegativeInt(event.forcedConvergenceEpoch)
      ? Number(event.forcedConvergenceEpoch) : 0,
  };
}

function ownerIdentity(viewer, generation, dimensions, metadata) {
  return {
    viewerKey: viewer.viewerKey,
    clientId: viewer.clientId,
    socketGeneration: viewer.socketGeneration,
    generation,
    rows: dimensions.rows,
    cols: dimensions.cols,
    ...metadata,
  };
}

function sameOwner(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function resetRoles(next, primaryClientId = '', claimedAtMs = null) {
  const previousPrimary = next.primaryViewerKey;
  for (const viewer of Object.values(next.viewers)) {
    viewer.role = viewer.connected && viewer.clientId === primaryClientId ? 'primary' : 'secondary';
  }
  next.primaryViewerKey = primaryClientId ? next.viewers[primaryClientId]?.viewerKey || null : null;
  if (!next.primaryViewerKey) next.primaryClaimedAtMs = 0;
  else if (nonNegativeInt(claimedAtMs)) next.primaryClaimedAtMs = Number(claimedAtMs);
  else if (next.primaryViewerKey !== previousPrimary) next.primaryClaimedAtMs = 0;
}

function resetActivations(next) {
  for (const viewer of Object.values(next.viewers)) {
    viewer.activation = {
      epoch: 0,
      phase: 'detached',
      authorityGeneration: 0,
      baseline: null,
      painted: false,
    };
  }
}

function clearOwnerForClient(next, clientId, viewerKeyForClient = next.viewers[clientId]?.viewerKey) {
  const ownsAuthority = next.geometryOwner?.clientId === clientId
    || next.inputOwner?.clientId === clientId;
  const isPrimary = next.primaryViewerKey === viewerKeyForClient;
  if (!ownsAuthority && !isPrimary) return;
  if (ownsAuthority) {
    next.geometryOwner = null;
    next.inputOwner = null;
  }
  if (isPrimary) resetRoles(next);
}

function reduceSessionAggregate(state, event) {
  if (!state || typeof state !== 'object') throw new TypeError('SessionAggregate state is required');
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
    return result(state, [violation('invalid-event', event)]);
  }
  if (event.sessionId !== state.sessionId) return result(state, [violation('session-mismatch', event)]);
  if (!EVENT_TYPES.has(event.type)) return result(state, [violation('unknown-event', event)]);
  const allowedFields = EVENT_FIELDS[event.type];
  if (Object.keys(event).some(key => !allowedFields.includes(key))) {
    return result(state, [violation('unknown-event-field', event)]);
  }

  const next = cloneAggregateState(state);

  switch (event.type) {
    case 'viewer-connected': {
      if (!validViewerClientId(event.clientId) || !positiveInt(event.socketGeneration)) {
        return result(state, [violation('invalid-viewer-identity', event)]);
      }
      const current = state.viewers[event.clientId];
      const socketGeneration = Number(event.socketGeneration);
      if (current && socketGeneration < current.socketGeneration) {
        return result(state, [violation('stale-socket-generation', event)]);
      }
      if (current && socketGeneration === current.socketGeneration && current.connected) return result(state);
      if (!current) {
        for (const [clientId, viewer] of Object.entries(next.viewers)) {
          const ownsAuthority = next.geometryOwner?.clientId === clientId || next.inputOwner?.clientId === clientId;
          if (!viewer.connected && !ownsAuthority) delete next.viewers[clientId];
        }
        if (Object.keys(next.viewers).length >= MAX_SESSION_VIEWERS) {
          return result(state, [violation('viewer-capacity-exhausted', event)]);
        }
      }
      next.viewers[event.clientId] = createViewerRecord({ clientId: event.clientId, socketGeneration });
      if (current) clearOwnerForClient(next, event.clientId, current.viewerKey);
      break;
    }
    case 'viewer-disconnected': {
      const selected = viewerForEvent(state, event, { allowDisconnected: true });
      if (selected.error) return result(state, [violation(selected.error, event)]);
      if (!selected.viewer.connected) return result(state);
      next.viewers[event.clientId].connected = false;
      next.viewers[event.clientId].visibility = 'hidden';
      clearOwnerForClient(next, event.clientId);
      break;
    }
    case 'viewer-visibility-changed': {
      const selected = viewerForEvent(state, event);
      if (selected.error) return result(state, [violation(selected.error, event)]);
      if (event.visibility !== 'visible' && event.visibility !== 'hidden') {
        return result(state, [violation('invalid-visibility', event)]);
      }
      if (selected.viewer.visibility === event.visibility) return result(state);
      if (selected.viewer.visibilityGeneration >= Number.MAX_SAFE_INTEGER) {
        return result(state, [violation('viewer-generation-exhausted', event)]);
      }
      next.viewers[event.clientId].visibility = event.visibility;
      next.viewers[event.clientId].visibilityGeneration += 1;
      break;
    }
    case 'viewer-dimensions-observed': {
      const selected = viewerForEvent(state, event);
      if (selected.error) return result(state, [violation(selected.error, event)]);
      if (!validDimensions(event)) return result(state, [violation('invalid-dimensions', event)]);
      const dimensions = { rows: Number(event.rows), cols: Number(event.cols) };
      const source = ['default', 'measured', 'receipt'].includes(event.source)
        ? event.source : 'measured';
      const observedAtMs = nonNegativeInt(event.observedAtMs) ? Number(event.observedAtMs) : 0;
      if (source === 'receipt' && selected.viewer.dimensionSource === 'measured') return result(state);
      if (JSON.stringify(selected.viewer.dimensions) === JSON.stringify(dimensions)
          && selected.viewer.dimensionSource === source
          && selected.viewer.dimensionObservedAtMs === observedAtMs) return result(state);
      next.viewers[event.clientId].dimensions = dimensions;
      next.viewers[event.clientId].dimensionSource = source;
      next.viewers[event.clientId].dimensionObservedAtMs = observedAtMs;
      break;
    }
    case 'viewer-interacted': {
      const selected = viewerForEvent(state, event);
      if (selected.error) return result(state, [violation(selected.error, event)]);
      if (!nonNegativeInt(event.atMs)) return result(state, [violation('invalid-interaction-time', event)]);
      const atMs = Number(event.atMs);
      if (atMs < selected.viewer.lastInteractionAtMs) {
        return result(state, [violation('stale-interaction-time', event)]);
      }
      if (atMs === selected.viewer.lastInteractionAtMs) return result(state);
      next.viewers[event.clientId].lastInteractionAtMs = atMs;
      if (next.geometryOwner?.viewerKey === selected.viewer.viewerKey) {
        next.geometryOwner.lastInteractionAtMs = atMs;
        next.inputOwner.lastInteractionAtMs = atMs;
      }
      break;
    }
    case 'primary-viewer-selected': {
      const selected = viewerForEvent(state, event);
      if (selected.error) return result(state, [violation(selected.error, event)]);
      if (!selected.viewer.dimensions) return result(state, [violation('dimensions-required', event)]);
      if (!nonNegativeInt(event.claimedAtMs)) {
        return result(state, [violation('invalid-primary-claimed-time', event)]);
      }
      if (state.primaryViewerKey === selected.viewer.viewerKey) return result(state);
      resetRoles(next, event.clientId, event.claimedAtMs);
      break;
    }
    case 'primary-viewer-cleared': {
      const selected = viewerForEvent(state, event, { allowDisconnected: true });
      if (selected.error) return result(state, [violation(selected.error, event)]);
      if (!state.primaryViewerKey) return result(state);
      if (state.primaryViewerKey !== selected.viewer.viewerKey) {
        return result(state, [violation('not-primary-viewer', event)]);
      }
      if (state.geometryOwner?.viewerKey === selected.viewer.viewerKey) {
        return result(state, [violation('geometry-owner-active', event)]);
      }
      resetRoles(next);
      break;
    }
    case 'geometry-claimed': {
      const selected = viewerForEvent(state, event);
      if (selected.error) return result(state, [violation(selected.error, event)]);
      if (!validDimensions(event)) return result(state, [violation('invalid-dimensions', event)]);
      if (!positiveInt(event.ownerGeneration)) return result(state, [violation('invalid-owner-generation', event)]);
      const generation = Number(event.ownerGeneration);
      const currentGeneration = Number(state.ownerGeneration || 0);
      const dimensions = { rows: Number(event.rows), cols: Number(event.cols) };
      const metadata = geometryMetadata(event, generation);
      const owner = ownerIdentity(selected.viewer, generation, dimensions, metadata);
      if (generation < currentGeneration) return result(state, [violation('stale-owner-generation', event)]);
      if (generation === currentGeneration) {
        if (!state.geometryOwner) return result(state, [violation('stale-owner-generation', event)]);
        if (state.geometryOwner.viewerKey !== selected.viewer.viewerKey) {
          return result(state, [violation('owner-generation-conflict', event)]);
        }
        const sameMeasurement = metadata.measurementId === state.geometryOwner.measurementId;
        const sameBinding = sameMeasurement
          && metadata.layoutEpoch === state.geometryOwner.layoutEpoch
          && dimensions.rows === state.geometryOwner.rows
          && dimensions.cols === state.geometryOwner.cols;
        if (metadata.measurementId < state.geometryOwner.measurementId
            || (sameMeasurement && !sameBinding)) {
          return result(state, [violation('stale-measurement', event)]);
        }
        if (sameOwner(state.geometryOwner, owner) && sameOwner(state.inputOwner, owner)) return result(state);
        const bindingChanged = !sameBinding;
        next.viewers[event.clientId].dimensions = dimensions;
        next.viewers[event.clientId].dimensionSource = 'measured';
        next.viewers[event.clientId].dimensionObservedAtMs = metadata.claimedAtMs;
        next.viewers[event.clientId].lastInteractionAtMs = Math.max(
          next.viewers[event.clientId].lastInteractionAtMs, metadata.lastInteractionAtMs,
        );
        next.geometryOwner = owner;
        next.inputOwner = { ...owner };
        if (bindingChanged) resetActivations(next);
        break;
      }
      next.viewers[event.clientId].dimensions = dimensions;
      next.viewers[event.clientId].dimensionSource = 'measured';
      next.viewers[event.clientId].dimensionObservedAtMs = metadata.claimedAtMs;
      next.viewers[event.clientId].lastInteractionAtMs = Math.max(
        next.viewers[event.clientId].lastInteractionAtMs, metadata.lastInteractionAtMs,
      );
      next.ownerGeneration = generation;
      next.geometryOwner = owner;
      next.inputOwner = { ...owner };
      resetRoles(next, event.clientId, metadata.claimedAtMs);
      resetActivations(next);
      break;
    }
    case 'geometry-owner-revoked': {
      const selected = viewerForEvent(state, event, { allowDisconnected: true });
      if (selected.error) return result(state, [violation(selected.error, event)]);
      if (!positiveInt(event.ownerGeneration)) {
        return result(state, [violation('invalid-owner-generation', event)]);
      }
      const generation = Number(event.ownerGeneration);
      const currentGeneration = Number(state.ownerGeneration || 0);
      if (generation < currentGeneration) {
        return result(state, [violation('stale-owner-generation', event)]);
      }
      if (generation === currentGeneration) {
        if (!state.geometryOwner) return result(state);
        return result(state, [violation('stale-owner-generation', event)]);
      }
      if (state.geometryOwner && state.geometryOwner.viewerKey !== selected.viewer.viewerKey) {
        return result(state, [violation('not-geometry-owner', event)]);
      }
      next.ownerGeneration = generation;
      next.geometryOwner = null;
      next.inputOwner = null;
      resetRoles(next);
      resetActivations(next);
      break;
    }
    case 'activation-started': {
      const selected = viewerForEvent(state, event);
      if (selected.error) return result(state, [violation(selected.error, event)]);
      if (!positiveInt(event.ownerGeneration)) {
        return result(state, [violation('invalid-owner-generation', event)]);
      }
      if (!state.geometryOwner || event.ownerGeneration !== state.geometryOwner.generation) {
        return result(state, [violation('stale-owner-generation', event)]);
      }
      if (!selected.viewer.dimensions) return result(state, [violation('dimensions-required', event)]);
      if (!positiveInt(event.epoch)) return result(state, [violation('invalid-activation-epoch', event)]);
      const epoch = event.epoch;
      if (epoch < selected.viewer.activation.epoch) return result(state, [violation('stale-activation-epoch', event)]);
      if (epoch === selected.viewer.activation.epoch && selected.viewer.activation.phase !== 'detached') return result(state);
      next.viewers[event.clientId].activation = {
        epoch,
        phase: 'baseline-pending',
        authorityGeneration: event.ownerGeneration,
        baseline: null,
        painted: false,
      };
      break;
    }
    case 'baseline-offered': {
      const fenced = baselineFence(state, event);
      if (fenced.error) return result(state, [violation(fenced.error, event)]);
      if (!validBaselineOffer(event)) return result(state, [violation('invalid-baseline-offer', event)]);
      if (baselineMatchesOffer(fenced.activation.baseline, event)) return result(state);
      if (!nonNegativeInt(event.previousHistoryGeneration)
          || !positiveInt(event.historyGeneration)) {
        return result(state, [violation('invalid-history-generation', event)]);
      }
      if (event.previousHistoryGeneration !== state.history.generation) {
        return result(state, [violation('stale-history-generation', event)]);
      }
      if (fenced.activation.phase === 'detached') {
        return result(state, [violation('activation-required', event)]);
      }
      const identity = historyIdentity(event);
      const sameHistory = sameHistoryIdentity(state.history.identity, identity);
      const expectedGeneration = sameHistory
        ? state.history.generation
        : state.history.generation + 1;
      if (event.historyGeneration !== expectedGeneration) {
        return result(state, [violation('history-generation-conflict', event)]);
      }
      const baseline = {
        status: 'offered',
        disposition: event.disposition,
        receiptToken: event.receiptToken,
        historyGeneration: event.historyGeneration,
        processGeneration: event.processGeneration,
        transcriptHwm: event.transcriptHwm,
        lineage: event.lineage,
        seedId: event.seedId,
        prefixFp: event.prefixFp,
        cols: event.cols,
        rowHwm: event.rowHwm,
        sourceRowHwm: event.sourceRowHwm,
        authorityGeneration: event.ownerGeneration,
        epoch: event.epoch,
        decision: '',
      };
      if (!sameHistory) next.history = { generation: event.historyGeneration, identity };
      next.viewers[event.clientId].activation.phase = 'baseline-pending';
      next.viewers[event.clientId].activation.painted = false;
      next.viewers[event.clientId].activation.baseline = baseline;
      break;
    }
    case 'baseline-accepted': {
      const fenced = baselineFence(state, event);
      if (fenced.error) return result(state, [violation(fenced.error, event)]);
      const baseline = fenced.activation.baseline;
      if (!baseline) return result(state, [violation('baseline-offer-required', event)]);
      if (event.receiptToken !== baseline.receiptToken) {
        return result(state, [violation('baseline-receipt-token-mismatch', event)]);
      }
      if (!boundedString(event.decision, 32)
          || !baselineDecisionMatches(baseline.disposition, event.decision)) {
        return result(state, [violation('baseline-decision-mismatch', event)]);
      }
      if (baseline.historyGeneration < state.history.generation) {
        return result(state, [violation('stale-history-generation', event)]);
      }
      if (baseline.status === 'accepted') {
        return event.decision === baseline.decision
          ? result(state)
          : result(state, [violation('baseline-decision-mismatch', event)]);
      }
      next.viewers[event.clientId].activation.phase = 'presented';
      next.viewers[event.clientId].activation.painted = false;
      next.viewers[event.clientId].activation.baseline = {
        ...baseline,
        status: 'accepted',
        decision: event.decision,
      };
      break;
    }
    case 'baseline-retry-requested': {
      const fenced = baselineFence(state, event);
      if (fenced.error) return result(state, [violation(fenced.error, event)]);
      const baseline = fenced.activation.baseline;
      if (!baseline) return result(state, [violation('baseline-offer-required', event)]);
      if (event.receiptToken !== baseline.receiptToken) {
        return result(state, [violation('baseline-receipt-token-mismatch', event)]);
      }
      if (!boundedString(event.reason, 80) || !event.reason) {
        return result(state, [violation('invalid-baseline-retry-reason', event)]);
      }
      if (baseline.status !== 'offered') {
        return result(state, [violation('baseline-not-pending', event)]);
      }
      next.viewers[event.clientId].activation.phase = 'baseline-pending';
      next.viewers[event.clientId].activation.painted = false;
      next.viewers[event.clientId].activation.baseline = null;
      break;
    }
    case 'paint-observed': {
      const selected = viewerForEvent(state, event);
      if (selected.error) return result(state, [violation(selected.error, event)]);
      if (!positiveInt(event.ownerGeneration)) {
        return result(state, [violation('invalid-owner-generation', event)]);
      }
      if (!positiveInt(event.epoch)) {
        return result(state, [violation('invalid-activation-epoch', event)]);
      }
      const activation = selected.viewer.activation;
      if (event.ownerGeneration !== state.ownerGeneration
          || event.ownerGeneration !== activation.authorityGeneration) {
        return result(state, [violation('stale-owner-generation', event)]);
      }
      if (event.epoch !== activation.epoch) {
        return result(state, [violation('stale-activation-epoch', event)]);
      }
      if (activation.baseline && activation.baseline.historyGeneration < state.history.generation) {
        return result(state, [violation('stale-history-generation', event)]);
      }
      if (activation.phase === 'ready') return result(state);
      if (activation.phase !== 'presented' || activation.baseline?.status !== 'accepted') {
        return result(state, [violation('baseline-required', event)]);
      }
      if (selected.viewer.visibility !== 'visible') return result(state);
      next.viewers[event.clientId].activation.phase = 'ready';
      next.viewers[event.clientId].activation.painted = true;
      break;
    }
    case 'provider-observed': {
      if (!positiveInt(event.processGeneration)) return result(state, [violation('invalid-process-generation', event)]);
      if (event.status !== 'ready' && event.status !== 'exited') {
        return result(state, [violation('invalid-provider-status', event)]);
      }
      const generation = event.processGeneration;
      if (generation < state.provider.processGeneration) {
        return result(state, [violation('stale-process-generation', event)]);
      }
      if (generation === state.provider.processGeneration
          && state.provider.status === 'exited'
          && event.status === 'ready') {
        return result(state, [violation('stale-provider-status', event)]);
      }
      const provider = { alive: event.status === 'ready', status: event.status, processGeneration: generation };
      if (JSON.stringify(provider) === JSON.stringify(state.provider)) return result(state);
      next.provider = provider;
      break;
    }
    case 'session-detached': {
      const alreadyDetached = !state.geometryOwner
        && !state.inputOwner
        && Object.values(state.viewers).every(viewer => !viewer.connected && viewer.visibility === 'hidden');
      if (alreadyDetached) return result(state);
      for (const viewer of Object.values(next.viewers)) {
        viewer.connected = false;
        viewer.visibility = 'hidden';
        viewer.role = 'secondary';
      }
      next.geometryOwner = null;
      next.inputOwner = null;
      next.primaryViewerKey = null;
      next.primaryClaimedAtMs = 0;
      break;
    }
    default:
      return result(state, [violation('unknown-event', event)]);
  }

  return commit(state, next);
}

module.exports = {
  AGGREGATE_EVENT_TYPES,
  EVENT_FIELDS,
  reduceSessionAggregate,
  validDimensions,
  viewerKey,
};
