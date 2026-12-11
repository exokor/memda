'use strict';

// The child half of `page-delta.js`: page comparison and row-candidate selection. `page-map.js`'s `scanPages` is
// ASYNCHRONOUS (worker threads) while the migrator's transform-dbs seam is synchronous, so the page work
// runs HERE, in a child process the parent waits on with `execFileSync` (page-delta.js:runChild) --
// exactly the shape backup.js:backupInto uses for the online backup API.
//
// argv: <this file> <op> <args.json>, op = `build` | `changed`.
//   build    -- scan `args.snap` once and write its artifacts beside it (page-delta.js:writeArtifacts).
//   changed  -- scan `args.newFile` once and emit the page delta against `args.oldSnap`'s artifacts:
//               its own `args.newBase` page files, one `<candDir>/<i>.new.i64` / `<i>.old.i64` per
//               changed table (big-endian int64 rowids), and a JSON summary at `args.summary`.
//
// A `PageMapRefusal` (wal_not_empty / corrupt_tree / not_sqlite) is written on stderr as
// `__PAGEMAP_REFUSAL__ <code> <message>` and the exit status is non-zero; the parent turns that line
// back into an error whose `code` is the refusal code. Any other failure is the child's own stack on
// stderr, rethrown by the parent.

const fs = require('node:fs');
const path = require('node:path');

const { scanPages, pageOwners, leafRowids, buildOverflowOwners, overflowOwnerOf, readOverflowOwners } = require('./page-map');
const { PageMapRefusal, artifactPaths, rootsOf, writeArtifacts } = require('./page-delta');
const { schemaSignature } = require('./db-delta');
// The additive-schema verdict shared with `syncDb`'s own schema gate (db-delta.js).
const { schemaDiff } = require('./schema-diff');

const writeJson = (file, value) => fs.writeFileSync(file, Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'));

// The per-page byte files beside `base` (hashes / types / owners). The overflow map (`base.ovf`) is
// written by `changedOp` below from the scan it already holds: `buildOverflowOwners` needs
// `scan.next4`, which is the child's own shared-memory view and cannot cross the process boundary, so
// the buffer is produced here and the parent only reads it back when it promotes the next base.
function writePageFiles(base, scan, owners) {
  const paths = artifactPaths(base);
  const pageCount = scan.pageCount;
  fs.writeFileSync(paths.hashes, Buffer.from(scan.hashes));
  fs.writeFileSync(paths.types, Buffer.from(scan.types));
  const ownerBuf = Buffer.allocUnsafe(pageCount * 4);
  for (let page = 1; page <= pageCount; page += 1) ownerBuf.writeInt32LE(owners[page] | 0, (page - 1) * 4);
  fs.writeFileSync(paths.owners, ownerBuf);
}

function writeRowids(file, values) {
  const buf = Buffer.allocUnsafe(values.length * 8);
  for (let i = 0; i < values.length; i += 1) buf.writeBigInt64BE(BigInt(values[i]), i * 8);
  return fs.writeFileSync(file, buf);
}

function readInt32Owners(file, pageCount) {
  const buf = fs.readFileSync(file);
  if (buf.length !== pageCount * 4) throw new Error(`page-delta child: ${file} is not ${pageCount} owner entries`);
  const owners = new Int32Array(pageCount + 1);
  for (let page = 1; page <= pageCount; page += 1) owners[page] = buf.readInt32LE((page - 1) * 4);
  return owners;
}

// Roots-moved guard: a source that was VACUUMed between two passes keeps the SAME SQL (so the schema
// signature matches and `schemaDiff` is never consulted) but gets NEW rootpages for every table and index.
// The owner map below keys a page by its OWNER ROOTPAGE, so a moved root makes `(oldOwners[page] | 0) === R`
// match ANOTHER object's old leaves: the candidates for this table are wrong and a deletion in the source
// is missed (the delta verify then refuses the pass). The page compare is therefore valid only when every object present on BOTH sides
// keeps its rootpage. An object present only on the NEW side is the ADDITIVE case, not a move. A base
// meta with no `roots` array at all (written before this check) is treated as MOVED: never compare pages
// against a base whose roots are unknown.
function rootsMoved(baseRoots, newRoots) {
  if (!Array.isArray(baseRoots)) return true;
  const nowByName = new Map(newRoots.map((row) => [row.name, row.rootpage]));
  for (const row of baseRoots) {
    const now = nowByName.get(row.name);
    if (now !== undefined && now !== row.rootpage) return true;
  }
  return false;
}

// `build`: one sequential pass + owners + the overflow map + the schema signature, then the artifacts.
async function buildOp(args) {
  const scan = await scanPages(args.snap, { threads: args.threads, refuseWal: false });
  const roots = rootsOf(args.snap);
  const owners = pageOwners(scan, roots);
  const ovf = buildOverflowOwners(args.snap, scan, owners, { usable: scan.usable });
  const schemaSig = schemaSignature(args.snap, true);
  const meta = writeArtifacts(args.snap, { scan, owners, roots, schemaSig, ovf });
  writeJson(args.summary, { mode: 'page', pageSize: meta.pageSize, pageCount: meta.pageCount, schemaSig, at: meta.at });
}

// `changed`: the page delta of the new file against the base's artifacts.
async function changedOp(args) {
  const started = Date.now();
  const newScan = await scanPages(args.newFile, { threads: args.threads, refuseWal: args.refuseWal });
  const pagesTotal = newScan.pageCount;
  const tOwners = Date.now();
  const schemaSig = schemaSignature(args.newFile, true);
  const fallback = (reason, extra = {}) => writeJson(args.summary, { mode: 'fallback', reason, pagesTotal, pagesChanged: 0, ms: { scan: tOwners - started, owners: 0, leaves: 0 }, ...extra });
  // A differing signature is not automatically fatal. `schemaDiff` answers whether the change is
  // ADDITIVE (an added index/table/trigger/view, with every shared object byte-identical and every shared
  // rootpage in place); only a NOT-additive difference keeps today's named fallback, and the reason it
  // names is what the caller reports.
  let schema = null;
  if (schemaSig !== args.oldMeta.schemaSig) {
    schema = schemaDiff(args.oldSnap, args.newFile, true);
    if (!schema.additive) return fallback(schema.reason || 'schema_changed', { schema: { additive: false, reason: schema.reason || 'schema_changed' } });
  }
  // Roots-moved guard: the base and the new file must be page-comparable (same object -> same rootpage)
  // before the owner map below is trusted. A moved (or unknown) base root falls back by name; the caller
  // renders the database WHOLE so the target still reflects the source exactly. An object present only on
  // the new side is the additive case, not a move, and is left to the additive handling below.
  const newRoots = rootsOf(args.newFile);
  if (rootsMoved(args.oldMeta.roots, newRoots)) return fallback('roots_moved');
  if (newScan.pageSize !== args.oldMeta.pageSize) return fallback('page_size_changed');

  const newOwners = pageOwners(newScan, newRoots);
  const tLeaves = Date.now();
  // An ADDED table has no old side, so it has no comparable pages at all: its whole row set is new, and
  // the candidates loop below never sees it (a page-owned-by-R scan would find nothing to compare
  // against). It travels as a WHOLE table instead -- the same `kind: 'whole'` entry a WITHOUT ROWID
  // table uses -- which `syncDb` fills unfiltered from the new snapshot.
  const addedTables = new Set(schema ? schema.tablesAdded.map((row) => row.name) : []);
  // A REPLACED table (a shared table whose DDL changed) is rebuilt whole by the apply, so every
  // page it owns is stale by construction: it travels exactly like an added one, as `{kind: 'whole'}`,
  // and `syncDb` fills it unfiltered from the new snapshot. Both spellings come from the same verdict.
  const replacedTables = new Set(schema ? (schema.tablesReplaced || []).map((row) => row.name) : []);

  const oldCount = args.oldMeta.pageCount;
  const newCount = newScan.pageCount;
  const oldOwners = readInt32Owners(args.oldPaths.owners, oldCount);
  const oldHashes = fs.readFileSync(args.oldPaths.hashes);
  const oldTypes = fs.readFileSync(args.oldPaths.types);
  const oldOvf = readOverflowOwners(args.oldPaths.ovf);

  // The changed page set C: a differing hash, a differing OWNER (a page freed whole by a
  // whole-table DELETE is not rewritten, only unlinked), or a page past S_n's page count.
  //
  // The set is indexed to max(oldCount, newCount): a page that existed ONLY in the base (past the new
  // file's end) is changed on the OLD side. A source can shrink between snapshots while its rootpages
  // stay where they were (auto_vacuum + incremental_vacuum, or a VACUUM that leaves every root in
  // place), so the roots-moved guard does not fire and nothing else would ever revisit those leaves --
  // the rowids of rows the source DELETED on them would never reach `candOld`, and the delta would
  // leave them on the target. Every base-only page therefore counts as changed.
  const changed = new Uint8Array(Math.max(oldCount, newCount) + 1);
  const overlap = Math.min(oldCount, newCount);
  for (let page = 1; page <= overlap; page += 1) {
    if ((oldOwners[page] | 0) !== (newOwners[page] | 0)) { changed[page] = 1; continue; }
    if (Buffer.compare(oldHashes.subarray((page - 1) * 20, page * 20), newScan.hashes.subarray((page - 1) * 20, page * 20)) !== 0) changed[page] = 1;
  }
  for (let page = overlap + 1; page <= newCount; page += 1) changed[page] = 1;
  for (let page = newCount + 1; page <= oldCount; page += 1) changed[page] = 1; // base-only pages: the shrink
  let pagesChanged = 0;
  for (let page = 1; page < changed.length; page += 1) pagesChanged += changed[page];

  // Per table root. A table with no candidates is omitted from the map.
  const counts = [];
  const tables = [];
  for (const root of newRoots) {
    if (root.type !== 'table') continue; // an index b-tree is derived: it only takes part in the owner compare
    const R = root.rootpage;
    const leafType = root.withoutRowid ? 10 : 13;
    let count = 0;
    // A WITHOUT ROWID table is an index b-tree: its interior cells (type 2) are entries too.
    for (let page = 1; page <= newCount; page += 1) {
      const t = newScan.types[page - 1];
      if ((newOwners[page] | 0) === R && (t === leafType || (root.withoutRowid && t === 2))) count += newScan.ncell[page - 1];
    }
    counts.push([root.name, count]);

    // An ADDED table (no old side at all) travels WHOLE, all rows new (see `addedTables` above).
    // So does a REPLACED table (its DDL changed, so the apply rebuilds it whole).
    if (addedTables.has(root.name) || replacedTables.has(root.name)) { tables.push({ table: root.name, kind: 'whole' }); continue; }

    if (root.withoutRowid) {
      // A WITHOUT ROWID table has no physical rowid to filter on: any changed page it owns is its whole
      // table (v1: table-scoped anti-join). A base-only page past the new end is changed too, so a
      // shrink that freed an old page of this table still marks it.
      let touched = false;
      for (let page = 1; page < changed.length && !touched; page += 1) {
        if (!changed[page]) continue;
        if ((newOwners[page] | 0) === R) touched = true;
        else if (page <= oldCount && (oldOwners[page] | 0) === R) touched = true;
      }
      if (touched) tables.push({ table: root.name, kind: 'whole' });
      continue;
    }

    const newLeaves = [];
    const oldLeaves = [];
    for (let page = 1; page < changed.length; page += 1) {
      if (!changed[page]) continue;
      if (page <= newCount && (newOwners[page] | 0) === R && newScan.types[page - 1] === 13) newLeaves.push(page);
      if (page <= oldCount && (oldOwners[page] | 0) === R && oldTypes[page - 1] === 13) oldLeaves.push(page);
    }
    const setNew = new Set();
    const setOld = new Set();
    for (const rowids of leafRowids(args.newFile, newLeaves, { usable: newScan.usable }).values()) for (const v of rowids) setNew.add(v);
    for (const rowids of leafRowids(args.oldSnap, oldLeaves, { usable: newScan.usable }).values()) for (const v of rowids) setOld.add(v);
    // A same-size in-place payload overwrite can change an OVERFLOW page while its leaf stays byte-identical
    // (SQLite btreeOverwriteCell), so a changed page unowned on the old side is looked up in the base's
    // overflow map; its owning rowid joins BOTH candidate sets. A base-only page past the new end is
    // included the same way: an overflow page freed by a shrink is unowned (owner 0) on the old side too.
    for (let page = 1; page < changed.length; page += 1) {
      if (!changed[page]) continue;
      if (page <= oldCount && (oldOwners[page] | 0) !== 0) continue;
      const found = overflowOwnerOf(oldOvf, page);
      if (found && found.root === R) { setNew.add(found.rowid); setOld.add(found.rowid); }
    }
    if (setNew.size || setOld.size) tables.push({ table: root.name, kind: 'rowid', candNew: [...setNew], candOld: [...setOld] });
  }

  // The new side's page files (staged under `args.newBase`; the parent reads them back into `newScan`).
  writePageFiles(args.newBase, newScan, newOwners);
  // The new side's overflow map, for the run that promotes this file to the next base.
  fs.writeFileSync(artifactPaths(args.newBase).ovf, buildOverflowOwners(args.newFile, newScan, newOwners, { usable: newScan.usable }));
  const meta = { pageSize: newScan.pageSize, pageCount: newCount, schemaSig, roots: newRoots, madeBy: 'backup', at: new Date().toISOString() };

  const files = [];
  tables.forEach((t, idx) => {
    if (t.kind !== 'rowid') { files.push({ table: t.table, kind: 'whole', idx, nNew: 0, nOld: 0 }); return; }
    writeRowids(path.join(args.candDir, `${idx}.new.i64`), t.candNew);
    writeRowids(path.join(args.candDir, `${idx}.old.i64`), t.candOld);
    files.push({ table: t.table, kind: 'rowid', idx, nNew: t.candNew.length, nOld: t.candOld.length });
  });

  writeJson(args.summary, {
    mode: 'page', reason: null, pagesTotal, pagesChanged, usable: newScan.usable, meta, counts, tables: files,
    // The additive-schema counts, so the driver can report what this pass replayed as a delta.
    // `tablesReplaced` is the list of table NAMES this pass rebuilt whole (names are allowed in a
    // receipt; a cell value never is), beside the counts.
    schema: schema ? {
      additive: true,
      tablesAdded: schema.tablesAdded.length,
      tablesReplaced: (schema.tablesReplaced || []).map((row) => row.name),
      indexesAdded: schema.indexesAdded.length,
      indexesDropped: schema.indexesDropped.length,
      triggersAdded: schema.triggersAdded.length,
      triggersDropped: schema.triggersDropped.length,
      viewsAdded: schema.viewsAdded.length,
      viewsDropped: schema.viewsDropped.length,
    } : null,
    ms: { scan: tOwners - started, owners: tLeaves - tOwners, leaves: Date.now() - tLeaves },
  });
}

async function main() {
  const op = process.argv[2];
  const args = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  if (op === 'build') await buildOp(args);
  else if (op === 'changed') await changedOp(args);
  else throw new Error(`page-delta-child: unknown op ${op}`);
}

main().catch((error) => {
  // REPORT: a PageMapRefusal travels as a machine-readable line so the parent can restore `error.code`;
  // anything else is the child's own stack, and the parent rethrows whatever it reads.
  if (error instanceof PageMapRefusal) process.stderr.write(`__PAGEMAP_REFUSAL__ ${error.code} ${error.message}\n`);
  else process.stderr.write(`${(error && error.stack) || String(error)}\n`);
  process.exitCode = 1;
});
