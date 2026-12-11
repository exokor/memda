'use strict';

// The ONE definition of "the CTM items a Memda projection is built from" (reconcile-converge).
//
// rebuildMemdaFromCtm projects `conversation_text_items_v2 t JOIN conversation_item_placement_v2 p`
// (a projectable text item that has a PLACEMENT row) and nothing else. The shadow comparison that
// decides whether the pair has diverged used to read the CTM side with NO placement join, so a
// projectable CTM item that legitimately has no placement row read as "missing" on every verify --
// and since no rebuild can ever produce that brain row, the reconcile redrive could never converge
// (a store could sit at pendingReconcile with missing entries until the cross-boot cap stopped it).
//
// Every consumer of "what CTM holds" must therefore speak this exact set: the rebuild's own select,
// the shadow's CTM-side stream, and the content-digest set that classifies a preserved CTM-origin
// brain row (`tools/conversation-storage-v2-prune-keep.js`). Putting the join in one place is what
// keeps them from drifting apart again.
//
// When can a projectable item legitimately have no placement?
//   - in-flight/aborted ingest: a batch commits items and placements in ONE transaction
//     (packages/ctm/lib/conversation-store-v2.js commitConversationBatchV2), so a crash
//     leaves neither -- never a half-item;
//   - a rollback/restore of CTM over an older snapshot: the text item can survive while its
//     placement row does not (or vice versa: this module treats only the item side as authority);
//   - legacy import: rows admitted before the v25 placement contract existed.
// A placement that exists but is hidden (`visible = 0`, the tombstone position `\u0001deleted:...`) is
// still a placement: the rebuild projects it, so it is NOT unplaced and must not be counted as one.
//
// Nothing here deletes or writes anything: it is read-only SQL plus one count.

const { MEMDA_PROJECTABLE_KINDS_SQL } = require('../packages/shared/conversation-stream-compare');

const PLACEMENT_TABLE = 'conversation_item_placement_v2';
const TEXT_ITEMS_TABLE = 'conversation_text_items_v2';

// The join, in the aliases every caller uses: `t` = conversation_text_items_v2,
// `p` = conversation_item_placement_v2. Interpolated verbatim into the rebuild's own SELECT and
// into this module's stream/count SQL, so the two sides cannot state the predicate differently.
const PLACED_JOIN_SQL = `JOIN ${PLACEMENT_TABLE} p ON p.session_id=t.session_id AND p.stable_key=t.stable_key`;

function _boundedBatch(batchLimit) {
  return Math.max(1, Math.min(2000, Number(batchLimit) || 500));
}

function _tableExists(db, name) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  } catch {
    return false;
  }
}

// A CTM store with text items but no placement table is not the v2 contract (the rebuild refuses it
// outright, see rebuildMemdaFromCtm's own guard) -- report it so callers can fall back to the
// unjoined stream instead of throwing inside a boot-time verification.
function hasPlacementTable(db) {
  return _tableExists(db, PLACEMENT_TABLE);
}

// Every PLACED projectable CTM item, in stable_key order (the order compareStableKeyStreams needs).
// Row shape is the shadow comparison's: { stable_key, session_id, kind, text }.
//
// A store with no placement table at all (see hasPlacementTable above) gets the unjoined projectable
// stream: the join predicate is vacuous there, and this keeps a boot-time verification of such a
// store from reading as "clean" just because the join matched nothing.
//
// The shadow consumes this stream TWICE (the plain comparison, then the CTM-origin pass), so it must
// be RE-ITERABLE -- a fresh call returns a fresh paged generator and at most one page is ever
// retained. The materialised array this replaces held every projectable row, which could exceed the
// db-owner worker's heap cap (lib/db-owner-worker-client.js).

// The keyset page SQL is built here, once, so the plan meta-test
// (packages/ctm/tests/conversation-storage-verify-cost.test.js) reads the exact statement
// this module prepares instead of asserting a drifted copy.
function placedProjectableRowsSql(kindsSql = MEMDA_PROJECTABLE_KINDS_SQL) {
  return `SELECT t.stable_key AS stable_key,t.session_id AS session_id,
      t.kind AS kind,t.text AS text
    FROM ${TEXT_ITEMS_TABLE} t ${PLACED_JOIN_SQL}
   WHERE t.kind IN (${kindsSql}) AND t.stable_key>? ORDER BY t.stable_key LIMIT ?`;
}

function* placedProjectableRows(db, {
  kindsSql = MEMDA_PROJECTABLE_KINDS_SQL, batchLimit = 500, cancelled = () => false,
} = {}) {
  if (!hasPlacementTable(db)) {
    const plain = db.prepare(`SELECT t.stable_key AS stable_key,t.session_id AS session_id,
        t.kind AS kind,t.text AS text
      FROM ${TEXT_ITEMS_TABLE} t WHERE t.kind IN (${kindsSql}) ORDER BY t.stable_key`);
    for (const row of plain.iterate()) {
      if (cancelled()) return;
      yield row;
    }
    return;
  }
  const bounded = _boundedBatch(batchLimit);
  // prepared ONCE per walk (never per page).
  const select = db.prepare(placedProjectableRowsSql(kindsSql));
  let afterKey = '';
  while (!cancelled()) {
    const rows = select.all(afterKey, bounded);
    for (const row of rows) yield row;
    if (rows.length < bounded) return;
    afterKey = String(rows[rows.length - 1].stable_key);
  }
}

// Projectable CTM items with NO placement row at all. These are exactly the items the rebuild can
// never project, so a shadow must never count them as `missing`; they are reported (never ingested,
// never deleted) as `unplacedCtmCount`. A store with no placement table predates the contract, so
// there is no placement to be missing and the count is 0 (never a number nobody can act on).
function countUnplacedProjectableItems(db, { kindsSql = MEMDA_PROJECTABLE_KINDS_SQL } = {}) {
  if (!hasPlacementTable(db)) return 0;
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${TEXT_ITEMS_TABLE} t
     WHERE t.kind IN (${kindsSql})
       AND NOT EXISTS (SELECT 1 FROM ${PLACEMENT_TABLE} p
             WHERE p.session_id=t.session_id AND p.stable_key=t.stable_key)`).get().n);
}

// every keyset-paged statement this module prepares, for the EXPLAIN QUERY PLAN
// meta-test (the unjoined fallback above is a single un-paged `iterate()`, so it is not keyset
// paging and is not part of the inventory).
function _keysetQueriesForTest() {
  return [
    {
      name: 'placedProjectableRows',
      sql: placedProjectableRowsSql(),
      params: ['', 500],
      db: 'ctm',
    },
  ];
}

module.exports = {
  PLACED_JOIN_SQL,
  PLACEMENT_TABLE,
  _keysetQueriesForTest,
  countUnplacedProjectableItems,
  hasPlacementTable,
  placedProjectableRows,
};
