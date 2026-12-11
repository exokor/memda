'use strict';
const S = require('../state');
const makeTmp = require('../parts/01-make-tmp');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



// A burst of simultaneous REQUESTED rows from a handful of
// callers dispatched a fraction of the pending acquires per instance. The fix is one pending
// GLOBAL acquire per HostSlotBroker instance; held leases stay fully concurrent.
test('concurrent acquires on one instance are ONE pending global admission and keep full held width', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capacity = 2;
 // A foreign holder keeps BOTH slots, so every entry of the instance under
 // test has to wait for global admission.
  const holder = new S.HostSlotBroker({
    dir, capacity, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 21001, ppid: 1, worktree: '/holder-fifo', tenantId: 'holder-fifo' },
  });
  const held = await holder.acquire({ phase: 'hold', resource: { cpuSlots: 2, memoryBytes: 20 } });
  const broker = new S.HostSlotBroker({
    dir, capacity, memoryBudgetBytes: 1000, defaultMemoryBytes: 10, kill: makeTmp.alwaysAliveKill(),
    cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5, admissionTimeoutMs: 100_000,
    owner: { pid: 21002, ppid: 1, worktree: '/fifo', tenantId: 'fifo-tenant' },
  });
  const parked = makeTmp.deferredSleeps(broker);
  const first = broker.acquire({ phase: 'first' });
  const firstEntry = broker._localAcquireActive;
  const second = broker.acquire({ phase: 'second' });
  const third = broker.acquire({ phase: 'third' });
 // Everything up to the head's first poll is synchronous, so no waiting is
 // needed to observe the serialized state.
  const [secondEntry, thirdEntry] = broker._localAcquireQueue;
  assert.ok(firstEntry, 'the head is dispatched, not queued');
  assert.equal(parked.length, 1, 'exactly one pending global admission loop may run per instance');
  assert.equal(broker._localAcquireQueue.length, 2, 'the other two callers stay in the private FIFO');
  assert.equal(broker._localAcquireActive, firstEntry, 'the FIFO head is the sole dispatched entry');
  assert.deepEqual([secondEntry.state, thirdEntry.state], ['queued', 'queued']);
  const rows = S.readQueue(dir).requests.filter((row) => row.state === 'REQUESTED' && row.tenantId === broker.tenantId);
  assert.deepEqual(rows.map((row) => row.id), [firstEntry.requestId], 'one pending global REQUESTED row per instance');

  held.release();
  parked.shift().resolve(); // let the head re-poll: both slots are free now
  const firstLease = await first;
  const secondLease = await second; // dispatched the moment `first` settled
  assert.equal(broker.held(), 2, 'two leases are held at once without releasing the first (full width retained)');
  assert.notEqual(firstLease.slot, secondLease.slot);
  assert.equal(broker._localAcquireQueue.length, 0);

 // The last follower is now the head and parks: the directory is genuinely
 // full with the two leases above still held (no permit is retained past
 // admission settlement, so a holder never blocks its own successor -- but
 // real capacity still does).
  await S.waitFor(() => parked.length >= 1, { label: 'third entry parked' });
  assert.equal(broker._localAcquireActive, thirdEntry, 'FIFO order preserved: the middle entry was served before the last one');
  assert.equal(secondEntry.state, 'settled');
  firstLease.release();
  parked.shift().resolve(); // parked by the third entry's first poll, re-polls once a slot frees
  const thirdLease = await third;
  assert.equal(broker.held(), 2);
  thirdLease.release();
  secondLease.release();
  assert.equal(broker.held(), 0);
});

test('aborting a QUEUED follower rejects it once, never registers a shared row, and never strands the queue', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holder = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 22001, ppid: 1, worktree: '/holder-qabort', tenantId: 'holder-qabort' },
  });
  const held = await holder.acquire({ phase: 'hold' });
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5,
    admissionTimeoutMs: 100_000, owner: { pid: 22002, ppid: 1, worktree: '/qabort', tenantId: 'qabort-tenant' },
  });
  const parked = makeTmp.deferredSleeps(broker);
  const controller = new AbortController();
  const signal = controller.signal;
 // Listener bookkeeping: the private queue attaches exactly one listener for a
 // queued entry and detaches it again -- a listener left behind could fire
 // after the promise settled.
  let attached = 0; let detached = 0;
  const addEventListener = signal.addEventListener.bind(signal);
  const removeEventListener = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...args) => { attached += 1; return addEventListener(...args); };
  signal.removeEventListener = (...args) => { detached += 1; return removeEventListener(...args); };

  const first = broker.acquire({ phase: 'first' });
  const firstEntry = broker._localAcquireActive;
  const middle = broker.acquire({ phase: 'middle', signal });
  const last = broker.acquire({ phase: 'last' });
  const [middleEntry, lastEntry] = broker._localAcquireQueue;
  assert.equal(middleEntry.state, 'queued');
  assert.equal(lastEntry.state, 'queued');
  assert.equal(attached, 1, 'a queued entry attaches exactly one abort listener');
  assert.equal(parked.length, 1, 'the queued followers run no global admission loop of their own');

  let rejections = 0;
  const settledMiddle = middle.then(() => 'resolved', (error) => { rejections += 1; return error; });
  controller.abort();
  const middleError = await settledMiddle;
  assert.equal(rejections, 1, 'a queued abort settles its caller exactly once');
  assert.equal(middleError.name, 'AbortError');
  assert.equal(detached, 1, 'the queued listener is removed on abort');
  assert.deepEqual(broker._localAcquireQueue, [lastEntry], 'the aborted entry leaves the private FIFO, the successor stays');
  assert.equal(broker._localAcquireActive, firstEntry, 'the aborted follower never became the active entry');
  assert.equal(S.readQueue(dir).requests.some((row) => row.id === middleEntry.requestId), false, 'a queued abort never registers a global row');
  assert.equal(fs.existsSync(path.join(dir, `.admission-cancel-${middleEntry.requestId}`)), false, 'nothing to cancel: the entry never reached global admission');
  assert.equal(fs.readdirSync(dir).filter((entry) => /^\d+$/.test(entry)).length, 1, 'no physical ownership was created for the aborted entry');

 // The successor still gets its turn: this is the "never strand the queue"
 // half of the abort contract.
  held.release();
  parked.shift().resolve();
  const firstLease = await first;
  assert.equal(broker.held(), 1);
  await S.waitFor(() => parked.length >= 1, { label: 'last entry parked' });
  assert.equal(broker._localAcquireActive, lastEntry, 'the successor is dispatched after the aborted follower is gone');
  firstLease.release();
  parked.shift().resolve();
  const lastLease = await last;
  assert.equal(broker.held(), 1);
  lastLease.release();
});

test('aborting the ACTIVE head keeps the existing global cleanup and frees the private turn', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holder = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 23001, ppid: 1, worktree: '/holder-aabort', tenantId: 'holder-aabort' },
  });
  const held = await holder.acquire({ phase: 'hold' });
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5,
    admissionTimeoutMs: 100_000, owner: { pid: 23002, ppid: 1, worktree: '/aabort', tenantId: 'aabort-tenant' },
  });
  const parked = makeTmp.deferredSleeps(broker);
  const controller = new AbortController();
  const first = broker.acquire({ phase: 'first', signal: controller.signal });
  const firstEntry = broker._localAcquireActive;
  const second = broker.acquire({ phase: 'second' });
  const secondEntry = broker._localAcquireQueue[0];
  assert.equal(parked.length, 1);
  assert.equal(S.readQueue(dir).requests.filter((row) => row.id === firstEntry.requestId).length, 1, 'the active entry registered its global row');

  controller.abort();
  const error = await first.catch((e) => e);
  assert.equal(error.name, 'AbortError');
  parked.shift(); // the aborted head's own park (already rejected) -- not an observation of a successor
  assert.equal(broker._localAcquireActive, secondEntry, 'the private turn is freed by the active entry\'s own settlement, not by a lease release');
  const rows = S.readQueue(dir).requests;
  assert.equal(rows.some((row) => row.id === firstEntry.requestId), false, 'the aborted head\'s shared row is cleaned up exactly as before');

 // The successor is now the active entry and polls while the directory is
 // still full -- the turn moved on without waiting for any lease release.
  await S.waitFor(() => parked.length >= 1, { label: 'successor parked' });
  assert.equal(broker._localAcquireActive, secondEntry);
  held.release();
  parked.shift().resolve();
  const lease = await second;
  assert.equal(broker.held(), 1);
  assert.equal(lease.slot, 0);
  lease.release();
});

test('a failed admission releases the private turn; the next follower still runs and nothing leaks', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let failOnce = true;
  const wrapped = Object.create(fs);
  wrapped.renameSync = (from, to) => {
    if (failOnce && String(to).endsWith('.admission-queue.json')) {
      failOnce = false;
      const error = new Error('disk full'); error.code = 'ENOSPC'; throw error;
    }
    return fs.renameSync(from, to);
  };
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, memoryBudgetBytes: 100, defaultMemoryBytes: 10, fs: wrapped,
    kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5,
    owner: { pid: 24001, ppid: 1, worktree: '/reject', tenantId: 'reject-tenant' },
  });
  const first = broker.acquire({ phase: 'first' });
  const second = broker.acquire({ phase: 'second' });
  const error = await first.catch((e) => e);
  assert.match(String(error.message), /disk full/);
 // The follower must still be dispatched and granted: an admission rejection
 // releases the private turn (never a stranded waiter, never a held permit).
  const lease = await second;
  assert.equal(lease.slot, 0);
  assert.equal(broker.held(), 1);
  assert.equal(fs.readdirSync(dir).filter((entry) => /^\d+$/.test(entry)).length, 1, 'the failed entry left no physical ownership behind');
  lease.release();
});

test('acquire() captures the normalized request once, before the caller can mutate its options', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holder = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 25001, ppid: 1, worktree: '/holder-mut', tenantId: 'holder-mut' },
  });
  const held = await holder.acquire({ phase: 'hold' });
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, memoryBudgetBytes: 100, defaultMemoryBytes: 10, kill: makeTmp.alwaysAliveKill(),
    cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5, admissionTimeoutMs: 100_000,
    owner: { pid: 25002, ppid: 1, worktree: '/mut', tenantId: 'mut-tenant' },
  });
  const parked = makeTmp.deferredSleeps(broker);
  const resource = { cpuSlots: 1, memoryBytes: 10 };
  const pending = broker.acquire({ phase: 'mut', resource });
  assert.ok(broker._localAcquireActive, 'the head is dispatched without waiting for the caller to mutate its options');
  resource.cpuSlots = 99; // would be invalid for this capacity if re-read at dispatch
  resource.memoryBytes = 1; // would silently change the vector if re-read
  assert.deepEqual(broker._localAcquireActive.request, { cpuSlots: 1, memoryBytes: 10, ports: true }, 'the request is captured, not re-derived, at dispatch');
  assert.equal(parked.length, 1);
  held.release();
  parked.shift().resolve();
  const lease = await pending;
  assert.deepEqual(lease.resource, { cpuSlots: 1, memoryBytes: 10, ports: true });
  lease.release();
});

// TWO clocks. `requestedAt` starts at the public call (so the private
// FIFO wait is inside waitedMs and the wait line); the existing host-contention
// clock (`started`) starts when the entry is dispatched to global admission, so
// a follower gets the SAME admissionTimeoutMs budget its predecessors had --
// never a longer one, and never one consumed while it was merely local.
test('the private FIFO wait is inside waitedMs/warnings while the host budget restarts at dispatch', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holder = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 26001, ppid: 1, worktree: '/holder-clock', tenantId: 'holder-clock' },
  });
  const held = await holder.acquire({ phase: 'hold' });
  let now = 1_000_000;
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5,
    admissionTimeoutMs: 1000, admissionHardCeilingMs: 60_000, now: () => now,
    owner: { pid: 26002, ppid: 1, worktree: '/clock', tenantId: 'clock-tenant' },
  });
 // One poll costs 6 s of injected time: the head (behind a directory that is
 // genuinely full) exhausts its 1 s host budget on its second poll, which is
 // exactly the pre-existing behaviour for a real contention wait. The advance
 // is deferred by one microtask so BOTH public acquire() calls below land in
 // the same synchronous block with the same `requestedAt` (the follower's
 // wall wait is then exactly the head's dispatch delay).
  broker._sleep = async () => { await Promise.resolve(); now += 6000; };
  let captured = '';
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { captured += String(chunk); return true; };
  let headError; let followerError;
  try {
    const head = broker.acquire({ phase: 'head' });
    const follower = broker.acquire({ phase: 'follower' });
    headError = await head.catch((error) => error);
    followerError = await follower.catch((error) => error);
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.equal(headError.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  assert.equal(headError.details.waitedMs, 6000, 'the head waited on host contention, not on the local FIFO');
  assert.equal(headError.details.admissionMs, 6000, 'the head\'s host clock ran from its dispatch');
  assert.equal(followerError.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  assert.equal(followerError.details.waitedMs, 12_000, 'the follower\'s wall wait includes the private FIFO wait');
  assert.equal(followerError.details.admissionMs, 6000, 'the follower\'s host budget restarts at dispatch -- one 6 s poll step, not two');
 // ...and the wait line shows the same two clocks: the private wait is in
 // "waited", the host budget is only just starting at dispatch.
  assert.match(captured, /waited 6s \(admission clock 0s\)/, captured);
  assert.equal(followerError.details.reason, 'admission-budget', 'no new/timeout reason was introduced');
  held.release();
});

test('acquireUpTo routes its first awaited grant through the FIFO, keeps growth direct, and retains no permit', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({
    dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5,
    owner: { pid: 27001, ppid: 1, worktree: '/grow', tenantId: 'grow-tenant' },
  });
  const parked = makeTmp.deferredSleeps(broker);
  const grow = await broker.acquireUpTo(2, { phase: 'grow' });
  assert.equal(grow.granted, 2, 'the first await goes through the private FIFO, the extra grows directly');
  assert.equal(broker.held(), 2);
  assert.equal(broker._localAcquireActive, null, 'the private admission turn is released at settlement, never retained until lease release');
  assert.equal(broker._localAcquireQueue.length, 0);
  assert.equal(parked.length, 0, 'opportunistic growth never parks a pending admission of its own');
  const third = await broker.acquire({ phase: 'third' });
  assert.equal(broker.held(), 3, 'a later acquire is served while the acquireUpTo grant is still held (no serialization of execution)');
  assert.equal(broker._localAcquireActive, null);
  third.release();
  grow.release();
  assert.equal(broker.held(), 0);
});

// An instrument-first probe of the EXISTING selectedAt stamp
// policy -- set on a selected-but-unclaimed head, cleared once it is no longer
// selected. Nothing about protected-head selection, expiry, or fairness changes
// here; the probe just records the current transitions deterministically.
test('probe: selectedAt is set on the selected-unclaimed head and cleared once it stops being selected', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = 7_000_000;
  const broker = new S.HostSlotBroker({
    dir, capacity: 2, memoryBudgetBytes: 100, defaultMemoryBytes: 10, now: () => now, kill: makeTmp.alwaysAliveKill(),
    owner: { pid: 28001, ppid: 1, worktree: '/probe', tenantId: 'probe-tenant' },
  });
  const row = (id, tenantId, ticket, resource) => makeTmp.scoped({
    id, ticket, state: 'REQUESTED', tenantId, runId: 'probe-run', pid: 28_100 + ticket, resource, exclusive: null,
    bypasses: 0, bypassAllowance: 2, protected: false, attemptingAt: now,
  });
  S.writeQueue(dir, {
    version: 1,
    nextTicket: 3,
    requests: [
      row('head-t1', 'probe-t1', 1, { cpuSlots: 1, memoryBytes: 10 }),
      row('probe-t2', 'probe-t2', 2, { cpuSlots: 1, memoryBytes: 10 }),
    ],
  });
  const request = broker._resourceRequest({ cpuSlots: 1, memoryBytes: 10 });
  assert.equal(broker._fairAttempt('probe-t2', 'probe', request, null, { now }), null, 'the caller is not the head, so it claims nothing');
  let queue = S.readQueue(dir);
  assert.equal(broker._lastSelection.selected.id, 'head-t1', 'the peer head was the selection');
  assert.equal(queue.requests.find((item) => item.id === 'head-t1').selectedAt, now, 'SET: the selected-unclaimed head is stamped');
  assert.equal(queue.requests.find((item) => item.id === 'probe-t2').selectedAt, null);

 // Same head, now too large to fit: it is no longer selectable, so the stamp
 // must clear (this is the flap the incident census observed; the probe only
 // records it).
  const mutated = S.readQueue(dir);
  mutated.requests.find((item) => item.id === 'head-t1').resource = { cpuSlots: 1, memoryBytes: 10_000 };
  mutated.requests.find((item) => item.id === 'probe-t2').resource = { cpuSlots: 1, memoryBytes: 10_000 };
  S.writeQueue(dir, mutated);
  assert.equal(broker._fairAttempt('probe-t2', 'probe', request, null, { now }), null, 'nothing fits, so nothing is granted');
  queue = S.readQueue(dir);
  assert.equal(queue.requests.find((item) => item.id === 'head-t1').selectedAt, null, 'CLEARED: a head that stops fitting loses its stamp');
});

// ---------------------------------------------------------------------------
// Unverified-retirement cleanup safety.
//
// These cases PIN the contract at the three UNVERIFIED disposal sites. They
// were RED against the unsafe PRIOR baseline -- recursive disposal at each of
// those sites -- as causal witnesses, and now hold against the fixed source.
// They are not repair qualification:
// (a) _verifiedRemove's failed-rename cleanup,
// (b) _verifiedRemove's successful-restoration cleanup,
// (c) _sweepStaleStaging's entry removal.
// All three must dispose only via NON-RECURSIVE `this.fs.rmdirSync(dir)`, so a
// populated / malformed / inaccessible / symlinked / contended entry is
// RETAINED rather than recursively unlinked, and a failed renameSync reporting
// ENOENT counts as a completed removal only when the original dirPath is really
// gone (lstat). _verifiedRemove's matching post-rename owner deletion -- the
// VERIFIED path -- stays UNCHANGED and still recursive-rm's its own private
// container; _claimDir's own-staging cleanup is out of scope.
//
// Every world is a private os.tmpdir() tree, every fs hook is injected per
// broker (never a global patch) and scoped to one path, and every world is
// removed in a finally. No sleeps, no wall-clock budgets, no captured
// stdout/stderr: a synthetic source warning may still appear on stderr.
// ---------------------------------------------------------------------------

S.RETIRE_T0 = Date.parse('2024-01-01T00:00:00.000Z');

// (a1) A failed renameSync whose own EMPTY destination container vanished is
// ENOENT with the source still exactly where it was. Reporting that as a
// completed removal loses the claim's identity: the canonical stamp stays on
// disk while the caller believes it is gone.
test('(a1): a failed rename whose own empty container vanished reports false and leaves the canonical claim byte-identical', () => {
  const world = makeTmp.makeRetireWorld();
  try {
    const canonical = path.join(world, '0');
    const record = makeTmp.retireRecord(900, 'd');
    makeTmp.publishClaim(canonical, record);
    const before = makeTmp.claimBytes(canonical);
    let removedOwnContainer = false;
    let actualErrno = null;
    const wrapped = Object.create(fs);
    wrapped.renameSync = (from, to) => {
      assert.equal(from, canonical, 'the seam must be the canonical claim rename');
      const container = path.dirname(to);
      assert.equal(path.dirname(container), world);
      assert.match(path.basename(container), /^\.dead-/);
      fs.rmdirSync(container); // our own EMPTY container only, never the claim
      removedOwnContainer = true;
      try { return fs.renameSync(from, to); } catch (error) { actualErrno = error.code; throw error; }
    };
    const broker = makeTmp.retireBroker(world, wrapped, record);
    assert.equal(fs.existsSync(canonical), true, 'precondition: the canonical claim is on disk before the removal attempt');
    const removed = broker._verifiedRemove(canonical, record);
    assert.equal(removedOwnContainer, true, 'the interleaving must have removed only the empty destination container');
    assert.equal(actualErrno, 'ENOENT', 'the real rename must have failed ENOENT (missing destination parent)');
 // Identity first: the claim is still there, byte for byte.
    assert.equal(fs.existsSync(canonical), true, 'a rename that never landed is not a removal');
    assert.equal(makeTmp.claimBytes(canonical), before, 'the canonical owner stamp is byte-identical');
    assert.equal(removed, false, 'ENOENT with the source still present is NOT a completed removal');
  } finally { fs.rmSync(world, { recursive: true, force: true }); }
});

// (a2) The ENOENT branch must not be decided from the rename error alone: it
// must lstat the ORIGINAL dirPath and treat only ENOENT as absence. A stat this
// process could not complete (EACCES/EIO) is not evidence that the claim is
// gone, so it must report false rather than guess "removed".
test('(a2): an unreadable source stat (EACCES or EIO) is never guessed as absence', () => {
 // Both unreadable-stat classes: a permission failure and a raw I/O failure.
 // Neither is evidence of absence, and each variant gets its own private world.
  for (const statCode of ['EACCES', 'EIO']) {
    const world = makeTmp.makeRetireWorld();
    try {
      const canonical = path.join(world, '0');
      const record = makeTmp.retireRecord(910, 'e');
      makeTmp.publishClaim(canonical, record);
      const before = makeTmp.claimBytes(canonical);
      let statError = null;
      const wrapped = Object.create(fs);
      wrapped.renameSync = (from, to) => {
        fs.rmdirSync(path.dirname(to)); // the same vanished-container interleaving
        return fs.renameSync(from, to);
      };
      wrapped.lstatSync = (target, ...rest) => {
        if (target === canonical) {
          statError = Object.assign(new Error(`synthetic ${statCode}`), { code: statCode });
          throw statError;
        }
        return fs.lstatSync(target, ...rest);
      };
      const broker = makeTmp.retireBroker(world, wrapped, record);
      const removed = broker._verifiedRemove(canonical, record);
      assert.equal(fs.existsSync(canonical), true, `[${statCode}] the canonical claim is still there`);
      assert.equal(makeTmp.claimBytes(canonical), before, `[${statCode}] and byte-identical`);
      assert.equal(removed, false, `[${statCode}] a stat we could not complete is never evidence of absence (statError=${statError && statError.code})`);
      assert.equal(statError !== null, true, `[${statCode}] the real path-stat seam was exercised for the original claim`);
    } finally { fs.rmSync(world, { recursive: true, force: true }); }
  }
});

// (a2-control) The true branch has to stay reachable: when the source really is
// gone under the rename seam, lstat reports ENOENT and the removal IS complete.
test('(a2-control): a source genuinely removed under the rename seam still reports true', () => {
  const world = makeTmp.makeRetireWorld();
  try {
    const canonical = path.join(world, '0');
    const record = makeTmp.retireRecord(911, 'f');
    makeTmp.publishClaim(canonical, record);
    let seamRan = false;
    const wrapped = Object.create(fs);
    wrapped.renameSync = (from, to) => {
      assert.equal(from, canonical, 'the seam runs only after the initial matching owner read');
      fs.rmSync(canonical, { recursive: true, force: true });
      seamRan = true;
      return fs.renameSync(from, to); // the real rename now fails ENOENT
    };
    const broker = makeTmp.retireBroker(world, wrapped, record);
    const removed = broker._verifiedRemove(canonical, record);
    assert.equal(seamRan, true, 'the interleaving ran');
    assert.equal(fs.existsSync(canonical), false, 'the source really is gone');
    assert.equal(removed, true, 'ENOENT with the source absent is a completed removal');
  } finally { fs.rmSync(world, { recursive: true, force: true }); }
});

// (a3) A non-ENOENT rename failure leaves our freshly created container behind,
// and that container is NOT known to be empty: another actor (or a torn write)
// can have put bytes in it. Disposal must be non-recursive so unexpected
// payload survives; a recursive rm silently destroys it.
test('(a3): a populated failed-rename container keeps its sentinel and the canonical claim', () => {
  const world = makeTmp.makeRetireWorld();
  try {
    const canonical = path.join(world, '0');
    const record = makeTmp.retireRecord(920, 'a');
    makeTmp.publishClaim(canonical, record);
    const before = makeTmp.claimBytes(canonical);
    const sentinel = Buffer.from('foreign-payload\u0000\u0001not-ours');
    let container = null;
    const wrapped = Object.create(fs);
    wrapped.renameSync = (from, to) => {
      assert.equal(from, canonical);
      container = path.dirname(to);
      fs.writeFileSync(path.join(container, 'sentinel.bin'), sentinel);
      throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
    };
    const broker = makeTmp.retireBroker(world, wrapped, record);
    const removed = broker._verifiedRemove(canonical, record);
    assert.equal(container !== null, true, 'the seam must have produced the destination container');
    assert.equal(fs.existsSync(canonical), true, 'the canonical claim survives a rename that never happened');
    assert.equal(makeTmp.claimBytes(canonical), before, 'canonical stamp byte-identical');
    assert.equal(fs.existsSync(path.join(container, 'sentinel.bin')), true, 'an unexpected payload in our own container is retained, not recursively unlinked');
    assert.deepEqual(fs.readFileSync(path.join(container, 'sentinel.bin')), sentinel, 'sentinel bytes exact');
    assert.equal(removed, false, 'EBUSY is not a completed removal');
  } finally { fs.rmSync(world, { recursive: true, force: true }); }
});

// (b) The restoration path (the displaced-live-claim case). The
// container is believed empty once the restored lease is renamed back out, but
// "believed" is exactly what this site cannot verify: a sentinel that lands
// there between the restore and the cleanup is deleted by a recursive rm.
test('(b): a restored foreign claim keeps its bytes and a pre-cleanup sentinel survives disposal', () => {
  const world = makeTmp.makeRetireWorld();
  try {
    const canonical = path.join(world, '0');
    const mine = makeTmp.retireRecord(930, 'a');
    const foreign = makeTmp.retireRecord(4321, 'b');
    makeTmp.publishClaim(canonical, mine);
    const sentinel = Buffer.from('residual-foreign-payload');
    let container = null;
    const { wrapped, calls } = makeTmp.makeDisposalSeam(fs);
    wrapped.renameSync = (from, to) => {
      if (container === null) {
 // the displaced-live-claim interleaving: a foreign claimant reclaims the dir
 // between our compare and our rename-aside, so the foreign stamp rides
 // into our tombstone.
        assert.equal(from, canonical);
        assert.equal(path.basename(to), 'lease');
        container = path.dirname(to);
        fs.writeFileSync(path.join(from, 'owner.json'), JSON.stringify(foreign));
        return fs.renameSync(from, to);
      }
 // the restore: tombstone -> canonical (the canonical path is free)
      assert.equal(from, path.join(container, 'lease'));
      assert.equal(to, canonical);
      const result = fs.renameSync(from, to);
      fs.writeFileSync(path.join(container, 'sentinel.bin'), sentinel); // lands just before disposal
      return result;
    };
    const broker = makeTmp.retireBroker(world, wrapped, mine);
    const removed = broker._verifiedRemove(canonical, mine);
    assert.equal(container !== null, true, 'the seam must have produced the destination container');
    assert.equal(fs.existsSync(canonical), true, 'the displaced foreign claim is back at the canonical path');
    assert.equal(makeTmp.claimBytes(canonical), JSON.stringify(foreign), 'restored foreign bytes exact');
    assert.equal(fs.existsSync(path.join(container, 'sentinel.bin')), true, 'a pre-cleanup sentinel is retained, not recursively unlinked');
    assert.deepEqual(fs.readFileSync(path.join(container, 'sentinel.bin')), sentinel, 'sentinel bytes exact');
    const disposedThroughSeam = calls.rmdirSync.some((call) => call.target === container)
      || calls.rmSync.some((call) => call.target === container);
    assert.equal(disposedThroughSeam, true, 'the container disposal went through the real seam');
    assert.equal(removed, false, 'a displaced claim was never a completed removal');
  } finally { fs.rmSync(world, { recursive: true, force: true }); }
});

// (c) The age-only sweep is the original defect surface. A 60s+ entry may be
// populated (a lease mid-restore), malformed, inaccessible, or a symlink -- the
// sweep must attempt only a non-recursive rmdir and retain whatever it cannot
// prove empty, and must never follow a symlink into its target.
test('(c): the aged sweep retains populated, malformed, inaccessible and symlinked entries', () => {
  const world = makeTmp.makeRetireWorld();
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-broker-retirement-target-'));
  try {
    const ordinary = path.join(world, '.claim-old-populated');
    makeTmp.publishClaim(ordinary, makeTmp.retireRecord(940, 'c'), { 'sentinel.bin': 'ordinary-sentinel' });
    const malformed = path.join(world, '.dead-old-malformed');
    fs.mkdirSync(malformed);
    fs.writeFileSync(path.join(malformed, 'owner.json'), '{"pid":');
    fs.writeFileSync(path.join(malformed, 'sentinel.bin'), 'malformed-sentinel');
    const oldEmpty = path.join(world, '.claim-old-empty');
    fs.mkdirSync(oldEmpty);
    const inaccessible = path.join(world, '.dead-old-inaccessible');
    fs.mkdirSync(inaccessible);
    const freshPopulated = path.join(world, '.claim-fresh-populated');
    makeTmp.publishClaim(freshPopulated, makeTmp.retireRecord(941, 'c'), { 'sentinel.bin': 'fresh-sentinel' });
    for (const entry of [ordinary, malformed, oldEmpty, inaccessible]) makeTmp.ageAgainstInjectedClock(entry, -120_000);
    makeTmp.ageAgainstInjectedClock(freshPopulated, 60_000);
 // A prefix-matching symlink whose target is ANOTHER private temp dir.
    const targetSentinel = path.join(target, 'target-sentinel.bin');
    fs.writeFileSync(targetSentinel, 'target-payload');
    const link = path.join(world, '.dead-old-link');
    fs.symlinkSync(target, link, 'dir');
    makeTmp.ageAgainstInjectedClock(target, -120_000); // statSync(link) follows: this is what makes it stale
    const wrapped = Object.create(fs);
    wrapped.rmdirSync = (entry, ...rest) => {
      if (entry === inaccessible) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return fs.rmdirSync(entry, ...rest);
    };
    const broker = makeTmp.retireBroker(world, wrapped, makeTmp.retireRecord(950, 'a'));
    broker._sweepStaleStaging(world);
 // Identity first: every entry we could not prove empty is still on disk.
    assert.equal(fs.existsSync(ordinary), true, 'a populated 60s+ .claim-* is retained');
    assert.equal(makeTmp.claimBytes(ordinary), JSON.stringify(makeTmp.retireRecord(940, 'c')), 'ordinary owner bytes exact');
    assert.equal(fs.readFileSync(path.join(ordinary, 'sentinel.bin'), 'utf8'), 'ordinary-sentinel', 'ordinary sentinel exact');
    assert.equal(fs.existsSync(malformed), true, 'a malformed 60s+ .dead-* is retained');
    assert.equal(fs.readFileSync(path.join(malformed, 'owner.json'), 'utf8'), '{"pid":', 'malformed bytes untouched');
    assert.equal(fs.readFileSync(path.join(malformed, 'sentinel.bin'), 'utf8'), 'malformed-sentinel', 'malformed sentinel exact');
    assert.equal(fs.existsSync(inaccessible), true, 'an entry whose rmdir failed is retained');
    assert.equal(fs.existsSync(freshPopulated), true, 'a fresh entry is retained');
    assert.equal(fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink(), true, 'a stale symlink entry is retained');
    assert.equal(fs.existsSync(target), true, 'the symlink target is not damaged');
    assert.equal(fs.readFileSync(targetSentinel, 'utf8'), 'target-payload', 'target payload exact');
    assert.deepEqual(fs.readdirSync(target), ['target-sentinel.bin'], 'target directory unchanged');
 // Positive control: the old EMPTY entries are still swept.
    assert.equal(fs.existsSync(oldEmpty), false, 'a 60s+ empty .claim-* is swept');
  } finally {
    fs.rmSync(world, { recursive: true, force: true });
    fs.rmSync(target, { recursive: true, force: true });
  }
});

// (c-collision) The full displacement: A is parked, B claims the canonical path
// inside our rename seam and rides into our private container, C is published at
// canonical before the restore is attempted, so the real restore is refused by
// the non-empty canonical dir. B is the only copy of a live displaced claim --
// an age-only sweep that recursively deletes the container destroys it.
test('(c-collision): an age-only sweep preserves a displaced claim parked in its private container', () => {
  const world = makeTmp.makeRetireWorld();
  try {
    const canonical = path.join(world, '0');
    const original = makeTmp.retireRecord(960, 'a');
    const displaced = makeTmp.retireRecord(700, 'b');
    const newcomer = makeTmp.retireRecord(800, 'c');
    makeTmp.publishClaim(canonical, original);
    const parked = path.join(world, 'parked-original');
    let tombstone = null;
    let restoreErrno = null;
    let swapped = false;
    const { wrapped } = makeTmp.makeDisposalSeam(fs);
    wrapped.renameSync = (from, to) => {
      if (!swapped && from === canonical && path.basename(to) === 'lease') {
        swapped = true;
        fs.renameSync(canonical, parked); // original A parked aside (private)
        makeTmp.publishClaim(canonical, displaced); // B reclaims the canonical path
        fs.renameSync(canonical, to); // ... and rides into our private container
        tombstone = to;
        makeTmp.publishClaim(canonical, newcomer); // C published at canonical BEFORE the restore
        return undefined;
      }
      try {
        return fs.renameSync(from, to);
      } catch (error) {
        if (from === tombstone && to === canonical) restoreErrno = error.code;
        throw error;
      }
    };
    let clock = Date.now() + 120_000;
    const broker = new S.HostSlotBroker({
      dir: world, capacity: 2, fs: wrapped, now: () => clock, kill: () => {},
      owner: { ...original, tenantId: 'synthetic-retirement' },
    });
    const removed = broker._verifiedRemove(canonical, original);
    assert.equal(swapped, true, 'the interleaving must have run');
    assert.equal(tombstone !== null, true, 'the displaced claim was parked in a private container');
    assert.notEqual(restoreErrno, null, 'the real restore must have been refused by the non-empty canonical dir');
    assert.equal(fs.existsSync(tombstone), true, 'precondition: the displaced container is on disk');
    assert.equal(makeTmp.claimBytes(tombstone), JSON.stringify(displaced), 'the displaced FOREIGN stamp is what is parked');
    assert.equal(makeTmp.claimBytes(canonical), JSON.stringify(newcomer), 'the newcomer canonical stamp is untouched');
    assert.equal(removed, false, 'a displaced claim is never a completed removal');
    clock += 120_000; // injected clock only -- no sleep, no TTL override
    broker._sweepStaleStaging(world);
    assert.equal(fs.existsSync(tombstone), true, 'a populated displaced container survives the age-only sweep');
    assert.equal(makeTmp.claimBytes(tombstone), JSON.stringify(displaced), 'retained bytes are the displaced claim, exactly');
    assert.equal(makeTmp.claimBytes(canonical), JSON.stringify(newcomer), 'the canonical newcomer survives the sweep');
    assert.equal(fs.existsSync(parked), true, 'the parked original is untouched too');
  } finally { fs.rmSync(world, { recursive: true, force: true }); }
});

// (d) The mechanism guard, scoped: at each of the three UNVERIFIED sites no
// recursive rm may target that site's own path, across repeated injected age
// advances -- while the VERIFIED matching path still recursive-rm's its own
// private container. The guard is per-path, never "no rm anywhere".
test('(d): the three unverified sites dispose non-recursively while the verified matching site still recursive-rm\'s', () => {
 // Site (a): failed rename with an unexpected payload in our own container.
  {
    const world = makeTmp.makeRetireWorld();
    try {
      const canonical = path.join(world, '0');
      const record = makeTmp.retireRecord(970, 'a');
      makeTmp.publishClaim(canonical, record);
      const before = makeTmp.claimBytes(canonical);
      const { wrapped, calls } = makeTmp.makeRecordingFs(fs);
      let container = null;
      wrapped.renameSync = (from, to) => {
        assert.equal(from, canonical);
        container = path.dirname(to);
        fs.writeFileSync(path.join(container, 'sentinel.bin'), 'failed-rename-payload');
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      };
      const broker = makeTmp.retireBroker(world, wrapped, record);
      const removed = broker._verifiedRemove(canonical, record);
      assert.notEqual(container, null, '(a) the seam must have produced the destination container');
      assert.equal(fs.existsSync(path.join(container, 'sentinel.bin')), true, '(a) the payload is retained');
      assert.equal(makeTmp.claimBytes(canonical), before, '(a) canonical bytes exact');
      assert.equal(removed, false, '(a) EBUSY is not a completed removal');
      assert.equal(calls.recursiveRmSync.includes(container), false, `(a) the failed-rename cleanup must not recursive-rm ${container}`);
    } finally { fs.rmSync(world, { recursive: true, force: true }); }
  }

 // Site (b): successful restoration with a sentinel landing pre-cleanup.
  {
    const world = makeTmp.makeRetireWorld();
    try {
      const canonical = path.join(world, '0');
      const mine = makeTmp.retireRecord(971, 'a');
      const foreign = makeTmp.retireRecord(4_322, 'b');
      makeTmp.publishClaim(canonical, mine);
      const { wrapped, calls } = makeTmp.makeRecordingFs(fs);
      let container = null;
      wrapped.renameSync = (from, to) => {
        if (container === null) {
          container = path.dirname(to);
          fs.writeFileSync(path.join(from, 'owner.json'), JSON.stringify(foreign));
          return fs.renameSync(from, to);
        }
        const result = fs.renameSync(from, to);
        fs.writeFileSync(path.join(container, 'sentinel.bin'), 'restoration-payload');
        return result;
      };
      const broker = makeTmp.retireBroker(world, wrapped, mine);
      const removed = broker._verifiedRemove(canonical, mine);
      assert.notEqual(container, null, '(b) the seam must have produced the destination container');
      assert.equal(makeTmp.claimBytes(canonical), JSON.stringify(foreign), '(b) restored foreign bytes exact');
      assert.equal(fs.existsSync(path.join(container, 'sentinel.bin')), true, '(b) the payload is retained');
      assert.equal(removed, false, '(b) a displaced claim is never a completed removal');
      assert.equal(calls.recursiveRmSync.includes(container), false, `(b) the restoration cleanup must not recursive-rm ${container}`);
    } finally { fs.rmSync(world, { recursive: true, force: true }); }
  }

 // Site (c): the aged sweep, across repeated injected age advances.
  {
    const world = makeTmp.makeRetireWorld();
    try {
      const populated = path.join(world, '.claim-old-populated');
      makeTmp.publishClaim(populated, makeTmp.retireRecord(972, 'c'), { 'sentinel.bin': 'sweep-payload' });
      makeTmp.ageAgainstInjectedClock(populated, -120_000);
      const { wrapped, calls } = makeTmp.makeRecordingFs(fs);
      const record = makeTmp.retireRecord(973, 'a');
      let clock = S.RETIRE_T0;
      const broker = new S.HostSlotBroker({
        dir: world, capacity: 2, fs: wrapped, now: () => clock, kill: () => {},
        owner: { ...record, tenantId: 'synthetic-retirement' },
      });
      for (const advance of [0, 120_000, 240_000]) {
        clock = S.RETIRE_T0 + advance;
        const before = calls.recursiveRmSync.length;
        broker._sweepStaleStaging(world);
        assert.equal(calls.recursiveRmSync.length, before, `(c) the sweep must not recursive-rm anything (advance ${advance})`);
      }
      assert.equal(fs.existsSync(populated), true, '(c) the populated entry is retained');
      assert.equal(makeTmp.claimBytes(populated), JSON.stringify(makeTmp.retireRecord(972, 'c')), '(c) owner bytes exact');
      assert.equal(fs.readFileSync(path.join(populated, 'sentinel.bin'), 'utf8'), 'sweep-payload', '(c) sentinel exact');
      assert.equal(calls.recursiveRmSync.includes(populated), false, '(c) the sweep must not recursive-rm the populated entry');
    } finally { fs.rmSync(world, { recursive: true, force: true }); }
  }

 // Control: the VERIFIED matching removal is unchanged -- it recursive-rm's
 // its own private container and reports success, so the guards above are not
 // a blanket "no rm in this module".
  {
    const world = makeTmp.makeRetireWorld();
    try {
      const canonical = path.join(world, '0');
      const record = makeTmp.retireRecord(980, 'a');
      makeTmp.publishClaim(canonical, record);
      const { wrapped, calls } = makeTmp.makeRecordingFs(fs);
      const broker = makeTmp.retireBroker(world, wrapped, record);
      const removed = broker._verifiedRemove(canonical, record);
      assert.equal(fs.existsSync(canonical), false, '(control) a matching claim is removed');
      assert.equal(removed, true, '(control) the verified path still reports success');
      const aside = calls.renameSync.find(([from]) => from === canonical);
      assert.ok(aside, '(control) the claim is renamed aside first');
      const container = path.dirname(aside[1]);
      assert.equal(calls.recursiveRmSync.includes(container), true, '(control) the verified matching path still recursive-rm\'s its own private container');
      assert.equal(fs.existsSync(container), false, '(control) and that container is gone');
    } finally { fs.rmSync(world, { recursive: true, force: true }); }
  }
});

test('writeQueue skips identical content and readQueueWithJson reports the exact compared form', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 // A broker dir with NO queue file: there is no on-disk json to compare equal
 // to, so the first write must still happen (old behaviour preserved).
  const missing = S.readQueueWithJson(dir);
  assert.equal(missing.json, null, 'a missing queue file has no previous json');
  assert.deepEqual(missing.queue, { version: 1, nextTicket: 1, requests: [] });
  const { wrapped, calls } = makeTmp.makeQueueWriteSpy(dir);
  assert.equal(S.writeQueue(dir, missing.queue, wrapped, { previousJson: missing.json }), true, 'the first write creates the file');
  assert.equal(calls.length, 2, 'one tmp write plus one rename');
 // Round-trip: the reported json is byte-for-byte what writeQueue compares.
  const first = S.readQueueWithJson(dir);
 // The compared form is the CANONICAL WIRE form -- the queue envelope -- not a
 // bare JSON.stringify of the logical queue.
  assert.equal(first.json, JSON.stringify(makeTmp.encodeBrokerRecord(first.queue, 'queue')));
  assert.equal(first.json, fs.readFileSync(path.join(dir, '.admission-queue.json'), 'utf8'));
  const before = calls.length;
  assert.equal(S.writeQueue(dir, first.queue, wrapped, { previousJson: first.json }), false, 'an unchanged queue is not written');
  assert.equal(calls.length, before, 'a skipped write touches no file at all');
 // A real change still writes, and still reports true.
  first.queue.nextTicket += 1;
  assert.equal(S.writeQueue(dir, first.queue, wrapped, { previousJson: first.json }), true, 'a changed queue is written');
  assert.equal(calls.length, before + 2);
 // A caller that passes no previousJson keeps the old always-write behaviour.
  assert.equal(S.writeQueue(dir, first.queue, wrapped), true);
});

test('readQueueWithJson keeps readQueue\'s corrupt-queue error and empty-queue default', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queueFile = path.join(dir, '.admission-queue.json');
  fs.writeFileSync(queueFile, 'not json');
  for (const [label, read] of [['readQueue', S.readQueue], ['readQueueWithJson', S.readQueueWithJson]]) {
    assert.throws(() => read(dir), (error) => error.code === 'TEST_RESOURCE_ADMISSION_QUEUE_CORRUPT' && /admission queue is unreadable/.test(error.message), `${label} must fail closed on a corrupt queue`);
  }
  fs.writeFileSync(queueFile, JSON.stringify({ version: 1, nextTicket: 1, requests: [{}] }));
  assert.throws(() => S.readQueueWithJson(dir), (error) => error.code === 'TEST_RESOURCE_ADMISSION_QUEUE_CORRUPT');
  fs.rmSync(queueFile);
  assert.deepEqual(S.readQueueWithJson(dir), { queue: { version: 1, nextTicket: 1, requests: [] }, json: null });
});

// The shared admission queue is persisted as an opaque
// `{brokerRecordVersion, kind:'queue', record}` envelope whose top level carries NO version.
// An older parser insists on a top-level `version`, so it refuses the file BEFORE scanning,
// reaping or allocating from the one shared CPU/RAM ledger -- a mixed-version fleet can
// therefore never under-count RAM. This tree validates the DECODED logical v1 queue exactly
// as before, upgrades a legacy flat file exactly once, and keeps the corrupt-queue failure
// (never a reset) for every unknown format.
test('the queue is written as an opaque envelope, a legacy file upgrades once, and unknown formats stay corrupt', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queueFile = path.join(dir, '.admission-queue.json');
  const legacy = { version: 1, nextTicket: 3, requests: [] };
 // The representative older parser: a top-level version/nextTicket/requests check.
  const legacyParse = (raw) => {
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || !Number.isSafeInteger(parsed.nextTicket) || !Array.isArray(parsed.requests)) throw new Error('invalid queue schema');
    return parsed;
  };
  fs.writeFileSync(queueFile, JSON.stringify(legacy));
 // A legacy flat file still reads as its logical queue...
  assert.deepEqual(S.readQueue(dir), legacy);
 // ...and its reader TOKEN is the canonical FLAT serialization (what is on disk), never the
 // encoded envelope -- so writeQueue(), which always serializes the encoded form, can never
 // mistake an unchanged logical queue for "nothing to do" and skip the format upgrade.
  const read = S.readQueueWithJson(dir);
  assert.equal(read.json, JSON.stringify(read.queue), 'a legacy flat file reports its canonical FLAT form');
  assert.notEqual(read.json, JSON.stringify(makeTmp.encodeBrokerRecord(read.queue, 'queue')), 'which the encoded form can never equal');
  assert.equal(S.writeQueue(dir, read.queue, fs, { previousJson: read.json }), true, 'so the one-time format upgrade is forced even though the logical queue is unchanged');
  const wire = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
  assert.equal(wire.brokerRecordVersion, 1);
  assert.equal(wire.kind, 'queue');
  assert.equal(wire.version, undefined, 'no top-level version: an old parser refuses before it can allocate');
  assert.equal(wire.nextTicket, undefined);
  assert.equal(wire.requests, undefined);
  assert.deepEqual(wire.record, legacy);
  assert.equal(wire.record.version, 1, 'the logical version stays INSIDE the payload');
  assert.throws(() => legacyParse(fs.readFileSync(queueFile, 'utf8')), /invalid queue schema/, 'an older parser fails closed on the envelope');
 // The upgraded file's reader token is its canonical ENCODED form -- the exact string its
 // own bytes hold -- so the next read-modify-write of the same logical queue is a true no-op.
  const encoded = S.readQueueWithJson(dir);
  assert.equal(encoded.json, JSON.stringify(makeTmp.encodeBrokerRecord(encoded.queue, 'queue')), 'an enveloped file reports its canonical ENCODED form');
  assert.equal(encoded.json, fs.readFileSync(queueFile, 'utf8'));
  assert.equal(S.writeQueue(dir, encoded.queue, fs, { previousJson: encoded.json }), false, 'the upgraded form is a no-op');
  assert.equal(S.readQueueWithJson(dir).json, encoded.json, 'and stays a no-op on every later read');
 // Every unknown/unsupported envelope keeps the EXISTING corrupt-queue failure and the
 // file keeps its bytes -- the queue is never silently reset to empty.
 // A NEWER broker format is refused by name (BROKER_FORMAT_NEWER, both versions in the message),
 // still fails closed, and the file keeps its bytes.
  const future = { brokerRecordVersion: 2, kind: 'queue', record: legacy };
  fs.writeFileSync(queueFile, JSON.stringify(future));
  assert.throws(() => S.readQueue(dir), (error) => error.code === 'BROKER_FORMAT_NEWER'
    && /broker format v2 \(queue record\), this tree reads v1 -- rebase/.test(error.message)
    && !/invalid queue schema/.test(error.message), 'a newer broker format names itself');
  assert.deepEqual(JSON.parse(fs.readFileSync(queueFile, 'utf8')), future, 'a newer queue is never reset');
  const { brokerFormatNewer } = require('../../../tools/test-broker-context');
  assert.equal(brokerFormatNewer(future), 2);
  for (const notNewer of [legacy, { brokerRecordVersion: 1, kind: 'queue', record: legacy }, { brokerRecordVersion: '2' }, { brokerRecordVersion: 0 }, null, []]) {
    assert.equal(brokerFormatNewer(notNewer), null, `${JSON.stringify(notNewer)} is not a newer broker format`);
  }
  for (const value of [
    { brokerRecordVersion: 1, kind: 'owner', record: legacy },
    { brokerRecordVersion: 1, kind: 'bogus', record: legacy },
    { brokerRecordVersion: 1, kind: 'queue', record: { version: 9, nextTicket: 1, requests: [] } },
    { brokerRecordVersion: 1, kind: 'queue' },
    { brokerRecordVersion: 1, kind: 'queue', record: [legacy] },
  ]) {
    fs.writeFileSync(queueFile, JSON.stringify(value));
    assert.throws(() => S.readQueue(dir), (error) => error.code === 'TEST_RESOURCE_ADMISSION_QUEUE_CORRUPT', `unknown format ${JSON.stringify(value)} must fail closed`);
    assert.deepEqual(JSON.parse(fs.readFileSync(queueFile, 'utf8')), value, 'an unreadable queue is never reset');
  }
});

// 20 idle-gated polls with no queue change write .admission-queue.json 0 times.
test('20 idle-gated polls with no queue change write the admission queue 0 times', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spy = makeTmp.makeQueueWriteSpy(dir);
 // A host with no idle core: every poll beyond this instance's floor is idle-gated.
  const zeroCpus = () => [{ times: { user: 1000, nice: 0, sys: 0, idle: 0, irq: 0 } }];
  const broker = new S.HostSlotBroker({
    dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), cpus: zeroCpus, sampleMs: 1, pollMs: 1, floor: 1, fs: spy.wrapped,
    owner: { pid: 2100, ppid: 1, worktree: '/wt-gated', phase: 'gated' },
  });
  const held = await broker.acquire({ phase: 'floor' }); // held()===1: the floor grant, no idle sample
  assert.equal(broker.held(), 1);
  const baseline = spy.commits(); // the floor grant's own writes are not under test
 // The second acquire is idle-gated on every poll: held()===floor and 0 idle.
  const controller = new AbortController();
  const writesAfterPoll = [];
  let sleeps = 0;
  broker._sleep = async () => {
    sleeps += 1;
    writesAfterPoll.push(spy.commits() - baseline);
 // Abort just after the 21st poll: poll 1 registers the row, polls 2..21 are
 // the idle-gated polls under test.
    if (sleeps >= 21) controller.abort();
  };
  await assert.rejects(broker.acquire({ phase: 'gated', signal: controller.signal }), { name: 'AbortError' });
  assert.equal(broker._lastAcquireStats.polls, 21, 'the loop ran 21 polls');
  assert.equal(broker._lastAcquireStats.idleGated, 21, 'every poll was idle-gated');
  assert.equal(writesAfterPoll.length, 21);
  assert.equal(writesAfterPoll[0], 1, 'the registration poll creates the row: one write');
  for (let i = 1; i < writesAfterPoll.length; i += 1) {
    assert.equal(writesAfterPoll[i], writesAfterPoll[0], `idle-gated poll ${i + 1} must not write the queue`);
  }
 // The abort's own cancellation is a REAL state change (the row is removed), so
 // it writes -- and it is the only other write in the whole run.
  assert.equal(spy.commits() - baseline, 2, 'exactly the registration write and the abort cancellation write');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.admission-queue.json.')), [], 'a skipped write leaves no tmp file behind');
  assert.equal(S.readQueue(dir).requests.some((row) => row.id === broker._lastAcquireStats.requestId), false, 'the cancelled row is gone');
  held.release();
});

// control: a poll that DOES change the queue still writes, so the guard
// cannot pass by suppressing every write.
test('control: a poll that changes the queue still writes it', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { wrapped, calls } = makeTmp.makeQueueWriteSpy(dir);
  const broker = new S.HostSlotBroker({
    dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 1, floor: 1, fs: wrapped,
    owner: { pid: 2200, ppid: 1, worktree: '/wt-willing', phase: 'willing' },
  });
  const held = await broker.acquire({ phase: 'floor' });
  assert.equal(broker.held(), 1);
  const before = calls.length;
 // A second, idle-satisfied acquire: registering the row and marking it RUNNING
 // are real changes, so the queue is written on each of those two transactions.
  const second = await broker.acquire({ phase: 'second' });
  assert.ok(calls.length > before, 'a poll that changed the queue must write it');
  second.release();
  held.release();
});

// A willing poll against a broker whose slots are ALL held by live owners
// stages no claim dir. Previously, _scanForSlot probed every slot, and each probe
// of an occupied slot staged a `.claim-*` dir (mkdtemp + owner.json) and removed
// it again after the rename failed.
test('a willing poll against a full broker stages 0 claim dirs', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capacity = 2;
  const stampLiveClaim = (slot, pid) => {
    fs.mkdirSync(path.join(dir, String(slot)));
    fs.writeFileSync(path.join(dir, String(slot), 'owner.json'), JSON.stringify(makeTmp.scoped({
      pid, ppid: 1, worktree: '/holder', phase: 'hold', since: new Date().toISOString(), requestId: `hold-${slot}`,
      resource: { cpuSlots: 1, memoryBytes: 1 },
    })));
  };
  for (let slot = 0; slot < capacity; slot += 1) stampLiveClaim(slot, 7000 + slot);
  const spy = makeTmp.makeClaimStagingSpy();
  const broker = new S.HostSlotBroker({
    dir, capacity, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 1, floor: 1, fs: spy.wrapped,
    owner: { pid: 2300, ppid: 1, worktree: '/wt-full', phase: 'full' },
  });
  const controller = new AbortController();
  let sleeps = 0;
  broker._sleep = async () => {
    sleeps += 1;
    if (sleeps === 1) {
 // Nothing FITS on a full broker, so selectRequest would return null and
 // the poll would never reach _scanForSlot -- which is what makes the
 // probe churn below reachable. A PROTECTED head is selected even when it
 // does not fit (test-admission-policy.js:48-49), which is exactly the
 // state recordGrant() leaves a bypass-exhausted peer in. Stamp that on
 // this poll's own row so the NEXT poll really probes every slot.
      const queue = S.readQueue(dir);
      for (const row of queue.requests) row.protected = true;
      S.writeQueue(dir, queue);
    }
    if (sleeps >= 2) controller.abort();
  };
  await assert.rejects(broker.acquire({ phase: 'willing', signal: controller.signal }), { name: 'AbortError' });
 // Evidence the probe really ran: `mine` means this poll's own row was SELECTED
 // and _tryAcquireVectorLocked -> _scanForSlot went looking for a slot.
  assert.ok(broker._lastSelection, 'the poll ran the fair-attempt path');
  assert.equal(broker._lastSelection.rows, 1, 'the poll registered its own row');
  assert.equal(broker._lastSelection.mine, true, 'this poll was selected and probed the slots');
  assert.deepEqual(spy.discarded().map((entry) => entry.dir), [], 'no staged claim dir was created and thrown away');
  assert.deepEqual(spy.slotClaimAttempts, [], 'no claim was even staged for an occupied slot');
 // Every staging dir that DID happen is either the short-lived admission mutex
 // (claimed and released normally, never a probe of an occupied slot) or a
 // .dead-* tombstone container. That the first kind exists is also the control
 // proving the ledger records real staging at all.
  const admissionStagings = spy.entries.filter((entry) => path.basename(entry.target || '') === '.admission');
  assert.ok(admissionStagings.length > 0, 'the poll took the admission mutex through _claimDir');
  for (const entry of spy.entries) {
    if (entry.outcome === 'container') continue;
    assert.equal(entry.outcome, 'claimed', `staging ${entry.dir} was claimed`);
    assert.equal(path.basename(entry.target), '.admission', `staging ${entry.dir} targeted the admission mutex`);
  }
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.claim-')), []);
  for (let slot = 0; slot < capacity; slot += 1) {
    assert.equal(makeTmp.readOwner(path.join(dir, String(slot), 'owner.json')).pid, 7000 + slot, `slot ${slot} is untouched`);
  }
});

// control: the ledger above really does catch the staging churn it asserts
// is gone. A slot whose stamp names a DEAD pid is reapable, so the probe takes
// the full staging path and its staging dir is discarded (the rename onto the
// existing non-empty dir fails) -- exactly the per-probe churn this change removes for
// occupied-but-live slots.
test('control: probing a slot held by a DEAD owner still stages and discards a claim dir', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deadPid = 7401;
  fs.mkdirSync(path.join(dir, '0'));
  fs.writeFileSync(path.join(dir, '0', 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: deadPid, ppid: 1, worktree: '/dead', phase: 'gone', since: new Date().toISOString() })));
  const spy = makeTmp.makeClaimStagingSpy();
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.killWithDead(new Set([deadPid])), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, fs: spy.wrapped,
    owner: { pid: 2400, ppid: 1, worktree: '/wt-dead', phase: 'probe' },
  });
  assert.equal(broker._claimDir(path.join(dir, '0'), broker._ownerSnapshot('probe', { cpuSlots: 1, memoryBytes: 1 })), null, 'a dead-owned slot is never claimed by the probe itself');
  assert.equal(spy.discarded().length, 1, 'the dead-owner probe stages and discards exactly one claim dir');
});

// unit: a slot held by a LIVE owner is refused before staging; a free or
// unreadable-stamp slot is not.
test('unit: _claimDir refuses an occupied slot before staging', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '0'));
  fs.writeFileSync(path.join(dir, '0', 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: 7000, ppid: 1, worktree: '/live', phase: 'hold', since: new Date().toISOString() })));
  const spy = makeTmp.makeClaimStagingSpy();
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, fs: spy.wrapped,
    owner: { pid: 2500, ppid: 1, worktree: '/wt-live', phase: 'probe' },
  });
  assert.equal(broker._claimDir(path.join(dir, '0'), broker._ownerSnapshot('probe', { cpuSlots: 1, memoryBytes: 1 })), null);
  assert.deepEqual(spy.entries, [], 'no staging dir was created for a live-held slot');
  assert.equal(makeTmp.readOwner(path.join(dir, '0', 'owner.json')).pid, 7000, 'the holder is untouched');
 // A slot with NO stamp is still claimed normally: the early refusal is
 // occupancy-only, so an empty dir is never mistaken for a held one.
  const broker2 = new S.HostSlotBroker({
    dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, fs: spy.wrapped,
    owner: { pid: 2501, ppid: 1, worktree: '/wt-live', phase: 'probe' },
  });
  const claimed = broker2._claimDir(path.join(dir, '1'), broker2._ownerSnapshot('probe', { cpuSlots: 1, memoryBytes: 1 }));
  assert.ok(claimed && claimed.pid === 2501, 'a free slot is still staged and claimed');
  assert.equal(spy.entries.length, 1);
  assert.equal(spy.entries[0].outcome, 'claimed');
 // ...and an UNREADABLE stamp is not "occupied" either: it takes the full
 // race-guarded path rather than being skipped as held.
  fs.mkdirSync(path.join(dir, '2'));
  fs.writeFileSync(path.join(dir, '2', 'owner.json'), '{ torn');
  assert.equal(broker2._claimDir(path.join(dir, '2'), broker2._ownerSnapshot('probe', { cpuSlots: 1, memoryBytes: 1 })), null, 'a torn dir is non-empty, so the rename still loses');
  assert.equal(spy.entries.length, 2, 'the unreadable-stamp probe is not short-circuited into a false "occupied"');
});

// ─── The deflake RECEIPT-CAMPAIGN ticket ───
// A campaign (`tools/deflake.sh <file> N`) used to take a FRESH 120 s host-slot request per run, so a
// host kept full by landing gates expired all N of them and the campaign never produced the whole-file
// receipt a quarantine hold needs. A campaign now holds ONE ticket for all N runs, waits under its own
// DEADLINE rather than the per-request budget, and joins the protected layer once its ticket has waited
// past the aging bound (the broker's own admissionHardCeilingMs). At most ONE campaign is protected at a
// time. The five cases below drive the broker's REAL selection path (`_fairAttempt`) and its REAL
// acquire loop; nothing here re-implements the policy.

// The one shape a campaign ticket has: an ordinary row plus the four additive campaign fields. Synthetic.
function campaignRequestRow(broker, clock, { id = 'campaign:c-1', ticket = 2, registeredAt = null, deadlineAt = null, overrides = {} } = {}) {
  return makeTmp.scoped({ id, ticket, state: 'REQUESTED', tenantId: 'campaign', runId: 'r', pid: 41001,
    resource: broker._resourceRequest({}), exclusive: null, bypasses: 0, bypassAllowance: 1, protected: false, role: null, family: null,
    attemptingAt: clock, kind: 'receipt-campaign', campaignId: id.slice('campaign:'.length),
    deadlineAt: deadlineAt === null ? clock + 600_000 : deadlineAt, registeredAt: registeredAt === null ? clock : registeredAt, ...overrides });
}
// A waiting LANDING gate row: the protected tenant this defect is about (it holds the head of the line
// and keeps re-requesting). Synthetic.
function protectedLandingRow(broker, clock, { id = 'gate-1', ticket = 1, pid = 42001 } = {}) {
  return makeTmp.scoped({ id, ticket, state: 'REQUESTED', tenantId: 'gate', runId: 'r', pid,
    resource: broker._resourceRequest({}), exclusive: null, bypasses: 0, bypassAllowance: 1, protected: true, role: 'landing', family: null, attemptingAt: clock });
}
function writeQueueRows(broker, requests) {
  S.writeQueue(broker.dir, { version: 1, nextTicket: 900, requests });
}
function queuedRequestRow(dir, id) { return S.readQueue(dir).requests.find((row) => row.id === id); }

test('an aged campaign ticket is admitted in ticket order, within the aging bound plus one protected hold', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 5_000_000;
  // The tenant that keeps every slot: a FOREIGN holder outside this test's browsers, so capacity is
  // genuinely full and the only question is who the policy SELECTS next.
  const holder = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 40001, ppid: 1, worktree: '/holder', tenantId: 'holder' } });
  const held = await holder.acquire({ phase: 'hold', resource: { cpuSlots: 1, memoryBytes: 10 } });
  const broker = new S.HostSlotBroker({ dir, capacity: 1, memoryBudgetBytes: 1000, defaultMemoryBytes: 10,
    kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5,
    admissionTimeoutMs: 120_000, admissionHardCeilingMs: 1000, now: () => clock,
    owner: { pid: 41001, ppid: 1, worktree: '/campaign', tenantId: 'campaign', campaign: { id: 'c-1', deadlineAt: clock + 600_000, ownerPid: 41001 } } });
  const request = broker._resourceRequest({});
  writeQueueRows(broker, [protectedLandingRow(broker, clock), campaignRequestRow(broker, clock)]);
  const attempt = (now) => broker._fairAttempt('campaign:c-1', 'p', request, null, { idleSatisfied: true, now });

  // Poll 1: the campaign is YOUNG, so it is an ordinary row -- it must not turn protected and must not
  // take the head from the landing gate that is already waiting.
  attempt(clock);
  assert.equal(queuedRequestRow(dir, 'campaign:c-1').protected, false, 'a young campaign is not protected');
  assert.equal(queuedRequestRow(dir, 'campaign:c-1').role, null, 'a young campaign does not join the landing layer');
  assert.equal(broker._lastSelection.mine, false, 'the waiting landing gate keeps the head');

  // Poll 2: past the aging bound, in ticket order among protected rows -- the OLDER protected landing
  // tenant still wins its turn, so the campaign waits exactly one protected hold, not forever.
  clock += 1001;
  attempt(clock);
  const aged = queuedRequestRow(dir, 'campaign:c-1');
  assert.equal(aged.protected, true, 'past the aging bound the campaign ticket is protected');
  assert.equal(aged.role, 'receipt-campaign', 'and it joins the landing layer rather than jumping it');
  assert.equal(broker._lastSelection.mine, false, 'it still queues behind the OLDER protected ticket');
  assert.equal(broker._lastSelection.selected.id, 'gate-1', 'the older protected ticket is served first');

  // Poll 3: that one protected hold ends (the gate was served), and the slot is free -- the campaign is
  // admitted, well before its deadline.
  clock += 1000;
  assert.ok(clock < 5_000_000 + 600_000, 'still well inside the campaign deadline');
  held.release();
  const served = protectedLandingRow(broker, clock, { ticket: 1 });
  served.state = 'RUNNING'; // the protected hold is over: its slot was served
  writeQueueRows(broker, [served, campaignRequestRow(broker, clock, { registeredAt: 5_000_000 })]);
  const lease = attempt(clock);
  assert.ok(lease, 'the aged campaign is admitted once the protected hold it queued behind is released');
  assert.equal(lease.slots.length, 1);
  lease.release();
});

test('at most ONE aged campaign is treated as protected at a time', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = 6_000_000;
  const broker = new S.HostSlotBroker({ dir, capacity: 1, memoryBudgetBytes: 1000, defaultMemoryBytes: 10,
    kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5,
    admissionTimeoutMs: 120_000, admissionHardCeilingMs: 1000, now: () => clock,
    owner: { pid: 41004, ppid: 1, worktree: '/two-campaigns', tenantId: 'two-campaigns', campaign: { id: 'c-2', deadlineAt: clock + 600_000, ownerPid: 41004 } } });
  // Both campaigns are AGED (registered 5 s ago, bound 1 s). A foreign holder keeps the slot, so neither
  // can be granted and only the PROTECTION stamp is under test.
  const holder = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 40004, ppid: 1, worktree: '/holder-2', tenantId: 'holder-2' } });
  const held = await holder.acquire({ phase: 'hold', resource: { cpuSlots: 1, memoryBytes: 10 } });
  writeQueueRows(broker, [
    campaignRequestRow(broker, clock, { id: 'campaign:c-1', ticket: 2, registeredAt: clock - 5000 }),
    campaignRequestRow(broker, clock, { id: 'campaign:c-2', ticket: 3, registeredAt: clock - 5000, overrides: { tenantId: 'campaign-b', pid: 41005 } }),
  ]);
  broker._fairAttempt('campaign:c-2', 'p', broker._resourceRequest({}), null, { idleSatisfied: true, now: clock });
  const first = queuedRequestRow(dir, 'campaign:c-1');
  const second = queuedRequestRow(dir, 'campaign:c-2');
  assert.equal(first.protected, true, 'the OLDEST aged ticket holds the one protected turn');
  assert.equal(first.role, 'receipt-campaign');
  assert.equal(second.protected, false, 'the second aged campaign stays unprotected until the first is done');
  assert.equal(second.role, null, 'and it does not join the landing layer');
  held.release();
});

test('the campaign ticket keeps its ticket (and its aging origin) across consecutive runs', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = 7_000_000;
  const campaign = { id: 'c-runs', deadlineAt: clock + 600_000, ownerPid: 41006 };
  const ownerOf = (pid) => ({ pid, ppid: 1, worktree: '/runs', tenantId: 'runs', campaign });
  const brokerFor = (pid) => new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5,
    admissionTimeoutMs: 120_000, now: () => clock, owner: ownerOf(pid) });
  const run1 = brokerFor(41006);
  await run1._registerFairRequest('campaign:c-runs', 'p', run1._resourceRequest({}), null, { at: clock });
  const firstRow = queuedRequestRow(dir, 'campaign:c-runs');
  assert.equal(firstRow.kind, 'receipt-campaign');
  assert.equal(firstRow.campaignId, 'c-runs');
  assert.equal(firstRow.pid, 41006, 'the row names the CAMPAIGN owner, not the per-run child');
  // Run 1 was granted and then exited: its row is RUNNING on disk with no physical claim left behind.
  const queue = S.readQueue(dir);
  queue.requests.find((row) => row.id === 'campaign:c-runs').state = 'RUNNING';
  S.writeQueue(dir, queue);
  // Run 2 is a DIFFERENT process (a new per-run child) in the same campaign.
  const run2 = brokerFor(41007);
  await run2._registerFairRequest('campaign:c-runs', 'p', run2._resourceRequest({}), null, { at: clock + 60_000 });
  const secondRow = queuedRequestRow(dir, 'campaign:c-runs');
  assert.equal(secondRow.ticket, firstRow.ticket, 'the ticket is the SAME one, not a fresh queue position');
  assert.equal(secondRow.registeredAt, firstRow.registeredAt, 'the aging origin is the FIRST run, never refreshed');
  assert.equal(secondRow.state, 'REQUESTED', 'the granted row is reactivated for the next run');
  assert.equal(S.readQueue(dir).requests.length, 1, 'no second row and no second ticket were taken');
});

// Drives `count` poll iterations of a parked acquire loop. Stops early if the acquire settles, so a
// refusal the loop produces mid-drive never turns into a waitFor timeout.
async function pollUntilParked(parked, count, isSettled = () => false) {
  for (let i = 0; i < count; i += 1) {
    await S.waitFor(() => parked.length >= 1 || isSettled(), { intervalMs: 5, label: 'campaign poll parked' });
    if (isSettled()) return;
    parked.shift().resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('a queued campaign is NOT refused at 120 s and is refused at its deadline with reason campaign_deadline', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 8_000_000;
  const holder = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 40006, ppid: 1, worktree: '/hold-3', tenantId: 'hold-3' } });
  const held = await holder.acquire({ phase: 'hold', resource: { cpuSlots: 1, memoryBytes: 10 } });
  const deadline = clock + 600_000;
  const broker = new S.HostSlotBroker({ dir, capacity: 1, memoryBudgetBytes: 1000, defaultMemoryBytes: 10,
    kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5, admissionTimeoutMs: 120_000, now: () => clock,
    owner: { pid: 41008, ppid: 1, worktree: '/deadline', tenantId: 'deadline', campaign: { id: 'c-dl', deadlineAt: deadline, ownerPid: 41008 } } });
  const parked = makeTmp.deferredSleeps(broker);
  const pending = broker.acquire({ phase: 'campaign' });
  let settled = null;
  const tracked = pending.then(() => { settled = { ok: true }; }, (error) => { settled = { ok: false, error }; });
  await pollUntilParked(parked, 1);
  assert.equal(queuedRequestRow(dir, 'campaign:c-dl').ticket >= 0, true, 'the campaign ticket is registered');

  // Far past the 120 s per-request budget, still inside the deadline: the run WAITS.
  clock += 121_000;
  await pollUntilParked(parked, 6, () => settled !== null);
  assert.equal(settled, null, 'no INCONCLUSIVE at 120 s: a queued campaign keeps waiting');

  // Past the deadline: refused, and the reason NAMES the deadline.
  clock = deadline + 1;
  await pollUntilParked(parked, 1);
  await tracked;
  assert.ok(settled && settled.ok === false, 'the campaign is refused at its deadline');
  assert.equal(settled.error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  assert.equal(settled.error.details.reason, 'campaign_deadline');
  assert.match(settled.error.message, /receipt campaign c-dl exceeded its deadline/);
  held.release();
});

test('a NON-campaign request still expires at the 120 s default, unchanged', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 9_000_000;
  const holder = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 40007, ppid: 1, worktree: '/hold-4', tenantId: 'hold-4' } });
  const held = await holder.acquire({ phase: 'hold', resource: { cpuSlots: 1, memoryBytes: 10 } });
  const broker = new S.HostSlotBroker({ dir, capacity: 1, memoryBudgetBytes: 1000, defaultMemoryBytes: 10,
    kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5, now: () => clock,
    owner: { pid: 41009, ppid: 1, worktree: '/plain', tenantId: 'plain' } });
  assert.equal(broker.admissionTimeoutMs, 120_000, 'the 120 s default is untouched');
  const parked = makeTmp.deferredSleeps(broker);
  const pending = broker.acquire({ phase: 'plain' });
  let settled = null;
  const tracked = pending.then(() => { settled = { ok: true }; }, (error) => { settled = { ok: false, error }; });
  await pollUntilParked(parked, 1, () => settled !== null);
  assert.equal(settled, null, 'a plain request waits normally at first');
  clock += 120_001;
  await pollUntilParked(parked, 1);
  await tracked;
  assert.ok(settled && settled.ok === false, 'a plain request still expires at its 120 s budget');
  assert.equal(settled.error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  assert.equal(settled.error.details.reason, 'admission-budget');
  held.release();
});

// ─── The campaign rides on the PROCESS ENV, so no broker caller can forget it ───
// An earlier change made tools/with-test-slots.js turn the deflake campaign into `owner.campaign`. But
// the CTM suite runner (packages/ctm/bin/run-test-suite.js -> tools/test-runner-adapter/) builds its
// OWN broker owner (`runnerBrokerOwner`) with NO campaign, so its ticket was ordinary and expired on
// the 120 s admission budget -- the observed `[test-suite] admission expired after 120s ... reason
// admission-budget`. The broker now falls back to the process env tools/deflake.sh exports, so the
// runner path inherits the campaign ticket without naming it. Owner fixtures below are synthetic and
// neutral; each test restores the three env keys it touches.

// Set (or clear, when a value is omitted) the three deflake campaign env keys for one test.
function setCampaignEnv(t, { id, deadlineAt, ownerPid } = {}) {
  const keys = ['CTM_DEFLAKE_CAMPAIGN_ID', 'CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT', 'CTM_DEFLAKE_CAMPAIGN_PID'];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  const values = { CTM_DEFLAKE_CAMPAIGN_ID: id, CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT: deadlineAt, CTM_DEFLAKE_CAMPAIGN_PID: ownerPid };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = String(value);
  }
}

test('an acquire whose owner carries no campaign inherits the process env campaign and expires with campaign_deadline', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 11_000_000;
  const holder = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 40011, ppid: 1, worktree: '/env-hold', tenantId: 'env-hold' } });
  const held = await holder.acquire({ phase: 'hold', resource: { cpuSlots: 1, memoryBytes: 10 } });
  const deadline = clock + 600_000;
  setCampaignEnv(t, { id: 'env-campaign', deadlineAt: deadline, ownerPid: 41012 });
  // The suite-runner owner shape: NO `campaign` field (see runnerBrokerOwner). This is the exact
  // shape that starved before the fix.
  const broker = new S.HostSlotBroker({ dir, capacity: 1, memoryBudgetBytes: 1000, defaultMemoryBytes: 10,
    kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5, admissionTimeoutMs: 120_000, now: () => clock,
    owner: { pid: 41012, ppid: 1, worktree: '/runner', tenantId: 'runner' } });
  assert.deepEqual(broker.campaign, { id: 'env-campaign', deadlineAt: deadline, ownerPid: 41012 },
    'the broker derives the campaign from the process env when the owner names none');
  const parked = makeTmp.deferredSleeps(broker);
  const pending = broker.acquire({ phase: 'campaign' });
  let settled = null;
  const tracked = pending.then(() => { settled = { ok: true }; }, (error) => { settled = { ok: false, error }; });
  await pollUntilParked(parked, 1);
  const row = queuedRequestRow(dir, 'campaign:env-campaign');
  assert.ok(row, 'the STABLE campaign ticket id is the env-derived campaign id, not a random uuid');
  assert.equal(row.kind, 'receipt-campaign');
  assert.equal(row.campaignId, 'env-campaign');
  assert.equal(row.deadlineAt, deadline);
  assert.equal(row.pid, 41012, 'the row names the campaign owner');
  // Far past the 120 s per-request budget, still inside the deadline: the run WAITS.
  clock += 121_000;
  await pollUntilParked(parked, 6, () => settled !== null);
  assert.equal(settled, null, 'no INCONCLUSIVE at 120 s: the env-derived campaign keeps waiting');
  // Past the deadline: refused, and the reason NAMES the deadline.
  clock = deadline + 1;
  await pollUntilParked(parked, 1);
  await tracked;
  assert.ok(settled && settled.ok === false, 'the campaign is refused at its deadline');
  assert.equal(settled.error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  assert.equal(settled.error.details.reason, 'campaign_deadline');
  held.release();
});

test('control: no campaign env (or a malformed one) leaves a no-campaign owner an ordinary 120 s request, unchanged', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 12_000_000;
  // A malformed env -- an id with no finite deadline -- is refused WHOLE (an unbounded wait must
  // never be produced by a half-specified campaign).
  setCampaignEnv(t, { id: 'bad-env' });
  const malformed = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 41013, ppid: 1, worktree: '/bad-env', tenantId: 'bad-env' } });
  assert.equal(malformed.campaign, null, 'a half-specified campaign is never applied');
  // No env at all: exactly the earlier behaviour.
  setCampaignEnv(t, {});
  const holder = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 40013, ppid: 1, worktree: '/env-hold-2', tenantId: 'env-hold-2' } });
  const held = await holder.acquire({ phase: 'hold', resource: { cpuSlots: 1, memoryBytes: 10 } });
  const broker = new S.HostSlotBroker({ dir, capacity: 1, memoryBudgetBytes: 1000, defaultMemoryBytes: 10,
    kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 5, now: () => clock,
    owner: { pid: 41014, ppid: 1, worktree: '/env-plain', tenantId: 'env-plain' } });
  assert.equal(broker.campaign, null, 'no env -> no campaign');
  const parked = makeTmp.deferredSleeps(broker);
  const pending = broker.acquire({ phase: 'plain' });
  let settled = null;
  const tracked = pending.then(() => { settled = { ok: true }; }, (error) => { settled = { ok: false, error }; });
  await pollUntilParked(parked, 1, () => settled !== null);
  const row = S.readQueue(dir).requests.find((item) => item.state === 'REQUESTED');
  assert.ok(row, 'the request registered');
  assert.equal(row.kind, undefined, 'no campaign kind');
  assert.equal(row.campaignId, undefined, 'no campaign id');
  clock += 120_001;
  await pollUntilParked(parked, 1);
  await tracked;
  assert.ok(settled && settled.ok === false, 'a no-campaign request still expires at its 120 s budget');
  assert.equal(settled.error.details.reason, 'admission-budget');
  held.release();
});

test('the CTM suite-runner owner (test-runner-adapter runnerBrokerOwner) carries the env campaign through the broker', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deadline = 20_000_000;
  setCampaignEnv(t, { id: 'adapter', deadlineAt: deadline, ownerPid: process.pid });
  // The EXACT owner the adapter builds at its real broker construction site
  // (tools/test-runner-adapter/parts/02-read-delegated.js#runnerBrokerOwner). Driving the real site
  // is what proves the SUITE-RUNNER path carries the campaign, not a hand-built lookalike.
  const part = require('../../../tools/test-runner-adapter/parts/02-read-delegated');
  const owner = part.runnerBrokerOwner({
    brokerContext: { tenantId: 'adapter-tenant', runId: 'adapter-run', role: null },
    projectRoot: dir, laneName: 'ctm-changed',
    registry: { ownershipDescriptor: () => ({ id: 'reg', files: [] }) },
  });
  assert.equal('campaign' in owner, false, 'the adapter owner names NO campaign itself');
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, owner });
  assert.deepEqual(broker.campaign, { id: 'adapter', deadlineAt: deadline, ownerPid: process.pid },
    'the broker derives the campaign from the env, so the suite-runner path inherits the ticket');
});
