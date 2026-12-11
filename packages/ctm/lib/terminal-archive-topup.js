'use strict';

// Activation archive top-up -- PURE functions of plain data only. No workers, no pool RPCs,
// no filesystem: server.js orchestrates the I/O (flush RPC, paged archive reads) and hands
// the fetched rows to this module to decide what actually gets prepended to an activation's
// restore payload. Kept separate and pure specifically so contiguity/gap/budget behavior is
// unit-testable without spinning up the headless-term-service worker or the read pool.
//
// See lib/scrollback-archive-capture.js's getArchiveCursor() for where `archiveNextAbsRow`
// (and therefore `seamRow = archiveNextAbsRow - 2`, see below) comes from, and
// lib/headless-term-service.js's 'serialize' op for `mirrorScrollbackRows`.
//
// THE SEAM CONTRACT: the mirror's first RETAINED row is archived AT absolute index
// `archiveNextAbsRow - 1` (that is what "next" means -- the index the NEXT trimmed row
// would get; the capture design's steady-state invariant is "the mirror's current index-0
// row is already archived", so the row at `archiveNextAbsRow - 1` is simultaneously the
// archive's newest row AND the mirror's own oldest retained row -- see
// lib/scrollback-archive-capture.js's captureBulkTrim "WHICH ROWS" comment for the full
// derivation). A top-up is safe to prepend ONLY if the newest archive row it supplies is
// exactly `archiveNextAbsRow - 2` -- one row OLDER than the mirror's first retained row.
// Supplying `archiveNextAbsRow - 1` would duplicate that row (it is already present in the
// mirror's own serialized data); anything older than the true seam means a gap (something
// between the archive tail and the mirror's first row was never captured). Never stitch
// over either case. `seamRow` is always a caller-supplied input to this module -- the pure
// functions below do not compute it themselves, so this file needs no code change for the
// -2 correction, only this comment.

const { createTerminalSnapshotBudget } = require('./terminal-snapshot-budget');

// Named, exported, unit-testable
// version of the shortfall check the activation top-up already gated on internally --
// extracted so the "never touch disk when the mirror already covers the request" decision
// is a pure, testable fact rather than an implicit side effect of
// lib/session-create/activation-topup.js's composeActivationTopup's early return. Callers
// must skip the flush and paged readScrollbackArchive reads entirely when this returns
// true -- that is the whole point: a shallow attach request (small `wantRows`, e.g. a
// viewport-only reflow) rarely exceeds what the mirror (MIRROR_BACKGROUND_ROWS=300 at its
// smallest) already holds, so most attaches never reach the disk archive synchronously. A
// caller requesting more than the mirror holds (e.g. the full configured restore depth,
// default 10,000) still gets today's correctness-over-speed top-up behavior -- this only
// says whether the shortfall is zero, it does not change what happens when it isn't.
function mirrorCoversBudget(requestedRows, mirrorRows) {
  const requested = Math.max(0, Math.floor(Number(requestedRows) || 0));
  const mirror = Math.max(0, Math.floor(Number(mirrorRows) || 0));
  return requested <= mirror;
}

// Default byte budget for one activation's archive prepend. Deliberately far smaller than
// the persistent snapshot cache's 48MB default (lib/terminal-snapshot-budget.js) -- this is
// one activation's transient compose, not a cache of many sessions' snapshots. Overridable
// for tests/tuning via CTM_ARCHIVE_TOPUP_MAX_BYTES.
const DEFAULT_TOPUP_MAX_BYTES = Math.max(0,
  Number(process.env.CTM_ARCHIVE_TOPUP_MAX_BYTES) || 4 * 1024 * 1024);

// Given a bag of archive rows (any order, possibly spanning several paged reads, possibly
// with duplicates from overlapping pages), keep only the NEWEST contiguous run that ends
// exactly at `seamRow`. Anything older than the first break in the `r` sequence, scanning
// backward from the seam, is dropped -- including everything if the seam row itself is
// missing (nothing fetched is safely prependable at all in that case).
//
// Returns { rows, droppedForGap } where `rows` is ascending by `r` and `droppedForGap` is
// `null` when nothing was dropped, else `{ count, oldestDroppedRow, gapAt }` for telemetry.
function truncateAtNewestGap(rows, seamRow) {
  if (!Number.isFinite(seamRow)) return { rows: [], droppedForGap: null };
  const input = Array.isArray(rows) ? rows : [];
  if (input.length === 0) return { rows: [], droppedForGap: null };

  // Dedupe by `r` (overlapping pages can repeat a row) before sorting, keeping the last-seen
  // copy -- callers always read the SAME store, so duplicates are byte-identical in practice;
  // this is just about not double counting them.
  const byRow = new Map();
  for (const row of input) {
    if (row && typeof row.r === 'number') byRow.set(row.r, row);
  }
  const sorted = Array.from(byRow.values()).sort((a, b) => a.r - b.r);
  if (sorted.length === 0) return { rows: [], droppedForGap: null };

  const newest = sorted[sorted.length - 1];
  if (newest.r !== seamRow) {
    // The row the mirror is contiguous with was never fetched (or never existed on disk) --
    // nothing here is safely prependable. Skip the top-up entirely rather than guess.
    return {
      rows: [],
      droppedForGap: { count: sorted.length, oldestDroppedRow: sorted[0].r, gapAt: seamRow },
    };
  }

  let idx = sorted.length - 1;
  let expected = seamRow;
  while (idx >= 0 && sorted[idx].r === expected) {
    expected -= 1;
    idx -= 1;
  }
  const survivors = sorted.slice(idx + 1);
  const dropped = sorted.slice(0, idx + 1);
  return {
    rows: survivors,
    droppedForGap: dropped.length
      ? { count: dropped.length, oldestDroppedRow: dropped[0].r, gapAt: expected }
      : null,
  };
}

// Trim `rows` (any order) to fit within `maxBytes`, dropping the OLDEST rows first and
// keeping the newest (seam-contiguous) ones. Reuses lib/terminal-snapshot-budget.js -- the
// repo's one byte-budget primitive -- rather than a second bespoke mechanism: each row is
// admitted as its own budget "entry", oldest-inserted first, so the module's own
// oldest-evictable-first eviction loop does the trimming for us.
//
// Returns { rows, droppedForBudget } where `rows` is ascending by `r` and `droppedForBudget`
// is `null` when nothing was dropped, else `{ count, droppedBytes, maxBytes }`.
function budgetTrimRows(rows, maxBytes = DEFAULT_TOPUP_MAX_BYTES) {
  const input = Array.isArray(rows) ? rows : [];
  if (input.length === 0) return { rows: [], droppedForBudget: null };
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_TOPUP_MAX_BYTES;

  const ascending = input.slice().sort((a, b) => a.r - b.r); // oldest first
  const budget = createTerminalSnapshotBudget({ maxBytes: cap, maxEntryBytes: cap });
  const sizes = new Array(ascending.length);
  let totalBytes = 0;
  for (let i = 0; i < ascending.length; i++) {
    const size = Buffer.byteLength(String(ascending[i].a || ''), 'utf8');
    sizes[i] = size;
    totalBytes += size;
    budget.admit(String(i), size);
  }
  const survivors = [];
  let survivorBytes = 0;
  for (let i = 0; i < ascending.length; i++) {
    if (budget.has(String(i))) {
      survivors.push(ascending[i]);
      survivorBytes += sizes[i];
    }
  }
  const droppedCount = ascending.length - survivors.length;
  return {
    rows: survivors,
    droppedForBudget: droppedCount > 0
      ? { count: droppedCount, droppedBytes: totalBytes - survivorBytes, maxBytes: cap }
      : null,
  };
}

// Full pure plan: contiguity truncation, then optional shortfall clamp (keep only the newest
// `shortfall` rows if more were fetched than needed), then byte-budget trim. Order matters:
// contiguity runs first because a budget trim must never be asked to choose among rows that
// aren't safely prependable in the first place; the shortfall clamp runs before the budget
// trim so the budget trim's "oldest dropped first" telemetry reflects genuine over-budget
// rows, not paging overshoot.
function planTopup({ rows, seamRow, shortfall, maxBytes = DEFAULT_TOPUP_MAX_BYTES } = {}) {
  const contiguity = truncateAtNewestGap(rows, seamRow);
  let kept = contiguity.rows;
  if (Number.isFinite(shortfall) && shortfall >= 0 && kept.length > shortfall) {
    kept = kept.slice(kept.length - shortfall);
  }
  const budgetResult = budgetTrimRows(kept, maxBytes);
  return {
    rows: budgetResult.rows,
    droppedForGap: contiguity.droppedForGap,
    droppedForBudget: budgetResult.droppedForBudget,
  };
}

// Compose the final ANSI payload: each row's stored text ("a" -- see
// lib/scrollback-archive-capture.js's serializeRow()/append() call, which stamps
// `{r,t,c,a}` where `a` is the row's serialized ANSI text), joined with "\r\n", then a final
// "\r\n", then the existing (coalesced) snapshot data. `rows` must already be ascending by
// `r` (oldest first) -- this function does not re-sort, so callers must feed it planTopup()'s
// output directly.
function composeTopupData(rows, snapshotData) {
  const list = Array.isArray(rows) ? rows : [];
  const tail = String(snapshotData || '');
  if (list.length === 0) return tail;
  const prefix = list.map((row) => String(row.a || '')).join('\r\n');
  return `${prefix}\r\n${tail}`;
}

module.exports = {
  DEFAULT_TOPUP_MAX_BYTES,
  truncateAtNewestGap,
  budgetTrimRows,
  planTopup,
  composeTopupData,
  mirrorCoversBudget,
};
