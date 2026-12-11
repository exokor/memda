const S = require('../state');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { homeDir } = require('@memda/shared/platform/fs-path.js');


function setErrorSink(sink) {
  if (!sink || typeof sink.report !== 'function') return;
  S.dbErrorSink = sink;
  S.transcriptStore.setErrorSink?.(sink);
  S.rowCursorRegistry.setErrorSink?.(sink);
  try {
    require('../../lib/domain-split-migration').setErrorSink?.(sink);
  } catch (error) {
    S.dbErrorSink.report('db:error-sink:domain-split-injection', error);
  }
}
function _reportDbError(scope, error, details) {
  S.dbErrorSink.report(`db:${scope}`, error, details);
}
function _expectedSqlite(scope) {
  S.dbErrorSink.expected(`db:${scope}`);
}

function _ctmShadowSourceIdentity() {
  const sqlitePath = S.currentDbPath || S.DEFAULT_DB_PATH;
  return sqlitePath ? { schema: 'ctm', sqlitePath } : null;
}

function _shadowPrimaryStart() {
  return process.hrtime.bigint();
}

function _pathIsWithin(candidate, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function _assertDevDbPathIsNotPrimary(dbPath) {
  if (require('../../lib/env-flags').boolFlag('CTM_ALLOW_PRIMARY_DB', false)) return;
  // Unmerged branch code (a linked git worktree) must never open -- and so never migrate --
  // the primary DB; see packages/shared/linked-worktree.js. A primary or npm install is never a linked worktree.
  const linkedWorktree = require('@memda/shared/linked-worktree').isLinkedWorktreeCheckout(S.__dirname);
  if (!process.env.DEV_CTM_PORT && !linkedWorktree) return;
  const defaultPrimaryDir = require('../../lib/data-dir').getDefaultDataDir();
  const configuredPrimaryDir = process.env.CTM_PRIMARY_DATA_DIR || process.env.CTM_PRODUCTION_DATA_DIR;
  const primaryDirs = [defaultPrimaryDir, configuredPrimaryDir].filter(Boolean);
  if (!primaryDirs.some((primaryDir) => _pathIsWithin(dbPath, primaryDir))) return;

  const error = new Error(`CTM_PRIMARY_DB_REFUSED_IN_DEV: refusing ${path.resolve(dbPath)} while ${linkedWorktree ? 'running from a linked git worktree (unmerged branch code); set CTM_DATA_DIR to a scratch dir' : 'DEV_CTM_PORT is set'}`);
  error.code = 'CTM_PRIMARY_DB_REFUSED_IN_DEV';
  throw error;
}
function _maybeInstrumentMainDb(handle, opts) {
  try { return S._mainDbCensus ? S._mainDbCensus.maybeInstrument(handle, opts) : handle; } catch { return handle; }
}
function getMainDbBudget(opts = {}) {
  try {
    return S._mainDbCensus && typeof S._mainDbCensus.getBudget === 'function'
      ? S._mainDbCensus.getBudget(opts)
      : { enabled: false, reason: 'main-db-census-unavailable' };
  } catch (e) {
    return { enabled: false, error: e.message };
  }
}
function registerInstanceIdentityInvalidator(fn) {
  if (typeof fn === 'function') S._instanceIdentityInvalidator = fn;
}
function _invalidateInstanceIdentityAccessMemo(reason) {
  if (!S._instanceIdentityInvalidator) return;
  try {
    S._instanceIdentityInvalidator(reason);
  } catch { /* expected: mid-teardown or a stale registration; the next getInstanceIdentity() derives from scratch regardless */ }
}

function _normalizeUserPath(value) {
  const raw = String(value || '').trim().replace(/[\r\n\0]/g, '');
  if (!raw) return '';
  const expanded = raw === '~'
    ? homeDir()
    : raw.replace(/^~(?=\/|$)/, homeDir() || '~');
  return path.resolve(expanded);
}

function _ensureBackupDir(dir) {
  const target = _normalizeUserPath(dir || S.BACKUP_DIR || S.DEFAULT_BACKUP_DIR);
  if (!target) throw new Error('Backup directory is empty');
  fs.mkdirSync(target, { recursive: true });
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) throw new Error('Backup path is not a directory');
  return target;
}

function _moveFileAcrossDevices(src, dst) {
  try {
    fs.renameSync(src, dst);
    return;
  } catch (err) {
    if (err && err.code !== 'EXDEV') throw err;
  }
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
  fs.unlinkSync(src);
}

function _ctmBackupFile(name) {
  return /^(task-manager-.+\.db(?:\.gz)?|images-.+\.tar\.gz)$/i.test(String(name || ''));
}

function moveBackupsToDir(targetDir, opts = {}) {
  const previous = S.BACKUP_DIR;
  const target = _ensureBackupDir(targetDir || S.DEFAULT_BACKUP_DIR);
  const moved = [];
  const skipped = [];
  if (path.resolve(previous) !== path.resolve(target) && fs.existsSync(previous)) {
    for (const name of fs.readdirSync(previous)) {
      if (!_ctmBackupFile(name)) continue;
      const src = path.join(previous, name);
      const dst = path.join(target, name);
      try {
        if (fs.existsSync(dst)) {
          skipped.push({ name, reason: 'exists' });
          continue;
        }
        _moveFileAcrossDevices(src, dst);
        moved.push(name);
      } catch (e) {
        skipped.push({ name, reason: e.message });
        if (opts.failFast !== false) throw e;
      }
    }
  }
  return { ok: true, previous_backup_dir: previous, backup_dir: target, moved, skipped };
}

// Backup retention: a plain module value; the setter validates but never
// persists, so writing the setting is the caller's job (api/backup-retention.js PUT).
function getBackupRetentionDays() { return S.BACKUP_RETENTION_DAYS; }
function setBackupRetentionDays(days) {
  S.BACKUP_RETENTION_DAYS = S.backupRetention.normalizeRetentionDays(days);
  return S.BACKUP_RETENTION_DAYS;
}

/**
 * Resolve a project path to its git repository root.
 * Converts worktree paths to the actual repo root.
 * Returns the original path if not inside a git repo or on error.
 */
function resolveGitRoot(projectPath) {
  if (!projectPath) return projectPath;
  const cached = S._gitRootCache.get(projectPath);
  if (cached !== undefined) return cached;
  try {
    const root = S.execFileSync('git', ['-C', projectPath, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', timeout: 3000, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    if (root) {
      S._gitRootCache.set(projectPath, root);
      return root;
    }
  } catch {}
  S._gitRootCache.set(projectPath, projectPath);
  return projectPath;
}

function _codexFileAgentSessionId(jsonlPath) {
  try {
    const filePath = String(jsonlPath || '').trim();
    if (!filePath) return '';
    const pathId = S.codexRolloutIdFromPath(filePath);
    if (!pathId && !String(path.basename(filePath || '')).startsWith('rollout-')) return '';
    const meta = S.readCodexRolloutMetadata(filePath) || {};
    return String(meta.id || pathId || '').trim();
  } catch {
    return '';
  }
}

function _looksLikeCodexRolloutBasename(value) {
  return /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || '').trim());
}

function _codexRolloutBasenameAgentSessionId(value) {
  const match = String(value || '').trim().match(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return match ? match[1].toLowerCase() : '';
}

function _codexResumeAlias(value, canonicalId) {
  const clean = String(value || '').trim();
  if (!clean || clean === canonicalId || _looksLikeCodexRolloutBasename(clean)) return '';
  return clean;
}

function _normalizeAgentSessionIdentity(data = {}) {
  const jsonlPath = String(data.jsonlPath || '').trim();
  const codexFileAgentSessionId = _codexFileAgentSessionId(jsonlPath);
  const provider = (codexFileAgentSessionId || _codexRolloutBasenameAgentSessionId(data.agentSessionId))
    ? 'codex'
    : (S.normalizeAgentType(data.provider || '') || String(data.provider || '').toLowerCase());
  let agentSessionId = String(data.agentSessionId || '').trim();
  let providerResumeId = String(data.providerResumeId || data.resumeSessionId || '').trim();

  if (provider === 'codex') {
    const fileAgentSessionId = codexFileAgentSessionId || _codexRolloutBasenameAgentSessionId(agentSessionId);
    if (fileAgentSessionId) {
      if (agentSessionId && agentSessionId !== fileAgentSessionId) {
        if (!providerResumeId) providerResumeId = _codexResumeAlias(agentSessionId, fileAgentSessionId);
        const sourceLabel = jsonlPath ? path.basename(jsonlPath) : agentSessionId;
        console.error(
          `[db] Codex agent_session_id/jsonl mismatch; using rollout metadata id ${fileAgentSessionId.slice(0, 8)} ` +
          `instead of ${agentSessionId.slice(0, 8)} for ${sourceLabel}`
        );
      }
      agentSessionId = fileAgentSessionId;
    }
  }

  return { agentSessionId, providerResumeId, provider };
}

function _normalizeAgentThreadLineage(data = {}, normalizedIdentity = {}) {
  let meta = null;
  const jsonlPath = String(data.jsonlPath || '').trim();
  const provider = normalizedIdentity.provider || S.normalizeAgentType(data.provider || '') || String(data.provider || '').toLowerCase();
  if (provider === 'codex' && jsonlPath) { try { meta = S.readCodexRolloutMetadata(jsonlPath) || null; } catch {} }
  return {
    thread_source: String(data.threadSource || data.thread_source || meta?.thread_source || '').trim(),
    parent_agent_session_id: String(
      data.parentAgentSessionId
      || data.parent_agent_session_id
      || data.parentThreadId
      || data.parent_thread_id
      || meta?.parent_agent_session_id
      || meta?.parent_thread_id
      || ''
    ).trim(),
    agent_nickname: String(data.agentNickname || data.agent_nickname || meta?.agent_nickname || '').trim(),
    agent_role: String(data.agentRole || data.agent_role || meta?.agent_role || '').trim(),
  };
}

function getDb() {
  if (S.db) return S.db;
  throw new Error('Database not initialized. Call initDb() first.');
} // writable base-file handle, opened only inside a domain worker
function getBaseDbPath() {
  return S._baseDbPathOverride || S.currentDbPath || S.DEFAULT_DB_PATH;
}
function setBaseDbPath(p) {
  const next = p ? String(p) : null;
  if (next && S._baseFileHandle && path.resolve(next) !== path.resolve(S._baseDbPathOverride || '')) {
    try { S._baseFileHandle.close(); } catch {}
    S._baseFileHandle = null;
  }
  S._baseDbPathOverride = next;
}
function _resetBaseDbPathOverride() {
  if (S._baseFileHandle) { try { S._baseFileHandle.close(); } catch {} S._baseFileHandle = null; }
  S._baseDbPathOverride = null;
}
// Test/rollback hook: rollbackFlip un-flips a domain, so drop its sticky cache entry.
function _clearDomainFlipStickyCache(domain) {
  if (domain) S._domainFlipStickyCache.delete(domain); else S._domainFlipStickyCache.clear();
}

function _closeDomainHandles() {
  const errors = [];
  for (const [domain, handle] of S._domainHandles) {
    try {
      handle.close();
      S._domainHandles.delete(domain);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Failed to close CTM domain database handles');
}
function _tableExistsMemoTtlMs() {
  const n = Number(process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS);
  return Number.isFinite(n) && n >= 1000 ? n : 60000;
}
// Every site that drops the
// _tableExists answer drops the _tableColumns answer with it — they are the same fact about the
// same schema, and a DDL that adds a column must not leave a stale column list behind (the memo
// itself is created lazily by _tableColumns in db/parts/03-write-lock.js).
function _clearSchemaMemos() {
  S._tableExistsMemo.clear();
  if (S._tableColumnsMemo) S._tableColumnsMemo.clear();
}
function _invalidateTableExistsMemo() { _clearSchemaMemos(); }
function _enterSchemaMutation() { S._schemaMutationDepth++; _clearSchemaMemos(); }
function _exitSchemaMutation() { S._schemaMutationDepth = Math.max(0, S._schemaMutationDepth - 1); _clearSchemaMemos(); }

function _tableColumnsOnHandle(d, tableName) {
  if (!/^[A-Za-z0-9_]+$/.test(String(tableName || ''))) throw new Error('invalid table name');
  return new Set(d.prepare(`PRAGMA table_info(${tableName})`).all().map(c => c.name));
}

function _resetHostedPrimarySchemaMemo() {
  S._hostedSchemaEnsuredHandle = null;
  S._hostedSchemaEnsuredPath = '';
}

function _dbPathForHandle(d) {
  try {
    const row = d.prepare('PRAGMA database_list').get();
    return String(row?.file || S.currentDbPath || S.DEFAULT_DB_PATH || '');
  } catch {
    return String(S.currentDbPath || S.DEFAULT_DB_PATH || '');
  }
}

function _hostedPrimarySchemaCacheReady(d) {
  try {
    const exists = (tableName) => !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(tableName);
    return exists('ctm_sessions') && exists('startup_tasks');
  } catch {
    return false;
  }
}

function _hostedToken(value, fallback = '') {
  const raw = String(value || '').trim();
  const token = raw.replace(/[^a-zA-Z0-9_.:-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  return (token || fallback).slice(0, 160);
}

// The ONE hostname source for this process's instance identity.
// server.js stamps identity with lib/server-config.js `HOSTNAME = os.hostname()`; every
// db.js-originated caller must compute the same live fingerprint, so nothing here reads
// the HOSTNAME env var (a shell/launchd variable that can differ from os.hostname() and
// used to make the first caller of a boot decide the fingerprint -> spurious clone mint).
// The env var survives only in _hostIdentityFingerprints' compatible list, so a file
// stamped under the old env-first formula migrates in place.
function _identityHostname() {
  return os.hostname();
}

function _defaultHostedInstanceId(options = {}) {
  const fallback = S.defaultHostIdentityInstanceId({
    hostname: options.hostname || _identityHostname() || 'unknown-host',
    port: options.port || process.env.CTM_PORT || '3456',
  });
  return _hostedToken(options.fallbackInstanceId || process.env.CTM_INSTANCE_ID || process.env.CTM_INSTANCE_TAG || fallback, fallback);
}

function _hostIdentityDataDir() {
  return path.dirname(S.currentDbPath || S.DEFAULT_DB_PATH);
} // OS machine id read ONCE per process ('' memoized too); tests inject `machineId`
function _osMachineIdHashOnce() { if (S._osMachineIdHashMemo === null) S._osMachineIdHashMemo = S.readOsMachineIdHash(); return S._osMachineIdHashMemo; }

function _hostIdentityFingerprints(options = {}) {
  const hostname = options.hostname || _identityHostname();
  const port = options.port || process.env.CTM_PORT || '';
  const dataDir = _hostIdentityDataDir();
  const live = S.computeHostFingerprint({ hostname, port, dbPath: dataDir });
  // Before domain-separated owner workers existed, the fingerprint included the
  // physical SQLite filename. Accept those sibling-file fingerprints once so a
  // base/core/telemetry handle on the same host migrates in place instead of
  // minting a second owner identity. A database copied to another directory still
  // has a different fingerprint and continues to trigger clone detection.
  const legacyPaths = new Set([
    S.currentDbPath || S.DEFAULT_DB_PATH,
    path.join(dataDir, 'task-manager.db'),
    path.join(dataDir, 'core.db'),
    path.join(dataDir, 'telemetry.db'),
  ]);
  const compatible = [...legacyPaths].map(dbPath => S.computeHostFingerprint({
    hostname,
    port,
    dbPath,
  }));
  // Before one hostname source existed, a boot whose first identity caller was a
  // db.js accessor stamped the fingerprint with process.env.HOSTNAME. Accept those
  // env-hostname fingerprints (same port; the live data-dir path plus the same legacy
  // path list) so that file migrates in place instead of minting a new id.
  const envHostname = process.env.HOSTNAME;
  if (typeof envHostname === 'string' && envHostname && envHostname !== hostname) {
    for (const dbPath of [dataDir, ...legacyPaths]) {
      compatible.push(S.computeHostFingerprint({ hostname: envHostname, port, dbPath }));
    }
  }
  // Host-rename check (packages/shared/host-identity.js computeHostLocator): the live fingerprint's own
  // inputs minus the hostname, so a pure hostname change is told apart from a moved/copied data dir.
  const locator = S.computeHostLocator({ port, dbPath: dataDir });
  return { live, compatible, locator };
}

function _recordInstanceLineage(d, lineage) {
  if (!lineage || !lineage.priorInstanceId || !lineage.newInstanceId) return null;
  const crossHost = Number(lineage.crossHost) === 1 ? 1 : 0;
  const existing = d.prepare(`
    SELECT * FROM instance_lineage
    WHERE prior_instance_id = ? AND new_instance_id = ? AND reason = ?
    ORDER BY detected_at DESC LIMIT 1
  `).get(lineage.priorInstanceId, lineage.newInstanceId, lineage.reason || 'clone_detected');
  if (existing) return existing;
  d.prepare(`
    INSERT INTO instance_lineage (prior_instance_id, new_instance_id, reason, detected_at, cross_host)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    lineage.priorInstanceId,
    lineage.newInstanceId,
    lineage.reason || 'clone_detected',
    lineage.detectedAt || new Date().toISOString(),
    crossHost
  );
  return d.prepare('SELECT * FROM instance_lineage WHERE rowid = last_insert_rowid()').get();
}

function _parseSyncPayload(payload) {
  if (!payload) return {};
  if (typeof payload === 'object') return payload;
  try {
    const parsed = JSON.parse(String(payload || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function _syncPayloadText(payload) {
  try {
    return JSON.stringify(payload && typeof payload === 'object' ? payload : {});
  } catch {
    return '{}';
  }
}

function _sqliteNowText() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

// Peer sync is on when
// peers are configured; the old literal-'1' hybrid-sync enable flag is RETIRED, so no read of
// it may remain anywhere outside docs/. lib/hosted-sync-worker.js owns the CTM_SYNC_PEERS parse
// (deferred require: that module must not require db.js, and db.js is loaded by every data
// path). No memo: tests flip the peer list at runtime and the parse is a couple of string
// splits over a short value.
function _syncPeersConfigured() {
  return require('../../lib/hosted-sync-worker').parseSyncPeers(process.env).length > 0;
}

// Is a population assignment present? One point-read on the core handle, memo-free (a test and
// the owner both flip it at runtime) and safe before initDb — an unreadable handle is "no".
function _populationHistoryConfigured() {
  try {
    return S.populationHistoryStore.assignmentPresent() === true;
  } catch {
    return false;
  }
}

function _syncFeatureEnabled(kind = '') {
  // The `transcripts` producer
  // kind is RETIRED — no code ships a transcript file, a transcript chunk or a transcript manifest
  // between machines any more. Pinned OFF, so its old `CTM_SYNC_TRANSCRIPTS_ENABLED` switch is never read
  // and the population-history seed phase skips the raw-file work list entirely.
  if (String(kind || '').trim() === 'transcripts') return false;
  // The new journal is a SECOND, independent reason for the producer paths to run — an
  // owner-pinned population assignment (with no CTM_SYNC_PEERS) is a complete configuration on its
  // own. The per-kind kill switches below still apply either way.
  if (!_syncPeersConfigured() && !_populationHistoryConfigured()) return false;
  const token = String(kind || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  if (!token) return true;
  const flag = process.env[`CTM_SYNC_${token}_ENABLED`];
  return !['0', 'false', 'no', 'off'].includes(String(flag || '').trim().toLowerCase());
}

function _syncEntityId(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function _syncOptionalRowId(value) {
  const text = _syncEntityId(value);
  if (!text || text === '0') return '';
  return text;
}

function _syncJsonText(value, fallback = '[]') {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

function _syncInteger(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function _normalizeSqliteTimestamp(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString().slice(0, 19).replace('T', ' ');
  return raw.slice(0, 19).replace('T', ' ');
}

function _syncPayloadRecord(payload, key) {
  const record = payload && typeof payload === 'object' && payload[key] && typeof payload[key] === 'object'
    ? payload[key]
    : payload;
  return record && typeof record === 'object' ? record : {};
}

function _incomingSyncContentGeneration(raw = {}, payload = {}) {
  const value = raw.contentGeneration ?? raw.content_generation
    ?? payload.contentGeneration ?? payload.content_generation
    ?? payload.task?.contentGeneration ?? payload.task?.content_generation;
  return Math.max(1, Number(value ?? 1) || 1);
}

function _getSyncLocalEntityIdOnHandle(d, entityType, originInstanceId, originEntityId) {
  const type = _hostedToken(entityType || '', '');
  const origin = _hostedToken(originInstanceId || '', '');
  const entity = _syncEntityId(originEntityId);
  if (!type || !origin || !entity) return '';
  const row = d.prepare(`
    SELECT local_entity_id
    FROM sync_id_map
    WHERE entity_type = ? AND origin_instance_id = ? AND origin_entity_id = ?
  `).get(type, origin, entity);
  return _syncEntityId(row?.local_entity_id || '');
}

function _recordSyncIdMapOnHandle(d, entityType, originInstanceId, originEntityId, localEntityId) {
  const type = _hostedToken(entityType || '', '');
  const origin = _hostedToken(originInstanceId || '', '');
  const entity = _syncEntityId(originEntityId);
  const local = _syncEntityId(localEntityId);
  if (!type || !origin || !entity || !local) return;
  d.prepare(`
    INSERT INTO sync_id_map (entity_type, origin_instance_id, origin_entity_id, local_entity_id, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(entity_type, origin_instance_id, origin_entity_id) DO UPDATE SET
      local_entity_id = excluded.local_entity_id,
      updated_at = datetime('now')
  `).run(type, origin, entity, local);
}

function _recordSyncPeerConflictOnHandle(d, conflict = {}) {
  const source = _hostedToken(conflict.sourceInstanceId || conflict.source_instance_id || '', '');
  if (!source) throw new Error('source_instance_id required');
  const expected = Math.max(0, Number(conflict.expectedSeq || conflict.expected_seq || 0) || 0);
  const actual = Math.max(0, Number(conflict.actualSeq || conflict.actual_seq || 0) || 0);
  const reason = _hostedToken(conflict.reason || 'sync_conflict', 'sync_conflict');
  const detail = String(conflict.detail || '').slice(0, 2000);
  const conflictKey = String(conflict.conflictKey || conflict.conflict_key || `${reason}:${expected}:${actual}`).slice(0, 512);
  const now = _sqliteNowText();
  d.prepare(`
    INSERT INTO sync_peer_conflicts (
      source_instance_id, expected_seq, actual_seq, reason, detail, status, conflict_key, occurrences, last_seen_at
    )
    VALUES (?, ?, ?, ?, ?, 'open', ?, 1, ?)
    ON CONFLICT(source_instance_id, reason, conflict_key) WHERE status = 'open' AND conflict_key != '' DO UPDATE SET
      actual_seq = excluded.actual_seq,
      detail = excluded.detail,
      occurrences = sync_peer_conflicts.occurrences + 1,
      last_seen_at = excluded.last_seen_at
  `).run(source, expected, actual, reason, detail, conflictKey, now);
}

function _remapSyncForeignRowIdOnHandle(d, ctx = {}) {
  const originTargetId = _syncOptionalRowId(ctx.originTargetId ?? ctx.origin_target_id);
  if (!originTargetId) return null;
  const localTargetId = _getSyncLocalEntityIdOnHandle(d, ctx.targetEntityType || ctx.target_entity_type, ctx.originInstanceId || ctx.origin_instance_id, originTargetId);
  if (localTargetId) return _syncInteger(localTargetId, null);
  _recordSyncPeerConflictOnHandle(d, {
    sourceInstanceId: ctx.sourceInstanceId || ctx.source_instance_id,
    expectedSeq: 0,
    actualSeq: 0,
    reason: 'deferred_link',
    conflictKey: [
      'deferred_link',
      ctx.originInstanceId || ctx.origin_instance_id || '',
      ctx.entityType || ctx.entity_type || '',
      ctx.entityId || ctx.entity_id || '',
      ctx.field || '',
      ctx.targetEntityType || ctx.target_entity_type || '',
      originTargetId,
    ].join(':'),
    detail: JSON.stringify({
      entityType: ctx.entityType || ctx.entity_type || '',
      entityId: ctx.entityId || ctx.entity_id || '',
      field: ctx.field || '',
      targetEntityType: ctx.targetEntityType || ctx.target_entity_type || '',
      originTargetId,
    }),
  });
  return null;
}

function _syncPromptFtsOnHandle(d, id, title, content, tagsJson, previous = null) {
  if (previous) {
    try {
      d.prepare("INSERT INTO prompts_fts(prompts_fts, rowid, title, content, tags) VALUES('delete', ?, ?, ?, ?)")
        .run(id, previous.title ?? '', previous.content ?? '', previous.tags ?? '[]');
    } catch (error) {
      if (S.classifySqliteError(error) === 'sqlite_missing_relation') _expectedSqlite('prompt-fts:delete-missing');
      else _reportDbError('prompt-fts:delete', error);
    }
  }
  try {
    d.prepare('INSERT INTO prompts_fts(rowid, title, content, tags) VALUES(?, ?, ?, ?)').run(id, title, content, tagsJson);
  } catch (error) {
    if (S.classifySqliteError(error) === 'sqlite_missing_relation') _expectedSqlite('prompt-fts:insert-missing');
    else _reportDbError('prompt-fts:insert', error);
  }
}

function _deletePromptFtsOnHandle(d, id, row = {}) {
  try {
    d.prepare("INSERT INTO prompts_fts(prompts_fts, rowid, title, content, tags) VALUES('delete', ?, ?, ?, ?)")
      .run(id, row.title || '', row.content || '', row.tags || '[]');
  } catch (error) {
    if (S.classifySqliteError(error) === 'sqlite_missing_relation') {
      _expectedSqlite('prompt-fts:delete-missing');
      return;
    }
    _reportDbError('prompt-fts:delete', error);
    throw error;
  }
}

function _handleLegacyBackfillFailure(scope, missingScope, error) {
  if (S.classifySqliteError(error) === 'sqlite_missing_relation') {
    _expectedSqlite(missingScope);
    return false;
  }
  _reportDbError(scope, error, { severity: 'error' });
  return false;
}

function _applySyncFolderOnHandle(d, ctx = {}) {
  const folder = _syncPayloadRecord(ctx.payload, 'folder');
  const originEntityId = _syncEntityId(ctx.entityId || folder.id || '');
  if (!originEntityId) return { materialized: false, error: 'missing_origin_entity_id' };
  const mapped = _getSyncLocalEntityIdOnHandle(d, 'folder', ctx.originInstanceId, originEntityId);
  const mappedId = _syncInteger(mapped, 0);
  if (ctx.op === 'delete') {
    if (!mappedId) return { materialized: false, unmappedDelete: true };
    const changes = d.prepare('DELETE FROM folders WHERE id = ?').run(mappedId).changes || 0;
    return { materialized: changes > 0, localEntityId: String(mappedId), deleted: changes > 0 };
  }

  const cols = _tableColumnsOnHandle(d, 'folders');
  const existing = mappedId ? d.prepare('SELECT * FROM folders WHERE id = ?').get(mappedId) : null;
  const parentId = _remapSyncForeignRowIdOnHandle(d, {
    sourceInstanceId: ctx.sourceInstanceId,
    originInstanceId: ctx.originInstanceId,
    entityType: 'folder',
    entityId: originEntityId,
    field: 'parent_id',
    targetEntityType: 'folder',
    originTargetId: folder.parent_id,
  });
  const write = {};
  const set = (name, value) => { if (cols.has(name)) write[name] = value; };
  set('name', folder.name ?? existing?.name ?? 'Untitled');
  set('parent_id', parentId);
  set('color', folder.color ?? existing?.color ?? '#7aa2f7');
  set('sort_order', _syncInteger(folder.sort_order, _syncInteger(existing?.sort_order, 0)));
  set('origin_instance_id', ctx.originInstanceId);
  set('current_owner_instance_id', ctx.currentOwnerInstanceId);
  set('sync_status', 'synced');

  let localId = mappedId;
  if (existing) {
    const names = Object.keys(write);
    if (names.length) d.prepare(`UPDATE folders SET ${names.map(name => `${name} = ?`).join(', ')} WHERE id = ?`).run(...names.map(name => write[name]), localId);
  } else {
    const names = Object.keys(write);
    const result = d.prepare(`INSERT INTO folders (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map(name => write[name]));
    localId = Number(result.lastInsertRowid || 0) || 0;
  }
  if (localId) _recordSyncIdMapOnHandle(d, 'folder', ctx.originInstanceId, originEntityId, String(localId));
  return { materialized: !!localId, localEntityId: localId ? String(localId) : '' };
}

function _applySyncPromptOnHandle(d, ctx = {}) {
  const prompt = _syncPayloadRecord(ctx.payload, 'prompt');
  const originEntityId = _syncEntityId(ctx.entityId || prompt.id || '');
  if (!originEntityId) return { materialized: false, error: 'missing_origin_entity_id' };
  const mapped = _getSyncLocalEntityIdOnHandle(d, 'prompt', ctx.originInstanceId, originEntityId);
  const mappedId = _syncInteger(mapped, 0);
  if (ctx.op === 'delete') {
    if (!mappedId) return { materialized: false, unmappedDelete: true };
    const row = d.prepare('SELECT title, content, tags FROM prompts WHERE id = ?').get(mappedId);
    if (row) _deletePromptFtsOnHandle(d, mappedId, row);
    S.retainDraftImagesForPromptDeletionOnHandle(d, [mappedId]);
    const changes = d.prepare('DELETE FROM prompts WHERE id = ?').run(mappedId).changes || 0;
    return { materialized: changes > 0, localEntityId: String(mappedId), deleted: changes > 0 };
  }

  const cols = _tableColumnsOnHandle(d, 'prompts');
  const existing = mappedId ? d.prepare('SELECT * FROM prompts WHERE id = ?').get(mappedId) : null;
  const folderId = _remapSyncForeignRowIdOnHandle(d, {
    sourceInstanceId: ctx.sourceInstanceId,
    originInstanceId: ctx.originInstanceId,
    entityType: 'prompt',
    entityId: originEntityId,
    field: 'folder_id',
    targetEntityType: 'folder',
    originTargetId: prompt.folder_id,
  });
  const parentId = _remapSyncForeignRowIdOnHandle(d, {
    sourceInstanceId: ctx.sourceInstanceId,
    originInstanceId: ctx.originInstanceId,
    entityType: 'prompt',
    entityId: originEntityId,
    field: 'parent_id',
    targetEntityType: 'prompt',
    originTargetId: prompt.parent_id,
  });
  const tagsJson = _syncJsonText(prompt.tags, existing?.tags || '[]');
  const templateVarsJson = _syncJsonText(prompt.template_vars, existing?.template_vars || '[]');
  const domainTagsJson = _syncJsonText(prompt.domain_tags, existing?.domain_tags || '[]');
  const now = _sqliteNowText();
  const write = {};
  const set = (name, value) => { if (cols.has(name)) write[name] = value; };
  set('title', prompt.title ?? existing?.title ?? 'Untitled');
  set('content', prompt.content ?? existing?.content ?? '');
  set('content_html', prompt.content_html ?? existing?.content_html ?? '');
  set('folder_id', folderId);
  set('context_type', prompt.context_type ?? existing?.context_type ?? 'general');
  set('tags', tagsJson);
  set('is_template', _syncInteger(prompt.is_template, _syncInteger(existing?.is_template, 0)));
  set('template_vars', templateVarsJson);
  set('starred', _syncInteger(prompt.starred, _syncInteger(existing?.starred, 0)));
  set('pinned', _syncInteger(prompt.pinned, _syncInteger(existing?.pinned, 0)));
  set('sort_order', _syncInteger(prompt.sort_order, _syncInteger(existing?.sort_order, 0)));
  set('parent_id', parentId);
  set('lifecycle_status', prompt.lifecycle_status ?? existing?.lifecycle_status ?? 'draft');
  set('domain_tags', domainTagsJson);
  set('created_at', prompt.created_at ?? existing?.created_at ?? now);
  set('updated_at', prompt.updated_at ?? now);
  set('origin_instance_id', ctx.originInstanceId);
  set('current_owner_instance_id', ctx.currentOwnerInstanceId);
  set('sync_status', 'synced');

  let localId = mappedId;
  if (existing) {
    const names = Object.keys(write).filter(name => name !== 'created_at');
    if (names.length) d.prepare(`UPDATE prompts SET ${names.map(name => `${name} = ?`).join(', ')} WHERE id = ?`).run(...names.map(name => write[name]), localId);
  } else {
    const names = Object.keys(write).filter(name => name !== 'id');
    const result = d.prepare(`INSERT INTO prompts (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map(name => write[name]));
    localId = Number(result.lastInsertRowid || 0) || 0;
  }
  if (localId) {
    _recordSyncIdMapOnHandle(d, 'prompt', ctx.originInstanceId, originEntityId, String(localId));
    const row = d.prepare('SELECT title, content, tags FROM prompts WHERE id = ?').get(localId) || {};
    _syncPromptFtsOnHandle(d, localId, row.title || '', row.content || '', row.tags || '[]', existing ? {
      title: existing.title,
      content: existing.content,
      tags: existing.tags,
    } : null);
  }
  return { materialized: !!localId, localEntityId: localId ? String(localId) : '' };
}

// (criterion 3): the producer hook. It runs INSIDE the caller's transaction (the same one that
// inserted the outbox row), and the store itself decides NO-OP vs capture — a foreign source, a
// foreign owner, an unsupported entity type or no population assignment all return "skipped" rather
// than throwing, so an unconfigured box is byte-identical to today. The one real refusal
// (`history_identity_conflict`: the same operation id with a different body) is rethrown while a
// transaction is open, so the legacy outbox row cannot be committed as a silent divergence.
function _capturePopulationHistoryOnHandle(d, entry) {
  try {
    // Through the ONE closed owner surface (`mutate`): the factory returns no bare `captureOwn` method.
    return S.populationHistoryStore.mutate('captureOwn', { entry });
  } catch (error) {
    _reportDbError('population-history:capture', error, { entityType: entry.entityType, entityId: entry.entityId });
    if (d.inTransaction) throw error;
    return null;
  }
}
function _syncOutboxRow(row) {
  if (!row) return null;
  return {
    seq: Number(row.seq || 0) || 0,
    operationId: row.operation_id || '',
    operation_id: row.operation_id || '',
    sourceInstanceId: row.source_instance_id || '',
    source_instance_id: row.source_instance_id || '',
    entityType: row.entity_type || '',
    entity_type: row.entity_type || '',
    entityId: row.entity_id || '',
    entity_id: row.entity_id || '',
    op: row.op || '',
    payload: _parseSyncPayload(row.payload),
    originInstanceId: row.origin_instance_id || '',
    origin_instance_id: row.origin_instance_id || '',
    currentOwnerInstanceId: row.current_owner_instance_id || '',
    current_owner_instance_id: row.current_owner_instance_id || '',
    contentGeneration: Number(row.content_generation || 0) || 0,
    content_generation: Number(row.content_generation || 0) || 0,
    createdAt: row.created_at || '',
    created_at: row.created_at || '',
    deliveredAt: row.delivered_at || '',
    delivered_at: row.delivered_at || '',
  };
}

// The ack ceiling. `throughSeq` arrives from the request body (unvalidated today): clamp
// it to MAX(seq) of this outbox and, for an identified peer, to the highest seq that peer was
// actually SERVED. A peer with no POSITIVE served record is bounded by MAX(seq) alone, which is
// the best available evidence — it never lets a bogus/stale through_seq mark rows delivered that
// do not exist (or, once served, that the peer never fetched).
//
// `last_served_seq = 0` means "no evidence of anything served yet". That is the case both for a
// peer with no row at all and for a peer whose row was created by an earlier ACK (the ack insert
// does not touch `last_served_seq`). Clamping those to 0 would wedge a peer's second ack forever
// - a liveness failure far worse than the retention over-precision fixes - so only a positive
// served record tightens the bound.
function syncOutboxDeliveredCeilingOnHandle(d, peerInstanceId = '') {
  const maxRow = d.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_outbox').get();
  const ceiling = Math.max(0, Number(maxRow?.seq || 0) || 0);
  if (!peerInstanceId) return ceiling;
  const peer = d.prepare('SELECT last_served_seq FROM sync_outbox_peer_hwm WHERE peer_instance_id = ?').get(peerInstanceId);
  const served = Math.max(0, Number(peer?.last_served_seq || 0) || 0);
  if (!served) return ceiling;
  return Math.min(ceiling, served);
}

// This used to carry its own copy of
// the CTM_SYNC_PEERS grammar (JSON array vs `id=url` CSV) — for every caller that read it and
// for lib/hosted-sync-worker.js#parseSyncPeers, which parses the same env. One parser now:
// the sync worker's, which the machines registry also seeds from. (The old copy additionally
// ignored CTM_SYNC_PEER_ALLOWLIST; nothing depends on that difference — this helper has no
// callers in the tree today, and the allowlist-filtered set is the correct peer list.)
function _syncConfiguredPeerIds(env = process.env) {
  return require('../../lib/hosted-sync-worker').parseSyncPeers(env)
    .map((peer) => _hostedToken(peer.instanceId, ''))
    .filter(Boolean);
}

function _syncConfiguredConsumerPeerIds(env = process.env) {
  const raw = String(env.CTM_SYNC_CONSUMER_PEER_IDS || env.CTM_SYNC_OUTBOX_CONSUMER_IDS || '').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map((entry) => _hostedToken(entry.instanceId || entry.instance_id || entry.id || entry.name || entry, '')).filter(Boolean);
    } catch {}
  }
  return raw.split(',').map((part) => _hostedToken(part, '')).filter(Boolean);
}

function _syncOutboxCreatedBefore(rowTimestamp, normalizedOutboxTimestamp) {
  // _syncEntityLastShippedAtOnHandle returns an already-normalized value. Parsing
  // it again treats the SQLite text as local time and applies the timezone offset
  // twice, making unchanged rows look newer outside UTC.
  const last = String(normalizedOutboxTimestamp || '').trim();
  if (!last) return true;
  const row = _normalizeSqliteTimestamp(rowTimestamp);
  if (!row) return false;
  return row > last;
}
exports.setErrorSink = setErrorSink;
exports._reportDbError = _reportDbError;
exports._expectedSqlite = _expectedSqlite;
exports._ctmShadowSourceIdentity = _ctmShadowSourceIdentity;
exports._shadowPrimaryStart = _shadowPrimaryStart;
exports._pathIsWithin = _pathIsWithin;
exports._assertDevDbPathIsNotPrimary = _assertDevDbPathIsNotPrimary;
exports._maybeInstrumentMainDb = _maybeInstrumentMainDb;
exports.getMainDbBudget = getMainDbBudget;
exports.registerInstanceIdentityInvalidator = registerInstanceIdentityInvalidator;
exports._invalidateInstanceIdentityAccessMemo = _invalidateInstanceIdentityAccessMemo;
exports._normalizeUserPath = _normalizeUserPath;
exports._ensureBackupDir = _ensureBackupDir;
exports._moveFileAcrossDevices = _moveFileAcrossDevices;
exports._ctmBackupFile = _ctmBackupFile;
exports.moveBackupsToDir = moveBackupsToDir;
exports.getBackupRetentionDays = getBackupRetentionDays;
exports.setBackupRetentionDays = setBackupRetentionDays;
exports.resolveGitRoot = resolveGitRoot;
exports._codexFileAgentSessionId = _codexFileAgentSessionId;
exports._looksLikeCodexRolloutBasename = _looksLikeCodexRolloutBasename;
exports._codexRolloutBasenameAgentSessionId = _codexRolloutBasenameAgentSessionId;
exports._codexResumeAlias = _codexResumeAlias;
exports._normalizeAgentSessionIdentity = _normalizeAgentSessionIdentity;
exports._normalizeAgentThreadLineage = _normalizeAgentThreadLineage;
exports.getDb = getDb;
exports.getBaseDbPath = getBaseDbPath;
exports.setBaseDbPath = setBaseDbPath;
exports._resetBaseDbPathOverride = _resetBaseDbPathOverride;
exports._clearDomainFlipStickyCache = _clearDomainFlipStickyCache;
exports._closeDomainHandles = _closeDomainHandles;
exports._tableExistsMemoTtlMs = _tableExistsMemoTtlMs;
exports._invalidateTableExistsMemo = _invalidateTableExistsMemo;
exports._enterSchemaMutation = _enterSchemaMutation;
exports._exitSchemaMutation = _exitSchemaMutation;
exports._tableColumnsOnHandle = _tableColumnsOnHandle;
exports._resetHostedPrimarySchemaMemo = _resetHostedPrimarySchemaMemo;
exports._dbPathForHandle = _dbPathForHandle;
exports._hostedPrimarySchemaCacheReady = _hostedPrimarySchemaCacheReady;
exports._hostedToken = _hostedToken;
exports._identityHostname = _identityHostname;
exports._defaultHostedInstanceId = _defaultHostedInstanceId;
exports._hostIdentityDataDir = _hostIdentityDataDir;
exports._osMachineIdHashOnce = _osMachineIdHashOnce;
exports._hostIdentityFingerprints = _hostIdentityFingerprints;
exports._recordInstanceLineage = _recordInstanceLineage;
exports._parseSyncPayload = _parseSyncPayload;
exports._syncPayloadText = _syncPayloadText;
exports._sqliteNowText = _sqliteNowText;
exports._syncPeersConfigured = _syncPeersConfigured;
exports._populationHistoryConfigured = _populationHistoryConfigured;
exports._syncFeatureEnabled = _syncFeatureEnabled;
exports._syncEntityId = _syncEntityId;
exports._syncOptionalRowId = _syncOptionalRowId;
exports._syncJsonText = _syncJsonText;
exports._syncInteger = _syncInteger;
exports._normalizeSqliteTimestamp = _normalizeSqliteTimestamp;
exports._syncPayloadRecord = _syncPayloadRecord;
exports._incomingSyncContentGeneration = _incomingSyncContentGeneration;
exports._getSyncLocalEntityIdOnHandle = _getSyncLocalEntityIdOnHandle;
exports._recordSyncIdMapOnHandle = _recordSyncIdMapOnHandle;
exports._recordSyncPeerConflictOnHandle = _recordSyncPeerConflictOnHandle;
exports._remapSyncForeignRowIdOnHandle = _remapSyncForeignRowIdOnHandle;
exports._syncPromptFtsOnHandle = _syncPromptFtsOnHandle;
exports._deletePromptFtsOnHandle = _deletePromptFtsOnHandle;
exports._handleLegacyBackfillFailure = _handleLegacyBackfillFailure;
exports._applySyncFolderOnHandle = _applySyncFolderOnHandle;
exports._applySyncPromptOnHandle = _applySyncPromptOnHandle;
exports._capturePopulationHistoryOnHandle = _capturePopulationHistoryOnHandle;
exports._syncOutboxRow = _syncOutboxRow;
exports.syncOutboxDeliveredCeilingOnHandle = syncOutboxDeliveredCeilingOnHandle;
exports._syncConfiguredPeerIds = _syncConfiguredPeerIds;
exports._syncConfiguredConsumerPeerIds = _syncConfiguredConsumerPeerIds;
exports._syncOutboxCreatedBefore = _syncOutboxCreatedBefore;
