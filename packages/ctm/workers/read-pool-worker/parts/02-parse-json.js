'use strict';
const S = require('../state');
// Every read-only pool handle takes its
// cache_size from the ONE memory-profile primitive (sizes.sqliteCacheKib.ctmBase, every profile).
const { getMemoryProfile } = require('@memda/shared/memory-profile');
const SCHEMA_TABLE_RE = /\bsqlite_(?:master|schema)\b/i;
const SESSION_EXISTENCE_MAX_ID_BYTES = 256;

// A read-only connection never changes journal_mode; cache_size is legal there. `profile` is
// test-injectable, production callers omit it and take the process profile. Negative = KiB.
function _readOnlyCacheSizePragma(profile) {
  return `cache_size = ${(profile || getMemoryProfile()).sizes.sqliteCacheKib.ctmBase}`;
}



// `keepBasePath`: opening/switching the base handle must not close sibling handles already opened
// for the path being opened (`${keepBasePath}::…`); recycle and teardown pass nothing and close all.
function _closeReadonlyDb(keepBasePath = null) {
  const keepPrefix = keepBasePath ? `${keepBasePath}::` : null;
  const keeps = (key) => keepPrefix !== null && String(key).startsWith(keepPrefix);
  if (S._roDb) {
    try { S._roDb.pragma('shrink_memory'); } catch {}
    try { S._roDb.close(); } catch {}
  }
  // Domain sibling handles are keyed off the base path, so they follow the base handle's
  // lifetime (open/recycle/close) — leaving them behind would leak a connection per recycle.
  for (const [key, handle] of S._roDomainDbs) {
    if (keeps(key)) continue;
    S._roDomainDbs.delete(key);
    if (!handle) continue;
    try { handle.pragma('shrink_memory'); } catch {}
    try { handle.close(); } catch {}
  }
  for (const [key, entry] of S._roOwnerCoreDbs) {
    if (keeps(key)) continue;
    S._roOwnerCoreDbs.delete(key);
    const handle = entry?.handle;
    if (!handle) continue;
    try { handle.pragma('shrink_memory'); } catch { /* expected: memory trim is best-effort for readonly core handles during cleanup */ }
    try { handle.close(); } catch { /* expected: readonly core handle may already be invalid during recycle or teardown */ }
  }
  S._roDb = null;
  S._roDbPath = null;
  S._roDbOpenedAt = 0;
  S._roDbOpsServed = 0;
}

// Only invoked at an operation boundary. Closing a connection while an
// operation is running could invalidate its statement/snapshot mid-read.
function _recycleReadonlyDbIfNeeded(now = Date.now()) {
  if (!S._roConnRecycleEnabled) return false;
  const forced = S._roRecycleRequested;
  const expired = !!S._roDb
    && (now - S._roDbOpenedAt > S._roConnMaxAgeMs || S._roDbOpsServed >= S._roConnMaxOps);
  if (!forced && !expired) return false;
  // Forced or expired (expired implies an open handle): close and certify a reader gap.
  _closeReadonlyDb();
  S._roRecycleRequested = false;
  for (const requestId of S._roRecycleRequestIds.splice(0)) {
    try { S.parentPort?.postMessage({ type: 'recycle-conn-complete', requestId, recycled: true }); } catch {}
  }
  return true;
}

function _requestReadonlyRecycle(requestId = 0) {
  if (!S._roConnRecycleEnabled) {
    if (requestId) {
      try { S.parentPort?.postMessage({ type: 'recycle-conn-complete', requestId, recycled: false }); } catch {}
    }
    return false;
  }
  S._roRecycleRequested = true;
  if (requestId) S._roRecycleRequestIds.push(requestId);
  return S.active ? false : _recycleReadonlyDbIfNeeded();
}

function _completeReadonlyOp(task) {
  if ((!task || task.readonlyDbUsed) && S._roDb) S._roDbOpsServed += 1;
} // sticky per worker: an observed flip can never route back to base
function _readonlyDomainDb(baseDbPath, domain) {
  const key = `${baseDbPath}::${domain}`;
  if (S._roDomainDbs.has(key)) return S._roDomainDbs.get(key);
  let handle = null;
  try {
    const fs = require('fs');
    const { isDomainSplitEnabled, resolveDomainDbPath } = require('../../../lib/domain-db-paths');
    if (isDomainSplitEnabled()) {
      const siblingPath = resolveDomainDbPath(domain, baseDbPath, { splitEnabled: true, flipped: true });
      if (siblingPath && siblingPath !== baseDbPath && fs.existsSync(siblingPath)) {
        const { loadSqliteDriver } = require('../../../lib/sqlite-driver');
        const Database = loadSqliteDriver({ source: 'read-pool-worker-domain' });
        handle = new Database(siblingPath, { readonly: true, fileMustExist: true });
        handle.pragma('busy_timeout = 5000');
        handle.pragma(_readOnlyCacheSizePragma());
      }
    }
  } catch { handle = null; }
  if (handle) {
    // Outside the nulling catch: a failing pragma on a read-only pool is a real error, and must not leak the open handle.
    try { handle.pragma('query_only = ON'); } catch (error) {
      try { handle.close(); } catch { /* expected: closing a handle whose pragma failed is best effort */ }
      throw error;
    }
  }
  S._roDomainDbs.set(key, handle);
  return handle;
}

async function _readonlyOwnerCoreDb(baseDbPath) {
  const authority = require('../../../lib/owner-auth-authority');
  let baseHandle;
  try {
    baseHandle = _readonlyDb(baseDbPath);
  } catch { throw authority.authorityUnavailable('routing-read-failed'); }
  return await authority.authoritativeCoreReadHandle({
    baseDbPath, baseHandle,
    flippedBasePaths: S._ownerAuthFlippedBasePaths, coreHandles: S._roOwnerCoreDbs,
  });
}

// The ledger's file is a SIBLING of the core db (db.js writes
// <DATA_DIR>/task-manager.db; the ONE writer, workers/usage-ledger-worker.js, owns
// <DATA_DIR>/usage.db). Opened read-only, memoized beside the other domain siblings so a
// recycle/close takes it with them, and fileMustExist so a reader can never CREATE a ledger
// the writer has not made yet. A MISS is deliberately not cached: the writer may not have
// created the file at boot, and caching the miss would answer 'ledger_missing' for the whole
// connection lifetime (900 s), long after the ledger appears.
function _readonlyUsageLedgerDb(baseDbPath) {
  if (!baseDbPath) return null;
  const key = `${baseDbPath}::usage-ledger`;
  if (S._roDomainDbs.has(key)) return S._roDomainDbs.get(key);
  const ledgerPath = S.path.join(S.path.dirname(baseDbPath), 'usage.db');
  if (!S.fs.existsSync(ledgerPath)) return null; // expected: the ledger is not created yet
  let handle = null;
  try {
    const { loadSqliteDriver } = require('../../../lib/sqlite-driver');
    const Database = loadSqliteDriver({ source: 'read-pool-worker-usage-ledger' });
    handle = new Database(ledgerPath, { readonly: true, fileMustExist: true });
    handle.pragma('busy_timeout = 5000');
    handle.pragma(_readOnlyCacheSizePragma());
  } catch (error) {
    S.errorSink.report('read-pool-worker:usage-ledger-handle', error, { ledgerPath }); // REPORT: the caller answers available:false
    handle = null;
  }
  if (handle) {
    // Outside the nulling catch, like _readonlyDomainDb: a failing pragma on a read-only pool
    // is a real error and must not leak the just-opened handle.
    try { handle.pragma('query_only = ON'); } catch (error) {
      try { handle.close(); } catch { /* expected: closing a handle whose pragma failed is best effort */ }
      S.errorSink.report('read-pool-worker:usage-ledger-query-only', error, { ledgerPath }); // REPORT: the op answers available:false rather than leaking the handle
      handle = null;
    }
  }
  if (handle) S._roDomainDbs.set(key, handle); // a failed open is retried next call, never cached
  return handle;
}

// The BASE file's own handle, for a payload whose `dbPath` the server already rewrote to a flipped core/telemetry
// sibling. Tables that live only in the base file (transcript_files, firehose domain) are invisible through the
// sibling handle, so a read of one must open the base path. Cached with the domain siblings, so it closes with them.
function _readonlyBaseFileDb(baseDbPath, fallbackDb) {
  if (S._roDb && S._roDbPath === baseDbPath) return S._roDb;
  const key = `${baseDbPath}::base-file`;
  if (S._roDomainDbs.get(key)) return S._roDomainDbs.get(key);
  let handle = null;
  try {
    const { loadSqliteDriver } = require('../../../lib/sqlite-driver');
    const Database = loadSqliteDriver({ source: 'read-pool-worker-base-file' });
    handle = new Database(baseDbPath, { readonly: true, fileMustExist: true });
    handle.pragma('busy_timeout = 5000');
    handle.pragma(_readOnlyCacheSizePragma());
  } catch (error) {
    S.errorSink.report('read-pool-worker:base-file-handle', error, { baseDbPath }); // REPORT: the caller falls back to the routed handle
    handle = null;
  }
  if (handle) S._roDomainDbs.set(key, handle); // a failed open is retried next call, never cached
  return handle || fallbackDb;
}

function _readonlyDb(dbPath) {
  if (!dbPath) throw new Error('getAllSessionsData requires a dbPath');
  if (S.active) S.active.readonlyDbUsed = true;
  if (S._roDb && S._roDbPath === dbPath) return S._roDb;
  _closeReadonlyDb(dbPath);
  const { loadSqliteDriver } = require('../../../lib/sqlite-driver');
  const Database = loadSqliteDriver({ source: 'read-pool-worker' });
  const d = new Database(dbPath, { readonly: true, fileMustExist: true });
  d.pragma('busy_timeout = 5000');
  d.pragma(_readOnlyCacheSizePragma());
  d.pragma('query_only = ON');
  S._roDb = d;
  S._roDbPath = dbPath;
  S._roDbOpenedAt = Date.now();
  return S._roDb;
}

function _usesConversationV2(db, sessionId) {
  if (!S._hasTable(db, 'conversation_text_items_v2')) return false;
  if (S.readPoolEnvironment.CTM_CONVERSATION_V2_HISTORY === '0'
      && S._hasTable(db, 'session_message_rows')) return false;
  if (!process.env.NODE_TEST_CONTEXT || S.readPoolEnvironment.CTM_CONVERSATION_V2_HISTORY === '1') return true;
  try {
    return Number(db.prepare(`
      SELECT COUNT(*) AS n
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.session_id=? AND p.visible=1
    `).get(String(sessionId || '')).n || 0) > 0;
  } catch {
    return false;
  }
} // `${canonicalBasePath}::${domain}` -> { flipped, at }

// Thrown when a domain's routing probe fails and there is no memo to fall back on: we cannot
// tell whether the domain's table lives in the base file or its sibling, so answering either
// way would be a guess. Callers turn this into a failed read rather than a wrong "no row".
function _domainRouteUnknownError(domain) {
  const err = new Error(`domain routing unknown for ${domain}`);
  err.code = 'CTM_DOMAIN_ROUTE_UNKNOWN';
  return err;
}
function _domainFlipped(baseHandle, domain, baseDbPath) {
  const memoKey = `${S.path.resolve(String(baseDbPath || ''))}::${domain}`; const cached = S._flipMemo.get(memoKey);
  if (cached && cached.flipped) return true; // sticky: once flipped, stays flipped
  if (cached && (Date.now() - cached.at) < 2000) return cached.flipped;
  let flipped = false;
  try {
    const row = baseHandle.prepare('SELECT value FROM settings WHERE key = ?').get(`domain_routing_flip:${domain}`);
    flipped = !!row && JSON.parse(row.value) === 'flipped';
  } catch (err) {
    // A base file with no `settings` table has never been split: the flag lives in that table,
    // so its absence is a definite "not flipped", not an unknown.
    if (/no such table: (main\.)?settings\b/.test(String(err && err.message))) {
      S._flipMemo.set(memoKey, { flipped: false, at: Date.now() });
      return false;
    }
    // Probe FAILED (e.g. SQLITE_BUSY racing a checkpoint) — this is "unknown", not "not
    // flipped". Caching false here poisons routing for 2s: post-flip domain reads route to
    // the base file, where the table no longer exists ("no such table: ctm_sessions", seen
    // live from buildRecentCatalogVariants). Keep any stale memo and re-probe next call; with
    // no memo at all there is nothing to answer from, so fail loudly instead of guessing.
    if (cached) return cached.flipped;
    throw _domainRouteUnknownError(domain);
  }
  S._flipMemo.set(memoKey, { flipped, at: Date.now() });
  return flipped;
}

// Usage-store schema probing intentionally queries sqlite_master.  A routed
// proxy cannot route that probe because its target table is a bound value, so
// choose the telemetry handle before createUsageStore performs introspection.
function _readonlyTelemetryDb(dbPath) {
  const base = _readonlyDb(dbPath);
  return _domainFlipped(base, 'telemetry', dbPath)
    ? (_readonlyDomainDb(dbPath, 'telemetry') || base)
    : base;
}
function _schemaHandles(base, dbPath) {
  // Authoritative order: flipped domain siblings, then the base file; de-duplicated by identity
  // (pre-flip, or a missing sibling, both collapse back to `base` — the correct answer then).
  const out = [];
  for (const dom of ['core', 'telemetry']) {
    if (!_domainFlipped(base, dom, dbPath)) continue;
    const h = _readonlyDomainDb(dbPath, dom);
    if (h && !out.includes(h)) out.push(h);
  }
  if (!out.includes(base)) out.push(base);
  return out;
}
const _MUTATING_SQL_RE = /^\s*(?:CREATE(?!\s+TEMP)|ALTER|DROP|INSERT|UPDATE|DELETE|REPLACE|VACUUM|REINDEX)\b/i;
function _readonlyHandleError(sql) {
  // Name the statement's first SIX
  // tokens, so the log says which table a refused ensure-on-read targeted (three tokens stopped at
  // `CREATE TABLE IF`, which diagnosed nothing).
  const err = new Error(`readonly handle: refusing to run ${String(sql).trim().split(/\s+/).slice(0, 6).join(' ')}`);
  err.code = 'CTM_READONLY_HANDLE';
  return err;
}
function _readonlyRoutedDb(dbPath) {
  const base = _readonlyDb(dbPath);
  const { domainForTable, isKnownTable, BASE_RESIDENT_TABLES } = require('../../../lib/db-domains');
  const handleFor = (sql) => {
    // PRAGMA table_info(x)/table_xinfo(x) is the other SQL shape callers route a
    // schema-introspection read through (db.js's own _tableColumns does the same
    // `PRAGMA table_info(${tableName})` text) — without this alternation those
    // reads silently fall through to `base` (no FROM/JOIN/INTO/UPDATE keyword to
    // match) and report a flipped core/telemetry table as columnless/missing.
    const re = /\b(?:FROM|JOIN|INTO|UPDATE)\s+["'`[]?([A-Za-z_][A-Za-z0-9_]*)|\bPRAGMA\s+table_x?info\(\s*["'`[]?([A-Za-z_][A-Za-z0-9_]*)/gi;
    let m;
    while ((m = re.exec(String(sql)))) {
      const t = m[1] || m[2];
      if (t.startsWith('sqlite_')) continue;
      if (!isKnownTable(t) || BASE_RESIDENT_TABLES.has(t)) return base; // unknown/base-resident → base
      const dom = domainForTable(t);
      if (dom === 'firehose') return base;
      if (!_domainFlipped(base, dom, dbPath)) return base; // pre-flip: base is still authoritative
      return _readonlyDomainDb(dbPath, dom) || base; // flipped: the sibling file
    }
    return base;
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => SCHEMA_TABLE_RE.test(String(sql))
        ? S._schemaStatement(_schemaHandles(base, dbPath), sql)
        : handleFor(sql).prepare(sql);
      if (prop === 'exec') return (sql) => {
        // A readonly connection can never run DDL/DML. Fail typed, never attempt the write
        // (session-group-store treats this as "table absent here" and skips its ensure step).
        if (_MUTATING_SQL_RE.test(String(sql))) throw _readonlyHandleError(sql);
        return handleFor(sql).exec(sql);
      };
      if (prop === 'pragma') return (p, o) => base.pragma(p, o);
      if (prop === 'close') return () => {}; // pooled handles — never close from here
      // Table-existence probes (_hasTable) query `sqlite_master WHERE name=?` — the
      // target table name is a bound PARAMETER, invisible to handleFor()'s SQL-text
      // scan, so a plain `.prepare()` call always falls through to the base handle.
      // That silently reports a flipped core/telemetry table as "missing" once it's
      // no longer physically in the base file. Expose the same routing handleFor()
      // does, keyed by table name directly, so a caller that already knows the real
      // table name (_hasTable) can route to it explicitly.
      if (prop === '__routeForTable') return (table) => handleFor(`FROM ${table}`);
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

function _parseJsonObject(value) {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function _parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function _sqliteTimestampMs(value) {
  if (!value) return 0;
  const raw = String(value).trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? raw.replace(' ', 'T') + 'Z' : raw;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function _runtimeReadAdapter(db) {
  const runtimeEventsRead = require('../../../lib/runtime-events-read');
  const parseRuntimeEvent = runtimeEventsRead.parseRuntimeEvent;
  return {
    listRuntimeEvents(sessionId, opts = {}) {
      if (!S._hasTable(db, 'ctm_runtime_events')) return [];
      return runtimeEventsRead.listRuntimeEvents(db, sessionId, opts);
    },
    latestRuntimeEventOfTypes(sessionId, eventTypes, { turnId = '' } = {}) {
      if (!S._hasTable(db, 'ctm_runtime_events')) return null;
      const cleanSessionId = String(sessionId || '').trim();
      const cleanTurnId = String(turnId || '').trim();
      let best = null;
      for (const eventType of Array.isArray(eventTypes) ? eventTypes : []) {
        const cleanType = String(eventType || '').trim();
        if (!cleanSessionId || !cleanType) continue;
        const row = cleanTurnId
          ? db.prepare(
              'SELECT * FROM ctm_runtime_events WHERE ctm_session_id = ? AND turn_id = ? AND event_type = ? ORDER BY id DESC LIMIT 1'
            ).get(cleanSessionId, cleanTurnId, cleanType)
          : db.prepare(
              'SELECT * FROM ctm_runtime_events WHERE ctm_session_id = ? AND event_type = ? ORDER BY id DESC LIMIT 1'
            ).get(cleanSessionId, cleanType);
        if (row && (!best || Number(row.id) > Number(best.id))) best = row;
      }
      return best ? parseRuntimeEvent(best) : null;
    },
    getLatestRuntimeRouteSnapshot(sessionId, { turnId = '' } = {}) {
      if (!S._hasTable(db, 'ctm_runtime_route_snapshots')) return null;
      const cleanSessionId = String(sessionId || '').trim();
      const cleanTurnId = String(turnId || '').trim();
      if (!cleanSessionId) return null;
      const row = cleanTurnId
        ? db.prepare(
            'SELECT * FROM ctm_runtime_route_snapshots WHERE ctm_session_id = ? AND turn_id = ? ORDER BY created_at_ms DESC LIMIT 1'
          ).get(cleanSessionId, cleanTurnId)
        : db.prepare(
            'SELECT * FROM ctm_runtime_route_snapshots WHERE ctm_session_id = ? ORDER BY created_at_ms DESC LIMIT 1'
          ).get(cleanSessionId);
      if (!row) return null;
      return {
        ...row,
        metadata: _parseJsonObject(row.metadata_json),
        supports_images: !!row.supports_images,
        supports_tools: !!row.supports_tools,
        supports_mcp: !!row.supports_mcp,
      };
    },
    getAgentSessions(sessionId) {
      if (!S._hasTable(db, 'agent_sessions') || !sessionId) return [];
      return db.prepare(`
        SELECT * FROM agent_sessions
        WHERE ctm_session_id = ?
        ORDER BY COALESCE(NULLIF(modified_at, ''), updated_at, created_at) DESC,
          updated_at DESC,
          created_at DESC
      `).all(sessionId);
    },
    listRuntimeApprovals(sessionId, { status = '', limit = 100 } = {}) {
      if (!S._hasTable(db, 'ctm_runtime_approvals')) return [];
      const cleanSessionId = String(sessionId || '').trim();
      if (!cleanSessionId) return [];
      const cap = Math.max(1, Math.min(Number(limit) || 100, 500));
      const cleanStatus = String(status || '').trim();
      const rows = cleanStatus
        ? db.prepare('SELECT * FROM ctm_runtime_approvals WHERE ctm_session_id = ? AND status = ? ORDER BY requested_at_ms DESC LIMIT ?').all(cleanSessionId, cleanStatus, cap)
        : db.prepare('SELECT * FROM ctm_runtime_approvals WHERE ctm_session_id = ? ORDER BY requested_at_ms DESC LIMIT ?').all(cleanSessionId, cap);
      return rows.map((row) => ({
        approvalId: row.approval_id,
        approval_id: row.approval_id,
        ctmSessionId: row.ctm_session_id,
        ctm_session_id: row.ctm_session_id,
        agentSessionId: row.agent_session_id || '',
        agent_session_id: row.agent_session_id || '',
        turnId: row.turn_id || '',
        turn_id: row.turn_id || '',
        sourceEventId: row.source_event_id || '',
        source_event_id: row.source_event_id || '',
        status: row.status || 'pending',
        ...S.runtimeApprovalV2.parseRow(row),
        prompt: row.prompt || '',
        toolName: row.tool_name || '',
        tool_name: row.tool_name || '',
        decision: row.decision || '',
        decidedBy: row.decided_by || '',
        decided_by: row.decided_by || '',
        requestedAtMs: Number(row.requested_at_ms || 0),
        requested_at_ms: Number(row.requested_at_ms || 0),
        resolvedAtMs: Number(row.resolved_at_ms || 0),
        resolved_at_ms: Number(row.resolved_at_ms || 0),
        metadata: _parseJsonObject(row.metadata_json),
        metadata_json: row.metadata_json || '{}',
        updatedAtMs: Number(row.updated_at_ms || 0),
        updated_at_ms: Number(row.updated_at_ms || 0),
      }));
    },
    listRuntimeTasks(sessionId, { includeCompletedSince = 0, limit = 80 } = {}) {
      if (!S._hasTable(db, 'runtime_tasks')) return [];
      return require('../../../lib/runtime-task-row-query').listRuntimeTasksFromDb(db, sessionId, {
        includeCompletedSince,
        limit,
      });
    },
    loadQueue(sessionId) {
      if (!S._hasTable(db, 'prompt_queues')) return null;
      const cleanSessionId = String(sessionId || '').trim();
      if (!cleanSessionId) return null;
      const row = db.prepare('SELECT * FROM prompt_queues WHERE ctm_session_id = ?').get(cleanSessionId);
      if (!row) return null;
      return {
        sessionId: row.ctm_session_id,
        mode: row.mode,
        status: row.status,
        currentIndex: row.current_index,
        items: _parseJsonArray(row.items),
        idleTimeoutMs: row.idle_timeout_ms,
        createdAt: _sqliteTimestampMs(row.created_at),
        updatedAt: _sqliteTimestampMs(row.updated_at),
      };
    },
  };
}

// ctm_runtime_input_envelopes
// is payload-minimized by design — 10 columns, NO text/attachments/result_reason/metadata
// column. Earlier code fabricated those fields (text:'', attachments:[], etc.), which both
// lied to every consumer AND threw "no such column: text" the moment any caller actually
// referenced row.text in a WHERE clause (see the old _findRuntimeInputEnvelopeProjection).
// Return only the columns that are real, plus an explicit payloadMinimized marker so
// consumers can tell "empty because minimized" apart from "empty because absent".
function _runtimeInputEnvelopeProjection(db, inputId) {
  const cleanInputId = String(inputId || '').trim();
  if (!cleanInputId || !S._hasTable(db, 'ctm_runtime_input_envelopes')) return null;
  const row = db.prepare('SELECT * FROM ctm_runtime_input_envelopes WHERE input_id = ?').get(cleanInputId);
  if (!row) return null;
  return {
    inputId: row.input_id,
    input_id: row.input_id,
    ctmSessionId: row.ctm_session_id,
    ctm_session_id: row.ctm_session_id,
    agentSessionId: row.agent_session_id || '',
    agent_session_id: row.agent_session_id || '',
    mode: row.mode || 'mailbox',
    source: row.source || 'runtime',
    createdAtMs: Number(row.created_at_ms || 0),
    created_at_ms: Number(row.created_at_ms || 0),
    acceptedAtMs: Number(row.accepted_at_ms || 0),
    accepted_at_ms: Number(row.accepted_at_ms || 0),
    deliveredAtMs: Number(row.delivered_at_ms || 0),
    delivered_at_ms: Number(row.delivered_at_ms || 0),
    result: row.result || 'pending',
    updatedAtMs: Number(row.updated_at_ms || 0),
    updated_at_ms: Number(row.updated_at_ms || 0),
    payloadMinimized: true,
  };
}

// id-only lookup. The client-minted id is the SAME string recorded at accept time as the
// input_id suffix (`web:<clientMessageId>` / `memda:<clientMessageId>`) — no text fingerprint
// needed to identify it, and none is available (see the payload-minimization note above).
function _findRuntimeInputEnvelopeProjection(db, payload = {}) {
  const sessionId = String(payload.sessionId || '').trim();
  const clientMessageId = String(payload.clientMessageId || '').trim();
  const result = String(payload.result || 'delivered').trim();
  if (!sessionId || !clientMessageId || !S._hasTable(db, 'ctm_runtime_input_envelopes')) return null;
  const row = db.prepare(`
    SELECT input_id FROM ctm_runtime_input_envelopes
    WHERE ctm_session_id = ? AND result = ? AND input_id IN (?, ?)
    ORDER BY updated_at_ms DESC LIMIT 1
  `).get(sessionId, result, 'web:' + clientMessageId, 'memda:' + clientMessageId);
  return row ? _runtimeInputEnvelopeProjection(db, row.input_id) : null;
}

function _promptSubmissionDiagnosticsProjection(db, payload = {}) {
  const sessionId = String(payload.sessionId || '').trim();
  const messageId = String(payload.messageId || '').trim();
  const messageIds = Array.from(new Set((Array.isArray(payload.messageIds) ? payload.messageIds : [])
    .map(value => String(value || '').trim())
    .filter(Boolean)))
    .slice(0, 200);
  const limit = Math.max(1, Math.min(200, Number(payload.limit) || 50));
  const submissions = S._hasTable(db, 'ctm_remote_submissions')
    ? (messageId ? db.prepare(`
        SELECT * FROM ctm_remote_submissions
        WHERE message_id = ? AND message_type = 'web.submit_prompt'
        LIMIT 1
      `).all(messageId) : messageIds.length ? db.prepare(`
        SELECT * FROM ctm_remote_submissions
        WHERE message_type = 'web.submit_prompt'
          AND message_id IN (${messageIds.map(() => '?').join(', ')})
          AND (? = '' OR session_id = ?)
        ORDER BY updated_at DESC
      `).all(...messageIds, sessionId, sessionId) : db.prepare(`
        SELECT * FROM ctm_remote_submissions
        WHERE message_type = 'web.submit_prompt' AND (? = '' OR session_id = ?)
        ORDER BY updated_at DESC
        LIMIT ?
      `).all(sessionId, sessionId, limit)).map(row => ({
        message_id: row.message_id,
        session_id: row.session_id,
        device_id: row.device_id || '',
        message_type: row.message_type,
        text_hash: row.text_hash || '',
        text_preview: row.text_preview || '',
        status: row.status || '',
        result: _parseJsonObject(row.result_json),
        attempts: Number(row.attempts || 0),
        created_at: Number(row.created_at || 0),
        updated_at: Number(row.updated_at || 0),
        accepted_at: row.accepted_at || null,
        expires_at: row.expires_at || null,
        last_error: row.last_error || '',
      }))
    : [];
  // Diagnostics used to hide the memda lane entirely (LIKE 'web:%'). Surface every
  // namespace and let callers tell them apart via the derived `namespace` field instead.
  const envelopes = sessionId && S._hasTable(db, 'ctm_runtime_input_envelopes')
    ? db.prepare(`
        SELECT input_id FROM ctm_runtime_input_envelopes
        WHERE ctm_session_id = ?
        ORDER BY updated_at_ms DESC
        LIMIT ?
      `).all(sessionId, limit)
        .map(row => _runtimeInputEnvelopeProjection(db, row.input_id))
        .filter(Boolean)
        .map(envelope => ({
          ...envelope,
          namespace: envelope.inputId.startsWith('web:') ? 'web'
            : envelope.inputId.startsWith('memda:') ? 'memda' : 'other',
        }))
    : [];
  return { submissions, envelopes };
}

// modified_at is an ISO string while updated_at/created_at are 'YYYY-MM-DD HH:MM:SS'; a string
// compare ranks 'T' above ' ', so order by parsed epoch. Stable sort keeps the SQL tiebreak.
function _agentRowEpoch(row) {
  const raw = String(row?.modified_at || '') || row?.updated_at || row?.created_at || '';
  const text = String(raw).trim();
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) || text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : 0;
}
function _compareAgentRowsNewestFirst(a, b) {
  return _agentRowEpoch(b) - _agentRowEpoch(a);
}

// The lookup key exactly as requested: a non-empty, already-trimmed string of bounded UTF-8 length.
// Anything else (a non-string, a padded string, an over-long id) is NOT silently normalized into
// proof -- it is invalid input. The legacy fields keep their own `String(x || '').trim()`.
function _exactRequestedIdentity(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return null;
  return Buffer.byteLength(value, 'utf8') > SESSION_EXISTENCE_MAX_ID_BYTES ? null : value;
}

// Exact-key presence on ONE handle: false when no row, true when the returned key IS the looked-up
// key, and the mismatch sentinel when SQLite's comparison admitted a lookalike (a different-case or
// otherwise unequal key). A lookalike is never this id's presence NOR its absence.
function _exactKeyPresent(handle, sql, key) {
  const row = handle.prepare(sql).get(key);
  if (row === undefined || row === null) return false;
  return row.k === key ? true : S.IDENTITY_KEY_MISMATCH;
}

// The ONE physical handle the identity proof reads. `__routeForTable` is NOT an authority receipt:
// its `_domainFlipped` turns a failed/malformed settings read into `false`, and
// `_readonlyDomainDb(...) || base` silently falls back to the base file -- so a durable `'flipped'`
// marker with a missing/unopenable core sibling would be answered from stale base rows and promoted
// to a known absence. This selector instead reads the ACTUAL base anchor's own `settings` row
// directly (no memo, no error->false) and picks exactly ONE file:
//   absent row, or JSON 'pre-flip' (the value lib/domain-split-migration.js rollbackFlip writes)
//       -> the base file;
//   JSON 'flipped' -> the explicit `resolveDomainDbPath('core', …)` sibling.
// A missing/unreadable settings schema, a query/open failure, malformed JSON, or any other PRESENT
// value is UNKNOWN -> null, which the caller renders as unavailable/required_schema_unavailable. No
// environment flag and no failed sibling open may select base after a durable flipped marker.
//
// Read through `_readonlyBaseFileDb(path, null)`: its own explicit-path `{readonly, fileMustExist}`
// opener with a NULL fallback, so an open failure is null and never a routed fallback -- and unlike
// `_readonlyDb` it never switches/closes the running op's `_roDb` handle mid-read. A plain
// fixture/owner handle has no routing proxy and is used exactly as supplied. Role is never inferred
// from a filename or a factory name.
function _sessionExistenceHandle(db, payload) {
  if (!db || typeof db.prepare !== 'function') return null;
  if (typeof db.__routeForTable !== 'function') return db; // plain fixture/owner handle, as supplied
  const basePath = String(payload.baseDbPath || '').trim();
  if (!basePath) return null;
  try {
    const base = _readonlyBaseFileDb(basePath, null);
    if (!base) return null;
    const row = base.prepare('SELECT value FROM settings WHERE key = ?').get('domain_routing_flip:core');
    if (!row) return base;
    const state = JSON.parse(row.value);
    if (state === 'pre-flip') return base;
    if (state !== 'flipped') return null;
    const { resolveDomainDbPath } = require('../../../lib/domain-db-paths');
    return _readonlyBaseFileDb(resolveDomainDbPath('core', basePath, { splitEnabled: true, flipped: true }), null);
  } catch {
    return null;
  }
}

function _sessionExistenceProjection(db, payload = {}) {
  const noPresence = { ctmPresent: null, startupPresent: null, agentPresent: null, aliasPresent: null, providerPresent: null };
  const requestedId = _exactRequestedIdentity(payload.sessionId);
  const rawResumeId = payload.resumeId === undefined || payload.resumeId === null || payload.resumeId === ''
    ? null : payload.resumeId;
  const requestedResumeId = rawResumeId === null ? null : _exactRequestedIdentity(rawResumeId);
  // The two id fields name the identity under test: the EXACT validated text that was looked up
  // (null when that particular input was absent or malformed). Presence stays null unless 'known',
  // so a non-known state carries the identity it could not adjudicate but claims nothing about it.
  const dto = (state, reason) => ({
    version: 1, state, ctmSessionId: requestedId, providerSessionId: requestedResumeId, ...noPresence, reason,
  });
  if (!requestedId || (rawResumeId !== null && !requestedResumeId)) return dto('invalid', 'identity_input_invalid');

  const handle = _sessionExistenceHandle(db, payload);
  if (!handle || typeof handle.prepare !== 'function') {
    return dto('unavailable', 'required_schema_unavailable');
  }
  // Required schema must be PROVEN on THAT handle, by exact name and type 'table'. A probe error or
  // an absent table is 'unavailable' -- never a known absence (this is the one place `_hasTable` is
  // deliberately not reused: its catch->false cannot tell "missing" from "could not read").
  try {
    const probe = handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?");
    for (const table of ['ctm_sessions', 'startup_tasks', 'agent_sessions']) {
      const row = probe.get(table);
      if (!row || row.name !== table) return dto('unavailable', 'required_schema_unavailable');
    }
  } catch {
    return dto('unavailable', 'required_schema_unavailable');
  }
  try {
    const ctmPresent = _exactKeyPresent(handle, 'SELECT id AS k FROM ctm_sessions WHERE id = ? LIMIT 1', requestedId);
    if (ctmPresent === S.IDENTITY_KEY_MISMATCH) return dto('invalid', 'identity_key_mismatch');
    // RAW startup_tasks by CTM id: exited/parked/lifecycle-hidden rows still count as history.
    const startupPresent = _exactKeyPresent(handle, 'SELECT ctm_session_id AS k FROM startup_tasks WHERE ctm_session_id = ? LIMIT 1', requestedId);
    if (startupPresent === S.IDENTITY_KEY_MISMATCH) return dto('invalid', 'identity_key_mismatch');
    const agentPresent = _exactKeyPresent(handle, 'SELECT ctm_session_id AS k FROM agent_sessions WHERE ctm_session_id = ? LIMIT 1', requestedId);
    if (agentPresent === S.IDENTITY_KEY_MISMATCH) return dto('invalid', 'identity_key_mismatch');
    // ALWAYS queried, even when the direct parent row exists: an alias collision under this same
    // text is historical identity, not freshness.
    const aliasPresent = _exactKeyPresent(handle, 'SELECT agent_session_id AS k FROM agent_sessions WHERE agent_session_id = ? LIMIT 1', requestedId);
    if (aliasPresent === S.IDENTITY_KEY_MISMATCH) return dto('invalid', 'identity_key_mismatch');
    let providerPresent = false;
    if (requestedResumeId) {
      providerPresent = _exactKeyPresent(handle, 'SELECT agent_session_id AS k FROM agent_sessions WHERE agent_session_id = ? LIMIT 1', requestedResumeId);
      if (providerPresent === S.IDENTITY_KEY_MISMATCH) return dto('invalid', 'identity_key_mismatch');
    }
    return {
      version: 1, state: 'known', ctmSessionId: requestedId, providerSessionId: requestedResumeId,
      ctmPresent, startupPresent, agentPresent, aliasPresent, providerPresent, reason: null,
    };
  } catch {
    return dto('unavailable', 'identity_read_failed');
  }
}

function _launchMetadataProjection(db, payload = {}) {
  const sessionId = String(payload.sessionId || '').trim();
  const resumeId = String(payload.resumeId || '').trim();
  const empty = { title: null, modelPreference: null, resolved: null, resumeAgent: null, latestCodexAgentSession: null, localTranscriptLedger: null };
  if (!sessionId) return { ...empty, sessionExistence: _sessionExistenceProjection(db, payload) };

  // A routed handle whose domain LOCATION is unknown (the routing probe failed with no memo) throws
  // CTM_DOMAIN_ROUTE_UNKNOWN instead of silently reporting the domain tables absent. The
  // session-existence projection owns the "lack of authoritative routing" answer, so surface it as
  // `unavailable` here rather than rejecting the whole read. Every other error keeps today's
  // handling (it propagates to the caller).
  try {
    let ctm = S._hasTable(db, 'ctm_sessions')
      ? db.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(sessionId) || null
      : null;
    let sessionAlias = null;
    if (!ctm && S._hasTable(db, 'agent_sessions')) {
      sessionAlias = db.prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(sessionId) || null;
      if (sessionAlias?.ctm_session_id && S._hasTable(db, 'ctm_sessions')) {
        ctm = db.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(sessionAlias.ctm_session_id) || null;
      }
    }
    const ctmSessionId = String(ctm?.id || sessionAlias?.ctm_session_id || sessionId);
    const agents = S._hasTable(db, 'agent_sessions')
      ? db.prepare(`
          SELECT * FROM agent_sessions
           WHERE ctm_session_id = ?
           ORDER BY updated_at DESC, created_at DESC
        `).all(ctmSessionId).sort(_compareAgentRowsNewestFirst)
      : [];
    const resumeAgent = resumeId && S._hasTable(db, 'agent_sessions')
      ? db.prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(resumeId) || null
      : null;
    const primaryAgent = resumeAgent || sessionAlias || agents[0] || null;
    const resolved = ctm ? {
      ...ctm,
      agent_session_id: primaryAgent?.agent_session_id || '',
      provider_resume_id: primaryAgent?.provider_resume_id || '',
      jsonl_path: primaryAgent?.jsonl_path || '',
      project_path: primaryAgent?.project_path || ctm.cwd || '',
      agent_sessions: agents,
    } : null;
    const latestCodexAgentSession = agents.find((row) => {
      const provider = String(row?.provider || '').trim().toLowerCase();
      return (!provider || provider === 'codex')
        && (Number(row?.file_size || 0) > 0 || !!String(row?.jsonl_path || '').trim());
    }) || null;
    // The title's PROVENANCE rides with it — the writer derives `user_renamed`
    // from `titleSource`, so a reader that only forwarded the flag lost the source on the way through.
    const title = ctm?.title ? { title: ctm.title, userRenamed: !!ctm.user_renamed, titleSource: ctm.title_source || '' } : null;
    const modelPreference = S._hasTable(db, 'session_model_preferences')
      ? db.prepare('SELECT * FROM session_model_preferences WHERE ctm_session_id = ?').get(ctmSessionId) || null
      : null;
    // Resolved here (real DB handle); flows through launchMetadata to the DB-less
    // launch-plan-worker thread as options.localTranscriptLedger.
    const { getLocalTranscriptLedger } = require('../../../lib/transcript-store');
    // `payload.dbPath` is the flip-aware CORE file (readLaunchMetadata is a core op), which has no transcript_files.
    // The server passes the base path alongside; the ledger is read from that file.
    const baseDbPath = String(payload.baseDbPath || '').trim();
    const ledgerDb = baseDbPath && baseDbPath !== payload.dbPath ? _readonlyBaseFileDb(baseDbPath, db) : db;
    const localTranscriptLedger = getLocalTranscriptLedger(ledgerDb, { jsonlPath: primaryAgent?.jsonl_path || '', resumeId });
    return {
      ctmSessionId,
      ctmCwd: String(ctm?.cwd || ''),
      title,
      modelPreference,
      resolved,
      resumeAgent,
      latestCodexAgentSession,
      localTranscriptLedger,
      sessionExistence: _sessionExistenceProjection(db, payload),
    };
  } catch (err) {
    if (!err || err.code !== 'CTM_DOMAIN_ROUTE_UNKNOWN') throw err;
    return { ...empty, sessionExistence: _sessionExistenceProjection(db, payload) };
  }
}

function _sessionOwnershipProjection(db, sessionId) {
  const cleanId = String(sessionId || '').trim();
  if (!cleanId || !S._hasTable(db, 'ctm_sessions')) return null;
  const selectOwnership = db.prepare(`
    SELECT id, current_owner_instance_id, origin_instance_id,
           execution_host_instance_id, sync_status,
           continued_from_session_id, handoff_target_session_id
      FROM ctm_sessions
     WHERE id = ?
  `);
  let ctm = selectOwnership.get(cleanId) || null;
  if (!ctm && S._hasTable(db, 'agent_sessions')) {
    const alias = db.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(cleanId);
    if (alias?.ctm_session_id) ctm = selectOwnership.get(alias.ctm_session_id) || null;
  }
  if (!ctm) return null;
  return {
    ctmSessionId: ctm.id || cleanId,
    currentOwnerInstanceId: ctm.current_owner_instance_id || '',
    originInstanceId: ctm.origin_instance_id || '',
    executionHostInstanceId: ctm.execution_host_instance_id || '',
    syncStatus: ctm.sync_status || '',
    continuedFromSessionId: ctm.continued_from_session_id || '',
    handoffTargetSessionId: ctm.handoff_target_session_id || '',
  };
}

function _serializeError(err) {
  return {
    message: err && err.message ? err.message : String(err || 'unknown error'),
    code: err && err.code ? err.code : undefined,
    stack: err && err.stack ? String(err.stack) : undefined,
    cleanupError: S.serializeCleanupError(err?.cleanupError),
  };
}

function _serializedResultBytes(result) {
  try {
    const json = JSON.stringify(result);
    return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
  } catch {
    return 0;
  }
}

// The optional `ownerInstanceId` is
// the MAIN thread's own minted instance id (the worker never reads identity itself — its process is
// not the authority) and is stamped on every emitted image url so the hub can name the owner of a
// session that has left its live catalog. Omitted/empty keeps today's machine-blind url.
async function _readSessionImageRefs(sessionImagesDir, sessionId, ownerInstanceId = '') {
  return S.readSessionImageRefsFromDir(sessionImagesDir, sessionId, { ownerInstanceId });
}

// Return a Buffer whose ArrayBuffer is DEDICATED to it, safe to hand to postMessage's transferList.
// Buffer.from(string) pools small (<~4KB) allocations into a shared ArrayBuffer; transferring a
// pooled slice's .buffer would neuter unrelated buffers (silent corruption). Large responses
// (the common case here) are never pooled, so this is a no-op then; only small ones copy out.
function _toTransferBuffer(b) {
  if (b.byteOffset === 0 && b.buffer.byteLength === b.byteLength) return b;
  return Buffer.from(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

// Emit frames WHILE walking the graph,
// encode each frame to a Buffer as soon as its batch is full (Buffers are external memory), and
// refuse the reply the moment the running byte total — INCLUDING the '\n' frame separators —
// crosses the caller's declared bound. No `records` array proportional to the node count and no
// `frames.join` (one flat JS string the size of the reply): a single large contiguous heap
// allocation near the worker's V8 limit is what aborts the whole process (L2/L3/L5). For any value
// whose framed size is <= maxBytes the produced bytes are IDENTICAL to the previous join-based
// framer (same frame boundaries, same JSON_FRAME_MAX_BYTES / JSON_STRING_PART_BYTES semantics).
//
// `maxBytes` is the caller's declared bound, and Infinity (no bound) when the caller passes none.
// Only `_transferJson` — the wire path — fills it in from the pump-published current task
// (S.active), so a direct `_framedJsonBuffer` call is free to MEASURE an over-cap candidate
// without throwing (lib/native-subagent-review-page.js drives its wire-fit drop loop through such
// a probe, runtime-projection-ops.js measureOutputBytes).
function _framedJsonBuffer(value, options = {}) {
  const { losslessStrings = false } = options;
  const maxBytes = options.maxBytes === undefined ? Infinity : options.maxBytes;
  const op = options.op === undefined ? '' : options.op;
  const bound = Number.isFinite(maxBytes) ? Math.max(0, Number(maxBytes)) : Infinity;
  const chunks = [];
  const separator = Buffer.from('\n', 'utf8');
  let total = 0;
  let framesWritten = 0;
  let batch = [];
  let batchBytes = 2;
  const refuse = () => Object.assign(
    new Error(`read-pool output exceeds declared byte bound: ${op}`),
    { code: 'CTM_READ_POOL_OUTPUT_TOO_LARGE', op, limitBytes: bound, bytesAtRefusal: total },
  );
  const flush = () => {
    if (batch.length === 0) return;
    const frame = JSON.stringify(batch);
    const frameBytes = Buffer.byteLength(frame, 'utf8');
    if (frameBytes > S.JSON_FRAME_MAX_BYTES) throw new Error(`JSON frame exceeded ${S.JSON_FRAME_MAX_BYTES} bytes`);
    if (framesWritten > 0) { chunks.push(separator); total += 1; }
    chunks.push(Buffer.from(frame, 'utf8'));
    total += frameBytes;
    framesWritten += 1;
    batch = [];
    batchBytes = 2;
    if (total > bound) throw refuse();
  };
  const emit = (record) => {
    const encoded = JSON.stringify(record);
    const encodedBytes = Buffer.byteLength(encoded, 'utf8');
    if (encodedBytes + 2 > S.JSON_FRAME_MAX_BYTES) throw new Error('JSON transport record exceeds frame budget');
    const separatorBytes = batch.length > 0 ? 1 : 0;
    if (batchBytes + separatorBytes + encodedBytes > S.JSON_FRAME_MAX_BYTES) flush();
    batch.push(record);
    batchBytes += separatorBytes + encodedBytes;
  };
  const emitString = (kind, largeKind, text) => {
    const stringValue = String(text);
    const directRecord = [kind, stringValue];
    if (Buffer.byteLength(JSON.stringify(directRecord), 'utf8') + 2 <= S.JSON_FRAME_MAX_BYTES) {
      emit(directRecord);
      return;
    }
    const bytes = Buffer.from(stringValue, losslessStrings ? 'utf16le' : 'utf8');
    const parts = Math.ceil(bytes.byteLength / S.JSON_STRING_PART_BYTES);
    emit([losslessStrings ? (kind === 'k' ? 'K16' : 'S16') : largeKind, parts]);
    for (let offset = 0; offset < bytes.byteLength; offset += S.JSON_STRING_PART_BYTES) {
      emit(['b', bytes.subarray(offset, offset + S.JSON_STRING_PART_BYTES).toString('base64')]);
    }
  };

  emit(['h', 1]);
  const jobs = [{ type: 'value', value }];
  while (jobs.length > 0) {
    const job = jobs.pop();
    if (job.type === 'key') {
      emitString('k', 'K', job.value);
      continue;
    }
    if (job.type === 'hole') {
      emit(['x']);
      continue;
    }
    const current = job.value;
    if (typeof current === 'string') {
      emitString('v', 'S', current);
    } else if (current === undefined) {
      emit(['u']);
    } else if (typeof current === 'number' && !Number.isFinite(current)) {
      emit(['n', Number.isNaN(current) ? 'nan' : (current > 0 ? 'inf' : '-inf')]);
    } else if (typeof current === 'number' && Object.is(current, -0)) {
      emit(['z']);
    } else if (typeof current === 'bigint') {
      emit(['g', String(current)]);
    } else if (current instanceof Date) {
      emit(['d', current.toISOString()]);
    } else if (Array.isArray(current)) {
      emit(['a', current.length]);
      for (let index = current.length - 1; index >= 0; index--) {
        jobs.push(Object.prototype.hasOwnProperty.call(current, index)
          ? { type: 'value', value: current[index] }
          : { type: 'hole' });
      }
    } else if (current && typeof current === 'object') {
      const keys = Object.keys(current);
      emit(['o', keys.length]);
      for (let index = keys.length - 1; index >= 0; index--) {
        const key = keys[index];
        jobs.push({ type: 'value', value: current[key] });
        jobs.push({ type: 'key', value: key });
      }
    } else {
      emit(['v', current]);
    }
  }

  flush();
  return Buffer.concat(chunks);
}

// `options` carries `{ maxBytes, op }` straight to `_framedJsonBuffer`. 04-run-op.js
// passes `{ maxBytes: task?.maxOutputBytes, op: task?.op }` at every framed call site; the split op
// modules call this one-argument, so `_activeBound` fills the bound from the pump-published current
// task (05-pump.js sets `S.active` around `runOp._runOp`). The non-framed (`parseOnMain: false`)
// path stays as-is — 05-pump.js keeps its post-hoc size check as a backstop.
function _activeBound(options) {
  if (options.maxBytes !== undefined) return options;
  const active = S.active;
  if (!active || !Number.isFinite(active.maxOutputBytes)) return options;
  return { ...options, maxBytes: active.maxOutputBytes, op: options.op === undefined ? (active.op || '') : options.op };
}

function _transferJson(value, parseOnMain = true, options = {}) {
  return {
    __transfer: true,
    buffer: parseOnMain
      ? _framedJsonBuffer(value, _activeBound(options))
      : Buffer.from(JSON.stringify(value), 'utf8'),
    framedJson: parseOnMain,
  };
}

function _transferBuffer(value, metadata = null) {
  return {
    __transfer: true,
    buffer: _toTransferBuffer(Buffer.from(value || '')),
    framedJson: false,
    metadata: metadata && typeof metadata === 'object' ? metadata : null,
  };
}

function _rowCursorSeedResult(payload, scoped = false) {
  const sourceIds = Array.isArray(payload.sourceIds) ? payload.sourceIds : [];
  if (scoped && (sourceIds.length === 0 || sourceIds.length > 16)) {
    const error = new Error('scoped row cursor seed requires 1-16 source ids');
    error.code = 'CTM_ROW_CURSOR_SCOPED_SEED_INVALID';
    throw error;
  }
  const db = _readonlyDb(payload.dbPath);
  const registry = require('../../../lib/row-cursor-registry');
  const snapshots = registry.loadSnapshots(db, {
    // Full scans also read CORE ownership rows; scoped activation never permits that path.
    coreDb: _readonlyDomainDb(payload.dbPath, 'core'),
    sourceIds: sourceIds.length ? sourceIds : undefined,
    allowFullScan: !scoped && sourceIds.length === 0,
    statFiles: true,
    statFile: S.transcriptSource.statTranscriptOrThrowSync,
  });
  return {
    rowCursors: [...snapshots].map(([sourceId, cursor]) => ({ sourceId, ...cursor })),
  };
}
exports._closeReadonlyDb = _closeReadonlyDb;
exports._recycleReadonlyDbIfNeeded = _recycleReadonlyDbIfNeeded;
exports._requestReadonlyRecycle = _requestReadonlyRecycle;
exports._completeReadonlyOp = _completeReadonlyOp;
exports._readonlyDomainDb = _readonlyDomainDb;
exports._readonlyOwnerCoreDb = _readonlyOwnerCoreDb;
exports._readonlyUsageLedgerDb = _readonlyUsageLedgerDb;
exports._readonlyBaseFileDb = _readonlyBaseFileDb;
exports._readonlyDb = _readonlyDb;
exports._usesConversationV2 = _usesConversationV2;
exports._domainFlipped = _domainFlipped;
exports._readonlyTelemetryDb = _readonlyTelemetryDb;
exports._schemaHandles = _schemaHandles;
exports._readonlyRoutedDb = _readonlyRoutedDb;
exports._parseJsonObject = _parseJsonObject;
exports._parseJsonArray = _parseJsonArray;
exports._sqliteTimestampMs = _sqliteTimestampMs;
exports._runtimeReadAdapter = _runtimeReadAdapter;
exports._runtimeInputEnvelopeProjection = _runtimeInputEnvelopeProjection;
exports._findRuntimeInputEnvelopeProjection = _findRuntimeInputEnvelopeProjection;
exports._promptSubmissionDiagnosticsProjection = _promptSubmissionDiagnosticsProjection;
exports._agentRowEpoch = _agentRowEpoch;
exports._compareAgentRowsNewestFirst = _compareAgentRowsNewestFirst;
exports._exactRequestedIdentity = _exactRequestedIdentity;
exports._exactKeyPresent = _exactKeyPresent;
exports._sessionExistenceHandle = _sessionExistenceHandle;
exports._sessionExistenceProjection = _sessionExistenceProjection;
exports._launchMetadataProjection = _launchMetadataProjection;
exports._sessionOwnershipProjection = _sessionOwnershipProjection;
exports._serializeError = _serializeError;
exports._serializedResultBytes = _serializedResultBytes;
exports._readSessionImageRefs = _readSessionImageRefs;
exports._toTransferBuffer = _toTransferBuffer;
exports._framedJsonBuffer = _framedJsonBuffer;
exports._transferJson = _transferJson;
exports._transferBuffer = _transferBuffer;
exports._rowCursorSeedResult = _rowCursorSeedResult;
