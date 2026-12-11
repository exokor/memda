'use strict';

// The reach refusal is KIND-AWARE and never pre-empts peer attribution.
//
//   A live link kind:'pool' (the pool uplink — full machine plane) does NOT refuse the
//          hub bridge for `landing.forward`.
//   A live link kind:'grant' DOES refuse it with `hub_bridge_not_on_reach`.
//   A live row with NO kind is 'grant' (lib/reach-links.js:176) and IS refused (back-compat).
//   The predicate agrees, row for row, with lib/remote-machine-link.js `isReachLink` (:709-716).
//   An attested peer link ({kind:'peer', sessionAttested:true}) is dispatched even when that
//          machine ALSO holds a live kind:'grant' row — peer attribution wins.
//   An UN-attested peer link is still refused when a reach row exists.
//
// What is real here: the dispatcher (lib/hub-bridge.js `handleRequest` + `runLocalOp`), the real
// `isReachLink` predicate, and the reach-link module's `getLinkStore` export. What is faked is STATE
// only: the link, the frame, and the live-link store — through the module-level `getLinkStore` dep,
// injected exactly like the neighbouring hub-bridge tests inject their deps bag.
//
// No server, no port, no db: `handleRequest` is driven directly with a recorded `send`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const box = require('../lib/hub-bridge-box');
const hubBridge = require('../lib/hub-bridge');
const remoteMachineLink = require('../lib/remote-machine-link');
const reachLinksModule = require('../lib/reach-links');

const OP = 'landing.forward';
const MACHINE = 'box-instance-1';
const SESSION = 'box-session-1';

// `landing.forward` is registered in production by lib/landing/forward-op.js; the request only
// has to reach the reach guard, so a tier-'none' stub of that op is enough — it never runs on a
// refused path and returns a marker (not a real forward) on the pool/peer paths.
hubBridge.registerOp(OP, { tier: 'none', run: async () => ({ dispatched: true }) });

/** A fake live-link store: `live(id)` answers the one row the test set for that id (else null). */
function fakeStore(rows = {}) {
  return { live: (id) => rows[id] || null };
}

/** The dispatcher's deps bag: identity, an ownership resolver binding SESSION to MACHINE, and a store. */
function depsFor(rows = {}) {
  return {
    selfIdentity: () => ({ instanceId: 'hub-instance-1', displayName: 'Hub Laptop' }),
    getMirrorSessionMachine: (id) => (id === SESSION ? { machineInstanceId: MACHINE } : null),
    getLinkStore: () => fakeStore(rows),
  };
}

function linkFor(overrides = {}) {
  return { machineInstanceId: MACHINE, kind: 'control', ...overrides };
}

function requestFor(overrides = {}) {
  return { v: hubBridge.BRIDGE_VERSION, rid: 'rid-1', op: OP, callerSessionId: SESSION, args: {}, ...overrides };
}

/** Drive ONE frame through `handleRequest` over a fresh deps bag; returns the sent frame. */
async function dispatch({ rows = {}, link = linkFor() } = {}) {
  hubBridge._resetForTests();
  hubBridge.configure(depsFor(rows));
  const sent = [];
  const body = await hubBridge.handleRequest(link, requestFor(), (f) => sent.push(f));
  assert.equal(sent.length, 1, 'exactly one response frame is sent');
  return body;
}

function errorCode(body) {
  return body && body.error && body.error.code;
}

// ---------------------------------------------------------------------------------------------
// The refusal is kind-aware
// ---------------------------------------------------------------------------------------------

test('a live kind:pool uplink does NOT refuse landing.forward', async () => {
  const body = await dispatch({ rows: { [MACHINE]: { kind: 'pool' } } });
  assert.notEqual(errorCode(body), 'hub_bridge_not_on_reach', 'a pool uplink carries the full machine plane');
  assert.equal(body.ok, true, 'the op is dispatched, not refused');
  assert.deepEqual(body.result, { dispatched: true });
});

test('a live kind:grant link IS refused with hub_bridge_not_on_reach', async () => {
  const body = await dispatch({ rows: { [MACHINE]: { kind: 'grant' } } });
  assert.equal(errorCode(body), 'hub_bridge_not_on_reach');
  // The refusal owns the payload; nothing must touch the code or the message text (forward.js:95 matches on it).
  assert.match(body.error.message, /the hub bridge never rides a reach link/);
});

test('a live row with NO kind is refused (back-compat: an absent kind is grant)', async () => {
  const body = await dispatch({ rows: { [MACHINE]: { egressUrl: 'http://reach.invalid', grantToken: 't' } } });
  assert.equal(errorCode(body), 'hub_bridge_not_on_reach');
});

test('a live row with an explicit null kind is refused too', async () => {
  const body = await dispatch({ rows: { [MACHINE]: { kind: null } } });
  assert.equal(errorCode(body), 'hub_bridge_not_on_reach');
});

// ---------------------------------------------------------------------------------------------
// The predicate agrees with lib/remote-machine-link.js `isReachLink`, row for row
// ---------------------------------------------------------------------------------------------

test('the refusal agrees with isReachLink on every live-row shape', async () => {
  const shapes = [
    { label: 'no live link', rows: {}, machine: MACHINE, reach: false },
    { label: "a live kind:'pool' row", rows: { [MACHINE]: { kind: 'pool' } }, machine: MACHINE, reach: false },
    { label: "a live kind:'grant' row", rows: { [MACHINE]: { kind: 'grant' } }, machine: MACHINE, reach: true },
    { label: 'a live row with an absent kind', rows: { [MACHINE]: { grantToken: 'ctmattach1_a.b' } }, machine: MACHINE, reach: true },
    { label: 'a live row with a null kind', rows: { [MACHINE]: { kind: null } }, machine: MACHINE, reach: true },
    { label: 'an empty machine id', rows: {}, machine: '', reach: false },
  ];
  for (const shape of shapes) {
    const store = fakeStore(shape.rows);
    const restore = patch(reachLinksModule, 'getLinkStore', () => store);
    try {
      // The predicate reads the SAME store as isReachLink, so the two answers are directly comparable.
      hubBridge._resetForTests();
      hubBridge.configure({ ...depsFor(shape.rows), getLinkStore: () => store });
      const link = linkFor({ machineInstanceId: shape.machine });
      const sent = [];
      const body = await hubBridge.handleRequest(link, requestFor(), (f) => sent.push(f));
      const refused = errorCode(body) === 'hub_bridge_not_on_reach';
      assert.equal(refused, shape.reach, `${shape.label}: the dispatcher refuses iff isReachLink says reach`);
      assert.equal(remoteMachineLink.isReachLink(link), shape.reach, `${shape.label}: isReachLink is the reference truth`);
    } finally {
      restore();
      hubBridge._resetForTests();
    }
  }
});

// ---------------------------------------------------------------------------------------------
// The reach refusal never pre-empts peer attribution
// ---------------------------------------------------------------------------------------------

test('an attested peer link is dispatched even beside a live kind:grant row', async () => {
  const body = await dispatch({
    rows: { [MACHINE]: { kind: 'grant' } },
    link: linkFor({ kind: 'peer', sessionAttested: true }),
  });
  assert.notEqual(errorCode(body), 'hub_bridge_not_on_reach', 'signed attribution replaces the reach refusal');
  assert.equal(body.ok, true);
});

test('an UN-attested peer link is still refused when a reach row exists', async () => {
  const body = await dispatch({
    rows: { [MACHINE]: { kind: 'grant' } },
    link: linkFor({ kind: 'peer' }),
  });
  assert.equal(errorCode(body), 'hub_bridge_not_on_reach');
});

test('an un-attested peer link is NOT refused when its machine has no reach row', async () => {
  const body = await dispatch({ rows: {}, link: linkFor({ kind: 'peer' }) });
  assert.notEqual(errorCode(body), 'hub_bridge_not_on_reach');
});

// ---------------------------------------------------------------------------------------------
// The accepted machine names
// are VISIBLE — status() names every alias an agent may pass as `machine=`.
// ---------------------------------------------------------------------------------------------

let savedDataDir;

test.before(() => {
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-kind-'));
});

test.after(() => {
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  box._resetForTests();
});

test('status() members carry relay-label aliases and the coordinator mark', async () => {
  box._resetForTests();
  box.configure({
    selfIdentity: () => ({ instanceId: 'self-1', displayName: 'this-box' }),
    ownRelayOrigins: () => ['https://self.relay.test'],
    localMembers: () => [
      { instanceId: 'origin-box-1', displayName: 'origin-box', peer: { relayOrigins: ['https://origin.relay.test'] } },
      { instanceId: 'plain-box', displayName: 'plain-box' },
    ],
    nameViewOpts: () => ({ coordinatorId: 'origin-box-1', excludeLabels: ['mac'] }),
  });
  const out = await box.status();
  assert.deepEqual(out.members, [
    { instanceId: 'origin-box-1', displayName: 'origin-box', aliases: ['origin'], coordinator: true },
    { instanceId: 'plain-box', displayName: 'plain-box', aliases: [], coordinator: false },
  ], 'a relay-label alias and the coordinator mark are offered; a member with no origin has aliases: []');
  assert.deepEqual(out.self, { instanceId: 'self-1', displayName: 'this-box', aliases: ['self'], coordinator: false });
});

test('the phone alias slug is excluded from the status aliases', async () => {
  box._resetForTests();
  box.configure({
    selfIdentity: () => ({ instanceId: 'self-1', displayName: 'this-box' }),
    ownRelayOrigins: () => [],
    localMembers: () => [
      { instanceId: 'origin-box-1', displayName: 'origin-box', peer: { relayOrigins: ['https://mac.relay.test', 'https://origin.relay.test'] } },
    ],
    nameViewOpts: () => ({ coordinatorId: '', excludeLabels: ['mac'] }),
  });
  const out = await box.status();
  assert.deepEqual(out.members[0].aliases, ['origin'], 'the phone slug `mac` is not offered as an alias');
});

test('relayMembers carry the same view fields', async () => {
  box._resetForTests();
  box.configure({
    selfIdentity: () => ({ instanceId: 'self-1', displayName: 'this-box' }),
    ownRelayOrigins: () => [],
    nameViewOpts: () => ({ coordinatorId: 'relay-mem-1', excludeLabels: [] }),
  });
  box.noteHello({ readyState: 1 }, {
    type: 'hub-bridge-hello', v: 1, hubInstanceId: 'hub-1', hubDisplayName: 'Hub Laptop',
    members: [{ instanceId: 'relay-mem-1', displayName: 'relay-box' }],
  });
  const out = await box.status();
  assert.deepEqual(out.relayMembers, [
    { instanceId: 'relay-mem-1', displayName: 'relay-box', aliases: [], coordinator: true, viaHubInstanceId: 'hub-1' },
  ]);
});

// ---------------------------------------------------------------------------------------------
// helper
// ---------------------------------------------------------------------------------------------

/** Swap one export on `target`, returning a restore fn (the pattern tests/machines-reach.test.js uses). */
function patch(target, name, replacement) {
  const original = target[name];
  target[name] = replacement;
  return () => { target[name] = original; };
}
