'use strict';

// The hub's planned-restart hold, and the two ways it now ENDS without the probe
// sweep. The live bug: the hold was consumed ONLY inside `probeMachinesOnce`, and on the hub that
// reproduced it the sweep probed nobody (a configured coordinator whose admitted peers never renew),
// so Box A stayed `health: 'restarting'` for 30+ min while its link re-opened four times and every
// forwarded request for its sessions was refused 503 `machine_restarting`.
//
//   - lib/machine-planned-restart.js `notePlannedRestartEnded`: the box's own `hello`
//     ends an open hold (or walks a persisted `restarting` row — the hub restarted
//     mid-hold — back to `reachable`, cause 'link-hello'), and writes NOTHING for any
//     other health, which keeps the sweep the only judge of reachable<->unknown.
//   - the LINK wiring: lib/remote-machine-link.js notes EVERY `hello`, fire-and-forget,
//     REPORTing a rejection instead of throwing it into a handshake that just came back.
//     The name is fixed per link kind: a CONTROL, non-reach link resolves
//     `d.noteLinkHello` (the reachability observation, which itself ends a `restarting`
//     hold — see tests/machine-registry-link-hello.test.js), while a viewer or
//     reach leg keeps `d.notePlannedRestartEnded`. There is NO fallback between them: a
//     caller's `notePlannedRestartEnded` is not reachable from a control hello. The case
//     names the split test entry (tests/remote-machine-link.test.js); its physical
//     reader is tests/remote-machine-link.test/init/03.js, so the cases drive the REAL
//     link here through the shared fixture harness.
//   - `notePlannedRestart` arms the hold's OWN unref'd expiry timer: with no sweep at
//     all, the timer alone writes `unknown` ('planned restart grace expired', cause
//     'grace-expired'); a hold ended first cancels it, and a repeated announcement
//     never re-arms it.
//
// No wall clock and no real sleep anywhere (tools/test-timing-lint.js): the clock, the grace timer
// and the ledger store are all injected, so every case below is "a number in, a verdict out".
//
// @test-inputs: ../lib/machine-planned-restart.js ../lib/machine-registry.js ../lib/remote-machine-link.js ../lib/machine-registry/ ../lib/remote-machine-link/

const test = require('node:test');
const assert = require('node:assert/strict');

const plannedRestart = require('../lib/machine-planned-restart');
const machineRegistry = require('../lib/machine-registry');
const link = require('../lib/remote-machine-link');
const fixtures = require('./helpers/remote-machine-link-fixtures');

const BOX = 'ctm-box-b-3456';
const T0 = 1_794_491_679_600; // the instant the monitor observed the restart
const EXPIRED_DETAIL = 'planned restart grace expired';

/** A machine VIEW row as lib/machine-registry.js's `_machineView` hands it to the hold. */
function machineRow(overrides = {}) {
  return {
    instanceId: BOX,
    displayName: 'box-b',
    url: 'http://127.0.0.1:9',
    memdaUrl: '',
    enabled: true,
    health: 'reachable',
    healthDetail: '',
    lastSeenAt: T0 - 60_000,
    ...overrides,
  };
}

/** The grace timer, injected: nothing here reaches the real clock. */
function makeTimers() {
  let seq = 0;
  const live = new Map();
  const armed = [];
  const cleared = [];
  return {
    armed,
    cleared,
    setTimeoutFn: (fn, ms) => {
      const timer = { id: ++seq, fn, ms, unrefs: 0, unref() { this.unrefs += 1; return this; } };
      live.set(timer.id, timer);
      armed.push(timer);
      return timer;
    },
    clearTimeoutFn: (timer) => {
      cleared.push(timer);
      if (timer && live.has(timer.id)) live.delete(timer.id);
    },
    liveTimers: () => [...live.values()],
    // Fires the RECORDED callback even after a clear: the module's own clear is what the tests
    // assert, and a late fire is a case they must be able to construct.
    fire: (timer) => { live.delete(timer.id); return timer.fn(); },
  };
}

function makeDeps(overrides = {}) {
  const timers = makeTimers();
  const writes = [];
  const transitions = [];
  const reports = [];
  return {
    timers,
    writes,
    transitions,
    reports,
    ...timers,
    write: async (id, next) => { writes.push([id, { ...next }]); },
    healthTransitions: { append: (row) => { transitions.push(row); } },
    report: (message) => { reports.push(String(message)); },
    now: () => T0,
    ...overrides,
  };
}

/** The ledger rows as [from, to, cause] triples — the only shape these cases care about. */
function ledgerTriples(transitions) {
  return transitions.map((row) => [row.from, row.to, row.cause]);
}

test.afterEach(() => {
  fixtures.FakeBoxSocket.reset();
  link._resetForTests();
  plannedRestart._resetPlannedRestartsForTests();
  machineRegistry._resetMachineRegistryStateForTests();
});

// ---------------------------------------------------------------------------------------------
// The box's own hello ends the hold (module level)
// ---------------------------------------------------------------------------------------------

test('an open hold + hello writes reachable ONCE, drops the hold, cancels its timer and appends link-hello', async () => {
  const deps = makeDeps();
  const machine = machineRow();

  const entered = await plannedRestart.notePlannedRestart(machine, 'frame', deps);
  assert.deepEqual(entered, { ok: true, entered: true });
  const timer = deps.timers.armed[0];
  assert.equal(plannedRestart.holdFor(BOX)?.at, T0, 'the hold is open, keyed on the machine id');
  assert.deepEqual(deps.writes, [[BOX, { health: 'restarting', healthDetail: 'planned restart', lastSeenAt: machine.lastSeenAt }]]);

  // The row as the REGISTRY re-reads it: the announcement above persisted `restarting`, and the
  // registry resolves a fresh view row per call (lib/machine-registry.js notePlannedRestartEnded).
  const ended = await plannedRestart.notePlannedRestartEnded(machineRow({ health: 'restarting', healthDetail: 'planned restart' }), deps);

  assert.deepEqual(ended, { ok: true, ended: true });
  assert.equal(plannedRestart.holdFor(BOX), null, 'the hold is GONE — not left to a sweep that may never run');
  assert.deepEqual(deps.writes.map(([, next]) => next),
    [{ health: 'restarting', healthDetail: 'planned restart', lastSeenAt: machine.lastSeenAt },
      { health: 'reachable', healthDetail: '', lastSeenAt: T0 }],
    'exactly one MORE write, and it is the reachable verdict at the hello clock');
  assert.deepEqual(deps.timers.cleared, [timer], 'the grace timer is cancelled with the hold');
  assert.deepEqual(deps.timers.liveTimers(), [], 'and no timer survives it');
  assert.deepEqual(ledgerTriples(deps.transitions), [
    ['reachable', 'restarting', 'planned-restart'],
    ['restarting', 'reachable', 'link-hello'],
  ]);
});

test('no hold, but a persisted restarting row (the hub itself restarted mid-hold) is walked back to reachable', async () => {
  const deps = makeDeps();
  assert.equal(plannedRestart.holdFor(BOX), null, 'precondition: this process holds nothing');

  const ended = await plannedRestart.notePlannedRestartEnded(machineRow({ health: 'restarting', healthDetail: 'planned restart' }), deps);

  assert.deepEqual(ended, { ok: true, ended: true });
  assert.deepEqual(deps.writes, [[BOX, { health: 'reachable', healthDetail: '', lastSeenAt: T0 }]]);
  assert.deepEqual(ledgerTriples(deps.transitions), [['restarting', 'reachable', 'link-hello']]);
  assert.deepEqual(deps.timers.armed, [], 'no timer is armed by ending a hold that was never armed here');
});

test('any other health with no hold writes NOTHING and appends no ledger row', async () => {
  for (const health of ['reachable', 'unknown', 'unreachable', 'unhealthy']) {
    const deps = makeDeps();
    const ended = await plannedRestart.notePlannedRestartEnded(machineRow({ health }), deps);

    assert.deepEqual(ended, { ok: true, ended: false }, `${health} is not a hold: nothing to end`);
    assert.deepEqual(deps.writes, [], `${health}: no owner write — the sweep stays the only judge`);
    assert.deepEqual(deps.transitions, [], `${health}: no ledger row`);
  }
});

test('a machine this hub does not know, or one the user disabled, is a no-op', async () => {
  const deps = makeDeps();
  assert.deepEqual(await plannedRestart.notePlannedRestartEnded(null, deps), { ok: false, ended: false });
  assert.deepEqual(await plannedRestart.notePlannedRestartEnded(machineRow({ enabled: false, health: 'restarting' }), deps),
    { ok: false, ended: false });
  assert.deepEqual(await plannedRestart.notePlannedRestartEnded(machineRow({ instanceId: '   ' }), deps), { ok: false, ended: false });
  assert.deepEqual(deps.writes, []);
  assert.deepEqual(deps.transitions, []);
});

// ---------------------------------------------------------------------------------------------
// The registry wrapper the machine link calls
// ---------------------------------------------------------------------------------------------

test('(registry): the wrapper resolves the view row, writes through the ONE owner path, and is exported', async () => {
  const writes = [];
  const transitions = [];
  const rows = [machineRow({ health: 'restarting', healthDetail: 'planned restart' })];
  const deps = {
    db: { listMachineRows: () => rows, recordMachineProbe: (id, next) => { writes.push([id, { ...next }]); return 1; } },
    now: () => T0,
    healthTransitions: { append: (row) => transitions.push(row) },
  };

  assert.equal(typeof machineRegistry.notePlannedRestartEnded, 'function', 'the link requires it by name');
  const ended = await machineRegistry.notePlannedRestartEnded(BOX, {}, deps);

  assert.deepEqual(ended, { ok: true, ended: true });
  assert.deepEqual(writes, [[BOX, { health: 'reachable', healthDetail: '', lastSeenAt: T0 }]],
    'the write is the registry owner mutation, exactly as the probe walk performs it');
  assert.deepEqual(ledgerTriples(transitions), [['restarting', 'reachable', 'link-hello']]);
});

test('(registry): an id the hub does not have, and a disabled row, are refused without a write', async () => {
  const writes = [];
  const transitions = [];
  const deps = {
    db: {
      listMachineRows: () => [machineRow({ enabled: false, health: 'restarting' })],
      recordMachineProbe: (id, next) => { writes.push([id, next]); return 1; },
    },
    now: () => T0,
    healthTransitions: { append: (row) => transitions.push(row) },
  };

  assert.deepEqual(await machineRegistry.notePlannedRestartEnded('some-other-box', {}, deps), { ok: false, ended: false });
  assert.deepEqual(await machineRegistry.notePlannedRestartEnded(BOX, {}, deps), { ok: false, ended: false });
  assert.deepEqual(writes, []);
  assert.deepEqual(transitions, []);
});

// ---------------------------------------------------------------------------------------------
// The LINK: every hello calls the entry, fire-and-forget
// ---------------------------------------------------------------------------------------------

test('(link): every control hello calls the injected noteLinkHello with the machine id, once per hello', () => {
  fixtures.FakeBoxSocket.reset();
  const observed = [];
  const ended = [];
  const warnings = [];
  const h = fixtures.makeDeps({
    noteLinkHello: (id, opts) => { observed.push([id, opts]); return Promise.resolve(); },
    notePlannedRestartEnded: (id) => { ended.push(id); return Promise.resolve(); },
    notePlannedRestart: () => Promise.resolve(),
    log: { warn: (line) => warnings.push(String(line)) },
  });

  const { socket } = fixtures.readyLink(h);
  assert.deepEqual(observed, [[fixtures.BOX, {}]], 'the handshake is the hub reading the box\'s proof of life');

  socket.hello();
  assert.deepEqual(observed, [[fixtures.BOX, {}], [fixtures.BOX, {}]], 'one call per hello, and always for this machine id');
  assert.deepEqual(ended, [], 'a control hello resolves the observation by NAME — no fallback to the end entry');
  assert.deepEqual(warnings, [], 'a settled note is never reported');
});

test('(link): a REJECTED note is REPORTed on the hub log, never thrown into the handshake', async () => {
  fixtures.FakeBoxSocket.reset();
  const warnings = [];
  const h = fixtures.makeDeps({
    noteLinkHello: () => Promise.reject(new Error('registry write failed')),
    log: { warn: (line) => warnings.push(String(line)) },
  });

  fixtures.readyLink(h); // must not throw: the link has just come back
  await Promise.resolve(); await Promise.resolve(); // the .catch handler is a microtask

  assert.equal(warnings.length, 1, `exactly one report: ${JSON.stringify(warnings)}`);
  assert.match(warnings[0], /noteLinkHello note failed: registry write failed/);
  assert.equal(fixtures.FakeBoxSocket.last().closed, false, 'a failed note never breaks the handshake');
});

test('(link): server-restarting -> 1012 CTM-restart close -> reconnect -> hello notes the restart, then the end', () => {
  fixtures.FakeBoxSocket.reset();
  const calls = [];
  const h = fixtures.makeDeps({
    notePlannedRestart: (id, opts) => { calls.push(['notePlannedRestart', id, opts && opts.source]); return Promise.resolve(); },
    // The control hello reaches the OBSERVATION entry, which is itself what walks a `restarting`
    // row back to `reachable` (tests/machine-registry-link-hello.test.js pins that delegation
    // byte for byte); this case pins WHEN the link issues it, not what the registry does with it.
    noteLinkHello: (id) => { calls.push(['noteLinkHello', id]); return Promise.resolve(); },
  });

  const { socket } = fixtures.readyLink(h);
  socket.frame({ type: 'server-restarting' });
  socket.emit('close', 1012, 'CTM restart');
  assert.deepEqual(h.timers.pendingTimeoutDelays().length, 1, 'the 1012 close schedules exactly one reconnect');

  h.timers.fireNextTimeout();
  const reconnected = fixtures.FakeBoxSocket.last();
  assert.notEqual(reconnected, socket, 'the retry dialled a NEW socket');
  reconnected.hello();

  assert.deepEqual(calls, [
    ['noteLinkHello', fixtures.BOX],
    ['notePlannedRestart', fixtures.BOX, 'frame'],
    ['notePlannedRestart', fixtures.BOX, 'close-1012'],
    ['noteLinkHello', fixtures.BOX],
  ], 'the box announces the restart; its own hello on the re-opened link notes the observation (which ends the hold)');
});

// ---------------------------------------------------------------------------------------------
// The hold's OWN expiry timer (no sweep involved)
// ---------------------------------------------------------------------------------------------

test('with NO sweep, the hold\'s own timer writes unknown / planned restart grace expired / grace-expired', async () => {
  const deps = makeDeps();
  const machine = machineRow({ health: 'reachable', lastSeenAt: T0 - 5_000 });
  await plannedRestart.notePlannedRestart(machine, 'frame', deps);

  assert.equal(plannedRestart.PLANNED_RESTART_GRACE_MS, 120_000, 'the bound is unchanged (anti-goal)');
  assert.equal(deps.timers.armed.length, 1, 'ONE timer per hold');
  const timer = deps.timers.armed[0];
  assert.equal(timer.ms, plannedRestart.PLANNED_RESTART_GRACE_MS);
  assert.equal(timer.unrefs, 1, 'unref\'d: a pending grace never holds the hub process open');

  await deps.timers.fire(timer);

  assert.equal(plannedRestart.holdFor(BOX), null, 'the hold has expired, sweep or no sweep');
  assert.deepEqual(deps.writes.map(([, next]) => next), [
    { health: 'restarting', healthDetail: 'planned restart', lastSeenAt: T0 - 5_000 },
    { health: 'unknown', healthDetail: EXPIRED_DETAIL, lastSeenAt: T0 - 5_000 },
  ], 'unknown, NOT unreachable (Unknown != Dead), and lastSeenAt is untouched');
  assert.deepEqual(ledgerTriples(deps.transitions), [
    ['reachable', 'restarting', 'planned-restart'],
    ['restarting', 'unknown', 'grace-expired'],
  ]);
});

test('a failing expiry write is REPORTed, never swallowed and never thrown', async () => {
  const deps = makeDeps();
  await plannedRestart.notePlannedRestart(machineRow(), 'frame', deps);
  deps.write = async () => { throw new Error('owner write failed'); }; // the EXPIRY write is the one that fails

  await deps.timers.fire(deps.timers.armed[0]); // must not reject

  assert.equal(deps.reports.length, 1, `the fault is reported: ${JSON.stringify(deps.reports)}`);
  assert.match(deps.reports[0], /planned restart grace expiry write failed for ctm-box-b-3456: owner write failed/);
  assert.equal(plannedRestart.holdFor(BOX), null, 'the hold is dropped either way — it can never stay restarting');
});

test('a hold ended by the change cancels its timer, and a late fire with a stale at writes nothing', async () => {
  const deps = makeDeps();
  const machine = machineRow();
  await plannedRestart.notePlannedRestart(machine, 'frame', deps);
  const timer = deps.timers.armed[0];

  await plannedRestart.notePlannedRestartEnded(machine, deps);
  assert.deepEqual(deps.timers.cleared, [timer], 'the hello cancels the grace timer');
  const writesAfterEnd = deps.writes.length;

  // The late fire: the captured callback, run against a hold that is gone (and against a stale `at`).
  await deps.timers.fire(timer);
  await plannedRestart._expireHold(BOX, T0, machine, deps); // exported test seam, same stale stamp
  assert.equal(deps.writes.length, writesAfterEnd, 'a late fire writes nothing at all');
  assert.equal(deps.transitions.length, 2, 'and appends no ledger row');
});

test('a hold consumed by the SWEEP (stepPlannedRestart) also cancels its timer', async () => {
  const deps = makeDeps();
  const machine = machineRow();
  await plannedRestart.notePlannedRestart(machine, 'frame', deps);
  const timer = deps.timers.armed[0];

  assert.equal(plannedRestart.stepPlannedRestart(BOX, true, T0 + 1_000), 'reachable');
  assert.deepEqual(deps.timers.cleared, [timer]);
  assert.deepEqual(deps.timers.liveTimers(), []);

  // …and the past-grace delete path clears too (the walk's contract is unchanged).
  const late = makeDeps();
  await plannedRestart.notePlannedRestart(machine, 'frame', late);
  assert.equal(plannedRestart.stepPlannedRestart(BOX, false, T0 + 130_000), 'expired');
  assert.deepEqual(late.timers.cleared, [late.timers.armed[0]]);
});

test('a repeated announcement inside the hold arms no second timer and writes no second row', async () => {
  const deps = makeDeps();
  const machine = machineRow();

  await plannedRestart.notePlannedRestart(machine, 'frame', deps);
  const again = await plannedRestart.notePlannedRestart(machine, 'close-1012', deps);

  assert.deepEqual(again, { ok: true, entered: false }, 'the FIRST at wins, as before');
  assert.equal(deps.timers.armed.length, 1, 'never re-armed — a box cannot extend its own grace');
  assert.equal(deps.writes.length, 1);
  assert.equal(deps.transitions.length, 1);
  assert.equal(plannedRestart.holdFor(BOX).at, T0);
});

test('_resetPlannedRestartsForTests clears every live timer (nothing is left to hold the process)', async () => {
  const deps = makeDeps();
  await plannedRestart.notePlannedRestart(machineRow(), 'frame', deps);
  await plannedRestart.notePlannedRestart(machineRow({ instanceId: 'example-laptop-a-3456' }), 'frame', deps);
  assert.equal(deps.timers.liveTimers().length, 2, 'two holds, two timers');

  plannedRestart._resetPlannedRestartsForTests();

  assert.deepEqual(deps.timers.liveTimers(), [], 'no live timer survives the reset');
  assert.deepEqual(deps.timers.cleared.map((timer) => timer.id), deps.timers.armed.map((timer) => timer.id));
  assert.equal(plannedRestart.holdFor(BOX), null);
});
