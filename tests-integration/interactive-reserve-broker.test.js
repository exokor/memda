'use strict';
//
// The INTERACTIVE RESERVE at the BROKER level: the pure policy is pinned in
// tests/interactive-reserve-policy.test.js, and this file drives REAL `HostSlotBroker` instances
// against one throwaway directory per trial (under CTM_TEST_HOST_TMPDIR, via os.tmpdir) so the two
// fit/order decisions the policy only sees as numbers are exercised end to end:
//
//   with non-interactive leases holding C - R, a verifier-role request does not fit
//             (its ceiling is C - R) while a session request does (its ceiling is C).
//   A synthetic verifier-role tenant saturates its C - R cap, a session tenant arrives,
//             and the session's FIRST lease is granted within 5 s -- while the verifier tenant
//             never holds more than C - R, observed from `status().holders` throughout.
//
// The host is synthetic and small: C = 6 port-less cpu slots, so R = max(2, floor(6 / 5)) = 2 and
// the non-interactive cap C - R = 4. Everything the fakes touch is in the temp dir: no real process
// is spawned, signalled or reniced, no host broker directory is read or written, and every fixture
// is a made-up tenant/pid. Leases are short (0.2-0.35 s) so the whole file stays well inside the
// integration tier's 300 s.
//
// Tier: integration (real broker instances against a real directory).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { HostSlotBroker } = require('../tools/test-slot-broker');
const { interactiveReserveSlots } = require('../tools/test-admission-policy');
const { waitFor } = require('../tools/wait-for');

const C = 6;
const R = interactiveReserveSlots(C);      // 2
const NON_INTERACTIVE_CAP = C - R;         // 4
const MEMORY_BUDGET = 1 << 30;
const VERIFIER_TENANT = 'synthetic-verifier-tenant';
const SESSION_TENANT = 'synthetic-session-tenant';

const alive = () => true;
// A cpus() double that always reads fully idle, so the idle gate never depends on this host's load.
function idleCpus() {
  let idle = 0;
  return () => { idle += 1000; return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }]; };
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const tmpDirs = [];
function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interactive-reserve-'));
  tmpDirs.push(dir);
  return dir;
}
test.after(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

// One broker instance per "process". `role` omitted (undefined) resolves to null -- an interactive
// session row; `role: 'verifier'` is a non-interactive landing row. `tenantId` is always explicit so
// no fixture depends on hashing a worktree path.
function makeBroker(dir, { role, tenantId, pid, admissionTimeoutMs = 60_000 } = {}) {
  return new HostSlotBroker({
    dir, capacity: C, availableParallelism: () => C, floor: 1,
    kill: alive, cpus: idleCpus(), sampleMs: 1, pollMs: 10,
    admitIdleCores: 0, holdIdleCores: 0,
    memoryBudgetBytes: MEMORY_BUDGET, defaultMemoryBytes: 1 << 20, admissionTimeoutMs,
    owner: { pid, ppid: 1, worktree: `/${tenantId}-${pid}`, phase: 'work', tenantId, role, background: false },
  });
}

function statusOf(dir) {
  return HostSlotBroker.status(dir, { capacity: C, memoryBudgetBytes: MEMORY_BUDGET });
}
function cpuHeldBy(dir, tenantId) {
  try {
    return statusOf(dir).holders
      .filter((holder) => holder.tenantId === tenantId)
      .reduce((sum, holder) => sum + (Number.isSafeInteger(holder.resource?.cpuSlots) ? holder.resource.cpuSlots : 1), 0);
  } catch { return 0; } // a torn read of a dir being written is "not yet observed", never a failure
}
// A decided state, never a sleep: is some verifier row registered and still REQUESTED?
function verifierRowWaiting(dir) {
  try {
    return (statusOf(dir).queue?.requests || []).some((row) => row.role === 'verifier' && row.state === 'REQUESTED');
  } catch { return false; }
}

// A verifier "runner": `rounds` cycles, each holding `concurrency` cpu slots (one acquire per slot)
// for a short sleep. `rounds * concurrency` is the runner's lease count; an aborted acquire throws,
// and the `finally` releases whatever the runner already held.
async function runVerifier(broker, rounds, concurrency, signal) {
  for (let i = 0; i < rounds; i++) {
    const leases = [];
    try {
      for (let slot = 0; slot < concurrency; slot++) leases.push(await broker.acquire({ phase: 'verify', signal }));
      await sleep(200 + Math.round(Math.random() * 150));
    } finally {
      for (const lease of leases) lease.release();
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────────────────────

test('with non-interactive leases holding C - R, a verifier request does not fit but a session request does', async () => {
  const dir = makeDir();
  // C - R non-interactive leases, one per synthetic verifier tenant so no per-tenant cap is in play.
  const holders = [];
  for (let i = 0; i < NON_INTERACTIVE_CAP; i++) {
    holders.push(await makeBroker(dir, { role: 'verifier', tenantId: `${VERIFIER_TENANT}-${i}`, pid: 7100 + i }).acquire({ phase: 'hold' }));
  }
  assert.equal(statusOf(dir).holders.length, NON_INTERACTIVE_CAP, 'the synthetic host is exactly at C - R');

  // A further verifier-role request: its ceiling is C - R, already fully held, so it must WAIT.
  const verifier = makeBroker(dir, { role: 'verifier', tenantId: `${VERIFIER_TENANT}-extra`, pid: 7200 });
  let verifierGranted = false;
  const verifierPending = verifier.acquire({ phase: 'wait' }).then((lease) => { verifierGranted = true; return lease; });
  await waitFor(() => statusOf(dir).queue?.requests.some((row) => row.pid === 7200 && row.state === 'REQUESTED'), { intervalMs: 5, timeoutMs: 5000, label: 'the extra verifier row is registered and waiting' });

  // A session request arrives: it fits the reserve slots kept free (ceiling C, not C - R).
  const sessionLease = await makeBroker(dir, { tenantId: SESSION_TENANT, pid: 7300 }).acquire({ phase: 'commit' });
  assert.ok(sessionLease, 'the session request is admitted while the verifier request waits');
  assert.equal(verifierGranted, false, 'the verifier request did NOT fit the C - R cap');
  assert.equal(cpuHeldBy(dir, VERIFIER_TENANT), 0, 'the only extra holder is the interactive session, not the verifier');

  sessionLease.release();
  // Freeing one non-interactive slot lets the waiting verifier in.
  holders[0].release();
  const verifierLease = await verifierPending;
  assert.equal(verifierGranted, true);
  verifierLease.release();
  for (const holder of holders.slice(1)) holder.release();
  assert.equal(statusOf(dir).holders.length, 0, 'every lease was released');
});

// ──────────────────────────────────────────────────────────────────────────────────────────

test('a session arriving on a saturated verifier host gets its first lease within 5 s, and the verifier never exceeds C - R', { timeout: 290_000 }, async () => {
  const TRIALS = 20;
  const RUNNERS = 3;
  const ROUNDS_PER_RUNNER = 9;
  const CONCURRENCY = 2; // 3 runners x 2 = 6 concurrent verifier requests against a cap of C - R = 4

  let worstFirstLeaseMs = 0;
  let worstVerifierHeld = 0;

  for (let trial = 0; trial < TRIALS; trial++) {
    const dir = makeDir();
    const abort = new AbortController();
    let sampling = true;
    let peak = 0;

    const sampler = (async () => {
      while (sampling) {
        peak = Math.max(peak, cpuHeldBy(dir, VERIFIER_TENANT));
        await sleep(5);
      }
    })();

    const runners = [];
    try {
      for (let r = 0; r < RUNNERS; r++) {
        runners.push(runVerifier(makeBroker(dir, { role: 'verifier', tenantId: VERIFIER_TENANT, pid: 8100 + r }), ROUNDS_PER_RUNNER, CONCURRENCY, abort.signal));
      }
      runners.forEach((runner) => runner.catch(() => {})); // an aborted runner rejects by design

      // The verifier tenant saturates its cap while the session is still absent, and a row of
      // its own is left REQUESTED -- so the session's admission happens against a WAITING verifier.
      await waitFor(() => cpuHeldBy(dir, VERIFIER_TENANT) >= NON_INTERACTIVE_CAP, { intervalMs: 5, timeoutMs: 20_000, label: `the verifier tenant saturates C - R = ${NON_INTERACTIVE_CAP}` });
      await waitFor(() => verifierRowWaiting(dir), { intervalMs: 5, timeoutMs: 20_000, label: 'the saturated verifier tenant has a row waiting' });

      const startedAt = Date.now();
      const sessionLease = await makeBroker(dir, { tenantId: SESSION_TENANT, pid: 8300 }).acquire({ phase: 'commit' });
      const firstLeaseMs = Date.now() - startedAt;
      sessionLease.release();
      worstFirstLeaseMs = Math.max(worstFirstLeaseMs, firstLeaseMs);
    } finally {
      abort.abort();
      sampling = false;
      await sampler;
      await Promise.allSettled(runners);
      worstVerifierHeld = Math.max(worstVerifierHeld, peak);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  assert.ok(worstFirstLeaseMs <= 5000, `the session's first lease was granted within 5 s in every trial (worst ${worstFirstLeaseMs} ms)`);
  assert.ok(worstVerifierHeld <= NON_INTERACTIVE_CAP, `the verifier tenant never held more than C - R = ${NON_INTERACTIVE_CAP} cpu slots (peak ${worstVerifierHeld})`);
});
