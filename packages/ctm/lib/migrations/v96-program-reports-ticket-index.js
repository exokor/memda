'use strict';

// v96: INDEX the `program_reports` lookup the membership map runs ONCE PER MEMBER
// ROW. Local membership is read with one statement per 30 s TTL window (lib/program/payload-program.js
// #readMembershipMap), but that statement carries a CORRELATED SCALAR SUBQUERY:
//
//   (SELECT r.state FROM program_reports r
//     WHERE r.ticket_id = m.ticket_id ORDER BY r.id DESC LIMIT 1) AS lane_report_state
//
// `program_reports` (lib/migrations/v64-program-store.js:68-76) has NO index of its own — only its
// `id INTEGER PRIMARY KEY AUTOINCREMENT` rowid — so the planner must `SCAN r` for EVERY member row and
// sort it to find the max-id report. On a large store that costs hundreds of milliseconds per
// `readMembershipMap` call. The composite `(ticket_id, id)` index turns the
// correlated lookup into `SEARCH r USING INDEX program_reports_ticket (ticket_id=?)` — the equality
// seek and the `ORDER BY r.id DESC LIMIT 1` are BOTH served by the one index, so no temp sort remains.
//
// ENSURE-ONLY, LIKE v91/v92/v93/v94/v95 (the CTM numbered ladder is frozen at v61,
// packages/shared/release-schema.json `domains.ctm.versions`): this module's caller is the boot ensures catalog
// (db/parts/05-migrate-to.js#_bootEnsuresCatalog, label `program-reports-ticket-index`), on the same
// flip-aware CORE handle `program_reports` lives on (lib/db-domain-tables.js classifies it 'core').
// One `CREATE INDEX IF NOT EXISTS`, so a second boot is a byte-for-byte no-op.
//
// NO-OP WHEN `program_reports` IS ABSENT (the v94 pattern). `program_reports` is created LAZILY by
// lib/storage/program-store.js#ensureProgramStore on the first program write — NOT at boot
// (lib/migrations/v64-program-store.js:14, "a database that never runs a program never grows a program
// table"). The boot catalog therefore meets a handle with no such table on a fresh database; that is
// "nothing to index", never an error, so this ensure returns without creating anything rather than
// throwing `no such table` and halting the boot.
//
// NOT AN EXPRESSION INDEX. Unlike v94's `program_events_ticket`, `(ticket_id, id)` indexes plain
// columns, so there is no `json_extract` to raise on a malformed row: the DDL cannot fail on row
// CONTENT, and this ensure needs none of v94's swallow-and-report guard. The only failure the boot
// could see is a genuine store error (a missing `ticket_id`/`id` column — impossible in v64's schema —
// or a locked handle), which must surface rather than be swallowed.

// ONE literal (never concatenated): tests/migrate-column-classes.test.js's guards read DDL text out of
// a migration file, and this is the whole contract — copied exactly.
const PROGRAM_REPORTS_TICKET_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS program_reports_ticket
  ON program_reports(ticket_id, id);`;

/**
 * Ensure the `program_reports(ticket_id, id)` index exists on the caller's handle. Idempotent: the
 * `CREATE INDEX IF NOT EXISTS` statement is a no-op on a second call.
 *
 * A handle that has no `program_reports` table (a fresh database that never ran a program — the table
 * is created lazily by lib/storage/program-store.js, not at boot) is left untouched: there is nothing
 * to index, and an unguarded `CREATE INDEX … ON program_reports` would throw `no such table` and halt
 * the boot ensures catalog.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the boot ensures catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureProgramReportsTicketIndex({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  const present = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'program_reports'",
  ).get();
  if (!present) return db;
  db.exec(PROGRAM_REPORTS_TICKET_INDEX_DDL);
  return db;
}

module.exports = {
  ensureProgramReportsTicketIndex,
  PROGRAM_REPORTS_TICKET_INDEX_DDL,
};
