'use strict';

// @test-inputs: ../lib/hub-bridge.js ../lib/hub-bridge-box.js ../lib/hub-bridge-access.js ../lib/hub-bridge-grant-hygiene.js ../lib/api/hub-bridge.js ../lib/api/hub-bridge-peer.js ../lib/owner-asks.js ../lib/peer-identity.js

// The refusal TRUTH a gate refusal carries, the two grant-key
// shapes that can never match a decision, the display-only caller session title, and the serving
// machine's own refusal ring.
//
//   A gate refusal carries every field; servingMachine/servingName are THIS machine's
//          own instance id/display name and the message names both the serving machine and the ask.
//   The box's noteResponse path returns those fields unchanged.
//   Memda's bridgeRefusalError hint names the serving machine + the pending id + the
//          "need-you inbox", and never says "session toolbar or Machines page". It is a Memda
//          consumer of CTM's refusal body, so it lives on Memda's side:
//          packages/agent/tests/hub-bridge-refusal-hint.test.js.
//   hub_grant_denied carries the same fields WITHOUT pendingId.
//   grantGrants refuses a `ctm-unknown-host-N` key (400 grant_key_unmatchable) and writes
//          nothing.
//   A relay pair key is refused unless it equals a live pending row's machineId.
//   listGrants labels existing fallback-keyed rows `unmatchable:true` and rewrites nothing.
//   A caller-supplied session title is bounded to 120 chars, control characters stripped, and
//          is what the pending row and the owner-asks row use.
//   GET /api/hub-bridge/grants exposes recentRefusals (exact keys, newest first, ring of 20,
//          a repeated key bumps its count).
//   Every successful grant write logs exactly one `[hub-bridge] grant …` line, naming no secret.
//
// Hermetic by construction: no listen(), no port, no db. The gate row is driven through the REAL
// dispatcher (lib/hub-bridge.js) with an injected `decide` for the refusal-field cases, the REAL access store for
// the grant-key cases, the REAL peer route for the peer cases, and the REAL box response path for the box cases.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const hubBridge = require('../lib/hub-bridge');
const box = require('../lib/hub-bridge-box');
const access = require('../lib/hub-bridge-access');
const hygiene = require('../lib/hub-bridge-grant-hygiene');
const hubBridgeApi = require('../lib/api/hub-bridge');
const peerApi = require('../lib/api/hub-bridge-peer');
const ownerAsks = require('../lib/owner-asks');
const { signRequest, loadMemberIdentity, _resetForTests: resetIdentity } = require('../lib/peer-identity');

const SELF = 'box-serving-2b'; // the SERVING machine (this one)
const SELF_NAME = 'Serving Box';
const CALLER = 'caller-laptop-9c1f'; // the CALLER machine
const CALLER_NAME = 'Caller Laptop';
const SESSION = 'caller-session-7';
const HUB = 'hub-instance-1';
const OP = 'exec';
const FALLBACK = 'ctm-unknown-host-3456';
const POOL_TOKEN = 'ctmpool1_pool.secret';

let tmpRoot = '';
let uuidSeq = 0;
let clock = 1_000_000;
let savedHubBridgeFlag;
let callerIdentity = null;

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------------------------
// fixtures — lib/hub-bridge.js (the gate)
// ---------------------------------------------------------------------------------------------

/** The dispatcher's own deps: an injected decide, an inert audit sink, this machine's identity. */
function dispatcherDeps({ decide, audit = () => {}, selfIdentity } = {}) {
  return {
    selfIdentity: selfIdentity || (() => ({ instanceId: SELF, displayName: SELF_NAME })),
    getMirrorSessionMachine: () => null,
    audit,
    ...(decide ? { decide } : {}),
  };
}

/** A `{kind:'peer'}` link: the caller's machine identity is the signature-verified id. */
function peerLink(machineInstanceId = CALLER, machineName = CALLER_NAME) {
  return { kind: 'peer', machineInstanceId, machineName, sessionAttested: true };
}

function frameFor(overrides = {}) {
  return {
    type: 'hub-bridge-request',
    v: 1,
    rid: `rid-${++uuidSeq}`,
    callerSessionId: SESSION,
    op: OP,
    args: { command: 'hostname' },
    deadlineMs: 30000,
    ...overrides,
  };
}

/** Drive one request through the real dispatcher, returning its single reply frame. */
async function sendRequest({ link = peerLink(), frame = frameFor() } = {}) {
  const frames = [];
  await hubBridge.handleRequest(link, frame, (reply) => frames.push(reply));
  assert.equal(frames.length, 1, 'exactly one response per rid');
  return frames[0];
}

// ---------------------------------------------------------------------------------------------
// fixtures — lib/hub-bridge-access.js (the store)
// ---------------------------------------------------------------------------------------------

function accessDeps(overrides = {}) {
  return {
    dataDir: tmpRoot,
    now: () => clock,
    randomUUID: () => `pending-${++uuidSeq}`,
    broadcast: () => {},
    ...overrides,
  };
}

function useAccessDeps(overrides = {}) {
  access._resetForTests();
  access.configure(accessDeps(overrides));
}

function trustPath() {
  return path.join(tmpRoot, access.TRUST_FILE);
}

function writeTrustFile(grants) {
  fs.writeFileSync(trustPath(), JSON.stringify({ v: 1, default: 'ask', machines: {}, grants }));
}

// ---------------------------------------------------------------------------------------------
// fixtures — lib/api/hub-bridge.js (the two routes under test)
// ---------------------------------------------------------------------------------------------

let apiReply = null;
let apiBody = {};

function sendApiReply(res, statusCode, payload) {
  apiReply = { statusCode, payload };
}

function readApiBody() {
  return apiBody;
}

/** Drive one route handler with a fixed body and return `{statusCode, payload}`. */
async function callRoute(handler, body, url) {
  apiBody = body;
  apiReply = null;
  await handler({}, {}, url);
  return apiReply;
}

// ---------------------------------------------------------------------------------------------
// fixtures — lib/hub-bridge-box.js (the box's response path)
// ---------------------------------------------------------------------------------------------

/** A capture-only hub socket: `send()` records the parsed frame, nothing is ever dialled. */
class FakeHubSocket extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.readyState = 1;
  }

  send(raw) {
    this.sent.push(JSON.parse(raw));
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

let timerSeq = 0;

function boxDeps(overrides = {}) {
  return {
    setTimeoutFn: () => ++timerSeq,
    clearTimeoutFn: () => {},
    randomUUID: () => `rid-${++uuidSeq}`,
    dataDir: tmpRoot,
    now: () => clock,
    demand: async () => null,
    resolveDemandTarget: async () => null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// fixtures — lib/api/hub-bridge-peer.js (the signed peer route)
// ---------------------------------------------------------------------------------------------

function callerRow(overrides = {}) {
  return {
    instanceId: CALLER,
    displayName: CALLER_NAME,
    enabled: 1,
    peer: { memberKey: callerIdentity.memberKey, relayOrigins: [] },
    ...overrides,
  };
}

function peerApiDeps(overrides = {}) {
  return {
    pool: { isMember: (id) => String(id) === CALLER, isCurrent: (token) => token === POOL_TOKEN },
    rows: [callerRow()],
    selfInstanceId: SELF,
    peerDirectEnabled: () => true,
    bridge: hubBridge,
    ...overrides,
  };
}

function fakeRes() {
  const out = { status: 0, raw: '' };
  return {
    out,
    writeHead(status) {
      out.status = status;
    },
    end(body) {
      out.raw = body === undefined || body === null ? '' : String(body);
    },
    json() {
      return out.raw ? JSON.parse(out.raw) : null;
    },
  };
}

function fakeReq(bodyText) {
  const req = Readable.from([Buffer.from(String(bodyText), 'utf8')]);
  req.method = 'POST';
  req.url = peerApi.PEER_PATH;
  req.headers = { authorization: `Bearer ${POOL_TOKEN}` };
  req.ctmAuth = { authenticated: true, source: 'machine-pool', peerInstanceId: CALLER, scopes: new Set(['sync', 'peer-control']) };
  return req;
}

function signedHeaders(bodyText) {
  return signRequest({ method: 'POST', path: peerApi.PEER_PATH, body: bodyText, keyid: CALLER }, { dataDir: tmpRoot });
}

function peerFrameBody(overrides = {}) {
  return {
    v: 1,
    rid: 'rid-peer-1',
    target: SELF,
    callerSessionId: SESSION,
    op: OP,
    args: { command: 'hostname' },
    deadlineMs: 30000,
    ...overrides,
  };
}

/** Drive one signed POST /api/hub-bridge/peer with `frame` as the body and return the response. */
async function callPeer(frame) {
  const text = JSON.stringify(frame);
  const req = fakeReq(text);
  req.headers = { ...req.headers, ...signedHeaders(text) };
  const res = fakeRes();
  await peerApi.handlePeer(req, res);
  return res;
}

/** The refusal body a serving machine sends back (the full field list). */
function refusalBody({ code = 'hub_grant_required', pendingId = 'ask-7' } = {}) {
  // The ask's short ref, exactly as lib/hub-bridge.js derives it from the pending row's own id.
  const { ownerAskShortRef } = require('../lib/owner-ask-ref');
  const shortRef = pendingId ? ownerAskShortRef(`access:${pendingId}`) : '';
  const askTitle = `${CALLER_NAME} wants to run commands on ${SELF_NAME}`;
  const error = {
    code,
    message: code === 'hub_grant_required'
      // The requester-truth sentence — the card's own
      // `"<title>" (#<ref>)`, no bare UUID — now stating the IDLE rule instead of a fixed expiry.
      ? `${OP} on ${SELF_NAME} is not granted for session ${SESSION} (from ${CALLER_NAME}); the owner must allow "${askTitle}" (#${shortRef}) in the need-you inbox — it stays open while this session keeps checking (memda_owner_ask_status with wait_s) and closes 30 min after the last check; check it with memda_owner_ask_status {"ref":"${shortRef}","machine":"${SELF_NAME}"} before asking the owner, and pass wait_s to wait for the decision; one Allow covers this session on every route for 1 h`
      : `${OP} on ${SELF_NAME} is not granted for session ${SESSION} (from ${CALLER_NAME}); it was denied by the owner on ${SELF_NAME}`,
    tier: OP,
    servingMachine: SELF,
    servingName: SELF_NAME,
    callerMachine: CALLER,
    callerName: CALLER_NAME,
    callerSessionId: SESSION,
  };
  if (code === 'hub_grant_required') {
    error.pendingId = pendingId;
    error.shortRef = shortRef;
    error.askTitle = askTitle;
  }
  return error;
}

// ---------------------------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------------------------

test.before(async () => {
  savedHubBridgeFlag = process.env.CTM_HUB_BRIDGE;
  process.env.CTM_HUB_BRIDGE = '1';
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-exec-grant-'));
  callerIdentity = loadMemberIdentity({ dataDir: tmpRoot });
  assert.ok(callerIdentity && callerIdentity.memberKey, 'fixture: the caller has a member key');
  hubBridge.registerOp(OP, { tier: 'exec', run: async () => ({ ran: true }) });
  hubBridgeApi.configure({ readJsonRequestBody: readApiBody, sendJsonResponse: sendApiReply });
});

test.after(() => {
  if (savedHubBridgeFlag === undefined) delete process.env.CTM_HUB_BRIDGE;
  else process.env.CTM_HUB_BRIDGE = savedHubBridgeFlag;
  hubBridge._resetForTests();
  box._resetForTests();
  access._resetForTests();
  hygiene._resetForTests();
  peerApi._resetForTests();
  resetIdentity();
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* expected: best-effort temp cleanup */
  }
});

test.beforeEach(() => {
  clock = 1_000_000;
  uuidSeq = 0;
  hygiene._resetForTests();
  hubBridge._resetForTests();
  box._resetForTests();
  peerApi._resetForTests();
  useAccessDeps();
});

// =============================================================================================
// The refusal body
// =============================================================================================

test('a gate refusal carries every field and names the serving machine and the ask', async () => {
  const seen = [];
  hubBridge.configure(dispatcherDeps({
    decide: (request) => {
      seen.push(request);
      return { allow: false, code: 'hub_grant_required', pendingId: 'ask-7', tier: OP };
    },
  }));

  const reply = await sendRequest();
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'hub_grant_required');
  assert.equal(reply.error.tier, OP);
  assert.equal(reply.error.pendingId, 'ask-7');
  assert.equal(reply.error.servingMachine, SELF, 'servingMachine is THIS machine\'s own instance id');
  assert.equal(reply.error.servingName, SELF_NAME, 'servingName is THIS machine\'s own display name');
  assert.equal(reply.error.callerMachine, CALLER, 'callerMachine is the pinned LINK identity, never the body');
  assert.equal(reply.error.callerName, CALLER_NAME);
  assert.equal(reply.error.callerSessionId, SESSION);
  // The sentence keeps its old prefix and now names HOW LONG the ask stays open
  // and that one Allow covers every route — the requester is told what it waits for and for how long.
  //
  // The ask is named the way the CARD names it — `"<title>" (#<ref>)` —
  // never a bare 36-char UUID (the incident), and the sentence points at memda_owner_ask_status so the
  // requester can WAIT for the decision instead of re-calling into the dark.
  assert.ok(
    reply.error.message.startsWith(`${OP} on ${SELF_NAME} is not granted for session ${SESSION} (from ${CALLER_NAME}); the owner must allow "`),
    'names the serving machine, the caller and the ask to allow',
  );
  assert.equal(typeof reply.error.shortRef, 'string');
  assert.match(reply.error.shortRef, /^[0-9a-f]{8}$/, 'the refusal carries the ask\'s 8-hex short ref');
  assert.equal(typeof reply.error.askTitle, 'string');
  assert.ok(reply.error.askTitle.length > 0, 'the refusal carries the card title');
  assert.ok(
    reply.error.message.includes(`"${reply.error.askTitle}" (#${reply.error.shortRef})`),
    'the message quotes the title and the ref exactly as the card renders them',
  );
  assert.ok(reply.error.message.includes('in the need-you inbox'), 'the ask is answered in the need-you inbox');
  assert.ok(
    reply.error.message.includes(`memda_owner_ask_status {"ref":"${reply.error.shortRef}","machine":"${SELF_NAME}"}`),
    'the sentence points at the status tool, keyed by the ref and the serving machine',
  );
  assert.ok(reply.error.message.includes('pass wait_s to wait for the decision'), 'the requester is told to wait, not re-call');
  assert.doesNotMatch(
    reply.error.message,
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
    'no 36-char UUID is ever spelled in the refusal',
  );
  assert.ok(
    reply.error.message.includes(' — it stays open while this session keeps checking (memda_owner_ask_status with wait_s) and closes 30 min after the last check'),
    'the refusal states the IDLE rule, not a fixed "stays open until <time>" expiry',
  );
  assert.ok(reply.error.message.includes('one Allow covers this session on every route for 1 h'), 'one Allow covers every route');
  assert.equal(typeof reply.error.askExpiresAt, 'number', 'the machine-readable twin of the expiry rides the refusal');
  assert.equal(seen.length, 1, 'the gate decided exactly once');
});

test('the frame\'s display-only callerSessionTitle reaches the decision (and nothing else does)', async () => {
  const seen = [];
  hubBridge.configure(dispatcherDeps({
    decide: (request) => {
      seen.push(request);
      return { allow: false, code: 'hub_grant_required', pendingId: 'ask-7', tier: OP };
    },
  }));

  await sendRequest({ frame: frameFor({ callerSessionTitle: 'ux session' }) });
  assert.equal(seen[0].callerSessionTitle, 'ux session', 'the peer frame\'s title rides into the decision');
  assert.equal(seen[0].machineId, CALLER, 'and it changes no identity field');
});

test('hub_grant_denied carries the same fields without pendingId', async () => {
  hubBridge.configure(dispatcherDeps({ decide: () => ({ allow: false, code: 'hub_grant_denied', tier: OP }) }));

  const reply = await sendRequest();
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'hub_grant_denied');
  assert.equal(reply.error.servingMachine, SELF);
  assert.equal(reply.error.servingName, SELF_NAME);
  assert.equal(reply.error.callerMachine, CALLER);
  assert.equal(reply.error.callerName, CALLER_NAME);
  assert.equal(reply.error.callerSessionId, SESSION);
  assert.equal(reply.error.tier, OP);
  assert.equal('pendingId' in reply.error, false, 'a denial has no ask to approve — pendingId is omitted');
  assert.equal(
    reply.error.message,
    `${OP} on ${SELF_NAME} is not granted for session ${SESSION} (from ${CALLER_NAME}); it was denied by the owner on ${SELF_NAME}`,
  );
});

// =============================================================================================
// The box's response path passes every field through
// =============================================================================================

test('the box\'s noteResponse path returns every field unchanged', async () => {
  box.configure(boxDeps());
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: HUB, hubDisplayName: 'Hub Laptop' });

  const pending = box.call({ callerSessionId: SESSION, op: OP, args: { command: 'hostname' }, machine: HUB, deadlineMs: 5000 });
  await tick();
  assert.equal(ws.sent.length, 1, 'the request frame went out on the hub link');
  assert.equal(ws.sent[0].callerSessionId, SESSION);

  const error = refusalBody();
  box.noteResponse({ rid: ws.sent[0].rid, ok: false, error: JSON.parse(JSON.stringify(error)) });
  const outcome = await pending;
  assert.deepEqual(outcome, { ok: false, error }, 'the box returns the hub\'s refusal body untouched');
  assert.equal(box.pendingCount(), 0, 'the pending rid was settled');
});

// =============================================================================================
// No unmatchable grant (fallback id)
// =============================================================================================

test('grantGrants refuses a fallback machine id with grant_key_unmatchable and writes nothing', async () => {
  await assert.rejects(
    () => access.grantGrants({ machineId: FALLBACK, callerSessionId: SESSION, tier: 'read', ttlSec: 600 }),
    (error) => error.code === 'grant_key_unmatchable',
  );
  await assert.rejects(
    () => access.grantGrants({ machineId: FALLBACK, callerSessionId: SESSION, tier: 'read', always: true }),
    (error) => error.code === 'grant_key_unmatchable',
  );
  assert.equal(fs.existsSync(trustPath()), false, 'the durable branch wrote no trust file at all');
  assert.equal(access.listGrants().length, 0, 'and the TTL branch minted no row');
  assert.equal(access.listPending().length, 0, 'the refusal is not an ask');
});

test('a pair key whose SIDE is a fallback id is refused too', async () => {
  await assert.rejects(
    () => access.grantGrants({ machineId: `${FALLBACK}->${CALLER}`, callerSessionId: SESSION, tier: 'read', ttlSec: 60 }),
    (error) => error.code === 'grant_key_unmatchable',
  );
});

test('POST /api/hub-bridge/grants maps grant_key_unmatchable to HTTP 400', async () => {
  const out = await callRoute(hubBridgeApi.handleCreateGrant, { machineId: FALLBACK, callerSessionId: SESSION, tier: 'read' });
  assert.equal(out.statusCode, 400, 'a key the gate can never read is a bad request, not a 500');
  assert.equal(out.payload.ok, false);
  assert.equal(out.payload.error.code, 'grant_key_unmatchable');
  assert.match(out.payload.error.message, /fallback machine id/);
  assert.equal(fs.existsSync(trustPath()), false);
});

// =============================================================================================
// The relay pair key
// =============================================================================================

test('a relay pair key with no live pending row is refused, and written from one', async () => {
  const pairKey = `${CALLER}->${SELF}`;

  // (1) no ask behind the key: the write is refused before anything is stored.
  await assert.rejects(
    () => access.grantGrants({ machineId: pairKey, callerSessionId: SESSION, tier: 'read', ttlSec: 600 }),
    (error) => error.code === 'grant_key_unmatchable',
  );
  assert.equal(access.listGrants().length, 0, 'nothing was minted for the hand-entered pair key');

  // (2) the SAME key is once a live ask: the relay flow (decideRelay -> decide -> an ask) writes it.
  const ask = access.decide({ machineId: pairKey, callerSessionId: SESSION, tier: 'read', op: 'fs.read', args: {} });
  assert.equal(ask.allow, false);
  assert.equal(ask.code, 'hub_grant_required');
  const pending = access.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].machineId, pairKey, 'the pair key IS the pending row\'s machine id');

  const row = await access.grantGrants({ machineId: pairKey, callerSessionId: SESSION, tier: 'read', ttlSec: 600 });
  assert.equal(row.machineId, pairKey);
  assert.equal(row.tier, 'read');
  assert.equal(access.listGrants().length, 1, 'the pair grant from a real ask is stored');
});

// =============================================================================================
// The existing row is LABELLED, never rewritten
// =============================================================================================

test('listGrants labels a stored fallback-keyed row unmatchable and rewrites nothing', () => {
  const rows = [{ machineId: FALLBACK, callerSessionId: 'sess-x', tier: 'read', at: 1 }];
  writeTrustFile(rows);
  useAccessDeps(); // drop the cached trust read so the file just written is the one in force
  const before = fs.readFileSync(trustPath(), 'utf8');

  const listed = access.listGrants();
  const dead = listed.find((row) => row.machineId === FALLBACK);
  assert.ok(dead, 'the stored row is still listed (never silently dropped)');
  assert.equal(dead.unmatchable, true, 'labelled');
  assert.equal(dead.always, true, 'and the rest of the row is unchanged');
  assert.equal(dead.callerSessionId, 'sess-x');
  assert.equal(dead.tier, 'read');
  assert.equal(fs.readFileSync(trustPath(), 'utf8'), before, 'the trust file is byte-for-byte what it was');

  // A legitimate row carries no label at all (the pair form keeps its meaning after the ask clears).
  writeTrustFile([...rows, { machineId: `${CALLER}->${SELF}`, callerSessionId: SESSION, tier: 'read', at: 2 }]);
  useAccessDeps();
  const legit = access.listGrants().find((row) => row.machineId === `${CALLER}->${SELF}`);
  assert.ok(legit);
  assert.equal('unmatchable' in legit, false);
});

// =============================================================================================
// The caller session title (bounded, display-only)
// =============================================================================================

test('boundTitle bounds to 120 characters and strips control characters', () => {
  assert.equal(hygiene.boundTitle('ux session'), 'ux session');
  assert.equal(hygiene.boundTitle(`a\tb\nc\u0007d`), 'abcd', 'control characters are stripped, not escaped');
  assert.equal(hygiene.boundTitle('x'.repeat(400)).length, 120, 'bounded to 120 characters');
  assert.equal(hygiene.boundTitle('  '), '', 'a blank title is no title');
  assert.equal(hygiene.boundTitle(null), '');
  assert.equal(hygiene.boundTitle(undefined), '');
  assert.equal(hygiene.TITLE_MAX, 120);
});

test('a signed peer frame\'s title lands on the pending row, bounded, and the owner sees it', async () => {
  hubBridge.configure(dispatcherDeps({ decide: (request) => access.decide(request) }));
  peerApi.configure(peerApiDeps());

  const res = await callPeer(peerFrameBody({ callerSessionTitle: `ux\u0000 session ${'Z'.repeat(200)}` }));
  const reply = res.json();
  assert.equal(reply.ok, false, 'an ungranted exec is refused');
  assert.equal(reply.error.code, 'hub_grant_required');
  assert.equal(reply.error.servingMachine, SELF, 'the peer lane\'s serving machine is the signature keyid\'s target');
  assert.equal(reply.error.callerMachine, CALLER);

  const pending = access.listPending();
  assert.equal(pending.length, 1, 'the refusal raised one ask');
  assert.equal(pending[0].callerSessionTitle.length, 120, 'bounded to 120 characters on ingest');
  assert.equal(pending[0].callerSessionTitle.startsWith('ux session Z'), true, 'control characters stripped');
  assert.equal(pending[0].callerSessionTitle.includes('\u0000'), false);

  // The owner-asks row uses the caller's OWN title, not this machine's catalog entry.
  const items = ownerAsks.accessAsks({
    listPending: () => access.listPending(),
    machine: SELF,
    machineName: SELF_NAME,
    sessionLabelFor: () => ({ title: 'a STALE catalog title' }),
    machineNameFor: () => CALLER_NAME,
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].sessionLabel, pending[0].callerSessionTitle, 'the carried title wins over the catalog');
  assert.match(items[0].title, /wants to run commands on/, 'and the sentence still names the action and the machine');
});

test('a frame with no title keeps today\'s catalog fallback (no empty label)', () => {
  hubBridge.configure(dispatcherDeps({ decide: (request) => access.decide(request) }));
  const decision = access.decide({ machineId: CALLER, callerSessionId: SESSION, tier: OP, op: OP, args: {} });
  assert.equal(decision.code, 'hub_grant_required');
  assert.equal('callerSessionTitle' in access.listPending()[0], false, 'a row with no title records no key');

  const items = ownerAsks.accessAsks({
    listPending: () => access.listPending(),
    machine: SELF,
    machineName: SELF_NAME,
    sessionLabelFor: () => ({ title: 'Catalog Title' }),
    machineNameFor: () => CALLER_NAME,
  });
  assert.equal(items[0].sessionLabel, 'Catalog Title', 'the reader is still the fallback');
});

test('the box hands the caller session\'s OWN title to the peer lane', async () => {
  const captured = [];
  // The title comes through the injectable `sessionTitle` dep (the production default reads this
  // machine's own session map); injecting it keeps this unit file off ../server-state (tier-placement).
  box.configure(boxDeps({
    isCoordinator: () => false,
    sessionTitle: (sessionId) => (sessionId === SESSION ? 'ux session' : ''),
    peerRows: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
    peerCandidates: () => [{ kind: 'lan', url: 'https://127.0.0.1:1' }],
    peerCall: async (request) => {
      captured.push(request);
      return { ok: false, error: { code: 'peer_unreachable', preWire: true } };
    },
  }));

  await box.call({ callerSessionId: SESSION, op: OP, args: { command: 'hostname' }, machine: 'machine-B', deadlineMs: 5000 });
  assert.equal(captured.length, 1, 'the peer lane was attempted once');
  assert.equal(captured[0].callerSessionTitle, 'ux session', 'the box\'s own session map is the source');
});

test('the box sends no title when the session is unknown here', async () => {
  const captured = [];
  box.configure(boxDeps({
    isCoordinator: () => false,
    // The production default resolves an unknown session id to '' (no map entry).
    sessionTitle: () => '',
    peerRows: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
    peerCandidates: () => [{ kind: 'lan', url: 'https://127.0.0.1:1' }],
    peerCall: async (request) => {
      captured.push(request);
      return { ok: false, error: { code: 'peer_unreachable', preWire: true } };
    },
  }));

  await box.call({ callerSessionId: 'no-such-session', op: OP, args: { command: 'hostname' }, machine: 'machine-B', deadlineMs: 5000 });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].callerSessionTitle, '');
});

// =============================================================================================
// recentRefusals
// =============================================================================================

test('the refusal ring keeps the newest 20 and bumps a repeated key', () => {
  for (let i = 0; i < 25; i += 1) {
    hygiene.noteRefusal({ machineId: `m-${i}`, callerSessionId: SESSION, tier: OP, code: 'hub_grant_required', pendingId: `ask-${i}` }, 1000 + i);
  }
  let ring = hygiene.recentRefusals();
  assert.equal(ring.length, 20, 'the ring holds 20 rows');
  assert.equal(ring[0].machineId, 'm-24', 'newest first');
  assert.equal(ring[19].machineId, 'm-5', 'the oldest five fell off');
  assert.deepEqual(
    Object.keys(ring[0]).sort(),
    ['callerSessionId', 'code', 'count', 'firstAt', 'lastAt', 'machineId', 'pendingId', 'tier'],
    'the exact keys',
  );

  const before = ring.length;
  hygiene.noteRefusal({ machineId: 'm-24', callerSessionId: SESSION, tier: OP, code: 'hub_grant_required', pendingId: 'ask-24' }, 2000);
  ring = hygiene.recentRefusals();
  assert.equal(ring.length, before, 'a repeated key does not add a second row');
  assert.equal(ring[0].machineId, 'm-24');
  assert.equal(ring[0].count, 2, 'it bumps the count');
  assert.equal(ring[0].firstAt, 1000 + 24);
  assert.equal(ring[0].lastAt, 2000);
});

test('GET /api/hub-bridge/grants exposes the ring the gate actually fed', async () => {
  hubBridge.configure(dispatcherDeps({ decide: () => ({ allow: false, code: 'hub_grant_required', pendingId: 'ask-7', tier: OP }) }));
  await sendRequest({ frame: frameFor({ rid: 'rid-ring' }) });
  await sendRequest({ frame: frameFor({ rid: 'rid-ring-2' }) });

  const out = await callRoute(hubBridgeApi.handleListGrants, undefined, undefined);
  assert.equal(out.statusCode, 200);
  assert.ok(Array.isArray(out.payload.recentRefusals), 'the route carries recentRefusals');
  assert.equal(out.payload.recentRefusals.length, 1, 'the two identical refusals are ONE row (a repeat bumps count)');
  const [row] = out.payload.recentRefusals;
  assert.deepEqual({ ...row, firstAt: undefined, lastAt: undefined }, {
    machineId: CALLER,
    callerSessionId: SESSION,
    tier: OP,
    code: 'hub_grant_required',
    pendingId: 'ask-7',
    count: 2,
    firstAt: undefined,
    lastAt: undefined,
  });
  assert.ok(Number.isFinite(row.firstAt) && row.firstAt > 0, 'the ring is stamped with the wall clock the gate runs on');
  assert.ok(row.lastAt >= row.firstAt, 'a repeat re-stamps lastAt on the row it found');
});

// =============================================================================================
// One log line per grant write
// =============================================================================================

test('every successful grant write logs one line naming machineId, session, tier and duration', async () => {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.map((arg) => String(arg)).join(' '));
  let ttlRow;
  let durableRow;
  try {
    ttlRow = await access.grantGrants({ machineId: CALLER, callerSessionId: SESSION, tier: 'read', ttlSec: 600 });
    durableRow = await access.grantGrants({ machineId: CALLER, callerSessionId: SESSION, tier: 'exec', always: true });
  } finally {
    console.log = original;
  }

  const grants = lines.filter((line) => line.startsWith('[hub-bridge] grant '));
  assert.equal(grants.length, 2, 'exactly one line per successful write');
  assert.equal(grants[0], `[hub-bridge] grant machineId=${CALLER} session=${SESSION} tier=read duration=600s`);
  assert.equal(grants[1], `[hub-bridge] grant machineId=${CALLER} session=${SESSION} tier=exec duration=always`);
  for (const line of grants) {
    assert.equal(line.includes(tmpRoot), false, 'no path, token or other secret rides the line');
    assert.equal(/\s{2,}/.test(line), false, 'one line, one space-delimited field per value');
  }
  assert.equal(ttlRow.tier, 'read');
  assert.equal(durableRow.always, true);
});
