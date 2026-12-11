'use strict';

// The coordinator's READ surface over the box-DB replicas.
//
// WHAT IT ANSWERS. "How fresh is box X's copy of each DB, and can I open it?" — the ledger the
// receiver writes into `box_db_replica_state` plus one read-only SQLite handle per
// (box_uuid, db_name) replica file at `<dataDir>/box-replicas/<box_uuid>/<db_name>`.
//
// THE TWO ENTRY POINTS.
//   * `listReplicas({ db, dataDir, nowMs })` -> one row per (box_uuid, db_name). A box that has ANY
//     state row lists ALL FIVE `REPLICA_DBS` names: a db with no row is reported with
//     `outcome: 'missing'` (the red line on the live check), NOT dropped. Times are the ledger's
//     own integer ms: `as_of_ms` is the box-clock snapshot, `applied_at_ms` the coordinator
//     clock, and `age_ms = nowMs - as_of_ms` is computed here — nothing reads or writes a TEXT
//     datetime for freshness.
//   * `openReplica(boxUuid, dbName, { dataDir })` -> a READ-ONLY handle. Nothing on the
//     coordinator writes a replica except the receiver's atomic swap, so this refuses anything
//     outside the five names and a box_uuid that is not a uuid (no path traversal) and never changes
//     `journal_mode`.
//
// READ-ONLY HANDLE: the URI form `file:<path>?mode=ro` is NOT accepted by the
// CTM read paths' driver — better-sqlite3 12.11.1 does not enable `SQLITE_OPEN_URI`, so
// `new Database('file:…?mode=ro')` fails with `unable to open database file`.
// The read paths (lib/cursor-conversation-store.js:199, lib/session-analysis-memory.js:312,
// lib/model-overview-brain-fallback.js:380) open with the OPTIONS form instead, which is the same
// read-only guarantee: `new Database(path, { readonly: true, fileMustExist: true })`. A write through
// that handle throws (SQLITE_READONLY), which the sibling check asserts.
//
// NO SYNC I/O ON A REQUEST PATH. This module is loaded on the CTM main thread and reached from the
// route handler, so every filesystem touch is `fs.promises` (bin/main-thread-lint.js). The `db`
// handle is injected by the caller (the route supplies the core handle); nothing here opens the
// coordinator's own DB.

const path = require('node:path');
const fsp = require('node:fs').promises;

const Database = require('better-sqlite3');

// The five names, from the ONE committed source (@memda/shared/db-identity, which
// lib/box-replica-source.js also copies) so this reader cannot drift from the receiver. Read from
// the shared leaf, not box-replica-source.js, so a test of this reader does not load the box pass's
// requires (which reach the db module closure and count against the test-reach hub ratchet).
const REPLICA_DBS = Object.freeze([...require('@memda/shared/db-identity').REPLICA_DB_NAMES]);

// `<dataDir>/box-replicas/<box_uuid>/<db_name>`.
const REPLICA_DIR = 'box-replicas';

// A box_uuid is a uuid (crypto.randomUUID()); anything else is refused before it reaches the path.
const BOX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The ledger's own closed outcome vocabulary plus the READ-ONLY 'missing' the reader adds
// for a db a box has no row for — never stored, only reported.
const STATE_OUTCOMES = Object.freeze(['applied', 'unchanged', 'refused', 'failed']);
const MISSING_OUTCOME = 'missing';

// The ledger columns this reader projects, in one place so the SELECT is a stable allowlist.
const STATE_COLUMNS = Object.freeze([
  'box_uuid', 'db_name', 'db_uuid', 'generation', 'page_count', 'page_size',
  'snapshot_at_ms', 'applied_at_ms', 'pages_sent', 'bytes_sent', 'outcome', 'error_code',
]);

function _nowMs(nowMs) {
  try {
    const value = Number(typeof nowMs === 'function' ? nowMs() : nowMs);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
  } catch {
    return Date.now(); // expected: a throwing injected clock degrades to the wall clock
  }
}

/** An integer, or `fallback` when the value is not a finite number (never a TEXT datetime coerced silently). */
function _intOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function _text(value) {
  return String(value == null ? '' : value);
}

/**
 * The coordinator's existing machine-name source: `machines.display_name`, reached through
 * `pool_box_ids` (instance_id → box_uuid, lib/box-identity.js). One row per box_uuid is kept
 * (the first instance id that has a non-empty display name), so a box that rotated ids still gets
 * the one name the machines card shows. Returns a Map<box_uuid, display_name>; an unreadable table
 * is an empty map (a name is informational — never a failed list).
 */
function _boxNames(db) {
  const names = new Map();
  if (!db || typeof db.prepare !== 'function') return names;
  try {
    const rows = db.prepare(
      'SELECT p.box_uuid AS box_uuid, m.display_name AS display_name'
      + ' FROM pool_box_ids p JOIN machines m ON m.instance_id = p.instance_id',
    ).all();
    for (const row of Array.isArray(rows) ? rows : []) {
      const boxUuid = _text(row && row.box_uuid).trim();
      const name = _text(row && row.display_name).trim();
      if (boxUuid && name && !names.has(boxUuid)) names.set(boxUuid, name);
    }
  } catch {
    return names; // expected: no pool_box_ids/machines yet (pre-boot handle) ⇒ no names to resolve
  }
  return names;
}

/** Read every ledger row as an allowlisted object; an unreadable/missing table reads as no rows. */
function _stateRows(db) {
  if (!db || typeof db.prepare !== 'function') return [];
  try {
    return db.prepare(`SELECT ${STATE_COLUMNS.join(', ')} FROM box_db_replica_state`).all();
  } catch {
    return []; // expected: an older coordinator has no ledger yet ⇒ nothing recorded
  }
}

/** `<dataDir>/box-replicas/<box_uuid>/<db_name>` — the ONE place the replica path is spelled. */
function replicaPath(dataDir, boxUuid, dbName) {
  return path.join(String(dataDir || ''), REPLICA_DIR, String(boxUuid || ''), String(dbName || ''));
}

/** The file's presence and byte length, or `{ present: false, bytes: 0 }` when it cannot be stat'ed. */
async function _fileStat(dataDir, boxUuid, dbName) {
  try {
    const stat = await fsp.stat(replicaPath(dataDir, boxUuid, dbName));
    return stat.isFile() ? { present: true, bytes: Number(stat.size) || 0 } : { present: false, bytes: 0 };
  } catch {
    return { present: false, bytes: 0 }; // expected: no replica file yet ⇒ "missing on disk"
  }
}

/**
 * One row per (box_uuid, db_name). A box that has any ledger row lists all five
 * `REPLICA_DBS`; a db with no row is `outcome: 'missing'`. Never throws: an unreadable ledger or
 * filesystem is an empty/unknown read, not a failed request.
 *
 * @param {object} args
 * @param {object} args.db the coordinator core handle (the ledger's domain)
 * @param {string} [args.dataDir] the data dir holding `box-replicas/`
 * @param {() => number} [args.nowMs] the read clock (integer ms)
 * @returns {Promise<object[]>}
 */
async function listReplicas({ db, dataDir, nowMs = Date.now } = {}) {
  const now = _nowMs(nowMs);
  const names = _boxNames(db);
  const byBox = new Map();
  for (const row of _stateRows(db)) {
    const boxUuid = _text(row && row.box_uuid).trim();
    if (!boxUuid) continue;
    if (!byBox.has(boxUuid)) byBox.set(boxUuid, new Map());
    byBox.get(boxUuid).set(_text(row.db_name), row);
  }

  const out = [];
  const boxOrder = [...byBox.keys()].sort();
  for (const boxUuid of boxOrder) {
    const rows = byBox.get(boxUuid);
    for (const dbName of REPLICA_DBS) {
      const row = rows.get(dbName);
      const file = await _fileStat(dataDir, boxUuid, dbName);
      const base = {
        box_uuid: boxUuid,
        box_name: names.get(boxUuid) || '',
        db_name: dbName,
        file_present: file.present,
        file_bytes: file.bytes,
      };
      if (!row) {
        // Red line: the box is listed, the db is NAMED missing — never dropped.
        out.push({
          ...base,
          db_uuid: '', generation: 0,
          as_of_ms: null, applied_at_ms: null, age_ms: null,
          outcome: MISSING_OUTCOME, error_code: '',
          pages_sent: 0, bytes_sent: 0, page_count: 0, page_size: 0,
        });
        continue;
      }
      const asOf = _intOr(row.snapshot_at_ms, null);
      out.push({
        ...base,
        db_uuid: _text(row.db_uuid),
        generation: _intOr(row.generation, 0),
        as_of_ms: asOf,
        applied_at_ms: _intOr(row.applied_at_ms, null),
        // Integer arithmetic over integer ms — an old snapshot's age GROWS with nowMs.
        age_ms: asOf === null ? null : Math.max(0, now - asOf),
        outcome: STATE_OUTCOMES.includes(_text(row.outcome)) ? _text(row.outcome) : 'failed',
        error_code: _text(row.error_code),
        pages_sent: _intOr(row.pages_sent, 0),
        bytes_sent: _intOr(row.bytes_sent, 0),
        page_count: _intOr(row.page_count, 0),
        page_size: _intOr(row.page_size, 0),
      });
    }
  }
  return out;
}

/**
 * Open ONE replica read-only. Refuses a name outside `REPLICA_DBS` and a box_uuid that
 * is not a uuid (so no caller can walk the path). Never writes and never changes `journal_mode`.
 *
 * @param {string} boxUuid a uuid
 * @param {string} dbName one of REPLICA_DBS
 * @param {{dataDir: string}} [opts]
 * @returns {import('better-sqlite3').Database}
 */
function openReplica(boxUuid, dbName, { dataDir } = {}) {
  const uuid = _text(boxUuid).trim();
  const name = _text(dbName);
  if (!BOX_UUID_RE.test(uuid)) {
    throw Object.assign(new Error('invalid_box_uuid'), { code: 'invalid_box_uuid' });
  }
  if (!REPLICA_DBS.includes(name)) {
    throw Object.assign(new Error('unknown_db'), { code: 'unknown_db' });
  }
  const file = replicaPath(dataDir, uuid, name);
  // Defence in depth: the regex + allowlist already prevent traversal, but a resolved path that
  // escapes `box-replicas/<uuid>/` would be a bug worth refusing rather than opening.
  const root = path.resolve(String(dataDir || ''), REPLICA_DIR, uuid);
  if (path.resolve(file) !== path.join(root, name)) {
    throw Object.assign(new Error('invalid_replica_path'), { code: 'invalid_replica_path' });
  }
  return new Database(file, { readonly: true, fileMustExist: true });
}

module.exports = {
  listReplicas,
  openReplica,
  replicaPath,
  REPLICA_DBS,
  REPLICA_DIR,
  STATE_OUTCOMES,
  MISSING_OUTCOME,
};
