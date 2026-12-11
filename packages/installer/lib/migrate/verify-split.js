'use strict';

// The verifier's SET-ASIDE ARCHIVE check, split out of verify.js (which sits at its own file-size cap).
//
// When the plan finds two source rows that would land on one key of the target build's schema, it sets
// the loser aside: the engine writes every loser's ORIGINAL bytes to
// `<target>/legacy-archive/collisions/<db file>/<table>.jsonl` (one JSON object per line, 0600) and
// does not carry the row. verify.js subtracts those rows from its expectation (`key-collision.js`
// `dropsFor` is the data); this module proves the other half -- the archive really holds exactly that
// many lines -- so a run that forgot to archive is a mismatch instead of a silently smaller target.
//
// It requires nothing from the migrator (verify.js's own rule: the run's facts arrive as DATA), so the
// check cannot drift with the code that wrote the file.

const fs = require('node:fs');

/** The number of JSON lines in `file`, or 0 when it is not there (reported as a mismatch by the caller). */
function archiveLines(file, fsImpl = fs) {
  let text;
  try {
    text = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return 0; // HANDLE: a missing archive is 0 lines, reported below
    throw error; // RETHROW: an unreadable archive is evidence of nothing
  }
  return text.length ? text.replace(/\n$/, '').split('\n').length : 0;
}

/**
 * One mismatch per archive FILE whose line count is not the one the plan promised. The expectation
 * arrives PER TABLE (`drop.lines`, the number of distinct addresses the run wrote to that table's file:
 * its own set-aside rows plus the FK children other tables' set-aside rows dragged into it), so a table
 * that loses rows under two keys, or a child table that also has its own collision, is compared once,
 * against the whole file -- never group by group.
 *
 * @param {{ drops: Array<{table: string, file: string|null, lines: number}> , fs?: object }} input
 * @returns {Array<{ table: string, pk: null, column: null, kind: 'set_aside_archive', expected: number, actual: number }>}
 */
function setAsideArchiveMismatches({ drops, fs: fsImpl = fs }) {
  const mismatches = [];
  for (const drop of Array.isArray(drops) ? drops : []) {
    // A table with no set-aside rows has no file at all (an `identical` group's bytes are the kept
    // row's, so nothing is archived for it) -- key-collision.js `planEntry` counts those separately.
    if (!drop || !drop.lines || !drop.file) continue;
    const actual = archiveLines(drop.file, fsImpl);
    if (actual !== drop.lines) {
      mismatches.push({ table: drop.table, pk: null, column: null, kind: 'set_aside_archive', expected: drop.lines, actual });
    }
  }
  return mismatches;
}

/**
 * The `superseded_by` POINTERS a set-aside row's DELETE orphanated (`key-collision.js`
 * `clearedPointers`), as the verifier reads them from the run's DATA: the run cleared one cell per
 * entry, so the expectation for exactly those (source row, column) cells is NULL -- and for nothing
 * else. Without this the source's still-non-NULL pointer would read as a `value` mismatch against the
 * migrated NULL (the row itself is CARRIED, so it is not subtracted like a set-aside row).
 *
 * The run supplies, per table, the SOURCE row addresses it cleared (`rowid`) and the source-spelled
 * column name; this module re-derives the meaning (blank the projected cell for that row) itself and
 * shares no code with key-collision.js.
 *
 * @param {{ drops: Array<{table: string, pointers?: Array<{column: string, rowid: number|null}>}>|null, srcCols: string[], mapName?: (name: string) => string }} input
 * @returns {{ columns: string[], cells: number, apply: (values: Array<*>, raw: object) => void }|null}
 */
function pointerClearsFor({ drops, srcCols, mapName = (name) => name }) {
  const byRow = new Map(); // source rowid -> Set<column index in srcCols>
  const columns = new Set();
  for (const drop of Array.isArray(drops) ? drops : []) {
    for (const pointer of (drop && drop.pointers) || []) {
      // The run spells the column in CURRENT names; the scan is over SOURCE names, so accept either
      // spelling (a brand-free column such as `superseded_by` is the same on both sides).
      const idx = srcCols.findIndex((column) => column === pointer.column || mapName(column) === pointer.column);
      if (idx === -1) continue; // HANDLE: a column this table does not carry has no cell to expect NULL
      const rowid = pointer.rowid;
      if (rowid === null || rowid === undefined) continue; // HANDLE: an unaddressable pointer is left to the run's own verdict
      columns.add(srcCols[idx]);
      if (!byRow.has(rowid)) byRow.set(rowid, new Set());
      byRow.get(rowid).add(idx);
    }
  }
  if (!byRow.size) return null;
  let cells = 0;
  for (const idxs of byRow.values()) cells += idxs.size;
  return {
    columns: [...columns],
    cells,
    // The scan must ask for the rowid (see scanTable's `needRowid`): it is what addresses the row.
    apply(values, raw) {
      const idxs = byRow.get(raw.__rowid__);
      if (!idxs) return;
      for (const idx of idxs) values[idx] = null;
    },
  };
}

module.exports = { archiveLines, setAsideArchiveMismatches, pointerClearsFor };
