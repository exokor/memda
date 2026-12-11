'use strict';

// "an op addressed to machine X runs on X, or is refused with a named code — never on
// another machine". A live incident sent `POST /api/hub-bridge/call` with
// `{op:'exec', args:{machine:'<id of S>'}}`: the stray `args.machine` was ignored, the session's
// creator hub was chosen, and the command ran on a THIRD machine. Four independent holes are pinned
// here:
//
//   `machine`/`target` left INSIDE `args` is refused `machine_arg_misplaced` before any lane is
//       chosen (lib/hub-bridge-box.js `call` -> `_misplacedRoutingKey`), with an explicit allow-list
//       for the ops whose own arg schema owns `target` (`relay.*`, PROGRAM_OPS).
//   a `machine` display name SEVERAL connected hubs share is `hub_ambiguous`, never the first
//       hit; an exact instance id still wins (lib/hub-bridge-box.js `_matchHub`).
//   a relay target that resolves to THIS machine runs locally ONLY by exact instance id; a self
//       match by display name / base label / relay label / the `coordinator` role refuses
//       `relay_target_ambiguous_self`, and the resolver's `via` is recorded (lib/hub-bridge-relay-ops.js
//       `createRelayOp`).
//   the relay forward body NAMES its target (`target`), and `handleRelay` refuses 409
//       `relay_target_mismatch` when the name is not this machine — running nothing
//       (lib/api/hub-bridge.js). A body with no `target` (an older sender) keeps today's behaviour.
//   +   `servedBy`: every successful dispatcher reply names the machine that ran the op, and the box
//       passes it through to the caller.
//
// The fakes are the minimal hygiene-compliant set tests/hub-bridge-peer-shard.test.js uses (env in
// before()/after(), a capture-only timer harness, a fake hub socket in its own temp data dir).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const box = require('../lib/hub-bridge-box');
const boxApi = require('../lib/api/hub-bridge');
const hubBridge = require('../lib/hub-bridge');
const hubBridgeOps = require('../lib/hub-bridge-ops');
const continuity = require('../lib/machine-identity-continuity');
// The on-demand receiver and the sender-side name resolver — the consumers of that same durable
// alias graph.
const demandApi = require('../lib/api/hub-bridge-demand');
const demand = require('../lib/hub-bridge-demand');
const { assignmentDigest } = require('../lib/population-contract');
const { PEER_CONTROL_SCOPE } = require('../lib/auth-rules');
const { poolRelayAuth, withCoordinator } = require('./helpers/peer-proof-fixture');

// The durable alias graph is process-global, so every test that seeds
// it must forget it again (`continuity._resetForTests()` runs in beforeEach). `recordAlias` takes the
// owner surface as an argument; this is the store stub the module names — the three ops it calls are
// `aliasRecord`, `aliasList` and `successorRekey`. The list is LIVE because the module REBUILDS its whole
// mirror from `aliasList` after every write, so a stub that answered a fixed single row would hide the
// other machines' proofs (exactly what a real store would not do).
const OLD_ID = 'ctm-box-a-LOCAL-3456';
function aliasStore() {
  const aliases = [];
  return {
    aliases,
    db: {
      hubRoleStoreMutate: async (op) => {
        if (op === 'aliasRecord') return { alias: {}, replayed: false };
        if (op === 'aliasList') return { aliases };
        if (op === 'successorRekey') return { changed: { responsibilities: [] } };
        return {};
      },
    },
  };
}

/** Record one proven edge through the module's own entry point (proof defaults to this machine's own). */
async function seedAlias(store, priorId, successorId, proof = 'self', at = store.aliases.length + 1) {
  store.aliases.push({ priorId, successorId, provenAt: at });
  await continuity.recordAlias({ priorId, successorId, proof, at, db: store.db });
}

let tmpDir = '';
let savedEnv = null;
let clock = 1_000_000;
let uuidSeq = 0;
const SELF_ID = 'box-a';
const HUB_ID = 'hub-A';

test.before(() => {
  savedEnv = {
    CTM_HUB_BRIDGE: process.env.CTM_HUB_BRIDGE,
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
    CTM_PEER_DIRECT: process.env.CTM_PEER_DIRECT,
  };
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-target-pin-'));
  process.env.CTM_HUB_BRIDGE = '1';
  process.env.CTM_DATA_DIR = tmpDir;
});

test.after(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // expected: the temp dir may already be gone — a cleanup failure is not a test failure
  }
});

test.beforeEach(async () => {
  clock = 1_000_000;
  uuidSeq = 0;
  hubBridge._resetForTests();
  continuity._resetForTests();
  await box._resetForTests();
});

// --- fakes ---------------------------------------------------------------------------------------

class FakeHubSocket extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.readyState = 1;
  }
  send(raw) {
    const frame = JSON.parse(raw);
    this.sent.push(frame);
    if (typeof this.onSend === 'function') this.onSend(frame);
  }
  close() { this.readyState = 3; this.emit('close'); }
}

/** A capture-only timer harness: no pending timer can outlive a test (the box's deadline never fires). */
function baseDeps(overrides = {}) {
  return {
    setTimeoutFn: () => 0,
    clearTimeoutFn: () => {},
    randomUUID: () => `rid-${++uuidSeq}`,
    dataDir: tmpDir,
    now: () => clock,
    // Hermetic: no name space is assembled outside this file's own rows, so `machine` matches only a
    // connected hub's exact id / display name (the two hub-matching rules).
    canonicalTarget: () => null,
    demand: async () => null,
    resolveDemandTarget: async () => null,
    selfIdentity: () => ({ instanceId: SELF_ID, displayName: 'This Box' }),
    ...overrides,
  };
}

/** Let a `call()` get as far as putting its frame on the wire. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

// =============================================================================================
// A routing key left inside `args` is refused before any lane is chosen
// =============================================================================================

test('`machine` inside args is machine_arg_misplaced and NOTHING is sent on any link', async () => {
  // REAL timers here (the other tests arm nothing): before the fix the frame reaches the hub and this
  // call waits out its deadline, so the failure is the assert below rather than a 60 s test timeout.
  box.configure(baseDeps({ setTimeoutFn: setTimeout, clearTimeoutFn: clearTimeout }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: HUB_ID, hubDisplayName: 'Hub One' });

  const out = await box.call({
    callerSessionId: 'sess-1',
    op: 'exec',
    args: { machine: HUB_ID, command: 'hostname; id -un' },
    deadlineMs: 250,
  });

  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'machine_arg_misplaced');
  assert.match(out.error.message, /'machine' is a routing key/);
  assert.equal(ws.sent.length, 0, 'no frame was put on any link');
  assert.equal(box.pendingCount(), 0, 'no pending request was minted either');
});

test('probe: `target` inside args is misplaced for an op that does not own the key', async () => {
  box.configure(baseDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: HUB_ID, hubDisplayName: 'Hub One' });

  const out = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: { target: 'sess-x', command: 'true' } });
  assert.equal(out.error.code, 'machine_arg_misplaced');
  assert.match(out.error.message, /'target' is a routing key/);
  assert.equal(ws.sent.length, 0);
});

test('probe: `machine` is never legitimate inside args — not even on a relay.* op', async () => {
  box.configure(baseDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: HUB_ID, hubDisplayName: 'Hub One' });

  const out = await box.call({ callerSessionId: 'sess-1', op: 'relay.exec', args: { machine: 'x', args: {} } });
  assert.equal(out.error.code, 'machine_arg_misplaced', 'the allow-list covers `target`, never `machine`');
  assert.equal(ws.sent.length, 0);
});

test('allow-list: a PROGRAM_OP keeps its own `args.target` (it names a SESSION, not a machine)', async () => {
  box.configure(baseDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: HUB_ID, hubDisplayName: 'Hub One' });

  const pending = box.call({
    callerSessionId: 'sess-1',
    op: 'program.deliver',
    machine: HUB_ID,
    args: { delivery_id: 'd-1', target: 'sess-x', text: 'hi', program_id: 'p-1' },
    deadlineMs: 5000,
  });
  await flush();

  assert.equal(ws.sent.length, 1, 'the frame went out — the op owns `args.target`');
  assert.equal(ws.sent[0].op, 'program.deliver');
  assert.equal(ws.sent[0].args.target, 'sess-x', 'the session id survives verbatim');
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { ok: true } });
  assert.deepEqual((await pending).result, { ok: true });
});

test('allow-list: a relay.* op keeps its own `args.target`', async () => {
  box.configure(baseDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: HUB_ID, hubDisplayName: 'Hub One' });

  const pending = box.call({ callerSessionId: 'sess-1', op: 'relay.landing.forward', machine: HUB_ID, args: { target: 'sess-x', args: {} }, deadlineMs: 5000 });
  await flush();
  assert.equal(ws.sent.length, 1, 'relay.* is on the allow-list: the frame left');
  assert.equal(ws.sent[0].args.target, 'sess-x');
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: null });
  const out = await pending;
  assert.equal(out.ok, true);
});

test('probe: a non-object `args` is not a routing-key carrier', async () => {
  box.configure(baseDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: HUB_ID, hubDisplayName: 'Hub One' });

  for (const args of [null, 'machine', 7, ['machine']]) {
    const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args, machine: HUB_ID, deadlineMs: 5000 });
    await flush();
    assert.equal(ws.sent.at(-1).op, 'exec', `args=${JSON.stringify(args)} still reaches the lane`);
    box.noteResponse({ rid: ws.sent.at(-1).rid, ok: true, result: null });
    await pending;
  }
  assert.equal(ws.sent.length, 4, 'nothing was refused by the misplaced-key guard');
});

// =============================================================================================
// A display name two connected hubs share is ambiguous; an exact id wins
// =============================================================================================

test('two hubs matching only by display name -> hub_ambiguous, and nothing is sent', async () => {
  box.configure(baseDeps());
  const wsA = new FakeHubSocket();
  const wsB = new FakeHubSocket();
  box.noteHello(wsA, { hubInstanceId: 'hub-A', hubDisplayName: 'Twin' });
  box.noteHello(wsB, { hubInstanceId: 'hub-B', hubDisplayName: 'Twin' });

  for (const wanted of ['Twin', 'twin', '  TWIN  ']) {
    const out = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'true' }, machine: wanted });
    assert.equal(out.ok, false, `${wanted}: refused`);
    assert.equal(out.error.code, 'hub_ambiguous');
    assert.match(out.error.message, /hub-A/);
    assert.match(out.error.message, /hub-B/);
  }
  assert.equal(wsA.sent.length + wsB.sent.length, 0, 'nothing was sent to either tied hub');
});

test('an EXACT instance id wins over the display-name tie', async () => {
  box.configure(baseDeps());
  const wsA = new FakeHubSocket();
  const wsB = new FakeHubSocket();
  box.noteHello(wsA, { hubInstanceId: 'hub-A', hubDisplayName: 'Twin' });
  box.noteHello(wsB, { hubInstanceId: 'hub-B', hubDisplayName: 'Twin' });

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'true' }, machine: 'hub-B', deadlineMs: 5000 });
  await flush();

  assert.equal(wsA.sent.length, 0, 'the other tied hub was not dialled');
  assert.equal(wsB.sent.length, 1);
  box.noteResponse({ rid: wsB.sent[0].rid, ok: true, result: { via: 'hub-B' } });
  assert.deepEqual((await pending).result, { via: 'hub-B' });
});

test('probe: a display name only ONE hub carries is still matched (no false ambiguity)', async () => {
  box.configure(baseDeps());
  const wsA = new FakeHubSocket();
  const wsB = new FakeHubSocket();
  box.noteHello(wsA, { hubInstanceId: 'hub-A', hubDisplayName: 'Twin' });
  box.noteHello(wsB, { hubInstanceId: 'hub-B', hubDisplayName: 'Other' });

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'true' }, machine: 'Other', deadlineMs: 5000 });
  await flush();
  assert.equal(wsA.sent.length, 0);
  assert.equal(wsB.sent.length, 1);
  box.noteResponse({ rid: wsB.sent[0].rid, ok: true, result: null });
  await pending;
});

// =============================================================================================
// servedBy — the CONTROL lane names its executor
// =============================================================================================

test('a successful /call reply carries servedBy = the machine that RAN the op', async () => {
  box.configure(baseDeps());
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: HUB_ID, displayName: 'Hub One' }),
    getMirrorSessionMachine: () => ({ machineInstanceId: SELF_ID, machineName: 'This Box' }),
    now: () => clock,
    decide: () => ({ allow: true, via: 'trust' }),
    audit: () => {},
  });
  hubBridge.registerOp('exec', { tier: 'exec', run: async () => ({ stdout: 'hub\n' }) });

  // The hub's own dispatcher answers every frame the box puts on the wire — the real CONTROL round trip.
  const ws = new FakeHubSocket();
  ws.onSend = (frame) => {
    hubBridge.handleRequest(
      { kind: 'control', machineInstanceId: SELF_ID, machineName: 'This Box' },
      { v: 1, rid: frame.rid, op: frame.op, args: frame.args, callerSessionId: frame.callerSessionId },
      (reply) => box.noteResponse(reply),
    ).catch(() => {});
  };
  box.noteHello(ws, { hubInstanceId: HUB_ID, hubDisplayName: 'Hub One' });

  const out = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: HUB_ID, deadlineMs: 5000 });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(out.result, { stdout: 'hub\n' });
  assert.equal(out.servedBy, HUB_ID, 'the reply names the machine that ran the op');
});

test('probe: a reply WITHOUT servedBy is unchanged (the field is strictly additive)', async () => {
  box.configure(baseDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: HUB_ID, hubDisplayName: 'Hub One' });

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'true' }, machine: HUB_ID, deadlineMs: 5000 });
  await flush();
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { via: 'x' } });
  const out = await pending;
  assert.deepEqual(out, { ok: true, result: { via: 'x' } }, 'no servedBy key appears out of nowhere');

  const failed = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'true' }, machine: HUB_ID, deadlineMs: 5000 });
  await flush();
  box.noteResponse({ rid: ws.sent.at(-1).rid, ok: false, error: { code: 'op_failed', message: 'boom' } });
  const refusal = await failed;
  assert.equal(refusal.error.code, 'op_failed');
  assert.equal(Object.prototype.hasOwnProperty.call(refusal, 'servedBy'), false, 'a refusal never carries servedBy');
});

// =============================================================================================
// The RELAY route pins its target
// =============================================================================================

let apiBody = null;
let apiReply = null;
function sendApiReply(res, statusCode, payload) { apiReply = { statusCode, payload }; }
async function callRoute(handler) {
  apiReply = null;
  await handler({ method: 'POST', __body: apiBody, ctmAuth: poolRelayAuth(HUB_ID) }, {});
  return apiReply;
}

function relayBody(overrides = {}) {
  return {
    v: 1,
    op: 'machine.state',
    args: {},
    actor: { machineInstanceId: 'box-a', machineName: 'Box A', callerSessionId: 's1' },
    via: { hubInstanceId: HUB_ID },
    ...overrides,
  };
}

test.before(() => {
  boxApi.configure({ readJsonRequestBody: async () => apiBody, sendJsonResponse: sendApiReply });
});

function configureTargetHub() {
  const runs = [];
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: HUB_ID, displayName: 'Hub One' }),
    now: () => clock,
    decide: () => ({ allow: true, via: 'trust' }),
    audit: () => {},
  });
  hubBridge.registerOp('machine.state', { tier: 'read', run: async () => { runs.push(1); return { state: 'ok' }; } });
  return runs;
}

function configureRelayTargetApi() {
  boxApi.configure({
    readJsonRequestBody: async () => apiBody,
    sendJsonResponse: sendApiReply,
    access: { trustFor: () => 'ask' },
  });
}

test('a relay body whose `target` is NOT this machine -> 409 relay_target_mismatch, and the op NEVER runs', async () => {
  const runs = configureTargetHub();
  configureRelayTargetApi();

  apiBody = relayBody({ target: 'machine-B' });
  const res = await withCoordinator(HUB_ID, () => callRoute(boxApi.handleRelay));

  assert.equal(res.statusCode, 409, 'the pin is a 409, like the peer lane\'s');
  assert.equal(res.payload.ok, false);
  assert.equal(res.payload.error.code, 'relay_target_mismatch');
  assert.match(res.payload.error.message, new RegExp(HUB_ID));
  assert.equal(runs.length, 0, 'runLocalOp was NEVER called for a frame addressed elsewhere');
});

test('probe: the pin runs BEFORE the op lookup (an unknown op + mismatch is still the 409)', async () => {
  const runs = configureTargetHub();
  configureRelayTargetApi();

  apiBody = relayBody({ op: 'no.such.op', target: 'machine-B' });
  const res = await withCoordinator(HUB_ID, () => callRoute(boxApi.handleRelay));
  assert.equal(res.statusCode, 409);
  assert.equal(res.payload.error.code, 'relay_target_mismatch');
  assert.equal(runs.length, 0);

  apiBody = relayBody({ op: 'no.such.op' });
  const noTarget = await withCoordinator(HUB_ID, () => callRoute(boxApi.handleRelay));
  assert.equal(noTarget.payload.error.code, 'relay_op_not_allowed', 'with no target the op guard is today\'s');
});

test('probe: a NON-STRING target is a mismatch; the matching id and an absent target are today\'s behaviour', async () => {
  const runs = configureTargetHub();
  configureRelayTargetApi();

  apiBody = relayBody({ target: 42 });
  const bad = await withCoordinator(HUB_ID, () => callRoute(boxApi.handleRelay));
  assert.equal(bad.statusCode, 409);
  assert.equal(bad.payload.error.code, 'relay_target_mismatch');
  assert.equal(runs.length, 0);

  apiBody = relayBody({ target: HUB_ID });
  const pinned = await withCoordinator(HUB_ID, () => callRoute(boxApi.handleRelay));
  assert.equal(pinned.statusCode, 200, 'the frame names THIS machine');
  assert.equal(pinned.payload.ok, true);
  assert.equal(runs.length, 1);

  apiBody = relayBody(); // An older sender carries no `target` at all — today's behaviour.
  const untargeted = await withCoordinator(HUB_ID, () => callRoute(boxApi.handleRelay));
  assert.equal(untargeted.statusCode, 200);
  assert.equal(untargeted.payload.ok, true);
  assert.equal(runs.length, 2, 'mixed-version safe: a body with no target still runs here');
});

test('alias: a body naming a PROVEN earlier id of this machine runs here', async () => {
  const runs = configureTargetHub();
  configureRelayTargetApi();
  const store = aliasStore();
  await seedAlias(store, OLD_ID, HUB_ID);

  apiBody = relayBody({ target: OLD_ID });
  const res = await withCoordinator(HUB_ID, () => callRoute(boxApi.handleRelay));

  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.ok, true, 'a re-mint is invisible on the wire — the frame belongs here');
  assert.equal(runs.length, 1, 'the op ran');

  // …and the alias is the ONLY widening: an id no proof names is still the misroute the pin exists for.
  apiBody = relayBody({ target: 'ctm-some-third-machine' });
  const foreign = await withCoordinator(HUB_ID, () => callRoute(boxApi.handleRelay));
  assert.equal(foreign.statusCode, 409);
  assert.equal(foreign.payload.error.code, 'relay_target_mismatch');
  assert.equal(runs.length, 1, 'still nothing ran');
});

test('alias probe: an alias of a DIFFERENT machine does not open this one', async () => {
  const runs = configureTargetHub();
  configureRelayTargetApi();
  // Two machines' proofs coexist in one store: this machine re-minted OLD_ID -> HUB_ID, and a peer
  // re-minted ctm-other-OLD -> ctm-other-NEW. Only the first may open this pin.
  const store = aliasStore();
  await seedAlias(store, 'ctm-other-OLD', 'ctm-other-NEW', 'probe');
  await seedAlias(store, OLD_ID, HUB_ID);
  assert.equal(continuity.canonicalMachineId('ctm-other-OLD'), 'ctm-other-NEW');
  assert.equal(continuity.canonicalMachineId(OLD_ID), HUB_ID);

  apiBody = relayBody({ target: 'ctm-other-OLD' });
  const res = await withCoordinator(HUB_ID, () => callRoute(boxApi.handleRelay));
  assert.equal(res.statusCode, 409, 'another machine\'s alias is another machine');
  assert.equal(runs.length, 0);

  apiBody = relayBody({ target: OLD_ID });
  const mine = await withCoordinator(HUB_ID, () => callRoute(boxApi.handleRelay));
  assert.equal(mine.statusCode, 200);
  assert.equal(runs.length, 1);
});

// =============================================================================================
// The relay op's own resolver: self by exact id runs, any other self match refuses
// =============================================================================================

const RELAY_ACTOR_ID = 'box-caller';
const RELAY_SELF_ID = 'hub-self';
const RELAY_SELF_OLD_ID = 'hub-self-LOCAL-3456';
const RELAY_ROW_ID = 'machine-b';
const CALL_CTX = { machineInstanceId: RELAY_ACTOR_ID, callerSessionId: 'caller-session-1' };

function relayDeps(rows, overrides = {}) {
  const forwardCalls = [];
  const localCalls = [];
  const forward = async (request) => { forwardCalls.push(request); return { ok: true, status: 200, text: JSON.stringify({ ok: true, result: { ran: 'on-target' } }) }; };
  forward.calls = forwardCalls;
  const runLocalOp = async (op, args, ctx) => { localCalls.push({ op, args, ctx }); return { ok: true, result: { ran: 'locally' } }; };
  runLocalOp.calls = localCalls;
  return {
    machineRows: () => rows,
    selfInstanceId: () => RELAY_SELF_ID,
    selfDisplayName: () => 'Hub Self',
    forward,
    runLocalOp,
    access: { decideRelay: () => ({ allow: true, via: 'trust' }), relayTrust: () => 'ask' },
    ...overrides,
  };
}

test('a self match by DISPLAY NAME refuses relay_target_ambiguous_self and runs nothing locally', async () => {
  const rows = [
    { instanceId: RELAY_ACTOR_ID, displayName: 'Box Caller', enabled: true },
    { instanceId: RELAY_SELF_ID, displayName: 'Hub Self', enabled: true },
  ];
  const deps = relayDeps(rows);
  const op = hubBridgeOps.createRelayOp('exec', 'exec', deps);

  await assert.rejects(() => op.run({ target: 'Hub Self', args: { command: 'hostname' } }, CALL_CTX), (error) => {
    assert.equal(error.code, 'relay_target_ambiguous_self');
    assert.match(error.message, /instance id/);
    return true;
  });
  assert.equal(deps.runLocalOp.calls.length, 0, 'nothing ran locally');
  assert.equal(deps.forward.calls.length, 0, 'and nothing was forwarded either');
});

test('a self match by RELAY LABEL or the `coordinator` role refuses too', async () => {
  const rows = [
    { instanceId: RELAY_ACTOR_ID, displayName: 'Box Caller', enabled: true },
    { instanceId: RELAY_SELF_ID, displayName: 'Hub Self', enabled: true, peer: { relayOrigins: ['https://hubself.r.memda.sh'] } },
  ];

  const byLabel = relayDeps(rows);
  await assert.rejects(
    () => hubBridgeOps.createRelayOp('exec', 'exec', byLabel).run({ target: 'hubself', args: {} }, CALL_CTX),
    (error) => error.code === 'relay_target_ambiguous_self',
  );
  assert.equal(byLabel.runLocalOp.calls.length, 0);

  const byRole = relayDeps(rows, { coordinatorId: () => RELAY_SELF_ID });
  await assert.rejects(
    () => hubBridgeOps.createRelayOp('exec', 'exec', byRole).run({ target: 'coordinator', args: {} }, CALL_CTX),
    (error) => error.code === 'relay_target_ambiguous_self',
  );
  assert.equal(byRole.runLocalOp.calls.length, 0);
});

test('a self match by EXACT instance id still runs locally with via relay:self', async () => {
  const rows = [
    { instanceId: RELAY_ACTOR_ID, displayName: 'Box Caller', enabled: true },
    { instanceId: RELAY_SELF_ID, displayName: 'Hub Self', enabled: true },
  ];
  const deps = relayDeps(rows);
  const result = await hubBridgeOps.createRelayOp('exec', 'exec', deps).run({ target: RELAY_SELF_ID, args: { command: 'hostname' } }, CALL_CTX);

  assert.deepEqual(result, { ran: 'locally' });
  assert.equal(deps.runLocalOp.calls.length, 1);
  assert.equal(deps.runLocalOp.calls[0].ctx.via, 'relay:self');
  assert.equal(deps.runLocalOp.calls[0].ctx.resolveVia, 'id', 'the resolver provenance is recorded');
  assert.equal(deps.forward.calls.length, 0);
});

test('the relay forward body carries the resolved `target` and the resolver provenance', async () => {
  const rows = [
    { instanceId: RELAY_ACTOR_ID, displayName: 'Box Caller', enabled: true },
    { instanceId: RELAY_ROW_ID, displayName: 'Box B', enabled: true },
  ];
  const deps = relayDeps(rows);
  await hubBridgeOps.createRelayOp('fs.read', 'read', deps).run({ target: 'Box B', args: { path: '/etc/hosts' } }, CALL_CTX);

  const body = JSON.parse(deps.forward.calls[0].body);
  assert.equal(body.target, RELAY_ROW_ID, 'the frame names the machine it is addressed to');
  assert.equal(body.via.hubInstanceId, RELAY_SELF_ID);
  assert.equal(body.via.resolvedVia, 'display', 'how the name resolved is recorded');
});

test('probe: a self row that is NOT in the member rows still resolves to THIS machine and refuses', async () => {
  // The relay's roster EXCLUDES this machine normally, so a self match can only arrive through the
  // `opts.self` candidate — the display name is the collision case, and it must refuse, not forward.
  const rows = [{ instanceId: RELAY_ACTOR_ID, displayName: 'Box Caller', enabled: true }];
  const deps = relayDeps(rows);
  await assert.rejects(
    () => hubBridgeOps.createRelayOp('exec', 'exec', deps).run({ target: 'Hub Self', args: {} }, CALL_CTX),
    (error) => error.code === 'relay_target_ambiguous_self',
  );
  assert.equal(deps.runLocalOp.calls.length, 0);
  assert.equal(deps.forward.calls.length, 0);
});

test('alias: a roster row carrying this machine\'s RETIRED id runs locally, not forwarded', async () => {
  // This machine re-minted RELAY_SELF_ID from RELAY_SELF_OLD_ID, and the member roster still lists the
  // retired row. `OLD` resolves by EXACT id, so `via === 'id'` holds — it must land on the same local
  // run the current id would, never on a forward leg addressed to this machine itself.
  const rows = [
    { instanceId: RELAY_ACTOR_ID, displayName: 'Box Caller', enabled: true },
    { instanceId: RELAY_SELF_OLD_ID, displayName: 'Hub Self (stale row)', enabled: true },
  ];
  const store = aliasStore();
  await seedAlias(store, RELAY_SELF_OLD_ID, RELAY_SELF_ID);
  const deps = relayDeps(rows);
  const result = await hubBridgeOps.createRelayOp('exec', 'exec', deps).run({ target: RELAY_SELF_OLD_ID, args: { command: 'hostname' } }, CALL_CTX);

  assert.deepEqual(result, { ran: 'locally' });
  assert.equal(deps.runLocalOp.calls.length, 1);
  assert.equal(deps.runLocalOp.calls[0].ctx.via, 'relay:self');
  assert.equal(deps.runLocalOp.calls[0].ctx.resolveVia, 'id', 'an exact id is still via:id, alias or not');
  assert.equal(deps.forward.calls.length, 0, 'never forwards to itself under a retired id');
});

test('alias probe: a retired id belonging to ANOTHER machine is still forwarded, and a NAME match stays ambiguous', async () => {
  const rows = [
    { instanceId: RELAY_ACTOR_ID, displayName: 'Box Caller', enabled: true },
    { instanceId: 'ctm-other-OLD', displayName: 'Other Box', enabled: true },
    { instanceId: RELAY_SELF_OLD_ID, displayName: 'Hub Self (retired row)', enabled: true },
  ];
  const store = aliasStore();
  await seedAlias(store, 'ctm-other-OLD', 'ctm-other-NEW', 'probe');
  await seedAlias(store, RELAY_SELF_OLD_ID, RELAY_SELF_ID);

  const foreign = relayDeps(rows);
  const forwarded = await hubBridgeOps.createRelayOp('exec', 'exec', foreign).run({ target: 'ctm-other-OLD', args: {} }, CALL_CTX);
  assert.deepEqual(forwarded, { ran: 'on-target' }, 'another machine\'s alias is another machine');
  assert.equal(foreign.runLocalOp.calls.length, 0);
  assert.equal(JSON.parse(foreign.forward.calls[0].body).target, 'ctm-other-OLD', 'forwarded under the id the caller named');

  // The alias rule must NOT soften the self-match refusal: a display NAME that happens to canonicalize to this machine is
  // still the collision, because `via` is `display`, not `id`.
  const byName = relayDeps(rows);
  await assert.rejects(
    () => hubBridgeOps.createRelayOp('exec', 'exec', byName).run({ target: 'Hub Self', args: {} }, CALL_CTX),
    (error) => error.code === 'relay_target_ambiguous_self',
  );
  assert.equal(byName.runLocalOp.calls.length, 0);
  assert.equal(byName.forward.calls.length, 0);
});

test('failure path: a NON-2xx body that IS a refusal rides out under its OWN code, not machine_unreachable', async () => {
  const rows = [
    { instanceId: RELAY_ACTOR_ID, displayName: 'Box Caller', enabled: true },
    { instanceId: RELAY_ROW_ID, displayName: 'Box B', enabled: true },
  ];

  const pinned = relayDeps(rows, {
    forward: async () => ({ ok: true, status: 409, text: JSON.stringify({ ok: false, error: { code: 'relay_target_mismatch', message: 'target must name this machine exactly' } }) }),
  });
  await assert.rejects(() => hubBridgeOps.createRelayOp('exec', 'exec', pinned).run({ target: RELAY_ROW_ID, args: {} }, CALL_CTX), (error) => {
    assert.equal(error.code, 'relay_target_mismatch', 'the receiver\'s named code is not flattened to machine_unreachable');
    assert.equal(error.message, 'target must name this machine exactly');
    assert.equal(error.targetRefusal.code, 'relay_target_mismatch');
    return true;
  });

  // A non-refusal body, and an unreadable one, keep the status-only codes they have today.
  const opaque = relayDeps(rows, { forward: async () => ({ ok: true, status: 500, text: '<html>oops</html>' }) });
  await assert.rejects(() => hubBridgeOps.createRelayOp('exec', 'exec', opaque).run({ target: RELAY_ROW_ID, args: {} }, CALL_CTX), (error) => {
    assert.equal(error.code, 'machine_unreachable');
    assert.match(error.message, /HTTP 500/);
    return true;
  });

  const plain = relayDeps(rows, { forward: async () => ({ ok: true, status: 503, text: JSON.stringify({ busy: true }) }) });
  await assert.rejects(() => hubBridgeOps.createRelayOp('exec', 'exec', plain).run({ target: RELAY_ROW_ID, args: {} }, CALL_CTX), (error) => {
    assert.equal(error.code, 'machine_unreachable');
    assert.match(error.message, /HTTP 503/);
    return true;
  });

  const transport = relayDeps(rows, { forward: async () => ({ ok: false, error: 'ECONNREFUSED' }) });
  await assert.rejects(() => hubBridgeOps.createRelayOp('exec', 'exec', transport).run({ target: RELAY_ROW_ID, args: {} }, CALL_CTX), (error) => {
    assert.equal(error.code, 'machine_unreachable');
    assert.match(error.message, /ECONNREFUSED/);
    return true;
  });
});

// =============================================================================================
// OLD-ID REFERENCES RESOLVE TO THE MACHINE UNDER ITS NEW ID.
//
// A genuine re-key moves the `machines` row and the pool member to `new` and records the proof
// `old -> new` in `machine_id_aliases`. A reference that still names `old` (a caller attesting its
// retired id on the demand lane; a `machine` name the sender resolves) must land on `new`, never go
// dark. With no proof recorded canonicalMachineId(id) is id, so every no-alias case is byte-for-byte
// today's behaviour.
//
// Tier: unit. The demand ROUTE handler (lib/api/hub-bridge-demand.js) and the sender resolver
// (lib/hub-bridge-demand.js#resolveNamedTarget) are driven with injected deps; the durable alias graph
// is seeded through the module's own write path (`recordAlias`) exactly like the fixtures above.
// =============================================================================================

const DEMAND_SELF = 'ctm-demand-self';
const DEMAND_NEW = 'ctm-demand-box-new';
const DEMAND_OLD = 'ctm-demand-box-old';
const DEMAND_BEARER = 'pool-bearer-1';
const DEMAND_ASSIGNMENT = Object.freeze({ poolId: 'prg', authorityId: 'auth', revision: 1, coordinatorIds: ['ctm-coord'] });

/** One machines row as the registry returns it, with a dialable url so `_rowBase` is non-empty. */
function demandRow(instanceId) {
  return { instanceId, displayName: instanceId, url: 'http://127.0.0.1:9', enabled: 1, health: 'reachable' };
}

/** A request whose attested peer id is `presented` and whose target header is this machine. */
function demandRequestFor(presented) {
  return {
    ctmAuth: { authenticated: true, scopes: new Set([PEER_CONTROL_SCOPE]), peerInstanceId: presented },
    headers: {
      authorization: `Bearer ${DEMAND_BEARER}`,
      [demand.TARGET_HEADER]: DEMAND_SELF,
      [demand.ASSIGNMENT_HEADER]: assignmentDigest(DEMAND_ASSIGNMENT),
    },
    _body: {
      v: demand.BRIDGE_VERSION, rid: 'rid-demand-1', callerSessionId: 'sess-caller', op: 'noop', args: {},
      deadlineMs: 1000, targetInstanceId: DEMAND_SELF,
    },
  };
}

/** Drive the REAL `handleDemand` with injected deps; capture the reply and the dispatcher identity. */
async function runDemandCase(presented) {
  const db = { listMachineRows: () => [demandRow(DEMAND_NEW)] };
  const pool = { isCurrent: (bearer) => bearer === DEMAND_BEARER, isMember: (id) => id === DEMAND_NEW, poolId: () => 'prg' };
  let reply = null;
  let dispatchedIdentity = null;
  const originalRequest = hubBridge.handleRequest;
  const originalOps = hubBridge.listOps;
  hubBridge.listOps = () => ['noop'];
  hubBridge.handleRequest = async (identity, sentFrame, send) => {
    dispatchedIdentity = identity;
    send({ type: 'hub-bridge-response', v: 1, rid: sentFrame.rid, ok: true, result: { ran: true } });
  };
  try {
    demandApi.configure({
      db,
      pool,
      // A stub directory keeps the un-cached path hermetic: `{ok:false}` is exactly the "no such
      // member" answer that yields `demand_source_unknown`. `configuration` MUST be function-valued —
      // `_configuration()` honours a function only, exactly as the server wires it.
      directory: { lookupMember: async () => ({ ok: false }), normalizeMember: () => null },
      configuration: () => ({ configured: true, assignment: DEMAND_ASSIGNMENT }),
      selfInstanceId: DEMAND_SELF,
      peerHeadersFor: () => ({}),
      readJsonRequestBody: async (req) => req._body,
      sendJsonResponse: (res, status, payload) => { reply = { status, payload }; },
    });
    await demandApi.handleDemand(demandRequestFor(presented), {});
  } finally {
    hubBridge.handleRequest = originalRequest;
    hubBridge.listOps = originalOps;
    demandApi._resetForTests();
    demand._resetForTests();
  }
  return { reply, dispatchedIdentity };
}

test('a peer presenting a RETIRED id is resolved to the current id and dispatched', async () => {
  const store = aliasStore();
  await seedAlias(store, DEMAND_OLD, DEMAND_NEW);
  try {
    const { reply, dispatchedIdentity } = await runDemandCase(DEMAND_OLD);
    assert.equal(reply.status, 200);
    assert.equal(reply.payload.ok, true, 'the demand succeeds under the canonical identity');
    assert.equal(dispatchedIdentity.machineInstanceId, DEMAND_NEW, 'the dispatcher sees the caller under its current id');
  } finally {
    continuity._resetForTests();
  }
});

test('no alias: an unknown peer id is still refused demand_source_unknown', async () => {
  continuity._resetForTests();
  const { reply, dispatchedIdentity } = await runDemandCase(DEMAND_OLD);
  assert.equal(reply.payload.ok, false);
  assert.equal(reply.payload.error.code, 'demand_source_unknown', 'no proof -> the retired id stays unknown');
  assert.equal(dispatchedIdentity, null, 'nothing was dispatched');
});

test('no alias: the current id is dispatched unchanged', async () => {
  continuity._resetForTests();
  const { reply, dispatchedIdentity } = await runDemandCase(DEMAND_NEW);
  assert.equal(reply.payload.ok, true);
  assert.equal(dispatchedIdentity.machineInstanceId, DEMAND_NEW);
});

/** Configure the SENDER resolver (lib/hub-bridge-demand.js) over one cached member row. */
function configureSenderResolver() {
  demand.configure({
    db: { listMachineRows: () => [demandRow(DEMAND_NEW)] },
    pool: { poolId: () => 'prg', isMember: (id) => id === DEMAND_NEW },
    configuration: () => ({ configured: true, assignment: DEMAND_ASSIGNMENT }),
    selfInstanceId: DEMAND_SELF,
  });
}

test('resolveNamedTarget(old) resolves to the machine now at new, not machine_unknown', async () => {
  const store = aliasStore();
  await seedAlias(store, DEMAND_OLD, DEMAND_NEW);
  try {
    configureSenderResolver();
    assert.deepEqual(demand.resolveNamedTarget(DEMAND_OLD), { ok: true, targetInstanceId: DEMAND_NEW },
      'a retired id resolves to the successor member id');
  } finally {
    demand._resetForTests();
    continuity._resetForTests();
  }
});

test('no alias: resolveNamedTarget keeps its id / display / unknown answers exactly', async () => {
  continuity._resetForTests();
  try {
    configureSenderResolver();
    assert.deepEqual(demand.resolveNamedTarget(DEMAND_NEW), { ok: true, targetInstanceId: DEMAND_NEW });
    assert.deepEqual(demand.resolveNamedTarget(DEMAND_OLD), { ok: false, code: 'machine_unknown' },
      'no proof -> the retired id stays unknown');
  } finally {
    demand._resetForTests();
  }
});
