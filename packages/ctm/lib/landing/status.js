'use strict';
// The failed-record ledger.
//
// A manual move is allowed to happen even when nothing can be written down (the guard's `committed`
// phase cannot abort a transaction that already committed), so the one thing that must never
// happen silently is a record that FAILED. Every failure lands here as one JSON line, and this
// module is the only reader: `land status` prints these lines, so a move nobody recorded is visible
// where people already look for the queue.
//
// The file lives beside the receipts (`<common>/landing/manual-moves.failed.jsonl`) rather than
// inside the receipts directory: it is an append-only log, not a receipt, and a reader must never
// mistake a torn line for an owner-merge receipt.
//
// NOTE (wiring): the one production reader is `bin/land.js`'s status loop. That file is under a
// line-count freeze this change does not own, so the loop is NOT wired here.
// The reader below is complete and tested against the real file layout.

const fs = require('fs');
const path = require('path');

const LANDING_DIRNAME = 'landing';
const FAILED_FILENAME = 'manual-moves.failed.jsonl';

function failedMovesPath(common) {
  return path.join(common, LANDING_DIRNAME, FAILED_FILENAME);
}

// Append one row. Never throws for a caller that is already reporting a failure: this is the last
// resort, and losing the second row must not lose the first.
function appendFailedMove(common, row) {
  const file = failedMovesPath(common);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
    return file;
  } catch (error) {
    /* expected: the repository cannot be written at all — the caller's stderr line is then the only
       record, and throwing here would lose that too */
    return null;
  }
}

// The newest `limit` rows, newest first. A torn/unparseable line is skipped, never fatal: `land
// status` must keep printing the queue even if one writer died mid-line.
function listFailedMoves(common, { limit = 10 } = {}) {
  let text;
  try {
    text = fs.readFileSync(failedMovesPath(common), 'utf8');
  } catch (error) {
    /* expected: nothing has ever failed to record in this repository — an empty list, never an error */
    return [];
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rows.push(parsed);
    } catch (error) {
      /* expected: a torn line from a killed writer — skipped, the other rows still print */
      continue;
    }
  }
  rows.reverse();
  const bounded = Number.isInteger(limit) && limit >= 0 ? limit : 10;
  return rows.slice(0, bounded);
}

// One line per failed record, in the same shape owner-merge's `statusLine` prints receipts.
function failedMoveLine(row) {
  if (!row) return 'manual move: (unreadable)';
  const to = typeof row.to === 'string' && row.to ? row.to.slice(0, 12) : '-';
  const from = typeof row.from === 'string' && row.from ? row.from.slice(0, 12) : '-';
  const error = row.error && (row.error.code || row.error.message) ? String(row.error.code || row.error.message) : 'unknown';
  return `manual move FAILED ${row.target || 'main'} ${from} -> ${to} at ${row.at || '(no time)'}: ${error}`;
}

function failedMoveLines(common, opts = {}) {
  return listFailedMoves(common, opts).map(failedMoveLine);
}

// The record's own shape: what the reader needs to attribute a failed manual move — which ref,
// which move, who, and how it failed.
function failedMoveRow({ target, from, to, reason, host, user, pid, at, error }) {
  return {
    contract: 1,
    target: target === undefined || target === null ? 'main' : target,
    from: from === undefined ? null : from,
    to: to === undefined ? null : to,
    reason: reason === undefined ? null : reason,
    host: host === undefined ? null : host,
    user: user === undefined ? null : user,
    pid: pid === undefined ? null : pid,
    at: at || new Date().toISOString(),
    error: error === undefined || error === null
      ? null
      : { code: typeof error.code === 'string' ? error.code : 'record_failed', message: String(error.message || error) },
  };
}

module.exports = {
  LANDING_DIRNAME,
  FAILED_FILENAME,
  failedMovesPath,
  appendFailedMove,
  listFailedMoves,
  failedMoveLine,
  failedMoveLines,
  failedMoveRow,
};
