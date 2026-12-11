'use strict';

// Per-attachment stage-timeline SLI: exactly ONE `image-timeline` diagnostic row per
// attachment, written when it reaches a terminal outcome (attached / failed / unconfirmed /
// orphaned), with a compact stage breakdown so paste->attached latency regressions are
// visible in session_diagnostics instead of only inferable from raw event pairs.
//
// Stages measured (server truth only):
//   readyAt            -- draft persisted as 'ready' (server saw the finished upload)
//   deliveryPendingAt   -- FIRST delivery attempt began (ready -> delivery_pending write)
//   terminalAt          -- draft reached attached/failed/unconfirmed/orphaned
//
// `uploadMs` (paste -> ready, i.e. client-side normalize+POST time) is deliberately left
// `null` here: it requires a client-supplied `pasteAt` beacon that is out of scope for this
// pass (server-side stages only for now).
// Everything else in the row is measured from server-observed stage transitions, so it is
// correct even for clients that never send a diagnostic beacon at all.
//
// This module is pure bookkeeping + one ring buffer -- no timers, no I/O. The caller (server.js)
// wires it to recordSessionDiagnostic() and to the reconciler's onWaitSample()/onDeliveryBegin
// equivalents at the few chokepoints that already see every draft-lifecycle transition
// (_runTerminalDraftOperation, _deliverImageDraftAttempt) — see that file for wiring.

const DEFAULT_RING_SIZE = 200;

function createAttachmentTimeline(options = {}) {
  const recordDiagnostic = typeof options.recordDiagnostic === 'function' ? options.recordDiagnostic : () => {};
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ringSize = Math.max(1, Number(options.ringSize) || DEFAULT_RING_SIZE);

  const state = new Map(); // attachmentId -> tracking record
  const recent = []; // ring buffer of emitted rows, oldest first

  function onCreated({ sessionId, attachmentId, provider, ordinal } = {}) {
    const id = String(attachmentId || '');
    if (!id || state.has(id)) return; // idempotent-create (dedupe replay) keeps the original readyAt
    state.set(id, {
      sessionId: String(sessionId || ''),
      provider: String(provider || ''),
      ordinal: Number(ordinal) || 0,
      readyAt: now(),
      deliveryPendingAt: null,
      retries: 0,
      waitReasons: new Map(),
      ackSource: '',
      probeShapes: { timedOut: 0, missing: 0, stale: 0, liveNegative: 0, confirm: 0 },
      emitted: false,
    });
  }

  function ensureRecord(sessionId, attachmentId) {
    const id = String(attachmentId || '');
    let rec = state.get(id);
    if (!rec) {
      // A delivery/wait/terminal signal arrived without ever seeing 'create' (e.g. a draft
      // that predates this module's boot, or a lane that doesn't route through
      // _runTerminalDraftOperation('create') yet). Start
      // tracking it now rather than dropping the signal; the row will simply have a shorter
      // (or zero) readyAt-based duration for stages that happened before we started watching.
      rec = {
        sessionId: String(sessionId || ''), provider: '', ordinal: 0, readyAt: now(),
        deliveryPendingAt: null, retries: 0, waitReasons: new Map(), ackSource: '', emitted: false,
        probeShapes: { timedOut: 0, missing: 0, stale: 0, liveNegative: 0, confirm: 0 },
      };
      state.set(id, rec);
    }
    return rec;
  }

  function onDeliveryBegin({ sessionId, attachmentId, retried } = {}) {
    const id = String(attachmentId || '');
    if (!id) return;
    const rec = ensureRecord(sessionId, id);
    if (rec.deliveryPendingAt == null) rec.deliveryPendingAt = now();
    if (retried) rec.retries += 1;
  }

  // Called by the reconciler once per 'wait' action it applies (see
  // lib/image-delivery-reconciler.js onWaitSample dep) — accumulates total ms spent waiting
  // for each DISTINCT wait reason while the draft sat in 'ready'.
  function onWaitSample(attachmentId, waitReason, elapsedMs) {
    const id = String(attachmentId || '');
    const reason = String(waitReason || '');
    if (!id || !reason || reason === 'none') return;
    const rec = state.get(id);
    if (!rec) return; // no known create -- nothing to attribute the wait to
    const prior = rec.waitReasons.get(reason) || 0;
    rec.waitReasons.set(reason, prior + Math.max(0, Number(elapsedMs) || 0));
  }

  function onProbe(attachmentId, shape) {
    const rec = state.get(String(attachmentId || ''));
    if (!rec) return;
    const key = shape === 'live-negative' ? 'liveNegative' : String(shape || '');
    if (!Object.prototype.hasOwnProperty.call(rec.probeShapes, key)) return;
    rec.probeShapes[key] += 1;
  }

  // Emits exactly one row per attachmentId, the first time a terminal outcome is observed.
  // outcome: 'attached' | 'submitted' | 'failed' | 'unconfirmed' | 'orphaned'.
  function onTerminal({ sessionId, attachmentId, outcome, reason, ackSource } = {}) {
    const id = String(attachmentId || '');
    if (!id) return null;
    if (!['attached', 'submitted', 'failed', 'unconfirmed', 'orphaned'].includes(String(outcome || ''))) return null;
    const rec = state.get(id);
    if (!rec || rec.emitted) { state.delete(id); return null; }
    rec.emitted = true;
    if (ackSource) rec.ackSource = String(ackSource);
    const terminalAt = now();
    const deliveryMs = rec.deliveryPendingAt != null ? Math.max(0, rec.deliveryPendingAt - rec.readyAt) : null;
    const ackMs = rec.deliveryPendingAt != null ? Math.max(0, terminalAt - rec.deliveryPendingAt) : null;
    const totalMs = Math.max(0, terminalAt - rec.readyAt);
    const row = {
      attachmentId: id,
      sessionId: String(sessionId || rec.sessionId || ''),
      provider: rec.provider,
      ordinal: rec.ordinal,
      createdAt: new Date(rec.readyAt).toISOString(),
      uploadMs: null, // not measured server-side -- see module doc comment
      deliveryMs,
      ackMs,
      totalMs,
      ackSource: rec.ackSource || '',
      waitReasons: [...rec.waitReasons.entries()].map(([wr, ms]) => ({ reason: wr, ms })),
      retries: rec.retries,
      probeShapes: { ...rec.probeShapes },
      outcome: String(outcome),
      reason: String(reason || ''),
      emittedAt: new Date(terminalAt).toISOString(),
    };
    recent.push(row);
    if (recent.length > ringSize) recent.shift();
    state.delete(id);
    recordDiagnostic(row.sessionId, 'image-timeline', row);
    return row;
  }

  // Most-recent-first, capped at `limit`.
  function getRecent(limit = 50) {
    const n = Math.max(1, Math.min(recent.length, Number(limit) || 50));
    return recent.slice(recent.length - n).reverse();
  }

  function getStatus() {
    return { tracking: state.size, recentCount: recent.length, ringSize };
  }

  return { onCreated, onDeliveryBegin, onWaitSample, onProbe, onTerminal, getRecent, getStatus };
}

module.exports = { createAttachmentTimeline, DEFAULT_RING_SIZE };
