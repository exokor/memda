'use strict';

// Per-hop Ed25519 signatures over the prompt-provenance stamp, ARC-style.
//
// WHAT THIS MODULE IS. The provenance stamp (lib/prompt-origin-stamp.js) is a plain object a hub rides
// on a relayed prompt. This module adds a SIGNATURE CHAIN to it: the origin signs the stamp with this
// machine's existing per-machine Ed25519 member key (lib/peer-identity.js, `<dataDir>/peer-identity/
// member-ed25519.pem`, PKCS#8, mode 0600 — no key material ever leaves that directory), each forwarder
// COUNTERSIGNS over the previous signature, and the receiver verifies every hop against the PINNED
// public `peer.memberKey` of that machine's registry row.
//
//   * signOriginStamp(stamp, { targetSessionId, textSha256, submissionId }, { dataDir }) -> stamp + sigs
//   * countersignOriginStamp(stamp, { selfInstanceId }, { dataDir })                        -> stamp + one more sig
//   * verifyOriginChain(stamp, { targetSessionId, textSha256, submissionId, memberKeyOf, now,
//                                nonceSeen, deliveringPeerId }) -> { ok: true } | { ok: false, code }
//
// THE SIGNED BYTES. One line per covered component, in this order, joined by "\n":
//   "@stamp-v":        1
//   "@target-session": <ctm session id on the RECEIVING box>
//   "@text-sha256":    <sha256 hex of the delivered text>
//   "@submission-id":  <the id both sides can read (the ws clientMessageId / the phone message id) or ''>
//   "@claim":          <actor>/<source>/<surfaceKind>/<surfaceMachine>/<surfaceId or ''>/<deviceId or ''>
//   "@hops":           <comma-joined instance ids UP TO AND INCLUDING the signer>
//   "@prev-sig":       <base64 of the previous hop's signature, '' for the origin>
//   "@signature-params": ("@stamp-v" "@target-session" "@text-sha256" "@submission-id" "@claim"
//                         "@hops" "@prev-sig");created=<unix s>;nonce="<128-bit b64url>";
//                         keyid="<signer instanceId>";alg="ed25519"
//
// WHY THE STAMP CARRIES `binding`. binds a signature to the target session and the text hash so a
// captured signature cannot be replayed into another session or text. For the receiver to tell a
// DECLARED transfer (`binding`) apart from a CRYPTO failure (`bad_sig`), the
// declared values must travel with the stamp: `signOriginStamp` records them in `stamp.binding`, and
// `verifyOriginChain` first compares `stamp.binding` against the values the RECEIVER computed from the
// real delivery (`binding`), then verifies the signatures over the declared values (`bad_sig`).
//
// / (record-only). NOTHING here is authority and nothing here blocks: a failed sign returns the
// stamp unchanged, a failed verify returns a verdict, and BOTH are counted (`signStats()`), never
// thrown. The receiver keeps today's `direct`/`relayed` when a verify fails.
//
// RULES (the peer-identity / pattern): LEAF + SYNC (no require-time I/O, no await), NEVER THROW
// on a verify, and the nonce cache records ONLY after a full successful verify, so a failed verify never
// burns a nonce. The cache is keyed `${keyid}\n${nonce}`, bounded at 10 000 entries, each live 600 s.

const crypto = require('node:crypto');

const peerIdentity = require('./peer-identity');
const { provenanceSignEnabled } = require('./env-flags');

const STAMP_VERSION = 1;
// ±300 s acceptance window per signature.
const SIGN_WINDOW_MS = 300 * 1000;
// 2 × the window: an entry outlives the window in which its nonce could still be replayed.
const NONCE_TTL_MS = 600 * 1000;
// Bounded LRU (insertion-ordered Map), exactly the peer-identity NONCE_CACHE_MAX rule.
const NONCE_CACHE_MAX = 10 * 1000;

// The refusal codes: the seven names, plus `untrusted` (the trust-boundary
// refusal — see `verifyOriginChain` `trustedHop`).
const VERIFY_CODES = Object.freeze({
  UNKNOWN_KEY: 'unknown_key',
  BAD_SIG: 'bad_sig',
  CHAIN: 'chain',
  BINDING: 'binding',
  STALE: 'stale',
  REPLAY: 'replay',
  MALFORMED: 'malformed',
  UNTRUSTED: 'untrusted',
});

// The covered-component names, in the order the signature base lists them.
const COVERED_COMPONENTS = Object.freeze([
  '@stamp-v', '@target-session', '@text-sha256', '@submission-id', '@claim', '@hops', '@prev-sig',
]);

// --- counters (a failed sign or verify is REPORTED, never silent) --------------------------

const _stats = { signed: 0, countersigned: 0, sign_failed: 0, disabled: 0, verified: 0 };

function _count(key) {
  _stats[key] = (_stats[key] || 0) + 1;
}

/**
 * the counters this module keeps — how many stamps were signed/countersigned, how many sign
 * attempts were DISABLED by the flag, how many produced no signature (no key / wrong door), and, per
 * refusal code, how many verifies failed. A small frozen copy so a caller can report the counts
 * without mutating module state.
 */
function signStats() {
  return Object.freeze({ ..._stats });
}

// --- the signature base -----------------------------------------------------------------

function _str(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** `@claim`: `<actor>/<source>/<surfaceKind>/<surfaceMachine>/<surfaceId or ''>/<deviceId or ''>`. */
function _claimLine(stamp) {
  return [
    _str(stamp && stamp.actor),
    _str(stamp && stamp.source),
    _str(stamp && stamp.surfaceKind),
    _str(stamp && stamp.surfaceMachine),
    _str(stamp && stamp.surfaceId),
    _str(stamp && stamp.deviceId),
  ].join('/');
}

function _signatureParams(created, nonce, keyid) {
  const components = COVERED_COMPONENTS.map((name) => `"${name}"`).join(' ');
  return `(${components});created=${created};nonce="${nonce}";keyid="${keyid}";alg="ed25519"`;
}

/**
 * the RFC 9421-style signature base — one line per covered component, no trailing newline.
 * `hopsLine` is the comma-joined instance ids UP TO AND INCLUDING the signer.
 */
function _signatureBase({ binding, stamp, hopsLine, prevSig, created, nonce, keyid }) {
  return [
    `"@stamp-v": ${STAMP_VERSION}`,
    `"@target-session": ${_str(binding && binding.targetSessionId)}`,
    `"@text-sha256": ${_str(binding && binding.textSha256)}`,
    `"@submission-id": ${_str(binding && binding.submissionId)}`,
    `"@claim": ${_claimLine(stamp)}`,
    `"@hops": ${_str(hopsLine)}`,
    `"@prev-sig": ${_str(prevSig)}`,
    `"@signature-params": ${_signatureParams(created, nonce, keyid)}`,
  ].join('\n');
}

// --- nonce cache (recorded only after a full successful verify) ----------------------------

// `${keyid}\n${nonce}` -> expiry (epoch ms). Insertion-ordered, so eviction is expiries first, then
// the oldest — a flood can never grow it without bound.
const _nonceCache = new Map();

function _nonceKey(keyid, nonce) {
  return `${keyid}\n${nonce}`;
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

function _seenNonce(keyid, nonce, now) {
  const expiry = _nonceCache.get(_nonceKey(keyid, nonce));
  if (expiry === undefined) return false;
  if (expiry <= now) {
    _nonceCache.delete(_nonceKey(keyid, nonce));
    return false;
  }
  return true;
}

function _recordNonce(keyid, nonce, now) {
  _evictNonces(now);
  _nonceCache.set(_nonceKey(keyid, nonce), now + NONCE_TTL_MS);
}

// --- sign (origin) -----------------------------------------------------------------------------

// A stamp is signable when it carries the shape the mint produced: a bounded surfaceMachine + a
// non-empty hop list naming it first. Anything else is passed through untouched (never a partial sig).
function _signable(stamp) {
  if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) return false;
  if (typeof stamp.surfaceMachine !== 'string' || !stamp.surfaceMachine) return false;
  if (!Array.isArray(stamp.hops) || stamp.hops.length !== 1) return false;
  return stamp.hops[0] === stamp.surfaceMachine;
}

function _bindingOf(targetSessionId, textSha256, submissionId) {
  return {
    targetSessionId: _str(targetSessionId),
    textSha256: _str(textSha256),
    submissionId: _str(submissionId),
  };
}

// The key holder must be named EXPLICITLY: a signer with no dataDir would otherwise let
// loadMemberIdentity fall back to the process default (~.memda/data) and mint a real member key from
// a test or a stray caller. An absent dataDir is therefore a refusal that returns the stamp unchanged.
function _explicitDataDir(opts) {
  return opts && typeof opts.dataDir === 'string' ? opts.dataDir.trim() : '';
}

/**
 * the ORIGIN signs the stamp. Returns a NEW stamp carrying `binding` and a one-entry `sigs`
 * array. The input is never mutated.
 *
 * a caller that asked to sign must never get an UNSIGNED stamp back silently — the flag and the
 * key are checked, and every refusal is COUNTED (`signStats().sign_failed`), returning the stamp
 * itself so delivery is byte-identical (the caller falls back to today's plain hop-append).
 *
 * @param {object} stamp  the minted stamp (must be a single-hop origin stamp)
 * @param {{targetSessionId:string, textSha256:string, submissionId:(string|null)}} binding
 * @param {{dataDir?:string, now?:number, nonce?:string}} [opts]
 * @returns {object}  `stamp` itself when nothing was signed, else a copy with `binding` + `sigs`
 */
function signOriginStamp(stamp, binding = {}, opts = {}) {
  if (!provenanceSignEnabled()) {
    _count('disabled');
    return stamp; // flag off ⇒ exactly today's unsigned stamp (counted, so an off gate is never invisible)
  }
  if (!_signable(stamp)) {
    _count('sign_failed');
    return stamp;
  }
  const dataDir = _explicitDataDir(opts);
  if (!dataDir) {
    _count('sign_failed');
    return stamp; // no explicit key holder ⇒ no signature (never a fallback to the process default)
  }
  const keyid = stamp.surfaceMachine;
  const declared = _bindingOf(binding.targetSessionId, binding.textSha256, binding.submissionId);
  const created = Math.floor((Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now()) / 1000);
  const nonce = opts.nonce === undefined || opts.nonce === null || opts.nonce === ''
    ? crypto.randomBytes(16).toString('base64url')
    : String(opts.nonce);
  const base = _signatureBase({ binding: declared, stamp, hopsLine: keyid, prevSig: '', created, nonce, keyid });
  const sig = peerIdentity.signDetached(base, { dataDir });
  if (!sig) {
    _count('sign_failed');
    return stamp;
  }
  _count('signed');
  return { ...stamp, binding: declared, sigs: [{ keyid, created, nonce, sig }] };
}

/**
 * a FORWARDER countersigns. The hop list gains `selfInstanceId` and one signature is appended
 * over the previous hop's signature (`@prev-sig`). The binding is read from the stamp — a countersign
 * never re-binds. Never mutates the input.
 *
 * @param {object} stamp  a stamp already signed by `signOriginStamp`
 * @param {{selfInstanceId:string}} input
 * @param {{dataDir?:string, now?:number, nonce?:string}} [opts]
 * @returns {object}  `stamp` itself when nothing was countersigned, else a copy with one more sig
 */
function countersignOriginStamp(stamp, { selfInstanceId } = {}, opts = {}) {
  if (!provenanceSignEnabled()) {
    _count('disabled');
    return stamp; // flag off ⇒ exactly today's plain hop append at the caller
  }
  const self = _str(selfInstanceId);
  if (!self || !_countersignable(stamp, self)) {
    _count('sign_failed');
    return stamp;
  }
  const dataDir = _explicitDataDir(opts);
  if (!dataDir) {
    _count('sign_failed');
    return stamp; // no explicit key holder ⇒ no countersignature
  }
  const sigs = stamp.sigs;
  const hops = stamp.hops;
  const created = Math.floor((Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now()) / 1000);
  const nonce = opts.nonce === undefined || opts.nonce === null || opts.nonce === ''
    ? crypto.randomBytes(16).toString('base64url')
    : String(opts.nonce);
  const prevSig = sigs[sigs.length - 1].sig;
  const hopsLine = [...hops, self].join(',');
  const base = _signatureBase({ binding: stamp.binding, stamp, hopsLine, prevSig, created, nonce, keyid: self });
  const sig = peerIdentity.signDetached(base, { dataDir });
  if (!sig) {
    _count('sign_failed');
    return stamp;
  }
  _count('countersigned');
  return { ...stamp, hops: [...hops, self], sigs: [...sigs, { keyid: self, created, nonce, sig }] };
}

function _countersignable(stamp, self) {
  if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) return false;
  if (!Array.isArray(stamp.hops) || stamp.hops.length < 1) return false;
  if (stamp.hops.includes(self)) return false;
  if (!Array.isArray(stamp.sigs) || stamp.sigs.length !== stamp.hops.length) return false;
  if (!stamp.binding || typeof stamp.binding !== 'object') return false;
  return true;
}

// --- verify (receiver) -------------------------------------------------------------------------

// Structural read of a received stamp. Returns the parsed pieces or null — a shape this module did not
// produce is `malformed`, decided BEFORE any crypto so a hostile frame costs nothing.
function _parseChain(stamp) {
  if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) return null;
  if (Number(stamp.v) !== STAMP_VERSION) return null;
  const hops = stamp.hops;
  const sigs = stamp.sigs;
  if (!Array.isArray(hops) || hops.length < 1) return null;
  if (!Array.isArray(sigs) || sigs.length !== hops.length) return null;
  for (const hop of hops) {
    if (typeof hop !== 'string' || !hop) return null;
  }
  for (const entry of sigs) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    if (typeof entry.keyid !== 'string' || !entry.keyid) return null;
    if (typeof entry.nonce !== 'string' || !entry.nonce) return null;
    if (typeof entry.sig !== 'string' || !entry.sig) return null;
    if (!Number.isFinite(Number(entry.created))) return null;
  }
  const binding = stamp.binding;
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) return null;
  if (typeof binding.targetSessionId !== 'string' || typeof binding.textSha256 !== 'string') return null;
  if (binding.submissionId !== undefined && binding.submissionId !== null && typeof binding.submissionId !== 'string') return null;
  return { hops, sigs, binding };
}

/**
 * verify a whole chain against the pinned member keys. NEVER throws — every path is a verdict.
 *
 * The refusal codes are checked in this order, each naming a distinct fault:
 *   `malformed`   — a shape this module did not produce;
 *   `chain`       — sigs.length !== hops.length, a keyid that is not its hop, a hop list that does not
 *                   start at surfaceMachine, a repeated hop, or a last hop that is not the delivering
 *                   link's peer (`deliveringPeerId`) — a MISSING/empty `deliveringPeerId` is itself a
 * refusal;
 *   `untrusted` — only when the caller supplies `trustedHop`, a hop that is not
 *                   a machine this receiver trusts to speak for the owner. Checked AFTER `chain` and
 *                   BEFORE any crypto, so `ok:true` always means every hop is inside the trust boundary;
 *   `binding`     — the declared target session / text hash / submission id is not the receiver's own;
 *   `unknown_key` — a hop keyid has no PINNED member key (`memberKeyOf`);
 *   `stale`       — a signature's `created` is outside ±300 s of `now`;
 *   `bad_sig`     — a signature does not verify over its own covered components;
 *   `replay`      — a `(keyid, nonce)` pair already seen.
 *
 * The nonce cache records ONLY after every check passed, so a failed verify never burns a nonce.
 *
 * `trustedHop(instanceId) -> boolean` is OPTIONAL. When it is NOT supplied the
 * verify is byte-identical to before this change — record-only callers and existing tests are
 * unaffected. When it IS supplied, EVERY hop must be trusted or the chain is refused `untrusted`; a
 * predicate that THROWS trusts nothing (fail closed).
 *
 * @param {object} stamp
 * @param {{targetSessionId:string, textSha256:string, submissionId:(string|null),
 *          memberKeyOf:(keyid:string)=>string, now?:number,
 *          nonceSeen?:(keyid:string, nonce:string)=>boolean, deliveringPeerId?:string,
 *          trustedHop?:(instanceId:string)=>boolean}} input
 * @returns {{ok:true}|{ok:false, code:string}}
 */
function verifyOriginChain(stamp, {
  targetSessionId, textSha256, submissionId, memberKeyOf, now = Date.now(), nonceSeen, deliveringPeerId, trustedHop,
} = {}) {
  let code = VERIFY_CODES.MALFORMED;
  try {
    const parsed = _parseChain(stamp);
    if (!parsed) return _refuse(code);
    const { hops, sigs, binding } = parsed;

    // chain: the hop list and the signature list must line up, name no machine twice, start at the
    // surface machine and end at the link that delivered them.
    if (sigs.some((entry, index) => entry.keyid !== hops[index])) return _refuse(VERIFY_CODES.CHAIN);
    if (typeof stamp.surfaceMachine !== 'string' || hops[0] !== stamp.surfaceMachine) return _refuse(VERIFY_CODES.CHAIN);
    if (new Set(hops).size !== hops.length) return _refuse(VERIFY_CODES.CHAIN);
    // A MISSING/empty `deliveringPeerId` is a refusal, never a skip. The
    // last signer must be the AUTHENTICATED delivering link's peer, or `chain_verified = 1` would not
    // prove which machine handed the frame over — so an unauthenticated link (no peer id) can never
    // carry authority. Record-only callers still get `chain_verified = 0` and keep today's verdict.
    const deliveringPeer = deliveringPeerId === undefined || deliveringPeerId === null ? '' : String(deliveringPeerId);
    if (!deliveringPeer || hops[hops.length - 1] !== deliveringPeer) return _refuse(VERIFY_CODES.CHAIN);

    // Untrusted: a chain authenticates a MACHINE, not the owner. When the
    // caller supplies `trustedHop`, EVERY hop must be a machine this receiver trusts to speak for the
    // owner (trusted `always`, or one of this hub's own boxes); an unknown or untrusted relay member is
    // refused HERE — after `chain`, before `binding` and before any crypto — so a `chain_verified = 1`
    // row always means every hop was inside the trust boundary, and no crypto is spent on a stranger.
    // Absent the predicate, verify exactly as before (record-only callers/tests are unchanged).
    if (typeof trustedHop === 'function') {
      for (const hop of hops) {
        let trusted = false;
        try { trusted = trustedHop(hop) === true; }
        catch { trusted = false; } // expected: a throwing predicate trusts nothing (fail closed)
        if (!trusted) return _refuse(VERIFY_CODES.UNTRUSTED);
      }
    }

    // binding: the values the origin declared must be the receiver's own (a captured signature cannot
    // be moved to another session or text).
    if (binding.targetSessionId !== _str(targetSessionId)) return _refuse(VERIFY_CODES.BINDING);
    if (binding.textSha256 !== _str(textSha256)) return _refuse(VERIFY_CODES.BINDING);
    if (_str(binding.submissionId) !== _str(submissionId)) return _refuse(VERIFY_CODES.BINDING);

    // unknown_key: every hop must have a PINNED key, and it must be a usable Ed25519 SPKI (the same
    // rule `isEd25519MemberKey` applies to every other pinned `memberKey` in this repo). Resolve them
    // all first, so a chain naming an unpinned — or unpinnable — machine is refused before any crypto:
    // "this machine has no key we can check" is an unknown key, never a bad signature.
    const keys = [];
    for (const hop of hops) {
      const pinned = typeof memberKeyOf === 'function' ? _safeKey(memberKeyOf, hop) : '';
      if (!pinned || !peerIdentity.isEd25519MemberKey(pinned)) return _refuse(VERIFY_CODES.UNKNOWN_KEY);
      keys.push(pinned);
    }

    // stale: every signature must be inside the window.
    const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    for (const entry of sigs) {
      if (Math.abs(at - Number(entry.created) * 1000) > SIGN_WINDOW_MS) return _refuse(VERIFY_CODES.STALE);
    }

    // bad_sig: each hop verifies over its own covered components.
    for (let i = 0; i < sigs.length; i += 1) {
      const base = _signatureBase({
        binding,
        stamp,
        hopsLine: hops.slice(0, i + 1).join(','),
        prevSig: i === 0 ? '' : sigs[i - 1].sig,
        created: Number(sigs[i].created),
        nonce: sigs[i].nonce,
        keyid: hops[i],
      });
      if (!peerIdentity.verifyDetached(base, sigs[i].sig, keys[i])) return _refuse(VERIFY_CODES.BAD_SIG);
    }

    // replay LAST, and record only now: a failed verify above returned before this point, so it never
    // burned a nonce . A chain is atomic — if any leg is a replay the whole chain is refused.
    const seen = typeof nonceSeen === 'function' ? nonceSeen : (keyid, nonce) => _seenNonce(keyid, nonce, at);
    for (const entry of sigs) {
      if (seen(entry.keyid, entry.nonce) === true) return _refuse(VERIFY_CODES.REPLAY);
    }
    if (typeof nonceSeen !== 'function') {
      for (const entry of sigs) _recordNonce(entry.keyid, entry.nonce, at);
    }
    _count('verified');
    return { ok: true };
  } catch {
    return _refuse(VERIFY_CODES.MALFORMED); // expected: an unreadable chain is malformed, never a thrown verify
  }
}

function _refuse(code) {
  _count(code);
  return { ok: false, code };
}

function _safeKey(memberKeyOf, keyid) {
  try {
    const value = memberKeyOf(keyid);
    return typeof value === 'string' ? value : '';
  } catch {
    return ''; // expected: a throwing resolver is an unknown key, never a thrown verify
  }
}

/** Test-only: drop the nonce cache and the counters so a fresh run is seen. */
function _resetSignStateForTests() {
  _nonceCache.clear();
  for (const key of Object.keys(_stats)) _stats[key] = 0;
}

// --- the production trust root (`memberKeyOf`) --------------------------------------------------

/**
 * the production `memberKeyOf` — instance id → that machine's PINNED `peer.memberKey`, read from
 * the SAME registry `lib/machine-lan-repin.js` reads: `listMachines({db}).machines[i].peer.memberKey`,
 * skipping any row disabled locally. Both requires are LAZY so this leaf module has no load-time
 * dependency on the registry or the db (and no cycle back into either).
 *
 * The registry read is deps-driven: `lib/machine-registry/parts/01-probe-agent.js#_rows` reads
 * `deps.db.listMachineRows()` and answers `[]` with NO db, so a bare `listMachines({})` resolves no
 * key at all and every chain is refused `unknown_key` on every production door — the trust root would
 * be dead and `chain_verified` never 1. The process db module is the SAME reader every other
 * main-thread caller hands the registry (`lib/pool-status.js#_db`, `server/init/13.js`).
 *
 * The returned reader is sync and NEVER throws: a key it does not hold answers '' — which
 * `verifyOriginChain` turns into `unknown_key`, a refusal, never a pass.
 *
 * @returns {(keyid:string) => string}
 */
function pinnedMemberKeyOf() {
  const keys = new Map();
  try {
    const listed = require('./machine-registry').listMachines({ db: require('../db') });
    for (const machine of (listed && Array.isArray(listed.machines) ? listed.machines : [])) {
      const id = machine && typeof machine.instanceId === 'string' ? machine.instanceId : '';
      const pinned = machine && machine.peer && typeof machine.peer.memberKey === 'string' ? machine.peer.memberKey : '';
      if (!id || !pinned || machine.enabled === false || keys.has(id)) continue;
      keys.set(id, pinned);
    }
  } catch {
    // expected: no registry in this process ⇒ no pinned keys, so verify refuses `unknown_key` (never a pass)
  }
  return (keyid) => keys.get(String(keyid || '')) || '';
}

module.exports = {
  STAMP_VERSION,
  SIGN_WINDOW_MS,
  NONCE_TTL_MS,
  NONCE_CACHE_MAX,
  COVERED_COMPONENTS,
  VERIFY_CODES,
  signOriginStamp,
  countersignOriginStamp,
  verifyOriginChain,
  pinnedMemberKeyOf,
  signStats,
  _resetSignStateForTests,
};
