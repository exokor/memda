'use strict';

// Real-process tests for tools/test-slot-broker.js -- host-wide capacity (an
// over-grant IS possible if the broker is broken), reap under abuse verified by
// ownership, the floor holds under a fake 0-idle sampler, and port blocks stay
// disjoint across processes sharing one dir. Children
// sleep 50-200ms; the whole file is bounded well inside the 300s integration
// budget.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { fork } = require('node:child_process');

const { HostSlotBroker } = require('../tools/test-slot-broker');
const { TestResourceScheduler } = require('../tools/test-resource-scheduler');
const { waitFor } = require('../tools/wait-for');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function waitForFile(file, { timeoutMs = 20_000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
    await sleep(intervalMs);
  }
}

// A small standalone worker script written to disk once per test (never
// touches tools/ -- the scope is exactly tools/test-slot-broker.js plus the
// three integration files it names). Modes, chosen by process.argv[2]:
//   runner <dir> <capacity> <ledgerPath> <totalChildren> <label> <concurrency>
//     -- runs <concurrency> concurrent worker loops IN THIS ONE PROCESS,
//        splitting <totalChildren> acquire/work/release cycles across them
//        (sleeping 50-200ms each hold). Each worker loop uses its OWN
//        HostSlotBroker instance sharing the same `dir` -- deliberately, so
//        every acquire() in this test is this INSTANCE's floor (unconditional,
//        not the idle gate): this test is about the shared DIRECTORY's capacity
//        invariant, not about the idle-admission policy (covered by
//        tests/test-slot-broker.test.js's own unit tests).
//        wires idle admission live into
//        acquire() beyond an instance's floor, so sharing ONE broker instance
//        across concurrent in-process workers would conflate the two
//        concerns and make this test's timing depend on the real host's idle
//        level -- exactly what a capacity test must not depend on.
//
//        HOW THE INVARIANT IS PROVEN:
//        POSSESSION IS PROVEN CAUSALLY BY WITNESS FILES, NOT BY CLOCKS.
//        An earlier approach tried to prove "never more than `capacity` holders" by
//        comparing timestamps across processes: each worker appended
//        'start'/'end' lines to a shared ledger and a sweep-line counted the
//        overlap. That is unsound across process boundaries -- two separate
//        OS processes are independently preemptible, so the cross-process
//        latency of the releaser's own `appendFileSync('end')` (which happens
//        strictly AFTER it no longer holds the slot) can be overtaken by a
//        freshly-granted claimant's 'start', producing an apparent overlap of
//        3 at capacity 2 with zero actual double-hold on disk (an
//        an instrumented run proved the directory ownership itself was
//        clean). Clock skew/latency, not a broker bug.
//        So the real proof is now causal: immediately after a grant of slot
//        n, and BEFORE doing any work, the worker writes its own
//        `pid:label:iteration:nonce` to `<dir>/witness/<n>` (writeFileSync,
//        overwrite), sleeps 10-30ms, then reads the file back. If another
//        process held slot n at the same instant, its own write to the same
//        path clobbered this one, and the read-back does not return this
//        worker's own pid+nonce -- that is a genuine, causally-observed
//        double-hold, and the worker appends a `DOUBLE-HOLD slot=... mine=...
//        saw=...` line to the ledger and exits non-zero. Every one of the 120
//        leases carries out this witness handshake, and the parent asserts
//        zero DOUBLE-HOLD lines. `witness/` is not a numeric name, so the
//        broker's own claim walk / _listHolders / inspect() all skip it.
//        The ledger sweep-line count is kept only as a SECONDARY, one-sided
//        check: 'end' is now logged BEFORE release() (item 2), so every
//        logged [start,end] interval is a strict subset of the true hold and
//        the sweep can only ever UNDER-count -- it can still catch a broker
//        that sustains a real over-grant, but it can no longer false-fail on
//        logging latency. Ties still break start-first (conservative).
//   hold-then-wait <dir> <capacity> <slotFile> <goFile> [pollMs]
//     -- acquires one slot, writes {pid, slot, ports} to `slotFile`, then
//        busy-waits for `goFile` to appear before releasing.
//   floor-zero-idle <dir> <capacity> <max> <resultFile>
//     -- monkeypatches os.cpus() to report ALL-idle-ZERO, calls acquireUpTo,
//        writes { granted } to resultFile.
//   pending-observers <dir> <capacity> <resultFile> <goFile> <tenantId>
//                     <acquires> <pendingTarget> <heldTarget>
//     -- ONE HostSlotBroker instance per process, <acquires> concurrent
//        acquires on it, then samples the SHARED queue (rows of this
//        process's own tenant in state REQUESTED) and this instance's own
//        held() count until both targets are reached. Writes
//        { pid, maxPending, maxHeld, pendingWhileHeld } to resultFile, waits
//        for goFile, then resolves/releases every lease (at most one
//        pending global admission PER INSTANCE while more than one lease is
//        held). Observations are counts, never elapsed-time thresholds, and
//        no CPU load is generated: the idle gate is disabled by construction
//        (admitIdleCores 0, holdIdleCores 0) so capacity alone decides.
const WORKER_SRC = `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { HostSlotBroker } = require(process.env.SLOT_BROKER_MODULE);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
// Wall-clock epoch ms with sub-millisecond (microsecond) precision, and
// COMPARABLE ACROSS PROCESSES (performance.timeOrigin anchors each process's
// performance.now() to the same real-time epoch Date.now() uses). Date.now()
// alone is too coarse here: this loop's own acquire->log->sleep->release->log
// cycle can complete faster than 1ms on a fast host, so two sequential
// iterations of the SAME loop can land on the identical millisecond and (with
// the start-first tie-break below) spuriously look concurrent with each other.
function preciseNow() { return performance.timeOrigin + performance.now(); }

async function runWorkerLoop(broker, label, ledgerPath, count, witnessDir) {
  for (let i = 0; i < count; i += 1) {
    const lease = await broker.acquire({ phase: label });
    // The CAUSAL possession proof. Stamp this lease's own
    // identity into the slot's witness file, let a window pass, then read it
    // back -- anything but our own stamp means another process was holding
    // the same slot at the same instant.
    const mine = process.pid + ':' + label + ':' + i + ':' + Math.random().toString(36).slice(2);
    const witnessFile = path.join(witnessDir, String(lease.slot));
    fs.writeFileSync(witnessFile, mine);
    fs.appendFileSync(ledgerPath, JSON.stringify({ event: 'start', pid: process.pid, label, i, ts: preciseNow() }) + '\\n');
    await sleep(10 + Math.floor(Math.random() * 20));
    const saw = fs.readFileSync(witnessFile, 'utf8');
    if (saw !== mine) {
      fs.appendFileSync(ledgerPath, 'DOUBLE-HOLD slot=' + lease.slot + ' mine=' + mine + ' saw=' + saw + '\\n');
      process.exit(3);
    }
    await sleep(40 + Math.floor(Math.random() * 110));
    // 'end' is logged BEFORE release(), so the logged
    // interval is a strict subset of the true hold -- the parent's
    // sweep-line can then only under-count, never false-fail on the
    // cross-process latency of a post-release append. Possession itself is
    // proven by the witness handshake above, not by these timestamps.
    fs.appendFileSync(ledgerPath, JSON.stringify({ event: 'end', pid: process.pid, label, i, ts: preciseNow() }) + '\\n');
    lease.release();
  }
}

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === 'runner') {
    const [dir, capacity, ledgerPath, totalChildren, label, concurrency] = rest;
    const total = Number(totalChildren);
    const conc = Math.max(1, Number(concurrency) || 1);
    const per = Math.ceil(total / conc);
    let remaining = total;
    const tasks = [];
    const witnessDir = path.join(dir, 'witness');
    fs.mkdirSync(witnessDir, { recursive: true });
    for (let w = 0; w < conc; w += 1) {
      const count = Math.min(per, remaining);
      remaining -= count;
      if (count <= 0) continue;
      const broker = new HostSlotBroker({ dir, capacity: Number(capacity), owner: { pid: process.pid, ppid: process.ppid, worktree: '/x', phase: label + '-w' + w } });
      tasks.push(runWorkerLoop(broker, label + '-w' + w, ledgerPath, count, witnessDir));
    }
    await Promise.all(tasks);
    process.exit(0);
  } else if (mode === 'hold-then-wait') {
    const [dir, capacity, slotFile, goFile, pollMs] = rest;
    const opts = { dir, capacity: Number(capacity), owner: { pid: process.pid, ppid: process.ppid, worktree: '/x', phase: 'holder' } };
    if (pollMs) opts.pollMs = Number(pollMs);
    const broker = new HostSlotBroker(opts);
    const lease = await broker.acquire({ phase: 'holder' });
    // Publish atomically: the parent's waitForFile() returns on existence, and a plain
    // writeFileSync creates the file before its bytes land (empty-JSON parse under load).
    fs.writeFileSync(slotFile + '.tmp', JSON.stringify({ pid: process.pid, slot: lease.slot, ports: lease.ports }));
    fs.renameSync(slotFile + '.tmp', slotFile);
    while (!fs.existsSync(goFile)) { await sleep(20); }
    lease.release();
    process.exit(0);
  } else if (mode === 'floor-zero-idle') {
    const [dir, capacity, max, resultFile] = rest;
    const zeroCpus = () => [{ times: { user: 1000, nice: 0, sys: 0, idle: 0, irq: 0 } }];
    const broker = new HostSlotBroker({ dir, capacity: Number(capacity), cpus: zeroCpus, sampleMs: 5, owner: { pid: process.pid, ppid: process.ppid, worktree: '/x', phase: 'floor' } });
    const granted = await broker.acquireUpTo(Number(max), { phase: 'floor' });
    fs.writeFileSync(resultFile + '.tmp', JSON.stringify({ granted: granted.granted }));
    fs.renameSync(resultFile + '.tmp', resultFile);
    granted.release();
    process.exit(0);
  } else if (mode === 'pending-observers') {
    const [dir, capacity, resultFile, goFile, tenantId, acquires, pendingTarget, heldTarget] = rest;
    const brokerDir = path.dirname(process.env.SLOT_BROKER_MODULE);
    const { readQueue } = require(path.join(brokerDir, 'test-admission-queue.js'));
    const { waitFor } = require(path.join(brokerDir, 'wait-for.js'));
    const broker = new HostSlotBroker({
      dir, capacity: Number(capacity), pollMs: 20, sampleMs: 5, floor: 1,
      admitIdleCores: 0, holdIdleCores: 0,
      owner: { pid: process.pid, ppid: process.ppid, worktree: '/x', phase: 'observer', tenantId },
    });
    const pending = [];
    const controller = new AbortController();
    for (let i = 0; i < Number(acquires); i += 1) pending.push(broker.acquire({ phase: tenantId + '-' + i, signal: controller.signal }));
    let maxPending = 0; let maxHeld = 0; let pendingWhileHeld = 0;
    const sample = () => {
      let rows = 0;
      try { rows = readQueue(dir).requests.filter((row) => row.state === 'REQUESTED' && row.tenantId === tenantId).length; } catch { rows = 0; }
      const held = broker.held();
      maxPending = Math.max(maxPending, rows);
      maxHeld = Math.max(maxHeld, held);
      if (rows >= 1 && held >= 1) pendingWhileHeld = Math.max(pendingWhileHeld, rows);
      return maxPending >= Number(pendingTarget) && maxHeld >= Number(heldTarget);
    };
    if (!sample()) await waitFor(sample, { timeoutMs: 60000, intervalMs: 5, label: 'pending/held observations' });
    fs.writeFileSync(resultFile + '.tmp', JSON.stringify({ pid: process.pid, maxPending, maxHeld, pendingWhileHeld }));
    fs.renameSync(resultFile + '.tmp', resultFile);
    await waitFor(() => fs.existsSync(goFile), { timeoutMs: 60000, label: 'observer release signal' });
    // A release signal withdraws unfinished admissions before collecting granted leases.
    // Waiting for all four grants while retaining earlier grants would deadlock peer tenants.
    controller.abort();
    const settledAdmissions = await Promise.allSettled(pending);
    for (const item of settledAdmissions) if (item.status === 'rejected' && item.reason?.name !== 'AbortError') throw item.reason;
    const leases = settledAdmissions.filter((settled) => settled.status === 'fulfilled').map((settled) => settled.value);
    for (const lease of leases) lease.release();
    process.exit(0);
  } else {
    process.stderr.write('unknown mode ' + mode + '\\n');
    process.exit(2);
  }
}

main().catch((error) => { process.stderr.write(String(error && error.stack || error) + '\\n'); process.exit(1); });
`;

function writeWorker(scratchDir) {
  const file = path.join(scratchDir, 'slot-broker-worker.js');
  fs.writeFileSync(file, WORKER_SRC);
  return file;
}

// Every fork()'d worker is tracked,
// both per-test (killed by that test's own t.after()) and in one module-level
// set (killed by a process.on('exit') AND signal-trap backstop) -- so a test
// that throws before its own cleanup, or a whole-process kill from OUTSIDE
// (the perl `alarm` wrapper these files are run under, or a future one) can
// never leave a still-running worker behind. None of these workers are
// spawned `detached` (the `fork()` default), so they stay in this process's
// own process group.
const allTrackedChildren = new Set();

function isChildAlive(child) {
  return child.exitCode === null && child.signalCode === null;
}

function killTracked(set) {
  for (const child of set) {
    if (isChildAlive(child)) {
      try { child.kill('SIGKILL'); } catch { /* expected: already gone */ }
    }
  }
  set.clear();
}

// process.on('exit') only fires on a NORMAL Node shutdown path (or an
// explicit process.exit()) -- it does NOT fire when this process is itself
// killed by an uncaught signal (e.g. the perl `alarm` wrapper's SIGALRM to
// the parent `node --test` process, which is exactly the mechanism that
// orphaned workers before this fix). Trapping the signals this suite is
// actually run under closes that gap; each handler kills tracked children
// THEN re-raises the default behavior via process.exit so the process still
// terminates as the caller expects.
process.on('exit', () => killTracked(allTrackedChildren));
for (const signalName of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGALRM']) {
  process.on(signalName, () => {
    killTracked(allTrackedChildren);
    process.exit(1);
  });
}

function forkTracked(perTestSet, modulePath, args, options) {
  const child = fork(modulePath, args, options);
  perTestSet.add(child);
  allTrackedChildren.add(child);
  child.once('exit', () => {
    perTestSet.delete(child);
    allTrackedChildren.delete(child);
  });
  return child;
}

function slotBrokerEnv() {
  return { ...process.env, SLOT_BROKER_MODULE: path.resolve(__dirname, '../tools/test-slot-broker.js') };
}

function readLedgerLines(ledgerPath) {
  if (!fs.existsSync(ledgerPath)) return [];
  return fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean);
}

// JSON start/end events only; a `DOUBLE-HOLD ...` line is a
// plain-text alarm, read separately by readDoubleHolds().
function readLedger(ledgerPath) {
  return readLedgerLines(ledgerPath).filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
}

function readDoubleHolds(ledgerPath) {
  return readLedgerLines(ledgerPath).filter((line) => line.startsWith('DOUBLE-HOLD'));
}

// Sweep-line max concurrency check: sort start/end events, walk them, track
// the running count of open (started, not yet ended) holds.
// ties break START-FIRST -- a 'start' at
// the exact same ms as an 'end' counts as briefly overlapping, which is the
// conservative (never under-counts a real over-grant) choice.
function maxConcurrentFromLedger(events) {
  const sorted = [...events].sort((a, b) => a.ts - b.ts || (a.event === 'start' ? -1 : 1));
  let current = 0;
  let max = 0;
  for (const event of sorted) {
    if (event.event === 'start') { current += 1; max = Math.max(max, current); }
    else current -= 1;
  }
  return max;
}

// "Port-less growth": a port-less
// lease (resource: { ports: false } -- pure/filesystem/sqlite-writer) grows
// past the port-bearing MAX_PORT_SLOTS-shaped ceiling while the host is idle;
// a port-bearing lease (local-server/browser/platform-service) never does.
// In-process (no fork): `availableParallelism` and `cpus` are both injected,
// so this never depends on the real host's actual core count or load.
test('a 15th port-less lease is granted past a 14-slot port-bearing capacity; a 16th port-bearing lease is refused', async (t) => {
  const dir = makeTmpDir('slot-broker-portless-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Always-idle: sampleIdleCores() diffs two cpus() reads; a constant,
  // ever-growing idle counter reads as fully idle on every call.
  let idle = 0;
  const alwaysIdleCpus = () => { idle += 1000; return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }]; };
  // availableParallelism starts EQUAL to capacity so the first 14 port-less
  // acquires deterministically fill the whole 0..13 range (capacityFor()'s
  // scan wraps a RANDOM start index across its full range -- with a wider
  // range from the start, 14 acquires could land on any 14 of a larger set
  // and leave a gap inside 0..13). It is raised to 16 only for the 15th, so
  // growth past the port-bearing shape is exercised deterministically.
  let apValue = 14;
  const common = { dir, capacity: 14, availableParallelism: () => apValue, cpus: alwaysIdleCpus, sampleMs: 1, admitIdleCores: 1, fairAdmission: false, kill: () => true };
  const holder = new HostSlotBroker({ ...common, owner: { pid: process.pid, ppid: process.ppid, worktree: '/holder-a' } });
  const held = [];
  for (let i = 0; i < 14; i += 1) held.push(await holder.acquire({ resource: { ports: false } }));
  assert.equal(holder.held(), 14, 'setup: 14 port-less holders occupy every port-bearing-shaped slot');
  assert.deepEqual([...held.map((lease) => lease.slot)].sort((a, b) => a - b), Array.from({ length: 14 }, (_, i) => i), 'the 14 holders occupy exactly slots 0..13');

  apValue = 16;
  // The 15th lease is obtained THROUGH
  // TestResourceScheduler (a 'pure' resource class), not by calling
  // broker.acquire() directly -- this is the real caller shape every test
  // runner uses, and it is the exact path F1 fixed (the scheduler now derives
  // resource.ports from the resource class instead of leaving it undefined,
  // which used to default port-bearing inside the broker).
  const scheduler = new TestResourceScheduler({ maxConcurrent: 4, slotBroker: holder });
  const fifteenthLease = await scheduler.acquire({ id: 'portless-through-scheduler', resources: ['pure'] });
  assert.equal(holder.held(), 15, 'a 15th port-less lease, obtained through TestResourceScheduler, is granted past the 14-slot port-bearing capacity');
  const heldSlots = HostSlotBroker.inspect(dir).filter((entry) => entry.pid === process.pid).map((entry) => entry.slot);
  assert.ok(heldSlots.some((slot) => slot >= 14), 'the scheduler-obtained 15th lease claims a slot beyond the port-bearing range');
  held.push({ release: () => { fifteenthLease.release(); return true; } });

  const waiter = new HostSlotBroker({ ...common, admissionTimeoutMs: 300, /* timing-keep: one-sided; all 14 port slots stay held until after the rejection, so only this deadline settles acquire */ pollMs: 20, owner: { pid: process.pid + 1, ppid: process.ppid, worktree: '/holder-a-waiter' } });
  await assert.rejects(
    waiter.acquire({ resource: { ports: true } }),
    (error) => error.code === 'TEST_RESOURCE_ADMISSION_TIMEOUT',
    'a 16th port-bearing lease is refused: every port-bearing-range slot (0..13) is held',
  );

  for (const lease of held) lease.release();
});

test('host-wide capacity holds under a real over-grant-possible scenario (capacity 2, 3 processes x up to 3 concurrent leases each)', async (t) => {
  const children = new Set();
  t.after(() => killTracked(children));
  const scratch = makeTmpDir('slot-broker-ac1b-');
  const dir = path.join(scratch, 'slots');
  const workerFile = writeWorker(scratch);
  const capacity = 2;
  const totalPerRunner = 40;
  const concurrency = 3; // 3 processes x 3 concurrent workers = up to 9 simultaneous demand against capacity 2
  const env = slotBrokerEnv();

  const ledgers = [0, 1, 2].map((n) => path.join(scratch, `ledger-${n}.jsonl`));
  const runners = ledgers.map((ledgerPath, n) => forkTracked(children, workerFile, ['runner', dir, String(capacity), ledgerPath, String(totalPerRunner), `runner-${n}`, String(concurrency)], { env, stdio: 'inherit' }));

  const exits = await Promise.all(runners.map((child) => new Promise((resolve) => child.once('exit', (code) => resolve(code)))));

  // PRIMARY (causal) check first, so a real double-hold reports itself rather
  // than surfacing as a bare non-zero exit code.
  const doubleHolds = ledgers.flatMap(readDoubleHolds);
  assert.deepEqual(doubleHolds, [], `no worker may ever read back another process's stamp from <dir>/witness/<slot> -- each of these lines is a causally-observed double-hold:\n${doubleHolds.join('\n')}`);

  for (const code of exits) assert.equal(code, 0);

  const allEvents = ledgers.flatMap(readLedger);
  const starts = allEvents.filter((e) => e.event === 'start').length;
  const ends = allEvents.filter((e) => e.event === 'end').length;
  assert.equal(starts, 3 * totalPerRunner, 'every one of the 120 acquire/work/release cycles must have started (and each ran the witness handshake)');
  assert.equal(ends, 3 * totalPerRunner, 'every one of the 120 cycles must have completed (released)');
  // SECONDARY, one-sided: with 'end' logged before release(), each logged
  // interval is a strict subset of the true hold, so this can only under-count.
  assert.ok(maxConcurrentFromLedger(allEvents) <= capacity, `max concurrent must be <= capacity ${capacity} -- an over-grant IS possible here if the broker is broken (up to 9 simultaneous demand)`);
});

// Timed from the PARENT, not
// inferred after the fact. A pinned holder keeps the directory non-empty for
// the whole test (so "inspect() returns []" can never be mistaken for "the
// dead row is gone"); a victim takes the only other slot and is SIGKILLed;
// a survivor then contends for a slot, which can only succeed once its own
// claim attempt reaps the victim's now-dead-owner slot.
test('a survivor reclaims the dead holder slot while the pinned holder keeps its slot', async (t) => {
  const children = new Set();
  t.after(() => killTracked(children));
  const scratch = makeTmpDir('slot-broker-t3-');
  const dir = path.join(scratch, 'slots');
  const workerFile = writeWorker(scratch);
  const capacity = 2;
  const pollMs = 50;
  const env = slotBrokerEnv();

  const pinnedSlotFile = path.join(scratch, 'pinned.json');
  const pinnedGoFile = path.join(scratch, 'pinned.go');
  const pinned = forkTracked(children, workerFile, ['hold-then-wait', dir, String(capacity), pinnedSlotFile, pinnedGoFile, String(pollMs)], { env, stdio: 'inherit' });
  await waitForFile(pinnedSlotFile);

  const victimSlotFile = path.join(scratch, 'victim.json');
  const victimGoFile = path.join(scratch, 'victim.go'); // never written -- the victim is killed, not released
  const victim = forkTracked(children, workerFile, ['hold-then-wait', dir, String(capacity), victimSlotFile, victimGoFile, String(pollMs)], { env, stdio: 'inherit' });
  await waitForFile(victimSlotFile);
  const victimInfo = JSON.parse(fs.readFileSync(victimSlotFile, 'utf8'));

  // Capacity is now externally full: pinned + victim occupy both of the 2 slots.
  assert.equal(HostSlotBroker.inspect(dir).length, 2);

  victim.kill('SIGKILL');
  await new Promise((resolve) => victim.once('exit', () => resolve()));

  const survivorSlotFile = path.join(scratch, 'survivor.json');
  const survivorGoFile = path.join(scratch, 'survivor.go');
  const survivor = forkTracked(children, workerFile, ['hold-then-wait', dir, String(capacity), survivorSlotFile, survivorGoFile, String(pollMs)], { env, stdio: 'inherit' });

  await waitFor(() => fs.existsSync(survivorSlotFile), { label: 'survivor claim' });
  const survivorInfo = JSON.parse(fs.readFileSync(survivorSlotFile, 'utf8'));
  const pinnedInfo = JSON.parse(fs.readFileSync(pinnedSlotFile, 'utf8'));
  const rows = HostSlotBroker.inspect(dir);
  assert.equal(rows.some((row) => row.pid === victimInfo.pid), false, 'dead ownership must be gone');
  assert.equal(survivorInfo.slot, victimInfo.slot, 'the survivor must reclaim the only available slot');
  assert.notEqual(survivorInfo.slot, pinnedInfo.slot, 'live pinned ownership must not be displaced');
  assert.deepEqual(new Set(rows.map((row) => row.pid)), new Set([pinnedInfo.pid, survivorInfo.pid]));

  fs.writeFileSync(pinnedGoFile, '1');
  fs.writeFileSync(survivorGoFile, '1');
  const exits = await Promise.all([pinned, survivor].map((child) => new Promise((resolve) => child.once('exit', (code) => resolve(code)))));
  for (const code of exits) assert.equal(code, 0);
});

test('two runner processes sharing one dir get disjoint port blocks', async (t) => {
  const children = new Set();
  t.after(() => killTracked(children));
  const scratch = makeTmpDir('slot-broker-ac1e-');
  const dir = path.join(scratch, 'slots');
  const workerFile = writeWorker(scratch);
  const env = slotBrokerEnv();
  const slotFileA = path.join(scratch, 'slot-a.json');
  const slotFileB = path.join(scratch, 'slot-b.json');
  const goFile = path.join(scratch, 'go');

  const holderA = forkTracked(children, workerFile, ['hold-then-wait', dir, '4', slotFileA, goFile], { env, stdio: 'inherit' });
  await waitForFile(slotFileA);
  const holderB = forkTracked(children, workerFile, ['hold-then-wait', dir, '4', slotFileB, goFile], { env, stdio: 'inherit' });
  await waitForFile(slotFileB);

  const a = JSON.parse(fs.readFileSync(slotFileA, 'utf8'));
  const b = JSON.parse(fs.readFileSync(slotFileB, 'utf8'));
  assert.notEqual(a.slot, b.slot);
  assert.notEqual(a.ports.start, b.ports.start);
  const overlap = a.ports.start <= b.ports.end && b.ports.start <= a.ports.end;
  assert.equal(overlap, false, `port blocks must be disjoint: ${JSON.stringify(a.ports)} vs ${JSON.stringify(b.ports)}`);

  fs.writeFileSync(goFile, '1');
  const exits = await Promise.all([holderA, holderB].map((child) => new Promise((resolve) => child.once('exit', (code) => resolve(code)))));
  for (const code of exits) assert.equal(code, 0);
});

test('with a fake sampler reporting 0 idle, a runner still finishes (floor)', async (t) => {
  const children = new Set();
  t.after(() => killTracked(children));
  const scratch = makeTmpDir('slot-broker-ac1c-');
  const dir = path.join(scratch, 'slots');
  const workerFile = writeWorker(scratch);
  const env = slotBrokerEnv();
  const resultFile = path.join(scratch, 'result.json');
  const child = forkTracked(children, workerFile, ['floor-zero-idle', dir, '4', '3', resultFile], { env, stdio: 'inherit' });
  const code = await new Promise((resolve) => child.once('exit', (c) => resolve(c)));
  assert.equal(code, 0);
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  assert.equal(result.granted, 1, '0 idle admits only the floor slot, and the runner still finishes rather than hanging');
});


test('registered detached child keeps its dead owner slot until the child exits', async (t) => {
  const scratch = makeTmpDir('broker-owner-crash-');
  const dir = path.join(scratch, 'slots');
  const release = path.join(scratch, 'child.release');
  const ready = path.join(scratch, 'owner.ready');
  const childReady = path.join(scratch, 'child.ready');
  const worker = path.join(scratch, 'owner-worker.js');
  fs.writeFileSync(worker, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const base = path.dirname(process.env.SLOT_BROKER_MODULE);
const { HostSlotBroker } = require(process.env.SLOT_BROKER_MODULE);
const { ChildProcessRegistry } = require(path.join(base, 'test-process-launcher'));
const { waitFor } = require(path.join(base, 'wait-for'));
const [mode, dir, release, ready, childReady] = process.argv.slice(2);
(async () => {
  if (mode === 'child') {
    fs.writeFileSync(childReady, 'ready');
    await waitFor(() => fs.existsSync(release), { timeoutMs: 120000, label: 'fixture child release' });
    process.exit(0);
  }
  const registry = new ChildProcessRegistry({ registryPath: path.join(path.dirname(ready), 'children.json') });
  const broker = new HostSlotBroker({ dir, capacity: 1, owner: {
    pid: process.pid, ppid: process.ppid, worktree: path.dirname(ready), processRegistry: registry.ownershipDescriptor(),
  } });
  const lease = await broker.acquire();
  registry.register({ id: 'held-child' });
  const child = fork(__filename, ['child', dir, release, ready, childReady], {
    detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: process.env,
  });
  registry.markSpawned('held-child', child.pid, { pgid: child.pid, detached: process.platform !== 'win32' });
  await waitFor(() => fs.existsSync(childReady), { label: 'child ready' });
  fs.writeFileSync(ready + '.tmp', JSON.stringify({ ownerPid: process.pid, childPid: child.pid, slot: lease.slot }));
  fs.renameSync(ready + '.tmp', ready);
  await new Promise(() => {});
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
  const tracked = new Set();
  const abort = new AbortController();
  let info;
  let claim;
  let claimPromise;
  t.after(async () => {
    fs.writeFileSync(release, 'release');
    abort.abort();
    await claimPromise?.catch(() => {});
    claim?.release();
    killTracked(tracked);
    if (info) await waitFor(() => {
      try { process.kill(info.childPid, 0); return false; }
      catch (error) { return error.code === 'ESRCH'; }
    }, { label: 'fixture child exit' });
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  const owner = forkTracked(tracked, worker, ['owner', dir, release, ready, childReady], {
    env: { ...slotBrokerEnv(), NODE_TEST_CONTEXT: undefined }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  await waitForFile(ready);
  info = JSON.parse(fs.readFileSync(ready, 'utf8'));
  const ownerExited = new Promise(resolve => owner.once('exit', resolve));
  owner.kill('SIGKILL'); // deliberate failure of this private fixture owner only
  await ownerExited;
  const survivor = new HostSlotBroker({ dir, capacity: 1, owner: {
    pid: process.pid, ppid: process.ppid, worktree: '/fixture-survivor',
  } });
  let observedBlocked;
  const blocked = new Promise(resolve => { observedBlocked = resolve; });
  const sleep = survivor._sleep.bind(survivor);
  survivor._sleep = (...args) => { observedBlocked(); return sleep(...args); };
  let granted = false;
  claimPromise = survivor.acquire({ signal: abort.signal }).then(value => { granted = true; claim = value; return value; });
  await Promise.race([blocked, claimPromise]);
  assert.equal(granted, false, 'live registered child must retain its dead owner capacity');
  assert.equal(HostSlotBroker.inspect(dir)[0].pid, info.ownerPid);
  fs.writeFileSync(release, 'release');
  const recovered = await claimPromise;
  assert.equal(recovered.slot, info.slot);
  assert.equal(HostSlotBroker.inspect(dir)[0].pid, process.pid);
});

// "multi-process meta-contract": with REAL
// processes sharing one broker directory, each process's own HostSlotBroker
// INSTANCE keeps at most ONE pending global admission while it holds more than
// one lease concurrently (a burst of simultaneous REQUESTED rows from a few
// callers, each dispatching several pending acquires).
// Observations are counts (peak pending rows of this instance's own tenant,
// peak held leases) -- never elapsed-time thresholds, and no CPU load is
// generated; the idle gate is off by construction so directory capacity alone
// decides admission.
test('real processes keep one pending global admission per instance while several leases are held', async (t) => {
  const children = new Set();
  const scratch = makeTmpDir('slot-broker-pending-');
  const dir = path.join(scratch, 'slots');
  const workerFile = writeWorker(scratch);
  const env = slotBrokerEnv();
  const capacity = 4;
  const parentBroker = new HostSlotBroker({
    dir, capacity, admitIdleCores: 0, holdIdleCores: 0, pollMs: 20, sampleMs: 5, floor: 1,
    owner: { pid: process.pid, ppid: process.ppid, worktree: '/pending-parent', tenantId: 'pending-parent' },
  });
  const parentLeases = [
    await parentBroker.acquire({ phase: 'pending-parent-1' }),
    await parentBroker.acquire({ phase: 'pending-parent-2' }),
  ];
  t.after(() => {
    killTracked(children);
    for (const lease of parentLeases) lease.release();
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  assert.equal(parentBroker.held(), 2, 'setup: this process holds two of the four slots for the whole run');

  const resultA = path.join(scratch, 'observer-a.json');
  const resultB = path.join(scratch, 'observer-b.json');
  const goA = path.join(scratch, 'observer-a.go');
  const goB = path.join(scratch, 'observer-b.go');

  // Observer A takes the two free slots and keeps them: its remaining two
  // acquires must wait, and only ONE of them may hold a global REQUESTED row.
  const observerA = forkTracked(children, workerFile, ['pending-observers', dir, String(capacity), resultA, goA, 'obs-a', '4', '1', '2'], { env, stdio: 'inherit' });
  await waitForFile(resultA);
  const observedA = JSON.parse(fs.readFileSync(resultA, 'utf8'));
  assert.equal(HostSlotBroker.inspect(dir).length, 4, 'parent 2 + observer A 2 physical slots are really held');
  assert.ok(observedA.maxHeld >= 2, `observer A must hold more than one lease at once, got ${JSON.stringify(observedA)}`);
  assert.equal(observedA.maxPending, 1, `at most one pending global admission per instance, got ${JSON.stringify(observedA)}`);
  assert.ok(observedA.pendingWhileHeld >= 1, 'a pending admission coexisted with a held lease');

  // Observer B runs against the now-full directory: all four of its acquires
  // are genuinely waiting, and it owns nothing physically.
  const observerB = forkTracked(children, workerFile, ['pending-observers', dir, String(capacity), resultB, goB, 'obs-b', '4', '1', '0'], { env, stdio: 'inherit' });
  await waitForFile(resultB);
  const observedB = JSON.parse(fs.readFileSync(resultB, 'utf8'));
  assert.equal(observedB.maxPending, 1, `at most one pending global admission per instance, got ${JSON.stringify(observedB)}`);
  assert.equal(observedB.maxHeld, 0, 'observer B holds no lease while every slot is taken');
  const holders = HostSlotBroker.inspect(dir);
  assert.equal(holders.length, 4, 'only the real holders own slots');
  assert.equal(holders.some((holder) => holder.pid === observerB.pid), false, 'pending admission owns no physical slot');

  // Hand the slots over: release this process's two, let observer A finish and
  // exit, then let observer B drain.
  for (const lease of parentLeases) lease.release();
  fs.writeFileSync(goA, '1');
  const exitA = await new Promise((resolve) => observerA.once('exit', resolve));
  assert.equal(exitA, 0, 'observer A cancels unfinished admissions and releases every granted lease');
  fs.writeFileSync(goB, '1');
  const exitB = await new Promise((resolve) => observerB.once('exit', resolve));
  assert.equal(exitB, 0, 'observer B cancels unfinished admissions and releases every granted lease');
  assert.equal(HostSlotBroker.inspect(dir).length, 0, 'every real process gave its physical ownership back');
});
