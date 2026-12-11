'use strict';

// The convergence property test ("the campaign's spine"): drives the pure
// `createAttachmentReconciler` core against
// a small simulated client/server pair through 500 SEEDED randomized fault schedules (epoch
// skew, grid mismatch, measurementId 0, nack storms/seq-lag, silently-failing effectors, and
// receipt noise) and asserts every schedule reaches diff-empty or 'teardown' within simulated
// 60s of its episode opening, with exactly one action returned per tick. The META-TEST
// proves the harness itself is honest: a stub reconciler whose teardown rung is disabled MUST
// fail this same harness.
//
// New module (green-first by nature) -- no red-first proof is claimed here;
// the module did not exist at the base this change started from.
//
// RE-PIN: rung 4 is no longer
// admissible on episode-age/budget-exhaustion alone -- it additionally requires
// `teardownRequiresWedged` (a genuinely `wedged` report), `teardownRequiresConvergeAck` (a
// verdict acked within THIS episode, persisting one further report cycle), and no fresh
// `transportEvidenceVetoMs` client bytes. This harness's own purpose ("no matter which fault
// combination occurs, the system eventually resolves") is still true, but "resolves via teardown"
// is now a claim about a genuinely-corroborated worst case, not any persisting diff -- so every
// tick below now also simulates (a) `wedged: true` (the worst case: this connection really is
// input-locked, on top of whatever grid/seq fault is under test) and (b) a realistic acked-verdict
// stream, one report cycle behind emission (mirrors server.js's real `session._authorityVerdictSerial`
// bump-every-report-with-divergences behavior + the client ack round trip). This is the
// PRECONDITION-SATISFIED path, deliberately chosen over duplicating the red-if-stripped guard --
// that guard already lives in tests/attachment-reconciler-teardown-gate.test.js's cases
// (each of which asserts the specific veto reason when its precondition is absent). This file
// would NOT go red again if the rung's preconditions were silently removed from the reconciler (a more
// permissive rung 4 only converges these schedules faster) -- that tradeoff is deliberate and
// already argued where the rung is defined.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createAttachmentReconciler } = require('../lib/attachment-reconciler');

// Deterministic, seedable PRNG (mulberry32) -- logged so any failure is reproducible.
function mulberry32(seed) {
  let s = seed >>> 0;
  return function rng() {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FAULT_TYPES = ['epoch-skew', 'grid-mismatch', 'measurement-zero', 'nack-storm', 'phase-split', 'receipt-noise'];

function initialWorld() {
  return {
    server: {
      recordEpoch: 1, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24,
      deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true,
    },
    client: {
      activationEpoch: 1, activationPhase: 'ready', ackedSeq: 0,
      viewportCols: 80, viewportRows: 24, measurementId: 1,
    },
    // Simulation (see the RE-PIN note above): `emittedSerial` bumps every tick a real
    // authority-report with divergences would (server.js's session._authorityVerdictSerial);
    // `ackedSerial` trails by ONE tick, simulating the client's real async ack round trip -- which
    // is also exactly what the "one further report cycle after the ack" rule requires.
    verdict: { emittedSerial: 0, ackedSerial: 0 },
  };
}

function injectFault(world, faultType, rngFault) {
  const { server, client } = world;
  switch (faultType) {
    case 'epoch-skew':
      client.activationEpoch = server.recordEpoch + 1 + Math.floor(rngFault() * 3);
      break;
    case 'grid-mismatch':
      client.viewportCols = server.mirrorCols + 10 + Math.floor(rngFault() * 40);
      client.viewportRows = server.mirrorRows + 5 + Math.floor(rngFault() * 20);
      break;
    case 'measurement-zero':
      client.measurementId = 0;
      server.leaseMeasurementId = 5 + Math.floor(rngFault() * 5);
      client.viewportCols = server.mirrorCols + 20;
      client.viewportRows = server.mirrorRows + 8;
      break;
    case 'nack-storm':
      server.deliveredSeq = client.ackedSeq + 5 + Math.floor(rngFault() * 20);
      break;
    case 'phase-split':
      client.activationPhase = 'cancelled';
      server.recordPhase = 'ready';
      break;
    case 'receipt-noise':
      // Noise that must NOT by itself resolve anything: an unrelated painted-receipt-shaped
      // event that carries no new divergence information. Modeled as a harmless seq bump on
      // BOTH sides equally (no lag introduced) plus a real grid divergence so the schedule still
      // has something to converge.
      server.deliveredSeq += 1; client.ackedSeq += 1;
      client.viewportCols = server.mirrorCols + 12;
      break;
    default:
      break;
  }
}

// One effector application per dispatched action. `failProb` models "actions that silently fail
// (effector does nothing)" -- teardown never silently fails ("the rung that cannot fail").
function applyEffector(action, world, rngFault, failProb) {
  const { server, client } = world;
  if (action !== 'teardown' && rngFault() < failProb) return; // silent failure: no state change
  switch (action) {
    case 'fence-epoch':
      server.recordEpoch = client.activationEpoch;
      break;
    case 'converge-geometry':
      server.mirrorCols = client.viewportCols;
      server.mirrorRows = client.viewportRows;
      if (client.measurementId > 0) {
        server.leaseMeasurementId = client.measurementId;
      } else {
        // Server mints a recovery measurement (mintRecoveryMeasurement); the client adopts
        // it once it receives the converged keyframe.
        server.leaseMeasurementId += 1;
        client.measurementId = server.leaseMeasurementId;
      }
      break;
    case 'fast-forward':
      server.deliveredSeq = Math.max(server.deliveredSeq, client.ackedSeq);
      client.ackedSeq = server.deliveredSeq;
      server.recordPhase = client.activationPhase;
      break;
    case 'teardown':
      // Crash-only cold reattach: guaranteed full convergence at a fresh epoch.
      server.recordEpoch = Math.max(server.recordEpoch, client.activationEpoch) + 1;
      client.activationEpoch = server.recordEpoch;
      server.recordPhase = 'ready';
      client.activationPhase = 'ready';
      server.mirrorCols = client.viewportCols;
      server.mirrorRows = client.viewportRows;
      server.leaseMeasurementId = Math.max(server.leaseMeasurementId, client.measurementId, 1);
      client.measurementId = server.leaseMeasurementId;
      server.deliveredSeq = client.ackedSeq;
      break;
    default:
      break;
  }
}

function observedFrom(client) {
  return {
    activationEpoch: client.activationEpoch,
    activationPhase: client.activationPhase,
    ackedSeq: client.ackedSeq,
    viewportCols: client.viewportCols,
    viewportRows: client.viewportRows,
    measurementId: client.measurementId,
  };
}

function actualFrom(server) {
  return {
    recordEpoch: server.recordEpoch,
    recordPhase: server.recordPhase,
    mirrorCols: server.mirrorCols,
    mirrorRows: server.mirrorRows,
    deliveredSeq: server.deliveredSeq,
    leaseMeasurementId: server.leaseMeasurementId,
    leaseOwnerMatches: server.leaseOwnerMatches,
  };
}

const TICK_CADENCE_MS = 5000;
const SIM_HORIZON_TICKS = 40; // 200s simulated -- comfortably beyond any 60s-from-open bound

// Runs one seeded schedule. `reconcilerFactory` lets the meta-test swap in a crippled reconciler.
function runSchedule(seed, { reconcilerFactory = createAttachmentReconciler, failProb = 0.3 } = {}) {
  const rngFault = mulberry32(seed);
  const rngJitter = mulberry32(seed ^ 0x9e3779b9);
  const world = initialWorld();
  const faultType = FAULT_TYPES[Math.floor(rngFault() * FAULT_TYPES.length)];
  injectFault(world, faultType, rngFault);

  let clock = 0;
  const reconciler = reconcilerFactory({ now: () => clock, rng: rngJitter });

  let episodeOpenedAt = null;
  let resolvedAt = null;
  let resolution = null; // 'diff-empty' | 'teardown'
  let priorEpisodeId = 0;
  let priorEmittedSerial = 0;
  const actionsSeen = [];

  for (let i = 0; i < SIM_HORIZON_TICKS && resolution === null; i += 1) {
    clock += TICK_CADENCE_MS;
    // 'receipt-noise' schedules keep injecting harmless noise each tick pre-convergence to prove
    // it never resolves anything by itself.
    if (faultType === 'receipt-noise' && i < 3) injectFault(world, 'receipt-noise', rngFault);

    // Simulation: this tick's ack reflects what was emitted BEFORE this tick (one-cycle lag);
    // this tick's emission bumps the counter a real divergent report would.
    world.verdict.ackedSerial = priorEmittedSerial;
    world.verdict.emittedSerial += 1;
    priorEmittedSerial = world.verdict.emittedSerial;

    const result = reconciler.tick({
      observed: observedFrom(world.client), actual: actualFrom(world.server),
      // The worst-case simulation -- this connection is ALSO genuinely wedged, on top of
      // whatever grid/seq/phase fault is under test this schedule.
      wedged: true,
      // See the trailing-ack simulation above.
      verdictAck: { lastAckSerial: world.verdict.ackedSerial, lastEmittedSerial: world.verdict.emittedSerial },
    });
    assert.equal(typeof result.action, 'string', 'tick must always return exactly one action string');
    actionsSeen.push(result.action);

    if (episodeOpenedAt === null && result.episodeId > priorEpisodeId) {
      episodeOpenedAt = clock; // the tick episodeId first incremented is when the episode opened
    }
    priorEpisodeId = result.episodeId;

    if (result.action !== 'none') {
      applyEffector(result.action, world, rngFault, failProb);
      if (result.action === 'teardown') {
        resolution = 'teardown';
        resolvedAt = clock;
        break;
      }
    } else if (result.reason === 'diff-empty' && episodeOpenedAt !== null) {
      resolution = 'diff-empty';
      resolvedAt = clock;
      break;
    }
  }

  // A schedule whose diff was NEVER non-empty converges trivially (episode never opens).
  if (episodeOpenedAt === null) {
    return { faultType, converged: true, resolution: 'never-diverged', boundMs: 0 };
  }
  if (resolution === null) {
    return { faultType, converged: false, resolution: 'timed-out', boundMs: Infinity };
  }
  return {
    faultType, converged: (resolvedAt - episodeOpenedAt) <= 60_000, resolution,
    boundMs: resolvedAt - episodeOpenedAt,
  };
}

const SCHEDULE_COUNT = 500;
const BASE_SEED = 0xC0FFEE; // logged below for reproducibility

test(`${SCHEDULE_COUNT} seeded schedules all reach diff-empty or teardown within 60s of episode open (base seed 0x${BASE_SEED.toString(16)})`, () => {
  const failures = [];
  for (let i = 0; i < SCHEDULE_COUNT; i += 1) {
    const seed = BASE_SEED + i;
    const outcome = runSchedule(seed);
    if (!outcome.converged) failures.push({ seed, ...outcome });
  }
  if (failures.length) {
    console.error(`[attachment-reconciler-convergence] ${failures.length}/${SCHEDULE_COUNT} schedules failed to converge:`,
      failures.slice(0, 5));
  }
  assert.equal(failures.length, 0, `all ${SCHEDULE_COUNT} schedules must converge or teardown within 60s`);
});

test('meta-test: a teardown-disabled reconciler MUST fail this exact harness', () => {
  const crippledFactory = (opts) => createAttachmentReconciler({ ...opts, rungBudget: { fence: Infinity, geometry: 3, fastForward: 3, teardown: 0 } });
  let sawFailure = false;
  for (let i = 0; i < SCHEDULE_COUNT && !sawFailure; i += 1) {
    const seed = BASE_SEED + i;
    const outcome = runSchedule(seed, { reconcilerFactory: crippledFactory });
    if (!outcome.converged) sawFailure = true;
  }
  assert.equal(sawFailure, true,
    'disabling the teardown rung must make the harness catch at least one non-convergent schedule');
});

test('tick() always returns a single action object (never an array or multiple dispatches)', () => {
  const reconciler = createAttachmentReconciler({ now: () => 0 });
  const result = reconciler.tick({
    observed: { activationEpoch: 5, activationPhase: 'ready', ackedSeq: 0, viewportCols: 80, viewportRows: 24, measurementId: 1 },
    actual: { recordEpoch: 1, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true },
  });
  assert.equal(Array.isArray(result), false);
  assert.ok('action' in result && 'episodeId' in result && 'rung' in result && 'reason' in result && 'detail' in result);
});

test('a diff below episodeOpenMs never opens an episode or fires a rung', () => {
  let clock = 0;
  const reconciler = createAttachmentReconciler({ now: () => clock, episodeOpenMs: 10_000 });
  const observed = { activationEpoch: 9, activationPhase: 'ready', ackedSeq: 0, viewportCols: 80, viewportRows: 24, measurementId: 1 };
  const actual = { recordEpoch: 1, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true };
  clock = 5000;
  const r1 = reconciler.tick({ observed, actual });
  assert.equal(r1.action, 'none');
  assert.equal(r1.episodeId, 0);
});

test('a receipt-shaped noteDiffEmpty() call closes the episode and resets rungAttempts', () => {
  let clock = 0;
  const reconciler = createAttachmentReconciler({ now: () => clock, episodeOpenMs: 1000, rungCooldownMs: 0 });
  const observed = { activationEpoch: 9, activationPhase: 'ready', ackedSeq: 0, viewportCols: 80, viewportRows: 24, measurementId: 1 };
  const actual = { recordEpoch: 1, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true };
  clock = 2000; reconciler.tick({ observed, actual });
  clock = 3000; const opened = reconciler.tick({ observed, actual });
  assert.ok(opened.episodeId >= 1);
  reconciler.noteDiffEmpty();
  assert.deepEqual(reconciler.state().rungAttempts, { fence: 0, geometry: 0, fastForward: 0, teardown: 0 });
});

// The core reconciler's own 'input-locked' synthetic
// field, independent of the wiring layer that computes the divergence predicate.
test("observed.inputLockedWithoutDivergence alone is a non-empty diff, opens an episode, and routes to fast-forward reason 'input-locked'", () => {
  let clock = 0;
  const reconciler = createAttachmentReconciler({ now: () => clock, episodeOpenMs: 1000, rungCooldownMs: 0 });
  const observed = {
    activationEpoch: 5, activationPhase: 'ready', ackedSeq: 0, viewportCols: 80, viewportRows: 24, measurementId: 1,
    inputLockedWithoutDivergence: true,
  };
  const actual = { recordEpoch: 5, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true };
  clock = 0; const first = reconciler.tick({ observed, actual });
  assert.equal(first.action, 'none', 'below episodeOpenMs');
  clock = 1500; const opened = reconciler.tick({ observed, actual });
  assert.equal(opened.action, 'fast-forward');
  assert.equal(opened.reason, 'input-locked');
});

test('inputLockedWithoutDivergence false, with no other divergence, is a genuinely empty diff', () => {
  const reconciler = createAttachmentReconciler({ now: () => 0 });
  const observed = {
    activationEpoch: 5, activationPhase: 'ready', ackedSeq: 0, viewportCols: 80, viewportRows: 24, measurementId: 1,
    inputLockedWithoutDivergence: false,
  };
  const actual = { recordEpoch: 5, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true };
  const result = reconciler.tick({ observed, actual });
  assert.equal(result.action, 'none');
  assert.equal(result.reason, 'diff-empty');
});

// The registry record `_recordTerminalActivationEpoch` (server.js:44744)
// was deleted by the runtime reset; the reconciler-facing `actual.recordEpoch` becomes `null`
// (buildReconcilerInputs) rather than the misleading placeholder `0`. A `null` recordEpoch is
// NOT a comparable fact -- it must never contribute an 'epoch' diff field nor arm rung 1
// (fence-epoch), which otherwise fires forever for every rendered client (the client's
// `activationEpoch` was actually a state-sync frame sequence number, always > 0 once any frame
// has rendered, so `activationEpoch > 0` was permanently true against the placeholder).
test('recordEpoch null (no registry record) with no other divergence never opens an episode or fires fence-epoch', () => {
  let clock = 0;
  const reconciler = createAttachmentReconciler({ now: () => clock, episodeOpenMs: 1000, rungCooldownMs: 0 });
  const observed = { activationEpoch: 500, activationPhase: 'ready', ackedSeq: 0, viewportCols: 80, viewportRows: 24, measurementId: 1 };
  const actual = { recordEpoch: null, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true };
  clock = 0; reconciler.tick({ observed, actual });
  clock = 1500;
  const result = reconciler.tick({ observed, actual });
  assert.equal(result.action, 'none');
  assert.equal(result.reason, 'diff-empty');
  assert.equal(result.episodeId, 0, 'no episode should ever open for an unknown-truth epoch');
});

test('recordEpoch null (no registry record) plus a real geometry divergence fires converge-geometry, not fence-epoch', () => {
  let clock = 0;
  const reconciler = createAttachmentReconciler({ now: () => clock, episodeOpenMs: 1000, rungCooldownMs: 0 });
  const observed = { activationEpoch: 500, activationPhase: 'ready', ackedSeq: 0, viewportCols: 120, viewportRows: 40, measurementId: 1 };
  const actual = { recordEpoch: null, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true };
  clock = 0; reconciler.tick({ observed, actual });
  clock = 1500;
  const result = reconciler.tick({ observed, actual });
  assert.equal(result.action, 'converge-geometry', 'rung 1 must not pre-empt rung 2 when the epoch truth is unknown');
});

test('recordEpoch present (a real registry record) still fires fence-epoch when the client is ahead (unchanged)', () => {
  let clock = 0;
  const reconciler = createAttachmentReconciler({ now: () => clock, episodeOpenMs: 1000, rungCooldownMs: 0 });
  const observed = { activationEpoch: 5, activationPhase: 'ready', ackedSeq: 0, viewportCols: 80, viewportRows: 24, measurementId: 1 };
  const actual = { recordEpoch: 3, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true };
  clock = 0; reconciler.tick({ observed, actual });
  clock = 1500;
  const result = reconciler.tick({ observed, actual });
  assert.equal(result.action, 'fence-epoch');
});

// The same class of defect, second field. `buildReconcilerInputs`
// fed the reconciler a placeholder `recordPhase: ''` for a deleted registry record
// (server.js:44744 `const record = null`), while the client always reports the constant label
// `activationPhase: 'state-sync'` (runtime-13.js ~1134). '' !== 'state-sync' is permanently
// true, so every reporting client carried a permanent 'phase' divergence and rung 2 fired
// 'phase-split-brain' forever. A `null` recordPhase (mirroring the `null` recordEpoch) is NOT
// a comparable fact and must never contribute a 'phase' diff field.
test('recordPhase null (no registry record) with no other divergence never opens an episode or fires phase-split-brain', () => {
  let clock = 0;
  const reconciler = createAttachmentReconciler({ now: () => clock, episodeOpenMs: 1000, rungCooldownMs: 0 });
  const observed = { activationEpoch: 500, activationPhase: 'state-sync', ackedSeq: 0, viewportCols: 80, viewportRows: 24, measurementId: 1 };
  const actual = { recordEpoch: null, recordPhase: null, mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true };
  clock = 0; reconciler.tick({ observed, actual });
  clock = 1500;
  const result = reconciler.tick({ observed, actual });
  assert.equal(result.action, 'none');
  assert.equal(result.reason, 'diff-empty');
  assert.equal(result.episodeId, 0, 'no episode should ever open for an unknown-truth phase');
});

test('recordPhase null (no registry record) plus a real geometry divergence fires converge-geometry, not phase-split-brain', () => {
  let clock = 0;
  const reconciler = createAttachmentReconciler({ now: () => clock, episodeOpenMs: 1000, rungCooldownMs: 0 });
  const observed = { activationEpoch: 500, activationPhase: 'state-sync', ackedSeq: 0, viewportCols: 120, viewportRows: 40, measurementId: 1 };
  const actual = { recordEpoch: null, recordPhase: null, mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true };
  clock = 0; reconciler.tick({ observed, actual });
  clock = 1500;
  const result = reconciler.tick({ observed, actual });
  assert.equal(result.action, 'converge-geometry', 'rung 2 must fire on the real geometry diff; rung 3 must not pre-empt it with a manufactured phase-split-brain');
  assert.equal(result.reason, 'grid-divergence');
});

test('recordPhase present (a real registry record) still flags a phase divergence when it disagrees with the client (unchanged)', () => {
  let clock = 0;
  const reconciler = createAttachmentReconciler({ now: () => clock, episodeOpenMs: 1000, rungCooldownMs: 0 });
  const observed = { activationEpoch: 5, activationPhase: 'state-sync', ackedSeq: 0, viewportCols: 80, viewportRows: 24, measurementId: 1 };
  const actual = { recordEpoch: 5, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 0, leaseMeasurementId: 1, leaseOwnerMatches: true };
  clock = 0; reconciler.tick({ observed, actual });
  clock = 1500;
  const result = reconciler.tick({ observed, actual });
  assert.equal(result.action, 'fast-forward');
  assert.equal(result.reason, 'phase-split-brain');
});

// A session with no worker seq
// report has `ackedSeq`/`deliveredSeq: null` (lib/attachment-reconciler-wiring.js's
// buildReconcilerInputs, when getLedgerRow finds no row at all) -- an unknown truth is not a
// divergence, same rule as the null recordEpoch/recordPhase above. This must produce
// NO seq-lag rung, even though the exact same numeric gap (with real ackedSeq/deliveredSeq
// values) fires 'fast-forward'/'seq-stalled' below.
test('a real seq backlog fires fast-forward/seq-stalled (control case)', () => {
  let clock = 0;
  const reconciler = createAttachmentReconciler({ now: () => clock, episodeOpenMs: 1000, rungCooldownMs: 0 });
  const observed = { activationEpoch: 5, activationPhase: 'ready', ackedSeq: 3, viewportCols: 80, viewportRows: 24, measurementId: 1 };
  const actual = { recordEpoch: 5, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 40, leaseMeasurementId: 1, leaseOwnerMatches: true };
  clock = 0; reconciler.tick({ observed, actual });
  clock = 1500;
  const result = reconciler.tick({ observed, actual });
  assert.equal(result.action, 'fast-forward');
  assert.equal(result.reason, 'seq-stalled');
  assert.equal(result.detail.seqLag, 37);
});

test('no worker seq report (ackedSeq/deliveredSeq null) never fires a seq-lag rung, even with every other field agreeing', () => {
  let clock = 0;
  const reconciler = createAttachmentReconciler({ now: () => clock, episodeOpenMs: 1000, rungCooldownMs: 0 });
  const observed = { activationEpoch: 5, activationPhase: 'ready', ackedSeq: null, viewportCols: 80, viewportRows: 24, measurementId: 1 };
  const actual = { recordEpoch: 5, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: null, leaseMeasurementId: 1, leaseOwnerMatches: true };
  clock = 0; const first = reconciler.tick({ observed, actual });
  assert.equal(first.action, 'none', 'no other divergence + unknown seq facts = a genuinely empty diff');
  clock = 5000;
  const later = reconciler.tick({ observed, actual });
  assert.equal(later.action, 'none', 'still no rung, no matter how long this persists');
  assert.equal(later.episodeId, 0, 'an all-unknown/agreeing diff must never even open an episode');
});
