'use strict';

// The PURE, state-free
// observed-identity helpers — the manifest pin/peer normalizers, the write-back predicate and the
// transport-refusal readers — moved out of lib/machine-registry/parts/01-probe-agent.js (that file sat
// over its 1500-line cap: the LAN-TLS merge union put it at 1593). Every name is destructured back into
// the probe under the SAME local name and re-exported there unchanged, so the probe's own call sites and
// its export table (init/01.js's) are exactly as they were.
//
// This module is state-free by construction and requires ONLY node built-ins — no db, no
// lib/population-directory, no registry state, no probe bookkeeping — so it cannot close a dependency
// cycle no matter who imports it.

const crypto = require('node:crypto');
const { normalizeReachMark } = require('./member-dial-candidates');

// The pin block a manifest the
// sweep PROVED is this machine's (`probe.instanceId === machine.instanceId`) is allowed to persist.
// Same wire shape as `lib/population-directory.js` `#normalizeLanTlsBlock` and the store's
// `db/parts/14-record-sync.js` `#_normalizeLanTls`: a lowercase 64-hex SHA-256 DER digest plus the
// https dial urls it was published for, bounded. `null` (never `{}`) is the "no pin" answer, so a
// write never reads to the store as "erase the pin you hold".
//
// WHY SPELLED OUT HERE. This rule must not be imported from `lib/population-directory.js`, which DOES
// export it: that require closes the `db.js -> lib/machine-registry.js -> lib/population-directory.js ->
// lib/instance-identity-access.js -> db.js` cycle the dependency lint refuses (tools/dependency-lint.js
// reports it as a new cycle). The other manifest reader, `lib/hub-bridge-peer.js`, imports the
// canonical `normalizeLanTlsBlock` from that module for its own manifest read; its comment names this
// rule back. Keep the two rules in step — they gate the same wire shape. (The note moved here verbatim
// with the rule when this module was extracted from parts/01-probe-agent.js; why it exists is unchanged.)
const LAN_TLS_FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const MAX_LAN_TLS_URLS = 8;

/** The manifest's pin block, or `null` when there is nothing usable (see the rule comment above). */
function _normalizeObservedLanTls(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!source) return null;
  const fingerprint = String(source.fingerprint || '').trim();
  if (!LAN_TLS_FINGERPRINT_RE.test(fingerprint)) return null;
  const urls = [];
  for (const raw of Array.isArray(source.urls) ? source.urls : []) {
    const url = String(raw || '').trim();
    if (!/^https:\/\//i.test(url)) continue;                  // an http (plaintext) url advertises nothing
    let parsed = null;
    try { parsed = new URL(url); } catch { parsed = null; }   // expected: a non-URL advertises nothing
    if (!parsed || parsed.protocol !== 'https:') continue;
    if (!urls.includes(url)) urls.push(url);
    if (urls.length >= MAX_LAN_TLS_URLS) break;
  }
  if (!urls.length) return null;
  // The key pin rides beside the fingerprint; a present-but-malformed value is dropped
  // (never stored, never invented, and never a reason to reject the whole block), leaving the legacy
  // `{ fingerprint, urls }` shape exactly as it was.
  const spki = String(source.spki || '').trim().toLowerCase();
  return { fingerprint, ...(LAN_TLS_FINGERPRINT_RE.test(spki) ? { spki } : {}), urls };
}

/** The manifest body's pin block, from the same three body shapes `S.manifestInstanceId` accepts. */
function _manifestLanTls(body) {
  const manifest = (body && (body.manifest || body.instance)) || body || {};
  return manifest.lanTls === undefined ? null : manifest.lanTls;
}

/** The manifest body's peer block (`{ memberKey, relayOrigins, encKey?, encKeySig? }`), or `null`. */
function _manifestPeer(body) {
  const manifest = (body && (body.manifest || body.instance)) || body || {};
  if (manifest.peer === undefined) return null;
  // The link-only mark lives on the manifest's `executionHost` (lib/machine-manifest-blocks.js), not in
  // its peer block; carry it in so the write-back does not erase the mark the row was registered with.
  const mark = normalizeReachMark(manifest.executionHost && manifest.executionHost.reach);
  return mark && manifest.peer && typeof manifest.peer === 'object' ? { ...manifest.peer, reach: mark } : manifest.peer;
}

/**
 * The manifest's own peer block, normalized to what a row may store — a `memberKey`
 * that is base64 of an Ed25519 SPKI DER (`db/parts/14-record-sync.js` `_normalizeMemberKey`) plus at
 * most four `https:` origins, plus the `relayForbidden: true` self-report when the
 * manifest sets it, plus the `encKey`/`encKeySig` pair when the manifest publishes BOTH.
 * `null` (never `{}`) is the "no peer block" answer, so an absent/invalid block is simply not offered
 * and the store's CASE guard keeps whatever the row holds.
 */
function _normalizeObservedPeer(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!source) return null;
  const memberKey = String(source.memberKey || '').trim();
  if (!memberKey) return null;
  try {
    if (crypto.createPublicKey({ key: Buffer.from(memberKey, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType !== 'ed25519') return null;
  } catch {
    return null; // expected: an unparseable key is not a key — the block is dropped, never half-stored
  }
  const relayOrigins = [];
  for (const raw of Array.isArray(source.relayOrigins) ? source.relayOrigins : []) {
    const origin = typeof raw === 'string' ? raw.trim() : '';
    if (!origin || relayOrigins.includes(origin)) continue;
    let parsed = null;
    try { parsed = new URL(origin); } catch { continue; }     // expected: a non-URL origin names no lane
    if (parsed.protocol !== 'https:' || parsed.origin !== origin) continue;
    relayOrigins.push(origin);
    if (relayOrigins.length >= 4) break;
  }
  // The member ENCRYPTION key pair rides the SAME block, ADDITIVE and
  // both-or-nothing — the identical rule `lib/population-self-record.js` `normalizePeerBlock` applies
  // (both strings trimmed and non-empty, else neither). It rides BETWEEN `relayOrigins` and
  // `relayForbidden`, the same key order the store's `_peerJsonOf` writes, so `_observedDiffers`
  // compares like-for-like and a block without a pair keeps exactly today's bytes. The pair is NOT
  // verified here: the store's `_peerEncValue`/`_verifyEncBinding` (peerSource 'manifest') is what
  // refuses a pair the row's pinned memberKey did not sign.
  const encKey = typeof source.encKey === 'string' ? source.encKey.trim() : '';
  const encKeySig = typeof source.encKeySig === 'string' ? source.encKeySig.trim() : '';
  const pair = encKey && encKeySig ? { encKey, encKeySig } : {};
  // The manifest's own `relayForbidden` self-report rides the same block,
  // ADDITIVE and true-only — an absent/wrong-typed value is dropped, so a non-forbidden machine's
  // block keeps exactly today's bytes and the write-back predicate compares like-for-like.
  const mark = normalizeReachMark(source.reach);
  return {
    memberKey,
    relayOrigins,
    ...pair,
    ...(source.relayForbidden === true ? { relayForbidden: true } : {}),
    ...(mark ? { reach: mark } : {}),
  };
}

/**
 * Does `observed` differ from the value the row already holds,
 * compared through that field's OWN normalizer? ONE predicate for both write-back blocks — the LAN pin
 * (`_normalizeObservedLanTls`) and the member identity block (`_normalizeObservedPeer`) — and
 * never throws. A block whose SPKI changed, or that newly carries one a legacy stored row lacks, is a
 * difference exactly as a moved fingerprint is, so the throttled write-back fills the key too.
 */
function _observedDiffers(observed, stored, normalize) {
  if (!observed) return false;
  return JSON.stringify(observed) !== JSON.stringify(normalize(stored));
}

/**
 * The same predicate for the LAN pin block alone, under the name the write-back's
 * test seam exports (tests/lan-tls-spki-pin.test.js) — one implementation, its own normalizer.
 */
function _lanPinDiffers(observed, stored) {
  return _observedDiffers(observed, stored, _normalizeObservedLanTls);
}

/**
 * The transport refusal code carried by a thrown error — its own `code`, or the
 * `code` on its `.cause` (a WHATWG `fetch` failure hides the OS/transport error there). Any other
 * shape is '' — never a guess.
 */
function _underlyingErrorCode(error) {
  const direct = _codeString(error);
  return direct || _codeString(error && error.cause);
}

function _codeString(value) {
  if (!value || typeof value !== 'object') return '';
  const code = value.code;
  return code === undefined || code === null ? '' : String(code).trim();
}

/**
 * An own string property the transport attached to a refusal (e.g. `presentedSpki`,
 * `presentedFingerprint`), read off the error or its `.cause`, or '' when absent.
 */
function _presentedField(error, name) {
  for (const source of [error, error && error.cause]) {
    if (source && typeof source === 'object' && typeof source[name] === 'string' && source[name]) return source[name];
  }
  return '';
}

module.exports = {
  LAN_TLS_FINGERPRINT_RE,
  MAX_LAN_TLS_URLS,
  _normalizeObservedLanTls,
  _manifestLanTls,
  _manifestPeer,
  _normalizeObservedPeer,
  _observedDiffers,
  _lanPinDiffers,
  _underlyingErrorCode,
  _codeString,
  _presentedField,
};
