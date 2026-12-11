'use strict';

// Server-side
// glue for the attachment reconciler (lib/attachment-reconciler.js). server.js is file-size
// frozen, so every piece of logic that isn't a bare call site lives here: the per-(clientId,
// sessionId) reconciler registry, the observed/actual builder, and the one-time-constructed
// dispatcher that ticks the reconciler at the authority-report call site and routes its action
// to the real effectors (fence/converge/fast-forward/teardown-diagnostic-only).
//
// The reconciler is the SINGLE driver at the authority-report entry --
// wedge remediation (resolveWedgeRemediation) and the route-rebootstrap rung dispatch THROUGH it. The
// ack-stall autoheal sweep keeps its own detection/decision table; the wiring gives it
// its own private rung
// budget (`getAckStallBudget`) so ack-stall activity could not trip the reconciler's own
// `lowerBudgetsExhausted` teardown; that budget was itself deleted along with the heal ladder
// that spent it (priority 5 -- it had zero production callers left).

const {
  createAttachmentReconciler, DEFAULT_TEARDOWN_HOLD_DOWN_MS,
} = require('./attachment-reconciler');
// Pure predicate, imported directly (no side effects) -- see the MERGE note at its use site.
const { computeWedgeActionable } = require('./wedge-remediation-precondition');

function _keyFor(clientId, sessionId) {
  return `${String(clientId || '')}:${String(sessionId || '')}`;
}

// The hold-down registry the
// teardown rung's precondition reads (lib/attachment-reconciler.js's `holdDownRegistry.
// lastAt(sessionId)`) and lib/attachment-teardown.js writes to (`record(sessionId, now)`) once a
// REAL teardown actually executes. Session-scoped (not per-attachment), so ONE instance must be
// shared across every per-(clientId,sessionId) reconciler for the same session -- "owned by the
// wiring" means server.js constructs exactly one and threads it into both the reconciler registry
// options and the teardown module's deps.
// Unbounded until now
// -- every session that ever teardown'd once left a permanent entry here, for the process
// lifetime, even long after that session was deleted. Bounded two ways, both driven off the SAME
// teardownHoldDownMs the registry's own read side (_holdDownActive) uses, so the retention window
// can never silently drift out of sync with the value that decides whether an entry still matters:
//   - TTL: record() first sweeps every entry older than 2x teardownHoldDownMs (an entry is only
//     ever consulted while `now - lastAt < teardownHoldDownMs`, so anything older than 2x is dead
//     weight by construction, with margin).
//   - size cap: if the map is still at/over maxEntries after the sweep, evict the oldest entries
//     (Map iteration order = insertion order, so eviction happens with re-insertion via re-record)
//     until back under the cap. This is a belt-and-suspenders bound, not the primary mechanism --
//     the TTL sweep should keep the map small in practice.
function createTeardownHoldDownRegistry({
  now = () => Date.now(),
  teardownHoldDownMs = DEFAULT_TEARDOWN_HOLD_DOWN_MS,
  maxEntries = 2000,
} = {}) {
  const lastAt = new Map();
  const ttlMs = Math.max(1, Number(teardownHoldDownMs) || DEFAULT_TEARDOWN_HOLD_DOWN_MS) * 2;

  function _prune(t) {
    // Full sweep, not an early-break on insertion order -- record() is passed an explicit `at`
    // in tests (and could in principle race in production), so entries are not guaranteed
    // chronological by insertion order. The map stays small (one entry per session with a recent
    // teardown), so this is cheap regardless.
    for (const [key, at] of lastAt) {
      if (t - at >= ttlMs) lastAt.delete(key);
    }
    while (lastAt.size > maxEntries) {
      const oldestKey = lastAt.keys().next().value;
      if (oldestKey === undefined) break;
      lastAt.delete(oldestKey);
    }
  }

  return {
    lastAt(sessionId) {
      const key = String(sessionId || '');
      return lastAt.has(key) ? lastAt.get(key) : null;
    },
    record(sessionId, at) {
      const key = String(sessionId || '');
      const t = Number.isFinite(Number(at)) ? Number(at) : now();
      lastAt.delete(key); // re-insert at the end so insertion order stays oldest-first for _prune
      lastAt.set(key, t);
      _prune(t);
    },
    // Test/observability only.
    size() { return lastAt.size; },
  };
}

// server.js is file-size-frozen (CLAUDE.md), so the whole flag readout + hold-down registry
// construction lives here as ONE call, not four const lines + a ternary at the call site. Returns
// exactly what server.js needs to thread into createAttachmentReconcilerRegistry (`reconcilerOptions`)
// and into lib/attachment-teardown.js's construction (`holdDownRegistry`) -- the SAME registry
// instance for both, per the "owned by the wiring, shared" requirement.
function createTeardownGateFromEnv({ boolFlagFn = require('./env-flags').boolFlag } = {}) {
  const requiresWedged = boolFlagFn('CTM_TEARDOWN_REQUIRES_WEDGED', true);
  const requiresConvergeAck = boolFlagFn('CTM_TEARDOWN_REQUIRES_CONVERGE_ACK', true);
  const transportEvidenceVetoEnabled = boolFlagFn('CTM_TEARDOWN_TRANSPORT_EVIDENCE_VETO', true);
  const holdDownEnabled = boolFlagFn('CTM_TEARDOWN_HOLD_DOWN', true);
  const holdDownRegistry = holdDownEnabled ? createTeardownHoldDownRegistry() : null;
  return {
    holdDownRegistry,
    reconcilerOptions: {
      teardownRequiresWedged: requiresWedged,
      teardownRequiresConvergeAck: requiresConvergeAck,
      transportEvidenceVetoMs: transportEvidenceVetoEnabled ? undefined : 0,
      holdDownRegistry,
    },
  };
}

// One reconciler instance per (clientId, sessionId) attachment. Mirrors the activation
// registry's own per-client eviction pattern (server.js's ws.on('close') handler already clears
// every other per-client structure there; this just adds one more).
// getAckStallBudget and its ackStallBudgets Map are
// deleted -- dead after the ack-stall heal ladder that spent from this budget was
// deleted along with it, per lib/ack-stall-reactivate-heal.js's own header comment. grep
// confirms zero production call sites (server.js never calls `.getAckStallBudget(`); the two
// tests that stub `_attachmentReconcilers.getAckStallBudget` in a vm-context dependency object
// were stubbing an unused key, not exercising this function.
function createAttachmentReconcilerRegistry(reconcilerOptions = {}) {
  const reconcilers = new Map();

  function get(clientId, sessionId) {
    const key = _keyFor(clientId, sessionId);
    let reconciler = reconcilers.get(key);
    if (!reconciler) {
      reconciler = createAttachmentReconciler(reconcilerOptions);
      reconcilers.set(key, reconciler);
    }
    return reconciler;
  }

  function getBudget(clientId, sessionId) {
    return get(clientId, sessionId).budget();
  }

  // Called from the socket close handler -- drops every reconciler owned by this clientId
  // (across all of its sessions), the same shape as `_terminalActivationRegistry.deleteClient`.
  function evictClient(clientId) {
    const prefix = `${String(clientId || '')}:`;
    for (const key of reconcilers.keys()) {
      if (key.startsWith(prefix)) reconcilers.delete(key);
    }
  }

  return {
    get, getBudget, evictClient, size: () => reconcilers.size,
  };
}

// Builds the reconciler's `observed` (client-reported truth) / `actual` (server truth) inputs
// from facts the authority-report call site has already collected. `ledgerRow` is the
// client-state-sync ledger's `latestForSession` result (or null) -- the seq side of the diff
// vocabulary ('seq-lag') has no field on the authority-report message itself, so the
// ledger is the best available server-side proxy for "frames delivered vs. frames the client has
// acked" at this call site.
// `inputLockedWithoutDivergence`: the EXACT "agreement is not
// health" predicate -- both sides agree input is locked, PTY alive, zero field divergence, and
// it is NOT a by-design lock (a read-only secondary viewer, or a client waiting on
// provider-prompt verification). Computed by the caller (createAuthorityReportReconcilerDispatch
// below) from `verdict`/`details` and threaded through as a plain boolean so this builder stays a
// pure mapping function.
function buildReconcilerInputs({
  details, lease, record, session, ledgerRow, leaseOwnerMatches, inputLockedWithoutDivergence = false,
}) {
  const observed = {
    activationEpoch: Number(details?.activationEpoch) || 0,
    activationPhase: details?.activationPhase ? String(details.activationPhase).slice(0, 32) : '',
    // (terminal-baseline single-owner): `null` when there is no ledger row
    // at all for this (session, client) -- i.e. no worker seq report -- same rule as
    // recordEpoch/recordPhase below: an unknown truth is not a divergence.
    ackedSeq: ledgerRow ? (Number(ledgerRow.ackReceivedSeq) || 0) : null,
    viewportCols: Number(details?.cols) || 0,
    viewportRows: Number(details?.rows) || 0,
    measurementId: Number.isFinite(Number(details?.measurementId)) ? Number(details.measurementId) : 0,
    inputLockedWithoutDivergence: inputLockedWithoutDivergence === true,
  };
  const actual = {
    // A null record means the activation registry has no entry to compare
    // against (server.js:44744 permanently deletes it today) -- that is an UNKNOWN fact, not a
    // recordEpoch of 0. Feeding the reconciler a placeholder 0 made every rendered client
    // (activationEpoch > 0 once any frame has rendered) look permanently ahead of the registry
    // and fire rung 1 (fence-epoch) forever. `null` here is guarded at both of its consumers in
    // lib/attachment-reconciler.js (`_recordEpochKnown`).
    recordEpoch: record ? Number(record.activationEpoch || 0) : null,
    // Same defect as the recordEpoch field above: a null record's
    // phase is likewise not a comparable fact -- the placeholder `''` permanently disagreed
    // with the client's constant `activationPhase: 'state-sync'` label (runtime-13.js ~1134),
    // firing rung 3 (fast-forward, reason 'phase-split-brain') forever. `null` here is guarded
    // at its consumer in lib/attachment-reconciler.js (`_recordPhaseKnown`).
    recordPhase: record ? String(record.phase || '') : null,
    mirrorCols: Number(session?._ptyCols) || 0,
    mirrorRows: Number(session?._ptyRows) || 0,
    // Same `null`-when-no-row rule as `observed.ackedSeq` above.
    deliveredSeq: ledgerRow ? (Number(ledgerRow.deliveredSeq) || 0) : null,
    leaseMeasurementId: lease ? Number(lease.measurementId || 0) : 0,
    leaseOwnerMatches: leaseOwnerMatches === true,
  };
  return { observed, actual };
}

// One-time construction at server.js module load; the returned function is the ENTIRE call site
// inside `_recordTerminalAuthorityReport`. All real side effects (fencing, forced convergence,
// the fast-forward keyframe post and diagnostics) are injected closures so this
// stays independently unit-testable.
function createAuthorityReportReconcilerDispatch(deps = {}) {
  const {
    registry,
    getLedgerRow = () => null,
    fenceEpoch = () => {},
    resolveWedgeConvergenceInput = (input) => input,
    tryForceGeometryConvergence = () => null,
    geometryReconvergeEnabled = () => true,
    // CTM_WEDGE_RECONCILE_ENABLED, deleted along with the old
    // tracker-gated block, is restored as an injected kill switch -- but scoped: it gates ONLY
    // the wedge-remediation effect (forced convergence + route-rebootstrap), matching what it
    // gated at HEAD (the resolveWedgeRemediation call). Fencing and the ordinary fast-forward
    // keyframe effect are NOT gated by it -- they never were.
    wedgeReconcileEnabled = () => true,
    postAckStallHealKeyframe,
    postMessageFn = () => {},
    liveRecordFor = () => null,
    nextSerialFn = () => 0,
    reportErrorFn = () => {},
    recordDiagnostic = () => {},
    // lib/attachment-teardown.js's execute(ws, session, sessionId, {episodeId,
    // rungAttempts}) -- the crash-only teardown rung's real effector. Defaults to a no-op so a
    // caller that only cares about the diagnostic-only shape still works
    // unmodified.
    executeAttachmentTeardown = () => {},
    // Route-dead rung: asks the client to re-run its own gated bootstrap request. A bootstrap is
    // lease-neutral (server.js:40958-40966: a ROUTE RESET, not a departure -- geometry lease,
    // primary role and measured dims stay intact), so holding the lease is NOT part of the
    // route-dead predicate; `leaseOwnerMatches` is only threaded through for the diagnostic.
    rebootstrapRoute = () => ({ sent: false }),
    now = () => Date.now(),
  } = deps;

  // Per-(clientId, sessionId) route-dead episodes. Wiring-level counters (not the shared rung
  // budget): the rung is dispatched here, never by reconciler.tick(). Bounded: entries idle
  // longer than ROUTE_EPISODE_TTL_MS are evicted on every write.
  const routeEpisodes = new Map();
  const ROUTE_EPISODE_TTL_MS = 10 * 60_000;
  const ROUTE_MIN_AGE_MS = 10_000;
  const ROUTE_SPACING_MS = 15_000;
  const ROUTE_MAX_ATTEMPTS = 3;

  function routeRebootstrapStep({ ws, sessionId, details, clientIdStr, leaseOwnerMatches, ptyAlive, lockedSinceMs }) {
    const key = _keyFor(clientIdStr, sessionId);
    const routeDead = details?.blocker === 'route_unavailable' && details?.routeLive === false
      && ptyAlive === true;
    if (!routeDead) { routeEpisodes.delete(key); return null; }
    const t = now();
    for (const [k, e] of routeEpisodes) if (t - e.lastReportAt >= ROUTE_EPISODE_TTL_MS) routeEpisodes.delete(k);
    let ep = routeEpisodes.get(key);
    if (!ep) { ep = { reports: 0, firstAt: t, lastReportAt: t, lastRebootstrapAt: 0, rebootstraps: 0 }; }
    routeEpisodes.delete(key); routeEpisodes.set(key, ep); // re-insert: Map order = recency
    ep.reports += 1;
    ep.lastReportAt = t;
    if (ep.reports < 2 || t - ep.firstAt < ROUTE_MIN_AGE_MS
        || t - ep.lastRebootstrapAt < ROUTE_SPACING_MS || ep.rebootstraps >= ROUTE_MAX_ATTEMPTS) return null;
    ep.rebootstraps += 1;
    ep.lastRebootstrapAt = t;
    const r = rebootstrapRoute({ ws, sessionId, attempt: ep.rebootstraps }) || { sent: false };
    recordDiagnostic(sessionId, 'reconnect-reconcile-action', {
      step: 'route-rebootstrap', attempt: ep.rebootstraps, sent: r.sent === true,
      lockedSinceMs: Number(lockedSinceMs) || 0,
    });
    return { action: 'route-rebootstrap', sent: r.sent === true };
  }

  // Shared by the converge-geometry rung and the fast-forward rung's 'input-locked' shape. Three
  // real outcomes: 'converged' (the client-reported grid diverged and forced convergence
  // committed), 'observed' (nothing actionable server-side; diagnostic only). The route-dead
  // remedy (route-rebootstrap) runs per report in routeRebootstrapStep above. Gated by the
  // CTM_WEDGE_RECONCILE_ENABLED kill switch.
  function dispatchWedgeRemediation({
    ws, session, sessionId, details, record, lease, fields, clientIdStr, wedgeAgeMs, lockedSinceMs,
  }) {
    if (!wedgeReconcileEnabled()) return;
    const forceConvergence = () => tryForceGeometryConvergence(session, sessionId, resolveWedgeConvergenceInput({
      lease, claimantId: clientIdStr, details, lastClientFence: session?._lastClientFence,
      socketGeneration: ws?.socketGeneration, wedgeAgeMs,
    }));
    const gridDiverged = Array.isArray(fields)
      && fields.some((field) => field === 'cols' || field === 'rows' || field === 'measurementId');
    const converged = geometryReconvergeEnabled() && gridDiverged ? forceConvergence() : null;
    if (converged) {
      recordDiagnostic(sessionId, 'reconnect-reconcile-action', {
        step: 'wedge-converge',
        lockedSinceMs: Number(lockedSinceMs) || 0,
      });
      return { action: 'converged', lease: converged };
    }
    recordDiagnostic(sessionId, 'reconnect-reconcile-action', {
      step: 'wedge-observed',
      lockedSinceMs: Number(lockedSinceMs) || 0,
    });
    return { action: 'observed' };
  }

  return function dispatch({
    ws, session, sessionId, details, record, lease, verdict, clientIdStr, wedgeAgeMs, leaseOwnerMatches,
    wedgeObservation = null, lockedSinceMs = 0, ptyAlive = false,
    // caller-computed client-bytes freshness. IMPORTANT: server.js sources this from
    // `ws.lastClientHealthBeatAt` (ping/ack/nack/receipt traffic), NOT `ws.lastClientMessageAt` --
    // the fence code near server.js:1891 computes both, but `lastClientMessageAt` is stamped by
    // EVERY authorized message including the very `client-diag`/`terminal-authority` report that
    // synchronously drives this dispatch call, so it is self-referentially "just arrived" on
    // every tick and would permanently veto rung 4. `lastClientHealthBeatAt` is untouched by
    // client-diag, so it reflects genuinely independent transport evidence. Infinity (no recent
    // bytes known) never vetoes, matching a caller that has no fresher source than "unknown".
    lastClientMessageAgeMs = Infinity,
  }) {
    // The EXACT predicate -- the wedged half stays out of this
    // (it always carries real divergence fields, already diff-driven); only the agree-but-locked
    // half needs a synthetic diff field, and only when it is not a BY-DESIGN lock.
    // MERGE: composer-freeze's computeWedgeActionable supersedes the hand-rolled
    // predicate this module carried. It is a strictly better read of the SAME condition -- it
    // asks what the client reported (input closed, PTY alive, not a by-design read-only or
    // provider-prompt lock) instead of deriving from the divergence verdict, whose alternating
    // wedged/agreeing shape reset the old run to zero and let locks go unremediated.
    const inputLockedWithoutDivergence = computeWedgeActionable(details || {});
    const ledgerRow = getLedgerRow(sessionId, clientIdStr);
    const { observed, actual } = buildReconcilerInputs({
      details, lease, record, session, ledgerRow, leaseOwnerMatches, inputLockedWithoutDivergence,
    });
    const reconciler = registry.get(clientIdStr, sessionId);
    // verdict.wedged is the SAME lib/terminal-authority-divergence.js:47 bit the caller
    // already computed (inputLocked && ptyAlive && divergences.length > 0) -- read straight off
    // the verdict object already threaded in, no re-derivation.
    // The per-client ack state (session._authorityVerdictAcks) plus the
    // session-wide monotonic emission counter (session._authorityVerdictSerial) -- both already
    // live on `session`, so this stays a pure read, no new dispatch() params needed for them.
    const ackEntry = session?._authorityVerdictAcks instanceof Map
      ? session._authorityVerdictAcks.get(clientIdStr)
      : null;
    const verdictAck = {
      lastAckSerial: Number(ackEntry?.lastVerdictAckSerial) || 0,
      lastEmittedSerial: Number(session?._authorityVerdictSerial) || 0,
    };
    if (wedgeReconcileEnabled()) {
      const routeResult = routeRebootstrapStep({
        ws, sessionId, details, clientIdStr, leaseOwnerMatches, ptyAlive, lockedSinceMs,
      });
      if (routeResult) return routeResult;
    }
    const result = reconciler.tick({
      observed, actual, sessionId,
      wedged: verdict?.wedged === true,
      verdictAck,
      lastClientMessageAgeMs,
    });

    if (result.action === 'none') return result;
    recordDiagnostic(sessionId, 'reconciler-action', {
      action: result.action, rung: result.rung, episodeId: result.episodeId, reason: result.reason,
    });

    if (result.action === 'fence-epoch') {
      fenceEpoch(clientIdStr, sessionId, observed.activationEpoch, 'reconciler');
    } else if (result.action === 'converge-geometry') {
      // Try forced convergence; when it does not commit, the outcome is 'observed'.
      dispatchWedgeRemediation({
        ws, session, sessionId, details, record, lease, fields: verdict?.fields, clientIdStr, wedgeAgeMs,
        lockedSinceMs,
      });
    } else if (result.action === 'fast-forward' && result.reason === 'input-locked') {
      // No grid/seq state to fast-forward -- this IS the earlier
      // agree-but-locked shape (empty verdict.fields lands on 'observed').
      dispatchWedgeRemediation({
        ws, session, sessionId, details, record, lease, fields: verdict?.fields, clientIdStr, wedgeAgeMs,
        lockedSinceMs,
      });
    } else if (result.action === 'fast-forward') {
      postAckStallHealKeyframe({
        postMessageFn, sessionId, clientId: clientIdStr,
        socketGeneration: Number(ws?.socketGeneration) || 0, attempt: 1, session,
        liveRecordFor, nextSerialFn,
        reportErrorFn: (error) => reportErrorFn('reconciler-fast-forward', error, sessionId),
      });
    } else if (result.action === 'teardown') {
      // The before/after diagnostic pair -- 'attachment-teardown-required' records
      // the DEMAND right before executeAttachmentTeardown runs the real crash-only teardown
      // (lib/attachment-teardown.js), which records its own 'attachment-teardown' (or
      // '-suppressed' under budget) after. Together they give before/after without needing to
      // re-derive state.
      const rungAttempts = reconciler.state().rungAttempts;
      recordDiagnostic(sessionId, 'attachment-teardown-required', {
        episodeId: result.episodeId, rungAttempts, reason: result.reason,
      });
      executeAttachmentTeardown(ws, session, sessionId, { episodeId: result.episodeId, rungAttempts });
    } else if (result.action === 'teardown-downgraded') {
      // A second teardown candidate stays scoped to this session and client generation;
      // it never changes the shared transport.
      // executeAttachmentTeardown call here -- that is the entire point (no second close).
      recordDiagnostic(sessionId, 'attachment-teardown-downgraded', {
        episodeId: result.episodeId, reason: result.reason,
      });
      executeAttachmentTeardown(ws, session, sessionId, {
        episodeId: result.episodeId, rungAttempts: reconciler.state().rungAttempts,
      });
    }
    return result;
  };
}

module.exports = {
  createAttachmentReconcilerRegistry,
  buildReconcilerInputs,
  createAuthorityReportReconcilerDispatch,
  createTeardownHoldDownRegistry,
  createTeardownGateFromEnv,
};
