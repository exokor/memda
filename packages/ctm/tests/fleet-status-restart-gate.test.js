// @test-inputs: ../lib/fleet-update.js ../lib/api/fleet.js ../server/init/13.js

'use strict';

// FR-r3: GET /api/fleet/status must read its guard verdict through
// the ONE shared restart gate (`server/parts/52-restart-guard.js#readRestartGate`), the same 30 s
// single-flight cache GET /api/services/status already reads — NOT a direct `_restartGuardSnapshot`
// call. The hub sweeps this route every 15 s (lib/hosted-sync-worker/parts/03-make-catalog.js
// `DEFAULT_INTERVAL_MS`), and each uncached snapshot runs the restart preflight, which hashes every
// hosted host's loaded-source closure from disk SYNCHRONOUSLY on CTM's event loop (a hot loop of
// synchronous `readFileSync` calls). Routing through the gate keeps
// the response shape identical while the hash runs at most once per TTL.
//
//   the verdict comes from the shared gate (the seam invokes `createRestartGate`'s
//          `guardSnapshot` once per TTL, not once per read) — plus a SOURCE pin on the boot wiring.
//   the response shape is unchanged: same keys, same nesting, same types, same order.
//   a REJECTING (or throwing) gate read degrades to the sessions summarizer; it never 500s.
//   a COLD gate coalesces N concurrent reads into ONE snapshot (single-flight).
//   a sequential burst inside the TTL costs at most ONE closure hash (counted at the seam).
//   the pre-fix direct-snapshot seam costs one hash per read — pinned here, and demonstrated by
//          running this file against it (see the report).
//   the frozen clock below is never crossed, so no `Date`/`performance` appears
//          anywhere in this file.
//
// WHY THE SEAM IS THE HASH BOUNDARY. The hash itself (`lib/host-closure-hash.js#hashClosureFiles`) is
// reached only through `_restartGuardSnapshot` -> `S._computeRestartPreflight` -> `hostCodeDiffers` ->
// `sessionHostManager.hostCodeDiffersFromDisk`, all of which live in the SERVER (server/parts/52-restart-guard.js),
// which this unit test does not boot. `createRestartGate`'s `guardSnapshot` seam is the exact 1:1
// boundary above them: the gate calls it once per evaluation, and one evaluation runs the preflight
// once per distinct hosted host (lib/restart-preflight.js memoizes `hostCodeDiffers` per host). So
// counting seam invocations counts hash invocations.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fleetUpdate = require('../lib/fleet-update');
const { createRestartGate, RESTART_GATE_TTL_MS } = require('../lib/restart-gate');

// One frozen "now": the TTL is never crossed in this file, so the cache always serves.
const NOW = 1_760_000_000_000;
const HEAD_SHA = 'e'.repeat(40);
// The hub's sweep interval this fix exists to absorb (lib/hosted-sync-worker/parts/03-make-catalog.js).
const HUB_SWEEP_MS = 15000;

let tmpRoot = '';
test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fleet-gate-'));
});
test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

/** An injected async git: a git channel on main, clean; no `.ctm.json`, no refs — nothing to measure. */
function statusGit() {
  return async (args) => {
    const key = Array.from(args).join(' ');
    if (key === 'rev-parse --is-inside-work-tree') return 'true';
    if (key === 'rev-parse HEAD') return HEAD_SHA;
    if (key === 'rev-parse --abbrev-ref HEAD') return 'main';
    return '';
  };
}

/**
 * A gate wired exactly as production wires it — `readRestartGate().then(fleetGuardFromRestartGate)` —
 * counting the underlying snapshot invocations. `holdReceipt` keeps a COLD evaluation open across a
 * macrotask so concurrent reads are provably in the same flight (it suspends on `lastReceipt`
 * the only awaited seam with no side effect).
 */
function countingGate({ holdReceipt = false } = {}) {
  const counts = { snapshots: 0 };
  const gate = createRestartGate({
    guardSnapshot: () => { counts.snapshots += 1; return { blockingCount: 2, blockers: [] }; },
    backupInfo: () => null,
    memdaSkew: () => false,
    ...(holdReceipt
      ? { lastReceipt: () => new Promise((resolve) => { setImmediate(() => resolve(null)); }) }
      : {}),
    now: () => NOW,
  });
  const guardSnapshot = () => gate.read().then((value) => fleetUpdate.fleetGuardFromRestartGate(value));
  return { counts, guardSnapshot, gate };
}

/** One status read on a frozen clock, with an injected git runner (never the default single-flight map). */
function readStatus(extra = {}) {
  return fleetUpdate.readFleetStatus({
    repoRoot: path.join(tmpRoot, 'box'),
    runGit: statusGit(),
    now: () => NOW,
    ...extra,
  });
}

test('a burst inside the TTL costs ONE snapshot (=> one preflight => one closure hash)', async () => {
  fleetUpdate._resetFleetStatusInFlightForTests();
  const { counts, guardSnapshot } = countingGate();
  for (let i = 0; i < 5; i += 1) {
    const status = await readStatus({ guardSnapshot });
    assert.equal(status.guard.blockingCount, 2, 'the gate verdict reaches the card unchanged');
  }
  assert.equal(counts.snapshots, 1, 'five reads inside the 30 s TTL run the snapshot (and its hash) once');
  assert.ok(RESTART_GATE_TTL_MS > HUB_SWEEP_MS,
    `the cache window (${RESTART_GATE_TTL_MS} ms) must outlast the hub sweep (${HUB_SWEEP_MS} ms) it absorbs`);
});

test('the pre-fix DIRECT snapshot seam runs once per read — the count this fix removes', async () => {
  fleetUpdate._resetFleetStatusInFlightForTests();
  let snapshots = 0;
  // Exactly the old wiring: `guardSnapshot: () => restartGuard._restartGuardSnapshot(Date.now())`.
  const direct = () => { snapshots += 1; return { blockingCount: 2 }; };
  for (let i = 0; i < 5; i += 1) {
    const status = await readStatus({ guardSnapshot: direct });
    assert.equal(status.guard.blockingCount, 2, 'the direct snapshot still answers the card');
  }
  assert.equal(snapshots, 5, 'without the gate every read recomputes the snapshot — i.e. re-hashes the closure');
});

test('a COLD gate coalesces N concurrent reads into ONE snapshot (single-flight)', async () => {
  fleetUpdate._resetFleetStatusInFlightForTests();
  const { counts, guardSnapshot } = countingGate({ holdReceipt: true });
  const N = 6;
  const statuses = await Promise.all(Array.from({ length: N }, () => readStatus({ guardSnapshot })));
  assert.equal(counts.snapshots, 1, 'N simultaneous cold reads share ONE evaluation');
  for (const status of statuses) assert.equal(status.guard.blockingCount, 2, 'all N await the same result');
});

test('the response shape is unchanged — same keys, order, nesting and types', async () => {
  fleetUpdate._resetFleetStatusInFlightForTests();
  const { guardSnapshot } = countingGate();
  const status = await readStatus({
    guardSnapshot,
    dataDir: '',
    runningSha: 'a'.repeat(40),
    sessions: [],
  });
  assert.deepEqual(Object.keys(status), [
    'channel', 'head', 'runningSha', 'branch', 'clean', 'guard', 'state', 'last', 'originSync', 'stranded',
    'memory_runtime',
  ], 'the serialized body keeps every field, in its exact position');
  assert.deepEqual(Object.keys(status.guard), ['blockingCount'], 'guard keeps exactly this one field');
  assert.equal(typeof status.guard.blockingCount, 'number');
  assert.equal(status.guard.blockingCount, 2);
  assert.equal(status.channel, 'git');
  assert.equal(status.head, HEAD_SHA);
  assert.equal(status.runningSha, 'a'.repeat(40));
  assert.equal(status.branch, 'main');
  assert.equal(status.clean, true);
  assert.equal(status.state, 'idle');
  assert.equal(status.last, null);
  assert.deepEqual(status.originSync, { configured: false });
  assert.equal(status.stranded, null);
  assert.ok(status.memory_runtime && typeof status.memory_runtime === 'object');
});

test('a REJECTING gate read degrades to the sessions summarizer — the status read never rejects', async () => {
  fleetUpdate._resetFleetStatusInFlightForTests();
  const status = await readStatus({
    guardSnapshot: () => Promise.reject(new Error('the gate blew up')),
    summarizeGuard: () => ({ blockingCount: 7 }),
  });
  assert.equal(status.guard.blockingCount, 7, 'the rejection falls back to the unwired-path summarizer');
});

test('a THROWING gate seam (sync throw) degrades the same way', async () => {
  fleetUpdate._resetFleetStatusInFlightForTests();
  const status = await readStatus({
    guardSnapshot: () => { throw new Error('sync gate blow-up'); },
    summarizeGuard: () => ({ blockingCount: 4 }),
  });
  assert.equal(status.guard.blockingCount, 4);
});

// ---- unlisted shapes the reviewer should see handled ------------------------------------------

test('no active_sessions blocker (a clear gate) reads blockingCount 0', async () => {
  const gate = createRestartGate({
    guardSnapshot: () => ({ blockingCount: 0, blockers: [] }),
    backupInfo: () => null,
    memdaSkew: () => false,
    now: () => NOW,
  });
  const status = await readStatus({ guardSnapshot: () => gate.read().then(fleetUpdate.fleetGuardFromRestartGate) });
  assert.equal(status.guard.blockingCount, 0);
});

test('a FALSY gate value reads `{}` (the `|| {}`), never a crash', async () => {
  fleetUpdate._resetFleetStatusInFlightForTests();
  const status = await readStatus({
    guardSnapshot: () => null,
    summarizeGuard: () => ({ blockingCount: 9 }),
  });
  assert.equal(status.guard.blockingCount, 0,
    'a resolved-but-falsy seam keeps the pre-fix `|| {}` path — the summarizer is for a MISSING/REJECTED seam');
});

test('no guardSnapshot seam at all keeps the bare summarizer fallback', async () => {
  fleetUpdate._resetFleetStatusInFlightForTests();
  const status = await readStatus({ guardSnapshot: null, summarizeGuard: () => ({ blockingCount: 3 }) });
  assert.equal(status.guard.blockingCount, 3);
});

test('fleetGuardFromRestartGate never throws on a malformed gate value', () => {
  for (const value of [null, undefined, {}, { ctm: null }, { ctm: {} }, { ctm: { blockers: 'nope' } }, 42, 'x']) {
    assert.deepEqual(fleetUpdate.fleetGuardFromRestartGate(value), { blockingCount: 0 }, `malformed: ${String(value)}`);
  }
});

test('fleetGuardFromRestartGate reads ONLY the active_sessions blocker, ignoring the others', () => {
  const value = {
    ctm: {
      allowed: false,
      blockers: [
        { code: 'backup_in_progress', started_at: 'x' },
        { code: 'restart_inhibited', inhibitors: [{ id: 'h1' }] },
        { code: 'active_sessions', active_sessions: 5, waiver: 'force=true' },
      ],
    },
  };
  assert.deepEqual(fleetUpdate.fleetGuardFromRestartGate(value), { blockingCount: 5 });
});

// ---- the boot wiring, pinned in source (as tests/restart-gate-intent.test.js pins its writers) --

test('the fleet wiring reads restartGuard.readRestartGate, never _restartGuardSnapshot', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '13.js'), 'utf8');
  const configureLine = src.split('\n').find((line) => line.includes('S.fleetApi.configure({'));
  assert.ok(configureLine, 'the fleet api is configured in server/init/13.js');
  assert.match(configureLine, /guardSnapshot:\s*\(\)\s*=>\s*restartGuard\.readRestartGate\(\)/,
    'the fleet guard seam goes through the ONE shared gate');
  assert.ok(!configureLine.includes('_restartGuardSnapshot'),
    'the fleet read must not call the raw, uncached snapshot');
});

test('the restart DOOR keeps the raw snapshot (?force= / ?open_turn_hold= must never read a stale verdict)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '52-restart-guard.js'), 'utf8');
  assert.ok(src.includes('_restartGuardSnapshot(now, { openTurnHoldWaived: _openTurnHoldWaived(reqUrl) })'),
    'apiRestartCtm still reads the uncached snapshot');
  assert.ok(src.includes('_restartGuardSnapshot(now, { force, openTurnHoldWaived:'),
    'the open-turn-hold door still reads the uncached snapshot');});
