'use strict';

const { viewerKey } = require('./aggregate-state');

const REVOKED_LEASE_BASE = Object.freeze({
  protocolVersion: 2,
  clientId: '',
  socketGeneration: 0,
  measurementId: 0,
  layoutEpoch: 0,
  cols: 0,
  rows: 0,
  claimedAtMs: 0,
  lastInteractionAtMs: 0,
});

function createSessionGeometryAuthority({ registry, now = Date.now } = {}) {
  if (!registry
      || typeof registry.dispatchSync !== 'function'
      || typeof registry.snapshot !== 'function'
      || typeof registry.projection !== 'function') {
    throw new Error('SessionGeometryAuthority requires a synchronous runtime registry');
  }
  let observations = 0;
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

  function dimensions(sessionId, client) {
    const row = viewer(sessionId, client);
    if (!row?.dimensions) return null;
    return Object.freeze({
      cols: row.dimensions.cols,
      rows: row.dimensions.rows,
      source: row.dimensionSource,
      observedAtMs: row.dimensionObservedAtMs,
    });
  }

  function recordDimensions({ sessionId, client, cols, rows, source = 'default' } = {}) {
    return dispatch(sessionId, {
      type: 'viewer-dimensions-observed',
      clientId: String(client?.clientId || ''),
      socketGeneration: Number(client?.socketGeneration || 0),
      cols: Number(cols),
      rows: Number(rows),
      source: String(source || 'default'),
      observedAtMs: Number(now()),
    });
  }

  function noteInteraction({ sessionId, client, atMs = now() } = {}) {
    return dispatch(sessionId, {
      type: 'viewer-interacted',
      clientId: String(client?.clientId || ''),
      socketGeneration: Number(client?.socketGeneration || 0),
      atMs: Number(atMs),
    });
  }

  function commitLease(sessionId, nextLease = {}) {
    return dispatch(sessionId, {
      type: 'geometry-claimed',
      clientId: String(nextLease.clientId || ''),
      socketGeneration: Number(nextLease.socketGeneration || 0),
      ownerGeneration: Number(nextLease.ownerGeneration || 0),
      rows: Number(nextLease.rows || 0),
      cols: Number(nextLease.cols || 0),
      measurementId: Number(nextLease.measurementId || 0),
      layoutEpoch: Number(nextLease.layoutEpoch || 0),
      claimedAtMs: Number(nextLease.claimedAtMs || 0),
      lastInteractionAtMs: Number(nextLease.lastInteractionAtMs || 0),
      forcedConvergenceEpoch: Number(
        nextLease.forcedConvergenceEpoch || nextLease._forcedConvergenceEpoch || 0,
      ),
    });
  }

  function revokeLease(sessionId, input = {}) {
    return dispatch(sessionId, {
      type: 'geometry-owner-revoked',
      clientId: String(input.clientId || ''),
      socketGeneration: Number(input.socketGeneration || 0),
      ownerGeneration: Number(input.ownerGeneration || 0),
    });
  }

  function lease(sessionId) {
    const snapshot = state(sessionId);
    const owner = snapshot?.geometryOwner || null;
    if (!owner) {
      return Object.freeze({
        ...REVOKED_LEASE_BASE,
        ownerGeneration: Number(snapshot?.ownerGeneration || 0),
      });
    }
    const value = {
      protocolVersion: 2,
      clientId: owner.clientId,
      socketGeneration: owner.socketGeneration,
      ownerGeneration: owner.generation,
      measurementId: owner.measurementId,
      layoutEpoch: owner.layoutEpoch,
      cols: owner.cols,
      rows: owner.rows,
      claimedAtMs: owner.claimedAtMs,
      lastInteractionAtMs: owner.lastInteractionAtMs,
    };
    if (owner.forcedConvergenceEpoch > 0) {
      value._forcedConvergenceEpoch = owner.forcedConvergenceEpoch;
    }
    return Object.freeze(value);
  }

  function ownerClient(sessionId, clients = []) {
    const owner = state(sessionId)?.geometryOwner;
    if (!owner) return null;
    return clients.find(client => (
      client?.readyState === 1
      && viewerKey(client.clientId, client.socketGeneration) === owner.viewerKey
    )) || null;
  }

  function primaryClient(sessionId, clients = []) {
    const primaryViewerKey = state(sessionId)?.primaryViewerKey;
    if (!primaryViewerKey) return null;
    return clients.find(client => (
      client?.readyState === 1
      && viewerKey(client.clientId, client.socketGeneration) === primaryViewerKey
    )) || null;
  }

  function primaryClaimedAtMs(sessionId) {
    return Number(state(sessionId)?.primaryClaimedAtMs || 0);
  }

  function client(sessionId, clients = [], clientId = '', socketGeneration = 0) {
    const row = state(sessionId)?.viewers?.[String(clientId || '')] || null;
    if (!row || !row.connected || row.socketGeneration !== Number(socketGeneration || 0)) return null;
    return clients.find(candidate => (
      candidate?.readyState === 1
      && viewerKey(candidate.clientId, candidate.socketGeneration) === row.viewerKey
    )) || null;
  }

  function selectPrimary(sessionId, client, claimedAtMs = now()) {
    return dispatch(sessionId, {
      type: 'primary-viewer-selected',
      clientId: String(client?.clientId || ''),
      socketGeneration: Number(client?.socketGeneration || 0),
      claimedAtMs: Number(claimedAtMs),
    });
  }

  function clearPrimary(sessionId) {
    const snapshot = state(sessionId);
    if (!snapshot?.primaryViewerKey) return Object.freeze({ status: 'noop' });
    const row = Object.values(snapshot.viewers)
      .find(viewer => viewer.viewerKey === snapshot.primaryViewerKey) || null;
    if (!row) return Object.freeze({ status: 'noop' });
    return dispatch(sessionId, {
      type: 'primary-viewer-cleared',
      clientId: row.clientId,
      socketGeneration: row.socketGeneration,
    });
  }

  function isOwner(sessionId, client) {
    const owner = state(sessionId)?.geometryOwner;
    return !!owner && owner.viewerKey === viewerKey(client?.clientId, client?.socketGeneration);
  }

  function viewers(sessionId, clients = []) {
    const snapshot = state(sessionId);
    if (!snapshot) return Object.freeze([]);
    const sockets = new Map(clients.map(client => [
      viewerKey(client?.clientId, client?.socketGeneration), client,
    ]));
    return Object.freeze(Object.values(snapshot.viewers)
      .filter(row => row.connected && row.dimensions && sockets.get(row.viewerKey)?.readyState === 1)
      .sort((a, b) => a.viewerKey.localeCompare(b.viewerKey))
      .map(row => Object.freeze({
        ws: sockets.get(row.viewerKey),
        cols: row.dimensions.cols,
        rows: row.dimensions.rows,
        source: row.dimensionSource,
        interactAt: row.lastInteractionAtMs || row.dimensionObservedAtMs,
      })));
  }

  function publicProjection(sessionId) {
    const projection = registry.projection(String(sessionId || ''));
    const owner = projection?.session?.geometryOwner || null;
    return Object.freeze({
      viewerCount: (projection?.viewers || []).filter(row => row.connected).length,
      geometryOwner: owner ? Object.freeze({
        generation: owner.generation, cols: owner.cols, rows: owner.rows,
      }) : null,
      viewers: Object.freeze((projection?.viewers || []).filter(row => row.connected).map(row => Object.freeze({
        role: row.role,
        visibility: row.visibility,
        dimensions: row.dimensions,
      }))),
    });
  }

  function status() {
    return Object.freeze({
      schemaVersion: 1,
      authority: 'aggregate',
      observations,
      rejected,
    });
  }

  function diagnostics(sessionId) {
    const runtime = typeof registry.diagnostics === 'function'
      ? registry.diagnostics(sessionId)
      : { registry: {}, projection: null };
    return Object.freeze({ ...runtime, geometryAuthority: status() });
  }

  return Object.freeze({
    clearPrimary,
    client,
    commitLease,
    diagnostics,
    dimensions,
    isOwner,
    lease,
    noteInteraction,
    ownerClient,
    primaryClaimedAtMs,
    primaryClient,
    publicProjection,
    recordDimensions,
    revokeLease,
    selectPrimary,
    status,
    viewer,
    viewers,
  });
}

module.exports = { createSessionGeometryAuthority };
