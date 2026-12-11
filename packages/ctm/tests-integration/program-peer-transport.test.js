'use strict';

// END TO END over the REAL hub-bridge modules — a program op sent from B, relayed one hop through A,
// answered by a handler on C.
//
//   B (sender)  lib/hub-bridge-box.js  — its `call({machine})` puts the frame on the CONTROL socket
//               A dialled. A is the only connected hub, and the named target `box-c` is NOT one, so
//               `_selectAndSend` takes the RELAY branch (only reachable because PROGRAM_OPS were
//               appended to RELAYABLE_OPS) and sends `relay.program.join` with
//               `args {target, args}`.
//   A (hub)     lib/hub-bridge.js `handleRequest` dispatches the registered op — it verifies the
//               caller session against the LINK, not the body — and lib/hub-bridge-ops.js
//               `createRelayOp` resolves the name, decides the PAIR policy and forwards over the
//               peer leg.
//   C (target)  lib/api/hub-bridge.js `handleRelay` — the REAL relay route: version, the RELAYABLE_OPS
//               gate, the actor check, this machine's OWN trust veto, then `runLocalOp` with the op
//               registry this fills.
//
// The three machines are one process here (no server, no port — the harness
// tests-integration/hub-bridge-box.test.js uses), wired over the REAL seams: A and C share the
// lib/hub-bridge.js op registry (as they do in production, where a machine is both), the peer HTTP
// leg is the injected `forward`, and the trust/pair verdicts are injected. tests-integration/
// hub-bridge-two-instance.test.js boots the three-instance world over real HTTP for `fs.list`;
// a program op cannot ride that world yet because the boot seam passes `handlers: {}`
// (that seam installs handlers later), so the handler-answered round trip is proven here.
//
//   A registered test handler on C answers a program op sent from B via relay through A.
//   The direct/relay decision itself (the frame carries `relay.<op>` and `{target, args}`),
//          and the counterfactual: an op that is NOT in RELAYABLE_OPS is still refused.
//   RELAY IDENTITY (reported): C's handler sees the ORIGINAL caller's machine id and session
//          id, taken from the hub-supplied body `{actor}` — hub-attested, not target-verified — and
//          C's trust file gates the run before anything executes.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const box = require('../lib/hub-bridge-box');
const hubBridge = require('../lib/hub-bridge');
const hubBridgeApi = require('../lib/api/hub-bridge');
// In-process relay fixtures; the module also loads lib/peer-identity.
const { poolRelayAuth, withCoordinator } = require('../tests/helpers/peer-proof-fixture');
// The one shared "the TARGET's own relay route presents the TARGET's identity" seam.
const { targetAwareSelfIdentity, asRelayTarget } = require('../tests/helpers/relay-target-identity');
const { registerProgramOps, sendToMachine } = require('../lib/program/peer-transport');
// The denial prose names the machine — the
// assertion below proves the id never appears in it.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

const HUB_ID = 'hub-a';
const BOX_B = 'box-b';
const BOX_C = 'box-c';
const CALLER_SESSION = 'em-session-on-b';
const TARGET_ROW = { instanceId: BOX_C, displayName: 'Box A C', enabled: true };
// The hub's registry also holds the CALLING box — that is where the relay body's `actor.machineName`
// comes from (lib/hub-bridge-ops.js `_relayCallerName`).
const CALLER_ROW = { instanceId: BOX_B, displayName: 'Box B', enabled: true };

let boxTmp = '';
let savedDataDir = '';

// What A's pair decision and C's trust file answer with (mutable per test, reset in beforeEach).
let pairDecision = { allow: true, via: 'trust' };
let trustVerdict = 'ask';

// What C's handler saw, and C's own audit rows (lib/hub-bridge.js `_audit`).
const answered = [];
const auditRows = [];
const forwarded = [];

function timerHarness() {
  let seq = 0;
  const timeouts = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
    pending: () => timeouts.size,
  };
}

/**
 * The CONTROL socket A dialled: it records every frame the box sends and pumps it straight into A's
 * real dispatcher, feeding the reply back through the box's own `noteResponse` — the round trip a
 * live WebSocket carries, with no socket.
 */
class PumpSocket extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.readyState = 1;
  }

  send(raw) {
    const frame = JSON.parse(raw);
    this.sent.push(frame);
    void this.pump(frame);
  }

  async pump(frame) {
    await hubBridge.handleRequest(
      { machineInstanceId: BOX_B, machineName: 'Box B', kind: 'control' },
      frame,
      (reply) => box.noteResponse(reply),
    );
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

let socket = null;

test.before(() => {
  process.env.CTM_HUB_BRIDGE = '1';
  boxTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-program-peer-transport-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  // A hub hello appends `hub-link-events.jsonl`; the temp dir keeps it out of the real one.
  process.env.CTM_DATA_DIR = boxTmp;

  // --- B: the sender's box lane ---------------------------------------------------------------
  let uuidSeq = 0;
  box._resetForTests();
  box.configure({
    ...timerHarness(),
    randomUUID: () => `rid-${++uuidSeq}`,
    dataDir: boxTmp,
    now: () => 1000,
    sessionHubRecord: async () => null,
  });

  // --- A: the hub lane, with C's program registry beside it ------------------------------------
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: targetAwareSelfIdentity({ instanceId: HUB_ID, displayName: 'Hub One' }),
    // The caller session is mirrored FROM B, which is what the link says.
    getMirrorSessionMachine: (id) => (id === CALLER_SESSION ? { machineInstanceId: BOX_B } : null),
    now: () => 2000,
    audit: (row) => auditRows.push(row),
  });
  registerProgramOps(hubBridge, {
    handlers: {
      // The target-side handler: C's own op. It records what it was given, then answers.
      'program.join': async (args, callCtx) => {
        answered.push({ args, callCtx });
        return { joined: true, member_revision: 1 };
      },
      // `program.claims_digest` deliberately has NO handler: the boot state (`handlers: {}`).
    },
    machineRows: () => [TARGET_ROW, CALLER_ROW],
    selfInstanceId: () => HUB_ID, // A is NOT C, so the relay forwards over the peer leg
    access: { decideRelay: () => pairDecision },
    forward: async (request) => forwardToC(request),
    runLocalOp: (op, args, ctx) => hubBridge.runLocalOp(op, args, ctx),
  });

  // --- C: the REAL relay route, with the peer leg and the trust file injected --------------------
  hubBridgeApi.configure({
    readJsonRequestBody: async () => pendingRelayBody,
    sendJsonResponse: (res, statusCode, payload) => { pendingRelayResponse = { status: statusCode, body: payload }; },
    access: { trustFor: () => trustVerdict },
  });

  socket = new PumpSocket();
  box.noteHello(socket, { hubInstanceId: HUB_ID, hubDisplayName: 'Hub One' });
});

// The peer HTTP leg: C's own `POST /api/hub-bridge/relay`, driven through its real handler.
let pendingRelayBody = null;
let pendingRelayResponse = null;

async function forwardToC(request) {
  forwarded.push(request);
  pendingRelayBody = JSON.parse(request.body);
  pendingRelayResponse = null;
  // C's real relay route reads the PROVEN caller off `req.ctmAuth` and admits the body's
  // actor only when it is that caller itself or a machine it coordinates. A is C's pool coordinator, so
  // the membership it relays is admitted; nothing here weakens the route.
  // This route runs on C, so present C's identity while the frame's pin checks it.
  await asRelayTarget(pendingRelayBody, () => withCoordinator(HUB_ID, () => hubBridgeApi.handleRelay(
    { method: 'POST', ctmAuth: poolRelayAuth(HUB_ID) }, {},
  )), BOX_C);
  return {
    ok: true,
    status: pendingRelayResponse.status,
    text: JSON.stringify(pendingRelayResponse.body),
  };
}

test.beforeEach(() => {
  pairDecision = { allow: true, via: 'trust' };
  trustVerdict = 'ask';
  answered.length = 0;
  forwarded.length = 0;
  auditRows.length = 0;
  socket.sent.length = 0;
});

test.after(async () => {
  // The link-events append is fire-and-forget; `status()` awaits the chain, so the temp dir is
  // only removed once nothing is queued against it.
  await box.status();
  delete process.env.CTM_HUB_BRIDGE;
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  if (boxTmp) fs.rmSync(boxTmp, { recursive: true, force: true });
  box._resetForTests();
  hubBridge._resetForTests();
  hubBridgeApi.configure({});
});

/** One program op from B to C, over the real box lane -> hub lane -> relay op -> target route. */
function sendFromB(request) {
  return sendToMachine(request, { hubBridgeBox: box });
}

test('a handler on C answers a program op sent from B and relayed through A', async () => {
  const answer = await sendFromB({
    machineInstanceId: BOX_C,
    callerSessionId: CALLER_SESSION,
    op: 'program.join',
    args: { delivery_id: 'box-b:join:7', program_id: 'p-1', brief_text: 'adopt this session' },
  });

  assert.deepEqual(answer, { ok: true, result: { joined: true, member_revision: 1 } }, 'C\'s handler answered');

  // The frame B put on the wire is the RELAY form, naming the target and carrying the
  // op's own args inside — this is the branch PROGRAM_OPS were appended to RELAYABLE_OPS for.
  assert.equal(socket.sent.length, 1, 'exactly one request frame crossed the box lane');
  const frame = socket.sent[0];
  assert.equal(frame.type, 'hub-bridge-request');
  assert.equal(frame.op, 'relay.program.join', 'the op is relayed one hop through the connected hub');
  assert.deepEqual(frame.args, {
    target: BOX_C,
    args: { delivery_id: 'box-b:join:7', program_id: 'p-1', brief_text: 'adopt this session' },
  });
  assert.equal(frame.callerSessionId, CALLER_SESSION);
  assert.equal(frame.deadlineMs, 30000, 'the peer deadline rides the frame');

  // The peer leg A used to reach C: the target's own relay route, with the body (v/op/args/actor/via).
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].pathname, '/api/hub-bridge/relay');
  assert.equal(forwarded[0].machine.instanceId, BOX_C);
  const relayBody = JSON.parse(forwarded[0].body);
  assert.deepEqual(relayBody, {
    v: 1,
    op: 'program.join',
    args: { delivery_id: 'box-b:join:7', program_id: 'p-1', brief_text: 'adopt this session' },
    actor: { machineInstanceId: BOX_B, machineName: 'Box B', callerSessionId: CALLER_SESSION },
    via: { hubInstanceId: HUB_ID, resolvedVia: 'id' },
    // The frame NAMES the machine it is addressed to, so C can pin it before running.
    target: BOX_C,
  });

  // RELAY IDENTITY: C's handler sees the ORIGINAL caller — machine id and session id —
  // as the HUB asserted them in `actor`, and its run is labelled `relay:<hub>`.
  assert.equal(answered.length, 1);
  assert.equal(answered[0].callCtx.machineInstanceId, BOX_B, 'the ORIGINAL caller machine, hub-attested');
  assert.equal(answered[0].callCtx.callerSessionId, CALLER_SESSION);
  // lib/hub-bridge.js `runLocalOp` passes {link, machineInstanceId, callerSessionId, op, tier, now,
  // hubInstanceId} to the op; `via` is the AUDIT row's field (asserted below), never the callCtx.
  assert.equal(answered[0].callCtx.op, 'program.join');
  assert.equal(answered[0].callCtx.tier, 'none');
  assert.deepEqual(answered[0].args, { delivery_id: 'box-b:join:7', program_id: 'p-1', brief_text: 'adopt this session' });

  // C's OWN audit row: the run is recorded on the target, not only on the hub.
  const targetRow = auditRows.find((row) => row.op === 'program.join');
  assert.ok(targetRow, `C audited the run: ${JSON.stringify(auditRows)}`);
  assert.equal(targetRow.machineId, BOX_B);
  assert.equal(targetRow.callerSessionId, CALLER_SESSION);
  // The relay identity is the ROW's `lane` + `relayedBy`, never `via` — `via` is the
  // decision's own value, and `program.join` is tier 'none', so no decision runs and it stays 'none'.
  assert.equal(targetRow.via, 'none', 'a tier-none op is never gated, so no decision names a via');
  assert.equal(targetRow.lane, 'relay');
  assert.equal(targetRow.relayedBy, HUB_ID);
  assert.equal(targetRow.ok, true);
  // A's own row names the relay op it ran on B's behalf.
  assert.ok(auditRows.some((row) => row.op === 'relay.program.join' && row.machineId === BOX_B), 'A audited the relay');
});

test('an op with no handler yet answers op_not_ready — the boot state, relayed all the same', async () => {
  const answer = await sendFromB({
    machineInstanceId: BOX_C,
    callerSessionId: CALLER_SESSION,
    op: 'program.claims_digest',
    args: { program_id: 'p-1' },
  });
  assert.deepEqual(answer, {
    ok: true,
    result: { ok: false, error: { code: 'op_not_ready' } },
  }, 'the op exists on C (registered, tier none) and its handler lands later');
  assert.equal(socket.sent[0].op, 'relay.program.claims_digest');
  assert.equal(answered.length, 0, 'no handler ran');
});

test('an op that is NOT in RELAYABLE_OPS keeps today\'s refusal (the append is the enabler)', async () => {
  const refused = await box.call({
    callerSessionId: CALLER_SESSION,
    op: 'session.context', // session.read is now relayable
    args: { ref: 'beefcafe' },
    machine: BOX_C,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'hub_unreachable');
  assert.match(refused.error.message, /no connected hub matches machine 'box-c'/);
  assert.equal(socket.sent.length, 0, 'nothing was sent — no relay lane for that op');
});

test('C\'s own trust file vetoes the relayed run before anything executes', async () => {
  trustVerdict = 'never';
  const refused = await sendFromB({
    machineInstanceId: BOX_C,
    callerSessionId: CALLER_SESSION,
    op: 'program.join',
    args: { delivery_id: 'd-1' },
  });
  assert.deepEqual(refused, {
    ok: false,
    code: 'relay_denied_by_target',
    message: "machine 'Box B' is denied by this machine's trust policy",
    retryable: false,
  });
  // The prose names the CALLER by its
  // label ('Box B', the hub's `actor.machineName`); the caller's id stays in the request's data field.
  assert.equal(looksLikeMachineId(refused.message), false, 'the denial prose never carries the machine id');
  assert.equal(answered.length, 0, 'C ran nothing: the veto is checked before runLocalOp');
  assert.equal(auditRows.filter((row) => row.op === 'program.join').length, 0, 'and C wrote no audit row for it');
  assert.equal(socket.sent.length, 1, 'the frame DID cross the lane — the refusal happened on C');
});

test('the hub\'s PAIR decision refuses the relay, and C never hears about it', async () => {
  pairDecision = { allow: false, code: 'hub_grant_required', pendingId: 'p-1' };
  const refused = await sendFromB({
    machineInstanceId: BOX_C,
    callerSessionId: CALLER_SESSION,
    op: 'program.join',
    args: { delivery_id: 'd-1' },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'hub_grant_required');
  assert.equal(refused.retryable, false);
  assert.equal(forwarded.length, 0, 'a refused pair never reaches the target');
  assert.equal(answered.length, 0);
});

test('a program op to the machine that IS the hub runs there, in one hop (no relay)', async () => {
  const answer = await sendFromB({
    machineInstanceId: HUB_ID,
    callerSessionId: CALLER_SESSION,
    op: 'program.join',
    args: { delivery_id: 'd-hub' },
  });
  assert.deepEqual(answer, { ok: true, result: { joined: true, member_revision: 1 } });
  assert.equal(socket.sent[0].op, 'program.join', 'a connected hub is addressed directly — no relay wrapper');
  assert.equal(socket.sent[0].args.delivery_id, 'd-hub');
  assert.equal(forwarded.length, 0, 'A ran the op itself');
  assert.equal(answered.length, 1);
  assert.equal(answered[0].callCtx.machineInstanceId, BOX_B);
  // The direct lane writes its own audit row, and it says `via: 'none'` — the relay path writes
  // `relay:<hub>` (lib/hub-bridge.js runLocalOp is the only writer of that field).
  const directRow = auditRows.find((row) => row.op === 'program.join');
  assert.ok(directRow, 'A audited the direct run');
  assert.equal(directRow.via, 'none', 'the direct lane, not a relay');
});

test('a caller session the hub does not mirror from B is refused caller_not_verified end to end', async () => {
  const refused = await sendFromB({
    machineInstanceId: BOX_C,
    callerSessionId: 'not-mirrored-from-b',
    op: 'program.join',
    args: { delivery_id: 'd-1' },
  });
  assert.deepEqual(refused, {
    ok: false,
    code: 'caller_not_verified',
    message: 'session not-mirrored-from-b is not mirrored from machine box-b',
    retryable: false,
  });
  assert.equal(answered.length, 0, 'refuses before the op runs');
  assert.equal(forwarded.length, 0, 'and nothing was relayed');
});
