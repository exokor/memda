const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const pquickCheck = require('./02-quick-check');
const writeLock = require('./03-write-lock');
const currentHosted = require('./06-current-hosted');
const recordSync = require('./14-record-sync');
const normalizeReview = require('./19-normalize-review');
const getSession3 = require('./25-get-session-3');
const { titleRank, titleRankSql } = require('../../lib/session-title/policy');
const os = require('os');



/**
 * Upsert a CTM session + optionally link/update an agent session.
 * Replaces the old upsertSession that wrote to the monolithic `sessions` table.
 */
/**
 * Upsert a CTM session + optional agent session in one transaction.
 *
 * @param {string} id - ctm_session_id (tab UUID)
 * @param {Object} data
 * @param {Object} [opts]
 * @param {boolean} [opts.allowReclaim=false] - Allow reassigning an agent_session_id
 *   that's already mapped to a DIFFERENT ctm_session. Default is FALSE — throws
 *   E_CROSS_TAB_CLAIM if another tab already owns this agent_session_id. Callers
 *   that know they're doing a legit re-link (e.g. repair tools) can pass true.
 * @param {import('better-sqlite3').Database} [opts.dbHandle] - Enlist this call in a
 *   handle a CALLER already opened (e.g. createSessionWithStartupTask's own
 *   getDomainDb('core') handle), instead of resolving a fresh one here. This is what
 *   makes a wrapper's `d.transaction(() => { ...; upsertSession(...); })` a true single
 *   atomic unit post-domain-split: without it, upsertSession's own getDomainDb('core')
 *   call could (pre-fix, getDb()) resolve to a DIFFERENT connection than the wrapper's
 *   — two handles to two files, nested transaction=no-op, "atomic" in name only. See
 *   createSessionWithStartupTask and importHostedMigrationPack for the two call sites
 *   this closes.
 * @throws {Error} with code='E_CROSS_TAB_CLAIM' if the agent_session_id is
 *   already claimed by a different ctm_session and allowReclaim is not set.
 */
function upsertSession(id, data, opts) {
  const allowReclaim = !!(opts && opts.allowReclaim);
  // core: ctm_sessions/agent_sessions. Default to the domain-routed handle (a no-op
  // pre-flip/flag-off, per getDomainDb's own contract) so a caller that does NOT pass
  // its own handle still lands on the sibling once core has flipped — this was the
  // bug: a bare getDb() here kept resolving to the base file (whose core tables
  // are renamed to _retired_split__* post-flip) regardless of who called it.
  const d = (opts && opts.dbHandle) || writeLock.getDomainDb('core');
  // Normalize project_path: resolve worktree paths to git repo root
  if (data.projectPath) data.projectPath = syncOutbox.resolveGitRoot(data.projectPath);

  const normalizedIdentity = syncOutbox._normalizeAgentSessionIdentity(data);
  const agentId = normalizedIdentity.agentSessionId;
  const providerResumeId = normalizedIdentity.providerResumeId;
  const provider = normalizedIdentity.provider || data.provider || '';
  const lineage = syncOutbox._normalizeAgentThreadLineage(data, normalizedIdentity);
  const hostedInstanceId = currentHosted._currentHostedInstanceId();
  const originInstanceId = syncOutbox._hostedToken(data.originInstanceId || data.origin_instance_id || hostedInstanceId, hostedInstanceId);
  const currentOwnerInstanceId = syncOutbox._hostedToken(data.currentOwnerInstanceId || data.current_owner_instance_id || hostedInstanceId, hostedInstanceId);
  const executionHostInstanceId = syncOutbox._hostedToken(data.executionHostInstanceId || data.execution_host_instance_id || currentOwnerInstanceId, currentOwnerInstanceId);
  const syncStatus = syncOutbox._hostedToken(data.syncStatus || data.sync_status || 'local_only', 'local_only');
  function throwCrossTabClaim(existingCtmSessionId) {
    const err = new Error(
      `agent_session_id ${agentId} is already claimed by ctm_session ${existingCtmSessionId} (refusing cross-tab claim for ${id})`
    );
    err.code = 'E_CROSS_TAB_CLAIM';
    err.existingCtmSessionId = existingCtmSessionId;
    err.attemptedCtmSessionId = id;
    err.agentSessionId = agentId;
    throw err;
  }
  const ctmParams = {
    id,
    provider,
    project_path: data.projectPath || '',
    cwd: data.cwd || '',
    title: data.title || '',
    title_source: data.titleSource || '',
    title_status: data.titleStatus || '',
    title_status_reason: data.titleStatusReason || '',
    title_updated_at: data.titleUpdatedAt || ((data.titleSource || data.titleStatus || data.titleStatusReason) ? new Date().toISOString() : ''),
    // Every write derives the tier-1 flag from the SOURCE — `user_renamed` is 1 iff
    // the write is the owner's own ('user'). A caller that names only the source (the recent-session
    // index forwarded by persistRecentSessionIndex) must not land a rank-50 title with the
    // flag cleared: the next tier-2/3 write would then overwrite the owner's name.
    user_renamed: (data.userRenamed || data.titleSource === 'user') ? 1 : 0,
    starred: data.starred ? 1 : 0,
    created_at: getSession3.normalizeDbCreatedAt(data.createdAt),
    origin_instance_id: originInstanceId,
    current_owner_instance_id: currentOwnerInstanceId,
    execution_host_instance_id: executionHostInstanceId,
    sync_status: syncStatus,
  };
  const agentParams = (agentId && agentId !== '__CLEAR__') ? {
    agent_session_id: agentId,
    ctm_session_id: id,
    origin_instance_id: originInstanceId,
    provider,
    model_provider: data.modelProvider || data.model_provider || '',
    model_selected: data.modelSelected || data.model_selected || '',
    provider_resume_id: providerResumeId || '',
    project_path: data.projectPath || '',
    jsonl_path: data.jsonlPath || '',
    title: data.title || '',
    first_message: data.firstMessage || '',
    last_user_content: data.lastUserContent || data.last_user_content || '',
    first_assistant_text: data.firstAssistantText || data.first_assistant_text || '',
    rename_name: data.renameName || data.rename_name || '',
    file_size: data.fileSize || 0,
    import_parser_version: Number(data.importParserVersion || data.import_parser_version || 0) || 0,
    compact_bak_size: Number(data.compactBakSize || data.compact_bak_size || 0) || 0,
    tokens_total: data.tokensTotal ?? data.tokens_total ?? null,
    tokens_ctx: data.tokensCtx ?? data.tokens_ctx ?? null,
    tokens_window: data.tokensWindow ?? data.tokens_window ?? null,
    tokens_exact: Number(data.tokensExact ?? data.tokens_exact ?? 0) || 0,
    tokens_breakdown: data.tokensBreakdown ?? data.tokens_breakdown ?? null,
    tokens_updated_at: data.tokensUpdatedAt || data.tokens_updated_at || '',
    modified_at: data.modifiedAt || '',
    hostname: data.hostname || '',
    model: data.model || '',
    git_branch: data.gitBranch || '',
    user_msg_count: data.userMsgCount || 0,
    slug: data.slug || '',
    thread_source: lineage.thread_source,
    parent_agent_session_id: lineage.parent_agent_session_id,
    agent_nickname: lineage.agent_nickname,
    agent_role: lineage.agent_role,
    allow_reclaim: allowReclaim ? 1 : 0,
  } : null;

  function _isReclaimableAgentStub(ownerId) { // the watcher's own stub (ctm id == agent id), no ACTIVE startup task
    return !!agentId && ownerId === agentId && ownerId !== id && !d.prepare("SELECT 1 FROM startup_tasks WHERE ctm_session_id = ? AND COALESCE(status, 'running') NOT IN ('exited', 'stopped', 'completed', 'killed') LIMIT 1").get(ownerId);
  }

  function retireClaimedAgentCtmStub() {
    if (!agentId || agentId === id) return;
    const alias = d.prepare(`
      SELECT id, title, user_renamed, starred, title_source, title_status,
        title_status_reason, title_updated_at
      FROM ctm_sessions
      WHERE id = ?
    `).get(agentId);
    if (!alias || !_isReclaimableAgentStub(agentId)) return;

    const owner = d.prepare(`
      SELECT id, title, user_renamed, title_source, starred
      FROM ctm_sessions
      WHERE id = ?
    `).get(id);
    if (!owner) return;

    const aliasTitle = String(alias.title || '').trim();
    const aliasUserRenamed = !!alias.user_renamed;
    // Copy the alias title iff its source RANKS ABOVE the owner's — a program/ai/default
    // alias never overwrites a higher-tier owner title, and an alias at rank 0 never copies OVER a titled owner (an untitled owner takes any alias title).
    const shouldCopyTitle = !!aliasTitle && (!String(owner.title || '').trim() || titleRank(alias) > titleRank(owner));
    const shouldCopyStar = !!alias.starred && !owner.starred;

    if (shouldCopyTitle || shouldCopyStar) {
      d.prepare(`
        UPDATE ctm_sessions SET
          title = CASE WHEN ? THEN ? ELSE title END,
          title_source = CASE WHEN ? THEN COALESCE(NULLIF(?, ''), CASE WHEN ? THEN 'user' ELSE title_source END) ELSE title_source END,
          title_status = CASE WHEN ? THEN COALESCE(NULLIF(?, ''), CASE WHEN ? THEN 'user_renamed' ELSE title_status END) ELSE title_status END,
          title_status_reason = CASE WHEN ? THEN COALESCE(NULLIF(?, ''), title_status_reason) ELSE title_status_reason END,
          title_updated_at = CASE WHEN ? THEN COALESCE(NULLIF(?, ''), datetime('now')) ELSE title_updated_at END,
          user_renamed = CASE WHEN ? THEN 1 ELSE user_renamed END,
          starred = CASE WHEN ? THEN 1 ELSE starred END,
          updated_at = datetime('now')
        WHERE id = ?
      `).run(
        shouldCopyTitle ? 1 : 0, aliasTitle,
        shouldCopyTitle ? 1 : 0, alias.title_source || '', aliasUserRenamed ? 1 : 0,
        shouldCopyTitle ? 1 : 0, alias.title_status || '', aliasUserRenamed ? 1 : 0,
        shouldCopyTitle ? 1 : 0, alias.title_status_reason || '',
        shouldCopyTitle ? 1 : 0, alias.title_updated_at || '',
        shouldCopyTitle && aliasUserRenamed ? 1 : 0,
        shouldCopyStar ? 1 : 0,
        id,
      );
    }

    d.prepare('DELETE FROM ctm_sessions WHERE id = ?').run(agentId);
  }

  // The ON CONFLICT title decision is a rank comparison, evaluated in the statement.
  // `excluded` is the incoming row's pseudo-table; `ctm_sessions` is the stored row.
  const _rankExcluded = titleRankSql('excluded');
  const _rankStored = titleRankSql('ctm_sessions');
  const _losesToStored = `${_rankExcluded} < ${_rankStored}`;

  // Wrap both upserts in a transaction to keep ctm_sessions + agent_sessions atomic
  const txn = d.transaction(() => {
    // Upsert ctm_sessions
    d.prepare(`
      INSERT INTO ctm_sessions (
        id, provider, project_path, cwd, title, title_source, title_status, title_status_reason,
        title_updated_at, user_renamed, starred, created_at,
        origin_instance_id, current_owner_instance_id, execution_host_instance_id, sync_status
      )
      VALUES (
        @id, @provider, @project_path, @cwd, @title, @title_source, @title_status, @title_status_reason,
        NULLIF(@title_updated_at, ''), @user_renamed, @starred, COALESCE(NULLIF(@created_at, ''), datetime('now')),
        @origin_instance_id, @current_owner_instance_id, @execution_host_instance_id, @sync_status
      )
      ON CONFLICT(id) DO UPDATE SET
        provider = COALESCE(NULLIF(excluded.provider, ''), ctm_sessions.provider),
        project_path = COALESCE(NULLIF(excluded.project_path, ''), ctm_sessions.project_path),
        cwd = COALESCE(NULLIF(excluded.cwd, ''), ctm_sessions.cwd),
        title = CASE WHEN ${_losesToStored} THEN ctm_sessions.title ELSE COALESCE(NULLIF(excluded.title, ''), ctm_sessions.title) END,
        title_source = CASE WHEN ${_losesToStored} THEN ctm_sessions.title_source ELSE COALESCE(NULLIF(excluded.title_source, ''), ctm_sessions.title_source) END,
        title_status = CASE WHEN ${_losesToStored} THEN ctm_sessions.title_status ELSE COALESCE(NULLIF(excluded.title_status, ''), ctm_sessions.title_status) END,
        title_status_reason = CASE WHEN ${_losesToStored} THEN ctm_sessions.title_status_reason ELSE COALESCE(NULLIF(excluded.title_status_reason, ''), ctm_sessions.title_status_reason) END,
        title_updated_at = CASE
          WHEN ${_losesToStored} THEN ctm_sessions.title_updated_at
          WHEN excluded.title_source != '' OR excluded.title_status != '' OR excluded.title_status_reason != ''
          THEN COALESCE(excluded.title_updated_at, datetime('now'))
          ELSE ctm_sessions.title_updated_at
        END,
        user_renamed = CASE WHEN ${_losesToStored} THEN ctm_sessions.user_renamed WHEN excluded.user_renamed THEN 1 ELSE ctm_sessions.user_renamed END,
        starred = CASE WHEN excluded.starred THEN 1 ELSE ctm_sessions.starred END,
        origin_instance_id = CASE
          WHEN COALESCE(ctm_sessions.origin_instance_id, '') = '' THEN excluded.origin_instance_id
          ELSE ctm_sessions.origin_instance_id
        END,
        current_owner_instance_id = CASE
          WHEN COALESCE(ctm_sessions.current_owner_instance_id, '') = '' THEN excluded.current_owner_instance_id
          ELSE ctm_sessions.current_owner_instance_id
        END,
        execution_host_instance_id = CASE
          WHEN COALESCE(ctm_sessions.execution_host_instance_id, '') = '' THEN excluded.execution_host_instance_id
          ELSE ctm_sessions.execution_host_instance_id
        END,
        sync_status = CASE
          WHEN COALESCE(ctm_sessions.sync_status, '') = '' THEN excluded.sync_status
          ELSE ctm_sessions.sync_status
        END,
        updated_at = datetime('now')
    `).run(ctmParams);
    S.acquireResourceLease(d, {
      resourceType: 'ctm_session',
      resourceId: id,
      holderInstanceId: currentOwnerInstanceId,
      leaseSeconds: 30,
    });

    // If agent session data provided, upsert agent_sessions
    if (agentParams) {
      if (!allowReclaim) {
        const existing = d.prepare(
          'SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?'
        ).get(agentId);
        if (existing && existing.ctm_session_id && existing.ctm_session_id !== id) {
          // A tab resuming a transcript the watcher indexed as its own stub is the claim that stub awaits;
          // refusing it left the tab with no startup_tasks row, lost on the next restart (nightly Linux).
          // A stub opened as a live tab keeps its running startup task and stays protected.
          if (!_isReclaimableAgentStub(existing.ctm_session_id)) throwCrossTabClaim(existing.ctm_session_id);
          agentParams.allow_reclaim = 1;
        }
      }
      const result = d.prepare(`
        INSERT INTO agent_sessions (agent_session_id, ctm_session_id, origin_instance_id, provider, model_provider, model_selected, provider_resume_id, project_path, jsonl_path, title,
          first_message, last_user_content, first_assistant_text, rename_name, file_size, import_parser_version, compact_bak_size,
          tokens_total, tokens_ctx, tokens_window, tokens_exact, tokens_breakdown, tokens_updated_at,
          modified_at, hostname, model, git_branch, user_msg_count, slug,
          thread_source, parent_agent_session_id, agent_nickname, agent_role)
        VALUES (@agent_session_id, @ctm_session_id, @origin_instance_id, @provider, @model_provider, @model_selected, @provider_resume_id, @project_path, @jsonl_path, @title,
          @first_message, @last_user_content, @first_assistant_text, @rename_name, @file_size, @import_parser_version, @compact_bak_size,
          @tokens_total, @tokens_ctx, @tokens_window, @tokens_exact, @tokens_breakdown, @tokens_updated_at,
          @modified_at, @hostname, @model, @git_branch, @user_msg_count, @slug,
          @thread_source, @parent_agent_session_id, @agent_nickname, @agent_role)
        ON CONFLICT(agent_session_id) DO UPDATE SET
          ctm_session_id = excluded.ctm_session_id,
          origin_instance_id = CASE
            WHEN COALESCE(agent_sessions.origin_instance_id, '') = '' THEN excluded.origin_instance_id
            ELSE agent_sessions.origin_instance_id
          END,
          provider = COALESCE(NULLIF(excluded.provider, ''), agent_sessions.provider),
          model_provider = COALESCE(NULLIF(excluded.model_provider, ''), agent_sessions.model_provider),
          model_selected = COALESCE(NULLIF(excluded.model_selected, ''), agent_sessions.model_selected),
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
          updated_at = datetime('now')
        WHERE @allow_reclaim = 1
           OR agent_sessions.ctm_session_id IS NULL
           OR agent_sessions.ctm_session_id = excluded.ctm_session_id
      `).run(agentParams);
      if (!allowReclaim && result.changes === 0) {
        const existing = d.prepare(
          'SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?'
        ).get(agentId);
        throwCrossTabClaim(existing?.ctm_session_id || 'unknown');
      }
      retireClaimedAgentCtmStub();
    }
  });
  if (typeof txn.immediate === 'function') txn.immediate();
  else txn();
}

function importHostedMigrationPack(pack = {}, options = {}) {
  const { validateMigrationPack } = require('../../lib/migration-pack');
  const validation = validateMigrationPack(pack);
  if (!validation.ok) {
    const err = new Error(`invalid_migration_pack:${validation.errors.join(',')}`);
    err.code = 'INVALID_MIGRATION_PACK';
    err.validation = validation;
    throw err;
  }
  // workspace_bindings/startup_tasks (written below) and the upsertSession() call inside
  // this same transaction all touch core-domain tables — getDomainDb('core') is the one
  // handle that resolves correctly both pre- and post-flip. This was the SECOND
  // db.js-internal wrapper (createSessionWithStartupTask is the first) that wrapped a
  // bare-getDb() upsertSession() inside its own d.transaction() without passing its handle
  // through — a known latent hazard before this change converted upsertSession to accept dbHandle.
  const d = writeLock.getDomainDb('core');
  currentHosted._ensureHostedPrimarySchema(d);
  const targetInstanceId = syncOutbox._hostedToken(options.targetInstanceId || options.target_instance_id || currentHosted._currentHostedInstanceId(), '');
  const overwrite = !!options.overwrite;
  const files = Array.isArray(pack.files) ? pack.files : [];
  if (files.length && !options.metadataOnly && !options.metadata_only && !options.allowRunningImport && !options.allow_running_import) {
    const err = new Error('migration_pack_contains_db_snapshots_stop_ctm_or_use_metadata_only');
    err.code = 'MIGRATION_TARGET_RUNNING';
    err.validation = validation;
    throw err;
  }
  const stagedFiles = files.length && !options.metadataOnly && !options.metadata_only
    ? pquickCheck._stageHostedMigrationPackFiles(pack, validation, options)
    : [];
  let bindingsImported = 0;
  let tasksImported = 0;
  let tasksSkipped = 0;
  const bindings = Array.isArray(pack.sections?.workspaceBindings) ? pack.sections.workspaceBindings : [];
  const tasks = Array.isArray(pack.sections?.startupTasks) ? pack.sections.startupTasks : [];
  const txn = d.transaction(() => {
    for (const binding of bindings) {
      const logicalId = syncOutbox._hostedToken(binding.logicalId || binding.logical_id || binding.id || '', '');
      const hostPath = String(binding.hostPath || binding.host_path || '').trim();
      if (!logicalId || !hostPath) continue;
      d.prepare(`
        INSERT INTO workspace_bindings (logical_id, host_instance_id, host_path, git_remote, created_at, updated_at)
        VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
        ON CONFLICT(logical_id, host_instance_id) DO UPDATE SET
          host_path = excluded.host_path,
          git_remote = excluded.git_remote,
          updated_at = datetime('now')
      `).run(logicalId, targetInstanceId, hostPath, S.normalizeGitRemote(binding.gitRemote || binding.git_remote || ''));
      bindingsImported += 1;
    }
    for (const task of tasks) {
      const sessionId = String(task.sessionId || task.session_id || task.ctm_session_id || '').trim();
      if (!sessionId) continue;
      const exists = d.prepare('SELECT 1 FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId);
      if (exists && !overwrite) {
        tasksSkipped += 1;
        continue;
      }
      normalizeReview._insertStartupTaskRow(d, {
        sessionId,
        label: task.label || '',
        cmd: task.cmd || '',
        args: Array.isArray(task.args) ? task.args : [],
        cwd: task.cwd || '',
        model_id: task.modelId || task.model_id || null,
        type: task.type || 'pty',
        chatSessionId: task.chatSessionId || task.chat_session_id || null,
      });
      upsertSession(sessionId, {
        provider: task.type === 'memda' ? 'memda' : '',
        cwd: task.cwd || '',
        projectPath: task.cwd || '',
        title: task.label || '',
        createdAt: task.createdAt || task.created_at || '',
      }, { allowReclaim: true, dbHandle: d });
      const cols = new Set(d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
      const sets = [];
      const vals = [];
      if (cols.has('status')) sets.push("status = 'parked'");
      if (cols.has('parked_at')) { sets.push('parked_at = ?'); vals.push(new Date().toISOString()); }
      if (cols.has('park_reason')) { sets.push('park_reason = ?'); vals.push('migration_import'); }
      if (cols.has('workspace_logical_id')) { sets.push('workspace_logical_id = ?'); vals.push(task.workspaceLogicalId || task.workspace_logical_id || ''); }
      if (cols.has('workspace_rel_path')) { sets.push('workspace_rel_path = ?'); vals.push(task.workspaceRelPath || task.workspace_rel_path || ''); }
      if (cols.has('origin_instance_id')) { sets.push('origin_instance_id = ?'); vals.push(task.originInstanceId || task.origin_instance_id || validation.sourceInstanceId || ''); }
      if (cols.has('current_owner_instance_id')) { sets.push('current_owner_instance_id = ?'); vals.push(targetInstanceId); }
      if (cols.has('branch')) { sets.push('branch = ?'); vals.push(task.branch || null); }
      if (cols.has('worktree_path')) { sets.push('worktree_path = ?'); vals.push(task.worktreePath || task.worktree_path || null); }
      vals.push(sessionId);
      if (sets.length) d.prepare(`UPDATE startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = ?`).run(...vals);
      tasksImported += 1;
    }
  });
  txn();
  recordSync.flushWal();
  return {
    ok: true,
    validation,
    targetInstanceId,
    target_instance_id: targetInstanceId,
    imported: { workspaceBindings: bindingsImported, startupTasks: tasksImported },
    skipped: { startupTasks: tasksSkipped },
    stagedFiles,
    staged_files: stagedFiles,
  };
}

// Conversation metadata is deliberately independent from the canonical row projection.
// Provider adapters commit rows, source progress, projection state, and publication through
// commitConversationDelta(); this projector may only update session-list metadata.
function projectSessionMetadata(payload = {}) {
  const sessionId = String(payload.session_id || '').trim();
  if (!sessionId) return { ok: false, reason: 'no-session' };
  const d = writeLock.getDomainDb('core');
  const agentRow = d.prepare(
    'SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ? LIMIT 1'
  ).get(sessionId);
  const ctmId = String(agentRow?.ctm_session_id || sessionId);
  const modifiedAt = String(payload.last_message_at || payload.modified_at || '');
  try {
    upsertSession(ctmId, {
      provider: '',
      modelProvider: payload.model_provider || '',
      projectPath: payload.project_path || '',
      title: payload.title || '',
      createdAt: payload.session_created_at || '',
      agentSessionId: sessionId,
      firstMessage: payload.first_message || '',
      lastUserContent: payload.last_user_content || '',
      firstAssistantText: payload.first_assistant_text || '',
      renameName: payload.rename_name || '',
      fileSize: Number(payload.file_size || 0),
      importParserVersion: Number(payload.import_parser_version || 0),
      compactBakSize: Number(payload.compact_bak_size || 0),
      tokensTotal: payload.tokens_total ?? null,
      tokensCtx: payload.tokens_ctx ?? null,
      tokensWindow: payload.tokens_window ?? null,
      tokensExact: Number(payload.tokens_exact || 0),
      tokensBreakdown: payload.tokens_breakdown ?? null,
      tokensUpdatedAt: payload.tokens_total != null
        ? (payload.tokens_updated_at || new Date().toISOString())
        : '',
      modifiedAt,
      hostname: payload.hostname || os.hostname(),
      model: payload.model_id || '',
      gitBranch: payload.git_branch || '',
      userMsgCount: Number(payload.user_msg_count || 0),
    });
    return { ok: true, ctmSessionId: ctmId };
  } catch (error) {
    console.error('[db] canonical session metadata upsert failed:', error.message);
    return { ok: false, reason: 'metadata-upsert-failed', error: error.message };
  }
}
// Persist a token-usage summary (see lib/session-token-usage.js). Upserts so a
// session whose conversation row doesn't exist yet still records its tokens.
function updateSessionTokens(sessionId, summary) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  if (!sessionId || !summary) return;
  const totalTokens = Math.max(0, Math.round(Number(summary.total) || 0));
  if (summary.exact && totalTokens <= 0) return;
  let breakdownObj = summary.breakdown && typeof summary.breakdown === 'object' && !Array.isArray(summary.breakdown)
    ? { ...summary.breakdown }
    : null;
  const rawCost = summary.costUsd ?? summary.cost;
  const cost = rawCost == null ? null : Number(rawCost);
  if (Number.isFinite(cost) && cost >= 0) {
    breakdownObj = breakdownObj || {};
    breakdownObj.costUsd = cost;
    if (summary.costSource || summary.cost_source) breakdownObj.costSource = summary.costSource || summary.cost_source;
    if (summary.costFormula || summary.cost_formula) breakdownObj.costFormula = summary.costFormula || summary.cost_formula;
  }
  const breakdown = breakdownObj ? JSON.stringify(breakdownObj) : null;
  const identity = getSession3.getSessionIdentity(sessionId);
  const ctmId = identity?.ctm_session_id || sessionId;
  const agentId = identity?.primary_agent_session_id || sessionId;
  upsertSession(ctmId, {
    agentSessionId: agentId,
    tokensTotal: totalTokens,
    tokensCtx: summary.exact && summary.ctx != null ? Math.max(0, Math.round(Number(summary.ctx) || 0)) : null,
    tokensWindow: Number(summary.ctxWindow) > 0 ? Math.round(Number(summary.ctxWindow)) : null,
    tokensExact: summary.exact ? 1 : 0,
    tokensBreakdown: breakdown,
    tokensUpdatedAt: new Date().toISOString(),
  });
  recordSync.flushWal();
  S._settingsShadow.recordWrite('updateSessionTokens', [sessionId, summary], { primaryStart });
}
exports.upsertSession = upsertSession;
exports.importHostedMigrationPack = importHostedMigrationPack;
exports.projectSessionMetadata = projectSessionMetadata;
exports.updateSessionTokens = updateSessionTokens;
