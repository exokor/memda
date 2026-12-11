'use strict';
// @test-inputs: ../tools/test-slot-broker.js ../tools/test-slot-broker/parts/03-progress-wait.js ../tools/test-admission-policy.js
//
// THE PROGRESS WAIT at the BROKER level. The pure classifier is pinned in
// tests/progress-wait-policy.test.js; this file drives REAL `HostSlotBroker` instances against one
// throwaway directory per case, so the part the pure test cannot show is exercised end to end: a
// registered, willing poll that gets NO lease is a LOCAL wait -- it restarts the 120 s admission clock
// and is bounded only by the wait's OWN hard ceiling -- exactly when
//
//   the requester's own FAMILY already holds a granted lease, or
//   an INTERACTIVE requester was deferred to an interactive row while the reserve is armed.
//
// A lease-less, non-interactive requester keeps today's 120 s budget, the progress wait has its
// own hard ceiling and CTM_TEST_GROWTH_WAIT_LOCAL=0 restores today's behaviour exactly.
//
// The clock is STEPPED, never slept on: every broker is built with an injected `now` reading a local
// counter, and each instance's `_sleep` is replaced by a function that advances that counter and
// applies the case's one state change (release a foreign lease, or mark a head's pid dead). Every poll
// therefore costs microseconds and the file stays far inside the integration tier's 300 s.
//
// Everything here is synthetic: made-up families, tenants and pids, a fake `kill`, a fake `cpus`. No
// real process is spawned, signalled or reniced, no host broker directory is read or written, and no
// real person, session or business scenario appears.
//
// Tier: integration (real broker instances against a real directory).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { HostSlotBroker } = require('../tools/test-slot-broker');
const { interactiveReserveSlots } = require('../tools/test-admission-policy');
const { pidScope } = require('../tools/test-broker-context');
const S = require('../tools/test-slot-broker/state');

// The three process-env CAMPAIGN keys (parts/01-project-observed.js#campaignEnvFields). A broker built
// inside a deflake receipt campaign is deadline-bounded instead of budget-bounded, which would mask
// every case below, so this file clears them for its own duration and restores them afterwards.
const CAMPAIGN_ENV = ['CTM_DEFLAKE_CAMPAIGN_ID', 'CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT', 'CTM_DEFLAKE_CAMPAIGN_PID'];
let savedCampaignEnv = null;
test.before(() => {
  savedCampaignEnv = CAMPAIGN_ENV.map((key) => [key, process.env[key]]);
  for (const key of CAMPAIGN_ENV) delete process.env[key];
});
test.after(() => {
  for (const [key, value] of savedCampaignEnv || []) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});

const alive = () => true;
// A cpus() double that always reads fully idle, so no case depends on this host's load.
function idleCpus() {
  let idle = 0;
  return () => { idle += 1000; return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }]; };
}

const tmpDirs = [];
function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-wait-'));
  tmpDirs.push(dir);
  return dir;
}
test.after(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

// One broker instance per "process". `role` omitted (undefined) resolves to null -- an interactive
// session row; `role: 'verifier'` is a non-interactive landing row. `tenantId`/`family` are always
// explicit so no fixture depends on hashing a worktree path. `now` is the SHARED stepped clock of the
// case; `availableParallelism` is the port-less cpu ceiling C.
function makeBroker(dir, { role, tenantId, pid, family = null, cpuCeiling = 2, now, kill = alive, admissionTimeoutMs = 60_000, admissionHardCeilingMs = 30 * 60_000 } = {}) {
  return new HostSlotBroker({
    dir, capacity: cpuCeiling, availableParallelism: () => cpuCeiling, floor: 1,
    kill, cpus: idleCpus(), sampleMs: 1, pollMs: 1,
    admitIdleCores: 0, holdIdleCores: 0,
    memoryBudgetBytes: 1 << 30, defaultMemoryBytes: 1 << 20, admissionTimeoutMs, admissionHardCeilingMs,
    now,
    owner: { pid, ppid: 1, worktree: `/${tenantId}-${pid}`, phase: 'work', tenantId, role, family, background: false },
  });
}

// `_resourceRequest` defaults cpuSlots 1 / ports true; these cases want PORT-LESS rows, so the cpu
// ceiling C alone decides fit and the port-block term never masks it.
const portless = (cpuSlots = 1) => ({ cpuSlots, memoryBytes: 1 << 20, ports: false });

// A hand-written protected row: the shape a queue row has (init/02.js#_fairAttempt) with `protected`
// set and NO landing role, so the pure policy's protected-head pool -- not the landing pool -- selects
// it. `pidScope` is this host's own, so its owner is "provably ours": it is retained while `kill`
// reports the pid alive and pruned the poll after the case marks it dead.
function pushProtectedInteractiveHead(broker, { pid, tenantId, cpuSlots = 1 }) {
  const queue = S.readQueue(broker.dir);
  queue.requests.push({
    id: `head-${pid}`, ticket: queue.nextTicket++, state: 'REQUESTED', tenantId, runId: 'synthetic-run',
    pid, pidScope: pidScope(), resource: portless(cpuSlots), exclusive: null, bypasses: 0, bypassAllowance: 2,
    protected: true, attemptingAt: null, role: null, family: null,
  });
  S.writeQueue(broker.dir, queue);
  return queue;
}

// A stepped clock: `const clock = { at: 0 }; const now = () => clock.at;`
function stepped(from = 10_000_000) { return { at: from }; }

// ── The requester's own FAMILY already holds a lease ───────────────────────────────

test('a family holding one lease, its next request deferred behind a FOREIGN tenant for 3x the budget, is admitted when that tenant frees the slot', async () => {
  const dir = makeDir();
  const clock = stepped();
  const now = () => clock.at;
  const FAMILY = 'gate-run-2a';
  const C = 2;

  // The run ALREADY holds one lease -- same TENANT as the waiter, so the existing sibling rule (which
  // needs a DIFFERENT tenant of the same family) can never fire: only the family's own lease can make this wait local.
  const familyHolder = makeBroker(dir, { family: FAMILY, tenantId: 'tenant-a', pid: 4101, cpuCeiling: C, now });
  const familyLease = await familyHolder.acquire({ phase: 'hold', resource: portless(1) });
  // A FOREIGN tenant holds the other slot. The waiter is deferred behind THIS tenant's live lease.
  const foreignHolder = makeBroker(dir, { family: 'gate-run-foreign', tenantId: 'tenant-x', pid: 4102, cpuCeiling: C, now });
  const foreignLease = await foreignHolder.acquire({ phase: 'hold', resource: portless(1) });
  assert.equal(HostSlotBroker.status(dir, { capacity: C, memoryBudgetBytes: 1 << 30 }).holders.length, C, 'the synthetic host is exactly full');

  const waiter = makeBroker(dir, { family: FAMILY, tenantId: 'tenant-a', pid: 4103, cpuCeiling: C, now, admissionTimeoutMs: 200 });
  let polls = 0;
  waiter._sleep = async () => { clock.at += 100; polls += 1; if (polls === 6) foreignLease.release(); }; // 600 ms = 3 x the 200 ms budget

  let lease = null;
  try {
    lease = await waiter.acquire({ phase: 'wait', resource: portless(1) });
    assert.ok(lease, 'the waiter is admitted once the foreign holder frees the slot');
    assert.ok(polls >= 6, `it waited at least 3 x the 200 ms budget (polls ${polls})`);
    assert.ok(waiter._lastAcquireStats.progressWaits >= 1, `the wait was classified as progress waits (${JSON.stringify(waiter._lastAcquireStats)})`);
    assert.equal(waiter._lastAcquireStats.siblingDeferrals, 0, 'the family lease is the SAME tenant, so it is never a sibling deferral');
  } finally {
    if (lease) lease.release();
    foreignLease.release();
    familyLease.release();
  }
});

// ── A lease-less, NON-interactive requester keeps the budget ───────────────────────────────

test('a family holding no lease (a non-interactive role) under the same deferral expires at the budget with reason admission-budget', async () => {
  const dir = makeDir();
  const clock = stepped(20_000_000);
  const now = () => clock.at;
  const C = 2;

  // A foreign tenant holds the whole host; the waiter's family holds nothing.
  const foreignHolder = makeBroker(dir, { family: 'gate-run-foreign', tenantId: 'tenant-x', pid: 4201, cpuCeiling: C, now });
  const first = await foreignHolder.acquire({ phase: 'hold', resource: portless(1) });
  const second = await foreignHolder.acquire({ phase: 'hold', resource: portless(1) });

  const waiter = makeBroker(dir, { family: 'gate-run-2b', tenantId: 'tenant-b', pid: 4202, role: 'verifier', cpuCeiling: C, now, admissionTimeoutMs: 200 });
  waiter._sleep = async () => { clock.at += 100; }; // never frees: nothing local bounds this wait

  try {
    const error = await waiter.acquire({ phase: 'wait', resource: portless(1) }).then(() => null, (thrown) => thrown);
    assert.ok(error, 'the request does not hang: it expires');
    assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
    assert.equal(error.details.reason, 'admission-budget', 'a lease-less non-interactive requester keeps today\'s reason');
    assert.equal(waiter._lastAcquireStats.progressWaits, 0, 'no poll was classified a progress wait');
  } finally {
    second.release();
    first.release();
  }
});

// ── The progress wait is bounded by its OWN hard ceiling ───────────────────────────────────

test('a progress wait that lasts admissionHardCeilingMs throws reason progress-wait-ceiling', async () => {
  const dir = makeDir();
  const clock = stepped(30_000_000);
  const now = () => clock.at;
  const FAMILY = 'gate-run-2c';
  const C = 2;

  const familyHolder = makeBroker(dir, { family: FAMILY, tenantId: 'tenant-a', pid: 4301, cpuCeiling: C, now });
  const familyLease = await familyHolder.acquire({ phase: 'hold', resource: portless(1) });
  const foreignHolder = makeBroker(dir, { family: 'gate-run-foreign', tenantId: 'tenant-x', pid: 4302, cpuCeiling: C, now });
  const foreignLease = await foreignHolder.acquire({ phase: 'hold', resource: portless(1) });

  // A budget far past the ceiling, so the 120 s clock cannot be what ends this wait.
  const waiter = makeBroker(dir, { family: FAMILY, tenantId: 'tenant-a', pid: 4303, cpuCeiling: C, now, admissionTimeoutMs: 100_000, admissionHardCeilingMs: 1_000 });
  waiter._sleep = async () => { clock.at += 100; }; // capacity never frees: the progress wait runs to its own ceiling

  try {
    const error = await waiter.acquire({ phase: 'wait', resource: portless(1) }).then(() => null, (thrown) => thrown);
    assert.ok(error, 'the progress wait is bounded, not unbounded');
    assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
    assert.equal(error.details.reason, 'progress-wait-ceiling');
    assert.ok(error.details.polls >= 10, `the requested ceiling, not the budget, ended it (polls ${error.details.polls})`);
    assert.ok(waiter._lastAcquireStats.progressWaits >= 1, 'and it was a progress wait throughout');
  } finally {
    foreignLease.release();
    familyLease.release();
  }
});

// ── The CTM_TEST_GROWTH_WAIT_LOCAL=0 switch restores today's behaviour ──────────────────────────────────────────────

test('CTM_TEST_GROWTH_WAIT_LOCAL=0 restores today\'s behaviour -- the wait consumes the budget and expires', async () => {
  const previous = process.env.CTM_TEST_GROWTH_WAIT_LOCAL;
  process.env.CTM_TEST_GROWTH_WAIT_LOCAL = '0';
  try {
    const dir = makeDir();
    const clock = stepped(40_000_000);
    const now = () => clock.at;
    const FAMILY = 'gate-run-2d';
    const C = 2;

    const familyHolder = makeBroker(dir, { family: FAMILY, tenantId: 'tenant-a', pid: 4401, cpuCeiling: C, now });
    const familyLease = await familyHolder.acquire({ phase: 'hold', resource: portless(1) });
    const foreignHolder = makeBroker(dir, { family: 'gate-run-foreign', tenantId: 'tenant-x', pid: 4402, cpuCeiling: C, now });
    const foreignLease = await foreignHolder.acquire({ phase: 'hold', resource: portless(1) });

    // Byte-for-byte the local-wait fixture, but the switch is off: the same wait is ordinary contention.
    const waiter = makeBroker(dir, { family: FAMILY, tenantId: 'tenant-a', pid: 4403, cpuCeiling: C, now, admissionTimeoutMs: 200 });
    let polls = 0;
    waiter._sleep = async () => { clock.at += 100; polls += 1; if (polls === 6) foreignLease.release(); };

    try {
      const error = await waiter.acquire({ phase: 'wait', resource: portless(1) }).then(() => null, (thrown) => thrown);
      assert.ok(error, 'with the switch off the wait is NOT carried past the budget');
      assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
      assert.equal(error.details.reason, 'admission-budget');
      assert.equal(waiter._lastAcquireStats.progressWaits, 0, 'the switch makes every poll a non-progress wait');
    } finally {
      foreignLease.release();
      familyLease.release();
    }
  } finally {
    if (previous === undefined) delete process.env.CTM_TEST_GROWTH_WAIT_LOCAL; else process.env.CTM_TEST_GROWTH_WAIT_LOCAL = previous;
  }
});

// ── A lease-less interactive requester deferred to an interactive reserve row ──────

test('a lease-less interactive requester whose selected head is an interactive row holding the reserve waits past 3x the budget and is granted when that head leaves', async () => {
  const dir = makeDir();
  const clock = stepped(50_000_000);
  const now = () => clock.at;
  const C = 5;
  const R = interactiveReserveSlots(C);
  assert.equal(R, 2, 'the fixture is written against the default reserve for C = 5');

  // Two INTERACTIVE leases and one verifier lease: usedCpu = C - R + ... see below. With
  // interactiveHeld == R the reserve is ARMED (usedCpu 3 >= C - R = 3) but NOT open (interactiveHeld
  // is not < R), so the reserve-open block never selects anybody and a protected head decides.
  const interactiveHolder = makeBroker(dir, { family: 'gate-run-2e-h', tenantId: 'tenant-h', pid: 4501, cpuCeiling: C, now });
  const interactiveLeases = [];
  for (let i = 0; i < R; i += 1) interactiveLeases.push(await interactiveHolder.acquire({ phase: 'hold', resource: portless(1) }));
  const verifierHolder = makeBroker(dir, { family: 'gate-run-2e-v', tenantId: 'tenant-v', pid: 4502, role: 'verifier', cpuCeiling: C, now });
  const verifierLease = await verifierHolder.acquire({ phase: 'hold', resource: portless(1) });
  assert.equal(HostSlotBroker.status(dir, { capacity: C, memoryBudgetBytes: 1 << 30 }).holders.length, R + 1, 'usedCpu = 3 = C - R, so the reserve is armed');

  // A protected INTERACTIVE head whose vector no longer fits (3 > C - usedCpu = 2). It is the only
  // row the protected-head pool can pick, and it never leaves on its own -- so the wait is LOCAL and
  // ends only when its owner is provably gone.
  // `kill` follows the broker's contract (parts/01-project-observed.js#isAliveWith): a THROW whose
  // code is ESRCH means dead, anything else -- including a plain return -- means alive.
  const dead = new Set();
  const kill = (pid) => { if (dead.has(pid)) { const error = new Error(`kill ${pid}: no such process`); error.code = 'ESRCH'; throw error; } };
  const HEAD_PID = 4599;
  const waiter = makeBroker(dir, { family: 'gate-run-2e', tenantId: 'tenant-b', pid: 4503, cpuCeiling: C, now, kill, admissionTimeoutMs: 200 });
  pushProtectedInteractiveHead(waiter, { pid: HEAD_PID, tenantId: 'tenant-q', cpuSlots: 3 });
  let polls = 0;
  waiter._sleep = async () => { clock.at += 100; polls += 1; if (polls === 6) dead.add(HEAD_PID); }; // 600 ms = 3 x the 200 ms budget

  let lease = null;
  try {
    lease = await waiter.acquire({ phase: 'wait', resource: portless(1) });
    assert.ok(lease, 'the waiter is granted once the interactive head is gone');
    assert.ok(polls >= 6, `it waited at least 3 x the 200 ms budget (polls ${polls})`);
    assert.ok(waiter._lastAcquireStats.progressWaits >= 1, 'the wait was classified as progress waits');
    assert.equal(waiter._lastAcquireStats.siblingDeferrals, 0, 'a lease-less family defers to no sibling');
  } finally {
    if (lease) lease.release();
    verifierLease.release();
    for (const held of interactiveLeases) held.release();
  }
});
