const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const pquickCheck = require('./02-quick-check');
const path = require('path');
// the CTM base/domain cache_size default
// comes from the ONE memory-profile primitive (profile.sizes.sqliteCacheKib.ctmBase, every profile).
const { getMemoryProfile } = require('@memda/shared/memory-profile');



function _sqliteTimeoutMs(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function _sqlitePositiveInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? Math.max(1, Math.trunc(n)) : fallback;
}

function _closeOwnerWriteQueueNoDrain() {
  const queue = S.ownerWriteQueue;
  S.ownerWriteQueue = null;
  if (!queue) return;
  try { queue.close({ drain: false }).catch(() => {}); } catch {}
}

function _resetOwnerWriteQueue(dbPath) {
  _closeOwnerWriteQueueNoDrain();
  S.ownerWriteQueue = S.createSqliteOwnerWriteQueue({
    name: `ctm-task-manager:${path.basename(dbPath || S.DEFAULT_DB_PATH)}`,
    maxDepth: _sqlitePositiveInt('CTM_SQLITE_OWNER_WRITE_QUEUE_MAX_DEPTH', 1000),
  });
  return S.ownerWriteQueue;
}

function _getOwnerWriteQueue() {
  if (!S.ownerWriteQueue) {
    S.ownerWriteQueue = S.createSqliteOwnerWriteQueue({
      name: `ctm-task-manager:${path.basename(S.currentDbPath || S.DEFAULT_DB_PATH)}`,
      maxDepth: _sqlitePositiveInt('CTM_SQLITE_OWNER_WRITE_QUEUE_MAX_DEPTH', 1000),
    });
  }
  return S.ownerWriteQueue;
}

function getOwnerWriteQueueStatus() {
  return S.ownerWriteQueue
    ? S.ownerWriteQueue.getStatus()
    : {
      name: `ctm-task-manager:${path.basename(S.currentDbPath || S.DEFAULT_DB_PATH)}`,
      active: null,
      running: false,
      pending: 0,
      accepting: false,
      closed: true,
      maxDepth: _sqlitePositiveInt('CTM_SQLITE_OWNER_WRITE_QUEUE_MAX_DEPTH', 1000),
      enqueued: 0,
      completed: 0,
      failed: 0,
      idle: true,
    };
}

function drainOwnerWrites(options = {}) {
  if (!S.ownerWriteQueue) {
    return Promise.resolve({ ok: true, timedOut: false, ...getOwnerWriteQueueStatus() });
  }
  return S.ownerWriteQueue.drain(options);
}
function _newWriteLockHist() {
  return new Array(S.WRITE_LOCK_HIST_BUCKETS_MS.length + 1).fill(0);
}
function _writeLockHistAdd(hist, ms) {
  const value = Number(ms) || 0;
  for (let i = 0; i < S.WRITE_LOCK_HIST_BUCKETS_MS.length; i += 1) {
    if (value < S.WRITE_LOCK_HIST_BUCKETS_MS[i]) { hist[i] += 1; return; }
  }
  hist[S.WRITE_LOCK_HIST_BUCKETS_MS.length] += 1;
}
function _writeLockBucketLabel(i) {
  if (i < S.WRITE_LOCK_HIST_BUCKETS_MS.length) return `<${S.WRITE_LOCK_HIST_BUCKETS_MS[i]}ms`;
  return `>=${S.WRITE_LOCK_HIST_BUCKETS_MS[S.WRITE_LOCK_HIST_BUCKETS_MS.length - 1]}ms`;
}
function _writeLockPercentile(hist, pct) {
  const total = hist.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const target = Math.ceil(total * pct);
  let cumulative = 0;
  for (let i = 0; i < hist.length; i += 1) {
    cumulative += hist[i];
    if (cumulative >= target) return _writeLockBucketLabel(i);
  }
  return _writeLockBucketLabel(hist.length - 1);
}
function _newWriteLockStats() {
  return {
    startedAtMs: Date.now(),
    acquires: 0,
    busy: 0,
    contended: 0,
    holdSum: 0,
    holdMax: 0,
    holdCpuSum: 0,
    holdCpuMax: 0,
    holdOver50: 0,
    holdOver100: 0,
    holdHist: _newWriteLockHist(),
    waitSum: 0,
    waitMax: 0,
    waitHist: _newWriteLockHist(),
    byLabel: new Map(),
  };
}
function _writeLockLabelStat(label) {
  let stat = S._writeLockStats.byLabel.get(label);
  if (!stat) {
    stat = { acquires: 0, busy: 0, holdSum: 0, holdMax: 0, waitMax: 0 };
    S._writeLockStats.byLabel.set(label, stat);
  }
  return stat;
}
// Identify the write's originating call site for slow/busy log lines. onEvent runs
// synchronously inside withSqliteWriteLock (which the caller invoked synchronously via
// stmt.run/exec/pragma/transaction), so the caller frame is still on the stack. Captured
// only when we're about to log a slow/busy event (rare), so the Error().stack cost is
// negligible. Turns generic "label=statement"/"transaction" into an actionable culprit.
function _writeLockCallerHint() {
  try {
    const lines = String(new Error().stack || '').split('\n').slice(2);
    for (const line of lines) {
      // skip main-db-census.js frames too — its tripwire wrapper sits
      // between the real caller and the statement, so without this the first reported
      // frame is `Object.get@main-db-census.js:…` (our own timer, not a caller).
      if (/sqlite-write-lock\.js|main-db-census\.js|_onWriteLockEvent|_writeLockCallerHint|node:|node_modules/.test(line)) continue;
      const m = line.match(/at\s+(?:(\S+)\s+\()?(?:.*\/)?([^/\s):]+):(\d+):\d+\)?/);
      if (m) return `${m[1] ? m[1] + '@' : ''}${m[2]}:${m[3]}`;
    }
  } catch {}
  return '?';
}

// report-only `writer=` label for the lock lines. Derived from the file the
// write-lock is FOR (the busy path carries it on ev.error.lockPath) and from this thread's
// own identity: the main thread is 'main'; a worker's db.js has its own file open as
// `currentDbPath` (a domain owner-worker connectDb()s straight to core.db/telemetry.db, so
// it names itself), and the base owner-worker carries task-manager.db ('base'). Anything
// unrecognized is 'other'. Never changes lock behavior.
function _writeLockWriterLabel(ev) {
  if (S.isMainThread) return 'main';
  const lockFile = ev?.error?.lockPath
    ? path.basename(String(ev.error.lockPath)).replace(/\.write-lock$/, '')
    : path.basename(String(S.currentDbPath || ''));
  const base = lockFile.toLowerCase();
  if (base === 'core.db') return 'core';
  if (base === 'telemetry.db') return 'telemetry';
  if (base === 'usage.db') return 'usage';
  if (base === 'task-manager.db') return 'base';
  return 'other';
}

function _onWriteLockEvent(ev) {
  try {
    const label = ev.label || '';
    const writer = _writeLockWriterLabel(ev);
    const labelStat = _writeLockLabelStat(label);
    const waited = Number(ev.waitedMs) || 0;
    S._writeLockStats.waitSum += waited;
    if (waited > S._writeLockStats.waitMax) S._writeLockStats.waitMax = waited;
    if (waited > labelStat.waitMax) labelStat.waitMax = waited;
    _writeLockHistAdd(S._writeLockStats.waitHist, waited);

    if (ev.acquired === false) {
      S._writeLockStats.busy += 1;
      labelStat.busy += 1;
      console.warn(`[sqlite-write-lock] busy fail-fast label=${label} waitedMs=${waited} thread=${S.threadId} writer=${writer} caller=${ev.callerHint || _writeLockCallerHint()}`);
      return;
    }

    const held = Number(ev.heldMs) || 0;
    const cpuHeld = Number(ev.cpuHeldMs) || 0;
    S._writeLockStats.acquires += 1;
    labelStat.acquires += 1;
    if (ev.contended) S._writeLockStats.contended += 1;
    S._writeLockStats.holdSum += held;
    if (held > S._writeLockStats.holdMax) S._writeLockStats.holdMax = held;
    S._writeLockStats.holdCpuSum += cpuHeld;
    if (cpuHeld > S._writeLockStats.holdCpuMax) S._writeLockStats.holdCpuMax = cpuHeld;
    if (held > 50) S._writeLockStats.holdOver50 += 1;
    if (held > 100) S._writeLockStats.holdOver100 += 1;
    labelStat.holdSum += held;
    if (held > labelStat.holdMax) labelStat.holdMax = held;
    _writeLockHistAdd(S._writeLockStats.holdHist, held);

    if (held >= S.WRITE_LOCK_SLOW_HOLD_MS || waited >= S.WRITE_LOCK_SLOW_WAIT_MS) {
      console.warn(`[sqlite-write-lock] slow label=${label} heldMs=${held} waitedMs=${waited} contended=${ev.contended} thread=${S.threadId} writer=${writer} caller=${ev.callerHint || _writeLockCallerHint()}`);
    }
  } catch {}
} // 'core' | 'telemetry' -> better-sqlite3 handle

// the ctmBase cache_size (positive KiB) from the memory profile, `profile` injectable
// for tests; both profile classes resolve ctmBase = 2000 KiB (SQLite's compiled default), so this
// is the profile as the single source rather than a new value.
function _ctmProfileCtmBaseKib(profile) {
  const raw = Math.abs(Number((profile || getMemoryProfile()).sizes.sqliteCacheKib.ctmBase));
  return Number.isFinite(raw) && raw > 0 ? raw : 2000;
}

function _openDomainHandle(domain, dbPath, profile) {
  const Database = S.loadSqliteDriver({ source: `db-domain-${domain}` });
  const d = new Database(dbPath);
  // onEvent: _onWriteLockEvent — without this, writes through the domain sibling handle
  // (e.g. dbFor('approval_observations') once telemetry has flipped) run under a SEPARATE
  // write-lock instance whose hold/wait events never reach db.js's shared _writeLockStats.
  // getWriteLockStats() would then silently under-report — a flipped-domain table's prune/
  // batch-insert writes vanish from the very lock-contention diagnostic this instrumentation
  // exists to drive (see the base handle's _openDbConnection, which wires the same callback).
  //
  // timeoutMs/pollMs mirror _openDbConnection's. A fail-fast (timeoutMs 0) sibling/base handle
  // inside the db-owner worker loses to ANY main-thread hold longer than the worker's own
  // fail-fast retry budget, including a legitimate one like the v18 domain-split
  // boot migration — it reports SQLITE_WRITE_LOCK_BUSY for a lock that was about to be free.
  // On the main thread CTM_SQLITE_WRITE_LOCK_TIMEOUT_MS is unset, so this still resolves to 0.
  S.installSqliteWriteLock(d, dbPath, {
    label: `ctm-domain-${domain}`,
    timeoutMs: _sqliteTimeoutMs('CTM_SQLITE_WRITE_LOCK_TIMEOUT_MS', 0),
    pollMs: S.isMainThread ? undefined : _sqlitePositiveInt('CTM_DB_OWNER_WORKER_WRITE_LOCK_POLL_MS', 3),
    onEvent: _onWriteLockEvent,
  });
  d.pragma('journal_mode = WAL');
  // an unset cache_size takes better-sqlite3's ~16 MB default; declare the profile's
  // ctmBase (2 MB) explicitly, env-overridable via the SAME CTM_DB_CACHE_KIB the base recipe reads.
  const envCacheKib = Number(process.env.CTM_DB_CACHE_KIB);
  const cacheSizeKib = envCacheKib > 0 ? Math.trunc(envCacheKib) : _ctmProfileCtmBaseKib(profile);
  d.pragma(`cache_size = -${cacheSizeKib}`);
  d.pragma('foreign_keys = ON');
  // (main-thread DB census): on the MAIN thread a domain-sibling handle (core.db,
  // telemetry.db, the base-resident handle, …) must go through the SAME census/tripwire as
  // the base handle (`_openDbConnection` → `_maybeInstrumentMainDb`). Otherwise every
  // getDomainDb('core') / dbFor(<core table>) read runs uncounted on a raw handle — and the
  // main thread blocked in `pread64` on core.db is the largest off-CPU cause of primary
  // main-thread stalls. The census records the
  // handle's file basename so a stall can be attributed to the FILE the statement ran on.
  //
  // Guarded on isMainThread — this is the MAIN-thread census. The db-owner and read-pool
  // workers open their OWN handles off-main; a worker's module registry is a separate
  // instance, so wrapping there would only build an unread per-worker census while adding a
  // Proxy to a hot off-thread read path. Both are unwanted, and the brief scopes this to the
  // main thread, so off-main opens stay raw.
  //
  // Wrapping happens LAST, after the lock/pragmas above, so setup ops are not counted; the
  // Proxy delegates to the lock-installed methods, so the cooperative write lock is unchanged.
  // When the census is not armed, `maybeInstrument` returns `d` untouched (zero overhead).
  // requestGuard:false — census only; the request-zone guard stays on the base handle (it threw on every
  // program route's core.db read once this wrap armed it).
  return S.isMainThread ? syncOutbox._maybeInstrumentMainDb(d, { requestGuard: false }) : d;
}
// The handle that can read AND WRITE the base-resident tables (`settings`, every other
// BASE_RESIDENT_TABLES entry dbFor() exempts, and the never-extracted `firehose` domain) RIGHT
// NOW. Main thread / base owner-worker: getDb() already IS the base file — reuse the live handle
// (no second fd). Domain owner-worker: getDb() is its own sibling (core.db/telemetry.db) and has
// NONE of those tables, so use ONE cached WRITABLE handle on the true base file, opened with
// _openDomainHandle's recipe (whose cross-process cooperative write lock serialises this second
// writer against the base owner). That serialisation is a WAIT, not just a refusal: the recipe
// installs the lock with the worker's own write-lock timeout, so a second writer contends and
// retries inside its budget exactly as the sibling handles and the worker's own connection do.
function _baseResidentDb() {
  const curPath = S.currentDbPath || S.DEFAULT_DB_PATH;
  if (!S._baseDbPathOverride || path.resolve(syncOutbox.getBaseDbPath()) === path.resolve(curPath)) return syncOutbox.getDb();
  if (!S._baseFileHandle) S._baseFileHandle = _openDomainHandle('base', syncOutbox.getBaseDbPath());
  return S._baseFileHandle;
}
// The one statement this module uses to read a domain's rename-at-flip completion marker. Named so
// the failure path below (and its test) can recognise it exactly.
const DOMAIN_FLIP_MARKER_SQL = 'SELECT value FROM settings WHERE key = ?';

// raised when the flip marker cannot be READ (a transient SQLITE_BUSY/SQLITE_LOCKED/I-O on
// the base handle, whose write lock is fail-fast on the main thread) and this process has no
// observed resolution to fall back on. Deliberately NOT swallowed into a `false`: `false` means
// "the base file is authoritative", and returning it for a read that never happened silently
// re-routes a WRITE to the base file — which post-flip does not hold the table at all (it was
// RENAMED to `_retired_split__<table>`), so the write either throws "no such table" or lands on a
// stale/empty stub and vanishes. Labelled so a caller can surface it: apiDeleteSession already
// answers 500 `Failed to delete session from database` for a thrown cascade delete.
function _domainFlipReadError(domain, cause) {
  const err = new Error(
    `db: cannot resolve whether domain "${domain}" is flipped — the flip-marker settings read failed ` +
    `(${(cause && cause.message) || cause}); refusing to guess the base file`,
  );
  err.code = 'CTM_DOMAIN_FLIP_READ_FAILED';
  if (cause !== undefined) err.cause = cause;
  return err;
}

// A present-but-unparseable marker is NOT a read failure: it is a marker we do not recognise, which
// `JSON.parse`-vs-'flipped' has always answered `false` for (base still authoritative). Kept total
// so a corrupt marker never throws out of the flip check.
function _parseFlipMarker(raw) {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null; // expected: an unrecognised/corrupt marker is not a flip
  }
}

function _isDomainFlippedInSettings(domain) {
  if (domain !== 'core' && domain !== 'telemetry') return false; // only EXTRACTABLE_DOMAINS (lib/domain-split-migration.js) flip; never read settings for firehose in a request zone
  if (S._domainFlipStickyCache.get(domain)) return true;
  let row;
  try {
    row = _baseResidentDb().prepare(DOMAIN_FLIP_MARKER_SQL).get(`domain_routing_flip:${domain}`);
  } catch (err) {
    // HANDLE: the ONLY table this statement reads is `settings`, which never extracts — so a
    // "no such table: settings" failure means this handle genuinely has no settings at all (e.g. a
    // domain owner-worker whose base path was never anchored). "Settings are absent here" is the
    // documented pre-flip answer: the base file is authoritative. Unchanged.
    if (/no such table/i.test(String((err && err.message) || '')) && /settings/i.test(String((err && err.message) || ''))) return false;
    // RETHROW: any OTHER read failure (busy/locked/I-O) is a failure to read a fact, never evidence
    // of the fact. Never guess "base". (The post-flip fast path above already covers the common
    // case — once a flip has been OBSERVED, it is sticky and this read never runs again; reusing an
    // observed *false* here would be the same bug in a later window, since a `false` is only ever a
    // pre-flip observation, so it is deliberately not cached.)
    throw _domainFlipReadError(domain, err);
  }
  // A SUCCESSFUL read whose row is absent genuinely means "not flipped" — base stays authoritative.
  const flipped = !!row && _parseFlipMarker(row.value) === 'flipped';
  if (flipped) S._domainFlipStickyCache.set(domain, true);
  return flipped;
}

// Always the SIBLING FILE handle for `domain`, regardless of flip state —
// used by the split migration's OWN boot-enroll/copy/verify bootstrapping,
// which must write into core.db/telemetry.db long before that domain becomes
// authoritative. NOT the same thing as getDomainDb() below (the
// flip-aware, "which handle is authoritative RIGHT NOW" resolver application
// code should call).
function _getOrOpenDomainSiblingHandle(domain) {
  const cached = S._domainHandles.get(domain);
  if (cached) return cached;
  const dbPath = S.resolveDomainDbPath(domain, S.currentDbPath, { splitEnabled: true, flipped: true });
  const handle = _openDomainHandle(domain, dbPath);
  S._domainHandles.set(domain, handle);
  return handle;
}
function getDomainDb(domain) {
  const base = syncOutbox.getDb();
  if (domain === 'firehose') return _baseResidentDb(); // never extracts — base file, not a worker sibling
  if (!S.isDomainSplitEnabled()) return base;
  const flipped = _isDomainFlippedInSettings(domain);
  // Anchor sibling-path resolution to the TRUE base path, not currentDbPath: inside a domain
  // owner-worker currentDbPath is itself a sibling file (core.db/telemetry.db), so resolving
  // ANOTHER domain against it would mis-resolve — and worse, `resolvedPath === currentDbPath`
  // would then collapse a cross-domain lookup back onto the worker's own file, which surfaces
  // as a "no such table" on a cross-domain write from a worker.
  const basePath = syncOutbox.getBaseDbPath();
  const resolvedPath = S.resolveDomainDbPath(domain, basePath, { splitEnabled: true, flipped });
  const curPath = S.currentDbPath || basePath;
  if (path.resolve(resolvedPath) === path.resolve(curPath)) return base; // this file already IS authoritative
  return _getOrOpenDomainSiblingHandle(domain);
}

function applyMediaJournalEntry(entry = {}) { return S.applyMediaJournalEntryOnHandle(getDomainDb('core'), entry); }
function listPurgedDraftAttachmentIds(dbHandle) {
  const handle = dbHandle && typeof dbHandle.prepare === 'function' ? dbHandle : getDomainDb('core');
  return S.listPurgedDraftAttachmentIdsOnHandle(handle);
}

// Public wrapper around the same flip check getDomainDb() already
// uses internally, so OFF-thread routers that don't have (and shouldn't need) their
// own copy of the settings-key-reading logic can ask "is `domain` authoritative in its
// sibling file RIGHT NOW?" — lib/dal.js's write() and server.js's _runCtmDbWorkerOp
// both call this before deciding whether a worker-dispatched op may route to that
// domain's own owner-worker, instead of the single base worker. Same contract as
// _isDomainFlippedInSettings: an ABSENT marker reads as "not flipped" (the base
// file is still authoritative), never as "flipped" — but a settings READ FAILURE (busy/
// locked/I-O) throws a labelled CTM_DOMAIN_FLIP_READ_FAILED rather than guessing "not
// flipped", because guessing base silently re-routes a write to the wrong file post-flip.
function isDomainFlipped(domain) {
  return _isDomainFlippedInSettings(domain);
}

// The one function all schema-creation DDL routes
// through: resolves a TABLE (not a domain literal) to its flip-aware handle, via the
// same domainForTable() classification the async DAL and the domain-tagging gate use.
// Flag off, or pre-flip: domainForTable(table) still resolves to 'core'/'firehose'/
// 'telemetry', but getDomainDb() collapses every domain to the base handle — so dbFor()
// is byte-identical to getDb() today. It only diverges once a domain has actually
// flipped. domainForTable() is fail-loud on
// an unclassified table name — that is intentional (see db-domains.js's Gate 2 note).
function dbFor(tableName) {
  if (S.DBFOR_NEVER_ROUTED_TABLES.has(String(tableName || ''))) return _baseResidentDb(); // base file, not a worker sibling
  return getDomainDb(S.domainForTable(tableName));
}

// The schema-creation-lane seam: replaces `getDb().exec(ddlSql)` for a
// given table's own CREATE TABLE/INDEX/TRIGGER/FTS DDL. Routes by *table*, so a future
// domain reclassification needs no schema-lane edit — only db-domains.js changes.
function ensureTableSchema(tableName, ddlSql) {
  // a retired table (CTM_RETIRED_HISTORY_TABLES — dropped by a registered
  // migration, e.g. v23) must never be recreated by a boot-time DDL call. A stray
  // ensureTableSchema() that recreated a dropped table would make the next marker
  // inspection report prohibited_schema and re-run the whole migration.
  if (S.CTM_RETIRED_HISTORY_TABLES.includes(String(tableName || ''))) {
    if (process.env.NODE_ENV === 'test') throw new Error(`retired table DDL refused: ${tableName}`);
    console.error(`[db] refused DDL for retired table ${tableName}`);
    return;
  }
  return dbFor(tableName).exec(ddlSql);
}

// The general "which handle should I check/alter THIS table on"
// resolver used by the schema-introspection helpers below (_tableColumns/
// _tableExists/_safeAlterAddColumn). These helpers are called far beyond the
// schema-creation lane — including with legacy/retired table names that were
// deliberately never added to db-domains.js (e.g. dropped tables a migration
// defensively probes for, like `tool_permissions_cache`) — so unlike
// ensureTableSchema()/dbFor() (which are fail-loud on an unclassified table,
// because every table a CREATE/INDEX statement declares must be
// classified), this falls back to the plain base handle for anything
// isKnownTable() doesn't recognize, rather than throwing. Flag off / pre-flip:
// always the base handle either way, so this is byte-identical to before.
function _resolveTableDb(tableName) {
  try {
    return S.isKnownTable(tableName) ? dbFor(tableName) : syncOutbox.getDb();
  } catch {
    return syncOutbox.getDb();
  }
}

// A single read handle that auto-routes each .prepare()/.exec() call to the correct
// domain's physical file by the (first concrete) table named in the SQL — mirrors
// workers/read-pool-worker.js's _readonlyRoutedDb(), but resolves in-process via dbFor()
// instead of a separate pooled file-path handle. For callers that hold ONE handle and
// issue several single-domain queries against it without knowing (or wanting to know)
// which domain each table lives in — e.g. lib/resource-links.js's createReadonlyResourceDb()
// shim, reached via lib/request-control-query.js's non-worker fallback (api-prompts.js
// _readRequestControl, used under NODE_TEST_CONTEXT and in non-main threads without a
// dedicated read-pool worker). Queries that JOIN across two domain files are NOT
// supported here (same restriction as the worker's version) — those must fetch
// per-domain and join in JS.
function getRoutedDb() {
  const base = syncOutbox.getDb();
  const handleFor = (sql) => {
    const re = /\b(?:FROM|JOIN|INTO|UPDATE)\s+["'`[]?([A-Za-z_][A-Za-z0-9_]*)/gi;
    let m;
    while ((m = re.exec(String(sql)))) {
      const t = m[1];
      if (t.startsWith('sqlite_')) continue;
      if (!S.isKnownTable(t)) continue;
      return _resolveTableDb(t);
    }
    return base;
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => handleFor(sql).prepare(sql);
      if (prop === 'exec') return (sql) => handleFor(sql).exec(sql);
      if (prop === 'pragma') return (p, o) => base.pragma(p, o);
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

// the twin of
// _tableExists below, under exactly the same rule — a memo consulted only while no DDL is in
// flight, expiring on the same TTL source (`_tableExistsMemoTtlMs()`, CTM_TABLE_EXISTS_MEMO_TTL_MS,
// default 60 s), and cleared by the same invalidation sites (_invalidateTableExistsMemo /
// _enterSchemaMutation / _exitSchemaMutation in db/parts/01-sync-outbox.js). Before this, every
// _tableHasColumn call prepared a fresh `PRAGMA table_info(<table>)`, so a session-list
// message re-prepared the same pragma many times over. A thrown resolve/prepare is
// never memoized (it propagates to _tableHasColumn's catch, exactly as before).
function _tableColumns(tableName) {
  const at = Date.now();
  if (S._schemaMutationDepth === 0) {
    const hit = S._tableColumnsMemo && S._tableColumnsMemo.get(tableName);
    if (hit !== undefined && (at - hit.at) < syncOutbox._tableExistsMemoTtlMs()) return hit.cols;
  }
  const cols = _resolveTableDb(tableName).prepare(`PRAGMA table_info(${tableName})`).all().map(c => c.name);
  if (S._schemaMutationDepth === 0) (S._tableColumnsMemo || (S._tableColumnsMemo = new Map())).set(tableName, { cols, at });
  return cols;
}

function _tableHasColumn(tableName, columnName) {
  try {
    return _tableColumns(tableName).includes(columnName);
  } catch {
    return false;
  }
}

function _tableExists(tableName) {
  if (S._schemaMutationDepth === 0) {
    const hit = S._tableExistsMemo.get(tableName);
    if (hit !== undefined && (Date.now() - hit.at) < syncOutbox._tableExistsMemoTtlMs()) return hit.exists;
  }
  let exists;
  try {
    exists = !!_resolveTableDb(tableName).prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(tableName);
  } catch {
    return false; // transient (db closed / mid-open) — never cached
  }
  if (S._schemaMutationDepth === 0) S._tableExistsMemo.set(tableName, { exists, at: Date.now() });
  return exists;
}

function _safeAlterAddColumn(tableName, columnSql) {
  const columnName = String(columnSql || '').trim().split(/\s+/)[0];
  if (!columnName || !_tableExists(tableName) || _tableHasColumn(tableName, columnName)) return false;
  _resolveTableDb(tableName).prepare(`ALTER TABLE ${tableName} ADD COLUMN ${columnSql}`).run();
  return true;
}

// both read wrappers below must see each edge's cross_host verdict, or they would
// keep traversing a cloned-DB edge and treat the source machine's ids as this host's own.
// The column is added by the hosted-schema ALTER block, so it exists on any DB
// this build has booted; a legacy schema without it reads no key, which the pure closure treats
// as NULL — traversable — i.e. exactly today's behavior.
function _ownerLineageReadRows() {
  const crossHost = _tableHasColumn('instance_lineage', 'cross_host') ? ', cross_host' : '';
  return getDomainDb('core').prepare(`SELECT prior_instance_id, new_instance_id${crossHost} FROM instance_lineage`).all();
}

function _latestInstanceLineage(d, instanceId) {
  if (!instanceId || !_tableExists('instance_lineage')) return null;
  const row = d.prepare(`
    SELECT * FROM instance_lineage
    WHERE new_instance_id = ?
    ORDER BY detected_at DESC, id DESC
    LIMIT 1
  `).get(instanceId);
  if (!row) return null;
  return {
    priorInstanceId: row.prior_instance_id || '',
    prior_instance_id: row.prior_instance_id || '',
    newInstanceId: row.new_instance_id || '',
    new_instance_id: row.new_instance_id || '',
    reason: row.reason || '',
    detectedAt: row.detected_at || '',
    detected_at: row.detected_at || '',
    // read the STORED verdict — never recomputed at read time (the prior identity
    // row this was derived from no longer exists). NULL = legacy edge, reported as 0
    // so consumers see the same "same host" default restampOwnerLineage applies.
    crossHost: Number(row.cross_host) === 1 ? 1 : 0,
    cross_host: Number(row.cross_host) === 1 ? 1 : 0,
  };
}

function _replaceInstanceIdentityRow(d, identity, source, machineId = '') {
  const hasMachineId = _tableHasColumn('instance_identity', 'machine_id');
  d.prepare('DELETE FROM instance_identity').run();
  d.prepare(`
    INSERT INTO instance_identity (instance_id, created_at, host_fingerprint, source${hasMachineId ? ', machine_id' : ''})
    VALUES (?, ?, ?, ?${hasMachineId ? ', ?' : ''})
  `).run(
    identity.instanceId,
    identity.createdAt || new Date().toISOString(),
    identity.hostFingerprint || '',
    source || identity.source || 'generated',
    ...(hasMachineId ? [String(machineId || '')] : []));
  // machine_id is not selected — this row spreads into the boot identity state & manifest.
  return d.prepare('SELECT instance_id, created_at, host_fingerprint, source FROM instance_identity WHERE instance_id = ?').get(identity.instanceId);
}

function _backfillHostedIdentityProvenance(d, state) {
  const currentId = state?.identity?.instanceId || '';
  if (!currentId) return { currentId, originBackfill: '', changed: 0 };
  const originBackfill = state.cloneDetected && state.priorInstanceId ? state.priorInstanceId : currentId;
  let changed = 0;
  const run = (table, sql, params = []) => {
    try {
      changed += dbFor(table).prepare(sql).run(...params).changes || 0;
    } catch (error) {
      syncOutbox._reportDbError(`identity-provenance:${table}`, error);
    }
  };

  if (_tableExists('ctm_sessions')) {
    const cols = new Set(dbFor('ctm_sessions').prepare('PRAGMA table_info(ctm_sessions)').all().map(c => c.name));
    if (cols.has('origin_instance_id')) {
      run('ctm_sessions', "UPDATE ctm_sessions SET origin_instance_id = ? WHERE COALESCE(origin_instance_id, '') = ''", [originBackfill]);
    }
    if (cols.has('current_owner_instance_id')) {
      run('ctm_sessions', "UPDATE ctm_sessions SET current_owner_instance_id = ? WHERE COALESCE(current_owner_instance_id, '') = ''", [originBackfill]);
    }
    if (cols.has('execution_host_instance_id')) {
      run('ctm_sessions', "UPDATE ctm_sessions SET execution_host_instance_id = ? WHERE COALESCE(execution_host_instance_id, '') = ''", [originBackfill]);
    }
    if (cols.has('sync_status')) {
      run('ctm_sessions', "UPDATE ctm_sessions SET sync_status = 'local_only' WHERE COALESCE(sync_status, '') = ''");
    }
    if (_tableExists('resource_leases') && cols.has('current_owner_instance_id')) {
      run('resource_leases', `
        INSERT OR IGNORE INTO resource_leases
          (resource_type, resource_id, holder_instance_id, generation, lease_seconds, renewed_at)
        SELECT 'ctm_session',
               id,
               COALESCE(NULLIF(current_owner_instance_id, ''), ?),
               1,
               30,
               datetime('now')
          FROM ctm_sessions
         WHERE COALESCE(id, '') != ''
           AND COALESCE(NULLIF(current_owner_instance_id, ''), ?) != ''
      `, [originBackfill, originBackfill]);
    }
  }

  for (const table of ['agent_sessions', 'runtime_tasks']) {
    if (!_tableExists(table) || !_tableHasColumn(table, 'origin_instance_id')) continue;
    run(table, `UPDATE ${table} SET origin_instance_id = ? WHERE COALESCE(origin_instance_id, '') = ''`, [originBackfill]);
  }

  if (_tableExists('startup_tasks')) {
    if (_tableHasColumn('startup_tasks', 'origin_instance_id')) {
      run('startup_tasks', "UPDATE startup_tasks SET origin_instance_id = ? WHERE COALESCE(origin_instance_id, '') = ''", [originBackfill]);
    }
    if (_tableHasColumn('startup_tasks', 'current_owner_instance_id')) {
      run('startup_tasks', "UPDATE startup_tasks SET current_owner_instance_id = ? WHERE COALESCE(current_owner_instance_id, '') = ''", [originBackfill]);
    }
  }

  return { currentId, originBackfill, changed };
}

function getHostedSyncSchemaStatus() {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  // Every table this diagnostics read touches (sync_outbox,
  // sync_hwm, sync_peer_conflicts, ctm_sessions, agent_sessions, runtime_tasks, prompts,
  // folders, synced_entities, instance_lineage, resource_leases, workspace_bindings) is
  // 'core' per lib/db-domains.js — single-domain, safe to route.
  const value = require('../../lib/hosted-sync-read').readHostedSyncSchemaStatus(getDomainDb('core'), {
    identity: S.hostedIdentityState,
    stateClasses: S.listStateClasses(),
  });
  S._settingsShadow.recordRead('getHostedSyncSchemaStatus', [], value, { primaryStart });
  return value;
}

function inspectLease(resourceType, resourceId) {
  // resource_leases only, core (see acquireLease above).
  return S.inspectResourceLease(getDomainDb('core'), { resourceType, resourceId });
}

// this helper spans TWO
// domains — conversation_content_generations is 'firehose' (never leaves task-manager.db)
// while ctm_sessions/startup_tasks are 'core' (physically move to core.db once flipped).
// The caller-supplied `d` can only ever be authoritative for ONE of those, so each table
// is resolved independently via dbFor() rather than trusting the ambient `d` — the
// invariant that a cross-domain read must be split into per-domain statements, never
// ATTACHed. `d` is kept as a parameter for call-site compatibility; it is intentionally
// unused inside this function now.
function _sessionContentGenerationOnHandle(d, sessionId) {
  const id = syncOutbox._syncEntityId(sessionId);
  if (!id) return { generation: 1, fenced: false };
  try {
    const row = dbFor('conversation_content_generations').prepare(`
      SELECT content_generation, purge_fenced
      FROM conversation_content_generations
      WHERE ctm_session_id = ?
    `).get(id);
    if (row) {
      return {
        generation: Math.max(1, Number(row.content_generation || 1) || 1),
        fenced: Number(row.purge_fenced || 0) === 1,
      };
    }
  } catch {}
  for (const [table, column] of [['ctm_sessions', 'id'], ['startup_tasks', 'ctm_session_id']]) {
    try {
      const row = dbFor(table).prepare(`SELECT content_generation FROM ${table} WHERE ${column} = ?`).get(id);
      if (row) return { generation: Math.max(1, Number(row.content_generation || 1) || 1), fenced: false };
    } catch {}
  }
  return { generation: 1, fenced: false };
}

// See _sessionContentGenerationOnHandle above — same cross-domain split, same reason.
function _writeSessionContentGenerationOnHandle(d, sessionId, generation, options = {}) {
  const id = syncOutbox._syncEntityId(sessionId);
  const next = Math.max(1, Number(generation || 1) || 1);
  if (!id) return;
  dbFor('conversation_content_generations').prepare(`
    INSERT INTO conversation_content_generations (
      ctm_session_id, content_generation, purge_fenced, updated_at
    ) VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      content_generation = excluded.content_generation,
      purge_fenced = excluded.purge_fenced,
      updated_at = datetime('now')
  `).run(id, next, options.fenced ? 1 : 0);
  for (const [table, column] of [['ctm_sessions', 'id'], ['startup_tasks', 'ctm_session_id']]) {
    try {
      dbFor(table).prepare(`UPDATE ${table} SET content_generation = ? WHERE ${column} = ?`).run(next, id);
    } catch (error) {
      syncOutbox._reportDbError(`content-generation:${table}`, error, { sessionId: id });
    }
  }
}

// another domain-spanning apply handler — `settings` is base-resident (never
// physically extracted, per BASE_RESIDENT_TABLES) while `sync_id_map` is core. The
// caller's `d` (core, once the top-level sync entry points are fixed) is correct for
// _recordSyncIdMapOnHandle, but settings reads/writes must go through their own
// dbFor('settings') handle — otherwise a flipped install throws "no such table:
// settings" against the core handle. Split into per-domain statements, no ATTACH.
function _applySyncSettingOnHandle(d, ctx = {}) {
  const key = syncOutbox._syncEntityId(ctx.payload?.key || ctx.entityId || '');
  if (!key || S.isLocalIntentSettingKey(key)) return key ? { materialized: false, localOnly: true } : { materialized: false, error: 'missing_setting_key' }; // refused before any settings read/write/delete; no error/unsupported field, so the entry still ACKs (see applySyncEntries)
  const settingsDb = dbFor('settings');
  if (ctx.op === 'delete') {
    const changes = settingsDb.prepare('DELETE FROM settings WHERE key = ?').run(key).changes || 0;
    syncOutbox._recordSyncIdMapOnHandle(d, 'setting', ctx.originInstanceId, ctx.entityId || key, key);
    return { materialized: changes > 0, localEntityId: key, deleted: changes > 0 };
  }
  const valueText = JSON.stringify(ctx.payload?.value);
  const existing = settingsDb.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (existing && String(existing.value || '') === valueText) {
    syncOutbox._recordSyncIdMapOnHandle(d, 'setting', ctx.originInstanceId, ctx.entityId || key, key);
    return { materialized: false, localEntityId: key, unchanged: true };
  }
  settingsDb.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, valueText);
  syncOutbox._recordSyncIdMapOnHandle(d, 'setting', ctx.originInstanceId, ctx.entityId || key, key);
  return { materialized: true, localEntityId: key };
}

function _syncOutboxConsumerPeerIdsOnHandle(d, options = {}) {
  const ids = new Set();
  const explicit = Array.isArray(options.peerInstanceIds || options.peer_instance_ids)
    ? (options.peerInstanceIds || options.peer_instance_ids)
    : [];
  for (const id of explicit) {
    const clean = syncOutbox._hostedToken(id, '');
    if (clean) ids.add(clean);
  }
  for (const id of syncOutbox._syncConfiguredConsumerPeerIds()) {
    if (id) ids.add(id);
  }
  if (_tableExists('sync_outbox_peer_hwm')) {
    for (const row of d.prepare("SELECT DISTINCT peer_instance_id FROM sync_outbox_peer_hwm WHERE COALESCE(peer_instance_id, '') != ''").all()) {
      const clean = syncOutbox._hostedToken(row.peer_instance_id, '');
      if (clean) ids.add(clean);
    }
  }
  return Array.from(ids);
}

function _repairDeferredLinksOnHandle(d, limit = 100) {
  if (!_tableExists('sync_peer_conflicts') || !_tableExists('sync_id_map')) return [];
  const rows = d.prepare(`
    SELECT *
    FROM sync_peer_conflicts
    WHERE reason = 'deferred_link' AND status = 'open'
    ORDER BY last_seen_at ASC, id ASC
    LIMIT ?
  `).all(Math.max(1, Math.min(1000, Number(limit) || 100)));
  const repaired = [];
  const tableFor = { prompt: 'prompts', folder: 'folders' };
  for (const row of rows) {
    let detail = {};
    try { detail = JSON.parse(row.detail || '{}'); } catch { detail = {}; }
    const entityType = syncOutbox._hostedToken(detail.entityType || detail.entity_type || '', '');
    const targetEntityType = syncOutbox._hostedToken(detail.targetEntityType || detail.target_entity_type || '', '');
    const field = syncOutbox._hostedToken(detail.field || '', '');
    const entityId = syncOutbox._syncEntityId(detail.entityId || detail.entity_id || '');
    const originTargetId = syncOutbox._syncEntityId(detail.originTargetId || detail.origin_target_id || '');
    const table = tableFor[entityType];
    const allowedFields = entityType === 'prompt' ? new Set(['folder_id', 'parent_id']) : new Set(['parent_id']);
    if (!table || !allowedFields.has(field) || !targetEntityType || !entityId || !originTargetId) continue;
    const origin = syncOutbox._hostedToken(row.source_instance_id || '', '');
    const localChildId = syncOutbox._getSyncLocalEntityIdOnHandle(d, entityType, origin, entityId);
    const localTargetId = syncOutbox._getSyncLocalEntityIdOnHandle(d, targetEntityType, origin, originTargetId);
    if (!localChildId || !localTargetId) continue;
    const changes = d.prepare(`UPDATE ${table} SET ${field} = ? WHERE id = ?`).run(syncOutbox._syncInteger(localTargetId, 0), syncOutbox._syncInteger(localChildId, 0)).changes || 0;
    if (!changes) continue;
    d.prepare(`
      UPDATE sync_peer_conflicts
      SET status = 'resolved', resolved_at = datetime('now'), last_seen_at = datetime('now')
      WHERE id = ?
    `).run(row.id);
    repaired.push({ entityType, entityId, field, targetEntityType, originTargetId });
  }
  return repaired;
}

// report-only quick_check of core.db/telemetry.db on the MAINTENANCE worker (registry
// declares blocking:true/worker:'maintenance'), via a FRESH readonly connection, never the owner
// handle. NEVER repairs/archives/restores/unlinks. `splitEnabled:true` names the sibling file, and
// an UNFLIPPED one is a pre-flip copy nothing reads -- reported `skipped`, never a false verdict.
function quickCheckDomainFile(domain) {
  const filePath = S.resolveDomainDbPath(domain, S.currentDbPath || S.DEFAULT_DB_PATH, { splitEnabled: true, flipped: true });
  const startedAt = process.hrtime.bigint();
  const check = _isDomainFlippedInSettings(domain) ? pquickCheck._quickCheckFile(filePath) : { ok: true, skipped: 'not_flipped' };
  const lines = check.ok ? [] : String(check.error || 'quick_check failed').split('\n').filter(Boolean).slice(0, 20);
  return { domain, path: filePath, ok: !!check.ok, skipped: check.skipped, lines, durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6 };
}

function enqueueOwnerWrite(labelOrFn, fnOrOptions, maybeOptions) {
  const label = typeof labelOrFn === 'string' ? labelOrFn : 'write';
  const fn = typeof labelOrFn === 'function' ? labelOrFn : fnOrOptions;
  const options = typeof labelOrFn === 'function' ? (fnOrOptions || {}) : (maybeOptions || {});
  if (typeof fn !== 'function') throw new TypeError('enqueueOwnerWrite requires a function');
  // Async retry on transient write-lock contention (busy = the write never ran).
  return _getOwnerWriteQueue().enqueue(
    () => S.retryOnWriteLockBusy(() => fn(getDomainDb('core')), { retries: 2, backoffMs: 50 }),
    { ...options, label },
  );
}

// Snapshot the accumulated write-lock stats for this thread. `byLabel` is returned
// sorted by total hold time (the most likely contention culprit first).
function getWriteLockStats() {
  const s = S._writeLockStats;
  const holdP99 = _writeLockPercentile(s.holdHist, 0.99);
  const topLabelsByHold = [...s.byLabel.entries()]
    .map(([label, v]) => ({
      label,
      acquires: v.acquires,
      busy: v.busy,
      holdSumMs: v.holdSum,
      holdMaxMs: v.holdMax,
      holdAvgMs: v.acquires ? Math.round(v.holdSum / v.acquires) : 0,
      waitMaxMs: v.waitMax,
    }))
    .sort((a, b) => b.holdSumMs - a.holdSumMs)
    .slice(0, 12);
  return {
    thread: S.threadId,
    uptimeMs: Date.now() - s.startedAtMs,
    acquires: s.acquires,
    busy: s.busy,
    contended: s.contended,
    hold: {
      sumMs: s.holdSum,
      maxMs: s.holdMax,
      cpuSumMs: Math.round(s.holdCpuSum),
      cpuMaxMs: Math.round(s.holdCpuMax),
      avgMs: s.acquires ? Math.round(s.holdSum / s.acquires) : 0,
      p50: _writeLockPercentile(s.holdHist, 0.5),
      p95: _writeLockPercentile(s.holdHist, 0.95),
      p99: holdP99,
      over50: s.holdOver50,
      over100: s.holdOver100,
    },
    budget: {
      targetMs: 25,
      hardMs: 50,
      acceptanceMaxMs: 100,
      withinP99Budget: holdP99 == null || /^<(?:1|5|10|20|25|50)ms$/.test(holdP99),
      withinMaxBudget: s.holdMax <= 100,
    },
    wait: {
      sumMs: s.waitSum,
      maxMs: s.waitMax,
      p95: _writeLockPercentile(s.waitHist, 0.95),
    },
    topLabelsByHold,
  };
}

function resetWriteLockStats() {
  const previous = getWriteLockStats();
  S._writeLockStats = _newWriteLockStats();
  return previous;
}

function _openDbConnection(dbPath) {
  syncOutbox._assertDevDbPathIsNotPrimary(dbPath);
  const Database = S.loadSqliteDriver({ source: 'db-open' });
  const busyTimeoutMs = _sqliteTimeoutMs('CTM_SQLITE_BUSY_TIMEOUT_MS', 1000);
  const d = new Database(dbPath, { timeout: busyTimeoutMs });
  S.installSqliteWriteLock(d, dbPath, {
    label: 'ctm-task-manager',
    mainWriteInventory: S.isMainThread,
    timeoutMs: _sqliteTimeoutMs('CTM_SQLITE_WRITE_LOCK_TIMEOUT_MS', 0),
    // Phase 3 fairness: the db-owner worker (a background thread that waits up to
    // 5s) polls tightly so it reliably claims the lock the instant the main thread
    // releases, instead of starving behind a burst of fast main-thread writes. The
    // main thread keeps the default poll — it never waits, so its poll is moot.
    pollMs: S.isMainThread ? undefined : _sqlitePositiveInt('CTM_DB_OWNER_WORKER_WRITE_LOCK_POLL_MS', 3),
    onEvent: _onWriteLockEvent,
    // production escape-hatch for missed owner routing. Replaced the auto-route
    // safety net (installMainThreadMutationBridge) with the explicit db-owner-client.js Proxy +
    // a DEV-ONLY assert (CTM_ASSERT_NO_MAIN_WRITES throws). In production, a call site that
    // imports `./db` directly (bypassing the Proxy) silently writes on main again with zero
    // visibility. Passing just the NAME set (not function references) lets withSqliteWriteLock
    // recognize an owner-routed action from its caller-hint function name and log a rate-limited
    // `[main-write-escape]` line — WITHOUT wrapping db.js's own exports (a wrapped export would
    // break the "db exports are never replaced" invariant the owner-client Proxy relies
    // on; see tests/main-write-owner-migration.test.js's reference-equality check).
    ownerMutationActionNames: Object.keys(S.DB_OWNER_MUTATION_ACTIONS),
  });
  d.pragma('journal_mode = WAL');
  d.pragma(`busy_timeout = ${busyTimeoutMs}`);
  d.pragma('foreign_keys = ON');
  // intent-declaration only, NOT a size change -- -2000 (2000 KiB) IS
  // SQLite's own compiled default for cache_size; this just makes it explicit
  // and env-overridable instead of implicit. Runs once per handle: this
  // function is the SAME open recipe used by both the main-thread handle
  // (initDb) and the db-owner worker's handle (db-owner-worker.js's
  // db.initDb(dbPath), running off-main with isMainThread=false), so one
  // pragma call here covers both long-lived RW handles.
  // (honesty sweep,
  // to be explicit about what this pragma does and does not buy -- it ships
  // NO memory reduction versus doing nothing at all, since -2000 already equals
  // the compiled default. The actual reclaim under pressure comes from
  // `PRAGMA shrink_memory`, issued separately elsewhere in this file (grep
  // `shrink_memory`) -- that is the real lever; this pragma is not.
  const cacheSizeKib = Math.max(1, Number(process.env.CTM_DB_CACHE_KIB) || 2000);
  d.pragma(`cache_size = -${cacheSizeKib}`);
  // synchronous=NORMAL (safe under WAL): the default FULL fsync's on EVERY commit, which is the
  // bulk of how long a write txn holds the cross-process write lock — and that hold is what parks
  // the main thread OFF-CPU. Under WAL, NORMAL only fsync's at checkpoint, not per commit; the
  // documented trade-off is that a power-loss/OS-crash can lose the last few committed txns (NOT
  // corrupt the db). For a local session cache that's continuously re-derivable from the JSONL
  // transcripts, that's an easy win. Override with CTM_SQLITE_SYNCHRONOUS=FULL to restore the old
  // behavior.
  const _sync = String(process.env.CTM_SQLITE_SYNCHRONOUS || 'NORMAL').toUpperCase();
  if (['OFF', 'NORMAL', 'FULL', 'EXTRA'].includes(_sync)) d.pragma(`synchronous = ${_sync}`);
  // Disable SQLite's INLINE auto-checkpoint (default 1000 pages). Otherwise any commit that
  // pushes the WAL past the threshold runs a PASSIVE checkpoint SYNCHRONOUSLY on that connection,
  // holding CTM's cross-process write lock for the checkpoint I/O while every other writer stalls.
  // Once the WAL bloats (reader-pool snapshots pin frames so PASSIVE can't truncate), that inline
  // checkpoint scans the whole WAL, landing the cost on a random user-facing write. We OWN
  // checkpointing explicitly off the event loop: the db-owner worker runs a periodic TRUNCATE
  // (bounds the file) plus flushWal PASSIVE nudges after critical writes. Set
  // CTM_WAL_AUTOCHECKPOINT to a positive page count to restore SQLite's inline backstop.
  const _autoCkpt = Number(process.env.CTM_WAL_AUTOCHECKPOINT);
  d.pragma(`wal_autocheckpoint = ${Number.isFinite(_autoCkpt) && _autoCkpt >= 0 ? Math.floor(_autoCkpt) : 0}`);
  const journalSizeLimit = Math.max(0,
    Number(process.env.CTM_WAL_JOURNAL_SIZE_LIMIT
      ?? process.env.CTM_JOURNAL_SIZE_LIMIT_BYTES) || 64 * 1024 * 1024);
  d.pragma(`journal_size_limit = ${Math.floor(journalSizeLimit)}`);
  return d;
}
exports._sqliteTimeoutMs = _sqliteTimeoutMs;
exports._sqlitePositiveInt = _sqlitePositiveInt;
exports._closeOwnerWriteQueueNoDrain = _closeOwnerWriteQueueNoDrain;
exports._resetOwnerWriteQueue = _resetOwnerWriteQueue;
exports._getOwnerWriteQueue = _getOwnerWriteQueue;
exports.getOwnerWriteQueueStatus = getOwnerWriteQueueStatus;
exports.drainOwnerWrites = drainOwnerWrites;
exports._newWriteLockHist = _newWriteLockHist;
exports._writeLockHistAdd = _writeLockHistAdd;
exports._writeLockBucketLabel = _writeLockBucketLabel;
exports._writeLockPercentile = _writeLockPercentile;
exports._newWriteLockStats = _newWriteLockStats;
exports._writeLockLabelStat = _writeLockLabelStat;
exports._writeLockCallerHint = _writeLockCallerHint;
exports._writeLockWriterLabel = _writeLockWriterLabel;
exports._onWriteLockEvent = _onWriteLockEvent;
exports._openDomainHandle = _openDomainHandle;
exports._baseResidentDb = _baseResidentDb;
exports._isDomainFlippedInSettings = _isDomainFlippedInSettings;
exports._getOrOpenDomainSiblingHandle = _getOrOpenDomainSiblingHandle;
exports.getDomainDb = getDomainDb;
exports.applyMediaJournalEntry = applyMediaJournalEntry;
exports.listPurgedDraftAttachmentIds = listPurgedDraftAttachmentIds;
exports.isDomainFlipped = isDomainFlipped;
exports.dbFor = dbFor;
exports.ensureTableSchema = ensureTableSchema;
exports._resolveTableDb = _resolveTableDb;
exports.getRoutedDb = getRoutedDb;
exports._tableColumns = _tableColumns;
exports._tableHasColumn = _tableHasColumn;
exports._tableExists = _tableExists;
exports._safeAlterAddColumn = _safeAlterAddColumn;
exports._ownerLineageReadRows = _ownerLineageReadRows;
exports._latestInstanceLineage = _latestInstanceLineage;
exports._replaceInstanceIdentityRow = _replaceInstanceIdentityRow;
exports._backfillHostedIdentityProvenance = _backfillHostedIdentityProvenance;
exports.getHostedSyncSchemaStatus = getHostedSyncSchemaStatus;
exports.inspectLease = inspectLease;
exports._sessionContentGenerationOnHandle = _sessionContentGenerationOnHandle;
exports._writeSessionContentGenerationOnHandle = _writeSessionContentGenerationOnHandle;
exports._applySyncSettingOnHandle = _applySyncSettingOnHandle;
exports._syncOutboxConsumerPeerIdsOnHandle = _syncOutboxConsumerPeerIdsOnHandle;
exports._repairDeferredLinksOnHandle = _repairDeferredLinksOnHandle;
exports.quickCheckDomainFile = quickCheckDomainFile;
exports.enqueueOwnerWrite = enqueueOwnerWrite;
exports.getWriteLockStats = getWriteLockStats;
exports.resetWriteLockStats = resetWriteLockStats;
exports._openDbConnection = _openDbConnection;
