'use strict';
// @test-inputs: ../lib/api/owner-asks.js ../lib/api/machine-pairing-requests.js ../lib/owner-asks-machine-join.js ../lib/machine-pairing-requests-store.js ../lib/owner-asks.js ../lib/owner-asks-decide.js

// (the "Reverse join" path): the
// `machine_join` owner-ask, driven END TO END through the REAL read/decide routes over a REAL cloned
// database — the reverse-join card the coordinator's owner sees in the same inbox as a permission/access
// ask, and approves/denies without leaving it.
//
// WHERE THE BOUNDARIES ARE DRAWN
//   * The coordinator side is a real cloned database (tests/helpers/temp-db.js — never a bare
//     `db.initDb()`) behind the REAL route handlers of BOTH modules: the reverse-join writer
//     (`lib/api/machine-pairing-requests.js` `handleCreate`) and the owner-ask reader/decider
//     (`lib/api/owner-asks.js` `handleOwnerAsks` / `handleOwnerAskDecide`).
//   * The lane is assembled from the REAL objects the boot wires (lib/owner-asks.js
//     `createOwnerAskOutbox`, lib/owner-asks-decide.js `createOwnerAskDecider`), so the `machine_join`
//     producer reads the store and the `machine_join` decide branch calls the SAME approve/deny cores
//     the HTTP handlers use (`lib/api/machine-pairing-requests.js#machineJoinDeciderDeps()`).
//   * No port is opened: the routes are driven with synthetic req/res, exactly as
//     tests-integration/machine-pairing-requests.test.js does. No fixture server, no real timer.
//
// Fixtures are invented (box-alpha, Coordinator Box, ids like `mpair…`) — never a real machine name.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const tempDb = require('../tests/helpers/temp-db');
const store = require('../lib/machine-pairing-requests-store');
const ownerAsks = require('../lib/owner-asks');
const { createOwnerAskDecider } = require('../lib/owner-asks-decide');
const ownerApi = require('../lib/api/owner-asks');
const mdApi = require('../lib/api/machine-pairing-requests');
const { waitFor } = require('../../../tools/wait-for.js');

const MACHINE = 'ctm-coordinator-0001';
const MACHINE_NAME = 'Coordinator Box';
// A real ed25519 member key (SPKI/DER, base64), so the approval's machine row reads back its `peer`
// block — a made-up string is rejected by `_isEd25519MemberKey` and the row would show no peer at all.
const MEMBER_KEY = require('node:crypto').generateKeyPairSync('ed25519')
  .publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const PEER_CONTROL_SCOPE = 'peer-control';

// The two owner-gate principals lib/program/owner-auth.js#ownerAuthOf distinguishes. The OWNER is the
// verified Microsoft owner session (branch (a): authenticated, non-loopback, the owner principal, a
// session id and generation); the non-owner is a relayed peer bearer (no branch matches → refused).
const OWNER_AUTH = Object.freeze({
  authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
  principal: { kind: 'owner' }, ownerSessionId: 'owner-session-1', ownerGeneration: 0,
});
const PEER_AUTH = Object.freeze({
  authenticated: true, isLoopback: false, source: 'reach-grant', principal: { kind: 'peer' },
});

// --- a real cloned database ---------------------------------------------------------------------

async function withTempDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mjoin-'));
  const prev = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  delete require.cache[require.resolve('../db')];
  const dbModule = require('../db');
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    await fn(dbModule, dir);
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort teardown */ }
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The `prepare()`-capable handle, resolved the way both modules do (mirrors the reverse-join suite). */
function raw(db) {
  return typeof db.prepare === 'function' ? db : db.dbFor('machine_pairing_requests');
}

// --- a real lane, minus the boot -----------------------------------------------------------------

/** A minimal MachinePool double: `addMember` is the observable the approve core touches. */
function fakePool(over = {}) {
  const members = new Set(over.members || []);
  return {
    _members: members,
    ensurePool: async () => (over.hasPool === false ? null : 'ctmpool1_integration.pool-token'),
    hasPool: () => over.hasPool !== false,
    addMember: async (id) => { members.add(String(id)); },
    isMember: (id) => members.has(String(id)),
    members: () => [...members],
    rosterVersion: () => 0,
    bumpRoster: async () => 0,
  };
}

/** A control socket as lib/owner-asks.js `_isControlSocket` admits one, recording what it receives. */
function controlSocket(label) {
  return {
    label, readyState: 1, peerLink: 'control',
    auth: { authenticated: true, scopes: [PEER_CONTROL_SCOPE], peerInstanceId: 'hub-a1' },
    sent: [],
  };
}

/**
 * Build the REAL lane objects over `dbModule` (the coordinator's db module), exactly as
 * lib/api/owner-asks.js#bootOwnerAsks assembles them, and install the active outbox so the
 * `_markOwnerAsksDirty()` hooks in lib/api/machine-pairing-requests.js reach it.
 */
function startLane(dbModule) {
  const pool = fakePool();
  mdApi.configure({ db: dbModule, pool, registry: { noteRegistryChanged: () => {} }, remoteIp: () => '10.0.0.9' });

  const socket = controlSocket('hub-a1');
  const outbox = ownerAsks.createOwnerAskOutbox({
    selfInstanceId: () => MACHINE,
    selfName: () => MACHINE_NAME,
    sources: {
      machine_join: () => ownerAsks.machineJoinAsks({ db: dbModule, machine: MACHINE, machineName: MACHINE_NAME }),
    },
    controlSockets: () => [socket],
    send: (ws, json) => { ws.sent.push(JSON.parse(json)); },
    // The production debounce is 250 ms; a short one keeps the republish assertion prompt (the wait is
    // bounded by tools/wait-for.js, never a literal timeout).
    debounceMs: 5,
  });
  ownerAsks.setActiveOutbox(outbox);

  const decider = createOwnerAskDecider({
    selfInstanceId: () => MACHINE,
    localSnapshot: () => outbox.snapshot(),
    merged: () => null,
    // The SAME cores the HTTP approve/deny handlers call: one approval path, never a second.
    machineJoin: mdApi.machineJoinDeciderDeps(),
    dismissAsk: (id, fingerprint, sessionId) => outbox.dismiss(id, fingerprint, sessionId),
  });
  ownerApi.configure({ outbox, decider, hub: null });
  return { pool, socket, outbox, decider };
}

function stopLane(outbox) {
  try { outbox.stop(); } catch { /* best-effort teardown */ }
  ownerAsks.setActiveOutbox(null);
  ownerApi._resetForTests();
}

// --- synthetic HTTP ------------------------------------------------------------------------------

function makeReq(body, auth) {
  const rawBody = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(rawBody === null ? [] : [Buffer.from(rawBody)]);
  req.method = 'POST';
  req.url = '/';
  req.headers = { 'content-type': 'application/json' };
  if (auth) req.ctmAuth = auth;
  return req;
}

function makeRes() {
  const res = { statusCode: 0, headers: null, body: '' };
  res.writeHead = (code, headers) => { res.statusCode = code; res.headers = headers || {}; };
  res.end = (chunk) => { if (chunk !== undefined && chunk !== null) res.body += String(chunk); };
  return res;
}

function parsed(res) {
  try { return JSON.parse(res.body); } catch { return null; }
}

/** Drive one REAL handler with a synthetic req/res (never a copy of its logic). */
async function call(handler, body, opts = {}) {
  const res = makeRes();
  await handler(makeReq(body, opts.auth), res, ...(opts.args || []));
  return { status: res.statusCode, json: parsed(res), text: res.body };
}

/** The coordinator's reverse-join writer, through the REAL route. */
async function createRequest(over = {}) {
  const res = await call(mdApi.handleCreate, Object.assign({
    name: 'box-alpha', memberKey: MEMBER_KEY, instanceId: 'instance-alpha-0001', compare: '123456',
  }, over));
  assert.equal(res.status, 201, `create failed: ${res.status} ${res.text}`);
  return res.json;
}

/** GET /api/owner-asks?scope=local through the REAL read route — this box's own frame. */
async function localAsks() {
  const url = new URL(`http://127.0.0.1/api/owner-asks?scope=local`);
  const res = await call(ownerApi.handleOwnerAsks, undefined, { args: [url] });
  assert.equal(res.status, 200, `read failed: ${res.status} ${res.text}`);
  return res.json;
}

/** POST /api/owner-asks/decide through the REAL decide route. */
async function decide(body, auth) {
  return call(ownerApi.handleOwnerAskDecide, body, { auth });
}

function requestState(dbModule, id) {
  return store.machinePairingRequestState(store.getMachinePairingRequest(raw(dbModule), id));
}

// ===============================================================================================
// create → the owner-ask set carries the card
// ===============================================================================================

test('creating a reverse-join request raises the machine_join card (name, fingerprint, compare)', async () => {
  await withTempDb(async (dbModule) => {
    const { outbox, socket } = startLane(dbModule);
    try {
      const created = await createRequest();
      const set = await localAsks();
      assert.equal(set.machine, MACHINE);
      assert.equal(set.asks.length, 1, 'one pending request, one card');
      const [card] = set.asks;
      assert.equal(card.id, `machine_join:${created.requestId}`);
      assert.equal(card.kind, 'machine_join');
      assert.equal(card.machine, MACHINE);
      assert.equal(card.machineName, MACHINE_NAME);
      assert.equal(card.sessionId, '', 'a machine join names no session');
      assert.equal(card.title, 'box-alpha asks to join the pool');
      assert.equal(card.dismissible, true, 'the card offers a Dismiss (ruling: every card is dismissable)');
      assert.deepEqual(card.actions, ['allow', 'deny'], 'Approve / Deny only');
      assert.equal(card.ref.requestId, created.requestId);
      assert.equal(card.ref.name, 'box-alpha');
      assert.equal(card.ref.keyFingerprint, store.memberKeyFingerprint(MEMBER_KEY));
      assert.equal(card.ref.compare, '123456', 'the 6-digit compare code rides the ref');
      assert.match(card.detail, new RegExp(card.ref.keyFingerprint), 'the detail names the fingerprint');
      assert.match(card.detail, /123456/, 'and the compare code');
      assert.match(card.detail, /match this code with the one shown on box-alpha/, 'and the compare instruction');

      // The create marked the outbox dirty: the hub fan-out carries the new card.
      await waitFor(() => socket.sent.length >= 1, { label: 'machine_join republish' });
      const frame = socket.sent[socket.sent.length - 1];
      assert.ok(frame.asks.some((ask) => ask.id === card.id), 'the republished frame carries the card');
    } finally {
      stopLane(outbox);
    }
  });
});

// ===============================================================================================
// decide allow → approved + member row written
// ===============================================================================================

test('decide allow approves the request, writes the member row, and the card leaves the set', async () => {
  await withTempDb(async (dbModule) => {
    const { pool, outbox } = startLane(dbModule);
    try {
      const created = await createRequest();
      const answer = await decide({ machine: MACHINE, id: `machine_join:${created.requestId}`, decision: 'allow' }, OWNER_AUTH);
      assert.equal(answer.status, 200, answer.text);
      assert.equal(answer.json.ok, true);
      assert.equal(answer.json.state, 'approved');
      assert.equal(answer.json.request.requestId, created.requestId);
      assert.equal(answer.json.request.state, 'approved');

      assert.equal(requestState(dbModule, created.requestId), 'approved', 'the store row is approved');
      assert.equal(pool.isMember('instance-alpha-0001'), true, 'the roster gained the member');
      const rows = (typeof dbModule.listMachineRows === 'function' ? dbModule.listMachineRows() : []) || [];
      const row = rows.find((one) => String(one.instanceId || one.instance_id) === 'instance-alpha-0001');
      assert.ok(row, 'the member machine row was written');
      assert.equal(row.peer && row.peer.reach, 'link-only', 'marked link-only (its placeholder url is never dialled)');

      const after = await localAsks();
      assert.equal(after.asks.length, 0, 'an approved request leaves the ask set');

      // A second click on the now-stale card is the permission kind's stale refusal — never a re-approve.
      const stale = await decide({ machine: MACHINE, id: `machine_join:${created.requestId}`, decision: 'allow' }, OWNER_AUTH);
      assert.equal(stale.status, 409, stale.text);
      assert.equal(stale.json.error, 'already_decided');
    } finally {
      stopLane(outbox);
    }
  });
});

// ===============================================================================================
// the second request: deny, then dismiss — card gone, request stays denied
// ===============================================================================================

test('decide deny denies the request; a later dismiss of the stale card never re-decides it', async () => {
  await withTempDb(async (dbModule) => {
    const { pool, outbox } = startLane(dbModule);
    try {
      const created = await createRequest({ name: 'box-beta', instanceId: 'instance-beta-0002' });
      const denied = await decide({ machine: MACHINE, id: `machine_join:${created.requestId}`, decision: 'deny' }, OWNER_AUTH);
      assert.equal(denied.status, 200, denied.text);
      assert.equal(denied.json.state, 'denied');
      assert.equal(requestState(dbModule, created.requestId), 'denied', 'the request is denied');

      const gone = await localAsks();
      assert.equal(gone.asks.length, 0, 'a denied request leaves the ask set');

      // Dismiss of the stale card: the same refusal the permission kind gives for a stale item, and the
      // request STAYS denied — a dismiss is never a decision.
      const dismissed = await decide({ machine: MACHINE, id: `machine_join:${created.requestId}`, decision: 'dismiss' }, OWNER_AUTH);
      assert.equal(dismissed.status, 409, dismissed.text);
      assert.equal(dismissed.json.error, 'already_decided');
      assert.equal(requestState(dbModule, created.requestId), 'denied', 'still denied after the dismiss');
      assert.equal(pool.isMember('instance-beta-0002'), false, 'a denied request writes no roster row');
    } finally {
      stopLane(outbox);
    }
  });
});

// ===============================================================================================
// dismiss is not a decision: a pending card is hidden; the request stays pending and approvable
// ===============================================================================================

test('dismiss hides the pending card without deciding it; the request stays pending and approvable', async () => {
  await withTempDb(async (dbModule) => {
    const { pool, outbox } = startLane(dbModule);
    try {
      const created = await createRequest({ name: 'box-gamma', instanceId: 'instance-gamma-0003' });
      const dismissed = await decide({ machine: MACHINE, id: `machine_join:${created.requestId}`, decision: 'dismiss' }, OWNER_AUTH);
      assert.equal(dismissed.status, 200, dismissed.text);
      assert.equal(dismissed.json.state, 'dismissed');
      assert.equal(requestState(dbModule, created.requestId), 'pending', 'dismiss != deny: the request is still pending');

      const hidden = await localAsks();
      assert.equal(hidden.asks.length, 0, 'the dismissed card is hidden from the inbox set');
      // A card hidden by its own dismissal is no longer "in" the set, so a later inbox decision on it is
      // the same stale refusal — but the DECISION was never made, and the request stays pending.
      const stale = await decide({ machine: MACHINE, id: `machine_join:${created.requestId}`, decision: 'allow' }, OWNER_AUTH);
      assert.equal(stale.status, 409, stale.text);
      assert.equal(stale.json.error, 'already_decided');
      assert.equal(requestState(dbModule, created.requestId), 'pending', 'the request is untouched');
      assert.equal(pool.isMember('instance-gamma-0003'), false, 'and nothing was registered');

      // The owner's other surface — the reverse-join HTTP route — still approves the pending request.
      const http = await call(mdApi.handleApprove, undefined, { args: [created.requestId], auth: OWNER_AUTH });
      assert.equal(http.status, 200, http.text);
      assert.equal(requestState(dbModule, created.requestId), 'approved');
    } finally {
      stopLane(outbox);
    }
  });
});

// ===============================================================================================
// the owner gate: a non-owner principal is refused
// ===============================================================================================

test('a non-owner principal is refused by the decide route; the reverse-join HTTP handler refuses owner_only', async () => {
  await withTempDb(async (dbModule) => {
    const { pool, outbox } = startLane(dbModule);
    try {
      const created = await createRequest();

      // The owner-ask decide route's gate (lib/program/owner-auth.js) refuses a relayed peer bearer.
      const refused = await decide({ machine: MACHINE, id: `machine_join:${created.requestId}`, decision: 'allow' }, PEER_AUTH);
      assert.equal(refused.status, 403, refused.text);
      assert.equal(refused.json.ok, false);
      assert.equal(refused.json.error, 'owner_required');
      assert.equal(refused.json.code, 'owner_session_required');
      assert.equal(requestState(dbModule, created.requestId), 'pending', 'a refused click decides nothing');
      assert.equal(pool.isMember('instance-alpha-0001'), false, 'and registers nothing');

      // The reverse-join approve handler's OWN gate names the refusal `owner_only` (lib/api/machine-pairing-requests.js).
      const httpRefused = await call(mdApi.handleApprove, undefined, { args: [created.requestId], auth: PEER_AUTH });
      assert.equal(httpRefused.status, 403, httpRefused.text);
      assert.equal(httpRefused.json.error, 'owner_only');
      assert.equal(requestState(dbModule, created.requestId), 'pending');
    } finally {
      stopLane(outbox);
    }
  });
});
