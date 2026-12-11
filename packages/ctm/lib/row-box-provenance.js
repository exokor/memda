'use strict';

// resolve the
// real source box of every already-copied row — WITHOUT rewriting any origin column.
//
// THE PROBLEM. Today a copied row's source is an *instance id*, recorded when the row was first
// written, and a later cut-over re-minted every machine's id. So the coordinator holds mislabelled
// rows: a laptop's session rows carry the coordinator as execution host, and sessions that ran on a
// work box carry origin = execution host = the coordinator. A false cross-host lineage edge
// (a work box's prior id → the coordinator's prior id, cross_host=1) is still in `instance_lineage`,
// so walking lineage would turn that mislabel into the coordinator's own uuid — the exact wrong answer
// forbids.
//
// THE FIX ("resolve, don't rewrite"). Write a DERIVED table — `row_box_provenance` — that maps
// each source row (or origin, for the per-origin clock tables) to a stable `box_uuid`, with the rule
// that produced it. Origin columns are never touched. Rules, in order:
//   1. `replica_local` — the session id is present in box B's replica `ctm_sessions` as B's OWN local
//      row (its own origin/host belong to B, or it is marked local): B's box_uuid. For the per-origin
//      tables, rule 1 applies when every session behind that origin resolves to one box.
//   2. `pool_box_ids` — `resolveBoxUuid(coreDb, origin_instance_id)` is non-empty (lib/box-identity.js,
//      which NEVER consults `instance_lineage`).
//   3. `unknown` — box_uuid ''.
//
// NEVER writes any origin column and never any table other than `row_box_provenance` (anti-goal;
// Reads on task-manager.db and memda-brain.db are SELECT-only; the caller opens them `?mode=ro`.
//
// `openReplica`/`listReplicas` (lib/box-replica-read.js) is injected, not imported: this module
// takes `openReplica(boxUuid, dbName, { dataDir })` and a `replicaBoxes` list as parameters, with a
// default that opens `<dataDir>/box-replicas/<box_uuid>/<db_name>` itself. READ-ONLY HANDLE:
// the URI form `file:<path>?mode=ro` is NOT accepted — better-sqlite3 12.11.1 does not enable
// `SQLITE_OPEN_URI` (lib/box-replica-read.js:22-27), so the default uses the
// OPTIONS form `{ readonly: true, fileMustExist: true }`, the same read-only guarantee. The module never
// touches the filesystem itself (no sync-fs ratchet site): the `replicaBoxes` list is the caller's, and
// discovery of `<dataDir>/box-replicas/*` lives in the CLI (bin/row-box-provenance.js), not here.

const path = require('node:path');
const Database = require('better-sqlite3');

const boxIdentity = require('./box-identity');
const provenanceSchema = require('./migrations/v104-row-box-provenance');

const RULES = Object.freeze(['replica_local', 'pool_box_ids', 'unknown']);
const REPLICA_DIR = 'box-replicas';

// The origin column of each source table, read from the repo's own DDL (never guessed):
//   ctm_sessions            lib/migrations/v1-schema-split.js:18 (base) + db/parts/06-current-hosted.js:437
//                           (`origin_instance_id`), :445 (`execution_host_instance_id`), :439 (`sync_status`)
//   conversation_item_clock lib/migrations/v61-conversation-item-clock.js:34 (`origin_instance_id`)
//   brain_row_clock         packages/agent/brain/schema-brain-sync.js:46 (`origin_instance_id`)
const TABLE_SPECS = Object.freeze([
  Object.freeze({
    table: 'ctm_sessions', db: 'core', perRow: true, keyColumn: 'id',
    originColumn: 'origin_instance_id', hostColumn: 'execution_host_instance_id', statusColumn: 'sync_status',
  }),
  Object.freeze({
    table: 'conversation_item_clock', db: 'task', perRow: false,
    originColumn: 'origin_instance_id', sessionColumn: 'session_id',
  }),
  Object.freeze({
    table: 'brain_row_clock', db: 'brain', perRow: false,
    originColumn: 'origin_instance_id',
  }),
]);

function _text(value) {
  return String(value == null ? '' : value).trim();
}

function _nowOf(nowMs) {
  const n = Number(nowMs);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

/** The columns of `table` on `db`, or an empty set when unreadable (a pre-schema handle). */
function _columns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  } catch {
    return new Set(); // expected: a handle that cannot PRAGMA (already closed) has no readable columns
  }
}

function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: a handle that cannot read sqlite_master has no tables
  }
}

/** Is `row` (from box B's replica `ctm_sessions`) one of B's OWN local rows? Read from the replica's own
 * columns: a row is local when its sync_status says so ('local_only' / empty — the
 * schema default, db/parts/06-current-hosted.js:439), or every id it names in origin/execution-host
 * belongs to B; a row naming only another box's id is a peer row, not B's.
 */
function isLocalRow(row, boxIds) {
  const origin = _text(row && row.origin_instance_id);
  const host = _text(row && row.execution_host_instance_id);
  const status = _text(row && row.sync_status).toLowerCase();
  if (status === 'local_only') return true;
  const ids = [origin, host].filter(Boolean);
  if (ids.length > 0) return ids.every((id) => boxIds.has(id));
  return true; // no origin/host recorded → treat as local
}

/** box_uuid → Set of every instance id `pool_box_ids` maps to it (never `instance_lineage`). */
function _poolIdsByBox(coreDb) {
  const byBox = new Map();
  try {
    const rows = coreDb.prepare('SELECT instance_id, box_uuid FROM pool_box_ids').all();
    for (const row of rows) {
      const box = _text(row.box_uuid);
      const id = _text(row.instance_id);
      if (!box || !id) continue;
      if (!byBox.has(box)) byBox.set(box, new Set());
      byBox.get(box).add(id);
    }
  } catch {
    return byBox; // expected: no pool_box_ids yet → no id set to test a replica row against
  }
  return byBox;
}

/**
 * The default replica opener: a read-only handle on `<dataDir>/box-replicas/<box_uuid>/<db_name>`. It
 * carries no `fs` probe — `fileMustExist: true` makes a missing file throw, which this catches — so the
 * module stays off the main-thread sync-fs ratchet (`bin/main-thread-lint.js`). Discovery of the box
 * list is the caller's job (the CLI does it), keeping this module pure.
 */
function makeDefaultOpenReplica(dataDir) {
  return function openReplica(boxUuid, dbName) {
    const file = path.join(dataDir, REPLICA_DIR, _text(boxUuid), _text(dbName));
    try {
      return new Database(file, { readonly: true, fileMustExist: true });
    } catch {
      return null; // expected: a missing/unreadable/locked replica file — skip this box, never throw
    }
  };
}

/**
 * session id → box_uuid for every session present as a LOCAL row in a replica's `ctm_sessions`. The
 * caller's `openReplica` (or the default) is used; a box whose replica cannot be opened is skipped.
 */
function _replicaSessionIndex({ replicaBoxes, openReplica, poolIdsByBox, dataDir }) {
  const index = new Map();
  for (const entry of replicaBoxes) {
    const boxUuid = _text(typeof entry === 'string' ? entry : entry && entry.box_uuid);
    if (!boxUuid) continue;
    let db = null;
    try {
      // openReplica takes `{ dataDir }` as its third argument; the default opener ignores it.
      db = openReplica(boxUuid, 'core.db', { dataDir });
    } catch {
      db = null; // expected: a throwing opener (e.g. invalid_box_uuid) — treat the box as unreadable
    }
    if (!db) continue;
    try {
      const cols = _columns(db, 'ctm_sessions');
      if (!cols.has('id')) continue;
      const boxIds = poolIdsByBox.get(boxUuid) || new Set();
      const select = ['id'];
      if (cols.has('origin_instance_id')) select.push('origin_instance_id');
      if (cols.has('execution_host_instance_id')) select.push('execution_host_instance_id');
      if (cols.has('sync_status')) select.push('sync_status');
      const rows = db.prepare(`SELECT ${select.join(', ')} FROM ctm_sessions`).all();
      for (const row of rows) {
        const id = _text(row.id);
        if (!id) continue;
        if (isLocalRow(row, boxIds) && !index.has(id)) index.set(id, boxUuid);
      }
    } catch {
      // expected: a replica missing ctm_sessions or a partial file — no claims from this box
    } finally {
      try { db.close(); } catch { /* expected: already-closed handle */ }
    }
  }
  return index;
}

/** One source-table read: the rows to place, each with its own origin column value. */
function _sourceRows({ spec, db }) {
  if (!db || !_tableExists(db, spec.table)) return [];
  const cols = _columns(db, spec.table);
  if (!cols.has(spec.originColumn)) return [];
  const select = [spec.originColumn];
  if (spec.perRow) {
    if (!cols.has(spec.keyColumn)) return [];
    select.unshift(spec.keyColumn);
  }
  if (spec.sessionColumn && cols.has(spec.sessionColumn)) select.push(spec.sessionColumn);
  try {
    return db.prepare(`SELECT ${select.join(', ')} FROM ${spec.table}`).all();
  } catch {
    return []; // expected: a table that vanished/locked between PRAGMA and SELECT — no rows this run
  }
}

function _emptyCounts() {
  const counts = {};
  for (const rule of RULES) counts[rule] = 0;
  return counts;
}

/** The `row_box_provenance` content as { byRule, byTable, total }, or all-zero when absent. */
function _readTable(coreDb) {
  const report = { byRule: _emptyCounts(), byTable: {}, total: 0 };
  if (!coreDb || !_tableExists(coreDb, 'row_box_provenance')) return report;
  let rows;
  try {
    rows = coreDb.prepare('SELECT table_name, rule, COUNT(*) AS n FROM row_box_provenance GROUP BY table_name, rule').all();
  } catch {
    return report; // expected: a malformed/absent table — report the same empty shape
  }
  for (const row of rows) {
    const table = _text(row.table_name);
    const rule = RULES.includes(_text(row.rule)) ? _text(row.rule) : 'unknown';
    const n = Number(row.n) || 0;
    if (!report.byTable[table]) report.byTable[table] = _emptyCounts();
    report.byTable[table][rule] += n;
    report.byRule[rule] += n;
    report.total += n;
  }
  return report;
}

function _groupCounts(provRows) {
  const report = { byRule: _emptyCounts(), byTable: {}, total: provRows.length };
  for (const row of provRows) {
    if (!report.byTable[row.table_name]) report.byTable[row.table_name] = _emptyCounts();
    report.byTable[row.table_name][row.rule] += 1;
    report.byRule[row.rule] += 1;
  }
  return report;
}

/**
 * Resolve every row's source box and (unless `write === false`) upsert `row_box_provenance`.
 *
 * @param {object}   opts
 * @param {object}   opts.coreDb        coordinator core.db handle (written only when `write`)
 * @param {object}   opts.taskDb        task-manager.db handle (SELECT-only)
 * @param {object}   opts.brainDb       memda-brain.db handle (SELECT-only)
 * @param {Array}    [opts.replicaBoxes] box_uuids (or `{ box_uuid }`) with a replica; default `[]` (the
 *                                       caller discovers them — the CLI reads `<dataDir>/box-replicas/*`)
 * @param {Function} [opts.openReplica]  `(boxUuid, dbName) => db`; default: open `<dataDir>/box-replicas/<box_uuid>/<db_name>` read-only
 * @param {number}   [opts.nowMs]        the run clock
 * @param {boolean}  [opts.write=true]   false computes the report and writes NOTHING (the `--dry-run` contract)
 * @returns {{dryRun, resolvedAtMs, wrote, rowsWritten, computed, before, after, provenance}}
 */
function resolveRowProvenance({ coreDb, taskDb, brainDb, replicaBoxes, openReplica, nowMs, write = true, dataDir } = {}) {
  const resolvedAtMs = _nowOf(nowMs);
  const dbs = { core: coreDb, task: taskDb, brain: brainDb };

  // The existing content is read BEFORE any write, so a run reports its own starting point.
  const before = _readTable(coreDb);

  // Rule 1 needs the replicas; with no core handle there is nothing to resolve through pool_box_ids.
  const poolIdsByBox = coreDb ? _poolIdsByBox(coreDb) : new Map();
  const resolveBox = (id) => {
    if (!coreDb) return '';
    try {
      return _text(boxIdentity.resolveBoxUuid(coreDb, id).boxUuid);
    } catch {
      return ''; // expected: a handle that cannot read pool_box_ids → no id resolves
    }
  };

  let sessionIndex = new Map();
  if (coreDb) {
    // The box list is the caller's to supply (the CLI discovers `<dataDir>/box-replicas/*`); this module
    // never touches the filesystem itself, so it stays off the main-thread sync-fs ratchet.
    const boxes = replicaBoxes || [];
    const opener = openReplica || makeDefaultOpenReplica(dataDir || process.cwd());
    sessionIndex = _replicaSessionIndex({ replicaBoxes: boxes, openReplica: opener, poolIdsByBox, dataDir });
  }

  const provenance = [];
  // ctm_sessions — one row per session id.
  const ctmSpec = TABLE_SPECS[0];
  for (const row of _sourceRows({ spec: ctmSpec, db: coreDb })) {
    const rowKey = _text(row[ctmSpec.keyColumn]);
    if (!rowKey) continue;
    const origin = _text(row[ctmSpec.originColumn]);
    const replicaBox = sessionIndex.get(rowKey);
    if (replicaBox) {
      provenance.push({ table_name: ctmSpec.table, row_key: rowKey, origin_instance_id: origin, box_uuid: replicaBox, rule: 'replica_local' });
      continue;
    }
    const box = resolveBox(origin);
    provenance.push({ table_name: ctmSpec.table, row_key: rowKey, origin_instance_id: origin, box_uuid: box, rule: box ? 'pool_box_ids' : 'unknown' });
  }

  // Per-origin clock tables — one row per distinct origin.
  for (const spec of TABLE_SPECS.filter((s) => !s.perRow)) {
    const rows = _sourceRows({ spec, db: dbs[spec.db] });
    const byOrigin = new Map(); // origin → Set of session ids (only when the table has a session column)
    for (const row of rows) {
      const origin = _text(row[spec.originColumn]);
      if (!byOrigin.has(origin)) byOrigin.set(origin, new Set());
      if (spec.sessionColumn && spec.sessionColumn in row) {
        const sid = _text(row[spec.sessionColumn]);
        if (sid) byOrigin.get(origin).add(sid);
      }
    }
    for (const [origin, sessions] of byOrigin) {
      const replicaBox = _unanimousSessionBox(sessions, sessionIndex);
      if (replicaBox) {
        provenance.push({ table_name: spec.table, row_key: origin, origin_instance_id: origin, box_uuid: replicaBox, rule: 'replica_local' });
        continue;
      }
      const box = resolveBox(origin);
      provenance.push({ table_name: spec.table, row_key: origin, origin_instance_id: origin, box_uuid: box, rule: box ? 'pool_box_ids' : 'unknown' });
    }
  }

  const computed = _groupCounts(provenance);
  let rowsWritten = 0;
  let after = before;
  if (write) {
    provenanceSchema.ensureRowBoxProvenanceTable(coreDb);
    try {
      const upsert = coreDb.prepare(`INSERT INTO row_box_provenance (table_name, row_key, origin_instance_id, box_uuid, rule, resolved_at_ms)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(table_name, row_key) DO UPDATE SET
          origin_instance_id = excluded.origin_instance_id,
          box_uuid = excluded.box_uuid,
          rule = excluded.rule,
          resolved_at_ms = excluded.resolved_at_ms`);
      const runAll = coreDb.transaction((rows) => {
        for (const row of rows) {
          upsert.run(row.table_name, row.row_key, row.origin_instance_id, row.box_uuid, row.rule, resolvedAtMs);
          rowsWritten += 1;
        }
      });
      runAll(provenance);
    } catch {
      rowsWritten = 0; // expected: no writable core handle — the report still describes what was resolved
    }
    after = _readTable(coreDb);
  } else {
    // A dry run reports what a write WOULD produce, without touching the file.
    after = computed;
  }

  return {
    dryRun: !write,
    resolvedAtMs,
    wrote: write && rowsWritten > 0,
    rowsWritten,
    computed,
    before,
    after,
    provenance,
  };
}

/** Rule 1 for a per-origin table: the one box every session resolves to, or '' when not unanimous. */
function _unanimousSessionBox(sessions, sessionIndex) {
  if (!sessions || sessions.size === 0) return '';
  let box = '';
  for (const sid of sessions) {
    const resolved = sessionIndex.get(sid);
    if (!resolved) return ''; // a session with no replica claim → not "every session resolves"
    if (!box) box = resolved;
    else if (box !== resolved) return ''; // split across boxes → not one box
  }
  return box;
}

module.exports = {
  resolveRowProvenance,
  isLocalRow,
  makeDefaultOpenReplica,
  TABLE_SPECS,
  RULES,
  REPLICA_DIR,
};
