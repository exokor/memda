'use strict';

// @test-inputs: ../lib/phone-access.js ../lib/phone-access-peer.js ../lib/hub-bridge-ops.js ../lib/api/hub-bridge-peer.js ../lib/api/phone-access.js

// The
// signed peer lane as a SECOND, separately sanctioned read/decide path for the phone-access
// orchestrator. The incident it answers: the phone landed on Box-a (a relay alias moved there), and
// the owner sitting at the hub or the Example Book had NOWHERE to approve code 123456, because every
// dashboard reached a pending queue over loopback only and Box-a's row was filtered to channel 'none'
// before any read — silently.
//
//   `phone_access.pending` over a signed peer call returns this machine's anchor-facts + its
//          own pending queue (temp-db fixture with one request).
//   `phone_access.decide` mutates the SAME row the local approve route does, and a SECOND call
//          is `already_decided`; a request that is gone / expired is `request_unknown` / `request_expired`.
//   An unsigned or unknown-member call is refused BEFORE dispatch (the existing signature path), and
//          both new op names are in the registry the peer route admits against.
//   The receiving side is REAL — lib/api/hub-bridge-peer.js `handlePeer` + lib/hub-bridge.js,
//          with a real Ed25519-signed frame — and BOTH ops run end to end with no injected peerCall:
//          a read that answers, a decision that lands in the temp db, and no per-session grant lookup
//          (the lead's correction). Also pins why the ops are machine-scoped + tier `none`:
//          under the declared `read`/`exec` the same call is `hub_grant_required`.
//   Tier `none` costs the owner nothing: a caller the owner set to `never` is refused
//          `peer_access_denied` by BOTH ops over the real route, BEFORE any read or store mutation,
//          and the refusal is the trust value (clearing it restores the read).
//   A row with a relay origin + member key is channel `peer`, its pending request appears in
//          plan.pendingRequests naming the holder, and the whole plan costs ONE peer call.
//   Approving / rejecting a peer holder calls `phone_access.decide` on it (peer holder ->
//          one call, with the peer row as targetRow, and its refusal codes mapped onto those statuses).
//   A member that cannot be read stays in plan.machines[] with pairingRead:'unreachable' +
//          pairingReadCode, logs exactly ONCE per (instanceId, code) change, and is never dropped.
//   The source assertion, extended: `callOverChannel` and the peer lane are the only two
//          network paths, now in TWO modules — lib/phone-access.js keeps `callOverChannel` and holds no
//          peer edge at all, lib/phone-access-peer.js holds the one `hub-bridge-peer` edge.
//
// Hermetic: no listen(), no port, no real network, no real hostname (example.sh). The peer lane is a
// fake `peerCall` in the plan/approve tests; the real-route test drives it with a real signature. The ops
// run against a cloned temp db.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const phoneAccess = require('../lib/phone-access');
const peer = require('../lib/phone-access-peer');
const hubBridge = require('../lib/hub-bridge');
const access = require('../lib/hub-bridge-access');
const { registerHostOps } = require('../lib/hub-bridge-ops');
const peerApi = require('../lib/api/hub-bridge-peer');
const store = require('../lib/mobile-auth-store');
const { signRequest, loadMemberIdentity, _resetForTests: resetIdentity } = require('../lib/peer-identity');
const { stripComments } = require('../../../tools/lib/lint-mask');
const { withClonedDb } = require('./helpers/temp-db');

const SELF = Object.freeze({ instanceId: 'ctm-hub-a', displayName: 'Hub' });
const PEER_ID = 'ctm-box-a';
const OTHER_PEER_ID = 'ctm-laptop-a';
const RELAY_ORIGIN = 'https://box-a.relay.example.test';
const SELF_URL = 'https://hub.r.example.sh';
const SELF_PORT = 3456;
const NOW = 1_760_000_000_000;
const MODULE_PATH = path.join(__dirname, '..', 'lib', 'phone-access.js');
const PEER_MODULE_PATH = path.join(__dirname, '..', 'lib', 'phone-access-peer.js');

// ---------------------------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------------------------

/**
 * A registry row for a machine that is NOT loopback-reachable: a copied hub forward (already dead)
 * plus the member key + relay origin the peer lane dials. `lib/hub-bridge-peer.js peerCandidates`
 * is deliberately NOT faked here: the row has to be accepted by the REAL one, which is the whole
 * point.
 */
function peerRow(overrides = {}) {
  return {
    instanceId: PEER_ID,
    displayName: 'Box-a',
    enabled: 1,
    transport: 'reach',
    url: 'http://box-a.localhost:3556',
    peer: { memberKey: 'fixture-member-key', relayOrigins: [RELAY_ORIGIN] },
    ...overrides,
  };
}

/**
 * The op lane's REAL plan row: `pendingOnSelf()` -> `_pendingFromRequests`'s OUTPUT —
 * camelCase, keyed `requestId`, decisions already filtered by the holder. The OLD fixture here emitted
 * snake_case `id`/`expires_at` (the loopback route's shape), which production never puts in this array
 * — the false premise that hid the bug. `isAnchor` is always false on the wire: the holder cannot know it.
 */
function pendingEntry(overrides = {}) {
  return {
    requestId: 'pair_box_a_1',
    code: '123456',
    label: 'Phone',
    createdAt: NOW - 1000,
    expiresAt: NOW + 600_000,
    instanceId: PEER_ID,
    machineName: 'Box-a',
    origin: 'https://phone.example.sh',
    deviceHint: 'iPhone',
    isAnchor: false,
    ...overrides,
  };
}

/** One `phone_access.pending` reply — facts AND queue, the one round trip the route shapes. */
function pendingReply(overrides = {}) {
  return {
    ok: true,
    result: {
      ok: true,
      instanceId: PEER_ID,
      name: 'Box-a',
      publicUrls: [RELAY_ORIGIN],
      pairable: true,
      pending: [pendingEntry()],
      ...overrides,
    },
  };
}

/**
 * The orchestrator's configured deps for one test: exactly the seams `lib/api/phone-access.js`
 * `_resolve()` supplies, with the peer lane faked.
 */
function fleetDeps({ machines = [], peerCall = null, logs = [], calls = [] } = {}) {
  const deps = {
    listMachines: () => ({ machines, hubNetworkSuspect: false }),
    selfIdentity: () => SELF,
    selfPort: () => SELF_PORT,
    publicUrls: () => [],
    coordinatorId: () => '',
    now: () => NOW,
    logger: { warn: (line) => logs.push(String(line)) },
    httpRequest: async (options) => {
      calls.push({ host: options.host, port: options.port, method: options.method, path: options.path });
      if (options.path === '/api/phone-access/anchor-facts') {
        // This machine is reachable but advertises no public url, so it cannot be the anchor.
        return { status: 200, json: { instanceId: SELF.instanceId, name: SELF.displayName, publicUrls: [], pairable: false } };
      }
      if (options.path === '/api/reach/grants') return { status: 200, json: { ok: true, grants: [], dialer: [] } };
      if (options.path === '/api/auth/pairing-requests') return { status: 200, json: { ok: true, requests: [] } };
      return { status: 404, json: null };
    },
  };
  if (typeof peerCall === 'function') deps.peerCall = peerCall;
  return deps;
}

/** The op lane's own deps: what `registerBridgeOps(hubBridge, deps)` forwards. */
function opDeps(overrides = {}) {
  return {
    selfIdentity: () => SELF,
    publicUrls: () => [SELF_URL],
    probeMemdaHealth: async () => ({ pairable: true }),
    now: () => Date.now(),
    logger: { warn: () => {} },
    ...overrides,
  };
}

/** One request in the store, the same call `lib/mobile-auth-api.js` makes. */
function seedRequest(db, overrides = {}) {
  return store.createPairingRequest(db, {
    origin: 'https://phone.example.sh',
    label: 'Phone',
    scopes: ['read', 'respond'],
    ...overrides,
  });
}

test.afterEach(() => {
  phoneAccess._resetForTests();
  hubBridge._resetForTests();
  peerApi._resetForTests();
  access._resetForTests();
});

// =============================================================================================
// The two bridge ops
// =============================================================================================

/** The live db handle as the op lane's `dbModule` seam — `_dbFrom()` calls `getDb()` on it. */
function dbModuleFor(db) {
  return { getDb: () => db };
}

test('phone_access.pending answers this machine\'s anchor-facts AND its own pending queue', async () => {
  await withClonedDb(async (db) => {
    const created = seedRequest(db);
    const deps = opDeps({ dbModule: dbModuleFor(db), store });

    const result = await phoneAccess.pendingOp({}, deps);

    assert.equal(result.ok, true, 'the op resolves ok');
    assert.equal(result.instanceId, SELF.instanceId, 'this MACHINE\'s own id (nothing is copied)');
    assert.equal(result.name, SELF.displayName);
    assert.deepEqual(result.publicUrls, [SELF_URL]);
    assert.equal(result.pairable, true);

    assert.equal(result.pending.length, 1, 'the machine\'s own one request');
    const entry = result.pending[0];
    assert.deepEqual(Object.keys(entry).sort(), [
      'code', 'createdAt', 'deviceHint', 'expiresAt', 'instanceId', 'isAnchor', 'label', 'machineName',
      'origin', 'requestId',
    ], 'the SAME public shape the loopback route and the plan use');
    assert.equal(entry.requestId, created.request.id);
    assert.equal(entry.code, created.request.code);
    assert.equal(entry.instanceId, SELF.instanceId);
    assert.equal(entry.machineName, SELF.displayName);
    assert.equal(entry.isAnchor, false, 'the holder does not decide where the phone enters');

    // A resolved row is never offered again.
    store.approvePairingRequest(db, created.request.id, { decisionBy: 'test' });
    assert.deepEqual((await phoneAccess.pendingOp({}, deps)).pending, []);
  });
});

test('pendingOp refuses a non-frame argument by name (the lane\'s refusal convention)', async () => {
  await withClonedDb(async (db) => {
    const deps = opDeps({ dbModule: dbModuleFor(db), store });
    for (const args of [[], 'x', 7]) {
      await assert.rejects(() => phoneAccess.pendingOp(args, deps), (error) => {
        assert.equal(error.code, 'invalid_request');
        return true;
      });
    }
    assert.equal((await phoneAccess.pendingOp(undefined, deps)).ok, true, 'the empty frame is the normal call');
  });
});

test('phone_access.decide mutates the SAME row the local approve route does; a second call is already_decided', async () => {
  await withClonedDb(async (db) => {
    const created = seedRequest(db);
    const deps = opDeps({ dbModule: dbModuleFor(db), store });

    const first = await phoneAccess.decideOp(
      { requestId: created.request.id, decision: 'approve', scopes: ['read', 'respond'] }, deps,
    );
    assert.equal(first.ok, true);
    assert.equal(first.decision, 'approve');
    assert.equal(first.requestId, created.request.id);

    // The store mutation, read back: the same fields `POST /api/auth/pairing-requests/:id/approve`
    // writes through lib/mobile-auth-api.js.
    const row = store.listPairingRequests(db, { includeResolved: true, limit: 10 })
      .find((candidate) => candidate.id === created.request.id);
    assert.ok(row, 'the row is the one the phone created');
    assert.ok(row.approved_at != null, 'approved exactly as the local route leaves it');
    assert.equal(row.rejected_at, null);
    assert.deepEqual(row.scopes, ['read', 'respond'], 'the caller\'s scopes are applied');
    assert.equal(row.decision_by, `phone-access:${SELF.instanceId}`, 'the decision names where it was taken');
    assert.equal(row.status, 'approved');

    // A second call is the code the store itself cannot express (approve is idempotent there).
    await assert.rejects(
      () => phoneAccess.decideOp({ requestId: created.request.id, decision: 'approve' }, deps),
      (error) => {
        assert.equal(error.code, 'already_decided');
        return true;
      },
    );

    // ...and a request this machine does not hold is `request_unknown`, never a 500.
    await assert.rejects(
      () => phoneAccess.decideOp({ requestId: 'pair_nope', decision: 'reject' }, deps),
      (error) => {
        assert.equal(error.code, 'request_unknown');
        return true;
      },
    );

    // Reject, on its own request, is the same mutation with the same attribution.
    const second = seedRequest(db, { origin: 'https://phone2.example.sh', label: 'Phone 2' });
    const rejected = await phoneAccess.decideOp({ requestId: second.request.id, decision: 'reject' }, deps);
    assert.equal(rejected.ok, true);
    const rejectedRow = store.listPairingRequests(db, { includeResolved: true, limit: 10 })
      .find((candidate) => candidate.id === second.request.id);
    assert.ok(rejectedRow.rejected_at != null);
    assert.equal(rejectedRow.status, 'rejected');
  });
});

test('an expired request is request_expired, and malformed args are invalid_request', async () => {
  await withClonedDb(async (db) => {
    const created = seedRequest(db, { ttlMs: 1000, origin: 'https://phone3.example.sh' });
    const later = Date.now() + 60_000;
    const deps = opDeps({ dbModule: dbModuleFor(db), store, now: () => later });

    await assert.rejects(
      () => phoneAccess.decideOp({ requestId: created.request.id, decision: 'approve' }, deps),
      (error) => {
        assert.equal(error.code, 'request_expired');
        return true;
      },
    );

    for (const args of [
      { decision: 'approve' },
      { requestId: 'x', decision: 'maybe' },
      { requestId: 'x'.repeat(200), decision: 'approve' },
      [],
    ]) {
      await assert.rejects(() => phoneAccess.decideOp(args, deps), (error) => {
        assert.equal(error.code, 'invalid_request', `${JSON.stringify(args)} is a malformed call`);
        return true;
      });
    }
  });
});

test('no admission, a stale secret, an unsigned frame and an unknown member are all refused BEFORE dispatch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-phone-access-peer-'));
  const POOL_TOKEN = 'ctmpool1_pool.secret';
  const CALLER = 'caller-instance';
  const saved = process.env.CTM_HUB_BRIDGE;
  try {
    process.env.CTM_HUB_BRIDGE = '1';
    const callerIdentity = loadMemberIdentity({ dataDir: tmpDir });
    assert.ok(callerIdentity && callerIdentity.memberKey, 'fixture: the caller has a member key');

    // The REAL registry: registerBridgeOps (called by server/init/13.js) puts the two ops on the peer lane's `known` list.
    hubBridge._resetForTests();
    hubBridge.configure({ selfIdentity: () => SELF, getMirrorSessionMachine: () => null, audit: () => {} });
    registerHostOps(hubBridge, {});
    phoneAccess.registerBridgeOps(hubBridge, {});
    const known = hubBridge.listOps();
    assert.ok(known.includes('phone_access.pending'), 'the pending op is registered');
    assert.ok(known.includes('phone_access.decide'), 'the decide op is registered');
    const ops = new Map();
    const recordingBridge = {
      BRIDGE_VERSION: hubBridge.BRIDGE_VERSION,
      ARGS_MAX_BYTES: hubBridge.ARGS_MAX_BYTES,
      listOps: () => known,
      registerOp: (name, def) => ops.set(name, def),
      handleRequest: async (link, frame, reply) => {
        ops.set(`dispatched:${frame.op}`, true);
        reply({ type: 'hub-bridge-response', v: 1, rid: frame.rid, ok: true, result: { ok: true } });
      },
    };
    const dispatched = () => [...ops.keys()].filter((key) => key.startsWith('dispatched:'));
    const rows = [{ instanceId: CALLER, displayName: 'Caller Box', enabled: 1, peer: { memberKey: callerIdentity.memberKey, relayOrigins: [] } }];
    peerApi._resetForTests();
    peerApi.configure({
      pool: { isMember: (id) => String(id) === CALLER, isCurrent: (token) => token === POOL_TOKEN },
      rows,
      selfInstanceId: SELF.instanceId,
      peerDirectEnabled: () => true,
      bridge: recordingBridge,
    });

    const frameText = (op) => JSON.stringify({
      v: 1, rid: `rid-${op}`, target: SELF.instanceId, callerSessionId: 'owner-session-1', op, args: {},
    });
    const call = async ({ bodyText, headers = {}, authenticated = true }) => {
      const raw = Buffer.from(String(bodyText), 'utf8');
      const req = Readable.from([raw]);
      req.method = 'POST';
      req.url = peerApi.PEER_PATH;
      req.headers = { authorization: `Bearer ${POOL_TOKEN}`, ...headers };
      req.ctmAuth = authenticated
        ? { authenticated: true, source: 'machine-pool', scopes: new Set(['sync', 'peer-control']) }
        : { authenticated: false, source: 'machine-pool-invalid', scopes: new Set() };
      const res = { status: 0, raw: '', writeHead(status) { this.status = status; }, end(body) { this.raw = String(body || ''); }, json() { return this.raw ? JSON.parse(this.raw) : null; } };
      await peerApi.handlePeer(req, res);
      return res;
    };
    const signed = (text, keyid = CALLER) => signRequest(
      { method: 'POST', path: peerApi.PEER_PATH, body: text, keyid }, { dataDir: tmpDir },
    );

    // (1) no authenticated peer-control principal at all.
    const admitted = await call({ bodyText: frameText('phone_access.pending'), headers: signed(frameText('phone_access.pending')), authenticated: false });
    assert.equal(admitted.status, 403);
    assert.equal(admitted.json().code, 'peer_secret_stale');

    // (2) a pool secret this machine is not currently rotating on.
    const stale = await call({ bodyText: frameText('phone_access.pending'), headers: { authorization: 'Bearer ctmpool1_stale.secret', ...signed(frameText('phone_access.pending')) } });
    assert.equal(stale.status, 403);
    assert.equal(stale.json().code, 'peer_secret_stale');

    // (3) an UNSIGNED frame from an admitted caller.
    const unsigned = await call({ bodyText: frameText('phone_access.pending') });
    assert.equal(unsigned.status, 401, 'the signature is checked before anything else');
    assert.equal(unsigned.json().error, 'unauthorized');

    // (4) a signed frame whose keyid is not a current pool member.
    const unknownText = frameText('phone_access.pending');
    const unknown = await call({ bodyText: unknownText, headers: signed(unknownText, 'not-a-member') });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.json().code, 'peer_sig_unknown_key');

    assert.deepEqual(dispatched(), [], 'nothing reached the dispatcher on any refusal path');

    // (5) ...and a properly signed call for either NEW op is admitted and dispatched.
    for (const op of ['phone_access.pending', 'phone_access.decide']) {
      const text = frameText(op);
      const res = await call({ bodyText: text, headers: signed(text) });
      assert.equal(res.status, 200, `${op} is dispatched, not refused`);
    }
    assert.deepEqual(dispatched(), ['dispatched:phone_access.pending', 'dispatched:phone_access.decide']);

    // (6) an op that is NOT registered is still refused on the same list.
    const bogus = frameText('phone_access.nope');
    const refused = await call({ bodyText: bogus, headers: signed(bogus) });
    assert.equal(refused.json().error.code, 'op_unknown');
    assert.equal(dispatched().length, 2, 'an unknown op is refused by the registry, before dispatch');
  } finally {
    if (saved === undefined) delete process.env.CTM_HUB_BRIDGE;
    else process.env.CTM_HUB_BRIDGE = saved;
    resetIdentity();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =============================================================================================
// The plan reads every member over the peer lane
// =============================================================================================

test('a reach row with a relay origin + member key is channel peer, and its request lands in the plan', async () => {
  const calls = [];
  const logs = [];
  const dialled = [];
  const row = peerRow();
  phoneAccess.configure(fleetDeps({
    machines: [row],
    logs,
    calls,
    peerCall: async (request) => {
      dialled.push(request);
      return request.op === 'phone_access.pending' ? pendingReply() : { ok: true, result: { ok: true } };
    },
  }));

  // The classifier goes through the REAL peerCandidates (only ./hub-bridge-peer is not faked here).
  assert.equal(phoneAccess.channelFor(row, SELF.instanceId), 'peer', 'a relay origin + member key is the peer lane');

  const plan = await phoneAccess.buildPlan();
  const entry = plan.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.ok(entry, 'the peer machine is LISTED, never filtered out of the plan');
  assert.equal(entry.channel, 'peer');
  assert.equal(entry.pairingRead, 'ok');
  assert.equal(entry.pairingReadCode, undefined);

  assert.equal(plan.pendingRequests.length, 1, 'the holder\'s queue is in the plan');
  const pending = plan.pendingRequests[0];
  assert.equal(pending.requestId, 'pair_box_a_1');
  assert.equal(pending.code, '123456', 'the code the owner reads off the phone');
  assert.equal(pending.instanceId, PEER_ID, 'the plan names the HOLDER');
  assert.equal(pending.machineName, 'Box-a', 'by its own name, as it advertises it');
  assert.equal(pending.isAnchor, true, 'a peer-lane coordinator can be the anchor');
  assert.deepEqual(plan.anchor.publicUrls, [RELAY_ORIGIN]);
  assert.equal(plan.anchor.channel, 'peer');

  // ONE peer round trip per machine per plan — the anchor search and the queue read share it.
  const peerCalls = dialled.filter((request) => request.op === 'phone_access.pending');
  assert.equal(peerCalls.length, 1, 'exactly one phone_access.pending call for the whole plan');
  assert.equal(peerCalls[0].deadlineMs, 8000, 'the 8 s budget');
  assert.equal(peerCalls[0].targetRow, row, 'the RAW registry row rides along — peerCall dials what it advertises');
  assert.equal(logs.length, 0, 'a readable machine logs nothing');

  // The peer row is never dialled over loopback: every http call stays on 127.0.0.1.
  for (const call of calls) assert.equal(call.host, '127.0.0.1');
});

test('a non-loopback row url with a member key is also the peer lane', () => {
  const row = peerRow({ url: 'http://192.0.2.50:3556', transport: '' });
  assert.equal(phoneAccess.channelFor(row, SELF.instanceId), 'peer');
  // No member key: no peer lane, and no loopback channel either.
  assert.equal(phoneAccess.channelFor(peerRow({ peer: {} }), SELF.instanceId), 'none');
  // A loopback forward is still the forward channel, never the peer lane.
  assert.equal(phoneAccess.channelFor({ instanceId: 'x', url: 'http://x.localhost:3556' }, SELF.instanceId), 'forward');
  // ...unless the row is the reach overlay shape, which is not this process's forward.
  assert.equal(phoneAccess.channelFor({ instanceId: 'x', url: 'http://x.localhost:3556', transport: 'reach' }, SELF.instanceId), 'none');
});

test('approving and rejecting a peer holder call phone_access.decide on it', async () => {
  const dialled = [];
  phoneAccess.configure(fleetDeps({
    machines: [peerRow()],
    peerCall: async (request) => {
      dialled.push(request);
      if (request.op === 'phone_access.pending') return pendingReply();
      return { ok: true, result: { ok: true, decision: request.args.decision, requestId: request.args.requestId } };
    },
  }));

  const approved = await phoneAccess.approve({ requestId: 'pair_box_a_1', instanceId: PEER_ID, include: [], scope: 'drive' });
  assert.equal(approved.ok, true);
  assert.equal(approved.status, 200);

  const decides = dialled.filter((request) => request.op === 'phone_access.decide');
  assert.equal(decides.length, 1, 'exactly one decision call');
  assert.equal(decides[0].targetRow.instanceId, PEER_ID);
  assert.equal(decides[0].deadlineMs, 8000);
  assert.deepEqual(decides[0].args, { requestId: 'pair_box_a_1', decision: 'approve', scopes: ['read', 'respond'] });

  const rejected = await phoneAccess.reject({ requestId: 'pair_box_a_1', instanceId: PEER_ID });
  assert.equal(rejected.ok, true);
  assert.deepEqual(dialled.filter((request) => request.op === 'phone_access.decide')[1].args,
    { requestId: 'pair_box_a_1', decision: 'reject' });
});

test('a peer holder\'s refusal codes map onto the declared statuses', async () => {
  const refusal = (code) => async (request) => (
    request.op === 'phone_access.pending' ? pendingReply() : { ok: false, error: { code, message: 'refused' } }
  );
  const cases = [
    ['request_unknown', 404],
    ['request_expired', 409],
    ['already_decided', 409],
    ['machine_unreachable', 502],
  ];
  for (const [code, status] of cases) {
    phoneAccess.configure(fleetDeps({ machines: [peerRow()], peerCall: refusal(code) }));
    const outcome = await phoneAccess.approve({ requestId: 'pair_box_a_1', instanceId: PEER_ID, include: [], scope: 'read' });
    assert.equal(outcome.ok, false, `${code} is a refusal`);
    assert.equal(outcome.status, status, `${code} answers ${status}`);
    assert.equal(outcome.code, code);
  }
});

test('an unreadable member is LISTED with pairingRead unreachable, and logs once per change', async () => {
  const logs = [];
  let reachable = false;
  const noneRow = { instanceId: 'ctm-lan-1', displayName: 'Lan Box', url: 'http://192.0.2.50:3556' };
  phoneAccess.configure(fleetDeps({
    machines: [peerRow(), noneRow],
    logs,
    peerCall: async (request) => (
      request.op === 'phone_access.pending' && !reachable
        ? { ok: false, error: { code: 'peer_unreachable', message: 'dial failed' } }
        : pendingReply()
    ),
  }));

  const first = await phoneAccess.buildPlan();
  const peerEntry = first.machines.find((machine) => machine.instanceId === PEER_ID);
  const lanEntry = first.machines.find((machine) => machine.instanceId === 'ctm-lan-1');
  assert.ok(peerEntry && lanEntry, 'both machines are in the plan, neither is silently dropped');
  assert.equal(peerEntry.pairingRead, 'unreachable');
  assert.equal(peerEntry.pairingReadCode, 'peer_unreachable');
  assert.equal(lanEntry.channel, 'none');
  assert.equal(lanEntry.pairingRead, 'unreachable');
  assert.equal(lanEntry.pairingReadCode, 'no_admin_channel');
  assert.equal(logs.length, 1, 'exactly ONE warning, for the read that was attempted and failed');
  assert.match(logs[0], /^\[phone-access] ctm-box-a pairing read over peer: peer_unreachable$/);

  // The same failure on the next tick is silent (the plan polls); a machine that starts answering
  // clears its entry, and a later regression is reported again — one line per (instanceId, code) CHANGE.
  await phoneAccess.buildPlan();
  assert.equal(logs.length, 1, 'the same code is not re-logged on every poll');
  reachable = true;
  const recovered = await phoneAccess.buildPlan();
  assert.equal(logs.length, 1, 'a machine that answers logs nothing');
  assert.equal(recovered.machines.find((machine) => machine.instanceId === PEER_ID).pairingRead, 'ok');
  reachable = false;
  const regressed = await phoneAccess.buildPlan();
  assert.equal(logs.length, 2, 'a regression after a success is reported again');
  assert.equal(regressed.machines.find((machine) => machine.instanceId === PEER_ID).pairingRead, 'unreachable');
});

test('the hub stamps isAnchor — true for the anchor machine\'s reply, false for a non-anchor\'s', async () => {
  const replyFor = (id) => ({
    ok: true,
    result: {
      ok: true,
      instanceId: id,
      name: id === PEER_ID ? 'Box-a' : 'Laptop-a',
      publicUrls: [RELAY_ORIGIN],
      pairable: true,
      pending: [pendingEntry({
        requestId: id === PEER_ID ? 'pair_box_a_1' : 'pair_box_b_1',
        instanceId: id,
        machineName: id === PEER_ID ? 'Box-a' : 'Laptop-a',
      })],
    },
  });
  phoneAccess.configure(fleetDeps({
    machines: [peerRow(), peerRow({ instanceId: OTHER_PEER_ID, displayName: 'Laptop-a' })],
    peerCall: async (request) => (
      request.op === 'phone_access.pending' ? replyFor(request.targetRow.instanceId) : { ok: true, result: { ok: true } }
    ),
  }));

  const plan = await phoneAccess.buildPlan();
  // `_machines()` order is [self, Box-a, Laptop-a]; with no coordinator the first pairable (Box-a) is anchor.
  const boxA = plan.pendingRequests.find((row) => row.requestId === 'pair_box_a_1');
  const laptopA = plan.pendingRequests.find((row) => row.requestId === 'pair_box_b_1');
  assert.ok(boxA && laptopA, 'both machines\' queues are in the plan');
  assert.equal(boxA.instanceId, PEER_ID, 'the row is attributed to the holder that answered');
  assert.equal(boxA.isAnchor, true, 'the ANCHOR machine\'s row reads isAnchor: true');
  assert.equal(laptopA.isAnchor, false, 'a non-anchor machine\'s row reads isAnchor: false');
});

test('a malformed peer row yields pairingRead malformed + field, warns once, and keeps the good rows', async () => {
  const logs = [];
  phoneAccess.configure(fleetDeps({
    machines: [peerRow()],
    logs,
    peerCall: async (request) => (request.op === 'phone_access.pending'
      ? pendingReply({ pending: [pendingEntry(), { code: '123457', label: 'No id' }, pendingEntry({ requestId: 'pair_box_a_2' })] })
      : { ok: true, result: { ok: true } }),
  }));

  const plan = await phoneAccess.buildPlan();
  const entry = plan.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(entry.pairingRead, 'malformed', 'the shape drift is a REPORTED state, never a silent empty queue');
  assert.equal(entry.pairingReadField, 'requestId', 'the offending field is named');
  assert.equal(plan.pendingRequests.length, 2, 'the well-formed rows still merge (a bad row never stops the good ones)');
  assert.equal(logs.length, 1, 'exactly ONE warning for the read');
  assert.equal(logs[0], `[phone-access] ${PEER_ID} pairing read is malformed: requestId missing or not a valid value`);

  // Once per (instanceId, field) — a poll does not re-log the same drift.
  await phoneAccess.buildPlan();
  assert.equal(logs.length, 1, 'the same malformed field is not re-logged on every poll');
});

test('pairingRead is never ok for a machine whose rows were all rejected', async () => {
  phoneAccess.configure(fleetDeps({
    machines: [peerRow()],
    peerCall: async (request) => (request.op === 'phone_access.pending'
      ? pendingReply({ pending: [{ code: 'a' }, { label: 'b' }] })
      : { ok: true, result: { ok: true } }),
  }));

  const plan = await phoneAccess.buildPlan();
  const entry = plan.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.notEqual(entry.pairingRead, 'ok', 'ok must never be reported for a read whose rows were all rejected');
  assert.equal(entry.pairingRead, 'malformed');
  assert.equal(entry.pairingReadField, 'requestId');
  assert.equal(plan.pendingRequests.length, 0, 'every row was rejected, so the queue is genuinely empty');
});

test('a machine that answers ok with no public url reports a reason in machines[]', async () => {
  phoneAccess.configure(fleetDeps({
    machines: [peerRow()],
    peerCall: async (request) => (request.op === 'phone_access.pending'
      ? pendingReply({ publicUrls: [] })
      : { ok: true, result: { ok: true } }),
  }));

  const plan = await phoneAccess.buildPlan();
  const entry = plan.machines.find((machine) => machine.instanceId === PEER_ID);
  assert.equal(entry.pairingRead, 'ok', 'the read itself succeeded');
  assert.equal(entry.pairingReadCode, 'no_public_url', 'the machine contributes nothing and the plan says WHY');
  assert.equal(plan.pendingRequests.length, 0, 'no public url means no phone can land there, so its queue is not offered');
});

test('dropped peer rows are counted by reason', () => {
  const result = peer.mergePendingRows([
    pendingEntry(),
    { code: 'no-id' },
    pendingEntry({ requestId: 'pair_bad_expiry', expiresAt: 'not-a-number' }),
    pendingEntry({ requestId: 'pair_expired', expiresAt: NOW - 1 }),
  ], { instanceId: PEER_ID, anchorId: PEER_ID, machineName: 'Box-a', nowMs: NOW, warn: () => {} });

  assert.equal(result.rows.length, 1, 'only the one well-formed, unexpired row survives');
  assert.equal(result.rows[0].requestId, 'pair_box_a_1');
  assert.equal(result.rows[0].isAnchor, true, 'the hub, which knows the anchor, stamps it');
  assert.deepEqual(result.dropped, { no_request_id: 1, malformed_expiry: 1, expired: 1 }, 'every drop is counted by reason');
  assert.equal(result.malformedField, 'requestId');
});

test('a real pendingOp() reply flows into the hub merge path (producer/consumer contract)', async () => {
  await withClonedDb(async (db) => {
    const created = seedRequest(db);
    const op = await phoneAccess.pendingOp({}, opDeps({ dbModule: dbModuleFor(db), store }));
    assert.equal(op.pending.length, 1, 'the holder has one real plan row to carry');
    // Feed the op's REAL output — never a hand-built fixture — through the peer lane into buildPlan.
    const wireRows = op.pending.map((row) => ({ ...row }));
    phoneAccess.configure(fleetDeps({
      machines: [peerRow()],
      peerCall: async (request) => (request.op === 'phone_access.pending'
        ? { ok: true, result: { ok: true, instanceId: PEER_ID, name: 'Box-a', publicUrls: [RELAY_ORIGIN], pairable: true, pending: wireRows } }
        : { ok: true, result: { ok: true } }),
    }));

    const plan = await phoneAccess.buildPlan();
    assert.equal(plan.pendingRequests.length, 1, 'the holder\'s real row survives the hub merge');
    assert.equal(plan.pendingRequests[0].requestId, created.request.id, 'the id the phone created is the id the plan shows');
    assert.equal(plan.pendingRequests[0].code, created.request.code, 'the display-only code rode through');
    assert.equal(plan.pendingRequests[0].instanceId, op.pending[0].instanceId, 'the holder\'s own attribution is preserved');
    assert.equal(plan.pendingRequests[0].isAnchor, true, 'the hub stamps the anchor the holder could not know');
  });
});

// =============================================================================================
// The source assertion, now across TWO modules (the canonical single-module copy
// lives in tests/phone-access-channels.test.js; this one adds the peer lane to it)
// =============================================================================================

test('callOverChannel and the peer lane are the only two network paths, split across the two modules', () => {
  const source = stripComments(fs.readFileSync(MODULE_PATH, 'utf8'));
  const peerSource = stripComments(fs.readFileSync(PEER_MODULE_PATH, 'utf8'));

  // The loopback tripwire, unchanged: the transports live inside callOverChannel and nowhere else.
  const start = source.indexOf('function callOverChannel(');
  assert.ok(start > 0, 'callOverChannel is still a named top-level function (the extractor depends on it)');
  const rest = source.slice(start);
  const end = rest.search(/\n\}\n/);
  assert.ok(end > 0, 'callOverChannel has an unambiguous end (a column-0 closing brace)');
  const inside = rest.slice(0, end);
  const outside = source.slice(0, start) + rest.slice(end);
  // Built from parts on purpose: the literal spellings in this FILE would read as real transport
  // calls to tools/classify-test-tier.js.
  const primitives = ['fetch', 'http.request', 'https.request', 'net.connect'].map((name) => `${name}(`);
  assert.ok(inside.includes(primitives[1]), 'callOverChannel is where the loopback request lives');
  for (const primitive of primitives) {
    assert.equal(outside.includes(primitive), false, `${primitive} appears outside callOverChannel`);
    assert.equal(peerSource.includes(primitive), false, `${primitive} appears in the peer module — it dials through peerCall only`);
  }

  // lib/phone-access.js holds NO peer-lane edge at all any more: the peer lane is a real seam, and
  // the orchestrator reaches it only through lib/phone-access-peer.js.
  const orchestratorRequires = source.match(/require\(['"]\.\/hub-bridge-peer['"]\)/g) || [];
  assert.equal(orchestratorRequires.length, 0, 'the orchestrator never requires hub-bridge-peer directly');
  assert.equal(source.includes('_defaultHttpRequest'), false, 'no second transport helper was re-introduced');

  // ...and the peer module has exactly ONE edge into it — the module itself, never a transport.
  const peerRequires = peerSource.match(/require\(['"]\.\/hub-bridge-peer['"]\)/g) || [];
  assert.equal(peerRequires.length, 1, 'lib/phone-access-peer.js is the one file that requires hub-bridge-peer');
  assert.equal(peerSource.includes('peerFetch('), false, 'the peer module never calls the peer transport itself');
  // The two calls, by name, are what that one edge is used for.
  assert.ok(peerSource.includes('peerCandidates(row)'), 'the reachability test is the real peerCandidates');
  assert.ok(peerSource.includes('peerCall(request)'), 'the dial is the real peerCall');
});

// =============================================================================================
// The RECEIVING side is real: lib/api/hub-bridge-peer.js handlePeer + lib/hub-bridge.js,
// with a real Ed25519-signed frame and NO injected peerCall. This closes the earlier concern (a
// peer-lane read/decide must succeed against a real peer); and it closes the widening tier `none`
// would otherwise open (the owner's `never` must still veto).
// =============================================================================================

/**
 * The RECEIVING side of the peer lane, entirely real: lib/api/hub-bridge-peer.js `handlePeer` + the
 * real lib/hub-bridge.js dispatcher + the real phone-access ops on the cloned temp db. Only the pool,
 * the registry rows and this machine's id are injected — the caller's side is never faked here.
 */
function startPeerRoute({ db, tmpDir, caller = 'caller-instance', poolToken = 'ctmpool1_pool.secret' }) {
  const callerIdentity = loadMemberIdentity({ dataDir: tmpDir });
  assert.ok(callerIdentity && callerIdentity.memberKey, 'fixture: the caller has a member key');
  const decisions = [];
  access.configure({ dataDir: tmpDir });
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => SELF,
    getMirrorSessionMachine: () => null,
    audit: () => {},
    decide: (request) => { decisions.push(request); return access.decide(request); },
  });
  phoneAccess.registerBridgeOps(hubBridge, opDeps({ dbModule: dbModuleFor(db), store }));
  const rows = [{ instanceId: caller, displayName: 'Caller Box', enabled: 1, peer: { memberKey: callerIdentity.memberKey, relayOrigins: [] } }];
  peerApi._resetForTests();
  peerApi.configure({
    pool: { isMember: (id) => String(id) === caller, isCurrent: (token) => token === poolToken },
    rows,
    selfInstanceId: SELF.instanceId,
    peerDirectEnabled: () => true,
    // The REAL dispatcher — the lane's whole point is that it reuses lib/hub-bridge.js.
    bridge: hubBridge,
  });
  // The callerSessionId is a CALLER's own, built by the module the orchestrator actually uses.
  const call = async (op, args = {}) => {
    const body = JSON.stringify({
      v: 1, rid: `rid-${op}`, target: SELF.instanceId, callerSessionId: peer.sessionIdFor(caller), op, args,
    });
    const headers = signRequest({ method: 'POST', path: peerApi.PEER_PATH, body, keyid: caller }, { dataDir: tmpDir });
    const req = Readable.from([Buffer.from(body, 'utf8')]);
    req.method = 'POST';
    req.url = peerApi.PEER_PATH;
    req.headers = { authorization: `Bearer ${poolToken}`, ...headers };
    req.ctmAuth = { authenticated: true, source: 'machine-pool', scopes: new Set(['sync', 'peer-control']) };
    const res = { status: 0, raw: '', writeHead(status) { this.status = status; }, end(body2) { this.raw = String(body2 || ''); }, json() { return this.raw ? JSON.parse(this.raw) : null; } };
    await peerApi.handlePeer(req, res);
    return res;
  };
  return { call, decisions, caller, callerIdentity };
}

/** The env/identity/tmp-dir lifecycle both route tests share. */
async function withPeerRoute(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-phone-access-peer-route-'));
  const saved = process.env.CTM_HUB_BRIDGE;
  try {
    process.env.CTM_HUB_BRIDGE = '1';
    return await fn(tmpDir);
  } finally {
    if (saved === undefined) delete process.env.CTM_HUB_BRIDGE;
    else process.env.CTM_HUB_BRIDGE = saved;
    resetIdentity();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('registerBridgeOps admits both ops machine-scoped and ungated (tier none)', () => {
  const ops = new Map();
  phoneAccess.registerBridgeOps({ registerOp: (name, def) => ops.set(name, def) }, opDeps());
  for (const name of ['phone_access.pending', 'phone_access.decide']) {
    const def = ops.get(name);
    assert.ok(def, `${name} is registered`);
    // tier `none`: the per-(machine, callerSession) grant lookup cannot answer for a machine-originated
    // call, so it must not run (see the header of the registration in lib/phone-access.js).
    assert.equal(def.tier, 'none', `${name} is not gated on a per-session grant`);
    // machineScoped: the link's SIGNATURE-verified machine is the whole identity, so no caller session
    // is required and no mirror of one is consulted.
    assert.equal(def.machineScoped, true, `${name} takes its identity from the link`);
    assert.equal(typeof def.run, 'function');
  }
});

test('the REAL peer route runs phone_access.pending and phone_access.decide end to end', async () => {
  await withClonedDb(async (db) => {
    await withPeerRoute(async (tmpDir) => {
      const created = seedRequest(db);
      const route = startPeerRoute({ db, tmpDir });
      const { call, decisions, caller } = route;

      // (1) THE READ — the holder's own facts and its own queue, over the signed lane.
      const pendingRes = await call('phone_access.pending');
      assert.equal(pendingRes.status, 200, JSON.stringify(pendingRes.json()));
      const pending = pendingRes.json();
      assert.equal(pending.ok, true, 'the read is a success frame, not a refusal');
      assert.equal(pending.result.ok, true);
      assert.equal(pending.result.instanceId, SELF.instanceId, 'the CALLEE answers about itself');
      assert.equal(pending.result.name, SELF.displayName);
      assert.deepEqual(pending.result.publicUrls, [SELF_URL]);
      assert.equal(pending.result.pairable, true);
      assert.equal(pending.result.pending.length, 1, "the callee's own queue");
      assert.equal(pending.result.pending[0].requestId, created.request.id);

      // Admission consults the access decider EXACTLY ONCE, in its IDENTITY-ONLY form: the op is
      // admitted on the signature plus the link's authenticated machine id, and the consultation
      // STOPS before the per-session grant table (that form is what keeps the owner's `never`).
      assert.equal(decisions.length, 1, 'one identity-only consultation for the read');
      assert.equal(decisions[0].identityOnly, true, 'identity only: no grant lookup, no pending row');
      assert.equal(decisions[0].tier, 'read');
      assert.equal(decisions[0].machineId, caller);
      assert.equal(decisions[0].op, 'phone_access.pending');

      // (2) THE DECISION — the same store mutation the local approve route performs, taken AT the holder.
      const decideRes = await call('phone_access.decide', { requestId: created.request.id, decision: 'approve', scopes: ['read', 'respond'] });
      assert.equal(decideRes.status, 200, JSON.stringify(decideRes.json()));
      const decided = decideRes.json();
      assert.equal(decided.ok, true, 'the decision is a success frame');
      assert.equal(decided.result.decision, 'approve');
      assert.equal(decided.result.requestId, created.request.id);
      assert.deepEqual(decideRes.json().result.results, [{ instanceId: SELF.instanceId, step: 'approve', ok: true }]);
      assert.equal(decisions.length, 2, 'the decision consulted the decider once, identity-only, too');
      assert.equal(decisions[1].identityOnly, true);
      assert.equal(decisions[1].op, 'phone_access.decide');

      const row = store.listPairingRequests(db, { includeResolved: true, limit: 10 })
        .find((candidate) => candidate.id === created.request.id);
      assert.ok(row && row.approved_at != null, 'the row the phone created is approved');
      assert.equal(row.decision_by, `phone-access:${SELF.instanceId}`, 'attributed to the machine that took it');

      // (3) A SECOND decision is the route's own code, over the real lane.
      const again = await call('phone_access.decide', { requestId: created.request.id, decision: 'approve' });
      assert.equal(again.status, 200);
      assert.equal(again.json().ok, false);
      assert.equal(again.json().error.code, 'already_decided');

      // (4) WHY tier `none` and not the declared `read` / `exec`: under either of those the same call
      // would have been answered by the access decider this fixture already wired — with the shipped
      // trust default (`ask`) it demands a per-session approval that no owner surface can give for a
      // machine-originated one-shot.
      assert.equal(access.trustFor(caller), 'ask', 'the fixture data dir has the SHIPPED default trust');
      for (const tier of ['read', 'exec']) {
        const verdict = access.decide({ machineId: caller, callerSessionId: peer.sessionIdFor(caller), tier, op: 'phone_access.decide', args: {} });
        assert.equal(verdict.allow, false, `tier ${tier} is not silently allowed`);
        assert.equal(verdict.code, 'hub_grant_required', `tier ${tier} would demand a per-session approval`);
      }
    });
  });
});

test('a caller the owner set to `never` is refused by BOTH ops over the real route, before any read or mutation', async () => {
  await withClonedDb(async (db) => {
    await withPeerRoute(async (tmpDir) => {
      const created = seedRequest(db);
      const { call, caller } = startPeerRoute({ db, tmpDir });

      // The fixture is honest: with the SHIPPED default trust the very same calls succeed.
      assert.equal(access.trustFor(caller), 'ask', 'the fixture data dir starts on the shipped default');
      assert.equal((await call('phone_access.pending')).json().ok, true, 'a normal caller reads');

      // The owner sets that machine to `never` — the same value the tiered ops honour.
      await access.writeTrust({ machines: { [caller]: 'never' } });
      assert.equal(access.trustFor(caller), 'never');

      // (1) THE READ is refused — and leaks NOTHING (no facts, no queue).
      const refusedRead = await call('phone_access.pending');
      assert.equal(refusedRead.status, 200);
      const readBody = refusedRead.json();
      assert.equal(readBody.ok, false, 'the read is refused, not answered');
      assert.equal(readBody.error.code, 'peer_access_denied');
      assert.equal(readBody.result, undefined, 'no facts and no queue ride a refusal');

      // (2) THE DECISION is refused too — and NOTHING was mutated.
      const refusedDecide = await call('phone_access.decide', { requestId: created.request.id, decision: 'approve' });
      assert.equal(refusedDecide.status, 200);
      assert.equal(refusedDecide.json().ok, false);
      assert.equal(refusedDecide.json().error.code, 'peer_access_denied');

      const row = store.listPairingRequests(db, { includeResolved: true, limit: 10 })
        .find((candidate) => candidate.id === created.request.id);
      assert.ok(row, 'the phone\'s request is untouched, not deleted');
      assert.equal(row.approved_at || null, null, 'the veto ran BEFORE the store mutation');
      assert.equal(row.rejected_at || null, null);
      assert.equal(row.decision_by || null, null, 'nothing is attributed to a refused caller');

      // (3) It is the POLICY, not a broken lane: clear the row and the same read answers again.
      await access.writeTrust({ machines: { [caller]: null } });
      assert.equal(access.trustFor(caller), 'ask');
      assert.equal((await call('phone_access.pending')).json().ok, true, 'the veto was the trust value');
    });
  });
});
