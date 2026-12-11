'use strict';
const S = require('../state');
// The ONE resolver — a static lib require, like the module's other
// rebased inline requires; it replaces the deleted db-module copy.
const { resolveTitleView } = require('../../../session-title/policy');
const _CATALOG_SETTLE_WARN_MAX = 500;



function configure(deps = {}) {
  S._deps = deps;
}

// The host that ANSWERS a
// conversation read is the session's owner — it just read the manifests under its own
// session-images/ — so it names itself on every session-scoped image url it emits. Same idiom as
// lib/remote-machine-proxy.js's `_localInstanceId`: the identity accessor is read lazily (never at
// module load, so the db is up) and a not-yet-minted identity yields '' — today's machine-blind url.
function _imageOwnerInstanceId() {
  try {
    const identity = require('../../../instance-identity-access').getInstanceIdentity({ required: false });
    return String((identity && identity.instanceId) || '').trim().slice(0, 160);
  } catch {
    return ''; /* expected: identity not minted yet — an empty owner emits today's url, never a wrong one */
  }
}

async function apiSessionMessages(req, res, url) {
  const Protocol = require('../../../conversation-read-protocol');
  const Cursor = require('../../../conversation-page-cursor');
  const sendJson = (statusCode, body, headers = {}) => {
    res.writeHead(statusCode, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const sendBuffer = (statusCode, buffer, headers = {}) => {
    const timing = buffer?.[S._deps._RESPONSE_HISTORY_TIMING];
    const boundedDuration = (value) => Math.max(0,
      Math.round((Number(value) || 0) * 10) / 10);
    const timingHeaders = timing ? {
      'Server-Timing': [
        `ctm_history;dur=${boundedDuration(timing.totalMs)}`,
        `ctm_queue;dur=${boundedDuration(timing.queueMs)}`,
        `ctm_query;dur=${boundedDuration(timing.queryMs)}`,
        `ctm_render;dur=${boundedDuration(timing.renderMs)}`,
      ].join(', '),
      'X-CTM-History-Total-Ms': String(boundedDuration(timing.totalMs)),
    } : {};
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      ...headers,
      ...timingHeaders,
    });
    res.end(buffer);
  };

  const sessionId = String(url.searchParams.get('id') || '').trim();
  const historyHttpCorrelation = S._deps._memdaHistoryHttpCorrelationFromUrl(url);
  if (historyHttpCorrelation) {
    const correlation = historyHttpCorrelation.fields;
    res.setHeader('X-CTM-History-Request-Id', String(correlation.historyRequestId || 0));
    res.setHeader('X-CTM-History-Contract-Version', String(correlation.historyContractVersion || 0));
    res.setHeader('X-CTM-History-Cycle-Id', String(correlation.historyCycleId || 0));
    res.setHeader('X-CTM-History-Mode', correlation.historyMode);
    res.setHeader('X-CTM-History-Cursor', encodeURIComponent(correlation.requestedCursor || ''));
    res.setHeader('X-CTM-History-Requested-Generation', String(correlation.requestedGeneration));
    res.setHeader(
      'X-CTM-History-Requested-Ordering-Generation',
      String(correlation.requestedOrderingGeneration),
    );
    // Controller incarnation echo (same-realm correlation, never an auth/proof claim):
    // emitted ONLY when the request carried the marker own. A valid marker echoes its canonical
    // decimal text; the explicit null sentinel is labeled 'invalid' -- never '0', never empty,
    // never undefined and never an omission. A truly markerless request adds no header at all.
    if (Object.prototype.hasOwnProperty.call(correlation, 'historyControllerInstanceId')) {
      res.setHeader(
        'X-CTM-History-Controller-Instance-Id',
        correlation.historyControllerInstanceId === null
          ? 'invalid'
          : String(correlation.historyControllerInstanceId),
      );
    }
    if (historyHttpCorrelation.error) {
      sendJson(400, {
        ...Protocol.conversationErrorEnvelope({
          status: 'invalid_request', reason: historyHttpCorrelation.error,
        }),
        error: historyHttpCorrelation.error,
        ...correlation,
      });
      return;
    }
  }
  if (!sessionId) {
    sendJson(400, Protocol.conversationErrorEnvelope({
      status: 'invalid_request', reason: 'missing_session_id',
    }));
    return;
  }
  if (!S._deps.SESSION_ID_RE.test(sessionId)) {
    sendJson(400, Protocol.conversationErrorEnvelope({
      status: 'invalid_request', reason: 'invalid_session_id',
    }));
    return;
  }

  const beforeCursor = String(url.searchParams.get('before') || '').trim();
  const afterCursor = String(url.searchParams.get('afterCursor') || '').trim();
  const rangeCursor = String(url.searchParams.get('rangeCursor') || '').trim();
  const cursorInputs = [beforeCursor, afterCursor, rangeCursor].filter(Boolean);
  if (cursorInputs.length > 1) {
    sendJson(400, Protocol.conversationErrorEnvelope({
      status: 'invalid_cursor', reason: 'multiple_cursor_parameters',
    }));
    return;
  }
  const cursorToken = cursorInputs[0] || '';
  const cursorDirection = beforeCursor ? 'older' : (afterCursor ? 'newer' : 'range');
  const paginationMode = url.searchParams.get('mode') === 'turns' ? 'turns' : 'messages';
  let offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10) || 0);
  let exactRange = false;
  let limit = Math.max(1, Math.min(
    Cursor.MAX_PAGE_SIZE,
    parseInt(url.searchParams.get('limit') || '200', 10) || 200,
  ));
  const compactConversation = paginationMode === 'turns'
    && (url.searchParams.get('compact') === 'conversation'
      || url.searchParams.get('conversationCompact') === '1');
  const requestedContract = Number(url.searchParams.get('conversationContract'));
  const conversationContract = requestedContract === 4 ? 4
    : (requestedContract === 3 && process.env.CTM_CONVERSATION_V3 !== '0' ? 3 : 2);

  // A
  // session whose history surface IS the terminal can never own canonical transcript rows, so the v4
  // `no_canonical_source` 503 + `Retry-After: 1` below is a PERMANENT condition mislabeled as
  // temporary, and its import kick retries something that cannot change. Answer the
  // settled empty page instead, and skip the kick. Every other provider keeps today's path byte for
  // byte -- including cursor/gemini, whose `structuredTranscript` is also false but whose import path
  // (cursor's, into session_message_rows) can still fill rows.
  if (conversationContract === 4) {
    const settledEmptyPage = await _settledEmptyPageForCatalog(sessionId);
    if (settledEmptyPage) {
      sendJson(200, settledEmptyPage, { 'Cache-Control': 'no-store' });
      return;
    }
  }

  // A contract-4 client never receives the contract-2 pending envelope: it gets the typed v4 503.
  const sendReaderUnavailable = () => {
    Protocol.logConversationServeRefusal(sessionId, 'canonical_reader_unavailable');
    if (conversationContract === 4) {
      sendJson(503, {
        contractVersion: 4, status: 'error', transient: true, retryAfterMs: 750, reason: 'canonical_reader_unavailable',
      }, { 'Retry-After': '1', 'Cache-Control': 'no-store' });
      return;
    }
    sendJson(200, Protocol.pendingConversationEnvelope({ reason: 'canonical_reader_unavailable' }), { 'Retry-After': '1' });
  };

  S._deps._focusConversationRecovery(sessionId);
  const resolution = S._deps._resolveCanonicalRowSources(sessionId);
  const canonicalSessionId = String(resolution?.canonicalSessionId || sessionId).trim();
  const rowSources = Array.isArray(resolution?.sources) && resolution.sources.length > 0
    ? resolution.sources
    : [{ id: canonicalSessionId, reason: 'canonical-fallback', rank: 1 }];
  // A foreground viewer must never trade a real page for a fabricated pending
  // envelope just because an auxiliary read (exclusions) or one row source's HWM failed.
  // CTM_CONV_FAILSOFT=0 restores today's fail-hard-to-pending semantics byte-for-byte.
  const failSoftEnabled = S._deps._convFailSoftEnabled();
  let exclusionRows;
  let exclusionsDegraded = false;
  try {
    exclusionRows = await S._deps._loadSessionMessageExclusionsOffThread(sessionId);
  } catch {
    if (!failSoftEnabled) {
      sendReaderUnavailable();
      return;
    }
    exclusionRows = S._deps._peekSessionMessageExclusionsMemo(sessionId) || [];
    exclusionsDegraded = true;
    Protocol.logConversationServeRefusal(sessionId, 'exclusions_degraded');
  }

  let selectedRowSource = null;
  let canonicalSourceKnown = false;
  let hwmAttempted = 0;
  let hwmFailed = 0;
  for (const rowSource of rowSources) {
    const rowSourceId = String(rowSource?.id || '').trim();
    if (!rowSourceId) continue;
    hwmAttempted += 1;
    let rowHwm;
    try {
      rowHwm = await S._deps._sessionMessageRowsHwmOffThread(rowSourceId, sessionId, {
        preferRichProjection: true,
        breaker: S._deps._sessionMessagesForegroundBreaker,
      });
    } catch {
      if (!failSoftEnabled) {
        sendReaderUnavailable();
        return;
      }
      hwmFailed += 1;
      Protocol.logConversationServeRefusal(sessionId, 'row_hwm_degraded');
      continue;
    }
    const freshness = S._deps._sessionRowsFreshnessForSource(sessionId, rowSourceId, {
      knownRowCount: Number(rowHwm?.rowCount || 0),
    });
    const sourceKnown = rowSource?.reason !== 'fallback'
      || Number(freshness?.expectedSize || 0) > 0
      || Number(rowHwm?.rowCount || 0) > 0;
    canonicalSourceKnown = canonicalSourceKnown || sourceKnown;
    if (!sourceKnown) continue;
    const isCanonical = rowSource?.isCanonical === true || rowSourceId === canonicalSessionId;
    if (!isCanonical) continue;
    if (!(Number(rowHwm?.rowCount) > 0) && freshness?.fresh !== true) continue;
    selectedRowSource = { rowSource, rowSourceId, rowHwm, freshness };
    break;
  }
  // Only when EVERY attempted source failed does this degrade to the same pending envelope
  // the old unconditional-return-on-first-failure code produced.
  if (!selectedRowSource && failSoftEnabled && hwmAttempted > 0 && hwmFailed === hwmAttempted) {
    sendReaderUnavailable();
    return;
  }

  if (conversationContract === 4 && !selectedRowSource) {
    // Same targeted import the v2/v3 tail triggers, so a source that has no rows yet gets some.
    S._deps._kickUiRowMissImport(sessionId, rowSources, canonicalSourceKnown);
    sendJson(503, {
      contractVersion: 4, status: 'error', transient: true, retryAfterMs: 750,
      reason: 'no_canonical_source',
    }, { 'Retry-After': '1', 'Cache-Control': 'no-store' });
    return;
  }

  if (selectedRowSource) {
    const { rowSourceId, rowHwm, freshness } = selectedRowSource;
    if (freshness?.fresh !== true) {
      const recoverySourceIds = [...new Set(rowSources
        .map((source) => String(source?.id || '').trim())
        .filter(Boolean))].slice(0, 16);
      S._deps._queueConversationCatchUpIfNeeded(
        sessionId,
        freshness,
        'canonical-row-page-stale',
        { sourceIds: recoverySourceIds },
      );
    }
    if (_serveTranscriptConditional(req, res, rowSourceId, rowHwm, url, exclusionRows, freshness, exclusionsDegraded)) return; // 304 before projection on a match
    if (conversationContract === 4) {
      const param = (name) => String(url.searchParams.get(name) || '').trim() || undefined;
      let sessionGenerating = false;
      try {
        sessionGenerating = ['busy', 'running', 'working'].includes(S._deps._standupStatusText(S._deps.getSession(sessionId)));
      } catch {
        /* expected: an unloaded/unknown session is simply not generating */
      }
      // Image manifests live under session-images/<CTM id>/, so the worker is told
      // the CTM id separately from `sessionId: rowSourceId` above and resolves them itself.
      const v4Payload = {
        dbPath: S._deps.dbModule.getDbPath(),
        sessionId: rowSourceId,
        before: param('before'),
        after: param('after'),
        around: param('around'),
        entries: param('entries'),
        limitTurns: Number(url.searchParams.get('limitTurns')) || undefined,
        maxBytes: Number(url.searchParams.get('maxBytes')) || undefined,
        outline: url.searchParams.get('outline') === '1',
        resident: param('resident'),
        sessionGenerating,
        freshness: { fresh: freshness?.fresh === true },
        sessionImagesDir: S._deps.dbModule.SESSION_IMAGES_DIR,
        imageSessionId: sessionId, imageOwnerInstanceId: _imageOwnerInstanceId(), // The answering host names itself on image urls
      };
      let result = await S._deps._buildConversationPageV4OffThread(v4Payload);
      if (result?.error?.code === 'turn_index_missing') {
        // The read-only worker cannot rebuild a missing index: heal on the writer DB, retry once.
        try {
          const healStartedAt = Date.now();
          require('../../../conversation-turn-index').ensureTurnIndex(S._deps.dbModule.getDb(), rowSourceId);
          console.warn(`[conversation-v4] main-thread turn-index heal session=${rowSourceId} ms=${Date.now() - healStartedAt}`);
          result = await S._deps._buildConversationPageV4OffThread(v4Payload);
        } catch (healError) {
          result = { error: { code: 'turn_index_missing', message: String(healError?.message || healError).slice(0, 300) } };
        }
      }
      if (Buffer.isBuffer(result)) {
        const status = String(result[S._deps._RESPONSE_CONTRACT_STATUS] || 'ready');
        const statusCode = status === 'range-invalidated' ? 409 : (status === 'invalid_request' ? 400 : 200);
        sendBuffer(statusCode, result, {
          ..._transcriptPageCacheHeaders(rowSourceId, rowHwm, url, { final: status === 'ready', exclusionRows, exclusionsDegraded }),
          ...(status === 'syncing' ? { 'Retry-After': '1' } : {}),
        });
        return;
      }
      sendJson(503, {
        contractVersion: 4, status: 'error', transient: true, retryAfterMs: 750,
        reason: String(result?.error?.code || 'canonical_reader_unavailable'),
      }, { 'Retry-After': '1', 'Cache-Control': 'no-store' });
      return;
    }
    if (conversationContract === 3) {
      const result = await S._deps._buildSessionMessagesPageResponseFromRowsOffThread({
        contractVersion: 3,
        dbPath: S._deps.dbModule.getDbPath(),
        sessionId,
        sessionImagesDir: S._deps.dbModule.SESSION_IMAGES_DIR, imageOwnerInstanceId: _imageOwnerInstanceId(), // The answering host names itself on image urls
        rowSourceId,
        exclusionRows,
        filterCodexSyntheticBase: S._deps._sessionHasCodexMessageSource(sessionId),
        mode: paginationMode,
        direction: cursorDirection,
        cursor: cursorToken || null,
        limit,
        maxSourceRows: 200,
        compactConversation,
        syncing: freshness?.fresh !== true,
        telemetryReason: 'canonical-row-page-v3',
      });
      if (Buffer.isBuffer(result)) {
        const status = String(result[S._deps._RESPONSE_CONTRACT_STATUS] || 'error');
        require('../../../conversation-range-metrics').recordAuthoritativePage(
          {
            ...(result[S._deps._RESPONSE_CONTRACT_RANGE_METRICS] || { sessionId: rowSourceId, status }),
            ...(result[S._deps._RESPONSE_HISTORY_TIMING] || {}),
            requestId: Number(historyHttpCorrelation?.fields?.historyRequestId) || 0,
          },
        );
        const statusCode = status === 'range-invalidated' ? 409 : (status === 'error' ? 503 : 200);
        const headers = _transcriptPageCacheHeaders(rowSourceId, rowHwm, url, { final: status === 'ready', exclusionRows, exclusionsDegraded });
        if (status === 'upgrading' || status === 'syncing' || status === 'error') headers['Retry-After'] = '1';
        sendBuffer(statusCode, result, headers);
        return;
      }
      Protocol.logConversationServeRefusal(sessionId, 'canonical_reader_unavailable');
      sendJson(503, Protocol.pendingConversationEnvelope({
        reason: 'canonical_reader_unavailable',
      }), { 'Retry-After': '1' });
      return;
    }
    const generation = Math.max(0, Number(rowHwm?.projectionEpoch) || 0);
    const identity = Protocol.canonicalTimelineIdentity(canonicalSessionId, generation);
    if (cursorToken) {
      const validation = Cursor.validateConversationPageCursor(cursorToken, {
        sessionId,
        identity,
        generation,
        mode: paginationMode,
        direction: cursorDirection,
        // Message counts cannot validate turn coordinates. Exact upper-bound
        // validation is repeated by the worker against the requested domain.
        maxOffset: paginationMode === 'messages'
          ? Math.max(0, Number(rowHwm?.rowCount) || 0)
          : undefined,
        allowLegacy: true,
      });
      if (!validation.ok) {
        if (validation.error === 'stale_cursor') {
          sendJson(409, Protocol.staleCursorEnvelope({
            identity,
            generation,
            reason: validation.field || 'timeline',
          }));
        } else {
          sendJson(400, Protocol.conversationErrorEnvelope({
            status: 'invalid_cursor', reason: validation.field || 'invalid_cursor',
          }));
        }
        return;
      }
      offset = validation.cursor.offset;
      if (validation.cursor.version === Cursor.CURSOR_VERSION) {
        limit = validation.cursor.size;
        exactRange = true;
      }
    }
    const observedAt = new Date().toISOString();
    const settled = freshness?.fresh === true;
    const extra = {
      settled,
      catchingUp: !settled,
      cacheFresh: settled,
      readiness: {
        reason: settled ? 'complete' : 'catching_up',
        rowCount: Number(rowHwm.rowCount),
        lagBytes: Math.max(0, Number(freshness?.lagBytes || 0)),
      },
      total_messages: Number(rowHwm.rowCount),
      rowHwm,
      rowSourceId,
      requestedId: sessionId,
      canonicalSessionId,
      observedAt,
      skipStreamTail: true,
      // Additive field: the page still served, but an auxiliary
      // read degraded to last-known-good — never fabricated rows, just a badge hook for
      // the client. Omitted entirely (not `false`) on the healthy path so the
      // shape is byte-identical to the pre-change shape for the common case.
      ...(exclusionsDegraded ? { exclusionsDegraded: true } : {}),
    };
    const result = await S._deps._buildSessionMessagesPageResponseFromRowsOffThread({
      dbPath: S._deps.dbModule.getDbPath(),
      sessionId,
      sessionImagesDir: S._deps.dbModule.SESSION_IMAGES_DIR, imageOwnerInstanceId: _imageOwnerInstanceId(), // The answering host names itself on image urls
      rowSourceId,
      streamEvents: [],
      skipStreamTail: true,
      // Store selection follows the exact HWM snapshot above. Freshness controls
      // settled/catching-up truth, not which store owns that snapshot: choosing v2
      // after a rich HWM was published creates a split 6-row count / 4-row payload.
      // The worker still requires active Memda cutover + v2 coverage + exact count.
      preferRichProjection: true,
      expectedRowCount: Number(rowHwm.rowCount),
      exclusionRows,
      filterCodexSyntheticBase: S._deps._sessionHasCodexMessageSource(sessionId),
      extra,
      publicIdentity: identity,
      cursorContext: {
        sessionId,
        canonicalSessionId,
        identity,
        generation,
      },
      offset,
      limit,
      exactRange,
      allowAuthoritativeEmpty: settled && Number(rowHwm.rowCount) === 0,
      mode: paginationMode,
      compactConversation,
      telemetryReason: 'canonical-row-page',
    });
    if (result === 'empty') selectedRowSource = null;
    if (result?.staleCursor === true) {
      sendJson(409, Protocol.staleCursorEnvelope({
        identity,
        generation,
        reason: result.field || 'offset',
        ...Protocol.resumeHistoryObservationFields(result),
      }));
      return;
    }
    if (Buffer.isBuffer(result)) {
      sendBuffer(200, result, _transcriptPageCacheHeaders(rowSourceId, rowHwm, url, { final: freshness?.fresh === true, exclusionRows, exclusionsDegraded }));
      return;
    }
    if (result !== 'empty') {
      Protocol.logConversationServeRefusal(sessionId, 'canonical_reader_unavailable');
      sendJson(200, Protocol.pendingConversationEnvelope({
        reason: 'canonical_reader_unavailable',
      }), { 'Retry-After': '1' });
      return;
    }
  }

  if (cursorToken) {
    sendJson(409, Protocol.staleCursorEnvelope({ reason: 'canonical_rows_not_ready' }));
    return;
  }

  const sourceIds = S._deps._kickUiRowMissImport(sessionId, rowSources, canonicalSourceKnown);
  const _finalPendingReason = sourceIds.length > 0 ? 'canonical_rows_not_ready' : 'canonical_source_unavailable';
  Protocol.logConversationServeRefusal(sessionId, _finalPendingReason);
  sendJson(200, Protocol.pendingConversationEnvelope({
    source: 'row_import_pending',
    reason: _finalPendingReason,
  }), { 'Retry-After': '1' });
}

// The strong validator for the phone's
// conditional transcript read. It is a PURE function of the row identity the row source published
// (rowHwm, computed off-thread BEFORE projection) plus the request params that shape the response
// body, so "same rows + same query" always hashes to the same ETag and the phone can prove "nothing
// new" with one row-stats read and no projection.
//
// The body-shaping query params, all hashed at their RAW string values (a raw-value change can only
// make the ETag differ, never collide — the safe direction for a 304 decision):
//   id, offset, limit, mode, compact, conversationCompact, conversationContract  -- contract 2/3 page
//   max_messages, max_bytes, before, afterCursor, rangeCursor                     -- contract 2/3 page
//   after, around, entries, limitTurns, maxBytes, outline, resident               -- contract 4 page
// `nocache` (the client's `opts.fresh` hint) is deliberately EXCLUDED: it is a cache-buster hint that
// never changes the body — the same rule this module pins ("does not bypass the validator").
//
// The EXCLUSION SET is part of the body for contract 2 (`lib/conversation-page-v2.js:219`) and
// contract 3 (`lib/conversation-page-v3-projection.js:74`) — hiding/deleting one message changes the
// page while `rowHwm` is unchanged. So the validator folds in `_exclusionSignature(exclusionRows)`;
// contract 4's builder never reads `session_message_exclusions` (its visibility rides the v2 row-store
// generation that `rowHwm` already carries), where the signature is simply inert.
const SESSION_MESSAGES_ETAG_QUERY_PARAMS = Object.freeze([
  'id', 'offset', 'limit', 'mode', 'compact', 'conversationCompact', 'conversationContract',
  'max_messages', 'max_bytes', 'before', 'afterCursor', 'rangeCursor',
  'after', 'around', 'entries', 'limitTurns', 'maxBytes', 'outline', 'resident',
]);

/**
 * A stable digest of the `session_message_exclusions` rows (`{ctm_session_id, role, text_hash,
 * timestamp}`, server/parts/22-load-cursor.js) — the identifying keys of every excluded row, sorted so
 * row order never matters, plus the count. It mirrors `applyExclusions`
 * (lib/session-messages-projection.js:89-100), the ONE filter the v2/v3 builders run: a row with no
 * `text_hash` never hides anything, so it is skipped here too — the signature changes exactly when the
 * visible body can.
 * @param {Array<object>} exclusionRows
 * @returns {string} 20 hex chars ('' for no exclusions)
 */
function _exclusionSignature(exclusionRows) {
  const rows = Array.isArray(exclusionRows) ? exclusionRows : [];
  const keys = [];
  for (const row of rows) {
    const hash = String(row?.text_hash == null ? '' : row.text_hash).trim();
    if (!hash) continue; // inert for the body (applyExclusions skips it) → must not invalidate
    keys.push([
      String(row?.ctm_session_id == null ? '' : row.ctm_session_id).trim(),
      String(row?.role == null ? '' : row.role).trim(),
      hash,
      String(row?.timestamp == null ? '' : row.timestamp).trim(),
    ].join('\u0000'));
  }
  if (keys.length === 0) return '';
  keys.sort();
  const crypto = require('node:crypto');
  return crypto.createHash('sha1').update(JSON.stringify([keys.length, keys])).digest('hex').slice(0, 20);
}

/**
 * `"sm1-<20 hex>"` — a STRONG (non-weak, quoted) ETag, RFC 9110 section 8.8.3.
 * @param {string} rowSourceId the row source that published `rowHwm`
 * @param {{rowCount?:number,maxRowId?:number,maxMessageIndex?:number,rowMaxTimestamp?:string,
 *          projectionEpoch?:number,sourceAuthority?:string}} rowHwm
 * @param {URLSearchParams|Record<string,string>} query the request query
 * @param {{exclusionSig?:string}} [options] `exclusionSig` is the digest from `_exclusionSignature`
 * @returns {string}
 */
function sessionMessagesEtag(rowSourceId, rowHwm, query, { exclusionSig = '' } = {}) {
  const crypto = require('node:crypto');
  const hwm = rowHwm || {};
  const readParam = (name) => {
    if (!query) return '';
    if (typeof query.get === 'function') {
      const value = query.get(name);
      return value == null ? '' : String(value);
    }
    const value = query[name];
    return value == null ? '' : String(value);
  };
  const params = [];
  for (const name of [...SESSION_MESSAGES_ETAG_QUERY_PARAMS].sort()) {
    const value = readParam(name);
    if (value !== '') params.push([name, value]); // absent keys omitted
  }
  const parts = [
    String(rowSourceId == null ? '' : rowSourceId),
    Number(hwm.rowCount) || 0,
    Number(hwm.maxRowId) || 0,
    Number(hwm.maxMessageIndex) || 0,
    String(hwm.rowMaxTimestamp == null ? '' : hwm.rowMaxTimestamp),
    Number(hwm.projectionEpoch) || 0,
    String(hwm.sourceAuthority == null ? '' : hwm.sourceAuthority),
    String(exclusionSig == null ? '' : exclusionSig),
    params,
  ];
  const digest = crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 20);
  return `"sm1-${digest}"`;
}

/**
 * RFC 9110 section 13.1.2 If-None-Match evaluation for one strong ETag. Splits the header on commas,
 * trims each entry, accepts `*` or an EXACT strong match, and IGNORES any `W/`-prefixed (weak) entry
 * — a weak validator never strong-matches. A missing/blank header never matches.
 * @param {string} headerValue the raw `If-None-Match` header
 * @param {string} etag the response ETag
 * @returns {boolean}
 */
function ifNoneMatchMatches(headerValue, etag) {
  return _ifNoneMatchEntry(headerValue, etag) !== null;
}

// The If-None-Match entry that hits `etag`, or null. The listener-boundary compressor
// (lib/http-response-compression.js suffixEtag) re-labels a gzip 200's strong `"x"` as `"x-gzip"`
// (RFC 9110 section 8.8.3.3), so a browser stores and echoes the coded form; both forms hit, exactly as
// lib conditional-json ifNoneMatchHits does. The coded echo must be matched too: without this branch
// the coded form missed and every return answered 200 instead of 304.
function _ifNoneMatchEntry(headerValue, etag) {
  const header = String(headerValue == null ? '' : headerValue);
  const target = String(etag || '');
  if (!header.trim() || !target) return null;
  const coded = target.endsWith('"') ? `${target.slice(0, -1)}-gzip"` : `${target}-gzip`; // = suffixEtag(target, 'gzip') for our strong quoted validator
  for (const raw of header.split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry === '*') return target;
    if (/^W\//i.test(entry)) continue; // expected: a weak entry never strong-matches
    if (entry === target || entry === coded) return entry;
  }
  return null;
}

// The validator for one row source, or null when the source published no REAL row identity
// (no rowHwm, or a rowCount of 0 reached through a freshness fallback), or when the exclusion set
// itself is only the DEGRADED memo fallback (`exclusionsDegraded`): a last-known-good exclusion list
// must never be trusted to prove "nothing was hidden since". A null validator means no `ETag` is
// emitted and If-None-Match is never answered 304.
function _transcriptEtag(rowSourceId, rowHwm, url, exclusionRows, exclusionsDegraded) {
  if (exclusionsDegraded === true) return null;
  return (rowHwm && typeof rowHwm === 'object' && Number(rowHwm.rowCount) > 0)
    ? sessionMessagesEtag(rowSourceId, rowHwm, url.searchParams, { exclusionSig: _exclusionSignature(exclusionRows) })
    : null;
}

// The ONE conditional-read decision, kept OUT of apiSessionMessages so the frozen handler does
// not grow (lint/file-size.config.json ratchet). Answers 304 (no body) and returns true when the
// client's If-None-Match matches the page's validator; otherwise returns false and the caller projects
// as before. Only a FRESH source with a positive row count can answer 304: a stale source must always
// project and return its real status (a not-yet-caught-up page is not a final representation).
function _serveTranscriptConditional(req, res, rowSourceId, rowHwm, url, exclusionRows, freshness, exclusionsDegraded) {
  if (freshness?.fresh !== true) return false;
  const etag = _transcriptEtag(rowSourceId, rowHwm, url, exclusionRows, exclusionsDegraded);
  if (!etag) return false;
  const header = req && req.headers ? (req.headers['if-none-match'] || req.headers['If-None-Match']) : '';
  const matched = _ifNoneMatchEntry(header, etag);
  if (matched === null) return false;
  // The 304 names the validator the client holds (plain or gzip-coded), so its next request and its
  // equal-ETag check keep comparing like with like.
  res.writeHead(304, { ETag: matched, 'Cache-Control': 'private, no-cache' });
  res.end();
  return true;
}

// The cache headers for one response — only a FINAL page (`options.final`) carries the strong
// ETag and `private, no-cache`; a transient page (v3/v4 `syncing`/`upgrading`, a stale v2 page, a
// non-page status) and any page without a validator keeps `no-store`. `options` carries
// `{final, exclusionRows, exclusionsDegraded}`.
function _transcriptPageCacheHeaders(rowSourceId, rowHwm, url, options = {}) {
  const { final, exclusionRows, exclusionsDegraded } = options;
  const etag = final === true ? _transcriptEtag(rowSourceId, rowHwm, url, exclusionRows, exclusionsDegraded) : null;
  return etag
    ? { ETag: etag, 'Cache-Control': 'private, no-cache' }
    : { 'Cache-Control': 'no-store' };
}

function _reportCatalogSettleReadFailure(sessionId, error) {
  if (S._CATALOG_SETTLE_WARNED_SESSION_IDS.has(sessionId)) return;
  if (S._CATALOG_SETTLE_WARNED_SESSION_IDS.size >= _CATALOG_SETTLE_WARN_MAX) return;
  S._CATALOG_SETTLE_WARNED_SESSION_IDS.add(sessionId);
  console.warn(
    '[session-messages] catalog provider read failed; falling through to source resolution: '
    + `${sessionId} ${error?.message || error}`,
  );
}

// Decide whether this session is a PERMANENTLY empty conversation, read the catalog
// provider OFF the main thread (a request-zone main-thread DB op throws CTM_MAIN_DB_REQUEST_FORBIDDEN,
// and the try/catch that swallowed it would make this whole feature dead code in production).
// Returns the settled 200 body, or null to keep today's path. Never throws: an unreadable catalog row
// is a read failure, NOT a "this session cannot have a transcript" verdict.
async function _settledEmptyPageForCatalog(sessionId) {
  let catalog = null;
  try {
    catalog = await S._deps._readSessionCatalogProviderOffThread(sessionId);
  } catch (error) {
    _reportCatalogSettleReadFailure(sessionId, error); // REPORT: fall through to today's path
    return null;
  }
  const catalogProvider = String(catalog?.provider || '').trim().toLowerCase();
  // No provider at all (no catalog row, or one that carries no provider) is likewise not a verdict:
  // only a provider we can name and read a capability record for settles the page.
  if (!catalogProvider) return null;
  const AgentCapabilities = require('../../../agent-capabilities');
  const catalogType = AgentCapabilities.normalizeAgentType(catalogProvider);
  const catalogCaps = catalogType ? AgentCapabilities.getAgentCapabilities(catalogType) : null;
  const catalogAgentSessionCount = Math.max(0, Number(catalog?.agentSessionCount || 0));
  // The verdict is the TERMINAL history surface, never `structuredTranscript === false` --
  // cursor and gemini share that flag but keep their (potentially row-filling) import path. A legacy
  // 'unknown' row (no capability record at all) with no agent session is the backfill shape.
  const cannotHaveTranscript = catalogCaps
    ? catalogCaps.historySurface === 'terminal'
    : (catalogProvider === 'unknown' && catalogAgentSessionCount === 0);
  if (!cannotHaveTranscript) return null;
  return {
    contractVersion: 4,
    status: 'ready',
    turns: [],
    reason: 'no_structured_transcript',
    historySurface: (catalogCaps && catalogCaps.historySurface) || 'terminal',
  };
}

async function _computePromptMessagesFromFreshestSource(sessionId) {
  // The Queue Builder only needs the USER-PROMPT list, not the full conversation
  // timeline. Building the full conversation projection on every prompt fetch
  // does a SQLite read + JSON.parse of the entire cached
  // conversation + transcript-store read + a merge/exclusions pass over the whole
  // message array and blocked the event loop during a
  // Codex "running" burst. The row-level message index
  // already holds user prompts as a bounded, indexed query and is kept fresh by
  // the same importer that powers Conversation/Review. So serve from the index
  // FIRST + the live stream tail. An empty index degrades to that bounded tail
  // while a background import converges; it never reconstructs history in-request.
  // The heavy part (SELECT all user rows + sort + exclusions + sha1-per-prompt
  // summary) runs on the read-pool worker (read-only connection), off the main loop. The 3
  // small INPUTS (sourceIds/exclusions/codex-source) are resolved on the worker too by default
  // (CTM_PROMPT_INDEX_RESOLVE_IN_WORKER) — that cold per-session resolution, stacked across a
  // restore storm, is the apiSessionPrompts freeze. When the flag is off we resolve them here.
  let indexSourceIds = S._deps.CTM_PROMPT_INDEX_RESOLVE_IN_WORKER ? null : S._deps._messageIndexPromptSourceIds(sessionId);
  let indexExclusionRows = S._deps.CTM_PROMPT_INDEX_RESOLVE_IN_WORKER
    ? null
    : await S._deps._loadSessionMessageExclusionsOffThread(sessionId);
  const indexResult = await S._deps._computeUserPromptIndexOffThread(
    sessionId,
    S._deps.CTM_PROMPT_INDEX_RESOLVE_IN_WORKER ? null : {
      sourceIds: indexSourceIds,
      exclusionRows: indexExclusionRows,
      filterCodexSynthetic: S._deps._sessionHasCodexMessageSource(sessionId),
    }
  );
  // The worker echoes the resolved sourceIds back (main still needs them below for the
  // stream-tail merge + deferred placeholder). On a breaker short-circuit / fallback the worker
  // didn't resolve → [] (the deferred list is empty and sourceIds is only a downstream hint there).
  if (indexSourceIds == null) {
    indexSourceIds = Array.isArray(indexResult._resolvedSourceIds) ? indexResult._resolvedSourceIds : [];
  }
  if (indexExclusionRows == null) {
    indexExclusionRows = Array.isArray(indexResult._resolvedExclusionRows)
      ? indexResult._resolvedExclusionRows
      : [];
  }
  const indexMessages = indexResult.messages || [];
  if (indexResult.capped) {
    console.warn(`[prompt-index] sid=${String(sessionId).slice(0, 8)} hit the per-session row ceiling (rowCount=${indexResult.rowCount}) — prompt nav shows the most-recent prompts only (defensive cap, not a data loss).`);
  }
  const indexRowsFreshness = S._deps._promptRowsFreshness(sessionId, indexSourceIds || []);

  if (indexResult._deferred) {
    // Restore storm: the off-thread prompt-index compute was deferred to avoid a main-thread
    // freeze and there's nothing cached to serve. Return an empty, explicitly-deferred result
    // instead of running the heavy timeline projection (multi-MB JSON.parse) on the loop here.
    // Not cached as final (see _loadPromptMessagesFromFreshestSource) → the next poll re-fetches.
    return {
      source: 'deferred',
      promptMessages: [],
      responsePrompts: [],
      promptFingerprint: '',
      lastPromptPreview: '',
      userPromptCount: 0,
      sourceIds: indexSourceIds || [],
      streamTailAdded: 0,
      cacheDetails: {},
      cacheAvailable: false,
      cacheFresh: false,
      indexPromptCount: 0,
      cachePromptCount: 0,
      _deferred: true,
    };
  }

  if (indexMessages.length > 0) {
    if (indexRowsFreshness.fresh !== true) {
      // Fire-and-forget freshness nudge: the index is stale, so schedule the background worker
      // catch-up that makes the NEXT poll fresh. We serve THIS response from the index we already
      // have — so this nudge must not block the response. Previously it ran inline on the request
      // path and did synchronous cold fs (`_resolveAllSessionFiles`) + a throwaway
      // durable transcript-store read whose result we discard — a low-CPU / high-latency I/O wait
      // on the request path. Defer it
      // to a later tick, off the response's critical path, and probe it so [perf-lag] attributes its
      // residual cost by name instead of as `apiSessionPrompts (last completed)`.
      setImmediate(() => {
        S._deps._perfTracker.runSyncProbed('prompts:stale-catchup-schedule', () => {
          S._deps._resolveAllSessionFilesOffThread(sessionId, '', { origin: 'prompt-nudge:stale-index' }).then((filePaths) => {
            if (filePaths.length > 0) {
              return S._deps._catchUpTranscriptStoreForSession(sessionId, filePaths, {
                reason: 'prompt-index-source-stale',
                scheduleOnly: true,
                maxBytesPerFile: S._deps.LARGE_SESSION_TAIL_READ_BYTES,
              });
            }
            return null;
          }).catch(() => {});
        }, { context: () => ({ sid: String(sessionId).slice(0, 8) }) });
      });
    }
    // Post-await sync chunk — the perf-tracker tag set by the parent
    // apiSessionPrompts wrap was cleared at the await above, so without
    // this probe these N-message merge/filter/summary passes log as
    // active op:(unknown). Named here so [perf-lag] and the topOps trail
    // in /api/diagnostics/event-loop can attribute the block.
    return S._deps._perfTracker.runSyncProbed(
      'prompts:index-merge-respond',
      () => {
        // Index hit — the common, hot path. Apply the live stream tail (recent prompts
        // not yet flushed to the index) without touching the conversation cache.
        const durableUserTailKeys = new Set(
          Array.isArray(indexResult.userPromptTailIdentityKeys)
            ? indexResult.userPromptTailIdentityKeys
            : [],
        );
        const merge = S._deps._mergeSessionMessagesWithStreamTail(sessionId, indexMessages, {
          allowEmptyBase: true,
          limit: 200,
          eventFilter: (event) => {
            const message = S._deps.streamEventToMessage(event);
            if (!message || String(message.role || '').trim() !== 'user') return false;
            return !durableUserTailKeys.has(S._deps.promptIdentityKey(message));
          },
        });
        const mergedTailAdded = Math.max(0, (merge.messages || []).length - indexMessages.length);
        const sourceIds = Array.from(new Set([
          ...(indexSourceIds || []),
          ...((merge.identity && merge.identity.conversationSourceIds) || []),
        ]));
        let withTail;
        let sourceSummary;
        let responsePrompts;
        if (mergedTailAdded === 0) {
          // No live prompt beyond the index — reuse the worker's filtered list + summary as-is
          // (zero O(N) work on the main thread). This is the hot path for an active session.
          withTail = indexMessages;
          sourceSummary = { ...indexResult.summary, sourceIds };
          responsePrompts = Array.isArray(indexResult.responsePrompts)
            ? indexResult.responsePrompts
            : [];
        } else {
          // Live prompts pending in the stream tail — fold them in on main (bounded: tail<=200).
          withTail = (S._deps._applySessionMessageExclusionsFromRows(
            sessionId,
            merge.messages,
            indexExclusionRows,
            { codexSynthetic: true },
          ) || [])
            .filter(m => String(m?.role || '').trim() === 'user');
          sourceSummary = S._deps._promptSummaryFromMessages(withTail, sourceIds);
          responsePrompts = sourceSummary.responsePrompts;
        }
        const streamTailAdded = Math.max(0, withTail.length - indexMessages.length);
        // The read-pool summary already counted filtered user prompts. Reuse it
        // instead of reducing the full prompt array again on the main loop.
        const indexPromptCount = Number(indexResult.summary?.userPromptCount || 0);
        const indexFresh = indexRowsFreshness.fresh === true;
        return {
          source: streamTailAdded > 0
            ? S._deps._sourceWithStreamTail(indexFresh ? 'message-index' : 'message-index-stale', streamTailAdded)
            : (indexFresh ? 'message-index' : 'message-index-stale'),
          promptMessages: withTail,
          responsePrompts,
          promptFingerprint: sourceSummary.promptFingerprint,
          lastPromptPreview: sourceSummary.lastPromptPreview,
          userPromptCount: sourceSummary.userPromptCount,
          sourceIds: sourceSummary.sourceIds,
          streamTailAdded,
          cacheDetails: {
            cacheAvailable: true,
            cacheFresh: indexFresh,
            staleSourceIds: indexRowsFreshness.staleSourceIds || [],
            missingSourceIds: indexRowsFreshness.presentSourceIds?.length ? [] : (indexRowsFreshness.sourceIds || []),
          },
          cacheAvailable: true,
          cacheFresh: indexFresh,
          freshness: indexRowsFreshness.state || (indexFresh ? 'fresh' : 'catching_up'),
          indexPromptCount,
          cachePromptCount: 0,
        };
      },
      {
        context: () => ({
          sid: String(sessionId).slice(0, 8),
          indexMessages: indexMessages.length,
        }),
      }
    );
  }

  // Index empty: keep the request bounded to the in-memory stream tail and nudge
  // the importer asynchronously. This is intentionally incomplete for one poll;
  // synchronous discovery or full-history reconstruction would stall every tab.
  setImmediate(() => {
    S._deps._resolveAllSessionFilesOffThread(sessionId, '', { origin: 'prompt-nudge:empty-index' }).then((filePaths) => {
      if (filePaths.length === 0) return null;
      return S._deps._catchUpTranscriptStoreForSession(sessionId, filePaths, {
        reason: 'prompt-index-empty',
        scheduleOnly: true,
        maxBytesPerFile: S._deps.LARGE_SESSION_TAIL_READ_BYTES,
      });
    }).catch(() => {});
  });
  return S._deps._perfTracker.runSyncProbed(
    'prompts:stream-tail-degraded-respond',
    () => {
      const merge = S._deps._mergeSessionMessagesWithStreamTail(sessionId, [], {
        allowEmptyBase: true,
        limit: 200,
        eventFilter: (event) => String(S._deps.streamEventToMessage(event)?.role || '').trim() === 'user',
      });
      const tailMessages = S._deps._applySessionMessageExclusionsFromRows(
        sessionId,
        merge.messages || [],
        indexExclusionRows,
        { codexSynthetic: true },
      ).filter((message) => String(message?.role || '').trim() === 'user');
      const sourceIds = Array.from(new Set([
        ...(indexSourceIds || []),
        ...((merge.identity && merge.identity.conversationSourceIds) || []),
      ]));
      const sourceSummary = S._deps._promptSummaryFromMessages(tailMessages, sourceIds);
      const streamTailAdded = tailMessages.length;

      return {
        source: streamTailAdded > 0 ? 'stream-tail-degraded' : 'deferred',
        promptMessages: tailMessages,
        responsePrompts: sourceSummary.responsePrompts,
        promptFingerprint: sourceSummary.promptFingerprint,
        lastPromptPreview: sourceSummary.lastPromptPreview,
        userPromptCount: sourceSummary.userPromptCount,
        sourceIds: sourceSummary.sourceIds,
        streamTailAdded,
        cacheDetails: { cacheAvailable: false, cacheFresh: false, sourceIds },
        cacheAvailable: false,
        cacheFresh: false,
        indexPromptCount: 0,
        cachePromptCount: 0,
        _deferred: streamTailAdded === 0,
      };
    },
    {
      context: () => ({
        sid: String(sessionId).slice(0, 8),
        streamTailOnly: true,
      }),
    }
  );
}

// The ONE resolver over the merged legacy `s`/`dbRow` fields — the
// ctm_sessions.title (auto or user-renamed), the `/rename` rename_name, and the file-scan's firstMessage
// plus the last_user_content / first_assistant_text columns, so post-compact continuations inherit a
// useful title. A module-scope helper: `_apiRecentSessionsLegacy` is at its own-line ceiling
// (tools/file-size-lint), so the caller's cost is the one assignment line below.
function _legacyRecentTitleView(s, dbRow) {
  return resolveTitleView({
    user_renamed: s.userRenamed ? 1 : 0,
    title: s.aiTitle || s.title || '',
    title_source: dbRow ? dbRow.title_source : '',
    rename_name: dbRow ? dbRow.rename_name : '',
    first_message: s.firstMessage || '',
    last_user_content: dbRow ? dbRow.last_user_content : '',
    first_assistant_text: dbRow ? dbRow.first_assistant_text : '',
  });
}

async function _apiRecentSessionsLegacy(req, res, url, options = {}) {
  const limit = parseInt(url.searchParams.get('limit') || '50', 10);
  const forceRescan = url.searchParams.get('rescan') === '1';
  // Main's cheap registry snapshot for the DB-only projection below — the same input
  // the read-pool op carries, so the legacy and published projections stamp identically. Deliberately
  // read HERE, never in apiRecentSessions (tests/r4-9-recent-sessions-caps.test.js:144 pins that
  // handler body to a pure published-buffer lookup).
  const machineTags = S._deps.remoteMachineCatalog.machineTagInputs();

  // First access after (a cold) boot: seed the in-memory cache from the persisted snapshot so this
  // request serves the last good list immediately instead of an empty one. It's marked stale, so
  // the SWR path below still kicks an off-thread rebuild to refresh it.
  if (!S._deps._recentSessionsPersistLoaded) {
    S._deps._recentSessionsPersistLoaded = true;
    if (!S._deps._recentSessionsCache) S._deps._loadPersistedRecentSessionsCache();
  }

  const now = Date.now();
  let recentSessions;
  let recentSessionsStale = false;
  if (S._deps._recentSessionsCache && (now - S._deps._recentSessionsCacheTime) < S._deps._RECENT_SESSIONS_CACHE_TTL && !forceRescan) {
    recentSessions = S._deps._recentSessionsCache;
  } else if (!forceRescan) {
    recentSessionsStale = true;
    if (S._deps._recentSessionsCache && S._deps._recentSessionsCache.length > 0) {
      // Stale-while-revalidate: hand back the last good value now (no multi-second
      // getAllSessionsData scan on the request path) and refresh in the background.
      recentSessions = S._deps._recentSessionsCache;
      S._deps._scheduleRecentSessionsRebuild();
    } else if (S._deps._inRestoreStorm()) {
      // Restore storm + cold cache: do NOT run the getAllSessionsData build on the request
      // (main) thread — that's the freeze we're eliminating. Serve an empty list now and
      // kick the off-thread rebuild; the UI re-polls and fills within a couple seconds.
      recentSessions = [];
      S._deps._scheduleRecentSessionsRebuild();
    } else {
      // Cold/empty cache outside the restore-storm window. The synchronous getAllSessionsData
      // build is fast warm but can be very slow on cold cloud-sync; running it on the request path
      // blocks the event loop, which both truncates this response ("No sessions found") AND can
      // trip the restart watchdog — turning a slow boot into a freeze→restart→cold loop. NEVER
      // build on the request path: serve whatever we have (stale or empty) and FORCE an off-thread
      // rebuild (bypassing the breaker, since an empty cache must keep trying). The UI re-polls and
      // the list fills once the read-pool finishes — off the main thread, no freeze.
      recentSessions = (Array.isArray(S._deps._recentSessionsCache) && S._deps._recentSessionsCache.length > 0)
        ? S._deps._recentSessionsCache
        : [];
      S._deps._scheduleRecentSessionsRebuild({ force: true });
    }
  } else {
    recentSessionsStale = true;
    recentSessions = Array.isArray(S._deps._recentSessionsCache) ? S._deps._recentSessionsCache : [];
    S._deps._scheduleRecentSessionsFullRescan(limit);
  }

  // Serve the cached serialized body when every stamped input is unchanged (see the cache
  // definition for the key contract). Placed AFTER the SWR branch above so its rebuild-scheduling
  // side effects still fire on every poll.
  const _serializeCacheOn = S._deps.CTM_RECENT_SERIALIZE_CACHE_ENABLED && !forceRescan && !options.catalogDegraded;
  const _serializeKey = _serializeCacheOn
    ? `${limit}|${S._deps._recentSessionsCacheTime}|${S._deps._recentSessionRowsMapCache.at}|${S._deps._starredIdsCacheAt}|${recentSessionsStale ? 1 : 0}`
    : '';
  if (_serializeCacheOn && S._deps._recentSessionsSerializedCache
      && S._deps._recentSessionsSerializedCache.key === _serializeKey
      && (now - S._deps._recentSessionsSerializedCache.at) < S._deps._RECENT_SERIALIZE_CACHE_TTL_MS) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Recent-Cache': 'hit' });
    res.end(S._deps._recentSessionsSerializedCache.buffer);
    return;
  }

  // Work on a shallow copy so title/mapping enrichment does not mutate the cache.
  let result = recentSessions.map(s => ({ ...s }));

  // Merge titles, stars, and CTM -> agent mappings from the canonical
  // ctm_sessions + agent_sessions catalog.
  let sessionsMap = {};
  let allSessionRows = [];
  // Reuse the by-id lookup cached from the SAME getAllSessionsData rows the list build/rebuild
  // already fetched (avoids a second main-thread catalog query on every poll — the per-poll
  // double-query that showed as the residual getAllSessionsData main runs during the storm).
  const _mapFresh = S._deps._recentSessionRowsMapCache.map && (now - S._deps._recentSessionRowsMapCache.at) < S._deps._RECENT_SESSIONS_CACHE_TTL;
  if (result.length === 0) {
    // Nothing to enrich (e.g. the storm served an empty list while the off-thread rebuild
    // runs) — skip the catalog query entirely rather than build a lookup for zero sessions.
    sessionsMap = _mapFresh ? S._deps._recentSessionRowsMapCache.map : {};
    allSessionRows = _mapFresh ? (S._deps._recentSessionRowsMapCache.rows || []) : [];
  } else if (_mapFresh) {
    sessionsMap = S._deps._recentSessionRowsMapCache.map;
    allSessionRows = S._deps._recentSessionRowsMapCache.rows || [];
  } else {
    // Enrichment is optional presentation data. Keep the last published lookup and refresh it
    // off-thread; a cold exact catalog query here blocked the request loop.
    sessionsMap = S._deps._recentSessionRowsMapCache.map || {};
    allSessionRows = S._deps._recentSessionRowsMapCache.rows || [];
    S._deps._scheduleRecentSessionsRebuild({ force: true });
  }

  // Filter: remove scanned sessions whose DB row was deleted by ghost prevention.
  // Small/empty files without a DB entry are ghosts or abandoned stubs.
  result = result.filter(s => {
    if (S._deps._isProviderChildAgentRow(s)) return false;
    const dbRow = sessionsMap[s.sessionId];
    if (S._deps._isProviderChildSessionRow(dbRow)) return false;
    if (dbRow) return true; // Has a DB entry → keep
    // No DB entry. Check if this file was intentionally cleaned up (not just missing).
    // A session without a DB row but WITH a JSONL file on disk was cleaned up by ghost prevention.
    // Keep it only if it's a substantial session (>2KB, has user messages) — small/empty files
    // without DB entries are ghosts or abandoned stubs.
    if (s.fileSize > 2048 || s.userMsgCount > 0) return true;
    return false;
  });

  const existingSessionIds = new Set(result.map(s => s.sessionId));
  const dbOnlyRows = allSessionRows.filter((row) => !S._deps._isProviderChildSessionRow(row)
    && !existingSessionIds.has(row.id)
    && !S._deps.dbRowAgentSessionIds(row).some((id) => existingSessionIds.has(id)));
  const fileStats = await S._deps._mainTranscriptReads.statPaths(S._deps._recentTranscriptPathsForRows(dbOnlyRows));
  if (!fileStats || [...fileStats.values()].some((st) => st.state === 'error')) recentSessionsStale = true;

  for (const s of result) {
    const dbRow = sessionsMap[s.sessionId];
    if (dbRow && dbRow.title) {
      s.aiTitle = dbRow.title;
      s.userRenamed = !!dbRow.user_renamed;
      if (s.userRenamed) s.title = dbRow.title;
    }
    if (dbRow) {
      s.userMsgCount = S._deps.maxUserMsgCount(s.userMsgCount, dbRow.user_msg_count);
      s.lastMessageAt = dbRow.last_message_at || s.lastMessageAt || '';
      s.lastActivityAt = s.lastMessageAt || s.lastActivityAt || '';
      s.titleSource = dbRow.title_source || '';
      s.titleStatus = dbRow.title_status || '';
      s.titleStatusReason = dbRow.title_status_reason || '';
      s.titleUpdatedAt = dbRow.title_updated_at || '';
    }
    // Carry starred flag from sessions table
    if (dbRow) s.starred = !!dbRow.starred;
    // Carry dual-ID mapping so frontend can resolve in both directions
    if (dbRow) {
      const agentSessions = S._deps._apiAgentSessionsFromDbRow(dbRow, { useFileStats: false });
      if (agentSessions.length > 0) s.agentSessions = agentSessions;
      if (dbRow.agent_session_id && dbRow.agent_session_id !== dbRow.id) {
        s.agentSessionId = dbRow.agent_session_id;
      }
      const agentSessionIds = S._deps.dbRowAgentSessionIds(dbRow);
      if (agentSessionIds.length > 0) s.agentSessionIds = agentSessionIds;
      if (dbRow.id !== s.sessionId) {
        // s.sessionId is the JSONL file ID; dbRow.id is the CTM tab ID
        s.provisionalId = dbRow.id;
      }
    }
    // Surface the multi-tier title fallback (ported from the public upstream
    // claude-code-history-viewer). The ONE resolver blends ctm_sessions.title
    // (auto or user-renamed), rename_name from a /rename command, and the file-scan's
    // firstMessage + the last_user_content / first_assistant_text columns so post-compact
    // continuations inherit a useful title — and it is also the payload's `titleView`.
    s.titleView = _legacyRecentTitleView(s, dbRow);
    s.displayTitle = s.titleView.text;
    s.renameName = (dbRow && dbRow.rename_name) || '';
    S._deps.sessionEmpty.applyRecentSessionEmptyState(s, dbRow);
  }

  // Include DB-only sessions only when they are backed by canonical session
  // identity, or explicitly preserved by the user. Auto-title/import caches are
  // not session identity and must not float into the recent timeline.
  for (const row of allSessionRows) {
    if (S._deps._isProviderChildSessionRow(row)) continue;
    if (existingSessionIds.has(row.id)) continue;
    if (S._deps.dbRowAgentSessionIds(row).some(agentId => existingSessionIds.has(agentId))) continue;
    const session = S._deps._recentSessionFromDbRow(row, { fileStats, machineTags });
    if (!S._deps._shouldIncludeDbOnlyRecentSession(row, session, fileStats)) continue;
    result.push(session);
    existingSessionIds.add(row.id);
  }

  result = S._deps._dedupeRecentSessionsByCanonicalId(result);

  // Tag all sessions with current hostname
  for (const s of result) s.hostname = S._deps.HOSTNAME;

  result.sort((a, b) => S._deps._recentSessionActivityMs(b) - S._deps._recentSessionActivityMs(a));

  // Slice to limit, but ensure starred/pinned sessions are always included
  let sliced = result.slice(0, limit);
  try {
    const slicedIds = new Set(sliced.map(s => s.sessionId));
    // Starred sessions from sessions table
    const starredRows = S._deps._getCachedStarredSessionIds();
    const starredSet = new Set();
    for (const r of starredRows) {
      starredSet.add(r.id);
      if (r.agent_session_id) starredSet.add(r.agent_session_id);
    }
    // Legacy: also check ui_pinned_sessions setting
    const pinnedIds = S._deps._controlSnapshot.getSetting('ui_pinned_sessions', []);
    if (Array.isArray(pinnedIds)) {
      for (const pid of pinnedIds) starredSet.add(pid);
    }
    for (const s of result) {
      if (!slicedIds.has(s.sessionId) && (starredSet.has(s.sessionId) || s.starred)) {
        sliced.push(s);
        slicedIds.add(s.sessionId);
      }
    }
  } catch (e) { console.error('[recent-sessions] starred filter error:', e.message); }

  // Include the last project where the user intentionally created a session
  // so the frontend can auto-select it as the default project filter
  let lastActiveProject = null;
  try { lastActiveProject = S._deps._controlSnapshot.getSetting('last_active_project', null); } catch (e) { console.error('[recent-sessions] getSetting error:', e.message); }

  // Probed serialize (was an unprobed multi-hundred-KB stringify → `(unknown)` blocks)
  // + populate the serialized-response cache for the next poll.
  const _serializedBody = S._deps._perfTracker.runSyncProbed('apiRecentSessions:serialize',
    () => Buffer.from(JSON.stringify({
      sessions: sliced,
      lastActiveProject,
      stale: recentSessionsStale || !!options.catalogDegraded,
      catalogDegraded: !!options.catalogDegraded,
    }), 'utf8'),
    { context: () => ({ sessions: sliced.length }) });
  if (_serializeCacheOn) {
    S._deps._recentSessionsSerializedCache = { key: _serializeKey, at: Date.now(), buffer: _serializedBody };
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(_serializedBody);
}

function normalizeOwnerFilter(value) {
  const owner = String(value == null ? '' : value).trim();
  return { ok: S.OWNER_FILTER_VALUES.includes(owner), owner };
}

// The owner a catalog row names — the same projection mapRecentSessionRow adds
// (lib/recent-catalog-query.js). A row that never went through that projection still answers
// from the raw columns, so the search path never depends on which of the two produced it.
function catalogRowOwner(row) {
  if (!row) return '';
  if (row.ownerInstanceId !== undefined && row.ownerInstanceId !== null) {
    return String(row.ownerInstanceId).trim();
  }
  return String(row.execution_host_instance_id || row.current_owner_instance_id || '').trim();
}

/**
 * Project `ownerInstanceId` onto every search result and, when `ownerLocalIds` is
 * given, drop the rows it proves foreign — an UNKNOWN owner (`''`) is always kept, so a row that
 * predates ownership stamping can never vanish from a box's answer.
 * @param {object[]} rows fused search results
 * @param {{ownerLocalIds?:Iterable<string>|null, ownerFor?:(row)=>string}} opts
 */
function applyOwnerFilterToSearchResults(rows, { ownerLocalIds = null, ownerFor = null } = {}) {
  const localIds = ownerLocalIds ? new Set(ownerLocalIds) : null;
  const resolve = typeof ownerFor === 'function' ? ownerFor : () => '';
  const projected = (Array.isArray(rows) ? rows : []).map((row) => ({
    ...row,
    ownerInstanceId: String(resolve(row) || '').trim(),
  }));
  return localIds
    ? projected.filter((row) => !row.ownerInstanceId || localIds.has(row.ownerInstanceId))
    : projected;
}

// The ids that count as THIS host's: the accessor the server's recent-catalog call site uses, so
// both surfaces filter against one truth. `_deps.getInstanceIdentity` wins when the seam injects it
// (that is how this module gets server state, and it is what lets a unit test stub it).
function _localOwnerInstanceIds() {
  const accessor = typeof S._deps?.getInstanceIdentity === 'function'
    ? S._deps.getInstanceIdentity
    : require('../../../instance-identity-access').getInstanceIdentity;
  try {
    const lineage = accessor({ required: false })?.lineage;
    // Fail OPEN: with no identity yet this box cannot tell its rows from copies, so it serves them
    // unfiltered rather than as "owns nothing" (which would silently hide every owned hit). The
    // hub's merge still drops rows owned by its own lineage.
    return lineage && lineage.size ? new Set(lineage) : null;
  } catch (e) {
    // HANDLE: an identity that cannot be derived serves the search unfiltered, never fails it.
    console.error('[search] owner filter: instance identity unavailable, serving unfiltered:', e?.message || e);
    return null;
  }
}
exports.configure = configure;
exports.apiSessionMessages = apiSessionMessages;
exports.sessionMessagesEtag = sessionMessagesEtag;
exports.ifNoneMatchMatches = ifNoneMatchMatches;
exports._reportCatalogSettleReadFailure = _reportCatalogSettleReadFailure;
exports._settledEmptyPageForCatalog = _settledEmptyPageForCatalog;
exports._computePromptMessagesFromFreshestSource = _computePromptMessagesFromFreshestSource;
exports._apiRecentSessionsLegacy = _apiRecentSessionsLegacy;
exports.normalizeOwnerFilter = normalizeOwnerFilter;
exports.catalogRowOwner = catalogRowOwner;
exports.applyOwnerFilterToSearchResults = applyOwnerFilterToSearchResults;
exports._localOwnerInstanceIds = _localOwnerInstanceIds;
