'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const DEFAULT_WINDOW_MS = 600_000;
const KV_MAX_LEN = 400;
const STORM_EVENT = 'client-reconnect-overlay-episode';
const STORM_WINDOW_MS = 60_000;
const STORM_THRESHOLD = 3;
const WS_CLOSE_ATTRIBUTED_EVENT = 'ws-close-attributed';
const GEOMETRY_OWNER_REVOKED_EVENT = 'terminal-geometry-owner-revoked';
const DEFAULT_COALESCE_WINDOW_MS = 1000;



// The one kernel diagnostics writer. The five
// former lib/ modules — reconnect-diag-log, mainloop-diag-log, session-diagnostics,
// session-diagnostic-coalescer, session-diagnostics-batch — were five copies of three shapes:
//
//   1. a NAMED LOG CHANNEL: an allowlist of event names, one deduped bounded `[channel] event=…`
//      line per (key) per window in ctm.log, a lazy count summary on window rollover / exit flush
//      (packages/shared/log-dedupe.js), a kill-switch flag. Channels here: `reconnect-diag`, `mainloop-diag`.
//   2. the per-session in-memory RING (what /api/diagnostics/session-diagnostics serves).
//   3. the durable-write pipeline in front of the DB: the storm COALESCER (one row per
//      (session,event) per window for the known-chatty names) and the BATCHER (one transaction per
//      flush, degraded-gate, exit flush).
//
// Output formats are byte-identical to the originals — tests/kernel-diag-log-characterization.test.js
// replays tests/fixtures/diag-log-scenarios.js against the golden bytes that the ORIGINAL modules
// produced (tests/fixtures/diag-log-golden.json). Do not "tidy" a format string here without
// regenerating that golden deliberately.
//
// Key separator: composite dedupe keys join their parts with the escaped backslash-u0000 form (a literal
// six-character escape sequence in this source file), never a raw NUL byte — a previous change shipped
// a raw control byte literal and it broke git diff/git show for the file.

{ const __split_t = require('@memda/shared/log-dedupe'); S.makeDedupeLogger = __split_t.makeDedupeLogger; }
S.envFlags = require('../../../env-flags');
{ const __split_t = require('../../../session-diagnostic-evidence'); S.createEvidenceRing = __split_t.createEvidenceRing; S.EVIDENCE_LANE_NOOP_STATS = __split_t.EVIDENCE_LANE_NOOP_STATS; } // Evidence lane

// ---------------------------------------------------------------------------------------------
// Shared line-shaping helpers (were duplicated verbatim in reconnect-diag-log + mainloop-diag-log)
// ---------------------------------------------------------------------------------------------

 // 10 minutes, matches the net-guard precedent


// ---------------------------------------------------------------------------------------------
// Channel: reconnect-diag
// ---------------------------------------------------------------------------------------------

// API specs — the exact allowlist. Pins this Set's membership in
// tests/reconnect-diag-log.test.js so a future addition/removal is a deliberate, reviewed test
// change rather than a silent firehose (or a silently deleted signal).
S.RECONNECT_DIAG_LOG_EVENTS = new Set([
  'terminal-visible-no-subscriber',
  'client-activation-payload-rejected',
  'client-activation-payload-forward-gap',
  'client-reconnect-verdict-contradicted',
  'client-unsubscribe-while-visible',
  'client-hidden-park-state',
  'client-reconnect-overlay-stuck',
  'state-sync-ack-stall',
  // A state-sync
  // delivery that stopped receiving frames (worker-side, one row per transition, reason
  // not-viewing | session-empty | absent) and the server-side record of a client-detached post
  // with the source that caused it. Registered beside 'state-sync-ack-stall' -- the same family of
  // "this delivery is not being served" signals, and the evidence they read.
  'state-sync-delivery-silent',
  'state-sync-delivery-detached',
  // The compatibility mirror and the aggregate disagreed about whether
  // a client is viewing a session -- the projection dropped a declared-visible ID, or a re-attach
  // found the aggregate visible while the mirror lacked the ID (repaired) or had no row at all.
  'viewing-mirror-divergence',
  'terminal-authority-divergence', // wedged:true or lockedWithoutDivergence:true rows only — see the gate below
  'reconnect-reconcile-action',
  'client-build-skew',
  // The "degrade-lineage
  // drop truth" events. Client-diag-routed events arrive here with the handler's `client-` prefix
  // (see lib/client-diag-handler.js recordDiagnostic('client-' + event)); the lease-revoke
  // event is emitted server-side and stays bare. The middle two are consumed by later features
  // (bounded manifest wait, connecting backstop) — inert until those land.
  'client-activation-degrade-stale-dropped',
  'client-activation-manifest-wait-lapsed',
  'client-reconnect-overlay-backstop',
  'terminal-geometry-owner-revoked',
  // The
  // per-episode beacon itself. Allowlisting it means a lone episode still gets its usual
  // first-hit-line + lazy-summary treatment like every other event above; the flap-storm line
  // below is a SEPARATE, stricter (>=3-in-60s) signal built on top of the same stream.
  'client-reconnect-overlay-episode',
  // The
  // bounded forced-convergence event -- fires at most once per activation epoch, so this stays
  // a rare, worth-a-log-line signal rather than firehose noise.
  'geometry-forced-convergence',
  // A probe
  // (app-ping + WAKE_PONG_GRACE_MS) saved a socket that would otherwise have closed on the
  // 2.5s wake-manifest timeout or the 45s silence check -- worth a log line since it's direct
  // evidence of a churn generation the fix prevented.
  'client-socket-liveness-probe-saved',
  // Every attributed
  // server-side socket close (lib/ws-close-attribution.js) beacons here so the flap loop's close
  // sequence is attributable from the same telemetry/log stream as the other reconnect signals.
  'ws-close-attributed',
]);

// Storm detection: distinct from DEFAULT_WINDOW_MS above -- a flap storm is measured on a
// tight 60s window with a hard count threshold, not the 10-minute repeat-summary window.




// Enforcement: bin/freeze-census.js's SLO counts
// read these event names off this module rather than restating string literals, so a rename here
// breaks the census script loudly (missing export/property) instead of silently counting zero.
// WS_CLOSE_ATTRIBUTED_EVENT / GEOMETRY_OWNER_REVOKED_EVENT are the two `recordSessionDiagnostic`
// event names the census script groups by initiator/reason; the STORM_* trio is exported so the
// census script can replicate the SAME sliding-window/threshold storm definition this logger uses
// (overlay-flap-storm is a derived signal, never written to session_diagnostics as its own event
// name) instead of hardcoding a second copy of 60_000/3 that could silently drift from this one.



// ---------------------------------------------------------------------------------------------
// Channel: mainloop-diag
// ---------------------------------------------------------------------------------------------

// API specs — the exact allowlist. Pinned in tests/mainloop-diag-log.test.js so a future
// addition/removal is a deliberate, reviewed test change rather than a silent firehose (or a
// silently deleted signal).
S.MAINLOOP_DIAG_LOG_EVENTS = new Set([
  'eventloop-block-named',
  'eventloop-block-unattributed',
  'sync-io-span',
  'client-input-stall',
  'client-loaf-burst',
  'client-wake-first-tick',
]);

// ---------------------------------------------------------------------------------------------
// Durable-write pipeline stage 1: storm coalescer
// ---------------------------------------------------------------------------------------------

// A handful of render-telemetry events fire at storm rates, filling one session's
// entire diagnostics cap in seconds. Even with the protected-reserve retention split
// (db.js's SESSION_DIAGNOSTIC_PROTECTED_SQL), a storm this size is still hostile to read and to
// the DB write path. This coalesces a fixed set of known-chatty event NAMES into one row per
// (session, event) per window, carrying an `occurrences` count, instead of one row per event.
//
// Pure-ish and fully injectable (clock + timer + emit callback) so it is unit-testable without
// real timers — same convention as lib/state-sync/ack-stall-autoheal.js's injected `now`.
// server.js wires a real setTimeout-based flush; tests drive `now`/`setTimer` by hand.

S.DEFAULT_COALESCE_EVENTS = Object.freeze([
  'snapshot-fresh-send',
  'snapshot-cached-snapshot-send',
  'codex-rollout-history-composed-memo-hit',
  'stale-grid-request-coerced',
]);



// The named channels this kernel writer knows about (one row per `[name]` line prefix in ctm.log).
S.DIAG_LOG_CHANNELS = Object.freeze({
  'reconnect-diag': { flag: 'CTM_RECONNECT_DIAG_LOG', events: S.RECONNECT_DIAG_LOG_EVENTS, create: functions1.createReconnectDiagLogger },
  'mainloop-diag': { flag: 'CTM_MAINLOOP_DIAG_LOG', events: S.MAINLOOP_DIAG_LOG_EVENTS, create: functions1.createMainloopDiagLogger },
});

S.__module.exports = {
  // mechanism
  DEFAULT_WINDOW_MS,
  KV_MAX_LEN,
  scrubLogText: functions1.scrubLogText,
  boundedKv: functions1.boundedKv,
  createDiagLogChannel: functions1.createDiagLogChannel,
  DIAG_LOG_CHANNELS: S.DIAG_LOG_CHANNELS,
  // channel: reconnect-diag
  RECONNECT_DIAG_LOG_EVENTS: S.RECONNECT_DIAG_LOG_EVENTS,
  createReconnectDiagLogger: functions1.createReconnectDiagLogger,
  WS_CLOSE_ATTRIBUTED_EVENT,
  GEOMETRY_OWNER_REVOKED_EVENT,
  STORM_EVENT,
  STORM_WINDOW_MS,
  STORM_THRESHOLD,
  // channel: mainloop-diag
  MAINLOOP_DIAG_LOG_EVENTS: S.MAINLOOP_DIAG_LOG_EVENTS,
  createMainloopDiagLogger: functions1.createMainloopDiagLogger,
  sanitizeLoafBurstEntries: functions1.sanitizeLoafBurstEntries,
  routeLoafBurstToMainloopDiag: functions1.routeLoafBurstToMainloopDiag,
  routeKeyboardIncidentToMainloopDiag: functions1.routeKeyboardIncidentToMainloopDiag,
  // ring
  createSessionDiagnostics: functions1.createSessionDiagnostics,
  sanitizeDetails: functions1.sanitizeDetails,
  // durable pipeline
  DEFAULT_COALESCE_EVENTS: S.DEFAULT_COALESCE_EVENTS,
  DEFAULT_COALESCE_WINDOW_MS,
  createSessionDiagnosticCoalescer: functions1.createSessionDiagnosticCoalescer,
  createSessionDiagnosticBatcher: functions1.createSessionDiagnosticBatcher,
};