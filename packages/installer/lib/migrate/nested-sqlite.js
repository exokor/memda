'use strict';

// The two rules a SQLite file the migrator did not plan for needs.
//
//   SQLite is never `copyFileSync`'d. A `.db` that lives inside a directory the file step copies
//        whole (`live-data/`, `data/backups`, a plugin's own data dir) is a database, not bytes: a
//        byte copy of a HOT database -- one with a `-wal` beside it -- is the classic way to corrupt a
//        copy (sqlite.org/howtocorrupt.html), and the copy would also drag the `-wal`/`-shm` sidecars
//        into the target. Such a file is SNAPSHOTTED instead, with SQLite's own consistent online copy
//        (`VACUUM INTO`), so the target is ONE consistent file with no journal beside it.
//
//        The snapshot is taken from a PRIVATE staged copy of the source (the db plus its `-wal`, never
//        its `-shm`), exactly the way engine.js and census.js stage one: a read-only open of a WAL
//        source still creates `<db>-wal`/`<db>-shm` beside it, and the migrator never writes under
//        `--from`. The staging dir is removed however the call ends.
//
//   An unreadable input is a NAMED refusal. SQLITE_NOTADB / SQLITE_CORRUPT ("file is not a
//        database") is not a bug in this program: it is a source the migrator cannot read, so it
//        becomes an `UnreadableDatabaseError` carrying the file's path, and the run reports it as an
//        exit-1 refusal naming that path -- never exit 3, never a stack. `openReadOnly` is the
//        one opener every site in the plan path uses (census.js, engine.js's planDb, verify.js), so
//        the conversion cannot be forgotten at a new call site. Every OTHER failure is rethrown
//        unchanged: today's behaviour is only altered for the two codes above.
//
// Privacy: the cell COUNTS this module returns are integers. A cell value is never returned, printed
// or stored -- `brandCells` / `pathCells` are counts, and no code path copies a value into a result.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { LEGACY } = require('../brand');
// The 16-byte header sniff is backup.js's (one definition, two callers); this module reuses it rather
// than spelling the magic a second time.
const { SQLITE_MAGIC, isSqliteFile } = require('./backup');

// node:sqlite's errcode for the two "this is not a database" classes.
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;
const NOT_A_DATABASE_RE = /not a database|database disk image is malformed|malformed database schema/i;

/**
 * A source database the migrator cannot read. `file` is the path the operator has to look at:
 * for a staged read it is the SOURCE path, never the private copy's.
 */
class UnreadableDatabaseError extends Error {
  constructor(file, cause, { operation = 'read' } = {}) {
    const detail = (cause && cause.message) || String(cause);
    super(`${operation} ${file}: ${detail}`);
    this.name = 'UnreadableDatabaseError';
    this.code = 'unreadable_database';
    this.file = file;
    this.operation = operation;
    this.cause = cause;
  }
}

/** The 16-byte header sniff with this module's own `fs` default (backup.js's has none of its own). */
function hasSqliteMagic(file, fsImpl = fs) {
  return isSqliteFile(file, fsImpl);
}

/** the rule as a predicate: the two SQLite codes (and their message text) this migrator names. */
function isUnreadableDatabaseError(error) {
  if (!error) return false;
  if (error instanceof UnreadableDatabaseError) return true;
  if (error.errcode === SQLITE_NOTADB || error.errcode === SQLITE_CORRUPT) return true;
  return NOT_A_DATABASE_RE.test(String(error.message || error));
}

/**
 * Open a database read-only and prove it IS one, or throw `UnreadableDatabaseError` naming it.
 *
 * node:sqlite defers the header read: constructing the handle succeeds on a 4 KB garbage file and the
 * failure surfaces on the first statement, so this opener runs one (`PRAGMA schema_version`) and
 * converts the failure there -- the one place every plan-path reader goes through.
 *
 * @param {string} dbPath the file to open (a staged copy, when the caller made one)
 * @param {{ file?: string, operation?: string }} [opts] `file` is what a refusal names (defaults to dbPath)
 */
function openReadOnly(dbPath, { file = dbPath, operation = 'read' } = {}) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.prepare('PRAGMA schema_version').get();
    return db;
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {
        // expected: a handle whose first read failed may already be unusable; the error above travels
      }
    }
    if (isUnreadableDatabaseError(error)) throw new UnreadableDatabaseError(file, error, { operation });
    throw error; // RETHROW: SQLITE_BUSY and friends keep today's behaviour (an internal error)
  }
}

function sha256File(file, fsImpl = fs) {
  const hash = crypto.createHash('sha256');
  const fd = fsImpl.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    for (;;) {
      const read = fsImpl.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fsImpl.closeSync(fd);
  }
  return hash.digest('hex');
}

// The private 0700 copy a snapshot is read from: the db file plus its `-wal` (never its `-shm`).
//
// `stagingDir` is the caller's seam (the same one engine.js and census.js `stageSource` take): a run
// that is fenced to one tree passes a directory inside it (its own staging root, run-staging.js), so
// the copy -- and therefore the reads SQLite makes through it -- stays there. With no directory named
// the copy keeps its long-standing placement (a private `mkdtemp` under the system temp dir), which is
// what a caller that has nothing of its own to write into wants. Either way the copy gets its own
// fresh `mkdtemp` child: the cleanup below removes `dir` recursively, so it must never be the
// caller's directory itself.
//
// MODES: the copy is private data (a brain carries sealed provider-key rows), and `copyFileSync`
// keeps the SOURCE's permission bits -- a 0644 database would be copied to a 0644 copy. The
// directory is set 0700 and every file it holds 0600, whatever the source's own mode is.
// COPYFILE_FICLONE (not _FORCE) reflinks the staged copy where the filesystem can and falls back to a
// normal copy where it cannot -- the same optimisation engine.js/census.js `stageSource` makes.
function stageSource(srcPath, stagingDir, fsImpl = fs) {
  const clone = fsImpl.constants && fsImpl.constants.COPYFILE_FICLONE;
  const dir = fsImpl.mkdtempSync(path.join(stagingDir || os.tmpdir(), 'memda-snapshot-'));
  fsImpl.chmodSync(dir, 0o700);
  const copy = path.join(dir, path.basename(srcPath));
  fsImpl.copyFileSync(srcPath, copy, clone);
  fsImpl.chmodSync(copy, 0o600);
  const wal = `${srcPath}-wal`;
  if (fsImpl.existsSync(wal)) {
    fsImpl.copyFileSync(wal, `${copy}-wal`, clone);
    fsImpl.chmodSync(`${copy}-wal`, 0o600);
  }
  return { dir, copy };
}

/**
 * Run `fn(copyPath)` against a PRIVATE staged copy of a source database (the rule as a callable):
 * the copy is the db plus its `-wal`, never its `-shm`, and the staging dir is removed however the call
 * ends -- so a reader that only needs the rows never opens a handle on a file under `--from` (a
 * read-only open of a WAL database still creates `<db>-wal`/`<db>-shm` beside it).
 *
 * `stagingDir` is the caller's seam, exactly as engine.js/census.js `stageSource` takes it: inside a
 * run-owned tree the copy (and every read SQLite makes through it) stays there. `fn`'s second argument
 * is the staging dir, for a caller that has to name it.
 *
 * @template T
 * @param {string} srcPath the SOURCE database
 * @param {string|undefined|null} stagingDir the directory to stage inside (default: the system temp dir)
 * @param {(copyPath: string, stagingDir: string) => T} fn
 * @returns {T}
 */
function withStagedSource(srcPath, stagingDir, fn, fsImpl = fs) {
  const staged = stageSource(srcPath, stagingDir, fsImpl);
  try {
    return fn(staged.copy, staged.dir);
  } finally {
    fsImpl.rmSync(staged.dir, { recursive: true, force: true }); // however the call ends
  }
}

const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;

/**
 * Turn `setReadBigInts` on for ONE statement that reads user CELLS, and return it. node:sqlite throws
 * ERR_OUT_OF_RANGE ("Value is too large to be represented as a JavaScript number") reading an INTEGER
 * above 2^53 as a JS number -- a real home holds such a cell (a nanosecond clock, a packed id), and a
 * reader that only counts or copies must not die on it. With this on, an INTEGER cell arrives as a
 * bigint: a cell SCANNER skips it (a bigint is never a brand/path string), and a writer that copies
 * cells writes it back unchanged (`?` binds a bigint losslessly, no `Number()` round-trip). Only INTEGER
 * cells change type; TEXT / REAL / BLOB and NULL are exactly as before.
 *
 * @template T
 * @param {T} stmt a prepared `DatabaseSync` statement
 * @returns {T} the same statement, for inline use
 */
function useBigInts(stmt) {
  stmt.setReadBigInts(true);
  return stmt;
}

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * The ORDINARY JS value of a cell `useBigInts` read: a bigint the number type can carry EXACTLY becomes
 * a number again, and only a genuine 64-bit value a JS number cannot represent (|v| > 2^53 - 1) stays a
 * bigint. `useBigInts` hands back EVERY INTEGER cell as a bigint, so a READER that is not merely counting
 * or copying -- a verifier comparing two sides, or any structure that has to serialize into the run's
 * result -- uses this to stay byte-for-byte what it was before `useBigInts`: a compare over ordinary data
 * sees the same numbers, so its verdict and its report are unchanged. A value the number type cannot hold
 * is left a bigint (never rounded), which is the only thing a reader can honestly do with it.
 *
 * @param {*} v a value read through a `useBigInts` statement
 * @returns {*} the same value, with an exactly-representable bigint rendered as a JS number
 */
function natural(v) {
  if (typeof v !== 'bigint') return v;
  return v >= MIN_SAFE_BIGINT && v <= MAX_SAFE_BIGINT ? Number(v) : v;
}

/** `natural` over a whole ROW object (`{ column: cell }`), returning a new object. */
function naturalRow(row) {
  const out = {};
  for (const key of Object.keys(row)) out[key] = natural(row[key]);
  return out;
}

/** `naturalRow` over a statement cursor (`iterate()`/`all()`): yields rows a reader compares as before. */
function* naturalRows(iter) {
  for (const row of iter) yield naturalRow(row);
}

/**
 * A value made JSON-safe for a run's result: `natural`-ize it first (an exactly-representable bigint
 * becomes the JS number it always was), then render any bigint a JS number CANNOT hold -- a 64-bit value
 * above 2^53, e.g. a row address -- as its decimal string, so `JSON.stringify(result)` still serializes
 * instead of throwing `Do not know how to serialize a BigInt`. An array is mapped element-wise; every
 * other value is returned unchanged. For ordinary data this is the identity, so a result stays
 * byte-for-byte what it was before `useBigInts`.
 *
 * @param {*} v a value that may contain a bigint
 * @returns {*} the same value with every bigint rendered JSON-safe
 */
function jsonSafe(v) {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(jsonSafe);
  return v;
}

/**
 * Per-table row counts of one open database, `{ tableName: rows }`. A virtual or broken table whose
 * rows SQLite refuses to count is recorded as `null` rather than failing the snapshot: the count is
 * the check's baseline, and a table the store cannot count is a fact about the store.
 */
function rowCounts(db) {
  const tables = {};
  for (const row of db.prepare('PRAGMA table_list').all()) {
    if (row.schema !== undefined && row.schema !== 'main') continue;
    if (String(row.name).startsWith('sqlite_')) continue;
    try {
      tables[row.name] = Number(db.prepare(`SELECT count(*) AS n FROM ${ident(row.name)}`).get().n);
    } catch {
      // expected: an external-content fts5 table whose content table is gone cannot be counted
      tables[row.name] = null;
    }
  }
  return tables;
}

/** `PRAGMA integrity_check` as `{ ok, detail }` -- `ok` only when SQLite answered exactly `ok`. */
function integrityCheck(db) {
  const rows = db.prepare('PRAGMA integrity_check').all();
  const ok = rows.length === 1 && rows[0].integrity_check === 'ok';
  return { ok, detail: ok ? 'ok' : rows.map((row) => row.integrity_check).join('; ') };
}

/**
 * Snapshot one source database into `dst` with `VACUUM INTO`.
 *
 * @returns {{ sourceBytes: number, sourceSha256: string, bytes: number, sha256: string, tables: object }}
 * @throws {UnreadableDatabaseError} when the source is not a readable database, naming `src`
 */
function snapshotDatabase({ src, dst, stagingDir, fs: fsImpl = fs } = {}) {
  const staged = stageSource(src, stagingDir, fsImpl);
  try {
    // The bytes AS READ, before the snapshot: a live source moves, so this is a record, never a
    // re-check (the manifest rule for the file step).
    const sourceBytes = fsImpl.statSync(src).size;
    const sourceSha256 = sha256File(src, fsImpl);
    const source = openReadOnly(staged.copy, { file: src, operation: 'snapshot' });
    try {
      source.prepare('VACUUM INTO ?').run(dst);
    } finally {
      source.close();
    }
    const snap = openReadOnly(dst, { file: dst, operation: 'verify the snapshot of' });
    let tables;
    try {
      tables = rowCounts(snap);
    } finally {
      snap.close();
    }
    return {
      sourceBytes,
      sourceSha256,
      bytes: fsImpl.statSync(dst).size,
      sha256: sha256File(dst, fsImpl),
      tables,
    };
  } finally {
    fsImpl.rmSync(staged.dir, { recursive: true, force: true }); // however the call ends
  }
}

/**
 * The integrity of a snapshot the migrator already wrote: `PRAGMA integrity_check` = ok AND the same
 * per-table row counts the manifest recorded. Read-only; a live SOURCE is never consulted (it moves).
 */
function verifySnapshot({ file, tables = null, fs: fsImpl = fs } = {}) {
  let db;
  try {
    db = openReadOnly(file, { file, operation: 'verify' });
  } catch (error) {
    // HANDLE: a target that is no longer a database is a MISMATCH of this entry (the manifest says a
    // snapshot is here), reported by name rather than thrown past the caller's mismatch list.
    if (isUnreadableDatabaseError(error)) return { ok: false, reason: error.message };
    throw error; // RETHROW: anything else keeps today's behaviour
  }
  try {
    const integrity = integrityCheck(db);
    if (!integrity.ok) return { ok: false, reason: `${file}: integrity_check said "${integrity.detail}"` };
    if (tables) {
      const actual = rowCounts(db);
      for (const [table, rows] of Object.entries(tables)) {
        if (rows === null || rows === undefined) continue;
        if (actual[table] === undefined) return { ok: false, reason: `${file}: table ${table} is missing from the snapshot` };
        if (actual[table] !== rows) return { ok: false, reason: `${file}: table ${table} has ${actual[table]} row(s), the manifest recorded ${rows}` };
      }
    }
    return { ok: true };
  } finally {
    db.close();
  }
}

// ---- the brand census of an UNDECLARED nested database -------------------------------------------
//
// `brandDetector` / `homePathDetector` are deliberately local (the same rule census.js writes for
// itself): this module may not require census.js -- census.js requires THIS one for its opener, and a
// require cycle between two readers of the same brand data is not worth the shared half-page. The
// rule is built from ../brand.js's LEGACY data, which is what a source tree actually spells.

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function detectors(legacy) {
  const spellings = Array.isArray(legacy && legacy.spellings) ? legacy.spellings.filter(Boolean) : [];
  const brandRe = spellings.length ? new RegExp(spellings.map(escapeRegExp).join('|')) : null;
  const name = String((legacy && legacy.homeDirName) || '').replace(/^[.]+/, '');
  const pathRe = name ? new RegExp(`(?:^|[/\\\\])[.]?${escapeRegExp(name)}(?:[/\\\\]|$)`) : null;
  return { hasBrand: (text) => (brandRe ? brandRe.test(text) : false), hasPath: (text) => (pathRe ? pathRe.test(text) : false) };
}

/**
 * Count the brand-bearing and legacy-home-path cells of an UNDECLARED nested database: the
 * migrator does not rewrite such a file (no manifest declares its columns), it reports what it holds.
 * Counts only -- never a value, never a column name.
 *
 * @returns {{ brandCells: number, pathCells: number }}
 */
function countBrandCells({ db, brand = { legacy: LEGACY } } = {}) {
  const { hasBrand, hasPath } = detectors(brand.legacy);
  let brandCells = 0;
  let pathCells = 0;
  for (const fact of db.prepare('PRAGMA table_list').all()) {
    if (fact.schema !== undefined && fact.schema !== 'main') continue;
    if (fact.type !== 'table') continue; // a virtual/shadow table's rows are not the table's own
    if (String(fact.name).startsWith('sqlite_')) continue;
    for (const column of db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(fact.name)) {
      if (column.name === '') continue;
      // A user cell can hold an INTEGER above 2^53: read it as a bigint, or node:sqlite throws
      // ERR_OUT_OF_RANGE and the whole file step dies on a database it was only COUNTING (see
      // `useBigInts`). A bigint is never a brand or legacy-home-path spelling, so skipping it leaves
      // every ordinary count byte-identical (a small INTEGER cell matches neither detector anyway).
      const scan = useBigInts(db.prepare(`SELECT ${ident(column.name)} AS v FROM ${ident(fact.name)}`));
      for (const row of scan.iterate()) {
        if (row.v === null || row.v === undefined) continue;
        if (typeof row.v === 'bigint') continue; // an INTEGER cell is never a brand/path spelling
        const text = typeof row.v === 'string' ? row.v : String(row.v);
        if (hasBrand(text)) brandCells += 1;
        if (hasPath(text)) pathCells += 1;
      }
    }
  }
  return { brandCells, pathCells };
}

module.exports = {
  SQLITE_MAGIC,
  UnreadableDatabaseError,
  isUnreadableDatabaseError,
  isSqliteFile,
  hasSqliteMagic,
  openReadOnly,
  useBigInts,
  natural,
  naturalRow,
  naturalRows,
  jsonSafe,
  withStagedSource,
  snapshotDatabase,
  verifySnapshot,
  rowCounts,
  integrityCheck,
  countBrandCells,
  sha256File,
};
