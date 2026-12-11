'use strict';

// this machine's member
// identity and the RFC 9421 signature subset the peer lane signs and verifies with.
//
// What this module is:
//   * ONE Ed25519 key pair per machine, `<dataDir>/peer-identity/member-ed25519.pem` (PKCS#8 PEM, dir
// 0700, file 0600), minted on first use and never sent anywhere. The public half, base64 of
//     the SPKI DER, is the machine's `memberKey`.
//   * `signatureBase` / `signRequest` / `verifyRequest`: the three covered components
// ("@method" "@path" "content-digest") of with the parameters
//     `created`/`nonce`/`keyid`/`alg` on the `@signature-params` line.
//   * `ownRelayOrigins()`: this machine's own https relay origins, read from
//     lib/machine-access-status.js's snapshots through a 60 s cache (the manifest builder is sync).
// the source is each snapshot's
//     `origin` (the machine's own tenant name) ONLY — never `providerOrigin`, which is the relay's
//     control plane and reaches the relay, not a box.
// * `verifyOriginIdentity()`:
// — the identity-proving probe. `GET <origin>/api/instance/manifest` with the
//     pool bearer and `redirect:'error'`; ok ONLY for a 2xx JSON manifest whose `instanceId` is the
//     expected one. Another id is `origin_foreign`, a non-2xx status is `http_<status>` (a 401 is a
//     refusal, never a pass), anything else is `probe_failed`. Never throws.
// * `ownOriginVerified()` / `ownPeerAdvertisement()`: the bounded SELF-probe
//     that dials this machine's own origin and the `relayVerified` stamp it publishes beside the
//     advertised `relayOrigins`. Advertised (what this box says about itself) and verified (what a
//     round trip proved) are TWO fields for exactly the libp2p identify reason the doc cites: a
//     configured origin must never be indistinguishable from a proven one.
//
// Rules this file is written to:
// * LEAF + SYNC: no require-time I/O, and `loadMemberIdentity` is sync so the (sync) manifest
//     builder can call it. A failure to read or mint the key is `null`/`''` — never a throw, never a
// manifest that fails to build (a machine with no key simply advertises no peer block).
// * NEVER THROW ON A VERIFY: `verifyRequest` answers `{ ok: false, code }` for every malformed
// or hostile input, in the fixed code order names, and records a nonce ONLY after a
//     successful verify — so a failed verify can never burn a nonce.
// * the nonce cache and the identity cache are per-process, bounded and keyed by dataDir
//     respectively by `${keyid}\n${nonce}`; `_resetForTests()` clears both.

// `fs`/`path` are here for ONE thing only: this module's own on-disk relay-origin LKG
// (`<getDataDir()>/own-relay-origins.json`) — the sync manifest build serves it before the
// first refresh lands. The KEY file this module once read and minted is lib/peer-sign.js's
// (`memberIdentityPath`, `loadMemberIdentity`), so no key I/O happens here. `crypto` stays for the LAN
// identity proof below.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { getDataDir } = require('./data-dir');

// The pure proof/sign CORE (RFC 9421 primitives, the key loader, the nonce cache, the request-proof
// readers) lives in lib/peer-sign.js, which is a LEAF — it reaches no db.js. Everything below that
// needs this machine's ROSTER (lib/machine-pool.js, ../db-owner-client, lib/population-configuration.js,
// lib/hub-role.js), its OWN instance id (lib/instance-identity-access.js) or its coordinator role stays
// here, and every name the core owns is re-exported at the bottom so an untouched caller keeps working
// (`require('./peer-identity').signOutboundPeerHeaders`, `...signRequest`, `...verifyRequest`, …).
//
// The LOCAL bindings matter: `verifyOriginIdentity` below calls `signOutboundPeerHeaders(...)` directly,
// and `verifyPeerRequest` below calls `verifyRequest`/`contentDigestMatches`/`proofForRequest`.
const {
  MAX_SKEW_MS,
  NONCE_TTL_MS,
  KEY_FILE,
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
  signOutboundPeerHeaders,
  signPeerDialInit,
  _pathOnly,
  verifyRequest,
  contentDigestMatches,
  isProvenRequest,
  declaredContentDigest,
  peerDigestBinds,
  canBindPeerBody,
  readJsonBodyBoundToProof,
  readPeerControlBody,
  peerBodyReadFailure,
  proofForRequest,
  _rememberProof,
  isEd25519MemberKey,
  memberKeyObject: _keyObjectFor,
  memberIdentityPath,
  // The self-id test seam is the LEAF's: the override VALUE lives in lib/peer-sign.js, so a test that
  // only needs to name this machine imports the leaf (see `_selfInstanceId` below).
  _setProbeSelfInstanceIdForTests,
  _selfInstanceIdOverrideFn,
  _resetForTests: _resetSignStateForTests,
  // The owner/coordinator PREDICATES are the leaf's; only their two INPUTS (this machine's own id and
  // the pinned coordinator) need the roster, so they stay here and are registered with the leaf below.
  // Admin rule modules (`lib/auth-rules/parts/01-rule.js`, `lib/api/hub-role.js`) import the
  // predicates from the leaf directly — importing them from here is what closed a require cycle
  // through ../db-owner-client -> db.js -> … -> lib/hub-role.js -> lib/auth-rules.js -> 01-rule.js.
  setOwnerContextProviders,
  isOwnerMachine,
  isPoolCoordinator,
  // the proven-peer request verifier and its one injected input. The verifier lives in the leaf
  // (the auth wall imports it from there); only the roster READ stays here and is registered above.
  verifyPeerRequest,
  setRosterKeyProvider,
  // the RECEIVE-side successor prover (`_receiveSuccessorProver` below) — the leaf calls it on
  // an unresolved `keyid`; only the roster/re-key side of the proof stays here.
  setSuccessorProver,
} = require('./peer-sign');

// The ONE instance-id shape test (a leaf that requires nothing), consulted by the receive prover below
// so a keyid that is a member key can never be re-keyed as a successor id.
const { isWellFormedInstanceId } = require('./instance-id-shape');

// --- the parts that are NOT the pure core -------------------------------------------------------
//
// The signature vocabulary (SIG_*), the refusal codes (PEER_SIG_CODES), `PeerIdentityError`, the key
// loader, the signature base, `signRequest` and the whole `verifyRequest` path now live in
// lib/peer-sign.js; this module re-exports every one of them below, so a caller that reads them from
// here is unchanged. What is left here is what needs this machine's STATE:
//
//   * the roster reads (`_rosterRows`, `_rosterKeyFor`, `_rosterCoordinatorId`) and the owner /
//     coordinator predicates built on them — they reach lib/machine-pool.js, ../db-owner-client,
//     lib/population-configuration.js and lib/hub-role.js, all of which reach db.js;
//   * `verifyPeerRequest`, whose `keyFor` is the roster above;
//   * this machine's own instance id (`_selfInstanceId` -> lib/instance-identity-access.js);
//   * the relay-origin advertisement and the own-origin self-probe.
// at most four advertised relay origins per machine.
const RELAY_ORIGINS_MAX = 4;
// the snapshot cache window for `ownRelayOrigins()` (machine-access-status's own producer TTL).
const RELAY_ORIGINS_TTL_MS = 60_000;

// The signature vocabulary (SIG_*), the refusal codes (PEER_SIG_CODES), `PeerIdentityError`, the key
// loader, the signature base, `signRequest` and the whole `verifyRequest` path now live in
// lib/peer-sign.js — this module re-exports every one of them below, so a caller that reads them from
// here is unchanged.
// --- the LAN identity proof ----------------------------------------------

// the one domain separator both halves sign/verify over, so a proof can never be replayed as any
// other signature this machine makes. The proof is a DETACHED Ed25519 signature over the box's OWN
// public LAN identity — the instance id, the caller's nonce and its LAN SPKI — never a secret.
const LAN_IDENTITY_PROOF_DOMAIN = 'ctm-lan-identity-proof-v1';
const LAN_PROOF_CODES = Object.freeze({
  INVALID: 'lan_key_proof_invalid',
  STALE: 'lan_key_proof_stale',
  MISMATCH: 'lan_key_proof_mismatch',
  NO_MEMBER_KEY: 'lan_key_proof_no_member_key',
});

// the five lines both halves sign over, joined by '\n' with no trailing newline.
function _lanProofBase({ instanceId, nonce, spki, signedAt }) {
  return [LAN_IDENTITY_PROOF_DOMAIN, String(instanceId || ''), String(nonce || ''), String(spki || ''), String(signedAt)].join('\n');
}

/** sign this machine's OWN LAN identity — a DETACHED Ed25519 signature (over public
 * values only) the hub verifies with the `memberKey` it already stores for this box.
 * @param {{instanceId:string, nonce:string, spki:string, now?:number}} input
 * @param {{dataDir?:string}} [opts] the key loader input, exactly `signRequest`'s
 * @returns {{v:1, instanceId:string, nonce:string, spki:string, signedAt:number, signature:string}}
 * @throws {PeerIdentityError} `peer_identity_unavailable` with no usable key — a caller that asked to
 *         sign must never get an unsigned proof back (the same rule `signRequest` states).
 */
function signLanKeyProof({ instanceId, nonce, spki, now = Date.now() } = {}, opts = {}) {
  const identity = loadMemberIdentity(opts);
  if (!identity) throw new PeerIdentityError('peer_identity_unavailable', 'peer identity operation failed: peer_identity_unavailable');
  const stamp = Number(now);
  const signedAt = Number.isFinite(stamp) ? Math.floor(stamp) : Date.now();
  const base = _lanProofBase({ instanceId, nonce, spki, signedAt });
  const signature = crypto.sign(null, Buffer.from(base, 'utf8'), identity.privateKey).toString('base64');
  return {
    v: 1,
    instanceId: String(instanceId === undefined || instanceId === null ? '' : instanceId),
    nonce: String(nonce === undefined || nonce === null ? '' : nonce),
    spki: String(spki === undefined || spki === null ? '' : spki),
    signedAt,
    signature,
  };
}

/** verify a LAN identity proof. NEVER throws.
 * The four codes are checked in this order and each names a distinct fault: a proof with no usable
 * member key is `lan_key_proof_no_member_key`; a proof whose instance id, nonce or spki is not the
 * expected one is `lan_key_proof_mismatch`; a `signedAt` outside ±`MAX_SKEW_MS` is
 * `lan_key_proof_stale`; a bad shape or signature is `lan_key_proof_invalid`.
 * @param {{v:number, instanceId:string, nonce:string, spki:string, signedAt:number, signature:string}} proof
 * @param {{memberKey:string, instanceId:string, nonce:string, spki:string, now?:number}} expected
 * @returns {{ok:true}|{ok:false, code:string}}
 */
function verifyLanKeyProof(proof, { memberKey, instanceId, nonce, spki, now = Date.now() } = {}) {
  try {
    const keyObject = _keyObjectFor(memberKey);
    if (!keyObject) return { ok: false, code: LAN_PROOF_CODES.NO_MEMBER_KEY };
    const source = proof && typeof proof === 'object' && !Array.isArray(proof) ? proof : null;
    if (!source || Number(source.v) !== 1) return { ok: false, code: LAN_PROOF_CODES.INVALID };
    const proofInstance = typeof source.instanceId === 'string' ? source.instanceId : '';
    const proofNonce = typeof source.nonce === 'string' ? source.nonce : '';
    const proofSpki = typeof source.spki === 'string' ? source.spki : '';
    const signature = typeof source.signature === 'string' ? source.signature : '';
    const signedAt = Number(source.signedAt);
    if (!proofInstance || !proofNonce || !proofSpki || !signature || !Number.isFinite(signedAt)) {
      return { ok: false, code: LAN_PROOF_CODES.INVALID };
    }
    if (proofInstance !== String(instanceId === undefined || instanceId === null ? '' : instanceId)
      || proofNonce !== String(nonce === undefined || nonce === null ? '' : nonce)
      || proofSpki !== String(spki === undefined || spki === null ? '' : spki)) {
      return { ok: false, code: LAN_PROOF_CODES.MISMATCH };
    }
    const stamp = Number(now);
    const at = Number.isFinite(stamp) ? stamp : Date.now();
    if (Math.abs(at - signedAt) > MAX_SKEW_MS) return { ok: false, code: LAN_PROOF_CODES.STALE };
    const base = _lanProofBase({ instanceId: proofInstance, nonce: proofNonce, spki: proofSpki, signedAt });
    let valid = false;
    try {
      valid = crypto.verify(null, Buffer.from(base, 'utf8'), keyObject, Buffer.from(signature, 'base64'));
    } catch {
      valid = false; // expected: a signature crypto cannot process is an invalid signature
    }
    if (!valid) return { ok: false, code: LAN_PROOF_CODES.INVALID };
    return { ok: true };
  } catch {
    return { ok: false, code: LAN_PROOF_CODES.INVALID }; // expected: an unreadable proof is invalid, never a thrown verify
  }
}
// The nonce/replay cache, `verifyRequest`, its vocabulary and the `PEER_PRINCIPAL_CODES` /
// `PEER_PROOF_CODES` tables now live in lib/peer-sign.js — this module re-exports every one of them
// below, so a caller that reads them from here is unchanged.
// --- proven peer principal (audit) --------------------
/** The registry rows — the SAME source lib/api/hub-bridge-peer.js's `_rows` reads (owner-proxied). */
function _rosterRows() {
  try {
    const db = require('../db-owner-client');
    if (!db || typeof db.listMachineRows !== 'function') return [];
    const rows = db.listMachineRows();
    return Array.isArray(rows) ? rows : [];
  } catch {
    return []; // expected: an unreadable registry admits no member (fail closed)
  }
}

/** `keyFor` for the auth wall: the stored `memberKey` of a CURRENT, ENABLED pool member — '' for
 * anything else. The lookup is the same one lib/api/hub-bridge-peer.js already applies on the signed
 * peer route (pool membership gates the row, so a keyid the pool does not list can never resolve a
 * key). Required LAZILY so this module stays require-inert.
 * This function is registered INTO the leaf's `verifyPeerRequest` (below) rather than living next to
 * it: the verifier itself must be importable by lib/auth-context.js without dragging this module's
 * roster/db.js closure along, so only the READ stays here.
 */
function _rosterKeyFor(keyid) {
  const id = String(keyid || '');
  if (!id) return '';
  try {
    const pool = require('./machine-pool').getMachinePool();
    if (!pool || typeof pool.isMember !== 'function' || !pool.isMember(id)) return '';
    const row = _rosterRows().find((candidate) => String((candidate && candidate.instanceId) || '') === id) || null;
    if (!row) return '';
    if (Number(row.enabled ?? 1) === 0) return '';
    return row && row.peer && typeof row.peer.memberKey === 'string' ? row.peer.memberKey : '';
  } catch {
    return ''; // expected: no pool/registry in this process ⇒ no key resolves (a refusal, never a pass)
  }
}

// --- the RECEIVE-side successor prover -----------------------------------------------
//
// The bug: a pool member re-minted
// its CTM instance id (a data-dir move changed the host fingerprint) but kept its Ed25519 member key,
// and signs peer requests with `keyid = its NEW id`. This machine's roster — the ONE source
// `_rosterKeyFor` reads — still pins the caller under its OLD id, so `_rosterKeyFor` answers '' and
// `_computePeerProof` would refuse `unknown_key`: the demand/relay/peer handlers then see an empty
// proven identity and answer 403/401. The PROBE side already heals such a row (`machine-successor`'s
// `rekeyOrMismatch`), but it only runs for a dialled manifest — never for an inbound caller.
//
// This prover is the receive-side half. An
// inbound request may only HINT a successor, never re-key one — the false-successor renamed a
// machine's row to its own Ed25519 KEY id. On an unresolved `keyid` the prover tries the SAME request
// against the stored key of every CURRENT, ENABLED pool member (the candidates); exactly ONE proving
// winner, with a WELL-FORMED instance-id `keyid` that the caller also CLAIMS in its own header, is
// honoured as a hint: the SAME request then proceeds as the WINNER's OLD id, and `commit()` schedules a
// pinned-channel probe of that row. Zero candidates prove: today's refusal, unchanged. Two or more prove:
// `ambiguous`, and NOTHING is written (an ambiguous proof is not a proof). A refused hint writes nothing.
//
// A keyid that found no candidate is remembered for 60 s (`RECEIVE_SUCCESSOR_NEGATIVE_TTL_MS`) so a
// flood of foreign keyids cannot make every request scan the whole roster; the clock is the proof's own
// `now`, so a test injects it exactly as `verifyPeerRequest(req, { now })` does.
const RECEIVE_SUCCESSOR_NEGATIVE_TTL_MS = 60_000;

/** keyid -> epoch ms until which a no-candidate result is remembered (see the note above). */
let _receiveSuccessorNegative = new Map();
/** The most recent receive-side HINT promise (the async probe it dispatched), so a test can await it. */
let _receiveRekeyPending = null;

/** The stored member key of a row, '' when it pins none. */
function _rowMemberKey(row) {
  return row && row.peer && typeof row.peer.memberKey === 'string' ? row.peer.memberKey.trim() : '';
}

/** The R-candidates: rows that are ENABLED, are CURRENT pool members, pin a non-empty member key, and
 * are NOT the signed keyid itself. Any of those failing drops the row — a disabled or non-member row
 * can never prove a caller.
 */
function _receiveSuccessorCandidates(rows, keyid) {
  let pool = null;
  try {
    pool = require('./machine-pool').getMachinePool();
  } catch {
    pool = null; // expected: no pool module ⇒ no candidate (a refusal, never a pass)
  }
  if (!pool || typeof pool.isMember !== 'function') return [];
  return rows.filter((row) => {
    const id = String((row && row.instanceId) || '').trim();
    if (!id || id === keyid) return false;
    if (Number(row.enabled ?? 1) === 0) return false;
    if (!pool.isMember(id)) return false;
    return !!_rowMemberKey(row);
  });
}

/** The log sink for a receive-side re-key: the prover's own (test) sink, else the module default. */
function _receiveSuccessorLog(line, options = {}) {
  try {
    if (typeof options.log === 'function') options.log(line);
    else console.log(line);
  } catch {
    /* expected: a logging fault never fails a proof */
  }
}

/** The probe-now seam the hint commits to: `(instanceId, options) => Promise`. Injectable for tests. */
let _successorProbeNow = null;

/**
 * Register the probe-now entry point the receive hint schedules (`(instanceId, options) => Promise`).
 * A test injects a spy; a deployment wires the registry's single-target probe here. When nothing is
 * registered the DEFAULT below calls `lib/machine-registry`'s public `probeMachinesOnce` scoped to the
 * one id — the same entry the ambient sweep and the owner "Re-verify" route use.
 */
function setSuccessorProbeNow(fn) {
  _successorProbeNow = typeof fn === 'function' ? fn : null;
}

/** Test alias for the same seam (mirrors `_setProbeFetchForTests`). */
function _setProbeNowForTests(fn) {
  setSuccessorProbeNow(fn);
}

/**
 * The default probe-now: the registry's public single-target sweep. Lazily required (this module stays
 * require-inert), scoped to EXACTLY `instanceId` with the same `ambientTargetIds`/`isAdmittedTarget`
 * pair server/init/03.js passes. A process with no registry answers a failed probe, never a throw.
 */
async function _defaultSuccessorProbeNow(instanceId, options = {}) {
  const id = String(instanceId || '').trim();
  if (!id) return { ok: false, code: 'no_target' };
  let registry = null;
  try {
    registry = require('./machine-registry');
  } catch {
    return { ok: false, code: 'no_registry' }; // expected: no registry module ⇒ nothing to probe
  }
  if (!registry || typeof registry.probeMachinesOnce !== 'function') return { ok: false, code: 'no_probe_entry' };
  let db = null;
  try {
    db = require('../db-owner-client');
  } catch {
    db = null; // expected: no owner client ⇒ the scoped read yields no row (a no-op probe)
  }
  return registry.probeMachinesOnce(options, {
    db,
    ambientTargetIds: () => [id],
    isAdmittedTarget: (candidate) => candidate === id,
  });
}

/** Dispatch the PROBE the hint committed to.
 * The winner row id is captured SYNCHRONOUSLY by the prover; the probe runs async and is remembered on
 * the module state so `_receiveRekeyPendingForTests()` can await it. NO store write happens here: the
 * receive side only HINTS — the pinned-channel probe (`lib/machine-successor.js` `rekeyOrMismatch` ->
 * `successorVerdict`) stays the ONE writer.
 */
function _commitReceiveHint(winnerRow, hintedId, { probeNow, log }) {
  const rowId = String((winnerRow && winnerRow.instanceId) || '').trim();
  const probe = typeof probeNow === 'function' ? probeNow : _defaultSuccessorProbeNow;
  _receiveSuccessorLog(
    `[machine-relearn] machine=${rowId} outcome=hint hinted=${String(hintedId || '')} via=receive`,
    { log },
  );
  const promise = Promise.resolve()
    .then(() => probe(rowId, { reason: 'receive_hint', hintedId }))
    .catch((error) => {
      _receiveSuccessorLog(
        `[machine-relearn] machine=${rowId} outcome=hint_failed reason=${String((error && error.code) || 'probe_error')} via=receive`,
        { log },
      );
      return { ok: false, code: 'probe_error' };
    });
  _receiveRekeyPending = promise;
  return promise;
}

/** One header value, own-data only, whatever shape the caller holds it in (`Headers`, array, object). */
function _receiveHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const wanted = String(name).toLowerCase();
  try {
    if (typeof headers.get === 'function') {
      const value = headers.get(name);
      return value === undefined || value === null ? '' : String(value).trim();
    }
    if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (Array.isArray(pair) && String(pair[0] || '').toLowerCase() === wanted) {
          return pair[1] === undefined || pair[1] === null ? '' : String(pair[1]).trim();
        }
      }
      return '';
    }
    for (const key of Object.keys(headers)) {
      if (String(key).toLowerCase() !== wanted) continue;
      const descriptor = Object.getOwnPropertyDescriptor(headers, key);
      const value = descriptor && 'value' in descriptor ? descriptor.value : undefined;
      return typeof value === 'string' ? value.trim() : (value === undefined || value === null ? '' : String(value).trim());
    }
    return '';
  } catch {
    return ''; // expected: a hostile headers object answers no claim (a refusal, never a pass)
  }
}

/** The id the caller CLAIMS for itself: `x-ctm-sync-peer`, else the one-hop `x-ctm-forwarded-by`. */
function _claimedSuccessorId(headers) {
  return _receiveHeader(headers, 'x-ctm-sync-peer') || _receiveHeader(headers, 'x-ctm-forwarded-by');
}

/** The injected prover (registered into lib/peer-sign.js with `setSuccessorProver`). Called ONLY after
 * the ordinary verification answered `unknown_key`. SYNCHRONOUS: it verifies the request against each
 * candidate's key through the leaf's own `verifyKey`, and — on a single winner it HINTS the
 * successor: it hands back a `commit()` thunk the leaf runs once the nonce is recorded (so a replay
 * writes nothing), and `commit()` merely SCHEDULES a pinned-channel probe. The row is never re-keyed
 * here; the probe side (`lib/machine-successor.js` `rekeyOrMismatch`) is the ONE writer.
 * @param {{method:string, path:string, headers:object, keyid:string, now:number, verifyKey:(key:string)=>{ok:boolean}}} ctx
 * @returns {{ok:true, provenInstanceId:string, memberKey:string, hintedId:string, commit:Function}|{ok:false, reason:string}}
 */
function _receiveSuccessorProver(ctx = {}) {
  try {
    const flags = require('./env-flags');
    if (flags.peerReceiveSuccessorEnabled() === false) return { ok: false, reason: 'flag_off' };
  } catch {
    /* expected: a flag-registry fault keeps the ON default */
  }
  const keyid = String(ctx.keyid || '').trim();
  if (!keyid) return { ok: false, reason: 'no_keyid' };
  // A keyid that is not a plausible instance id is NEVER a successor. The empty-keyid sender bug put a
  // base64 SPKI member key here (~:292 of lib/peer-sign.js); proving such a keyid used to re-key the
  // matching member row to the KEY, destroying its identity. Refuse BEFORE the candidate walk, so
  // nothing is scanned, no row and no alias is written, and no negative cache is needed.
  if (!isWellFormedInstanceId(keyid)) return { ok: false, reason: 'keyid_malformed' };
  const now = Number.isFinite(Number(ctx.now)) ? Number(ctx.now) : Date.now();
  const until = _receiveSuccessorNegative.get(keyid);
  if (until !== undefined && until > now) return { ok: false, reason: 'negative_cached' };
  if (until !== undefined) _receiveSuccessorNegative.delete(keyid);

  const rows = _rosterRows();
  const candidates = _receiveSuccessorCandidates(rows, keyid);
  const winners = [];
  for (const row of candidates) {
    const key = _rowMemberKey(row);
    let verified = null;
    try {
      verified = typeof ctx.verifyKey === 'function' ? ctx.verifyKey(key) : null;
    } catch {
      verified = null; // expected: a throwing candidate check proves nothing for that row
    }
    if (verified && verified.ok === true) winners.push({ row, key });
  }
  if (winners.length === 0) {
    _receiveSuccessorNegative.set(keyid, now + RECEIVE_SUCCESSOR_NEGATIVE_TTL_MS);
    return { ok: false, reason: 'no_candidate' };
  }
  if (winners.length > 1) return { ok: false, reason: 'ambiguous' };
  const winner = winners[0];
  const winnerId = String((winner.row && winner.row.instanceId) || '').trim();

  // the receive side HINTS ONLY. A hint is honoured only when it equals the id the caller
  // ITSELF claims in its own request header. The key-shaped keyid (a member's own Ed25519 key,
  // `MCowBQYDK2Vw…`) never reaches here: the `keyid_malformed` guard above refused it before any
  // candidate was scanned — that guard is what stops a malformed key-shaped id from steering the
  // probe at all. The claim check below stops a caller that SIGNED with a new id but CLAIMS a
  // different one from steering it at a third row.
  const claimed = _claimedSuccessorId(ctx.headers);
  if (!claimed || claimed !== keyid) {
    _receiveSuccessorLog(
      `[machine-relearn] machine=${winnerId} outcome=hint_refused reason=successor_hint_invalid via=receive`,
      { log: ctx.log },
    );
    return { ok: false, reason: 'successor_hint_invalid' };
  }
  // a row already held for the hinted id is a collision — UNLESS it carries the identical member
  // key, in which case both rows describe the same machine (the PROBE side merges them). The receive
  // side never writes either way; this stays a refusal with the SAME code as before.
  const existing = rows.find((row) => String((row && row.instanceId) || '').trim() === keyid) || null;
  const existingKey = _rowMemberKey(existing);
  if (existing && existingKey !== winner.key) return { ok: false, reason: 'successor_row_exists' };
  // Capture the probe entry point SYNCHRONOUSLY: the hint is dispatched later, and a lazily read seam
  // would resolve against whatever is registered when it eventually runs.
  const probeNow = _successorProbeNow;
  return {
    ok: true,
    provenInstanceId: winnerId,
    memberKey: winner.key,
    hintedId: keyid,
    commit: () => _commitReceiveHint(winner.row, keyid, { probeNow, log: ctx.log }),
  };
}

/** Test-only: await the most recent receive-side hint (the async probe the proof dispatched). */
function _receiveRekeyPendingForTests() {
  return _receiveRekeyPending;
}

/** The pinned coordinator (`assignment.coordinatorIds[0]`), or '' — the same read the pool uses. */
function _rosterCoordinatorId() {
  try {
    const view = require('./population-configuration').currentPopulationConfiguration();
    const roots = view && view.assignment && Array.isArray(view.assignment.coordinatorIds)
      ? view.assignment.coordinatorIds
      : [];
    const id = String(roots[0] || '').trim();
    if (id) return id;
  } catch {
    /* expected: no configuration module — fall through to the hub-role intent below */
  }
  // The audit names `hubRoleStore.coordinatorId()`; lib/hub-role.js exposes the intent as
  // `currentHubRole().coordinatorIds[0]`. Prefer the VERIFIED population assignment above (what
  // lib/api/machine-pool.js and lib/api/hub-bridge-peer.js already pin), and fall back to the stored
  // role intent so a box whose assignment view is not yet materialized still names its coordinator.
  try {
    const role = require('./hub-role').currentHubRole();
    const ids = role && Array.isArray(role.coordinatorIds) ? role.coordinatorIds : [];
    return String(ids[0] || '').trim();
  } catch {
    return ''; // expected: no hub-role module ⇒ no coordinator is named (fail closed)
  }
}

// `isOwnerMachine` / `isPoolCoordinator` are DEFINED in lib/peer-sign.js (imported above and
// re-exported below) and decided with the two roster reads on this side of the seam. Register them
// exactly once, at load: `_selfInstanceId` and `_rosterCoordinatorId` are function declarations, so
// they are hoisted and safe to name here. Until this module loads, the leaf's predicates answer "nobody
// is an owner" — a refusal, never a pass — which is the same fail-closed direction the roster reads
// themselves use. Every process that decides owner authority (the server boot path, lib/auth-context.js,
// the peer routes, the pool) requires this module, so the registration is always in place first.
setOwnerContextProviders({
  selfInstanceId: _selfInstanceId,
  coordinatorId: _rosterCoordinatorId,
});
// the same shape for the one other read the leaf's verifier needs — the `keyid` -> member-key
// lookup (`_rosterKeyFor` above). Nothing registered means `verifyPeerRequest` refuses `unknown_key`,
// exactly as an unknown/absent roster row does.
setRosterKeyProvider(_rosterKeyFor);
// and the RECEIVE-side successor prover. An unresolved keyid is offered to it; nothing registered
// (or a prover that finds no candidate) keeps `unknown_key` — the refusal, byte for byte.
setSuccessorProver(_receiveSuccessorProver);
// --- outbound signing at the transport seam --
//
// The OUTBOUND signer (`signOutboundPeerHeaders`, `signPeerDialInit`) and its private helpers now live
// in lib/peer-sign.js — this file was over the 1500-line cap. They are re-exported below, so every
// caller (`require('./peer-identity').signOutboundPeerHeaders`) is unchanged. The comment explaining WHY
// the outbound signer exists (and the additive, old-receiver-safe contract it keeps) moved with it.

// `verifyPeerRequest` / `_computePeerProof` now live in lib/peer-sign.js with the rest of the proof
// core (the auth wall imports them from the leaf, so it never drags this module's roster/db.js closure
// in). They are re-exported below, and their one heavy input — the `keyid` -> member-key read — is
// registered into the leaf just above.

// --- own relay origins (the manifest/roster advertisement) --------------------------------------

/** the relay-origin shape both the manifest and the roster publish — `https:` only, origin form
 * (equal to its own `.origin`, so no path/query/userinfo), de-duplicated, at most four.
 */
function normalizeRelayOrigins(value) {
  const origins = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text || origins.includes(text)) continue;
    let parsed = null;
    try {
      parsed = new URL(text);
    } catch {
      continue; // expected: a non-URL origin advertises nothing
    }
    if (parsed.protocol !== 'https:' || parsed.origin !== text) continue;
    origins.push(text);
    if (origins.length >= RELAY_ORIGINS_MAX) break;
  }
  return origins;
}

/** read ONE snapshot entry's own `origin`, never
 * `providerOrigin`. `providerOrigin` is the relay's CONTROL-PLANE origin (`https://r.memda.sh`):
 * dialling it reaches the relay, never a box, so it is not a peer-dialable origin and is never
 * advertised here. Read rule applies at this seam too — OWN DATA properties only, so a
 * hostile producer answer cannot run a getter on the manifest path.
 */
function _snapshotOrigin(snapshot) {
  if (!snapshot || (typeof snapshot !== 'object' && typeof snapshot !== 'function')) return '';
  try {
    const descriptor = Object.getOwnPropertyDescriptor(snapshot, 'origin');
    const value = descriptor && 'value' in descriptor ? descriptor.value : undefined;
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return ''; // expected: a hostile snapshot answers no origin (never a throw on the manifest path)
  }
}

/** every snapshot's own `origin`, in order, de-duplicated. */
function snapshotRelayOrigins(methods) {
  const origins = [];
  for (const snapshot of Array.isArray(methods) ? methods : []) {
    const origin = _snapshotOrigin(snapshot);
    if (origin && !origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

// The 60 s cache the sync manifest builder reads, plus its in-flight guard: ONE producer call per
// window, joined by every reader (machine-access-status's own coalescing rule).
let _relayOriginsCache = null;
let _relayOriginsInFlight = false;

// the coordinator's own relay-origin
// LAST-KNOWN-GOOD, kept ON DISK so a restart or crash loop serves the previous origins instead of
// advertising `relayOrigins: []` to every member — the LKG has to survive a restart, so it lives on
// disk. `getDataDir()`'s own small JSON file, written atomically (tmp + rename), read ONCE per data
// dir and memoised (the manifest builder is sync —). A missing/unreadable/corrupt file is `[]`,
// never a throw (reuses the pool-uplink-origin-memory.js pattern).
const OWN_RELAY_ORIGINS_FILE = 'own-relay-origins.json';
const OWN_RELAY_ORIGINS_VERSION = 1;
// `null` = not read yet, else `{ dataDir, origins }`. Per data dir so a test (or a process serving two
// dirs) never serves another dir's LKG.
let _ownRelayOriginsLkgMemo = null;

/** The LKG file, under the caller's dir or the canonical data dir (`lib/data-dir.js`). */
function _ownRelayOriginsPath(dataDir) {
  return path.join(dataDir || getDataDir(), OWN_RELAY_ORIGINS_FILE);
}

/**
 * Read the on-disk LKG. NEVER throws; a missing, unreadable or corrupt file is `[]`. The stored value
 * is re-normalised through `normalizeRelayOrigins` (https origin only, deduped, capped at
 * `RELAY_ORIGINS_MAX`), so a hand-edited or hostile file can never publish a shape the peer contract
 * forbids.
 *
 * @param {{dataDir?:string}} [opts] `dataDir` is the test seam; production passes nothing
 * @returns {string[]}
 */
function _loadOwnRelayOriginsLkg({ dataDir } = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(_ownRelayOriginsPath(dataDir), 'utf8'));
    const origins = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.origins : null;
    return normalizeRelayOrigins(origins);
  } catch {
    return []; // expected: a missing/unreadable/corrupt LKG file is simply "nothing remembered"
  }
}

/**
 * Write the LKG atomically (tmp + rename in the data dir). NEVER throws — the caller is the refresh,
 * and a write fault must never break the advertisement it produced. Returns whether it wrote.
 *
 * @param {string[]} origins
 * @param {{dataDir?:string, now?:number}} [opts] `dataDir` is the test seam; `now` stamps `at`
 * @returns {boolean}
 */
function _saveOwnRelayOriginsLkg(origins, { dataDir, now } = {}) {
  try {
    const list = normalizeRelayOrigins(origins);
    const at = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now();
    const dir = dataDir || getDataDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = _ownRelayOriginsPath(dir);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: OWN_RELAY_ORIGINS_VERSION, origins: list, at }, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false; // expected: a write fault never breaks the refresh that produced the origins
  }
}

/** The memoised on-disk LKG for `dataDir` (read once, then served from memory —). The re-entrant
 * sync path must never touch the disk: this is the ONE read, and it happens on the boot read, not on
 * every manifest build.
 * @returns {string[]}
 */
function _ownRelayOriginsLkg(dataDir) {
  const dir = dataDir || getDataDir();
  if (_ownRelayOriginsLkgMemo && _ownRelayOriginsLkgMemo.dataDir === dir) return _ownRelayOriginsLkgMemo.origins;
  const origins = _loadOwnRelayOriginsLkg({ dataDir: dir });
  _ownRelayOriginsLkgMemo = { dataDir: dir, origins };
  return origins;
}

/** The memoised LKG WITHOUT any disk read ([] until the one read has happened) — for the re-entrant path. */
function _ownRelayOriginsLkgMemoised() {
  return _ownRelayOriginsLkgMemo ? _ownRelayOriginsLkgMemo.origins : [];
}

function _rememberRelayOrigins(origins, at) {
  _relayOriginsCache = { at, origins };
}

/** is the RELAY access method DEFINITIVELY off in this status read? The relay method
 * is the snapshot whose `pluginId` is `'relay'` (lib/access-methods.js:82/211, `RELAY_PLUGIN_ID`).
 * Exactly two producer statements mean "definitively not configured or disabled":
 *   * `availability === 'missing'` — the relay software is absent (lib/machine-access-status.js:252,
 *     the `AVAILABILITY_VALUES` enum at :56). It is a PRODUCER statement: core's own no-producer
 *     placeholder is `'unsupported'` (:385), never `'missing'`.
 *   * `enabled === false` — the relay policy is off (:253; the UI's own ONE definitive-off field,
 *     lib/machine-access-shared.js:234).
 * Everything else is NOT definitive and never erases an LKG: `availability: 'unsupported'` is core's
 * no-producer placeholder (:385), and `availability: 'unknown'` / `enabled: null` are a timed-out or
 * malformed producer (:323/:330) — "we could not tell". A relay method ABSENT from the list is likewise
 * not proof of off (a bare harness has no plugin host), so it also keeps the LKG.
 * @param {object[]} methods the `status.methods` array
 * @returns {boolean}
 */
function _relayMethodDefinitivelyOff(methods) {
  const relay = (Array.isArray(methods) ? methods : []).find((snapshot) => snapshot && snapshot.pluginId === 'relay');
  if (!relay) return false; // no relay method ⇒ we cannot tell it is off
  return relay.availability === 'missing' || relay.enabled === false;
}

/** keep the previous value on a thrown, rejected or non-definitive empty refresh. The cache
 * holds the last list this process saw; before the first refresh that is the on-disk LKG. Never `[]`
 * when a non-empty value exists.
 */
function _keepRelayOriginsOnFailure(dataDir) {
  if (_relayOriginsCache) {
    _rememberRelayOrigins(_relayOriginsCache.origins, Date.now()); // keep the list, refresh the window stamp
    return;
  }
  _rememberRelayOrigins(_ownRelayOriginsLkg(dataDir), Date.now());
}

// Lazy require: a caller that only wants a path helper or a signature never loads the plugin host.
function _kickRelayOriginsRefresh(dataDir) {
  if (_relayOriginsInFlight) return;
  // A crash loop (RangeError: Maximum call stack size exceeded) is why this kick is
  // reached from the SYNC manifest build (instance-manifest _peerBlock -> ownPeerAdvertisement ->
  // ownRelayOrigins), and collectStatus() runs the access-method producers synchronously
  // (machine-access-status _boundedInvoke). A producer that builds the instance manifest re-entered
  // here before the in-flight flag was set — an unbounded manifest -> status -> manifest recursion.
  // The flag is set FIRST and the status read starts on a FRESH stack, so a re-entrant manifest build
  // serves the cached origins instead of recursing.
  _relayOriginsInFlight = true;
  new Promise((resolve) => { setImmediate(resolve); }).then(() => {
    let pending = null;
    try {
      pending = require('./machine-access-status').collectStatus({ now: Date.now() });
    } catch {
      pending = null; // expected: no access-status module in a bare harness ⇒ no origins (never a throw)
    }
    return pending && typeof pending.then === 'function' ? pending : null;
  }).then((status) => {
    const methods = status && Array.isArray(status.methods) ? status.methods : [];
    // this machine's OWN tenant origin only. The union with `providerOrigin`
    // (machine-access-status's `_relayOrigins`) is deliberately not used: it would advertise the
    // relay's control plane as a peer address.
    const fresh = normalizeRelayOrigins(snapshotRelayOrigins(methods));
    if (fresh.length > 0) {
      // replace only with a proven non-empty list, and persist it as the next boot's LKG.
      _rememberRelayOrigins(fresh, Date.now());
      _saveOwnRelayOriginsLkg(fresh, { dataDir, now: Date.now() });
      return;
    }
    // an empty result is a NO-OP for the cache unless the relay access method is definitively off.
    if (_relayMethodDefinitivelyOff(methods)) {
      _rememberRelayOrigins([], Date.now());
      _saveOwnRelayOriginsLkg([], { dataDir, now: Date.now() }); // the erasure survives a restart too
      return;
    }
    _keepRelayOriginsOnFailure(dataDir);
  }).catch(() => {
    _keepRelayOriginsOnFailure(dataDir); // expected: a rejected refresh keeps the LKG, never []
  }).then(() => {
    _relayOriginsInFlight = false;
  });
}

/** this machine's own relay origins for the manifest/roster advertisement. Sync by contract (the
 * manifest builder is sync): it returns the last cached array and kicks one asynchronous refresh per
 * 60 s window. Before the FIRST refresh lands (no cache at all) it serves the on-disk LKG,
 * read once and memoised — never `[]` while a non-empty LKG exists.
 * @param {{now?:number, dataDir?:string}} [opts] `dataDir` is the test seam; production passes nothing
 * @returns {string[]}
 */
function ownRelayOrigins({ now = Date.now(), dataDir } = {}) {
  const stamp = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (_relayOriginsCache && stamp - _relayOriginsCache.at < RELAY_ORIGINS_TTL_MS) return _relayOriginsCache.origins;
  _kickRelayOriginsRefresh(dataDir);
  if (_relayOriginsCache) return _relayOriginsCache.origins;
  // No cache at all yet: the boot read of the on-disk LKG (read once, memoised —).
  return _ownRelayOriginsLkg(dataDir);
}

// --- own-origin SELF-PROBE -------------------------------------------------

// The path CTM answers itself, unauthenticated on the box. Over the blind-SNI relay the
// SAME path answers 401 for a name this box does not hold, so an HTTP status is NOT proof of
// anything — `verifyOriginIdentity()` below is: a 2xx JSON manifest whose `instanceId` is THIS
// machine's, fetched with the pool bearer. The old "ANY HTTP status is a pass (401 included)" rule
// is deleted (rule 2 /); it is why a relay alias once looked verified.
const PROBE_PATH = '/api/instance/manifest';
// one probe per origin per window; every reader inside the window joins the cached verdict (the
// same join rule `ownRelayOrigins()` already uses, so a status/manifest read is never the second dial).
const PROBE_TTL_MS = 60_000;
// the probe's hard deadline — and the sync read never waits on it at all.
const PROBE_TIMEOUT_MS = 4_000;
// reason enum: the only code this change produces for a probe that never completed an exchange.
const PROBE_FAILED_CODE = 'probe_failed';
// codes, named once.
const ORIGIN_FOREIGN_CODE = 'origin_foreign';
// `verifyOriginIdentity`'s own deadline default, and the manifest read cap (the same
// "one small JSON document" rule lib/hub-bridge-peer.js's manifest read applies).
const VERIFY_TIMEOUT_MS = 5_000;
// Low-connectivity both deadlines
// follow the measured RTO of the machine the origin must prove it is (3 RTO, ceiling 20 s); the two
// constants above stay the floors. A self-probe names this box's own id, which no link of this process
// measures, so it keeps the floor.
const IDENTITY_PROBE_BUDGET = Object.freeze({ rtts: 3, ceilingMs: 20_000 });
const MANIFEST_MAX_BYTES = 256 * 1024;

// The LAST verdict `{ origin, ok, at, code }`, ONE slot: a renamed box must never answer another
// name's "verified", so the verdict carries the origin it probed (stale-origin guard).
let _probeCache = null;
// One probe at a time; a caller that arrives while one is in flight joins it instead of dialing.
let _probeInFlight = false;
// Test-only injection for the probe's fetch (no test replaces globalThis.fetch). NOT cleared by
// `_resetForTests()` — like the machine-access-status seam this family already stubs, the test that
// sets it restores it.
let _probeFetchImpl = null;

/** The probe's fetch: the injected one in a test, `globalThis.fetch` in production, else null. */
function _probeFetch() {
  try {
    if (typeof _probeFetchImpl === 'function') return _probeFetchImpl;
    return typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
  } catch {
    return null; // expected: a poisoned global fetch is "no fetch", never a thrown manifest build
  }
}

/** The verdict `ownOriginVerified()` returns — a copy, so a caller cannot mutate the cache. */
function _probeVerdict(cached) {
  return { ok: cached.ok, at: cached.at, code: cached.code };
}

/** The pool bearer the box already holds — the SAME source lib/hub-bridge-peer.js's own `poolBearer`
 * dep reads (the pool module's current secret). '' when this process holds no pool, in which case the
 * dial goes out unadmitted and the manifest read is refused — never trusted.
 */
function _poolBearer() {
  try {
    const pool = require('./machine-pool').getMachinePool();
    return pool && typeof pool.hasPool === 'function' && pool.hasPool() ? String(pool.token() || '') : '';
  } catch {
    return ''; // expected: no pool store in this process ⇒ the call goes out unadmitted (a refusal, never a pass)
  }
}

/**
 * This machine's own instance id, resolved per call (the boot-primed identity; '' pre-mint).
 *
 * The test seam is the LEAF's (`lib/peer-sign.js` `_setProbeSelfInstanceIdForTests`), so a test that
 * only needs to NAME this machine does not drag the roster/db closure below in: the override is read
 * first, and the boot-minted default — the part that needs lib/instance-identity-access.js — stays here.
 */
function _selfInstanceId() {
  try {
    const override = _selfInstanceIdOverrideFn();
    if (typeof override === 'function') return String(override() || '').trim();
    // The SAME source lib/hub-bridge-peer.js's DEFAULT_DEPS.selfInstanceId reads: the boot-minted
    // canonical id. It is never derived and never falls back — an unminted identity is '' and proves
    // nothing, so the probe reports a failure rather than "verified".
    return String(require('./instance-identity-access').getCachedInstanceId() || '').trim();
  } catch {
    return ''; // expected: an unready identity ⇒ no id to prove anything with (never a throw)
  }
}

/** The manifest's `peer` block, normalized (the shape publishes).
 * The block ALSO carries the member encryption key and its binding signature — the
 * X25519 `encKey` (base64 SPKI DER) a credential wrap is addressed to, and `encKeySig` = the member's
 * Ed25519 signature over `ctm-pool-enckey-v1\n<instanceId>\n<encKey>`. The pair is passed through
 * TRIMMED, both-or-nothing — a half pair is never published (a signature with no key, or a key with no
 * proof, describes no usable recipient and would only make a reader guess) — so a build without an
 * encryption identity publishes exactly the bytes it did. Nothing here is verified: `verifyEncKey` is
 * the reader's rule, and a normalizer is not a trust boundary.
 */
function _peerBlock(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const encKey = typeof source.encKey === 'string' ? source.encKey.trim() : '';
  const encKeySig = typeof source.encKeySig === 'string' ? source.encKeySig.trim() : '';
  return {
    memberKey: typeof source.memberKey === 'string' ? source.memberKey.trim() : '',
    relayOrigins: normalizeRelayOrigins(source.relayOrigins),
    ...(encKey && encKeySig ? { encKey, encKeySig } : {}),
  };
}

/** the manifest's `lanTls` pin block, normalized by the SAME wire gate every other reader uses
 * (`normalizeLanTlsBlock`: a lowercase 64-hex `fingerprint`, an optional 64-hex `spki`, https `urls`) —
 * or `null` when there is nothing usable. Required LAZILY so this module stays require-inert.
 * It is what lets a caller that has just PROVEN an origin learn the box's LAN pin over that proof, and
 * it is additive: a manifest with no `lanTls` yields `null` and the verdict omits the key entirely, so
 * every existing caller reads exactly the verdict it read before.
 */
function _lanTlsBlock(raw) {
  try {
    return require('./population-directory-rows').normalizeLanTlsBlock(raw);
  } catch {
    return null; // expected: no row module in this tree ⇒ no pin to publish
  }
}

/** A positive, finite deadline in ms, or undefined when the platform offers no AbortSignal.timeout. */
function _verifiedDeadline(deadlineMs) {
  try {
    if (typeof AbortSignal !== 'function' || typeof AbortSignal.timeout !== 'function') return undefined;
    const requested = Number(deadlineMs);
    const budget = Number.isFinite(requested) && requested > 0 ? requested : VERIFY_TIMEOUT_MS;
    return AbortSignal.timeout(Math.max(1, Math.floor(budget)));
  } catch {
    return undefined; // expected: no AbortSignal.timeout ⇒ the dial still runs, just without our deadline
  }
}

/** prove that `origin` is served by CTM instance `expectedId`.
 * A 2xx JSON manifest whose `instanceId` is `expectedId` is the ONLY pass. Anything else is a named
 * refusal: another id is `origin_foreign` (with the id it named), a non-2xx status is `http_<status>`
 * (a 401 is NOT proof the relay reached a CTM at this box's own name —), and any exchange that
 * never completed — refused, DNS, TLS, redirect, timeout, an unreadable or oversized body — is
 * `probe_failed`.
 * Never throws: every path returns a verdict.
 *
 * Every FAILURE verdict also carries `cause` — a short, bounded name for why the exchange
 * did not prove the origin (a fetch error code such as `UND_ERR_CONNECT_TIMEOUT`, `ENOTFOUND`,
 * `ECONNRESET`, `TimeoutError`, `AbortError`; `http_<status>`; `body` for an unreadable/oversized/non-
 * JSON/non-object body; `no_instance` for a manifest naming no instance). The caller's log line carries
 * it so the next incident reads the reason instead of a bare `probe_failed`. `cause` is a name, never a
 * url, a header or a body — nothing here can leak a credential.
 *
 * @param {string} origin        https origin, no path (`https://<slug>.r.memda.sh`)
 * @param {string} expectedId    the instance id the origin must prove it is
 * @param {{fetchImpl?:Function, bearer?:string, deadlineMs?:number}} [opts] `deadlineMs` defaults to
 *       5000; `bearer` defaults to the pool bearer this box already holds; `fetchImpl` defaults to
 *       the module's probe fetch (`globalThis.fetch`, or the test seam).
 * A PASS additionally carries `lanTls` (the manifest's LAN pin, normalized) when the
 *       manifest publishes one — an additive field, so every existing caller reads the same verdict.
 * @returns {Promise<{ok:boolean, code:string, cause?:string, instanceId?:string, peer?:{memberKey:string, relayOrigins:string[]}, lanTls?:{fingerprint:string, spki?:string, urls:string[]}}>}
 */
async function verifyOriginIdentity(origin, expectedId, { fetchImpl, bearer, deadlineMs = undefined } = {}) {
  const base = typeof origin === 'string' ? origin.trim() : '';
  const id = expectedId === undefined || expectedId === null ? '' : String(expectedId).trim();
  // no caller deadline => the expected machine's link budget (VERIFY_TIMEOUT_MS when unmeasured).
  const budgetMs = deadlineMs === undefined || deadlineMs === null
    ? require('./link-quality-wiring').linkBudgetMs(id, VERIFY_TIMEOUT_MS, IDENTITY_PROBE_BUDGET)
    : deadlineMs;
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : _probeFetch();
  // Nothing to dial, or nothing to prove: a verdict, never a network call and never a throw.
  if (typeof fetchFn !== 'function' || !base || !id) return { ok: false, code: PROBE_FAILED_CODE, cause: 'no_target' };
  const token = typeof bearer === 'string' ? bearer : _poolBearer();
  let response = null;
  try {
    // (item 1): this probe dials with the pool bearer but through its own fetch, not
    // lib/peer-transport.js's seam — sign it over `GET ${PROBE_PATH}`, keyid = OUR OWN instance id
    // (the id the receiver's roster keys on; the probe names no target to read it from).
    const probeHeaders = {
      accept: 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const signedProbeHeaders = signOutboundPeerHeaders({
      url: `${base}${PROBE_PATH}`,
      method: 'GET',
      headers: probeHeaders,
      keyid: _selfInstanceId(),
    }).headers;
    response = await fetchFn(`${base}${PROBE_PATH}`, {
      method: 'GET',
      // A redirect would leave this origin: identity proven at one origin must not be read from
      // another.
      redirect: 'error',
      signal: _verifiedDeadline(budgetMs),
      headers: signedProbeHeaders,
    });
  } catch (err) {
    // expected: refused / DNS / TLS / abort / timeout / refused redirect — no completed exchange.
    // name WHY. `err.cause.code` is the undici transport code (`UND_ERR_CONNECT_TIMEOUT`,
    // `ENOTFOUND`, `ECONNRESET`); a DOMException-style abort has only `name` (`TimeoutError`,
    // `AbortError`). A name — never a url, a header or a body.
    const reason = String((err && err.cause && err.cause.code) || (err && err.code) || (err && err.name) || 'unknown');
    return { ok: false, code: PROBE_FAILED_CODE, cause: reason.slice(0, 40) };
  }
  const status = response ? Number(response.status) : NaN;
  // a response object with no usable status never completed an HTTP exchange.
  if (!Number.isFinite(status) || status <= 0) return { ok: false, code: PROBE_FAILED_CODE, cause: 'no_status' };
  if (status < 200 || status >= 300) return { ok: false, code: `http_${status}`, cause: `http_${status}` };
  let manifest = null;
  try {
    const text = await response.text();
    if (Buffer.byteLength(String(text || ''), 'utf8') > MANIFEST_MAX_BYTES) return { ok: false, code: PROBE_FAILED_CODE, cause: 'body' };
    manifest = JSON.parse(text);
  } catch {
    // expected: a 2xx body that is not a readable JSON manifest
    return { ok: false, code: PROBE_FAILED_CODE, cause: 'body' };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { ok: false, code: PROBE_FAILED_CODE, cause: 'body' };
  const manifestId = typeof manifest.instanceId === 'string' ? manifest.instanceId.trim() : '';
  // A document that names no instance is not evidence about ANY instance (only `instanceId
  // === expectedId` passes) — but it is not another id either, so it is not `origin_foreign`.
  if (!manifestId) return { ok: false, code: PROBE_FAILED_CODE, cause: 'no_instance' };
  if (manifestId !== id) return { ok: false, code: ORIGIN_FOREIGN_CODE, instanceId: manifestId };
  const verdict = { ok: true, code: 'ok', instanceId: manifestId, peer: _peerBlock(manifest.peer) };
  // the manifest's LAN pin rides the proof too (additive), so a caller that has proven this
  // origin can persist it — the SSH `UpdateHostKeys` model. Omitted (never null) when the box
  // advertises none, so every existing caller reads today's exact verdict.
  const lanTls = _lanTlsBlock(manifest.lanTls);
  if (lanTls) verdict.lanTls = lanTls;
  return verdict;
}

/** (rules 1–2): ONE asynchronous probe for `origin`, never awaited by its
 * caller. It is `verifyOriginIdentity(origin, selfInstanceId)` and nothing else: a 2xx manifest whose
 * instanceId is THIS machine's is the only pass — the deleted "ANY HTTP response is ok (401
 * included)" rule is what made the coordinator alias look verified on the box that does not serve it.
 * `at` is the stamp the kick was made at, so a caller that injects `now` (a test) gets a
 * deterministic, TTL-checkable verdict. Every exit path is a verdict — a probe can never leave the
 * caller without one, and can never throw.
 */
function _kickOriginProbe(origin, now) {
  if (_probeInFlight) return;
  const fetchImpl = _probeFetch();
  const expectedId = _selfInstanceId();
  // With no dialer, or with no id minted yet, there is nothing a round trip could prove: no probe is
  // fired and the verdict is a failure (never a "verified" this box cannot support).
  if (typeof fetchImpl !== 'function' || !expectedId) {
    _probeCache = { origin, ok: false, at: now, code: PROBE_FAILED_CODE };
    return;
  }
  _probeInFlight = true;
  const deadlineMs = require('./link-quality-wiring').linkBudgetMs(expectedId, PROBE_TIMEOUT_MS, IDENTITY_PROBE_BUDGET);
  Promise.resolve(verifyOriginIdentity(origin, expectedId, { fetchImpl, deadlineMs })).then((verdict) => {
    _probeCache = {
      origin,
      ok: verdict && verdict.ok === true,
      at: now,
      code: String((verdict && verdict.code) || PROBE_FAILED_CODE),
    };
  }).catch(() => {
    // expected: verifyOriginIdentity never rejects — the tail keeps "a probe always leaves a verdict"
    _probeCache = { origin, ok: false, at: now, code: PROBE_FAILED_CODE };
  }).then(() => {
    _probeInFlight = false;
  });
}

/** The one origin the probe dials: this machine's own first advertised origin, '' when not enrolled. */
function _probeOrigin(stamp) {
  const origins = ownRelayOrigins({ now: stamp });
  return origins.length ? origins[0] : '';
}

/** the LAST self-probe verdict `{ ok, at, code }`, or `null` until the first probe lands.
 * SYNC BY CONTRACT — the manifest/status builders are sync, so this never returns a promise, never
 * awaits, and never blocks. It serves the cached verdict and kicks at most ONE probe per 60 s
 * window; with no own origin it fires nothing at all. The verdict is bound to the
 * origin it probed, so a renamed box reads `null` until a probe for the NEW name lands.
 * @param {{now?:number}} [opts]
 * @returns {{ok:boolean, at:number, code:string}|null}
 */
function ownOriginVerified({ now = Date.now() } = {}) {
  const stamp = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const origin = _probeOrigin(stamp);
  if (!origin) {
    // Not enrolled ⇒ no probe is fired at all, and no other name's verdict may survive here.
    _probeCache = null;
    return null;
  }
  const cached = _probeCache && _probeCache.origin === origin ? _probeCache : null;
  if (!cached || stamp - cached.at >= PROBE_TTL_MS) _kickOriginProbe(origin, stamp);
  return cached ? _probeVerdict(cached) : null;
}

/** the ONE advertised block the manifest and the roster self block both publish —
 * `{ relayOrigins, relayVerified, relayForbidden? }` (the `relayVerified` KEY is absent, never
 * a null-valued one, until a probe has landed, so a box that is not enrolled or not yet probed
 * publishes exactly today's bytes).
 * `relayForbidden` is the machine's OWN self-report that relay software is
 * forbidden on it BY POLICY (a company laptop). Like `relayVerified` it is ABSENT unless true,
 * so a non-forbidden machine publishes byte-for-byte today's block.
 * @param {{now?:number}} [opts]
 * @returns {{relayOrigins:string[], relayVerified?:{ok:boolean, at:number, code:string}, relayForbidden?:true}}
 */
function ownPeerAdvertisement({ now = Date.now(), dataDir } = {}) {
  // while outbound-only is in force this machine is LINK-ONLY — it advertises NO relay origin (a relay tenant
  // is an inbound listener), so its missing origin is a refusal, not an oversight. The
  // `relayOrigins: []` is CONDITIONAL: with the fact off, the origins are read exactly as before, so the
  // block is byte-for-byte today's. (The link-only MARK itself rides the roster row and the manifest's
  // `executionHost.reach`, not this block — see lib/api/machine-pool/…/01-refuse-non.js `rosterMembers`
  // and lib/instance-manifest.js.)
  // crash loop: a synchronous re-entry (something this read calls building the manifest
  // again) answers from the caches and kicks nothing, so it can never recurse. It may serve
  // the MEMOISED LKG (no disk read on this path —), but never reads the file again.
  if (_advertising) {
    if (_outboundOnlyInForce()) return { relayOrigins: [] };
    return { relayOrigins: _relayOriginsCache ? _relayOriginsCache.origins : _ownRelayOriginsLkgMemoised() };
  }
  _advertising = true;
  try {
    const linkOnly = _outboundOnlyInForce();
    const relayOrigins = linkOnly ? [] : ownRelayOrigins({ now, dataDir });
    const relayVerified = ownOriginVerified({ now });
    const relayForbidden = ownRelayForbidden();
    return {
      relayOrigins,
      ...(relayVerified ? { relayVerified } : {}),
      ...(relayForbidden ? { relayForbidden: true } : {}),
    };
  } finally {
    _advertising = false;
  }
}
let _advertising = false;

/** does THIS machine self-report that relay software is forbidden on it? True
 * when the owner's `CTM_RELAY_FORBIDDEN_INSTANCES` (lib/machine-access-status.js) lists this machine's
 * own instance id, OR its `machine_self.outbound_only` is set. Both reads are LAZY and never throw —
 * an unreadable source reads "not forbidden" (the conservative default: today's bytes).
 * @returns {boolean}
 */
/** is outbound-only in force on THIS machine? LAZY require and never throws — an unreadable
 * fact reads "not in force", which is today's bytes (the same disposition lib/outbound-only.js takes).
 * Kept local (rather than a top-level require) so peer-identity's load graph is unchanged for every
 * caller that never advertises.
 * @returns {boolean}
 */
function _outboundOnlyInForce() {
  try {
    return require('./outbound-only').outboundOnlyInForce() === true;
  } catch {
    return false; // expected: no policy module in a bare harness ⇒ not in force
  }
}

function ownRelayForbidden() {
  try {
    const { policyForbiddenRelayInstances } = require('./machine-access-status');
    const own = _selfInstanceId();
    if (own && policyForbiddenRelayInstances().includes(own)) return true;
  } catch {
    // expected: an unreadable policy ⇒ nothing declared ⇒ not forbidden
  }
  try {
    const self = require('./machine-self').current();
    if (self && self.outboundOnly === true) return true;
  } catch {
    // expected: no machine-self (or no outbound_only) ⇒ not outbound-only
  }
  return false;
}

/** Test-only: the probe's fetch implementation (`null` restores the real `globalThis.fetch`). */
function _setProbeFetchForTests(impl) {
  _probeFetchImpl = typeof impl === 'function' ? impl : null;
}

/** Test-only: this machine's own instance id for the probe (`null` restores the boot-minted one). */
// `_setProbeSelfInstanceIdForTests` is lib/peer-sign.js's own seam (imported above and re-exported at
// the bottom): the override VALUE is the leaf's, so a test can set it without loading this module.

/** Test-only: drop every module-level cache (identity, nonce, relay origins, the self-probe verdict)
 * AND the on-disk own-relay-origin LKG at this process's DEFAULT data dir, so a test file whose cases
 * share one hermetic data dir still starts each case from a clean boot. The LKG is disk state a test
 * can observe through the boot read, so it belongs in the reset — production never calls
 * this. The probe's injected fetch is NOT dropped: it belongs to the test that set it, exactly like
 * the machine-access-status seam this family already stubs.
 */
function _resetForTests() {
  _resetSignStateForTests(); // lib/peer-sign.js's caches: the key cache, the nonce/replay cache, the proof memo
  _relayOriginsCache = null;
  _relayOriginsInFlight = false;
  _ownRelayOriginsLkgMemo = null; // the memoised on-disk LKG (a test re-reads it after this)
  try {
    fs.rmSync(_ownRelayOriginsPath(), { force: true }); // the default data dir's LKG, for a clean boot read
  } catch {
    // expected: nothing to remove (or an unreadable dir) is already the clean boot state
  }
  _probeCache = null;
  _probeInFlight = false;
  // the receive-side successor state — the 60 s no-candidate memory, the last hint promise,
  // and the probe-now seam (so a test's injected spy never leaks into the next test).
  _receiveSuccessorNegative = new Map();
  _receiveRekeyPending = null;
  _successorProbeNow = null;
}

// publish the identity proof where
// the probe sweep can read it. The sweep (lib/machine-registry/parts/01-probe-agent.js) re-learns a
// keyed row's LAN urls over its verified relay origin, and it cannot require this module: peer-identity
// → instance-identity-access → db.js → … → machine-registry → machine-registry/parts/01-probe-agent.js
// is a `lib/**` cycle the dependency lint refuses (budget 0 — the same reason lib/hub-bridge-peer.js
// documents for never requiring it). So the prover is bound onto the machine-registry's own state
// object (`lib/machine-registry/state.js`, a leaf with no requires, which that file already reads as
// `S`), exactly one line, at load time — the pattern lib/hub-bridge-peer.js already uses for
// `peerProbe`/`verifyLanKeyProof`. This module is loaded with the server (lib/api/hub-bridge.js
// requires lib/hub-bridge-peer.js, which requires this one), so the binding is in place before the
// first sweep can run; an unbound slot simply means "no relay re-learn", the behaviour.
require('./machine-registry/state').verifyOriginIdentity = verifyOriginIdentity;

module.exports = {
  MAX_SKEW_MS,
  NONCE_TTL_MS,
  KEY_FILE,
  PROBE_PATH,
  PROBE_TTL_MS,
  PROBE_TIMEOUT_MS,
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
  // It lives in lib/peer-sign.js; re-exported here so callers are unchanged.
  signOutboundPeerHeaders,
  signPeerDialInit,
  // The `@path` helper lib/peer-sign.js shares with this module's own
  // signature base (it is a signature primitive, not part of the public surface).
  _pathOnly,
  verifyRequest,
  verifyPeerRequest,
  proofForRequest,
  isOwnerMachine,
  isPoolCoordinator,
  contentDigestMatches,
  isProvenRequest,
  declaredContentDigest,
  peerDigestBinds,
  canBindPeerBody,
  readJsonBodyBoundToProof,
  // The shared peer-control body read + failure mapping (see lib/api/*).
  readPeerControlBody,
  peerBodyReadFailure,
  LAN_IDENTITY_PROOF_DOMAIN,
  LAN_PROOF_CODES,
  signLanKeyProof,
  verifyLanKeyProof,
  verifyOriginIdentity,
  normalizeRelayOrigins,
  isEd25519MemberKey,
  // the ONE SPKI→KeyObject parser,
  // exported under its public name so lib/object-attestation.js verifies an object record against a
  // pinned `machines.peer_json.memberKey` through the same rule `isEd25519MemberKey` already applies.
  // Behaviour is unchanged — the private name stays the implementation.
  memberKeyObject: _keyObjectFor,
  ownRelayOrigins,
  // the on-disk own-relay-origin LKG (the {version, origins, at} file + its atomic writer).
  // Internal by name (underscore), exported so tests and a diagnostics reader can exercise it directly.
  OWN_RELAY_ORIGINS_FILE,
  _loadOwnRelayOriginsLkg,
  _saveOwnRelayOriginsLkg,
  ownOriginVerified,
  ownPeerAdvertisement,
  ownRelayForbidden,
  memberIdentityPath,
  _setProbeFetchForTests,
  _setProbeSelfInstanceIdForTests,
  _resetForTests,
  // the probe-now seam the receive hint schedules (a deployment wires it; a test injects a spy).
  setSuccessorProbeNow,
  _setProbeNowForTests,
  // the receive-side HINT the last proof dispatched (async), so a test can await the probe.
  _receiveRekeyPendingForTests,
};
