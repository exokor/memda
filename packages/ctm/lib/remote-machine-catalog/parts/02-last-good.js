'use strict';
const S = require('../state');
const fsp = require('fs/promises');
const crypto = require('node:crypto');
// The row's pinned member key, so the standup's `machines` entries can
// carry the same one-way digest /api/machines publishes (lib/api/machines/parts/01-self-hub.js
// `memberKeyFingerprintFor`) and the phone folds a re-minted machine's two rows into one chip. A LEAF.
const { peerKeyOf } = require('../../member-peer-probe');
// The durable old->new id
// graph. A re-keyed machine is the SAME box under a new id, so a lookup that names its retired id must
// resolve to the current row. A leaf module — no cycle into this catalog.
const { canonicalMachineId } = require('../../machine-identity-continuity');
// The ONE reach rule — a row a
// live hub control link reaches is fetchable even when its `machines` row says `unreachable`.
const { isReachableMember } = require('../../live-member-reach');
const DEFAULT_CATALOG_TIMEOUT_MS = 5000;
const REGISTRY_TTL_MS = 2000;
const SYNC_MIRROR_TTL_MS = 15000;
const LAST_GOOD_WRITE_COALESCE_MS = 5000;
const LAST_GOOD_MAX_ROWS = 500;
const SEED_SKIP_WINDOW_MS = 60_000;
// The catalog-change fan-out
// coalesces into ONE timer per window, and the window is the SAME 250 ms floor
// lib/broadcast-serialize.js enforces between two session-list flushes
// (LIST_DELTA_MIN_INTERVAL_MS, lib/broadcast-serialize.js:103), so a box that re-broadcasts its list
// on every change can never fan the catalog out faster than the list it feeds. One literal, not a
// re-require of that module: this part must stay loadable without lib/broadcast-serialize.js.
const CATALOG_CHANGE_COALESCE_MS = 250; // = LIST_DELTA_MIN_INTERVAL_MS



/**
 * Resolve one peer: an explicit `deps` value wins (tests), then the production getter. Returns null
 * when neither exists — every caller below treats null as "this one degraded feature is unavailable",
 * because a hub that boots without a wired catalog must still serve its LOCAL session list.
 */
function _peer(name, d) {
  if (d && d[name]) return d[name];
  const getter = S._wired ? S._wired[name] : null;
  if (typeof getter !== 'function') return null;
  try {
    return getter() || null;
  } catch (error) {
    _report(d, `${name} peer unavailable: ${error?.message || error}`);
    return null;
  }
}

function _string(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

// Lazy: a pure unit test (merge/dedupe) must never load db.js / the owner client. `db` and
// `registry` are therefore NOT part of this object — every reader below falls back to a lazy
// `require`/peer only when a caller did not inject its own handle.
function _productionDeps() {
  return {
    env: process.env,
    now: () => Date.now(),
    setTimeoutFn: global.setTimeout,
    clearTimeoutFn: global.clearTimeout,
    catalogTimeoutMs: DEFAULT_CATALOG_TIMEOUT_MS,
    registryTtlMs: REGISTRY_TTL_MS,
    syncMirrorTtlMs: SYNC_MIRROR_TTL_MS,
    log: console,
  };
}

/**
 * "Is this id a session THIS instance owns locally right now?" — server.js wires it to
 * server-state's getSession (the sessions Map covers live sessions AND deferred boot placeholders).
 * live incident: a sync peer (box-a) materialized this hub's synced startup tasks as
 * its own sessions and listed them in its `sessions` broadcast; recordSessionList ingested the echo,
 * the mirror lookup claimed the hub's OWN sessions as box mirrors, and the relay intercept
 * diverted their acks/bootstraps/attaches/input/wakes to the box — live sessions wedged read-only
 * (ackedSeq=0 forever) and deferred restores never started. The display merge already enforces
 * "a local id always wins"; this lookup lets the RELAY enforce the same rule, before any source.
 */
function _localSessionLookup(d) {
  if (typeof d.localSession === 'function') return d.localSession;
  const lookup = _peer('localSession', d);
  return typeof lookup === 'function' ? lookup : null;
}

/**
 * "What instance id is THIS hub?" — server.js wires it to db.js's hosted identity. The ingest fence
 * needs it to recognise a box row that echoes the hub's own sessions (clause b). Null when
 * unwired: clause (b) then faults and passes the row.
 */
function _localInstanceIdFn(d) {
  if (typeof d.localInstanceId === 'function') return d.localInstanceId;
  const fn = _peer('localInstanceId', d);
  return typeof fn === 'function' ? fn : null;
}

/**
 * "Is this instance id lineage-linked to ours?" (lib/host-identity.js's graph closure through
 * db.js's isSameOwnerLineage, which defaults its second argument to this process's own id). A
 * previous id of the SAME host — a re-mint — is the same owner, so its rows are echoes too.
 */
function _ownerLineageFn(d) {
  if (typeof d.ownerLineage === 'function') return d.ownerLineage;
  const fn = _peer('ownerLineage', d);
  return typeof fn === 'function' ? fn : null;
}

/**
 * "Does this hub's DURABLE ledger hold the id, and who owns it?" (db.js getCtmSessionOwnerRow —
 * ctm_sessions, the one table that still knows an ENDED session). Clause (d) needs it because an
 * ended session is in neither the sessions Map (clause c) nor startup_tasks, yet a box clone row
 * for it can carry a restamped owner that defeats clause (b). Null when unwired: fail-open.
 */
function _ledgerOwnerFn(d) {
  if (typeof d.ledgerOwner === 'function') return d.ledgerOwner;
  const handle = d.db || _peer('db', d);
  const fn = handle && typeof handle.getCtmSessionOwnerRow === 'function' ? handle.getCtmSessionOwnerRow : null;
  return fn ? (id) => fn(id) : null;
}

/**
 * The BATCHED sibling of `_ledgerOwnerFn` (db.js `getCtmSessionOwnerRows`): one statement answers a
 * whole frame's distinct ids. Null when the peer db does not expose it, in which case the frame keeps
 * today's one-per-id read — a partially-wired hub must never lose clause-4 answers.
 */
function _ledgerOwnerBatchFn(d) {
  if (typeof d.ledgerOwnerBatch === 'function') return d.ledgerOwnerBatch;
  const handle = d.db || _peer('db', d);
  const fn = handle && typeof handle.getCtmSessionOwnerRows === 'function' ? handle.getCtmSessionOwnerRows : null;
  return fn ? (ids) => fn(ids) : null;
}

/** The frame's distinct, non-empty ctm session ids, in first-seen order (the batch read's argument). */
function _frameSessionIds(rows) {
  const ids = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = _string(row.id || row.sessionId, 200);
    if (id) ids.add(id);
  }
  return [...ids];
}

/** The in-memory create registrations (lib/remote-machine-create.js), through the wired peer. */
function _localMirrorLookup(d) {
  if (typeof d.localMirror === 'function') return d.localMirror;
  const create = _peer('create', d);
  if (create && typeof create.getLocalMirrorSession === 'function') {
    return (sessionId) => create.getLocalMirrorSession(sessionId);
  }
  return null;
}

function _d(overrides) {
  const d = Object.assign({}, _productionDeps(), S._injected || {}, overrides || {});
  _ensureHealthSubscription(d);
  return d;
}

function _dropHealthSubscription() {
  const off = S._healthUnsubscribe;
  S._healthUnsubscribe = null;
  if (typeof off !== 'function') return;
  try { off(); } catch { /* expected: an unsubscribe fault must not fail configure() */ }
}

/**
 * Subscribe ONCE, lazily (first `_d()`): `lib/machine-registry.js` is this module's only require and
 * is a leaf, but a pure unit harness may load this module without it, so the require stays guarded
 * and the module degrades to its other refresh triggers rather than throwing at load.
 */
function _ensureHealthSubscription(d) {
  if (S._healthUnsubscribe) return;
  let registry = null;
  try { registry = (d && d.registry) || require('../../machine-registry'); } catch { registry = null; }
  if (!registry || typeof registry.onHealthTransition !== 'function') return;
  S._healthUnsubscribe = registry.onHealthTransition(() => _notifyChanged());
}

function _report(d, message) {
  // REPORT (never throw): a catalog fault is a degraded remote list, not a hub fault.
  try {
    if (d && d.log && typeof d.log.warn === 'function') d.log.warn(`[remote-machine-catalog] ${message}`);
  } catch { /* expected: an injected log that throws must not break the caller */ }
}

// ---------------------------------------------------------------------------------------------
// The last-good store
// ---------------------------------------------------------------------------------------------

/**
 * `CTM_CATALOG_LAST_GOOD`, DEFAULT ON in source, read through lib/env-flags (the one module
 * allowed to read `CTM_*` — tools/flag-lint.js) with the exact `!== '0'` polarity, the same
 * shape lib/boot-reach.js uses for its sibling `CTM_CATALOG_READY_KICK`. Off ⇒ no note, no write and
 * no stand-in rows (a load may still run; its rows are simply never shown).
 */
function _lastGoodEnabled() {
  try {
    return S.strFlag('CTM_CATALOG_LAST_GOOD', '1') !== '0';
  } catch { /* expected: an env-flags fault must not silently disable the store */ return true; }
}

/** The absolute path to write/read the store, through the wired `lastGoodPath()` peer. '' ⇒ no store. */
function _lastGoodPath(d) {
  try {
    // `_peer` returns an injected `d.lastGoodPath` as is (a function) but CALLS a wired production
    // getter (configureProduction peers are getters), which already yields the path string.
    const v = _peer('lastGoodPath', d);
    return _string(typeof v === 'function' ? v() : v, 4000);
  } catch (error) {
    _report(d, `last-good path unavailable: ${error?.message || error}`);
    return '';
  }
}

/** The module's own `[remote-catalog] …` line sink (a DIFFERENT prefix from `_report`'s). */
function _lastGoodLog(d, method, line) {
  try {
    if (d && d.log && typeof d.log[method] === 'function') d.log[method](line);
    else console[method](line);
  } catch { /* expected: an injected log that throws must not fail the store */ }
}

/** One `rows` array, clamped to the store's per-machine cap, or [] for a non-array. */
function _cappedRows(rows) {
  return Array.isArray(rows) ? rows.slice(0, LAST_GOOD_MAX_ROWS) : [];
}

/**
 * Remember one machine's last non-provisional ok list and schedule ONE
 * coalesced atomic write of the WHOLE map. Called from `recordSessionList` for a NON-provisional ok
 * list only — an empty list is a real answer (a box with no sessions) and is stored as `rows: []`.
 * A no-op when the flag is off or no path is wired. Never throws.
 */
function _noteLastGood(machineId, rows, d) {
  const id = _string(machineId, 160);
  if (!id) return;
  if (!_lastGoodEnabled()) return;
  // `fetchedAt` is the SAME clock `recordSessionList` stamps its catalog entry with (`d.now()`), so a
  // restored entry keeps the original age and a restart never extends it.
  S._lastGood.set(id, { rows: _cappedRows(rows), fetchedAt: _nowMs(d) });
  _scheduleLastGoodWrite(d);
}

/** One unref'd, coalesced write timer: further notes inside the window do not schedule another. */
function _scheduleLastGoodWrite(d) {
  if (S._lastGoodWriteTimer) return; // coalesced: at most one write per LAST_GOOD_WRITE_COALESCE_MS
  const schedule = typeof d.setTimeoutFn === 'function' ? d.setTimeoutFn : global.setTimeout;
  try {
    S._lastGoodWriteTimer = schedule(() => {
      S._lastGoodWriteTimer = null;
      _writeLastGoodFile(d);
    }, LAST_GOOD_WRITE_COALESCE_MS);
    // An unref'd timer never holds the process open (the write is best-effort bookkeeping).
    if (S._lastGoodWriteTimer && typeof S._lastGoodWriteTimer.unref === 'function') S._lastGoodWriteTimer.unref();
  } catch (error) {
    S._lastGoodWriteTimer = null;
    _report(d, `last-good write schedule failed: ${error?.message || error}`);
  }
}

/**
 * The registry ids a last-good entry is ALLOWED to name — every row the registry lists,
 * enabled or not (the same read `_enabledMachines` uses, without the enabled filter). `null` means
 * "the registry could not answer" (the read threw, or it lists no rows at all), and a caller must then
 * prune NOTHING: an unreadable or empty registry is never evidence that a machine was removed, so the
 * whole map is written unchanged (never prune on uncertainty).
 *
 * @returns {Set<string>|null}
 */
function _registryIdsOrNull(d) {
  let rows;
  try {
    // `machineRows` is the TTL-cached registry snapshot `_enabledMachines` filters; it swallows a
    // faulty registry into `[]`, so a throw here is the belt to that braces.
    rows = machineRows(d);
  } catch {
    return null;
  }
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const ids = new Set();
  for (const machine of rows) {
    const id = _string(machine && machine.instanceId, 160);
    if (id) ids.add(id);
  }
  return ids.size ? ids : null;
}

/**
 * Serialise the WHOLE `_lastGood` map (file shape v1) and write it atomically. Fire-and-forget: a
 * failure is REPORTED through the module's warn path, never thrown (the caller is a timer callback).
 *
 * An entry whose machine is no longer in the registry is omitted — the file is bounded by
 * registry membership, not by age. When the registry read fails or lists no rows, EVERY entry is
 * written (never prune on uncertainty).
 */
async function _writeLastGoodFile(d) {
  const filePath = _lastGoodPath(d);
  if (!filePath) return; // no path wired ⇒ no write
  const known = _registryIdsOrNull(d);
  const machines = {};
  for (const [id, entry] of S._lastGood) {
    if (!entry || !Array.isArray(entry.rows)) continue;
    if (known && !known.has(id)) continue; // The machine left the registry — drop its entry
    machines[id] = { fetchedAt: Number(entry.fetchedAt) || 0, rows: _cappedRows(entry.rows) };
  }
  let payload;
  try {
    payload = JSON.stringify({ v: 1, machines });
  } catch (error) {
    _report(d, `last-good serialise failed: ${error?.message || error}`);
    return;
  }
  try {
    await S.atomicWriteFile(filePath, payload);
  } catch (error) {
    _report(d, `last-good write failed: ${error?.message || error}`);
  }
}

/**
 * BOOT load. Read `<lastGoodPath()>`, keep every entry with a valid
 * rows array and a positive `fetchedAt`, keeping their ORIGINAL `fetchedAt`. There is NO age cap: an
 * entry lives as long as its machine is registered, and pruning by registry membership happens
 * at WRITE time (`_writeLastGoodFile`), never at load. Missing file / parse error / wrong `v` ⇒ an
 * empty map plus exactly one `[remote-catalog] last-good load: <code>` warn. Never rejects and never
 * throws (ASYNC so the read stays off the main thread — the caller must not block boot on it).
 * Reports `{ loaded: <number> }`.
 */
async function loadLastGood(deps = {}) {
  const d = _d(deps);
  let loaded = 0;
  try {
    const filePath = _lastGoodPath(d);
    if (filePath) {
      const raw = await fsp.readFile(filePath, 'utf8');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      if (!parsed || typeof parsed !== 'object') {
        _lastGoodLog(d, 'warn', '[remote-catalog] last-good load: parse');
      } else if (parsed.v !== 1 || !parsed.machines || typeof parsed.machines !== 'object') {
        _lastGoodLog(d, 'warn', '[remote-catalog] last-good load: version');
      } else {
        for (const [id, entry] of Object.entries(parsed.machines)) {
          const machineId = _string(id, 160);
          if (!machineId || !entry || typeof entry !== 'object' || !Array.isArray(entry.rows)) continue;
          const fetchedAt = Number(entry.fetchedAt) || 0;
          // NO age cap — the entry keeps its ORIGINAL fetchedAt (a restart never extends the age),
          // and it is dropped only when its machine leaves the registry (pruned at write time). An
          // entry with no positive fetchedAt is still not a usable "last known" stamp, so it is skipped.
          if (!fetchedAt) continue;
          if (S._lastGood.has(machineId)) continue; // the read is async: a live list noted meanwhile is newer
          S._lastGood.set(machineId, { rows: _cappedRows(entry.rows), fetchedAt });
          loaded += 1;
        }
      }
    }
  } catch (error) {
    // A missing file is the first-boot case, not an error: one line, empty map, never a throw.
    const code = error && error.code === 'ENOENT' ? 'missing' : `read:${_string(error && error.code, 40) || 'error'}`;
    _lastGoodLog(d, 'warn', `[remote-catalog] last-good load: ${code}`);
    loaded = 0;
  }
  // `loaded=0` is a first boot (or an all-stale file).
  _lastGoodLog(d, 'log', `[remote-catalog] last-good loaded=${loaded}`);
  return { loaded };
}

/** Test/diagnostics seam: the last-good entry for a machine, `{ rows, fetchedAt }`, or null. */
function lastGoodFor(machineInstanceId) {
  const id = _string(machineInstanceId, 160);
  if (!id) return null;
  // A query that names a retired id reads the entry the SAME machine wrote under its
  // current id (the list arrives under the box's live id). No proof -> canonicalMachineId(id) is id.
  const entry = S._lastGood.get(canonicalMachineId(id));
  return entry ? { rows: entry.rows, fetchedAt: entry.fetchedAt } : null;
}

/**
 * RE-KEY one last-good entry — `fromId`
 * -> `toId` — the cache half of the stored-reference re-own pass. The last-good map is keyed by
 * machine id, so a machine re-minted `from` -> `to` leaves its mirror filed under the dead id; moving
 * the key keeps the cached rows reachable under the live id without a re-fetch.
 *
 * MERGE, never clobber: when BOTH ids hold an entry (the box already wrote under its live id), the
 * NEWER `fetchedAt` wins (the freshest mirror is kept) and the other is dropped — the same "keep the
 * live/newer one" rule the trust rename uses. Returns the number of map keys changed (`0` when the
 * map holds no `fromId`, or `fromId === toId`, so an at-least-once caller is idempotent). Never
 * throws; a caller's world may be mid-boot with no path wired (`_scheduleLastGoodWrite` is a no-op
 * then). Schedules ONE coalesced whole-file write, exactly as `_noteLastGood` does.
 *
 * @param {string} fromId the retired (prior) instance id
 * @param {string} toId   the current (successor) instance id
 * @param {object} [deps] `_d` overrides (a test may pass a `setTimeoutFn`)
 * @returns {number}
 */
function renameLastGoodKey(fromId, toId, deps = {}) {
  const from = _string(fromId, 160);
  const to = _string(toId, 160);
  if (!from || !to || from === to) return 0;
  // Mid-boot: the store the map lives in is created by init/01.js; a module loaded without that init
  // (a lazy require from the re-own pass, or a unit harness) has no map yet — nothing to move.
  if (!S._lastGood) return 0;
  const d = _d(deps);
  const entry = S._lastGood.get(from);
  if (!entry) return 0;
  const existing = S._lastGood.get(to);
  // Keep the NEWER fetchedAt (the live row wins on a tie — it is the id the box writes under now).
  if (!existing || Number(existing.fetchedAt) <= Number(entry.fetchedAt)) {
    S._lastGood.set(to, entry);
  }
  S._lastGood.delete(from);
  _scheduleLastGoodWrite(d);
  return 1;
}

// Bind the last-good RE-OWN onto the
// machine-registry state object at LOAD — the same load-time binding surface lib/hub-bridge-peer.js
// uses for `renameTrustEntry` — so the alias re-own pass (lib/machine-id-reown.js) reaches THIS writer
// through a SHARED LEAF, never a `require` edge (this module requires machine-identity-continuity, so a
// re-own -> 02-last-good require would close a lib cycle). Loads the store into memory first (an async
// read: a BOOT-time pass may run before the catalog wired its own load), then merges the keys.
require('../../machine-registry/state').reownLastGoodKey = async (fromId, toId, deps = {}) => {
  await loadLastGood(deps);
  return renameLastGoodKey(fromId, toId, deps);
};


/**
 * Cancel the pending coalesced change fan-out (module state). Test/shutdown seam — reached
 * through `_cancelLastGoodWrite`, which `_resetForTests` already calls, so a reset harness leaves no
 * armed timer behind to fire into the NEXT test's deps.
 */
function _cancelCatalogChange() {
  const timer = S._catalogChangeTimer;
  S._catalogChangeTimer = null;
  if (!timer) return;
  try { global.clearTimeout(timer); } catch { /* expected: a stale timer handle is harmless */ }
}

/**
 * Cancel any pending coalesced write (module state — `_resetForTests` calls this). It also cancels
 * the change timer: this is the part's ONE teardown entry point (its only caller is
 * `_resetForTests`), so keeping both module timers behind it means a harness cannot reset one and
 * leave the other armed.
 */
function _cancelLastGoodWrite() {
  const timer = S._lastGoodWriteTimer;
  S._lastGoodWriteTimer = null;
  _cancelCatalogChange();
  if (!timer) return;
  try { global.clearTimeout(timer); } catch { /* expected: a stale timer handle is harmless */ }
}

// ---------------------------------------------------------------------------------------------
// Machine registry snapshot
// ---------------------------------------------------------------------------------------------

/** The registered machines (registry view rows). Cached for `registryTtlMs` — see the note above. */
function machineRows(deps = {}) {
  const d = _d(deps);
  const now = d.now();
  const ttl = Number(d.registryTtlMs || REGISTRY_TTL_MS) || REGISTRY_TTL_MS;
  let registry = null;
  try {
    registry = d.registry || require('../../machine-registry');
  } catch {
    registry = null; // expected: a pure unit harness without the registry module -> zero machines
  }
  // A registry write (register/remove/seed/probe) invalidates the snapshot at once: within the TTL
  // alone, a snapshot taken just before a registration hid the new machine from the relay lookup
  // (live: a hub viewer's attach for a just-created box session fell through to "Session not found").
  const revision = registry && typeof registry.registryRevision === 'function' ? registry.registryRevision() : null;
  if (S._registryCache.at && now - S._registryCache.at < ttl && S._registryCache.revision === revision) return S._registryCache.machines;
  let machines = [];
  try {
    const listed = registry ? (registry.listMachines({ db: d.db || _peer('db', d) }) || {}) : {};
    machines = Array.isArray(listed.machines) ? listed.machines : [];
  } catch {
    machines = []; // expected: pre-boot / no machines table yet -> zero machines, zero remote rows
  }
  S._registryCache.machines = machines;
  S._registryCache.at = now;
  S._registryCache.revision = revision;
  return machines;
}

function _enabledMachines(d) {
  return machineRows(d).filter((machine) => machine && machine.enabled !== false);
}

function _findMachine(machineId, d) {
  const id = _string(machineId, 160);
  if (!id) return null;
  // `findMachine(old)` returns the row now pinned under `new` after a genuine re-key. A
  // caller that names a retired id still reaches the box; with no proof recorded canonicalMachineId(id)
  // is id, so behaviour is unchanged.
  const canonical = canonicalMachineId(id);
  return machineRows(d).find((machine) => _string(machine.instanceId, 160) === canonical) || null;
}

/**
 * The one-way digest of a row's pinned `peer.memberKey` — the first 16
 * hex of its sha256, or '' when it pins none — the SAME projection /api/machines publishes
 * (lib/api/machines/parts/01-self-hub.js `memberKeyFingerprintFor`). Two rows that pin the same key
 * share a fingerprint, so a re-minted machine's live row and its stale prior row group on it without
 * the key ever riding a payload. Duplicated (not required) so this part keeps its leaf edge — the api
 * module pulls the registry back, which would close a lib/** cycle.
 */
function _memberKeyFingerprint(machine) {
  const key = peerKeyOf(machine);
  return key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) : '';
}

/**
 * "Is this instance id THIS host, or an id lineage-linked to it?" — the SAME test the
 * ownership fences use (clause b), so a recent row and a sidebar row can never disagree about
 * which sessions are local. A previous id of the SAME host (a re-mint) counts as local.
 *
 * FAIL-OPEN: a peer that THROWS returns true ("treat as local"), which hides
 * a chip rather than claiming a local session lives on a box. An unwired peer is not evidence of
 * locality, so it returns false.
 */
function isLocalOwnerId(instanceId, deps = {}) {
  const id = _string(instanceId, 160);
  if (!id) return false;
  const d = _d(deps);
  try {
    const localIdFn = _localInstanceIdFn(d);
    if (localIdFn && _string(localIdFn(), 160) === id) return true;
  } catch { return true; /* expected: a faulty identity peer hides the chip */ }
  try {
    const lineageFn = _ownerLineageFn(d);
    if (lineageFn && lineageFn(id) === true) return true;
  } catch { return true; /* expected: a faulty lineage peer hides the chip */ }
  return false;
}

/**
 * The ONE cheap input both HTTP surfaces that MISS the merge stamp from — the
 * ENABLED registered machines (`{instanceId, displayName}`, never a hostname) and the set
 * of ids that are LOCAL to this host (its own minted instance id, plus any registered id that is
 * the same host or a lineage-linked re-mint of it — `isLocalOwnerId`).
 *
 * Pure in-memory registry snapshot (the `machineRows` TTL cache); nothing here opens a handle. A
 * throwing identity/lineage peer degrades to "no extra local id" and is reported, never thrown.
 *
 * @returns {{machines: Array<{instanceId: string, displayName: string, health: string}>, localIds: string[]}}
 */
function machineTagInputs(deps = {}) {
  const d = _d(deps);
  const localIds = [];
  try {
    const localIdFn = _localInstanceIdFn(d);
    const localId = localIdFn ? _string(localIdFn(), 160) : '';
    if (localId) localIds.push(localId);
  } catch (error) {
    _report(d, `machineTagInputs: local identity unavailable: ${error?.message || error}`);
  }
  // Each enabled
  // box also carries its registry verdict, so the phone's box chips can render an ENABLED box that has
  // no sessions at all ("<name> — away (<health>)") instead of the box vanishing from the picker.
  // A row without a verdict reads `unknown`, never a fabricated `reachable`.
  // The row's pinned member-key digest rides the entry (NEVER the key — see
  // `_memberKeyFingerprint`), so the phone can tell a machine's live row from a stale prior row of the
  // SAME machine. The row's `lastSeenAt` (ms) rides too, so the phone can drop the away chip of
  // a row it has not seen for a day (or never). BOTH fields are spread ONLY when present (`> 0` for the
  // clock), so a row that carries neither keeps its EXACT old shape — the byte-identity rule.
  const machines = _enabledMachines(d)
    .map((machine) => {
      const fingerprint = _memberKeyFingerprint(machine);
      const lastSeenAt = Number(machine.lastSeenAt) || 0;
      return {
        instanceId: _string(machine.instanceId, 160),
        displayName: _string(machine.displayName, 200),
        health: _string(machine.health, 40) || 'unknown',
        ...(fingerprint ? { memberKeyFingerprint: fingerprint } : {}),
        ...(lastSeenAt > 0 ? { lastSeenAt } : {}),
      };
    })
    .filter((machine) => machine.instanceId);
  // "names a registered machine AND is not this host or its lineage". The host's own id is
  // local by definition (above); a REGISTERED machine that is lineage-linked to this host is the
  // same owner, so its id joins `localIds` and can never label a row as a box.
  for (const machine of machines) {
    if (localIds.includes(machine.instanceId)) continue;
    if (isLocalOwnerId(machine.instanceId, d)) localIds.push(machine.instanceId);
  }
  return { machines, localIds, selfName: _string(_peer('selfName', d), 200) }; // The anchor's own name
}

function _fenceEnabled() {
  try {
    return S.boolFlag('CTM_HUB_INGEST_FENCE', true);
  } catch { /* expected: an env-flags fault must not change ingest at all */ return true; }
}

/** Clause (b): the row's owner field, first non-empty wins. '' when the row names no owner. */
function _rowOwner(row) {
  for (const field of S.OWNER_FIELDS) {
    const owner = _string(row[field], 160);
    if (owner) return owner;
  }
  return '';
}

function _bumpFenceCounters(machineId, rejection) {
  let row = S._fenceCounters.get(machineId);
  if (!row) {
    row = { thirdPartyTag: 0, ownEcho: 0, localLive: 0, localLedger: 0, fenceFault: 0 };
    S._fenceCounters.set(machineId, row);
  }
  for (const reason of S.FENCE_REASONS) {
    const count = rejection[reason] || 0;
    if (!count) continue;
    row[reason] += count;
    S._fenceTotals[reason] += count;
  }
}

function _reportFenceRejection(d, machineId, reason, id) {
  S._fenceLogDeps = d;
  S._fenceLog.log(`${machineId}\u0000${reason}`,
    () => `ingest-fence rejected a row: clause=${reason} machine=${machineId || '(unnamed)'} id=${id} — the sender does not own it`);
}

/**
 * The fence's peer functions resolved ONCE per `recordSessionList` frame, plus the two
 * per-frame memos the profile demanded — the local instance id (called at most once per frame) and
 * `lineageFn(owner)` keyed by owner string (each distinct owner hits `instance_lineage` at most once
 * per frame). The perf bug was that `_fenceVerdict` re-resolved these per ROW (and clause 2 + clause 4
 * each re-invoked them), so a 44-row frame ran 88 `instance_lineage` SELECTs.
 *
 * Adds the third memo: `ledgerOwner(id)` keyed by ctm session id. Clause 4 consults the
 * durable ledger for EVERY row, and the dedupe above the fence only records KEPT rows — a duplicate id
 * that a clause REJECTS is fenced again (see the "a rejected id is NOT deduped away" rule), so a burst
 * that repeats one id paid one `getCtmSessionOwnerRow` per copy. The key is the session id, so a frame
 * whose rows are all distinct ids is unchanged by the memo.
 *
 * The memo lives for ONE frame only, so it can never go stale (no global cache, no TTL). A memoized
 * THROW is re-applied on every later use, so the per-row `fenceFault` count is byte-identical to the
 * un-memoized path (the peer still "faults" on each row it is asked about; it is simply not re-invoked).
 *
 * When the peer db exposes the BATCHED read (db.js `getCtmSessionOwnerRows`), the
 * frame's distinct `ids` are prefetched with ONE statement on the first clause-4 consult and that Map
 * answers every later `ledgerOwner(id)`; an id absent from the Map answers the per-id null shape. The
 * prefetch is LAZY (a frame whose rows never reach clause 4 pays nothing) and, if it throws, the frame
 * falls back to the per-id path and the failure is REPORTED (console.warn — never swallowed). With the
 * batch peer unwired (or no `ids`), behaviour is exactly the per-id read above.
 *
 * @param {string[]} [ids] the frame's distinct valid session ids; the batch read's argument.
 * @returns {{localSession: (Function|null), localIdFn: (Function|null), lineageFn: (Function|null),
 *            ledgerFn: (Function|null), localId: () => string, isLineage: (owner: string) => boolean,
 *            ledgerOwner: (id: string) => object}}
 */
function _fenceContext(d, ids) {
  const ctx = {
    localSession: _localSessionLookup(d),
    localIdFn: _localInstanceIdFn(d),
    lineageFn: _ownerLineageFn(d),
    ledgerFn: _ledgerOwnerFn(d),
    ledgerBatchFn: _ledgerOwnerBatchFn(d),
    _localIdState: 0, // 0 = not yet called, 1 = value memoized, 2 = throw memoized
    _localIdValue: '',
    _localIdError: null,
    _lineage: new Map(),
    _ledger: new Map(),
    _ledgerIds: Array.isArray(ids) ? ids : null,
    _ledgerPrefetched: false,
    _ledgerBatched: false,
  };
  // One batched read for the whole frame, lazily on the first clause-4 consult. A throw degrades to
  // the per-id path — clause 4 then faults/passes exactly as it did before the batch existed.
  const prefetchLedger = () => {
    ctx._ledgerPrefetched = true;
    if (!ctx.ledgerBatchFn || !ctx._ledgerIds || ctx._ledgerIds.length === 0) return;
    let map;
    try {
      map = ctx.ledgerBatchFn(ctx._ledgerIds);
    } catch (error) {
      console.warn('[remote-catalog] batched owner-row read failed; falling back to per-id reads:',
        (error && error.message) || error);
      return;
    }
    if (!map || typeof map.forEach !== 'function') return;
    for (const [key, value] of map) ctx._ledger.set(key, { value });
    ctx._ledgerBatched = true;
  };
  // At most one `localIdFn()` invocation per frame; a throw is memoized and re-thrown, never re-run.
  ctx.localId = () => {
    if (ctx._localIdState === 0) {
      ctx._localIdState = 1;
      try { ctx._localIdValue = _string(ctx.localIdFn(), 160); }
      catch (error) { ctx._localIdState = 2; ctx._localIdError = error; }
    }
    if (ctx._localIdState === 2) throw ctx._localIdError;
    return ctx._localIdValue;
  };
  // At most one `lineageFn(owner)` invocation per distinct owner string; a throw is memoized too.
  ctx.isLineage = (owner) => {
    if (ctx._lineage.has(owner)) {
      const cached = ctx._lineage.get(owner);
      if (cached.error) throw cached.error;
      return cached.value;
    }
    let value;
    try { value = ctx.lineageFn(owner); }
    catch (error) { ctx._lineage.set(owner, { error }); throw error; }
    ctx._lineage.set(owner, { value });
    return value;
  };
  // At most one `ledgerFn(id)` invocation per distinct session id per frame; a throw is
  // memoized and re-thrown, exactly like `isLineage` above. With the batch wired, the first consult
  // prefetches the whole frame and every answer comes from that Map (a missing id → the null shape).
  ctx.ledgerOwner = (id) => {
    if (!ctx._ledgerPrefetched) prefetchLedger();
    if (ctx._ledgerBatched) {
      const batched = ctx._ledger.get(id);
      return batched ? batched.value : { exists: false, currentOwner: '' };
    }
    if (ctx._ledger.has(id)) {
      const cached = ctx._ledger.get(id);
      if (cached.error) throw cached.error;
      return cached.value;
    }
    let value;
    try { value = ctx.ledgerFn(id); }
    catch (error) { ctx._ledger.set(id, { error }); throw error; }
    ctx._ledger.set(id, { value });
    return value;
  };
  return ctx;
}

/**
 * The four-clause drop predicate, FIRST MATCH WINS. Each clause is individually guarded:
 * a clause that cannot be evaluated — a throwing peer, or one this process never wired —
 * PASSES the row and counts `fenceFault`, exactly like the relay guard's fail-open. A catalog
 * fault must degrade to "the remote list is slightly wrong", never to "a genuine box session lost
 * its relay/display".
 *
 * `ctx` is an OPTIONAL per-frame context from `_fenceContext` — the peer functions and
 * the two memos, resolved once per `recordSessionList`. Callers that pass no `ctx` (existing direct
 * callers/tests) get one built for this single verdict; verdicts and `faults` are byte-identical
 * either way, only the number of peer invocations differs.
 *
 * @returns {{reason: string|null, faults: string[]}} the clause that dropped the row (null = keep)
 */
function _fenceVerdict(machineId, row, id, d, ctx) {
  const c = ctx || _fenceContext(d);
  const faults = [];
  // Clause 1: the SENDER itself tags the row as a third machine's (the box's own merge marks
  // provenance — lib/remote-machine-catalog.js MACHINE_FIELDS). No peer, so no fault path in
  // practice; the guard is structural.
  try {
    const tag = _string(row.machine, 160);
    if (tag && tag !== machineId) return { reason: 'thirdPartyTag', faults };
  } catch { faults.push('thirdPartyTag'); /* expected: an unreadable row never drops and never throws */ }

  // Clause 2: the row's OWNER names this hub, or an id lineage-linked to it. Identity-based,
  // so it holds for a phantom id that is not (yet) in the sessions Map — the phantom-id case.
  try {
    const owner = _rowOwner(row);
    if (owner) {
      if (!c.localIdFn || !c.lineageFn) faults.push('ownEcho');
      const localId = c.localIdFn ? c.localId() : '';
      if (localId && owner === localId) return { reason: 'ownEcho', faults };
      if (c.lineageFn && c.isLineage(owner) === true) return { reason: 'ownEcho', faults };
    }
  } catch { faults.push('ownEcho'); /* expected: a faulty identity/lineage peer fails OPEN */ }

  // Clause 3: the id is a session THIS instance already holds locally (live or a deferred
  // boot placeholder). The belt to clause 2's braces, and the only clause that can fire for an
  // older box that sends no owner field at all.
  try {
    if (!c.localSession) faults.push('localLive');
    else if (c.localSession(id)) return { reason: 'localLive', faults };
  } catch { faults.push('localLive'); /* expected: a faulty local-lookup fails OPEN */ }

  // Clause 4 (the ENDED-session hole): this hub's durable ledger
  // (ctm_sessions) holds the id as its OWN — owner blank (pre-multi-machine rows are local by
  // definition, db.js:15665 precedent), this instance, or lineage-linked. An ended session is in
  // neither the sessions Map nor startup_tasks, and a file-cloned box lists it with owner fields
  // restamped to ITSELF, so clauses 2 and 3 both miss it. A ledger row owned by the SENDER (a
  // session genuinely transferred to the box) passes — ownership, never origin, decides.
  try {
    if (!c.ledgerFn) faults.push('localLedger');
    else {
      const ledger = c.ledgerOwner(id); // Memoized per id per frame (a throw re-thrown)
      if (ledger && ledger.exists) {
        const owner = _string(ledger.currentOwner, 160);
        if (!owner) return { reason: 'localLedger', faults };
        if (!c.localIdFn || !c.lineageFn) faults.push('localLedger');
        const localId = c.localIdFn ? c.localId() : '';
        if (localId && owner === localId) return { reason: 'localLedger', faults };
        if (c.lineageFn && c.isLineage(owner) === true) return { reason: 'localLedger', faults };
      }
    }
  } catch { faults.push('localLedger'); /* expected: a faulty ledger/identity peer fails OPEN */ }

  return { reason: null, faults };
}

/** The cumulative ingest-fence counters (the pending-client-registry snapshot() shape). */
function ingestFenceCounters() {
  const byMachine = {};
  for (const [machineId, row] of S._fenceCounters) byMachine[machineId] = { ...row };
  return { byMachine, total: { ...S._fenceTotals } };
}

// ---------------------------------------------------------------------------------------------
// Live catalog
// ---------------------------------------------------------------------------------------------

/**
 * Store a box's session list. Exported because the link also calls it for the box's UNSOLICITED
 * `sessions` broadcasts (the box re-broadcasts its list on every session-list change), which is the
 * cheapest possible freshness signal for the hub's sidebar.
 *
 * Rows the SENDER does not own are dropped here (the four clauses, first match wins) and
 * tallied — see `_fenceVerdict` and `ingestFenceCounters()`.
 *
 * `opts.provisional === true` means
 * the SENDER said the list is a partial one — it is still restoring, or it stamped `complete:false`
 * because it withheld rows it could not prove it owns — so it MERGES (a row in the new
 * list replaces its entry by id; an id the existing entry holds and the new list omits is KEPT) instead
 * of replacing. A non-provisional list replaces exactly as before, and `entry.provisional` records which
 * one the entry currently is.
 *
 * @param {object} [opts] `{ provisional: boolean }`.
 * @returns {{rows: Array, byId: Map, fetchedAt: number, ok: true, provisional: boolean,
 *            rejected?: {thirdPartyTag: number, ownEcho: number, localLive: number, localLedger: number, fenceFault: number}}}
 *          `rejected` is present only when at least one counter is non-zero.
 */
function recordSessionList(machineInstanceId, rows, deps = {}, opts = {}) {
  const d = _d(deps);
  const machineId = _string(machineInstanceId, 160);
  const provisional = !!(opts && opts.provisional === true);
  // The wire kind of the frame this list came from — `lib/remote-machine-link-catalog.js`
  // `deliverSessionList` threads it in through `opts` (the caller is the only place that still knows
  // whether a delta was rebuilt into this `sessions`-shaped frame). Diagnostic only; never a row change.
  const delta = !!(opts && opts.delta === true);
  const byId = new Map();
  const clean = [];
  // The fence runs HERE, on the one choke point above every consumer of catalog rows
  // before the id-dedupe ever sees the row. Flag off = the verbatim loop.
  const fencing = _fenceEnabled();
  const rejected = { thirdPartyTag: 0, ownEcho: 0, localLive: 0, localLedger: 0, fenceFault: 0 };
  // The fence's peers and its two memos are resolved ONCE for the whole frame, not per
  // row. Built lazily on the first fenced row, so an empty (or all-invalid) frame resolves nothing —
  // exactly the earlier behaviour. The memo never outlives this call, so it can never go stale. The
  // frame's distinct ids (pure string work, no peer) feed the lazily-built context's batched read.
  let fenceCtx = null;
  const fenceIds = fencing ? _frameSessionIds(Array.isArray(rows) ? rows : []) : null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const id = _string(row.id || row.sessionId, 200);
    // Deduped by ctm session id: the box listing one id twice must not produce two hub rows.
    if (!id || byId.has(id)) continue;
    if (fencing) {
      if (!fenceCtx) fenceCtx = _fenceContext(d, fenceIds);
      const { reason, faults } = _fenceVerdict(machineId, row, id, d, fenceCtx);
      if (faults.length) rejected.fenceFault += faults.length;
      if (reason) {
        rejected[reason] += 1;
        _reportFenceRejection(d, machineId, reason, id);
        continue;
      }
    }
    byId.set(id, row);
    clean.push(row);
  }
  // A PROVISIONAL list never shrinks the catalog. Restore registers sessions one at a time
  // (the box's own boot loop), so a mid-restore list is a SUBSET of the truth — the ids it does not
  // mention are still alive and must survive until a non-provisional list says otherwise.
  const existing = machineId ? S._catalogs.get(machineId) : null;
  if (provisional && existing) {
    for (const row of existing.rows) {
      const id = _string(row.id || row.sessionId, 200);
      if (!id || byId.has(id)) continue;
      byId.set(id, row);
      clean.push(row);
    }
  }
  const entry = { rows: clean, byId, fetchedAt: d.now(), ok: true, provisional };
  // The program-EM diagnostic — read `clean` AFTER the provisional merge (that is the row
  // set this catalog entry now holds) and never change a row. Placed before the entry is published so a
  // log reader and the catalog agree about the frame the line names.
  _reportProgramEmPresence(d, machineId, clean, byId, provisional, delta);
  if (machineId && !provisional) S._nonProvisionalSeen.add(machineId);
  // A NON-provisional list (an empty one included) is the box's real answer, so
  // it becomes the machine's last-good entry and schedules one coalesced atomic write. A provisional
  // (mid-restore) list never reaches the store, exactly as it never reports a first list below.
  if (machineId && !provisional) _noteLastGood(machineId, clean, d);
  if (rejected.thirdPartyTag || rejected.ownEcho || rejected.localLive || rejected.localLedger || rejected.fenceFault) {
    entry.rejected = rejected;
    _bumpFenceCounters(machineId, rejected);
  }
  if (machineId) S._catalogs.set(machineId, entry);
  // The boot timeline's `catalog:<id>` milestone — the FIRST non-provisional ok list
  // this process recorded for the machine, reported once (after the entry is in the catalog, so the
  // reporter can already read it). A provisional (mid-restore) list never reports: it is not a
  // delivered list.
  if (machineId && !provisional && !S._firstListReported.has(machineId)) {
    S._firstListReported.add(machineId);
    _reportFirstList(machineId, clean.length, opts && opts.trigger, d);
  }
  _notifyChanged(d);
  return entry;
}

/**
 * The hub-side diagnostic for the ONE upstream shape a hub list could carry without any
 * line explaining it — a program's TL lanes with the program's EM row missing (every such lane's
 * `program.emSessionId` names an id the SAME frame did not contain, the precondition of the
 * "EM-less program head" incident). Rows are NEVER changed: the line only makes the next occurrence
 * attributable (machine, program, frame kind, size, readiness).
 *
 *   * one `[remote-catalog] program-em-absent …` line per (machine, program) per 60 s — a machine
 *     churning in and out of the shape cannot flood the log (the `_fenceLog` / seed-skip precedent);
 *   * exactly one `[remote-catalog] program-em-present …` line the first list AFTER that carries the EM
 *     again, which then CLEARS the mark (so it fires once per absence, never per list while the EM
 *     stays);
 *   * a list whose EM is present with NO prior absent mark logs nothing.
 *
 * The "was absent" mark (S._emAbsentPrograms) is per (machine, program) module state; the line sink is
 * the current caller's `d.log` through `_lastGoodLog`, and nothing here throws back into the ingest.
 */
function _reportProgramEmPresence(d, machineId, clean, byId, provisional, delta) {
  if (!machineId || !Array.isArray(clean) || clean.length === 0) return;
  S._emAbsentDeps = d;
  const absent = new Map(); // programId -> { em, lanes }
  for (const row of clean) {
    const program = row && typeof row === 'object' ? row.program : null;
    if (!program || String(program.role || '') !== 'tl') continue;
    const em = _string(program.emSessionId, 200);
    if (!em || byId.has(em)) continue; // the EM row IS in this list: nothing to report
    const programId = _string(program.id, 200);
    if (!programId) continue;
    const prior = absent.get(programId);
    if (prior) prior.lanes += 1;
    else absent.set(programId, { em, lanes: 1 });
  }
  for (const [programId, info] of absent) {
    // Remember the mark regardless of the rate limit, so the RETURN leg below can still fire later.
    S._emAbsentPrograms.set(`${machineId}\u0000${programId}`, info.em); /* machine-id-ok: an operator log line / map key, not owner-facing text */
    const line = () => `[remote-catalog] program-em-absent machine=${machineId} program=${programId} em=${info.em.slice(0, 8)}` /* machine-id-ok: an operator log line / map key, not owner-facing text */
      + ` lanes=${info.lanes} rows=${clean.length} provisional=${provisional ? 1 : 0} delta=${delta ? 1 : 0}`;
    S._emAbsentLog.log(`${machineId}\u0000emabsent\u0000${programId}`, line); /* machine-id-ok: an operator log line / map key, not owner-facing text */
  }
  // The return leg: a program marked absent whose EM id this list carries again.
  const machinePrefix = `${machineId}\u0000`; /* machine-id-ok: an operator log line / map key, not owner-facing text */
  for (const [key, em] of [...S._emAbsentPrograms]) {
    if (!key.startsWith(machinePrefix) || !byId.has(em)) continue;
    S._emAbsentPrograms.delete(key);
    _lastGoodLog(d, 'warn', `[remote-catalog] program-em-present machine=${machineId} program=${key.slice(machinePrefix.length)} em=${em.slice(0, 8)}`); /* machine-id-ok: an operator log line / map key, not owner-facing text */
  }
}

/** Test seam: drop the program-EM diagnostic's per-(machine, program) marks (the limiter window is
 * deliberately left alone, exactly like the fence logger's — it only ever suppresses a duplicate line). */
function _resetProgramEmDiagnostics() {
  S._emAbsentPrograms.clear();
}

/**
 * Report the first non-provisional list of this process through the wired
 * `onFirstList` peer. REPORT-and-continue (never a throw): the milestone observer must never fail the
 * ingest, and `onFirstList` is absent in every unit test that does not wire one.
 */
function _reportFirstList(machineId, rowCount, trigger, d) {
  const onFirstList = _peer('onFirstList', d);
  if (typeof onFirstList !== 'function') return;
  try {
    onFirstList(machineId, rowCount, S.catalogWatch.FETCH_TRIGGERS.includes(_string(trigger, 40)) ? _string(trigger, 40) : 'other');
  } catch (error) {
    _report(d, `onFirstList failed: ${error?.message || error}`);
  }
}

/**
 * Ask the hub to re-broadcast its session list (the wired `onChange` peer: the DEBOUNCED
 * broadcastSessionList). Cheap to over-call: an unchanged merge has an unchanged signature, so the
 * broadcast is elided.
 *
 * The fan-out is COALESCED — arming one 250 ms timer if none is armed, and the timer
 * runs the fan-out ONCE. A box re-broadcasting its list on every session change (and every sweep that
 * flips a machine's health) otherwise runs `_onRemoteMachineCatalogChanged` → the owner-asks `_publish`
 * (a full `remoteRows` rebuild + `JSON.stringify`) and a broadcast request PER FRAME.
 *
 * Only the FAN-OUT coalesces: `recordSessionList` still records every frame (`_catalogs`,
 * `_lastGood`), so no list is dropped — a frame that arrives while the timer is armed simply rides the
 * pending fan-out. Timer state is module state (`S._catalogChangeTimer`) so `_resetForTests` can
 * cancel it (`_cancelCatalogChange`).
 */
function _notifyChanged(d) {
  if (S._catalogChangeTimer) return; // coalesced: at most one fan-out per CATALOG_CHANGE_COALESCE_MS
  const schedule = d && typeof d.setTimeoutFn === 'function' ? d.setTimeoutFn : global.setTimeout;
  try {
    S._catalogChangeTimer = schedule(() => {
      S._catalogChangeTimer = null;
      _fireChanged(d);
    }, CATALOG_CHANGE_COALESCE_MS);
    // An unref'd timer never holds the process open (the fan-out is best-effort: the next frame,
    // sweep or broadcast re-arms it).
    if (S._catalogChangeTimer && typeof S._catalogChangeTimer.unref === 'function') S._catalogChangeTimer.unref();
  } catch (error) {
    S._catalogChangeTimer = null;
    _report(d, `catalog change schedule failed: ${error?.message || error}`);
  }
}

/**
 * The one fan-out the coalesced timer runs: resolve the wired `onChange` peer and call it once.
 * REPORT-and-continue (never throw): a faulty observer must never fail the ingest that armed it.
 * Kept separate from `_notifyChanged` so the arming path can never re-arm from inside the callback.
 */
function _fireChanged(d) {
  const onChange = _peer('onChange', d);
  if (typeof onChange !== 'function') return;
  try { onChange(); } catch (error) { _report(d, `onChange failed: ${error?.message || error}`); }
}

/** The remote half of the last merge ('' with zero machines) — see _lastMergeSignature. */
function lastMergeSignature() {
  return S._lastMergeSignature;
}

function catalogFor(machineInstanceId) {
  return S._catalogs.get(_string(machineInstanceId, 160)) || null;
}

/** The ids the latest catalog holds for a registered machine (a Set; empty when never fetched). */
function catalogSessionIds(machineInstanceId) {
  const entry = catalogFor(machineInstanceId);
  return entry ? new Set(entry.byId.keys()) : new Set();
}

/**
 * The LISTED-session index — this hub's own
 * sessions plus every box's LIVE catalog rows — scanned by session-id PREFIX. A caller that mistyped
 * one hex character of a 36-char uuid gets its near-misses NAMED instead of a flat miss (an
 * observed reply: only `session_not_found: no session … on <box> (miss), <box> (miss)`).
 *
 * LISTED only, by design: the local session list plus `_catalogs[*].byId` — every listed box
 * session is already in memory, so no pool-wide DB scan and no fan-out per ref. An ARCHIVED session
 * (listed nowhere) still needs its full uuid.
 *
 * @param {string} prefix lowercase hex, `-` allowed at uuid group boundaries; the caller
 *   (lib/hub-bridge-ops.js `resolveSessionRef`) guarantees >= 8 hex chars.
 * @param {{limit?: number}} [options]
 * @returns {Array<{id: string, title: string, machineInstanceId: string, machineName: string}>} at
 *   most `limit` rows: this hub's own sessions first, then remote rows by machine display name, then
 *   id. A local row carries '' for both machine fields (the client never has to guess).
 */
function findListedSessionsByIdPrefix(prefix, { limit = 5 } = {}, deps = {}) {
  const d = _d(deps);
  const needle = _string(prefix, 64).toLowerCase();
  if (!needle) return [];
  const cap = Number.isFinite(Number(limit)) ? Math.max(0, Math.trunc(Number(limit))) : 5;
  const seen = new Set();
  const local = [];
  try {
    // Same peer resolution as `_localSessionLookup`/`localSession`, but the LIST (id + title) rather
    // than a membership test — a local id always wins the dedupe below.
    const listFn = typeof d.localSessions === 'function' ? d.localSessions : _peer('localSessions', d);
    const rows = typeof listFn === 'function' ? listFn() : null;
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = _string(row && row.id, 200);
      if (!id || seen.has(id) || !id.toLowerCase().startsWith(needle)) continue;
      seen.add(id);
      local.push({ id, title: _string(row && row.title, 200), machineInstanceId: '', machineName: '' });
    }
  } catch (error) {
    // REPORT: an unwired/faulty local list must not hide the box rows a caller could still match.
    _report(d, `findListedSessionsByIdPrefix: local session list unavailable: ${error?.message || error}`);
  }
  const remote = [];
  for (const [machineId, entry] of S._catalogs) {
    if (!entry || !(entry.byId instanceof Map)) continue;
    // The SAME registration rule as getMirrorSessionMachine (~line 745): a machine whose
    // registry row is gone or disabled claims no session, so its stale catalog rows never answer.
    const machine = _findMachine(machineId, d);
    if (!machine || machine.enabled === false) continue;
    const machineName = _string(machine.displayName, 200);
    for (const [rawId, row] of entry.byId) {
      const id = _string(rawId, 200);
      if (!id || seen.has(id) || !id.toLowerCase().startsWith(needle)) continue;
      seen.add(id); // local first, then the first machine to list the id
      remote.push({
        id,
        title: _string(row && (row.title || row.name), 200),
        machineInstanceId: _string(machineId, 160),
        machineName,
      });
    }
  }
  remote.sort((a, b) => (a.machineName === b.machineName
    ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    : (a.machineName < b.machineName ? -1 : 1)));
  return local.concat(remote).slice(0, cap);
}

/** Is this a multi-machine install at all? The sessions frame carries `machinesPending` ONLY
 *  then — zero registered machines keeps the payload byte-identical to the single-machine one. */
function hasEnabledMachines(deps = {}) {
  return _enabledMachines(_d(deps)).length > 0;
}

/**
 * How many ENABLED machines have delivered NO session list since this hub booted.
 *
 * Their ids CAN still arrive (the machine sweep + catalog fetch land seconds to a minute after a hub
 * restart), so a client restoring a `tab_order` that names one must not treat the id as dropped. A
 * machine that delivered ONCE is settled — its ids were classified — even if it later drops, and
 * health is deliberately irrelevant: an unreachable or still-'unknown' box that has never answered
 * is exactly the pending case (its ids are the ones the client is waiting for).
 */
function catalogPendingCount(deps = {}) {
  const d = _d(deps);
  let pending = 0;
  for (const machine of _enabledMachines(d)) {
    const id = _string(machine.instanceId, 160);
    if (!id) continue;
    const entry = S._catalogs.get(id);
    // A provisional-only entry is still pending — the box answered mid-restore, so its ids are
    // exactly the ones the client is waiting for. An entry that ever held a non-provisional list is
    // settled, even if a later provisional list flipped the flag back.
    if (!entry || (entry.provisional === true && !S._nonProvisionalSeen.has(id))) pending += 1;
  }
  return pending;
}

/**
 * Fetch one machine's LIVE session list over the machine link.
 *
 * Never throws and never rejects: an unreachable box, a missing credential or a link that never
 * answers all resolve to `{ok:false}` and leave the previous catalog (if any) in place, which is
 * what degrades a dropped box to its sync-mirror look instead of emptying the sidebar.
 *
 * `opts.trigger` (default 'other') is counters-only — it names WHY this list was asked
 * for, so the hub can show how many full lists it still solicits per cause.
 */
async function fetchCatalog(machineOrId, deps = {}, opts = {}) {
  const d = _d(deps);
  const trigger = _string(opts && opts.trigger, 40) || 'other';
  const startedAt = _nowMs(d);
  let result;
  try {
    result = await _fetchCatalogInner(machineOrId, d, trigger);
  } catch (error) {
    // REPORT via the return value; the caller (a sweep or a fire-and-forget hook) decides.
    _report(d, `catalog fetch failed: ${error?.message || error}`);
    result = { ok: false, code: 'machine_unreachable', error: _string(error?.message || error, 300) };
  }
  // Instrument: ONE line per COMPLETED fetch, whatever its outcome — the seed is what the
  // wake census reads when a box's sessions were parked while its live list was already on the wire.
  _logSeed(d, {
    id: _string((result && result.machineInstanceId) || (typeof machineOrId === 'object' && machineOrId ? machineOrId.instanceId : machineOrId), 160),
    trigger,
    ok: !!(result && result.ok),
    rows: Number((result && result.rowCount) || 0) || 0,
    ms: _nowMs(d) - startedAt,
    restoring: !!(result && result.restoring),
  });
  return result;
}

/** The hub clock in ms for the fetch instrument (`deps.now` is the injectable clock everywhere else). */
function _nowMs(d) {
  try { return Number(typeof d.now === 'function' ? d.now() : Date.now()) || 0; } catch { return 0; /* expected: a faulty clock never breaks a fetch */ }
}

/** The one-line seed record. The module's own log dep, else its report path. */
function _logSeed(d, { id, trigger, ok, rows, ms, restoring }) {
  const line = `[remote-catalog] seed id=${id} trigger=${trigger} ok=${ok ? 1 : 0} rows=${rows} ms=${Math.max(0, Math.round(ms))} restoring=${restoring ? 1 : 0}`;
  try {
    if (d.log && typeof d.log.log === 'function') d.log.log(line);
    else _report(d, line);
  } catch { /* expected: an injected log that throws must not fail a fetch */ }
}

function _logSeedSkipped(d, { id, reason, kind, health }) {
  try {
    const now = Number(typeof d.now === 'function' ? d.now() : Date.now()) || 0;
    const key = `${id}\u0000${reason}`;
    const last = S._seedSkippedAt.get(key);
    if (last !== undefined && now - last < SEED_SKIP_WINDOW_MS) return;
    S._seedSkippedAt.set(key, now);
    const line = `[remote-catalog] seed-skipped id=${id} reason=${reason} kind=${kind} health=${health}`;
    if (d.log && typeof d.log.log === 'function') d.log.log(line);
    else _report(d, line);
  } catch { /* expected: an injected log/clock that throws must not fail the link hook */ }
}

/** `fetchCatalog`'s body: the gates, the link round-trip and the ingest. Never throws (see above). */
async function _fetchCatalogInner(machineOrId, d, trigger) {
  const row = machineOrId && typeof machineOrId === 'object' ? machineOrId : _findMachine(machineOrId, d);
  if (!row) return { ok: false, code: 'machine_unknown' };
  const machineId = _string(row.instanceId, 160);
  if (!machineId) return { ok: false, code: 'machine_unknown' };
  if (row.enabled === false) return { ok: false, code: 'machine_disabled' };
  // A connected hub link reaches the row whatever its health — the fetch then runs over
  // that link. An unreachable row with NO link still fails as before.
  if (!isReachableMember(row)) return { ok: false, code: 'machine_unreachable' };
  // Counted HERE — the list is being asked of a reachable machine, even if the link
  // below turns out to be unwired (the sweep still decided to fetch).
  S.catalogWatch.noteFetch(trigger);
  const link = _peer('link', d);
  if (!link || typeof link.openLink !== 'function' || typeof link.requestSessionList !== 'function') {
    // Degraded, never a throw: an unwired catalog must not break a create/sweep caller.
    return { ok: false, code: 'machine_unreachable', error: 'catalog_link_not_wired' };
  }
  const opened = link.openLink(row, d);
  if (!opened) return { ok: false, code: 'machine_unreachable' };
  const reply = await link.requestSessionList(opened, d);
  if (!reply || !reply.ok) {
    return { ok: false, code: (reply && reply.code) || 'machine_unreachable', error: (reply && reply.error) || '' };
  }
  const entry = recordSessionList(machineId, reply.rows, d, { provisional: !!reply.frame && (reply.frame.restoring === true || reply.frame.complete === false), trigger });
  return {
    ok: true, machineInstanceId: machineId, rowCount: entry.rows.length, fetchedAt: entry.fetchedAt,
    // The reply's own readiness bit, carried out so the seed line can name it.
    restoring: reply.frame?.restoring === true,
  };
}

/**
 * The probe-sweep hook (lib/hosted-sync-worker.js, where the sweep result is available — never a
 * second timer). The ORCHESTRATION lives in lib/remote-machine-catalog-watch.js,
 * which is pure-DI and requires nothing; this is the thin wrapper that hands it this
 * module's readers, its notifier, its reporter and the scope helpers.
 *
 * `deps.ambientTargetIds` is the ADMITTED-target scope. An OMITTED selector keeps the existing
 * unrestricted sweep contract; a PRESENT selector — including `[]` — is the scope, and `[]` is ZERO
 * dials, watches and dispatches. Explicit per-machine `fetchCatalog`/`onLinkReady` stay unscoped.
 *
 * `deps.trigger` (`FETCH_TRIGGERS`, default `'sweep'`) rides the same copy into the
 * watch policy, so the harness counts a readiness kick's fetches apart from the periodic ticks.
 *
 * @returns {Promise<{ok: true, refreshed: number, skipped: number, results: object[]}>}
 */
function refreshAll(deps = {}) {
  const d = _d(deps);
  return S.catalogWatch.refreshScoped(_watchDeps(d));
}

/**
 * The PERIODIC entry point — `refreshAll`'s sweep and the hub-bridge mesh
 * reconcile call THIS instead of `fetchCatalog`. It sends nothing while the machine's catalog entry is
 * a delivered list AND its control link's stream is current; the explicit-fresh callers (hello,
 * create, kill, bridge miss) keep calling `fetchCatalog`. Deps resolve exactly as `fetchCatalog`'s.
 */
function refreshIfStale(machineOrId, opts = {}, deps = {}) {
  const d = _d(deps);
  return S.catalogWatch.refreshIfStale(machineOrId, opts, _watchDeps(d));
}

/**
 * The watch policy's deps — the link peer, this module's readers,
 * the fetch it delegates back to, the change notifier and reporter the sweep uses, and the two pure
 * ambient-scope helpers. A copy, so nothing the watch module does writes back into the caller's deps;
 * every key is optional to the watch module, which degrades to today's behaviour without it.
 *
 * `holdFor` is lib/machine-planned-restart.js's own exported reader, so the watch policy
 * can tell a `restarting` row this process is still holding (never dialled) from a persisted one whose
 * hold died with a previous hub process (dialled, so the box's `hello` can end it). Passing the real
 * function — not a wrapper — is the wiring the test asserts.
 */
function _watchDeps(d) {
  return Object.assign({}, d, {
    link: _peer('link', d),
    catalogFor,
    fetchCatalog,
    machineRows,
    enabledMachines: _enabledMachines,
    notifyChanged: _notifyChanged,
    report: (message) => _report(d, message),
    resolveAmbientTargetIds: S.resolveAmbientTargetIds,
    isAmbientTargetAllowed: S.isAmbientTargetAllowed,
    holdFor: S.plannedRestart.holdFor,
  });
}
exports._peer = _peer;
exports._string = _string;
exports._productionDeps = _productionDeps;
exports._localSessionLookup = _localSessionLookup;
exports._localInstanceIdFn = _localInstanceIdFn;
exports._ownerLineageFn = _ownerLineageFn;
exports._ledgerOwnerFn = _ledgerOwnerFn;
exports._localMirrorLookup = _localMirrorLookup;
exports._d = _d;
exports._dropHealthSubscription = _dropHealthSubscription;
exports._ensureHealthSubscription = _ensureHealthSubscription;
exports._report = _report;
exports._lastGoodEnabled = _lastGoodEnabled;
exports._lastGoodPath = _lastGoodPath;
exports._lastGoodLog = _lastGoodLog;
exports._cappedRows = _cappedRows;
exports._noteLastGood = _noteLastGood;
exports._scheduleLastGoodWrite = _scheduleLastGoodWrite;
exports._writeLastGoodFile = _writeLastGoodFile;
exports._registryIdsOrNull = _registryIdsOrNull;
exports.loadLastGood = loadLastGood;
exports.lastGoodFor = lastGoodFor;
exports.renameLastGoodKey = renameLastGoodKey;
exports._cancelLastGoodWrite = _cancelLastGoodWrite;
exports._cancelCatalogChange = _cancelCatalogChange;
exports.machineRows = machineRows;
exports._enabledMachines = _enabledMachines;
exports._findMachine = _findMachine;
exports.isLocalOwnerId = isLocalOwnerId;
exports.machineTagInputs = machineTagInputs;
exports._fenceEnabled = _fenceEnabled;
exports._rowOwner = _rowOwner;
exports._bumpFenceCounters = _bumpFenceCounters;
exports._reportFenceRejection = _reportFenceRejection;
exports._fenceVerdict = _fenceVerdict;
exports._fenceContext = _fenceContext;
exports.ingestFenceCounters = ingestFenceCounters;
exports.recordSessionList = recordSessionList;
exports._reportProgramEmPresence = _reportProgramEmPresence;
exports._resetProgramEmDiagnostics = _resetProgramEmDiagnostics;
exports._reportFirstList = _reportFirstList;
exports._notifyChanged = _notifyChanged;
exports._fireChanged = _fireChanged;
exports.CATALOG_CHANGE_COALESCE_MS = CATALOG_CHANGE_COALESCE_MS;
exports.lastMergeSignature = lastMergeSignature;
exports.catalogFor = catalogFor;
exports.catalogSessionIds = catalogSessionIds;
exports.findListedSessionsByIdPrefix = findListedSessionsByIdPrefix;
exports.hasEnabledMachines = hasEnabledMachines;
exports.catalogPendingCount = catalogPendingCount;
exports.fetchCatalog = fetchCatalog;
exports._nowMs = _nowMs;
exports._logSeed = _logSeed;
exports._logSeedSkipped = _logSeedSkipped;
exports._fetchCatalogInner = _fetchCatalogInner;
exports.refreshAll = refreshAll;
exports.refreshIfStale = refreshIfStale;
exports._watchDeps = _watchDeps;
