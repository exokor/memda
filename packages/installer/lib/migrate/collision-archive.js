'use strict';

// The legacy-archive WRITER: the tree `<target>/<archive dir>/collisions/<db file>/` holds one JSONL
// file per table for the rows a unique-key collision (key-collision.js) or the target build's own
// first-boot dedupe (ruling B, pre-existing-dups.js) set aside, and a sibling `<table>.pointers.jsonl`
// for the `superseded_by` POINTERS those set-asides orphanated (one object per cleared cell, with the
// ORIGINAL value, so the reference the boot itself would have dropped is never lost).
//
// Split out of key-collision.js, which sits at its own file-size cap. The module owns no brand literal
// and requires no other migrator module -- the archive is a file format, and both sides of it (the
// writer and the verifier's line-count check in verify-split.js) read the same convention from here.
//
// `<archive dir>` is files.js's own ARCHIVE_DIR_NAME, handed over by the caller: this module never
// spells it (files.js is the one module allowed to name it), so it cannot drift from the file step.

const fs = require('node:fs');
const path = require('node:path');

const COLLISIONS_DIR_NAME = 'collisions';
const ARCHIVE_MODE = 0o600;
const ARCHIVE_DIR_MODE = 0o700;

/**
 * `<targetRoot>/<archiveDir>/collisions/<db file>/<table>.jsonl` for one database's collisions.
 * `archiveDir` is files.js's own ARCHIVE_DIR_NAME, handed over by the caller.
 */
function archivePathFor({ targetRoot, archiveDir, dbFile, table }) {
  if (!archiveDir) throw new Error('key-collision: the archive directory name is required (files.js ARCHIVE_DIR_NAME)');
  return path.join(targetRoot, archiveDir, COLLISIONS_DIR_NAME, dbFile, `${table}.jsonl`);
}

/** The same table's POINTER file: `<table>.pointers.jsonl`, beside the set-aside rows' `<table>.jsonl`. */
function pointerArchivePathFor({ targetRoot, archiveDir, dbFile, table }) {
  if (!archiveDir) throw new Error('key-collision: the archive directory name is required (files.js ARCHIVE_DIR_NAME)');
  return path.join(targetRoot, archiveDir, COLLISIONS_DIR_NAME, dbFile, `${table}.pointers.jsonl`);
}

/** The archive directory of one table's files, created and chmodded once (0700). */
function ensureArchiveDir(file, fsImpl) {
  fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: ARCHIVE_DIR_MODE });
  try { fsImpl.chmodSync(path.dirname(file), ARCHIVE_DIR_MODE); } catch { /* expected: a caller's own directory keeps its mode */ }
}

/**
 * Write one table's set-aside rows: one JSON object per line, every column's ORIGINAL (pre-rewrite)
 * value plus `rowid`/`_key`, mode 0600 inside a 0700 directory. `append` adds to a file this run already
 * wrote for the same table (the cross-database pass, whose rows belong to a database whose own
 * collisions may have written the same file); the caller sums the line counts.
 *
 * @returns {{ file: string, lines: number }} `lines` is what THIS call wrote.
 */
function writeArchive({ targetRoot, archiveDir, dbFile, table, rows, fsImpl = fs, append = false }) {
  const file = archivePathFor({ targetRoot, archiveDir, dbFile, table });
  ensureArchiveDir(file, fsImpl);
  const body = rows.map((row) => JSON.stringify({ ...row.original, rowid: row.address.length === 1 ? row.address[0] : null })).join('\n');
  const text = rows.length ? `${body}\n` : '';
  if (append) fsImpl.appendFileSync(file, text, { mode: ARCHIVE_MODE });
  else fsImpl.writeFileSync(file, text, { mode: ARCHIVE_MODE });
  fsImpl.chmodSync(file, ARCHIVE_MODE);
  return { file, lines: rows.length };
}

/** The plan's pointer list grouped by table, in first-seen order (one archive file per table). */
function pointersByTable(pointers) {
  const byTable = new Map();
  for (const pointer of Array.isArray(pointers) ? pointers : []) {
    byTable.set(pointer.table, [...(byTable.get(pointer.table) || []), pointer]);
  }
  return byTable;
}

/**
 * Write one table's CLEARED POINTERS: one JSON object per line with the ROW's own address (`rowid`, and
 * the declared `pk` tuple when the table has one) and the pointer's ORIGINAL value, so the reference the
 * boot's own `detachKnowledgeEvidence` would have dropped unnamed is on disk, named. Mode 0600 inside the
 * same 0700 directory as the set-aside rows.
 *
 * @param {{ targetRoot: string, archiveDir: string, dbFile: string, table: string, pointers: Array<{column: string, original: *, rowid: number|null, pk: Array<*>|null}>, fsImpl?: object }} input
 * @returns {{ file: string, lines: number }} `lines` is the number of cleared cells written.
 */
function writePointers({ targetRoot, archiveDir, dbFile, table, pointers, fsImpl = fs }) {
  const file = pointerArchivePathFor({ targetRoot, archiveDir, dbFile, table });
  ensureArchiveDir(file, fsImpl);
  const body = pointers.map((pointer) => JSON.stringify({ table, column: pointer.column, original: pointer.original, rowid: pointer.rowid, pk: pointer.pk ?? null })).join('\n');
  const text = pointers.length ? `${body}\n` : '';
  fsImpl.writeFileSync(file, text, { mode: ARCHIVE_MODE });
  fsImpl.chmodSync(file, ARCHIVE_MODE);
  return { file, lines: pointers.length };
}

module.exports = { COLLISIONS_DIR_NAME, ARCHIVE_MODE, ARCHIVE_DIR_MODE, archivePathFor, pointerArchivePathFor, writeArchive, pointersByTable, writePointers };
