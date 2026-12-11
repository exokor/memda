'use strict';

function createSessionPaintAuthority({ registry } = {}) {
  if (!registry
      || typeof registry.dispatchSync !== 'function'
      || typeof registry.snapshot !== 'function') {
    throw new Error('SessionPaintAuthority requires a synchronous runtime registry');
  }
  let observations = 0;
  let visibilityChanges = 0;
  let paints = 0;
  let rejected = 0;

  function dispatch(sessionId, event) {
    observations += 1;
    const receipt = registry.dispatchSync(String(sessionId || ''), event);
    if (receipt?.status === 'rejected') rejected += 1;
    return receipt;
  }

  function state(sessionId) {
    return registry.snapshot(String(sessionId || ''));
  }

  function viewer(sessionId, client) {
    const row = state(sessionId)?.viewers?.[String(client?.clientId || '')] || null;
    if (!row || row.socketGeneration !== Number(client?.socketGeneration || 0)) return null;
    return row;
  }

  function observeVisibility({ sessionId, client, visible } = {}) {
    const receipt = dispatch(sessionId, {
      type: 'viewer-visibility-changed',
      clientId: String(client?.clientId || ''),
      socketGeneration: Number(client?.socketGeneration || 0),
      visibility: visible ? 'visible' : 'hidden',
    });
    if (receipt.status !== 'rejected') visibilityChanges += 1;
    return receipt;
  }

  function observePainted({ sessionId, client, ownerGeneration, epoch } = {}) {
    const receipt = dispatch(sessionId, {
      type: 'paint-observed',
      clientId: String(client?.clientId || ''),
      socketGeneration: Number(client?.socketGeneration || 0),
      ownerGeneration: Number(ownerGeneration || 0),
      epoch: Number(epoch || 0),
    });
    if (receipt.status !== 'rejected') paints += 1;
    return receipt;
  }

  function visible(sessionId, client) {
    return viewer(sessionId, client)?.visibility === 'visible';
  }

  function painted(sessionId, client) {
    return viewer(sessionId, client)?.activation?.painted === true;
  }

  function phase(sessionId, client) {
    return viewer(sessionId, client)?.activation?.phase || null;
  }

  function status() {
    return Object.freeze({
      schemaVersion: 1,
      authority: 'aggregate',
      observations,
      visibilityChanges,
      paints,
      rejected,
    });
  }

  function diagnostics(sessionId) {
    const runtime = typeof registry.diagnostics === 'function'
      ? registry.diagnostics(sessionId)
      : { registry: {}, projection: null };
    return Object.freeze({ ...runtime, paintAuthority: status() });
  }

  return Object.freeze({
    diagnostics,
    observePainted,
    observeVisibility,
    painted,
    phase,
    status,
    viewer,
    visible,
  });
}

module.exports = { createSessionPaintAuthority };
