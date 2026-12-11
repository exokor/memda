'use strict';

// The member encryption key and the credential envelope primitives.
//
// WHAT THIS MODULE IS. The pool already pins ONE Ed25519 key per machine (`lib/peer-identity.js`,
// `memberKey`) and uses it only to sign/verify. A SECOND, distinct X25519 key pair is added (Node's
// own advice and libsodium's: never reuse a signing key for key exchange), publishes its public half
// as `encKey` (base64 SPKI DER) bound to the machine by an Ed25519 signature over
// `ENCKEY_BIND\n<instanceId>\n<encKey>`, and hides it behind `encKeySig`. This builds the
// credential envelope on top: ONE random content key K per item revision, the bundle sealed once with
// K (ChaCha20-Poly1305), and K wrapped once per recipient (X25519 ECDH with a fresh ephemeral key,
// HKDF-SHA-256, ChaCha20-Poly1305). This is the `age`/HPKE shape assembled from `node:crypto` alone:
// no native module, no BoringSSL HPKE API (none exists on the pinned Node).
//
// RULES THIS FILE IS WRITTEN TO.
//   * SYNC, NEVER THROWS ON A KEY LOAD: `loadEncIdentity` mirrors `lib/peer-identity.js`
//     `loadMemberIdentity` — sync, cached per dataDir, and `null` (never a throw) when the dir is
//     unusable, so a machine with no encryption identity advertises no `encKey`.
//   * NO LOGGING, NO I/O AT REQUIRE TIME: the module is inert until a function is called; the only
//     local dependency (`./data-dir`) is required lazily, and nothing here reaches `db.js` (the
//     Ed25519 VERIFIER is inlined with `node:crypto`, and the SIGNER is injected by the caller), so
//     this module adds no require cycle.
//   * `open` and `rewrap` answer every malformed or hostile input with a NAMED code, never a raw
//     crypto error: `origin_unknown` (no origin key to verify against), `bad_signature`,
//     `payload_mismatch`, `no_wrap_for_self`, `decrypt_failed`, `version_unsupported`.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// The owner-only dir + atomic write are the platform seam's, never a raw mkdir/write/rename here
// (platform-seam-lint pattern 6: no raw mode literal and no raw sync primitive outside
// packages/shared/platform/). `secure-fs` owns the 0700 root + `OWNER_FILE_MODE` (0600); `fs-replace` is the
// tree's ONE temp-file + fsync + rename implementation, so this key file is written exactly the way
// `lib/peer-identity.js` writes the member key — without this module spelling the primitives itself.
const { ensurePrivateRootSync, OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace.js');

// Fixed, public vocabulary.
const VERSION = 1;
const AAD_PREFIX = 'ctm-pool-cred-v1';
const WRAP_INFO = 'ctm-pool-cred-wrap-v1';
const ENCKEY_BIND = 'ctm-pool-enckey-v1';

// The one private file this module owns, in the SAME directory the member key lives in.
const KEY_DIR_NAME = 'peer-identity';
const ENC_KEY_FILE = 'member-x25519.pem';

// The X25519 SPKI DER prefix is fixed at 12 bytes (`302a300506032b656e032100`); the raw public key is
// the final 32 bytes. Asserted on every read, so a non-X25519 key can never be used as a recipient.
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const SPKI_BYTES = 44;
const RAW_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** The named refusal a caller can branch on (`err.code`), never a bare crypto error. */
class PoolCredentialError extends Error {
  constructor(code, message) {
    super(message || `pool credential crypto failed: ${code}`);
    this.name = 'PoolCredentialError';
    this.code = code;
  }
}

// --- canonical JSON ----------------------------------------------------------------------------

/**
 * Canonical JSON — object keys sorted recursively, arrays in order, no whitespace, and an
 * `undefined` anywhere (a value, or an array slot) is refused rather than silently dropped the way
 * `JSON.stringify` drops an object property. Two callers that build the same facts in a different key
 * order therefore produce the SAME bytes, which is what makes the header signature stable.
 *
 * @param {*} value
 * @returns {string}
 */
function canonicalJSON(value) {
  return _canonical(value);
}

function _canonical(value) {
  if (value === undefined) throw new Error('canonicalJSON: undefined is not a JSON value');
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalJSON: a non-finite number is not a JSON value');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(_canonical).join(',')}]`;
  if (type === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${_canonical(value[key])}`).join(',')}}`;
  }
  throw new Error(`canonicalJSON: unsupported value type ${type}`);
}

// --- the member encryption identity -----------------------------------------------------

/** Lazily resolved `getDataDir` — keeps the module require-inert and dependency-light. */
function _getDataDir() {
  try {
    return require('./data-dir').getDataDir();
  } catch {
    return ''; // expected: no data-dir module in this tree ⇒ no resolvable dir (never fatal)
  }
}

/** Mirrors `lib/peer-identity.js` `_resolveDataDir`: an explicit dir wins, else the process data dir. */
function _resolveDataDir(dataDir) {
  try {
    const raw = typeof dataDir === 'string' ? dataDir.trim() : '';
    return raw ? path.resolve(raw) : String(_getDataDir() || '');
  } catch {
    return ''; // expected: no resolvable data dir ⇒ no identity (never a throw on a caller's path)
  }
}

/** The SPKI DER, base64 — the machine's public `encKey`. */
function _encKeyOf(publicKey) {
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

// dir 0700 / file 0600, via the platform seam's atomic write (packages/shared/platform/fs-replace.js, which
// opens the temp file 0600 and renames it over the target; packages/shared/platform/secure-fs.js creates the
// owner-only dir) — the same on-disk shape `lib/peer-identity.js` `_writeNewKeyFile` produces, with
// no raw fs primitive or mode literal in this module.
function _writeNewEncKeyFile(filePath) {
  const { privateKey } = crypto.generateKeyPairSync('x25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  ensurePrivateRootSync(path.dirname(filePath));
  writeFileAtomicSync(filePath, pem, { mode: OWNER_FILE_MODE });
  return pem;
}

function _readEncKeyFile(filePath) {
  try {
    const pem = fs.readFileSync(filePath, 'utf8');
    return pem.trim() ? pem : '';
  } catch {
    return ''; // expected: no key yet (first use) — the caller mints one
  }
}

/** An X25519 private KeyObject from a stored PEM, or `null` for anything unparseable / wrong type. */
function _parseEncPrivate(pem) {
  try {
    const privateKey = crypto.createPrivateKey(pem);
    return privateKey.asymmetricKeyType === 'x25519' ? privateKey : null;
  } catch {
    return null; // expected: a damaged/garbage file is re-minted, not used
  }
}

// dataDir -> { privateKey, publicKey, encKey }. Module state, like every other cache in this family:
// it dies with the process, and a restart simply re-reads the file. Only a SUCCESSFUL load is cached
// (mirroring `lib/peer-identity.js`), so a dir that is momentarily unwritable is retried, not doomed.
const _identityCache = new Map();

/**
 * Load or create this machine's X25519 key. Sync and cached per dataDir; NEVER throws — an
 * unreadable or unwritable dir answers `null` so the caller advertises nothing rather than failing.
 * The file is (re-)minted only when it is absent or unparseable; a readable, parsing key is
 * reused, so the published `encKey` is stable across a reload.
 *
 * @param {{dataDir?:string}} [opts]
 * @returns {{privateKey: import('node:crypto').KeyObject, publicKey: import('node:crypto').KeyObject, encKey: string}|null}
 */
function loadEncIdentity({ dataDir } = {}) {
  const dir = _resolveDataDir(dataDir);
  if (!dir) return null;
  const cached = _identityCache.get(dir);
  if (cached) return cached;
  try {
    const keyPath = path.join(dir, KEY_DIR_NAME, ENC_KEY_FILE);
    let privateKey = _parseEncPrivate(_readEncKeyFile(keyPath));
    if (!privateKey) {
      privateKey = crypto.createPrivateKey(_writeNewEncKeyFile(keyPath));
    }
    const publicKey = crypto.createPublicKey(privateKey);
    if (publicKey.asymmetricKeyType !== 'x25519') throw new Error('not x25519');
    const identity = { privateKey, publicKey, encKey: _encKeyOf(publicKey) };
    _identityCache.set(dir, identity);
    return identity;
  } catch {
    return null; // expected: an unusable data dir ⇒ this machine advertises no encKey (never fatal)
  }
}

// --- the capture-by-digest salt ---------------------------------------------------------

// The per-machine capture-by-digest salt — 32 random bytes in `<dataDir>/peer-identity/`, dir
// 0700 / file 0600 via the platform seam (the same on-disk shape `_writeNewEncKeyFile` mints the key
// with), created once and cached. It NEVER leaves the machine: only the one-way digest it feeds is
// stored, so no secret ever becomes a column value.
const SALT_FILE_NAME = 'pool-cred-salt';
const SALT_BYTES = 32;
// dataDir -> Buffer, module state like `_identityCache` — dies with the process, and only a successful
// read/mint is cached, so a momentarily unwritable dir is retried rather than doomed.
const _saltCache = new Map();

/**
 * Load or create this machine's 32-byte capture-by-digest salt. Sync and cached per dataDir;
 * NEVER throws — an unreadable or unwritable dir answers `null`, so the caller falls back to its own
 * derived value rather than failing.
 *
 * @param {{dataDir?:string}} [opts]
 * @returns {Buffer|null}
 */
function loadCredSalt({ dataDir } = {}) {
  const dir = _resolveDataDir(dataDir);
  if (!dir) return null;
  const cached = _saltCache.get(dir);
  if (cached) return cached;
  const filePath = path.join(dir, KEY_DIR_NAME, SALT_FILE_NAME);
  try {
    const existing = fs.readFileSync(filePath);
    if (existing.length === SALT_BYTES) { _saltCache.set(dir, existing); return existing; }
  } catch {
    /* expected: no salt yet (first use) — mint one below */
  }
  try {
    const salt = crypto.randomBytes(SALT_BYTES);
    ensurePrivateRootSync(path.dirname(filePath));
    writeFileAtomicSync(filePath, salt, { mode: OWNER_FILE_MODE });
    _saltCache.set(dir, salt);
    return salt;
  } catch {
    return null; // expected: an unwritable data dir falls back to the caller's derived salt (never fatal)
  }
}

// --- the encKey binding -----------------------------------------------------------------

/** `ENCKEY_BIND + '\n' + instanceId + '\n' + encKey` — the exact signed string. */
function encKeyBinding({ instanceId, encKey } = {}) {
  return `${ENCKEY_BIND}\n${_text(instanceId)}\n${_text(encKey)}`;
}

/**
 * Verify an Ed25519 detached signature over `text` against a base64 SPKI DER `memberKey`.
 *
 * This is `lib/peer-identity.js verifyDetached` (`:206`) INLINED with `node:crypto` alone — the exact
 * same operation, byte for byte: the text is utf8, the signature is base64, the key is a base64 SPKI
 * DER restricted to an Ed25519 KeyObject, and every malformed input answers `false`. Inlining it here
 * (rather than requiring `./peer-identity`) is what keeps this module free of the require cycle that
 * ran through `peer-identity` → `db.js`.
 */
function _verifyDetached(text, signature, memberKey) {
  const keyText = _text(memberKey).trim();
  if (!keyText) return false;
  let keyObject;
  try {
    keyObject = crypto.createPublicKey({ key: Buffer.from(keyText, 'base64'), format: 'der', type: 'spki' });
  } catch {
    return false; // expected: an unparseable pinned key verifies nothing
  }
  if (keyObject.asymmetricKeyType !== 'ed25519') return false;
  const bytes = Buffer.from(_text(signature), 'base64');
  if (bytes.length === 0) return false;
  try {
    return crypto.verify(null, Buffer.from(_text(text), 'utf8'), keyObject, bytes) === true;
  } catch {
    return false; // expected: a key/signature pair crypto cannot process ⇒ not verified
  }
}

/**
 * Sign the encKey binding with this machine's Ed25519 member key. The signer is REQUIRED:
 * `signDetached` is the caller's own primitive (normally `lib/peer-identity.js signDetached`) and a
 * missing one is a programming error, so it throws `TypeError` rather than silently signing nothing.
 * A signer that returns nothing/throws means no signature — never a throw on the sign path.
 *
 * @param {{instanceId:string, encKey:string}} args
 * @param {{signDetached:Function}} opts
 * @returns {string} base64 Ed25519 signature, or ''
 */
function signEncKey({ instanceId, encKey } = {}, { signDetached } = {}) {
  if (typeof signDetached !== 'function') throw new TypeError('signEncKey: signDetached is required');
  const binding = encKeyBinding({ instanceId, encKey });
  try {
    return String(signDetached(binding) || '');
  } catch {
    return ''; // expected: an injected signer that throws ⇒ no signature (never a throw on the sign path)
  }
}

/**
 * Verify `encKeySig` over the encKey binding against a PINNED memberKey (base64 Ed25519 SPKI DER),
 * the row's own key. Every malformed input answers `false` — never a throw.
 *
 * @param {{instanceId:string, encKey:string, encKeySig:string, memberKey:string}} args
 * @returns {boolean}
 */
function verifyEncKey({ instanceId, encKey, encKeySig, memberKey } = {}) {
  const encKeyText = _text(encKey);
  const sig = _text(encKeySig);
  if (!encKeyText || !sig || !_text(memberKey)) return false;
  return _verifyDetached(encKeyBinding({ instanceId, encKey: encKeyText }), sig, memberKey);
}

// --- the envelope -------------------------------------------------------------

/**
 * Seal one item revision. One random 32-byte content key `K` encrypts the canonical bundle
 * once; `K` is wrapped once per recipient. The origin signs the canonical header with its Ed25519
 * member key, so a recipient can prove who sealed it.
 *
 * @param {{bundle:*, itemKey:string, groupId:string, rev:number, origin:string,
 *          recipients:Array<{instanceId:string, encKey:string}>}} args
 * @param {{signDetached:Function}} opts the header signer (REQUIRED — normally peer-identity's)
 * @returns {{v:number, itemKey:string, groupId:string, rev:number, origin:string,
 *            payloadSha256:string, payload:{nonce:string, ct:string},
 *            wraps:Object<string,{epk:string, nonce:string, ct:string}>, sig:string}}
 */
function seal({ bundle, itemKey, groupId, rev, origin, recipients } = {}, { signDetached } = {}) {
  const contentKey = crypto.randomBytes(RAW_KEY_BYTES);
  const aad = _aad(itemKey, groupId, rev, origin);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const ct = _encrypt(contentKey, nonce, Buffer.from(canonicalJSON(bundle), 'utf8'), aad);
  const payload = { nonce: nonce.toString('base64'), ct: ct.toString('base64') };
  const payloadSha256 = _sha256hex(ct);
  const header = { v: VERSION, itemKey, groupId, rev, origin, payloadSha256 };
  const wraps = {};
  for (const recipient of Array.isArray(recipients) ? recipients : []) {
    const instanceId = _text(recipient && recipient.instanceId);
    if (!instanceId) continue;
    wraps[instanceId] = _wrapKey(contentKey, recipient, itemKey, rev, aad);
  }
  return { v: VERSION, itemKey, groupId, rev, origin, payloadSha256, payload, wraps, sig: _signHeader(header, signDetached) };
}

/**
 * Holder path. Re-derives the SAME content key `K` by opening this holder's own wrap, checks
 * the payload digest and that the bundle it would seal now digests to the same value, then wraps `K`
 * for the new recipients only. The original envelope is never mutated.
 *
 * NOTE: re-deriving `K` needs the holder's own instance id and
 * private key and the origin's memberKey to check the header signature, so those are accepted here
 * beside `envelope`/`plaintextBundle`/`recipients`. The payload-shape (`-> { [instanceId]: wrap }`) is
 * exactly the `seal()` `wraps` shape.
 *
 * @param {{envelope:Object, plaintextBundle:*, recipients:Array<{instanceId:string, encKey:string}>,
 *          selfInstanceId:string, privateKey:import('node:crypto').KeyObject, originMemberKey:string}} args
 * @returns {Object<string,{epk:string, nonce:string, ct:string}>}
 * @throws {PoolCredentialError}
 */
function rewrap({ envelope, plaintextBundle, recipients, selfInstanceId, privateKey, originMemberKey } = {}) {
  const header = _openHeader(envelope, originMemberKey);
  const payload = envelope.payload && typeof envelope.payload === 'object' ? envelope.payload : {};
  const ct = _b64(payload.ct);
  if (_sha256hex(ct) !== header.payloadSha256) throw new PoolCredentialError('payload_mismatch', 'payload digest does not match the signed header');
  const aad = _aad(header.itemKey, header.groupId, header.rev, header.origin);
  const contentKey = _openContentKey({ envelope, selfInstanceId, privateKey, header, aad });
  // The holder must be re-wrapping the SAME plaintext the envelope already carries: re-encrypting it
  // with the stored nonce and the same K is deterministic, so any difference is a mismatch, not news.
  const reCt = _encrypt(contentKey, _b64(payload.nonce), Buffer.from(canonicalJSON(plaintextBundle), 'utf8'), aad);
  if (!reCt.equals(ct)) throw new PoolCredentialError('payload_mismatch', 'plaintext bundle does not match the sealed payload');
  const wraps = {};
  for (const recipient of Array.isArray(recipients) ? recipients : []) {
    const instanceId = _text(recipient && recipient.instanceId);
    if (!instanceId) continue;
    wraps[instanceId] = _wrapKey(contentKey, recipient, header.itemKey, header.rev, aad);
  }
  return wraps;
}

/**
 * Open one envelope for `selfInstanceId`. Verifies the version, the origin signature and
 * the payload digest before it ever touches a key, then unwraps `K` and decrypts the bundle.
 *
 * @param {{envelope:Object, selfInstanceId:string, privateKey:import('node:crypto').KeyObject,
 *          originMemberKey:string}} args
 * @returns {*} the sealed bundle (parsed JSON)
 * @throws {PoolCredentialError} with `.code` ∈ origin_unknown | bad_signature | payload_mismatch |
 *         no_wrap_for_self | decrypt_failed | version_unsupported
 */
function open({ envelope, selfInstanceId, privateKey, originMemberKey } = {}) {
  const header = _openHeader(envelope, originMemberKey);
  const payload = envelope.payload && typeof envelope.payload === 'object' ? envelope.payload : {};
  const ct = _b64(payload.ct);
  if (_sha256hex(ct) !== header.payloadSha256) throw new PoolCredentialError('payload_mismatch', 'payload digest does not match the signed header');
  const aad = _aad(header.itemKey, header.groupId, header.rev, header.origin);
  const contentKey = _openContentKey({ envelope, selfInstanceId, privateKey, header, aad });
  let plaintext;
  try {
    plaintext = _decrypt(contentKey, _b64(payload.nonce), ct, aad);
  } catch {
    throw new PoolCredentialError('decrypt_failed', 'payload authentication failed');
  }
  return JSON.parse(plaintext.toString('utf8'));
}

// --- internals ---------------------------------------------------------------------------------

/**
 * The version + origin-signature + payload-digest gate shared by `open` and `rewrap`: it returns the
 * reconstructed header (the `{ v, itemKey, groupId, rev, origin, payloadSha256 }`) or throws the
 * named refusal. Version is checked first, then the origin key's presence, then the signature — so a
 * tampered header field is a `bad_signature`, never a later surprise.
 */
function _openHeader(envelope, originMemberKey) {
  if (!envelope || typeof envelope !== 'object') throw new PoolCredentialError('version_unsupported', 'no envelope');
  if (Number(envelope.v) !== VERSION) throw new PoolCredentialError('version_unsupported', `unsupported envelope version ${envelope.v}`);
  if (!_text(originMemberKey)) throw new PoolCredentialError('origin_unknown', 'no origin member key to verify against');
  const header = {
    v: envelope.v,
    itemKey: envelope.itemKey,
    groupId: envelope.groupId,
    rev: envelope.rev,
    origin: envelope.origin,
    payloadSha256: envelope.payloadSha256,
  };
  if (!_verifyHeader(header, envelope.sig, originMemberKey)) throw new PoolCredentialError('bad_signature', 'header signature did not verify');
  if (typeof header.payloadSha256 !== 'string' || !header.payloadSha256) throw new PoolCredentialError('payload_mismatch', 'no payload digest in the header');
  return header;
}

/** Derive and unwrap the content key from this recipient's own wrap, or throw a named refusal. */
function _openContentKey({ envelope, selfInstanceId, privateKey, header, aad }) {
  const wraps = envelope.wraps && typeof envelope.wraps === 'object' && !Array.isArray(envelope.wraps) ? envelope.wraps : {};
  const selfWrap = selfInstanceId ? wraps[_text(selfInstanceId)] : null;
  if (!selfWrap || typeof selfWrap !== 'object') throw new PoolCredentialError('no_wrap_for_self', 'no wrap for this recipient');
  if (!privateKey || typeof privateKey !== 'object') throw new PoolCredentialError('decrypt_failed', 'no private key');
  try {
    return _unwrapKey(selfWrap, privateKey, header.itemKey, header.rev, _text(selfInstanceId), aad);
  } catch {
    throw new PoolCredentialError('decrypt_failed', 'wrap authentication failed');
  }
}

/** The signed header bytes, with the caller's REQUIRED signer. Throws when no signer is supplied. */
function _signHeader(header, signDetached) {
  if (typeof signDetached !== 'function') throw new TypeError('seal: signDetached is required');
  const sig = String(signDetached(canonicalJSON(header)) || '');
  if (!sig) throw new Error('seal: the signer produced no signature');
  return sig;
}

function _verifyHeader(header, sig, originMemberKey) {
  let canonical;
  try {
    canonical = canonicalJSON(header);
  } catch {
    return false; // expected: an unbuildable canonical header cannot be verified
  }
  return _verifyDetached(canonical, _text(sig), originMemberKey);
}

/** `AAD_PREFIX + '|' + itemKey + '|' + groupId + '|' + rev + '|' + origin`. */
function _aad(itemKey, groupId, rev, origin) {
  return `${AAD_PREFIX}|${_text(itemKey)}|${_text(groupId)}|${_text(rev)}|${_text(origin)}`;
}

/** Wrap the content key `K` for ONE recipient: X25519 ECDH + HKDF-SHA-256 + ChaCha20-Poly1305. */
function _wrapKey(contentKey, recipient, itemKey, rev, aad) {
  const recipientKey = crypto.createPublicKey({ key: Buffer.from(_text(recipient.encKey), 'base64'), format: 'der', type: 'spki' });
  const ephemeral = crypto.generateKeyPairSync('x25519');
  const shared = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipientKey });
  const salt = Buffer.concat([_rawPublic(ephemeral.publicKey), _rawPublic(recipientKey)]);
  const info = `${WRAP_INFO}|${_text(itemKey)}|${_text(rev)}|${_text(recipient.instanceId)}`;
  const wrapKey = Buffer.from(crypto.hkdfSync('sha256', shared, salt, info, RAW_KEY_BYTES));
  const nonce = crypto.randomBytes(NONCE_BYTES);
  return {
    epk: ephemeral.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    nonce: nonce.toString('base64'),
    ct: _encrypt(wrapKey, nonce, contentKey, aad).toString('base64'),
  };
}

/** Re-derive `K` from this recipient's wrap. Throws on any malformed field (the caller names it). */
function _unwrapKey(wrap, privateKey, itemKey, rev, selfInstanceId, aad) {
  const ephemeralKey = crypto.createPublicKey({ key: _b64(wrap.epk), format: 'der', type: 'spki' });
  const selfPublic = crypto.createPublicKey(privateKey);
  const shared = crypto.diffieHellman({ privateKey, publicKey: ephemeralKey });
  const salt = Buffer.concat([_rawPublic(ephemeralKey), _rawPublic(selfPublic)]);
  const info = `${WRAP_INFO}|${_text(itemKey)}|${_text(rev)}|${_text(selfInstanceId)}`;
  const wrapKey = Buffer.from(crypto.hkdfSync('sha256', shared, salt, info, RAW_KEY_BYTES));
  return _decrypt(wrapKey, _b64(wrap.nonce), _b64(wrap.ct), aad);
}

/** The final 32 bytes of an X25519 SPKI DER, asserting the fixed 12-byte prefix. */
function _rawPublic(keyObject) {
  const der = keyObject.export({ type: 'spki', format: 'der' });
  if (der.length !== SPKI_BYTES || !der.subarray(0, X25519_SPKI_PREFIX.length).equals(X25519_SPKI_PREFIX)) {
    throw new Error('not an X25519 SPKI public key');
  }
  return der.subarray(X25519_SPKI_PREFIX.length, SPKI_BYTES);
}

/** ChaCha20-Poly1305 seal: returns `ciphertext || tag16`. */
function _encrypt(key, nonce, plaintext, aad) {
  const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

/** ChaCha20-Poly1305 open: throws on a bad authentication tag (the caller maps it to `decrypt_failed`). */
function _decrypt(key, nonce, ciphertext, aad) {
  if (!Buffer.isBuffer(ciphertext) || ciphertext.length < TAG_BYTES) throw new Error('ciphertext too short');
  const tag = ciphertext.subarray(ciphertext.length - TAG_BYTES);
  const body = ciphertext.subarray(0, ciphertext.length - TAG_BYTES);
  const decipher = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

function _sha256hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** base64 → Buffer, tolerant of every malformed input ('' yields an empty buffer, never a throw). */
function _b64(value) {
  try {
    return Buffer.from(_text(value), 'base64');
  } catch {
    return Buffer.alloc(0); // expected: an unreadable field becomes empty bytes, never a thrown open
  }
}

function _text(value) {
  return value === undefined || value === null ? '' : String(value);
}

module.exports = {
  VERSION,
  AAD_PREFIX,
  WRAP_INFO,
  ENCKEY_BIND,
  PoolCredentialError,
  loadEncIdentity,
  loadCredSalt,
  encKeyBinding,
  signEncKey,
  verifyEncKey,
  seal,
  rewrap,
  open,
  canonicalJSON,
};
