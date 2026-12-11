'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = requireBetterSqlite3();

const SCHEMA_VERSION = 2;
const DEFAULT_LIMIT = 50;
const DEFAULT_PREVIEW_BYTES = 4096;
const POSITIVE_OUTCOMES = new Set(['succeeded', 'applied', 'verified_passed']);

class ActionMemoryStore {
  constructor({
    dbPath = defaultActionMemoryDbPath(),
    artifactsDir = defaultActionMemoryArtifactsDir(),
    env = process.env,
    now = () => new Date().toISOString(),
    logger = console,
    db = null,
    previewBytes = DEFAULT_PREVIEW_BYTES,
  } = {}) {
    this.dbPath = dbPath;
    this.artifactsDir = artifactsDir;
    this.env = env;
    this.now = now;
    this.logger = logger;
    this.db = db;
    this.ownsDb = !db;
    this.previewBytes = previewBytes;
    this.initialized = false;
  }

  init() {
    if (this.initialized) return this;
    fs.mkdirSync(this.artifactsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.artifactsDir, 0o700);
    if (this.db && !isMemoryDatabase(this.db)) {
      throw new Error('ActionMemoryStore only accepts an in-memory SQLite index');
    }
    if (!this.db) this.db = new Database(':memory:');
    this.db.pragma('journal_mode = MEMORY');
    this.db.pragma('foreign_keys = ON');
    this.createTables();
    this.rehydrateArtifacts();
    this.initialized = true;
    return this;
  }

  close() {
    if (this.db && this.ownsDb) this.db.close();
    this.db = null;
    this.initialized = false;
  }

  createTables() {
    const db = this.requireDb();
    db.exec(`
      CREATE TABLE IF NOT EXISTS action_memory_entries (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_session_id TEXT,
        source_tool_call_id TEXT,
        source_row_id TEXT,
        source_ts TEXT,
        conversation_session_id TEXT,
        source_message_id TEXT,
        source_turn_id TEXT,
        source_attempt_id TEXT,
        content_generation INTEGER,
        provider TEXT,
        model_id TEXT,
        tool_format TEXT,
        tool_catalog_id TEXT,
        workflow_family_id TEXT,
        repo_key TEXT,
        cwd_hash TEXT,
        intent TEXT,
        task_fingerprint TEXT,
        task_preview TEXT,
        state_signature_hash TEXT,
        state_sequence TEXT,
        last_tool TEXT,
        tool_name TEXT NOT NULL,
        target_kind TEXT,
        target_hint TEXT,
        target_path_suffix TEXT,
        command_hash TEXT,
        payload_sha256 TEXT NOT NULL,
        payload_artifact_path TEXT NOT NULL,
        payload_bytes INTEGER NOT NULL,
        payload_preview TEXT,
        outcome_status TEXT NOT NULL DEFAULT 'unknown',
        confidence REAL DEFAULT 0.5,
        redaction_version INTEGER DEFAULT 1,
        schema_version INTEGER DEFAULT ${SCHEMA_VERSION},
        disabled_at TEXT,
        metadata_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_action_memory_tool
        ON action_memory_entries(tool_name, disabled_at, outcome_status);
      CREATE INDEX IF NOT EXISTS idx_action_memory_context
        ON action_memory_entries(workflow_family_id, repo_key, intent, state_sequence);
      CREATE INDEX IF NOT EXISTS idx_action_memory_target
        ON action_memory_entries(tool_name, target_path_suffix, command_hash);
      CREATE INDEX IF NOT EXISTS idx_action_memory_source
        ON action_memory_entries(source_kind, source_session_id, source_tool_call_id);

      CREATE TABLE IF NOT EXISTS action_memory_selection_log (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        mode TEXT NOT NULL,
        provider TEXT,
        model_id TEXT,
        session_id TEXT,
        tool_name TEXT,
        candidate_count INTEGER DEFAULT 0,
        selected_entry_id TEXT,
        selected_score REAL,
        accepted INTEGER DEFAULT 0,
        reason TEXT,
        prompt_hash TEXT,
        prediction_json TEXT,
        context_json TEXT,
        outcome_json TEXT,
        conversation_session_id TEXT,
        source_message_id TEXT,
        source_turn_id TEXT,
        source_attempt_id TEXT,
        content_generation INTEGER,
        artifact_path TEXT,
        FOREIGN KEY(selected_entry_id) REFERENCES action_memory_entries(id)
      );

      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
    for (const [table, columns] of Object.entries({
      action_memory_entries: [
        ['conversation_session_id', 'TEXT'], ['source_message_id', 'TEXT'],
        ['source_turn_id', 'TEXT'], ['source_attempt_id', 'TEXT'], ['content_generation', 'INTEGER'],
      ],
      action_memory_selection_log: [
        ['conversation_session_id', 'TEXT'], ['source_message_id', 'TEXT'],
        ['source_turn_id', 'TEXT'], ['source_attempt_id', 'TEXT'], ['content_generation', 'INTEGER'],
        ['artifact_path', 'TEXT'],
      ],
    })) {
      const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
      for (const [column, type] of columns) {
        if (!existing.has(column)) db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
      }
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_action_memory_prompt_source
        ON action_memory_entries(conversation_session_id, source_message_id, source_turn_id, source_attempt_id);
      CREATE INDEX IF NOT EXISTS idx_action_memory_selection_prompt_source
        ON action_memory_selection_log(conversation_session_id, source_message_id, source_turn_id, source_attempt_id);
      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
  }

  rehydrateArtifacts() {
    const files = listArtifactFiles(this.artifactsDir);
    for (const filePath of files) {
      let text;
      let payload;
      let document;
      try {
        text = fs.readFileSync(filePath, 'utf8');
        document = JSON.parse(text);
        if (document?.artifact_type === 'memda-action-memory-selection') {
          upsertSelectionAuditRow(this.requireDb(), selectionAuditRowFromArtifact(document.selection, filePath));
          continue;
        }
        payload = unwrapActionMemoryPayload(document);
      } catch {
        continue;
      }
      const action = normalizeAction({ toolName: payload?.tool, input: payload?.input });
      if (!action.toolName) continue;
      const stat = fs.statSync(filePath);
      const timestamp = new Date(stat.mtimeMs).toISOString();
      const artifact = {
        path: filePath,
        sha256: sha256(text),
        bytes: Buffer.byteLength(text, 'utf8'),
        preview: truncateUtf8(text, this.previewBytes),
      };
      const row = actionMemoryRowFromPayload(payload, artifact, {
        id: document?.artifact_type === 'memda-action-memory' ? document.entry_id : '',
        createdAt: document?.artifact_type === 'memda-action-memory' ? document.created_at : timestamp,
        updatedAt: document?.artifact_type === 'memda-action-memory' ? document.updated_at : timestamp,
      });
      upsertActionMemoryRow(this.requireDb(), row);
    }
    return files.length;
  }

  recordActionMemoryEntry({ context = {}, action = {}, outcome = {}, source = {}, model = {}, metadata = {} } = {}) {
    this.init();
    const normalizedAction = normalizeAction(action);
    if (!normalizedAction.toolName) throw new Error('recordActionMemoryEntry requires action.toolName/name/tool');
    const normalizedContext = normalizeActionContext(context, normalizedAction);
    const normalizedOutcome = normalizeOutcome(outcome);
    const normalizedSource = normalizeSource(source);
    const normalizedModel = normalizeModel(model);
    const payload = {
      schema_version: SCHEMA_VERSION,
      tool: normalizedAction.toolName,
      input: normalizedAction.input,
      context: normalizedContext.publicContext,
      outcome: normalizedOutcome,
      source: normalizedSource,
      model: normalizedModel,
      metadata: safeJsonValue(metadata),
    };
    const now = this.now();
    const payloadHash = sha256(stringifyJson(payload, 2));
    const id = String(source.id || '').trim() || `am_${sha256([
      normalizedSource.kind,
      normalizedSource.sessionId,
      normalizedSource.toolCallId,
      normalizedSource.rowId,
      normalizedAction.toolName,
      payloadHash,
    ].join('\0')).slice(0, 24)}`;
    const artifact = this.storePayload({
      artifact_type: 'memda-action-memory',
      artifact_schema_version: 1,
      entry_id: id,
      created_at: now,
      updated_at: now,
      payload,
    });
    const row = actionMemoryRowFromPayload(payload, artifact, {
      id,
      createdAt: now,
      updatedAt: now,
    });
    upsertActionMemoryRow(this.requireDb(), row);

    return this.getEntry(row.id);
  }

  getEntry(id) {
    this.init();
    const row = this.requireDb().prepare('SELECT * FROM action_memory_entries WHERE id = ?').get(String(id || ''));
    return row ? this.rowToEntry(row) : null;
  }

  searchActionMemoryCandidates({
    context = {},
    prediction = null,
    toolName = '',
    limit = DEFAULT_LIMIT,
    includeDisabled = false,
    positiveOnly = true,
  } = {}) {
    this.init();
    const action = normalizeAction(prediction || { toolName, input: {} });
    const normalizedTool = String(toolName || action.toolName || '').trim();
    const normalizedContext = normalizeActionContext(context, action);
    const where = [];
    const params = {};
    if (normalizedTool) {
      where.push('tool_name = @toolName');
      params.toolName = normalizedTool;
    }
    if (!includeDisabled) where.push('disabled_at IS NULL');
    if (positiveOnly) where.push(`outcome_status IN (${Array.from(POSITIVE_OUTCOMES).map((_, idx) => `@outcome${idx}`).join(', ')})`);
    if (positiveOnly) Array.from(POSITIVE_OUTCOMES).forEach((value, idx) => { params[`outcome${idx}`] = value; });
    params.limit = Math.max(1, Math.min(500, Number(limit) || DEFAULT_LIMIT));

    const db = this.requireDb();
    const rows = [];
    const seen = new Set();
    const addRows = (extraWhere = [], extraParams = {}, orderBy = 'created_at DESC') => {
      const sql = `
        SELECT *
        FROM action_memory_entries
        ${where.length || extraWhere.length ? `WHERE ${[...where, ...extraWhere].join(' AND ')}` : ''}
        ORDER BY ${orderBy}
        LIMIT @limit
      `;
      for (const row of db.prepare(sql).all({ ...params, ...extraParams })) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        rows.push(row);
      }
    };

    const contextual = [];
    const contextualParams = {};
    if (normalizedContext.familyId) {
      contextual.push('workflow_family_id = @ctxFamilyId');
      contextualParams.ctxFamilyId = normalizedContext.familyId;
    }
    if (normalizedContext.repoKey && normalizedContext.intent) {
      contextual.push('(repo_key = @ctxRepoKey AND intent = @ctxIntent)');
      contextualParams.ctxRepoKey = normalizedContext.repoKey;
      contextualParams.ctxIntent = normalizedContext.intent;
    } else if (normalizedContext.repoKey) {
      contextual.push('repo_key = @ctxRepoKey');
      contextualParams.ctxRepoKey = normalizedContext.repoKey;
    }
    if (normalizedContext.sequence) {
      contextual.push('state_sequence = @ctxSequence');
      contextualParams.ctxSequence = normalizedContext.sequence;
    }
    if (normalizedContext.taskFingerprint) {
      contextual.push('task_fingerprint = @ctxTaskFingerprint');
      contextualParams.ctxTaskFingerprint = normalizedContext.taskFingerprint;
    }
    if (contextual.length) {
      addRows([`(${contextual.join(' OR ')})`], contextualParams, 'updated_at DESC');
    }
    addRows([], {}, 'created_at DESC');

    return rows
      .map((row) => this.rowToCandidate(row, normalizedContext))
      .filter(Boolean)
      .sort((left, right) => {
        const leftScore = scoreActionMemoryCandidate(left, normalizedContext, action.input || {}).score;
        const rightScore = scoreActionMemoryCandidate(right, normalizedContext, action.input || {}).score;
        if (rightScore !== leftScore) return rightScore - leftScore;
        return String(left.id).localeCompare(String(right.id));
      })
      .slice(0, params.limit);
  }

  selectActionMemoryCandidate({
    context = {},
    prediction = null,
    toolName = '',
    minScore = 100,
    minMargin = 0,
    limit = DEFAULT_LIMIT,
  } = {}) {
    const action = normalizeAction(prediction || { toolName, input: {} });
    const normalizedContext = normalizeActionContext(context, action);
    const candidates = this.searchActionMemoryCandidates({
      context: normalizedContext.publicContext,
      prediction: action,
      toolName: toolName || action.toolName,
      limit,
    }).map((candidate) => {
      const scored = scoreActionMemoryCandidate(candidate, normalizedContext, action.input || {});
      return { ...candidate, score: scored.score, reasons: scored.reasons };
    });
    const top = candidates[0] || null;
    if (!top) return { selection: null, candidates };
    const second = candidates[1] || null;
    const margin = second ? top.score - second.score : top.score;
    const accepted = top.score >= minScore && margin >= minMargin;
    return {
      selection: {
        id: top.id,
        tool: top.tool,
        input: accepted ? top.input : undefined,
        score: top.score,
        reasons: top.reasons,
        accepted,
        sourceKind: top.sourceKind,
        sourceRowId: top.sourceRowId,
        sourceSessionId: top.sourceSessionId,
        sourceToolCallId: top.sourceToolCallId,
        targetHint: top.targetHint,
      },
      candidates,
    };
  }

  recordSelectionAudit({
    id = '',
    mode = 'audit',
    context = {},
    prediction = null,
    selected = null,
    candidates = [],
    outcome = {},
    reason = '',
    model = {},
    sessionId = '',
    prompt = '',
  } = {}) {
    this.init();
    const normalizedModel = normalizeModel(model);
    const normalizedPrediction = normalizeAction(prediction || {});
    const normalizedContext = normalizeActionContext(context, normalizedPrediction);
    const row = {
      id: String(id || '').trim() || `ams_${sha256([
        this.now(),
        mode,
        sessionId,
        selected?.id || '',
        candidates.length,
        crypto.randomBytes(8).toString('hex'),
      ].join('\0')).slice(0, 24)}`,
      created_at: this.now(),
      mode: String(mode || 'audit'),
      provider: normalizedModel.provider,
      model_id: normalizedModel.modelId,
      session_id: String(sessionId || normalizedContext.sessionId || ''),
      tool_name: normalizedPrediction.toolName || selected?.tool || '',
      candidate_count: Number(candidates.length || 0),
      selected_entry_id: selected?.id || null,
      selected_score: Number.isFinite(Number(selected?.score)) ? Number(selected.score) : null,
      accepted: selected?.accepted ? 1 : 0,
      reason: String(reason || selected?.reason || ''),
      prompt_hash: prompt ? sha256(String(prompt)) : '',
      prediction_json: stringifyJson(prediction || null),
      context_json: stringifyJson(normalizedContext.publicContext),
      outcome_json: stringifyJson(outcome || null),
      conversation_session_id: normalizedContext.conversationSessionId,
      source_message_id: normalizedContext.sourceMessageId,
      source_turn_id: normalizedContext.sourceTurnId,
      source_attempt_id: normalizedContext.sourceAttemptId,
      content_generation: normalizedContext.contentGeneration,
    };
    row.artifact_path = this.storeSelectionAudit(row).path;
    upsertSelectionAuditRow(this.requireDb(), row);
    return row;
  }

  disableEntry(id, { reason = '' } = {}) {
    this.init();
    const metadata = { disabled_reason: String(reason || '') };
    return this.requireDb().prepare(`
      UPDATE action_memory_entries
      SET disabled_at = @disabledAt,
          updated_at = @updatedAt,
          metadata_json = json_patch(COALESCE(metadata_json, '{}'), @metadata)
      WHERE id = @id
    `).run({
      id: String(id || ''),
      disabledAt: this.now(),
      updatedAt: this.now(),
      metadata: stringifyJson(metadata),
    });
  }

  promptPurgeReadiness(closure = {}) {
    this.init();
    const scope = promptPurgeScope(closure);
    if (!scope.hasIdentity) return { ready: true, exactEntries: 0, exactSelections: 0, unqualified: 0 };
    const db = this.requireDb();
    const exactEntries = promptScopedRows(db, 'action_memory_entries', scope);
    const exactSelections = promptScopedRows(db, 'action_memory_selection_log', scope);
    const unqualifiedEntries = sessionScopedUnqualifiedRows(db, 'action_memory_entries', scope);
    const unqualifiedSelections = sessionScopedUnqualifiedRows(db, 'action_memory_selection_log', scope);
    const unqualified = unqualifiedEntries + unqualifiedSelections;
    return {
      ready: unqualified === 0,
      exactEntries,
      exactSelections,
      unqualified,
      reason: unqualified ? 'action_memory_provenance_unqualified' : '',
    };
  }

  purgePromptFamily(closure = {}) {
    this.init();
    const readiness = this.promptPurgeReadiness(closure);
    if (!readiness.ready) {
      throw Object.assign(new Error('Action-memory prompt provenance is incomplete'), {
        code: readiness.reason,
      });
    }
    const scope = promptPurgeScope(closure);
    const db = this.requireDb();
    const entryRows = promptScopedSelect(db, 'action_memory_entries', scope,
      'id,payload_artifact_path');
    const entryIds = entryRows.map((row) => String(row.id));
    const selectionRows = promptScopedSelect(db, 'action_memory_selection_log', scope, 'artifact_path');
    if (entryIds.length) {
      selectionRows.push(...db.prepare(`SELECT artifact_path FROM action_memory_selection_log
        WHERE selected_entry_id IN (${entryIds.map(() => '?').join(',')})`).all(...entryIds));
    }
    for (const row of entryRows) this.removePayloadArtifact(row.payload_artifact_path);
    for (const filePath of new Set(selectionRows.map((row) => row.artifact_path).filter(Boolean))) {
      this.removePayloadArtifact(filePath);
    }
    const transaction = db.transaction(() => {
      let selections = deletePromptScopedRows(db, 'action_memory_selection_log', scope);
      if (entryIds.length) {
        selections += Number(db.prepare(`DELETE FROM action_memory_selection_log
          WHERE selected_entry_id IN (${entryIds.map(() => '?').join(',')})`).run(...entryIds).changes || 0);
      }
      const entries = deletePromptScopedRows(db, 'action_memory_entries', scope);
      return { entries, selections };
    });
    const counts = transaction();
    return { ...counts, payloadFiles: entryRows.length, selectionFiles: selectionRows.length };
  }

  verifyPromptFamilyAbsent(closure = {}) {
    this.init();
    const scope = promptPurgeScope(closure);
    const entries = promptScopedRows(this.requireDb(), 'action_memory_entries', scope);
    const selections = promptScopedRows(this.requireDb(), 'action_memory_selection_log', scope);
    return { absent: entries === 0 && selections === 0, hits: { entries, selections } };
  }

  sanitizePromptPurgeStorage() {
    this.init();
    const db = this.requireDb();
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    return { verified: String(db.pragma('quick_check', { simple: true })) === 'ok' };
  }

  removePayloadArtifact(filePath) {
    const target = path.resolve(String(filePath || ''));
    const root = path.resolve(this.artifactsDir);
    const relative = path.relative(root, target);
    if (!target || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw Object.assign(new Error('Action-memory payload path is outside its owner directory'), {
        code: 'action_memory_payload_path_invalid',
      });
    }
    try { fs.unlinkSync(target); } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  storePayload(payload) {
    const text = stringifyJson(payload, 2);
    const bytes = Buffer.byteLength(text, 'utf8');
    const hash = sha256(text);
    const dir = path.join(this.artifactsDir, hash.slice(0, 2), hash.slice(2, 4));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, `${hash}.json`);
    try {
      fs.writeFileSync(filePath, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    return {
      path: filePath,
      sha256: hash,
      bytes,
      preview: truncateUtf8(text, this.previewBytes),
    };
  }

  storeSelectionAudit(row) {
    const { artifact_path: _artifactPath, ...selection } = row;
    const text = stringifyJson({
      artifact_type: 'memda-action-memory-selection',
      artifact_schema_version: 1,
      selection,
    }, 2);
    const hash = sha256(`selection\0${row.id}`);
    const dir = path.join(this.artifactsDir, 'selection-audits', hash.slice(0, 2));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, `${hash}.json`);
    try {
      fs.writeFileSync(filePath, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    return { path: filePath };
  }

  readPayload(rowOrEntry = {}) {
    const filePath = rowOrEntry.payload_artifact_path || rowOrEntry.payloadArtifactPath || '';
    if (!filePath) return null;
    try {
      return unwrapActionMemoryPayload(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    } catch {
      return null;
    }
  }

  rowToEntry(row) {
    const payload = this.readPayload(row);
    return {
      id: row.id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      sourceKind: row.source_kind,
      sourceSessionId: row.source_session_id,
      sourceToolCallId: row.source_tool_call_id,
      sourceRowId: row.source_row_id,
      conversationSessionId: row.conversation_session_id,
      sourceMessageId: row.source_message_id,
      sourceTurnId: row.source_turn_id,
      sourceAttemptId: row.source_attempt_id,
      contentGeneration: row.content_generation,
      provider: row.provider,
      modelId: row.model_id,
      toolFormat: row.tool_format,
      tool: row.tool_name,
      input: payload?.input || {},
      familyId: row.workflow_family_id,
      repo: row.repo_key,
      intent: row.intent,
      taskFingerprint: row.task_fingerprint,
      taskPreview: row.task_preview,
      sequence: row.state_sequence,
      lastTool: row.last_tool,
      targetHint: row.target_hint,
      targetPathSuffix: row.target_path_suffix,
      commandHash: row.command_hash,
      payloadSha256: row.payload_sha256,
      payloadArtifactPath: row.payload_artifact_path,
      payloadBytes: row.payload_bytes,
      payloadPreview: row.payload_preview,
      outcomeStatus: row.outcome_status,
      confidence: row.confidence,
      disabledAt: row.disabled_at,
      metadata: parseJson(row.metadata_json, {}),
    };
  }

  rowToCandidate(row, context = {}) {
    const entry = this.rowToEntry(row);
    if (!entry.tool) return null;
    const scored = scoreActionMemoryCandidate(entry, context, {});
    return {
      id: entry.id,
      tool: entry.tool,
      input: entry.input || {},
      familyId: entry.familyId || null,
      repo: entry.repo || null,
      intent: entry.intent || null,
      sequence: entry.sequence || null,
      lastTool: entry.lastTool || null,
      taskFingerprint: entry.taskFingerprint || null,
      taskPreview: entry.taskPreview || '',
      targetHint: entry.targetHint || null,
      commandHash: entry.commandHash || null,
      sourceKind: entry.sourceKind || null,
      sourceSessionId: entry.sourceSessionId || null,
      sourceToolCallId: entry.sourceToolCallId || null,
      sourceRowId: entry.sourceRowId || null,
      provider: entry.provider || null,
      modelId: entry.modelId || null,
      toolFormat: entry.toolFormat || null,
      outcomeStatus: entry.outcomeStatus || null,
      confidence: entry.confidence,
      payloadSha256: entry.payloadSha256,
      payloadArtifactPath: entry.payloadArtifactPath,
      score: scored.score,
      reasons: scored.reasons,
    };
  }

  requireDb() {
    if (!this.db) throw new Error('ActionMemoryStore is not initialized');
    return this.db;
  }
}

function actionMemoryRowFromPayload(payload = {}, artifact = {}, {
  id = '',
  createdAt = '',
  updatedAt = '',
} = {}) {
  const normalizedAction = normalizeAction({ toolName: payload.tool, input: payload.input });
  const normalizedContext = normalizeActionContext(payload.context, normalizedAction);
  const normalizedOutcome = normalizeOutcome(payload.outcome);
  const normalizedSource = normalizeSource(payload.source);
  const normalizedModel = normalizeModel(payload.model);
  const timestamp = String(createdAt || normalizedSource.timestamp || new Date(0).toISOString());
  const entryId = String(id || '').trim() || `am_${sha256([
    normalizedSource.kind,
    normalizedSource.sessionId,
    normalizedSource.toolCallId,
    normalizedSource.rowId,
    normalizedAction.toolName,
    artifact.sha256,
  ].join('\0')).slice(0, 24)}`;
  return {
    id: entryId,
    created_at: timestamp,
    updated_at: String(updatedAt || timestamp),
    source_kind: normalizedSource.kind,
    source_session_id: normalizedSource.sessionId,
    source_tool_call_id: normalizedSource.toolCallId,
    source_row_id: normalizedSource.rowId,
    source_ts: normalizedSource.timestamp,
    conversation_session_id: normalizedSource.conversationSessionId,
    source_message_id: normalizedSource.sourceMessageId,
    source_turn_id: normalizedSource.sourceTurnId,
    source_attempt_id: normalizedSource.sourceAttemptId,
    content_generation: normalizedSource.contentGeneration,
    provider: normalizedModel.provider,
    model_id: normalizedModel.modelId,
    tool_format: normalizedModel.toolFormat,
    tool_catalog_id: normalizedContext.toolCatalogId,
    workflow_family_id: normalizedContext.familyId,
    repo_key: normalizedContext.repoKey,
    cwd_hash: normalizedContext.cwdHash,
    intent: normalizedContext.intent,
    task_fingerprint: normalizedContext.taskFingerprint,
    task_preview: normalizedContext.taskPreview,
    state_signature_hash: normalizedContext.stateSignatureHash,
    state_sequence: normalizedContext.sequence,
    last_tool: normalizedContext.lastTool,
    tool_name: normalizedAction.toolName,
    target_kind: normalizedAction.targetKind,
    target_hint: normalizedAction.targetHint,
    target_path_suffix: normalizedAction.targetPathSuffix,
    command_hash: normalizedAction.commandHash,
    payload_sha256: artifact.sha256,
    payload_artifact_path: artifact.path,
    payload_bytes: artifact.bytes,
    payload_preview: artifact.preview,
    outcome_status: normalizedOutcome.status,
    confidence: normalizedOutcome.confidence,
    redaction_version: 1,
    schema_version: SCHEMA_VERSION,
    disabled_at: null,
    metadata_json: stringifyJson({
      ...safeJsonObject(payload.metadata),
      source: normalizedSource.metadata,
      context: normalizedContext.metadata,
      model: normalizedModel.metadata,
    }),
  };
}

function upsertActionMemoryRow(db, row) {
  return db.prepare(`
    INSERT INTO action_memory_entries (
      id, created_at, updated_at, source_kind, source_session_id, source_tool_call_id,
      source_row_id, source_ts, conversation_session_id, source_message_id, source_turn_id,
      source_attempt_id, content_generation, provider, model_id, tool_format, tool_catalog_id,
      workflow_family_id, repo_key, cwd_hash, intent, task_fingerprint, task_preview,
      state_signature_hash, state_sequence, last_tool, tool_name, target_kind,
      target_hint, target_path_suffix, command_hash, payload_sha256, payload_artifact_path,
      payload_bytes, payload_preview, outcome_status, confidence, redaction_version,
      schema_version, disabled_at, metadata_json
    ) VALUES (
      @id, @created_at, @updated_at, @source_kind, @source_session_id, @source_tool_call_id,
      @source_row_id, @source_ts, @conversation_session_id, @source_message_id, @source_turn_id,
      @source_attempt_id, @content_generation, @provider, @model_id, @tool_format, @tool_catalog_id,
      @workflow_family_id, @repo_key, @cwd_hash, @intent, @task_fingerprint, @task_preview,
      @state_signature_hash, @state_sequence, @last_tool, @tool_name, @target_kind,
      @target_hint, @target_path_suffix, @command_hash, @payload_sha256, @payload_artifact_path,
      @payload_bytes, @payload_preview, @outcome_status, @confidence, @redaction_version,
      @schema_version, @disabled_at, @metadata_json
    )
    ON CONFLICT(id) DO UPDATE SET
      updated_at = excluded.updated_at,
      source_kind = excluded.source_kind,
      source_session_id = excluded.source_session_id,
      source_tool_call_id = excluded.source_tool_call_id,
      source_row_id = excluded.source_row_id,
      source_ts = excluded.source_ts,
      conversation_session_id = excluded.conversation_session_id,
      source_message_id = excluded.source_message_id,
      source_turn_id = excluded.source_turn_id,
      source_attempt_id = excluded.source_attempt_id,
      content_generation = excluded.content_generation,
      provider = excluded.provider,
      model_id = excluded.model_id,
      tool_format = excluded.tool_format,
      tool_catalog_id = excluded.tool_catalog_id,
      workflow_family_id = excluded.workflow_family_id,
      repo_key = excluded.repo_key,
      cwd_hash = excluded.cwd_hash,
      intent = excluded.intent,
      task_fingerprint = excluded.task_fingerprint,
      task_preview = excluded.task_preview,
      state_signature_hash = excluded.state_signature_hash,
      state_sequence = excluded.state_sequence,
      last_tool = excluded.last_tool,
      tool_name = excluded.tool_name,
      target_kind = excluded.target_kind,
      target_hint = excluded.target_hint,
      target_path_suffix = excluded.target_path_suffix,
      command_hash = excluded.command_hash,
      payload_sha256 = excluded.payload_sha256,
      payload_artifact_path = excluded.payload_artifact_path,
      payload_bytes = excluded.payload_bytes,
      payload_preview = excluded.payload_preview,
      outcome_status = excluded.outcome_status,
      confidence = excluded.confidence,
      redaction_version = excluded.redaction_version,
      schema_version = excluded.schema_version,
      metadata_json = excluded.metadata_json,
      disabled_at = NULL
    WHERE action_memory_entries.payload_sha256 IS NOT excluded.payload_sha256
       OR action_memory_entries.outcome_status IS NOT excluded.outcome_status
       OR action_memory_entries.confidence IS NOT excluded.confidence
       OR action_memory_entries.metadata_json IS NOT excluded.metadata_json
       OR action_memory_entries.disabled_at IS NOT NULL
  `).run(row);
}

function upsertSelectionAuditRow(db, row) {
  return db.prepare(`
    INSERT INTO action_memory_selection_log (
      id, created_at, mode, provider, model_id, session_id, tool_name,
      candidate_count, selected_entry_id, selected_score, accepted, reason,
      prompt_hash, prediction_json, context_json, outcome_json, conversation_session_id,
      source_message_id, source_turn_id, source_attempt_id, content_generation, artifact_path
    ) VALUES (
      @id, @created_at, @mode, @provider, @model_id, @session_id, @tool_name,
      @candidate_count, @selected_entry_id, @selected_score, @accepted, @reason,
      @prompt_hash, @prediction_json, @context_json, @outcome_json, @conversation_session_id,
      @source_message_id, @source_turn_id, @source_attempt_id, @content_generation, @artifact_path
    )
    ON CONFLICT(id) DO NOTHING
  `).run(row);
}

function selectionAuditRowFromArtifact(value = {}, artifactPath = '') {
  const finite = (candidate, fallback = null) => (
    Number.isFinite(Number(candidate)) ? Number(candidate) : fallback
  );
  return {
    id: String(value.id || ''),
    created_at: String(value.created_at || new Date(0).toISOString()),
    mode: String(value.mode || 'audit'),
    provider: emptyToNull(value.provider),
    model_id: emptyToNull(value.model_id),
    session_id: emptyToNull(value.session_id),
    tool_name: emptyToNull(value.tool_name),
    candidate_count: Math.max(0, Math.trunc(finite(value.candidate_count, 0))),
    selected_entry_id: emptyToNull(value.selected_entry_id),
    selected_score: finite(value.selected_score),
    accepted: value.accepted ? 1 : 0,
    reason: String(value.reason || ''),
    prompt_hash: String(value.prompt_hash || ''),
    prediction_json: typeof value.prediction_json === 'string'
      ? value.prediction_json : stringifyJson(value.prediction_json ?? null),
    context_json: typeof value.context_json === 'string'
      ? value.context_json : stringifyJson(value.context_json ?? null),
    outcome_json: typeof value.outcome_json === 'string'
      ? value.outcome_json : stringifyJson(value.outcome_json ?? null),
    conversation_session_id: emptyToNull(value.conversation_session_id),
    source_message_id: emptyToNull(value.source_message_id),
    source_turn_id: emptyToNull(value.source_turn_id),
    source_attempt_id: emptyToNull(value.source_attempt_id),
    content_generation: finite(value.content_generation),
    artifact_path: String(artifactPath || ''),
  };
}

function listArtifactFiles(root) {
  if (!fs.existsSync(root)) return [];
  const files = [];
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(target);
      else if (entry.isFile() && entry.name.endsWith('.json')) files.push(target);
    }
  }
  return files.sort();
}

function unwrapActionMemoryPayload(document = {}) {
  if (document?.artifact_type === 'memda-action-memory' && document.payload) return document.payload;
  return document;
}

function isMemoryDatabase(db) {
  return db?.memory === true || db?.name === ':memory:' || db?.name === '';
}

function defaultActionMemoryDir(env = process.env) {
  const dataDir = env.MEMDA_DATA_DIR || path.join(os.homedir(), '.memda', 'data');
  return path.join(dataDir, 'action-memory');
}

function defaultActionMemoryDbPath(env = process.env) {
  return path.join(defaultActionMemoryDir(env), 'action-memory.db');
}

function defaultActionMemoryArtifactsDir(env = process.env) {
  return path.join(defaultActionMemoryDir(env), 'artifacts');
}

function normalizeAction(action = {}) {
  const toolName = String(action.toolName || action.name || action.tool || '').trim();
  const input = safeJsonObject(action.input || action.args || action.arguments || {});
  const targetHint = targetHintForAction(toolName, input);
  const command = toolName === 'run_shell' ? String(input.command || input.cmd || '').trim() : '';
  return {
    toolName,
    input,
    targetKind: command ? 'command' : (targetHint ? 'path' : ''),
    targetHint,
    targetPathSuffix: targetHint ? pathSuffix(targetHint) : '',
    commandHash: command ? sha256(normalizeCommand(command)) : '',
  };
}

function normalizeActionContext(context = {}, action = {}) {
  const taskText = String(context.taskText || context.task || context.userTask || context.taskPreview || '').trim();
  const sequence = String(context.sequence || context.stateSequence || context.toolSequence || '').trim();
  const cwd = String(context.cwd || context.projectRoot || '').trim();
  const publicContext = {
    familyId: emptyToNull(context.familyId || context.workflowFamilyId || context.workflow_family_id),
    repoKey: normalizeRepoKeyInput(context.repoKey || context.repo || context.workflowRepo || context.workflow_repo),
    intent: emptyToNull(context.intent || context.workflowIntent || context.workflow_intent),
    intendedTool: emptyToNull(context.intendedTool || context.toolName || context.tool_name || action.toolName),
    taskFingerprint: emptyToNull(context.taskFingerprint || (taskText ? shortHash(taskText) : '')),
    taskPreview: taskText ? truncateChars(taskText.replace(/\s+/g, ' '), 500) : '',
    stateSignatureHash: emptyToNull(context.stateSignatureHash || context.stateHash || (sequence ? shortHash(sequence) : '')),
    sequence: emptyToNull(sequence),
    lastTool: emptyToNull(context.lastTool || context.last_tool),
    toolCatalogId: emptyToNull(context.toolCatalogId || context.tool_catalog),
    cwdHash: cwd ? sha256(cwd) : '',
    targetHint: action.targetHint || emptyToNull(context.targetHint || context.target_path || context.targetPath),
    sessionId: emptyToNull(context.sessionId || context.sourceSessionId),
    conversationSessionId: emptyToNull(context.conversationSessionId || context.conversation_session_id),
    sourceMessageId: emptyToNull(context.sourceMessageId || context.source_message_id),
    sourceTurnId: emptyToNull(context.sourceTurnId || context.source_turn_id),
    sourceAttemptId: emptyToNull(context.sourceAttemptId || context.source_attempt_id),
    contentGeneration: Number.isFinite(Number(context.contentGeneration || context.content_generation))
      ? Math.max(1, Number(context.contentGeneration || context.content_generation)) : null,
  };
  return {
    ...publicContext,
    publicContext,
    metadata: safeJsonObject(context.metadata || {}),
  };
}

function normalizeOutcome(outcome = {}) {
  const status = String(outcome.status || outcome.outcomeStatus || (outcome.verified ? 'verified_passed' : 'unknown')).trim() || 'unknown';
  const confidence = Number(outcome.confidence);
  return {
    status,
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5,
    verified: Boolean(outcome.verified || status === 'verified_passed'),
    metadata: safeJsonObject(outcome.metadata || {}),
  };
}

function normalizeSource(source = {}) {
  return {
    kind: String(source.kind || source.sourceKind || 'manual').trim() || 'manual',
    sessionId: String(source.sessionId || source.sourceSessionId || '').trim(),
    toolCallId: String(source.toolCallId || source.sourceToolCallId || '').trim(),
    rowId: String(source.rowId || source.sourceRowId || source.id || '').trim(),
    timestamp: String(source.timestamp || source.sourceTs || '').trim(),
    conversationSessionId: String(source.conversationSessionId || source.conversation_session_id || '').trim(),
    sourceMessageId: String(source.sourceMessageId || source.source_message_id || '').trim(),
    sourceTurnId: String(source.sourceTurnId || source.source_turn_id || '').trim(),
    sourceAttemptId: String(source.sourceAttemptId || source.source_attempt_id || '').trim(),
    contentGeneration: Number.isFinite(Number(source.contentGeneration || source.content_generation))
      ? Math.max(1, Number(source.contentGeneration || source.content_generation)) : null,
    metadata: safeJsonObject(source.metadata || {}),
  };
}

function promptPurgeScope(closure = {}) {
  const unique = (values) => Array.from(new Set((values || []).map(String).filter(Boolean))).sort();
  const scope = {
    sessions: unique(closure.sessions || closure.conversationSessionIds),
    sourceMessageIds: unique(closure.sourceMessageIds),
    turnIds: unique(closure.turns),
    attemptIds: unique(closure.attempts),
  };
  scope.hasIdentity = scope.sourceMessageIds.length > 0 || scope.turnIds.length > 0 || scope.attemptIds.length > 0;
  return scope;
}

function promptScopePredicate(scope) {
  const clauses = [];
  const params = [];
  for (const [column, ids] of [
    ['source_message_id', scope.sourceMessageIds],
    ['source_turn_id', scope.turnIds],
    ['source_attempt_id', scope.attemptIds],
  ]) {
    if (!ids.length) continue;
    clauses.push(`${column} IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  return { sql: clauses.length ? clauses.map((clause) => `(${clause})`).join(' OR ') : '0', params };
}

function promptScopedSelect(db, table, scope, columns = '*') {
  const predicate = promptScopePredicate(scope);
  return db.prepare(`SELECT ${columns} FROM ${table} WHERE ${predicate.sql}`).all(...predicate.params);
}

function promptScopedRows(db, table, scope) {
  const predicate = promptScopePredicate(scope);
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${predicate.sql}`)
    .get(...predicate.params)?.n || 0);
}

function deletePromptScopedRows(db, table, scope) {
  const predicate = promptScopePredicate(scope);
  return Number(db.prepare(`DELETE FROM ${table} WHERE ${predicate.sql}`).run(...predicate.params).changes || 0);
}

function sessionScopedUnqualifiedRows(db, table, scope) {
  if (!scope.sessions.length) return 0;
  const sessionColumn = table === 'action_memory_selection_log' ? 'session_id' : 'source_session_id';
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}
    WHERE (conversation_session_id IN (${scope.sessions.map(() => '?').join(',')})
      OR ${sessionColumn} IN (${scope.sessions.map(() => '?').join(',')}))
      AND COALESCE(source_message_id,'')='' AND COALESCE(source_turn_id,'')=''
      AND COALESCE(source_attempt_id,'')=''`).get(...scope.sessions, ...scope.sessions)?.n || 0);
}

function normalizeModel(model = {}) {
  return {
    provider: String(model.provider || model.providerId || '').trim(),
    modelId: String(model.modelId || model.model || model.name || '').trim(),
    toolFormat: String(model.toolFormat || model.tool_format || model.chatTemplate || '').trim(),
    metadata: safeJsonObject(model.metadata || {}),
  };
}

function scoreActionMemoryCandidate(candidate = {}, context = {}, predictedInput = {}) {
  let score = 0;
  const reasons = [];
  if (candidate.familyId && candidate.familyId === context.familyId) {
    score += 70;
    reasons.push('same_family');
  }
  if (candidate.tool && context.intendedTool && candidate.tool === context.intendedTool) {
    score += 20;
    reasons.push('same_tool');
  }
  if (candidate.sequence && candidate.sequence === context.sequence) {
    score += 35;
    reasons.push('same_state_sequence');
  }
  if (candidate.lastTool && candidate.lastTool === context.lastTool) {
    score += 10;
    reasons.push('same_last_tool');
  }
  if (candidate.repo && candidate.repo === context.repoKey) {
    score += 8;
    reasons.push('same_repo');
  }
  if (candidate.intent && candidate.intent === context.intent) {
    score += 8;
    reasons.push('same_intent');
  }
  if (candidate.taskFingerprint && candidate.taskFingerprint === context.taskFingerprint) {
    score += 14;
    reasons.push('same_task_fingerprint');
  }
  const predictedTarget = targetHintForAction(candidate.tool, predictedInput || {});
  if (predictedTarget && candidate.targetHint && samePathish(candidate.targetHint, predictedTarget)) {
    score += 12;
    reasons.push('same_predicted_target');
  }
  if (candidate.commandHash && predictedInput?.command && candidate.commandHash === sha256(normalizeCommand(predictedInput.command))) {
    score += 25;
    reasons.push('same_predicted_command');
  }
  if (candidate.outcomeStatus === 'verified_passed') {
    score += 5;
    reasons.push('verified_passed');
  }
  const confidence = Number(candidate.confidence);
  if (Number.isFinite(confidence) && confidence >= 0.75) {
    score += 3;
    reasons.push('high_confidence');
  }
  return { score, reasons };
}

function targetHintForAction(toolName, input = {}) {
  if (toolName === 'apply_patch') return firstPatchFile(input.patch_text || input.patch || '');
  return input.file_path || input.path || input.target_file || input.targetFile || null;
}

function firstPatchFile(patchText = '') {
  const match = String(patchText || '').match(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/m);
  return match ? match[1].trim() : null;
}

function pathSuffix(value = '') {
  const normalized = normalizePathish(value);
  if (!normalized) return '';
  const parts = normalized.split('/').filter(Boolean);
  return parts.slice(-3).join('/');
}

function samePathish(a, b) {
  const left = normalizePathish(a);
  const right = normalizePathish(b);
  return Boolean(left && right && (left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`)));
}

function normalizePathish(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') || '';
}

function normalizeCommand(command = '') {
  return String(command || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
}

function sha256(value = '') {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function shortHash(value = '') {
  return sha256(String(value)).slice(0, 16);
}

function stringifyJson(value, space = 0) {
  return JSON.stringify(safeJsonValue(value), null, space);
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(String(value || ''));
  } catch {
    return fallback;
  }
}

function safeJsonObject(value) {
  const safe = safeJsonValue(value);
  return safe && typeof safe === 'object' && !Array.isArray(safe) ? safe : {};
}

function safeJsonValue(value) {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return String(value ?? '');
  }
}

function truncateUtf8(text, maxBytes) {
  const value = String(text || '');
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let bytes = 0;
  let out = '';
  for (const char of value) {
    const next = Buffer.byteLength(char, 'utf8');
    if (bytes + next > maxBytes) break;
    out += char;
    bytes += next;
  }
  return `${out}\n[action memory payload truncated; full content stored as side artifact]`;
}

function truncateChars(text, maxChars) {
  const value = String(text || '');
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

function emptyToNull(value) {
  const text = String(value || '').trim();
  return text || null;
}

// emptyToNull's String(value || '') silently stringifies a non-string
// caller value (e.g. an accidentally-passed object) into the literal text
// "[object Object]", which then gets written to disk as a real repo_key —
// indistinguishable from genuine data and permanently unmatchable by any
// real repo. repoKey identifies a repository; reject anything that isn't
// already a string (or nullish) at the writer instead of coercing it.
function normalizeRepoKeyInput(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new TypeError(`action-memory repoKey must be a string (got ${Array.isArray(value) ? 'array' : typeof value})`);
  }
  return value.trim() || null;
}

// Existing entries written before the write/read paths above
// canonicalized repoKey are keyed by whatever `git rev-parse --show-toplevel`
// or raw cwd they were written with — for a linked git worktree, that is NOT
// the string canonicalRepoKey() now resolves it to, so a query filtered by
// the canonical key would silently stop seeing them.
//
// IMPORTANT: the durable store is the JSON artifact files under
// artifactsDir, NOT the `action_memory_entries` SQL table — ActionMemoryStore
// always opens `:memory:` (init(), above) and rebuilds that table from the
// artifact files on every init(); an on-disk `action-memory.db` some
// deployments also have on disk is a separate/stale snapshot, not what a
// running process reads from. Measured directly against a COPY of the live
// artifacts directory: `context.repoKey` (and, on some entries,
// `context.repo`) sits in each artifact JSON's `context` object, either at
// the document root (the live-writer's flat schema,
// lib/action-memory-writer-client.js's buildLiveActionMemoryEntry) or under
// `document.payload.context` (recordActionMemoryEntry/storePayload's
// artifact_type:'memda-action-memory' wrapper) — this migrates both.
//
// MIGRATION over alias: mirrors coding/session-journal.js's
// migrateJournalRepoKeys (same justification, the journal counterpart) —
// an alias would require every current and future reader of repoKey (this
// module's contextual match arm, any future caller) to re-resolve through
// repo-identity.js on every query, forever. Rewriting repoKey on the
// existing artifacts once means every reader, including ones this fix does
// not touch, sees the canonical key with no further changes required, and
// the next init() rebuilds the SQL index from the now-canonical files.
//
// Best-effort and non-destructive: canonicalRepoKey() never throws, and for
// an artifact whose worktree no longer exists on disk it falls back to
// returning the input unchanged (coding/repo-identity.js's catch chain) —
// such artifacts are left exactly as they were (reported via `skipped`),
// never corrupted. A literal "[object Object]" value is not a
// resolvable path either, so it is also left as-is — it was never a real
// repo, and nulling it out is a separate, deliberately NOT-automatic
// decision (loses any future ability to re-key it if the caller is ever
// identified), left to an operator. A malformed/unreadable artifact file is
// counted in `errors` and left untouched, never deleted.
//
// Never call this against the live artifactsDir from a test or by default —
// pass an isolated directory (see tests/gap4-action-memory-repo-identity.test.js),
// and always run with { dryRun: true } first against a COPY before writing.
function migrateActionMemoryArtifactRepoKeys(artifactsDir, { dryRun = false, limit = 200000 } = {}) {
  const summary = { scanned: 0, updated: 0, skipped: 0, errors: 0 };
  if (!artifactsDir) return summary;
  const { canonicalRepoKey } = require('./repo-identity');
  let files;
  try { files = listArtifactFiles(artifactsDir); } catch { return summary; }
  const capped = files.slice(0, Math.max(1, Math.min(500000, Number(limit) || 200000)));
  for (const filePath of capped) {
    summary.scanned += 1;
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      const document = JSON.parse(text);
      if (document?.artifact_type === 'memda-action-memory-selection') {
        summary.skipped += 1;
        continue;
      }
      const wrapped = document?.artifact_type === 'memda-action-memory' && document.payload;
      const context = wrapped ? document.payload?.context : document?.context;
      if (!context || typeof context !== 'object' || Array.isArray(context)) {
        summary.skipped += 1;
        continue;
      }
      const current = context.repoKey || context.repo;
      // A non-path value (e.g. the literal "[object Object]") is not
      // a relative path to canonicalize — canonicalRepoKey() would resolve it
      // against WHATEVER cwd the migration happens to run from
      // (path.resolve(nonAbsolute)) and "successfully" invent a brand new,
      // wrong absolute path. Anything that doesn't already look like an
      // absolute path (or an already-canonical `git-common:` key) is
      // unrecoverable garbage; leave it exactly as it is.
      if (typeof current !== 'string' || !current || !/^(\/|git-common:)/.test(current)) {
        summary.skipped += 1;
        continue;
      }
      const canonical = canonicalRepoKey(current);
      if (!canonical || canonical === current) {
        summary.skipped += 1;
        continue;
      }
      if (typeof context.repoKey === 'string' && context.repoKey) context.repoKey = canonical;
      if (typeof context.repo === 'string' && context.repo) context.repo = canonical;
      if (!dryRun) fs.writeFileSync(filePath, stringifyJson(document, 2), 'utf8');
      summary.updated += 1;
    } catch {
      summary.errors += 1;
    }
  }
  return summary;
}

function requireBetterSqlite3() {
  try {
    return require('better-sqlite3');
  } catch (err) {
    if (err?.code !== 'MODULE_NOT_FOUND' || !String(err.message || '').includes('better-sqlite3')) throw err;
    return require(path.join(__dirname, '..', '..', '..', 'node_modules', 'better-sqlite3'));
  }
}

module.exports = {
  ActionMemoryStore,
  DEFAULT_PREVIEW_BYTES,
  POSITIVE_OUTCOMES,
  SCHEMA_VERSION,
  defaultActionMemoryArtifactsDir,
  defaultActionMemoryDbPath,
  defaultActionMemoryDir,
  migrateActionMemoryArtifactRepoKeys,
  normalizeAction,
  normalizeActionContext,
  scoreActionMemoryCandidate,
};
