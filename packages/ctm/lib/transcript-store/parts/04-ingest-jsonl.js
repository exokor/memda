'use strict';
const S = require('../state');
const ensureTranscript = require('./01-ensure-transcript');
const applyCodex = require('./02-apply-codex');
const sourceRow = require('./03-source-row');
const { sessionArtifactsEnabled, recordToolRowRefs } = require('../../storage/session-artifacts-store');
const { createArtifactCollector } = require('../../conversation-import/transcript-tail-parser');
const path = require('path');
const PARSER_VERSION = 3;
const IMPORT_SLICE_HARD_MAX_MS = 50;

/**
 * The legacy lane's parser state. The lane stores no tool row, so when the ledger is on the
 * parse also harvests the artifact references the dropped rows named (`onToolRow`); a null collector
 * leaves the state, and the walk, exactly as they were before the ledger existed.
 */
function _legacyParseState({ filePath, collector }) {
  return {
    codexUserDeduper: S.createCodexUserDeduper(),
    sourceFile: filePath,
    sourceKind: ensureTranscript.isSubagentTranscriptPath(filePath) ? 'subagent' : '',
    omitToolRows: true,
    ...(collector ? { onToolRow: collector.onToolRow } : {}),
  };
}

/**
 * File the artifact references the DROPPED tool rows named, on the turn of the nearest kept row
 * that precedes them — the same ownership the v2 lane applies. Runs only after the rows are durable,
 * so a batch that never happened cannot leave a ledger entry behind, and it is idempotent: the store
 * upserts per (session, artifact), so a re-ingest of the same bytes touches, never duplicates.
 */
function _recordLegacyToolRowArtifacts({ db, sessionId, messages, seedTurn, refs, cursorMoved, atMs }) {
  if (cursorMoved || !Array.isArray(refs) || !refs.length) return;
  // The turn ordinal each kept row lands on, derived with the SAME rule insertChunkTx uses (a real
  // user prompt opens the next turn), seeded from the durable max.
  let ordinal = seedTurn;
  const items = messages.map((message) => {
    if (String(message.role) === 'user') ordinal += 1;
    return {
      rowOrdinal: message.rowOrdinal,
      turnId: `legacy-turn-${ordinal}`,
      text: String(message.text || ''),
      kind: String(message.role) === 'user' ? 'user_prompt' : 'assistant_final',
    };
  });
  recordToolRowRefs(db, { sessionId, items, refs, atMs });
}



function _ingestJsonlFile(db, options = {}) {
  const importStartedAt = Date.now();
  if (!db) throw new Error('db is required');
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  if (sourceRow._conversationV2Enabled(db)) return sourceRow._ingestJsonlFileV2(db, options);
  const writeSessionRows = applyCodex.ensureSessionMessageRowsCanonicalColumns(db);

  const filePath = path.resolve(String(options.filePath || ''));
  const metrics = options.metrics && typeof options.metrics === 'object'
    ? options.metrics : S.createImportMetrics();
  const statStartedAt = Date.now();
  const stat = S.transcriptSource.statTranscriptOrThrowSync(filePath, { db });
  metrics.statMs += Math.max(0, Date.now() - statStartedAt);
  const provider = ensureTranscript.normalizeProvider(options.provider, filePath);
  // `adapterKind` is reused below (and at :2165/:2796 via commitConversationDelta)
  // as the REAL adapter to record — keep it as providerAdapterKind()'s answer.
  // `support` is this function's own lane-boundary gate (see the matching
  // comment in _ingestJsonlFileV2 above) and is intentionally computed
  // differently: only claude/codex may pass through this jsonl ingest path at
  // all, regardless of whether their OWN real adapter is separately supported.
  const adapterKind = S.providerAdapterKind(provider);
  const support = S.isLogAdapterProvider(provider)
    ? S.historySourceSupport(provider, adapterKind)
    : { supported: false, status: 'history_source_unsupported' };
  if (!support.supported) {
    // Include the requested adapterKind so the message pinpoints which
    // adapter was rejected, not just which provider.
    const error = new Error(`conversation history source is unsupported: ${provider}/${adapterKind}`);
    error.code = 'CTM_HISTORY_SOURCE_UNSUPPORTED';
    error.status = support.status;
    throw error;
  }
  const agentSessionId = String(options.agentSessionId || path.basename(filePath).replace(/\.jsonl(\.bak)?$/, '')).trim();
  if (!agentSessionId) throw new Error('agentSessionId is required');
  // Canonical session keying. A resumed codex session has ONE ctm_session_id but MANY rollout
  // ids (one per resume); keying transcript rows by the rollout's own id would split that
  // session's Conv tab into orphaned buckets. Prefer the owning ctm_session_id from
  // agent_sessions; fall back to the caller hint / self-link ONLY when no owner row exists yet
  // (the first-import race). This legacy body heals transcript_files/transcript_events only
  // (healSelfLinkedTranscriptRows) and is reached only when the v2 schema is absent; the v2
  // path adopts a self-link partition by replay (adoptSelfLinkedConversationPartition in
  // _ingestJsonlFileV2).
  const ownerCtmSessionId = sourceRow.resolveOwningCtmSessionId(db, agentSessionId, options.coreDb);
  const ctmSessionId = ownerCtmSessionId || String(options.ctmSessionId || agentSessionId).trim();
  if (ownerCtmSessionId && ownerCtmSessionId !== agentSessionId) {
    sourceRow.healSelfLinkedTranscriptRows(db, agentSessionId, ownerCtmSessionId);
  }
  const sourceId = `${provider}:${agentSessionId}`;
  const byteRange = options.byteRange && typeof options.byteRange === 'object'
    ? options.byteRange : null;
  let source = S.enrollConversationSource(db, {
    sourceId,
    provider,
    adapterKind,
    canonicalSessionId: ctmSessionId,
    logicalSessionKey: agentSessionId,
    lineageGroup: `${provider}:${agentSessionId}`,
    generation: 1,
    parserVersion: PARSER_VERSION,
  });

  const memberId = path.basename(filePath);
  const memberRole = filePath.endsWith('.bak') ? 'archive' : 'active';
  let existing = db.prepare('SELECT * FROM transcript_files WHERE jsonl_path = ?').get(filePath);
  if (!existing) {
    // Same physical file reached via a new path? Resume its cursor instead of
    // cold re-reading the whole rollout. See rekeyTranscriptCursorToNewPath.
    const rekeyed = sourceRow.rekeyTranscriptCursorToNewPath(db, { agentSessionId, stat, newPath: filePath });
    if (rekeyed) existing = rekeyed;
  }
  const enrolledMembers = S.listConversationSourceMembers(db, sourceId);
  const enrolledMember = enrolledMembers.find((member) => member.memberId === memberId) || null;
  const fingerprintResolution = S.resolveMemberFingerprint({
    filePath,
    stat,
    cursorRow: existing,
    member: enrolledMember,
    parserVersion: PARSER_VERSION,
    metrics,
  });
  const memberFingerprint = fingerprintResolution.fingerprint;
  let resumedMember = null;
  if (!existing && provider === 'claude') {
    resumedMember = enrolledMembers.find((member) => (
      member.fingerprint === memberFingerprint
      && Number(member.byteCursor || 0) <= Number(stat.size || 0)
    )) || null;
  }
  const cursorSeed = existing || (resumedMember ? {
    dev: String(stat.dev ?? ''), ino: String(stat.ino ?? ''),
    offset: Number(resumedMember.byteCursor || 0), partial_line: resumedMember.partialLine || '',
    parser_version: PARSER_VERSION,
  } : null);
  let persistedIngestChunk = Math.max(0, Number(existing?.ingest_chunk_size || 0));
  let cursor = S.resolveStartCursor(cursorSeed, stat, PARSER_VERSION, { filePath, metrics, deadline: options.deadline });
  if (cursor.deferred) return { status: 'deferred', deferred: true, deferredReason: cursor.deferredReason, resetReason: cursor.resetReason, offset: Number(cursorSeed?.offset || 0), fileSize: Number(stat.size || 0), ctmSessionId, agentSessionId, metrics: { cursorGuardDeferred: 1 } };
  if (provider === 'claude') {
    const priorGeneration = source.generation;
    source = S.reconcileConversationLogMember(db, sourceId, {
      memberId, role: memberRole, fingerprint: memberFingerprint,
    }) || source;
    if (source.generation !== priorGeneration) {
      cursor = {
        offset: 0,
        partialLine: '',
        trimLeadingPartial: false,
        resetReason: 'source-generation-reset-full',
      };
    }
  }
  const existingOffset = Number(existing?.offset || 0); const parserUpgrade = !!(existing && Number(existing.parser_version || 0) !== PARSER_VERSION && S.sameFileIdentity(existing, stat));
  if (parserUpgrade && existingOffset > 0) {
    const rowHwm = sourceRow.sourceRowHighWaterForFile(db, { ctmSessionId, agentSessionId, filePath });
    if (rowHwm.count > 0 && rowHwm.maxByteEnd > 0 && rowHwm.maxByteEnd < existingOffset && rowHwm.maxByteEnd <= Number(stat.size || 0)) {
      cursor = {
        offset: rowHwm.maxByteEnd,
        partialLine: '',
        trimLeadingPartial: false,
        resetReason: 'parser-upgrade-source-row-hwm',
      };
    }
  }
  const resetCursorOffset = Number(cursorSeed?.offset || 0);
  if (!byteRange && cursor.resetReason && cursor.resetReason !== 'cold-full') {
    sourceRow._recordCursorReset(db, {
      sourceId, ctmSessionId, filePath, oldOffset: resetCursorOffset,
      fileSize: stat.size, reason: cursor.resetReason,
    });
  }
  if (byteRange) {
    cursor = {
      offset: Math.max(0, Number(byteRange.next_offset ?? byteRange.nextOffset ?? byteRange.start_offset ?? 0)),
      partialLine: String(byteRange.partial_line || ''),
      // The foreground gap starts at a durable parser cursor. An empty partial_line
      // therefore means the offset is already a record boundary, not a mid-line seek.
      trimLeadingPartial: false,
      resetReason: '',
    };
  } else {
    cursor = S.planTailFirstRecovery(sourceRow.tailFirstRecoveryOptions(cursor, stat.size, options));
    if (cursor.backfillRange) {
      const alignedOffset = S.alignToNextRecordBoundary(filePath, cursor.offset, stat.size, metrics);
      cursor.offset = alignedOffset;
      cursor.trimLeadingPartial = false;
      cursor.backfillRange.endOffset = alignedOffset;
      sourceRow._recordByteBackfillRange(db, {
        filePath, sourceId, ctmSessionId, agentSessionId, provider,
        ...cursor.backfillRange, resetReason: cursor.resetReason,
      });
    }
  }
  const readCeiling = byteRange
    ? Math.min(Number(stat.size || 0), Math.max(cursor.offset, Number(byteRange.end_offset ?? byteRange.endOffset ?? stat.size)))
    : Number(stat.size || 0);
  const preParsed = options.preParsed || null;
  if (preParsed) {
    // CAS: the delta was parsed (off this thread) from a specific durable cursor. Any drift —
    // a concurrent ingest advanced it, an identity reset re-based it, the rekey repair moved
    // it — makes the delta stale: refuse WITHOUT writes and let the caller fall back to the
    // reconciler path (which re-parses from the current cursor).
    if (Number(preParsed.fromOffset || 0) !== Number(cursor.offset || 0)
        || String(preParsed.fromPartialLine || '') !== String(cursor.partialLine || '')) {
      return {
        inserted: 0, sessionRowsInserted: 0, parsed: 0, bytesRead: 0,
        offset: cursor.offset, partialLine: cursor.partialLine || '',
        refused: 'cursor-moved',
      };
    }
    if (Number(stat.size || 0) < Number(preParsed.fileSize || 0)) {
      // Rotated/compacted between parse and apply — the parsed byte ranges no longer describe
      // this file. Refuse; the reconciler's shrink handling owns this case.
      return {
        inserted: 0, sessionRowsInserted: 0, parsed: 0, bytesRead: 0,
        offset: cursor.offset, partialLine: cursor.partialLine || '',
        refused: 'file-shrank',
      };
    }
  }
  const selectDurableFileCursor = db.prepare(`
    SELECT dev, ino, size, mtime_ms, offset, partial_line, parser_version, cursor_guard
      FROM transcript_files
     WHERE jsonl_path = ?
  `);
  const selectBackfillCursor = byteRange ? db.prepare(`
    SELECT next_offset AS offset, partial_line, end_offset
      FROM transcript_byte_backfill_ranges WHERE jsonl_path=?
  `) : null;
  const upsertFile = db.prepare(`
    INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, mtime_ms, offset, partial_line, parser_version, ingest_chunk_size, cursor_guard, status, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', '', datetime('now'))
    ON CONFLICT(jsonl_path) DO UPDATE SET
      agent_session_id=excluded.agent_session_id,
      ctm_session_id=excluded.ctm_session_id,
      provider=excluded.provider,
      dev=excluded.dev,
      ino=excluded.ino,
      size=excluded.size,
      mtime_ms=excluded.mtime_ms,
      offset=excluded.offset,
      partial_line=excluded.partial_line,
      parser_version=excluded.parser_version,
      ingest_chunk_size=CASE WHEN excluded.ingest_chunk_size > 0 THEN excluded.ingest_chunk_size ELSE transcript_files.ingest_chunk_size END,
      cursor_guard=excluded.cursor_guard,
      status='ok',
      last_error='',
      updated_at=datetime('now')
  `);
  const cursorSnapshot = (row) => row ? {
    dev: String(row.dev ?? ''),
    ino: String(row.ino ?? ''),
    size: Number(row.size || 0),
    mtimeMs: Number(row.mtime_ms || 0),
    offset: Number(row.offset || 0),
    partialLine: String(row.partial_line || ''),
    parserVersion: Number(row.parser_version || 0),
    cursorGuard: String(row.cursor_guard || ''),
  } : null;
  const nextCursorSnapshot = (offset, partialLine, knownGuard) => ({
    dev: String(stat.dev ?? ''),
    ino: String(stat.ino ?? ''),
    size: Number(stat.size || 0),
    mtimeMs: Number(stat.mtimeMs || 0),
    offset: Math.max(0, Number(offset || 0)),
    partialLine: String(partialLine || ''),
    parserVersion: PARSER_VERSION,
    cursorGuard: knownGuard == null
      ? S.cursorFullGuard(filePath, Math.max(0, Number(offset || 0)), metrics, { deadline: options.deadline })
      : String(knownGuard),
  });
  let expectedDurableCursor = byteRange
    ? {
        offset: Number(byteRange.next_offset ?? byteRange.nextOffset ?? byteRange.start_offset ?? 0),
        partialLine: String(byteRange.partial_line || ''),
        endOffset: Number(byteRange.end_offset ?? byteRange.endOffset ?? readCeiling),
      }
    : cursorSnapshot(existing);
  const cursorMovedError = () => {
    const error = new Error('Transcript cursor moved before commit');
    error.code = 'CTM_TRANSCRIPT_CURSOR_MOVED';
    return error;
  };
  const cursorMatches = (actual, expected) => {
    if (!actual || !expected) return !actual && !expected;
    if (byteRange) {
      return Number(actual.offset || 0) === Number(expected.offset || 0)
        && String(actual.partial_line || '') === String(expected.partialLine || '')
        && Number(actual.end_offset || 0) === Number(expected.endOffset || 0);
    }
    const current = cursorSnapshot(actual);
    return current.dev === expected.dev
      && current.ino === expected.ino
      && current.size === expected.size
      && current.mtimeMs === expected.mtimeMs
      && current.offset === expected.offset
      && current.partialLine === expected.partialLine
      && current.parserVersion === expected.parserVersion
      && current.cursorGuard === expected.cursorGuard;
  };
  const assertDurableCursor = () => {
    const current = byteRange
      ? selectBackfillCursor.get(filePath)
      : selectDurableFileCursor.get(filePath);
    if (!cursorMatches(current, expectedDurableCursor)) throw cursorMovedError();
  };
  const observedSourceHwm = (offset, partialLine = '') => {
    const members = {};
    for (const member of S.listConversationSourceMembers(db, sourceId)) {
      let committed = {};
      try { committed = JSON.parse(member.committedHwm || '{}'); } catch {}
      members[member.memberId] = {
        bytes: Number(committed.bytes ?? member.byteCursor ?? 0),
        size: Number(member.observedSize || 0),
        partial: !!member.partialLine,
        generation: Number(member.generation || 0),
      };
    }
    members[memberId] = {
      bytes: Math.max(0, Number(offset || 0)),
      size: Number(stat.size || 0),
      partial: !!partialLine,
      generation: Number((S.getConversationSource(db, sourceId) || source).generation || 1),
    };
    return { members };
  };
  const sourceProgressNeeded = (offset, partialLine = '') => {
    const member = S.listConversationSourceMembers(db, sourceId).find((item) => item.memberId === memberId);
    return !member
      || member.locator !== filePath
      || member.role !== memberRole
      || member.fingerprint !== memberFingerprint
      || Number(member.generation || 0) !== Number((S.getConversationSource(db, sourceId) || source).generation || 1)
      || Number(member.byteCursor || 0) !== Math.max(0, Number(offset || 0))
      || String(member.partialLine || '') !== String(partialLine || '')
      || Number(member.observedSize || 0) !== Number(stat.size || 0);
  };
  const commitSourceProgress = (offset, partialLine = '') => {
    if (!sourceProgressNeeded(offset, partialLine)) return null;
    const currentSource = S.getConversationSource(db, sourceId) || source;
    return S.commitConversationDelta(db, {
      sourceId,
      provider,
      adapterKind,
      canonicalSessionId: ctmSessionId,
      logicalSessionKey: agentSessionId,
      lineageGroup: `${provider}:${agentSessionId}`,
      baseSourceVersion: currentSource.sourceVersion,
      generation: currentSource.generation,
      contentGeneration: currentSource.contentGeneration,
      parserVersion: PARSER_VERSION,
      observedHwm: observedSourceHwm(offset, partialLine),
      continuation: partialLine || Number(offset || 0) < Number(stat.size || 0)
        ? { memberId, byteOffset: Number(offset || 0), partial: !!partialLine }
        : undefined,
      continuationPending: !!partialLine || Number(offset || 0) < Number(stat.size || 0),
      snapshotComplete: false,
      mutations: [],
      memberProgress: [{
        memberId, locator: filePath, role: memberRole,
        generation: currentSource.generation, fingerprint: memberFingerprint,
        byteCursor: Number(offset || 0), partialLine,
        observedSize: Number(stat.size || 0), observedMtimeMs: Number(stat.mtimeMs || 0),
        committedHwm: { bytes: Number(offset || 0) },
      }],
      reason: 'append-log-progress',
    });
  };
  const writeFileCursor = (offset, partialLine, cursorGuard) => {
    upsertFile.run(
      filePath,
      agentSessionId,
      ctmSessionId,
      provider,
      String(stat.dev ?? ''),
      String(stat.ino ?? ''),
      stat.size,
      stat.mtimeMs,
      offset,
      partialLine,
      PARSER_VERSION,
      persistedIngestChunk,
      String(cursorGuard || ''),
    );
  };
  const writeBackfillCursor = byteRange ? db.prepare(`
    UPDATE transcript_byte_backfill_ranges
       SET next_offset=?, partial_line=?, status='pending', last_error='', updated_at=datetime('now')
     WHERE jsonl_path=? AND next_offset=? AND end_offset=?
  `) : null;
  const commitFileCursorTx = db.transaction((next) => {
    if (byteRange) {
      const changed = writeBackfillCursor.run(
        next.offset, next.partialLine, filePath,
        expectedDurableCursor.offset, expectedDurableCursor.endOffset,
      );
      if (Number(changed.changes || 0) !== 1) throw cursorMovedError();
      return;
    }
    if (writeSessionRows) commitSourceProgress(next.offset, next.partialLine);
    writeFileCursor(next.offset, next.partialLine, next.cursorGuard);
  });
  const commitFileCursor = (offset, partialLine) => {
    const next = byteRange
      ? { offset, partialLine, endOffset: expectedDurableCursor.endOffset }
      : nextCursorSnapshot(offset, partialLine);
    // The db-owner is the only writer. Verify the CAS snapshot immediately before
    // acquiring the write lock so this read cannot lengthen the transaction hold.
    assertDurableCursor();
    if (typeof commitFileCursorTx.immediate === 'function') {
      commitFileCursorTx.immediate(next);
    } else {
      commitFileCursorTx(next);
    }
    expectedDurableCursor = next;
  };
  if (readCeiling <= cursor.offset && !cursor.partialLine) {
    try {
      commitFileCursor(cursor.offset, '');
    } catch (error) {
      if (error?.code !== 'CTM_TRANSCRIPT_CURSOR_MOVED') throw error;
      const current = byteRange ? selectBackfillCursor.get(filePath) : selectDurableFileCursor.get(filePath);
      return {
        inserted: 0, sessionRowsInserted: 0, parsed: 0, bytesRead: 0,
        offset: Number(current?.offset || 0), partialLine: String(current?.partial_line || ''),
        refused: 'cursor-moved', ctmSessionId, agentSessionId, fileSize: stat.size, metrics,
      };
    }
    return {
      inserted: 0,
      sessionRowsInserted: 0,
      parsed: 0,
      bytesRead: 0,
      offset: cursor.offset,
      partialLine: '',
      skipped: true,
      ctmSessionId,
      agentSessionId,
      fileSize: stat.size,
      metrics,
      rowCursorDelta: {
        ctmSessionId,
        agentSessionId,
        insertedRows: 0,
        insertedSemanticRows: 0,
        insertedUserRows: 0,
        insertedAssistantRows: 0,
      },
    };
  }

  let read;
  let messages;
  // The agent-name signal (title records produce no rows) from whichever parse ran.
  let agentTitleSignals = null;
  // The inline parse's artifact collector, null on the preParsed path and while the ledger is off.
  let artifactCollector = null;
  if (preParsed) {
    // Off-thread parse already produced the delta (parseTranscriptTail) — apply is writes only.
    read = {
      nextOffset: Number(preParsed.read?.nextOffset ?? cursor.offset),
      partialLine: String(preParsed.read?.partialLine || ''),
      bytesRead: Number(preParsed.read?.bytesRead || 0),
    };
    messages = Array.isArray(preParsed.messages) ? preParsed.messages : [];
    agentTitleSignals = preParsed.agentTitleSignals || null;
  } else {
    const maxBytes = Math.min(
      Math.max(0, readCeiling - cursor.offset),
      Math.max(1, Number(options.maxBytes || (readCeiling - cursor.offset)))
    );
    const readStartedAt = Date.now();
    read = S.readCompleteLines(filePath, {
      startOffset: cursor.offset,
      maxBytes,
      partialLine: cursor.partialLine,
      trimLeadingPartial: cursor.trimLeadingPartial,
    });
    metrics.readMs += Math.max(0, Date.now() - readStartedAt);

    artifactCollector = sessionArtifactsEnabled() ? createArtifactCollector() : null;
    const state = _legacyParseState({ filePath, collector: artifactCollector });
    const parseStartedAt = Date.now();
    const projected = S.projectProviderLines(read.lines, {
      provider, state, filePath, messagesFromEntry: applyCodex.messagesFromEntry, boundMessage: S.boundParsedMessage,
      seedBytes: S.seedSkipFor(db, filePath)?.seedBytes || 0,
    });
    metrics.parseMs += Math.max(0, Date.now() - parseStartedAt);
    messages = projected.messages;
    agentTitleSignals = state.agentTitleSignals || null;
    metrics.recordsParsed += projected.recordsParsed;
  }
  metrics.sourceBytesRead += Number(read.bytesRead || 0);
  metrics.fsReadCalls += Number(read.fsReadCalls || preParsed?.metrics?.fsReadCalls || 0);
  if (preParsed?.metrics) {
    metrics.recordsParsed += Number(preParsed.metrics.recordsParsed || 0);
    metrics.readMs += Number(preParsed.metrics.readMs || 0);
    metrics.parseMs += Number(preParsed.metrics.parseMs || 0);
    metrics.statMs += Number(preParsed.metrics.statMs || 0);
  }
  // Span the pass boundary for codex assistant-final twins (see the helper's contract). Runs on
  // BOTH parse paths — inline and preParsed (the off-thread parse has no db, so its per-pass map
  // can never see the previous pass's tail).
  if (provider === 'codex' && writeSessionRows && messages.length) {
    applyCodex.applyCodexSemanticIdentityAcrossPasses(db, ctmSessionId, messages);
  }

  // seq is indexed and turn_ordinal is monotonic with it. Reading the last sequence
  // row is O(1); aggregating the turn column forced a giant-session scan on every append.
  const nextSeqRow = db.prepare(`
    SELECT seq + 1 AS nextSeq, turn_ordinal AS maxTurn
      FROM transcript_events INDEXED BY idx_transcript_events_agent_seq
     WHERE agent_session_id = ?
     ORDER BY seq DESC
     LIMIT 1
  `).get(agentSessionId);
  let seq = Number(nextSeqRow?.nextSeq || 0);
  let turn = Number(nextSeqRow?.maxTurn || 0);
  let messageIndex = 0;
  if (writeSessionRows) {
    try {
      const hasReindexPlan = !!db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_reindex_plan'",
      ).get();
      const r = hasReindexPlan
        ? db.prepare(`SELECT COALESCE(MAX(candidate), -1) + 1 AS nextIndex FROM (
            SELECT MAX(message_index) AS candidate FROM session_message_rows
             WHERE ctm_session_id=? AND message_index >= 0
            UNION ALL
            SELECT MAX(target_index) AS candidate FROM conversation_reindex_plan
             WHERE ctm_session_id=? AND applied=0
          )`).get(ctmSessionId, ctmSessionId)
        : db.prepare(`SELECT COALESCE(MAX(message_index), -1) + 1 AS nextIndex
            FROM session_message_rows WHERE ctm_session_id=? AND message_index >= 0`).get(ctmSessionId);
      messageIndex = Number(r?.nextIndex || 0);
    } catch (error) {
      throw Object.assign(new Error(`session message append index read failed: ${error.message}`, { cause: error }), { code: error?.code }); // Wrap, never write a caught .message
    }
  }
  let inserted = 0;
  let sessionRowsInserted = 0;
  let sessionRowsNetInserted = 0;
  let sessionRowsReconciled = 0;
  const baseMessageIndex = messageIndex;
  let insertedSemanticRows = 0;
  let insertedUserRows = 0;
  let insertedAssistantRows = 0;
  let maxInsertedRowId = 0;
  let maxInsertedMessageIndex = -1;
  let maxInsertedUserMessageIndex = -1;
  let maxInsertedByteEnd = 0;
  let maxInsertedTimestamp = '';
  let firstInsertedUserText = '';
  let lastInsertedUserText = '';
  let firstInsertedAssistantText = '';
  const insertEvent = db.prepare(`
    INSERT OR IGNORE INTO transcript_events
      (ctm_session_id, agent_session_id, provider, jsonl_path, seq, role, timestamp, content, byte_start, byte_end, event_hash, metadata_json,
       turn_ordinal, token_count, uuid, parent_uuid, model, usage_json, content_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertEventFts = ensureTranscript.hasTranscriptEventsFts(db)
    ? db.prepare('INSERT INTO transcript_events_fts(rowid, content) VALUES (?, ?)')
    : null;
  const rowCoverageTail = writeSessionRows ? db.prepare(`
    SELECT id
      FROM transcript_events INDEXED BY idx_transcript_events_ctm_id
     WHERE ctm_session_id = ?
     ORDER BY id DESC
     LIMIT 1
  `) : null;
  const rowCoverageCursor = writeSessionRows ? db.prepare(`
    SELECT max_event_id AS maxEventId
      FROM transcript_row_backfill_cursors
     WHERE ctm_session_id = ?
  `) : null;
  const rowCoverageGap = writeSessionRows ? db.prepare(`
    SELECT 1 AS hasMissing
      FROM transcript_events e INDEXED BY idx_transcript_events_ctm_id
     WHERE e.ctm_session_id = ?
       AND e.id > ?
       AND e.id <= ?
       AND NOT (
         EXISTS (
           SELECT 1 FROM session_message_rows r
            WHERE r.ctm_session_id = e.ctm_session_id
              AND e.uuid IS NOT NULL AND e.uuid != ''
              AND r.message_uuid = e.uuid AND r.message_uuid != ''
         )
         OR
         EXISTS (
           SELECT 1 FROM session_message_rows r
            WHERE r.ctm_session_id = e.ctm_session_id
              AND e.event_hash IS NOT NULL AND e.event_hash != ''
              AND r.event_hash = e.event_hash AND r.event_hash != ''
         )
       )
     LIMIT 1
  `) : null;
  // A DELIBERATELY cheaper, session-scoped existence probe used ONLY by the new
  // in-transaction cursor advance (see insertChunkTx below) — NOT a substitute for
  // rowCoverageGap above. It answers a narrower question ("does any OTHER transcript_events row
  // for this session sit in this chunk's own small id gap") using only transcript_events
  // (no session_message_rows join), so its cost is bounded by this chunk's tiny id range, not by
  // however much backlog has accumulated since the last sampled audit. Written as a distinct
  // query (different alias/shape) so it can never be confused with, or accidentally satisfy,
  // the "no history-scaling read in a write transaction" contract that governs
  // rowCoverageGap/selectChangedCanonicalRows above (tests/transcript-store-r3.test.js).
  const rowRangeHasForeignEvent = writeSessionRows ? db.prepare(`
    SELECT 1 AS gapMarker
      FROM transcript_events
     WHERE ctm_session_id = ? AND id > ? AND id < ?
     LIMIT 1
  `) : null;

  // Insert in bounded sub-transactions so a large catch-up ingest never holds the SQLite
  // write lock for the whole file. One whole-file db.transaction() was observed holding the
  // lock for a long stretch, bloating the WAL (no checkpoint can run mid-transaction) →
  // reader/read-pool requests time out → callers fall back to the main thread (the bursty
  // freezes). Each chunk is its own transaction = its own lock acquire/release, so
  // checkpoints and readers interleave and the WAL stays bounded. INSERT OR IGNORE
  // (event_hash) keeps re-runs idempotent. Each committed chunk also advances the file cursor
  // in that SAME transaction, so row visibility, publication debt, and the durable resume point
  // cannot disagree after a crash.
  const CHUNK = Math.max(5, Math.min(5000,
    Number(options.ingestChunkSize || process.env.CTM_TRANSCRIPT_INGEST_CHUNK || 50)));
  // Time budget per ingest call. The importer is a LOW-PRIORITY background citizen: it must
  // never occupy the serial db-owner worker (and its write-lock claims) for seconds at a
  // stretch while interactive reads/writes queue behind it, starving checkpointWal + the read
  // pool. Once the budget elapses, stop at a CHUNK boundary,
  // persist the cursor at the last ingested message's absolute byteEnd, and return
  // partial:true — the next tick resumes from there. Identical safety to the supported
  // crash-between-chunks case (INSERT OR IGNORE keeps re-reads idempotent). 0 = stop after
  // the first chunk (deterministic for tests); negative/unset = the bounded default.
  const _rawBudget = Number(options.ingestBudgetMs ?? process.env.CTM_TRANSCRIPT_INGEST_BUDGET_MS);
  const budgetMs = ensureTranscript.boundedImportSliceBudget(_rawBudget);
  // Bound how long a single chunk transaction may HOLD the cross-process write lock. A fixed
  // chunk of rows can hold the lock long enough (large messages + FTS inserts) to starve
  // checkpointWal + the read pool + the db-owner worker's other ops (the degraded
  // cascade). We adapt the chunk size at runtime: halve it after a transaction overruns this
  // target, grow it back when holds are cheap — so the lock is released ~every <=MAX_HOLD_MS
  // regardless of message size, without over-fragmenting cheap rows. 0 disables adaptation.
  const MAX_HOLD_MS = Math.max(0, Number(process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS ?? 50));
  // Row-count adaptation alone can't bound a chunk's COST: giant sessions have giant messages
  // (Codex screenshots, big tool outputs), so even a small row slice can be many MB → one
  // multi-second write-lock transaction that degrades the db-owner worker.
  // Cap each chunk by estimated BYTES too (nextChunkEnd), so a few huge messages can't form a
  // monster transaction. Always commits >=1 message (a lone giant message can't be split).
  // 0 disables the byte bound (row-only legacy behavior).
  const MAX_CHUNK_BYTES = Math.max(0, Number(
    options.ingestMaxChunkBytes ?? process.env.CTM_TRANSCRIPT_INGEST_MAX_CHUNK_BYTES ?? 32 * 1024,
  ));
  // Statement-count companion to MAX_HOLD_MS. Row/byte bounds on the INPUT slice don't bound
  // the SQL cost of committing it: commitConversationDelta's dense reindex
  // (conversation-commit-kernel.js _reindexDense) can emit statements proportional to the
  // session's TOTAL existing row count, not this slice's size, whenever new rows land out of
  // sorted order relative to already-stored rows. We can't know that cost
  // before the transaction runs, so this bounds the NEXT slice instead — see the shrink/grow
  // block below. 0 disables the statement-count trigger (time-only, legacy behavior).
  const MAX_HOLD_STATEMENTS = Math.max(0, Number(
    options.ingestMaxHoldStatements ?? process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_STATEMENTS ?? 5000,
  ));
  const startedAt = Date.now();
  const assertIngestLive = () => {
    const deadline = Math.max(0, Number(options.deadline) || 0);
    if (!(deadline > 0 && Date.now() >= deadline) && !options.shouldCancel?.()) return;
    const error = new Error('Transcript ingest cancelled');
    error.code = deadline > 0 && Date.now() >= deadline
      ? 'CTM_DB_OWNER_REQUEST_EXPIRED'
      : 'CTM_DB_OWNER_REQUEST_CANCELLED';
    throw error;
  };
  const leanTransaction = process.env.CTM_INSERTCHUNK_LEAN_TX !== '0';
  const deferredFts = process.env.CTM_FTS_DEFERRED_INDEX === '1';
  const coverageProbeIntervalMs = Math.max(0, Number(
    options.rowCoverageProbeIntervalMs ?? process.env.CTM_ROW_COVERAGE_PROBE_INTERVAL_MS ?? 30_000,
  ));
  // Couple
  // transcript_row_backfill_cursors.max_event_id to byte-ingest IN THE SAME transaction that
  // writes session_message_rows, instead of relying solely on the throttled/out-of-transaction
  // "coverage audit" below (sampled at most once per coverageProbeIntervalMs, default 30s). That
  // throttled path is exactly why a byte-complete giant transcript could sit at cursor=0
  // forever: once a file has no NEW messages left to ingest, insertChunk() never runs again, so
  // the sampled audit never gets another chance to fire before the ingest call returns — the
  // cursor is stuck wherever the last (possibly zero) sample left it, while the freshness
  // oracle's pendingEvents predicate (row-cursor-registry.js:577, `maxEventId > cursorEventId`)
  // keeps reporting the source as permanently behind.
  //
  // CORRECTNESS GATE (read, not assumed): when `writeSessionRows` is true (the normal
  // post-migration schema — see ensureSessionMessageRowsCanonicalColumns above), ingestJsonlFile
  // pushes a canonicalMutations entry for EVERY prepared message in a chunk unconditionally (the
  // `if (writeSessionRows) { canonicalMutations.push(...) }` block below sits OUTSIDE the
  // `info.changes > 0` guard, so it fires even for an already-seen/INSERT-OR-IGNORE'd
  // transcript_events row), and commitConversationDelta (conversation-commit-kernel.js)
  // unconditionally inserts-or-updates a session_message_rows row for every mutation it is given
  // — it never silently drops one, and if it throws (stale ownership/version/generation) the
  // WHOLE chunk transaction aborts, so the cursor logic below never even runs. So in the schema
  // this code actually runs against, EVERY transcript_events row a chunk materializes also gets
  // a session_message_rows row in that SAME commit: there is no event kind in this insert path
  // that legitimately produces an event but no row. (Entries that carry no renderable text — see
  // messageFromEntry returning null — never become a transcript_events row in the first place,
  // so they never enter this accounting at all; they cannot skew MAX(transcript_events.id) vs
  // row coverage.)
  //
  // IMPLEMENTATION NOTE — why this does NOT simply call hydrateCommittedRows/updateCoverageAudit
  // (the existing coverage-audit helpers) unconditionally inside the transaction: those helpers
  // run a SELECT over session_message_rows (selectChangedCanonicalRows) and an unbounded
  // uuid/event_hash gap join (rowCoverageGap) whose cost scales with however much of a session's
  // backlog has accumulated since the last sample — exactly the "history-scaling read" that
  // tests/transcript-store-r3.test.js proves must NEVER run inside BEGIN IMMEDIATE, and
  // for good reason (a giant session's accumulated-since-last-sample range can be huge). Instead,
  // the in-transaction advance below (see insertChunkTx) uses ONLY: (a) data already computed in
  // this same loop — minNewEventId/maxNewEventId, the id range this SPECIFIC chunk itself just
  // inserted, bounded by chunk size, never by total backlog — and (b) one new, deliberately
  // cheap, session-scoped existence probe (rowRangeHasForeignEvent) bounded by that same small
  // per-chunk range, so it can never become a history-scaling read either. Do not advance to
  // MAX(transcript_events.id) blindly: rowRangeHasForeignEvent still refuses the cheap advance
  // (falling back to the untouched, definitive sampled audit) whenever an event this chunk did
  // not itself insert sits between the prior cursor and this chunk's new rows — e.g. a different
  // member file's write, a cold-repair pass, or (as tests/transcript-store-r3.test.js's coverage-
  // gap test proves) a row that went missing after being written but before the next sample.
  //
  // This block also respects `coverageProbeIntervalMs <= 0` (an ingest-call option, separate
  // from this env kill switch) as "suppress ALL coverage-cursor movement for this call" — the
  // same signal the legacy sampled audit already honors — so a caller that deliberately disables
  // probing to control test/repair sequencing gets that guarantee from this path too.
  //
  // Kill switch: CTM_INGEST_ADVANCES_ROW_CURSOR (default ON). Set to '0' to restore the exact
  // legacy decoupled behavior (cursor only advances via the throttled out-of-transaction sample,
  // or via the separate backfillSessionRowsFromTranscriptEvents reconciliation loop).
  const ingestAdvancesRowCursor = process.env.CTM_INGEST_ADVANCES_ROW_CURSOR !== '0';
  const selectMaxCanonicalRow = writeSessionRows
    ? db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM session_message_rows WHERE ctm_session_id=?')
    : null;
  const selectChangedCanonicalRows = writeSessionRows ? db.prepare(`
    SELECT id, message_index, role, text, timestamp, meta, message_uuid
      FROM session_message_rows WHERE ctm_session_id=? AND id>? ORDER BY id
  `) : null;
  const upsertFtsDebt = deferredFts ? db.prepare(`
    INSERT INTO fts_index_debt
      (ctm_session_id, min_event_id, max_event_id, remaining_rows, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      min_event_id=MIN(fts_index_debt.min_event_id, excluded.min_event_id),
      max_event_id=MAX(fts_index_debt.max_event_id, excluded.max_event_id),
      remaining_rows=fts_index_debt.remaining_rows + excluded.remaining_rows,
      updated_at=CURRENT_TIMESTAMP
  `) : null;

  const prepareChunk = (slice) => slice.map((message) => {
    const sourceBlockIndex = Math.max(0, Number(message.sourceBlockIndex || 0));
    const meta = { ...(message.metadata || {}), sourceBlockIndex };
    const hash = applyCodex.eventHash(agentSessionId, message);
    const rowMessage = applyCodex.canonicalRowMessage(message, filePath);
    const bounded = S.boundRecoverableMutation({
      role: message.role,
      text: message.text,
      structuredMeta: meta,
      sourcePosition: {
        locator: filePath,
        byteStart: message.byteStart || 0,
        byteEnd: message.byteEnd || 0,
      },
    }, S.MAX_INLINE_ROW_BYTES).mutation;
    return {
      message,
      sourceBlockIndex,
      meta,
      hash,
      rowMessage,
      bounded,
      rowUuid: applyCodex.stableMessageUuid({ ctmSessionId, agentSessionId, message, hash }),
      rowParentUuid: String(meta.parentUuid || message.parentUuid || ''),
    };
  });

  const buildChunkContext = (slice) => {
    const coveredThrough = Math.max(0, Number(
      rowCoverageCursor?.get(ctmSessionId)?.maxEventId || 0,
    ));
    const chunkOffset = Math.max(0, Number(slice.at(-1)?.byteEnd || 0));
    const currentSource = writeSessionRows ? (S.getConversationSource(db, sourceId) || source) : null;
    let currentObservedHwm = {};
    if (byteRange && currentSource) {
      try { currentObservedHwm = JSON.parse(currentSource.observedHwm || '{}'); } catch {}
    }
    return {
      coveredThrough,
      maxRowBefore: writeSessionRows
        ? Number(selectMaxCanonicalRow.get(ctmSessionId)?.id || 0)
        : 0,
      currentSource,
      observedHwm: writeSessionRows
        ? (byteRange ? currentObservedHwm : observedSourceHwm(chunkOffset, ''))
        : null,
      chunkOffset,
      cursorGuard: '',
    };
  };

  const shouldProbeCoverage = () => {
    if (coverageProbeIntervalMs <= 0) return false;
    const now = Date.now();
    const last = Number(S._rowCoverageProbeAt.get(ctmSessionId) || 0);
    if (now - last < coverageProbeIntervalMs) return false;
    S._rowCoverageProbeAt.set(ctmSessionId, now);
    if (S._rowCoverageProbeAt.size > 4096) S._rowCoverageProbeAt.delete(S._rowCoverageProbeAt.keys().next().value);
    return true;
  };

  const hydrateCommittedRows = (context, committed) => {
    sessionRowsInserted += Number(committed?.rowsInserted || 0) + Number(committed?.rowsUpdated || 0);
    sessionRowsNetInserted += Number(committed?.rowsInserted || 0);
    sessionRowsReconciled += Number(committed?.legacyRowsReconciled || 0);
    const changedRows = selectChangedCanonicalRows
      ? selectChangedCanonicalRows.all(ctmSessionId, context.maxRowBefore)
      : [];
    let shadowStartIndex = null;
    for (const changed of changedRows) {
      const rowMessage = {
        role: changed.role, text: changed.text, timestamp: changed.timestamp || '',
        metadata: ensureTranscript.parseMetadataJson(changed.meta),
      };
      if (shadowStartIndex == null) shadowStartIndex = Number(changed.message_index);
      if (rowMessage.role === 'user' || rowMessage.role === 'assistant') insertedSemanticRows++;
      if (rowMessage.role === 'user') {
        insertedUserRows++;
        if (!firstInsertedUserText) firstInsertedUserText = rowMessage.text || '';
        lastInsertedUserText = rowMessage.text || lastInsertedUserText;
        maxInsertedUserMessageIndex = Math.max(maxInsertedUserMessageIndex, Number(changed.message_index));
      } else if (rowMessage.role === 'assistant') {
        insertedAssistantRows++;
        if (!firstInsertedAssistantText) firstInsertedAssistantText = rowMessage.text || '';
      }
      maxInsertedRowId = Math.max(maxInsertedRowId, Number(changed.id || 0));
      maxInsertedMessageIndex = Math.max(maxInsertedMessageIndex, Number(changed.message_index || 0));
      maxInsertedTimestamp = String(rowMessage.timestamp || '') > maxInsertedTimestamp
        ? String(rowMessage.timestamp || '')
        : maxInsertedTimestamp;
    }
    if (changedRows.length) {
      messageIndex = Math.max(messageIndex, Number(changedRows.at(-1)?.message_index || -1) + 1);
    }
    maxInsertedByteEnd = Math.max(maxInsertedByteEnd, context.chunkOffset);
    return { shadowStartIndex, changedRows };
  };

  const updateCoverageAudit = (context, changedCount, sampled) => {
    // Between samples, leave the durable cursor at its last proven position. The
    // next sampled probe then validates the entire accumulated range, so a gap
    // cannot be skipped merely because it arrived during an unsampled chunk.
    if (!writeSessionRows || !sampled) return;
    const maxEventAfter = Math.max(context.coveredThrough, Number(
      rowCoverageTail.get(ctmSessionId)?.id || 0,
    ));
    if (maxEventAfter <= context.coveredThrough) return;
    const hasGap = !!rowCoverageGap.get(ctmSessionId, context.coveredThrough, maxEventAfter);
    if (!hasGap) {
      sourceRow.updateTranscriptRowBackfillCursor(
        db,
        ctmSessionId,
        maxEventAfter,
        maxEventAfter - context.coveredThrough,
        changedCount,
      );
    } else {
      sourceRow.updateTranscriptRowBackfillCursor(
        db,
        ctmSessionId,
        context.coveredThrough,
        maxEventAfter - context.coveredThrough,
        changedCount,
        'coverage_gap',
      );
    }
  };

  const insertChunkTx = db.transaction((input) => {
    const slice = input.slice;
    const prepared = input.prepared;
    const context = input.context || buildChunkContext(slice);
    assertIngestLive();
    const canonicalMutations = [];
    let nextSeq = seq;
    let nextTurn = turn;
    let firstDeferredEventId = 0;
    let lastDeferredEventId = 0;
    let deferredEventCount = 0;
    // Track the id range of transcript_events rows genuinely INSERTED (not
    // INSERT-OR-IGNORE'd) by this chunk, so the cheap in-transaction cursor advance below can
    // reason about exactly what this chunk itself materialized without any extra SELECT.
    let minNewEventId = 0;
    let maxNewEventId = 0;
    for (const item of prepared) {
      assertIngestLive();
      const { message, meta, hash, rowMessage, bounded } = item;
      // A turn = one real user prompt + the assistant answer(s)/tool calls that
      // follow it. messageFromEntry already maps tool-results and subagent prompts
      // to role 'system', so role==='user' is a genuine prompt → start a new turn.
      // Assistant/system rows inherit the current turn. (Read-side turn grouping in
      // Phase 3 keys on this; it mirrors the renderer's user-message turn boundary.)
      if (message.role === 'user') nextTurn++;
      const info = insertEvent.run(
        ctmSessionId,
        agentSessionId,
        provider,
        filePath,
        nextSeq,
        message.role,
        message.timestamp || '',
        bounded.text,
        message.byteStart || 0,
        message.byteEnd || 0,
        hash,
        JSON.stringify(bounded.structuredMeta || meta),
        nextTurn,
        applyCodex.estimateRowTokens(bounded.text),
        String(meta.uuid || ''),
        String(meta.parentUuid || ''),
        String(meta.model || ''),
        '',  // usage_json: enriched later; empty keeps the row small
        ''   // content_json: rich content hydrated on demand from byte offsets
      );
      metrics.sqlStatements += 1;
      if (info.changes > 0) {
        const newEventId = Number(info.lastInsertRowid || 0);
        if (insertEventFts && !deferredFts) {
          try {
            insertEventFts.run(info.lastInsertRowid, bounded.text);
            metrics.sqlStatements += 1;
          } catch (error) {
            S.errorSink.report('fts:event-insert', error, { sessionId: ctmSessionId });
          }
        }
        if (deferredFts) {
          const eventId = newEventId;
          if (!firstDeferredEventId) firstDeferredEventId = eventId;
          lastDeferredEventId = Math.max(lastDeferredEventId, eventId);
          deferredEventCount += 1;
        }
        if (newEventId > 0) {
          if (minNewEventId === 0) minNewEventId = newEventId;
          maxNewEventId = Math.max(maxNewEventId, newEventId);
        }
        inserted++;
        nextSeq++;
      }
      if (writeSessionRows) {
        canonicalMutations.push({
          op: 'upsert',
          sourceEventKey: `${memberId}:${message.byteStart || 0}:${message.byteEnd || 0}:${item.sourceBlockIndex}:${hash}`,
          semanticMessageKey: item.rowUuid,
          messageUuid: item.rowUuid,
          eventHash: hash,
          role: rowMessage.role,
          text: rowMessage.text,
          timestamp: rowMessage.timestamp || '',
          parentUuid: item.rowParentUuid,
          sourcePosition: {
            memberId,
            memberOrder: filePath.endsWith('.bak') ? 0 : 1,
            sequence: nextSeq - 1,
            byteStart: message.byteStart || 0,
            byteEnd: message.byteEnd || 0,
            locator: filePath,
          },
          structuredMeta: bounded.structuredMeta || rowMessage.metadata || {},
        });
      }
    }
    let committed = null;
    if (writeSessionRows && canonicalMutations.length) {
      committed = S.commitConversationDelta(db, {
        sourceId,
        provider,
        adapterKind,
        canonicalSessionId: ctmSessionId,
        logicalSessionKey: agentSessionId,
        lineageGroup: `${provider}:${agentSessionId}`,
        baseSourceVersion: context.currentSource.sourceVersion,
        generation: context.currentSource.generation,
        contentGeneration: context.currentSource.contentGeneration,
        parserVersion: PARSER_VERSION,
        observedHwm: context.observedHwm,
        continuation: !byteRange && context.chunkOffset < Number(stat.size || 0)
          ? { memberId, byteOffset: context.chunkOffset }
          : undefined,
        continuationPending: byteRange
          ? String(context.currentSource.state || '') === 'catching_up'
          : context.chunkOffset < Number(stat.size || 0),
        snapshotComplete: false,
        mutations: canonicalMutations,
        memberProgress: byteRange ? [] : [{
          memberId, locator: filePath,
          role: memberRole,
          generation: context.currentSource.generation,
          fingerprint: memberFingerprint,
          byteCursor: context.chunkOffset,
          observedSize: Number(stat.size || 0),
          observedMtimeMs: Number(stat.mtimeMs || 0),
          committedHwm: { bytes: context.chunkOffset },
        }],
        reason: byteRange ? 'byte-gap-backfill' : 'append-log-ingest',
      });
      metrics.sqlStatements += Number(committed.sqlStatements || 0);
    }
    if (firstDeferredEventId > 0) {
      upsertFtsDebt.run(ctmSessionId, firstDeferredEventId, lastDeferredEventId, deferredEventCount);
    }
    if (context.chunkOffset > 0) {
      if (byteRange) {
        const changed = writeBackfillCursor.run(
          context.chunkOffset, '', filePath,
          expectedDurableCursor.offset, expectedDurableCursor.endOffset,
        );
        if (Number(changed.changes || 0) !== 1) throw cursorMovedError();
      } else {
        writeFileCursor(context.chunkOffset, '', context.cursorGuard);
      }
    }
    let hydrated = null;
    if (!leanTransaction) {
      hydrated = hydrateCommittedRows(context, committed);
      updateCoverageAudit(context, hydrated.changedRows.length, true);
    }
    // Couple the row-backfill cursor
    // to THIS chunk's own byte-ingest, in the SAME transaction — WITHOUT reusing
    // hydrateCommittedRows/updateCoverageAudit's SELECT reads (selectChangedCanonicalRows,
    // rowCoverageGap): those are deliberately kept out of the write transaction (see
    // tests/transcript-store-r3.test.js — "history-scaling reads must never extend the
    // write-lock hold"), because their cost scales with however much of the session's backlog
    // has accumulated since the last sample, which is unbounded for a giant session. This block
    // instead advances the cursor using ONLY data already computed above in this same loop
    // (minNewEventId/maxNewEventId, canonicalMutations.length) plus ONE new, cheap,
    // session-scoped existence probe bounded by THIS chunk's own (small) id range — not the
    // whole historical backlog — so it can never become a history-scaling read either.
    if (ingestAdvancesRowCursor && coverageProbeIntervalMs > 0
        && writeSessionRows && canonicalMutations.length && maxNewEventId > context.coveredThrough) {
      // Session-scoped, index-bound probe: is there ANY transcript_events row for this session
      // in (coveredThrough, minNewEventId) that this chunk did NOT itself just insert? If so, an
      // earlier, unaccounted write (a different member file, a cold-repair pass, a manual
      // insert) may have left a gap this chunk cannot vouch for — decline the cheap advance and
      // leave it to the existing sampled audit above (which DOES reach for the definitive,
      // unbounded, session_message_rows-joined proof, just outside the transaction). If nothing
      // is found, this chunk's own newly-materialized events are a clean, verified-covered
      // contiguous extension of the prior cursor, and it is safe to advance past them.
      const foreignGap = minNewEventId > context.coveredThrough + 1
        ? rowRangeHasForeignEvent.get(ctmSessionId, context.coveredThrough, minNewEventId)
        : null;
      if (!foreignGap) {
        sourceRow.updateTranscriptRowBackfillCursor(db, ctmSessionId, maxNewEventId, canonicalMutations.length, canonicalMutations.length, '');
      }
    }
    return { context, committed, hydrated, nextSeq, nextTurn, chunkOffset: context.chunkOffset };
  });
  const insertChunk = (slice) => {
    const input = {
      slice,
      prepared: prepareChunk(slice),
      context: buildChunkContext(slice),
    };
    const lockEventBefore = typeof db.__sqliteWriteLockEventSnapshot === 'function'
      ? db.__sqliteWriteLockEventSnapshot()
      : null;
    // The single-writer contract makes the pre-transaction cursor snapshot stable
    // until BEGIN IMMEDIATE. Keep the verification query outside the lock window.
    assertDurableCursor();
    const statementsBefore = metrics.sqlStatements;
    const transactionStartedAt = Date.now();
    const result = typeof insertChunkTx.immediate === 'function'
      ? insertChunkTx.immediate(input)
      : insertChunkTx(input);
    const wallMs = Date.now() - transactionStartedAt;
    const statementCount = Math.max(0, Number(metrics.sqlStatements || 0) - statementsBefore);
    const lockEventAfter = typeof db.__sqliteWriteLockEventSnapshot === 'function'
      ? db.__sqliteWriteLockEventSnapshot()
      : null;
    const measuredLockEvent = lockEventAfter?.acquired === true
      && String(lockEventAfter.label || '').startsWith('transaction')
      && Number(lockEventAfter.sequence || 0) > Number(lockEventBefore?.sequence || 0);
    const holdMs = measuredLockEvent ? Math.max(0, Number(lockEventAfter.heldMs) || 0) : wallMs;
    ensureTranscript._recordInsertChunkHold(holdMs);
    try { options.onInsertChunkHold?.(holdMs); } catch {}
    seq = result.nextSeq;
    turn = result.nextTurn;
    if (leanTransaction) {
      const hydrated = hydrateCommittedRows(result.context, result.committed);
      updateCoverageAudit(result.context, hydrated.changedRows.length, shouldProbeCoverage());
    }
    if (result.chunkOffset > 0) {
      expectedDurableCursor = byteRange
        ? { offset: result.chunkOffset, partialLine: '', endOffset: expectedDurableCursor.endOffset }
        : nextCursorSnapshot(result.chunkOffset, '', result.context.cursorGuard);
    }
    return { ...result, holdMs, statementCount };
  };
  let partial = false;
  let cursorMoved = false;
  let processedCount = 0;
  let dynChunk = S.initialIngestChunkSize({
    configuredChunk: CHUNK,
    fileSize: stat.size,
    persistedChunk: persistedIngestChunk,
  });
  const insertChunkHolds = [];
  const insertChunkStatementCounts = [];
  const seedTurn = turn; // the pre-loop seed — `insertChunkTx` advances `turn` per chunk
  let i = 0;
  while (i < messages.length) {
    assertIngestLive();
    // Bound the chunk by BOTH the adaptive row count AND a byte budget, so a few giant
    // messages can't form one multi-second write-lock transaction (the worker-degrade cascade).
    const sliceEnd = S.nextChunkEnd(messages, i, { maxRows: dynChunk, maxBytes: MAX_CHUNK_BYTES });
    const slice = messages.slice(i, sliceEnd);
    persistedIngestChunk = dynChunk;
    let shadowAppend;
    try {
      shadowAppend = insertChunk(slice);
    } catch (error) {
      if (error?.code !== 'CTM_TRANSCRIPT_CURSOR_MOVED') throw error;
      if (processedCount === 0) {
        const current = byteRange ? selectBackfillCursor.get(filePath) : selectDurableFileCursor.get(filePath);
        return {
          inserted: 0, sessionRowsInserted: 0, parsed: 0, bytesRead: 0,
          offset: Number(current?.offset || 0), partialLine: String(current?.partial_line || ''),
          refused: 'cursor-moved', ctmSessionId, agentSessionId, fileSize: stat.size,
        };
      }
      cursorMoved = true;
      partial = true;
      break;
    }
    const holdMs = shadowAppend.holdMs;
    const statementCount = shadowAppend.statementCount || 0;
    insertChunkHolds.push(holdMs);
    insertChunkStatementCounts.push(statementCount);
    i += slice.length;
    processedCount = i;
    // Adaptive lock-hold control: shrink the next batch when this transaction held the lock
    // too long OR emitted a disproportionate number of statements, grow it back when both are
    // cheap. Keeps each write-lock claim short so checkpoints/readers/other worker ops
    // interleave instead of stalling behind the importer. The statement-count trigger matters
    // even when holdMs looks fine on a fast disk: it's the leading indicator that THIS slice's
    // commit did far more work than its row/byte size implied (e.g. a full-session reindex
    // cascade), so the next slice should shrink before a slower/loaded run turns the same
    // statement count into a multi-second hold.
    const overHoldTime = MAX_HOLD_MS > 0 && holdMs > MAX_HOLD_MS;
    const overStatements = MAX_HOLD_STATEMENTS > 0 && statementCount > MAX_HOLD_STATEMENTS;
    if (MAX_HOLD_MS > 0 || MAX_HOLD_STATEMENTS > 0) {
      if ((overHoldTime || overStatements) && dynChunk > 5) {
        dynChunk = Math.max(5, Math.floor(dynChunk / 2));
      } else if (!overHoldTime && !overStatements
          && (MAX_HOLD_MS <= 0 || holdMs * 2 < MAX_HOLD_MS)
          && (MAX_HOLD_STATEMENTS <= 0 || statementCount * 2 < MAX_HOLD_STATEMENTS)
          && dynChunk < CHUNK) {
        dynChunk = Math.min(CHUNK, dynChunk * 2);
      }
    }
    // The final cursor commit below persists the next safe chunk quantum even
    // when this dispatch returns after one slice. Otherwise a cold giant file
    // repeatedly restarted at the same oversized first-chunk value.
    persistedIngestChunk = dynChunk;
    if (S.shouldYieldAfterChunk({
      processed: processedCount,
      total: messages.length,
      startedAt,
      budgetMs,
      shouldYieldToPending: options.shouldYieldToPending,
      shouldYieldToUrgent: options.shouldYieldToUrgent,
    })) {
      // Only stop early when the resume point is a real absolute offset; a message
      // without byteEnd (defensive — readCompleteLines always sets it) completes normally.
      const lastEnd = Number(messages[processedCount - 1]?.byteEnd || 0);
      if (lastEnd > 0) { partial = true; break; }
    }
  }
  // File the refs the dropped tool rows named (see `_recordLegacyToolRowArtifacts`).
  _recordLegacyToolRowArtifacts({ db, sessionId: ctmSessionId, messages, seedTurn, cursorMoved, refs: artifactCollector ? artifactCollector.refs : preParsed?.artifactRefs, atMs: Number(stat.mtimeMs) || 0 });
  let cursorOffset = cursorMoved
    ? Number(expectedDurableCursor?.offset || 0)
    : (partial ? Number(messages[processedCount - 1].byteEnd) : read.nextOffset);
  let cursorPartialLine = cursorMoved
    ? String(expectedDurableCursor?.partialLine || '')
    : (partial ? '' : (read.partialLine || ''));
  // Finalize non-renderable complete lines and a trailing partial line after all renderable
  // message chunks are durable. Renderable chunk cursor movement already happened atomically
  // with its rows and outbox debt above.
  if (!cursorMoved) {
    try {
      commitFileCursor(cursorOffset, cursorPartialLine);
    } catch (error) {
      if (error?.code !== 'CTM_TRANSCRIPT_CURSOR_MOVED') throw error;
      const current = byteRange ? selectBackfillCursor.get(filePath) : selectDurableFileCursor.get(filePath);
      cursorOffset = Number(current?.offset || expectedDurableCursor?.offset || 0);
      cursorPartialLine = String(current?.partial_line || expectedDurableCursor?.partialLine || '');
      cursorMoved = true;
      partial = cursorOffset < readCeiling || !!cursorPartialLine;
    }
  }
  const elapsedMs = Date.now() - startedAt;
  metrics.rowsCommitted += sessionRowsInserted;
  metrics.maxTransactionHoldMs = Math.max(
    Number(metrics.maxTransactionHoldMs || 0),
    insertChunkHolds.length ? Math.max(...insertChunkHolds) : 0,
  );
  metrics.fullScanReason = cursor.resetReason || '';
  metrics.totalMs = Math.max(0, Date.now() - importStartedAt);
  const rangeComplete = !!byteRange && cursorOffset >= readCeiling && !cursorPartialLine;
  if (rangeComplete) {
    db.prepare('DELETE FROM transcript_byte_backfill_ranges WHERE jsonl_path=? AND next_offset>=end_offset')
      .run(filePath);
  }
  if (!byteRange) {
    db.prepare(`
      INSERT INTO conversation_import_source_stats
        (source_id, ctm_session_id, jsonl_path, cursor_offset, file_size,
         bytes_read, rows_committed, cycle_ms, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(source_id) DO UPDATE SET
        ctm_session_id=excluded.ctm_session_id, jsonl_path=excluded.jsonl_path,
        cursor_offset=excluded.cursor_offset, file_size=excluded.file_size,
        bytes_read=excluded.bytes_read, rows_committed=excluded.rows_committed,
        cycle_ms=excluded.cycle_ms, updated_at=excluded.updated_at
    `).run(
      sourceId, ctmSessionId, filePath, cursorOffset, Number(stat.size || 0),
      Number(read.bytesRead || 0), sessionRowsInserted, metrics.totalMs,
    );
  }
  return {
    inserted,
    sessionRowsInserted,
    sessionRowsNetInserted,
    sessionRowsReconciled,
    parsed: processedCount,
    bytesRead: read.bytesRead,
    offset: cursorOffset,
    partialLine: cursorPartialLine,
    resetReason: cursor.resetReason,
    byteBackfill: !!byteRange,
    backfillComplete: rangeComplete,
    partial,
    cursorMoved,
    budgetMs,
    elapsedMs,
    insertChunkHoldMs: {
      samples: insertChunkHolds.length,
      max: insertChunkHolds.length ? Math.max(...insertChunkHolds) : 0,
      values: insertChunkHolds,
    },
    insertChunkStatements: {
      samples: insertChunkStatementCounts.length,
      max: insertChunkStatementCounts.length ? Math.max(...insertChunkStatementCounts) : 0,
      values: insertChunkStatementCounts,
    },
    overBudget: elapsedMs > IMPORT_SLICE_HARD_MAX_MS,
    agentTitleSignals,
    messages: partial ? messages.slice(0, processedCount) : messages,
    rowCursorDelta: {
      ctmSessionId,
      agentSessionId,
      baseMessageIndex,
      insertedRows: sessionRowsInserted,
      insertedSemanticRows,
      insertedUserRows,
      insertedAssistantRows,
      maxInsertedRowId,
      maxInsertedMessageIndex,
      maxInsertedUserMessageIndex,
      maxInsertedByteEnd,
      maxInsertedTimestamp,
      firstInsertedUserText,
      lastInsertedUserText,
      firstInsertedAssistantText,
    },
    ctmSessionId,
    agentSessionId,
    generation: Number(source.generation || 1),
    fileSize: stat.size,
    metrics,
  };
}
exports._ingestJsonlFile = _ingestJsonlFile;
