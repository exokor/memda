'use strict';

// "learn identity from a verified origin" — the SSH `UpdateHostKeys` model, applied to the pool.
//
// THE DEFECT THIS CLOSES. A member that holds no pin for its coordinator cannot dial it over the
// LAN, and with no linked hub to relay through there is no lane left: the directory ladder stops at
// `machine_tls_pin_missing` and never reaches the coordinator. But the coordinator's relay origin and
// its alias are WebPKI-certified https origins, proven by `verifyOriginIdentity` (a 2xx manifest whose
// `instanceId` is the expected one, fetched with the pool bearer). That proof is the trusted channel —
// so the pin and the member key are learned over an ALREADY-AUTHENTICATED session, exactly as an SSH
// client learns host keys over a session it has already authenticated.
//
// WHAT THIS MODULE IS. Pure composition and ONE process-level cache. Every dependency is injected
// (`verifyOriginIdentity`, `upsertMachineRow`, `rowFor`); the real ones are required LAZILY, so
// requiring this file opens nothing and a harness never needs the boot graph. A verdict is cached 60 s
// per `targetId|origin` (the same window lib/hub-bridge-peer.js and lib/pool-uplink-boot.js use), so a
// 30 s round cannot turn one proof into a dial storm.
//
// WHAT IT IS NOT. It never REPLACES a pin: a target row that already holds one is left byte-for-byte
// alone — only a MISSING pin is filled in. A member key is written with `{peerSource:'manifest'}`,
// the one source the store's rule lets re-pin a key, because a manifest read over a proven origin
// IS the member speaking for itself.

// One verdict per `${targetId}|${origin}` per window.
const VERDICT_TTL_MS = 60000;

// A FAILED verdict must not hold the
// tunnel shut for the whole pass window. Off the home LAN the sole lane to a peer is the relay
// tunnel, and a via is raced only once its origin is PROVEN — so a first proof that fails and is then
// cached for 60 s makes every dial in that window ride the dead LAN (a 10 s `machine_tls_handshake_timeout`
// each) and reads the peer as unreachable. One rule, one place: THIS helper, exported and reused by
// `lib/peer-path-boot.js` (never a second copy of the numbers).
const PROOF_RETRY = Object.freeze({ firstMs: 2_000, maxMs: 60_000 });

/**
 * TTL for a cached proof verdict: a pass holds `VERDICT_TTL_MS`; the n-th consecutive failure (n>=1)
 * holds `min(maxMs, firstMs * 2^(n-1))` — 2, 4, 8, 16, 32, 60, 60 … s. The backoff stops a failed
 * proof from becoming a dial storm while making the first failure cost at most 2 s.
 *
 * @param {boolean} ok the verdict
 * @param {number} consecutiveFailures how many failures in a row this verdict is (0 for a pass)
 * @returns {number} milliseconds
 */
function proofVerdictTtlMs(ok, consecutiveFailures) {
  if (ok) return VERDICT_TTL_MS;
  const n = Number.isFinite(consecutiveFailures) && consecutiveFailures >= 1 ? Math.floor(consecutiveFailures) : 1;
  return Math.min(PROOF_RETRY.maxMs, PROOF_RETRY.firstMs * 2 ** (n - 1));
}

/** `${targetId}|${origin}` -> `{ verdict, at, ttlMs, fails }`; one slot per pair, like `_originVerified`. */
const _verdicts = new Map();
/** Keys with a proof in flight, so two callers in one window join the same dial. */
const _inFlight = new Map();

/** Test-only: drop every cached verdict and in-flight proof. */
function _resetForTests() {
  _verdicts.clear();
  _inFlight.clear();
}

/**
 * A NETWORK CHANGE (lib/peer-path.js `reset()` on wake / interface change) forgets every
 * FAILED verdict — the failure may have been the network, not the origin — and keeps passes, which
 * cost nothing to keep. The next caller re-probes a forgotten key.
 *
 * @returns {number} how many failed verdicts were dropped
 */
function forgetFailedVerdicts() {
  let dropped = 0;
  for (const [key, entry] of _verdicts) {
    if (!entry || !entry.verdict || entry.verdict.ok !== true) {
      _verdicts.delete(key);
      dropped += 1;
    }
  }
  return dropped;
}

/** The real proof, resolved lazily (this file must stay require-inert). */
function _defaultVerify() {
  try {
    return require('./peer-identity').verifyOriginIdentity;
  } catch {
    return null; // expected: no identity wiring in this tree ⇒ nothing to prove with
  }
}

/** The real row writer, resolved lazily (the same one lib/pool-uplink-boot.js reads). */
function _defaultUpsert() {
  try {
    return (row, opts) => require('../db-owner-client').upsertMachineRow(row, opts);
  } catch {
    return null; // expected: no db wiring ⇒ a proof still returns a verdict, it just stores nothing
  }
}

/** https origin form only, de-duplicated, at most four — the manifest's own rule. */
function _normalizeOrigins(value) {
  const out = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text || out.includes(text)) continue;
    let parsed = null;
    try {
      parsed = new URL(text);
    } catch {
      continue; // expected: a non-URL origin names no channel to prove anything over
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
    if (parsed.origin !== text) continue; // an origin is an origin, never a path/query/userinfo
    out.push(text);
    if (out.length >= 4) break;
  }
  return out;
}

/** The manifest's pin block, normalized by the shared wire gate (`null` when unusable). */
function _pinBlock(value) {
  try {
    return require('./population-directory-rows').normalizeLanTlsBlock(value);
  } catch {
    return null; // expected: no row module ⇒ no pin to persist
  }
}

/** A bounded list of dial urls for the target row (its `urls`, else its single pinned `url`). */
function _rowUrls(row) {
  const list = [];
  for (const raw of [...(Array.isArray(row && row.urls) ? row.urls : []), row && row.url]) {
    const url = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
    if (url && !list.includes(url)) list.push(url);
  }
  return list;
}

/**
 * Ring ONE verdict for `key`, joining an in-flight proof when there is one and caching the answer for
 * its own `ttlMs` (a pass for `VERDICT_TTL_MS`, a failure for the escalating `proofVerdictTtlMs`
 * window). Never throws: a rejecting verifier is a `probe_failed` verdict.
 */
async function _verdictFor(key, verify, origin, targetId) {
  const cached = _verdicts.get(key);
  if (cached && Date.now() - cached.at < cached.ttlMs) return cached.verdict;
  const pending = _inFlight.get(key);
  if (pending) return pending;
  const proof = (async () => {
    let verdict = null;
    try {
      verdict = await verify(origin, targetId);
    } catch {
      verdict = null; // expected: verifyOriginIdentity never rejects — a throw is still only a refusal
    }
    if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict)) {
      // a synthesized refusal with no verdict of its own — name that in `cause` rather than
      // leaving the caller a bare `probe_failed` it cannot explain.
      verdict = { ok: false, code: 'probe_failed', cause: 'no_verdict' };
    }
    const ok = verdict.ok === true;
    // The count is CONSECUTIVE: a previous failure (expired or not) advances it, a pass resets it.
    const prev = _verdicts.get(key);
    const fails = ok ? 0 : (prev ? prev.fails || 0 : 0) + 1;
    _verdicts.set(key, { verdict, at: Date.now(), ttlMs: proofVerdictTtlMs(ok, fails), fails });
    return verdict;
  })();
  _inFlight.set(key, proof);
  try {
    return await proof;
  } finally {
    _inFlight.delete(key);
  }
}

/**
 * Store what a PASSING proof taught, fill-in only. Returns `{lanTls, peer}` — which blocks were
 * actually written. A pin is written ONLY when the stored row holds none (an existing pin is
 * never replaced, whatever the manifest names); a member key is written with `{peerSource:'manifest'}`,
 * the member's own over-the-wire claim. A row with neither a key nor a fill-in pin writes nothing, so
 * a repeat pass on an already-complete row is not a write.
 */
async function _storeProvenIdentity(targetId, verdict, upsert, rowFor, origin) {
  const learned = { lanTls: false, peer: false };
  if (typeof upsert !== 'function') return learned;
  const stored = (() => { try { return rowFor(targetId) || null; } catch { return null; } })();
  const urls = _rowUrls(stored);
  if (!urls.length) return learned; // the store requires a url — with none there is no row to write
  const manifestPin = _pinBlock(verdict && verdict.lanTls);
  const storedPin = _pinBlock(stored && stored.lanTls);
  // The pin is learned ONLY over a WebPKI-authenticated (https) origin: a plain-http origin proves
  // nothing about who served the manifest, so a pin read there could be planted by anyone on path.
  // The member key keeps the earlier `_originVerified` behaviour (a harness alias may be http).
  const authenticated = /^https:\/\//i.test(String(origin || ''));
  const fillPin = !storedPin && authenticated ? manifestPin : null;
  const manifestPeer = verdict && verdict.peer && typeof verdict.peer === 'object' ? verdict.peer : null;
  const memberKey = manifestPeer && typeof manifestPeer.memberKey === 'string' ? manifestPeer.memberKey.trim() : '';
  const relayOrigins = _normalizeOrigins(manifestPeer && manifestPeer.relayOrigins);
  // A proven manifest also
  // teaches the member's encryption key — carried both-or-nothing through this field-by-field rebuild.
  const encKey = manifestPeer && typeof manifestPeer.encKey === 'string' ? manifestPeer.encKey.trim() : '';
  const encKeySig = manifestPeer && typeof manifestPeer.encKeySig === 'string' ? manifestPeer.encKeySig.trim() : '';
  if (!fillPin && !memberKey) return learned;
  await upsert({
    instanceId: targetId,
    displayName: String((stored && stored.displayName) || ''),
    url: urls[0],
    urls,
    // Omitted (never `{}`/null) when there is nothing to fill in, so the store's CASE guard keeps the
    // pin the row already holds.
    ...(fillPin ? { lanTls: fillPin } : {}),
    ...(memberKey ? { peer: { memberKey, relayOrigins, ...(encKey && encKeySig ? { encKey, encKeySig } : {}) } } : {}),
  }, { peerSource: 'manifest' });
  learned.lanTls = !!fillPin;
  learned.peer = !!memberKey;
  return learned;
}

/**
 * Prove one of `origins` is served by `targetId`, and store what a pass teaches.
 *
 * Origins are tried in the order given; the FIRST one that passes is asked to store, and the loop
 * stops there. Returns `{ok, code, learned}` — `ok` is true only when an origin passed, and `learned`
 * names the blocks that were written (both false when the row already held them, or when a proven
 * manifest carried neither).
 *
 * @param {string} targetId  the instance id every origin must prove it is
 * @param {string[]} origins https origins to try, in order
 * @param {{verifyOriginIdentity?:Function, upsertMachineRow?:Function, rowFor?:Function}} [deps]
 *        injected seams; the real ones are required LAZILY when absent
 * @returns {Promise<{ok:boolean, code:string, cause?:string, learned:{lanTls:boolean, peer:boolean}}>}
 *        a FAILURE carries `cause` — the proving verdict's own `cause`, or `no_verdict` for
 *        a refusal synthesized here (no origins, no prover, or a prover that returned nothing).
 */
async function learnIdentityFromVerifiedOrigin(targetId, origins, deps = {}) {
  const id = targetId === undefined || targetId === null ? '' : String(targetId).trim();
  const list = _normalizeOrigins(origins);
  if (!id || !list.length) return { ok: false, code: 'probe_failed', cause: 'no_verdict', learned: { lanTls: false, peer: false } };
  const verify = typeof deps.verifyOriginIdentity === 'function' ? deps.verifyOriginIdentity : _defaultVerify();
  if (typeof verify !== 'function') return { ok: false, code: 'probe_failed', cause: 'no_verdict', learned: { lanTls: false, peer: false } };
  const upsert = typeof deps.upsertMachineRow === 'function' ? deps.upsertMachineRow : _defaultUpsert();
  const rowFor = typeof deps.rowFor === 'function' ? deps.rowFor : () => null;
  let code = 'probe_failed';
  let cause = 'no_verdict';
  for (const origin of list) {
    const verdict = await _verdictFor(`${id}|${origin}`, verify, origin, id);
    if (!verdict || verdict.ok !== true) {
      code = String((verdict && verdict.code) || 'probe_failed');
      // carry the proving verdict's own cause out to the caller (a name, never a url).
      cause = String((verdict && verdict.cause) || 'no_verdict');
      continue;
    }
    const learned = await _storeProvenIdentity(id, verdict, upsert, rowFor, origin);
    return { ok: true, code: String(verdict.code || 'ok'), learned };
  }
  return { ok: false, code, cause, learned: { lanTls: false, peer: false } };
}

module.exports = {
  VERDICT_TTL_MS,
  PROOF_RETRY,
  proofVerdictTtlMs,
  forgetFailedVerdicts,
  learnIdentityFromVerifiedOrigin,
  _resetForTests,
};
