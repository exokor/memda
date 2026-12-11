'use strict';

// The PAGE DELTA. Given a page-identical base snapshot S_n WITH its page artifacts and a new file,
// it finds the changed pages, maps them to their b-trees (the owner map) and turns the changed
// table leaves and overflow pages into CANDIDATE ROWIDS per table. `syncDb`'s `candidates` option
// then restricts the keyed diff to those rows, so the cost is O(candidates x log n) rather than
// O(total rows).
//
// The reader (`page-map.js`) is ASYNCHRONOUS (worker threads) while the migrator's
// `runTransformDbsStep` seam (`packages/installer/lib/migrate/index.js`) and `dbMigrator` are synchronous, so the
// page work runs in a CHILD PROCESS the parent waits on with `execFileSync` -- exactly the shape
// `backupInto` uses for the online backup API (backup.js:page-snapshot-child.js). The child runs the
// async passes and writes its result to files named in a JSON arg file: a JSON summary, the new page
// artifacts, and one `<candDir>/<i>.new.i64` / `<i>.old.i64` per table (big-endian int64 rowids). The
// parent reads them back; a child failure is rethrown with the child's stderr, and a `PageMapRefusal`
// code (`wal_not_empty`, `corrupt_tree`, `not_sqlite`) travels as `error.code`.
//
// Artifacts, written BESIDE the snapshot, every file tmp + fsync + rename, `<snap>.meta.json`
// LAST (its presence means the set is complete):
//   <snap>.pages.sha1  pageCount * 20 bytes   one sha1 per page (page 1 from byte 100)
//   <snap>.types       pageCount bytes        the b-tree type byte per page (0 = not a b-tree page)
//   <snap>.owners      pageCount * 4 bytes    Int32 LE owner (rootpage, -1 freelist, 0 unowned)
//   <snap>.ovf         n * 16 bytes           overflow page -> {root, rowid} (page-map.js)
//   <snap>.meta.json   { pageSize, pageCount, schemaSig, roots, madeBy, at }

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { PageMapRefusal } = require('./page-map');
const { schemaSignature } = require('./db-delta');
const { PRIVATE_DIR, PRIVATE_FILE, renameAtomic } = require('./state');

const CHILD = path.join(__dirname, 'page-delta-child.js');
const SUFFIX = { hashes: '.pages.sha1', types: '.types', owners: '.owners', ovf: '.ovf', meta: '.meta.json' };

/** The five artifact paths beside a snapshot (`<snap>.pages.sha1` etc.). */
function artifactPaths(snapPath) {
  return {
    hashes: `${snapPath}${SUFFIX.hashes}`,
    types: `${snapPath}${SUFFIX.types}`,
    owners: `${snapPath}${SUFFIX.owners}`,
    ovf: `${snapPath}${SUFFIX.ovf}`,
    meta: `${snapPath}${SUFFIX.meta}`,
  };
}

// A read-only, lock-free URI for a quiescent snapshot: no lock is taken and no `-wal`/`-shm` appears
// beside it. Same escaping as db-delta.js:sourceUri (a `%`/`?`/`#` in a path must never be read as URI
// syntax).
function fileUri(file) {
  const escaped = String(file).replace(/[%?#]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return `file:${escaped}?mode=ro&immutable=1`;
}

/**
 * Every table and index with rootpage > 0, plus `withoutRowid` from `PRAGMA table_list`. A virtual
 * table's rootpage is 0 (its rows live in the shadow tables), so it is excluded -- the shadow tables
 * are ordinary tables and appear on their own. Opened `mode=ro&immutable=1`: read-only, no lock.
 * @returns {Array<{name: string, type: string, rootpage: number, withoutRowid: boolean}>}
 */
function rootsOf(file) {
  const db = new DatabaseSync(fileUri(file), { readOnly: true });
  try {
    const wr = new Set();
    for (const row of db.prepare('PRAGMA table_list').all()) if (row.wr) wr.add(row.name);
    return db.prepare("SELECT name, type, rootpage FROM sqlite_master WHERE rootpage > 0 ORDER BY type, name").all()
      .map((row) => ({ name: row.name, type: row.type, rootpage: Number(row.rootpage), withoutRowid: wr.has(row.name) }));
  } finally {
    try { db.close(); } catch { /* expected: the read connection is done with */ }
  }
}

/** tmp + fsync + rename: a reader ever sees only a whole file, never a torn one. */
function writeFileAtomic(file, body, fsImpl = fs) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fsImpl.openSync(tmp, 'w', PRIVATE_FILE);
  try {
    fsImpl.writeSync(fd, body);
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
  renameAtomic(tmp, file, fsImpl);
}

// The three per-page byte files, in memory: hashes (20 bytes/page), types (1 byte/page) and owners
// (Int32 LE/page, index 0 unused so page p sits at (p-1)*4).
function pageBytes(scan, owners) {
  const pageCount = scan.pageCount;
  const ownerBuf = Buffer.allocUnsafe(pageCount * 4);
  for (let page = 1; page <= pageCount; page += 1) ownerBuf.writeInt32LE(owners[page] | 0, (page - 1) * 4);
  return { hashes: Buffer.from(scan.hashes), types: Buffer.from(scan.types), owners: ownerBuf };
}

/**
 * Write the page artifacts beside `snapPath`, every file tmp + fsync + rename and
 * `<snap>.meta.json` LAST, so its presence means the whole set is complete. Returns the meta object.
 *
 * @param {string} snapPath the snapshot file the artifacts describe
 * @param {{scan: object, owners: Int32Array, roots: Array, schemaSig: string, ovf: Buffer|Uint8Array,
 *          at?: string, madeBy?: string, fsImpl?: object}} o
 */
function writeArtifacts(snapPath, { scan, owners, roots, schemaSig, ovf, at = new Date().toISOString(), madeBy = 'backup', fsImpl = fs }) {
  const paths = artifactPaths(snapPath);
  const bytes = pageBytes(scan, owners);
  writeFileAtomic(paths.hashes, bytes.hashes, fsImpl);
  writeFileAtomic(paths.types, bytes.types, fsImpl);
  writeFileAtomic(paths.owners, bytes.owners, fsImpl);
  writeFileAtomic(paths.ovf, Buffer.from(ovf || Buffer.alloc(0)), fsImpl);
  const meta = { pageSize: scan.pageSize, pageCount: scan.pageCount, schemaSig, roots, madeBy, at };
  writeFileAtomic(paths.meta, Buffer.from(`${JSON.stringify(meta)}\n`, 'utf8'), fsImpl); // LAST: completion marker
  return meta;
}

/**
 * Read a snapshot's artifacts. Returns `null` when `<snap>.meta.json` is missing or ANY file's size
 * disagrees with the meta's pageCount (a torn/partial set is "no page base", never a wrong compare).
 * @returns {null | {hashes: string, types: string, owners: string, ovf: string, meta: object}}
 */
function readArtifacts(snapPath, fsImpl = fs) {
  const paths = artifactPaths(snapPath);
  let meta;
  try {
    meta = JSON.parse(fsImpl.readFileSync(paths.meta, 'utf8'));
  } catch {
    return null; // HANDLE: no meta => the set is absent or incomplete; the caller falls back by name
  }
  if (!meta || typeof meta !== 'object' || !Number.isInteger(meta.pageCount) || !Number.isInteger(meta.pageSize)) return null;
  const want = { hashes: meta.pageCount * 20, types: meta.pageCount, owners: meta.pageCount * 4 };
  for (const [key, size] of Object.entries(want)) {
    let st;
    try { st = fsImpl.statSync(paths[key]); } catch { return null; }
    if (Number(st.size) !== size) return null;
  }
  let ovf;
  try { ovf = fsImpl.statSync(paths.ovf); } catch { return null; }
  if (Number(ovf.size) % 16 !== 0) return null;
  return { ...paths, meta };
}

/** A private scratch dir for a call that was given no `workDir`. */
function scratchDir(fsImpl) {
  return fsImpl.mkdtempSync(path.join(os.tmpdir(), 'page-delta-'));
}

let childSeq = 0;

// Run the child (`<op> <args.json>`) and wait for it. A non-zero exit is rethrown with the child's
// stderr; a `PageMapRefusal` line (`__PAGEMAP_REFUSAL__ <code> <message>`) becomes `error.code`.
function runChild(op, args, { fsImpl = fs } = {}) {
  const argsPath = path.join(args.workDir, `args-${process.pid}-${childSeq}.json`);
  childSeq += 1;
  fsImpl.writeFileSync(argsPath, Buffer.from(JSON.stringify(args), 'utf8'), { mode: PRIVATE_FILE });
  try {
    execFileSync(process.execPath, ['--no-warnings', '--max-old-space-size=16384', CHILD, op, argsPath], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    const stderr = String((error && error.stderr) || '').trim();
    const failure = new Error(stderr || String((error && error.message) || error));
    failure.name = 'PageDeltaChildError';
    failure.stderr = stderr;
    const m = /^__PAGEMAP_REFUSAL__\s+(\S+)\s+([\s\S]*)$/m.exec(stderr);
    if (m) { failure.name = 'PageMapRefusal'; failure.code = m[1]; failure.message = m[2].trim() || m[1]; }
    throw failure;
  }
  return args.summary;
}

/**
 * Scan a snapshot once (child process) and write its artifacts beside it. The base-side pass:
 * `run.js` / `from-staged.js` call this for every fresh snapshot a run takes, and for the first base.
 * @returns {{hashes: string, types: string, owners: string, ovf: string, meta: object}}
 */
function buildArtifacts(snapPath, { threads, workDir, fsImpl = fs } = {}) {
  const wd = workDir || scratchDir(fsImpl);
  fsImpl.mkdirSync(wd, { recursive: true, mode: PRIVATE_DIR });
  const summary = path.join(wd, `build-${process.pid}-${childSeq}.json`);
  runChild('build', { op: 'build', snap: snapPath, threads, workDir: wd, summary }, { fsImpl });
  const arts = readArtifacts(snapPath, fsImpl);
  if (!arts) throw new Error(`page-delta: artifacts for ${snapPath} are incomplete after the page pass`);
  return arts;
}

/**
 * Publish the next base's artifacts from an ALREADY-SCANNED new file (`changedRows` returned its
 * `newScan`/`newOwners`/`newRoots` and the new side's overflow buffer, so no second page pass is
 * needed). `ovf` is required: `buildOverflowOwners` reads `scan.next4`, which exists only inside the
 * page child, so the buffer travels back as a file (page-delta-child.js:changedOp) rather than being
 * rebuilt here.
 */
function publishArtifacts(snapPath, { scan, owners, roots, schemaSig, ovf, fsImpl = fs }) {
  return writeArtifacts(snapPath, { scan, owners, roots, schemaSig, ovf: ovf || Buffer.alloc(0), fsImpl });
}

// Read a big-endian int64 rowid file the child wrote.
function readRowids(file, fsImpl) {
  const buf = fsImpl.readFileSync(file);
  const count = Math.floor(buf.length / 8);
  const out = new BigInt64Array(count);
  for (let i = 0; i < count; i += 1) out[i] = buf.readBigInt64BE(i * 8);
  return out;
}

/**
 * The page delta. Compares `newFile` against the page artifacts of `oldSnap` and returns the
 * candidate rowids per changed table, or a NAMED fallback the caller runs today's path for.
 *
 * @param {{ oldSnap: string, oldArtifacts: {hashes: string, types: string, owners: string, ovf: string, meta: object},
 *   newFile: string, refuseWal?: boolean, threads?: number, workDir?: string, fsImpl?: object }} o
 * @returns {{ mode: 'page'|'fallback', reason: string|null, pagesTotal: number, pagesChanged: number,
 *   tables: Map<string, {kind: 'rowid', candNew: BigInt64Array, candOld: BigInt64Array} | {kind: 'whole'}>,
 *   counts: Map<string, number>, newScan: object, newOwners: Int32Array, newRoots: Array,
 *   newMeta: object, newArtifacts: {hashes: Buffer, types: Buffer, owners: Int32Array, ovf: Buffer,
 *   meta: object}, schema: {additive: boolean, tablesAdded: number, tablesReplaced: string[],
 *   indexesAdded: number, indexesDropped: number, triggersAdded: number, triggersDropped: number,
 *   viewsAdded: number, viewsDropped: number}|null, ms: {scan: number, owners: number, leaves: number} }}
 */
function changedRows({ oldSnap, oldArtifacts, newFile, refuseWal = false, threads, workDir, fsImpl = fs }) {
  const wd = workDir || scratchDir(fsImpl);
  fsImpl.mkdirSync(wd, { recursive: true, mode: PRIVATE_DIR });
  const newBase = path.join(wd, 'new');
  const candDir = path.join(wd, 'cand');
  fsImpl.mkdirSync(candDir, { recursive: true, mode: PRIVATE_DIR });
  const summary = path.join(wd, `changed-${process.pid}-${childSeq}.json`);
  const meta = oldArtifacts.meta || {};
  const args = {
    op: 'changed',
    oldSnap, newFile, refuseWal, threads, workDir: wd,
    // `roots` rides `oldMeta` so the child can prove the base and the new file are page-comparable (same
    // object -> same rootpage); a source VACUUMed between passes keeps its SQL but renumbers the b-trees,
    // and the child's owner map would otherwise read ANOTHER object's old leaves (the roots-moved guard).
    oldMeta: { pageSize: meta.pageSize, pageCount: meta.pageCount, schemaSig: meta.schemaSig, roots: meta.roots },
    oldPaths: { hashes: oldArtifacts.hashes, types: oldArtifacts.types, owners: oldArtifacts.owners, ovf: oldArtifacts.ovf },
    newBase, candDir, summary,
  };
  runChild('changed', args, { fsImpl });
  const report = JSON.parse(fsImpl.readFileSync(summary, 'utf8'));
  if (report.mode !== 'page') {
    return {
      mode: 'fallback', reason: report.reason || 'page_delta_refused', pagesTotal: report.pagesTotal || 0,
      pagesChanged: report.pagesChanged || 0, tables: new Map(), counts: new Map(),
      newScan: null, newOwners: null, newRoots: null, newMeta: null, newArtifacts: null,
      schema: report.schema || null,
      ms: report.ms || { scan: 0, owners: 0, leaves: 0 },
    };
  }
  const paths = artifactPaths(newBase);
  const hashes = fsImpl.readFileSync(paths.hashes);
  const types = fsImpl.readFileSync(paths.types);
  const ownersRaw = fsImpl.readFileSync(paths.owners);
  const ovf = fsImpl.readFileSync(paths.ovf);
  const pageCount = report.meta.pageCount;
  const newOwners = new Int32Array(pageCount + 1);
  for (let page = 1; page <= pageCount; page += 1) newOwners[page] = ownersRaw.readInt32LE((page - 1) * 4);
  const newScan = { file: newFile, pageSize: report.meta.pageSize, usable: report.usable, pageCount, hashes, types };
  const tables = new Map();
  for (const t of report.tables || []) {
    if (t.kind === 'whole') { tables.set(t.table, { kind: 'whole' }); continue; }
    tables.set(t.table, {
      kind: 'rowid',
      candNew: readRowids(path.join(candDir, `${t.idx}.new.i64`), fsImpl),
      candOld: readRowids(path.join(candDir, `${t.idx}.old.i64`), fsImpl),
    });
  }
  return {
    mode: 'page', reason: null, pagesTotal: report.pagesTotal, pagesChanged: report.pagesChanged,
    tables, counts: new Map(report.counts || []), newScan, newOwners, newRoots: report.meta.roots,
    newMeta: report.meta, newArtifacts: { hashes, types, owners: newOwners, ovf, meta: report.meta },
    // `{additive: true, ...counts}` when this pass carried an additive schema change, else null.
    schema: report.schema || null,
    ms: report.ms || { scan: 0, owners: 0, leaves: 0 },
  };
}

module.exports = {
  artifactPaths,
  rootsOf,
  writeArtifacts,
  readArtifacts,
  buildArtifacts,
  publishArtifacts,
  changedRows,
  PageMapRefusal,
};
