'use strict';

// @test-inputs: ../lib/machine-pool.js ../lib/machine-pairing.js ../lib/auth-context.js ../public/js/machine-pool-shared.js

// The pool core, unit tier.
//
// Everything here is driven through the REAL modules: lib/machine-pool.js's public API and
// lib/auth-context.js's resolveAuthContext (the pool branch also lives in the auth path, so its
// cases belong here — there is no separate auth-context-pool.test.js).
//
// Clock-free: every grace-window assertion uses an INJECTED clock, and the two cases that need a
// real file (mode 0600, leave()) run against a mkdtemp'd CTM_DATA_DIR that this file owns
// (house rules: no top-level process.env writes, no in-tree writes, no wall-clock sleeps).
//
// The ONE piece of module state is lib/machine-pool.js's process singleton (the object
// lib/auth-context.js verifies against). It is loaded ONCE in before() from the temp data dir,
// which is exactly how server.js primes it at boot.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const poolModule = require('../lib/machine-pool');
const { createMachinePool, getMachinePool, poolIdOf, TOKEN_PREFIX, ROTATION_GRACE_MS } = poolModule;
const { createMachinePairing, normalizeCode, CODE_ALPHABET, CODE_LENGTH, MAX_FAILED_REDEEMS } =
  require('../lib/machine-pairing');
const { resolveAuthContext, publicAuthContext } = require('../lib/auth-context');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');

const T0 = 1_700_000_000_000;
// A fixed pool token: 12 base32 chars of pool id, then 32 random bytes as base64url.
const POOL_ID = 'abcdefghijkl';
const POOL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.Zm9vYmFyYmF6cXV1eAAA-_9testsecret000000000000000`;

let tmpDir = '';
let savedDataDir;

// --- the real file (mode + leave) -----------------------------------------------------------

function poolFile() {
  return path.join(tmpDir, 'machine-pool.json');
}

function writePoolFile(token, extra = {}) {
  fs.writeFileSync(poolFile(), JSON.stringify({
    version: 1, token, previous: null, roster: { revision: 0, updatedAt: 0, by: '' }, ...extra,
  }, null, 2), { mode: 0o600 });
}

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-machine-pool-unit-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  // lib/data-dir.js resolves CTM_DATA_DIR per call (no module-level cache), so setting it here —
  // never at module top level — is what keeps every pool path inside this file's temp dir.
  process.env.CTM_DATA_DIR = tmpDir;
  writePoolFile(POOL_TOKEN);
  await getMachinePool().load();
});

test.after(() => {
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

// --- the auth branch ------------------------------------------------------------------

// The two token shapes server.js's getAuthToken accepts (bearer header, `?token=`).
function getAuthToken(req, url) {
  const bearer = /^bearer\s+(\S+)/i.exec(String(req?.headers?.authorization || ''));
  if (bearer) return bearer[1];
  return url?.searchParams?.get('token') || null;
}

/** A member-to-member request: 127.0.0.1 socket (SSH-forwarded), the peer id header, bearer. */
function peerRequest(token, extraHeaders = {}) {
  return {
    method: 'GET',
    url: '/api/pool/roster',
    headers: {
      host: '127.0.0.1:3456',
      authorization: `Bearer ${token}`,
      'x-ctm-sync-peer': 'box-a',
      ...extraHeaders,
    },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

function authFor(req, env = {}) {
  return resolveAuthContext(req, new URL(`http://box.example:3456${req.url}`), {
    config: {},
    env,
    getAuthToken,
    isLocalhost: isLoopbackRequest,
  });
}

test('a ctmpool1_ bearer authenticates as a peer principal with the sync+peer-control scopes', () => {
  const auth = authFor(peerRequest(POOL_TOKEN));
  assert.equal(auth.authenticated, true, 'the pool bearer authenticates');
  assert.equal(auth.isLoopback, false, 'a presented machine credential is never the loopback blanket');
  assert.equal(auth.source, 'machine-pool', 'the branch reports itself, not the env path');
  assert.equal(auth.tokenLabel, 'machine-pool');
  assert.equal(auth.transport, 'remote');
  // The pool bearer is the ADMISSION ticket; the MACHINE identity is the caller's
  // Ed25519 RFC 9421 signature. This caller signs nothing, so it proves nothing — `proven:false`, an
  // empty proven id — and the raw `x-ctm-sync-peer` header is kept ONLY as the audit field
  // `claimedInstanceId`. A header can agree with a proven identity; it never names one.
  assert.equal(auth.proven, false);
  assert.equal(auth.provenInstanceId, '');
  assert.equal(auth.peerInstanceId, '');
  assert.equal(auth.peer_instance_id, '');
  assert.equal(auth.claimedInstanceId, 'box-a');
  assert.equal(auth.keyid, '');
  assert.deepEqual([...auth.grantedPeerIds], []);
  assert.deepEqual(auth.granted_peer_ids, []);
  assert.deepEqual([...auth.scopes].sort(), ['peer-control', 'sync']);
  assert.equal(auth.stepUpFresh, false);
  assert.equal(auth.deviceId, `machine-pool-${auth.tokenHashPrefix}`);
  assert.match(String(auth.tokenHashPrefix), /^[a-f0-9]{12}$/);
  assert.equal(String(auth.tokenHashPrefix).includes(POOL_TOKEN), false, 'only a hash prefix is exposed');
  assert.deepEqual(publicAuthContext(auth).scopes, ['peer-control', 'sync']);

  // The peer reaches the pool rows...
  for (const [method, pathname] of [
    ['GET', '/api/pool/roster'], ['POST', '/api/pool/roster'], ['POST', '/api/pool/rotate'],
  ]) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has a rule row`);
    assert.equal(rule.peerControl, true, `${method} ${pathname} declares peerControl`);
    assert.equal(authorize(auth, rule, { enforceStepUp: true }).ok, true, `${method} ${pathname}`);
  }
  // ...and NO more than the peer rows: it is not an admin blanket.
  assert.equal(authorize(auth, getHttpAuthRule('GET', '/api/machine-self'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(auth, getHttpAuthRule('POST', '/api/machines')).code, 'insufficient_scope');

  // Mixed-version req 2 (the rollout kill switch): with CTM_PEER_PROVEN_IDENTITY=0 the shape
  // returns — `pool-<poolId>` names the principal when the header is absent, so a member that forgot
  // the header is still a peer, not an anonymous caller. (Relay markers are what make this leg
  // non-loopback: a bare 127.0.0.1 socket with no `x-ctm-sync-peer` is the trusted local caller, and
  // lib/auth-context.js's loopback shortcut — correctly — never reaches the token path at all. The
  // flag-off HEADER case is asserted in tests/peer-control-auth-phone-ingress.test.js.)
  const savedFlag = process.env.CTM_PEER_PROVEN_IDENTITY;
  process.env.CTM_PEER_PROVEN_IDENTITY = '0';
  try {
    const bare = authFor(peerRequest(POOL_TOKEN, { 'x-ctm-sync-peer': '', 'x-forwarded-for': '203.0.113.9' }));
    assert.equal(bare.authenticated, true);
    assert.equal(bare.isLoopback, false);
    assert.equal(bare.peerInstanceId, `pool-${POOL_ID}`);
    assert.equal(bare.source, 'machine-pool');
  } finally {
    if (savedFlag === undefined) delete process.env.CTM_PEER_PROVEN_IDENTITY;
    else process.env.CTM_PEER_PROVEN_IDENTITY = savedFlag;
  }
  // …and the loopback shape it replaces is unchanged: no token, on-box, full local scopes.
  const onBox = authFor({ ...peerRequest(POOL_TOKEN), headers: { host: '127.0.0.1:3456' } });
  assert.equal(onBox.source, 'loopback');
  assert.equal(onBox.isLoopback, true);
  assert.equal([...onBox.scopes].includes('peer-control'), false,
    'peer-control stays unmintable outside the peer/token paths — the pool row still refuses this caller in the handler');
});

test('a wrong or malformed pool bearer is refused and never falls through to the env path', () => {
  // (a) right shape, wrong secret — the constant-time compare fails.
  const wrong = authFor(peerRequest(`${TOKEN_PREFIX}${POOL_ID}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`));
  assert.equal(wrong.authenticated, false);
  assert.equal(wrong.source, 'machine-pool-invalid');
  assert.equal(wrong.isLoopback, false);
  assert.equal(authorize(wrong, getHttpAuthRule('GET', '/api/pool/roster')).code, 'unauthorized');
  assert.equal(authorize(wrong, getHttpAuthRule('GET', '/api/pool/roster')).status, 401);

  // (b) a DIFFERENT-LENGTH token with the right prefix: verify() refuses it before any
  // timingSafeEqual call (which throws on unequal lengths — that throw would be a 500, not a 401).
  const pool = getMachinePool();
  assert.equal(pool.verify(POOL_TOKEN), true);
  assert.equal(pool.verify(POOL_TOKEN.slice(0, -1)), false, 'shorter by one byte');
  assert.equal(pool.verify(`${POOL_TOKEN}x`), false, 'longer by one byte');
  assert.equal(pool.verify(''), false);
  assert.equal(pool.verify(null), false);
  assert.equal(pool.verify(undefined), false);
  assert.equal(pool.verify(`${TOKEN_PREFIX}${POOL_ID}`), false, 'no secret half');
  assert.equal(pool.verify(`ctm_${POOL_ID}.${POOL_TOKEN}`), false, 'wrong prefix');

  // (c) CTM_SYNC_PEER_ALLOWLIST is an env-era knob and does NOT apply to the pool bearer: a
  // restrictive allowlist must not lock a pool member out.
  const allowlisted = authFor(peerRequest(POOL_TOKEN), { CTM_SYNC_PEER_ALLOWLIST: 'some-other-peer' });
  assert.equal(allowlisted.authenticated, true);
  assert.equal(allowlisted.source, 'machine-pool');

  // (d) a NON-pool bearer still takes the env path unchanged (the new branch is additive).
  const envAuth = authFor(peerRequest('peer-bearer-alt'), {
    CTM_SYNC_PEER_TOKENS: JSON.stringify({ 'box-a': 'peer-bearer-alt' }),
  });
  assert.equal(envAuth.authenticated, true);
  assert.equal(envAuth.source, 'sync-peer-token');
  assert.deepEqual([...envAuth.scopes].sort(), ['peer-control', 'sync']);

  // (e) …and the pool branch does not make a ctmpool1_ string valid on the env side: with no pool
  // configured at all (a fresh instance), the same bearer is simply unknown.
  assert.equal(createMachinePool({ readFile: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } }).verify(POOL_TOKEN), false);
});

// --- rotation grace (injected clock) --------------------------------------------------

/** In-memory file store so the grace cases never touch a real path. */
function memoryStore() {
  const files = new Map();
  return {
    files,
    readFile: async (p) => {
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files.get(p);
    },
    writeFileAtomic: async (p, data) => { files.set(p, String(data)); },
  };
}

test('rotate() keeps the previous secret valid until its grace expires, then drops it', async () => {
  const store = memoryStore();
  let clock = T0;
  const pool = createMachinePool({ ...store, now: () => clock });
  await pool.load();
  const first = await pool.ensurePool();
  assert.equal(pool.verify(first), true);

  const second = await pool.rotate();
  assert.notEqual(second, first);
  assert.equal(pool.token(), second);
  assert.equal(pool.verify(second), true, 'the new secret is current immediately');
  const until = JSON.parse(store.files.get(poolFile())).previous.until;
  assert.equal(until, T0 + ROTATION_GRACE_MS, 'the grace is stamped off the injected clock');

  // IDENTITY vs SECRET: a rotation mints a FRESH secret but PRESERVES the public
  // pool id, because an owner-pinned population assignment is bound to the pool id — rotating the
  // secret must not silently move every member to a "new" pool. The full token therefore changes
  // (a new 32-byte random secret) while its public half does not.
  assert.equal(poolIdOf(first), poolIdOf(second), 'the public pool id survives a rotation');
  assert.match(second, /^ctmpool1_[a-z2-7]{12}\.[A-Za-z0-9_-]{43}$/, second);
  assert.equal(Buffer.from(second.slice(TOKEN_PREFIX.length).split('.')[1], 'base64url').length, 32,
    'the rotated secret half is still 32 random bytes');
  assert.notEqual(second.slice(TOKEN_PREFIX.length).split('.')[1], first.slice(TOKEN_PREFIX.length).split('.')[1],
    'the secret half is freshly minted');

  clock = T0 + ROTATION_GRACE_MS - 1;
  assert.equal(pool.verify(first), true, 'one ms before the deadline the old secret is still accepted');
  clock = T0 + ROTATION_GRACE_MS;
  assert.equal(pool.verify(first), false, 'at the deadline the grace is over');

  // The expired previous secret survives on disk (says the RECEIVER drops it) but is refused.
  const onDisk = JSON.parse(store.files.get(poolFile()));
  assert.equal(onDisk.token, second);
  assert.equal(onDisk.previous.token, first);

  // A second rotate replaces `previous` with the newest old secret, not the oldest: the reload below
  // sits one ms inside the SECOND grace window, so only `second` is still honoured.
  const third = await pool.rotate();
  assert.equal(JSON.parse(store.files.get(poolFile())).previous.token, second);
  const reloaded = createMachinePool({ ...store, now: () => clock + ROTATION_GRACE_MS - 1 });
  await reloaded.load();
  assert.equal(reloaded.verify(third), true);
  assert.equal(reloaded.poolId(), poolIdOf(first), 'the public pool id survives a reload too');
  assert.equal(reloaded.verify(second), true, 'the newest previous is the grace holder');
  assert.equal(reloaded.verify(first), false, 'the older previous is gone');
});

test('independent pools mint independent public ids, and a pool-less rotate still mints a fresh one', async () => {
  const storeA = memoryStore();
  const storeB = memoryStore();
  const a = createMachinePool({ ...storeA, now: () => T0 });
  const b = createMachinePool({ ...storeB, now: () => T0 });
  await a.ensurePool();
  await b.ensurePool();
  assert.notEqual(poolIdOf(a.token()), poolIdOf(b.token()), 'two pools never share a public id');

  // Each keeps its OWN id across its own rotations — no cross-talk between instances.
  const aFirst = a.token();
  const bFirst = b.token();
  await a.rotate();
  await b.rotate();
  assert.equal(a.poolId(), poolIdOf(aFirst));
  assert.equal(b.poolId(), poolIdOf(bFirst));
  assert.notEqual(a.poolId(), b.poolId());

  // A pool-less rotation (the first pairing on a member with no file) still mints a BRAND NEW public
  // id: there is nothing to preserve, and reusing another pool's id would silently join it.
  const freshStore = memoryStore();
  const fresh = createMachinePool({ ...freshStore, now: () => T0 });
  await fresh.load();
  const minted = await fresh.rotate();
  assert.match(minted, /^ctmpool1_[a-z2-7]{12}\.[A-Za-z0-9_-]{43}$/, minted);
  assert.notEqual(poolIdOf(minted), poolIdOf(aFirst));
  assert.equal(JSON.parse(freshStore.files.get(poolFile())).previous, null, 'a first mint has no previous secret');
});

test('acceptRotation() adopts the sender\'s secret and graces its own outbound one', async () => {
  const store = memoryStore();
  let clock = T0;
  const pool = createMachinePool({ ...store, now: () => clock });
  await pool.ensurePool();
  const mine = pool.token();
  const theirs = `${TOKEN_PREFIX}zzzzzzzzzzzz.Zm9vYmFyYmF6cXV1eAAA-_9rotated0000000000000000`;

  await pool.acceptRotation({ token: theirs });
  assert.equal(pool.token(), theirs, 'the sender\'s secret becomes current');
  assert.equal(pool.verify(theirs), true);
  assert.equal(pool.verify(mine), true, 'my old secret keeps the grace so an in-flight push still lands');

  clock = T0 + ROTATION_GRACE_MS;
  assert.equal(pool.verify(mine), false);

  // Re-receiving the SAME secret is a no-op (no grace churn, no rewrite).
  const before = store.files.get(poolFile());
  await pool.acceptRotation({ token: theirs });
  assert.equal(store.files.get(poolFile()), before, 'an identical rotation writes nothing');

  // A non-pool token is refused loudly: it is a caller bug, not a silent un-pairing.
  await assert.rejects(() => pool.acceptRotation({ token: 'not-a-pool-token' }), TypeError);
  await assert.rejects(() => pool.acceptRotation({}), TypeError);
});

test('rotate() on a pool-less member mints a pool whose old secret is absent', async () => {
  const store = memoryStore();
  const pool = createMachinePool({ ...store, now: () => T0 });
  await pool.load();
  assert.equal(pool.hasPool(), false);
  const token = await pool.rotate();
  assert.equal(pool.hasPool(), true);
  assert.equal(pool.verify(token), true);
  assert.equal(JSON.parse(store.files.get(poolFile())).previous, null);
});

// --- token + pool id shape --------------------------------------------------------------

test('minted tokens are ctmpool1_<12 base32>.<32-byte base64url secret>, unique per mint', async () => {
  const store = memoryStore();
  const pool = createMachinePool({ ...store, now: () => T0 });
  await pool.ensurePool();
  const seen = new Set();
  for (let i = 0; i < 50; i += 1) {
    const token = await pool.rotate();
    assert.match(token, /^ctmpool1_[a-z2-7]{12}\.[A-Za-z0-9_-]{43}$/, token);
    const [id, secret] = token.slice(TOKEN_PREFIX.length).split('.');
    assert.equal(poolIdOf(token), id);
    assert.equal(Buffer.from(secret, 'base64url').length, 32, 'the secret half is 32 random bytes');
    assert.equal(seen.has(token), false, 'no repeat');
    seen.add(token);
  }
  // Shape guards: anything that is not a pool token has no pool id at all.
  for (const bad of ['', 'ctmpool1_', 'ctmpool1_abc', 'ctmpool1_.x', 'ctmpool2_abcdefghijkl.x', 'abcdefghijkl.x']) {
    assert.equal(poolIdOf(bad), '', JSON.stringify(bad));
  }
});

test('adopt() takes the handed token and stores the roster version; a non-pool token throws', async () => {
  const store = memoryStore();
  const pool = createMachinePool({ ...store, now: () => T0 });
  const joined = `${TOKEN_PREFIX}qqqqqqqqqqqq.Zm9vYmFyYmF6cXV1eAAA-_9joined00000000000000000`;
  await pool.adopt({ token: joined, roster: { revision: 7, updatedAt: T0, by: 'box-a' } });
  assert.equal(pool.token(), joined);
  assert.equal(pool.verify(joined), true);
  assert.deepEqual(pool.rosterVersion(), { revision: 7, updatedAt: T0, by: 'box-a' });
  await assert.rejects(() => pool.adopt({ token: 'nope' }), TypeError);
});

// --- ordering + roster bookkeeping ------------------------------------------------------

test('isNewer orders by revision, then updatedAt, then the lexical `by`', () => {
  const pool = createMachinePool({ readFile: async () => { throw new Error('unused'); }, writeFileAtomic: async () => {} });
  const base = { revision: 2, updatedAt: 100, by: 'box-a' };
  // revision dominates
  assert.equal(pool.isNewer({ ...base, revision: 3 }, base), true);
  assert.equal(pool.isNewer({ ...base, revision: 1 }, base), false);
  // then updatedAt
  assert.equal(pool.isNewer({ ...base, updatedAt: 101 }, base), true);
  assert.equal(pool.isNewer({ ...base, updatedAt: 99 }, base), false);
  // then `by`, as a plain string compare
  assert.equal(pool.isNewer({ ...base, by: 'box-b' }, base), true);
  assert.equal(pool.isNewer({ ...base, by: 'box-A' }, base), false, 'uppercase sorts before lowercase');
  // an equal triple is NOT newer (the receiver answers applied:false and keeps its set)
  assert.equal(pool.isNewer(base, { ...base }), false);
  // a missing/garbled version reads as all-zero, so anything real outranks it
  assert.equal(pool.isNewer(base, null), true);
  assert.equal(pool.isNewer(base, {}), true);
  assert.equal(pool.isNewer(null, base), false);
  assert.equal(pool.isNewer({ revision: 'x', updatedAt: 'y' }, {}), false, 'garbled numbers read as 0 = the empty version');
});

test('bumpRoster increments the revision and stamps the injected clock; setRosterVersion stores a push verbatim', async () => {
  const store = memoryStore();
  const pool = createMachinePool({ ...store, now: () => T0 });
  // A pool-less member never writes the file (there is nothing to guard a roster for yet)…
  assert.deepEqual(await pool.bumpRoster('box-a'), { revision: 1, updatedAt: T0, by: 'box-a' });
  assert.equal(store.files.size, 0, 'no pool, no persist');
  // …and once it has a pool the bump is durable and monotone, carrying on from the in-memory
  // revision rather than restarting at 1.
  await pool.ensurePool();
  assert.deepEqual(await pool.bumpRoster('box-a'), { revision: 2, updatedAt: T0, by: 'box-a' });
  assert.deepEqual(await pool.bumpRoster('box-a'), { revision: 3, updatedAt: T0, by: 'box-a' });
  const reloaded = createMachinePool({ ...store, now: () => T0 });
  await reloaded.load();
  assert.deepEqual(reloaded.rosterVersion(), { revision: 3, updatedAt: T0, by: 'box-a' });
  // The receiver side stores the pushed version verbatim — it does NOT re-bump.
  assert.deepEqual(await pool.setRosterVersion({ revision: 9, updatedAt: T0 + 5, by: 'box-z' }),
    { revision: 9, updatedAt: T0 + 5, by: 'box-z' });
  // ensurePool() keeps the roster it already had instead of resetting it.
  const fresh = createMachinePool({ ...store, now: () => T0 });
  await fresh.load();
  await fresh.ensurePool();
  assert.equal(fresh.rosterVersion().revision, 9);
});

// --- the membership set (which targets may be dialled with the pool secret) --------------

// The hub may not send the pool secret to a machine that is not IN the pool —
// a legacy env-token peer 401s it. `members` is the persisted list of the OTHER
// machines in this pool that makes lib/remote-machine-create.js's per-target choice possible.

test('setMembers() normalizes ids and persists only once a pool exists', async () => {
  const store = memoryStore();
  const pool = createMachinePool({ ...store, now: () => T0 });
  await pool.load();
  assert.deepEqual(pool.members(), [], 'a fresh member knows no other machine');
  assert.equal(pool.isMember('box-a'), false);
  assert.equal(pool.isMember(''), false);
  assert.equal(pool.isMember(null), false);
  assert.equal(pool.isMember(undefined), false);
  assert.equal(pool.isMember('   '), false);

  // A pool-less member has nothing to guard yet: the set lives in memory and no file is written.
  assert.deepEqual(await pool.setMembers(['box-a']), ['box-a']);
  assert.equal(store.files.size, 0, 'no pool, no persist');

  await pool.ensurePool();
  // Trimmed, stringified, de-duplicated, empties dropped. setMembers REPLACES (receive semantics).
  assert.deepEqual(await pool.setMembers([' box-b ', 'box-b', '', null, 'box-c']), ['box-b', 'box-c']);
  assert.equal(pool.isMember('box-b'), true);
  assert.equal(pool.isMember('box-c'), true);
  assert.equal(pool.isMember('box-a'), false, 'setMembers replaces, it does not merge');
  assert.deepEqual(JSON.parse(store.files.get(poolFile())).members, ['box-b', 'box-c'], 'the set lands on disk');

  // add/remove are the incremental forms; a blank id and a duplicate are both no-ops.
  assert.deepEqual(await pool.addMember('box-d'), ['box-b', 'box-c', 'box-d']);
  assert.deepEqual(await pool.addMember('box-b'), ['box-b', 'box-c', 'box-d']);
  assert.deepEqual(await pool.addMember('  '), ['box-b', 'box-c', 'box-d']);
  assert.deepEqual(await pool.removeMember('box-c'), ['box-b', 'box-d']);
  assert.deepEqual(await pool.removeMember('nobody'), ['box-b', 'box-d']);
  assert.deepEqual(await pool.removeMember(''), ['box-b', 'box-d']);
  assert.equal(pool.isMember('box-c'), false);

  // …and a non-array reads as "no members" rather than throwing on the boot path.
  assert.deepEqual(await pool.setMembers('box-e'), []);
  assert.deepEqual(await pool.setMembers(await Promise.resolve(['box-b'])), ['box-b']);
});

test('the membership set survives load(), and every writer (rotate/adopt/roster) carries it', async () => {
  const store = memoryStore();
  const pool = createMachinePool({ ...store, now: () => T0 });
  await pool.ensurePool();
  await pool.setMembers(['box-a', 'box-b']);

  // A restart reads the set back (this is the whole point: the per-target choice must not depend on
  // this process having pushed a roster).
  const reloaded = createMachinePool({ ...store, now: () => T0 });
  await reloaded.load();
  assert.deepEqual(reloaded.members(), ['box-a', 'box-b']);
  assert.equal(reloaded.isMember('box-a'), true);
  assert.equal(reloaded.isMember('box-other'), false);

  // Every writer keeps it: minting a new secret must not silently un-member the pool.
  await reloaded.rotate();
  assert.deepEqual(reloaded.members(), ['box-a', 'box-b'], 'rotate keeps the members');
  assert.deepEqual(JSON.parse(store.files.get(poolFile())).members, ['box-a', 'box-b']);
  await reloaded.acceptRotation({ token: `${TOKEN_PREFIX}zzzzzzzzzzzz.Zm9vYmFyYmF6cXV1eAAA-_9rotated0000000000000000` });
  assert.deepEqual(reloaded.members(), ['box-a', 'box-b'], 'acceptRotation keeps the members');
  await reloaded.bumpRoster('box-a');
  assert.deepEqual(reloaded.members(), ['box-a', 'box-b'], 'bumpRoster keeps the members');
  await reloaded.setRosterVersion({ revision: 9, updatedAt: T0, by: 'box-z' });
  assert.deepEqual(reloaded.members(), ['box-a', 'box-b'], 'setRosterVersion keeps the members');

  // adopt() (join) takes the hub's list, replacing whatever this box had.
  const joined = createMachinePool({ ...store, now: () => T0 });
  await joined.load();
  await joined.adopt({
    token: `${TOKEN_PREFIX}qqqqqqqqqqqq.Zm9vYmFyYmF6cXV1eAAA-_9joined00000000000000000`,
    roster: { revision: 4, updatedAt: T0, by: 'box-hub' },
    members: ['box-hub', ' box-x '],
  });
  assert.deepEqual(joined.members(), ['box-hub', 'box-x'], 'the hub\'s membership set is stored (normalized)');
  assert.equal(joined.isMember('box-a'), false);
  // A caller that sends no members at all joins an empty-pool view rather than inheriting stale ids.
  await joined.adopt({ token: `${TOKEN_PREFIX}qqqqqqqqqqqq.Zm9vYmFyYmF6cXV1eAAA-_9joined00000000000000000` });
  assert.deepEqual(joined.members(), []);
});

test('leave() drops the membership set with the secret', async () => {
  const mine = createMachinePool({ now: () => T0 });
  fs.rmSync(poolFile(), { force: true });
  const token = await mine.ensurePool();
  await mine.setMembers(['box-a', 'box-b']);
  assert.deepEqual(mine.members(), ['box-a', 'box-b']);
  await mine.leave();
  assert.equal(mine.hasPool(), false);
  assert.deepEqual(mine.members(), [], 'a left member dials nobody with anything');
  assert.equal(mine.isMember('box-a'), false);
  const fresh = createMachinePool({ now: () => T0 });
  await fresh.load();
  assert.deepEqual(fresh.members(), []);
  assert.equal(fresh.verify(token), false);
  // Restore what the file-scoped cases above expect.
  writePoolFile(POOL_TOKEN);
  await getMachinePool().load();
});

// --- the file itself ------------------------------------------------------------------

test('machine-pool.json is written atomically with mode 0600 and reads back through load()', async () => {
  const mine = createMachinePool({ now: () => T0 });
  fs.rmSync(poolFile(), { force: true });
  await mine.ensurePool();
  const stat = fs.statSync(poolFile());
  assert.equal(stat.mode & 0o777, 0o600, 'the pool secret is owner-only on disk');
  const written = JSON.parse(fs.readFileSync(poolFile(), 'utf8'));
  assert.match(written.token, /^ctmpool1_/);
  // H-7-adjacent: the atomic writer leaves no temp file behind in the data dir.
  assert.deepEqual(fs.readdirSync(tmpDir).filter((name) => name.includes('.tmp')), []);
  // A second process (the boot path) sees the same token.
  const other = createMachinePool({ now: () => T0 });
  await other.load();
  assert.equal(other.hasPool(), true);
  assert.equal(other.token(), mine.token());
  assert.equal(other.poolId(), mine.poolId());
  assert.equal(other.verify(mine.token()), true);
  // Re-running ensurePool() on a member that already has a pool is idempotent (the pool is
  // minted ONCE, at the first pairing).
  assert.equal(await mine.ensurePool(), written.token);
});

test('leave() deletes the file, and a pool-less member refuses every bearer', async () => {
  const mine = createMachinePool({ now: () => T0 });
  fs.rmSync(poolFile(), { force: true });
  const token = await mine.ensurePool();
  fs.writeFileSync(poolFile(), JSON.stringify({ version: 1, token, previous: null, roster: { revision: 3, updatedAt: T0, by: 'box-a' } }));
  await mine.leave();
  assert.equal(mine.hasPool(), false);
  assert.equal(mine.token(), '');
  assert.equal(mine.poolId(), '');
  assert.equal(mine.verify(token), false);
  assert.equal(fs.existsSync(poolFile()), false, 'the pool file is gone');
  // Leaving twice is not an error (ENOENT is the expected second case).
  await mine.leave();
  const fresh = createMachinePool({ now: () => T0 });
  await fresh.load();
  assert.equal(fresh.hasPool(), false);
  assert.equal(fresh.verify(token), false);
  // Restore the file the auth-branch cases above rely on, should node:test reorder within the file.
  writePoolFile(POOL_TOKEN);
  await getMachinePool().load();
});

test('a garbled or non-pool file reads as "no pool" instead of breaking boot', async () => {
  fs.writeFileSync(poolFile(), '{not json');
  const garbled = createMachinePool({ now: () => T0 });
  await garbled.load();
  assert.equal(garbled.hasPool(), false);
  fs.writeFileSync(poolFile(), JSON.stringify({ version: 1, token: 'env-style-token', previous: null }));
  const wrongPrefix = createMachinePool({ now: () => T0 });
  await wrongPrefix.load();
  assert.equal(wrongPrefix.hasPool(), false, 'a non-ctmpool1_ file is not this store');
  writePoolFile(POOL_TOKEN);
  await getMachinePool().load();
  assert.equal(getMachinePool().verify(POOL_TOKEN), true);
});

test('the singleton getMachinePool() is stable and LEAF (no machine-registry / create / hosted-sync require)', () => {
  assert.equal(getMachinePool(), getMachinePool(), 'one process-wide instance');
  const source = fs.readFileSync(require.resolve('../lib/machine-pool.js'), 'utf8');
  for (const forbidden of ['./machine-registry', './remote-machine-create', './hosted-sync-worker', '../db-owner-client']) {
    assert.equal(source.includes(`require('${forbidden}')`), false, `lib/machine-pool.js must not require ${forbidden}`);
  }
});

// Self URLs: a pairing string must advertise a dialable host address, never the bare network or
// broadcast address of an interface. A network or broadcast address is never a host a peer can dial;
// only real host addresses may be advertised.
test('isDialableIPv4 drops network and broadcast addresses, keeps host, /31 and /32 addresses', () => {
  const { isDialableIPv4 } = require('../lib/api/machine-pool');
  assert.equal(isDialableIPv4('192.0.2.0', '255.255.255.0'), false, 'the network address of a /24');
  assert.equal(isDialableIPv4('198.18.0.255', '255.255.252.0'), true, 'a host inside a /22 that ends in .255');
  assert.equal(isDialableIPv4('198.18.3.255', '255.255.252.0'), false, 'the /22 broadcast');
  assert.equal(isDialableIPv4('198.18.0.0', '255.255.252.0'), false, 'the /22 network address');
  assert.equal(isDialableIPv4('198.18.2.1', '255.255.252.0'), true, 'a host on the /22');
  assert.equal(isDialableIPv4('198.51.100.5', '255.255.254.0'), true);
  assert.equal(isDialableIPv4('192.0.2.1', '255.255.255.255'), true, 'a /32');
  assert.equal(isDialableIPv4('192.0.2.0', '255.255.255.254'), true, 'a /31 has no network address');
  assert.equal(isDialableIPv4('not-an-ip', '255.255.255.0'), false);
});

// --- the join/remove meta-test and the brute-force loop ---------------------------------
//
// This is the join/remove meta-test.
//
// The 50-cycle loop runs at MODULE level with an injected clock, because the real thing cannot be looped
// in a test: its `machine_pair` bucket is 5/min burst 5 (lib/auth-rate-limit.js:25-31) and
// ROTATION_GRACE_MS is 600 000 ms (lib/machine-pool.js:26), so 50 cycles would be 50 real minutes of
// sleeps against live servers. The wire-level legs already exist elsewhere and are NOT re-proved here:
// tests-integration/machine-pool-pairing.test.js (six servers: offer → join → remove → rotate, plus the
// 429 bucket at:510) and tests-integration/machine-pool-routes.test.js:329 (the one-hop refusal
// calls, pinned there as well).
//
// Three members A, B, C: each a real createMachinePool over a REAL file in its own temp dir (created in
// before(), removed in after()), plus, on the box side, a createMachinePairing over an in-memory DB.
// HTTP is replaced by direct calls between them. Every helper below names the handler lines it mirrors
// and calls the module methods in the handlers' order; nothing here re-implements module logic.

let poolRoot = '';
test.before(() => {
  poolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-machine-pool-'));
});
test.after(() => {
  try { fs.rmSync(poolRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

/**
 * One member's in-memory DB: lib/machine-pairing.js's four offer ops plus the registry ops the two
 * handlers call. The offer ops answer the same shape db.js does — `listLivePairingOffers` returns LIVE
 * rows only (not redeemed, not expired), so the liveness predicate under test is this store's.
 * `replaceRosterMachines` mirrors db.js:8288: upsert every listed member, delete only ids from
 * `removable` that are absent from the push, never self.
 */
function createWorldDb() {
  const offers = [];
  const rows = [];
  const upsert = async ({ instanceId, url = '', urls = [] } = {}) => {
    const existing = rows.find((row) => row.instanceId === instanceId);
    if (existing) {
      existing.url = url;
      existing.urls = [...urls];
      return 1;
    }
    rows.push({ instanceId, url, urls: [...urls] });
    return 1;
  };
  const remove = async (instanceId) => {
    const before = rows.length;
    const kept = rows.filter((row) => row.instanceId !== instanceId);
    rows.length = 0;
    rows.push(...kept);
    return before - kept.length;
  };
  return {
    offers,
    rows,
    async listLivePairingOffers({ at = 0 } = {}) {
      return offers
        .filter((offer) => offer.redeemedAt === null && offer.expiresAt > at)
        .map((offer) => ({ id: offer.id, codeHash: offer.codeHash, createdAt: offer.createdAt, expiresAt: offer.expiresAt }));
    },
    async insertPairingOffer({ id, codeHash, createdAt = 0, expiresAt = 0 } = {}) {
      offers.push({ id, codeHash, createdAt, expiresAt, redeemedAt: null, redeemedBy: null });
      return 1;
    },
    async markPairingOfferRedeemed({ id, at = 0, redeemedBy = '' } = {}) {
      const offer = offers.find((row) => row.id === id && row.redeemedAt === null);
      if (!offer) return 0;
      offer.redeemedAt = at;
      offer.redeemedBy = redeemedBy;
      return 1;
    },
    async burnLivePairingOffers({ at = 0 } = {}) {
      let burned = 0;
      for (const offer of offers) {
        if (offer.redeemedAt === null && offer.expiresAt > at) {
          offer.redeemedAt = at;
          offer.redeemedBy = 'burned';
          burned += 1;
        }
      }
      return burned;
    },
    listMachineRows() {
      return rows.map((row) => ({ ...row, urls: [...row.urls] }));
    },
    upsertMachineRow: upsert,
    deleteMachineRow: remove,
    async deleteAllMachineRows() {
      const count = rows.length;
      rows.length = 0;
      return count;
    },
    async replaceRosterMachines({ members = [], selfInstanceId = '', removable = [] } = {}) {
      const self = String(selfInstanceId || '');
      const listed = [];
      const seen = new Set();
      for (const member of Array.isArray(members) ? members : []) {
        const instanceId = String((member && member.instanceId) || '').trim();
        if (!instanceId || instanceId === self || seen.has(instanceId)) continue;
        const urls = (Array.isArray(member.urls) ? member.urls : []).map((url) => String(url || '')).filter(Boolean);
        if (!urls.length) continue;
        seen.add(instanceId);
        listed.push({ instanceId, url: urls[0], urls });
      }
      let upserted = 0;
      for (const row of listed) upserted += await upsert(row);
      let deleted = 0;
      // A blank `self` means identity is not ready — delete nothing (db.js:8314-8320).
      if (self) {
        for (const raw of Array.isArray(removable) ? removable : []) {
          const id = String(raw || '');
          if (id && id !== self && !seen.has(id)) deleted += await remove(id);
        }
      }
      return { upserted, deleted };
    },
  };
}

/** Three members, one shared injected clock (advanced explicitly; never a wall-clock read). */
function createHarness() {
  const clock = { t: T0 };
  const member = (id) => {
    const dir = path.join(poolRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'machine-pool.json');
    const db = createWorldDb();
    const pool = createMachinePool({
      now: () => clock.t,
      // lib/machine-pool.js resolves its file from lib/data-dir.js's process-global CTM_DATA_DIR on every
      // call (lib/machine-pool.js:32-34), so three members in ONE process cannot each be handed their own
      // dir by the module. The injected reader/writer re-base the module's path onto this member's dir
      // (basename kept, directory swapping): real files, real dirs, one process, no env churn between
      // members — the clock-free pattern the cases above already use, with a file instead of a Map.
      readFile: (p) => fs.promises.readFile(path.join(dir, path.basename(p)), 'utf8'),
      writeFileAtomic: async (p, data) => {
        await fs.promises.writeFile(path.join(dir, path.basename(p)), String(data), { mode: 0o600 });
      },
    });
    return {
      id,
      dir,
      file,
      url: `http://${id}.test:3556`,
      db,
      pool,
      pairing: createMachinePairing({ db, now: () => clock.t }),
    };
  };
  const a = member('box-a');
  const b = member('box-b');
  const c = member('box-c');
  const index = new Map([[a.id, a], [b.id, b], [c.id, c]]);
  return { clock, a, b, c, byId: (id) => index.get(String(id)) || null };
}

/** lib/api/machine-pool.js:155-166 rosterMembers(): every POOL MEMBER this machine holds, then SELF
 * last. The registry rows normally supply the URLs; this harness has no probe sweep, so each
 * entry carries its member's synthetic dial URL. */
function rosterEntries(h, member) {
  const entries = member.pool.members().map((id) => ({ instanceId: id, urls: [h.byId(id).url] }));
  if (!entries.some((entry) => entry.instanceId === member.id)) entries.push({ instanceId: member.id, urls: [member.url] });
  return entries;
}

/** The triple {revision, updatedAt, by} plus this machine's own id — the pool MEMBER SET the
 * roster-equality assertion compares, since every member stores the roster MINUS itself.*/
function rosterIds(member) {
  return [...member.pool.members(), member.id].sort();
}

/**
 * POST /api/machine-pairing/join — lib/api/machine-pairing.js:212-273, the BOX side (F1: pre-auth, so
 * the code and the body's token are the whole credential). The `machine_pair` rate bucket (:214) is the
 * integration test's turf: its 5/min burst is exactly why this loop is module-level.
 */
async function boxJoin(box, { code, token, version, members }) {
  if (!String(token || '').trim().startsWith(TOKEN_PREFIX)) return { ok: false, status: 400, error: 'pool_token_invalid' }; // :222-223
  // F4 (:230-232): a box that already belongs to somebody is not adoptable, and the check runs BEFORE
  // the redeem so the attempt cannot spend a code.
  if (box.pool.hasPool() && box.pool.members().length > 0) return { ok: false, status: 409, error: 'pool_member_exists' };
  const redeemed = await box.pairing.redeem(code, { by: box.id }); // :236
  if (!redeemed || !redeemed.ok) return { ok: false, status: 410, error: 'pairing_code_invalid' }; // :237
  // (242): the membership set BEFORE the adopt — replaceRosterMachines may only delete rows for
  // machines that were pool members.
  const removable = box.pool.members();
  const entries = (Array.isArray(members) ? members : []) // :249-256
    .map((entry) => ({
      instanceId: String((entry && (entry.instanceId || entry.instance_id)) || '').trim(),
      urls: (Array.isArray(entry && entry.urls) ? entry.urls : []).map((url) => String(url || '').trim()).filter(Boolean),
    }))
    .filter((entry) => entry.instanceId && entry.instanceId !== box.id);
  await box.pool.adopt({ token, roster: version, members: entries.map((entry) => entry.instanceId) }); // :258
  await box.db.replaceRosterMachines({ members: entries, selfInstanceId: box.id, removable }); // :259
  await box.pairing.burnAll(); // :266 F4 — every other live code on this box dies with the join
  return { ok: true, status: 201, instanceId: box.id, urls: [box.url] };
}

/**
 * POST /api/machines/pair — lib/api/machines.js:281-391 (the MEMBER side). Steps 1-2 (parse the pairing
 * string, identity-probe the candidates; :289-324) are the wire leg that tests/machine-pairing.test.js's
 * F1 case owns; the harness hands the box the code directly. Everything from :326 on is mirrored below.
 */
async function pairWith(h, member, box, code) {
  const token = await member.pool.ensurePool(); // 330 — the first pairing mints the pool
  const version = await member.pool.bumpRoster(member.id); // :336
  const entries = [ // :337-340 — the pool members we already hold, plus the box itself
    ...rosterEntries(h, member).filter((entry) => entry.instanceId !== box.id),
    { instanceId: box.id, urls: [box.url] },
  ];
  // :350-354 — NO Authorization header (F1): the join is the pre-auth act that establishes the
  // credential on that box, so there is nothing meaningful to present.
  const join = await boxJoin(box, { code, token, version, members: entries });
  if (!join.ok) return join;
  await member.db.upsertMachineRow({ instanceId: box.id, url: box.url, urls: [box.url] }); // :369-374
  await member.pool.addMember(box.id); // :375
  // :381-389 — push the roster to every OTHER member (the box just received the same set inside the
  // join, so it is skipped), best-effort, with this member's pool secret as the bearer.
  const roster = rosterEntries(h, member);
  const pushed = [];
  const unreachable = [];
  for (const entry of roster.filter((row) => row.instanceId !== member.id && row.instanceId !== box.id)) {
    const result = await postRoster(h.byId(entry.instanceId), { version, members: roster }, member.pool.token());
    if (result.status === 200 && result.applied) pushed.push(entry.instanceId);
    else unreachable.push(entry.instanceId);
  }
  return { ok: true, status: 201, pushed, unreachable, token };
}

/**
 * POST /api/pool/roster — lib/api/machine-pool.js:193-221, receive side. The peer-only gate (:193) is
 * the auth wall's business; the CURRENT-secret gate (195 →:87-93) is the one this loop exists to
 * prove, so it is modelled first.
 */
async function postRoster(target, body, bearer) {
  if (!target.pool.isCurrent(bearer)) return { status: 403, error: 'pool_secret_stale' };
  const version = (body && body.version) || {};
  const current = target.pool.rosterVersion();
  if (!target.pool.isNewer(version, current)) return { status: 200, ok: true, applied: false, version: current };
  const pushed = Array.isArray(body && body.members) ? body.members : [];
  const removable = target.pool.members();
  const result = await target.db.replaceRosterMachines({ members: pushed, selfInstanceId: target.id, removable });
  await target.pool.setRosterVersion(version);
  // The pushed roster IS this member's membership set, less itself.
  await target.pool.setMembers(pushed.map((row) => String((row && row.instanceId) || '')).filter((id) => id && id !== target.id));
  return { status: 200, ok: true, applied: true, version: target.pool.rosterVersion(), ...result };
}

/** POST /api/pool/rotate — lib/api/machine-pool.js:223-238, receive side. Same gate as the roster.*/
async function postRotate(target, body, bearer) {
  if (!target.pool.isCurrent(bearer)) return { status: 403, error: 'pool_secret_stale' };
  try {
    await target.pool.acceptRotation({ token: body && body.token }); // :232-233
  } catch {
    return { status: 400, error: 'token_required' }; // expected: a non-ctmpool1_ token is a caller bug (400), not a 500
  }
  return { status: 200, ok: true };
}

/**
 * POST /api/machines/:id/remove — lib/api/machines.js:398-442 (remove = rotate). The removed
 * machine is told NOTHING: it keeps the secret no member accepts after the grace.
 */
async function removeFrom(h, member, targetId) {
  const rows = member.db.listMachineRows();
  if (!member.pool.hasPool() || !member.pool.isMember(targetId)) { // :403-410 — a non-member keeps the plain delete
    const removed = await member.db.deleteMachineRow(targetId);
    return { status: 200, removed: Number(removed) || 0, rotated: [], unreachable: [] };
  }
  // :415-418 — capture the OLD credential headers BEFORE rotate(): every remaining member still holds the
  // old secret, so it is the only credential that can authenticate the rotation itself.
  const oldBearer = member.pool.token();
  const removed = await member.db.deleteMachineRow(targetId); // :419
  await member.pool.removeMember(targetId); // :420
  const version = await member.pool.bumpRoster(member.id); // :421
  const roster = rosterEntries(h, member); // :422
  const targets = roster.filter((entry) => entry.instanceId !== member.id); // :423
  // 425-427 — first: the remaining members learn the new membership set while the old secret works.
  for (const entry of targets) {
    await postRoster(h.byId(entry.instanceId), { version, members: roster }, oldBearer);
  }
  // 429-436 — then the secret changes, and each reachable member is told with the OLD credential.
  const newToken = await member.pool.rotate();
  const rotated = [];
  const unreachable = [];
  for (const entry of targets) {
    const result = await postRotate(h.byId(entry.instanceId), { token: newToken }, oldBearer);
    if (result.status === 200) rotated.push(entry.instanceId);
    else unreachable.push(entry.instanceId);
  }
  return { status: 200, removed: Number(removed) || 0, rotated, unreachable, newToken };
}

/**
 * The box-side "re-pair" step: a removed box still holds the old secret, and both the
 * offer route (:165) and the join route (:230) refuse a box that has a pool WITH members, so the operator
 * leaves first — POST /api/pool/leave (lib/api/machine-pool.js:240-248) is leave() + drop the roster rows.
 * lib/machine-pool.js:359-367 unlinks the MODULE-resolved path (getDataDir()/machine-pool.json), which is
 * not any member's file in this harness, so the harness performs the same transition on its OWN file:
 * drop it, then load() — ENOENT means no pool, exactly the state leave() leaves behind. The real unlink
 * is covered by the test "leave() drops the membership set with the secret" above.
 */
async function boxLeaves(box) {
  fs.rmSync(box.file, { force: true });
  await box.pool.load();
  await box.db.deleteAllMachineRows();
  return { status: 200, ok: true };
}

test('50 join/remove cycles leak no offers, refuse the removed member\'s secret after the grace, and keep every roster equal', async () => {
  const h = createHarness();
  const { a, b, c, clock } = h;

  // Setup: A pairs with B against B's own offer (B is the joining box). From here A and B share one pool.
  const setupOffer = await b.pairing.createOffer();
  assert.equal(setupOffer.ok, true, 'the pool-less box mints an offer');
  const setup = await pairWith(h, a, b, setupOffer.code);
  assert.equal(setup.ok, true, `setup join: ${setup.error || ''}`);
  assert.equal(a.pool.token(), b.pool.token(), 'A and B share one secret');
  assert.deepEqual(rosterIds(a), ['box-a', 'box-b']);
  assert.deepEqual(rosterIds(b), ['box-a', 'box-b']);
  assert.deepEqual(a.pool.rosterVersion(), b.pool.rosterVersion(), 'the join handed B the same version');
  assert.equal(await b.pairing.hasLiveOffers(), false, 'the setup join burned B\'s offer too (F4)');

  for (let cycle = 1; cycle <= 50; cycle += 1) {
    const where = `cycle ${cycle}`;

    // 1. The box re-pairs: it was removed last cycle and told nothing, so it leaves first (gate).
    // (Only C is ever the box — A and B pair once, in the setup above — which is why C's own offer
    // count is exactly two per cycle.)
    await boxLeaves(c);
    assert.equal(c.pool.hasPool(), false, `${where}: the box is un-paired before it mints`);
    const offer = await c.pairing.createOffer();
    // A SECOND live code the joining member never mentions (an operator who clicked again, or a browser
    // left open). F4's whole point is that the join kills it: without the burn, a second primary holding
    // a code minted before the join could adopt the box and walk off with the pool secret.
    const stray = await c.pairing.createOffer();
    assert.equal(offer.ok && stray.ok, true, `${where}: the un-paired box mints offers`);
    assert.notEqual(offer.code, stray.code, `${where}: two distinct codes`);
    assert.equal(await c.pairing.hasLiveOffers(), true, `${where}: two live codes`);
    assert.equal(c.db.offers.length, cycle * 2, `${where}: exactly two offers were minted per cycle`);

    // 2. A redeems it: C adopts A's token + membership exactly as the box-side join handler does.
    const joined = await pairWith(h, a, c, offer.code);
    assert.equal(joined.ok, true, `${where}: join ${joined.error || ''}`);
    assert.equal(await c.pairing.hasLiveOffers(), false, `${where}: no offer survives its own join (F4 burnAll)`);
    assert.equal(c.db.offers.filter((row) => row.redeemedAt === null).length, 0, `${where}: no live offer row is left behind`);
    assert.deepEqual(await c.pairing.redeem(stray.code, { by: 'attacker' }), { ok: false, code: 'pairing_code_invalid' },
      `${where}: the code the join never mentioned is dead too`);
    assert.deepEqual([...c.pool.members()].sort(), ['box-a', 'box-b'], `${where}: the box stores the roster less itself`);
    assert.deepEqual(rosterIds(a), ['box-a', 'box-b', 'box-c'], `${where}: A sees the new member`);
    assert.deepEqual(rosterIds(b), ['box-a', 'box-b', 'box-c'], `${where}: B was pushed the same set`);
    assert.deepEqual(a.pool.rosterVersion(), b.pool.rosterVersion(), `${where}: one roster version, two members`);
    assert.deepEqual(a.pool.rosterVersion(), c.pool.rosterVersion(), `${where}: the box adopted the pushed version`);

    // The token C now holds is the pool secret AT THAT MOMENT — after the removal it is the only
    // credential the removed machine has, and the two survivors must stop accepting it.
    const stale = c.pool.token();
    assert.equal(stale, a.pool.token(), `${where}: the box adopted the current secret`);
    assert.equal(stale, b.pool.token(), `${where}: A and B were still on the same secret`);

    // 3. A removes C: roster push without C, then rotate, both under the OLD secret.
    const removal = await removeFrom(h, a, c.id);
    assert.equal(removal.removed, 1, `${where}: one row deleted`);
    assert.deepEqual(removal.rotated, ['box-b'], `${where}: B was reached and rotated`);
    assert.deepEqual(removal.unreachable, [], `${where}: nobody was unreachable`);
    assert.notEqual(a.pool.token(), stale, `${where}: the secret changed on removal`);
    assert.equal(a.pool.token(), b.pool.token(), `${where}: A and B agree on the new secret`);
    assert.equal(a.pool.isMember(c.id), false, `${where}: A dropped the member`);
    assert.equal(b.pool.isMember(c.id), false, `${where}: B dropped the member too`);
    assert.deepEqual(rosterIds(a), ['box-a', 'box-b'], `${where}: C is absent from A`);
    assert.deepEqual(rosterIds(b), ['box-a', 'box-b'], `${where}: C is absent from B`);
    assert.deepEqual(a.pool.rosterVersion(), b.pool.rosterVersion(), `${where}: the removal push kept them equal`);

    // 4. hijack rule, INSIDE the grace: the removed machine's secret still AUTHENTICATES ordinary
    // calls (verify) but is refused for a pool MUTATION (isCurrent) — otherwise C could rotate a
    // remaining member to a token of its own choosing.
    for (const survivor of [a, b]) {
      assert.equal(survivor.pool.verify(stale), true, `${where}: ${survivor.id} still honours the grace secret`);
      assert.equal(survivor.pool.isCurrent(stale), false, `${where}: ${survivor.id} refuses it for mutations`);
      const pushed = await postRoster(survivor, {
        version: { revision: a.pool.rosterVersion().revision + 5, updatedAt: clock.t, by: c.id },
        members: [{ instanceId: c.id, urls: [c.url] }],
      }, stale);
      assert.deepEqual(pushed, { status: 403, error: 'pool_secret_stale' }, `${where}: roster push from the removed box is refused`);
      const rotated = await postRotate(survivor, {
        token: `${TOKEN_PREFIX}zzzzzzzzzzzz.Zm9vYmFyYmF6cXV1eAAA-_9hijack0000000000000000`,
      }, stale);
      assert.deepEqual(rotated, { status: 403, error: 'pool_secret_stale' }, `${where}: rotate from the removed box is refused`);
    }
    // …and the refused pushes changed nothing.
    assert.deepEqual(a.pool.rosterVersion(), b.pool.rosterVersion(), `${where}: a refused push moved no version`);
    assert.equal(a.pool.isMember(c.id), false, `${where}: a refused push added nobody`);

    // 5. Past the grace, nobody accepts the removed machine's token any more…
    clock.t += ROTATION_GRACE_MS; // `until` = rotate-time + grace and verify() tests now() < until, so the deadline itself is over
    // With the flag on the window closes on ACKNOWLEDGEMENT, not on the clock — the wait is
    // for the members PRESENT at the rotation, and this harness never runs the auth path (lib/auth-context.js
    // is what calls noteAck), so drive the acks the window is waiting for. The deadline assertion below
    // then holds for the reason the comment states: `until` is in the past, so nothing can reopen it.
    for (const survivor of [a, b]) {
      for (const waiter of survivor.pool.rotationState().waiting) survivor.pool.noteAck(waiter);
    }
    assert.equal(a.pool.verify(stale), false, `${where}: A refuses C's token after the grace`);
    assert.equal(b.pool.verify(stale), false, `${where}: B refuses C's token after the grace`);
    // …while A and B accept each other's CURRENT token (they are the same secret).
    assert.equal(a.pool.verify(a.pool.token()), true, `${where}: A's current secret works`);
    assert.equal(b.pool.verify(b.pool.token()), true, `${where}: B's current secret works`);
    assert.equal(a.pool.verify(b.pool.token()), true, `${where}: A accepts B`);
    assert.equal(b.pool.verify(a.pool.token()), true, `${where}: B accepts A`);
    // The removed machine still holds its dead secret — it was never told.
    assert.equal(c.pool.token(), stale, `${where}: the removed box still holds the old secret`);
  }

  // After 50 cycles: exactly two offers minted per cycle on the box and none left live; A never mints one
  // (it only ever redeems) and B's single setup offer is long spent. Nothing is left live on any member.
  assert.equal(c.db.offers.length, 100);
  assert.equal(c.db.offers.filter((row) => row.redeemedAt === null).length, 0, 'no leaked offer at any point');
  assert.equal(await c.pairing.hasLiveOffers(), false);
  assert.equal(a.db.offers.length, 0, 'a redeeming member never mints an offer');
  assert.equal(b.db.offers.filter((row) => row.redeemedAt === null).length, 0, 'the setup offer was spent, not left live');
  assert.equal(a.pool.members().length + b.pool.members().length, 2, 'the pool is still exactly A and B');
});

test('abuse: 100 wrong codes burn the live offer after MAX_FAILED_REDEEMS — not even the right code redeems afterwards', async () => {
  // The brute-force loop, module level. The OTHER half of that row — "the rate bucket trips" — is the
  // HTTP leg and is already covered by tests-integration/machine-pool-pairing.test.js:510 (a burst from
  // one address answers 429 rate_limited); it cannot be looped here at all, because lib/auth-rate-limit.js
  // gives `machine_pair` 5/min burst 5, so the 100 attempts below are the pre-bucket worst case: what the
  // offers themselves can take before any limiter is consulted.
  const db = createWorldDb();
  const clock = { t: T0 };
  const store = createMachinePairing({ db, now: () => clock.t });
  const offer = await store.createOffer();
  assert.equal(offer.ok, true);
  const real = normalizeCode(offer.code);

  // A deterministic walk over the alphabet (no CSPRNG, no flake), never equal to the real code.
  let seed = 0x5eed1234;
  const nextWrong = () => {
    for (;;) {
      let code = '';
      while (code.length < CODE_LENGTH) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        code += CODE_ALPHABET[seed % CODE_ALPHABET.length];
      }
      if (code !== real) return code;
    }
  };

  for (let attempt = 1; attempt <= 100; attempt += 1) {
    const result = await store.redeem(nextWrong(), { by: 'brute-force' });
    assert.deepEqual(result, { ok: false, code: 'pairing_code_invalid' }, `attempt ${attempt} must be refused`);
    // The offer survives the first MAX_FAILED_REDEEMS - 1 misses and is burned by the 5th.
    assert.equal(await store.hasLiveOffers(), attempt < MAX_FAILED_REDEEMS, `attempt ${attempt}: liveness`);
  }

  assert.equal(db.offers.every((row) => row.redeemedBy === 'burned'), true, 'the burn claimed every offer');
  // …and no code opens it again — not even the code the box is showing, because the 5 misses consumed the
  // offers the attacker was guessing against, not merely the attempts.
  assert.deepEqual(await store.redeem(offer.code, { by: 'legit' }), { ok: false, code: 'pairing_code_invalid' });
  assert.deepEqual(await store.redeem(real.toLowerCase(), { by: 'legit' }), { ok: false, code: 'pairing_code_invalid' });
  assert.equal(await store.hasLiveOffers(), false);
  // A fresh offer after the burn still works: the burn is not a lockout of the box.
  clock.t = T0 + 1;
  const fresh = await store.createOffer();
  assert.equal(fresh.ok, true, 'the box can mint again after a burn');
  assert.equal((await store.redeem(fresh.code, { by: 'legit' })).ok, true);
});

// ── the `origin_sync` fleet line ────────────────────────────────────────────────
// a box that pulls origin itself
// is never bundled by the hub, so its card shows the box's OWN head/runningSha/originSync rather
// than a hub target. The rule is the shared presenter machineFleetLine (public/js/machine-pool-shared.js),
// which the desktop card ("mpc-fleet") and the phone card ("mp-fleet") both render — so it is pinned
// ONCE here, in the same vm, exactly as public/index.html loads it.
//
// The other reasons are asserted alongside so its second half ("other reasons render unchanged")
// has teeth: the new early branch must not have shadowed any of them.

const SHARED_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'machine-pool-shared.js'), 'utf8');
// The pool module's own 1500-line split: the hub-bridge access surface, loaded by the pages first.
const HUB_BRIDGE_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');

function loadSharedPresenters() {
  // No `timeAgo` global: machineAgoText falls back to its own buckets against Date.now(), which is the
  // production path on the phone (m/app.js loads no js/core/01-util.js). The fixtures stay relative to
  // Date.now() so the buckets are stable.
  const context = vm.createContext({ console });
  vm.runInContext(HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  return context;
}

const SHA_HEAD = 'a'.repeat(40);
const SHA_OTHER = 'b'.repeat(40);

/** A machine row as lib/api/machines.js hands it to the card: build.sha + the hub's `fleet` block. */
function originRow(overrides) {
  const fleet = Object.assign({
    reason: 'origin_sync',
    target: '',
    head: SHA_HEAD,
    runningSha: SHA_HEAD,
    originSync: {
      configured: true,
      follow: true,
      ahead: 0,
      behind: 0,
      fetchedAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
      lastSync: { verdict: 'pulled', at: new Date(Date.now() - 90 * 60 * 1000).toISOString() },
    },
  }, (overrides && overrides.fleet) || {});
  return Object.assign({
    instanceId: 'box-1',
    displayName: 'Box One',
    build: { sha: SHA_HEAD, version: '1.2.3', release: 'git' },
    fleet,
  }, (overrides && overrides.machine) || {});
}

test('origin_sync — a new build on disk outranks the counts', () => {
  const c = loadSharedPresenters();
  const line = c.machineFleetLine(originRow({ fleet: { head: SHA_OTHER, runningSha: SHA_HEAD } }));
  assert.strictEqual(line.text, 'New build on disk — restarts when idle');
  assert.strictEqual(line.tone, 'pending');
});

test('origin_sync — behind origin is the pull state', () => {
  const c = loadSharedPresenters();
  const line = c.machineFleetLine(originRow({ fleet: { originSync: { configured: true, ahead: 0, behind: 3, lastSync: null } } }));
  assert.strictEqual(line.text, '3 behind origin — pulls within 15 min');
  assert.strictEqual(line.tone, 'pending');
});

test('origin_sync — ahead of origin waits on land sync publishing', () => {
  const c = loadSharedPresenters();
  const line = c.machineFleetLine(originRow({ fleet: { originSync: { configured: true, ahead: 2, behind: 0, lastSync: null } } }));
  assert.strictEqual(line.text, '2 unpublished — land sync publishes them');
  assert.strictEqual(line.tone, 'pending');
});

test('origin_sync — level with origin is the ok state, and the tooltip names the box', () => {
  const c = loadSharedPresenters();
  const line = c.machineFleetLine(originRow());
  assert.strictEqual(line.text, 'In sync with origin · aaaaaaa');
  assert.strictEqual(line.tone, 'ok');
  assert.strictEqual(line.title, 'running aaaaaaa · origin ahead/behind 0/0 · last sync pulled 1h ago');
});

test('origin_sync — an unknown count reads "—", never a fabricated 0, and a missing verdict says never', () => {
  const c = loadSharedPresenters();
  const line = c.machineFleetLine(originRow({
    fleet: { originSync: { configured: true, ahead: null, behind: '', lastSync: null } },
  }));
  // Both counts absent is NOT "In sync" —
  // an unknown position reads "origin position unknown" (unknown is absent, never a number).
  assert.strictEqual(line.text, 'origin position unknown · aaaaaaa');
  assert.strictEqual(line.tone, 'muted');
  assert.strictEqual(line.title, 'running aaaaaaa · origin ahead/behind —/— · last sync never');
});

test('origin_sync — the row still renders when the hub sent no head/runningSha', () => {
  const c = loadSharedPresenters();
  const line = c.machineFleetLine(originRow({ fleet: { head: null, runningSha: '', originSync: { configured: true, ahead: 0, behind: 1 } } }));
  assert.strictEqual(line.text, '1 behind origin — pulls within 15 min', 'no running sha ⇒ no head comparison, the counts still speak');
  assert.strictEqual(line.title, 'running unknown · origin ahead/behind 0/1 · last sync never');
});

test('the other reasons render exactly as before (the new branch shadowed none of them)', () => {
  const c = loadSharedPresenters();
  const row = (fleet) => ({ instanceId: 'box-2', displayName: 'Box Two', build: { sha: 'abcdef1234567' }, fleet });
  const T = '9999999aaaa';

  assert.strictEqual(c.machineFleetLine(row({ reason: 'current', target: T })).text, 'Up to date · abcdef1');
  assert.strictEqual(c.machineFleetLine(row({ reason: 'current', target: T })).tone, 'ok');
  assert.strictEqual(c.machineFleetLine(row({ reason: 'restart_pending', target: T })).text, 'New build on disk — restarts when idle');
  assert.strictEqual(c.machineFleetLine(row({ reason: 'busy', target: T })).text, 'Behind — waits for idle sessions');
  assert.strictEqual(c.machineFleetLine(row({ reason: 'not_main', target: T })).text, 'Not on main — not auto-updated');
  assert.strictEqual(c.machineFleetLine(row({ reason: 'not_main', target: T })).tone, 'muted');
  // The two reasons that render nothing are still nothing — in particular a hub row whose reason is
  // absent, and one that carries an originSync block but is NOT the origin_sync reason.
  assert.strictEqual(c.machineFleetLine(row({ reason: 'unreachable', target: T })), null);
  assert.strictEqual(c.machineFleetLine(row({ reason: 'something-new', target: T })), null);
  assert.strictEqual(c.machineFleetLine(row({ reason: 'busy', target: T, originSync: { configured: true, ahead: 5, behind: 0 } })).text,
    'Behind — waits for idle sessions', 'originSync only changes the line under the origin_sync reason');
});

// ── the Memory and CTM card facts ────────────────────────────────────────
// The shared
// formatters are pinned here ONCE, in the same vm both cards load, exactly as the fleet line above.

const GB = 1024 * 1024 * 1024;

test('a legacy history then an in-use-v2 history is 10 gaps then 5 numbers', () => {
  const c = loadSharedPresenters();
  const history = [];
  for (let i = 0; i < 10; i += 1) history.push({ memUsedBytes: 90 * GB, memTotalBytes: 100 * GB });
  for (let i = 0; i < 5; i += 1) history.push({ memBasis: 'in-use-v2', memUsedBytes: 60 * GB, memTotalBytes: 100 * GB });
  const series = JSON.parse(JSON.stringify(c.machineMemSeries(history)));
  assert.deepStrictEqual(series, [null, null, null, null, null, null, null, null, null, null, 60, 60, 60, 60, 60]);
  // An all-legacy history (every row before the upgrade) still draws: undefined is its own basis.
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(c.machineMemSeries([{ memUsedBytes: 90 * GB, memTotalBytes: 100 * GB }]))),
    [90],
  );
  // The other direction is a gap too — a NEWER legacy row leaves the in-use-v2 rows behind it as gaps.
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(c.machineMemSeries([
      { memBasis: 'in-use-v2', memUsedBytes: 60 * GB, memTotalBytes: 100 * GB },
      { memUsedBytes: 90 * GB, memTotalBytes: 100 * GB },
    ]))),
    [null, 90],
  );
});

test('the Memory fact prints the in-use pair, the pressure word only when it is warn/critical', () => {
  const c = loadSharedPresenters();
  const sample = (extra) => Object.assign({ memUsedBytes: 40 * GB, memTotalBytes: 64 * GB }, extra);
  assert.strictEqual(c.machineMemoryText(sample({})), '40 GB / 64 GB');
  assert.strictEqual(c.machineMemoryText(sample({ memPressure: 'normal' })), '40 GB / 64 GB');
  assert.strictEqual(c.machineMemoryText(sample({ memPressure: 'warn' })), '40 GB / 64 GB · pressure warn');
  assert.strictEqual(c.machineMemoryText(sample({ memPressure: 'critical' })), '40 GB / 64 GB · pressure critical');
  // A field the row does not carry renders NOTHING — never "0 B" / "0 GB".
  assert.strictEqual(c.machineMemoryText({}), '');
  assert.strictEqual(c.machineMemoryText({ memUsedBytes: 40 * GB }), '');
  assert.strictEqual(c.machineMemoryText({ memTotalBytes: 64 * GB }), '');
  assert.strictEqual(c.machineMemoryText(null), '');
});

test('the Memory title names what is counted and what is not, and drops the second sentence', () => {
  const c = loadSharedPresenters();
  assert.strictEqual(
    c.machineMemoryTitle({ memReclaimableBytes: 6 * GB }),
    'In use by apps and the kernel (macOS: active + wired + compressed; Linux: total − available). 6.0 GB reclaimable (inactive/cache) is not counted.',
  );
  assert.strictEqual(c.machineMemoryTitle({ memReclaimableBytes: null }), 'In use by apps and the kernel (macOS: active + wired + compressed; Linux: total − available).');
  assert.strictEqual(c.machineMemoryTitle({}), 'In use by apps and the kernel (macOS: active + wired + compressed; Linux: total − available).', 'an absent field is the null case');
});

test('the CTM fact is cores · rss, "—" for unknown cores, and empty when the row has no ctm', () => {
  const c = loadSharedPresenters();
  assert.strictEqual(c.machineCtmText({ ctm: { rssBytes: 4.25 * GB, cores: 3.125 } }), '3.1 cores · 4.3 GB');
  assert.strictEqual(c.machineCtmText({ ctm: { rssBytes: 4.25 * GB, cores: null } }), '— cores · 4.3 GB');
  assert.strictEqual(c.machineCtmText({ ctm: { rssBytes: null, cores: 2 } }), '');
  assert.strictEqual(c.machineCtmText({}), '');
  assert.strictEqual(c.machineCtmText(null), '');

  assert.strictEqual(
    c.machineCtmTitle({ ctm: { coresBy: { agents: 1.94, tests: 0.8, dev: 0, server: 0.44 } } }),
    'agents 1.9 · tests 0.8 · dev 0.0 · server 0.4 cores; RSS sum over CTM + session process trees',
  );
  assert.strictEqual(c.machineCtmTitle({ ctm: { coresBy: null } }), 'RSS sum over CTM + session process trees');
  assert.strictEqual(c.machineCtmTitle({}), '');
});

// ── the collapsed, clearable access log ───────────────────────────────────

/** A document stub with exactly what machineAuditBind binds: capture 'toggle' and capture 'click'. */
function makeAuditDoc() {
  const listeners = { toggle: [], click: [] };
  return {
    listeners,
    doc: { addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); } },
  };
}

function loadSharedAudit(options) {
  const opts = options || {};
  const context = { console, confirm: () => !!opts.confirm };
  vm.createContext(context);
  vm.runInContext(HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  return context;
}

const auditRows = (n, extra) => Array.from({ length: n }, (_, i) => Object.assign({
  at: T0 - (i + 1) * 1000, machineId: 'box-1', callerSessionId: 'cafe9999bb', op: 'exec', ok: true, code: '',
}, extra ? extra(i) : {}));

test('the summary sentence table', () => {
  const c = loadSharedPresenters();
  assert.strictEqual(c.machineAuditSummaryText(undefined, T0), 'Access log · no access yet');
  assert.strictEqual(c.machineAuditSummaryText({}, T0), 'Access log · no access yet');
  assert.strictEqual(c.machineAuditSummaryText({ calls24h: 3, fails24h: 0, lastAt: null, clearedAt: null }, T0),
    'Access log · no access yet');
  // clearedAt newer than lastAt — or lastAt absent — is the cleared sentence.
  assert.strictEqual(c.machineAuditSummaryText({ calls24h: 3, fails24h: 0, lastAt: T0 - 120000, clearedAt: T0 - 60000 }, T0),
    'Access log · history cleared 1m ago');
  assert.strictEqual(c.machineAuditSummaryText({ calls24h: 0, fails24h: 0, lastAt: null, clearedAt: T0 - 3600000 }, T0),
    'Access log · history cleared 1h ago');
  // Otherwise the counts; the failure count is dropped when there were none.
  assert.strictEqual(c.machineAuditSummaryText({ calls24h: 142, fails24h: 2, lastAt: T0 - 120000 }, T0),
    'Access log · 142 calls in 24 h · 2 failed · last 2m ago');
  assert.strictEqual(c.machineAuditSummaryText({ calls24h: 142, fails24h: 0, lastAt: T0 - 120000 }, T0),
    'Access log · 142 calls in 24 h · last 2m ago');
  // An older clear never hides the calls that followed it.: the count is singular at 1.
  assert.strictEqual(c.machineAuditSummaryText({ calls24h: 1, fails24h: 0, lastAt: T0 - 1000, clearedAt: T0 - 5000 }, T0),
    'Access log · 1 call in 24 h · last 1s ago');
  // The hub's tool-list poll tally rides right after the call count — plural, then singular, then
  // absent at zero (an older hub sends no `polls24h` at all, which is the same as zero).
  assert.strictEqual(c.machineAuditSummaryText({ calls24h: 3, fails24h: 0, lastAt: T0 - 60000, polls24h: 100 }, T0),
    'Access log · 3 calls in 24 h · 100 tool-list checks · last 1m ago');
  assert.strictEqual(c.machineAuditSummaryText({ calls24h: 1, fails24h: 0, lastAt: T0 - 1000, polls24h: 1 }, T0),
    'Access log · 1 call in 24 h · 1 tool-list check · last 1s ago');
  assert.strictEqual(c.machineAuditSummaryText({ calls24h: 2, fails24h: 0, lastAt: T0 - 1000, polls24h: 0 }, T0),
    'Access log · 2 calls in 24 h · last 1s ago');
  assert.strictEqual(c.machineAuditPollsPart(c.machineAuditSummaryFields({ calls24h: 2, fails24h: 0, lastAt: T0 - 1000 }, T0)), '',
    'no tally, no segment');
});

test('consecutive equal rows collapse into one line ending "× N"', () => {
  const c = loadSharedPresenters();
  // 5 polls from one session, all ok: ONE line, the newest row's age.
  const polls = Array.from({ length: 5 }, (_, i) => ({
    at: T0 - i * 1000, machineId: 'box-1', callerSessionId: 'cafe9999bb', op: 'mcp.list', ok: true, code: '',
  }));
  const summary = { calls24h: 3, fails24h: 0, lastAt: T0 - 1000, polls24h: 100 };
  const html = c.machineAuditSectionHtml('box-1', polls, summary, T0);
  assert.strictEqual((html.match(/data-audit-ok=/g) || []).length, 1, 'five rows are ONE line');
  assert.match(html, /mcp\.list · cafe9999 · ok · 0s ago × 5<\/span>/);
  assert.match(html, /Access log · 3 calls in 24 h · 100 tool-list checks · last 1s ago/);

  // A different verdict, a different session or a different op STARTS A NEW line, and the run has to
  // be consecutive: ok, fail, ok is three lines, never one.
  const mixed = [
    { at: T0 - 1000, callerSessionId: 'cafe9999bb', op: 'exec', ok: true, code: '' },
    { at: T0 - 2000, callerSessionId: 'cafe9999bb', op: 'exec', ok: false, code: 'denied' },
    { at: T0 - 3000, callerSessionId: 'cafe9999bb', op: 'exec', ok: true, code: '' },
    { at: T0 - 4000, callerSessionId: 'beef1111aa', op: 'exec', ok: true, code: '' },
    { at: T0 - 5000, callerSessionId: 'beef1111aa', op: 'exec', ok: true, code: '' },
  ];
  const mixedHtml = c.machineAuditSectionHtml('box-1', mixed, summary, T0);
  assert.strictEqual((mixedHtml.match(/data-audit-ok=/g) || []).length, 4, 'ok, fail, ok, then the other session');
  assert.match(mixedHtml, /exec · beef1111 · ok · 4s ago × 2<\/span>/, 'the trailing pair is the grouped one');

  // The 20-row cap is applied AFTER grouping: 40 identical polls are ONE line, not twenty.
  const forty = Array.from({ length: 40 }, (_, i) => ({
    at: T0 - i * 1000, callerSessionId: 'cafe9999bb', op: 'exec', ok: true, code: '',
  }));
  const fortyHtml = c.machineAuditSectionHtml('box-1', forty, summary, T0);
  assert.strictEqual((fortyHtml.match(/data-audit-ok=/g) || []).length, 1);
  assert.match(fortyHtml, /× 40<\/span>/);
  // ...and 25 alternating lines are still capped at the shared 20-row limit.
  const alternating = Array.from({ length: 25 }, (_, i) => ({
    at: T0 - i * 1000, callerSessionId: 'cafe9999bb', op: 'exec', ok: i % 2 === 0, code: i % 2 === 0 ? '' : 'denied',
  }));
  const capped = c.machineAuditSectionHtml('box-1', alternating, summary, T0);
  assert.strictEqual((capped.match(/data-audit-ok=/g) || []).length, 20, 'the cap counts LINES, after grouping');
});

test('the phone renders the same grouped line and the same summary (public/m, shared html)', () => {
  const c = loadSharedPresenters();
  const rows = Array.from({ length: 5 }, (_, i) => ({
    at: T0 - i * 1000, machineId: 'box-1', callerSessionId: 'cafe9999bb', op: 'mcp.list', ok: true, code: '',
  }));
  const html = c.machineAuditSectionHtml('box-1', rows, { calls24h: 3, fails24h: 0, lastAt: T0 - 1000, polls24h: 100 }, T0,
    { esc: c.machineEscape, classes: c.MACHINE_ACCESS_CLASSES_PHONE });
  assert.match(html, /^<details class="mp-audit-log" data-audit-for="box-1">/);
  assert.match(html, /class="mp-access-row mp-access-audit" data-audit-ok="true"/);
  assert.match(html, /mcp\.list · cafe9999 · ok · 0s ago × 5<\/span>/);
  assert.match(html, /Access log · 3 calls in 24 h · 100 tool-list checks · last 1s ago/);
  assert.doesNotMatch(html, /mpc-/, 'no desktop class leaks into the phone markup');
});

test('the section is a closed <details>, rows inside, the failure count in its own span', () => {
  const c = loadSharedPresenters();
  const rows = auditRows(3, (i) => (i === 1 ? { ok: false, code: 'denied', label: 'git' } : {}));
  const html = c.machineAuditSectionHtml('box-1', rows, { calls24h: 9, fails24h: 1, lastAt: T0 - 30000 }, T0);

  assert.match(html, /^<details class="mpc-audit-log" data-audit-for="box-1">/);
  assert.doesNotMatch(html, /<details[^>]* open>/, 'collapsed by default');
  assert.strictEqual((html.match(/<summary class="mpc-audit-summary">/g) || []).length, 1, 'ONE summary line');
  // The rows sit INSIDE the details (before its close), and the newest N are capped like the block was.
  assert.ok(html.indexOf('data-audit-ok="true"') > html.indexOf('<details'), 'rows are inside the details');
  assert.ok(html.indexOf('data-audit-ok="true"') < html.indexOf('</details>'));
  // The failure count is its own span (the danger colour covers the count alone), and the sentence
  // reads around it without repeating it.
  assert.match(html, /<span class="mpc-audit-fail">1 failed<\/span>/);
  assert.strictEqual((html.match(/1 failed/g) || []).length, 1, 'the count appears exactly once');
  // The redacted label rides between the op and the short id; a row without one leaves it out.
  assert.match(html, /exec · git · cafe9999 · fail denied · 2s ago/);
  assert.match(html, /exec · cafe9999 · ok · 1s ago/);
  // A failed row is flagged twice — the attribute the surface reads and the danger class.
  assert.match(html, /<div class="mpc-audit mpc-audit-failed" data-audit-ok="false">/);
  assert.strictEqual((html.match(/data-audit-ok="false"/g) || []).length, 1);
  // The clear control is the shared danger button, keyed by machine id.
  assert.match(html, /<button type="button" class="mpc-btn mpc-access-btn mpc-danger" data-audit-clear="box-1">Clear history<\/button>/);

  // The phone's own prefix, same hooks.
  const phone = c.machineAuditSectionHtml('box-1', rows, { calls24h: 9, fails24h: 1, lastAt: T0 - 30000 }, T0,
    { esc: c.machineEscape, classes: c.MACHINE_ACCESS_CLASSES_PHONE });
  assert.match(phone, /^<details class="mp-audit-log" data-audit-for="box-1">/);
  assert.match(phone, /<summary class="mp-audit-summary">/);
  assert.match(phone, /<span class="mp-audit-fail">1 failed<\/span>/);
  assert.match(phone, /class="mp-access-row mp-access-audit mp-audit-failed" data-audit-ok="false"/);
  assert.doesNotMatch(phone, /mpc-/);
});

test('the marker rows are the log\'s paper trail, never a line in the list', () => {
  const c = loadSharedPresenters();
  const html = c.machineAuditSectionHtml('box-1', [
    { op: 'audit.cleared', at: T0 - 1000 },
    { op: 'exec', callerSessionId: 'cafe9999bb', ok: true, at: T0 - 2000 },
  ], { calls24h: 0, fails24h: 0, lastAt: null, clearedAt: T0 - 1000 }, T0);
  assert.doesNotMatch(html, /audit\.cleared/, 'the clear marker is the tooltip history, not a row');
  assert.match(html, /Access log · history cleared 1s ago/);
  assert.strictEqual((html.match(/data-audit-ok=/g) || []).length, 1);
});

test('the block renders the section even with no rows, and nothing at all without a summary', () => {
  const c = loadSharedPresenters();
  // A hub that predates sends no summary AND this client has no rows: the block is the trust
  // select alone, byte-identical to what it was before (the backward-compatibility clause).
  const bare = c.machineAccessBlockHtml('box-9', { trust: null, grants: [], pending: [], audit: [], now: T0 });
  assert.strictEqual(bare.indexOf('mpc-audit'), -1, 'no audit section at all');
  // But a summary alone (or rows alone) says its piece: "no access yet" must be visible, not absent.
  const empty = c.machineAccessBlockHtml('box-9', { trust: null, grants: [], pending: [], audit: [], auditSummary: { calls24h: 0, fails24h: 0, lastAt: null, clearedAt: null }, now: T0 });
  assert.match(empty, /<details class="mpc-audit-log" data-audit-for="box-9">/);
  assert.match(empty, /Access log · no access yet/);
  const rowsOnly = c.machineAccessBlockHtml('box-9', { trust: null, grants: [], pending: [], audit: auditRows(2), now: T0 });
  assert.match(rowsOnly, /data-audit-ok="true"/, 'rows still render without the summary');
});

test('opening the section is remembered across a repaint (capture toggle)', () => {
  const c = loadSharedPresenters();
  const before = c.machineAuditSectionHtml('box-1', auditRows(1), undefined, T0);
  assert.doesNotMatch(before, / data-audit-for="box-1" open>/, 'closed to start with');

  const audit = makeAuditDoc();
  let cleared = 0;
  const bound = c.machineAuditBind(audit.doc, { request: () => Promise.resolve({ ok: true }), onCleared: () => { cleared += 1; } });
  assert.strictEqual(bound, true, 'bound once');
  assert.strictEqual(c.machineAuditBind(audit.doc, { request: () => Promise.resolve({ ok: true }) }), false,
    'a second bind on the same document is a no-op');
  assert.strictEqual(audit.listeners.toggle.length, 1);
  // Two clicks: the browser-card listener rides the same one-time bind, ahead of [Clear history].
  assert.strictEqual(audit.listeners.click.length, 2);
  assert.strictEqual(cleared, 0);

  // The browser fires `toggle` at the <details>; capture phase is what lets a document listener see it.
  const details = { open: true, getAttribute: (name) => (name === 'data-audit-for' ? 'box-1' : null) };
  audit.listeners.toggle[0]({ target: details });
  const after = c.machineAuditSectionHtml('box-1', auditRows(1), undefined, T0);
  assert.match(after, /<details class="mpc-audit-log" data-audit-for="box-1" open>/);
  // Another machine's section is untouched by that toggle.
  assert.doesNotMatch(c.machineAuditSectionHtml('box-2', auditRows(1), undefined, T0), / open>/);
  // Closing it forgets again.
  details.open = false;
  audit.listeners.toggle[0]({ target: details });
  assert.doesNotMatch(c.machineAuditSectionHtml('box-1', auditRows(1), undefined, T0), / open>/);
  // A toggle from something that is not an audit <details> is ignored (no data-audit-for).
  audit.listeners.toggle[0]({ target: { open: true, getAttribute: () => null } });
  assert.doesNotMatch(c.machineAuditSectionHtml('box-1', auditRows(1), undefined, T0), / open>/);
});

test('[Clear history] confirms, DELETEs the encoded id, then repaints; a refused confirm requests nothing', async () => {
  const calls = [];
  const cleared = [];
  const clickFor = (c, node, confirmAnswer) => {
    const context = loadSharedAudit({ confirm: confirmAnswer });
    const audit = makeAuditDoc();
    context.machineAuditBind(audit.doc, {
      request: (path, init) => { calls.push({ path, init }); return Promise.resolve({ ok: true }); },
      onCleared: (id) => { cleared.push(id); },
    });
    let stopped = 0;
    // The [Clear history] listener is the last one bound (machineBrowserBind's click listener comes first).
    audit.listeners.click[audit.listeners.click.length - 1]({ target: { closest: () => node }, stopPropagation: () => { stopped += 1; } });
    return stopped;
  };

  const node = { getAttribute: (name) => (name === 'data-audit-clear' ? 'box 1/x' : null) };
  const stopped = clickFor(null, node, true);
  assert.strictEqual(stopped, 1, 'the clear click never also opens the card');
  assert.strictEqual(calls.length, 1, 'exactly one request');
  assert.strictEqual(calls[0].path, '/api/hub-bridge/audit?machineId=box%201%2Fx', 'the id is encoded');
  assert.strictEqual(calls[0].init.method, 'DELETE');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(cleared, ['box 1/x'], 'the caller repaints after the delete lands');

  // A refused confirm is a no-op — the audit is never touched on a mis-click.
  calls.length = 0;
  cleared.length = 0;
  clickFor(null, node, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(calls, [], 'nothing is requested');
  assert.deepStrictEqual(cleared, [], 'and nothing repaints');

  // A click that is not on a clear control is ignored entirely.
  calls.length = 0;
  clickFor(null, { getAttribute: () => null }, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(calls, []);
});
