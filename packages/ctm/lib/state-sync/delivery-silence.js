'use strict';

// The
// "silent stop" bookkeeping, kept OUTSIDE lib/state-sync/frame-emitter.js so that file and its
// createFrameEmitter closure stay inside their size budgets (the same reason releaseSupersededDelivery
// lives outside it). Rows only: nothing here gates a frame.
//
//   * latch/noteSent  -- per DELIVERY: the first skip that stopped its frames, cleared by the next
//                        emit (the healthy path therefore stays silent).
//   * absent ring     -- the bounded ring of DELETIONS (a delivery that no longer exists cannot latch
//                        a field), drained by the worker's own 1 s sweep.
//   * session-empty   -- one ring entry per delivery key a session last knew, latched once per
//                        episode when a mirror update reached no delivery at all.
//
// frame-emitter.js keeps one-line call sites (its file and function budgets are fixed), and the
// diagnostic bookkeeping lives here. Control flow (owedKeyframe, early returns) stays in the emitter:
//
//   * deleteDelivery  -- one removal -> one absent-ring row, describing the delivery that was there
//                        (its identity is read from the map entry before the delete).
//   * latch           -- the first silent skip of an episode records its reason ('not-viewing') and time.
//   * noteSent        -- a send also closes the session's empty episode: frames are flowing again.
//   * latchSessionEmpty -- a mirror update that reached no delivery at all.
//
// Rows, prose kept out of server/init/09.js's worker-message dispatch function (whose
// own-line budget is fixed): the worker's own capacity cap evicted the client; a dropped frame
// names the client it was targeting (empty for a broadcast); the worker's 1 s sweep reports a
// delivery that stopped receiving frames (reason `not-viewing` | `session-empty`) or one that went
// away (reason `absent` plus its departure source, `generation-sweep` | `socket-close` | ...), one
// row per transition and none on the healthy path. The row's shape and normalisation live in
// `recordDeliverySilentRow` and `deleteDelivery` below.
const DEFAULT_ABSENT_RING_MAX = 64;
const DEFAULT_SILENT_MIN_MS = 1000;
const DEFAULT_ABSENT_REASON = 'absent';

function createDeliverySilence(opts = {}) {
  const absentRingMax = Math.max(1, Number(opts.absentRingMax) || DEFAULT_ABSENT_RING_MAX);
  const absentRing = [];
  const nowMs = typeof opts.now === 'function' ? opts.now : () => Date.now();

  function pushAbsent(entry) {
    absentRing.push(entry);
    while (absentRing.length > absentRingMax) absentRing.shift();
  }

  // The session-empty episode needs the delivery identity this session LAST knew -- the
  // deletion already removed it from session.clients, so it is remembered here as it goes. The
  // caller passes the raw pair; normalising them is this module's job (see the header).
  function noteRecent(session, clientId, opts) {
    if (!session.recentDeliveries) session.recentDeliveries = [];
    session.recentDeliveries.push({
      clientId: String(clientId || ''),
      socketGeneration: Number((opts && opts.socketGeneration) || 0),
    });
    while (session.recentDeliveries.length > absentRingMax) session.recentDeliveries.shift();
  }

  function latchSessionEmpty(session, t) {
    if (session.emptyLatchedAt) return;
    session.emptyLatchedAt = Number(t) || 0;
    for (const prior of session.recentDeliveries || []) {
      pushAbsent({
        sessionId: session.sessionId, clientId: prior.clientId, socketGeneration: prior.socketGeneration,
        reason: 'session-empty', source: 'mirror-updated', at: session.emptyLatchedAt,
      });
    }
  }

  // Per DELIVERY: the first skip that stopped its frames. Idempotent until the next emit clears it.
  function latch(state, reason, t) {
    if (state.silentReason) return;
    state.silentReason = String(reason || '');
    state.silentSince = Number(t) || 0;
  }

  // This delivery IS receiving frames again -- remember the send and close its silent episode. The
  // send also ends the session's empty episode: the mirror update that produced it was delivered.
  function noteSent(session, state, seq, t) {
    state.lastSentSeq = Number(seq) || 0;
    state.lastSentAt = Number(t) || 0;
    state.silentReason = '';
    state.silentSince = 0;
    if (session) session.emptyLatchedAt = 0;
  }

  // One removal -> one absent-ring row. `entry.clientId`/`entry.opts` name the delivery
  // (opts carries socketGeneration and source); a delivery missing from the map falls back to the
  // same values, and `entry.source` supplies the reason's default source ('generation-sweep' for the
  // stale-generation sweep, '' for a plain departure). `at` is read off the emitter's own clock, so
  // a later drain reports the same silentMs it would have. Returns what Map#delete returned.
  function deleteDelivery(session, key, entry = {}) {
    const opts = entry.opts || {};
    const prior = session.clients.get(key) || {};
    const gen = prior.socketGeneration !== undefined ? prior.socketGeneration : opts.socketGeneration;
    const deleted = session.clients.delete(key);
    pushAbsent({
      sessionId: String(session.sessionId || ''),
      clientId: String(entry.clientId || prior.clientId || ''),
      socketGeneration: Number(gen || 0),
      reason: String(entry.reason || DEFAULT_ABSENT_REASON),
      source: String(opts.source || entry.source || ''),
      at: Number(entry.at ?? nowMs()),
    });
    return deleted;
  }

  function drainAbsent() {
    if (absentRing.length === 0) return [];
    return absentRing.splice(0, absentRing.length);
  }

  // Deliveries not sent a frame for at least `minSilentMs`, with the latched reason the last skip
  // recorded. Read-only; the 1 s sweep turns each row into one `state-sync-delivery-silent` post.
  function list(sessions, nowMs, listOpts = {}) {
    const t = Number(nowMs);
    if (!Number.isFinite(t)) return [];
    const rawMin = Number(listOpts.minSilentMs);
    const minSilentMs = Number.isFinite(rawMin) ? rawMin : DEFAULT_SILENT_MIN_MS;
    const isViewing = typeof listOpts.isViewing === 'function' ? listOpts.isViewing : () => true;
    const out = [];
    for (const [id, session] of sessions) {
      for (const delivery of session.clients.values()) {
        const s = delivery.state;
        if (!s || !s.silentReason) continue;
        const since = Number(s.silentSince || 0);
        const silentMs = since > 0 ? Math.max(0, t - since) : 0;
        if (silentMs < minSilentMs) continue;
        out.push({
          sessionId: id,
          clientId: delivery.clientId || '',
          socketGeneration: Number(delivery.socketGeneration || 0),
          reason: String(s.silentReason),
          // The latch timestamp IS the episode identity -- the worker's transition key includes it so
          // a second freeze on the same link records its own row.
          silentSince: since,
          silentMs,
          lastSentSeq: Number(s.lastSentSeq || 0),
          lastSentAgeMs: Number(s.lastSentAt || 0) > 0 ? Math.max(0, t - Number(s.lastSentAt)) : 0,
          viewing: !!isViewing(id, delivery),
          latestEchoedThroughSeq: Number(session.latestEchoedThroughSeq || 0),
        });
      }
    }
    return out;
  }

  // The two emitter API methods as ONE spread: the emitter object gains them without
  // carrying their bodies, so frame-emitter.js keeps its file/function budget.
  function emitterApi(sessions, isViewing) {
    return {
      listSilentDeliveries(nowMs, listOpts) { return list(sessions, nowMs, { ...listOpts, isViewing }); },
      drainAbsentDeliveries() { return drainAbsent(); },
    };
  }

  return {
    noteSent, latch, noteRecent, latchSessionEmpty, deleteDelivery,
    pushAbsent, drainAbsent, list, emitterApi,
  };
}

// The worker-message -> session_diagnostics body for one `state-sync-delivery-silent` post, kept here
// so server/init/09.js's worker-message dispatch function does not grow. It takes
// the outbound object itself -- `wsOutbound.recordSessionDiagnostic` spelled out inline pushed that
// dispatch line past the 120-character rule -- and records through the same
// recordSessionDiagnostic(sessionId, event, details) path as the ack-stall row.
function recordDeliverySilentRow(outbound, msg) {
  return outbound.recordSessionDiagnostic(String(msg.sessionId || ''), 'state-sync-delivery-silent', {
    clientId: String(msg.clientId || ''),
    socketGeneration: Number(msg.socketGeneration || 0),
    reason: String(msg.reason || ''),
    source: String(msg.source || ''),
    silentSince: Number(msg.silentSince || 0),
    silentMs: Number(msg.silentMs || 0),
    lastSentSeq: Number(msg.lastSentSeq || 0),
    lastSentAgeMs: Number(msg.lastSentAgeMs || 0),
    viewing: !!msg.viewing,
    workerViewerHas: !!msg.workerViewerHas,
    latestEchoedThroughSeq: Number(msg.latestEchoedThroughSeq || 0),
  });
}

module.exports = {
  createDeliverySilence, recordDeliverySilentRow, DEFAULT_ABSENT_RING_MAX, DEFAULT_SILENT_MIN_MS,
};
