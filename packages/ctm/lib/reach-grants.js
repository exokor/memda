'use strict';

// H's reach GRANT store — the
// bearer a reaching machine B presents on H's reach ingress. This module owns the whole
// credential lifecycle on H: mint, hash-at-rest, synchronous verify, revoke, orphan, last-used.
//
//   Token        ctmreach1_<grantId>.<secret>. `grantId` is 12 lowercase RFC 4648 base32 chars
//                (the PUBLIC half — it names the grant in the file, the audit rows and the link
//                mark); `secret` is 32 random bytes, base64url (the only authenticating half).
//   At rest      <dataDir>/reach/grants.json (dir 0700, file 0600, atomic write) holds
//                sha256(secret) hex and NOTHING else derived from the secret. The token itself is
//                returned exactly once, by mint(); it is never written anywhere on H.
//   Verification SYNCHRONOUS over in-memory state (no disk I/O on the auth path — the main-thread
//                lint forbids sync fs calls in lib/**, so load()/persist() are the only file I/O
//                and they never run inside verify()). Comparison is timingSafeEqual over
//                equal-length hex buffers; a shape mismatch is refused before the compare.
//   Scopes       exactly ['read'] (View only) or ['read','drive'] (View and drive).
//                authorize() consumes them as `reach:read` / `reach:drive` (lib/auth-rules.js).
//   Expiry       null or createdAt + 30 days.
//   touch()      keeps lastUsedAt in memory and flushes at most once per 60 s. There is NO timer
//                here (a setTimeout/setInterval would need a release/ownership-registry entry,
//                which is outside this file); the next mutation or an explicit flush() lands the
//                deferred write.
//
// Everything is injectable (dataDir, now, randomBytes, atomicWrite, readFile) so the unit test
// never touches the real data dir or the real clock.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('../atomic-write');
const { getDataDir } = require('./data-dir');
// The SAME test-hermeticity refusal lib/reach-links.js enforces, from the
// ONE shared module (lib/reach-test-dir-guard.js) — a test process may only persist a reach store
// under `os.tmpdir()`, so a grant write queued while a fixture's CTM_DATA_DIR named a temp dir can no
// longer re-resolve onto the live data home once the fixture restores the env.
const { refusalFor } = require('./reach-test-dir-guard');

const GRANT_PREFIX = 'ctmreach1_';
// RFC 4648 base32 alphabet, lowercased (32 symbols = 5 bits each); the same shape lib/machine-pool
// gives a pool id, so a grant id reads the same in a log line.
const GRANT_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const GRANT_ID_LENGTH = 12;
const SECRET_BYTES = 32;
const SCOPE_SETS = Object.freeze({
  read: Object.freeze(['read']),
  drive: Object.freeze(['read', 'drive']),
});
const EXPIRY_KINDS = Object.freeze(['never', '30d']);
const EXPIRY_30D_MS = 30 * 24 * 3600 * 1000;
const LAST_USED_FLUSH_MS = 60_000;
const REACH_DIR_NAME = 'reach';
const GRANTS_FILE_NAME = 'grants.json';

function _sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/** 12 lowercase base32 chars from `randomBytes` — the public grant id. */
function _mintGrantId(randomBytes) {
  const bytes = randomBytes(GRANT_ID_LENGTH);
  let out = '';
  for (let i = 0; i < GRANT_ID_LENGTH; i += 1) out += GRANT_ID_ALPHABET[bytes[i] % GRANT_ID_ALPHABET.length];
  return out;
}

/** The public half of a token, or '' when the shape is not a reach token. */
function grantIdOf(token) {
  const raw = String(token == null ? '' : token);
  if (!raw.startsWith(GRANT_PREFIX)) return '';
  const rest = raw.slice(GRANT_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0) return '';
  return rest.slice(0, dot);
}

/** The secret half of a token, or '' when the shape is not a reach token. */
function _secretOf(token) {
  const raw = String(token == null ? '' : token);
  if (!raw.startsWith(GRANT_PREFIX)) return '';
  const rest = raw.slice(GRANT_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0) return '';
  return rest.slice(dot + 1);
}

/** The public projection of a record: never the secret hash, never the attach token. */
function _publicGrant(grant) {
  if (!grant) return null;
  return {
    grantId: grant.grantId,
    peerInstanceId: grant.peerInstanceId,
    peerName: grant.peerName,
    scopes: [...grant.scopes],
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
    revokedAt: grant.revokedAt,
    orphanedAt: grant.orphanedAt,
    lastUsedAt: grant.lastUsedAt,
    urls: [...(grant.urls || [])],
  };
}

function _normalizeRecord(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const grantId = String(source.grantId || '');
  if (!grantId) return null;
  const scopes = Array.isArray(source.scopes) ? source.scopes.map((s) => String(s)) : [];
  return {
    grantId,
    peerInstanceId: String(source.peerInstanceId || ''),
    peerName: String(source.peerName || ''),
    secretHash: String(source.secretHash || ''),
    scopes,
    createdAt: Number(source.createdAt) || 0,
    expiresAt: source.expiresAt === null || source.expiresAt === undefined ? null : Number(source.expiresAt) || 0,
    revokedAt: source.revokedAt === null || source.revokedAt === undefined ? null : Number(source.revokedAt) || 0,
    orphanedAt: source.orphanedAt === null || source.orphanedAt === undefined ? null : Number(source.orphanedAt) || 0,
    lastUsedAt: source.lastUsedAt === null || source.lastUsedAt === undefined ? null : Number(source.lastUsedAt) || 0,
    attachToken: String(source.attachToken || ''),
    urls: Array.isArray(source.urls) ? source.urls.map((u) => String(u)) : [],
  };
}

/**
 * One grant store over one data dir.
 *
 * @param {{dataDir?: string, now?: () => number, randomBytes?: (n: number) => Buffer,
 *          atomicWrite?: (file: string, data: string, options?: object) => void,
 *          readFile?: (file: string) => Promise<string>}} [deps]
 */
function createGrantStore(deps = {}) {
  const fixedDataDir = deps.dataDir ? String(deps.dataDir) : '';
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const randomBytes = typeof deps.randomBytes === 'function' ? deps.randomBytes : (n) => crypto.randomBytes(n);
  const atomicWrite = typeof deps.atomicWrite === 'function' ? deps.atomicWrite : atomicWriteFileSync;
  const readFile = typeof deps.readFile === 'function'
    ? deps.readFile
    : (file) => fs.promises.readFile(file, 'utf8');

  // Records are the in-memory authority; the file is a durable mirror.
  let grants = [];
  let byId = new Map();
  // One promise chain, so a later write can never overtake an earlier one; `pending` says a
  // deferred last-used flush is owed.
  let queue = Promise.resolve();
  let pending = false;
  let lastFlushAt = 0;
  let lastWriteError = null;

  function _now() {
    return Number(now()) || 0;
  }

  // Resolved lazily like lib/machine-pool.js's _poolFile(): a caller that sets CTM_DATA_DIR before
  // the first call (the unit test) gets that dir, and an explicit dataDir still wins.
  function _dir() {
    return path.join(fixedDataDir || getDataDir(), REACH_DIR_NAME);
  }

  function _file() {
    return path.join(_dir(), GRANTS_FILE_NAME);
  }

  function _serialize() {
    return `${JSON.stringify({ v: 1, grants }, null, 2)}\n`;
  }

  /**
   * The one place a write is permitted, exactly as lib/reach-links.js has it. Throws
   * (never calls back) so the CALLER of mint()/setAttach()/setPeer()/revoke()/markOrphaned() sees the
   * refusal at its own stack when a test process points the store outside `os.tmpdir()`.
   */
  function _assertPersistAllowed() {
    const refusal = refusalFor(_dir(), { label: 'reach-grants', what: 'grants', store: 'a reach grant store' });
    if (refusal) throw refusal;
  }

  async function _writeNow() {
    _assertPersistAllowed();
    await fs.promises.mkdir(_dir(), { recursive: true, mode: 0o700 });
    atomicWrite(_file(), _serialize(), { mode: 0o600 });
  }

  /**
   * Queue one durable write of the current snapshot. Never rejects: `queue` is the caller's only
   * wait point (flush()), and a rejected tail here would surface as an unhandled rejection from a
   * fire-and-forget mint. A failure is recorded on `lastWriteError()` instead — the in-memory
   * state remains the authority, exactly like lib/machine-pool.js's load-failure contract.
   *
   * The guard runs HERE (synchronously, so a leaked fixture throws at its own mutation call)
   * and again inside `_writeNow()` (so a write queued BEFORE the data dir moved is refused instead of
   * landing in the real data home after a fixture's `after()` restored `CTM_DATA_DIR`; that late
   * refusal is recorded on `lastWriteError()`, never thrown into the caller's float-free tail).
   */
  function _enqueueWrite() {
    _assertPersistAllowed();
    pending = false;
    lastFlushAt = _now();
    const next = queue.then(() => _writeNow());
    queue = next.then(
      () => { lastWriteError = null; },
      (error) => { lastWriteError = error; },
    );
    return queue;
  }

  /** Boot read. A missing/garbled file means "this machine has no grants" — never a boot failure. */
  async function load() {
    let raw = '';
    try {
      raw = await readFile(_file());
    } catch {
      // expected: no grants file yet (a machine with no reach grant) — the normal first state
      grants = [];
      byId = new Map();
      return;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(String(raw || ''));
    } catch {
      parsed = null; // expected: a garbled file is treated as "no grants", never a boot failure
    }
    const rows = parsed && Array.isArray(parsed.grants) ? parsed.grants : [];
    grants = rows.map(_normalizeRecord).filter(Boolean);
    byId = new Map(grants.map((grant) => [grant.grantId, grant]));
  }

  /** Burn one secret hash compare in constant time over equal-length hex buffers. */
  function _secretMatches(grant, secret) {
    if (!secret) return false;
    const expected = Buffer.from(String(grant.secretHash || ''), 'hex');
    const actual = Buffer.from(_sha256Hex(secret), 'hex');
    if (!expected.length || expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  /**
   * mint a grant. The token is returned EXACTLY once and never stored (only sha256(secret)
   * is). Throws a TypeError on an out-of-vocabulary scope/expiry — the route validates first, so
   * this is a programming-error guard, never a user input path.
   */
  function mint({ peerInstanceId, peerName = '', scope, expiry = 'never' } = {}) {
    if (!Object.prototype.hasOwnProperty.call(SCOPE_SETS, String(scope))) {
      throw new TypeError(`reach-grants: mint requires scope 'read' or 'drive' (got ${JSON.stringify(scope)})`);
    }
    if (!EXPIRY_KINDS.includes(String(expiry))) {
      throw new TypeError(`reach-grants: mint requires expiry 'never' or '30d' (got ${JSON.stringify(expiry)})`);
    }
    const grantId = _mintGrantId(randomBytes);
    const secret = Buffer.from(randomBytes(SECRET_BYTES)).toString('base64url');
    const createdAt = _now();
    const record = {
      grantId,
      peerInstanceId: String(peerInstanceId || ''),
      peerName: String(peerName || ''),
      secretHash: _sha256Hex(secret),
      scopes: [...SCOPE_SETS[String(scope)]],
      createdAt,
      expiresAt: String(expiry) === '30d' ? createdAt + EXPIRY_30D_MS : null,
      revokedAt: null,
      orphanedAt: null,
      lastUsedAt: null,
      attachToken: '',
      urls: [],
    };
    grants = [...grants, record];
    byId.set(grantId, record);
    _enqueueWrite();
    return { grantId, token: `${GRANT_PREFIX}${grantId}.${secret}` };
  }

  /** the B-side attach token + dial URLs the dialer keeps beside the grant. */
  function setAttach(grantId, { attachToken = '', urls = [] } = {}) {
    const record = byId.get(String(grantId || ''));
    if (!record) return false;
    record.attachToken = String(attachToken || '');
    record.urls = Array.isArray(urls) ? urls.map((u) => String(u)) : [];
    _enqueueWrite();
    return true;
  }

  /**
   * The peer is learned LAST on the one path where the hub mints before it knows who it
   * is talking to. When the pool already told it the peer, peerInstanceId/peerName are passed to mint
   * directly; otherwise the mint uses a placeholder, calls the peer's PRE-AUTH /api/reach/join, and
   * only then learns the peer name the response carries. Persisted exactly like setAttach, so a setPeer
   * that is not followed by a setAttach cannot survive a restart as a half-written grant.
   */
  function setPeer(grantId, { peerInstanceId = '', peerName = '' } = {}) {
    const record = byId.get(String(grantId || ''));
    if (!record) return false;
    record.peerInstanceId = String(peerInstanceId || '');
    record.peerName = String(peerName || '');
    _enqueueWrite();
    return true;
  }

  /**
   * synchronous verification over in-memory state. Returns the grant (a public copy
   * WITHOUT the secret hash), or null when the token is malformed, unknown, revoked, expired
   * (expiresAt !== null && now() >= expiresAt) or orphaned.
   */
  function verify(token) {
    const grantId = grantIdOf(token);
    if (!grantId) return null;
    const record = byId.get(grantId);
    if (!record) return null;
    if (!_secretMatches(record, _secretOf(token))) return null;
    if (record.revokedAt !== null) return null;
    if (record.orphanedAt !== null) return null;
    if (record.expiresAt !== null && _now() >= record.expiresAt) return null;
    return {
      grantId: record.grantId,
      peerInstanceId: record.peerInstanceId,
      peerName: record.peerName,
      scopes: [...record.scopes],
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }

  /** this grant stops verifying immediately (no re-read of the file needed). */
  function revoke(grantId) {
    const record = byId.get(String(grantId || ''));
    if (!record) return false;
    record.revokedAt = _now();
    _enqueueWrite();
    return true;
  }

  /** B forgot the link (attach 401) — shown in the list, never deleted. */
  function markOrphaned(grantId) {
    const record = byId.get(String(grantId || ''));
    if (!record) return false;
    record.orphanedAt = _now();
    _enqueueWrite();
    return true;
  }

  /**
   * lastUsedAt lives in memory and reaches the disk at most once per LAST_USED_FLUSH_MS. The
   * deferred case is landed by the next mutation or by an explicit flush() — no timer is created.
   */
  function touch(grantId) {
    const record = byId.get(String(grantId || ''));
    if (!record) return;
    record.lastUsedAt = _now();
    pending = true;
    if (_now() - lastFlushAt >= LAST_USED_FLUSH_MS) _enqueueWrite();
  }

  /** Resolve once the current snapshot is on disk (a no-op read when nothing is pending). */
  function flush() {
    return pending ? _enqueueWrite() : queue;
  }

  /** The public list — no secretHash, no attachToken. */
  function list() {
    return grants.map(_publicGrant);
  }

  /** The internal record, for the seams that legitimately need attachToken/urls. */
  function get(grantId) {
    return byId.get(String(grantId || '')) || null;
  }

  return {
    load,
    mint,
    setAttach,
    setPeer,
    verify,
    revoke,
    markOrphaned,
    touch,
    flush,
    list,
    get,
    // Diagnostics only: a persist failure is recorded, never thrown from flush()'s tail.
    lastWriteError: () => lastWriteError,
    _file,
  };
}

// The process singleton lib/auth-context.js verifies against. auth-context's branch is SYNCHRONOUS
// (no I/O on the auth path), so it reads this instance's in-memory state; boot loads it once (see
// lib/api/reach.js's boot()) before routes are served.
let _singleton = null;

function getGrantStore() {
  if (!_singleton) _singleton = createGrantStore();
  return _singleton;
}

/** Test seam: drop the singleton so a test can point CTM_DATA_DIR at a temp dir first. */
function _resetGrantStoreForTests() {
  _singleton = null;
}

module.exports = {
  GRANT_PREFIX,
  GRANT_ID_ALPHABET,
  GRANT_ID_LENGTH,
  SCOPE_SETS,
  EXPIRY_30D_MS,
  EXPIRY_KINDS,
  LAST_USED_FLUSH_MS,
  createGrantStore,
  getGrantStore,
  grantIdOf,
  _resetGrantStoreForTests,
};
