'use strict';

// @test-inputs: ../lib/hub-bridge.js ../lib/hub-bridge-box.js ../lib/hub-bridge-ops.js ../lib/api/hub-bridge.js ../lib/landing/ext-caller.js ../lib/hub-bridge-ext-gate.js ../lib/hub-bridge-peer.js ../lib/hub-bridge-demand.js ../lib/api/hub-bridge-peer.js ../lib/peer-identity.js ../lib/machine-ref.js

// The caller-attribution half: landing from a mirror for a session CTM did not start.
//
//   Box, LOCAL-ORIGIN lane (no connected hub, a local member): a verified ext caller runs
//          `relay.landing.forward`; a failing verdict refuses `caller_session_not_on_machine`.
//   An ext caller with op `exec` is refused BEFORE the verifier is consulted.
//   A uuid caller: localSession is consulted, and the frame it sends has no `callerAttest`
//          key (byte-identical to today's shape).
//   A verified ext frame carries `callerAttest:'ext-v1'` and no `callerLead` anywhere — on the
//          hub WS frame, the SIGNED peer-lane body (`lib/hub-bridge-peer.js`), the demand frame
//          (`lib/hub-bridge-demand.js` `buildFrame`) and through the real peer ROUTE
//          (`lib/api/hub-bridge-peer.js`); a uuid caller's frame on every one of them is today's.
//   handleCall forwards `callerLead` but NEVER a body `callerAttest`.
//   hub: ext + `callerAttest:'ext-v1'` + `landing.forward` + a machine-named link → runs,
//          attributed to the link id, with NO catalog lookup and NO refresh.
//   hub: ext without the vouch → refused; ext with the vouch but op `exec` → refused; ext on
//          an attested peer link with op `exec` → refused.
//   hub: a uuid caller still goes through the catalog lookup (one explicit pin).
//   hub: ext + vouch on a link with no machine identity → refused.
//   meta: 50 forged ext frames without the vouch + 50 with it on op `exec` are all refused,
//          no op runs, and the in-flight counter is back to 0 (a following legit call is not hub_busy).
//
// Hermetic by construction: no listen(), no port, no db, no git. The box side is driven through the
// REAL lib/hub-bridge-box.js with fake sockets and injected deps; the hub side through the REAL
// dispatcher (lib/hub-bridge.js) with injected deps and a recorded `send`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const hubBridge = require('../lib/hub-bridge');
const box = require('../lib/hub-bridge-box');
const boxApi = require('../lib/api/hub-bridge');
const peer = require('../lib/hub-bridge-peer');
const demand = require('../lib/hub-bridge-demand');
const peerApi = require('../lib/api/hub-bridge-peer');
const { signRequest, loadMemberIdentity } = require('../lib/peer-identity');
const { EXT_CALLER_ATTEST } = require('../lib/landing/ext-caller');
// Lane-parity (moved from tests-integration/hub-bridge-box.test.js to keep that file under the
// 1500-line cap): the REAL adapter (lib/machine-ref.js) plus the shared box fakes, so the moved tests
// drive the same `makeDeps` fixture the box suite uses.
const machineRef = require('../lib/machine-ref');
const fakes = require('./helpers/hub-bridge-box-fakes');
const { makeDeps } = fakes;

const EXT = 'ext:claude:0123456789abcdef0';
const UUID = '11111111-1111-4111-8111-111111111111';
const MACHINE = 'box-instance-1';
const HUB = 'hub-instance-1';
const LOCAL_MEMBER = 'machine-B';
const CALLER_INSTANCE = 'caller-instance';
const POOL_TOKEN = 'ctmpool1_pool.secret';

// A minimal hub socket: records the frames the box sends (lib/hub-bridge-roster.test.js's fake).
class FakeHubSocket extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.readyState = 1;
  }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; this.emit('close'); }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

let uuidSeq = 0;
function boxDeps(overrides = {}) {
  return {
    setTimeoutFn: () => ++uuidSeq,
    clearTimeoutFn: () => {},
    randomUUID: () => `rid-${++uuidSeq}`,
    now: () => 1000,
    // The peer lane is off unless a test turns it on (an absent `peerDirectEnabled` dep ⇒ no lane).
    isCoordinator: () => true,
    peerRows: () => [],
    selfIdentity: () => ({ instanceId: 'self-instance', displayName: 'Self' }),
    localMembers: () => [],
    ...overrides,
  };
}

function hubDeps(overrides = {}) {
  return {
    selfIdentity: () => ({ instanceId: HUB, displayName: 'Hub Laptop' }),
    getMirrorSessionMachine: () => null,
    now: () => 1000,
    ...overrides,
  };
}

function linkFor(machineInstanceId = MACHINE, extra = {}) {
  return { machineInstanceId, kind: 'control', ...extra };
}

function requestFor(overrides = {}) {
  return {
    type: 'hub-bridge-request',
    v: 1,
    rid: 'rid-1',
    callerSessionId: UUID,
    op: 'ping',
    args: {},
    deadlineMs: 30000,
    ...overrides,
  };
}

function recorder() {
  const frames = [];
  return { frames, send: (f) => frames.push(f) };
}

let boxTmp = '';
let savedDataDir = null;
let savedPeerDirect = null;
let callerIdentity = null;
let runs = [];

test.before(() => {
  process.env.CTM_HUB_BRIDGE = '1';
  // A `noteHello` appends a link-events line, so point the data dir at a per-file temp dir.
  boxTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-ext-caller-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = boxTmp;
  // The shared `makeDeps` (used by the moved lane-parity tests) injects `dataDir: boxTmp`; point
  // it at THIS file's temp dir too, so a `noteHello` link-events append never lands in the real dir.
  fakes.boxTmp = boxTmp;
  // The peer ROUTE half of "the vouch survives the wire" drives the real handler, which is flag-gated.
  savedPeerDirect = process.env.CTM_PEER_DIRECT;
  process.env.CTM_PEER_DIRECT = '1';
  // The signature key both the route and this file's caller row use (inside the temp dir).
  callerIdentity = loadMemberIdentity({ dataDir: boxTmp });
  // The ops the ext branch keys on, registered once (OPS survives _resetForTests).
  const record = (name) => ({ tier: 'none', run: async (args, ctx) => { runs.push({ name, ctx }); return { ok: true, result: { op: name } }; } });
  hubBridge.registerOp('landing.forward', record('landing.forward'));
  hubBridge.registerOp('relay.landing.forward', record('relay.landing.forward'));
  hubBridge.registerOp('exec', record('exec'));
});

test.after(async () => {
  delete process.env.CTM_HUB_BRIDGE;
  if (savedPeerDirect === undefined) delete process.env.CTM_PEER_DIRECT;
  else process.env.CTM_PEER_DIRECT = savedPeerDirect;
  // The link-events appends are fire-and-forget — let the chain drain before the dir is removed.
  await box.status();
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  hubBridge._resetForTests();
  box._resetForTests();
  peer._resetForTests();
  peerApi._resetForTests();
  fs.rmSync(boxTmp, { recursive: true, force: true });
});

// =============================================================================================
// The box side
// =============================================================================================

test('a verified ext caller runs relay.landing.forward on the local-origin lane (no hub)', async () => {
  const localCalls = [];
  const verifies = [];
  box._resetForTests();
  box.configure(boxDeps({
    localMembers: () => [{ instanceId: LOCAL_MEMBER, displayName: 'Box B' }],
    runLocalOp: async (op, args, ctx) => { localCalls.push({ op, args, ctx }); return { ok: true, result: { via: 'local' } }; },
    extCallerVerify: async (input) => { verifies.push(input); return { ok: true, id: input.id, harness: 'claude' }; },
    // The row this machine does NOT hold — a verified ext caller must skip this proof entirely.
    localSession: async () => null,
  }));

  const callerLead = { harness: 'claude', pid: 4242, cwd: '/tmp/mirror' };
  const out = await box.call({ callerSessionId: EXT, op: 'landing.forward', machine: 'Box B', args: { a: 1 }, deadlineMs: 5000, callerLead });

  assert.deepEqual(out, { ok: true, result: { via: 'local' } });
  assert.equal(localCalls.length, 1, 'the local-origin lane ran the relay form');
  assert.equal(localCalls[0].op, 'relay.landing.forward');
  assert.deepEqual(localCalls[0].args, { target: LOCAL_MEMBER, args: { a: 1 } });
  assert.equal(localCalls[0].ctx.via, 'local-origin');
  assert.deepEqual(verifies, [{ id: EXT, callerLead }], 'the verifier ran once with the caller evidence');
});

test('a failing ext verdict refuses caller_session_not_on_machine and runs nothing', async () => {
  const localCalls = [];
  box._resetForTests();
  box.configure(boxDeps({
    localMembers: () => [{ instanceId: LOCAL_MEMBER, displayName: 'Box B' }],
    runLocalOp: async (op, args, ctx) => { localCalls.push({ op, args, ctx }); return { ok: true }; },
    extCallerVerify: async () => ({ ok: false, code: 'caller_unverified', failed: 'pid_dead' }),
  }));

  const out = await box.call({ callerSessionId: EXT, op: 'landing.forward', machine: 'Box B', deadlineMs: 5000 });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'caller_session_not_on_machine');
  assert.equal(out.error.failed, 'pid_dead', 'the verifier\'s own reason rides the refusal');
  assert.equal(localCalls.length, 0, 'nothing ran');
});

test('a missing verifier dep (unwired box) refuses, never vouches', async () => {
  box._resetForTests();
  box.configure(boxDeps({ localMembers: () => [{ instanceId: LOCAL_MEMBER, displayName: 'Box B' }] }));
  const out = await box.call({ callerSessionId: EXT, op: 'landing.forward', machine: 'Box B', deadlineMs: 5000 });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'caller_session_not_on_machine');
});

test('an ext caller with op exec is refused BEFORE the verifier is consulted', async () => {
  let verifies = 0;
  box._resetForTests();
  box.configure(boxDeps({ extCallerVerify: async () => { verifies += 1; return { ok: true }; } }));

  const out = await box.call({ callerSessionId: EXT, op: 'exec', machine: 'Box B', deadlineMs: 5000 });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'caller_session_not_on_machine');
  assert.equal(verifies, 0, 'the op allow-list is checked before any process read');
});

test('a uuid caller consults localSession and its frame has no callerAttest key (today\'s shape)', async () => {
  // 1) the local-origin lane still demands the session row for a uuid caller.
  const sessionCalls = [];
  const localCalls = [];
  box._resetForTests();
  box.configure(boxDeps({
    localMembers: () => [{ instanceId: LOCAL_MEMBER, displayName: 'Box B' }],
    localSession: async (id) => { sessionCalls.push(id); return { id }; },
    runLocalOp: async (op, args, ctx) => { localCalls.push({ op, args, ctx }); return { ok: true, result: {} }; },
  }));
  const ok = await box.call({ callerSessionId: UUID, op: 'landing.forward', machine: 'Box B', deadlineMs: 5000 });
  assert.equal(ok.ok, true);
  assert.deepEqual(sessionCalls, [UUID], 'the uuid caller keeps today\'s local-session proof');
  assert.equal(localCalls.length, 1);

  // 2) a frame sent to a connected hub is byte-identical to today's (no callerAttest).
  box._resetForTests();
  box.configure(boxDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: HUB, hubDisplayName: 'Hub Laptop' });
  const pending = box.call({ callerSessionId: UUID, op: 'ping', args: {}, machine: HUB, deadlineMs: 5000 });
  await tick();
  assert.equal(ws.sent.length, 1, 'the request frame went out on the hub link');
  const frame = ws.sent[0];
  assert.equal('callerAttest' in frame, false, 'a uuid caller\'s frame carries no vouch');
  assert.equal('callerLead' in frame, false, 'and no process evidence');
  assert.deepEqual(
    { ...frame, rid: 'x' },
    { type: 'hub-bridge-request', v: 1, rid: 'x', callerSessionId: UUID, op: 'ping', args: {}, deadlineMs: 5000 },
    'the frame is exactly today\'s field set',
  );
  box.noteResponse({ rid: frame.rid, ok: true, result: {} });
  await pending;
  assert.equal(box.pendingCount(), 0);
});

test('a verified ext frame carries callerAttest and no callerLead anywhere', async () => {
  box._resetForTests();
  box.configure(boxDeps({ extCallerVerify: async () => ({ ok: true, id: EXT, harness: 'claude' }) }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: HUB, hubDisplayName: 'Hub Laptop' });

  const pending = box.call({
    callerSessionId: EXT,
    op: 'landing.forward',
    args: { branch: 'feature-1' },
    machine: HUB,
    deadlineMs: 5000,
    callerLead: { harness: 'claude', pid: 4242, cwd: '/tmp/mirror' },
  });
  await tick();
  assert.equal(ws.sent.length, 1);
  const frame = ws.sent[0];
  assert.equal(frame.callerAttest, EXT_CALLER_ATTEST, 'the vouch rides the frame');
  assert.equal(JSON.stringify(frame).includes('callerLead'), false, 'callerLead never reaches the wire');
  assert.equal(JSON.stringify(frame).includes('/tmp/mirror'), false, 'and neither does the cwd evidence');
  box.noteResponse({ rid: frame.rid, ok: true, result: {} });
  await pending;
});

test('the peer-lane request for a verified ext caller carries the vouch (uuid callers do not)', async () => {
  const peerCalls = [];
  box._resetForTests();
  box.configure(boxDeps({
    isCoordinator: () => false,
    peerDirectEnabled: () => true,
    peerRows: () => [{ instanceId: LOCAL_MEMBER, displayName: 'Box B' }],
    peerCandidates: () => [{ kind: 'lan', url: 'https://box-b.lan' }],
    peerCall: async (req) => { peerCalls.push(req); return { ok: true, result: { via: 'peer' } }; },
    extCallerVerify: async () => ({ ok: true, id: EXT, harness: 'claude' }),
  }));

  const out = await box.call({ callerSessionId: EXT, op: 'landing.forward', machine: 'Box B', deadlineMs: 5000, callerLead: { harness: 'claude', pid: 1, cwd: '/tmp' } });
  assert.deepEqual(out, { ok: true, result: { via: 'peer' } });
  assert.equal(peerCalls.length, 1);
  assert.equal(peerCalls[0].callerAttest, EXT_CALLER_ATTEST, 'the peer request carries the vouch');

  // A uuid caller's peer request carries no callerAttest (byte-identical to today).
  peerCalls.length = 0;
  box._resetForTests();
  box.configure(boxDeps({
    isCoordinator: () => false,
    peerDirectEnabled: () => true,
    peerRows: () => [{ instanceId: LOCAL_MEMBER, displayName: 'Box B' }],
    peerCandidates: () => [{ kind: 'lan', url: 'https://box-b.lan' }],
    peerCall: async (req) => { peerCalls.push(req); return { ok: true, result: { via: 'peer' } }; },
  }));
  await box.call({ callerSessionId: UUID, op: 'landing.forward', machine: 'Box B', deadlineMs: 5000 });
  assert.ok(!peerCalls[0].callerAttest, 'a uuid peer request carries no vouch');
});

test('handleCall forwards callerLead but NEVER a body callerAttest', async () => {
  const calls = [];
  boxApi.configure({
    call: async (req) => { calls.push(req); return { ok: true, result: {} }; },
    readJsonRequestBody: async (req) => req.body,
    sendJsonResponse: (res, status, payload) => { res.out = { status, payload }; },
  });

  const req = {
    method: 'POST',
    body: {
      callerSessionId: EXT,
      op: 'landing.forward',
      callerLead: { harness: 'claude', pid: 4242, cwd: '/tmp/mirror' },
      callerAttest: 'ext-v1', // a FORGED vouch in the body must never be passed through
    },
  };
  const res = {};
  await boxApi.handleCall(req, res);

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].callerLead, { harness: 'claude', pid: 4242, cwd: '/tmp/mirror' }, 'callerLead is forwarded verbatim');
  assert.equal('callerAttest' in calls[0], false, 'a body callerAttest is never copied to the box');
  assert.equal(res.out.status, 200);
});

// =============================================================================================
// Every lane that carries the vouch
// =============================================================================================

/** A pinned peer row (lib/hub-bridge-peer.js `peerCandidates` shape) the dial can reach. */
function peerRow() {
  return {
    instanceId: LOCAL_MEMBER,
    displayName: 'Box B',
    url: 'http://box-b.lan.invalid:3556',
    urls: [],
    lanTls: { fingerprint: 'a'.repeat(64), urls: ['https://box-b.lan.invalid:3656'] },
    peer: { memberKey: 'member-key-B', relayOrigins: [] },
  };
}

/** The deps lib/hub-bridge-peer.js `peerCall` needs: a scripted dial and a body-capturing signer. */
function peerLaneDeps(signed) {
  const reply = JSON.stringify({ v: 1, rid: 'peer-rid-1', ok: true, result: {} });
  return {
    peerFetch: async () => ({ ok: true, status: 200, statusText: '', headers: { get: () => null }, text: async () => reply }),
    signRequest: (input) => {
      signed.push(input);
      return { 'content-digest': 'sha-256=:x:', 'signature-input': 'sig1=("@method")', signature: 'sig1=:y:' };
    },
    selfInstanceId: () => 'self-instance',
    poolBearer: () => POOL_TOKEN,
    randomUUID: () => 'peer-rid-1',
    now: () => 1000,
  };
}

test('the peer lane puts callerAttest in the SIGNED body — and nothing extra without it', async () => {
  peer._resetForTests();
  const signed = [];
  const deps = peerLaneDeps(signed);

  const vouched = await peer.peerCall({
    callerSessionId: EXT, callerAttest: EXT_CALLER_ATTEST, op: 'landing.forward', args: { a: 1 }, targetRow: peerRow(), deadlineMs: 5000,
  }, deps);
  assert.equal(vouched.ok, true, JSON.stringify(vouched));
  assert.equal(signed.length, 1, 'exactly one dial');
  assert.equal(signed[0].path, peer.PEER_PATH);
  const body = JSON.parse(signed[0].body);
  assert.equal(body.callerAttest, EXT_CALLER_ATTEST, 'the vouch is inside the bytes the signature covers');
  assert.equal(JSON.stringify(body).includes('callerLead'), false, 'and the process evidence never rides it');

  // ADDITIVE: with no vouch the frame is byte-identical to today's field set.
  signed.length = 0;
  const plain = await peer.peerCall({ callerSessionId: UUID, op: 'ping', args: {}, targetRow: peerRow(), deadlineMs: 5000 }, deps);
  assert.equal(plain.ok, true, JSON.stringify(plain));
  const plainBody = JSON.parse(signed[0].body);
  assert.equal('callerAttest' in plainBody, false, 'no vouch key on an ordinary frame');
  assert.deepEqual(plainBody, {
    v: demand.BRIDGE_VERSION, rid: 'peer-rid-1', target: LOCAL_MEMBER, callerSessionId: UUID, op: 'ping', args: {}, deadlineMs: 5000,
  }, 'byte-identical to the legacy frame');
});

test('the box threads the same vouch into the demand lane (and none for a uuid caller)', async () => {
  const demandReqs = [];
  const demandDeps = {
    localMembers: () => [],
    resolveDemandTarget: async () => ({ ok: true, targetInstanceId: LOCAL_MEMBER }),
    demand: async (request) => { demandReqs.push(request); return { ok: true, result: { via: 'demand' } }; },
  };

  box._resetForTests();
  box.configure(boxDeps({ ...demandDeps, extCallerVerify: async () => ({ ok: true, id: EXT, harness: 'claude' }) }));
  const vouched = await box.call({
    callerSessionId: EXT, op: 'landing.forward', machine: 'Box B', deadlineMs: 5000, callerLead: { harness: 'claude', pid: 2, cwd: '/tmp/mirror' },
  });
  assert.deepEqual(vouched, { ok: true, result: { via: 'demand' } });
  assert.equal(demandReqs.length, 1);
  assert.equal(demandReqs[0].callerAttest, EXT_CALLER_ATTEST, 'the demand request carries the vouch');
  assert.equal(demandReqs[0].targetInstanceId, LOCAL_MEMBER);

  demandReqs.length = 0;
  box._resetForTests();
  box.configure(boxDeps(demandDeps));
  const plain = await box.call({ callerSessionId: UUID, op: 'landing.forward', machine: 'Box B', deadlineMs: 5000 });
  assert.equal(plain.ok, true, JSON.stringify(plain));
  assert.equal(demandReqs.length, 1);
  assert.equal(demandReqs[0].callerAttest, undefined, 'a uuid caller has no vouch to carry');
  assert.equal('callerAttest' in demand.buildFrame(demandReqs[0]), false, 'and the frame it builds is byte-identical');
});

test('buildFrame writes callerAttest only for a vouched frame', () => {
  const vouched = demand.buildFrame({ rid: 'r1', callerSessionId: EXT, op: 'landing.forward', args: { a: 1 }, deadlineMs: 5000, callerAttest: EXT_CALLER_ATTEST });
  assert.deepEqual(vouched, {
    type: 'hub-bridge-request', v: demand.BRIDGE_VERSION, rid: 'r1', callerSessionId: EXT, op: 'landing.forward', args: { a: 1 }, deadlineMs: 5000, callerAttest: EXT_CALLER_ATTEST,
  });
  const plain = demand.buildFrame({ rid: 'r1', callerSessionId: UUID, op: 'ping', args: {}, deadlineMs: 5000 });
  assert.equal('callerAttest' in plain, false, 'no vouch key when the box set none');
  assert.deepEqual(plain, {
    type: 'hub-bridge-request', v: demand.BRIDGE_VERSION, rid: 'r1', callerSessionId: UUID, op: 'ping', args: {}, deadlineMs: 5000,
  });
});

/** Drive the REAL peer route with a signed body; answers its recorded response. */
async function callPeerRoute(text) {
  const out = { status: 0, raw: '' };
  const res = {
    writeHead(status) { out.status = status; },
    end(body) { out.raw = body === undefined || body === null ? '' : String(body); },
  };
  const req = Readable.from([Buffer.from(text, 'utf8')]);
  req.method = 'POST';
  req.url = peerApi.PEER_PATH;
  req.headers = {
    authorization: `Bearer ${POOL_TOKEN}`,
    ...signRequest({ method: 'POST', path: peerApi.PEER_PATH, body: text, keyid: CALLER_INSTANCE }, { dataDir: boxTmp }),
  };
  req.ctmAuth = { authenticated: true, source: 'machine-pool', peerInstanceId: CALLER_INSTANCE, scopes: new Set(['sync', 'peer-control']) };
  await peerApi.handlePeer(req, res);
  return { out, json: () => (out.raw ? JSON.parse(out.raw) : null) };
}

test('the peer ROUTE admits callerAttest as a frame field (and still refuses a stray one)', async () => {
  runs = [];
  hubBridge._resetForTests();
  hubBridge.configure(hubDeps());
  peerApi._resetForTests();
  peerApi.configure({
    pool: { isMember: (id) => String(id) === CALLER_INSTANCE, isCurrent: (token) => token === POOL_TOKEN },
    rows: [{ instanceId: CALLER_INSTANCE, displayName: 'Caller Box', enabled: 1, peer: { memberKey: callerIdentity.memberKey, relayOrigins: [] } }],
    selfInstanceId: HUB,
    peerDirectEnabled: () => true,
    bridge: hubBridge,
  });

  const frame = { v: 1, rid: 'rid-1', target: HUB, callerSessionId: EXT, op: 'landing.forward', args: {}, deadlineMs: 30000, callerAttest: EXT_CALLER_ATTEST };
  const res = await callPeerRoute(JSON.stringify(frame));
  assert.equal(res.out.status, 200, `the peer route dispatched: ${res.out.raw}`);
  const reply = res.json();
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(runs.length, 1, 'the op ran once through the real route');
  assert.equal(runs[0].ctx.machineInstanceId, CALLER_INSTANCE, 'attributed to the signature-verified machine');

  // Still holds: the closed set admits the vouch, and nothing else.
  runs = [];
  const stray = await callPeerRoute(JSON.stringify({ ...frame, rid: 'rid-2', notAFrameField: 1 }));
  assert.equal(stray.json().error.code, 'bad_request', 'a stray body field is still refused');
  assert.equal(runs.length, 0, 'and nothing ran');
});

// =============================================================================================
// The hub side
// =============================================================================================

test('ext + vouch + landing.forward + link machine → runs, attributed to the link id, NO catalog lookup', async () => {
  runs = [];
  let lookups = 0;
  let refreshes = 0;
  hubBridge._resetForTests();
  hubBridge.configure(hubDeps({
    getMirrorSessionMachine: () => { lookups += 1; return null; },
    refreshMachineCatalog: async () => { refreshes += 1; return { ok: true }; },
  }));

  const { frames, send } = recorder();
  const sent = await hubBridge.handleRequest(
    linkFor(MACHINE),
    requestFor({ callerSessionId: EXT, op: 'landing.forward', callerAttest: EXT_CALLER_ATTEST }),
    send,
  );

  assert.equal(sent.ok, true, `the ext caller ran: ${JSON.stringify(sent)}`);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].name, 'landing.forward');
  assert.equal(runs[0].ctx.machineInstanceId, MACHINE, 'attributed to the machine the LINK named');
  assert.equal(lookups, 0, 'the catalog is never consulted for a vouched ext caller');
  assert.equal(refreshes, 0, 'and never refreshed');
  assert.equal(frames.length, 1);
});

test('relay.landing.forward is a permitted ext op too', async () => {
  runs = [];
  hubBridge._resetForTests();
  hubBridge.configure(hubDeps());
  const { send } = recorder();
  const sent = await hubBridge.handleRequest(
    linkFor(MACHINE),
    requestFor({ callerSessionId: EXT, op: 'relay.landing.forward', callerAttest: EXT_CALLER_ATTEST, args: { target: LOCAL_MEMBER, args: {} } }),
    send,
  );
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(runs.length, 1);
});

test('ext without the vouch is refused; ext + vouch on op exec is refused', async () => {
  runs = [];
  hubBridge._resetForTests();
  hubBridge.configure(hubDeps());
  const { frames, send } = recorder();

  // (a) no vouch at all
  await hubBridge.handleRequest(linkFor(MACHINE), requestFor({ callerSessionId: EXT, op: 'landing.forward' }), send);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine');

  // (b) a wrong vouch value
  frames.length = 0;
  await hubBridge.handleRequest(linkFor(MACHINE), requestFor({ callerSessionId: EXT, op: 'landing.forward', callerAttest: 'ext-v2' }), send);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine');

  // (c) the right vouch, but an op outside the family
  frames.length = 0;
  await hubBridge.handleRequest(linkFor(MACHINE), requestFor({ callerSessionId: EXT, op: 'exec', callerAttest: EXT_CALLER_ATTEST }), send);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine');

  assert.equal(runs.length, 0, 'no op ever ran');
});

test('ext on an attested peer link with op exec is refused (the op allow-list on every lane)', async () => {
  runs = [];
  hubBridge._resetForTests();
  hubBridge.configure(hubDeps());
  const { frames, send } = recorder();

  await hubBridge.handleRequest(
    { machineInstanceId: MACHINE, kind: 'peer', sessionAttested: true },
    requestFor({ callerSessionId: EXT, op: 'exec', callerAttest: EXT_CALLER_ATTEST }),
    send,
  );
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine');
  assert.equal(runs.length, 0);
});

test('a uuid caller still goes through the catalog lookup (one explicit pin)', async () => {
  runs = [];
  const seen = [];
  hubBridge._resetForTests();
  hubBridge.configure(hubDeps({
    getMirrorSessionMachine: (id) => { seen.push(id); return id === UUID ? { machineInstanceId: MACHINE } : null; },
  }));
  const { send } = recorder();
  const sent = await hubBridge.handleRequest(linkFor(MACHINE), requestFor({ callerSessionId: UUID }), send);
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.deepEqual(seen, [UUID], 'the uuid caller is resolved off the catalog, exactly once, as before');
});

test('ext + vouch on a link with no machine identity is refused', async () => {
  runs = [];
  hubBridge._resetForTests();
  hubBridge.configure(hubDeps());
  const { frames, send } = recorder();

  await hubBridge.handleRequest(
    { kind: 'control' }, // no machineInstanceId
    requestFor({ callerSessionId: EXT, op: 'landing.forward', callerAttest: EXT_CALLER_ATTEST }),
    send,
  );
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine');
  assert.equal(runs.length, 0);
});

test('50 forged ext frames without the vouch + 50 with it on op exec are all refused; in-flight returns to 0', async () => {
  runs = [];
  hubBridge._resetForTests();
  hubBridge.configure(hubDeps({
    getMirrorSessionMachine: (id) => (id === UUID ? { machineInstanceId: MACHINE } : null),
  }));
  const { frames, send } = recorder();

  for (let i = 0; i < 50; i += 1) {
    await hubBridge.handleRequest(linkFor(MACHINE), requestFor({ callerSessionId: EXT, op: 'landing.forward' }), send);
  }
  for (let i = 0; i < 50; i += 1) {
    await hubBridge.handleRequest(linkFor(MACHINE), requestFor({ callerSessionId: EXT, op: 'exec', callerAttest: EXT_CALLER_ATTEST }), send);
  }

  assert.equal(frames.length, 100);
  assert.ok(frames.every((f) => f.ok === false && f.error.code === 'caller_session_not_on_machine'), 'every forged frame refused');
  assert.equal(runs.length, 0, 'no op ran');

  // The in-flight counter is back to 0: a following legit call is SERVED, never hub_busy.
  frames.length = 0;
  const sent = await hubBridge.handleRequest(linkFor(MACHINE), requestFor({ callerSessionId: UUID }), send);
  assert.equal(sent.ok, true, `a legit call after the storm is not hub_busy: ${JSON.stringify(sent)}`);
});

// =============================================================================================
// The
// LANE-PARITY table, MOVED HERE from tests-integration/hub-bridge-box.test.js (which sits on the
// 1500-line cap; the assertions are unchanged). `machine` is canonicalized ONCE, before the lane
// choice, over the whole visible name space (registry rows + connected-hub rosters + this machine)
// through lib/machine-ref.js, so EVERY lane — the direct peer lane, the local-origin lane, the
// on-demand lane and the WS hub relay — is addressed with the ONE instance id the name resolves to,
// whatever alias the caller typed: a RELAY LABEL ('origin') or the ROLE WORD ('coordinator'). No lane
// below the resolver ever sees the alias again, and no name the pool does not hold can produce a
// "pool credential"/auth story.
// =============================================================================================

const P_ORIGIN = { instanceId: 'box-b-origin', displayName: 'Origin Box', peer: { relayOrigins: ['https://origin.relay.test'] } };
const P_COORD = { instanceId: 'box-b-coord', displayName: 'Coordinator Box' };
const P_SELF = { instanceId: 'hub-self', displayName: 'This Hub', relayOrigins: ['https://self.relay.test'] };

/** The REAL adapter (lib/machine-ref.js) over ONE fixed name space: two pool members plus this machine. */
function parityDeps(overrides = {}) {
  return makeDeps({
    selfIdentity: () => ({ instanceId: P_SELF.instanceId, displayName: P_SELF.displayName }),
    canonicalTarget: (wanted) => machineRef.canonicalTarget(wanted, {
      rows: () => [P_ORIGIN, P_COORD], hubs: () => [], self: () => P_SELF,
      coordinatorId: () => 'box-b-coord', excludeLabels: () => ['mac'],
    }),
    ...overrides,
  });
}

test('the name space — every alias resolves to ONE instance id through the adapter', () => {
  const t = parityDeps().canonicalTarget;
  assert.deepEqual(t('origin'), { ok: true, instanceId: 'box-b-origin', via: 'relay_label' });
  assert.deepEqual(t('Origin Box'), { ok: true, instanceId: 'box-b-origin', via: 'display' });
  assert.deepEqual(t('coordinator'), { ok: true, instanceId: 'box-b-coord', via: 'role' });
  for (const alias of ['hub-self', 'This Hub', 'self']) assert.deepEqual(t(alias), { ok: false, self: true }, `'${alias}' is the caller`);
  const miss = t('ghost');
  assert.equal(miss.code, 'machine_unknown');
  assert.equal(miss.message, "no pool member matches 'ghost' (members: Origin Box (aka origin), Coordinator Box [coordinator])");
  assert.doesNotMatch(miss.message, /pool credential/i);
});

test('lane parity: each lane is addressed with the canonical id, never the alias', async () => {
  for (const [alias, id] of [['origin', 'box-b-origin'], ['coordinator', 'box-b-coord']]) {
    // PEER lane — the row is matched on the canonical id and the call carries it.
    box._resetForTests();
    const peerSeen = [];
    box.configure(parityDeps({
      peerDirectEnabled: () => true, isCoordinator: () => false, peerRows: () => [P_ORIGIN, P_COORD],
      peerCandidates: () => ['https://box-b.relay.test/api/hub-bridge/peer'],
      peerCall: async (req) => { peerSeen.push(req.targetRow.instanceId); return { ok: true, result: { via: 'peer' } }; },
    }));
    assert.equal((await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: alias })).result.via, 'peer');
    assert.deepEqual(peerSeen, [id], `the peer lane receives the canonical id for '${alias}'`);

    // LOCAL-ORIGIN lane (this machine dials, no hub of its own).
    box._resetForTests();
    const localSeen = [];
    box.configure(parityDeps({
      localMembers: () => [P_ORIGIN, P_COORD], localSession: () => ({ id: 's1' }),
      runLocalOp: async (op, payload) => { localSeen.push(payload.target); return { ok: true, result: { via: 'local' } }; },
    }));
    assert.equal((await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: alias })).result.via, 'local');
    assert.deepEqual(localSeen, [id], `the local-origin lane receives the canonical id for '${alias}'`);

    // ON-DEMAND lane: the resolver AND the POST both see the canonical id.
    box._resetForTests();
    const demandSeen = [];
    box.configure(parityDeps({
      peerRows: () => [],
      resolveDemandTarget: async (name) => { demandSeen.push(name); return { ok: true, targetInstanceId: name }; },
      demand: async (req) => { demandSeen.push(req.targetInstanceId); return { ok: true, result: { via: 'demand' } }; },
    }));
    assert.equal((await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: alias })).result.via, 'demand');
    assert.deepEqual(demandSeen, [id, id], `the demand resolver + POST both receive the canonical id for '${alias}'`);

    // HUB RELAY lane: a hub whose id IS the canonical id, plus a decoy — the frame lands on the right one.
    box._resetForTests();
    box.configure(parityDeps({ peerDirectEnabled: () => false }));
    const wsMatch = new FakeHubSocket();
    const wsDecoy = new FakeHubSocket();
    box.noteHello(wsMatch, { hubInstanceId: id, hubDisplayName: 'Match' });
    box.noteHello(wsDecoy, { hubInstanceId: 'box-b-decoy', hubDisplayName: 'Decoy' });
    const pending = box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: alias });
    await tick();
    assert.equal(wsMatch.sent.length, 1, `the '${alias}' hub relay lands on the canonical id's hub`);
    assert.equal(wsDecoy.sent.length, 0, 'the decoy hub carries nothing');
    assert.equal(wsMatch.sent[0].op, 'exec', 'a CONNECTED hub keeps today\'s (non-relayed) frame');
    box.noteResponse({ rid: wsMatch.sent[0].rid, ok: true, result: { via: 'hub' } });
    assert.equal((await pending).result.via, 'hub');
  }
});

test('naming THIS machine (by id, name or relay label) is relay_target_is_caller — no lane runs', async () => {
  for (const alias of ['hub-self', 'This Hub', 'self']) {
    box._resetForTests();
    const ran = [];
    box.configure(parityDeps({
      peerDirectEnabled: () => true, isCoordinator: () => false, localMembers: () => [P_ORIGIN], localSession: () => ({ id: 's1' }),
      runLocalOp: async () => { ran.push('local'); return { ok: true }; },
      resolveDemandTarget: async () => { ran.push('demand'); return null; },
      peerCall: async () => { ran.push('peer'); return { ok: true }; },
    }));
    const ws = new FakeHubSocket();
    box.noteHello(ws, { hubInstanceId: 'box-b-origin', hubDisplayName: 'Origin Box' });
    const result = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: alias });
    assert.deepEqual(result, { ok: false, error: { code: 'relay_target_is_caller', message: `'${alias}' is the calling machine; run it locally with Bash/Read` } });
    assert.deepEqual(ran, [], `no lane ran for self '${alias}'`);
    assert.equal(ws.sent.length, 0, 'nothing went on the wire');
    assert.equal(box.pendingCount(), 0);
  }
});

test('an unknown name with NO hub is machine_unknown — nothing runs and no lane is consulted', async () => {
  box._resetForTests();
  const ran = [];
  box.configure(parityDeps({
    peerRows: () => [], localMembers: () => [P_ORIGIN],
    runLocalOp: async () => { ran.push('local'); return { ok: true }; },
    resolveDemandTarget: async () => { ran.push('resolve'); return null; },
    demand: async () => { ran.push('demand'); return null; },
  }));
  const result = await box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'ghost' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'machine_unknown');
  assert.equal(result.error.message, "no pool member matches 'ghost' (members: Origin Box (aka origin), Coordinator Box [coordinator])");
  assert.deepEqual(ran, [], 'not one lane was consulted');
  assert.equal(box.pendingCount(), 0);
  assert.doesNotMatch(JSON.stringify(result), /pool credential/i, 'a refusal never tells a "pool credential" story');
});

test('an unknown name WITH a connected hub falls through UNCHANGED — the hub resolves the name itself', async () => {
  box._resetForTests();
  box.configure(parityDeps({ peerDirectEnabled: () => false, peerRows: () => [] }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'box-b-hub', hubDisplayName: 'Hub' });
  const pending = box.call({ callerSessionId: 's1', op: 'exec', args: { command: 'true' }, machine: 'ghost' });
  await tick();
  assert.equal(ws.sent.length, 1, 'the raw name still opens the relay path');
  assert.equal(ws.sent[0].op, 'relay.exec');
  assert.deepEqual(ws.sent[0].args, { target: 'ghost', args: { command: 'true' } }, 'the caller\'s own string travels, unchanged');
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { via: 'hub' } });
  assert.equal((await pending).result.via, 'hub');
});
