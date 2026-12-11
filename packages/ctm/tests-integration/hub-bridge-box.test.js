'use strict';

// The box side of the box -> hub request lane.
//
//   A closed hub socket (or a link close) settles the call with `hub_unreachable`, and the
//          box spawns NO local process as a fallback — asserted with a child_process.spawn spy.
//   Exactly one connected hub -> that hub; zero -> hub_unreachable; more than one ->
//          hub_ambiguous.
//   The deadline resolves `hub_unreachable` ('deadline'), clamped to <= 122000 (exec 120 s + 2 s grace).
//   A late response after the deadline is dropped silently.
//   CTM_HUB_BRIDGE=0 -> hub_bridge_disabled.
//   status(): role/hubs/poolMembers unchanged, plus `self` and (only with a session id) `session`.
//   No `machine` -> the session's recorded CREATOR hub; a record whose hub is not connected is
//          `hub_unreachable` (never another hub); no record -> today's rule.
//   A hub hello latches ONE `caffeinate -s -w <pid>` (lib/box-keep-awake.js) — never on
//          linux / a non-primary install / CTM_BOX_KEEP_AWAKE=0, and never in a test process.
//
// No server, no port: a fake hub socket records what the box sends and lets the test drive replies.

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const box = require('../lib/hub-bridge-box');
const boxKeepAwake = require('../lib/box-keep-awake');
// The closed owner-run set, read from the SOURCE (never hard-coded) so a later op is covered.
const { RELAYABLE_OPS, MACHINE_SCOPED_RELAY_OPS } = require('../lib/hub-bridge');
const hubBridgeApi = require('../lib/api/hub-bridge');
const bundleStore = require('../lib/agent-bundle/store');
const { isPrimaryInstance } = require('../lib/ctm-boot-lifecycle');

// The default (test-runner) keep-awake state — `isPrimaryInstance()` is false under
// NODE_TEST_CONTEXT, so a plain `box.status()` in this file never holds an assertion.
const NO_KEEP_AWAKE = { held: false, pid: null, spawnCount: 0 };

// (file-size split): the shared fakes now live in tests/helpers/hub-bridge-box-fakes.js, so
// the hub-bridge-box-named-member suite can use the same ones. `fakes.clock` / `fakes.boxTmp` are
// the injected clock and the per-file temp data dir the shared `makeDeps` closes over.
const fakes = require('../tests/helpers/hub-bridge-box-fakes');
const { FakeHubSocket, makeDeps, tick } = fakes;
let savedDataDir;

/** Drive the REAL status route with a fake res and a parsed URL — no server, no port. */
async function getStatus(pathWithQuery) {
  const out = { status: 0, body: null, text: '' };
  const res = {
    writeHead: (code) => { out.status = code; },
    end: (text) => { out.text = text; out.body = JSON.parse(text); },
  };
  await hubBridgeApi.handleStatus({ method: 'GET' }, res, new URL(`http://localhost${pathWithQuery}`));
  return out;
}

test.before(() => {
  process.env.CTM_HUB_BRIDGE = '1';
  fakes.boxTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-box-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  // The DEFAULT deps (no configure()) must resolve to the temp dir too, so a test that only
  // calls noteHello() cannot append to the real ~/.memda/data.
  process.env.CTM_DATA_DIR = fakes.boxTmp;
});

test.beforeEach(async () => {
  // The link-events appends are fire-and-forget, so await the chain before cleaning the dir —
  // a write queued by the previous test must land (and be removed) here, never mid-test.
  await box.status();
  fakes.clock = 1_000_000;
  for (const name of fs.readdirSync(fakes.boxTmp)) fs.rmSync(path.join(fakes.boxTmp, name), { recursive: true, force: true });
});

test.afterEach(() => {
  // Back to the default (real) keep-awake deps after every test, so a test that injected a
  // fake spawn can never leak its child/state into the next one.
  boxKeepAwake.configure();
});

test.after(() => {
  delete process.env.CTM_HUB_BRIDGE;
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  if (fakes.boxTmp) fs.rmSync(fakes.boxTmp, { recursive: true, force: true });
  box._resetForTests();
});

test('status: role is box while a hub socket is registered, none otherwise, and the entry drops on close', async () => {
  box._resetForTests();
  box.configure(makeDeps({ selfIdentity: () => ({ instanceId: 'box-1', displayName: 'Box A' }) }));
  // `poolMembers` is the count of OTHER pool members; unconfigured -> 0. It is still
  // REPORTED (Memda's status reader shows it) but it gates NOTHING — the `hub_*` tools are listed
  // from a session's creator-hub record or `role`, never this count (see the poolMemberCount dep in
  // lib/hub-bridge-box.js). No `?session=` -> the body carries no `session` key at all.
  // status() `self` now carries its relay-label aliases and coordinator mark.
  const self = { instanceId: 'box-1', displayName: 'Box A', aliases: [], coordinator: false };
  // No hub link and no refusal yet -> the measurement is all zeros.
  const noLinkEvents = { up: 0, down: 0, downMs: 0 };
  assert.deepEqual(await box.status(), {
    role: 'none', hubs: [], poolMembers: 0, self, members: [], relayMembers: [], keepAwake: NO_KEEP_AWAKE,
    linkEvents24h: noLinkEvents, noLinkRefusals24h: 0,
  });

  const ws = new FakeHubSocket();
  box.noteHello(ws, { type: 'hub-bridge-hello', v: 1, hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
  assert.deepEqual(await box.status(), {
    role: 'box',
    hubs: [{ hubInstanceId: 'hub-1', hubDisplayName: 'Hub One', connected: true }],
    poolMembers: 0,
    self,
    members: [],
    // Additive — a hello that named no members (this frame predates the field)
    // contributes none.
    relayMembers: [],
    keepAwake: NO_KEEP_AWAKE,
    // The hello wrote exactly one `up` (and no interval has closed yet).
    linkEvents24h: { up: 1, down: 0, downMs: 0 },
    noLinkRefusals24h: 0,
  });

  ws.close();
  assert.deepEqual(await box.status(), {
    role: 'none', hubs: [], poolMembers: 0, self, members: [], relayMembers: [], keepAwake: NO_KEEP_AWAKE,
    // The close wrote `down`; the injected clock has not moved, so the open interval is 0 ms.
    linkEvents24h: { up: 1, down: 1, downMs: 0 },
    noLinkRefusals24h: 0,
  }, 'a closed socket is dropped from the registry');
});

test('GET /api/hub-bridge/status adds self, and ?session= resolves the creator hub (never a 4xx)', async () => {
  box._resetForTests();
  const records = { 'sess-live': { hubPeerId: 'hub-1' }, 'sess-gone': { hubPeerId: 'hub-3' } };
  box.configure(makeDeps({
    selfIdentity: () => ({ instanceId: 'box-9', displayName: 'Box A' }),
    sessionHubRecord: async (id) => records[id] || null,
  }));
  hubBridgeApi.configure({ status: (opts) => box.status(opts), isChromeHost: () => false }); // pin chromeHost (unset = live host role)
  box.noteHello(new FakeHubSocket(), { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
  const hubs = [{ hubInstanceId: 'hub-1', hubDisplayName: 'Hub One', connected: true }];
  // status() `self` carries its relay-label aliases and coordinator mark.
  const self = { instanceId: 'box-9', displayName: 'Box A', aliases: [], coordinator: false };

  // No `?session=` -> NO `session` key (a reader tells "no question" from "no record" by presence).
  const plain = await getStatus('/api/hub-bridge/status');
  assert.equal(plain.status, 200);
  assert.deepEqual(plain.body, {
    role: 'box', hubs, poolMembers: 0, self, members: [], relayMembers: [], keepAwake: NO_KEEP_AWAKE,
    // The one noteHello above wrote one `up`; the route carries the measurement through.
    linkEvents24h: { up: 1, down: 0, downMs: 0 },
    noLinkRefusals24h: 0,
    chromeHost: false,
  });
  assert.ok(!Object.prototype.hasOwnProperty.call(plain.body, 'session'), 'no query -> no session key');

  // A recorded session whose hub is connected -> connected, named from the hello.
  const live = await getStatus('/api/hub-bridge/status?session=sess-live');
  assert.equal(live.status, 200);
  assert.deepEqual(live.body.session, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One', connected: true });

  // A recorded session whose hub is NOT connected -> connected:false, named by the raw peer id.
  const gone = await getStatus('/api/hub-bridge/status?session=sess-gone');
  assert.equal(gone.status, 200);
  assert.deepEqual(gone.body.session, { hubInstanceId: 'hub-3', hubDisplayName: 'hub-3', connected: false });

  // No record / a junk id -> session:null with HTTP 200, never a 4xx.
  for (const id of ['unrecorded', '../etc/passwd', 'not a session id']) {
    const none = await getStatus(`/api/hub-bridge/status?session=${encodeURIComponent(id)}`);
    assert.equal(none.status, 200, `session=${id} must not 4xx`);
    assert.equal(none.body.session, null);
  }
  // A blank value is "no question", not "no record" -> the key is absent.
  const blank = await getStatus('/api/hub-bridge/status?session=');
  assert.equal(blank.status, 200);
  assert.ok(!Object.prototype.hasOwnProperty.call(blank.body, 'session'), 'a blank session value asks nothing');

  // A lookup that faults is null too, and the rest of the body still lands.
  box.configure(makeDeps({
    selfIdentity: () => ({ instanceId: 'box-9', displayName: 'Box A' }),
    sessionHubRecord: async () => { throw new Error('record boom'); },
  }));
  const faulted = await getStatus('/api/hub-bridge/status?session=sess-live');
  assert.equal(faulted.status, 200);
  assert.equal(faulted.body.session, null);
  assert.deepEqual(faulted.body.self, self);
});

test('a hello\'s members reach /api/hub-bridge/status as relayMembers, minus self', async () => {
  box._resetForTests();
  box.configure(makeDeps({ selfIdentity: () => ({ instanceId: 'box-9', displayName: 'Box A' }) }));
  hubBridgeApi.configure({ status: (opts) => box.status(opts) });
  box.noteHello(new FakeHubSocket(), {
    type: 'hub-bridge-hello', v: 1, hubInstanceId: 'hub-1', hubDisplayName: 'Hub One',
    members: [
      { instanceId: 'm-laptop-a', displayName: 'Laptop A' },
      { instanceId: 'box-9', displayName: 'Box A (self)' },
    ],
  });
  const out = await getStatus('/api/hub-bridge/status');
  assert.equal(out.status, 200);
  // The routing half a box session's Memda block reads: the members it may name with machine=.
  // `members` above keeps its own meaning (this machine's own registry rows) — the two never merge.
  assert.deepEqual(out.body.relayMembers, [
    // Each relay member carries the name view plus the hub it came through.
    { instanceId: 'm-laptop-a', displayName: 'Laptop A', aliases: [], coordinator: false, viaHubInstanceId: 'hub-1' },
  ], 'the announced members reach the status body, minus this machine itself');
  assert.deepEqual(out.body.members, []);
});

test('an invalid session id is session:null through the REAL store (ID_RE), never a throw', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-status-'));
  try {
    box._resetForTests();
    // The server.js wiring: the box dep is `store.sessionHubRecord(getDataDir(), id)`.
    box.configure(makeDeps({
      sessionHubRecord: (id) => bundleStore.sessionHubRecord(tmpRoot, id),
    }));
    hubBridgeApi.configure({ status: (opts) => box.status(opts) });
    assert.equal(await bundleStore.sessionHubRecord(tmpRoot, '../../etc/passwd'), null, 'a non-id is not a record');
    assert.equal((await getStatus('/api/hub-bridge/status?session=../../etc/passwd')).body.session, null);
    assert.equal((await getStatus('/api/hub-bridge/status?session=unrecorded-session')).body.session, null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('hub choice: zero hubs -> hub_unreachable; more than one -> hub_ambiguous', async () => {
  box._resetForTests();
  box.configure(makeDeps());

  const none = await box.call({ callerSessionId: 's', op: 'ping' });
  assert.equal(none.ok, false);
  assert.equal(none.error.code, 'hub_unreachable');

  box.noteHello(new FakeHubSocket(), { hubInstanceId: 'hub-1' });
  box.noteHello(new FakeHubSocket(), { hubInstanceId: 'hub-2' });
  const ambiguous = await box.call({ callerSessionId: 's', op: 'ping' });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, 'hub_ambiguous');
});

test('machine target: by instance id, by name (case-insensitive), and a no-match names the connected hubs', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const one = new FakeHubSocket();
  const two = new FakeHubSocket();
  box.noteHello(one, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });
  box.noteHello(two, { hubInstanceId: 'hub-2', hubDisplayName: 'Laptop' });
  assert.deepEqual(box.listHubs().map((hub) => hub.hubInstanceId), ['hub-1', 'hub-2']);

  // By instance id: the frame goes out on THAT hub's socket, and only that one.
  const byId = box.call({ callerSessionId: 's', op: 'ping', machine: 'hub-2' });
  assert.equal(two.sent.length, 1, 'the named hub got the request');
  assert.equal(one.sent.length, 0, 'the other hub got nothing');
  box.noteResponse({ rid: two.sent[0].rid, ok: true, result: { hubInstanceId: 'hub-2' } });
  assert.equal((await byId).result.hubInstanceId, 'hub-2');

  // By display name, case-insensitively (and with surrounding whitespace).
  const byName = box.call({ callerSessionId: 's', op: 'ping', machine: '  box a ' });
  assert.equal(one.sent.length, 1, 'the name picked hub-1');
  assert.equal(two.sent.length, 1, 'and not hub-2');
  box.noteResponse({ rid: one.sent[0].rid, ok: true, result: {} });
  assert.equal((await byName).ok, true);

  // A name nothing matches: hub_unreachable, and the message names what IS connected.
  const missed = await box.call({ callerSessionId: 's', op: 'ping', machine: 'nope' });
  assert.equal(missed.ok, false);
  assert.equal(missed.error.code, 'hub_unreachable');
  assert.match(missed.error.message, /hub-1 \(Box A\)/);
  assert.match(missed.error.message, /hub-2 \(Laptop\)/);
  assert.equal(one.sent.length, 1, 'nothing was sent for the failed match');
});

// =============================================================================================
// `machine` may name
// ANY pool member. A name that is a connected hub is today's frame, byte for byte; any other
// name on a RELAYABLE op is sent to the creator hub as `relay.<op>` with `{ target, args }`;
// a non-relayable op keeps today's refusal; a hub without relay support answers `op_unknown`, mapped
// to `relay_unsupported`; and the creator-hub-not-connected rule is shared with the
// no-machine branch.
// =============================================================================================

test('machine naming a CONNECTED hub sends today\'s frame, byte for byte', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'hub-1', deadlineMs: 5000 });
  assert.equal(ws.sent.length, 1, 'the frame goes out unchanged for a hub match');
  assert.deepEqual(ws.sent[0], {
    type: 'hub-bridge-request',
    v: 1,
    rid: 'rid-1',
    callerSessionId: 'sess-1',
    op: 'exec',
    args: { command: 'hostname' },
    deadlineMs: 5000,
  });
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: {} });
  assert.equal((await pending).ok, true);
});

test('machine naming a non-hub relays through the hub as relay.<op> with { target, args }', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'Laptop A' });
  await tick();
  assert.equal(ws.sent.length, 1, 'the one connected hub carries the relay');
  assert.equal(ws.sent[0].op, 'relay.exec');
  assert.deepEqual(ws.sent[0].args, { target: 'Laptop A', args: { command: 'hostname' } });
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { stdout: 'lap-b\n' } });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.result.stdout, 'lap-b\n');
});

test('machine naming a non-hub with a non-relayable op refuses exactly as today', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });

  const result = await box.call({
    callerSessionId: 'sess-1',
    op: 'mcp.call',
    args: { server: 'playwright', tool: 'browser_navigate' },
    machine: 'Laptop A',
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.equal(result.error.message, "no connected hub matches machine 'Laptop A' (connected hubs: hub-1 (Box A))");
  assert.equal(ws.sent.length, 0, 'nothing was sent for a non-relayable op');
  assert.equal(box.pendingCount(), 0);
});

test('op_unknown on a relay.* op maps to relay_unsupported; other replies pass through', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });

  const relayed = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'Laptop A' });
  await tick();
  box.noteResponse({ rid: ws.sent[0].rid, ok: false, error: { code: 'op_unknown', message: "unknown op 'relay.exec'" } });
  const result = await relayed;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'relay_unsupported');
  assert.equal(result.error.message, "hub Box A does not support relaying to 'Laptop A'; update its CTM");

  // A non-relay call whose hub answers op_unknown is NOT rewritten — the mapping is relay-only.
  const direct = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'hub-1' });
  box.noteResponse({ rid: ws.sent[1].rid, ok: false, error: { code: 'op_unknown', message: "unknown op 'exec'" } });
  const plain = await direct;
  assert.equal(plain.error.code, 'op_unknown');
});

test('a disconnected creator-hub record refuses a relay target with the shared message', async () => {
  box._resetForTests();
  box.configure(makeDeps({ sessionHubRecord: async () => ({ hubPeerId: 'hub-3' }) }));
  const one = new FakeHubSocket();
  const two = new FakeHubSocket();
  box.noteHello(one, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });
  box.noteHello(two, { hubInstanceId: 'hub-2', hubDisplayName: 'Laptop' });

  const result = await box.call({ callerSessionId: 'sess-3', op: 'exec', args: { command: 'hostname' }, machine: 'Laptop A' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.match(result.error.message, /^creator hub 'hub-3' is not connected \(connected hubs: /);
  assert.match(result.error.message, /hub-1 \(Box A\)/);
  assert.equal(one.sent.length, 0, 'never another hub');
  assert.equal(two.sent.length, 0, 'never another hub');
  assert.equal(box.pendingCount(), 0, 'no pending row was minted for a refused relay');
});

// =============================================================================================
// The PROVEN lane first. A `machine` naming a non-hub member on a box that holds a CONFIGURED population
// is RELAYED whenever a hub is connected and the op is relayable — the on-demand path is never
// consulted. Where the relay cannot carry the call, a pre-wire demand refusal is remembered and
// named on the refusal that follows; a post-wire answer is final and nothing else is sent.
// =============================================================================================

test('a configured population WITH a connected hub relays the named member — demand is never consulted', async () => {
  box._resetForTests();
  let demandCalls = 0;
  let resolveCalls = 0;
  // Both on-demand seams are wired and would ANSWER if they were consulted: only the routing order
  // can hold them at zero calls.
  box.configure(makeDeps({
    demand: async () => { demandCalls += 1; return { ok: true, result: { via: 'on-demand' } }; },
    resolveDemandTarget: async () => { resolveCalls += 1; return { ok: true, targetInstanceId: 'lap-b-1' }; },
  }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'Laptop A' });
  await tick();
  assert.equal(ws.sent.length, 1, 'exactly one frame — the one relay');
  assert.equal(ws.sent[0].op, 'relay.exec');
  assert.deepEqual(ws.sent[0].args, { target: 'Laptop A', args: { command: 'hostname' } });
  assert.equal(demandCalls, 0, 'the on-demand path was never consulted');
  assert.equal(resolveCalls, 0, 'the name was never resolved for the demand lane');
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { stdout: 'lap-b\n' } });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.result.stdout, 'lap-b\n');
  assert.equal((await box.status()).noLinkRefusals24h, 0, 'a relayed call is not a no-link refusal');
});

test('zero hubs + a PRE-WIRE demand refusal -> the no-link refusal names the demand cause, counted once', async () => {
  box._resetForTests();
  box.configure(makeDeps({
    // The name resolves FIRST (here to the exact id the demand lane serves); the demand path below
    // is what this test is about, so it is reached with the canonical id exactly as before.
    canonicalTarget: () => ({ ok: true, instanceId: 'lap-b-1', via: 'display' }),
    demand: async () => ({ ok: false, error: { code: 'target_unavailable', message: "no pool credential for 'lap-b-1'" } }),
    resolveDemandTarget: async () => ({ ok: true, targetInstanceId: 'lap-b-1' }),
  }));

  const result = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'Laptop A' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable', 'the refusal is today\'s no-link refusal');
  assert.match(result.error.message, /^no hub control link \(on-demand lane: target_unavailable: /);
  assert.equal(result.error.demand.code, 'target_unavailable');
  assert.equal(result.error.demand.message, "no pool credential for 'lap-b-1'");
  assert.equal(box.pendingCount(), 0);
  assert.equal((await box.status()).noLinkRefusals24h, 1, 'counted exactly once');
});

test('a POST-WIRE demand answer is final — returned as is, nothing else sent, nothing counted', async () => {
  box._resetForTests();
  box.configure(makeDeps({
    demand: async () => ({ ok: false, error: { code: 'outcome_unknown', message: 'demand request was lost' } }),
    resolveDemandTarget: async () => ({ ok: true, targetInstanceId: 'lap-b-1' }),
  }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });

  // A non-relayable op is the one case that still reaches the demand lane WHILE a hub is connected,
  // so the post-wire answer is the only thing that can end the call here.
  const result = await box.call({ callerSessionId: 'sess-1', op: 'mcp.call', args: { server: 'playwright' }, machine: 'Laptop A' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'outcome_unknown');
  assert.equal(result.error.message, 'demand request was lost');
  assert.equal(result.error.demand, undefined, 'a final answer is never decorated with a cause');
  assert.equal(ws.sent.length, 0, 'nothing was relayed after the request went out');
  assert.equal(box.pendingCount(), 0);
  assert.equal((await box.status()).noLinkRefusals24h, 0);
});

test('several hubs with no machine -> hub_ambiguous naming them (the agent can retry with machine)', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  box.noteHello(new FakeHubSocket(), { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });
  box.noteHello(new FakeHubSocket(), { hubInstanceId: 'hub-2', hubDisplayName: 'Laptop' });

  const result = await box.call({ callerSessionId: 's', op: 'ping' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_ambiguous');
  assert.match(result.error.message, /hub-1 \(Box A\)/);
  assert.match(result.error.message, /hub-2 \(Laptop\)/);
  assert.match(result.error.message, /machine/);
});

test('no machine + a creator-hub record -> the frame goes to the RECORDED hub, and only it', async () => {
  box._resetForTests();
  box.configure(makeDeps({ sessionHubRecord: async (id) => (id === 'sess-2' ? { hubPeerId: 'hub-2' } : null) }));
  const one = new FakeHubSocket();
  const two = new FakeHubSocket();
  box.noteHello(one, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });
  box.noteHello(two, { hubInstanceId: 'hub-2', hubDisplayName: 'Laptop' });

  const pending = box.call({ callerSessionId: 'sess-2', op: 'ping' });
  await tick();
  assert.equal(two.sent.length, 1, "the record's hub got the request");
  assert.equal(one.sent.length, 0, 'the other hub got nothing');
  box.noteResponse({ rid: two.sent[0].rid, ok: true, result: { via: 'hub-2' } });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.result.via, 'hub-2');
});

test('a record whose hub is NOT connected -> hub_unreachable naming it and the live hubs; NO frame', async () => {
  box._resetForTests();
  box.configure(makeDeps({ sessionHubRecord: async () => ({ hubPeerId: 'hub-3' }) }));
  const one = new FakeHubSocket();
  const two = new FakeHubSocket();
  box.noteHello(one, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });
  box.noteHello(two, { hubInstanceId: 'hub-2', hubDisplayName: 'Laptop' });

  const result = await box.call({ callerSessionId: 'sess-3', op: 'ping' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.match(result.error.message, /^creator hub 'hub-3' is not connected \(connected hubs: /);
  assert.match(result.error.message, /hub-1 \(Box A\)/);
  assert.match(result.error.message, /hub-2 \(Laptop\)/);
  assert.equal(one.sent.length, 0, 'never another hub');
  assert.equal(two.sent.length, 0, 'never another hub');
  assert.equal(box.pendingCount(), 0, 'no pending row was minted for a refused target');
});

// =============================================================================================
// The ON-DEMAND path. A session whose recorded CREATOR hub holds no CONTROL link is served by ONE
// bounded HTTP POST to that EXACT id — never another hub, never a locally run op, and never at all
// when this box is not part of a configured population (the dep answers null, keeping today's WS
// refusal byte for byte).
// =============================================================================================

test('demand: a cold creator record with NO connected hub posts ONCE to the exact creator id', async () => {
  box._resetForTests();
  const calls = [];
  box.configure(makeDeps({
    demand: async (request) => {
      calls.push(request);
      return { ok: true, result: { via: request.targetInstanceId } };
    },
    sessionHubRecord: async () => ({ hubPeerId: 'hub-creator' }),
  }));

  const result = await box.call({ callerSessionId: 'sess-cold', op: 'exec', args: { command: 'hostname' } });
  assert.deepEqual(calls, [{
    callerSessionId: 'sess-cold',
    op: 'exec',
    args: { command: 'hostname' },
    targetInstanceId: 'hub-creator',
    deadlineMs: box.DEFAULT_DEADLINE_MS,
  }], 'the demand call names the EXACT recorded creator id and the untouched op/args');
  assert.equal(result.ok, true);
  assert.equal(result.result.via, 'hub-creator');
  assert.equal(box.pendingCount(), 0, 'no WS pending row was minted for a demand call');
  // The demand path is NOT the "no hub control link" refusal — nothing is counted.
  assert.equal((await box.status()).noLinkRefusals24h, 0);
});

test('demand: a null answer keeps the refusal and NEVER switches to another connected hub', async () => {
  box._resetForTests();
  box.configure(makeDeps({ demand: async () => null, sessionHubRecord: async () => ({ hubPeerId: 'hub-3' }) }));
  const one = new FakeHubSocket();
  box.noteHello(one, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });

  const result = await box.call({ callerSessionId: 'sess-3', op: 'exec', args: { command: 'hostname' } });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.match(result.error.message, /^creator hub 'hub-3' is not connected \(connected hubs: /);
  assert.equal(one.sent.length, 0, 'an available alternate hub is never used instead');
  assert.equal(box.pendingCount(), 0);
});

test('an explicit machine still wins over the creator-hub record', async () => {
  box._resetForTests();
  box.configure(makeDeps({ sessionHubRecord: async () => ({ hubPeerId: 'hub-2' }) }));
  const one = new FakeHubSocket();
  const two = new FakeHubSocket();
  box.noteHello(one, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });
  box.noteHello(two, { hubInstanceId: 'hub-2', hubDisplayName: 'Laptop' });

  const pending = box.call({ callerSessionId: 's', op: 'ping', machine: 'hub-1' });
  await tick();
  assert.equal(one.sent.length, 1, 'the explicit machine won');
  assert.equal(two.sent.length, 0, 'the recorded hub got nothing');
  box.noteResponse({ rid: one.sent[0].rid, ok: true, result: {} });
  assert.equal((await pending).ok, true);
});

test('a sessionHubRecord fault reads as "no record" (one hub -> that hub) and REPORTS once', async () => {
  box._resetForTests();
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (...parts) => { warns.push(parts.join(' ')); };
  try {
    box.configure(makeDeps({ sessionHubRecord: async () => { throw new Error('record boom'); } }));
    const ws = new FakeHubSocket();
    box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' });

    const pending = box.call({ callerSessionId: 'sess-x', op: 'ping' });
    await tick();
    assert.equal(ws.sent.length, 1, 'no record -> the one connected hub');
    box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: {} });
    assert.equal((await pending).ok, true);
    assert.equal(warns.length, 1, 'exactly one REPORT line');
    assert.match(warns[0], /sessionHubRecord\('sess-x'\) failed: record boom/);
  } finally {
    console.warn = originalWarn;
  }
});

test('the lane: the request names the caller/op/rid and the response settles it', async () => {
  box._resetForTests();
  const deps = makeDeps();
  box.configure(deps);
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' });

  const pending = box.call({ callerSessionId: 'sess-1', op: 'ping', args: { a: 1 }, deadlineMs: 5000 });
  // The hub choice consults the creator-hub record, so the frame lands on the next microtask.
  await tick();
  const frame = ws.sent[0];
  assert.equal(frame.type, 'hub-bridge-request');
  assert.equal(frame.v, 1);
  assert.equal(frame.rid, 'rid-1');
  assert.equal(frame.callerSessionId, 'sess-1');
  assert.equal(frame.op, 'ping');
  assert.deepEqual(frame.args, { a: 1 });
  assert.equal(frame.deadlineMs, 5000);
  assert.equal(box.pendingCount(), 1);

  box.noteResponse({ type: 'hub-bridge-response', v: 1, rid: 'rid-1', ok: true, result: { hubInstanceId: 'hub-1', at: 7 } });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.result.hubInstanceId, 'hub-1');
  assert.equal(box.pendingCount(), 0, 'the pending row is released');
});

test('a response over 1 MiB carries truncated:true through to the caller', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1' });
  const pending = box.call({ callerSessionId: 's', op: 'ping' });
  await tick();
  box.noteResponse({ type: 'hub-bridge-response', v: 1, rid: ws.sent[0].rid, ok: true, truncated: true, result: { truncated: true, preview: 'x' } });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.truncated, true);
});

test('a hub socket close settles the pending call with hub_unreachable and spawns NO local process', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1' });

  const spawnCalls = [];
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = (...args) => { spawnCalls.push(args); return originalSpawn.apply(childProcess, args); };
  try {
    const pending = box.call({ callerSessionId: 's', op: 'ping' });
    await tick(); // the frame is on the wire before the close (the lookup is async)
    ws.close();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'hub_unreachable');
    assert.equal(result.error.message, 'socket_closed');
    assert.equal(box.pendingCount(), 0);
  } finally {
    childProcess.spawn = originalSpawn;
  }
  assert.deepEqual(spawnCalls, [], 'the box NEVER falls back to running the op locally');
});

test('the deadline resolves hub_unreachable (message deadline) and is clamped to <= 122000', async () => {
  box._resetForTests();
  const deps = makeDeps();
  box.configure(deps);
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1' });

  // An absurd deadline is clamped in the FRAME, and the timer is armed at the clamped value.
  const pending = box.call({ callerSessionId: 's', op: 'ping', deadlineMs: 10_000_000 });
  await tick();
  assert.equal(ws.sent[0].deadlineMs, 122000);
  assert.deepEqual(deps.delays(), [122000]);

  assert.equal(deps.fireNext(), true);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.equal(result.error.message, 'deadline');

  // A late response for that rid is dropped silently (the box-side deadline owns the outcome).
  assert.equal(box.noteResponse({ type: 'hub-bridge-response', v: 1, rid: ws.sent[0].rid, ok: true, result: {} }), false);
});

test('an unknown rid response is dropped, and a send failure is a named hub_unreachable', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  assert.equal(box.noteResponse({ type: 'hub-bridge-response', v: 1, rid: 'nope', ok: true }), false);
  assert.equal(box.noteResponse(null), false);

  const ws = new FakeHubSocket();
  ws.send = () => { throw new Error('socket gone'); };
  box.noteHello(ws, { hubInstanceId: 'hub-1' });
  const result = await box.call({ callerSessionId: 's', op: 'ping' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.equal(result.error.message, 'send_failed');
});

// ---------------------------------------------------------------------------------------------
// The box keep-awake latch (lib/box-keep-awake.js), driven through noteHello.
// ---------------------------------------------------------------------------------------------

/** An EventEmitter-like fake caffeinate child: pid, exitCode null, killed false, unref(), on(). */
function fakeChild(pid) {
  const child = new (require('node:events').EventEmitter)();
  child.pid = pid;
  child.exitCode = null;
  child.killed = false;
  child.unrefCalls = 0;
  child.unref = () => { child.unrefCalls += 1; };
  return child;
}

/** Records every spawn(...) with its args, handing back a fresh fake child (pids 4242, 4243, …). */
function spawnSpy() {
  const calls = [];
  const children = [];
  const spawn = (...args) => {
    calls.push(args);
    const child = fakeChild(4242 + children.length);
    children.push(child);
    return child;
  };
  return { calls, children, spawn };
}

/** Darwin + real install — the only combination that may spawn. */
function darwinPrimaryDeps(spawn, overrides = {}) {
  return { platform: 'darwin', env: {}, pid: 999, isPrimaryInstance: () => true, spawn, log: () => {}, ...overrides };
}

test('three hellos on darwin+primary spawn ONE caffeinate -s -w <pid>, and status() shows it', async () => {
  box._resetForTests();
  const spy = spawnSpy();
  boxKeepAwake.configure(darwinPrimaryDeps(spy.spawn));

  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' }); // a re-hello on the same socket
  box.noteHello(new FakeHubSocket(), { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });

  assert.equal(spy.calls.length, 1, 'idempotent — exactly one child across three hellos');
  const [file, args, opts] = spy.calls[0];
  assert.equal(file, boxKeepAwake.CAFFEINATE_PATH);
  assert.equal(file, '/usr/bin/caffeinate');
  assert.deepEqual(args, ['-s', '-w', '999'], 'exactly [-s, -w, String(ctm pid)]');
  assert.equal(opts.stdio, 'ignore');
  assert.equal(opts.detached, false);
  assert.equal(spy.children[0].unrefCalls, 1, 'unref() so caffeinate never holds CTM\'s event loop');

  assert.deepEqual(boxKeepAwake.status(), { held: true, pid: 4242, spawnCount: 1 });
  const body = await box.status();
  assert.equal(body.keepAwake.held, true, 'status() carries the keep-awake state');
  assert.equal(body.keepAwake.pid, 4242);
  assert.equal(body.keepAwake.spawnCount, 1);
});

test('after the child exits (or errors), the next hello respawns — no timer involved', () => {
  box._resetForTests();
  const spy = spawnSpy();
  boxKeepAwake.configure(darwinPrimaryDeps(spy.spawn));
  const ws = new FakeHubSocket();

  box.noteHello(ws, { hubInstanceId: 'hub-1' });
  assert.equal(spy.calls.length, 1);

  // An exited child is no longer the latch...
  spy.children[0].exitCode = 0;
  spy.children[0].emit('exit', 0, null);
  assert.deepEqual(boxKeepAwake.status(), { held: false, pid: null, spawnCount: 1 });
  // ...and the very next hello respawns it.
  box.noteHello(ws, { hubInstanceId: 'hub-1' });
  assert.equal(spy.calls.length, 2, 'the next hello respawns');
  assert.deepEqual(boxKeepAwake.status(), { held: true, pid: 4243, spawnCount: 2 });

  // The same is true of an 'error' child (both exit and error are handled).
  spy.children[1].emit('error', new Error('caffeinate gone'));
  assert.deepEqual(boxKeepAwake.status(), { held: false, pid: null, spawnCount: 2 });
  box.noteHello(ws, { hubInstanceId: 'hub-1' });
  assert.equal(spy.calls.length, 3);
  assert.deepEqual(boxKeepAwake.status(), { held: true, pid: 4244, spawnCount: 3 });
});

test('linux, a non-primary install, and CTM_BOX_KEEP_AWAKE=0 all no-op with a named reason', async () => {
  box._resetForTests();
  const spy = spawnSpy();

  boxKeepAwake.configure(darwinPrimaryDeps(spy.spawn, { platform: 'linux', pid: 1 }));
  assert.deepEqual(boxKeepAwake.noteHubLinked(), { held: false, reason: 'not-darwin' });

  boxKeepAwake.configure(darwinPrimaryDeps(spy.spawn, { isPrimaryInstance: () => false, pid: 2 }));
  assert.deepEqual(boxKeepAwake.noteHubLinked(), { held: false, reason: 'not-primary' });

  boxKeepAwake.configure(darwinPrimaryDeps(spy.spawn, { env: { CTM_BOX_KEEP_AWAKE: '0' }, pid: 3 }));
  assert.deepEqual(boxKeepAwake.noteHubLinked(), { held: false, reason: 'disabled' });

  // A hub hello through the box on any of those deps is still a plain no-op.
  boxKeepAwake.configure(darwinPrimaryDeps(spy.spawn, { platform: 'linux', pid: 4 }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1' });
  assert.equal(spy.calls.length, 0, 'nothing is ever spawned on linux / non-primary / disabled');
  assert.deepEqual(boxKeepAwake.status(), { held: false, pid: null, spawnCount: 0 });
  assert.equal((await box.status()).role, 'box', 'the hub link itself is unaffected');
});

test('a throwing spawn reads spawn-failed (one REPORT line) and the hub is still recorded', async () => {
  box._resetForTests();
  const logs = [];
  boxKeepAwake.configure(darwinPrimaryDeps(() => { throw new Error('spawn boom'); }, { log: (line) => logs.push(line) }));
  assert.deepEqual(boxKeepAwake.noteHubLinked(), { held: false, reason: 'spawn-failed' });
  assert.equal(logs.length, 1, 'one REPORT line, never a throw');
  assert.match(logs[0], /^\[box-keep-awake\] spawn failed: spawn boom/);
  assert.deepEqual(boxKeepAwake.status(), { held: false, pid: null, spawnCount: 0 });

  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' });
  assert.deepEqual(box.listHubs(), [{ hubInstanceId: 'hub-1', hubDisplayName: 'Hub' }], 'the hub link survives a failed keep-awake');
  assert.equal((await box.status()).keepAwake.held, false);
});

test('meta-guard: the DEFAULT deps under the test runner can never spawn a real caffeinate', () => {
  boxKeepAwake.configure(); // the real deps: process.platform / process.pid / the real spawn
  const result = boxKeepAwake.noteHubLinked();
  assert.equal(result.held, false);
  // NODE_TEST_CONTEXT (set by `node --test`) keeps isPrimaryInstance() false on every platform...
  assert.equal(isPrimaryInstance({ env: process.env }), false, 'a test process is never the primary install');
  // ...so on darwin the reason is the non-primary exclusion (on linux the platform check fires first).
  assert.equal(result.reason, process.platform === 'darwin' ? 'not-primary' : 'not-darwin');
  assert.deepEqual(boxKeepAwake.status(), { held: false, pid: null, spawnCount: 0 }, 'nothing was spawned');
});

test('CTM_HUB_BRIDGE=0 -> hub_bridge_disabled', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1' });
  process.env.CTM_HUB_BRIDGE = '0';
  try {
    assert.equal(box.isEnabled(), false);
    const result = await box.call({ callerSessionId: 's', op: 'ping' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'hub_bridge_disabled');
    assert.equal(ws.sent.length, 0, 'nothing is sent on the wire while the lane is disabled');
  } finally {
    process.env.CTM_HUB_BRIDGE = '1';
  }
});

// =============================================================================================
// The hub-link measurement. The
// box appends one line per CONTROL-link up/down transition, counts its own "no hub control link"
// refusals, and reports both on status().
// =============================================================================================

test('hello -> close -> hello writes up, down, up; a re-hello writes nothing; downMs is the injected gap', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  const eventsFile = path.join(fakes.boxTmp, box.LINK_EVENTS_FILE);
  const ws = new FakeHubSocket();

  fakes.clock = 5_000_000;
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
  // A re-hello on the SAME socket refreshes the identity and writes nothing.
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
  fakes.clock = 5_060_000;
  ws.close();
  fakes.clock = 5_090_000;
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });

  const status = await box.status();
  assert.deepEqual(status.linkEvents24h, { up: 2, down: 1, downMs: 30_000 }, 'the down -> next-up gap is the injected 30 s');
  assert.equal(status.noLinkRefusals24h, 0);

  const rows = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((row) => row.kind), ['up', 'down', 'up'], 'exactly three transitions, in order');
  assert.deepEqual(rows.map((row) => row.at), [5_000_000, 5_060_000, 5_090_000]);
  assert.deepEqual(rows[0], { at: 5_000_000, kind: 'up', hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
});

test('a "no hub control link" refusal increments noLinkRefusals24h, and drops out after 24 h', async () => {
  box._resetForTests();
  box.configure(makeDeps());
  fakes.clock = 7_000_000;
  assert.equal((await box.status()).noLinkRefusals24h, 0);

  const refused = await box.call({ callerSessionId: 's', op: 'ping' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'hub_unreachable');
  assert.equal(refused.error.message, 'no hub control link');
  assert.equal((await box.status()).noLinkRefusals24h, 1);

  await box.call({ callerSessionId: 's', op: 'ping' });
  assert.equal((await box.status()).noLinkRefusals24h, 2);

  // A refusal older than the 24 h window is no longer counted.
  fakes.clock = 7_000_000 + 24 * 60 * 60 * 1000 + 1;
  assert.equal((await box.status()).noLinkRefusals24h, 0);
});

test('the events file rotates at the injected cap, replacing the previous .1', async () => {
  box._resetForTests();
  const cap = 512;
  box.configure(makeDeps({ linkEventsRotateBytes: cap }));
  const eventsFile = path.join(fakes.boxTmp, box.LINK_EVENTS_FILE);
  const rotated = `${eventsFile}.1`;

  const rows = [];
  for (let i = 0; i < 40; i += 1) {
    fakes.clock += 1000;
    box.noteHello(new FakeHubSocket(), { hubInstanceId: `hub-${i}`, hubDisplayName: 'Hub One' });
  }
  await box.status(); // awaits the append chain, so every queued rotation/append is on disk

  assert.ok(fs.existsSync(eventsFile), 'the current generation exists');
  assert.ok(fs.existsSync(rotated), 'the file exceeded the cap before an append, so it rotated');
  const maxRowBytes = Buffer.byteLength(`${JSON.stringify({ at: 5_000_000, kind: 'up', hubInstanceId: 'hub-39', hubDisplayName: 'Hub One' })}\n`);
  for (const file of [rotated, eventsFile]) {
    const size = fs.statSync(file).size;
    assert.ok(size > 0 && size <= cap + maxRowBytes, `${file} is ${size} B, bounded by cap + one row`);
  }
  // Bounded does not mean torn: every surviving line parses, and the newest event is the last line
  // of the CURRENT file (the earlier chunk moved to `.1` verbatim).
  const lines = [...fs.readFileSync(rotated, 'utf8').split('\n'), ...fs.readFileSync(eventsFile, 'utf8').split('\n')]
    .filter((line) => line.length > 0);
  for (const line of lines) rows.push(JSON.parse(line));
  assert.equal(JSON.parse(fs.readFileSync(eventsFile, 'utf8').trim().split('\n').pop()).hubInstanceId, 'hub-39');
  assert.ok(rows.length >= 1 && rows.length < 40, `rotation dropped nothing from the two generations it keeps (${rows.length} rows on disk)`);
});

test('a link-events write failure is REPORTED once and never throws into noteHello/close', async () => {
  box._resetForTests();
  const logs = [];
  const failing = {
    ...fs.promises,
    mkdir: async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); },
  };
  box.configure(makeDeps({
    fsp: failing,
    logger: { warn: (line) => logs.push(line) },
  }));

  const ws = new FakeHubSocket();
  // The unwritable dir must not reach the link path — neither the hello nor the close throws.
  assert.doesNotThrow(() => box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' }));
  assert.doesNotThrow(() => ws.close());

  // status() awaits the append chain, so by now both failed writes have been REPORTED (exactly once).
  const status = await box.status();
  assert.equal(logs.length, 1, 'one REPORT line for the process, not one per failed append');
  assert.match(logs[0], /^\[hub-bridge\] hub-link-events write failed: EACCES/);
  assert.deepEqual(status.linkEvents24h, { up: 0, down: 0, downMs: 0 }, 'a failed write leaves the measurement at zeros');
  assert.equal(status.role, 'none', 'the hub link itself is unaffected by the failed write');
});

// ---------------------------------------------------------------------------------------------
// The report CLI
// (tools/hub-bridge-report.js) is spawned as a REAL subprocess over a fixture data dir — no network.
//
// NOTE ON PLACEMENT: this AC belongs with the hub-bridge audit-store tests, but that file sits in
// the UNIT tier and its own header promises "no server, no port, no child process". A
// `require('node:child_process')` there classifies the file as integration
// (tools/classify-test-tier.js), which fails tools/tier-placement-lint.js in the lint chain. It
// lives here instead: same mechanism, same coverage, integration tier where a child process is
// expected.
// ---------------------------------------------------------------------------------------------

const REPORT_SCRIPT = path.join(__dirname, '..', '..', '..', 'tools', 'hub-bridge-report.js');
const DAY_MS = 24 * 60 * 60 * 1000;

/** Run the report CLI with process.execPath; returns stdout. An exit != 0 throws (so exit 0 is asserted). */
function runReport(args) {
  return childProcess.execFileSync(process.execPath, [REPORT_SCRIPT, ...args], { encoding: 'utf8' });
}

test('the report counts exec-by-label and relay-by-target, prints the ssh lower bound, and --json agrees', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-report-'));
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-report-empty-'));
  try {
    const now = Date.now();
    const rows = [
      { at: now - 5 * 60 * 1000, machineId: 'box-a', op: 'exec', label: 'ssh', ok: true },
      { at: now - 4 * 60 * 1000, machineId: 'box-a', op: 'exec', label: 'ssh', ok: true },
      { at: now - 3 * 60 * 1000, machineId: 'box-a', op: 'exec', label: 'nvidia-smi', ok: true },
      { at: now - 2 * 60 * 1000, machineId: 'lap-b', op: 'exec', label: 'ssh', ok: true },
      { at: now - 90 * 1000, machineId: 'box-a', op: 'relay.exec', target: 'Laptop A', label: 'nvidia-smi' },
      { at: now - 60 * 1000, machineId: 'box-a', op: 'relay.fs.read', target: 'Laptop A', label: 'ctm.log' },
      { at: now - 30 * 1000, machineId: 'box-a', op: 'read', label: 'ctm.log' },
      // outside the default 7 d window — counted only with a wider --since
      { at: now - 8 * DAY_MS, machineId: 'old-box', op: 'exec', label: 'ssh', ok: true },
    ];
    fs.writeFileSync(path.join(dir, 'hub-bridge-audit.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

    // (a) the text report, with the ssh rows called out as a lower bound.
    const text = runReport(['--data-dir', dir]);
    assert.match(text, /exec rows by machine x label/);
    assert.match(text, /LOWER BOUND/, 'the ssh count is labelled a lower bound');
    assert.match(text, /  box-a {2}\(3 rows\)/);
    assert.match(text, /    ssh {2}2 {3}<== ssh \(lower bound\)/);
    assert.match(text, /    nvidia-smi {2}1\n/);
    assert.match(text, /  lap-b {2}\(1 row\)/);
    assert.match(text, /  box-a -> Laptop A: 2/, '(b) relay.* rows are grouped by machine -> target');
    assert.match(text, /hub-link down intervals: no hub-link-events file/, '(c) no events file is stated plainly');
    assert.doesNotMatch(text, /old-box/, 'the default window is 7 d, so the 8-day-old row is out');

    // --since 24h drops nothing here; --since 30d picks the old row back up (the window is honoured).
    assert.match(runReport(['--data-dir', dir, '--since', '24h']), /  box-a {2}\(3 rows\)/);
    assert.match(runReport(['--data-dir', dir, '--since', '30d']), /  old-box {2}\(1 row\)/);

    // --json returns the SAME numbers (hand count: box-a 3 exec rows, 2 of them ssh; lap-b 1).
    const json = JSON.parse(runReport(['--data-dir', dir, '--json']));
    assert.equal(json.audit.exec.rows, 4);
    assert.equal(json.audit.exec.sshRows, 3, 'every ssh-labelled exec row across both machines');
    assert.deepEqual(json.audit.exec.byMachine['box-a'], { ssh: 2, 'nvidia-smi': 1 });
    assert.deepEqual(json.audit.exec.byMachine['lap-b'], { ssh: 1 });
    assert.equal(json.audit.relay.rows, 2);
    assert.deepEqual(json.audit.relay.byMachine['box-a'], { 'Laptop A': 2 });
    assert.equal(json.linkEvents.present, false);

    // A missing audit file prints "no audit file" and exits 0 (execFileSync would throw otherwise).
    assert.match(runReport(['--data-dir', emptyDir]), /no audit file/);
    assert.match(runReport(['--data-dir', emptyDir, '--json']), /no audit file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('a hub recorded BEFORE this box grants it reach drops out of status, routing and listHubs', async () => {
  // Both machines pool members of each other: the
  // grantee's plain roster hello can be recorded before the grant exists. The grant must still win.
  const reachGrants = require('../lib/reach-grants');
  const priorDataDir = process.env.CTM_DATA_DIR;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-r9-'));
  process.env.CTM_DATA_DIR = dataDir;
  reachGrants._resetGrantStoreForTests();
  box._resetForTests();
  box.configure(makeDeps());
  try {
    box.noteHello(new FakeHubSocket(), { hubInstanceId: 'hub-r9', hubDisplayName: 'Reaching Box' });
    assert.equal((await box.status()).role, 'box', 'before the grant the roster hello is a hub');

    const store = reachGrants.getGrantStore();
    const { grantId } = store.mint({ peerInstanceId: 'hub-r9', peerName: 'Reaching Box', scope: 'read' });
    const after = await box.status();
    assert.deepEqual(after.hubs, [], 'the grantee is not listed as a hub');
    assert.equal(after.role, 'none');
    assert.deepEqual(box.listHubs(), []);
    const routed = await box.call({ callerSessionId: 's', op: 'ping' });
    assert.equal(routed.ok, false);
    assert.equal(routed.error.code, 'hub_unreachable', 'no request is routed to the grantee');

    store.revoke(grantId);
    assert.equal((await box.status()).hubs.length, 1, 'a revoked grant no longer hides the hub');
    await store.flush();
  } finally {
    box._resetForTests();
    reachGrants._resetGrantStoreForTests();
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = priorDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// =============================================================================================
// The LOCAL-ORIGIN lane. A session on a machine that DIALS pool members (a hub) runs
// `machine` on one of its OWN enabled registry rows through hubBridge.runLocalOp — no WS frame, no
// fall-through to the on-demand/WS-relay paths, and never ssh. All three deps are optional; absent
// means the branch never matches (byte-identical to before).
// =============================================================================================

const SELF = { instanceId: 'hub-self', displayName: 'This Hub' };
const BOX_A = { instanceId: 'box-1', displayName: 'Box A' };

/** Deps for the local-origin lane: one member (Box A/box-1), one local session, a runLocalOp spy. */
function localOriginDeps(overrides = {}) {
  return makeDeps({
    selfIdentity: () => SELF,
    localMembers: () => [BOX_A],
    localSession: (id) => (id === 's1' ? { id: 's1' } : null),
    runLocalOp: async () => ({ ok: true, result: {} }),
    ...overrides,
  });
}

test('machine naming a local member runs relay.<op> LOCALLY and resolves its verdict', async () => {
  box._resetForTests();
  const calls = [];
  const verdict = { ok: true, result: { stdout: 'true\n' } };
  box.configure(localOriginDeps({ runLocalOp: async (...args) => { calls.push(args); return verdict; } }));

  const result = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'Box A' });

  assert.equal(calls.length, 1, 'runLocalOp is called exactly once');
  assert.deepEqual(calls[0], [
    'relay.exec',
    { target: 'box-1', args: { command: 'true' } },
    { machineInstanceId: 'hub-self', callerSessionId: 's1', via: 'local-origin' },
  ]);
  assert.equal(result, verdict, 'the stub verdict is resolved VERBATIM (same object)');
  assert.equal(box.pendingCount(), 0, 'no WS pending row — nothing went on the wire');
});

test('an omitted `args` reaches the local lane as {}', async () => {
  box._resetForTests();
  const calls = [];
  box.configure(localOriginDeps({ runLocalOp: async (...args) => { calls.push(args); return { ok: true }; } }));
  await box.call({ callerSessionId: 's1', op: 'exec', machine: 'box-1' });
  assert.deepEqual(calls[0][1], { target: 'box-1', args: {} });
});

test('a local member with a non-relayable op answers op_not_relayable and runs nothing', async () => {
  box._resetForTests();
  const calls = [];
  box.configure(localOriginDeps({ runLocalOp: async (...args) => { calls.push(args); return { ok: true }; } }));

  // A later change moved `session.read` INTO RELAYABLE_OPS, so the example here is
  // `session.context` — the sibling read that is deliberately asked OF the hub and never forwarded.
  const result = await box.call({ callerSessionId: 's1', op: 'session.context', args: { id: 'x' }, machine: 'Box A' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'op_not_relayable');
  assert.equal(result.error.message, `op session.context cannot run on 'Box A' from here; relayable: ${RELAYABLE_OPS.join(', ')}`);
  assert.deepEqual(calls, [], 'nothing ran');
  assert.equal(box.pendingCount(), 0, 'nothing was queued on the wire');
});

test('a caller session that is not a local session answers caller_session_not_on_machine', async () => {
  box._resetForTests();
  const calls = [];
  // (a) localSession returns null for a stranger id.
  box.configure(localOriginDeps({
    localSession: () => null,
    runLocalOp: async (...args) => { calls.push(args); return { ok: true }; },
  }));
  const stranger = await box.call({ callerSessionId: 'stranger', op: 'exec', args: { command: 'true' }, machine: 'Box A' });
  assert.equal(stranger.ok, false);
  assert.equal(stranger.error.code, 'caller_session_not_on_machine');
  assert.equal(stranger.error.message, 'session stranger is not a session on this machine');
  assert.deepEqual(calls, []);

  // (b) the localSession dep is ABSENT -> the same refusal, never a run.
  box._resetForTests();
  box.configure(localOriginDeps({ localSession: undefined, runLocalOp: async (...args) => { calls.push(args); return { ok: true }; } }));
  const absent = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'Box A' });
  assert.equal(absent.error.code, 'caller_session_not_on_machine');
  assert.deepEqual(calls, []);
});

test('no hub + a local member answers machine_required naming the members; no members stays byte-identical', async () => {
  box._resetForTests();
  box.configure(localOriginDeps());
  const required = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' } });
  assert.equal(required.ok, false);
  assert.equal(required.error.code, 'machine_required');
  assert.equal(required.error.message, "this machine has no hub; pass 'machine' (one of: Box A)");
  assert.deepEqual(required.error.members, ['Box A']);
  assert.equal(box.pendingCount(), 0);

  // No members -> today's refusal, EXACTLY (a deepEqual, so no extra key may sneak in either).
  box._resetForTests();
  box.configure(makeDeps({ localMembers: () => [] }));
  const none = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' } });
  assert.deepEqual(none, { ok: false, error: { code: 'hub_unreachable', message: 'no hub control link' } });
});

test('a hub and a local member sharing a display name is machine_ambiguous; a UNIQUE hub name still wins', async () => {
  box._resetForTests();
  const calls = [];
  box.configure(localOriginDeps({ runLocalOp: async (...args) => { calls.push(args); return { ok: true }; } }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Box A' });

  // 'Box A' names the local member (box-1) AND the connected hub (hub-1). Canonicalization runs
  // BEFORE the lane choice, and a label two different machines share is refused rather than one being picked.
  const ambiguous = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'Box A' });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, 'machine_ambiguous');
  assert.equal(ws.sent.length, 0, 'nothing is sent for an ambiguous name');
  assert.deepEqual(calls, [], 'the local lane is not consulted either');

  // A UNIQUE hub name wins the frame: the hub lane is byte-for-byte unchanged for a distinct name.
  const pending = box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'hub-1' });
  await tick();
  assert.equal(ws.sent.length, 1, 'the connected hub carries the frame');
  assert.equal(ws.sent[0].op, 'exec', 'unchanged frame — not relay.*');
  assert.deepEqual(calls, [], 'the local lane is not consulted when a connected hub matches');
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { via: 'hub' } });
  assert.equal((await pending).result.via, 'hub');
});

test('status() carries `members` (enabled rows minus self); absent deps -> members: []', async () => {
  box._resetForTests();
  box.configure(makeDeps({
    selfIdentity: () => SELF,
    localMembers: () => [
      SELF, // the self row is dropped
      BOX_A, // kept
      { instanceId: 'box-2', displayName: 'Laptop', enabled: false }, // disabled -> dropped
      { instanceId: 'box-3', displayName: 'Third' }, // kept
    ],
  }));
  const withMembers = await box.status();
  assert.deepEqual(withMembers.members, [
    // Each member carries its relay-label aliases and coordinator mark.
    { instanceId: 'box-1', displayName: 'Box A', aliases: [], coordinator: false },
    { instanceId: 'box-3', displayName: 'Third', aliases: [], coordinator: false },
  ]);
  // Additive: the other keys are unchanged.
  assert.equal(withMembers.role, 'none');
  assert.deepEqual(withMembers.self, { ...SELF, aliases: [], coordinator: false });
  assert.deepEqual(withMembers.hubs, []);

  // Deps absent -> [].
  box._resetForTests();
  box.configure(makeDeps());
  assert.deepEqual((await box.status()).members, []);
});

test("CTM_HUB_BRIDGE=0 answers hub_bridge_disabled before any member match", async () => {
  box._resetForTests();
  const calls = [];
  box.configure(localOriginDeps({ runLocalOp: async (...args) => { calls.push(args); return { ok: true }; } }));
  process.env.CTM_HUB_BRIDGE = '0';
  try {
    const result = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'Box A' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'hub_bridge_disabled');
    assert.deepEqual(calls, [], 'the local lane never ran while the bridge is off');
  } finally {
    process.env.CTM_HUB_BRIDGE = '1';
  }
});

test("naming this machine ITSELF is `relay_target_is_caller`, never the local branch", async () => {
  box._resetForTests();
  const calls = [];
  box.configure(makeDeps({
    selfIdentity: () => SELF,
    localMembers: () => [SELF, BOX_A],
    localSession: () => ({ id: 's1' }),
    runLocalOp: async (...args) => { calls.push(args); return { ok: true }; },
  }));

  const result = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'hub-self' });
  assert.deepEqual(calls, [], 'the self row is never a local member');
  // The name is canonicalized first, and a self match is answered by name — no lane runs.
  assert.deepEqual(result, {
    ok: false,
    error: { code: 'relay_target_is_caller', message: "'hub-self' is the calling machine; run it locally with Bash/Read" },
  });
});

test('table: every RELAYABLE_OP runs locally for a local member (the list comes from the constant)', async () => {
  assert.ok(RELAYABLE_OPS.length > 0, 'the closed set is non-empty');
  for (const op of RELAYABLE_OPS) {
    box._resetForTests();
    const calls = [];
    box.configure(localOriginDeps({ runLocalOp: async (...args) => { calls.push(args); return { ok: true, result: { op } }; } }));

    const result = await box.call({ callerSessionId: 's1', op, args: { any: 1 }, machine: 'Box A' });
    assert.equal(calls.length, 1, `${op} runs locally exactly once`);
    assert.equal(calls[0][0], `relay.${op}`, `${op} is carried as relay.${op}`);
    assert.deepEqual(calls[0][1], { target: 'box-1', args: { any: 1 } });
    assert.deepEqual(result, { ok: true, result: { op } }, `${op}: the verdict is resolved verbatim`);
  }
});

test('a non-object runLocalOp verdict is a named hub_unreachable/internal_error, never a raw value', async () => {
  box._resetForTests();
  box.configure(localOriginDeps({ runLocalOp: async () => null }));
  const nulled = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'Box A' });
  assert.deepEqual(nulled, { ok: false, error: { code: 'hub_unreachable', message: 'internal_error' } });

  box.configure(localOriginDeps({ runLocalOp: async () => ({ result: 'no ok flag' }) }));
  const raw = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'Box A' });
  assert.deepEqual(raw, { ok: false, error: { code: 'hub_unreachable', message: 'internal_error' } });
});

test('absent runLocalOp dep means the branch never matches (localMembers is treated as empty)', async () => {
  box._resetForTests();
  box.configure(localOriginDeps({ runLocalOp: undefined }));
  const result = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'Box A' });
  // No hubs -> falls all the way through to today's refusal (never a local run, never an exception).
  assert.deepEqual(result, { ok: false, error: { code: 'hub_unreachable', message: 'no hub control link' } });
});

test('_matchLocalMember matches by exact instance id first, then display name case-insensitively', () => {
  const rows = [
    { instanceId: 'box-1', displayName: 'Box A' },
    { instanceId: 'box-2', displayName: 'Laptop' },
    { instanceId: 'box-3', displayName: 'Box A' }, // a duplicate display name, later in the list
  ];
  assert.equal(box._matchLocalMember(rows, 'box-2'), rows[1], 'exact instance id');
  assert.equal(box._matchLocalMember(rows, '  box-2 '), rows[1], 'instance id wins with surrounding whitespace');
  assert.equal(box._matchLocalMember(rows, 'laptop'), rows[1], 'display name, case-insensitive');
  assert.equal(box._matchLocalMember(rows, 'LAPTOP'), rows[1], 'display name, case-insensitive (upper)');
  assert.equal(box._matchLocalMember(rows, 'Box A'), rows[0], 'the FIRST display-name match wins');
  assert.equal(box._matchLocalMember(rows, 'BOX-2'), null, 'instance-id matching is EXACT (case-sensitive)');
  assert.equal(box._matchLocalMember(rows, 'nope'), null);
  assert.equal(box._matchLocalMember(rows, ''), null, 'a blank target matches nothing');
  assert.equal(box._matchLocalMember(null, 'Box A'), null, 'a non-array reads as no rows');
});

// =============================================================================================
// A brand-new hub session is no longer
// refused while its startup-task row is still committing. The proof stays the row: the lane awaits
// the live session's in-flight `_startupPersistence` (the SAME promise the create path owns) and
// reads the row again. No live session, a failed write, or a still-missing row is a refusal.
// =============================================================================================

test('the local lane awaits an async localSession proof before running', async () => {
  box._resetForTests();
  const calls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  box.configure(localOriginDeps({
    localSession: async (id) => { await gate; return id === 's1' ? { id: 's1' } : null; },
    runLocalOp: async (...args) => { calls.push(args); return { ok: true }; },
  }));
  const pending = box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'Box A' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, [], 'nothing runs before the proof settles');
  release();
  assert.deepEqual(await pending, { ok: true });
  assert.equal(calls.length, 1);

  box._resetForTests();
  calls.length = 0;
  box.configure(localOriginDeps({ localSession: async () => null, runLocalOp: async (...args) => { calls.push(args); return { ok: true }; } }));
  const refused = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'Box A' });
  assert.equal(refused.error.code, 'caller_session_not_on_machine');
  assert.deepEqual(calls, []);
});

test('createLocalSessionProof reads the row, awaits a live in-flight write, and refuses otherwise', async () => {
  const rows = new Map([['old', { id: 'old' }]]);
  const live = new Map();
  let reads = 0;
  const proof = box.createLocalSessionProof({
    getStartupTask: (id) => { reads += 1; return rows.get(id) || null; },
    liveSession: (id) => live.get(id),
  });

  // An existing row is the proof; no live session is consulted.
  assert.deepEqual(await proof('old'), { id: 'old' });

  // A brand-new tab: no row yet, write in flight -> resolves once the write lands.
  let land;
  live.set('new', { _startupPersistence: new Promise((r) => { land = r; }) });
  const waiting = proof('new');
  await new Promise((r) => setImmediate(r));
  rows.set('new', { id: 'new' });
  land(true);
  assert.deepEqual(await waiting, { id: 'new' });

  // No row and no live session (a mirrored remote id) -> null, with no await.
  assert.equal(await proof('mirror'), null);
  // A live session with no in-flight write and no row -> null.
  live.set('plain', {});
  assert.equal(await proof('plain'), null);
  // The write reported failure (false) or rejected -> null.
  live.set('f1', { _startupPersistence: Promise.resolve(false) });
  assert.equal(await proof('f1'), null);
  live.set('f2', { _startupPersistence: Promise.reject(new Error('disk')) });
  assert.equal(await proof('f2'), null);
  // The write settled but the row is still absent -> null (the row is the only proof).
  live.set('f3', { _startupPersistence: Promise.resolve(true) });
  assert.equal(await proof('f3'), null);
  // An empty id never reads anything.
  const before = reads;
  assert.equal(await proof(''), null);
  assert.equal(reads, before);
});

// =============================================================================================
// The LOCAL-ORIGIN lane
// skips the caller-session proof for a MACHINE-SCOPED relay op — a fan-out leg carries no session
// at all (`localSession('')` can never prove anything), while every other op keeps today's guard.
// =============================================================================================

test('a machine-scoped relay op takes the local-origin lane with no caller session; every other op keeps the guard', async () => {
  box._resetForTests();
  const calls = [];
  let localSessionCalls = 0;
  box.configure(makeDeps({
    selfIdentity: () => SELF,
    localMembers: () => [BOX_A],
    localSession: (id) => {
      localSessionCalls += 1;
      return id === 's1' ? { id: 's1' } : null;
    },
    runLocalOp: async (...args) => { calls.push(args); return { ok: true, result: { legs: 1 } }; },
  }));

  const args = { v: 1, operation: 'memory.search', payload: { query: 'Orion', limit: 5 } };
  const result = await box.call({ callerSessionId: '', op: 'population.member_read', args, machine: 'Box A' });
  assert.equal(localSessionCalls, 0, 'the machine-scoped op never consults localSession');
  assert.equal(calls.length, 1, 'it runs locally, exactly once');
  assert.equal(calls[0][0], 'relay.population.member_read', 'carried as its relay form');
  assert.deepEqual(calls[0][1], { target: 'box-1', args });
  assert.deepEqual(calls[0][2], { machineInstanceId: 'hub-self', callerSessionId: '', via: 'local-origin' });
  assert.deepEqual(result, { ok: true, result: { legs: 1 } }, 'the verdict is resolved verbatim');
  assert.equal(box.pendingCount(), 0, 'nothing went on the wire');

  // UNCHANGED for every other op: the local-session proof still gates the lane, and an empty session
  // is still refused by name.
  calls.length = 0;
  localSessionCalls = 0;
  const exec = await box.call({ callerSessionId: '', op: 'exec', args: { command: 'true' }, machine: 'Box A' });
  assert.equal(localSessionCalls, 1, 'a session-scoped op still asks for the proof');
  assert.equal(exec.ok, false);
  assert.equal(exec.error.code, 'caller_session_not_on_machine');
  assert.deepEqual(calls, [], 'and runs nothing');

  // The machine-scoped op is the ONLY member of the list, and it is relayable (the box lane needs both).
  assert.deepEqual(MACHINE_SCOPED_RELAY_OPS, ['population.member_read', 'population.interest', 'population.directory_announce', 'population.directory_read',
    'group.push', 'group.digest', 'group.close_members', // + session-group replication
    'session_index.transfer']); // + session-index transfer
  assert.ok(RELAYABLE_OPS.includes('population.member_read'), 'the op is carried by the relay lane');
});

// =============================================================================================
// The local-origin lane is
// DIALER-ONLY. A box's registry row for a sibling is the HUB's forward URL copied from the hub (a
// `http://<sibling>.localhost:<port>` URL) and a box cannot dial it (connection refused), while the
// hub relay reaches the same machine. So a machine that
// HAS a connected hub relays — `exec` and the machine-scoped member read alike — and only a machine
// with no hub of its own (the dialer) runs a sibling's op locally.
// =============================================================================================

test('with a connected hub a sibling is relayed, never run locally — registry row or not', async () => {
  box._resetForTests();
  const calls = [];
  box.configure(makeDeps({
    selfIdentity: () => SELF,
    // The MEASURED shape: the box's own registry lists the sibling as an enabled row...
    localMembers: () => [BOX_A],
    // ...and a session of this machine exists, so the local lane's own proof would pass if it were taken.
    localSession: (id) => (id === 's1' ? { id: 's1' } : null),
    runLocalOp: async (...args) => { calls.push(args); return { ok: true, result: { local: true } }; },
  }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' });

  const execArgs = { command: 'true' };
  const pendingExec = box.call({ callerSessionId: 's1', op: 'exec', args: execArgs, machine: BOX_A.instanceId });
  await tick();
  assert.equal(ws.sent.length, 1, 'the exec frame went on the hub link');
  assert.equal(ws.sent[0].op, 'relay.exec', 'carried as the relay op, not run locally');
  assert.deepEqual(ws.sent[0].args, { target: BOX_A.instanceId, args: execArgs });
  assert.deepEqual(calls, [], 'runLocalOp is never consulted while a hub is connected');
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { via: 'hub' } });
  assert.equal((await pendingExec).result.via, 'hub');

  const legArgs = { v: 1, operation: 'memory.search', payload: { query: 'Orion', limit: 5 } };
  const pendingLeg = box.call({ callerSessionId: '', op: 'population.member_read', args: legArgs, machine: BOX_A.instanceId });
  await tick();
  assert.equal(ws.sent.length, 2, 'the fan-out leg also went on the hub link');
  assert.equal(ws.sent[1].op, 'relay.population.member_read');
  assert.deepEqual(ws.sent[1].args, { target: BOX_A.instanceId, args: legArgs });
  assert.equal(ws.sent[1].callerSessionId, '', 'a machine-scoped leg carries no caller session');
  assert.deepEqual(calls, [], 'still nothing ran locally');
  box.noteResponse({ rid: ws.sent[1].rid, ok: true, result: { ok: true, result: { results: [] } } });
  assert.equal((await pendingLeg).result.ok, true);
  assert.equal(box.pendingCount(), 0, 'nothing is left pending');
});

test('with NO connected hub the local-origin lane is unchanged (the dialer runs its own rows)', async () => {
  box._resetForTests();
  const calls = [];
  box.configure(makeDeps({
    selfIdentity: () => SELF,
    localMembers: () => [BOX_A],
    localSession: (id) => (id === 's1' ? { id: 's1' } : null),
    runLocalOp: async (...args) => { calls.push(args); return { ok: true, result: { local: true } }; },
  }));

  const result = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: BOX_A.instanceId });
  assert.equal(calls.length, 1, 'the dialer still runs the sibling op locally');
  assert.equal(calls[0][0], 'relay.exec');
  assert.deepEqual(result, { ok: true, result: { local: true } });
  assert.equal(box.pendingCount(), 0, 'no WS frame was queued');
});

// The LANE-PARITY table, moved to tests/hub-bridge-ext-caller.test.js (whose fixtures drive box.call with
// injected peerRows/localMembers), keeping this file under the 1500-line cap. It uses `makeDeps` from
// tests/helpers/hub-bridge-box-fakes.js and the REAL adapter (lib/machine-ref.js).
//
// The keep-awake refusal-site cases
// (a hold open → `peer_restarting`) live in tests/hub-bridge-restart-refusal.test.js: this file sits at
// 1482/1500 lines (lint/file-size.config.json maxFileLines), so they were hosted beside the helper's
// unit tests, driving the SAME box + fakes rather than pushing this one over the cap.
