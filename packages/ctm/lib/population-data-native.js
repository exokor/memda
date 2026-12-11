'use strict';

// The PURE half of the native population data producer — the fixed native routes, the strict
// identity rules, the role/target plan (one primary, at most ONE default standby, explicit offline
// extras), the WHOLE-page own-origin rules and the page/cursor arithmetic.
//
// WHAT THIS MODULE IS NOT. No IO, no timer, no clock, no fetch, no DB, no facade import, no global
// state. Every input arrives as an argument and every output is a fresh value, so the transport
// (lib/population-data-transport.js) and the producer singleton (lib/population-data.js) can be read
// and tested against this one contract.
//
// THE THREE IDENTITY RULES (never merged, never compared across namespaces):
//   * CTM machine ids are strict: 1..160 chars, NO whitespace at all (`^\S{1,160}$`). Trimming would
//     silently re-point a request at a different machine, so a padded/overlong id is refused.
//   * Memda brain ids are the ORIGINAL, UNPADDED 1..160 value: internal spaces are legal, surrounding
//     whitespace is not (the `parseMemoryHome` rule lib/replica-authority.js already owns).
//   * A CTM id and a brain id are NEVER compared to each other. The only bridge is the durable
//     (pool, domain, source CTM id) -> brain id binding (lib/population-origin-binding.js).

// The native (typed) routes this producer speaks. Fixed per domain — a URL never comes from a caller.
const NATIVE_ROUTES = Object.freeze({
  brain: Object.freeze({ vector: '/api/sync/brain/v2/vector', apply: '/api/sync/brain/v2/apply' }),
  conversation: Object.freeze({ vector: '/api/sync/conversation/v2/vector', apply: '/api/sync/conversation/v2/apply' }),
});

// This box's OWN Memda (loopback, CTM token) — the only LOCAL data surface.
const LOCAL_MEMDA_PATHS = Object.freeze({
  vector: '/api/memda/sync/v2/vector',
  changes: '/api/memda/sync/v2/changes',
  apply: '/api/memda/sync/v2/apply',
});

const DOMAINS = Object.freeze(['brain', 'conversation']);
const HISTORY_OFFLINE = 'offline';

// One own-origin page: at most 500 entries and about 1 MiB of ACTUAL encoded bytes. A single entry
// bigger than the budget runs ALONE (never split, never dropped) while it still fits the transport's
// own 8 MiB HTTP cap; the caller reports it rather than pretending the bound was held.
const MAX_PAGE_ENTRIES = 500;
const PAGE_BYTES = 1024 * 1024;
const MAX_PAGES = 20;

// The transport's HTTP-level bound: an oversized single entry is only dialable
// below this, never claimed to be below PAGE_BYTES.
const MAX_HTTP_BODY_BYTES = 8 * 1024 * 1024;

const CTM_ID_RE = /^\S{1,160}$/;

/** A CTM machine identity: strict, no whitespace at all, never trimmed. */
function isValidCtmId(value) {
  return typeof value === 'string' && CTM_ID_RE.test(value);
}

/** A Memda brain identity: ORIGINAL 1..160 chars, no surrounding whitespace, internal spaces legal. */
function isUsableBrainId(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 160 && value === value.trim();
}

function routesFor(domain) {
  return Object.prototype.hasOwnProperty.call(NATIVE_ROUTES, domain) ? NATIVE_ROUTES[domain] : null;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The role/target plan for ONE tick, from the runtime snapshot alone.
 *
 *   primary      — `self === roots[0]`: it maintains the ONE default replica target (roots[1], the
 *                  standby) when that standby is CURRENTLY admitted, and it never uploads an own
 *                  origin (its own rows ARE the origin).
 *   nonprimary   — anything else (a leaf, including the standby): it uploads its own origin ONCE to
 *                  the assignment's primary (`roots[0]`) — never to a sibling, never to itself.
 *   extras       — OPTIONAL offline recipients, and only from the caller's verified CACHED row
 *                  observation: an ADMITTED pool row whose hub/manifestHub role is configured true
 *                  and whose history mode is `offline`, excluding the roots themselves. An absent
 *                  cached role yields ZERO extras — never a fleet-wide fallback.
 *
 * A missing/invalid self, a missing primary or an unusable assignment is a NAMED refusal; this
 * function never elects, never promotes and never guesses a target.
 */
function planTargets({ snapshot, rowFor, isAdmitted } = {}) {
  if (!isPlainObject(snapshot) || snapshot.configured !== true) {
    return { ok: false, code: 'population_setup_required' };
  }
  const roots = Array.isArray(snapshot.roots) ? snapshot.roots : [];
  const self = snapshot.self;
  if (!isValidCtmId(self) || roots.length < 1 || !roots.every(isValidCtmId)) {
    return { ok: false, code: 'population_setup_required' };
  }
  const primary = roots[0];
  const standby = roots.length > 1 ? roots[1] : null;
  const admitted = typeof isAdmitted === 'function' ? isAdmitted : () => false;
  const extras = [];
  if (typeof rowFor === 'function') {
    for (const peerId of Array.isArray(snapshot.admittedPeerIds) ? snapshot.admittedPeerIds : []) {
      if (peerId === primary || peerId === standby) continue;
      const row = rowFor(peerId);
      if (!isOfflineExtraRow(row, peerId)) continue;
      if (admitted(peerId) !== true) continue; // re-checked LIVE here; the caller re-checks again at dispatch
      extras.push(peerId);
    }
  }
  const isPrimary = self === primary;
  return {
    ok: true,
    role: isPrimary ? 'primary' : 'nonprimary',
    self,
    primary,
    standby,
    // The ONE constant full-feed target: only the primary feeds the standby, and only while the
    // standby is currently admitted.
    defaultReplicaTargets: isPrimary && standby && admitted(standby) === true ? [standby] : [],
    extraOfflineReplicas: isPrimary ? extras : [],
  };
}

/**
 * The CACHED hub block of a machine row, in the ONE canonical shape the manifest writer publishes
 * (`lib/machine-manifest-blocks.js#manifestHubBlock`, read as `row.hub` with `row.manifestHub` as its
 * alias — exactly how server/init/13.js reads it): `{configured, enabled, revision, state,
 * historyMode, capabilities, coordinatorIds}`.
 *
 * There is NO raw-boolean shortcut: `hub: true` on a row would INVENT the subject's consent,
 * and `configured !== false` would treat an undefined flag as a yes. Only a canonical OBJECT counts.
 */
function cachedHubBlock(row) {
  for (const key of ['hub', 'manifestHub']) {
    const raw = row[key];
    if (raw === undefined || raw === null) continue;
    return isPlainObject(raw) ? raw : null; // a present-but-malformed block is NOT a permissive yes
  }
  return null;
}

/**
 * An OFFLINE extra recipient: an ADMITTED, ENABLED, registered row whose cached hub block EXPLICITLY
 * says `configured === true` and whose history mode is exactly `offline`.
 *
 * `enabled` on the hub block is deliberately NOT required: the data choice is independent of the hub
 * ROLE (a box may be explicitly offline without serving as a hub). `existing` is a legacy row value
 * and `on-demand` is the default: neither is an offline extra. No cached block, or a malformed one,
 * yields NO extra — never a fleet-wide fallback and never a scope widening.
 */
function isOfflineExtraRow(row, peerId) {
  if (!isPlainObject(row)) return false;
  if (row.instanceId !== peerId) return false;
  if (row.enabled !== true) return false; // the REGISTRATION row must be enabled
  const block = cachedHubBlock(row);
  if (!block) return false;
  if (block.configured !== true) return false;
  return block.historyMode === HISTORY_OFFLINE;
}

// The largest version vector this protocol will read from a peer. It mirrors the runtime's admission
// bound: a vector with more origins than the fleet can admit is not a near match, it is a refusal.
const MAX_VECTOR_KEYS = 1024;

/**
 * Inspect a FULL (replica) acknowledgement vector: a plain object, at most MAX_VECTOR_KEYS
 * origins, every origin a usable id for the domain, every sequence a non-negative safe integer — and
 * every entry the caller just SENT covered at or above its own sequence. A malformed, oversized,
 * foreign-key or lagging vector is refused, so a dropped ACK can never be read as progress.
 */
function inspectFullAck({ ackVector, sentEntries, domain } = {}) {
  if (!isPlainObject(ackVector)) return { ok: false, code: 'population_response_invalid' };
  const keys = Object.keys(ackVector);
  if (keys.length > MAX_VECTOR_KEYS) return { ok: false, code: 'population_response_invalid' };
  for (const key of keys) {
    const usable = domain === 'conversation' ? isValidCtmId(key) : isUsableBrainId(key);
    if (!usable) return { ok: false, code: 'population_response_invalid' };
    const seq = ackVector[key];
    if (!Number.isSafeInteger(seq) || seq < 0) return { ok: false, code: 'population_response_invalid' };
  }
  const entries = Array.isArray(sentEntries) ? sentEntries : [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) return { ok: false, code: 'population_response_invalid' };
    const origin = typeof entry.origin === 'string' ? entry.origin : '';
    if (!origin) return { ok: false, code: 'population_response_invalid' };
    const seq = Number.isSafeInteger(entry.originSeq) ? entry.originSeq : entry.seq;
    if (!Number.isSafeInteger(seq) || seq < 0) continue; // a native apply step owns the entry's own shape
    const acked = ackVector[origin];
    if (!Number.isSafeInteger(acked) || acked < seq) return { ok: false, code: 'population_response_invalid', reason: 'ack_lagging' };
  }
  return { ok: true, keys: keys.length };
}

/**
 * The own-origin ACK coverage check: the page's ORIGIN key must acknowledge at least the highest
 * sequence this page sent. A lagging ACK may still move the cursor (progress without loss), but it can
 * never be reported as `caughtUp`.
 */
function ownAckCoversPage({ ackVector, ownOriginId, sentEntries } = {}) {
  if (!isPlainObject(ackVector)) return false;
  const acked = ackVector[ownOriginId];
  if (!Number.isSafeInteger(acked) || acked < 0) return false;
  let top = 0;
  for (const entry of Array.isArray(sentEntries) ? sentEntries : []) {
    if (!isPlainObject(entry)) continue;
    const seq = Number.isSafeInteger(entry.seq) ? entry.seq : entry.originSeq;
    if (Number.isSafeInteger(seq)) top = Math.max(top, seq);
  }
  return acked >= top;
}

/**
 * The whole-page own-origin guard: EVERY entry must belong to this box's own origin, on its ORIGINAL
 * `origin` value. There is no filter-and-ACK: a page with one foreign entry is refused as a whole, so
 * no cursor can advance past an entry this box does not own.
 */
function inspectOwnOriginPage(entries, ownOriginId) {
  if (!Array.isArray(entries)) return { ok: false, code: 'population_batch_invalid' };
  if (!isUsableBrainId(ownOriginId)) return { ok: false, code: 'population_origin_mismatch' };
  for (const entry of entries) {
    if (!isPlainObject(entry) || entry.origin !== ownOriginId) {
      return { ok: false, code: 'population_origin_mismatch' };
    }
  }
  return { ok: true, count: entries.length };
}

/**
 * Split entries into pages of at most MAX_PAGE_ENTRIES and about PAGE_BYTES of ACTUAL encoded bytes.
 * `encode(body)` must return the EXACT JSON string the transport will send; every finished page is
 * encoded and measured ONCE (`finishPage`), so the reported `bytes` is always exact.
 *
 * The sizing decision is LINEAR in the entry count (the main-thread freeze fix). The old body called
 * `encode` twice per entry on the whole page built so far — O(n^2), re-stringifying ~1 MB pages 12-24
 * times a minute. Here each entry's own JSON is serialized ONCE and the envelope is measured ONCE per
 * call, so `encode` runs at most `pages + 2` times. For a JSON array the byte length of the body with
 * `k` entries is `base + sum(entryBytes) + (k - 1)` (k >= 1): `JSON.stringify` joins array elements
 * with `,` and serializes each element exactly as it stands alone, so the only byte difference from
 * the empty page is the entries' own bytes plus the commas. `base = bytes(encode([]))`.
 *
 * A single entry whose own page exceeds PAGE_BYTES is admitted ALONE when it still fits
 * MAX_HTTP_BODY_BYTES (`oversized` is reported), and is a NAMED refusal above that — never a silent
 * truncation. An entry `JSON.stringify` cannot serialize to a string (a BigInt, a throwing getter) is
 * the same `population_batch_invalid` refusal the old per-page encoder produced.
 */
function planPages({ entries, encode, maxBytes = PAGE_BYTES, maxEntries = MAX_PAGE_ENTRIES, maxPages = MAX_PAGES } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  // An empty list never touches `encode` (the old body never did either): base + 0 decisions, no pages.
  if (!list.length) return { ok: true, pages: [], more: false, oversized: 0, encodedBytes: 0 };

  const base = envelopeBytes(encode);
  if (base === null) return { ok: false, code: 'population_batch_invalid' };

  const pages = [];
  let current = [];
  let currentBytes = 0; // sum of the own encoded byte lengths of the entries in `current`
  let oversized = 0;
  let refused = null;
  for (const entry of list) {
    const size = entryBytes(entry);
    if (size === null) return { ok: false, code: 'population_batch_invalid' };
    // The bytes the transport WOULD send for `[...current, entry]` (k = current.length + 1 entries).
    const overEntries = current.length + 1 > maxEntries;
    const overBytes = current.length ? base + currentBytes + size + current.length > maxBytes : false;
    if (current.length && (overEntries || overBytes)) {
      pages.push(finishPage(current, encode));
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += size;
    const alone = base + currentBytes + (current.length - 1);
    if (alone > maxBytes) {
      if (alone > MAX_HTTP_BODY_BYTES) { refused = 'population_batch_too_large'; break; }
      pages.push(finishPage(current, encode));
      oversized += 1;
      current = [];
      currentBytes = 0;
    }
  }
  if (refused) return { ok: false, code: refused, pages, oversized };
  if (current.length) pages.push(finishPage(current, encode));
  const more = pages.length > maxPages;
  return {
    ok: true,
    pages: pages.slice(0, maxPages),
    more,
    oversized,
    // Exact, not predicted: each `page.bytes` is the real `Buffer.byteLength(encode(entries))`.
    encodedBytes: pages.reduce((sum, page) => sum + page.bytes, 0),
  };
}

/** The exact byte length `encode` produces for the empty page, or null when it does not return a string. */
function envelopeBytes(encode) {
  try {
    const encoded = encode([]);
    return typeof encoded === 'string' ? Buffer.byteLength(encoded, 'utf8') : null;
  } catch {
    return null;
  }
}

/** One entry's own encoded byte length, or null when `JSON.stringify` throws or yields a non-string. */
function entryBytes(entry) {
  try {
    const json = JSON.stringify(entry);
    return typeof json === 'string' ? Buffer.byteLength(json, 'utf8') : null;
  } catch {
    return null;
  }
}

function finishPage(entries, encode) {
  const encoded = encode(entries);
  return Object.freeze({ entries, encoded, bytes: Buffer.byteLength(encoded, 'utf8'), count: entries.length });
}

/**
 * The own-origin upload body: the ORIGINAL assignment digest, the scope header value, the sender is
 * THIS box's own CTM id and the response selector is the same own id, so the primary's ACK is a
 * constant-size statement about this one origin — never a full vector handed back to a leaf.
 */
function ownUploadBody({ originInstanceId, entries, assignmentDigest }) {
  return {
    v: 1,
    assignmentDigest,
    sourceInstanceId: originInstanceId,
    responseOriginInstanceId: originInstanceId,
    entries,
  };
}

/** The primary's full-feed body: `sourceInstanceId` is the PRIMARY's native brain id; entries keep
 * their ORIGINAL origins, and `populationMore` is this producer's own seed/paging/truncation fact —
 * never the response-origin selector. */
function replicaBody({ sourceInstanceId, entries, populationMore }) {
  return {
    v: 1,
    sourceInstanceId,
    entries,
    populationMore: populationMore === true,
  };
}

/**
 * The ACK fence: a leaf may only use an ACK vector whose keys are a SUBSET of its own origin key. A
 * full vector (or any foreign key) is a NAMED refusal, so a primary can never push fleet-wide state
 * back onto a leaf through its own acknowledgement.
 */
function inspectOwnAckVector({ ackVector, ownOriginId }) {
  if (!isPlainObject(ackVector)) return { ok: false, code: 'population_response_invalid' };
  const keys = Object.keys(ackVector);
  if (keys.length > 1) return { ok: false, code: 'population_response_invalid' };
  if (keys.length === 1 && keys[0] !== ownOriginId) return { ok: false, code: 'population_response_invalid' };
  const seq = keys.length ? ackVector[ownOriginId] : 0;
  if (!Number.isSafeInteger(seq) || seq < 0) return { ok: false, code: 'population_response_invalid' };
  return { ok: true, seq, advanced: keys.length === 1 };
}

/**
 * A membership observation must be EMPTY, or name the box this exchange is anchored to. Anything else
 * is `migrationrequired`: an existing foreign home is never erased by a self-claim, and this producer
 * never re-homes a row it did not verify.
 */
function inspectMembership({ membership, expectedHomeId } = {}) {
  if (membership === undefined || membership === null) return { ok: true, home: null };
  if (!isPlainObject(membership)) return { ok: false, code: 'population_membership_invalid' };
  const home = membership.homeInstanceId;
  if (home === undefined || home === null || home === '') return { ok: true, home: null };
  if (!isUsableBrainId(home)) return { ok: false, code: 'population_membership_invalid' };
  if (home !== expectedHomeId) return { ok: false, code: 'memory_home_migration_required' };
  return { ok: true, home };
}

/** The next cursor is the OWN key of the ACK vector alone — never a merged or filtered vector. */
function advanceCursor({ cursor, ownOriginId, ackVector }) {
  const inspected = inspectOwnAckVector({ ackVector, ownOriginId });
  if (!inspected.ok) return { ok: false, code: inspected.code };
  const next = { ...(isPlainObject(cursor) ? cursor : {}) };
  if (inspected.advanced) next[ownOriginId] = inspected.seq;
  return { ok: true, cursor: next, seq: inspected.seq, advanced: inspected.advanced };
}

module.exports = {
  NATIVE_ROUTES,
  LOCAL_MEMDA_PATHS,
  DOMAINS,
  MAX_PAGE_ENTRIES,
  PAGE_BYTES,
  MAX_PAGES,
  MAX_HTTP_BODY_BYTES,
  isValidCtmId,
  isUsableBrainId,
  isPlainObject,
  routesFor,
  planTargets,
  isOfflineExtraRow,
  MAX_VECTOR_KEYS,
  inspectFullAck,
  ownAckCoversPage,
  inspectOwnOriginPage,
  planPages,
  ownUploadBody,
  replicaBody,
  inspectOwnAckVector,
  inspectMembership,
  advanceCursor,
};
