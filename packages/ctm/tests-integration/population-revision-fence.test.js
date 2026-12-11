'use strict';

// @test-inputs: ../lib/population-data-policy.js ../lib/population-data-receiver.js ../lib/population-runtime.js ../lib/population-data-transport.js ../lib/population-history-transport.js ../lib/population-data.js ../lib/population-history.js ../lib/hub-role.js ../lib/api/memory-sync-routes.js ../lib/api/conversation-sync-routes.js ../lib/api/population-history.js ../lib/api/population.js

// Revision fencing on the wire.
//
// Population traffic carries a THIRD typed header — `X-CTM-Population-Revision`, the canonical
// decimal of the assignment revision the sender believes is pinned. A receiver compares revisions
// BEFORE any digest, answers a stale sender with a usable `population_moved` (and a forward sender
// with `population_assignment_newer`), a machine holding an ACTIVE switch fence answers its own
// inbound coordinator traffic with that same reply, and a coordinator that a peer tells has been
// superseded steps down.
//
// WHY THIS IS AN INTEGRATION TEST. Every verdict below comes from the REAL modules: the pure policy,
// the shared receiver FRONT, the runtime singleton plus its interest transport, the two real data
// transports, the four real route handlers, and a REAL SQLite `coordinator_switch` table behind the
// hub-role facade. No module is re-implemented here and no source text is asserted.
//
// `db.initDb()` is never called — the switch store runs on a bare better-sqlite3 handle
// under os.tmpdir(). No port, no child process, no sleep, no timer, no real clock.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const policy = require('../lib/population-data-policy');
const receiverModule = require('../lib/population-data-receiver');
const runtimeModule = require('../lib/population-runtime');
const hubRole = require('../lib/hub-role');
const dataTransportModule = require('../lib/population-data-transport');
const historyTransportModule = require('../lib/population-history-transport');
const { createPopulationData } = require('../lib/population-data');
const { createPopulationHistory } = require('../lib/population-history');
const { assignmentDigest } = require('../lib/population-contract');
const { ensureHubRoleSchema } = require('../lib/migrations/hub-role');
const { createHubRoleStore } = require('../lib/storage/hub-role-store');
const { dispatchApi } = require('../lib/api-router');
const memorySyncApi = require('../lib/api/memory-sync-routes');
const conversationSyncApi = require('../lib/api/conversation-sync-routes');
const historyApi = require('../lib/api/population-history');
const populationApi = require('../lib/api/population');
const { STORAGE_BRAND, STORAGE_BRAND_HEADER } = require('@memda/shared/storage-brand');

const POOL = 'pool-rev-1';
const PRIMARY = 'hub-rev-1';
const STANDBY = 'standby-rev-1';
const LEAF = 'leaf-rev-1';
const TARGET = 'hub-rev-2';
const REVISION = 5;

/** The ONE assignment every case pins; only `revision` differs where a case says so. */
const ASSIGNMENT = Object.freeze({
  poolId: POOL, authorityId: 'auth-rev-1', revision: REVISION, coordinatorIds: [PRIMARY, STANDBY],
});
const DIGEST = assignmentDigest(ASSIGNMENT);
const WRONG_DIGEST = 'f'.repeat(64);
const REV_HEADER = policy.HEADER_REVISION;
const REV_HEADER_LOWER = REV_HEADER.toLowerCase();

const peerAuth = (peerInstanceId) => ({
  authenticated: true, source: 'machine-pool', peerInstanceId, scopes: new Set(['sync', 'peer-control']),
});

const ROLE = Object.freeze({
  configured: true, enabled: true, historyMode: 'existing', revision: REVISION, coordinatorIds: [PRIMARY, STANDBY],
});
const RESPONSIBILITIES = Object.freeze({
  'memory-home': Object.freeze({ name: 'memory-home', assigneeInstanceId: PRIMARY, revision: REVISION }),
});

/* ------------------------------------------------------------------------------------------------
 * Fixtures
 * ---------------------------------------------------------------------------------------------- */

/** The pure policy input every revision case starts from. */
function policyInput(over = {}) {
  return {
    assignment: ASSIGNMENT,
    poolId: POOL,
    selfInstanceId: PRIMARY,
    role: ROLE,
    responsibilities: RESPONSIBILITIES,
    ctmAuth: peerAuth(LEAF),
    assignmentDigest: DIGEST,
    scope: 'own-origin',
    sourceAdmitted: true,
    primaryAcknowledged: true,
    domain: 'brain',
    ...over,
  };
}

/** A receiver wired exactly like production, with every source injectable. */
function makeReceiver(over = {}) {
  return receiverModule.createDataReceiver({
    configuration: () => ({ configured: true, revision: REVISION, assignment: { ...ASSIGNMENT } }),
    poolId: () => POOL,
    selfInstanceId: () => PRIMARY,
    role: () => ROLE,
    responsibilities: () => RESPONSIBILITIES,
    runtime: () => ({ isAdmittedPeer: () => true, snapshot: () => ({ acknowledgedTargets: [PRIMARY] }) }),
    db: null,
    ...over,
  });
}

/** A wire request carrying the ORIGINAL typed-protocol header values. */
function wireReq(over = {}) {
  const { peerInstanceId = LEAF, scope = 'own-origin', digest = DIGEST, revision, brand = STORAGE_BRAND, headers } = over;
  const built = {
    [policy.HEADER_SCOPE.toLowerCase()]: scope,
    [policy.HEADER_ASSIGNMENT.toLowerCase()]: digest,
    [STORAGE_BRAND_HEADER.toLowerCase()]: brand,
    ...(revision === undefined ? {} : { [REV_HEADER_LOWER]: revision }),
    ...(headers || {}),
  };
  const req = { headers: built };
  if (peerInstanceId) req.ctmAuth = peerAuth(peerInstanceId);
  return req;
}

function makeRes() {
  const res = { status: null, body: null, raw: '', ended: false, headers: {}, headersSent: false };
  res.setHeader = (key, value) => { res.headers[String(key).toLowerCase()] = value; return res; };
  res.writeHead = (status, headers) => {
    res.status = status; res.headers = { ...res.headers, ...(headers || {}) }; res.headersSent = true; return res;
  };
  res.end = (chunk) => {
    if (chunk) res.raw += chunk;
    res.ended = true;
    try { res.body = JSON.parse(res.raw || 'null'); } catch { res.body = null; }
  };
  return res;
}

/** The route-level request: an EventEmitter req whose body is emitted on the next tick. */
function routeReq(chunks, over = {}) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.headers = wireReq(over).headers;
  if (over.peerInstanceId !== null) req.ctmAuth = peerAuth(over.peerInstanceId || LEAF);
  req.socket = { remoteAddress: '127.0.0.1' };
  req.complete = true;
  req.destroy = () => {};
  setImmediate(() => {
    for (const chunk of chunks || []) req.emit('data', Buffer.from(chunk));
    req.emit('end');
  });
  return req;
}

/** A fetch reply in the shape BOTH transports' bounded readers accept. */
function jsonReply(body, { status = 200, brand = STORAGE_BRAND, stream = false } = {}) {
  const text = JSON.stringify(body);
  const headers = {
    get: (name) => {
      const key = String(name).toLowerCase();
      if (key === 'content-length') return String(Buffer.byteLength(text, 'utf8'));
      if (key === STORAGE_BRAND_HEADER.toLowerCase()) return brand;
      return null;
    },
  };
  if (!stream) return { ok: status < 400, status, headers, text: async () => text };
  const bodyStream = (async function* stream() { yield Buffer.from(text, 'utf8'); })();
  return { ok: status < 400, status, headers, body: bodyStream };
}

const headersOf = (call) => call.options.headers || {};
const revOf = (call) => headersOf(call)[REV_HEADER];

/* ------------------------------------------------------------------------------------------------
 * Every producer sends the revision header, and a legacy producer sends none.
 * ---------------------------------------------------------------------------------------------- */

test('the native data transport sends the revision beside the digest, and never invents one', async () => {
  const calls = [];
  const transport = dataTransportModule.createTransport({
    selfInstanceId: PRIMARY,
    fetchImpl: async (url, options) => { calls.push({ url, options }); return jsonReply({ ok: true, vector: {} }); },
  });
  const row = { instanceId: LEAF, enabled: true, url: 'http://leaf.example' };
  const applied = await transport.postApply({
    row, domain: 'brain', scope: 'own-origin', assignmentDigest: DIGEST, assignmentRevision: REVISION,
    body: { sourceInstanceId: 'brain-x', responseOriginInstanceId: 'brain-x', entries: [] },
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(revOf(calls[0]), String(REVISION), 'the apply POST carries the canonical decimal');
  const vector = await transport.getVector({
    row, domain: 'brain', scope: 'own-origin', assignmentDigest: DIGEST, assignmentRevision: REVISION,
  });
  assert.equal(vector.ok, true);
  assert.equal(revOf(calls[1]), String(REVISION), 'the vector GET carries it too');
  // A producer with NO revision sends NO header at all — that is the legacy sender, never a `0`.
  await transport.getVector({ row, domain: 'brain', scope: 'own-origin', assignmentDigest: DIGEST });
  assert.equal(Object.prototype.hasOwnProperty.call(headersOf(calls[2]), REV_HEADER), false);
  // A non-integer is not rounded into one either.
  await transport.getVector({ row, domain: 'brain', scope: 'own-origin', assignmentDigest: DIGEST, assignmentRevision: 0 });
  assert.equal(Object.prototype.hasOwnProperty.call(headersOf(calls[3]), REV_HEADER), false);
});

test('the history transport sends the revision on every dial of the exchange', async () => {
  const calls = [];
  const transport = historyTransportModule.createHistoryTransport({
    selfInstanceId: LEAF,
    assignmentDigest: DIGEST,
    assignmentRevision: REVISION,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (String(url).endsWith(historyTransportModule.MANIFEST_PATH)) return jsonReply({ instanceId: PRIMARY });
      return jsonReply({ ok: true, throughSeq: 0 });
    },
  });
  const exchange = await transport.openExchange({
    row: { instanceId: PRIMARY, enabled: true, url: 'http://primary.example' }, scope: 'own-origin',
  });
  assert.equal(exchange.ok, true, JSON.stringify(exchange));
  assert.equal(revOf(calls[0]), String(REVISION), 'the identity manifest probe carries it');
  const sent = await transport.send(exchange, {
    op: 'upload', prepared: JSON.stringify({ v: 1, op: 'upload', targetInstanceId: PRIMARY, entries: [] }), bytes: 48,
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(revOf(calls[1]), String(REVISION), 'the upload POST carries it');
  // A transport with no pinned revision sends no header, on the manifest or on the page.
  const legacy = historyTransportModule.createHistoryTransport({
    selfInstanceId: LEAF,
    assignmentDigest: DIGEST,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return String(url).endsWith(historyTransportModule.MANIFEST_PATH) ? jsonReply({ instanceId: PRIMARY }) : jsonReply({ ok: true });
    },
  });
  const legacyExchange = await legacy.openExchange({
    row: { instanceId: PRIMARY, enabled: true, url: 'http://primary.example' }, scope: 'own-origin',
  });
  assert.equal(legacyExchange.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(headersOf(calls[2]), REV_HEADER), false);
});

test('the interest transport sends the revision only for a canonical positive integer', async () => {
  const calls = [];
  const transport = runtimeModule.createInterestTransport({
    selfInstanceId: LEAF,
    machineRow: () => ({ instanceId: PRIMARY, enabled: true, url: 'http://primary.example' }),
    fetch: async (url, options) => {
      calls.push({ url, options });
      return jsonReply({ ok: true, v: 1, instanceId: PRIMARY, assignmentDigest: DIGEST, leaseMs: 90000 }, { stream: true });
    },
  });
  const body = { v: 1, assignmentDigest: DIGEST, targetInstanceId: PRIMARY };
  const accepted = await transport.sendInterest(PRIMARY, body, { assignmentRevision: String(REVISION) });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(revOf(calls[0]), String(REVISION));
  assert.deepEqual(Object.keys(JSON.parse(String(calls[0].options.body))).sort(), ['assignmentDigest', 'targetInstanceId', 'v']);
  await transport.sendInterest(PRIMARY, body, {});
  assert.equal(Object.prototype.hasOwnProperty.call(headersOf(calls[1]), REV_HEADER), false);
  await transport.sendInterest(PRIMARY, body, { assignmentRevision: '05' });
  assert.equal(Object.prototype.hasOwnProperty.call(headersOf(calls[2]), REV_HEADER), false, 'a malformed revision is never repaired here');
});

/* ------------------------------------------------------------------------------------------------
 * The pure policy's revision rules, judged BEFORE the digest.
 * ---------------------------------------------------------------------------------------------- */

test('a stale sender is told where the population moved, a forward one that this box is older', () => {
  const behind = policy.classifyIncoming(policyInput({ assignmentRevision: '4' }));
  assert.equal(behind.ok, false);
  assert.equal(behind.code, 'population_moved');
  assert.equal(behind.status, 409, 'the refusal carries its OWN 409 through this module');
  assert.equal(behind.primaryInstanceId, PRIMARY, 'the primary to move to');
  assert.equal(behind.assignmentRevision, REVISION);

  const ahead = policy.classifyIncoming(policyInput({ assignmentRevision: '6' }));
  assert.equal(ahead.code, 'population_assignment_newer');
  assert.equal(ahead.status, 409);
  assert.equal(ahead.assignmentRevision, REVISION);
  // ...and both revision answers carry this box's own primary. Only the ROUTE body narrows that down
  // to the `population_moved` case; the decision itself always names the assignment.
  assert.equal(ahead.primaryInstanceId, PRIMARY, 'the decision still names this assignment\'s primary');
});

test('an equal revision falls through to the UNCHANGED digest compare', () => {
  const same = policy.classifyIncoming(policyInput({ assignmentRevision: String(REVISION) }));
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.equal(same.mode, 'own-origin');
  const mismatched = policy.classifyIncoming(policyInput({ assignmentRevision: String(REVISION), assignmentDigest: WRONG_DIGEST }));
  assert.equal(mismatched.code, 'population_assignment_mismatch');
  assert.equal(mismatched.status, 409);
});

test('an ABSENT header keeps the legacy digest-only contract byte for byte', () => {
  const absent = policy.classifyIncoming(policyInput());
  assert.equal(absent.ok, true);
  assert.equal(absent.mode, 'own-origin');
  assert.equal(absent.assignmentRevision, undefined, 'a success decision never grows a revision field');
  const empty = policy.classifyIncoming(policyInput({ assignmentRevision: '' }));
  assert.equal(empty.ok, true, 'an empty header is an old peer, not a malformed one');
  // ...and the digest rules are untouched for that sender.
  const noDigest = policy.classifyIncoming(policyInput({ assignmentDigest: undefined }));
  assert.equal(noDigest.code, 'population_digest_required');
  assert.equal(noDigest.assignmentRevision, null, 'only the two revision answers carry a revision value');
});

test('a present-but-malformed revision is refused, never ignored', () => {
  for (const bad of ['05', '1.5', '-1', 'x', '1e3', ' 5', '5 ', '0', '9007199254740993', 5, true]) {
    const decision = policy.classifyIncoming(policyInput({ assignmentRevision: bad }));
    assert.equal(decision.code, 'population_revision_invalid', `${JSON.stringify(bad)} is not a revision`);
    assert.equal(decision.status, 400);
    assert.equal(decision.assignmentRevision, null);
  }
});

test('the switch fence moves an OWN-ORIGIN request only, and only on the primary', () => {
  const fence = { switchId: 'switch-7', targetId: TARGET, finalRevision: 9, reason: 'switch' };
  const moved = policy.classifyIncoming(policyInput({ fence }));
  assert.equal(moved.code, 'population_moved');
  assert.equal(moved.primaryInstanceId, TARGET, 'the fence names ITS target');
  assert.equal(moved.assignmentRevision, 9, 'and the revision the switch is moving to');

  // REPLICA scope is deliberately untouched: the fenced old primary is the replica SENDER.
  const replica = policy.classifyIncoming(policyInput({ fence, selfInstanceId: STANDBY, scope: 'replica', ctmAuth: peerAuth(PRIMARY) }));
  assert.equal(replica.ok, true, JSON.stringify(replica));
  assert.equal(replica.mode, 'replica');
  // A fence on a machine that is NOT the assignment's primary is not this machine's question.
  const notPrimary = policy.classifyIncoming(policyInput({ fence, selfInstanceId: STANDBY }));
  assert.equal(notPrimary.code, 'population_role_unavailable');
  // A 'superseded' fence is a different question and is never applied here.
  const superseded = policy.classifyIncoming(policyInput({ fence: { ...fence, reason: 'superseded' } }));
  assert.equal(superseded.ok, true, JSON.stringify(superseded));
  // A fence is judged on its own, even for a legacy (header-less) sender.
  const legacySender = policy.classifyIncoming(policyInput({ fence, assignmentDigest: undefined }));
  assert.equal(legacySender.code, 'population_moved');
});

/* ------------------------------------------------------------------------------------------------
 * The receiver front reads the fence from the runtime cache; interests are fenced too.
 * ---------------------------------------------------------------------------------------------- */

test('the receiver front reads the request revision and the runtime fence', () => {
  const receiver = makeReceiver();
  const stale = receiver.classify(wireReq({ revision: '4' }), 'brain');
  assert.equal(stale.code, 'population_moved');
  assert.equal(stale.primaryInstanceId, PRIMARY);
  assert.equal(stale.assignmentRevision, REVISION);
  const newer = receiver.classify(wireReq({ revision: '7' }), 'brain');
  assert.equal(newer.code, 'population_assignment_newer');
  const malformed = receiver.classify(wireReq({ revision: '05' }), 'brain');
  assert.equal(malformed.code, 'population_revision_invalid');
  const legacy = receiver.classify(wireReq(), 'brain');
  assert.equal(legacy.ok, true, JSON.stringify(legacy));

  // The runtime's cached fence is what an OWN-ORIGIN classification consults.
  const fenced = makeReceiver({ fence: () => ({ switchId: 's1', targetId: TARGET, finalRevision: 9, reason: 'switch' }) });
  const moved = fenced.classify(wireReq(), 'brain');
  assert.equal(moved.code, 'population_moved');
  assert.equal(moved.primaryInstanceId, TARGET);
  assert.equal(moved.assignmentRevision, 9);
  // A REPLICA request is the FENCED box's own traffic: the replica target is never the primary, so it
  // is another machine's receiver that answers it — and the fence is not its question.
  const standbyFront = makeReceiver({
    selfInstanceId: () => STANDBY,
    fence: () => ({ switchId: 's1', targetId: TARGET, finalRevision: 9, reason: 'switch' }),
  });
  const replica = standbyFront.classify(wireReq({ scope: 'replica', peerInstanceId: PRIMARY }), 'conversation');
  assert.equal(replica.ok, true, JSON.stringify(replica));
  assert.equal(replica.mode, 'replica');

  // A THROWING fence accessor counts as NO fence — fail OPEN, never closed.
  const brokenFence = makeReceiver({ fence: () => { throw new Error('no fence cache yet'); } });
  const failOpen = brokenFence.classify(wireReq(), 'brain');
  assert.equal(failOpen.ok, true, JSON.stringify(failOpen));
  // A non-object fence value is the same as no fence.
  const junkFence = makeReceiver({ fence: () => 'switch' });
  assert.equal(junkFence.classify(wireReq(), 'brain').ok, true);
});

/** One runtime over injected deps, with the revision the assignment carries. */
function makeRuntime(over = {}) {
  const deps = {
    configuration: () => ({ configured: true, revision: REVISION, assignment: { ...ASSIGNMENT } }),
    selfInstanceId: () => PRIMARY,
    poolId: () => POOL,
    role: () => ({ configured: true, enabled: true, state: 'ready', revision: 1 }),
    machineRow: (id) => ({ instanceId: String(id), enabled: 1, url: `http://${id}.example` }),
    allowAmbient: () => true,
    now: () => 500000,
    wallNow: () => 1_700_000_000_000,
    sendInterest: async () => ({ ok: false, code: 'population_transport_failed' }),
    ...over,
  };
  return { runtime: runtimeModule.createPopulationRuntime(deps), deps };
}

test('interests are fenced by revision, and by the switch fence for every peer but the target', () => {
  runtimeModule._resetForTests();
  const { runtime } = makeRuntime();
  const bodyFor = (id) => ({ v: 1, assignmentDigest: DIGEST, targetInstanceId: id });

  const stale = runtime.acceptInterest(LEAF, bodyFor(PRIMARY), { assignmentRevision: '4' });
  assert.equal(stale.code, 'population_moved');
  assert.equal(stale.status, 409);
  assert.equal(stale.primaryInstanceId, PRIMARY, 'the coordinator to move to');
  assert.equal(stale.assignmentRevision, REVISION);
  const ahead = runtime.acceptInterest(LEAF, bodyFor(PRIMARY), { assignmentRevision: '9' });
  assert.equal(ahead.code, 'population_assignment_newer');
  assert.equal(ahead.assignmentRevision, REVISION);
  const malformed = runtime.acceptInterest(LEAF, bodyFor(PRIMARY), { assignmentRevision: '1.5' });
  assert.equal(malformed.code, 'population_revision_invalid');
  const admitted = runtime.acceptInterest(LEAF, bodyFor(PRIMARY), { assignmentRevision: String(REVISION) });
  assert.equal(admitted.ok, true, JSON.stringify(admitted));
  assert.deepEqual(runtime.admittedPeerIds(), [LEAF], 'an in-revision interest is admitted as before');

  // The switch fence: EVERY peer but the target is told to move, and the target keeps its feed.
  // The target is the box the bulk replica stream feeds: `bulkReplicaPeerIds()` names exactly it.
  runtime.setFence({ switchId: 'switch-9', targetId: STANDBY, finalRevision: 9, reason: 'switch' });
  const fromOther = runtime.acceptInterest(LEAF, bodyFor(PRIMARY), { assignmentRevision: String(REVISION) });
  assert.equal(fromOther.code, 'population_moved');
  assert.equal(fromOther.primaryInstanceId, STANDBY, 'the fence names its target');
  assert.equal(fromOther.assignmentRevision, 9, 'and the revision the switch moves to');
  assert.deepEqual(runtime.acceptInterest(TARGET, bodyFor(PRIMARY), { assignmentRevision: String(REVISION) }).code,
    'population_moved', 'every peer but the target is moved');
  const fromTarget = runtime.acceptInterest(STANDBY, bodyFor(PRIMARY), { assignmentRevision: String(REVISION) });
  assert.equal(fromTarget.ok, true, JSON.stringify(fromTarget));
  assert.deepEqual(runtime.bulkReplicaPeerIds(), [STANDBY], 'the target is still the replica recipient');
  // A 'superseded' fence is NOT a switch fence: it does not move anybody.
  runtime.setFence({ switchId: 'superseded:9', targetId: TARGET, finalRevision: 9, reason: 'superseded' });
  assert.equal(runtime.acceptInterest(LEAF, bodyFor(PRIMARY), {}).ok, true);
  runtimeModule._resetForTests();
});

/* ------------------------------------------------------------------------------------------------
 * Step-down: a peer's `population_moved` naming someone else fences THIS machine.
 * ---------------------------------------------------------------------------------------------- */

/** A REAL switch store (bare SQLite) behind the hub-role facade. */
function switchStoreFixture(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rev-fence-'));
  const db = new Database(path.join(dir, name));
  ensureHubRoleSchema({ getDb: () => db });
  const store = createHubRoleStore({ getCoreDb: () => db });
  hubRole.configure({ db: { hubRoleStoreMutate: (op, args) => store.mutate(op, args) }, selfInstanceId: () => PRIMARY });
  const rows = () => db.prepare('SELECT * FROM coordinator_switch ORDER BY switch_id, role').all();
  return {
    rows,
    close() {
      hubRole._resetForTests();
      try { db.close(); } catch { /* expected: a case may already have closed its handle */ }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a moved naming ANOTHER machine steps this primary down exactly once', async () => {
  runtimeModule._resetForTests();
  const store = switchStoreFixture('stepdown.db');
  const seen = [];
  const { runtime, deps } = makeRuntime({ onSuperseded: (view) => seen.push(view) });
  try {
    // A moved naming THIS machine is not a step-down — it is only a note.
    const selfMove = await runtime.noteRefusal({
      code: 'population_moved', primaryInstanceId: PRIMARY, assignmentRevision: 9, from: LEAF,
    });
    assert.equal(selfMove.steppedDown, false);
    assert.equal(store.rows().length, 0, 'no fence row for a reply that names us');
    assert.equal(runtime.currentFence(), null);
    assert.equal(runtime.snapshot().staleSeen.code, 'population_moved', 'it IS recorded as stale');

    const stepped = await runtime.noteRefusal({
      code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: 9, from: LEAF,
    });
    assert.equal(stepped.steppedDown, true, JSON.stringify(stepped));
    assert.equal(stepped.ok, true, 'the store write really landed');
    const rows = store.rows();
    assert.equal(rows.length, 1, 'exactly one row');
    assert.equal(rows[0].role, 'source', 'the SOURCE row IS the fence');
    assert.equal(rows[0].switch_id, 'superseded:9');
    assert.equal(rows[0].reason, 'superseded');
    assert.equal(rows[0].target_id, TARGET);
    assert.equal(rows[0].final_revision, 9);
    assert.equal(rows[0].phase, 'fenced');
    assert.deepEqual(seen.map((view) => view.switchId), ['superseded:9'], 'the listener saw it once');

    // After the step-down this machine is NOT a coordinator any more.
    assert.equal(runtimeModule.readCoordinatorContext(deps), null);
    assert.deepEqual(runtime.admittedPeerIds(), []);
    assert.deepEqual(runtime.bulkReplicaPeerIds(), []);
    assert.equal(runtime.isAdmittedPeer(LEAF), false);
    assert.equal(runtime.currentFence().reason, 'superseded');
    assert.equal(runtime.snapshot().fence.reason, 'superseded', 'the snapshot carries the fence');

    // A REPEAT reply cannot step down twice: the cached fence already reads as no context.
    const again = await runtime.noteRefusal({
      code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: 9, from: STANDBY,
    });
    assert.equal(again.steppedDown, false);
    assert.equal(store.rows().length, 1, 'still exactly one source row');
  } finally {
    runtimeModule._resetForTests();
    store.close();
  }
});

test('a newer revision only notes staleness and never adopts an assignment', async () => {
  runtimeModule._resetForTests();
  const store = switchStoreFixture('newer.db');
  const { runtime, deps } = makeRuntime();
  try {
    const noted = await runtime.noteRefusal({ code: 'population_assignment_newer', assignmentRevision: 9, from: LEAF });
    assert.equal(noted.steppedDown, false);
    assert.equal(store.rows().length, 0);
    assert.equal(runtime.currentFence(), null);
    assert.deepEqual(runtime.snapshot().staleSeen, {
      code: 'population_assignment_newer', assignmentRevision: 9, primaryInstanceId: '', from: LEAF, at: 1_700_000_000_000,
    });
    // The assignment this machine holds is UNCHANGED — no adoption, no revision bump.
    assert.ok(runtimeModule.readCoordinatorContext(deps), 'still a coordinator');
    const held = runtime.snapshot();
    assert.equal(held.configured, true);
    assert.deepEqual(runtime.acceptInterest(LEAF, { v: 1, assignmentDigest: DIGEST, targetInstanceId: PRIMARY }, {}).ok, true);
    // A `population_moved` with no usable revision is recorded and stops there.
    const unusable = await runtime.noteRefusal({ code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: null });
    assert.equal(unusable.steppedDown, false);
    assert.equal(store.rows().length, 0);
  } finally {
    runtimeModule._resetForTests();
    store.close();
  }
});

test('a throwing superseded listener and a dead store are reported, never rethrown', async () => {
  runtimeModule._resetForTests();
  const errors = [];
  const prior = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    // (1) The listener throws: the step-down still completes.
    hubRole._resetForTests();
    const { runtime } = makeRuntime({ onSuperseded: () => { throw new Error('listener blew up'); } });
    const stepped = await runtime.noteRefusal({
      code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: 9, from: LEAF,
    });
    assert.equal(stepped.steppedDown, true);
    assert.equal(stepped.ok, false, 'the write could not land (no store configured)');
    assert.equal(runtime.currentFence().reason, 'superseded', 'the cache is set either way');
    assert.ok(errors.some((line) => line.includes('step-down fence write failed')), errors.join('\n'));
    assert.ok(errors.some((line) => line.includes('onSuperseded listener failed')), errors.join('\n'));

    // (2) A store whose op throws is the same: reported, and the decision still stands.
    runtimeModule._resetForTests();
    hubRole.configure({ db: { hubRoleStoreMutate: () => { throw new Error('store down'); } }, selfInstanceId: () => PRIMARY });
    const { runtime: second } = makeRuntime();
    const alsoStepped = await second.noteRefusal({
      code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: 4, from: LEAF,
    });
    assert.equal(alsoStepped.steppedDown, true);
    assert.equal(second.currentFence().switchId, 'superseded:4');
  } finally {
    console.error = prior;
    hubRole._resetForTests();
    runtimeModule._resetForTests();
  }
});

test('refreshFence() re-reads the durable row and keeps the cache on a store error', async () => {
  runtimeModule._resetForTests();
  const store = switchStoreFixture('refresh.db');
  try {
    const { runtime } = makeRuntime();
    assert.equal(await runtime.refreshFence(), null, 'no active source row is no fence');
    await hubRole.switchStoreCall('switchStart', {
      switchId: 'switch-refresh', role: 'source', kind: 'switch', poolId: POOL, orchestratorId: PRIMARY,
      oldPrimaryId: PRIMARY, targetId: TARGET, priorIds: [PRIMARY], baseRevision: 4, finalRevision: 9,
      phase: 'fenced', at: 1_700_000_000_000,
    });
    const read = await runtime.refreshFence();
    assert.equal(read.switchId, 'switch-refresh');
    assert.equal(read.targetId, TARGET);
    assert.equal(read.finalRevision, 9);
    assert.equal(read.reason, 'switch', 'a source row with no reason IS a switch fence');

    // A store that starts failing keeps the previous value — never silently un-fences.
    hubRole.configure({ db: { hubRoleStoreMutate: () => { throw new Error('store down'); } } });
    const kept = await runtime.refreshFence();
    assert.equal(kept.switchId, 'switch-refresh');
    // An unknown op is refused by the closed switch door.
    await assert.rejects(() => hubRole.switchStoreCall('populationSet', {}), (error) => error.code === 'role_invalid' && error.status === 400);
  } finally {
    runtimeModule._resetForTests();
    store.close();
  }
});

/* ------------------------------------------------------------------------------------------------
 * The four routes carry the move in their 409 body.
 * ---------------------------------------------------------------------------------------------- */

test('memory-sync, conversation-sync, history and interest answer a stale sender with the move', async () => {
  const receiver = makeReceiver();
  const stale = { revision: '4' };
  const dialled = [];

  // (1) POST /api/sync/brain/v2/apply
  memorySyncApi.configure({
    readJsonRequestBody: async () => ({}),
    sendJsonResponse: (res, status, payload) => {
      const text = JSON.stringify(payload || {});
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(text);
    },
    memdaClient: { requestJson: async (pathname) => { dialled.push(pathname); return { status: 200, json: {} }; } },
    populationReceiver: receiver,
  });
  memorySyncApi.register();
  const brainRes = makeRes();
  await dispatchApi(routeReq(['{}'], stale), brainRes, new URL('/api/sync/brain/v2/apply', 'http://127.0.0.1'));
  assert.equal(brainRes.status, 409);
  assert.deepEqual(brainRes.body, {
    ok: false, error: 'population_moved', primaryInstanceId: PRIMARY, assignmentRevision: REVISION,
  });

  // (2) POST /api/sync/conversation/v2/apply
  conversationSyncApi.configure({
    readJsonRequestBody: async () => ({}),
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload || {}));
    },
    populationReceiver: receiver,
  });
  conversationSyncApi.register();
  const convRes = makeRes();
  await dispatchApi(routeReq(['{}'], stale), convRes, new URL('/api/sync/conversation/v2/apply', 'http://127.0.0.1'));
  assert.equal(convRes.status, 409);
  assert.deepEqual(convRes.body, {
    ok: false, error: 'population_moved', primaryInstanceId: PRIMARY, assignmentRevision: REVISION,
  });

  assert.deepEqual(dialled, [], 'a refused page never reaches the local Memda');

  // (3) POST /api/population/history — its refusal body names the code in `code`.
  historyApi._resetForTests();
  historyApi.configure({
    populationReceiver: receiver,
    selfInstanceId: () => PRIMARY,
    readJsonRequestBody: async () => ({}),
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload || {}));
    },
  });
  const historyRes = makeRes();
  await historyApi.handlePopulationHistory(routeReq(['{}'], stale), historyRes);
  assert.equal(historyRes.status, 409);
  assert.equal(historyRes.body.ok, false);
  assert.equal(historyRes.body.code, 'population_moved');
  assert.equal(historyRes.body.primaryInstanceId, PRIMARY);
  assert.equal(historyRes.body.assignmentRevision, REVISION);

  // (4) POST /api/population/interest — the revision header reaches the real runtime.
  runtimeModule._resetForTests();
  const { runtime } = makeRuntime();
  populationApi._resetForTests();
  populationApi.configure({ runtime, sendJsonResponse: (res, status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload || {}));
  } });
  populationApi.register();
  const interestRes = makeRes();
  const interestBody = JSON.stringify({ v: 1, assignmentDigest: DIGEST, targetInstanceId: PRIMARY });
  await dispatchApi(routeReq([interestBody], stale), interestRes, new URL('/api/population/interest', 'http://127.0.0.1'));
  assert.equal(interestRes.status, 409);
  assert.deepEqual(interestRes.body, {
    ok: false, code: 'population_moved', primaryInstanceId: PRIMARY, assignmentRevision: REVISION,
  });

  // The refusal is also surfaced to the SENDER as a usable fact, by both transports.
  const dataCalls = [];
  const dataTransport = dataTransportModule.createTransport({
    selfInstanceId: LEAF, assignmentRevision: REVISION,
    fetchImpl: async (url, options) => {
      dataCalls.push({ url, options });
      return jsonReply({ ok: false, error: 'population_moved', primaryInstanceId: PRIMARY, assignmentRevision: 9 }, { status: 409 });
    },
  });
  const moved = await dataTransport.getVector({
    row: { instanceId: PRIMARY, enabled: true, url: 'http://primary.example' },
    domain: 'brain', scope: 'own-origin', assignmentDigest: DIGEST, assignmentRevision: REVISION,
  });
  assert.equal(moved.ok, false);
  assert.equal(moved.code, 'population_moved');
  assert.equal(moved.status, 409);
  assert.deepEqual(moved.movedTo, { primaryInstanceId: PRIMARY, assignmentRevision: 9 });

  const newer = await dataTransport.getVector({
    row: { instanceId: PRIMARY, enabled: true, url: 'http://primary.example' },
    domain: 'brain', scope: 'own-origin', assignmentDigest: DIGEST, assignmentRevision: REVISION,
  });
  assert.equal(newer.code, 'population_moved');

  const historyTransport = historyTransportModule.createHistoryTransport({
    selfInstanceId: LEAF, assignmentDigest: DIGEST, assignmentRevision: REVISION,
    fetchImpl: async (url) => (String(url).endsWith(historyTransportModule.MANIFEST_PATH)
      ? jsonReply({ instanceId: PRIMARY })
      : jsonReply({ ok: false, code: 'population_assignment_newer', assignmentRevision: 11 }, { status: 409 })),
  });
  const exchange = await historyTransport.openExchange({
    row: { instanceId: PRIMARY, enabled: true, url: 'http://primary.example' }, scope: 'own-origin',
  });
  assert.equal(exchange.ok, true);
  const refused = await historyTransport.send(exchange, {
    op: 'upload', prepared: JSON.stringify({ v: 1, op: 'upload', targetInstanceId: PRIMARY, entries: [] }), bytes: 48,
  });
  assert.equal(refused.code, 'population_assignment_newer');
  assert.equal(refused.status, 409);
  assert.equal(refused.newerRevision, 11, 'the history route\'s `code` field is read just like `error`');
  historyApi._resetForTests();
  runtimeModule._resetForTests();
});

/* ------------------------------------------------------------------------------------------------
 * A refusal never advances a cursor.
 * ---------------------------------------------------------------------------------------------- */

/**
 * The CURSOR half of a native own-upload state. A tick that reaches the peer writes the home-verification
 * facts it read (`digest`, `homeVerified`, `observedAt`) whatever the peer then answers; the cursor is the
 * rest, and it may only ever move on a validated ACK.
 */
const OBSERVATION_FIELDS = ['digest', 'homeVerified', 'observedAt'];
function cursorOf(state) {
  const out = {};
  for (const [key, value] of Object.entries(state)) {
    if (!OBSERVATION_FIELDS.includes(key)) out[key] = value;
  }
  return out;
}

/** A leaf producer over its REAL transport, against a peer scripting only the APPLY answer. */
function makeLeafProducer(scriptedApply) {
  const ORIGIN = 'brain-rev-leaf';
  const PRIMARY_NATIVE = 'brain-rev-primary';
  const brainRows = [{ origin: ORIGIN, rowId: 'r1', seq: 1, table: 'memories' }];
  const memda = {
    async requestJson(pathname, options = {}) {
      if (pathname.startsWith('/api/memda/sync/v2/vector')) {
        return {
          status: 200,
          json: { instanceId: ORIGIN, vector: { [ORIGIN]: 1 }, membership: { homeInstanceId: null }, clockSeedDone: true },
        };
      }
      if (pathname === '/api/memda/sync/v2/changes') {
        const since = Number((options.body && options.body.since && options.body.since[ORIGIN]) || 0);
        return { status: 200, json: { entries: brainRows.filter((row) => row.seq > since), more: false, clockSeedDone: true } };
      }
      if (pathname === '/api/memda/sync/v2/apply') return { status: 200, json: { applied: 0, vector: {} } };
      return { status: 404, json: { error: 'not_found' } };
    },
  };
  const runtime = {
    snapshot: () => ({
      configured: true,
      self: LEAF,
      poolId: POOL,
      roots: [PRIMARY, STANDBY],
      revision: REVISION,
      assignmentDigest: DIGEST,
      admittedPeerIds: [],
      acknowledgedTargets: [PRIMARY],
    }),
    isAdmittedPeer: () => false,
    admittedPeerIds: () => [],
  };
  const bindings = new Map();
  const requests = [];
  const producer = createPopulationData({
    runtime: () => runtime,
    hubRole: () => ({ currentMachineResponsibilities: () => RESPONSIBILITIES }),
    originBinding: () => require('../lib/population-origin-binding'),
    db: {
      async hubRoleStoreMutate(op, args = {}) {
        const key = `${args.poolId}|${args.domain}|${args.sourceInstanceId}`;
        if (op === 'originRead') return { binding: bindings.get(key) || null };
        if (op === 'originBind') {
          const binding = { poolId: args.poolId, domain: args.domain, sourceInstanceId: args.sourceInstanceId, originInstanceId: args.originInstanceId };
          bindings.set(key, binding);
          return { binding };
        }
        throw Object.assign(new Error('unknown_op'), { code: 'unknown_op' });
      },
    },
    memda: () => memda,
    machineRow: () => ({ instanceId: PRIMARY, url: 'http://primary.example', enabled: true }),
    fetchImpl: async (url, options = {}) => {
      requests.push({ url: String(url), options, body: options.body ? JSON.parse(options.body) : null });
      // The native vector GET carries a query string, so match the path, never the whole URL.
      if (String(url).includes('/api/sync/brain/v2/vector')) {
        return jsonReply({
          ok: true, instanceId: PRIMARY_NATIVE, vector: { [ORIGIN]: 0 }, membership: { homeInstanceId: null }, clockSeedDone: true,
        });
      }
      return scriptedApply();
    },
    now: () => 1_700_000_000_000,
  });
  return { producer, requests, ORIGIN };
}

test('a moved refusal never advances the native own-upload cursor', async () => {
  // The POSITIVE CONTROL first: the same fixture over a peer that ACKs the page.
  const control = makeLeafProducer(() => jsonReply({ ok: true, applied: 1, vector: { 'brain-rev-leaf': 1 } }));
  const controlTick = await control.producer.tick();
  assert.equal(controlTick.results.brain.ok, true, JSON.stringify(controlTick.results.brain));
  assert.deepEqual(control.producer.snapshot().ownUpload.brain.cursor, { 'brain-rev-leaf': 1 });
  assert.equal(control.producer.snapshot().ownUpload.brain.caughtUp, true);

  const { producer, requests, ORIGIN } = makeLeafProducer(() => jsonReply(
    { ok: false, error: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: 9 }, { status: 409 },
  ));
  const before = producer.snapshot().ownUpload.brain;
  const tick = await producer.tick();
  assert.equal(tick.ok, false, JSON.stringify(tick));
  assert.equal(tick.results.brain.code, 'population_moved');
  const applies = requests.filter((entry) => entry.url.endsWith('/apply'));
  assert.equal(applies.length, 1, 'the page was dialled once');
  assert.equal(applies[0].options.headers[REV_HEADER], String(REVISION), 'and it carried the pinned revision');
  const snap = producer.snapshot();
  assert.equal(snap.ownUpload.brain.caughtUp, false, 'a refused page is never "caught up"');
  assert.deepEqual(cursorOf(snap.ownUpload.brain), cursorOf(before), 'a refusal writes NOTHING to the own-upload cursor');
  assert.equal(Object.prototype.hasOwnProperty.call(snap.ownUpload.brain, 'cursor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(snap.ownUpload.brain, ORIGIN), false);
  assert.equal(snap.counts.ownUploadBytes, 0, 'a refusal is never counted as ACKed application bytes');
  // The ONLY fields a refused tick may write are the home-verification facts it learned from the vector
  // read that PRECEDED the refused upload: an observation, never a cursor advance.
  assert.deepEqual(
    Object.keys(snap.ownUpload.brain).filter((key) => snap.ownUpload.brain[key] !== before[key]).sort(),
    ['digest', 'homeVerified', 'observedAt'],
  );

  // The SAME fixture over a peer that answers `population_assignment_newer` behaves identically.
  const ahead = makeLeafProducer(() => jsonReply({ ok: false, error: 'population_assignment_newer', assignmentRevision: 11 }, { status: 409 }));
  const aheadBefore = ahead.producer.snapshot().ownUpload.brain;
  const secondTick = await ahead.producer.tick();
  assert.equal(secondTick.ok, false);
  assert.equal(secondTick.results.brain.code, 'population_assignment_newer');
  assert.deepEqual(cursorOf(ahead.producer.snapshot().ownUpload.brain), cursorOf(aheadBefore));
  assert.equal(Object.prototype.hasOwnProperty.call(ahead.producer.snapshot().ownUpload.brain, 'cursor'), false);
  // The refusal is ALSO handed to the runtime as a step-down signal, unwrapped.
  assert.equal(ahead.producer.snapshot().counts.refused, 1);
});

test('a moved refusal never advances the history leaf cursor, and the note reaches the runtime', async () => {
  const noted = [];
  const sent = [];
  const transport = {
    async openExchange() { return { ok: true, peerId: PRIMARY, pinnedOrigin: 'http://primary.example' }; },
    async send(exchange, spec) {
      sent.push(spec.op);
      return { ok: false, code: 'population_moved', status: 409, movedTo: { primaryInstanceId: TARGET, assignmentRevision: 9 } };
    },
  };
  const producer = createPopulationHistory({
    configuration: {
      currentPopulationConfiguration: () => ({ configured: true, poolId: POOL, assignment: { ...ASSIGNMENT } }),
      activePoolId: () => POOL,
    },
    hubRole: () => ({ enabled: 1, state: 'ready', historyMode: 'on-demand' }),
    runtime: {
      snapshot: () => ({ configured: true, self: LEAF, poolId: POOL, roots: [PRIMARY, STANDBY], revision: REVISION, assignmentDigest: DIGEST, acknowledgedTargets: [PRIMARY] }),
      isAdmittedPeer: () => false,
      noteRefusal: async (input) => { noted.push(input); return { ok: true, steppedDown: false }; },
    },
    selfInstanceId: () => LEAF,
    machineRegistry: { listMachines: () => [{ instanceId: PRIMARY, url: 'http://primary.example', enabled: true }] },
    owner: async (op) => {
      if (op === 'seed') return { ok: true, done: true, seedDone: true, phase: 'done' };
      if (op === 'status') return { ok: true, poolId: POOL, ownThrough: 3, seedDone: true };
      return { ok: true, entries: [], more: false };
    },
    transport,
    now: () => 1_700_000_000_000,
  });
  producer.start();
  const result = await producer.tick();
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.own.ok, false);
  assert.equal(result.own.code, 'population_moved');
  assert.equal(result.own.phase, 'cursor');
  assert.deepEqual(sent, ['cursor'], 'the cursor control exchange is what was refused');
  assert.deepEqual(noted, [{
    code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: 9, from: PRIMARY,
  }], 'the producer handed the refusal to the runtime, unwrapped');
  const snap = producer.snapshot();
  assert.equal(snap.ready, false, 'a refused tick produces no readiness proof');
  assert.equal(snap.counters.ownPagesSent, 0, 'no data page was ever sent');
  assert.equal(snap.counters.cursorConflicts, 0);
  assert.equal(snap.counters.ticks, 1, 'the tick really ran');
  assert.equal(snap.ownThrough, 3, 'the cursor this box READ is a diagnostic, never an advance');
  // The refusal is REPORTED by name in the tick's own failure list, never swallowed.
  assert.deepEqual(result.failures, ['population_moved']);
  producer.stop();
});
