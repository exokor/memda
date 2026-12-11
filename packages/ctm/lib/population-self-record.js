'use strict';

// The SELF record. A member is the AUTHOR of its own address facts (Tailscale): `selfRecord()`
// returns `{ instanceId, displayName, urls, lanTls?, peer?, rev }` built from the self-fact readers
// the roster already publishes, and `rev` is a member-LOCAL integer that is bumped only when the
// record's content digest (every field but `rev`) changes. The pair `{ rev, digest }` is persisted by
// the caller's `revStore` (the pool state file, lib/machine-pool.js), so a re-announce after a
// restart is not mistaken for news.
//
// WHY A DIGEST AND NOT THE CONTENT: the store only has to answer "is this the record you already
// persisted?", which one sha256 answers in O(1) with no schema of its own (a pool-wide
// `bumpRoster` cannot tell WHICH copy of one member is newer; that is exactly what per-member `rev`
// buys).
//
// LEAF module: node:crypto only, and it requires nothing from lib/ — lib/machine-pool.js (which owns
// the state file) and lib/api/machine-pool.js (which owns the self facts) both require it, so it must
// not reach back into either. Every fact is injected, so the record is testable with no data dir, no
// clock and no listener table.
//
// REV STORE CONTRACT: `revStore.get()` answers the persisted `{ rev, digest }` (or null/anything
// unrecognised, which reads as "never persisted"), and `revStore.set({ rev, digest })` persists it.
// A store may legitimately be absent (a harness, or a pool-less member): the record then stays at
// rev 1 for an unchanged digest, and nothing is thrown.

const crypto = require('node:crypto');

// The bounded member fields. They mirror lib/population-directory.js's wire bounds so a record this
// module mints is admitted unchanged by `normalizeMember`.
const MAX_DISPLAY_NAME = 80;
const MAX_MEMBER_KEY = 200;
const MAX_RELAY_ORIGINS = 8;
const MAX_URL_LENGTH = 1000;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const LAN_TLS_FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const MAX_LAN_TLS_URLS = 8;

/** Call an injected self-fact reader: a missing one, or one that throws, is "no value" — never fatal. */
function _valueOf(getter, fallback = null) {
  if (typeof getter !== 'function') return fallback;
  try {
    return getter();
  } catch {
    // expected: an unreadable self-fact getter is "no value", never an invented one — the same
    // disposition every self-fact reader in lib/api/machine-pool.js already takes.
    return fallback;
  }
}

/**
 * True for a url whose host is loopback or a `<name>.localhost` forward. A forward is transport,
 * not identity, so it never becomes a member's address. `selfUrls()` already excludes these; this is
 * the defensive second gate the record owns (a caller that injects its own url list cannot smuggle one
 * in). An unparseable entry is NOT known to be loopback and is kept, matching
 * db/parts/14-record-sync.js `_isLoopbackDialUrl`.
 */
function isLoopbackUrl(url) {
  const text = String(url == null ? '' : url).trim();
  if (!text) return true; // an empty entry is never an address
  let host = '';
  try {
    host = new URL(text).hostname.toLowerCase();
  } catch {
    host = ''; // expected: a non-URL is inspected textually below rather than thrown on
  }
  if (!host) {
    const withoutScheme = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    host = String(withoutScheme.split(/[/?#]/)[0] || '').toLowerCase().replace(/:\d+$/, '');
  }
  if (!host) return false;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (bare === 'localhost' || bare.endsWith('.localhost')) return true;
  if (bare === '::1' || bare === '0:0:0:0:0:0:0:1') return true;
  return /^127\./.test(bare);
}

/** The bounded, loopback-free, de-duplicated dial list a record publishes. */
function dialableUrls(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const url = entry.trim().replace(/\/+$/, '');
    if (!url || url.length > MAX_URL_LENGTH) continue;
    if (isLoopbackUrl(url)) continue;
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

/**
 * The LAN pin as it rides the record — or `null` when it is not a usable `{fingerprint, urls}`.
 * A valid `spki` (the leaf's 64-hex SPKI hash) rides beside the fingerprint and is part
 * of the record, so a changed `spki` is a changed record (the digest below covers it); a malformed
 * `spki` is DROPPED, never stored, and a legacy `{fingerprint, urls}` block is unchanged.
 */
function normalizeLanTls(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!source) return null;
  const fingerprint = String(source.fingerprint || '').trim();
  if (!LAN_TLS_FINGERPRINT_RE.test(fingerprint)) return null;
  const urls = [];
  for (const raw of Array.isArray(source.urls) ? source.urls : []) {
    const url = String(raw || '').trim();
    if (!/^https:\/\//i.test(url) || urls.includes(url)) continue;
    urls.push(url);
    if (urls.length >= MAX_LAN_TLS_URLS) break;
  }
  if (!urls.length) return null;
  const spki = String(source.spki || '').trim().toLowerCase();
  return LAN_TLS_FINGERPRINT_RE.test(spki) ? { fingerprint, spki, urls } : { fingerprint, urls };
}

/** A `relayVerified` self-probe stamp `{ok: boolean, at: number, code: string}`, or `null`. */
function normalizeRelayVerified(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!source) return null;
  const code = typeof source.code === 'string' ? source.code.trim() : '';
  if (typeof source.ok !== 'boolean' || !code || !Number.isFinite(source.at)) return null;
  return { ok: source.ok, at: source.at, code };
}

/**
 * The peer block a record may carry: `{ memberKey: string <= 200, relayOrigins: https origins <= 8 }`,
 * plus the self-probe stamp `relayVerified` (`{ok, at, code}`) when one is present — the SAME stamp the
 * instance manifest publishes beside it (the manifest and the roster self block must
 * agree), so it is kept here rather than dropped. A later change adds `relayForbidden: true`
 * under the SAME true-only rule — the machine's own self-report that relay software is forbidden on it
 * by policy — kept beside the stamp so the manifest and the roster cannot disagree about it either.
 * Anything else is DROPPED (a block with no usable key describes no peer lane), and the whole
 * block is omitted rather than emitted empty — the same rule `normalizeLanTlsBlock` follows.
 *
 * Also carries the member
 * encryption key pair `encKey`/`encKeySig`, both-or-nothing, so the record the roster projects keeps
 * the encKey the manifest published.
 */
function normalizePeerBlock(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!source) return null;
  const memberKey = String(source.memberKey || '').trim();
  if (!memberKey || memberKey.length > MAX_MEMBER_KEY) return null;
  const relayOrigins = [];
  for (const raw of Array.isArray(source.relayOrigins) ? source.relayOrigins : []) {
    if (relayOrigins.length >= MAX_RELAY_ORIGINS) break;
    const origin = typeof raw === 'string' ? raw.trim() : '';
    if (!origin || relayOrigins.includes(origin)) continue;
    let parsed = null;
    try {
      parsed = new URL(origin);
    } catch {
      continue; // expected: a non-URL origin names no reachable lane — it is dropped, never stored
    }
    if (parsed.protocol !== 'https:' || parsed.origin !== origin) continue;
    relayOrigins.push(origin);
  }
  const relayVerified = normalizeRelayVerified(source.relayVerified);
  const relayForbidden = source.relayForbidden === true;
  // The member ENCRYPTION key
  // pair rides the SAME additive, both-or-nothing rule — kept so the record the roster projects keeps
  // the encKey the manifest published, and dropped (never half-stored) otherwise.
  const encKey = typeof source.encKey === 'string' ? source.encKey.trim() : '';
  const encKeySig = typeof source.encKeySig === 'string' ? source.encKeySig.trim() : '';
  return {
    memberKey,
    relayOrigins,
    ...(encKey && encKeySig ? { encKey, encKeySig } : {}),
    ...(relayVerified ? { relayVerified } : {}),
    ...(relayForbidden ? { relayForbidden: true } : {}),
  };
}

/** The record revision as it may ride the wire: a safe integer >= 1, or 0 for "not stated". */
function normalizeRecordRev(value) {
  return Number.isSafeInteger(value) && value >= 1 ? value : 0;
}

/** A deterministic deep copy: object keys sorted, arrays in order, scalars unchanged. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

/**
 * sha256 hex over the canonical JSON of the record WITHOUT `rev`. Key order is imposed here, so
 * two callers that build the same facts in a different order read the same digest — otherwise every
 * construction would look like news and bump the revision.
 */
function recordDigest(record) {
  const rest = { ...(record && typeof record === 'object' && !Array.isArray(record) ? record : {}) };
  delete rest.rev;
  return crypto.createHash('sha256').update(JSON.stringify(canonical(rest)), 'utf8').digest('hex');
}

/** The `{ rev, digest }` pair a store may hold, normalized — an unreadable/garbled one reads as none. */
function normalizeRevEntry(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!source) return { rev: 0, digest: '' };
  const rev = Number.isSafeInteger(source.rev) && source.rev >= 0 ? source.rev : 0;
  const digest = typeof source.digest === 'string' && DIGEST_RE.test(source.digest) ? source.digest : '';
  return { rev, digest };
}

function _readRevEntry(store) {
  if (!store || typeof store.get !== 'function') return null;
  return normalizeRevEntry(_valueOf(() => store.get(), null));
}

function _writeRevEntry(store, entry) {
  if (!store || typeof store.set !== 'function') return;
  try {
    store.set(entry);
  } catch {
    // expected: a failed persist costs one extra revision after a restart at most — it must never
    // turn a record read into a thrown error.
  }
}

/**
 * Build this machine's own record. `deps` is injected, one reader per self fact:
 *   { instanceId(), displayName(), selfUrls(), lanTls(), peerBlock(), revStore: { get(), set(entry) } }
 * `rev` increments ONLY when the digest differs from the last persisted digest, and the new pair is
 * persisted immediately, so the same record reads the same revision across a restart.
 */
function selfRecord(deps = {}) {
  const instanceId = String(_valueOf(deps.instanceId, '') || '');
  const displayName = String(_valueOf(deps.displayName, '') || '').trim().slice(0, MAX_DISPLAY_NAME);
  const urls = dialableUrls(_valueOf(deps.selfUrls, []));
  const lanTls = normalizeLanTls(_valueOf(deps.lanTls, null));
  const peer = normalizePeerBlock(_valueOf(deps.peerBlock, null));
  const record = {
    instanceId,
    displayName,
    urls,
    ...(lanTls ? { lanTls } : {}),
    ...(peer ? { peer } : {}),
  };
  const digest = recordDigest(record);
  const stored = _readRevEntry(deps.revStore);
  if (stored && stored.digest === digest && stored.rev >= 1) return { ...record, rev: stored.rev };
  const rev = (stored && Number.isSafeInteger(stored.rev) && stored.rev >= 0 ? stored.rev : 0) + 1;
  _writeRevEntry(deps.revStore, { rev, digest });
  return { ...record, rev };
}

module.exports = {
  selfRecord,
  recordDigest,
  normalizePeerBlock,
  normalizeRelayVerified,
  normalizeRecordRev,
  normalizeRevEntry,
  isLoopbackUrl,
  dialableUrls,
  MAX_DISPLAY_NAME,
  MAX_MEMBER_KEY,
  MAX_RELAY_ORIGINS,
};
