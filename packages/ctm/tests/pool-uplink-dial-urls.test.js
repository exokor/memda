'use strict';

// `lib/pool-uplink-boot.js` `_poolPlan()` — the coordinator dial list plus the alias
// anchor, gated by identity, with the alias proof persisting the coordinator's `peer` block.
//
//   A row with only a dead loopback forward plus the alias dials [alias, loopback].
//   An alias whose manifest names ANOTHER id is not dialled (origin_foreign ⇒ no alias url).
//   A proof through the alias upserts the row's peer with {peerSource:'manifest'}.
//   `uplinkSummary().via` names the kind of the url the live loop is on.
//   In lib/pool-uplink.js: a verified candidate that lands AFTER the loop was
//          started re-aims the standing, UNLINKED loop once — and a LINKED loop is never restarted.
//
// Everything is injected (a fake dialer + a scripted identity proof), so no socket is opened and the
// real network is never dialled.
//
// @test-inputs: ../lib/pool-uplink-boot.js ../lib/member-dial-candidates.js ../lib/pool-uplink.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { startPoolUplinkAtBoot, uplinkSummary, _resetOriginVerdictsForTests } = require('../lib/pool-uplink-boot');
const { coordinatorAliasOrigin } = require('../lib/member-dial-candidates');
const poolUplinkModule = require('../lib/pool-uplink');
// The origin memory a passing relay/alias proof writes (`_rememberProvenOrigin`), so each test
// can start with none.
const originMemory = require('../lib/pool-uplink-origin-memory');

const COORD = 'ctm-coord-3456';
const SELF = 'ctm-member-a-3456';
const RELAY_ORIGIN = 'https://coord.r.example.test';

// The alias anchor is DERIVED from a relay origin this box already knows (its own
// advertised one first, then a row's `peer.relayOrigins`) — CTM lib code may not require the relay
// plugin. `lib/member-dial-candidates.js` is a LEAF (it never requires lib/peer-identity.js — that
// closed a lib/** cycle), so the boot wiring reads this box's own origin lazily and hands it in. A bare
// test process has no machine-access-status snapshot, so `ownRelayOrigins()` is empty and there would be
// no alias at all; pin this box's own advertised origin for the file and restore it in `after`. Nothing
// below passes an `aliasOrigin` seam: the boot rig and `uplinkSummary()` both reach the anchored value
// through the production path.
const OWN_RELAY_ORIGIN = 'https://box.r.example.test';
const peerIdentity = require('../lib/peer-identity');
const _ownRelayOrigins = peerIdentity.ownRelayOrigins;
peerIdentity.ownRelayOrigins = () => [OWN_RELAY_ORIGIN];
const ALIAS = coordinatorAliasOrigin({ ownRelayOrigins: [OWN_RELAY_ORIGIN] });
test.after(() => { peerIdentity.ownRelayOrigins = _ownRelayOrigins; });

/** Flush the microtask queue enough for the background identity proof to settle. */
async function settle() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function bootRig({ row, verify, upsert, dialer: dialerDep }) {
  const dialed = [];
  const dialer = dialerDep || {
    start: (args) => { dialed.push(args); return 1; },
    stop: () => {},
    isLive: () => true,
    status: () => (dialed.length ? [{ grantId: 'ctm-pool', state: 'connected', url: dialed[dialed.length - 1].urls[0] }] : []),
  };
  const clock = { t: 1_000_000 };
  const S = {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-1', coordinatorIds: [COORD] } }),
      activePoolId: () => 'pool-1',
    },
    machineRegistry: { listMachines: () => ({ machines: [row] }) },
    dbModule: {},
    populationSelfInstanceId: () => SELF,
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: null,
  };
  const uplink = startPoolUplinkAtBoot(S, {
    refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Member A' } }) },
    reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Member A' }) },
    now: () => clock.t,
    dialer,
    verifyOriginIdentity: verify,
    upsertMachineRow: upsert,
    logger: null, // Silence the production console logger — this file never asserts on it
  });
  // Past the boot grace (2 * MESH_INTERVAL_MS) so the start rules actually dial.
  const dialNow = () => { clock.t += 120_000; uplink.tick(); };
  return { uplink, dialed, dialNow };
}

// Start every test with NO remembered origins. A passing relay/alias proof in an earlier test
// writes the origin to the shared per-file memory file, and the keep-ok rule would then hold it through
// a later `probe_failed` — so a test that means "never proven" must clear the file and the verdict cache.
test.beforeEach(() => {
  fs.rmSync(originMemory.filePath(), { force: true });
  _resetOriginVerdictsForTests();
});

test('a loopback-only coordinator row dials [alias, loopback] once the alias is proven', async () => {
  const row = { instanceId: COORD, displayName: 'Coord', urls: ['http://box-a.localhost:3556'], peer: {} };
  const verify = async () => ({ ok: true, code: 'ok' });
  const { uplink, dialed, dialNow } = bootRig({ row, verify, upsert: async () => 1 });
  assert.ok(ALIAS, 'the test environment builds an alias origin');

  await settle();
  dialNow();
  assert.deepEqual(uplink.status().urls, [ALIAS, 'http://box-a.localhost:3556'],
    'the alias is dialled first, the dead loopback forward last');
  assert.deepEqual(dialed[dialed.length - 1].urls, [ALIAS, 'http://box-a.localhost:3556']);
  uplink.stop();
});

test('an alias whose manifest names ANOTHER id is never dialled (origin_foreign)', async () => {
  const row = { instanceId: COORD, displayName: 'Coord', urls: ['http://box-a.localhost:3556'], peer: {} };
  const verify = async () => ({ ok: false, code: 'origin_foreign', instanceId: 'ctm-someone-else-3456' });
  const { uplink } = bootRig({ row, verify, upsert: async () => 1 });

  await settle();
  uplink.tick();
  assert.deepEqual(uplink.status().urls, ['http://box-a.localhost:3556'],
    'the unproven alias is excluded — the loopback forward is all that is left');
  uplink.stop();
});

test('a proof through the alias persists the coordinator’s peer with {peerSource:"manifest"}', async () => {
  const row = { instanceId: COORD, displayName: 'Coord', url: 'http://box-a.localhost:3556', urls: ['http://box-a.localhost:3556'], peer: {} };
  const upserts = [];
  const verify = async () => ({ ok: true, code: 'ok', peer: { memberKey: 'coord-key', relayOrigins: [RELAY_ORIGIN] } });
  const { uplink } = bootRig({ row, verify, upsert: async (r, o) => { upserts.push({ r, o }); return 1; } });

  await settle();
  assert.equal(upserts.length, 1, 'the alias proof persisted the coordinator row');
  assert.deepEqual(upserts[0].o, { peerSource: 'manifest' });
  assert.equal(upserts[0].r.instanceId, COORD);
  assert.deepEqual(upserts[0].r.peer, { memberKey: 'coord-key', relayOrigins: [RELAY_ORIGIN] });
  uplink.stop();
});

test('an identity proof that does not name itself another id (probe_failed) leaves the alias out', async () => {
  const row = { instanceId: COORD, displayName: 'Coord', urls: ['http://box-a.localhost:3556'], peer: {} };
  const { uplink } = bootRig({ row, verify: async () => ({ ok: false, code: 'probe_failed' }), upsert: async () => 1 });
  await settle();
  uplink.tick();
  assert.deepEqual(uplink.status().urls, ['http://box-a.localhost:3556']);
  uplink.stop();
});

test('uplinkSummary reports the live loop’s url and its kind as `via`', async () => {
  const row = { instanceId: COORD, displayName: 'Coord', url: 'http://box-a.localhost:3556', urls: ['http://box-a.localhost:3556'], peer: {} };
  const { uplink, dialNow } = bootRig({ row, verify: async () => ({ ok: true, code: 'ok' }), upsert: async () => 1 });
  await settle();
  dialNow();
  const summary = uplinkSummary({
    S: { poolUplink: uplink, machineRegistry: { listMachines: () => ({ machines: [row] }) }, dbModule: {} },
    hubBridgeBox: { hubLinkKinds: () => ({ direct: false, uplink: true }) },
  });
  assert.equal(summary.openUrl, ALIAS, 'the loop is on the alias, not the dead loopback forward');
  assert.equal(summary.via, 'alias', 'and the summary names that kind');
  assert.equal(summary.linked, true);
  uplink.stop();
});

// ── Re-aiming a standing loop whose url list changed ────────────────────────
//
// The production sequence this covers: the boot tick dials the plan AS IT IS THEN (the dead loopback
// forward alone, because the proof has not landed), and every later tick hits `_startDial`'s
// `if (dialing) return 'dialing'`. Without the re-aim the verified alias is never dialled.

/** A dialer that records every op and reports 'connecting' until `link()` is called. */
function recordingDialer() {
  const calls = [];
  let started = null;
  let connected = false;
  return {
    calls,
    link: () => { connected = true; },
    start: (args) => { calls.push({ op: 'start', urls: args.urls.slice() }); started = args.urls.slice(); return 1; },
    stop: () => { calls.push({ op: 'stop' }); started = null; connected = false; },
    isLive: () => true,
    status: () => (started ? [{ grantId: 'ctm-pool', state: connected ? 'connected' : 'connecting', url: started[0] }] : []),
  };
}

/** The bare `createPoolUplink` rig: a scripted url list, a scripted probe, one recording dialer. */
function dialRig({ probe = { reachable: false, lan: false }, lanOk = false } = {}) {
  const dialer = recordingDialer();
  const logs = [];
  let list = ['http://box-a.localhost:3556'];
  const uplink = poolUplinkModule.createPoolUplink({
    enabled: true,
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls: list }),
    probeReader: () => probe,
    lanReader: () => lanOk,
    logger: { info: (message, meta) => logs.push({ level: 'info', message, meta }), warn: (message, meta) => logs.push({ level: 'warn', message, meta }) },
    dialer,
  });
  return { uplink, dialer, logs, setList: (next) => { list = next; } };
}

test('a list that changes under a standing, UNLINKED loop re-aims it exactly once', () => {
  const dead = 'http://box-a.localhost:3556';
  const rig = dialRig();
  assert.equal(rig.uplink.tick(), 'dialing', 'the first tick dials what the plan named then');
  assert.deepEqual(rig.dialer.calls.map((c) => c.op), ['start']);
  assert.deepEqual(rig.dialer.calls[0].urls, [dead]);

  // The same list on the next tick is not a change — nothing is re-dialled.
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.deepEqual(rig.dialer.calls.map((c) => c.op), ['start'], 'an unchanged list never re-dials');

  // The proof lands and the plan now names the alias first. The loop is standing but nothing links it.
  rig.setList([ALIAS, dead]);
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.deepEqual(rig.dialer.calls.map((c) => c.op), ['start', 'stop', 'start'], 'stop the stale loop, start the new list');
  assert.deepEqual(rig.dialer.calls[2].urls, [ALIAS, dead]);
  assert.deepEqual(rig.uplink.status().urls, [ALIAS, dead], 'and the tick reports the list it is now on');

  const line = rig.logs.find((entry) => entry.message === '[pool-uplink] dial list changed — redialing');
  assert.ok(line, `the re-aim is logged verbatim: ${JSON.stringify(rig.logs.map((l) => l.message))}`);
  // The meta is { coordinatorId, state, candidateKinds?, lastError? } — the URL LISTS that
  // used to ride `from`/`to` are gone on purpose: a url can carry a query, a header or a token.
  assert.equal(line.meta.state, 'dialing');
  assert.equal(line.meta.coordinatorId, COORD);
  assert.equal('from' in line.meta || 'to' in line.meta, false, 'a url list never rides the line');

  // ONCE: the next tick compares equal, so the same change is never re-applied.
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.equal(rig.dialer.calls.filter((c) => c.op === 'start').length, 2, 'no third dial');

  // And once the loop LINKS, a further list change is left alone — a live uplink is never re-dialled.
  rig.dialer.link();
  rig.setList([ALIAS, dead, 'http://box-a.localhost:3557']);
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.equal(rig.dialer.calls.filter((c) => c.op === 'start').length, 2, 'a linked loop is never restarted');
});

test('a loop the coordinator already links is never restarted when the list changes', () => {
  const dead = 'http://box-a.localhost:3556';
  // The coordinator holds an uplink link to this box (the probe says so) while the loop is connecting.
  const rig = dialRig({ probe: { reachable: true, lan: false } });
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.deepEqual(rig.dialer.calls.map((c) => c.op), ['start']);

  rig.setList([ALIAS, dead]);
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.deepEqual(rig.dialer.calls.map((c) => c.op), ['start'], 'a linked loop is not re-aimed');
  assert.equal(rig.logs.filter((entry) => entry.message === '[pool-uplink] dial list changed — redialing').length, 0,
    'and no re-aim was logged');
});

test('an alias proof that lands AFTER the first dial re-aims the loop within 2 ticks', async () => {
  const dead = 'http://box-a.localhost:3556';
  const row = { instanceId: COORD, displayName: 'Coord', urls: [dead], peer: {} };
  // The proof is GATED: it cannot land until this test says so, which is what puts the first dial on the
  // stale list — the production ordering the boot grace alone does not reproduce (the real proof is
  // faster than two 30 s ticks, so a fixture that waits for it before dialling hides the bug).
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const verify = async () => {
    await gate;
    return { ok: true, code: 'ok', peer: { memberKey: 'coord-key', relayOrigins: [RELAY_ORIGIN] } };
  };
  const dialer = recordingDialer();
  const { uplink, dialNow } = bootRig({ row, verify, upsert: async () => 1, dialer });

  // Tick 1 is the boot grace: nothing is dialled, and the identity proof is in flight.
  assert.equal(uplink.status().state, 'waiting', 'the boot grace dials nothing');

  dialNow(); // tick 2, past the grace — the proof has NOT landed, so the plan is the dead forward alone.
  assert.deepEqual(dialer.calls.map((c) => c.op), ['start'], 'the loop starts on the only url the plan had');
  assert.deepEqual(dialer.calls[0].urls, [dead]);
  assert.deepEqual(uplink.status().urls, [dead]);

  release();
  await settle();

  // Tick 3: the alias is verified now, so the plan names it first and the standing loop is re-aimed.
  dialNow();
  assert.deepEqual(uplink.status().urls, [ALIAS, dead], 'the plan names the verified alias first');
  assert.deepEqual(dialer.calls.map((c) => c.op), ['start', 'stop', 'start'],
    `the stale loop was stopped and restarted: ${JSON.stringify(dialer.calls)}`);
  assert.deepEqual(dialer.calls[2].urls, [ALIAS, dead]);

  // Tick 4 — inside the two ticks the fix allows — the loop is on the alias and links. Nothing further
  // is dialled, and once it is linked a later plan change cannot restart it.
  dialer.link();
  dialNow();
  assert.equal(dialer.calls.filter((c) => c.op === 'start').length, 2, 'the loop links without a third dial');
  assert.deepEqual(uplink.status().urls, [ALIAS, dead], 'and it stays on the alias');
});

// ── ONE line per state change ─────
//
// The fix: a `lib/pool-uplink.js` created with NO logger dials its loopback forward with ZERO
// `[pool-uplink]` lines on its own log — the failure is invisible. These tests drive the whole
// rule set through an injected logger and assert the line COUNT, not just a message — one line per
// change, nothing for a repeated identical tick, and never a url a query or a credential could ride in.

/** A `createPoolUplink` rig whose probe / LAN reader / dial-loop liveness a test scripts per tick. */
function logRig({ kinds = ['row'] } = {}) {
  const logs = [];
  let probe = { reachable: false, lan: false };
  let lanOk = true;
  let live = true;
  const uplink = poolUplinkModule.createPoolUplink({
    enabled: true,
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls: ['http://coord.example.test:3456'] }),
    // `kinds: null` = a plan that names no kinds, so the meta must OMIT the key (never fabricate one).
    candidateKinds: () => kinds,
    probeReader: () => probe,
    lanReader: () => lanOk,
    logger: {
      info: (message, meta) => logs.push({ level: 'info', message, meta }),
      warn: (message, meta) => logs.push({ level: 'warn', message, meta }),
    },
    dialer: {
      start: () => 1,
      stop: () => {},
      isLive: () => live,
      status: () => [],
    },
  });
  return {
    uplink,
    logs,
    setProbe: (next) => { probe = next; },
    setLive: (next) => { live = next; },
  };
}

test('exactly one line per state change, and none for a repeated identical tick', () => {
  const rig = logRig();

  // EVERY dial attempt logs its own `[pool-uplink] dial attempt …` line, on top of the ONE
  // state-change line per state transition. Count the two families separately so neither can hide behind
  // the other, and never weaken a count to "at least".
  const stateLines = () => rig.logs.filter((entry) => !entry.message.startsWith('[pool-uplink] dial attempt'));
  const dialLines = () => rig.logs.filter((entry) => entry.message.startsWith('[pool-uplink] dial attempt'));

  // Tick 1 — the coordinator is not reachable and the fast path still works: no rule fires, so `waiting`.
  assert.equal(rig.uplink.tick(), 'waiting');
  assert.equal(stateLines().length, 1, `one line for the waiting state: ${JSON.stringify(rig.logs)}`);
  assert.equal(dialLines().length, 0, 'no rule fired, so no dial attempt was logged');
  assert.equal(stateLines()[0].level, 'info');
  assert.equal(stateLines()[0].meta.state, 'waiting');
  assert.equal(stateLines()[0].meta.coordinatorId, COORD);

  // Tick 2 — the second unreachable tick fires the start rule: `dialing`, and exactly one more line, plus
  // exactly one dial-attempt line naming the origin it will try first and the reason.
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.equal(stateLines().length, 2);
  assert.equal(dialLines().length, 1, 'the start logged exactly one dial attempt');
  assert.equal(stateLines()[0].message, '[pool-uplink] waiting for a start rule to fire');
  assert.equal(stateLines()[1].message, '[pool-uplink] dialing the coordinator');
  assert.equal(dialLines()[0].level, 'info');
  assert.equal(dialLines()[0].message, '[pool-uplink] dial attempt url=http://coord.example.test:3456 reason=unreachable');
  assert.equal(dialLines()[0].meta.url, 'http://coord.example.test:3456', 'the origin only — no path, no query');
  assert.equal(dialLines()[0].meta.reason, 'unreachable');
  assert.equal(dialLines()[0].meta.coordinatorId, COORD);

  // Tick 3 — the same tick again settles on the same state: SILENT (no state line and no dial attempt).
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.equal(stateLines().length, 2, 'a repeated identical tick emits no state line');
  assert.equal(dialLines().length, 1, 'and no further dial attempt — the latch holds the standing loop');

  // Tick 4 — the dial loop ended on its own (a refused attach) and the probe now says the coordinator is
  // reachable: the uplink drops back to `waiting` — one line, naming why.
  rig.setProbe({ reachable: true, lan: false });
  rig.setLive(false);
  assert.equal(rig.uplink.tick(), 'waiting');
  assert.equal(stateLines().length, 3);
  assert.equal(dialLines().length, 1, 'no dial attempt on the drop-back tick');
  assert.equal(stateLines()[2].meta.state, 'waiting');
  assert.equal(stateLines()[2].meta.lastError, 'attach_refused');
  assert.equal(stateLines()[2].message, '[pool-uplink] the dial loop ended without a link — re-deciding');

  // Tick 5 — unchanged again: SILENT.
  assert.equal(rig.uplink.tick(), 'waiting');
  assert.equal(stateLines().length, 3, 'no line for the unchanged waiting tick');
  assert.equal(dialLines().length, 1, 'and still exactly one dial attempt');

  // The plan's candidate KINDS ride the line; a url never does.
  assert.deepEqual(stateLines()[0].meta.candidateKinds, ['row']);

  // No meta value may carry a credential, a bearer header or a query string.
  for (const entry of rig.logs) {
    for (const [key, value] of Object.entries(entry.meta)) {
      const text = JSON.stringify(value);
      for (const forbidden of ['token', 'Bearer', '?']) {
        assert.equal(text.includes(forbidden), false, `${forbidden} must not appear in meta.${key}=${text}`);
      }
    }
  }
});

test('a plan that names no kinds logs no candidateKinds key (never a fabricated kind)', () => {
  const rig = logRig({ kinds: null });
  assert.equal(rig.uplink.tick(), 'waiting');
  assert.equal(rig.logs.length, 1);
  assert.equal('candidateKinds' in rig.logs[0].meta, false, 'absent when unavailable, never invented');
  assert.deepEqual(Object.keys(rig.logs[0].meta), ['coordinatorId', 'state']);
});

test('a dial that refuses to start is one warn line, and the state never re-logs unchanged', () => {
  const logs = [];
  const rig = poolUplinkModule.createPoolUplink({
    enabled: true,
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls: ['http://coord.example.test:3456'] }),
    candidateKinds: () => ['loopback'],
    probeReader: () => ({ reachable: false, lan: false }),
    lanReader: () => false, // the no-LAN start rule fires on the very first tick
    logger: { info: (m, meta) => logs.push({ level: 'info', m, meta }), warn: (m, meta) => logs.push({ level: 'warn', m, meta }) },
    dialer: { start: () => { throw new Error('boom'); }, stop: () => {}, isLive: () => false, status: () => [] },
  });
  assert.equal(rig.tick(), 'dial_failed');
  // The attempt is logged even though it throws, on top of the ONE warn state-change line.
  const stateLines = logs.filter((entry) => !entry.m.startsWith('[pool-uplink] dial attempt'));
  const dialLines = logs.filter((entry) => entry.m.startsWith('[pool-uplink] dial attempt'));
  assert.equal(stateLines.length, 1, 'one state line for the failure');
  assert.equal(dialLines.length, 1, 'and exactly one dial-attempt line for the refused start');
  assert.equal(dialLines[0].level, 'info');
  assert.equal(dialLines[0].m, '[pool-uplink] dial attempt url=http://coord.example.test:3456 reason=lan_unknown');
  assert.equal(dialLines[0].meta.reason, 'lan_unknown');
  assert.equal(stateLines[0].level, 'warn');
  assert.equal(stateLines[0].m, '[pool-uplink] dial failed');
  assert.equal(stateLines[0].meta.state, 'dial_failed');
  assert.equal(stateLines[0].meta.lastError, 'boom');
  assert.deepEqual(stateLines[0].meta.candidateKinds, ['loopback']);
});
