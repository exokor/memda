'use strict';

// The hub's
// HOST-SUSPENSION GRACE for the machine probe walk.
//
// The hub's own sleep is not the box's silence. Silence is measured from
// `max(lastSeenAt, lastResumeAt())`, so a first miss immediately after a wake keeps the
// health the box had, and the 60 s `unreachable` rule is measured from the RESUME.
// A sweep that STARTED before the resume ran across the suspension: it writes nothing at
// all (no probe row, no ledger row, no miss count) and says so (`discarded:'suspended'`).
// With no resume ever seen, the walk is byte-for-byte what it was: `max(lastSeenAt, 0)` is
// `lastSeenAt`.
//
// No wall clock and no real sleep anywhere: the clock is injected (`deps.now`) and so is the resume
// stamp (`deps.lastResumeAt`), which makes every case below CAUSAL — a number in, a verdict out —
// rather than a duration bound (tools/test-timing-lint.js TM-2 forbids the latter in tests/, and a
// measured duration is a load verdict anyway).
//
// @test-inputs: ../lib/machine-registry.js ../lib/machine-health-grace.js ../lib/host-suspend-watch.js ../lib/machine-registry/ ../lib/hosted-sync-worker.js ../lib/hosted-sync-worker/

const test = require('node:test');
const assert = require('node:assert/strict');

const registry = require('../lib/machine-registry');
const grace = require('../lib/machine-health-grace');

const T0 = 1_700_000_000_000;
const MANIFEST_PATH = '/api/sync/manifest';

// --- fakes ---------------------------------------------------------------------------------------

/** In-memory stand-in for db.js's machine owner functions (writes go through dispatchOwnerMutation). */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  const calls = [];
  return {
    rows,
    calls,
    /** Every WRITE this sweep performed — the "writes nothing" witness.*/
    writes() {
      return calls.filter((call) => call.action === 'recordMachineProbe' || call.action === 'upsertMachineRow');
    },
    listMachineRows() {
      return [...rows.values()].map((row) => ({ ...row }));
    },
    upsertMachineRow(row) {
      calls.push({ action: 'upsertMachineRow', instanceId: row.instanceId });
      rows.set(row.instanceId, { ...(rows.get(row.instanceId) || {}), ...row, enabled: Number(row.enabled ?? 1) ? 1 : 0 });
      return 1;
    },
    recordMachineProbe(instanceId, patch) {
      calls.push({ action: 'recordMachineProbe', instanceId });
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
      });
      return 1;
    },
  };
}

function machineRow(overrides = {}) {
  return {
    instanceId: 'box-1', displayName: 'box', url: 'http://box-1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0, ...overrides,
  };
}

/**
 * The box-side fetch double. `spec.down` names boxes whose manifest read throws (an unreachable
 * box); every other path answers 404, which every post-probe reader already treats as "no news"
 * so a SUCCESSFUL probe case stays a one-box question. Every call suspends once, like a real
 * network read.
 */
function probeFetch(spec = {}) {
  const down = new Set(spec.down || []);
  const calls = [];
  const impl = async (url) => {
    const { hostname, pathname } = new URL(url);
    calls.push({ boxId: hostname, pathname });
    await Promise.resolve(); // mid-read from here on, exactly like a network probe
    if (pathname === MANIFEST_PATH) {
      if (down.has(hostname)) throw new Error('ECONNREFUSED');
      return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: hostname } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  impl.calls = calls;
  return impl;
}

/** A probe sweep with an injected hub clock, an injected resume stamp, and a recorded ledger. */
async function sweep(spec = {}) {
  const db = spec.db || createFakeDb(spec.seed || [machineRow()]);
  const fetchImpl = spec.fetchImpl || probeFetch(spec); // a case may drive its own dial (1/2)
  const ledger = spec.ledger || [];
  const result = await registry.probeMachinesOnce(
    { fetchImpl },
    {
      db,
      now: spec.now || (() => T0),
      lastResumeAt: spec.lastResumeAt || (() => 0),
      healthTransitions: { append: (row) => ledger.push(row) },
      awayPathProxyExists: false, // never touch the real away-path proxy script
      ...spec.deps,
    },
  );
  return { result, db, fetch: fetchImpl, ledger };
}

test.beforeEach(() => registry._resetMachineRegistryStateForTests());

// --- the hub's sleep is not the box's silence -------------------------------------------------

test('a first miss right after a wake keeps the health; the second miss reads unknown', async () => {
  const resumedAt = T0 + 600_000; // the host was asleep from T0 until here
  const db = createFakeDb([machineRow({ lastSeenAt: T0, health: 'reachable' })]);
  const ledger = [];

  // The box has been silent since T0 — but the hub was ASLEEP for 600 s of that window, and only the
  // 1 s it was actually awake counts. First miss: keep the previous health, write nothing at all.
  const first = await sweep({ db, ledger, down: ['box-1'], now: () => resumedAt + 1_000, lastResumeAt: () => resumedAt });
  assert.equal(first.result.ok, true);
  assert.equal(first.result.reachable, 1, 'the box is still counted under the health it kept');
  assert.equal(first.result.unknown, 0);
  assert.equal(db.rows.get('box-1').health, 'reachable', 'the 600 s the hub slept are not silence it observed');
  assert.deepEqual(db.writes(), [], 'a first miss inside the grace window writes NOTHING (no sample row)');
  assert.deepEqual(ledger, [], 'and appends no ledger row');

  // Second miss 15 s after the resume (still inside the 60 s window): now the walk has observed two
  // consecutive misses, which is `unknown` — Unknown != Dead, not Unreachable.
  const second = await sweep({ db, ledger, down: ['box-1'], now: () => resumedAt + 16_000, lastResumeAt: () => resumedAt });
  assert.equal(second.result.unknown, 1);
  assert.equal(db.rows.get('box-1').health, 'unknown', 'the second observed miss is when the verdict moves');
  assert.deepEqual(
    ledger.map((row) => [row.from, row.to, row.cause]),
    [['reachable', 'unknown', 'probe']],
    'exactly one ledger row: the real verdict change',
  );
});

test('the 60 s unreachable rule is measured from the RESUME, not from the last seen-at', async () => {
  const resumedAt = T0 + 600_000;
  const db = createFakeDb([machineRow({ lastSeenAt: T0, health: 'reachable' })]);
  const ledger = [];

  // Resume + 60 s of OBSERVED silence: that is the pre-change rule's threshold, reached from the wake.
  const { result } = await sweep({
    db, ledger, down: ['box-1'],
    now: () => resumedAt + registry.UNREACHABLE_AFTER_MS,
    lastResumeAt: () => resumedAt,
  });

  assert.equal(result.unreachable, 1);
  assert.equal(db.rows.get('box-1').health, 'unreachable');
  assert.deepEqual(ledger.map((row) => [row.from, row.to]), [['reachable', 'unreachable']]);
});

// --- a sweep that ran across the suspension writes nothing -------------------------------------

const DISCARDED_RESULT = {
  ok: true,
  discarded: 'suspended',
  probed: 0,
  reachable: 0,
  unknown: 0,
  unreachable: 0,
  unhealthy: 0,
  restarting: 0,
  hubNetworkSuspect: false,
  results: [],
};

/**
 * Every return now also carries the
 * sweep's own VERDICT. A discarded sweep names branch C — `verdict:'discarded'`, stamped with the
 * sweep's START (`at`, never the resume) — alongside the counts its scope admitted. The counts are an
 * OBSERVATION the walk made before throwing the sweep away, so they survive it; the discard itself
 * still writes nothing (asserted separately below).
 */
function assertDiscardedSweep(sweep, { elapsedMs = 0, enabled = 1, scoped = 1 } = {}) {
  assert.deepEqual(sweep, {
    verdict: 'discarded',
    at: T0,
    elapsedMs,
    enabled,
    scoped,
    probed: 0,
    discardedProbes: 0,
    error: '',
  }, 'the sweep names itself and the counts it observed');
}

test('a sweep that STARTED before the resume writes nothing — failed probes included', async () => {
  const db = createFakeDb([machineRow({ lastSeenAt: T0, health: 'reachable' })]);
  const ledger = [];
  const startedAt = T0; // the sweep's start stamp, captured before its fan-out
  const resumedAt = T0 + 5_000; // the host woke while those probes were in flight

  const { result, fetch } = await sweep({
    db, ledger, down: ['box-1'], now: () => startedAt, lastResumeAt: () => resumedAt,
  });

  const { sweep: verdict, ...rest } = result;
  assert.deepEqual(rest, DISCARDED_RESULT, 'the verdict says why, and claims nothing it did not observe');
  assertDiscardedSweep(verdict);
  assert.deepEqual(db.writes(), [], 'no probe row');
  assert.deepEqual(ledger, [], 'no ledger row — a fabricated verdict would be worse than none');
  assert.deepEqual(fetch.calls.map((call) => call.pathname), [MANIFEST_PATH], 'the aborted probe at least dialled the box');

  // Requires the discard to leave the MISS COUNT alone too: the next sweep (started after the
  // resume) is therefore still a FIRST miss and keeps the health.
  const next = await sweep({ db, ledger, down: ['box-1'], now: () => resumedAt + 1_000, lastResumeAt: () => resumedAt });
  assert.equal(next.result.reachable, 1, 'the discarded sweep counted no miss');
  assert.deepEqual(db.writes(), []);
  assert.equal(db.rows.get('box-1').health, 'reachable');
});

test('a sweep that STARTED before the resume writes nothing — successful probes included', async () => {
  const db = createFakeDb([machineRow({ lastSeenAt: T0, health: 'reachable' })]);
  const ledger = [];

  const { result, fetch } = await sweep({
    db, ledger, now: () => T0, lastResumeAt: () => T0 + 5_000,
  });

  const { sweep: verdict, ...rest } = result;
  assert.deepEqual(rest, DISCARDED_RESULT);
  assertDiscardedSweep(verdict);
  assert.deepEqual(db.writes(), [], 'not even a success sample: this sweep cannot say when it happened');
  assert.deepEqual(ledger, []);
  assert.deepEqual(fetch.calls.map((call) => call.pathname), [MANIFEST_PATH], 'the post-probe chain is never walked');
});

test('a probe that takes 13 s does not void the sweep — duration is not evidence of a suspend', async () => {
  // The live fault: a probe dials a row's urls sequentially, so ONE dark box stretched
  // every sweep to ~13 s (timeoutMs 3 s + SUSPEND_GAP_MS 10 s). The old duration branch assumed "no
  // probe can outlive its timeout" and discarded the WHOLE sweep — every machine row froze for hours
  // (`verdict:'discarded', elapsedMs:13005, probed:0`) with no resume ever logged. A duration is not
  // evidence of a suspension; only the detector's resume stamp is, and the walk asks for it per probe.
  const db = createFakeDb([
    machineRow({ instanceId: 'box-1', url: 'http://box-1:3556' }),
    machineRow({ instanceId: 'box-2', url: 'http://box-2:3556' }),
    machineRow({ instanceId: 'box-3', url: 'http://box-3:3556' }),
    // A box the hub has never seen answer: its own miss rules decide its verdict (1 miss is not yet
    // the 2 that read `unknown`, and there is no measured silence to age).
    machineRow({ instanceId: 'slow', url: 'http://slow:3556', health: 'unknown', lastSeenAt: 0 }),
  ]);
  const ledger = [];
  const calls = [];
  const state = { clock: T0 };
  // The slow box's MANIFEST dial burns 13 s of hub time before it refuses; the other three answer.
  const fetchImpl = async (url) => {
    const { hostname, pathname } = new URL(url);
    calls.push({ boxId: hostname, pathname });
    if (pathname === MANIFEST_PATH && hostname === 'slow') state.clock += 13_000;
    await Promise.resolve(); // mid-read from here on, exactly like a network probe
    if (pathname === MANIFEST_PATH) {
      if (hostname === 'slow') throw new Error('ECONNREFUSED');
      return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: hostname } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const { result } = await sweep({
    db, ledger, fetchImpl, now: () => state.clock, lastResumeAt: () => 0, // no resume: the hub was AWAKE
  });

  assert.equal(result.sweep.verdict, 'probed', 'a long sweep with no resume is a real observation');
  assert.equal(result.sweep.probed, 4, 'all four rows get their walk — one slow probe voids none');
  assert.equal(result.sweep.discardedProbes, 0, 'no probe started before a resume, so none is dropped');
  assert.equal(result.sweep.elapsedMs, 13_000, 'the sweep really did take 13 s');
  assert.equal(result.reachable, 3, 'the three boxes that answered read reachable');
  assert.equal(result.unknown, 1, 'the slow box is walked by its OWN miss rules (1 miss, no silence)');
  assert.equal(db.rows.get('slow').health, 'unknown');
  assert.deepEqual(ledger, [], 'no fabricated verdict change');
});

test('a sweep that started AFTER the resume is not discarded', async () => {
  const db = createFakeDb([machineRow({ lastSeenAt: T0, health: 'reachable' })]);
  const ledger = [];

  const { result } = await sweep({
    db, ledger, down: ['box-1'], now: () => T0 + 6_000, lastResumeAt: () => T0 + 5_000,
  });

  assert.equal(result.discarded, undefined, 'the sweep post-dates the resume: its observations are its own');
  assert.equal(result.probed, 1);
  assert.equal(db.rows.get('box-1').health, 'reachable', 'first miss after the wake');
});

test('a resume between two probes drops only the probe that started before it', async () => {
  // Per-target isolation: the sweep is not atomic evidence. Probe A began, then the hub woke
  // while A was in flight, then probe B began. A's observation is worthless (the hub was not running
  // when A measured) and B's is not — so only A is dropped; B's row is walked and written.
  const db = createFakeDb([
    machineRow({ instanceId: 'box-a', url: 'http://box-a:3556' }),
    machineRow({ instanceId: 'box-b', url: 'http://box-b:3556' }),
  ]);
  const ledger = [];
  const state = { clock: T0, resumeAt: 0, dialled: 0 };
  const fetchImpl = async (url) => {
    const { hostname, pathname } = new URL(url);
    // The FIRST manifest dial belongs to probe A: the wake lands while it is in flight, and probe B
    // starts 5 s later — its own start stamp is therefore above the resume.
    if (pathname === MANIFEST_PATH && state.dialled++ === 0) {
      state.clock += 5_000;
      state.resumeAt = state.clock - 3_000;
    }
    await Promise.resolve();
    if (pathname === MANIFEST_PATH) return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: hostname } }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const { result } = await sweep({
    db, ledger, fetchImpl, now: () => state.clock, lastResumeAt: () => state.resumeAt,
  });

  assert.equal(result.sweep.verdict, 'probed', 'one survivor is enough to keep the sweep');
  assert.equal(result.sweep.discardedProbes, 1, 'exactly the probe that started before the resume');
  assert.equal(result.sweep.probed, 1, 'only the post-resume probe reached the walk');
  assert.equal(result.discarded, undefined);
  assert.equal(db.rows.get('box-b').health, 'reachable');
  assert.deepEqual(db.writes().map((write) => write.instanceId), ['box-b'], 'B is written; A is not');
  assert.deepEqual(ledger, [], 'neither probe changed a verdict');
});

// --- with no resume ever, the walk is exactly what it was ---------------------------------------

test('with no resume the walk is byte-for-byte the pre-change one', async () => {
  // The expression itself: `max(lastSeenAt, 0)` is `lastSeenAt`, so a hub that never slept measures
  // exactly the old `now - lastSeenAt`.
  assert.equal(grace.effectiveSilentMs({ lastSeenAt: T0 }, T0 + 61_000, { lastResumeAt: () => 0 }), 61_000);

  const db = createFakeDb([machineRow({ lastSeenAt: T0, health: 'reachable' })]);
  const ledger = [];
  const { result } = await sweep({ db, ledger, down: ['box-1'], now: () => T0 + 61_000, lastResumeAt: () => 0 });

  assert.equal(result.unreachable, 1, '61 s of silence with no resume is still unreachable');
  assert.deepEqual(ledger.map((row) => [row.from, row.to]), [['reachable', 'unreachable']]);

  // Loses nothing for a machine that HAS answered (above), but changes the
  // never-seen case on purpose: a row with no recorded success has no measurable silence at all, so
  // the MISS COUNT is the only evidence the hub has. Two consecutive failed attempts are an observed
  // failure, and the row must stop sitting at `unknown` for ever, invisible on the phone.
  const unseen = createFakeDb([machineRow({ lastSeenAt: 0, health: 'unknown' })]);
  const unseenLedger = [];
  const now = () => T0 + 61_000;
  await sweep({ db: unseen, ledger: unseenLedger, down: ['box-1'], now, lastResumeAt: () => 0 });
  await sweep({ db: unseen, ledger: unseenLedger, down: ['box-1'], now, lastResumeAt: () => 0 });
  assert.equal(unseen.rows.get('box-1').health, 'unreachable', 'never seen + 2 failed attempts ⇒ unreachable');
  assert.equal(unseenLedger.length, 1, 'the verdict moved from unknown to unreachable');
});

// --- the wiring: a resume clears the miss streak --------------------------------------------------------

test('(wiring): a resume clears the miss streak, so the next miss is a FIRST miss', async () => {
  // The clear is a module-load subscription of the process-wide detector (lib/host-suspend-watch.js),
  // whose production trigger is a real host sleep. Loading a FRESH copy of the registry against a
  // stand-in grace module that hands the subscription back is the deterministic way to drive exactly
  // that wiring — no clock, no sleep, and the first copy of the registry (and its subscription) is
  // left untouched.
  const gracePath = require.resolve('../lib/machine-health-grace');
  const registryPath = require.resolve('../lib/machine-registry');
  const originalGrace = require.cache[gracePath];
  let clearMisses = null;
  let scoped = null;
  try {
    require.cache[gracePath] = {
      id: gracePath,
      filename: gracePath,
      loaded: true,
      exports: { ...grace, onResumeClearMisses: (clear) => { clearMisses = clear; return () => {}; } },
    };
    delete require.cache[registryPath];
    // A LITERAL specifier on purpose: this re-runs the module against the stubbed grace above, and
    // tools/dynamic-require-lint.js requires a computed specifier to be declared in
    // tests/dynamic-requires.json first (that file is not this test's to edit).
    scoped = require('../lib/machine-registry');
    assert.equal(typeof clearMisses, 'function', 'the registry subscribes at module load');
  } finally {
    delete require.cache[registryPath];
    require.cache[gracePath] = originalGrace;
  }

  const resume = T0 + 600_000;
  // The box answered 1 s before the wake, so every sweep below is inside the 60 s window: the ONLY
  // thing deciding the verdict is the miss count (which is what the wiring under test owns).
  const db = createFakeDb([machineRow({ lastSeenAt: resume - 1_000, health: 'reachable' })]);
  const ledger = [];
  const run = (at) => scoped.probeMachinesOnce(
    { fetchImpl: probeFetch({ down: ['box-1'] }) },
    { db, now: () => at, healthTransitions: { append: (row) => ledger.push(row) }, awayPathProxyExists: false },
  );

  try {
    await run(resume + 1_000); // miss 1: keeps `reachable`, streak = 1
    clearMisses(); // the wake forgets it — this cannot be reached without the module-load wiring
    await run(resume + 2_000); // ... so this is miss 1 again
    assert.equal(db.rows.get('box-1').health, 'reachable', 'the miss the hub slept through was never observed');
    assert.deepEqual(ledger, [], 'and no verdict change is written');

    await run(resume + 3_000); // the control: the walk DOES escalate on consecutive misses
    assert.equal(db.rows.get('box-1').health, 'unknown', 'two consecutive observed misses still read unknown');
    assert.deepEqual(ledger.map((row) => [row.from, row.to]), [['reachable', 'unknown']]);
  } finally {
    scoped._resetMachineRegistryStateForTests();
  }
});

/* ------------------------------------------------------------------------------------------------
 *
 * An EMPTY SWEEP SCOPE is its own alarm — the same probe walk (registry + grace fakes, an
 * injected clock and fetch) this file already drives, plus the hosted worker's `recordDiagnostic` pass-through.
 * ---------------------------------------------------------------------------------------------- */

// An EMPTY SWEEP SCOPE is its own alarm.
//
// The incident: the hub's probe sweep ran every 15 s and probed zero machines because its admitted-
// target scope was `[]`, so no probe failure could ever name the fault — the boxes read "Online · seen
// 1h ago" while their CPU/MEM went blank. (Prometheus's `prometheus_sd_discovered_targets == 0`):
// an empty discovery must alarm by itself. It makes the sweep record `enabled`/`scoped` on every
// verdict and leave ONE rate-limited `machine-sweep-scope-empty` diagnostic, and keeps the sweep
// probing NOTHING on an empty scope — the alarm is a report, never a fallback probe of every enabled row.
//
// No wall clock here: an injected `now` drives every stamp, and the counting fetchImpl is the witness
// that no box was dialled. The diagnostic sink is a recorder: the registry reports through
// `deps.recordDiagnostic`, exactly the seam lib/hosted-sync-worker.js threads from the worker options
// (proved end-to-end below by starting the REAL worker with an empty session scope).
//
// @test-inputs: ../lib/machine-registry.js ../lib/machine-health-grace.js ../lib/hosted-sync-worker.js
const fs = require('node:fs');
const path = require('node:path');

const { startHostedSyncWorker } = require('../lib/hosted-sync-worker');

// --- fakes -------------------------------------------------------------------------------------
// The DB/deps fixture follows tests/machine-registry-sweep-concurrency.test.js: an in-memory stand-in
// for db.js's machines owner functions, which the write path reaches through dispatchOwnerMutation.

/** In-memory stand-in for db.js's machines owner functions. */
function createScopeEmptyDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  const calls = [];
  return {
    rows,
    calls,
    listMachineRows() {
      return [...rows.values()].map((row) => ({ ...row }));
    },
    upsertMachineRow(row) {
      calls.push({ action: 'upsertMachineRow', instanceId: row.instanceId });
      const previous = rows.get(row.instanceId) || { health: 'unknown', healthDetail: '', lastSeenAt: 0 };
      rows.set(row.instanceId, { ...previous, ...row, enabled: Number(row.enabled ?? 1) ? 1 : 0 });
      return 1;
    },
    recordMachineProbe(instanceId, patch) {
      calls.push({ action: 'recordMachineProbe', instanceId });
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
      });
      return 1;
    },
    deleteMachineRow(instanceId) {
      calls.push({ action: 'deleteMachineRow', instanceId });
      return rows.delete(instanceId) ? 1 : 0;
    },
    replaceRosterMachines() {
      calls.push({ action: 'replaceRosterMachines' });
      return { upserted: 0, deleted: 0 };
    },
  };
}

function scopeMachineRow(overrides = {}) {
  return {
    instanceId: 'box-1', displayName: 'box', url: 'http://box-1:3556', memdaUrl: '',
    enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: 0, ...overrides,
  };
}

/** One seeded row per id, each dialled at its OWN host (the identity check pins the manifest id). */
function seededRows(ids) {
  return ids.map((instanceId) => scopeMachineRow({ instanceId, url: `http://${instanceId}:3556` }));
}

/**
 * The box-side fetch double, and the ZERO-FETCH witness. A manifest probe answers for the dialled host
 * (so a NON-empty scope really probes); every other route is a 404, which the post-probe chain already
 * tolerates. `impl.calls` is the full dial log — an empty scope must leave it empty.
 */
function countingFetch() {
  const calls = [];
  const impl = async (url) => {
    const { hostname, pathname } = new URL(url);
    calls.push({ boxId: hostname, pathname });
    await Promise.resolve(); // a real suspension: a network read, not a synchronous collapse
    if (pathname === MANIFEST_PATH) {
      return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: hostname } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  impl.calls = calls;
  impl.manifestBoxes = () => calls.filter((call) => call.pathname === MANIFEST_PATH).map((call) => call.boxId);
  return impl;
}

/** The diagnostic sink: every (event, details) the registry reports, in order. */
function recorder() {
  const calls = [];
  const fn = (event, details) => calls.push({ event, details });
  fn.calls = calls;
  return fn;
}

/** One sweep's deps, with the fixed hub clock (never a real timer) and no pool (no roster work). */
function sweepDeps({ db, now, recordDiagnostic, ambientTargetIds }) {
  return {
    db,
    now: () => now,
    awayPathProxyExists: false, // never touch the home dir on the away-path read
    machinePool: { hasPool: () => false }, // not a pool member: no rotation/roster dial
    // No resume on this fixed clock: the process-wide suspend-watch stamp is real wall time, so a
    // sibling file in the same bundle that records a resume would make every T0 sweep look like it
    // spanned a suspension and discard it (probed: 0).
    lastResumeAt: () => 0,
    ...(recordDiagnostic ? { recordDiagnostic } : {}),
    ...(ambientTargetIds ? { ambientTargetIds } : {}),
  };
}

test.beforeEach(() => registry._resetMachineRegistryStateForTests());

// --- an empty scope probes nothing, and names itself once per 10 min ---------------------

test('an empty scope probes ZERO boxes and reports `machine-sweep-scope-empty` once, then not again for 10 min', async () => {
  const db = createScopeEmptyDb(seededRows(['box-1', 'box-2']));
  const fetchImpl = countingFetch();
  const diagnostic = recorder();
  const deps = (now) => sweepDeps({ db, now, recordDiagnostic: diagnostic, ambientTargetIds: () => [] });

  const first = await registry.probeMachinesOnce({ fetchImpl }, deps(T0));
  assert.equal(first.ok, true);
  assert.equal(first.probed, 0, 'an empty scope probes nothing');
  assert.equal(first.results.length, 0);
  assert.equal(fetchImpl.calls.length, 0, 'the sweep performed ZERO fetches');
  assert.deepEqual(diagnostic.calls, [{ event: 'machine-sweep-scope-empty', details: { enabled: 2 } }]);

  // 15 s later — the production cadence — the scope is still empty, but the sink stays silent.
  const second = await registry.probeMachinesOnce({ fetchImpl }, deps(T0 + 15_000));
  assert.equal(second.probed, 0);
  assert.equal(diagnostic.calls.length, 1, 'a second sweep 15 s later is not a second row');

  // 599_999 ms after the first report is still inside the window; 600_000 is the boundary.
  await registry.probeMachinesOnce({ fetchImpl }, deps(T0 + 599_999));
  assert.equal(diagnostic.calls.length, 1, 'one ms inside the window: still rate-limited');
  const third = await registry.probeMachinesOnce({ fetchImpl }, deps(T0 + 600_000));
  assert.equal(third.probed, 0);
  assert.deepEqual(diagnostic.calls[1], { event: 'machine-sweep-scope-empty', details: { enabled: 2 } });
  assert.equal(diagnostic.calls.length, 2, 'at exactly 600 s the empty scope is reported again');

  assert.equal(fetchImpl.calls.length, 0, 'no sweep ever fell back to dialling the enabled rows');
});

test('with NO enabled rows the alarm stays silent (an empty registry is not a fault)', async () => {
  const db = createScopeEmptyDb([scopeMachineRow({ instanceId: 'box-1', enabled: 0, url: 'http://box-1:3556' })]);
  const fetchImpl = countingFetch();
  const diagnostic = recorder();

  const result = await registry.probeMachinesOnce({ fetchImpl }, sweepDeps({ db, now: T0, recordDiagnostic: diagnostic, ambientTargetIds: () => [] }));

  assert.equal(result.probed, 0);
  assert.equal(diagnostic.calls.length, 0, 'zero enabled rows must not raise the scope alarm');
});

// --- a non-empty scope never alarms, and probes exactly what it admits -------------------

test('a non-empty scope never reports, and every admitted row is probed', async () => {
  const db = createScopeEmptyDb(seededRows(['box-1', 'box-2']));
  const fetchImpl = countingFetch();
  const diagnostic = recorder();

  const result = await registry.probeMachinesOnce({ fetchImpl }, sweepDeps({
    db, now: T0, recordDiagnostic: diagnostic, ambientTargetIds: () => ['box-1', 'box-2'],
  }));

  assert.equal(result.probed, 2, 'both admitted rows were probed');
  assert.equal(diagnostic.calls.length, 0, 'a sweep with work to do never raises the alarm');
});

test('a scope that admits only SOME enabled rows probes exactly those rows, and still no alarm', async () => {
  const db = createScopeEmptyDb(seededRows(['box-1', 'box-2']));
  const fetchImpl = countingFetch();
  const diagnostic = recorder();

  const result = await registry.probeMachinesOnce({ fetchImpl }, sweepDeps({
    db, now: T0, recordDiagnostic: diagnostic, ambientTargetIds: () => ['box-2'],
  }));

  assert.equal(result.probed, 1, 'only the admitted row was dialled');
  assert.deepEqual(fetchImpl.manifestBoxes(), ['box-2']);
  assert.equal(diagnostic.calls.length, 0, 'enabled > 0 and scoped > 0 is not the empty-scope fault');
});

// --- an OMITTED selector keeps the direct-diagnostic contract ----------------------------

test('an omitted selector probes EVERY enabled row (scopedIds === null) and never alarms', async () => {
  const db = createScopeEmptyDb(seededRows(['box-1', 'box-2']));
  const fetchImpl = countingFetch();
  const diagnostic = recorder();

  const result = await registry.probeMachinesOnce({ fetchImpl }, sweepDeps({ db, now: T0, recordDiagnostic: diagnostic }));

  assert.equal(result.probed, 2);
  assert.deepEqual(fetchImpl.manifestBoxes().sort(), ['box-1', 'box-2'], 'omission is the caller demanding all enabled rows');
  assert.equal(diagnostic.calls.length, 0);
});

test('a caller that injects NO recordDiagnostic still sweeps, and the empty scope cannot throw', async () => {
  const db = createScopeEmptyDb(seededRows(['box-1']));
  const fetchImpl = countingFetch();

  const result = await registry.probeMachinesOnce({ fetchImpl }, {
    db, now: () => T0, awayPathProxyExists: false, machinePool: { hasPool: () => false }, ambientTargetIds: () => [],
  });

  assert.equal(result.probed, 0);
  assert.equal(fetchImpl.calls.length, 0);
});

// --- (source pin): `_lastSweep` really carries enabled/scoped on BOTH paths ---------------
//
// `_lastSweep` is module state and lib/machine-registry.js's export surface is FROZEN — every key is
// a documented one (tests-integration/machine-registry.test.js: "no test-only deps"), so a unit test
// may not add a reader for it. its write contract is pinned at the SOURCE instead, the mechanism
// tools/source-pin-lint.js exists for: both write sites, and the alarm being handed the same two counts.
// The behaviour that rides them (0 fetches, the 10-minute rate limit, the silent non-empty scope) is
// covered by the cases above.

test('(pin): _lastSweep records enabled/scoped on the empty path AND on the probed path', () => {
  const src = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'machine-registry.js')));
  assert.match(
    src,
    /_lastSweep = \{ hubNetworkSuspect: false, at: now, enabled: allEnabled\.length, scoped: 0 \}/,
    'the empty-scope path records enabled rows and scoped: 0',
  );
  assert.match(
    src,
    /_lastSweep = \{ hubNetworkSuspect, at: now, enabled: allEnabled\.length, scoped: enabled\.length \}/,
    'the probed path records scoped: what the scope actually admitted',
  );
  assert.match(
    src,
    /grace\.noteSweepScope\(deps, now, allEnabled\.length, enabled\.length\)/,
    'the alarm is handed the same two counts the verdict records',
  );
});

// --- meta-test: the mechanism under abuse ------------------------------------------------------

test('META: 100 sweeps at 15 s steps with an empty scope produce exactly 3 diagnostics and 0 fetches', async () => {
  const db = createScopeEmptyDb(seededRows(['box-1', 'box-2']));
  const fetchImpl = countingFetch();
  const diagnostic = recorder();

  const steps = 100;
  const stepMs = 15_000;
  for (let step = 0; step < steps; step += 1) {
    const now = T0 + step * stepMs;
    const result = await registry.probeMachinesOnce({ fetchImpl }, sweepDeps({
      db, now, recordDiagnostic: diagnostic, ambientTargetIds: () => [],
    }));
    assert.equal(result.probed, 0, `sweep ${step} probed nothing`);
  }

  // 1500 s of empty scope / 600 s window = ceil(2.5) = 3 rows — never one per sweep (which would add
  // 240 rows/h) and never zero (which is how this failure stayed invisible).
  assert.equal(diagnostic.calls.length, Math.ceil((steps * stepMs) / grace.SCOPE_EMPTY_REPORT_MS));
  assert.equal(diagnostic.calls.length, 3, 'exactly three reports across 100 sweeps');
  assert.deepEqual(diagnostic.calls.map((call) => call.event), ['machine-sweep-scope-empty', 'machine-sweep-scope-empty', 'machine-sweep-scope-empty']);
  for (const call of diagnostic.calls) assert.deepEqual(call.details, { enabled: 2 });
  assert.equal(fetchImpl.calls.length, 0, 'the sweep never fell back to probing every enabled row');
});

// --- the PRODUCTION worker path really carries the sink ----------------------------------

/** Wait for a condition without measuring a duration: only `setImmediate` turns are spent. */
async function until(predicate, what, rounds = 2000) {
  for (let i = 0; i < rounds; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('the hosted worker threads `recordDiagnostic` from its options into the probe deps', async () => {
  const fetchImpl = countingFetch();
  const diagnostic = recorder();
  const db = { listMachineRows: () => seededRows(['box-1', 'box-2']), recordMachineProbe: () => 1, upsertMachineRow: () => 1, deleteMachineRow: () => 1 };
  // An EMPTY session scope: the read-only runtime admits no peer, so the sweep has rows but no targets.
  const population = {
    admittedPeerIds: () => [],
    isAdmittedPeer: () => false,
    bulkReplicaPeerIds: () => [],
    isBulkReplicaPeer: () => false,
  };
  const worker = startHostedSyncWorker({
    env: { CTM_INSTANCE_ID: 'hub-local' }, // no CTM_SYNC_PEERS: the machines-only loop
    db,
    fetch: fetchImpl,
    recordDiagnostic: diagnostic,
    population: () => population,
    intervalMs: 60 * 60 * 1000, // the cadence is out of the way; the start-up tick is the one that runs
  });
  try {
    assert.equal(worker.started, false, 'no peers configured: the machines-only loop still sweeps');
    await until(() => worker.status().machines !== null, 'the start-up sweep');

    assert.equal(worker.status().machines.probed, 0, 'the empty session scope probed nothing');
    assert.equal(fetchImpl.calls.length, 0, 'and dialled nothing');
    assert.deepEqual(diagnostic.calls, [{ event: 'machine-sweep-scope-empty', details: { enabled: 2 } }],
      'the worker options carried the sink all the way to the probe deps');
  } finally {
    worker.stop();
  }
});
