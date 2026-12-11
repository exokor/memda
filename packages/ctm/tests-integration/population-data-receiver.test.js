'use strict';

// The shared receiver FRONT — lib/population-data-receiver.js —
// driven through its isolated constructor with an INJECTED cached context and an INJECTED durable
// binding seam. The production module is the one under test (no re-implementation, no source-text
// assertions, no timers and no real-clock bounds).
//
// The acceptance rules pinned here: absent = legacy but an UNREADABLE configuration is invalid setup
// (never legacy); the ORIGINAL scope/assignment headers are what the policy sees; a configured
// refusal is NAMED and happens before any binding/owner work; a mixed-origin page is refused as a
// WHOLE with zero binding calls; a binding clone conflict is a named 409 with zero owner apply; a
// revoked ACK observed while the binding was awaited refuses AFTER the binding (no rollback).

const test = require('node:test');
const assert = require('node:assert/strict');

const receiverModule = require('../lib/population-data-receiver');
const { createDataReceiver } = receiverModule;
const { assignmentDigest } = require('../lib/population-contract');
const { HEADER_SCOPE, HEADER_ASSIGNMENT } = require('../lib/population-data-policy');

const POOL = 'pool-1';
const PRIMARY = 'hub-1';
const STANDBY = 'standby-1';
const LEAF = 'leaf-1';
const ASSIGNMENT = { poolId: POOL, authorityId: 'auth-1', revision: 4, coordinatorIds: [PRIMARY, STANDBY] };
const DIGEST = assignmentDigest(ASSIGNMENT);

/** The AUTHENTICATED caller, exactly as the auth wall leaves it on the request. */
function peerAuth(peerInstanceId) {
  return { authenticated: true, source: 'machine-pool', peerInstanceId, scopes: new Set(['sync', 'peer-control']) };
}

/**
 * One request whose headers are the ORIGINAL typed-protocol values. `headers` is a plain lowercased
 * object so a test can also send a malformed/non-string value.
 */
// `NO_DIGEST` is the sentinel for "this request carries NO assignment header at all". A default
// parameter (`digest = DIGEST`) would silently reinstate a VALID digest for an explicit `undefined`,
// so the missing-header case could never be exercised.
const NO_DIGEST = Symbol('no-assignment-header');
function makeReq({ peerInstanceId, scope = 'own-origin', digest = DIGEST, headers } = {}) {
  const h = {
    [HEADER_SCOPE.toLowerCase()]: scope,
    ...(digest === NO_DIGEST ? {} : { [HEADER_ASSIGNMENT.toLowerCase()]: digest }),
    ...(headers || {}),
  };
  const req = { headers: h };
  if (peerInstanceId) req.ctmAuth = peerAuth(peerInstanceId);
  return req;
}

/** A recording binding seam: the production receiver must call it EXACTLY once per accepted page. */
function makeBinding({ fail } = {}) {
  const calls = [];
  return {
    calls,
    bindOrigin: async (args) => {
      calls.push({ ...args });
      if (fail) throw fail;
      return { binding: { poolId: args.poolId, domain: args.domain, sourceInstanceId: args.sourceInstanceId, originInstanceId: args.originInstanceId } };
    },
    readOrigin: async () => ({ binding: null }),
  };
}

/** A receiver wired with a cached context and a mutable runtime snapshot, exactly like production. */
function makeReceiver(overrides = {}) {
  const state = {
    configuration: { configured: true, revision: 4, assignment: { ...ASSIGNMENT } },
    poolId: POOL,
    selfInstanceId: PRIMARY,
    role: { configured: true, enabled: true, historyMode: 'existing', revision: 4, coordinatorIds: [PRIMARY, STANDBY] },
    responsibilities: { 'memory-home': { name: 'memory-home', assigneeInstanceId: PRIMARY, revision: 4 } },
    admitted: [],
    acknowledgedTargets: [PRIMARY],
  };
  const binding = overrides.binding || makeBinding();
  const receiver = createDataReceiver({
    db: overrides.db === undefined ? { hubRoleStoreMutate: async () => ({}) } : overrides.db,
    configuration: () => state.configuration,
    poolId: () => state.poolId,
    selfInstanceId: () => state.selfInstanceId,
    role: () => state.role,
    responsibilities: () => state.responsibilities,
    runtime: () => ({
      isAdmittedPeer: (id) => state.admitted.includes(id),
      snapshot: () => ({ acknowledgedTargets: [...state.acknowledgedTargets] }),
    }),
    originBinding: binding,
    ...overrides.deps,
  });
  return { receiver, state, binding };
}

test('an UNWIRED receiver (this process has no population feature) classifies every request legacy', () => {
  const receiver = createDataReceiver();
  const decision = receiver.classify(makeReq({ peerInstanceId: LEAF }), 'brain');
  assert.equal(decision.ok, true);
  assert.equal(decision.mode, 'legacy');
});

test('a WIRED receiver with an UNREADABLE configuration getter is invalid setup (409), never legacy', async () => {
  const receiver = createDataReceiver({
    configuration: () => { throw new Error('cache unavailable'); },
    poolId: () => POOL,
    selfInstanceId: () => PRIMARY,
    role: () => null,
    responsibilities: () => null,
    runtime: () => null,
  });
  const decision = receiver.classify(makeReq({ peerInstanceId: LEAF }), 'brain');
  assert.equal(decision.ok, false);
  assert.equal(decision.status, 409);
  assert.equal(decision.code, 'population_setup_required');
  // A refusal has ZERO owner effect even when a body is offered.
  const guarded = await receiver.inspectAndBind(makeReq({ peerInstanceId: LEAF }), decision, { entries: [] });
  assert.equal(guarded.ok, false);
  assert.equal(guarded.code, 'population_setup_required');
});

test('a wired but UNCONFIGURED snapshot is the legitimate legacy case', () => {
  const { receiver } = makeReceiver({ deps: { configuration: () => ({ configured: false, revision: 0, assignment: null }) } });
  const decision = receiver.classify(makeReq({ peerInstanceId: LEAF }), 'brain');
  assert.equal(decision.ok, true);
  assert.equal(decision.mode, 'legacy');
});

test('own-origin brain upload from an ADMITTED leaf classifies, binds ONCE and returns one ACK selector', async () => {
  const { receiver, state, binding } = makeReceiver();
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'brain');
  assert.equal(decision.ok, true, decision.code || '');
  assert.equal(decision.mode, 'own-origin');
  assert.equal(decision.sourceInstanceId, LEAF);
  const bound = await receiver.inspectAndBind(req, decision, { sourceInstanceId: LEAF, responseOriginInstanceId: LEAF, entries: [{ origin: LEAF }] });
  assert.equal(bound.ok, true, bound.code || '');
  assert.equal(bound.originInstanceId, LEAF);
  assert.equal(bound.sourceOriginId, LEAF);
  assert.equal(bound.entryCount, 1);
  assert.equal(binding.calls.length, 1, 'exactly one binding, never one per entry');
  assert.deepEqual(binding.calls[0], { db: binding.calls[0].db, poolId: POOL, domain: 'brain', sourceInstanceId: LEAF, originInstanceId: LEAF });
});

test('a MIXED-ORIGIN page is refused as a WHOLE with zero binding calls', async () => {
  const { receiver, state, binding } = makeReceiver();
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'brain');
  const bound = await receiver.inspectAndBind(req, decision, {
    sourceInstanceId: LEAF,
    responseOriginInstanceId: LEAF,
    entries: [{ origin: LEAF }, { origin: 'other-1' }],
  });
  assert.equal(bound.ok, false);
  assert.equal(bound.status, 409);
  assert.equal(bound.code, 'population_origin_mismatch');
  assert.equal(binding.calls.length, 0, 'the whole page is refused before any binding');
});

test('a missing/truncated assignment digest is a named 409/400 refusal before any body work', () => {
  const { receiver, state } = makeReceiver();
  state.admitted = [LEAF];
  // Truly MISSING: the header is not on the request at all (not `undefined` reinstated as valid).
  const missing = receiver.classify(makeReq({ peerInstanceId: LEAF, digest: NO_DIGEST }), 'brain');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'population_digest_required');
  assert.equal(missing.status, 400);
  assert.equal('x-ctm-population-assignment' in makeReq({ peerInstanceId: LEAF, digest: NO_DIGEST }).headers, false,
    'the fixture really omits the assignment header');
  // Present but `undefined` is the same missing value to the policy.
  const undefinedHeader = receiver.classify(makeReq({ peerInstanceId: LEAF, headers: { [HEADER_ASSIGNMENT.toLowerCase()]: undefined } }), 'brain');
  assert.equal(undefinedHeader.ok, false);
  assert.equal(undefinedHeader.code, 'population_digest_required');
  const short = receiver.classify(makeReq({ peerInstanceId: LEAF, digest: DIGEST.slice(0, 32) }), 'brain');
  assert.equal(short.ok, false);
  assert.equal(short.code, 'population_digest_invalid');
  const other = receiver.classify(makeReq({ peerInstanceId: LEAF, digest: 'a'.repeat(64) }), 'brain');
  assert.equal(other.ok, false);
  assert.equal(other.code, 'population_assignment_mismatch');
  assert.equal(other.status, 409);
});

test('a NON-ADMITTED own-origin source is refused even with a valid digest and scope', () => {
  const { receiver, state } = makeReceiver();
  state.admitted = [];
  const decision = receiver.classify(makeReq({ peerInstanceId: LEAF }), 'brain');
  assert.equal(decision.ok, false);
  assert.equal(decision.code, 'population_source_unknown');
  assert.equal(decision.status, 403);
});

test('a target whose memory home names ANOTHER machine refuses own-origin upload (no silent migration)', () => {
  const { receiver, state } = makeReceiver();
  state.admitted = [LEAF];
  state.responsibilities = { 'memory-home': { name: 'memory-home', assigneeInstanceId: 'other-1', revision: 4 } };
  const decision = receiver.classify(makeReq({ peerInstanceId: LEAF }), 'brain');
  assert.equal(decision.ok, false);
  assert.equal(decision.code, 'memory_home_migration_required');
  assert.equal(decision.status, 409);
});

test('an unauthenticated caller (owner/read principal with no peer id) is refused on a configured path', () => {
  const { receiver } = makeReceiver();
  const decision = receiver.classify({ headers: { [HEADER_SCOPE.toLowerCase()]: 'own-origin', [HEADER_ASSIGNMENT.toLowerCase()]: DIGEST } }, 'brain');
  assert.equal(decision.ok, false);
  assert.equal(decision.code, 'population_peer_required');
  assert.equal(decision.status, 401);
});

test('a replica to the EXPLICIT standby works with ZERO incoming admissions and only the CURRENT primary ACK', () => {
  const { receiver, state } = makeReceiver({ deps: { selfInstanceId: () => STANDBY } });
  state.admitted = []; // an offline/standby leaf is not a coordinator: its admission map is empty
  state.acknowledgedTargets = [PRIMARY];
  const decision = receiver.classify(makeReq({ peerInstanceId: PRIMARY, scope: 'replica' }), 'brain');
  assert.equal(decision.ok, true, decision.code || '');
  assert.equal(decision.mode, 'replica');
});

test('a replica with NO current primary ACK is refused before any body (never by the admission map)', () => {
  const { receiver, state } = makeReceiver({ deps: { selfInstanceId: () => STANDBY } });
  state.admitted = [PRIMARY];
  state.acknowledgedTargets = [];
  const decision = receiver.classify(makeReq({ peerInstanceId: PRIMARY, scope: 'replica' }), 'brain');
  assert.equal(decision.ok, false);
  assert.equal(decision.code, 'population_primary_ack_required');
  assert.equal(decision.status, 409);
});

test('a clone binding CONFLICT is a named 409 with zero owner apply downstream', async () => {
  const conflict = Object.assign(new Error('population_origin_binding_conflict'), { code: 'population_origin_binding_conflict', status: 409 });
  const { receiver, state } = makeReceiver({ binding: makeBinding({ fail: conflict }) });
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'brain');
  const bound = await receiver.inspectAndBind(req, decision, { sourceInstanceId: LEAF, responseOriginInstanceId: LEAF, entries: [] });
  assert.equal(bound.ok, false);
  assert.equal(bound.status, 409);
  assert.equal(bound.code, 'population_origin_binding_conflict');
});

test('a REVOKED ACK observed while the binding was awaited refuses AFTER the binding, with no rollback', async () => {
  const { receiver, state, binding } = makeReceiver();
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'brain');
  // The ACK is revoked while the bind is in flight — the receiver must notice on the re-check.
  const original = binding.bindOrigin;
  binding.bindOrigin = async (args) => { state.acknowledgedTargets = []; return original(args); };
  const bound = await receiver.inspectAndBind(req, decision, { sourceInstanceId: LEAF, responseOriginInstanceId: LEAF, entries: [] });
  assert.equal(binding.calls.length, 1, 'the binding was recorded and is NOT rolled back');
  // own-origin does not consult the ACK, so this page still passes: the re-check is what must hold.
  assert.equal(bound.ok, true, bound.code || '');

  // A replica page DOES consult the ACK: revoking it mid-bind must refuse the owner apply.
  const replicaState = makeReceiver({ deps: { selfInstanceId: () => STANDBY } });
  replicaState.state.acknowledgedTargets = [PRIMARY];
  const replicaReq = makeReq({ peerInstanceId: PRIMARY, scope: 'replica' });
  const replicaDecision = replicaState.receiver.classify(replicaReq, 'brain');
  assert.equal(replicaDecision.ok, true, replicaDecision.code || '');
  const revoke = replicaState.binding.bindOrigin;
  replicaState.binding.bindOrigin = async (args) => { replicaState.state.acknowledgedTargets = []; return revoke(args); };
  const replicaBound = await replicaState.receiver.inspectAndBind(replicaReq, replicaDecision, { sourceInstanceId: PRIMARY, entries: [] });
  assert.equal(replicaBound.ok, false);
  assert.equal(replicaBound.code, 'population_classification_changed');
  assert.equal(replicaBound.status, 409);
  assert.equal(replicaState.binding.calls.length, 1, 'the binding stays recorded; nothing is rolled back');
});

test('a missing DB owner proxy fails CLOSED with the named 503 (never a permissive legacy answer)', async () => {
  const { receiver, state } = makeReceiver({ db: null });
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'brain');
  assert.equal(decision.ok, true, 'classification is a pure cached-context decision');
  const bound = await receiver.inspectAndBind(req, decision, { sourceInstanceId: LEAF, responseOriginInstanceId: LEAF, entries: [] });
  assert.equal(bound.ok, false);
  assert.equal(bound.status, 503);
  assert.equal(bound.code, 'population_origin_owner_unavailable');
});

test('the CONVERSATION domain is classified by the same front (both native receivers share one policy)', async () => {
  const { receiver, state, binding } = makeReceiver({ deps: { selfInstanceId: () => PRIMARY } });
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'conversation');
  assert.equal(decision.ok, true, decision.code || '');
  assert.equal(decision.domain, 'conversation');
  const bound = await receiver.inspectAndBind(req, decision, { sourceInstanceId: LEAF, responseOriginInstanceId: LEAF, entries: [] });
  assert.equal(bound.ok, true, bound.code || '');
  assert.equal(binding.calls.length, 1);
  assert.equal(binding.calls[0].domain, 'conversation');
});

test('a LEGACY decision bypasses binding entirely (today\'s untyped path is untouched)', async () => {
  const { receiver, binding } = makeReceiver({ deps: { configuration: () => ({ configured: false, revision: 0, assignment: null }) } });
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'brain');
  assert.equal(decision.mode, 'legacy');
  const guarded = await receiver.inspectAndBind(req, decision, { entries: [{ origin: 'anything' }] });
  assert.equal(guarded.ok, true);
  assert.equal(guarded.mode, 'legacy');
  assert.equal(binding.calls.length, 0);
});

// ------------------------------------------------------------------------------------------------
// A WIRED receiver answers legacy ONLY on an explicit, well
// formed `{configured:false, assignment:null}`; every other unreadable/malformed snapshot is invalid
// setup. And a decision pins its pool + claimed digest, so an awaited bind/read can never re-target a
// different pool, and a context that already moved refuses BEFORE any owner write.

test('correction 3: only an explicit well-formed unconfigured snapshot is legacy', () => {
  const legacyShapes = [
    { configured: false, revision: 0, assignment: null },
    { configured: false, assignment: null, updatedAt: 0 },
  ];
  for (const snapshot of legacyShapes) {
    const receiver = createDataReceiver({ configuration: () => snapshot });
    const decision = receiver.classify(makeReq({ peerInstanceId: LEAF }), 'brain');
    assert.equal(decision.ok, true, JSON.stringify(snapshot));
    assert.equal(decision.mode, 'legacy', JSON.stringify(snapshot));
  }
});

test('correction 3: a WIRED receiver with a missing/malformed snapshot is invalid setup, never legacy', () => {
  const malformed = [
    undefined,
    null,
    {},
    { configured: 'yes', assignment: null },
    { configured: true, assignment: null },
    { configured: false, assignment: { poolId: POOL } },
    { configured: true },
    [],
    42,
  ];
  for (const snapshot of malformed) {
    const receiver = createDataReceiver({
      configuration: () => snapshot,
      poolId: () => POOL,
      selfInstanceId: () => PRIMARY,
      role: () => null,
      responsibilities: () => null,
      runtime: () => null,
    });
    const decision = receiver.classify(makeReq({ peerInstanceId: LEAF }), 'brain');
    assert.equal(decision.ok, false, JSON.stringify(snapshot));
    assert.equal(decision.status, 409, JSON.stringify(snapshot));
    assert.equal(decision.code, 'population_setup_required', JSON.stringify(snapshot));
  }
});

test('correction 2: a context that ALREADY moved refuses BEFORE the binding is written', async () => {
  const { receiver, state, binding } = makeReceiver();
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'brain');
  assert.equal(decision.ok, true);
  // The population is re-pointed between classification and the bind call.
  state.poolId = 'other-pool';
  const bound = await receiver.inspectAndBind(req, decision, { sourceInstanceId: LEAF, responseOriginInstanceId: LEAF, entries: [] });
  assert.equal(bound.ok, false);
  assert.equal(bound.code, 'population_classification_changed');
  assert.equal(binding.calls.length, 0, 'the owner is never asked to record a stale decision');
});

test('correction 2: the awaited bind uses the ORIGINAL pinned pool, not a pool re-read after the await', async () => {
  const { receiver, state, binding } = makeReceiver();
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'brain');
  const original = binding.bindOrigin;
  binding.bindOrigin = async (args) => {
    const result = await original(args);
    state.poolId = 'other-pool'; // the configuration moves DURING the awaited owner call
    return result;
  };
  const bound = await receiver.inspectAndBind(req, decision, { sourceInstanceId: LEAF, responseOriginInstanceId: LEAF, entries: [] });
  assert.equal(binding.calls.length, 1);
  assert.equal(binding.calls[0].poolId, POOL, 'the owner write was made under the decision pool');
  assert.equal(bound.ok, false, 'the post-bind re-check still refuses the now-changed context');
  assert.equal(bound.code, 'population_classification_changed');
});

test('correction 2: a READ re-checks the current context after its awaited binding read', async () => {
  const { receiver, state } = makeReceiver();
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'brain');
  assert.equal(decision.ok, true);
  // The admission is REVOKED while the durable binding read is in flight.
  const readOrigin = async () => { state.admitted = []; return { binding: null }; };
  const reader = createDataReceiver({
    db: { hubRoleStoreMutate: async () => ({}) },
    configuration: () => state.configuration,
    poolId: () => state.poolId,
    selfInstanceId: () => state.selfInstanceId,
    role: () => state.role,
    responsibilities: () => state.responsibilities,
    runtime: () => ({ isAdmittedPeer: (id) => state.admitted.includes(id), snapshot: () => ({ acknowledgedTargets: [...state.acknowledgedTargets] }) }),
    originBinding: { bindOrigin: async () => ({ binding: null }), readOrigin },
  });
  const readDecision = reader.classify(req, 'brain');
  const result = await reader.readBinding(req, readDecision);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'population_classification_changed');
  assert.equal(result.status, 409);
});

// ------------------------------------------------------------------------------------------------
// The RECEIVER's own context — a COPY of the pinned pool and
// claimed assignment digest, served only for a configured decision THIS receiver produced. It is not
// a permission and not a freshness claim: the caller still runs `checkCurrent` around every await.

test('contextFor serves a COPY of the PINNED {poolId, assignmentDigest}, and only for this receiver\'s own decision', () => {
  const { receiver, state } = makeReceiver();
  // An own-origin brain upload is classified only for a CURRENTLY ADMITTED source (otherwise the
  // decision is `population_source_unknown`), exactly like every other happy-path case in this file:
  // the fixture default is an empty admission map, so the leaf must be admitted BEFORE the classify.
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'brain');
  assert.equal(decision.ok, true, decision.code || '');

  assert.deepEqual(receiver.contextFor(decision), { poolId: POOL, assignmentDigest: DIGEST });
  // The decision object carries no poolId/assignmentDigest of its own: the context is the PIN, never a
  // field read off the decision the caller was handed.
  assert.equal('poolId' in decision, false);
  assert.equal('assignmentDigest' in decision, false);

  // The returned object is a fresh COPY: mutating it cannot move the actual pin.
  const copy = receiver.contextFor(decision);
  copy.poolId = 'other-pool';
  copy.assignmentDigest = 'f'.repeat(64);
  copy.extra = 'smuggled';
  assert.deepEqual(receiver.contextFor(decision), { poolId: POOL, assignmentDigest: DIGEST });

  // A FORGED decision is never trusted — a spread copy, a hand-built decision-shaped object, and
  // every non-object all read null.
  assert.equal(receiver.contextFor({ ...decision }), null);
  assert.equal(receiver.contextFor({
    ok: true,
    status: 200,
    code: null,
    mode: 'own-origin',
    domain: 'brain',
    sourceInstanceId: LEAF,
    primaryInstanceId: PRIMARY,
    standbyInstanceId: STANDBY,
  }), null);
  for (const forged of [undefined, null, 42, 'own-origin', [], Object.create(null)]) {
    assert.equal(receiver.contextFor(forged), null, `forged ${JSON.stringify(forged)}`);
  }

  // A decision ANOTHER receiver produced is not this receiver's pin (the WeakMap is module-wide).
  assert.equal(makeReceiver().receiver.contextFor(decision), null);

  // Unwired/legacy: no configured classification, so no pin at all. (A legacy snapshot short-circuits
  // BEFORE the admission/ACK facts are consulted, so this receiver needs no admitted leaf.)
  const legacy = makeReceiver({ deps: { configuration: () => ({ configured: false, revision: 0, assignment: null }) } }).receiver;
  const legacyDecision = legacy.classify(req, 'brain');
  assert.equal(legacyDecision.mode, 'legacy');
  assert.equal(legacy.contextFor(legacyDecision), null);

  // The module SINGLETON exposes the same method, and never serves a decision it did not produce.
  assert.equal(typeof receiverModule.contextFor, 'function');
  assert.equal(receiverModule.contextFor(decision), null);
  assert.equal(receiverModule.contextFor(legacyDecision), null);
});

// ------------------------------------------------------------------------------------------------
// The CONVERSATION namespace. An own-origin page is valid only
// when its declared origin IS the authenticated CTM caller; a replica source must be the assignment's
// exact primary CTM id. The receiver fences its OWN bind arguments before the write, and a read never
// hands back a stored row whose origin is a native/opaque id.

test('a conversation own-origin page from the authenticated peer binds ONCE with the CTM identity as its origin', async () => {
  const { receiver, state, binding } = makeReceiver();
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'conversation');
  assert.equal(decision.ok, true, decision.code || '');
  assert.equal(decision.mode, 'own-origin');
  assert.equal(decision.domain, 'conversation');
  const bound = await receiver.inspectAndBind(req, decision, {
    sourceInstanceId: LEAF, responseOriginInstanceId: LEAF, entries: [{ origin: LEAF }],
  });
  assert.equal(bound.ok, true, bound.code || '');
  assert.equal(bound.sourceOriginId, LEAF);
  assert.equal(binding.calls.length, 1);
  assert.deepEqual(binding.calls[0], {
    db: binding.calls[0].db, poolId: POOL, domain: 'conversation', sourceInstanceId: LEAF, originInstanceId: LEAF,
  });
});

test('a conversation page never names ANOTHER CTM identity: a foreign own-origin body and a foreign replica source refuse with ZERO bind', async () => {
  const own = makeReceiver();
  own.state.admitted = [LEAF];
  const ownReq = makeReq({ peerInstanceId: LEAF });
  const ownDecision = own.receiver.classify(ownReq, 'conversation');
  assert.equal(ownDecision.ok, true, ownDecision.code || '');
  // The AUTHENTICATED caller is LEAF; the page claims the victim (PRIMARY) as its origin.
  const victimClaim = await own.receiver.inspectAndBind(ownReq, ownDecision, {
    sourceInstanceId: PRIMARY, responseOriginInstanceId: PRIMARY, entries: [{ origin: PRIMARY }],
  });
  assert.equal(victimClaim.ok, false);
  assert.equal(victimClaim.status, 409);
  assert.equal(victimClaim.code, 'population_origin_mismatch');
  assert.equal(own.binding.calls.length, 0, 'a foreign-origin page never reaches the owner');

  // A REPLICA page's declared source must be the assignment's exact primary CTM id: a spaced id and a
  // different (foreign) strict CTM id are both refused before any binding call.
  for (const declared of ['hub ctm 1', 'other-ctm', PRIMARY.slice(0, 3)]) {
    const replica = makeReceiver({ deps: { selfInstanceId: () => STANDBY } });
    replica.state.acknowledgedTargets = [PRIMARY];
    const replicaReq = makeReq({ peerInstanceId: PRIMARY, scope: 'replica' });
    const replicaDecision = replica.receiver.classify(replicaReq, 'conversation');
    assert.equal(replicaDecision.ok, true, replicaDecision.code || '');
    const bound = await replica.receiver.inspectAndBind(replicaReq, replicaDecision, { sourceInstanceId: declared, entries: [] });
    assert.equal(bound.ok, false, declared);
    assert.equal(bound.status, 409, declared);
    assert.equal(bound.code, 'population_origin_mismatch', declared);
    assert.equal(replica.binding.calls.length, 0, `zero owner bind for ${declared}`);
  }
});

test('a BRAIN origin keeps the OPAQUE native rule: an internal-space home id binds verbatim, never compared with the CTM source', async () => {
  const { receiver, state, binding } = makeReceiver();
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'brain');
  assert.equal(decision.ok, true, decision.code || '');
  const nativeHome = 'brain home with spaces';
  const bound = await receiver.inspectAndBind(req, decision, {
    sourceInstanceId: nativeHome, responseOriginInstanceId: nativeHome, entries: [{ origin: nativeHome }],
  });
  assert.equal(bound.ok, true, bound.code || '');
  assert.equal(binding.calls.length, 1);
  assert.equal(binding.calls[0].sourceInstanceId, LEAF, 'the source stays the authenticated CTM identity');
  assert.equal(binding.calls[0].originInstanceId, nativeHome, 'the origin is the native home id, verbatim');
});

test('a conversation READ never hands back a foreign/native stored origin, and keeps the owner\'s coded refusals NAMED', async () => {
  const { receiver, state, binding } = makeReceiver();
  state.admitted = [LEAF];
  const req = makeReq({ peerInstanceId: LEAF });
  const decision = receiver.classify(req, 'conversation');
  assert.equal(decision.ok, true, decision.code || '');

  // An earlier bad row is refused, not served: the origin is a native/opaque home id, or another
  // machine's strict CTM id — the caller's own authenticated CTM identity is the ONLY origin a
  // conversation read may hand back.
  for (const storedOrigin of ['brain home 1', ` ${LEAF}`, PRIMARY]) {
    binding.readOrigin = async () => ({
      binding: { poolId: POOL, domain: 'conversation', sourceInstanceId: LEAF, originInstanceId: storedOrigin },
    });
    const bad = await receiver.readBinding(req, decision);
    assert.equal(bad.ok, false, storedOrigin);
    assert.equal(bad.status, 409, storedOrigin);
    assert.equal(bad.code, 'population_origin_mismatch', storedOrigin);
  }

  // The same read with the CTM identity as its origin resolves normally.
  binding.readOrigin = async () => ({
    binding: { poolId: POOL, domain: 'conversation', sourceInstanceId: LEAF, originInstanceId: LEAF },
  });
  const good = await receiver.readBinding(req, decision);
  assert.equal(good.ok, true, good.code || '');
  assert.equal(good.binding.originInstanceId, LEAF);

  // The store's OWN coded 409 (its bad-stored-row guard) is passed through as the named conflict …
  binding.readOrigin = async () => {
    throw Object.assign(new Error('population_origin_binding_conflict'), { code: 'population_origin_binding_conflict', status: 409 });
  };
  const conflict = await receiver.readBinding(req, decision);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, 'population_origin_binding_conflict');

  // … while an unusable owner surface stays the NAMED 503 (never a permissive empty binding).
  binding.readOrigin = async () => {
    throw Object.assign(new Error('population_origin_owner_unavailable'), { code: 'POPULATION_ORIGIN_OWNER_UNAVAILABLE', status: 503 });
  };
  const unavailable = await receiver.readBinding(req, decision);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.code, 'population_origin_owner_unavailable');
});
