'use strict';

function createSessionPaintServerAdapter(options = {}) {
  const {
    authority,
    getSession,
    geometryLease,
    recordDiagnostic = () => {},
    // Test-injectable clock for the divergence window; production passes
    // nothing and gets the wall clock.
    now = Date.now,
  } = options;
  if (!authority
      || typeof authority.observeVisibility !== 'function'
      || typeof authority.observePainted !== 'function'
      || typeof authority.viewer !== 'function') {
    throw new Error('PaintServerAdapter requires the aggregate paint authority');
  }
  for (const [name, value] of Object.entries({ getSession, geometryLease })) {
    if (typeof value !== 'function') throw new Error(`PaintServerAdapter requires ${name}`);
  }

  function rejectDiagnostic(sessionId, receipt, extra) {
    recordDiagnostic(sessionId, 'terminal-paint-authority-rejected', {
      violation: String(receipt.violations?.[0]?.code || 'unknown').slice(0, 64),
      ...extra,
    });
  }

  // A declared-visible ID the projection drops, or a re-attach that finds the aggregate already
  // visible while the mirror disagrees, is the failure this adapter exists to make visible. One row
  // per (session, clientId, socketGeneration, branch) per 60 s window -- bounded, and nothing at all
  // on the healthy path. Kept closure-local rather than reaching for lib/state-sync/drop-throttle:
  // the adapter is a leaf module with no dependencies, and a Map of key -> lastAt is the whole
  // requirement. "Once ever" was wrong -- a client that diverges again
  // after an hour is a new incident, and the socketGeneration in the key keeps a fresh socket
  // from being suppressed by the previous one's window.
  const MIRROR_DIVERGENCE_WINDOW_MS = 60000;
  const MIRROR_DIVERGENCE_SEEN_MAX = 2048;
  const mirrorDivergenceLastAt = new Map();
  function noteMirrorDivergence(sessionId, ws, branch, extra) {
    const clientId = String(ws?.clientId || '');
    const socketGeneration = Number(ws?.socketGeneration || 0);
    const key = `${String(sessionId || '')}\x00${clientId}\x00${socketGeneration}\x00${String(branch || '')}`;
    const at = Number(now()) || 0;
    const lastAt = mirrorDivergenceLastAt.get(key);
    if (lastAt != null && at - lastAt < MIRROR_DIVERGENCE_WINDOW_MS) return false;
    // delete+set so the map's insertion order is recency order, making the eviction below evict
    // the least recently reported key.
    mirrorDivergenceLastAt.delete(key);
    mirrorDivergenceLastAt.set(key, at);
    while (mirrorDivergenceLastAt.size > MIRROR_DIVERGENCE_SEEN_MAX) {
      mirrorDivergenceLastAt.delete(mirrorDivergenceLastAt.keys().next().value);
    }
    recordDiagnostic(sessionId, 'viewing-mirror-divergence', {
      clientId,
      socketGeneration,
      branch: String(branch || ''),
      ...extra,
    });
    return true;
  }

  // A throwing dispatch must never escape to the caller or leave it believing the event
  // landed. Every dispatch call in this
  // file goes through here so the guard is applied exactly once.
  function safeDispatch(eventType, run) {
    try {
      return run();
    } catch (error) {
      /* REPORT: aggregate dispatch failed -- permanent mirror projection keeps prior truth */
      return { status: 'rejected', violations: [{ code: 'dispatch-threw', eventType }] };
    }
  }

  // The ONLY production assignment of `ws.viewing` -- every legacy writer site
  // (server.js socket construction/disconnect/reconnect-manifest, lib/ws/lifecycle.js
  // set-visible) is routed through applyVisibleSet/clearVisible/initVisible below so the
  // aggregate's viewer-visibility-changed events stay the single source of truth for what a
  // client is actually looking at. Readers of ws.viewing elsewhere are untouched --
  // it remains a read-only mirror of the aggregate populated by this one writer.
  function applyVisibleSet(ws, desiredSet) {
    const current = ws?.viewing instanceof Set ? ws.viewing : new Set();
    const desired = desiredSet instanceof Set ? desiredSet : new Set(desiredSet || []);
    // Remember what the client DECLARED regardless of whether every entry landed on
    // the aggregate -- a set-visible that names a session the client hasn't subscribed to
    // yet is rejected below (unknown-viewer) and stays out of the mirror, but the client
    // never re-sends set-visible once subscribe finally lands. reapplyForAttach reads this
    // to re-project the declared set the moment the viewer becomes attachable.
    if (ws) ws._declaredViewingSessions = new Set(desired);
    const added = [];
    const removed = [];
    const rejected = [];
    let skippedRetired = 0;

    for (const sessionId of desired) {
      if (current.has(sessionId)) continue;
      const receipt = safeDispatch(
        'viewer-visibility-changed',
        () => authority.observeVisibility({ sessionId, client: ws, visible: true }),
      );
      if (receipt.status === 'rejected') {
        rejected.push({ sessionId, receipt });
        rejectDiagnostic(sessionId, receipt, { kind: 'visibility', visible: true });
      } else added.push(sessionId);
    }
    for (const sessionId of current) {
      if (desired.has(sessionId)) continue;
      // A viewer the aggregate no longer has connected already
      // reads 'hidden' -- aggregate-reducer.js forces visibility to 'hidden' the moment
      // viewer-disconnected lands. A removal dispatch for such a viewer is not a real
      // divergence to reconcile, it is a guaranteed unknown-viewer/stale-socketGeneration
      // rejection on EVERY normal socket close and EVERY reconnect-manifest narrowing --
      // both detach the retiring session(s) before calling applyVisibleSet. Skip it.
      let row;
      try {
        row = authority.viewer(sessionId, ws);
      } catch {
        /* REPORT: projection read threw -- treat the viewer as rejected rather than guess its state */
        const receipt = { status: 'rejected', violations: [{ code: 'projection-threw' }] };
        rejected.push({ sessionId, receipt });
        rejectDiagnostic(sessionId, receipt, { kind: 'visibility', visible: false });
        continue;
      }
      if (!row || !row.connected) { skippedRetired += 1; continue; }
      const receipt = safeDispatch(
        'viewer-visibility-changed',
        () => authority.observeVisibility({ sessionId, client: ws, visible: false }),
      );
      if (receipt.status === 'rejected') {
        rejected.push({ sessionId, receipt });
        rejectDiagnostic(sessionId, receipt, { kind: 'visibility', visible: false });
      } else removed.push(sessionId);
    }

    // Permanent authority: project the compatibility mirror only after every aggregate
    // transition has settled. Rejected additions remain hidden; rejected removals retain the
    // last aggregate-visible state. A projection read failure preserves only a prior visible
    // mirror entry, never manufactures a new one.
    const projected = new Set();
    const projectionRows = new Map();
    for (const sessionId of new Set([...current, ...desired])) {
      try {
        const row = authority.viewer(sessionId, ws);
        projectionRows.set(sessionId, row || null);
        if (row?.connected && row.visibility === 'visible') projected.add(sessionId);
      } catch {
        /* HANDLE: projection read threw -- preserve only the prior visible mirror entry, never fabricate a new one */
        projectionRows.set(sessionId, undefined);
        if (current.has(sessionId)) projected.add(sessionId);
      }
    }
    if (ws) ws.viewing = projected;
    // Every DECLARED-visible ID the projection did not land is a mirror
    // divergence -- the shape the live freeze had. Reported with the aggregate row's own facts so
    // the next incident names its cause; nothing is recorded when every desired ID projected.
    for (const sessionId of desired) {
      if (projected.has(sessionId)) continue;
      const row = projectionRows.get(sessionId);
      noteMirrorDivergence(sessionId, ws, 'project', {
        rowPresent: row != null,
        rowGeneration: Number(row?.socketGeneration || 0),
        rowConnected: !!row?.connected,
        rowVisibility: String(row?.visibility || ''),
      });
    }
    return {
      added, removed, rejected, skippedRetired,
    };
  }

  // Mirror-only -- deliberately NOT `applyVisibleSet(ws, new
  // Set())`. Socket construction (initVisible) has no prior mirror to diff against, and
  // disconnect cleanup (clearVisible) is called AFTER the session has already been
  // detached from every session it was watching, so a diff-based dispatch would always
  // find retired viewers and dispatch nothing anyway -- doing it via applyVisibleSet just
  // pays the diff/dispatch machinery for a guaranteed no-op. Neither one is an alias of
  // applyVisibleSet or of each other; they stay two named entry points because they are
  // called from two semantically distinct sites (connect vs. close).
  function clearVisible(ws) {
    if (!ws) return;
    ws.viewing = new Set();
    // The declared-set mirror must not outlive the connection it was declared on -- a
    // stale entry here would let reapplyForAttach re-project a session onto a NEW viewer
    // (same ws object reused across a reconnect) that never actually declared it visible.
    ws._declaredViewingSessions = new Set();
    // A parked claim is
    // socket-scoped -- it must not outlive/leak across the connection it was parked on,
    // same reasoning as _declaredViewingSessions above.
    ws._geometryClaimAwaitingPrecondition = new Map();
  }

  function initVisible(ws) {
    if (!ws) return;
    ws.viewing = new Set();
    ws._declaredViewingSessions = new Set();
    ws._geometryClaimAwaitingPrecondition = new Map();
  }

  function observePainted(ws, record) {
    const sessionId = String(record?.sessionId || '');
    const session = getSession(sessionId);
    const ownerGeneration = Number(
      record?.geometryFence?.ownerGeneration
        || geometryLease(session, sessionId)?.ownerGeneration
        || 0,
    );
    const epoch = Number(record?.activationEpoch || 0);
    // Same throw guard as applyVisibleSet -- a throw here must
    // never reach handleTerminalActivationLiveApplied and lose the
    // terminal-activation-ready send.
    const receipt = safeDispatch(
      'paint-observed',
      () => authority.observePainted({
        sessionId, client: ws, ownerGeneration, epoch,
      }),
    );
    if (receipt.status === 'rejected') {
      rejectDiagnostic(sessionId, receipt, { activationEpoch: epoch });
    }
    return receipt;
  }

  // Called from the server's subscribe choke point (_subscribeStateSyncClient) right
  // after a successful `sessionAttachmentAuthority.subscribe`. A set-visible that arrived
  // BEFORE subscribe cannot dispatch viewer-visibility-changed (no viewer row yet --
  // unknown-viewer), so the mirror stays empty and paint-observed keeps no-oping while
  // hidden -- `painted` never becomes true and input stays hard-rejected as hidden. This
  // re-projects the client's last declared visible set onto the now-attached viewer.
  function reapplyForAttach(ws, sessionId) {
    const id = String(sessionId || '');
    if (!ws || !id || !(ws._declaredViewingSessions instanceof Set) || !ws._declaredViewingSessions.has(id)) {
      return { status: 'noop' };
    }
    let row;
    try {
      row = authority.viewer(id, ws);
    } catch {
      /* REPORT: projection read threw -- recorded via rejectDiagnostic below; never manufactures a visible entry */
      const receipt = { status: 'rejected', violations: [{ code: 'projection-threw' }] };
      rejectDiagnostic(id, receipt, { kind: 'visibility', visible: true, source: 'reapply-attach' });
      return receipt;
    }
    if (!row) {
      // No aggregate row at all -- the generation-mismatch variant of the same divergence.
      // Behaviour is unchanged (noop), but the divergence is now visible in telemetry instead of
      // being the silent end of the incident.
      noteMirrorDivergence(id, ws, 'reapply-no-row', {
        rowPresent: false, rowGeneration: 0, rowConnected: false, rowVisibility: '',
      });
      return { status: 'noop' };
    }
    if (!row.connected) return { status: 'noop' };
    if (row.visibility === 'visible') {
      // The aggregate already says this client is looking at the session, so the mirror MUST
      // say so too. When it does not, the mirror is the thing that is wrong -- this function exists
      // to re-project the declared set, so add the ID rather than no-op and record the repair.
      const mirror = ws.viewing instanceof Set ? ws.viewing : new Set();
      if (!mirror.has(id)) {
        mirror.add(id);
        ws.viewing = mirror;
        noteMirrorDivergence(id, ws, 'reapply-repaired', {
          rowPresent: true,
          rowGeneration: Number(row.socketGeneration || 0),
          rowConnected: true,
          rowVisibility: 'visible',
        });
        return { status: 'repaired' };
      }
      return { status: 'noop' };
    }
    const receipt = safeDispatch(
      'viewer-visibility-changed',
      () => authority.observeVisibility({ sessionId: id, client: ws, visible: true }),
    );
    if (receipt.status === 'rejected') {
      rejectDiagnostic(id, receipt, { kind: 'visibility', visible: true, source: 'reapply-attach' });
      return receipt;
    }
    const mirror = ws.viewing instanceof Set ? ws.viewing : new Set();
    mirror.add(id);
    ws.viewing = mirror;
    return receipt;
  }

  return Object.freeze({
    applyVisibleSet,
    clearVisible,
    initVisible,
    observePainted,
    reapplyForAttach,
  });
}

module.exports = { createSessionPaintServerAdapter };
