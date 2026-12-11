'use strict';

// A LIVE link clears a machine's "unreachable" mark AT ONCE.
//
// An outbound-only pool member's uplink to its coordinator can be LINKED while
// the session-search fan-out skips the coordinator with `{reason:'unreachable', detail:'unreachable
// since <time>'}` and the Situation notice says "coord-a unreachable since <time>".
// The probe sweep's own dial to the coordinator fails on an off-LAN member (the coordinator is
// reachable only through the member's OUTBOUND uplink), so the persisted `machines` row stays
// `unreachable` while the link is up; nothing fed the uplink's linked state into the machine view.
//
// The fix is at the source layer — the machine view (`lib/machine-registry/parts/01-probe-agent.js
// `_machineView` -> `lib/machine-registry-reach.js` `linkedSeen`): while this box holds a LIVE link to
// machine X (its pool uplink LINKED to X, or a reach link from X) X's view reads `health:'reachable'`
// and `lastSeenAt` at least the link's last-seen time. Every consumer below reads that view:
// * lib/session-context-locator.js `isDialable` / `skipReasonOf` (the session-search fan-out),
// * lib/situation-notice.js `_bucket` / `_machineClause` (the Situation notice),
// * lib/remote-machine-catalog.js `machineRows()` -> `lib/machine-registry.js listMachines()`.
//
// Unit tier, clock-free, network-free, no DB: the pool-uplink-boot and reach-links modules are
// stubbed through the require cache (the idiom tests/live-member-reach.test.js uses), so no real
// socket ever opens and no real data dir is read.
//
// A second section at the bottom covers WHAT THE PAGE SAYS while THIS computer is the
// one cut off: the fleet count, the card's own "from this computer", the dated numbers, the shared
// dismiss control and the FS-10 sentence. Both client modules are plain CommonJS under Node and no
// DOM is built there.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

// The client half: the pure view model, the card builders and the ONE shared dismiss
// store, plus the /api/machines self-hub part the FS-10 projection is read from.
const M = require('../public/js/machines-view-model.js');
const CARD = require('../public/js/machines-card-html.js');
const DISMISS = require('../public/js/core/notice-dismiss.js');
const machinesPart = require('../lib/api/machines/parts/01-self-hub.js');

// Requiring the entry first runs state + parts + init/01, populating every `S.*` field `_machineView`
// reads (manifestCache / reach / accessStatus / plannedRestart / ...), exactly as
// tests/machine-registry-away-reason.test.js does.
const { listMachines, _resetMachineRegistryStateForTests } = require('../lib/machine-registry');
const { isDialable } = require('../lib/session-context-locator');
const { searchSessionsAnywhere } = require('../lib/session-context-locator');
const { composeSituation } = require('../lib/situation-notice');

const T0 = 1_750_000_000_000; // a fixed hub clock; never Date.now()

// The exact cache keys the registry reads reach/pool-uplink through. `require.resolve` here is the
// SAME resolved filename Node stores, so the stubs are seen unchanged.
const UPLINK_BOOT_PATH = require.resolve('../lib/pool-uplink-boot');
const REACH_LINKS_PATH = require.resolve('../lib/reach-links');

/** Install a controlled lib/pool-uplink-boot.js through the require cache; returns a restore fn. */
function installUplinkStub(status) {
  const saved = require.cache[UPLINK_BOOT_PATH];
  require.cache[UPLINK_BOOT_PATH] = {
    id: UPLINK_BOOT_PATH,
    filename: UPLINK_BOOT_PATH,
    loaded: true,
    exports: { currentPoolUplink: () => (status ? { status: () => status } : null) },
  };
  return function restore() {
    if (saved) require.cache[UPLINK_BOOT_PATH] = saved;
    else delete require.cache[UPLINK_BOOT_PATH];
  };
}

/** Install a controlled lib/reach-links.js store through the require cache; returns a restore fn. */
function installReachStub(store) {
  const saved = require.cache[REACH_LINKS_PATH];
  require.cache[REACH_LINKS_PATH] = {
    id: REACH_LINKS_PATH,
    filename: REACH_LINKS_PATH,
    loaded: true,
    exports: { getLinkStore: () => ({ live: store.live, list: store.list || (() => []) }) },
  };
  return function restore() {
    if (saved) require.cache[REACH_LINKS_PATH] = saved;
    else delete require.cache[REACH_LINKS_PATH];
  };
}

/** A hub clock is not needed for the read; keep the away-path read off the filesystem. */
function view(dbRows) {
  return listMachines({ db: { listMachineRows: () => dbRows.map((row) => ({ ...row })) }, awayPathProxyExists: false });
}

function coordRow(extra = {}) {
  return {
    instanceId: 'coord-a',
    displayName: 'Coord A',
    url: 'https://coord-a.example:3456',
    enabled: 1,
    health: 'unreachable',
    healthDetail: 'machine_unreachable',
    lastSeenAt: T0 - 9_999_999, // the stale stamp is long before the link
    ...extra,
  };
}

/** An uplink status with a CONNECTED dialer row — the wired, linked shape lib/pool-uplink.js emits. */
function linkedStatus(coordinatorId = 'coord-a', since = T0 - 500) {
  return {
    armed: true,
    state: 'dialing',
    coordinatorId,
    since: T0 - 1_000,
    dialer: [{ state: 'connected', url: 'https://coord-a.example:3456', since }],
  };
}

test.beforeEach(() => {
  _resetMachineRegistryStateForTests(); // the split loader keeps module state; a clean read each case
  DISMISS._resetForTests(memoryStorage()); // and no fleet-bar dismissal survives a case (H-7: our own double, never the host's storage)
});

test('an unreachable row + a LINKED pool uplink to it reads reachable, now', () => {
  const restore = installUplinkStub(linkedStatus('coord-a', T0 - 500));
  try {
    const view1 = view([coordRow()]).machines.find((m) => m.instanceId === 'coord-a');
    assert.equal(view1.health, 'reachable', 'the live link is reachability evidence, whatever the probe row says');
    assert.equal(view1.pickerState, 'reachable', 'the picker reads the same word');
    assert.equal(view1.visible, true, 'a linked machine renders');
    assert.ok(view1.lastSeenAt >= T0 - 500, `lastSeenAt is at least the link's last-seen (got ${view1.lastSeenAt})`);
    assert.equal(isDialable(view1), true, 'the session-search fan-out dials it (row.health === reachable)');
  } finally {
    restore();
  }
});

test('the session-search fan-out does not SKIP a linked coordinator', async () => {
  const restore = installUplinkStub(linkedStatus('coord-a', T0 - 500));
  try {
    const view1 = view([coordRow()]).machines.find((m) => m.instanceId === 'coord-a');
    const asked = [];
    const result = await searchSessionsAnywhere(
      { query: 'anything', env: {} },
      {
        localIdentity: () => ({ instanceId: 'member-b', displayName: 'Member B' }),
        searchLocal: () => Promise.resolve({ results: [] }),
        machineRows: () => [view1],
        liveMembers: () => [], // keep the production hub-link read (which needs an open DB) out of a unit read
        forward: (request) => {
          asked.push(request.machine.instanceId);
          return Promise.resolve({ ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ results: [] }) });
        },
        setTimeoutFn: () => ({ unref() {} }),
        clearTimeoutFn: () => {},
      },
    );
    const entry = result.machines.find((m) => m.machine_id === 'coord-a');
    assert.ok(entry, 'the coordinator is named');
    assert.notEqual(entry.status, 'skipped', 'a linked machine is dialled, never skipped');
    assert.equal(entry.reason, undefined, 'no `unreachable` reason rides the entry');
    assert.deepEqual(asked, ['coord-a'], 'it was actually dialled');
  } finally {
    restore();
  }
});

test('the Situation notice reads the linked coordinator as "up", not "unreachable since"', () => {
  const restore = installUplinkStub(linkedStatus('coord-a', T0 - 500));
  try {
    const view1 = view([coordRow()]).machines.find((m) => m.instanceId === 'coord-a');
    const composed = composeSituation({
      self: () => ({ instanceId: 'member-b', displayName: 'Member B' }),
      coordinatorIds: () => ['coord-a'],
      phoneAlias: () => null,
      machines: () => [{ instanceId: 'coord-a', displayName: 'Coord A', health: view1.health, lastSeenAtMs: view1.lastSeenAt }],
      now: () => T0,
    });
    assert.match(composed.text, /Coord A up/);
    assert.doesNotMatch(composed.text, /unreachable since/);
  } finally {
    restore();
  }
});

test('a live REACH link from the machine also clears the mark', () => {
  const restore = installReachStub({
    live: (id) => (id === 'coord-a' ? { egressUrl: 'http://127.0.0.1:9', grantToken: 'g', linkId: 'l', kind: 'pool' } : null),
    list: () => [{ grantorInstanceId: 'coord-a', lastAttachedAt: T0 - 100 }],
  });
  try {
    const view1 = view([coordRow()]).machines.find((m) => m.instanceId === 'coord-a');
    assert.equal(view1.health, 'reachable');
    assert.ok(view1.lastSeenAt >= T0 - 100, `lastSeenAt carries the reach link's last attach (got ${view1.lastSeenAt})`);
  } finally {
    restore();
  }
});

test('when the link drops the probe-sweep value shows again — nothing is sticky', () => {
  // The uplink is armed but its dialer is reconnecting: NOT linked. The persisted verdict stands.
  const restore = installUplinkStub({ armed: true, state: 'dialing', coordinatorId: 'coord-a', since: T0 - 1_000, dialer: [{ state: 'connecting', url: 'https://coord-a.example:3456' }] });
  try {
    const view1 = view([coordRow()]).machines.find((m) => m.instanceId === 'coord-a');
    assert.equal(view1.health, 'unreachable', 'a dropped link re-exposes the probe verdict at once');
    assert.equal(view1.lastSeenAt, T0 - 9_999_999, 'the stale probe stamp is back, not the link time');
    assert.equal(isDialable(view1), false);
  } finally {
    restore();
  }
});

test('no uplink module at all (a pre-boot process) leaves the row exactly as it was', () => {
  const restore = installUplinkStub(null);
  try {
    const view1 = view([coordRow()]).machines.find((m) => m.instanceId === 'coord-a');
    assert.equal(view1.health, 'unreachable');
    assert.equal(view1.lastSeenAt, T0 - 9_999_999);
  } finally {
    restore();
  }
});

test('an uplink to a DIFFERENT coordinator never clears this row', () => {
  const restore = installUplinkStub(linkedStatus('coord-other', T0 - 500));
  try {
    const view1 = view([coordRow()]).machines.find((m) => m.instanceId === 'coord-a');
    assert.equal(view1.health, 'unreachable', 'the link must name THIS machine');
  } finally {
    restore();
  }
});

test('a row already carrying reachable/unhealthy keeps its own verdict and a sane lastSeenAt', () => {
  const restore = installUplinkStub(null);
  try {
    const healthy = view([coordRow({ health: 'reachable', healthDetail: '', lastSeenAt: T0 - 42 })]).machines[0];
    assert.equal(healthy.health, 'reachable');
    assert.equal(healthy.lastSeenAt, T0 - 42, 'a live read never moves lastSeenAt backwards');
    const sick = view([coordRow({ health: 'unhealthy', healthDetail: 'manifest_invalid', lastSeenAt: T0 - 43 })]).machines[0];
    assert.equal(sick.health, 'unhealthy', 'unhealthy is not a loss and is not overridden');
    assert.equal(sick.lastSeenAt, T0 - 43);
  } finally {
    restore();
  }
});

// =============================================================================================
// the SWEEP, the PARK and the link-hello bonus all judge the PERSISTED row, never the
// view. The overlay above (`linkedSeen`) is exactly the trap: it makes C read `reachable` while C's
// stored row is `unreachable`, so a sweep that compared against the VIEW logged a false
// `reachable -> unreachable` transition and re-probed a dead box at the base cadence for ever.
//
//   stored `unreachable` + a linked uplink: two sweeps 15 s apart -> 0 transitions, 0 rows.
//   the parked interval applies to that row (the second sweep dials nobody).
//   link hello on a raw-`unreachable` row whose VIEW reads reachable -> exactly 1 transition.
// =============================================================================================

const lqWiring = require('../lib/link-quality-wiring');

/** In-memory stand-in for db.js's machine owner functions (writes go through dispatchOwnerMutation). */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  return {
    rows,
    listMachineRows() {
      return [...rows.values()].map((row) => ({ ...row }));
    },
    recordMachineProbe(instanceId, patch) {
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
        lastAttemptAt: Number(patch.attemptAt ?? row.lastAttemptAt) || 0,
        lastProbeCode: String(patch.probeCode || ''),
      });
      return 1;
    },
  };
}

function sweepDeps(db, now) {
  return {
    db,
    now: () => now.t,
    lastResumeAt: () => 0,
    healthTransitions: { append: (row) => (db.transitionRows = (db.transitionRows || []).concat(row)) },
    awayPathProxyExists: false, // never touch the real ~/.config/ctm-away-path/proxy.sh
  };
}

const failingFetch = async () => { throw new Error('probe timed out'); };

test('stored unreachable + a linked uplink -> two sweeps 15 s apart write no transition', async () => {
  lqWiring._resetForTests();
  const restore = installUplinkStub(linkedStatus('coord-a', T0 - 500));
  try {
    const db = createFakeDb([coordRow()]);
    const now = { t: T0 };
    const deps = sweepDeps(db, now);
    await require('../lib/machine-registry').probeMachinesOnce({ fetchImpl: failingFetch, sweepTickMs: 15_000 }, deps);
    now.t = T0 + 15_000;
    await require('../lib/machine-registry').probeMachinesOnce({ fetchImpl: failingFetch, sweepTickMs: 15_000 }, deps);
    assert.deepEqual(db.transitionRows || [], [], 'no verdict moved: the row was already unreachable');
    assert.equal(db.rows.get('coord-a').health, 'unreachable', 'the stored verdict is untouched');
  } finally {
    restore();
  }
});

test('the parked interval applies to the raw-unreachable row — the second sweep dials nobody', async () => {
  lqWiring._resetForTests();
  const restore = installUplinkStub(linkedStatus('coord-a', T0 - 500));
  try {
    const db = createFakeDb([coordRow()]);
    const now = { t: T0 };
    const deps = sweepDeps(db, now);
    let dials = 0;
    const countingFetch = async () => { dials += 1; throw new Error('probe timed out'); };
    const first = await require('../lib/machine-registry').probeMachinesOnce({ fetchImpl: countingFetch, sweepTickMs: 15_000 }, deps);
    assert.equal(first.probed, 1, 'the first sweep probes the row');
    assert.equal(dials, 1);
    now.t = T0 + 15_000;
    const second = await require('../lib/machine-registry').probeMachinesOnce({ fetchImpl: countingFetch, sweepTickMs: 15_000 }, deps);
    assert.equal(second.probed, 0, 'the 4 h-silent row is parked: 5 min, not the 15 s tick');
    assert.equal(dials, 1, 'no second dial — the park is fed the PERSISTED health, not the overlay');
  } finally {
    restore();
  }
});

test('a link hello on a raw-unreachable row whose VIEW reads reachable writes exactly one transition', async () => {
  const restore = installUplinkStub(linkedStatus('coord-a', T0 - 500));
  try {
    const db = createFakeDb([coordRow()]);
    const now = { t: T0 };
    const deps = sweepDeps(db, now);
    const view1 = view([coordRow()]).machines.find((m) => m.instanceId === 'coord-a');
    assert.equal(view1.health, 'reachable', 'precondition: the linked uplink overlays the view');
    assert.equal(view1.storedHealth, 'unreachable', 'the persisted verdict is beside it');

    const result = await require('../lib/machine-registry').noteLinkHello('coord-a', {}, deps);

    assert.deepEqual(result, { changed: true, from: 'unreachable', to: 'reachable' });
    assert.deepEqual((db.transitionRows || []).map((row) => [row.from, row.to, row.cause]), [['unreachable', 'reachable', 'link-hello']]);
  } finally {
    restore();
  }
});

test('control: a raw-reachable row stays quiet — the hello is a sample, not a verdict', async () => {
  const restore = installUplinkStub(linkedStatus('coord-a', T0 - 500));
  try {
    const db = createFakeDb([coordRow({ health: 'reachable', healthDetail: '' })]);
    const deps = sweepDeps(db, { t: T0 });
    const result = await require('../lib/machine-registry').noteLinkHello('coord-a', {}, deps);
    assert.deepEqual(result, { changed: false, from: 'reachable', to: 'reachable' });
    assert.deepEqual(db.transitionRows || [], []);
  } finally {
    restore();
  }
});

test('failure path: with no uplink module the view and its persisted pair agree, un-overlaid', () => {
  const restore = installUplinkStub(null);
  try {
    const view1 = view([coordRow()]).machines.find((m) => m.instanceId === 'coord-a');
    assert.equal(view1.health, 'unreachable');
    assert.equal(view1.storedHealth, 'unreachable', 'no link ⇒ the overlay is a no-op and both fields agree');
    assert.equal(view1.storedLastSeenAt, T0 - 9_999_999);
  } finally {
    restore();
  }
});

// =============================================================================================
// WHAT THE PAGE SAYS while THIS computer is
// the one cut off.
//
// A computer whose own uplink is armed but whose dial loop is down is still the one the page can
// mis-accuse: the page can point at another machine ("coord-a unreachable since <time>"), the fleet
// line can count a "+5 more" assembled from `enabled: 0` seed rows and the prior-id ghost beside a
// live row, and the CPU/MEM/task numbers under unreachable cards can be stale with nothing saying so.
//
//   a not-reachable card dates its own numbers.
//   "+N more" counts MACHINES only: never a hidden row, an `enabled: 0` seed, a prior-id
//          ghost, a rotation or a member problem.
//   an outbound-only computer is never told to set up an away path on itself.
//   the bar's own warning is dismissable through the ONE shared store, and a CHANGED issue
//          set — or a new outage — shows it again.
//   armed + not connected for >= 10 min -> ONE sentence naming the coordinator and the moment
//          in the owner's own clock, saying outright that the other machines may be fine.
//   the same uplink down for 9 min -> unchanged (a failed dial is allowed to heal first).
//   the same uplink CONNECTED -> unchanged.
//
// Why these cases live HERE and not beside the view model's own cases: public/js/machines-view-model.js
// and public/js/machines-card-html.js are plain CommonJS under Node, and tests/machines-view-model.test.js
// sits at the 1,500-line cap (tools/file-size-lint.js rule b). No DOM is built: the bar is a string
// builder, and the ONE click path — the shared `machinesFleetAction` that both surfaces' own
// delegated listeners call — is invoked directly with a stub `caps`.
// =============================================================================================

/** An injected Storage double, so a dismissal never reads or writes the host's own storage. */
function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); } };
}

/** The page state both surfaces keep, reduced to the fields the fleet bar reads. */
function fleetState(extra = {}) {
  return {
    pool: { hasPool: true, problems: [], members: [], secret: { generation: 1, of: 0, converged: 0, waiting: [] } },
    machines: [], selfHub: null, uplinkSelf: null,
    selfInstanceId: 'hub-1', selfSettings: { displayName: 'box-c' },
    ...extra,
  };
}
function fleetStatus(state) { return M.machinesFleetStatus(M.machinesFleetFacts(state, T0)); }
/** An unreachable machine last read 5 min ago — inside the 24 h "fresh outage" window. */
function sickRow(id, extra = {}) { return { instanceId: id, displayName: id, health: 'unreachable', lastSeenAt: T0 - 300_000, ...extra }; }
/** This computer's own uplink block, in the shape /api/machines serves. */
function selfUplinkRaw(extra = {}) { return { armed: true, connected: false, downSince: T0 - 660_000, coordinatorId: 'coord-a', coordinatorName: 'Coord A', lastCause: '', ...extra }; }

test('armed and not connected for 11 min -> the self-outage sentence, and the card says from which side', () => {
  const facts = M.machinesFleetFacts(fleetState({ machines: [sickRow('box-a')], uplinkSelf: selfUplinkRaw() }), T0);
  const status = M.machinesFleetStatus(facts);
  assert.equal(status.state, 'FS-10', 'this computer is the one cut off');
  assert.equal(status.tone, 'warn');
  assert.equal(status.action, null, 'there is no control: nothing on this page can fix an uplink');
  // The coordinator, the moment in the BROWSER's own clock, and the clause that keeps the reader from
  // reading its own isolation as a fault on every other machine.
  assert.match(status.sentence, /^This computer can't reach Coord A since \d[\d:]*(\s?[AP]M)? — other machines may be fine$/);
  assert.equal(status.dismissKey, 'uplink:coord-a:' + (T0 - 660_000), 'the key IS this outage: coordinator + moment');
  // the fleet's own issue still rides the bar, so "other machines may be fine" is not the same
  // as "there is nothing else to see".
  assert.deepEqual((status.also || []).map((x) => x.state), ['FS-5']);
  assert.match(status.also[0].sentence, /^box-a is not reachable/);
  // the row's own card names the side that is cut off.
  const card = M.machinesCardStatus(facts.rows[0], facts);
  assert.equal(card.text, 'Not reachable from this computer · last seen 5m ago');
  assert.equal(card.tone, 'bad');
});

test('the uplink cause is plain words — the raw server code never reaches the sentence', () => {
  const withCause = (lastCause) => fleetStatus(fleetState({ machines: [sickRow('box-a')], uplinkSelf: selfUplinkRaw({ lastCause }) })).sentence;
  assert.match(withCause('dial_failed'), /\(the connection didn't come up\)$/);
  assert.doesNotMatch(withCause('dial_failed'), /dial_failed/);
  // An unseen code falls back to the shared plain sentence, never to the token itself.
  assert.doesNotMatch(withCause('some_future_code'), /some_future_code/);
  assert.match(withCause(''), /— other machines may be fine$/, 'no cause, no parenthetical');
});

test('9 min down, a CONNECTED uplink, or a disarmed one all read exactly as before', () => {
  const cardText = (uplinkSelf) => {
    const facts = M.machinesFleetFacts(fleetState({ machines: [sickRow('box-a')], uplinkSelf }), T0);
    return { state: M.machinesFleetStatus(facts).state, card: M.machinesCardStatus(facts.rows[0], facts).text };
  };
  // one failed dial must heal before it is announced.
  assert.deepEqual(cardText(selfUplinkRaw({ downSince: T0 - 540_000 })), { state: 'FS-5', card: 'Not reachable · last seen 5m ago' });
  // connected is connected.
  assert.deepEqual(cardText(selfUplinkRaw({ connected: true })), { state: 'FS-5', card: 'Not reachable · last seen 5m ago' });
  // Not armed ⇒ not outbound-only ⇒ not this state at all (the legacy shape has no `armed`).
  assert.equal(cardText({ connected: false, downSince: T0 - 660_000, coordinatorId: 'coord-a', coordinatorName: 'Coord A' }).state, 'FS-5');
});

test('failure path: an armed uplink with no start stamp, or no uplink fact at all, never fabricates an outage', () => {
  const state = (uplinkSelf, selfHub = null) => fleetStatus(fleetState({ machines: [sickRow('box-a')], uplinkSelf, selfHub })).state;
  assert.equal(state(selfUplinkRaw({ downSince: 0 })), 'FS-5', 'no stamp ⇒ no evidence of HOW LONG ⇒ no sentence');
  assert.equal(state(selfUplinkRaw({ downSince: null })), 'FS-5');
  assert.equal(state(null), 'FS-5');
  assert.equal(state('nonsense'), 'FS-5', 'a malformed block is no block');
  assert.equal(state(42), 'FS-5');
  // The legacy shape (`selfHub.uplink`, no timestamp anywhere) is deliberately not enough: it can
  // say "the loop is running" but not "since when", and a duration is the whole point.
  assert.equal(state(null, { instanceId: 'hub-1', uplink: { state: 'dialing', coordinatorId: 'coord-a', coordinatorName: 'Coord A', linked: false, openUrl: '' } }), 'FS-5');
});

test('the page state\'s own uplink block reaches the bar (top level, or mirrored under selfHub)', () => {
  assert.equal(fleetStatus(fleetState({ machines: [sickRow('box-a')], uplinkSelf: selfUplinkRaw() })).state, 'FS-10', 'desktop: /api/machines top level');
  assert.equal(fleetStatus(fleetState({ machines: [sickRow('box-a')], selfHub: { instanceId: 'hub-1', uplinkSelf: selfUplinkRaw() } })).state, 'FS-10', 'phone: stores selfHub wholesale');
  assert.equal(fleetStatus(fleetState({ machines: [sickRow('box-a')] })).state, 'FS-5', 'no uplink fact ⇒ the earlier reading stands');
});

test('the self row names the RELAY EDGE refusing new connections — and only while it does', () => {
  // A relay account over its data quota makes the edge RESET every new TLS connection, so every
  // relay-class proof fails reset-class and /api/machines' self block carries `relayEdge`
  // (lib/relay-edge-refusal.js). The bar must then say WHY — and that the coordinator may still be
  // running — instead of leaving the reader to hunt for a fault on the coordinator.
  const withEdge = (relayEdge) => M.machinesFleetStatus(M.machinesFleetFacts(
    fleetState({ machines: [sickRow('box-a')], uplinkSelf: selfUplinkRaw({ relayEdge }) }), T0));
  const reason = 'The relay is refusing new connections (data allowance used up or edge limit). Coord A may still be running.';
  const status = withEdge({ state: 'refusing_new_connections', since: T0 - 660_000, kinds: ['relay', 'alias'] });
  assert.equal(status.state, 'FS-10');
  assert.equal(status.explain, reason, 'the edge refusal IS the reason line');
  // The sentence is unchanged: the coordinator, the moment in the owner's clock, "other machines may be fine".
  assert.match(status.sentence, /^This computer can't reach Coord A since \d[\d:]*(\s?[AP]M)? — other machines may be fine$/);
  // …and the reason reaches the rendered bar, in the bar's own explain line.
  assert.ok(M.machinesFleetBarHtml(status).includes('>' + reason + '</p>'), 'the reason is drawn');
  // No verdict, or a verdict that is NOT this refusal ⇒ today's empty reason (no invented explanation).
  assert.equal(withEdge(null).explain, '');
  assert.equal(withEdge(undefined).explain, '');
  assert.equal(withEdge({ state: 'accepting' }).explain, '', 'another state is not this refusal');
  assert.equal(withEdge('nonsense').explain, '');
  // The phone shell stores `selfHub` wholesale: the same verdict rides under `selfHub.uplinkSelf`.
  const phone = M.machinesFleetStatus(M.machinesFleetFacts(fleetState({
    machines: [sickRow('box-a')],
    selfHub: { instanceId: 'hub-1', uplinkSelf: selfUplinkRaw({ relayEdge: { state: 'refusing_new_connections', since: T0 - 660_000, kinds: ['relay'] } }) },
  }), T0));
  assert.equal(phone.explain, reason, 'the mirrored block carries it too');
  // An outbound-only member is still told the coordinator may be running — never "set up an away path on
  // this computer" (that clause lives on the CARD, and the bar's own reason never contradicts it).
  assert.doesNotMatch(status.explain, /away path/);
});

test('"+1 more" counts MACHINES — a seed, a prior-id ghost and a hidden row are not machines', () => {
  const status = fleetStatus(fleetState({
    machines: [
      sickRow('box-a'), sickRow('box-b'), // two real machines
      sickRow('seed-1', { enabled: 0 }), sickRow('seed-2', { enabled: '0' }), // registry placeholders
      sickRow('ghost-1', { labelRole: 'old' }), // the prior id of box-a, still listed
      sickRow('hidden-1', { hidden: 1 }), // the owner hid it
    ],
  }));
  assert.equal(status.state, 'FS-5');
  assert.match(status.sentence, /^box-a is not reachable · last seen 5m ago · \+1 more$/);
  assert.doesNotMatch(status.sentence, /seed-|ghost-|hidden-/, 'the excluded rows are not even named');
});

test('the number is row issues only — rotations and member problems never inflate it', () => {
  const status = fleetStatus(fleetState({
    machines: [sickRow('box-a'), sickRow('box-b'), sickRow('box-c'), sickRow('ghost-1', { labelRole: 'twin' })],
  }));
  assert.match(status.sentence, /· \+2 more$/, 'three machines: box-a spoken, two more');
  assert.equal(CARD.machinesFleetMoreCount({ issues: [
    { rank: 0, kind: 'row', row: sickRow('a') }, { rank: 1, kind: 'rotation' },
    { rank: 2, kind: 'member', member: { instanceId: 'm' }, code: 'no_away_path' }, { rank: 0.5, kind: 'row', row: { enabled: 0 } },
  ] }), 1, 'only the one rank-0 row is a machine');
  assert.equal(CARD.machinesFleetMoreCount({}), 0);
  assert.equal(CARD.machinesFleetMoreCount(null), 0);
});

test('the rank matrix — enabled, shown, not a ghost', () => {
  const rank = (row) => CARD.machinesFleetRowRank({ row: Object.assign({ instanceId: 'x', health: 'unreachable' }, row) });
  assert.equal(rank({}), 0, 'a plain row is a machine');
  for (const enabled of [1, true, '1']) assert.equal(rank({ enabled }), 0, `enabled ${JSON.stringify(enabled)} is on`);
  for (const enabled of [0, false, '0']) assert.equal(rank({ enabled }), 0.5, `enabled ${JSON.stringify(enabled)} is a placeholder`);
  assert.equal(rank({ hidden: 1 }), 0.5, 'the picker predicate, one copy');
  assert.equal(rank({ labelRole: 'old' }), 0.5);
  assert.equal(rank({ labelRole: 'twin' }), 0.5);
  assert.equal(rank({ labelRole: 'primary' }), 0);
  assert.equal(CARD.machinesFleetRowRank({}), 0.5, 'no row at all is not a machine');
  assert.equal(CARD.machinesFleetRowRank(null), 0.5);
});

test('a machine gone beyond the 24 h window is no fleet issue at all — the count never has to drop it', () => {
  const status = fleetStatus(fleetState({ machines: [sickRow('box-a', { lastSeenAt: T0 - 25 * 3600_000 }), sickRow('never-seen', { lastSeenAt: 0 })] }));
  assert.equal(status.state, 'FS-1', 'nothing fresh to report: the red bar is for a fresh outage only');
  assert.doesNotMatch(status.sentence, /not reachable/);
});

test('a not-reachable card dates the numbers under it, and says nothing it never read', () => {
  const withStats = (stats) => {
    const facts = M.machinesFleetFacts(fleetState({ machines: [sickRow('box-a', { stats })] }), T0);
    return M.machinesCardStatus(facts.rows[0], facts).text;
  };
  assert.equal(withStats({ checkedAt: T0 - 14_400_000, seeded: false }), 'Not reachable · last seen 5m ago · stats as of 4h ago');
  assert.equal(withStats({ checkedAt: 0, seeded: true }), 'Not reachable · last seen 5m ago', 'never sampled ⇒ nothing to date');
  assert.equal(withStats(null), 'Not reachable · last seen 5m ago');
});

test('an outbound-only computer is never told to set up an away path on itself', () => {
  const card = (awayReason, uplinkSelf) => {
    const facts = M.machinesFleetFacts(fleetState({ machines: [sickRow('box-a', { awayReason })], uplinkSelf }), T0);
    return M.machinesCardStatus(facts.rows[0], facts).text;
  };
  // The advice is impossible to follow from a computer with no inbound listener by design.
  assert.match(card('no_away_path', selfUplinkRaw()), /— you're away from your machines — open them through Coord A$/);
  assert.doesNotMatch(card('no_away_path', selfUplinkRaw()), /set up an away path/);
  // No uplink (or a disarmed one) keeps today's words.
  assert.match(card('no_away_path', null), /set up an away path on this computer/);
  assert.match(card('no_away_path', selfUplinkRaw({ armed: false })), /set up an away path on this computer/);
  // The other away reason is not this rule's business — it already reads as a member-side fact.
  assert.match(card('away_path_down', selfUplinkRaw()), /the away path is set up, but this machine's tunnel or forward is down$/);
});

test('the bar hides for the SAME issue set and comes back for a new one', () => {
  const status = fleetStatus(fleetState({ machines: [sickRow('box-a')], uplinkSelf: selfUplinkRaw() }));
  const html = M.machinesFleetBarHtml(status);
  assert.match(html, /data-fleet-action="dismiss-fleet"/);
  assert.match(html, /class="ctm-notice-dismiss"/, 'the repository\'s ONE dismiss token, styled by both sheets');
  assert.match(html, /data-notice-dismiss="machines-fleet"/);
  assert.match(html, new RegExp('data-fleet-dismiss="' + status.dismissKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"'));
  assert.equal(CARD.machinesFleetBarHidden({ fleet: status }), false, 'nothing dismissed yet');
  // The click goes through the shared dispatcher both surfaces' own listeners call.
  let reloads = 0;
  const clicked = M.machinesFleetAction({ reload: () => { reloads += 1; return true; } }, 'dismiss-fleet', { getAttribute: (k) => (k === 'data-fleet-dismiss' ? status.dismissKey : null) }, '');
  assert.equal(clicked, true, 'the caller repaints');
  assert.equal(reloads, 1);
  assert.equal(M.machinesFleetBarHtml(status), '', 'the dismissed bar paints nothing');
  assert.equal(M.machinesFleetBarHtml(fleetStatus(fleetState({ machines: [sickRow('box-a')], uplinkSelf: selfUplinkRaw() }))), '', 'and it stays hidden across a re-render of the SAME set');
  // A NEW outage is a new key (its own rule): the bar comes back.
  const newOutage = fleetStatus(fleetState({ machines: [sickRow('box-a')], uplinkSelf: selfUplinkRaw({ downSince: T0 - 700_000 }) }));
  assert.notEqual(newOutage.dismissKey, status.dismissKey);
  assert.notEqual(M.machinesFleetBarHtml(newOutage), '');
});

test('failure path: a store that refuses the read or the write hides nothing and draws no dead control', () => {
  const status = fleetStatus(fleetState({ machines: [sickRow('box-a')], uplinkSelf: selfUplinkRaw() }));
  const realIs = DISMISS.isDismissed, realDismiss = DISMISS.dismiss;
  try {
    DISMISS.isDismissed = () => { throw new Error('storage locked'); };
    assert.equal(CARD.machinesFleetBarHidden({ fleet: status }), false, 'an unreadable dismissal is "not dismissed"');
    DISMISS.isDismissed = realIs;
    DISMISS.dismiss = () => { throw new Error('quota exceeded'); };
    assert.equal(CARD.machinesFleetDismiss({ node: { getAttribute: () => status.dismissKey } }), false);
    assert.notEqual(M.machinesFleetBarHtml(status), '', 'the bar is still there to be read');
  } finally {
    DISMISS.isDismissed = realIs;
    DISMISS.dismiss = realDismiss;
  }
  assert.equal(CARD.machinesFleetDismiss({}), false, 'no node, no dismissal');
  assert.equal(CARD.machinesFleetDismiss(null), false);
  assert.equal(CARD.machinesFleetDismiss({ node: { getAttribute: () => '' } }), false, 'no key on the button, no write');
  assert.equal(CARD.machinesFleetBarHidden({ fleet: {} }), false, 'no key ⇒ nothing to hide');
  assert.equal(CARD.machinesFleetBarHidden(null), false);
  assert.equal(CARD.machinesFleetDismissHtml(null), '');
  assert.equal(CARD.machinesFleetDismissHtml({ fleet: {} }), '');
});

test('failure path: a realm with no shared store draws NO × and always shows the bar', () => {
  // Loaded the way tests/machines-view-model.test.js loads a classic script — in a vm realm — but with
  // a `require` that refuses the shared store: the shape of a shell that never loaded
  // public/js/core/notice-dismiss.js. BOTH reads (the module and the page global) are validated, so the
  // control is absent rather than present-and-inert.
  const realm = { module: { exports: {} } };
  realm.require = (spec) => { if (spec === './machines-view-model.js') return M; throw new Error('not loaded in this realm: ' + spec); };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'machines-card-html.js'), 'utf8'), realm);
  const bare = realm.module.exports;
  assert.equal(typeof bare.machinesFleetDismissHtml, 'function', 'the realm really did load the builders');
  assert.equal(bare.machinesFleetDismissHtml({ fleet: { dismissKey: 'uplink:coord-a:1' } }), '', 'no store ⇒ no ×');
  assert.equal(bare.machinesFleetDismiss({ node: { getAttribute: () => 'uplink:coord-a:1' } }), false, 'no store ⇒ no write that could not land');
  assert.equal(bare.machinesFleetBarHidden({ fleet: { dismissKey: 'uplink:coord-a:1' } }), false, 'the bar always shows');
  // The store-carrying realm this file already required still draws it: the guard is per realm, never a
  // global switch a page could flip.
  assert.ok(CARD.machinesFleetDismissHtml({ fleet: { dismissKey: 'uplink:coord-a:1' } }).length > 0);
});

test('server: /api/machines carries this computer\'s own uplink, or nothing while it is not armed', () => {
  const restore = installUplinkStub({ armed: true, state: 'dialing', coordinatorId: 'coord-a', since: T0 - 660_000, lastError: 'dial_failed', dialer: [{ state: 'connecting', url: 'https://coord-a.example:3456' }] });
  try {
    assert.deepEqual(machinesPart._selfUplinkSelf({ linked: false, coordinatorId: 'coord-a', coordinatorName: 'Coord A' }), {
      armed: true, connected: false, downSince: T0 - 660_000, coordinatorId: 'coord-a', coordinatorName: 'Coord A', lastCause: 'dial_failed',
    }, 'armed and not connected is the state it exists for — and the only one that carries a downSince');
    // Connected by the link the coordinator holds, or by a live dialer row: either one is "out".
    const linked = machinesPart._selfUplinkSelf({ linked: true, coordinatorId: 'coord-a', coordinatorName: 'Coord A' });
    assert.equal(linked.connected, true);
    assert.equal(linked.downSince, 0, 'a connected uplink has no down-since to report');
    assert.equal(machinesPart._selfUplinkSelf(undefined), null, 'a process without the booted uplink module projects nothing');
  } finally {
    restore();
  }
  assert.equal(machinesPart._selfUplinkSelf(null), null, 'an unarmed uplink is not this computer being cut off');
  assert.equal(machinesPart._selfUplinkSelf({ linked: true, coordinatorId: 'coord-a', coordinatorName: 'Coord A' }).connected, true, 'the link alone is enough, no module needed');
});
