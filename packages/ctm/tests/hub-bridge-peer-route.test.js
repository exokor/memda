'use strict';

// @test-inputs: ../lib/api/hub-bridge-peer.js ../lib/api/hub-bridge.js ../lib/hub-bridge.js ../lib/peer-identity.js ../lib/peer-direct-flag.js ../lib/auth-rules.js ../lib/auth-rules/init/02.js ../lib/session-index-transfer-op.js ../lib/hub-bridge-demand.js

// The
// SIGNED direct peer route, POST /api/hub-bridge/peer.
//
// What is real here: the route's handler (lib/api/hub-bridge-peer.js), the RFC 9421 subset it verifies
// with (lib/peer-identity.js — a real Ed25519 key pair in a temp data dir), and the EXISTING
// dispatcher (lib/hub-bridge.js `handleRequest` + `runLocalOp` + its audit row) it calls. What is
// faked is STATE only: req/res, the pool, the cached `machines` rows and this machine's id.
//
//   A correctly signed op from a known member runs once, the reply is the bridge frame, and
//          the audit row carries machineId = caller + lane 'peer'.
//   Every failure returns its named code and runs nothing.
//   relay.* -> relay_op_not_allowed; target != self -> 409 peer_target_mismatch; a forbidden
//          body field -> bad_request.
//   A session-scoped op with a caller session the callee never mirrored is admitted on a peer
//          link and still refused caller_session_not_on_machine on a {kind:'control'} link.
//   With a tier-exec op and no grant, the answer is hub_grant_required + pendingId, exactly
//          like the demand lane.
//
// No listen(), no port, no db: the handler is driven directly with a Readable body, a recorded res,
// and an injected pool/rows/bridge.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const peerApi = require('../lib/api/hub-bridge-peer');
const bridge = require('../lib/hub-bridge');
const demand = require('../lib/hub-bridge-demand');
const { SESSION_INDEX_OP } = require('../lib/session-index-transfer-op');
const { signRequest, PEER_SIG_CODES, _resetForTests: resetIdentity } = require('../lib/peer-identity');
const { resolveAuthContext } = require('../lib/auth-context');
const { waitFor } = require('../../../tools/wait-for');

const SELF = 'callee-instance';
const CALLER = 'caller-instance';
const OTHER = 'other-instance';
const SESSION = 'caller-session-1';
const POOL_TOKEN = 'ctmpool1_pool.secret';
const OP = 'peer.echo';
const EXEC_OP = 'peer.run';

let tmpDir = '';
let callerIdentity = null;
let savedHubBridgeFlag;

// ---------------------------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------------------------

function callerRow(overrides = {}) {
  return {
    instanceId: CALLER,
    displayName: 'Caller Box',
    enabled: 1,
    peer: { memberKey: callerIdentity.memberKey, relayOrigins: [] },
    ...overrides,
  };
}

function makePool({ current = POOL_TOKEN, members = [CALLER] } = {}) {
  return {
    isMember: (id) => members.includes(String(id)),
    isCurrent: (token) => token === current,
  };
}

function peerDeps({ rows = [callerRow()], pool = makePool() } = {}) {
  return {
    pool,
    rows,
    selfInstanceId: SELF,
    peerDirectEnabled: () => true,
    // The REAL dispatcher — the lane's whole point is that it reuses lib/hub-bridge.js rather than
    // carrying its own copy. The audit sink and the access decision live on THAT module's deps.
    bridge,
  };
}

/** The real dispatcher's own deps (audit sink, ownership resolver, identity) — one place, reset each test. */
function dispatcherDeps({ audit = () => {}, getMirrorSessionMachine = () => null, decide = null } = {}) {
  return {
    selfIdentity: () => ({ instanceId: SELF, displayName: 'Callee Box' }),
    getMirrorSessionMachine,
    audit,
    ...(decide ? { decide } : {}),
  };
}

function fakeRes() {
  const out = { status: 0, headers: null, raw: '' };
  return {
    out,
    writeHead(status, headers) {
      out.status = status;
      out.headers = headers;
    },
    end(body) {
      out.raw = body === undefined || body === null ? '' : String(body);
    },
    json() {
      return out.raw ? JSON.parse(out.raw) : null;
    },
  };
}

/**
 * A fake inbound request: a real Readable body (so the handler's own byte-capped reader runs) plus
 * the fields the auth layer would have attached.
 */
function fakeReq({ body = '', headers = {}, authenticated = true, egress = false } = {}) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const req = Readable.from([raw]);
  req.method = 'POST';
  req.url = peerApi.PEER_PATH;
  req.headers = { authorization: `Bearer ${POOL_TOKEN}`, ...headers };
  req.ctmAuth = authenticated
    ? { authenticated: true, source: 'machine-pool', peerInstanceId: CALLER, scopes: new Set(['sync', 'peer-control']) }
    : { authenticated: false, source: 'machine-pool-invalid', scopes: new Set() };
  if (egress) req.socket = { [Symbol.for('ctm.ingress.plugin')]: { pluginId: 'relay' } };
  return req;
}

function frameBody(overrides = {}) {
  return {
    v: 1,
    rid: 'rid-1',
    target: SELF,
    callerSessionId: SESSION,
    op: OP,
    args: { a: 1 },
    deadlineMs: 30000,
    ...overrides,
  };
}

/** Sign exactly what the handler will verify: POST the peer path over these bytes. */
function signedHeaders(bodyText, { keyid = CALLER, now, nonce, dataDir = tmpDir } = {}) {
  return signRequest(
    { method: 'POST', path: peerApi.PEER_PATH, body: bodyText, keyid, now, nonce },
    { dataDir },
  );
}

async function callPeer({ bodyText, headers, ...reqOpts } = {}) {
  const text = bodyText === undefined ? JSON.stringify(frameBody()) : bodyText;
  const res = fakeRes();
  await peerApi.handlePeer(fakeReq({ body: text, headers: headers || signedHeaders(text), ...reqOpts }), res);
  return res;
}

// ---------------------------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------------------------

test.before(async () => {
  savedHubBridgeFlag = process.env.CTM_HUB_BRIDGE;
  process.env.CTM_HUB_BRIDGE = '1';
  const { loadMemberIdentity } = require('../lib/peer-identity');
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-route-'));
  callerIdentity = loadMemberIdentity({ dataDir: tmpDir });
  assert.ok(callerIdentity && callerIdentity.memberKey, 'fixture: the caller has a member key');
  bridge.registerOp(OP, {
    tier: 'none',
    run: async (args, callCtx) => ({ echo: args, machineInstanceId: callCtx.machineInstanceId, callerSessionId: callCtx.callerSessionId }),
  });
  bridge.registerOp(EXEC_OP, {
    tier: 'exec',
    run: async () => ({ ran: true }),
  });
});

test.after(() => {
  if (savedHubBridgeFlag === undefined) delete process.env.CTM_HUB_BRIDGE;
  else process.env.CTM_HUB_BRIDGE = savedHubBridgeFlag;
  bridge._resetForTests();
  resetIdentity();
  peerApi._resetForTests();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* expected: best-effort temp cleanup */
  }
});

// ---------------------------------------------------------------------------------------------
// The happy path, run exactly once, audited with lane 'peer'
// ---------------------------------------------------------------------------------------------

test('a signed op from a known member runs ONCE and answers the bridge reply frame', async () => {
  const auditRows = [];
  const runs = [];
  bridge._resetForTests();
  bridge.configure(dispatcherDeps({ audit: (row) => auditRows.push(row) }));
  bridge.registerOp(OP, {
    tier: 'none',
    run: async (args, callCtx) => {
      runs.push(args);
      return { echo: args, machineInstanceId: callCtx.machineInstanceId, callerSessionId: callCtx.callerSessionId };
    },
  });
  peerApi._resetForTests();
  peerApi.configure(peerDeps({ audit: (row) => auditRows.push(row) }));

  const text = JSON.stringify(frameBody());
  const res = await callPeer({ bodyText: text, headers: signedHeaders(text) });
  const reply = res.json();

  assert.equal(res.out.status, 200, 'the peer lane answers 200 with the bridge reply');
  assert.equal(reply.type, 'hub-bridge-response');
  assert.equal(reply.v, 1);
  assert.equal(reply.rid, 'rid-1');
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result, { echo: { a: 1 }, machineInstanceId: CALLER, callerSessionId: SESSION },
    'the caller machine is the SIGNATURE keyid, and the session rides through');
  assert.equal(runs.length, 1, 'the op ran exactly once');

  assert.equal(auditRows.length, 1, 'exactly one audit row per executed op');
  assert.equal(auditRows[0].machineId, CALLER, 'the audit row names the signing caller');
  assert.equal(auditRows[0].op, OP);
  assert.equal(auditRows[0].lane, 'peer', 'the peer lane marks its audit row');
  assert.equal(auditRows[0].ok, true);
});

test('the peer route is registered on its own router group, in the api module', () => {
  const api = require('../lib/api/hub-bridge.js');
  assert.equal(typeof api.peerApi, 'object');
  assert.equal(peerApi.PEER_PATH, '/api/hub-bridge/peer');
  // The route is reached by the auth wall: the exact rule row beside /api/hub-bridge/demand.
  const { getHttpAuthRule } = require('../lib/auth-rules');
  const rule = getHttpAuthRule('POST', peerApi.PEER_PATH);
  assert.ok(rule, 'the peer route must have a rule row');
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, true);
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.peerControl, true);
});

// ---------------------------------------------------------------------------------------------
// Every failure, named, with ZERO execution
// ---------------------------------------------------------------------------------------------

test('each failure returns its named code and runs nothing', async () => {
  const auditRows = [];
  let runs = 0;
  bridge._resetForTests();
  bridge.configure(dispatcherDeps({ audit: (row) => auditRows.push(row) }));
  bridge.registerOp(OP, {
    tier: 'none',
    run: async () => {
      runs += 1;
      return { ran: true };
    },
  });

  const cases = [];
  const good = JSON.stringify(frameBody());

  // 1. a stale pool secret (admission, 403).
  peerApi._resetForTests();
  peerApi.configure(peerDeps({ pool: makePool({ current: 'ctmpool1_other.secret' }), audit: (row) => auditRows.push(row) }));
  let res = await callPeer({ bodyText: good, headers: signedHeaders(good) });
  cases.push(['stale pool secret', res.out.status, res.json().code]);

  // 2. no signature at all.
  peerApi.configure(peerDeps({ audit: (row) => auditRows.push(row) }));
  res = await callPeer({ bodyText: good, headers: { 'content-type': 'application/json' } });
  cases.push(['missing', res.out.status, res.json().code]);

  // 3. a malformed Signature-Input (wrong covered components).
  const sig = signedHeaders(good);
  res = await callPeer({
    bodyText: good,
    headers: { ...sig, 'signature-input': 'peer=("@method");created=1;nonce="n";keyid="k";alg="ed25519"' },
  });
  cases.push(['malformed', res.out.status, res.json().code]);

  // 4. a wrong algorithm.
  res = await callPeer({ bodyText: good, headers: { ...sig, 'signature-input': sig['signature-input'].replace('alg="ed25519"', 'alg="rsa-pss-sha512"') } });
  cases.push(['alg', res.out.status, res.json().code]);

  // 5. an unknown keyid (not a current pool member at all).
  const stranger = signedHeaders(good, { keyid: OTHER });
  res = await callPeer({ bodyText: good, headers: stranger });
  cases.push(['unknown key', res.out.status, res.json().code]);

  // 6. a stale `created` (121 s + out of window).
  res = await callPeer({ bodyText: good, headers: signedHeaders(good, { now: Date.now() - 200_000, nonce: 'stale-nonce' }) });
  cases.push(['stale', res.out.status, res.json().code]);

  // 7. a body byte flipped after signing (Content-Digest mismatch).
  const tampered = JSON.stringify(frameBody({ args: { a: 2 } }));
  res = await callPeer({ bodyText: tampered, headers: signedHeaders(good) });
  cases.push(['bad digest', res.out.status, res.json().code]);

  // 8. a tampered signature value (digest still matches, signature does not).
  const badSig = signedHeaders(good, { nonce: 'tampered-nonce' });
  res = await callPeer({ bodyText: good, headers: { ...badSig, signature: `peer=:${Buffer.alloc(64, 7).toString('base64')}:` } });
  cases.push(['invalid', res.out.status, res.json().code]);

  // 9. a replay of a nonce the callee has already verified.
  const replay = signedHeaders(JSON.stringify(frameBody({ rid: 'rid-replay' })), { nonce: 'replay-nonce' });
  const replayBody = JSON.stringify(frameBody({ rid: 'rid-replay' }));
  res = await callPeer({ bodyText: replayBody, headers: replay });
  assert.equal(res.json().ok, true, 'fixture: the first use of the nonce is admitted');
  res = await callPeer({ bodyText: replayBody, headers: replay });
  cases.push(['replay', res.out.status, res.json().code]);

  assert.deepEqual(cases, [
    ['stale pool secret', 403, 'peer_secret_stale'],
    ['missing', 401, PEER_SIG_CODES.MISSING],
    ['malformed', 401, PEER_SIG_CODES.MALFORMED],
    ['alg', 401, PEER_SIG_CODES.ALG],
    ['unknown key', 401, PEER_SIG_CODES.UNKNOWN_KEY],
    ['stale', 401, PEER_SIG_CODES.STALE],
    ['bad digest', 401, PEER_SIG_CODES.DIGEST],
    ['invalid', 401, PEER_SIG_CODES.INVALID],
    ['replay', 401, PEER_SIG_CODES.REPLAY],
  ]);

  // The ONLY execution in this test is the admitted first use of the replay nonce.
  assert.equal(runs, 1, 'exactly one admitted run across all nine refusals');
  assert.equal(auditRows.length, 1, 'a refused request writes no audit row');
  assert.equal(auditRows[0].op, OP);
  // A non-peer principal (no peer-control scope) is refused at admission, not dispatched.
  res = await callPeer({ bodyText: good, headers: signedHeaders(good), authenticated: false });
  assert.equal(res.out.status, 403);
  assert.equal(res.json().code, 'peer_secret_stale');
});

test('CTM_PEER_DIRECT=0 refuses the whole route with 404 peer_direct_disabled', async () => {
  peerApi._resetForTests();
  peerApi.configure({ ...peerDeps(), peerDirectEnabled: () => false });
  const text = JSON.stringify(frameBody());
  const res = await callPeer({ bodyText: text, headers: signedHeaders(text) });
  assert.equal(res.out.status, 404);
  assert.equal(res.json().code, 'peer_direct_disabled');
});

// ---------------------------------------------------------------------------------------------
// relay.* / target / forbidden field
// ---------------------------------------------------------------------------------------------

test('relay.* is refused by name, a foreign target is 409, and a body field is never authority', async () => {
  bridge._resetForTests();
  bridge.configure(dispatcherDeps());
  peerApi._resetForTests();
  peerApi.configure(peerDeps());

  const relayText = JSON.stringify(frameBody({ op: 'relay.exec' }));
  let res = await callPeer({ bodyText: relayText, headers: signedHeaders(relayText) });
  assert.equal(res.out.status, 200, 'a bridge-style refusal is data with HTTP 200');
  assert.equal(res.json().error.code, 'relay_op_not_allowed');

  const otherTarget = JSON.stringify(frameBody({ target: OTHER }));
  res = await callPeer({ bodyText: otherTarget, headers: signedHeaders(otherTarget) });
  assert.equal(res.out.status, 409);
  assert.equal(res.json().code, 'peer_target_mismatch');

  for (const field of ['actor', 'trust', 'owner', 'url', 'hop', 'hops', 'via']) {
    const forbidden = JSON.stringify(frameBody({ [field]: 'x' }));
    res = await callPeer({ bodyText: forbidden, headers: signedHeaders(forbidden) });
    assert.equal(res.out.status, 200, `${field}: bridge-style refusal`);
    assert.equal(res.json().error.code, 'bad_request', `${field} is refused as a body field`);
  }

  const unknownOp = JSON.stringify(frameBody({ op: 'not.registered' }));
  res = await callPeer({ bodyText: unknownOp, headers: signedHeaders(unknownOp) });
  assert.equal(res.json().error.code, 'op_unknown');
});

test('an oversized body is 413 and a malformed JSON body is 400 (after a valid signature)', async () => {
  peerApi._resetForTests();
  peerApi.configure(peerDeps());
  const big = Buffer.alloc(peerApi.BODY_LIMIT_BYTES + 1, 0x61);
  let res = await callPeer({ bodyText: big, headers: signedHeaders(big) });
  assert.equal(res.out.status, 413);
  assert.equal(res.json().code, 'request_too_large');

  const notJson = 'not json';
  res = await callPeer({ bodyText: notJson, headers: signedHeaders(notJson) });
  assert.equal(res.out.status, 400);
  assert.equal(res.json().code, 'invalid_json');
});

// ---------------------------------------------------------------------------------------------
// Attribution replaces the mirror check on a peer link only
// ---------------------------------------------------------------------------------------------

test('a caller session the callee never mirrored is admitted on a peer link, refused on a control link', async () => {
  const auditRows = [];
  let runs = 0;
  bridge._resetForTests();
  // The resolver knows NO session at all: every mirror check must miss.
  bridge.configure(dispatcherDeps({ audit: (row) => auditRows.push(row), getMirrorSessionMachine: () => null }));
  bridge.registerOp(OP, {
    tier: 'none',
    run: async () => {
      runs += 1;
      return { ran: true };
    },
  });

  // The peer link: the session is not mirrored anywhere, and the op still runs.
  const sent = await bridge.handleRequest(
    { kind: 'peer', machineInstanceId: CALLER, machineName: 'Caller Box', sessionAttested: true },
    { type: 'hub-bridge-request', v: 1, rid: 'rid-peer', callerSessionId: 'never-mirrored-here', op: OP, args: {}, deadlineMs: 1000 },
    () => {},
  );
  assert.equal(sent.ok, true, 'the peer link attributes the caller session instead of mirror-checking it');
  assert.equal(runs, 1);
  assert.equal(auditRows[0].lane, 'peer');

  // The SAME frame on a control link is still refused, unchanged.
  const control = await bridge.handleRequest(
    { kind: 'control', machineInstanceId: CALLER, machineName: 'Caller Box' },
    { type: 'hub-bridge-request', v: 1, rid: 'rid-control', callerSessionId: 'never-mirrored-here', op: OP, args: {}, deadlineMs: 1000 },
    () => {},
  );
  assert.equal(control.ok, false);
  assert.equal(control.error.code, 'caller_session_not_on_machine');
  assert.equal(runs, 1, 'the control-link refusal ran nothing');

  // An UN-attested peer-shaped link keeps today's check too (only the exact attested-peer shape is exempt).
  const unattested = await bridge.handleRequest(
    { kind: 'peer', machineInstanceId: CALLER, sessionAttested: false },
    { type: 'hub-bridge-request', v: 1, rid: 'rid-unattested', callerSessionId: 'never-mirrored-here', op: OP, args: {}, deadlineMs: 1000 },
    () => {},
  );
  assert.equal(unattested.error.code, 'caller_session_not_on_machine');

  assert.equal(auditRows.length, 1, 'the two refusals wrote no audit row');

  // The `lane` field is ADDITIVE: a control link that actually runs writes no such key at all.
  bridge.configure(dispatcherDeps({
    audit: (row) => auditRows.push(row),
    getMirrorSessionMachine: (id) => (id === 'mirrored-here' ? { machineInstanceId: CALLER } : null),
  }));
  const controlRun = await bridge.handleRequest(
    { kind: 'control', machineInstanceId: CALLER, machineName: 'Caller Box' },
    { type: 'hub-bridge-request', v: 1, rid: 'rid-control-run', callerSessionId: 'mirrored-here', op: OP, args: {}, deadlineMs: 1000 },
    () => {},
  );
  assert.equal(controlRun.ok, true, 'fixture: a mirrored session on a control link still runs');
  const controlRow = auditRows[auditRows.length - 1];
  assert.equal(controlRow.machineId, CALLER);
  assert.equal(Object.prototype.hasOwnProperty.call(controlRow, 'lane'), false,
    'no other lane grows the additive `lane` key');
  assert.equal(Object.prototype.hasOwnProperty.call(auditRows[0], 'lane'), true, '...while the peer lane writes it');
});

test('a peer link with no caller session is refused bad_request, and machine-scoped ops are untouched', async () => {
  bridge._resetForTests();
  bridge.configure(dispatcherDeps());
  bridge.registerOp('peer.machine', { tier: 'none', machineScoped: true, run: async () => ({ ran: true }) });
  const sent = await bridge.handleRequest(
    { kind: 'peer', machineInstanceId: CALLER, sessionAttested: true },
    { type: 'hub-bridge-request', v: 1, rid: 'rid-nosession', callerSessionId: '', op: OP, args: {}, deadlineMs: 1000 },
    () => {},
  );
  assert.equal(sent.ok, false);
  assert.equal(sent.error.code, 'bad_request');
  const machineScoped = await bridge.handleRequest(
    { kind: 'peer', machineInstanceId: CALLER, sessionAttested: true },
    { type: 'hub-bridge-request', v: 1, rid: 'rid-machine', callerSessionId: '', op: 'peer.machine', args: {}, deadlineMs: 1000 },
    () => {},
  );
  assert.equal(machineScoped.ok, true, 'a machine-scoped op keeps its own branch');
});

// ---------------------------------------------------------------------------------------------
// The grant gate is the dispatcher's, exactly as on the demand lane
// ---------------------------------------------------------------------------------------------

test('a tier-exec op with no grant answers hub_grant_required + pendingId and runs nothing', async () => {
  let ran = 0;
  bridge._resetForTests();
  bridge.configure(dispatcherDeps({
    decide: ({ tier, machineId }) => {
      assert.equal(tier, 'exec');
      assert.equal(machineId, CALLER, 'the access decision is keyed on the SIGNATURE-verified caller');
      return { allow: false, code: 'hub_grant_required', pendingId: 'pending-1' };
    },
  }));
  bridge.registerOp(EXEC_OP, {
    tier: 'exec',
    run: async () => {
      ran += 1;
      return { ran: true };
    },
  });
  peerApi._resetForTests();
  peerApi.configure(peerDeps());

  const text = JSON.stringify(frameBody({ op: EXEC_OP }));
  const res = await callPeer({ bodyText: text, headers: signedHeaders(text) });
  const reply = res.json();
  assert.equal(res.out.status, 200);
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'hub_grant_required');
  assert.equal(reply.error.pendingId, 'pending-1', 'the approver hint rides the refusal, as on the demand lane');
  assert.equal(reply.error.tier, 'exec');
  assert.equal(ran, 0, 'a gated refusal runs nothing');

  // ...and with an allow verdict the same op runs.
  bridge.configure(dispatcherDeps({ decide: () => ({ allow: true, via: 'pair' }) }));
  const allowed = await callPeer({ bodyText: text, headers: signedHeaders(text, { nonce: 'granted-nonce' }) });
  assert.equal(allowed.json().ok, true);
  assert.equal(ran, 1);
});

// ---------------------------------------------------------------------------------------------
// The machine-scoped op list on the SIGNED peer
// route.
//
// `session_index.transfer` is machine-scoped and session-less by design (its caller is the daily
// launchd/systemd refresh, which has no CTM session), so an EMPTY callerSessionId is admitted for it.
// This generalises that single entry into the ONE list the link and relay lanes already share,
// `bridge.MACHINE_SCOPED_RELAY_OPS` (population fan-out + rounds, the session-group replica trio and
// the session-index transfer) — a machine-level caller sends `''` on all of them. Every op NOT on
// that list — machine-scoped or session-scoped — keeps today's `bad_request`, and an over-long id is
// refused for every op. Identity is still the SIGNATURE-verified keyid, so an empty id widens no
// authority.
// ---------------------------------------------------------------------------------------------

test('callerSessionId "" is admitted for the machine-scoped list; every other op is unchanged', async () => {
  const calls = [];
  bridge._resetForTests();
  bridge.configure(dispatcherDeps());
  // The REAL op name, registered the way lib/hub-bridge-ops.js does: tier none, machine-scoped.
  bridge.registerOp(SESSION_INDEX_OP, {
    tier: 'none',
    machineScoped: true,
    run: async (args, callCtx) => {
      calls.push({ args, machineInstanceId: callCtx.machineInstanceId, callerSessionId: callCtx.callerSessionId });
      return { ok: true, action: 'get_union' };
    },
  });
  // A SECOND machine-scoped op that is NOT on the allowlist — the exemption must not become a rule.
  bridge.registerOp('peer.machine', { tier: 'none', machineScoped: true, run: async () => ({ ran: true }) });
  peerApi._resetForTests();
  peerApi.configure(peerDeps());

  // 1. the session-less op with an EMPTY caller session passes the frame check and reaches the dispatcher.
  const okText = JSON.stringify(frameBody({ op: SESSION_INDEX_OP, callerSessionId: '' }));
  let res = await callPeer({ bodyText: okText, headers: signedHeaders(okText) });
  assert.equal(res.out.status, 200, 'the session-less op is dispatched, not refused');
  assert.equal(res.json().ok, true);
  assert.equal(calls.length, 1, 'the op ran exactly once');
  assert.equal(calls[0].machineInstanceId, CALLER, 'identity is the SIGNATURE-verified keyid');
  assert.equal(calls[0].callerSessionId, '', 'no caller session is carried');

  // 2. a SESSION-scoped op with the same empty id keeps today's bad_request, message and all.
  const sessionScoped = JSON.stringify(frameBody({ op: OP, callerSessionId: '' }));
  res = await callPeer({ bodyText: sessionScoped, headers: signedHeaders(sessionScoped) });
  assert.equal(res.out.status, 200);
  assert.equal(res.json().error.code, 'bad_request');
  assert.equal(res.json().error.message, `callerSessionId must be a non-empty string of at most ${demand.CALLER_SESSION_ID_MAX} characters`);

  // 3. ANOTHER machine-scoped op (not on the allowlist) keeps the same bad_request.
  const otherMachine = JSON.stringify(frameBody({ op: 'peer.machine', callerSessionId: '' }));
  res = await callPeer({ bodyText: otherMachine, headers: signedHeaders(otherMachine) });
  assert.equal(res.json().error.code, 'bad_request', 'the exemption is exactly one entry, never "every machineScoped op"');

  // 4. an OVER-LONG caller session stays refused even for the session-less op.
  const longText = JSON.stringify(frameBody({ op: SESSION_INDEX_OP, callerSessionId: 'x'.repeat(demand.CALLER_SESSION_ID_MAX + 1) }));
  res = await callPeer({ bodyText: longText, headers: signedHeaders(longText) });
  assert.equal(res.json().error.code, 'bad_request', 'an over-long id is refused for every op, this one included');

  assert.equal(calls.length, 1, 'only the one admitted session-less call ever ran');
});

test('every MACHINE_SCOPED_RELAY_OPS op is admitted session-less over the signed peer route; a session-scoped op is still refused', async () => {
  const calls = [];
  bridge._resetForTests();
  bridge.configure(dispatcherDeps());
  // Register EVERY op on the machine-scoped list the way lib/hub-bridge-ops.js does: tier none,
  // machine-scoped. Each records the identity the dispatcher pinned, so the test can prove the
  // signature keyid (not the empty session) is the caller's whole identity.
  for (const op of bridge.MACHINE_SCOPED_RELAY_OPS) {
    bridge.registerOp(op, {
      tier: 'none',
      machineScoped: true,
      run: async (args, callCtx) => {
        calls.push({ op, machineInstanceId: callCtx.machineInstanceId, callerSessionId: callCtx.callerSessionId });
        return { ok: true, op };
      },
    });
  }
  peerApi._resetForTests();
  peerApi.configure(peerDeps());

  // Each listed op, sent with callerSessionId:'' by a machine-level caller, is dispatched.
  for (const op of bridge.MACHINE_SCOPED_RELAY_OPS) {
    const text = JSON.stringify(frameBody({ op, callerSessionId: '' }));
    const res = await callPeer({ bodyText: text, headers: signedHeaders(text) });
    assert.equal(res.out.status, 200, `${op} is dispatched, not refused`);
    assert.equal(res.json().ok, true, `${op} ran`);
    const last = calls[calls.length - 1];
    assert.equal(last.op, op);
    assert.equal(last.machineInstanceId, CALLER, `${op}: identity is the SIGNATURE-verified keyid`);
    assert.equal(last.callerSessionId, '', `${op}: no caller session is carried`);
  }
  assert.equal(calls.length, bridge.MACHINE_SCOPED_RELAY_OPS.length, 'each listed op ran exactly once');

  // A SESSION-scoped op (not on the list) with '' keeps today's bad_request, message and all.
  const scoped = JSON.stringify(frameBody({ op: OP, callerSessionId: '' }));
  const res = await callPeer({ bodyText: scoped, headers: signedHeaders(scoped) });
  assert.equal(res.out.status, 200);
  assert.equal(res.json().error.code, 'bad_request');
  assert.equal(res.json().error.message, `callerSessionId must be a non-empty string of at most ${demand.CALLER_SESSION_ID_MAX} characters`);
  assert.equal(calls.length, bridge.MACHINE_SCOPED_RELAY_OPS.length, 'the refused op ran nothing');

  // An OVER-LONG id is refused even for a LISTED op — the length test runs first, so widening
  // which ops may carry '' never widens the cap.
  const longText = JSON.stringify(frameBody({ op: 'population.member_read', callerSessionId: 'x'.repeat(demand.CALLER_SESSION_ID_MAX + 1) }));
  const longRes = await callPeer({ bodyText: longText, headers: signedHeaders(longText) });
  assert.equal(longRes.out.status, 200);
  assert.equal(longRes.json().error.code, 'bad_request', 'an over-long id is refused for a listed op too');
  assert.equal(calls.length, bridge.MACHINE_SCOPED_RELAY_OPS.length, 'the over-long id ran nothing');
});

test('PEER_SESSIONLESS_OPS is derived from MACHINE_SCOPED_RELAY_OPS and cannot drift; session_index.transfer stays on the list', () => {
  // The one-list rule: the peer route's admission set IS the machine-scoped relay set, so the link,
  // relay and peer lanes can never disagree about which ops may carry an empty caller session.
  assert.deepEqual(
    [...peerApi.PEER_SESSIONLESS_OPS].sort(),
    [...bridge.MACHINE_SCOPED_RELAY_OPS].sort(),
    'the peer allowlist deep-equals the machine-scoped relay list',
  );
  // The op must stay on the list — the shared list holds it, and the route admits it.
  assert.equal(bridge.MACHINE_SCOPED_RELAY_OPS.includes(SESSION_INDEX_OP), true,
    'session_index.transfer stays in MACHINE_SCOPED_RELAY_OPS');
  assert.equal(peerApi.PEER_SESSIONLESS_OPS.has(SESSION_INDEX_OP), true,
    '...and therefore stays in the peer allowlist');
});

test('the literal the route imports is the op registrar\'s own name (no drift)', () => {
  // The route keys its allowlist on the op module's exported name, not a copied literal; this pins that
  // the name the daily refresh sends is the name the route admits.
  assert.equal(SESSION_INDEX_OP, 'session_index.transfer');
});

// ---------------------------------------------------------------------------------------------
// The
// RECEIVER ASK: a pool member R lists caller A as a current member but holds no row carrying A's
// key. Today that is a permanent 401 peer_sig_unknown_key. The lookup has R ask the coordinator (the
// issuer of record) ONCE, write the issued row through applyMemberUpsert, and complete the
// call. Single-flight per keyid, a 60 s negative cache, and the request's own deadline bound the
// ask; a keyid the pool does not list never triggers one at all.
// ---------------------------------------------------------------------------------------------

/** The coordinator's issued row for a member, the shape lookupMember answers with (`{ok,member}`). */
function issuedMember(keyid, key) {
  return {
    instanceId: keyid,
    displayName: 'Caller Box',
    urls: ['https://caller.relay.test'],
    peer: { memberKey: key, relayOrigins: ['https://caller.relay.test'] },
    rev: 1,
  };
}

const COORDINATOR = 'ctm-origin-box-3456';
const PEER_BEARER = 'ctmpool1_pool.secret';

/**
 * Peer deps with a mutable local store (the rows this receiver HOLDS), an injected coordinator
 * lookup, the learned-row writer, and the population configuration/credential the ask is made with.
 * The store starts EMPTY for the caller — the exact live case (R lists A in pool.members but holds
 * no row with A's key).
 */
function learningDeps({ store = [], lookups = [], lookupMember, now, upserts = [], upsertThrows = false } = {}) {
  return {
    pool: makePool(),
    rows: () => store,
    selfInstanceId: SELF,
    peerDirectEnabled: () => true,
    bridge,
    // The coordinator the ask is pinned to, and the peer-control credential it carries. Both
    // are injected here exactly as lib/api/hub-bridge.js wires lib/api/hub-bridge-demand.js.
    configuration: () => ({ configured: true, assignment: { coordinatorIds: [COORDINATOR, 'standby-box'] } }),
    peerHeadersFor: (instanceId) => ({ authorization: `Bearer ${PEER_BEARER}`, 'x-ctm-peer': String(instanceId) }),
    ...(typeof now === 'function' ? { now } : {}),
    // The lookup records WHAT it was called with, so a test can prove the ask was authenticated.
    lookupMember: lookupMember || (async (id, options) => {
      lookups.push({ id, options });
      return { ok: true, member: issuedMember(id, callerIdentity.memberKey) };
    }),
    // The ONE writer (lib/population-directory.js applyMemberUpsert) — here a local write so
    // the handler's own post-verify `_callerRow(keyid)` read sees the learned row.
    applyMemberUpsert: async ({ member }) => {
      upserts.push(member);
      if (upsertThrows) throw new Error('registry write failed');
      const row = { instanceId: member.instanceId, displayName: member.displayName, enabled: 1, peer: member.peer };
      const at = store.findIndex((candidate) => String(candidate.instanceId) === String(member.instanceId));
      if (at >= 0) store[at] = row;
      else store.push(row);
    },
  };
}

test('a signed call from a listed member with no stored key learns it from the coordinator once', async () => {
  bridge._resetForTests();
  bridge.configure(dispatcherDeps());
  peerApi._resetForTests();
  const store = [];
  const lookups = [];
  peerApi.configure(learningDeps({ store, lookups }));

  const text = JSON.stringify(frameBody());
  const res = await callPeer({ bodyText: text, headers: signedHeaders(text, { nonce: 'ac8a-1' }) });

  assert.equal(res.out.status, 200, 'the lookup completes the call instead of a permanent 401');
  assert.equal(res.json().ok, true);
  assert.equal(lookups.length, 1, 'exactly one lookup, for the signature-verified keyid');
  assert.equal(lookups[0].id, CALLER, 'the lookup is keyed on the signature-verified keyid');
  // The coordinator's directory GET is a peer-control route: the ask MUST carry this machine's
  // credential for `assignment.coordinatorIds[0]`, never go out anonymous.
  const headers = lookups[0].options && lookups[0].options.headers;
  assert.ok(headers && typeof headers === 'object', 'the lookup is called WITH options.headers');
  assert.ok(Object.keys(headers).length > 0, 'the ask is authenticated, not anonymous');
  assert.equal(headers['x-ctm-peer'], COORDINATOR, 'the credential is built for the pinned coordinator id');
  assert.match(String(headers.authorization || ''), /^Bearer \S+$/, 'a bearer credential is presented');
  assert.equal(store.length, 1, 'the issued row was written through applyMemberUpsert');
  assert.equal(store[0].peer.memberKey, callerIdentity.memberKey);

  // The learned row is durable: a second call performs no further lookup.
  const second = await callPeer({ bodyText: text, headers: signedHeaders(text, { nonce: 'ac8a-2' }) });
  assert.equal(second.json().ok, true);
  assert.equal(lookups.length, 1, 'a held key is never re-learned');
});

test('a keyid the pool does not list is 401 with ZERO lookups', async () => {
  bridge._resetForTests();
  bridge.configure(dispatcherDeps());
  peerApi._resetForTests();
  const lookups = [];
  // The pool lists ONLY the caller, so OTHER is not a member at all.
  peerApi.configure(learningDeps({ lookups, store: [] }));

  const text = JSON.stringify(frameBody());
  const res = await callPeer({ bodyText: text, headers: signedHeaders(text, { keyid: OTHER, nonce: 'ac8b-1' }) });

  assert.equal(res.out.status, 401);
  assert.equal(res.json().code, 'peer_sig_unknown_key');
  assert.equal(lookups.length, 0, 'a non-member never triggers a coordinator lookup');
});

test('10 concurrent calls make ONE lookup, and a miss is negative-cached for 60 s', async () => {
  bridge._resetForTests();
  bridge.configure(dispatcherDeps());
  peerApi._resetForTests();

  // --- single-flight: the lookup is held open until all ten callers have joined it.
  const lookups = [];
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  // The barrier is CAUSAL, not a sleep: every caller that reaches the ask arms the per-caller budget
  // timer in `_withinBudget`, and joining the ONE in-flight flight happens before that. So "ten timers
  // armed" is exactly "ten callers are parked on the shared dial" — no wall clock is consulted.
  let armed = 0;
  peerApi.configure({
    ...learningDeps({
      store: [],
      lookups,
      lookupMember: async (id) => {
        lookups.push(id);
        await gate;
        return { ok: true, member: issuedMember(id, callerIdentity.memberKey) };
      },
    }),
    setTimeoutFn: () => { armed += 1; return { unref() {} }; },
    clearTimeoutFn: () => {},
  });
  const text = JSON.stringify(frameBody());
  const calls = Array.from({ length: 10 }, (_, index) => callPeer({
    bodyText: text,
    headers: signedHeaders(text, { nonce: `ac8c-concurrent-${index}` }),
  }));
  // Every caller has joined the ONE in-flight flight before the dial is allowed to answer.
  await waitFor(() => armed === 10, { label: 'all ten callers parked on the shared dial' });
  release();
  const results = await Promise.all(calls);
  for (const res of results) {
    assert.equal(res.out.status, 200, 'every single-flight joiner is past signature verification');
    const body = res.json();
    // The dispatcher's OWN in-flight cap (4 per machine) is not what is under test here: every call must
    // have got PAST the learn (a race here would answer peer_sig_unknown_key), whatever it then did.
    const code = body.ok === true ? '' : String((body.error && body.error.code) || '');
    assert.notEqual(code, 'peer_sig_unknown_key', 'no joiner fell back to the unknown-key 401');
    assert.ok(body.ok === true || code === 'hub_busy', `unexpected dispatch outcome: ${JSON.stringify(body)}`);
  }
  assert.equal(lookups.length, 1, 'ten concurrent calls collapse into ONE coordinator lookup');

  // --- negative cache: a MISS is not retried within NEGATIVE_TTL_MS (injected clock).
  let clock = 1_000_000;
  peerApi._resetForTests();
  const missLookups = [];
  peerApi.configure(learningDeps({
    store: [],
    now: () => clock,
    lookupMember: async (id) => {
      missLookups.push(id);
      return { ok: false, code: 'directory_member_unknown' };
    },
  }));
  let res = await callPeer({ bodyText: text, headers: signedHeaders(text, { nonce: 'ac8c-miss-1' }) });
  assert.equal(res.out.status, 401);
  assert.equal(res.json().code, 'peer_sig_unknown_key');
  assert.deepEqual(missLookups, [CALLER]);

  clock = 1_000_000 + 59_000; // still inside the 60 s window
  res = await callPeer({ bodyText: text, headers: signedHeaders(text, { nonce: 'ac8c-miss-2' }) });
  assert.equal(res.json().code, 'peer_sig_unknown_key');
  assert.equal(missLookups.length, 1, 'a miss suppresses a second lookup inside NEGATIVE_TTL_MS');

  clock = 1_000_000 + 60_001; // past the window: the next call may ask again
  res = await callPeer({ bodyText: text, headers: signedHeaders(text, { nonce: 'ac8c-miss-3' }) });
  assert.equal(res.json().code, 'peer_sig_unknown_key');
  assert.equal(missLookups.length, 2, 'the negative entry expires and the ask is allowed again');
});

test('a lookup slower than the request deadline is 401 and never hangs', async () => {
  bridge._resetForTests();
  bridge.configure(dispatcherDeps());
  peerApi._resetForTests();
  // The budget timer is INJECTED, so the test expires the deadline itself: the refusal is proven by the
  // deadline path with no reliance on a real (short) time budget, and the wait is a causal barrier.
  const timers = [];
  peerApi.configure({
    ...learningDeps({
      store: [],
      // A coordinator that never answers: the ask MUST be bounded by the frame's own deadline.
      lookupMember: () => new Promise(() => {}),
    }),
    setTimeoutFn: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
    clearTimeoutFn: () => {},
  });

  const text = JSON.stringify(frameBody({ deadlineMs: 40 }));
  const pending = callPeer({ bodyText: text, headers: signedHeaders(text, { nonce: 'ac8d-1' }) });
  await waitFor(() => timers.length === 1, { label: 'the ask armed its deadline timer' });
  assert.equal(timers[0].ms, 40, 'the ask is bounded by the FRAME\'s own deadlineMs');
  timers[0].fn(); // ...and the frame's deadline expires
  const res = await pending;
  assert.equal(res.out.status, 401, 'the deadline expiry is a refusal, not a hang');
  assert.equal(res.json().code, 'peer_sig_unknown_key');
  peerApi._resetForTests(); // drop the never-resolving in-flight entry
});

test('a FAILED row write is a refusal — 401 with exactly one lookup', async () => {
  bridge._resetForTests();
  bridge.configure(dispatcherDeps());
  peerApi._resetForTests();
  const store = [];
  const lookups = [];
  const upserts = [];
  // The coordinator ANSWERS with the key, but the row write throws: the key is proved, yet the
  // registry still holds no row, so `_callerRow(keyid)` cannot resolve it and the call is refused.
  // The learned row converges on the next pull.
  peerApi.configure(learningDeps({ store, lookups, upserts, upsertThrows: true }));

  const text = JSON.stringify(frameBody());
  const res = await callPeer({ bodyText: text, headers: signedHeaders(text, { nonce: 'ac8e-1' }) });

  assert.equal(res.out.status, 401, 'a write that failed cannot complete the call');
  assert.equal(res.json().code, 'peer_sig_unknown_key');
  assert.equal(lookups.length, 1, 'the ask still happened exactly once');
  assert.equal(upserts.length, 1, 'the writer was attempted');
  assert.equal(store.length, 0, 'no row landed in the registry');

  // ...and the miss is negative-cached, so the failed ask is not repeated on the next call.
  const second = await callPeer({ bodyText: text, headers: signedHeaders(text, { nonce: 'ac8e-2' }) });
  assert.equal(second.json().code, 'peer_sig_unknown_key');
  assert.equal(lookups.length, 1, 'a failed ask is negative-cached like a miss');
});

// ---------------------------------------------------------------------------------------------
// Double verify = replay (the wall proves, the route must NOT re-prove)
// ---------------------------------------------------------------------------------------------
//
// The pool-bearer branch of lib/auth-context.js proves a signed request and RECORDS ITS NONCE. The
// signed peer route then ran the SAME verification a second time and read its own nonce as a REPLAY,
// refusing a legitimate call. The fix memoizes the proof on the request object; these two cases pin the
// contract: ONE request object survives the wall and then the route (success, not replay), while a
// SECOND object replaying the identical headers is still refused.

const POOL_MOD_PATH = require.resolve('../lib/machine-pool');
const DB_OWNER_PATH = require.resolve('../db-owner-client');
const POPCONF_PATH = require.resolve('../lib/population-configuration');

/** Run `fn` with lib/peer-identity.js's lazy roster deps stubbed, then restore exactly (no module edit). */
function withPeerModules(stubs, fn) {
  const saved = new Map();
  for (const [p, exp] of Object.entries(stubs)) {
    saved.set(p, require.cache[p]);
    require.cache[p] = { id: p, filename: p, loaded: true, exports: exp };
  }
  try { return fn(); } finally {
    for (const [p, prev] of saved) { if (prev) require.cache[p] = prev; else delete require.cache[p]; }
  }
}

/** The three lazy deps `_rosterKeyFor`/`_rosterCoordinatorId` read, as the pool branch sees them. */
function rosterStub() {
  return {
    [POOL_MOD_PATH]: {
      TOKEN_PREFIX: 'ctmpool1_',
      getMachinePool: () => ({
        isMember: (id) => id === CALLER, poolId: () => 'p-1', hasPool: () => true,
        token: () => POOL_TOKEN, verify: () => true, isCurrent: () => true, noteAck: () => {},
      }),
    },
    [DB_OWNER_PATH]: { listMachineRows: () => [{ instanceId: CALLER, enabled: 1, peer: { memberKey: callerIdentity.memberKey } }] },
    [POPCONF_PATH]: { currentPopulationConfiguration: () => ({ configured: true, assignment: { coordinatorIds: [CALLER] } }) },
  };
}

function bearerOf(req) {
  const match = /^bearer\s+(\S+)/i.exec(String((req && req.headers && req.headers.authorization) || ''));
  return match ? match[1] : null;
}

/** The REAL auth wall over one request object — the same call server/parts/11-authorize-ws.js makes. */
function wallProve(req) {
  return withPeerModules(rosterStub(), () =>
    resolveAuthContext(req, new URL(`http://${SELF}.test:3556${peerApi.PEER_PATH}`), {
      config: {}, env: {}, getAuthToken: bearerOf, isLocalhost: () => false,
    }));
}

test('the auth wall proves a signed frame and the ROUTE then admits it (its own nonce is not a replay)', async () => {
  bridge._resetForTests();
  bridge.configure(dispatcherDeps());
  bridge.registerOp(OP, { tier: 'none', run: async (args) => ({ echo: args }) });
  peerApi._resetForTests();
  peerApi.configure(peerDeps());

  const text = JSON.stringify(frameBody());
  const headers = signedHeaders(text, { nonce: 'rv1-wall' });
  const req = fakeReq({ body: text, headers });

  // 1. The REAL auth wall proves the caller from its Ed25519 signature — and records the nonce.
  const ctx = wallProve(req);
  assert.equal(ctx.authenticated, true, JSON.stringify(ctx));
  assert.equal(ctx.proven, true, 'the wall proved the caller from its signature');
  assert.equal(ctx.provenInstanceId, CALLER);
  req.ctmAuth = ctx; // what `_authorizeHttpRequest` assigns next

  // 2. The REAL route handler must REUSE the wall's proof — not re-verify and replay itself.
  const res = fakeRes();
  await peerApi.handlePeer(req, res);
  assert.equal(res.out.status, 200, `a wall-proved frame is admitted: ${res.out.raw.slice(0, 300)}`);
  assert.equal(res.json().ok, true);

  // 3. A DIFFERENT request object replaying the SAME headers (same nonce) is still refused: the memo is
  //    per object, so a replayed nonce reaches the nonce cache exactly as it did before the fix.
  const replay = fakeReq({ body: text, headers: { ...headers } });
  replay.ctmAuth = { authenticated: true, source: 'machine-pool', peerInstanceId: CALLER, scopes: new Set(['sync', 'peer-control']), proven: true, provenInstanceId: CALLER, keyid: CALLER };
  const replayRes = fakeRes();
  await peerApi.handlePeer(replay, replayRes);
  assert.equal(replayRes.out.status, 401, `a replayed nonce is refused: ${replayRes.out.raw.slice(0, 300)}`);
  assert.equal(replayRes.json().code, PEER_SIG_CODES.REPLAY);
});
