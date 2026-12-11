'use strict';

// The audit of a
// REFUSED gated op (deduped) and of the API grant MINT/REVOKE rows.
//
// Why: a "refused right after approval" report could not be settled from the hub's own log, because a
// refusal wrote no row. This adds one — bounded, so a retry storm cannot flood it.
//
//   A refused gated op writes exactly ONE kind:'refusal' row; ten refusals of the same triple
//         inside 60 s still write one; a step past 60 s (injected clock) writes another. The op is
//         never executed.
//   POST /api/hub-bridge/grants writes kind:'grant', surface:'api' with the stored tier, scope,
//         ttlSec, always and persisted; DELETE writes kind:'revoke'.
//   Neither row holds raw args — only the existing digest rules.
//   meta-test: 1,000 refusals of one triple produce one row per injected 60 s step.
//
// Everything is driven directly: a temp data dir, an injected clock and the pure dedupe map. No server,
// no port, no child process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../lib/hub-bridge-access');
const hubBridge = require('../lib/hub-bridge');
const hubBridgeApi = require('../lib/api/hub-bridge');
const {
  createRefusalAudit,
  REFUSAL_WINDOW_MS,
  REFUSAL_MAX_KEYS,
} = require('../lib/hub-bridge-refusal-audit');

const MACHINE = 'box-instance-1';
const MACHINE_NAME = 'Box A';
const CALLER = 'caller-session-1';

let tmpRoot = '';
let clock = 1_000_000;
let uuidSeq = 0;
let broadcasts = [];

function makeDeps(overrides = {}) {
  return {
    dataDir: tmpRoot,
    now: () => clock,
    randomUUID: () => `pending-${++uuidSeq}`,
    broadcast: (frame) => broadcasts.push(frame),
    ...overrides,
  };
}

/** The ownership picture, in-process: the caller session is mirrored from MACHINE and nothing else is. */
function makeBridgeDeps(overrides = {}) {
  return {
    selfIdentity: () => ({ instanceId: 'hub-instance-1', displayName: 'Hub Laptop' }),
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

/** Drive one request through the dispatcher, returning the single response frame it wrote. */
async function sendRequest(overrides = {}) {
  const frames = [];
  const request = {
    type: 'hub-bridge-request',
    v: 1,
    rid: `rid-${++uuidSeq}`,
    callerSessionId: CALLER,
    op: 'exec',
    args: { command: 'hostname' },
    deadlineMs: 30000,
    ...overrides,
  };
  await hubBridge.handleRequest(linkFor(), request, (frame) => frames.push(frame));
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

// The REAL handlers of lib/api/hub-bridge.js, with only the request/response plumbing injected.
let apiBody = {};
let apiInvalidJson = false;
let apiReply = null;
function readApiBody() {
  if (apiInvalidJson) throw new Error('invalid_json');
  return apiBody;
}
function sendApiReply(res, statusCode, payload) {
  apiReply = { statusCode, payload };
}
async function callRoute(handler, body, { invalidJson = false } = {}) {
  apiBody = body;
  apiInvalidJson = invalidJson;
  apiReply = null;
  await handler({}, {});
  return apiReply;
}

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-refusal-audit-'));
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
  fs.rmSync(path.join(tmpRoot, access.TRUST_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.AUDIT_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.TTL_GRANTS_FILE), { force: true });
  access._resetForTests();
  access.configure(makeDeps());
  hubBridge._resetForTests();
  hubBridge.configure(makeBridgeDeps());
});

test.after(() => {
  access._resetForTests();
  hubBridge._resetForTests();
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// The dedupe map itself — pure, injected clock, recording sink
// ---------------------------------------------------------------------------------------------

test('note() writes once, suppresses inside the window, and writes again at the window edge', () => {
  let t = 1_000;
  const rows = [];
  const map = createRefusalAudit({ audit: (row) => rows.push(row), now: () => t });
  const triple = { machineId: 'm1', callerSessionId: 's1', tier: 'read', code: 'hub_grant_required' };

  assert.equal(REFUSAL_WINDOW_MS, 60_000, 'the window is 60 s');
  assert.equal(map.note(triple), true, 'the first refusal writes');
  assert.equal(map.note(triple), false, 'a repeat inside the window is suppressed');
  assert.equal(rows.length, 1);

  t += 59_999;
  assert.equal(map.note(triple), false, 'still inside the window');
  t += 1; // exactly one window after the first write
  assert.equal(map.note(triple), true, 'the window edge writes again');
  assert.equal(rows.length, 2);
});

test('the key is (machineId, callerSessionId, tier, code) — every other triple is its own row', () => {
  const t = 0;
  const rows = [];
  const map = createRefusalAudit({ audit: (row) => rows.push(row), now: () => t });
  map.note({ machineId: 'm1', callerSessionId: 's1', tier: 'read', code: 'hub_grant_required' });
  map.note({ machineId: 'm1', callerSessionId: 's1', tier: 'exec', code: 'hub_grant_required' }); // tier
  map.note({ machineId: 'm1', callerSessionId: 's1', tier: 'read', code: 'hub_bridge_denied' }); // code
  map.note({ machineId: 'm2', callerSessionId: 's1', tier: 'read', code: 'hub_grant_required' }); // machine
  map.note({ machineId: 'm1', callerSessionId: 's2', tier: 'read', code: 'hub_grant_required' }); // session
  map.note({ machineId: 'm1', callerSessionId: 's1', tier: 'read', code: 'hub_grant_required' }); // dup
  assert.equal(rows.length, 5, 'five distinct triples wrote; the sixth was the first one again');
});

test('reset() forgets every triple', () => {
  const t = 0;
  const rows = [];
  const map = createRefusalAudit({ audit: (row) => rows.push(row), now: () => t });
  const triple = { machineId: 'm', callerSessionId: 's', tier: 'read', code: 'c' };
  map.note(triple);
  map.note(triple);
  map.reset();
  assert.equal(map.note(triple), true, 'after a reset the triple writes again');
  assert.equal(rows.length, 2);
});

test('the map is size-bounded — the OLDEST triple is evicted, the newest is still suppressed', () => {
  const t = 0;
  const rows = [];
  const map = createRefusalAudit({ audit: (row) => rows.push(row), now: () => t });
  for (let i = 0; i <= REFUSAL_MAX_KEYS; i += 1) {
    assert.equal(map.note({ machineId: 'm', callerSessionId: 's', tier: 'read', code: `c${i}` }), true);
  }
  assert.equal(rows.length, REFUSAL_MAX_KEYS + 1, 'one more triple than the ceiling all wrote once');

  // c0 fell off the ceiling; c<max> is still held.
  assert.equal(map.note({ machineId: 'm', callerSessionId: 's', tier: 'read', code: 'c0' }), true, 'the evicted oldest writes again');
  assert.equal(map.note({ machineId: 'm', callerSessionId: 's', tier: 'read', code: `c${REFUSAL_MAX_KEYS}` }), false, 'the newest is still held');
});

// ---------------------------------------------------------------------------------------------
// A refused gated op is audited once per window, and never runs
// ---------------------------------------------------------------------------------------------

test("a refused gated op writes exactly ONE kind:'refusal' row per window and is NEVER executed", async () => {
  let runs = 0;
  hubBridge.registerOp('echo', { tier: 'read', run: async () => { runs += 1; return { ok: 1 }; } });

  for (let i = 0; i < 10; i += 1) {
    const sent = await sendRequest({ rid: `rid-a-${i}`, op: 'echo', args: { path: '/etc/hosts' } });
    assert.equal(sent.ok, false);
    assert.equal(sent.error.code, 'hub_grant_required');
  }
  assert.equal(runs, 0, 'the op is NEVER executed');

  const first = await auditLines();
  assert.equal(first.length, 1, 'ten refusals of one triple inside the window write ONE row');
  const row = first[0];
  assert.equal(row.kind, 'refusal');
  assert.equal(row.code, 'hub_grant_required');
  assert.equal(row.tier, 'read');
  assert.equal(row.op, 'echo');
  assert.equal(row.machineId, MACHINE);
  assert.equal(row.callerSessionId, CALLER);
  assert.ok(row.pendingId, 'the row names the pending ask the operator must answer');

  // One injected 60 s step writes a second row for the same triple.
  clock += REFUSAL_WINDOW_MS;
  await sendRequest({ rid: 'rid-a-next-window', op: 'echo', args: { path: '/etc/hosts' } });
  const after = await auditLines();
  assert.equal(after.length, 2, 'a step past the window writes a second refusal row');
  assert.equal(runs, 0);
});

test('a machine the trust policy refuses (never) is audited under its own code', async () => {
  await access.writeTrust({ machines: { [MACHINE]: 'never' } });
  hubBridge.registerOp('echo', { tier: 'read', run: async () => ({ ok: 1 }) });
  const sent = await sendRequest({ op: 'echo', args: { path: '/etc/hosts' } });
  assert.equal(sent.error.code, 'hub_bridge_denied');
  const rows = await auditLines();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'refusal');
  assert.equal(rows[0].code, 'hub_bridge_denied');
  assert.equal(rows[0].pendingId, '', 'a denial raises no ask, so the row carries no pending id');
});

// ---------------------------------------------------------------------------------------------
// meta-test — 1,000 refusals, one row per injected 60 s step
// ---------------------------------------------------------------------------------------------

test('meta-test: 1,000 refusals of one triple produce one audit row per injected 60 s step', async () => {
  hubBridge.registerOp('echo', { tier: 'read', run: async () => ({ ok: 1 }) });
  const start = clock;

  // Phase 1 — 1,000 refusals at ONE instant: exactly ONE row (the flood guard holds under load).
  for (let i = 0; i < 1000; i += 1) {
    await sendRequest({ rid: `rid-burst-${i}`, op: 'echo', args: { path: '/etc/hosts' } });
  }
  assert.equal((await auditLines()).length, 1, 'a 1,000-deep retry burst inside one window is ONE row');

  // Phase 2 — 999 more, each in its OWN 60 s step: one row per step now, so 1,000 rows in all.
  for (let i = 1; i < 1000; i += 1) {
    clock = start + i * REFUSAL_WINDOW_MS;
    await sendRequest({ rid: `rid-step-${i}`, op: 'echo', args: { path: '/etc/hosts' } });
  }
  assert.equal((await auditLines()).length, 1000, 'one row per injected 60 s step — no more, no fewer');

  // A repeat inside the LAST step adds nothing (still one row per step, not per call).
  await sendRequest({ rid: 'rid-step-repeat', op: 'echo', args: { path: '/etc/hosts' } });
  assert.equal((await auditLines()).length, 1000, 'a repeat inside the last step adds no row');
});

// ---------------------------------------------------------------------------------------------
// The API mint/revoke rows
// ---------------------------------------------------------------------------------------------

test("POST /api/hub-bridge/grants writes kind:'grant', surface:'api' with the stored facts", async () => {
  const created = await callRoute(hubBridgeApi.handleCreateGrant, {
    machineId: MACHINE,
    callerSessionId: CALLER,
    tier: 'read',
    ttlSec: 600,
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.payload.ok, true);

  const rows = await auditLines();
  assert.equal(rows.length, 1, 'one mint row');
  assert.equal(rows[0].kind, 'grant');
  assert.equal(rows[0].surface, 'api');
  assert.equal(rows[0].machineId, MACHINE);
  assert.equal(rows[0].callerSessionId, CALLER);
  assert.equal(rows[0].tier, 'read');
  assert.equal(rows[0].scope, 'session');
  assert.equal(rows[0].ttlSec, 600);
  assert.equal(rows[0].always, false);
  assert.equal(rows[0].persisted, true);
});

test("a durable `always` mint writes kind:'grant' with ttlSec null and no `persisted`", async () => {
  const created = await callRoute(hubBridgeApi.handleCreateGrant, {
    machineId: MACHINE,
    callerSessionId: access.ALL_SESSIONS,
    tier: 'exec',
    always: true,
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.payload.grant.always, true);

  const rows = await auditLines();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'grant');
  assert.equal(rows[0].surface, 'api');
  assert.equal(rows[0].tier, 'exec');
  assert.equal(rows[0].scope, 'machine');
  assert.equal(rows[0].ttlSec, null);
  assert.equal(rows[0].always, true);
  assert.equal('persisted' in rows[0], false, 'the always path has no persisted flag to report');
});

test("DELETE /api/hub-bridge/grants writes kind:'revoke', surface:'api' with the removed count", async () => {
  await callRoute(hubBridgeApi.handleCreateGrant, { machineId: MACHINE, callerSessionId: CALLER, tier: 'read', ttlSec: 600 });
  const revoked = await callRoute(hubBridgeApi.handleRevokeGrant, { machineId: MACHINE, callerSessionId: CALLER, tier: 'read' });
  assert.equal(revoked.statusCode, 200);
  assert.equal(revoked.payload.removed, 1);

  const rows = (await auditLines()).filter((row) => row.kind === 'revoke');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].surface, 'api');
  assert.equal(rows[0].machineId, MACHINE);
  assert.equal(rows[0].callerSessionId, CALLER);
  assert.equal(rows[0].tier, 'read');
  assert.equal(rows[0].removed, 1);
});

// ---------------------------------------------------------------------------------------------
// No raw args, only the digest rules
// ---------------------------------------------------------------------------------------------

test('neither a refusal row nor a mint row holds raw args — only the digest rules apply', async () => {
  hubBridge.registerOp('echo', { tier: 'read', run: async () => ({ ok: 1 }) });
  await sendRequest({ op: 'echo', args: { path: '/etc/hosts', secret: 'hunter2' } });
  await callRoute(hubBridgeApi.handleCreateGrant, { machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', ttlSec: 60 });

  const raw = fs.readFileSync(path.join(tmpRoot, access.AUDIT_FILE), 'utf8');
  assert.equal(raw.includes('hunter2'), false, 'the raw args never reach the audit file');
  assert.equal(raw.includes('/etc/hosts'), false);

  const rows = await auditLines();
  assert.equal(rows.length, 2, 'one refusal row + one mint row');
  assert.equal(rows.some((row) => row.kind === 'refusal'), true);
  assert.equal(rows.some((row) => row.kind === 'grant'), true);
  for (const row of rows) {
    assert.equal(typeof row.argsDigest, 'string', 'every row carries only the digest');
    assert.equal('args' in row, false);
  }
});
