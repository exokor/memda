'use strict';
// @test-inputs: ../lib/owner-asks-relay-stamp.js ../lib/owner-asks-decide.js ../lib/hub-bridge-access.js

// The relay stamp on forwarded decide answers, and the audit row it leaves.
//
// This narrows the reach-every-hub rule
// ("verbatim"): a member's CREDENTIAL refusal (a forwarded 401, or a 403 whose `error` is a credential
// code) is no longer the owner's own answer — it is a GATEWAY failure (502 owner_refused_relay) naming
// the member, while every other forwarded status keeps its own and only gains answeredBy/relayedBy.
// Transport 503 still queues (that case stays in tests/owner-asks-decide.test.js, where its outbox lane
// lives; these four moved here with the stamp, so neither file crosses the 1500-line cap).
//
// Tier: unit. No server, no port, no db, no PTY, no clock. The stamp itself is a pure module
// (lib/owner-asks-relay-stamp.js); the relay lane is driven through the same counted fakes / the real
// outbox the decide test uses, and the audit row is written through the REAL hub-bridge-access
// `auditOwnerAsk` into a temp data dir.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOwnerAskDecider } = require('../lib/owner-asks-decide');
const {
  statusForApprovalResolveResult,
  publicApprovalResolveBody,
  approvalResolveResultIsTerminal,
} = require('../lib/runtime-approval-resolve-contract');
const { RELAY_REFUSAL_CODES, _stampForwarded, _stampLocalAnswer } = require('../lib/owner-asks-relay-stamp');
const { createOwnerAskHub } = require('../lib/owner-asks-hub');
const { createDecisionOutbox } = require('../lib/owner-ask-decision-outbox');
const ownerAsksApi = require('../lib/api/owner-asks');
const access = require('../lib/hub-bridge-access');

const SELF = 'hub-a';
const BOX = 'box-b';

// This file NEVER writes through the process-wide audit writer. lib/owner-asks-decide.js falls back
// to the REAL `require('./hub-bridge-access').auditOwnerAsk` when a decider is built without one
// (owner-asks-decide.js:272), and that module's deps/store are PROCESS SINGLETONS: in a `--tier unit`
// BUNDLE a sibling member (e.g. owner-asks-allow-effect.test.js, whose beforeEach calls
// `access.configure(...)` and which never resets in an `after`) leaves them configured, so every
// decider here would enqueue real rows onto the shared store's chain — rows whose `filePath()` is read
// when the append finally runs (hub-bridge-audit-store.js `_appendOne`), i.e. into whatever data dir is
// current THEN. The persistence test below repoints the dir at its own tmpRoot, so those
// stragglers landed in ITS file (10 extras + 1 = the "expected: 1 actual: 11" flake). A decider built
// in this file therefore gets an explicit no-op writer (a FUNCTION, not null: null selects the real
// module, per that factory's `typeof depWriter === 'function'` test).
const NO_AUDIT = () => null;

const REQ = Object.freeze({ method: 'POST', url: '/api/owner-asks/decide', headers: {} });

// The owner a same-origin hub browser is: this is what lib/program/owner-auth.js returns for one.
const BROWSER = () => ({ ok: true, client: 'browser:cors' });

function approvalAsk(overrides = {}) {
  return {
    id: 'approval:req-1',
    kind: 'approval',
    machine: SELF,
    sessionId: 'sess-1',
    sessionLabel: 'Session 1',
    title: 'Approve a command',
    detail: 'rm -rf build',
    createdAt: 1,
    expiresAt: null,
    actions: ['allow', 'deny', 'open'],
    ref: { approvalId: 'req-1' },
    ...overrides,
  };
}

function accessAsk(overrides = {}) {
  return {
    id: 'access:p1',
    kind: 'access',
    machine: SELF,
    sessionId: '',
    sessionLabel: '',
    title: 'Run a tool',
    detail: '',
    createdAt: 1,
    expiresAt: null,
    actions: ['allow', 'deny', 'open'],
    ref: { pendingId: 'p1', tier: 'exec', callerMachine: SELF, callerSessionId: 'sess-a' },
    ...overrides,
  };
}

/** A decider with counted fakes — enough for the gate and the audit row. */
function makeDecider(overrides = {}) {
  const calls = { execute: [], grants: [], denied: [], forwarded: [], cleared: [], mined: [] };
  const asks = [approvalAsk(), accessAsk()];
  const decider = createOwnerAskDecider({
    selfInstanceId: () => SELF,
    ownerAuthOf: BROWSER,
    auditOwnerAsk: NO_AUDIT, // never the process-wide writer — see NO_AUDIT above
    localSnapshot: () => ({ machine: SELF, asks }),
    merged: () => ({ at: 0, machines: [], asks: [] }),
    execute: async (input) => { calls.execute.push(input); return { ok: true, state: 'resolved', decision: input.decision }; },
    approvalRow: () => null,
    attentionFrame: () => ({ seq: 3, state: null }),
    clearAttention: (sessionId, approvalId, reason) => { calls.cleared.push({ sessionId, approvalId, reason }); return { seq: 4, state: null }; },
    isTerminal: approvalResolveResultIsTerminal,
    grantGrants: async (input) => { calls.grants.push(input); return { machineId: input.machineId }; },
    denyPending: (pendingId) => { calls.denied.push(pendingId); return true; },
    pendingTombstoneOf: () => null,
    catalog: { resolveForwardTarget: () => ({ ok: false, status: 503, body: { code: 'machine_unreachable' } }) },
    forwardMachineHttp: async (input) => {
      calls.forwarded.push(input);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'resolved' }) };
    },
    statusFor: statusForApprovalResolveResult,
    publicResolveBody: publicApprovalResolveBody,
    ...overrides,
  });
  return { decider, calls, asks };
}

function outboxFrame(machine, { bootId = 'boot-1', seq = 1, asks = [] } = {}) {
  return { type: 'owner-asks', machine, machineName: 'Box B', bootId, seq, at: 0, asks, truncated: false };
}

function outboxAsk(machine, id) {
  return { id, kind: 'access', machine, machineName: 'Box B', sessionId: '', sessionLabel: '', title: id, detail: '', createdAt: 1, expiresAt: null, actions: ['allow', 'deny', 'open'], ref: { pendingId: id, tier: 'exec', callerMachine: machine, callerSessionId: 'sess-b' } };
}

/** The real outbox + hub store + decider, with the forward answer settable per test (the decide test's lane). */
function makeOutboxWorld() {
  let clock = 1_700_000_000_000;
  let respond = () => ({ ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'resolved' }) });
  const outbox = createDecisionOutbox({ now: () => clock, log: () => {}, audit: () => {}, onChange: () => {} });
  const hub = createOwnerAskHub({
    selfInstanceId: () => SELF,
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    queuedFor: (machine) => outbox.pendingFor(machine),
    now: () => clock,
    log: () => {},
  });
  const decider = createOwnerAskDecider({
    selfInstanceId: () => SELF,
    ownerAuthOf: BROWSER,
    auditOwnerAsk: NO_AUDIT, // Never the process-wide writer — see NO_AUDIT above
    localSnapshot: () => ({ machine: SELF, asks: [] }),
    merged: () => hub.merged(),
    outbox,
    isStale: (machine) => hub.isStale(machine),
    setOf: (machine) => hub.setOf(machine),
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
    mintOwnerAssert: () => 'assert-1',
    forwardMachineHttp: async (input) => respond(input),
    statusFor: statusForApprovalResolveResult,
    publicResolveBody: publicApprovalResolveBody,
    log: () => {},
  });
  return {
    outbox, hub, decider,
    setForward: (fn) => { respond = fn; },
  };
}

// A member's credential refusal is a GATEWAY failure, not the phone's own 401/403

test('a forwarded 401, or a 403 with a credential error, is a 502 owner_refused_relay naming the member', async () => {
  const cases = [
    { status: 401, body: { ok: false, error: 'unauthorized', auth_error: 'peer_via_phone_ingress' } },
    { status: 401, body: { ok: false, error: 'unauthorized' } },
    { status: 403, body: { ok: false, error: 'owner_required' } },
    { status: 403, body: { ok: false, error: 'reach_scope' } },
  ];
  for (const c of cases) {
    const w = makeOutboxWorld();
    w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [outboxAsk(BOX, 'access:p1')] }));
    w.setForward(() => ({ ok: true, status: c.status, contentType: 'application/json', text: JSON.stringify(c.body) }));
    const answer = await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
    assert.equal(answer.status, 502, 'a credential refusal is a gateway failure');
    assert.deepEqual(answer.payload, {
      ok: false,
      error: 'owner_refused_relay',
      machine: BOX,
      answeredBy: BOX,
      relayedBy: SELF,
      upstream: { status: c.status, error: c.body.error, auth_error: c.body.auth_error || '' },
    });
    assert.equal(w.outbox.pendingFor(BOX).length, 0, 'a refusal is NEVER queued');
  }
});

// Every other forwarded status is verbatim + the relay stamp

test('every other forwarded status keeps its own and only gains answeredBy/relayedBy', async () => {
  const cases = [
    { status: 409, body: { ok: false, error: 'already_decided' } },
    { status: 404, body: { ok: false, error: 'approval_unknown' } },
    { status: 400, body: { ok: false, error: 'invalid_request' } },
    { status: 500, body: { ok: false, error: 'grant_not_effective' } },
    // A 403 whose error is NOT a credential code is the owner's own answer, not a gateway refusal.
    { status: 403, body: { ok: false, error: 'step_up_required' } },
    // A 503 that is NOT a transport code is likewise the owner's own answer (never queued).
    { status: 503, body: { ok: false, error: 'store_busy' } },
  ];
  for (const c of cases) {
    const w = makeOutboxWorld();
    w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [outboxAsk(BOX, 'access:p1')] }));
    w.setForward(() => ({ ok: true, status: c.status, contentType: 'application/json', text: JSON.stringify(c.body) }));
    const answer = await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
    assert.equal(answer.status, c.status, `${c.status} is relayed verbatim`);
    assert.deepEqual(answer.payload, { ...c.body, answeredBy: BOX, relayedBy: SELF });
    assert.equal(w.outbox.pendingFor(BOX).length, 0, 'only TRANSPORT_CODES queue');
  }
});

// The LOCAL half: the coordinator's own refusal names itself and keeps its status

test('the coordinator’s own gate refusal is a LOCAL answer — 403 owner_required naming itself', async () => {
  const { decider, calls } = makeDecider({ ownerAuthOf: () => ({ ok: false }) });
  const answer = await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:req-9', decision: 'allow' } });
  assert.equal(answer.status, 403, 'a LOCAL refusal keeps its own status');
  assert.deepEqual(answer.payload, { ok: false, error: 'owner_required', code: 'owner_session_required', answeredBy: SELF });
  assert.equal(calls.forwarded.length, 0, 'nothing is forwarded');
});

// The audit row names the answering machine and the member's original status

test('the decide row names the answering machine and, for a relay, the member’s own status', async () => {
  const rows = [];
  const auditOwnerAsk = (entry) => { rows.push(entry); return entry; };
  const relayed = makeDecider({
    auditOwnerAsk,
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
    forwardMachineHttp: async () => ({ ok: true, status: 401, contentType: 'application/json', text: JSON.stringify({ ok: false, error: 'unauthorized', auth_error: 'peer_via_phone_ingress' }) }),
  });
  await relayed.decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:req-9', decision: 'allow' } });
  const relayRow = rows.filter((row) => row.kind === 'decide').pop();
  assert.equal(relayRow.status, 502);
  assert.equal(relayRow.code, 'owner_refused_relay');
  assert.equal(relayRow.answeredBy, BOX, 'the member that refused is named');
  assert.equal(relayRow.upstreamStatus, 401, 'the member’s ORIGINAL status rides the row');

  const gated = makeDecider({ auditOwnerAsk, ownerAuthOf: () => ({ ok: false }) });
  await gated.decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'allow' } });
  const gateRow = rows.filter((row) => row.kind === 'decide').pop();
  assert.equal(gateRow.status, 403);
  assert.equal(gateRow.answeredBy, SELF, 'a local refusal names this hub');
  assert.equal(gateRow.upstreamStatus, 0, '0 when the answer carried no upstream');
});

// Persistence: the REAL auditOwnerAsk keeps both fields on the row it writes

test('the real auditOwnerAsk persists answeredBy and upstreamStatus in the decide row', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-stamp-'));
  try {
    // The shared audit store's append chain is FIRE-AND-FORGET, so in a bundled run a sibling
    // member's last rows can still be queued when this test starts (owner-asks-allow-effect.test.js
    // makes the same flush-before-switch move). Drain them against the CURRENT dir BEFORE repointing
    // the writer at our tmpRoot, or they land in the file this test is about to count.
    await access.flushAudit();
    access.configure({ dataDir: tmpRoot, now: () => 1_000_000 });
    const row = access.auditOwnerAsk({
      kind: 'decide', machineId: BOX, callerSessionId: 'sess-b', itemId: 'access:p1',
      tier: 'exec', decision: 'allow', status: 502, code: 'owner_refused_relay', ms: 0, by: 'inbox',
      answeredBy: BOX, upstreamStatus: 401,
    });
    assert.equal(row.answeredBy, BOX, 'the answering machine is on the row the store writes');
    assert.equal(row.upstreamStatus, 401, 'the member’s original status is on the row the store writes');

    await access.flushAudit();
    const lines = fs.readFileSync(path.join(tmpRoot, access.AUDIT_FILE), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].answeredBy, BOX, 'and it survives the round-trip to disk');
    assert.equal(lines[0].upstreamStatus, 401);

    // A row with no answering machine reads '' / 0 rather than "undefined".
    const bare = access.auditOwnerAsk({ kind: 'decide', machineId: SELF, status: 200, code: '' });
    assert.equal(bare.answeredBy, '');
    assert.equal(bare.upstreamStatus, 0);
  } finally {
    // The append chain is fire-and-forget, so drain it into tmpRoot BEFORE the reset repoints the
    // writer at the default data dir — otherwise the `bare` row lands in the live ~/.memda/data audit file.
    await access.flushAudit();
    access._resetForTests();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// The stamp module itself — the pure contract, in full

test('the stamp module: RELAY_REFUSAL_CODES is the refusal set, and the two stamps are pure', () => {
  assert.deepEqual([...RELAY_REFUSAL_CODES].sort(),
    ['auth_rule_missing', 'insufficient_scope', 'owner_required', 'reach_not_allowed', 'reach_scope', 'unauthorized']);
  assert.deepEqual(_stampForwarded(BOX, { status: 401, payload: { ok: false, error: 'unauthorized' } }, SELF),
    { status: 502, payload: { ok: false, error: 'owner_refused_relay', machine: BOX, answeredBy: BOX, relayedBy: SELF, upstream: { status: 401, error: 'unauthorized', auth_error: '' } } });
  assert.deepEqual(_stampForwarded(BOX, { status: 200, payload: { ok: true } }, SELF),
    { status: 200, payload: { ok: true, answeredBy: BOX, relayedBy: SELF } });
  assert.deepEqual(_stampLocalAnswer({ status: 403, payload: { ok: false, error: 'owner_required' } }, SELF),
    { status: 403, payload: { ok: false, error: 'owner_required', answeredBy: SELF } });
});
