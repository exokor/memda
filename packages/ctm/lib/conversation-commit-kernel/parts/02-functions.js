'use strict';
const S = require('../state');
const functions1 = require('./01-functions');
const MIN_RECOVERY_PROGRESS_ROWS = 256;



function drainConversationReindexDebt(db, options = {}) {
  if (!db) throw new Error('db is required');
  S.ensureConversationKernelTables(db);
  const requestedSessionId = String(options.ctmSessionId || '').trim();
  const migrationDebt = db.prepare(`SELECT d.ctm_session_id
    FROM conversation_reindex_debt d
    LEFT JOIN conversation_projection_state p ON p.ctm_session_id=d.ctm_session_id
    WHERE d.phase!='parked'
      AND (d.reason='key-migration' OR p.order_key_state IN ('pending','normalizing','reindexing'))
      AND (?='' OR d.ctm_session_id=?)
    ORDER BY d.updated_at, d.ctm_session_id LIMIT 1`).get(requestedSessionId, requestedSessionId);
  if (migrationDebt) {
    if (!functions1.orderKeyMigrationEnabled(options)) {
      if (requestedSessionId) {
        const remaining = Number(db.prepare('SELECT COUNT(*) AS n FROM conversation_reindex_debt').get()?.n || 0);
        return {
          hasMore: false, disabled: true, rowsWritten: 0, sessionsCompleted: 0,
          remaining, ctmSessionId: migrationDebt.ctm_session_id,
        };
      }
      options = { ...options, excludeOrderKeyMigrationDebt: true };
    } else {
      return _drainConversationReindexDebtStaged(db, {
        ...options,
        ctmSessionId: migrationDebt.ctm_session_id,
      });
    }
  }
  if (functions1._reindexAtomicDrainEnabled()) return functions1._drainConversationReindexDebtAtomic(db, options);
  return _drainConversationReindexDebtStaged(db, options);
}

// Durable, bounded stage/apply plan drain. It is the CTM_REINDEX_ATOMIC_DRAIN=0 fallback and the
// required path for order-key migration. Its predecessor produced the livelock documented
// here: a plan spans multiple transactions
// (prepare -> stage -> apply, each slice its own commit) while other commits keep landing on the
// same session, so it can be reset (defect 1), dig its stage_base deeper on each replan (defect
// 2), and collide with fresh rows landing on indices depressed by the parked negative rows
// (defect 3, fixed independently for BOTH drain paths in commitConversationDelta's
// nextMessageIndex query). The implementation below preserves resumability while bounding writer
// lock ownership; prefer the atomic path (default) for ordinary reindex debt.
function _drainConversationReindexDebtStaged(db, options = {}) {
  const maxRows = Math.max(1, Math.min(2000, Number(options.maxRows || 2000)));
  const budgetMs = Math.max(10, Math.min(1000, Number(options.budgetMs || 250)));
  const startedAt = Date.now();
  const requestedSessionId = String(options.ctmSessionId || '').trim();
  const selectedDebt = requestedSessionId
    ? db.prepare(`SELECT * FROM conversation_reindex_debt WHERE ctm_session_id=?`).get(requestedSessionId)
    : options.excludeOrderKeyMigrationDebt
      ? db.prepare(`SELECT d.* FROM conversation_reindex_debt d
          LEFT JOIN conversation_projection_state p ON p.ctm_session_id=d.ctm_session_id
          WHERE d.phase!='parked'
            AND d.reason!='key-migration'
            AND COALESCE(p.order_key_state, '') NOT IN ('pending','normalizing','reindexing')
          ORDER BY d.updated_at, d.ctm_session_id LIMIT 1`).get()
      : db.prepare(`SELECT * FROM conversation_reindex_debt
          WHERE phase!='parked' ORDER BY updated_at, ctm_session_id LIMIT 1`).get();
  if (!selectedDebt) {
    const debtCounts = functions1._reindexDebtCounts(db, options);
    return {
      hasMore: false, rowsWritten: 0, sessionsCompleted: 0,
      remaining: debtCounts.total, disabledMigrationRemaining: debtCounts.disabledMigration,
    };
  }
  const sessionId = selectedDebt.ctm_session_id;
  if (selectedDebt.phase === 'key_migrate' && !functions1.orderKeyMigrationEnabled(options)) {
    const remaining = Number(db.prepare('SELECT COUNT(*) AS n FROM conversation_reindex_debt').get()?.n || 0);
    return {
      hasMore: false, disabled: true, rowsWritten: 0, sessionsCompleted: 0,
      remaining, ctmSessionId: sessionId,
    };
  }
  if (selectedDebt.phase === 'parked') {
    return {
      hasMore: false, parked: true, rowsWritten: 0, sessionsCompleted: 0,
      remaining: 1, ctmSessionId: sessionId, error: String(selectedDebt.last_error || ''),
    };
  }
  if (selectedDebt.phase === 'waiting_backfill' && functions1._hasOpenTranscriptGap(db, sessionId)) {
    const remaining = Number(db.prepare('SELECT COUNT(*) AS n FROM conversation_reindex_debt').get()?.n || 0);
    return {
      hasMore: false, waitingBackfill: true, rowsWritten: 0, sessionsCompleted: 0,
      remaining, ctmSessionId: sessionId,
    };
  }

  // Sorting, OFFSET scans, aggregate progress, and candidate selection are all
  // readonly work. Do them before acquiring the single SQLite writer. The
  // transaction below revalidates the durable phase/cursors before mutating.
  const prepared = functions1._prepareReindexSlice(db, selectedDebt, maxRows, options);
  const finishResult = (result) => {
    const debtCounts = functions1._reindexDebtCounts(db, options);
    return {
      ...result,
      hasMore: debtCounts.actionable > 0,
      remaining: debtCounts.total,
      disabledMigrationRemaining: debtCounts.disabledMigration,
      parkedCount: debtCounts.parked,
      ctmSessionId: sessionId,
      elapsedMs: Date.now() - startedAt,
    };
  };

  if (prepared.kind === 'key_migrate') {
    const begin = db.transaction(() => {
      const current = db.prepare(`SELECT * FROM conversation_reindex_debt
        WHERE ctm_session_id=?`).get(sessionId);
      if (!functions1._reindexDebtSnapshotMatches(current, selectedDebt)) return false;
      if (current.phase !== 'key_migrate') {
        db.prepare(`UPDATE conversation_reindex_debt SET phase='key_migrate', dirty=0,
          reason='key-migration', updated_at=datetime('now') WHERE ctm_session_id=?`).run(sessionId);
      }
      return true;
    });
    const began = typeof begin.immediate === 'function' ? begin.immediate() : begin();
    if (!began) return finishResult({ staleSnapshot: true, rowsWritten: 0, sessionsCompleted: 0 });

    // A bounded micro-batch amortizes WAL/index maintenance while preserving
    // headroom for commit work inside the caller's writer-hold budget.
    const update = db.prepare(`UPDATE session_message_rows SET order_key=?
      WHERE id=? AND order_key=?`);
    const migrationRows = prepared.rows.slice(0, MIN_RECOVERY_PROGRESS_ROWS);
    const migrationDeadlineAt = Date.now() + Math.max(10, Math.min(75, Math.floor(budgetMs / 4)));
    const migrationOrdinalCeiling = functions1._memdaOrdinalCeiling(db, sessionId);
    let keyRowsMigrated = 0;
    let keyRowsLaundered = 0;
    const rowsProcessed = S.runBoundedImmediateTransaction(db, migrationRows, migrationDeadlineAt, (row) => {
      const priorLaunderCount = functions1._orderKeyLaunderGuardBlockedCount();
      const nextKey = functions1._normalizedOrderKey(row, migrationOrdinalCeiling, sessionId);
      if (functions1._orderKeyLaunderGuardBlockedCount() > priorLaunderCount) keyRowsLaundered += 1;
      keyRowsMigrated += Number(update.run(nextKey, row.id, row.order_key).changes || 0);
    });
    const exhaustedSlice = rowsProcessed === prepared.rows.length && prepared.rows.length < maxRows;
    if (!exhaustedSlice) {
      db.prepare(`UPDATE conversation_projection_state SET order_key_state='normalizing',
        updated_at=datetime('now') WHERE ctm_session_id=?`).run(sessionId);
      return finishResult({
        rowsWritten: keyRowsMigrated, keyRowsMigrated, keyRowsLaundered, items: keyRowsMigrated,
        sessionsCompleted: 0,
      });
    }
    const completeNormalization = db.transaction(() => {
      db.prepare(`UPDATE conversation_projection_state SET order_key_state='reindexing',
        updated_at=datetime('now') WHERE ctm_session_id=?`).run(sessionId);
      db.prepare(`UPDATE conversation_reindex_debt SET phase='prepare', dirty=1,
        rows_staged=0, rows_applied=0, total_rows=0, updated_at=datetime('now')
        WHERE ctm_session_id=?`).run(sessionId);
    });
    if (typeof completeNormalization.immediate === 'function') completeNormalization.immediate();
    else completeNormalization();
    return finishResult({
      rowsWritten: keyRowsMigrated, keyRowsMigrated, keyRowsLaundered, items: keyRowsMigrated,
      keyMigrationNormalized: true, sessionsCompleted: 0,
    });
  }

  if (prepared.kind === 'stage' || prepared.kind === 'apply') {
    const beginMove = db.transaction(() => {
      let current = db.prepare(`SELECT * FROM conversation_reindex_debt
        WHERE ctm_session_id=?`).get(sessionId);
      if (!functions1._reindexDebtSnapshotMatches(current, selectedDebt)) return null;
      if (prepared.resumeProgress) {
        db.prepare(`UPDATE conversation_reindex_debt SET phase=?, total_rows=?,
          rows_staged=?, rows_applied=?, updated_at=datetime('now') WHERE ctm_session_id=?`)
          .run(
            prepared.kind, prepared.resumeProgress.total,
            prepared.resumeProgress.staged, prepared.resumeProgress.applied, sessionId,
          );
        current = {
          ...current,
          phase: prepared.kind,
          total_rows: prepared.resumeProgress.total,
          rows_staged: prepared.resumeProgress.staged,
          rows_applied: prepared.resumeProgress.applied,
        };
      }
      return current;
    });
    const debt = typeof beginMove.immediate === 'function' ? beginMove.immediate() : beginMove();
    if (!debt) return finishResult({ staleSnapshot: true, rowsWritten: 0, sessionsCompleted: 0 });

    // The following cursor transaction still revalidates the durable phase.
    const updateRow = db.prepare('UPDATE session_message_rows SET message_index=? WHERE id=?');
    const moveRows = prepared.rows.slice(0, MIN_RECOVERY_PROGRESS_ROWS);
    const moveDeadlineAt = Date.now() + Math.max(10, Math.min(75, Math.floor(budgetMs / 4)));
    let collision = null;
    const rowsWritten = S.runBoundedImmediateTransaction(db, moveRows, moveDeadlineAt, (row, written) => {
      const nextIndex = prepared.kind === 'stage'
        ? Number(debt.stage_base) + Number(debt.rows_staged || 0) + written
        : Number(row.target_index);
      try {
        updateRow.run(nextIndex, row.row_id);
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        if (!/UNIQUE constraint failed/i.test(message)) throw error;
        collision = message;
        return false;
      }
    });

    const commitMove = db.transaction(() => {
      const current = db.prepare(`SELECT * FROM conversation_reindex_debt
        WHERE ctm_session_id=?`).get(sessionId);
      const cursorField = prepared.kind === 'stage' ? 'rows_staged' : 'rows_applied';
      if (!current
          || current.phase !== prepared.kind
          || Number(current[cursorField] || 0) !== Number(debt[cursorField] || 0)
          || Number(current.stage_base || 0) !== Number(debt.stage_base || 0)
          || Number(current.total_rows || 0) !== Number(debt.total_rows || 0)) {
        return { staleSnapshot: true, rowsWritten: 0, sessionsCompleted: 0 };
      }
      if (collision) {
        db.prepare(`UPDATE conversation_reindex_debt SET phase='parked', last_error=?,
          updated_at=datetime('now') WHERE ctm_session_id=?`).run(collision, sessionId);
        return { rowsWritten, sessionsCompleted: 0, parked: true, error: collision };
      }
      if (prepared.kind === 'stage') {
        db.prepare(`UPDATE conversation_reindex_debt SET rows_staged=rows_staged+?,
          phase=CASE WHEN rows_staged+? >= total_rows THEN 'apply' ELSE phase END,
          updated_at=datetime('now') WHERE ctm_session_id=?`).run(rowsWritten, rowsWritten, sessionId);
        return {
          rowsWritten,
          sessionsCompleted: 0,
          budgetExceeded: rowsWritten < prepared.rows.length,
        };
      }

      const nextApplied = Number(current.rows_applied || 0) + rowsWritten;
      db.prepare(`UPDATE conversation_reindex_debt SET rows_applied=?,
        updated_at=datetime('now') WHERE ctm_session_id=?`).run(nextApplied, sessionId);
      const remainingPlan = Math.max(0, Number(current.total_rows || 0) - nextApplied);
      if (remainingPlan === 0) {
        if (prepared.hasOpenGap) {
          db.prepare(`UPDATE conversation_reindex_debt SET phase='waiting_backfill', dirty=1,
            updated_at=datetime('now') WHERE ctm_session_id=?`).run(sessionId);
        } else if (Number(current.dirty || 0) === 1) {
          db.prepare(`UPDATE conversation_reindex_debt SET phase='prepare', rows_staged=0,
            rows_applied=0, total_rows=0, updated_at=datetime('now') WHERE ctm_session_id=?`)
            .run(sessionId);
          return { rowsWritten, sessionsCompleted: 0, rebuildPending: true };
        } else {
          db.prepare(`UPDATE conversation_reindex_debt SET phase='finalize',
            updated_at=datetime('now') WHERE ctm_session_id=?`).run(sessionId);
          return { rowsWritten, sessionsCompleted: 0, finalizePending: true };
        }
      }
      return {
        rowsWritten,
        sessionsCompleted: 0,
        budgetExceeded: rowsWritten < prepared.rows.length,
      };
    });
    const result = typeof commitMove.immediate === 'function' ? commitMove.immediate() : commitMove();
    return finishResult(result);
  }

  const runSlice = db.transaction(() => {
    let debt = db.prepare(`SELECT * FROM conversation_reindex_debt WHERE ctm_session_id=?`).get(sessionId);
    if (!functions1._reindexDebtSnapshotMatches(debt, selectedDebt)) {
      return { staleSnapshot: true, rowsWritten: 0, sessionsCompleted: 0 };
    }
    const mutationBudgetMs = Math.max(5, Math.min(75, budgetMs - 100));
    const deadline = Date.now() + mutationBudgetMs;

    if (prepared.kind === 'discard_plan') {
      const rowsDiscarded = functions1._deletePreparedPlanRows(db, sessionId, prepared.planRows);
      if (rowsDiscarded >= prepared.planCount) {
        db.prepare(`UPDATE conversation_reindex_debt SET phase='prepare', dirty=1,
          rows_staged=0, rows_applied=0, total_rows=0, updated_at=datetime('now')
          WHERE ctm_session_id=?`).run(sessionId);
      }
      return {
        rowsWritten: 0, rowsDiscarded, items: rowsDiscarded,
        sessionsCompleted: 0, budgetExceeded: rowsDiscarded < prepared.planRows.length,
      };
    }

    if (prepared.kind === 'finalize') {
      const rowsDiscarded = functions1._deletePreparedPlanRows(db, sessionId, prepared.planRows);
      if (rowsDiscarded >= prepared.planCount) {
        if (Number(debt.dirty || 0) === 1) {
          db.prepare(`UPDATE conversation_reindex_debt SET phase='prepare',
            rows_staged=0, rows_applied=0, total_rows=0, updated_at=datetime('now')
            WHERE ctm_session_id=?`).run(sessionId);
          return { rowsWritten: 0, rowsDiscarded, sessionsCompleted: 0, rebuildPending: true };
        }
        return functions1._completeReindexDebt(db, sessionId, prepared.completionStats);
      }
      return {
        rowsWritten: 0, rowsDiscarded, items: rowsDiscarded,
        sessionsCompleted: 0, budgetExceeded: true,
      };
    }

    if (prepared.kind === 'complete_empty') {
      return functions1._completeReindexDebt(db, sessionId, prepared.completionStats);
    }

    if (prepared.kind === 'plan') {
      if (prepared.initializePlan) {
        db.prepare(`UPDATE conversation_reindex_debt
          SET phase='plan', dirty=0, total_rows=?, rows_staged=0,
              rows_applied=0, last_error='', updated_at=datetime('now') WHERE ctm_session_id=?`)
          .run(prepared.totalRows, sessionId);
        debt = { ...debt, phase: 'plan', dirty: 0, total_rows: prepared.totalRows, rows_staged: 0 };
      }
      const insertPlan = db.prepare(`INSERT OR IGNORE INTO conversation_reindex_plan
        (ctm_session_id, row_id, target_index, staged, applied) VALUES (?, ?, ?, 0, 0)`);
      let rowsPlanned = 0;
      let planRowsInserted = 0;
      for (let index = 0; index < prepared.rows.length; index += 1) {
        if (index > 0 && Date.now() >= deadline) break;
        const targetIndex = prepared.offset + index;
        if (Number(prepared.rows[index].message_index) !== targetIndex) {
          planRowsInserted += Number(insertPlan.run(
            sessionId, prepared.rows[index].id, targetIndex,
          ).changes || 0);
        }
        rowsPlanned += 1;
      }
      const scanned = prepared.offset + rowsPlanned;
      db.prepare(`UPDATE conversation_reindex_debt SET rows_staged=?,
        updated_at=datetime('now') WHERE ctm_session_id=?`).run(scanned, sessionId);
      const currentTotal = Number(debt.total_rows || prepared.totalRows || 0);
      if (scanned < currentTotal) {
        return {
          rowsWritten: 0, rowsPlanned, items: rowsPlanned,
          sessionsCompleted: 0, budgetExceeded: rowsPlanned < prepared.rows.length,
        };
      }
      const planCount = prepared.planCount + planRowsInserted;
      if (planCount === 0) {
        return functions1._completeReindexDebt(db, sessionId, prepared.completionStats);
      }
      const stageBase = prepared.minIndex - planCount - 1;
      db.prepare(`UPDATE conversation_reindex_debt SET phase='stage', stage_base=?,
        total_rows=?, rows_staged=0, rows_applied=0, updated_at=datetime('now')
        WHERE ctm_session_id=?`).run(stageBase, planCount, sessionId);
      return { rowsWritten: 0, rowsPlanned, items: rowsPlanned, sessionsCompleted: 0 };
    }

    throw new Error(`Unsupported conversation reindex phase: ${prepared.kind}`);
  });

  const result = typeof runSlice.immediate === 'function' ? runSlice.immediate() : runSlice();
  return finishResult(result);
}

// Bounded, idempotent backfill for sessions already corrupted by the old
// member-rank-primary reindex (~12 rows / 3 sessions at design time). Detects the exact
// inversion shape: an optimistic 'live-submit' row numbered BEFORE a row that is
// chronologically EARLIER than it (the live-submit row jumped the queue). Re-running
// chronologicalOrderBy's reindex on just those sessions is enough — it reads the authoritative
// timestamp column directly, so it is unaffected by any mixed old/new order_key formats already
// on disk. Idempotent: once a session's rows are re-pinned, the detection query no longer
// matches it, so a second pass touches nothing. Must be invoked from the db-owner worker thread
// only (never the main loop) — see workers/db-owner-worker.js's 'runBootRepairs' op.
function repairConversationOrderKeys(db, options = {}) {
  const { runMemdaSubmitOrderMigration } = require('../../migrations/v16-memda-submit-order');
  const result = runMemdaSubmitOrderMigration(db, options);
  return {
    enabled: !result.paused,
    scanned: Number(result.batchSessions || 0),
    repaired: Number(result.batchRepaired || 0),
    sessionIds: [],
    migration: result,
  };
}
exports.drainConversationReindexDebt = drainConversationReindexDebt;
exports._drainConversationReindexDebtStaged = _drainConversationReindexDebtStaged;
exports.repairConversationOrderKeys = repairConversationOrderKeys;
