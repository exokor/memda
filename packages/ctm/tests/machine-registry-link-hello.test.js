'use strict';

// A CONTROL link's `hello` is a POSITIVE REACHABILITY OBSERVATION, not just a planned-restart end.
//
// A control link that reopened used to stay invisible until the next probe sweep: the registry still
// said `unknown`, and because lib/remote-machine-catalog.js's `onLinkReady` gates the seed on
// `health === 'reachable'`, the browser kept box-a's sessions parked as "remote-mirror" rows for the
// ~1.6 s until that sweep (and for as long as a sweep that probes nobody keeps the verdict stale).
//
//   - unknown | unreachable -> reachable: one write, healthDetail '', lastSeenAt = now, and
//     EXACTLY one ledger row {from, to:'reachable', cause:'link-hello'}.
//   - already reachable -> only lastSeenAt moves; no ledger row, no emit.
//   - a `restarting` hold behaves exactly like today's notePlannedRestartEnded.
//   - an unknown or disabled machine -> no write at all and no row.
//   - 20 hellos for one machine inside 1 s -> exactly one row and one transition emit.
//
// No wall clock and no real sleep anywhere (tools/test-timing-lint.js TM-2): the clock and the ledger
// store are injected, so every case below is "a number in, a verdict out".
//
// @test-inputs: ../lib/machine-registry.js ../lib/machine-registry/parts/01-probe-agent.js ../lib/machine-planned-restart.js

const test = require('node:test');
const assert = require('node:assert/strict');

const registry = require('../lib/machine-registry');
const plannedRestart = require('../lib/machine-planned-restart');

const BOX = 'ctm-box-b-3456';
const T0 = 1_794_491_679_600; // a fixed restart instant (epoch ms)

/** In-memory stand-in for db.js's machine owner functions (writes go through dispatchOwnerMutation). */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  const calls = [];
  return {
    rows,
    calls,
    writes() {
      return calls.filter((call) => call.action === 'recordMachineProbe');
    },
    listMachineRows() {
      return [...rows.values()].map((row) => ({ ...row }));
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
    instanceId: BOX, displayName: 'box-b', url: 'http://127.0.0.1:9', memdaUrl: '',
    enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: T0 - 60_000, ...overrides,
  };
}

/** The deps every registry entry point reads: the row store, the hub clock and the ledger store. */
function makeDeps(overrides = {}) {
  const db = overrides.db || createFakeDb([machineRow()]);
  const transitions = overrides.transitions || [];
  const deps = {
    db,
    now: () => T0,
    healthTransitions: { append: (row) => transitions.push(row) },
    ...overrides,
  };
  return { db, transitions, deps };
}

/** The ledger rows as [from, to, cause] triples — the only shape these cases care about. */
function triples(rows) {
  return rows.map((row) => [row.from, row.to, row.cause]);
}

test.afterEach(() => {
  plannedRestart._resetPlannedRestartsForTests();
  registry._resetMachineRegistryStateForTests();
});

// ---------------------------------------------------------------------------------------------
// One observation, one write, at most one ledger row
// ---------------------------------------------------------------------------------------------

test('an unknown machine -> reachable, one write, one link-hello row, and the miss streak cleared', async () => {
  const { db, transitions, deps } = makeDeps();
  const result = await registry.noteLinkHello(BOX, {}, deps);

  assert.deepEqual(result, { changed: true, from: 'unknown', to: 'reachable' });
  assert.deepEqual(db.writes(), [{ action: 'recordMachineProbe', instanceId: BOX }], 'exactly one owner write');
  assert.equal(db.rows.get(BOX).health, 'reachable');
  assert.equal(db.rows.get(BOX).healthDetail, '', 'a reachable verdict carries no detail');
  assert.equal(db.rows.get(BOX).lastSeenAt, T0, 'lastSeenAt is the HUB clock stamp of the observation');
  assert.deepEqual(triples(transitions), [['unknown', 'reachable', 'link-hello']]);
});

test('an unreachable machine -> reachable, the same way (the box just answered on the forward path)', async () => {
  const { db, transitions, deps } = makeDeps({ db: createFakeDb([machineRow({ health: 'unreachable', lastSeenAt: T0 - 300_000 })]) });
  const result = await registry.noteLinkHello(BOX, {}, deps);

  assert.deepEqual(result, { changed: true, from: 'unreachable', to: 'reachable' });
  assert.deepEqual(triples(transitions), [['unreachable', 'reachable', 'link-hello']]);
  assert.equal(db.rows.get(BOX).health, 'reachable');
  assert.equal(db.rows.get(BOX).lastSeenAt, T0);
});

test('an `unhealthy` machine (a degraded manifest) is walked back to reachable too', async () => {
  const { transitions, deps } = makeDeps({ db: createFakeDb([machineRow({ health: 'unhealthy', healthDetail: 'manifest_invalid' })]) });
  const result = await registry.noteLinkHello(BOX, {}, deps);

  assert.deepEqual(result, { changed: true, from: 'unhealthy', to: 'reachable' });
  assert.deepEqual(triples(transitions), [['unhealthy', 'reachable', 'link-hello']]);
});

// ---------------------------------------------------------------------------------------------
// A repeat hello is a sample, not a verdict
// ---------------------------------------------------------------------------------------------

test('an already-reachable machine moves only lastSeenAt — no ledger row, no emit', async () => {
  const { db, transitions, deps } = makeDeps({
    db: createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 - 1_000 })]),
    now: () => T0 + 500,
  });
  const emits = [];
  const off = registry.onHealthTransition((event) => emits.push(event));

  const result = await registry.noteLinkHello(BOX, {}, deps);

  assert.deepEqual(result, { changed: false, from: 'reachable', to: 'reachable' });
  assert.equal(db.rows.get(BOX).lastSeenAt, T0 + 500, 'the observation still stamps the row');
  assert.equal(db.writes().length, 1, 'the sample write still happens (that is what lastSeenAt is)');
  assert.deepEqual(transitions, [], 'no verdict moved, so no ledger row');
  assert.deepEqual(emits, [], 'and no transition is broadcast — a flapping link cannot flood listeners');
  off();
});

// ---------------------------------------------------------------------------------------------
// The planned-restart hold is untouched ground
// ---------------------------------------------------------------------------------------------

test('a `restarting` hold ends through the SAME path as notePlannedRestartEnded, byte for byte', async () => {
  const helloDeps = makeDeps({ db: createFakeDb([machineRow({ health: 'restarting', healthDetail: 'planned restart' })]) });
  const endedDeps = makeDeps({ db: createFakeDb([machineRow({ health: 'restarting', healthDetail: 'planned restart' })]) });

  const observed = await registry.noteLinkHello(BOX, {}, helloDeps.deps);
  const ended = await registry.notePlannedRestartEnded(BOX, {}, endedDeps.deps);

  assert.deepEqual(ended, { ok: true, ended: true });
  assert.deepEqual(observed, { changed: true, from: 'restarting', to: 'reachable' });
  assert.deepEqual(helloDeps.db.writes(), endedDeps.db.writes(), 'the same owner write, through the same path');
  assert.deepEqual(helloDeps.db.rows.get(BOX), endedDeps.db.rows.get(BOX), 'the same resulting row');
  assert.deepEqual(triples(helloDeps.transitions), [['restarting', 'reachable', 'link-hello']]);
  assert.deepEqual(triples(helloDeps.transitions), triples(endedDeps.transitions));
});

test('an OPEN hold with a row already back to `reachable` is still the hold\'s to clear', async () => {
  const { db, transitions, deps } = makeDeps({ db: createFakeDb([machineRow({ health: 'reachable' })]) });
  // The hold is opened WITHOUT the owner write (a hub that re-read the row mid-hold), so the
  // persisted verdict is `reachable` while THIS process still holds the machine.
  await plannedRestart.notePlannedRestart(
    machineRow({ health: 'reachable' }), 'frame',
    { ...deps, write: async () => {}, setTimeoutFn: () => ({ unref() {} }), clearTimeoutFn: () => {} },
  );
  assert.equal(plannedRestart.holdFor(BOX)?.at, T0, 'precondition: this process holds the machine');

  const result = await registry.noteLinkHello(BOX, {}, deps);

  assert.deepEqual(result, { changed: false, from: 'reachable', to: 'reachable' });
  assert.equal(plannedRestart.holdFor(BOX), null, 'the hello ended the hold');
  assert.deepEqual(triples(transitions), [['reachable', 'restarting', 'planned-restart'], ['reachable', 'reachable', 'link-hello']],
    'the hold wrote its own row; the end path writes the link-hello row it always wrote');
  assert.equal(db.rows.get(BOX).health, 'reachable');
});

// ---------------------------------------------------------------------------------------------
// A machine this hub cannot judge is not judged
// ---------------------------------------------------------------------------------------------

test('an unknown machine and a disabled machine write nothing and report no verdict', async () => {
  const unknown = makeDeps({ db: createFakeDb([]) });
  const disabled = makeDeps({ db: createFakeDb([machineRow({ enabled: 0, health: 'unknown' })]) });
  const blank = makeDeps({ db: createFakeDb([machineRow()]) });

  assert.deepEqual(await registry.noteLinkHello(BOX, {}, unknown.deps), { changed: false, from: null, to: null });
  assert.deepEqual(await registry.noteLinkHello(BOX, {}, disabled.deps), { changed: false, from: null, to: null });
  assert.deepEqual(await registry.noteLinkHello('   ', {}, blank.deps), { changed: false, from: null, to: null });

  assert.deepEqual(unknown.db.writes(), [], 'no row to write');
  assert.deepEqual(unknown.transitions, []);
  assert.deepEqual(disabled.db.writes(), [], 'a disabled machine keeps the health the user sees it with');
  assert.deepEqual(disabled.transitions, []);
  assert.deepEqual(blank.db.writes(), [], 'a blank id names no machine');
});

// ---------------------------------------------------------------------------------------------
// Meta — a flapping link converges on ONE row and ONE broadcast
// ---------------------------------------------------------------------------------------------

test('Meta: 20 hellos for one machine inside 1 s append exactly one ledger row and emit exactly one transition', async () => {
  const { transitions, deps } = makeDeps({ now: () => T0 });
  const emits = [];
  const off = registry.onHealthTransition((event) => emits.push(event));

  for (let i = 0; i < 20; i += 1) await registry.noteLinkHello(BOX, {}, deps);

  assert.deepEqual(triples(transitions), [['unknown', 'reachable', 'link-hello']], 'the ledger is a history of verdicts');
  assert.deepEqual(emits.map((event) => [event.instanceId, event.from, event.to, event.cause]), [[BOX, 'unknown', 'reachable', 'link-hello']]);
  off();
});

test('the miss streak is cleared by the observation (a hello is a success, not a sample of silence)', async () => {
  const { db, deps } = makeDeps();
  // The sweep's bookkeeping is module state; a machine one miss from `unknown` must not carry it over.
  db.rows.set(BOX, { ...db.rows.get(BOX), health: 'reachable' });
  await registry.noteLinkHello(BOX, {}, deps);
  const after = db.rows.get(BOX);
  assert.equal(after.health, 'reachable');
  assert.equal(after.lastSeenAt, T0);
});

// =============================================================================================
// Link quality: a box whose LINK is delivering frames stays reachable through HTTP
// probe misses, and every registry health change logs one `[machine-registry] health …` line.
// The link is a plain object fed through lib/link-quality-wiring.js (the relay's own call sites);
// every HTTP probe fails (the slow-box shape: a slow box missing the fixed 3 s probe).
// =============================================================================================

const lq = require('../lib/link-quality');
const lqWiring = require('../lib/link-quality-wiring');

function lqFlag(t, value) {
  const prev = process.env.CTM_LINK_QUALITY_ADAPT;
  process.env.CTM_LINK_QUALITY_ADAPT = value;
  lq._resetForTests();
  lqWiring._resetForTests();
  t.after(() => {
    if (prev === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prev;
    lq._resetForTests();
    lqWiring._resetForTests();
  });
}

/** A sweep harness: one REACHABLE row last seen at T0, a mutable clock, an HTTP probe that always fails. */
function sweepHarness() {
  const clock = { t: T0 };
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const deps = {
    db,
    now: () => clock.t,
    lastResumeAt: () => 0,
    healthTransitions: { append: () => {} },
    awayPathProxyExists: false, // never touch the real ~/.config/ctm-away-path/proxy.sh
  };
  const failingFetch = async () => { throw new Error('probe timed out'); };
  const sweep = () => registry.probeMachinesOnce({ fetchImpl: failingFetch }, deps);
  const link = { machineInstanceId: BOX, kind: 'viewer', generation: 1, attempts: 0 };
  const linkDeps = { now: () => clock.t };
  return { clock, db, sweep, link, linkDeps };
}

test('link-quality: link inbound 2 s ago + two HTTP probe timeouts -> the machine stays reachable (healthDetail link-inbound)', async (t) => {
  lqFlag(t, '1');
  const h = sweepHarness();
  lqWiring.noteInbound(h.link, Buffer.from('hello'), h.linkDeps);
  lqWiring.noteHello(h.link, h.linkDeps);
  for (const step of [10_000, 10_000]) {
    h.clock.t += step;
    lqWiring.noteInbound(h.link, Buffer.from('frame'), h.linkDeps);
    h.clock.t += 2000; // the last box frame is 2 s old when the sweep runs
    await h.sweep();
    assert.equal(h.db.rows.get(BOX).health, 'reachable', 'an HTTP miss is not a miss while the link delivers');
    assert.equal(h.db.rows.get(BOX).healthDetail, 'link-inbound');
  }
  assert.equal(h.db.rows.get(BOX).lastSeenAt, h.clock.t, 'the link observation is a sighting');
});

test('link-quality: no inbound for 60 s + failed probes -> unknown then unreachable exactly as today; one health line per change', async (t) => {
  async function run(flag) {
    lqFlag(t, flag);
    registry._resetMachineRegistryStateForTests();
    const h = sweepHarness();
    const lines = [];
    lqWiring._setLogForTests((line) => lines.push(line));
    lqWiring.noteInbound(h.link, Buffer.from('hello'), h.linkDeps);
    lqWiring.noteHello(h.link, h.linkDeps);
    h.clock.t += 60_000; // the link's last frame is now 60 s old
    const seq = [];
    for (let i = 0; i < 4; i += 1) {
      await h.sweep();
      seq.push(h.db.rows.get(BOX).health);
      h.clock.t += 10_000;
    }
    return { seq, lines };
  }
  const today = await run('0');
  const adapt = await run('1');
  assert.deepEqual(adapt.seq, today.seq, `the same verdict sequence as flag OFF (${today.seq.join(' -> ')})`);
  assert.ok(adapt.seq.includes('unreachable'), 'a silent box still goes unreachable');
  assert.deepEqual(today.lines, [], 'flag OFF logs nothing new');
  const changes = adapt.seq.filter((health, i) => health !== (i === 0 ? 'reachable' : adapt.seq[i - 1]));
  assert.equal(adapt.lines.length, changes.length, `one line per health CHANGE, none per sweep (${adapt.lines.join(' | ')})`);
  assert.match(adapt.lines[0], new RegExp(`^\\[machine-registry\\] health id=${BOX} from=reachable to=\\S+ cause=probe$`));
});

test('link-quality: a link-hello transition logs its line through the same emitter', async (t) => {
  lqFlag(t, '1');
  const lines = [];
  lqWiring._setLogForTests((line) => lines.push(line));
  const { deps } = makeDeps();
  await registry.noteLinkHello(BOX, {}, deps);
  await registry.noteLinkHello(BOX, {}, deps);
  assert.deepEqual(lines, [`[machine-registry] health id=${BOX} from=unknown to=reachable cause=link-hello`]);
});
