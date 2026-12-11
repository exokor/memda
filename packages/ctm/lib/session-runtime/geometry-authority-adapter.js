'use strict';

const { revokeGeometryLease } = require('../terminal-geometry-claim');

function createSessionGeometryAuthorityAdapter({ authority, now = Date.now } = {}) {
  if (!authority
      || typeof authority.lease !== 'function'
      || typeof authority.recordDimensions !== 'function') {
    throw new Error('GeometryAuthorityAdapter requires the aggregate geometry authority');
  }
  const departGraceUntilBySession = new WeakMap();

  const lease = (_session, sessionId) => authority.lease(sessionId);
  const ownerClient = (session, sessionId) => authority.ownerClient(sessionId, session?.clients);
  const focusClient = (session, sessionId) => authority.primaryClient(sessionId, session?.clients);
  const dimensions = (client, sessionId) => authority.dimensions(sessionId, client);
  const interactionAt = (client, sessionId) => (
    Number(authority.viewer(sessionId, client)?.lastInteractionAtMs || 0)
  );
  const focusClaimedAt = (_session, sessionId, currentLease) => (
    currentLease?.clientId
      ? Number(currentLease.claimedAtMs || 0)
      : authority.primaryClaimedAtMs(sessionId)
  );

  function commitLease(_session, sessionId, nextLease) {
    return authority.commitLease(sessionId, nextLease);
  }

  function revokeLease(_session, sessionId, previousLease) {
    const nextLease = revokeGeometryLease(previousLease);
    const receipt = authority.revokeLease(sessionId, {
      clientId: previousLease?.clientId,
      socketGeneration: previousLease?.socketGeneration,
      ownerGeneration: nextLease.ownerGeneration,
    });
    return receipt.status === 'rejected'
      ? { receipt, lease: previousLease }
      : { receipt, lease: nextLease };
  }

  function recordDimensions(client, sessionId, cols, rows, source = 'default') {
    if (!client || !sessionId || !(cols > 0) || !(rows > 0)) {
      return Object.freeze({ status: 'rejected' });
    }
    return authority.recordDimensions({ sessionId, client, cols, rows, source });
  }

  function noteInteraction(client, sessionId) {
    if (!client || !sessionId) return Object.freeze({ status: 'rejected' });
    return authority.noteInteraction({ sessionId, client, atMs: Number(now()) });
  }

  const selectPrimary = (sessionId, client, claimedAtMs) => (
    authority.selectPrimary(sessionId, client, claimedAtMs)
  );
  const clearPrimary = sessionId => authority.clearPrimary(sessionId);

  function departGraceUntil(session) {
    return session && typeof session === 'object'
      ? Number(departGraceUntilBySession.get(session) || 0)
      : 0;
  }

  function setDepartGraceUntil(session, dueAt) {
    if (!session || typeof session !== 'object') return 0;
    const normalized = Math.max(0, Number(dueAt) || 0);
    if (normalized) departGraceUntilBySession.set(session, normalized);
    else departGraceUntilBySession.delete(session);
    return normalized;
  }

  const viewers = (session, sessionId) => (
    Array.isArray(session?.clients) ? authority.viewers(sessionId, session.clients) : []
  );

  function findClient(session, sessionId, clientId, socketGeneration) {
    return authority.client(sessionId, session?.clients, clientId, socketGeneration);
  }

  function electPrimary(session, sessionId, {
    focusOwnerEnabled,
    hysteresisEnabled,
    gridProvenance,
    mayHoldFocus,
    staleOwnerDecision,
  } = {}) {
    const rows = viewers(session, sessionId);
    const measurable = rows.filter(row => !gridProvenance || mayHoldFocus(row));
    const buildEligible = measurable.filter(row => (
      staleOwnerDecision({ candidateEligible: row.ws.clientBuild?.geometryOwnerEligible }).reason === 'eligible'
    ));
    const eligible = buildEligible.length ? buildEligible : measurable;
    if (!eligible.length) return null;
    const focus = focusClient(session, sessionId);
    if (focusOwnerEnabled && focus) {
      const owner = eligible.find(row => row.ws === focus);
      if (owner) return owner;
    }
    if (hysteresisEnabled && !focus && departGraceUntil(session) > Number(now())) return null;
    const sticky = session?._primaryWs && eligible.find(row => row.ws === session._primaryWs);
    if (sticky) return sticky;
    let best = eligible[0];
    for (const row of eligible) if (row.interactAt > best.interactAt) best = row;
    return best;
  }

  function arbitrate(session, sessionId, options) {
    const rows = viewers(session, sessionId);
    let primary = electPrimary(session, sessionId, options);
    const current = focusClient(session, sessionId);
    if (primary && current !== primary.ws) {
      const receipt = selectPrimary(sessionId, primary.ws, Number(now()));
      if (receipt.status === 'rejected') primary = rows.find(row => row.ws === current) || null;
    } else if (!primary && current) {
      const receipt = clearPrimary(sessionId);
      if (receipt.status === 'rejected') primary = rows.find(row => row.ws === current) || null;
    }
    session._primaryWs = primary ? primary.ws : null;
    // Only a viewer with a
    // MEASURED grid is a secondary (same predicate as election). A hidden tab's 80x24 default
    // terminal must not flip _hasSecondaryViewers and schedule a push per flush.
    const measurable = (row) => !options?.gridProvenance || (typeof options?.mayHoldFocus === 'function' ? options.mayHoldFocus(row) : true);
    const secondaries = (primary ? rows.filter(row => row.ws !== primary.ws) : rows.slice()).filter(measurable);
    session._hasSecondaryViewers = secondaries.length > 0;
    return {
      viewerCount: rows.length,
      primaryWs: primary ? primary.ws : null,
      primaryCols: primary ? primary.cols : (session._ptyCols || 0),
      primaryRows: primary ? primary.rows : (session._ptyRows || 0),
      secondaries,
      viewers: rows,
    };
  }

  return Object.freeze({
    arbitrate,
    clearPrimary,
    commitLease,
    departGraceUntil,
    dimensions,
    electPrimary,
    findClient,
    focusClaimedAt,
    focusClient,
    interactionAt,
    lease,
    noteInteraction,
    ownerClient,
    recordDimensions,
    revokeLease,
    selectPrimary,
    setDepartGraceUntil,
    viewers,
  });
}

module.exports = { createSessionGeometryAuthorityAdapter };
