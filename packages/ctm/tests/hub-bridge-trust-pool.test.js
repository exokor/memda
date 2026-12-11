'use strict';

// @test-inputs: ../lib/hub-bridge-access.js ../lib/hub-bridge-mesh.js ../lib/machine-pool.js ../lib/pool-status.js ../lib/pool-easy-flag.js ../lib/auth-rules.js ../lib/auth-context.js ../lib/env-flags.js ../server/init/13.js ../bin/ctm-pool.js ../../shared/request-provenance.js ../../../tools/lib-env-flags-core.js ../lib/auth-rules/
//
// The trust
// value `pool` — "trust once per machine, for the machines that are current members of MY pool".
//
//   Default 'pool' -> trustFor(member) === 'always', trustFor(non-member) === 'ask', and the
//          mesh's desiredMembers() is exactly the pool members (roster/trust/registry fakes injected
//          the way tests/hub-bridge-mesh.test.js does).
//   A member removed -> its effective trust becomes 'ask' and the next reconcile closes the
//          link the mesh opened (fake link module).
//   A PEER principal cannot set trust — through the REAL auth pipeline (lib/auth-context.js
//          resolving a relayed peer bearer, lib/auth-rules.js's real row).
//   The flag off -> a stored 'pool' reads 'ask' (the file is not rewritten).
//   The membership seam: a membership write reaches the one listener (the mesh), and a listener
//          fault never fails the write.
//   The status page: `trustHere` is the EFFECTIVE value and `trust_not_set` follows it, while
//          the trust block keeps showing what is STORED.
//
// No server, no port, no db: a temp data dir for the trust file, and injected pool / roster / link
// fakes. No credential-shaped literal appears here (the peer bearer is an obvious placeholder).
//
// One env write: CTM_POOL_EASY is set inside the flag test and restored in a `finally` — never at
// module scope (test hygiene).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../lib/hub-bridge-access');
const { createRelayOp } = require('../lib/hub-bridge-ops');
const mesh = require('../lib/hub-bridge-mesh');
const poolModule = require('../lib/machine-pool');
const poolStatus = require('../lib/pool-status');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { resolveAuthContext } = require('../lib/auth-context');
const { getHttpAuthRule, authorize } = require('../lib/auth-rules');

const SELF = 'self-1';
const dirs = [];

/** A fresh temp data dir for the trust file (nothing is written inside the tree). */
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-trust-pool-'));
  dirs.push(dir);
  return dir;
}

/**
 * A pool store stand-in with the ONE method needed — `isMember(id)` — plus the mutators this
 * test moves the set with. The real store is tested in tests/machine-pool.test.js; what matters here
 * is that trustFor() asks MEMBERSHIP and nothing else.
 */
function fakePool(members = [], { hasPool = true } = {}) {
  const set = new Set(members.map(String));
  return {
    hasPool: () => hasPool,
    poolId: () => 'abcdefghijkl',
    isMember: (id) => set.has(String(id)),
    add: (id) => set.add(String(id)),
    remove: (id) => set.delete(String(id)),
    members: () => [...set],
  };
}

/** Configure the access module against `dir` with the pool the trust value resolves through. */
function configureAccess(dir, pool, extra = {}) {
  access._resetForTests(); // clears deps + the trust cache: the next configure() is the only wiring
  access.configure({ dataDir: dir, pool: () => pool, ...extra });
}

/** The mesh's own deps, faked exactly as tests/hub-bridge-mesh.test.js does (no socket, no db). */
function meshHarness({ roster, trustFor }) {
  const world = { registry: new Map(), opened: [], released: [], purposes: new Map(), fetches: [] };
  const deps = {
    selfInstanceId: () => SELF,
    // main's mesh desires ADMITTED peers that are dialable and trusted 'always';
    // pairing alone grants nothing. These harness peers are all admitted, so trust decides.
    admittedPeerIds: () => roster.map((instanceId) => String(instanceId)),
    trustFor,
    machineRow: (id) => ({ instanceId: String(id), enabled: 1, health: 'reachable', url: `http://${id}` }),
    openLink: (row) => {
      const id = String(row && row.instanceId);
      world.opened.push(id);
      const existing = world.registry.get(id);
      if (existing && !existing.closed) return existing;
      const link = { machineInstanceId: id, closed: false };
      world.registry.set(id, link);
      return link;
    },
    linkFor: (id) => world.registry.get(String(id)) || null,
    // The mesh HOLDS an ambient purpose on a link and releases it; it never closes the link.
    holdPurpose: (link) => {
      const id = String((link && link.machineInstanceId) || '');
      world.purposes.set(id, (world.purposes.get(id) || 0) + 1);
      let released = false;
      return () => {
        if (released) return false;
        released = true;
        world.purposes.set(id, Math.max(0, (world.purposes.get(id) || 0) - 1));
        world.released.push(id);
        return true;
      };
    },
    fetchCatalog: async (machineOrId) => {
      world.fetches.push(String((machineOrId && machineOrId.instanceId) || machineOrId));
      return { ok: true };
    },
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    log: { warn() {} },
  };
  return { world, deps };
}

test.before(() => {
  // The mesh is on by default; assert that rather than inheriting a stray value.
  delete process.env.CTM_HUB_BRIDGE_MESH;
});

test.after(() => {
  mesh._resetForTests();
  access._resetForTests();
  poolModule.setMembershipChangedListener(null);
  delete process.env.CTM_POOL_EASY;
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // expected: a temp dir already gone is not a test failure
    }
  }
});

// ---------------------------------------------------------------------------------------------
// The value resolves per membership
// ---------------------------------------------------------------------------------------------

test('default \'pool\' -> trustFor(member) is always, trustFor(non-member) is ask', async () => {
  const dir = tempDir();
  const pool = fakePool(['m-1']);
  configureAccess(dir, pool);

  const written = await access.writeTrust({ default: 'pool' });
  assert.equal(written.v, 1, 'the file version stays v:1 — the value is additive');
  assert.equal(written.default, 'pool', 'the stored value is kept verbatim, never resolved on disk');
  assert.equal(JSON.parse(fs.readFileSync(access.trustPath(), 'utf8')).default, 'pool');

  assert.equal(access.trustFor('m-1'), 'always', 'a current pool member is trusted');
  assert.equal(access.trustFor('m-2'), 'ask', 'a non-member keeps the ask flow');

  // The resolved value follows the SET, with no write at all.
  pool.add('m-2');
  assert.equal(access.trustFor('m-2'), 'always');
  pool.remove('m-1');
  assert.equal(access.trustFor('m-1'), 'ask');
});

test('a per-machine \'pool\' row wins over the default, and the other values are untouched', async () => {
  const dir = tempDir();
  const pool = fakePool(['m-1']);
  configureAccess(dir, pool);

  await access.writeTrust({ default: 'ask', machines: { 'm-1': 'pool', 'm-9': 'never' } });
  assert.equal(access.trustFor('m-1'), 'always', 'the per-machine pool row resolves for a member');
  assert.equal(access.trustFor('m-9'), 'never', 'never is never softened by a pool');
  assert.equal(access.trustFor('m-2'), 'ask', 'the default still governs everybody else');

  // writeTrust validates the new value like the old ones, and rejects everything else.
  await assert.rejects(() => access.writeTrust({ default: 'sometimes' }), (error) => error.code === 'trust_value_invalid');
  await assert.rejects(() => access.writeTrust({ machines: { 'm-1': 'sometimes' } }), (error) => error.code === 'trust_value_invalid');
  assert.equal(access.sanitizeTrust({ default: 'pool', machines: { 'm-1': 'pool' } }).default, 'pool');
  assert.equal(access.sanitizeTrust({ default: 'pool' }).v, 1);
  assert.equal(access.sanitizeTrust({ default: 'nonsense' }).default, 'ask', 'unknown values still collapse to ask');
});

test('the mesh\'s desired set is exactly the pool members', async () => {
  const dir = tempDir();
  // m-3 is a roster member that is NOT in the pool: with trust 'pool' it must not be desired.
  const pool = fakePool(['m-1', 'm-2']);
  configureAccess(dir, pool);
  await access.writeTrust({ default: 'pool' });

  const { world, deps } = meshHarness({ roster: ['m-1', 'm-2', 'm-3', SELF], trustFor: (id) => access.trustFor(id) });
  mesh._resetForTests();
  mesh.configure(deps);

  assert.deepEqual(mesh.desiredMembers(), ['m-1', 'm-2'], 'the pool members, and nothing else');
  const summary = await mesh.reconcile();
  assert.deepEqual(summary.linked.sort(), ['m-1', 'm-2']);
  assert.deepEqual(world.opened.sort(), ['m-1', 'm-2'], 'a link is opened for each pool member');
  assert.equal(world.registry.has('m-3'), false, 'a roster row outside the pool gets no link');
});

// ---------------------------------------------------------------------------------------------
// Removing a member drops it back to ask and closes its link
// ---------------------------------------------------------------------------------------------

test('a member removed reads \'ask\', and the next reconcile releases the mesh\'s hold on its link', async () => {
  const dir = tempDir();
  const pool = fakePool(['m-1', 'm-2']);
  configureAccess(dir, pool);
  await access.writeTrust({ default: 'pool' });

  const { world, deps } = meshHarness({ roster: ['m-1', 'm-2'], trustFor: (id) => access.trustFor(id) });
  mesh._resetForTests();
  mesh.configure(deps);
  await mesh.reconcile();
  assert.deepEqual(mesh.openedMachineIds(), ['m-1', 'm-2'], 'both members are linked first');
  assert.deepEqual(world.released, []);

  pool.remove('m-1');
  assert.equal(access.trustFor('m-1'), 'ask', 'membership is what the value resolves through');

  const summary = await mesh.reconcile();
  assert.deepEqual(summary.closed, ['m-1'], 'the mesh released its ambient hold on the removed member');
  assert.deepEqual(world.released, ['m-1']);
  assert.equal(world.purposes.get('m-1'), 0, 'no ambient purpose is held on m-1 any more');
  assert.deepEqual(mesh.openedMachineIds(), ['m-2'], 'the remaining member keeps its hold');
  assert.equal(world.registry.get('m-1').closed, false, 'the mesh never closes a link itself');
});

// ---------------------------------------------------------------------------------------------
// A peer principal cannot set trust (the real pipeline)
// ---------------------------------------------------------------------------------------------

const PEER_ID = 'hub-laptop';
const PEER_TOKEN = 'peer-bearer-placeholder';
const PEER_ENV = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [PEER_ID]: PEER_TOKEN }) };
// The relay leg: an SSH forward on 127.0.0.1 with the tunnel's markers, which is exactly the shape
// packages/shared/request-provenance.js refuses to call loopback.
const RELAY_MARKERS = { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' };

function getAuthToken(req, url) {
  const header = String(req?.headers?.authorization || '');
  const bearer = /^bearer\s+(\S+)/i.exec(header);
  if (bearer) return bearer[1];
  return url?.searchParams?.get('token') || null;
}

test('a relayed PEER bearer cannot set — or even read — the trust policy', async () => {
  const rule = getHttpAuthRule('PUT', '/api/hub-bridge/trust');
  assert.ok(rule, 'PUT /api/hub-bridge/trust must have an auth row');
  assert.equal(rule.scope, 'admin');
  assert.ok(!rule.peerControl, 'the value \'pool\' adds no way for a machine to write its own policy');

  // The peer identity, resolved by the REAL pipeline: loopback socket + forwarding markers + the peer
  // bearer + the peer id — the strongest shape a peer can present, and the one this test exists for.
  const url = new URL(`http://box.example:3456/api/hub-bridge/trust`);
  const peer = resolveAuthContext({
    method: 'PUT',
    url: '/api/hub-bridge/trust',
    headers: { host: 'box.example:3456', ...RELAY_MARKERS, authorization: `Bearer ${PEER_TOKEN}`, 'x-ctm-sync-peer': PEER_ID },
    socket: { remoteAddress: '127.0.0.1' },
  }, url, { config: {}, env: PEER_ENV, getAuthToken, isLocalhost: isLoopbackRequest });

  assert.equal(peer.isLoopback, false, 'the tunnel markers mean this is NOT the loopback user');
  assert.equal(peer.authenticated, true, 'the peer bearer itself resolved');
  assert.equal(peer.source, 'sync-peer-token');
  assert.ok(peer.scopes.has('peer-control'), 'the peer capability is present — the row is what refuses it');

  const refused = authorize(peer, rule, { enforceStepUp: true });
  assert.equal(refused.ok, false, 'a peer bearer can never write the policy that governs it');
  assert.equal(refused.status, 403);
  assert.equal(refused.code, 'insufficient_scope');
  assert.equal(authorize(peer, getHttpAuthRule('GET', '/api/hub-bridge/trust')).ok, false, 'and cannot read it either');

  // The user on THIS machine still can — the refusal above is about the principal, not the route.
  const user = { authenticated: true, isLoopback: true, scopes: new Set(['read', 'respond', 'create', 'admin', 'sync']), stepUpFresh: true };
  assert.equal(authorize(user, rule, { enforceStepUp: true }).ok, true);
});

// ---------------------------------------------------------------------------------------------
// The flag
// ---------------------------------------------------------------------------------------------

test('with CTM_POOL_EASY off, a stored \'pool\' reads \'ask\' without rewriting the file', async () => {
  const dir = tempDir();
  const pool = fakePool(['m-1']);
  configureAccess(dir, pool);
  await access.writeTrust({ default: 'pool' });
  assert.equal(access.trustFor('m-1'), 'always', 'the flag is on in source');

  process.env.CTM_POOL_EASY = '0';
  try {
    assert.equal(access.trustFor('m-1'), 'ask', 'flag off: the value reads as ask');
    assert.equal(access.trustFor('m-2'), 'ask');
    const stored = JSON.parse(fs.readFileSync(access.trustPath(), 'utf8'));
    assert.equal(stored.default, 'pool', 'the stored policy is untouched — only its meaning moves');
    assert.equal(stored.v, 1);
  } finally {
    delete process.env.CTM_POOL_EASY;
  }
  assert.equal(access.trustFor('m-1'), 'always', 'and it reads as pool again once the flag is back');
});

// ---------------------------------------------------------------------------------------------
// The membership seam (addMember/removeMember -> the mesh, without waiting for the 30 s tick)
// ---------------------------------------------------------------------------------------------

test('a membership write notifies the one listener; a listener fault never fails the write', async () => {
  const pool = poolModule.createMachinePool({
    readFile: async () => '', // no pool file yet
    writeFileAtomic: async () => {}, // never touches the real data dir
  });
  const seen = [];
  poolModule.setMembershipChangedListener(() => {
    seen.push(pool.members().length);
  });
  try {
    await pool.ensurePool();
    await pool.addMember('m-1');
    await pool.addMember('m-2');
    await pool.removeMember('m-1');
    assert.deepEqual(seen, [1, 2, 1], 'addMember/removeMember both reach the listener with the new set');

    // The notify is best-effort in both failure shapes: a throw and a rejected promise.
    poolModule.setMembershipChangedListener(() => {
      throw new Error('listener blew up');
    });
    assert.deepEqual(await pool.addMember('m-3'), ['m-2', 'm-3'], 'a throwing listener does not fail the write');
    poolModule.setMembershipChangedListener(() => Promise.reject(new Error('reconcile rejected')));
    assert.deepEqual(await pool.removeMember('m-3'), ['m-2'], 'a rejecting listener does not fail the write');
  } finally {
    poolModule.setMembershipChangedListener(null);
  }
  // Cleared: the next membership write with no listener is silent (and still correct).
  assert.deepEqual(await pool.addMember('m-4'), ['m-2', 'm-4']);
});

test('the server boot wires the seam to the mesh reconcile', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '13.js'), 'utf8');
  assert.match(
    source,
    /require\('\.\.\/\.\.\/lib\/machine-pool'\)\.setMembershipChangedListener\(\(\) => S\.hubBridgeMesh\.reconcile\(\)\)/,
    'a member added/removed must reach the mesh at once, not on its next 30 s tick',
  );
});

// ---------------------------------------------------------------------------------------------
// The status page (its reader) reports the EFFECTIVE value per member
// ---------------------------------------------------------------------------------------------

test('status: trustHere is the effective value, trust_not_set follows it, the block stays stored', async () => {
  const dir = tempDir();
  // m-1 is a member under the pool default; m-2 is a member pinned to 'ask'; m-3 is a legacy row.
  const pool = fakePool(['m-1', 'm-2']);
  configureAccess(dir, pool);
  await access.writeTrust({ default: 'pool', machines: { 'm-2': 'ask' } });

  const status = poolStatus.buildPoolStatus({
    pool: () => pool,
    env: () => ({}),
    trust: () => access.readTrust(),
    trustFor: (id) => access.trustFor(id),
    machines: () => [
      { instanceId: 'm-1', displayName: 'Box One', health: 'reachable', url: 'http://127.0.0.1:4599' },
      { instanceId: 'm-2', displayName: 'Box Two', health: 'reachable', url: 'http://127.0.0.1:4598' },
      { instanceId: 'm-3', displayName: 'Legacy', health: 'reachable', url: 'http://127.0.0.1:4597' },
    ],
    dbMachineIds: () => ['m-1', 'm-2', 'm-3'],
    selfInstanceId: () => SELF,
    selfName: () => 'Hub Laptop',
    reachLive: () => null,
    linkFor: () => null,
    openedMachineIds: () => [],
  });

  assert.equal(status.trust.default, 'pool', 'the STORED policy is what the trust block shows');
  assert.deepEqual(status.trust.perMachine, { 'm-2': 'ask' });

  const byId = Object.fromEntries(status.members.map((member) => [member.instanceId, member]));
  assert.equal(byId['m-1'].kind, 'pool');
  assert.equal(byId['m-1'].trustHere, 'always', 'a pool member under the pool default is trusted');
  assert.equal(byId['m-1'].problems.includes('trust_not_set'), false);

  assert.equal(byId['m-2'].kind, 'pool');
  assert.equal(byId['m-2'].trustHere, 'ask', 'the effective value, not the literal stored one');
  assert.ok(byId['m-2'].problems.includes('trust_not_set'), 'a pool member whose effective trust is ask is flagged');

  assert.equal(byId['m-3'].kind, 'legacy');
  assert.equal(byId['m-3'].trustHere, 'ask', 'a non-member under the pool default is not trusted');
  assert.ok(byId['m-3'].problems.includes('legacy_not_in_pool'));
  assert.equal(byId['m-3'].problems.includes('trust_not_set'), false, 'trust_not_set is the POOL-member problem only');
});

// ---------------------------------------------------------------------------------------------
// This machine counts as a
// member of its OWN pool while one exists, so a session ON this machine reaches every member.
// ---------------------------------------------------------------------------------------------

const SELF_ID = 'H';
const MEMBER_ID = 'm-1';

test("default 'pool' + flag on + hasPool() + selfInstanceId -> self reads 'always'", async () => {
  const dir = tempDir();
  const pool = fakePool([MEMBER_ID]);
  configureAccess(dir, pool, { selfInstanceId: () => SELF_ID });
  await access.writeTrust({ default: 'pool' });

  assert.equal(access.trustFor(SELF_ID), 'always', 'this machine is a member of its own pool');
  assert.equal(access.trustFor(MEMBER_ID), 'always', 'a real member still reads always');
  assert.equal(access.relayTrust(SELF_ID, MEMBER_ID), 'always', 'the pair self -> member is trusted');
  assert.equal(access.relayTrust(MEMBER_ID, SELF_ID), 'always', 'and the reverse pair is too');
});

test("no pool, flag off, or no self identity keeps 'ask'; an explicit row still wins", async () => {
  // hasPool() false -> no ambient trust, even for self (the gate).
  const noPoolDir = tempDir();
  configureAccess(noPoolDir, fakePool([MEMBER_ID], { hasPool: false }), { selfInstanceId: () => SELF_ID });
  await access.writeTrust({ default: 'pool' });
  assert.equal(access.trustFor(SELF_ID), 'ask', 'no pool -> self reads ask');

  // The flag off.
  const flagDir = tempDir();
  configureAccess(flagDir, fakePool([MEMBER_ID]), { selfInstanceId: () => SELF_ID });
  await access.writeTrust({ default: 'pool' });
  process.env.CTM_POOL_EASY = '0';
  try {
    assert.equal(access.trustFor(SELF_ID), 'ask', 'flag off -> self reads ask, pool or not');
  } finally {
    delete process.env.CTM_POOL_EASY;
  }

  // selfInstanceId missing / empty / throwing -> "not self" (the strict answer).
  for (const [label, extra] of [
    ['missing', {}],
    ['empty', { selfInstanceId: () => '' }],
    ['throwing', { selfInstanceId: () => { throw new Error('no identity yet'); } }],
  ]) {
    const dir = tempDir();
    configureAccess(dir, fakePool([MEMBER_ID]), extra);
    await access.writeTrust({ default: 'pool' });
    assert.equal(access.trustFor(SELF_ID), 'ask', `selfInstanceId ${label} -> self reads ask`);
    assert.equal(access.trustFor('X'), 'ask', `selfInstanceId ${label} -> a non-self non-member reads ask`);
  }

  // An explicit row for self is never softened by the pool.
  const askDir = tempDir();
  configureAccess(askDir, fakePool([MEMBER_ID]), { selfInstanceId: () => SELF_ID });
  await access.writeTrust({ default: 'pool', machines: { [SELF_ID]: 'ask' } });
  assert.equal(access.trustFor(SELF_ID), 'ask', 'an explicit ask row still asks');

  const neverDir = tempDir();
  configureAccess(neverDir, fakePool([MEMBER_ID]), { selfInstanceId: () => SELF_ID });
  await access.writeTrust({ default: 'pool', machines: { [SELF_ID]: 'never' } });
  assert.equal(access.trustFor(SELF_ID), 'never', 'an explicit never row still denies');
});

test('the real createRelayOp forwards a self-actor call to a member and creates no ask', async () => {
  const dir = tempDir();
  const pool = fakePool([MEMBER_ID]);
  access._resetForTests();
  access.configure({ dataDir: dir, pool: () => pool, selfInstanceId: () => SELF_ID });
  await access.writeTrust({ default: 'pool' });

  const forwardCalls = [];
  const forward = async (request) => {
    forwardCalls.push(request);
    return { ok: true, status: 200, text: JSON.stringify({ ok: true, result: { code: 0 } }) };
  };
  const deps = {
    machineRows: () => [{ instanceId: MEMBER_ID, displayName: 'Member', enabled: true }],
    selfInstanceId: () => SELF_ID,
    forward,
    access,
  };
  const op = createRelayOp('exec', 'exec', deps);

  const result = await op.run({ target: MEMBER_ID, args: { command: 'true' } }, { machineInstanceId: SELF_ID, callerSessionId: 's-1' });
  assert.deepEqual(result, { code: 0 }, 'the forwarded answer is returned');
  assert.equal(forwardCalls.length, 1, 'the self actor is allowed exactly one forward');
  assert.deepEqual(access.listPending(), [], 'a trusted self pair creates no ask');

  // The companion case: a PEER actor that is neither self nor a member still asks (the
  // self identity is proven locally, never claimed by a peer).
  const peer = createRelayOp('exec', 'exec', deps);
  await assert.rejects(
    () => peer.run({ target: MEMBER_ID, args: { command: 'true' } }, { machineInstanceId: 'P', callerSessionId: 's-2' }),
    (error) => {
      assert.equal(error.code, 'hub_grant_required', 'a non-self, non-member actor is refused');
      assert.equal(error.tier, 'exec');
      return true;
    },
  );
  assert.equal(forwardCalls.length, 1, 'the refused peer call is never forwarded');
});
