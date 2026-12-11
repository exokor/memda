'use strict';
const S = require('../state');
const crypto = require('node:crypto');
const path = require('node:path');
const ERRORED_TRANSCRIPT_FILES_LIMIT = 200;
const PAUSED_SOURCES_LIMIT = 200;



function _tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function _fingerprint(row) {
  return crypto.createHash('sha256')
    .update(String(row.role || ''))
    .update('\0')
    .update(String(row.timestamp || ''))
    .update('\0')
    .update(String(row.text || ''))
    .digest('hex');
}

function _canonicalOrderKey(key) {
  const value = String(key || '');
  return value.startsWith('0:') || value.startsWith('1:');
}

function _eventTimeFidelityEnabled() {
  return process.env.CTM_MEMDA_EVENT_TIME_FIDELITY !== '0';
}

function _durableSourceTimestampMs(db, ctmSessionId) {
  let latest = 0;
  if (_tableExists(db, 'transcript_files')) {
    latest = Math.max(latest, Number(db.prepare(`SELECT MAX(mtime_ms) AS mtime_ms
      FROM transcript_files WHERE ctm_session_id=?`).get(ctmSessionId)?.mtime_ms || 0));
  }
  if (_tableExists(db, 'conversation_sources') && _tableExists(db, 'conversation_source_members')) {
    latest = Math.max(latest, Number(db.prepare(`SELECT MAX(m.observed_mtime_ms) AS mtime_ms
      FROM conversation_source_members m
      JOIN conversation_sources s ON s.source_id=m.source_id
      WHERE s.canonical_session_id=?`).get(ctmSessionId)?.mtime_ms || 0));
  }
  return Number.isFinite(latest) && latest > 0 ? latest : 0;
}

function _latestConversationEventMs(db, ctmSessionId) {
  let latest = 0;
  if (_tableExists(db, 'session_message_rows')) {
    const row = db.prepare(`SELECT MAX(timestamp) AS timestamp
      FROM session_message_rows WHERE ctm_session_id=?`).get(ctmSessionId);
    const parsed = Date.parse(String(row?.timestamp || ''));
    if (Number.isFinite(parsed)) latest = Math.max(latest, parsed);
  }
  if (_tableExists(db, 'session_messages')) {
    const row = db.prepare(`SELECT MAX(created_at) AS timestamp
      FROM session_messages WHERE ctm_session_id=?`).get(ctmSessionId);
    const parsed = Date.parse(String(row?.timestamp || ''));
    if (Number.isFinite(parsed)) latest = Math.max(latest, parsed);
  }
  return latest;
}

function _memdaRecencyFinding(db, ctmSessionId, options = {}) {
  if (process.env.CTM_MEMDA_ACTIVITY_RECENCY === '0') return null;
  const sample = (Array.isArray(options.memdaActivitySamples) ? options.memdaActivitySamples : [])
    .find((item) => String(item?.sessionId || '') === String(ctmSessionId || ''));
  if (!sample || sample.activeTurnOpen) return null;
  const activityAt = Math.max(0, Number(sample.lastMeaningfulActivityAt || 0));
  let sourceAt = Math.max(
    _latestConversationEventMs(db, ctmSessionId),
    Number(sample.durableEventAt || 0),
  );
  const source = String(sample.source || '');
  if (source === 'approval' || source === 'memda-input' || source === 'memda-turn-complete') {
    sourceAt = Math.max(sourceAt, activityAt);
  }
  if (!(activityAt > 0) || !(sourceAt > 0) || activityAt <= sourceAt + 10 * 60_000) return null;
  return {
    code: 'memda_recency_fabricated',
    activityAt,
    sourceAt,
    deltaMs: activityAt - sourceAt,
    source,
  };
}

function _refreshMemdaRecencyReports(db, options = {}) {
  if (process.env.CTM_MEMDA_ACTIVITY_RECENCY === '0') return 0;
  const samples = Array.isArray(options.memdaActivitySamples) ? options.memdaActivitySamples : [];
  if (samples.length === 0) return 0;
  let checked = 0;
  const readReport = db.prepare(`SELECT * FROM conversation_integrity_audit_reports
    WHERE ctm_session_id=?`);
  const updateReport = db.prepare(`UPDATE conversation_integrity_audit_reports
    SET status=?, details_json=?, checked_at=datetime('now') WHERE ctm_session_id=?`);
  const refresh = db.transaction(() => {
    for (const sample of samples) {
      const sessionId = String(sample?.sessionId || '').trim();
      if (!sessionId || sample.activeTurnOpen) continue;
      const report = readReport.get(sessionId);
      if (!report) continue;
      const finding = _memdaRecencyFinding(db, sessionId, options);
      let details = {};
      try { details = JSON.parse(report.details_json || '{}'); } catch { details = {}; }
      details.memdaRecencyFinding = finding;
      const rowViolations = Number(report.index_gaps || 0)
        + Number(report.invalid_order_keys || 0)
        + Number(report.timestamp_regressions || 0)
        + Number(report.timestamp_implausible || 0)
        + Number(report.duplicate_triples || 0);
      updateReport.run(rowViolations > 0 || finding ? 'violation' : 'clean', JSON.stringify(details), sessionId);
      checked += 1;
    }
  });
  if (typeof refresh.immediate === 'function') refresh.immediate();
  else refresh();
  return checked;
}

function _mappedTranscriptSourceGaps(db, options = {}) {
  const coreDb = options.coreDb || db;
  if (!_tableExists(coreDb, 'agent_sessions') || !_tableExists(db, 'conversation_sources')) return [];
  const rows = coreDb.prepare(`SELECT agent_session_id, ctm_session_id, provider, jsonl_path,
      COALESCE(file_size, 0) AS file_size, COALESCE(modified_at, '') AS modified_at
    FROM agent_sessions
    WHERE COALESCE(agent_session_id, '') != ''
      AND COALESCE(ctm_session_id, '') != ''
      AND COALESCE(jsonl_path, '') != ''
    ORDER BY modified_at DESC, agent_session_id`).all();
  const existingSourceIds = new Set(db.prepare('SELECT source_id FROM conversation_sources')
    .all().map((row) => String(row.source_id || '')));
  const gaps = [];
  for (const row of rows) {
    const provider = String(row.provider || '').trim().toLowerCase();
    const adapterKind = S.providerAdapterKind(provider);
    if (!adapterKind || !S.historySourceSupport(provider, adapterKind).supported) continue;
    const ctmSessionId = String(row.ctm_session_id || '').trim();
    const agentSessionId = String(row.agent_session_id || '').trim();
    const sourceId = provider === 'memda' ? `memda:${ctmSessionId}` : `${provider}:${agentSessionId}`;
    if (existingSourceIds.has(sourceId)) continue;
    const stat = S.transcriptSource.statTranscriptSync(String(row.jsonl_path || ''), { db });
    if (!stat.exists || !(Number(stat.size || 0) > 0)) continue;
    gaps.push({
      sourceId,
      provider,
      adapterKind,
      ctmSessionId,
      agentSessionId,
      jsonlPath: String(row.jsonl_path || ''),
      size: Number(stat.size || 0),
      mtimeMs: Number(stat.mtimeMs || 0),
    });
  }
  return gaps;
}

function _registerMappedTranscriptSources(db, options = {}) {
  const limit = Math.max(1, Math.min(32, Number(options.limit || 8)));
  const gaps = _mappedTranscriptSourceGaps(db, {
    coreDb: options.coreDb,
  });
  let registered = 0;
  for (const gap of gaps.slice(0, limit)) {
    S.enrollConversationSource(db, {
      sourceId: gap.sourceId,
      provider: gap.provider,
      adapterKind: gap.adapterKind,
      canonicalSessionId: gap.ctmSessionId,
      logicalSessionKey: gap.agentSessionId,
      lineageGroup: `${gap.provider}:${gap.agentSessionId}`,
      generation: 1,
      parserVersion: 1,
    });
    S.observeConversationSourceMember(db, gap.sourceId, {
      memberId: path.basename(gap.jsonlPath),
      locator: gap.jsonlPath,
      role: 'active',
      observedSize: gap.size,
      observedMtimeMs: gap.mtimeMs,
      reason: 'source-audit-change',
      priority: 2,
    });
    registered += 1;
  }
  return { registered, remaining: Math.max(0, gaps.length - registered) };
}
function _erroredTranscriptFileFindings(db) {
  if (!_tableExists(db, 'transcript_files')) return [];
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT jsonl_path, agent_session_id, ctm_session_id, provider,
             COALESCE(error_class, '') AS error_class, COALESCE(last_error, '') AS last_error,
             updated_at
        FROM transcript_files
       WHERE status = 'error'
       ORDER BY updated_at DESC
       LIMIT ?
    `).all(ERRORED_TRANSCRIPT_FILES_LIMIT);
  } catch {
    return [];
  }
  const nowMs = Date.now();
  return rows.map((row) => {
    const updatedMs = Date.parse(String(row.updated_at || '').includes('T') ? row.updated_at : `${row.updated_at}Z`);
    return {
      code: 'transcript_file_error',
      jsonlPath: row.jsonl_path,
      agentSessionId: row.agent_session_id,
      ctmSessionId: row.ctm_session_id,
      provider: row.provider,
      errorClass: row.error_class,
      lastError: row.last_error,
      ageMs: Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : 0,
    };
  });
}
function _pausedConversationSourceFindings(db) {
  if (!_tableExists(db, 'conversation_sources')) return [];
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT source_id, provider, canonical_session_id, last_error, updated_at
        FROM conversation_sources
       WHERE state = 'paused'
       ORDER BY updated_at ASC
       LIMIT ?
    `).all(PAUSED_SOURCES_LIMIT);
  } catch {
    return [];
  }
  const nowMs = Date.now();
  return rows
    .map((row) => {
      const updatedMs = Date.parse(String(row.updated_at || '').includes('T') ? row.updated_at : `${row.updated_at}Z`);
      const ageMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : 0;
      return {
        code: 'conversation_source_paused',
        sourceId: row.source_id,
        provider: row.provider,
        ctmSessionId: row.canonical_session_id,
        lastError: row.last_error,
        ageMs,
      };
    })
    .filter((finding) => finding.ageMs >= S.PAUSED_SOURCE_STALE_MS);
}

function _enqueueRepair(db, state) {
  const sessionId = state.ctm_session_id;
  const invalidKeys = Number(state.invalid_order_keys || 0) > 0;
  const hasGap = _tableExists(db, 'transcript_byte_backfill_ranges') && !!db.prepare(`SELECT 1
    FROM transcript_byte_backfill_ranges WHERE ctm_session_id=? AND next_offset < end_offset LIMIT 1`).get(sessionId);
  const phase = invalidKeys ? (hasGap ? 'waiting_backfill' : 'key_migrate') : 'prepare';
  const reason = invalidKeys ? 'key-migration' : 'integrity-audit';
  if (invalidKeys) {
    db.prepare(`INSERT INTO conversation_projection_state
      (ctm_session_id, state, order_key_state, updated_at)
      VALUES (?, 'ready', 'pending', datetime('now'))
      ON CONFLICT(ctm_session_id) DO UPDATE SET
        order_key_state='pending', updated_at=datetime('now')`).run(sessionId);
  }
  db.prepare(`INSERT INTO conversation_reindex_debt
    (ctm_session_id, phase, dirty, reason, last_error, recorded_at, updated_at)
    VALUES (?, ?, 1, ?, '', datetime('now'), datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      phase=CASE WHEN conversation_reindex_debt.phase IN ('stage','apply')
        THEN conversation_reindex_debt.phase ELSE excluded.phase END,
      dirty=1,
      reason=excluded.reason,
      last_error='',
      updated_at=datetime('now')`).run(sessionId, phase, reason);
}

function _selectAuditState(db, requested) {
  if (requested) {
    const existing = db.prepare(`SELECT * FROM conversation_integrity_audit_state
      WHERE ctm_session_id=?`).get(requested);
    if (existing) return existing;
    if (!db.prepare(`SELECT 1 FROM session_message_rows WHERE ctm_session_id=? LIMIT 1`).get(requested)) return null;
    return { seedSessionId: requested };
  }
  let state = db.prepare(`SELECT * FROM conversation_integrity_audit_state
    WHERE status IN ('pending','running','finalizing')
    ORDER BY updated_at, ctm_session_id LIMIT 1`).get();
  if (state) return state;
  const candidate = db.prepare(`SELECT DISTINCT r.ctm_session_id
    FROM session_message_rows r
    WHERE NOT EXISTS (SELECT 1 FROM conversation_integrity_audit_reports p
      WHERE p.ctm_session_id=r.ctm_session_id)
      AND NOT EXISTS (SELECT 1 FROM conversation_integrity_audit_state s
      WHERE s.ctm_session_id=r.ctm_session_id)
    ORDER BY r.ctm_session_id LIMIT 1`).get();
  if (!candidate) return null;
  return { seedSessionId: candidate.ctm_session_id };
}

function _seedAuditState(db, sessionId) {
  const seed = db.transaction(() => {
    db.prepare(`INSERT OR IGNORE INTO conversation_integrity_audit_state (ctm_session_id)
      VALUES (?)`).run(sessionId);
  });
  if (typeof seed.immediate === 'function') seed.immediate();
  else seed();
  return db.prepare(`SELECT * FROM conversation_integrity_audit_state
    WHERE ctm_session_id=?`).get(sessionId);
}

function _auditStateMatches(current, snapshot) {
  if (!current) return false;
  for (const field of ['run_id', 'status', 'last_message_index', 'rows_checked']) {
    if (String(current[field]) !== String(snapshot[field])) return false;
  }
  return true;
}

function _deleteSeenFingerprints(db, state, rows) {
  if (!rows.length) return 0;
  const placeholders = rows.map(() => '?').join(',');
  return Number(db.prepare(`DELETE FROM conversation_integrity_audit_seen
    WHERE ctm_session_id=? AND run_id=? AND fingerprint IN (${placeholders})`)
    .run(
      state.ctm_session_id,
      Number(state.run_id || 1),
      ...rows.map((row) => row.fingerprint),
    ).changes || 0);
}

function drainConversationIntegrityAudit(db, options = {}) {
  if (!db) throw new Error('db is required');
  S.ensureConversationKernelTables(db);
  const startedAt = Date.now();
  const budgetMs = Math.max(10, Math.min(250, Number(options.budgetMs || 250)));
  const maxRows = Math.max(1, Math.min(2000, Number(options.maxRows || 2000)));
  const duplicateThreshold = Math.max(1, Number(options.duplicateThreshold || 1));
  const requested = String(options.ctmSessionId || '').trim();
  const discovery = requested
    ? { registered: 0, remaining: 0 }
    : _registerMappedTranscriptSources(db, {
        coreDb: options.coreDb,
        limit: options.discoveryLimit,
      });
  const recencyReportsChecked = _refreshMemdaRecencyReports(db, options);
  if (!requested) {
    const backfillPending = _tableExists(db, 'transcript_byte_backfill_ranges')
      ? Number(db.prepare(`SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges
          WHERE next_offset < end_offset`).get()?.n || 0)
      : 0;
    const reindexPending = _tableExists(db, 'conversation_reindex_debt')
      ? Number(db.prepare('SELECT COUNT(*) AS n FROM conversation_reindex_debt').get()?.n || 0)
      : 0;
    if (backfillPending > 0 || reindexPending > 0) {
      return {
        hasMore: false,
        waitingRecovery: true,
        backfillPending,
        reindexPending,
        sourcesRegistered: discovery.registered,
        missingSources: discovery.remaining,
        recencyReportsChecked,
        items: 0,
        elapsedMs: Date.now() - startedAt,
      };
    }
  }
  let state = _selectAuditState(db, requested);
  if (state?.seedSessionId) state = _seedAuditState(db, state.seedSessionId);
  if (!state) {
    return {
      rowsChecked: 0, completed: false, idle: true, hasMore: false,
      remaining: 0, items: discovery.registered, sourcesRegistered: discovery.registered,
      missingSources: discovery.remaining, elapsedMs: Date.now() - startedAt,
      recencyReportsChecked,
    };
  }

  let result;
  if (state.status === 'finalizing') {
    const seenCount = Number(db.prepare(`SELECT COUNT(*) AS n
      FROM conversation_integrity_audit_seen WHERE ctm_session_id=? AND run_id=?`)
      .get(state.ctm_session_id, Number(state.run_id || 1))?.n || 0);
    const seenRows = db.prepare(`SELECT fingerprint FROM conversation_integrity_audit_seen
      WHERE ctm_session_id=? AND run_id=? ORDER BY fingerprint LIMIT ?`)
      .all(state.ctm_session_id, Number(state.run_id || 1), Math.min(maxRows, 500));
    const finalize = db.transaction(() => {
      const current = db.prepare(`SELECT * FROM conversation_integrity_audit_state
        WHERE ctm_session_id=?`).get(state.ctm_session_id);
      if (!_auditStateMatches(current, state)) {
        return { staleSnapshot: true, rowsChecked: 0, completed: false };
      }
      const rowsCleaned = _deleteSeenFingerprints(db, state, seenRows);
      if (rowsCleaned >= seenCount) {
        db.prepare(`DELETE FROM conversation_integrity_audit_state WHERE ctm_session_id=?`)
          .run(state.ctm_session_id);
        return { rowsChecked: 0, rowsCleaned, completed: true, ctmSessionId: state.ctm_session_id };
      }
      return { rowsChecked: 0, rowsCleaned, completed: false, ctmSessionId: state.ctm_session_id };
    });
    result = typeof finalize.immediate === 'function' ? finalize.immediate() : finalize();
  } else {
    const sourceTimestampMs = _eventTimeFidelityEnabled()
      ? _durableSourceTimestampMs(db, state.ctm_session_id)
      : 0;
    const implausibleAfterMs = sourceTimestampMs > 0 ? sourceTimestampMs + 60_000 : 0;
    const firstSlice = Number(state.rows_checked || 0) === 0;
    const rows = firstSlice
      ? db.prepare(`SELECT id, message_index, role, text, timestamp, meta, order_key
          FROM session_message_rows WHERE ctm_session_id=?
          ORDER BY message_index LIMIT ?`).all(state.ctm_session_id, maxRows)
      : db.prepare(`SELECT id, message_index, role, text, timestamp, meta, order_key
          FROM session_message_rows
          WHERE ctm_session_id=? AND message_index>?
          ORDER BY message_index LIMIT ?`).all(state.ctm_session_id, state.last_message_index, maxRows);
    const facts = rows.map((row) => ({ ...row, fingerprint: _fingerprint(row) }));
    const lastCandidateIndex = facts.length
      ? Number(facts[facts.length - 1].message_index) : Number(state.last_message_index || -1);
    const moreAfterCandidates = !!db.prepare(`SELECT 1 FROM session_message_rows
      WHERE ctm_session_id=? AND message_index>? LIMIT 1`).get(state.ctm_session_id, lastCandidateIndex);

    const run = db.transaction(() => {
      const current = db.prepare(`SELECT * FROM conversation_integrity_audit_state
        WHERE ctm_session_id=?`).get(state.ctm_session_id);
      if (!_auditStateMatches(current, state)) {
        return { staleSnapshot: true, rowsChecked: 0, completed: false };
      }
      const markSeen = db.prepare(`INSERT INTO conversation_integrity_audit_seen
        (ctm_session_id, run_id, fingerprint, seen_count) VALUES (?, ?, ?, 1)
        ON CONFLICT(ctm_session_id, run_id, fingerprint) DO UPDATE SET
          seen_count=conversation_integrity_audit_seen.seen_count+1
        RETURNING seen_count`);
      const deadline = Date.now() + Math.max(5, Math.min(75, budgetMs - 100));
      const minimumProgressRows = Math.min(16, facts.length);
      let checked = 0;
      let expected = Number(state.expected_index || 0);
      let lastTimestamp = String(state.last_timestamp || '');
      let indexGaps = 0;
      let invalidKeys = 0;
      let regressions = 0;
      let implausible = 0;
      let duplicates = 0;
      let lastMessageIndex = Number(state.last_message_index || -1);
      for (const row of facts) {
        if (checked >= minimumProgressRows && Date.now() >= deadline) break;
        const index = Number(row.message_index);
        if (index !== expected) indexGaps += Math.max(1, Math.abs(index - expected));
        expected = index + 1;
        if (!_canonicalOrderKey(row.order_key)) invalidKeys += 1;
        const timestamp = String(row.timestamp || '');
        const timestampMs = Date.parse(timestamp);
        if (implausibleAfterMs > 0 && Number.isFinite(timestampMs)
          && timestampMs > implausibleAfterMs) implausible += 1;
        const isToolInterleave = row.role === 'tool' || row.role === 'system';
        if (!isToolInterleave && timestamp) {
          if (lastTimestamp && timestamp < lastTimestamp) regressions += 1;
          lastTimestamp = timestamp;
        }
        const seen = markSeen.get(
          state.ctm_session_id, Number(state.run_id || 1), row.fingerprint,
        );
        if (Number(seen?.seen_count || 0) > duplicateThreshold) duplicates += 1;
        lastMessageIndex = index;
        checked += 1;
      }
      const hasMore = checked < facts.length || moreAfterCandidates;
      db.prepare(`UPDATE conversation_integrity_audit_state SET
        status=?, last_message_index=?, expected_index=?, last_timestamp=?,
        rows_checked=rows_checked+?, index_gaps=index_gaps+?,
        invalid_order_keys=invalid_order_keys+?, timestamp_regressions=timestamp_regressions+?,
        timestamp_implausible=timestamp_implausible+?,
        duplicate_triples=duplicate_triples+?, updated_at=datetime('now')
        WHERE ctm_session_id=?`).run(
        hasMore ? 'running' : 'finalizing',
        lastMessageIndex, expected, lastTimestamp, checked, indexGaps, invalidKeys,
        regressions, implausible, duplicates, state.ctm_session_id,
      );
      if (hasMore) {
        return { rowsChecked: checked, completed: false, ctmSessionId: state.ctm_session_id };
      }

      const reportState = db.prepare(`SELECT * FROM conversation_integrity_audit_state
        WHERE ctm_session_id=?`).get(state.ctm_session_id);
      const rowViolations = Number(reportState.index_gaps || 0)
        + Number(reportState.invalid_order_keys || 0)
        + Number(reportState.timestamp_regressions || 0)
        + Number(reportState.timestamp_implausible || 0)
        + Number(reportState.duplicate_triples || 0);
      const memdaRecencyFinding = _memdaRecencyFinding(db, state.ctm_session_id, options);
      const violations = rowViolations + (memdaRecencyFinding ? 1 : 0);
      db.prepare(`INSERT INTO conversation_integrity_audit_reports
        (ctm_session_id, status, rows_checked, index_gaps, invalid_order_keys,
         timestamp_regressions, timestamp_implausible, duplicate_triples, details_json, checked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(ctm_session_id) DO UPDATE SET
          status=excluded.status, rows_checked=excluded.rows_checked,
          index_gaps=excluded.index_gaps, invalid_order_keys=excluded.invalid_order_keys,
          timestamp_regressions=excluded.timestamp_regressions,
          timestamp_implausible=excluded.timestamp_implausible,
          duplicate_triples=excluded.duplicate_triples,
          details_json=excluded.details_json, checked_at=excluded.checked_at`).run(
        state.ctm_session_id, violations > 0 ? 'violation' : 'clean',
        Number(reportState.rows_checked || 0), Number(reportState.index_gaps || 0),
        Number(reportState.invalid_order_keys || 0), Number(reportState.timestamp_regressions || 0),
        Number(reportState.timestamp_implausible || 0),
        Number(reportState.duplicate_triples || 0),
        JSON.stringify({
          duplicateThreshold,
          timestampTolerance: 'tool/system regression exemption; all roles bounded by durable source time +60s',
          sourceTimestamp: sourceTimestampMs > 0 ? new Date(sourceTimestampMs).toISOString() : '',
          memdaRecencyFinding,
        }),
      );
      if (rowViolations > 0) _enqueueRepair(db, reportState);
      return {
        rowsChecked: checked, completed: false, reported: true, violations,
        ctmSessionId: state.ctm_session_id,
      };
    });
    result = typeof run.immediate === 'function' ? run.immediate() : run();
  }

  const remaining = Number(db.prepare(`SELECT COUNT(*) AS n FROM conversation_integrity_audit_state
    WHERE status IN ('pending','running','finalizing')`).get()?.n || 0);
  return {
    ...result,
    hasMore: remaining > 0 || (!requested && !result.idle),
    remaining,
    items: Number(result.rowsChecked || 0) + Number(result.rowsCleaned || 0) + discovery.registered,
    sourcesRegistered: discovery.registered,
    missingSources: discovery.remaining,
    recencyReportsChecked,
    elapsedMs: Date.now() - startedAt,
  };
}

function readConversationIntegrityAuditSummary(db, options = {}) {
  if (!db || !_tableExists(db, 'conversation_integrity_audit_reports')) {
    return {
      reports: 0, violations: 0, pending: 0, timestampImplausible: 0,
      memdaRecencyFabricated: 0, status: 'unavailable',
    };
  }
  const reports = db.prepare(`SELECT COUNT(*) AS total,
    SUM(CASE WHEN status='violation' THEN 1 ELSE 0 END) AS violations,
    SUM(timestamp_implausible) AS timestamp_implausible
    FROM conversation_integrity_audit_reports`).get() || {};
  const pending = _tableExists(db, 'conversation_integrity_audit_state')
    ? Number(db.prepare(`SELECT COUNT(*) AS n FROM conversation_integrity_audit_state
        WHERE status IN ('pending','running','finalizing')`).get()?.n || 0)
    : 0;
  const missingSources = _mappedTranscriptSourceGaps(db, {
    coreDb: options.coreDb,
  }).length;
  const memdaRecencyFabricated = db.prepare(`SELECT details_json
    FROM conversation_integrity_audit_reports WHERE status='violation'`).all()
    .reduce((count, row) => {
      try { return count + (JSON.parse(row.details_json || '{}').memdaRecencyFinding ? 1 : 0); }
      catch { return count; }
    }, 0);
  // Surface findings that were previously invisible to this
  // summary because they never produce a session_message_rows fact to check.
  const erroredTranscriptFiles = _erroredTranscriptFileFindings(db);
  const pausedSources = _pausedConversationSourceFindings(db);
  const selfLinkPartitions = require('../../conversation-self-link-audit').allSelfLinkPartitionFindings(db, options.coreDb);
  return {
    reports: Number(reports.total || 0),
    violations: Number(reports.violations || 0),
    timestampImplausible: Number(reports.timestamp_implausible || 0),
    pending,
    missingSources,
    memdaRecencyFabricated,
    erroredTranscriptFiles: erroredTranscriptFiles.length,
    erroredTranscriptFileFindings: erroredTranscriptFiles,
    pausedSources: pausedSources.length,
    pausedSourceFindings: pausedSources,
    selfLinkPartitions: selfLinkPartitions.length, selfLinkPartitionFindings: selfLinkPartitions,
    status: Number(reports.violations || 0) > 0 || missingSources > 0
      || erroredTranscriptFiles.length > 0 || pausedSources.length > 0 || selfLinkPartitions.length > 0
      ? 'degraded' : (pending > 0 ? 'running' : 'ok'),
  };
}
exports._tableExists = _tableExists;
exports._fingerprint = _fingerprint;
exports._canonicalOrderKey = _canonicalOrderKey;
exports._eventTimeFidelityEnabled = _eventTimeFidelityEnabled;
exports._durableSourceTimestampMs = _durableSourceTimestampMs;
exports._latestConversationEventMs = _latestConversationEventMs;
exports._memdaRecencyFinding = _memdaRecencyFinding;
exports._refreshMemdaRecencyReports = _refreshMemdaRecencyReports;
exports._mappedTranscriptSourceGaps = _mappedTranscriptSourceGaps;
exports._registerMappedTranscriptSources = _registerMappedTranscriptSources;
exports._erroredTranscriptFileFindings = _erroredTranscriptFileFindings;
exports._pausedConversationSourceFindings = _pausedConversationSourceFindings;
exports._enqueueRepair = _enqueueRepair;
exports._selectAuditState = _selectAuditState;
exports._seedAuditState = _seedAuditState;
exports._auditStateMatches = _auditStateMatches;
exports._deleteSeenFingerprints = _deleteSeenFingerprints;
exports.drainConversationIntegrityAudit = drainConversationIntegrityAudit;
exports.readConversationIntegrityAuditSummary = readConversationIntegrityAuditSummary;
