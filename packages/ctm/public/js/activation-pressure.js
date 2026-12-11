'use strict';

// (client half; server half is lib/activation-pressure.js) — the activation deadline
// ladder becomes a function of host pressure, and the epoch-churn teardown stops firing at a
// host that is merely slow.
//
// Evidence: during every boot the server's verdict said
// `shedding:true, pauseBatch:true, winningTerm:'load'` for ~8 minutes while this client held a
// constant 8,000 ms activation deadline, re-minted 4->10 epochs for the FOREGROUND session, and
// then pulled its own power switch (`client-activation-epoch-churn-teardown` x11 in 3 minutes,
// ws 4012). None of those attachments were wedged; the host was busy. The teardown regenerated
// its own trigger -- the ensuing cold reconnect landed on the same saturated host.
//
// Rules pinned here (tests/activation-deadline-pressure.test.js):
//   - the 8,000 ms BASE is never raised (anti-goal). The per-epoch deadline STRETCHES from the
//     last pressure summary the server sent on an activation ack / reconnect manifest:
//     x2 while shedding, x3 while pauseBatch, capped at 4x base.
//   - with `shedding:false` -- or with no pressure ever observed (old server, no manifest yet) --
//     every number and every code path is byte-identical to the previous behavior.
//   - while the last summary said shedding, the epoch-churn teardown is SUPPRESSED: the arbiter
//     shows lifecycle 'degraded' with the retry action and a "host is busy (<term>)" reason
//     instead of closing the socket. The suppression emits its own client-diag receipt -- an
//     unattributed silent no-op here would be exactly the blindness this module exists to remove.
//
// The teardown writer itself (formerly index.html's _selfTeardownEpochChurnAttachment) moved
// here: index.html is at its file-size ceiling, and the teardown decision and its suppression
// are the same decision. Its dependencies (send, the presentation store, the retry action, the
// live socket) are INJECTED by the caller rather than read off the page globals, so the whole
// decision is drivable from a node unit test.

(function initActivationPressure(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CtmActivationPressure = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function activationPressureFactory() {

  // Mirrors CTM_TERMINAL_ACTIVATION_CLIENT_DEADLINE_MS in index.html and the server's
  // TERMINAL_ACTIVATION_DEADLINE_MS default. This stretches it; it never raises it.
  // A cold resume of a big session takes
  // MINUTES (a full frame can take ten minutes to first paint) while an activation deadline is
  // seconds. Every deadline minted a successor epoch; the
  // orchestrator superseded the predecessor; cancelRecord() -> cancelWorkerRequests() cancelled
  // the IN-FLIGHT RESUME the activation was waiting for ([resume] durMs=0 reason=superseded);
  // the next epoch started a fresh resume and killed it the same way. Forever, with the user
  // looking at "The agent did not respond while resuming."
  //
  // The rule: an activation deadline must never cancel a resume that is still in flight. While
  // the server says a restore/resume is running for this session, the successor re-mint is
  // suppressed and the arbiter keeps the degraded + retry surface. Bounded, so a genuinely
  // wedged resume still escalates rather than hanging forever.
  const RESUME_SUCCESSOR_SUPPRESS_MAX_MS = 900000; // 15 min > the 10-min cold resume measured live

  const BASE_DEADLINE_MS = 8000;
  const MAX_DEADLINE_STRETCH = 4;
  const SHEDDING_STRETCH = 2;
  const PAUSE_BATCH_STRETCH = 3;

  // The last {shedding, pauseBatch, winningTerm} the server sent. `null` means "this client has
  // never been told" -- distinct from a calm summary, and treated as "no stretch, teardown armed"
  // so an old server or a pre-manifest activation behaves exactly as it did before this change.
  let _last = null;

  // Pure decision so the deadlock is testable without a browser: { suppress, reason }.
  function successorDecision(input) {
    const o = input && typeof input === 'object' ? input : {};
    const elapsed = Math.max(0, Number(o.resumeElapsedMs) || 0);
    if (o.resumeInFlight !== true) return { suppress: false, reason: 'no-resume-in-flight' };
    if (elapsed > RESUME_SUCCESSOR_SUPPRESS_MAX_MS) {
      return { suppress: false, reason: 'resume-in-flight-past-ceiling' };
    }
    return { suppress: true, reason: 'resume-in-flight', elapsedMs: elapsed };
  }

  function normalize(pressure) {
    if (!pressure || typeof pressure !== 'object') return null;
    return {
      shedding: pressure.shedding === true,
      pauseBatch: pressure.pauseBatch === true,
      winningTerm: typeof pressure.winningTerm === 'string' && pressure.winningTerm
        ? pressure.winningTerm.slice(0, 24)
        : 'none',
    };
  }

  // Called for every inbound message that carries a `pressure` block (index.html's
  // _dispatchWebSocketMessage). Junk never latches -- a malformed block leaves the previous
  // (or absent) summary in place rather than resetting the ladder to a fabricated state.
  function observe(pressure) {
    const next = normalize(pressure);
    if (next) _last = next;
    return next;
  }

  function summary() { return _last; }

  function _resolve(pressure) {
    return pressure == null ? _last : normalize(pressure);
  }

  function stretchMultiplier(pressure) {
    const p = _resolve(pressure);
    if (!p) return 1;
    if (p.pauseBatch) return PAUSE_BATCH_STRETCH;
    if (p.shedding) return SHEDDING_STRETCH;
    return 1;
  }

  // PURE. baseMs is the caller's own base (8000 for the controller/request, 8100 for the cover
  // and the commit timer's +100ms margin) so every site stretches by the SAME factor and the
  // existing margins are preserved exactly.
  function stretchDeadlineMs(baseMs, pressure) {
    const base = Math.max(1, Math.floor(Number(baseMs) || BASE_DEADLINE_MS));
    return Math.min(base * MAX_DEADLINE_STRETCH, base * stretchMultiplier(pressure));
  }

  // A host that is shedding or pausing batch work is slow, not wedged. Tearing an attachment
  // down for missing a deadline it could never meet manufactures the next reconnect.
  function suppressChurnTeardown(pressure) {
    const p = _resolve(pressure);
    return !!p && (p.shedding === true || p.pauseBatch === true);
  }

  function reasonText(pressure) {
    const p = _resolve(pressure);
    return p ? `host is busy (${p.winningTerm || 'load'})` : 'host is busy';
  }

  // The former client-side teardown is deliberately diagnostic-only. Connection
  // ownership belongs to the transport FSM: activation pressure may surface a
  // degraded session and an explicit retry affordance, but it must not close a
  // healthy WebSocket and manufacture a cold reconnect under load.
  function selfTeardownEpochChurnAttachment(id, mints, cause, deps) {
    deps.send({
      type: 'client-diag', id, event: 'activation-epoch-churn-teardown',
      details: { mints: Number(mints) || 0, cause: String(cause || '').slice(0, 40) },
    });
    try {
      deps.store?.updateSessionPresentation?.(id, {
        lifecycle: 'degraded',
        detail: { reason: 'activation is retrying', retry: deps.retry },
      });
    } catch (_) { /* presentation is best effort; the diagnostic receipt is durable */ }
  }

  /**
   * The episode-mint cap reached. Decide teardown vs. degrade from the last pressure summary.
   * Always returns false: no successor activation is scheduled either way (the caller's
   * `return false` contract is unchanged).
   *
   * @param {object} s        the session record (kept for call-site symmetry/diagnostics)
   * @param {string} id       session id
   * @param {number} mints    epoch mints this connecting episode
   * @param {string} cause    the successor cause that hit the cap
   * @param {{send:Function, store:object, retry:Function, socket:object}} deps
   */
  function churnTeardownOrDegrade(s, id, mints, cause, deps) {
    deps = deps || {};
    if (typeof deps.send !== 'function') return false;
    if (suppressChurnTeardown()) {
      deps.send({
        type: 'client-diag', id, event: 'activation-epoch-churn-teardown-suppressed',
        details: {
          mints: Number(mints) || 0,
          cause: String(cause || '').slice(0, 40),
          winningTerm: (_last && _last.winningTerm) || 'none',
        },
      });
      try {
        deps.store.updateSessionPresentation(id, {
          lifecycle: 'degraded',
          detail: { reason: reasonText(), retry: deps.retry },
        });
      } catch (_) {
        /* expected: no presentation store in a slice/test host -- the beacon above is the
           receipt that matters, and refusing to paint never re-arms the teardown. */
      }
      return false;
    }
    selfTeardownEpochChurnAttachment(id, mints, cause, deps);
    return false;
  }

  function _resetForTest() { _last = null; }

  return {
    BASE_DEADLINE_MS, MAX_DEADLINE_STRETCH,
    normalize, observe, summary,
    stretchMultiplier, stretchDeadlineMs,
    suppressChurnTeardown, reasonText, successorDecision, RESUME_SUCCESSOR_SUPPRESS_MAX_MS,
    selfTeardownEpochChurnAttachment, churnTeardownOrDegrade,
    _resetForTest,
  };
});
