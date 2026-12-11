'use strict';

// The acceptance comparator for the incremental sync.
//
// Two migrated target trees built from the SAME source snapshot -- one by the incremental sync (T_n+1),
// one by a fresh full migration (full_n+1) -- must be EQUAL. This module compares two target roots and
// reports the difference as COUNTS and NAMES only: table names, file paths and hashed row keys. A cell
// value never reaches the result (the JSON payload is safe to log and to keep).
//
//   const { equal, dbs, files, ms } = checkEqual({ a: '<T_n+1>/.memda', b: '<full_n+1>/.memda' });
//
// WHAT IS COMPARED
//   * DBs: every file under both roots whose 16-byte header is the SQLite magic (backup.js's
//     `isSqliteFile`, NOT the extension). Each pair is opened READ-ONLY (journal_mode is never touched)
//     and the second is ATTACHed to the first as `b`, so every comparison is one SQL statement:
//       - `sqlite_master` (type, name, tbl_name, sql) equal as a SET -> `schemaEqual`;
//       - every ordinary table (the FTS shadow tables included) keyed the same way the sync keys it:
//         an INTEGER PRIMARY KEY alias by `rowid`, a declared PK / WITHOUT ROWID PK by its columns,
//         anything else as a whole-row multiset (`EXCEPT` both ways plus counts). `mode` names the
//         comparison that ran; `onlyA`/`onlyB` are rows the other side has no keyed match for and
//         `differ` is rows with the same key but a column that `IS NOT` the other's.
//       - an FTS5 virtual table whose shadow tables differ is ALSO compared logically: the content
//         rowids must be equal in both, and `SELECT rowid FROM t WHERE t MATCH ?` must return equal
//         sets for the sampled tokens. A table is equal when its shadow tables are equal OR when the
//         logical comparison passes.
//   * files: both roots walked with lstat (a link is compared by its TEXT, never followed), comparing
//     type, `mode & 0o7777`, size and streamed sha256, and a symlink's target text. The DB files
//     compared above (and their -wal/-shm/-journal sidecars) are skipped here.
//   * run records: `excludeRel` globs (relative to the root) are skipped and LISTED. The default is
//     `migrate/**`: the journal, lock, files-manifest, set-aside-manifest and backups a run writes
//     under the target, whose timestamps and ids differ between any two runs by construction. Never
//     exclude data -- see the module report for the full run-record path list (migrated-from.json and
//     clean-shutdown.marker sit OUTSIDE migrate/ and are NOT in the default; the caller adds them).
//
// PERFORMANCE: both comparisons run in bounded memory, so a database far larger than memory compares
// in one pass. The row comparison is SQL-side; the only JS
// row materialisation is up to MAX_KEY_SAMPLES differing keys per table (hashed, never returned raw)
// and the bounded FTS token sample. File bytes are hashed by a stream, never read whole.
//
// CLI: none. This module only exports; the `migrate --sync --check-equal` flag drives it
// (see sync/file-proof.js).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SQLITE_MAGIC = 'SQLite format 3\u0000';
const SQLITE_MAGIC_LENGTH = SQLITE_MAGIC.length; // 16
const DEFAULT_EXCLUDE_REL = Object.freeze(['migrate/**']);
const DEFAULT_SAMPLE_TOKENS = 200;
const MAX_KEY_SAMPLES = 50;
const MAX_FILE_NAMES = 50;
const HASH_CHUNK = 1 << 20;
// How many content rows the FTS token sampler reads to build its candidate vocabulary. Bounded: the
// comparison only needs a representable sample, not the whole corpus.
const FTS_TOKEN_ROW_LIMIT = 5000;

// ---- globs (relative paths, POSIX separators) ------------------------------------------------------

// The ORIGINAL character-by-character compiler, kept verbatim for every glob that carries no `**`
// segment: `*`/`?` stay inside one segment, so a no-`**` glob behaves exactly as it always has.
function legacyGlobToRegExp(clean) {
  let out = '';
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '*') {
      if (clean[i + 1] === '*') { out += '.*'; i += 1; } else { out += '[^/]*'; }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

// A glob that carries a whole `**` SEGMENT is compiled segment by segment: `**` is zero or more whole
// segments, EXCEPT trailing, where it requires at least one so `migrate/**` matches `migrate/...` and
// nothing else. Inside such a glob `*`/`?` stay inside one segment. Deliberately its own code: this
// comparator is independent of files/parts.
function starStarGlobToRegExp(clean) {
  const segments = clean.split('/');
  let out = '';
  for (let i = 0; i < segments.length; i += 1) {
    const last = i === segments.length - 1;
    if (segments[i] === '**') {
      out += last ? '[^/]+(?:/[^/]+)*' : '(?:[^/]+/)*';
      continue;
    }
    for (const ch of segments[i]) {
      if (ch === '*') out += '[^/]*';
      else if (ch === '?') out += '[^/]';
      else if ('\\^$.|+()[]{}'.includes(ch)) out += `\\${ch}`;
      else out += ch;
    }
    if (!last) out += '/';
  }
  return out;
}

function globToRegExp(glob) {
  const clean = String(glob).replace(/\\/g, '/');
  const source = clean.split('/').includes('**')
    ? starStarGlobToRegExp(clean)
    : legacyGlobToRegExp(clean);
  return new RegExp(`^${source}$`);
}

function makeExcluder(globs) {
  const patterns = (globs || []).map(globToRegExp);
  if (patterns.length === 0) return () => false;
  return (rel) => patterns.some((re) => re.test(rel));
}

// ---- small SQL / fs helpers -----------------------------------------------------------------------

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;
const quoteLiteral = (value) => `'${String(value).replace(/'/g, "''")}'`;

function isSqliteFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(SQLITE_MAGIC_LENGTH);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    return read === buf.length && buf.toString('latin1') === SQLITE_MAGIC;
  } catch {
    // REPORT: an unreadable header means "not a database"; the file walk still reports it as a file.
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* expected: the descriptor is already gone */ }
    }
  }
}

// Streamed in 1 MiB chunks (a real home holds files over 2 GiB: readFileSync throws RangeError on those).
function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(HASH_CHUNK);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

// A URI the ATTACH opens read-only, so comparison never creates a -wal/-shm beside the file.
function readOnlyUri(file) {
  const url = new URL('file://');
  url.pathname = path.resolve(file);
  url.searchParams.set('mode', 'ro');
  return url.href;
}

// A key tuple is hashed, never returned: the result holds names and counts, never a cell value.
function hashKey(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// ---- walking one target root ----------------------------------------------------------------------

function walkTree(root, isExcluded) {
  const entries = new Map();
  const excluded = [];
  const sqlite = new Set();
  const visit = (dir, relBase) => {
    let names;
    try {
      names = fs.readdirSync(dir).sort();
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return; // HANDLE: no such tree
      throw error; // RETHROW: EACCES and friends are not "an empty tree"
    }
    for (const name of names) {
      const abs = path.join(dir, name);
      const rel = relBase ? `${relBase}/${name}` : name;
      if (isExcluded(rel)) { excluded.push(rel); continue; }
      const st = fs.lstatSync(abs); // never follow a link: a link is data, its target is not walked
      if (st.isSymbolicLink()) {
        entries.set(rel, { kind: 'symlink', mode: st.mode & 0o7777, link: fs.readlinkSync(abs) });
        continue;
      }
      if (st.isDirectory()) {
        entries.set(rel, { kind: 'dir', mode: st.mode & 0o7777 });
        visit(abs, rel);
        continue;
      }
      if (st.isFile()) {
        entries.set(rel, { kind: 'file', mode: st.mode & 0o7777, size: st.size, abs });
        if (isSqliteFile(abs)) sqlite.add(rel);
        continue;
      }
      entries.set(rel, { kind: 'other', mode: st.mode & 0o7777 }); // a socket/fifo/device: recorded, skipped
    }
  };
  visit(root, '');
  return { entries, excluded, sqlite };
}

// ---- per-DB comparison ----------------------------------------------------------------------------

function schemaSetRows(db, schema) {
  const prefix = schema === 'main' ? '' : `${schema}.`;
  const rows = db.prepare(`SELECT type, name, tbl_name, sql FROM ${prefix}sqlite_master ORDER BY type, name`).all();
  return rows.map((r) => `${r.type}\u0000${r.name}\u0000${r.tbl_name}\u0000${r.sql === null ? '\u0000null' : r.sql}`);
}

const isVirtualSql = (sql) => typeof sql === 'string' && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(sql);

function tableNames(db) {
  const rows = db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type='table' UNION SELECT name, sql FROM b.sqlite_master WHERE type='table'",
  ).all();
  const names = new Set();
  for (const row of rows) if (!isVirtualSql(row.sql)) names.add(row.name);
  return [...names].sort();
}

// FTS tables present under BOTH roots, matched by NAME: a virtual table whose `sql` drifted is still the
// same FTS table (its drift already fails schemaEqual). A table under only one root has no counterpart to
// compare against and is reported as a schema/file difference instead.
function ftsTableNames(db) {
  const rows = db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type='table' UNION SELECT name, sql FROM b.sqlite_master WHERE type='table'",
  ).all();
  const names = new Set();
  for (const row of rows) {
    if (isVirtualSql(row.sql) && /USING\s+fts5\b/i.test(row.sql)) names.add(row.name);
  }
  return [...names].filter((n) => tableExists(db, 'main', n) && tableExists(db, 'b', n)).sort();
}

function shadowTableNames(db, ftsName) {
  const prefix = `${ftsName}_`;
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' UNION SELECT name FROM b.sqlite_master WHERE type='table'")
    .all().map((r) => r.name).filter((n) => n.startsWith(prefix)).sort();
}

function tableColumns(db, name) {
  // main's metadata: schemaEqual has already proven both sides carry the same DDL when it matters.
  const rows = db.prepare(`SELECT * FROM pragma_table_xinfo(${quoteLiteral(name)})`).all();
  return rows.map((r) => ({ name: r.name, type: r.type, pk: Number(r.pk) || 0, hidden: Number(r.hidden) || 0 }));
}

function pkIsRealIndex(db, name) {
  const rows = db.prepare(`SELECT origin FROM pragma_index_list(${quoteLiteral(name)})`).all();
  return rows.some((r) => r.origin === 'pk');
}

function countRows(db, schema, name) {
  const prefix = schema === 'main' ? '' : `${schema}.`;
  return db.prepare(`SELECT COUNT(*) AS c FROM ${prefix}${quoteIdent(name)}`).get().c;
}

function tableExists(db, schema, name) {
  const prefix = schema === 'main' ? '' : `${schema}.`;
  return Boolean(db.prepare(`SELECT 1 FROM ${prefix}sqlite_master WHERE type='table' AND name = ?`).get(name));
}

// The comparison mode, from SQLite's own metadata: an INTEGER PRIMARY KEY alias appears in NO index,
// so a declared PK column with no origin='pk' index is the rowid alias.
function comparisonMode(db, name, columns) {
  const pk = columns.filter((c) => c.pk > 0).sort((x, y) => x.pk - y.pk);
  if (pk.length === 0) return { mode: 'multiset', key: [] };
  if (pkIsRealIndex(db, name)) return { mode: 'pk', key: pk.map((c) => c.name) };
  return { mode: 'rowid', key: ['rowid'] };
}

function tableEqual(row) {
  return row.mode !== 'absent' && row.rowsA === row.rowsB && row.onlyA === 0 && row.onlyB === 0 && row.differ === 0;
}

// The differing keys, up to MAX_KEY_SAMPLES, hashed -- the only rows this module ever materialises.
// Each query is a complete SELECT producing one `k` column, so a predicate that needs both sides keeps
// its own FROM/JOIN scope.
function sampleKeys(db, queries) {
  const out = [];
  for (const query of queries) {
    if (!query || out.length >= MAX_KEY_SAMPLES) continue;
    const limit = MAX_KEY_SAMPLES - out.length;
    let rows;
    try {
      rows = db.prepare(`${query} LIMIT ${limit}`).all();
    } catch {
      // HANDLE: a table this build cannot key is reported by count alone; samples are best-effort.
      return out;
    }
    for (const row of rows) out.push(hashKey(String(row.k)));
  }
  return out.slice(0, MAX_KEY_SAMPLES);
}

function compareTable(db, name) {
  const presentA = tableExists(db, 'main', name);
  const presentB = tableExists(db, 'b', name);
  if (!presentA || !presentB) {
    const rowsA = presentA ? countRows(db, 'main', name) : 0;
    const rowsB = presentB ? countRows(db, 'b', name) : 0;
    return {
      name, rowsA, rowsB, onlyA: presentA ? rowsA : 0, onlyB: presentB ? rowsB : 0, differ: 0, mode: 'absent', samples: [],
    };
  }
  const qt = quoteIdent(name);
  const columns = tableColumns(db, name);
  const spec = comparisonMode(db, name, columns);
  const rowsA = countRows(db, 'main', name);
  const rowsB = countRows(db, 'b', name);

  if (spec.mode === 'multiset') {
    const onlyA = db.prepare(`SELECT COUNT(*) AS c FROM (SELECT * FROM ${qt} EXCEPT SELECT * FROM b.${qt})`).get().c;
    const onlyB = db.prepare(`SELECT COUNT(*) AS c FROM (SELECT * FROM b.${qt} EXCEPT SELECT * FROM ${qt})`).get().c;
    return { name, rowsA, rowsB, onlyA, onlyB, differ: 0, mode: 'multiset', samples: [] };
  }

  const keyMatch = spec.key.map((k) => `x.${quoteIdent(k)} IS y.${quoteIdent(k)}`).join(' AND ');
  const nonKey = columns.filter((c) => c.hidden === 0 && !spec.key.includes(c.name)).map((c) => c.name);
  const notExistsA = `NOT EXISTS (SELECT 1 FROM b.${qt} y WHERE ${keyMatch})`;
  const notExistsB = `NOT EXISTS (SELECT 1 FROM ${qt} x WHERE ${keyMatch})`;
  const differExpr = nonKey.length ? nonKey.map((c) => `x.${quoteIdent(c)} IS NOT y.${quoteIdent(c)}`).join(' OR ') : null;

  const onlyA = db.prepare(`SELECT COUNT(*) AS c FROM ${qt} x WHERE ${notExistsA}`).get().c;
  const onlyB = db.prepare(`SELECT COUNT(*) AS c FROM b.${qt} y WHERE ${notExistsB}`).get().c;
  const differ = differExpr
    ? db.prepare(`SELECT COUNT(*) AS c FROM ${qt} x JOIN b.${qt} y ON ${keyMatch} WHERE ${differExpr}`).get().c
    : 0;
  const keySelect = (alias) => spec.key.map((k) => `quote(${alias}.${quoteIdent(k)})`).join(" || '|' ||");
  const samples = (onlyA || onlyB || differ)
    ? sampleKeys(db, [
      `SELECT ${keySelect('x')} AS k FROM ${qt} x WHERE ${notExistsA}`,
      `SELECT ${keySelect('y')} AS k FROM b.${qt} y WHERE ${notExistsB}`,
      differExpr ? `SELECT ${keySelect('x')} AS k FROM ${qt} x JOIN b.${qt} y ON ${keyMatch} WHERE ${differExpr}` : null,
    ])
    : [];
  return { name, rowsA, rowsB, onlyA, onlyB, differ, mode: spec.mode, samples };
}

// ---- FTS5 logical comparison ----------------------------------------------------------------------

// The vocabulary, in two attempts. fts5vocab is the exact answer, but this SQLite build resolves the
// table argument in the VOCAB table's own schema, so a TEMP vocab can only see TEMP tables and an
// attached/read-only schema refuses the DDL -- the read throws "no such fts5 table". The fallback
// derives candidate tokens from the content columns, which MATCH then asks in the corpus's own terms.
function tryFtsVocab(db, name, limit, serial) {
  const vocab = `check_equal_vocab_${serial}`;
  try {
    db.exec(`CREATE VIRTUAL TABLE temp.${quoteIdent(vocab)} USING fts5vocab(${quoteIdent(name)}, 'row')`);
    const rows = db.prepare(`SELECT term FROM temp.${quoteIdent(vocab)} LIMIT ${limit}`).all();
    const terms = rows.map((r) => r.term).filter((t) => typeof t === 'string' && t.length > 0);
    return terms.length ? terms : null;
  } catch {
    return null; // expected: this build cannot resolve a main-schema FTS table from a TEMP vocab
  }
}

function contentTokens(db, schema, name, limit) {
  const columns = tableColumns(db, name).filter((c) => c.hidden === 0).map((c) => c.name);
  if (columns.length === 0) return [];
  const prefix = schema === 'main' ? '' : `${schema}.`;
  const rows = db.prepare(
    `SELECT ${columns.map(quoteIdent).join(', ')} FROM ${prefix}${quoteIdent(name)} LIMIT ${FTS_TOKEN_ROW_LIMIT}`,
  ).all();
  const tokens = new Set();
  for (const row of rows) {
    for (const col of columns) {
      const value = row[col];
      if (value === null || value === undefined) continue;
      for (const tok of String(value).toLowerCase().split(/[^\p{L}\p{N}]+/u)) if (tok) tokens.add(tok);
    }
  }
  return [...tokens].sort().slice(0, limit);
}

function setsEqual(db, selectA, selectB) {
  const aMinusB = db.prepare(`SELECT COUNT(*) AS c FROM (${selectA} EXCEPT ${selectB})`).get().c;
  const bMinusA = db.prepare(`SELECT COUNT(*) AS c FROM (${selectB} EXCEPT ${selectA})`).get().c;
  return aMinusB === 0 && bMinusA === 0;
}

// The external content table an FTS5 table names (`content='prompts'`), or null for a regular or
// contentless (`content=''`) one.
function ftsContentTable(db, schema, name) {
  const prefix = schema === 'main' ? '' : `${schema}.`;
  const row = db.prepare(`SELECT sql FROM ${prefix}sqlite_master WHERE type='table' AND name = ?`).get(name);
  const m = row && /\bcontent\s*=\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z_][\w$]*))/i.exec(row.sql || '');
  const content = m ? (m[1] ?? m[2] ?? m[3]) : '';
  return content ? content : null;
}

function compareFts(db, name, sampleTokens, tableResults, serial) {
  const qt = quoteIdent(name);
  const shadows = shadowTableNames(db, name);
  const shadowEqual = shadows.length > 0
    && shadows.every((s) => { const r = tableResults.get(s); return r ? tableEqual(r) : true; });
  // An external-content FTS table whose content table is gone from its own schema cannot be read at all:
  // every read, even `SELECT rowid`, goes through to `<schema>.<content>` and throws "no such table" (the
  // domain split's `_retired_split__prompts_fts` in task-manager.db, whose `prompts` moved to core.db).
  // Its only state is its shadow tables, which the table comparison above already covered, so it is
  // judged by them alone and named `content_missing` in the result rather than skipped silently.
  const content = ftsContentTable(db, 'main', name) || ftsContentTable(db, 'b', name);
  if (content && !(tableExists(db, 'main', content) && tableExists(db, 'b', content))) {
    return { table: name, shadowEqual, logicalEqual: null, logical: 'content_missing', tokens: 0, equal: shadowEqual };
  }
  const rowidsEqual = setsEqual(db, `SELECT rowid FROM ${qt}`, `SELECT rowid FROM b.${qt}`);

  const tokens = [...new Set([
    ...(tryFtsVocab(db, name, sampleTokens, serial) || contentTokens(db, 'main', name, sampleTokens)),
    ...contentTokens(db, 'b', name, sampleTokens),
  ])].sort().slice(0, sampleTokens);

  let matchesEqual = true;
  for (const token of tokens) {
    if (!matchSetsEqual(db, name, `"${token}"`)) { matchesEqual = false; break; }
  }

  const logicalEqual = rowidsEqual && matchesEqual;
  return { table: name, shadowEqual, logicalEqual, tokens: tokens.length, equal: shadowEqual || logicalEqual };
}

// Set equality of the MATCH result in SQL (one statement each way, no JS row materialisation): with both
// sides in a single connection this is exactly `EXCEPT` both ways.
function matchSetsEqual(db, name, match) {
  const qt = quoteIdent(name);
  const aMinusB = db.prepare(
    `SELECT COUNT(*) AS c FROM (SELECT rowid FROM ${qt} WHERE ${qt} MATCH ? EXCEPT SELECT rowid FROM b.${qt} WHERE ${qt} MATCH ?)`,
  ).get(match, match).c;
  if (aMinusB !== 0) return false;
  const bMinusA = db.prepare(
    `SELECT COUNT(*) AS c FROM (SELECT rowid FROM b.${qt} WHERE ${qt} MATCH ? EXCEPT SELECT rowid FROM ${qt} WHERE ${qt} MATCH ?)`,
  ).get(match, match).c;
  return bMinusA === 0;
}

// ---- one database ---------------------------------------------------------------------------------

function compareDb(fileA, fileB, rel, sampleTokens, serialBase) {
  const db = new DatabaseSync(fileA, { readOnly: true });
  try {
    db.exec(`ATTACH DATABASE ${quoteLiteral(readOnlyUri(fileB))} AS b`);
    const schemaEqual = JSON.stringify(schemaSetRows(db, 'main')) === JSON.stringify(schemaSetRows(db, 'b'));
    const tables = tableNames(db).map((n) => compareTable(db, n));
    const tableResults = new Map(tables.map((t) => [t.name, t]));
    const ftsNames = ftsTableNames(db);
    const ftsLogical = ftsNames.map((n, i) => compareFts(db, n, sampleTokens, tableResults, serialBase + i));
    const shadowNames = new Set(ftsNames.flatMap((n) => shadowTableNames(db, n)));
    const nonShadowEqual = tables.every((t) => shadowNames.has(t.name) || tableEqual(t));
    const equal = schemaEqual && nonShadowEqual && ftsLogical.every((f) => f.equal);
    return { file: rel, tables, ftsLogical, schemaEqual, equal };
  } finally {
    db.close();
  }
}

// ---- the whole comparison -------------------------------------------------------------------------

function compareFiles(treeA, treeB, skipRel) {
  const names = new Set();
  let onlyA = 0;
  let onlyB = 0;
  let differ = 0;
  const all = new Set([...treeA.entries.keys(), ...treeB.entries.keys()]);
  for (const rel of [...all].sort()) {
    if (skipRel(rel)) continue;
    const ea = treeA.entries.get(rel);
    const eb = treeB.entries.get(rel);
    if (!eb) { onlyA += 1; names.add(rel); continue; }
    if (!ea) { onlyB += 1; names.add(rel); continue; }
    if (!fileEntriesEqual(rel, ea, eb, treeA, treeB)) { differ += 1; names.add(rel); }
  }
  return {
    onlyA,
    onlyB,
    differ,
    names: [...names].sort().slice(0, MAX_FILE_NAMES),
    excluded: [...new Set([...treeA.excluded, ...treeB.excluded])].sort(),
  };
}

function fileEntriesEqual(rel, ea, eb, treeA, treeB) {
  if (ea.kind !== eb.kind || ea.mode !== eb.mode) return false;
  if (ea.kind === 'file') {
    if (ea.size !== eb.size) return false;
    return sha256File(ea.abs) === sha256File(eb.abs);
  }
  if (ea.kind === 'symlink') return ea.link === eb.link;
  return true; // dir / other: type and mode already agree
}

function normalizeDbFiles(dbFiles) {
  if (!dbFiles) return null;
  const set = new Set();
  for (const entry of dbFiles) {
    const clean = String(entry).replace(/\\/g, '/').replace(/^\.\//, '');
    set.add(clean);
  }
  return set;
}

/**
 * Compare two migrated target roots and report the differences as counts and names only.
 *
 * @param {{ a: string, b: string, dbFiles?: string[], excludeRel?: string[], sampleTokens?: number }} options
 * @returns {{ equal: boolean, dbs: object[], files: object, ms: number }}
 */
function checkEqual({ a, b, dbFiles = null, excludeRel = DEFAULT_EXCLUDE_REL, sampleTokens = DEFAULT_SAMPLE_TOKENS } = {}) {
  if (!a || !b) throw new TypeError('checkEqual: a and b (the two target roots) are required');
  const started = Date.now();
  const isExcluded = makeExcluder(excludeRel);
  const treeA = walkTree(a, isExcluded);
  const treeB = walkTree(b, isExcluded);

  // DBs compared above: the SQLite files present under BOTH roots (a db under only one is a file diff,
  // reported below). `dbFiles` narrows the set to exactly the paths the caller names.
  const only = normalizeDbFiles(dbFiles);
  const compared = [...treeA.sqlite].filter((rel) => treeB.sqlite.has(rel) && (!only || only.has(rel))).sort();

  const dbs = compared.map((rel, i) => compareDb(path.join(a, rel), path.join(b, rel), rel, sampleTokens, i * 1000));

  const dbRelSet = new Set(compared);
  const sidecar = /-(wal|shm|journal)$/;
  const skipRel = (rel) => {
    if (dbRelSet.has(rel)) return true;
    const base = rel.replace(sidecar, '');
    if (base === rel) return false;
    return treeA.sqlite.has(base) || treeB.sqlite.has(base);
  };
  const files = compareFiles(treeA, treeB, skipRel);

  const equal = files.onlyA === 0 && files.onlyB === 0 && files.differ === 0 && dbs.every((d) => d.equal);
  return { equal, dbs, files, ms: Date.now() - started };
}

module.exports = {
  checkEqual,
  DEFAULT_EXCLUDE_REL,
  DEFAULT_SAMPLE_TOKENS,
  MAX_KEY_SAMPLES,
  MAX_FILE_NAMES,
};
