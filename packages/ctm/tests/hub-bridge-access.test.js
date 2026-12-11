'use strict';

// the ACCESS DECISION behind every gated hub-bridge op.
//
//   No grant + trust 'ask' -> hub_grant_required with tier 'exec'; ONE pending row; a second
//          ask reuses it (no new row, no second broadcast).
//   POST /api/hub-bridge/grants is a USER-principal row: a peer-control-only principal is
//          refused with 403 (asserted through authorize() on the real rule), a loopback admin passes.
//   A grant expires against the INJECTED clock -> hub_grant_required again.
//   Trust 'always' for the machine -> read/exec allowed via 'trust', no pending row; the
//          browser tier is NOT covered by machine trust (it falls through to the
//          grants and raises the owner's ask when it has none).
//   Trust 'never' -> hub_bridge_denied, no pending row.
//   (audit half) an executed op writes argsDigest and NEVER the raw args.
//
// This change adds the
// second axis and the durable kind, and this file pins them:
//   A '*' 1-hour grant answers two different sessions of the machine in ONE cleared frame.
//   An `always` grant lives in hub-bridge-trust.json `grants` and survives a module reset.
//   None of the four kinds covers a tier it did not name, and none changes trustFor().
//   A caller claiming to be '*' (or nothing) is refused, with no pending row.
//   Revoke drops the hour AND the durable rows; an hour-only revoke never touches the file.
//   A trust PUT carries `grants` through; a legacy file (no `grants`) reads as []; a malformed
//          row is dropped on its own.
//   The auth rows are unchanged, and two concurrent `always` grants both land in the file.
//
// Everything is driven directly: a temp data dir, an injected clock and a recorded broadcast. No
// server, no port, no child process (the exec RUN itself is tests-integration/hub-bridge-exec.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../lib/hub-bridge-access');
const hubBridge = require('../lib/hub-bridge');
const hubBridgeOps = require('../lib/hub-bridge-ops');
const hubBridgeApi = require('../lib/api/hub-bridge');
const { poolRelayAuth, withCoordinator } = require('./helpers/peer-proof-fixture');
const { targetAwareSelfIdentity, asRelayTarget } = require('./helpers/relay-target-identity');
const { getHttpAuthRule, authorize } = require('../lib/auth-rules');
const { accessAskTitle } = require('../lib/owner-ask-titles');
const { ownerAskShortRef } = require('../lib/owner-ask-ref');

const MACHINE = 'box-instance-1';
const MACHINE_NAME = 'Box A';
const SESSION = 'box-session-1';
const CALLER = 'caller-session-1';

let tmpRoot = '';
let clock = 1_000_000;
let uuidSeq = 0;

function makeDeps(overrides = {}) {
  return {
    dataDir: tmpRoot,
    now: () => clock,
    randomUUID: () => `pending-${++uuidSeq}`,
    broadcast: (frame) => broadcasts.push(frame),
    ...overrides,
  };
}

let broadcasts = [];

/** The ownership picture, in-process: the caller session is mirrored from MACHINE and nothing else is. */
function makeBridgeDeps(overrides = {}) {
  return {
    selfIdentity: targetAwareSelfIdentity({ instanceId: 'hub-instance-1', displayName: 'Hub Laptop' }),
    getMirrorSessionMachine: (id) => (id === CALLER ? { machineInstanceId: MACHINE, machineName: MACHINE_NAME } : null),
    now: () => clock,
    decide: (request) => access.decide(request),
    audit: (entry) => access.audit(entry),
    ...overrides,
  };
}

function linkFor(machineInstanceId = MACHINE) {
  return { machineInstanceId, machineName: MACHINE_NAME, kind: 'control' };
}

function requestFor(overrides = {}) {
  return {
    type: 'hub-bridge-request',
    v: 1,
    rid: `rid-${++uuidSeq}`,
    callerSessionId: CALLER,
    op: 'exec',
    args: { command: 'hostname' },
    deadlineMs: 30000,
    ...overrides,
  };
}

/** Drive one request through the dispatcher, returning the single response frame it wrote. */
async function sendRequest(overrides = {}) {
  const frames = [];
  await hubBridge.handleRequest(linkFor(), requestFor(overrides), (frame) => frames.push(frame));
  assert.equal(frames.length, 1, 'exactly one response per rid');
  return frames[0];
}

/** The audit file's parsed lines, oldest first. */
async function auditLines() {
  await access.flushAudit();
  const file = path.join(tmpRoot, access.AUDIT_FILE);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// The REAL handlers of lib/api/hub-bridge.js, with only the request/response plumbing injected — the
// route contract under test (awaiting the async grant write, the 400 for a malformed body) is the
// same code server.js runs, and tests-integration/hub-bridge-two-instance.test.js drives it over a
// real socket. Nothing here reaches the network.
let apiBody = {};
let apiInvalidJson = false;
let apiReply = null;

// The two plumbing seams, as NAMED functions: a test that re-configures lib/api/hub-bridge.js (the
// Status test below) must re-install these and nothing else, or the malformed-JSON behaviour
// `apiInvalidJson` drives would silently disappear for every test after it.
function readApiBody() {
  if (apiInvalidJson) throw new Error('invalid_json');
  return apiBody;
}
function sendApiReply(res, statusCode, payload) {
  apiReply = { statusCode, payload };
}

async function callRoute(handler, body, { invalidJson = false, ctmAuth = undefined } = {}) {
  apiBody = body;
  apiInvalidJson = invalidJson;
  apiReply = null;
  await handler(ctmAuth === undefined ? {} : { ctmAuth }, {});
  return apiReply;
}

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-access-'));
  broadcasts = [];
  access.configure(makeDeps());
  hubBridgeApi.configure({
    readJsonRequestBody: readApiBody,
    sendJsonResponse: sendApiReply,
  });
});

test.beforeEach(() => {
  clock = 1_000_000;
  uuidSeq = 0;
  broadcasts = [];
  // Each test starts from a policy-free, audit-free data dir (the two files are the only durable state).
  fs.rmSync(path.join(tmpRoot, access.TRUST_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.AUDIT_FILE), { force: true });
  access._resetForTests();
  access.configure(makeDeps());
  hubBridge._resetForTests();
  hubBridge.configure(makeBridgeDeps());
  // The real op registry, so `exec` / `fs.read` / `fs.list` carry their real tiers. None of the
  // refusals below ever reaches `run`, so nothing spawns here (see tests-integration/hub-bridge-exec).
  hubBridgeOps.registerHostOps(hubBridge, {});
});

test.after(() => {
  access._resetForTests();
  hubBridge._resetForTests();
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// The ask
// ---------------------------------------------------------------------------------------------

test('trust ask + no grant -> hub_grant_required(exec), one pending row, reused on the next ask', async () => {
  const first = await sendRequest();
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'hub_grant_required');
  assert.equal(first.error.tier, 'exec', 'the refusal names the tier the agent must ask for');
  assert.ok(first.error.pendingId, 'the refusal names the pending row the toolbar should show');

  const pending = access.listPending();
  assert.equal(pending.length, 1);
  // The row gained the two diagnostic markers; every legacy key is still there.
  assert.deepEqual(
    Object.keys(pending[0]).sort(),
    ['at', 'callerSessionId', 'id', 'lane', 'machineId', 'machineName', 'op', 'source', 'summary', 'tier'],
  );
  assert.equal(pending[0].machineId, MACHINE);
  assert.equal(pending[0].machineName, MACHINE_NAME);
  assert.equal(pending[0].callerSessionId, CALLER);
  assert.equal(pending[0].tier, 'exec');
  assert.equal(pending[0].op, 'exec');
  assert.equal(pending[0].summary, 'hostname');
  assert.equal(broadcasts.length, 1, 'a NEW row is broadcast once');
  assert.equal(broadcasts[0].type, 'hub-bridge-pending');
  assert.equal(broadcasts[0].pending.id, pending[0].id);

  // A second ask while the row is open reuses it: no second row, no second broadcast.
  const second = await sendRequest({ rid: 'rid-again' });
  assert.equal(second.error.code, 'hub_grant_required');
  assert.equal(second.error.pendingId, first.error.pendingId, 'the same pending row is named');
  assert.equal(access.listPending().length, 1);
  assert.equal(broadcasts.length, 1, 'the toolbar is not spammed');

  // A DIFFERENT tier is a different ask (one row per (machine, session, tier)).
  const readAsk = await sendRequest({ rid: 'rid-read', op: 'fs.read', args: { path: '/etc/hosts' } });
  assert.equal(readAsk.error.tier, 'read');
  assert.equal(access.listPending().length, 2);
});

test('summary: the pending summary is the first 120 chars of the command, whitespace collapsed', () => {
  const row = access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', op: 'exec', args: { command: `echo   ${'x'.repeat(200)}` } });
  assert.equal(row.allow, false);
  const pending = access.listPending()[0];
  assert.equal(pending.summary.length, 120);
  assert.equal(pending.summary.startsWith('echo x'), true, 'runs of whitespace collapse to one space');
});

// ---------------------------------------------------------------------------------------------
// The sender
// (`source`) and arrival lane (`lane`) a pending row records, and the proof neither is a decision.
// ---------------------------------------------------------------------------------------------

/** Drive one request through the dispatcher over an ARBITRARY link, returning its one reply frame. */
async function sendViaLink(link, overrides = {}) {
  const frames = [];
  await hubBridge.handleRequest(link, requestFor(overrides), (frame) => frames.push(frame));
  assert.equal(frames.length, 1, 'exactly one response per rid');
  return frames[0];
}

/** The single open pending row for (machine, session, tier) — or undefined when there is none. */
function pendingFor(machineId, callerSessionId, tier) {
  return access.listPending().find(
    (row) => row.machineId === machineId && row.callerSessionId === callerSessionId && row.tier === tier,
  );
}

test('a parked ask records the sender\'s source and the link\'s lane', async () => {
  // Still runs on every lane: each caller session below must be mirrored from the machine its
  // link names, or the dispatcher refuses before the gate (the peer link excepted — see below).
  const mirrored = { [CALLER]: MACHINE, 'peer-session-1': 'box-instance-peer', 'odd-session-1': 'box-instance-odd' };
  hubBridge.configure({
    ...makeBridgeDeps(),
    getMirrorSessionMachine: (id) => (mirrored[id] ? { machineInstanceId: mirrored[id] } : null),
  });
  try {
    // The chrome-door box lane (`source:'chrome-door'`) over this hub's CONTROL link.
    const chrome = await sendViaLink(linkFor(), { rid: 'rid-chrome', source: 'chrome-door' });
    assert.equal(chrome.error.code, 'hub_grant_required');
    const chromeRow = pendingFor(MACHINE, CALLER, 'exec');
    assert.equal(chromeRow.source, 'chrome-door');
    assert.equal(chromeRow.lane, 'control', 'the CONTROL link is lane `control`');
    assert.equal(chromeRow.id, chrome.error.pendingId, 'the refusal names the row that carries the markers');

    // A Memda `hub_*` tool (`source:'memda-tool'`) over the SIGNED peer link (a different lane).
    const peerLink = { machineInstanceId: 'box-instance-peer', machineName: 'Peer Box', kind: 'peer', sessionAttested: true };
    const memda = await sendViaLink(peerLink, { rid: 'rid-memda', callerSessionId: 'peer-session-1', source: 'memda-tool', op: 'fs.read', args: { path: '/etc/hosts' } });
    assert.equal(memda.error.code, 'hub_grant_required');
    const memdaRow = pendingFor('box-instance-peer', 'peer-session-1', 'read');
    assert.equal(memdaRow.source, 'memda-tool');
    assert.equal(memdaRow.lane, 'peer', 'the signed peer link is lane `peer`');

    // An unknown link kind is recorded as "cannot be determined", never guessed.
    const odd = await sendViaLink({ machineInstanceId: 'box-instance-odd', machineName: 'Odd Box', kind: 'viewer' }, {
      rid: 'rid-odd', callerSessionId: 'odd-session-1', op: 'fs.read', args: { path: '/etc/hosts' },
    });
    assert.equal(odd.error.code, 'hub_grant_required');
    const oddRow = pendingFor('box-instance-odd', 'odd-session-1', 'read');
    assert.equal(oddRow.lane, '', 'an unrecognised link kind records no lane');
    assert.equal(oddRow.source, '', 'and a request that names no sender records no source');
  } finally {
    hubBridge.configure(makeBridgeDeps());
  }
});

test('a sender value outside the vocabulary is recorded as `other`, never echoed back', () => {
  access.decide({ machineId: MACHINE, callerSessionId: 's-bogus', tier: 'read', op: 'fs.read', source: 'memda-tool-v2', lane: 'telegraph' });
  const row = pendingFor(MACHINE, 's-bogus', 'read');
  assert.equal(row.source, 'other', 'an unrecognised sender is the catch-all, not the raw string');
  assert.equal(row.lane, '', 'an unrecognised lane is empty, not the raw string');

  // The bound is on the INPUT: an over-long value is unrecognised by construction ("bounded 32").
  access.decide({ machineId: MACHINE, callerSessionId: 's-long', tier: 'read', op: 'fs.read', source: 'c'.repeat(64), lane: 'l'.repeat(64) });
  const long = pendingFor(MACHINE, 's-long', 'read');
  assert.equal(long.source, 'other');
  assert.equal(long.lane, '');
});

test('the decision is identical with and without source/lane — they are never read', async () => {
  // An ASK (the path that creates a row): same code, same tier, same `allow` on both sides.
  const bare = await sendViaLink(linkFor(), { rid: 'rid-bare' });
  const marked = await sendViaLink(linkFor(), { rid: 'rid-marked', source: 'chrome-door', lane: 'peer' });
  assert.equal(bare.error.code, marked.error.code);
  assert.equal(bare.error.tier, marked.error.tier);
  // The two requests are one triple, so they share the open row: the markers of the FIRST sender win
  // (a dedupe hit re-stamps the ask clock and nothing else — "one row per ask").
  assert.equal(marked.error.pendingId, bare.error.pendingId);
  assert.equal(pendingFor(MACHINE, CALLER, 'exec').source, '', 'the row keeps the sender that opened it');

  // An ALLOW (trust `always`, no row): identical verdict with and without the markers.
  fs.writeFileSync(access.trustPath(), JSON.stringify({ v: 1, default: 'ask', machines: { [MACHINE]: 'always' } }));
  const allowedBare = access.decide({ machineId: MACHINE, callerSessionId: 's-allow-1', tier: 'read', op: 'fs.read' });
  const allowedMarked = access.decide({ machineId: MACHINE, callerSessionId: 's-allow-2', tier: 'read', op: 'fs.read', source: 'chrome-door', lane: 'peer' });
  assert.deepEqual(allowedBare, { allow: true, via: 'trust' });
  assert.deepEqual(allowedMarked, allowedBare, 'the markers cannot change an allow');

  // A REFUSAL (trust `never`, no row): identical named code with and without the markers.
  fs.writeFileSync(access.trustPath(), JSON.stringify({ v: 1, default: 'ask', machines: { [MACHINE]: 'never' } }));
  const deniedBare = access.decide({ machineId: MACHINE, callerSessionId: 's-no-1', tier: 'read', op: 'fs.read' });
  const deniedMarked = access.decide({ machineId: MACHINE, callerSessionId: 's-no-2', tier: 'read', op: 'fs.read', source: 'memda-tool', lane: 'relay' });
  assert.deepEqual(deniedBare, { allow: false, code: 'hub_bridge_denied' });
  assert.deepEqual(deniedMarked, deniedBare, 'the markers cannot change a refusal');
  assert.equal(pendingFor(MACHINE, 's-no-2', 'read'), undefined, 'a refusal still raises no row');
});

test('(forward half): POST /api/hub-bridge/call forwards the body\'s `source` to the box lane', async () => {
  const seen = [];
  try {
    hubBridgeApi.configure({
      readJsonRequestBody: readApiBody,
      sendJsonResponse: sendApiReply,
      call: async (options) => {
        seen.push(options);
        return { ok: false, error: { code: 'hub_unreachable', message: 'stubbed lane' } };
      },
    });
    // The Memda memory client (packages/agent/memory/hub-bridge-client.js) states itself in the body.
    const res = await callRoute(hubBridgeApi.handleCall, {
      callerSessionId: CALLER, op: 'mcp.list', args: { server: 'chrome-devtools' }, source: 'memda-tool',
    });
    assert.equal(res.statusCode, 200, 'a bridge refusal is DATA with HTTP 200');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].source, 'memda-tool', 'the body marker rides through to the frame');
    assert.equal(seen[0].callerSessionId, CALLER);
    assert.equal(seen[0].op, 'mcp.list');

    // A body that names no sender forwards none: every legacy caller\'s frame is unchanged.
    await callRoute(hubBridgeApi.handleCall, { callerSessionId: CALLER, op: 'ping', args: {} });
    assert.equal(seen[1].source, undefined, 'no marker in, no marker out');
  } finally {
    hubBridgeApi.configure({ readJsonRequestBody: readApiBody, sendJsonResponse: sendApiReply });
  }
});

test('GET /api/hub-bridge/status carries this machine\'s chromeHost verdict', async () => {
  const withStatus = (status, chromeHost) => hubBridgeApi.configure({
    readJsonRequestBody: readApiBody,
    sendJsonResponse: sendApiReply,
    status: async () => status,
    isChromeHost: () => chromeHost,
  });
  try {
    withStatus({ role: 'box', hubs: [{ hubInstanceId: 'hub-1' }] }, true);
    const host = await callRoute(hubBridgeApi.handleStatus, null);
    assert.equal(host.statusCode, 200);
    assert.equal(host.payload.chromeHost, true, 'the verdict is a boolean, not a provider object');
    assert.deepEqual(host.payload.hubs, [{ hubInstanceId: 'hub-1' }], 'the legacy body is untouched');
    assert.equal(host.payload.role, 'box');

    withStatus({ role: 'none', hubs: [] }, false);
    const other = await callRoute(hubBridgeApi.handleStatus, null);
    assert.equal(other.payload.chromeHost, false, 'a non-host reads false');
  } finally {
    // Back to the file's own wiring: the two plumbing seams, no status provider, no role override
    // (an unset `isChromeHost` restores the route's lazy lib/hub-bridge-ops.js read).
    hubBridgeApi.configure({ readJsonRequestBody: readApiBody, sendJsonResponse: sendApiReply });
  }
});

// ---------------------------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------------------------

test('a grant allows its tier (exec implies read); revoke drops it', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', ttlSec: 60 });

  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec' }), { allow: true, via: 'grant' });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read' }), { allow: true, via: 'grant' });

  // A different session of the same machine has its own (ungranted) row.
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: 'other-session', tier: 'read' }).code, 'hub_grant_required');

  const grants = access.listGrants();
  assert.equal(grants.length, 1);
  assert.equal(grants[0].ttlSec, 60);
  assert.equal(grants[0].scope, 'session');

  assert.equal(await access.revokeGrants({ machineId: MACHINE, callerSessionId: CALLER }), 1);
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read' }).code, 'hub_grant_required');
});

test('browser and exec are separate tiers — neither grant satisfies the other', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser', ttlSec: 60 });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser' }), { allow: true, via: 'grant' });
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec' }).code, 'hub_grant_required', 'a browser grant gives no shell');
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read' }).code, 'hub_grant_required', 'a browser grant reads no files');

  await access.grantGrants({ machineId: MACHINE, callerSessionId: 's-exec', tier: 'exec', ttlSec: 60 });
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: 's-exec', tier: 'browser' }).code, 'hub_grant_required', 'an exec grant drives no browser');
});

test('the TTL default is 3600 s and is capped at 28800', async () => {
  const dflt = await access.grantGrants({ machineId: MACHINE, callerSessionId: 's-a', tier: 'read' });
  assert.equal(dflt.ttlSec, access.DEFAULT_TTL_SEC);
  const capped = await access.grantGrants({ machineId: MACHINE, callerSessionId: 's-b', tier: 'read', ttlSec: 10_000_000 });
  assert.equal(capped.ttlSec, access.MAX_TTL_SEC);
});

test('a grant expires against the injected clock -> hub_grant_required again', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', ttlSec: 60 });
  clock += 59_000;
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec' }).allow, true, 'still inside the TTL');

  clock += 2_000; // 61 s after the grant
  const expired = access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec' });
  assert.equal(expired.allow, false);
  assert.equal(expired.code, 'hub_grant_required');
  assert.deepEqual(access.listGrants(), [], 'the expired row is swept, not reported');
});

test('a grant clears the pending rows it answers (and only those)', async () => {
  access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', op: 'fs.read', args: { path: '/tmp/x' } });
  access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', op: 'exec', args: { command: 'ls' } });
  assert.equal(access.listPending().length, 2);

  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', ttlSec: 60 });
  const left = access.listPending();
  assert.equal(left.length, 1, 'the read ask is answered and cleared');
  assert.equal(left[0].tier, 'exec', 'the exec ask is still open');

  // Granting exec (which implies read) clears the rest.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', ttlSec: 60 });
  assert.deepEqual(access.listPending(), []);
});

test('denyPending clears exactly one ask, and an unknown id is a no-op', () => {
  access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', op: 'fs.read', args: { path: '/tmp/x' } });
  const id = access.listPending()[0].id;
  assert.equal(access.denyPending(id), true);
  assert.deepEqual(access.listPending(), []);
  assert.equal(access.denyPending(id), false);
});

test('clearing an ask broadcasts hub-bridge-pending-cleared ONCE, and never when nothing was removed', async () => {
  // Deny: exactly one frame for the one row that went away.
  access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', op: 'fs.read', args: { path: '/tmp/x' } });
  const readId = access.listPending()[0].id;
  broadcasts = [];
  assert.equal(access.denyPending(readId), true);
  assert.equal(broadcasts.length, 1, 'one frame per deny');
  assert.equal(broadcasts[0].type, 'hub-bridge-pending-cleared');
  assert.deepEqual(broadcasts[0].ids, [readId]);

  // A no-op deny (unknown id) broadcasts nothing.
  broadcasts = [];
  assert.equal(access.denyPending(readId), false);
  assert.deepEqual(broadcasts, [], 'nothing removed → no frame');

  // A grant that answers TWO open asks is ONE batch, with both ids.
  // The read triple denied above is
  // remembered for DENY_TTL_SEC, so let that deny lapse before the same triple asks again.
  clock += access.DENY_TTL_SEC * 1000;
  access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', op: 'fs.read', args: { path: '/tmp/x' } });
  access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', op: 'exec', args: { command: 'ls' } });
  const ids = access.listPending().map((row) => row.id).sort();
  assert.equal(ids.length, 2);
  broadcasts = [];
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', ttlSec: 60 });
  assert.equal(broadcasts.length, 1, 'one frame per removal batch');
  assert.equal(broadcasts[0].type, 'hub-bridge-pending-cleared');
  assert.deepEqual(broadcasts[0].ids.slice().sort(), ids, 'both answered asks are named');

  // A grant that answers NO open ask broadcasts nothing.
  broadcasts = [];
  await access.grantGrants({ machineId: MACHINE, callerSessionId: 'a-session-with-no-ask', tier: 'read', ttlSec: 60 });
  assert.deepEqual(broadcasts, [], 'a grant with no open ask is silent');
});

// ---------------------------------------------------------------------------------------------
// The trust policy
// ---------------------------------------------------------------------------------------------

test('trust always allows read/exec via trust, while browser needs its own grant and otherwise raises the ask', async () => {
  await access.writeTrust({ machines: { [MACHINE]: 'always' } });
  assert.equal(access.trustFor(MACHINE), 'always');
  // `always` keeps its old short-circuit for read/exec, byte for byte.
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read' }), { allow: true, via: 'trust' });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec' }), { allow: true, via: 'trust' });
  assert.deepEqual(access.listPending(), [], 'a trust-covered tier never creates an ask');

  // Machine trust is never BROWSER consent — the browser tier falls through the trust
  // short-circuit and, with no grant, raises the owner's ask (exactly one row) instead of allowing.
  const ask = access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser' });
  assert.equal(ask.allow, false);
  assert.equal(ask.code, 'hub_grant_required');
  assert.equal(ask.tier, 'browser');
  assert.equal(typeof ask.pendingId, 'string');
  assert.notEqual(ask.pendingId, '');
  const pending = access.listPending();
  assert.equal(pending.length, 1, 'the browser ask is one pending row');
  assert.equal(pending[0].id, ask.pendingId);
  assert.equal(pending[0].tier, 'browser');
  assert.equal(pending[0].machineId, MACHINE);
  assert.equal(pending[0].callerSessionId, CALLER);

  // A second ask reuses that row (one row per machine+session+tier).
  const second = access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser' });
  assert.equal(second.pendingId, ask.pendingId);
  assert.equal(second.allow, false);
  assert.equal(access.listPending().length, 1);

  // An explicit browser grant then answers it via 'grant' — trust 'always' never had to change.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser', ttlSec: 60, origins: ['https://example.com'] });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser' }), { allow: true, via: 'grant' });
  assert.deepEqual(access.listPending(), [], 'the grant clears the ask it answered');

  await access.writeTrust({ machines: { [MACHINE]: 'never' } });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read' }), { allow: false, code: 'hub_bridge_denied' });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser' }), { allow: false, code: 'hub_bridge_denied' });
  assert.deepEqual(access.listPending(), [], 'never creates no ask either');

  // The file default applies to any machine without its own row.
  await access.writeTrust({ default: 'always', machines: { [MACHINE]: 'never' } });
  assert.equal(access.trustFor('some-other-machine'), 'always');
  assert.equal(access.trustFor(MACHINE), 'never');
});

test('Always allow: a trust write that makes a machine \'always\' clears ITS open asks in one frame, and no other machine\'s', async () => {
  const OTHER = 'some-other-box';
  access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', op: 'fs.read', args: { path: '/tmp/x' } });
  access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', op: 'exec', args: { command: 'ls' } });
  access.decide({ machineId: OTHER, callerSessionId: CALLER, tier: 'exec', op: 'exec', args: { command: 'ls' } });
  const mine = access.listPending().filter((row) => row.machineId === MACHINE).map((row) => row.id).sort();
  assert.equal(mine.length, 2);
  broadcasts = [];
  await access.writeTrust({ machines: { [MACHINE]: 'always' } });
  assert.equal(broadcasts.length, 1, 'one frame per trust write');
  assert.equal(broadcasts[0].type, 'hub-bridge-pending-cleared');
  assert.deepEqual(broadcasts[0].ids.slice().sort(), mine);
  assert.deepEqual(access.listPending().map((row) => row.machineId), [OTHER], 'the other machine still asks');

  // A trust write that trusts nobody new is silent.
  broadcasts = [];
  await access.writeTrust({ machines: { [OTHER]: 'never' } });
  assert.deepEqual(broadcasts, []);
  assert.equal(access.listPending().length, 1, 'never does not answer an ask — Deny does');
});

test('the trust file is written atomically, mode 0600, and re-read per decision', async () => {
  const written = await access.writeTrust({ machines: { [MACHINE]: 'always' } });
  assert.equal(written.v, 1);
  assert.equal(written.default, 'ask');

  const file = access.trustPath();
  assert.equal(path.basename(file), access.TRUST_FILE);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the policy file is owner-only');
  // No half-written sibling survives the rename.
  assert.deepEqual(fs.readdirSync(tmpRoot).filter((name) => name.includes('.tmp-')), []);

  // A hand-edit on disk is picked up by the next decision (mtime+size cache, never a stale read).
  fs.writeFileSync(file, JSON.stringify({ v: 1, default: 'ask', machines: { [MACHINE]: 'never' } }));
  assert.equal(access.trustFor(MACHINE), 'never');

  // Junk collapses to the documented default rather than to ambient trust.
  fs.writeFileSync(file, '{not json');
  assert.equal(access.trustFor(MACHINE), 'ask');

  await assert.rejects(() => access.writeTrust({ machines: { [MACHINE]: 'sometimes' } }), (error) => error.code === 'trust_value_invalid');
  await assert.rejects(() => access.writeTrust({ default: 'sure' }), (error) => error.code === 'trust_value_invalid');
});

// ---------------------------------------------------------------------------------------------
// The audit
// ---------------------------------------------------------------------------------------------

test('an executed op audits an args DIGEST and never the raw args', async () => {
  hubBridge.registerOp('echo', { tier: 'read', run: async (args) => ({ echoed: args.path }) });
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', ttlSec: 60 });

  const sent = await sendRequest({ op: 'echo', args: { path: '/etc/hosts', secret: 'hunter2' } });
  assert.equal(sent.ok, true);
  assert.deepEqual(sent.result, { echoed: '/etc/hosts' });

  const lines = await auditLines();
  assert.equal(lines.length, 1);
  const row = lines[0];
  assert.equal(row.machineId, MACHINE);
  assert.equal(row.callerSessionId, CALLER);
  assert.equal(row.op, 'echo');
  assert.equal(row.tier, 'read');
  assert.equal(row.via, 'grant');
  assert.equal(row.ok, true);
  assert.equal(row.code, '');
  assert.equal(row.argsDigest, crypto.createHash('sha256').update(JSON.stringify({ path: '/etc/hosts', secret: 'hunter2' }), 'utf8').digest('hex'));
  const raw = fs.readFileSync(path.join(tmpRoot, access.AUDIT_FILE), 'utf8');
  assert.equal(raw.includes('hunter2'), false, 'raw args never reach the audit file');
});

test('a tier-none op is audited too, with via none', async () => {
  hubBridge.registerOp('ping', { tier: 'none', run: async () => ({ at: 1 }) });
  const sent = await sendRequest({ op: 'ping', args: {} });
  assert.equal(sent.ok, true);
  const lines = await auditLines();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].via, 'none');
  assert.equal(lines[0].tier, 'none');
});

// Rewritten from "not executed and NOT audited" to the current contract — the
// op is still NEVER executed, but the refusal now writes ONE row per (machineId, callerSessionId, tier,
// code) per 60 s (injected clock). A future change that floods or drops refusal rows fails here.
test('a REFUSED op is not executed and is audited exactly once per window', async () => {
  let runs = 0;
  hubBridge.registerOp('echo', { tier: 'read', run: async () => { runs += 1; return { ok: 1 }; } });

  // Ten retries of the SAME triple inside one window: ten refusals, ONE row, and never a run.
  for (let i = 0; i < 10; i += 1) {
    const sent = await sendRequest({ rid: `rid-retry-${i}`, op: 'echo', args: { path: '/etc/hosts' } });
    assert.equal(sent.error.code, 'hub_grant_required');
  }
  assert.equal(runs, 0, 'the op is NEVER executed');

  const lines = await auditLines();
  assert.equal(lines.length, 1, 'one refusal row for the triple, no matter how many retries');
  assert.equal(lines[0].kind, 'refusal');
  assert.equal(lines[0].code, 'hub_grant_required');
  assert.equal(lines[0].tier, 'read');
  assert.equal(lines[0].op, 'echo');
  assert.equal(lines[0].machineId, MACHINE);
  assert.equal(lines[0].callerSessionId, CALLER);
  assert.ok(lines[0].pendingId, 'the row names the pending ask the operator must answer');
  // The raw args still never reach the file — only the digest the sink derives.
  assert.equal(fs.readFileSync(path.join(tmpRoot, access.AUDIT_FILE), 'utf8').includes('/etc/hosts'), false);

  // A step PAST the window writes another row for the same triple (the injected clock decides).
  clock += 60_000;
  await sendRequest({ rid: 'rid-next-window', op: 'echo', args: { path: '/etc/hosts' } });
  // A different TIER is a different triple — its own row, immediately.
  clock += 1;
  await sendRequest({ rid: 'rid-other-tier', op: 'exec', args: { command: 'hostname' } });

  const after = await auditLines();
  assert.deepEqual(after.map((row) => [row.tier, row.code]), [
    ['read', 'hub_grant_required'],
    ['read', 'hub_grant_required'],
    ['exec', 'hub_grant_required'],
  ], 'a new window and a new triple each write their own row');
  assert.equal(runs, 0, 'no refusal ever ran the op');
});

test("recentAudit filters by machine, is newest-first, and honours the limit", async () => {
  access.audit({ at: 1, machineId: MACHINE, callerSessionId: CALLER, op: 'exec', tier: 'exec', via: 'grant', args: { command: 'a' }, ok: true, code: '', ms: 5 });
  access.audit({ at: 2, machineId: 'other-machine', callerSessionId: CALLER, op: 'exec', tier: 'exec', via: 'grant', args: { command: 'b' }, ok: true, code: '', ms: 6 });
  access.audit({ at: 3, machineId: MACHINE, callerSessionId: CALLER, op: 'fs.read', tier: 'read', via: 'trust', args: { path: '/x' }, ok: false, code: 'exec_failed', ms: 7 });

  const mine = await access.recentAudit({ machineId: MACHINE });
  assert.deepEqual(mine.map((row) => row.op), ['fs.read', 'exec'], 'newest first, filtered by machine');
  assert.equal(mine[1].argsDigest, crypto.createHash('sha256').update(JSON.stringify({ command: 'a' }), 'utf8').digest('hex'));

  const all = await access.recentAudit({});
  assert.equal(all.length, 3);
  assert.equal((await access.recentAudit({ limit: 1 })).length, 1);

  // ADAPTED: the read is served from the store's per-machine INDEX once it is built, so an
  // `rm` from outside the store no longer turns the history into `[]` — the index is the truth until
  // a rotation or a clear dirties it. The assertion that survives is "never a throw": what it saw
  // before the rm is still what it reports (and it is the parsed rows, labels included).
  fs.rmSync(path.join(tmpRoot, access.AUDIT_FILE), { force: true });
  const afterRm = await access.recentAudit({});
  assert.equal(afterRm.length, 3, 'the built index still answers — never a throw');
  assert.deepEqual(afterRm.map((row) => row.op), ['fs.read', 'exec', 'exec']);

  // A FRESH store over a missing file is an empty history, never a throw (the old assertion's intent).
  access._resetForTests();
  access.configure(makeDeps());
  assert.deepEqual(await access.recentAudit({}), []);
});

// ---------------------------------------------------------------------------------------------
// The redacted label
// ---------------------------------------------------------------------------------------------

test('(access level): 200 queued audit() calls across a 4 MiB rotation boundary lose no row', async () => {
  // Fill the live file just under the production cap so the FIRST queued append rotates it —
  // the boundary the old tail read had no answer for.
  const file = path.join(tmpRoot, access.AUDIT_FILE);
  const filler = `${Array.from({ length: 20_000 }, (_, i) => JSON.stringify({ at: i, machineId: 'filler', op: 'exec', ok: true, pad: 'x'.repeat(180) })).join('\n')}\n`;
  fs.writeFileSync(file, filler);
  assert.ok(fs.statSync(file).size >= 4 * 1024 * 1024, `the filler is over the 4 MiB cap (${fs.statSync(file).size} B)`);

  for (let i = 0; i < 200; i += 1) {
    access.audit({ at: 5_000_000 + i, machineId: MACHINE, callerSessionId: CALLER, op: 'exec', tier: 'exec', via: 'grant', args: { command: `run-${i}` }, ok: i % 2 === 0, ms: i });
  }
  await access.flushAudit();

  assert.equal(fs.existsSync(`${file}.1`), true, 'the boundary was crossed');
  const rows = await access.recentAudit({ machineId: MACHINE, limit: 200 });
  assert.equal(rows.length, 200, 'every queued call is on disk and readable');
  assert.deepEqual(rows.map((row) => row.ms), Array.from({ length: 200 }, (_, i) => 199 - i), 'newest first, none lost or torn');
});

test('argsLabel is the first program token / basename / tool name, and nothing else', () => {
  const cases = [
    ['exec', { command: 'FOO=1 BAR=2 /usr/bin/git status' }, 'git'],
    ['exec', { command: 'cd ~/x; ls' }, 'cd'],
    ['exec', { command: 'python3 -c "print(1)"' }, 'python3'],
    ['exec', { command: '  ls  -la  ' }, 'ls'],
    ['exec', { command: 'ls;' }, 'ls'],
    ['exec', { command: 'x'.repeat(40) }, ''],
    ['exec', { command: 'émoji' }, ''],
    ['exec', { command: '' }, ''],
    ['exec', {}, ''],
    ['fs.read', { path: '/a/b/secret.env' }, 'secret.env'],
    ['fs.write', { path: '/a/b/c.txt' }, 'c.txt'],
    ['fs.list', { path: '/' }, ''],
    ['mcp.call', { tool: 'search' }, 'search'],
    ['session.read', { command: 'ls -la' }, ''],
    ['', { command: 'ls' }, ''],
  ];
  for (const [op, args, expected] of cases) {
    assert.equal(access.argsLabel(op, args), expected, `argsLabel(${op}, ${JSON.stringify(args)})`);
  }
  // The label is a WHITELIST: a name with a character outside the charset is dropped, never escaped.
  assert.equal(access.argsLabel('exec', { command: '/tmp/we$ird' }), '');
});

test('the row carries the redacted label and the raw command text still never reaches the file', async () => {
  access.audit({
    op: 'exec',
    machineId: MACHINE,
    callerSessionId: CALLER,
    tier: 'exec',
    via: 'grant',
    args: { command: 'echo SENTINEL_ARG_123' },
    ok: true,
  });
  await access.flushAudit();

  const raw = fs.readFileSync(path.join(tmpRoot, access.AUDIT_FILE), 'utf8');
  assert.equal(raw.includes('"label":"echo"'), true, 'the first program token is the label');
  assert.equal(raw.includes('SENTINEL_ARG_123'), false, 'raw args never reach the audit file');
  assert.equal(raw.includes('"command"'), false, 'not even the key');
});

test('an op with no safe label writes no `label` key at all', async () => {
  access.audit({ op: 'session.read', machineId: MACHINE, callerSessionId: CALLER, tier: 'read', via: 'grant', args: { ref: 'abc' }, ok: true });
  await access.flushAudit();
  const [row] = await auditLines();
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'label'), false);
});

// ---------------------------------------------------------------------------------------------
// Scope ('*') and duration (always)
// ---------------------------------------------------------------------------------------------

test('a "*" 1-hour read grant answers two sessions of the machine, clearing both asks in ONE frame', async () => {
  // Two DIFFERENT sessions of the same machine raise unanswered read asks (N workers, N asks).
  access.decide({ machineId: MACHINE, callerSessionId: 'worker-a', tier: 'read', op: 'fs.read', args: { path: '/tmp/a' } });
  access.decide({ machineId: MACHINE, callerSessionId: 'worker-b', tier: 'read', op: 'fs.read', args: { path: '/tmp/b' } });
  const asks = access.listPending().map((row) => row.id).sort();
  assert.equal(asks.length, 2);
  broadcasts = [];

  // The answer through the REAL route handler: POST /api/hub-bridge/grants.
  const res = await callRoute(hubBridgeApi.handleCreateGrant, {
    machineId: MACHINE,
    callerSessionId: access.ALL_SESSIONS,
    tier: 'read',
    ttlSec: 3600,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.ok, true);
  assert.deepEqual(res.payload.grant, {
    machineId: MACHINE,
    callerSessionId: '*',
    tier: 'read',
    scope: 'machine',
    always: false,
    ttlSec: 3600,
    expiresAt: clock + 3_600_000,
    // A TTL mint now acks AFTER its
    // file write, so the answer says whether that write succeeded. The temp data dir makes it `true`.
    persisted: true,
  });

  // BOTH sessions (and a third one that never asked) are allowed for read — that is the scope axis.
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: 'worker-a', tier: 'read' }), { allow: true, via: 'grant' });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: 'worker-b', tier: 'read' }), { allow: true, via: 'grant' });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: 'worker-c', tier: 'read' }), { allow: true, via: 'grant' });

  // The two answered asks went away in ONE frame naming both, and nothing is left pending.
  const cleared = broadcasts.filter((frame) => frame.type === 'hub-bridge-pending-cleared');
  assert.equal(cleared.length, 1, 'one frame per removal batch');
  assert.deepEqual(cleared[0].ids.slice().sort(), asks, 'both answered asks are named');
  assert.deepEqual(access.listPending(), []);

  // The same route refuses the two malformed bodies with the documented 400.
  const badTier = await callRoute(hubBridgeApi.handleCreateGrant, { machineId: MACHINE, callerSessionId: 'w', tier: 'sudo' });
  assert.equal(badTier.statusCode, 400);
  assert.equal(badTier.payload.error.code, 'grant_invalid');
  const badJson = await callRoute(hubBridgeApi.handleCreateGrant, null, { invalidJson: true });
  assert.equal(badJson.statusCode, 400);
  assert.equal(badJson.payload.error.code, 'invalid_json');
});

test('an `always` grant is persisted in the trust file and survives a module reset (a restart)', async () => {
  const sessionGrant = await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', always: true });
  const machineGrant = await access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'exec', always: true });
  assert.deepEqual(sessionGrant, {
    machineId: MACHINE, callerSessionId: CALLER, tier: 'read', scope: 'session', always: true, ttlSec: null, expiresAt: null,
  });
  assert.deepEqual(machineGrant, {
    machineId: MACHINE, callerSessionId: '*', tier: 'exec', scope: 'machine', always: true, ttlSec: null, expiresAt: null,
  });

  // They live in the SAME file as the trust rows, under `grants` — and never in `machines`.
  const onDisk = JSON.parse(fs.readFileSync(access.trustPath(), 'utf8'));
  assert.equal(onDisk.v, 1);
  assert.deepEqual(onDisk.grants.map((row) => [row.machineId, row.callerSessionId, row.tier]), [
    [MACHINE, CALLER, 'read'],
    [MACHINE, '*', 'exec'],
  ]);
  assert.equal(onDisk.grants[0].at, clock, 'the row carries when it was minted');
  assert.deepEqual(onDisk.machines, {}, 'a grant never writes machine trust');

  // A "restart": every bit of in-memory state is gone, the data dir is not.
  access._resetForTests();
  access.configure(makeDeps());
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read' }), { allow: true, via: 'grant' });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: 'a-session-never-granted', tier: 'exec' }), { allow: true, via: 'grant' });

  // listGrants reports both kinds with the fixed shape and order (session rows before '*').
  const rows = access.listGrants();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.always, true);
    assert.equal(row.ttlSec, null);
    assert.equal(row.expiresAt, null);
  }
  assert.deepEqual(rows.map((row) => [row.callerSessionId, row.scope]), [[CALLER, 'session'], ['*', 'machine']]);
});

test('each of the four kinds covers only its own tier, and none of them changes trustFor (no mesh)', async () => {
  const kinds = [
    { key: 'session-hour', callerSessionId: CALLER, always: false },
    { key: 'machine-hour', callerSessionId: access.ALL_SESSIONS, always: false },
    { key: 'session-always', callerSessionId: CALLER, always: true },
    { key: 'machine-always', callerSessionId: access.ALL_SESSIONS, always: true },
  ];
  for (const kind of kinds) {
    // Each kind is judged against a clean machine: no in-memory grant, no trust file.
    access._resetForTests();
    access.configure(makeDeps());
    fs.rmSync(access.trustPath(), { force: true });

    const grant = await access.grantGrants({
      machineId: MACHINE, callerSessionId: kind.callerSessionId, tier: 'read', ttlSec: 3600, always: kind.always,
    });
    assert.equal(grant.always, kind.always, `${kind.key}: the duration axis rides the row`);
    assert.equal(grant.scope, kind.callerSessionId === access.ALL_SESSIONS ? 'machine' : 'session', kind.key);

    const caller = kind.callerSessionId === access.ALL_SESSIONS ? 'any-worker-session' : CALLER;
    assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: caller, tier: 'read' }), { allow: true, via: 'grant' }, `${kind.key} allows read`);

    const exec = access.decide({ machineId: MACHINE, callerSessionId: caller, tier: 'exec' });
    assert.equal(exec.allow, false, `${kind.key} does NOT allow exec (the asked tier only)`);
    assert.equal(exec.code, 'hub_grant_required', kind.key);
    assert.equal(access.decide({ machineId: MACHINE, callerSessionId: caller, tier: 'browser' }).code, 'hub_grant_required', `${kind.key} drives no browser`);

    // Vs the trusted case: none of the four writes machine trust, so the mesh's desired set sees nothing.
    assert.equal(access.trustFor(MACHINE), 'ask', `${kind.key} leaves trust at ask`);
    assert.equal(access.readTrust().default, 'ask', kind.key);
    assert.equal(access.readTrust().machines[MACHINE], undefined, kind.key);

    // And a session the grant does NOT name is still asked (a session grant is not machine-wide).
    if (kind.callerSessionId !== access.ALL_SESSIONS) {
      assert.equal(access.decide({ machineId: MACHINE, callerSessionId: 'somebody-else', tier: 'read' }).code, 'hub_grant_required', kind.key);
    }
  }

  // exec ⊇ read, on the durable axis too (IMPLIES is not per-duration).
  access._resetForTests();
  access.configure(makeDeps());
  fs.rmSync(access.trustPath(), { force: true });
  await access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'exec', always: true });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: 'w1', tier: 'read' }), { allow: true, via: 'grant' });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: 'w1', tier: 'exec' }), { allow: true, via: 'grant' });
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: 'w1', tier: 'browser' }).code, 'hub_grant_required');
});

test('a caller that claims to be "*" (or names nothing) is refused, and creates no ask', () => {
  for (const callerSessionId of [access.ALL_SESSIONS, '']) {
    const decision = access.decide({ machineId: MACHINE, callerSessionId, tier: 'read', op: 'fs.read', args: { path: '/tmp/x' } });
    assert.deepEqual(decision, { allow: false, code: 'hub_bridge_denied' }, `caller ${JSON.stringify(callerSessionId)}`);
  }
  assert.deepEqual(access.listPending(), [], 'a refused sentinel caller never opens an ask');
  assert.deepEqual(broadcasts, [], 'and never broadcasts');
});

test('DELETE drops the hour AND the durable rows for the triple; an hour-only revoke never writes the file', async () => {
  // An hour row and a durable row for the SAME triple, plus a durable machine row for contrast.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', ttlSec: 60 });
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', always: true });
  await access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'read', always: true });
  assert.equal(access.listGrants().length, 3);

  const res = await callRoute(hubBridgeApi.handleRevokeGrant, { machineId: MACHINE, callerSessionId: CALLER });
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.removed, 2, 'the hour row and the durable row both go');
  assert.deepEqual(access.listGrants().map((row) => row.callerSessionId), [access.ALL_SESSIONS], 'the machine row is untouched');
  assert.equal(JSON.parse(fs.readFileSync(access.trustPath(), 'utf8')).grants.length, 1, 'the file kept exactly the machine row');

  // An hour-only revoke is memory-only: the trust file is not rewritten at all (a rename would also
  // hand the path a new inode, so identity of inode AND mtime is the honest "nothing was written").
  await access.grantGrants({ machineId: MACHINE, callerSessionId: 'hour-only', tier: 'read', ttlSec: 60 });
  const before = fs.statSync(access.trustPath());
  const text = fs.readFileSync(access.trustPath(), 'utf8');
  assert.equal(await access.revokeGrants({ machineId: MACHINE, callerSessionId: 'hour-only' }), 1);
  const after = fs.statSync(access.trustPath());
  assert.equal(after.ino, before.ino, 'no rewrite: the same file object');
  assert.equal(after.mtimeMs, before.mtimeMs, 'no rewrite: the same mtime');
  assert.equal(fs.readFileSync(access.trustPath(), 'utf8'), text);

  // A revoke that matches nothing is a no-op for memory AND disk.
  assert.equal(await access.revokeGrants({ machineId: MACHINE, callerSessionId: 'never-granted' }), 0);
  assert.equal(fs.statSync(access.trustPath()).ino, before.ino);
});

test('a trust PUT carries the durable grants through; a legacy file reads as []; a bad row drops itself', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', always: true });
  await access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'exec', always: true });

  // PUT /trust merges `machines` and CANNOT add or drop a grant.
  const written = await access.writeTrust({ machines: { [MACHINE]: 'never' } });
  assert.equal(written.machines[MACHINE], 'never');
  assert.deepEqual(written.grants.map((row) => row.tier), ['read', 'exec']);
  assert.deepEqual(JSON.parse(fs.readFileSync(access.trustPath(), 'utf8')).grants.map((row) => row.tier), ['read', 'exec']);

  // Even a body that TRIES to write grants is ignored — only grantGrants/revokeGrants write them.
  const forced = await access.writeTrust({
    machines: { [MACHINE]: 'ask' },
    grants: [{ machineId: 'somewhere-else', callerSessionId: 'evil', tier: 'exec', at: 1 }],
  });
  assert.deepEqual(forced.grants.map((row) => row.machineId), [MACHINE, MACHINE]);

  // A file with no `grants` key at all — an older build, or a rollback — reads as an empty list.
  fs.writeFileSync(access.trustPath(), JSON.stringify({ v: 1, default: 'ask', machines: { [MACHINE]: 'ask' } }));
  assert.deepEqual(access.readTrust().grants, []);
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read' }).code, 'hub_grant_required');

  // Malformed rows are dropped one by one; the one valid row survives and still decides.
  fs.writeFileSync(access.trustPath(), JSON.stringify({
    v: 1,
    default: 'ask',
    machines: {},
    grants: [
      { machineId: MACHINE, callerSessionId: CALLER, tier: 'read', at: 7 },
      { machineId: '', callerSessionId: CALLER, tier: 'read', at: 7 },
      { machineId: MACHINE, callerSessionId: '', tier: 'read', at: 7 },
      { machineId: MACHINE, callerSessionId: CALLER, tier: 'none', at: 7 },
      { machineId: MACHINE, callerSessionId: CALLER, tier: 'sudo', at: 7 },
      { machineId: MACHINE, callerSessionId: CALLER, tier: 'read', at: 9 },
      'nope',
      null,
    ],
  }));
  assert.deepEqual(access.readTrust().grants, [{ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', at: 7 }]);
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read' }), { allow: true, via: 'grant' });

  // `at` is coerced, never trusted: a missing/garbage timestamp becomes 0 rather than NaN.
  fs.writeFileSync(access.trustPath(), JSON.stringify({ v: 1, default: 'ask', machines: {}, grants: [{ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', at: 'soon' }] }));
  assert.equal(access.readTrust().grants[0].at, 0);
});

test('two concurrent `always` grants both land in the trust file (writes are serialized)', async () => {
  // Started WITHOUT awaiting the first: an unserialized read-modify-write would lose one of them.
  const first = access.grantGrants({ machineId: MACHINE, callerSessionId: 'w-a', tier: 'read', always: true });
  const second = access.grantGrants({ machineId: MACHINE, callerSessionId: 'w-b', tier: 'read', always: true });
  await Promise.all([first, second]);
  assert.deepEqual(JSON.parse(fs.readFileSync(access.trustPath(), 'utf8')).grants.map((row) => row.callerSessionId), ['w-a', 'w-b']);

  // Idempotent per triple: the SAME answer twice leaves ONE row.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: 'w-a', tier: 'read', always: true });
  assert.equal(JSON.parse(fs.readFileSync(access.trustPath(), 'utf8')).grants.length, 2);

  // An hour grant for the same triple is a SEPARATE row — the two durations coexist and both list.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: 'w-a', tier: 'read', ttlSec: 60 });
  const rows = access.listGrants().filter((row) => row.callerSessionId === 'w-a' && row.tier === 'read');
  assert.deepEqual(rows.map((row) => row.always), [false, true], 'the hour row is listed before the always row');
});

// ---------------------------------------------------------------------------------------------
// The auth row
// ---------------------------------------------------------------------------------------------

test('the grants/trust/audit rows are user-principal only — a peer-control bearer is refused, loopback passes', () => {
  const rows = [
    ['GET', '/api/hub-bridge/grants'],
    ['POST', '/api/hub-bridge/grants'],
    ['DELETE', '/api/hub-bridge/grants'],
    ['POST', '/api/hub-bridge/pending/abc/deny'],
    ['GET', '/api/hub-bridge/trust'],
    ['PUT', '/api/hub-bridge/trust'],
    ['GET', '/api/hub-bridge/audit'],
    // Clearing the access history is the same user-principal act as reading it.
    ['DELETE', '/api/hub-bridge/audit'],
  ];
  for (const [method, pathname] of rows) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} must have an auth rule`);
    assert.equal(rule.scope, 'admin', `${method} ${pathname} is an admin act`);
    assert.equal(rule.stepUp, 'remote', `${method} ${pathname} steps up for a remote admin`);
    assert.ok(!rule.peerControl, `${method} ${pathname} must NOT admit the peer bearer`);

    const peerAuth = { authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']) };
    const refused = authorize(peerAuth, rule);
    assert.equal(refused.ok, false, `${method} ${pathname}: the box's peer bearer cannot mint a grant`);
    assert.equal(refused.status, 403);
    assert.equal(refused.code, 'insufficient_scope');

    const loopback = { authenticated: true, isLoopback: true, scopes: new Set(['read', 'respond', 'create', 'admin', 'sync']), stepUpFresh: false };
    assert.equal(authorize(loopback, rule, { enforceStepUp: true }).ok, true, `${method} ${pathname}: loopback is the user`);
  }
});

test('the box-side rows are unchanged: loopback-only and NOT peerControl', () => {
  for (const [method, pathname] of [['GET', '/api/hub-bridge/status'], ['POST', '/api/hub-bridge/call']]) {
    const rule = getHttpAuthRule(method, pathname);
    assert.equal(rule.loopbackOnly, true);
    assert.ok(!rule.peerControl);
  }
});

// ---------------------------------------------------------------------------------------------
// The TARGET half:
// POST /api/hub-bridge/relay. Driven through the REAL route handler with only the request/response
// plumbing injected, exactly like the grant routes above.
// ---------------------------------------------------------------------------------------------

test('POST /api/hub-bridge/relay is a peerControl row, and an unauthenticated request is refused', () => {
  const rule = getHttpAuthRule('POST', '/api/hub-bridge/relay');
  assert.ok(rule, 'the relay route must have an auth rule');
  assert.equal(rule.peerControl, true, 'the peer bearer is what admits a relay');
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, true);
  assert.equal(rule.loopbackOnly, undefined, 'the caller is a peer hub, not a local process');

  // The rule layer refuses an unauthenticated request outright (nothing reaches the handler).
  assert.equal(authorize({ authenticated: false, scopes: new Set() }, rule).status, 401);
  // The peer-control bearer is admitted in full, WITHOUT the passkey step-up a machine cannot do.
  assert.equal(authorize({ authenticated: true, isLoopback: false, scopes: new Set(['peer-control']) }, rule, { enforceStepUp: true }).ok, true);
  // A user/device token is admitted only if it already holds `admin` — a lesser token is refused.
  assert.equal(authorize({ authenticated: true, isLoopback: false, scopes: new Set(['read']) }, rule, { enforceStepUp: true }).code, 'insufficient_scope');
  assert.equal(authorize({ authenticated: true, isLoopback: false, scopes: new Set(['admin']) }, rule, { enforceStepUp: true }).ok, true);
});

test('(box-peer) one-authority: a trusted actor drives a relayable op LOCALLY — via \'trust\', no ask', async () => {
  // The relay target runs its OWN gate now, so the actor must be admitted
  // by THIS machine's decision — trust `always` is the same admission a direct lane would get.
  await access.writeTrust({ machines: { 'box-a': 'always' } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-relay-list-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
    fs.mkdirSync(path.join(dir, 'sub'));
    const res = await withCoordinator('hub-1', () => callRoute(hubBridgeApi.handleRelay, {
      v: 1,
      op: 'fs.list',
      args: { path: dir },
      actor: { machineInstanceId: 'box-a', callerSessionId: 's1' },
      via: { hubInstanceId: 'hub-1' },
    }, { ctmAuth: poolRelayAuth('hub-1') }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.ok, true, JSON.stringify(res.payload));
    assert.equal(res.payload.result.path, dir);
    assert.deepEqual(res.payload.result.entries.map((entry) => entry.name).sort(), ['a.txt', 'sub'], 'the same entries the local fs.list op returns');
    const file = res.payload.result.entries.find((entry) => entry.name === 'a.txt');
    assert.equal(file.type, 'file');
    assert.equal(file.size, 5);
    assert.deepEqual(access.listPending(), [], 'trust `always` raises no ask');
    // The relay wrote its own audit line, via the injected sink the file wires to the store —
    // named for the RELAY lane: the decision's own via, `lane`, and the hub that forwarded it.
    const lines = await auditLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].machineId, 'box-a');
    assert.equal(lines[0].via, 'trust', 'the target\'s own decision names how it was admitted');
    assert.equal(lines[0].lane, 'relay');
    assert.equal(lines[0].relayedBy, 'hub-1', 'the store persists the hub that relayed the run (lib/hub-bridge-access.js audit())');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(box-peer): a successful relay writes exactly ONE audit row naming machine, session and via', async () => {
  await access.writeTrust({ machines: { 'box-a': 'always' } });
  const captured = [];
  // Capture the row the LANE writes while still feeding the real store, so both halves are pinned.
  hubBridge.configure(makeBridgeDeps({ audit: (entry) => { captured.push(entry); access.audit(entry); } }));

  const res = await withCoordinator('hub-1', () => callRoute(hubBridgeApi.handleRelay, {
    v: 1,
    op: 'fs.read',
    args: { path: __filename },
    actor: { machineInstanceId: 'box-a', callerSessionId: 's1' },
    via: { hubInstanceId: 'hub-1' },
  }, { ctmAuth: poolRelayAuth('hub-1') }));
  assert.equal(res.payload.ok, true, JSON.stringify(res.payload));

  assert.equal(captured.length, 1, 'exactly one audit row per relay');
  assert.equal(captured[0].machineId, 'box-a');
  assert.equal(captured[0].callerSessionId, 's1');
  assert.equal(captured[0].via, 'trust');
  assert.equal(captured[0].lane, 'relay');
  assert.equal(captured[0].relayedBy, 'hub-1');
  assert.equal(captured[0].tier, 'read');

  await access.flushAudit();
  const lines = await auditLines();
  assert.equal(lines.length, 1, 'the store keeps exactly one row for this relay');
  assert.equal(lines[0].machineId, 'box-a');
  assert.equal(lines[0].callerSessionId, 's1');
  assert.equal(lines[0].via, 'trust');
});

test('(box-peer): a non-relayable op -> relay_op_not_allowed, and the op never runs', async () => {
  let ran = 0;
  hubBridge.registerOp('mcp.call', { tier: 'browser', run: async () => { ran += 1; return { called: true }; } });

  const res = await callRoute(hubBridgeApi.handleRelay, {
    v: 1,
    op: 'mcp.call',
    args: { tool: 'search' },
    actor: { machineInstanceId: 'box-a', callerSessionId: 's1' },
    via: { hubInstanceId: 'hub-1' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.ok, false);
  assert.equal(res.payload.error.code, 'relay_op_not_allowed');
  assert.equal(ran, 0, 'nothing ran');
  assert.deepEqual(await auditLines(), [], 'a refused telegram is not audited');
});

test('(box-peer) one-authority: trustFor(actor) === never -> relay_denied_by_target, op never runs, NO audit row', async () => {
  await access.writeTrust({ machines: { 'box-a': 'never' } });
  assert.equal(access.trustFor('box-a'), 'never');

  let ran = 0;
  hubBridge.registerOp('fs.list', { tier: 'read', run: async () => { ran += 1; return { entries: [] }; } });

  const res = await withCoordinator('hub-1', () => callRoute(hubBridgeApi.handleRelay, {
    v: 1,
    op: 'fs.list',
    args: { path: tmpRoot },
    actor: { machineInstanceId: 'box-a', callerSessionId: 's1' },
    via: { hubInstanceId: 'hub-1' },
  }, { ctmAuth: poolRelayAuth('hub-1') }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.ok, false);
  assert.equal(res.payload.error.code, 'relay_denied_by_target');
  assert.equal(ran, 0, 'the target veto runs nothing');
  assert.deepEqual(await auditLines(), [], 'a refusal is un-audited');

  // A different actor (trust default ask) is NOT vetoed — the veto is keyed on the actor id. It is
  // this machine's own GATE that answers it (`hub_grant_required`), never `relay_denied_by_target`.
  const asked = await withCoordinator('hub-1', () => callRoute(hubBridgeApi.handleRelay, {
    v: 1,
    op: 'fs.list',
    args: { path: tmpRoot },
    actor: { machineInstanceId: 'box-b', callerSessionId: 's2' },
    via: { hubInstanceId: 'hub-1' },
  }, { ctmAuth: poolRelayAuth('hub-1') }));
  assert.equal(asked.payload.ok, false);
  assert.equal(asked.payload.error.code, 'hub_grant_required');
  assert.equal(ran, 0);

  // …and once the target trusts it, the same relay runs — the one-authority run.
  await access.writeTrust({ machines: { 'box-a': 'never', 'box-b': 'always' } });
  const allowed = await withCoordinator('hub-1', () => callRoute(hubBridgeApi.handleRelay, {
    v: 1,
    op: 'fs.list',
    args: { path: tmpRoot },
    actor: { machineInstanceId: 'box-b', callerSessionId: 's2' },
    via: { hubInstanceId: 'hub-1' },
  }, { ctmAuth: poolRelayAuth('hub-1') }));
  assert.equal(allowed.payload.ok, true, JSON.stringify(allowed.payload));
  assert.equal(ran, 1);
});

test('(box-peer): handleRelay validates the frame — disabled / bad version / missing actor / oversized args are named', async () => {
  const base = {
    v: 1,
    op: 'fs.list',
    args: { path: tmpRoot },
    actor: { machineInstanceId: 'box-a', callerSessionId: 's1' },
    via: { hubInstanceId: 'hub-1' },
  };

  process.env.CTM_HUB_BRIDGE = '0';
  try {
    const off = await callRoute(hubBridgeApi.handleRelay, base);
    assert.equal(off.statusCode, 200);
    assert.equal(off.payload.error.code, 'hub_bridge_disabled');
  } finally {
    process.env.CTM_HUB_BRIDGE = '1';
  }

  const badVersion = await callRoute(hubBridgeApi.handleRelay, { ...base, v: 2 });
  assert.equal(badVersion.payload.error.code, 'bad_request');

  const noActor = await callRoute(hubBridgeApi.handleRelay, { ...base, actor: {} });
  assert.equal(noActor.payload.error.code, 'bad_request');
  const blankActor = await callRoute(hubBridgeApi.handleRelay, { ...base, actor: { machineInstanceId: '' } });
  assert.equal(blankActor.payload.error.code, 'bad_request');

  const huge = await callRoute(hubBridgeApi.handleRelay, { ...base, args: { path: tmpRoot, blob: 'x'.repeat(256 * 1024 + 1) } });
  assert.equal(huge.payload.error.code, 'args_too_large');

  const badJson = await callRoute(hubBridgeApi.handleRelay, null, { invalidJson: true });
  assert.equal(badJson.statusCode, 400);
  assert.equal(badJson.payload.error.code, 'invalid_json');
});

// ---------------------------------------------------------------------------------------------
// ONE
// AUTHORITY: the machine that RUNS the op decides, on every lane. POST /api/hub-bridge/relay
// dispatches through the same `handleRequest` the peer/control lanes use, with the hub-attested actor
// as the pinned link identity, so the target's own (machineId, callerSessionId, tier) decision is what
// admits a relayed call, never the hub's trust. The trusted-actor cases below cover the rest: the `never`-veto
// case, the non-relayable case, and the createRelayOp case.
// ---------------------------------------------------------------------------------------------

function relayBody(overrides = {}) {
  return {
    v: 1,
    op: 'fs.list',
    args: { path: tmpRoot },
    actor: { machineInstanceId: 'box-a', machineName: 'Box A', callerSessionId: 's1' },
    via: { hubInstanceId: 'hub-1' },
    ...overrides,
  };
}

test('(one-authority): a relay the target does not trust -> hub_grant_required, a lane:\'relay\' ask, and the op did NOT run', async () => {
  let ran = 0;
  hubBridge.registerOp('exec', { tier: 'exec', run: async () => { ran += 1; return { stdout: '', code: 0 }; } });

  const res = await withCoordinator('hub-1', () => callRoute(hubBridgeApi.handleRelay, relayBody({ op: 'exec', args: { command: 'echo hi' } }), { ctmAuth: poolRelayAuth('hub-1') }));
  assert.equal(res.statusCode, 200, 'a bridge refusal is HTTP-200 DATA, exactly like /api/hub-bridge/call');
  assert.equal(res.payload.ok, false, 'the target\'s own gate refuses it');
  assert.equal(res.payload.error.code, 'hub_grant_required');
  assert.ok(res.payload.error.pendingId, 'the refusal names the ask to approve');
  assert.equal(ran, 0, 'the gate refuses BEFORE the op runs');

  const pending = access.listPending();
  assert.equal(pending.length, 1, 'the target opened exactly one ask, keyed on the ACTOR');
  assert.equal(pending[0].machineId, 'box-a');
  assert.equal(pending[0].callerSessionId, 's1');
  assert.equal(pending[0].tier, 'exec');
  assert.equal(pending[0].lane, 'relay', 'the ask records the lane the frame arrived on');

  // The sentence names WHO/WHERE and the
  // CARD's own ask (`"<title>" (#<ref>)`), states the IDLE rule and its status read. `askExpiresAt` is
  // the store's own close instant for this row — 30 min past its last activity, capped at 24 h.
  assert.equal(typeof res.payload.error.askExpiresAt, 'number'); assert.equal(res.payload.error.askExpiresAt, access.pendingStore().expiresAtOf(pending[0].id));
  const shortRef = ownerAskShortRef(`access:${pending[0].id}`); const askTitle = accessAskTitle({ callerMachineName: 'Box A', tier: 'exec', machineName: 'Hub Laptop' });
  assert.deepEqual([res.payload.error.shortRef, res.payload.error.askTitle], [shortRef, askTitle], 'the refusal carries the card\'s own ref + title');
  assert.equal(res.payload.error.message, `exec on Hub Laptop is not granted for session s1 (from Box A); the owner must allow "${askTitle}" (#${shortRef}) in the need-you inbox — it stays open while this session keeps checking (memda_owner_ask_status with wait_s) and closes 30 min after the last check; check it with memda_owner_ask_status {"ref":"${shortRef}","machine":"Hub Laptop"} before asking the owner, and pass wait_s to wait for the decision; one Allow covers this session on every route for 1 h`);
});

test('(one-authority): ONE Allow on the target covers three relay calls — via \'grant\', lane \'relay\', relayedBy', async () => {
  let ran = 0;
  const rowsWritten = [];
  hubBridge.registerOp('exec', { tier: 'exec', run: async () => { ran += 1; return { stdout: 'ok', code: 0 }; } });
  hubBridge.configure(makeBridgeDeps({ audit: (entry) => { rowsWritten.push(entry); access.audit(entry); } }));

  // The ask comes from the target's own gate; the Allow is keyed on the very triple it was keyed on.
  const asked = await withCoordinator('hub-1', () => callRoute(hubBridgeApi.handleRelay, relayBody({ op: 'exec', args: { command: 'echo hi' } }), { ctmAuth: poolRelayAuth('hub-1') }));
  assert.equal(asked.payload.error.code, 'hub_grant_required');
  await access.grantGrants({ machineId: 'box-a', callerSessionId: 's1', tier: 'exec', ttlSec: 3600 });
  assert.deepEqual(access.listPending(), [], 'the Allow answers the ask it was keyed on');

  for (let i = 0; i < 3; i += 1) {
    const res = await withCoordinator('hub-1', () => callRoute(hubBridgeApi.handleRelay, relayBody({ op: 'exec', args: { command: 'echo hi' } }), { ctmAuth: poolRelayAuth('hub-1') }));
    assert.equal(res.payload.ok, true, JSON.stringify(res.payload));
    assert.equal(res.payload.result.stdout, 'ok', 'the op ran ON THE TARGET, not on the hub');
  }
  assert.equal(ran, 3, 'every granted relay ran');

  // The row the LANE hands its sink: the target's own admission, on the relay lane.
  const laneRows = rowsWritten.filter((row) => row.op === 'exec' && row.ok === true);
  assert.equal(laneRows.length, 3, `one row per run: ${JSON.stringify(rowsWritten)}`);
  assert.deepEqual(
    laneRows.map((row) => [row.machineId, row.via, row.lane, row.relayedBy]),
    Array.from({ length: 3 }, () => ['box-a', 'grant', 'relay', 'hub-1']),
  );
  // …and the PERSISTED rows carry via + lane + relayedBy (the store's own field list, lib/hub-bridge-access.js).
  const lines = (await auditLines()).filter((row) => row.op === 'exec' && row.ok === true);
  assert.deepEqual(lines.map((row) => [row.via, row.lane, row.relayedBy]), Array.from({ length: 3 }, () => ['grant', 'relay', 'hub-1']));
});

test('(one-authority): the hub\'s caller sees the TARGET\'s structured refusal VERBATIM through createRelayOp', async () => {
  // Driven where createRelayOp sits (the hub's lanes call runLocalOp exactly this way). The pair policy
  // lets the hub CARRY it; the target has no trust file and no grant, so only the TARGET can refuse —
  // and the caller must read ITS object, never a flattening.
  let targetReply = null;
  hubBridgeOps.registerRelayOps(hubBridge, {
    machineRows: () => [{ instanceId: 'box-b', displayName: 'Box B', enabled: 1 }],
    selfInstanceId: () => 'hub-instance-1',
    access: { decideRelay: () => ({ allow: true, via: 'trust' }) },
    // The ONE seam a real TCP POST occupies: the target's own relay route, driven in-process, presenting the TARGET's identity for the call and keeping its answer in `targetReply`.
    forward: ({ body }) => asRelayTarget(body, (frame) => withCoordinator('hub-instance-1', () => callRoute(hubBridgeApi.handleRelay, frame, { ctmAuth: poolRelayAuth('hub-instance-1') })))
      .then((answer) => { targetReply = answer; return { ok: true, status: answer.statusCode, text: JSON.stringify(answer.payload) }; }),
    runLocalOp: (op, args, ctx) => hubBridge.runLocalOp(op, args, ctx),
  });

  const verdict = await hubBridge.runLocalOp(
    'relay.exec',
    { target: 'Box B', args: { command: 'uptime' } },
    { link: linkFor(), machineInstanceId: MACHINE, callerSessionId: CALLER, via: 'trust' },
  );
  assert.equal(verdict.ok, false, `the target refuses: ${JSON.stringify(verdict)}`);
  const target = targetReply.payload.error;
  assert.equal(verdict.error.code, target.code);
  assert.equal(verdict.error.message, target.message, 'the target\'s sentence reaches the hub\'s caller unedited');
  // WHERE + WHO + the ask — each compared with the target's own value, so a flattening or a silently
  // dropped field fails here instead of costing the owner a diagnose-by-prose round.
  for (const key of ['tier', 'pendingId', 'servingMachine', 'servingName', 'callerMachine', 'callerName', 'callerSessionId', 'askExpiresAt']) {
    assert.equal(verdict.error[key], target[key], `'${key}' survived the hop verbatim`);
  }
  assert.equal(verdict.error.pendingId, access.listPending()[0].id, 'the ask the owner sees is the target\'s own row');
  assert.equal(access.listPending()[0].lane, 'relay');
});

// =============================================================================================
// The PAIR trust policy a
// relay op is decided with, and the relay audit row.
//
//   The full pair table: actor/target in {always,ask,never} × the pair entry in
//          {absent,always,ask,never} -> relayTrust per the pair rule (never dominates; an explicit
//          entry overrides in both directions; both-always derives 'always'; else the file default).
//   A `relay.<inner>` row carries `target` and the label the INNER op/args would get; a
//          non-relay op's row is unchanged (no `target` key).
//
// Everything is driven through the module API: a temp data dir, nothing here opens a server or a port.
// =============================================================================================

const RELAY_ACTOR = 'ctm-box-a';
const RELAY_TARGET = 'ctm-laptop-b-local-3456';
const RELAY_PAIR = 'ctm-box-a->ctm-laptop-b-local-3456';

test('relayKey is `<actorId>-><targetId>`, and relayTrust is the FULL pair table', async () => {
  assert.equal(access.relayKey(RELAY_ACTOR, RELAY_TARGET), RELAY_PAIR);

  for (const a of ['always', 'ask', 'never']) {
    for (const t of ['always', 'ask', 'never']) {
      for (const entry of [undefined, 'always', 'ask', 'never']) {
        // `null` REMOVES a row, so each cell starts from a clean file (no bleed between cells).
        await access.writeTrust({
          default: 'ask',
          machines: { [RELAY_ACTOR]: a, [RELAY_TARGET]: t, [RELAY_PAIR]: entry === undefined ? null : entry },
        });
        const expected = (a === 'never' || t === 'never' || entry === 'never')
          ? 'never'
          : entry
            ? entry
            : (a === 'always' && t === 'always') ? 'always' : 'ask';
        assert.equal(
          access.relayTrust(RELAY_ACTOR, RELAY_TARGET),
          expected,
          `actor=${a} target=${t} entry=${entry}`,
        );
      }
    }
  }
});

test('the derived value falls back to the FILE DEFAULT, and an explicit pair entry overrides it', async () => {
  // (a) mixed member trust, no pair entry -> the file default, whatever it is.
  await access.writeTrust({ default: 'ask', machines: { [RELAY_ACTOR]: 'ask', [RELAY_TARGET]: 'always' } });
  assert.equal(access.relayTrust(RELAY_ACTOR, RELAY_TARGET), 'ask', 'one `ask` member is the default, not `always`');

  await access.writeTrust({ default: 'never', machines: { [RELAY_ACTOR]: 'ask', [RELAY_TARGET]: 'always' } });
  assert.equal(access.relayTrust(RELAY_ACTOR, RELAY_TARGET), 'never', 'the file default is honoured verbatim');

  // (b) an explicit `always` overrides a mixed (ask/default) pool...
  await access.writeTrust({ default: 'ask', machines: { [RELAY_PAIR]: 'always' } });
  assert.equal(access.relayTrust(RELAY_ACTOR, RELAY_TARGET), 'always');

  // ...and an explicit `ask` overrides a both-always pool (stricter is allowed).
  await access.writeTrust({
    default: 'ask',
    machines: { [RELAY_ACTOR]: 'always', [RELAY_TARGET]: 'always', [RELAY_PAIR]: 'ask' },
  });
  assert.equal(access.relayTrust(RELAY_ACTOR, RELAY_TARGET), 'ask');

  // A `never` on EITHER member beats an explicit `always` pair entry.
  await access.writeTrust({
    default: 'ask',
    machines: { [RELAY_TARGET]: 'never', [RELAY_PAIR]: 'always' },
  });
  assert.equal(access.relayTrust(RELAY_ACTOR, RELAY_TARGET), 'never');
});

test('decideRelay maps the pair value — never denies, always allows via trust, ask delegates to decide()', async () => {
  await access.writeTrust({ default: 'ask', machines: { [RELAY_ACTOR]: 'always', [RELAY_TARGET]: 'always' } });
  assert.deepEqual(relayDecision(), { allow: true, via: 'trust' });

  await access.writeTrust({ default: 'ask', machines: { [RELAY_TARGET]: 'never' } });
  assert.deepEqual(relayDecision(), { allow: false, code: 'hub_bridge_denied' });

  // 'ask' delegates to decide() keyed by the PAIR: a pending row whose machineName is 'A → B'.
  await access.writeTrust({ default: 'ask', machines: { [RELAY_ACTOR]: 'ask', [RELAY_TARGET]: 'ask' } });
  const asked = relayDecision();
  assert.equal(asked.allow, false);
  assert.equal(asked.code, 'hub_grant_required');
  assert.equal(asked.tier, 'exec');
  assert.ok(asked.pendingId, 'the refusal names the pending row');
  const pending = access.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].machineId, RELAY_PAIR, 'the ask is keyed by the PAIR, not either member');
  assert.equal(pending[0].machineName, 'Box A → Box B');
  assert.equal(pending[0].op, 'relay.exec');

  // ...and a durable `always` for the pair key answers the retry (the toolbar's "Always allow").
  await access.writeTrust({ machines: { [RELAY_PAIR]: 'always' } });
  assert.deepEqual(relayDecision(), { allow: true, via: 'trust' });
  assert.deepEqual(access.listPending(), [], 'the grant cleared the pair ask');
});

/** One `decideRelay` call for the pair, at tier exec, with the standard names. */
function relayDecision() {
  return access.decideRelay({
    actorId: RELAY_ACTOR,
    actorName: 'Box A',
    targetId: RELAY_TARGET,
    targetName: 'Box B',
    callerSessionId: CALLER,
    tier: 'exec',
    op: 'relay.exec',
    args: { command: 'hostname' },
  });
}

test('a relay audit row carries `target` and the INNER op\'s label; a plain op\'s row does not', async () => {
  const relayed = access.audit({
    machineId: RELAY_ACTOR,
    callerSessionId: CALLER,
    op: 'relay.exec',
    tier: 'exec',
    via: 'trust',
    args: { target: 'Box B', args: { command: 'hostname' } },
  });
  assert.equal(relayed.op, 'relay.exec');
  assert.equal(relayed.target, 'Box B');
  assert.equal(relayed.label, 'hostname', 'the label comes from the INNER op + args');
  // The FULL outer args (target included) are digested, never written.
  assert.equal(relayed.argsDigest, access.digestArgs({ target: 'Box B', args: { command: 'hostname' } }));
  assert.equal(Object.prototype.hasOwnProperty.call(relayed, 'command'), false);

  // The label rule is exactly what a plain `exec` with the inner args would produce.
  const plain = access.audit({
    machineId: RELAY_ACTOR, callerSessionId: CALLER, op: 'exec', tier: 'exec', via: 'trust', args: { command: 'hostname' },
  });
  assert.equal(relayed.label, plain.label);
  assert.equal(Object.prototype.hasOwnProperty.call(plain, 'target'), false, 'a non-relay row gains no `target` key');

  // A relay row for a read op labels the inner path, and a whitespace-padded target is trimmed.
  const read = access.audit({
    machineId: RELAY_ACTOR,
    callerSessionId: CALLER,
    op: 'relay.fs.read',
    tier: 'read',
    via: 'trust',
    args: { target: '  Box B  ', args: { path: '/etc/hosts' } },
  });
  assert.equal(read.target, 'Box B');
  assert.equal(read.label, 'hosts');

  const onDisk = await auditLines();
  const last = onDisk[onDisk.length - 1];
  assert.equal(last.op, 'relay.fs.read');
  assert.equal(last.target, 'Box B');
  assert.equal(last.label, 'hosts');
});

test('a relay row with no string target is left exactly as an opaque op (no `target`, no label)', () => {
  const row = access.audit({
    machineId: RELAY_ACTOR, callerSessionId: CALLER, op: 'relay.exec', tier: 'exec', via: 'trust', args: { args: { command: 'hostname' } },
  });
  assert.equal(row.op, 'relay.exec');
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'target'), false);
  // No string target -> not a relay row, so the label comes from argsLabel('relay.exec', …),
  // which recognises no `relay.*` op and yields ''.
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'label'), false);
});
