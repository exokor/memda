'use strict';

// The GAP-TOLERANT reader seam.
//
// WHY A SEPARATE MODULE: the store's readers must accept a journal (and a pool-wide fanout log) with
// HOLES once a compaction deletes superseded rows together with their mappings. Every density rule that
// used to be "the next sequence is exactly cursor + 1" therefore gains a second, echo-framed form, and
// that second form is small, self-contained and worth isolating from the store's large surface:
//
//   * `requireNonNegativeInt` — a cursor (`afterSeq`) is ZERO or a positive safe integer, validated on
//     the sender's ORIGINAL value (never coerced).
//   * `journalIsCovered` — the coverage read that decides whether a repair is needed. It asks only the
//     two facts that mean "every journal row is mapped exactly once": per source the fanout COUNT equals
//     the journal COUNT, and no fanout row names a missing entry. There is NO `MIN(source_seq) == 1`
//     clause, so a COMPACTED prefix is still covered and never triggers a rebuild.
//   * `checkEcho` — the page's `afterSeq` must name the cursor the reader answered with; anything else
//     is refused whole-page (`history_page_mismatch`), because the reader cannot then tell a pruned row
//     from a page it never received.
//   * `planGapItems` — the per-source gap rule for ONE page: strictly increasing and every NEW seq above
//     that source's cursor, with rows at or below the cursor accepted ONLY as verified replays. A
//     repeat or a decrease is refused (`history_invalid`). REORDERING IS NEVER ACCEPTED.
//
// The error primitives stay in the store (one definition of the bounded ` detail=<json>` channel), so
// this module is created by the store through `createGapReader({ historyError, historyDetailError })`.

// The coverage read. `UNIQUE(pool, source_instance_id, source_seq)` admits no duplicate fanout row, so
// (a) equal counts per source + (b) no fanout row without its entry together ARE "mapped exactly once" —
// no payload scan, no per-row loop, and no `MIN(source_seq) == 1`, which a compacted prefix falsifies.
const COVERS_JOURNAL_SQL = `
  SELECT 1 AS gap
  FROM (
    SELECT src AS source, SUM(ent) AS entry_rows, SUM(fan) AS fanout_rows
    FROM (
      SELECT source_instance_id AS src, 1 AS ent, 0 AS fan
        FROM population_history_entries WHERE pool_id = ?
      UNION ALL
      SELECT source_instance_id, 0, 1
        FROM population_history_fanout WHERE pool_id = ?
    )
    GROUP BY src
    HAVING SUM(ent) != SUM(fan)
  )
  UNION ALL
  SELECT 1
    FROM population_history_fanout f
    WHERE f.pool_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM population_history_entries e
        WHERE e.pool_id = f.pool_id
          AND e.source_instance_id = f.source_instance_id
          AND e.source_seq = f.source_seq
      )
  LIMIT 1
`;

/**
 * A CURSOR value validated on its ORIGINAL value: zero or a positive safe integer. A numeric string
 * ('3'), a float (2.5), NaN/Infinity or a negative is refused — never coerced into a different cursor
 * than the sender wrote.
 */
function requireNonNegativeInt(value, field, fail) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw fail('history_invalid', `${field} must be a non-negative safe integer`, { field });
  }
  return value;
}

/**
 * Does this pool's fanout log COVER its whole journal? `true` means no repair is needed — including when
 * a compaction has deleted a PREFIX of a source's rows together with their mappings.
 * `false` is the genuine mid-journal case: journal rows that never got a mapping (a box that captured
 * before it was primary).
 */
function journalIsCovered(db, poolId) {
  const gap = db.prepare(COVERS_JOURNAL_SQL).get(poolId, poolId, poolId);
  return !gap;
}

/**
 * The `afterSeq` echo check. Returns the validated cursor; throws the caller's `history_page_mismatch`
 * when the page was framed against a position this reader does not hold. `check` is the bounded detail
 * tag (`upload_after_seq` / `replica_after_seq`) and `label` names the reader in the message.
 */
function checkEcho(echo, cursor, check, label, failDetail, fail) {
  const value = requireNonNegativeInt(echo, 'afterSeq', fail);
  if (value !== cursor) {
    throw failDetail('history_page_mismatch', `the page echoes afterSeq ${value}, but ${label}`, {
      check, expectedSeq: cursor, actualSeq: value,
    });
  }
  return value;
}

/**
 * The per-source rule for ONE already-sorted page in GAP MODE. Returns a per-item `duplicate` flag:
 *  - `sourceSeq <= cursor`: the row must be a VERIFIED replay (the journal already holds it with the
 *    same bytes) — any other row there is refused (`history_entry_conflict`).
 *  - `sourceSeq > cursor`: strictly increasing within the page. A repeat or a decrease is refused
 *    (`history_invalid`) — a page is never allowed to reorder a source.
 * `prefix` is `upload` or `replica`, so the conflict tag keeps the shape each reader had before.
 *
 * The rule reads the items IN THE ORDER RECEIVED — the caller must NOT sort first. For the upload form
 * that order IS the fanout order the store mints, so sorting a reordered page (`[9, 8]`) into `[8, 9]`
 * would hide a real reordering and mint fanout order from the wrong sequence (forbidden).
 */
function planGapItems(items, cursor, readJournaled, prefix, fail, failDetail) {
  let previous = 0;
  return items.map((item) => {
    const extra = { sourceInstanceId: item.sourceInstanceId, sourceSeq: item.sourceSeq };
    if (Number.isSafeInteger(item.fanoutSeq)) extra.fanoutSeq = item.fanoutSeq;
    if (item.sourceSeq <= cursor) {
      const existing = readJournaled(item.sourceSeq);
      if (!existing || String(existing.entry_sha256) !== item.sha256) {
        throw failDetail('history_entry_conflict', `replayed ${item.sourceInstanceId}#${item.sourceSeq} does not match the journaled entry`, {
          check: existing ? `${prefix}_duplicate` : `${prefix}_duplicate_missing`, ...extra,
        });
      }
      return true;
    }
    if (item.sourceSeq <= previous) {
      throw fail('history_invalid', `entry at source seq ${item.sourceSeq} is not strictly increasing`, extra);
    }
    previous = item.sourceSeq;
    return false;
  });
}

/**
 * The UPLOAD form of `planGapItems`: one page is exactly ONE source, so it delegates directly and
 * writes the `duplicate` flag back onto each item. Returns the same array.
 */
function planGapUploadPage(items, sourceInstanceId, cursor, readJournaled, fail, failDetail) {
  const flags = planGapItems(
    items.map((item) => ({ sourceInstanceId, sourceSeq: item.sourceSeq, sha256: item.sha256 })),
    cursor, readJournaled, 'upload', fail, failDetail,
  );
  items.forEach((item, index) => { item.duplicate = flags[index]; });
  return items;
}

/**
 * The REPLICA form of `planGapItems`, for a page that interleaves several sources in fanout order: the
 * same per-source rule applies to each source's own subsequence, so a source's rows may not repeat or
 * reorder relative to one another even though other sources' rows sit between them. Returns a
 * `Map<fanoutSeq, boolean>` (true = a verified replay, do not re-apply). `readCursor(sourceId)` is the
 * source's journal cursor here; `readJournaled(sourceId, seq)` its journaled row, if any.
 */
function planGapReplicaPage(items, readCursor, readJournaled, fail, failDetail) {
  const bySource = new Map();
  for (const item of items) {
    if (!bySource.has(item.sourceInstanceId)) bySource.set(item.sourceInstanceId, []);
    bySource.get(item.sourceInstanceId).push(item);
  }
  const flags = new Map();
  for (const [sourceId, group] of bySource) {
    const dupes = planGapItems(group, readCursor(sourceId), (seq) => readJournaled(sourceId, seq), 'replica', fail, failDetail);
    group.forEach((item, index) => { flags.set(item.fanoutSeq, dupes[index]); });
  }
  return flags;
}

module.exports = {
  COVERS_JOURNAL_SQL,
  requireNonNegativeInt,
  journalIsCovered,
  checkEcho,
  planGapItems,
  planGapUploadPage,
  planGapReplicaPage,
};
