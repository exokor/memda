'use strict';

// @test-inputs: ../lib/remote-machine-create.js ../lib/machine-pool.js ../lib/data-dir.js ../lib/reach-links.js ../lib/remote-machine-create/ ../lib/peer-sign.js ../lib/shutdown-latch.js ../lib/pool-config.js ../lib/pool-config-registry.js ../lib/migrations/v79-pool-config-registers.js

// Which
// credential a dial is authenticated with, once this machine (the hub) holds a pool.
//
// The rule under test (lib/remote-machine-create.js `buildPeerControlHeaders`):
//
//   NAMED member target               -> the pool secret
//   NAMED non-member target           -> the env bearer
//   NO target                         -> the env bearer             (a dial that names no
//                                      target is not a member, and handing the pool secret to a box
//                                      that never joined is a 401 AND a secret leak)
//   NO target + {forcePool: true}     -> the pool secret            (the explicit opt-in for a
//                                      caller that really needs it without a target)
//   any target + {forceEnv: true}     -> the env bearer             (POST /api/machines ignoring a
//                                      known member is not a thing; the flag states intent)
//   no credential configured at all   -> null                       (never a silent pool secret)
//
// The pool singleton is the REAL lib/machine-pool.js one, loaded from a mkdtemp'd CTM_DATA_DIR (the
// idiom in tests-integration/machine-pool-routes.test.js): the header builder reads the same
// module lib/auth-context.js verifies against, so a stubbed pool object would test nothing. House
// rules: no top-level process.env writes (set in before(), restored in after()), no in-tree writes.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const remoteMachineCreate = require('../lib/remote-machine-create');
const { getMachinePool, TOKEN_PREFIX } = require('../lib/machine-pool');
const links = require('../lib/reach-links');

const POOL_ID = 'abcdefghijkl';
const POOL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.Zm9vYmFyYmF6cXV1eAAA-_9testsecret000000000000000`;
const ENV_PEER_TOKEN = 'env-peer-token-fixture';
const MEMBER = 'box-member';
const NON_MEMBER = 'box-legacy';

let tmpDir = '';
let savedDataDir;

/** The hub's own env: the legacy env token, plus a tag that names the sender. */
function hubEnv(extra = {}) {
  return { CTM_SYNC_PEER_TOKEN: ENV_PEER_TOKEN, CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: 'box-local', ...extra };
}

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-headers-target-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  // lib/data-dir.js resolves CTM_DATA_DIR per call (no module-level cache), so setting it here —
  // never at module top level — keeps every pool path inside this file's temp dir.
  process.env.CTM_DATA_DIR = tmpDir;
  fs.writeFileSync(path.join(tmpDir, 'machine-pool.json'), JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members: [MEMBER],
  }, null, 2), { mode: 0o600 });
  await getMachinePool().load();
});

test.after(async () => {
  // Unload the singleton before the temp dir goes away, so a later reader of this process's pool
  // state cannot see a stale pool that no longer has a file.
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  await getMachinePool().load();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('a dial that names NO target takes the env bearer, never the pool secret', async () => {
  const headers = remoteMachineCreate.buildPeerControlHeaders(hubEnv());
  assert.ok(headers, 'the env bearer is configured, so a credential is built');
  assert.equal(headers.Authorization, `Bearer ${ENV_PEER_TOKEN}`,
    'no target = not a member: the pool secret is for members only');
  assert.equal(headers['X-CTM-Sync-Peer'], 'box-local', 'the env leg names its sender');
  assert.equal(headers['X-CTM-Forwarded-By'], 'box-local', 'the hop header rides every dial out');
  assert.equal(remoteMachineCreate.peerCredentialState(hubEnv()), 'env',
    'and the row-word matches the bearer that would be sent');
});

test('{forceEnv: true} is accepted explicitly, and beats a member target too', async () => {
  const noTarget = remoteMachineCreate.buildPeerControlHeaders(hubEnv(), { forceEnv: true });
  assert.equal(noTarget.Authorization, `Bearer ${ENV_PEER_TOKEN}`,
    'POST /api/machines states its intent instead of relying on the absent target');
  const member = remoteMachineCreate.buildPeerControlHeaders(hubEnv(), { instanceId: MEMBER, forceEnv: true });
  assert.equal(member.Authorization, `Bearer ${ENV_PEER_TOKEN}`,
    'forceEnv is the caller saying "not the pool secret", target or no target');
  assert.equal(member['X-CTM-Sync-Peer'], 'box-local');
  assert.equal(remoteMachineCreate.peerCredentialState(hubEnv(), { instanceId: MEMBER, forceEnv: true }), 'env');
});

test('{forcePool: true} is the one way back onto the pool secret without a target', async () => {
  const headers = remoteMachineCreate.buildPeerControlHeaders(hubEnv(), { forcePool: true });
  assert.ok(headers);
  assert.equal(headers.Authorization, `Bearer ${POOL_TOKEN}`, 'the explicit opt-in still gets the pool secret');
  assert.equal(headers['X-CTM-Forwarded-By'], 'box-local');
  assert.equal(remoteMachineCreate.peerCredentialState(hubEnv(), { forcePool: true }), 'pool');
});

test('a NAMED target is still chosen per target, and forcePool never overrides membership', async () => {
  const member = remoteMachineCreate.buildPeerControlHeaders(hubEnv(), { instanceId: MEMBER });
  assert.equal(member.Authorization, `Bearer ${POOL_TOKEN}`, 'a pool member is dialled with the pool secret');
  assert.equal(member['X-CTM-Sync-Peer'], 'box-local');

  const nonMember = remoteMachineCreate.buildPeerControlHeaders(hubEnv(), { instanceId: NON_MEMBER });
  assert.equal(nonMember.Authorization, `Bearer ${ENV_PEER_TOKEN}`,
    'a non-member is dialled with the env bearer, never a secret it cannot verify');
  assert.equal(nonMember['X-CTM-Sync-Peer'], 'box-local');

  const forced = remoteMachineCreate.buildPeerControlHeaders(hubEnv(), { instanceId: NON_MEMBER, forcePool: true });
  assert.equal(forced.Authorization, `Bearer ${ENV_PEER_TOKEN}`,
    'forcePool is for a target-less caller: it never sends the pool secret to a named non-member');

  const padded = remoteMachineCreate.buildPeerControlHeaders(hubEnv(), { instanceId: ` ${MEMBER} ` });
  assert.equal(padded.Authorization, `Bearer ${POOL_TOKEN}`, 'the target id is normalized before the membership test');
  assert.equal(remoteMachineCreate.peerCredentialState(hubEnv(), { instanceId: MEMBER }), 'pool');
  assert.equal(remoteMachineCreate.peerCredentialState(hubEnv(), { instanceId: NON_MEMBER }), 'env');
});

test('with a pool but NO env token, a target-less dial is credential-less — never the pool secret', async () => {
  const poolOnly = { CTM_INSTANCE_TAG: 'box-local' };
  assert.equal(remoteMachineCreate.buildPeerControlHeaders(poolOnly), null,
    'no target, no env token: the dial goes out with nothing rather than leaking the pool secret');
  assert.equal(remoteMachineCreate.peerCredentialState(poolOnly), 'missing');
  const forced = remoteMachineCreate.buildPeerControlHeaders(poolOnly, { forcePool: true });
  assert.equal(forced.Authorization, `Bearer ${POOL_TOKEN}`, 'the explicit opt-in is still honoured');
  const member = remoteMachineCreate.buildPeerControlHeaders(poolOnly, { instanceId: MEMBER });
  assert.equal(member.Authorization, `Bearer ${POOL_TOKEN}`, 'and a named member is unchanged');
});

// -------------------------------------------------------------------------------------------------
// (folded in here — the `tests/` file-count ceiling is full, so the cases share this file rather
// than a 2068th one): the reach grant is for the SESSION plane only. A sync-plane dial presents the
// pool/peer credential EVEN WHILE this machine holds a live reach link to that same peer.
//
// The rule under test (lib/remote-machine-create.js `buildPeerControlHeaders`, the `deps.plane` gate
// at lib/remote-machine-create.js:425-428): the reach branch fires ONLY for the exact
// `deps.plane === 'session'`. A reach link carries the session plane and nothing else
// (lib/machine-registry-reach.js:87-88: `/api/sync/manifest` over a link "would be a 403"), so a
// sync-scope route (lib/auth-rules/init/02.js: the `/api/sync/*` family, the `join/*` family,
// `/api/population/history`) refuses a grant — and the refusal comes back brand-less.
//
// This is a `describe` block so the two fixtures stay isolated: the cases above run under the
// root fixture (its own mkdtemp'd CTM_DATA_DIR, pool members [MEMBER]), and this block swaps in its
// own temp data dir, its own pool file and its own link store, then puts all three back in `after()`.
// The fixture is the REAL link + pool stores (the process singletons), with a REAL attached link for
// one target — the same `create()` + `attach()` shape tests/reach-link-name-refresh.test.js uses,
// because `live()` reads the RAM-only `liveAttach` map that lib/reach-links.js only fills in
// `attach()` (lib/reach-links.js:531, live() at :561-571). No child process, no server, no port of
// our own. House rules: no top-level process.env writes (set in before(), restored in after()), no
// in-tree writes, invented fixture values only.
// -------------------------------------------------------------------------------------------------

describe('the reach grant is scoped to the SESSION plane', () => {
  const GRANT_TOKEN = 'ctmgrant1.fixture.token';
  // The peer this machine holds the live reach link to (a pool member), and a box it does not reach.
  const REACH_PEER = 'box-reach-peer';
  const PLAIN_MEMBER = 'box-plain-member';

  let dataDir = '';
  let savedDataDir;
  let attached = null;

  const build = (deps) => remoteMachineCreate.buildPeerControlHeaders(hubEnv(), deps);

  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-plane-'));
    savedDataDir = process.env.CTM_DATA_DIR; // the fixture's dir, restored in after()
    // lib/data-dir.js resolves CTM_DATA_DIR per call (no module cache) and lib/reach-links.js resolves
    // it lazily, so both singletons below read THIS temp dir — never the owner's real data home.
    process.env.CTM_DATA_DIR = dataDir;
    fs.writeFileSync(path.join(dataDir, 'machine-pool.json'), JSON.stringify({
      version: 1,
      token: POOL_TOKEN,
      previous: null,
      roster: { revision: 0, updatedAt: 0, by: '' },
      members: [REACH_PEER, PLAIN_MEMBER],
    }, null, 2), { mode: 0o600 });
    await getMachinePool().load();
    // A REAL live link for REACH_PEER: create() mints it, attach() is what puts it in `liveAttach`.
    links._resetLinkStoreForTests();
    const store = links.getLinkStore();
    const made = store.create({ grantorInstanceId: REACH_PEER, grantorName: 'peer-box', grantToken: GRANT_TOKEN });
    attached = await store.attach(store.get(made.linkId), new PassThrough(), null);
    assert.ok(attached && attached.egressUrl, 'fixture: the reach link is live');
    assert.ok(store.live(REACH_PEER), 'fixture: the store reports the link live for REACH_PEER');
  });

  after(async () => {
    links.getLinkStore().detach(links.getLinkStore().list()[0].linkId);
    // fixture-leak: settle the queued writes HERE, while CTM_DATA_DIR still names this temp dir.
    // Flushing after the env is restored below would re-resolve the lazily-read dir onto the fallback
    // data home (the leak class closed in tests/reach-links-known-peer.test.js). Ordering only.
    await links.getLinkStore().flush();
    links._resetLinkStoreForTests();
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
    // Re-load from the restored dir, so this file's root after() unloads the pool it set up, not this
    // block's temp pool.
    await getMachinePool().load();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // --- the sync plane presents the pool/peer credential, link or no link -----------------

  test('a SYNC-plane dial to a linked peer presents the POOL credential, never the grant', () => {
    const headers = build({ instanceId: REACH_PEER, plane: 'sync' });
    assert.ok(headers, 'a credential is still built for a sync-plane dial');
    assert.equal(headers.Authorization, `Bearer ${POOL_TOKEN}`,
      'the sync plane takes the pool secret for a pool member, not the reach grant');
    assert.equal(headers['X-CTM-Reach-Actor'], undefined,
      'the grant marker must not ride a sync-plane dial (the link carries the session plane only)');
    assert.equal(headers['X-CTM-Sync-Peer'], 'box-local', 'it is a peer dial, so it names its sender');
    assert.equal(headers['X-CTM-Forwarded-By'], 'box-local', 'the hop header rides every dial out');
  });

  test('the sync plane is the SAME answer for a non-member target with no link at all', () => {
    const headers = build({ instanceId: NON_MEMBER, plane: 'sync' });
    assert.equal(headers.Authorization, `Bearer ${ENV_PEER_TOKEN}`, 'a non-member keeps the env bearer');
    assert.equal(headers['X-CTM-Reach-Actor'], undefined);
  });

  // --- the session plane still gets the grant --------------------------------------------

  test('a SESSION-plane dial to the linked peer presents the reach grant', () => {
    const headers = build({ instanceId: REACH_PEER, plane: 'session' });
    assert.ok(headers);
    assert.equal(headers.Authorization, `Bearer ${GRANT_TOKEN}`, 'the grant it was handed');
    assert.equal(headers['X-CTM-Reach-Actor'], 'machine', 'the reach marker names this dial as reaching');
    assert.equal(headers['X-CTM-Sync-Peer'], undefined,
      'never the sync-peer header, which would make the receiver read B as a sync peer');
  });

  test('the session plane is unchanged for a machine with no live link', () => {
    const headers = build({ instanceId: NON_MEMBER, plane: 'session' });
    assert.equal(headers.Authorization, `Bearer ${ENV_PEER_TOKEN}`,
      'no link ⇒ the reach branch never fires, whatever the plane');
    assert.equal(headers['X-CTM-Reach-Actor'], undefined);
  });

  // --- a caller with NO reach link is byte-identical on both planes ----------------------

  test('with no live link, the two planes return the same headers', () => {
    for (const instanceId of [PLAIN_MEMBER, NON_MEMBER, '']) {
      const sync = build({ instanceId, plane: 'sync' });
      const session = build({ instanceId, plane: 'session' });
      assert.deepEqual(session, sync, `plane is inert for ${instanceId || 'a target-less dial'}`);
    }
    assert.equal(build({ instanceId: PLAIN_MEMBER, plane: 'sync' }).Authorization, `Bearer ${POOL_TOKEN}`,
      'a pool member with no link is dialled with the pool secret on either plane');
  });

  // --- the legacy-compatible default, and the fail-closed typo ---------------------------

  test('an ABSENT plane keeps the legacy behaviour (the reach branch may fire)', () => {
    const legacy = build({ instanceId: REACH_PEER });
    assert.equal(legacy['X-CTM-Reach-Actor'], 'machine',
      'not passing a plane is the legacy call shape, so the grant still rides (no silent regression)');
  });

  test('a plane that is neither exact value fails CLOSED — it never hands out a grant', () => {
    for (const plane of ['SESSION', 'sync ', 'session-plane', true, 0]) {
      const headers = build({ instanceId: REACH_PEER, plane });
      assert.equal(headers['X-CTM-Reach-Actor'], undefined, `plane ${JSON.stringify(plane)} must not grant`);
      assert.equal(headers.Authorization, `Bearer ${POOL_TOKEN}`, 'it takes the sync-plane credential');
    }
  });
});

// -------------------------------------------------------------------------------------------------
// The signer never
// sends an empty key id, and a clean exit starts no peer dial. Folded into this file (the tests/
// file-count ceiling is at 0 headroom) rather than a new peer-sign.test.js.
//
//   signRequest with no key id throws `peer_keyid_required`; `keyid:'ctm-x'` signs under it.
//   buildPeerControlHeaders returns null when the own forward id is '' (null identity, no env id).
//   With the shutdown latch set, buildPeerControlHeaders returns null and a pool-config member
//          sweep makes ZERO forward calls.
//
// The own-instance id is stubbed through require.cache so the "no id" case is exact. No server, no
// port, no timer; the sweep's store is an in-memory sqlite handle.
// -------------------------------------------------------------------------------------------------

const Database = require('better-sqlite3');
const peerSign = require('../lib/peer-sign');
const { createPoolConfig } = require('../lib/pool-config');
const poolConfigRegistry = require('../lib/pool-config-registry');
const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');
const shutdownLatch = require('../lib/shutdown-latch');

const SILENT_LOG = { warn() {}, info() {}, error() {} };
const IDENTITY_PATH = require.resolve('../lib/instance-identity-access');
const KEYID_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-keyid-'));

after(() => {
  shutdownLatch._resetForTests();
  fs.rmSync(KEYID_TMP, { recursive: true, force: true });
});

/** Run `fn` with lib/instance-identity-access answering `value`. */
function withStubbedIdentity(value, fn) {
  const saved = require.cache[IDENTITY_PATH];
  require.cache[IDENTITY_PATH] = {
    id: IDENTITY_PATH,
    filename: IDENTITY_PATH,
    loaded: true,
    exports: { getInstanceIdentity: () => value },
  };
  try {
    return fn();
  } finally {
    if (saved) require.cache[IDENTITY_PATH] = saved;
    else delete require.cache[IDENTITY_PATH];
  }
}

describe('signRequest requires a key id', () => {
  test('no keyid / null / empty / whitespace throws peer_keyid_required, never the member key', () => {
    for (const keyid of [undefined, null, '', '   ']) {
      assert.throws(
        () => peerSign.signRequest({ method: 'GET', path: '/api/pool/config', body: '', keyid }, { dataDir: KEYID_TMP }),
        (error) => error instanceof peerSign.PeerIdentityError && error.code === 'peer_keyid_required',
        `keyid ${JSON.stringify(keyid)} must be refused`,
      );
    }
  });

  test("keyid 'ctm-x' signs under keyid=\"ctm-x\"", () => {
    const signed = peerSign.signRequest({ method: 'GET', path: '/api/pool/config', body: '', keyid: 'ctm-x' }, { dataDir: KEYID_TMP });
    assert.match(signed['signature-input'], /keyid="ctm-x"/);
  });
});

describe('buildPeerControlHeaders and the shutdown latch', () => {
  test('a stubbed null identity and no env ids return null (no credential, no unsigned dial)', () => {
    const headers = withStubbedIdentity(null, () => remoteMachineCreate.buildPeerControlHeaders({}, {}));
    assert.equal(headers, null);
  });

  test('buildPeerControlHeaders returns null once shuttingDown()', () => {
    const env = { CTM_INSTANCE_TAG: 'box-local', CTM_SYNC_PEER_TOKEN: 'tok' };
    assert.ok(remoteMachineCreate.buildPeerControlHeaders(env), 'fixture: a credential exists before the latch');
    shutdownLatch.markShuttingDown();
    try {
      assert.equal(remoteMachineCreate.buildPeerControlHeaders(env), null);
    } finally {
      shutdownLatch._resetForTests();
    }
  });

  test('a pool-config member sweep after the latch makes ZERO forward calls', async () => {
    const db = new Database(':memory:');
    db.exec(POOL_CONFIG_REGISTERS_DDL);
    let forwards = 0;
    const pool = createPoolConfig({
      db,
      registry: poolConfigRegistry,
      adapters: { read: async () => null, apply: async () => {}, clear: async () => {} },
      selfInstanceId: 'hub-h',
      machineRows: () => [{ instanceId: 'box-m' }],
      forward: async () => { forwards += 1; return { ok: true, status: 200, text: '{"registers":[]}' }; },
      now: () => 1_700_000_000_000,
      log: SILENT_LOG,
    });
    shutdownLatch.markShuttingDown();
    try {
      await pool.sweepMembers();
    } finally {
      shutdownLatch._resetForTests();
      db.close();
    }
    assert.equal(forwards, 0, 'no member may be dialled once the shutdown latch is set');
  });
});
