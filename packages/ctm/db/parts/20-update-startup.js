const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const pquickCheck = require('./02-quick-check');
const writeLock = require('./03-write-lock');
const currentHosted = require('./06-current-hosted');
const applySync = require('./07-apply-sync');
const pclassifyDomain = require('./10-classify-domain');
const recordSync = require('./14-record-sync');
const normalizeReview = require('./19-normalize-review');
const syncTranscriptFile = require('../../lib/sync-transcript-file');



function heartbeatStartupTasks(sessionIds) {
  const ids = Array.from(new Set((sessionIds || []).map(v => String(v || '').trim()).filter(Boolean)));
  if (!ids.length) return 0;
  const d = writeLock.getDomainDb('core');
  const cols = new Set(d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
  const sets = [];
  const vals = [];
  if (cols.has('last_heartbeat')) { sets.push('last_heartbeat = ?'); vals.push(new Date().toISOString()); }
  if (cols.has('ctm_instance_id')) { sets.push('ctm_instance_id = ?'); vals.push(S.CTM_INSTANCE_ID); }
  if (cols.has('ctm_pid')) { sets.push('ctm_pid = ?'); vals.push(process.pid); }
  if (!sets.length) return 0;
  const update = d.prepare(`UPDATE startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = ?`);
  const txn = d.transaction((items) => {
    for (const id of items) update.run(...vals, id);
  });
  txn(ids);
  recordSync.flushWal();
  return ids.length;
}

function _startupTaskRow(row) {
  if (!row) return null;
  let args = [];
  try { args = JSON.parse(row.args || '[]'); } catch { args = []; }
  const agentSessionId = row.agent_session_id || row.claude_session_id || null;
  const agentProjectDir = row.agent_project_dir || row.claude_project_dir || null;
  return {
    ...row,
    session_id: row.ctm_session_id,
    agent_session_id: agentSessionId,
    agent_project_dir: agentProjectDir,
    claude_session_id: agentSessionId,
    claude_project_dir: agentProjectDir,
    args,
  };
}

// The snapshot is a PRODUCER, so it honours the same per-kind producer flags the
// incremental path does (`_maybeEnqueueDomainOutbox` → `_syncFeatureEnabled(kind)`, and
// reconcileSyncOutbox's per-kind gates). It used to ship every kind unconditionally, which made a
// snapshot a way for an opted-out kind to reappear — and, worse, a way for ONE kind the receiver
// cannot apply to abort the WHOLE snapshot apply, which is exactly the recovery path a seq gap
// depends on (a single un-appliable row → HTTP 400 → the pusher never heals). Sections therefore
// carry the same kind token their producer uses: folders/prompts/settings/sessions.
function _syncSnapshotEntriesOnHandle(d) {
  const sourceInstanceId = currentHosted._currentHostedInstanceId();
  const entries = [];
  if (syncOutbox._syncFeatureEnabled('folders') && writeLock._tableExists('folders')) {
    for (const folder of d.prepare("SELECT * FROM folders WHERE COALESCE(origin_instance_id, '') IN ('', ?) ORDER BY id").all(sourceInstanceId)) {
      entries.push({
        sourceInstanceId,
        source_instance_id: sourceInstanceId,
        entityType: 'folder',
        entity_type: 'folder',
        entityId: String(folder.id),
        entity_id: String(folder.id),
        op: 'upsert',
        payload: { folder },
        originInstanceId: folder.origin_instance_id || sourceInstanceId,
        origin_instance_id: folder.origin_instance_id || sourceInstanceId,
        currentOwnerInstanceId: folder.current_owner_instance_id || sourceInstanceId,
        current_owner_instance_id: folder.current_owner_instance_id || sourceInstanceId,
      });
    }
  }
  if (syncOutbox._syncFeatureEnabled('prompts') && writeLock._tableExists('prompts')) {
    for (const prompt of d.prepare("SELECT * FROM prompts WHERE COALESCE(origin_instance_id, '') IN ('', ?) ORDER BY id").all(sourceInstanceId)) {
      entries.push({
        sourceInstanceId,
        source_instance_id: sourceInstanceId,
        entityType: 'prompt',
        entity_type: 'prompt',
        entityId: String(prompt.id),
        entity_id: String(prompt.id),
        op: 'upsert',
        payload: { prompt },
        originInstanceId: prompt.origin_instance_id || sourceInstanceId,
        origin_instance_id: prompt.origin_instance_id || sourceInstanceId,
        currentOwnerInstanceId: prompt.current_owner_instance_id || sourceInstanceId,
        current_owner_instance_id: prompt.current_owner_instance_id || sourceInstanceId,
      });
    }
  }
  if (syncOutbox._syncFeatureEnabled('settings') && writeLock._tableExists('settings')) {
    // settings is base-resident (see _applySyncSettingOnHandle) — read via its own
    // handle, never via the caller's core `d`.
    for (const setting of writeLock.dbFor('settings').prepare('SELECT key, value FROM settings WHERE key <> ? ORDER BY key').all(S.REMOTE_TAB_OWNERS_SETTING_KEY)) {
      let value;
      try { value = JSON.parse(setting.value); } catch { value = setting.value; }
      entries.push({
        sourceInstanceId,
        source_instance_id: sourceInstanceId,
        entityType: 'setting',
        entity_type: 'setting',
        entityId: String(setting.key),
        entity_id: String(setting.key),
        op: 'upsert',
        payload: { key: String(setting.key), value },
        originInstanceId: sourceInstanceId,
        origin_instance_id: sourceInstanceId,
        currentOwnerInstanceId: sourceInstanceId,
        current_owner_instance_id: sourceInstanceId,
      });
    }
  }
  if (syncOutbox._syncFeatureEnabled('sessions') && writeLock._tableExists('startup_tasks')) {
    for (const task of d.prepare("SELECT * FROM startup_tasks WHERE COALESCE(origin_instance_id, '') IN ('', ?) ORDER BY created_at, ctm_session_id").all(sourceInstanceId)) {
      const sessionId = String(task.ctm_session_id || '').trim();
      if (!sessionId) continue;
      const contentGeneration = writeLock._sessionContentGenerationOnHandle(d, sessionId).generation;
      entries.push({
        sourceInstanceId,
        source_instance_id: sourceInstanceId,
        entityType: 'ctm_session',
        entity_type: 'ctm_session',
        entityId: sessionId,
        entity_id: sessionId,
        op: task.status === 'exited' ? 'complete' : 'upsert',
        contentGeneration,
        content_generation: contentGeneration,
        payload: {
          sessionId,
          task: _startupTaskRow(task) || task,
          contentGeneration,
          content_generation: contentGeneration,
        },
        originInstanceId: task.origin_instance_id || sourceInstanceId,
        origin_instance_id: task.origin_instance_id || sourceInstanceId,
        currentOwnerInstanceId: task.current_owner_instance_id || sourceInstanceId,
        current_owner_instance_id: task.current_owner_instance_id || sourceInstanceId,
      });
    }
  }
  return entries;
}

function createSyncResyncSnapshot(options = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = writeLock.dbFor('sync_outbox'); // Was getDb() — sync_hwm/sync_peer_conflicts/sync_outbox are CORE
  currentHosted._ensureHostedPrimarySchema(d);
  const sourceInstanceId = syncOutbox._hostedToken(options.sourceInstanceId || options.source_instance_id || '', '');
  const resolvedAt = syncOutbox._sqliteNowText();
  let resolvedConflictCount = 0;
  let cutoverSeq = 0;
  const snapshot = d.transaction(() => {
    const maxRow = d.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_outbox').get();
    cutoverSeq = Number(maxRow?.seq || 0) || 0;
    if (sourceInstanceId) {
      d.prepare('DELETE FROM sync_hwm WHERE source_instance_id = ?').run(sourceInstanceId);
      resolvedConflictCount = d.prepare(`
        UPDATE sync_peer_conflicts
        SET status = 'resolved', resolved_at = ?, last_seen_at = ?
        WHERE source_instance_id = ? AND status = 'open'
      `).run(resolvedAt, resolvedAt, sourceInstanceId).changes || 0;
    }
    return _syncSnapshotEntriesOnHandle(d);
  })();
  if (sourceInstanceId || snapshot.length) recordSync.flushWal();
  const value = {
    ok: true,
    sourceInstanceId,
    source_instance_id: sourceInstanceId,
    resetHwm: !!sourceInstanceId,
    reset_hwm: !!sourceInstanceId,
    resetHwmTo: cutoverSeq,
    reset_hwm_to: cutoverSeq,
    snapshotSeq: cutoverSeq,
    snapshot_seq: cutoverSeq,
    resolvedConflictCount,
    resolved_conflict_count: resolvedConflictCount,
    entries: snapshot,
  };
  S._settingsShadow.recordWrite('createSyncResyncSnapshot', [options], { primaryStart });
  return value;
}

// The SENDER's half of gap recovery. `createSyncResyncSnapshot` above
// is the RECEIVER-side answer to a peer asking for a resync — it also deletes this host's
// inbound sync_hwm row for the requester and resolves that requester's open conflicts, which
// is wrong to run on the side that is pushing (there the requester is us, and our own inbound
// cursor/conflicts have nothing to do with the receiver's gap). This is the same live-row
// snapshot builder (so the two paths can never drift), with no HWM/conflict side effects:
// the caller re-sends it as `snapshot:true` with `resetHwmTo` and only then resumes
// incremental pushes.
function createSyncLocalSnapshot() {
  const d = writeLock.dbFor('sync_outbox');
  currentHosted._ensureHostedPrimarySchema(d);
  const maxRow = d.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_outbox').get();
  const cutoverSeq = Number(maxRow?.seq || 0) || 0;
  return {
    ok: true,
    sourceInstanceId: currentHosted._currentHostedInstanceId(),
    resetHwmTo: cutoverSeq,
    reset_hwm_to: cutoverSeq,
    snapshotSeq: cutoverSeq,
    snapshot_seq: cutoverSeq,
    entries: _syncSnapshotEntriesOnHandle(d),
  };
}

function reconcileSyncOutbox(options = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  // sync_outbox/synced_entities/prompts/folders/startup_tasks are all CORE —
  // route through dbFor() (byte-identical to getDb() pre-flip) so this still works
  // once the domain has flipped. `settings` is the one base-resident exception below.
  const d = writeLock.dbFor('sync_outbox');
  currentHosted._ensureHostedPrimarySchema(d);
  // The one-time
  // cleanup of the OPEN `sync_peer_conflicts` rows the retired transcript copy raised
  // (`reason = 'transcript_target_conflict'`). Idempotent — it writes only the resolve columns
  // (status -> 'resolved', resolved_at) and its WHERE clause is `status = 'open'` — so it rides this
  // boot/periodic pass and reports 0 changes after the first. It runs BEFORE the hybrid-sync guard
  // below, because a host whose peer was removed must still close the rows a past copy left open.
  // Never deletes a row; a pre-schema database reports `{ ok: false }` and this pass continues.
  const retiredTranscriptConflicts = syncTranscriptFile.retireTranscriptCopyConflicts(d);
  if (!syncOutbox._syncFeatureEnabled()) {
    return { ok: true, skipped: 'hybrid_sync_disabled', repaired: 0, rows: [], retiredTranscriptConflicts };
  }
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 200) || 200));
  const localInstanceId = currentHosted._currentHostedInstanceId();
  const repaired = [];
  const shouldIncludeLocalOrigin = (row) => {
    const origin = String(row?.origin_instance_id || '').trim();
    return !origin || origin === localInstanceId;
  };
  const enqueueRepair = (kind, entry) => {
    if (repaired.length >= limit) return false;
    const row = recordSync._maybeEnqueueDomainOutbox(d, kind, entry);
    if (!row) return true;
    repaired.push({ entityType: entry.entityType, entityId: entry.entityId, op: entry.op });
    return true;
  };

  const txn = d.transaction(() => {
    if (syncOutbox._syncFeatureEnabled('prompts') && writeLock._tableExists('prompts')) {
      const rows = d.prepare(`
        SELECT * FROM prompts
        WHERE COALESCE(origin_instance_id, '') IN ('', ?)
        ORDER BY COALESCE(NULLIF(updated_at, ''), created_at) DESC, id DESC
        LIMIT ?
      `).all(localInstanceId, limit);
      for (const row of rows) {
        if (!shouldIncludeLocalOrigin(row)) continue;
        const entityId = String(row.id);
        const rowTimestamp = row.updated_at || row.created_at || '';
        const lastShippedAt = applySync._syncEntityLastShippedAtOnHandle(d, 'prompt', entityId, localInstanceId);
        if (!syncOutbox._syncOutboxCreatedBefore(rowTimestamp, lastShippedAt)) continue;
        if (!enqueueRepair('prompts', {
          entityType: 'prompt',
          entityId,
          op: 'upsert',
          payload: { prompt: row },
        })) break;
      }
    }

    if (syncOutbox._syncFeatureEnabled('folders') && writeLock._tableExists('folders') && repaired.length < limit) {
      const rows = d.prepare(`
        SELECT * FROM folders
        WHERE COALESCE(origin_instance_id, '') IN ('', ?)
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `).all(localInstanceId, limit);
      for (const row of rows) {
        if (!shouldIncludeLocalOrigin(row)) continue;
        const entityId = String(row.id);
        const lastShippedAt = applySync._syncEntityLastShippedAtOnHandle(d, 'folder', entityId, localInstanceId);
        if (!syncOutbox._syncOutboxCreatedBefore(row.created_at || '', lastShippedAt)) continue;
        if (!enqueueRepair('folders', {
          entityType: 'folder',
          entityId,
          op: 'upsert',
          payload: { folder: row },
        })) break;
      }
    }

    if (syncOutbox._syncFeatureEnabled('settings') && writeLock._tableExists('settings') && repaired.length < limit) {
      // settings is base-resident — read via its own handle, not the core `d` this
      // transaction otherwise uses (see _applySyncSettingOnHandle).
      const rows = writeLock.dbFor('settings').prepare(`
        SELECT key, value, updated_at
        FROM settings WHERE key <> ?
        ORDER BY updated_at DESC, key ASC
        LIMIT ?
      `).all(S.REMOTE_TAB_OWNERS_SETTING_KEY, limit);
      for (const row of rows) {
        let value;
        try { value = JSON.parse(row.value); } catch { value = row.value; }
        const lastShippedAt = applySync._syncEntityLastShippedAtOnHandle(d, 'setting', String(row.key), localInstanceId);
        if (!syncOutbox._syncOutboxCreatedBefore(row.updated_at || '', lastShippedAt)) continue;
        if (!enqueueRepair('settings', {
          entityType: 'setting',
          entityId: String(row.key),
          op: 'upsert',
          payload: { key: String(row.key), value },
        })) break;
      }
    }

    if (syncOutbox._syncFeatureEnabled('sessions') && writeLock._tableExists('startup_tasks') && repaired.length < limit) {
      const rows = d.prepare(`
        SELECT *
        FROM startup_tasks
        WHERE COALESCE(origin_instance_id, '') IN ('', ?)
        ORDER BY COALESCE(NULLIF(last_heartbeat, ''), created_at) DESC, ctm_session_id DESC
        LIMIT ?
      `).all(localInstanceId, limit);
      for (const row of rows) {
        if (!shouldIncludeLocalOrigin(row)) continue;
        const entityId = String(row.ctm_session_id || '').trim();
        if (!entityId) continue;
        const rowTimestamp = row.last_heartbeat || row.created_at || '';
        const lastShippedAt = applySync._syncEntityLastShippedAtOnHandle(d, 'ctm_session', entityId, localInstanceId);
        if (!syncOutbox._syncOutboxCreatedBefore(rowTimestamp, lastShippedAt)) continue;
        if (!enqueueRepair('sessions', {
          entityType: 'ctm_session',
          entityId,
          op: row.status === 'exited' ? 'complete' : 'upsert',
          payload: { sessionId: entityId, task: _startupTaskRow(row) || row },
        })) break;
      }
    }
    if (repaired.length < limit) {
      for (const row of writeLock._repairDeferredLinksOnHandle(d, limit - repaired.length)) {
        repaired.push({ entityType: 'deferred_link', entityId: `${row.entityType}:${row.entityId}`, op: 'repair', field: row.field });
      }
    }
  });
  txn();
  if (repaired.length) recordSync.flushWal();
  const value = { ok: true, repaired: repaired.length, rows: repaired, retiredTranscriptConflicts };
  if (repaired.length) S._settingsShadow.recordWrite('reconcileSyncOutbox', [options], { primaryStart });
  return value;
}

function createHostedMigrationPack(options = {}) {
  const { createMigrationPack } = require('../../lib/migration-pack');
  // startup_tasks/instance_identity/workspace_bindings/resource_leases are CORE — flip-aware handle
  // (main-thread callers in server.js; base has these tables retired post-flip).
  const d = writeLock.getDomainDb('core');
  currentHosted._ensureHostedPrimarySchema(d);
  const identity = currentHosted.getOrCreateInstanceIdentity({
    fallbackInstanceId: options.instanceId || process.env.CTM_INSTANCE_ID || '',
    hostname: options.hostname || syncOutbox._identityHostname(),
    port: options.port || process.env.CTM_PORT || '',
  });
  const sessionId = String(options.sessionId || options.session_id || '').trim();
  const rows = (sessionId
    ? d.prepare(`
        SELECT *
        FROM startup_tasks
        WHERE ctm_session_id = ?
          AND COALESCE(status, 'running') != 'exited'
        ORDER BY created_at
      `).all(sessionId)
    : d.prepare(`
        SELECT *
        FROM startup_tasks
        WHERE COALESCE(status, 'running') != 'exited'
        ORDER BY created_at
      `).all()
  ).map((row) => {
    const shaped = _startupTaskRow(row);
    const lease = writeLock.inspectLease('ctm_session', shaped.session_id || shaped.ctm_session_id) || null;
    shaped.leaseGeneration = Number(lease?.generation || 0) || 0;
    shaped.lease_generation = shaped.leaseGeneration;
    return shaped;
  });
  return createMigrationPack({
    manifest: options.manifest || {
      instanceId: identity.instance_id,
      role: 'primary',
      executionHost: { kind: process.env.CTM_EXECUTION_HOST_KIND || '' },
      ctm: {
        dbBackend: 'sqlite',
        requestedDbBackend: require('../../lib/env-flags').strFlag('CTM_DB_BACKEND', 'sqlite'),
      },
    },
    sourceInstanceId: identity.instance_id,
    workspaceBindings: currentHosted.listHostedWorkspaceBindings(identity.instance_id),
    startupTasks: rows,
    syncSchema: {
      ...writeLock.getHostedSyncSchemaStatus(),
      packScope: sessionId ? 'session' : 'instance',
      pack_scope: sessionId ? 'session' : 'instance',
      sessionId,
      session_id: sessionId,
    },
    files: pquickCheck._hostedMigrationSnapshotFiles(d, options),
    exportedAt: options.exportedAt,
  });
}

function _maybeEnqueueStartupTaskOutbox(d, sessionId, op = 'upsert', options = {}) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  const kind = options.kind || (op === 'complete' ? 'completed_sessions' : 'sessions');
  const raw = options.rawTask || normalizeReview._startupTaskRawOnHandle(d, id) || {};
  if ((op === 'upsert' || op === 'complete') && !raw.ctm_session_id) return null;
  const task = raw && raw.ctm_session_id ? (_startupTaskRow(raw) || raw) : raw;
  return recordSync._maybeEnqueueDomainOutbox(d, kind, {
    entityType: 'ctm_session',
    entityId: id,
    op,
    payload: { sessionId: id, task },
  });
}

function updateStartupTaskWorkspaceMapping(sessionId, mapping = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const id = String(sessionId || '').trim();
  if (!id || !writeLock._tableExists('startup_tasks')) return 0;
  currentHosted._ensureHostedPrimarySchema();
  const d = writeLock.getDomainDb('core');
  let changes = 0;
  d.transaction(() => {
    changes = d.prepare(`
      UPDATE startup_tasks
      SET workspace_logical_id = ?, workspace_rel_path = ?
      WHERE ctm_session_id = ?
    `).run(
      String(mapping.logicalId || mapping.logical_id || '').trim(),
      String(mapping.relPath || mapping.rel_path || '').trim(),
      id
    ).changes || 0;
    if (changes) _maybeEnqueueStartupTaskOutbox(d, id, 'upsert');
  })();
  if (changes) recordSync.flushWal();
  if (changes) S._settingsShadow.recordWrite('updateStartupTaskWorkspaceMapping', [sessionId, mapping], { primaryStart });
  return changes;
}

function addStartupTask(sessionId, label, cmd, args, cwd, model_id, type, chatSessionId) {
  const d = writeLock.getDomainDb('core');
  d.transaction(() => {
    normalizeReview._insertStartupTaskRow(d, { sessionId, label, cmd, args, cwd, model_id, type, chatSessionId });
    _maybeEnqueueStartupTaskOutbox(d, sessionId, 'upsert');
  })();
  recordSync.flushWal();
}

function updateStartupTaskLabel(sessionId, label) {
  const d = writeLock.getDomainDb('core');
  let changes = 0;
  d.transaction(() => {
    changes = d.prepare('UPDATE startup_tasks SET label = ? WHERE ctm_session_id = ?').run(label || '', sessionId).changes || 0;
    if (changes) _maybeEnqueueStartupTaskOutbox(d, sessionId, 'upsert');
  })();
  if (changes) recordSync.flushWal();
}

function updateStartupTaskTitle(sessionId, title) {
  return updateStartupTaskLabel(sessionId, title);
}
function updateStartupTaskMcpProfile(sessionId, profile) {
  const d = writeLock.getDomainDb('core');
  let changes = 0;
  d.transaction(() => {
    changes = d.prepare('UPDATE startup_tasks SET mcp_profile = ? WHERE ctm_session_id = ?').run(profile || '', sessionId).changes || 0;
    if (changes) _maybeEnqueueStartupTaskOutbox(d, sessionId, 'upsert');
  })();
  if (changes) recordSync.flushWal();
}
function updateStartupTaskAgentSession(sessionId, agentSessionId, agentProjectDir, resumeArgs) {
  const d = writeLock.getDomainDb('core');
  const cols = new Set(d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
  const sets = [];
  const vals = [];
  if (cols.has('agent_project_dir')) {
    sets.push('agent_project_dir = ?');
    vals.push(agentProjectDir || null);
  }
  if (cols.has('claude_project_dir')) {
    sets.push('claude_project_dir = ?');
    vals.push(agentProjectDir || null);
  }
  if (cols.has('args') && Array.isArray(resumeArgs)) {
    sets.push('args = ?');
    vals.push(JSON.stringify(resumeArgs));
  }
  if (sets.length === 0) return;
  vals.push(sessionId);
  let changes = 0;
  d.transaction(() => {
    if (cols.has('args') && S.resumesCandidateFork(d, sessionId, resumeArgs)) return; // only the transition commit moves it
    changes = d.prepare(`UPDATE startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = ?`).run(...vals).changes || 0;
    if (changes) _maybeEnqueueStartupTaskOutbox(d, sessionId, 'upsert');
  })();
  if (changes) recordSync.flushWal();
}
// Legacy alias — server.js still calls the old name in many places
function updateStartupTaskClaudeSession(sessionId, claudeSessionId, claudeProjectDir) {
  return updateStartupTaskAgentSession(sessionId, claudeSessionId, claudeProjectDir);
}

function updateStartupTaskBranch(sessionId, branch, worktreePath) {
  const d = writeLock.getDomainDb('core');
  let changes = 0;
  d.transaction(() => {
    changes = d.prepare('UPDATE startup_tasks SET branch = ?, worktree_path = ? WHERE ctm_session_id = ?')
      .run(branch || null, worktreePath || null, sessionId).changes || 0;
    if (changes) _maybeEnqueueStartupTaskOutbox(d, sessionId, 'upsert');
  })();
  if (changes) recordSync.flushWal();
}

function updateStartupTaskCwd(sessionId, cwd) {
  const d = writeLock.getDomainDb('core');
  let changes = 0;
  d.transaction(() => {
    changes = d.prepare('UPDATE startup_tasks SET cwd = ?, worktree_path = ? WHERE ctm_session_id = ?')
      .run(cwd || '', cwd && /\/\.(?:claude|memda)\/worktrees\//.test(cwd) ? cwd : null, sessionId).changes || 0;
    if (changes) _maybeEnqueueStartupTaskOutbox(d, sessionId, 'upsert');
  })();
  if (changes) recordSync.flushWal();
}

function updateStartupTaskAttentionDismissal(sessionId, opts = {}) {
  const id = String(sessionId || '').trim();
  if (!id) return 0;
  const d = writeLock.getDomainDb('core');
  const cols = new Set(d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
  const sets = [];
  const vals = [];
  const dismissed = opts.dismissed !== false;
  if (cols.has('attention_dismissed_at')) {
    sets.push('attention_dismissed_at = ?');
    vals.push(dismissed ? Math.max(0, Number(opts.dismissedAt || Date.now()) || 0) : 0);
  }
  if (cols.has('attention_dismissed_input_at')) {
    sets.push('attention_dismissed_input_at = ?');
    vals.push(dismissed ? Math.max(0, Number(opts.dismissedInputAt || 0) || 0) : 0);
  }
  if (!sets.length) return 0;
  vals.push(id);
  let changes = 0;
  d.transaction(() => {
    changes = d.prepare(`UPDATE startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = ?`).run(...vals).changes || 0;
    if (changes) _maybeEnqueueStartupTaskOutbox(d, id, 'upsert');
  })();
  if (changes) recordSync.flushWal();
  return changes;
}

function updateStartupTaskLifecycle(sessionId, opts = {}) {
  const id = String(sessionId || '').trim();
  if (!id) return 0;
  const d = writeLock.getDomainDb('core');
  const cols = new Set(d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
  const sets = [];
  const vals = [];
  if (opts.lastMeaningfulActivityAt != null && cols.has('last_meaningful_activity_at')) {
    sets.push('last_meaningful_activity_at = ?');
    vals.push(Math.max(0, Number(opts.lastMeaningfulActivityAt) || 0));
  }
  if (opts.lifecyclePinned != null && cols.has('lifecycle_pinned')) {
    sets.push('lifecycle_pinned = ?');
    vals.push(opts.lifecyclePinned ? 1 : 0);
  }
  if (!sets.length) return 0;
  vals.push(id);
  let changes = 0;
  d.transaction(() => {
    changes = d.prepare(`UPDATE startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = ?`).run(...vals).changes || 0;
    if (changes) _maybeEnqueueStartupTaskOutbox(d, id, 'upsert');
  })();
  if (changes) recordSync.flushWal();
  return changes;
}

function backfillMemdaStartupTaskActivity(transcriptActivity = []) {
  const coreDb = writeLock.getDomainDb('core');
  const firehoseDb = writeLock.getDomainDb('firehose');
  const { timestampMs } = require('../../lib/memda-activity-recency');
  const candidates = coreDb.prepare(`SELECT ctm_session_id
    FROM startup_tasks
    WHERE type='memda' AND COALESCE(last_meaningful_activity_at, 0)=0`).all();
  if (!candidates.length) return { scanned: 0, updated: 0, activityBySession: {} };

  const activityBySession = new Map();
  for (const item of Array.isArray(transcriptActivity) ? transcriptActivity : []) {
    const id = String(item?.sessionId || '').trim();
    const at = timestampMs(item?.timestampMs ?? item?.timestamp);
    if (id && at > 0) activityBySession.set(id, Math.max(activityBySession.get(id) || 0, at));
  }
  const candidateIds = new Set(candidates.map((row) => String(row.ctm_session_id || '')));
  const collectRows = (table, column) => {
    const exists = firehoseDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (!exists) return;
    const read = firehoseDb.prepare(`SELECT MAX(${column}) AS activity_at
      FROM ${table} WHERE ctm_session_id=?`);
    for (const id of candidateIds) {
      const row = read.get(id);
      const at = timestampMs(row.activity_at);
      if (at > 0) activityBySession.set(id, Math.max(activityBySession.get(id) || 0, at));
    }
  };
  collectRows('session_messages', 'created_at');
  collectRows('session_message_rows', 'timestamp');

  let updated = 0;
  const applied = {};
  const run = coreDb.transaction(() => {
    const update = coreDb.prepare(`UPDATE startup_tasks
      SET last_meaningful_activity_at=?
      WHERE ctm_session_id=? AND type='memda' AND COALESCE(last_meaningful_activity_at, 0)=0`);
    for (const row of candidates) {
      const id = String(row.ctm_session_id || '');
      const at = activityBySession.get(id) || 0;
      if (!(at > 0)) continue;
      const changes = Number(update.run(at, id).changes || 0);
      if (!changes) continue;
      updated += changes;
      applied[id] = at;
      _maybeEnqueueStartupTaskOutbox(coreDb, id, 'upsert');
    }
  });
  run();
  if (updated) recordSync.flushWal();
  return { scanned: candidates.length, updated, activityBySession: applied };
}

function removeStartupTask(sessionId, options = {}) {
  // startup_tasks + terminal_draft_images are CORE — flip-aware handle (reached via the untagged
  // retireStartupTask worker op → base worker; base has neither post-flip). Sibling of markStartupTaskExited.
  // When the caller serialized nonsubmitted drafts to 'orphaned' through the media
  // store first (draftsSerializedByMediaStore), this independent SQL lane must NOT orphan them
  // again — two concurrent lifecycle writers for the same attachment is exactly what the single
  // version allocator forbids. The legacy SQL lane only owns drafts with no active media-store
  // entity owner.
  const d = writeLock.getDomainDb('core');
  let changes = 0;
  // The legacy orphan UPDATE is a lifecycle write, so it must
  // advance the durable version atomically with the state change and its safe bound must be
  // validated BEFORE the transaction opens. An already-orphaned row is a canonical no-op: it keeps
  // its version and is not rewritten.
  let orphanable = 0;
  if (writeLock._tableExists('terminal_draft_images') && options.draftsSerializedByMediaStore !== true) {
    const rows = d.prepare(`SELECT attachment_id, state_version FROM terminal_draft_images
      WHERE session_id = ? AND state NOT IN ('submitted', 'orphaned')`).all(String(sessionId));
    for (const row of rows) {
      if (S.readDraftStateVersion(row.state_version, 'terminal_draft_images.state_version').version
          >= S.CTM_DRAFT_STATE_VERSION_MAX) {
        throw pclassifyDomain._terminalDraftError('CTM_DRAFT_STATE_VERSION_OVERFLOW',
          'Image draft lifecycle version would overflow');
      }
    }
    orphanable = rows.length;
  }
  d.transaction(() => {
    const raw = normalizeReview._startupTaskRawOnHandle(d, sessionId) || {};
    changes = d.prepare('DELETE FROM startup_tasks WHERE ctm_session_id = ?').run(sessionId).changes || 0;
    if (orphanable > 0) {
      d.prepare(`UPDATE terminal_draft_images SET state = 'orphaned', state_version = state_version + 1,
        updated_at = datetime('now')
        WHERE session_id = ? AND state NOT IN ('submitted', 'orphaned') AND state_version < ?`)
        .run(String(sessionId), S.CTM_DRAFT_STATE_VERSION_MAX);
    }
    if (changes) _maybeEnqueueStartupTaskOutbox(d, sessionId, 'delete', { rawTask: raw });
  })();
  if (changes) recordSync.flushWal();
}

function markStartupTaskExited(sessionId) {
  const d = writeLock.getDomainDb('core');
  let changes = 0;
  const txn = d.transaction(() => {
    const cols = new Set(d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
    const sets = [];
    const vals = [];
    const now = new Date().toISOString();
    if (cols.has('status')) sets.push("status = 'exited'");
    if (cols.has('exited_at')) { sets.push('exited_at = ?'); vals.push(now); }
    if (cols.has('last_heartbeat')) { sets.push('last_heartbeat = ?'); vals.push(now); }
    if (sets.length) {
      vals.push(sessionId);
      changes = d.prepare(`UPDATE startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = ?`).run(...vals).changes || 0;
    }
    if (changes) _maybeEnqueueStartupTaskOutbox(d, sessionId, 'complete', { kind: 'completed_sessions' });
  });
  txn();
  // The STOPPED transition no
  // longer ships a transcript file to a peer. Session content reaches the coordinator through the
  // replica's conversation tables and the session list through the replica's ctm_sessions.
  if (changes) recordSync.flushWal();
}

function _startupTaskRestorable(row, opts = {}) {
  if (!row) return false;
  const status = String(row.status || 'running');
  if (status === 'exited' && !opts.includeExited) return false;
  if (status === 'parked' && !opts.includeParked) return false;
  const owner = String(row.current_owner_instance_id || '').trim();
  const localInstanceId = currentHosted._currentHostedInstanceId();
  if (owner && owner !== localInstanceId && !opts.includeRemoteOwned && !currentHosted.isSameOwnerLineage(owner, localInstanceId)) return false;
  return true;
}

function getStartupTask(sessionId, opts = {}) {
  const row = writeLock.getDomainDb('core').prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId);
  if (!_startupTaskRestorable(row, opts)) return null;
  return _startupTaskRow(row);
}

function repointStartupTaskWorkspace(sessionId, opts = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const id = String(sessionId || '').trim();
  if (!id || !writeLock._tableExists('startup_tasks')) return null;
  currentHosted._ensureHostedPrimarySchema();
  const cwd = String(opts.cwd || opts.path || '').trim();
  const logicalId = String(opts.logicalId || opts.logical_id || '').trim();
  const relPath = String(opts.relPath || opts.rel_path || '').trim();
  const sets = [];
  const vals = [];
  if (cwd) { sets.push('cwd = ?'); vals.push(cwd); }
  if (logicalId) { sets.push('workspace_logical_id = ?'); vals.push(logicalId); }
  if (relPath) { sets.push('workspace_rel_path = ?'); vals.push(relPath); }
  if (!sets.length) return null;
  vals.push(id);
  const d = writeLock.getDomainDb('core');
  let changes = 0;
  d.transaction(() => {
    changes = d.prepare(`UPDATE startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = ?`).run(...vals).changes || 0;
    if (changes) _maybeEnqueueStartupTaskOutbox(d, id, 'upsert');
  })();
  if (changes) recordSync.flushWal();
  const value = getStartupTask(id);
  if (changes) S._settingsShadow.recordWrite('repointStartupTaskWorkspace', [sessionId, opts], { primaryStart });
  return value;
}

function offerStoppedSessionHandoff(sessionId, options = {}) {
  const id = String(sessionId || '').trim();
  if (!id) throw new Error('session_id required');
  const task = getStartupTask(id, { includeParked: true, includeExited: false });
  if (!task) throw new Error('startup_task_not_found');
  const sourceInstanceId = syncOutbox._hostedToken(options.sourceInstanceId || options.source_instance_id || currentHosted._currentHostedInstanceId(), '');
  const targetInstanceId = syncOutbox._hostedToken(options.targetInstanceId || options.target_instance_id || '', '');
  const lease = writeLock.inspectLease('ctm_session', id) || currentHosted.acquireLease('ctm_session', id, {
    holderInstanceId: task.current_owner_instance_id || sourceInstanceId,
  });
  const leaseGeneration = Number(lease?.generation || 0) || 0;
  const contentGeneration = writeLock._sessionContentGenerationOnHandle(syncOutbox.getDb(), id).generation;
  return recordSync.enqueueSyncOutbox({
    sourceInstanceId,
    entityType: 'ctm_session',
    entityId: id,
    op: 'handoff_offer',
    originInstanceId: task.origin_instance_id || sourceInstanceId,
    currentOwnerInstanceId: targetInstanceId || task.current_owner_instance_id || sourceInstanceId,
    contentGeneration,
    payload: {
      sessionId: id,
      contentGeneration,
      content_generation: contentGeneration,
      targetInstanceId,
      label: task.label || '',
      cmd: task.cmd || '',
      args: task.args || [],
      cwd: task.cwd || '',
      type: task.type || 'pty',
      workspaceLogicalId: task.workspace_logical_id || '',
      workspaceRelPath: task.workspace_rel_path || '',
      branch: task.branch || '',
      worktreePath: task.worktree_path || '',
      leaseGeneration,
      lease_generation: leaseGeneration,
    },
  });
}

// When the owner fence refuses rows (`parked`, or
// owned by an instance this boot cannot prove is its own predecessor), that refusal IS the answer to
// "why did my sessions vanish at boot?" — and until now it was silent, which is how a missed
// precondition turned into an anonymous, evidence-free failure report. ONE line per process, emitted
// only when rows are actually refused, latched so the API caller (server/parts/50-api-capabilities.js)
// and the boot reads can never turn it into per-request spam.
let _ownerFencedRefusalReported = false;
function _reportOwnerFencedRefusals(refusedRows) {
  if (_ownerFencedRefusalReported || !refusedRows.length) return;
  _ownerFencedRefusalReported = true;
  const parked = refusedRows.filter((row) => String(row.status || 'running') === 'parked').length;
  const owners = [...new Set(refusedRows.map((row) => String(row.current_owner_instance_id || '(none)')))]
    .slice(0, 2).join(',');
  console.log(`  [restore] ${refusedRows.length} startup task row(s) are NOT restorable this boot (parked=${parked}, owner-fenced=${refusedRows.length - parked}; owners=${owners}) — rows are kept, never deleted`);
}

function listStartupTasks(opts = {}) {
  const rows = writeLock.getDomainDb('core').prepare("SELECT * FROM startup_tasks WHERE COALESCE(status, 'running') != 'exited' ORDER BY created_at").all();
  const restorable = [];
  const refused = [];
  for (const row of rows) {
    if (_startupTaskRestorable(row, opts)) restorable.push(_startupTaskRow(row));
    else refused.push(row);
  }
  _reportOwnerFencedRefusals(refused);
  return restorable;
}

// Ingest-fence clause (d):
// the durable-ledger read. ctm_sessions is the one ledger that still holds an ENDED session —
// listStartupTasks() above drops exited rows — so "does this hub's ledger know the id, and who owns
// it" is answered here. Deliberately throw-through: the catalog's per-clause guard counts the fault
// and fails OPEN, which a silent empty answer here would hide.
//
// A NAME
// is not ownership. The legacy hub rename/star of a box-owned id wrote a TITLE-ONLY stub into this
// table — provider/project_path/cwd/origin_instance_id/current_owner_instance_id all '' and no
// agent_sessions row — and this read then reported it as an owned ledger row, so clause (d) fenced the
// box's REAL row out and the session vanished from the hub. Such a stub is not ownership: it answers
// `{ exists: false, currentOwner: '', titleOnlyStub: true }` and the box row is kept. Every other row
// answers exactly what it always did. Nothing is deleted.
//
// better-sqlite3 `prepare()`
// compiles a Statement on EVERY call, and this read ran once per session row per broadcast (1,426 ms
// / 120 s under Statement). The SELECT text is fully determined by the schema shape actually
// present (which columns exist, whether agent_sessions exists), so compile it once per (db, SQL
// text) and reuse the Statement. The map is keyed by the HANDLE first — a reopen (or a test's own
// temp db) must never reuse a Statement compiled against a different, possibly-closed database. The
// cache is consulted only while no DDL is in flight (`S._schemaMutationDepth === 0`, exactly the rule
// the schema probes in db/parts/03-write-lock.js:396-424 use), and a Statement whose `.get()` throws
// is evicted before the error propagates, so the next call recompiles rather than wedging on a stale
// statement.
const _ownerRowStatements = new WeakMap(); // db handle -> Map<sql text, Statement>
function _ownerRowStatement(db, sql) {
  if (S._schemaMutationDepth !== 0) return db.prepare(sql); // in-flight DDL: never serve (or fill) a cache
  let bySql = _ownerRowStatements.get(db);
  if (bySql === undefined) { bySql = new Map(); _ownerRowStatements.set(db, bySql); }
  let statement = bySql.get(sql);
  if (statement === undefined) { statement = db.prepare(sql); bySql.set(sql, statement); }
  return statement;
}
// The four _D5_OWNERSHIP_COLUMNS and agent_sessions' existence decide the SELECT text; both owner-row reads
// below build it the SAME way so the batched read's rows normalise identically to the per-id read.
// current_owner_instance_id is always selected: a schema without it already threw (throw-through).
const _D5_OWNERSHIP_COLUMNS = ['provider', 'project_path', 'cwd', 'origin_instance_id'];
function _ownerRowSelect(columns) {
  return _D5_OWNERSHIP_COLUMNS.map((c) => (columns.includes(c) ? `NULL AS ${c}` : c)).join(', ');
}
function _ownerRowHasAgent() {
  return writeLock._tableExists('agent_sessions') && writeLock._tableHasColumn('agent_sessions', 'ctm_session_id');
}
// The one normaliser both reads share, so a batched Map value is byte-identical to the per-id answer
// for the same row: a title-only stub is `{ exists:false, currentOwner:'', titleOnlyStub:true }`, any
// other present row names its owner, and a missing row is the plain null shape.
function _ownerRowShape(row, missing) {
  if (!row) return { exists: false, currentOwner: '' };
  const blank = (v) => String(v == null ? '' : v).trim() === '';
  const evaluable = !missing.length;
  if (evaluable && !Number(row.has_agent) && blank(row.provider) && blank(row.project_path)
    && blank(row.cwd) && blank(row.origin_instance_id) && blank(row.current_owner_instance_id)) {
    return { exists: false, currentOwner: '', titleOnlyStub: true };
  }
  return { exists: true, currentOwner: String(row.current_owner_instance_id || '').trim() };
}
function _evictOwnerRowStatement(db, sql) {
  // Evict the cached Statement (if any) so a bad/stale statement is never reused, then rethrow
  // exactly as the pre-cache code did (it threw through from `prepare().get()`).
  const bySql = _ownerRowStatements.get(db);
  if (bySql) bySql.delete(sql);
}
function getCtmSessionOwnerRow(ctmSessionId) {
  const id = String(ctmSessionId || '').trim();
  if (!id) return { exists: false, currentOwner: '' };
  // current_owner_instance_id is selected unconditionally: a schema without it already threw here
  // (throw-through, per the comment above). The four columns and agent_sessions may be absent on
  // an older schema — a missing one is selected as NULL and `evaluable` then refuses to call the row
  // a stub, so a shape this read cannot fully evaluate never newly fences a box row out.
  const missing = _D5_OWNERSHIP_COLUMNS.filter((c) => !writeLock._tableHasColumn('ctm_sessions', c));
  const hasAgent = _ownerRowHasAgent();
  const db = writeLock.getDomainDb('core');
  const sql = `
    SELECT current_owner_instance_id, ${_ownerRowSelect(missing)},
           ${hasAgent ? 'EXISTS(SELECT 1 FROM agent_sessions a WHERE a.ctm_session_id = ctm_sessions.id)' : '0'} AS has_agent
    FROM ctm_sessions WHERE id = ?
  `;
  let row;
  try {
    row = _ownerRowStatement(db, sql).get(id);
  } catch (error) {
    _evictOwnerRowStatement(db, sql);
    throw error;
  }
  return _ownerRowShape(row, missing);
}

// The batched sibling of getCtmSessionOwnerRow: ONE statement answers a whole frame's distinct ids
// (a box `sessions`/`sessions-delta` frame ran one per-id SELECT per row, ~566/s on the main thread).
// Same selected columns and same agent_sessions EXISTS subquery, so every Map value
// is byte-identical to `getCtmSessionOwnerRow(id)` for that id (same normalisation, same key order).
// The ids travel as a JSON array through `json_each(?)` (never N placeholders — the SQLite variable
// limit), and the statement is cached through the same `_ownerRowStatements` map keyed by (db, SQL
// text). An id with no ctm_sessions row is simply ABSENT from the Map; the caller reads that as the
// per-id null answer `{ exists:false, currentOwner:'' }`.
function getCtmSessionOwnerRows(ids) {
  const out = new Map();
  const seen = new Set();
  const distinct = [];
  for (const raw of Array.isArray(ids) ? ids : []) {
    const id = String(raw == null ? '' : raw).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    distinct.push(id);
  }
  if (distinct.length === 0) return out;
  const missing = _D5_OWNERSHIP_COLUMNS.filter((c) => !writeLock._tableHasColumn('ctm_sessions', c));
  const hasAgent = _ownerRowHasAgent();
  const db = writeLock.getDomainDb('core');
  const sql = `
    SELECT id, current_owner_instance_id, ${_ownerRowSelect(missing)},
           ${hasAgent ? 'EXISTS(SELECT 1 FROM agent_sessions a WHERE a.ctm_session_id = ctm_sessions.id)' : '0'} AS has_agent
    FROM ctm_sessions WHERE id IN (SELECT value FROM json_each(?))
  `;
  let rows;
  try {
    rows = _ownerRowStatement(db, sql).all(JSON.stringify(distinct));
  } catch (error) {
    _evictOwnerRowStatement(db, sql);
    throw error;
  }
  for (const row of rows) {
    if (!row) continue;
    out.set(String(row.id), _ownerRowShape(row, missing));
  }
  return out;
}

// restore-side backstop:
// listStartupTasks() above is restore's SOLE input — a ctm_sessions row that has no
// startup_tasks row (whatever the cause: a domain-routing bug, a write that exhausted its
// retries, manual surgery) is invisible to restore and the tab silently doesn't come back. This
// is a pure, read-only cross-check: sessions touched since `sinceIso` with NO startup_tasks row
// AND a "live-looking" agent transcript (a non-empty jsonl_path with file_size > 0 — i.e. an
// actual provider transcript was written, not just a bare ctm_sessions stub). Returns candidates
// for a one-line restore notice; callers must NOT use this to auto-spawn anything.
// Resurrection is a deliberately bigger, separate decision.
function findSessionsMissingStartupTask(sinceIso) {
  const d = writeLock.getDomainDb('core');
  const cutoff = String(sinceIso || '').trim();
  const rows = d.prepare(`
    SELECT c.id AS id, c.title AS title, c.updated_at AS updated_at,
           a.agent_session_id AS agent_session_id, a.jsonl_path AS jsonl_path, a.file_size AS file_size
    FROM ctm_sessions c
    LEFT JOIN startup_tasks t ON t.ctm_session_id = c.id
    LEFT JOIN agent_sessions a ON a.ctm_session_id = c.id
    WHERE t.ctm_session_id IS NULL
      AND COALESCE(c.updated_at, '') != ''
      ${cutoff ? 'AND c.updated_at > ?' : ''}
  `).all(...(cutoff ? [cutoff] : []));
  const bySession = new Map();
  for (const r of rows) {
    if (!r.jsonl_path || !(Number(r.file_size) > 0)) continue; // no live-looking transcript — skip
    if (!bySession.has(r.id)) {
      bySession.set(r.id, {
        sessionId: r.id, title: r.title || '', updatedAt: r.updated_at || '', agentSessionId: r.agent_session_id || '',
      });
    }
  }
  return [...bySession.values()];
}

function markStartupTaskParked(sessionId, opts = {}) {
  const id = String(sessionId || '').trim();
  if (!id || !writeLock._tableExists('startup_tasks')) return null;
  currentHosted._ensureHostedPrimarySchema();
  const d = writeLock.getDomainDb('core');
  const row = d.prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get(id);
  if (!row) return null;
  const reason = String(opts.reason || 'operator').trim().slice(0, 200);
  const cols = new Set(d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
  const sets = [];
  const vals = [];
  if (cols.has('status')) sets.push("status = 'parked'");
  if (cols.has('parked_at')) { sets.push('parked_at = ?'); vals.push(new Date().toISOString()); }
  if (cols.has('park_reason')) { sets.push('park_reason = ?'); vals.push(reason); }
  if (!sets.length) return _startupTaskRow(row);
  vals.push(id);
  d.transaction(() => {
    d.prepare(`UPDATE startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = ?`).run(...vals);
    _maybeEnqueueStartupTaskOutbox(d, id, 'upsert');
  })();
  // Parking is a STOPPED transition, but it no longer ships a transcript file
  // to a peer either — the transcript-file copy is removed entirely.
  recordSync.flushWal();
  return getStartupTask(id, { includeParked: true });
}

function reviveStartupTask(sessionId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const id = String(sessionId || '').trim();
  if (!id || !writeLock._tableExists('startup_tasks')) return null;
  currentHosted._ensureHostedPrimarySchema();
  const d = writeLock.getDomainDb('core');
  const row = d.prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get(id);
  if (!row) return null;
  const cols = new Set(d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
  const sets = [];
  const vals = [];
  if (cols.has('status')) sets.push("status = 'running'");
  if (cols.has('parked_at')) sets.push("parked_at = ''");
  if (cols.has('park_reason')) sets.push("park_reason = ''");
  if (cols.has('last_heartbeat')) { sets.push('last_heartbeat = ?'); vals.push(new Date().toISOString()); }
  if (!sets.length) return _startupTaskRow(row);
  vals.push(id);
  d.transaction(() => {
    d.prepare(`UPDATE startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = ?`).run(...vals);
    _maybeEnqueueStartupTaskOutbox(d, id, 'upsert');
  })();
  recordSync.flushWal();
  const value = getStartupTask(id);
  S._settingsShadow.recordWrite('reviveStartupTask', [sessionId], { primaryStart });
  return value;
}

function clearStartupTasks() {
  const d = writeLock.getDomainDb('core');
  const rows = writeLock._tableExists('startup_tasks') ? d.prepare('SELECT * FROM startup_tasks').all() : [];
  d.transaction(() => {
    for (const row of rows) {
      const id = String(row.ctm_session_id || '').trim();
      if (id) _maybeEnqueueStartupTaskOutbox(d, id, 'delete', { rawTask: row });
    }
    d.prepare('DELETE FROM startup_tasks').run();
  })();
  recordSync.flushWal();
}
exports.heartbeatStartupTasks = heartbeatStartupTasks;
exports._startupTaskRow = _startupTaskRow;
exports._syncSnapshotEntriesOnHandle = _syncSnapshotEntriesOnHandle;
exports.createSyncResyncSnapshot = createSyncResyncSnapshot;
exports.createSyncLocalSnapshot = createSyncLocalSnapshot;
exports.reconcileSyncOutbox = reconcileSyncOutbox;
exports.createHostedMigrationPack = createHostedMigrationPack;
exports._maybeEnqueueStartupTaskOutbox = _maybeEnqueueStartupTaskOutbox;
exports.updateStartupTaskWorkspaceMapping = updateStartupTaskWorkspaceMapping;
exports.addStartupTask = addStartupTask;
exports.updateStartupTaskLabel = updateStartupTaskLabel;
exports.updateStartupTaskTitle = updateStartupTaskTitle;
exports.updateStartupTaskMcpProfile = updateStartupTaskMcpProfile;
exports.updateStartupTaskAgentSession = updateStartupTaskAgentSession;
exports.updateStartupTaskClaudeSession = updateStartupTaskClaudeSession;
exports.updateStartupTaskBranch = updateStartupTaskBranch;
exports.updateStartupTaskCwd = updateStartupTaskCwd;
exports.updateStartupTaskAttentionDismissal = updateStartupTaskAttentionDismissal;
exports.updateStartupTaskLifecycle = updateStartupTaskLifecycle;
exports.backfillMemdaStartupTaskActivity = backfillMemdaStartupTaskActivity;
exports.removeStartupTask = removeStartupTask;
exports.markStartupTaskExited = markStartupTaskExited;
exports._startupTaskRestorable = _startupTaskRestorable;
exports.getStartupTask = getStartupTask;
exports.repointStartupTaskWorkspace = repointStartupTaskWorkspace;
exports.offerStoppedSessionHandoff = offerStoppedSessionHandoff;
exports.listStartupTasks = listStartupTasks;
exports.getCtmSessionOwnerRow = getCtmSessionOwnerRow;
exports.getCtmSessionOwnerRows = getCtmSessionOwnerRows;
exports.findSessionsMissingStartupTask = findSessionsMissingStartupTask;
exports.markStartupTaskParked = markStartupTaskParked;
exports.reviveStartupTask = reviveStartupTask;
exports.clearStartupTasks = clearStartupTasks;
