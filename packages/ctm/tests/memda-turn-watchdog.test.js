'use strict';

// A Memda turn parked on a permission while the caller's
// off-thread refresh of `_memdaPendingPermissionProjection`'s snapshot timed
// out. With no projection, the watchdog's phase decision (in server.js's
// `_memdaTurnWatchdogTick`, which has no module.exports and cannot be
// required directly without binding live listeners — see
// tests/server-boot-smoke.test.js's header comment) read `executionPhase:
// 'running'` and the exemption failed OPEN: the 7-minute watchdog killed a
// perfectly healthy run that was doing exactly what it was supposed to do —
// waiting for a human.
//
// These tests pin the pure decision logic server.js's watchdog tick now
// calls (lib/memda-turn-terminal.js's `resolveMemdaTurnExecutionPhase` and
// `isMemdaPermissionSnapshotFresh`), feeding its output straight into the
// UNCHANGED `selectQuietMemdaTurns` exactly the way the real tick
// composes them, so the composition — not just each half in isolation — is
// covered. `quietMs` is always derived from the exported
// `MEMDA_TURN_QUIET_MS_DEFAULT`, never a hard-coded 420000, so a threshold
// change can't silently rot the fixture.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  selectQuietMemdaTurns,
  MEMDA_TURN_QUIET_MS_DEFAULT,
  MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT,
  isMemdaPermissionSnapshotFresh,
  resolveMemdaTurnExecutionPhase,
  memdaLivenessBumpForProgressEvent,
} = require('../lib/memda-turn-terminal');

// Mirrors server.js's `_memdaTurnWatchdogTick` composition exactly: build one
// snapshot item per session by resolving executionPhase from the three
// sources (plus the tick-wide `refreshExpected` gate, computed once — never
// per session — exactly as the real tick does with `wss.clients.size > 0`),
// then hand the whole snapshot to the real (unmodified) selectQuietMemdaTurns.
function tick(sessions, {
  now,
  quietMs = MEMDA_TURN_QUIET_MS_DEFAULT,
  refreshIntervalMs = MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT,
  refreshExpected = true,
} = {}) {
  const snapshot = sessions.map((s) => ({
    id: s.id,
    active: true,
    lastPartAt: s.lastPartAt,
    startedAt: s.startedAt || 0,
    executionPhase: resolveMemdaTurnExecutionPhase({
      projectionSaysParked: !!s.projectionSaysParked,
      snapshotFresh: isMemdaPermissionSnapshotFresh({
        refreshedAt: s.refreshedAt,
        now,
        refreshIntervalMs,
      }),
      refreshExpected,
      pendingEscalationRowsExist: !!s.pendingEscalationRowsExist,
    }),
  }));
  return selectQuietMemdaTurns(snapshot, { now, quietMs });
}

test('incident replay: escalated row + failed projection refresh exempts a stale-but-parked turn', () => {
  const quietMs = MEMDA_TURN_QUIET_MS_DEFAULT;
  const now = 1_000_000_000;
  const eightMinutesAgo = now - 8 * 60 * 1000;
  assert.ok(eightMinutesAgo <= now - quietMs, 'fixture must actually be past the quiet threshold');

  const result = tick([
    {
      id: 'incident-session',
      lastPartAt: eightMinutesAgo,
      projectionSaysParked: false, // the projection itself is unavailable — this is what failed OPEN before
      refreshedAt: 0, // the off-thread refresh NEVER succeeded (or timed out) — no evidence
      pendingEscalationRowsExist: true, // an escalated row IS present for the live turn
    },
  ], { now, quietMs });

  assert.deepEqual(result, [], 'a session with a pending escalation must never be watchdog-killed, even with a dead projection');
});

test('fail-closed: stale snapshot and no escalation rows still exempts (absence of evidence is never permission to kill)', () => {
  const quietMs = MEMDA_TURN_QUIET_MS_DEFAULT;
  const now = 1_000_000_000;
  const eightMinutesAgo = now - 8 * 60 * 1000;

  const result = tick([
    {
      id: 'evidence-unavailable-session',
      lastPartAt: eightMinutesAgo,
      projectionSaysParked: false,
      // Refreshed once, long enough ago that it's now stale relative to
      // 2 * MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT.
      refreshedAt: now - (2 * MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT) - 1,
      pendingEscalationRowsExist: false,
    },
  ], { now, quietMs });

  assert.deepEqual(result, [], 'stale evidence must fail CLOSED (exempt), not open');
});

test('the wedge still dies: fresh evidence, nothing parked, quiet past threshold', () => {
  const quietMs = MEMDA_TURN_QUIET_MS_DEFAULT;
  const now = 1_000_000_000;
  const eightMinutesAgo = now - 8 * 60 * 1000;

  const result = tick([
    {
      id: 'genuinely-wedged-session',
      lastPartAt: eightMinutesAgo,
      projectionSaysParked: false,
      refreshedAt: now - 1_000, // fresh — the refresh succeeded moments ago
      pendingEscalationRowsExist: false,
    },
  ], { now, quietMs });

  assert.deepEqual(result, ['genuinely-wedged-session'], 'a genuinely wedged, evidence-backed-idle session must still be watchdog-killed');
});

test('no clients, park present: a parked turn is still exempt with no browser attached', () => {
  // Regression guard for the "fail-closed disarms the watchdog with no WS
  // clients" hole: refreshExpected=false (mirrors wss.clients.size === 0, so
  // _runLiveStatusHeartbeat never even calls the refresh), refreshedAt is
  // never stamped, but the in-memory open-permission Set (exact for
  // the live process regardless of any browser) still says a permission is
  // open — that alone must be enough to exempt.
  const quietMs = MEMDA_TURN_QUIET_MS_DEFAULT;
  const now = 1_000_000_000;
  const eightMinutesAgo = now - 8 * 60 * 1000;

  const result = tick([
    {
      id: 'no-clients-parked-session',
      lastPartAt: eightMinutesAgo,
      projectionSaysParked: false,
      refreshedAt: 0, // never stamped — nobody asked, per refreshExpected: false below
      pendingEscalationRowsExist: true,
    },
  ], { now, quietMs, refreshExpected: false });

  assert.deepEqual(result, [], 'a parked turn must stay exempt even with no browser attached');
});

test('no clients, genuinely wedged: a wedged turn with no browser attached still dies — staleness is not evidence when nobody asked for a refresh', () => {
  // This is the exact case the reviewed hole broke: with refreshExpected
  // wired in, a never-refreshed snapshot when no client is attached must NOT
  // by itself count as "evidence unavailable" (it would with refreshExpected
  // always true, disarming the watchdog for every session, forever, any time
  // no browser is connected — a normal, common state for a Memda coding
  // turn). With nothing else parked, the wedge must still die at the 7-minute
  // threshold.
  const quietMs = MEMDA_TURN_QUIET_MS_DEFAULT;
  const now = 1_000_000_000;
  const eightMinutesAgo = now - 8 * 60 * 1000;

  const result = tick([
    {
      id: 'no-clients-wedged-session',
      lastPartAt: eightMinutesAgo,
      projectionSaysParked: false,
      refreshedAt: 0, // never stamped — nobody asked
      pendingEscalationRowsExist: false,
    },
  ], { now, quietMs, refreshExpected: false });

  assert.deepEqual(result, ['no-clients-wedged-session'], 'a genuinely wedged turn must still be killed even with no browser attached');
});

test('a session busy well within the threshold is never selected regardless of evidence freshness', () => {
  const quietMs = MEMDA_TURN_QUIET_MS_DEFAULT;
  const now = 1_000_000_000;

  const result = tick([
    { id: 'busy-session', lastPartAt: now - 1000, projectionSaysParked: false, refreshedAt: 0, pendingEscalationRowsExist: false },
  ], { now, quietMs });

  assert.deepEqual(result, []);
});

// --- resolveMemdaTurnExecutionPhase — unit coverage of each source in isolation ---

test('resolveMemdaTurnExecutionPhase: projection alone parks', () => {
  assert.equal(
    resolveMemdaTurnExecutionPhase({ projectionSaysParked: true, snapshotFresh: true, pendingEscalationRowsExist: false }),
    'awaiting_permission',
  );
});

test('resolveMemdaTurnExecutionPhase: stale snapshot alone parks (fail-closed)', () => {
  assert.equal(
    resolveMemdaTurnExecutionPhase({ projectionSaysParked: false, snapshotFresh: false, pendingEscalationRowsExist: false }),
    'awaiting_permission',
  );
});

test('resolveMemdaTurnExecutionPhase: pending escalation rows alone parks', () => {
  assert.equal(
    resolveMemdaTurnExecutionPhase({ projectionSaysParked: false, snapshotFresh: true, pendingEscalationRowsExist: true }),
    'awaiting_permission',
  );
});

test('resolveMemdaTurnExecutionPhase: all three sources clear yields running', () => {
  assert.equal(
    resolveMemdaTurnExecutionPhase({ projectionSaysParked: false, snapshotFresh: true, pendingEscalationRowsExist: false }),
    'running',
  );
});

test('resolveMemdaTurnExecutionPhase: defaults (no args) yield running', () => {
  assert.equal(resolveMemdaTurnExecutionPhase(), 'running');
});

test('resolveMemdaTurnExecutionPhase: stale snapshot + refreshExpected=false does NOT park (nobody asked, not unavailable evidence)', () => {
  assert.equal(
    resolveMemdaTurnExecutionPhase({
      projectionSaysParked: false,
      snapshotFresh: false,
      pendingEscalationRowsExist: false,
      refreshExpected: false,
    }),
    'running',
  );
});

test('resolveMemdaTurnExecutionPhase: stale snapshot + refreshExpected=true DOES park (fail-closed)', () => {
  assert.equal(
    resolveMemdaTurnExecutionPhase({
      projectionSaysParked: false,
      snapshotFresh: false,
      pendingEscalationRowsExist: false,
      refreshExpected: true,
    }),
    'awaiting_permission',
  );
});

test('resolveMemdaTurnExecutionPhase: refreshExpected never overrides the other two unconditional sources', () => {
  assert.equal(
    resolveMemdaTurnExecutionPhase({ projectionSaysParked: true, snapshotFresh: true, refreshExpected: false }),
    'awaiting_permission',
  );
  assert.equal(
    resolveMemdaTurnExecutionPhase({ pendingEscalationRowsExist: true, snapshotFresh: true, refreshExpected: false }),
    'awaiting_permission',
  );
});

// --- isMemdaPermissionSnapshotFresh — freshness/fail-closed boundary --------------

test('isMemdaPermissionSnapshotFresh: never-refreshed (refreshedAt 0/undefined) is stale', () => {
  assert.equal(isMemdaPermissionSnapshotFresh({ refreshedAt: 0, now: 1000 }), false);
  assert.equal(isMemdaPermissionSnapshotFresh({ now: 1000 }), false);
});

test('isMemdaPermissionSnapshotFresh: just inside 2x the refresh interval is fresh', () => {
  const refreshIntervalMs = 60000;
  const now = 1_000_000;
  assert.equal(
    isMemdaPermissionSnapshotFresh({ refreshedAt: now - (2 * refreshIntervalMs) + 1, now, refreshIntervalMs }),
    true,
  );
});

test('isMemdaPermissionSnapshotFresh: exactly at/over 2x the refresh interval is stale', () => {
  const refreshIntervalMs = 60000;
  const now = 1_000_000;
  assert.equal(
    isMemdaPermissionSnapshotFresh({ refreshedAt: now - (2 * refreshIntervalMs), now, refreshIntervalMs }),
    false,
  );
});

// --- memdaLivenessBumpForProgressEvent — contract ---------------------------------

test('memdaLivenessBumpForProgressEvent: permission_request and permission_resolved bump liveness', () => {
  assert.equal(memdaLivenessBumpForProgressEvent('permission_request'), true);
  assert.equal(memdaLivenessBumpForProgressEvent('permission_resolved'), true);
});

test('memdaLivenessBumpForProgressEvent: unrelated event types do not bump liveness', () => {
  for (const type of ['tool_call', 'tool_result', 'thinking', 'usage', 'done', 'error', undefined, '']) {
    assert.equal(memdaLivenessBumpForProgressEvent(type), false, `unexpected bump for event.type=${type}`);
  }
});

// --- drift guard: the duplicated refresh-interval literal ------------------------
//
// MEMDA_PERMISSION_PROJECTION_REFRESH_MS is declared in server.js's "Live-status
// heartbeat" section with a BARE 60_000 literal rather than importing the lib
// default, because tests/main-loop-attribution.test.js evals that section as an
// isolated source slice with no access to server.js's top-level requires. That
// duplication is deliberate and constrained, but a comment alone cannot keep the
// two in step: if they drift, the watchdog's staleness window silently stops
// matching the cadence that actually refreshes the snapshot, and the fail-closed
// exemption starts measuring against the wrong interval. Pin it.

test('server.js heartbeat refresh interval literal matches the lib default it must equal', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const match = source.match(
    /const MEMDA_PERMISSION_PROJECTION_REFRESH_MS = Math\.max\(\s*10_000,\s*Number\(process\.env\.CTM_HEARTBEAT_FULL_RECONCILE_MS\)\s*\|\|\s*([0-9_]+)\)/,
  );
  assert.ok(match, 'could not find server.js MEMDA_PERMISSION_PROJECTION_REFRESH_MS declaration — if it moved or was reshaped, update this guard rather than deleting it');
  const literal = Number(match[1].replace(/_/g, ''));
  assert.equal(
    literal,
    MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT,
    `server.js's bare refresh-interval literal (${literal}) drifted from lib/memda-turn-terminal.js's MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT (${MEMDA_PERMISSION_PROJECTION_REFRESH_MS_DEFAULT})`,
  );
});
