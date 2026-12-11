'use strict';
// The broker reports the TRUE cpu ceilings.
//
// `HostSlotBroker` has two of them: the PORT-BEARING `capacity` (clamped to MAX_PORT_SLOTS = 15) and
// the PORT-LESS `capacityFor({ ports: false })` (the host's core count). The wait line, the admission
// refusal and `status --json` used to name only the port ceiling, so a port-less wait read
// `usedCpu 18/15` -- a number past a limit it was never under. Every case here is a pure function
// call or a temp-dir `status` read: nothing is spawned, no process is reniced, and no real host
// broker directory is touched.
//
// The fixtures are synthetic (design-guardrail placeholders): a made-up cpu ceiling of 20, the port
// ceiling 15, and a made-up scope path in the explain fixture's sibling file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { HostSlotBroker, formatAdmissionFailure } = require('../tools/test-slot-broker.js');
const { waitLine } = require('../tools/test-slot-broker/sibling-family');
const { interactiveReserveSlots, cpuCeilingFor, stampCeilings, admissionCeiling, armedReserve, interactiveHeldCpu, interactiveSelfWilling, isInteractive } = require('../tools/test-slot-broker/parts/02-ceilings');
const { admissionExpiredMessage } = require('../tools/test-slot-broker/parts/01-project-observed');

// A synthetic wait-line payload -- no real host, no real contention, controllable shapes.
function waitPayload(overrides = {}) {
  return {
    role: 'session', cpuCeiling: 20, portCeiling: 15, interactiveReserve: 0, usedCpu: 18,
    memoryBudgetBytes: 1 << 20, holders: 3, waitedS: 5, admissionClockS: 5,
    lockMisses: 0, tenantCapDeferrals: 0, siblingDeferrals: 0, idleGated: 0,
    why: 'last attempt: no head fits', clockState: 'clock running', landingNote: '', deadHint: '',
    ...overrides,
  };
}

function admissionError(details, overrides = {}) {
  const error = new Error('HostSlotBroker: admission exceeded abstract');
  error.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
  Object.defineProperty(error, 'details', { value: details });
  return Object.assign(error, overrides);
}

// ── The wait line ───────────────────────────────────────────────────────────────────────

test('the wait line names cpu/ports/reserve, never a bare /15', () => {
  const line = waitLine(waitPayload());
  assert.ok(line.includes('cpu 18/20 (ports 15'), line);
  assert.equal(line.includes('/15'), false, 'a bare /15 (the misleading port-only fraction) must not appear');
  // The counter tail is unchanged: only the ceiling clause moved.
  assert.match(line, /lock misses 0, tenant-cap deferrals 0, sibling deferrals 0, idle-gated polls 0/);
  assert.match(line, /^\[slot-broker\] waiting for a host slot \(role session; /);
});

test('wait line: a null usedCpu reads as "?", never "undefined"/"null"', () => {
  const line = waitLine(waitPayload({ usedCpu: null }));
  assert.ok(line.includes('cpu ?/20 (ports 15'), line);
  assert.equal(line.includes('null'), false);
});

test('wait line: a broker whose two ceilings coincide still prints both', () => {
  const line = waitLine(waitPayload({ cpuCeiling: 15, portCeiling: 15 }));
  assert.ok(line.includes('cpu 18/15 (ports 15'), line);
});

test('wait line: omitted new args fall back to ?/0 rather than printing undefined', () => {
  const line = waitLine({});
  // The ceiling clause itself never reads "undefined" when a caller omits it.
  assert.ok(line.includes('cpu ?/? (ports ?, reserve 0)'), line);
});

// ── The shared formatter stays byte-identical without a stamp ────────────────────────────

test('formatAdmissionFailure keeps the legacy form when no ceiling was stamped', () => {
  const error = admissionError({
    waitedMs: 5432, capacity: 8, usedCpu: 6, rows: 10, tenantRows: 4, lockMisses: 3, tenantCapDeferrals: 2,
    lastWhy: 'last attempt: no head fits; usedCpu 6, rows 10, stale pids 0',
  });
  assert.equal(formatAdmissionFailure('some-label', error),
    '[some-label] admission expired after 5s: usedCpu 6/8, rows 10 (4 of this worktree), lock misses 3, '
    + 'tenant-cap deferrals 2, last: last attempt: no head fits; usedCpu 6, rows 10, stale pids 0');
});

test('formatAdmissionFailure falls back to "?" for null counters, still without a stamp', () => {
  const error = admissionError({
    waitedMs: 1999, capacity: 4, usedCpu: null, rows: null, tenantRows: null, lockMisses: 0, tenantCapDeferrals: 0,
    lastWhy: 'no attempt reached selection yet',
  });
  assert.equal(formatAdmissionFailure('lbl', error),
    '[lbl] admission expired after 2s: usedCpu ?/4, rows ? (? of this worktree), lock misses 0, '
    + 'tenant-cap deferrals 0, last: no attempt reached selection yet');
});

test('a stamped error renders usedCpu/cpuCeiling (ports portCeiling)', () => {
  const error = admissionError({
    waitedMs: 120000, capacity: 15, usedCpu: 18, rows: 16, tenantRows: 2, lockMisses: 3, tenantCapDeferrals: 2,
    lastWhy: 'last attempt: no head fits; usedCpu 18, rows 16, stale pids 0',
  }, { cpuCeiling: 20, portCeiling: 15 });
  const line = formatAdmissionFailure('lint-parallel', error);
  assert.match(line, /usedCpu 18\/20 \(ports 15\)/);
  assert.equal(line.includes('/15,'), false, 'the port ceiling is never rendered as the cpu denominator');
});

test('a stamp whose ceilings coincide renders a single number (no "(ports N)")', () => {
  const error = admissionError({
    waitedMs: 1000, capacity: 15, usedCpu: 3, rows: 1, tenantRows: 1, lockMisses: 0, tenantCapDeferrals: 0,
    lastWhy: 'last attempt: no head fits',
  }, { cpuCeiling: 15, portCeiling: 15 });
  assert.match(formatAdmissionFailure('lbl', error), /usedCpu 3\/15, rows/);
});

// ── the ceilings helper ─────────────────────────────────────────────────────────────────────────

test('the interactive reserve is the policy default, and 0 only via the kill switch', () => {
  // The wrapper is the ONE source every reporter calls; its arithmetic lives in the pure policy.
  assert.equal(interactiveReserveSlots(20, {}), Math.max(2, Math.floor(20 / 5)));
  assert.equal(interactiveReserveSlots(20, { CTM_TEST_INTERACTIVE_RESERVE: '0' }), 0);
  assert.equal(isInteractive({ role: null }), true);
  assert.equal(isInteractive({ role: 'verifier' }), false);
});

test('admissionCeiling keeps C for an interactive row and C - R for every other row', () => {
  const broker = { capacity: 15, capacityFor: () => 20 };
  assert.equal(admissionCeiling(broker, { role: null }), 20, 'an interactive row competes against the full port-less ceiling');
  assert.equal(admissionCeiling(broker, { role: 'verifier' }), 20 - interactiveReserveSlots(20), 'a non-interactive row is capped at C - R');
  assert.equal(admissionCeiling(broker, { role: null, background: true }), 20 - interactiveReserveSlots(20), 'a background row is non-interactive');
});

test('armedReserve is 0 below the non-interactive cap and R once usedCpu reaches C - R', () => {
  const broker = { capacity: 15, capacityFor: () => 20 };
  const R = interactiveReserveSlots(20); // 4
  // Outside the reserve the verifier keeps strict precedence, so no reserve is armed.
  assert.equal(armedReserve(broker, 0), 0);
  assert.equal(armedReserve(broker, 20 - R - 1), 0, 'one slot below the cap is still outside the reserve');
  // Inside the reserve (usedCpu >= C - R) the reserve is armed.
  assert.equal(armedReserve(broker, 20 - R), R);
  assert.equal(armedReserve(broker, 20), R, 'a fully saturated host arms the full reserve');
  // A non-finite usedCpu is never read as "inside the reserve".
  assert.equal(armedReserve(broker, NaN), 0);
  assert.equal(armedReserve(broker, undefined), 0);
  // With the kill switch set the arithmetic collapses to R = 0, so nothing is ever armed.
  const prev = process.env.CTM_TEST_INTERACTIVE_RESERVE;
  process.env.CTM_TEST_INTERACTIVE_RESERVE = '0';
  try {
    assert.equal(armedReserve(broker, 20), 0);
  } finally {
    if (prev === undefined) delete process.env.CTM_TEST_INTERACTIVE_RESERVE;
    else process.env.CTM_TEST_INTERACTIVE_RESERVE = prev;
  }
});

test('interactiveHeldCpu counts only interactive held claims, and skips absent/unreadable stamps', () => {
  // A synthetic broker whose `_readOwner` returns shaped claim records -- no real dir, no fs.
  const claims = {
    0: { pid: 1, role: null },
    1: { pid: 2, role: 'verifier' },
    2: { pid: 3, background: true },
    3: { pid: 4, role: null },
    4: { unreadable: true },
  };
  const broker = {
    dir: '/synthetic',
    fs: { readdirSync: () => ['0', '1', '2', '3', '4', 'tokens', 'grant-log'] },
    _readOwner: (p) => claims[p.split('/').slice(-2)[0]],
  };
  assert.equal(interactiveHeldCpu(broker), 2, 'two interactive claims (0 and 3); the verifier, background and unreadable rows are not counted');
  assert.equal(interactiveHeldCpu(null), 0, 'no broker is zero, never a throw');
});

test('interactiveSelfWilling is true only for an interactive broker with a free reserve slot', () => {
  assert.equal(interactiveSelfWilling({ role: null, owner: {}, _lastSelection: { interactiveHeld: 0, reserve: 4 } }), true);
  assert.equal(interactiveSelfWilling({ role: null, owner: {}, _lastSelection: { interactiveHeld: 4, reserve: 4 } }), false, 'reserve full');
  assert.equal(interactiveSelfWilling({ role: 'verifier', owner: {}, _lastSelection: { interactiveHeld: 0, reserve: 4 } }), false, 'a resolved role is non-interactive');
  assert.equal(interactiveSelfWilling({ role: null, owner: { background: true }, _lastSelection: { interactiveHeld: 0, reserve: 4 } }), false, 'a background owner is non-interactive');
  assert.equal(interactiveSelfWilling({ role: null, owner: {} }), false, 'no selection yet is not willing');
});

test('cpuCeilingFor: broker capacityFor wins; a bare call falls back to availableParallelism; a throwing capacityFor floors at 1', () => {
  assert.equal(cpuCeilingFor({ capacityFor: () => 20 }), 20);
  assert.equal(cpuCeilingFor(null, { availableParallelism: () => 7 }), 7);
  assert.equal(cpuCeilingFor(null, { availableParallelism: () => 0 }), 1, 'a zero-core answer floors at 1');
  assert.equal(cpuCeilingFor({ capacityFor() { throw new Error('synthetic capacityFor failure'); } }), 1, 'a throwing capacityFor never propagates');
});

test('stampCeilings: reads both ceilings from the broker, and survives a frozen error', () => {
  const broker = { capacity: 15, capacityFor: () => 20 };
  const error = new Error('x');
  assert.equal(stampCeilings(error, broker), error, 'the SAME error is returned');
  assert.equal(error.cpuCeiling, 20);
  assert.equal(error.portCeiling, 15);
  assert.equal(error.interactiveReserve, interactiveReserveSlots(20));
  // A broker with no capacity field repeats the cpu ceiling rather than inventing a port ceiling.
  const bare = stampCeilings(new Error('y'), { capacityFor: () => 20 });
  assert.equal(bare.portCeiling, 20);
  // Failure path: a frozen error is returned unchanged, never thrown.
  const frozen = Object.freeze(new Error('frozen'));
  assert.equal(stampCeilings(frozen, broker), frozen);
  assert.equal(frozen.cpuCeiling, undefined);
  // A null error is returned as null, not dereferenced.
  assert.equal(stampCeilings(null, broker), null);
});

// ── status --json ───────────────────────────────────────────────────────────────────────────────

test('status: adds cpuCeiling/portCeiling/interactiveReserve/usedCpu and keeps limits/reserved', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-broker-ceilings-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = HostSlotBroker.status(dir, { capacity: 15, memoryBudgetBytes: 1 << 20 });
  // Existing fields keep their meaning...
  assert.equal(data.limits.cpuSlots, 15);
  assert.equal(data.reserved.cpuSlots, 0);
  assert.equal(data.available.cpuSlots, 15);
  // ...and the true ceilings sit beside them.
  assert.equal(data.portCeiling, 15);
  assert.equal(data.interactiveReserve, interactiveReserveSlots(data.cpuCeiling), 'the reserve is derived from the reported port-less ceiling');
  assert.equal(data.usedCpu, 0);
  assert.ok(Number.isSafeInteger(data.cpuCeiling) && data.cpuCeiling >= 1, `cpuCeiling must be a positive integer, got ${data.cpuCeiling}`);
  assert.ok(data.cpuCeiling >= data.portCeiling, 'the port-less ceiling is never below the port-slot one');
});

// ── the admission-expired message ───────────────────────────────────────────────────────────────

test('the admission-expired message names both ceilings and the reserve', () => {
  const message = admissionExpiredMessage({ admissionTimeoutMs: 120000, capacity: 15, capacityFor: () => 20 }, null);
  assert.ok(message.includes(`waiting for CPU, memory, or capacity (cpu ceiling 20, ports 15, reserve ${interactiveReserveSlots(20)})`), message);
  // An explicit `exclusive` token still wins the noun, and the ceiling clause follows it.
  assert.ok(admissionExpiredMessage({ admissionTimeoutMs: 1, capacity: 15, capacityFor: () => 20 }, 'memory').includes(`or memory (cpu ceiling 20, ports 15, reserve ${interactiveReserveSlots(20)})`));
});

test('a stamped admission error renders the reserve on the same clause as the ceilings', () => {
  const error = admissionError({
    waitedMs: 120000, capacity: 15, usedCpu: 18, rows: 16, tenantRows: 2, lockMisses: 3, tenantCapDeferrals: 2,
    lastWhy: 'last attempt: no head fits; usedCpu 18, rows 16, stale pids 0',
  }, { cpuCeiling: 20, portCeiling: 15, interactiveReserve: 4 });
  assert.match(formatAdmissionFailure('lint-parallel', error), /usedCpu 18\/20 \(ports 15, reserve 4\)/);
});

test('the campaign admission refusal is byte-identical (no ceiling clause)', () => {
  const campaign = { campaign: { id: 'c-synthetic' }, admissionTimeoutMs: 1, capacity: 15 };
  assert.equal(admissionExpiredMessage(campaign, null),
    'HostSlotBroker: receipt campaign c-synthetic exceeded its deadline before a host slot was free');
});
