'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { estimateTokens } = require('../context/token-counter');
// The durable conversational kinds + the summary ordering/lineage rules (brain/ is the
// ordinary downward direction for memory/*).
const { DURABLE_CONVERSATIONAL_KINDS, mergeSessionSummaries, projectMemorySummaries } = require('../brain/current-state-memory');
const { createProvenSessionAliases, parseSessionAliases } = require('../brain/session-summary-aliases');
const { hasModelFacingContent, omissionNotice, isHistoricalSummary } = require('./context-message-presentation');
const {
  DEFAULT_SESSION_PAGE_BYTES,
  HARD_SESSION_PAGE_BYTES,
  SESSION_PROJECTION_GENERATION,
  normalizeByteLimit,
  readSessionEnvelopePage,
} = require('./session-context-page');

const DEFAULT_SEARCH_LIMIT = 10;
// CTM's base database file name. Memda code that must read it opens it through openCtmDb below
// (tests/db-access-boundaries.test.js): this module is the one place that opens it directly.
const CTM_DB_FILENAME = 'task-manager.db';
// An offline CLI that reads the CTM database file read-only opts in to the direct read explicitly: the
// CTM_PROCESS_ROLE refusal guards code running INSIDE CTM, and an agent shell's env inherits that role.
function offlineCliReadEnv(env = process.env) {
  return { ...env, CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB: '1' };
}
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_CONTEXT_LIMIT = 200;
const MAX_CONTEXT_LIMIT = 5000;
const DEFAULT_TOKEN_BUDGET = 12000;
const CTM_SESSION_TABLES = [
  'conversation_text_items_v2',
  'conversation_item_placement_v2',
  'conversation_text_fts_v2',
];
const { createReplicaOriginLookup: replicaLookup } = require('./replica-origin'); // replica_origin
// The ONE truthiness parser; a raw `process.env.MEMDA_*` read is refused by tools/flag-lint.js.
const envFlags = require('../lib/env-flags');
let Database = null;

function requireBetterSqlite3() {
  try {
    return require('better-sqlite3');
  } catch (err) {
    if (err?.code !== 'MODULE_NOT_FOUND' || !String(err.message || '').includes('better-sqlite3')) {
      throw err;
    }
    // CTM imports this module directly for session-memory APIs. In that mode
    // only CTM's dependencies may be installed.
    try { return require(path.join(__dirname, '..', '..', 'ctm', 'node_modules', 'better-sqlite3')); } finally { /* expected: no catch, so a missing fallback still throws MODULE_NOT_FOUND as before */ } // export: optional (tools layout only: CTM-only installs; memda-oss hoists workspace deps)
  }
}

function loadBetterSqlite3() {
  if (!Database) Database = requireBetterSqlite3();
  return Database;
}

function assertDirectReadAllowed(options = {}) {
  const env = options.env || process.env;
  if (!env.CTM_PROCESS_ROLE || env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB === '1') return;
  const err = new Error(
    'CTM session context direct SQLite read is disabled inside CTM_PROCESS_ROLE; pass the CTM-owned db handle instead.'
  );
  err.code = 'CTM_DIRECT_DB_READ_BLOCKED';
  throw err;
}

function resolveCtmDbPath(env = process.env) {
  if (env.CTM_DB_PATH) return env.CTM_DB_PATH;
  if (env.CTM_DATA_DIR) return path.join(env.CTM_DATA_DIR, 'task-manager.db');
  if (env.MEMDA_DEV_DIR) return path.join(env.MEMDA_DEV_DIR, 'task-manager.db');
  return path.join(env.HOME || os.homedir(), '.memda', 'data', 'task-manager.db');
}

function resolveCtmDbCandidatePaths(env = process.env) {
  const candidates = [];
  const push = (dbPath, source) => {
    if (!dbPath) return;
    const resolved = path.resolve(dbPath);
    if (candidates.some((candidate) => candidate.dbPath === resolved)) return;
    candidates.push({ dbPath: resolved, source });
  };

  push(env.CTM_DB_PATH, 'configured-ctm-db');
  if (env.CTM_DATA_DIR) push(path.join(env.CTM_DATA_DIR, 'task-manager.db'), 'ctm-data-dir');
  if (env.MEMDA_DEV_DIR) push(path.join(env.MEMDA_DEV_DIR, 'task-manager.db'), 'memda-dev-db');
  push(path.join(env.HOME || os.homedir(), '.memda', 'data', 'task-manager.db'), 'memda-cache');
  if (!candidates.length) push(resolveCtmDbPath(env), 'ctm-db');
  return candidates;
}

function openCtmDb({ dbPath, readonly = true, busyTimeoutMs = 2500, env = process.env } = {}) {
  assertDirectReadAllowed({ env });
  const resolved = path.resolve(dbPath || resolveCtmDbPath(env));
  if (!fs.existsSync(resolved)) {
    return { db: null, dbPath: resolved, close: () => {}, unavailable: true };
  }
  const SqliteDatabase = loadBetterSqlite3();
  const db = new SqliteDatabase(resolved, { readonly, fileMustExist: true });
  const timeout = Number.isFinite(Number(busyTimeoutMs)) ? Math.max(0, Math.trunc(Number(busyTimeoutMs))) : 2500;
  db.pragma(`busy_timeout = ${timeout}`);
  if (readonly) {
    db.pragma('query_only = ON');
  }
  return { db, dbPath: resolved, readonly: Boolean(readonly), close: () => db.close(), unavailable: false };
}

function withCtmDb(options, fn) {
  if (options?.db) {
    return fn(options.db, { dbPath: options.dbPath || '', close: () => {}, owned: false });
  }

  const attempts = [];
  const candidates = options?.dbPath
    ? [{ dbPath: path.resolve(options.dbPath), source: 'explicit-db-path' }]
    : resolveCtmDbCandidatePaths(options?.env || process.env);

  let lastFailure = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    let handle;
    try {
      handle = openCtmDb({ ...options, dbPath: candidate.dbPath });
    } catch (err) {
      const classified = classifySqliteFailure(err, 'ctm_db_open_failed');
      const failure = {
        db_path: candidate.dbPath,
        active_source: candidate.source,
        ok: false,
        reason: classified.reason,
        error: err?.message || String(err),
      };
      attempts.push(failure);
      lastFailure = failure;
      continue;
    }

    if (!handle.db) {
      const failure = {
        db_path: handle.dbPath,
        active_source: candidate.source,
        ok: false,
        unavailable: true,
        reason: 'ctm_db_not_found',
      };
      attempts.push(failure);
      lastFailure = failure;
      continue;
    }

    try {
      const result = fn(handle.db, {
        dbPath: handle.dbPath,
        activeSource: candidate.source,
        close: handle.close,
        owned: true,
      });
      const annotated = annotateDbResult(result, {
        dbPath: handle.dbPath,
        activeSource: candidate.source,
        attempts,
        fallbackUsed: i > 0,
      });
      attempts.push(attemptFromResult(annotated));
      if (!isDbSourceFailure(annotated) || options?.fallback === false) {
        return annotated;
      }
      lastFailure = annotated;
    } finally {
      handle.close();
    }
  }

  return {
    ok: false,
    source: 'ctm-db',
    unavailable: true,
    db_path: lastFailure?.db_path || candidates[0]?.dbPath || '',
    active_source: lastFailure?.active_source || candidates[0]?.source || 'ctm-db',
    fallback_used: attempts.length > 1,
    attempts,
    reason: lastFailure?.reason || 'ctm_db_not_found',
    error: lastFailure?.error || '',
  };
}

function annotateDbResult(result, { dbPath, activeSource, attempts, fallbackUsed }) {
  if (!result || typeof result !== 'object') return result;
  return {
    ...result,
    db_path: result.db_path || dbPath,
    active_source: result.active_source || activeSource,
    fallback_used: Boolean(result.fallback_used || fallbackUsed || attempts.length > 0),
    attempts: attempts.length ? [...attempts] : result.attempts,
  };
}

function attemptFromResult(result) {
  return {
    db_path: result?.db_path || '',
    active_source: result?.active_source || '',
    ok: Boolean(result?.ok),
    reason: result?.reason || '',
    error: result?.error || '',
    tables: result?.tables || result?.cached_tables || [],
    missing_tables: result?.missing_tables || [],
  };
}

function isDbSourceFailure(result) {
  if (!result || result.ok !== false) return false;
  return [
    'ctm_db_not_found',
    'ctm_db_open_failed',
    'ctm_db_locked',
    'ctm_db_schema_read_failed',
    'ctm_session_tables_missing',
  ].includes(result.reason);
}

function classifySqliteFailure(err, fallbackReason) {
  const code = String(err?.code || '');
  const message = String(err?.message || err || '');
  if (code === 'CTM_DIRECT_DB_READ_BLOCKED') {
    return { reason: 'ctm_db_direct_read_blocked' };
  }
  if (/SQLITE_(BUSY|LOCKED)/.test(code) || /database is locked|database table is locked|busy/i.test(message)) {
    return { reason: 'ctm_db_locked' };
  }
  return { reason: fallbackReason };
}

function hasOpenableCtmDb(env = process.env) {
  return resolveCtmDbCandidatePaths(env).some((candidate) => fs.existsSync(candidate.dbPath));
}

// FTS5 has no O(1) row count: COUNT(*) over the virtual table decodes the entire inverted index.
// On a large CTM DB that measured seconds — the exact size of the main-loop freeze it
// caused. So never count an fts5 table directly; count something cheap with the same cardinality:
//
//   - EXTERNAL-CONTENT fts5 (content='base'): the index mirrors `base`, so its logical row count
//     IS base's. Read the content table out of the fts5 declaration rather than hard-coding one
//     table name, so this holds for any fts5 index we add later.
//   - CONTENTLESS fts5: there is no base table, but fts5 keeps a `%_docsize` shadow table with one
//     row per indexed document — an ordinary rowid scan.
function ftsContentTable(db, table) {
  try {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    const ddl = String((row && row.sql) || '');
    if (!/USING\s+fts5/i.test(ddl)) return '';
    const match = ddl.match(/content\s*=\s*'([^']+)'/i);
    return (match && match[1]) || '';
  } catch {
    return '';
  }
}

function rowCountSourceTable(db, table) {
  const content = ftsContentTable(db, table);
  if (content && hasTable(db, content)) return content;
  const docsize = `${table}_docsize`;
  return hasTable(db, docsize) ? docsize : table;
}

function tableRowCount(db, table) {
  if (!hasTable(db, table)) return null;
  try {
    return db.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdent(rowCountSourceTable(db, table))}`).get().count;
  } catch {
    return null;
  }
}

function searchCtmSessions({ query, limit = DEFAULT_SEARCH_LIMIT, caller_session_id, db, dbPath, env } = {}) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) return { ok: false, source: 'ctm-db', results: [], artifacts: [], reason: 'query_required' };
  const requestedLimit = clampLimit(limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
  const callerSessionId = String(caller_session_id || '').trim();

  return withCtmDb({ db, dbPath, env }, (conn, handle) => {
    // The artifact leg is independent of the message-text leg: a query that matches no message can
    // still name the document the session touched. A missing ledger reads as no rows. ONE flag gates
    // BOTH legs, so `MEMDA_SEARCH_SESSION_ARTIFACTS=0` never hands the caller its own artifact ledger.
    // A caller with no session id has no own-leg key at all; a caller that has one gets the key even
    // when the flag is off, so the envelope's SHAPE never depends on the flag's value.
    const artifactsEnabled = sessionArtifactSearchEnabled();
    const artifacts = artifactsEnabled
      ? searchSessionArtifacts(conn, { query: cleanQuery, limit: requestedLimit })
      : [];
    const ownArtifacts = artifactsEnabled && callerSessionId
      ? listSessionArtifactsForSession(conn, { sessionId: callerSessionId, limit: 15 })
      : [];
    const ownLeg = callerSessionId ? { own_session_artifacts: ownArtifacts } : {};

    // The caller's OWN session is searched first (`own_session_results`) and its newest
    // `user_prompt` (the self-echo) is dropped from the pool leg too. Flag-gated (default ON); a
    // caller with no session id — or one that resolves to no stored conversation — gets no key.
    const ownSession = ownSessionSearchEnabled() && callerSessionId
      ? ownSessionLeg(conn, { query: cleanQuery, callerSessionId })
      : null;
    const ownSessionLegKey = ownSession
      ? { own_session_results: ownSession.own_session_results }
      : {};
    const excludeItemIds = ownSession ? ownSession.exclude_item_ids : [];

    const tableStatus = inspectSessionTables(conn);
    if (!tableStatus.ok) {
      return {
        ok: false,
        source: 'ctm-db',
        db_path: handle.dbPath,
        artifacts,
        ...ownLeg,
        ...ownSessionLegKey,
        results: [],
        ...tableStatus,
      };
    }

    const rawResults = [];
    rawResults.push(...searchSessionMessagesFts(conn, cleanQuery, requestedLimit * 4, { excludeItemIds }));

    const results = dedupeItems(rawResults, {
      limit: requestedLimit,
      contentFields: ['snippet', 'content'],
      keyPrefix: (item) => `${item.session_id || ''}:${item.role || ''}`,
    });

    return {
      ok: true,
      source: 'ctm-db',
      db_path: handle.dbPath,
      active_source: handle.activeSource || 'ctm-db',
      query: cleanQuery,
      artifacts,
      ...ownLeg,
      ...ownSessionLegKey,
      count: results.length,
      results,
    };
  });
}

function getCtmSessionContext({
  session_id,
  source_id,
  session_ids,
  ids,
  limit = DEFAULT_CONTEXT_LIMIT,
  cursor = null,
  direction = 'older',
  turn_limit,
  byte_limit = DEFAULT_SESSION_PAGE_BYTES,
  deadline_ms,
  include_raw = false,
  payload_byte_limit,
  cursor_secret,
  dedupe = true,
  format = 'messages',
  db,
  dbPath,
  env,
} = {}) {
  const identifiers = normalizeIdentifiers(session_ids || ids || session_id || source_id);
  if (identifiers.length === 0) {
    return { ok: false, source: 'ctm-db', reason: 'session_id_required', sessions: [], messages: [] };
  }
  if (include_raw && (!Number.isFinite(Number(payload_byte_limit)) || Number(payload_byte_limit) <= 0)) {
    return {
      ok: false,
      source: 'ctm-db',
      reason: 'payload_byte_limit_required',
      sessions: [],
      messages: [],
    };
  }

  return withCtmDb({ db, dbPath, env }, (conn, handle) => {
    const tableStatus = inspectSessionTables(conn);
    if (!tableStatus.ok) {
      return {
        ok: false,
        source: 'ctm-db',
        db_path: handle.dbPath,
        sessions: [],
        messages: [],
        ...tableStatus,
      };
    }

    const bundles = identifiers.map((id) => resolveSessionBundle(conn, id)).filter(Boolean);
    const replicaOriginOf = replicaLookup(conn, hasTable); // One cursor read per call
    const seenBundles = new Set();
    const uniqueBundles = bundles.filter((bundle) => {
      const key = bundle.ctm_session_id || bundle.requested_id;
      if (seenBundles.has(key)) return false;
      seenBundles.add(key);
      return true;
    });

    const responseByteLimit = normalizeByteLimit(byte_limit);
    const responseReserve = Math.min(16 * 1024, Math.floor(responseByteLimit / 4));
    const perSessionByteLimit = Math.max(
      1024,
      Math.floor((responseByteLimit - responseReserve) / (Math.max(1, uniqueBundles.length) * 2)),
    );
    const sessions = [];
    const allMessages = [];
    const ranges = {};
    const nextCursors = {};
    const coverageProofs = {};
    const truncatedReasons = {};
    const generations = {};
    let servedFromRows = false;
    for (const bundle of uniqueBundles) {
      const conversationId = selectBoundedConversationId(conn, bundle);
      const conversations = getConversationRows(conn, bundle);
      if (!conversationId) {
        sessions.push(formatSessionSummary(bundle, conversations, [], replicaOriginOf));
        continue;
      }
      const pageCursor = cursorForConversation(cursor, conversationId, bundle, uniqueBundles.length);
      const page = readSessionEnvelopePage(conn, {
        session_id: conversationId,
        direction,
        turn_limit: turn_limit ?? limit,
        byte_limit: perSessionByteLimit,
        deadline_ms,
        cursor: pageCursor,
        cursor_secret,
        env,
      });
      if (!page.ok) {
        return {
          ...page,
          db_path: handle.dbPath,
          active_source: handle.activeSource || 'ctm-db',
          requested_ids: identifiers,
          sessions,
          messages: [],
        };
      }
      servedFromRows = servedFromRows || page.messages.length > 0;
      const row = conversations.find((entry) => entry._conversation_id === conversationId)
        || conversations[0] || {};
      const sessionMessages = page.messages.map((message, index) => normalizeEnvelopeMessage(message, {
        row, bundle, conversationId, index,
      }));
      const selectedMessages = dedupe ? dedupeMessages(sessionMessages) : sessionMessages;
      sessions.push(formatSessionSummary(bundle, conversations, selectedMessages, replicaOriginOf));
      allMessages.push(...selectedMessages);
      ranges[bundle.ctm_session_id] = page.range;
      generations[bundle.ctm_session_id] = page.generation;
      coverageProofs[bundle.ctm_session_id] = page.coverage_proof;
      if (page.truncated_reason) truncatedReasons[bundle.ctm_session_id] = page.truncated_reason;
      if (page.next_cursor) nextCursors[bundle.ctm_session_id] = page.next_cursor;
    }

    const orderedMessages = orderMessages(allMessages);
    const hasMore = Object.keys(nextCursors).length > 0;
    const nextCursor = uniqueBundles.length === 1
      ? (nextCursors[uniqueBundles[0].ctm_session_id] || null)
      : null;
    const result = {
      ok: true,
      source: 'ctm-db',
      db_path: handle.dbPath,
      active_source: handle.activeSource || 'ctm-db',
      requested_ids: identifiers,
      session_id: uniqueBundles.length === 1 ? uniqueBundles[0].ctm_session_id : null,
      sessions,
      generation: uniqueBundles.length === 1
        ? (generations[uniqueBundles[0].ctm_session_id] || SESSION_PROJECTION_GENERATION)
        : null,
      generations,
      count: orderedMessages.length,
      total_count: hasMore ? null : orderedMessages.length,
      cursor: cursor || null,
      next_cursor: nextCursor,
      next_cursors: nextCursors,
      has_more: hasMore,
      range: uniqueBundles.length === 1 ? ranges[uniqueBundles[0].ctm_session_id] : null,
      ranges,
      coverage_proof: uniqueBundles.length === 1
        ? coverageProofs[uniqueBundles[0].ctm_session_id]
        : null,
      coverage_proofs: coverageProofs,
      truncated_reason: uniqueBundles.length === 1
        ? (truncatedReasons[uniqueBundles[0].ctm_session_id] || null)
        : null,
      truncated_reasons: truncatedReasons,
      messages: orderedMessages,
      encoded_bytes: 0,
      transfer: {
        full_context_supported: false,
        unbounded_reads_deprecated: true,
        served_from: servedFromRows ? 'conversation_text_items_v2' : 'conversation_text_items_v2_missing',
        jsonl_fallback_used: false,
        deduped: Boolean(dedupe),
        projection: 'envelope',
        byte_limit: responseByteLimit,
        hard_byte_limit: HARD_SESSION_PAGE_BYTES,
        raw_payloads_persisted: false,
        include_raw_requested: Boolean(include_raw),
        ...(include_raw ? { payload_byte_limit: Math.min(
          Math.max(1, Math.trunc(Number(payload_byte_limit))),
          HARD_SESSION_PAGE_BYTES,
        ) } : {}),
      },
    };

    if (format === 'markdown' || format === 'compact') {
      result.text = renderContextMarkdown(result, { compact: format === 'compact' });
    }
    stabilizeEncodedBytes(result);
    if (result.encoded_bytes > responseByteLimit) {
      const failure = {
        ok: false,
        source: 'ctm-db',
        db_path: handle.dbPath,
        active_source: handle.activeSource || 'ctm-db',
        reason: 'response_byte_budget_exceeded',
        retryable: true,
        byte_limit: responseByteLimit,
        encoded_bytes: result.encoded_bytes,
        sessions: [],
        messages: [],
      };
      stabilizeEncodedBytes(failure);
      return failure;
    }
    return result;
  });
}

function selectBoundedConversationId(db, bundle) {
  const candidates = [
    bundle?.ctm_session_id,
    ...(bundle?.conversation_ids || []),
    ...(bundle?.agent_session_ids || []),
  ];
  for (const candidate of candidates) {
    const clean = String(candidate || '').trim();
    if (clean && hasConversation(db, clean)) return clean;
  }
  return '';
}

function cursorForConversation(cursor, conversationId, bundle, bundleCount) {
  if (!cursor || cursor === 0 || cursor === '0' || cursor === 'full' || cursor === 'all') return null;
  if (typeof cursor === 'string') return bundleCount === 1 ? cursor : null;
  if (cursor && typeof cursor === 'object' && !Array.isArray(cursor)) {
    return cursor[conversationId] || cursor[bundle?.ctm_session_id] || null;
  }
  return null;
}

function normalizeEnvelopeMessage(message, { row, bundle, conversationId, index }) {
  const content = typeof message.content === 'string' ? message.content : '';
  return {
    ...message,
    source: 'ctm-db',
    source_table: 'conversation_text_items_v2',
    session_id: bundle.ctm_session_id,
    ctm_session_id: bundle.ctm_session_id,
    agent_session_id: conversationId !== bundle.ctm_session_id ? conversationId : '',
    conversation_id: conversationId,
    message_index: Number.isInteger(message.message_index) ? message.message_index : index,
    content_hash: contentFingerprint(`${message.role || 'unknown'}\n${content || message.stable_key || ''}`),
    metadata: compactObject({
      ...(message.metadata || {}),
      provider: bundle.provider || row?.model_provider || message.metadata?.provider || '',
      model: row?.model_id || message.metadata?.model || '',
      title: bundle.title || row?.title || '',
      cwd: bundle.cwd || row?.project_path || '',
      branch: row?.git_branch || '',
    }),
  };
}

function stabilizeEncodedBytes(value) {
  let measured = 0;
  let previous = -1;
  while (measured !== previous) {
    previous = measured;
    value.encoded_bytes = measured;
    measured = Buffer.byteLength(JSON.stringify(value), 'utf8');
  }
  value.encoded_bytes = measured;
  return measured;
}

function buildContextPack({
  task,
  query,
  session_ids,
  ids,
  limit = 5,
  token_budget = DEFAULT_TOKEN_BUDGET,
  include_raw = false,
  payload_byte_limit,
  mode = 'auto',
  db,
  dbPath,
  env,
  memory_summaries = [],
} = {}) {
  if (include_raw && (!Number.isFinite(Number(payload_byte_limit)) || Number(payload_byte_limit) <= 0)) {
    return {
      ok: false,
      source: 'ctm-db',
      reason: 'payload_byte_limit_required',
      sessions: [],
      summaries: [],
      messages: [],
      text: '',
    };
  }
  const identifiers = normalizeIdentifiers(session_ids || ids);
  const effectiveQuery = String(query || task || '').trim();
  const maxSessions = clampLimit(limit, 5, MAX_SEARCH_LIMIT);
  const tokenBudget = normalizeTokenBudget(token_budget);

  return withCtmDb({ db, dbPath, env }, (conn, handle) => {
    const selectedIds = [];
    const search = effectiveQuery
      ? searchCtmSessions({ query: effectiveQuery, limit: maxSessions, db: conn, dbPath: handle.dbPath })
      : { ok: true, results: [] };

    for (const id of identifiers) selectedIds.push(id);
    for (const item of search.results || []) {
      if (item.session_id) selectedIds.push(item.session_id);
      if (item.agent_session_id) selectedIds.push(item.agent_session_id);
    }

    const uniqueIds = [...new Set(selectedIds)].slice(0, maxSessions);
    const context = getCtmSessionContext({
      session_ids: uniqueIds,
      limit: mode === 'full' ? 0 : 1000,
      include_raw,
      payload_byte_limit,
      dedupe: true,
      db: conn,
      dbPath: handle.dbPath,
    });
    if (!context.ok) return context;

    const aliases = new Set(uniqueIds);
    for (const session of context.sessions || []) {
      if (session.session_id) aliases.add(session.session_id);
      for (const id of session.agent_session_ids || []) aliases.add(id);
      for (const id of session.conversation_ids || []) aliases.add(id);
    }
    const analyses = readSessionAnalyses(conn, [...aliases]);
    const memorySummaries = (Array.isArray(memory_summaries) ? memory_summaries : [])
      .filter((item) => {
        const sessionId = String(item?.session_id || item?.sessionId || '');
        return sessionId && aliases.has(sessionId) && !item.archived_at && !item.superseded_by;
      })
      .filter((item) => item.content);
    // The proved map comes from the UNTRIMMED bundles, so a small budget cannot discard identity.
    const sessionAliases = createProvenSessionAliases(context.sessions || []);
    context.summaries = mergeSessionSummaries(analyses, projectMemorySummaries(memorySummaries), { sessionAliases: parseSessionAliases(sessionAliases) });

    const pack = trimContextToBudget(context, tokenBudget, { compact: mode !== 'full' });
    return {
      ok: true,
      source: 'ctm-db',
      db_path: handle.dbPath,
      active_source: handle.activeSource || 'ctm-db',
      task: task || '',
      query: effectiveQuery,
      mode,
      search_results: search.results || [],
      selected_session_ids: uniqueIds,
      selected_session_aliases: [...aliases],
      session_aliases: sessionAliases,
      sessions: pack.sessions,
      summaries: pack.summaries,
      messages: pack.messages,
      text: pack.text,
      transfer: {
        full_context_supported: false,
        unbounded_reads_deprecated: true,
        served_from: 'conversation_text_items_v2',
        jsonl_fallback_used: false,
        deduped: true,
        token_budget: tokenBudget,
        truncated: pack.truncated,
      },
    };
  });
}

function addMemorySummariesToContextPack(pack, memorySummaries, options = {}) {
  if (!pack?.ok) return pack;
  const aliases = new Set((pack.selected_session_aliases || pack.selected_session_ids || [])
    .map((id) => String(id || '')).filter(Boolean));
  const summaries = (Array.isArray(memorySummaries) ? memorySummaries : [])
    .filter((item) => {
      const sessionId = String(item?.session_id || item?.sessionId || '');
      return sessionId && aliases.has(sessionId) && !item.archived_at && !item.superseded_by;
    })
    .filter((item) => item.content);
  const projected = projectMemorySummaries(summaries);
  if (!projected.length) return pack;
  const tokenBudget = normalizeTokenBudget(options.token_budget ?? pack.transfer?.token_budget);
  const mode = options.mode || pack.mode || 'auto';
  // The SAME map, read back from the pack field — this runs after the pack crossed CTM HTTP -> MCP as JSON.
  const trimmed = trimContextToBudget({
    ...pack,
    summaries: mergeSessionSummaries(pack.summaries || [], projected, { sessionAliases: parseSessionAliases(pack.session_aliases) }),
  }, tokenBudget, { compact: mode !== 'full' });
  return {
    ...pack,
    sessions: trimmed.sessions,
    summaries: trimmed.summaries,
    messages: trimmed.messages,
    text: trimmed.text,
    transfer: {
      ...(pack.transfer || {}),
      truncated: trimmed.truncated,
    },
  };
}

function readSessionAnalyses(db, sessionIds) {
  if (!hasTable(db, 'session_analyses')) return [];
  const ids = [...new Set((sessionIds || []).map(String).filter(Boolean))];
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(', ');
  try {
    return db.prepare(`
      SELECT ctm_session_id, title, summary, pattern, analyzed_at
        FROM session_analyses
       WHERE ctm_session_id IN (${placeholders})
       ORDER BY analyzed_at ASC, ctm_session_id ASC
    `).all(...ids).map((row) => ({
      summary_type: 'session_analysis',
      session_id: row.ctm_session_id,
      timestamp: row.analyzed_at || '',
      title: row.title || '',
      content: [row.summary, row.pattern].filter(Boolean).join(' — '),
    })).filter((item) => item.content);
  } catch {
    return [];
  }
}

function hasAnySessionTable(db) {
  return inspectSessionTables(db).ok;
}

// `withCounts` is opt-in because the row counts are the expensive part (see tableRowCount) and
// almost nobody wants them: searchCtmSessions / getCtmSessionContext / hasAnySessionTable call
// this only for the `ok` gate, and `ok` is false exactly when no table exists — in which case
// table_counts is empty anyway. They were paying a full-table + full-FTS scan per call and
// discarding it. Only the health/backfill diagnostics, which actually report the numbers, opt in.
function inspectSessionTables(db, { withCounts = false } = {}) {
  try {
    const placeholders = CTM_SESSION_TABLES.map(() => '?').join(', ');
    const rows = db.prepare(
      `SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name IN (${placeholders})`
    ).all(...CTM_SESSION_TABLES);
    const tables = rows.map((row) => row.name).filter(Boolean).sort();
    const missingTables = CTM_SESSION_TABLES.filter((table) => !tables.includes(table));
    const tableCounts = withCounts
      ? Object.fromEntries(
        CTM_SESSION_TABLES
          .filter((table) => tables.includes(table))
          .map((table) => [table, tableRowCount(db, table)])
      )
      : {};
    if (tables.length === 0) {
      return {
        ok: false,
        reason: 'ctm_session_tables_missing',
        tables,
        missing_tables: missingTables,
        table_counts: tableCounts,
      };
    }
    return { ok: true, reason: '', tables, missing_tables: missingTables, table_counts: tableCounts };
  } catch (err) {
    const classified = classifySqliteFailure(err, 'ctm_db_schema_read_failed');
    return {
      ok: false,
      reason: classified.reason,
      error: err?.message || String(err),
      tables: [],
      missing_tables: [...CTM_SESSION_TABLES],
    };
  }
}

function getCtmDbHealth(options = {}) {
  return withCtmDb(options, (conn, handle) => {
    const tableStatus = inspectSessionTables(conn, { withCounts: true });
    return {
      ok: tableStatus.ok,
      source: 'ctm-db',
      unavailable: false,
      db_path: handle.dbPath,
      ...tableStatus,
    };
  });
}

function resolveCtmTranscriptFiles({
  source = 'all',
  sinceDays = 14,
  limit = 500,
  db,
  dbPath,
  env,
} = {}) {
  const requestedLimit = clampLimit(limit, 500, 5000);
  return withCtmDb({ db, dbPath, env }, (conn) => {
    const files = [];
    for (const table of ['transcript_files', 'agent_sessions']) {
      if (!hasTable(conn, table)) continue;
      const rows = rowsFromTranscriptTable(conn, table, { source, sinceDays, limit: requestedLimit });
      for (const row of rows) {
        if (!row.jsonl_path) continue;
        const transcriptSource = row.provider || detectTranscriptSource(row.jsonl_path);
        if (source && source !== 'all' && transcriptSource !== source) continue;
        files.push({
          file: row.jsonl_path,
          origin: `ctm:${table}`,
          source: transcriptSource,
          sessionId: row.agent_session_id || null,
          ctmSessionId: row.ctm_session_id || null,
        });
      }
    }

    return {
      ok: true,
      source: 'ctm-db',
      files: dedupeTranscriptRows(files, requestedLimit),
      diagnostics: [],
    };
  });
}

function rowsFromTranscriptTable(db, table, { source, sinceDays, limit }) {
  const columns = new Set(tableColumns(db, table));
  if (!columns.has('jsonl_path')) return [];
  const selected = [
    'jsonl_path',
    columns.has('provider') ? 'provider' : null,
    columns.has('agent_session_id') ? 'agent_session_id' : null,
    columns.has('ctm_session_id') ? 'ctm_session_id' : null,
    columns.has('modified_at') ? 'modified_at' : null,
    columns.has('updated_at') ? 'updated_at' : null,
    columns.has('created_at') ? 'created_at' : null,
  ].filter(Boolean);

  const where = ['jsonl_path IS NOT NULL', "jsonl_path != ''"];
  const args = [];
  if (source && source !== 'all' && columns.has('provider')) {
    where.push('provider = ?');
    args.push(source);
  }
  const dateColumn = columns.has('modified_at') ? 'modified_at'
    : columns.has('updated_at') ? 'updated_at'
      : columns.has('created_at') ? 'created_at'
        : null;
  if (dateColumn && sinceDays != null) {
    where.push(`${quoteIdent(dateColumn)} >= datetime('now', ?)`);
    args.push(`-${Number(sinceDays)} days`);
  }
  const order = dateColumn ? ` ORDER BY ${quoteIdent(dateColumn)} DESC` : '';
  const sql = `SELECT ${selected.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)} WHERE ${where.join(' AND ')}${order} LIMIT ?`;
  args.push(Math.max(1, Number(limit) || 500) * 4);
  return db.prepare(sql).all(...args);
}

function dedupeTranscriptRows(rows, limit) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    const key = path.resolve(row.file || row.jsonl_path || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(row);
    if (limit && out.length >= limit) break;
  }
  return out;
}

function detectTranscriptSource(file) {
  const text = String(file || '').toLowerCase();
  if (text.includes('claude')) return 'claude';
  if (text.includes('codex')) return 'codex';
  if (text.includes('cursor')) return 'cursor';
  if (text.includes('gemini')) return 'gemini';
  return 'unknown';
}

function hasTable(db, name) {
  try {
    return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(name));
  } catch {
    return false;
  }
}

function tableColumns(db, table) {
  try {
    return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((row) => row.name);
  } catch {
    return [];
  }
}

function quoteIdent(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

// --- The session-artifact search leg -------------------------------------------------------------
// The `session_artifacts` ledger (DDL: packages/ctm/lib/migrations/v107-session-artifacts.js; owner
// of its write rules: packages/ctm/lib/storage/session-artifacts-store.js) is ENSURED by its writer,
// never here: this module opens its connection read-only with `query_only = ON`, so the store's own
// reads — which run the ensure DDL on first use — would throw SQLITE_READONLY. These are the store's
// own two queries with the same ordering, minus the DDL: a missing table or FTS index reads as
// "no rows", never an error (the table is ensure-only, so a machine that never recorded an artifact
// does not have it).
const SESSION_ARTIFACTS_TABLE = 'session_artifacts';
const SESSION_ARTIFACTS_FTS = 'session_artifacts_fts';
const ARTIFACT_CONTEXT_SNIPPET_CHARS = 240;

/**
 * The artifact search leg (default ON): `MEMDA_SEARCH_SESSION_ARTIFACTS=0` disables it. The flag is
 * read through `lib/env-flags.js` (this repository's one flag seam), which reads the process
 * environment — an injected per-call `env` object does not override a flag anywhere in this tree.
 */
function sessionArtifactSearchEnabled() {
  return envFlags.boolFlag('MEMDA_SEARCH_SESSION_ARTIFACTS', true);
}

/**
 * The caller's-own-session search leg (default ON): `MEMDA_SEARCH_OWN_SESSION=0` disables BOTH the
 * `own_session_results` leg and the self-echo exclusion. Read through `lib/env-flags.js`, the same
 * seam `sessionArtifactSearchEnabled` uses (an injected per-call `env` does not override a flag).
 */
function ownSessionSearchEnabled() {
  return envFlags.boolFlag('MEMDA_SEARCH_OWN_SESSION', true);
}

function parseArtifactLabels(json) {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.map((value) => String(value)) : [];
  } catch {
    // expected: a malformed labels_json reads as no labels rather than throwing
    return [];
  }
}

/** The FTS term list of a query — the one extraction `buildFtsQueries` also uses. */
function ftsTerms(query) {
  return String(query || '')
    .match(/[A-Za-z0-9_./:-]+/g)
    ?.map((term) => term.replace(/^[-:.\\/]+|[-:.\\/]+$/g, ''))
    .filter((term) => term.length > 1)
    .slice(0, 12) || [];
}

// The AND query first (precise); fall back to the OR query (recall) — the store's own variant ladder.
function artifactFtsVariants(query) {
  const terms = ftsTerms(query);
  if (!terms.length) return [];
  const quoted = terms.map((term) => `"${term.replace(/"/g, '""')}"`);
  const andQuery = quoted.join(' AND ');
  const orQuery = quoted.join(' OR ');
  return andQuery === orQuery ? [andQuery] : [andQuery, orQuery];
}

/** One ledger row as a tool-facing artifact item (title resolved from the session, never stored). */
function artifactItem(db, row, terms) {
  const owner = resolveConversationOwner(db, row.session_id);
  return {
    session_id: String(row.session_id || ''),
    title: owner.title || '',
    key: String(row.artifact_key || ''),
    kind: String(row.kind || 'url'),
    url: String(row.url || ''),
    action: String(row.action || 'referenced'),
    labels: parseArtifactLabels(row.labels_json),
    last_seen_ms: Number(row.last_seen_ms) || 0,
    context_snippet: snippetAround(row.context || '', ARTIFACT_CONTEXT_SNIPPET_CHARS, terms),
  };
}

/**
 * BM25 search across the artifact ledger, mirroring the store's `searchArtifacts` ordering.
 * `sessionIds` narrows the search when given. A missing ledger (or FTS index) is `[]`.
 * @returns {Array<object>} artifact items plus a `rank` (bm25, lower is better) column
 */
function searchSessionArtifacts(db, { query, limit = 10, sessionIds } = {}) {
  if (!hasTable(db, SESSION_ARTIFACTS_TABLE) || !hasTable(db, SESSION_ARTIFACTS_FTS)) return [];
  const variants = artifactFtsVariants(query);
  if (!variants.length) return [];
  const cap = Math.max(1, Math.min(100, Number(limit) || 10));
  const ids = Array.isArray(sessionIds) ? sessionIds.map(String).filter(Boolean) : [];
  const idFilter = ids.length ? ` AND a.session_id IN (${ids.map(() => '?').join(',')})` : '';
  const terms = ftsTerms(query);
  try {
    const stmt = db.prepare(`
      SELECT a.session_id, a.artifact_key, a.kind, a.url, a.action, a.labels_json, a.context,
             a.first_seen_ms, a.last_seen_ms, a.touch_count, a.last_turn_id,
             bm25(${SESSION_ARTIFACTS_FTS}) AS rank
        FROM ${SESSION_ARTIFACTS_FTS} f
        JOIN ${SESSION_ARTIFACTS_TABLE} a ON a.rowid = f.rowid
       WHERE ${SESSION_ARTIFACTS_FTS} MATCH ?${idFilter}
       ORDER BY rank ASC
       LIMIT ?
    `);
    for (const variant of variants) {
      const rows = stmt.all(variant, ...ids, cap);
      if (rows.length) return rows.map((row) => ({ ...artifactItem(db, row, terms), rank: Number(row.rank) }));
    }
    return [];
  } catch {
    // expected: the ledger is an ensure-only table this module only reads; a table that exists but
    // cannot be read (a half-built FTS index, schema drift) is "no artifacts", never a broken search
    return [];
  }
}

/**
 * The session's artifacts, created/edited first then most recently seen — the store's
 * `listSessionArtifacts` ordering. A missing ledger is `[]`.
 * @returns {Array<object>}
 */
function listSessionArtifactsForSession(db, { sessionId, limit = 15 } = {}) {
  if (!hasTable(db, SESSION_ARTIFACTS_TABLE)) return [];
  const session = String(sessionId || '').trim();
  if (!session) return [];
  const cap = Math.max(1, Math.min(500, Number(limit) || 15));
  try {
    return db.prepare(`
      SELECT session_id, artifact_key, kind, url, action, labels_json, context,
             first_seen_ms, last_seen_ms, touch_count, last_turn_id
        FROM ${SESSION_ARTIFACTS_TABLE}
       WHERE session_id=?
       ORDER BY CASE action WHEN 'referenced' THEN 1 ELSE 0 END, last_seen_ms DESC, artifact_key ASC
       LIMIT ?
    `).all(session, cap).map((row) => artifactItem(db, row, []));
  } catch {
    // expected: same ensure-only ledger read as searchSessionArtifacts — a missing/broken table is
    // "no artifacts", never a thrown search
    return [];
  }
}

// The caller's own-session leg answers at most this many rows — a short list, not a page.
const OWN_SESSION_RESULT_LIMIT = 5;

/**
 * The caller session's conversation ids in the message store — the CTM id plus any agent ids that
 * resolve to it (`resolveSessionBundle` -> `candidateIds`, the same resolver `getCtmSessionContext`
 * uses). Empty when the id names no stored conversation.
 */
function callerConversationIds(db, callerSessionId) {
  const bundle = resolveSessionBundle(db, callerSessionId);
  const ids = bundle && Array.isArray(bundle.conversation_ids) ? bundle.conversation_ids : [];
  return [...new Set(ids.map((id) => String(id || '').trim()).filter(Boolean))];
}

/**
 * The caller session's NEWEST `user_prompt` item id — the question just asked, never an answer. The
 * caller's own search drops it so the prompt never echoes back as its own top hit. `null` when the
 * caller has no stored prompt (or the CTM-owned schema cannot be read).
 */
function newestCallerPromptItemId(db, conversationIds) {
  if (!Array.isArray(conversationIds) || !conversationIds.length) return null;
  if (!hasTable(db, 'conversation_text_items_v2')) return null;
  try {
    const row = db.prepare(`
      SELECT item_id FROM conversation_text_items_v2
       WHERE session_id IN (${conversationIds.map(() => '?').join(', ')}) AND kind='user_prompt'
       ORDER BY created_at_ms DESC, item_id DESC LIMIT 1
    `).get(...conversationIds);
    return row ? row.item_id : null;
  } catch {
    // expected: this module reads CTM's schema but does not own it; a renamed/absent column is
    // "no prompt to exclude", never a broken search
    return null;
  }
}

/**
 * The caller's OWN session, searched first — the same AND->OR ladder, restricted to the caller's
 * conversation ids and without its newest `user_prompt` (the self-echo). Returns `own_session_results`
 * plus the item id the pool leg must exclude too. `null` when the caller names no session or it
 * resolves to no stored conversation, so the caller with no session id gets no key at all.
 */
function ownSessionLeg(db, { query, callerSessionId }) {
  const conversationIds = callerConversationIds(db, callerSessionId);
  if (!conversationIds.length) return null;
  const selfEchoItemId = newestCallerPromptItemId(db, conversationIds);
  const excludeItemIds = selfEchoItemId === null ? [] : [selfEchoItemId];
  return {
    own_session_results: searchSessionMessagesFts(db, query, OWN_SESSION_RESULT_LIMIT, {
      conversationIds,
      excludeItemIds,
    }),
    exclude_item_ids: excludeItemIds,
  };
}

/**
 * Message-text FTS search over the durable conversation kinds. `options.conversationIds` narrows to
 * those sessions; `options.excludeItemIds` drops those items (the caller's own self-echo). Both are
 * optional and off when absent, so every existing caller keeps its exact query.
 */
function searchSessionMessagesFts(db, query, limit, options = {}) {
  const ftsQueries = buildFtsQueries(query);
  if (!ftsQueries.length) return [];
  const terms = ftsTerms(query);
  const replicaOriginOf = replicaLookup(db, hasTable); // One cursor read per call
  const conversationIds = Array.isArray(options.conversationIds) ? options.conversationIds.filter(Boolean) : [];
  const excludeItemIds = Array.isArray(options.excludeItemIds) ? options.excludeItemIds.filter((id) => id !== null && id !== undefined) : [];
  if (hasTable(db, 'conversation_text_items_v2')
      && hasTable(db, 'conversation_item_placement_v2')
      && hasTable(db, 'conversation_text_fts_v2')) {
    const idFilter = conversationIds.length
      ? ` AND i.session_id IN (${conversationIds.map(() => '?').join(', ')})` : '';
    const excludeFilter = excludeItemIds.length
      ? ` AND i.item_id NOT IN (${excludeItemIds.map(() => '?').join(', ')})` : '';
    const stmt = db.prepare(`
      SELECT i.session_id AS conversation_id,i.item_id AS message_rowid,
             CASE WHEN i.kind='user_prompt' THEN 'user' ELSE 'assistant' END AS role,
             i.item_id AS message_index,i.text AS content,i.created_at_ms AS created_at,
             fts.rank AS rank
        FROM conversation_text_fts_v2 fts
        JOIN conversation_text_items_v2 i ON i.item_id=fts.rowid
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE conversation_text_fts_v2 MATCH ? AND p.visible=1 AND i.kind IN (${DURABLE_CONVERSATIONAL_KINDS.map(() => '?').join(', ')})${idFilter}${excludeFilter}
       ORDER BY fts.rank LIMIT ?
    `);
    for (const ftsQuery of ftsQueries) {
      const rows = stmt.all(ftsQuery, ...DURABLE_CONVERSATIONAL_KINDS, ...conversationIds, ...excludeItemIds, limit);
      if (rows.length) {
        return rows.map((row, index) => enrichSearchRow(db, row, {
          source_table: 'conversation_text_fts_v2',
          rank: index,
          score: row.rank,
          terms,
          replicaOriginOf,
        }));
      }
    }
    return [];
  }
  return [];
}

function enrichSearchRow(db, row, extra = {}) {
  const resolved = resolveConversationOwner(db, row.conversation_id);
  return {
    source: 'ctm-db',
    source_table: extra.source_table,
    session_id: resolved.ctm_session_id || row.conversation_id,
    ctm_session_id: resolved.ctm_session_id || '',
    agent_session_id: resolved.agent_session_id || '',
    conversation_id: row.conversation_id,
    role: row.role || '',
    message_index: row.message_index,
    timestamp: row.created_at || resolved.modified_at || resolved.updated_at || '',
    cwd: resolved.cwd || resolved.project_path || '',
    branch: resolved.git_branch || '',
    title: resolved.title || resolved.first_message || '',
    provider: resolved.provider || '',
    model: resolved.model || '',
    snippet: snippetAround(row.content || '', 800, extra.terms),
    content_hash: contentFingerprint(row.content || ''),
    rank: extra.rank || 0,
    replica_origin: extra.replicaOriginOf ? extra.replicaOriginOf([row.conversation_id, resolved.ctm_session_id]) : '',
  };
}

  const {
    resolveConversationOwner,
    resolveSessionBundle,
    resolveSessionBundleExact,
    hasConversation,
    getConversationRows,
    normalizeMessage,
    normalizeRole,
    messageText,
    formatSessionSummary,
    orderMessages,
    compareTimestamp,
    dedupeMessages,
    dedupeItems,
    mergeDuplicateItem,
    provenanceOf,
    dedupeProvenance,
    normalizeContent,
    contentFingerprint,
  } = require('./ctm-session-readers')({ hasTable, compactObject, candidateIds });

function buildFtsQueries(query) {
  const terms = ftsTerms(query);
  if (!terms.length) return [];
  const quoted = terms.map((term) => `"${term.replace(/"/g, '""')}"`);
  const andQuery = quoted.join(' AND ');
  const orQuery = quoted.join(' OR ');
  return andQuery === orQuery ? [andQuery] : [andQuery, orQuery];
}

/**
 * A bounded snippet. With `terms`, the window is centred on the first matched query term
 * (case-insensitive) so the matched part is the part the caller sees; without one (or when no term
 * occurs) it is the item's head, exactly as before.
 */
function snippetAround(content, max = 800, terms = []) {
  const text = String(content || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const body = Math.max(1, max - 3); // room for the two three-dot cut marks
  const lower = text.toLowerCase();
  let at = -1;
  let hitLength = 0;
  for (const term of Array.isArray(terms) ? terms : []) {
    const needle = String(term || '').trim().toLowerCase();
    if (!needle) continue;
    const index = lower.indexOf(needle);
    if (index >= 0 && (at < 0 || index < at)) {
      at = index;
      hitLength = needle.length;
    }
  }
  // No matched term (or no terms at all): the item's head, byte-for-byte as before this change.
  if (at < 0) return `${text.slice(0, Math.max(0, max - 1)).trim()}...`;
  let start = Math.max(0, at - Math.floor((body - hitLength) / 2));
  const end = Math.min(text.length, start + body);
  start = Math.max(0, end - body);
  const head = start > 0 ? '...' : '';
  const tail = end < text.length ? '...' : '';
  return `${head}${text.slice(start, end).trim()}${tail}`;
}

function normalizeIdentifiers(value) {
  if (Array.isArray(value)) return value.flatMap((item) => normalizeIdentifiers(item));
  if (value == null) return [];
  return String(value).split(',').map((part) => part.trim()).filter(Boolean);
}

function candidateIds(id) {
  const raw = String(id || '').trim();
  if (!raw) return [];
  const out = [raw];
  const parts = raw.split(':').filter(Boolean);
  if (parts.length > 1) {
    out.push(parts[parts.length - 1]);
    if (parts.length >= 4 && parts[0] === 'diary') out.push(parts.slice(2, -1).join(':'));
    if (parts.length >= 2) out.push(parts.slice(1).join(':'));
  }
  return [...new Set(out.filter(Boolean))];
}

function clampLimit(value, fallback, max) {
  const n = Number(value || fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), 1), max);
}

function normalizeContextLimit(value) {
  if (value === 0 || value === '0' || value === 'all' || value === 'full') return 0;
  return clampLimit(value, DEFAULT_CONTEXT_LIMIT, MAX_CONTEXT_LIMIT);
}

function normalizeTokenBudget(value) {
  const parsed = Number(value ?? DEFAULT_TOKEN_BUDGET);
  if (!Number.isFinite(parsed)) return DEFAULT_TOKEN_BUDGET;
  return Math.min(Math.max(Math.trunc(parsed), 1), 200000);
}

function contextFitsTokenBudget(context, maxTokens, compact) {
  return estimateTokens(renderContextMarkdown(context, { compact })) <= maxTokens;
}

function trimContextToBudget(context, maxTokens, { compact = false } = {}) {
  const sourceSessions = context.sessions || [];
  const sourceSummaries = context.summaries || [];
  // Drop empty hidden envelopes BEFORE selection/counting; a proved omission stub stays.
  const sourceMessages = (context.messages || []).filter((msg) => hasModelFacingContent(msg) || omissionNotice(msg) !== null);
  const result = {
    ...context,
    sessions: [],
    summaries: [],
    messages: [],
    count: 0,
    truncated: false,
    transfer: { ...(context.transfer || {}), truncated: false },
  };
  let truncated = false;
  // Curated summaries are selected before raw messages. Session metadata is
  // retained when it fits, but cannot crowd the summaries out of the budget.
  for (const [field, values] of [
    ['summaries', sourceSummaries],
    ['sessions', sourceSessions],
    ['messages', sourceMessages],
  ]) {
    for (const value of values) {
      const candidate = { ...result, [field]: [...result[field], value] };
      if (contextFitsTokenBudget(candidate, maxTokens, compact)) result[field].push(value);
      else truncated = true;
    }
  }
  result.count = result.messages.length;
  result.truncated = truncated;
  result.transfer.truncated = truncated;

  // The truncation notice itself consumes budget. Drop lowest-priority data
  // until the final rendered prompt, not an intermediate character estimate,
  // satisfies the caller's requested token ceiling.
  const removalOrder = ['messages', 'sessions', 'summaries'];
  while (!contextFitsTokenBudget(result, maxTokens, compact)) {
    const field = removalOrder.find((name) => result[name].length);
    if (!field) break;
    result[field].pop();
    result.count = result.messages.length;
  }
  if (!contextFitsTokenBudget(result, maxTokens, compact)) {
    result.suppress_truncation_notice = true;
  }
  result.text = renderContextMarkdown(result, { compact });
  return result;
}

function renderContextMarkdown(context, { compact = false } = {}) {
  const lines = [];
  lines.push('# Memda Session Context');
  lines.push('');
  if (context.task) {
    lines.push(`Task: ${context.task}`);
    lines.push('');
  }
  if (context.sessions?.length) {
    lines.push('## Sessions');
    for (const session of context.sessions) {
      const title = session.title ? ` - ${session.title}` : '';
      const cwd = session.cwd ? ` (${session.cwd})` : '';
      lines.push(`- ${session.session_id}${title}${cwd}; messages=${session.message_count}`);
    }
    lines.push('');
  }
  if (context.summaries?.length) {
    lines.push('## Prior Session Summaries');
    for (const summary of context.summaries) {
      const label = [summary.summary_type || 'summary', summary.session_id || '', summary.timestamp || ''].filter(Boolean).join(' | ');
      lines.push(`### ${isHistoricalSummary(summary) ? 'historical | ' : ''}${label}`);
      if (summary.title) lines.push(`**${summary.title}**`);
      lines.push(String(summary.content || ''));
      lines.push('');
    }
  }
  lines.push('## Messages');
  const maxContent = compact ? 1200 : 8000;
  for (const msg of context.messages || []) {
    const notice = omissionNotice(msg);
    if (!notice && !hasModelFacingContent(msg)) continue; // never emit a header with no body (same rule as the pack)
    const label = [msg.role || 'unknown', msg.timestamp || '', msg.session_id || ''].filter(Boolean).join(' | ');
    lines.push(`### ${label}`);
    const content = notice || String(msg.content || '');
    lines.push(content.length > maxContent ? `${content.slice(0, maxContent).trim()}...` : content);
    lines.push('');
  }
  if ((context.transfer?.truncated || context.truncated) && !context.suppress_truncation_notice) {
    lines.push('_Context pack truncated to fit the requested budget._');
  }
  return lines.join('\n').trim();
}

function backfillCtmSessionMessages({ db, dbPath, dry_run = false } = {}) {
  return withCtmDb({ db, dbPath, readonly: true, fallback: false }, (conn, handle) => ({
    ...backfillPlanFromRows([], { created_tables: [] }),
    dry_run: Boolean(dry_run),
    db_path: handle.dbPath,
    active_source: handle.activeSource || 'ctm-db',
    reason: 'retired_use_ctm_session_conversations_retirement',
    table_counts: inspectSessionTables(conn, { withCounts: true }).table_counts || {},
  }));
}

function backfillPlanFromRows(rows, { created_tables = [] } = {}) {
  return {
    ok: true,
    source: 'ctm-db',
    dry_run: true,
    created_tables,
    planned_sessions: rows.length,
    sessions: rows.map((row) => ({
      conversation_id: row._conversation_id,
      project_path: row.project_path || '',
      title: row.title || row.first_message || '',
      user_msg_count: row.user_msg_count || 0,
      assistant_msg_count: row.assistant_msg_count || 0,
      imported_at: row.imported_at || '',
    })),
  };
}

function compactObject(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj || {})) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

module.exports = {
  CTM_DB_FILENAME,
  offlineCliReadEnv,
  CTM_SESSION_TABLES,
  resolveCtmDbPath,
  resolveCtmDbCandidatePaths,
  openCtmDb,
  hasOpenableCtmDb,
  inspectSessionTables,
  rowCountSourceTable,
  getCtmDbHealth,
  resolveCtmTranscriptFiles,
  searchCtmSessions,
  searchSessionArtifacts,
  listSessionArtifactsForSession,
  sessionArtifactSearchEnabled,
  snippetAround,
  ftsTerms,
  getCtmSessionContext,
  buildContextPack,
  addMemorySummariesToContextPack,
  backfillCtmSessionMessages,
  dedupeItems,
  dedupeMessages,
  normalizeContent,
  contentFingerprint,
  renderContextMarkdown,
  normalizeTokenBudget,
};
