'use strict';

// The pending-ask store's
// durable mirror, and the WRITE-AMPLIFICATION bound on it.
//
// Why this file exists: lib/hub-bridge-pending.js writes its file on a chain that every caller fires and
// forgets (`void persist()`). The obvious implementation — one chained write per call — makes a retry
// burst cost one tmp+fsync+rename cycle PER REFUSAL, and the first caller to await the chain tail pays
// for all of them. In a unit-test process that showed up as a >30 s silent test, killed by the
// launcher's post-test stall detector; see the refusal-audit block of tests/hub-bridge-refusal-audit.test.js.
//
// These tests pin the property that fixes it: at most ONE snapshot waits behind the write in flight, and
// it is always the newest, so a burst coalesces to O(1) writes. They also pin what must NOT change —
// settled()'s ordering, the never-reject contract, the audit of a failed write, and what a reset() does
// to a snapshot that was queued but never written.
//
// The atomic write is INJECTED: the store destructures `writeFileAtomic` from the shared fs-replace
// export when it loads, so this file patches that export once — BEFORE the store module is required —
// and routes each write by the FILE'S DIRECTORY to the writer a test registered for its own temp dir.
// Routing by path (rather than a mutable "current writer") means a fire-and-forget drain from an earlier
// test can never reach a later test's recorder. Nothing here writes a real pending file.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fspReplace = require('@memda/shared/platform/fs-replace.js');

const REAL_WRITE_ATOMIC = fspReplace.writeFileAtomic;

// dir -> that store's atomic write. Installed before the store module loads, so the store's destructured
// `writeFileAtomic` binding IS this function.
const writersByDir = new Map();
fspReplace.writeFileAtomic = (file, data, options) => {
  const writer = writersByDir.get(path.dirname(file));
  return writer ? writer(file, data, options) : REAL_WRITE_ATOMIC(file, data, options);
};

const { createPendingStore, PENDING_FILE, PENDING_TTL_SEC, ASK_IDLE_TTL_MS, expiresAtOf, TOMBSTONE_OUTCOMES } = require('../lib/hub-bridge-pending.js');
// The coalescing writer is its own leaf module; the store above delegates to it, and
// the section at the end drives it directly. It requires nothing, so requiring it here is inert.
const { createCoalescingWriter } = require('../lib/hub-bridge-pending-writer.js');

const madeDirs = [];

test.after(() => {
  // Restore the real implementation so nothing this file installed can leak into another test.
  writersByDir.clear();
  fspReplace.writeFileAtomic = REAL_WRITE_ATOMIC;
  for (const dir of madeDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('the store pins the file name and the outcome vocabulary', () => {
  assert.equal(PENDING_FILE, 'hub-bridge-pending.json');
  assert.deepEqual(TOMBSTONE_OUTCOMES, ['allow', 'deny', 'expired']);
});

/** Yield a macrotask, so anything the store scheduled on a microtask or the fs pool has run. */
function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Build a store on its OWN temp dir, with `writer` as its atomic write. Made-up ids only. */
function makeStore(writer, randomUUID = () => 'made-up-id') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-pending-'));
  madeDirs.push(dir);
  writersByDir.set(dir, writer.writeFileAtomic);
  const audits = [];
  const store = createPendingStore({
    now: () => 1_000_000,
    dataDir: () => dir,
    configured: () => true,
    randomUUID: randomUUID,
    readTextFile: () => null,
    fileMode: 0o600,
    broadcast: () => {},
    broadcastCleared: () => {},
    noteOwnerAskChange: () => {},
    forgetBrowserRow: () => {},
    audit: (row) => audits.push(row),
  });
  return { store, audits };
}

/** Distinct row ids, so a test that opens several asks can tell one from another. */
function idCounter(prefix) {
  let n = 0;
  return () => { n += 1; return prefix + '-' + n; };
}

/** A write that yields once, so a synchronous burst of persists lands WHILE one write is in flight. */
function yieldingWriter() {
  const writes = [];
  return {
    writes,
    writeFileAtomic: async (file, data) => {
      writes.push(JSON.parse(data));
      await tick();
    },
  };
}

/**
 * A write that stays in flight until the test releases it, so burst timing is explicit rather than
 * tick-counted. `writeStarted()` resolves when the NEXT write begins, so a test never polls.
 */
function gatedWriter() {
  const writes = [];
  const gates = [];
  const started = [];
  return {
    writes,
    writeFileAtomic: (file, data) => {
      writes.push(JSON.parse(data));
      for (const resolve of started.splice(0)) resolve();
      let release = null;
      const promise = new Promise((resolve) => { release = resolve; });
      gates.push(release);
      return promise;
    },
    /** Resolves once the next write has started (the write is then blocked until releaseInFlight). */
    writeStarted() {
      return new Promise((resolve) => started.push(resolve));
    },
    /** Resolve every write currently in flight (a write created after this call waits, too). */
    releaseInFlight() {
      for (const release of gates.splice(0)) release();
    },
  };
}

/**
 * Release writes as they start and wait until `settled` resolves. Driven by the rig's own
 * `writeStarted()` promise, NEVER by a fixed number of macrotask turns: the store's writeFile awaits
 * `fs.promises.mkdir` before the injected atomic write, and a tight `setImmediate` loop starves libuv's
 * poll phase, so the mkdir completion — and with it the write — can be delayed past any fixed turn
 * count (measured: ~1 run in 5 hung, which surfaced as the launcher's EXIT-HANG). A promise race cannot
 * be starved, and it also cannot spin hot: every iteration awaits.
 */
async function settleUntil(rig, settled) {
  let done = false;
  settled.then(() => { done = true; }, () => { done = true; });
  while (!done) {
    rig.releaseInFlight();
    await Promise.race([rig.writeStarted(), settled]);
  }
  await settled;
}

/** `settleUntil` for the store's own chain. */
function settle(writer, store) {
  return settleUntil(writer, store.settled());
}

// ---------------------------------------------------------------------------------------------
// The bound: a burst during one in-flight write is at most two writes, newest wins
// ---------------------------------------------------------------------------------------------

test('a burst of N persists during one in-flight write produces at most two writes', async () => {
  const writer = gatedWriter();
  const { store } = makeStore(writer);

  const N = 25;
  for (let i = 0; i < N; i += 1) store.tombstone(`made-up-ask-${i}`, 'deny');

  // The chain has not started (persist schedules the drain on a microtask); nothing has been written.
  assert.equal(writer.writes.length, 0, 'the burst alone starts nothing synchronously');

  await settle(writer, store);

  assert.ok(writer.writes.length <= 2, `a ${N}-deep burst must not queue one write per call (saw ${writer.writes.length})`);
  assert.equal(writer.writes.length, 1, 'with nothing in flight during the burst, the newest snapshot is the only write');
});

test('the one surviving write of a burst carries the NEWEST state, not the first call’s', async () => {
  const writer = gatedWriter();
  const { store } = makeStore(writer);

  // The first call starts a write that stays in flight; the next 24 only re-queue a newer snapshot.
  const firstStarted = writer.writeStarted();
  store.tombstone('made-up-ask-0', 'deny');
  await firstStarted;
  for (let i = 1; i < 25; i += 1) store.tombstone(`made-up-ask-${i}`, 'deny');

  await settle(writer, store);

  assert.equal(writer.writes.length, 2, 'the in-flight write plus ONE coalesced write, never one per call');
  const last = writer.writes[writer.writes.length - 1];
  assert.equal(last.tombstones.length, 25, 'the surviving snapshot holds the newest state (all 25 asks)');
  for (let i = 0; i < 25; i += 1) {
    assert.ok(last.tombstones.some((t) => t.id === `made-up-ask-${i}`), `the newest snapshot kept made-up-ask-${i}`);
  }
});

test('a yielding write still coalesces a synchronous burst (no gate, real timing)', async () => {
  const writer = yieldingWriter();
  const { store } = makeStore(writer);

  for (let i = 0; i < 50; i += 1) store.tombstone(`made-up-ask-${i}`, 'expired');

  await store.settled();
  assert.ok(writer.writes.length <= 2, `50 persists around one yielding write must coalesce (saw ${writer.writes.length})`);
});

// ---------------------------------------------------------------------------------------------
// settled() ordering
// ---------------------------------------------------------------------------------------------

test('settled() resolves only after the newest snapshot queued before the call is on disk', async () => {
  const writer = gatedWriter();
  const { store } = makeStore(writer);

  const firstStarted = writer.writeStarted();
  store.tombstone('made-up-ask-0', 'deny');
  await firstStarted; // write 1 in flight
  store.tombstone('made-up-ask-1', 'deny'); // queued, not yet written

  let resolved = false;
  const chain = store.settled().then(() => { resolved = true; });
  await tick();
  assert.equal(resolved, false, 'settled() must not resolve while a queued snapshot is unwritten');

  const secondStarted = writer.writeStarted();
  writer.releaseInFlight();
  await secondStarted; // the coalesced write started
  assert.equal(resolved, false, 'settled() waits for the newest snapshot, not just the first');

  writer.releaseInFlight();
  await chain;
  assert.equal(resolved, true, 'settled() resolves once the newest snapshot is on disk');
  const last = writer.writes[writer.writes.length - 1];
  assert.deepEqual(last.tombstones.map((t) => t.id), ['made-up-ask-0', 'made-up-ask-1']);
});

// ---------------------------------------------------------------------------------------------
// Failure: audited, and persist() never rejects
// ---------------------------------------------------------------------------------------------

test('a failing write is audited and persist() never rejects', async () => {
  const failure = Object.assign(new Error('made-up disk failure'), { code: 'E_MADE_UP' });
  const writer = {
    writes: 0,
    writeFileAtomic: async () => {
      writer.writes += 1;
      throw failure;
    },
  };
  const { store, audits } = makeStore(writer);

  let rejected = false;
  let result = null;
  try {
    result = await store.persist();
  } catch {
    rejected = true;
  }
  assert.equal(rejected, false, 'persist() resolves even when the write fails');
  assert.equal(result.ok, false, 'the failure is reported, not thrown');
  assert.equal(result.error, failure);
  assert.equal(writer.writes, 1);
  assert.equal(audits.length, 1, 'the failure is REPORTed as one audit row');
  assert.equal(audits[0].kind, 'pending_persist_failed');
  assert.equal(audits[0].ok, false);
  assert.equal(audits[0].reason, 'E_MADE_UP', 'the audit names the error code, bounded');
});

test('a failing write does not wedge the chain: a later persist still lands', async () => {
  let fail = true;
  const writes = [];
  const writer = {
    writeFileAtomic: async (file, data) => {
      writes.push(JSON.parse(data));
      if (fail) throw new Error('made-up failure');
    },
  };
  const { store } = makeStore(writer);

  await store.persist();
  assert.equal(writes.length, 1);
  fail = false;
  store.tombstone('made-up-ask-after', 'allow');
  await store.settled();
  assert.equal(writes.length, 2, 'the chain is idle again after a failure');
  assert.ok(writes[1].tombstones.some((t) => t.id === 'made-up-ask-after'));
});

// ---------------------------------------------------------------------------------------------
// reset() during a drain cannot write a pre-reset snapshot after the reset
// ---------------------------------------------------------------------------------------------

test('reset() during a drain drops the snapshot that was queued but not yet written', async () => {
  const writer = gatedWriter();
  const { store } = makeStore(writer);

  const firstStarted = writer.writeStarted();
  store.tombstone('made-up-ask-a', 'deny'); // write 1: in flight
  await firstStarted;
  store.tombstone('made-up-ask-b', 'deny'); // queued: the pre-reset state {a, b}
  assert.equal(writer.writes.length, 1, 'still only one write has started');

  store.reset();

  await settle(writer, store);
  assert.equal(writer.writes.length, 1, 'the pre-reset queued snapshot was never written');
  assert.deepEqual(
    writer.writes[0].tombstones.map((t) => t.id),
    ['made-up-ask-a'],
    'only the write that was already in flight landed',
  );
});

test('a snapshot queued AFTER a reset is still written, with no pre-reset state in it', async () => {
  const writer = gatedWriter();
  const { store } = makeStore(writer);

  const firstStarted = writer.writeStarted();
  store.tombstone('made-up-ask-a', 'deny');
  await firstStarted;
  writer.releaseInFlight();
  await store.settled();
  assert.equal(writer.writes.length, 1);

  store.reset();
  const secondStarted = writer.writeStarted();
  store.tombstone('made-up-ask-c', 'deny');
  await secondStarted;
  writer.releaseInFlight();
  await store.settled();

  assert.equal(writer.writes.length, 2, 'the store is not wedged: a post-reset snapshot is written');
  assert.deepEqual(writer.writes[1].tombstones.map((t) => t.id), ['made-up-ask-c'], 'nothing pre-reset survives');
});

test('reset() while the drain is scheduled but not yet run writes nothing', async () => {
  const writer = gatedWriter();
  const { store } = makeStore(writer);

  store.tombstone('made-up-ask-a', 'deny'); // schedules the drain on a microtask
  store.reset(); // drops the queued snapshot before the drain can take it
  await store.settled();
  await tick();

  assert.equal(writer.writes.length, 0, 'a reset before the drain ran means nothing to write');
});

// ---------------------------------------------------------------------------------------------
// The writer module directly (lib/hub-bridge-pending-writer.js) — the same bounds, no store between
// ---------------------------------------------------------------------------------------------

/** A gated `writeFile(payload)` for the writer module: each write blocks until the test releases it. */
function writerRig() {
  const writes = [];
  const started = [];
  const gates = [];
  return {
    writes,
    writeFile: (payload) => {
      writes.push(payload);
      for (const resolve of started.splice(0)) resolve();
      let release = null;
      const promise = new Promise((resolve) => { release = resolve; });
      gates.push(release);
      return promise;
    },
    /** Resolves once the next write has started (it is then blocked until releaseInFlight). */
    writeStarted: () => new Promise((resolve) => started.push(resolve)),
    /** Resolve every write currently in flight (a write created after this call waits, too). */
    releaseInFlight: () => { for (const release of gates.splice(0)) release(); },
  };
}

/** `settleUntil` for the writer module's own chain. */
function settleWriter(rig, writer) {
  return settleUntil(rig, writer.settled());
}

test('writer: a burst of N persists during one in-flight write is at most two writes, newest wins', async () => {
  const rig = writerRig();
  const writer = createCoalescingWriter({ writeFile: rig.writeFile, audit: () => {} });

  const firstStarted = rig.writeStarted();
  writer.persist({ seq: 0 });
  await firstStarted; // write 1 in flight
  for (let i = 1; i < 25; i += 1) writer.persist({ seq: i }); // all coalesce into the one waiting slot

  await settleWriter(rig, writer);

  assert.equal(rig.writes.length, 2, 'the in-flight write plus ONE coalesced write, never one per call');
  assert.deepEqual(rig.writes[1], { seq: 24 }, 'the surviving write carries the NEWEST payload');
});

test('writer: settled() resolves only after the newest payload queued before the call is on disk', async () => {
  const rig = writerRig();
  const writer = createCoalescingWriter({ writeFile: rig.writeFile, audit: () => {} });

  const firstStarted = rig.writeStarted();
  writer.persist({ seq: 0 });
  await firstStarted; // write 1 in flight
  writer.persist({ seq: 1 }); // queued, not yet written

  let resolved = false;
  const chain = writer.settled().then(() => { resolved = true; });
  await tick();
  assert.equal(resolved, false, 'a queued payload keeps settled() pending');

  const secondStarted = rig.writeStarted();
  rig.releaseInFlight();
  await secondStarted;
  assert.equal(resolved, false, 'settled() waits for the newest payload, not just the first');

  rig.releaseInFlight();
  await chain;
  assert.equal(resolved, true, 'settled() resolves once the newest payload is on disk');
  assert.deepEqual(rig.writes[rig.writes.length - 1], { seq: 1 });
});

test('writer: a failed write is audited once and persist() never rejects', async () => {
  const failure = Object.assign(new Error('made-up writer failure'), { code: 'E_WRITER' });
  const audits = [];
  const writer = createCoalescingWriter({
    writeFile: async () => { throw failure; },
    audit: (row) => audits.push(row),
  });

  let rejected = false;
  let result = null;
  try {
    result = await writer.persist({ seq: 0 });
  } catch {
    rejected = true;
  }
  assert.equal(rejected, false, 'persist() resolves even when the write fails');
  assert.equal(result.ok, false, 'the failure is reported, not thrown');
  assert.equal(result.error, failure);
  assert.equal(audits.length, 1, 'the failure is REPORTed as one audit row');
  assert.deepEqual(audits[0], { kind: 'pending_persist_failed', ok: false, reason: 'E_WRITER' });
});

test('writer: reset() during a drain drops the payload that was queued but not yet written', async () => {
  const rig = writerRig();
  const writer = createCoalescingWriter({ writeFile: rig.writeFile, audit: () => {} });

  const firstStarted = rig.writeStarted();
  writer.persist({ seq: 'in-flight' });
  await firstStarted;
  writer.persist({ seq: 'queued-before-reset' });
  assert.equal(rig.writes.length, 1, 'still only the in-flight write has started');

  writer.reset();

  await settleWriter(rig, writer);
  assert.equal(rig.writes.length, 1, 'the pre-reset queued payload was never written');
  assert.deepEqual(rig.writes[0], { seq: 'in-flight' }, 'only the write already in flight landed');
});

// ---------------------------------------------------------------------------------------------
// The MERGED DENY: one card
// stands for a session's exec ask AND its read ask, so one Deny on that card must settle BOTH rows.
// Strictly scoped: only an `exec` row reaches for a partner, only a non-browser `read` row can be one,
// and only on the SAME machine AND caller session.
// ---------------------------------------------------------------------------------------------

test('denyMerged denies the exec row AND the read row of the same machine × caller session', () => {
  const { store } = makeStore(yieldingWriter(), idCounter('ask'));
  const exec = store.request({ machineId: 'm-1', callerSessionId: 's-1', tier: 'exec', op: 'exec', summary: 'git status' });
  const read = store.request({ machineId: 'm-1', callerSessionId: 's-1', tier: 'read', op: 'mcp.list', summary: '/etc/hosts' });
  const otherSession = store.request({ machineId: 'm-1', callerSessionId: 's-2', tier: 'read', op: 'mcp.list' });
  const otherMachine = store.request({ machineId: 'm-2', callerSessionId: 's-1', tier: 'read', op: 'mcp.list' });

  const removed = store.denyMerged(exec.id);
  assert.deepEqual(removed.map((row) => row.id), [exec.id, read.id], 'both halves of the merge are removed');
  assert.deepEqual(
    store.list().map((row) => row.id).sort(),
    [otherSession.id, otherMachine.id].sort(),
    'a read row of another session, and of another machine, is untouched',
  );
  // Both removals are tombstoned `deny`, so a later call on either id is answered with what happened.
  assert.deepEqual(store.tombstoneOf(exec.id), { outcome: 'deny', at: 1_000_000 });
  assert.deepEqual(store.tombstoneOf(read.id), { outcome: 'deny', at: 1_000_000 });
  // An id that is already gone is a no-op, not a second removal.
  assert.deepEqual(store.denyMerged(exec.id), []);
});

test('denyMerged on a READ row denies only it, and a browser row is never a partner', () => {
  const { store } = makeStore(yieldingWriter(), idCounter('ask'));
  const read = store.request({ machineId: 'm-1', callerSessionId: 's-1', tier: 'read', op: 'mcp.list' });
  const exec = store.request({ machineId: 'm-1', callerSessionId: 's-1', tier: 'exec', op: 'exec' });
  // The read row is NOT the merged card's id, so its own Deny settles only itself (the exec ask stays).
  assert.deepEqual(store.denyMerged(read.id).map((row) => row.id), [read.id]);
  assert.deepEqual(store.list().map((row) => row.id), [exec.id], 'the exec row is still open');
  assert.equal(store.tombstoneOf(exec.id), null, 'nothing was decided for the exec row');

  // A browser row living in the shared map is never the read partner (its decision is the door store's).
  store.pending.set('browser-ask', {
    id: 'browser-ask', kind: 'browser', machineId: 'm-1', machineName: '', callerSessionId: 's-9', tier: 'read', op: '', summary: '', at: 1_000_000,
  });
  const solo = store.request({ machineId: 'm-1', callerSessionId: 's-9', tier: 'exec', op: 'exec' });
  assert.deepEqual(store.denyMerged(solo.id).map((row) => row.id), [solo.id], 'only the exec row is removed');
  assert.equal(store.pending.has('browser-ask'), true, 'the browser row is left for the door store to decide');
});

test('rows without a caller session are never merged — no session, no partner', () => {
  const { store } = makeStore(yieldingWriter(), idCounter('ask'));
  const exec = store.request({ machineId: 'm-1', callerSessionId: '', tier: 'exec', op: 'exec' });
  const read = store.request({ machineId: 'm-1', callerSessionId: '', tier: 'read', op: 'mcp.list' });
  assert.deepEqual(store.denyMerged(exec.id).map((row) => row.id), [exec.id]);
  assert.equal(store.pending.has(read.id), true, 'two unrelated session-less asks are never one card');
});

// ---------------------------------------------------------------------------------------------
// The IDLE
// rule. An ask closes 30 min after its last ACTIVITY (a raise, a re-ask, or a status read naming it),
// not 24 h after its last ask: a session that ended issues nothing, so its card must not sit in the
// owner's inbox inviting a tap with nobody on the other end. The 24 h cap still applies on top.
// ---------------------------------------------------------------------------------------------

/** The store's own start instant (a real epoch ms, so minute-scale offsets stay positive), so a test
 *  can name either bound as an absolute number. */
const T0 = 1_700_000_000_000;

/**
 * A store on its own temp dir with a MUTABLE clock (`clock.now`), so a test drives either expiry rule
 * without touching a real one. `rows` (when given) is the store's file, read once at the first hydrate.
 */
function makeClockedStore({ rows = null, idPrefix = 'ask' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-pending-idle-'));
  madeDirs.push(dir);
  const writer = yieldingWriter();
  writersByDir.set(dir, writer.writeFileAtomic);
  const clock = { now: T0 };
  const store = createPendingStore({
    now: () => clock.now,
    dataDir: () => dir,
    configured: () => true,
    randomUUID: idCounter(idPrefix),
    readTextFile: () => rows,
    fileMode: 0o600,
    broadcast: () => {},
    broadcastCleared: () => {},
    noteOwnerAskChange: () => {},
    forgetBrowserRow: () => {},
    audit: () => {},
  });
  return { store, clock, writer };
}

test('expiresAtOf: the close instant is the EARLIER of the idle window and the 24 h cap', () => {
  assert.equal(ASK_IDLE_TTL_MS, 1800000, '30 minutes, = 3 × the longest status long-poll (wait_s <= 600 s)');
  assert.equal(expiresAtOf({ askedAt: T0, lastActivityAt: T0 }), T0 + ASK_IDLE_TTL_MS, 'a fresh row closes on the idle rule');
  // Activity inside the window moves the instant with it, minute by minute.
  assert.equal(expiresAtOf({ askedAt: T0, lastActivityAt: T0 + 600_000 }), T0 + 600_000 + ASK_IDLE_TTL_MS);
  // The 24 h cap wins the moment the idle window would run past it.
  assert.equal(expiresAtOf({ askedAt: T0, lastActivityAt: T0 + PENDING_TTL_SEC * 1000 }), T0 + PENDING_TTL_SEC * 1000);
  // A row with no activity stamp at all (an older file) reads its ask stamp, never a longer life.
  assert.equal(expiresAtOf({ askedAt: T0 }), T0 + ASK_IDLE_TTL_MS);
  // A row whose only stamp is the ask's creation (a file older than the `askedAt`) measures from it.
  assert.equal(expiresAtOf({ at: T0 }), T0 + ASK_IDLE_TTL_MS, 'neither stamp wins over the idle rule');
});

test('an ask nobody checks is open at +29:59 and pruned at +30:00, with an `expired` tombstone', () => {
  const { store, clock } = makeClockedStore();
  const row = store.request({ machineId: 'box-a', callerSessionId: 's1', tier: 'exec', op: 'exec' });
  assert.equal(store.get(row.id).id, row.id, 'the row is open when it is minted');
  assert.equal(store.expiresAtOf(row.id), T0 + ASK_IDLE_TTL_MS, 'a mint is the first activity');

  clock.now = T0 + ASK_IDLE_TTL_MS - 1;
  assert.deepEqual(store.pruneExpired(), [], 'nothing to prune one millisecond inside the idle window');
  assert.equal(store.list().length, 1, 'and the row is still listed');

  clock.now = T0 + ASK_IDLE_TTL_MS;
  assert.deepEqual(store.pruneExpired(), [row.id], 'at the idle instant the row is gone');
  assert.equal(store.list().length, 0, 'and it is no longer listed');
  assert.deepEqual(store.tombstoneOf(row.id), { outcome: 'expired', at: T0 + ASK_IDLE_TTL_MS }, 'the expiry is remembered');
  assert.equal(store.expiresAtOf(row.id), null, 'a pruned id has no close instant — it is not open');
});

test('`noteActivity` 29 min in re-opens the window, and the stamp never moves BACKWARDS', () => {
  const { store, clock } = makeClockedStore();
  const row = store.request({ machineId: 'box-a', callerSessionId: 's1', tier: 'exec', op: 'exec' });

  clock.now = T0 + 29 * 60 * 1000; // 29 min in — 1 min left
  assert.equal(store.noteActivity(row.id, clock.now), true, 'a status read names an open row');
  assert.equal(store.expiresAtOf(row.id), clock.now + ASK_IDLE_TTL_MS, 'the window now runs from the read');

  // The read that kept it alive is exactly what the old 24 h rule could not see.
  clock.now = T0 + ASK_IDLE_TTL_MS + 1;
  assert.deepEqual(store.pruneExpired(), [], 'the re-stamped row is still open 30 min after its ORIGINAL ask');
  assert.equal(store.list().length, 1);

  // A stale caller can never SHORTEN the row's life: an older stamp is ignored.
  assert.equal(store.noteActivity(row.id, T0), true, 'the call is still recorded');
  assert.equal(store.expiresAtOf(row.id), T0 + 29 * 60 * 1000 + ASK_IDLE_TTL_MS, 'the later stamp stands');
});

test('the 24 h cap still closes a row whose last activity was minutes ago', () => {
  const { store, clock } = makeClockedStore();
  const row = store.request({ machineId: 'box-a', callerSessionId: 's1', tier: 'exec', op: 'exec' });

  clock.now = T0 + PENDING_TTL_SEC * 1000 - 5 * 60 * 1000; // 23 h 55 min in
  assert.equal(store.noteActivity(row.id, clock.now), true);
  assert.equal(store.expiresAtOf(row.id), T0 + PENDING_TTL_SEC * 1000,
    'the idle window would run past the cap, so the cap is the closer instant');

  clock.now = T0 + PENDING_TTL_SEC * 1000 - 1;
  assert.deepEqual(store.pruneExpired(), [], 'still open one millisecond before the cap');
  clock.now = T0 + PENDING_TTL_SEC * 1000;
  assert.deepEqual(store.pruneExpired(), [row.id], 'the cap closes it even though it was checked 5 min ago');
  assert.deepEqual(store.tombstoneOf(row.id), { outcome: 'expired', at: T0 + PENDING_TTL_SEC * 1000 });
});

test('a hydrated row with no `lastActivityAt` falls back to its ask stamp', () => {
  const rows = JSON.stringify({
    v: 1,
    rows: [
      // Written by an older build: no `lastActivityAt`. Its ask stamp is 29 min before the clock.
      { id: 'old-1', machineId: 'box-a', callerSessionId: 's1', tier: 'exec', op: 'exec', summary: '', at: T0 - 29 * 60 * 1000, askedAt: T0 - 29 * 60 * 1000 },
      // The same shape, but it has already sat past the idle window: the file's row is dropped at hydrate.
      { id: 'old-2', machineId: 'box-b', callerSessionId: 's2', tier: 'read', op: 'read', summary: '', at: T0 - ASK_IDLE_TTL_MS, askedAt: T0 - ASK_IDLE_TTL_MS },
      // An explicit stamp wins over the fallback.
      { id: 'old-3', machineId: 'box-c', callerSessionId: 's3', tier: 'read', op: 'read', summary: '', at: T0 - 60 * 60 * 1000, askedAt: T0 - 60 * 60 * 1000, lastActivityAt: T0 - 60_000 },
    ],
    tombstones: [],
  });
  const { store, clock } = makeClockedStore({ rows });

  assert.deepEqual(store.list().map((r) => r.id), ['old-1', 'old-3'], 'the past-idle row is dropped, the rest kept');
  assert.equal(store.expiresAtOf('old-1'), T0 - 29 * 60 * 1000 + ASK_IDLE_TTL_MS, 'no stamp at all reads the ask stamp');
  assert.equal(store.expiresAtOf('old-3'), T0 - 60_000 + ASK_IDLE_TTL_MS, 'an explicit stamp is the activity');

  // One minute past hydrate, the fallback row's idle window is up (its ask stamp + 30 min) while the
  // explicitly-stamped row, checked a minute ago, is untouched.
  clock.now = T0 + 60_000;
  assert.deepEqual(store.pruneExpired(), ['old-1'], 'the fallback row closes on its ask stamp, one minute after hydrate');
  assert.deepEqual(store.list().map((r) => r.id), ['old-3'], 'and the row that was checked a minute ago stays');
});

test('`noteActivity` is a no-op for an unknown id and a browser row, and the stamp is PERSISTED', async () => {
  const { store, writer, clock } = makeClockedStore();
  assert.equal(store.noteActivity('no-such-ask', T0), false, 'an unknown id is never invented');
  store.pending.set('browser-ask', {
    id: 'browser-ask', kind: 'browser', machineId: 'm-1', machineName: '', callerSessionId: 's-9', tier: 'read', op: '', summary: '', at: T0,
  });
  assert.equal(store.noteActivity('browser-ask', T0), false, 'a browser row\'s life belongs to the door store');

  const row = store.request({ machineId: 'box-a', callerSessionId: 's1', tier: 'exec', op: 'exec' });
  clock.now = T0 + 5 * 60 * 1000;
  store.noteActivity(row.id, clock.now);
  await store.settled();

  const written = writer.writes[writer.writes.length - 1];
  const persisted = written.rows.find((r) => r.id === row.id);
  assert.equal(persisted.lastActivityAt, clock.now, 'the activity stamp is on the file, so a restart keeps the reprieve');
  assert.equal(persisted.askedAt, T0, 'and the ask stamp is not disturbed by it');
});
