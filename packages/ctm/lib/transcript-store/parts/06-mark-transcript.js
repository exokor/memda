'use strict';
const S = require('../state');
const ensureTranscript = require('./01-ensure-transcript');
const applyCodex = require('./02-apply-codex');
const sourceRow = require('./03-source-row');
const getSession = require('./05-get-session');
const path = require('path');
const PARSER_VERSION = 3;



function mergeMessageLists(baseMessages, overlayMessages) {
  const merged = [];
  const seen = new Set();
  const add = (message) => {
    const role = String(message?.role || '').trim();
    const text = String(message?.text ?? message?.content ?? message?.message ?? '').trim();
    if (!role || !text) return;
    const timestamp = String(message?.timestamp || message?.created_at || message?.createdAt || '');
    const key = [role, timestamp, ensureTranscript.sha1(text)].join('\0');
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({ ...message, role, text, timestamp });
  };
  for (const message of Array.isArray(baseMessages) ? baseMessages : []) add(message);
  for (const message of Array.isArray(overlayMessages) ? overlayMessages : []) add(message);
  return S.sortTimelineMessages(merged);
}

function backfillSessionRowsFromTranscriptEvents(db, options = {}) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  if (!applyCodex.ensureSessionMessageRowsCanonicalColumns(db)) return { scanned: 0, inserted: 0, remaining: 0 };
  const limit = Math.max(1, Math.min(10000, Number(options.limit || process.env.CTM_TRANSCRIPT_ROWS_BACKFILL_LIMIT || 1000)));
  const scopeSessionId = String(options.ctmSessionId || '').trim();

  if (!scopeSessionId) {
    // Manual/upgrade repair path: drive scoped cursors for a bounded set of sessions. Runtime
    // catch-up always passes ctmSessionId, so the hot path never performs an unscoped scan.
    let sessions = [];
    try {
      sessions = db.prepare(`
        SELECT e.ctm_session_id AS ctmSessionId, MIN(e.id) AS firstPendingEventId
          FROM transcript_events e
          LEFT JOIN transcript_row_backfill_cursors c
            ON c.ctm_session_id = e.ctm_session_id
         WHERE e.ctm_session_id IS NOT NULL
           AND e.ctm_session_id != ''
           AND e.id > COALESCE(c.max_event_id, 0)
         GROUP BY e.ctm_session_id
         ORDER BY firstPendingEventId
         LIMIT @limit
      `).all({ limit: Math.min(limit, 100) });
    } catch {
      return { scanned: 0, inserted: 0, remaining: 0 };
    }
    let scanned = 0;
    let inserted = 0;
    let remaining = 0;
    for (const s of sessions) {
      if (scanned >= limit) break;
      const r = backfillSessionRowsFromTranscriptEvents(db, {
        ...options,
        ctmSessionId: s.ctmSessionId,
        limit: Math.max(1, limit - scanned),
      });
      scanned += r.scanned || 0;
      inserted += r.inserted || 0;
      remaining += r.remaining || 0;
    }
    return { scanned, inserted, remaining };
  }

  const cursor = sourceRow.transcriptRowBackfillCursorFor(db, scopeSessionId);
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT e.id, e.ctm_session_id, e.agent_session_id, e.provider, e.jsonl_path, e.seq,
             e.role, e.timestamp, e.content AS text, e.byte_start, e.byte_end, e.event_hash,
             e.metadata_json, e.uuid, e.parent_uuid
        FROM transcript_events e
       WHERE e.ctm_session_id IS NOT NULL
         AND e.ctm_session_id != ''
         AND e.ctm_session_id = @scope
         AND e.id > @after
       ORDER BY e.id
       LIMIT @limit
    `).all({ scope: scopeSessionId, after: cursor.maxEventId, limit });
  } catch {
    return { scanned: 0, inserted: 0, remaining: 0 };
  }
  if (!rows.length) return { scanned: 0, inserted: 0, remaining: 0, cursorMaxEventId: cursor.maxEventId };

  const parseState = (value) => {
    try { return JSON.parse(String(value || '{}')); }
    catch { return {}; }
  };
  const grouped = new Map();
  for (const row of rows) {
    const loaded = ensureTranscript.loadedTranscriptMessageFromRow(row);
    const ctmSessionId = String(row.ctm_session_id || '').trim();
    const agentSessionId = String(row.agent_session_id || '').trim();
    if (!loaded?.text || !ctmSessionId || !agentSessionId) continue;
    const provider = ensureTranscript.normalizeProvider(row.provider, row.jsonl_path);
    const sourceId = `${provider}:${agentSessionId}`;
    let group = grouped.get(sourceId);
    if (!group) {
      group = { sourceId, provider, ctmSessionId, agentSessionId, mutations: [] };
      grouped.set(sourceId, group);
    }
    const message = {
      role: loaded.role,
      text: loaded.text,
      timestamp: loaded.timestamp || '',
      metadata: loaded.metadata || ensureTranscript.parseMetadataJson(row.metadata_json),
      byteStart: Number(row.byte_start || 0),
      byteEnd: Number(row.byte_end || 0),
    };
    const sourceBlockIndex = Math.max(0, Number(message.metadata?.sourceBlockIndex || 0));
    const rowHash = String(row.event_hash || applyCodex.eventHash(agentSessionId, message));
    const rowUuid = String(row.uuid || '') || applyCodex.stableMessageUuid({
      ctmSessionId,
      agentSessionId,
      message,
      hash: rowHash,
    });
    const memberId = path.basename(String(row.jsonl_path || 'transcript'));
    group.mutations.push({
      op: 'upsert',
      sourceEventKey: `${memberId}:${message.byteStart}:${message.byteEnd}:${sourceBlockIndex}:${rowHash}`,
      semanticMessageKey: rowUuid,
      messageUuid: rowUuid,
      eventHash: rowHash,
      role: message.role,
      text: message.text,
      timestamp: message.timestamp,
      parentUuid: String(row.parent_uuid || ''),
      sourcePosition: {
        memberId,
        memberOrder: String(row.jsonl_path || '').endsWith('.bak') ? 0 : 1,
        sequence: Number(row.seq || 0),
        byteStart: message.byteStart,
        byteEnd: message.byteEnd,
        locator: String(row.jsonl_path || ''),
      },
      structuredMeta: message.metadata || {},
    });
  }

  let inserted = 0;
  let maxEventId = cursor.maxEventId;
  try {
    for (const group of grouped.values()) {
      let source = S.enrollConversationSource(db, {
        sourceId: group.sourceId,
        provider: group.provider,
        adapterKind: S.providerAdapterKind(group.provider),
        canonicalSessionId: group.ctmSessionId,
        logicalSessionKey: group.agentSessionId,
        lineageGroup: `${group.provider}:${group.agentSessionId}`,
        generation: 1,
        parserVersion: PARSER_VERSION,
      });
      for (let start = 0; start < group.mutations.length; start += 500) {
        const chunk = group.mutations.slice(start, start + 500);
        source = S.getConversationSource(db, group.sourceId) || source;
        const committed = S.commitConversationDelta(db, {
          sourceId: group.sourceId,
          provider: group.provider,
          adapterKind: source.adapterKind,
          canonicalSessionId: group.ctmSessionId,
          logicalSessionKey: group.agentSessionId,
          lineageGroup: source.lineageGroup || `${group.provider}:${group.agentSessionId}`,
          baseSourceVersion: source.sourceVersion,
          generation: source.generation,
          contentGeneration: source.contentGeneration,
          parserVersion: PARSER_VERSION,
          observedHwm: parseState(source.observedHwm),
          committedHwm: parseState(source.committedHwm),
          continuation: source.continuation ? parseState(source.continuation) : undefined,
          snapshotComplete: false,
          mutations: chunk,
          reason: 'transcript-event-backfill',
        });
        inserted += Number(committed.rowsInserted || 0) + Number(committed.rowsUpdated || 0);
      }
    }
    maxEventId = rows.reduce((max, row) => Math.max(max, Number(row.id || 0)), cursor.maxEventId);
    sourceRow.updateTranscriptRowBackfillCursor(db, scopeSessionId, maxEventId, rows.length, inserted);
  } catch (error) {
    sourceRow.updateTranscriptRowBackfillCursor(db, scopeSessionId, cursor.maxEventId, rows.length, inserted, error.message);
    throw error;
  }
  // `remaining` is a progress/diagnostic signal only. With the per-session event-id cursor it
  // is an indexed range count over future events, not a correlated text anti-join.
  const REMAINING_PROBE_CAP = 5000;
  let remaining = 0;
  try {
    remaining = Number(db.prepare(`
      SELECT COUNT(*) AS n FROM (
        SELECT 1
          FROM transcript_events e
         WHERE e.ctm_session_id IS NOT NULL
           AND e.ctm_session_id != ''
           AND e.ctm_session_id = @scope
           AND e.id > @after
         LIMIT @cap
      )
    `).get({ scope: scopeSessionId, after: maxEventId, cap: REMAINING_PROBE_CAP })?.n || 0);
  } catch {}
  return { scanned: rows.length, inserted, remaining, cursorMaxEventId: maxEventId };
}

// A bounded, repeatable reconcile
// sweep for sources that were ingested under the earlier decoupled cursor behavior and are left
// with transcript_row_backfill_cursors.max_event_id far behind MAX(transcript_events.id) even
// though session_message_rows already cover those events.
// It only couples the cursor to NEW byte-ingest going forward;
// it does nothing for a file that has already reached byte-completion under the old behavior and
// therefore never runs another insertChunk() pass. This sweep heals that existing backlog without
// waiting for a new byte to arrive.
//
// This is METADATA-ONLY: it never calls commitConversationDelta / writes session_message_rows. It
// only advances the cursor after a spot-check (the same uuid/event_hash join used by
// updateCoverageAudit and by the freshness oracle's pendingEvents predicate,
// row-cursor-registry.js:558-578) confirms every scanned event already has a matching row. A
// source is scanned in ascending transcript_events.id order and the cursor is advanced only to
// the last event id in an unbroken covered prefix — the first uncovered event (a genuine gap:
// rows legitimately missing) halts the advance for that source at the last verified-covered id.
// The gap is never skipped over; it is left for the real row-writing backfill path
// (backfillSessionRowsFromTranscriptEvents / catchUpTranscriptFiles) to fill.
//
// Bounded per call: at most `maxSources` sources are examined, and at most `backfillLimit`
// transcript_events rows are scanned per source (reusing CTM_TRANSCRIPT_ROWS_BACKFILL_LIMIT,
// same default of 1000 as the row-backfill loop) — so the sweep itself can never turn into
// another unbounded main-thread scan.
//
// Exact exported name/signature is a shared interface contract with the coop-job registration
// (server.js, owned by another module): drainRowBackfillCursorReconcile(db, options) with
// options = { maxSources = 5, backfillLimit = 1000 } = {}, returning { advanced, hasMore, scanned }.
// Kill switch: CTM_ROW_CURSOR_RECONCILE_SWEEP (default ON); '0' makes every call a no-op.
function drainRowBackfillCursorReconcile(db, options = {}) {
  const { maxSources = 5, backfillLimit = 1000 } = options || {};
  if (process.env.CTM_ROW_CURSOR_RECONCILE_SWEEP === '0') {
    return { advanced: 0, hasMore: false, scanned: 0 };
  }
  if (!db) throw new Error('db is required');
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  if (!applyCodex.ensureSessionMessageRowsCanonicalColumns(db)) return { advanced: 0, hasMore: false, scanned: 0 };

  const sourceCap = Math.max(1, Math.min(1000, Number(maxSources) || 5));
  const eventCap = Math.max(1, Math.min(10000, Number(backfillLimit) || 1000));

  // Fetch one extra candidate beyond sourceCap purely to detect overflow (standard
  // limit+1 pagination trick) — only the first sourceCap are actually processed below, so
  // "hasMore" correctly reflects whether MORE sources remain beyond this call, not just
  // whether the candidate query itself was non-empty.
  let candidates = [];
  try {
    candidates = db.prepare(`
      SELECT e.ctm_session_id AS ctmSessionId, MAX(COALESCE(c.max_event_id, 0)) AS cursorEventId
        FROM transcript_events e
        LEFT JOIN transcript_row_backfill_cursors c ON c.ctm_session_id = e.ctm_session_id
       WHERE e.ctm_session_id IS NOT NULL AND e.ctm_session_id != ''
       GROUP BY e.ctm_session_id
      HAVING MAX(e.id) > MAX(COALESCE(c.max_event_id, 0))
       ORDER BY MIN(e.id)
       LIMIT @limit
    `).all({ limit: sourceCap + 1 });
  } catch {
    return { advanced: 0, hasMore: false, scanned: 0 };
  }
  let hasMore = candidates.length > sourceCap;
  if (hasMore) candidates = candidates.slice(0, sourceCap);

  // Bounded per-source spot-check: walk transcript_events beyond the current cursor, in id
  // order, and report per-row coverage via the SAME uuid/event_hash join the ingest-path
  // coverage audit (updateCoverageAudit/rowCoverageGap) and the freshness oracle both use, so
  // "covered" here can never disagree with what makes the oracle report fresh:true.
  const coverageProbe = db.prepare(`
    SELECT e.id AS id,
      EXISTS (
        SELECT 1 FROM session_message_rows r
         WHERE r.ctm_session_id = e.ctm_session_id
           AND (
             (e.uuid IS NOT NULL AND e.uuid != '' AND r.message_uuid = e.uuid AND r.message_uuid != '')
             OR
             (e.event_hash IS NOT NULL AND e.event_hash != '' AND r.event_hash = e.event_hash AND r.event_hash != '')
           )
      ) AS covered
      FROM transcript_events e
     WHERE e.ctm_session_id = @scope AND e.id > @after
     ORDER BY e.id
     LIMIT @limit
  `);

  let advanced = 0;
  let scanned = 0;
  for (const candidate of candidates) {
    const scope = String(candidate.ctmSessionId || '').trim();
    if (!scope) continue;
    const after = Math.max(0, Number(candidate.cursorEventId || 0));
    const probed = coverageProbe.all({ scope, after, limit: eventCap });
    scanned += probed.length;
    let lastCovered = after;
    let hitGap = false;
    for (const row of probed) {
      if (Number(row.covered)) {
        lastCovered = Number(row.id);
      } else {
        hitGap = true;
        break;
      }
    }
    if (lastCovered > after) {
      // Never advance past the gap: lastCovered is the max id of the unbroken covered prefix,
      // not the max id scanned.
      sourceRow.updateTranscriptRowBackfillCursor(db, scope, lastCovered, probed.length, 0, hitGap ? 'coverage_gap' : '');
      advanced++;
    } else if (hitGap) {
      // Nothing to advance (blocked immediately) but still surface the diagnostic, mirroring
      // updateCoverageAudit's error surface for the ingest path.
      sourceRow.updateTranscriptRowBackfillCursor(db, scope, after, probed.length, 0, 'coverage_gap');
    }
    if (hitGap || probed.length >= eventCap) hasMore = true;
  }
  return { advanced, hasMore, scanned };
}

function catchUpTranscriptFiles(db, options = {}) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  const sessionId = String(options.sessionId || '').trim();
  const filePaths = Array.isArray(options.filePaths) ? options.filePaths : [];
  const maxBytesPerFile = Math.max(1, Number(options.maxBytesPerFile || S.DEFAULT_INITIAL_TAIL_BYTES));
  const providerByAgentId = options.providerByAgentId || {};
  const ingestCooldown = options.ingestCooldown === false
    ? null
    : (options.ingestCooldown || S._defaultIngestCooldown);
  const maxFilesPerRun = Math.max(1, Math.min(
    1000,
    Number(options.maxFilesPerRun ?? process.env.CTM_TRANSCRIPT_CATCHUP_MAX_FILES_PER_RUN ?? 2)
  ));
  const seenPaths = new Set();
  const agentSessionIds = new Set();
  // Transient-failure warnings are noisy at run scope only — cap at once
  // per file per catch-up run (unlike the process-lifetime permanent-failure log).
  const _warnedTransientThisRun = new Set();
  let inserted = 0;
  let parsed = 0;
  let bytesRead = 0;
  let failed = 0;
  let coldBackfillFiles = 0;
  let cooldownSkipped = 0;
  let hardFailureSkipped = 0;
  let nonLogAdapterSkipped = 0;
  let sessionRowsBackfilled = 0;
  let filesProcessed = 0;
  const fileResults = [];
  const metrics = S.createImportMetrics();

  // Overall wall-clock budget for this single worker op. The main thread's RPC to the
  // db-owner worker times out at ~120s, but the serial worker never abandons an in-flight
  // op — so a catch-up that runs longer starves every queued write (checkpoint, flush,
  // backfill) behind it. Cap the op well under that timeout and return partial:true; the
  // byte-cursor ingest + LIMIT-based backfill are idempotent, so the next tick resumes.
  const startedAt = Date.now();
  const _rawCatchUpBudget = Number(options.catchUpBudgetMs ?? process.env.CTM_TRANSCRIPT_CATCHUP_BUDGET_MS);
  const catchUpBudgetMs = Number.isFinite(_rawCatchUpBudget) && _rawCatchUpBudget > 0 ? _rawCatchUpBudget : 5000;
  let budgetExceeded = false;
  const assertCatchUpLive = () => {
    const deadline = Math.max(0, Number(options.deadline) || 0);
    if (!(deadline > 0 && Date.now() >= deadline) && !options.shouldCancel?.()) return;
    const error = new Error('Transcript catch-up cancelled');
    error.code = deadline > 0 && Date.now() >= deadline
      ? 'CTM_DB_OWNER_REQUEST_EXPIRED'
      : 'CTM_DB_OWNER_REQUEST_CANCELLED';
    throw error;
  };

  try {
    const backfillLimit = Math.max(1, Math.min(
      10000,
      Number(options.transcriptRowsBackfillLimit ?? process.env.CTM_TRANSCRIPT_CATCHUP_BACKFILL_LIMIT ?? 100)
    ));
    for (;;) {
      assertCatchUpLive();
      if (Date.now() - startedAt > catchUpBudgetMs) { budgetExceeded = true; break; }
      // A wall-clock budget alone lets this whole op (which blocks the serial
      // writer) run to its 5 s slice while an interactive request waits. The caller's
      // predicates are the same ones drainTranscriptByteBackfill already honours; a set
      // predicate ends the run as a partial result, exactly like budget expiry.
      if (options.shouldYieldToUrgent?.() || options.shouldYieldToPending?.()) { budgetExceeded = true; break; }
      const promoted = backfillSessionRowsFromTranscriptEvents(db, {
        limit: backfillLimit,
        ctmSessionId: sessionId,
        coreDb: options.coreDb, // owner-session (agent_sessions) read routes to the core handle post-flip
      });
      sessionRowsBackfilled += promoted.inserted || 0;
      if (!promoted || (promoted.scanned || 0) <= 0) break;
      if ((promoted.inserted || 0) > 0) break;
      // Migrated installs can have thousands of transcript_events already present in
      // session_message_rows from before the cursor table existed. INSERT OR IGNORE makes
      // those passes safe but formerly advanced only 100 events per tick. Keep draining
      // zero-insert cursor work inside this op budget; stop as soon as productive work appears.
      if ((promoted.remaining || 0) <= 0) break;
    }
  } catch {}
  if (Date.now() - startedAt > catchUpBudgetMs) budgetExceeded = true;

  for (const rawPath of filePaths) {
    assertCatchUpLive();
    if (Date.now() - startedAt > catchUpBudgetMs) { budgetExceeded = true; break; }
    // Same yield contract as the backfill loop above — one file per check, so a
    // pending interactive/urgent request is honoured within a single file's ingest here, not
    // only at the 5 s op budget.
    if (options.shouldYieldToUrgent?.() || options.shouldYieldToPending?.()) { budgetExceeded = true; break; }
    if (filesProcessed >= maxFilesPerRun) { budgetExceeded = true; break; }
    const filePath = path.resolve(String(rawPath || ''));
    if (!filePath || seenPaths.has(filePath)) continue;
    seenPaths.add(filePath);
    const stat = S.transcriptSource.statTranscriptSync(filePath, { db });
    if (!stat.exists) continue;

    const agentSessionId = ensureTranscript.sourceIdFromPath(filePath);
    if (!agentSessionId) continue;
    agentSessionIds.add(agentSessionId);
    const provider = ensureTranscript.normalizeProvider(providerByAgentId[agentSessionId], filePath);
    // Belt: the primary filter lives at server.js's _resolveAllSessionFiles
    // (the memda jsonl never enters filePaths for a normal caller), but this
    // catch-up entry point is shared by every producer that builds a filePaths
    // list (worker mirror, legacy inline fallback, any future caller) — skip
    // here too so a producer that forgets the primary filter can never wedge a
    // transcript_files row for a provider whose real adapter isn't a jsonl lane.
    // Skipped, not errored: no transcript_files row is created/touched, so this
    // never contends with staleness or shows up as an audit finding.
    if (ensureTranscript.ingestDeadletterEnabled() && !S.isLogAdapterProvider(provider)) {
      nonLogAdapterSkipped += 1;
      continue;
    }
    let cursor = null;
    try {
      cursor = db.prepare('SELECT * FROM transcript_files WHERE jsonl_path = ?').get(filePath);
    } catch {}
    if (cursor && cursor.status === 'import_skipped') {
      const rowSize = Number(cursor.size || 0) || 0;
      const rowMtime = Number(cursor.mtime_ms || 0) || 0;
      if (Number(stat.size || 0) <= rowSize && Number(stat.mtimeMs || 0) <= rowMtime) {
        continue;
      }
      try {
        markTranscriptFileStatus(db, filePath, 'ok', {
          agentSessionId,
          ctmSessionId: sessionId || agentSessionId,
          provider,
          stat,
          offset: Number(cursor.offset || 0) || 0,
          lastError: 'unarchived: mtime/size advanced',
        });
        cursor = db.prepare('SELECT * FROM transcript_files WHERE jsonl_path = ?').get(filePath);
      } catch {}
    }
    if (ensureTranscript.shouldSkipHardTranscriptFailure(cursor, stat)) {
      hardFailureSkipped += 1;
      continue;
    }
    if (ingestCooldown && typeof ingestCooldown.shouldSkip === 'function' && ingestCooldown.shouldSkip(filePath, stat)) {
      cooldownSkipped += 1;
      continue;
    }
    const hasCursor = cursor && Number(cursor.offset || 0) > 0;
    if (!hasCursor && Number(stat.size || 0) > maxBytesPerFile) coldBackfillFiles += 1;

    try {
      const result = getSession.ingestJsonlFile(db, {
        filePath,
        agentSessionId,
        ctmSessionId: sessionId || agentSessionId,
        provider,
        coreDb: options.coreDb, // owner-session (agent_sessions) read routes to the core handle post-flip
        maxBytes: Math.min(stat.size, maxBytesPerFile),
        ingestBudgetMs: options.ingestBudgetMs,
        ingestMaxChunkBytes: options.ingestMaxChunkBytes,
        deadline: options.deadline,
        shouldCancel: options.shouldCancel,
        shouldYieldToUrgent: options.shouldYieldToUrgent,
        shouldYieldToPending: options.shouldYieldToPending,
      });
      fileResults.push({
        filePath,
        inserted: Number(result.inserted || 0),
        sessionRowsInserted: Number(result.sessionRowsInserted || 0),
        parsed: Number(result.parsed || 0),
        bytesRead: Number(result.bytesRead || 0),
        offset: Number(result.offset || 0),
        partialLine: String(result.partialLine || ''),
        partial: result.partial === true,
        skipped: result.skipped === true,
        refused: result.refused || null,
        ctmSessionId: result.ctmSessionId || sessionId || agentSessionId,
        agentSessionId: result.agentSessionId || agentSessionId,
        fileSize: Number(result.fileSize ?? stat.size ?? 0),
        generation: Math.max(1, Number(result.generation || 1)),
        committedBytesBefore: Number(cursor?.offset || 0),
        rowCursorDelta: result.rowCursorDelta || null,
        metrics: result.metrics || S.createImportMetrics(),
      });
      const fileMetrics = result.metrics || {};
      for (const field of [
        'sourceBytesRead', 'prefixBytesRead', 'guardBytesRead', 'fsReadCalls',
        'recordsParsed', 'rowsCommitted', 'sqlStatements', 'statMs', 'readMs',
        'parseMs', 'totalMs',
      ]) metrics[field] += Number(fileMetrics[field] || 0);
      metrics.maxTransactionHoldMs = Math.max(
        metrics.maxTransactionHoldMs,
        Number(fileMetrics.maxTransactionHoldMs || 0),
      );
      if (!metrics.fullScanReason && fileMetrics.fullScanReason) {
        metrics.fullScanReason = String(fileMetrics.fullScanReason);
      }
      inserted += result.inserted || 0;
      sessionRowsBackfilled += result.sessionRowsInserted || 0;
      parsed += result.parsed || 0;
      bytesRead += result.bytesRead || 0;
      if (
        (result.bytesRead || 0) > 0
        || (result.parsed || 0) > 0
        || (result.inserted || 0) > 0
        || (result.sessionRowsInserted || 0) > 0
        || result.partial
      ) {
        filesProcessed += 1;
      }
      if (ingestCooldown && typeof ingestCooldown.recordResult === 'function') {
        try { ingestCooldown.recordResult(filePath, result, stat); } catch {}
      }
      if (result.partial) {
        budgetExceeded = true;
        break;
      }
    } catch (e) {
      if (e?.code === 'CTM_DB_OWNER_REQUEST_CANCELLED' || e?.code === 'CTM_DB_OWNER_REQUEST_EXPIRED') throw e;
      failed += 1;
      filesProcessed += 1;
      // Classify, log (bounded), and let the classification flow into
      // both the durable row (so staleness can honor it) and the cooldown
      // (so a throwing file backs off like a zero-yield one instead of retrying
      // at full priority every tick).
      const errorClass = ensureTranscript.classifyTranscriptIngestError(e);
      if (errorClass.class === 'permanent') {
        const dedupeKey = `${filePath}\u241F${errorClass.code}\u241F${PARSER_VERSION}`;
        if (!S._loggedPermanentIngestFailures.has(dedupeKey)) {
          S._loggedPermanentIngestFailures.add(dedupeKey);
          console.error('[transcript-ingest] permanent failure', {
            jsonlPath: filePath, agentSessionId, provider, code: errorClass.code,
            message: String(e?.message || e || '').slice(0, 300),
          });
        }
      } else if (!_warnedTransientThisRun.has(filePath)) {
        _warnedTransientThisRun.add(filePath);
        console.warn('[transcript-ingest] transient failure', {
          jsonlPath: filePath, agentSessionId, provider,
          message: String(e?.message || e || '').slice(0, 300),
        });
      }
      try {
        markTranscriptFileError(db, filePath, e, {
          agentSessionId,
          ctmSessionId: sessionId || agentSessionId,
          provider,
          stat,
          errorClass: errorClass.class,
        });
      } catch {}
      if (ingestCooldown && typeof ingestCooldown.recordFailure === 'function') {
        try {
          ingestCooldown.recordFailure(filePath, stat);
        } catch { /* expected: cooldown bookkeeping cannot mask the already-recorded ingest failure */ }
      }
    }
  }

  return {
    inserted,
    sessionRowsBackfilled,
    parsed,
    bytesRead,
    failed,
    coldBackfillFiles,
    cooldownSkipped,
    hardFailureSkipped,
    nonLogAdapterSkipped,
    partial: budgetExceeded,
    filesProcessed,
    fileResults,
    metrics,
    agentSessionIds: [...agentSessionIds],
  };
}

function markTranscriptFileError(db, filePath, error, options = {}) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  const resolved = path.resolve(String(filePath || ''));
  let stat = options.stat || null;
  if (!stat) {
    stat = S.transcriptSource.statTranscriptSync(resolved, { db });
    if (!stat.exists) stat = null;
  }
  const agentSessionId = String(options.agentSessionId || ensureTranscript.sourceIdFromPath(resolved) || '').trim();
  const ctmSessionId = String(options.ctmSessionId || '').trim();
  const provider = ensureTranscript.normalizeProvider(options.provider, resolved);
  const dev = stat ? String(stat.dev ?? '') : '';
  const ino = stat ? String(stat.ino ?? '') : '';
  const size = stat ? Number(stat.size || 0) : 0;
  const mtimeMs = stat ? Number(stat.mtimeMs || 0) : 0;
  // errorClass is 'permanent'|'transient'; only written under the flag so
  // the behavioral consumer can be disabled cleanly alongside it.
  const errorClass = ensureTranscript.ingestDeadletterEnabled() ? String(options.errorClass || '') : '';
  // The old literal `offset=0` in the INSERT VALUES clobbered a row that
  // already had a real cursor (e.g. a file that ingested 76MB successfully, then
  // hit a later transient error) IF that row somehow reached the INSERT arm
  // instead of the ON CONFLICT arm — and even on the correct ON CONFLICT path,
  // the SET clause never listed `offset`, which is easy to break by accident
  // (any future edit that adds `offset=excluded.offset` to that SET clause
  // would silently regress the cursor back to 0 on every error). Read any
  // existing offset first and use it explicitly on both arms so the intent —
  // "never regress the durable cursor just because ingest failed" — is
  // enforced by code, not by an absent SET-clause entry.
  const existingOffset = Number(
    db.prepare('SELECT offset FROM transcript_files WHERE jsonl_path = ?').get(resolved)?.offset || 0,
  );
  db.prepare(`
    INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, mtime_ms, offset, partial_line, parser_version, status, last_error, error_class, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 'error', ?, ?, datetime('now'))
    ON CONFLICT(jsonl_path) DO UPDATE SET
      agent_session_id=excluded.agent_session_id,
      ctm_session_id=excluded.ctm_session_id,
      provider=excluded.provider,
      dev=excluded.dev,
      ino=excluded.ino,
      size=excluded.size,
      mtime_ms=excluded.mtime_ms,
      offset=excluded.offset,
      parser_version=excluded.parser_version,
      status='error',
      last_error=excluded.last_error,
      error_class=excluded.error_class,
      updated_at=datetime('now')
  `).run(
    resolved,
    agentSessionId,
    ctmSessionId,
    provider,
    dev,
    ino,
    size,
    mtimeMs,
    existingOffset,
    PARSER_VERSION,
    String(error?.message || error || '').slice(0, 500),
    errorClass,
  );
}

function markTranscriptFileStatus(db, filePath, status, options = {}) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  const resolved = path.resolve(String(filePath || ''));
  let stat = options.stat || null;
  if (!stat) {
    stat = S.transcriptSource.statTranscriptSync(resolved, { db });
    if (!stat.exists) stat = null;
  }
  const agentSessionId = String(options.agentSessionId || ensureTranscript.sourceIdFromPath(resolved) || '').trim();
  const ctmSessionId = String(options.ctmSessionId || '').trim();
  const provider = ensureTranscript.normalizeProvider(options.provider, resolved);
  const dev = stat ? String(stat.dev ?? '') : '';
  const ino = stat ? String(stat.ino ?? '') : '';
  const size = stat ? Number(stat.size || 0) : Number(options.size || 0) || 0;
  const mtimeMs = stat ? Number(stat.mtimeMs || 0) : Number(options.mtimeMs || 0) || 0;
  const cleanStatus = String(status || 'ok').slice(0, 80);
  db.prepare(`
    INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, mtime_ms, offset, partial_line, parser_version, status, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, datetime('now'))
    ON CONFLICT(jsonl_path) DO UPDATE SET
      agent_session_id=excluded.agent_session_id,
      ctm_session_id=excluded.ctm_session_id,
      provider=excluded.provider,
      dev=excluded.dev,
      ino=excluded.ino,
      size=excluded.size,
      mtime_ms=excluded.mtime_ms,
      offset=MAX(transcript_files.offset, excluded.offset),
      parser_version=excluded.parser_version,
      status=excluded.status,
      last_error=excluded.last_error,
      updated_at=datetime('now')
  `).run(
    resolved,
    agentSessionId,
    ctmSessionId,
    provider,
    dev,
    ino,
    size,
    mtimeMs,
    Math.max(0, Number(options.offset || 0) || 0),
    PARSER_VERSION,
    cleanStatus,
    String(options.lastError || '').slice(0, 500),
  );
  getSession._publishRowCursorSnapshots(db, [ctmSessionId, agentSessionId]);
}
exports.mergeMessageLists = mergeMessageLists;
exports.backfillSessionRowsFromTranscriptEvents = backfillSessionRowsFromTranscriptEvents;
exports.drainRowBackfillCursorReconcile = drainRowBackfillCursorReconcile;
exports.catchUpTranscriptFiles = catchUpTranscriptFiles;
exports.markTranscriptFileError = markTranscriptFileError;
exports.markTranscriptFileStatus = markTranscriptFileStatus;
