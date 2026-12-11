'use strict';

const conversationChangeFeed = require('./conversation-change-feed');
const SessionSearchUtils = require('../public/js/session-search-utils');
const sessionContextLocator = require('./session-context-locator');

let ctmSessionContext = null;
let ctmSessionContextLoadError = null;

function loadCtmSessionContext() {
  if (ctmSessionContext || ctmSessionContextLoadError) return ctmSessionContext;
  try {
    ctmSessionContext = require('@memda/agent/memory/ctm-session-context');
  } catch (err) {
    ctmSessionContextLoadError = err;
  }
  return ctmSessionContext;
}

// The memda ctm-session-context module reads across THREE write-domains through one `db` handle
// with no cross-domain joins: core (ctm_sessions/agent_sessions), telemetry (session_analyses),
// firehose (session_message_rows), plus sqlite_master. Post-flip no single base handle sees all of
// them, so wrap dbModule in a per-table routing handle: .prepare/.exec/.pragma pick the flip-aware
// handle for the (first concrete) table named in the SQL via dbFor(); sqlite_master and unknown
// tables fall back to base; .close() is a NO-OP (these are shared handles the caller owns — the
// module otherwise calls db.close() on them). Everything else passes through to the base handle.
// (This is the sync-fallback path; the production heavy path runs on the read-pool worker.)
function makeSplitRoutingHandle(dbModule) {
  const base = dbModule.getDb();
  const routeFor = (sql) => {
    const re = /\b(?:FROM|JOIN|INTO|UPDATE)\s+["'`[]?([A-Za-z_][A-Za-z0-9_]*)/gi;
    let m;
    while ((m = re.exec(String(sql)))) {
      const t = m[1];
      if (t === 'sqlite_master' || t === 'sqlite_temp_master') continue;
      try { return dbModule.dbFor(t); } catch { /* unknown/unclassified table → base */ }
    }
    return base;
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => routeFor(sql).prepare(sql);
      if (prop === 'exec') return (sql) => routeFor(sql).exec(sql);
      if (prop === 'pragma') return (p, o) => routeFor(p).pragma(p, o);
      if (prop === 'close') return () => {}; // shared handle — never close from here
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

function handleCtmSessionContextApi(req, res, url, {
  db, dbModule, runHeavy, runMutation,
  // Test seams for the hub owner
  // resolver. Production passes neither — server.js (inside the file-size-frozen `handleApi`) is
  // untouched and every default is lazy in lib/session-context-locator.js.
  locatorDeps = {}, env = process.env,
} = {}) {
  const rangeMatch = /^\/api\/sessions\/([^/]+)\/messages\/range$/.exec(url.pathname);
  // The conversation change-feed routes live here
  // beside the session-memory reads. The guard must admit them or dispatch never reaches
  // the branches below.
  if (!url.pathname.startsWith('/api/ctm/session-memory')
      && !url.pathname.startsWith('/api/ctm/conversation/')
      && !rangeMatch) return false;
  let routeSessionId = '';
  if (rangeMatch) {
    try {
      routeSessionId = decodeURIComponent(rangeMatch[1]);
    } catch {
      respondJson(res, 400, {
        ok: false, source: 'ctm-api', reason: 'invalid_session_id', messages: [],
      });
      return true;
    }
  }
  // Route reads to their write-domain (flip-safe). Falls back to the raw handle if dbModule/dbFor
  // isn't available (older callers / tests).
  if (dbModule && typeof dbModule.dbFor === 'function' && typeof dbModule.getDb === 'function') {
    db = makeSplitRoutingHandle(dbModule);
  }

  const context = loadCtmSessionContext();
  if (!context) {
    return respondJson(res, 503, {
      ok: false,
      source: 'ctm-api',
      reason: 'ctm_session_context_unavailable',
      error: ctmSessionContextLoadError?.message || 'CTM session context module unavailable',
    });
  }

  // The search / context / context-pack reads are the heavy ones (FTS + LIKE scans over
  // 220k+ message rows and a tens-of-MB conversation-blob column, plus full JSON.parse of
  // matched conversations) — a single search was measured blocking the main loop 7.74s.
  // When the server wires an off-thread runner, run them on the read-pool worker and reply
  // when it resolves; `args` is the plain (clone-safe) input the worker re-runs with its own
  // read-only connection, and `computeSync` is the main-thread fallback used when no runner
  // is wired (tests / direct callers) or the pool is unavailable.
  // Feed reads pass deferredStatus:503 — a deferred feed page is a 503 {deferred:true}
  // The session-memory routes deliberately keep the legacy 200.
  const serveHeavy = (op, args, computeSync, { typedRangeStatus = false, deferredStatus = 200 } = {}) => {
    const reply = (result) => {
      const payload = asApiResult(result);
      const status = typedRangeStatus ? rangeHttpStatus(payload)
        : (payload && payload.deferred ? deferredStatus : 200);
      return respondJson(res, status, payload);
    };
    if (typeof runHeavy !== 'function') {
      return reply(computeSync());
    }
    Promise.resolve()
      .then(() => runHeavy(op, args, computeSync))
      .then(reply)
      .catch((err) => respondJson(res, 500, {
        ok: false,
        source: 'ctm-api',
        authority: 'ctm',
        reason: 'ctm_session_context_failed',
        error: err.message,
      }));
    return true;
  };

  try {
    // health is heavy too: it reports table_counts, and counting session_message_rows_fts is a
    // full inverted-index decode (9.8s on the live DB). Memda polls this endpoint, so on the
    // main thread it froze the loop for ~10s per poll. It goes through the same off-thread
    // runner as the other reads.
    if (url.pathname === '/api/ctm/session-memory/health' && req.method === 'GET') {
      return serveHeavy('ctmSessionMemoryHealth', {},
        () => context.getCtmDbHealth({ db }));
    }

    if (url.pathname === '/api/ctm/session-memory/search' && req.method === 'GET') {
      const args = {
        query: url.searchParams.get('q') || url.searchParams.get('query') || '',
        limit: url.searchParams.get('limit') || undefined,
      };
      // `scope=pool` (the default) fans the search out to every dialable member
      // under one deadline and merges by RRF; `scope=local` keeps today's local-only answer.
      const scope = url.searchParams.get('scope') || 'pool';
      return serveSearchAnywhere({ args, scope, callerSessionId: callerSessionIdOf(url), res, context, runHeavy, db, locatorDeps, env });
    }

    if ((url.pathname === '/api/ctm/session-memory/context' || rangeMatch) && req.method === 'GET') {
      const args = {
        session_id: routeSessionId || url.searchParams.get('session_id') || url.searchParams.get('id') || '',
        session_ids: routeSessionId
          ? [routeSessionId]
          : parseListParams(url.searchParams, 'session_id', 'session_ids', 'ids'),
        limit: url.searchParams.get('limit') || undefined,
        turn_limit: url.searchParams.get('turn_limit') || undefined,
        byte_limit: url.searchParams.get('byte_limit') || undefined,
        deadline_ms: url.searchParams.get('deadline_ms') || undefined,
        direction: url.searchParams.get('direction') || 'older',
        cursor: url.searchParams.get('cursor') || undefined,
        include_raw: parseBool(url.searchParams.get('include_raw')),
        payload_byte_limit: url.searchParams.get('payload_byte_limit') || undefined,
        dedupe: !parseBool(url.searchParams.get('no_dedupe')),
        format: url.searchParams.get('format') || 'messages',
        projection: url.searchParams.get('projection') || 'envelope',
      };
      // The RANGE route stays LOCAL-ONLY and unchanged — it keeps today's
      // args verbatim (no `ref`, no `scope`) and never leaves this machine.
      if (rangeMatch) {
        return serveHeavy('ctmSessionMemoryContext', args,
          () => context.getCtmSessionContext({ ...args, db }),
          { typedRangeStatus: true });
      }
      // `ref` is any identity string parseSessionIdentityQuery understands — a
      // `#session=<id>` link, `review=<id>`, or a bare uuid — merged into session_ids. The context
      // route is answered by the hub owner resolver, which reads locally first and only leaves this
      // machine on a local miss. `scope=pool` is the default; lib/session-context-locator.js is the
      // single reader of the flag (an off flag skips both the owner forward and the probe).
      const ref = String(url.searchParams.get('ref') || '').trim();
      if (ref) {
        const parsedRef = SessionSearchUtils.parseSessionIdentityQuery(ref);
        if (parsedRef.sessionIds.length) args.session_ids = [...args.session_ids, ...parsedRef.sessionIds];
      }
      args.scope = url.searchParams.get('scope') || 'pool';
      return serveContextAnywhere({ args, res, context, runHeavy, db, locatorDeps, env });
    }

    if (
      (url.pathname === '/api/ctm/session-memory/message-index/backfill'
        || url.pathname === '/api/ctm/session-memory/rebuild-message-index')
      && req.method === 'POST'
    ) {
      readJsonBody(req, 32 * 1024)
        .then((body) => handleMessageIndexBackfill({ body, res, context, db, dbModule })
          .catch((err) => respondJson(res, 500, {
            ok: false,
            source: 'ctm-api',
            authority: 'ctm',
            reason: 'ctm_message_index_backfill_failed',
            error: err.message,
          })))
        .catch((err) => respondJson(res, 400, {
          ok: false,
          source: 'ctm-api',
          reason: 'invalid_json',
          error: err.message,
        }));
      return true;
    }

    // The conversation change feed. Both GETs are
    // pure reads over the firehose file — heavy enough (full page assembly with text
    // payloads up to the 768 KiB byte ceiling) to go through serveHeavy and the read
    // pool like their session-memory siblings; the worker re-runs the same pure module
    // on its own read-only connection.
    if (url.pathname === '/api/ctm/conversation/changes' && req.method === 'GET') {
      const parsed = parseFeedQuery(url.searchParams);
      if (parsed.ok === false) return respondJson(res, 400, parsed.body);
      const args = {
        afterEventId: parsed.value.after_event_id,
        afterDeleteId: parsed.value.after_delete_id,
        limit: parsed.value.limit,
        byteLimit: parsed.value.byte_limit,
      };
      return serveHeavy('ctmConversationChanges', args,
        () => conversationChangeFeed.readConversationChanges(db, args),
        { deferredStatus: 503 });
    }

    if (url.pathname === '/api/ctm/conversation/items' && req.method === 'GET') {
      const parsed = parseFeedQuery(url.searchParams, { snapshot: true });
      if (parsed.ok === false) return respondJson(res, 400, parsed.body);
      const args = {
        afterKey: parsed.value.after_key,
        limit: parsed.value.limit,
        byteLimit: parsed.value.byte_limit,
      };
      return serveHeavy('ctmConversationItems', args,
        () => conversationChangeFeed.readConversationItemsSnapshot(db, args),
        { deferredStatus: 503 });
    }

    // The ACK is a WRITE (published_at_ms + prune) on the firehose file. Main-thread
    // handles are read-only, so it must cross to the DB-owner worker through the closed
    // `ackConversationChanges` mutation action; there is deliberately no fallback — a
    // missing runner is an explicit owner-unavailable 503, never a main-thread write.
    if (url.pathname === '/api/ctm/conversation/changes/ack' && req.method === 'POST') {
      if (typeof runMutation !== 'function') {
        return respondJson(res, 503, {
          ok: false,
          source: 'ctm-api',
          authority: 'ctm',
          reason: 'ctm_conversation_feed_owner_unavailable',
          error: 'DB owner mutation runner is unavailable',
        });
      }
      readJsonBody(req, 32 * 1024)
        .then((body) => {
          const eventId = Number(body.event_id);
          const deleteId = Number(body.delete_id);
          if (!Number.isInteger(eventId) || eventId < 0
              || !Number.isInteger(deleteId) || deleteId < 0) {
            return respondJson(res, 400, {
              ok: false,
              source: 'ctm-api',
              authority: 'ctm',
              reason: 'invalid_ack_payload',
              error: 'event_id and delete_id must be non-negative integers',
            });
          }
          return runMutation('ackConversationChanges', [{ eventId, deleteId }])
            .then((result) => respondJson(res, 200, asApiResult(result)))
            .catch((err) => respondJson(res, 500, {
              ok: false,
              source: 'ctm-api',
              authority: 'ctm',
              reason: 'ctm_conversation_feed_ack_failed',
              error: err.message,
            }));
        })
        .catch((err) => respondJson(res, 400, {
          ok: false,
          source: 'ctm-api',
          authority: 'ctm',
          reason: 'invalid_json',
          error: err.message,
        }));
      return true;
    }

    if (url.pathname === '/api/ctm/session-memory/context-pack' && req.method === 'POST') {
      readJsonBody(req, 128 * 1024)
        .then((body) => {
          const args = {
            task: body.task || '',
            query: body.query || '',
            session_ids: body.session_ids || body.ids,
            limit: body.limit,
            token_budget: body.token_budget,
            include_raw: Boolean(body.include_raw),
            payload_byte_limit: body.payload_byte_limit,
            mode: body.mode || 'auto',
            memory_summaries: Array.isArray(body.memory_summaries) ? body.memory_summaries.slice(0, 100) : [],
          };
          serveHeavy('ctmSessionMemoryContextPack', args,
            () => context.buildContextPack({ ...args, db }));
        })
        .catch((err) => respondJson(res, 400, {
          ok: false,
          source: 'ctm-api',
          reason: 'invalid_json',
          error: err.message,
        }));
      return true;
    }

    return respondJson(res, 404, {
      ok: false,
      source: 'ctm-api',
      reason: 'not_found',
    });
  } catch (err) {
    return respondJson(res, 500, {
      ok: false,
      source: 'ctm-api',
      reason: 'ctm_session_context_failed',
      error: err.message,
    });
  }
}

/**
 * Answer `GET /api/ctm/session-memory/context` through the hub owner
 * resolver. The local read is today's off-thread path (`runHeavy` when wired, `computeSync`
 * otherwise), so a local hit is today's answer plus `location`; only a local MISS leaves this
 * machine (one forwarded GET to the directory's owner, else a deadline-bounded parallel probe).
 */
function serveContextAnywhere({ args, res, context, runHeavy, db, locatorDeps, env }) {
  const readLocal = (localArgs) => {
    // `scope` is the locator's key, never a worker argument: the worker re-runs today's op.
    const workerArgs = { ...localArgs };
    delete workerArgs.scope;
    const computeSync = () => context.getCtmSessionContext({ ...workerArgs, db });
    if (typeof runHeavy !== 'function') return Promise.resolve().then(computeSync);
    return Promise.resolve().then(() => runHeavy('ctmSessionMemoryContext', workerArgs, computeSync));
  };
  Promise.resolve()
    .then(() => sessionContextLocator.readSessionContextAnywhere(
      { args, excludeMachineId: '', env: env || process.env },
      { ...locatorDeps, readLocal },
    ))
    .then((result) => {
      const payload = asApiResult(result);
      return respondJson(res, rangeHttpStatus(payload), payload);
    })
    .catch((err) => respondJson(res, 500, {
      ok: false,
      source: 'ctm-api',
      authority: 'ctm',
      reason: 'ctm_session_context_failed',
      error: err.message,
    }));
  return true;
}

/**
 * The caller's OWN CTM session id, when the request names one. The local search then also returns
 * that session's artifact ledger rows (`own_session_artifacts`), independent of the query.
 */
function callerSessionIdOf(url) {
  return String(url.searchParams.get('caller_session_id') || '').trim();
}

/**
 * Answer `GET /api/ctm/session-memory/search` through the pool fan-out. The local
 * search IS today's off-thread path (`runHeavy` when wired, `computeSync` otherwise) so a local-only
 * read answers with today's rows — only the MERGE adds `machine_id`/`machine_name`/`rank`, and only
 * when the pool is on does anything leave this machine (one `scope=local` GET per dialable member).
 * A deferred local read (`null`) still renders today's deferred envelope.
 */
function serveSearchAnywhere({ args, scope, callerSessionId = '', res, context, runHeavy, db, locatorDeps, env }) {
  const searchLocal = (localArgs) => {
    // The caller session id is CTM-local state, never a locator fan-out argument: it is folded into
    // the worker args here so the artifact leg (`own_session_artifacts`) runs on THIS machine.
    const workerArgs = callerSessionId ? { ...localArgs, caller_session_id: callerSessionId } : { ...localArgs };
    const computeSync = () => context.searchCtmSessions({ ...workerArgs, db });
    if (typeof runHeavy !== 'function') return Promise.resolve().then(computeSync);
    return Promise.resolve().then(() => runHeavy('ctmSessionMemorySearch', workerArgs, computeSync));
  };
  Promise.resolve()
    .then(() => sessionContextLocator.searchSessionsAnywhere(
      {
        query: args.query, limit: args.limit, scope, env: env || process.env,
      },
      { ...locatorDeps, searchLocal },
    ))
    .then((result) => respondJson(res, 200, asApiResult(result)))
    .catch((err) => respondJson(res, 500, {
      ok: false,
      source: 'ctm-api',
      authority: 'ctm',
      reason: 'ctm_session_context_failed',
      error: err.message,
    }));
  return true;
}

async function handleMessageIndexBackfill({ body, res, context, db, dbModule }) {
  const limit = clampInt(body.limit, 100, 1, 1000);
  const chunkSize = clampInt(body.chunk_size ?? body.chunkSize, 250, 25, 2000);
  const dryRun = parseBool(body.dry_run);
  if (dryRun) {
    return respondJson(res, 200, asApiResult(context.backfillCtmSessionMessages({
      db,
      limit,
      dry_run: true,
    })));
  }

  if (!dbModule || typeof dbModule.backfillSessionMessagesAsync !== 'function') {
    return respondJson(res, 503, {
      ok: false,
      source: 'ctm-api',
      authority: 'ctm',
      reason: 'ctm_message_index_writer_unavailable',
    });
  }

  const insertedMessages = await dbModule.backfillSessionMessagesAsync({ limit, chunkSize });
  return respondJson(res, 200, asApiResult({
    ok: true,
    source: 'ctm-db',
    dry_run: false,
    limit,
    chunk_size: chunkSize,
    inserted_messages: insertedMessages,
    // Exact table counts scan the full message-row store. Health provides them off-thread;
    // the mutation response stays bounded and reports only the writer's authoritative delta.
    table_counts: {},
    table_counts_deferred: true,
  }));
}

function asApiResult(result) {
  const deferred = result == null;
  return {
    ...(result || {}),
    ...(deferred ? {
      ok: false,
      deferred: true,
      retry: true,
      reason: 'ctm_session_context_deferred',
    } : {}),
    source: 'ctm-api',
    backend_source: result?.source || 'ctm-db',
    authority: 'ctm',
  };
}

function rangeHttpStatus(result) {
  if (result?.ok !== false) return 200;
  if (result.reason === 'invalid_cursor' || result.reason === 'payload_byte_limit_required') return 400;
  if (result.reason === 'cursor_stale') return 409;
  if (result.reason === 'range_deadline_exceeded') return 408;
  if (result.reason === 'range_db_busy') return 503;
  return 200;
}

function parseListParams(searchParams, ...names) {
  const values = [];
  for (const name of names) {
    for (const value of searchParams.getAll(name)) {
      values.push(...String(value || '').split(','));
    }
  }
  return values.map((value) => value.trim()).filter(Boolean);
}

function parseBool(value) {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 'yes';
}

// Change-feed query parsing. Strict, not clamping: a malformed or
// out-of-range parameter is a 400, never a
// silently rewritten cursor.
function parseFeedQuery(searchParams, { snapshot = false } = {}) {
  const bad = (error) => ({ ok: false, body: { ok: false, source: 'ctm-api', authority: 'ctm', reason: 'invalid_feed_parameter', error } });
  const parseIntParam = (name, { min, max, fallback } = {}) => {
    const raw = searchParams.get(name);
    if (raw === null || raw === '') return { value: fallback };
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) return { error: `${name} must be an integer in [${min}, ${max}]` };
    return { value: n };
  };
  const value = {};
  if (snapshot) {
    const afterKey = searchParams.get('after_key');
    if (afterKey !== null && String(afterKey).length > 512) return bad('after_key is too long');
    value.after_key = afterKey == null ? '' : String(afterKey);
  } else {
    const afterEventId = parseIntParam('after_event_id', { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
    if (afterEventId.error) return bad(afterEventId.error);
    value.after_event_id = afterEventId.value;
    const afterDeleteId = parseIntParam('after_delete_id', { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
    if (afterDeleteId.error) return bad(afterDeleteId.error);
    value.after_delete_id = afterDeleteId.value;
  }
  const limit = parseIntParam('limit', { min: 1, max: conversationChangeFeed.FEED_MAX_LIMIT, fallback: 200 });
  if (limit.error) return bad(limit.error);
  value.limit = limit.value;
  const byteLimit = parseIntParam('byte_limit', { min: 64 * 1024, max: 768 * 1024, fallback: conversationChangeFeed.FEED_DEFAULT_BYTE_LIMIT });
  if (byteLimit.error) return bad(byteLimit.error);
  value.byte_limit = byteLimit.value;
  return { ok: true, value };
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      bytes += buf.length;
      if (bytes > maxBytes) {
        reject(new Error('request_body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function respondJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
  return true;
}

module.exports = {
  handleCtmSessionContextApi,
  loadCtmSessionContext,
};
