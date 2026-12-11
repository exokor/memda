'use strict';

// @test-inputs: ../lib/reach-grants.js ../lib/reach-test-dir-guard.js ../atomic-write.js ../lib/data-dir.js

// H's reach GRANT store.
//
// Mint, verify, revoke, expire, orphan, the hash-at-rest property (a byte scan of grants.json never
// finds the secret), the malformed-token refusals and the on-disk modes (dir 0700, file 0600).
//
// Tier: unit. No port is bound, no child process is spawned, and nothing is written inside the tree.
// Every store in this file gets its own `fs.mkdtempSync(os.tmpdir())` data dir, removed in
// `after()`. The clock and the random bytes are injected, so no assertion depends on wall time.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createGrantStore,
  getGrantStore,
  _resetGrantStoreForTests,
  GRANT_PREFIX,
  GRANT_ID_ALPHABET,
  GRANT_ID_LENGTH,
  EXPIRY_30D_MS,
  LAST_USED_FLUSH_MS,
  SCOPE_SETS,
} = require('../lib/reach-grants');
const { TEST_DATA_DIR_REFUSED } = require('../lib/reach-test-dir-guard');
const { atomicWriteFileSync } = require('../atomic-write');

const TMP_DIRS = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-grants-'));
  TMP_DIRS.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// The GRANT store's test-hermeticity refusal (lib/reach-test-dir-guard.js)
// ---------------------------------------------------------------------------------------------
//
// The same rule is pinned for the LINK store, whose fixtures no longer leak. This is the
// grants half: `lib/reach-grants.js` resolves its data dir just as lazily (`_dir()` → an explicit
// `dataDir`, else `CTM_DATA_DIR`, else `MEMDA_DATA_DIR`, else the real data home) and had NO refusal
// at all, so a grant write queued while a fixture's `CTM_DATA_DIR` named a temp dir re-resolved onto
// the real data home once the fixture restored the env. The grant store shares the detector
// (`lib/reach-test-dir-guard.js`) with `lib/reach-links.js` and flushes the fixtures inside tmp; the
// three cases below mirror tests/reach-link-test-hermetic.test.js's hardened-fixture case and its
// outside-tmp refusal cases.

// A path OUTSIDE os.tmpdir() that is never created: the guard refuses the write BEFORE any mkdir, so
// the test proves the rule without writing a byte outside tmp. Built off the filesystem root so it
// holds whether TMPDIR is the host's or a runner's own run root.
const OUTSIDE = path.join(path.parse(fs.realpathSync(os.tmpdir())).root, 'ctm-reach-grants-hermetic-outside', String(process.pid));

/** The refusal a store write raises, or `null` when it did not raise one. */
function refusalOf(work) {
  try {
    work();
  } catch (error) {
    return error;
  }
  return null;
}

/** A hand-cranked clock: nothing in this file reads Date.now(). */
function clock(start = 1_700_000_000_000) {
  let value = start;
  return {
    now: () => value,
    set: (next) => { value = next; },
    advance: (ms) => { value += ms; },
  };
}

/**
 * A store over a fresh temp dir whose writes are counted. The counter is what proves the
 * "at most one last-used flush per minute" rule and that nothing writes on the verify path.
 */
function makeStore({ start } = {}) {
  const time = clock(start);
  const dir = tempDir();
  const writes = [];
  const store = createGrantStore({
    dataDir: dir,
    now: time.now,
    atomicWrite: (file, data, options) => {
      writes.push({ file, bytes: Buffer.byteLength(String(data)), options });
      atomicWriteFileSync(file, data, options);
    },
  });
  return { store, time, dir, writes, file: path.join(dir, 'reach', 'grants.json') };
}

const mintRead = (store, extra = {}) => store.mint({ peerInstanceId: 'peer-b', scope: 'read', ...extra });

test('mint returns the token once, the list never carries the secret, and the file is 0600', async () => {
  const { store, dir, file } = makeStore();
  await store.load();
  const { grantId, token } = store.mint({ peerInstanceId: 'peer-b', peerName: 'laptop', scope: 'read', expiry: 'never' });
  await store.flush();

  assert.equal(token.startsWith(GRANT_PREFIX), true, `token carries the reach prefix: ${token.slice(0, 12)}…`);
  const [idPart, secret] = token.slice(GRANT_PREFIX.length).split('.');
  assert.equal(idPart, grantId, 'the token names the minted grantId');
  assert.equal(idPart.length, GRANT_ID_LENGTH);
  for (const ch of idPart) assert.ok(GRANT_ID_ALPHABET.includes(ch), `base32 alphabet char: ${ch}`);
  assert.ok(secret.length >= 40, 'the secret half is 32 random bytes, base64url');

  const rows = store.list();
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), [
    'createdAt', 'expiresAt', 'grantId', 'lastUsedAt', 'orphanedAt', 'peerInstanceId', 'peerName',
    'revokedAt', 'scopes', 'urls',
  ].sort(), 'the public row carries no secretHash and no attachToken');
  assert.deepEqual(rows[0].scopes, ['read'], "scope 'read' -> ['read']");
  assert.equal(rows[0].expiresAt, null, "'never' -> expiresAt null");

  // Hash at rest, proven on the BYTES: neither the secret nor the whole token may appear.
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(raw.includes(secret), false, 'grants.json never contains the secret');
  assert.equal(raw.includes(token), false, 'grants.json never contains the whole token');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.v, 1);
  assert.equal(parsed.grants[0].secretHash, crypto.createHash('sha256').update(secret, 'utf8').digest('hex'),
    'the file stores sha256(secret) hex and nothing else derived from the secret');

  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'grants.json is 0600');
  assert.equal(fs.statSync(path.join(dir, 'reach')).mode & 0o777, 0o700, 'the reach dir is 0700');
});

test('drive implies read; verify is synchronous and needs no disk read', async () => {
  const { store, writes, file } = makeStore();
  await store.load();
  const read = mintRead(store);
  const drive = store.mint({ peerInstanceId: 'peer-c', scope: 'drive', expiry: 'never' });
  await store.flush();
  const writesAfterMint = writes.length;
  assert.deepEqual(SCOPE_SETS.drive, ['read', 'drive']);
  assert.deepEqual(store.verify(drive.token).scopes, ['read', 'drive'], "scope 'drive' -> ['read','drive']");
  assert.deepEqual(store.verify(read.token).scopes, ['read']);

  // Delete the file, then verify again: the answer must not change (no I/O on the auth path).
  fs.rmSync(file, { force: true });
  assert.equal(store.verify(drive.token).grantId, drive.grantId, 'verify still answers with the file gone');
  assert.equal(writes.length, writesAfterMint, 'verify never writes');
});

test('malformed, unknown and tampered tokens are refused without throwing', async () => {
  const { store } = makeStore();
  await store.load();
  const { grantId, token } = mintRead(store);
  const secret = token.slice(GRANT_PREFIX.length).split('.')[1];

  assert.ok(store.verify(token), 'the minted token verifies');
  const refused = {
    'null': null,
    'undefined': undefined,
    'empty': '',
    'number': 12345,
    'grant prefix only': GRANT_PREFIX,
    'no dot': `${GRANT_PREFIX}${grantId}`,
    'empty id': `${GRANT_PREFIX}.${secret}`,
    'unknown id': `${GRANT_PREFIX}abcdefghijkl.${secret}`,
    'tampered secret': `${GRANT_PREFIX}${grantId}.${secret.slice(0, -1)}x`,
    'truncated secret': `${GRANT_PREFIX}${grantId}.x`,
    'pool token': 'ctmpool1_abcdefghijkl.whatever',
    'device token': `ctmdev_${secret}`,
  };
  for (const [label, candidate] of Object.entries(refused)) {
    assert.equal(store.verify(candidate), null, `refused (${label})`);
  }
});

test('revoke and orphan stop verification immediately, and both are one-way', async () => {
  const { store } = makeStore();
  await store.load();
  const revoked = mintRead(store, { peerInstanceId: 'peer-revoked' });
  const orphaned = mintRead(store, { peerInstanceId: 'peer-orphaned' });

  assert.equal(store.revoke(revoked.grantId), true);
  assert.equal(store.verify(revoked.token), null, 'a revoked grant never verifies');
  assert.equal(store.revoke('nosuchgrant'), false, 'revoking an unknown grant is false, not a throw');
  assert.equal(store.revoke(revoked.grantId), true, 'revoke is idempotent');

  assert.equal(store.markOrphaned(orphaned.grantId), true);
  assert.equal(store.verify(orphaned.token), null, 'an orphaned grant never verifies');
  assert.equal(store.markOrphaned('nosuchgrant'), false);

  const rows = store.list();
  assert.ok(rows.find((row) => row.grantId === revoked.grantId).revokedAt, 'the row records revokedAt');
  assert.ok(rows.find((row) => row.grantId === orphaned.grantId).orphanedAt, 'the row records orphanedAt');
});

test('expiry is exactly now() >= expiresAt, and "never" never expires', async () => {
  const { store, time } = makeStore({ start: 1_000_000 });
  await store.load();
  const soon = store.mint({ peerInstanceId: 'peer-b', scope: 'read', expiry: '30d' });
  const never = store.mint({ peerInstanceId: 'peer-b', scope: 'read', expiry: 'never' });

  const row = store.list().find((r) => r.grantId === soon.grantId);
  assert.equal(row.expiresAt, 1_000_000 + EXPIRY_30D_MS, "'30d' is now() + 30 days");
  assert.ok(store.verify(soon.token), 'fresh');

  time.set(1_000_000 + EXPIRY_30D_MS - 1);
  assert.ok(store.verify(soon.token), 'one millisecond before the deadline it still verifies');
  time.set(1_000_000 + EXPIRY_30D_MS);
  assert.equal(store.verify(soon.token), null, 'at the deadline it is expired');

  time.set(1_000_000 + EXPIRY_30D_MS * 100);
  assert.ok(store.verify(never.token), "a 'never' grant survives any clock");
});

test('mint rejects an out-of-vocabulary scope or expiry', async () => {
  const { store } = makeStore();
  await store.load();
  assert.throws(() => store.mint({ peerInstanceId: 'p', scope: 'admin' }), /scope/);
  assert.throws(() => store.mint({ peerInstanceId: 'p', scope: '' }), /scope/);
  assert.throws(() => store.mint({ peerInstanceId: 'p', scope: 'read', expiry: '1h' }), /expiry/);
});

test('touch keeps lastUsedAt in memory and flushes at most once per minute', async () => {
  const { store, time, writes } = makeStore({ start: 5_000_000 });
  await store.load();
  const { grantId } = mintRead(store);
  await store.flush();
  const baseline = writes.length;

  store.touch(grantId);
  assert.equal(store.list()[0].lastUsedAt, 5_000_000, 'lastUsedAt is visible in memory immediately');
  await store.flush();
  assert.equal(writes.length, baseline + 1, 'the first touch lands one write (the window is open)');

  const afterFirst = writes.length;
  for (let i = 0; i < 5; i += 1) {
    time.advance(1_000);
    store.touch(grantId);
  }
  await store.flush();
  assert.equal(writes.length, afterFirst + 1, 'five touches inside the window cost ONE write, not five');
  assert.equal(store.list()[0].lastUsedAt, 5_005_000, 'the newest timestamp is the one that is persisted');

  time.advance(LAST_USED_FLUSH_MS);
  store.touch(grantId);
  // `pending` is already false after the touch above, so this flush() only settles the queue: the
  // extra write can only have been scheduled by the touch itself.
  await store.flush();
  assert.equal(writes.length, afterFirst + 2, 'once the window has passed, a touch schedules its own write');
  assert.equal(store.lastWriteError(), null, 'no write failed');
});

test('a reload verifies the same token (sha256 at rest is enough)', async () => {
  const { store, dir } = makeStore();
  await store.load();
  const { grantId, token } = store.mint({ peerInstanceId: 'peer-b', peerName: 'laptop', scope: 'drive', expiry: '30d' });
  await store.flush();

  const reloaded = createGrantStore({ dataDir: dir, now: () => 1_700_000_000_000 });
  await reloaded.load();
  const verified = reloaded.verify(token);
  assert.ok(verified, 'the reloaded store accepts the token it never saw minted');
  assert.equal(verified.grantId, grantId);
  assert.deepEqual(verified.scopes, ['read', 'drive']);
  assert.equal(verified.peerName, 'laptop');
});

test('a missing or garbled grants.json is "no grants", never a boot failure', async () => {
  const { dir, file } = makeStore();
  const missing = createGrantStore({ dataDir: dir });
  await missing.load();
  assert.deepEqual(missing.list(), [], 'no file yet -> no grants');

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ this is not json');
  const garbled = createGrantStore({ dataDir: dir });
  await garbled.load();
  assert.deepEqual(garbled.list(), [], 'a garbled file -> no grants (never a throw)');
  assert.equal(garbled.verify(`ctmreach1_abcdefghijkl.${'x'.repeat(43)}`), null);
});

test('setAttach stores the B-side handover material and load() round-trips it', async () => {
  const { store, dir } = makeStore();
  await store.load();
  const { grantId, token } = mintRead(store);
  assert.equal(store.setAttach(grantId, { attachToken: 'ctmattach1_abc.def', urls: ['ws://127.0.0.1:1/api/reach/attach'] }), true);
  assert.equal(store.setAttach('nosuchgrant', {}), false);
  await store.flush();

  const reloaded = createGrantStore({ dataDir: dir });
  await reloaded.load();
  const row = reloaded.get(grantId);
  assert.equal(row.attachToken, 'ctmattach1_abc.def');
  assert.deepEqual(row.urls, ['ws://127.0.0.1:1/api/reach/attach']);
  assert.equal(reloaded.list()[0].attachToken, undefined, 'the public list still hides attachToken');
  assert.equal(reloaded.list()[0].secretHash, undefined, 'the public list still hides secretHash');
  assert.ok(reloaded.verify(token), 'and the secret survived the round trip');
});

// --- The test-hermeticity refusal ------------------------------------------------------

test('the HARDENED grants fixture flushes inside tmp, so nothing re-resolves onto the fallback', async () => {
  // The write TARGET is asserted here, not the refusal — this is the path a hardened fixture takes
  // (see tests/reach-authorize.test.js's `after()`, which now flushes the grants singleton inside its
  // try, while CTM_DATA_DIR still names its temp dir).
  const scoped = tempDir();
  const savedDataDir = typeof process.env.CTM_DATA_DIR === 'string' ? process.env.CTM_DATA_DIR : null;
  const savedMemdaDataDir = typeof process.env.MEMDA_DATA_DIR === 'string' ? process.env.MEMDA_DATA_DIR : null;
  process.env.CTM_DATA_DIR = scoped;
  _resetGrantStoreForTests();
  try {
    const store = getGrantStore(); // the process singleton: no explicit dataDir
    store.mint({ peerInstanceId: 'member-one', peerName: 'Box Alpha', scope: 'read' });
    await store.flush(); // every queued write resolves while the dir is still tmp
    assert.equal(store.lastWriteError(), null, 'the write landed under os.tmpdir()');
    const file = path.join(scoped, 'reach', 'grants.json');
    assert.equal(fs.existsSync(file), true, 'the record is on disk under the temp dir');

    // Now move the env exactly as a fixture's `finally` does — CTM_DATA_DIR gone, the fallback pointed
    // OUTSIDE os.tmpdir(). Nothing is queued, so nothing re-resolves onto the fallback.
    delete process.env.CTM_DATA_DIR;
    process.env.MEMDA_DATA_DIR = OUTSIDE;
    await store.flush();
    assert.equal(store.lastWriteError(), null, 'no late write was queued, so none was refused');
    assert.equal(fs.existsSync(OUTSIDE), false, 'the fallback (real) data home was never touched');
  } finally {
    _resetGrantStoreForTests();
    if (savedDataDir === null) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedDataDir;
    if (savedMemdaDataDir === null) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = savedMemdaDataDir;
  }
});

test('a write queued BEFORE the data dir moved is refused late, recorded on lastWriteError()', async () => {
  // The leak shape itself: mint while CTM_DATA_DIR is a temp dir, then the env is restored mid-flight
  // so the queued write re-resolves onto the fallback. The guard refuses it instead of performing it —
  // the store's "never rejects the queue tail, record the failure" contract is what carries the news.
  const scoped = tempDir();
  const savedDataDir = typeof process.env.CTM_DATA_DIR === 'string' ? process.env.CTM_DATA_DIR : null;
  const savedMemdaDataDir = typeof process.env.MEMDA_DATA_DIR === 'string' ? process.env.MEMDA_DATA_DIR : null;
  process.env.CTM_DATA_DIR = scoped;
  _resetGrantStoreForTests();
  const store = getGrantStore();
  try {
    store.mint({ peerInstanceId: 'member-one', peerName: 'Box Alpha', scope: 'read' }); // allowed: still inside tmp
    delete process.env.CTM_DATA_DIR;
    process.env.MEMDA_DATA_DIR = OUTSIDE; // the fallback data home the write would re-resolve onto
    await store.flush();

    const late = store.lastWriteError();
    assert.ok(late, 'the late write was refused, not performed');
    assert.equal(late.code, TEST_DATA_DIR_REFUSED);
    assert.equal(fs.existsSync(OUTSIDE), false, 'the fallback (real) data home is untouched');
  } finally {
    _resetGrantStoreForTests();
    if (savedDataDir === null) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedDataDir;
    if (savedMemdaDataDir === null) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = savedMemdaDataDir;
  }
});

test('a grants store outside os.tmpdir() refuses at every mutation seam and creates nothing', async () => {
  assert.ok(process.env.NODE_TEST_CONTEXT || /\.test\.[cm]?js$/.test(String(process.argv[1] || '')),
    'this file runs as a test process, so the guard is armed');

  const store = createGrantStore({ dataDir: OUTSIDE });
  const refusal = refusalOf(() => store.mint({ peerInstanceId: 'member-one', peerName: 'Box Alpha', scope: 'read' }));
  assert.ok(refusal, 'mint() refused synchronously instead of persisting');
  assert.equal(refusal.code, TEST_DATA_DIR_REFUSED);
  assert.match(refusal.message, /os\.tmpdir\(\)/, 'the message names the rule it enforced');
  assert.equal(fs.existsSync(OUTSIDE), false, 'nothing was created, in tmp or out of it');

  // The store is still usable as an object: only PERSISTING is refused, and every other writing seam
  // refuses the same way (each funnels through the one write choke point).
  const grantId = store.list()[0].grantId;
  const seams = {
    setAttach: () => store.setAttach(grantId, { attachToken: 'ctmattach1_abc.def', urls: ['ws://127.0.0.1:1/api/reach/attach'] }),
    setPeer: () => store.setPeer(grantId, { peerInstanceId: 'peer-box', peerName: 'peer' }),
    revoke: () => store.revoke(grantId),
    markOrphaned: () => store.markOrphaned(grantId),
  };
  for (const [name, seam] of Object.entries(seams)) {
    const refused = refusalOf(seam);
    assert.ok(refused, `${name}() refused instead of persisting`);
    assert.equal(refused.code, TEST_DATA_DIR_REFUSED, `${name}() carries the published code`);
  }

  await store.flush();
  assert.equal(store.lastWriteError(), null, 'no write was ever queued');
  assert.equal(fs.existsSync(OUTSIDE), false);
});
