'use strict';

// Pure-unit red-first proofs for
// the teardown rung's preconditions -- rung 4 (`ws.close(4011)`) must become "a corroborated last
// resort" instead of firing on any 45s-persisting diff. Every assertion here is against the
// UNFIXED rung first (the red run against HEAD's copy of
// lib/attachment-reconciler.js), then against the fixed module below.
//
// No server, no sockets -- lib/attachment-reconciler.js is pure (no timers/Date.now() defaults in
// the tick path beyond the injected `now`).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createAttachmentReconciler } = require('../lib/attachment-reconciler');

// A grid (cols) divergence -- enough to keep the diff non-empty for the whole run without
// touching rungs 1-3's own firing (irrelevant here: once episodeAgeMs >= teardownAtMs or budgets
// are exhausted, the teardown-eligible branch returns unconditionally BEFORE rungs 1-3 are ever
// evaluated on that tick -- see lib/attachment-reconciler.js's tick()).
function world() {
  return {
    observed: { activationEpoch: 1, activationPhase: 'ready', ackedSeq: 0, viewportCols: 200, viewportRows: 24, measurementId: 1 },
    actual: { recordEpoch: 1, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true },
  };
}

// Opens the episode and returns { reconciler, clockRef } with the episode opened at t=1000. Every
// test then advances `clockRef.t` to drive the teardown-eligible tick(s) itself.
function openedReconciler(opts = {}) {
  const clockRef = { t: 0 };
  const reconciler = createAttachmentReconciler({
    now: () => clockRef.t, episodeOpenMs: 1000, rungCooldownMs: 0, teardownAtMs: 45_000, ...opts,
  });
  const { observed, actual } = world();
  clockRef.t = 0;
  reconciler.tick({ observed, actual }); // starts diffPersistingSince
  clockRef.t = 1000;
  const opened = reconciler.tick({ observed, actual }); // episode opens (openedAt=1000)
  assert.ok(opened.episodeId >= 1, 'precondition: episode must be open before these tests begin');
  return { reconciler, clockRef, observed, actual };
}

test('not-wedged (free divergence) at 45s persistence -> no teardown (must veto)', () => {
  const { reconciler, clockRef, observed, actual } = openedReconciler();
  clockRef.t = 1000 + 45_000; // episodeAgeMs === teardownAtMs
  const result = reconciler.tick({ observed, actual, wedged: false });
  assert.notEqual(result.action, 'teardown', 'an unwedged report must never reach rung 4');
  assert.equal(result.action, 'none');
  assert.equal(result.reason, 'teardown-veto-not-wedged');
  assert.equal(result.rung, 4, 'the veto still names rung 4 -- it is a deferral, not a demotion to no-rung');
});

test('wedged but no acked converge-verdict observed in this episode -> no teardown at 45s', () => {
  const { reconciler, clockRef, observed, actual } = openedReconciler();
  clockRef.t = 1000 + 45_000;
  // No verdictAck passed at all (defaults to {lastAckSerial:0, lastEmittedSerial:0}) -- wedged
  // alone is not sufficient corroboration.
  const result = reconciler.tick({ observed, actual, wedged: true });
  assert.notEqual(result.action, 'teardown');
  assert.equal(result.reason, 'teardown-veto-no-converge-ack');
});

test('wedged + acked converge-verdict + diff persisted one further report cycle -> teardown admitted', () => {
  const { reconciler, clockRef, observed, actual } = openedReconciler();
  // Episode opened at t=1000 with no verdicts emitted yet (episodeOpeningVerdictSerial snapshot
  // taken from verdictAck.lastEmittedSerial on the opening tick -- omitted above, defaults to 0).
  // Mid-episode: a NEW verdict (serial 6) is emitted and the client acks it THIS tick.
  clockRef.t = 5000;
  const mid = reconciler.tick({
    observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 },
  });
  assert.notEqual(mid.action, 'teardown', 'the SAME tick the ack is first observed must not admit teardown yet');
  // One further report cycle later, still wedged, still acked, diff still non-empty -> admitted.
  clockRef.t = 1000 + 45_000;
  const result = reconciler.tick({
    observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 },
  });
  assert.equal(result.action, 'teardown');
  assert.equal(result.reason, 'episode-age');
});

test('fresh client bytes within transportEvidenceVetoMs -> deferred, not torn down', () => {
  const { reconciler, clockRef, observed, actual } = openedReconciler();
  clockRef.t = 5000;
  reconciler.tick({ observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 } });
  clockRef.t = 1000 + 45_000;
  const result = reconciler.tick({
    observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 },
    lastClientMessageAgeMs: 500, // well within the default 10_000ms veto window
  });
  assert.notEqual(result.action, 'teardown');
  assert.equal(result.reason, 'teardown-veto-transport-evidence');
});

test('stale client bytes (>= transportEvidenceVetoMs) do not veto -- corroborated candidate still admitted', () => {
  const { reconciler, clockRef, observed, actual } = openedReconciler();
  clockRef.t = 5000;
  reconciler.tick({ observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 } });
  clockRef.t = 1000 + 45_000;
  const result = reconciler.tick({
    observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 },
    lastClientMessageAgeMs: 60_000,
  });
  assert.equal(result.action, 'teardown');
});

test('a second teardown candidate within teardownHoldDownMs downgrades to the reload-nudge path, no second close', () => {
  const clockRef = { t: 0 };
  const holdDownRegistry = {
    // A real teardown for this session "already happened" 60s ago -- well inside the default
    // 600_000ms hold-down window.
    lastAt: () => clockRef.t - 60_000,
  };
  const reconciler = createAttachmentReconciler({
    now: () => clockRef.t, episodeOpenMs: 1000, rungCooldownMs: 0, teardownAtMs: 45_000,
    holdDownRegistry,
  });
  const { observed, actual } = world();
  clockRef.t = 0; reconciler.tick({ observed, actual });
  clockRef.t = 1000; reconciler.tick({ observed, actual });
  clockRef.t = 5000;
  reconciler.tick({ observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 } });
  clockRef.t = 1000 + 45_000;
  const result = reconciler.tick({
    observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 },
    sessionId: 'sess-hold-down',
  });
  // The pure module never calls a socket close itself -- "no second close" is proven at this
  // layer by the action NOT being the real 'teardown' action at all; the wiring (unit-tested
  // separately) is what turns 'teardown-downgraded' into the reload-nudge call and skips
  // executeAttachmentTeardown for it.
  assert.notEqual(result.action, 'teardown', 'hold-down active must never fire a real second teardown');
  assert.equal(result.action, 'teardown-downgraded');
  assert.equal(result.reason, 'hold-down-active');
});

test('outside the hold-down window, a real teardown fires again normally', () => {
  const clockRef = { t: 0 };
  const holdDownRegistry = { lastAt: () => clockRef.t - 700_000 }; // outside the default 600_000ms window
  const reconciler = createAttachmentReconciler({
    now: () => clockRef.t, episodeOpenMs: 1000, rungCooldownMs: 0, teardownAtMs: 45_000, holdDownRegistry,
  });
  const { observed, actual } = world();
  clockRef.t = 0; reconciler.tick({ observed, actual });
  clockRef.t = 1000; reconciler.tick({ observed, actual });
  clockRef.t = 5000;
  reconciler.tick({ observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 } });
  clockRef.t = 1000 + 45_000;
  const result = reconciler.tick({
    observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 },
    sessionId: 'sess-fresh',
  });
  assert.equal(result.action, 'teardown');
});

test('budget exhaustion path respects the SAME preconditions as episode-age (not-wedged defers, does not bypass)', () => {
  const clockRef = { t: 0 };
  const reconciler = createAttachmentReconciler({
    now: () => clockRef.t, episodeOpenMs: 0, rungCooldownMs: 0,
    teardownAtMs: 999_999_999, // never reached by episode age alone in this test
    rungBudget: { fence: 0, geometry: 0, fastForward: 0, teardown: 1 }, // exhausted from the start
  });
  const { observed, actual } = world();
  clockRef.t = 0;
  const opened = reconciler.tick({ observed, actual, wedged: false }); // lowerBudgetsExhausted is true immediately
  assert.ok(opened.episodeId >= 1, 'precondition: episode must have opened');
  assert.notEqual(opened.action, 'teardown', 'budget exhaustion alone must not bypass the preconditions');
  assert.equal(opened.reason, 'teardown-veto-not-wedged');
});

test('budget exhaustion path admits teardown once preconditions ARE satisfied (proves it is not permanently blocked, just gated)', () => {
  const clockRef = { t: 0 };
  const reconciler = createAttachmentReconciler({
    now: () => clockRef.t, episodeOpenMs: 0, rungCooldownMs: 0,
    teardownAtMs: 999_999_999,
    rungBudget: { fence: 0, geometry: 0, fastForward: 0, teardown: 1 },
  });
  const { observed, actual } = world();
  // The episode-opening tick snapshots episodeOpeningVerdictSerial from THAT tick's own
  // verdictAck -- so the opening tick must carry no ack yet, or the very ack this test is trying
  // to prove "emitted within the episode" would already be baked into the baseline itself.
  clockRef.t = 0;
  reconciler.tick({ observed, actual, wedged: true }); // opens the episode, baseline serial 0
  clockRef.t = 500;
  reconciler.tick({
    observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 },
  }); // ack first observed this tick
  clockRef.t = 1000; // one further report cycle later
  const result = reconciler.tick({
    observed, actual, wedged: true, verdictAck: { lastAckSerial: 6, lastEmittedSerial: 6 },
  });
  assert.equal(result.action, 'teardown');
  assert.equal(result.reason, 'lower-rungs-exhausted');
});

test('(pin): an empty diff can never even open an episode, let alone reach teardown', () => {
  const reconciler = createAttachmentReconciler({ now: () => 0 });
  const { actual } = world();
  const agreeingObserved = {
    activationEpoch: actual.recordEpoch, activationPhase: actual.recordPhase, ackedSeq: 0,
    viewportCols: actual.mirrorCols, viewportRows: actual.mirrorRows, measurementId: actual.leaseMeasurementId,
  };
  const result = reconciler.tick({ observed: agreeingObserved, actual, wedged: true });
  assert.equal(result.action, 'none');
  assert.equal(result.reason, 'diff-empty');
  assert.equal(result.episodeId, 0, 'an empty diff must never open an episode, structurally');
});
