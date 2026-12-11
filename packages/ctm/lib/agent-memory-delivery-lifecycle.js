'use strict';

// The ONE response-lifecycle observer
// that turns a receipt's `selected` observation into its
// single terminal delivery verdict. Both server-side carriers are thin wrappers around this function
// — the API's own context route (lib/api/agent-memory.js) and the hook-ingress notice path
// (lib/api/ingress.js) — so the two can never disagree about WHEN a hand-off was delivered, and an
// unobservable hand-off is never reported as a fabricated one.
//
// Two obligations live here and nowhere else:
//
//   1. A PERMANENT no-op `error` sink per response. A response is an EventEmitter, and `error` is the
//      ONE event Node THROWS on when it has no listener. The terminal tracking listeners are removed
//      the moment the receipt settles, so a LATE error (a real ServerResponse can emit one after
//      `finish`, or after `close`) would otherwise have zero listeners and take the process down —
//      an observation must never be able to fail the response it observes. The sink is armed ONCE per
//      actual response object (module-local WeakSet: keyed by identity, retains nothing, cannot grow),
//      registered with `on` (not `once`) so it outlives the tracking cleanup, and deliberately NOT
//      removed at settle — that is exactly what makes `finish` -> `close` -> several late `error`s
//      safe. It is armed on EVERY response that can carry one — including one whose channel is
//      already ended/destroyed — because such a response is still a live EventEmitter that can emit a
//      late `error` after we have returned. It is a no-op: it never acknowledges, never re-settles and
//      never reads the error value.
//
//   2. The fixed stage vocabulary from the shared delivery contract. `http_finish` is supplied ONLY by
//      the response's own direct `finish`; an already ended/destroyed response is
//      `pre_handoff_teardown`; a response with no observable lifecycle at all — or NO response object
//      — is `unobservable_handoff`. A null response carrying a receipt settles as `failed`, so it is
//      never left `selected` forever just because nothing could be observed.
//
// Nothing here infers model use, reads a body, or carries caller text: the callback receives exactly
// `{ receipt_id, outcome, carrier_stage }`, and only the two fixed outcomes are ever passed.

const { sanitizeDeliveryCarrierStage } = require('@memda/shared/agent-memory-delivery-contract');

// Responses that already carry our permanent no-op error sink. A WeakSet keys by object identity and
// holds no strong reference, so this can neither grow nor keep a torn-down response alive.
const ARMED_ERROR_SINKS = new WeakSet();

// The permanent sink's whole body. Module-level and shared, so it closes over no response.
function noopErrorSink() {}

// Arm the ONE permanent sink for this response, or do nothing if it already carries one. Called for
// every response with an observable lifecycle — the tracking path AND the already-torn-down path,
// where the sink is the ONLY listener we attach (see registerMemoryDeliveryLifecycle).
function armPermanentErrorSink(response) {
  if (ARMED_ERROR_SINKS.has(response)) return;
  ARMED_ERROR_SINKS.add(response);
  response.on('error', noopErrorSink);
}

/**
 * Observe ONE response's lifecycle and settle its receipt exactly once.
 *
 * @param {{ response?: object, receiptId?: string, acknowledge?: Function }} input
 *   `response`    the response whose `finish`/`close`/`error` settle the receipt (may be absent)
 *   `receiptId`   the selection receipt this hand-off belongs to (absent -> nothing to record)
 *   `acknowledge` the ledger writer, called at most once as `{ receipt_id, outcome, carrier_stage }`
 */
function registerMemoryDeliveryLifecycle({ response, receiptId, acknowledge } = {}) {
  // No receipt, or no ledger to write to: there is nothing to observe and nothing to record.
  if (!receiptId || typeof acknowledge !== 'function') return;
  let settled = false;
  const owned = [];
  const settle = (outcome, carrierStage) => {
    if (settled) return;
    settled = true;
    // Clear ONLY the listeners this call owns. The permanent error sink is not in `owned`, so it
    // survives the settle — and any unrelated listener the caller attached is never touched.
    for (const [name, fn] of owned) {
      try { response.removeListener(name, fn); } catch { /* expected: an already-torn-down emitter detaches nothing */ }
    }
    owned.length = 0;
    try {
      acknowledge({
        receipt_id: receiptId,
        outcome,
        carrier_stage: sanitizeDeliveryCarrierStage(carrierStage),
      });
    } catch {
      // REPORT: the ledger is an observation; it may never fail the response it observes. Reason code
      // only — the sink's own error text is not ours to trust with private content.
      console.error('[agent-memory] delivery acknowledge failed (reason=delivery_ack_failed)');
    }
  };
  // Nothing to observe: no response object, or one with no lifecycle API at all. An unverifiable
  // hand-off is `failed` — never a fabricated `delivered`, and never a receipt stranded as `selected`.
  if (!response || typeof response.once !== 'function' || typeof response.on !== 'function') {
    settle('failed', 'unobservable_handoff');
    return;
  }
  // Arm the permanent sink BEFORE any return on this path. A response whose channel is ALREADY torn
  // down is a real EventEmitter that can still emit a late `error` (a real ServerResponse does), so
  // returning without a listener would re-create the removed-listener crash this helper exists to
  // prevent. That path gets the SINK ONLY — no finish/close tracking, because waiting for an event
  // that already happened is exactly the stranding bug.
  armPermanentErrorSink(response);
  // The channel was already torn down before we could observe it: nothing was handed over.
  if (response.writableEnded || response.destroyed) {
    settle('failed', 'pre_handoff_teardown');
    return;
  }
  // The sink is already armed, so a late `error` arriving after the settle below is never an
  // unhandled EventEmitter error.
  const on = (name, fn) => { response.once(name, fn); owned.push([name, fn]); };
  on('finish', () => settle('delivered', 'http_finish'));
  on('close', () => settle('failed', 'http_closed'));
  on('error', () => settle('failed', 'http_error'));
}

module.exports = { registerMemoryDeliveryLifecycle };
