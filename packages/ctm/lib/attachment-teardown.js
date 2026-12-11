'use strict';

// Session-local attachment retirement for the reconciler's `teardown` rung. Every cleanup step
// is guarded so one failed cleanup cannot leave the route half-retired; the shared transport
// remains available to every other session.
//
// Scope, HARD: this module is attachment-scoped ONLY (the client<->session WIRING: activation
// records, the geometry lease, the state-sync subscription, the socket
// itself). It NEVER reaches the hosted process or its output history -- deliberately not even
// required here, so a source-contract pin (this file's own source text and `require` list)
// can prove it by construction, not by convention.

const DEFAULT_BUDGET = 2;
const DEFAULT_BUDGET_WINDOW_MS = 600000; // 10 min

function _keyFor(sessionId) {
  return String(sessionId || '');
}

// Formerly lib/state-sync/zombie-heal-ladder.js's applyZombieUnsubscribe -- inlined here
// (delivery-path reset) once this teardown step became its only remaining caller. The
// ack-stall heal ladder that also used to call this (server.js) is deleted; this module's own
// unsubscribe step below is unrelated to delivery healing -- it is the real client<->session
// departure path.
function _integer(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 0;
}

function applyZombieUnsubscribe(options = {}) {
  const client = options.client || null;
  const sessionId = String(options.sessionId || '');
  const clientId = String(options.clientId || client?.clientId || '');
  const socketGeneration = _integer(options.socketGeneration ?? client?.socketGeneration);
  const detachRequested = !!(client && sessionId);
  const ledgerCleared = !!(
    clientId
    && sessionId
    && options.ledger
    && typeof options.ledger.clearClientSession === 'function'
    && options.ledger.clearClientSession(clientId, socketGeneration, sessionId)
  );
  const sessionLedgerRowsCleared = !clientId
    && sessionId
    && options.ledger
    && typeof options.ledger.clearSession === 'function'
    ? options.ledger.clearSession(sessionId)
    : 0;
  return { detachRequested, ledgerCleared, sessionLedgerRowsCleared };
}

// A step's own failure is swallowed here (not upstream) so the caller's ordered list reads as a
// flat sequence -- every step is guaranteed to run regardless of what an earlier one did.
function _runStep(fn) {
  try {
    fn();
  } catch {
    /* expected: this rung must not be able to fail -- one step's exception can never block a
       later step, and least of all the unconditional close below. */
  }
}

function createAttachmentTeardown(deps = {}) {
  const {
    // ActivationRegistry instance (lib/terminal-activation-protocol.js) -- deleteForTeardown
    // drops every activation record for (clientId, sessionId) with a dedicated tombstone reason.
    registry,
    // _handoffGeometryFocusAfterDeparture(session, sessionId, ws, reason) -- the REAL departure
    // path (server.js) that revokes the geometry lease and advances ownerGeneration. Reused
    // verbatim, never hand-rolled a second time.
    handoffGeometryFocusAfterDeparture = () => false,
    // The client-state-sync ledger (server.js's _stateSyncClientLedger), passed straight through
    // to the zombie-unsubscribe pure helper -- this module never touches it directly.
    ledger = null,
    recordDiagnostic = () => {},
    now = () => Date.now(),
    budget = DEFAULT_BUDGET,
    budgetWindowMs = DEFAULT_BUDGET_WINDOW_MS,
    // Sends the existing per-session rejection signal and informs the attachment authority.
    retireRoute = () => {},
    // The SAME hold-down
    // registry lib/attachment-reconciler.js's teardown rung reads (`lastAt(sessionId)`) --
    // "owned by the wiring", passed here so this is where the write happens: the moment a REAL
    // teardown executes (not when it's suppressed by THIS module's own separate budget above, and
    // never from the pure reconciler, which only ever reads it). Optional -- a caller that omits
    // it (e.g. every test written before this registry existed) gets today's behavior, no hold-down bookkeeping at all.
    holdDownRegistry = null,
  } = deps;

  // sessionId -> { windowStartedAt, spent }. Budgeted per-sessionId (not per clientId) -- a
  // wedged session burning through reconnecting clients must not get a
  // fresh 2-teardown allowance for every new clientId that attaches to it.
  const budgetState = new Map();

  function _spendBudget(sessionId) {
    const t = now();
    const key = _keyFor(sessionId);
    let entry = budgetState.get(key);
    if (!entry || t - entry.windowStartedAt >= budgetWindowMs) {
      entry = { windowStartedAt: t, spent: 0 };
      budgetState.set(key, entry);
    }
    if (entry.spent >= budget) return false;
    entry.spent += 1;
    return true;
  }

  // execute(ws, session, sessionId, { episodeId, rungAttempts }) -- the ENTIRE call site server.js
  // needs (server.js is file-size-frozen; every ordered step below lives here, not there).
  function execute(ws, session, sessionId, ctx = {}) {
    const episodeId = ctx.episodeId;
    const rungAttempts = ctx.rungAttempts;
    const clientId = String(ws?.clientId || '');
    const socketGeneration = Number(ws?.socketGeneration) || 0;

    if (!_spendBudget(sessionId)) {
      recordDiagnostic(sessionId, 'attachment-teardown-suppressed', { episodeId, reason: 'budget' });
      return { executed: false, reason: 'budget' };
    }

    // Step 1: delete every activation record for this (clientId, sessionId) -- tombstoned with a
    // dedicated reason so a diagnostics read can tell a crash-only teardown apart from an
    // ordinary epoch fence.
    _runStep(() => registry?.deleteForTeardown(clientId, sessionId));

    // Step 2: revoke the geometry lease via the real departure path (advances ownerGeneration,
    // notifies/re-elects as that path already does) and clear the divergence clock so a fresh
    // attachment starts the geometry story clean.
    _runStep(() => {
      handoffGeometryFocusAfterDeparture(session, sessionId, ws, 'attachment-teardown');
      if (session) session._geometryDivergenceSince = null;
    });

    // Step 3: unsubscribe the client from state-sync for this session -- the same pure helper the
    // zombie-unsubscribe ladder uses (lib/state-sync/zombie-heal-ladder.js), not a second shape.
    _runStep(() => applyZombieUnsubscribe({
      client: ws, clientId, socketGeneration, sessionId, ledger,
    }));

    // Step 4: retire only this session route, then record the after half of the
    // before/after diagnostic pair. The reconciler wiring already recorded
    // `attachment-teardown-required` immediately before execute().
    _runStep(() => retireRoute(ws, sessionId, { reason: 'attachment-teardown' }));
    _runStep(() => recordDiagnostic(sessionId, 'attachment-teardown', {
      episodeId, rungAttempts, clientId, socketGeneration,
    }));

    // Step 4b: retain the session-local hold-down signal for diagnostics and rate control.
    _runStep(() => holdDownRegistry?.record(sessionId, now()));


    return { executed: true };
  }

  return { execute };
}

module.exports = { createAttachmentTeardown, applyZombieUnsubscribe };
