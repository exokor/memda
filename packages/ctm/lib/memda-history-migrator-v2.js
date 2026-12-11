'use strict';

const fs = require('node:fs');
const transcriptSource = require('./transcript-source');

const {
  ensureConversationStoreV2,
  getConversationCursorV2,
} = require('./conversation-store-v2');
const { messagesToDurableItems } = require('./conversation-provider-adapters'); const { expandMemdaFoldMessagesForDurable } = require('./memda-jsonl-reasoning-fold'); const { rederiveTurnOwnership } = require('./migrations/v25-conversation-provenance');
const {
  createMemdaDeltaCheckpoint,
  readMemdaIncrementalDelta,
} = require('./memda-incremental-import');
const { foldMemdaIncrementalDelta } = require('./memda-ctm-history');
const {
  acquireMemdaHistoryMigrationLease,
  activateMemdaHistoryImportGeneration,
  beginMemdaHistoryImportGeneration,
  commitMemdaHistoryActiveAppend,
  commitMemdaHistoryTailWindowV2,
  ensureMemdaHistoryCutoverV2,
  failMemdaHistoryImportGeneration,
  getMemdaHistoryCutoverV2,
  sourceSwitchAllowed,
  stageMemdaHistoryImportBatch,
  verifyMemdaHistoryImportGeneration,
  MemdaHistoryCutoverError,
} = require('./memda-history-cutover-v2');
const {
  checkAndRepairMemdaHistoryCutoverSourceAuthority,
  repairMemdaHistoryCutoverSourceAuthority,
} = require('./memda-history-cutover-repair');
const {
  MIGRATION_DISPOSITIONS,
  migrationResultContractErrorCode,
  resolveMigrationDisposition,
} = require('./memda-history-migration-result');
const { intFlag } = require('./env-flags');
const {
  fingerprintMemdaHistorySourceV2,
  checkMemdaHistorySourcePrefixStabilityV2,
} = require('./memda-history-source-fingerprint');
const { inspectMemdaTranscriptFile } = require('./memda-transcript');

const DEFAULT_CHUNK_BYTES = 2 * 1024 * 1024;
// Tail window size for the session-open import lane (default 4 MiB;
// `CTM_IMPORT_TAIL_BYTES=0` disables it; the `tailBytes` option overrides).
const DEFAULT_TAIL_BYTES = 4 * 1024 * 1024;
function _tailWindowBytes() {
  return Math.max(0, intFlag('CTM_IMPORT_TAIL_BYTES', DEFAULT_TAIL_BYTES));
}
// A deterministic livelock (same window, same failure) must stop retrying on a
// timer. attempt_count is only reset by a new generation, and a failed stage never moves
// import_byte_offset, so it counts consecutive failures at the current offset.
const MEMDA_IMPORT_LIVENESS_ENABLED = process.env.CTM_MEMDA_IMPORT_LIVENESS !== '0';
const LIVELOCK_FAILURE_THRESHOLD = 5;
const LIVELOCK_STUCK_ERROR_CODE = 'checkpoint_too_large_stuck';
const IMPORT_STUCK_ERROR_CODE = 'import_step_stuck';
const OWNERSHIP_ERROR_CODES = new Set([
  'migration_lease_conflict', 'import_generation_conflict', 'cutover_state_conflict', 'import_cursor_regression',
  'source_conflict', 'active_source_conflict', 'active_cursor_conflict', 'cutover_missing',
]);
function _logStageFailure(sessionId, errorCode, offset, generation, error, retryAtMs) {
  console.error(`[memda-history-migrator-v2] session ${sessionId}: stage failed (${errorCode}) at byte offset `
    + `${offset} (generation ${generation}) — ${String(error?.message || error).slice(0, 160)}; retry at ${retryAtMs}`);
}
function _retryBackoffMs(nowMs, attemptCount) {
  return nowMs + Math.min(5 * 60_000, 5000 * (2 ** Math.min(6, Math.max(0, Number(attemptCount || 1) - 1))));
}
// Rethrow (ownership race) | existing checkpoint_too_large path | record on the row.
function _classifyStageError(error) {
  const code = String(error?.code || '');
  if (error instanceof MemdaHistoryCutoverError) {
    if (code === 'checkpoint_too_large') return { kind: 'checkpoint_too_large' };
    if (OWNERSHIP_ERROR_CODES.has(code)) return { kind: 'rethrow' };
  }
  return { kind: 'record', errorCode: String(error?.code || 'stage_rejected').slice(0, 128) };
}
// See lib/memda-history-restage-storm.js for the tracker and why it exists.
const {
  RESTAGE_STORM_MAX,
  RESTAGE_STORM_WINDOW_MS,
  RESTAGE_STORM_RETRY_DELAY_MS,
  RESTAGE_STORM_ERROR_CODE,
  observeRestageStorm: _observeRestageStorm,
  clearRestageStorm: _clearRestageStorm,
} = require('./memda-history-restage-storm');

function _required(value, name) {
  const clean = String(value || '').trim();
  if (!clean) throw new TypeError(`${name} is required`);
  return clean;
}

function _checkpointForOffset(value, offset, rebuildProjection) {
  if (value && typeof value === 'object' && Number(value.version) === 1) return value;
  return createMemdaDeltaCheckpoint({
    consumedBytes: Math.max(0, Number(offset) || 0),
    rebuildProjection: rebuildProjection === true,
  });
}

function _defaultMapMessages(messages, context) {
  return messagesToDurableItems(expandMemdaFoldMessagesForDurable(messages), {
    canonicalSessionId: context.sessionId,
    sessionId: context.sessionId,
    provider: 'memda',
    memberId: 'ctm-jsonl',
    locator: context.filePath,
  });
}

function _result(state, extra = {}) {
  const result = {
    state: state.state,
    sessionId: state.sessionId,
    generation: state.importGeneration,
    byteOffset: state.state === 'active' ? state.verifiedSourceSize : state.importByteOffset,
    sourceSize: state.state === 'active' ? state.verifiedSourceSize : state.importSourceSize,
    errorCode: state.lastErrorCode || '',
    // Step-log honesty — surface which file this generation is importing from.
    sourcePath: state.sourcePath || '',
    ...extra,
  };
  const contractErrorCode = migrationResultContractErrorCode(result);
  return {
    ...result,
    errorCode: result.errorCode || contractErrorCode,
    disposition: resolveMigrationDisposition(result),
  };
}

// Executes at most one bounded parse chunk and, when that chunk reaches a stable EOF, one
// verification/activation transaction. The caller owns scheduling and pressure admission.
async function migrateMemdaHistorySessionV2(options = {}) {
  const db = options.db;
  if (!db) throw new TypeError('db is required');
  const sessionId = _required(options.sessionId, 'sessionId');
  const sourceId = _required(options.sourceId || `memda:${sessionId}`, 'sourceId');
  const filePath = _required(options.filePath, 'filePath');
  const owner = _required(options.owner, 'owner');
  const parserVersion = Math.max(0, Number(options.parserVersion) || 0);
  const maxBytes = Math.max(1, Math.min(DEFAULT_CHUNK_BYTES, Number(options.maxBytes) || DEFAULT_CHUNK_BYTES));
  const nowMs = Math.max(0, Number(options.nowMs ?? Date.now()) || 0);
  const readDelta = options.readDelta || readMemdaIncrementalDelta;
  const mapMessages = options.mapMessages || _defaultMapMessages;
  const beforeVerify = typeof options.beforeVerify === 'function' ? options.beforeVerify : null;

  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  let priorCutover = getMemdaHistoryCutoverV2(db, sessionId);
  // A row recording which file it imports must never SILENTLY swap files for the same
  // sessionId/sourceId -- but a session can wedge with the
  // ledger frozen on a session_meta-only stub while the real transcript keeps growing
  // under a different root, which proves an unconditional throw here is wrong: it refuses forever, even
  // when the observed file is a strictly BETTER authority. Only a genuinely LESSER file (fewer
  // user rows / smaller bytes than what's already verified) is still refused.
  if (priorCutover?.sourceId === sourceId && priorCutover.sourcePath) {
    let realFilePath = null;
    try { realFilePath = await fs.promises.realpath(filePath); } catch { realFilePath = null; /* expected: an unrealpathable filePath cannot be compared, not a mismatch */ }
    if (realFilePath && realFilePath !== priorCutover.sourcePath) {
      const candidate = inspectMemdaTranscriptFile(realFilePath);
      // import_checkpoint_json as a JSON string (matching a real db row) so sourceSwitchAllowed compares verified PROMPT count, not every projected row.
      const ledgerRowLike = {
        source_path: priorCutover.sourcePath, verified_visible_count: priorCutover.verifiedVisibleCount,
        verified_source_size: priorCutover.verifiedSourceSize,
        import_checkpoint_json: JSON.stringify(priorCutover.importCheckpoint || {}),
      };
      const switchCheck = candidate ? sourceSwitchAllowed(ledgerRowLike, candidate) : { ok: false, reason: 'authority_unreadable' };
      if (!switchCheck.ok) {
        // This refusal was never recorded anywhere before -- record it here so it is logged.
        if (typeof options.recordDiagnostic === 'function') { options.recordDiagnostic(sessionId, 'memda-history-source-switch-refused', { from: priorCutover.sourcePath, to: realFilePath, reason: switchCheck.reason, fromRows: switchCheck.fromRows, toRows: switchCheck.toRows }); }
        throw new MemdaHistoryCutoverError(
          'source_path_mismatch',
          `Memda import source path changed for session ${sessionId}: expected `
          + `${priorCutover.sourcePath}, observed ${realFilePath} (refused: ${switchCheck.reason})`,
        );
      }
      const repairResult = repairMemdaHistoryCutoverSourceAuthority(db, {
        sessionId, sourceId, authorityPath: realFilePath, nowMs,
      });
      console.error(
        `[memda-history-cutover-repair] session ${sessionId.slice(0, 8)} repointed `
        + `${priorCutover.sourcePath} -> ${realFilePath} (rows `
        + `${ledgerRowLike.verified_visible_count}->${candidate.userRows})`,
      );
      if (typeof options.recordDiagnostic === 'function') {
        options.recordDiagnostic(sessionId, 'memda-history-cutover-repointed', {
          from: priorCutover.sourcePath,
          to: realFilePath,
          fromRows: ledgerRowLike.verified_visible_count,
          toRows: candidate.userRows,
        });
      }
      if (repairResult.repaired) priorCutover = getMemdaHistoryCutoverV2(db, sessionId);
    }
  }
  let observed = null;
  // One-shot repair — see lib/memda-history-cutover-repair.js for the mismatch test.
  priorCutover = await checkAndRepairMemdaHistoryCutoverSourceAuthority(db, {
    sessionId, sourceId, filePath, priorCutover, nowMs,
    checkPrefixStability: checkMemdaHistorySourcePrefixStabilityV2,
    realpath: fs.promises.realpath,
  });
  let rearmedFromSourceChange = false;
  const rearmedFromParserChange = !!priorCutover
    && priorCutover.importParserVersion !== parserVersion;
  // A parser_version bump re-arms a halted/backed-off session immediately; falling
  // through lets beginMemdaHistoryImportGeneration start a fresh generation from byte 0.
  if (priorCutover?.sourceId === sourceId
      && priorCutover.state === 'failed'
      && priorCutover.nextRetryAtMs > nowMs
      && priorCutover.importParserVersion === parserVersion) {
    if (priorCutover.lastErrorCode === LIVELOCK_STUCK_ERROR_CODE
        || priorCutover.lastErrorCode === IMPORT_STUCK_ERROR_CODE) {
      observed = await fingerprintMemdaHistorySourceV2(filePath);
      // A raw size compare treated any append as "changed" and re-armed the failed
      // generation. Prefix stability correctly treats growth alone as unchanged.
      const prefixStability = await checkMemdaHistorySourcePrefixStabilityV2(filePath, {
        size: priorCutover.importSourceSize,
        fingerprint: priorCutover.importSourceFingerprint,
      });
      const sourceUnchanged = prefixStability.stable;
      if (sourceUnchanged) {
        return _result(priorCutover, {
          action: 'wait_for_source_change',
          hasMore: true,
          retryAtMs: null,
          disposition: MIGRATION_DISPOSITIONS.waitForSourceChange,
          sourceFingerprint: priorCutover.importSourceFingerprint,
          parserVersion: priorCutover.importParserVersion,
        });
      }
      rearmedFromSourceChange = true;
    } else {
      return _result(priorCutover, {
        action: 'retry_backoff',
        hasMore: true,
        retryAtMs: priorCutover.nextRetryAtMs,
        disposition: MIGRATION_DISPOSITIONS.retryAt,
      });
    }
  }
  observed ||= await fingerprintMemdaHistorySourceV2(filePath);
  let state = acquireMemdaHistoryMigrationLease(db, {
    sessionId,
    sourceId,
    owner,
    nowMs,
    ttlMs: Math.max(30_000, Number(options.leaseTtlMs) || 30_000),
  });

  const activeCursor = getConversationCursorV2(db, { sourceId, provider: 'memda' });
  const activeCompatible = state.state === 'active'
    && state.verifiedSourceFingerprint === observed.fingerprint
    && state.verifiedParserVersion === parserVersion
    && activeCursor
    && activeCursor.sourceFingerprint === observed.fingerprint
    && activeCursor.parserVersion === parserVersion
    && activeCursor.byteOffset <= observed.size
    && activeCursor.sourceSize <= observed.size;

  if (activeCompatible) {
    const checkpoint = _checkpointForOffset(
      state.importCheckpoint,
      activeCursor.byteOffset,
      false,
    );
    const delta = await readDelta({
      filePath: observed.path, checkpoint, maxBytes, capturedSize: observed.size,
    });
    if (delta.status === 'delta') {
      const stability = await checkMemdaHistorySourcePrefixStabilityV2(observed.path, observed);
      if (!stability.stable) {
        return _result(state, { action: 'source_changed', hasMore: true });
      }
      const after = { size: stability.size };
      const nextOffset = Math.max(0, Number(delta.checkpoint?.consumedBytes || 0));
      if (Math.max(0, Number(delta.bytesRead || 0)) === 0
          && nextOffset === Number(activeCursor.byteOffset)) {
        return _result(state, { action: 'noop', hasMore: false, bytesRead: 0 });
      }
      const items = mapMessages(delta.messages || [], { sessionId, filePath: observed.path });
      const removals = mapMessages(delta.removedMessages || [], {
        sessionId,
        filePath: observed.path,
      }).map((item) => ({ sessionId: item.sessionId, stableKey: item.stableKey }));
      let committed;
      try {
        committed = commitMemdaHistoryActiveAppend(db, {
          sessionId,
          sourceId,
          owner,
          sourceFingerprint: observed.fingerprint,
          sourceSize: after.size,
          byteOffset: nextOffset,
          parserVersion,
          checkpoint: delta.checkpoint,
          items,
          removals,
          nowMs,
        });
      } catch (error) {
        const verdict = _classifyStageError(error);
        if (verdict.kind === 'rethrow') throw error;
        const errorCode = verdict.errorCode || String(error?.code || 'stage_rejected').slice(0, 128);
        // An active row is not migrating|verifying, so failMemdaHistoryImportGeneration would refuse
        // it: leave the row unchanged, advisory retry only (accepted limit).
        const retryAtMs = _retryBackoffMs(nowMs, state.attemptCount);
        _logStageFailure(sessionId, errorCode, activeCursor.byteOffset, state.importGeneration, error, retryAtMs);
        return _result(state, { action: 'retry_scheduled', hasMore: true, retryAtMs, errorCode });
      }
      {
        const hasMore = Number(delta.checkpoint?.consumedBytes || 0) < after.size;
        return _result(committed.cutover, {
          action: Number(committed.contentChanges || 0) > 0
              || Number(committed.placementChanges || 0) > 0
            ? 'append' : 'noop',
          hasMore,
          bytesRead: Math.max(0, Number(delta.bytesRead || 0)),
          replacedRemovals: Math.max(0, Number(committed.replacedRemovals || 0)),
          disposition: hasMore ? MIGRATION_DISPOSITIONS.continueNow : MIGRATION_DISPOSITIONS.complete,
        });
      }
    }
  }

  const resumeImportCheckpoint = state.state === 'migrating'
    && state.importSourceFingerprint === observed.fingerprint
    && Number(state.importParserVersion) === parserVersion
    && Number(state.importByteOffset) <= observed.size;
  state = beginMemdaHistoryImportGeneration(db, {
    sessionId,
    sourceId,
    sourceFingerprint: observed.fingerprint,
    sourceSize: observed.size,
    sourcePath: observed.path,
    parserVersion,
    checkpoint: resumeImportCheckpoint ? state.importCheckpoint
      : createMemdaDeltaCheckpoint({ rebuildProjection: true }),
    owner,
    nowMs,
    resetAttemptCount: rearmedFromSourceChange || rearmedFromParserChange,
  });
  // A refused switch leaves source_path/state untouched (its own backstop
  // inside beginMemdaHistoryImportGeneration) -- proceeding here would silently import the NEW
  // file's bytes against the OLD file's checkpoint/cursor. Must be a loud failure, not a silent
  // continue with stale state.
  if (state.sourceSwitchRefused) throw new MemdaHistoryCutoverError('source_path_mismatch', `Memda import source path changed for session ${sessionId}: refused (${state.sourceSwitchRefused.reason})`);
  const checkpoint = _checkpointForOffset(state.importCheckpoint, state.importByteOffset, true);
  const delta = await readDelta({
    filePath: observed.path, checkpoint, maxBytes, capturedSize: observed.size,
  });
  if (delta.status !== 'delta') {
    // A RESUMED checkpoint with a stale st_dev made the parser
    // refuse every pass and nothing was recorded. A refused resumed checkpoint can no longer
    // describe this source: discard it and arm a fresh generation from byte 0. Only a refusal of
    // a FRESH checkpoint stays a loud failure.
    if (resumeImportCheckpoint) {
      state = beginMemdaHistoryImportGeneration(db, {
        sessionId,
        sourceId,
        sourceFingerprint: observed.fingerprint,
        sourceSize: observed.size,
        sourcePath: observed.path,
        parserVersion,
        checkpoint: createMemdaDeltaCheckpoint({ rebuildProjection: true }),
        owner,
        nowMs,
        forceNewGeneration: true,
        resetAttemptCount: true,
      });
      // Same refused-switch backstop as above; the re-arm path must not swallow it.
      if (state.sourceSwitchRefused) throw new MemdaHistoryCutoverError('source_path_mismatch', `Memda import source path changed for session ${sessionId}: refused (${state.sourceSwitchRefused.reason})`);
      console.error(
        `[memda-history-migrator-v2] session ${sessionId}: parser refused resumed checkpoint `
        + `(${String(delta.resetReason || delta.status).slice(0, 64)}) — discarded it, restarting `
        + `import generation ${state.importGeneration} from byte 0.`,
      );
      return _result(state, {
        action: 'checkpoint_reset',
        hasMore: true,
        bytesRead: 0,
        resetReason: String(delta.resetReason || delta.status).slice(0, 128),
        disposition: MIGRATION_DISPOSITIONS.continueNow,
      });
    }
    throw new MemdaHistoryCutoverError(
      'parser_reset_required',
      `Memda parser requested a reset: ${String(delta.resetReason || delta.status).slice(0, 128)}`,
    );
  }
  const parseStability = await checkMemdaHistorySourcePrefixStabilityV2(observed.path, observed);
  if (!parseStability.stable) {
    return _result(state, { action: 'source_changed', hasMore: true });
  }
  const afterParse = { size: parseStability.size };
  const items = mapMessages(delta.messages || [], { sessionId, filePath: observed.path });
  const removals = mapMessages(delta.removedMessages || [], {
    sessionId,
    filePath: observed.path,
  }).map((item) => ({ sessionId: item.sessionId, stableKey: item.stableKey }));
  try {
    state = stageMemdaHistoryImportBatch(db, {
      sessionId,
      importGeneration: state.importGeneration,
      items,
      removals,
      byteOffset: Math.max(0, Number(delta.checkpoint?.consumedBytes || 0)),
      sourceSize: afterParse.size,
      sourceFingerprint: observed.fingerprint,
      sourcePath: observed.path,
      parserVersion,
      checkpoint: delta.checkpoint,
      owner,
      nowMs,
    });
  } catch (error) {
    const verdict = _classifyStageError(error);
    if (verdict.kind === 'rethrow') throw error;
    const errorCode = verdict.kind === 'record' ? verdict.errorCode : error.code;
    const stuckCode = verdict.kind === 'record' ? IMPORT_STUCK_ERROR_CODE : LIVELOCK_STUCK_ERROR_CODE;
    // attempt_count is not reset by a successful stage, so while this chunk's stage
    // has never succeeded (import_byte_offset unchanged), attemptCount + 1 (what
    // failMemdaHistoryImportGeneration is about to write) counts consecutive failures here.
    const consecutiveFailures = Math.max(0, Number(state.attemptCount || 0)) + 1;
    if (MEMDA_IMPORT_LIVENESS_ENABLED && consecutiveFailures >= LIVELOCK_FAILURE_THRESHOLD) {
      state = failMemdaHistoryImportGeneration(db, {
        sessionId,
        importGeneration: state.importGeneration,
        owner,
        errorCode: stuckCode,
        // Persist the sentinel, expose a timer-free wait disposition; only changed source
        // evidence or a parser-version bump re-arms this exact failed observation.
        retryAtMs: Number.MAX_SAFE_INTEGER,
        nowMs,
      });
      console.error(
        `[memda-history-migrator-v2] session ${sessionId}: ${errorCode} repeated `
        + `${consecutiveFailures}x at byte offset ${state.importByteOffset} (generation `
        + `${state.importGeneration}) — waiting for source change or parser-version bump.`,
      );
      return _result(state, {
        action: 'stuck',
        hasMore: true,
        retryAtMs: null,
        disposition: MIGRATION_DISPOSITIONS.waitForSourceChange,
        sourceFingerprint: state.importSourceFingerprint,
        parserVersion: state.importParserVersion,
      });
    }
    const retryAtMs = _retryBackoffMs(nowMs, state.attemptCount);
    if (verdict.kind === 'record') _logStageFailure(sessionId, errorCode, state.importByteOffset, state.importGeneration, error, retryAtMs);
    state = failMemdaHistoryImportGeneration(db, {
      sessionId,
      importGeneration: state.importGeneration,
      owner,
      errorCode,
      retryAtMs,
      nowMs,
    });
    return _result(state, {
      action: 'retry_scheduled',
      hasMore: true,
      retryAtMs,
    });
  }
  const replacedRemovals = Math.max(0, Number(state.replacedRemovals || 0));
  const atEof = state.importByteOffset === afterParse.size && delta.hasMore !== true;
  if (!atEof) {
    const restageCount = _observeRestageStorm(sessionId, state.importByteOffset, nowMs);
    if (restageCount > RESTAGE_STORM_MAX) {
      // > RESTAGE_STORM_MAX no-progress stages at the same offset — stop on a bounded
      // retry timer (root cause isn't necessarily source-shaped, so not wait-for-source-change).
      const retryAtMs = nowMs + RESTAGE_STORM_RETRY_DELAY_MS;
      state = failMemdaHistoryImportGeneration(db, {
        sessionId, importGeneration: state.importGeneration, owner,
        errorCode: RESTAGE_STORM_ERROR_CODE, retryAtMs, nowMs,
      });
      // One distinguishable, tagged log line per storm.
      console.error(`[memda-history-restage-storm] session ${sessionId}: ${restageCount} consecutive `
        + `no-progress stages at byte offset ${state.importByteOffset} within `
        + `${RESTAGE_STORM_WINDOW_MS}ms — retrying at ${retryAtMs}.`);
      _clearRestageStorm(sessionId);
      return _result(state, { action: 'retry_scheduled', hasMore: true, retryAtMs });
    }
    return _result(state, {
      action: 'stage', hasMore: true, bytesRead: Math.max(0, Number(delta.bytesRead || 0)), replacedRemovals,
    });
  }
  _clearRestageStorm(sessionId);
  if (beforeVerify) await beforeVerify();
  const beforeActivation = await fingerprintMemdaHistorySourceV2(observed.path);
  if (beforeActivation.fingerprint !== observed.fingerprint
      || beforeActivation.size !== state.importSourceSize) {
    return _result(state, { action: 'source_grew', hasMore: true });
  }
  verifyMemdaHistoryImportGeneration(db, {
    sessionId,
    importGeneration: state.importGeneration,
    sourceFingerprint: observed.fingerprint,
    sourceSize: beforeActivation.size,
    parserVersion,
    owner,
    nowMs,
  });
  state = activateMemdaHistoryImportGeneration(db, {
    sessionId,
    importGeneration: state.importGeneration,
    sourceFingerprint: observed.fingerprint,
    sourceSize: beforeActivation.size,
    parserVersion,
    owner,
    nowMs,
    crashCheckpoint: options.crashCheckpoint,
  });
  // A tail-first row can activate before its owning prompt commits and stays 'setup' forever otherwise; re-run v26's position walk, scoped to this session.
  const rederiveRun = db.transaction(() => rederiveTurnOwnership(db, 'conversation_text_items_v2', { sessionId }));
  const rederivedOwners = rederiveRun.immediate ? rederiveRun.immediate() : rederiveRun();
  console.error(`[memda-history-migrator-v2] session ${sessionId.slice(0, 8)}: rederivedOwners=${rederivedOwners} after activation`);
  return _result(state, { action: 'activate', hasMore: false, bytesRead: Math.max(0, Number(delta.bytesRead || 0)), rederivedOwners, replacedRemovals });
}

// Read the newest `tailBytes` of an append-only Memda source, discard the first
// (partial) JSONL line, and fold the rest with a FRESH checkpoint, as for byte 0 of a cold import
// (no mid-file resume mode). A turn straddling the window boundary renders approximately, as an
// unresolved open turn already does. Returns null when the backlog behind `headByteCursor` does
// not exceed one tail window.
async function readMemdaHistoryTailWindowV2(options = {}) {
  const filePath = _required(options.filePath, 'filePath');
  const capturedSize = Math.max(0, Number(options.capturedSize) || 0);
  const headByteCursor = Math.max(0, Number(options.headByteCursor) || 0);
  const tailBytes = Math.max(0, Number(
    options.tailBytes !== undefined ? options.tailBytes : _tailWindowBytes(),
  ));
  if (tailBytes <= 0) return null;
  const remainingBacklog = Math.max(0, capturedSize - headByteCursor);
  if (remainingBacklog <= tailBytes) return null;
  const rawStart = Math.max(headByteCursor, capturedSize - tailBytes);
  const raw = await transcriptSource.readTranscriptSpan(filePath, rawStart, capturedSize);
  // rawStart > headByteCursor (backlog check above): the first line is presumed partial; discard it.
  const newlineIndex = raw.indexOf(0x0a);
  const chunk = newlineIndex === -1 ? Buffer.alloc(0) : raw.subarray(newlineIndex + 1);
  const tailStartByte = newlineIndex === -1 ? capturedSize : rawStart + newlineIndex + 1;
  const folded = foldMemdaIncrementalDelta(createMemdaDeltaCheckpoint(), chunk, {
    consumedBytes: capturedSize,
    prefixGuard: '',
  });
  return {
    messages: folded.messages || [],
    tailStartByte,
    capturedSize,
  };
}

// Tail-first admission for the session-open catch-up lane. Commits the newest tail
// window of an ACTIVE source without touching the head lane's byte_cursor (see
// commitMemdaHistoryTailWindowV2). Pre-cutover sources are out of scope: they already walk the file.
async function importMemdaHistoryTailWindowV2(options = {}) {
  const db = options.db;
  if (!db) throw new TypeError('db is required');
  const sessionId = _required(options.sessionId, 'sessionId');
  const sourceId = _required(options.sourceId || `memda:${sessionId}`, 'sourceId');
  const filePath = _required(options.filePath, 'filePath');
  const owner = _required(options.owner, 'owner');
  const parserVersion = Math.max(0, Number(options.parserVersion) || 0);
  const nowMs = Math.max(0, Number(options.nowMs ?? Date.now()) || 0);
  const tailBytes = options.tailBytes !== undefined ? Math.max(0, Number(options.tailBytes) || 0) : _tailWindowBytes();
  const mapMessages = options.mapMessages || _defaultMapMessages;
  if (tailBytes <= 0) return { action: 'disabled' };

  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  const cutover = getMemdaHistoryCutoverV2(db, sessionId);
  if (!cutover || cutover.state !== 'active' || cutover.sourceId !== sourceId) {
    return { action: 'not_active' };
  }
  const activeCursor = getConversationCursorV2(db, { sourceId, provider: 'memda' });
  if (!activeCursor) return { action: 'no_cursor' };
  const observed = await fingerprintMemdaHistorySourceV2(filePath);
  if (activeCursor.sourceFingerprint !== observed.fingerprint
      || activeCursor.parserVersion !== parserVersion) {
    // The head lane owns reconciling a fingerprint/parser mismatch; a tail window would only
    // race it. Report and let the ordinary head-forward path settle first.
    return { action: 'source_changed' };
  }
  if (cutover.tailStartByte > 0 && activeCursor.byteOffset < cutover.tailStartByte) {
    // Idempotent admission: a gap is already open and the head lane has not
    // reached it yet — nothing new to do this pass.
    return { action: 'noop', reason: 'tail_window_already_open', tailStartByte: cutover.tailStartByte };
  }
  const remainingBacklog = Math.max(0, observed.size - activeCursor.byteOffset);
  if (remainingBacklog <= tailBytes) {
    return { action: 'noop', reason: 'within_one_window' };
  }
  const state = acquireMemdaHistoryMigrationLease(db, {
    sessionId,
    sourceId,
    owner,
    nowMs,
    ttlMs: Math.max(30_000, Number(options.leaseTtlMs) || 30_000),
  });
  if (state.state !== 'active') return { action: 'not_active' };

  const tailWindow = await readMemdaHistoryTailWindowV2({
    filePath: observed.path,
    capturedSize: observed.size,
    headByteCursor: activeCursor.byteOffset,
    tailBytes,
  });
  if (!tailWindow) return { action: 'noop', reason: 'within_one_window' };
  const items = mapMessages(tailWindow.messages, { sessionId, filePath: observed.path });
  const committed = commitMemdaHistoryTailWindowV2(db, {
    sessionId,
    sourceId,
    owner,
    tailStartByte: tailWindow.tailStartByte,
    items,
    nowMs,
  });
  return {
    action: committed.admitted ? 'tail-append' : 'noop',
    reason: committed.admitted ? '' : committed.reason,
    tailStartByte: tailWindow.tailStartByte,
    headByteCursor: activeCursor.byteOffset,
    capturedSize: observed.size,
    cutover: committed.cutover,
  };
}

module.exports = {
  DEFAULT_CHUNK_BYTES,
  RESTAGE_STORM_MAX,
  RESTAGE_STORM_WINDOW_MS,
  RESTAGE_STORM_RETRY_DELAY_MS,
  RESTAGE_STORM_ERROR_CODE,
  IMPORT_STUCK_ERROR_CODE,
  LIVELOCK_STUCK_ERROR_CODE,
  checkMemdaHistorySourcePrefixStabilityV2,
  fingerprintMemdaHistorySourceV2,
  importMemdaHistoryTailWindowV2,
  migrateMemdaHistorySessionV2,
  readMemdaHistoryTailWindowV2,
};
