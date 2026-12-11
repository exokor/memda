'use strict';

const { deepFreeze } = require('./aggregate-state');

function copyOwner(owner) {
  if (!owner) return null;
  return {
    viewerKey: owner.viewerKey,
    socketGeneration: owner.socketGeneration,
    generation: owner.generation,
    rows: owner.rows,
    cols: owner.cols,
  };
}

function projectSessionRuntimeProjectionV1(state) {
  const viewers = Object.values(state.viewers || {})
    .map(viewer => ({
      viewerKey: viewer.viewerKey,
      socketGeneration: viewer.socketGeneration,
      connected: viewer.connected,
      role: viewer.role,
      visibility: viewer.visibility,
      visibilityGeneration: viewer.visibilityGeneration,
      dimensions: viewer.dimensions ? { ...viewer.dimensions } : null,
      activation: {
        epoch: viewer.activation.epoch,
        phase: viewer.activation.phase,
        authorityGeneration: viewer.activation.authorityGeneration,
        baseline: viewer.activation.baseline ? { ...viewer.activation.baseline } : null,
        painted: viewer.activation.painted,
      },
    }))
    .sort((a, b) => a.viewerKey.localeCompare(b.viewerKey));
  return deepFreeze({
    schemaVersion: 1,
    sessionId: state.sessionId,
    revision: state.revision,
    session: {
      provider: { ...state.provider },
      historyGeneration: state.history.generation,
      historyIdentity: state.history.identity ? { ...state.history.identity } : null,
      ownerGeneration: state.ownerGeneration,
      geometryOwner: copyOwner(state.geometryOwner),
      inputOwner: copyOwner(state.inputOwner),
    },
    viewers,
  });
}

module.exports = { projectSessionRuntimeProjectionV1 };
