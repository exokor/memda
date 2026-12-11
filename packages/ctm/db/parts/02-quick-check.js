const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const zlib = require('zlib');



function _migrationPackFileFromPath(filePath, member = {}) {
  const stat = fs.statSync(filePath);
  const data = fs.readFileSync(filePath);
  return {
    name: member.name || path.basename(filePath),
    kind: member.kind || 'artifact',
    relativePath: member.relativePath || member.relative_path || path.basename(filePath),
    mediaType: member.mediaType || member.media_type || 'application/octet-stream',
    encoding: 'base64',
    size: stat.size,
    sha256: crypto.createHash('sha256').update(data).digest('hex'),
    data: data.toString('base64'),
  };
}

function _redactHostedMigrationSnapshot(filePath) {
  let copy = null;
  try {
    const Database = S.loadSqliteDriver({ source: 'migration-pack-redact' });
    copy = new Database(filePath, { timeout: 5000 });
    const tables = copy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'mobile_auth_%'").all();
    const txn = copy.transaction(() => {
      for (const row of tables) {
        const tableName = String(row.name || '');
        if (!/^mobile_auth_[A-Za-z0-9_]+$/.test(tableName)) continue;
        copy.prepare(`DELETE FROM ${tableName}`).run();
      }
    });
    txn();
    copy.pragma('wal_checkpoint(TRUNCATE)');
    copy.exec('VACUUM');
  } finally {
    try { if (copy) copy.close(); } catch {}
  }
}

function _safeMigrationRelativePath(value) {
  const clean = String(value || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const normalized = path.posix.normalize(clean || 'artifact');
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized.includes('/../')) {
    return path.posix.basename(clean || 'artifact');
  }
  return normalized;
}

function _stageHostedMigrationPackFiles(pack = {}, validation = {}, options = {}) {
  const files = Array.isArray(pack.files) ? pack.files : [];
  if (!files.length) return [];
  const incomingRoot = syncOutbox._normalizeUserPath(options.incomingDir || options.incoming_dir || path.join(S.DATA_DIR, 'incoming', 'migration-packs'));
  const source = syncOutbox._hostedToken(validation.sourceInstanceId || pack.sourceInstanceId || pack.manifest?.instanceId || 'unknown-source', 'unknown-source');
  const stamp = new Date().toISOString().replace(/[^0-9TZ]/g, '');
  const targetDir = path.join(incomingRoot, `${stamp}-${source}`);
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const staged = [];
  for (const file of files) {
    if (file.encoding !== 'base64' || !file.data) continue;
    const rel = _safeMigrationRelativePath(file.relativePath || file.relative_path || file.name);
    const outPath = path.join(targetDir, rel);
    const resolved = path.resolve(outPath);
    if (!resolved.startsWith(path.resolve(targetDir) + path.sep) && resolved !== path.resolve(targetDir)) {
      throw new Error('invalid_migration_file_path');
    }
    const data = Buffer.from(file.data, 'base64');
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    if (file.sha256 && sha !== file.sha256) {
      const err = new Error(`file_checksum_mismatch:${file.name || rel}`);
      err.code = 'INVALID_MIGRATION_PACK';
      throw err;
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
    const tmp = `${resolved}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, resolved);
    staged.push({
      name: file.name || path.basename(resolved),
      kind: file.kind || 'artifact',
      relativePath: rel,
      path: resolved,
      size: data.length,
      sha256: sha,
    });
  }
  const manifestPath = path.join(targetDir, 'RESTORE-INSTRUCTIONS.txt');
  fs.writeFileSync(manifestPath, [
    'CTM hosted migration DB snapshots were staged for offline restore.',
    'Stop the target CTM process before swapping any database file.',
    'Verify the sha256 values in the import result before replacing live data.',
    'Recommended CLI flow: ctm-migrate export > pack.json, scp pack.json to the host, then run an offline restore while CTM is stopped.',
    '',
  ].join('\n'), { mode: 0o600 });
  return staged;
}

function _ensureDataDirs(dbPath) {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(S.DEFAULT_IMAGES_DIR)) fs.mkdirSync(S.DEFAULT_IMAGES_DIR, { recursive: true });
  if (!fs.existsSync(S.SESSION_IMAGES_DIR)) fs.mkdirSync(S.SESSION_IMAGES_DIR, { recursive: true });
  if (!fs.existsSync(S.TERMINAL_DRAFTS_DIR)) fs.mkdirSync(S.TERMINAL_DRAFTS_DIR, { recursive: true, mode: 0o700 });
  syncOutbox._ensureBackupDir(S.BACKUP_DIR);
}

function getStorageRisk() {
  return S.storageRisk;
}

function _storagePolicyEnvForCurrentThread() {
  return process.env;
}

function _checkStoragePolicy(dbPath) {
  S.storageRisk = S.enforceSqliteStoragePolicy(dbPath, {
    env: _storagePolicyEnvForCurrentThread(),
    prefix: 'CTM',
    label: 'CTM task-manager.db',
  });
  return S.storageRisk;
}

function _hasSqliteHeader(filePath) {
  let d = null;
  try {
    // Never a plain fd on a live file -- POSIX close() of ANY fd releases every lock this process holds on that file; SQLite's unix VFS keeps one lock record per inode, so opening through SQLite keeps them (stat opens no fd).
    if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) return true;
    d = new (S.loadSqliteDriver({ source: 'db-header-check' }))(filePath, { readonly: true, fileMustExist: true });
    d.pragma('schema_version'); return true;
  } catch (err) { // only SQLITE_NOTADB means "no header"; BUSY/IOERR/CANTOPEN must never archive a healthy file
    return !(err && (err.code === 'SQLITE_NOTADB' || /file is not a database/i.test(String(err.message))));
  } finally { try { if (d) d.close(); } catch { /* expected: close of a read-only probe handle */ } }
}

function _quickCheckConnection(d, options = {}) {
  try {
    const rows = d.pragma(options.schemaOnly
      ? 'quick_check("sqlite_schema")'
      : 'quick_check');
    const messages = (Array.isArray(rows) ? rows : [rows])
      .map(row => String(Object.values(row || {})[0] || ''))
      .filter(Boolean);
    if (messages.length === 1 && messages[0] === 'ok') return { ok: true };
    return { ok: false, error: messages.join('\n') || 'quick_check failed' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function _quickCheckFile(filePath, options = {}) {
  if (!_hasSqliteHeader(filePath)) return { ok: false, error: 'SQLite header invalid' };
  let d = null;
  try {
    const Database = S.loadSqliteDriver({ source: 'db-quick-check' });
    d = new Database(filePath, { readonly: true, fileMustExist: true });
    d.pragma('busy_timeout = 5000');
    const check = _quickCheckConnection(d, options);
    return check.ok ? check : { ...check, classification: 'sqlite_structural_corruption' };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      classification: err.classification || S.classifySqliteError(err),
    };
  } finally {
    try { if (d) d.close(); } catch {}
  }
}

function _archiveDbFamily(dbPath, reason) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const archived = [];
  for (const ext of ['', '-wal', '-shm']) {
    const src = dbPath + ext;
    if (!fs.existsSync(src)) continue;
    const dst = `${dbPath}.corrupt-${ts}${ext}`;
    fs.renameSync(src, dst);
    archived.push(dst);
  }
  console.error(`[db] Archived corrupt DB family (${reason}): ${archived.map(f => path.basename(f)).join(', ')}`);
  return archived;
}

function _materializeBackupCandidate(backupPath, tmpPath) {
  fs.rmSync(tmpPath, { force: true });
  if (backupPath.endsWith('.gz')) {
    fs.writeFileSync(tmpPath, zlib.gunzipSync(fs.readFileSync(backupPath)));
  } else {
    fs.copyFileSync(backupPath, tmpPath);
  }
}

function _quoteSqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function _hostedMigrationSnapshotFiles(d, options = {}) {
  const includeDb = options.includeDb === true
    || options.include_db === true
    || options.includeDbSnapshots === true
    || options.include_db_snapshots === true;
  if (!includeDb) return [];
  const files = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-migration-pack-${process.pid}-`));
  try {
    if (S.currentDbPath) {
      const ctmTmp = path.join(tmpDir, 'task-manager.db');
      const maxBytes = Math.max(1024 * 1024, Number(
        options.maxSnapshotBytes
        || options.max_snapshot_bytes
        || process.env.CTM_MIGRATION_SNAPSHOT_MAX_BYTES
        || 128 * 1024 * 1024
      ) || 128 * 1024 * 1024);
      try {
        const liveStat = fs.statSync(S.currentDbPath);
        if (liveStat.size > maxBytes) {
          const err = new Error(`migration_snapshot_too_large:${liveStat.size}>${maxBytes}`);
          err.code = 'MIGRATION_SNAPSHOT_TOO_LARGE';
          err.size = liveStat.size;
          err.maxBytes = maxBytes;
          throw err;
        }
      } catch (err) {
        if (err && err.code === 'MIGRATION_SNAPSHOT_TOO_LARGE') throw err;
      }
      d.exec(`VACUUM INTO ${_quoteSqlString(ctmTmp)}`);
      if (options.redact !== false && options.redactSnapshots !== false) _redactHostedMigrationSnapshot(ctmTmp);
      const stat = fs.statSync(ctmTmp);
      if (stat.size > maxBytes) {
        const err = new Error(`migration_snapshot_too_large:${stat.size}>${maxBytes}`);
        err.code = 'MIGRATION_SNAPSHOT_TOO_LARGE';
        err.size = stat.size;
        err.maxBytes = maxBytes;
        throw err;
      }
      files.push(_migrationPackFileFromPath(ctmTmp, {
        name: 'ctm-task-manager.db',
        kind: 'ctm-sqlite',
        relativePath: 'ctm/task-manager.db',
        mediaType: 'application/vnd.sqlite3',
      }));
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  return files;
}

// A restored backup is
// a NEW generation of the same source database — the coordinator keeps the previous replica as
// <db>.gen<N> until the new one verifies and never mixes pages across generations. The row's
// db_uuid is preserved; only `generation` advances (packages/shared/db-identity.js). Best-effort: a
// an older backup has no table, which the next boot's ensure creates; a failure here must never fail
// the recovery itself.
function _bumpRestoredDbGeneration(dbPath) {
  let d = null;
  try {
    const Database = S.loadSqliteDriver({ source: 'db-identity-restore-bump' });
    d = new Database(dbPath);
    S.installSqliteWriteLock(d, dbPath, { label: 'ctm-db-identity-restore' });
    require('@memda/shared/db-identity').bumpDbGeneration(d, {
      dbName: 'task-manager.db',
      dataDir: path.dirname(dbPath),
    });
  } catch (error) {
    console.error(`[db] identity generation bump failed: ${error.message}`);
  } finally {
    try { if (d) d.close(); } catch { /* expected: the bump probe handle is closed best-effort */ }
  }
}

function _restoreLatestHealthyBackup(dbPath) {
  if (!fs.existsSync(S.BACKUP_DIR)) return null;
  const candidates = fs.readdirSync(S.BACKUP_DIR)
    .filter(name => name.startsWith('task-manager-') && (name.endsWith('.db') || name.endsWith('.db.gz')))
    .map(name => path.join(S.BACKUP_DIR, name))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const dir = path.dirname(dbPath);
  for (const candidate of candidates) {
    const tmp = path.join(dir, `task-manager.db.restore-candidate-${process.pid}-${Date.now()}`);
    try {
      _materializeBackupCandidate(candidate, tmp);
      const check = _quickCheckFile(tmp);
      if (!check.ok) {
        fs.rmSync(tmp, { force: true });
        continue;
      }
      fs.renameSync(tmp, dbPath);
      _bumpRestoredDbGeneration(dbPath);
      console.error(`[db] Recovered from healthy backup ${path.basename(candidate)}`);
      return candidate;
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }
  return null;
}

function _recoverCorruptDbIfNeeded(dbPath) {
  if (!fs.existsSync(dbPath)) return;
  const dbSize = fs.statSync(dbPath).size;
  if (dbSize === 0) return;
  const headerOk = _hasSqliteHeader(dbPath);
  if (!headerOk) {
    _archiveDbFamily(dbPath, 'invalid-header');
    if (!_restoreLatestHealthyBackup(dbPath)) {
      console.error('[db] No valid backup found for invalid header — starting fresh');
    }
    return;
  }
  // A full quick_check is O(database rows), including every FTS B-tree. Running
  // it synchronously on every boot made a 2.8 GB database take 48 seconds before
  // the HTTP listener existed. Ordinary boot verifies the schema B-tree; full
  // checks remain mandatory for every backup/restore and can be requested here
  // explicitly for offline diagnostics.
  const fullCheck = process.env.CTM_SQLITE_STARTUP_FULL_CHECK === '1';
  const startedAt = process.hrtime.bigint();
  const check = _quickCheckFile(dbPath, { schemaOnly: !fullCheck });
  const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  console.log(`[db-startup-check] scope=${fullCheck ? 'full' : 'schema'} durationMs=${durationMs.toFixed(1)} sizeBytes=${dbSize}`);
  if (check.ok) return;
  const classification = check.classification || 'unknown';
  if (classification !== 'sqlite_structural_corruption') {
    const message = `Database recovery skipped because health check failed with ${classification}: ${check.error}`;
    S.recordDriverEvent('ctm_db_recovery_skipped', { dbPath, classification, error: check.error });
    throw new Error(message);
  }
  _archiveDbFamily(dbPath, `${fullCheck ? 'full' : 'schema'} quick_check failed: ${check.error}`);
  if (!_restoreLatestHealthyBackup(dbPath)) {
    throw new Error(`Database quick_check failed and no healthy backup was found: ${check.error}`);
  }
}
exports._migrationPackFileFromPath = _migrationPackFileFromPath;
exports._redactHostedMigrationSnapshot = _redactHostedMigrationSnapshot;
exports._safeMigrationRelativePath = _safeMigrationRelativePath;
exports._stageHostedMigrationPackFiles = _stageHostedMigrationPackFiles;
exports._ensureDataDirs = _ensureDataDirs;
exports.getStorageRisk = getStorageRisk;
exports._storagePolicyEnvForCurrentThread = _storagePolicyEnvForCurrentThread;
exports._checkStoragePolicy = _checkStoragePolicy;
exports._hasSqliteHeader = _hasSqliteHeader;
exports._quickCheckConnection = _quickCheckConnection;
exports._quickCheckFile = _quickCheckFile;
exports._archiveDbFamily = _archiveDbFamily;
exports._materializeBackupCandidate = _materializeBackupCandidate;
exports._quoteSqlString = _quoteSqlString;
exports._hostedMigrationSnapshotFiles = _hostedMigrationSnapshotFiles;
exports._restoreLatestHealthyBackup = _restoreLatestHealthyBackup;
exports._recoverCorruptDbIfNeeded = _recoverCorruptDbIfNeeded;
