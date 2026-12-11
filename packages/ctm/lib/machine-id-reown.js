'use strict';

// The STORED-REFERENCE re-own pass.
//
// WHY. lib/machine-identity-continuity.js records the PROVEN old -> new mapping (`machine_id_aliases`)
// and `successorRekey` re-keys only three CURRENT-OWNER pointer columns. Everything else that names a
// machine id — a session's owner, its execution host, a lease holder, a session-ask's target, a folder
// / prompt owner, session-group membership — kept naming the DEAD id. Thousands of
// `ctm_sessions.current_owner_instance_id` rows still said `ctm-0000-3456-abcdef` after the box
// re-minted to `ctm-0000-3456`, so every hub drew a SECOND, unreachable machine and owner-ask
// cards painted a red "can't reach" line while the box was up.
//
// WHAT THIS DOES. For every proven alias whose `successorId` is a plausible instance id
// (`isInstanceIdShape` — well-formed AND not member-key-shaped) and whose `priorId !== successorId`,
// rewrite every RE-OWN column that
// holds `priorId` to `successorId`, in batches of <= 500 rows, and fold the prior id in the two JSON
// caches through their OWNING writers. Idempotent: a second run matches 0 rows and changes nothing.
//
// WHAT IT DELIBERATELY DOES NOT DO. It never touches a HISTORY column (below). Sync cursors, high
// water marks, version vectors and write origins are keyed by the id that WROTE the row; rewriting
// them would corrupt replication (a cursor would claim a machine already delivered rows it did not
// deliver). `origin_instance_id` on ctm_sessions/agent_sessions/synced_entities is exactly that kind
// of column — lib/sync* and lib/population* read it as "which machine originated this write", never
// as "which machine owns this now" — so it stays.
//
// THIS IS A LEAF over the shape grammar and the flag reader; every cache write goes through the owning
// module's own writer (lib/remote-machine-catalog/parts/02-last-good.js `renameLastGoodKey`,
// lib/machine-registry/state `renameTrustEntry`). It is consulted from lib/machine-successor.js (the
// boot repair and the probe re-key), never the other way round, so it closes no `lib/**` cycle.

const path = require('node:path');
const flags = require('./env-flags');
const { isInstanceIdShape } = require('./instance-id-shape');
// A leaf (`module.exports = Object.create(null)`): lib/hub-bridge-peer.js binds `renameTrustEntry` onto
// it at load, so reading it here reaches the trust writer without the hub-bridge-peer closure.
const machineRegistryState = require('./machine-registry/state');

// Rows per UPDATE statement. The brief's own bound; a second run over an already-re-keyed store runs
// exactly one no-op statement per column.
const BATCH_SIZE = 500;

// --- THE COLUMN CLASSIFICATION TABLE ---
//
// RE-OWN — the column names the machine that owns / holds / hosts / targets the thing TODAY, so a
// proven alias moves it. One reason per column. Table -> columns.
const REOWN_COLUMNS = Object.freeze({
  ctm_sessions: Object.freeze([
    'current_owner_instance_id', // the machine that owns the session right now (a fleet responsibility)
    'execution_host_instance_id', // the machine whose PTY executes the session today
  ]),
  resource_leases: Object.freeze([
    'holder_instance_id', // the machine holding the lease right now (renewed by the holder)
  ]),
  synced_entities: Object.freeze([
    'current_owner_instance_id', // the machine that owns the mirrored entity right now
  ]),
  startup_tasks: Object.freeze([
    'current_owner_instance_id', // the machine that owns the session's startup task right now
  ]),
  session_asks: Object.freeze([
    'to_machine_instance_id', // the machine an ask/reply is aimed AT (a live target, not history)
  ]),
  folders: Object.freeze([
    'current_owner_instance_id', // the machine that owns the folder right now
  ]),
  prompts: Object.freeze([
    'current_owner_instance_id', // the machine that owns the prompt right now
  ]),
  session_group_members: Object.freeze([
    'machine', // the machine a session belongs to in a group (same op lib/machine-successor.js
    // `rekeyMachineReferences` already applies; re-applying it here is idempotent and keeps ONE list)
  ]),
});

// HISTORY — records which id ORIGINATED a historical write, or a sync cursor / version vector keyed by
// the writer's id. NEVER rewritten: replication correctness depends on the id that wrote the row.
// Listed for the reader; the writer skips every column not in REOWN_COLUMNS, so this table is
// documentation, not a second switch.
const HISTORY_COLUMNS = Object.freeze({
  ctm_sessions: Object.freeze(['origin_instance_id']), // the id that originated the session row (sync)
  agent_sessions: Object.freeze(['origin_instance_id']), // the writer id of a session mirror (sync)
  synced_entities: Object.freeze(['origin_instance_id']), // sync cursor identity for the entity
  startup_tasks: Object.freeze(['origin_instance_id']), // historical write origin
  runtime_tasks: Object.freeze(['origin_instance_id']), // runtime-kernel history
  running_tasks: Object.freeze(['origin_instance_id']), // runtime-kernel history
  sync_applied: Object.freeze(['source_instance_id']), // an applied-sync receipt (idempotency key)
  sync_hwm: Object.freeze(['source_instance_id']), // a high-water mark per source — rewriting corrupts
  sync_id_map: Object.freeze(['origin_instance_id']), // local<->remote id map (replication identity)
  sync_outbox: Object.freeze(['source_instance_id']), // queued outbound write origin
  sync_outbox_peer_hwm: Object.freeze(['peer_instance_id']), // per-peer send high-water mark
  sync_peer_conflicts: Object.freeze(['source_instance_id']), // conflict record for a source
  sync_transcript_replicas: Object.freeze(['instance_id']), // where a shipped transcript landed
  workspace_bindings: Object.freeze(['host_instance_id']), // the host that created the binding
  instance_lineage: Object.freeze(['prior_instance_id', 'new_instance_id']), // the lineage chain itself
  population_history_entries: Object.freeze(['origin_instance_id']), // population history
  pool_config_registers: Object.freeze(['origin_instance_id']), // config register provenance
});

function _id(value) {
  return String(value == null ? '' : value).trim();
}

function _report(err) {
  try {
    console.warn(`[machine-reown] ${(err && err.message) || err}`);
  } catch {
    // expected: a logging fault never fails the re-own pass
  }
}

/** The re-own switch (`CTM_MACHINE_ALIAS_REOWN`, default ON). A flag-registry fault keeps the ON default. */
function _enabled(env) {
  try {
    return flags.machineAliasReownEnabled(env) !== false;
  } catch {
    // expected: a flag-registry fault must not silently stop re-owning a proven alias — ON stands
    return true;
  }
}

/**
 * The caller's core handle: its db module's `getDomainDb('core')`, its `getDb()`, or a raw handle.
 * Mirrors lib/machine-successor.js `_resolveCoreDb` (kept local so this stays a leaf). Never throws.
 */
function _resolveCoreHandle(db) {
  if (!db || typeof db !== 'object') return null;
  try {
    if (typeof db.getDomainDb === 'function') return db.getDomainDb('core') || null;
    if (typeof db.getDb === 'function') return db.getDb() || null;
  } catch {
    // expected: a module mid-boot, or a test double without a handle — no core db to write
    return null;
  }
  return typeof db.prepare === 'function' ? db : null;
}

/** The absolute last-good store path a caller's `dataDir`/`catalogPath` names, or '' to use the wired one. */
function _resolveLastGoodPath({ dataDir, catalogPath }) {
  try {
    if (catalogPath) return path.resolve(String(catalogPath));
    if (dataDir) return path.join(path.resolve(String(dataDir)), 'remote-catalog-last-good.json');
  } catch {
    // expected: an unreadable dir names no store — the owning writer falls back to its wired path
  }
  return '';
}

/** Does `handle` carry `table`? (An ensure-only table a database never created is not re-keyed.) */
function _hasTable(handle, table) {
  try {
    return !!handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    // expected: a non-sqlite double answers no schema — read it as "no table to re-key"
    return false;
  }
}

/** Does `handle` carry `table.column`? PRAGMA-guarded so an older schema is a clean no-op. */
function _hasColumn(handle, table, column) {
  try {
    const rows = handle.prepare(`PRAGMA table_info(${table})`).all();
    return rows.some((row) => _id(row && row.name) === column);
  } catch {
    // expected: an unresolvable PRAGMA names no column — nothing to re-key
    return false;
  }
}

/**
 * Re-key ONE column (`table.column`) from `fromId` to `toId`, in batches of <= 500 rows, and return
 * the number of rows changed. A table/column that does not exist is a clean 0. `rowid` batching falls
 * back to one whole-column UPDATE for a WITHOUT ROWID table (none in the map today). Idempotent: rows
 * already carrying `toId` no longer match `fromId`, so a second run changes 0.
 */
function _reownColumn(handle, table, column, fromId, toId) {
  if (!_hasTable(handle, table) || !_hasColumn(handle, table, column)) return 0;
  let changed = 0;
  try {
    const batch = handle.prepare(
      `UPDATE ${table} SET ${column} = ? WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${column} = ? LIMIT ${BATCH_SIZE})`,
    );
    for (;;) {
      const n = batch.run(toId, fromId).changes || 0;
      changed += n;
      if (n < BATCH_SIZE) break;
    }
    return changed;
  } catch (error) {
    // A WITHOUT ROWID table (or an exotic build) has no `rowid`: fall back to one whole-column UPDATE.
    try {
      return handle.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(toId, fromId).changes || 0;
    } catch (fallbackError) {
      _report(new Error(`re-own ${table}.${column} failed: ${(fallbackError && fallbackError.message) || fallbackError}`));
      return 0;
    }
  }
}

/**
 * Re-key `session_group_members.machine` through lib/machine-successor.js's OWN writer
 * (`rekeyGroupMembers` — DROP the row the successor already holds for the same session, then MOVE the
 * rest, in one transaction). Reusing that writer is what keeps ONE list: a plain `_reownColumn` move
 * would hit the (machine, ctm_session_id) primary key whenever both ids hold the same session. Late-
 * bound so this module stays a leaf; a handle without the table, or an unloaded writer, is a clean 0.
 */
function _reownGroupMembers(handle, fromId, toId) {
  const writer = machineRegistryState.rekeyGroupMembers; // bound by lib/machine-successor.js at load
  if (typeof writer !== 'function') return 0;
  try {
    return writer(handle, fromId, toId) || 0;
  } catch (error) {
    _report(new Error(`re-own session_group_members.machine failed: ${(error && error.message) || error}`));
  }
  return 0;
}

/**
 * Fold `priorId` into `successorId` in the two machine-keyed JSON caches, through each cache's OWN
 * writer — never by editing a file directly. Returns the number of caches changed (0 or 1 per cache).
 * Each writer is read LATE-BOUND so an unloaded owning module is simply "that cache moved nothing".
 */
async function _reownCaches({ priorId, successorId, renameLastGood, state, dataDir, catalogPath }) {
  let caches = 0;
  // last-good session mirror (keyed by machine id). A caller may inject a plain renamer (a test); the
  // production path reads the writer lib/remote-machine-catalog/parts/02-last-good.js BOUND onto the
  // shared state leaf at load — never a `require` edge, which would close a lib cycle. That writer
  // LOADS the store first (the pass may run at boot before the catalog wired its own load).
  try {
    if (typeof renameLastGood === 'function') {
      if (renameLastGood(priorId, successorId)) caches += 1;
    } else {
      const reownLastGood = machineRegistryState.reownLastGoodKey;
      if (typeof reownLastGood === 'function') {
        const lastGoodPath = _resolveLastGoodPath({ dataDir, catalogPath });
        if (await reownLastGood(priorId, successorId, lastGoodPath ? { lastGoodPath } : {})) caches += 1;
      }
    }
  } catch (error) {
    _report(new Error(`last-good rename ${priorId} -> ${successorId} failed: ${(error && error.message) || error}`));
  }
  // hub-bridge trust entry (bound onto the machine-registry state object by lib/hub-bridge-peer.js).
  const renameTrustEntry = state && typeof state.renameTrustEntry === 'function' ? state.renameTrustEntry : null;
  if (typeof renameTrustEntry === 'function') {
    try {
      if (await renameTrustEntry(priorId, successorId)) caches += 1;
    } catch (error) {
      _report(new Error(`trust rename ${priorId} -> ${successorId} failed: ${error?.message || error}`));
    }
  }
  return caches;
}

/** The durable alias rows through the owner surface, or `[]` when the surface (or op) is unavailable. */
async function _readAliases(db) {
  if (!db || typeof db.hubRoleStoreMutate !== 'function') return [];
  try {
    const result = await db.hubRoleStoreMutate('aliasList', {});
    return result && Array.isArray(result.aliases) ? result.aliases : [];
  } catch (error) {
    _report(new Error(`alias list failed: ${(error && error.message) || error}`));
    return [];
  }
}

/**
 * The ONE re-own pass. For every alias whose `successorId` is a plausible instance id
 * (`isInstanceIdShape`) and whose `priorId !== successorId`, rewrite every RE-OWN column that holds
 * `priorId` to `successorId`
 * (batched, idempotent) and fold the two JSON caches. Never throws; a store that cannot be reached
 * degrades to "nothing moved". Each alias it acts on logs exactly one line:
 *
 *   [machine-reown] prior=<id> successor=<id> rows=<n> tables=<k> caches=<m>
 *
 * @param {{db?:object, aliases?:object[], log?:Function, env?:object, renameLastGood?:Function,
 *          state?:object}} [args]
 *   `db` is the owner surface (a module exposing `hubRoleStoreMutate`, or a raw core handle);
 *   `aliases` overrides the durable read (a caller that just recorded one); `log` is the sink.
 * @returns {Promise<{ok:boolean, disabled?:boolean, rows:number, tables:number, caches:number, aliases:number}>}
 */
async function reownAliasedReferences(args = {}) {
  const log = typeof args.log === 'function' ? args.log : (line) => console.log(line);
  if (!_enabled(args.env)) return { ok: true, disabled: true, rows: 0, tables: 0, caches: 0, aliases: 0 };
  const db = args.db || null;
  const handle = _resolveCoreHandle(db);
  const state = args.state || machineRegistryState;
  const aliases = Array.isArray(args.aliases) ? args.aliases : await _readAliases(db);
  let rows = 0;
  let tables = 0;
  let caches = 0;
  let acted = 0;
  for (const alias of aliases) {
    const priorId = _id(alias && alias.priorId);
    const successorId = _id(alias && alias.successorId);
    if (!priorId || !successorId || priorId === successorId) continue;
    // A successor that is not a plausible instance id (a member-key-shaped string) names no machine to
    // move a reference to — refuse, writing nothing (the same guard the alias writer applies).
    // isInstanceIdShape, not isWellFormedInstanceId: the grammar alone ADMITS a base64url member key.
    if (!isInstanceIdShape(successorId)) continue;
    acted += 1;
    let aliasRows = 0;
    let aliasTables = 0;
    if (handle) {
      for (const [table, columns] of Object.entries(REOWN_COLUMNS)) {
        for (const column of columns) {
          // `session_group_members.machine` goes through machine-successor's OWN writer (drop-dup then
          // move) so the two modules carry ONE list, not a second, primary-key-colliding UPDATE.
          const n = table === 'session_group_members' && column === 'machine'
            ? _reownGroupMembers(handle, priorId, successorId)
            : _reownColumn(handle, table, column, priorId, successorId);
          if (n > 0) {
            aliasRows += n;
            aliasTables += 1;
          }
        }
      }
    }
    const aliasCaches = await _reownCaches({
      priorId, successorId, renameLastGood: args.renameLastGood, state,
      dataDir: args.dataDir, catalogPath: args.catalogPath,
    });
    rows += aliasRows;
    tables += aliasTables;
    caches += aliasCaches;
    try {
      log(`[machine-reown] prior=${priorId} successor=${successorId} rows=${aliasRows} tables=${aliasTables} caches=${aliasCaches}`);
    } catch {
      // expected: a logging fault never fails the re-own pass
    }
  }
  return { ok: true, rows, tables, caches, aliases: acted };
}

/**
 * The COLUMN CLASSIFICATION, exported so `tests/machine-id-reown.test.js` — and the
 * manifest gate — can prove the re-own reach without reading this file's source. Frozen; never mutated.
 */
const COLUMN_CLASSIFICATION = Object.freeze({
  reown: REOWN_COLUMNS,
  history: HISTORY_COLUMNS,
});

module.exports = {
  reownAliasedReferences,
  COLUMN_CLASSIFICATION,
  BATCH_SIZE,
  _resolveCoreHandle,
};
