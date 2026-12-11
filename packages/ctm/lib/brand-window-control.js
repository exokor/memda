'use strict';

// The
// BRAND-WINDOW CONTROL PLANE. Not pure — it persists one record and reads the clock — and it is
// deliberately NOT `lib/brand-window.js`: that sibling is option B's PURE translator (no production
// caller, no clock, no store). This module never translates a value and never touches a data row.
//
// WHAT A WINDOW IS. A bounded, opt-in, per-machine period during which this node accepts a NAMED
// peer brand set in addition to its own (the caller passes the set to `packages/shared/storage-brand.js
// #acceptedStorageBrands`; nothing here compares brands itself). The window does NOT translate
// anything on the wire and closing it does NOT clean the residue: the record is
// cleared, the rows a mixed period wrote are left exactly as they are.
//
// LANDS INERT (the program rule for this whole chain).
//
//   * The capability flag is read per call through the sanctioned parser, `lib/env-flags.js` ->
//     `tools/lib-env-flags-core.js`, and its default is OFF: with the flag unset the answer is always
//     `open: false` and `acceptedBrandsFor(mine)` is exactly `[mine]` -- in every state, even with a
//     record present. Not a plist, not a `.env` file, never a build-time value.
//   * NOTHING IN THIS CHANGE CALLS THIS MODULE. It is a reviewed, tested control plane with no
//     production caller; wiring it to the sync routes is a later package. Landing inert is the point.
//
// THE RECORD -- one row, no new file, no second settings mechanism. It lives in the node's own
// settings store (`settings`, key `brand_window`), the SAME store `packages/shared/storage-brand.js
// #resolveStorageBrand` reads for `settings.storage_brand`, reached through the sanctioned
// owner-mutation boundary `packages/ctm/db-owner-client.js` (`getSetting` / `setSetting`,
// re-exported by `db.js` from `db/parts/08-migrate-to-2.js` and `db/parts/14-record-sync.js`).
// Shape, schema 1: { schema, node, peers: string[], opener, openedAt, expiresAt, acceptedBrands }.
// NOTE for whoever wires this: `settings` is the generic settings store, whose writes are sync
// outbox producers on a sync-configured node, and `brand_window` is NOT in the local-intent fence
// (`lib/notify-prefs-pool.js#isLocalIntentSettingKey`). Unreachable today (no caller, and opening is
// refused -- see below); make it node-local before wiring, in its own commit.
//
// REFUSALS ARE NAMED AND CLOSED, and the plane FAILS CLOSED. `openBrandWindow` refuses unless every
// Precondition holds. Five of the nine codes are read from real state here
// (`window_disabled`, `ttl_invalid`, `brand_not_in_family`, `migrator_running`, `already_open`), and
// v46 gave THREE of the remaining four a LOCAL SOURCE in this tree, read through
// `lib/brand-window-evidence.js`: the stage-1 scratch proof receipt (`proof_not_green`), the
// cross-build harness receipt (`harness_not_green`), and `lib/memory-join.js#anyJoinInFlight`
// (`join_in_flight`). A refusal of one of those is now a MEASUREMENT of a local artefact, and its
// reason names the file (or the reader) that measured it.
//
// ONE RESIDUAL REMAINS, NAMED RATHER THAN FAKED: `peer_not_live`. Peer liveness needs the wire (a
// peer's published Memda /healthz `schema.version`, the value the readiness module dials for), and
// this module never dials, so the fact stays CALLER-SUPPLIED (`deps.peerMigrationLevel`, `local:
// null`). The census found no local, non-dialing source of a peer's migration level in this
// tree: the instance manifest publishes `build.{sha,version,release}` only
// (`lib/machine-manifest-blocks.js:51-59`, cached by `lib/machine-manifest-cache.js:141-144`) -- a
// build version, not a brain migration -- the machine registry has no such column
// (`db/parts/06-current-hosted.js:31-44`), and neither the hub-bridge `machine.state` op
// (`lib/hub-bridge-state-op.js:214-228`), nor the `/api/machines` self-hub row
// (`lib/api/machines/parts/01-self-hub.js:745-752`), nor the fleet read (`lib/fleet-hub.js:263-284`)
// publishes one -- the same four surfaces `lib/brand-window-readiness.js:30-41` recorded. An
// UNSUPPLIED source is a refusal marked `unverifiable: true` in `detail`, naming what would make it
// real -- never a faked green reading, never a silent skip. Wiring it would need a locally persisted
// peer-migration record (e.g. a manifest/cached build-block field), which does not exist today.
//
// EVERY PRECONDITION TAKES AN INJECTED SOURCE, AND A CALLER-SUPPLIED ONE ALWAYS WINS.
// `openBrandWindow(request, deps)` takes an optional second argument; every field of `deps` is
// optional, and an ABSENT field means "use the build's own source for this fact":
//   * `deps.peerMigrationLevel(peer)` -> `{ ok, level }`   satisfies `peer_not_live`
//   * `deps.joinInFlight()`           -> `boolean`         satisfies `join_in_flight` when it is `false`
//   * `deps.harnessReceipt()`         -> `{ ok } | null`   satisfies `harness_not_green` when `ok === true`
//   * `deps.proofReceipt()`           -> `{ ok } | null`   satisfies `proof_not_green` when `ok === true`
// The three receipt/join fields default to `lib/brand-window-evidence.js`, this tree's own local
// readers (see that module's header). `peerMigrationLevel` has NO default -- this module never dials
// -- so with no `deps` at all the three local codes are MEASURED (and refuse for real when the local
// artefact is not green) while `peer_not_live` stays the one unverifiable residual.
// A SUPPLIED seam is the caller asserting the fact has a source, so it must yield a verdict: anything
// short of a green one -- `false`, `null`, a malformed value, a thrown error, or a Promise this
// synchronous entry point cannot read -- is a REAL refusal, reported WITHOUT `unverifiable`. Nothing
// is ever assumed green, so a green local artefact never opens a window on its own: opening needs a
// caller-supplied peer verdict as well as the local receipts.
//
// NO TIMER, NO LADDER, NO DIAL -- AND THE SEAM IS WHAT KEEPS THAT TRUE. Peer liveness is the one fact
// that needs the wire, and this tree has exactly ONE dial for it:
// `lib/brand-window-readiness.js#defaultPeerMigrationLevel` (that module's single seam, resolved in
// its `resolveSeams`). THIS MODULE NEVER CALLS IT and requires no HTTP client: the caller injects the
// dialer. The migration every peer must report is IMPORTED from that module (`REQUIRED_PEER_MIGRATION`)
// rather than restated here, so the two rules cannot drift apart. The three LOCAL defaults wired in
// read a file under `<repo>/.memda/receipts/` and an in-process counter
// (`lib/brand-window-evidence.js`) -- no socket, no probe, no timer. A refusal parks the attempt
// (`detail.retryable === false`); it
// starts no retry ladder and no timer, requires no HTTP client, and dials nothing. Closing is
// immediate, idempotent and one-sided.
//
// Expiry is evaluated ON READ, so an expired window stops accepting with no restart.

const { boolFlag } = require('./env-flags');
const { STORAGE_BRAND, normalizeStorageBrand, acceptedStorageBrands } = require('@memda/shared/storage-brand');
const { familySpellings } = require('@memda/shared/brand-family');

/** The settings row this module owns. One row; never a file, never a second store. */
const BRAND_WINDOW_SETTING = 'brand_window';
/** The record's schema version. A record with any other value is MALFORMED -> closed. */
const BRAND_WINDOW_SCHEMA = 1;

// Bounds on the TTL. A window is bounded by construction, so 0/negative/NaN/garbage and
// "until the heat death of the universe" are both refused, with the same named code.
const MIN_TTL_MS = 1000;
const MAX_TTL_MS = 6 * 60 * 60 * 1000;

/** The capability opt-in. Read PER CALL (opening or closing needs no restart) through the sanctioned
 *  parser, positional default false: ON only for a truthy token. Exported so a test can pin
 *  default-OFF behaviourally as well as by reading this file. */
const BRAND_WINDOW_ENABLED = () => boolFlag('CTM_BRAND_WINDOW', false);

/** The closed refusal set, in the canonical order. A code outside this list is a
 *  bug, not a new state. */
const REFUSAL_CODES = Object.freeze([
  'window_disabled',
  'proof_not_green',
  'harness_not_green',
  'peer_not_live',
  'migrator_running',
  'join_in_flight',
  'brand_not_in_family',
  'ttl_invalid',
  'already_open',
]);

/** The four preconditions that are not a read of this node's own window state, each with the
 *  `deps` field carrying an injected source for it, that field's `local` default reader in
 *  `lib/brand-window-evidence.js` (v46; `null` = there is no local source, so the fact is
 *  caller-supplied only), and the `needs` text printed when even the local reader is unavailable.
 *
 *  They are evaluated LAST, and the rule is: a SUPPLIED seam is the caller's assertion and refuses
 *  only on a real verdict; an ABSENT seam falls back to the module's own local reader, whose verdict
 *  is a MEASUREMENT (also a real refusal when it is not green); only when there is no reader either
 *  (`local: null`, or a reader module that will not load) is the code marked `unverifiable: true`, so
 *  no caller can read a green proof into a refusal that merely could not check. See
 *  `evaluateInjectedPreconditions`. */
const UNVERIFIABLE_PRECONDITIONS = Object.freeze([
  Object.freeze({
    code: 'proof_not_green',
    seam: 'proofReceipt',
    local: 'proofReceipt',
    needs: 'the stage-1 scratch proof receipt at .memda/receipts/brand-window-stage1-proof.json, green and produced by bin/brand-window-stage1-proof.js',
  }),
  Object.freeze({
    code: 'harness_not_green',
    seam: 'harnessReceipt',
    local: 'harnessReceipt',
    needs: 'the cross-build harness receipt at .memda/receipts/fleet-cross-build.json, green and produced by the parity fleet cross-build run',
  }),
  Object.freeze({
    code: 'peer_not_live',
    seam: 'peerMigrationLevel',
    local: null,
    needs: 'a peer liveness probe result supplied by the caller -- this module never dials and no local record of a peer\'s brain migration level exists in this tree, so it cannot establish that a named peer is up',
  }),
  Object.freeze({
    code: 'join_in_flight',
    seam: 'joinInFlight',
    local: 'joinInFlight',
    needs: 'lib/memory-join.js#anyJoinInFlight() -- the global join-in-flight reader',
  }),
]);

const UNVERIFIABLE_CODES = Object.freeze(UNVERIFIABLE_PRECONDITIONS.map((pre) => pre.code));

// --- store -----------------------------------------------------------------------------------------

/** This node's settings store, through the owner-mutation boundary. Resolved lazily: requiring
 *  db.js at module load would drag the whole database into every process that merely asks what
 *  brands this node accepts. */
function settingsStore() {
  return require('../db-owner-client');
}

/** The recorded window, or null when there is none. An unreadable store is reported, never thrown:
 *  this is on a request path (`resolveBrandWindow` must never throw). */
function readWindowRecord() {
  try {
    return { ok: true, record: settingsStore().getSetting(BRAND_WINDOW_SETTING, null) };
  } catch (error) {
    return { ok: false, reason: 'unreadable_store', detail: String((error && error.message) || error || '') };
  }
}

/** Write the record (one row, upserted in place). The write is deliberately NOT swallowed: a store
 *  that cannot record an open window must not look like a successful open. */
function writeWindowRecord(record) {
  settingsStore().setSetting(BRAND_WINDOW_SETTING, record);
}

/** Clear the record in place: the row keeps its identity (`null` value), so a close is a value change
 *  and never a deletion, a count change or a cleanup. */
function clearWindowRecord() {
  settingsStore().setSetting(BRAND_WINDOW_SETTING, null);
}

/** This node's identity, for the record's `node` field (audit only). `lib/instance-manifest.js` is
 *  the repo's own notion of "this node"; it falls back to host+port and never throws. */
function localNodeId() {
  try {
    return String(require('./instance-manifest').resolveInstanceId({}) || '');
  } catch (error) {
    return ''; // expected: a bare harness without the manifest module audits an empty node id rather than failing the open
  }
}

// --- preconditions ---------------------------------------------------------------------------------

/** A TTL is valid when it is a whole number of milliseconds inside the bounded window. */
function ttlValid(ttlMs) {
  return typeof ttlMs === 'number' && Number.isInteger(ttlMs) && ttlMs >= MIN_TTL_MS && ttlMs <= MAX_TTL_MS;
}

/** The brands this node's family spells, DERIVED from the brand reader (never a second literal):
 *  in this tree `familySpellings('memda')` is ['memda','memda']. The exact accepted set is
 *  still open, so the module asks the family reader rather than restating its answer. */
function familyBrands() {
  return familySpellings(STORAGE_BRAND);
}

/** Validate the caller's peer set BEFORE anything reaches `acceptedStorageBrands`, which throws on a
 *  wildcard: a `'*'` peer is a refusal with a named code here, never an exception from the seam.
 *  An entry that is not a valid brand literal, or is outside this build's family, is
 *  refused the same way. */
function normalisePeerBrands(peers) {
  if (!Array.isArray(peers) || peers.length === 0) {
    return { ok: false, detail: 'peers must be a non-empty array of brand literals' };
  }
  const family = familyBrands();
  const brands = [];
  for (const entry of peers) {
    const brand = normalizeStorageBrand(entry);
    if (!brand) return { ok: false, detail: `'${String(entry)}' is not a brand literal` };
    if (!family.includes(brand)) {
      return { ok: false, detail: `'${brand}' is outside this build's family ${JSON.stringify(family)} -- name a peer brand that this build can spell in either family` };
    }
    if (!brands.includes(brand)) brands.push(brand);
  }
  return { ok: true, brands };
}

/** True while a storage migration is running on THIS node -- the "do not run the
 *  migrator inside a window". `lib/storage-migration.js#readActiveMigration` is sync, never throws,
 *  and answers from the lock/journal the supervisor already writes; an unreadable signal refuses. */
function migrationInFlight() {
  try {
    return require('./storage-migration').readActiveMigration().active === true;
  } catch (error) {
    return true; // expected: no readable migration signal -> treat the node as busy rather than open a window through it
  }
}

// --- the record ------------------------------------------------------------------------------------

/** A well-formed record, or null. Malformed means CLOSED (never a throw, never a best-effort read):
 *  a record this module cannot read back exactly as it wrote it is not a window. */
function parseWindowRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schema !== BRAND_WINDOW_SCHEMA) return null;
  const openedAt = isoOrNull(raw.openedAt);
  const expiresAt = isoOrNull(raw.expiresAt);
  if (!openedAt || !expiresAt) return null;
  const peers = brandArray(raw.peers);
  const accepted = brandArray(raw.acceptedBrands);
  if (!peers.length || !accepted.length) return null;
  return {
    node: typeof raw.node === 'string' && raw.node ? raw.node : null,
    opener: typeof raw.opener === 'string' && raw.opener ? raw.opener : null,
    openedAt,
    expiresAt,
    peers,
    acceptedBrands: accepted,
  };
}

function isoOrNull(value) {
  if (typeof value !== 'string' || !value) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

/** Brand literals only, de-duplicated, and a wildcard is DROPPED rather than kept: a stored `'*'`
 *  would make `acceptedStorageBrands` throw on a request path, and a wildcard is never accepted.
 *  A record carrying one is read as if that entry were absent. */
function brandArray(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim() === '*') continue;
    const brand = normalizeStorageBrand(entry);
    if (brand && !out.includes(brand)) out.push(brand);
  }
  return out;
}

/** A closed answer with its named reason. The returned arrays are new per call, so no caller can
 *  mutate a shared view into the module. */
function closedWindow(reason, extra = {}) {
  return {
    open: false,
    node: extra.node || null,
    peers: extra.peers ? extra.peers.slice() : [],
    opener: extra.opener || null,
    openedAt: extra.openedAt || null,
    expiresAt: extra.expiresAt || null,
    acceptedBrands: [],
    reason,
  };
}

// --- the injected preconditions --------------------------------------------------------------------

/** The brain migration every peer must report, read from the readiness module rather than restated
 *  here (that module owns the rule: MEMDA's brain DB, not CTM's ladder). Required LAZILY for the
 *  same reason `settingsStore()` is: a caller that only reads a window should not load that module's
 *  wire machinery to do it, and this module never calls its dialer either way. Only the constant is
 *  imported; the dialer arrives as `deps.peerMigrationLevel`. */
function requiredPeerMigration() {
  return require('./brand-window-readiness').REQUIRED_PEER_MIGRATION;
}

/** A seam is SUPPLIED when it is neither `undefined` nor `null`. Supplying one is the caller's
 *  assertion that the fact has a source, so a supplied seam must yield a verdict; `null`/absent
 *  means "no source in this build", which is the unverifiable refusal. */
function asSeam(value) {
  return value === undefined || value === null ? null : value;
}

/** A one-line reason from whatever a seam threw or reported. */
function seamText(value) {
  return String((value && value.message) || value || 'no reason given');
}

/** A short rendering of an arbitrary seam value for a refusal message. NEVER throws: a BigInt, a
 *  symbol, a function or a circular object is described rather than serialised. */
function describeValue(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'bigint') return `${value}n`;
  if (type === 'symbol' || type === 'function') return String(value);
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch (error) {
    return Object.prototype.toString.call(value); // expected: a circular seam value is described in the refusal, never thrown out of it
  }
}

/** Call an injected seam ONCE, synchronously and defensively.
 *  A throw is a FAILED source: reported, never propagated out of `openBrandWindow`.
 *  A thenable is what an `async` seam returns, and it carries no verdict this synchronous rule can
 *  read -- it is a failed source too, and its rejection is swallowed so nothing escapes as an
 *  unhandled rejection. Both directions refuse; neither can be mistaken for a green read. */
function callSeam(seam) {
  if (typeof seam !== 'function') return { ok: false, reason: `the seam is not a function (got ${typeof seam})` };
  let value;
  try {
    value = seam();
    if (value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function') {
      value.then(undefined, () => { /* expected: an async seam's rejection is already a failed source here; swallowing it only stops an unhandled rejection */ });
      return { ok: false, reason: 'the seam returned a Promise, which this synchronous rule cannot read (supply a synchronous seam)' };
    }
  } catch (error) {
    return { ok: false, reason: `the seam threw: ${seamText(error)}` };
  }
  return { ok: true, value };
}

/** Why a receipt-shaped seam value is not green: the value's own `reason` when it carries one (the
 *  local readers always do -- the file is named there), else what it actually was. NEVER throws, so a
 *  hostile or circular receipt value can only ever produce a refusal message. */
function receiptDetail(receipt) {
  if (receipt === null || receipt === undefined) return 'no receipt was produced';
  if (typeof receipt === 'object' && typeof receipt.reason === 'string' && receipt.reason) return receipt.reason;
  return `it reported ${describeValue(receipt)}`;
}

/** Every peer named by the request must resolve LIVE and at or above the required brain migration,
 *  one seam call per peer, in request order. A request that names no peer establishes nothing:
 *  liveness over an empty set is vacuous, and a window with no peer is not a window, so it refuses.
 *  The seam's result is read as `{ ok, level }`; the readiness dialer's own field name (`version`,
 *  see `lib/brand-window-readiness.js#defaultPeerMigrationLevel`) is accepted for the same fact, so
 *  a caller can hand this module that dialer directly. */
function peerLivenessVerdict(seam, peers) {
  if (typeof seam !== 'function') return { ok: false, reason: `the peer-liveness seam is not a function (got ${typeof seam})` };
  if (!Array.isArray(peers) || peers.length === 0) {
    return { ok: false, reason: 'the request names no peer, so no peer liveness can be established' };
  }
  const required = requiredPeerMigration();
  for (const peer of peers) {
    const label = typeof peer === 'string' ? peer : describeValue(peer);
    const read = callSeam(() => seam(peer));
    if (!read.ok) return { ok: false, reason: `peer '${label}' could not be read: ${read.reason}` };
    const level = read.value;
    if (!level || typeof level !== 'object' || level.ok !== true) {
      return { ok: false, reason: `peer '${label}' is not live (${seamText((level && level.reason) || 'the source reported no liveness')})` };
    }
    const migration = level.level === undefined ? level.version : level.level;
    if (!Number.isInteger(migration)) {
      return { ok: false, reason: `peer '${label}' published no integer migration level (got ${describeValue(migration)})` };
    }
    if (migration < required) {
      return { ok: false, reason: `peer '${label}' reports brain migration ${migration}; every peer must report ${required}` };
    }
  }
  return { ok: true };
}

/** The LOCAL default source for one precondition: the reader `lib/brand-window-evidence.js` exports
 *  under the precondition's `local` field, or `null` when this tree owns no local source for that
 *  fact, or the assembler cannot be loaded. `null` is what keeps the code a NAMED, `unverifiable`
 *  refusal, so a broken or absent assembler degrades to the earlier behaviour instead of throwing
 *  out of the synchronous open path. */
function localSeam(pre) {
  if (typeof pre.local !== 'string' || !pre.local) return null;
  let evidence;
  try {
    evidence = require('./brand-window-evidence');
  } catch (error) {
    return null; // expected: an unloadable local-evidence assembler leaves its code a named refusal rather than throwing out of openBrandWindow
  }
  if (!evidence || typeof evidence[pre.local] !== 'function') return null;
  const reader = evidence[pre.local];
  return () => reader();
}

/** The four injected preconditions, evaluated LAST and in the canonical order, after the five
 *  ordered checks (which are untouched).
 *
 *    * seam SUPPLIED    -> the code is added only when the seam is not green, and NOT marked
 *                          `unverifiable`: the caller asserted a source, so this is a real refusal
 *    * seam ABSENT      -> the module's own local reader (`localSeam`) measures the fact. Its verdict
 *                          is a real refusal too -- the source exists and was read, so the refusal
 *                          names the file that measured it.
 *    * no local reader  -> the code is added with the "cannot be established in this build" message
 *                          and marked `unverifiable` (`peer_not_live`, and any code whose assembler
 *                          would not load): nothing was established.
 *
 *  Nothing here throws and nothing here passes by default. */
function evaluateInjectedPreconditions(deps, peers, add, markUnverifiable) {
  for (const pre of UNVERIFIABLE_PRECONDITIONS) {
    const supplied = asSeam(deps[pre.seam]);
    const seam = supplied === null ? localSeam(pre) : supplied;
    if (seam === null) {
      add(pre.code, `cannot be established in this build: needs ${pre.needs}`);
      markUnverifiable(pre.code);
      continue;
    }
    const source = `${supplied === null ? 'the local' : 'the supplied'} ${pre.seam} source`;
    if (pre.code === 'peer_not_live') {
      const verdict = peerLivenessVerdict(seam, peers);
      if (!verdict.ok) add(pre.code, `${source} refuses: ${verdict.reason}`);
      continue;
    }
    const read = callSeam(seam);
    if (!read.ok) {
      add(pre.code, `${source} is unreadable: ${read.reason}`);
      continue;
    }
    if (pre.code === 'join_in_flight') {
      if (read.value === false) continue;
      add(pre.code, read.value === true
        ? `${source} reports a member join is in flight on this node`
        : `${source} returned ${describeValue(read.value)}; it must return false when no join is running`);
      continue;
    }
    // proof_not_green / harness_not_green read a receipt: green exactly when it reports ok === true.
    // Anything else refuses, and the reason names the source AND what it measured (the local
    // assembler's reason names the receipt file).
    const receipt = read.value;
    if (receipt && typeof receipt === 'object' && receipt.ok === true) continue;
    add(pre.code, `${source} is not green: ${receiptDetail(receipt)}`);
  }
}

// --- the API ---------------------------------------------------------------------------------------

/**
 * The window as it stands RIGHT NOW. Reads nothing on the wire.
 * `open === false` when the capability flag is off, when the record is absent, when it is malformed
 * or unreadable, and when it has EXPIRED -- expiry is evaluated here, on read, so an expired window
 * stops accepting with no restart. NEVER THROWS.
 *
 * @returns {{ open: boolean, node: string|null, peers: string[], opener: string|null,
 *             openedAt: string|null, expiresAt: string|null,
 *             acceptedBrands: string[], reason: string|null }}
 *   reason is one of 'window_disabled' | 'no_window' | 'malformed_record' | 'unreadable_store'
 *   | 'expired' when closed, and null when open.
 */
function resolveBrandWindow() {
  if (!BRAND_WINDOW_ENABLED()) return closedWindow('window_disabled');
  const read = readWindowRecord();
  if (!read.ok) return closedWindow('unreadable_store');
  if (read.record == null) return closedWindow('no_window');
  const window = parseWindowRecord(read.record);
  if (!window) return closedWindow('malformed_record');
  const expiresAtMs = Date.parse(window.expiresAt);
  if (!(expiresAtMs > Date.now())) {
    return closedWindow('expired', {
      node: window.node,
      peers: window.peers,
      opener: window.opener,
      openedAt: window.openedAt,
      expiresAt: window.expiresAt,
    });
  }
  return {
    open: true,
    node: window.node,
    peers: window.peers.slice(),
    opener: window.opener,
    openedAt: window.openedAt,
    expiresAt: window.expiresAt,
    acceptedBrands: window.acceptedBrands.slice(),
    reason: null,
  };
}

/**
 * Start rule. Refuses unless every precondition holds, with a NAMED code from the closed set.
 * OPENING REQUIRES AN OWNER GO: this function is the thing an owner's go enables, and it is not
 * itself an authority. It starts no ladder and no timer, and dials nothing.
 *
 * Evaluation order decides `detail.code` (cheapest and most specific first, the unverifiable group
 * last); `detail.unmet` always carries every unmet code in the canonical order.
 *
 * The five ordered checks above the injected group are read from real state and always run in that
 * order. The four injected preconditions come last and read the caller's seams (`deps`); an absent
 * field falls back to this tree's own LOCAL reader for that fact (`lib/brand-window-evidence.js`),
 * so a refusal is a MEASUREMENT naming the artefact it read. The single exception is
 * `peerMigrationLevel`, which has no local source (this module never dials): with no `deps` it stays
 * the one refusal marked `unverifiable`.
 *
 * @param {{ peers?: string[], opener?: string, ttlMs?: number }} [request]
 * @param {{ peerMigrationLevel?: Function, joinInFlight?: Function, harnessReceipt?: Function,
 *           proofReceipt?: Function }} [deps] injected sources that OVERRIDE the local defaults. Every
 *   field is optional; a supplied field is the caller's own source and must yield a green verdict or
 *   its code is refused for real (never `unverifiable`); an absent one is read from the local
 *   assembler, whose verdict is a real refusal too; `peerMigrationLevel` has no default, so an absent
 *   one keeps `peer_not_live` a refusal marked `unverifiable`. The peer seam is the caller's own
 *   dialer -- this module never calls the readiness module's (see the header).
 * @returns {{ ok: true, window: object } | { ok: false, code: string, detail: object }}
 */
function openBrandWindow({ peers, opener, ttlMs } = {}, deps = {}) {
  const unmet = [];
  const unverifiable = new Set();
  const reasons = new Map();
  const add = (code, reason) => { unmet.push(code); reasons.set(code, reason); };
  const markUnverifiable = (code) => { unverifiable.add(code); };

  if (!BRAND_WINDOW_ENABLED()) add('window_disabled', 'the capability flag is not set on this machine');
  if (!ttlValid(ttlMs)) add('ttl_invalid', `ttlMs must be a whole number of ms in [${MIN_TTL_MS}, ${MAX_TTL_MS}]`);
  const peerCheck = normalisePeerBrands(peers);
  if (!peerCheck.ok) add('brand_not_in_family', peerCheck.detail);
  if (migrationInFlight()) add('migrator_running', 'a storage migration holds this node -- no window may be open while the migrator runs');
  if (resolveBrandWindow().open) add('already_open', 'a window is already open on this node -- close it before opening another');
  evaluateInjectedPreconditions(deps || {}, peers, add, markUnverifiable);

  if (unmet.length) {
    const code = unmet[0];
    return {
      ok: false,
      code,
      detail: {
        code,
        reason: reasons.get(code) || 'refused',
        unmet: orderCanonically(unmet),
        unverifiable: UNVERIFIABLE_CODES.filter((c) => unverifiable.has(c)),
        retryable: false,
      },
    };
  }

  const openedAt = new Date().toISOString();
  const record = {
    schema: BRAND_WINDOW_SCHEMA,
    node: localNodeId(),
    peers: peerCheck.brands.slice(),
    opener: typeof opener === 'string' ? opener.trim().slice(0, 200) : '',
    openedAt,
    expiresAt: new Date(Date.parse(openedAt) + ttlMs).toISOString(),
    acceptedBrands: peerCheck.brands.slice(),
  };
  writeWindowRecord(record);
  return { ok: true, window: resolveBrandWindow() };
}

/** Every unmet code, in the canonical order (the message a human reads, not the order the
 *  checks ran in). */
function orderCanonically(codes) {
  const unique = [...new Set(codes)];
  return REFUSAL_CODES.filter((code) => unique.includes(code));
}

/**
 * Stop rule. Immediate, idempotent, ONE-SIDED: it never dials a peer and it mutates no data
 * row. It DOES NOT clean the residue -- the rows a mixed period wrote, and the foreign
 * spellings in them, are left exactly as they are; that is deliberate and is asserted.
 *
 * Closing the open window clears the one record row IN PLACE (value -> null, the row kept), which is
 * the minimum a close needs to take effect on the read path. Closing a window that is not open
 * writes NOTHING at all -- so the second of two calls leaves the store byte-identical.
 *
 * `reason` is accepted for audit parity with the caller and is deliberately NOT persisted: a stored
 * close reason would be a second row of state to keep in step, and the whole point is that the
 * close adds nothing.
 *
 * @param {{ reason?: string }} [request]
 * @returns {{ ok: true, closedAt: string, wasOpen: boolean }}
 */
function closeBrandWindow({ reason } = {}) {
  void reason;
  const closedAt = new Date().toISOString();
  if (!resolveBrandWindow().open) return { ok: true, closedAt, wasOpen: false };
  clearWindowRecord();
  return { ok: true, closedAt, wasOpen: true };
}

/**
 * The set callers hand to `packages/shared/storage-brand.js#storageBrandMismatch`: this node's own
 * brand, plus the brands of an open window. Pure wrapper, so no call site reaches into the record
 * itself. With no window open -- and in EVERY state when the capability flag is off, record or no
 * record -- this is exactly `[mine]`: the opt-in, and the property the inertness test pins.
 *
 * @param {string} mine this node's brand
 * @returns {string[]} non-empty, normalised, de-duplicated, `mine` first
 */
function acceptedBrandsFor(mine) {
  return acceptedStorageBrands(mine, resolveBrandWindow().acceptedBrands);
}

module.exports = {
  BRAND_WINDOW_ENABLED,
  BRAND_WINDOW_SETTING,
  BRAND_WINDOW_SCHEMA,
  REFUSAL_CODES,
  UNVERIFIABLE_PRECONDITIONS,
  resolveBrandWindow,
  openBrandWindow,
  closeBrandWindow,
  acceptedBrandsFor,
};
