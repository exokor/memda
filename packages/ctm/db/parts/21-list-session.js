const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const pquickCheck = require('./02-quick-check');
const writeLock = require('./03-write-lock');
const runtimeKernel = require('./04-runtime-kernel');
const currentHosted = require('./06-current-hosted');
const applySync = require('./07-apply-sync');
const migrateTo2 = require('./08-migrate-to-2');
const runMigrations2 = require('./13-run-migrations-2');
const recordSync = require('./14-record-sync');
const pcreateBackup = require('./16-create-backup');
const path = require('path');
const fs = require('fs');
const SCROLLBACK_MAX_CHUNKS = 5000;



// Every git ref/worktree-path that any CTM session ever touched — used by the
// worktree-tab inventory to decide which branches/worktrees are orphaned (no
// session link). Includes startup_tasks of ALL statuses (a session that ran and
// exited still "touched" the branch) plus historical agent_sessions.git_branch.
// Returns { branches:[{ref,source,sessionId,label,status}],
//           worktreePaths:[{path,source,sessionId,label,status}] }.
function listSessionLinkedRefs() {
  const d = writeLock.getDomainDb('core');
  const branches = [];
  const worktreePaths = [];
  try {
    const rows = d.prepare(
      "SELECT ctm_session_id, label, branch, worktree_path, COALESCE(status,'running') AS status FROM startup_tasks"
    ).all();
    for (const r of rows) {
      if (r.branch) {
        branches.push({ ref: r.branch, source: 'startup_task', sessionId: r.ctm_session_id || '', label: r.label || '', status: r.status });
      }
      if (r.worktree_path) {
        worktreePaths.push({ path: r.worktree_path, source: 'startup_task', sessionId: r.ctm_session_id || '', label: r.label || '', status: r.status });
      }
    }
  } catch (e) { console.warn('[listSessionLinkedRefs] startup_tasks read failed:', e.message); }
  try {
    const rows = d.prepare(
      "SELECT DISTINCT git_branch AS ref, ctm_session_id FROM agent_sessions WHERE git_branch IS NOT NULL AND git_branch != ''"
    ).all();
    for (const r of rows) {
      branches.push({ ref: r.ref, source: 'agent_session', sessionId: r.ctm_session_id || '', label: '', status: 'history' });
    }
  } catch (e) { console.warn('[listSessionLinkedRefs] agent_sessions read failed:', e.message); }
  return { branches, worktreePaths };
}

function appendScrollbackBatch(sessionId, chunks) {
  if (!chunks.length) return;
  // scrollback_log was dropped in schema v10 (scrollback is now per-session snapshot
  // files). This API is retained for the db-owner worker op + tests; no-op when the
  // table is absent so callers never throw on the missing table.
  if (!writeLock._tableExists('scrollback_log')) return;
  const insert = syncOutbox.getDb().prepare('INSERT OR REPLACE INTO scrollback_log (ctm_session_id, chunk_seq, data) VALUES (?, ?, ?)');
  const txn = syncOutbox.getDb().transaction((items) => {
    for (const c of items) insert.run(sessionId, c.seq, c.data);
  });
  txn(chunks);
  // Prune oldest chunks using MIN/MAX arithmetic (O(log n) via PK index)
  const maxSeq = chunks[chunks.length - 1].seq;
  if (maxSeq > SCROLLBACK_MAX_CHUNKS) {
    const cutoff = maxSeq - SCROLLBACK_MAX_CHUNKS;
    syncOutbox.getDb().prepare('DELETE FROM scrollback_log WHERE ctm_session_id = ? AND chunk_seq < ?').run(sessionId, cutoff);
  }
}

function cleanupScrollbackChunkSeqIntegrity() {
  try {
    const hasScrollback = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='scrollback_log'").get();
    if (!hasScrollback) return { removed: 0 };
    const result = syncOutbox.getDb().prepare(
      "DELETE FROM scrollback_log WHERE chunk_seq IS NULL OR typeof(chunk_seq) != 'integer'"
    ).run();
    if (result.changes > 0) {
      console.error(`[db] Removed ${result.changes} recovered scrollback row(s) with non-integer chunk_seq`);
    }
    return { removed: result.changes || 0 };
  } catch (err) {
    return { removed: 0, error: err.message };
  }
}

function initDb(dbPath) {
  dbPath = dbPath || S.DEFAULT_DB_PATH;
  try {
    syncOutbox._assertDevDbPathIsNotPrimary(dbPath);
    S.hostedIdentitySnapshot = null;
    syncOutbox._invalidateInstanceIdentityAccessMemo('initDb');
    S.rowCursorRegistry.clear();
    S._rowCountMemo.clear(); // keyed by registry versions — must not outlive the registry
    syncOutbox._invalidateTableExistsMemo(); // R4-10
    S._knownDenseSessionRows.clear();
    pquickCheck._ensureDataDirs(dbPath);
    pquickCheck._checkStoragePolicy(dbPath);
    S.ensureSqliteDriverReady({ source: 'db-init' });
    pquickCheck._recoverCorruptDbIfNeeded(dbPath);
    syncOutbox._resetHostedPrimarySchemaMemo();
    S.db = syncOutbox._maybeInstrumentMainDb(runtimeKernel._openDbWithWalRecovery(dbPath));
    S.currentDbPath = dbPath;
    writeLock._resetOwnerWriteQueue(dbPath);

    // Must run BEFORE createTables()/runMigrations(): the schema lanes and every
    // getDomainDb()-routed statement below need the flip-aware answer.
    runtimeKernel._promoteDomainSplitEnvFromDbState(S.db);

    applySync.createTables();
    runMigrations2.runMigrations();
    runtimeKernel._reconcileDomainSplitClassificationAtBoot();
    syncOutbox._resetHostedPrimarySchemaMemo();
    currentHosted._ensureHostedPrimarySchema(S.db);
    recordSync._applyPersistedBackupDirSetting();
    migrateTo2._applyPersistedBackupRetentionSetting();
    cleanupScrollbackChunkSeqIntegrity();
    return S.db;
  } catch (err) {
    try { if (S.db) S.db.close(); } catch {}
    S.db = null;
    S.currentDbPath = null;
    syncOutbox._resetHostedPrimarySchemaMemo();
    writeLock._closeOwnerWriteQueueNoDrain();
    throw err;
  }
}

async function restoreBackup(backupName) {
  const backupPath = path.join(S.BACKUP_DIR, path.basename(backupName));
  if (!fs.existsSync(backupPath)) throw new Error('Backup not found');
  const isCompressed = backupName.endsWith('.db.gz');
  if (!backupName.endsWith('.db') && !isCompressed) throw new Error('Invalid backup file');
  // Restore always targets the BASE file: inside a domain owner-worker currentDbPath is itself
  // a sibling, and renaming a backup of task-manager.db over core.db would be catastrophic.
  const dbPath = syncOutbox.getBaseDbPath() || S.currentDbPath;
  if (!dbPath) throw new Error('Database not initialized');
  // Create a safety backup of current state before restoring (itself split-aware now).
  await pcreateBackup.createBackup('pre-restore');
  const restoreTmp = path.join(path.dirname(dbPath), `task-manager.db.restore-${process.pid}-${Date.now()}`);
  pquickCheck._materializeBackupCandidate(backupPath, restoreTmp);
  const restoreCheck = pquickCheck._quickCheckFile(restoreTmp);
  if (!restoreCheck.ok) {
    fs.rmSync(restoreTmp, { force: true });
    throw new Error(`Restore backup quick_check failed: ${restoreCheck.error}`);
  }

  /*
   * SPLIT-AWARE RESTORE. A post-flip backup is a SET (base + core.db/telemetry.db members).
   * Everything is materialized and quick_check'd BEFORE the live files are touched, so an
   * incomplete or corrupt set aborts with the install still intact.
   *
   * The restored BASE decides what the topology must be, because its own
   * ctm_domain_split_state is what _promoteDomainSplitEnvFromDbState() will read at the next
   * boot. If it says a domain is flipped, that domain's member MUST be in the set — restoring
   * a flipped base without its sibling would route reads at a file that doesn't have the
   * tables. If it says nothing is flipped (a pre-split backup), any sibling files currently on
   * disk are stale relative to the restored base and are moved aside rather than deleted.
   */
  const baseMembers = pcreateBackup._existingDomainBackupMembers(path.basename(backupName));
  const expectedDomains = pcreateBackup._flippedDomainsInBackupCandidate(restoreTmp);
  const availableDomains = new Set(baseMembers.map(m => m.domain));
  const missingDomains = expectedDomains.filter(d => !availableDomains.has(d));
  if (missingDomains.length) {
    fs.rmSync(restoreTmp, { force: true });
    throw new Error(
      `Restore aborted: backup "${path.basename(backupName)}" records ${missingDomains.join(', ')} as flipped `
      + `but its ${missingDomains.map(d => `${d}-*.db.gz`).join(', ')} member(s) are missing from ${S.BACKUP_DIR}. `
      + 'Restoring the base file alone would lose every table that lives in those files.',
    );
  }
  // Materialize each sibling member next to its live target, and quick_check it, still before
  // any live file is replaced.
  const siblingRestores = [];
  let restoreOwnerState = null;
  try {
    for (const member of baseMembers) {
      const targetPath = path.join(path.dirname(dbPath), `${member.domain}.db`);
      const tmp = `${targetPath}.restore-${process.pid}-${Date.now()}`;
      pquickCheck._materializeBackupCandidate(member.path, tmp);
      const check = pquickCheck._quickCheckFile(tmp);
      if (!check.ok) throw new Error(`Restore backup quick_check failed for ${member.domain}: ${check.error}`);
      siblingRestores.push({ domain: member.domain, tmp, targetPath });
    }
    restoreOwnerState = require('../../lib/storage/owner-auth-restore').prepareRestore({ basePath: restoreTmp, siblingRestores, expectedDomains, authorityDb: writeLock.dbFor('ctm_owner_binding'), openDatabase: writeLock._openDbConnection, now: Date.now() });
  } catch (e) {
    fs.rmSync(restoreTmp, { force: true });
    for (const s of siblingRestores) { try { fs.rmSync(s.tmp, { force: true }); } catch {} }
    throw e;
  }

  // Close current DB
  pcreateBackup.checkpointWalOrThrow('FULL');
  pcreateBackup.closeDb({ checkpointMode: 'NONE' });

  fs.renameSync(restoreTmp, dbPath);
  for (const ext of ['-wal', '-shm']) {
    try { fs.rmSync(dbPath + ext, { force: true }); } catch {}
  }

  // Swap in the sibling files that came with the set...
  for (const s of siblingRestores) {
    fs.renameSync(s.tmp, s.targetPath);
    for (const ext of ['-wal', '-shm']) {
      try { fs.rmSync(s.targetPath + ext, { force: true }); } catch {}
    }
  }
  // ...and retire any live sibling the restored base does NOT claim, so a stale file can never
  // shadow a base that is authoritative again. Renamed, never deleted: if this restore turns
  // out to be the wrong one, the previous split data is still on disk.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  for (const [domain] of S.BACKUP_DOMAIN_FILENAMES) {
    if (availableDomains.has(domain)) continue;
    const livePath = path.join(path.dirname(dbPath), `${domain}.db`);
    if (!fs.existsSync(livePath)) continue;
    try {
      fs.renameSync(livePath, `${livePath}.superseded-${stamp}`);
      for (const ext of ['-wal', '-shm']) {
        try { fs.rmSync(livePath + ext, { force: true }); } catch {}
      }
      console.warn(`[db] restore: ${domain}.db was not part of this backup set — moved aside as ${path.basename(livePath)}.superseded-${stamp}`);
    } catch (e) {
      console.error(`[db] restore: failed to move aside stale ${domain}.db: ${e.message}`);
    }
  }

  // Restore images if archive exists
  const imagesFile = backupName.replace('task-manager-', 'images-').replace(/\.db(\.gz)?$/, '.tar.gz');
  const imagesArchive = path.join(S.BACKUP_DIR, imagesFile);
  if (fs.existsSync(imagesArchive)) {
    try {
      require('child_process').spawnSync('tar', ['-xzf', imagesArchive, '-C', path.dirname(S.DEFAULT_IMAGES_DIR)], { timeout: 30000 });
    } catch {}
  }

  // Re-open DB
  S.currentDbPath = dbPath;
  S.db = runtimeKernel._openDbWithWalRecovery(dbPath);
  writeLock._resetOwnerWriteQueue(dbPath);
  // The restored base carries its OWN flip state, which may differ from the one this process
  // booted with — re-derive routing from it before createTables()/runMigrations() run any DDL,
  // exactly as initDb() does. (Per-domain authority stays flip-aware via getDomainDb(), so a
  // restored PRE-split base correctly keeps serving every table from the base file.)
  runtimeKernel._promoteDomainSplitEnvFromDbState(S.db);
  applySync.createTables();
  runMigrations2.runMigrations();
  require('../../lib/storage/owner-auth-restore').finishRestore(writeLock.dbFor('ctm_owner_binding'), restoreOwnerState);
  cleanupScrollbackChunkSeqIntegrity();

  return {
    ok: true,
    restored: backupName,
    restoredDomains: siblingRestores.map(s => s.domain),
  };
}
exports.listSessionLinkedRefs = listSessionLinkedRefs;
exports.appendScrollbackBatch = appendScrollbackBatch;
exports.cleanupScrollbackChunkSeqIntegrity = cleanupScrollbackChunkSeqIntegrity;
exports.initDb = initDb;
exports.restoreBackup = restoreBackup;
