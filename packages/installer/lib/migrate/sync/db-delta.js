'use strict';

// Incremental per-database sync (the approved incremental-sync design
// Detect / apply / consistency). Given two raw source snapshots S_n and S_n+1 and the target
// T_n = migrateDb(S_n), `syncDb` moves ONLY the rows that changed between them through the engine's OWN
// transform code (`engine.transformInPlace`, delta mode), so T_{n+1} = syncDb(T_n) is row-for-row
// identical to a fresh migrateDb(S_{n+1}).
//
// Shape:
//   1. schema gate  -- sha256 over sqlite_master (type, name, tbl_name, sql). A difference is put to
//                      `schemaDiff`: an ADDITIVE one (an added index/table/trigger/view, every
//                      shared object byte-identical and every shared rootpage in place) travels as a
//                      delta, the added objects replayed inside the apply; anything else returns `full`
//                      with the refusal's own reason and the caller runs migrateDb.
//   2. census       -- `closure.js` names the CROSS-ROW tables STATICALLY (schema + declared classes +
//                      declared table lists; never the snapshot's cell values) and their
//                      CLOSURE (same-DB FK children, transitive, and same-DB soft-reference readers).
//                      A cross-row table no longer ends the database: it is copied WHOLE into the
//                      delta (with its closure) so the run's cross-row steps see the whole group. The
//                      two exceptions -- `identity_carry` and `trigger:<name>` -- are plain delta tables
//                      (see closure.js's header).
//   3. plan         -- `planD = planSnapshot(dPath)`: the plan is taken over D, which carries newSnap's
//                      FULL SCHEMA and only the delta's ROWS (killing the O(DB) scan).
//   4. key          -- per table, from SQLite (PRAGMA table_list/table_xinfo/index_list/index_info),
//                      never from DDL text; an implicit rowid is NEVER a key (VACUUM may renumber it).
//   5. delta DB D   -- a fresh database with newSnap's schema holding only the new/changed rows (all
//                      rows for a `replaced` table), transformed by transformInPlace(D, planD,
//                      {mode:'closure'}); D_old holds the same way the OLD rows that are gone/changed,
//                      transformed in DELTA mode too, so its keys are the TARGET rows to delete. D and
//                      D_old are FILLED BY THE DIFF ITSELF (one pass per side), and the per-table
//                      inserted / updated / deleted counts are read back from them, so no snapshot is
//                      scanned twice.
//   6. apply        -- ONE transaction on T: drop the affected tables' triggers, delete the target rows
//                      DRIVEN FROM THE DELTA (never a scan of T), `INSERT` (never OR REPLACE) the
//                      transformed rows, re-create the triggers, rebuild only the FTS tables whose
//                      content table is in THIS delta, stamp the brand marker, then the ROW-SCOPED
//                      foreign-key proof (`runRowChecks`, only the rows this pass wrote plus the
//                      children they could orphan, O(delta); the whole-database form is kept only when
//                      the written set is past half of T's tables) and COMMIT -- so a bad apply ROLLS
//                      BACK instead of committing a corrupt T. The delta moves `integrity_check` OUT of
//                      the transaction: the write is committed first and then the written tables are
//                      proved, reported (never thrown) as `checks.integrityDeferred` so the caller can
//                      decide. A UNIQUE/PRIMARY KEY clash rolls back and returns `full`
//                      (reason unique_clash:<table>, after one whole-table retry); any OTHER constraint
//                      failure returns `full` with its own named reason (constraint_failed:*) and no
//                      retry; anything else rethrows.
//
// VIRTUAL TABLES. A virtual table's rows are its MODULE's, not the table's, so this path never copies
// the virtual table itself -- only its shadow tables, which are ordinary tables. Three cases:
//   * fts5 whose `content=` table declares a REWRITTEN class: the shadow tables are NOT diffed; the
//     apply's `rebuildDerived` rebuilds the index from T's own content table, exactly as the engine
//     does. A partial FTS index is meaningless. This is a SCHEMA/CLASS question, answered before any
//     plan exists: planD's own `changes` cannot be used here, because it is taken over the
//     DELTA, and a content table whose rewritten rows are all outside the window would then keep stale
//     index rows.
//   * fts5 with no `content=` (self-content) or a `content=` table the engine never writes: T_n already
//     holds the source's shadow rows VERBATIM (the engine's VACUUM INTO copies them and never writes
//     them), so the shadow tables travel as ordinary exact row deltas, and T_{n+1}'s index state is
//     S_{n+1}'s, byte for byte -- the same thing a full run leaves.
//   * any OTHER module: the module decides. One this build can vouch for (`vec0`, the sqlite-vec family
//     the real databases hold) is carried exactly as the full render carries it -- skip the virtual
//     table, diff its shadow tables as ordinary rowid / WITHOUT ROWID tables -- which is sound because
//     VACUUM INTO copies both and the engine never writes either (sync/virtual-tables.js has the
//     engine.js line references). Any other module, or one whose shadow tables cannot be FOUND, ends the
//     database, falling back to `full` with reason `virtual_unsupported:<table>`.
//
// The apply is idempotent: delete-by-key then insert replays from S_n, so a crash between the commit and
// the caller's state write is safe. `PRAGMA foreign_keys` is OFF for the mutation (no ON DELETE CASCADE
// may fire on the delete-by-key) and restored afterwards; the row-scoped foreign-key proof is the
// verdict.
//
// COST. The real targets are large (one source table may hold tens of millions of rows).
// Every statement here is written so its cost scales with the DELTA, not with T:
//   * the delete is always `rowid/row-value IN (delta)` or an IS-join with the delta as the OUTER loop,
//     so T is reached through its own index (deleteKeysSql; EXPLAIN QUERY PLAN is asserted in the test);
//   * the diff is a single pass per side (the INSERT into D / D_old IS the diff query);
//   * the FTS rebuild is restricted to the tables whose content table is in this delta AND the class
//     declares rewritten;
//   * The foreign-key verdict is SCOPED to the rows this pass wrote (plus the children
//     those parent keys could orphan), so it too costs with the delta; the whole-database form is kept
//     only when it is proportional anyway (a written set past half of T's tables). `integrity_check`
//     left the transaction and is only NAMED here (`checks.integrityDeferred`), never run in it.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const engine = require('../engine');
const { openReadOnly } = require('../nested-sqlite');
const closure = require('./closure');
// The group-scoped "quiet" check that lets a `unique_key_set_aside` table travel as a plain
// delta this pass instead of being re-rendered whole (key-groups.js holds the rule).
const keyGroups = require('./key-groups');
// The virtual-table discovery -- the module a `CREATE VIRTUAL TABLE` names and the shadow tables
// its rows live in -- and the "can this path carry it" verdict (virtual-tables.js holds the rule).
const { virtualTables, uncarryable } = require('./virtual-tables');
// The trigger parse that decides whether a REWRITE trigger's non-FTS writes are ADDITIVE COUNTERS
// (and, if so, hands back the trigger REDUCED to those writes for D / D_old). trigger-counters.js holds
// the rule; this file only uses its verdict.
const triggerCounters = require('./trigger-counters');
// The apply's row-scoped FOREIGN-KEY proof (`runRowChecks`) and the table-scoped INTEGRITY
// check that LEFT the apply transaction (`integrityCheck`). row-checks.js holds both.
const rowChecks = require('./row-checks');
// The ADDITIVE-schema verdict and the apply-side DDL plan. A differing schema signature is no
// longer fatal by itself: an added index/table/trigger/view whose shared objects are byte-identical and
// whose shared rootpages are in place travels as a delta, and this module replays the added objects onto
// T inside the apply.
const { schemaDiff, schemaAppliedCounts, replacedTableNames, planSchemaObjects, dropSchemaObjects, createSchemaObjects } = require('./schema-diff');

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const esc = (file) => String(file).replace(/'/g, "''");
// The census reason that marks an ADDITIVE-COUNTER table (closure.js), and the prefix's length.
const COUNTER_REASON = 'trigger_counter:';

// A read-only URI for a SOURCE snapshot. `mode=ro` makes SQLite refuse every write through this open;
// `immutable=1` -- passed only when the caller declares the source stopped (`{ immutable: true }`) --
// additionally tells it the file cannot change, so no lock is taken and no `-wal`/`-shm` is created
// beside it (a plain read-only open of a WAL database still creates both). EVERY open of a snapshot
// goes through this: the schema gate, the diff reader, planSnapshot, and every ATTACH.
function sourceUri(file, immutable = false) {
  const escaped = String(file).replace(/[%?#]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return `file:${escaped}?mode=ro${immutable ? '&immutable=1' : ''}`;
}

// The virtual-table discovery (the module a `CREATE VIRTUAL TABLE` names, and the shadow tables its
// rows live in) lives in sync/virtual-tables.js, which the probe reads to decide whether this
// path can carry a non-fts5 module at all (see the header's VIRTUAL TABLES paragraph).

// The declared cross-row policy (the census, the closure, and the FTS shadow rule) lives in
// sync/closure.js, which was split out so this file stays inside its line budget. db-delta.js keeps only
// what the DIFF needs: the schema readers below, the keys, and the fill/apply.

// -----------------------------------------------------------------------------------------------
// small readers (SQLite only, never DDL text)
// -----------------------------------------------------------------------------------------------

function masterRows(db, type) {
  return db.prepare(`SELECT name, tbl_name, sql FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name`).all(type);
}

function tableInfo(db) {
  const info = new Map();
  // `PRAGMA main.table_list` on purpose: the apply (and the probe's read connection) has the delta
  // databases attached, and unqualified `table_list` would fold their tables into this map.
  for (const row of db.prepare('PRAGMA main.table_list').all()) info.set(row.name, row);
  return info;
}

function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_xinfo(${q(table)})`).all().filter((c) => c.hidden === 0).map((c) => c.name);
}

// The key of one table, from SQLite alone. Returns { kind, columns }:
//   rowid  -- an INTEGER PRIMARY KEY rowid alias (never an implicit rowid: VACUUM may renumber it);
//   pk     -- a declared PRIMARY KEY / a WITHOUT ROWID primary key;
//   unique -- a non-partial UNIQUE index whose columns are all NOT NULL;
//   none   -- no key: the change signal is a multiset compare and any difference replaces the table.
function tableKey(db, table, entry) {
  const cols = db.prepare(`PRAGMA table_xinfo(${q(table)})`).all();
  const pk = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
  if (!(entry && entry.wr) && pk.length === 1 && String(pk[0].type || '').trim().toUpperCase() === 'INTEGER') return { kind: 'rowid', columns: ['rowid'] };
  if (pk.length) return { kind: 'pk', columns: pk.map((c) => c.name) };
  const notNull = new Set(cols.filter((c) => c.notnull || c.pk > 0).map((c) => c.name));
  for (const idx of db.prepare(`PRAGMA index_list(${q(table)})`).all()) {
    if (!idx.unique || idx.partial || idx.origin === 'pk') continue;
    const names = db.prepare(`PRAGMA index_info(${q(idx.name)})`).all().sort((a, b) => a.seqno - b.seqno).map((r) => r.name).filter((n) => n !== null);
    if (names.length && names.every((n) => notNull.has(n))) return { kind: 'unique', columns: names };
  }
  return { kind: 'none', columns: [] };
}

// The sha256 of sqlite_master (type, name, tbl_name, sql), ordered. The schema gate.
function schemaSignature(file, immutable = false) {
  const db = openReadOnly(sourceUri(file, immutable), { file });
  try {
    const rows = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name, tbl_name').all();
    const hash = crypto.createHash('sha256');
    for (const r of rows) hash.update(`${r.type}\u0000${r.name}\u0000${r.tbl_name || ''}\u0000${r.sql || ''}\n`);
    return hash.digest('hex');
  } finally {
    db.close();
  }
}

// Every FTS5 virtual table and its shadow tables.
function ftsTables(db) {
  const virtual = new Set();
  for (const row of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE '%VIRTUAL TABLE%'").all()) {
    if (/\bfts5\b/i.test(row.sql || '')) virtual.add(row.name);
  }
  const byVirtual = new Map([...virtual].map((name) => [name, []]));
  const all = new Set(virtual);
  for (const row of db.prepare('PRAGMA table_list').all()) {
    if (row.type !== 'shadow') continue;
    for (const name of virtual) {
      if (row.name.startsWith(`${name}_`)) { byVirtual.get(name).push(row.name); all.add(row.name); }
    }
  }
  return { virtual, byVirtual, all };
}

// The trigger inventory: name, table, whether it fires on UPDATE, the tables its body writes, and the
// DDL itself (reads the body's statements to tell an additive counter from a cross-row write).
function triggerInventory(db) {
  const out = [];
  for (const row of db.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger'").all()) {
    const sql = row.sql || '';
    const body = sql.replace(/^[\s\S]*?\bBEGIN\b/i, '');
    const writes = new Set();
    for (const m of body.matchAll(/\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:"([^"]+)"|'([^']+)'|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][\w$]*))/gi)) {
      writes.add(m[1] || m[2] || m[3] || m[4] || m[5]);
    }
    out.push({ name: row.name, table: row.tbl_name, firesOnUpdate: /\b(?:BEFORE|AFTER)\s+UPDATE\b/i.test(sql), writes: [...writes], sql });
  }
  return out;
}

// -----------------------------------------------------------------------------------------------
// diff predicates (aliases are explicit: `L` = main/new side, `R` = the other side)
// -----------------------------------------------------------------------------------------------

// NULL-safe on purpose: SQLite lets a NON-integer PRIMARY KEY / UNIQUE column of a rowid table hold
// NULL, and `=` never matches NULL -- two NULL-keyed rows would then each look absent from the other
// side, so one row would be counted as an insert AND a delete instead of an update. `IS` keeps them
// equal and stays index-driven (probe: `SEARCH x USING INDEX ... (k=?)`). rowid is never NULL.
const sameKey = (key, L, R) => (key.kind === 'rowid'
  ? `${R}.rowid = ${L}.rowid`
  : key.columns.map((c) => `${R}.${q(c)} IS ${L}.${q(c)}`).join(' AND '));

const sameRow = (key, columns, L, R) => `${sameKey(key, L, R)} AND ${columns.map((c) => `${R}.${q(c)} IS ${L}.${q(c)}`).join(' AND ')}`;

// The DELETE that removes T's rows for ONE changed table, DRIVEN FROM THE DELTA. Never `EXISTS (SELECT 1
// FROM od.t k WHERE k.c = t.c)` -- that walks every row of T. Every form below makes T the INNER side,
// reached through its own index (T is searched, the small delta is scanned):
//   rowid          -> t.rowid IN (<delta rowids>)                SEARCH t USING INTEGER PRIMARY KEY
//   WITHOUT ROWID  -> (k,) IN (<delta keys>)                     SEARCH t USING PRIMARY KEY
//                    (a WITHOUT ROWID PK is NOT NULL by construction, so `=`/row-value is exact)
//   declared PK / UNIQUE on a rowid table (may hold NULL)        SEARCH t USING <its index>
//                    -> the IS-join, with CROSS JOIN forcing the delta as the OUTER loop.
// `mapName` maps a source column to its target spelling (writeSchema renamed the target). Exported so
// the test can assert EXPLAIN QUERY PLAN never SCANs T.
function deleteKeysSql({ target, key, wr = false, mapName = (name) => name }) {
  const t = q(target);
  if (key.kind === 'rowid') {
    return `DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM od.${t} UNION SELECT rowid FROM d.${t})`;
  }
  const list = key.columns.map(mapName).map(q).join(', ');
  if (wr) {
    return `DELETE FROM ${t} WHERE (${list}) IN (SELECT ${list} FROM od.${t} UNION SELECT ${list} FROM d.${t})`;
  }
  const on = key.columns.map(mapName).map((c) => `k.${q(c)} IS t2.${q(c)}`).join(' AND ');
  return `DELETE FROM ${t} WHERE rowid IN (SELECT t2.rowid FROM (SELECT ${list} FROM od.${t} UNION ALL SELECT ${list} FROM d.${t}) k CROSS JOIN main.${t} t2 ON ${on})`;
}

function isConstraintError(error) {
  const code = error && typeof error.errcode === 'number' ? error.errcode : null;
  if (code !== null) return (code & 0xff) === 19;
  return /constraint failed/i.test(String((error && error.message) || ''));
}

// The two SQLITE_CONSTRAINT sub-codes this module's ONE retry and its `unique_clash:<table>` verdict are
// about: SQLITE_CONSTRAINT_UNIQUE (2067) and SQLITE_CONSTRAINT_PRIMARYKEY (1555; SQLite spells its
// message "UNIQUE constraint failed: <table>.<key>"). node:sqlite reports the EXTENDED code in `errcode`
// (probe: a UNIQUE violation is 2067, a PRIMARY KEY one 1555, a FOREIGN KEY one 787, NOT NULL 1299, CHECK
// 275); the message test is the fallback for a driver that carries only the text.
function isKeyClash(error) {
  const code = error && typeof error.errcode === 'number' ? error.errcode : null;
  if (code !== null) return code === 2067 || code === 1555;
  return /(?:UNIQUE|PRIMARY KEY) constraint failed/i.test(String((error && error.message) || ''));
}

// A constraint failure that is NOT a key clash is a DIFFERENT condition: no table is "copied whole" to
// fix it (the table already is, or the fault is not a key at all), so it takes its own named verdict
// instead of a forced whole-table retry and a fabricated table name. SQLite's message names the
// constraint KIND and (for the kinds that carry one) a column, never a row value, so mapping the kind is
// enough -- no cell can leak into a receipt.
function constraintReason(error) {
  const msg = String((error && error.message) || '');
  if (/FOREIGN KEY constraint failed/i.test(msg)) return 'constraint_failed:foreign_key';
  if (/NOT NULL constraint failed/i.test(msg)) return 'constraint_failed:not_null';
  if (/CHECK constraint failed/i.test(msg)) return 'constraint_failed:check';
  return 'constraint_failed:other';
}

// The table a UNIQUE failure names (`UNIQUE constraint failed: <table>.<col>`). SQLite knows it and we do
// not -- the failing statement's table is not always the first one in the plan -- so the verdict says so
// instead of naming an unrelated table.
function clashTable(error, fallback) {
  const m = /UNIQUE constraint failed: ([^.]+)\./.exec(String((error && error.message) || ''));
  return (m && m[1]) || fallback || 'unknown';
}

// -----------------------------------------------------------------------------------------------
// the sync
// -----------------------------------------------------------------------------------------------

/**
 * @param {{ oldSnap: string, newSnap: string, targetDb: string, dbFile: string, classes: object,
 *   maps: object, kvCollision?: object|null, clash?: object|null, uniqueKeys?: object|null,
 *   stagingDir: string, immutable?: boolean, candidates?: Map<string, object>|null }} options
 *   `immutable` (default false) declares both snapshots STOPPED: every open of them then takes no lock
 *   and creates no `-wal`/`-shm` beside them (the `--final` case, where the source is a real home).
 *   `candidates` is the page delta's per-table map (page-delta.js:changedRows):
 *   `{kind:'rowid', candNew, candOld}` for a table with a physical rowid, `{kind:'whole'}` for a WITHOUT
 *   ROWID table. When it is non-null, a table it does NOT name is not diffed at all -- unless the
 *   static census's closure pulls it in -- and a named one is filled through the candidate rowid list
 *   (`nn.rowid IN (SELECT r FROM cand.n_<i>)`), so the diff is O(candidates x log n) instead of O(rows).
 *   `null` (the default) is today's whole-table diff.
 * @returns {{ mode: 'incremental'|'full', reason: string|null, tables: object, ftsRebuilt: string[],
 *   ftsMaintained: string[],
 *   crossRow: Array<{table: string, reason: string}>,
 *   closure: Array<{table: string, reason: string, rows: number}>,
 *   closureQuiet: Array<{table: string, reason: string, candidates: number, groups: number}>,
 *   checks: {scope: 'rows'|'whole', fkMs: number, fkRows: number|null, replacedFkTables: string[],
 *     integrityDeferred: string[]}|null,
 *   work: { deltaRows: number, deltaOldRows: number, targetRows: number },
 *   planFrom: 'delta', ms: number, timings: { diff: number, build: number, apply: number } }}
 *   `work` is the deterministic row-count receipt (see `emptyResult`): `deltaRows`/`deltaOldRows` the
 *   rows the diff wrote into D/D_old, `targetRows` the rows the apply wrote to T. All are functions of
 *   the changed rows alone, so a caller can assert the cost shape without a wall-clock ratio.
 */
function syncDb(options) {
  const started = Date.now();
  const done = (out, reason) => {
    if (reason !== undefined) out.reason = reason;
    out.ms = Date.now() - started;
    return out;
  };

  // 1. schema gate
  // A differing signature is no longer `schema_changed` by itself. `schemaDiff` says whether the
  // change is ADDITIVE; only a NOT-additive difference keeps today's fallback, and it names the reason
  // (table_dropped / table_added_unsupported / rootpage_moved / schema_changed).
  let schema = null;
  if (schemaSignature(options.oldSnap, options.immutable) !== schemaSignature(options.newSnap, options.immutable)) {
    schema = schemaDiff(options.oldSnap, options.newSnap, options.immutable);
    if (!schema.additive) return done(emptyResult(), schema.reason || 'schema_changed');
  }

  // C: a KEY clash (UNIQUE / PRIMARY KEY) on a table the census did NOT call cross-row is retried ONCE
  // with that table added to the closure set -- the whole table into D, which is what moves the
  // conflicting row out of the way (its own key match is then inside the delta). A second failure is the
  // verdict the caller already knows (`unique_clash:<table>`), and the caller runs the full migration. A
  // constraint failure that is NOT a key clash (see constraintReason) is NOT retried: `runPass` returns
  // it with its own named reason, and no table is forced.
  const forced = new Set();
  let attempt = runPass({ ...options, forcedClosure: forced, schema });
  if (!attempt.clash) return done(attempt.out, attempt.out.reason);
  forced.add(attempt.clashSource);
  attempt = runPass({ ...options, forcedClosure: forced, schema });
  if (!attempt.clash) return done(attempt.out, attempt.out.reason);
  return done(attempt.out, `unique_clash:${attempt.clash}`);
}

// `checks` is null until an apply really runs; a pass that only plans (a refusal, `schema_changed`, or
// nothing changed) has no written rows to prove. A real apply fills the shape:
// `{scope, fkMs, fkRows, replacedFkTables, integrityDeferred}`.
//
// `work` is the DETERMINISTIC cost receipt: ROW COUNTS read straight off SQLite (`total_changes()` on
// each connection), never wall-clock. `deltaRows` / `deltaOldRows` are the rows the diff wrote into D /
// D_old; `targetRows` is the rows the apply wrote to T (one delete-by-key plus one insert per changed
// row, plus any trigger/brand write). Every count is a function of the CHANGED rows alone -- a table
// the delta does not touch contributes nothing whatever its size -- so a caller can prove "scales with
// the changed rows, not the table size" without a millisecond ratio that host load can flake.
const emptyResult = () => ({ mode: 'full', reason: null, tables: {}, ftsRebuilt: [], ftsMaintained: [], crossRow: [], closure: [], closureQuiet: [], planFrom: 'delta', schema: null, checks: null, work: { deltaRows: 0, deltaOldRows: 0, targetRows: 0 }, ms: 0, timings: { diff: 0, build: 0, apply: 0 } });

// ONE whole attempt: probe, fill, plan, transform, apply. Returns `{ out, clash, clashSource }`, where
// `clash` is the table a UNIQUE failure named (null on success) and `clashSource` its SOURCE spelling.
// `schema` is the `schemaDiff` verdict when the two snapshots' signatures differed (null when
// they did not): an additive one is replayed onto T by the apply.
function runPass({ oldSnap, newSnap, targetDb, dbFile, classes, maps, kvCollision = null, clash = null, uniqueKeys = null, stagingDir, immutable = false, candidates = null, forcedClosure = new Set(), schema = null }) {
  const out = emptyResult();
  const workDir = path.join(stagingDir, 'delta');
  fs.rmSync(workDir, { recursive: true, force: true });
  // A new dir/file created with an owner-only mode stays owner-only: a umask can only remove bits.
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const dPath = path.join(workDir, 'delta.db');
  const odPath = path.join(workDir, 'delta-old.db');
  for (const file of [dPath, odPath]) fs.rmSync(file, { force: true });

  // 2/3. PROBE (one read-only pass over the SCHEMA): the static cross-row census, the closure of those
  // tables, the class-level FTS shadow set, and per table its key. No snapshot CELL is read here; the
  // diff below is the only reader of rows, and it contains no cross-row verdict any more.
  const tDiff = Date.now();
  const probe = probeOps({ newSnap, oldSnap, classes, maps, dbFile, clash, uniqueKeys, immutable, candidates, forcedClosure, schema });
  out.crossRow = probe.census;
  // The `unique_key_set_aside` tables this pass proved need no whole-table re-render. Counts and
  // names only; the reason string is `unique_key_quiet`.
  out.closureQuiet = probe.quiet || [];
  out.timings.diff = Date.now() - tDiff;
  if (probe.verdict) { out.reason = probe.verdict; return { out, clash: null, clashSource: null }; }
  const { ops, widen } = probe;

  // 4. Fill D and D_old in ONE pass per side (the diff query IS the INSERT), then read the counts back
  // from the deltas -- so no snapshot is scanned twice. D is built EVEN WHEN NOTHING CHANGED: it carries
  // newSnap's whole schema, and the plan is taken over it, never over the snapshot.
  const tBuild = Date.now();
  let delta = null;
  let changed = [];
  let planD = null;
  try {
    delta = buildDelta(workDir, dPath, odPath, newSnap, oldSnap, ops, immutable, probe.counterTriggers);
    // The diff's own row-write receipt, read off the live delta connections (see buildDelta). Counts
    // only; the diff is the only reader of rows, and its output size is a function of the delta alone.
    out.work.deltaRows = delta.deltaRows;
    out.work.deltaOldRows = delta.deltaOldRows;
    const counts = countDelta(dPath, odPath, ops);
    changed = ops
      .map((op) => ({ ...op, ...(counts.get(op.source) || { inserted: 0, updated: 0, deleted: 0 }) }))
      .filter((op) => op.replaced || op.inserted || op.updated || op.deleted);
    // An additive counter's delta is produced by the TRANSFORM (the reduced trigger fires over
    // the delta's own rewrites), not by the source diff, so a counter table whose rows are IDENTICAL in
    // the two snapshots still has to be applied: its target value is `T_prev + (D - D_old)`, and a
    // diff-empty counter would otherwise silently keep the stale total. It is pulled in exactly when one
    // of the tables whose rewrite fires the trigger is in this delta (nothing fired otherwise, so D and
    // D_old hold the same number for every counter row). Counts stay the DIFF's (0/0/0 for such a row):
    // no row moved, the total was adjusted.
    const changedTables = new Set(changed.map((c) => c.source));
    for (const op of ops) {
      if (!op.counter || changedTables.has(op.source)) continue;
      if (!(op.counterFiresOn || []).some((table) => changedTables.has(table))) continue;
      changed.push({ ...op, inserted: 0, updated: 0, deleted: 0 });
      changedTables.add(op.source);
    }
    // The plan comes from D -- newSnap's full SCHEMA with only the delta's ROWS -- so the
    // class/schema-based fields (unclassified, renames, ddl, ignored, runtime, residue) still see every
    // column, while the count-based ones (changes, classChanges, mcpTokens, keyCollisions, kvResolutions,
    // kvRefusals, uniqueKeyCollisions, jsonRefusals) are delta-scoped by construction. No O(DB) scan.
    planD = engine.planSnapshot(dPath, { dbFile, classes, maps, kvCollision, uniqueKeys: uniqueKeys || undefined, clash });
    // A plan that cannot migrate at all: migrateDb reports the refusal, so the caller runs it.
    if (planD.unclassified.length || planD.kvRefusals.length || planD.jsonRefusals.length
      || (planD.uniqueKeyCollisions && planD.uniqueKeyCollisions.refusals.length)) {
      out.reason = 'refusals';
      return { out, clash: null, clashSource: null };
    }
    // This delta sets rows aside (`pending` is a PLAN-time fact: it names every row the resolution
    // moves), and a declared soft-reference READER of one of those tables lives in ANOTHER database
    // file. A per-database run cannot move those dependent rows, so it never guesses: the caller runs
    // the full migration, which has every database on disk.
    const setAside = ((planD.uniqueKeyCollisions && planD.uniqueKeyCollisions.pending) || [])
      .filter((item) => item.kind === 'set_aside').map((item) => item.table);
    const crossDb = setAside.length ? closure.crossDbSetAsideParents({ tables: setAside, maps, dbFile }) : [];
    if (crossDb.length) { out.reason = `cross_db_set_aside:${crossDb[0]}`; return { out, clash: null, clashSource: null }; }
    if (changed.length) {
      // D is transformed in CLOSURE mode: every mode but 'delta' runs the cross-row steps (kv
      // resolutions, unique-key set-aside), which is exactly what a closure table needs, and the target
      // path is passed so a set-aside archive lands where the full run writes it. D_old keeps DELTA
      // mode: its rows are the OLD keys T deletes by, and a second archive write for them would be a
      // duplicate.
      engine.transformInPlace(delta.d, planD, { classes, maps, clash, mode: 'closure', dstPath: targetDb });
      engine.transformInPlace(delta.od, planD, { classes, maps, clash, mode: 'delta' });
    }
  } catch (error) {
    if (isConstraintError(error)) {
      // Only a KEY clash gets the retry/`unique_clash:<table>` treatment. Any other constraint failure
      // (FOREIGN KEY / NOT NULL / CHECK) is returned with its own named reason and NO retry: forcing a
      // table whole cannot fix it, and naming one would be a guess.
      if (!isKeyClash(error)) { out.reason = constraintReason(error); return { out, clash: null, clashSource: null }; }
      const named = clashTable(error, ops[0] && ops[0].target);
      return { out, clash: named, clashSource: sourceOf(named, ops) };
    }
    throw error; // RETHROW: a bug, not a fall-back verdict
  } finally {
    if (delta) { try { delta.d.close(); } catch { /* expected: the delta is re-opened by the apply */ } try { delta.od.close(); } catch { /* expected: the delta is re-opened by the apply */ } }
  }
  out.timings.build = Date.now() - tBuild;
  out.closure = changed
    .filter((c) => c.closureReason)
    .map((c) => ({ table: c.source, reason: c.closureReason, rows: c.inserted }))
    .sort((a, b) => (a.table < b.table ? -1 : 1));

  // An additive schema change is WORK even when no row moved (a product upgrade that only adds
  // an index), so the apply still runs for it. `appliedSchema` is that work; a pass with neither rows
  // nor schema objects keeps today's fast path (T is not opened at all).
  const appliedSchema = schemaAppliedCounts(schema);
  if (!changed.length && !appliedSchema.total) { out.mode = 'incremental'; return { out, clash: null, clashSource: null }; }

  // 5. apply to T in one transaction.
  const tApply = Date.now();
  try {
    applyDelta({ targetDb, dPath, odPath, changed, out, planD, classes, maps, widen, schema });
  } catch (error) {
    if (isConstraintError(error)) {
      if (!isKeyClash(error)) { out.reason = constraintReason(error); return { out, clash: null, clashSource: null }; }
      const named = clashTable(error, changed[0] && changed[0].target);
      return { out, clash: named, clashSource: sourceOf(named, changed) };
    }
    throw error; // RETHROW: integrity/-check failure or a bug
  }
  out.timings.apply = Date.now() - tApply;
  out.mode = 'incremental';
  out.tables = Object.fromEntries(changed.map((c) => [c.target, { key: c.key, inserted: c.inserted, updated: c.updated, deleted: c.deleted, replaced: c.replaced }]));
  // The honest receipt -- what this pass replayed from the additive schema change. Counts, and
  // the NAMES of the tables it rebuilt whole -- never a cell value.
  if (appliedSchema.total) out.schema = { additive: true, applied: appliedSchema.counts, tablesReplaced: replacedTableNames(schema) };
  return { out, clash: null, clashSource: null };
}

// The read-only probe: the census, the closure, the FTS shadow rule and the op list, in one pass over
// the SCHEMA (`sqlite_master` plus the PRAGMA readers). No snapshot CELL is read.
function probeOps({ newSnap, oldSnap, classes, maps, dbFile, clash, uniqueKeys, immutable, candidates, forcedClosure, schema = null }) {
  const reader = openReadOnly(sourceUri(newSnap, immutable), { file: newSnap });
  try {
    reader.exec(`ATTACH DATABASE '${esc(sourceUri(oldSnap, immutable))}' AS o`);
    const info = tableInfo(reader);
    const fts = ftsTables(reader);
    // The OLD side's tables, so an ADDED table (no counterpart in the old snapshot) is filled
    // WHOLE -- all rows new, D_old empty -- instead of through the `_o.<table>` anti-join, which cannot
    // exist for it.
    const oldTables = new Set(reader.prepare("SELECT name FROM o.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name));

    // A virtual table of a module this build can carry (`vec0`, the sqlite-vec family) is carried
    // exactly as the full render carries it -- the virtual table itself is SKIPPED below
    // (`entry.type === 'virtual'`) and its shadow tables are diffed as ordinary tables, because
    // `VACUUM INTO` leaves both untouched (sync/virtual-tables.js has the rule and the engine.js line
    // references). A module this build cannot carry, or a virtual table with no shadow tables to diff,
    // has no row set to reproduce: the whole database falls back to `full` (the caller runs migrateDb),
    // with the named reason.
    const notCarryable = uncarryable(virtualTables(reader));
    if (notCarryable) return { verdict: `virtual_unsupported:${notCarryable}`, ops: [], census: [], widen: new Set() };

    const inventory = triggerInventory(reader);
    const census = closure.staticCensus({ db: reader, classes, maps, dbFile, clash, uniqueKeys, ftsAll: fts.all, triggers: inventory });
    // The census's `trigger_counter:<name>` tables travel by the ADDITIVE delta rule and their
    // trigger is recreated in D / D_old in a REDUCED form (its counter writes only, FTS writes dropped),
    // created after the fill, so the engine's own rewrite of the delta fires the counter exactly as the
    // full render's rewrite does. `counterInfo` carries, per counter table, the counter COLUMNS the
    // trigger adds to (source spelling) and the trigger tables whose rewrite fires it -- both read back
    // from the SAME `additiveCounters` call the census made, so the two can never disagree.
    const present = new Set(masterRows(reader, 'table').map((row) => row.name));
    const counterNames = new Set();
    for (const item of census) {
      const reason = String(item.reason || '');
      if (reason.startsWith(COUNTER_REASON)) counterNames.add(reason.slice(COUNTER_REASON.length));
    }
    const counterInfo = new Map();
    const counterTriggers = [];
    for (const trg of inventory) {
      if (!counterNames.has(trg.name)) continue;
      for (const item of triggerCounters.additiveCounters(trg.sql, fts.all, present) || []) {
        const info = counterInfo.get(item.table) || { columns: [], firesOn: new Set() };
        if (!info.columns.includes(item.column)) info.columns.push(item.column);
        info.firesOn.add(trg.table);
        counterInfo.set(item.table, info);
      }
      const reduced = triggerCounters.reducedSql(trg.sql, fts.all, present);
      if (reduced) counterTriggers.push({ name: trg.name, sql: reduced, table: trg.table });
    }
    // buildDelta does NOT replay every trigger into D verbatim. An FTS-writing trigger is skipped
    // (firing it against a delta that holds no index state corrupts the index) and a counter trigger
    // is replayed in its REDUCED form only, so an ADDED trigger of either kind has no faithful DDL for the
    // apply to copy onto T. Such a change is not additive: the caller keeps today's `schema_changed`
    // fallback rather than leaving T without the trigger a full render would have created.
    //
    // The same refusal covers an FTS-writing or counter trigger ON a REPLACED table. The apply
    // DROPs the replaced table (taking its triggers) and re-creates them from T's saved DDL; a trigger
    // whose body writes an FTS index -- or a counter trigger the engine reduced -- has no faithful saved
    // DDL either, so a replaced table carrying one is not additive.
    const replacedNames = new Set(replacedTableNames(schema));
    if (schema && schema.additive) {
      for (const trg of schema.triggersAdded) {
        const entry = inventory.find((item) => item.name === trg.name);
        if (counterNames.has(trg.name) || (entry && entry.writes.some((name) => fts.all.has(name)))) {
          return { verdict: 'schema_changed', ops: [], census: [], widen: new Set() };
        }
      }
      for (const trg of inventory) {
        if (!replacedNames.has(trg.table)) continue;
        if (counterNames.has(trg.name) || trg.writes.some((name) => fts.all.has(name))) {
          return { verdict: 'schema_changed', ops: [], census: [], widen: new Set() };
        }
      }
    }
    const seeds = new Map(census.filter((item) => closure.isClosureReason(item.reason)).map((item) => [item.table, item.reason]));
    for (const table of forcedClosure) if (!seeds.has(table)) seeds.set(table, 'unique_clash');
    // Only a closure table with at least one candidate travels, and its closure travels with it.
    const included = new Map();
    for (const [table, reason] of seeds) {
      if (!candidates || candidates.has(table) || forcedClosure.has(table)) included.set(table, reason);
    }
    // A `unique_key_set_aside` table needs its whole-table re-render only when
    // this window can change a set-aside decision, which depends on the CANDIDATE rows' rewritten-key
    // groups alone (key-collision.js THE RULE). key-groups.js checks exactly those groups in both
    // snapshots; a table that passes is a plain delta table this pass and its closure is not dragged in.
    const quiet = keyGroups.quietTables({
      db: reader, census, classes, maps, dbFile, uniqueKeys, candidates, info,
    });
    const quietNames = new Set(quiet.filter((item) => item.quiet).map((item) => item.table));
    for (const name of quietNames) included.delete(name);
    const edges = new Map(census.filter((item) => item.writes).map((item) => [item.table, item.writes]));
    const whole = closure.closureOf({ db: reader, seeds: included, edges });
    const ftsRule = closure.ftsShadowSkip({ db: reader, classes, maps, dbFile });

    const ops = [];
    reader.exec('BEGIN');
    try {
      for (const row of masterRows(reader, 'table')) {
        const name = row.name;
        const entry = info.get(name);
        if (!entry) continue;
        if (entry.type === 'virtual') continue; // a virtual table's rows are its shadow tables'
        if (ftsRule.shadow.has(name)) continue; // rebuilt on T from T's own content table
        const wholeEntry = whole.get(name);
        // A counter table is FORCED in -- whatever the candidate map says -- and filled WHOLE on
        // both sides, so the apply has the old and the new value of every counter row to difference. It
        // is tiny (a handful of rows); the trigger table itself stays an ordinary delta table.
        const counter = wholeEntry ? null : counterInfo.get(name);
        if (counter) {
          const tableColumns = columnsOf(reader, name);
          const tableKey_ = tableKey(reader, name, entry);
          ops.push({
            source: name,
            target: maps.mapName(name),
            key: tableKey_,
            wr: !!entry.wr,
            columns: tableColumns,
            rowidCols: tableKey_.kind === 'rowid' ? ['rowid', ...tableColumns] : tableColumns,
            replaced: false,
            cand: null,
            closureReason: null,
            counter: true,
            counterColumns: counter.columns,
            counterFiresOn: [...counter.firesOn],
          });
          continue;
        }
        // An ADDED table (the old snapshot has no such table) is filled WHOLE -- every row is
        // new and D_old stays empty -- and it is always INCLUDED, whatever the candidate map says: the
        // page delta names it as a `kind: 'whole'` entry and an unfiltered pass has no candidate map at
        // all. It is not a closure member: `closureReason` stays null.
        const added = !oldTables.has(name);
        // A REPLACED table (a shared table whose DDL changed) is rebuilt whole by the apply, so
        // it too is filled WHOLE from the new snapshot and never narrowed by the candidate map.
        const replacedTable = replacedNames.has(name);
        // With a candidate map, a table it does not name had no changed page in this
        // window, so it is not diffed -- unless the closure pulled it in (a closure member travels
        // whole with the table that made it cross-row).
        if (candidates && !candidates.has(name) && !wholeEntry && !added && !replacedTable) continue;
        const columns = columnsOf(reader, name);
        const key = tableKey(reader, name, entry);
        // A `none` table has no key to join on: its change signal is a multiset compare, and ANY
        // difference replaces the whole table (all rows into D, none into D_old). An added table skips
        // the compare -- `o.<name>` does not exist, and every row of it is new by definition.
        let replaced = !!wholeEntry || added || replacedTable;
        if (!wholeEntry && !added && !replacedTable && key.kind === 'none') {
          const nCount = Number(reader.prepare(`SELECT count(*) AS n FROM main.${q(name)}`).get().n);
          const oCount = Number(reader.prepare(`SELECT count(*) AS n FROM o.${q(name)}`).get().n);
          const onlyNew = Number(reader.prepare(`SELECT count(*) AS n FROM (SELECT * FROM main.${q(name)} EXCEPT SELECT * FROM o.${q(name)})`).get().n);
          const onlyOld = Number(reader.prepare(`SELECT count(*) AS n FROM (SELECT * FROM o.${q(name)} EXCEPT SELECT * FROM main.${q(name)})`).get().n);
          if (nCount === oCount && onlyNew === 0 && onlyOld === 0) continue;
          replaced = true;
        }
        // `cand` is the page delta's entry for this table: `{kind:'rowid', candNew, candOld}` narrows
        // the fill; `{kind:'whole'}` (a WITHOUT ROWID table) has no physical rowid to filter on, so it
        // keeps today's unfiltered fill.
        ops.push({
          source: name,
          target: maps.mapName(name),
          key,
          wr: !!entry.wr,
          columns,
          rowidCols: key.kind === 'rowid' ? ['rowid', ...columns] : columns,
          replaced,
          cand: candidates ? candidates.get(name) : null,
          // Why this table is copied WHOLE (a closure seed, or a member pulled in by one): reported as
          // `out.closure`, counts only.
          closureReason: wholeEntry ? (wholeEntry.via ? `closure:${wholeEntry.reason}` : wholeEntry.reason) : null,
        });
      }
    } finally {
      reader.exec('COMMIT');
    }
    return { verdict: null, ops, census, widen: ftsRule.content, quiet: quiet.filter((item) => item.quiet), counterTriggers };
  } finally {
    try { reader.close(); } catch { /* expected: the read connection is already closed */ }
  }
}

// The SOURCE spelling of the table a UNIQUE failure named: T and D spell a renamed table differently,
// and the closure set the retry builds is keyed on the SOURCE spelling.
function sourceOf(named, list) {
  for (const item of list) if (item.source === named || item.target === named) return item.source;
  return named;
}

// A THROWAWAY scratch database. D, D_old and the candidate list are deleted and rebuilt on
// EVERY pass (`runPass` wipes the work dir), so their durability is worth nothing -- while their
// per-statement cost is not. An autocommitted statement pays a rollback-journal write plus an fsync:
// a no-change pass over many tables and indexes replays the schema into TWO
// scratch databases, and autocommitting each statement costs far more than one transaction around them.
//   * `synchronous = OFF` drops the fsync (nothing here has to survive a crash);
//   * `journal_mode = MEMORY` keeps a ROLLBACK journal, in memory only. It is deliberately NOT `OFF`:
//     both the fill below and the engine's in-place transform ROLLBACK on D (`writeValues`,
//     `rewriteDdlObjects`), and SQLite documents ROLLBACK under `journal_mode = OFF` as unable to
//     guarantee the revert. A probe on this box found this build happens to revert an uncommitted
//     transaction under OFF as well, so the reason to keep a journal is the documented contract, not a
//     measured failure; the brief's rule is not to drop it without proving no ROLLBACK ever runs here.
// `foreign_keys = OFF` is the scratch-DB policy buildDelta's header explains. Both pragmas are
// CONNECTION settings, so they are invisible in the file afterwards; the test asserts them on the live
// connections instead (`openScratch` is exported for exactly that).
function openScratch(file) {
  fs.rmSync(file, { force: true });
  // A new dir/file created with an owner-only mode stays owner-only: a umask can only remove bits.
  fs.writeFileSync(file, '', { mode: 0o600 });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('PRAGMA synchronous = OFF');
  db.exec('PRAGMA journal_mode = MEMORY');
  return db;
}

// The rows a connection has WRITTEN since it was opened (`sqlite3_total_changes`), straight from
// SQLite: DDL, SELECTs, PRAGMAs and ATTACHes never move it, only INSERT/UPDATE/DELETE (and any trigger
// they fire) do. It is the deterministic cost receipt behind `syncDb`'s `work` field -- a ROW COUNT,
// not a millisecond sample, so it is identical however loaded the host is. D / D_old and T are each
// opened once for their pass, so reading it once at the end is the pass's whole row-write total.
function totalChanges(db) {
  return Number(db.prepare('SELECT total_changes() AS n').get().n);
}

// Run `fn` as ONE transaction on a scratch connection. DDL is transactional in SQLite, so a
// schema replay, the trigger/view recreation and the reduced counter triggers each commit ONCE instead
// of autocommitting per statement. A failure ROLLBACKs, exactly as the fill already did; the error is
// rethrown so runPass's own constraint classification still owns the verdict.
function inTransaction(scratch, fn) {
  scratch.exec('BEGIN');
  try {
    fn();
    scratch.exec('COMMIT');
  } catch (error) {
    try { scratch.exec('ROLLBACK'); } catch { /* expected: SQLite already ended the transaction */ }
    throw error; // RETHROW: runPass classifies constraint failures and rethrows anything else
  }
}

// Build D (the new/changed rows) and D_old (the old rows that are gone/changed) from newSnap's schema,
// in sqlite_master order: tables and indexes, then the rows, then the triggers (so the fill fires none).
// The fill IS the diff -- one anti-join per side per table, so each snapshot is read once per table. The
// snapshots are attached read-only (`mode=ro`, plus `immutable=1` when the caller says so) as `_n` (new)
// and `_o` (old); nothing writes them, and no `-wal`/`-shm` appears beside them.
//
// The SCHEMA replayed into D carries a virtual table's SHADOW tables (their own `CREATE TABLE`, straight
// from sqlite_master) and NOT the `CREATE VIRTUAL TABLE` itself. Replaying the virtual table would seed
// the shadow tables with the module's own rows -- fts5 writes its two structural `_data` blocks and its
// `_config` row the moment the table exists -- and those rows are not the source's: copied rows would
// either collide (`UNIQUE constraint failed: <t>_data.id`) or, worse, overwrite the target's index
// header while its `_idx`/`_docsize` still describe the real documents ("malformed inverted index").
// The D (`side='new'`) / D_old (`side='old'`) fill for ONE op. `candName` (null, or `'cand'`) adds the
// Candidate filter `alias.rowid IN (SELECT r FROM cand.<n|o>_<index>)`: SQLite then SEARCHes the
// snapshot through its INTEGER PRIMARY KEY with the small candidate list as the OUTER loop
// (`USING ROWID SEARCH ON TABLE ... FOR IN-OPERATOR`), never SCANning it -- probed, and asserted by
// EXPLAIN QUERY PLAN in migrate-page-delta.test.js. Exported so the test asserts the real generator.
function fillSql(op, side, candName = null, index = 0) {
  const newSide = side === 'new';
  // A `replaced` table has an empty D_old: all-or-nothing. A COUNTER table is the exception: it
  // is forced WHOLE into BOTH sides, so the apply can difference D against D_old per counter row.
  if (!newSide && op.replaced && !op.counter) return null;
  const alias = newSide ? 'nn' : 'oo';
  const list = op.rowidCols.map((col) => q(col)).join(', ');
  const cols = op.rowidCols.map((col) => `${alias}.${q(col)}`).join(', ');
  let where;
  if (op.replaced || op.counter) where = '1=1';
  else if (newSide) where = `NOT EXISTS (SELECT 1 FROM _o.${q(op.source)} x WHERE ${sameRow(op.key, op.columns, 'nn', 'x')})`;
  else where = `NOT EXISTS (SELECT 1 FROM _n.${q(op.source)} nn WHERE ${sameRow(op.key, op.columns, 'nn', 'oo')})`;
  if (candName) where += ` AND ${alias}.rowid IN (SELECT r FROM ${candName}.${newSide ? 'n' : 'o'}_${index})`;
  return `INSERT INTO main.${q(op.source)} (${list}) SELECT ${cols} FROM ${newSide ? '_n' : '_o'}.${q(op.source)} ${alias} WHERE ${where}`;
}

// The candidate database: one `INTEGER PRIMARY KEY` table per filtered op (`n_<i>` / `o_<i>`, index =
// position in `ops`), each row one rowid the page delta flagged. Rowids arrive as BigInt (read as int64
// from the child's files) and are bound as BigInt, so a rowid past 2^53 survives the round trip.
function fillCand(candPath, ops, indexes) {
  // The candidate list is a scratch database too, so it gets the same durability-off open
  // (openScratch) as D / D_old; its own writes already run in one transaction below.
  const db = openScratch(candPath);
  try {
    db.exec('BEGIN');
    for (const i of indexes) {
      for (const side of ['n', 'o']) {
        const table = `${side}_${i}`;
        db.exec(`CREATE TABLE ${table}(r INTEGER PRIMARY KEY)`);
        const insert = db.prepare(`INSERT INTO ${table}(r) VALUES (?)`);
        for (const r of (side === 'n' ? ops[i].cand.candNew : ops[i].cand.candOld)) insert.run(typeof r === 'bigint' ? r : BigInt(r));
      }
    }
    db.exec('COMMIT');
  } finally {
    try { db.close(); } catch { /* expected: the candidate connection is done with */ }
  }
}

function buildDelta(workDir, dPath, odPath, newSnap, oldSnap, ops, immutable = false, counterTriggers = []) {
  // D and D_old are SCRATCH staging databases holding a SUBSET of the source's rows, so referential
  // integrity is not a property they can have: a table carried WHOLE (a closure member) while the
  // table it references travels only as a PARTIAL delta violates its own declared FOREIGN KEY the moment
  // it is filled, and rows are filled in sqlite_master order (a child may come before its parent -- e.g.
  // conversation_item_placement_v2 before the conversation_text_items_v2 it references). node:sqlite
  // enables FK enforcement by default (unlike raw SQLite), which is why the fill used to throw here.
  // `PRAGMA foreign_keys` is a CONNECTION setting: turning it OFF once, at open, covers the fill, the
  // engine's in-place transform of the same connection, and the later re-read by the apply. The apply
  // already turns T's own enforcement OFF for its mutation, and the verdict is T's `PRAGMA
  // foreign_key_check` INSIDE the apply transaction -- the same proof the full render uses.
  const d = openScratch(dPath);
  const od = openScratch(odPath);
  // The candidate rowids live in their own tiny database, attached as `cand` on BOTH deltas
  // (a `whole` entry, or no candidate map at all, adds no table and the fills stay exactly as they were).
  const candPath = path.join(workDir, 'cand.db');
  fs.rmSync(candPath, { force: true });
  const candIndexes = ops.map((op, i) => (op.cand && op.cand.kind === 'rowid' && !op.replaced ? i : -1)).filter((i) => i >= 0);
  if (candIndexes.length) fillCand(candPath, ops, candIndexes);
  const reader = openReadOnly(sourceUri(newSnap, immutable), { file: newSnap });
  try {
    const objects = reader.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all();
    const fts = ftsTables(reader);
    const virtual = new Set(reader.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%VIRTUAL TABLE%'").all().map((r) => r.name));
    const create = objects.filter((obj) => (obj.type === 'table' || obj.type === 'index') && !virtual.has(obj.name));
    // A trigger whose body writes an FTS virtual/shadow table is NOT recreated in D: the delta holds no
    // index state, and writeValues' UPDATE of a classed content cell would fire the FTS sync trigger
    // against an empty index ("database disk image is malformed", SQLITE_CORRUPT_VTAB). T's FTS is
    // rebuilt from T's own content table by the apply, and D's triggers never reach T, so nothing is lost.
    const ftsWriters = new Set(triggerInventory(reader).filter((trg) => trg.writes.some((name) => fts.all.has(name))).map((trg) => trg.name));
    // A counter trigger is recreated in its REDUCED form (its counter writes only, FTS writes
    // dropped) after the fill below, never from this list (the original would fire the FTS statements
    // against a delta that holds no index state, and it may also be an ftsWriter already).
    const counterNames = new Set(counterTriggers.map((trg) => trg.name));
    const deferred = objects.filter((obj) => (obj.type === 'trigger' || obj.type === 'view') && !ftsWriters.has(obj.name) && !counterNames.has(obj.name)).map((obj) => obj.sql);
    for (const target of [d, od]) {
      // The whole schema replay of ONE scratch database is one transaction (DDL is transactional
      // in SQLite). Autocommitted, these 400-odd statements each pay a journal write and an fsync.
      inTransaction(target, () => { for (const obj of create) target.exec(obj.sql); });
      target.exec(`ATTACH DATABASE '${esc(sourceUri(newSnap, immutable))}' AS _n`);
      target.exec(`ATTACH DATABASE '${esc(sourceUri(oldSnap, immutable))}' AS _o`);
      // ATTACH cannot run inside a transaction, so it precedes BEGIN (the candidate DB is read-only here).
      if (candIndexes.length) target.exec(`ATTACH DATABASE '${esc(candPath)}' AS cand`);
      inTransaction(target, () => {
        for (let i = 0; i < ops.length; i += 1) {
          const op = ops[i];
          const candName = op.cand && op.cand.kind === 'rowid' && !op.replaced ? 'cand' : null;
          const sql = target === d ? fillSql(op, 'new', candName, i) : fillSql(op, 'old', candName, i);
          if (sql) target.exec(sql);
        }
      });
      target.exec('DETACH DATABASE _n');
      target.exec('DETACH DATABASE _o');
      if (candIndexes.length) target.exec('DETACH DATABASE cand');
      // The deferred triggers/views and the reduced counter triggers are DDL too, so they run in
      // ONE transaction of their own (DETACH above cannot be inside it).
      inTransaction(target, () => {
        for (const sql of deferred) target.exec(sql);
        // The REDUCED counter triggers, created AFTER the fill so the fill fires none, so that the
        // engine's in-place rewrite of D / D_old fires the counter exactly as the full render's rewrite
        // fires the original. D and D_old are then differenced by the apply (`T_prev + (D - D_old)`).
        for (const trg of counterTriggers) target.exec(trg.sql);
      });
    }
  } finally {
    reader.close();
  }
  // The rows the DIFF itself wrote into each delta, read before the caller's `transformInPlace` touches
  // them: `deltaRows` = |D| (new/changed rows), `deltaOldRows` = |D_old| (old/gone rows). Both are read
  // off the live connections, so they are exact whatever the host load, and both are zero for a table
  // the two snapshots agree on.
  return { d, od, deltaRows: totalChanges(d), deltaOldRows: totalChanges(od) };
}

// The per-table inserted / updated / deleted counts, read straight back from the deltas just filled
// (both are small: they hold only the changed rows). NULL-safe key matching, by KEY: a row in both
// deltas was updated, in D only inserted, in D_old only deleted. A `replaced` table contributes all of
// D as inserts (D_old is empty for it) -- the caller reports `replaced`, the counts are informational.
function countDelta(dPath, odPath, ops) {
  const db = openReadOnly(dPath, { file: dPath });
  const counts = new Map();
  try {
    db.exec(`ATTACH DATABASE '${esc(odPath)}' AS od`);
    for (const op of ops) {
      const t = q(op.source);
      // A counter op is never counted as a whole-table replace: both sides carry the table, so
      // the key-set / row comparison below is what its apply does (delete the keys only D_old has,
      // insert the ones only D has, adjust the rest).
      if (op.replaced && !op.counter) {
        counts.set(op.source, { inserted: Number(db.prepare(`SELECT count(*) AS n FROM main.${t}`).get().n), updated: 0, deleted: 0 });
        continue;
      }
      const keyPred = (L, R) => sameKey(op.key, L, R);
      counts.set(op.source, {
        inserted: Number(db.prepare(`SELECT count(*) AS n FROM main.${t} n WHERE NOT EXISTS (SELECT 1 FROM od.${t} k WHERE ${keyPred('n', 'k')})`).get().n),
        updated: Number(db.prepare(`SELECT count(*) AS n FROM main.${t} n WHERE EXISTS (SELECT 1 FROM od.${t} k WHERE ${keyPred('n', 'k')})`).get().n),
        deleted: Number(db.prepare(`SELECT count(*) AS n FROM od.${t} x WHERE NOT EXISTS (SELECT 1 FROM main.${t} n WHERE ${keyPred('n', 'x')})`).get().n),
      });
    }
  } finally {
    try { db.close(); } catch { /* expected: the counts connection is done with */ }
  }
  return counts;
}

// The single-transaction apply of D (and D_old's keys) onto T. Throws on any error; a UNIQUE failure is
// turned into a `full` verdict by the caller. `schema` is the additive `schemaDiff` verdict whose
// added objects this apply replays onto T (see `planSchemaObjects`).
function applyDelta({ targetDb, dPath, odPath, changed, out, planD, classes, maps, widen = null, schema = null }) {
  const target = new DatabaseSync(targetDb);
  try {
    target.exec(`ATTACH DATABASE '${esc(dPath)}' AS d`);
    target.exec(`ATTACH DATABASE '${esc(odPath)}' AS od`);
    const affected = new Set(changed.map((c) => c.target));
    // The objects this additive change ADDS, read back from D -- which already carries the new
    // snapshot's schema transformed by the engine (writeSchema's renames, rewriteDdlObjects' brand-literal
    // map), so T gets exactly the DDL a full render of the new snapshot would hold. D is reached through
    // the ATTACHed alias `d` on this connection.
    const schemaPlan = planSchemaObjects(target, schema, maps);
    // A trigger the new schema DROPPED must not be recreated: it is taken out of the recreate set here
    // (its DROP runs with the other schema drops inside the transaction).
    const droppedTriggers = new Set(schemaPlan.drops.filter((obj) => obj.type === 'trigger').map((obj) => obj.name));
    // Read the affected tables' trigger DDL FIRST; the DROP/recreate happens INSIDE the transaction
    // below (DDL is transactional in SQLite), so a crash between the two leaves T exactly as it was.
    const saved = target.prepare("SELECT name, tbl_name, sql FROM main.sqlite_master WHERE type = 'trigger'").all().filter((r) => r.sql && affected.has(r.tbl_name) && !droppedTriggers.has(r.name));
    const fkBefore = target.prepare('PRAGMA foreign_keys').get();
    target.exec('PRAGMA foreign_keys = OFF'); // no ON DELETE CASCADE may fire on the delete-by-key
    engine.withSyncSentinel(target, () => {
      target.exec('BEGIN');
      try {
        for (const trg of saved) target.exec(`DROP TRIGGER ${q(trg.name)}`);
        // BEFORE the row writes -- the schema DROPS (T's spelling, IF EXISTS so a replayed apply is
        // idempotent) and then the added TABLES (a delta row has to have somewhere to land).
        dropSchemaObjects(target, schemaPlan.drops);
        createSchemaObjects(target, schemaPlan.tables);
        for (const c of changed) {
          // An ADDITIVE COUNTER (`trigger_counter:<name>`) is not copied from D. It is moved by
          // the delta rule below, and only the counter rows the new snapshot added or dropped are
          // inserted / deleted.
          if (c.counter && !c.replaced) { applyCounter(target, c, maps); continue; }
          // The delete is DRIVEN FROM THE DELTA (see deleteKeysSql): T is reached through its own index,
          // never scanned. The old keys (od) remove the previous state; the new keys (d) make the apply
          // IDEMPOTENT -- on a replay T already holds D's rows, so deleting d's keys first turns the
          // re-insert into a replace instead of a PK/UNIQUE clash. T and the transformed deltas both
          // carry the CURRENT column names (writeSchema renamed them), so the source spelling is mapped.
          if (c.replaced) target.exec(`DELETE FROM ${q(c.target)}`);
          else target.exec(deleteKeysSql({ target: c.target, key: c.key, wr: c.wr, mapName: maps.mapName }));
          const colList = c.rowidCols.map((col) => q(col === 'rowid' ? 'rowid' : maps.mapName(col))).join(', ');
          target.exec(`INSERT INTO ${q(c.target)} (${colList}) SELECT ${colList} FROM d.${q(c.target)}`);
        }
        for (const trg of saved) target.exec(trg.sql);
        // AFTER the row writes -- the added indexes (built once over the rows that are there), then
        // the added triggers (nothing above may fire them) and views (they only name T's tables).
        createSchemaObjects(target, schemaPlan.indexes);
        createSchemaObjects(target, schemaPlan.triggers);
        createSchemaObjects(target, schemaPlan.views);
        // Only the FTS tables whose CONTENT TABLE IS IN THIS DELTA are rebuilt (T_n already holds the
        // engine's rebuild over unchanged content, so re-running it would burn the whole table for
        // nothing). Within that set the rule is the class the content table's columns declare,
        // widened onto planD below; both spellings are added because rebuildDerived reads `content=` off
        // T's OWN DDL, where writeSchema has already renamed a brand-tokened content table, while the
        // delta carries the source spelling.
        // An fts5 index over a table whose DECOMPOSED counter trigger fires is maintained PER ROW
        // instead of rebuilt whole (`maintainFts`); every other content table keeps the rebuild. The two
        // are reported SEPARATELY: `ftsRebuilt` is a whole-index rebuild (the expensive path this module
        // exists to avoid on a large content table), `ftsMaintained` the per-row one, so a regression to
        // the guard in maintainFts shows up as a table moving from the latter list to the former.
        const fts = maintainFts(target, changed, maps);
        const only = new Set(changed.flatMap((c) => [c.source, c.target]));
        for (const name of fts.skip) only.delete(name);
        out.ftsMaintained = fts.maintained;
        out.ftsRebuilt = engine.rebuildDerived(target, rebuildPlan(planD, widen, maps), classes, maps, only).rebuilt;
        stampBrand(target, maps);
        // The FOREIGN-KEY verdict runs INSIDE the transaction, but ROW-SCOPED to what this apply
        // actually wrote (runRowChecks below); it sees the uncommitted rows, so a bad apply ROLLS BACK
        // instead of committing a corrupt T. The `integrity_check` LEFT the transaction: the
        // written tables are only NAMED here (`checks.integrityDeferred`) and proved later by
        // integrityCheck, so a large unchanged table is never read inside the window.
        // The added objects' own tables join the written set, so the deferred INTEGRITY proof
        // covers every table this pass created or indexed, not only the ones a row moved in.
        const written = writtenTables(target, changed, out.ftsMaintained, out.ftsRebuilt, schemaPlan.touched);
        out.checks = { ...rowChecks.runRowChecks({ target, targetDb, changed, maps, written }), integrityDeferred: [...written].sort() };
        // The rows this apply WROTE to T (deletes + inserts + any trigger/brand write), read off its own
        // connection: a function of the delta, never of T's size. Read before COMMIT -- the rollback a
        // later failure triggers is the caller's `full` fallback, where the count is moot.
        out.work.targetRows = totalChanges(target);
        target.exec('COMMIT');
      } catch (error) {
        try { target.exec('ROLLBACK'); } catch { /* expected: SQLite already ended the transaction */ }
        throw error;
      }
    });
    target.exec(`PRAGMA foreign_keys = ${fkBefore && fkBefore.foreign_keys ? 'ON' : 'OFF'}`);
  } finally {
    try { target.close(); } catch { /* expected: the connection is closed however the apply ended */ }
  }
}

// The ADDITIVE COUNTER delta (closure.js's `trigger_counter:<name>`). D and D_old both carry the
// counter table WHOLE and both were transformed, so for a row present on both sides `D_old.c` is the
// value T_prev holds (T_prev is a render of the OLD snapshot and the reduced trigger fired there over
// the rows the transform rewrote, exactly as the full render fires the original) and `D.c - D_old.c` is
// the net firing of THIS pass. The row's new value is therefore `T_prev.c + (D.c - D_old.c)`, never
// `D.c` alone. Rows only the new snapshot has are inserted, rows it dropped are deleted.
function applyCounter(target, c, maps) {
  const t = q(c.target);
  const mapCol = (col) => (col === 'rowid' ? 'rowid' : maps.mapName(col));
  const key = { kind: c.key.kind, columns: c.key.columns.map(mapCol) };
  const present = (side) => `EXISTS (SELECT 1 FROM ${side}.${t} k WHERE ${sameKey(key, 'k', t)})`;
  for (const column of c.counterColumns || []) {
    const col = q(mapCol(column));
    target.exec(`UPDATE ${t} AS x SET ${col} = x.${col}`
      + ` + (SELECT nd.${col} FROM d.${t} nd WHERE ${sameKey(key, 'nd', 'x')})`
      + ` - (SELECT no.${col} FROM od.${t} no WHERE ${sameKey(key, 'no', 'x')})`
      + ` WHERE EXISTS (SELECT 1 FROM d.${t} nd WHERE ${sameKey(key, 'nd', 'x')})`
      + ` AND EXISTS (SELECT 1 FROM od.${t} no WHERE ${sameKey(key, 'no', 'x')})`);
  }
  const colList = c.rowidCols.map((col) => q(mapCol(col))).join(', ');
  target.exec(`INSERT INTO ${t} (${colList}) SELECT ${colList} FROM d.${t} nd`
    + ` WHERE NOT EXISTS (SELECT 1 FROM od.${t} no WHERE ${sameKey(key, 'nd', 'no')})`);
  target.exec(`DELETE FROM ${t} WHERE ${present('od')} AND NOT ${present('d')}`);
}

// The tables ONE apply WROTE, in T's own spelling -- every changed table (inserted / updated /
// deleted / replaced / counter-adjusted), the FTS tables maintained per row or rebuilt whole (expanded
// to the SHADOW tables their writes really land in), and the brand-marker tables. `PRAGMA table_list`
// supplies both the shadow expansion (a shadow table's name is `<virtual>_...`) and the set of names T
// actually carries, so a table the target does not have (a brand table this database has none of) is
// skipped instead of throwing `no such table`.
function writtenTables(target, changed, maintained, rebuilt, extra = []) {
  const info = tableInfo(target);
  const shadowsOf = (name) => [...info.values()].filter((r) => r.type === 'shadow' && r.name.startsWith(`${name}_`)).map((r) => r.name);
  const written = new Set();
  const add = (name) => {
    const entry = info.get(name);
    if (!entry) return;
    if (entry.type === 'virtual') for (const shadow of shadowsOf(name)) written.add(shadow);
    else written.add(name);
  };
  for (const c of changed) add(c.target);
  for (const name of maintained) add(name);
  for (const name of rebuilt) add(name);
  // The tables the additive schema change wrote (an added table, or the table an added
  // index/trigger/view belongs to).
  for (const name of extra) add(name);
  for (const name of ['settings', 'brain_metadata']) add(name);
  return written;
}

// The `runChecks` function lived here: it ran `integrity_check(<table>)` and `foreign_key_check(<table>)`
// inside the apply transaction for every written table and every FK child. This replaces it: the
// FOREIGN-KEY verdict is now ROW-SCOPED (`rowChecks.runRowChecks`, sync/row-checks.js) and the
// INTEGRITY check LEFT the transaction (`rowChecks.integrityCheck`, re-exported below), so the window
// reads only the rows it wrote. `writtenTables` above is still the source of the deferred name list.

/** The `content_rowid=` column of one fts5 DDL, or `rowid` when it names none. */
function ftsRowidColumn(sql) {
  const m = /\bcontent_rowid\s*=\s*(?:'([^']*)'|"([^"]*)")/i.exec(sql || '');
  if (!m) return 'rowid';
  const name = m[1] !== undefined ? m[1] : m[2];
  return name || 'rowid';
}

/**
 * The fts5 tables whose content table is where a DECOMPOSED counter trigger fires, maintained
 * PER ROW instead of rebuilt whole: the changed rows' index entries are removed (with D_old's
 * TRANSFORMED values, which are exactly the values T_n's index holds -- T_n is a render of the OLD
 * snapshot) and the new ones inserted from D. A whole rebuild is kept for every other case: a content
 * table whose trigger did not decompose (the suite pins that rebuild: migrate-sync-db.test.js,
 * "only the FTS table whose content table changed in THIS delta is rebuilt"), a content table this
 * delta replaces WHOLE (D_old is empty, so its stale entries cannot be named), a table without a rowid
 * key, and an fts table whose declared columns the delta does not carry. A mismatch here costs only the
 * rebuild, never correctness.
 *
 * @returns {{ maintained: string[], skip: Set<string> }} the fts tables maintained here (reported as the
 *   result's `ftsMaintained`, never as `ftsRebuilt`), and the content tables to take OUT of the
 *   whole-rebuild set (both spellings of each).
 */
function maintainFts(target, changed, maps) {
  const maintained = [];
  const skip = new Set();
  const fires = new Set(changed.flatMap((c) => (c.counter ? c.counterFiresOn || [] : [])));
  if (!fires.size) return { maintained, skip };
  const bySource = new Map();
  for (const c of changed) {
    if (c.counter || c.replaced || c.key.kind !== 'rowid' || !fires.has(c.source)) continue;
    // Keyed by BOTH spellings: `content=` is read off T's OWN DDL (the renamed spelling), while a
    // counter op names its table by the SOURCE spelling (`counterFiresOn`).
    bySource.set(c.source, c);
    bySource.set(c.target, c);
  }
  if (!bySource.size) return { maintained, skip };
  const info = tableInfo(target);
  for (const row of masterRows(target, 'table')) {
    const entry = info.get(row.name);
    if (!entry || entry.type !== 'virtual' || !/\bfts5\b/i.test(row.sql || '')) continue;
    const content = closure.ftsContentTable(row.sql);
    const op = content ? bySource.get(content) : null;
    if (!op) continue;
    const columns = op.rowidCols.map((col) => (col === 'rowid' ? 'rowid' : maps.mapName(col)));
    const known = new Set(columns);
    const rowidCol = ftsRowidColumn(row.sql);
    // The fts5 INDEXED columns: `table_xinfo` (NOT `table_info`, which has no `hidden` column at all and
    // would filter every column away). Only the visible ones are written; the implicit `rowid` is passed
    // separately below.
    const ftsCols = target.prepare(`PRAGMA table_xinfo(${q(row.name)})`).all()
      .filter((c) => c.hidden === 0 && c.name !== 'rowid').map((c) => c.name);
    if (!ftsCols.length || !known.has(rowidCol) || !ftsCols.every((name) => known.has(name))) continue;
    const t = q(op.target);
    const set = ftsCols.map(q).join(', ');
    target.exec(`INSERT INTO ${q(row.name)} (${q(row.name)}, rowid, ${set}) SELECT 'delete', ${q(rowidCol)}, ${set} FROM od.${t}`);
    target.exec(`INSERT INTO ${q(row.name)} (rowid, ${set}) SELECT ${q(rowidCol)}, ${set} FROM d.${t}`);
    maintained.push(row.name);
    skip.add(content);
    skip.add(op.source);
  }
  return { maintained, skip };
}

function stampBrand(db, maps) {
  const has = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(t);
  if (has('settings')) engine.stampBrandMarker(db, 'settings', maps.mapValue('memda'));
  if (has('brain_metadata')) engine.stampBrandMarker(db, 'brain_metadata', maps.mapValue('memda'));
}

// planD's `changes` (the content tables D's OWN rows made the engine rewrite) UNION the content
// tables the CLASS declares rewritten and this delta carries. Both spellings, because rebuildDerived
// reads `content=` off T's own DDL. rebuildDerived only asks whether a key is present, so an empty
// change record is enough for a class-level entry.
function rebuildPlan(planD, widen, maps) {
  if (!widen || !widen.size) return planD;
  const changes = { ...planD.changes };
  for (const table of widen) {
    for (const name of [table, maps.mapName(table)]) if (!changes[name]) changes[name] = {};
  }
  return { ...planD, changes };
}

// `isConstraintError` / `isKeyClash` / `constraintReason` are exported so the test asserts the
// REAL classification against the driver's own errors, the same reason `tableKey`/`deleteKeysSql`/`fillSql`
// are (a mock would not catch a node:sqlite errcode change). `openScratch`, `inTransaction` and
// `buildDelta` are exported the same way: `synchronous` and `journal_mode` are CONNECTION
// settings, so a scratch database re-opened after the pass reports the defaults again and the only proof
// of what D / D_old really ran with is the live connection `buildDelta` returns.
// `integrityCheck` is re-exported from sync/row-checks.js: it is the apply's integrity verdict,
// now run OUTSIDE the transaction, and the caller that owns the sync result reaches it here.
module.exports = { syncDb, tableKey, schemaSignature, deleteKeysSql, fillSql, isConstraintError, isKeyClash, constraintReason, openScratch, inTransaction, buildDelta, planSchemaObjects, integrityCheck: rowChecks.integrityCheck };
