'use strict';

// The typed `peer_restarting` refusal helper, on its own.
//
//   (a)    With an open hold the helper answers the shape exactly: `code:'peer_restarting'`,
//          `outcome:'not_sent'`, `retryAfterMs:5000`, `restartingSince:hold.at`,
//          `graceEndsAt:hold.at + PLANNED_RESTART_GRACE_MS`, `machine:{instanceId, displayName}`,
//          `source` and the pinned message.
//   (b)    `outcome:'unknown'` switches the message clause (the request was in flight).
//   (c)    No hold (or a nameless target) → `null`, so every caller keeps today's refusal byte for byte.
//   (d)    With a supplied clock, a hold past its grace answers `null` (honest `hub_unreachable` again).
//
// No db, no server: the hold, the display-name lookup and the clock are all injected through `deps`.
// The one case that exercises the REAL `holdFor` opens a hold through lib/machine-planned-restart.js
// with a write stub, so the module seam is proven too — and is cleaned up in `after`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { restartingRefusal, PEER_RESTART_RETRY_AFTER_MS } = require('../lib/hub-bridge-restart-refusal');
const { PLANNED_RESTART_GRACE_MS, notePlannedRestart, notePlannedRestartEnded, holdFor, stepPlannedRestart } = require('../lib/machine-planned-restart');
// A refusal names the machine through
// the ONE policy, so these cases assert the policy's own words and never a raw instance id.
const { ANOTHER, looksLikeMachineId } = require('@memda/shared/machine-owner-label');
// Box-side AC tests live here rather than in tests-integration/hub-bridge-box.test.js: that file
// sits at 1484/1500 lines (lint/file-size.config.json maxFileLines), so a ~100-line extension would
// push it over the cap. These tests drive the SAME real box + shared fakes (no server, no port).
const box = require('../lib/hub-bridge-box');
const fakes = require('./helpers/hub-bridge-box-fakes');
const { FakeHubSocket, makeDeps, tick } = fakes;

let savedDataDir;

const AT = Date.UTC(2026, 11, 2, 13, 20, 13, 406);
const GRACE = AT + PLANNED_RESTART_GRACE_MS;

/** A hold seam: an open hold at `at`, or `null` by default. */
function holdAt(at, source = 'frame') {
  return () => (at == null ? null : { at, source });
}

function typed(overrides = {}) {
  return restartingRefusal('hub-1', 'not_sent', {
    holdFor: holdAt(AT),
    displayNameFor: () => 'Peer Box',
    ...overrides,
  });
}

test.before(() => {
  // A `noteHello` appends a link-events line, so the box-side cases get their own temp data
  // dir — never the real ~/.memda/data and never in-tree.
  process.env.CTM_HUB_BRIDGE = '1';
  fakes.boxTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-refusal-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = fakes.boxTmp;
});

test.beforeEach(() => {
  fakes.clock = 1_000_000;
  box._resetForTests();
  require('../lib/machine-planned-restart')._resetPlannedRestartsForTests();
});

test.after(async () => {
  // The real-hold cases must not leak module state into the process (module state by design).
  require('../lib/machine-planned-restart')._resetPlannedRestartsForTests();
  // AWAIT the link-events write chain BEFORE the temp dir goes away: `_resetForTests()` returns the
  // queued appends' tail, and a case that emitted a close but never awaited `status()` would otherwise
  // land its append after this rmSync and log `hub-link-events write failed: ENOENT`. Process state
  // only — no assertion depends on it.
  await box._resetForTests();
  delete process.env.CTM_HUB_BRIDGE;
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  if (fakes.boxTmp) fs.rmSync(fakes.boxTmp, { recursive: true, force: true });
});

/**
 * Open a REAL planned-restart hold for `id` at the fake clock, through the same module the production
 * readers use. The hold's own expiry timer is a non-harness stub (these cases end a hold by moving the
 * clock or by `_resetPlannedRestartsForTests`), and its owner write is stubbed (no db in this file).
 */
async function openHold(id, source = 'frame') {
  await notePlannedRestart({ instanceId: id, health: 'unknown' }, source, {
    write: async () => {},
    now: () => fakes.clock,
    setTimeoutFn: () => ({ unref() {} }),
    clearTimeoutFn: () => {},
  });
  assert.ok(holdFor(id), `the hold for ${id} is open`);
}

test('an open hold answers the exact refusal shape (not_sent)', () => {
  const result = typed();
  assert.equal(result.ok, false);
  assert.deepEqual(result.error.machine, { instanceId: 'hub-1', displayName: 'Peer Box' });
  assert.equal(result.error.code, 'peer_restarting');
  assert.equal(result.error.outcome, 'not_sent');
  assert.equal(result.error.retryAfterMs, PEER_RESTART_RETRY_AFTER_MS);
  assert.equal(result.error.retryAfterMs, 5000);
  assert.equal(result.error.restartingSince, AT);
  assert.equal(result.error.graceEndsAt, GRACE);
  assert.equal(result.error.graceEndsAt, AT + 120_000, 'the grace is the imported 120 s constant, never re-spelled');
  assert.equal(result.error.source, 'frame');
  assert.equal(
    result.error.message,
    `Peer Box is restarting its CTM (planned restart announced ${new Date(AT).toISOString()}); `
      + 'the request was not sent; '
      + `try again in about 5 s (the restart grace ends ${new Date(GRACE).toISOString()})`,
  );
});

test('outcome "unknown" switches the message clause (the request was in flight)', () => {
  const result = restartingRefusal('hub-1', 'unknown', { holdFor: holdAt(AT), displayNameFor: () => 'Peer Box' });
  assert.equal(result.error.outcome, 'unknown');
  assert.match(result.error.message, /the request was in flight when it went down and may or may not have run;/);
  assert.match(result.error.message, /try again in about 5 s/);
  // Any other outcome value is coerced to the safe pre-wire default.
  assert.equal(restartingRefusal('hub-1', 'nonsense', { holdFor: holdAt(AT) }).error.outcome, 'not_sent');
});

test('no hold, a nameless target or a junk hold answers null (today\'s refusal, unchanged)', () => {
  assert.equal(restartingRefusal('hub-1', 'not_sent', { holdFor: () => null }), null);
  assert.equal(restartingRefusal('', 'not_sent', { holdFor: holdAt(AT) }), null);
  assert.equal(restartingRefusal(null, 'not_sent', { holdFor: holdAt(AT) }), null);
  assert.equal(restartingRefusal('   ', 'not_sent', { holdFor: holdAt(AT) }), null);
  assert.equal(restartingRefusal('hub-1', 'not_sent', { holdFor: () => 'not-an-object' }), null);
  assert.equal(restartingRefusal('hub-1', 'not_sent', { holdFor: () => ({ at: 'nope' }) }), null);
  // The hold key is trimmed, so a padded id still matches.
  assert.equal(restartingRefusal('  hub-1  ', 'not_sent', { holdFor: holdAt(AT) }).error.machine.instanceId, 'hub-1');
});

test('with a supplied clock a hold past its grace answers null; inside the grace it is typed', () => {
  const hold = { holdFor: holdAt(AT), displayNameFor: () => 'Peer Box' };
  // One ms before the bound is still an open hold.
  assert.ok(restartingRefusal('hub-1', 'not_sent', { ...hold, now: () => GRACE - 1 }));
  // AT the bound ("after the grace") the evidence has lapsed: honest hub_unreachable again.
  assert.equal(restartingRefusal('hub-1', 'not_sent', { ...hold, now: () => GRACE }), null);
  assert.equal(restartingRefusal('hub-1', 'not_sent', { ...hold, now: () => GRACE + 120_001 }), null);
  // A bogus clock value never turns a live hold into a refusal — the check simply does not apply.
  assert.ok(restartingRefusal('hub-1', 'not_sent', { ...hold, now: () => 'x' }));
  // With NO clock the helper is hold-presence only (a late expiry timer is the only risk the bound covers).
  assert.ok(restartingRefusal('hub-1', 'not_sent', hold));
});

test('fault tolerance: a throwing hold or name lookup answers null / falls back to the policy word', () => {
  assert.equal(restartingRefusal('hub-1', 'not_sent', { holdFor: () => { throw new Error('boom'); } }), null);
  const noName = restartingRefusal('hub-1', 'not_sent', {
    holdFor: holdAt(AT),
    displayNameFor: () => { throw new Error('boom'); },
  });
  assert.equal(noName.error.machine.displayName, ANOTHER, 'a name fault falls back to the policy word, never the id');
  assert.equal(looksLikeMachineId(noName.error.machine.displayName), false, 'never an id');
  const emptyName = restartingRefusal('hub-1', 'not_sent', { holdFor: holdAt(AT), displayNameFor: () => '' });
  assert.equal(emptyName.error.machine.displayName, ANOTHER);
  assert.equal(looksLikeMachineId(emptyName.error.machine.displayName), false);
});

test('the default name lookup reads the registry and falls back to the policy word when nothing matches', () => {
  // No db/inited registry in this process → the default lookup answers the policy word (never throws),
  // and never the id it was handed.
  const result = restartingRefusal('hub-1', 'not_sent', { holdFor: holdAt(AT) });
  assert.equal(result.error.machine.displayName, ANOTHER);
  assert.equal(looksLikeMachineId(result.error.machine.displayName), false);
  assert.match(result.error.message, /^another machine is restarting its CTM \(planned restart announced /);
});

test('a held peer whose row has no name is named by its id host, never the raw id', () => {
  // A registry row with NO name at all: the display-name ladder yields the host parsed from the instance id, so
  // the owner reads "work-mac" and never `ctm-work-mac-3456`.
  const PEER_ID = 'ctm-work-mac-3456';
  const PEER_NAME = 'work-mac';
  // The binding no longer requires the registry itself (that edge closed a lib/** dependency cycle), so
  // this fake injects the registry's `listMachines` seam alongside the db handle — the same two deps
  // server/init/03.js wires. `ownerLabelledRows` calls it as `listMachines({ db })`.
  require('../lib/machine-owner-label').configure({
    db: { listMachineRows: () => [{ instanceId: PEER_ID }] },
    listMachines: ({ db }) => ({ machines: db.listMachineRows() }),
  });
  try {
    const result = restartingRefusal(PEER_ID, 'not_sent', { holdFor: holdAt(AT) });
    assert.equal(result.error.machine.displayName, PEER_NAME);
    assert.equal(result.error.machine.instanceId, PEER_ID, 'the id stays in the machine-readable field');
    assert.equal(looksLikeMachineId(result.error.machine.displayName), false, 'never an id');
    assert.match(result.error.message, /^work-mac is restarting its CTM \(planned restart announced /);
  } finally {
    require('../lib/machine-owner-label').configure({});
  }
});

test('the default holdFor reads the REAL planned-restart hold (module seam)', async () => {
  const id = 'restart-refusal-seam-1';
  assert.equal(holdFor(id), null);
  await notePlannedRestart({ instanceId: id, health: 'unknown' }, 'close-1012', {
    write: async () => {}, // no db in this unit: the hold is the only state under test
    now: () => AT,
    setTimeoutFn: () => ({ unref() {} }),
    clearTimeoutFn: () => {},
  });
  try {
    assert.ok(holdFor(id), 'the hold is open in the real module');
    const result = restartingRefusal(id, 'unknown');
    assert.equal(result.error.code, 'peer_restarting');
    assert.equal(result.error.source, 'close-1012');
    assert.equal(result.error.restartingSince, AT);
    assert.equal(result.error.machine.instanceId, id);
  } finally {
    require('../lib/machine-planned-restart')._resetPlannedRestartsForTests();
  }
  assert.equal(holdFor(id), null);
});

// ---------------------------------------------------------------------------------------------
// The refusal SITES, through the real box. No server, no port.
// ---------------------------------------------------------------------------------------------

test('a creator-bound call whose creator is held refuses peer_restarting / not_sent', async () => {
  await openHold('hub-2', 'close-1012');
  box.configure(makeDeps({ sessionHubRecord: async () => ({ hubPeerId: 'hub-2' }), demand: async () => null }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });

  const result = await box.call({ callerSessionId: 's', op: 'ping' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'peer_restarting');
  assert.equal(result.error.outcome, 'not_sent');
  assert.equal(result.error.retryAfterMs, 5000);
  assert.equal(result.error.restartingSince, fakes.clock);
  assert.equal(result.error.graceEndsAt, fakes.clock + 120_000);
  assert.deepEqual(result.error.machine, { instanceId: 'hub-2', displayName: ANOTHER },
    'the machine object names the peer through the policy; the id stays in instanceId');
  assert.equal(looksLikeMachineId(result.error.machine.displayName), false, 'never an id');
  assert.equal(result.error.source, 'close-1012');
});

test('a socket close with a request pending settles it peer_restarting / unknown, no local run', async () => {
  await openHold('hub-1');
  box.configure(makeDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1' });

  // No local run on a close is pinned by tests-integration/hub-bridge-box.test.js; this unit file
  // stays child-process-free (tier-placement lint).
  {
    const pending = box.call({ callerSessionId: 's', op: 'ping' });
    await tick(); // the frame is on the wire before the close
    ws.close();
    const result = await pending;
    assert.equal(result.error.code, 'peer_restarting');
    assert.equal(result.error.outcome, 'unknown');
    assert.match(result.error.message, /in flight when it went down and may or may not have run/);
    assert.equal(result.error.machine.instanceId, 'hub-1');
    assert.equal(box.pendingCount(), 0);
  }
});

test('the deadline timer with a hold open settles peer_restarting / unknown', async () => {
  await openHold('hub-1');
  const deps = makeDeps();
  box.configure(deps);
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1' });

  const pending = box.call({ callerSessionId: 's', op: 'ping', deadlineMs: 5000 });
  await tick();
  assert.equal(deps.fireNext(), true); // the only harness timer is the box's deadline (the hold's is a stub)
  const result = await pending;
  assert.equal(result.error.code, 'peer_restarting');
  assert.equal(result.error.outcome, 'unknown');
  assert.equal(result.error.machine.instanceId, 'hub-1');
});

test('with NO hold every refusal body is unchanged, byte for byte', async () => {
  // Creator not connected, one hub connected.
  box.configure(makeDeps({ sessionHubRecord: async () => ({ hubPeerId: 'hub-2' }), demand: async () => null }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
  assert.deepEqual(await box.call({ callerSessionId: 's', op: 'ping' }), {
    ok: false,
    error: { code: 'hub_unreachable', message: "creator hub 'hub-2' is not connected (connected hubs: hub-1 (Hub One))" },
  });

  // No hub control link, record present, no hub connected.
  box._resetForTests();
  box.configure(makeDeps({ sessionHubRecord: async () => ({ hubPeerId: 'hub-9' }), demand: async () => null }));
  assert.deepEqual(await box.call({ callerSessionId: 's', op: 'ping' }), {
    ok: false,
    error: { code: 'hub_unreachable', message: 'no hub control link' },
  });
  assert.equal((await box.status()).noLinkRefusals24h, 1, 'the refusal is counted exactly once');
});

test('a hold whose grace has passed is hub_unreachable again (the fake clock moves past 120 s)', async () => {
  await openHold('hub-2');
  box.configure(makeDeps({ sessionHubRecord: async () => ({ hubPeerId: 'hub-2' }), demand: async () => null }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });

  fakes.clock = 1_000_000 + 120_001;
  const result = await box.call({ callerSessionId: 's', op: 'ping' });
  assert.equal(result.error.code, 'hub_unreachable');
  assert.match(result.error.message, /creator hub 'hub-2' is not connected/);
});

test('a named machine with no connected hub, held by id, refuses peer_restarting / not_sent', async () => {
  await openHold('hub-7');
  box.configure(makeDeps({ canonicalTarget: () => null, resolveDemandTarget: async () => null, demand: async () => null }));
  const result = await box.call({ callerSessionId: 's', op: 'ping', machine: 'hub-7' });
  assert.equal(result.error.code, 'peer_restarting');
  assert.equal(result.error.outcome, 'not_sent');
  assert.equal(result.error.machine.instanceId, 'hub-7');
});

test('a named machine that matches no connected hub, held by id, refuses peer_restarting', async () => {
  // The `machine` names no connected hub AND the op is not relayable, so the call reaches the
  // "no connected hub matches machine" refusal (lib/hub-bridge-box.js `_selectAndSend`) — the site
  // that resolves the requested NAME against the registry.
  await openHold('hub-7');
  box.configure(makeDeps({ canonicalTarget: () => null, resolveDemandTarget: async () => null, demand: async () => null }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });

  const result = await box.call({ callerSessionId: 's', op: 'ping', machine: 'hub-7' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'peer_restarting');
  assert.equal(result.error.outcome, 'not_sent');
  assert.equal(result.error.machine.instanceId, 'hub-7');
  assert.equal(result.error.retryAfterMs, 5000);
});

test('with NO hold that same named-machine miss keeps today\'s body byte for byte', async () => {
  box.configure(makeDeps({ canonicalTarget: () => null, resolveDemandTarget: async () => null, demand: async () => null }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });

  const result = await box.call({ callerSessionId: 's', op: 'ping', machine: 'hub-7' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.equal(result.error.message, "no connected hub matches machine 'hub-7' (connected hubs: hub-1 (Hub One))");
  assert.deepEqual(result, {
    ok: false,
    error: { code: 'hub_unreachable', message: "no connected hub matches machine 'hub-7' (connected hubs: hub-1 (Hub One))" },
  });
});

test('PEER_RESTART_RETRY_AFTER_MS is the fixed retry hint', () => {
  assert.equal(PEER_RESTART_RETRY_AFTER_MS, 5000);
});

// =============================================================================================
// The BOX side, driven through the REAL box and the REAL registry -> hold chain.
//
// A box whose ONLY link to a hub is the one the hub dialled has no dialer-side reader of the hub's
// state, so the announcement arrives on that socket: a `server-restarting` frame and then a
// 1012/'CTM restart' close. Either must enter the SAME bounded hold the dialer side enters,
// and the hub's next `hello` on that path must end it. A 1006 drop and a 'CTM shutdown'
// close are NOT restarts and must enter nothing.
//
// `_resetForTests()` nulls the injected deps, so `_d()` here is the module's OWN DEFAULT_DEPS: the
// path under test is DEFAULT_DEPS -> lib/machine-registry.js `notePlannedRestart` ->
// lib/machine-planned-restart.js, with `db-owner-client` swapped for a stub that answers the one
// machine row and records the owner write. No db, no server, no port.
// =============================================================================================

const machineHealthTransitions = require('../lib/machine-health-transitions');
const dbOwnerClientPath = require.resolve('../db-owner-client');

/**
 * Run `fn` against a `db-owner-client` stand-in that behaves the way the registry reads it:
 * `listMachineRows()` answers each row AS THE LAST WRITE LEFT IT (so a transition's `from` is the
 * real one), and every owner write is recorded. Restores the real module afterwards.
 */
async function withRegistryRows(seedRows, fn) {
  const saved = require.cache[dbOwnerClientPath];
  const rows = seedRows.map((row) => ({ ...row }));
  const writes = [];
  require.cache[dbOwnerClientPath] = {
    id: dbOwnerClientPath,
    filename: dbOwnerClientPath,
    loaded: true,
    exports: {
      listMachineRows: () => rows.map((row) => ({ ...row })),
      recordMachineProbe: async (id, next) => {
        writes.push({ id, next });
        const row = rows.find((r) => r.instanceId === id);
        if (row) Object.assign(row, next);
        return { ok: true };
      },
    },
  };
  try {
    return await fn({ writes, rows });
  } finally {
    if (saved) require.cache[dbOwnerClientPath] = saved;
    else delete require.cache[dbOwnerClientPath];
  }
}

/** The one registry row every case below keys on. Never a real machine nickname. */
const HUB_ROW = { instanceId: 'hub-1', displayName: 'Hub One', enabled: 1, health: 'unknown', lastSeenAt: 0 };

test('a hub\'s server-restarting frame enters the same planned-restart hold the dialer writes', async () => {
  await withRegistryRows([HUB_ROW], async ({ writes }) => {
    const ws = new FakeHubSocket();
    box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
    assert.equal(holdFor('hub-1'), null, 'a hub hello alone holds nothing');

    box.noteHubRestarting(ws, { type: 'server-restarting' });

    const hold = holdFor('hub-1');
    assert.ok(hold, 'the frame enters the hold');
    assert.equal(hold.source, 'frame');
    await tick();
    assert.deepEqual(
      writes,
      [{ id: 'hub-1', next: { health: 'restarting', healthDetail: 'planned restart', lastSeenAt: 0 } }],
      'the write is the dialer\'s own (lib/machine-registry.js -> lib/machine-planned-restart.js), field for field',
    );
  });
});

test('a 1012 "CTM restart" close enters the hold BEFORE the pending requests settle', async () => {
  await withRegistryRows([HUB_ROW], async () => {
    const ws = new FakeHubSocket();
    box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
    const pending = box.call({ callerSessionId: 's', op: 'ping' });
    await tick(); // the frame is on the wire before the close
    assert.equal(box.pendingCount(), 1);
    // No frame arrived and nothing else opened a hold, so the close ALONE must open it — and must do
    // so synchronously, before `_failPendingOn` runs (asserted by the settle below).
    assert.equal(holdFor('hub-1'), null, 'no hold existed before the close');

    ws.emit('close', 1012, 'CTM restart');

    assert.equal(holdFor('hub-1').source, 'close-1012', 'with no frame first, the close is the source');
    const result = await pending;
    // This is the ordering claim: the hold was already open when `_failPendingOn` ran, so an
    // in-flight request settles as a TYPED restart refusal, not a bare socket_closed.
    assert.equal(result.error.code, 'peer_restarting');
    assert.equal(result.error.outcome, 'unknown');
    assert.equal(result.error.source, 'close-1012');
    assert.equal(result.error.machine.instanceId, 'hub-1');
    assert.equal(box.pendingCount(), 0);
  });
});

test('a 1006 drop or a "CTM shutdown" close is not a planned restart — nothing is held or written', async () => {
  await withRegistryRows([HUB_ROW], async ({ writes }) => {
    for (const [code, reason] of [[1006, ''], [1012, 'CTM shutdown'], [1000, 'normal closure']]) {
      box._resetForTests();
      const ws = new FakeHubSocket();
      box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
      ws.emit('close', code, reason);
      await tick();
      assert.equal(holdFor('hub-1'), null, `close ${code}/${reason || '(none)'} must enter no hold`);
    }
    assert.deepEqual(writes, [], 'and it writes nothing: the honest hub_unreachable path is untouched');
  });
});

test('a frame on a socket that never helloed is ignored, and the id is the socket\'s, never the frame\'s', async () => {
  await withRegistryRows([HUB_ROW], async ({ writes }) => {
    // (a) no hello at all — there is no id to key a hold on.
    box.noteHubRestarting(new FakeHubSocket(), { type: 'server-restarting', hubInstanceId: 'hub-1' });
    await tick();
    assert.equal(holdFor('hub-1'), null);

    // (b) helloed as hub-1, frame claims hub-7: the SOCKET's identity wins, so the frame can only
    // ever enter a bounded hold for the sender (it carries no authority).
    const ws = new FakeHubSocket();
    box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
    box.noteHubRestarting(ws, { type: 'server-restarting', hubInstanceId: 'hub-7' });
    await tick();
    assert.ok(holdFor('hub-1'), 'the socket\'s own id is held');
    assert.equal(holdFor('hub-7'), null, 'the frame cannot name a machine');
    assert.deepEqual(writes.map((w) => w.id), ['hub-1']);
  });
});

test('the hub\'s next hello ends the hold — restarting -> reachable, cause "link-hello"', async () => {
  await withRegistryRows([HUB_ROW], async ({ writes }) => {
    machineHealthTransitions._resetHealthTransitionsForTests();
    try {
      const first = new FakeHubSocket();
      box.noteHello(first, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
      box.noteHubRestarting(first, { type: 'server-restarting' });
      assert.ok(holdFor('hub-1'), 'the hold is open');
      await tick();
      writes.length = 0;

      // The hub re-dials and hellos — the box's own proof of life on the very path the forward uses.
      const second = new FakeHubSocket();
      box.noteHello(second, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
      await tick();

      assert.equal(holdFor('hub-1'), null, 'the hello ends the hold');
      assert.equal(writes.length, 1);
      assert.equal(writes[0].id, 'hub-1');
      assert.equal(writes[0].next.health, 'reachable');
      assert.ok(writes[0].next.lastSeenAt > 0, 'the row is walked back with the hub clock');

      const store = machineHealthTransitions.healthTransitions();
      await store.flush();
      const ledger = fs.readFileSync(path.join(fakes.boxTmp, 'machine-health-transitions.jsonl'), 'utf8')
        .trim().split('\n').map((line) => JSON.parse(line));
      const ended = ledger.filter((row) => row.machineId === 'hub-1' && row.to === 'reachable');
      assert.equal(ended.length, 1, 'exactly one end row');
      assert.equal(ended[0].from, 'restarting');
      assert.equal(ended[0].cause, 'link-hello', 'the same cause the dialer-side reader would record');
    } finally {
      machineHealthTransitions._resetHealthTransitionsForTests();
    }
  });
});

test('the down link-event row still records code 1012 / reason "CTM restart"', async () => {
  await withRegistryRows([HUB_ROW], async () => {
    // The link-event file is per-FILE (test.before), so earlier cases in this file have already
    // written their own `down` rows — this case reads the DELTA its one close appends, or it would
    // be asserting on the whole file's history.
    const downRows = () => {
      if (!fs.existsSync(box.linkEventsPath())) return [];
      return fs.readFileSync(box.linkEventsPath(), 'utf8').trim().split('\n')
        .filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.kind === 'down');
    };
    const ws = new FakeHubSocket();
    box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
    await box.status(); // every queued append is on disk
    const before = downRows().length;
    ws.emit('close', 1012, 'CTM restart');
    await box.status();

    const down = downRows();
    assert.equal(down.length, before + 1, 'one new down row for the one socket');
    const row = down[down.length - 1];
    assert.equal(row.hubInstanceId, 'hub-1');
    assert.equal(row.code, 1012, 'the close code the hub actually sent');
    assert.equal(row.reason, 'CTM restart', 'the typed restart reason, not a generic close');
  });
});

// ---------------------------------------------------------------------------------------------
// Box-side failure paths ("fire-and-forget ... a rejection is REPORTed, never thrown"). The new
// calls sit on a WS event handler, so a registry fault must degrade to today's behaviour — no hold,
// no throw, no unhandled rejection — and never escape into the socket.
// ---------------------------------------------------------------------------------------------

test('a THROWING planned-restart writer never escapes the hub-link handlers', async () => {
  box.configure(makeDeps({
    logger: { warn() {} },
    notePlannedRestart: () => { throw new Error('registry down'); },
    notePlannedRestartEnded: () => { throw new Error('registry down'); },
  }));
  const ws = new FakeHubSocket();
  assert.doesNotThrow(() => box.noteHello(ws, { hubInstanceId: 'hub-1' }), 'hello');
  assert.doesNotThrow(() => box.noteHubRestarting(ws, { type: 'server-restarting' }), 'the frame');
  assert.doesNotThrow(() => ws.emit('close', 1012, 'CTM restart'), 'the close');
  assert.equal(holdFor('hub-1'), null, 'a failed write is a failed write, never a hold');
  await tick();
});

test('a REJECTED planned-restart write is reported, never an unhandled rejection', async () => {
  const reported = [];
  box.configure(makeDeps({
    logger: { warn: (line) => reported.push(String(line)) },
    notePlannedRestart: () => Promise.reject(new Error('owner worker gone')),
    notePlannedRestartEnded: () => Promise.reject(new Error('owner worker gone')),
  }));
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const ws = new FakeHubSocket();
    box.noteHello(ws, { hubInstanceId: 'hub-1' });
    box.noteHubRestarting(ws, { type: 'server-restarting' });
    await tick();
    await tick();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'the rejection is handled at the source');
  assert.ok(
    reported.some((line) => /notePlannedRestart note failed for hub-1/.test(line)),
    `the fault is REPORTed through the module logger (saw ${JSON.stringify(reported)})`,
  );
});

test('a hello that names no machine, or arrives on a reach link, holds nothing', async () => {
  await withRegistryRows([HUB_ROW], async ({ writes }) => {
    // (a) a hello carrying no hubInstanceId: there is no id to key a hold on.
    const bare = new FakeHubSocket();
    box.noteHello(bare, { hubDisplayName: 'Hub One' });
    assert.doesNotThrow(() => box.noteHubRestarting(bare, { type: 'server-restarting' }));
    await tick();
    assert.deepEqual(writes, [], 'no id, no write');

    // (b) a reach-grant socket is a machine this box GRANTED reach to, not its hub — its hello
    // is ignored, so a `server-restarting` frame on it can never hold this box's hub id.
    const reach = new FakeHubSocket();
    reach.auth = { source: 'reach-grant' };
    box.noteHello(reach, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
    box.noteHubRestarting(reach, { type: 'server-restarting' });
    await tick();
    assert.equal(holdFor('hub-1'), null, 'a reach link is not a hub control link');
    assert.deepEqual(writes, []);
  });
});

// =============================================================================================
// Process identity. A probe success ends a hold ONLY when it is evidence of a NEW
// process: the announcing process defers teardown ~300 ms and still answers, so a success from the
// SAME incarnation keeps `restarting` (inside the grace). When EITHER incarnation is unknown the
// behaviour is exactly as before (success ends the hold).
//
// The identity test covers the HELLO path too — see the second block below: the integration
// run that re-strictified the hold assertion showed the racing writer was `cause=link-hello`, i.e. the announcing
// process's own re-hello, not the sweep.
// =============================================================================================

/** Open a REAL hold at `AT`, optionally identity-bearing, through the module the production readers use. */
async function openIdentityHold(id, { incarnation, lookup, source = 'frame' } = {}) {
  await notePlannedRestart({ instanceId: id, health: 'unknown' }, source, {
    write: async () => {},
    now: () => AT,
    incarnation,
    incarnationLookup: lookup,
    setTimeoutFn: () => ({ unref() {} }),
    clearTimeoutFn: () => {},
  });
  assert.ok(holdFor(id), `the hold for ${id} is open`);
}

test('a probe success from the SAME incarnation keeps the hold (inside grace -> restarting)', async () => {
  const id = 'incarnation-same-inc';
  await openIdentityHold(id, { incarnation: 'aaaaaaaa' });
  assert.equal(
    stepPlannedRestart(id, true, AT + 1000, 'aaaaaaaa'), 'restarting',
    'the announcing process\'s own draining probe must not read the box back as reachable',
  );
  assert.ok(holdFor(id), 'the hold survives');
});

test('a probe success from a DIFFERENT incarnation ends the hold (reachable)', async () => {
  const id = 'incarnation-new-inc';
  await openIdentityHold(id, { incarnation: 'aaaaaaaa' });
  assert.equal(stepPlannedRestart(id, true, AT + 1000, 'bbbbbbbb'), 'reachable');
  assert.equal(holdFor(id), null, 'a new process is proof the box is back');
});

test('an unknown incarnation on EITHER side ends the hold (old behaviour)', async () => {
  const holdUnknown = 'incarnation-unknown-hold';
  await openIdentityHold(holdUnknown, {}); // no deps.incarnation, no lookup -> ''
  assert.equal(stepPlannedRestart(holdUnknown, true, AT + 1000, 'aaaaaaaa'), 'reachable', 'hold unknown -> old behaviour');

  const probeUnknown = 'incarnation-unknown-probe';
  await openIdentityHold(probeUnknown, { incarnation: 'aaaaaaaa' });
  assert.equal(stepPlannedRestart(probeUnknown, true, AT + 1000, ''), 'reachable', 'probe unknown (old peer) -> old behaviour');

  const bothUnknown = 'incarnation-unknown-both';
  await openIdentityHold(bothUnknown, {});
  assert.equal(stepPlannedRestart(bothUnknown, true, AT + 1000), 'reachable', 'default probe incarnation is \'\'');
});

test('a same-incarnation success PAST the grace expires the hold, never reachable', async () => {
  const id = 'incarnation-same-inc-expired';
  await openIdentityHold(id, { incarnation: 'aaaaaaaa' });
  assert.equal(stepPlannedRestart(id, true, AT + PLANNED_RESTART_GRACE_MS, 'aaaaaaaa'), 'expired');
  assert.equal(holdFor(id), null, 'the grace still bounds the hold');
});

test('a FAILED probe inside the grace is still restarting; past it expires (grace unchanged)', async () => {
  const id = 'incarnation-failed-probe';
  await openIdentityHold(id, { incarnation: 'aaaaaaaa' });
  assert.equal(stepPlannedRestart(id, false, AT + 1, 'aaaaaaaa'), 'restarting');
  assert.equal(stepPlannedRestart(id, false, AT + PLANNED_RESTART_GRACE_MS, 'aaaaaaaa'), 'expired');
});

test('the hold records deps.incarnation when the caller has it', async () => {
  const id = 'incarnation-records-direct';
  await openIdentityHold(id, { incarnation: 'deadbeef' });
  assert.equal(holdFor(id).incarnation, 'deadbeef');
});

test('the hold falls back to the injected incarnationLookup (the watch) when the caller has none', async () => {
  const id = 'incarnation-records-lookup';
  const asked = [];
  await openIdentityHold(id, { lookup: (wanted) => { asked.push(wanted); return 'cafef00d'; } });
  assert.equal(holdFor(id).incarnation, 'cafef00d');
  assert.deepEqual(asked, [id], 'the lookup is asked for THIS machine\'s id');
});

test('no incarnation anywhere records \'\', and two unknowns still end the hold', async () => {
  const id = 'incarnation-recordless';
  await openIdentityHold(id, {});
  assert.equal(holdFor(id).incarnation, '');
  assert.equal(stepPlannedRestart(id, true, AT + 1, ''), 'reachable');
});

test('the registry wrapper binds the fallback to the REAL watch (box hello carries no incarnation)', async () => {
  // The box-side path: the REAL lib/machine-registry.js wrapper (no incarnation on the hello) must
  // record the incarnation the dialer-side watch last saw for the id — the dialer-side proof of process
  // identity. The watch reads its own per-file temp CTM_DATA_DIR (test.before), so this is process
  // state only.
  const watch = require('../lib/machine-incarnation-watch');
  watch._resetForTests();
  watch.noteIncarnation('hub-incarnation', { incarnation: 'feedface', hostBootAt: AT }, { now: () => AT });
  const INCARNATION_ROW = { instanceId: 'hub-incarnation', displayName: 'Incarnation Hub', enabled: 1, health: 'unknown', lastSeenAt: 0 };
  try {
    await withRegistryRows([INCARNATION_ROW], async () => {
      const ws = new FakeHubSocket();
      box.noteHello(ws, { hubInstanceId: 'hub-incarnation', hubDisplayName: 'Incarnation Hub' }); // no incarnation field
      box.noteHubRestarting(ws, { type: 'server-restarting' });
      assert.equal(
        holdFor('hub-incarnation') && holdFor('hub-incarnation').incarnation, 'feedface',
        'the wrapper\'s incarnationLookup read the watch\'s last record for this id',
      );
    });
  } finally {
    watch._resetForTests();
  }
});

// =============================================================================================
// Process identity on the HELLO path. A stricter hold assertion once failed with the row
// already `reachable`, and the box-log diagnostic named the writer: two
// `from=restarting to=reachable cause=link-hello` lines shortly after the hold was entered and
// BEFORE the hub was relaunched — i.e. the ANNOUNCING process's own re-hello (a link reconnect, or
// hub-bridge-hello-refresh on the open socket), which the earlier "a hello after a restart is always
// a new process" premise assumed could not happen while the process drains. A hello is proof of LIFE
// on the link; it is proof of a NEW process only when its answering incarnation differs.
// =============================================================================================

/** The hold-ended path, driven directly with the seam deps a real caller passes. */
async function endHoldViaHello(id, deps = {}) {
  const writes = [];
  const ended = await notePlannedRestartEnded({ instanceId: id, health: 'restarting' }, {
    write: async (rid, next) => { writes.push({ id: rid, next }); },
    now: () => AT + 500,
    ...deps,
  });
  return { ended, writes };
}

test('hello: a hello from the SAME incarnation keeps the hold and writes nothing', async () => {
  const id = 'incarnation-hello-same';
  await openIdentityHold(id, { incarnation: 'aaaaaaaa' });
  const { ended, writes } = await endHoldViaHello(id, { incarnation: 'aaaaaaaa' });
  assert.deepEqual(ended, { ok: true, ended: false }, 'the draining process is not proof of a new one');
  assert.ok(holdFor(id), 'the hold survives its own announcing process\'s hello');
  assert.deepEqual(writes, [], 'the row is NOT walked back to reachable mid-restart');
});

test('hello: a hello from a DIFFERENT incarnation ends the hold and writes reachable', async () => {
  const id = 'incarnation-hello-new';
  await openIdentityHold(id, { incarnation: 'aaaaaaaa' });
  const { ended, writes } = await endHoldViaHello(id, { incarnation: 'bbbbbbbb' });
  assert.deepEqual(ended, { ok: true, ended: true }, 'a new process is proof the machine is back');
  assert.equal(holdFor(id), null, 'the hold is dropped');
  assert.deepEqual(writes.map((w) => [w.id, w.next.health]), [[id, 'reachable']]);
});

test('hello: an unknown incarnation on EITHER side ends the hold (old behaviour)', async () => {
  const holdUnknown = 'incarnation-hello-unknown-hold';
  await openIdentityHold(holdUnknown, {});
  assert.equal((await endHoldViaHello(holdUnknown, { incarnation: 'aaaaaaaa' })).ended.ended, true, 'hold unknown');

  const helloUnknown = 'incarnation-hello-unknown-hello';
  await openIdentityHold(helloUnknown, { incarnation: 'aaaaaaaa' });
  assert.equal((await endHoldViaHello(helloUnknown, {})).ended.ended, true, 'an old peer sends no incarnation');
  assert.equal(holdFor(helloUnknown), null);
});

test('hello: the identity comes through the injected watch lookup (the dialer side)', async () => {
  const id = 'incarnation-hello-lookup';
  await openIdentityHold(id, { incarnation: 'aaaaaaaa' });
  let asked = '';
  const kept = await endHoldViaHello(id, { incarnationLookup: (wanted) => { asked = wanted; return 'aaaaaaaa'; } });
  assert.equal(kept.ended.ended, false, 'the watch\'s last record is this hold\'s own process');
  assert.equal(asked, id, 'the lookup is asked for THIS machine\'s id');
  assert.ok(holdFor(id), 'the hold survives');
  // The dialer-side ordering (lib/remote-machine-link-helpers.js writes the watch BEFORE the ended
  // note) is what makes this correct: a NEW process has already moved the record off the hold's own.
  const moved = await endHoldViaHello(id, { incarnationLookup: () => 'bbbbbbbb' });
  assert.equal(moved.ended.ended, true, 'a record that moved = a new process');
  assert.equal(holdFor(id), null);
});

test('hello: a persisted `restarting` row with NO hold is still walked back by any hello', async () => {
  const id = 'incarnation-hello-no-hold';
  assert.equal(holdFor(id), null, 'the in-memory hold died with the hub process');
  const { ended, writes } = await endHoldViaHello(id, { incarnation: 'aaaaaaaa' });
  assert.equal(ended.ended, true, 'there is no hold identity to compare: the row-level branch is unchanged');
  assert.deepEqual(writes.map((w) => w.next.health), ['reachable']);
});

test('hello: the registry wrapper threads opts.incarnation into the hold test', async () => {
  const registry = require('../lib/machine-registry');
  const ROW = { instanceId: 'incarnation-wrap', displayName: 'Incarnation Wrap', enabled: 1, health: 'unknown', lastSeenAt: 0 };
  await withRegistryRows([ROW], async () => {
    const db = require('../db-owner-client'); // the withRegistryRows stand-in
    await registry.notePlannedRestart('incarnation-wrap', { source: 'frame', incarnation: 'aaaaaaaa' }, { db, now: () => AT });
    assert.equal(holdFor('incarnation-wrap') && holdFor('incarnation-wrap').incarnation, 'aaaaaaaa', 'the announcement carried it in');

    const same = await registry.notePlannedRestartEnded('incarnation-wrap', { incarnation: 'aaaaaaaa' }, { db, now: () => AT });
    assert.equal(same.ended, false, 'the wrapper carried the hello\'s own identity into the lib');
    assert.ok(holdFor('incarnation-wrap'), 'the hold is still open: the hub has not come back yet');

    const moved = await registry.notePlannedRestartEnded('incarnation-wrap', { incarnation: 'bbbbbbbb' }, { db, now: () => AT });
    assert.equal(moved.ended, true, 'a new process ends it');
    assert.equal(holdFor('incarnation-wrap'), null);
  });
});
