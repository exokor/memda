'use strict';

// Landing-throughput shard ("move-only", "Shard module
// seam"): the conversation-freshness diagnostics pair (_conversationFreshnessDiagnostics plus its
// private helper _conversationPermanentStaleSnapshot) moves out of server.js VERBATIM into this
// module behind the same configure(deps) seam as lib/api/session-attach.js and
// lib/terminal-attach-geometry.js, lib/memda-history-serve.js,
// lib/codex-rollout-history.js, lib/terminal-input-prepared.js, lib/idle-notify.js
// lib/session-park.js and lib/terminal-draft-operation.js. It registers NO
// route and NO socket handler: server.js keeps the one pass-through call site as
// conversationFreshnessDiagnostics._conversationFreshnessDiagnostics(id) (inside
// apiDiagnosticsConversationFreshness) and this configure() seam. Bodies are identical to the
// server.js declarations except for the `_deps.` prefix on every identifier that used to resolve
// to a server.js top-level binding (rule 1), proven by `node tools/move-only-check.js`.
// Two inline `require('./lib/...')` calls are rebased to this module's own `require('./...')`
// (precedent: one move-only DIFF per rebased require -- the remainder is proven by re-running
// against a copy with `sed "s#require('\./#require('./lib/#g"` applied).
//
// The module deliberately lives at lib/conversation-freshness-diagnostics.js and NOT under lib/ws/:
// this is the read-only /api/diagnostics/conversation-freshness view, not a ws-router handler.
//
// Injected deps, per function:
//   _conversationFreshnessDiagnostics: _conversationFreshnessDebtSnapshot, _coopScheduler, _ctmDbWorker, _jsonlWatcher, _resolveCanonicalRowSources, _sessionMessageRowsHwm, _sessionRowsFreshnessForSource, crypto, dbModule, getConversationImportConvergenceStats, historySourceSupport, listSelfLinkedConversationPartitions, path, providerAdapterKind
//   _conversationPermanentStaleSnapshot: _conversationPermanentStale, _conversationPermanentStaleCount
//
// Mutable module state (the injected-getter rule): _coopScheduler, _ctmDbWorker, _jsonlWatcher and
// _conversationPermanentStaleCount are server.js `let`s, so each is injected as a GETTER -- never a
// copy. No moved body ASSIGNS a server.js top-level binding, so this seam carries no get/set pair.
// _conversationPermanentStale (a `const` Map) and every function dep are by-value references.
// Calls between the two moved functions stay direct (no `_deps.`).

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

function _conversationFreshnessDiagnostics(requestedId) {
  const id = String(requestedId || '').trim();
  const resolution = _deps._resolveCanonicalRowSources(id);
  const sourceIds = [
    id,
    resolution?.canonicalSessionId,
    ...(Array.isArray(resolution?.sources) ? resolution.sources.map(s => s.id) : []),
  ].filter(Boolean);
  const uniqueSourceIds = [...new Set(sourceIds)];
  const db = _deps.dbModule.getDb();
  const sources = (Array.isArray(resolution?.sources) ? resolution.sources : []).map((source) => {
    const rowHwm = _deps._sessionMessageRowsHwm(source.id);
    let freshness = null;
    try { freshness = _deps._sessionRowsFreshnessForSource(id, source.id, { knownRowCount: rowHwm.rowCount }); } catch {}
    return {
      id: source.id,
      rank: source.rank || 0,
      reason: source.reason || '',
      resolverRowCount: source.rowCount || 0,
      resolverRowMaxTimestamp: source.rowMaxTimestamp || '',
      rowHwm,
      freshness,
    };
  });

  const transcriptFiles = [];
  const seenFiles = new Set();
  for (const sourceId of uniqueSourceIds) {
    let rows = [];
    try {
      rows = db.prepare(`
        SELECT jsonl_path, agent_session_id, ctm_session_id, provider, size, offset, mtime_ms, status, last_error, updated_at
          FROM transcript_files
         WHERE ctm_session_id = ? OR agent_session_id = ?
         ORDER BY updated_at DESC, jsonl_path
         LIMIT 50
      `).all(sourceId, sourceId);
    } catch {}
    for (const row of rows) {
      const key = String(row.jsonl_path || '');
      if (!key || seenFiles.has(key)) continue;
      seenFiles.add(key);
      const size = Number(row.size || 0);
      const offset = Number(row.offset || 0);
      transcriptFiles.push({
        locatorBasename: _deps.path.basename(key),
        locatorHash: _deps.crypto.createHash('sha256').update(key).digest('hex'),
        agentSessionId: row.agent_session_id || '',
        ctmSessionId: row.ctm_session_id || '',
        provider: row.provider || '',
        size,
        offset,
        lagBytes: Math.max(0, size - offset),
        mtimeMs: Number(row.mtime_ms || 0),
        status: row.status || '',
        lastError: row.last_error || '',
        updatedAt: row.updated_at || '',
      });
    }
  }

  let rowBackfillCursor = null;
  try {
    rowBackfillCursor = db.prepare(`
      SELECT ctm_session_id, max_event_id, updated_at, last_scanned, last_inserted, last_error
        FROM transcript_row_backfill_cursors
       WHERE ctm_session_id = ?
    `).get(resolution?.canonicalSessionId || id) || null;
  } catch {}

  let worker = null;
  try { worker = _deps._ctmDbWorker ? _deps._ctmDbWorker.getStatus?.() : null; } catch {}
  let publicationDebt = { pending: 0, oldestCommittedAt: '', oldestAgeMs: 0 };
  try {
    const debt = db.prepare(`
      SELECT COUNT(*) AS pending, MIN(committed_at) AS oldest_committed_at
        FROM conversation_update_outbox
       WHERE published_at IS NULL
    `).get();
    const oldestCommittedAt = String(debt?.oldest_committed_at || '');
    publicationDebt = {
      pending: Number(debt?.pending || 0),
      oldestCommittedAt,
      oldestAgeMs: oldestCommittedAt ? Math.max(0, Date.now() - Date.parse(`${oldestCommittedAt}Z`)) : 0,
    };
  } catch {}
  let kernelSources = [];
  let projection = null;
  let migration = null;
  let rangeProtocol = null;
  try {
    const canonicalId = resolution?.canonicalSessionId || id;
    const sourceRows = db.prepare(`
      SELECT source_id, provider, adapter_kind, generation, source_version,
             observed_hwm, committed_hwm, continuation_json, parser_version, state, last_error
        FROM conversation_sources WHERE canonical_session_id=? ORDER BY source_id
    `).all(canonicalId);
    const memberQuery = db.prepare(`
      SELECT member_id, locator_hash, locator_basename, fingerprint, member_role,
             generation, byte_cursor, partial_line, observed_size, observed_mtime_ms, committed_hwm
        FROM conversation_source_members WHERE source_id=? ORDER BY member_id
    `);
    kernelSources = sourceRows.map((row) => ({
      sourceId: row.source_id,
      provider: row.provider,
      adapter: row.adapter_kind,
      writer: 'conversation-commit-kernel',
      generation: Number(row.generation || 0),
      sourceVersion: Number(row.source_version || 0),
      observedHwm: (() => { try { return JSON.parse(row.observed_hwm || '{}'); } catch { return {}; } })(),
      committedHwm: (() => { try { return JSON.parse(row.committed_hwm || '{}'); } catch { return {}; } })(),
      continuationPending: !!row.continuation_json,
      parserVersion: Number(row.parser_version || 0),
      state: row.state,
      lastError: row.last_error || '',
      members: memberQuery.all(row.source_id).map((member) => ({
        memberId: member.member_id,
        locatorHash: member.locator_hash,
        locatorBasename: member.locator_basename,
        fingerprint: member.fingerprint,
        role: member.member_role,
        generation: Number(member.generation || 0),
        byteCursor: Number(member.byte_cursor || 0),
        observedSize: Number(member.observed_size || 0),
        observedMtimeMs: Number(member.observed_mtime_ms || 0),
        partialLinePending: !!member.partial_line,
        committedHwm: (() => { try { return JSON.parse(member.committed_hwm || '{}'); } catch { return {}; } })(),
      })),
    }));
    projection = db.prepare('SELECT * FROM conversation_projection_state WHERE ctm_session_id=?').get(canonicalId) || null;
    migration = db.prepare('SELECT * FROM conversation_migration_state WHERE provider=?').get('provider-source-enrollment') || null;
    rangeProtocol = require('./conversation-page-v3')
      .readConversationV3Diagnostics(db, canonicalId);
    rangeProtocol.metrics = require('./conversation-range-metrics').snapshot(canonicalId);
  } catch {}
  const sourceComplete = (source) => {
    if (!source || source.state !== 'active' || source.continuationPending) return false;
    if (JSON.stringify(source.observedHwm || {}) !== JSON.stringify(source.committedHwm || {})) return false;
    if (source.adapter !== 'append-log' && source.adapter !== 'compound-log') return true;
    const currentMembers = source.members.filter((member) => member.generation === source.generation);
    return currentMembers.length > 0 && currentMembers.every((member) => (
      !member.partialLinePending && member.byteCursor >= member.observedSize
    ));
  };
  let aliasPartitions = [];
  try {
    // One predicate: the adoption module owns "which agent ids hold a stranded v2 partition".
    aliasPartitions = _deps.listSelfLinkedConversationPartitions(db, _deps.dbModule.getDomainDb('core'), { limit: 100 })
      .map((p) => ({ agentSessionId: p.agentSessionId, ownerCtmSessionId: p.ownerCtmSessionId, rowCount: p.placements }));
  } catch {}
  let detectedProvider = '';
  try {
    const canonicalId = resolution?.canonicalSessionId || id;
    // ctm_sessions + agent_sessions are both core.
    detectedProvider = String(_deps.dbModule.getDomainDb('core').prepare(`
      SELECT provider FROM ctm_sessions WHERE id=?
      UNION ALL
      SELECT provider FROM agent_sessions WHERE ctm_session_id=? OR agent_session_id=?
      LIMIT 1
    `).get(canonicalId, canonicalId, id)?.provider || '').trim().toLowerCase();
  } catch {}
  // Pass the SAME adapterKind the runtime ingest path would derive
  // (providerAdapterKind) rather than leaving adapterKind blank — a blank
  // adapterKind makes historySourceSupport accept ANY registered adapter for
  // the provider, which can report "supported" for a provider/adapter
  // combination the runtime path would actually reject, making this
  // diagnostic disagree with reality.
  const sourceSupport = kernelSources.length > 0
    ? _deps.historySourceSupport(kernelSources[0].provider, kernelSources[0].adapter)
    : (detectedProvider
      ? _deps.historySourceSupport(detectedProvider, _deps.providerAdapterKind(detectedProvider))
      : { provider: '', status: 'history_source_unclassified', supported: false });
  const sourceSetVersion = kernelSources.reduce((total, source) => total + Number(source.sourceVersion || 0), 0);
  const migrationComplete = !migration || !!migration.completed_at;
  const projectionComplete = !!projection
    && projection.state === 'ready'
    && Number(projection.source_set_version || 0) === sourceSetVersion
    && kernelSources.length > 0
    && kernelSources.every(sourceComplete)
    && migrationComplete
    && aliasPartitions.length === 0;
  return {
    ok: true,
    generatedAt: Date.now(),
    requestedId: id,
    canonicalSessionId: resolution?.canonicalSessionId || id,
    sources,
    transcriptFiles,
    totalLagBytes: transcriptFiles.reduce((n, row) => n + Number(row.lagBytes || 0), 0),
    rowBackfillCursor,
    convergence: {
      main: typeof _deps.getConversationImportConvergenceStats === 'function'
        ? _deps.getConversationImportConvergenceStats(id)
        : null,
      worker: null,
    },
    worker,
    watcherRoots: _deps._jsonlWatcher?.rootHealthSnapshot?.() || [],
    render: {
      rowCount: _deps._sessionMessageRowsHwm(resolution?.canonicalSessionId || id).rowCount,
      projectionEpoch: Number(projection?.projection_epoch || 0),
      latestRowHwm: Number(projection?.latest_row_hwm || 0),
    },
    providerSources: kernelSources,
    historySource: sourceSupport,
    projectionComplete,
    projection,
    migration,
    rangeProtocol,
    rowOwnership: {
      writer: 'conversation-commit-kernel',
      aliasPartitionCount: aliasPartitions.length,
      aliasRows: aliasPartitions.reduce((total, row) => total + Number(row.rowCount || 0), 0),
      aliasPartitions,
    },
    publicationDebt,
    coopJobs: _deps._coopScheduler ? _deps._coopScheduler.statusReport() : [],
    freshnessDebt: _deps._conversationFreshnessDebtSnapshot(),
    permanentStaleTripwire: _conversationPermanentStaleSnapshot(),
  };
}

function _conversationPermanentStaleSnapshot() {
  const items = [];
  for (const [sessionId, item] of _deps._conversationPermanentStale.entries()) {
    items.push({
      sessionId,
      firstAt: item.firstAt || 0,
      loggedAt: item.loggedAt || 0,
      state: item.state || '',
      count: item.count || 0,
      renderableTailBytes: item.renderableTailBytes || 0,
      evidence: item.evidence || null,
    });
  }
  return { count: _deps._conversationPermanentStaleCount, active: items };
}

module.exports = {
  configure,
  _conversationFreshnessDiagnostics,
  _conversationPermanentStaleSnapshot,
};
