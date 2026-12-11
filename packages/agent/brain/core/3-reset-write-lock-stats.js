// @a4-section brain/core/3-reset-write-lock-stats -- moved verbatim from ../../brain.js (V lines 1825-2990) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let BACKUP_DIR, DEFAULT_DB_PATH, Database, MigrationFailedError, VALID_KNOWLEDGE_CATEGORIES,
  WRITE_LOCK_HOLD_BUDGET_MS, _applyMemdaDbPragmas, _applyPendingResponderMode, _applyPersistedBackupDirSetting,
  _assertDevBrainDbPathIsNotPrimary, _brainIdentityState, _brainOpenMode, _checkStoragePolicy, _columnExists,
  _daemonOwned, _detectUpgrade, _emitBrainEvent, _ensureBackupDir, _ensureBrainHostIdentity,
  _ensureBrainLocalClockIdentity, _getBrainMigrationRunner, _kvShadow, _loadSqliteVec, _newWriteLockStats,
  _onWriteLockEvent, _openDatabaseWithRecovery, _recoverCorruptDbIfNeeded, _retryBusySync, _shadowPrimaryStart,
  _sqlitePositiveInt, _sqliteTimeoutMs, _sqliteWriteLockTimeoutMs, _writeAuditClosed, _writeLockStats,
  answerQuestion, assertMigrationAuthority, bestEffortTelemetry, confirmKnowledge, createSqliteOwnerWriteQueue,
  createTaskLedgerTables, currentDbPath, db, detectRuleHostHygiene, ensureMemorySourceUniqueIndexOnly,
  ensureSchema, errorSink, fs, getDb, getWriteLockStats, installSqliteWriteLock, logWrite, ownerWriteQueue,
  path, registerPromptArtifactProvenance, resetMemoriesFtsProbe, retryOnWriteLockBusy, runtimeHealth,
  supersedeKnowledge, updateKnowledgeStatus, uuidv4, withDirectShadowSuppressed, writeAuditLog,
  writeLockHolderMeta;
srv.$mirrors({
  BACKUP_DIR: (v) => { BACKUP_DIR = v; }, DEFAULT_DB_PATH: (v) => { DEFAULT_DB_PATH = v; },
  Database: (v) => { Database = v; }, MigrationFailedError: (v) => { MigrationFailedError = v; },
  VALID_KNOWLEDGE_CATEGORIES: (v) => { VALID_KNOWLEDGE_CATEGORIES = v; },
  WRITE_LOCK_HOLD_BUDGET_MS: (v) => { WRITE_LOCK_HOLD_BUDGET_MS = v; },
  _applyMemdaDbPragmas: (v) => { _applyMemdaDbPragmas = v; },
  _applyPendingResponderMode: (v) => { _applyPendingResponderMode = v; },
  _applyPersistedBackupDirSetting: (v) => { _applyPersistedBackupDirSetting = v; },
  _assertDevBrainDbPathIsNotPrimary: (v) => { _assertDevBrainDbPathIsNotPrimary = v; },
  _brainIdentityState: (v) => { _brainIdentityState = v; }, _brainOpenMode: (v) => { _brainOpenMode = v; },
  _checkStoragePolicy: (v) => { _checkStoragePolicy = v; }, _columnExists: (v) => { _columnExists = v; },
  _daemonOwned: (v) => { _daemonOwned = v; }, _detectUpgrade: (v) => { _detectUpgrade = v; },
  _emitBrainEvent: (v) => { _emitBrainEvent = v; }, _ensureBackupDir: (v) => { _ensureBackupDir = v; },
  _ensureBrainHostIdentity: (v) => { _ensureBrainHostIdentity = v; },
  _ensureBrainLocalClockIdentity: (v) => { _ensureBrainLocalClockIdentity = v; },
  _getBrainMigrationRunner: (v) => { _getBrainMigrationRunner = v; }, _kvShadow: (v) => { _kvShadow = v; },
  _loadSqliteVec: (v) => { _loadSqliteVec = v; }, _newWriteLockStats: (v) => { _newWriteLockStats = v; },
  _onWriteLockEvent: (v) => { _onWriteLockEvent = v; },
  _openDatabaseWithRecovery: (v) => { _openDatabaseWithRecovery = v; },
  _recoverCorruptDbIfNeeded: (v) => { _recoverCorruptDbIfNeeded = v; },
  _retryBusySync: (v) => { _retryBusySync = v; }, _shadowPrimaryStart: (v) => { _shadowPrimaryStart = v; },
  _sqlitePositiveInt: (v) => { _sqlitePositiveInt = v; }, _sqliteTimeoutMs: (v) => { _sqliteTimeoutMs = v; },
  _sqliteWriteLockTimeoutMs: (v) => { _sqliteWriteLockTimeoutMs = v; },
  _writeAuditClosed: (v) => { _writeAuditClosed = v; }, _writeLockStats: (v) => { _writeLockStats = v; },
  answerQuestion: (v) => { answerQuestion = v; },
  assertMigrationAuthority: (v) => { assertMigrationAuthority = v; },
  bestEffortTelemetry: (v) => { bestEffortTelemetry = v; }, confirmKnowledge: (v) => { confirmKnowledge = v; },
  createSqliteOwnerWriteQueue: (v) => { createSqliteOwnerWriteQueue = v; },
  createTaskLedgerTables: (v) => { createTaskLedgerTables = v; }, currentDbPath: (v) => { currentDbPath = v; },
  db: (v) => { db = v; }, detectRuleHostHygiene: (v) => { detectRuleHostHygiene = v; },
  ensureMemorySourceUniqueIndexOnly: (v) => { ensureMemorySourceUniqueIndexOnly = v; },
  ensureSchema: (v) => { ensureSchema = v; }, errorSink: (v) => { errorSink = v; }, fs: (v) => { fs = v; },
  getDb: (v) => { getDb = v; }, getWriteLockStats: (v) => { getWriteLockStats = v; },
  installSqliteWriteLock: (v) => { installSqliteWriteLock = v; }, logWrite: (v) => { logWrite = v; },
  ownerWriteQueue: (v) => { ownerWriteQueue = v; }, path: (v) => { path = v; },
  registerPromptArtifactProvenance: (v) => { registerPromptArtifactProvenance = v; },
  resetMemoriesFtsProbe: (v) => { resetMemoriesFtsProbe = v; },
  retryOnWriteLockBusy: (v) => { retryOnWriteLockBusy = v; }, runtimeHealth: (v) => { runtimeHealth = v; },
  supersedeKnowledge: (v) => { supersedeKnowledge = v; },
  updateKnowledgeStatus: (v) => { updateKnowledgeStatus = v; }, uuidv4: (v) => { uuidv4 = v; },
  withDirectShadowSuppressed: (v) => { withDirectShadowSuppressed = v; },
  writeAuditLog: (v) => { writeAuditLog = v; }, writeLockHolderMeta: (v) => { writeLockHolderMeta = v; },
});
// @a4-prelude-end
function resetWriteLockStats() {
  const previous = getWriteLockStats();
  srv.$set('_writeLockStats', _newWriteLockStats());
  return previous;
}

function _closeOwnerWriteQueueNoDrain() {
  const queue = ownerWriteQueue;
  srv.$set('ownerWriteQueue', null);
  if (!queue) return;
  // REPORT: a close failure at teardown cannot be retried, but it must not vanish — pending writes were dropped by design (drain:false).
  const onCloseError = (error) => errorSink.report('brain', 'owner-write-queue-close', error, { drain: false });
  try { queue.close({ drain: false }).catch(onCloseError); } catch (error) { onCloseError(error); }
}

function _resetOwnerWriteQueue(dbPath) {
  _closeOwnerWriteQueueNoDrain();
  srv.$set('ownerWriteQueue', createSqliteOwnerWriteQueue({
    name: `memda-brain:${path.basename(dbPath || DEFAULT_DB_PATH)}`,
    maxDepth: _sqlitePositiveInt('MEMDA_SQLITE_OWNER_WRITE_QUEUE_MAX_DEPTH', 1000),
  }));
  return ownerWriteQueue;
}

function _getOwnerWriteQueue() {
  if (!ownerWriteQueue) {
    srv.$set('ownerWriteQueue', createSqliteOwnerWriteQueue({
      name: `memda-brain:${path.basename(currentDbPath || DEFAULT_DB_PATH)}`,
      maxDepth: _sqlitePositiveInt('MEMDA_SQLITE_OWNER_WRITE_QUEUE_MAX_DEPTH', 1000),
    }));
  }
  return ownerWriteQueue;
}

function enqueueOwnerWrite(labelOrFn, fnOrOptions, maybeOptions) {
  const label = typeof labelOrFn === 'string' ? labelOrFn : 'write';
  const fn = typeof labelOrFn === 'function' ? labelOrFn : fnOrOptions;
  const options = typeof labelOrFn === 'function' ? (fnOrOptions || {}) : (maybeOptions || {});
  if (typeof fn !== 'function') throw new TypeError('enqueueOwnerWrite requires a function');
  const queuedAt = Date.now();
  return _getOwnerWriteQueue().enqueue(async () => {
    const op = runtimeHealth.beginOperation(`brain.write.${label}`, {
      queueWaitMs: Date.now() - queuedAt,
    });
    let retries = 0;
    try {
      const value = await retryOnWriteLockBusy(() => fn(getDb()), {
        retries: _sqlitePositiveInt('MEMDA_SQLITE_OWNER_WRITE_LOCK_RETRIES', 3),
        backoffMs: _sqlitePositiveInt('MEMDA_SQLITE_OWNER_WRITE_LOCK_BACKOFF_MS', 50),
        onRetry: ({ attempt }) => { retries = attempt; },
        // ONE event per contended write — never per
        // attempt, never on a first-try success — naming the holder from err.lockInfo.
        onSettled: ({ outcome, retries: n, error }) => bestEffortTelemetry('brain.sqlite_write_retry', () => require('./telemetry').track('sqlite_write_retry', {
          source: 'owner_write_queue', label: String(label || 'write').slice(0, 80), outcome, retries: n, ...writeLockHolderMeta(error),
        })),
      });
      op.end({ ok: true, meta: { retries } });
      return value;
    } catch (error) {
      op.end({ ok: false, error, meta: { retries } });
      throw error;
    }
  }, { ...options, label });
}

function getOwnerWriteQueueStatus() {
  return ownerWriteQueue
    ? ownerWriteQueue.getStatus()
    : {
      name: `memda-brain:${path.basename(currentDbPath || DEFAULT_DB_PATH)}`,
      active: null,
      running: false,
      pending: 0,
      accepting: false,
      closed: true,
      maxDepth: _sqlitePositiveInt('MEMDA_SQLITE_OWNER_WRITE_QUEUE_MAX_DEPTH', 1000),
      enqueued: 0,
      completed: 0,
      failed: 0,
      idle: true,
    };
}

function drainOwnerWrites(options = {}) {
  if (!ownerWriteQueue) {
    return Promise.resolve({ ok: true, timedOut: false, ...getOwnerWriteQueueStatus() });
  }
  return ownerWriteQueue.drain(options);
}

const _VALID_CHECKPOINT_MODES = new Set(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE']);
function checkpointWalOrThrow(mode) {
  const d = getDb();
  const m = (mode || 'PASSIVE').toUpperCase();
  if (!_VALID_CHECKPOINT_MODES.has(m)) throw new Error(`Invalid WAL checkpoint mode: ${mode}`);
  const rows = d.pragma(`wal_checkpoint(${m})`);
  const row = Array.isArray(rows) ? rows[0] : rows;
  const busy = Number(row?.busy ?? row?.[0] ?? 0);
  if (busy > 0) {
    const log = row?.log ?? row?.[1] ?? 'unknown';
    const checkpointed = row?.checkpointed ?? row?.[2] ?? 'unknown';
    throw new Error(`WAL checkpoint ${m} could not complete: busy=${busy}, log=${log}, checkpointed=${checkpointed}`);
  }
  return rows;
}

function optimizePlannerStatistics(full = false) {
  return getDb().pragma(full ? 'optimize=0x10002' : 'optimize');
}

function runImmediateTransaction(d, fn, ...args) {
  const txn = d.transaction(fn);
  return typeof txn.immediate === 'function' ? txn.immediate(...args) : txn(...args);
}

function initDb(dbPath, { profile } = {}) {
  dbPath = dbPath || DEFAULT_DB_PATH;
  _assertDevBrainDbPathIsNotPrimary(dbPath);
  assertMigrationAuthority(dbPath); // Only the daemon and the brain-owner worker migrate
  if (db && currentDbPath === dbPath) return db;
  if (db && currentDbPath !== dbPath) closeDb(true);
  const dir = path.dirname(dbPath);
  let newDb = null;
  const boot = require('./lib/boot-profile'); // per-phase timing (surfaced at /api/memda/boot-profile)
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    _ensureBackupDir(BACKUP_DIR);
    boot.measure('initDb.storagePolicy', () => _checkStoragePolicy(dbPath));
    boot.measure('initDb.recoverCorruptCheck', () => _recoverCorruptDbIfNeeded(dbPath));

    const busyTimeoutMs = _sqliteTimeoutMs('MEMDA_SQLITE_BUSY_TIMEOUT_MS', 1000);
    newDb = boot.measure('initDb.openDatabase', () => _openDatabaseWithRecovery(dbPath, { timeout: busyTimeoutMs }));
    // Read the role ONCE here, not on every write-lock
    // acquisition — onAcquire below re-enters for every RW write this process
    // makes, and process.env is a syscall-adjacent lookup on some platforms.
    const isBrainOwnerWorker = process.env.MEMDA_PROCESS_ROLE === 'brain-owner-worker';
    installSqliteWriteLock(newDb, dbPath, {
      label: 'memda-brain', purpose: 'memda-brain-primary',
      holdBudgetMs: WRITE_LOCK_HOLD_BUDGET_MS, // Bound the PRIMARY brain lock's holder
      timeoutMs: _sqliteWriteLockTimeoutMs(),
      onEvent: _onWriteLockEvent,
      onAcquire: () => _assertSchemaUnchanged(newDb, isBrainOwnerWorker), // Mid-life schema-moved guard, owner-role only
      incidentLog: { record: (rec) => require('./lib/incident-log').getIncidentLog().record(rec) }, // lazy sink, packages/shared/ never requires this
    });
    boot.measure('initDb.loadSqliteVec', () => _loadSqliteVec(newDb));
    // Boot writes tolerate transient cross-process lock contention (a few seconds)
    // instead of FATAL-ing the daemon before MCP is ready. journal_mode=WAL can also
    // trigger WAL recovery/checkpoint work on open — measured separately.
    const bootLockWaitMs = _sqliteTimeoutMs('MEMDA_BRAIN_BOOT_LOCK_WAIT_MS', 7000);
    boot.measure('initDb.pragma.walMode', () => _retryBusySync(() => newDb.pragma('journal_mode = WAL'), bootLockWaitMs));
    // Busy_timeout/mmap_size/cache_size/journal_size_limit, defaults in code,
    // env-overridable (MEMDA_DB_*). Supersedes the bare busy_timeout set above via
    // `timeout:` at open — this is the value that actually governs steady-state waits.
    // 'writer' role — full cache_size/mmap_size budget (see role defaults above); `profile` selects the cache_size tier.
    _applyMemdaDbPragmas(newDb, process.env, 'writer', profile);
    newDb.pragma('foreign_keys = ON');
    // WAL + synchronous=NORMAL is the canonical pairing: consistent through
    // app/OS crash (only power loss can drop the very last commits), and it
    // removes a per-commit fsync that was otherwise paid INSIDE the global
    // write-lock window (default is FULL) — a direct contributor to write-lock
    // hold time and cross-process SQLITE_WRITE_LOCK_BUSY contention.
    const syncMode = String(process.env.MEMDA_SQLITE_SYNCHRONOUS || 'NORMAL').toUpperCase();
    if (['OFF', 'NORMAL', 'FULL', 'EXTRA'].includes(syncMode)) {
      newDb.pragma(`synchronous = ${syncMode}`);
    }
    // Default autocheckpoint (1000 pages ≈ 4MB) makes whichever writer crosses
    // the threshold pay the checkpoint while holding the cross-process write
    // lock — including the fail-fast daemon main thread. Raise it so implicit
    // checkpoints are rare; the owner worker runs periodic TRUNCATE checkpoints
    // (scheduler job 'wal-checkpoint') to keep the WAL bounded off-main.
    const walAutoCheckpointPages = Number.parseInt(
      process.env.MEMDA_SQLITE_WAL_AUTOCHECKPOINT_PAGES || '4000', 10
    );
    if (Number.isFinite(walAutoCheckpointPages) && walAutoCheckpointPages > 0) {
      newDb.pragma(`wal_autocheckpoint = ${walAutoCheckpointPages}`);
    }
    // Probe freshness BEFORE any table
    // exists, so a brand-new DB gets baseline(createTables)+stamp (zero
    // migration bodies) instead of a full replay from version 0.
    const isFresh = newDb.prepare('SELECT count(*) AS n FROM sqlite_master').get().n === 0;

    srv.$set('db', newDb);
    srv.$set('currentDbPath', dbPath);
    resetMemoriesFtsProbe(); // re-probe FTS availability per database
    _resetOwnerWriteQueue(dbPath);

    // --- Schema baseline/migrations via the shared migration runner ---
    // Fresh: runner.apply({isFresh:true}) runs createTables() as baseline +
    // stamps SCHEMA_VERSION directly — no migration bodies execute. Existing
    // DBs: createTables() still runs unconditionally first (as it always
    // has) — it is the only place some tables are (re-)created at all, since
    // not every table createTables() defines has a dedicated migration; an
    // older DB upgrading across versions relies on this IF-NOT-EXISTS pass
    // to pick up tables added to createTables() after that DB was created.
    // ensureSchema() then applies pending migrations forward from the
    // stamped version, verifies SCHEMA_INVARIANTS, and (if any invariant is
    // missing despite the stamp) forces a rerunSafe-aware re-run of the
    // affected migrations. `previousSchemaVersion` feeds upgrade telemetry.
    let previousSchemaVersion;
    if (isFresh) {
      boot.measure('initDb.createTables', () => _retryBusySync(
        () => _getBrainMigrationRunner().apply(newDb, { isFresh: true }), bootLockWaitMs
      ));
      boot.measure('initDb.backupDirSetting', () => _retryBusySync(() => _applyPersistedBackupDirSetting(), bootLockWaitMs));
      previousSchemaVersion = 0;
    } else {
      boot.measure('initDb.createTables', () => _retryBusySync(() => createTables(), bootLockWaitMs));
      boot.measure('initDb.backupDirSetting', () => _retryBusySync(() => _applyPersistedBackupDirSetting(), bootLockWaitMs));
      previousSchemaVersion = boot.measure('initDb.ensureSchema', () => _retryBusySync(() => ensureSchema(newDb), bootLockWaitMs));
    }
    if (isBrainOwnerWorker) {
      boot.measure('initDb.pragma.optimize', () => _retryBusySync(() => newDb.pragma('optimize=0x10002'), bootLockWaitMs));
      // Capture the version this process's OWN migrations left the db in — the
      // baseline _assertSchemaUnchanged compares every later write against.
      _bootSchemaVersion = Number(newDb.pragma('user_version', { simple: true }));
    }
    boot.measure('initDb.hostIdentity', () => _retryBusySync(() => _ensureBrainHostIdentity(newDb, dbPath), bootLockWaitMs));
    // Every physical
    // DB this box copies carries exactly one `memda_db_identity` row, so a coordinator can tell a
    // genuine re-send from a DIFFERENT file that happens to share the name and never mixes pages
    // across generations. The brain DB is `memda-brain.db`. The row's box_uuid is CTM's
    // `machine_self.box_uuid` (lib/box-identity.js); this process cannot read that without a new
    // cross-process path, so the row is written with '' and the one-time fill (shared/db-identity.js)
    // completes it on a later boot. Ensure-only + idempotent — a re-entered boot pays one SELECT.
    boot.measure('initDb.dbIdentity', () => _retryBusySync(() => {
      require('@memda/shared/db-identity').ensureDbIdentity(newDb, {
        dbName: 'memda-brain.db', boxUuid: '', dataDir: path.dirname(dbPath),
      });
    }, bootLockWaitMs));
    // The v2 clock's copy of the identity this boot just resolved (host-local row).
    boot.measure('initDb.brainLocalIdentity', () => _retryBusySync(() => _ensureBrainLocalClockIdentity(newDb), bootLockWaitMs));
    // A responder mode configured BEFORE the db was open (agent.js reads the config
    // ahead of initDb) lands AFTER the identity step — so explicit config overrides a
    // clone verdict made in this same boot, and the owner sees the row on its next read.
    boot.measure('initDb.responderMode', () => _retryBusySync(() => _applyPendingResponderMode(newDb), bootLockWaitMs));

    // --- Upgrade detection ---
    boot.measure('initDb.detectUpgrade', () => _detectUpgrade(previousSchemaVersion));
  } catch (err) {
    // On a migration failure, the operator's first look is usually the boot log, not a
    // debugger — surface the runner's own status (version/target/failed step/db path) in one
    // compact line before rethrowing. `newDb` may still be usable (the failure was a step body
    // throwing, not a closed handle) so try status() on it; if that itself throws (e.g. the
    // handle really is dead), swallow it — a status-lookup failure must never mask the original
    // migration error.
    if (err instanceof MigrationFailedError && newDb) {
      try {
        const s = _getBrainMigrationRunner().status(newDb);
        console.error(
          `[brain.initDb] migration failed db=${dbPath} version=${s.version} targetVersion=${s.targetVersion} ` +
            `failedStep=v${err.version}${err.message ? ` (${err.message})` : ''}`
        );
      } catch {
        /* expected: status() itself may fail on a handle broken by the same migration error;
         * the original err is rethrown below regardless. */
      }
    }
    if (newDb) newDb.close();
    srv.$set('db', null);
    srv.$set('currentDbPath', null);
    _closeOwnerWriteQueueNoDrain();
    throw err;
  }
  // RW opens report schema state too (not just readonly opens via _recordSchemaState
  // below) — a single-process/embedded daemon holding this RW handle still needs
  // getSchemaState() for its own /healthz `schema` field.
  _recordSchemaState(newDb);
  return db;
}

// A read-only opener still serves reads when the database was written by
// newer code than this process runs — but it says so, once, and exposes the fact
// (lib/health.js surfaces it; getSchemaState() is the read seam).
let _schemaState = null;
let _schemaAheadWarned = false;
function _recordSchemaState(d, readonly = false) {
  try {
    const s = _getBrainMigrationRunner().status(d);
    _schemaState = { version: s.version, targetVersion: s.targetVersion, ahead: s.ahead === true };
  } catch (error) { // HANDLE: an unreadable version stamp must never fail a read-only open; report UNKNOWN (ahead:null), never a confident false.
    _schemaState = { version: null, targetVersion: _getBrainMigrationRunner().targetVersion, ahead: null, error: String(error?.message || error) };
    return;
  }
  // "Serving reads only" is only ever true of a
  // readonly opener — an RW opener (its own initDb() call above) still
  // refuses writes via _assertSchemaUnchanged, it does not silently degrade
  // to reads, so it must not claim to.
  if (_schemaState.ahead && readonly && !_schemaAheadWarned) {
    _schemaAheadWarned = true;
    console.warn(`[brain] schema ahead of code (db=${_schemaState.version} code=${_schemaState.targetVersion}); serving reads only`);
  }
}
function getSchemaState() { return _schemaState; }

// The brain-owner worker's own RW handle notices when the schema moved
// UNDER it mid-life (a second process migrated the db while this one kept
// writing in the old shape — the schema-moved-under-a-running-writer incident
// this fixes). Every
// owner write already passes through installSqliteWriteLock's acquisition (see
// initDb below); onAcquire is the ONE hook every such write re-enters, so no
// second lock is needed. `_bootSchemaVersion` is captured once, right after
// this process's own migrations finish; a later mismatch means someone else
// migrated the db out from under this running code.
let _bootSchemaVersion = null;
const _schemaMovedNotifiedVersions = new Set();
// brain.js has no direct access to the owner worker's
// own port abstraction (`ownerPort` in packages/agent/workers/brain-owner-worker.js —
// process.send under the 'process' transport, parentPort.postMessage under
// 'worker'), so raw `process.send` here silently dropped the notification
// whenever the client ran the worker_threads transport (`process.send` is
// undefined inside a worker thread). The owner worker now wires its own port
// in via setSchemaMovedTransport() once at boot, before initDb; this is the
// one send call brain.js makes for 'schema-moved'. Falls back to raw
// process.send for any caller that sets MEMDA_PROCESS_ROLE without going
// through that boot path (e.g. a bare fork, or a test) — process.send is the
// correct primitive there too.
let _schemaMovedTransport = null;
function setSchemaMovedTransport(fn) {
  _schemaMovedTransport = typeof fn === 'function' ? fn : null;
}
function _assertSchemaUnchanged(d, isOwnerRole) {
  // The role is read ONCE by initDb's caller (see the
  // onAcquire closure above) and passed in here — this function re-enters on
  // EVERY write-lock acquisition, so it must not read process.env itself.
  if (!isOwnerRole) return; // The owner's own guard, not every RW opener
  if (_bootSchemaVersion == null) return; // not yet captured (e.g. still inside this process's own initial migration)
  const nowVersion = Number(d.pragma('user_version', { simple: true }));
  if (nowVersion === _bootSchemaVersion) return;
  if (!_schemaMovedNotifiedVersions.has(nowVersion)) {
    _schemaMovedNotifiedVersions.add(nowVersion);
    try {
      require('./lib/incident-log').getIncidentLog().record({
        type: 'brain-schema-moved', kind: 'brain-schema-moved',
        role: 'brain-owner-worker', pid: process.pid,
        bootVersion: _bootSchemaVersion, nowVersion,
      });
    } catch { /* expected: an incident-log sink failure must not mask the BRAIN_SCHEMA_AHEAD error below — the incident line is best-effort, the write refusal is the contract */ }
    try {
      const notify = _schemaMovedTransport
        || (typeof process.send === 'function' ? process.send.bind(process) : null);
      if (notify) notify({ type: 'schema-moved', bootVersion: _bootSchemaVersion, nowVersion });
    } catch { /* expected: the notify transport throws once the parent IPC channel is gone; the write still refuses below regardless of whether the daemon got notified */ }
    // Reflect the mismatch in the shared schema-state projection (health reads this).
    _schemaState = { version: nowVersion, targetVersion: _getBrainMigrationRunner().targetVersion, ahead: true };
  }
  const err = new Error(`Brain schema moved under running code: boot=${_bootSchemaVersion} now=${nowVersion}`);
  err.code = 'BRAIN_SCHEMA_AHEAD';
  err.bootVersion = _bootSchemaVersion;
  err.nowVersion = nowVersion;
  throw err;
}

function initReadonlyDb(dbPath, { profile } = {}) {
  dbPath = path.resolve(dbPath || DEFAULT_DB_PATH);
  _assertDevBrainDbPathIsNotPrimary(dbPath);
  if (db && currentDbPath === dbPath) return db;
  if (db && currentDbPath !== dbPath) closeDb(true);
  const readonlyDb = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 100 });
  try {
    _loadSqliteVec(readonlyDb);
    readonlyDb.pragma('query_only = ON');
    // Same shared pragma set as the writer connection (busy_timeout/mmap_size/
    // cache_size/journal_size_limit — all legal on a readonly connection; journal_size_limit
    // is a harmless no-op here). NEVER set journal_mode on this connection.
    // 'reader' role — smaller cache_size/mmap_size budget (see role defaults above); `profile` selects the cache_size tier.
    _applyMemdaDbPragmas(readonlyDb, process.env, 'reader', profile);
    readonlyDb.pragma('foreign_keys = ON');
    srv.$set('db', readonlyDb);
    srv.$set('currentDbPath', dbPath);
    _recordSchemaState(readonlyDb, true);
    resetMemoriesFtsProbe();
    return db;
  } catch (error) {
    try { readonlyDb.close(); } catch { /* expected: closing a half-opened readonly handle after a pragma/probe failed; the open error itself is rethrown below */ }
    throw error;
  }
}

let createSchemaModule; srv.$step(() => { (createSchemaModule = require('./brain/schema')); }, 'const');
let createTables; srv.$step(() => { ({ createTables } = createSchemaModule({
  getDb: () => db,
  _columnExists,
  createTaskLedgerTables,
  ensureMemorySourceUniqueIndexOnly,
})); }, 'const');

/**
 * Close the database connection.
 * When force=false (default), this is a no-op if the daemon owns the connection.
 * Bundled skills call closeDb() at the end of their run() function (designed for
 * standalone execution), but when run in-process by the skill-planner, closing the
 * shared connection would kill the entire daemon. The daemon sets _daemonOwned=true
 * at startup so these calls are safely ignored.
 */
function _finishCloseDb(force = false, { closeShadow = true } = {}) {
  if (_daemonOwned && !force) return; // Skill called closeDb() in-process — ignore
  _closeOwnerWriteQueueNoDrain();
  if (closeShadow) {
    const onShadowCloseError = (error) => errorSink.report('brain', 'kv-shadow-close', error, { timeout_ms: 1000 }); // REPORT: an unflushed shadow tail at close is a PG-mirror gap, not a closeDb failure
    try { _kvShadow.close({ timeoutMs: 1000 }).catch(onShadowCloseError); } catch (error) { onShadowCloseError(error); }
  }
  srv.$set('_writeAuditClosed', writeAuditLog.close()); // Keep the promise so teardown can await the async stream close (closeDb stays synchronous)
  if (db) {
    // Standalone bundled skills run in separate processes while the daemon and
    // other skills may still have this DB open. TRUNCATE can invalidate shared
    // WAL state for those peers; PASSIVE is the safe close-time checkpoint.
    try { db.pragma('wal_checkpoint(PASSIVE)'); } catch (e) { /* expected: no-op if not in WAL mode */ }
    db.close();
    srv.$set('db', null);
    srv.$set('currentDbPath', null);
    srv.$set('_daemonOwned', false);
    _schemaState = null;       // the state belonged to the handle we just closed
    _schemaAheadWarned = false; // re-arm the once-only warning for the next open
    _bootSchemaVersion = null;  // Re-arm for the next initDb on a fresh handle
    _schemaMovedNotifiedVersions.clear();
  }
}

function closeDb(force = false) {
  return _finishCloseDb(force, { closeShadow: true });
}

// Idempotent "make sure it's open" for the ~40
// non-boot call sites that used to call bare initDb() just to guarantee a live
// connection before doing real work (skills, scheduler jobs, scripts/eval
// entrypoints). Bare initDb() is hazardous there: it defaults to
// DEFAULT_DB_PATH, and if `db` is already open against a DIFFERENT path (e.g.
// a dev instance, or a test fixture), initDb()'s own
// `if (db && currentDbPath !== dbPath) closeDb(true)` branch silently closes
// and reopens the singleton against the wrong path out from under whichever
// caller opened it first (the "initDb-order hazard"). ensureDb()
// never does that: if a connection is already open (regardless of path), it
// is returned as-is; only a genuinely closed `db` triggers a real
// initDb()/initReadonlyDb() open. True boot entrypoints (agent.js's daemon
// boot, workers/* process entrypoints) keep calling initDb()/initReadonlyDb()
// directly — they own establishing the FIRST connection at a specific path,
// which is exactly what ensureDb() must never second-guess.
function ensureDb(opts = {}) {
  if (db) return db;
  // The DEFAULT is decided by the process's role and its spawner's
  // MEMDA_BRAIN_OPEN hint, not by the caller. An explicit opts.readonly still wins.
  const readonly = opts.readonly === true || (opts.readonly !== false && _brainOpenMode() === 'readonly');
  if (!readonly) return initDb();
  // initReadonlyDb uses fileMustExist:true, so a non-owner pointed at a data dir
  // with no brain used to get a bare SQLITE_CANTOPEN. Say WHY: creating the file
  // is the daemon's job, and a read-only opener must never do it.
  if (!fs.existsSync(DEFAULT_DB_PATH)) {
    const error = new Error(`no brain database at ${DEFAULT_DB_PATH}; the daemon creates it — non-owner processes never do`);
    error.code = 'MEMDA_NO_SERVED_BRAIN';
    error.dbPath = DEFAULT_DB_PATH;
    throw error;
  }
  return initReadonlyDb();
}

async function shutdownDb({ force = false, timeoutMs = 1000 } = {}) {
  if (_daemonOwned && !force) return;
  try { await drainOwnerWrites({ timeoutMs }); } catch (error) { errorSink.report('brain', 'shutdown-drain-owner-writes', error, { timeout_ms: timeoutMs }); } // REPORT: shutdown proceeds, but a drain timeout means queued writes were NOT flushed
  try { await _kvShadow.close({ timeoutMs }); } catch (error) { errorSink.report('brain', 'shutdown-kv-shadow-close', error, { timeout_ms: timeoutMs }); } // REPORT: unflushed shadow tail = PG-mirror gap
  return _finishCloseDb(force, { closeShadow: false });
}

// -- Owner config --

function setOwner(key, value) {
  const primaryStart = _shadowPrimaryStart();
  getDb().prepare(
    'INSERT INTO owner (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value);
  _kvShadow.recordWrite('setOwner', [key, value], { primaryStart });
}

function getOwner(key) {
  const primaryStart = _shadowPrimaryStart();
  const row = getDb().prepare('SELECT value FROM owner WHERE key = ?').get(key);
  const value = row ? row.value : null;
  _kvShadow.recordRead('getOwner', [key], value, { primaryStart });
  return value;
}

function getOwnerName() {
  const primaryStart = _shadowPrimaryStart();
  const value = withDirectShadowSuppressed(() => getOwner('name'));
  _kvShadow.recordRead('getOwnerName', [], value, { primaryStart });
  return value;
}


// -- Knowledge CRUD --

function insertKnowledge(k) {
  if (!k.category) throw new Error('Knowledge requires category');
  if (!k.subject) throw new Error('Knowledge requires subject');
  if (!k.predicate) throw new Error('Knowledge requires predicate');
  if (!k.object) throw new Error('Knowledge requires object');
  if (!VALID_KNOWLEDGE_CATEGORIES.includes(k.category)) throw new Error(`invalid knowledge category: ${k.category}`);

  const hygiene = detectRuleHostHygiene(k);
  const storedSubject = hygiene ? hygiene.subject : k.subject;
  const storedPredicate = hygiene ? hygiene.predicate : k.predicate;
  const storedObject = hygiene ? hygiene.object : k.object;
  const storedMetadataJson = hygiene ? hygiene.metadataJson : (k.metadata_json || null);

  const primaryStart = _shadowPrimaryStart();
  const id = uuidv4();
  const now = new Date().toISOString();
  const db = getDb();
  const provenances = k.provenance ? [k.provenance] : [];
  if (k.source_memory_ids) {
    let sourceMemoryIds = [];
    try {
      const parsed = typeof k.source_memory_ids === 'string' ? JSON.parse(k.source_memory_ids) : k.source_memory_ids;
      if (!Array.isArray(parsed)) throw new Error('Knowledge source_memory_ids must be an array');
      sourceMemoryIds = parsed.map(String).filter(Boolean).sort();
    } catch (error) {
      throw new Error(`Knowledge source_memory_ids must be valid JSON: ${error.message}`);
    }
    for (const memoryId of sourceMemoryIds) {
      const linked = db.prepare(`SELECT session_id,origin_turn_id,origin_attempt_id,source_message_id,content_generation
        FROM conversation_artifact_provenance WHERE artifact_store='memories' AND artifact_id=?
        ORDER BY session_id,origin_turn_id,origin_attempt_id,source_message_id`).all(memoryId);
      provenances.push(...linked);
    }
  }
  const uniqueProvenances = Array.from(new Map(provenances.map((provenance) => [JSON.stringify([
    provenance.sessionId || provenance.session_id,
    provenance.originTurnId || provenance.origin_turn_id,
    provenance.originAttemptId || provenance.origin_attempt_id,
    provenance.sourceMessageId || provenance.source_message_id,
  ]), provenance])).values());
  const write = () => {
    db.prepare(`
      INSERT INTO knowledge (id, category, subject, predicate, object, confidence, source_memory_ids, first_seen, last_confirmed, valid_from, extraction_method, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, k.category, storedSubject, storedPredicate, storedObject,
      k.confidence ?? 0.5, k.source_memory_ids || null, now, now, now, k.extraction_method || 'llm', storedMetadataJson
    );
    for (const provenance of uniqueProvenances) {
      registerPromptArtifactProvenance({
        ...provenance,
        artifactStore: 'knowledge',
        artifactType: 'knowledge',
        artifactId: id,
      });
    }
  };
  if (uniqueProvenances.length && !db.inTransaction) db.transaction(write).immediate();
  else write();
  // Shadow replay must mirror what sqlite actually stored (redacted), not the
  // caller's raw row — otherwise the PG mirror re-leaks the restricted host.
  _kvShadow.recordWrite('insertKnowledge', [
    hygiene ? { ...k, subject: storedSubject, predicate: storedPredicate, object: storedObject, metadata_json: storedMetadataJson } : k,
    id, now,
  ], { primaryStart });
  logWrite('insert', 'knowledge', { id, category: k.category, subject: storedSubject });
  _emitBrainEvent('knowledge:insert', { id, category: k.category, subject: storedSubject, predicate: storedPredicate, object: storedObject });
  return { id };
}

function getKnowledge(id) {
  const primaryStart = _shadowPrimaryStart();
  const row = getDb().prepare('SELECT * FROM knowledge WHERE id = ?').get(id) || null;
  _kvShadow.recordRead('getKnowledge', [id], row, { primaryStart });
  return row;
}

function findKnowledge({ subject, predicate, status, category, as_of, limit, orderBy } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const conditions = [];
  const params = [];

  if (subject) {
    conditions.push('subject = ?');
    params.push(subject);
  }
  if (predicate) {
    conditions.push('predicate = ?');
    params.push(predicate);
  }
  if (status) {
    conditions.push('status = ?');
    params.push(status);
  }
  if (category) {
    conditions.push('category = ?');
    params.push(category);
  }
  // Temporal filtering: return knowledge valid at a given point in time
  if (as_of) {
    conditions.push('(valid_from IS NULL OR valid_from <= ?)');
    params.push(as_of);
    conditions.push('(valid_to IS NULL OR valid_to > ?)');
    params.push(as_of);
  }

  let sql = 'SELECT * FROM knowledge';
  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }
  // Allow custom ordering (e.g., 'confidence DESC')
  const validOrders = [
    'last_confirmed DESC', 'last_confirmed ASC',
    'confidence DESC', 'confidence ASC',
    'first_seen DESC', 'first_seen ASC',
    'valid_from DESC', 'valid_from ASC', 'times_confirmed DESC, confidence DESC',
  ];
  if (orderBy && validOrders.includes(orderBy)) {
    sql += ` ORDER BY ${orderBy}`;
  } else {
    sql += ' ORDER BY last_confirmed DESC';
  }
  sql += ' LIMIT ?';
  params.push(Math.min(500, Math.max(1, Number(limit) || 100)));

  const rows = getDb().prepare(sql).all(...params);
  _kvShadow.recordRead('findKnowledge', [{ subject, predicate, status, category, as_of, limit, orderBy }], rows, { primaryStart });
  return rows;
}

let searchKnowledge, embedKnowledgeRow, embedKnowledgeRows, recordKnowledgeRecall, markKnowledgeUsed; srv.$step(() => { ({ searchKnowledge, embedKnowledgeRow, embedKnowledgeRows, recordKnowledgeRecall, markKnowledgeUsed } = require('./brain/knowledge-search')({ getDb: () => getDb() })); }, 'const'); // Hybrid retrieval + per-row embed
let readOwnerProfile, OWNER_PROFILE_SLOTS, OWNER_PROFILE_SLOT_WORDS; srv.$step(() => { ({ readOwnerProfile, PROFILE_SLOTS: OWNER_PROFILE_SLOTS, PROFILE_SLOT_WORDS: OWNER_PROFILE_SLOT_WORDS } = require('./brain/owner-profile')({ getDb: () => getDb() })); }, 'const'); // owner-profile facts: bounded slot read
let pruneSupersededKnowledge, pruneKnowledgeRecall; srv.$step(() => { ({ pruneSupersededKnowledge, pruneKnowledgeRecall } = require('./brain/knowledge-retention')({ getDb: () => getDb() })); }, 'const'); // Retention
let getKnowledgeStats, listKnowledgeEvalRows; srv.$step(() => { ({ getKnowledgeStats, listKnowledgeEvalRows } = require('./brain/knowledge-stats')({ getDb: () => getDb() })); }, 'const'); // Knowledge stats + eval rows
let addInboxItem, listInboxItems, getInboxItemByDedupeKey, setInboxState, inboxSummary; srv.$step(() => { ({ addInboxItem, listInboxItems, getInboxItemByDedupeKey, setInboxState, inboxSummary } = require('./brain/inbox-store')({ getDb: () => getDb() })); }, 'const'); // Inbox store (migration 90)
let createJob, updateJob, deleteJob, listJobs, getJob, listJobRuns, getJobRun, startRun, finishRun, markLostRuns, pruneRuns, listSurvivingRunIds; srv.$step(() => { ({
  createJob, updateJob, deleteJob, listJobs, getJob,
  listJobRuns, getJobRun, startRun, finishRun, markLostRuns, pruneRuns, listSurvivingRunIds,
} = require('./brain/job-store')({ getDb: () => getDb() })); }, 'const'); // Jobs store (migration 91)
let createPolicy, getPolicy, listPolicies, deletePolicy; srv.$step(() => { ({ createPolicy, getPolicy, listPolicies, deletePolicy } = require('./brain/policy-store')({ getDb: () => getDb() })); }, 'const'); // Policy record (migration 92)
let requestApproval, markApprovalDecided, setApprovalResult, getApproval, findApprovalByKey, listApprovals, expirePending; srv.$step(() => { ({
  requestApproval, markApprovalDecided, setApprovalResult, getApproval, findApprovalByKey, listApprovals, expirePending,
} = require('./brain/approval-store')({ getDb: () => getDb() })); }, 'const'); // Approval record (migration 92)
// Connection record (migration 93) — brain/connection-store.js
// is the only writer of `connections`. `reportConnection` is a pure-DB transition
// (the row upsert plus, on entering reconnect_required, its one inbox item), so it
// runs on the owner exactly like requestApproval. The PROBE that decides what to
// report (connections/probe.js) runs in the scheduler worker and reaches this store
// through loops/brain-write.
let getConnection, listConnections, reportConnection; srv.$step(() => { ({
  getConnection, listConnections, reportConnection,
} = require('./brain/connection-store')({ getDb: () => getDb() })); }, 'const');
// Slack inbound page-walk record (migration 94) —
// brain/slack-cursor-store.js is the only writer of `slack_cursors`. The three
// transitions are pure-DB and run on the owner (the `slack.inbound` builtin runs
// in a scheduler worker with a read-only brain, so every one of them reaches this
// process through loops/brain-write); the single read (`getSlackCursor`) is a
// one-row-by-PK lookup the worker can also serve itself. Mounted exactly like the
// store above.
let getSlackCursor, getNewestSlackSentTs, beginSlackCursorWalk, saveSlackCursorPage, commitSlackCursorWalk, commitPartial, listGaps, replaceGaps, updateGap, removeGap, getNewestSlackNonSentMemoryTs, getOldestSlackSentMemoryTs; srv.$step(() => { ({
  getSlackCursor, getNewestSlackSentTs, beginSlackCursorWalk, saveSlackCursorPage, commitSlackCursorWalk,
  // The unread-gap surface — the repair's two reads plus the gap list.
  // The walk's own gap WRITES ride the two ops above (`{readDownTo}`, `{gaps}`).
  commitPartial, listGaps, replaceGaps, updateGap, removeGap,
  getNewestSlackNonSentMemoryTs, getOldestSlackSentMemoryTs,
} = require('./brain/slack-cursor-store')({ getDb: () => getDb() })); }, 'const');
// Chat threads (migration 95) — brain/chat-thread-store.js
// is the only writer of `chat_threads`. A thread IS a conversation: its id
// is the `chat_messages.session_id`, so `ensureChatThread` is called inside
// `insertChatMessage`'s own transaction and Slack inbound / review chat get
// their threads with no change of their own. `listChatThreads` is a plain bounded
// read; `createChatThread` / `updateChatThread` are the two route transitions.
let ensureChatThread, createChatThread, listChatThreads, updateChatThread; srv.$step(() => { ({
  ensureChatThread, createChatThread, listChatThreads, updateChatThread,
} = require('./brain/chat-thread-store')({ getDb: () => getDb() })); }, 'const');
// Memory surface — brain/memory-surface-store.js is
// the data seam behind /api/memda/memory/timeline and /api/memda/memory/conflicts.
// It is pure DB: the timeline read hangs off `memories.occurred_at_ms` (the
// migration-89 INTEGER, never the TEXT timestamp), the conflict list joins
// `pending_questions` to the two `knowledge` rows, and the bulk resolve drives
// the three knowledge/question transitions this file already owns (so their
// shadow writes, audit lines and events still happen exactly once). Mounted
// exactly like brain/knowledge-upsert.js — the factory takes the transitions.
let getMemoryTimeline, listMemoryConflicts, resolveMemoryConflicts; srv.$step(() => { ({
  getMemoryTimeline, listMemoryConflicts, resolveMemoryConflicts,
} = require('./brain/memory-surface-store')({
  getDb: () => getDb(),
  supersedeKnowledge: (oldId, newId) => supersedeKnowledge(oldId, newId),
  updateKnowledgeStatus: (id, status) => updateKnowledgeStatus(id, status),
  answerQuestion: (id, input) => answerQuestion(id, input),
})); }, 'const');
// brain/mcp-usage-store.js owns both halves of MCP
// tool-usage telemetry: `getMcpToolUsage` is the read behind GET /api/memda/mcp/usage
// (one grouped page over `mcp_tool_usage`, migration 89, plus migration 108's bounded
// semantic breakdown, for a day window clamped to 1..90), and `upsertMcpToolUsage` is
// the ONE writer of both aggregates, committing them in one transaction. It is pure DB,
// so it mounts like the other stores.
let getMcpToolUsage, upsertMcpToolUsage; srv.$step(() => { ({ getMcpToolUsage, upsertMcpToolUsage } = require('./brain/mcp-usage-store')({ getDb: () => getDb() })); }, 'const');

// The approval transitions the surfaces reach through the owner worker
// All four are PURE DB — the row, its inbox item, the CAS,
// the policy insert and the result — so they run here, in the process
// that holds the write handle. The outward SEND is the caller's
// (actions/approvals.js), which is what keeps this process credential-free: no
// sender is reachable from here. `requestApproval` / `markApprovalDecided` /
// `setApprovalResult` are the store's own functions, mounted exactly like the
// rest of the stores.
//
// `evaluateActionPolicy` is the matching READ (decision table lives in
// actions/policy.js, which requires only brain/policy-store.js — a sibling store,
// never brain.js — so this lazy edge cannot close a cycle). `expireApprovals` is
// the jobs tick's sweep, also pure DB.
function evaluateActionPolicy({ capability, target, now } = {}) {
  return require('./actions/policy').evaluatePolicy(getDb(), { capability, target, now });
}
function expireApprovals(options = {}) {
  return expirePending(options);
}
let findKnowledgeByNormalizedKey, findKnowledgeByEntity, upsertKnowledgeWithVerdict; srv.$step(() => { ({ findKnowledgeByNormalizedKey, findKnowledgeByEntity, upsertKnowledgeWithVerdict } = require('./brain/knowledge-upsert')({ getDb: () => getDb(), getKnowledge: (id) => getKnowledge(id), insertKnowledge: (k) => insertKnowledge(k), supersedeKnowledge: (o, n) => supersedeKnowledge(o, n), confirmKnowledge: (id) => confirmKnowledge(id) })); }, 'const'); // Consolidate-on-write
function getKnowledgeTimeline(subject, { since, until, limit } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const conditions = ['subject = ?'];
  const params = [subject];

  if (since) {
    conditions.push('(COALESCE(valid_from, first_seen) >= ?)');
    params.push(since);
  }
  if (until) {
    conditions.push('(COALESCE(valid_from, first_seen) <= ?)');
    params.push(until);
  }

  const rows = getDb().prepare(`
    SELECT * FROM knowledge
    WHERE ${conditions.join(' AND ')}
    ORDER BY COALESCE(valid_from, first_seen) DESC, rowid DESC
    LIMIT ?
  `).all(...params, Math.min(500, Math.max(1, Number(limit) || 100)));
  _kvShadow.recordRead('getKnowledgeTimeline', [subject, { since, until, limit }], rows, { primaryStart });
  return rows;
}

// -- Checkpoint CRUD --

function upsertCheckpoint(loopName, data) {
  const primaryStart = _shadowPrimaryStart();
  const now = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO loop_checkpoints (loop_name, last_run_at, last_memory_at, metadata, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(loop_name) DO UPDATE SET
      last_run_at = excluded.last_run_at,
      last_memory_at = excluded.last_memory_at,
      metadata = excluded.metadata,
      updated_at = excluded.updated_at
  `).run(
    loopName, now, data.last_memory_at || null, data.metadata || null, now
  );
  _kvShadow.recordWrite('upsertCheckpoint', [loopName, data, now], { primaryStart });
}

function getCheckpoint(loopName) {
  const primaryStart = _shadowPrimaryStart();
  const row = getDb().prepare('SELECT * FROM loop_checkpoints WHERE loop_name = ?').get(loopName) || null;
  _kvShadow.recordRead('getCheckpoint', [loopName], row, { primaryStart });
  return row;
}

function _parseCheckpointMetadata(value) {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function _sourceForCheckpoint(loopName, metadata = {}) {
  const raw = String(metadata.source || metadata.provider || metadata.adapter || loopName || '').toLowerCase();
  if (raw.includes('imessage') || raw.includes('sms')) return 'imessage'; // iMessage-like source
  if (raw.includes('slack')) return 'slack';
  if (raw.includes('gmail') || raw.includes('email') || raw.includes('mail')) return 'email';
  if (raw.includes('calendar') || raw.includes('gcal')) return 'calendar';
  if (raw.includes('drive') || raw.includes('gws') || raw.includes('workspace')) return 'google_workspace';
  if (raw.includes('claude') || raw.includes('codex') || raw.includes('session')) return 'coding_sessions';
  return raw || 'unknown';
}

function getSourceSyncLedger() {
  const d = getDb();
  const rows = d.prepare('SELECT * FROM loop_checkpoints ORDER BY loop_name').all();
  const now = Date.now();
  const ledger = rows.map((row) => {
    const metadata = _parseCheckpointMetadata(row.metadata);
    const lastSuccessAt = row.last_run_at || row.updated_at || null;
    const lastMs = Date.parse(lastSuccessAt || '');
    return {
      source: _sourceForCheckpoint(row.loop_name, metadata),
      accountId: String(metadata.accountId || metadata.account_id || metadata.account || 'default'),
      loopName: row.loop_name,
      cursor: row.last_memory_at || metadata.cursor || metadata.watermark || null,
      lastSuccessAt,
      lastRunAt: row.last_run_at || null,
      updatedAt: row.updated_at || null,
      lagSeconds: Number.isFinite(lastMs) ? Math.max(0, Math.round((now - lastMs) / 1000)) : null,
      status: metadata.status || (metadata.error ? 'degraded' : 'ok'),
      detail: metadata.error || metadata.detail || '',
      backlogEstimate: metadata.backlogEstimate ?? metadata.backlog_estimate ?? null,
      scope: 'host_local_cursor',
      hostInstanceId: _brainIdentityState?.instanceId || '',
    };
  });
  return ledger;
}

// -- Key-Value Store --

function setKv(key, value) {
  const primaryStart = _shadowPrimaryStart();
  const write = (db = getDb()) => db.prepare(
    `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value);

  try {
    write();
    _kvShadow.recordWrite('setKv', [key, value], { primaryStart });
  } catch (err) {
    // Main-thread writes acquire the cross-process lock with a 0ms fail-fast
    // (by design — the event loop must never block on it). ~179 call sites use
    // setKv directly, so a busy lock used to THROW here and silently lose the
    // write unless the caller handled it. KV writes are state stamps/cursors:
    // defer through the owner write queue (async retry) instead of dropping.
    if (err && err.code === 'SQLITE_WRITE_LOCK_BUSY') {
      enqueueOwnerWrite('setKv:busy-fallback', (db) => {
        write(db);
        _kvShadow.recordWrite('setKv', [key, value], { primaryStart });
      }).catch((qErr) => {
        console.warn(`[brain] Deferred setKv(${String(key).slice(0, 60)}) failed: ${qErr.message}`);
      });
    } else {
      throw err;
    }
  }
}

function getKv(key) {
  const primaryStart = _shadowPrimaryStart();
  const row = getDb().prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
  const value = row ? row.value : null;
  _kvShadow.recordRead('getKv', [key], value, { primaryStart });
  return value;
}

// A caller that means "this key no longer applies" (e.g. Remove)
// must delete the row, not write '' — getKv('') !== getKv(missing), and a
// blanked kv still counts as present to any reader that only checks truthy.
function deleteKv(key) {
  const primaryStart = _shadowPrimaryStart();
  const del = (db = getDb()) => db.prepare('DELETE FROM kv_store WHERE key = ?').run(key);

  try {
    del();
    _kvShadow.recordWrite('deleteKv', [key], { primaryStart });
  } catch (err) {
    if (err && err.code === 'SQLITE_WRITE_LOCK_BUSY') {
      enqueueOwnerWrite('deleteKv:busy-fallback', (db) => {
        del(db);
        _kvShadow.recordWrite('deleteKv', [key], { primaryStart });
      }).catch((qErr) => {
        console.warn(`[brain] Deferred deleteKv(${String(key).slice(0, 60)}) failed: ${qErr.message}`);
      });
    } else {
      throw err;
    }
  }
}

// -- Current location --

const CURRENT_LOCATION_STATE_ID = 'owner-current-location';

function setCurrentLocation(location) {
  if (!location || typeof location !== 'object') throw new Error('Location is required');
  const primaryStart = _shadowPrimaryStart();
  const value = JSON.stringify(location);
  getDb().prepare(`
    INSERT INTO current_state (id, state_type, value, priority, started_at, expires_at, updated_at)
    VALUES (?, 'location', ?, 100, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      value = excluded.value,
      priority = excluded.priority,
      started_at = excluded.started_at,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at
  `).run(
    CURRENT_LOCATION_STATE_ID,
    value,
    location.captured_at || null,
    location.expires_at || null,
  );
  const row = getDb().prepare('SELECT updated_at FROM current_state WHERE id = ? AND state_type = ?')
    .get(CURRENT_LOCATION_STATE_ID, 'location');
  _kvShadow.recordWrite('setCurrentLocation', [location, row && row.updated_at], { primaryStart });
  return location;
}

function getCurrentLocation(opts = {}) {
  const primaryStart = _shadowPrimaryStart();
  const row = getDb().prepare('SELECT value, started_at, expires_at, updated_at FROM current_state WHERE id = ? AND state_type = ?')
    .get(CURRENT_LOCATION_STATE_ID, 'location');
  if (!row) {
    _kvShadow.recordRead('getCurrentLocation', [opts], null, { primaryStart });
    return null;
  }
  let location;
  try {
    location = JSON.parse(row.value || '{}');
  } catch {
    _kvShadow.recordRead('getCurrentLocation', [opts], null, { primaryStart });
    return null;
  }
  const expiresAt = location.expires_at || row.expires_at;
  const expired = expiresAt ? Date.parse(expiresAt) <= Date.now() : true;
  if (expired && !opts.includeExpired) {
    _kvShadow.recordRead('getCurrentLocation', [opts], null, { primaryStart });
    return null;
  }
  const result = {
    ...location,
    captured_at: location.captured_at || row.started_at || null,
    expires_at: expiresAt || null,
    updated_at: row.updated_at || null,
    expired,
  };
  _kvShadow.recordRead('getCurrentLocation', [opts], result, { primaryStart });
  return result;
}

function clearCurrentLocation() {
  const primaryStart = _shadowPrimaryStart();
  const changes = getDb().prepare('DELETE FROM current_state WHERE id = ? AND state_type = ?')
    .run(CURRENT_LOCATION_STATE_ID, 'location').changes;
  _kvShadow.recordWrite('clearCurrentLocation', [], { primaryStart });
  return changes;
}

// -- Scheduler job state (Migration 3) --

/** Persist a single scheduler job's runtime state. Called after every
 *  completion (success or error) so a restart can hydrate the same state.
 *  Used together with runMissedJobs() in the scheduler. */
function upsertSchedulerJobState({
  job_name,
  last_run_at = null,
  last_finished_at = null,
  next_eligible_at = null,
  consecutive_errors = 0,
  last_error = null,
  run_count = 0,
  error_count = 0,
}) {
  if (!job_name) throw new Error('upsertSchedulerJobState requires job_name');
  const primaryStart = _shadowPrimaryStart();
  const row = getDb().prepare(`
    INSERT INTO scheduler_job_state (
      job_name, last_run_at, last_finished_at, next_eligible_at,
      consecutive_errors, last_error, run_count, error_count, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(job_name) DO UPDATE SET
      last_run_at = excluded.last_run_at,
      last_finished_at = excluded.last_finished_at,
      next_eligible_at = excluded.next_eligible_at,
      consecutive_errors = excluded.consecutive_errors,
      last_error = excluded.last_error,
      run_count = excluded.run_count,
      error_count = excluded.error_count,
      updated_at = excluded.updated_at
    RETURNING updated_at
  `).get(
    job_name, last_run_at, last_finished_at, next_eligible_at,
    consecutive_errors, last_error, run_count, error_count
  );
  _kvShadow.recordWrite('upsertSchedulerJobState', [{
    job_name,
    last_run_at,
    last_finished_at,
    next_eligible_at,
    consecutive_errors,
    last_error,
    run_count,
    error_count,
  }, row && row.updated_at], { primaryStart });
}

function getSchedulerJobState(job_name) {
  const primaryStart = _shadowPrimaryStart();
  const row = getDb().prepare(
    'SELECT * FROM scheduler_job_state WHERE job_name = ?'
  ).get(job_name) || null;
  _kvShadow.recordRead('getSchedulerJobState', [job_name], row, { primaryStart });
  return row;
}

function listSchedulerJobStates() {
  const primaryStart = _shadowPrimaryStart();
  const rows = getDb().prepare(
    'SELECT * FROM scheduler_job_state ORDER BY next_eligible_at ASC'
  ).all();
  _kvShadow.recordRead('listSchedulerJobStates', [], rows, { primaryStart });
  return rows;
}

function deleteSchedulerJobState(job_name) {
  const primaryStart = _shadowPrimaryStart();
  getDb().prepare('DELETE FROM scheduler_job_state WHERE job_name = ?').run(job_name);
  _kvShadow.recordWrite('deleteSchedulerJobState', [job_name], { primaryStart });
}

// Drop scheduler_job_state rows for jobs that no longer exist
// (renamed/removed registrations). Stale rows like these make every "what is the
// scheduler doing" read lie. Called from Scheduler.start()
// with the full registered-name list. Returns the removed names, sorted.
function reapSchedulerJobStates(keepNames) {
  const names = Array.from(keepNames || []).filter((n) => typeof n === 'string' && n !== '');
  const placeholders = names.map(() => '?').join(',');
  const db = getDb();
  const stale = (names.length
    ? db.prepare(`SELECT job_name FROM scheduler_job_state WHERE job_name NOT IN (${placeholders})`).all(...names)
    : db.prepare('SELECT job_name FROM scheduler_job_state').all()
  ).map((row) => row.job_name).sort();
  if (stale.length === 0) return [];
  const primaryStart = _shadowPrimaryStart();
  db.prepare(`DELETE FROM scheduler_job_state WHERE job_name IN (${stale.map(() => '?').join(',')})`).run(...stale);
  // Same shadow contract as deleteSchedulerJobState (the single-row op): replay the
  // existing delete op once per reaped name so the shadow store stays consistent.
  for (const name of stale) _kvShadow.recordWrite('deleteSchedulerJobState', [name], { primaryStart });
  return stale;
}

// -- Runtime work items (Migration 26) --

function _safeParseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function _runtimeWorkItemRowToPublic(row) {
  if (!row) return null;
  return {
    ...row,
    payload: _safeParseJson(row.payload_json, {}),
    cursor: _safeParseJson(row.cursor_json, {}),
  };
}

function enqueueRuntimeWorkItem({
  id = uuidv4(),
  kind,
  lane = 2,
  priority = 5,
  state = 'pending',
  payload = {},
  cursor = {},
  max_attempts = 5,
  not_before = null,
} = {}) {
  if (!kind) throw new Error('enqueueRuntimeWorkItem requires kind');
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO runtime_work_items (
      id, kind, lane, priority, state, payload_json, cursor_json,
      attempts, max_attempts, not_before, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      kind = excluded.kind,
      lane = excluded.lane,
      priority = excluded.priority,
      state = excluded.state,
      payload_json = excluded.payload_json,
      cursor_json = excluded.cursor_json,
      attempts = 0,
      max_attempts = excluded.max_attempts,
      not_before = excluded.not_before,
      lease_owner = NULL,
      lease_expires_at = NULL,
      last_error = NULL,
      completed_at = NULL,
      updated_at = excluded.updated_at
  `).run(
    id,
    String(kind),
    Math.max(0, Math.trunc(Number(lane) || 0)),
    Math.max(0, Math.trunc(Number(priority) || 0)),
    String(state || 'pending'),
    JSON.stringify(payload || {}),
    JSON.stringify(cursor || {}),
    Math.max(1, Math.trunc(Number(max_attempts) || 5)),
    Number.isFinite(Number(not_before)) ? Math.trunc(Number(not_before)) : null,
    now,
    now
  );
  return getRuntimeWorkItem(id);
}

function getRuntimeWorkItem(id) {
  return _runtimeWorkItemRowToPublic(
    getDb().prepare('SELECT * FROM runtime_work_items WHERE id = ?').get(id)
  );
}

function leaseRuntimeWorkItems({
  limit = 1,
  lanes = null,
  leaseOwner = 'memda',
  leaseMs = 60000,
  now = Date.now(),
} = {}) {
  const cap = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 1)));
  const laneValues = Array.isArray(lanes)
    ? lanes.map((lane) => Math.trunc(Number(lane))).filter((lane) => Number.isFinite(lane))
    : [];
  const params = [now, now];
  let laneClause = '';
  if (laneValues.length > 0) {
    laneClause = ` AND lane IN (${laneValues.map(() => '?').join(',')})`;
    params.push(...laneValues);
  }
  params.push(cap);
  const rows = getDb().prepare(`
    SELECT *
    FROM runtime_work_items
    WHERE
      (
        state = 'pending'
        OR (state = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
      )
      AND (not_before IS NULL OR not_before <= ?)
      AND attempts < max_attempts
      ${laneClause}
    ORDER BY lane ASC, priority ASC, COALESCE(not_before, 0) ASC, created_at ASC
    LIMIT ?
  `).all(...params);
  const leaseExpiresAt = now + Math.max(1000, Math.trunc(Number(leaseMs) || 60000));
  const tx = getDb().transaction((items) => {
    const leased = [];
    const stmt = getDb().prepare(`
      UPDATE runtime_work_items
      SET state = 'leased',
          lease_owner = ?,
          lease_expires_at = ?,
          attempts = attempts + 1,
          updated_at = ?
      WHERE id = ?
        AND (
          state = 'pending'
          OR (state = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
        )
        AND (not_before IS NULL OR not_before <= ?)
        AND attempts < max_attempts
    `);
    for (const row of items) {
      const result = stmt.run(String(leaseOwner || 'memda'), leaseExpiresAt, now, row.id, now, now);
      if (result.changes > 0) leased.push(getRuntimeWorkItem(row.id));
    }
    return leased;
  });
  return tx(rows);
}
// @a4-epilogue-begin
srv.$provide({
  get resetWriteLockStats() { return resetWriteLockStats; },
  get enqueueOwnerWrite() { return enqueueOwnerWrite; }, get drainOwnerWrites() { return drainOwnerWrites; },
  get checkpointWalOrThrow() { return checkpointWalOrThrow; },
  get optimizePlannerStatistics() { return optimizePlannerStatistics; },
  get runImmediateTransaction() { return runImmediateTransaction; }, get initDb() { return initDb; },
  get getSchemaState() { return getSchemaState; },
  get setSchemaMovedTransport() { return setSchemaMovedTransport; },
  get initReadonlyDb() { return initReadonlyDb; }, get createTables() { return createTables; },
  get closeDb() { return closeDb; }, get ensureDb() { return ensureDb; },
  get shutdownDb() { return shutdownDb; }, get setOwner() { return setOwner; },
  get getOwner() { return getOwner; }, get getOwnerName() { return getOwnerName; },
  get insertKnowledge() { return insertKnowledge; }, get getKnowledge() { return getKnowledge; },
  get findKnowledge() { return findKnowledge; }, get searchKnowledge() { return searchKnowledge; },
  get embedKnowledgeRow() { return embedKnowledgeRow; },
  get embedKnowledgeRows() { return embedKnowledgeRows; },
  get recordKnowledgeRecall() { return recordKnowledgeRecall; },
  get markKnowledgeUsed() { return markKnowledgeUsed; }, get readOwnerProfile() { return readOwnerProfile; },
  get OWNER_PROFILE_SLOTS() { return OWNER_PROFILE_SLOTS; },
  get OWNER_PROFILE_SLOT_WORDS() { return OWNER_PROFILE_SLOT_WORDS; },
  get pruneSupersededKnowledge() { return pruneSupersededKnowledge; },
  get pruneKnowledgeRecall() { return pruneKnowledgeRecall; },
  get getKnowledgeStats() { return getKnowledgeStats; },
  get listKnowledgeEvalRows() { return listKnowledgeEvalRows; }, get addInboxItem() { return addInboxItem; },
  get listInboxItems() { return listInboxItems; },
  get getInboxItemByDedupeKey() { return getInboxItemByDedupeKey; },
  get setInboxState() { return setInboxState; }, get inboxSummary() { return inboxSummary; },
  get createJob() { return createJob; }, get updateJob() { return updateJob; },
  get deleteJob() { return deleteJob; }, get listJobs() { return listJobs; }, get getJob() { return getJob; },
  get listJobRuns() { return listJobRuns; }, get getJobRun() { return getJobRun; },
  get startRun() { return startRun; }, get finishRun() { return finishRun; },
  get markLostRuns() { return markLostRuns; }, get pruneRuns() { return pruneRuns; },
  get listSurvivingRunIds() { return listSurvivingRunIds; }, get createPolicy() { return createPolicy; },
  get getPolicy() { return getPolicy; }, get listPolicies() { return listPolicies; },
  get deletePolicy() { return deletePolicy; }, get requestApproval() { return requestApproval; },
  get markApprovalDecided() { return markApprovalDecided; },
  get setApprovalResult() { return setApprovalResult; }, get getApproval() { return getApproval; },
  get findApprovalByKey() { return findApprovalByKey; }, get listApprovals() { return listApprovals; },
  get getConnection() { return getConnection; }, get listConnections() { return listConnections; },
  get reportConnection() { return reportConnection; }, get getSlackCursor() { return getSlackCursor; },
  get getNewestSlackSentTs() { return getNewestSlackSentTs; },
  get beginSlackCursorWalk() { return beginSlackCursorWalk; },
  get saveSlackCursorPage() { return saveSlackCursorPage; },
  get commitSlackCursorWalk() { return commitSlackCursorWalk; }, get commitPartial() { return commitPartial; },
  get listGaps() { return listGaps; }, get replaceGaps() { return replaceGaps; },
  get updateGap() { return updateGap; }, get removeGap() { return removeGap; },
  get getNewestSlackNonSentMemoryTs() { return getNewestSlackNonSentMemoryTs; },
  get getOldestSlackSentMemoryTs() { return getOldestSlackSentMemoryTs; },
  get ensureChatThread() { return ensureChatThread; }, get createChatThread() { return createChatThread; },
  get listChatThreads() { return listChatThreads; }, get updateChatThread() { return updateChatThread; },
  get getMemoryTimeline() { return getMemoryTimeline; },
  get listMemoryConflicts() { return listMemoryConflicts; },
  get resolveMemoryConflicts() { return resolveMemoryConflicts; },
  get getMcpToolUsage() { return getMcpToolUsage; }, get upsertMcpToolUsage() { return upsertMcpToolUsage; },
  get evaluateActionPolicy() { return evaluateActionPolicy; },
  get expireApprovals() { return expireApprovals; },
  get findKnowledgeByNormalizedKey() { return findKnowledgeByNormalizedKey; },
  get findKnowledgeByEntity() { return findKnowledgeByEntity; },
  get upsertKnowledgeWithVerdict() { return upsertKnowledgeWithVerdict; },
  get getKnowledgeTimeline() { return getKnowledgeTimeline; },
  get upsertCheckpoint() { return upsertCheckpoint; }, get getCheckpoint() { return getCheckpoint; },
  get getSourceSyncLedger() { return getSourceSyncLedger; }, get setKv() { return setKv; },
  get getKv() { return getKv; }, get deleteKv() { return deleteKv; },
  get setCurrentLocation() { return setCurrentLocation; },
  get getCurrentLocation() { return getCurrentLocation; },
  get clearCurrentLocation() { return clearCurrentLocation; },
  get upsertSchedulerJobState() { return upsertSchedulerJobState; },
  get getSchedulerJobState() { return getSchedulerJobState; },
  get listSchedulerJobStates() { return listSchedulerJobStates; },
  get deleteSchedulerJobState() { return deleteSchedulerJobState; },
  get reapSchedulerJobStates() { return reapSchedulerJobStates; },
  get _runtimeWorkItemRowToPublic() { return _runtimeWorkItemRowToPublic; },
  get enqueueRuntimeWorkItem() { return enqueueRuntimeWorkItem; },
  get getRuntimeWorkItem() { return getRuntimeWorkItem; },
  get leaseRuntimeWorkItems() { return leaseRuntimeWorkItems; },
}, 'ffffffffffcfffffffffcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccffcccfffffffffffffffffff');
}; // @a4-epilogue-end
