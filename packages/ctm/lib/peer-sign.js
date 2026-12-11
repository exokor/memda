'use strict';

// The peer proof/sign CORE, and a LEAF.
//
// WHY THIS FILE EXISTS. The proven-peer-identity work put the RFC 9421 signature
// primitives, the key loader, the nonce/replay cache and the request-proof readers in
// lib/peer-identity.js — the same module that also resolves the machine ROSTER (lib/machine-pool.js,
// ../db-owner-client, lib/population-configuration.js, lib/hub-role.js). Every caller that only wanted
// the pure half (sign one request, verify one signature, read one proof-bound body) therefore dragged
// the whole roster/db closure in with it: dependency-lint saw a cycle and test-reach-lint counted the
// callers as reaching db.js.
//
// WHY THE WHOLE CORE MOVED HERE (and not just the primitives). A half-split — the primitives here, the
// readers in lib/peer-identity.js — would still make every reader caller reach the roster. So the
// split follows the STATE, not the name: anything that reads only `req.ctmAuth`, its own headers, its
// own body, or an injected `keyFor`/`opts.dataDir` lives here; anything that needs this machine's
// roster, its instance id, or its coordinator role stays in lib/peer-identity.js (which re-exports
// every public name below, so an untouched caller keeps working).
//
// SO WHAT MAY THIS FILE REQUIRE? Node builtins and leaves only. `lib/data-dir.js` is the one non-builtin
// (`node:os`/`node:path` + `lib/env-flags.js` -> `tools/lib-env-flags-core.js`). Nothing here may reach
// db.js, directly or transitively: `node ../../tools/dependency-lint.js --config lint/dependency-rules.json`
// and `node ../../tools/test-reach-lint.js --config lint/test-reach-baseline.json` enforce it.
//
// WHY THERE IS NO KEY-PROVIDER SEAM. The outbound signer needs this machine's private key. The key
// loader (`loadMemberIdentity` below) is a pure file read under the CTM data dir plus an in-process
// cache, so it is itself a leaf — moving it here keeps `signRequest`'s behaviour byte-for-byte
// identical (including its `peer_identity_unavailable` refusal when there is no usable key) with no
// registration order to get wrong. A registration seam (`setOutboundKeyProvider`) was the alternative;
// it was rejected because it would make signing depend on some OTHER module having loaded first, and
// the failure mode of a missing registration is a silently unsigned dial — exactly what this module
// exists to prevent.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { getDataDir } = require('./data-dir');
const { renameReplaceSync } = require('@memda/shared/platform/fs-replace.js'); // The one atomic-replace rule

// --- fixed, public vocabulary -----------------------------------------------------------------

// The one directory this module owns, under the CTM data dir.
const KEY_DIR_NAME = 'peer-identity';
const KEY_FILE = 'member-ed25519.pem';
// RFC 9421 section 2.1 signature label (uses `peer` for both Signature-Input and Signature).
const SIG_LABEL = 'peer';
// The covered components, in the order the signature base lists them.
const SIG_COMPONENTS = Object.freeze(['@method', '@path', 'content-digest']);
// The desktop-browser owner credential
// rides a hub->box peer forward as this header. It is an OPTIONAL FOURTH covered component — a request
// that CARRIES the header must also COVER it, and a request that covers it must carry it, so
// `auth.proven === true` (written from a verified signature) implies the value the box reads is the value
// the sender signed. The pairing stays backward compatible: a legacy 3-component signature with no header
// verifies exactly as it did before, and a present-but-uncovered header is `peer_sig_malformed`, never a
// pass. This is the header's ONE spelling; lib/program/owner-auth.js re-exports it for the forwarder.
const OWNER_DEVICE_HEADER = 'x-ctm-owner-device';
const SIG_ALG = 'ed25519';
// The acceptance window and the replay window.
const MAX_SKEW_MS = 120_000;
const NONCE_TTL_MS = 300_000;
const NONCE_CACHE_MAX = 10_000;

// The refusal codes, in the order `verifyRequest` checks them.
const PEER_SIG_CODES = Object.freeze({
  MISSING: 'peer_sig_missing',
  MALFORMED: 'peer_sig_malformed',
  ALG: 'peer_sig_alg',
  UNKNOWN_KEY: 'peer_sig_unknown_key',
  STALE: 'peer_sig_stale',
  DIGEST: 'peer_sig_digest',
  INVALID: 'peer_sig_invalid',
  REPLAY: 'peer_sig_replay',
});

class PeerIdentityError extends Error {
  constructor(code, message) {
    super(message || `peer identity operation failed: ${code}`);
    this.name = 'PeerIdentityError';
    this.code = code;
  }
}

// --- paths + identity --------------------------------------------------------------------------

function _resolveDataDir(dataDir) {
  try {
    const raw = typeof dataDir === 'string' ? dataDir.trim() : '';
    return raw ? path.resolve(raw) : getDataDir();
  } catch {
    return ''; // expected: no resolvable data dir ⇒ no identity (never a throw on a caller's path)
  }
}

/** `<dataDir>/peer-identity/member-ed25519.pem` — the one private file this module owns. */
function memberIdentityPath(dataDir) {
  return path.join(_resolveDataDir(dataDir), KEY_DIR_NAME, KEY_FILE);
}

// The SPKI DER, base64 — the machine's public `memberKey`.
function _memberKeyOf(publicKey) {
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

// dir 0700 / file 0600, via a temp file and a rename so a reader never sees a partial key.
function _writeNewKeyFile(filePath) {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(temporary, pem, { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    renameReplaceSync(temporary, filePath);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* expected: a partial temp file is being discarded; nothing published reads it */ }
    throw error;
  }
  return pem;
}

// A stored file is only used when it is readable and still parses; anything else is re-minted (the
// row it came from is a machine-local file, so "unreadable" can only mean a damaged install).
function _readKeyFile(filePath) {
  try {
    const pem = fs.readFileSync(filePath, 'utf8');
    return pem.trim() ? pem : '';
  } catch {
    return ''; // expected: no key yet (first use) — the caller mints one
  }
}

// dataDir -> { privateKey, publicKey, memberKey, keyPath } | undefined. Module state, like every other
// cache in this family: it dies with the process, and a restart simply re-reads the file.
const _identityCache = new Map();

/**
 * Load or create this machine's key. Sync and cached per dataDir; NEVER throws — an unreadable
 * or unwritable dir answers `null` so the caller advertises nothing rather than failing.
 *
 * @param {{dataDir?:string}} [opts]
 * @returns {{privateKey: import('node:crypto').KeyObject, publicKey: import('node:crypto').KeyObject, memberKey: string, keyPath: string, dataDir: string}|null}
 */
function loadMemberIdentity({ dataDir } = {}) {
  const dir = _resolveDataDir(dataDir);
  if (!dir) return null;
  const cached = _identityCache.get(dir);
  if (cached) return cached;
  try {
    const keyPath = path.join(dir, KEY_DIR_NAME, KEY_FILE);
    const pem = _readKeyFile(keyPath) || _writeNewKeyFile(keyPath);
    const privateKey = crypto.createPrivateKey(pem);
    const publicKey = crypto.createPublicKey(privateKey);
    if (publicKey.asymmetricKeyType !== SIG_ALG) return null;
    const identity = { privateKey, publicKey, memberKey: _memberKeyOf(publicKey), keyPath, dataDir: dir };
    _identityCache.set(dir, identity);
    return identity;
  } catch {
    return null; // expected: an unusable data dir ⇒ this machine advertises no peer block (never fatal)
  }
}

/** @returns {string} base64 SPKI DER of this machine's public key, or '' when there is none. */
function selfMemberKey(opts = {}) {
  const identity = loadMemberIdentity(opts);
  return identity ? identity.memberKey : '';
}

// --- detached signatures over an arbitrary string ---------------------------------------
//
// The provenance chain (lib/prompt-origin-sign.js) signs its RFC 9421-style signature BASE — a
// multi-line string it owns — rather than an HTTP request, so it needs the two primitives below and
// nothing else. Both are the SAME Ed25519 operation `signRequest`/`verifyRequest` already perform
// (crypto.sign(null, …) / crypto.verify(null, …)); they only widen the input from a request shape to
// the signer's own string. Neither ever throws and neither ever returns key material: the signature
// is a detached base64 value, the verifier reads a PINNED public memberKey the caller already holds.

/**
 * Sign `text` with this machine's member key. Returns the detached signature as base64, or '' when
 * there is no usable key — a caller that asked to sign gets no signature back, never a throw.
 *
 * @param {string} text
 * @param {{dataDir?:string}} [opts] the same key-loader input `loadMemberIdentity` takes
 * @returns {string} base64 Ed25519 signature, or ''
 */
function signDetached(text, opts = {}) {
  const identity = loadMemberIdentity(opts);
  if (!identity) return '';
  try {
    return crypto.sign(null, Buffer.from(String(text === undefined || text === null ? '' : text), 'utf8'), identity.privateKey).toString('base64');
  } catch {
    return ''; // expected: a key crypto cannot sign with ⇒ no signature (never a throw on the sign path)
  }
}

/**
 * Verify a detached signature over `text` against a pinned public `memberKey` (base64 SPKI DER).
 * Returns false for every malformed input — never a throw.
 *
 * @param {string} text
 * @param {string} signature  base64 detached signature
 * @param {string} memberKey  base64 SPKI DER of the signer's public key
 * @returns {boolean}
 */
function verifyDetached(text, signature, memberKey) {
  const keyObject = _keyObjectFor(memberKey);
  if (!keyObject) return false;
  const bytes = Buffer.from(String(signature === undefined || signature === null ? '' : signature), 'base64');
  if (bytes.length === 0) return false;
  try {
    return crypto.verify(null, Buffer.from(String(text === undefined || text === null ? '' : text), 'utf8'), keyObject, bytes) === true;
  } catch {
    return false; // expected: a key/signature pair crypto cannot process ⇒ not verified
  }
}

// --- signature base ----------------------------------------------------------------------------

/** A path with no query and no fragment (`/api/hub-bridge/peer?x=1` ⇒ `/api/hub-bridge/peer`). */
function _pathOnly(value) {
  const raw = typeof value === 'string' ? value : String(value === undefined || value === null ? '' : value);
  const cut = raw.search(/[?#]/);
  return cut < 0 ? raw : raw.slice(0, cut);
}

/** The covered-component list — the three components, plus the desktop credential when it
 *  rides this request. `ownerDeviceSigned` is decided by the CALLER (present header on the sign side,
 *  the parsed `Signature-Input` on the verify side), never inferred from a value that might be empty. */
function _coveredComponents(ownerDeviceSigned) {
  return ownerDeviceSigned ? [...SIG_COMPONENTS, OWNER_DEVICE_HEADER] : SIG_COMPONENTS;
}

/** The `@signature-params` value: the covered-component list plus the four parameters. */
function _signatureParams({ created, nonce, keyid, ownerDeviceSigned = false }) {
  const components = _coveredComponents(ownerDeviceSigned).map((name) => `"${name}"`).join(' ');
  return `(${components});created=${created};nonce="${nonce}";keyid="${keyid}";alg="${SIG_ALG}"`;
}

/** The header value as it enters the signature base. Trimmed on BOTH sides so the signer and the
 *  verifier (whose header reader trims) can never disagree about the bytes they cover. */
function _ownerDeviceValue(value) {
  return String(value === undefined || value === null ? '' : value).trim();
}

/**
 * The RFC 9421 section 2.5 signature base for the covered components — one line per component plus
 * the `@signature-params` line, joined by "\n" with no trailing newline. `created` is epoch SECONDS;
 * `@method` is upper-cased; `@path` is the path only. When `ownerDeviceSigned` is true the
 * `x-ctm-owner-device` line is appended before `@signature-params` — the RFC 9421 order is the covered
 * list's order, so the extra component goes last.
 */
function signatureBase({ method, path: requestPath, contentDigest, created, nonce, keyid, ownerDevice, ownerDeviceSigned = false } = {}) {
  const lines = [
    `"@method": ${String(method === undefined || method === null ? '' : method).toUpperCase()}`,
    `"@path": ${_pathOnly(requestPath)}`,
    `"content-digest": ${String(contentDigest === undefined || contentDigest === null ? '' : contentDigest)}`,
  ];
  if (ownerDeviceSigned) lines.push(`"${OWNER_DEVICE_HEADER}": ${_ownerDeviceValue(ownerDevice)}`);
  lines.push(`"@signature-params": ${_signatureParams({ created, nonce, keyid, ownerDeviceSigned })}`);
  return lines.join('\n');
}

/** RFC 9530: `sha-256=:<base64(sha256(body))>:`. A string body is hashed as UTF-8 bytes. */
function _contentDigest(body) {
  const bytes = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === 'string' ? body : (body === undefined || body === null ? '' : String(body)), 'utf8');
  return `sha-256=:${crypto.createHash('sha256').update(bytes).digest('base64')}:`;
}

/**
 * Sign one request. Returns the three headers the wire format carries.
 *
 * Pass `ownerDevice` (the `ctm_owner_device` cookie's value) to ALSO cover
 * `x-ctm-owner-device` — the caller must then put that value on the wire as that header. Omitting it
 * (or passing '') signs exactly the legacy three components, byte-for-byte as before.
 *
 * @param {{method:string, path:string, body?:string|Buffer, keyid:string, now?:number, nonce?:string, ownerDevice?:string}} input
 * @param {{dataDir?:string}} [opts]
 * @returns {{'content-digest':string, 'signature-input':string, signature:string}}
 * @throws {PeerIdentityError} `peer_keyid_required` when `keyid` is empty after trimming — a key id
 *         is the caller's own instance id (RFC 9421 section 2.3: a lookup key, never an identity claim),
 *         and falling back to the member key made a receiver read the key as a new instance id
 *        . `peer_identity_unavailable`
 *         when there is no usable key — a caller that asked to sign must never get an unsigned
 *         request back.
 */
function signRequest({ method, path: requestPath, body, keyid, now = Date.now(), nonce, ownerDevice } = {}, opts = {}) {
  const identity = loadMemberIdentity(opts);
  if (!identity) throw new PeerIdentityError('peer_identity_unavailable', 'peer identity operation failed: peer_identity_unavailable');
  const stamp = Number(now);
  const created = Math.floor((Number.isFinite(stamp) ? stamp : Date.now()) / 1000);
  const effectiveNonce = nonce === undefined || nonce === null || nonce === ''
    ? crypto.randomBytes(16).toString('base64url')
    : String(nonce);
  // A key id is REQUIRED. An empty one is a caller fault, never a reason to sign under the
  // member key — the receiver would then read the key as the sender's new instance id.
  const id = keyid === undefined || keyid === null ? '' : String(keyid).trim();
  if (!id) throw new PeerIdentityError('peer_keyid_required', 'peer identity operation failed: peer_keyid_required');
  const contentDigest = _contentDigest(body);
  const ownerDeviceSigned = _ownerDeviceValue(ownerDevice) !== '';
  const base = signatureBase({
    method, path: requestPath, contentDigest, created, nonce: effectiveNonce, keyid: id,
    ownerDevice, ownerDeviceSigned,
  });
  const signature = crypto.sign(null, Buffer.from(base, 'utf8'), identity.privateKey).toString('base64');
  return {
    'content-digest': contentDigest,
    'signature-input': `${SIG_LABEL}=${_signatureParams({ created, nonce: effectiveNonce, keyid: id, ownerDeviceSigned })}`,
    signature: `${SIG_LABEL}=:${signature}:`,
  };
}

// --- verification ------------------------------------------------------------------------------

// One lowercase name -> string reader over the caller's header object. OWN DATA properties only (the
// machine-access-status rule): a header object with a throwing getter reads as absent, never as a
// thrown verify.
function _headerReader(headers) {
  const map = new Map();
  if (headers && (typeof headers === 'object' || typeof headers === 'function')) {
    for (const key of Object.keys(headers)) {
      let value;
      try {
        const descriptor = Object.getOwnPropertyDescriptor(headers, key);
        value = descriptor && 'value' in descriptor ? descriptor.value : undefined;
      } catch {
        value = undefined; // expected: a hostile Proxy throws on introspection ⇒ the header reads absent
      }
      if (value === undefined || value === null) continue;
      map.set(String(key).toLowerCase(), typeof value === 'string' ? value.trim() : String(value));
    }
  }
  return (name) => map.get(name) || '';
}

/** Split one `name=value` piece of a structured-field list. */
function _fieldPiece(piece) {
  const separator = piece.indexOf('=');
  if (separator <= 0) return null;
  const name = piece.slice(0, separator).trim().toLowerCase();
  let value = piece.slice(separator + 1).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  return { name, value };
}

/**
 * Parse `Signature-Input` (RFC 9421 section 4.1, the subset in use). Returns null for anything this
 * module cannot read EXACTLY — a different label, a different component list, or a missing parameter
 * is `peer_sig_malformed`, never a verified request.
 */
function _parseSignatureInput(raw) {
  const text = String(raw || '').trim();
  const separator = text.indexOf('=');
  if (separator <= 0) return null;
  if (text.slice(0, separator).trim().toLowerCase() !== SIG_LABEL) return null;
  const rest = text.slice(separator + 1).trim();
  if (!rest.startsWith('(')) return null;
  const close = rest.indexOf(')');
  if (close < 0) return null;
  const inner = rest.slice(1, close).trim();
  const components = (inner ? inner.split(/\s+/) : []).map((name) => name.replace(/^"|"$/g, '').toLowerCase());
  // The legacy three components, in order — the ONLY accepted list.
  const base = components.length === SIG_COMPONENTS.length
    && components.every((name, index) => name === SIG_COMPONENTS[index]);
  // ... and exactly one more: `x-ctm-owner-device` LAST (the desktop credential). Any other
  // length, order or name is `peer_sig_malformed`, never a verified request — so a signature can never
  // silently cover a component list this verifier has not been taught.
  const withOwnerDevice = components.length === SIG_COMPONENTS.length + 1
    && SIG_COMPONENTS.every((name, index) => name === components[index])
    && components[SIG_COMPONENTS.length] === OWNER_DEVICE_HEADER;
  if (!base && !withOwnerDevice) return null;
  const fields = {};
  for (const piece of rest.slice(close + 1).split(';')) {
    const parsed = _fieldPiece(piece.trim());
    if (parsed) fields[parsed.name] = parsed.value;
  }
  if (!/^\d+$/.test(fields.created || '')) return null;
  if (!fields.nonce || !fields.keyid) return null;
  return {
    created: Number(fields.created),
    nonce: fields.nonce,
    keyid: fields.keyid,
    alg: String(fields.alg || '').toLowerCase(),
    ownerDeviceSigned: withOwnerDevice,
  };
}

/**
 * Parse `Signature` (RFC 9421 section 4.2, the `:`-wrapped byte sequence form). Returns null for a different
 * label or an unwrapped value; an unreadable base64 body is handled by the caller as an invalid
 * signature.
 */
function _parseSignature(raw) {
  const text = String(raw || '').trim();
  const separator = text.indexOf('=');
  if (separator <= 0) return null;
  if (text.slice(0, separator).trim().toLowerCase() !== SIG_LABEL) return null;
  const value = text.slice(separator + 1).trim();
  if (value.length < 2 || !value.startsWith(':') || !value.endsWith(':')) return null;
  return Buffer.from(value.slice(1, -1), 'base64');
}

/** A base64 SPKI public key as a KeyObject, or null when it is not one (`peer_sig_unknown_key`). */
function _keyObjectFor(base64) {
  const text = String(base64 || '').trim();
  if (!text) return null;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === SIG_ALG ? key : null;
  } catch {
    return null; // expected: a key the caller cannot parse is an unknown key, never a thrown verify
  }
}

/**
 * The ONE `memberKey` validity rule — base64 of an Ed25519 SPKI DER — shared by the peer
 * lane and by the `machines.peer_json` normalizer/reader (db/parts/14-record-sync.js,
 * db/parts/08-migrate-to-2.js) so a stored key and a verified key are decided identically.
 */
function isEd25519MemberKey(value) {
  return !!_keyObjectFor(value);
}

// `${keyid}\n${nonce}` -> expiry (epoch ms). Bounded (NONCE_CACHE_MAX) and insertion-ordered: expired
// entries go first, then the oldest, so a flood can never grow it without bound.
const _nonceCache = new Map();

function _nonceCacheKey(keyid, nonce) {
  return `${keyid}\n${nonce}`;
}

function _seenNonce(keyid, nonce, now) {
  const key = _nonceCacheKey(keyid, nonce);
  const expiry = _nonceCache.get(key);
  if (expiry === undefined) return false;
  if (expiry <= now) {
    _nonceCache.delete(key);
    return false;
  }
  return true;
}

function _evictNonces(now) {
  for (const [key, expiry] of _nonceCache) {
    if (expiry <= now) _nonceCache.delete(key);
  }
  while (_nonceCache.size >= NONCE_CACHE_MAX) {
    const oldest = _nonceCache.keys().next();
    if (oldest.done) break;
    _nonceCache.delete(oldest.value);
  }
}

function _recordNonce(keyid, nonce, now) {
  _evictNonces(now);
  _nonceCache.set(_nonceCacheKey(keyid, nonce), now + NONCE_TTL_MS);
}

/**
 * Verify one peer request. NEVER throws.
 *
 * @param {{method:string, path:string, headers:object, body?:string|Buffer, keyFor:(keyid:string)=>string, now?:number, digestFromHeader?:boolean, recordNonce?:boolean}} input
 * @returns {{ok:true, keyid:string}|{ok:false, code:string}} the code order is the check order:
 *          missing → malformed → alg → unknown_key → stale → digest → invalid → replay.
 *
 * `digestFromHeader`: the caller has no raw body to hash (the auth wall runs before
 * any route reads the stream), so the declared `content-digest` header is trusted AS SIGNED — the
 * signature covers `content-digest`, so a forged value fails the `invalid` check, but the digest is
 * NOT yet bound to the bytes. A route handler that reads the body must re-check it against the header
 * (`contentDigestMatches`) before acting on it; the identity proof itself does not need the body.
 *
 * `recordNonce` (receive-side successor proof): the REPLAY cache is skipped entirely when false —
 * neither consulted nor recorded. It exists ONLY for the successor prover's per-candidate attempt
 * (`_escalateUnknownKey`), which must be able to try several member keys for ONE request without the
 * first success burning the nonce and turning the rest into `replay`; the request's nonce is then
 * recorded exactly ONCE, under the signed `keyid`, by the ordinary call the escalation makes after a
 * candidate wins. Callers proving an identity keep the default (true).
 */
function verifyRequest({ method, path: requestPath, headers, body, keyFor, now = Date.now(), digestFromHeader = false, recordNonce = true } = {}) {
  try {
    const header = _headerReader(headers);
    const signatureInput = header('signature-input');
    const signatureHeader = header('signature');
    if (!signatureInput || !signatureHeader) return { ok: false, code: PEER_SIG_CODES.MISSING };

    const params = _parseSignatureInput(signatureInput);
    const signatureBytes = _parseSignature(signatureHeader);
    if (!params || !signatureBytes) return { ok: false, code: PEER_SIG_CODES.MALFORMED };
    if (params.alg !== SIG_ALG) return { ok: false, code: PEER_SIG_CODES.ALG };

    // The covered list and the wire must AGREE about the desktop credential. A header that
    // is present but not covered (a legacy signature with the header glued on) and a signature that
    // covers a header the request does not carry are both malformed — so a verified proof implies the
    // value a later reader sees is the value the signer signed. Legacy 3-component signatures are
    // untouched: no header, no covered component, no check.
    const ownerDevice = header(OWNER_DEVICE_HEADER);
    if (params.ownerDeviceSigned !== (ownerDevice !== '')) return { ok: false, code: PEER_SIG_CODES.MALFORMED };

    const keyObject = _keyObjectFor(typeof keyFor === 'function' ? _keyForCall(keyFor, params.keyid) : '');
    if (!keyObject) return { ok: false, code: PEER_SIG_CODES.UNKNOWN_KEY };

    const stamp = Number(now);
    const at = Number.isFinite(stamp) ? stamp : Date.now();
    if (Math.abs(at - params.created * 1000) > MAX_SKEW_MS) return { ok: false, code: PEER_SIG_CODES.STALE };

    const contentDigest = header('content-digest');
    // With `digestFromHeader` the raw body is unavailable at the auth wall, so the (signed)
    // declared digest is trusted here and the route handler binds it to the bytes it reads.
    if (!digestFromHeader) {
      if (contentDigest !== _contentDigest(body)) return { ok: false, code: PEER_SIG_CODES.DIGEST };
    } else if (!contentDigest) {
      return { ok: false, code: PEER_SIG_CODES.MALFORMED };
    }

    const base = signatureBase({
      method,
      path: requestPath,
      contentDigest,
      created: params.created,
      nonce: params.nonce,
      keyid: params.keyid,
      ownerDevice,
      ownerDeviceSigned: params.ownerDeviceSigned,
    });
    let valid = false;
    try {
      valid = crypto.verify(null, Buffer.from(base, 'utf8'), keyObject, signatureBytes);
    } catch {
      valid = false; // expected: a key/signature pair crypto cannot process is an invalid signature
    }
    if (!valid) return { ok: false, code: PEER_SIG_CODES.INVALID };

    // The nonce is recorded ONLY here, after every check passed — a refused verify never burns a
    // nonce, and a replayed one is refused before it is re-recorded. `recordNonce:false` skips the
    // whole replay cache (see the docblock): the successor prover's candidate attempts must not burn
    // the nonce, and the ordinary call it makes afterwards records it once under the signed keyid.
    if (!recordNonce) return { ok: true, keyid: params.keyid };
    if (_seenNonce(params.keyid, params.nonce, at)) return { ok: false, code: PEER_SIG_CODES.REPLAY };
    _recordNonce(params.keyid, params.nonce, at);
    return { ok: true, keyid: params.keyid };
  } catch {
    return { ok: false, code: PEER_SIG_CODES.MALFORMED }; // expected: an unreadable request is malformed, never a thrown verify
  }
}

function _keyForCall(keyFor, keyid) {
  try {
    return keyFor(keyid);
  } catch {
    return ''; // expected: a throwing resolver is an unknown key, never a thrown verify
  }
}

// --- proven peer principal ------------------------------------------------------------------

/**
 * The pool-bearer caller identity codes, kept beside the signature codes so a caller can tell a
 * version skew from an attack. `peer_id_mismatch` is the refusal: a `x-ctm-sync-peer` header that
 * names a different machine than the one the signature proved. `peer_signature_required` is the
 * mixed-version code: an UNSIGNED pool-bearer call on an owner row, whose message tells the owner
 * the calling machine must be upgraded.
 */
const PEER_PRINCIPAL_CODES = Object.freeze({
  MISMATCH: 'peer_id_mismatch',
  SIGNATURE_REQUIRED: 'peer_signature_required',
  OWNER_CHANNEL_REQUIRED: 'owner_channel_required',
  // A PROVEN principal whose request BYTES do not match the `content-digest` its
  // signature covered. The auth wall can only trust the declared header (the stream is unread), so the
  // first reader that holds the bytes refuses with this code before any side effect.
  DIGEST_MISMATCH: 'peer_digest_mismatch',
});

/**
 * `verifyPeerRequest` code vocabulary: the peer-wave signature codes mapped to the words the audit
 * prints (`unsigned` / `bad_signature` / `stale` / `replay` / `unknown_key` / …). Kept separate from
 * `PEER_SIG_CODES` so the existing verifyRequest contract is untouched; the raw signature code rides
 * along as `sigCode` for a caller that wants it.
 */
const PEER_PROOF_CODES = Object.freeze({
  [PEER_SIG_CODES.MISSING]: 'unsigned',
  [PEER_SIG_CODES.MALFORMED]: 'malformed',
  [PEER_SIG_CODES.ALG]: 'bad_alg',
  [PEER_SIG_CODES.UNKNOWN_KEY]: 'unknown_key',
  [PEER_SIG_CODES.STALE]: 'stale',
  [PEER_SIG_CODES.DIGEST]: 'digest',
  [PEER_SIG_CODES.INVALID]: 'bad_signature',
  [PEER_SIG_CODES.REPLAY]: 'replay',
});

/** True when the declared `content-digest` header matches `body` (a route binds the signed digest). */
function contentDigestMatches(contentDigest, body) {
  return String(contentDigest || '') === _contentDigest(body);
}

/**
 * Is THIS request one whose bytes must be bound to a signed digest? True only for
 * an authenticated principal the signature PROVED (`req.ctmAuth.proven === true`, written by
 * lib/auth-context.js); an unsigned caller or a local owner session proved nothing to bind to.
 */
function isProvenRequest(req) {
  const auth = req && req.ctmAuth;
  return !!(auth && auth.proven === true);
}

/** The declared (signed) `content-digest` of a request, or '' — case-insensitive, own values only. */
function declaredContentDigest(req) {
  return _headerReader(req && req.headers)('content-digest');
}

/** True when a request's bytes match the digest its signature covered. */
function peerDigestBinds(req, rawBody) {
  return contentDigestMatches(declaredContentDigest(req), rawBody);
}

/**
 * True when `readJsonBodyBoundToProof` is the right reader for this request: the principal is PROVEN
 * and the request is still READABLE, i.e. its bytes are on the wire to bind.
 *
 * The readable half matters. Not every caller of these routes is a socket: an IN-PROCESS dispatch
 * (lib/program/tl-forward.js, the relay's own fan-out, a test harness) hands the handler a plain object
 * whose body the caller already parsed and carries no stream. There is nothing to hash there, and the
 * route's own injected reader owns that body — so the shared readable-check keeps the proven body
 * binding on the wire path (where the forgery it defends against lives) without faulting off it.
 */
function canBindPeerBody(req) {
  return isProvenRequest(req) && !!req && typeof req.on === 'function';
}

/**
 * Body binding: read ONE JSON request body from the wire and BIND it to the
 * digest a proven principal's signature covered.
 *
 * WHY HERE. The auth wall (lib/auth-context.js) runs before any route reads the stream, so it can only
 * trust the DECLARED `content-digest` (a covered component — a forged value fails the signature, but
 * the bytes are not yet compared). `lib/api/*` routes receive a reader that hands back the PARSED body,
 * so the bytes are unrecoverable by the time a route sees the value; this reader is therefore used in
 * their place for a PROVEN principal, and only for one.
 *
 * The refusal shape is the one those readers already speak — `{ok:true, body}` or
 * `{ok:false, status, code}` — so a route maps it exactly like its own reader's failures; an
 * unreadable/oversized/undecodable body keeps the SAME codes the shared reader uses
 * (`request_too_large` / `invalid_json`), and a digest mismatch is
 * `PEER_PRINCIPAL_CODES.DIGEST_MISMATCH` with status 401.
 *
 * @param {object} req the incoming request (its stream is consumed exactly once, here)
 * @param {{limitBytes?:number}} [opts]
 * @returns {Promise<{ok:true, body:any}|{ok:false, status:number, code:string}>}
 */
function readJsonBodyBoundToProof(req, { limitBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      if (settled || tooLarge) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > limitBytes) {
        tooLarge = true;
        chunks.length = 0;
        return; // keep draining: a 413 sent with the body unread closes with RST and hides the status
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (tooLarge) return finish({ ok: false, status: 413, code: 'request_too_large' });
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!peerDigestBinds(req, raw)) {
        return finish({ ok: false, status: 401, code: PEER_PRINCIPAL_CODES.DIGEST_MISMATCH });
      }
      if (!raw.trim()) return finish({ ok: true, body: {} });
      try {
        finish({ ok: true, body: JSON.parse(raw) });
      } catch {
        finish({ ok: false, status: 400, code: 'invalid_json' }); // expected: not JSON ⇒ the reader's 400
      }
    });
    req.on('error', () => finish({ ok: false, status: 400, code: 'invalid_json' })); // expected: an unreadable stream is a bad request
  });
}

// --- shared peer-control body read + failure mapping --------------------

/**
 * The SHARED peer-control route body reader. The auth wall runs before any
 * body is read, so for a PROVEN pool principal (`canBindPeerBody`) the bytes must match the digest the
 * caller signed — they are read (and bound) through `readJsonBodyBoundToProof`, which reports
 * `peer_digest_mismatch` on any difference. Every other caller (a local owner push, an in-process
 * dispatch whose body the caller already parsed, a bare harness) is read by `fallback(req)` exactly as
 * the route always has, so this adds a binding and nothing else. Resolves to the parsed body, or
 * rejects with a `{code, status}`-coded error the route maps through `peerBodyReadFailure`.
 */
function readPeerControlBody(req, fallback) {
  if (!canBindPeerBody(req)) return Promise.resolve().then(() => fallback(req));
  return readJsonBodyBoundToProof(req).then((read) => {
    if (read && read.ok) return read.body;
    const error = new Error((read && read.code) || 'invalid_json');
    error.code = (read && read.code) || 'invalid_json';
    error.status = (read && read.status) || 400;
    throw error;
  });
}

/**
 * Map a `readPeerControlBody` failure to the response a peer-control route
 * sends. A PROVEN principal whose bytes disagree with its signed digest is an AUTHORIZATION failure
 * (401 `peer_digest_mismatch`), not the generic malformed-body 400; an oversized body is 413; every
 * other read failure keeps the 400 `invalid_json` the routes have always sent. Returns `{status,
 * error}` so the route keeps its own `_send` (and its own response shape).
 */
function peerBodyReadFailure(error) {
  const code = String((error && error.code) || '');
  if (code === PEER_PRINCIPAL_CODES.DIGEST_MISMATCH) return { status: 401, error: code };
  if (code === 'request_too_large') return { status: 413, error: 'request_too_large' };
  return { status: 400, error: 'invalid_json' };
}

// --- owner / coordinator predicates (the INJECTED half) ------------------------------------------
//
// `isOwnerMachine` and `isPoolCoordinator` are the ONE predicate the peerOwner rule rows
// (lib/auth-rules/parts/01-rule.js), lib/api/hub-role.js's `peerOwnerContextFor` and
// lib/program/owner-auth.js all decide owner authority with — so they must be importable by RULE
// modules. Their two INPUTS, though, are heavy: this machine's own instance id
// (lib/instance-identity-access.js) and the pool's pinned coordinator (lib/machine-pool.js,
// lib/population-configuration.js, lib/hub-role.js) — all of which reach db.js. Importing them from
// here would put the roster/db closure on every rule module (and close a require cycle through db.js:
// lib/auth-rules/parts/01-rule.js -> lib/peer-identity.js -> ../db-owner-client -> db.js -> … ->
// lib/hub-role.js -> lib/auth-rules.js -> lib/auth-rules/parts/01-rule.js).
//
// So the PREDICATE lives here and the READS stay in lib/peer-identity.js, which registers them once
// when it loads (the boot path always does: lib/auth-context.js and the peer routes require it). With
// nothing registered the answer is "not an owner" for every id — the same fail-closed shape the rest
// of this file uses, never a pass.
let _ownerContextProviders = null;

/** Registered once by lib/peer-identity.js at load; anything else (or nothing) answers "no owner". */
function setOwnerContextProviders(providers) {
  _ownerContextProviders = providers && typeof providers === 'object' ? providers : null;
}

function _providerValue(name) {
  try {
    const read = _ownerContextProviders && _ownerContextProviders[name];
    return typeof read === 'function' ? String(read() || '').trim() : '';
  } catch {
    return ''; // expected: an unreadable provider names nobody (a refusal, never a pass)
  }
}

/**
 * Is `instanceId` an OWNER machine — the pool coordinator or this machine itself?
 * The peerOwner rule rows and lib/api/hub-role.js's `peerOwnerContextFor` both decide owner authority
 * with exactly this predicate, so the off-LAN owner channel is reachable only by a proven
 * caller that is the coordinator or the local box — never by a bare pool bearer.
 */
function isOwnerMachine(instanceId) {
  const id = String(instanceId || '').trim();
  if (!id) return false;
  if (id === _selfInstanceIdValue()) return true;
  return id === _providerValue('coordinatorId');
}

/**
 * This machine's own instance id, resolved in the SAME order lib/peer-identity.js's `_selfInstanceId`
 * uses: the test override first (it is this leaf's own seam, so a test that imports only the leaf still
 * names its machine), then whatever provider lib/peer-identity.js registered (its own override check,
 * then the boot-minted canonical id). No provider and no override ⇒ '' ⇒ nobody is the owner.
 */
function _selfInstanceIdValue() {
  const override = _selfInstanceIdOverrideFn();
  if (typeof override === 'function') {
    try {
      const value = String(override() || '').trim();
      if (value) return value;
    } catch {
      /* expected: an override that throws names nobody here — fall through to the provider below */
    }
  }
  return _providerValue('selfInstanceId');
}

/** Is `instanceId` the pool COORDINATOR (the roster authority / hub)? */
function isPoolCoordinator(instanceId) {
  const id = String(instanceId || '').trim();
  return !!id && id === _providerValue('coordinatorId');
}

// --- the per-request proof memo -------------------------------------------

// Request object -> the ONE proof computed for it (see lib/peer-identity.js's
// `verifyPeerRequest`). A WeakMap, so it holds nothing alive: one entry per in-flight request,
// collected with the request. It lives HERE because lib/peer-identity.js's `verifyPeerRequest` is the
// only writer and every route verifier (lib/api/hub-bridge-peer.js, lib/peer-tunnel.js) is a reader.
let _proofMemo = new WeakMap();

/**
 * The proof ALREADY computed for this request object, or null. Route verifiers
 * (lib/api/hub-bridge-peer.js, lib/peer-tunnel.js) read it so they never re-run the nonce check on a
 * request the auth wall already proved; when it is null (or not `ok`) they verify themselves.
 */
function proofForRequest(req) {
  if (!req || (typeof req !== 'object' && typeof req !== 'function')) return null;
  try {
    return _proofMemo.get(req) || null;
  } catch {
    return null; // expected: a request object that cannot key a WeakMap simply has no memo
  }
}

/** Remember `value` as this request object's proof (see `proofForRequest`); returns `value`. */
function _rememberProof(req, value) {
  if (req && (typeof req === 'object' || typeof req === 'function')) {
    try {
      _proofMemo.set(req, value);
    } catch {
      /* expected: a non-keyable request keeps no memo — the caller still gets the proof it computed */
    }
  }
  return value;
}

// --- the proven-peer request verifier and its injected roster key read --------------------
//
// `verifyPeerRequest` is what lib/auth-context.js's auth wall calls to prove an inbound peer-control
// request, and what the peer routes re-check with. It is a thin layer over `verifyRequest` above —
// EXCEPT for one thing: `keyFor`, the lookup from a signature's `keyid` to that member's public key.
// That lookup reads this machine's machine roster (the `machines` table, through ../db-owner-client),
// which is exactly the closure this module must not reach.
//
// So the lookup is INJECTED, like the owner predicates: lib/peer-identity.js owns the roster read and
// registers it here once at load (`setRosterKeyProvider`). With nothing registered, `keyFor` answers ''
// for every id, so `verifyRequest` refuses `unknown_key` — the same refusal an unknown/absent roster row
// produces today, i.e. fail closed, never a pass. The `verifyPeerRequest` / `_computePeerProof` pair
// lives HERE (not in lib/peer-identity.js) because the auth wall is the hot path: keeping it in the
// leaf is what keeps lib/auth-context.js — and therefore every route test that loads it — off the
// roster/db.js require closure.
let _rosterKeyProvider = null;

/** Registered once by lib/peer-identity.js at load; nothing else resolves a peer key. */
function setRosterKeyProvider(fn) {
  _rosterKeyProvider = typeof fn === 'function' ? fn : null;
}

/** The public member key for `keyid`, or '' — '' is `unknown_key`, never a pass (see the note above). */
function _rosterKeyFor(keyid) {
  if (typeof _rosterKeyProvider !== 'function') return '';
  try {
    return String(_rosterKeyProvider(keyid) || '');
  } catch {
    return ''; // expected: an unreadable roster resolves no key (a refusal, never a pass)
  }
}

// The RECEIVE-side
// successor prover, injected exactly like `_rosterKeyProvider` above. A pool member that re-minted its
// CTM instance id (same Ed25519 key) signs with `keyid = its NEW id`, which this machine's roster — the
// one source `_rosterKeyFor` reads — still keys on the OLD id, so `_rosterKeyFor` answers '' and the
// request would be refused `unknown_key`. The prover knows how to look further: it tries the request
// against the stored keys of the current, enabled pool members, and a single member proving it is
// re-keyed to the signed id, so THIS request then proceeds as that caller.
//
// The roster read and the re-key both reach db.js, which this leaf must not; lib/peer-identity.js owns
// them and registers the prover once at load (`setSuccessorProver`). Nothing registered means the
// `unknown_key` refusal stands byte-for-byte as before (fail closed, never a pass).
let _successorProver = null;

/** Registered once by lib/peer-identity.js at load; nothing else proves an unknown-keyid successor. */
function setSuccessorProver(fn) {
  _successorProver = typeof fn === 'function' ? fn : null;
}

/**
 * After the ordinary verification answered `unknown_key`, ask the injected successor prover
 * whether exactly one current pool member proves THIS request with its stored key. The prover is
 * SYNCHRONOUS and returns `{ok:true, provenInstanceId, memberKey, hintedId, commit?}` or
 * `{ok:false, reason}`.
 *
 * The nonce is recorded by the ORDINARY verify below — once, under the signed `keyid`, exactly as on
 * the normal path — and only AFTER it succeeds is the prover's `commit()` (the async row re-key) run:
 * a replayed request therefore proves nothing and rewrites nothing. A `commit` fault is not a proof
 * failure (the proof already happened); it is left to the prover to report.
 *
 * @returns {{ok:true, proven:true, instanceId:string, provenInstanceId:string, hintedId:string, keyid:string}|null}
 */
function _escalateUnknownKey({ method, requestPath, headers, now }) {
  if (typeof _successorProver !== 'function') return null;
  const params = _parseSignatureInput(_headerReader(headers)('signature-input'));
  if (!params || !params.keyid) return null;
  let verdict = null;
  try {
    verdict = _successorProver({
      method,
      path: requestPath,
      headers,
      keyid: params.keyid,
      now,
      // The per-candidate attempt: the signature is checked against THIS member key, and the replay
      // cache is left alone so several candidates can be tried for one request.
      verifyKey: (publicKey) => verifyRequest({
        method, path: requestPath, headers, keyFor: () => publicKey, now, digestFromHeader: true, recordNonce: false,
      }),
    });
  } catch {
    return null; // expected: a prover fault is an unknown key (a refusal, never a pass)
  }
  if (!verdict || verdict.ok !== true) return null;
  const provenInstanceId = String(verdict.provenInstanceId || '').trim();
  const memberKey = String(verdict.memberKey || '').trim();
  if (!provenInstanceId || !memberKey) return null;
  // The id the caller SIGNED
  // (`keyid`, == the claimed id the prover accepted) — an inbound hint, never an identity. It rides the
  // proof object so lib/auth-context.js's `_provePeerCaller` can admit the caller as the row's proven
  // (OLD) id while recognising the id it CLAIMS; empty on every non-escalation path.
  const hintedId = String(verdict.hintedId || '').trim();
  // The ONE nonce record (or the replay refusal) — the ordinary path, the winning key under the signed
  // keyid. Only a success may commit the re-key.
  const recorded = verifyRequest({ method, path: requestPath, headers, keyFor: () => memberKey, now, digestFromHeader: true });
  if (!recorded.ok) {
    return { ok: false, proven: false, code: PEER_PROOF_CODES[recorded.code] || recorded.code, sigCode: recorded.code };
  }
  try {
    if (typeof verdict.commit === 'function') verdict.commit();
  } catch {
    /* expected: a re-key that cannot be dispatched is not a proof failure — the proof already happened */
  }
  return { ok: true, proven: true, instanceId: provenInstanceId, provenInstanceId, hintedId, keyid: provenInstanceId };
}

/**
 * Verify a peer-control request's Ed25519 signature against the SAME roster the
 * signed peer route uses, and return the PROVEN principal. The caller's identity is the signature's
 * `keyid` (== the member's instance id) — never a caller-supplied `x-ctm-sync-peer` header, which is
 * why this function does not read that header at all; the caller (lib/auth-context.js) compares it.
 *
 * `rawBody` is the request bytes when the caller has them (a route that buffers the stream); when
 * omitted the declared `content-digest` header is trusted as signed (`digestFromHeader`) — see the
 * note on `verifyRequest`. This is the inbound half; the outbound signers live below.
 *
 * @returns {{ok:true, proven:true, provenInstanceId:string, keyid:string}
 *          |{ok:false, proven:false, code:string}}
 */
function verifyPeerRequest(req, { rawBody, now } = {}) {
  // ONE verification per request object. The auth wall proves the request and
  // records its nonce; a route that then re-ran the SAME verification would read its own nonce as a
  // REPLAY and refuse a legitimate call. The proof (signature + nonce, computed with the declared
  // digest) is therefore memoized on the request object itself, so every verifier for one request
  // shares it — while a SECOND request object replaying the same headers has no memo and is refused
  // `replay` by the nonce cache exactly as before.
  const proof = proofForRequest(req) || _rememberProof(req, _computePeerProof(req, now));
  if (proof.ok !== true) return proof;
  if (rawBody === undefined) return proof;
  // The memo (and the wall) trusted the DECLARED digest — the bytes did not
  // exist yet. Any caller that holds them binds them here; a mismatch is the refusal, never a
  // digest-bound pass. Recomputed on every call because it depends on the bytes, not on the proof.
  const declared = _headerReader(req && req.headers)('content-digest');
  if (!contentDigestMatches(declared, rawBody)) {
    return {
      ok: false,
      proven: true,
      instanceId: String(proof.provenInstanceId || ''),
      provenInstanceId: String(proof.provenInstanceId || ''),
      keyid: String(proof.keyid || ''),
      peerDigestMismatch: true,
      code: PEER_PRINCIPAL_CODES.DIGEST_MISMATCH,
      sigCode: PEER_SIG_CODES.DIGEST,
    };
  }
  return proof;
}

/** The signature/nonce half of the proof, computed ONCE per request object (see `verifyPeerRequest`). */
function _computePeerProof(req, now) {
  const headers = req && typeof req === 'object' && req.headers ? req.headers : {};
  const method = String((req && req.method) || 'GET').toUpperCase();
  const requestPath = _pathOnly(req && req.url);
  const at = now === undefined ? Date.now() : now;
  const result = verifyRequest({
    method,
    path: requestPath,
    headers,
    keyFor: _rosterKeyFor,
    now: at,
    // The auth wall runs before any route reads the stream, so the declared digest is trusted AS
    // SIGNED here (it is a covered component, so a forged value fails `invalid`); the caller that
    // holds the bytes binds them via `rawBody` above.
    digestFromHeader: true,
  });
  if (!result.ok) {
    // An unresolved `keyid` may be a pool member that re-minted its instance id; the injected
    // prover gets ONE chance to prove the same request with a member's stored key (see
    // `_escalateUnknownKey`). It answers null when nothing is registered or nothing proves.
    if (result.code === PEER_SIG_CODES.UNKNOWN_KEY) {
      const escalated = _escalateUnknownKey({ method, requestPath, headers, now: at });
      if (escalated) return escalated;
    }
    return { ok: false, proven: false, code: PEER_PROOF_CODES[result.code] || result.code, sigCode: result.code };
  }
  const provenInstanceId = String(result.keyid || '');
  return { ok: true, proven: true, instanceId: provenInstanceId, provenInstanceId, keyid: provenInstanceId };
}

// --- outbound signing at the transport seam --
// RFC 9530's pool-bearer prefix, spelled here so this module reads one header without importing the
// pool store (the same reason lib/peer-transport.js spells it out).
const POOL_BEARER_RE = /^bearer\s+ctmpool1_/i;

/**
 * One header, whatever shape the caller holds it in (`Headers`, a `[[name, value]]` array, or a plain
 * object) — the three shapes the fetch call sites in this tree use. Mirrors lib/peer-transport.js's own
 * reader; kept local so this module stays a dependency leaf.
 */
function _outboundHeaderValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const wanted = String(name).toLowerCase();
  if (typeof headers.get === 'function') {
    try {
      const value = headers.get(name);
      return value === undefined || value === null ? '' : String(value);
    } catch {
      return ''; // expected: a Headers-like object that throws on read carries no readable value
    }
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0] || '').toLowerCase() === wanted) {
        return pair[1] === undefined || pair[1] === null ? '' : String(pair[1]);
      }
    }
    return '';
  }
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === wanted) {
      const value = headers[key];
      return value === undefined || value === null ? '' : String(value);
    }
  }
  return '';
}

/** Merge the three signature headers into whatever shape the caller holds, without mutating it. */
function _withSignedHeaders(headers, signed) {
  if (headers && typeof headers === 'object' && typeof headers.get === 'function' && typeof headers.set === 'function') {
    const out = new Headers(headers);
    for (const [name, value] of Object.entries(signed)) out.set(name, value);
    return out;
  }
  if (Array.isArray(headers)) {
    const out = headers.slice();
    for (const [name, value] of Object.entries(signed)) out.push([name, value]);
    return out;
  }
  return { ...(headers && typeof headers === 'object' ? headers : {}), ...signed };
}

/** The `@path` a signature covers: the url's pathname only (`_pathOnly` strips any query/fragment). */
function _outboundPath(url, fallback = '') {
  const raw = typeof url === 'string' ? url : (url && typeof url.href === 'string' ? url.href : '');
  if (raw) {
    try {
      return new URL(raw, 'http://localhost').pathname || '';
    } catch {
      return _pathOnly(raw); // expected: a relative/odd url still signs its path half
    }
  }
  return _pathOnly(fallback);
}

/**
 * Can `signRequest` hash this body's exact bytes? A string and a Buffer can; a stream, FormData or
 * URLSearchParams cannot (its bytes do not exist until the transport produces them), so such a request
 * is left unsigned rather than signed over bytes the receiver would not see.
 */
function _outboundBodySignable(body) {
  return body === undefined || body === null || typeof body === 'string' || Buffer.isBuffer(body);
}

/**
 * Sign an OUTBOUND peer-control request over the exact method, path and bytes
 * it will send, when — and only when — it carries a peer credential (the `ctmpool1_` pool bearer, or a
 * non-empty `X-CTM-Sync-Peer` header) and is not already signed.
 *
 * The `keyid` is the caller's OWN instance id, taken from the `X-CTM-Sync-Peer` header (falling back to
 * `X-CTM-Forwarded-By`), because the receiver maps `keyid -> roster row -> instanceId` and then refuses
 * a `X-CTM-Sync-Peer` that disagrees with the proven id (`peer_id_mismatch`) — so a signer whose keyid
 * and claimed header agree is never refused on its own honest call.
 *
 * NON-THROWING, and additive by design: a request that carries no peer credential, is already signed,
 * has no derivable keyid, or has a body whose bytes are not yet known is returned UNCHANGED, so an old
 * receiver (which reads only `authorization` / `x-ctm-sync-peer` / `x-ctm-forwarded-by`) authenticates
 * exactly as before. The caller's header object is never mutated.
 *
 * @param {{url?:string, method?:string, path?:string, headers?:object|Array, body?:string|Buffer}} input
 * @param {{dataDir?:string}} [opts]
 * @returns {{headers: object|Array, signed: boolean, keyid?: string, reason?: string}}
 */
function signOutboundPeerHeaders({ url, method, path = '', headers, body, keyid: explicitKeyid } = {}, opts = {}) {
  try {
    if (_outboundHeaderValue(headers, 'signature-input')) return { headers, signed: false, reason: 'already_signed' };
    const poolBearer = POOL_BEARER_RE.test(_outboundHeaderValue(headers, 'authorization').trim());
    const peerId = _outboundHeaderValue(headers, 'x-ctm-sync-peer').trim();
    if (!poolBearer && !peerId) return { headers, signed: false, reason: 'no_peer_credential' };
    // An explicit keyid (the caller KNOWS its own id) wins; otherwise it comes from the request's own
    // identity headers. A request with no derivable id is left unsigned rather than signed under a
    // keyid the receiver cannot resolve.
    const keyid = String(explicitKeyid || '').trim() || peerId || _outboundHeaderValue(headers, 'x-ctm-forwarded-by').trim();
    if (!keyid) return { headers, signed: false, reason: 'no_keyid' };
    if (!_outboundBodySignable(body)) return { headers, signed: false, reason: 'unstreamable_body' };
    const signedPath = path ? _pathOnly(path) : _outboundPath(url);
    if (!signedPath) return { headers, signed: false, reason: 'no_path' };
    const signed = signRequest({
      method: String(method || 'GET').toUpperCase(),
      path: signedPath,
      body: body === undefined || body === null ? '' : body,
      keyid,
    }, opts);
    return { headers: _withSignedHeaders(headers, signed), signed: true, keyid };
  } catch {
    // expected: no member identity in this process ⇒ send unsigned (an old receiver ignores the
    // missing signature and authenticates on the bearer, exactly as it did before this change)
    return { headers, signed: false, reason: 'unavailable' };
  }
}

/**
 * Sign one dial at the shared transport seam (lib/peer-transport.js
 * `peerFetch`), so every caller that funnels through it is covered without touching a dozen closures.
 * The caller's `init` is never mutated: a fresh object is returned ONLY when a signature was actually
 * added (a caller that walks a row's candidate list reuses one `init`, so mutating it would replay one
 * signature across a re-dial). A dial with no peer credential, or one already signed, is returned as it
 * was — the credential check lives inside `signOutboundPeerHeaders`.
 */
function signPeerDialInit(url, init) {
  try {
    const result = signOutboundPeerHeaders({
      url: typeof url === 'string' ? url : ((url && url.href) || ''),
      method: (init && init.method) || 'GET',
      headers: init && init.headers,
      body: init && init.body,
    });
    return result.signed ? { ...init, headers: result.headers } : init;
  } catch {
    return init; // expected: no member identity in this process ⇒ the dial is byte-for-byte as before
  }
}

// --- this machine's own instance id (the INJECTED half) -------------------------------------------
//
// The VALUE lives here; the DEFAULT does not. `_selfInstanceId()` has to fall back to the boot-minted
// canonical id (lib/instance-identity-access.js), and that module reaches db.js — so the fallback stays
// in lib/peer-identity.js, which reads the override below first. Keeping the seam on this side means a
// test that only needs to name "this machine" (`isOwnerMachine`, the peerOwner auth-matrix rows)
// imports the LEAF and adds no roster/db closure to its require graph (no test edits the real
// identity module).
let _selfInstanceIdOverride = null;

/** Test-only: this machine's own instance id (`null` restores the boot-minted one). */
function _setProbeSelfInstanceIdForTests(impl) {
  _selfInstanceIdOverride = typeof impl === 'function' ? impl : null;
}

/** The override installed by `_setProbeSelfInstanceIdForTests`, or null (see lib/peer-identity.js). */
function _selfInstanceIdOverrideFn() {
  return _selfInstanceIdOverride;
}

/**
 * Test-only: drop this module's module-level caches (the key cache, the nonce/replay cache, the
 * per-request proof memo) so a fresh load is seen. lib/peer-identity.js's own `_resetForTests` calls
 * this and then clears the caches that live THERE (relay origins, the self-probe verdict).
 */
function _resetForTests() {
  _identityCache.clear();
  _nonceCache.clear();
  _proofMemo = new WeakMap();
}

module.exports = {
  MAX_SKEW_MS,
  NONCE_TTL_MS,
  KEY_FILE,
  // The desktop-browser owner credential's one header spelling, and the covered-component name.
  OWNER_DEVICE_HEADER,
  PEER_SIG_CODES,
  PEER_PRINCIPAL_CODES,
  PEER_PROOF_CODES,
  PeerIdentityError,
  loadMemberIdentity,
  selfMemberKey,
  signDetached,
  verifyDetached,
  signatureBase,
  signRequest,
  // The outbound signer the transport seam and the bypassing senders call.
  signOutboundPeerHeaders,
  signPeerDialInit,
  // The `@path` helper shared with lib/peer-identity.js's own signature base
  // (it is a signature primitive, not part of the public surface).
  _pathOnly,
  verifyRequest,
  contentDigestMatches,
  isProvenRequest,
  declaredContentDigest,
  peerDigestBinds,
  canBindPeerBody,
  readJsonBodyBoundToProof,
  // The shared peer-control body read + failure mapping (see lib/api/*).
  readPeerControlBody,
  peerBodyReadFailure,
  proofForRequest,
  // lib/peer-identity.js's `verifyPeerRequest` is the one writer; it re-exports `proofForRequest` too.
  _rememberProof,
  isEd25519MemberKey,
  // The ONE SPKI→KeyObject parser,
  // exported under its public name so lib/object-attestation.js verifies an object record against a
  // pinned `machines.peer_json.memberKey` through the same rule `isEd25519MemberKey` already applies.
  // Behaviour is unchanged — the private name stays the implementation.
  memberKeyObject: _keyObjectFor,
  memberIdentityPath,
  _resetForTests,
  // The self-id test seam (see the note above): the VALUE is this leaf's, the boot-minted fallback is
  // lib/peer-identity.js's.
  _setProbeSelfInstanceIdForTests,
  _selfInstanceIdOverrideFn,
  // The owner / coordinator predicates and their ONE registration seam (see the block above
  // `isOwnerMachine`). lib/peer-identity.js registers the two roster reads at load; the admin rule
  // modules import the predicates from here so they stay off the roster/db require closure.
  isOwnerMachine,
  isPoolCoordinator,
  setOwnerContextProviders,
  verifyPeerRequest,
  _computePeerProof,
  setRosterKeyProvider,
  setSuccessorProver,
};
