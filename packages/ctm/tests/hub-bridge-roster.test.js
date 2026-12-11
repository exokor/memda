'use strict';

// The POOL ROSTER — which machines a hub announces, which of them a box may name with
// `machine=<name>`, and how a registry write reaches the boxes already linked.
//
//   `controlHelloFrame()` carries `members` (this machine's enabled registry rows minus itself,
//          through the one shared `memberRoster` filter); a throwing or non-array read is `[]` — a
//          registry fault costs the box one sentence, it never fails or delays the hello.
//   `status().relayMembers` is the union over CONNECTED hubs, minus self, de-duplicated by
//          instanceId (first hub to name a member keeps it); a hub that closes drops out; every other
//          status() field is unchanged by the new one; a hello's roster is sanitized AT THE DOOR
//          (array of objects, every field String() ≤ 200 chars, ≤ 64 entries, junk skipped).
//   A registry write re-sends exactly ONE hello per open CONTROL link — never on a reach link,
//          a viewer link, a closed link or a socketless one — through lib/registry-change-listeners.js
//          (`onRegistryChanged`, fired by machine-registry.js `noteRegistryChanged`) and lib/hub-bridge-hello-refresh.js.
//
// Named non-hub member routing (moved from hub-bridge-box-named-member.test.js to keep the
// test-reach ceiling) — this file already requires lib/hub-bridge-box.js, so folding the
// `machine`-routing tests in here adds no test file and moves no reach count, unlike a new file.
//
// No server, no port, no db: the hub side is driven with injected deps, the box side with fake
// sockets. The link-events appends every `noteHello` makes go to a per-file temp CTM_DATA_DIR.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hubBridge = require('../lib/hub-bridge');
const box = require('../lib/hub-bridge-box');
const machineRegistry = require('../lib/machine-registry');
const remoteMachineLink = require('../lib/remote-machine-link');
const helloRefresh = require('../lib/hub-bridge-hello-refresh');
const registryChangeListeners = require('../lib/registry-change-listeners');
const reachLinksModule = require('../lib/reach-links');

// The box-side fakes are the SAME ones tests-integration/hub-bridge-box.test.js
// uses, extracted to tests/helpers/hub-bridge-box-fakes.js (FakeHubSocket, makeDeps, tick). The
// `machine`-routing tests below use them too, so nothing here is a file-local copy. `fakes.clock` /
// `fakes.boxTmp` are the injected clock and the per-file temp data dir the shared `makeDeps` closes over.
const fakes = require('./helpers/hub-bridge-box-fakes');
const { FakeHubSocket, makeDeps, tick } = fakes;

const REACH_LINK = 'box-through-a-reach-grant';

let boxTmp = '';
let savedDataDir;

/** `status()` without the field under test — proves the additive field changed nothing else. */
function withoutRelay(status) {
  const { relayMembers, ...rest } = status;
  assert.ok(Array.isArray(relayMembers), 'relayMembers is always an array, never absent');
  return rest;
}

test.before(() => {
  process.env.CTM_HUB_BRIDGE = '1';
  boxTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-roster-'));
  // The DEFAULT deps resolve to the temp dir too, so a bare noteHello() in this file can never
  // append a link-events line to the real data dir. The shared `makeDeps` reads the same dir.
  fakes.boxTmp = boxTmp;
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = boxTmp;
});

test.beforeEach(async () => {
  // The link-events appends are fire-and-forget, so await the chain before cleaning the dir —
  // a write queued by the previous test must land (and be removed) here, never mid-test.
  await box.status();
  fakes.clock = 1_000_000;
  for (const name of fs.readdirSync(boxTmp)) fs.rmSync(path.join(boxTmp, name), { recursive: true, force: true });
});

test.after(() => {
  delete process.env.CTM_HUB_BRIDGE;
  box._resetForTests();
  hubBridge._resetForTests();
  remoteMachineLink._resetForTests();
  registryChangeListeners.onRegistryChanged(null); // refused as a no-op: proves the guard, and leaks nothing
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  fs.rmSync(boxTmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// The hello's roster (hub side)
// ---------------------------------------------------------------------------------------------

test('controlHelloFrame() announces the enabled members minus itself', () => {
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: 'hub-1', displayName: 'Hub Laptop' }),
    localMembers: () => ([
      { instanceId: 'hub-1', displayName: 'Hub Laptop' },
      { instanceId: 'm-box-a', displayName: 'Box A' },
      { instanceId: 'm-retired', displayName: 'Retired', enabled: false },
      { instanceId: 'm-box-c', displayName: 'Box C' },
    ]),
  });

  // The hello also carries this
  // process's incarnation + host boot instant. Process-global, so pin their shape separately.
  const { INCARNATION } = require('../lib/process-incarnation');
  const { incarnation, hostBootAt, ...helloRest } = hubBridge.controlHelloFrame();
  assert.deepEqual(helloRest, {
    type: 'hub-bridge-hello',
    v: 1,
    hubInstanceId: 'hub-1',
    hubDisplayName: 'Hub Laptop',
    members: [
      { instanceId: 'm-box-a', displayName: 'Box A' },
      { instanceId: 'm-box-c', displayName: 'Box C' },
    ],
  }, 'enabled rows minus this machine, in registry order, each reduced to {instanceId, displayName}');
  assert.equal(incarnation, INCARNATION, 'the ONE incarnation this process minted');
  assert.match(incarnation, /^[0-9a-f]{8}$/, '4 random bytes, hex');
  assert.equal(typeof hostBootAt, 'number');
  assert.equal(hostBootAt, Math.floor(hostBootAt / 1000) * 1000, 'whole seconds');
});

test('a faulting or unready registry announces no members and never fails the hello', () => {
  const cases = [
    ['a throwing read', () => { throw new Error('registry_unavailable'); }],
    ['a non-array read', () => ({ machines: [] })],
    ['an empty read', () => []],
    ['a missing dep', undefined],
  ];
  for (const [label, localMembers] of cases) {
    hubBridge._resetForTests();
    hubBridge.configure({
      selfIdentity: () => ({ instanceId: 'hub-2', displayName: 'Hub' }),
      ...(localMembers === undefined ? {} : { localMembers }),
    });
    const frame = hubBridge.controlHelloFrame();
    assert.equal(frame.hubInstanceId, 'hub-2', `${label}: the hello still goes out`);
    assert.deepEqual(frame.members, [], `${label}: members is [], never a missing field`);
  }

  // The shared filter itself: a non-array, a null row and a nameless row are all safe.
  assert.deepEqual(hubBridge.memberRoster(null, 'self'), []);
  assert.deepEqual(hubBridge.memberRoster([null, 'nope', { instanceId: 'self' }, { instanceId: 'm' }], 'self'),
    [{ instanceId: 'm', displayName: '' }]);
});

// ---------------------------------------------------------------------------------------------
// The box's relayMembers
// ---------------------------------------------------------------------------------------------

test('status().relayMembers is the connected hubs\' union, minus self, de-duplicated by instanceId', async () => {
  box._resetForTests();
  box.configure(makeDeps({ selfIdentity: () => ({ instanceId: 'box-self', displayName: 'Box Self' }) }));

  // An OLDER hub: an otherwise identical hello that names no members (additive on the wire).
  const wsA = new FakeHubSocket();
  box.noteHello(wsA, { type: 'hub-bridge-hello', v: 1, hubInstanceId: 'hub-a', hubDisplayName: 'Hub A' });
  const before = await box.status();
  assert.deepEqual(before.relayMembers, [], 'a hub that announces no members contributes none');

  // A re-hello on the SAME socket with a roster — the added shape.
  box.noteHello(wsA, {
    type: 'hub-bridge-hello', v: 1, hubInstanceId: 'hub-a', hubDisplayName: 'Hub A',
    members: [
      { instanceId: 'm-box-a', displayName: 'Box A' },
      { instanceId: 'm-box-b', displayName: 'Box B' },
      { instanceId: 'box-self', displayName: 'This box' },
      { instanceId: 'm-box-a', displayName: 'Box A (duplicate row)' },
    ],
  });
  const afterA = await box.status();
  assert.deepEqual(afterA.relayMembers, [
    { instanceId: 'm-box-a', displayName: 'Box A', aliases: [], coordinator: false, viaHubInstanceId: 'hub-a' },
    { instanceId: 'm-box-b', displayName: 'Box B', aliases: [], coordinator: false, viaHubInstanceId: 'hub-a' },
  ], 'this machine and the duplicate m-box-a row are dropped');
  // Additive — every other field of status() is untouched by the new one (same socket, same hub
  // set, so ONLY relayMembers may differ between the two reads).
  assert.deepEqual(withoutRelay(afterA), withoutRelay(before),
    'the only difference between a members-carrying hello and one without is relayMembers');

  const wsB = new FakeHubSocket();
  box.noteHello(wsB, {
    type: 'hub-bridge-hello', v: 1, hubInstanceId: 'hub-b', hubDisplayName: 'Hub B',
    members: [
      { instanceId: 'm-box-b', displayName: 'Box B (via B)' },
      { instanceId: 'm-box-c', displayName: 'Box C' },
    ],
  });

  const both = await box.status();
  assert.deepEqual(both.relayMembers, [
    { instanceId: 'm-box-a', displayName: 'Box A', aliases: [], coordinator: false, viaHubInstanceId: 'hub-a' },
    { instanceId: 'm-box-b', displayName: 'Box B', aliases: [], coordinator: false, viaHubInstanceId: 'hub-a' },
    { instanceId: 'm-box-c', displayName: 'Box C', aliases: [], coordinator: false, viaHubInstanceId: 'hub-b' },
  ], 'the union over both connected hubs; the duplicate m-box-b row from hub-b is dropped');

  // A closed hub takes its members with it: only the still-connected hub's remain.
  wsB.close();
  assert.deepEqual((await box.status()).relayMembers, [
    { instanceId: 'm-box-a', displayName: 'Box A', aliases: [], coordinator: false, viaHubInstanceId: 'hub-a' },
    { instanceId: 'm-box-b', displayName: 'Box B', aliases: [], coordinator: false, viaHubInstanceId: 'hub-a' },
  ], 'a closed hub stops contributing its announced members');

  wsA.close();
  assert.deepEqual((await box.status()).relayMembers, [], 'no connected hub -> no relay members');
});

test('a hello\'s roster is sanitized at the door (arrays, strings, 64 entries, 200-char fields)', async () => {
  box._resetForTests();
  box.configure(makeDeps({ selfIdentity: () => ({ instanceId: 'box-self', displayName: 'Box Self' }) }));

  const long = 'n'.repeat(400);
  box.noteHello(new FakeHubSocket(), {
    type: 'hub-bridge-hello', v: 1, hubInstanceId: 'hub-junk', hubDisplayName: 'Hub Junk',
    members: [
      'not-an-object',
      null,
      { instanceId: '', displayName: '' },
      { instanceId: 42, displayName: { toString: () => 'object-name' } },
      { instanceId: long, displayName: long },
      ...Array.from({ length: 70 }, (_, i) => ({ instanceId: `m-${i}`, displayName: `Member ${i}` })),
    ],
  });
  const status = await box.status();
  assert.equal(status.relayMembers.length, 64, 'at most 64 members are stored from one hello');
  assert.equal(status.relayMembers[0].instanceId, '42', 'every field is a String()');
  assert.equal(status.relayMembers[0].displayName, 'object-name');
  assert.equal(status.relayMembers[1].instanceId.length, 200, 'a field is clipped to 200 chars');
  assert.equal(status.relayMembers[1].displayName.length, 200);
  assert.equal(status.relayMembers[1].displayName, 'n'.repeat(200));
  assert.ok(status.relayMembers.every((member) => typeof member.instanceId === 'string'
    && typeof member.displayName === 'string' && typeof member.viaHubInstanceId === 'string'));

  // A frame whose `members` is not an array at all stores nothing (never a half-parsed roster).
  for (const members of ['nope', 7, { instanceId: 'm' }, null]) {
    box._resetForTests();
    box.configure(makeDeps({ selfIdentity: () => ({ instanceId: 'box-self', displayName: 'Box Self' }) }));
    box.noteHello(new FakeHubSocket(), { type: 'hub-bridge-hello', v: 1, hubInstanceId: 'hub-x', hubDisplayName: 'X', members });
    assert.deepEqual((await box.status()).relayMembers, [], `members=${JSON.stringify(members)} stores none`);
  }
});

// ---------------------------------------------------------------------------------------------
// A registry write re-hellos every open CONTROL link
// ---------------------------------------------------------------------------------------------

test('a registry write re-sends one hello per open CONTROL link, never on a reach/viewer link', () => {
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: 'hub-relink', displayName: 'Hub Laptop' }),
    localMembers: () => ([{ instanceId: 'm-box-a', displayName: 'Box A' }]),
  });

  const sends = [];
  const fakeLink = (machineInstanceId, extra = {}) => ({
    machineInstanceId,
    kind: 'control',
    ready: true,
    closed: false,
    socket: { send: (raw) => sends.push({ machineInstanceId, frame: JSON.parse(raw) }) },
    ...extra,
  });
  const controlA = fakeLink('box-a');
  const controlB = fakeLink('box-b');
  const viewer = fakeLink('box-viewer', { kind: 'viewer' });
  const closed = fakeLink('box-closed', { closed: true });
  const socketless = { machineInstanceId: 'box-socketless', kind: 'control', ready: true, closed: false };
  const reach = fakeLink(REACH_LINK);
  const links = [controlA, viewer, closed, socketless, reach, controlB];

  const original = reachLinksModule.getLinkStore;
  reachLinksModule.getLinkStore = () => ({
    list: () => [],
    live: (instanceId) => (String(instanceId || '') === REACH_LINK
      ? { egressUrl: 'http://box:1/api/reach', grantToken: 'tok', linkId: 'reach-1' }
      : null),
  });
  // The io lib/remote-machine-link.js hands in: its own send, report and reach check, and its link list.
  const io = {
    send: (link, frame) => link.socket.send(JSON.stringify(frame)),
    report: () => {},
    isReach: (link) => Boolean(reachLinksModule.getLinkStore().live(link.machineInstanceId)),
    links: () => links,
  };
  try {
    // The seam: exactly the two open CONTROL links get a frame.
    assert.equal(helloRefresh.refreshHellos(links, io), 2,
      'one hello per open control link; viewer, closed, socketless and reach links are skipped');
    assert.deepEqual(sends.map((entry) => entry.machineInstanceId), ['box-a', 'box-b']);
    // The re-hello carries the same two process-global fields as the first hello.
    const { incarnation: relinkInc, hostBootAt: relinkBoot, ...relinkRest } = sends[0].frame;
    assert.deepEqual(relinkRest, {
      type: 'hub-bridge-hello',
      v: 1,
      hubInstanceId: 'hub-relink',
      hubDisplayName: 'Hub Laptop',
      members: [{ instanceId: 'm-box-a', displayName: 'Box A' }],
    }, 'the re-hello is the same frame the first hello sends');
    assert.match(relinkInc, /^[0-9a-f]{8}$/, 'the re-hello names this process too');
    assert.equal(typeof relinkBoot, 'number');
    assert.equal(relinkBoot, Math.floor(relinkBoot / 1000) * 1000, 'whole seconds');

    // The wiring: the REGISTRY WRITE is what drives the re-hello (lib/machine-registry.js), once per
    // write, and it stops for good when the subscription is dropped.
    sends.length = 0;
    const unsubscribe = registryChangeListeners.onRegistryChanged(() => { helloRefresh.refreshHellos(links, io); });
    machineRegistry.noteRegistryChanged();
    assert.equal(sends.length, 2, 'one registry write -> one hello per open control link');
    unsubscribe();
    unsubscribe(); // idempotent: a double teardown never throws
    machineRegistry.noteRegistryChanged();
    assert.equal(sends.length, 2, 'an unsubscribed listener is not called again');

    // A listener that throws is REPORTED, never propagated into the registry write that called it.
    const off = registryChangeListeners.onRegistryChanged(() => { throw new Error('listener_boom'); });
    assert.doesNotThrow(() => machineRegistry.noteRegistryChanged(), 'a bad subscriber cannot fail a write');
    off();

    // The production wiring: the FIRST control hello arms ONE registry subscription (never a second),
    // and _resetForTests drops it.
    sends.length = 0;
    helloRefresh.onControlHello(controlA, io);
    helloRefresh.onControlHello(controlB, io);
    assert.equal(sends.length, 2, 'each control link gets its own first hello');
    sends.length = 0;
    machineRegistry.noteRegistryChanged();
    assert.equal(sends.length, 2, 'one subscription, however many control links said hello');
    helloRefresh._resetForTests();
    machineRegistry.noteRegistryChanged();
    assert.equal(sends.length, 2, 'reset drops the subscription');
  } finally {
    helloRefresh._resetForTests();
    reachLinksModule.getLinkStore = original;
  }
});

// =============================================================================================
// Named non-hub member routing (moved from hub-bridge-box-named-member.test.js to keep the
// test-reach ceiling). A `machine` naming a NON-HUB pool member resolves through the hub whose
// hello ROSTER lists it, even with two hubs connected — the creator/one-hub `hub_ambiguous` rule is
// for the no-machine case only. The box tries the first candidate and fails over ONLY on a
// PRE-EXECUTION refusal (`machine_unknown` / `relay_unsupported`); every other answer is final (the
// command may have run), and a genuinely ambiguous display name refuses with nothing sent.
// =============================================================================================

/** Two connected hubs, each with an explicit hello roster, in a fresh box (a, then b). */
function twoRosterHubs(rosterA, rosterB) {
  const a = new FakeHubSocket();
  const b = new FakeHubSocket();
  box.noteHello(a, { hubInstanceId: 'hub-a', hubDisplayName: 'Hub A', members: rosterA });
  box.noteHello(b, { hubInstanceId: 'hub-b', hubDisplayName: 'Hub B', members: rosterB });
  return { a, b };
}

test('a named non-hub member relays through the ONE hub whose roster lists it (by id, then by name)', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const { a, b } = twoRosterHubs(
    [{ instanceId: 'm-other', displayName: 'Other' }],
    [{ instanceId: 'm-box-b', displayName: 'Box B' }],
  );

  // By instance id.
  const byId = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'm-box-b' });
  await tick();
  assert.equal(b.sent.length, 1, 'hub B (the roster match) carries the relay');
  assert.equal(a.sent.length, 0, 'hub A got nothing');
  assert.equal(b.sent[0].op, 'relay.exec');
  assert.deepEqual(b.sent[0].args, { target: 'm-box-b', args: { command: 'hostname' } });
  box.noteResponse({ rid: b.sent[0].rid, ok: true, result: { stdout: 'box-b\n' } });
  assert.equal((await byId).ok, true);

  // By display name (case-insensitive).
  const byName = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'uname -a' }, machine: 'box b' });
  await tick();
  assert.equal(b.sent.length, 2, 'the name picked hub B too');
  assert.equal(a.sent.length, 0, 'and still not hub A');
  // The box canonicalizes the alias to its instance id BEFORE any lane runs, so the relay frame
  // carries the ID, not the caller's spelling — the hub resolves the same name to the same id.
  assert.deepEqual(b.sent[1].args, { target: 'm-box-b', args: { command: 'uname -a' } });
  box.noteResponse({ rid: b.sent[1].rid, ok: true, result: {} });
  assert.equal((await byName).ok, true);
  assert.equal(box.pendingCount(), 0);
});

test('several hubs listing the SAME member send ONE frame on the deterministic first hub', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const { a, b } = twoRosterHubs(
    [{ instanceId: 'm-box-b', displayName: 'Box B' }],
    [{ instanceId: 'm-box-b', displayName: 'Box B' }],
  );

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'm-box-b' });
  await tick();
  assert.equal(a.sent.length, 1, 'the deterministic first hub carries the one frame');
  assert.equal(b.sent.length, 0, 'the other hub is not dialled');
  assert.equal(a.sent[0].op, 'relay.exec');
  box.noteResponse({ rid: a.sent[0].rid, ok: true, result: { stdout: 'a\n' } });
  const result = await pending;
  assert.equal(result.ok, true, 'several hubs naming ONE machine is not ambiguous');
  assert.equal(result.result.stdout, 'a\n');
});

test('the recorded creator hub is tried FIRST (roster match or not)', async () => {
  box._resetForTests();
  box.configure(makeDeps({ sessionHubRecord: async () => ({ hubPeerId: 'hub-b' }) }));
  const { a, b } = twoRosterHubs(
    [{ instanceId: 'm-box-b', displayName: 'Box B' }],
    [{ instanceId: 'm-box-b', displayName: 'Box B' }],
  );

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'm-box-b' });
  await tick();
  assert.equal(b.sent.length, 1, 'the creator hub (hub-b) is first despite hub-a sorting earlier');
  assert.equal(a.sent.length, 0);
  box.noteResponse({ rid: b.sent[0].rid, ok: true, result: {} });
  assert.equal((await pending).ok, true);
});

test('a hub answering machine_unknown fails over; the NEXT hub\'s ok is the answer', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const { a, b } = twoRosterHubs([], []);

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'm-box-b' });
  await tick();
  assert.equal(a.sent.length, 1, 'hub A is tried first');
  assert.equal(b.sent.length, 0, 'and hub B is not dialled before A answers');
  box.noteResponse({ rid: a.sent[0].rid, ok: false, error: { code: 'machine_unknown', message: "no pool member matches 'm-box-b'" } });
  await tick();
  assert.equal(b.sent.length, 1, 'hub B is tried after the PRE-EXECUTION refusal');
  assert.equal(b.sent[0].op, 'relay.exec');
  box.noteResponse({ rid: b.sent[0].rid, ok: true, result: { stdout: 'ok\n' } });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.result.stdout, 'ok\n');
  assert.equal(a.sent.length, 1, 'hub A got exactly one frame');
  assert.equal(box.pendingCount(), 0);
});

test('relay_unsupported (an old hub) is also pre-execution — the next hub is tried', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const { a, b } = twoRosterHubs([], []);

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'm-box-b' });
  await tick();
  assert.equal(a.sent.length, 1);
  box.noteResponse({ rid: a.sent[0].rid, ok: false, error: { code: 'op_unknown', message: "unknown op 'relay.exec'" } });
  await tick();
  assert.equal(b.sent.length, 1, 'the old hub\'s op_unknown (relay_unsupported) failed over to hub B');
  box.noteResponse({ rid: b.sent[0].rid, ok: true, result: {} });
  assert.equal((await pending).ok, true);
});

test('any NON-pre-execution answer is FINAL — no second frame', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const { a, b } = twoRosterHubs([], []);

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'm-box-b' });
  await tick();
  assert.equal(a.sent.length, 1);
  box.noteResponse({ rid: a.sent[0].rid, ok: false, error: { code: 'hub_grant_required', message: 'exec is not granted' } });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_grant_required');
  assert.equal(b.sent.length, 0, 'the command may have run — never replayed on another hub');
  assert.equal(box.pendingCount(), 0);
});

test('a DEADLINE on the first hub is final too — the next hub is never dialled', async () => {
  box._resetForTests();
  const deps = makeDeps();
  box.configure(deps);
  const { a, b } = twoRosterHubs([], []);

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'm-box-b', deadlineMs: 7000 });
  await tick();
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0].deadlineMs, 7000, 'the first attempt gets the whole budget');
  assert.deepEqual(deps.delays(), [7000]);
  assert.equal(deps.fireNext(), true, 'the box-side deadline fires');
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.equal(result.error.message, 'deadline');
  assert.equal(b.sent.length, 0, 'a deadline after the frame was sent is final');
  assert.equal(box.pendingCount(), 0);
});

test('a display name naming TWO different members across hubs is hub_ambiguous — nothing sent', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const { a, b } = twoRosterHubs(
    [{ instanceId: 'twin-1', displayName: 'Twin' }],
    [{ instanceId: 'twin-2', displayName: 'Twin' }],
  );

  const result = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'Twin' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'machine_ambiguous');
  // The box canonicalizes over the whole visible name space (both hub rosters) BEFORE relaying, so
  // the shared bare name is refused here. Both rows share the label, so the message
  // lists that label with its liveness — never the two instance ids, which stay in the refusal's data.
  assert.match(result.error.message, /'Twin' matches 2 pool members: Twin \(live\), Twin \(live\); name one by its label/);
  assert.equal(a.sent.length, 0, 'nothing is sent for an ambiguous name');
  assert.equal(b.sent.length, 0, 'nothing is sent for an ambiguous name');
  assert.equal(box.pendingCount(), 0);
});

test('every hub answering machine_unknown -> machine_unknown naming every hub tried', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const { a, b } = twoRosterHubs([], []);

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'm-ghost' });
  await tick();
  assert.equal(a.sent.length, 1);
  box.noteResponse({ rid: a.sent[0].rid, ok: false, error: { code: 'machine_unknown', message: "no pool member matches 'm-ghost'" } });
  await tick();
  assert.equal(b.sent.length, 1);
  box.noteResponse({ rid: b.sent[0].rid, ok: false, error: { code: 'machine_unknown', message: "no pool member matches 'm-ghost'" } });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'machine_unknown');
  assert.match(result.error.message, /^no connected hub has pool member 'm-ghost' \(tried: Hub A, Hub B\)$/);
  assert.equal(box.pendingCount(), 0);
});

test('one connected hub keeps today\'s relay frame AND its own refusal, verbatim', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'm-nope' });
  await tick();
  assert.equal(ws.sent.length, 1, 'the one hub carries the relay, exactly as before');
  assert.equal(ws.sent[0].op, 'relay.exec');
  assert.deepEqual(ws.sent[0].args, { target: 'm-nope', args: { command: 'hostname' } });
  box.noteResponse({ rid: ws.sent[0].rid, ok: false, error: { code: 'machine_unknown', message: "no pool member matches 'm-nope' (members: x)" } });
  const result = await pending;
  assert.equal(result.error.code, 'machine_unknown');
  assert.equal(result.error.message, "no pool member matches 'm-nope' (members: x)", 'a single candidate is never reworded');
});
