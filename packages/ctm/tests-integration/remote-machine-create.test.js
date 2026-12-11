'use strict';

// REMOTE CREATE + MIRROR REGISTRATION.
//
// A `create` frame that names a registered machine is never prepared on the hub: the
// allowlist is applied and the frame is forwarded to that box over its WS endpoint, authenticated
// with the peer bearer (the sync peer token is the ONLY credential — no new env var, no new
// secret). Two independent halves prove it:
//
//   (hermetic) — lib/remote-machine-create.js driven with injected deps and a FAKE WebSocket.
//      Pins the module contract that has no HTTP surface yet: the exact frame the box receives,
//      the `created` re-emission with machine/machineName (wire shape), the mirror map
//      read, and every `machine_unreachable` refusal branch (the hub-side half).
//   (live) — TWO REAL CTM instances on leased ports: the hub (its machine registry has the box
//      registered through the real POST /api/machines pin, its peer bearer configured) and the box
//      (its own data dir, the same CTM_SYNC_PEER_TOKENS so it authorises the hub). A real browser
//      socket on the hub sends the create; the session row must appear in the BOX's database and
//      nowhere on the hub (mirror sessions live outside the sessions Map), `env` must not
//      cross, a resend of the same `id` must not create a second session, and with
//      the box DOWN the hub must answer `machine_unreachable` with no row on either side.
//
// Reading the two data dirs directly is the same evidence path tests-integration/
// multi-machine-roundtrip.test.js uses: each host is a separate process, so its own DB file is the
// only place its authoritative row exists.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
// the in-test forwarding proxy is built from the same `ws` package the product dials with
// so the relay really crosses a WS hop that adds forwarding markers — nothing about the shape is
// stubbed.
const { WebSocket, WebSocketServer } = require('ws');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer, pickPortNumber } = require('../tests/helpers/server-fixture');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const remoteMachineCreate = require('../lib/remote-machine-create');

// The two-instance fixture (peer tokens, host env, the live create/API/WS helpers) now lives in ONE
// module, shared with tests-integration/remote-machine-hub-restart.test.js instead of being copied
// into it. The bodies are unchanged; the per-file values the moved functions read (the hang guard,
// the hub ws url, the box's minted instance id) are bound through configureRemotePair() in
// `before()`, once the servers are up.
const {
  HUB_TAG,
  BOX_TAG,
  configureRemotePair,
  hostEnv,
  api,
  readInstanceId,
  readSessionRow,
  awaitFrame,
  openHubSocket,
  createOnBox,
  hubList,
  recordSessionFrames,
  liveCreateFrame,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

// ---------------------------------------------------------------------------------------------
// the module contract, hermetic (injected deps + a fake box socket)
// ---------------------------------------------------------------------------------------------

// A minimal stand-in for the `ws` client the module constructs directly. It records exactly what
// the box would receive and lets the test drive the box's own frames back.
class FakeBoxSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.closed = false;
    FakeBoxSocket.instances.push(this);
  }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  close() { this.closed = true; this.emit('close'); }
  terminate() { this.closed = true; }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };

function fakeCtx() {
  const frames = [];
  return { frames, ctx: { ws: { readyState: 1 }, send: (raw) => frames.push(JSON.parse(raw)) } };
}

function moduleDeps(rows) {
  return {
    env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: HUB_TAG },
    db: {},
    registry: { listMachines: () => ({ machines: rows, hubNetworkSuspect: false }) },
    authHeaders: () => ({ Authorization: 'Bearer test-peer-token', 'X-CTM-Sync-Peer': HUB_TAG }),
    WebSocket: FakeBoxSocket,
    // `pushAgentBundleForCreate` reads the per-machine exclusion list through a dep that, in
    // production, resolves the hub's REAL data dir. Stub it here so no test in this file ever reads
    // (or creates) the machine's own `<data dir>/agent-bundle-exclude-plugins.json`; the production
    // wiring itself is proven by the test below, which deletes this stub on purpose.
    agentBundleExcludePlugins: () => [],
    // the catalog drives the create/mirror module as a PEER (production wires it in
    // server.js — the catalog must not require it, or the lib/** graph gains a cycle).
    create: remoteMachineCreate,
  };
}

const BOX_ROW = Object.freeze({
  instanceId: 'box-instance-1',
  displayName: 'Box A',
  url: 'http://127.0.0.1:9',
  enabled: true,
  health: 'reachable',
});

function createMsg(overrides = {}) {
  return {
    type: 'create',
    id: 'remote-create-1',
    machine: 'box-instance-1',
    label: 'remote label',
    cmd: '/bin/cat',
    args: [],
    cwd: '/tmp',
    cols: 100,
    rows: 30,
    env: { EVIL: '1' },
    agentRole: 'worker',
    _isRestore: true,
    clientMessageId: 'client-message-1',
    ...overrides,
  };
}

test('the forwarded create is the allowlist and the box frame is re-emitted with machine/machineName', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const { frames, ctx } = fakeCtx();

  const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg(), moduleDeps([BOX_ROW]));
  const box = FakeBoxSocket.instances[0];
  assert.ok(box, 'the forward opens exactly one box socket');
  assert.equal(box.url, 'ws://127.0.0.1:9/ws', 'the box is dialled at its registered url, upgraded to ws');
  assert.equal(box.options.headers.Authorization, 'Bearer test-peer-token', 'the peer bearer authenticates the forward');
  assert.equal(box.options.headers['X-CTM-Sync-Peer'], HUB_TAG);

  box.emit('open');
  assert.deepEqual(box.sent, [],
    'nothing may be sent before the box says hello: its protocol gate DROPS a pre-handshake create');

  // The box gates every terminal-protocol message behind a compatible client-info, so the hub
  // answers its hello — and only then sends the create, on the same socket, in that order.
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  assert.deepEqual(box.sent, [{
    // the peer client-info declares frameContentV2 so the box answers with
    // `frame-v2` frames (which carry surface.mouse), instead of silently downgrading to v1.
    type: 'client-info', terminalProtocol: 7, assetEpoch: 'epoch-1', surface: 'machine-hub',
    terminalCapabilities: { frameContentV2: true },
  }, {
    type: 'create',
    id: 'remote-create-1',
    cmd: '/bin/cat',
    args: [],
    cwd: '/tmp',
    label: 'remote label',
    cols: 100,
    rows: 30,
  }], 'the box receives the browser handshake first, then exactly the allowlist — no env, no agentRole, no _isRestore, no machine');

  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'box-session-1', label: 'remote label' })));
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'box-session-1');
  assert.equal(result.machineInstanceId, 'box-instance-1');
  assert.equal(box.closed, true, 'the short-lived socket is closed after the reply (the persistent link is)');

  assert.deepEqual(frames, [{
    type: 'created', id: 'box-session-1', label: 'remote label',
    machine: 'box-instance-1', machineName: 'Box A',
  }], 'the browser gets the box frame verbatim plus machine/machineName');

  // The mirror registration read (outside the sessions Map) was widened to read
  // the catalog union over the machine registry, so the registry is injected here exactly as the
  // production path reads it (hermetic: this file never loads db.js / the owner client).
  const catalog = require('../lib/remote-machine-catalog');
  catalog.configure({
    registry: { listMachines: () => ({ machines: [BOX_ROW], hubNetworkSuspect: false }) },
    db: {},
    now: () => 1000,
    create: remoteMachineCreate,
  });
  const mirror = remoteMachineCreate.getMirrorSessionMachine('box-session-1');
  assert.ok(mirror, 'the hub records which machine owns this ctm session id');
  assert.equal(mirror.machineInstanceId, 'box-instance-1');
  assert.equal(mirror.machineName, 'Box A');
  assert.equal(remoteMachineCreate.getMirrorSessionMachine('not-a-mirror'), null, 'a local id is never claimed as a mirror');
  const mirrors = remoteMachineCreate.listMirrorSessions();
  assert.equal(mirrors.length, 1);
  assert.equal(mirrors[0].sessionId, 'box-session-1');
  assert.equal(mirrors[0].machineInstanceId, 'box-instance-1');
  assert.ok(Number.isFinite(mirrors[0].at) && mirrors[0].at > 0, 'the registration carries a hub clock stamp');
  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();
});

test('every unreachable/unknown machine answers machine_unreachable and creates nothing', async () => {
  const cases = [
    ['machine is not registered', []],
    ['machine is disabled', [{ ...BOX_ROW, enabled: false }]],
    ['machine has no url', [{ ...BOX_ROW, url: '' }]],
    ['machine is unreachable by the last probe', [{ ...BOX_ROW, health: 'unreachable' }]],
  ];
  for (const [what, rows] of cases) {
    FakeBoxSocket.reset();
    remoteMachineCreate._resetMirrorSessionsForTests();
    const { frames, ctx } = fakeCtx();
    const result = await remoteMachineCreate.forwardRemoteCreate(ctx, createMsg(), moduleDeps(rows));
    assert.equal(result.ok, false, what);
    assert.equal(result.code, 'machine_unreachable', what);
    assert.equal(frames.length, 1, `${what}: exactly one frame`);
    assert.equal(frames[0].type, 'error', what);
    assert.equal(frames[0].code, 'machine_unreachable', what);
    assert.equal(FakeBoxSocket.instances.length, 0, `${what}: no box socket is opened`);
    assert.deepEqual(remoteMachineCreate.listMirrorSessions(), [], `${what}: nothing is mirrored`);
    // every hub refusal carries `machine` (the requested instance id, as a STRING —
    // the desktop keys its one-toast-per-machine dedupe on `String(msg.machine)`) and the row's
    // display name when the row is registered.
    assert.equal(frames[0].machine, 'box-instance-1', `${what}: the refusal names the requested machine`);
    assert.equal(typeof frames[0].machine, 'string', `${what}: machine is a string, never an object`);
    assert.equal(frames[0].machineName, rows.length ? 'Box A' : '', `${what}: the row's display name when known`);
  }
});

test('a credential-less hub refuses before dialling, and a box error frame passes its code through', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();

  // No peer bearer configured on this hub ⇒ nothing to authenticate with. That
  // is a NAMED configuration error on the browser socket — exactly one frame, no box socket — and
  // its copy tells the operator which env var to set on which machine.
  const noCred = fakeCtx();
  const noCredResult = await remoteMachineCreate.forwardRemoteCreate(noCred.ctx, createMsg(), {
    ...moduleDeps([BOX_ROW]), authHeaders: () => null,
  });
  assert.equal(noCredResult.ok, false);
  assert.equal(noCredResult.code, 'peer_credential_missing');
  assert.equal(FakeBoxSocket.instances.length, 0, 'no socket without a credential');
  assert.equal(noCred.frames.length, 1, 'exactly one frame reaches the browser');
  assert.equal(noCred.frames[0].type, 'error');
  assert.equal(noCred.frames[0].code, 'peer_credential_missing');
  assert.match(noCred.frames[0].message, /CTM_SYNC_PEER_TOKEN/, 'the frame names the env var');
  assert.match(noCred.frames[0].message, /Box A/, 'and the machine the operator has to configure');
  // `peer_credential_missing` is NOT `machine_*`-prefixed, so it was console-only until
  // the frame carried `machine`; the client gate (public/index.html:4467, public/m/app.js:5638)
  // toasts on `!!msg.machine`. The id must be the requested instance id as a STRING.
  assert.equal(noCred.frames[0].machine, 'box-instance-1', 'the refusal names the requested machine');
  assert.equal(typeof noCred.frames[0].machine, 'string', 'machine is a string (the toast dedupe key)');
  assert.equal(noCred.frames[0].machineName, 'Box A', 'and the row is registered, so its name rides along');

  // The box answers a typed refusal: the hub re-emits the box's own code, not a generic one.
  const typed = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(typed.ctx, createMsg({ id: 'remote-create-2' }), moduleDeps([BOX_ROW]));
  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'error', code: 'session_exists', message: 'already running' })));
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'session_exists');
  assert.equal(typed.frames.length, 1);
  assert.equal(typed.frames[0].type, 'error');
  assert.equal(typed.frames[0].code, 'session_exists');
  assert.equal(typed.frames[0].message, 'already running');
  // a box error frame relayed during a forwarded create keeps `code`/`message` verbatim
  // and gains the machine fields — the box's own code is not `machine_*`, so without `machine` the
  // browser would log it to the console and show the user nothing. adds the create's own
  // `id` so the client can match the refusal to the pending create it holds.
  assert.equal(typed.frames[0].machine, 'box-instance-1', 'the relayed box error carries machine');
  assert.equal(typed.frames[0].machineName, 'Box A', 'and the machine name');
  assert.equal(typed.frames[0].id, 'remote-create-2', 'and the create id it answers');
  assert.deepEqual(Object.keys(typed.frames[0]).sort(), ['code', 'id', 'machine', 'machineName', 'message', 'type'],
    'exactly the error frame plus the machine fields and the create id — no extra key, no rewrite');

  // A socket that dies before any reply is the same refusal (never a phantom success).
  const died = fakeCtx();
  const diedPending = remoteMachineCreate.forwardRemoteCreate(died.ctx, createMsg({ id: 'remote-create-3' }), moduleDeps([BOX_ROW]));
  const dead = FakeBoxSocket.instances[1];
  dead.emit('open');
  dead.emit('close');
  const diedResult = await diedPending;
  assert.equal(diedResult.ok, false);
  assert.equal(diedResult.code, 'machine_unreachable');
  assert.equal(died.frames[0].type, 'error');
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('the box\'s ambient frames are not replies, and a protocol refusal fails fast', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();

  // The box emits hello, then its routine noise — auth-error for the client-info frame (the box
  // applies ws build compatibility at server.js:30158, BEFORE `_authorizeWsMessage`, so a
  // peer-control identity is told `insufficient_scope` and the create is still honoured),
  // lifecycle-pressure, session-activity. None of these is a reply to the create: treating any of
  // them as one would abort a healthy forward, and treating NONE of them as the handshake is why
  // the create has to wait for hello.
  const noisy = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(noisy.ctx, createMsg({ id: 'remote-create-4' }), moduleDeps([BOX_ROW]));
  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'lifecycle-pressure', level: 'normal' })));
  assert.equal(noisy.frames.length, 0, 'ambient traffic before hello is not a create reply');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  box.emit('message', Buffer.from(JSON.stringify({ type: 'auth-error', messageType: 'client-info', code: 'insufficient_scope' })));
  // A second hello (or any repeated hello) must not mint a second create on the same dial.
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  assert.deepEqual(box.sent.map((f) => f.type), ['client-info', 'create', 'client-info'],
    'exactly one create, and never before the handshake');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'box-session-4', label: 'remote label' })));
  const noisyResult = await pending;
  assert.equal(noisyResult.ok, true, 'auth-error/lifecycle-pressure must not abort the forward');
  assert.equal(noisyResult.sessionId, 'box-session-4');

  // …but an auth-error that NAMES the create is the box's verdict on the frame the hub sent: the
  // session was never prepared, so the hub must answer with the box's code instead of waiting out
  // its timeout (the observed failure mode: the box's create bucket is burst 2 / 10 per minute —
  // lib/auth-rate-limit.js `rateKindForRule` sends a `create`-scoped rule to the 'admin' bucket —
  // so a hub forwarding several creates in a row really does get `rate_limited`).
  const limited = fakeCtx();
  const limitedPending = remoteMachineCreate.forwardRemoteCreate(limited.ctx, createMsg({ id: 'remote-create-6' }), moduleDeps([BOX_ROW]));
  const throttled = FakeBoxSocket.instances[1];
  throttled.emit('open');
  throttled.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  throttled.emit('message', Buffer.from(JSON.stringify({ type: 'auth-error', messageType: 'create', code: 'rate_limited' })));
  const limitedResult = await limitedPending;
  assert.equal(limitedResult.ok, false);
  assert.equal(limitedResult.code, 'rate_limited', 'the box\'s own refusal code crosses to the hub browser');
  assert.equal(limited.frames.length, 1);
  assert.equal(limited.frames[0].type, 'error');
  assert.equal(limited.frames[0].code, 'rate_limited');

  // A genuine protocol refusal ends the dial immediately with the reason — the failure mode that
  // made a mis-ordered create look like an unreachable box (15 s of silence, then `timeout`).
  const mismatched = fakeCtx();
  const mismatchedPending = remoteMachineCreate.forwardRemoteCreate(mismatched.ctx, createMsg({ id: 'remote-create-5' }), moduleDeps([BOX_ROW]));
  const stale = FakeBoxSocket.instances[2];
  stale.emit('open');
  stale.emit('message', Buffer.from(JSON.stringify({
    type: 'terminal-protocol-incompatible', required: 2, received: 0, reason: 'client-epoch-missing', blockedMessage: 'create',
  })));
  const mismatchedResult = await mismatchedPending;
  assert.equal(mismatchedResult.ok, false);
  assert.equal(mismatchedResult.code, 'machine_unreachable');
  assert.match(mismatchedResult.error, /client-epoch-missing/, 'the box\'s reason is reported, not swallowed');
  assert.equal(mismatched.frames.length, 1);
  assert.equal(mismatched.frames[0].type, 'error');
  assert.equal(mismatched.frames[0].code, 'machine_unreachable');
  // the protocol refusal and the box's own `rate_limited` verdict both name the machine.
  assert.equal(mismatched.frames[0].machine, 'box-instance-1');
  assert.equal(limited.frames[0].machine, 'box-instance-1', 'the relayed box code carries machine');
  assert.equal(limited.frames[0].machineName, 'Box A');
  remoteMachineCreate._resetMirrorSessionsForTests();
});

// REFUSAL
// VISIBILITY. A hub `_fail` frame (>= lib/remote-machine-create.js:700) and a box error frame
// relayed during a forwarded create both carry `machine` (the requested instance id, a STRING) and
// `machineName`, and neither rewrites `code`/`message`. The two clients gate the machine-error toast
// on `/^machine_/.test(code) || !!msg.machine` (public/index.html:4467, public/m/app.js:5638), so
// every reference below is what makes the click on Create say something instead of nothing.
test('every refusal — hub, dial and relayed box error — carries machine/machineName and keeps code/message verbatim', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();

  // verbatim: a box error frame relayed during create keeps its code and
  // message and gains `machine`.
  const relayed = fakeCtx();
  const relayedPending = remoteMachineCreate.forwardRemoteCreate(
    relayed.ctx, createMsg({ id: 'rate-limited' }), moduleDeps([BOX_ROW]),
  );
  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'error', code: 'rate_limited', message: 'x' })));
  const relayedResult = await relayedPending;
  assert.equal(relayedResult.ok, false);
  assert.equal(relayed.frames.length, 1, 'exactly one error frame reaches the browser');
  assert.deepEqual(relayed.frames[0], {
    type: 'error', code: 'rate_limited', message: 'x', machine: 'box-instance-1', machineName: 'Box A',
    id: 'rate-limited',
  }, 'code and message are the box\'s own, machine/machineName are added and the create id rides along');

  // The dial's own failures (a socket that dies before replying, a send failure, a timeout) are
  // `result.code = 'machine_unreachable'` and take the same path — assert one of them.
  const died = fakeCtx();
  const diedPending = remoteMachineCreate.forwardRemoteCreate(
    died.ctx, createMsg({ id: 'died' }), moduleDeps([BOX_ROW]),
  );
  FakeBoxSocket.instances[1].emit('open');
  FakeBoxSocket.instances[1].emit('close');
  assert.equal((await diedPending).code, 'machine_unreachable');
  assert.equal(died.frames[0].machine, 'box-instance-1');

  // The signed-out refusal is a HUB code (`machine_agent_signed_out`) — it already toasted, so the
  // new fields must not change its code/message.
  const signedOut = fakeCtx();
  await remoteMachineCreate.forwardRemoteCreate(
    signedOut.ctx,
    createMsg({ id: 'signed-out', agentType: 'claude' }),
    moduleDepsWithAuth([BOX_ROW], { 'box-instance-1': BOX_SIGNED_OUT_CLAUDE }),
  );
  assert.equal(signedOut.frames[0].code, 'machine_agent_signed_out', 'the hub code is untouched');
  assert.match(signedOut.frames[0].message, /Claude Code is not signed in on Box A/);
  assert.equal(signedOut.frames[0].machine, 'box-instance-1');
  assert.equal(signedOut.frames[0].machineName, 'Box A');

  // The one-hop guard. The refusal is `machine_forward_loop` (already `machine_`-prefixed) and
  // still names the machine the request asked for — nothing is dialled and no row is needed.
  const loop = { frames: [], ctx: { ws: { readyState: 1 }, headers: { 'x-ctm-forwarded-by': 'box-hub' }, send: (raw) => loop.frames.push(JSON.parse(raw)) } };
  const loopResult = await remoteMachineCreate.forwardRemoteCreate(loop.ctx, createMsg({ id: 'loop' }), moduleDeps([BOX_ROW]));
  assert.equal(loopResult.ok, false);
  assert.equal(loopResult.code, 'machine_forward_loop');
  assert.equal(loop.frames.length, 1);
  assert.equal(loop.frames[0].code, 'machine_forward_loop');
  assert.equal(loop.frames[0].machine, 'box-instance-1', 'the forward-loop refusal carries machine');
  assert.equal(loop.frames[0].machineName, '', 'no row is resolved for a loop refusal — the name is empty, not wrong');
  assert.equal(FakeBoxSocket.instances.length, 2, 'nothing is dialled for a loop refusal');

  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('only a machine id that is not this host is remote', () => {
  const deps = { localInstanceId: 'ctm-this-host' };
  assert.equal(remoteMachineCreate.isRemoteMachineTarget({ machine: 'ctm-other-box' }, deps), true);
  assert.equal(remoteMachineCreate.isRemoteMachineTarget({ machine: 'ctm-this-host' }, deps), false,
    'a create naming THIS host takes the unchanged local path');
  assert.equal(remoteMachineCreate.isRemoteMachineTarget({}, deps), false, 'a create with no machine is local');
  assert.equal(remoteMachineCreate.isRemoteMachineTarget({ machine: '' }, deps), false);
  assert.equal(remoteMachineCreate.isRemoteMachineTarget({ machine: '   ' }, deps), false);
});

// ---------------------------------------------------------------------------------------------
// the hub refuses a forwarded create for an agent the BOX is not signed in for
// ---------------------------------------------------------------------------------------------

/** moduleDeps plus the read: what the probe sweep last learned about this box's CLIs. */
function moduleDepsWithAuth(rows, agentAuthByInstance = {}) {
  return {
    ...moduleDeps(rows),
    registry: {
      listMachines: () => ({ machines: rows, hubNetworkSuspect: false }),
      agentAuthFor: (instanceId) => agentAuthByInstance[instanceId] || null,
    },
  };
}

// A box that is REACHABLE (so the health checks above pass) but has no signed-in CLI.
const BOX_SIGNED_OUT_CLAUDE = { claude: 'signed_out', codex: 'signed_in', checkedAt: 1 };
const BOX_SIGNED_OUT_BOTH = { claude: 'signed_out', codex: 'signed_out', checkedAt: 1 };
const BOX_UNKNOWN = { claude: 'unknown', codex: 'unknown', checkedAt: 0 };

test('remoteCreateAgentKey reads only the canonical agent values', () => {
  // The two canonical agentType values (lib/agent-capabilities.js:19,45; the create path is
  // `session.agentType || detectAgentType(cmd)` at server.js:34024).
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ agentType: 'claude' }), 'claude');
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ agentType: 'codex' }), 'codex');
  // …and the bare `cmd` the same path writes for them (lib/create/resolve-launch-params.js:772/:824).
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ cmd: 'claude' }), 'claude');
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ cmd: 'codex' }), 'codex');
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ cmd: '/usr/local/bin/claude' }), 'claude');
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ cmd: 'C:\\tools\\codex.exe' }), null,
    'the basename must be EXACTLY claude/codex — an .exe suffix is not the canonical value');
  // Anything else is not an agent this refusal can speak about.
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ cmd: '/bin/cat' }), null);
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ cmd: 'claude-code' }), null);
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ agentType: 'shell', cmd: '/bin/bash' }), null);
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ agentType: 'gemini' }), null);
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({}), null);
  assert.equal(remoteMachineCreate.remoteCreateAgentKey(null), null, 'total: a missing payload is null');
  assert.equal(remoteMachineCreate.remoteCreateAgentKey(undefined), null);
});

test('a claude create against a box whose Claude CLI is signed out is refused at the hub, with NO dial', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const { frames, ctx } = fakeCtx();

  const result = await remoteMachineCreate.forwardRemoteCreate(
    ctx,
    createMsg({ agentType: 'claude' }),
    moduleDepsWithAuth([BOX_ROW], { 'box-instance-1': BOX_SIGNED_OUT_CLAUDE }),
  );

  assert.equal(result.ok, false);
  assert.equal(result.code, 'machine_agent_signed_out');
  assert.match(result.error, /Claude Code is not signed in on Box A/, 'the refusal names the box');
  assert.match(result.error, /http:\/\/127\.0\.0\.1:9/, 'and the url that fixes it');
  assert.equal(FakeBoxSocket.instances.length, 0, 'no box socket is opened — the dial seam is untouched');
  assert.equal(frames.length, 1, 'exactly one frame reaches the browser');
  assert.equal(frames[0].type, 'error');
  assert.equal(frames[0].code, 'machine_agent_signed_out');
  assert.match(frames[0].message, /Claude Code is not signed in on Box A/);
  assert.deepEqual(remoteMachineCreate.listMirrorSessions(), [], 'nothing is mirrored');

  // The bare-`cmd` shape is the same create: the refusal must not depend on how the agent was named.
  const viaCmd = fakeCtx();
  const viaCmdResult = await remoteMachineCreate.forwardRemoteCreate(
    viaCmd.ctx,
    createMsg({ id: 'remote-create-cmd', cmd: 'claude' }),
    moduleDepsWithAuth([BOX_ROW], { 'box-instance-1': BOX_SIGNED_OUT_CLAUDE }),
  );
  assert.equal(viaCmdResult.code, 'machine_agent_signed_out');
  assert.equal(FakeBoxSocket.instances.length, 0);

  // A CODEX create while only CLAUDE is signed out still proceeds: the refusal is per agent.
  const codexOk = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(
    codexOk.ctx,
    createMsg({ id: 'remote-create-codex-ok', agentType: 'codex' }),
    moduleDepsWithAuth([BOX_ROW], { 'box-instance-1': BOX_SIGNED_OUT_CLAUDE }),
  );
  const box = FakeBoxSocket.instances[0];
  assert.ok(box, 'the signed-in codex agent is dialled');
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'box-codex-1', label: 'remote label' })));
  assert.equal((await pending).ok, true);
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('a codex create with codex signed in is forwarded, and \'unknown\' is never a refusal', async () => {
  // Two unknowns: an explicit 'unknown' verdict, and a registry with NO entry for the box at all
  // (a hub that has not probed it yet). Both proceed — only an explicit false refuses.
  const cases = [
    ['explicit unknown', BOX_UNKNOWN],
    ['no stored verdict', null],
  ];
  for (const [what, auth] of cases) {
    FakeBoxSocket.reset();
    remoteMachineCreate._resetMirrorSessionsForTests();
    const { frames, ctx } = fakeCtx();
    const pending = remoteMachineCreate.forwardRemoteCreate(
      ctx,
      createMsg({ id: `remote-create-${what.replace(/\s+/g, '-')}`, agentType: 'codex' }),
      moduleDepsWithAuth([BOX_ROW], { 'box-instance-1': auth }),
    );
    const box = FakeBoxSocket.instances[0];
    assert.ok(box, `${what}: the create is forwarded`);
    box.emit('open');
    box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
    box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: `box-${what.replace(/\s+/g, '-')}`, label: 'remote label' })));
    const result = await pending;
    assert.equal(result.ok, true, what);
    assert.equal(frames.length, 1, what);
    assert.equal(frames[0].type, 'created', what);
    remoteMachineCreate._resetMirrorSessionsForTests();
  }
});

test('a shell create is forwarded even when BOTH CLIs are signed out', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const { frames, ctx } = fakeCtx();

  const pending = remoteMachineCreate.forwardRemoteCreate(
    ctx,
    createMsg({ id: 'remote-create-shell' }), // no agentType, cmd '/bin/cat' — not an agent create
    moduleDepsWithAuth([BOX_ROW], { 'box-instance-1': BOX_SIGNED_OUT_BOTH }),
  );
  const box = FakeBoxSocket.instances[0];
  assert.ok(box, 'a shell create is not the agent-sign-in path: it is forwarded as always');
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'box-shell-1', label: 'remote label' })));
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'box-shell-1');
  assert.equal(frames[0].type, 'created');
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('guard: a registry without agentAuthFor forwards as it always did', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const { ctx } = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(
    ctx,
    createMsg({ id: 'remote-create-no-agent-read', agentType: 'claude' }),
    moduleDeps([BOX_ROW]), // listMachines only — no read
  );
  const box = FakeBoxSocket.instances[0];
  assert.ok(box, 'the read is optional: a test/host registry without it must not break forwarding');
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'box-no-read-1', label: 'remote label' })));
  assert.equal((await pending).ok, true);
  remoteMachineCreate._resetMirrorSessionsForTests();
});

// ---------------------------------------------------------------------------------------------
// A forwarded DeepSeek-Harness create is a NORMAL create.
//
// An earlier revision shipped a placeholder — `remoteCreateAgentKey` returned the sentinel `'dsh_remote_pending'`
// and the forward refused before any dial. The follow-up removes BOTH: dsh is an agent key like the other
// two, the refusal is gone, and the create runs the SAME `handleCreate` on the box, which resolves
// its OWN dsh binary, proxy port and route. The hub sends nothing dsh-specific.
//
// The ONE dsh-specific gate that remains is the box's OWN installation verdict, and it is INJECTED
// (`deps.registry.agentAvailabilityFor(instanceId)`) exactly like `agentAuthFor`: CTM never
// installs dsh on a box (843 MB), so a hub holding an explicit "this box has no dsh" refuses rather
// than dialling into a box-side PATH failure. The rule governs the direction — "unknown" is NEVER a
// refusal: a missing read, a throw, an unreadable body or an entry the answer does not carry all
// dial exactly as before, and the box's own failure is then relayed verbatim.
// ---------------------------------------------------------------------------------------------

/** moduleDeps plus the read: what the hub last learned about this box's INSTALLED agents. */
function moduleDepsWithAvailability(rows, availabilityByInstance = {}) {
  return {
    ...moduleDeps(rows),
    registry: {
      listMachines: () => ({ machines: rows, hubNetworkSuspect: false }),
      agentAvailabilityFor: (instanceId) => availabilityByInstance[instanceId],
    },
  };
}

/** Drive a fake box through `open` + `hello` and answer `created`, returning the pending result. */
async function dialAndCreate(pending, box, sessionId) {
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: sessionId, label: 'remote label' })));
  return pending;
}

test('remoteCreateAgentKey classifies dsh from agentType and from the bare cmd', () => {
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ agentType: 'dsh' }), 'dsh');
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ agentType: 'DSH' }), 'dsh', 'case-insensitive like the other two');
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ cmd: 'dsh' }), 'dsh');
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ cmd: '/opt/dsh/bin/dsh' }), 'dsh');
  // The DECLARED agentType resolves through the canonical normalizer, so aliases keep
  // classifying as dsh (and keep reaching the installation gate below) exactly as they did before.
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ agentType: 'deepseek-harness' }), 'dsh');
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ agentType: 'deepseek_harness' }), 'dsh');
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ agentType: 'claude-code' }), 'claude');
  // sentinel is GONE — nothing may answer it again, in any shape.
  assert.notEqual(remoteMachineCreate.remoteCreateAgentKey({ agentType: 'dsh' }), 'dsh_remote_pending');
  assert.notEqual(remoteMachineCreate.remoteCreateAgentKey({ cmd: 'dsh' }), 'dsh_remote_pending');
  // The other two are untouched, and a near-miss is still not an agent key.
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ agentType: 'claude' }), 'claude');
  assert.equal(remoteMachineCreate.remoteCreateAgentKey({ cmd: 'dsh-cli' }), null);
});

test('a forwarded dsh create is no longer refused — it dials the box', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const { frames, ctx } = fakeCtx();

  // moduleDeps carries NO availability read at all: the earlier shape, which must behave as before.
  const pending = remoteMachineCreate.forwardRemoteCreate(
    ctx,
    createMsg({ id: 'remote-create-dsh', agentType: 'dsh', cmd: 'dsh' }),
    moduleDeps([BOX_ROW]),
  );
  const box = FakeBoxSocket.instances[0];
  assert.ok(box, 'a dsh create opens the box socket like any other agent');
  assert.equal(box.url, 'ws://127.0.0.1:9/ws');

  const result = await dialAndCreate(pending, box, 'box-dsh-1');

  assert.equal(result.ok, true, 'the create is forwarded, not refused');
  assert.notEqual(result.code, 'dsh_remote_pending');
  assert.equal(result.sessionId, 'box-dsh-1');
  assert.equal(frames.length, 1, 'exactly one frame reaches the browser');
  assert.equal(frames[0].type, 'created', 'and it is the box\'s own created frame, never an error');
  assert.equal(frames[0].machine, 'box-instance-1');
  assert.equal(frames[0].machineName, 'Box A');

  // The payload is the SAME generic allowlist frame: `agentType:'dsh'` rides through verbatim
  // and NOTHING dsh-specific is added by the hub.
  const create = box.sent.find((frame) => frame.type === 'create');
  assert.ok(create, 'the box receives a create after its hello');
  assert.equal(create.agentType, 'dsh');
  assert.equal(create.cmd, 'dsh');
  assert.equal(Object.prototype.hasOwnProperty.call(create, 'machine'), false, 'no machine/agentRole/env');
  assert.equal(Object.prototype.hasOwnProperty.call(create, 'env'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(create, 'dsh'), false, 'no hub-invented dsh field');
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('a dsh create never consults the box sign-in verdict (dsh has no CTM sign-in)', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const { frames, ctx } = fakeCtx();

  // Both CLIs signed out AND a bogus `dsh: 'signed_out'` entry: if the sign-in gate were consulted
  // for dsh (it is gated out by construction), this create would be refused machine_agent_signed_out.
  let authReads = 0;
  const deps = {
    ...moduleDeps([BOX_ROW]),
    registry: {
      listMachines: () => ({ machines: [BOX_ROW], hubNetworkSuspect: false }),
      agentAuthFor: () => { authReads += 1; return { claude: 'signed_out', codex: 'signed_out', dsh: 'signed_out' }; },
    },
  };

  const pending = remoteMachineCreate.forwardRemoteCreate(
    ctx,
    createMsg({ id: 'remote-create-dsh-signin', agentType: 'dsh' }),
    deps,
  );
  const box = FakeBoxSocket.instances[0];
  assert.ok(box, 'the dsh create is dialled');
  const result = await dialAndCreate(pending, box, 'box-dsh-signin');

  assert.equal(result.ok, true);
  assert.notEqual(result.code, 'machine_agent_signed_out');
  assert.equal(authReads, 0, 'the sign-in read is never even called for a dsh create');
  assert.equal(frames[0].type, 'created');

  // Control: the SAME registry refuses a claude create, so the read is wired — it is simply skipped.
  const control = fakeCtx();
  const controlResult = await remoteMachineCreate.forwardRemoteCreate(
    control.ctx,
    createMsg({ id: 'remote-create-claude-control', agentType: 'claude' }),
    deps,
  );
  assert.equal(controlResult.code, 'machine_agent_signed_out', 'the sign-in gate still guards claude/codex');
  assert.equal(authReads, 1);
  assert.equal(FakeBoxSocket.instances.length, 1, 'the claude control created nothing');
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('a box that reports it has no dsh refuses machine_agent_not_installed, with NO dial', async () => {
  const cases = [
    ['/api/models/available-agents verbatim', { agents: { dsh: { available: false, path: null }, claude: { available: true } } }],
    ['a flat boolean block', { claude: true, codex: true, dsh: false }],
    ['a nested object block', { dsh: { available: false } }],
  ];
  for (const [what, answer] of cases) {
    FakeBoxSocket.reset();
    remoteMachineCreate._resetMirrorSessionsForTests();
    const { frames, ctx } = fakeCtx();

    const result = await remoteMachineCreate.forwardRemoteCreate(
      ctx,
      createMsg({ id: `remote-create-dsh-${what.replace(/[^a-z]+/gi, '-')}`, agentType: 'dsh' }),
      moduleDepsWithAvailability([BOX_ROW], { 'box-instance-1': answer }),
    );

    assert.equal(result.ok, false, what);
    assert.equal(result.code, 'machine_agent_not_installed', what);
    assert.equal(result.error, 'DeepSeek Harness is not installed on Box A', what);
    assert.equal(FakeBoxSocket.instances.length, 0, `${what}: no box socket is opened — the dial seam is untouched`);
    assert.equal(frames.length, 1, what);
    assert.equal(frames[0].type, 'error', what);
    assert.equal(frames[0].code, 'machine_agent_not_installed', what);
    assert.equal(frames[0].message, 'DeepSeek Harness is not installed on Box A', what);
    assert.equal(frames[0].machine, 'box-instance-1', `${what}: the machine fields ride the refusal`);
    assert.equal(frames[0].machineName, 'Box A', what);
    assert.deepEqual(remoteMachineCreate.listMirrorSessions(), [], `${what}: nothing is mirrored`);
    remoteMachineCreate._resetMirrorSessionsForTests();
  }

  // The verdict is PER BOX: an answer about a different machine never refuses this one.
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const other = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(
    other.ctx,
    createMsg({ id: 'remote-create-dsh-other-box', agentType: 'dsh' }),
    moduleDepsWithAvailability([BOX_ROW], { 'some-other-box': { dsh: false } }),
  );
  const box = FakeBoxSocket.instances[0];
  assert.ok(box, 'a verdict about another box is not this box\'s verdict');
  assert.equal((await dialAndCreate(pending, box, 'box-dsh-other')).ok, true);
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('no installation verdict is ever a refusal — only an explicit "the box has no dsh"', async () => {
  const cases = [
    ['no read at all', undefined, undefined],
    ['the read answers undefined', {}, undefined],
    ['the read answers null', { 'box-instance-1': null }, null],
    ['the read answers a non-object', { 'box-instance-1': 'yes' }, 'yes'],
    ['an empty answer', { 'box-instance-1': {} }, {}],
    ['an answer with no dsh entry', { 'box-instance-1': { claude: { available: false } } }, { claude: { available: false } }],
    ['an explicit available:true', { 'box-instance-1': { agents: { dsh: { available: true, path: '/opt/dsh' } } } }, { agents: { dsh: { available: true } } }],
    ['a dsh entry the shape does not carry', { 'box-instance-1': { agents: { dsh: null } } }, { agents: { dsh: null } }],
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const [what, availability, injected] = cases[i];
    FakeBoxSocket.reset();
    remoteMachineCreate._resetMirrorSessionsForTests();
    const { frames, ctx } = fakeCtx();
    const deps = availability === undefined
      ? moduleDeps([BOX_ROW]) // no agentAvailabilityFor function at all
      : { ...moduleDeps([BOX_ROW]), registry: { listMachines: () => ({ machines: [BOX_ROW], hubNetworkSuspect: false }), agentAvailabilityFor: () => injected } };

    const pending = remoteMachineCreate.forwardRemoteCreate(
      ctx,
      createMsg({ id: `remote-create-dsh-unknown-${i}`, agentType: 'dsh' }),
      deps,
    );
    const box = FakeBoxSocket.instances[0];
    assert.ok(box, `${what}: no verdict means dial, exactly as before`);
    const result = await dialAndCreate(pending, box, `box-dsh-${i}`);
    assert.equal(result.ok, true, what);
    assert.equal(frames[0].type, 'created', what);
    remoteMachineCreate._resetMirrorSessionsForTests();
  }

  // A THROWING read is an unreadable verdict, not a refusal (REPORT disposition in _boxAgentMissing).
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const throwing = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(
    throwing.ctx,
    createMsg({ id: 'remote-create-dsh-throwing-read', agentType: 'dsh' }),
    {
      ...moduleDeps([BOX_ROW]),
      registry: { listMachines: () => ({ machines: [BOX_ROW], hubNetworkSuspect: false }), agentAvailabilityFor: () => { throw new Error('probe exploded'); } },
    },
  );
  const box = FakeBoxSocket.instances[0];
  assert.ok(box, 'a throwing availability read must not turn into a refusal');
  assert.equal((await dialAndCreate(pending, box, 'box-dsh-throwing')).ok, true);
  remoteMachineCreate._resetMirrorSessionsForTests();
});

// ---------------------------------------------------------------------------------------------
// the hub
// pushes its agent-skill bundle at forwarded create, and NOTHING about that push changes the create
//
// The push itself (lib/agent-bundle/push.js) has its own unit suite; what these tests pin is the
// CALL SITE: that it runs before the dial, that it is attempted for claude/codex creates only, that
// every failure is RECORDED rather than propagated, and that the forwarded frame is byte-identical
// whether the push succeeded or failed (the frame is the create's contract, the bundle is a
// convenience).
// ---------------------------------------------------------------------------------------------

const PUSH_TREE_HASH = `sha256:${'ab'.repeat(32)}`;
const PUSH_HELD_BACK = [{ agent: 'claude', kind: 'skill', name: 'windows-only', reason: 'platform' }];
const PUSH_RESULT_OK = Object.freeze({
  ok: true, treeHash: PUSH_TREE_HASH, uploadedBlobs: 3, uploadedBytes: 120, sentCount: 7, heldBack: PUSH_HELD_BACK,
});

/**
 * moduleDeps plus the push seam, recording everything the call site touches:
 *   state.calls       what push.js was handed (the machine + its options)
 *   state.rows        what the registry was told (the machine row's `skills` block)
 *   state.diagnostics the `agent-bundle-push-failed` emissions (the session diag log)
 */
function pushTestDeps(rows, { push, platform = 'linux', noCredential = false } = {}) {
  const state = { calls: [], rows: [], diagnostics: [] };
  const deps = {
    ...moduleDeps(rows),
    registry: {
      listMachines: () => ({ machines: rows, hubNetworkSuspect: false }),
      // the platform is the box's own `os`, read from the manifest this hub last probed.
      manifestHostFor: () => (platform === null ? null : { os: platform, arch: 'arm64', hostname: 'box-a' }),
      recordAgentBundlePush: (instanceId, result) => { state.rows.push({ instanceId, result }); },
    },
    pushAgentBundle: push || (async (machine, options) => {
      state.calls.push({ machine, options });
      return { ...PUSH_RESULT_OK };
    }),
    recordSessionDiagnostic: (...args) => { state.diagnostics.push(args); },
  };
  // A hub with no peer credential at all: the dial reports peer_credential_missing, the push reports
  // its own `agent_bundle_push_no_credential` — neither may stop the create.
  if (noCredential) deps.authHeaders = () => null;
  return { deps, state };
}

/** Drive the fake box socket through the handshake the module requires, and answer `created`. */
function answerBoxCreated(box, sessionId) {
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: sessionId, label: 'remote label' })));
}

test('the bundle push runs BEFORE the dial, and only for a claude/codex create', async () => {
  for (const agent of ['claude', 'codex']) {
    FakeBoxSocket.reset();
    remoteMachineCreate._resetMirrorSessionsForTests();
    const { deps, state } = pushTestDeps([BOX_ROW]);
    const { frames, ctx } = fakeCtx();

    const pending = remoteMachineCreate.forwardRemoteCreate(
      ctx, createMsg({ id: `push-${agent}`, agentType: agent }), deps,
    );

    // The push ran, and the dial has NOT happened yet: the push is awaited before it.
    assert.equal(state.calls.length, 1, `${agent}: the push ran exactly once`);
    assert.equal(FakeBoxSocket.instances.length, 0, `${agent}: no box socket exists while the push is in flight`);
    const [call] = state.calls;
    assert.deepEqual(call.machine, {
      instanceId: 'box-instance-1', url: 'http://127.0.0.1:9', displayName: 'Box A',
    }, `${agent}: the push targets the row it is forwarding to`);
    assert.equal(call.options.targetPlatform, 'linux', `${agent}: the bundle is built for the BOX's os`);
    assert.deepEqual(call.options.excludePlugins, [], `${agent}: this machine has no exclusions`);
    // The push authenticates with the SAME peer credential the dial uses — one credential per target.
    assert.equal(call.options.peerHeaders.Authorization, 'Bearer test-peer-token', agent);
    assert.equal(call.options.peerHeaders['X-CTM-Sync-Peer'], HUB_TAG, agent);

    await waitFor(() => FakeBoxSocket.instances.length === 1, { label: `${agent}: the dial opens after the push` });
    const box = FakeBoxSocket.instances[0];
    assert.deepEqual(box.options.headers, call.options.peerHeaders,
      `${agent}: the push and the dial agree on the credential for this target`);
    answerBoxCreated(box, `box-${agent}-1`);
    const result = await pending;
    assert.equal(result.ok, true, `${agent}: the create is forwarded`);
    assert.equal(frames[0].type, 'created', agent);
    // A successful push is recorded on the row and emits NO diagnostic.
    assert.deepEqual(state.rows, [{ instanceId: 'box-instance-1', result: PUSH_RESULT_OK }], agent);
    assert.deepEqual(state.diagnostics, [], `${agent}: a healthy push is not a diagnostic`);
  }

  // A SHELL create runs no coding CLI, so it ships no skills — and it reaches the dial without
  // yielding, which is what the synchronous decision buys.
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const shell = pushTestDeps([BOX_ROW]);
  const shellCtx = fakeCtx();
  const shellPending = remoteMachineCreate.forwardRemoteCreate(
    shellCtx.ctx, createMsg({ id: 'push-shell', cmd: '/bin/cat', args: ['-'] }), shell.deps,
  );
  assert.equal(shell.state.calls.length, 0, 'a plain shell create pushes nothing');
  assert.equal(shell.state.rows.length, 0, 'and writes nothing on the machine row');
  const shellBox = FakeBoxSocket.instances[0];
  assert.ok(shellBox, 'the shell create is dialled synchronously — nothing about the push defers it');
  answerBoxCreated(shellBox, 'box-shell-1');
  assert.equal((await shellPending).ok, true);
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('the push ships THIS machine\'s exclusions, resolved by the PRODUCTION dep', async () => {
  // `pushTestDeps` stubs the dep (see its comment) so the rest of this file never reads a hub data
  // dir. This one test deletes the stub on purpose: `forwardRemoteCreate` -> `_deps()` then resolves
  // `remote-machine-create`'s production dep, which reads `<data dir>/agent-bundle-exclude-plugins.json`
  // through `getDataDir()`. Point that single resolver at a temp dir for the duration and restore it
  // in `finally` (never at module load).
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-exclude-'));
  const previous = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  const skillTransfer = require('../lib/agent-bundle/skill-transfer');
  skillTransfer._resetExcludePluginsCacheForTests();
  try {
    FakeBoxSocket.reset();
    remoteMachineCreate._resetMirrorSessionsForTests();
    await skillTransfer.setExcludePlugins(dataDir, BOX_ROW.instanceId, ['plugin-b', 'plugin-a', 'plugin-a']);
    skillTransfer._resetExcludePluginsCacheForTests();

    const { deps, state } = pushTestDeps([BOX_ROW]);
    delete deps.agentBundleExcludePlugins;
    assert.equal(deps.agentBundleExcludePlugins, undefined,
      'the stub is gone, so the production dep is what the push call site resolves');

    const { frames, ctx } = fakeCtx();
    const pending = remoteMachineCreate.forwardRemoteCreate(
      ctx, createMsg({ id: 'exclude-1', agentType: 'claude' }), deps,
    );
    // The production dep loads the store with async fs, so the push starts one await later than with
    // the stub (push-before-dial ordering is pinned by the test above).
    await waitFor(() => state.calls.length === 1, { label: 'the push ran' });
    assert.deepEqual(state.calls[0].options.excludePlugins, ['plugin-a', 'plugin-b'],
      'the exclusion list came from the hub file, deduped and sorted');

    await waitFor(() => FakeBoxSocket.instances.length === 1, { label: 'the dial opens after the push' });
    answerBoxCreated(FakeBoxSocket.instances[0], 'box-exclude-1');
    assert.equal((await pending).ok, true);
    assert.equal(frames[0].type, 'created');
  } finally {
    if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous;
    skillTransfer._resetExcludePluginsCacheForTests();
    fs.rmSync(dataDir, { recursive: true, force: true });
    remoteMachineCreate._resetMirrorSessionsForTests();
  }
});

test('a FAILED push changes nothing — same payload, same frame, create forwarded', async () => {
  const runOnce = async (pushImpl, id) => {
    FakeBoxSocket.reset();
    remoteMachineCreate._resetMirrorSessionsForTests();
    const { deps, state } = pushTestDeps([BOX_ROW], { push: pushImpl });
    const { frames, ctx } = fakeCtx();
    const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg({ id, agentType: 'claude' }), deps);
    await waitFor(() => FakeBoxSocket.instances.length === 1, { label: 'the dial opens despite the push outcome' });
    const box = FakeBoxSocket.instances[0];
    answerBoxCreated(box, `box-${id}`);
    // The box sends nothing before its `hello` (its protocol gate drops a pre-handshake create), so
    // the forwarded frame is only on the wire once the handshake above has run.
    const sentFrame = box.sent.find((frame) => frame.type === 'create');
    return { result: await pending, frames, sentFrame, state, box };
  };
  // The SAME create both ways, so the only difference between the two runs is the push's outcome.
  const okRun = await runOnce(async () => ({ ...PUSH_RESULT_OK }), 'frame-identical');
  const failRun = await runOnce(
    async () => ({ ok: false, code: 'agent_bundle_push_timeout', detail: 'push exceeded 10000ms' }),
    'frame-identical',
  );

  assert.equal(failRun.result.ok, true, 'the create is forwarded even though the push failed');
  assert.equal(failRun.frames[0].type, 'created');
  // the wire frame the box receives is byte-identical (the push never touches `payload`).
  assert.deepEqual(failRun.sentFrame, okRun.sentFrame, 'the forwarded frame is byte-identical');
  assert.equal(failRun.sentFrame.type, 'create');
  assert.equal(failRun.sentFrame.agentType, 'claude');
  assert.equal(Object.prototype.hasOwnProperty.call(failRun.sentFrame, 'env'), false, 'the hole stays closed');
  assert.deepEqual(failRun.box.sent, okRun.box.sent,
    'the whole socket transcript is byte-identical — handshake + create');

  // …and the failure is REPORTED, not swallowed: the row keeps the code, the diag names machine + platform.
  assert.deepEqual(failRun.state.rows, [{
    instanceId: 'box-instance-1',
    result: { ok: false, code: 'agent_bundle_push_timeout', detail: 'push exceeded 10000ms' },
  }]);
  assert.deepEqual(failRun.state.diagnostics, [[
    'frame-identical',
    'agent-bundle-push-failed',
    { code: 'agent_bundle_push_timeout', machine: 'box-instance-1', platform: 'linux' },
  ]], 'the diagnostic names the create id, the machine and the platform — never a token');
  assert.deepEqual(okRun.state.diagnostics, [], 'the successful run emits nothing');
});

test('an unknown platform and a missing credential SKIP the push and name the code', async () => {
  // with no platform on file the hub pushes NOTHING — and the create is untouched.
  {
    FakeBoxSocket.reset();
    remoteMachineCreate._resetMirrorSessionsForTests();
    const { deps, state } = pushTestDeps([BOX_ROW], { platform: null });
    const { frames, ctx } = fakeCtx();
    const pending = remoteMachineCreate.forwardRemoteCreate(
      ctx, createMsg({ id: 'skip-platform', agentType: 'claude' }), deps,
    );

    assert.equal(state.calls.length, 0, 'nothing is pushed');
    assert.deepEqual(state.rows, [{
      instanceId: 'box-instance-1',
      result: {
        ok: false,
        code: 'agent_bundle_platform_unknown',
        detail: 'the machine has never reported a platform this hub can build a bundle for',
      },
    }], 'the skip is still recorded on the machine row');
    assert.deepEqual(state.diagnostics, [[
      'skip-platform',
      'agent-bundle-push-failed',
      { code: 'agent_bundle_platform_unknown', machine: 'box-instance-1', platform: '' },
    ]], 'the skip is reported, with no platform to name');

    const box = FakeBoxSocket.instances[0];
    assert.ok(box, 'the create is dialled anyway — skills never block a session');
    answerBoxCreated(box, 'box-skip-platform');
    const result = await pending;
    assert.equal(result.ok, true);
    assert.equal(frames[0].type, 'created');
    remoteMachineCreate._resetMirrorSessionsForTests();
  }

  // A hub with NO peer credential: the push names its own configuration error, and the dial then
  // fails with the credential error it already had before — the push never becomes the reason.
  {
    FakeBoxSocket.reset();
    remoteMachineCreate._resetMirrorSessionsForTests();
    const { deps, state } = pushTestDeps([BOX_ROW], { noCredential: true });
    const { frames, ctx } = fakeCtx();
    const result = await remoteMachineCreate.forwardRemoteCreate(
      ctx, createMsg({ id: 'skip-credential', agentType: 'claude' }), deps,
    );

    assert.equal(state.calls.length, 0, 'nothing is pushed without a credential');
    assert.equal(state.rows.length, 1, 'the skip is still recorded on the machine row');
    assert.equal(state.rows[0].result.ok, false);
    assert.equal(state.rows[0].result.code, 'agent_bundle_push_no_credential');
    assert.deepEqual(state.diagnostics, [[
      'skip-credential',
      'agent-bundle-push-failed',
      { code: 'agent_bundle_push_no_credential', machine: 'box-instance-1', platform: 'linux' },
    ]]);
    assert.equal(FakeBoxSocket.instances.length, 0,
      'no credential: the dial is refused before a socket exists');
    assert.equal(result.ok, false, 'the create fails on the CREDENTIAL, exactly as it did before');
    assert.equal(result.code, 'peer_credential_missing');
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, 'error');
    assert.equal(frames[0].code, 'peer_credential_missing');
    remoteMachineCreate._resetMirrorSessionsForTests();
  }
});

test('the machine row carries the push state — sentTreeHash after a success, pushError after a failure', async () => {
  // The row view the machines API serves (`GET /api/machines` → registry.listMachines). NOTE:
  // lib/api/machines.js's GET handler builds its response from an explicit field whitelist, so the
  // `skills` block reaches a client only once that whitelist carries it — reported as a follow-up,
  // not edited here (that file is outside this change's scope).
  const registry = require('../lib/machine-registry');
  registry._resetMachineRegistryStateForTests();
  const row = {
    instanceId: 'box-instance-1', displayName: 'Box A', url: 'http://127.0.0.1:9',
    enabled: 1, health: 'reachable', lastSeenAt: 1000,
  };
  const db = { listMachineRows: () => [row] };
  const view = () => registry.listMachines({ db }).machines[0];

  assert.equal(view().skills, null, 'a process that has pushed nothing reads null — never a zeroed tree');

  const revisionBeforeSuccess = registry.registryRevision();
  registry.recordAgentBundlePush('box-instance-1', PUSH_RESULT_OK, { now: () => 111 });
  assert.deepEqual(view().skills, {
    sentTreeHash: PUSH_TREE_HASH, sentAt: 111, sentCount: 7, heldBack: PUSH_HELD_BACK, pushError: null,
    // the block is the UNION of the last push and the last inventory read. This hub has
    // never read this box's own skills, and "never read" is null — never a zeroed list.
    onBox: null, checkedAt: null,
    // the block also carries this hub's per-machine plugin exclusions — empty here.
    excludePlugins: [],
    // the plugin NAMES the last push carried (the Review dialog's checklist). This
    // push result reports no items, so the list is empty — never absent.
    plugins: [],
    // this result carried no `timings`, so the block reads null — never a zeroed set.
    pushTimings: null,
  });
  assert.ok(registry.registryRevision() > revisionBeforeSuccess,
    'a skills change is registry news — a snapshot reader must re-read (no new timer)');

  const revisionBeforeFailure = registry.registryRevision();
  registry.recordAgentBundlePush('box-instance-1', { ok: false, code: 'agent_bundle_push_timeout' }, { now: () => 222 });
  assert.deepEqual(view().skills, {
    sentTreeHash: PUSH_TREE_HASH, sentAt: 111, sentCount: 7, heldBack: PUSH_HELD_BACK,
    pushError: { code: 'agent_bundle_push_timeout', at: 222 },
    onBox: null, checkedAt: null,
    excludePlugins: [],
    plugins: [],
    pushTimings: null,
  }, 'a failure keeps the last SUCCESSFUL tree and stamps the error (the box is still running it)');
  assert.ok(registry.registryRevision() > revisionBeforeFailure);

  const revisionAfterFailure = registry.registryRevision();
  registry.recordAgentBundlePush('box-instance-1', { ok: false, code: 'agent_bundle_push_timeout' }, { now: () => 222 });
  assert.equal(registry.registryRevision(), revisionAfterFailure, 're-stamping the same failure is not a change');
  assert.equal(registry.agentBundlePushFor('box-instance-1').pushError.code, 'agent_bundle_push_timeout');
  assert.equal(registry.agentBundlePushFor('no-such-box'), null);
  assert.equal(registry.manifestHostFor('box-instance-1'), null, 'nothing probed this box yet');

  // …and the forwarded create WRITES that row: one failing push lands as `skills.pushError`.
  registry._resetMachineRegistryStateForTests();
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const { frames, ctx } = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(
    ctx,
    createMsg({ id: 'row-wire', agentType: 'claude' }),
    {
      ...moduleDeps([row]),
      // The REAL registry is injected here (unlike the stubs above): its `listMachines` reads
      // `deps.db.listMachineRows`, so the row has to be reachable through the db seam too.
      db,
      registry: { ...registry, manifestHostFor: () => ({ os: 'linux' }) },
      pushAgentBundle: async () => ({ ok: false, code: 'agent_bundle_push_http_413', detail: 'too large' }),
    },
  );
  await waitFor(() => FakeBoxSocket.instances.length === 1, { label: 'the create is forwarded after the failed push' });
  answerBoxCreated(FakeBoxSocket.instances[0], 'box-row-wire');
  assert.equal((await pending).ok, true);
  assert.equal(frames[0].type, 'created');
  const skills = view().skills;
  assert.ok(skills, 'the row now carries the push state');
  assert.deepEqual(skills.pushError, { code: 'agent_bundle_push_http_413', at: skills.pushError.at });
  assert.equal(skills.sentTreeHash, null, 'no push has ever succeeded for this box');
  remoteMachineCreate._resetMirrorSessionsForTests();
  registry._resetMachineRegistryStateForTests();
});

// ---------------------------------------------------------------------------------------------
// The push outlives the create's wait, and its late result still reaches the machine row.

test('a push that times out then lands late records the timeout, then the ok', async () => {
  const registry = require('../lib/machine-registry');
  registry._resetMachineRegistryStateForTests();
  const row = {
    instanceId: 'box-instance-1', displayName: 'Box A', url: 'http://127.0.0.1:9',
    enabled: 1, health: 'reachable', lastSeenAt: 1000,
  };
  const db = { listMachineRows: () => [row] };
  const view = () => registry.listMachines({ db }).machines[0].skills;
  const lateTreeHash = `sha256:${'a'.repeat(64)}`;

  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const { frames, ctx } = fakeCtx();
  const state = { rows: [], diagnostics: [] };
  let late = null;

  const pending = remoteMachineCreate.forwardRemoteCreate(
    ctx,
    createMsg({ id: 'late', agentType: 'claude' }),
    {
      ...moduleDeps([row]),
      db,
      // The REAL registry (its `listMachines` reads `deps.db.listMachineRows`); each write is also
      // captured so the ordering of the two recordings is assertable.
      registry: {
        ...registry,
        manifestHostFor: () => ({ os: 'linux' }),
        recordAgentBundlePush: (instanceId, result) => {
          state.rows.push({ instanceId, result });
          return registry.recordAgentBundlePush(instanceId, result);
        },
      },
      // The push's CALLER's wait ran out: the continuing timeout comes back at the budget, and the
      // push's real result is handed to `options.onLateResult` later.
      pushAgentBundle: async (machine, options) => {
        late = options.onLateResult;
        return {
          ok: false,
          code: 'agent_bundle_push_timeout',
          detail: 'push exceeded 10000ms in upload; continuing in background',
          phase: 'upload',
          continuing: true,
          timings: { buildMs: 600, missingMs: 120, readMs: 440, uploadMs: 2000, manifestMs: 0, totalMs: 3160, batches: 2, batchesDone: 1 },
        };
      },
      recordSessionDiagnostic: (...args) => { state.diagnostics.push(args); },
    },
  );

  await waitFor(() => FakeBoxSocket.instances.length === 1, { label: 'the create is forwarded at the budget, not at the late result' });
  answerBoxCreated(FakeBoxSocket.instances[0], 'box-late');
  assert.equal((await pending).ok, true, 'the create is forwarded as soon as the budgeted push call resolves');
  assert.equal(frames[0].type, 'created');

  // The timeout is on the row: the error names the box, the phase and that the push is still going.
  assert.equal(typeof late, 'function', 'the call site handed the push an onLateResult hook');
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0].result.continuing, true);
  assert.equal(view().pushError.continuing, true);
  assert.equal(view().pushError.code, 'agent_bundle_push_timeout');
  assert.equal(view().sentTreeHash, null, 'the timed-out push has delivered nothing yet');
  assert.deepEqual(view().pushTimings, {
    buildMs: 600, missingMs: 120, readMs: 440, uploadMs: 2000, manifestMs: 0, totalMs: 3160, batches: 2, batchesDone: 1,
  });
  assert.deepEqual(state.diagnostics, [[
    'late',
    'agent-bundle-push-failed',
    {
      code: 'agent_bundle_push_timeout',
      machine: 'box-instance-1',
      platform: 'linux',
      phase: 'upload',
      continuing: true,
      timings: { buildMs: 600, missingMs: 120, readMs: 440, uploadMs: 2000, manifestMs: 0, totalMs: 3160, batches: 2, batchesDone: 1 },
    },
  ]], 'the diagnostic says which phase ate the budget and that the push continues');

  // …then the push lands. The create was ALREADY forwarded when this arrives (the frame count below
  // is read at delivery time), so a late result can never hold a session.
  const framesAtLateResult = frames.length;
  late({ ok: true, treeHash: lateTreeHash, sentCount: 3, heldBack: [], timings: { buildMs: 610, totalMs: 4200, batches: 2, batchesDone: 2 } });

  assert.equal(framesAtLateResult, 1, 'the create frame was already sent when the late result arrived');
  assert.equal(view().pushError, null, 'a LATE ok clears pushError exactly as an on-time ok does');
  assert.equal(view().sentTreeHash, lateTreeHash);
  assert.deepEqual(view().pushTimings, { buildMs: 610, totalMs: 4200, batches: 2, batchesDone: 2 });
  assert.equal(state.rows.length, 2, 'the row was written twice: the timeout, then the late ok');
  assert.equal(state.diagnostics.length, 1, 'a landing push raises no new diagnostic');

  remoteMachineCreate._resetMirrorSessionsForTests();
  registry._resetMachineRegistryStateForTests();
});

// ---------------------------------------------------------------------------------------------
// The hub's [remote-create] line and the dial timings.
//
// The line is the hub's half of "every hop says where the time went": ONE line per return of
// forwardRemoteCreate, a FIXED key set in a fixed order, `-` for "no value" and `-1` for "this phase
// never ran". `timings` on sendRemoteCreate's result is the machine-readable form of the same dial.
// No behaviour is pinned here that the tests above do not already pin: the frames, codes and
// timeouts are unchanged — only the numbers and the line are new.
// ---------------------------------------------------------------------------------------------

/** The [remote-create] lines console.log saw (t.mock restores console.log when the test ends). */
function rcCapture(t) {
  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.map((a) => String(a)).join(' ')); });
  return { lines, rc: () => lines.filter((line) => line.startsWith('[remote-create] ')) };
}

/** key=value -> object, in the line's own order (so key ORDER is assertable). */
function rcFields(line) {
  const out = {};
  for (const part of line.slice('[remote-create] '.length).split(' ')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

/** The line's fixed key set, in the spec's order. */
const RC_KEYS = ['id', 'machine', 'agent', 'outcome', 'code', 'pushMs', 'pushCode',
  'connectMs', 'helloMs', 'acceptedMs', 'replyMs', 'totalMs', 'buildMs', 'missingMs', 'readMs', 'uploadMs', 'manifestMs', 'haveTreeMs'];

/** A number token on the line: an integer, never a float and never NaN (that is why it is a string). */
function assertMs(token, what) {
  assert.match(token, /^-?\d+$/, `${what} is an integer ms token, got ${token}`);
  return Number(token);
}

test('every HUB-SIDE refusal before the dial logs exactly one [remote-create] line with outcome=refused', async (t) => {
  const cap = rcCapture(t);
  const cases = [
    ['loop guard', 'machine_forward_loop', () => {
      const loop = { frames: [], ctx: { ws: { readyState: 1 }, headers: { 'x-ctm-forwarded-by': 'box-hub' }, send: (raw) => loop.frames.push(JSON.parse(raw)) } };
      return remoteMachineCreate.forwardRemoteCreate(loop.ctx, createMsg({ id: 'loopguard-1234567' }), moduleDeps([BOX_ROW]));
    }],
    ['machine is not registered', 'machine_unreachable', () => remoteMachineCreate.forwardRemoteCreate(fakeCtx().ctx, createMsg({ id: 'unreg-1234567' }), moduleDeps([]))],
    ['machine is disabled', 'machine_unreachable', () => remoteMachineCreate.forwardRemoteCreate(fakeCtx().ctx, createMsg({ id: 'disabl-1234567' }), moduleDeps([{ ...BOX_ROW, enabled: false }]))],
    ['machine has no url', 'machine_unreachable', () => remoteMachineCreate.forwardRemoteCreate(fakeCtx().ctx, createMsg({ id: 'nourl-1234567' }), moduleDeps([{ ...BOX_ROW, url: '' }]))],
    ['machine is unreachable by the last probe', 'machine_unreachable', () => remoteMachineCreate.forwardRemoteCreate(fakeCtx().ctx, createMsg({ id: 'unheal-1234567' }), moduleDeps([{ ...BOX_ROW, health: 'unreachable' }]))],
    ['the box has no dsh', 'machine_agent_not_installed', () => remoteMachineCreate.forwardRemoteCreate(
      fakeCtx().ctx, createMsg({ id: 'nodsh-1234567', agentType: 'dsh' }),
      { ...moduleDeps([BOX_ROW]), registry: { listMachines: () => ({ machines: [BOX_ROW], hubNetworkSuspect: false }), agentAvailabilityFor: () => ({ dsh: { available: false } }) } },
    )],
    ['the box CLI is signed out', 'machine_agent_signed_out', () => remoteMachineCreate.forwardRemoteCreate(
      fakeCtx().ctx, createMsg({ id: 'signedoutt', agentType: 'claude' }),
      moduleDepsWithAuth([BOX_ROW], { 'box-instance-1': BOX_SIGNED_OUT_CLAUDE }),
    )],
    ['no peer credential', 'peer_credential_missing', () => remoteMachineCreate.forwardRemoteCreate(
      fakeCtx().ctx, createMsg({ id: 'nocred-1234567' }), { ...moduleDeps([BOX_ROW]), authHeaders: () => null },
    )],
  ];
  for (const [what, code, run] of cases) {
    FakeBoxSocket.reset();
    remoteMachineCreate._resetMirrorSessionsForTests();
    const before = cap.rc().length;
    const result = await run();
    const newLines = cap.rc().slice(before);
    assert.equal(result.ok, false, what);
    assert.equal(result.code, code, what);
    assert.equal(newLines.length, 1, `${what}: exactly ONE [remote-create] line`);
    const f = rcFields(newLines[0]);
    assert.deepEqual(Object.keys(f), RC_KEYS, `${what}: the fixed key set, in the spec's order`);
    assert.equal(f.outcome, 'refused', `${what}: a refusal before the dial is outcome=refused, never failed`);
    assert.equal(f.code, code, what);
    assert.equal(f.machine, 'box-instance-1', `${what}: the line names the requested machine`);
    assert.equal(f.agent, what === 'the box has no dsh' ? 'dsh' : what === 'the box CLI is signed out' ? 'claude' : '-', `${what}: the agent key, or - when the create names no agent`);
    assert.equal(f.pushMs, '-1', `${what}: no push ran`);
    assert.equal(f.pushCode, '-', what);
    // Nothing was dialled, so no dial phase was reached — not even the connect.
    for (const key of ['connectMs', 'helloMs', 'acceptedMs', 'replyMs']) assert.equal(f[key], '-1', `${what}: ${key}`);
    assert.ok(assertMs(f.totalMs, `${what}: totalMs`) >= 0, what);
    assert.equal(FakeBoxSocket.instances.length, 0, `${what}: nothing is dialled`);
  }
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('a created, a relayed box error and a close before reply each log one [remote-create] line', async (t) => {
  const cap = rcCapture(t);

  // (1) created — a plain shell create, which pushes nothing.
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const okCtx = fakeCtx();
  const okPending = remoteMachineCreate.forwardRemoteCreate(okCtx.ctx, createMsg({ id: 'created-1234567', cmd: '/bin/cat' }), moduleDeps([BOX_ROW]));
  const okBox = FakeBoxSocket.instances[0];
  okBox.emit('open');
  okBox.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  okBox.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'created-1234567', label: 'remote label' })));
  assert.equal((await okPending).ok, true);
  {
    const f = rcFields(cap.rc().at(-1));
    assert.equal(f.id, 'created-', 'the id is the first 8 chars of the create id');
    assert.equal(f.machine, 'box-instance-1');
    assert.equal(f.agent, '-', 'a /bin/cat create names no agent');
    assert.equal(f.outcome, 'created');
    assert.equal(f.code, '-', 'a successful create has no code');
    assert.equal(f.pushMs, '-1');
    assert.equal(f.pushCode, '-');
    assert.ok(assertMs(f.connectMs, 'connectMs') >= 0, 'the socket opened, so connectMs is measured');
    assert.ok(assertMs(f.helloMs, 'helloMs') >= 0, 'the box said hello, so helloMs is measured');
    assert.equal(f.acceptedMs, '-1', 'this box never sent create-accepted, so the phase stays unreached');
    assert.ok(assertMs(f.replyMs, 'replyMs') >= 0, 'the box replied, so replyMs is measured');
    const connectMs = Number(f.connectMs);
    const replyMs = Number(f.replyMs);
    assert.ok(replyMs >= connectMs, `the reply cannot precede the connect (connectMs=${connectMs} replyMs=${replyMs})`);
    assert.ok(assertMs(f.totalMs, 'totalMs') >= 0);
  }

  // (2) the box's own error frame — outcome=failed (the dial started) with the box's code verbatim.
  const errCtx = fakeCtx();
  const errPending = remoteMachineCreate.forwardRemoteCreate(errCtx.ctx, createMsg({ id: 'boxerror-r2' }), moduleDeps([BOX_ROW]));
  const errBox = FakeBoxSocket.instances[1];
  errBox.emit('open');
  errBox.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  errBox.emit('message', Buffer.from(JSON.stringify({ type: 'error', code: 'session_exists', message: 'already running' })));
  assert.equal((await errPending).code, 'session_exists');
  const errLine = rcFields(cap.rc().at(-1));
  assert.equal(errLine.outcome, 'failed', 'a box refusal arrives AFTER the dial, so it is a failure, not a refusal');
  assert.equal(errLine.code, 'session_exists');
  assert.ok(Number(errLine.replyMs) >= 0, 'the box answered, so replyMs is measured');

  // (3) the socket dies before any reply — a failure with NO reply phase.
  const closeCtx = fakeCtx();
  const closePending = remoteMachineCreate.forwardRemoteCreate(closeCtx.ctx, createMsg({ id: 'closedr-1234567' }), moduleDeps([BOX_ROW]));
  const closeBox = FakeBoxSocket.instances[2];
  closeBox.emit('open');
  closeBox.emit('close');
  assert.equal((await closePending).code, 'machine_unreachable');
  const closeLine = rcFields(cap.rc().at(-1));
  assert.equal(closeLine.outcome, 'failed');
  assert.equal(closeLine.code, 'machine_unreachable');
  assert.ok(Number(closeLine.connectMs) >= 0, 'the socket had opened before it died');
  assert.equal(closeLine.replyMs, '-1', 'a close before the reply is NOT a reply: replyMs stays -1');

  assert.equal(cap.rc().length, 3, 'three returns, exactly three [remote-create] lines');
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('the 15 s phase timeout logs one [remote-create] line with no reply phase (fake-timer harness)', async (t) => {
  const cap = rcCapture(t);
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  // The module's own timer seam (deps.setTimeoutFn): the 15 s phase-A timer is captured, never waited
  // on — the harness the link tests in this file already use, with the delay recorded.
  const timers = [];
  const deps = {
    ...moduleDeps([BOX_ROW]),
    setTimeoutFn: (fn, ms) => { timers.push({ fn, ms }); return 0; },
    clearTimeoutFn: () => {},
  };
  const { ctx } = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg({ id: 'timeout-1234567' }), deps);
  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  assert.equal(timers.length, 1, 'the dial arms exactly one phase-A timer');
  assert.equal(timers[0].ms, remoteMachineCreate.DEFAULT_TIMEOUT_MS, 'phase A is the unchanged 15 s dial budget');
  assert.equal(remoteMachineCreate.DEFAULT_TIMEOUT_MS, 15000);
  timers[0].fn();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'machine_unreachable');
  assert.equal(result.error, 'timeout');
  const f = rcFields(cap.rc().at(-1));
  assert.equal(cap.rc().length, 1, 'exactly one line');
  assert.equal(f.outcome, 'failed');
  assert.equal(f.code, 'machine_unreachable');
  assert.equal(f.acceptedMs, '-1');
  assert.equal(f.replyMs, '-1', 'a timeout is not a reply');
  assert.ok(Number(f.helloMs) >= 0, 'the box had said hello before the timer fired');
  assert.ok(assertMs(f.totalMs, 'totalMs') >= 0, 'totalMs covers the whole forward, including the timed-out dial');
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('a push that times out before the dial is pushMs/pushCode on the line, and never changes the create', async (t) => {
  const cap = rcCapture(t);
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  // A custom `push` replaces pushTestDeps' recording default, so the call is recorded here.
  const pushes = [];
  const { deps } = pushTestDeps([BOX_ROW], {
    push: async (machine, options) => {
      pushes.push({ machine, options });
      return {
        ok: false, code: 'agent_bundle_push_timeout', continuing: true,
        timings: { buildMs: 12, missingMs: 3, readMs: 0, uploadMs: 9000, manifestMs: 0, totalMs: 10000, batches: 1, batchesDone: 0 },
      };
    },
  });
  const { ctx } = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg({ id: 'pushslow1234567', agentType: 'claude' }), deps);
  assert.equal(pushes.length, 1, 'the push ran, exactly once');
  await waitFor(() => FakeBoxSocket.instances.length === 1, { label: 'the dial opens after the push' });
  const box = FakeBoxSocket.instances[0];
  answerBoxCreated(box, 'pushslow1234567');
  assert.equal((await pending).ok, true, 'a failed push never changes the create');
  const f = rcFields(cap.rc().at(-1));
  assert.equal(cap.rc().length, 1);
  assert.equal(f.id, 'pushslow');
  assert.equal(f.agent, 'claude', 'the line names the agent the push was for');
  assert.equal(f.outcome, 'created');
  assert.equal(f.code, '-', 'the push failure is NOT the create code');
  assert.equal(f.pushMs, '10000', "the push's own totalMs (the caller's wait) is pushMs");
  assert.equal(f.pushCode, 'agent_bundle_push_timeout');
  assert.ok(Number(f.replyMs) >= 0);
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('sendRemoteCreate results carry timings {connectMs,helloMs,acceptedMs,replyMs} — numbers, -1 when unreached', async () => {
  FakeBoxSocket.reset();
  const deps = { ...moduleDeps([BOX_ROW]), instanceId: 'box-instance-1' };

  // A dial that reaches the reply: connect and hello and reply are measured; accepted is not, because
  // this box never sends create-accepted (phase A runs straight through).
  const okPending = remoteMachineCreate.sendRemoteCreate({ machineUrl: BOX_ROW.url, payload: { id: 'x1' }, deps });
  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'box-x1' })));
  const okResult = await okPending;
  assert.equal(okResult.ok, true);
  assert.deepEqual(Object.keys(okResult.timings).sort(), ['acceptedMs', 'connectMs', 'helloMs', 'replyMs'],
    'exactly the four timing keys, accepted included (fills it in)');
  for (const [key, value] of Object.entries(okResult.timings)) {
    assert.equal(typeof value, 'number', `${key} is a number, not a string`);
    assert.ok(Number.isInteger(value), `${key} is an integer ms`);
    assert.ok(value >= -1, `${key} is -1 or a real duration`);
  }
  assert.ok(okResult.timings.connectMs >= 0 && okResult.timings.helloMs >= 0 && okResult.timings.replyMs >= 0);
  assert.equal(okResult.timings.acceptedMs, -1);
  assert.equal(okResult.accepted, false, 'a dial whose box never sent create-accepted says so');

  // A dial that never starts (no peer credential): every phase is -1, and the timings key is still
  // there — a caller never has to guess whether the object exists (nothing was reached).
  const noCred = await remoteMachineCreate.sendRemoteCreate({
    machineUrl: BOX_ROW.url, payload: { id: 'x2' }, deps: { ...deps, authHeaders: () => null },
  });
  assert.equal(noCred.ok, false);
  assert.equal(noCred.code, 'peer_credential_missing');
  assert.equal(noCred.accepted, false);
  assert.deepEqual(noCred.timings, { connectMs: -1, helloMs: -1, acceptedMs: -1, replyMs: -1 });
  assert.equal(FakeBoxSocket.instances.length, 1, 'no socket is opened without a credential');

  // A dial whose socket dies before the reply: connect is measured, reply is -1.
  const diedPending = remoteMachineCreate.sendRemoteCreate({ machineUrl: BOX_ROW.url, payload: { id: 'x3' }, deps });
  const died = FakeBoxSocket.instances[1];
  died.emit('open');
  died.emit('close');
  const diedResult = await diedPending;
  assert.equal(diedResult.code, 'machine_unreachable');
  assert.ok(diedResult.timings.connectMs >= 0);
  assert.equal(diedResult.timings.replyMs, -1);
  assert.equal(diedResult.timings.helloMs, -1, 'the box never said hello');
});

// ---------------------------------------------------------------------------------------------
// The hub forward waits in TWO phases.
//
// Phase A (DEFAULT_TIMEOUT_MS, unchanged) runs from the dial to the box's `create-accepted` — or
// straight through to `created`/`error`, which is what a box that does not speak the new frame still
// answers. A `create-accepted` naming THIS create's id ends phase A, relays the frame to
// the browser with machine/machineName, records the mirror registration and arms phase B
// (CREATE_ACCEPTED_CEILING_MS). After acceptance the BOX owns the create: silence, close or socket
// error is `machine_create_unconfirmed` — a warning the client shows while keeping the pending create
// and the hub never cancels it, so nothing is sent to the box on any phase-B exit.
//
// The dial's timer seam (`deps.setTimeoutFn`/`deps.clearTimeoutFn`, already used by the fixtures above) is the
// clock here: every armed timer is captured with its delay and fired by the test, so "at 1 s", "at
// 40 s" and "120 s later" are exact rather than waited for.
// ---------------------------------------------------------------------------------------------

/** The dial's timer seam: every armed timer is captured (never waited on) and fired by index. */
function fakeDialTimers() {
  const timers = [];
  return {
    timers,
    /** The timers still ARMED — what the dial is actually waiting on right now. */
    armed: () => timers.filter((t) => !t.cleared),
    fire: (index) => { timers[index].cleared = true; timers[index].fn(); },
    deps: {
      setTimeoutFn: (fn, ms) => { const handle = { fn, ms, cleared: false }; timers.push(handle); return handle; },
      clearTimeoutFn: (handle) => { if (handle) handle.cleared = true; },
    },
  };
}

/** The acceptance frame a box sends just after admission, for `id`. */
function createAcceptedFrame(id, overrides = {}) {
  return Buffer.from(JSON.stringify({ type: 'create-accepted', id, load1: 3.2, cores: 8, at: 1, ...overrides }));
}

test('only THIS create\'s create-accepted ends phase A; the frame is relayed, the mirror recorded, phase B armed', async (t) => {
  const cap = rcCapture(t);
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const timers = fakeDialTimers();
  const refreshed = [];
  const deps = { ...moduleDeps([BOX_ROW]), ...timers.deps, refreshCatalog: (id) => refreshed.push(id) };
  const { frames, ctx } = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg({ id: 'accepted-1234567' }), deps);

  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  assert.equal(timers.timers.length, 1, 'phase A is the only timer armed before the box accepts');
  assert.equal(timers.timers[0].ms, remoteMachineCreate.DEFAULT_TIMEOUT_MS);

  // an acceptance for a DIFFERENT id belongs to another client of the same box endpoint. It
  // must not clear phase A, arm phase B, relay anything or register a mirror.
  box.emit('message', createAcceptedFrame('some-other-create'));
  assert.equal(timers.timers.length, 1, 'a mismatched id arms no phase-B timer');
  assert.equal(timers.armed().length, 1, 'and phase A is still armed');
  assert.deepEqual(frames, [], 'nothing is relayed to the browser for another create');
  assert.deepEqual(remoteMachineCreate.listMirrorSessions(), [], 'and no mirror registration is recorded');

  // the real acceptance — phase A cleared, one relayed frame, the mirror, phase B armed.
  box.emit('message', createAcceptedFrame('accepted-1234567', { load1: 3.2, cores: 8, at: 1 }));
  assert.equal(timers.timers[0].cleared, true, 'phase A is cleared the moment the box accepts');
  assert.deepEqual(frames, [{
    type: 'create-accepted', id: 'accepted-1234567', load1: 3.2, cores: 8, at: 1,
    machine: 'box-instance-1', machineName: 'Box A',
  }], 'the browser gets the box frame verbatim plus machine/machineName (the `created` relay shape)');
  assert.equal(remoteMachineCreate.listMirrorSessions()[0].sessionId, 'accepted-1234567',
    'recordMirrorSession runs at ACCEPTANCE, not only at created');
  assert.equal(remoteMachineCreate.getLocalMirrorSession('accepted-1234567').machineInstanceId, 'box-instance-1');
  const phaseB = timers.armed();
  assert.equal(phaseB.length, 1, 'exactly one timer — phase B — is armed after acceptance');
  assert.equal(phaseB[0].ms, remoteMachineCreate.CREATE_ACCEPTED_CEILING_MS);
  assert.equal(remoteMachineCreate.CREATE_ACCEPTED_CEILING_MS, 120000);

  // A SECOND acceptance for the same id is not a second phase: onAccepted runs exactly once.
  box.emit('message', createAcceptedFrame('accepted-1234567'));
  assert.equal(timers.timers.length, 2, 'a repeated acceptance does not arm a second phase-B timer');
  assert.equal(frames.length, 1, 'and does not relay a second acceptance');

  // 40 s after acceptance — inside phase B — the box answers `created`. The forward succeeds
  // on the SAME dial, with no error frame anywhere.
  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'box-session-3a', label: 'remote label' })));
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'box-session-3a');
  assert.equal(frames.length, 2, 'exactly two frames reached the browser: the acceptance, then created');
  assert.equal(frames[1].type, 'created');
  assert.equal(frames[1].machine, 'box-instance-1');
  assert.equal(frames[1].machineName, 'Box A');
  assert.equal(frames.filter((f) => f.type === 'error').length, 0, 'no error frame — the create succeeded');
  assert.deepEqual(refreshed, ['box-instance-1'], 'the success path still refreshes the catalog exactly once');
  assert.equal(cap.rc().length, 1, 'exactly one [remote-create] line for the one return');
  const f = rcFields(cap.rc().at(-1));
  assert.equal(f.outcome, 'created');
  assert.equal(f.code, '-');
  assert.ok(Number(f.acceptedMs) >= 0, 'the line carries the acceptance phase');
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('a box that never accepts expires phase A at 15 s — machine_unreachable "timeout", with the create id on the frame', async (t) => {
  const cap = rcCapture(t);
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const timers = fakeDialTimers();
  const refreshed = [];
  const deps = { ...moduleDeps([BOX_ROW]), ...timers.deps, refreshCatalog: (id) => refreshed.push(id) };
  const { frames, ctx } = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg({ id: 'never-accepted-1' }), deps);

  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  assert.equal(timers.timers.length, 1, 'no acceptance means no phase-B timer');
  assert.equal(timers.timers[0].ms, 15000, 'phase A is the unchanged 15 s dial budget');

  timers.fire(0);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'machine_unreachable');
  assert.equal(result.error, 'timeout');
  assert.equal(box.closed, true, 'phase A still terminates the socket exactly as today');
  assert.deepEqual(frames, [{
    type: 'error', code: 'machine_unreachable', message: 'timeout',
    machine: 'box-instance-1', machineName: 'Box A', id: 'never-accepted-1',
  }], 'the refusal carries the create id so the client can match its pending create');
  assert.deepEqual(refreshed, [], 'a phase-A timeout refreshes nothing — nothing was created');
  const f = rcFields(cap.rc().at(-1));
  assert.equal(cap.rc().length, 1, 'exactly one line');
  assert.equal(f.outcome, 'failed');
  assert.equal(f.code, 'machine_unreachable');
  assert.equal(f.acceptedMs, '-1');
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('accepted then 120 s of silence → ONE machine_create_unconfirmed with the id, a catalog refresh, and nothing more sent to the box', async (t) => {
  const cap = rcCapture(t);
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const timers = fakeDialTimers();
  const refreshed = [];
  const deps = { ...moduleDeps([BOX_ROW]), ...timers.deps, refreshCatalog: (id) => refreshed.push(id) };
  const { frames, ctx } = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg({ id: 'unconfirmed-1234' }), deps);

  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  box.emit('message', createAcceptedFrame('unconfirmed-1234'));
  const phaseB = timers.armed();
  assert.equal(phaseB.length, 1);
  assert.equal(phaseB[0].ms, 120000, 'phase B is the 120 s create-accepted ceiling');
  const sentAtAcceptance = box.sent.length;
  assert.equal(sentAtAcceptance, 2, 'the dial sent the handshake and the create, and nothing else');

  phaseB[0].fn(); // 120 s later
  const result = await pending;
  assert.equal(result.ok, false, 'silence after acceptance is not a success');
  assert.equal(result.code, 'machine_create_unconfirmed', 'and it is not machine_unreachable either');
  assert.equal(result.error, 'accepted_then_timeout');
  assert.equal(box.closed, true, 'the hub stops waiting on the socket');
  assert.deepEqual(frames.map((f) => f.type), ['create-accepted', 'error'], 'one acceptance, then exactly one error');
  assert.deepEqual(frames[1], {
    type: 'error', code: 'machine_create_unconfirmed', message: 'accepted_then_timeout',
    machine: 'box-instance-1', machineName: 'Box A', id: 'unconfirmed-1234',
  }, 'the warning frame names the create so the client keeps and reconciles the pending entry');
  assert.deepEqual(refreshed, ['box-instance-1'], 'refreshCatalog runs on the unconfirmed path too');
  assert.equal(cap.rc().length, 1, 'exactly one [remote-create] line');
  const f = rcFields(cap.rc().at(-1));
  assert.equal(f.outcome, 'unconfirmed', 'the line says unconfirmed, never created and never failed');
  assert.equal(f.code, 'machine_create_unconfirmed');
  assert.ok(Number(f.acceptedMs) >= 0, 'the acceptance phase is on the line');
  assert.equal(f.replyMs, '-1', 'a phase-B timeout is not a reply');

  // after the phase-B timer fired, NOTHING crosses to the box — not an answer to a late
  // hello, and not the `created` the box eventually sends. The hub only stops WAITING.
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'unconfirmed-1234', label: 'remote label' })));
  assert.equal(box.sent.length, sentAtAcceptance, 'nothing is sent to the box after the phase-B timeout');
  assert.equal(frames.length, 2, 'the late created frame is not relayed as a success either');
  assert.equal(cap.rc().length, 1, 'and it produces no second [remote-create] line');
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('accepted then a socket close (or a socket error) → machine_create_unconfirmed with accepted_then_closed / accepted_then_socket_error', async (t) => {
  const cap = rcCapture(t);
  for (const [what, kill, detail] of [
    ['close', (box) => box.emit('close'), 'accepted_then_closed'],
    ['error', (box) => box.emit('error', new Error('ECONNRESET')), 'accepted_then_socket_error'],
  ]) {
    FakeBoxSocket.reset();
    remoteMachineCreate._resetMirrorSessionsForTests();
    const timers = fakeDialTimers();
    const refreshed = [];
    const deps = { ...moduleDeps([BOX_ROW]), ...timers.deps, refreshCatalog: (id) => refreshed.push(id) };
    const { frames, ctx } = fakeCtx();
    const id = `accepted-${what}-1234`;
    const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg({ id }), deps);
    const box = FakeBoxSocket.instances[0];
    box.emit('open');
    box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
    box.emit('message', createAcceptedFrame(id));
    const before = cap.rc().length;

    kill(box);
    const result = await pending;
    assert.equal(result.ok, false, what);
    assert.equal(result.code, 'machine_create_unconfirmed', `${what}: an accepted create that loses its socket is unconfirmed, not unreachable`);
    assert.equal(result.error, detail, what);
    assert.deepEqual(frames.map((fr) => fr.type), ['create-accepted', 'error'], what);
    assert.equal(frames[1].code, 'machine_create_unconfirmed', what);
    assert.equal(frames[1].id, id, `${what}: the frame names the create`);
    assert.deepEqual(refreshed, ['box-instance-1'], `${what}: the catalog refresh runs`);
    const newLines = cap.rc().slice(before);
    assert.equal(newLines.length, 1, `${what}: exactly one line`);
    assert.equal(rcFields(newLines[0]).outcome, 'unconfirmed', what);
    assert.equal(rcFields(newLines[0]).code, 'machine_create_unconfirmed', what);
    assert.ok(Number(rcFields(newLines[0]).acceptedMs) >= 0, `${what}: the line carries the acceptance phase`);
  }
  remoteMachineCreate._resetMirrorSessionsForTests();
});

test('an onAccepted that throws is reported and never breaks the dial', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  // sendRemoteCreate driven directly, so the hook is the test's own: a caller whose bookkeeping blows
  // up must not take the socket, the phase-B timer or the eventual `created` down with it.
  const timers = fakeDialTimers();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map((a) => String(a)).join(' ')); };
  try {
    const deps = { ...moduleDeps([BOX_ROW]), ...timers.deps, instanceId: 'box-instance-1' };
    const pending = remoteMachineCreate.sendRemoteCreate({
      machineUrl: BOX_ROW.url,
      payload: { id: 'hook-throws-1234' },
      deps,
      onAccepted: () => { throw new Error('bookkeeping exploded'); },
    });
    const box = FakeBoxSocket.instances[0];
    box.emit('open');
    box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
    box.emit('message', createAcceptedFrame('hook-throws-1234'));
    assert.equal(warnings.length, 1, `the throw is reported once, got ${JSON.stringify(warnings)}`);
    assert.match(warnings[0], /\[remote-create\] onAccepted failed: bookkeeping exploded/);
    assert.equal(timers.armed().length, 1, 'phase B is still armed after the throw');
    box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'box-session-hook' })));
    const result = await pending;
    assert.equal(result.ok, true, 'the dial still succeeds');
    assert.equal(result.accepted, true);
  } finally {
    console.warn = originalWarn;
  }
  remoteMachineCreate._resetMirrorSessionsForTests();
});

// ---------------------------------------------------------------------------------------------
// The two-instance end-to-end path (idempotency)
// ---------------------------------------------------------------------------------------------

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubWsUrl = '';
let hubInstanceId = '';
let boxInstanceId = '';

// `liveCreateFrame` moved to ../tests/helpers/remote-pair.js (one copy, shared with the
// restart meta-test); its `machine` field reads the box's minted id bound by configureRemotePair().

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-remote-create-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: hostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hubWsUrl = `ws://127.0.0.1:${hub.port}`;

  hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two hosts must be distinct machines');

  // Bind the values the SHARED fixture (../tests/helpers/remote-pair.js) reads at call time: this
  // file's hang guard, its hub ws url, and the box's minted id that `liveCreateFrame` stamps into
  // the create frame. See the module header for why these are per-file rather than product values.
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: hubWsUrl, boxInstanceId });

  // Register the box on the hub through the REAL route: the manifest probe IS the identity pin
  // so the row's instance id is the box's own minted id, not a guess.
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Box A' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.ok, true);
  assert.equal(registered.body.machine.instanceId, boxInstanceId, 'the pin is the box manifest id');
  assert.equal(registered.body.machine.enabled, true);
  assert.equal(registered.body.machine.health, 'reachable');
});

after(async () => {
  // This suite owns two extra boxes and their two local forwarders; all four are stopped here (the
  // box-down case already stopped one box, and the reconnect case stops/restarts its forwarder,
  // hence the `catch`es).
  for (const proxy of [pair.loopTransport, pair.relayProxy]) {
    try { if (proxy) await proxy.stop(); } catch { /* expected: already stopped */ }
  }
  pair.loopTransport = null;
  pair.relayProxy = null;
  for (const srv of [pair.loopBox, pair.relayBox, img.box, box, hub]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: already stopped by the case */ }
  }
  pair.loopBox = null;
  pair.relayBox = null;
  box = null;
  hub = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('a public frame carrying an internal launch control is refused by the HUB, before the remote branch can forward it', async (t) => {
  const sessionId = 'internal-control-session-0000-000000001';
  const ws = await openHubSocket(t);

  const refused = awaitFrame(ws, (m) => m.type === 'error' || m.type === 'created', HANG_GUARD_MS, 'the hub\'s refusal');
  ws.send(JSON.stringify({ ...liveCreateFrame({ id: sessionId }), _isRestore: true, _launchModelOverride: 'someone-elses-model' }));
  const frame = await refused;
  assert.equal(frame.type, 'error', `a public create must not be able to supply internal controls: ${JSON.stringify(frame)}`);
  assert.equal(frame.code, 'create_internal_control_refused');
  // Refused locally ⇒ never forwarded: the box (still running here) never heard about it.
  assert.equal(readSessionRow(boxDir, sessionId), null, 'the refused frame was never forwarded to the box');
  assert.equal(readSessionRow(hubDir, sessionId), null, 'and it created nothing locally either');
});

test('the session is created ON the box, the hub socket gets the box frame, and the hub creates no session of its own', async (t) => {
  const sessionId = 'remote-session-0000-0000-000000001';
  const { frame } = await createOnBox(t, liveCreateFrame({ id: sessionId }), 'the box\'s created frame relayed by the hub');
  assert.equal(
    frame.type, 'created',
    `the remote create must succeed; got ${JSON.stringify({ code: frame.code, message: frame.message })}`
    + `\nhub log tail:\n${hub.getLog().slice(-2000)}`,
  );

  // hub half: the reply is stamped with the machine that ran it.
  assert.equal(frame.machine, boxInstanceId);
  assert.equal(frame.machineName, 'Box A');
  assert.equal(frame.id, sessionId, 'the client\'s create id is the session id and is forwarded verbatim');

  // box half: the row exists in the BOX database, attributed to the box's own identity.
  // The row is inserted before its execution host is stamped (a separate write), so the poll waits
  // for the attributed row, not merely for a row.
  let lastBoxRow = null;
  const boxRow = await waitFor(() => {
    lastBoxRow = readSessionRow(boxDir, sessionId);
    return lastBoxRow && lastBoxRow.execution_host_instance_id ? lastBoxRow : null;
  }, {
    // The file's hang guard, not a shorter verdict deadline: the poll resolves as soon
    // as the row lands, so the deadline only decides how a genuine hang is reported.
    timeoutMs: HANG_GUARD_MS, intervalMs: 100, label: `ctm_sessions row ${sessionId} in the box data dir`,
  }).catch((error) => {
    throw new Error(`${error.message}; last row: ${JSON.stringify(lastBoxRow).slice(0, 300)}`, { cause: error });
  });
  assert.ok(boxRow, 'the box must own the session row');
  assert.equal(boxRow.execution_host_instance_id, boxInstanceId,
    'the row records the box as its execution host');
  assert.equal(boxRow.origin_instance_id, boxInstanceId,
    'the box is also the origin — it is the host that ran prepareCreate');

  // hub half: NO hub-local session row. Mirror sessions stay outside the sessions Map and
  // the hub writes nothing locally — the catalog merge is the only write path.
  assert.equal(readSessionRow(hubDir, sessionId), null,
    `the hub must NOT create a local session row for a remote create (hub log tail:\n${hub.getLog().slice(-1500)})`);
});

test('the client env never reaches the box spawn (env is not in the local deny list — the forward allowlist is what stops it)', async (t) => {
  const sessionId = 'env-probe-session-0000-000000001';
  const envDump = path.join(tmpRoot, 'box-env-dump.txt');

  // The box runs this command itself, in its OWN spawn environment — an env var that crossed from
  // the hub would show up here verbatim.
  const { frame } = await createOnBox(t, liveCreateFrame({
    id: sessionId,
    label: 'env probe',
    cmd: '/bin/sh',
    args: ['-c', `env > ${envDump} 2>&1`],
  }), 'the box\'s created frame for the env probe');
  assert.equal(
    frame.type, 'created',
    `the env probe must run on the box; got ${JSON.stringify({ code: frame.code, message: frame.message })}`
    + `\nhub log tail:\n${hub.getLog().slice(-2000)}`,
  );

  await waitFor(() => fs.existsSync(envDump) && fs.readFileSync(envDump, 'utf8').length > 0, {
    timeoutMs: HANG_GUARD_MS, intervalMs: 100, label: 'the box-side env capture file',
  });
  const captured = fs.readFileSync(envDump, 'utf8');
  assert.ok(/^[A-Z_]+=/m.test(captured), `the capture must look like a real environment:\n${captured.slice(0, 500)}`);
  assert.ok(!captured.includes('EVIL'), `env.EVIL crossed to the box:\n${captured.slice(0, 2000)}`);
  assert.ok(!captured.includes('CTM_EVIL'), `env.CTM_EVIL crossed to the box:\n${captured.slice(0, 2000)}`);
});

test('idempotency: resending the same create id creates no second box session and re-answers created', async (t) => {
  const sessionId = 'idempotent-session-0000-000000001';

  const first = await createOnBox(t, liveCreateFrame({ id: sessionId, label: 'idempotent' }), 'the first create');
  assert.equal(first.frame.type, 'created', `first create failed: ${JSON.stringify(first.frame)}`);

  // Byte-identical resend of the SAME id on the SAME hub socket (the retry a client makes when it
  // never saw the reply).
  const second = await createOnBox(t, liveCreateFrame({ id: sessionId, label: 'idempotent' }), 'the resent create', first.ws);
  const secondFrame = second.frame;

  // `id` is an Idempotency-Key. The resend carries the SAME fingerprint
  // (cmd/args/cwd/model_id/mcp_profile/agentType/chatSessionId — label and geometry are NOT in it),
  // so the box re-answers `created`, never a refusal and never a second PTY. The pin
  // this replaces asserted an `error` whose CODE was timing-dependent
  // (`session_setup_incomplete` / `coding_model_generation_superseded`); that ambiguity is exactly
  // what removes, so do not reintroduce a code list here.
  assert.equal(secondFrame.type, 'created',
    `the hub must relay the box's re-answer verbatim; got ${JSON.stringify(secondFrame)}`);
  assert.equal(secondFrame.id, sessionId, 'the re-answer names the same session id');
  // The pid is the session's CURRENT one: a hosted PTY re-points it from the wrapper to the real
  // child after the first `created` (observed 48396 -> 49351 for one PTY), so "no second process" is
  // proven by the row counts below, not by pid equality.
  assert.ok(Number.isInteger(secondFrame.pid) && secondFrame.pid > 0, 'the re-answer names a live pid');

  // The resend is non-destructive: exactly one row of each in the box database.
  const core = path.join(boxDir, 'core.db');
  const base = path.join(boxDir, 'task-manager.db');
  const file = fs.existsSync(core) ? core : base;
  const handle = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
  try {
    assert.equal(handle.prepare('SELECT COUNT(*) n FROM ctm_sessions WHERE id = ?').get(sessionId).n, 1,
      'a resent create must not write a second ctm_sessions row');
    assert.equal(handle.prepare('SELECT COUNT(*) n FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId).n, 1,
      'a resent create must not write a second startup_tasks row');
  } finally {
    handle.close();
  }
});

// ---------------------------------------------------------------------------------------------
// live plane relay (the peer-control bucket)
// ---------------------------------------------------------------------------------------------

// The relay verdict deadline. Deliberately SHORTER than the file's hang guard: a relay that never
// produces a frame is a fast, well-diagnosed failure, not a hang — the wait below reports what the
// hub actually logged and what the browser actually received.
const RELAY_DEADLINE_MS = 20000;

function relayDiagnostics(what, sessionId, relayed) {
  return `waiting for ${what} (${sessionId}); frames received: ${JSON.stringify(relayed.map((m) => m.type)).slice(0, 300)}`
    + `\nhub log tail:\n${hub.getLog().slice(-3000)}`;
}

// `recordSessionFrames` moved to ../tests/helpers/remote-pair.js (one copy, shared with the
// restart meta-test).

test('a relayed keystroke reaches the box PTY and the box\'s echo comes back to the hub browser', async (t) => {
  const sessionId = 'typing-session-0000-0000000001';
  const { ws, frame } = await createOnBox(t, liveCreateFrame({ id: sessionId, label: 'typing', cmd: '/bin/cat' }), 'the box session for the typing relay');
  assert.equal(frame.type, 'created', `the box session must exist before it can be viewed: ${JSON.stringify(frame)}`);

  const relayed = recordSessionFrames(ws, [sessionId]);
  const all = recordSessionFrames(ws, null);
  const diag = (what) => `${relayDiagnostics(what, sessionId, relayed)}`
    + `\nALL frames: ${JSON.stringify(all.map((m) => ({ t: m.type, mt: m.messageType, c: m.code }))).slice(0, 600)}`
    + `\nbox log tail:\n${box.getLog().slice(-2500)}`;
  // `waitFor`'s `label` is an eagerly-built string, so a failure must re-report the array HERE —
  // a label built at call time is a snapshot from before the wait even started.
  const waiting = async (what, predicate) => {
    try {
      return await waitFor(predicate, { timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50, label: what });
    } catch (error) {
      throw new Error(`${error.message}\n${diag(what)}`, { cause: error });
    }
  };
  // `attach` on the hub names a MIRROR session: the relay diverts it, opens/reuses the machine
  // link and issues the upstream attach + keyframe-req (no local session exists for this id).
  ws.send(JSON.stringify({ type: 'attach', id: sessionId }));

  // Step 1 — the box -> hub half alone: the link's upstream attach + keyframe-req makes the box
  // push this session's frames, and the relay fans them out to the hub socket that is viewing it.
  await waiting('a relayed frame for the viewed remote session', () => relayed.some((m) => m.type === 'frame'));

  // Step 2 — the hub -> box half: the keystroke crosses the hop VERBATIM (`id`/`sessionId`
  // are the browser's own) and the box answers on the same link.
  //
  // the box's peer-control allowlist now carries `input`/`resize`/`reflow` (plus the
  // rest of the relay's verbatim set), so the relayed keystroke is admitted by the box's own WS
  // rules instead of being refused with `insufficient_scope`. `/bin/cat` echoes the line as PTY
  // output, the box emits a state-sync frame for it, and the relay fans it to the hub socket that
  // is viewing the session — that echo is the proof.
  const marker = 'echo-marker';
  ws.send(JSON.stringify({ type: 'input', id: sessionId, sessionId, data: `${marker}\n` }));
  const echo = await waiting(
    'the box PTY echo of the relayed keystroke, fanned back to the hub socket',
    () => relayed.find((m) => m.type === 'frame' && JSON.stringify(m).includes(marker)),
  );
  assert.ok(echo, `the box echoed the relayed keystroke: ${JSON.stringify(echo).slice(0, 400)}`);
  // The box ADMITTED the relayed keystroke: no peer scope refusal, and no input-dropped advisory.
  assert.equal(all.some((m) => m.type === 'auth-error' && m.messageType === 'input'), false,
    `the box must not refuse the relayed keystroke: ${JSON.stringify(all.filter((m) => m.type === 'auth-error')).slice(0, 400)}`);
  assert.equal(all.some((m) => m.type === 'input-dropped'), false,
    `the box must not drop the relayed keystroke: ${JSON.stringify(all.filter((m) => m.type === 'input-dropped')).slice(0, 400)}`);
  t.diagnostic(`echo CONFIRMED: the relayed \`input\` reached the box PTY and "${marker}" came back as terminal output on the hub socket.`);

  // Nothing local was created for the mirror session: the hub still has no row for it.
  assert.equal(readSessionRow(hubDir, sessionId), null, 'a relayed remote session never becomes a hub-local session');
});

test('a relayed submit-prompt is admitted by the BOX and its status frame is routed to the originating hub socket', async (t) => {
  const sessionId = 'prompt-session-0000-0000000001';
  const { ws, frame } = await createOnBox(t, liveCreateFrame({ id: sessionId, label: 'prompt relay', cmd: '/bin/cat' }), 'the box session for the prompt relay');
  assert.equal(frame.type, 'created', `the box session must exist: ${JSON.stringify(frame)}`);

  const clientMessageId = 'client-message-0001';
  const relayed = recordSessionFrames(ws, [sessionId]);
  const all = recordSessionFrames(ws, null);
  const diag = (what) => `${relayDiagnostics(what, sessionId, relayed)}`
    + `\nALL frames: ${JSON.stringify(all.map((m) => ({ t: m.type, cm: m.clientMessageId, s: m.status, c: m.code }))).slice(0, 600)}`
    + `\nbox log tail:\n${box.getLog().slice(-1500)}`;
  ws.send(JSON.stringify({ type: 'attach', id: sessionId }));

  // The relay dials lazily on the first viewed session, so wait for the link to be LIVE (its
  // upstream attach makes the box push this session's frames) before submitting: a frame sent while
  // the link is still dialling is dropped by design (the box is the authority; the browser's own
  // reconnect UX covers a session that stops producing frames).
  await waitFor(() => relayed.length > 0, {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50, label: 'a relayed frame, i.e. a live machine link',
  }).catch((error) => { throw new Error(`${error.message}\n${diag('the machine link going live')}`, { cause: error }); });

  // the ORIGINAL clientMessageId crosses the hop — the box's reply is matched back to this
  // socket by the id the browser minted, never by a re-minted one.
  // `data` is the composer text itself (public/js/prompt-submission-client.js sends a bare string).
  ws.send(JSON.stringify({
    type: 'submit-prompt', id: sessionId, clientMessageId, data: 'relayed prompt', source: 'composer',
  }));

  // the box's root prompt flow now has a `sync-peer-token` branch in
  // lib/remote-command-runtime.js `freshRootPromptContext`, so the relayed prompt is ADMITTED on the
  // box side and the box writes its `submit-prompt-status` reply — which the relay routes back to the
  // ORIGINATING hub socket by the clientMessageId above. Any terminal status the box produces for a
  // `/bin/cat` session is fine; what this case needs is that the frame arrives, with the browser's own id.
  const status = await waitFor(
    () => all.find((m) => m.type === 'submit-prompt-status' && m.clientMessageId === clientMessageId),
    { timeoutMs: RELAY_DEADLINE_MS, intervalMs: 100, label: 'the box\'s submit-prompt-status routed back to the originating hub socket' },
  ).catch((error) => { throw new Error(`${error.message}\n${diag('the relayed submit-prompt-status frame')}`, { cause: error }); });
  assert.equal(status.id, sessionId, `the status frame names the session the browser submitted to: ${JSON.stringify(status)}`);
  assert.equal(typeof status.status, 'string', `the box states a terminal status: ${JSON.stringify(status)}`);
  assert.ok(status.status.length > 0, `the box states a terminal status: ${JSON.stringify(status)}`);
  // The box answered with its own policy verdict, not a peer-scope refusal.
  assert.notEqual(status.code, 'insufficient_scope',
    `the box admits the peer-control prompt: ${JSON.stringify(status)}`);
  t.diagnostic(`relay CONFIRMED: the relayed prompt was admitted on the box side and the box's "${status.status}"`
    + `${status.reason ? ` (reason=${status.reason})` : ''} frame was routed back with clientMessageId=${clientMessageId}.`);

  // The relay never invented a hub-local session for the mirror id.
  assert.equal(readSessionRow(hubDir, sessionId), null, 'a relayed remote session never becomes a hub-local session');
});

// ---------------------------------------------------------------------------------------------
// The resume strip's choice chip for a MIRROR session, against the two REAL CTMs.
//
// The pre-fix failure this pins: `resume-prompt-select` was not in the relay's set, so the frame
// reached the hub's LOCAL handler for a session the hub does not own, `sessions.get(id)` missed,
// and the browser got `resume-prompt-result {error:'session_not_found'}` — the click was lost with
// no box-side decision at all. The fix relays the frame over the real peer link, lets the BOX
// the session's actual owner — answer it (flag), and correlates the answer back
// to the asking socket by the browser's own `requestId`.
//
// The box has no resume choice menu open on a `/bin/cat` session, so the AUTHORITATIVE answer here
// is a box-side refusal (`resume_prompt_not_active`, or `stale_resume_generation` if the session
// carries a launch generation): routing + peer authorization + response correlation are what this
// case proves, and the refusal is itself the evidence that the BOX, not the hub, made the call.
// ---------------------------------------------------------------------------------------------

test('a MIRROR session\'s resume-prompt-select is relayed to the BOX, whose authoritative refusal comes back to the asking hub socket with the browser\'s requestId', async (t) => {
  const sessionId = 'resume-choice-session-0000-000001';
  const { ws, frame } = await createOnBox(
    t,
    liveCreateFrame({ id: sessionId, label: 'resume choice relay', cmd: '/bin/cat' }),
    'the box session for the resume-choice relay',
  );
  assert.equal(frame.type, 'created', `the box session must exist: ${JSON.stringify(frame)}`);
  // the hub keeps NO local session row for it, so the only handler that could ever answer
  // "session_not_found" for this id is the hub's own local one.
  assert.equal(readSessionRow(hubDir, sessionId), null, 'a relayed remote session never becomes a hub-local session');

  const relayed = recordSessionFrames(ws, [sessionId]);
  const all = recordSessionFrames(ws, null);
  const diag = (what) => `${relayDiagnostics(what, sessionId, relayed)}`
    + `\nALL frames: ${JSON.stringify(all.map((m) => ({ t: m.type, rq: m.requestId, e: m.error, c: m.code }))).slice(0, 600)}`
    + `\nbox log tail:\n${box.getLog().slice(-1500)}`;
  // Same shape as the cases above: `waitFor`'s label is eagerly built, so a failure re-reports the
  // frames actually seen. The deadline is this FILE's own hang guard (a wait deadline is a
  // hang guard, never a verdict) — the wait resolves on the frame itself, so the guard only decides
  // how a genuine hang is reported.
  const waiting = async (what, predicate) => {
    try {
      return await waitFor(predicate, { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: what });
    } catch (error) {
      throw new Error(`${error.message}\n${diag(what)}`, { cause: error });
    }
  };

  // The ASKING viewer. `attach` naming a MIRROR session is diverted by the relay, which opens the
  // machine link and registers this socket as a viewer of that session.
  ws.send(JSON.stringify({ type: 'attach', id: sessionId }));
  // CAUSAL LINK-READY BARRIER, no sleep and no guessed delay: only a hub socket the relay has
  // registered as a viewer of this session can receive a relayed frame for it, so "a frame arrived"
  // IS "the link is live". Without it, the choice below could be dropped by a still-dialing link.
  await waiting('a relayed frame for the viewed remote session, i.e. a live machine link', () => relayed.length > 0);

  // A SECOND viewer of the same mirror session, for the leak check below.
  const other = await openHubSocket(t);
  const otherFrames = recordSessionFrames(other, [sessionId]);
  other.send(JSON.stringify({ type: 'attach', id: sessionId }));

  // Registering the second viewer needs its own causal proof: `/bin/cat` echoes relayed keystrokes,
  // and that echo is a FAN-OUT frame (not a reply), so a viewer that receives it IS attached.
  const attachProbe = 'choice-attach-probe';
  ws.send(JSON.stringify({ type: 'input', id: sessionId, sessionId, data: `${attachProbe}\n` }));
  await waiting('the box\'s echo of a relayed keystroke on the SECOND viewing socket (it is attached)',
    () => otherFrames.some((m) => m.type === 'frame' && JSON.stringify(m).includes(attachProbe)));

  // The exact frame the resume strip's chip sends (public/js/terminal/runtime-20.js:157-174).
  const requestId = `choice-${crypto.randomUUID()}`;
  ws.send(JSON.stringify({
    type: 'resume-prompt-select',
    id: sessionId,
    requestId,
    generation: 0,
    promptKey: 'prompt-key',
    fingerprint: 'fingerprint',
    value: 'summary',
    label: 'Resume from summary (recommended)',
  }));

  const result = await waiting(
    'the box\'s resume-prompt-result, correlated back by the browser\'s requestId',
    () => all.find((m) => m.type === 'resume-prompt-result' && m.requestId === requestId),
  );

  // The reply is routed to the ASKING socket, names the session, and the id the browser minted comes
  // back intact — that echo is what tells two concurrent viewers' results apart.
  assert.equal(result.id, sessionId, `the result names the session the browser asked about: ${JSON.stringify(result)}`);
  assert.equal(result.requestId, requestId, `the browser's own requestId is echoed intact: ${JSON.stringify(result)}`);
  // The verdict is the BOX's own resume-lifecycle policy, never the hub's local
  // "I have never heard of this session" — which is exactly the pre-fix failure this case catches.
  assert.equal(result.ok, false, `a box with no active resume choice refuses the click: ${JSON.stringify(result)}`);
  assert.notEqual(result.error, 'session_not_found',
    `the BOX answered the relayed choice (the hub owns no row for this mirror id, so 'session_not_found' can only be the hub's local handler): ${JSON.stringify(result)}`);
  assert.ok(['resume_prompt_not_active', 'stale_resume_generation'].includes(result.error),
    `the box refuses with its own authoritative resume-lifecycle verdict: ${JSON.stringify(result)}`);

  // The peer bearer was AUTHORIZED on the box for this type: a scope refusal is never
  // reported as a result frame, so its absence is part of the proof rather than a second failure.
  const scopeRefusals = all.filter((m) => m.type === 'auth-error'
    && (m.messageType === 'resume-prompt-select' || m.code === 'insufficient_scope'));
  assert.deepEqual(scopeRefusals, [],
    `the box admits the relayed resume choice (no peer-scope refusal): ${JSON.stringify(scopeRefusals).slice(0, 400)}`);
  t.diagnostic(`relay CONFIRMED: the relayed \`resume-prompt-select\` reached the BOX, which answered its own`
    + ` "${result.error}" for requestId=${requestId}, correlated back to the asking socket.`);

  // LEAK CHECK, causally: a reply belongs to the originating socket only. Proving an ABSENCE
  // needs a frame the box emitted AFTER the result — a second relayed keystroke, echoed by
  // `/bin/cat` — and one session's frames cross ONE FIFO peer link, so by the time that echo is
  // fanned out to the second viewer the hub had long since processed the result it is asserted not
  // to have received. Had the result been fanned out, it would already be in otherFrames.
  const leakProbe = 'choice-leak-probe';
  ws.send(JSON.stringify({ type: 'input', id: sessionId, sessionId, data: `${leakProbe}\n` }));
  await waiting('the box\'s post-result echo, fanned out to the SECOND viewer (the leak check\'s causal barrier)',
    () => otherFrames.some((m) => m.type === 'frame' && JSON.stringify(m).includes(leakProbe)));
  const leaked = otherFrames.filter((m) => m.type === 'resume-prompt-result');
  assert.deepEqual(leaked, [],
    `a result is routed to the originating socket only — the co-viewer must never see it: ${JSON.stringify(leaked).slice(0, 400)}`);

  // The refusal was a routing decision, not a terminal interaction: the PTY answered the later
  // keystroke above, and the relay still invented no hub-local session for the mirror id.
  assert.equal(readSessionRow(hubDir, sessionId), null, 'a relayed remote session never becomes a hub-local session');
});

test('a burst of 6 relayed creates is not rate_limited — the peer-control principal owns its own wide bucket', async (t) => {
  const ws = await openHubSocket(t);
  const ids = Array.from({ length: 6 }, (_, i) => `burst-session-${String(i).padStart(4, '0')}-00000001`);
  const seen = [];
  ws.on('message', (raw) => {
    let msg = null;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return; // expected: binary/non-JSON lanes are not create replies
    }
    if (msg) seen.push(msg);
  });

  for (const id of ids) ws.send(JSON.stringify(liveCreateFrame({ id, label: 'burst' })));
  await waitFor(
    () => seen.filter((m) => m.type === 'created' || m.type === 'error').length >= ids.length,
    {
      timeoutMs: RELAY_DEADLINE_MS,
      intervalMs: 50,
      label: `${ids.length} relayed create replies (seen: ${JSON.stringify(seen.map((m) => `${m.type}:${m.id || m.code}`)).slice(0, 400)})`,
    },
  );

  const rateLimited = seen.filter((m) => m.code === 'rate_limited');
  assert.deepEqual(rateLimited, [],
    `the hub's peer bearer must not be throttled by the burst-2 admin bucket: ${JSON.stringify(rateLimited).slice(0, 400)}`);
  for (const id of ids) {
    assert.ok(seen.some((m) => m.type === 'created' && m.id === id),
      `every create in the burst succeeded: ${id} — got ${JSON.stringify(seen.filter((m) => m.id === id || m.code).slice(0, 4))}`);
  }
});

// ---------------------------------------------------------------------------------------------
// The catalog merge, ownership routing for lifecycle actions, and the resume-on-origin facts, against
// the two REAL CTMs. Nothing here waits on the ~15 s probe tick: the catalog refresh these cases
// depend on is triggered by the create itself (lib/remote-machine-create.js -> catalog.fetchCatalog)
// and by the link's connect hook, so each case is bounded by RELAY_DEADLINE_MS.
// ---------------------------------------------------------------------------------------------

// `hubList` moved to ../tests/helpers/remote-pair.js (one copy, shared with the restart
// meta-test).

test('the hub\'s own list carries the box\'s session tagged machine/machineName/machineHealth, local rows carry the three fields EMPTY', async (t) => {
  const boxSessionId = 'catalog-box-session-0000-00000001';
  const localSessionId = 'catalog-local-session-0000-0000001';

  // A session the BOX created (the hub holds no local row for it), and a hub-LOCAL one, so
  // one payload proves both halves of the wire contract.
  const created = await createOnBox(t, liveCreateFrame({ id: boxSessionId, label: 'catalog box' }),
    'the box session the catalog must pick up');
  assert.equal(created.frame.type, 'created', `the box session must exist first: ${JSON.stringify(created.frame)}`);
  assert.equal(readSessionRow(hubDir, boxSessionId), null, 'the hub mirrors it without writing a row of its own');

  const ws = created.ws;
  const localCreate = awaitFrame(ws, (m) => (m.type === 'created' && m.id === localSessionId) || m.type === 'error',
    HANG_GUARD_MS, 'the hub-local session');
  ws.send(JSON.stringify({ ...liveCreateFrame({ id: localSessionId, label: 'catalog local' }), machine: hubInstanceId }));
  const localFrame = await localCreate;
  assert.equal(localFrame.type, 'created', `the hub-local session must exist: ${JSON.stringify(localFrame)}`);

  // The catalog fetch rides the machine link opened by the create above, so this is a hang guard
  // around an event the test itself caused — never a sleep on the probe cadence.
  const found = await waitFor(async () => {
    const reply = await hubList(ws);
    const rows = Array.isArray(reply.sessions) ? reply.sessions : [];
    const boxRow = rows.find((row) => row && row.id === boxSessionId);
    const localRow = rows.find((row) => row && row.id === localSessionId);
    return boxRow && localRow ? { rows, boxRow, localRow } : null;
  }, {
    timeoutMs: RELAY_DEADLINE_MS,
    intervalMs: 250,
    label: `the hub session list carrying ${boxSessionId} (remote) and ${localSessionId} (local)`,
  }).catch((error) => {
    throw new Error(`${error.message}\nhub log tail:\n${hub.getLog().slice(-2500)}`, { cause: error });
  });

  // the box row names the machine that OWNS it — the minted instance id and the registry
  // display name, never a hostname (lib/recent-session-catalog-response.js overwrites every
  // row's `hostname` with this host's).
  assert.equal(found.boxRow.machine, boxInstanceId, `the box row is tagged with the owning machine: ${JSON.stringify(found.boxRow).slice(0, 400)}`);
  assert.equal(found.boxRow.machineName, 'Box A', 'and with the registry display name');
  assert.equal(found.boxRow.machineHealth, 'reachable');
  assert.notEqual(found.boxRow.machine, hubInstanceId, 'the hub never claims a box session as its own');

  // Local rows: no routing id/health, and THIS box's own name with machineSelf.
  assert.equal(found.localRow.machine, '');
  assert.ok(found.localRow.machineSelf === true && found.localRow.machineName && found.localRow.machineName !== 'Box A', `a local row names THIS box: ${found.localRow.machineName}`);
  assert.equal(found.localRow.machineHealth, '');

  // deduped by ctm session id — one row per session, and no box row shadows a local id.
  const ids = found.rows.map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length, `the merged list has no duplicate session id: ${JSON.stringify(ids).slice(0, 400)}`);
  t.diagnostic(`catalog merge CONFIRMED: ${boxSessionId} arrived as machine=${found.boxRow.machine}`
    + ` machineName=${found.boxRow.machineName} machineHealth=${found.boxRow.machineHealth};`
    + ` ${localSessionId} carried the three fields empty.`);
});

test('a park for a MIRROR id is relayed to the BOX — the hub never runs its local lifecycle handler for it', async (t) => {
  const sessionId = 'park-remote-session-0000-00000001';
  const created = await createOnBox(t, liveCreateFrame({ id: sessionId, label: 'park relay' }), 'the box session to park');
  assert.equal(created.frame.type, 'created', `the box session must exist before it can be parked: ${JSON.stringify(created.frame)}`);

  const ws = created.ws;
  const frames = recordSessionFrames(ws, [sessionId]);
  ws.send(JSON.stringify({ type: 'park', id: sessionId }));

  const reply = await waitFor(() => frames.find((m) => m.type === 'session-lifecycle-result' && m.action !== 'wake'), {
    timeoutMs: RELAY_DEADLINE_MS,
    intervalMs: 50,
    label: `the box's session-lifecycle-result for the relayed park of ${sessionId} (the wake verdict, emitted on viewer-link open, excluded)`,
  }).catch((error) => {
    throw new Error(`${error.message}; frames: ${JSON.stringify(frames.map((m) => m.type))}`
      + `\nbox log tail:\n${box.getLog().slice(-2000)}`, { cause: error });
  });

  assert.equal(reply.action, 'park', `the box's own lifecycle verdict: ${JSON.stringify(reply)}`);
  assert.equal(reply.id, sessionId);
  // The discriminator between the two paths: the HUB has no session with this id (it never created
  // one), so its local lifecycle handler (lib/ws/lifecycle.js handlePark) could only answer
  // `session_not_found`. Any box-side verdict — `parkable`, `session_not_live`, … — is proof the
  // frame crossed the hop and the local handler was never entered.
  assert.notEqual(reply.code, 'session_not_found',
    `the park must be relayed to the box, not answered by the hub's local handler: ${JSON.stringify(reply)}`);
  assert.equal(readSessionRow(hubDir, sessionId), null, 'the relayed park created no hub-local row');
  t.diagnostic(`relay CONFIRMED: the hub relayed park for ${sessionId} and the box answered`
    + ` ${JSON.stringify({ action: reply.action, ok: reply.ok, code: reply.code, status: reply.status })}.`);
});

test('POST /api/sessions/:id/park for a MIRROR id is forwarded to the box; an id this hub does not mirror keeps the local path', async (t) => {
  const sessionId = 'http-park-session-0000-000000001';
  const created = await createOnBox(t, liveCreateFrame({ id: sessionId, label: 'http park' }), 'the box session for the HTTP park');
  assert.equal(created.frame.type, 'created', `the box session must exist first: ${JSON.stringify(created.frame)}`);

  const forwarded = await api(hub, 'POST', `/api/sessions/${encodeURIComponent(sessionId)}/park`, {});
  // The hub's LOCAL handler answers `404 startup_task_not_found` for an id it does not own
  // (server.js apiSessionPark) — anything else is the BOX's own verdict, returned verbatim.
  assert.notEqual(forwarded.status, 404,
    `a mirror id must be forwarded to the box, never answered with the hub-local 404: ${forwarded.status} ${forwarded.text.slice(0, 300)}`);
  assert.notEqual(forwarded.body && forwarded.body.error, 'startup_task_not_found',
    `and never with the hub-local error code: ${forwarded.text.slice(0, 300)}`);
  assert.equal(forwarded.body && forwarded.body.machine, undefined,
    'the box answers its own shape — the hub does not re-wrap it');
  t.diagnostic(`HTTP park forwarded to the box: ${forwarded.status} ${forwarded.text.slice(0, 200)}`);

  // The control: an id this hub neither mirrors nor owns takes the UNCHANGED local path — the hub's
  // own parked-startup-task answer, not the box's `parkSession` verdict shape the call above got.
  const local = await api(hub, 'POST', '/api/sessions/not-a-mirror-0000-000000000001/park', {});
  assert.equal(local.status, 200, `an unmirrored id stays local: ${local.status} ${local.text.slice(0, 300)}`);
  assert.equal(local.body && local.body.parked, true, `the hub's local parked-task shape: ${local.text.slice(0, 300)}`);
  assert.equal(local.body && local.body.code, undefined, 'a local park never returns a box-side error code');
});

test('the resume origin resolves to the registered reachable machine, the forward keeps `args` (no allowlist widening), and the blocked wire carries openOnMachine', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  const wire = require('../lib/resume-blocked-wire');
  catalog._resetForTests();
  remoteMachineCreate._resetMirrorSessionsForTests();
  FakeBoxSocket.reset();

  const machineRow = { ...BOX_ROW };
  const originFacts = {
    resumeOriginFacts: () => ({ origin: 'other_instance', originInstanceId: BOX_ROW.instanceId, originHostname: 'box-a' }),
  };
  const deps = { ...moduleDeps([machineRow]), originFacts };
  // The registry read is TTL-cached on purpose (one relayed frame must not hit the DB), so each
  // variant below starts from a clean cache — the cached snapshot is the module's, not the test's.
  const resumeFor = (variantDeps) => {
    catalog._resetForTests();
    return catalog.resumeMachineFor('resume-session', variantDeps);
  };

  // the origin IS a registered, reachable machine -> the session belongs on the box.
  assert.deepEqual(resumeFor(deps),
    { instanceId: BOX_ROW.instanceId, displayName: 'Box A' },
    'a registered reachable origin resolves to the machine the hub forwards the resume to');
  // Everything else is today's flow, byte-for-byte.
  assert.equal(resumeFor({
    ...deps, originFacts: { resumeOriginFacts: () => ({ origin: 'local', originInstanceId: '' }) },
  }), null, 'a local origin never forwards');
  assert.equal(resumeFor({
    ...moduleDeps([{ ...machineRow, health: 'unreachable' }]), originFacts,
  }), null, 'an unreachable origin never forwards');
  assert.equal(resumeFor({
    ...moduleDeps([{ ...machineRow, instanceId: 'some-unregistered-instance' }]), originFacts,
  }), null, 'an unregistered origin never forwards');
  catalog._resetForTests();

  // the resume travels the EXISTING allowlist — `args` is the field a provider resume
  // needs, and it must survive untouched (the allowlist must not be widened).
  const pending = catalog.forwardResumeOnMachine({
    launch: { id: 'resume-forward-1', cmd: '/bin/cat', args: ['--resume', 'provider-id-1'], cwd: '/tmp', title: 'resume' },
    machine: machineRow,
  }, deps);
  const box = FakeBoxSocket.instances[0];
  assert.ok(box, 'the resume opens ONE peer socket to the box');
  box.emit('open');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  assert.deepEqual(box.sent[1], {
    type: 'create',
    id: 'resume-forward-1',
    cmd: '/bin/cat',
    args: ['--resume', 'provider-id-1'],
    cwd: '/tmp',
    label: 'resume',
    title: 'resume',
  }, 'the resume crosses as a remote create with `args` verbatim — no allowlist widening');

  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'box-resumed-1' })));
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'box-resumed-1');
  assert.equal(result.machineName, 'Box A');
  // ...and the resumed session is registered as a mirror, so its NEXT lifecycle frame relays.
  assert.equal(catalog.getMirrorSessionMachine('box-resumed-1', deps).machineInstanceId, BOX_ROW.instanceId);

  // wire: the tri-state string is unchanged and openOnMachine rides alongside it.
  const blocked = wire.resumeBlockedWire('resume-session', {
    code: 'missing_claude_transcript', origin: 'other_instance', originHostname: 'box-a',
    openOnMachine: { instanceId: BOX_ROW.instanceId, displayName: 'Box A' },
  });
  assert.equal(blocked.transcriptState, 'on_other_machine');
  assert.deepEqual(blocked.openOnMachine, { instanceId: BOX_ROW.instanceId, displayName: 'Box A' });
  catalog._resetForTests();
});

test('with the box stopped the hub answers machine_unreachable and creates nothing on either host', async (t) => {
  const sessionId = 'unreachable-session-0000-000000001';
  const ws = await openHubSocket(t);

  // The box is taken down for real (the hub keeps its reachable row, so the failure is the
  // CONNECTION, not the registry's health bookkeeping).
  await box.stop();
  box = null;

  const refusal = awaitFrame(ws, (m) => m.id === sessionId || m.type === 'error', HANG_GUARD_MS, 'the hub\'s refusal');
  ws.send(JSON.stringify(liveCreateFrame({ id: sessionId, label: 'unreachable' })));
  const frame = await refusal;
  assert.equal(frame.type, 'error', `expected a typed refusal, got ${JSON.stringify(frame)}`);
  assert.equal(frame.code, 'machine_unreachable');

  // Nothing on the hub, and (the box's data dir is still on disk) nothing on the box either.
  assert.equal(readSessionRow(hubDir, sessionId), null, 'the hub created no local session for a failed remote create');
  assert.equal(readSessionRow(boxDir, sessionId), null, 'the box was down — it cannot have written a row');
});

test('a create naming THIS host takes the local path and never dials a machine', async (t) => {
  const sessionId = 'local-session-0000-000000001';
  const ws = await openHubSocket(t);

  const framePromise = awaitFrame(ws, (m) => (m.type === 'created' && m.id === sessionId) || m.type === 'error', HANG_GUARD_MS, 'the local create');
  ws.send(JSON.stringify({ ...liveCreateFrame({ id: sessionId, label: 'local' }), machine: hubInstanceId }));
  const frame = await framePromise;
  assert.equal(frame.type, 'created', `a create naming this host must run locally: ${JSON.stringify(frame)}`);
  assert.equal(frame.machine, undefined, 'the local path is byte-for-byte unchanged — no machine stamp');

  // Wait for the STAMPED row, not merely a row: preference/title writers (db.js
  // upsertSessionSurfacePreference, setSessionTitleNew, ...) INSERT OR IGNORE a bare row whose
  // execution_host_instance_id is the column default '' until upsertSession stamps it.
  const row = await waitFor(() => {
    const r = readSessionRow(hubDir, sessionId);
    return r && r.execution_host_instance_id ? r : null;
  }, {
    timeoutMs: HANG_GUARD_MS, intervalMs: 100, label: `the hub-local ctm_sessions row ${sessionId} with its execution host stamped`,
  });
  assert.ok(row, 'the local create writes its row on THIS host');
  assert.equal(row.execution_host_instance_id, hubInstanceId);
});

// =============================================================================================
// Two-machine meta-test: one suite over BOTH transport shapes, plus an abuse case.
//
// The two shapes:
//
//   SHAPE A — the LOOPBACK / LAN leg. The hub reaches the box on a loopback socket carrying NO
//     forwarding markers, so packages/shared/request-provenance.js `isLoopbackRequest` (:287-291) reads it
//     as provably on-box (owner trust) unless a sync credential forces bearer auth
//     (lib/auth-context.js `_syncCredentialPresented`). The LAN transport is
//     the box-home-forward script — a local forward that "requires zero forwarding markers" — so
//     the leg here is a real local TCP forwarder (`markers: false`, below), which is also what
//     makes the link-kill/reconnect case possible at all: the hub's socket dies while the box keeps
//     running.
//
//   SHAPE B — the FORWARDED-MARKER / relay leg. The same forwarder with `markers: true` adds
//     `x-forwarded-for` / `x-forwarded-proto` (two of the names PROXY_FORWARDING_HEADERS lists,
//     packages/shared/request-provenance.js:38-47), so the box sees an off-box caller and demotes the
//     connection to normal bearer auth. Nothing is stubbed: the create, the catalog `list` and the
//     live relay all cross the hop.
//
// WHY TWO BOXES (one per shape) rather than two URLs for one box: identity IS the box's minted
// instance id, and lib/machine-registry.js refuses a second URL for a pinned id
// (`machine_identity_mismatch`). Worse, lib/remote-machine-link.js keys its link map by machine
// instance id and `_ensureLink` (:797-805) reuses a live link WITHOUT re-reading its URL — so
// re-pointing ONE machine at a second URL would leave the relay riding the first URL's socket and
// the second shape would never actually be exercised.
// =============================================================================================

const LOOP_TAG = 'ctm-loop-host';
const RELAY_TAG = 'ctm-relay-host';

// Hop-by-hop headers plus the ones the `ws` handshake owns: copying any of them onto the upstream
// dial makes `ws` refuse (or corrupt) the client handshake.
const HOP_BY_HOP = new Set([
  'connection', 'upgrade', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer',
  'transfer-encoding', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions',
  'sec-websocket-protocol',
]);

// The two markers packages/shared/request-provenance.js treats as "this request came off-box through a
// proxy/tunnel" (PROXY_FORWARDING_HEADERS). Adding them is the ENTIRE difference between the two
// shapes, so nothing else in this file may add or drop one.
const FORWARDED_MARKERS = Object.freeze({
  'x-forwarded-for': '198.51.100.7',
  'x-forwarded-proto': 'https',
});

/** Copy a request's headers onto the upstream hop: drop hop-by-hop, add the markers when asked. */
function proxyRequestHeaders(headers, markers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  if (markers) Object.assign(out, FORWARDED_MARKERS);
  return out;
}

/** Diagnostic only: the dialer-identifying request headers, with anything credential-like redacted. */
function dialerRequestHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    const lower = name.toLowerCase();
    if (/^x-ctm-|^user-agent$|^sec-websocket-protocol$/.test(lower)) {
      out[lower] = /token|auth|secret|bearer|key/.test(lower) || /^[A-Za-z0-9_-]{32,}$/.test(String(value)) ? '<redacted>' : String(value).slice(0, 120);
    }
  }
  return out;
}

/**
 * A real local forwarder in front of `targetUrl()`: HTTP requests are re-issued upstream, WS
 * upgrades are re-dialled upstream and piped frame-for-frame. With `markers: false` it is a
 * transparent LAN forward (provenance preserved); with `markers: true` it is the relay leg.
 *
 * `stats` counts the hub -> box sockets, which is the only per-machine link accounting observable
 * from outside the hub process (the hub is a spawned CTM — tests/helpers/server-fixture.js — so its
 * module state is not readable here; lib/remote-machine-link.js's own exports are driven in the
 * module-contract cases at the bottom of this file).
 */
function createForwardingProxy({ targetUrl, port, markers }) {
  const stats = { opened: 0, closed: 0, concurrent: 0, maxConcurrent: 0, httpPaths: [] };
  const clients = new Set();
  const upstreams = new Set();
  // Diagnostic only: every hub->box leg still open, keyed by its client socket.
  const openLegs = new Map();
  const origin = () => new URL(typeof targetUrl === 'function' ? targetUrl() : targetUrl);
  // noServer: the http server stays the single owner of the port across a stop()/listen() cycle,
  // which is how the reconnect case takes the machine away and brings it back on the same URL.
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((req, res) => {
    stats.httpPaths.push(`${req.method} ${req.url}`);
    const target = origin();
    const upstream = http.request({
      host: target.hostname,
      port: target.port,
      path: req.url,
      method: req.method,
      headers: proxyRequestHeaders(req.headers, markers),
      agent: false,
    }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => {
      // REPORT: a box behind a stopped forwarder is the expected state in the box-down case, so the
      // client gets the 502 shape a dead reverse proxy gives.
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'proxy_upstream_unreachable' }));
    });
    req.pipe(upstream);
  });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (client) => wss.emit('connection', client, req));
  });
  wss.on('connection', (client, req) => {
    const target = origin();
    stats.opened += 1;
    stats.concurrent += 1;
    stats.maxConcurrent = Math.max(stats.maxConcurrent, stats.concurrent);
    clients.add(client);
    openLegs.set(client, {
      url: req.url, openedAt: Date.now(),
      headerNames: Object.keys(req.headers || {}).sort(),
      headers: dialerRequestHeaders(req.headers),
    });
    const upstream = new WebSocket(
      `${target.protocol === 'https:' ? 'wss' : 'ws'}://${target.host}/ws`,
      { headers: proxyRequestHeaders(req.headers, markers) },
    );
    upstreams.add(upstream);
    let counted = false;
    const settled = () => {
      if (counted) return;
      counted = true;
      stats.concurrent -= 1;
      stats.closed += 1;
      clients.delete(client);
      upstreams.delete(upstream);
      openLegs.delete(client);
    };
    client.on('message', (data, isBinary) => { if (upstream.readyState === 1) upstream.send(data, { binary: isBinary }); });
    upstream.on('message', (data, isBinary) => { if (client.readyState === 1) client.send(data, { binary: isBinary }); });
    client.on('close', () => { settled(); try { upstream.close(); } catch { /* expected: already closing */ } });
    upstream.on('close', () => { settled(); try { client.close(); } catch { /* expected: already closing */ } });
    client.on('error', () => { /* expected: a hub socket that died mid-relay */ });
    upstream.on('error', () => { try { client.terminate(); } catch { /* expected: already gone */ } });
  });
  return {
    port,
    markers: !!markers,
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    stats,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    }),
    stop: () => new Promise((resolve) => {
      // Sever every in-flight connection FIRST: "the link died" has to look like a dead socket to
      // the hub, not like a hung half-open connection.
      for (const socket of clients) { try { socket.terminate(); } catch { /* expected: already gone */ } }
      for (const socket of upstreams) { try { socket.terminate(); } catch { /* expected: already gone */ } }
      clients.clear();
      upstreams.clear();
      server.close(() => resolve());
    }),
    count: () => ({ opened: stats.opened, closed: stats.closed, concurrent: stats.concurrent, maxConcurrent: stats.maxConcurrent }),
    openLegs: () => [...openLegs.values()].map((leg) => ({
      url: leg.url, ageMs: Date.now() - leg.openedAt, headerNames: leg.headerNames, headers: leg.headers,
    })),
  };
}

// The pair. Booted lazily on first use (the file's own before() already owns the hub).
const pair = {
  loopBox: null, relayBox: null,
  loopTransport: null, relayProxy: null,
  loopId: '', relayId: '', loopDir: '', relayDir: '',
  relayPin: null, ready: null,
};

/**
 * Boot the two extra boxes + their two forwarders and register SHAPE A on the already-running hub.
 * SHAPE B's registration is ATTEMPTED through the real route and its outcome kept in
 * `pair.relayPin` — the forwarded-leg case at the bottom of this file asserts on it (and currently
 * fails: see that case's comment).
 */
function ensureRelayPair() {
  if (pair.ready) return pair.ready;
  pair.ready = (async () => {
    pair.loopDir = path.join(tmpRoot, 'loop-box');
    pair.relayDir = path.join(tmpRoot, 'relay-box');
    fs.mkdirSync(pair.loopDir, { recursive: true });
    fs.mkdirSync(pair.relayDir, { recursive: true });

    [pair.loopBox, pair.relayBox] = await Promise.all([
      startServer({ dataDir: pair.loopDir, env: hostEnv(LOOP_TAG), readyTimeoutMs: HANG_GUARD_MS }),
      startServer({ dataDir: pair.relayDir, env: hostEnv(RELAY_TAG), readyTimeoutMs: HANG_GUARD_MS }),
    ]);
    pair.loopId = await readInstanceId(pair.loopBox);
    pair.relayId = await readInstanceId(pair.relayBox);
    assert.notEqual(pair.loopId, pair.relayId, 'the two boxes are distinct machines');
    assert.notEqual(pair.loopId, hubInstanceId, 'and neither is this hub');
    assert.notEqual(pair.relayId, hubInstanceId);

    // SHAPE A transport: transparent (no forwarding markers) — the LAN leg.
    //
    // The target is the URL STRING, captured now, not a closure over `pair.loopBox`: the box-down
    // case stops the box and clears `pair.loopBox`, and the forwarder must then answer "the upstream
    // is gone" (502) instead of dereferencing a null (which would surface as an uncaughtException
    // attributed to whichever test is running when a late request arrives).
    pair.loopTransport = createForwardingProxy({
      targetUrl: pair.loopBox.url, port: await pickPortNumber(), markers: false,
    });
    await pair.loopTransport.listen();
    // SHAPE B transport: the same forwarder WITH the forwarding markers — the relay leg.
    pair.relayProxy = createForwardingProxy({
      targetUrl: pair.relayBox.url, port: await pickPortNumber(), markers: true,
    });
    await pair.relayProxy.listen();

    // SHAPE A registration: the manifest probe IS the identity pin, so the row's instance id
    // is the box's own minted id, read through the forwarder.
    const loopPin = await api(hub, 'POST', '/api/machines', { url: pair.loopTransport.url, displayName: 'Loop Box' });
    assert.equal(loopPin.status, 200,
      `POST /api/machines through the LAN forwarder: ${loopPin.status} ${loopPin.text.slice(0, 300)}`);
    assert.equal(loopPin.body.machine.instanceId, pair.loopId, 'the pin is the box manifest id');
    assert.ok(pair.loopTransport.stats.httpPaths.includes('GET /api/sync/manifest'),
      `the registration probe crossed the forwarder: ${JSON.stringify(pair.loopTransport.stats.httpPaths)}`);

    // SHAPE B registration: attempted for real; the outcome is asserted by the forwarded-leg case.
    pair.relayPin = await api(hub, 'POST', '/api/machines', { url: pair.relayProxy.url, displayName: 'Relay Box' });
    return pair;
  })();
  return pair.ready;
}

/** The box's own `startup_tasks` read (the helper is `ctm_sessions`-specific). */
function readStartupTask(dataDir, ctmSessionId) {
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    let handle = null;
    try {
      handle = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
      const row = handle.prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get(ctmSessionId);
      if (row) return row;
    } catch {
      // expected: this domain file does not hold startup_tasks — try the next
    } finally {
      try { if (handle) handle.close(); } catch { /* expected: already closed */ }
    }
  }
  return null;
}

/** The exact create the hub browser sends for a round trip. */
function createSessionFrame(machineId, overrides = {}) {
  return {
    type: 'create',
    id: overrides.id,
    machine: machineId,
    label: overrides.label || 'remote create',
    cmd: overrides.cmd || '/bin/cat',
    args: overrides.args || [],
    cwd: overrides.cwd || '/tmp',
    cols: 100,
    rows: 30,
    env: { EVIL: '1', CTM_EVIL: 'yes' },
    agentRole: 'worker',
    clientMessageId: overrides.clientMessageId || 'client-message-1',
  };
}

/**
 * The box's OWN session list, read the way the catalog reads it: a loopback WS client on the box
 * sends `{type:'list'}` and the answer is the box's `sessions` frame. Deliberately field-agnostic —
 * it reports the row (if any), the row COUNT and the raw rows, so a round trip can assert presence,
 * absence, or "which ids are in this list" without depending on any particular row schema.
 */
function boxSessionRow(wsUrl, sessionId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch { /* expected: best-effort teardown */ }
      reject(new Error(`no sessions frame from ${wsUrl} within ${HANG_GUARD_MS}ms`));
    }, HANG_GUARD_MS);
    ws.on('error', (error) => { clearTimeout(timer); reject(error); });
    ws.on('message', (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: a non-JSON lane */ }
      if (msg.type === 'hello') {
        ws.send(JSON.stringify({
          type: 'client-info',
          terminalProtocol: Number(msg.terminalProtocol || 0),
          assetEpoch: String((msg.appVersion || {}).assetEpoch || ''),
          surface: 'test',
        }));
        ws.send(JSON.stringify({ type: 'list' }));
        return;
      }
      if (msg.type !== 'sessions') return;
      clearTimeout(timer);
      const rows = Array.isArray(msg.sessions) ? msg.sessions : [];
      const row = rows.find((r) => r && (r.id === sessionId || r.sessionId === sessionId)) || null;
      try { ws.close(); } catch { /* expected: best-effort teardown */ }
      resolve({ row, count: rows.length, rows });
    });
  });
}

/**
 * The shape discriminator: a credential-less WS client that says client-info and then attaches.
 * On the loopback leg the box admits it (owner trust); through the forwarding markers the same
 * bytes are demoted to bearer auth, there is no bearer, and the box refuses.
 */
function probeAttachVerdict(wsUrl, sessionId) {
  return new Promise((resolve) => {
    const frames = [];
    const errors = [];
    let verdict = '';
    const ws = new WebSocket(wsUrl);
    const finish = (value) => {
      if (verdict) return;
      verdict = value;
      try { ws.close(); } catch { /* expected: best-effort teardown */ }
      resolve({ verdict: value, frames, errors });
    };
    const timer = setTimeout(() => finish('silent'), RELAY_DEADLINE_MS);
    const done = (value) => { clearTimeout(timer); finish(value); };
    ws.on('error', (error) => { errors.push(String(error && error.message)); done('refused'); });
    ws.on('close', () => done('refused'));
    ws.on('message', (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: a non-JSON lane */ }
      frames.push(msg.type);
      if (msg.type === 'hello') {
        ws.send(JSON.stringify({
          type: 'client-info',
          terminalProtocol: Number(msg.terminalProtocol || 0),
          assetEpoch: String((msg.appVersion || {}).assetEpoch || ''),
          surface: 'shape-probe',
        }));
        ws.send(JSON.stringify({ type: 'attach', id: sessionId }));
        return;
      }
      if (msg.type === 'auth-error') done('refused');
      if (msg.type === 'frame' || msg.type === 'snapshot' || msg.type === 'terminal-bootstrap') done('admitted');
    });
  });
}

/**
 * The full round trip, parameterised only by which machine it runs against:
 * create -> hub row tagged with the machine -> hub viewer attaches and sees output -> a keystroke
 * reaches the box PTY (`/bin/cat` echoes it back through the relay) -> park acts on the BOX ->
 * kill, after which the box's own session list no longer carries the id.
 */
async function roundTripSession(ws, { machineId, machineName, tag, boxDir, boxWsUrl }) {
  const sessionId = `${tag}-session-0000-0000000001`;
  const all = recordSessionFrames(ws, null);
  const diag = () => `\nbox log tail:\n${boxLogTail(tag).slice(-2000)}`
    + `\nhub log tail:\n${hub.getLog().slice(-1500)}`;
  // The box's own live-session count before anything is created: the kill must bring it back.
  const baseline = await boxSessionRow(boxWsUrl, 'nothing-matches-this-id');

  // 1. remote create -> the box runs it; the hub socket gets the box's frame stamped with the machine.
  const created = awaitFrame(ws,
    (m) => (m.type === 'created' && m.id === sessionId) || m.type === 'error', HANG_GUARD_MS,
    `${tag}: the relayed create reply`);
  ws.send(JSON.stringify(createSessionFrame(machineId, { id: sessionId, label: `${tag}` })));
  const createdFrame = await created;
  assert.equal(createdFrame.type, 'created',
    `${tag}: the remote create must succeed: ${JSON.stringify(createdFrame)}${diag()}`);
  assert.equal(createdFrame.machine, machineId, `${tag}: the reply names the machine that ran it`);
  assert.equal(createdFrame.machineName, machineName, `${tag}: and its registry display name`);

  // The box really ran it (its own list grew by one) and the hub wrote nothing locally.
  const grew = await waitFor(() => boxSessionRow(boxWsUrl, sessionId).then((now) => (
    now.row && now.count === baseline.count + 1 ? now : null
  )), {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 100,
    label: `${tag}: the box's own session list gaining ${sessionId}`,
  }).catch((error) => { throw new Error(`${error.message}${diag()}`, { cause: error }); });
  assert.ok(grew.row, `${tag}: the box owns the session row`);
  assert.equal(readSessionRow(hubDir, sessionId), null,
    `${tag}: the hub never creates a local session row for a remote create`);

  // 2. the box session appears in the HUB's own session list, tagged.
  const hubRow = await waitFor(async () => {
    const reply = await hubList(ws);
    const rows = Array.isArray(reply.sessions) ? reply.sessions : [];
    return rows.find((row) => row && row.id === sessionId) || null;
  }, {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 250,
    label: `${tag}: ${sessionId} in the hub's merged session list`,
  }).catch((error) => { throw new Error(`${error.message}${diag()}`, { cause: error }); });
  assert.equal(hubRow.machine, machineId, `${tag}: the hub row is tagged with the owning machine`);
  assert.equal(hubRow.machineName, machineName, `${tag}: and with the registry display name`);
  assert.equal(hubRow.machineHealth, 'reachable', `${tag}: a reachable box's row says so`);

  // 3. a hub WS client attaches and the box's output reaches it (the link is real on both shapes).
  const relayed = recordSessionFrames(ws, [sessionId]);
  ws.send(JSON.stringify({ type: 'attach', id: sessionId }));
  await waitFor(() => relayed.some((m) => m.type === 'frame' || m.type === 'snapshot'), {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50,
    label: `${tag}: a relayed frame for the viewed session`,
  }).catch((error) => { throw new Error(`${error.message}${diag()}`, { cause: error }); });

  // 4. a keystroke typed on the hub reaches the box PTY and its echo comes back through the relay.
  const marker = `${tag}-echo-marker`;
  ws.send(JSON.stringify({ type: 'input', id: sessionId, sessionId, data: `${marker}\n` }));
  await waitFor(() => relayed.find((m) => m.type === 'frame' && JSON.stringify(m).includes(marker)), {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50,
    label: `${tag}: the box PTY echo of the relayed keystroke`,
  }).catch((error) => { throw new Error(`${error.message}${diag()}`, { cause: error }); });
  assert.equal(all.some((m) => m.type === 'auth-error' && m.messageType === 'input'), false,
    `${tag}: the box must admit the relayed keystroke, not refuse it: `
    + `${JSON.stringify(all.filter((m) => m.type === 'auth-error')).slice(0, 400)}`);

  // 5. park from the hub acts on the BOX (the hub has no session with this id).
  ws.send(JSON.stringify({ type: 'park', id: sessionId }));
  const park = await waitFor(() => all.find((m) => m.type === 'session-lifecycle-result' && m.id === sessionId && m.action !== 'wake'), {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50,
    label: `${tag}: the box's session-lifecycle-result for the relayed park (the wake verdict excluded)`,
  }).catch((error) => { throw new Error(`${error.message}${diag()}`, { cause: error }); });
  assert.equal(park.action, 'park', `${tag}: the box's own lifecycle verdict: ${JSON.stringify(park)}`);
  // The discriminator between the two paths: the HUB has no session with this id, so its local
  // handler (lib/ws/lifecycle.js handlePark) could only answer `session_not_found`.
  assert.notEqual(park.code, 'session_not_found',
    `${tag}: the park must be relayed to the box, not answered by the hub's local handler: ${JSON.stringify(park)}`);
  assert.equal(readSessionRow(hubDir, sessionId), null, `${tag}: the relayed park created no hub-local row`);

  // 6. kill: the box retires the session and its own list drops back to the pre-create count.
  ws.send(JSON.stringify({ type: 'kill', id: sessionId }));
  const gone = await waitFor(() => boxSessionRow(boxWsUrl, sessionId).then((now) => (now.row ? null : now)), {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 100,
    label: `${tag}: the box's own session list dropping ${sessionId}`,
  }).catch((error) => { throw new Error(`${error.message}${diag()}`, { cause: error }); });
  assert.equal(gone.count, baseline.count, `${tag}: the box's live session count is back to its baseline`);
  const task = readStartupTask(boxDir, sessionId);
  return { sessionId, createdFrame, hubRow, park, taskStatus: task ? task.status : null };
}

function boxLogTail(tag) {
  const srv = tag === 'loopback' ? pair.loopBox : pair.relayBox;
  return srv && typeof srv.getLog === 'function' ? srv.getLog() : '';
}

/**
 * The four fields that tell two session rows apart when an abuse run fails — enough to name
 * the leaked id, say whether it looked live (status), when it was made, and what kind of row it is.
 */
function pickSessionFields(row) {
  // A null entry in the box's own list must not turn the failure message itself into a TypeError.
  if (!row || typeof row !== 'object') return row ?? null;
  return {
    id: row.id || row.sessionId,
    status: row.status,
    created_at: row.created_at || row.createdAt,
    agentType: row.agentType,
  };
}

/**
 * The failure message must NAME the leaked rows and point at the box log lines that mention
 * them, plus every `[kill-drop]` line the hub wrote — the two things that were missing when
 * the check failed with a bare `{"baseline":0,"after":4}`.
 */
function leakEvidence(leaked) {
  const lines = boxLogTail('loopback').split('\n');
  const perId = leaked.map((row) => {
    const id = row && (row.id || row.sessionId);
    const hits = id ? lines.filter((line) => line.includes(id)).slice(0, 20) : [];
    return `  box log lines mentioning ${id}:\n${hits.length ? hits.map((l) => `    ${l}`).join('\n') : '    (none)'}`;
  });
  const hubDrops = (hub && typeof hub.getLog === 'function' ? hub.getLog() : '')
    .split('\n').filter((line) => line.includes('[kill-drop]'));
  return `${perId.length ? perId.join('\n') : '  (no leaked rows)'}`
    + `\nhub [kill-drop] lines:\n${hubDrops.length ? hubDrops.map((l) => `  ${l}`).join('\n') : '  (none)'}`;
}

// ---------------------------------------------------------------------------------------------
// SHAPE A (loopback / LAN leg), live
// ---------------------------------------------------------------------------------------------

test('register -> remote create -> hub row -> relayed echo -> park -> kill', async (t) => {
  await ensureRelayPair();
  const ws = await openHubSocket(t);
  const result = await roundTripSession(ws, {
    machineId: pair.loopId, machineName: 'Loop Box', tag: 'loopback',
    boxDir: pair.loopDir, boxWsUrl: `ws://127.0.0.1:${pair.loopBox.port}`,
  });
  t.diagnostic(`LOOPBACK leg CONFIRMED: ${result.sessionId} created on ${pair.loopId} through the`
    + ` transparent local forward, listed on the hub as machine=${result.hubRow.machine}`
    + ` machineHealth=${result.hubRow.machineHealth}, echoed through the relay, parked on the box`
    + ` (${JSON.stringify({ action: result.park.action, code: result.park.code })}), killed`
    + ` (box startup_tasks status=${JSON.stringify(result.taskStatus)}).`);
});

// ---------------------------------------------------------------------------------------------
// the shape proof: which path ran
// ---------------------------------------------------------------------------------------------

test('the same credential-less calls are SERVED on the loopback leg and REFUSED behind forwarding markers', async (t) => {
  await ensureRelayPair();
  const ws = await openHubSocket(t);
  const sessionId = 'shape-proof-session-0000-00000001';
  const created = awaitFrame(ws, (m) => (m.type === 'created' && m.id === sessionId) || m.type === 'error',
    HANG_GUARD_MS, 'the session the shape probes attach to');
  ws.send(JSON.stringify(createSessionFrame(pair.loopId, { id: sessionId, label: 'shape proof' })));
  assert.equal((await created).type, 'created', 'the probe needs one live session on the box');

  // (1) HTTP, loopbackOnly route (lib/auth-rules.js:195 — GET /api/machines is admin + loopbackOnly).
  const directHttp = await api(pair.loopBox, 'GET', '/api/machines');
  assert.equal(directHttp.status, 200,
    `the loopback leg reaches a loopbackOnly route with no credential (owner trust): ${directHttp.status} ${directHttp.text.slice(0, 200)}`);
  const proxiedHttp = await api(pair.relayProxy, 'GET', '/api/machines');
  assert.ok(proxiedHttp.status === 401 || proxiedHttp.status === 403,
    `the same route must be refused once forwarding markers are present: ${proxiedHttp.status} ${proxiedHttp.text.slice(0, 200)}`);

  // (2) WS upgrade + attach, with no credential at all.
  const directProbe = await probeAttachVerdict(`ws://127.0.0.1:${pair.loopBox.port}`, sessionId);
  assert.equal(directProbe.verdict, 'admitted',
    `a credential-less WS client on the box's own loopback socket is the trusted owner: ${JSON.stringify(directProbe)}`);
  const proxiedProbe = await probeAttachVerdict(pair.relayProxy.wsUrl, sessionId);
  assert.equal(proxiedProbe.verdict, 'refused',
    `a credential-less WS client behind the relay leg must be refused (bearer auth applies): ${JSON.stringify(proxiedProbe)}`);

  // (3) The liveness probe's own route, same pair. This is the mechanism behind the forwarded-leg
  // registration failure pinned at the bottom of this file: the probe is credential-less by
  // construction, so it can only be served on the loopback leg.
  const directManifest = await api(pair.loopBox, 'GET', '/api/sync/manifest');
  assert.equal(directManifest.status, 200, `GET /api/sync/manifest on the loopback leg: ${directManifest.status}`);
  const proxiedManifest = await api(pair.relayProxy, 'GET', '/api/sync/manifest');
  assert.equal(proxiedManifest.status, 401,
    `GET /api/sync/manifest behind forwarding markers: ${proxiedManifest.status} ${proxiedManifest.text.slice(0, 200)}`);

  t.diagnostic(`shape proof: GET /api/machines ${directHttp.status} direct vs ${proxiedHttp.status}`
    + ` behind markers; credential-less WS attach "${directProbe.verdict}" vs "${proxiedProbe.verdict}";`
    + ` GET /api/sync/manifest ${directManifest.status} vs ${proxiedManifest.status}.`);
  ws.send(JSON.stringify({ type: 'kill', id: sessionId }));
});

// ---------------------------------------------------------------------------------------------
// Link kill / reconnect convergence
// ---------------------------------------------------------------------------------------------

test('sever the hub->box link mid-session, restore it, and the viewer resyncs and sees new output', async (t) => {
  await ensureRelayPair();
  const ws = await openHubSocket(t);
  const sessionId = 'reconnect-session-0000-000000001';
  const created = awaitFrame(ws, (m) => (m.type === 'created' && m.id === sessionId) || m.type === 'error',
    HANG_GUARD_MS, 'the session the link cut happens on');
  ws.send(JSON.stringify(createSessionFrame(pair.loopId, { id: sessionId, label: 'reconnect' })));
  assert.equal((await created).type, 'created', 'the session must exist before the link is cut');

  const relayed = recordSessionFrames(ws, [sessionId]);
  ws.send(JSON.stringify({ type: 'attach', id: sessionId }));
  await waitFor(() => relayed.some((m) => m.type === 'frame' || m.type === 'snapshot'), {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50, label: 'a live machine link (the first relayed frame)',
  });
  const beforeMarker = 'before-cut-marker';
  ws.send(JSON.stringify({ type: 'input', id: sessionId, sessionId, data: `${beforeMarker}\n` }));
  await waitFor(() => relayed.find((m) => m.type === 'frame' && JSON.stringify(m).includes(beforeMarker)), {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50, label: 'the pre-cut keystroke echo',
  });

  // SEVER: the forwarder goes away entirely, so the hub's upstream socket dies mid-session. The BOX
  // is untouched — this is a LINK failure, not a box failure (which the next case covers).
  const cut = pair.loopTransport.count();
  await pair.loopTransport.stop();
  assert.equal(pair.loopBox.proc.exitCode, null, 'the box itself is untouched: only the link died');

  // RESTORE on the SAME port: the hub's link reconnects with full-jitter backoff and re-attaches.
  await pair.loopTransport.listen();
  const reconnected = await waitFor(() => {
    const now = pair.loopTransport.count();
    return now.opened > cut.opened ? now : null;
  }, {
    timeoutMs: RELAY_DEADLINE_MS * 3, intervalMs: 100,
    label: 'the hub re-dialling the machine through the restored forwarder (backoff reconnect)',
  }).catch((error) => {
    throw new Error(`${error.message}; forwarder ${JSON.stringify(pair.loopTransport.count())}`
      + `\nhub log tail:\n${hub.getLog().slice(-2000)}`, { cause: error });
  });
  t.diagnostic(`reconnect observed: forwarder connections opened ${cut.opened} -> ${reconnected.opened}`
    + ` (max concurrent over the run ${reconnected.maxConcurrent}).`);

  // CONVERGENCE: the rebuilt link re-attaches, asks for a keyframe, and serves NEW output typed after
  // the reconnect on the SAME hub viewer socket.
  const cutIndex = relayed.length;
  const afterMarker = 'after-reconnect-marker';
  ws.send(JSON.stringify({ type: 'input', id: sessionId, sessionId, data: `${afterMarker}\n` }));
  await waitFor(() => relayed.slice(cutIndex).find((m) => JSON.stringify(m).includes(afterMarker)), {
    timeoutMs: RELAY_DEADLINE_MS * 3, intervalMs: 100,
    label: 'output typed AFTER the reconnect reaching the hub viewer',
  }).catch((error) => {
    throw new Error(`${error.message}; post-cut frame types:`
      + ` ${JSON.stringify(relayed.slice(cutIndex).map((m) => m.type)).slice(0, 400)}`
      + `\nbox log tail:\n${boxLogTail('loopback').slice(-2000)}`, { cause: error });
  });
  t.diagnostic(`link kill/reconnect CONVERGED: ${relayed.length - cutIndex} frame(s) after the cut,`
    + ` types ${JSON.stringify([...new Set(relayed.slice(cutIndex).map((m) => m.type))])}.`);

  ws.send(JSON.stringify({ type: 'kill', id: sessionId }));
  await waitFor(() => boxSessionRow(`ws://127.0.0.1:${pair.loopBox.port}`, sessionId).then((now) => (now.row ? null : true)), {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 100, label: 'the reconnected session retiring on the box',
  });
});

// ---------------------------------------------------------------------------------------------
// abuse
// ---------------------------------------------------------------------------------------------

test('50 rapid create/kill cycles through the hub leave one link, no live PTY, no running rows', async (t) => {
  await ensureRelayPair();
  const ws = await openHubSocket(t);
  const boxWsUrl = `ws://127.0.0.1:${pair.loopBox.port}`;
  const ids = Array.from({ length: 50 }, (_, i) => `abuse-session-${String(i).padStart(4, '0')}-00000001`);
  const seen = [];
  ws.on('message', (raw) => {
    let msg = null;
    try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: a non-JSON lane */ }
    if (msg) seen.push(msg);
  });

  const baseline = await boxSessionRow(boxWsUrl, 'nothing-matches-this-id');
  const before = pair.loopTransport.count();
  // Pipelined in small batches: "rapid" without 50 simultaneous box spawns (this file must stay far
  // inside the integration tier's 300 s budget on a loaded laptop).
  const BATCH = 5;
  const drainStarted = Date.now();
  for (let start = 0; start < ids.length; start += BATCH) {
    const batch = ids.slice(start, start + BATCH);
    for (const id of batch) ws.send(JSON.stringify(createSessionFrame(pair.loopId, { id, label: `abuse ${id}` })));
    await waitFor(() => batch.every((id) => seen.some((m) => (m.type === 'created' || m.type === 'error') && m.id === id)), {
      timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50,
      label: `the ${batch.length} relayed create replies of batch ${start / BATCH + 1}`,
    }).catch((error) => {
      throw new Error(`${error.message}; replies so far:`
        + ` ${JSON.stringify(seen.filter((m) => m.type === 'created' || m.type === 'error').map((m) => `${m.type}:${m.id || m.code}`)).slice(0, 500)}`
        + `\nhub log tail:\n${hub.getLog().slice(-2000)}`, { cause: error });
    });
    for (const id of batch) ws.send(JSON.stringify({ type: 'kill', id }));
    // wait for the box’s list to stop carrying THIS batch’s ids — a count compare would pass
    // on a list that still held other ids (and cannot say which rows leaked when it does not).
    await waitFor(() => boxSessionRow(boxWsUrl, 'nothing-matches-this-id').then((now) => (
      now.rows.some((r) => r && batch.includes(r.id || r.sessionId)) ? null : true
    )), {
      timeoutMs: RELAY_DEADLINE_MS, intervalMs: 100,
      label: `the box's list dropping batch ${start / BATCH + 1}'s killed ids`,
    }).catch((error) => {
      throw new Error(`${error.message}\nbox log tail:\n${boxLogTail('loopback').slice(-2000)}`, { cause: error });
    });

    // `startup_tasks` retirement is an async DB-owner mutation (lib/startup-task-retirement.js),
    // retried under load: drain THIS batch on the per-batch deadline, not all 50 in one 20 s window.
    let stuckBatch = [];
    await waitFor(() => (stuckBatch = batch.filter((id) => readStartupTask(pair.loopDir, id) !== null)).length === 0 || null, {
      timeoutMs: RELAY_DEADLINE_MS, intervalMs: 100, label: `the box retiring batch ${start / BATCH + 1}'s killed sessions' startup rows`,
    }).catch((error) => {
      throw new Error(`${error.message}; still present: ${JSON.stringify(stuckBatch).slice(0, 300)}`
        + `\nbox log tail:\n${boxLogTail('loopback').slice(-1500)}`, { cause: error });
    });
  }
  const drainMs = Date.now() - drainStarted;

  // the browser now sees TWO success signals per create — the box's `create-accepted`
  // (relayed the moment it admits the create) and its `created` — so "not created" is no longer a
  // failure. Everything else with an id (an `error`, in practice) still is.
  const failures = seen.filter((m) => m.id && m.type !== 'created' && m.type !== 'create-accepted');
  assert.deepEqual(failures.map((m) => ({ type: m.type, id: m.id, code: m.code })), [],
    'every one of the 50 relayed creates must succeed (a rate-limited peer bucket would show here):'
    + ` ${JSON.stringify(failures).slice(0, 400)}`);
  assert.equal(seen.filter((m) => m.type === 'created').length, ids.length, 'fifty creates, fifty replies');

  // The BOX is the truth about PTYs: after the cycles its own list holds none of the killed ids.
  // assert on the IDS, not the count — a leaked row is named (id/status/created_at/agentType),
  // with the box log lines that mention it and every hub `[kill-drop]` line quoted beside it. A bare
  // count ("baseline 0, after 4") said nothing about which of the 50 rows survived or where the hub
  // stopped tracking it.
  const boxAfter = await boxSessionRow(boxWsUrl, ids[ids.length - 1]);
  const leaked = boxAfter.rows.filter((r) => r && ids.includes(r.id || r.sessionId));
  assert.deepEqual(leaked.map(pickSessionFields), [],
    `the box must hold no live session for the killed ids; ${leaked.length} of ${ids.length} survived:`
    + ` ${JSON.stringify(leaked.map(pickSessionFields))}\n${leakEvidence(leaked)}`);
  assert.equal(boxAfter.rows.length - leaked.length, baseline.count,
    `the box list must be its ${baseline.count} baseline row(s) beside the killed ids; it carried`
    + ` ${boxAfter.rows.length} row(s): ${JSON.stringify(boxAfter.rows.map(pickSessionFields))}`);
  // Drained per batch above; retirement is monotonic, so this is a final READ over all 50.
  const stuck = ids.filter((id) => readStartupTask(pair.loopDir, id) !== null);
  assert.deepEqual(stuck, [],
    `the box's launch ledger must hold no startup row for a killed id; ${stuck.length} of ${ids.length}`
    + ` survived: ${JSON.stringify(stuck).slice(0, 300)}\nbox log tail:\n${boxLogTail('loopback').slice(-1500)}`);

  // The hub's merged list must stop carrying any of the 50 as a live row. A relayed kill only
  // schedules the catalog re-read (lib/remote-machine-link.js `onRelayedKill`), so the list
  // converges asynchronously — wait for it with the same explicit deadline.
  let stillListed = [];
  await waitFor(async () => {
    const listed = await hubList(ws);
    const rows = Array.isArray(listed.sessions) ? listed.sessions : [];
    stillListed = ids.filter((id) => rows.some((row) => row && row.id === id && row.status !== 'parked'));
    return stillListed.length === 0 ? true : null;
  }, {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 200,
    label: 'the hub list dropping the killed box sessions as live rows',
  }).catch((error) => {
    throw new Error(`${error.message}; no killed box session may still be advertised as live: `
      + `${JSON.stringify(stillListed).slice(0, 300)}`, { cause: error });
  });

  // link accounting. The forwarder is the only observer of the hub's hub->box sockets — the
  // hub is a spawned process, so lib/remote-machine-link.js's `listLinks()` is exercised in the
  // module-contract case below. Each create is its own short-lived dial (lib/remote-machine-create.js
  // `sendRemoteCreate`) while the lifecycle frames ride the machine's SINGLE link
  // (lib/remote-machine-link.js), so a hub that leaked one link per cycle would hold ~50 concurrent
  // upstream connections here, and its dial count would be unrelated to the 50 creates.
  // The link contract (lib/remote-machine-link.js `_ensureViewerLink`): the machine keeps ONE
  // control link, and each hub websocket that relays a lifecycle frame gets its OWN viewer link,
  // released when that socket closes (`releaseSocket`). This test holds `relayingHubSockets` open and
  // relays through each, so `1 + relayingHubSockets.length` upstream connections may be open until they close.
  // `sendRemoteCreate` resolves right after `socket.close()`, so a create dial's close handshake can
  // still be in flight here: wait for the forwarder to settle instead of reading it once.
  const relayingHubSockets = [ws];
  const allowedOpen = 1 + relayingHubSockets.length;
  const legsOnTimeout = (error, what) => new Error(`${error.message}; ${what}: `
    + `${JSON.stringify(pair.loopTransport.count())}; still-open legs: `
    + JSON.stringify(pair.loopTransport.openLegs()), { cause: error });
  const settleStarted = Date.now();
  await waitFor(() => pair.loopTransport.count().concurrent <= allowedOpen, {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 25,
    label: `the forwarder settling to the control link + ${relayingHubSockets.length} viewer link(s) for the hub sockets this test holds open`,
  }).catch((error) => { throw legsOnTimeout(error, `at most ${allowedOpen} hub->box connections (1 control + ${relayingHubSockets.length} viewer) may remain open`); });
  const settleMs = Date.now() - settleStarted;
  const after = pair.loopTransport.count();
  const dials = after.opened - before.opened;
  assert.ok(dials <= ids.length + 4,
    `${ids.length} creates each dial once and the machine keeps ONE link — ${dials} dials means links leaked`);
  t.diagnostic(`link accounting: ${dials} upstream dials for ${ids.length} create/kill cycles`
    + ` max concurrent ${after.maxConcurrent}, left open ${after.concurrent} (settled in ${settleMs}ms); box live count`
    + ` ${baseline.count} -> ${boxAfter.count}; startup rows drained in ${drainMs}ms.`);

  // Closing the relaying hub sockets must release their viewer links (`releaseSocket`), leaving only
  // the machine's control link.
  const releaseStarted = Date.now();
  await Promise.all(relayingHubSockets.map((socket) => new Promise((resolve) => {
    if (socket.readyState === 3) { resolve(); return; }
    socket.once('close', () => resolve());
    socket.close();
  })));
  await waitFor(() => pair.loopTransport.count().concurrent <= 1, {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 25,
    label: 'the viewer links being released after the hub sockets closed (only the control link remains)',
  }).catch((error) => { throw legsOnTimeout(error, 'exactly one hub->box connection (the control link) may remain after the hub sockets closed'); });
  t.diagnostic(`link release: viewer link(s) released ${Date.now() - releaseStarted}ms after the hub socket closed`
    + ` left open ${pair.loopTransport.count().concurrent}.`);
});

// ---------------------------------------------------------------------------------------------
// Every silent kill-drop site says so
// ---------------------------------------------------------------------------------------------

test('a kill for an unknown id logs exactly one [kill-drop] line at the box and at the hub', async (t) => {
  await ensureRelayPair();

  // (1) The BOX. A loopback client (owner trust — the same admission boxSessionRow's `list` uses)
  // kills an id the box has never heard of. Before this change that path was `if (!session) return;`:
  // no reply, no diagnostic, and leaked rows had nothing to point at.
  const unknownOnBox = 'unknown-on-box-0000-0000000001';
  const boxClient = await connectTerminalWebSocket(`ws://127.0.0.1:${pair.loopBox.port}`);
  t.after(() => { try { boxClient.close(); } catch { /* expected: best-effort teardown */ } });
  boxClient.send(JSON.stringify({ type: 'kill', id: unknownOnBox }));
  const boxLines = await waitFor(() => {
    const hits = boxLogTail('loopback').split('\n')
      .filter((line) => line.includes('[kill-drop] site=unknown-id') && line.includes(unknownOnBox));
    return hits.length ? hits : null;
  }, {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50,
    label: `the box logging [kill-drop] site=unknown-id for ${unknownOnBox}`,
  }).catch((error) => {
    throw new Error(`${error.message}\nbox log tail:\n${boxLogTail('loopback').slice(-2000)}`, { cause: error });
  });
  assert.equal(boxLines.length, 1,
    'one kill for an unknown id must produce exactly ONE [kill-drop] site=unknown-id line:'
    + ` ${JSON.stringify(boxLines)}`);

  // (2) The HUB. A kill for an id the hub holds no mirror for falls through interceptRelay to the
  // hub's LOCAL handler, which logs [kill-drop] site=unknown-id.
  const unknownOnHub = 'unknown-on-hub-0000-0000000002';
  const ws = await openHubSocket(t);
  ws.send(JSON.stringify({ type: 'kill', id: unknownOnHub }));
  const hubLines = await waitFor(() => {
    const hits = hub.getLog().split('\n')
      .filter((line) => line.includes('[kill-drop] site=unknown-id') && line.includes(unknownOnHub));
    return hits.length ? hits : null;
  }, {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50,
    label: `the hub logging [kill-drop] site=unknown-id for ${unknownOnHub}`,
  }).catch((error) => {
    throw new Error(`${error.message}\nhub log tail:\n${hub.getLog().slice(-2000)}`, { cause: error });
  });
  assert.equal(hubLines.length, 1,
    'a hub kill for an id it does not hold must produce exactly ONE [kill-drop] site=unknown-id line:'
    + ` ${JSON.stringify(hubLines)}`);
  t.diagnostic(`kill-drop CONFIRMED: box ${JSON.stringify(boxLines)}; hub ${JSON.stringify(hubLines)}`);
});

test('an HTTP park for a mirror id whose machine is gone answers 503 machine_unreachable and acts nowhere locally', async (t) => {
  await ensureRelayPair();
  const ws = await openHubSocket(t);
  const sessionId = 'box-down-session-0000-000000001';
  const created = awaitFrame(ws, (m) => (m.type === 'created' && m.id === sessionId) || m.type === 'error',
    HANG_GUARD_MS, 'the session for the box-down case');
  ws.send(JSON.stringify(createSessionFrame(pair.loopId, { id: sessionId, label: 'box down' })));
  assert.equal((await created).type, 'created', 'the box session must exist before the box goes away');

  // The machine goes away for real. The hub reaches it at the machine URL, so BOTH the box and the
  // local forward in front of it stop: a box that dies behind a still-listening transport is a
  // different (transport-shaped) failure, recorded at the bottom of this case.
  await pair.loopBox.stop();
  pair.loopBox = null;
  const boxPort = Number(new URL(pair.loopTransport.url).port);
  await pair.loopTransport.stop();
  await assert.rejects(
    api({ port: boxPort, url: `http://127.0.0.1:${boxPort}` }, 'GET', '/api/sync/manifest'),
    `the box itself is gone (its own port refuses): http://127.0.0.1:${boxPort}/api/sync/manifest`,
  );

  const parked = await api(hub, 'POST', `/api/sessions/${encodeURIComponent(sessionId)}/park`, {});
  assert.equal(parked.status, 503,
    `a mirror id whose machine is gone must be refused, never acted on locally: ${parked.status} ${parked.text.slice(0, 300)}`);
  assert.equal(parked.body && parked.body.code, 'machine_unreachable',
    `the refusal names the reason: ${parked.text.slice(0, 300)}`);
  assert.equal(parked.body && parked.body.machine, pair.loopId, 'and the machine it could not reach');
  // The discriminator against the hub-local path: an id this hub neither mirrors nor owns is answered
  // 200 with the hub's own parked-task shape (the control), so 503 here proves no local handler ran.
  assert.equal(readSessionRow(hubDir, sessionId), null,
    'the hub created no local session row for the failed lifecycle action');

  // The hub's registry has not walked the machine down yet: the probe sweep rides the sync tick,
  // quieted in this file (CTM_SYNC_POLL_INTERVAL_MS=600000), and `unreachable` additionally needs
  // the 60 s grace (lib/machine-registry.js UNREACHABLE_AFTER_MS) — which is why the 503 above
  // comes from the dial failing, not from a health verdict. The health flip + the degraded
  // `machineHealth:'unreachable'` row are driven in-process in the module-contract case below.
  const machines = await api(hub, 'GET', '/api/machines');
  const row = ((machines.body && machines.body.machines) || []).find((m) => m.instanceId === pair.loopId);
  t.diagnostic(`box-down: hub registry still reports health=${JSON.stringify(row && row.health)} for the stopped box`
    + ' (the probe sweep + 60 s grace own that flip; the 503 above is the dial-level refusal).');

  // The OTHER live shape, recorded so the difference is on the record: with the transport back UP
  // and only the box dead, the hub gets the transport's own 5xx passed through VERBATIM (the
  // hub never rewrites the box's answer), still acting nowhere locally.
  await pair.loopTransport.listen();
  const viaTransport = await api(hub, 'POST', `/api/sessions/${encodeURIComponent(sessionId)}/park`, {});
  assert.ok(viaTransport.status >= 500 && viaTransport.body && viaTransport.body.ok === false,
    `a dead box behind a live transport is still a refusal: ${viaTransport.status} ${viaTransport.text.slice(0, 200)}`);
  assert.equal(readSessionRow(hubDir, sessionId), null, 'and still no local act');
  t.diagnostic(`box-down behind a LIVE transport: the hub answers ${viaTransport.status}`
    + ` ${viaTransport.text.slice(0, 120)} (the transport's own failure, passed through verbatim).`);
});

// ---------------------------------------------------------------------------------------------
// the link module's own exported state, driven in-process
// ---------------------------------------------------------------------------------------------
//
// The live abuse case above can only observe the hub through the forwarder (the hub is a SPAWNED
// CTM, so its module state is not readable from the test process). The two cases here drive
// lib/remote-machine-link.js and lib/remote-machine-create.js directly with injected deps — the
// same hermetic harness tests/remote-machine-link.test.js uses — which is what makes
// `listLinks()`/`linkFor()` and the per-link maps assertable at all.

test('50 relayed create/park/kill cycles leave ONE link per machine and no accumulated viewers, pending replies or queued sends', () => {
  const link = require('../lib/remote-machine-link');
  link._resetForTests();
  FakeBoxSocket.reset();

  const BOX = 'module-link-box';
  const machineRow = Object.freeze({
    instanceId: BOX, displayName: 'Link Box', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable',
  });
  const mirrors = new Map();
  // No real timer may fire: backoff/reconnect/heartbeat/idle-close are all driven or asserted
  // explicitly, never waited on.
  const noTimers = {
    setTimeoutFn: () => 0, clearTimeoutFn: () => {}, setIntervalFn: () => 0, clearIntervalFn: () => {},
  };
  const deps = {
    env: { CTM_INSTANCE_TAG: HUB_TAG },
    now: () => Date.now(),
    random: () => 0.5,
    WebSocket: FakeBoxSocket,
    authHeaders: () => ({ Authorization: 'Bearer test-peer-token', 'X-CTM-Sync-Peer': HUB_TAG }),
    machineRow: (id) => (id === BOX ? machineRow : null),
    mirrorFor: (id) => mirrors.get(id) || null,
    onLinkReady: () => {}, onSessionList: () => {}, onRelayedKill: () => {},
    log: { warn() {} },
    ...noTimers,
  };
  assert.equal(link.listLinks().length, 0, 'a fresh module holds no machine links');

  const CYCLES = 50;
  for (let i = 0; i < CYCLES; i += 1) {
    const sessionId = `module-link-${String(i).padStart(4, '0')}`;
    const clientMessageId = `module-cm-${i}`;
    mirrors.set(sessionId, { machineInstanceId: BOX, machineName: 'Link Box' });
    const { frames, ctx } = fakeCtx();

    // (1) view the box session through the dispatch seam: the FIRST view dials the one link.
    assert.equal(link.interceptRelay(ctx, { type: 'attach', id: sessionId }, deps), true,
      `cycle ${i}: the attach is relayed (the id is a mirror)`);
    if (i === 0) {
      assert.equal(FakeBoxSocket.instances.length, 1, 'the first view dialled exactly one upstream socket');
    }
    const box = FakeBoxSocket.instances[0];
    if (i === 0) {
      box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'test' } })));
    } else {
      // Every later cycle must REUSE the link: no second dial, ever.
      assert.equal(FakeBoxSocket.instances.length, 1, `cycle ${i}: the link is reused, not re-dialled`);
    }
    assert.equal(link.listLinks().length, 1, `cycle ${i}: exactly one link for the machine`);
    assert.strictEqual(link.linkFor(BOX, ctx), link.listLinks()[0], `cycle ${i}: linkFor resolves to that link`);

    // (2) a relayed lifecycle frame: remembered as pending, sent upstream VERBATIM.
    assert.equal(link.interceptRelay(ctx, { type: 'park', id: sessionId, clientMessageId }, deps), true,
      `cycle ${i}: the park is relayed`);
    const sent = box.sent[box.sent.length - 1];
    assert.deepEqual(sent, { type: 'park', id: sessionId, clientMessageId },
      `cycle ${i}: the hub re-mints nothing on the way upstream`);

    // (3) the box's own reply settles the pending entry (routed to the originating socket only).
    box.emit('message', Buffer.from(JSON.stringify({
      type: 'session-lifecycle-result', id: sessionId, clientMessageId, action: 'park',
    })));
    assert.deepEqual(frames.filter((f) => f.type === 'session-lifecycle-result'), [
      { type: 'session-lifecycle-result', id: sessionId, clientMessageId, action: 'park' },
    ], `cycle ${i}: the reply lands on the originating socket exactly once`);

    // (4) the viewer detaches: the refcount drops back to zero every cycle.
    assert.equal(link.interceptRelay(ctx, { type: 'detach', id: sessionId }, deps), true,
      `cycle ${i}: the detach is relayed`);
  }

  const theLink = link.listLinks()[0];
  assert.equal(FakeBoxSocket.instances.length, 1,
    `${CYCLES} cycles must reuse ONE upstream socket, not dial per cycle`);
  assert.equal(theLink.viewers.size, 0, 'no viewer registration survived the cycles');
  assert.equal(theLink.pending.size, 0, 'no pending-reply entry survived the cycles');
  assert.equal(theLink.pendingSends.length, 0, 'nothing was left queued on a dialing link');
  assert.equal(theLink.catalogWaiters.size, 0, 'no catalog waiter is left unresolved');
  assert.equal(theLink.catalogUsers, 0, 'the catalog refcount is back to zero');
  assert.equal(theLink.socket, FakeBoxSocket.instances[0], 'the link still owns the one live socket');
  const parks = FakeBoxSocket.instances[0].sent.filter((f) => f.type === 'park').length;
  assert.equal(parks, CYCLES, `the box really received all ${CYCLES} relayed lifecycle frames`);

  link._resetForTests();
  FakeBoxSocket.reset();
});

test('after 50 relayed creates and their kills the hub list carries no killed session', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();
  FakeBoxSocket.reset();

  const BOX = 'module-catalog-box';
  const machine = Object.freeze({
    instanceId: BOX, displayName: 'Catalog Box', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable',
  });
  catalog.configure({ registry: { listMachines: () => ({ machines: [machine], hubNetworkSuspect: false }) } });
  const deps = moduleDeps([machine]);
  const ids = Array.from({ length: 50 }, (_, i) => `module-catalog-${String(i).padStart(4, '0')}`);

  // 50 forwarded creates: each opens its own short-lived socket and registers the mirror.
  for (const id of ids) {
    const before = FakeBoxSocket.instances.length;
    const { frames, ctx } = fakeCtx();
    const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg({ id, machine: BOX }), deps);
    const box = FakeBoxSocket.instances[before];
    assert.ok(box, `create ${id}: the forward dialled the box`);
    box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'test' } })));
    box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id })));
    const result = await pending;
    assert.equal(result.ok, true, `create ${id}: forwarded create succeeded: ${JSON.stringify(result)}`);
    assert.equal(frames[0].type, 'created', `create ${id}: the box frame is re-emitted to the hub socket`);
    assert.equal(frames[0].machine, BOX, `create ${id}: stamped with the machine`);
  }
  assert.equal(FakeBoxSocket.instances.length, ids.length,
    'opens ONE short-lived socket per create (it holds no link of its own)');

  // The box is the authority for "live": its own list carries the 50 while they run...
  catalog.recordSessionList(BOX, ids.map((id) => ({ id, label: id })));
  assert.deepEqual(catalog.remoteRows().map((row) => row.id).sort(), [...ids].sort(),
    'the hub list mirrors the box list while the sessions are live');

  // ...and after the kills the box's list carries none of them, so the hub's merged list drops them.
  catalog.recordSessionList(BOX, []);
  assert.deepEqual(catalog.remoteRows(), [],
    'no killed session may still be advertised as a live remote row');

  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();
  FakeBoxSocket.reset();
});

// ---------------------------------------------------------------------------------------------
// Box-down degradation — the hub-side path, driven in-process
// ---------------------------------------------------------------------------------------------
//
// The live pair cannot show this cheaply: the probe sweep rides the sync tick (quieted to 600 s in
// this file) and `unreachable` additionally needs the 60 s grace after a recorded success
// (lib/machine-registry.js UNREACHABLE_AFTER_MS), so driving `probeMachinesOnce` directly —
// rather than waiting on the 15 s tick — is the only way to assert it inside the
// integration tier's budget.

test('one probe sweep flips the machine unreachable and the mirror row degrades to machineHealth=unreachable', async () => {
  const machineRegistry = require('../lib/machine-registry');
  const catalog = require('../lib/remote-machine-catalog');
  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();

  const BOX = 'module-down-box';
  const SESSION = 'module-down-session-0001';
  const T = 1_800_000_000_000; // a fixed hub clock; nothing here reads the wall clock
  // The hub's own row: last SUCCESSFUL probe 61 s ago, which is past the 60 s grace.
  let row = {
    instance_id: BOX, display_name: 'Down Box', url: 'http://127.0.0.1:9',
    enabled: 1, health: 'reachable', health_detail: '', last_seen_at: T - 61_000,
  };
  const writes = [];
  const db = {
    listMachineRows: () => [row],
    recordMachineProbe: (instanceId, next) => { writes.push({ instanceId, next }); row = { ...row, health: next.health, health_detail: next.healthDetail, last_seen_at: next.lastSeenAt }; },
  };
  const deps = { db, now: () => T };

  // The box is gone: the probe's fetch rejects (connection refused), exactly as a stopped box does.
  // No `timeoutMs` override: the rejection is immediate, so the probe's own default deadline is the
  // only one in play (and an explicit shrunk literal here would be a new site).
  const sweep = await machineRegistry.probeMachinesOnce(
    { fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); } },
    deps,
  );
  assert.equal(sweep.probed, 1, 'the sweep probed the one enabled machine');
  assert.equal(sweep.unreachable, 1, `past the 60 s grace the machine is unreachable: ${JSON.stringify(sweep)}`);
  assert.deepEqual(writes.map((w) => w.next.health), ['unreachable'], 'the standing verdict is persisted');

  const view = machineRegistry.listMachines({ db });
  assert.equal(view.machines[0].health, 'unreachable', 'the registry view reports the degraded health');

  // The hub's row for the mirror session degrades with it — and still exists, in the parked look,
  // so a box going down never makes its sessions vanish (the unreachable chip promises just that).
  catalog.configure({ registry: machineRegistry, db, now: () => T });
  catalog.recordSessionList(BOX, [{ id: SESSION, label: 'stopped box session' }]);
  const rows = catalog.remoteRows();
  assert.equal(rows.length, 1, `the degraded machine keeps its last-known row: ${JSON.stringify(rows)}`);
  assert.equal(rows[0].id, SESSION);
  assert.equal(rows[0].machineHealth, 'unreachable', `the row carries the degraded health: ${JSON.stringify(rows[0])}`);
  assert.equal(rows[0].status, 'parked', `and the client's parked look: ${JSON.stringify(rows[0])}`);

  // An HTTP lifecycle action for that mirror id answers 503 machine_unreachable and acts NOWHERE
  // locally: lib/remote-machine-catalog.js:573-580 refuses before any proxy or local handler runs
  // (no `proxy` peer is even injected here, so a local act is impossible by construction).
  remoteMachineCreate.recordMirrorSession(SESSION, { instanceId: BOX, displayName: 'Down Box' });
  const res = {
    headersSent: false, status: 0, text: '',
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(body) { this.text = String(body || ''); },
  };
  const handled = await catalog.forwardLifecycleRequest({ method: 'POST' }, res, SESSION, 'park', {
    registry: machineRegistry, db, now: () => T, create: remoteMachineCreate,
  });
  assert.equal(handled, true, 'the mirror id is answered by the catalog seam, never by the local handler');
  assert.equal(res.status, 503, `a park on a down box is refused: ${res.status} ${res.text}`);
  assert.equal(JSON.parse(res.text).code, 'machine_unreachable', `with the machine_unreachable code: ${res.text}`);
  assert.equal(JSON.parse(res.text).machine, BOX, 'and it names the machine it could not reach');

  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// the model picker of a session the BOX owns asks the BOX
// ---------------------------------------------------------------------------------------------
//
// A hub-started box session is a MIRROR on the hub (lib/remote-machine-create.js ~80-84): it is
// deliberately NOT in the hub's sessions Map, so the four picker calls hub-locally answer
// `404 session_not_found` (lib/lead-model-options.js ~645) and the picker for a Box A session was
// empty and could not switch. `catalog.forwardLeadModelRequest` is the sibling of the
// lifecycle forwarder above: the four calls cross to the box that owns the session — which owns its
// CLI and its servability rules — and its status/body come back VERBATIM.

/** The catalogs' mirror-forward dependencies, with the box row under test. */
function catalogForwardDeps({ machineRow, proxy, now = () => 1_800_000_000_000 }) {
  return {
    registry: { listMachines: () => ({ machines: machineRow ? [machineRow] : [] }) },
    now,
    create: remoteMachineCreate,
    localSession: () => false,
    ...(proxy ? { proxy } : {}),
  };
}

/** A res that records both shapes the two seams write: raw box bytes (writeHead/end) + json. */
function recordingRes() {
  return {
    status: 0, statusCode: 0, body: undefined, text: '', headersSent: false,
    writeHead(status) { this.status = status; this.statusCode = status; this.headersSent = true; },
    end(body) { this.text = String(body == null ? '' : body); },
  };
}

/** A req as the http layer hands it to the route: method, url (query included) and a body stream. */
function hubReq(method, url, body = '') {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  req.push = () => {};
  if (body) req.write = () => {};
  // The catalog's reader attaches 'data'/'end' — deliver the bytes on the next tick, after the
  // listeners exist (a real socket never delivers before the handler subscribes).
  setTimeout(() => {
    if (body) req.emit('data', Buffer.from(body));
    req.emit('end');
  }, 0);
  return req;
}

test('each of the four lead-model kinds is forwarded to the BOX, and a LOCAL id never forwards', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();

  const BOX = 'lead-model-box';
  const MIRROR = 'mirror-session-0001';
  const machineRow = {
    instanceId: BOX, displayName: 'Box', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable',
  };
  const calls = [];
  // The box's own answers: the picker parses them exactly as it parses the hub's, so a refusal the
  // box makes (409 lead_switch_unsupported, its own catalog) must cross unchanged.
  const BOX_ANSWER = { ok: true, status: 409, contentType: 'application/json', text: JSON.stringify({ ok: false, code: 'lead_switch_unsupported', reason: 'shell' }) };
  const proxy = { forwardMachineHttp: async (args) => { calls.push(args); return { ...BOX_ANSWER }; } };

  remoteMachineCreate.recordMirrorSession(MIRROR, { instanceId: BOX, displayName: 'Box' });
  const deps = catalogForwardDeps({ machineRow, proxy });
  const switchBody = JSON.stringify({ model_id: 'claude-sonnet-5-2', scope: 'session' });

  const cases = [
    ['options', 'GET', `/api/sessions/${MIRROR}/lead-model/options`, ''],
    ['switch', 'POST', `/api/sessions/${MIRROR}/lead-model`, switchBody],
    ['request', 'GET', `/api/sessions/${MIRROR}/lead-model/request`, ''],
    ['request-cancel', 'DELETE', `/api/sessions/${MIRROR}/lead-model/request`, ''],
  ];
  for (const [kind, method, pathname, body] of cases) {
    calls.length = 0;
    const res = recordingRes();
    const handled = await catalog.forwardLeadModelRequest(hubReq(method, `${pathname}?v=7`, body), res, MIRROR, kind, deps);
    assert.equal(handled, true, `${kind}: the box answers, the hub does not run its local handler`);
    assert.equal(calls.length, 1, `${kind}: exactly one dial`);
    const call = calls[0];
    assert.equal(call.method, method, `${kind}: the box's own verb`);
    assert.equal(call.pathname, `/api/sessions/${MIRROR}/lead-model${kind === 'switch' ? '' : kind === 'options' ? '/options' : '/request'}`,
      `${kind}: the box's own path`);
    assert.equal(call.machine.instanceId, BOX, `${kind}: sent to the machine that owns the session`);
    assert.equal(call.search, '?v=7', `${kind}: the query string crosses unchanged`);
    assert.equal(call.body, kind === 'switch' ? switchBody : '', `${kind}: only the switch carries a body (as-is)`);
    assert.equal(res.status, 409, `${kind}: the box's own status crosses`);
    assert.deepEqual(JSON.parse(res.text), JSON.parse(BOX_ANSWER.text), `${kind}: and its body verbatim`);
  }

  // A LOCAL id: the mirror lookup misses, nothing is dialled, and the caller falls through to the
  // existing hub handler — which is what makes the local path byte-identical.
  calls.length = 0;
  const localRes = recordingRes();
  const localHandled = await catalog.forwardLeadModelRequest(hubReq('GET', '/api/sessions/hub-local-1/lead-model/options'), localRes, 'hub-local-1', 'options', deps);
  assert.equal(localHandled, false, 'a local session id never forwards');
  assert.deepEqual(calls, [], 'and never dials a box');
  assert.equal(localRes.headersSent, false, 'nothing was written for a local id');
  // An id THIS instance holds in its own sessions Map is local even when a box lists it (the
  // relay-hijack rule the mirror lookup enforces first).
  const sessionRes = recordingRes();
  const heldLocally = await catalog.forwardLeadModelRequest(
    hubReq('GET', `/api/sessions/${MIRROR}/lead-model/options`), sessionRes, MIRROR, 'options',
    { ...deps, localSession: (id) => id === MIRROR },
  );
  assert.equal(heldLocally, false, 'a live local session wins over the box that lists the same id');
  assert.deepEqual(calls, [], 'still nothing dialled');

  // A kind the picker never sends is not a forward at all.
  assert.equal(await catalog.forwardLeadModelRequest(hubReq('GET', '/x'), recordingRes(), MIRROR, 'nope', deps), false);

  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// the Delegate pane's ladder read of a session the BOX owns
// ---------------------------------------------------------------------------------------------
//
// The pane reads GET /api/models/delegate-prefs?ctm_session_id=<id>&agent=<a> through the hub's
// Memda bridge, which answers from the HUB's ladder (session pick > default > vendor) even when the
// session lives on a box. `catalog.forwardDelegatePrefsRequest` is the sibling of the
// lead-model forwards: a MIRROR id is answered by the box that owns it — the box holds the session,
// so it holds the pick — and its status/body come back VERBATIM.
test('the delegate-prefs read of a MIRROR session is forwarded to the BOX, and a LOCAL id never forwards', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();

  const BOX = 'delegate-prefs-box';
  const MIRROR = 'mirror-session-0001';
  const machineRow = {
    instanceId: BOX, displayName: 'Box', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable',
  };
  const calls = [];
  // The box answers with its OWN ladder; the pane parses it exactly as it parses the hub's.
  const BOX_ANSWER = {
    ok: true, status: 200, contentType: 'application/json',
    text: JSON.stringify({ effective: { lane: 'routed', model: 'glm-5-3', route_id: 'r-example', source: 'default' }, ladder: [{ rung: 'default', value: 'glm-5-3' }] }),
  };
  let boxAnswer = { ...BOX_ANSWER };
  const proxy = { forwardMachineHttp: async (args) => { calls.push(args); return { ...boxAnswer }; } };

  remoteMachineCreate.recordMirrorSession(MIRROR, { instanceId: BOX, displayName: 'Box' });
  const deps = catalogForwardDeps({ machineRow, proxy });

  // one GET to the box, on the box's own path, with the query the pane sent MINUS the hub's
  // own routing/credential params (`token`, `machine`) — the box must never be handed the hub token.
  const res = recordingRes();
  const handled = await catalog.forwardDelegatePrefsRequest(
    hubReq('GET', `/api/models/delegate-prefs?ctm_session_id=${MIRROR}&agent=claude&token=HUB&machine=elsewhere`),
    res, MIRROR, deps,
  );
  assert.equal(handled, true, 'the box answers, the hub does not run its local handler');
  assert.equal(calls.length, 1, 'exactly one dial');
  assert.equal(calls[0].method, 'GET', 'the box\'s own verb');
  assert.equal(calls[0].pathname, '/api/models/delegate-prefs', 'the box\'s own path');
  assert.equal(calls[0].machine.instanceId, BOX, 'sent to the machine that owns the session');
  assert.equal(calls[0].search, `?ctm_session_id=${MIRROR}&agent=claude`, 'token/machine stripped, the rest unchanged');
  assert.doesNotMatch(calls[0].search, /token/, 'the hub token never crosses to the box');
  assert.doesNotMatch(calls[0].search, /machine=/, 'the hub routing param never crosses either');
  assert.equal(calls[0].body, '', 'a GET carries no body');
  assert.equal(res.status, 200, 'the box\'s own status crosses');
  assert.deepEqual(JSON.parse(res.text), JSON.parse(BOX_ANSWER.text), 'and its body verbatim');

  // A refusal the BOX itself makes crosses unchanged (its own 404, not the hub's).
  calls.length = 0;
  boxAnswer = { ok: true, status: 404, contentType: 'application/json', text: JSON.stringify({ ok: false, code: 'session_not_found' }) };
  const notFound = recordingRes();
  const notFoundHandled = await catalog.forwardDelegatePrefsRequest(
    hubReq('GET', `/api/models/delegate-prefs?ctm_session_id=${MIRROR}&agent=claude`), notFound, MIRROR, deps);
  assert.equal(notFoundHandled, true, 'the box answered, even with a refusal');
  assert.equal(notFound.status, 404, 'the box\'s 404 crosses verbatim');
  assert.deepEqual(JSON.parse(notFound.text), { ok: false, code: 'session_not_found' });
  boxAnswer = { ...BOX_ANSWER };

  // a LOCAL id is not a forward at all — nothing is dialled, nothing is written.
  calls.length = 0;
  const localRes = recordingRes();
  const localHandled = await catalog.forwardDelegatePrefsRequest(
    hubReq('GET', '/api/models/delegate-prefs?ctm_session_id=hub-local-1&agent=claude'), localRes, 'hub-local-1', deps);
  assert.equal(localHandled, false, 'a local session id never forwards');
  assert.deepEqual(calls, [], 'and never dials a box');
  assert.equal(localRes.headersSent, false, 'nothing was written for a local id');

  // An id THIS instance holds in its own sessions Map is local even when a box lists it.
  calls.length = 0;
  const heldRes = recordingRes();
  const heldLocally = await catalog.forwardDelegatePrefsRequest(
    hubReq('GET', `/api/models/delegate-prefs?ctm_session_id=${MIRROR}&agent=claude`), heldRes, MIRROR,
    { ...deps, localSession: (id) => id === MIRROR },
  );
  assert.equal(heldLocally, false, 'a live local session wins over the box that lists the same id');
  assert.deepEqual(calls, [], 'still nothing dialled');

  // a box that is registered but down (or has no usable URL) is the shared 503
  // machine_unreachable — the pane's existing "unavailable" state — never a local 404.
  for (const [label, row] of [
    ['the box is unreachable', { ...machineRow, health: 'unreachable' }],
    ['the box row has no url', { ...machineRow, url: '' }],
  ]) {
    // `machineRows` snapshots the registry for a TTL keyed to `now()` (fixed here at 1_800_000_000_000)
    // and to the registry revision (null in this harness), so the reachable row read above would sit
    // in `_registryCache` and hide the degraded row. Reset the catalog + re-record the mirror exactly
    // as the sibling does, so each row is really the one under test.
    remoteMachineCreate._resetMirrorSessionsForTests();
    catalog._resetForTests();
    remoteMachineCreate.recordMirrorSession(MIRROR, { instanceId: BOX, displayName: 'Box' });
    calls.length = 0;
    const downRes = recordingRes();
    const downHandled = await catalog.forwardDelegatePrefsRequest(
      hubReq('GET', `/api/models/delegate-prefs?ctm_session_id=${MIRROR}&agent=claude`), downRes, MIRROR,
      catalogForwardDeps({ machineRow: row, proxy }),
    );
    assert.equal(downHandled, true, `${label}: refused here, never handed to the local handler`);
    assert.equal(downRes.status, 503, `${label}: a 503, not the local 404`);
    const body = JSON.parse(downRes.text);
    assert.equal(body.code, 'machine_unreachable', `${label}: ${downRes.text}`);
    assert.equal(body.machine, BOX, `${label}: the refusal names the machine`);
    assert.equal(body.machineName, 'Box', `${label}: and its display name`);
    assert.deepEqual(calls, [], `${label}: no dial is made`);
  }

  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// the delegate-prefs WRITES of a session the BOX owns are stored on the BOX
// ---------------------------------------------------------------------------------------------
//
// The pane's writes (PUT /api/models/delegate-prefs, DELETE /api/models/delegate-prefs/<scope>) went
// straight to the HUB's Memda even for a box-owned session, so a pick saved for a Box A session was
// stored where the box never reads it (a pick could silently fall back to the vendor default).
// `catalog.forwardDelegatePrefsRequest` now takes the write over the same peer leg as the
// read: the box's own status/body come back VERBATIM, the request's own path and body cross as-is.
test('the delegate-prefs WRITE of a MIRROR session is forwarded to the BOX, and a LOCAL id / unsupported verb / oversized body never dials', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();

  const BOX = 'delegate-prefs-box';
  const MIRROR = 'mirror-session-0001';
  const machineRow = {
    instanceId: BOX, displayName: 'Box', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable',
  };
  const calls = [];
  const BOX_ANSWER = {
    ok: true, status: 200, contentType: 'application/json',
    text: JSON.stringify({ ok: true, row: { scope: 'session:x', model_id: 'glm-5-3' } }),
  };
  let boxAnswer = { ...BOX_ANSWER };
  const proxy = { forwardMachineHttp: async (args) => { calls.push(args); return { ...boxAnswer }; } };

  remoteMachineCreate.recordMirrorSession(MIRROR, { instanceId: BOX, displayName: 'Box' });
  const deps = catalogForwardDeps({ machineRow, proxy });

  // one PUT to the box, on the request's OWN path, with the caller's body byte-identical and
  // the query the pane sent MINUS the hub's own routing/credential params (`token`, `machine`).
  calls.length = 0;
  const putBody = JSON.stringify({ agent: 'claude', model_id: 'glm-5-3', scope: 'session' });
  const putRes = recordingRes();
  const putHandled = await catalog.forwardDelegatePrefsRequest(
    hubReq('PUT', `/api/models/delegate-prefs?ctm_session_id=${MIRROR}&token=HUB&machine=elsewhere`, putBody),
    putRes, MIRROR, deps,
  );
  assert.equal(putHandled, true, 'the box answers, the hub does not run its local handler');
  assert.equal(calls.length, 1, 'exactly one dial');
  assert.equal(calls[0].method, 'PUT', 'the box\'s own verb');
  assert.equal(calls[0].pathname, '/api/models/delegate-prefs', 'the box\'s own path');
  assert.equal(calls[0].machine.instanceId, BOX, 'sent to the machine that owns the session');
  assert.equal(calls[0].search, `?ctm_session_id=${MIRROR}`, 'token/machine stripped, the rest unchanged');
  assert.doesNotMatch(calls[0].search, /token/, 'the hub token never crosses to the box');
  assert.doesNotMatch(calls[0].search, /machine=/, 'the hub routing param never crosses either');
  assert.equal(calls[0].body, putBody, 'the caller\'s body crosses byte-identical');
  assert.equal(putRes.status, 200, 'the box\'s own status crosses');
  assert.deepEqual(JSON.parse(putRes.text), JSON.parse(BOX_ANSWER.text), 'and its body verbatim');

  // a scope DELETE keeps the request's OWN encoded path (do not decode/re-encode) and carries
  // no body.
  calls.length = 0;
  const delRes = recordingRes();
  const delHandled = await catalog.forwardDelegatePrefsRequest(
    hubReq('DELETE', `/api/models/delegate-prefs/session%3A${MIRROR}?ctm_session_id=${MIRROR}`),
    delRes, MIRROR, deps,
  );
  assert.equal(delHandled, true, 'the box answers the scope DELETE too');
  assert.equal(calls.length, 1, 'exactly one dial');
  assert.equal(calls[0].method, 'DELETE', 'the box\'s own verb');
  assert.equal(calls[0].pathname, `/api/models/delegate-prefs/session%3A${MIRROR}`, 'the encoding is preserved, never decoded');
  assert.equal(calls[0].search, `?ctm_session_id=${MIRROR}`, 'the same query-minus-protocol-params');
  assert.equal(calls[0].body, '', 'a DELETE carries no body');

  // A refusal the BOX itself makes crosses unchanged (its own 404, not the hub's).
  calls.length = 0;
  boxAnswer = { ok: true, status: 404, contentType: 'application/json', text: JSON.stringify({ ok: false, code: 'session_not_found' }) };
  const notFound = recordingRes();
  const notFoundHandled = await catalog.forwardDelegatePrefsRequest(
    hubReq('PUT', `/api/models/delegate-prefs?ctm_session_id=${MIRROR}`, '{}'), notFound, MIRROR, deps);
  assert.equal(notFoundHandled, true, 'the box answered, even with a refusal');
  assert.equal(notFound.status, 404, 'the box\'s 404 crosses verbatim');
  assert.deepEqual(JSON.parse(notFound.text), { ok: false, code: 'session_not_found' });
  boxAnswer = { ...BOX_ANSWER };

  // a LOCAL id and a MISSING id are not forwards at all — nothing dialled, nothing written.
  for (const [label, id, url] of [
    ['a local id', 'hub-local-1', '/api/models/delegate-prefs?ctm_session_id=hub-local-1'],
    ['a missing id', '', '/api/models/delegate-prefs'],
  ]) {
    calls.length = 0;
    const res = recordingRes();
    const handled = await catalog.forwardDelegatePrefsRequest(hubReq('PUT', url, '{}'), res, id, deps);
    assert.equal(handled, false, `${label} never forwards`);
    assert.deepEqual(calls, [], `${label}: no dial is made`);
    assert.equal(res.headersSent, false, `${label}: nothing was written`);
  }
  // …and an unsupported verb (the pane never POSTs) is not a forward either.
  calls.length = 0;
  const postRes = recordingRes();
  const postHandled = await catalog.forwardDelegatePrefsRequest(
    hubReq('POST', `/api/models/delegate-prefs?ctm_session_id=${MIRROR}`, '{}'), postRes, MIRROR, deps);
  assert.equal(postHandled, false, 'a POST is not a delegate-prefs forward');
  assert.deepEqual(calls, [], 'no dial is made');
  assert.equal(postRes.headersSent, false, 'nothing was written');

  // a PUT body over the 4 KiB bound is refused here, exactly as the local handler would —
  // 413 invalid_request, and nothing is dialled.
  calls.length = 0;
  const bigRes = recordingRes();
  const bigHandled = await catalog.forwardDelegatePrefsRequest(
    hubReq('PUT', `/api/models/delegate-prefs?ctm_session_id=${MIRROR}`, 'x'.repeat(4 * 1024 + 1)), bigRes, MIRROR, deps);
  assert.equal(bigHandled, true, 'an oversized body is answered here, never proxied locally');
  assert.equal(bigRes.status, 413, `an oversized body is 413: ${bigRes.status} ${bigRes.text}`);
  assert.equal(JSON.parse(bigRes.text).code, 'invalid_request', bigRes.text);
  assert.deepEqual(calls, [], 'no dial is made for a body the hub itself would refuse');

  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();
});

test('an unreachable or unknown box is a 503 machine_unreachable, never a local 404', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  const BOX = 'down-lead-model-box';
  const MIRROR = 'down-mirror-session-0001';
  const calls = [];
  const proxy = { forwardMachineHttp: async (args) => { calls.push(args); return { ok: true, status: 200, text: '{}' }; } };
  const base = {
    instanceId: BOX, displayName: 'Down Box', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable',
  };

  const refusals = [
    ['the box is registered but down', { ...base, health: 'unreachable' }, 'Down Box'],
    // A row with no usable URL is the same refusal ("is not available"), named from the mirror row's
    // own registration, and still never a local act.
    ['the box row has no url', { ...base, url: '' }, 'Down Box'],
  ];
  for (const [label, machineRow, machineName] of refusals) {
    for (const kind of ['options', 'switch', 'request', 'request-cancel']) {
      remoteMachineCreate._resetMirrorSessionsForTests();
      catalog._resetForTests();
      remoteMachineCreate.recordMirrorSession(MIRROR, { instanceId: BOX, displayName: 'Down Box' });
      calls.length = 0;
      const res = recordingRes();
      const handled = await catalog.forwardLeadModelRequest(
        hubReq(kind === 'switch' ? 'POST' : 'GET', `/api/sessions/${MIRROR}/lead-model/x`, kind === 'switch' ? '{}' : ''),
        res, MIRROR, kind, catalogForwardDeps({ machineRow, proxy }),
      );
      assert.equal(handled, true, `${label} / ${kind}: refused here, never handed to the local handler`);
      assert.equal(res.status, 503, `${label} / ${kind}: a 503, not the local 404 session_not_found`);
      const body = JSON.parse(res.text);
      assert.equal(body.code, 'machine_unreachable', `${label} / ${kind}: ${res.text}`);
      assert.equal(body.machine, BOX, `${label} / ${kind}: the refusal names the machine`);
      assert.equal(body.machineName, machineName, `${label} / ${kind}: and its display name`);
      assert.deepEqual(calls, [], `${label} / ${kind}: no dial is made`);
      assert.notEqual(body.code, 'session_not_found', `${label} / ${kind}: never the hub-local 404`);
    }
  }

  // The proxy peer itself missing (a hub booted without the proxy wired) is the same refusal, and
  // still not a local act on a session this hub does not have.
  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();
  remoteMachineCreate.recordMirrorSession(MIRROR, { instanceId: BOX, displayName: 'Down Box' });
  const res = recordingRes();
  const handled = await catalog.forwardLeadModelRequest(hubReq('GET', '/x'), res, MIRROR, 'options', catalogForwardDeps({ machineRow: base }));
  assert.equal(handled, true, 'a missing proxy peer still answers here');
  assert.equal(res.status, 503);
  assert.equal(JSON.parse(res.text).code, 'machine_unreachable');
  assert.match(JSON.parse(res.text).error, /could not be reached/);

  // An owner NO machine row claims is not a refusal here: the SAME mirror lookup the lifecycle
  // forwarder uses misses (an unregistered owner never claims an id), so the caller keeps
  // today's local path — the two forwarders must not disagree about who owns a session.
  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();
  remoteMachineCreate.recordMirrorSession(MIRROR, { instanceId: BOX, displayName: 'Down Box' });
  const unregistered = recordingRes();
  assert.equal(
    await catalog.forwardLeadModelRequest(hubReq('GET', '/x'), unregistered, MIRROR, 'options', catalogForwardDeps({ machineRow: null, proxy })),
    false,
    'an unregistered owner keeps the byte-identical local path',
  );
  assert.equal(unregistered.headersSent, false, 'nothing was written for it');

  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();
});

test('the hub\'s own lead-model routes answer a MIRROR id from the box and a LOCAL id locally', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  const sessionsApi = require('../lib/api/sessions');
  const { dispatchApi } = require('../lib/api-router');
  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();

  const BOX = 'route-box';
  const MIRROR = 'route-mirror-0001';
  const machineRow = {
    instanceId: BOX, displayName: 'Route Box', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable',
  };
  const dials = [];
  catalog.configure(catalogForwardDeps({
    machineRow,
    proxy: { forwardMachineHttp: async (args) => { dials.push(args); return { ok: true, status: 200, text: JSON.stringify({ ok: true, agent: 'claude', rows: [{ value: 'box-a-sonnet', label: 'Box A Sonnet' }] }) }; } },
  }));
  // The local half: the HUB's own lead-model service. If a mirror id reached it, this stub is what
  // answered — so the assertions below can tell the two paths apart.
  const served = [];
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    leadModelSwitch: {
      options: async (id) => { served.push(id); return { status: 200, body: { ok: true, agent: 'claude', rows: [{ value: 'hub-sonnet', label: 'Hub Sonnet' }] } }; },
      get: (id) => { served.push(id); return null; },
      cancel: (id) => { served.push(id); return { ok: true, request: null }; },
      request: async (id) => { served.push(id); return { ok: true, request: null }; },
    },
  });
  // The api-router is a module singleton and this file boots its server in a CHILD process, so this
  // is the only registration in this process (a second one throws "duplicate exact route").
  sessionsApi.register();

  remoteMachineCreate.recordMirrorSession(MIRROR, { instanceId: BOX, displayName: 'Route Box' });
  dials.length = 0;
  const mirrorRes = recordingRes();
  const matched = await dispatchApi(hubReq('GET', `/api/sessions/${MIRROR}/lead-model/options`), mirrorRes, new URL(`http://hub.example/api/sessions/${MIRROR}/lead-model/options`));
  assert.equal(matched, true, 'the route is registered');
  assert.equal(dials.length, 1, 'the mirror id is dialled to the box');
  assert.equal(dials[0].pathname, `/api/sessions/${MIRROR}/lead-model/options`);
  assert.equal(mirrorRes.status, 200);
  assert.deepEqual(mirrorRes.body, undefined, 'the box\'s bytes are written raw, not through sendJsonResponse');
  assert.deepEqual(JSON.parse(mirrorRes.text).rows[0].value, 'box-a-sonnet', 'the picker sees the BOX\'s catalog');
  assert.deepEqual(served, [], 'the hub\'s own service was never asked about the mirror id');

  dials.length = 0;
  served.length = 0;
  const localRes = recordingRes();
  await dispatchApi(hubReq('GET', '/api/sessions/hub-local-9/lead-model/options'), localRes, new URL('http://hub.example/api/sessions/hub-local-9/lead-model/options'));
  assert.deepEqual(dials, [], 'a local id never dials a box');
  assert.deepEqual(served, ['hub-local-9'], 'it runs the existing hub handler');
  assert.equal(localRes.statusCode, 200);
  assert.equal(localRes.body.rows[0].value, 'hub-sonnet', 'and the local answer is the hub\'s own');

  remoteMachineCreate._resetMirrorSessionsForTests();
  catalog._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// The mirror map after a relayed kill
// ---------------------------------------------------------------------------------------------
//
// Every forwarded create records an in-memory mirror registration
// (lib/remote-machine-create.js `recordMirrorSession`). A relayed kill drops it
// (lib/remote-machine-link.js `forward` -> `forgetMirrorSession`), so 50 created-and-killed box
// sessions leave nothing behind in the map; the catalog keeps routing the exited row.

test('a relayed kill drops the killed session from the hub mirror map', () => {
  const link = require('../lib/remote-machine-link');
  link._resetForTests();
  remoteMachineCreate._resetMirrorSessionsForTests();
  FakeBoxSocket.reset();

  const BOX = 'module-retention-box';
  const machineRow = Object.freeze({
    instanceId: BOX, displayName: 'Retention Box', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable',
  });
  const deps = {
    env: { CTM_INSTANCE_TAG: HUB_TAG },
    now: () => Date.now(),
    random: () => 0.5,
    WebSocket: FakeBoxSocket,
    authHeaders: () => ({ Authorization: 'Bearer test-peer-token', 'X-CTM-Sync-Peer': HUB_TAG }),
    machineRow: (id) => (id === BOX ? machineRow : null),
    mirrorFor: (id) => remoteMachineCreate.getLocalMirrorSession(id),
    onLinkReady: () => {}, onSessionList: () => {}, onRelayedKill: () => {},
    log: { warn() {} },
    setTimeoutFn: () => 0, clearTimeoutFn: () => {}, setIntervalFn: () => 0, clearIntervalFn: () => {},
  };

  const CYCLES = 50;
  for (let i = 0; i < CYCLES; i += 1) {
    const sessionId = `module-retention-${String(i).padStart(4, '0')}`;
    remoteMachineCreate.recordMirrorSession(sessionId, { instanceId: BOX, displayName: 'Retention Box' });
    const { ctx } = fakeCtx();
    assert.equal(link.interceptRelay(ctx, { type: 'attach', id: sessionId }, deps), true,
      `cycle ${i}: the attach is relayed (the id is a mirror)`);
    const box = FakeBoxSocket.instances[0];
    if (i === 0) {
      box.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'test' } })));
    }
    assert.equal(link.interceptRelay(ctx, { type: 'kill', id: sessionId }, deps), true,
      `cycle ${i}: the kill is relayed`);
    assert.deepEqual(box.sent[box.sent.length - 1], { type: 'kill', id: sessionId },
      `cycle ${i}: the box received the kill verbatim`);
    assert.equal(remoteMachineCreate.getLocalMirrorSession(sessionId), null,
      `cycle ${i}: the killed session left the hub mirror map`);
    link.interceptRelay(ctx, { type: 'detach', id: sessionId }, deps);
  }

  const left = remoteMachineCreate.listMirrorSessions().map((entry) => entry.sessionId);
  link._resetForTests();
  remoteMachineCreate._resetMirrorSessionsForTests();
  FakeBoxSocket.reset();
  assert.deepEqual(left, [], `${CYCLES} relayed create/kill cycles leave no mirror registration behind`);
});

// ---------------------------------------------------------------------------------------------
// SHAPE B (forwarded-marker / relay leg), live
// ---------------------------------------------------------------------------------------------
//
// Behind a relay or tunnel every request carries forwarding markers, so the box stops treating the
// caller as loopback (packages/shared/request-provenance.js) and its /api/sync/manifest (scope `sync`,
// lib/auth-rules.js) demands a bearer. The identity probe therefore sends the hub's peer
// credential (lib/machine-registry.js `_probeManifest`, headers injected by lib/api/machines.js
// and lib/hosted-sync-worker.js); without it this registration answered
// 502 {"error":"machine_unreachable","detail":"http_401"} and the relay leg could never pin a box.
test('register the box through a marker-adding forwarder and run the same round trip', async (t) => {
  await ensureRelayPair();
  const pin = pair.relayPin;
  assert.ok(pin, 'the relay-leg registration was attempted during boot');
  t.diagnostic(`relay-leg POST /api/machines through the marker forwarder: ${pin.status} ${pin.text.slice(0, 300)}`);
  // The forwarder really crossed (the hub dialled it and got the box's answer through the hop):
  const manifestPaths = pair.relayProxy.stats.httpPaths.filter((p) => p === 'GET /api/sync/manifest').length;
  assert.ok(manifestPaths >= 1,
    `the registration probe crossed the marker forwarder: ${JSON.stringify(pair.relayProxy.stats.httpPaths)}`);
  assert.equal(pin.status, 200,
    'the pin works on every transport shape the relay supports ("same hub code path" for'
    + ' the away relay leg), so the probe carries the peer credential behind forwarding markers'
    + ` — ${pin.status} ${pin.text.slice(0, 300)}`);
  assert.equal(pin.body.machine.instanceId, pair.relayId, 'the pin is the box manifest id');

  // The same round trip on the forwarded-marker leg.
  const ws = await openHubSocket(t);
  const result = await roundTripSession(ws, {
    machineId: pair.relayId, machineName: 'Relay Box', tag: 'relay',
    boxDir: pair.relayDir, boxWsUrl: `ws://127.0.0.1:${pair.relayBox.port}`,
  });
  t.diagnostic(`FORWARDED-MARKER leg CONFIRMED: ${result.sessionId} on ${pair.relayId}`
    + ` (echo, park=${JSON.stringify(result.park.action)}, kill).`);
});

// ---------------------------------------------------------------------------------------------
// the IMAGE-DRAFT family routed by session OWNERSHIP, against real CTMs.
// ---------------------------------------------------------------------------------------------
//
// Before the whole family (`POST|GET /api/sessions/:id/image-drafts*`) reached the hub's own
// draft handler for every id. For a MIRROR session that handler can never succeed — the hub holds
// no session for the id, so lib/terminal-draft-owner.js answers 503 CTM_OWNERSHIP_UNAVAILABLE,
// which public/js/ctm-uploader.js retries forever (it treats 503 as retryable). The dispatch line
// in api-prompts.js now asks lib/remote-session-forward.js FIRST, so:
//
//   a LOCAL id takes the byte-identical existing path and NO machine is dialled
//   a MIRROR id is answered by the BOX — the draft row + file live in the BOX's data dir
//          and the hub's data dir holds nothing for it;
//   a hub browser viewing the mirror session receives the box's `terminal-image-draft-state`
//          for the attachment (the relay fans the box's own broadcast out);
//   `GET …/image-drafts/<att>/content` through the hub returns the BOX's bytes (sha256)
//   with the box down the hub answers 503 `machine_unreachable` naming the machine — never
//          the CTM_OWNERSHIP_UNAVAILABLE an earlier path produced.
//
// The box here is a THIRD real CTM (the main `box` above is deliberately stopped by the
// case), registered through the real `POST /api/machines` pin and sharing the peer token map, so
// the forward really crosses an authenticated HTTP hop.

// A real 96-byte 4x4 PNG. The box validates the PNG magic AND the IHDR dimensions
// (lib/image-file-validation.js validateImageFile), so a random byte string never becomes a draft
// and would prove nothing about the forward.
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAJ0lEQVR4nAXBgQAAAADCsIMFFlgQx2oDDBaHEBMbF6Gmtq7CzOzcPBfyF8E4xU6ZAAAAAElFTkSuQmCC';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * A raw-binary HTTP call: the image-draft lanes carry image bytes, so the JSON helper above cannot
 * speak to them. Returns the status, the response headers (lower-cased) and the raw body bytes.
 */
function binaryApi(server, method, pathname, buffer, contentType = 'image/png') {
  const payload = buffer || null;
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, {
      method,
      agent: false,
      headers: payload ? { 'Content-Type': contentType, 'Content-Length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }));
    });
    req.on('error', (error) => reject(new Error(`${method} ${pathname} on ${server.url}: `
      + `${error.code || '?'}: ${error.message}\nserver log tail:\n${server.getLog ? server.getLog().slice(-2000) : ''}`, { cause: error })));
    req.end(payload || undefined);
  });
}

/** Every file the media store wrote for one attachment (`<attachmentId>-r<revision><ext>`). */
function draftFilesIn(dataDir, attachmentId) {
  const dir = path.join(dataDir, 'terminal-drafts');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.startsWith(`${attachmentId}`));
}

function parseJson(buffer) {
  try { return JSON.parse(buffer.toString('utf8')); } catch { return null; }
}

// The box: a THIRD real CTM, so the box-down case can stop it without touching
// the pair the later cases above rely on.
const img = { ready: null, box: null, dir: null, id: null };

function ensureImageBox() {
  if (img.ready) return img.ready;
  img.ready = (async () => {
    img.dir = path.join(tmpRoot, 'image-box');
    fs.mkdirSync(img.dir, { recursive: true });
    img.box = await startServer({ dataDir: img.dir, env: hostEnv('ctm-imgbox'), readyTimeoutMs: HANG_GUARD_MS });
    img.id = await readInstanceId(img.box);
    assert.notEqual(img.id, hubInstanceId, 'the box is a distinct machine');

    // The manifest probe IS the identity pin, so the registry row carries the box's own id.
    const pin = await api(hub, 'POST', '/api/machines', { url: img.box.url, displayName: 'Image Box' });
    assert.equal(pin.status, 200, `POST /api/machines for the box: ${pin.status} ${pin.text.slice(0, 300)}`);
    assert.equal(pin.body.machine.instanceId, img.id, 'the pin is the box manifest id');
    assert.equal(pin.body.machine.health, 'reachable');
    return img;
  })();
  return img.ready;
}

/** Create a session on the box through the hub (a MIRROR id on the hub) and upload one PNG. */
async function mirrorDraftSession(t, sessionId, label) {
  const box3 = await ensureImageBox();
  const ws = await openHubSocket(t);
  const created = awaitFrame(
    ws,
    (m) => (m.type === 'created' && m.id === sessionId) || m.type === 'error',
    HANG_GUARD_MS,
    `the box session ${sessionId}`,
  );
  ws.send(JSON.stringify(createSessionFrame(box3.id, { id: sessionId, label })));
  const frame = await created;
  assert.equal(frame.type, 'created',
    `the mirror session must exist on the box: ${JSON.stringify(frame)}`
    + `\nbox log tail:\n${box3.box.getLog().slice(-1500)}`);

  const query = `?provider=claude&ordinal=1&request_id=${encodeURIComponent(`img:${sessionId}`)}&filename=a.png&mode=token`;
  const res = await binaryApi(hub, 'POST',
    `/api/sessions/${encodeURIComponent(sessionId)}/image-drafts${query}`, PNG_BYTES);
  return { box3, ws, frame, res };
}

test('a LOCAL session\'s image-draft POST is created on the HUB exactly as before and never dials a machine', async (t) => {
  const sessionId = 'local-draft-session-0000-000001';
  const ws = await openHubSocket(t);
  const created = awaitFrame(ws, (m) => (m.type === 'created' && m.id === sessionId) || m.type === 'error',
    HANG_GUARD_MS, 'the hub-local session for the local draft');
  ws.send(JSON.stringify({ ...liveCreateFrame({ id: sessionId, label: 'local draft' }), machine: hubInstanceId }));
  const frame = await created;
  assert.equal(frame.type, 'created', `a hub-local session must exist first: ${JSON.stringify(frame)}`);

  const res = await binaryApi(hub, 'POST',
    `/api/sessions/${encodeURIComponent(sessionId)}/image-drafts?provider=claude&ordinal=1&request_id=local-r1&filename=a.png&mode=token`,
    PNG_BYTES);
  assert.equal(res.status, 201,
    `the hub's own draft handler still answers a local session: ${res.status} ${res.buffer.toString('utf8').slice(0, 300)}`);
  const body = parseJson(res.buffer);
  assert.ok(body && body.attachmentId, `the local path returns the hub's own draft record: ${res.buffer.toString('utf8').slice(0, 300)}`);
  assert.equal(body.sessionId, sessionId);
  assert.notEqual(body.ownerHostId, img.id, 'the hub owns the draft — nothing was forwarded to a machine');

  // The draft FILE is on the hub, where the local handler wrote it...
  const hubFiles = draftFilesIn(hubDir, body.attachmentId);
  assert.equal(hubFiles.length, 1,
    `the local draft file must exist under the HUB data dir terminal-drafts: ${JSON.stringify(hubFiles)}`);

  // ...and the box never saw the request at all (its own log names every request it serves).
  const box3 = await ensureImageBox();
  assert.equal(box3.box.getLog().includes(sessionId), false,
    'a local session id must never reach a machine — the forwarder is not even consulted');
  t.diagnostic(`local path CONFIRMED: ${sessionId} -> ${res.status} attachment=${body.attachmentId}`
    + ` owner=${body.ownerHostId} (draft on ${path.basename(hubDir)})`);
});

test('a MIRROR session\'s image-draft POST is answered by the BOX — the draft lives in the BOX data dir, never the hub\'s', async (t) => {
  const sessionId = 'mirror-draft-session-0000-0001';
  const { box3, res } = await mirrorDraftSession(t, sessionId, 'mirror draft');

  assert.equal(res.status, 201,
    `the box must answer the forwarded create: ${res.status} ${res.buffer.toString('utf8').slice(0, 400)}`
    + `\nbox log tail:\n${box3.box.getLog().slice(-2000)}`);
  const body = parseJson(res.buffer);
  assert.ok(body && body.attachmentId, `the box's own draft record carries the attachment id: ${res.buffer.toString('utf8').slice(0, 300)}`);
  assert.equal(body.sessionId, sessionId, 'the box owns the draft for the mirror id');
  assert.equal(body.ownerHostId, box3.id, 'the BOX is the draft owner (the bytes land on the PTY host)');
  assert.equal(body.state, 'ready');

  // box half: the draft FILE is under the BOX data dir's terminal-drafts.
  const boxFiles = draftFilesIn(box3.dir, body.attachmentId);
  assert.equal(boxFiles.length, 1,
    `the draft file must exist under the BOX data dir terminal-drafts: ${JSON.stringify(boxFiles)}`);
  assert.equal(sha256Hex(fs.readFileSync(path.join(box3.dir, 'terminal-drafts', boxFiles[0]))), sha256Hex(PNG_BYTES),
    'the box stored the uploaded bytes verbatim');

  // hub half: nothing was created here for that session or that attachment.
  assert.deepEqual(draftFilesIn(hubDir, body.attachmentId), [],
    'the hub must not write a draft for a session it does not own');
  assert.equal(readSessionRow(hubDir, sessionId), null, 'and the forwarded create made no hub-local session row');
  t.diagnostic(`forwarded create CONFIRMED: ${sessionId} -> ${res.status} attachment=${body.attachmentId}`
    + ` owner=${body.ownerHostId} file=${boxFiles[0]} (draft on ${path.basename(box3.dir)})`);
});

test('a hub browser viewing the mirror session receives the BOX\'s terminal-image-draft-state for that attachment', async (t) => {
  const box3 = await ensureImageBox();
  const sessionId = 'mirror-draft-ws-session-0001';
  const ws = await openHubSocket(t);
  const created = awaitFrame(ws, (m) => (m.type === 'created' && m.id === sessionId) || m.type === 'error',
    HANG_GUARD_MS, `the box session ${sessionId}`);
  ws.send(JSON.stringify(createSessionFrame(box3.id, { id: sessionId, label: 'draft-state relay' })));
  assert.equal((await created).type, 'created', 'the mirror session must exist on the box first');

  // The hub browser views the MIRROR session: the intercept diverts the attach and registers this
  // socket as a viewer of the session on the machine link, so the box's own broadcast of the draft
  // state is fanned out to it (lib/remote-machine-link.js `_fanout`).
  const frames = recordSessionFrames(ws, [sessionId]);
  ws.send(JSON.stringify({ type: 'attach', id: sessionId }));
  await waitFor(() => frames.length > 0, {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50,
    label: `a relayed frame for ${sessionId} (i.e. a live machine link)`,
  }).catch((error) => {
    throw new Error(`${error.message}\nhub log tail:\n${hub.getLog().slice(-2500)}`, { cause: error });
  });

  const res = await binaryApi(hub, 'POST',
    `/api/sessions/${encodeURIComponent(sessionId)}/image-drafts?provider=claude&ordinal=1&request_id=ws-r1&filename=a.png&mode=token`,
    PNG_BYTES);
  assert.equal(res.status, 201, `the forwarded create must succeed: ${res.status} ${res.buffer.toString('utf8').slice(0, 300)}`);
  const attachmentId = parseJson(res.buffer).attachmentId;

  const stateFrame = await waitFor(
    () => frames.find((m) => m.type === 'terminal-image-draft-state' && m.attachmentId === attachmentId),
    {
      timeoutMs: RELAY_DEADLINE_MS, intervalMs: 50,
      label: `the box's terminal-image-draft-state for ${attachmentId} relayed to the hub browser`,
    },
  ).catch((error) => {
    throw new Error(`${error.message}; frames: ${JSON.stringify(frames.map((m) => `${m.type}:${m.state || ''}`)).slice(0, 600)}`
      + `\nbox log tail:\n${box3.box.getLog().slice(-2500)}`, { cause: error });
  });
  assert.equal(stateFrame.id, sessionId, `the draft-state frame names the session the browser is viewing: ${JSON.stringify(stateFrame).slice(0, 400)}`);
  assert.equal(stateFrame.sessionId, sessionId);
  assert.equal(stateFrame.state, 'ready', `a fresh draft is 'ready' on the box: ${JSON.stringify(stateFrame).slice(0, 400)}`);
  assert.equal(stateFrame.ownerHostId, box3.id, 'and it is published by the BOX that owns the session');

  // The open question (design) is resolved: delivery readiness (composerKnown) is computed on the BOX from its own
  // headless mirror (server.js _getHeadlessComposerProbe), so it needs no relayed client signal. This
  // harness's `/bin/cat` session has no CLI composer, so 'attached' is checked live, not here.
  t.diagnostic(`relay CONFIRMED: ${attachmentId} reached the hub browser for ${sessionId}`);
});

test('GET …/image-drafts/<att>/content through the hub returns the BOX\'s bytes (sha256 equal)', async (t) => {
  const sessionId = 'mirror-content-session-0000-0001';
  const { box3, res } = await mirrorDraftSession(t, sessionId, 'mirror content');
  assert.equal(res.status, 201, `the forwarded create must succeed first: ${res.status} ${res.buffer.toString('utf8').slice(0, 300)}`);
  const attachmentId = parseJson(res.buffer).attachmentId;

  const content = await binaryApi(hub, 'GET',
    `/api/sessions/${encodeURIComponent(sessionId)}/image-drafts/${encodeURIComponent(attachmentId)}/content?v=1`);
  assert.equal(content.status, 200,
    `the hub must serve the box's content bytes: ${content.status} ${content.buffer.toString('utf8').slice(0, 300)}`);
  assert.equal(sha256Hex(content.buffer), sha256Hex(PNG_BYTES),
    `the bytes the hub returned must be the uploaded PNG: ${content.buffer.length} bytes`
    + ` (box log tail:\n${box3.box.getLog().slice(-1500)})`);
  assert.equal(String(content.headers['content-type'] || ''), 'image/png',
    `the box's own content type crosses the hop: ${JSON.stringify(content.headers['content-type'])}`);
  t.diagnostic(`content relay CONFIRMED: ${attachmentId} sha256=${sha256Hex(content.buffer).slice(0, 16)}…`
    + ` (${content.buffer.length} bytes) served through the hub`);
});

test('a mirror id whose machine is gone answers 503 machine_unreachable naming the machine — never CTM_OWNERSHIP_UNAVAILABLE', async (t) => {
  const box3 = await ensureImageBox();
  const sessionId = 'box-down-draft-session-000001';
  const first = await mirrorDraftSession(t, sessionId, 'box down draft');
  assert.equal(first.res.status, 201, `the mirror session and its first draft must exist before the box goes away: ${first.res.status}`);

  // The machine goes away for REAL: nothing listens on its port any more.
  const boxPort = box3.box.port;
  await box3.box.stop();
  box3.box = null;
  await assert.rejects(
    api({ port: boxPort, url: `http://127.0.0.1:${boxPort}` }, 'GET', '/api/sync/manifest'),
    `the box itself is gone (its own port refuses): http://127.0.0.1:${boxPort}/api/sync/manifest`,
  );

  const refused = await binaryApi(hub, 'POST',
    `/api/sessions/${encodeURIComponent(sessionId)}/image-drafts?provider=claude&ordinal=1&request_id=down-r1&filename=b.png&mode=token`,
    PNG_BYTES);
  const body = parseJson(refused.buffer) || {};
  assert.equal(refused.status, 503,
    `a mirror id whose machine is gone must be refused: ${refused.status} ${refused.buffer.toString('utf8').slice(0, 300)}`);
  assert.equal(body.code, 'machine_unreachable', `the refusal names the reason: ${JSON.stringify(body).slice(0, 300)}`);
  assert.equal(body.machine, box3.id, 'and the machine it could not reach');
  assert.equal(body.machineName, 'Image Box', 'naming the machine in human terms too');
  // The discriminator against the earlier path: the hub's own draft handler answers
  // CTM_OWNERSHIP_UNAVAILABLE here, and any 503 with that code is the bug this fix removes.
  assert.notEqual(body.code, 'CTM_OWNERSHIP_UNAVAILABLE',
    `the local draft owner must never be consulted for a mirror id: ${JSON.stringify(body).slice(0, 300)}`);
  assert.equal(refused.headers['retry-after'], '2', 'the refusal carries the machine_unreachable retry hint');
  // Nothing was written locally for the refused session.
  assert.equal(readSessionRow(hubDir, sessionId), null, 'the hub created no local session row for the failed draft');
  const hubDrafts = fs.existsSync(path.join(hubDir, 'terminal-drafts')) ? fs.readdirSync(path.join(hubDir, 'terminal-drafts')) : [];
  assert.equal(hubDrafts.some((name) => name.startsWith('down-r1')), false, 'and wrote no local draft file');
  t.diagnostic(`CONFIRMED: ${refused.status} ${JSON.stringify(body).slice(0, 200)}`);
});
