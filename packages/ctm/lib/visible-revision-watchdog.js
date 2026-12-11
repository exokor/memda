'use strict';

const BOUNDARIES = ['mirror-revision', 'frame-sent', 'socket-received', 'apply-started', 'applied', 'painted'];
const DEFAULT_DEADLINES_MS = Object.freeze({
  'frame-sent': 50,
  'socket-received': 100,
  'apply-started': 100,
  applied: 100,
  painted: 50,
});
// Every incident is report-only: a missed boundary deadline is latency evidence, never proof
// that a frame was lost. Under host load keydown->frame-sent runs 400-800 ms on a healthy
// session, and the replacement keyframe the 'frame-sent' miss used to force re-delivered a
// screen the client had already applied (a duplicate full-grid write per late frame). Lost
// frames are repaired by the delivery path's own seq/baseline checks, not by a clock.
// (Rollback: report-only, diagnostics preserved.)

function createVisibleRevisionWatchdog(options = {}) {
  const now = options.now || Date.now;
  const limit = Math.max(1, Number(options.limit) || 512);
  const ttlMs = Math.max(100, Number(options.ttlMs) || 60_000);
  const overrideDeadlineMs = Number(options.deadlineMs);
  const deadlinesMs = { ...DEFAULT_DEADLINES_MS, ...(options.deadlinesMs || {}) };
  const report = options.report || (() => {});
  const recover = options.recover || (() => {});
  const pending = new Map();

  function prune(at = now()) {
    for (const [id, row] of pending) {
      if (at - row.startedAt > ttlMs) pending.delete(id);
    }
    while (pending.size > limit) pending.delete(pending.keys().next().value);
  }

  function note(event = {}) {
    const id = String(event.interactionId || '');
    const stage = String(event.stage || '');
    if (!id || !BOUNDARIES.includes(stage)) return false;
    const at = Number(event.at) || now();
    // A boundary's `at` may be a CLIENT wall clock (the receipt path stamps
    // socket-received/apply-started/applied/painted with the client's `clientAt`). Everything this
    // module AGES must be on one clock, so each stage also keeps the SERVER receive time of its own
    // note -- `event.serverReceivedAt` when the caller knows it (the receipt path does), else the
    // sweep clock `now()`. `boundaryAgeMs` is computed from those server times, so a client stamp
    // 298 s behind the server no longer reads as a 298 s stall.
    const serverReceivedAt = Number(event.serverReceivedAt);
    const serverAt = Number.isFinite(serverReceivedAt) ? serverReceivedAt : now();
    prune(serverAt);
    let row = pending.get(id);
    if (!row) {
      if (stage !== 'mirror-revision') return false;
      row = {
        interactionId: id,
        sessionId: String(event.sessionId || ''),
        clientId: String(event.clientId || ''),
        socketGeneration: Math.max(0, Number(event.socketGeneration || 0)),
        provider: String(event.agentType || 'unknown'),
        startedAt: serverAt,
        stages: new Map(),
      };
      pending.set(id, row);
      prune(serverAt);
    }
    if (!row.stages.has(stage)) row.stages.set(stage, { at, serverReceivedAt: serverAt });
    row.updatedAt = at;
    row.reported = false;
    if (stage === 'painted') pending.delete(id);
    return true;
  }

  function sweep(at = now()) {
    prune(at);
    const incidents = [];
    for (const [id, row] of pending) {
      const missingIndex = BOUNDARIES.findIndex((stage) => !row.stages.has(stage));
      if (missingIndex <= 0 || row.reported) continue;
      const missingBoundary = BOUNDARIES[missingIndex];
      const previousBoundary = BOUNDARIES[missingIndex - 1];
      const boundaryAgeMs = at - (row.stages.get(previousBoundary)?.serverReceivedAt ?? row.startedAt);
      const deadlineMs = Number.isFinite(overrideDeadlineMs)
        ? Math.max(1, overrideDeadlineMs)
        : Math.max(1, Number(deadlinesMs[missingBoundary]) || 100);
      if (boundaryAgeMs < deadlineMs) continue;
      const incident = {
        interactionId: id,
        sessionId: row.sessionId,
        clientId: row.clientId,
        socketGeneration: row.socketGeneration,
        provider: row.provider,
        ageMs: at - row.startedAt,
        boundaryAgeMs,
        deadlineMs,
        previousBoundary,
        missingBoundary,
      };
      row.reported = true;
      incidents.push(incident); report(incident);
      recover({ ...incident, scope: row.clientId ? 'client' : 'session' });
      pending.delete(id);
    }
    return incidents;
  }

  return {
    note,
    sweep,
    detachClient(clientId, socketGeneration) {
      const generation = Math.max(0, Number(socketGeneration || 0));
      for (const [id, row] of pending) {
        if (row.clientId === clientId && row.socketGeneration === generation) pending.delete(id);
      }
    },
    snapshot() { prune(); return { pending: pending.size }; },
  };
}

module.exports = { createVisibleRevisionWatchdog, BOUNDARIES };
