'use strict';

//
// The machine's OWN user settings (display name override, favorite, hidden).
//
// Adds one more field to the same row: `outboundOnly`, the
// explicit "this machine accepts no inbound connections from other machines or the internet"
// marker (machine_self.outbound_only, migration v63). It rides the same read/write path as
// favorite/hidden — nothing else about them changes.
//
// Settings live on the machine they describe. Every other member reads them from this
// machine's manifest/stats probe, so every primary and every device shows the same values. The
// registry's `enabled` column stays a per-primary local switch and is unrelated.
//
// This module is a small in-memory CACHE over the one-row `machine_self` table (v56). The manifest
// builder is pure and runs on the identity/ETag path, so it must never read the DB: server.js
// loads this cache once at boot and the POST /api/machine-self handler updates it on every write.

let _deps = { db: null };
// `loaded` is the "has a store read settled yet?" flag, NOT "has a name". A build that runs before the
// cache is read (the boot window) must not be able to tell the empty cache apart from an unnamed
// machine, so `lib/instance-manifest.js` uses this flag to answer "nothing" instead of the hostname.
let _cache = { displayName: '', favorite: false, hidden: false, outboundOnly: false, boxUuid: '', updatedAt: 0, loaded: false };
// Listeners notified after a WRITE commits
// a different row value. Today only the outbound-only policy subscribes (lib/outbound-only.js → the
// LAN pairing window + mDNS reconcile live); the seam is field-agnostic so a future field can
// ride it without a second emitter.
const _changeListeners = new Set();

function configure({ db } = {}) {
  _deps = { db };
}

function _applyRow(row) {
  const source = row && typeof row === 'object' ? row : {};
  _cache = {
    displayName: String(source.displayName || source.display_name || '').slice(0, 80),
    favorite: Number(source.favorite || 0) === 1,
    hidden: Number(source.hidden || 0) === 1,
    // The explicit "this machine accepts no inbound
    // connections" marker. Dual-cased like displayName/updatedAt above so the cache reads the row
    // whichever spelling the store hands it.
    outboundOnly: !!(source.outboundOnly !== undefined ? source.outboundOnly : source.outbound_only),
    // The box's own stable uuid
    // (machine_self.box_uuid, minted once by lib/box-identity.js at boot). The store's row read does
    // not carry it (this field is filled by `setBoxUuid` from the boot mint), so a row WITHOUT the
    // key keeps whatever the cache already holds — a re-read never clears a minted uuid.
    boxUuid: String(
      source.boxUuid !== undefined ? source.boxUuid
        : source.box_uuid !== undefined ? source.box_uuid
          : (_cache.boxUuid || '')
    ),
    updatedAt: Number(source.updatedAt || source.updated_at || 0) || 0,
    loaded: true,
  };
  return _cache;
}

/** A store read that settled without a usable row (or with no store at all) still counts as read. */
function _markLoaded() {
  _cache = { ..._cache, loaded: true };
  return _cache;
}

/**
 * Run the box-identity boot step (lib/box-identity.js) on the CORE handle, which mints the
 * `machine_self.box_uuid` once and re-derives the coordinator's alias proofs, then seeds this cache
 * through `setBoxUuid`. Returns the module's own result, or null when there is no usable handle.
 * Never throws: a pre-migration boot leaves the cache at '' and the next boot retries.
 */
function _startBoxIdentity() {
  const db = _deps.db;
  if (!db || typeof db.dbFor !== 'function') return null; // a unit-test store double: nothing to mint
  try {
    return require('./box-identity').startBoxIdentity({ db: db.dbFor('machine_self'), machineSelfStore: { setBoxUuid } });
  } catch {
    return null; // expected: no box-identity module / no core handle in this tree — the cache keeps ''
  }
}

/**
 * Boot read. A missing/errored row keeps the defaults ('' / false / false) — never throws.
 *
 * The real store (`db.getMachineSelf`, db/parts/08-migrate-to-2.js) is SYNCHRONOUS, so this fills the
 * cache in the same turn as the call — never a microtask later. That matters: `server/init/13.js`'s
 * self-identity memo (`lib/self-identity-memo.js`, 30 s TTL) and every other manifest build read this
 * cache synchronously, and a build that ran in the gap used to publish (and cache for the whole TTL)
 * the hostname-derived id. Only a store that answers a thenable is awaited, keeping the promise
 * contract every caller already has.
 */
function load() {
  // Mint/read this
  // box's own stable uuid at the same boot moment that loads this cache. The brief's own call site is
  // the `machineSelfStore.load()` in server/parts/59-api-diagnostics-2.js `_loadMachinePoolState`;
  // it lives HERE instead because that file is outside this change's write set, and this is the same
  // boot point by construction — the mint runs inside the load it was to be sequenced after. A store
  // with no `dbFor` handle (a unit-test double) mints nothing and answers '' (getBoxUuid).
  _startBoxIdentity();
  const db = _deps.db;
  if (!db || typeof db.getMachineSelf !== 'function') { _markLoaded(); return Promise.resolve(current()); }
  let row;
  try {
    row = db.getMachineSelf();
  } catch {
    // expected: pre-migration / pre-boot handle has no machine_self row — defaults are the truth
    _markLoaded();
    return Promise.resolve(current());
  }
  if (row && typeof row.then === 'function') {
    return Promise.resolve(row).then(
      (settled) => { _applyRow(settled); return current(); },
      // expected: a store promise that rejects leaves the defaults, exactly like the sync throw above
      () => { _markLoaded(); return current(); },
    );
  }
  _applyRow(row);
  return Promise.resolve(current());
}

/** The manifest/ETag read: synchronous, allocation-free, no DB. */
function current() {
  return { ..._cache };
}

/** True once a store read has settled — a build before that must name nothing, never the hostname. */
function isLoaded() {
  return _cache.loaded === true;
}

/**
 * The box's own stable uuid, cache-backed like every other field — `''` before the
 * cache has loaded (a manifest built in the boot window must publish no uuid rather than a guess) and
 * `''` on a machine that has never minted one. Reads are allocation-free and never touch the DB.
 */
function getBoxUuid() {
  return _cache.loaded === true ? String(_cache.boxUuid || '') : '';
}

/**
 * Seed the cache with the minted uuid. Called at boot by `lib/box-identity.js`
 * (`startBoxIdentity`), which `load()` runs through `_startBoxIdentity()`. Stored verbatim; a later
 * `_applyRow` (a machine-self write, a re-read) preserves it because the store's row read
 * (`db.getMachineSelf`) selects no `box_uuid` column at all (db/parts/08-migrate-to-2.js).
 *
 * ORDERING: this only fills the FIELD — `getBoxUuid()` answers until `load()` (or `_markLoaded()`) has
 * settled the cache, so a caller that mints on its own boot path must still have `load()` run before
 * anything reads the uuid. That is deliberate: it is the same "a manifest built in the boot window
 * publishes nothing" rule the other fields follow, and it keeps a mint from racing the boot read.
 */
function setBoxUuid(uuid) {
  _cache = { ..._cache, boxUuid: String(uuid || '') };
  return _cache.boxUuid;
}

/**
 * The sender half: the field this box appends to the peer-signed
 * payload its coordinator already authenticates — `{ boxUuid }`, or `{}` when the box-DB replica work is
 * switched off (`MEMDA_BOX_DB_REPLICA=0`, so the payload stays byte-for-byte the earlier body) or this
 * box has not minted yet. It is defined HERE, not in lib/box-identity.js, so the two modules cannot form
 * a require cycle: box-identity mints into this cache (and is required by it); a reader there would point
 * back at this file (tools/dependency-lint.js). The receiver files the value under the AUTHENTICATED
 * instance id, never a body-supplied one.
 */
function boxUuidDeclaration() {
  let enabled = true;
  try {
    enabled = require('./box-identity').boxDbReplicaEnabled();
  } catch {
    enabled = true; // expected: no box-identity module in this tree ⇒ the default-ON polarity
  }
  if (!enabled) return {};
  const boxUuid = getBoxUuid();
  return boxUuid ? { boxUuid } : {};
}

/** Write: only the given fields change; the row's full shape comes back from the op. */
async function setSelf(patch = {}, at = Date.now()) {
  const db = _deps.db;
  const previousOutboundOnly = _cache.outboundOnly;
  const result = await db.setMachineSelf({
    displayName: patch.displayName,
    favorite: patch.favorite,
    hidden: patch.hidden,
    // Forwarded under the column's own name, like the (snake_case) DB column it maps to.
    outbound_only: patch.outbound_only,
    at,
  });
  const next = _applyRow(result);
  // Only a committed change of the outbound-only fact is a reason to reconcile; a
  // favourite/hidden/display-name write must never churn the LAN window.
  if (next.outboundOnly !== previousOutboundOnly) _notifyChange();
  return next;
}

/**
 * Subscribe to a committed change of a machine-self field. The listener receives the new
 * cache snapshot; a throw is REPORTed-and-ignored so a subscriber fault never fails the write that
 * triggered it. Returns an unsubscribe.
 */
function onChange(listener) {
  if (typeof listener !== 'function') return () => {};
  _changeListeners.add(listener);
  return () => { _changeListeners.delete(listener); };
}

/** Notify every subscriber of the current snapshot; a listener fault is swallowed on purpose. */
function _notifyChange() {
  const snapshot = current();
  for (const listener of [..._changeListeners]) {
    try {
      listener(snapshot);
    } catch {
      // expected: a subscriber fault must never fail the write that triggered the notification
    }
  }
}

/** Test seam: the cache is module state and must never leak between tests. */
function _resetForTests() {
  _cache = { displayName: '', favorite: false, hidden: false, outboundOnly: false, boxUuid: '', updatedAt: 0, loaded: false };
  _changeListeners.clear();
}

module.exports = { configure, load, current, isLoaded, getBoxUuid, setBoxUuid, boxUuidDeclaration, setSelf, onChange, _resetForTests };
