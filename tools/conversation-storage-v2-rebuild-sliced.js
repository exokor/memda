'use strict';

// The sliced rebuild state machine, split out of tools/conversation-storage-v2-migration.js.
//
// It lives here because the migration script is a FROZEN file (packages/ctm/lint/file-size-freeze.json:
// tools/conversation-storage-v2-migration.js = 2476 lines, frozen files only shrink) and this
// state machine is by far the largest thing the rebuild grew. Nothing else moved: migration.js keeps
// `shadowCtmToMemda` (the comparator this module's verify phase calls), `placement`/`pruneKeep` stay
// the single definitions of "what the rebuild projects" and "what survives the prune", and migration.js
// re-exports `rebuildMemdaFromCtm` from here, so every existing caller and test is unchanged.
//
// Why the rebuild is sliced at all: one `rebuildMemdaProjection` dispatch could hold the single
// DB-owner base writer for a long time, so checkpointWal, updateAgentSessionFileMetadata, imports and
// listings all timed out behind it — and because the resume cursor was a local `let afterKey`, every
// redrive started again from row zero.

const memdaProjection = require('../packages/agent/memory/conversation-projection-v2');
const pruneKeep = require('./conversation-storage-v2-prune-keep');
const placement = require('./conversation-storage-v2-placement');
const { MEMDA_PROJECTABLE_KINDS_SQL } = require('../packages/shared/conversation-stream-compare');

// The same sqlite_master existence probe migration.js uses (its own copy stays there; this module only
// needs the probe, not the rest of that file).
function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

// `shadowCtmToMemda` is read lazily: migration.js re-exports this module, so requiring it at module
// load would be a cycle resolved half-initialised. At call time both modules are complete.
function _shadowCtmToMemda(...args) {
  return require('./conversation-storage-v2-migration').shadowCtmToMemda(...args);
}

// rebuildMemdaFromCtm is a resumable state machine instead of one unbounded pass.
//
// Why: one `rebuildMemdaProjection` dispatch could hold the single DB-owner base writer for a long
// time, so checkpointWal, updateAgentSessionFileMetadata, imports and listings all timed out behind
// it — and because the resume cursor was a local `let afterKey`, every redrive started again from
// row zero.
//
// The contract:
//   * phases run in order — project -> digest -> prune -> verify;
//   * every paged phase walks at most `bounded` rows per page and stops at the first page boundary
//     where `Date.now() - start >= sliceMs` OR `shouldYield()` is true, returning
//     `{ ok: true, done: false, cursor: { phase, afterKey } }` (progress, never a verdict);
//   * `cursor` is the ONLY state a caller carries between slices — small and JSON-serialisable, so
//     the caller persists it (journal) and a process death mid-rebuild resumes where it stopped;
//   * `done: true` only after the final phase, and that last call's `ok` is the verification
//     verdict; the per-call counters (`sourceCount`, `prunedCtmCount`, …) describe THIS call only;
//   * `sliceMs == null` (or non-finite) means "no budget": the whole rebuild runs in this call —
//     exactly the earlier behavior every existing caller (the boot migration, the tests) relies on.
//
// The prune needs two working sets — the desired keys, and the survivor content digests — that must
// outlive a single dispatch, because each slice opens its own handles and a `temp.` table is gone by
// the next one. Both live in real scratch tables in the MEMDA brain (named by prune-keep.js): they
// are cleared when a fresh attempt starts and dropped when the attempt completes.
const REBUILD_PHASES = Object.freeze(['project', 'digest', 'prune', 'verify']);

// this state machine's keyset pages, hoisted so the EXPLAIN QUERY PLAN meta-test
// (packages/ctm/tests/conversation-storage-verify-cost.test.js) reads the exact statements
// run here instead of asserting a drifted copy. (The digest phase's page lives in prune-keep.js,
// which owns that working set, and is exported by that module.)
const REBUILD_PROJECT_PAGE_SQL = `SELECT t.stable_key AS stableKey,t.session_id AS sessionId,
      t.turn_id AS turnId,t.kind,t.provenance,t.text,t.provider,t.model,t.created_at_ms AS createdAtMs,
      p.position_key AS positionKey
    FROM conversation_text_items_v2 t ${placement.PLACED_JOIN_SQL}
    -- Conversation-view projection: exactly what the Memda store accepts
    -- (MEMDA_PROJECTABLE_KINDS) — reasoning, progress and context notes were
    -- never part of it, and a rebuild is not the place to widen it.
    WHERE t.kind IN (${MEMDA_PROJECTABLE_KINDS_SQL})
      AND t.stable_key>? ORDER BY t.stable_key LIMIT ?`;
const REBUILD_PRUNE_PAGE_SQL = `SELECT o.stable_key,p.session_id,p.kind,p.text FROM conversation_projection_origins_v2 o JOIN conversation_projection_v2 p ON p.stable_key=o.stable_key
    LEFT JOIN ${pruneKeep.REBUILD_DESIRED_TABLE} d ON d.stable_key=o.stable_key
    WHERE o.origin='ctm' AND d.stable_key IS NULL AND o.stable_key>? ORDER BY o.stable_key LIMIT ?`;

function _keysetQueriesForTest() {
  return [
    { name: 'rebuild.project', sql: REBUILD_PROJECT_PAGE_SQL, params: ['', 500], db: 'ctm' },
    { name: 'rebuild.prune', sql: REBUILD_PRUNE_PAGE_SQL, params: ['', 500], db: 'memda' },
  ];
}

// `null` for "start from the top" (an absent, malformed or unknown-phase cursor).
function _rebuildCursorState(cursor) {
  if (!cursor || typeof cursor !== 'object') return null;
  const phase = String(cursor.phase || '');
  if (!REBUILD_PHASES.includes(phase)) return null;
  return { phase, afterKey: typeof cursor.afterKey === 'string' ? cursor.afterKey : '' };
}

function _rebuildScratchTablesPresent(db) {
  return _tableExists(db, pruneKeep.REBUILD_DESIRED_TABLE)
    && _tableExists(db, pruneKeep.REBUILD_SURVIVOR_DIGEST_TABLE);
}

// The DDL is assembled from prune-keep's names instead of being written as literal
// `CREATE TABLE <name>` statements: SCHEMA_SOURCE_FILES feeds the static schema census
// (tests/domain-tagging-gate.test.js, tests/conversation-table-registry-gate.test.js), which
// classifies CTM's OWN schema. These two tables live in the MEMDA brain, exist only for the
// duration of a rebuild attempt, and must not read as CTM schema declarations.
function _createRebuildScratchTables(db) {
  if (!_tableExists(db, pruneKeep.REBUILD_DESIRED_TABLE)) {
    db.exec(`CREATE TABLE ${pruneKeep.REBUILD_DESIRED_TABLE} (stable_key TEXT PRIMARY KEY) WITHOUT ROWID, STRICT`);
  }
  if (!_tableExists(db, pruneKeep.REBUILD_SURVIVOR_DIGEST_TABLE)) {
    db.exec(`CREATE TABLE ${pruneKeep.REBUILD_SURVIVOR_DIGEST_TABLE} (digest TEXT PRIMARY KEY) WITHOUT ROWID, STRICT`);
  }
}

function _dropRebuildScratchTables(db) {
  db.exec(`DROP TABLE IF EXISTS ${pruneKeep.REBUILD_DESIRED_TABLE};
    DROP TABLE IF EXISTS ${pruneKeep.REBUILD_SURVIVOR_DIGEST_TABLE};`);
}

function rebuildMemdaFromCtm(ctmDb, memdaDb, {
  nowMs = Date.now(),
  batchLimit = 500,
  onBatch = null,
  shouldCancel = null,
  shouldYield = null,
  sliceMs = null,
  cursor = null,
  // The slice budget reads the clock only through this seam. It defaults to `Date.now`, so
  // production behaviour is unchanged; a caller (a test) can hand in a deterministic clock so the
  // "stop at the first page boundary after the budget" contract is asserted without depending on how
  // loaded the host is. A descheduled process can stretch one 100-row page past any wall-clock slack.
  now = Date.now,
  // The verify phase's comparison IS the verdict for callers that would
  // otherwise run a second shadowCtmToMemda right after this rebuild returns (`rebuildMemdaProjection`
  // in workers/db-owner-worker/parts/02-run-op.js). A caller whose verdict tolerated CTM lag passes
  // it here instead, so there is one comparison with the caller's own semantics.
  allowCtmLag = false,
} = {}) {
  const cancelled = () => typeof shouldCancel === 'function' && shouldCancel();
  const yields = () => typeof shouldYield === 'function' && shouldYield();
  if (!_tableExists(ctmDb, 'conversation_text_items_v2')
    || !_tableExists(ctmDb, 'conversation_item_placement_v2')) {
    throw new Error('CTM conversation v2 tables are required for Memda rebuild');
  }
  memdaProjection.ensureConversationProjectionV2(memdaDb);
  const bounded = Math.max(1, Math.min(2000, Number(batchLimit) || 500));
  const budgetMs = Number.isFinite(sliceMs) ? Math.max(0, Number(sliceMs)) : Infinity;
  const startedAt = now();
  const outOfBudget = () => now() - startedAt >= budgetMs;
  // The page-boundary stop test. `sliceMs: 0` is therefore "one page per call", which is what the
  // equivalence test drives; `shouldYield()` is genuine back-pressure from the owner (urgent or
  // interactive work waiting), so it stops a slice the same way the time budget does.
  const stopHere = () => outOfBudget() || yields();

  // A cursor naming a later phase is only meaningful while the working sets it left behind are still
  // there (the brain file can be swapped or restored under a pending reconcile). Losing them would
  // make the prune read an empty desired set, so restart from the top rather than trust the cursor.
  const resumed = _rebuildCursorState(cursor);
  const resume = resumed && (resumed.phase === 'project' || _rebuildScratchTablesPresent(memdaDb))
    ? resumed : null;
  let phase = resume ? resume.phase : 'project';
  let afterKey = resume ? resume.afterKey : '';
  if (phase === 'project' && !afterKey) {
    // Fresh attempt: never inherit a previous attempt's partial desired/digest sets.
    _dropRebuildScratchTables(memdaDb);
    _createRebuildScratchTables(memdaDb);
  } else {
    _createRebuildScratchTables(memdaDb);
  }
  const selectBatch = ctmDb.prepare(REBUILD_PROJECT_PAGE_SQL);
  const insertDesired = memdaDb.prepare(`INSERT OR IGNORE INTO ${pruneKeep.REBUILD_DESIRED_TABLE}
    (stable_key) VALUES (?)`);
  const insertSurvivorDigest = memdaDb.prepare(`INSERT OR IGNORE INTO ${pruneKeep.REBUILD_SURVIVOR_DIGEST_TABLE}
    (digest) VALUES (?)`);
  // Prune only content that survives. The set is materialised by the digest phase in pages
  // before the first prune page runs, so the keep/prune decision never depends on batch order.
  const survivorDigestExists = memdaDb.prepare(`SELECT 1 AS hit FROM ${pruneKeep.REBUILD_SURVIVOR_DIGEST_TABLE}
    WHERE digest=?`);
  const markCtm = memdaDb.prepare(`INSERT INTO conversation_projection_origins_v2(stable_key,origin)
    VALUES (?,'ctm') ON CONFLICT(stable_key) DO UPDATE SET origin='ctm'
    WHERE origin IS NOT 'ctm'`);
  const staleBatch = memdaDb.prepare(REBUILD_PRUNE_PAGE_SQL);
  const removeProjection = memdaDb.prepare('DELETE FROM conversation_projection_v2 WHERE stable_key=?');
  const totals = { inserted: 0, corrected: 0, placementChanged: 0, metadataChanged: 0 };
  let sourceCount = 0;
  let batchCount = 0;
  let prunedCtmCount = 0;
  let preservedCtmCount = 0;
  const sliceResult = () => ({
    ok: true,
    done: false,
    cursor: { phase, afterKey },
    sourceCount,
    batches: batchCount,
    prunedCtmCount,
    preservedCtmCount,
  });
  const cancelledResult = () => ({
    ok: false,
    cancelled: true,
    done: false,
    cursor: { phase, afterKey },
    sourceCount,
    batches: batchCount,
    prunedCtmCount,
    preservedCtmCount,
  });
  while (true) {
    if (cancelled()) return cancelledResult();
    if (phase === 'project') {
      const sourceItems = selectBatch.all(afterKey, bounded);
      if (!sourceItems.length) { phase = 'digest'; afterKey = ''; continue; }
      const items = memdaProjection.placeCtmItems(memdaDb, sourceItems);
      const committed = memdaProjection.commitConversationProjectionV2(memdaDb, items, { nowMs });
      const mark = memdaDb.transaction(() => {
        for (const item of items) {
          insertDesired.run(item.stableKey);
          markCtm.run(item.stableKey);
        }
      });
      mark();
      for (const key of Object.keys(totals)) totals[key] += Number(committed[key] || 0);
      sourceCount += items.length;
      batchCount += 1;
      afterKey = String(sourceItems[sourceItems.length - 1].stableKey);
      if (typeof onBatch === 'function') onBatch({ count: items.length, lastStableKey: afterKey });
      if (stopHere()) return sliceResult();
      if (sourceItems.length < bounded) { phase = 'digest'; afterKey = ''; }
      continue;
    }
    if (phase === 'digest') {
      const survivors = pruneKeep.survivorContentDigestPage(memdaDb, { afterKey, limit: bounded });
      if (!survivors.length) { phase = 'prune'; afterKey = ''; continue; }
      memdaDb.transaction(() => {
        for (const row of survivors) insertSurvivorDigest.run(pruneKeep.projectionContentDigest(row));
      })();
      afterKey = String(survivors[survivors.length - 1].stable_key);
      if (stopHere()) return sliceResult();
      if (survivors.length < bounded) { phase = 'prune'; afterKey = ''; }
      continue;
    }
    if (phase === 'prune') {
      const stale = staleBatch.all(afterKey, bounded);
      if (!stale.length) { phase = 'verify'; afterKey = ''; continue; }
      memdaDb.transaction(() => {
        for (const row of stale) {
          if (survivorDigestExists.get(pruneKeep.projectionContentDigest(row))) {
            prunedCtmCount += removeProjection.run(row.stable_key).changes;
          } else {
            preservedCtmCount += 1;
          }
        }
      })();
      afterKey = String(stale[stale.length - 1].stable_key);
      if (stopHere()) return sliceResult();
      if (stale.length < bounded) { phase = 'verify'; afterKey = ''; }
      continue;
    }
    // phase === 'verify' — one bounded observation, not a paged walk.
    //
    // The comparison needs both key streams in full, so a partly-run verify has nothing useful to
    // hand to the next slice, and a verify that restarted on every slice (each restart re-materialises
    // the CTM side) could never converge under a steady `shouldYield()` — which is why the TIME budget
    // deliberately does not gate this phase, and why the phase is entered only when the owner is not
    // asking for the writer back (`shouldYield()` false). Once entered it runs to completion, with
    // `shouldCancel` threaded into the comparison so a genuine task cancel still stops it. The
    // separate detector op (`verifyMemdaProjection` / `verifyProjectionAndRequest`) remains the
    // cancellable, off-the-serving-path verifier.
    if (yields()) return sliceResult();
    const comparison = _shadowCtmToMemda(ctmDb, memdaDb,
      { batchLimit: bounded, shouldCancel: cancelled, allowCtmLag });
    if (comparison.cancelled) return cancelledResult();
    const preservedNativeCount = Number(memdaDb.prepare(`SELECT COUNT(*) AS n
      FROM conversation_projection_origins_v2 WHERE origin='memda'`).get().n);
    const changed = Object.values(totals).some((value) => value > 0);
    _dropRebuildScratchTables(memdaDb);
    return {
      ok: comparison.ok,
      done: true,
      cursor: null,
      sourceCount,
      batches: batchCount,
      preservedNativeCount,
      prunedCtmCount, preservedCtmCount,
      committed: { result: changed ? 'changed' : 'noop', ...totals },
      comparison,
    };
  }
}

module.exports = {
  _keysetQueriesForTest,
  rebuildMemdaFromCtm,
};
