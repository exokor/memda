'use strict';

// The DIRECT peer lane — lib/hub-bridge-peer.js (the sender) and the `_selectAndSend` lane order.
//
// No server, no port, no real .listen(): the peer dial is a scripted fetch and the hub is a fake
// socket, exactly as tests-integration/hub-bridge-box.test.js drives the other lanes.
//
//   A non-coordinator with no hub reaches B over its first good candidate, with a SIGNED
//          POST /api/hub-bridge/peer (path, Authorization, verifyRequest-valid).
//   Candidate order lan -> row -> relay; a `http://b.localhost:3556` forward is never dialled.
//   A post-wire drop answers outcome_unknown after exactly ONE dial, and the hub is never used.
//   Every candidate pre-wire fails -> relayed through a connected hub; with no hub,
//          peer_unreachable naming each candidate's code and `hub:'down'`.
//   The lane-order table over {coordinator, non-coordinator} x {hub, none} x {peer ok,
//          pre-wire fail, post-wire fail}: a non-coordinator NEVER takes the local-origin lane.
//   CTM_PEER_DIRECT=0 -> the peer lane never runs and the old routing is byte for byte.
//   A pre-wire LAN failure is skipped for 60 s, then retried.
//   A row with a LAN pin but no key learns it from the member's own manifest, once per TTL.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { waitFor } = require('../../../tools/wait-for');
const box = require('../lib/hub-bridge-box');
const peer = require('../lib/hub-bridge-peer');
// The ask's 8-hex short ref, the same rule lib/hub-bridge.js and lib/owner-asks.js use.
const { ownerAskShortRef } = require('../lib/owner-ask-ref');
const peerTransport = require('../lib/peer-transport');
const { memberDialCandidates } = require('../lib/member-dial-candidates');
const { signRequest, verifyRequest, loadMemberIdentity } = require('../lib/peer-identity');
// The shared dial-outcome table, and the proxy walk that must consult it too.
const dialOutcome = require('../lib/dial-outcome');
const { forwardMachineHttp } = require('../lib/remote-machine-proxy');
const { startHoldServer } = require('./helpers/tcp-hold-server');

// Env is set in before()/restored in after(), never at module load, and the identity key
// this file mints lives in its own temp data dir (no in-tree writes).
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-peer-'));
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
  // fire-and-forget appends now, never mid-way through this case (a status()'s linkEvents24h moving).
  peer._resetForTests();
  await box._resetForTests();
});

// --- fakes -------------------------------------------------------------------------------------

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

function response({ status = 200, body = {}, rawText = null } = {}) {
  const text = rawText === null ? JSON.stringify(body) : rawText;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: { get: () => null },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function throwError(code) {
  return Object.assign(new Error(code), { code });
}

/**
 * A scripted dial: `handlers` is a `{url: () => response|throw}` map or a `(url, init, n)` function.
 * Every dial is recorded (`calls`) so a test can assert HOW MANY legs were tried and in what order.
 */
function dialScript(handlers) {
  const calls = [];
  const fn = async (url, init, options) => {
    calls.push({ url, init, options });
    let outcome;
    if (typeof handlers === 'function') {
      outcome = handlers(url, init, calls.length);
    } else {
      const entry = handlers[url];
      outcome = typeof entry === 'function' ? entry(url, init, calls.length) : entry;
    }
    if (outcome === undefined) throw new Error(`unscripted dial: ${url}`);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  fn.calls = calls;
  return fn;
}

function peerCallDeps(script, overrides = {}) {
  const upserts = [];
  return {
    deps: {
      peerFetch: script,
      signRequest: (input) => signRequest(input, { dataDir: tmpDir }),
      selfInstanceId: () => SELF_ID,
      poolBearer: () => 'ctmpool1_test.secret',
      upsertMachineRow: (row, opts) => { upserts.push({ row, opts }); return 1; },
      randomUUID: () => 'peer-rid-1',
      now: () => clock,
      ...overrides,
    },
    upserts,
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

// =============================================================================================
// peerCandidates (pure)
// =============================================================================================

test('a PINNED row dials lan -> row only; the relay origin stays a tunnel via', () => {
  const row = rowB({ urls: [ROW_URL, 'http://b.localhost:3556', 'http://127.0.0.1:3556', 'http://[::1]:3556'] });
  assert.deepEqual(peer.peerCandidates(row), [
    { kind: 'lan', url: LAN_URL },
    { kind: 'other', url: ROW_URL },
  ], 'no relay origin is the application endpoint when the row pins a LAN url');
});

test('a PIN-LESS row keeps lan -> row -> relay, never a *.localhost forward', () => {
  const row = rowB({ lanTls: undefined, urls: [ROW_URL, 'http://b.localhost:3556', 'http://127.0.0.1:3556', 'http://[::1]:3556'] });
  assert.deepEqual(peer.peerCandidates(row), [
    { kind: 'other', url: ROW_URL },
    { kind: 'relay', url: RELAY_URL },
  ]);
});

test('a row with no memberKey has no peer lane, and lanTls without a fingerprint contributes nothing', () => {
  assert.deepEqual(peer.peerCandidates(rowB({ peer: undefined })), []);
  assert.deepEqual(peer.peerCandidates(rowB({ peer: { memberKey: '', relayOrigins: [RELAY_URL] } })), []);
  assert.deepEqual(peer.peerCandidates(rowB({ lanTls: { urls: [LAN_URL] } })), [
    { kind: 'other', url: ROW_URL },
    { kind: 'relay', url: RELAY_URL },
  ]);
  assert.deepEqual(peer.peerCandidates(null), []);
});

test('only https lan urls count, relay entries are origins, and one origin is listed once', () => {
  const row = rowB({
    url: '',
    urls: [],
    lanTls: { fingerprint: FINGERPRINT, urls: ['http://box-b.lan.invalid:3656', LAN_URL] },
    peer: { memberKey: 'k', relayOrigins: [RELAY_URL, `${RELAY_URL}/status`, 'http://plain.example'] },
  });
  assert.deepEqual(peer.peerCandidates(row), [
    { kind: 'lan', url: LAN_URL },
  ], 'a PINNED row: only the https lan url is an application candidate');
  // The relay de-dup/order rule is unchanged — it is simply the bootstrap, so prove it on a row
  // with no pin (the only row that still dials a relay origin as an application endpoint).
  const pinless = rowB({
    url: '',
    urls: [],
    lanTls: undefined,
    peer: { memberKey: 'k', relayOrigins: [RELAY_URL, `${RELAY_URL}/status`, 'http://plain.example'] },
  });
  assert.deepEqual(peer.peerCandidates(pinless), [
    { kind: 'relay', url: RELAY_URL },
  ], 'relay entries are origins, de-duplicated, and one origin is listed once');
});

// =============================================================================================
// The signed wire call
// =============================================================================================

test('a non-coordinator with no hub reaches B over its first candidate with a verified signature', async () => {
  const script = dialScript({
    [`${LAN_URL}/api/hub-bridge/peer`]: () => response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: { stdout: 'B\n' } } }),
  });
  const { deps } = peerCallDeps(script);

  const out = await peer.peerCall({
    callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, targetRow: rowB(), deadlineMs: 5000,
  }, deps);

  assert.equal(out.ok, true);
  assert.deepEqual(out.result, { stdout: 'B\n' });
  assert.equal(script.calls.length, 1, 'exactly one dial');
  const call = script.calls[0];
  assert.equal(call.url, `${LAN_URL}/api/hub-bridge/peer`);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.options.row.instanceId, 'machine-B', 'the row rides along so peerFetch can enforce the pin');
  assert.equal(call.init.headers.authorization, 'Bearer ctmpool1_test.secret');
  assert.equal(call.init.headers['content-type'], 'application/json');
  const body = JSON.parse(call.init.body);
  assert.deepEqual(body, {
    v: 1, rid: 'peer-rid-1', target: 'machine-B', callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, deadlineMs: 5000,
  });
  // The signature is over the EXACT body, the path and the digest — A's own key verifies it.
  const selfKey = loadMemberIdentity({ dataDir: tmpDir }).memberKey;
  assert.match(call.init.headers['signature-input'], /keyid="machine-A"/);
  const verified = verifyRequest({
    method: 'POST',
    path: '/api/hub-bridge/peer',
    headers: call.init.headers,
    body: call.init.body,
    keyFor: (keyid) => (keyid === SELF_ID ? selfKey : ''),
  });
  assert.deepEqual(verified, { ok: true, keyid: SELF_ID });
});

test('callerSessionTitle reaches the serialized frame — and is absent when not given', async () => {
  const script = dialScript({
    [`${LAN_URL}/api/hub-bridge/peer`]: () => response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: {} } }),
  });
  const out = await peer.peerCall({
    callerSessionId: 'sess-1',
    callerSessionTitle: 'Fix the relay path',
    op: 'exec',
    args: {},
    targetRow: rowB(),
    deadlineMs: 1000,
  }, peerCallDeps(script).deps);

  assert.equal(out.ok, true);
  const withTitle = JSON.parse(script.calls[0].init.body);
  assert.equal(withTitle.callerSessionTitle, 'Fix the relay path',
    'the display-only title rides the frame the receiving route validates');

  // ADDITIVE: with no title the key is not written at all, so the frame is byte-identical to before.
  script.calls.length = 0;
  await peer.peerCall({ callerSessionId: 'sess-1', op: 'exec', args: {}, targetRow: rowB(), deadlineMs: 1000 }, peerCallDeps(script).deps);
  const withoutTitle = JSON.parse(script.calls[0].init.body);
  assert.equal('callerSessionTitle' in withoutTitle, false, 'no title ⇒ no key');
  // A control-character-bearing / oversized title is bounded by the ONE shared bound and control
  // characters are stripped — never a decision input, only a label.
  script.calls.length = 0;
  await peer.peerCall({
    callerSessionId: 'sess-1', callerSessionTitle: `ok\u0007${'x'.repeat(400)}`, op: 'exec', args: {}, targetRow: rowB(), deadlineMs: 1000,
  }, peerCallDeps(script).deps);
  const bounded = JSON.parse(script.calls[0].init.body).callerSessionTitle;
  assert.equal(bounded.length, 120, 'bounded to the shared TITLE_MAX');
  assert.equal(/[\u0000-\u001f\u007f]/.test(bounded), false, 'control characters stripped');
});

test('an omitted args reaches the wire as {} and a 200 bridge refusal is final, not retried', async () => {
  const script = dialScript({
    [`${LAN_URL}/api/hub-bridge/peer`]: () => response({ body: { v: 1, rid: 'peer-rid-1', ok: false, error: { code: 'hub_bridge_denied', message: 'no grant' } } }),
  });
  const { deps } = peerCallDeps(script);

  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB(), deadlineMs: 1000 }, deps);

  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'hub_bridge_denied');
  assert.equal(out.error.preWire, false, 'a 200 bridge refusal is post-wire');
  assert.equal(script.calls.length, 1);
  assert.deepEqual(JSON.parse(script.calls[0].init.body).args, {});
});

// =============================================================================================
// The peer lane keeps every
// structured field of the serving machine's refusal, so the caller can name the ask to approve.
// =============================================================================================

test('a 200 bridge refusal keeps every structured field of the serving machine error', async () => {
  // The exact shape lib/hub-bridge.js puts on its refusal `error` (`extra`, :841-848): the caller
  // needs pendingId to name the ask, servingMachine/servingName to say WHERE, callerMachine/callerName
  // to say WHO, and askExpiresAt to say how long the ask stays open. Other fields add shortRef +
  // askTitle and rewrites the sentence to the card's own `"<title>" (#<ref>)`.
  const shortRef = ownerAskShortRef('access:ask-7');
  const refusal = {
    code: 'hub_grant_required',
    message: `exec on Box B is not granted for session sess-1 (from Box A); the owner must allow "Box A wants to run commands on Box B" (#${shortRef}) in the need-you inbox — it stays open while this session keeps checking (memda_owner_ask_status with wait_s) and closes 30 min after the last check; check it with memda_owner_ask_status {"ref":"${shortRef}","machine":"Box B"} before asking the owner, and pass wait_s to wait for the decision; one Allow covers this session on every route for 1 h`,
    tier: 'exec',
    servingMachine: 'machine-B',
    servingName: 'Box B',
    callerMachine: 'machine-A',
    callerName: 'Box A',
    callerSessionId: 'sess-1',
    pendingId: 'ask-7',
    shortRef,
    askTitle: 'Box A wants to run commands on Box B',
    askExpiresAt: 1_700_000_000_000,
  };
  const script = dialScript({
    [`${LAN_URL}/api/hub-bridge/peer`]: () => response({ body: { v: 1, rid: 'peer-rid-1', ok: false, error: refusal } }),
  });
  const out = await peer.peerCall({ callerSessionId: 'sess-1', op: 'exec', args: {}, targetRow: rowB(), deadlineMs: 1000 }, peerCallDeps(script).deps);

  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'hub_grant_required');
  // The peer lane carries the NEW requester-truth sentence — the card's own
  // `"<title>" (#<ref>)` and the status-tool hint — not the retired "approve ask <id>" wording.
  assert.ok(
    out.error.message.includes(`"Box A wants to run commands on Box B" (#${shortRef})`),
    'the message names the ask the way the card does',
  );
  assert.doesNotMatch(out.error.message, /approve ask/, 'the retired bare-id wording is gone');
  assert.equal(out.error.tier, 'exec');
  assert.equal(out.error.servingMachine, 'machine-B');
  assert.equal(out.error.servingName, 'Box B');
  assert.equal(out.error.callerMachine, 'machine-A');
  assert.equal(out.error.callerName, 'Box A');
  assert.equal(out.error.callerSessionId, 'sess-1');
  assert.equal(out.error.pendingId, 'ask-7', 'the caller can name the ask without parsing the message');
  assert.equal(out.error.askExpiresAt, 1_700_000_000_000);
  assert.equal(out.error.preWire, false, 'the local post-wire marker is still set');
});

test('only scalar remote fields are copied, and a remote field never overwrites a local one', async () => {
  const script = dialScript({
    [`${LAN_URL}/api/hub-bridge/peer`]: () => response({
      body: {
        v: 1,
        rid: 'r',
        ok: false,
        error: {
          code: 'hub_grant_denied',
          message: 'no',
          preWire: true, // a remote collision with this module's own transport marker
          count: 2,
          flag: false,
          candidates: [{ url: 'https://x.invalid' }], // non-scalar — never copied
          nested: { a: 1 }, // non-scalar — never copied
        },
      },
    }),
  });
  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB(), deadlineMs: 1000 }, peerCallDeps(script).deps);

  assert.equal(out.error.preWire, false, 'the local post-wire marker wins over a remote preWire');
  assert.equal(out.error.count, 2, 'scalar number fields are copied');
  assert.equal(out.error.flag, false, 'scalar boolean fields are copied');
  assert.equal('candidates' in out.error, false, 'a non-scalar field is not copied');
  assert.equal('nested' in out.error, false, 'a non-scalar field is not copied');
});

test('peerCall never throws, and no signature means nothing is dialled', async () => {
  const script = dialScript({});
  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB() }, {
    ...peerCallDeps(script).deps,
    signRequest: () => { throw throwError('peer_identity_unavailable'); },
  });
  assert.equal(out.ok, false);
  // No usable signature ⇒ the lane has no KEY to dial with (`_call` turns the dep's fault
  // into "no value", so this is the pre-wire no-key refusal, not an internal throw).
  assert.equal(out.error.code, 'peer_no_key');
  assert.equal(out.error.preWire, true);
  assert.equal(script.calls.length, 0, 'an unsigned request is never sent');
});

// =============================================================================================
//
// One code per cause: the three distinct pre-dial failures stop collapsing into the literal
// `peer_unreachable`, which is now reserved for the one genuinely unclassified internal throw. This
// changes ONLY the code string that is reported — admission, signature verification, the candidate
// list and the retry/skip walk are untouched.
// =============================================================================================

test('a target row with no pinned peer.memberKey refuses peer_no_key, and dials nothing', async () => {
  const script = dialScript(() => response({ body: { v: 1, rid: 'r', ok: true, result: {} } }));
  const out = await peer.peerCall(
    { callerSessionId: 's', op: 'exec', targetRow: rowB({ peer: undefined, lanTls: undefined }) },
    peerCallDeps(script).deps,
  );
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'peer_no_key');
  assert.equal(out.error.preWire, true);
  assert.equal(script.calls.length, 0, 'no pinned key ⇒ nothing to dial');
});

test('a keyed row with NO non-loopback dial candidate refuses peer_no_candidate', async () => {
  const script = dialScript(() => response({ body: { v: 1, rid: 'r', ok: true, result: {} } }));
  const row = rowB({
    lanTls: undefined,
    url: 'http://127.0.0.1:3556',
    urls: ['http://127.0.0.1:3556'],
    peer: { memberKey: 'member-key-B' },
  });
  assert.deepEqual(peer.peerCandidates(row), [], 'fixture: keyed, but every dial url is loopback');
  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: row }, peerCallDeps(script).deps);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'peer_no_candidate');
  assert.equal(script.calls.length, 0, 'no candidate ⇒ nothing to dial');
});

test('candidates that all fail PRE-wire refuse peer_dial_failed, naming each code', async () => {
  const script = dialScript((url) => { throw throwError(url.startsWith(LAN_URL) ? 'ECONNREFUSED' : 'EAI_AGAIN'); });
  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB() }, peerCallDeps(script).deps);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'peer_dial_failed');
  assert.equal(out.error.preWire, true);
  assert.deepEqual(out.error.candidates, [
    { kind: 'lan', url: LAN_URL, code: 'ECONNREFUSED' },
    { kind: 'other', url: ROW_URL, code: 'EAI_AGAIN' },
  ], 'the walk is named, but under the `peer_dial_failed` cause, not one collapsed literal');
});

test('an unclassified internal fault is the ONLY peer_unreachable', async () => {
  const script = dialScript(() => response({ body: { v: 1, rid: 'r', ok: true, result: {} } }));
  const out = await peer.peerCall(
    { callerSessionId: 's', op: 'exec', targetRow: rowB() },
    peerCallDeps(script, { now: () => { throw throwError('clock_unavailable'); } }).deps,
  );
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'peer_unreachable', 'a throw this lane cannot classify keeps the literal');
  assert.equal(out.error.preWire, true);
  assert.equal(script.calls.length, 0);
});

// =============================================================================================
// fall-through order
// =============================================================================================

test('a pin-less row falls through its row url to the relay origin', async () => {
  const script = dialScript((url) => {
    if (url.startsWith(ROW_URL)) throw throwError('ECONNREFUSED');
    if (url.startsWith(RELAY_URL)) return response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: { via: 'relay' } } });
    throw new Error(`unexpected dial ${url}`);
  });
  const { deps } = peerCallDeps(script);

  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB({ lanTls: undefined }) }, deps);

  assert.equal(out.ok, true);
  assert.deepEqual(out.result, { via: 'relay' });
  assert.deepEqual(script.calls.map((call) => call.url), [
    `${ROW_URL}/api/hub-bridge/peer`,
    `${RELAY_URL}/api/hub-bridge/peer`,
  ], 'order for a pin-less row: the row url, then the relay origin');
});

test('a pinned-dial refusal (machine_tls_pin_missing on err.cause) is pre-wire and falls through', async () => {
  const buried = Object.assign(new Error('fetch failed'), { cause: throwError('machine_tls_pin_missing') });
  const script = dialScript((url) => {
    if (url.startsWith(LAN_URL)) throw buried;
    return response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: { via: 'row' } } });
  });
  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB({ peer: { memberKey: 'k' } }) }, peerCallDeps(script).deps);
  assert.equal(out.ok, true);
  assert.deepEqual(script.calls.map((call) => call.url), [
    `${LAN_URL}/api/hub-bridge/peer`,
    `${ROW_URL}/api/hub-bridge/peer`,
  ]);
});

test('peer-transport\'s own pre-secureConnect handshake deadline is pre-wire and falls through', async () => {
  // lib/peer-transport.js `_pinnedCreateConnection` hands the socket to the HTTP layer only on
  // `secureConnect`; its 10 s idle deadline (`machine_tls_handshake_timeout`) therefore fires before
  // one HTTP byte is written — the LAN connect bound this module relies on instead of a timer of its own.
  const script = dialScript((url) => {
    if (url.startsWith(LAN_URL)) throw throwError('machine_tls_handshake_timeout');
    return response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: { via: 'relay' } } });
  });
  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB() }, peerCallDeps(script).deps);

  assert.equal(out.ok, true);
  assert.deepEqual(script.calls.map((call) => call.url), [
    `${LAN_URL}/api/hub-bridge/peer`,
    `${ROW_URL}/api/hub-bridge/peer`,
  ], 'the pinned LAN dial times out pre-wire and the row url answers');
});

test('this module mints no LAN connect deadline of its own', () => {
  // The 2 s AbortController is gone on purpose: a timer here cannot prove a dial was not written, so
  // aborting one could fall through to the relay after the peer already ran the op.
  assert.equal(peer.LAN_CONNECT_MS, undefined);
  assert.deepEqual(Object.keys(peer).sort(), [
    'MANIFEST_PATH', 'NEGATIVE_TTL_MS', 'PEER_PATH', '_resetForTests',
    'peerCall', 'peerCandidates', 'peerKeyRefreshable', 'peerStatus',
  ]);
});

test('the route\'s own pre-dispatch refusals (401/403/404/409/413) advance to the next candidate', async () => {
  for (const status of [401, 403, 404, 409, 413]) {
    const script = dialScript((url) => (url.startsWith(LAN_URL)
      ? response({ status, body: { code: `http_${status}` } })
      : response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: {} } })));
    const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB() }, peerCallDeps(script).deps);
    assert.equal(out.ok, true, `${status} is pre-wire`);
    assert.equal(script.calls.length, 2, `${status} advanced to the relay origin`);
  }
});

// =============================================================================================
// One dial-outcome table
//
// The three dialers used to keep three errno lists and none treated the connect(2) errnos
// EHOSTDOWN/ENETDOWN/EADDRNOTAVAIL as "never sent": a stale LAN address ended the walk as
// outcome_unknown ("the command may have run") instead of falling through to the next candidate and
// the relay. The cases below pin the fall-through, that a genuine post-wire drop stays final,
// and pins that no errno literal set is left outside lib/dial-outcome.js.
// =============================================================================================

/** A rejection whose code is on `error.code` (the pinned lane's own shape). */
const directErrno = (code) => () => throwError(code);
/** A rejection whose code is buried on `error.cause.code` (the platform fetch's TypeError shape). */
const buriedErrno = (code) => () => Object.assign(new Error('fetch failed'), { cause: throwError(code) });

test('a peer-lane EHOSTDOWN dial (direct or buried on cause) falls through to the relay', async () => {
  for (const makeError of [directErrno('EHOSTDOWN'), buriedErrno('EHOSTDOWN')]) {
    // The negative cache skips a just-failed candidate for 60 s, so clear it between iterations.
    peer._resetForTests();
    const script = dialScript((url) => {
      if (url.startsWith(ROW_URL)) throw makeError();
      return response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: { via: 'relay' } } });
    });
    // A PINNED row dials its
    // LAN/row addresses only — its relay origin stays a tunnel via, not an application endpoint. So
    // the "does the walk reach the relay?" proof must use a row with NO pin, where the relay IS a
    // candidate (the bootstrap) — the same shape the fall-through case uses. The ENETDOWN case below keeps
    // the pinned row's lan -> row fall-through.
    const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB({ lanTls: undefined }) }, peerCallDeps(script).deps);

    assert.equal(out.ok, true, 'EHOSTDOWN is pre-wire: the walk must reach the relay');
    assert.deepEqual(out.result, { via: 'relay' });
    assert.deepEqual(script.calls.map((call) => call.url), [
      `${ROW_URL}/api/hub-bridge/peer`,
      `${RELAY_URL}/api/hub-bridge/peer`,
    ], 'order for a pin-less row, and the relay IS tried after EHOSTDOWN');
  }
});

test('ENETDOWN and EADDRNOTAVAIL are pre-wire on the peer lane too', async () => {
  for (const code of ['ENETDOWN', 'EADDRNOTAVAIL']) {
    peer._resetForTests(); // the negative cache would otherwise skip the candidate the last pass failed
    const script = dialScript((url) => (url.startsWith(LAN_URL)
      ? throwError(code)
      : response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: { via: 'row' } } })));
    const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB() }, peerCallDeps(script).deps);
    assert.equal(out.ok, true, `${code} is pre-wire`);
    assert.equal(script.calls.length, 2, `${code} advanced to the next candidate`);
  }
});

/** The row the proxy walk dials: NO lanTls pin, so its two public addresses stay dialable. */
function proxyRow() {
  return {
    instanceId: 'machine-B',
    displayName: 'Box B',
    url: 'http://box-b.example:3556',
    urls: ['http://box-b.example:3556', 'https://b.r.example'],
  };
}

test('the proxy walk falls through a pre-wire dial failure on a NON-GET request too', async () => {
  for (const code of ['EHOSTDOWN', 'ENETDOWN', 'EADDRNOTAVAIL']) {
    const dials = [];
    const result = await forwardMachineHttp({
      machine: proxyRow(),
      pathname: '/api/hub-bridge/relay',
      method: 'POST',
      body: '{"target":"machine-B"}',
      deps: {
        env: {},
        buildPeerControlHeaders: () => ({ 'x-ctm-peer': 'tok' }),
        fetchImpl: async (url) => {
          dials.push(url);
          if (dials.length === 1) throw throwError(code);
          return response({ status: 200, body: { v: 1, rid: 'r', ok: true, result: { relayed: true } } });
        },
      },
    });
    assert.equal(result.ok, true, `${code} is pre-wire, so a POST may walk to the row's next address`);
    assert.equal(result.status, 200);
    assert.equal(dials.length, 2, `${code} advanced to the second candidate`);
  }
});

test('ECONNRESET after the request write stays outcome_unknown (final) on the peer lane', async () => {
  const script = dialScript((url) => {
    if (url.startsWith(LAN_URL)) throw throwError('ECONNRESET');
    throw new Error(`a post-wire failure is final: the walk must not dial ${url}`);
  });
  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB() }, peerCallDeps(script).deps);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'outcome_unknown');
  assert.equal(out.error.preWire, false);
  assert.equal(script.calls.length, 1, 'exactly one dial — a reset may have run the op');
});

test('dial-outcome: the module classifies by code, by cause, and by status; never throws', () => {
  // The shared table carries the union of the old lists plus the three connect(2) errnos.
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'EHOSTDOWN', 'ENETDOWN', 'EADDRNOTAVAIL']) {
    assert.equal(dialOutcome.classifyDialError(throwError(code)), 'pre_wire', `${code} is pre-wire`);
  }
  // Errnos that can also arise after a write stay post-wire.
  for (const code of ['ECONNRESET', 'EPIPE', 'ETIMEDOUT']) {
    assert.equal(dialOutcome.classifyDialError(throwError(code)), 'post_wire', `${code} stays post-wire`);
  }
  assert.equal(dialOutcome.classifyDialError(Object.assign(new Error('fetch failed'), { cause: throwError('EHOSTDOWN') })), 'pre_wire');
  assert.equal(dialOutcome.dialErrorCode(Object.assign(new Error('fetch failed'), { cause: throwError('EHOSTDOWN') })), 'EHOSTDOWN');
  assert.equal(dialOutcome.classifyDialError(undefined), 'post_wire');
  assert.equal(dialOutcome.classifyDialError(null), 'post_wire');
  assert.equal(dialOutcome.dialErrorCode('nope'), '');
  for (const status of [401, 403, 404, 409, 413]) assert.equal(dialOutcome.classifyDialStatus(status), 'pre_wire', `${status} is a route refusal`);
  for (const status of [200, 500, 0, undefined]) assert.equal(dialOutcome.classifyDialStatus(status), 'answered');
});

test('no errno literal set is left outside lib/dial-outcome.js in the three dialers', () => {
  const libDir = path.join(__dirname, '..', 'lib');
  for (const rel of ['hub-bridge-peer.js', 'remote-machine-proxy.js', 'peer-path.js']) {
    const source = fs.readFileSync(path.join(libDir, rel), 'utf8');
    assert.equal(source.includes("'ECONNREFUSED'"), false, `${rel} must not carry its own errno list`);
  }
  const shared = fs.readFileSync(path.join(libDir, 'dial-outcome.js'), 'utf8');
  assert.equal(shared.includes("'ECONNREFUSED'"), true, 'the one errno list lives in lib/dial-outcome.js');
});

// =============================================================================================
// post-wire is final
// =============================================================================================
test('a post-wire drop answers outcome_unknown after exactly ONE dial, with the hub never used', async () => {
  const script = dialScript((url) => {
    if (url.startsWith(LAN_URL)) throw throwError('ECONNRESET');
    throw new Error(`the peer lane must not try ${url} after the wire`);
  });
  const peerCall = (request) => peer.peerCall(request, peerCallDeps(script).deps);

  box.configure(makeDeps({
    isCoordinator: () => false,
    peerRows: () => [rowB()],
    peerCall,
    localMembers: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
    runLocalOp: async () => { throw new Error('the local-origin lane must never run here'); },
  }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' });

  const result = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'Box B', deadlineMs: 5000 });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'outcome_unknown');
  assert.equal(result.error.preWire, undefined, 'the caller-visible error carries no preWire marker');
  assert.match(result.error.message, /the request reached/);
  assert.equal(script.calls.length, 1, 'exactly one dial, never replayed');
  assert.equal(ws.sent.length, 0, 'the hub send path is never reached');
  assert.equal(box.pendingCount(), 0);
});

// =============================================================================================
// pre-wire failure on every candidate
// =============================================================================================

test('every candidate pre-wire fails + a connected hub -> the relay carries a relayable op', async () => {
  const script = dialScript(() => { throw throwError('ECONNREFUSED'); });
  box.configure(makeDeps({
    isCoordinator: () => false,
    peerRows: () => [rowB()],
    peerCall: (request) => peer.peerCall(request, peerCallDeps(script).deps),
  }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' });

  const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'machine-B' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].op, 'relay.exec');
  assert.deepEqual(ws.sent[0].args, { target: 'machine-B', args: { command: 'hostname' } });
  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { stdout: 'relayed\n' } });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(result.result, { stdout: 'relayed\n' });
});

test('every candidate pre-wire fails + no hub -> peer_unreachable naming each code, hub down', async () => {
  const script = dialScript((url) => { throw throwError(url.startsWith(LAN_URL) ? 'ECONNREFUSED' : 'EAI_AGAIN'); });
  box.configure(makeDeps({
    isCoordinator: () => false,
    peerRows: () => [rowB()],
    peerCall: (request) => peer.peerCall(request, peerCallDeps(script).deps),
  }));

  const result = await box.call({ callerSessionId: 'sess-1', op: 'exec', machine: 'Box B' });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'peer_unreachable');
  assert.equal(result.error.hub, 'down');
  assert.deepEqual(result.error.candidates, [
    { kind: 'lan', url: LAN_URL, code: 'ECONNREFUSED' },
    { kind: 'other', url: ROW_URL, code: 'EAI_AGAIN' },
  ], 'a PINNED row names its lan/row attempts only — the relay origin is not an application endpoint');
  assert.match(result.error.message, /Box B is not reachable directly/);
  // A member call is not a "no hub control link" refusal any more.
  assert.notEqual(result.error.code, 'hub_unreachable');
});

test('a non-relayable op (session.search) is carried by the peer lane, and its failure names the hub as connected', async () => {
  const script = dialScript(() => { throw throwError('ECONNREFUSED'); });
  box.configure(makeDeps({
    isCoordinator: () => false,
    peerRows: () => [rowB()],
    peerCall: (request) => peer.peerCall(request, peerCallDeps(script).deps),
  }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' });

  const result = await box.call({ callerSessionId: 's', op: 'session.search', args: { q: 'x' }, machine: 'Box B' });

  assert.equal(result.error.code, 'peer_unreachable');
  assert.equal(result.error.hub, 'connected');
  assert.equal(ws.sent.length, 0, 'a non-relayable op sends no relay frame');
});

// =============================================================================================
// The lane-order table
// =============================================================================================

const PEER_OUTCOMES = {
  ok: { ok: true, result: { stdout: 'peer\n' } },
  pre: { ok: false, error: { code: 'peer_unreachable', message: 'Box B is not reachable directly: lan … → ECONNREFUSED', candidates: [{ kind: 'lan', url: LAN_URL, code: 'ECONNREFUSED' }], preWire: true } },
  post: { ok: false, error: { code: 'outcome_unknown', message: 'the request reached …', preWire: false } },
};

/**
 * `peerRow` is whether this machine has a peer row for
 * the name at all — the whole point of the corrected gate:
 *
 *   * a COORDINATOR keeps today's order, and its peer lane is never consulted;
 *   * a non-coordinator WITH a peer row runs the peer lane first, and only a PRE-WIRE failure takes it
 *     off the local-origin lane (dialling a forward it cannot serve is the dead-forward mistake);
 *   * a non-coordinator with NO peer row (or the flag off, covered in its own test) never enters the
 *     peer lane, so it keeps the local-origin lane exactly as it had it — which is why
 *     tests-integration/hub-bridge-box.test.js and hub-bridge-two-instance.test.js need no change.
 */
const LANE_TABLE = [];
for (const coordinator of [true, false]) {
  for (const hub of [true, false]) {
    for (const outcome of ['ok', 'pre', 'post', 'none']) {
      const withRow = outcome !== 'none';
      const attempted = !coordinator && withRow;
      const localEligible = coordinator || !attempted; // the corrected gate
      LANE_TABLE.push({
        name: `${coordinator ? 'coordinator' : 'non-coordinator'} / ${hub ? 'hub connected' : 'no hub'} / ${
          withRow ? `peer ${outcome}` : 'no peer row'}`,
        coordinator,
        hub,
        outcome,
        withRow,
        expectPeer: attempted,
        // The local-origin lane also needs `hubs.length === 0` (its own pre-existing guard).
        expectLocal: localEligible && !hub,
        // The relay carries a relayable op through a connected hub once the peer lane is out of the
        // way: for a coordinator or a row-less call always, for an attempted peer lane only after a
        // pre-wire failure (post-wire is final, never relayed).
        expectRelay: hub && (localEligible || outcome === 'pre'),
      });
    }
  }
}

for (const row of LANE_TABLE) {
  test(`lane order: ${row.name}`, async () => {
    const peerCalls = [];
    const localCalls = [];
    const verdict = { ok: true, result: { via: 'local' } };
    box.configure(makeDeps({
      isCoordinator: () => row.coordinator,
      peerRows: () => (row.withRow ? [rowB()] : []),
      peerCall: async (request) => { peerCalls.push(request); return PEER_OUTCOMES[row.outcome]; },
      localMembers: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
      localSession: async () => ({ id: 'sess-1' }),
      runLocalOp: async (...args) => { localCalls.push(args); return verdict; },
    }));
    const ws = new FakeHubSocket();
    if (row.hub) box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' });

    const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'Box B', deadlineMs: 5000 });
    await new Promise((resolve) => setImmediate(resolve));

    if (row.expectRelay) {
      assert.equal(ws.sent.length, 1, 'the relay leg was the one used');
      assert.equal(ws.sent[0].op, 'relay.exec');
      box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { via: 'relay' } });
    } else {
      assert.equal(ws.sent.length, 0, 'no hub frame was sent');
    }
    const result = await pending;

    assert.equal(peerCalls.length, row.expectPeer ? 1 : 0, 'peer lane invocations');
    assert.equal(localCalls.length, row.expectLocal ? 1 : 0, 'local-origin lane invocations');
    assert.equal(ws.sent.length, row.expectRelay ? 1 : 0, 'relay invocations');

    if (row.expectPeer && row.outcome === 'ok') {
      assert.equal(result.ok, true);
      assert.deepEqual(result.result, { stdout: 'peer\n' });
    } else if (row.expectPeer && row.outcome === 'post') {
      assert.equal(result.error.code, 'outcome_unknown');
    } else if (row.expectPeer && row.outcome === 'pre' && !row.hub) {
      assert.equal(result.error.code, 'peer_unreachable');
      assert.equal(result.error.hub, 'down');
    } else if (row.expectPeer && row.outcome === 'pre' && row.hub) {
      assert.equal(result.ok, true, 'the relay carried it after the peer lane failed pre-wire');
    } else if (row.expectLocal) {
      assert.deepEqual(result, verdict);
    } else {
      assert.equal(result.ok, true);
      assert.deepEqual(result.result, { via: 'relay' });
    }
  });
}

// =============================================================================================
// The flag restores the old routing exactly
// =============================================================================================

test('CTM_PEER_DIRECT=0 runs no peer lane and keeps the local-origin lane', async () => {
  process.env.CTM_PEER_DIRECT = '0';
  try {
    const peerCalls = [];
    const localCalls = [];
    const verdict = { ok: true, result: { local: true } };
    box.configure(makeDeps({
      // Even a machine the assignment does NOT name as coordinator keeps its old lane with the
      // flag off: nothing in this function changes at all.
      isCoordinator: () => false,
      peerRows: () => [rowB()],
      peerCall: async (request) => { peerCalls.push(request); return PEER_OUTCOMES.ok; },
      localMembers: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
      localSession: async () => ({ id: 'sess-1' }),
      runLocalOp: async (...args) => { localCalls.push(args); return verdict; },
    }));

    const result = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'true' }, machine: 'Box B' });

    assert.deepEqual(result, verdict);
    assert.equal(peerCalls.length, 0, 'the peer lane never runs with the flag off');
    assert.equal(localCalls.length, 1, 'the local-origin lane keeps its old guard');
  } finally {
    process.env.CTM_PEER_DIRECT = '1';
  }
});

test('with the flag off a member call with no hub and no local lane keeps today\'s refusal', async () => {
  process.env.CTM_PEER_DIRECT = '0';
  try {
    box.configure(makeDeps({ isCoordinator: () => true, peerRows: () => [rowB()] }));
    const result = await box.call({ callerSessionId: 'sess-1', op: 'exec', machine: 'Box B' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'hub_unreachable');
    assert.equal(result.error.message, 'no hub control link');
  } finally {
    process.env.CTM_PEER_DIRECT = '1';
  }
});

// =============================================================================================
// The negative cache
// =============================================================================================

test('a pre-wire LAN failure skips LAN for 60 s, then retries it', async () => {
  const script = dialScript((url) => {
    if (url.startsWith(LAN_URL)) throw throwError('ECONNREFUSED');
    return response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: { via: 'relay' } } });
  });
  const { deps } = peerCallDeps(script);
  const url = (call) => call.url;
  // A LAN-first row: its only pre-wire candidates are the pinned LAN url and its own row url, so the
  // fall-through is exactly "LAN, row".
  const lanFirst = rowB();

  await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: lanFirst }, deps);
  assert.deepEqual(script.calls.map(url), [`${LAN_URL}/api/hub-bridge/peer`, `${ROW_URL}/api/hub-bridge/peer`]);

  // 1 s later: the LAN candidate is still skipped, so the row url is the FIRST dial.
  clock += 1000;
  await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: lanFirst }, deps);
  assert.deepEqual(script.calls.slice(2).map(url), [`${ROW_URL}/api/hub-bridge/peer`]);

  // Past the TTL: LAN is tried again, first.
  clock += peer.NEGATIVE_TTL_MS;
  await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: lanFirst }, deps);
  assert.deepEqual(script.calls.slice(3).map(url), [`${LAN_URL}/api/hub-bridge/peer`, `${ROW_URL}/api/hub-bridge/peer`]);
});

test('a candidate that answered is never skipped, and peerStatus reports the cache state', async () => {
  const script = dialScript(() => response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: {} } }));
  const { deps } = peerCallDeps(script);
  await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB() }, deps);

  const status = peer.peerStatus();
  assert.equal(status.length, 1);
  assert.equal(status[0].instanceId, 'machine-B');
  assert.equal(status[0].displayName, 'Box B');
  assert.equal(status[0].keyPinned, true);
  assert.deepEqual(status[0].candidates.map((entry) => [entry.kind, entry.url, entry.skipUntil, entry.lastError]), [
    ['lan', LAN_URL, 0, ''],
    ['other', ROW_URL, 0, ''],
  ], 'a PINNED row reports its application candidates only');
  assert.equal(status[0].candidates[0].lastOkAt, clock);

  clock += 1000;
  await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB() }, deps);
  assert.equal(script.calls.length, 2, 'a candidate that answered is tried again immediately');
});

test('status() carries the additive peers key when the lane has something to report', async () => {
  box.configure(makeDeps({ peerStatus: () => [{ instanceId: 'machine-B', displayName: 'Box B', keyPinned: true, candidates: [] }] }));
  const view = await box.status();
  assert.deepEqual(view.peers, [{ instanceId: 'machine-B', displayName: 'Box B', keyPinned: true, candidates: [] }]);
  assert.equal(view.role, 'none', 'the pre-existing keys keep their meaning');
});

test('status() carries NO peers key while the lane is empty (old bodies stay byte-identical)', async () => {
  // The default (nothing has entered the lane) and a faulting reader both leave the key ABSENT — an
  // exact-body reader (and every pre-existing test) then sees the body it always did.
  box.configure(makeDeps());
  const empty = await box.status();
  assert.equal(Object.prototype.hasOwnProperty.call(empty, 'peers'), false);
  assert.deepEqual(await box.status({ session: '' }), empty, 'a bare status() is unchanged in shape');

  box.configure(makeDeps({ peerStatus: () => { throw new Error('boom'); } }));
  const faulted = await box.status();
  assert.equal(Object.prototype.hasOwnProperty.call(faulted, 'peers'), false, 'a faulting reader never throws');
});

test('a status whose peer reader is unwired carries no peers key either', async () => {
  box.configure(makeDeps({ peerStatus: undefined }));
  const view = await box.status();
  assert.equal(Object.prototype.hasOwnProperty.call(view, 'peers'), false);
});

// =============================================================================================
// Learn a member's key over its own pinned LAN channel
// =============================================================================================

test('a row with a LAN pin and no key learns it from the member\'s own manifest, once per TTL', async () => {
  const keyless = rowB({ peer: undefined });
  let manifests = 0;
  const script = dialScript((url) => {
    if (url.endsWith('/api/instance/manifest')) {
      manifests += 1;
      return response({
        body: {
          instanceId: 'machine-B',
          peer: { memberKey: 'learned-key', relayOrigins: [RELAY_URL] },
        },
      });
    }
    return response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: { via: 'lan' } } });
  });
  const { deps, upserts } = peerCallDeps(script);

  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: keyless }, deps);
  assert.equal(out.ok, true);
  assert.deepEqual(script.calls.map((call) => call.url), [
    `${LAN_URL}/api/instance/manifest`,
    `${LAN_URL}/api/hub-bridge/peer`,
  ]);
  assert.equal(upserts.length, 1, 'the learned key is persisted through the owner proxy');
  assert.deepEqual(upserts[0].opts, { peerSource: 'manifest' }, 'the manifest is the one source allowed to pin');
  assert.equal(upserts[0].row.instanceId, 'machine-B');
  assert.deepEqual(upserts[0].row.peer, { memberKey: 'learned-key', relayOrigins: [RELAY_URL] });
  assert.equal(peer.peerStatus()[0].keyPinned, true);
  assert.equal(peer.peerKeyRefreshable(keyless), true);
  assert.equal(peer.peerKeyRefreshable(rowB()), false);

  // Inside the TTL the probe is not repeated: the row is keyless again, so the lane has no candidate.
  const again = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: keyless }, deps);
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'peer_no_key', 'a keyless row is peer_no_key, not the collapsed literal');
  assert.equal(manifests, 1, 'at most one manifest probe per target per NEGATIVE_TTL_MS');

  // Past the TTL the probe runs again.
  clock += peer.NEGATIVE_TTL_MS;
  await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: keyless }, deps);
  assert.equal(manifests, 2);
});

test('a manifest that names another machine is not evidence about this one', async () => {
  const script = dialScript((url) => (url.endsWith('/api/instance/manifest')
    ? response({ body: { instanceId: 'machine-C', peer: { memberKey: 'wrong-key' } } })
    : response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: {} } })));
  const { deps, upserts } = peerCallDeps(script);

  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB({ peer: undefined }) }, deps);

  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'peer_no_key', 'still keyless ⇒ peer_no_key');
  assert.equal(upserts.length, 0, 'a manifest for another machine pins nothing');
});

test('the box lane enters the peer lane for a refreshable row, so two boxes need no hub', async () => {
  const keyless = rowB({ peer: undefined });
  const script = dialScript((url) => (url.endsWith('/api/instance/manifest')
    ? response({ body: { instanceId: 'machine-B', peer: { memberKey: 'learned-key' } } })
    : response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: { via: 'manifest-then-peer' } } })));
  box.configure(makeDeps({
    isCoordinator: () => false,
    peerRows: () => [keyless],
    peerCall: (request) => peer.peerCall(request, peerCallDeps(script).deps),
  }));

  const result = await box.call({ callerSessionId: 'sess-1', op: 'exec', machine: 'machine-B' });

  assert.equal(result.ok, true);
  assert.deepEqual(result.result, { via: 'manifest-then-peer' });
});

// =============================================================================================
// The observed pin
// =============================================================================================

// Synthetic values only (no real address, no real digest): a pin the row does NOT hold yet, and one
// it does, so "the manifest wins" and "an invalid block changes nothing" are both readable.
const OBSERVED_PIN = { fingerprint: 'b'.repeat(64), urls: ['https://box-b.observed.invalid:3656'] };
const STORED_PIN = { fingerprint: FINGERPRINT, urls: [LAN_URL] };

/** One manifest read that pins a key (so `_refreshKeyFromManifest` persists) with `lanTls` as given. */
function manifestDial(lanTls) {
  return dialScript((url) => (url.endsWith('/api/instance/manifest')
    ? response({
      body: {
        instanceId: 'machine-B',
        peer: { memberKey: 'learned-key', relayOrigins: [RELAY_URL] },
        ...(lanTls === undefined ? {} : { lanTls }),
      },
    })
    : response({ body: { v: 1, rid: 'peer-rid-1', ok: true, result: {} } })));
}

test('_refreshKeyFromManifest persists the manifest\'s own VALID lanTls over the stored row value', async () => {
  const { deps, upserts } = peerCallDeps(manifestDial(OBSERVED_PIN));

  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB({ peer: undefined }) }, deps);

  assert.equal(out.ok, true);
  assert.equal(upserts.length, 1, 'the key refresh still writes once');
  assert.deepEqual(upserts[0].row.lanTls, OBSERVED_PIN, 'the pin the member published for itself wins');

  // With THAT persisted row, the pinned LAN url is the FIRST dial candidate — asserted on the
  // row this test persisted, not on a hand-built one.
  const candidates = memberDialCandidates(upserts[0].row);
  assert.equal(candidates[0].kind, 'lan');
  assert.equal(candidates[0].url, OBSERVED_PIN.urls[0]);
});

test('an absent or invalid manifest lanTls leaves the stored row value in place', async () => {
  const cases = [
    ['absent', undefined],
    ['a non-64-hex fingerprint', { fingerprint: 'not-a-pin', urls: [OBSERVED_PIN.urls[0]] }],
    ['an http (plaintext) url', { fingerprint: OBSERVED_PIN.fingerprint, urls: ['http://box-b.observed.invalid:3656'] }],
    ['no urls at all', { fingerprint: OBSERVED_PIN.fingerprint, urls: [] }],
  ];
  for (const [label, lanTls] of cases) {
    peer._resetForTests();
    const { deps, upserts } = peerCallDeps(manifestDial(lanTls));
    await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB({ peer: undefined }) }, deps);
    assert.equal(upserts.length, 1, `${label}: the key is still learned (the manifest is otherwise usable)`);
    assert.deepEqual(upserts[0].row.lanTls, STORED_PIN, `${label}: the stored pin is left alone`);
  }
});

// ---------------------------------------------------------------------------------------------
// The manifest's SPKI rides WITH the fingerprint it proves
// ---------------------------------------------------------------------------------------------

test('_refreshKeyFromManifest persists a VALID manifest spki beside its fingerprint', async () => {
  const spki = 'c'.repeat(64);
  const { deps, upserts } = peerCallDeps(manifestDial({ ...OBSERVED_PIN, spki }));

  const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB({ peer: undefined }) }, deps);

  assert.equal(out.ok, true);
  assert.equal(upserts.length, 1, 'the key refresh still writes once');
  assert.deepEqual(upserts[0].row.lanTls, { ...OBSERVED_PIN, spki }, 'the SPKI pin persists through the SAME registry call');
  assert.equal(upserts[0].row.lanTls.spki, spki, 'and it is the manifest\'s own value');
});

test('an uppercase manifest spki is normalized to lowercase, not dropped', async () => {
  // `normalizeLanTlsBlock` lowercases before the 64-hex test, so this is the SAME pin, spelled the
  // store's way — the block is never kept carrying uppercase.
  const spki = `${'D'.repeat(64)}`;
  const { deps, upserts } = peerCallDeps(manifestDial({ ...OBSERVED_PIN, spki }));

  await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB({ peer: undefined }) }, deps);

  assert.equal(upserts[0].row.lanTls.spki, spki.toLowerCase());
});

test('a malformed manifest spki is DROPPED, leaving the legacy {fingerprint, urls} block', async () => {
  const cases = [
    ['absent', undefined],
    ['a 63-char digest', 'c'.repeat(63)],
    ['a non-hex digest', 'z'.repeat(64)],
    ['a non-string value', 12345],
  ];
  for (const [label, spki] of cases) {
    peer._resetForTests();
    const { deps, upserts } = peerCallDeps(manifestDial({ ...OBSERVED_PIN, spki }));

    const out = await peer.peerCall({ callerSessionId: 's', op: 'exec', targetRow: rowB({ peer: undefined }) }, deps);

    assert.equal(out.ok, true, `${label}: the refresh still succeeds`);
    assert.deepEqual(upserts[0].row.lanTls, OBSERVED_PIN, `${label}: no spki key is written`);
    assert.equal(Object.prototype.hasOwnProperty.call(upserts[0].row.lanTls, 'spki'), false, `${label}: the key is absent, never undefined`);
  }
});

// =============================================================================================

// The loopback TEST SEAM lib/peer-transport.js exposes (`isLanHost`): the physical black hole below
// answers on 127.0.0.1, so the transport is told that loopback IS the private LAN address under test.
// The REAL clock is used too — the walk's own budget arithmetic is what this file is about
// (tests/peer-dial-budget.test.js drives the same fixture end to end).
const SEAM_HOST = '127.0.0.1';
const seamLanHost = (hostname) => hostname === SEAM_HOST;

test('a black-holed candidate fails PRE-wire, so the box lane still carries the op to the relay', async () => {
  const hold = await startHoldServer({ host: SEAM_HOST });
  try {
    const blackHoleOrigin = `https://${SEAM_HOST}:${hold.port}`;
    // The row's ONLY dial candidate is that black hole: no row url, no relay origin of its own.
    const row = rowB({ url: '', urls: [], lanTls: { fingerprint: FINGERPRINT, urls: [blackHoleOrigin] }, peer: { memberKey: 'member-key-B' } });
    assert.deepEqual(peer.peerCandidates(row), [{ kind: 'lan', url: blackHoleOrigin }], 'fixture: exactly the black-holed candidate');

    const realDial = (url, init, options) => peerTransport.peerFetch(url, init, { ...options, isLanHost: seamLanHost });
    const realClockDeps = () => peerCallDeps(realDial, { now: () => Date.now() }).deps;

    // (1) the peer lane's OWN verdict: PRE-wire, naming the connect budget the candidate spent.
    // Before the fix, the black hole held this walk past its total deadline, which is classified POST-wire
    // (`outcome_unknown`) — and then the relay below was never reached.
    const direct = await peer.peerCall({ callerSessionId: 'sess-1', op: 'exec', args: {}, targetRow: row, deadlineMs: 2000 }, realClockDeps());
    assert.equal(direct.ok, false);
    assert.equal(direct.error.code, 'peer_dial_failed', 'a candidate existed and failed pre-wire');
    assert.equal(direct.error.preWire, true, 'a black-holed connect is PRE-wire: the op may still be carried');
    assert.deepEqual(direct.error.candidates, [{ kind: 'lan', url: blackHoleOrigin, code: 'machine_connect_deadline' }]);

    // (2) the box lane: that pre-wire verdict is exactly what lets it fall through to the hub relay.
    box.configure(makeDeps({
      isCoordinator: () => false,
      peerRows: () => [row],
      peerCall: (request) => peer.peerCall(request, realClockDeps()),
    }));
    const ws = new FakeHubSocket();
    box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' });

    const pending = box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'hostname' }, machine: 'machine-B', deadlineMs: 2000 });
    await waitFor(() => ws.sent.length === 1, 'the box lane reached the relay');
    assert.equal(ws.sent[0].op, 'relay.exec');
    assert.deepEqual(ws.sent[0].args, { target: 'machine-B', args: { command: 'hostname' } });
    box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { stdout: 'relayed\n' } });

    const result = await pending;
    assert.equal(result.ok, true, 'the op was carried by the relay');
    assert.deepEqual(result.result, { stdout: 'relayed\n' });
    assert.equal(ws.sent.length, 1, 'exactly one relay frame');
  } finally {
    try { await hold.close(); } catch { /* expected: the hold server may already be closed */ }
  }
});

// =============================================================================================
// the box-lane helpers
// =============================================================================================

test('_peerRow matches an exact instanceId, or a UNIQUE display name', () => {
  const rows = [
    { instanceId: 'machine-B', displayName: 'Box B' },
    { instanceId: 'machine-C', displayName: 'Box B' },
    { instanceId: 'machine-D', displayName: 'Laptop' },
  ];
  box.configure(makeDeps({ peerRows: () => rows }));
  assert.equal(box._peerRow('machine-C').instanceId, 'machine-C');
  assert.equal(box._peerRow('  laptop ').instanceId, 'machine-D');
  assert.equal(box._peerRow('box b'), null, 'an ambiguous name is no target');
  assert.equal(box._peerRow('nope'), null);
  assert.equal(box._peerRow(''), null);
});

test('_isCoordinator is false on an unconfigured population and true when the assignment names self', () => {
  box.configure(makeDeps({ isCoordinator: () => false }));
  assert.equal(box._isCoordinator(), false);

  box.configure(makeDeps({ isCoordinator: () => { throw new Error('unreadable'); } }));
  assert.equal(box._isCoordinator(), false, 'a fault fails closed');

  // The PRODUCTION reader (the DEFAULT_DEPS dep) consults the owner-pinned assignment.
  const config = require('../lib/population-configuration');
  const original = config.currentPopulationConfiguration;
  try {
    box.configure(makeDeps({ selfIdentity: () => ({ instanceId: SELF_ID, displayName: 'A' }) }));
    config.currentPopulationConfiguration = () => ({ configured: false, assignment: null });
    assert.equal(box._isCoordinator(), false, 'unconfigured is not a coordinator');

    config.currentPopulationConfiguration = () => ({ configured: true, assignment: { coordinatorIds: ['machine-B'] } });
    assert.equal(box._isCoordinator(), false, 'an assignment that does not name self is not a coordinator');

    config.currentPopulationConfiguration = () => ({ configured: true, assignment: { coordinatorIds: ['machine-B', SELF_ID] } });
    assert.equal(box._isCoordinator(), true);

    config.currentPopulationConfiguration = () => { throw new Error('unreadable'); };
    assert.equal(box._isCoordinator(), false, 'a read fault fails closed');
  } finally {
    config.currentPopulationConfiguration = original;
  }
});

// =============================================================================================
// Owner option C (signed peer lane for remote-shard ops) — the coordinator exemption
// =============================================================================================
//
// The post-merge verify coordinator reaches a pool member for the remote-shard ops over the member's
// OWN signed peer lane (POST /api/hub-bridge/peer) instead of its local-origin/relay lane — which
// refuses the verifier's caller with `caller_session_not_on_machine` (a relayable op) or
// `op_not_relayable` (a job op RELAYABLE_OPS does not name). The exemption is exactly the frozen
// SHARD_PEER_OPS allowlist: every other op on a coordinator keeps its behaviour unchanged, and a
// non-coordinator is untouched. (Renamed from COORDINATOR_PEER_OPS — the set is tried peer-first for
// ANY caller now, not only a coordinator; see `shardPeerFirst` in lib/hub-bridge-box-peer.js.) The
// frozen SHARD_PEER_OPS assertion and the step-2 lane-order cases live in tests/hub-bridge-peer-shard.test.js.

// The bundle-ship op (`fs.put`) is the one that lands the shard bundle on the member; the four job ops
// are how the coordinator starts/polls/reads/cancels the remote run. All six ride the peer lane.
for (const op of ['machine.state', 'job.start', 'job.status', 'job.read', 'job.cancel', 'fs.put']) {
  test(`owner option C: a coordinator takes the peer lane for ${op} (never caller_session_not_on_machine)`, async () => {
    const peerCalls = [];
    const localCalls = [];
    let localSessionReads = 0;
    box.configure(makeDeps({
      isCoordinator: () => true,
      peerRows: () => [rowB()],
      peerCall: async (request) => { peerCalls.push(request); return PEER_OUTCOMES.ok; },
      // The local-origin lane WOULD serve this machine's own row and demand a local session the
      // verifier's caller cannot have. Neither read must happen for an allowlisted op.
      localMembers: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
      localSession: async () => { localSessionReads += 1; return null; },
      runLocalOp: async (...args) => { localCalls.push(args); return { ok: true, result: { via: 'local' } }; },
    }));

    const result = await box.call({ callerSessionId: 'verifier-session', op, args: {}, machine: 'Box B' });

    assert.equal(peerCalls.length, 1, 'the peer lane ran exactly once');
    assert.equal(peerCalls[0].op, op, 'the op rode the peer lane');
    assert.equal(localCalls.length, 0, 'the local-origin lane never ran');
    assert.equal(localSessionReads, 0, 'the local-session proof was never consulted');
    assert.equal(result.ok, true);
    assert.deepEqual(result.result, { stdout: 'peer\n' });
    assert.notEqual(result.error && result.error.code, 'caller_session_not_on_machine');
  });
}

test('owner option C: a coordinator keeps today\'s lane order for a RELAYABLE op NOT in the allowlist (exec)', async () => {
  const peerCalls = [];
  const localCalls = [];
  const verdict = { ok: true, result: { via: 'local' } };
  box.configure(makeDeps({
    isCoordinator: () => true,
    peerRows: () => [rowB()],
    peerCall: async (request) => { peerCalls.push(request); return PEER_OUTCOMES.ok; },
    localMembers: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
    localSession: async () => ({ id: 'sess-1' }),
    runLocalOp: async (...args) => { localCalls.push(args); return verdict; },
  }));

  const result = await box.call({ callerSessionId: 'sess-1', op: 'exec', args: { command: 'true' }, machine: 'Box B' });

  assert.equal(peerCalls.length, 0, 'the peer lane was not attempted for a non-allowlisted op');
  assert.equal(localCalls.length, 1, 'the local-origin lane kept its pre-existing guard');
  assert.deepEqual(result, verdict);
});

test('owner option C: a coordinator keeps today\'s refusal for a NON-relayable op NOT in the allowlist (op_not_relayable)', async () => {
  const peerCalls = [];
  box.configure(makeDeps({
    isCoordinator: () => true,
    peerRows: () => [rowB()],
    peerCall: async (request) => { peerCalls.push(request); return PEER_OUTCOMES.ok; },
    localMembers: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
    localSession: async () => ({ id: 'sess-1' }),
    runLocalOp: async () => ({ ok: true, result: { via: 'local' } }),
  }));

  const result = await box.call({ callerSessionId: 'sess-1', op: 'session.search', args: {}, machine: 'Box B' });

  assert.equal(peerCalls.length, 0, 'the peer lane was not attempted for a non-allowlisted op');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'op_not_relayable', 'the pre-existing refusal is byte for byte');
});

test('owner option C: a coordinator whose allowlisted peer lane fails PRE-wire answers peer_unreachable (hub down)', async () => {
  const localCalls = [];
  box.configure(makeDeps({
    isCoordinator: () => true,
    peerRows: () => [rowB()],
    peerCall: async () => PEER_OUTCOMES.pre,
    localMembers: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
    localSession: async () => ({ id: 'sess-1' }),
    runLocalOp: async (...args) => { localCalls.push(args); return { ok: true, result: { via: 'local' } }; },
  }));

  const result = await box.call({ callerSessionId: 'verifier-session', op: 'machine.state', args: {}, machine: 'Box B' });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'peer_unreachable');
  assert.equal(result.error.hub, 'down');
  assert.equal(localCalls.length, 0, 'a pre-wire peer failure is not replayed on the local-origin lane');
});

test('owner option C: a coordinator whose allowlisted peer lane POST-wire fails keeps the answer FINAL', async () => {
  const localCalls = [];
  box.configure(makeDeps({
    isCoordinator: () => true,
    peerRows: () => [rowB()],
    peerCall: async () => PEER_OUTCOMES.post,
    localMembers: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
    localSession: async () => ({ id: 'sess-1' }),
    runLocalOp: async (...args) => { localCalls.push(args); return { ok: true, result: { via: 'local' } }; },
  }));

  const result = await box.call({ callerSessionId: 'verifier-session', op: 'job.start', args: {}, machine: 'Box B' });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'outcome_unknown');
  assert.equal(localCalls.length, 0, 'a post-wire failure is never replayed');
});

test('owner option C: a NON-coordinator is unchanged — the peer lane is still first for machine.state', async () => {
  const peerCalls = [];
  const localCalls = [];
  box.configure(makeDeps({
    isCoordinator: () => false,
    peerRows: () => [rowB()],
    peerCall: async (request) => { peerCalls.push(request); return PEER_OUTCOMES.ok; },
    localMembers: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
    localSession: async () => ({ id: 'sess-1' }),
    runLocalOp: async (...args) => { localCalls.push(args); return { ok: true, result: { via: 'local' } }; },
  }));

  const result = await box.call({ callerSessionId: 'sess-1', op: 'machine.state', args: {}, machine: 'Box B' });

  assert.equal(peerCalls.length, 1, 'a non-coordinator still reaches B first over the peer lane');
  assert.equal(localCalls.length, 0);
  assert.deepEqual(result.result, { stdout: 'peer\n' });
});
