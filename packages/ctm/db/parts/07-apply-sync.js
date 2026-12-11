const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const currentHosted = require('./06-current-hosted');



function _upsertSyncedEntityOnHandle(d, entry = {}) {
  const entityType = syncOutbox._hostedToken(entry.entityType || entry.entity_type || '', '');
  const entityId = syncOutbox._syncEntityId(entry.entityId || entry.entity_id || '');
  const originInstanceId = syncOutbox._hostedToken(entry.originInstanceId || entry.origin_instance_id || currentHosted._currentHostedInstanceId(), currentHosted._currentHostedInstanceId());
  const ownerInstanceId = syncOutbox._hostedToken(entry.currentOwnerInstanceId || entry.current_owner_instance_id || originInstanceId, originInstanceId);
  const status = syncOutbox._hostedToken(entry.syncStatus || entry.sync_status || 'synced', 'synced');
  if (!entityType || !entityId || !originInstanceId) return;
  d.prepare(`
    INSERT INTO synced_entities (
      entity_type, entity_id, origin_instance_id, current_owner_instance_id, sync_status, updated_at
    )
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(entity_type, origin_instance_id, entity_id) DO UPDATE SET
      current_owner_instance_id = COALESCE(NULLIF(excluded.current_owner_instance_id, ''), synced_entities.current_owner_instance_id),
      sync_status = excluded.sync_status,
      updated_at = datetime('now')
  `).run(entityType, entityId, originInstanceId, ownerInstanceId, status);
}

function _applySyncCtmSessionOnHandle(d, ctx = {}) {
  const sessionId = syncOutbox._syncEntityId(ctx.payload?.sessionId || ctx.payload?.session_id || ctx.entityId || '');
  if (!sessionId) return { materialized: false, error: 'missing_session_id' };
  const cols = syncOutbox._tableColumnsOnHandle(d, 'startup_tasks');
  if (!cols.has('ctm_session_id')) return { materialized: false, unsupported: true };
  if (ctx.op === 'delete') {
    const changes = d.prepare('DELETE FROM startup_tasks WHERE ctm_session_id = ?').run(sessionId).changes || 0;
    syncOutbox._recordSyncIdMapOnHandle(d, 'ctm_session', ctx.originInstanceId, ctx.entityId || sessionId, sessionId);
    return { materialized: changes > 0, localEntityId: sessionId, deleted: changes > 0 };
  }
  if (ctx.op !== 'complete' && ctx.op !== 'upsert') return { materialized: false, unsupported: true };
  const task = ctx.payload?.task && typeof ctx.payload.task === 'object' ? ctx.payload.task : {};
  const existing = d.prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId);
  const localInstanceId = currentHosted._currentHostedInstanceId();
  const ownerInstanceId = syncOutbox._hostedToken(ctx.currentOwnerInstanceId || task.current_owner_instance_id || task.currentOwnerInstanceId || ctx.originInstanceId, ctx.originInstanceId);
  const originInstanceId = syncOutbox._hostedToken(ctx.originInstanceId || task.origin_instance_id || task.originInstanceId || ctx.sourceInstanceId, ctx.sourceInstanceId);
  const incomingOwnedLocally = !ownerInstanceId || ownerInstanceId === localInstanceId;
  const existingOwnedLocally = currentHosted._syncRowIsLocal(existing || {}, localInstanceId);
  if (ctx.op === 'complete' && existing && existingOwnedLocally && !incomingOwnedLocally && ctx.sourceInstanceId !== localInstanceId) {
    syncOutbox._recordSyncIdMapOnHandle(d, 'ctm_session', originInstanceId, ctx.entityId || sessionId, sessionId);
    return { materialized: false, localEntityId: sessionId, skippedRemoteOwnerComplete: true };
  }
  // The ownership half of the same defect class as the
  // skippedRemoteOwnerComplete guard above: an op:'upsert' that names ANOTHER owner for a
  // row this host owns must not strip ownership. Ownership leaves this host only through the
  // explicit transfer path. Without this fence, a peer re-sending a row it
  // still lists flips a locally RUNNING session to status='parked' /
  // park_reason='remote-mirror' / current_owner_instance_id=<peer> while its PTY keeps
  // running, and exit bookkeeping then disagrees with the live process.
  if (ctx.op === 'upsert' && existing && existingOwnedLocally && !incomingOwnedLocally && ctx.sourceInstanceId !== localInstanceId) {
    syncOutbox._recordSyncPeerConflictOnHandle(d, {
      sourceInstanceId: ctx.sourceInstanceId,
      expectedSeq: ctx.seq || 0,
      actualSeq: ctx.seq || 0,
      reason: 'ownership_conflict',
      conflictKey: `ownership_conflict:ctm_session:${sessionId}:${ownerInstanceId}`,
      detail: JSON.stringify({
        entityType: 'ctm_session',
        entityId: ctx.entityId || sessionId,
        sessionId,
        incomingOwnerInstanceId: ownerInstanceId,
        localInstanceId,
      }),
    });
    syncOutbox._recordSyncIdMapOnHandle(d, 'ctm_session', originInstanceId, ctx.entityId || sessionId, sessionId);
    return { materialized: false, localEntityId: sessionId, skippedLocallyOwnedUpsert: true };
  }
  const nowIso = new Date().toISOString();
  const write = {};
  const set = (name, value) => { if (cols.has(name)) write[name] = value; };
  set('label', task.label ?? existing?.label ?? '');
  set('cmd', task.cmd ?? existing?.cmd ?? '');
  set('args', Array.isArray(task.args) ? JSON.stringify(task.args) : (task.args ?? existing?.args ?? '[]'));
  set('cwd', task.cwd ?? existing?.cwd ?? '');
  set('model_id', task.model_id ?? existing?.model_id ?? null);
  set('type', task.type ?? existing?.type ?? 'pty');
  set('chat_session_id', task.chat_session_id ?? existing?.chat_session_id ?? null);
  set('branch', task.branch ?? existing?.branch ?? null);
  set('worktree_path', task.worktree_path ?? task.worktreePath ?? existing?.worktree_path ?? null);
  set('agent_project_dir', task.agent_project_dir ?? task.agentProjectDir ?? existing?.agent_project_dir ?? null);
  set('claude_project_dir', task.claude_project_dir ?? task.claudeProjectDir ?? existing?.claude_project_dir ?? null);
  set('last_user_prompt_input_at', task.last_user_prompt_input_at ?? existing?.last_user_prompt_input_at ?? 0);
  set('attention_dismissed_at', task.attention_dismissed_at ?? existing?.attention_dismissed_at ?? 0);
  set('attention_dismissed_input_at', task.attention_dismissed_input_at ?? existing?.attention_dismissed_input_at ?? 0);
  set('last_meaningful_activity_at', task.last_meaningful_activity_at ?? task.lastMeaningfulActivityAt ?? existing?.last_meaningful_activity_at ?? 0);
  set('lifecycle_pinned', task.lifecycle_pinned ?? task.lifecyclePinned ?? existing?.lifecycle_pinned ?? 0);
  const requestedStatus = ctx.op === 'complete' ? 'exited' : (task.status ?? existing?.status ?? 'running');
  const mirrorStatus = requestedStatus === 'exited' ? 'exited' : 'parked';
  set('status', incomingOwnedLocally ? requestedStatus : mirrorStatus);
  set('exited_at', ctx.op === 'complete' ? (task.exited_at || nowIso) : (task.exited_at ?? existing?.exited_at ?? ''));
  set('last_heartbeat', task.last_heartbeat || nowIso);
  set('origin_instance_id', originInstanceId);
  set('current_owner_instance_id', ownerInstanceId);
  set('parked_at', task.parked_at ?? existing?.parked_at ?? '');
  set('park_reason', incomingOwnedLocally ? (task.park_reason ?? existing?.park_reason ?? '') : (task.park_reason || existing?.park_reason || 'remote-mirror'));
  set('workspace_logical_id', task.workspace_logical_id ?? existing?.workspace_logical_id ?? '');
  set('workspace_rel_path', task.workspace_rel_path ?? existing?.workspace_rel_path ?? '');
  set('content_generation', Math.max(1, Number(ctx.contentGeneration || task.content_generation || task.contentGeneration || 1) || 1));
  if (existing) {
    const names = Object.keys(write);
    if (names.length) d.prepare(`UPDATE startup_tasks SET ${names.map(name => `${name} = ?`).join(', ')} WHERE ctm_session_id = ?`).run(...names.map(name => write[name]), sessionId);
  } else {
    const names = ['ctm_session_id', ...Object.keys(write)];
    const values = [sessionId, ...Object.keys(write).map(name => write[name])];
    d.prepare(`INSERT INTO startup_tasks (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...values);
  }
  syncOutbox._recordSyncIdMapOnHandle(d, 'ctm_session', originInstanceId, ctx.entityId || sessionId, sessionId);
  return { materialized: true, localEntityId: sessionId };
}

function _applySyncOrderOnHandle(d, ctx = {}) {
  const entityType = ctx.entityType === 'folder_order' ? 'folder' : 'prompt';
  const table = entityType === 'folder' ? 'folders' : 'prompts';
  if (ctx.op !== 'reorder') return { materialized: false, unsupported: true };
  const orderedIds = Array.isArray(ctx.payload?.orderedIds || ctx.payload?.ordered_ids)
    ? (ctx.payload.orderedIds || ctx.payload.ordered_ids)
    : [];
  if (!orderedIds.length) return { materialized: false, localEntityId: ctx.entityId || '' };
  const stmt = d.prepare(`UPDATE ${table} SET sort_order = ? WHERE id = ?`);
  let changes = 0;
  for (let i = 0; i < orderedIds.length; i++) {
    const originId = syncOutbox._syncEntityId(orderedIds[i]);
    if (!originId) continue;
    const mapped = syncOutbox._getSyncLocalEntityIdOnHandle(d, entityType, ctx.originInstanceId, originId);
    const localId = mapped || (ctx.originInstanceId === currentHosted._currentHostedInstanceId() ? originId : '');
    if (!localId) continue;
    changes += stmt.run(i, syncOutbox._syncInteger(localId, 0)).changes || 0;
  }
  return { materialized: changes > 0, localEntityId: ctx.entityId || '', changes };
}

function _enqueueSyncOutboxOnHandle(d, entry = {}) {
  const sourceInstanceId = syncOutbox._hostedToken(entry.sourceInstanceId || entry.source_instance_id || currentHosted._currentHostedInstanceId(), '');
  const entityType = syncOutbox._hostedToken(entry.entityType || entry.entity_type || '', '');
  const entityId = String(entry.entityId || entry.entity_id || '').trim();
  const op = syncOutbox._hostedToken(entry.op || entry.operation || 'upsert', 'upsert');
  if (!sourceInstanceId) throw new Error('source_instance_id required');
  if (!entityType) throw new Error('entity_type required');
  if (!entityId) throw new Error('entity_id required');
  const operationId = currentHosted._syncOperationId({ ...entry, sourceInstanceId, entityType, entityId, op });
  const inputPayload = entry.payload && typeof entry.payload === 'object' ? entry.payload : {};
  const contentGeneration = entityType === 'ctm_session'
    ? Math.max(1, Number(entry.contentGeneration || entry.content_generation
      || inputPayload.contentGeneration || inputPayload.content_generation
      || writeLock._sessionContentGenerationOnHandle(d, entityId).generation) || 1)
    : 0;
  const payload = entityType === 'ctm_session'
    ? { ...inputPayload, contentGeneration, content_generation: contentGeneration }
    : inputPayload;
  const originInstanceId = syncOutbox._hostedToken(entry.originInstanceId || entry.origin_instance_id || payload.originInstanceId || payload.origin_instance_id || sourceInstanceId, sourceInstanceId);
  const ownerInstanceId = syncOutbox._hostedToken(entry.currentOwnerInstanceId || entry.current_owner_instance_id || payload.currentOwnerInstanceId || payload.current_owner_instance_id || sourceInstanceId, sourceInstanceId);
  const payloadText = syncOutbox._syncPayloadText(payload);
  // On a population-configured box the
  // legacy sync_outbox is a write-only table — its routes refuse with population_protocol_required and
  // the push loop is skipped — so the INSERT is dead write amplification. The synced-entity upsert and
  // the population-journal capture below are kept BYTE-IDENTICAL; only the INSERT is skipped. A box
  // with only CTM_SYNC_PEERS (no population assignment) is unchanged: _populationHistoryConfigured()
  // is false there and the INSERT runs exactly as before.
  const populationConfigured = syncOutbox._populationHistoryConfigured();
  const run = () => {
    if (!populationConfigured) {
      d.prepare(`
        INSERT INTO sync_outbox (
          operation_id, source_instance_id, entity_type, entity_id, op, payload,
          origin_instance_id, current_owner_instance_id, content_generation
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(operationId, sourceInstanceId, entityType, entityId, op, payloadText, originInstanceId, ownerInstanceId, contentGeneration);
    }
    _upsertSyncedEntityOnHandle(d, {
      entityType,
      entityId,
      originInstanceId,
      currentOwnerInstanceId: ownerInstanceId,
      syncStatus: op === 'delete' ? 'deleted' : 'pending',
    });
    // The SAME transaction that writes the legacy outbox also appends this box's
    // OWN entry to the population journal — every folder/prompt/session/setting/transcript producer
    // already funnels through here, so the new feed needs no second producer. The journal has its own
    // per-source sequence (never sync_outbox.seq) and is a NO-OP without an owner-pinned assignment.
    syncOutbox._capturePopulationHistoryOnHandle(d, {
      sourceInstanceId, entityType, entityId, op, payload, originInstanceId,
      currentOwnerInstanceId: ownerInstanceId, contentGeneration, operationId,
    });
  };
  if (d.inTransaction) run();
  else d.transaction(run)();
  if (populationConfigured) {
    // No sync_outbox row was written, so there is no seq to read back. Callers
    // (enqueueSyncOutbox's shadow recordWrite, the HTTP handoff responses) consume this row's shape and
    // read `seq`; return the SAME shape with seq 0 — no sync_outbox sequence is allocated — built
    // through _syncOutboxRow so the field set cannot drift from a real row.
    return syncOutbox._syncOutboxRow({
      seq: 0,
      operation_id: operationId,
      source_instance_id: sourceInstanceId,
      entity_type: entityType,
      entity_id: entityId,
      op,
      payload: payloadText,
      origin_instance_id: originInstanceId,
      current_owner_instance_id: ownerInstanceId,
      content_generation: contentGeneration,
      created_at: syncOutbox._sqliteNowText(),
      delivered_at: '',
    });
  }
  const row = d.prepare('SELECT * FROM sync_outbox WHERE operation_id = ?').get(operationId);
  return syncOutbox._syncOutboxRow(row);
}

function getSyncHighWaterMark(sourceInstanceId) {
  const d = writeLock.dbFor('sync_hwm'); // Was getDomainDb('core') — dbFor is the mandated resolver
  currentHosted._ensureHostedPrimarySchema(d);
  const source = syncOutbox._hostedToken(sourceInstanceId || '', '');
  if (!source) return 0;
  const row = d.prepare('SELECT last_seq FROM sync_hwm WHERE source_instance_id = ?').get(source);
  return Number(row?.last_seq || 0) || 0;
}

function listSyncOutbox(options = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = writeLock.dbFor('sync_outbox'); // Was getDomainDb('core')
  currentHosted._ensureHostedPrimarySchema(d);
  const afterSeq = Math.max(0, Number(options.afterSeq ?? options.after_seq ?? 0) || 0);
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 100) || 100));
  const includeDelivered = !!(options.includeDelivered || options.include_delivered);
  // A peer-identified read is served by THIS peer's own cursor, never
  // by the global `delivered_at` column — otherwise one consumer's ack hides rows from
  // another (a push-ack suppressing the pull worker, or vice versa). The caller passes its
  // own HWM as after_seq; `delivered_at` stays written for retention/prune, it just stops
  // being the visibility filter once we know who is reading. This is a READ (it runs on the
  // caller's handle, outside the db-owner worker): what the peer was served is recorded by
  // the caller through recordSyncOutboxServed, an owner mutation.
  const peerInstanceId = syncOutbox._hostedToken(options.peerInstanceId || options.peer_instance_id || '', '');
  const rows = (includeDelivered || peerInstanceId)
    ? d.prepare('SELECT * FROM sync_outbox WHERE seq > ? ORDER BY seq LIMIT ?').all(afterSeq, limit)
    : d.prepare("SELECT * FROM sync_outbox WHERE seq > ? AND COALESCE(delivered_at, '') = '' ORDER BY seq LIMIT ?").all(afterSeq, limit);
  const value = rows.map(syncOutbox._syncOutboxRow);
  S._settingsShadow.recordRead('listSyncOutbox', [options], value, { primaryStart });
  return value;
}

function getSyncOutboxDeliveredSeq(peerInstanceId) {
  const d = writeLock.dbFor('sync_outbox');
  currentHosted._ensureHostedPrimarySchema(d);
  const peer = syncOutbox._hostedToken(peerInstanceId || '', '');
  if (!peer) return 0;
  const row = d.prepare('SELECT last_delivered_seq FROM sync_outbox_peer_hwm WHERE peer_instance_id = ?').get(peer);
  return Math.max(0, Number(row?.last_delivered_seq || 0) || 0);
}

function getOpenSyncGapConflict(sourceInstanceId) {
  const d = writeLock.dbFor('sync_peer_conflicts'); // Was getDomainDb('core')
  currentHosted._ensureHostedPrimarySchema(d);
  const source = syncOutbox._hostedToken(sourceInstanceId || '', '');
  if (!source) return null;
  const row = d.prepare(`
    SELECT *
    FROM sync_peer_conflicts
    WHERE source_instance_id = ? AND reason = 'sync_gap' AND status = 'open'
    ORDER BY last_seen_at DESC, created_at DESC, id DESC
    LIMIT 1
  `).get(source);
  if (!row) return null;
  return {
    sourceInstanceId: row.source_instance_id,
    source_instance_id: row.source_instance_id,
    expectedSeq: Number(row.expected_seq || 0) || 0,
    expected_seq: Number(row.expected_seq || 0) || 0,
    actualSeq: Number(row.actual_seq || 0) || 0,
    actual_seq: Number(row.actual_seq || 0) || 0,
    reason: row.reason || '',
    detail: row.detail || '',
    status: row.status || 'open',
    occurrences: Number(row.occurrences || 0) || 0,
    lastSeenAt: row.last_seen_at || row.created_at || '',
    last_seen_at: row.last_seen_at || row.created_at || '',
    createdAt: row.created_at || '',
    created_at: row.created_at || '',
  };
}

function _syncEntityLastShippedAtOnHandle(d, entityType, entityId, originInstanceId = '') {
  const type = syncOutbox._hostedToken(entityType || '', '');
  const id = syncOutbox._syncEntityId(entityId);
  const origin = syncOutbox._hostedToken(originInstanceId || currentHosted._currentHostedInstanceId(), '');
  if (!type || !id) return '';
  const outbox = d.prepare(`
    SELECT created_at
    FROM sync_outbox
    WHERE entity_type = ? AND entity_id = ? AND op != 'delete'
    ORDER BY seq DESC
    LIMIT 1
  `).get(type, id);
  let latest = syncOutbox._normalizeSqliteTimestamp(outbox?.created_at || '');
  if (writeLock._tableExists('synced_entities')) {
    const shipped = d.prepare(`
      SELECT updated_at
      FROM synced_entities
      WHERE entity_type = ? AND entity_id = ? AND origin_instance_id = ?
      LIMIT 1
    `).get(type, id, origin);
    const durable = syncOutbox._normalizeSqliteTimestamp(shipped?.updated_at || '');
    if (durable && (!latest || durable > latest)) latest = durable;
  }
  return latest;
}

function validateSyncEntries(options = {}) {
  const d = writeLock.dbFor('sync_outbox'); // Was getDb() — _sessionReplicaOwnedLocallyOnHandle needs core ctm_sessions/startup_tasks
  currentHosted._ensureHostedPrimarySchema(d);
  const sourceInstanceId = syncOutbox._hostedToken(options.sourceInstanceId || options.source_instance_id || '', '');
  if (!sourceInstanceId) throw new Error('source_instance_id required');
  return currentHosted._normalizeAndValidateSyncBatchOnHandle(d, {
    sourceInstanceId,
    entries: Array.isArray(options.entries) ? options.entries : [],
    snapshot: options.snapshot === true,
    snapshotSeq: options.snapshotSeq || options.snapshot_seq || 0,
  });
}

function getSessionContentGeneration(sessionId) {
  const d = writeLock.dbFor('sync_session_generation_keys'); // Was getDb() (inert now — _sessionContentGenerationOnHandle resolves per table)
  currentHosted._ensureHostedPrimarySchema(d);
  const state = writeLock._sessionContentGenerationOnHandle(d, sessionId);
  return {
    sessionId: syncOutbox._syncEntityId(sessionId),
    session_id: syncOutbox._syncEntityId(sessionId),
    contentGeneration: state.generation,
    content_generation: state.generation,
    fenced: state.fenced,
  };
}

function _createTablesInner() {
  // Schema creation is routed per domain. This blob
  // used to be one unconditional `db.exec()` against the base handle mixing 'core' and
  // 'telemetry' tables — post-flip, that resurrects an empty stub of a flipped table in
  // the base file (Gate 4 violation). Split into per-domain ensureTableSchema() calls
  // (every statement already carries IF NOT EXISTS, so this is a pure regrouping — the
  // resulting schema is identical either way; only the routing target changes). Flag
  // off / pre-flip: every dbFor() call below resolves to the same base handle `db` did,
  // so this is byte-identical to the prior single-blob form.
  writeLock.ensureTableSchema('settings', `
    -- Settings (key-value store)
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  writeLock.ensureTableSchema('session_diagnostics', `
    -- Durable session diagnostics for post-restart debugging.
    CREATE TABLE IF NOT EXISTS session_diagnostics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      event TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_session_diagnostics_session_created
      ON session_diagnostics(session_id, created_at DESC, id DESC);

    -- Permission audit log (from session parsing) — telemetry, same domain as
    -- session_diagnostics above, so shares this call.
    CREATE TABLE IF NOT EXISTS permission_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL DEFAULT '',
      action_taken TEXT NOT NULL DEFAULT '',
      timestamp TEXT DEFAULT (datetime('now')),
      UNIQUE(session_id, action_taken)
    );
    CREATE INDEX IF NOT EXISTS idx_permission_log_session ON permission_log(session_id);
  `);

  // Existing core databases may predate the durable-controller checkpoint
  // fields, so creation and additive migration share one idempotent path.
  writeLock._safeAlterAddColumn('ctm_runtime_goals', "progress_fingerprint TEXT NOT NULL DEFAULT ''");
  writeLock._safeAlterAddColumn('ctm_runtime_goals', 'attempt_budget INTEGER');
  writeLock._safeAlterAddColumn('ctm_runtime_goals', 'deadline_at_ms INTEGER');
  writeLock._safeAlterAddColumn('ctm_runtime_goals', "lease_token TEXT NOT NULL DEFAULT ''");
  // Bounded auto-redrive: a goal blocked by a transient (recoverable) provider
  // failure re-admits itself the next time anything drives it, instead of requiring
  // an explicit user Resume. No backfill — existing rows get the column defaults.
  writeLock._safeAlterAddColumn('ctm_runtime_goals', 'redrive_attempts INTEGER NOT NULL DEFAULT 0');
  writeLock._safeAlterAddColumn('ctm_runtime_goals', 'next_redrive_at_ms INTEGER');
  writeLock._safeAlterAddColumn('ctm_runtime_goal_attempts', "result_json TEXT NOT NULL DEFAULT '{}'");
  writeLock._safeAlterAddColumn('ctm_runtime_goal_attempts', 'contract_version INTEGER NOT NULL DEFAULT 1');
  writeLock._safeAlterAddColumn('ctm_runtime_goal_attempts', "start_revision_identity_json TEXT NOT NULL DEFAULT '{}'");
  writeLock._safeAlterAddColumn('ctm_runtime_goal_attempts', "end_revision_identity_json TEXT NOT NULL DEFAULT '{}'");
  writeLock._safeAlterAddColumn('ctm_runtime_goal_events', "idempotency_auth_hash TEXT NOT NULL DEFAULT ''");

  writeLock.ensureTableSchema('prompts', `
    -- Folders for organizing prompts
    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      parent_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
      color TEXT DEFAULT '#7aa2f7',
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- Prompts
    CREATE TABLE IF NOT EXISTS prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      content_html TEXT NOT NULL DEFAULT '',
      folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
      context_type TEXT DEFAULT 'general',
      tags TEXT DEFAULT '[]',
      is_template INTEGER DEFAULT 0,
      template_vars TEXT DEFAULT '[]',
      starred INTEGER DEFAULT 0,
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- Prompt versions (history)
    CREATE TABLE IF NOT EXISTS prompt_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prompt_id INTEGER NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      content_html TEXT NOT NULL DEFAULT '',
      tags TEXT DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now')),
      message TEXT DEFAULT ''
    );

    -- Images (stored as blobs or file references)
    CREATE TABLE IF NOT EXISTS images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prompt_id INTEGER REFERENCES prompts(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      mime_type TEXT DEFAULT 'image/png',
      file_path TEXT NOT NULL,
      annotations TEXT DEFAULT '[]',
      width INTEGER,
      height INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS terminal_draft_images (
      attachment_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      owner_host_instance_id TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'token',
      provider_ordinal INTEGER NOT NULL DEFAULT 0,
      observed_provider_ordinal INTEGER,
      provider_label TEXT NOT NULL DEFAULT '',
      working_path TEXT NOT NULL,
      current_image_id INTEGER REFERENCES images(id) ON DELETE SET NULL,
      current_filename TEXT NOT NULL,
      current_hash TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'image/png',
      revision INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL DEFAULT 'ready',
      state_version INTEGER NOT NULL DEFAULT 0 CHECK(state_version >= 0),
      client_request_id TEXT NOT NULL DEFAULT '',
      delivery_attempt_id TEXT NOT NULL DEFAULT '',
      state_reason TEXT NOT NULL DEFAULT '',
      delivery_confirmed_at TEXT,
      submitted_input_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      frozen_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_terminal_draft_images_session
      ON terminal_draft_images(session_id, created_at, attachment_id);
    CREATE INDEX IF NOT EXISTS idx_terminal_draft_images_retention
      ON terminal_draft_images(state, updated_at);

    CREATE TABLE IF NOT EXISTS terminal_draft_image_revisions (
      attachment_id TEXT NOT NULL REFERENCES terminal_draft_images(attachment_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      image_id INTEGER REFERENCES images(id) ON DELETE SET NULL,
      filename TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (attachment_id, revision)
    );

    CREATE TABLE IF NOT EXISTS media_journal_applied (
      journal_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      attachment_id TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 0,
      image_id INTEGER,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_media_journal_applied_kind_attachment
      ON media_journal_applied(kind, attachment_id);

    CREATE TABLE IF NOT EXISTS media_upload_requests (
      request_id TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Prompt chains
    CREATE TABLE IF NOT EXISTS chains (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- Chain nodes (steps in a chain)
    CREATE TABLE IF NOT EXISTS chain_nodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      prompt_id INTEGER REFERENCES prompts(id) ON DELETE SET NULL,
      node_type TEXT DEFAULT 'prompt',
      position_x REAL DEFAULT 0,
      position_y REAL DEFAULT 0,
      config TEXT DEFAULT '{}',
      sort_order INTEGER DEFAULT 0
    );

    -- Chain edges (connections between nodes)
    CREATE TABLE IF NOT EXISTS chain_edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      from_node_id INTEGER NOT NULL REFERENCES chain_nodes(id) ON DELETE CASCADE,
      to_node_id INTEGER NOT NULL REFERENCES chain_nodes(id) ON DELETE CASCADE,
      condition TEXT DEFAULT '',
      label TEXT DEFAULT ''
    );

    -- Prompt usage tracking
    CREATE TABLE IF NOT EXISTS prompt_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prompt_id INTEGER NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
      session_id TEXT,
      used_at TEXT DEFAULT (datetime('now')),
      result TEXT DEFAULT '',
      effectiveness_score REAL
    );

    -- Permission rules
    CREATE TABLE IF NOT EXISTS permission_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool_name TEXT NOT NULL,
      pattern TEXT DEFAULT '*',
      action TEXT DEFAULT 'ask',
      project_path TEXT DEFAULT '*',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(tool_name, pattern, project_path)
    );

    -- Prompt templates
    CREATE TABLE IF NOT EXISTS templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      content_html TEXT NOT NULL DEFAULT '',
      variables TEXT DEFAULT '[]',
      category TEXT DEFAULT 'general',
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- Create indexes
    CREATE INDEX IF NOT EXISTS idx_prompts_folder ON prompts(folder_id);
    CREATE INDEX IF NOT EXISTS idx_prompts_context ON prompts(context_type);
    CREATE INDEX IF NOT EXISTS idx_prompts_updated ON prompts(updated_at);
    CREATE INDEX IF NOT EXISTS idx_prompt_versions_prompt ON prompt_versions(prompt_id);
    CREATE INDEX IF NOT EXISTS idx_images_prompt ON images(prompt_id);
    CREATE INDEX IF NOT EXISTS idx_chain_nodes_chain ON chain_nodes(chain_id);
    CREATE INDEX IF NOT EXISTS idx_chain_edges_chain ON chain_edges(chain_id);
    CREATE INDEX IF NOT EXISTS idx_prompt_usage_prompt ON prompt_usage(prompt_id);

    -- Runtime work/task control plane. This table stores lightweight task
    -- metadata only; heavy stdout/tool output stays in provider JSONL,
    -- scrollback chunks, or per-runtime artifacts.
    CREATE TABLE IF NOT EXISTS runtime_tasks (
      task_id TEXT PRIMARY KEY,
      ctm_session_id TEXT NOT NULL,
      agent_session_id TEXT DEFAULT '',
      origin_instance_id TEXT DEFAULT '',
      turn_id TEXT DEFAULT '',
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      foreground_state TEXT DEFAULT 'foreground',
      provider TEXT DEFAULT '',
      model TEXT DEFAULT '',
      worker_scope TEXT DEFAULT '',
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_tasks_session_status ON runtime_tasks(ctm_session_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runtime_tasks_agent ON runtime_tasks(agent_session_id, updated_at DESC);
  `);

  // session_message_exclusions is retired (v23 — lib/migrations/v23-retire-session-message-rows.js
  // drops it). Do NOT recreate it here; ensureTableSchema() refuses any
  // CTM_RETIRED_HISTORY_TABLES name (see below), and re-adding this DDL is exactly the
  // resurrection a test caught: a boot after v23 re-created the table, which the next
  // marker inspection then reported as prohibited_schema and re-ran the whole migration.

  writeLock._safeAlterAddColumn('terminal_draft_images', "client_request_id TEXT NOT NULL DEFAULT ''");
  writeLock._safeAlterAddColumn('terminal_draft_images', "delivery_attempt_id TEXT NOT NULL DEFAULT ''");
  writeLock._safeAlterAddColumn('terminal_draft_images', "state_reason TEXT NOT NULL DEFAULT ''");
  writeLock._safeAlterAddColumn('terminal_draft_images', 'delivery_confirmed_at TEXT');
  writeLock._safeAlterAddColumn('media_journal_applied', 'image_id INTEGER');
  writeLock.ensureTableSchema('terminal_draft_images', `
    CREATE UNIQUE INDEX IF NOT EXISTS idx_terminal_draft_images_client_request
      ON terminal_draft_images(session_id, client_request_id)
      WHERE client_request_id != ''
  `);
  try {
    S.markLegacyRowStoreUpgradeCompleteIfAbsent(syncOutbox.getDb());
  } catch (error) {
    if (S.classifySqliteError(error) === 'sqlite_schema_exists') {
      syncOutbox._expectedSqlite('legacy-row-store-upgrade-marker:exists');
    } else {
      syncOutbox._reportDbError('legacy-row-store-upgrade-marker', error);
    }
  }
  // ensureRuntimeKernelTables used to run
  // here, at _runMigrationsInner's call site below, AND post-ladder in
  // migrateSchemaIfNeeded() — 3x per boot for the same idempotent DDL. It now runs
  // exactly once per boot, via the migration runner's ensures catalog (see
  // migrateSchemaIfNeeded()).
  S.conversationStoreV2.ensureConversationStoreV2(syncOutbox.getDb());
  S.memdaHistoryCutoverV2.ensureMemdaHistoryCutoverV2(syncOutbox.getDb());
  currentHosted._ensureHostedPrimarySchema(S.db);
}

// Wrapper — bypass + invalidate the _tableExists memo across the whole DDL pass.
function createTables() {
  syncOutbox._enterSchemaMutation();
  try { _createTablesInner(); } finally { syncOutbox._exitSchemaMutation(); }
}
exports._upsertSyncedEntityOnHandle = _upsertSyncedEntityOnHandle;
exports._applySyncCtmSessionOnHandle = _applySyncCtmSessionOnHandle;
exports._applySyncOrderOnHandle = _applySyncOrderOnHandle;
exports._enqueueSyncOutboxOnHandle = _enqueueSyncOutboxOnHandle;
exports.getSyncHighWaterMark = getSyncHighWaterMark;
exports.listSyncOutbox = listSyncOutbox;
exports.getSyncOutboxDeliveredSeq = getSyncOutboxDeliveredSeq;
exports.getOpenSyncGapConflict = getOpenSyncGapConflict;
exports._syncEntityLastShippedAtOnHandle = _syncEntityLastShippedAtOnHandle;
exports.validateSyncEntries = validateSyncEntries;
exports.getSessionContentGeneration = getSessionContentGeneration;
exports._createTablesInner = _createTablesInner;
exports.createTables = createTables;
