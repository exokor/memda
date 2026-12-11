'use strict';

// Shard ops are peer-first — the unit tests for the shard-op lane order,
// split out of tests/hub-bridge-peer.test.js when that file reached its 1500-line cap. These
// cases pin two things:
//
//   * lib/hub-bridge-box-peer.js `shardPeerFirst` — `null` for a non-shard op, the peer-lane result for a
//     shard op, and the `_selectAndSend` order it drives: the signed peer lane is tried BEFORE the hub
//     match, even when the member is ALSO one of this box's connected hubs (the previous order matched
//     the hub first and the member's session-mirror check then refused the caller with
//     `caller_session_not_on_machine`);
//   * the receiver's allowlist is untouched — every SHARD_PEER_OP still needs a non-empty callerSessionId.
//
// The fakes below are the minimal set the moved cases need — the same hygiene-compliant harness
// hub-bridge-peer.test.js uses (env in before()/after(), a capture-only timer harness, a scripted
// `peerCall`, a fake hub socket and the peer-row builder), copied so this file stands alone.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const box = require('../lib/hub-bridge-box');
const peer = require('../lib/hub-bridge-peer');
const { createPeerLane } = require('../lib/hub-bridge-box-peer');

// Env is set in before()/restored in after(), never at module load, and the identity key this
// file mints lives in its own temp data dir (no in-tree writes).
let tmpDir = '';
let savedEnv = null;
let clock = 1_000_000;
const SELF_ID = 'machine-A';

test.before(() => {
  savedEnv = {
    CTM_PEER_DIRECT: process.env.CTM_PEER_DIRECT,
    CTM_HUB_BRIDGE: process.env.CTM_HUB_BRIDGE,
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
  };
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-peer-shard-'));
  process.env.CTM_PEER_DIRECT = '1';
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
  // box._resetForTests() returns the queued link-event appends' tail: awaiting it lands a previous case's
  // fire-and-forget appends now, never mid-way through this case.
  peer._resetForTests();
  await box._resetForTests();
});

// --- fakes (copied from tests/hub-bridge-peer.test.js) -------------------------------------------

class FakeHubSocket extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.readyState = 1;
  }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; this.emit('close'); }
}

/** A capture-only timer harness (nothing is ever armed): no pending timer can outlive a test. */
function timerHarness() {
  let seq = 0;
  return {
    setTimeoutFn: () => ++seq,
    clearTimeoutFn: () => {},
  };
}

let uuidSeq = 0;
function makeDeps(overrides = {}) {
  uuidSeq = 0;
  return {
    ...timerHarness(),
    randomUUID: () => `rid-${++uuidSeq}`,
    dataDir: tmpDir,
    now: () => clock,
    // The demand lane is stubbed out: this file is about the peer lane's order, and a hermetic unit
    // test must not reach a directory/db.
    demand: async () => null,
    resolveDemandTarget: async () => null,
    ...overrides,
  };
}

const LAN_URL = 'https://box-b.lan.invalid:3656';
const ROW_URL = 'http://box-b.lan.invalid:3556';
const RELAY_URL = 'https://b.r.memda.sh';
const FINGERPRINT = 'a'.repeat(64);

function rowB(overrides = {}) {
  return {
    instanceId: 'machine-B',
    displayName: 'Box B',
    url: ROW_URL,
    urls: [ROW_URL],
    lanTls: { fingerprint: FINGERPRINT, urls: [LAN_URL] },
    peer: { memberKey: 'member-key-B', relayOrigins: [RELAY_URL] },
    ...overrides,
  };
}

const PEER_OUTCOMES = {
  ok: { ok: true, result: { stdout: 'peer\n' } },
  pre: { ok: false, error: { code: 'peer_unreachable', message: 'Box B is not reachable directly: lan … → ECONNREFUSED', candidates: [{ kind: 'lan', url: LAN_URL, code: 'ECONNREFUSED' }], preWire: true } },
  post: { ok: false, error: { code: 'outcome_unknown', message: 'the request reached …', preWire: false } },
};

// =============================================================================================
// The helper this split exists for: lib/hub-bridge-box-peer.js `shardPeerFirst`
// =============================================================================================

test('shardPeerFirst is null for a NON-shard op and delegates to the peer lane for a shard op', async () => {
  const calls = [];
  const lane = createPeerLane({
    deps: () => ({
      peerDirectEnabled: () => true,
      isCoordinator: () => false,
      peerRows: () => [rowB()],
      peerCandidates: (row) => peer.peerCandidates(row),
      peerCall: async (request) => { calls.push(request); return PEER_OUTCOMES.ok; },
    }),
    selfIdentity: () => ({ instanceId: SELF_ID, displayName: 'A' }),
  });

  const skipped = await lane.shardPeerFirst({ callerSessionId: 'sess-1', op: 'exec', args: {}, wanted: 'machine-B' });
  assert.equal(skipped, null, 'a NON-shard op is not attempted at all — the caller keeps its pre-existing order');
  assert.equal(calls.length, 0, 'peerCall was never reached for a non-shard op');

  const out = await lane.shardPeerFirst({ callerSessionId: 'sess-1', op: 'machine.state', args: {}, wanted: 'machine-B' });
  assert.equal(calls.length, 1, 'a shard op delegates to the peer lane exactly once');
  assert.equal(calls[0].op, 'machine.state');
  assert.equal(calls[0].callerSessionId, 'sess-1');
  assert.deepEqual(out.resolved.result, { stdout: 'peer\n' });
});

test('shardPeerFirst outcomes — null (non-shard), attempted (pre-wire), resolved (post-wire), and no-dial when the flag is off', async () => {
  const build = (outcome, over = {}) => {
    const calls = [];
    const lane = createPeerLane({
      deps: () => ({
        peerDirectEnabled: () => true,
        isCoordinator: () => true,
        peerRows: () => [rowB()],
        peerCandidates: (row) => peer.peerCandidates(row),
        peerCall: async (request) => { calls.push(request); return outcome; },
        ...over,
      }),
      selfIdentity: () => ({ instanceId: SELF_ID, displayName: 'A' }),
    });
    return { lane, calls };
  };

  // non-shard op — even on a COORDINATOR: null, and the peer lane is never consulted.
  const a = build(PEER_OUTCOMES.ok);
  assert.equal(await a.lane.shardPeerFirst({ callerSessionId: 's', op: 'exec', args: {}, wanted: 'machine-B' }), null);
  assert.equal(a.calls.length, 0);

  // shard op, PRE-wire failure: attempted, cause carried, NO resolved (the caller falls through).
  const b = build(PEER_OUTCOMES.pre);
  const pre = await b.lane.shardPeerFirst({ callerSessionId: 's', op: 'job.start', args: {}, wanted: 'machine-B' });
  assert.equal(pre.resolved, undefined);
  assert.equal(pre.attempted, true);
  assert.equal(pre.peerCause.code, 'peer_unreachable');

  // shard op, POST-wire failure: resolved (FINAL), and the internal `preWire` marker is stripped.
  const c = build(PEER_OUTCOMES.post);
  const post = await c.lane.shardPeerFirst({ callerSessionId: 's', op: 'fs.put', args: {}, wanted: 'machine-B' });
  assert.equal(post.resolved.error.code, 'outcome_unknown');
  assert.equal(post.resolved.error.preWire, undefined, 'the internal preWire marker never reaches the caller');

  // the lane flag OFF: the lane does not exist — attempted:false (never null for a shard op), no dial.
  const d = build(PEER_OUTCOMES.ok, { peerDirectEnabled: () => false });
  const off = await d.lane.shardPeerFirst({ callerSessionId: 's', op: 'machine.state', args: {}, wanted: 'machine-B' });
  assert.deepEqual(off, { attempted: false, peerCause: null });
  assert.equal(d.calls.length, 0);
});

test('SHARD_PEER_OPS is the frozen remote-shard set', () => {
  assert.deepEqual(box.SHARD_PEER_OPS, ['machine.state', 'job.start', 'job.status', 'job.read', 'job.cancel', 'fs.put']);
  assert.equal(Object.isFrozen(box.SHARD_PEER_OPS), true, 'the allowlist is frozen');
  assert.equal(box.SHARD_PEER_OPS.includes('exec'), false, 'exec is NOT a shard peer op');
});

// =============================================================================================
// Peer-first for shard ops, even to a member this box ALSO holds as a connected hub
// =============================================================================================
//
// The post-merge verifier calls this machine's CTM with `machine=<member>`. When this machine ALSO
// holds that member as a CONNECTED HUB, the previous lane order matched the hub first and sent the op
// over the hub link — where the member's dispatcher runs its session-mirror check and refuses the
// verifier's caller (`caller_session_not_on_machine`), so the signed peer lane (and its attested-peer
// branch, which skips that check) never applied. This change tries the signed peer lane FIRST for every op
// in SHARD_PEER_OPS, on a coordinator or not — while every other op keeps its pre-existing lane order.

for (const coordinator of [true, false]) {
  test(`a ${coordinator ? 'coordinator' : 'non-coordinator'} reaches a shard op over the PEER lane even when the member IS a connected hub`, async () => {
    const peerCalls = [];
    box.configure(makeDeps({
      isCoordinator: () => coordinator,
      peerRows: () => [rowB()],
      peerCall: async (request) => { peerCalls.push(request); return PEER_OUTCOMES.ok; },
    }));
    const ws = new FakeHubSocket();
    box.noteHello(ws, { hubInstanceId: 'machine-B', hubDisplayName: 'Box B' }); // B IS a connected hub

    const result = await box.call({ callerSessionId: 'verifier-session', op: 'machine.state', args: {}, machine: 'machine-B' });

    assert.equal(peerCalls.length, 1, 'the peer lane ran');
    assert.equal(peerCalls[0].op, 'machine.state');
    assert.equal(peerCalls[0].callerSessionId, 'verifier-session', 'the non-empty caller session rode the peer lane');
    assert.equal(ws.sent.length, 0, 'NO hub frame was sent — the hub link, and its session-mirror check, is never reached');
    assert.deepEqual(result.result, { stdout: 'peer\n' });
  });
}

test('a PRE-wire peer failure falls through to the hub link UNCHANGED (the raw op, dialled exactly once)', async () => {
  const peerCalls = [];
  box.configure(makeDeps({
    isCoordinator: () => true,
    peerRows: () => [rowB()],
    peerCall: async (request) => { peerCalls.push(request); return PEER_OUTCOMES.pre; },
  }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'machine-B', hubDisplayName: 'Box B' });

  const pending = box.call({ callerSessionId: 'verifier-session', op: 'machine.state', args: { a: 1 }, machine: 'machine-B', deadlineMs: 5000 });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(peerCalls.length, 1, 'the peer lane was dialled exactly ONCE — never dialled twice');
  assert.equal(ws.sent.length, 1, 'the hub link carried it, exactly as before this change');
  assert.equal(ws.sent[0].op, 'machine.state', 'the raw op, never a relay.<op> bundle');
  assert.deepEqual(ws.sent[0].args, { a: 1 });
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { via: 'hub' } });
  const result = await pending;
  assert.deepEqual(result.result, { via: 'hub' });
});

test('a POST-wire peer failure to a connected hub keeps the answer FINAL — no hub frame', async () => {
  const peerCalls = [];
  box.configure(makeDeps({
    isCoordinator: () => true,
    peerRows: () => [rowB()],
    peerCall: async (request) => { peerCalls.push(request); return PEER_OUTCOMES.post; },
  }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'machine-B', hubDisplayName: 'Box B' });

  const result = await box.call({ callerSessionId: 'verifier-session', op: 'job.start', args: {}, machine: 'machine-B' });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'outcome_unknown');
  assert.equal(peerCalls.length, 1);
  assert.equal(ws.sent.length, 0, 'a post-wire failure is never replayed on the hub link');
});

test('a NON-shard op to a connected hub is untouched — the peer lane is not consulted, the hub frame is today\'s', async () => {
  const peerCalls = [];
  box.configure(makeDeps({
    isCoordinator: () => false,
    peerRows: () => [rowB()],
    peerCall: async (request) => { peerCalls.push(request); return PEER_OUTCOMES.ok; },
  }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'machine-B', hubDisplayName: 'Box B' });

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'true' }, machine: 'machine-B', deadlineMs: 5000 });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(peerCalls.length, 0, 'exec is not a shard op — the peer lane is never consulted');
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].op, 'exec', 'the raw op over the hub link, byte for byte as before');
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { ok: true } });
  await pending;
});

test('receiver: the session-less allowlist is the machine-scoped relay list — every SHARD_PEER_OP still needs a non-empty caller session', () => {
  const peerApi = require('../lib/api/hub-bridge-peer');
  const bridge = require('../lib/hub-bridge');
  // The allowlist is DERIVED from the one machine-scoped relay list (population fan-out/rounds, the
  // session-group replica trio and session_index.transfer) — no shard op is on it, so every
  // SHARD_PEER_OP keeps today's non-empty caller-session requirement.
  assert.deepEqual([...peerApi.PEER_SESSIONLESS_OPS].sort(), [...bridge.MACHINE_SCOPED_RELAY_OPS].sort(),
    'PEER_SESSIONLESS_OPS is exactly MACHINE_SCOPED_RELAY_OPS (one list for the link, relay and peer lanes)');
  for (const op of box.SHARD_PEER_OPS) {
    assert.equal(peerApi.PEER_SESSIONLESS_OPS.has(op), false, `${op} still requires a non-empty callerSessionId`);
  }
});
