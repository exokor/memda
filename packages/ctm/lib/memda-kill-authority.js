'use strict';

// A CTM supervisor may only signal or adopt a Memda
// process it actually OWNS. A same-title `ps` row is not enough — an
// untagged non-primary CTM instance titles its daemon exactly "Memda", the
// same as the real primary, so a bare title match would let a scratch/test
// instance kill or adopt the primary's own daemon. Ownership additionally
// requires the row's ppid to be either this supervisor's own pid (a child it
// spawned) or 1 (reparented to init after a crash — still this instance's
// orphan, per the same signature reapOrphanMemdaProcesses() already uses).
// A same-title row with any OTHER ppid belongs to a different instance and
// must never be killed, adopted, or reported as pidSource:'discovered'.
function isOwnedRow(row, { titles, myPid, orphanParents = new Set([1]) }) {
  if (!row) return false;
  return titles.has(row.command) && (row.ppid === myPid || orphanParents.has(row.ppid));
}

// Index a listPidsWithPpid() snapshot by pid for O(1) ownership lookups
// against one fixed ps table (never re-fetched mid-pass, so a pid can't be
// recycled out from under a single owned() check).
function indexRowsByPid(rows) {
  const byPid = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && Number.isInteger(row.pid)) byPid.set(row.pid, row);
  }
  return byPid;
}

// Logs each foreign (title-matched, ownership-failed) pid once per pass,
// capped at 5 lines plus a "...and N more" summary so a busy or adversarial
// ps table can never flood stdout.
function logSkippedForeignPids(skippedRows, log = console.warn) {
  const rows = Array.isArray(skippedRows) ? skippedRows : [];
  for (const row of rows.slice(0, 5)) {
    log(`[memda] kill-authority: skipped pid ${row.pid} (ppid ${row.ppid}, "${row.command}") — not ours`);
  }
  if (rows.length > 5) {
    log(`[memda] kill-authority: …and ${rows.length - 5} more`);
  }
}

module.exports = { isOwnedRow, indexRowsByPid, logSkippedForeignPids };
