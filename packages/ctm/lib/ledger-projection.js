'use strict';

// The lane-outcome ledger's
// read projection, narrowed to the columns `program_lane_outcomes` really has on this handle. A pool
// member that has not run v89 yet lacks the policy columns at the tail of the fixed list, and a SELECT
// naming a missing column throws, which the ledger read would swallow into an EMPTY page, hiding every
// row that member holds. Kept out of lib/population-readthrough.js, which is at its file-size cap.

/**
 * The column names `program_lane_outcomes` has, via `PRAGMA table_info` on the same read handle.
 * @param {{prepare:Function}} db
 * @returns {Set<string>|null} null when the pragma cannot run (no table yet, a non-SQL double)
 */
function ledgerTableColumns(db) {
  try {
    const info = db.prepare('PRAGMA table_info(program_lane_outcomes)').all();
    if (!Array.isArray(info)) return null;
    const names = info.map((column) => (column && typeof column.name === 'string' ? column.name : null)).filter(Boolean);
    return names.length ? new Set(names) : null;
  } catch {
    // expected: no ledger table yet; the caller keeps the fixed projection as the honest attempt
    return null;
  }
}

/**
 * The projection to SELECT: `columns` narrowed to the ones the table really has (order kept).
 * @param {{prepare:Function}} db
 * @param {readonly string[]} columns the fixed, caller-owned column list
 * @returns {string[]}
 */
function ledgerProjection(db, columns) {
  const present = ledgerTableColumns(db);
  if (!present) return [...columns];
  const narrowed = columns.filter((column) => present.has(column));
  return narrowed.length ? narrowed : [...columns];
}

module.exports = { ledgerProjection, ledgerTableColumns };
