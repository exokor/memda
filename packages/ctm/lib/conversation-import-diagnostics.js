'use strict';

// A drain with eligible ranges left is reported as `stalled` once it has made no
// progress for this long (Burrow-style window). `created_at` is SQLite `datetime('now')`
// text, `YYYY-MM-DD HH:MM:SS` in UTC.
const BACKFILL_STALL_MS = 60 * 60 * 1000; // One hour without drain progress while drainable ranges exist

// Only `pending` and `error` ranges will ever drain (`missing` is terminal), so
// lag is summed over drainable rows only and the oldest still-unfinished one is the
// fallback liveness anchor when no progress row has ever been written.
const DRAINABLE_BACKFILL_STATUSES = "('pending','error')";

function _tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function _parseSqliteUtcMs(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const parsed = Date.parse(`${text.replace(' ', 'T')}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

// Stalled ⇔ lag > 0 and no drain progress within BACKFILL_STALL_MS. Prefers the job's
// `conversation_recovery_progress.last_progress_at_ms`; falls back to the oldest eligible
// range's `created_at` when no progress row exists yet.
function _isBackfillStalled({ nowMs, progress, oldestCreatedAt }) {
  if (progress) {
    return nowMs - Number(progress.last_progress_at_ms || 0) > BACKFILL_STALL_MS;
  }
  const oldestMs = _parseSqliteUtcMs(oldestCreatedAt);
  return oldestMs === null ? false : nowMs - oldestMs > BACKFILL_STALL_MS;
}

// Documented precedence: 'done' (lag 0) → 'parked' → 'stalled' → 'draining' (rate > 0) → 'gated'.
function _backfillStateFor({ lagBytes, parked, stalled, drainRateBps }) {
  if (lagBytes <= 0) return 'done';
  if (parked) return 'parked';
  if (stalled) return 'stalled';
  return drainRateBps > 0 ? 'draining' : 'gated';
}

function _sourceIdForFile(file, cycle = null) {
  const cycleSourceId = String(cycle?.source_id || '').trim();
  if (cycleSourceId) return cycleSourceId;
  const provider = String(file?.provider || '').trim().toLowerCase();
  const agentSessionId = String(file?.agent_session_id || '').trim();
  return provider && agentSessionId ? `${provider}:${agentSessionId}` : agentSessionId;
}

function readConversationRecoveryState(db, ctmSessionId, options = {}) {
  const sessionId = String(ctmSessionId || '').trim();
  const nowMs = Number(options.now ?? Date.now());
  let backfillLagBytes = 0;
  let parkedBackfill = false;
  let oldestRangeCreatedAt = null;
  if (sessionId && _tableExists(db, 'transcript_byte_backfill_ranges')) {
    const row = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN status IN ${DRAINABLE_BACKFILL_STATUSES} THEN MAX(0, end_offset-next_offset) ELSE 0 END), 0) AS lag_bytes,
      SUM(CASE WHEN status='parked' THEN 1 ELSE 0 END) AS parked,
      MIN(CASE WHEN status IN ${DRAINABLE_BACKFILL_STATUSES} AND next_offset < end_offset THEN created_at END) AS oldest_created_at
      FROM transcript_byte_backfill_ranges WHERE ctm_session_id=?`).get(sessionId) || {};
    backfillLagBytes = Math.max(0, Number(row.lag_bytes || 0));
    parkedBackfill = Number(row.parked || 0) > 0;
    oldestRangeCreatedAt = row.oldest_created_at || null;
  }
  const progress = _tableExists(db, 'conversation_recovery_progress')
    ? db.prepare(`SELECT * FROM conversation_recovery_progress
        WHERE job_name='conversation-byte-backfill'`).get()
    : null;
  const recent = !!progress && nowMs - Number(progress.last_progress_at_ms || 0) <= 120_000;
  const drainRateBps = recent ? Math.max(0, Math.round(Number(progress.ewma_bps || 0))) : 0;
  const stalled = backfillLagBytes > 0 && _isBackfillStalled({ nowMs, progress, oldestCreatedAt: oldestRangeCreatedAt });
  const debt = sessionId && _tableExists(db, 'conversation_reindex_debt')
    ? db.prepare(`SELECT phase, last_error FROM conversation_reindex_debt
        WHERE ctm_session_id=?`).get(sessionId)
    : null;
  const backfill = _backfillStateFor({
    lagBytes: backfillLagBytes, parked: parkedBackfill, stalled, drainRateBps,
  });
  return {
    backfill,
    backfillLagBytes,
    drainRateBps,
    etaSeconds: backfillLagBytes > 0 && drainRateBps > 0
      ? Math.ceil(backfillLagBytes / drainRateBps)
      : null,
    reindex: debt ? (debt.phase === 'parked' ? 'parked' : 'pending') : null,
    reason: debt?.phase === 'parked' ? String(debt.last_error || '') : '',
  };
}

function readConversationImportDiagnostics(db, options = {}) {
  if (!db) throw new Error('db is required');
  const requested = String(options.sourceId || options.sessionId || '').trim();
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 250)));
  if (!_tableExists(db, 'transcript_files')) {
    const integrityAudit = require('./conversation-integrity-audit')
      .readConversationIntegrityAuditSummary(db, { coreDb: options.coreDb });
    return {
      generatedAt: Date.now(),
      sources: [],
      aggregate: {
        sourceCount: 0,
        totalLagBytes: 0,
        bytesPerSecond: 0,
        etaSeconds: null,
        integrityAudit,
      },
    };
  }
  const hasStats = _tableExists(db, 'conversation_import_source_stats');
  const where = requested
    ? `WHERE tf.agent_session_id=? OR tf.ctm_session_id=?${hasStats
      ? ' OR EXISTS (SELECT 1 FROM conversation_import_source_stats cis WHERE cis.jsonl_path=tf.jsonl_path AND cis.source_id=?)'
      : ''}`
    : '';
  const args = requested ? [requested, requested, ...(hasStats ? [requested] : []), limit] : [limit];
  const files = db.prepare(`
    SELECT tf.jsonl_path, tf.agent_session_id, COALESCE(tf.ctm_session_id, '') AS ctm_session_id,
           COALESCE(tf.provider, '') AS provider, COALESCE(tf.offset, 0) AS cursor_offset,
           COALESCE(tf.size, 0) AS file_size, COALESCE(tf.status, '') AS status,
           COALESCE(tf.last_error, '') AS last_error, COALESCE(tf.updated_at, '') AS updated_at
      FROM transcript_files tf
      ${where}
     ORDER BY tf.updated_at DESC, tf.jsonl_path
     LIMIT ?
  `).all(...args);
  const stats = hasStats
    ? db.prepare('SELECT * FROM conversation_import_source_stats WHERE jsonl_path=?')
    : null;
  const gap = _tableExists(db, 'transcript_byte_backfill_ranges')
    ? db.prepare('SELECT * FROM transcript_byte_backfill_ranges WHERE jsonl_path=?')
    : null;
  const reindex = _tableExists(db, 'conversation_reindex_debt')
    ? db.prepare('SELECT * FROM conversation_reindex_debt WHERE ctm_session_id=?')
    : null;
  const sourceDebt = _tableExists(db, 'conversation_source_debt')
    ? db.prepare(`SELECT reason, attempts, quarantined, first_observed_at_ms, not_before_ms,
        last_error, defer_count, last_defer_reason
        FROM conversation_source_debt WHERE source_id=?`)
    : null;
  // Under the atomic drain (CTM_REINDEX_ATOMIC_DRAIN, default ON — see
  // conversation-commit-kernel.js), a debt row's total_rows/rows_applied are never written
  // (_reindexDense rewrites the whole session in one transaction, so there is no partial-plan
  // count to track) and stay at their schema default of 0 forever. Reporting
  // `total_rows - rows_applied` for those rows silently claims "0 remaining" for a session that
  // is, in fact, still queued. Only the legacy staged drain (CTM_REINDEX_ATOMIC_DRAIN=0)
  // populates total_rows > 0. When it's 0, fall back to the session's own row count as a cheap,
  // truthful ESTIMATE of the drain's unit of work (one tick reindexes the whole session).
  const sessionRowCount = _tableExists(db, 'session_message_rows')
    ? db.prepare('SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id=?')
    : null;

  const nowMs = Number(options.now ?? Date.now());
  const recoveryProgress = _tableExists(db, 'conversation_recovery_progress')
    ? db.prepare(`SELECT * FROM conversation_recovery_progress
        WHERE job_name='conversation-byte-backfill'`).get()
    : null;
  const progressIsRecent = !!recoveryProgress
    && nowMs - Number(recoveryProgress.last_progress_at_ms || 0) <= 120_000;
  const drainRateBps = progressIsRecent ? Math.max(0, Math.round(Number(recoveryProgress.ewma_bps || 0))) : 0;
  // Job-level liveness: how many ranges are still drainable, and the oldest one's
  // created_at. Guarded so a fixture without the table keeps working.
  const jobPending = _tableExists(db, 'transcript_byte_backfill_ranges')
    ? db.prepare(`SELECT COUNT(*) AS n, MIN(created_at) AS oldest_created_at
        FROM transcript_byte_backfill_ranges
       WHERE status IN ${DRAINABLE_BACKFILL_STATUSES} AND next_offset < end_offset`).get()
    : null;
  const backfillPendingRanges = Math.max(0, Number(jobPending?.n || 0));
  const backfillOldestPendingCreatedAt = jobPending?.oldest_created_at || null;
  const backfillStalled = backfillPendingRanges > 0 && _isBackfillStalled({
    nowMs, progress: recoveryProgress, oldestCreatedAt: backfillOldestPendingCreatedAt,
  });
  const sources = files.map((file) => {
    const cycle = stats?.get(file.jsonl_path) || null;
    const sourceId = _sourceIdForFile(file, cycle);
    const openGap = gap?.get(file.jsonl_path) || null;
    const foregroundLagBytes = Math.max(0, Number(file.file_size || 0) - Number(file.cursor_offset || 0));
    // A `missing` (or otherwise non-drainable) range can never drain, so it must not
    // keep counting as lag. Only `pending`/`error` gaps are drainable bytes.
    const backfillLagBytes = openGap && ['pending', 'error'].includes(openGap.status)
      ? Math.max(0, Number(openGap.end_offset || 0) - Number(openGap.next_offset || 0))
      : 0;
    const debt = reindex?.get(file.ctm_session_id || '') || null;
    const importDebt = sourceDebt?.get(sourceId) || null;
    const reindexState = debt
      ? (debt.phase === 'parked' ? 'parked' : 'pending')
      : null;
    const backfillState = _backfillStateFor({
      lagBytes: backfillLagBytes,
      parked: openGap?.status === 'parked',
      stalled: backfillLagBytes > 0 && backfillStalled,
      drainRateBps,
    });
    return {
      sourceId,
      agentSessionId: file.agent_session_id || '',
      ctmSessionId: file.ctm_session_id || '',
      provider: file.provider || '',
      cursorOffset: Number(file.cursor_offset || 0),
      fileSize: Number(file.file_size || 0),
      lagBytes: foregroundLagBytes + backfillLagBytes,
      foregroundLagBytes,
      backfillGap: openGap ? {
        startOffset: Number(openGap.start_offset || 0),
        endOffset: Number(openGap.end_offset || 0),
        nextOffset: Number(openGap.next_offset || 0),
        lagBytes: backfillLagBytes,
        status: openGap.status || '',
      } : null,
      lastCycle: cycle ? {
        bytesRead: Number(cycle.bytes_read || 0),
        rowsCommitted: Number(cycle.rows_committed || 0),
        cycleMs: Number(cycle.cycle_ms || 0),
        resetCount: Number(cycle.cursor_resets || 0),
        resetReason: cycle.last_reset_reason || '',
        lowProgress: Number(cycle.low_progress || 0) === 1,
        updatedAt: cycle.updated_at || '',
      } : null,
      reindexDebt: debt ? (() => {
        const totalRows = Number(debt.total_rows || 0);
        const rowsApplied = Number(debt.rows_applied || 0);
        if (totalRows > 0) {
          // Legacy staged drain: total_rows/rows_applied are the durable plan's own counters.
          return {
            phase: debt.phase || '',
            remainingRows: Math.max(0, totalRows - rowsApplied),
            dirty: Number(debt.dirty || 0) === 1,
            lastError: debt.last_error || '',
          };
        }
        let estimatedRemainingRows = 0;
        if (sessionRowCount) {
          try { estimatedRemainingRows = Number(sessionRowCount.get(file.ctm_session_id)?.n || 0); } catch {}
        }
        return {
          phase: debt.phase || '',
          remainingRows: estimatedRemainingRows,
          remainingRowsEstimated: true,
          dirty: Number(debt.dirty || 0) === 1,
          lastError: debt.last_error || '',
        };
      })() : null,
      importDebt: importDebt ? {
        rule: String(importDebt.reason || ''),
        remainingBytes: foregroundLagBytes,
        sinceMs: Math.max(0, Number(importDebt.first_observed_at_ms || 0)),
        notBeforeMs: Math.max(0, Number(importDebt.not_before_ms || 0)),
        attempts: Math.max(0, Number(importDebt.attempts || 0)),
        quarantined: Number(importDebt.quarantined || 0) === 1,
        lastError: String(importDebt.last_error || ''),
        deferCount: Math.max(0, Number(importDebt.defer_count || 0)),
        lastDeferReason: String(importDebt.last_defer_reason || ''),
      } : null,
      recoveryState: {
        backfill: backfillState,
        drainRateBps,
        etaSeconds: backfillLagBytes > 0 && drainRateBps > 0
          ? Math.ceil(backfillLagBytes / drainRateBps)
          : null,
        reindex: reindexState,
      },
      status: file.status || '',
      lastError: file.last_error || '',
      updatedAt: file.updated_at || '',
    };
  });
  const totalLagBytes = sources.reduce((sum, source) => sum + source.lagBytes, 0);
  // The readyz/UI consumers historically read `totalLagBytes` as "user-visible freshness
  // lag", but it also includes backfillLagBytes — bytes a cursor reset already skipped over and
  // recorded as a gap, which are mostly already-imported history being re-read, not fresh backlog.
  // Split it so a consumer that wants "how far behind is this source right now" can use
  // foregroundLagBytes alone; totalLagBytes stays for back-compat call sites.
  const foregroundLagBytes = sources.reduce((sum, source) => sum + Number(source.foregroundLagBytes || 0), 0);
  const backfillLagBytes = sources.reduce((sum, source) => sum + Number(source.backfillGap?.lagBytes || 0), 0);
  const cycleBytes = sources.reduce((sum, source) => sum + Number(source.lastCycle?.bytesRead || 0), 0);
  const cycleMs = sources.reduce((sum, source) => sum + Number(source.lastCycle?.cycleMs || 0), 0);
  const cycleBytesPerSecond = cycleMs > 0 ? Math.round((cycleBytes * 1000) / cycleMs) : 0;
  const bytesPerSecond = recoveryProgress ? drainRateBps : cycleBytesPerSecond;
  const reindexSummary = _tableExists(db, 'conversation_reindex_debt')
    ? db.prepare(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN phase='parked' THEN 1 ELSE 0 END) AS parked
        FROM conversation_reindex_debt`).get()
    : null;
  const integrityAudit = require('./conversation-integrity-audit')
    .readConversationIntegrityAuditSummary(db, { coreDb: options.coreDb });
  return {
    generatedAt: Date.now(),
    sources,
    aggregate: {
      sourceCount: sources.length,
      totalLagBytes,
      foregroundLagBytes,
      backfillLagBytes,
      bytesPerSecond,
      etaSeconds: totalLagBytes > 0 && bytesPerSecond > 0 ? Math.ceil(totalLagBytes / bytesPerSecond) : null,
      lowProgressSources: sources.filter((source) => source.lastCycle?.lowProgress).length,
      resetCount: sources.reduce((sum, source) => sum + Number(source.lastCycle?.resetCount || 0), 0),
      reindexDebtSources: sources.filter((source) => !!source.reindexDebt).length,
      reindexDebtDirtySessions: sources.filter((source) => !!source.reindexDebt?.dirty).length,
      reindexDebtTotal: Number(reindexSummary?.total || 0),
      reindexParkedSources: Number(reindexSummary?.parked || 0),
      backfillGapSources: sources.filter((source) => !!source.backfillGap).length,
      // Liveness totals: a stalled drain is a reported state, not a silent one. A range
      // whose source is gone (`missing`) is excluded — it can never drain, so it must not
      // hold the job in "catching up" forever.
      backfillStalled,
      backfillOldestPendingCreatedAt,
      backfillPendingRanges,
      integrityAudit,
    },
  };
}

module.exports = { readConversationImportDiagnostics, readConversationRecoveryState };
