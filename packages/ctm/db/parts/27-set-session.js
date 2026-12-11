const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const currentHosted = require('./06-current-hosted');
const applySync = require('./07-apply-sync');
const recordSync = require('./14-record-sync');
const { titleRankSql, INCOMING_RANK_SQL } = require('../../lib/session-title/policy');



function upsertAgentSessionIdentity(agentSessionId, data = {}) {
  if (!agentSessionId) return;
  // agent_sessions is CORE — flip-aware handle, not the firehose/base getDb(). A raw getDb()
  // here throws `no such table: agent_sessions` once a domain has flipped (see
  // getForkForDesktopUuid just below, which already gets this right via getDomainDb('core')).
  const d = writeLock.dbFor('agent_sessions');
  if (data.projectPath) {
    data = { ...data, projectPath: syncOutbox.resolveGitRoot(data.projectPath) };
  }
  const normalizedIdentity = syncOutbox._normalizeAgentSessionIdentity({ ...data, agentSessionId });
  const agentId = normalizedIdentity.agentSessionId || String(agentSessionId || '').trim();
  if (!agentId) return;
  const provider = normalizedIdentity.provider || data.provider || '';
  const lineage = syncOutbox._normalizeAgentThreadLineage(data, normalizedIdentity);
  const hostedInstanceId = currentHosted._currentHostedInstanceId();
  const params = {
    agent_session_id: agentId,
    ctm_session_id: data.ctmSessionId || data.ctm_session_id || null,
    origin_instance_id: syncOutbox._hostedToken(data.originInstanceId || data.origin_instance_id || hostedInstanceId, hostedInstanceId),
    provider,
    model_provider: data.modelProvider || data.model_provider || '',
    provider_resume_id: normalizedIdentity.providerResumeId || data.providerResumeId || data.provider_resume_id || '',
    project_path: data.projectPath || '',
    jsonl_path: data.jsonlPath || data.jsonl_path || '',
    title: data.title || '',
    first_message: data.firstMessage || data.first_message || '',
    last_user_content: data.lastUserContent || data.last_user_content || '',
    first_assistant_text: data.firstAssistantText || data.first_assistant_text || '',
    rename_name: data.renameName || data.rename_name || '',
    file_size: data.fileSize || data.file_size || 0,
    import_parser_version: Number(data.importParserVersion || data.import_parser_version || 0) || 0,
    compact_bak_size: Number(data.compactBakSize || data.compact_bak_size || 0) || 0,
    tokens_total: data.tokensTotal ?? data.tokens_total ?? null,
    tokens_ctx: data.tokensCtx ?? data.tokens_ctx ?? null,
    tokens_window: data.tokensWindow ?? data.tokens_window ?? null,
    tokens_exact: Number(data.tokensExact ?? data.tokens_exact ?? 0) || 0,
    tokens_breakdown: data.tokensBreakdown ?? data.tokens_breakdown ?? null,
    tokens_updated_at: data.tokensUpdatedAt || data.tokens_updated_at || '',
    modified_at: data.modifiedAt || data.modified_at || '',
    hostname: data.hostname || '',
    model: data.model || '',
    git_branch: data.gitBranch || data.git_branch || '',
    user_msg_count: data.userMsgCount || data.user_msg_count || 0,
    slug: data.slug || '',
    thread_source: lineage.thread_source,
    parent_agent_session_id: lineage.parent_agent_session_id,
    agent_nickname: lineage.agent_nickname,
    agent_role: lineage.agent_role,
    forked_from_desktop_uuid: data.forkedFromDesktopUuid || data.forked_from_desktop_uuid || '',
  };
  d.prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, origin_instance_id, provider, model_provider, provider_resume_id, project_path, jsonl_path, title,
      first_message, last_user_content, first_assistant_text, rename_name, file_size, import_parser_version, compact_bak_size,
          tokens_total, tokens_ctx, tokens_window, tokens_exact, tokens_breakdown, tokens_updated_at,
          modified_at, hostname, model, git_branch, user_msg_count, slug,
      thread_source, parent_agent_session_id, agent_nickname, agent_role, forked_from_desktop_uuid)
    VALUES (@agent_session_id, @ctm_session_id, @origin_instance_id, @provider, @model_provider, @provider_resume_id, @project_path, @jsonl_path, @title,
      @first_message, @last_user_content, @first_assistant_text, @rename_name, @file_size, @import_parser_version, @compact_bak_size,
          @tokens_total, @tokens_ctx, @tokens_window, @tokens_exact, @tokens_breakdown, @tokens_updated_at,
          @modified_at, @hostname, @model, @git_branch, @user_msg_count, @slug,
      @thread_source, @parent_agent_session_id, @agent_nickname, @agent_role, @forked_from_desktop_uuid)
    ON CONFLICT(agent_session_id) DO UPDATE SET
      ctm_session_id = COALESCE(agent_sessions.ctm_session_id, excluded.ctm_session_id),
      origin_instance_id = CASE
        WHEN COALESCE(agent_sessions.origin_instance_id, '') = '' THEN excluded.origin_instance_id
        ELSE agent_sessions.origin_instance_id
      END,
      provider = COALESCE(NULLIF(excluded.provider, ''), agent_sessions.provider),
      model_provider = COALESCE(NULLIF(excluded.model_provider, ''), agent_sessions.model_provider),
      provider_resume_id = COALESCE(NULLIF(excluded.provider_resume_id, ''), agent_sessions.provider_resume_id),
      project_path = COALESCE(NULLIF(excluded.project_path, ''), agent_sessions.project_path),
      jsonl_path = COALESCE(NULLIF(excluded.jsonl_path, ''), agent_sessions.jsonl_path),
      title = COALESCE(NULLIF(excluded.title, ''), agent_sessions.title),
      first_message = COALESCE(NULLIF(excluded.first_message, ''), agent_sessions.first_message),
      last_user_content = COALESCE(NULLIF(excluded.last_user_content, ''), agent_sessions.last_user_content),
      first_assistant_text = COALESCE(NULLIF(excluded.first_assistant_text, ''), agent_sessions.first_assistant_text),
      rename_name = COALESCE(NULLIF(excluded.rename_name, ''), agent_sessions.rename_name),
      file_size = CASE WHEN excluded.file_size > 0 THEN excluded.file_size ELSE agent_sessions.file_size END,
      import_parser_version = CASE WHEN excluded.import_parser_version > 0 THEN excluded.import_parser_version ELSE agent_sessions.import_parser_version END,
      compact_bak_size = CASE WHEN excluded.compact_bak_size > 0 THEN excluded.compact_bak_size ELSE agent_sessions.compact_bak_size END,
      tokens_total = CASE
        WHEN excluded.tokens_total IS NULL THEN agent_sessions.tokens_total
        WHEN excluded.tokens_exact = 1 OR agent_sessions.tokens_exact IS NOT 1 THEN excluded.tokens_total
        ELSE agent_sessions.tokens_total
      END,
      tokens_ctx = CASE
        WHEN excluded.tokens_total IS NULL THEN agent_sessions.tokens_ctx
        WHEN excluded.tokens_exact = 1 OR agent_sessions.tokens_exact IS NOT 1 THEN excluded.tokens_ctx
        ELSE agent_sessions.tokens_ctx
      END,
      tokens_window = CASE
        WHEN excluded.tokens_total IS NULL THEN agent_sessions.tokens_window
        WHEN excluded.tokens_window IS NULL OR excluded.tokens_window <= 0 THEN agent_sessions.tokens_window
        WHEN excluded.tokens_exact = 1 OR agent_sessions.tokens_exact IS NOT 1 THEN excluded.tokens_window
        ELSE agent_sessions.tokens_window
      END,
      tokens_exact = CASE
        WHEN excluded.tokens_total IS NULL THEN agent_sessions.tokens_exact
        WHEN excluded.tokens_exact = 1 OR agent_sessions.tokens_exact IS NOT 1 THEN excluded.tokens_exact
        ELSE agent_sessions.tokens_exact
      END,
      tokens_breakdown = CASE
        WHEN excluded.tokens_total IS NULL THEN agent_sessions.tokens_breakdown
        WHEN excluded.tokens_exact = 1 OR agent_sessions.tokens_exact IS NOT 1 THEN excluded.tokens_breakdown
        ELSE agent_sessions.tokens_breakdown
      END,
      tokens_updated_at = CASE
        WHEN excluded.tokens_total IS NOT NULL AND (excluded.tokens_exact = 1 OR agent_sessions.tokens_exact IS NOT 1)
        THEN COALESCE(NULLIF(excluded.tokens_updated_at, ''), datetime('now'))
        ELSE agent_sessions.tokens_updated_at
      END,
      modified_at = CASE
        WHEN excluded.modified_at IS NULL OR excluded.modified_at = '' THEN agent_sessions.modified_at
        WHEN agent_sessions.modified_at IS NULL OR agent_sessions.modified_at = '' THEN excluded.modified_at
        WHEN excluded.modified_at > agent_sessions.modified_at THEN excluded.modified_at
        ELSE agent_sessions.modified_at
      END,
      hostname = COALESCE(NULLIF(excluded.hostname, ''), agent_sessions.hostname),
      model = COALESCE(NULLIF(excluded.model, ''), agent_sessions.model),
      git_branch = COALESCE(NULLIF(excluded.git_branch, ''), agent_sessions.git_branch),
      user_msg_count = CASE WHEN excluded.user_msg_count > 0 THEN excluded.user_msg_count ELSE agent_sessions.user_msg_count END,
      slug = COALESCE(NULLIF(excluded.slug, ''), agent_sessions.slug),
      thread_source = COALESCE(NULLIF(excluded.thread_source, ''), agent_sessions.thread_source),
      parent_agent_session_id = COALESCE(NULLIF(excluded.parent_agent_session_id, ''), agent_sessions.parent_agent_session_id),
      agent_nickname = COALESCE(NULLIF(excluded.agent_nickname, ''), agent_sessions.agent_nickname),
      agent_role = COALESCE(NULLIF(excluded.agent_role, ''), agent_sessions.agent_role),
      forked_from_desktop_uuid = COALESCE(NULLIF(excluded.forked_from_desktop_uuid, ''), agent_sessions.forked_from_desktop_uuid),
      updated_at = datetime('now')
  `).run(params);
}

function _applySyncDomainEntryOnHandle(d, ctx = {}) {
  switch (ctx.entityType) {
    case 'folder':
      return syncOutbox._applySyncFolderOnHandle(d, ctx);
    case 'prompt':
      return syncOutbox._applySyncPromptOnHandle(d, ctx);
    case 'folder_order':
    case 'prompt_order':
      return applySync._applySyncOrderOnHandle(d, ctx);
    case 'setting':
      return writeLock._applySyncSettingOnHandle(d, ctx);
    case 'ctm_session':
      return applySync._applySyncCtmSessionOnHandle(d, ctx);
    case 'transcript_file':
    case 'transcript_manifest':
      // The transcript-file copy is REMOVED. No code ships a transcript file, a transcript chunk or a
      // transcript manifest between machines. A not-yet-upgraded peer may still send one, so the
      // entry is ACKNOWLEDGED (the caller treats a non-`unsupported`/non-`error` result as applied and
      // advances its cursor, draining the peer's outbox) and DROPPED: no file, no `.part`, no
      // `ctm_sessions`/`agent_sessions` row and no `sync_transcript_replicas` row is written. Nothing
      // is ever deleted (never unlink a real transcript or a sync-inbox partial).
      return { materialized: false, retired: 'transcript_copy_removed' };
    default:
      return { materialized: false, unsupported: true };
  }
}

function applySyncSnapshot(options = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = writeLock.dbFor('sync_outbox'); // Was getDb()
  currentHosted._ensureHostedPrimarySchema(d);
  const sourceInstanceId = syncOutbox._hostedToken(options.sourceInstanceId || options.source_instance_id || '', '');
  if (!sourceInstanceId) throw new Error('source_instance_id required');
  const localInstanceId = currentHosted._currentHostedInstanceId();
  if (sourceInstanceId === localInstanceId && !options.allowSelfApply && !options.allow_self_apply) {
    throw new Error('sync_self_apply_rejected');
  }
  const entries = Array.isArray(options.entries) ? options.entries : [];
  const resetHwmTo = Math.max(0, Number(options.resetHwmTo ?? options.reset_hwm_to ?? options.snapshotSeq ?? options.snapshot_seq ?? 0) || 0);
  const validation = currentHosted._normalizeAndValidateSyncBatchOnHandle(d, {
    sourceInstanceId,
    entries,
    snapshot: true,
    snapshotSeq: resetHwmTo,
  });
  if (!validation.ok) {
    return {
      ok: false,
      sourceInstanceId,
      source_instance_id: sourceInstanceId,
      applied: 0,
      skipped: entries.length,
      resetHwmTo,
      reset_hwm_to: resetHwmTo,
      conflict: {
        reason: validation.reason,
        entityType: validation.entityType || '',
        entityId: validation.entityId || '',
        contentGeneration: validation.contentGeneration || 0,
        currentGeneration: validation.currentGeneration || 0,
      },
      results: [],
    };
  }
  const results = [];
  const txn = d.transaction(() => {
    const replacedSessions = new Set();
    for (const entry of validation.entries) {
      const {
        operationId, entityType, entityId, op, payload, originInstanceId,
        currentOwnerInstanceId: ownerInstanceId, contentGeneration, currentGeneration,
      } = entry;
      if (entityType === 'ctm_session' && contentGeneration > currentGeneration && !replacedSessions.has(entityId)) {
        currentHosted._discardStaleSessionReplicaOnHandle(d, entityId, sourceInstanceId);
        replacedSessions.add(entityId);
      }
      const insert = d.prepare(`
        INSERT OR IGNORE INTO sync_applied (source_instance_id, operation_id, sync_seq, applied_at)
        VALUES (?, ?, ?, datetime('now'))
      `).run(sourceInstanceId, operationId, resetHwmTo);
      const duplicate = (insert.changes || 0) === 0;
      let materialized = null;
      if (!duplicate) {
        materialized = _applySyncDomainEntryOnHandle(d, {
          sourceInstanceId,
          seq: resetHwmTo,
          operationId,
          entityType,
          entityId,
          op,
          payload,
          originInstanceId,
          currentOwnerInstanceId: ownerInstanceId,
          contentGeneration,
        });
        applySync._upsertSyncedEntityOnHandle(d, {
          entityType,
          entityId,
          originInstanceId,
          currentOwnerInstanceId: ownerInstanceId,
          syncStatus: op === 'delete' ? 'deleted' : 'synced',
        });
        if (entityType === 'ctm_session') {
          writeLock._writeSessionContentGenerationOnHandle(d, entityId, contentGeneration, { fenced: false });
        }
      }
      results.push({
        operationId, entityType, entityId, contentGeneration,
        applied: !duplicate, duplicate, ...(materialized || {}),
      });
    }
    if (resetHwmTo > 0) {
      d.prepare(`
        INSERT INTO sync_hwm (source_instance_id, last_seq, updated_at)
        VALUES (?, ?, datetime('now'))
        ON CONFLICT(source_instance_id) DO UPDATE SET
          last_seq = excluded.last_seq,
          updated_at = datetime('now')
      `).run(sourceInstanceId, resetHwmTo);
    }
    d.prepare(`
      UPDATE sync_peer_conflicts
      SET status = 'resolved', resolved_at = datetime('now'), last_seen_at = datetime('now')
      WHERE source_instance_id = ? AND status = 'open'
    `).run(sourceInstanceId);
  });
  txn();
  if (entries.length || resetHwmTo > 0) recordSync.flushWal();
  const applied = results.filter((row) => row.applied).length;
  const value = { ok: true, sourceInstanceId, source_instance_id: sourceInstanceId, applied, skipped: results.length - applied, resetHwmTo, reset_hwm_to: resetHwmTo, results };
  S._settingsShadow.recordWrite('applySyncSnapshot', [options], { primaryStart });
  return value;
}

function applySyncEntries(options = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = writeLock.dbFor('sync_outbox'); // Was getDb()
  currentHosted._ensureHostedPrimarySchema(d);
  const sourceInstanceId = syncOutbox._hostedToken(options.sourceInstanceId || options.source_instance_id || '', '');
  const entries = Array.isArray(options.entries) ? [...options.entries] : [];
  if (!sourceInstanceId) throw new Error('source_instance_id required');
  const localInstanceId = currentHosted._currentHostedInstanceId();
  if (sourceInstanceId === localInstanceId && !options.allowSelfApply && !options.allow_self_apply) {
    throw new Error('sync_self_apply_rejected');
  }
  const results = [];
  if (options.enforceContinuity || options.enforce_continuity) {
    entries.sort((a, b) => (Number(a.seq || a.sync_seq || 0) || 0) - (Number(b.seq || b.sync_seq || 0) || 0));
    let expected = applySync.getSyncHighWaterMark(sourceInstanceId) + 1;
    const firstNew = entries.find((raw) => (Number(raw.seq || raw.sync_seq || 0) || 0) >= expected);
    const actual = Number(firstNew?.seq || firstNew?.sync_seq || 0) || 0;
    if (firstNew && actual > expected) {
      recordSync.recordSyncPeerConflict({
        sourceInstanceId,
        expectedSeq: expected,
        actualSeq: actual,
        reason: 'sync_gap',
        conflictKey: `sync_gap:${sourceInstanceId}:${expected}`,
        detail: `expected seq ${expected}, got ${actual}`,
      });
      return {
        ok: false,
        sourceInstanceId,
        source_instance_id: sourceInstanceId,
        applied: 0,
        skipped: entries.length,
        conflict: { reason: 'sync_gap', expectedSeq: expected, actualSeq: actual },
        results,
      };
    }
  }
  const validation = currentHosted._normalizeAndValidateSyncBatchOnHandle(d, {
    sourceInstanceId,
    entries,
    snapshot: false,
  });
  if (!validation.ok) {
    return {
      ok: false,
      sourceInstanceId,
      source_instance_id: sourceInstanceId,
      applied: 0,
      skipped: entries.length,
      conflict: {
        reason: validation.reason,
        seq: validation.seq || 0,
        entityType: validation.entityType || '',
        entityId: validation.entityId || '',
        contentGeneration: validation.contentGeneration || 0,
        currentGeneration: validation.currentGeneration || 0,
      },
      results,
    };
  }
  const txn = d.transaction(() => {
    for (const entry of validation.entries) {
      const {
        seq, operationId, entityType, entityId, op, payload, originInstanceId,
        currentOwnerInstanceId: ownerInstanceId, contentGeneration,
      } = entry;
      const insert = d.prepare(`
        INSERT OR IGNORE INTO sync_applied (source_instance_id, operation_id, sync_seq, applied_at)
        VALUES (?, ?, ?, datetime('now'))
      `).run(sourceInstanceId, operationId, seq);
      const duplicate = (insert.changes || 0) === 0;
      let materialized = null;
      // An entry that materialises NOTHING (`unsupported:true` from an
      // unknown entityType / unhandled op, or a handler `error`) used to be counted
      // `applied: !duplicate`, advance sync_hwm and be pruned as delivered — silent permanent
      // data loss for any entity type this build does not understand. Such an entry now:
      //   * does not advance sync_hwm (the sender retries from the same offset),
      //   * is not counted applied,
      //   * records a sync_peer_conflicts row (reason `unsupported_entity`) so the operator
      //     can see it on GET /api/instance/sync-status,
      //   * and its sync_applied receipt is withdrawn, so a retry re-attempts it instead of
      //     being swallowed as a duplicate.
      // The batch STOPS there: later entries stay unapplied (their seqs are above the hole),
      // the batch answers ok:false, and the sender's cursor cannot move past the entry.
      let failed = false;
      if (!duplicate) {
        materialized = _applySyncDomainEntryOnHandle(d, {
          sourceInstanceId,
          seq,
          operationId,
          entityType,
          entityId,
          op,
          payload,
          originInstanceId,
          currentOwnerInstanceId: ownerInstanceId,
          contentGeneration,
        });
        failed = !!(materialized && (materialized.unsupported === true || materialized.error));
        if (failed) {
          d.prepare('DELETE FROM sync_applied WHERE source_instance_id = ? AND operation_id = ?')
            .run(sourceInstanceId, operationId);
          syncOutbox._recordSyncPeerConflictOnHandle(d, {
            sourceInstanceId,
            expectedSeq: seq,
            actualSeq: seq,
            reason: 'unsupported_entity',
            conflictKey: `unsupported_entity:${sourceInstanceId}:${entityType}:${entityId}:${op}`,
            detail: JSON.stringify({
              entityType,
              entityId,
              op,
              seq,
              error: materialized.error || 'unsupported_entity_type',
            }),
          });
        } else {
          applySync._upsertSyncedEntityOnHandle(d, {
            entityType,
            entityId,
            originInstanceId,
            currentOwnerInstanceId: ownerInstanceId,
            syncStatus: op === 'delete' ? 'deleted' : 'synced',
          });
          if (entityType === 'ctm_session') {
            writeLock._writeSessionContentGenerationOnHandle(d, entityId, contentGeneration, { fenced: false });
          }
        }
      }
      // Duplicates (already-applied receipts) keep advancing the HWM exactly as before; only a
      // failed materialisation skips it.
      if (!failed) {
        d.prepare(`
          INSERT INTO sync_hwm (source_instance_id, last_seq, updated_at)
          VALUES (?, ?, datetime('now'))
          ON CONFLICT(source_instance_id) DO UPDATE SET
            last_seq = MAX(sync_hwm.last_seq, excluded.last_seq),
            updated_at = datetime('now')
        `).run(sourceInstanceId, seq);
      }
      results.push({
        seq, operationId, contentGeneration, entityType, entityId, op,
        applied: !duplicate && !failed, duplicate, failed, ...(materialized || {}),
      });
      if (failed) break;
    }
  });
  txn();
  if (entries.length) recordSync.flushWal();
  const applied = results.filter((row) => row.applied).length;
  const failedRow = results.find((row) => row.failed === true) || null;
  const value = {
    ok: !failedRow,
    sourceInstanceId,
    source_instance_id: sourceInstanceId,
    applied,
    skipped: validation.entries.length - applied,
    ...(failedRow ? {
      conflict: {
        reason: 'unsupported_entity',
        seq: failedRow.seq,
        entityType: failedRow.entityType || '',
        entityId: failedRow.entityId || '',
        error: failedRow.error || 'unsupported_entity_type',
      },
    } : {}),
    results,
  };
  if (entries.length) S._settingsShadow.recordWrite('applySyncEntries', [options], { primaryStart });
  return value;
}

/**
 * Look up the Claude Code fork that was created from a given Claude Desktop conversation.
 * Returns the fork's agent_sessions row ({ agent_session_id, jsonl_path, ctm_session_id })
 * or null when the conversation has never been converted. Callers verify the fork still
 * exists (row + jsonl file) before treating the conversation as already-converted; a deleted
 * fork should re-offer conversion. Anchored on the stable Desktop uuid so a re-scan of the
 * Desktop cache never mints a duplicate fork.
 */
function getForkForDesktopUuid(desktopUuid) {
  const id = String(desktopUuid || '').trim();
  if (!id) return null;
  return writeLock.getDomainDb('core').prepare(
    'SELECT agent_session_id, jsonl_path, ctm_session_id FROM agent_sessions WHERE forked_from_desktop_uuid = ? LIMIT 1'
  ).get(id) || null;
}

/**
 * List every Claude Code fork created from a Claude Desktop conversation, keyed by the
 * originating Desktop uuid. The client fetches this to decide, per Desktop conversation,
 * whether to offer "Convert" or "Resume fork". Callers verify the transcript still exists
 * before trusting the link (a deleted fork should re-offer conversion).
 */
function listDesktopForks() {
  return writeLock.getDomainDb('core').prepare(
    "SELECT forked_from_desktop_uuid AS desktopUuid, agent_session_id AS forkSessionId, jsonl_path AS jsonlPath, project_path AS projectPath " +
    "FROM agent_sessions WHERE forked_from_desktop_uuid != ''"
  ).all();
}

function setSessionStar(id, starred) {
  // Try ctm_sessions first
  const result = writeLock.getDomainDb('core').prepare("UPDATE ctm_sessions SET starred = ?, updated_at = datetime('now') WHERE id = ?")
    .run(starred ? 1 : 0, id);
  if (result.changes === 0) {
    // Maybe id is an agent_session_id — find its CTM parent
    const agent = writeLock.getDomainDb('core').prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(id);
    if (agent && agent.ctm_session_id) {
      writeLock.getDomainDb('core').prepare("UPDATE ctm_sessions SET starred = ?, updated_at = datetime('now') WHERE id = ?")
        .run(starred ? 1 : 0, agent.ctm_session_id);
    } else {
      // Session not in table yet — insert stub
      writeLock.getDomainDb('core').prepare('INSERT OR IGNORE INTO ctm_sessions (id, starred) VALUES (?, ?)').run(id, starred ? 1 : 0);
    }
  }
  recordSync.flushWal();
}

function getStarredSessionIds() {
  // Return in old format for compatibility: {id, agent_session_id}
  return writeLock.getDomainDb('core').prepare(`
    SELECT c.id, COALESCE(a.agent_session_id, '') as agent_session_id
    FROM ctm_sessions c
    LEFT JOIN agent_sessions a ON a.ctm_session_id = c.id
    WHERE c.starred = 1
  `).all();
}

function _resolveCtmSessionIdForWrite(id) {
  // Resolve which ctm_session to update
  let ctmId = id;
  const ctm = writeLock.getDomainDb('core').prepare('SELECT id FROM ctm_sessions WHERE id = ?').get(id);
  if (!ctm) {
    // Maybe id is an agent_session_id
    const agent = writeLock.getDomainDb('core').prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(id);
    if (agent && agent.ctm_session_id) ctmId = agent.ctm_session_id;
  }
  return ctmId;
}

function _normalizeSessionTitle(value, maxLen = 120) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

// The ONE durable title writer.
// A write applies iff rank(incoming source) >= rank(stored), decided INSIDE the UPDATE — never by a
// JS read-then-write. Returns { applied } (changes === 1). Rank 50 = user/legacy user_renamed, 40 =
// program, 30 = provider_title, 20 = ai_title, 10 = default, 0 = '' / repair. Every write sets
// user_renamed = (source === 'user'), so the legacy flag never drifts from the source word.
function setSessionTitleNew(id, title, userRenamed = false, meta = {}) {
  const ctmId = _resolveCtmSessionIdForWrite(id);
  const cleanTitle = _normalizeSessionTitle(title);
  if (!cleanTitle) return { applied: false };
  const hasTitleStatus = writeLock._tableHasColumn('ctm_sessions', 'title_status');
  const source = userRenamed ? 'user' : (meta.source || 'default');
  const status = userRenamed ? 'user_renamed' : (meta.status || '');
  const reason = meta.reason || '';
  const titleUpdatedAt = source || status || reason ? (meta.updatedAt || new Date().toISOString()) : '';
  const userFlag = source === 'user' ? 1 : 0;

  const db = writeLock.getDomainDb('core');

  if (hasTitleStatus) {
    const result = db.prepare(`
      UPDATE ctm_sessions SET
        title = ?,
        title_source = ?,
        title_status = ?,
        title_status_reason = ?,
        title_updated_at = ?,
        user_renamed = ?,
        updated_at = datetime('now')
      WHERE id = ? AND ${INCOMING_RANK_SQL} >= ${titleRankSql('ctm_sessions')}
    `).run(cleanTitle, source, status, reason, titleUpdatedAt, userFlag, ctmId, source);

    if (result.changes > 0) {
      recordSync.flushWal();
      return { applied: true };
    }
    // changes === 0 ⇒ EITHER no row at all, OR the rank gate REFUSED this write. Distinguish the two
    // (a refused write must not fall through to the agent-metadata repair below). This read decides
    // only "does the row exist", never the rank.
    const rowExists = !!db.prepare('SELECT 1 FROM ctm_sessions WHERE id = ?').get(ctmId);
    if (rowExists) {
      recordSync.flushWal();
      return { applied: false };
    }
  } else {
    // Legacy schema with no title_source column: the rank expression cannot be formed, so keep
    // the historical user_renamed-only guard.
    const result = db.prepare(`
      UPDATE ctm_sessions SET
        title = CASE WHEN ctm_sessions.user_renamed AND NOT ? THEN ctm_sessions.title ELSE ? END,
        user_renamed = CASE WHEN ? THEN 1 ELSE ctm_sessions.user_renamed END,
        updated_at = datetime('now')
      WHERE id = ?
    `).run(userRenamed ? 1 : 0, cleanTitle, userRenamed ? 1 : 0, ctmId);
    if (result.changes > 0) {
      recordSync.flushWal();
      return { applied: true };
    }
  }

  {
    // Background title generation can run from imported conversation caches
    // before the canonical ctm_sessions/agent_sessions identity exists. Do not
    // create a title-only CTM row in that case: those rows have no project,
    // transcript, or agent backing, and they pollute the recent-session list as
    // fake Claude sessions. Keep the title on existing agent metadata instead.
    if (!userRenamed) {
      let updatedAgent = false;
      if (writeLock._tableExists('agent_sessions') && writeLock._tableHasColumn('agent_sessions', 'title')) {
        const update = db.prepare(`
          UPDATE agent_sessions
          SET title = ?, updated_at = datetime('now')
          WHERE agent_session_id = ? OR ctm_session_id = ?
        `).run(cleanTitle, ctmId, ctmId);
        updatedAgent = update.changes > 0;
      }
      if (updatedAgent || !meta.allowCreate) {
        recordSync.flushWal();
        return { applied: updatedAgent };
      }
    }

    // Insert new CTM session stub only for explicit user intent, or a caller
    // that deliberately opts into creating an index row.
    let applied = false;
    if (hasTitleStatus) {
      applied = db.prepare('INSERT OR IGNORE INTO ctm_sessions (id, provider, title, title_source, title_status, title_status_reason, title_updated_at, user_renamed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ctmId, meta.provider || '', cleanTitle, source, status, reason, titleUpdatedAt || null, userFlag).changes > 0;
    } else {
      applied = db.prepare('INSERT OR IGNORE INTO ctm_sessions (id, provider, title, user_renamed) VALUES (?, ?, ?, ?)')
        .run(ctmId, meta.provider || '', cleanTitle, userRenamed ? 1 : 0).changes > 0;
    }
    recordSync.flushWal();
    return { applied };
  }
}
function setSessionTitle(sessionId, title, userRenamed = false, meta = {}) { return setSessionTitleNew(sessionId, title, userRenamed, meta); }

function setSessionTitleStatusNew(id, status, reason = '', source = 'ai_title') {
  if (!writeLock._tableHasColumn('ctm_sessions', 'title_status')) return;
  const ctmId = _resolveCtmSessionIdForWrite(id);
  const updatedAt = new Date().toISOString();
  const result = writeLock.getDomainDb('core').prepare(`
    UPDATE ctm_sessions SET
      title_source = COALESCE(NULLIF(?, ''), title_source),
      title_status = ?,
      title_status_reason = ?,
      title_updated_at = ?,
      updated_at = datetime('now')
    WHERE id = ?
  `).run(source || '', status || '', reason || '', updatedAt, ctmId);
  if (result.changes === 0) {
    writeLock.getDomainDb('core').prepare('INSERT OR IGNORE INTO ctm_sessions (id, title_source, title_status, title_status_reason, title_updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(ctmId, source || '', status || '', reason || '', updatedAt);
  }
  recordSync.flushWal();
}
function setSessionTitleMirror(ctmSessionId, { state, reason = '', error = '', value = '', at = new Date().toISOString() } = {}) {  if (!S.TITLE_MIRROR_STATES.has(state)) throw new TypeError(`setSessionTitleMirror: invalid state ${JSON.stringify(state)}`);
  const ctmId = _resolveCtmSessionIdForWrite(ctmSessionId);
  const mirrorError = reason ? (error ? `${reason}: ${error}` : reason) : (error || '');
  const result = writeLock.getDomainDb('core').prepare('UPDATE ctm_sessions SET title_mirror_state=?, title_mirror_error=?, title_mirror_value=?, title_mirror_at=? WHERE id=?')
    .run(state, mirrorError, value || '', at, ctmId);
  if (result.changes > 0) recordSync.flushWal();
}

// the AI-title bookkeeping columns v91 added — the checkpoint watermark
// (title_ai_msg_count), the lifetime counter (title_ai_generations) and the per-session backoff
// (title_ai_attempts / title_ai_next_at). A db-owner mutation action, so the serving thread never
// writes it itself; the body uses getDomainDb('core') so a post-flip worker routes correctly.
// Every field is optional: `{msgCount, incGeneration}` is the checkpoint/keep write, `{attempts,
// nextAt}` the failure write. A title is NEVER written here.
const TITLE_AI_STATE_COLUMNS = ['title_ai_msg_count', 'title_ai_generations', 'title_ai_attempts', 'title_ai_next_at'];
function setSessionTitleAiState(id, state = {}) {
  if (!TITLE_AI_STATE_COLUMNS.every((column) => writeLock._tableHasColumn('ctm_sessions', column))) return { applied: false };
  const ctmId = _resolveCtmSessionIdForWrite(id);
  if (!ctmId) return { applied: false };
  const sets = [];
  const args = [];
  if (state.msgCount !== undefined) { sets.push('title_ai_msg_count = ?'); args.push(Math.max(0, Number(state.msgCount) || 0)); }
  if (state.incGeneration) sets.push('title_ai_generations = COALESCE(title_ai_generations, 0) + 1');
  if (state.attempts !== undefined) { sets.push('title_ai_attempts = ?'); args.push(Math.max(0, Number(state.attempts) || 0)); }
  if (state.nextAt !== undefined) { sets.push('title_ai_next_at = ?'); args.push(state.nextAt === null ? null : String(state.nextAt)); }
  if (sets.length === 0) return { applied: false };
  const result = writeLock.getDomainDb('core')
    .prepare(`UPDATE ctm_sessions SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`)
    .run(...args, ctmId);
  if (result.changes > 0) recordSync.flushWal();
  return { applied: result.changes > 0 };
}
function getSessionTitleMirror(ctmSessionId) {
  const ctmId = _resolveCtmSessionIdForWrite(ctmSessionId);
  const row = writeLock.getDomainDb('core').prepare('SELECT title, user_renamed, title_source, title_mirror_state, title_mirror_error, title_mirror_value, title_mirror_at FROM ctm_sessions WHERE id=?').get(ctmId);
  if (!row) return null;
  // the mirror gate ranks on the stored SOURCE — titleSource travels beside userRenamed so
  // a program (rank 40) row mirrors without the legacy flag.
  return { state: row.title_mirror_state || '', error: row.title_mirror_error || '', value: row.title_mirror_value || '', at: row.title_mirror_at || '', title: row.title || '', userRenamed: !!row.user_renamed, titleSource: row.title_source || '' };
}
exports.upsertAgentSessionIdentity = upsertAgentSessionIdentity;
exports._applySyncDomainEntryOnHandle = _applySyncDomainEntryOnHandle;
exports.applySyncSnapshot = applySyncSnapshot;
exports.applySyncEntries = applySyncEntries;
exports.getForkForDesktopUuid = getForkForDesktopUuid;
exports.listDesktopForks = listDesktopForks;
exports.setSessionStar = setSessionStar;
exports.getStarredSessionIds = getStarredSessionIds;
exports._resolveCtmSessionIdForWrite = _resolveCtmSessionIdForWrite;
exports._normalizeSessionTitle = _normalizeSessionTitle;
exports.setSessionTitleNew = setSessionTitleNew;
exports.setSessionTitle = setSessionTitle;
exports.setSessionTitleStatusNew = setSessionTitleStatusNew;
exports.setSessionTitleAiState = setSessionTitleAiState;
exports.setSessionTitleMirror = setSessionTitleMirror;
exports.getSessionTitleMirror = getSessionTitleMirror;
