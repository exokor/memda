'use strict';

// Peer-frame ingest coalescing:
//
// `_notifyChanged` arms ONE 250 ms timer (CATALOG_CHANGE_COALESCE_MS = LIST_DELTA_MIN_INTERVAL_MS,
// lib/broadcast-serialize.js:103) if none is armed, and the timer runs the `onChange` fan-out once —
// so a burst of box list frames no longer rebuilds `remoteRows` + stringifies per FRAME. Recording is
// NOT coalesced: every frame still lands in `_catalogs` and `_lastGood`.
// `_fenceContext` memoizes `ledgerFn(id)` per id per frame exactly like `isLineage(owner)` (a
// memoized throw is re-applied), so clause 4 pays one ledger lookup per DISTINCT id per frame.
//
// Hermetic: the real lib module is driven with injected peers; the deps' clock and timer are fakes, so
// every assertion counts CALLS, never wall time — INCLUDING the meta-test, which drives a simulated
// 10 s of timer time through the same injected scheduler (call-count tests, not timing tests;
// no wall clock and no monitorEventLoopDelay anywhere). `process.env` is written only inside the one
// test that needs a flag and restored in `finally`. No port is opened, no db is read.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const catalog = require('../lib/remote-machine-catalog');
// The part directly: `_fenceContext`/`_notifyChanged`/`_cancelCatalogChange` are the part's own exports
// (the barrel surfaces only the public subset), and the part IS the module the barrel composes.
const part = require('../lib/remote-machine-catalog/parts/02-last-good');
const { LIST_DELTA_MIN_INTERVAL_MS } = require('../lib/broadcast-serialize');

const M1 = 'wp2-coalesce-box';
const LOCAL_ID = 'wp2-coalesce-hub';

// A real timer for the one failure-path test that proves the module recovers after a throwing
// setTimeoutFn (its recovery frame arms for real; `reset()` clears it before it can fire).
const realSetTimeout = setTimeout;

after(() => { reset(); });

/**
 * The injected surface. `registry` deliberately carries NO `onHealthTransition`, so `_d()` never
 * subscribes to the real machine-registry (and `_resetForTests` has nothing to drop).
 * `lastGoodPath: () => ''` keeps the last-good write off the filesystem — its TIMER still arms (per
 * the rule that recording is not coalesced); it is simply a no-path no-op when it fires.
 */
function baseDeps(extra = {}) {
  return {
    registry: { listMachines: () => ({ machines: [] }) },
    localSession: () => false,
    localInstanceId: () => LOCAL_ID,
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange: () => {},
    now: () => 1_000_000,
    log: { warn() {}, error() {}, log() {} },
    lastGoodPath: () => '',
    ...extra,
  };
}

/** A recording logger — the failure paths assert exactly one REPORT, so the sink is a spy. */
function spyLog() {
  const warns = [];
  return { warns, warn: (line) => warns.push(line), error: () => {}, log: () => {} };
}

/**
 * A deterministic timer harness for deps.setTimeoutFn/clearTimeoutFn. Two module timers ride these
 * deps (the 250 ms change fan-out and the 5000 ms last-good write), so every helper filters by `ms`
 * rather than by arming order.
 *
 * It also carries a SIMULATED clock: `setTimeoutFn` stamps each handle with `now + ms`, and
 * `advanceTo(t)` fires every handle due at or before `t` in (due, arming) order. That is how the
 * meta-test walks 10 s of timer time in a few ms of real time with no wall clock at all.
 */
function fakeTimers() {
  const armed = [];
  const cleared = [];
  let now = 0;
  return {
    armed,
    cleared,
    setTimeoutFn: (fn, ms) => {
      const handle = { fn, ms, at: now + ms, fired: false, unrefed: false, unref() { this.unrefed = true; } };
      armed.push(handle);
      return handle;
    },
    clearTimeoutFn: (handle) => { cleared.push(handle); if (handle) handle.cleared = true; },
    /** Armed-but-unfired handles for one delay, in arming order. */
    pending(ms) { return armed.filter((h) => !h.fired && !h.cleared && h.ms === ms); },
    /** Fire the oldest pending timer of that delay; false when none is armed. */
    fire(ms) {
      const handle = this.pending(ms)[0];
      if (!handle) return false;
      handle.fired = true;
      handle.fn();
      return true;
    },
    /** Advance the SIMULATED clock to `target`, firing every due handle in (due-time, arming) order. */
    advanceTo(target) {
      for (;;) {
        const due = armed
          .map((handle, index) => ({ handle, index }))
          .filter(({ handle }) => !handle.fired && !handle.cleared && handle.at <= target)
          .sort((a, b) => (a.handle.at - b.handle.at) || (a.index - b.index))[0];
        if (!due) break;
        now = Math.max(now, due.handle.at);
        due.handle.fired = true;
        due.handle.fn();
      }
      now = Math.max(now, target);
    },
  };
}

function start(deps) {
  catalog._resetForTests(); // clears S._catalogChangeTimer + the last-good write timer (module state)
  catalog.configure(deps);
  return deps;
}

function sessionRow(id, extra = {}) {
  return { id, label: id, type: 'pty', status: 'running', ...extra };
}

function reset() {
  catalog._resetForTests();
  catalog.configure(null);
}

const CHANGE_MS = part.CATALOG_CHANGE_COALESCE_MS;
const WRITE_MS = 5000; // LAST_GOOD_WRITE_COALESCE_MS — the separate, pre-existing write timer

// ---------------------------------------------------------------------------------------------
// One fan-out per 250 ms window
// ---------------------------------------------------------------------------------------------

test('20 changed frames inside one window fan out exactly ONCE, and the next frame after the window fans out again', () => {
  const timers = fakeTimers();
  let changes = 0;
  const deps = start(baseDeps({ onChange: () => { changes += 1; }, setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn }));

  for (let i = 0; i < 20; i += 1) catalog.recordSessionList(M1, [sessionRow(`ac2c-${i}`)], deps);

  assert.equal(changes, 0, 'no synchronous fan-out any more — the burst is coalesced');
  assert.equal(timers.pending(CHANGE_MS).length, 1, 'ONE change timer for 20 frames');
  assert.equal(timers.pending(CHANGE_MS)[0].unrefed, true, 'the change timer is unref\'d (never holds the process open)');
  assert.equal(timers.pending(CHANGE_MS)[0].ms, 250, 'the window is the 250 ms list floor');
  assert.equal(CHANGE_MS, LIST_DELTA_MIN_INTERVAL_MS, 'CATALOG_CHANGE_COALESCE_MS IS the list-delta floor');

  assert.equal(timers.fire(CHANGE_MS), true, 'the armed timer fires');
  assert.equal(changes, 1, '20 frames ⇒ exactly 1 onChange');

  // A frame AFTER the window arms a fresh timer (the fired one cleared the module slot).
  catalog.recordSessionList(M1, [sessionRow('ac2c-after')], deps);
  assert.equal(changes, 1, 'still 1 until the new window elapses');
  assert.equal(timers.fire(CHANGE_MS), true);
  assert.equal(changes, 2, 'one more after the window ⇒ 2');
  reset();
});

test('(extra): a frame that rides an armed timer never re-arms it — the window is not reset', () => {
  const timers = fakeTimers();
  let changes = 0;
  const deps = start(baseDeps({ onChange: () => { changes += 1; }, setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn }));

  catalog.recordSessionList(M1, [sessionRow('ac2c-r1')], deps);
  const first = timers.pending(CHANGE_MS)[0];
  catalog.recordSessionList(M1, [sessionRow('ac2c-r2')], deps);
  catalog.recordSessionList(M1, [sessionRow('ac2c-r3')], deps);
  assert.equal(timers.pending(CHANGE_MS).length, 1, 'three frames, one timer');
  assert.equal(timers.pending(CHANGE_MS)[0], first, 'the SAME handle — no re-arm');
  timers.fire(CHANGE_MS);
  assert.equal(changes, 1, 'the timer runs onChange exactly once for the whole burst');
  reset();
});

test('failure path: a throwing setTimeoutFn is REPORTED (one warn), never thrown, and the slot is left free', () => {
  const log = spyLog();
  let changes = 0;
  let boom = true;
  let scheduled = 0;
  const deps = start(baseDeps({
    log,
    onChange: () => { changes += 1; },
    setTimeoutFn: (fn, ms) => { if (boom) throw new Error('timers down'); scheduled += 1; return realSetTimeout(fn, ms); },
  }));

  assert.doesNotThrow(() => catalog.recordSessionList(M1, [sessionRow('ac2c-throw')], deps),
    'a faulty timer must never fail the ingest that armed it');
  assert.equal(scheduled, 0, 'nothing was scheduled');
  assert.equal(changes, 0);
  // TWO reports, one per caller of the throwing timer: this frame also runs the pre-existing last-good
  // WRITE scheduler, which reports `last-good write schedule failed` on the same fault.
  const changeWarns = log.warns.filter((line) => line.includes('catalog change schedule failed'));
  assert.equal(changeWarns.length, 1, 'exactly one REPORT line from the change scheduler');
  assert.match(changeWarns[0], /catalog change schedule failed: timers down/, 'the report names the cause');
  assert.equal(log.warns.length, 2, 'the sibling write scheduler reports its own failure (pre-existing, unchanged)');

  // The failure left S._catalogChangeTimer null, so the very next frame arms for real (no stuck slot).
  // TWO schedules: the last-good WRITE timer (its own first attempt threw too, so it is still unarmed)
  // and the change fan-out timer this test is about.
  boom = false;
  catalog.recordSessionList(M1, [sessionRow('ac2c-recover')], deps);
  assert.equal(scheduled, 2, 'a later frame arms normally — the failed attempt left no armed state');
  reset(); // clears the real timers the recovery armed
});

test('failure path: a throwing onChange is REPORTED when the timer fires, never thrown', () => {
  const timers = fakeTimers();
  const log = spyLog();
  const deps = start(baseDeps({
    log,
    onChange: () => { throw new Error('broadcast down'); },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  }));
  catalog.recordSessionList(M1, [sessionRow('ac2c-onchange-throw')], deps);
  assert.doesNotThrow(() => timers.fire(CHANGE_MS), 'the fan-out failure must not escape the timer callback');
  assert.equal(log.warns.length, 1);
  assert.match(log.warns[0], /onChange failed: broadcast down/);
  reset();
});

test('teardown: _resetForTests clears the armed change timer, so a later frame arms a fresh one', () => {
  const timers = fakeTimers();
  const deps = start(baseDeps({ onChange: () => {}, setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn }));
  catalog.recordSessionList(M1, [sessionRow('ac2c-teardown-1')], deps);
  assert.equal(timers.pending(CHANGE_MS).length, 1, 'armed');

  // _cancelCatalogChange is reached through _cancelLastGoodWrite — the part's one teardown entry
  // point, which is what 03-on-link.js's _resetForTests already calls.
  assert.doesNotThrow(() => catalog._resetForTests());
  catalog.configure(deps);
  catalog.recordSessionList(M1, [sessionRow('ac2c-teardown-2')], deps);
  assert.equal(timers.pending(CHANGE_MS).length, 2, 'a NEW timer was armed — the reset cleared the module slot');

  // The seam itself is idempotent and never throws on a stale/absent handle.
  assert.doesNotThrow(() => part._cancelCatalogChange());
  assert.doesNotThrow(() => part._cancelCatalogChange());
  catalog.recordSessionList(M1, [sessionRow('ac2c-teardown-3')], deps);
  assert.equal(timers.pending(CHANGE_MS).length, 3);
  reset();
});

// ---------------------------------------------------------------------------------------------
// The per-frame ledger memo
// ---------------------------------------------------------------------------------------------

/** Deps whose four fence peers count invocations; the ledger answers a fixed verdict per id. */
function countingFenceDeps({ ledger = () => ({ exists: false, currentOwner: '' }), localLive = () => false } = {}) {
  const counts = { localInstanceId: 0, ownerLineage: 0, localSession: 0, ledgerOwner: 0 };
  const ids = [];
  const deps = start(baseDeps({
    localInstanceId: () => { counts.localInstanceId += 1; return LOCAL_ID; },
    ownerLineage: (instanceId) => { counts.ownerLineage += 1; return instanceId === `${LOCAL_ID}-prior`; },
    localSession: (id) => { counts.localSession += 1; return localLive(id); },
    ledgerOwner: (id) => { counts.ledgerOwner += 1; ids.push(id); return ledger(id); },
  }));
  return { deps, counts, ids };
}

test('a 40-row frame sharing 3 ids is looked up in the ledger at most 3 times', () => {
  // Every row is REJECTED at clause 4 (the ledger says the hub owns it), and the dedupe above the
  // fence records only KEPT rows — so all 40 copies are fenced and the memo is what bounds the calls.
  const { deps, counts, ids } = countingFenceDeps({ ledger: () => ({ exists: true, currentOwner: LOCAL_ID }) });
  const rows = [];
  for (let i = 0; i < 40; i += 1) rows.push(sessionRow(`ac2d-shared-${i % 3}`));

  const entry = catalog.recordSessionList(M1, rows, deps);

  assert.deepEqual(entry.rows, [], 'all 40 copies are rejected at clause 4');
  assert.equal(entry.rejected.localLedger, 40, 'the rejection count is unchanged by the memo');
  assert.equal(counts.ledgerOwner, 3, 'one ledgerFn call per DISTINCT id per frame (was 40)');
  assert.deepEqual([...new Set(ids)].sort(), ['ac2d-shared-0', 'ac2d-shared-1', 'ac2d-shared-2']);
  reset();
});

test('control: the SAME 40-row frame with 40 distinct ids still costs 40 ledgerFn calls (the id is the key)', () => {
  const { deps, counts } = countingFenceDeps({ ledger: () => ({ exists: true, currentOwner: LOCAL_ID }) });
  const rows = [];
  for (let i = 0; i < 40; i += 1) rows.push(sessionRow(`ac2d-distinct-${i}`));
  catalog.recordSessionList(M1, rows, deps);
  assert.equal(counts.ledgerOwner, 40, 'distinct ids ⇒ no memo win — the frame memo is per id, never global');
  reset();
});

test('(extra): the PRE-FIX path — _fenceVerdict with no frame ctx, one context per row — costs 40 lookups', () => {
  const { deps, counts } = countingFenceDeps({ ledger: () => ({ exists: true, currentOwner: LOCAL_ID }) });
  // `_fenceVerdict(machineId, row, id, d)` with no `ctx` builds a FRESH `_fenceContext` per call, so no
  // memo can span rows — this is literally the un-memoized cost the change removes, on the same 40-row/3-id
  // shape as the test above.
  for (let i = 0; i < 40; i += 1) {
    const id = `ac2d-noframe-${i % 3}`;
    assert.equal(part._fenceVerdict(M1, sessionRow(id), id, deps).reason, 'localLedger');
  }
  assert.equal(counts.ledgerOwner, 40, 'one ctx per row ⇒ 40 ledger lookups (the frame memo makes it 3)');
  reset();
});

test('(extra): a memoized ledger THROW is re-applied per use, invoked once per id, verdict byte-identical', () => {
  const { deps, counts } = countingFenceDeps({ ledger: () => { throw new Error('ledger down'); } });
  const ctx = part._fenceContext(deps);
  assert.throws(() => ctx.ledgerOwner('ac2d-throw-id'), /ledger down/);
  assert.throws(() => ctx.ledgerOwner('ac2d-throw-id'), /ledger down/, 'the SAME throw is re-applied');
  assert.throws(() => ctx.ledgerOwner('ac2d-throw-id'), /ledger down/);
  assert.equal(counts.ledgerOwner, 1, 'one invocation for three uses');
  assert.throws(() => ctx.ledgerOwner('ac2d-other-id'), /ledger down/);
  assert.equal(counts.ledgerOwner, 2, 'a distinct id is looked up');

  // The verdict/fault shape is unchanged by the memo: clause 4 faults `localLedger` and the row is
  // kept, and the dedupe above the fence still collapses a KEPT duplicate.
  const rows = [sessionRow('ac2d-verdict-1'), sessionRow('ac2d-verdict-1'), sessionRow('ac2d-verdict-2')];
  const entry = catalog.recordSessionList(M1, rows, deps);
  assert.deepEqual(entry.rows.map((r) => r.id), ['ac2d-verdict-1', 'ac2d-verdict-2'],
    'the throwing ledger fails OPEN (row kept) and the duplicate is deduped');
  assert.deepEqual(entry.rejected, { thirdPartyTag: 0, ownEcho: 0, localLive: 0, localLedger: 0, fenceFault: 2 },
    'one localLedger fault for each DISTINCT id examined');
  reset();
});

test('(extra): the ledger memo is per-frame — a second frame re-reads the same id', () => {
  const { deps, counts } = countingFenceDeps({ ledger: () => ({ exists: true, currentOwner: LOCAL_ID }) });
  catalog.recordSessionList(M1, [sessionRow('ac2d-perframe')], deps);
  catalog.recordSessionList(M1, [sessionRow('ac2d-perframe')], deps);
  assert.equal(counts.ledgerOwner, 2, 'one lookup per frame, not a process-wide cache');
  reset();
});

// ---------------------------------------------------------------------------------------------
// Coalescing never drops a frame
// ---------------------------------------------------------------------------------------------

test('a frame while the timer is armed and a frame after it fires both reach recordSessionList', () => {
  const timers = fakeTimers();
  let changes = 0;
  let clock = 0;
  const deps = start(baseDeps({
    onChange: () => { changes += 1; },
    now: () => (clock += 1),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  }));

  const during = catalog.recordSessionList(M1, [sessionRow('ac2e-during')], deps);
  assert.equal(during.ok, true);
  assert.deepEqual(during.rows.map((r) => r.id), ['ac2e-during'], 'frame 1 recorded while the timer is armed');

  catalog.recordSessionList(M1, [sessionRow('ac2e-riding')], deps);
  assert.deepEqual(catalog.catalogFor(M1).rows.map((r) => r.id), ['ac2e-riding'],
    'frame 2 recorded too — only the fan-out coalesces, never the record');

  timers.fire(CHANGE_MS);
  assert.equal(changes, 1);

  const after = catalog.recordSessionList(M1, [sessionRow('ac2e-after')], deps);
  assert.deepEqual(after.rows.map((r) => r.id), ['ac2e-after'], 'frame 3 recorded after the window fired');
  assert.equal(catalog.lastGoodFor(M1).rows.length, 1, 'the last-good store is NOT coalesced either');
  // clock counts d.now() reads: frame 3 stamps the catalog entry (clock-1) then the last-good store
  // (clock) — both from THIS frame, so neither path coalesced it away.
  assert.equal(catalog.catalogFor(M1).fetchedAt, clock - 1, 'the catalog entry keeps this frame\'s stamp');
  assert.equal(catalog.lastGoodFor(M1).fetchedAt, clock, 'and the last-good store keeps its own read of the same frame');
  timers.fire(CHANGE_MS);
  assert.equal(changes, 2);
  reset();
});

test('(extra): a 200-frame burst records every frame for ONE fan-out, and the write timer stays separate', () => {
  const timers = fakeTimers();
  let changes = 0;
  const deps = start(baseDeps({
    onChange: () => { changes += 1; },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  }));

  for (let i = 0; i < 200; i += 1) catalog.recordSessionList(M1, [sessionRow(`ac2e-burst-${i}`)], deps);

  assert.equal(catalog.catalogFor(M1).rows[0].id, 'ac2e-burst-199', 'the LAST frame is the recorded one');
  assert.equal(catalog.lastGoodFor(M1).rows[0].id, 'ac2e-burst-199', 'last-good recorded the last frame too');
  assert.equal(timers.pending(CHANGE_MS).length, 1, 'still ONE fan-out for 200 frames');
  assert.equal(timers.pending(WRITE_MS).length, 1, 'the last-good WRITE is its own coalesced timer');
  timers.fire(CHANGE_MS);
  assert.equal(changes, 1, '200 frames ⇒ 1 onChange');
  reset();
});

test('(extra): a provisional frame records while the timer is armed (recording is never gated by the fan-out)', () => {
  const timers = fakeTimers();
  let changes = 0;
  const deps = start(baseDeps({
    onChange: () => { changes += 1; },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  }));
  catalog.recordSessionList(M1, [sessionRow('ac2e-live')], deps);
  catalog.recordSessionList(M1, [sessionRow('ac2e-restoring')], deps, { provisional: true });
  const entry = catalog.catalogFor(M1);
  assert.equal(entry.provisional, true, 'the provisional frame is the recorded one');
  assert.deepEqual(entry.rows.map((r) => r.id).sort(), ['ac2e-live', 'ac2e-restoring'], 'the provisional merge ran');
  assert.equal(catalog.lastGoodFor(M1).rows[0].id, 'ac2e-live', 'a provisional frame never reaches the last-good store');
  assert.equal(changes, 0);
  timers.fire(CHANGE_MS);
  assert.equal(changes, 1, 'the provisional frame rides the same single fan-out');
  reset();
});

test('a provisional-only (complete:false) machine records, coalesces once, yet stays pending and last-good-less', () => {
  const timers = fakeTimers();
  let changes = 0;
  const deps = start(baseDeps({
    onChange: () => { changes += 1; },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    // `catalogPendingCount()` walks the enabled-machines view, so M1 must be registered for the count
    // to speak about it at all.
    registry: { listMachines: () => ({ machines: [{ instanceId: M1, enabled: true, health: 'reachable' }] }) },
  }));
  // The hub's callers map `frame.complete === false` to `provisional: true` (01-configure.js push,
  // 02-last-good.js solicited); this pins the recordSessionList contract those callers rely on.
  catalog.recordSessionList(M1, [sessionRow('w2-partial')], deps, { provisional: true });
  assert.deepEqual(catalog.catalogFor(M1).rows.map((r) => r.id), ['w2-partial'], 'the incomplete frame is still recorded');
  assert.equal(catalog.lastGoodFor(M1), null, 'complete:false writes NO last-good');
  assert.equal(catalog.catalogPendingCount(), 1, 'it never settles the machine (_nonProvisionalSeen untouched)');
  assert.equal(timers.pending(CHANGE_MS).length, 1, 'the fan-out is still armed — recording is not gated by completeness');
  timers.fire(CHANGE_MS);
  assert.equal(changes, 1);
  reset();
});

// ---------------------------------------------------------------------------------------------
// Nothing a client receives changes
// ---------------------------------------------------------------------------------------------

test('the returned entry keeps the pre-coalescing shape and values (only WHEN the fan-out runs changed)', () => {
  const timers = fakeTimers();
  const deps = start(baseDeps({ onChange: () => {}, now: () => 42, setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn }));
  const entry = catalog.recordSessionList(M1, [sessionRow('d11-a'), sessionRow('d11-b')], deps);
  assert.deepEqual(Object.keys(entry).sort(), ['byId', 'fetchedAt', 'ok', 'provisional', 'rows']);
  assert.equal(entry.fetchedAt, 42);
  assert.equal(entry.ok, true);
  assert.equal(entry.provisional, false);
  assert.equal(entry.byId instanceof Map, true);
  assert.deepEqual(entry.rows.map((r) => r.id), ['d11-a', 'd11-b']);
  reset();
});

// ---------------------------------------------------------------------------------------------
// meta-test — 2,000 changed peer frames of 40 rows across a SIMULATED ~10 s (call counts only)
// ---------------------------------------------------------------------------------------------

test('meta-test: 2,000 frames × 40 rows across a simulated 10 s ⇒ onChange ≤ 41, ≤ 3 ledger lookups/frame, every frame recorded (call counts only — no wall clock)', () => {
  const FRAMES = 2000;
  const ROWS_PER_FRAME = 40;
  const IDS = ['meta-0', 'meta-1', 'meta-2']; // 3 distinct session ids AND 3 distinct owners
  const OWNERS = ['meta-owner-a', 'meta-owner-b', 'meta-owner-c'];

  const timers = fakeTimers();
  let changes = 0;
  let ledgerCalls = 0;
  let lineageCalls = 0;
  let ticks = 0;
  const deps = start(baseDeps({
    onChange: () => { changes += 1; },
    // Clause 4 rejects each id (the ledger says the hub owns it) — the memo's exact hot path, because
    // a rejected id never enters the frame dedupe and its copies are fenced again.
    ledgerOwner: () => { ledgerCalls += 1; return { exists: true, currentOwner: LOCAL_ID }; },
    ownerLineage: () => { lineageCalls += 1; return false; },
    now: () => (ticks += 1),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  }));

  const frameRows = () => {
    const rows = [];
    for (let i = 0; i < ROWS_PER_FRAME; i += 1) {
      rows.push(sessionRow(IDS[i % IDS.length], { ownerInstanceId: OWNERS[i % OWNERS.length] }));
    }
    return rows;
  };

  // Control: the same 40 rows with DISTINCT ids cost 40 ledger lookups — so the ≤ 3 below is the memo.
  const controlRows = [];
  for (let i = 0; i < ROWS_PER_FRAME; i += 1) controlRows.push(sessionRow(`meta-control-${i}`));
  catalog.recordSessionList(M1, controlRows, deps);
  const controlLedger = ledgerCalls;
  assert.equal(controlLedger, ROWS_PER_FRAME, 'control: 40 distinct ids ⇒ 40 ledger lookups');

  // Walk 2,000 frames across a SIMULATED 10,000 ms — 5 ms apart — through the injected scheduler, so
  // the 250 ms coalescing window sees 50 frames and the whole scenario runs in a few ms of real time.
  // The ≤ 41 bound is 10 s / 250 ms + 1, and it is now DETERMINISTIC: no wall clock, no real timer, no
  // host-load dependence (call-count tests, not timing tests). The 5,000 ms last-good WRITE
  // timer also rides this clock; baseDeps wires `lastGoodPath: () => ''`, so it is a no-op when it fires.
  const PER_FRAME_MS = 10_000 / FRAMES; // = 5 ms
  for (let i = 0; i < FRAMES; i += 1) {
    catalog.recordSessionList(M1, frameRows(), deps);
    timers.advanceTo((i + 1) * PER_FRAME_MS);
  }
  timers.advanceTo(10_000); // settle the final window

  const frames = FRAMES + 1; // the control frame plus the burst
  const ledgerPerFrame = (ledgerCalls - controlLedger) / FRAMES;

  assert.equal(changes <= 41, true, `onChange must be ≤ 41 over a simulated 10 s (got ${changes})`);
  assert.equal(changes > 0, true, 'the coalesced fan-out really ran — the ≤ 41 bound is not vacuous');
  assert.equal(changes < FRAMES, true, 'the fan-out is coalesced, not per frame');
  assert.equal(ledgerPerFrame <= 3, true, `ledgerFn ≤ 3 per frame (got ${ledgerPerFrame})`);
  assert.equal(lineageCalls / frames <= 3, true, 'ownerLineage ≤ 3 per frame (3 distinct owners)');
  // Every frame recorded: recordSessionList stamps the catalog with d.now() and _noteLastGood stamps
  // the store with a second d.now() — two clock reads per frame, for EVERY frame.
  assert.equal(ticks, 2 * frames, 'both the catalog write and the last-good write ran for EVERY frame');
  assert.equal(catalog.catalogFor(M1).fetchedAt, 2 * frames - 1, 'the last frame is the catalog entry');
  assert.equal(catalog.lastGoodFor(M1).fetchedAt, 2 * frames, 'and the last frame is the last-good entry');
  reset();
});

// ---------------------------------------------------------------------------------------------
// unlisted shapes
// ---------------------------------------------------------------------------------------------

test('unlisted: an empty frame arms one fan-out and records an empty entry', () => {
  const timers = fakeTimers();
  let changes = 0;
  const deps = start(baseDeps({ onChange: () => { changes += 1; }, setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn }));
  const entry = catalog.recordSessionList(M1, [], deps);
  assert.deepEqual(entry.rows, []);
  assert.equal(timers.pending(CHANGE_MS).length, 1, 'even an empty list is a delivered list — one fan-out');
  timers.fire(CHANGE_MS);
  assert.equal(changes, 1);
  reset();
});

test('unlisted: an UNWIRED onChange arms nothing (no peer ⇒ no timer, no throw)', () => {
  catalog._resetForTests();
  catalog.configureProduction(null);
  const deps = baseDeps();
  delete deps.onChange;
  catalog.configure(deps);
  assert.doesNotThrow(() => catalog.recordSessionList(M1, [sessionRow('unwired')], deps));
  assert.equal(catalog.catalogFor(M1).rows[0].id, 'unwired', 'the frame is still recorded');
  reset();
});

test('unlisted: CTM_HUB_INGEST_FENCE=0 leaves ingest verbatim and still coalesces the fan-out', () => {
  const previous = process.env.CTM_HUB_INGEST_FENCE;
  process.env.CTM_HUB_INGEST_FENCE = '0';
  try {
    const timers = fakeTimers();
    let changes = 0;
    const deps = start(baseDeps({ onChange: () => { changes += 1; }, setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn }));
    const rows = [sessionRow('unlisted-off-1', { ownerInstanceId: LOCAL_ID }), sessionRow('unlisted-off-2', { machine: 'other-box' })];
    const entry = catalog.recordSessionList(M1, rows, deps);
    assert.deepEqual(entry.rows.map((r) => r.id), ['unlisted-off-1', 'unlisted-off-2'], 'verbatim ingest — no fence');
    assert.equal(entry.rejected, undefined);
    assert.equal(timers.pending(CHANGE_MS).length, 1);
    timers.fire(CHANGE_MS);
    assert.equal(changes, 1);
  } finally {
    if (previous === undefined) delete process.env.CTM_HUB_INGEST_FENCE;
    else process.env.CTM_HUB_INGEST_FENCE = previous;
    reset();
  }
});

test('unlisted: a machine-id-less frame stores nothing but still arms one fan-out', () => {
  const timers = fakeTimers();
  let changes = 0;
  const deps = start(baseDeps({ onChange: () => { changes += 1; }, setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn }));
  const entry = catalog.recordSessionList('', [sessionRow('unlisted-noid')], deps);
  assert.deepEqual(entry.rows.map((r) => r.id), ['unlisted-noid'], 'the returned entry is still filled');
  assert.equal(catalog.catalogFor(''), null, 'nothing is stored under an empty machine id');
  assert.equal(catalog.lastGoodFor(''), null, 'and nothing reaches the last-good store');
  assert.equal(changes, 0);
  timers.fire(CHANGE_MS);
  assert.equal(changes, 1, 'the fan-out still runs once — it is not gated on the machine id');
  reset();
});
