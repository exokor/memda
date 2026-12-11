'use strict';

// Canonical HTTP V2 conversation page producer (the worker's
// `buildSessionMessagesPageResponseFromRows` case), extracted intact.
//
// This module owns the V2 snapshot transaction and its adaptive serializer. The worker keeps
// the readonly DB opening, the awaited image-manifest acquisition, the contract-v3 branch and
// the transferable-buffer mechanism: this module returns { body, metadata } (or the old plain
// empty/stale sentinel) and never transfers bytes, never converts a throw into an error
// envelope, and never parses on main.
//
// Module-load order is preserved: session-messages-page then session-messages-projection, the
// same order (and the same point, before any DB/image work) the worker's case prefix used.
//
// This adds ONE optional, own-field observation to that producer: a served
// `historyViewProof` on an eligible completed page, or a target `resumeHistoryViewProof` on an
// eligible stale sentinel, read through the existing getter on this same handle and inside this same
// candidate transaction. Ordinary context-less calls keep their exact old fields and bytes.

const smp = require('./session-messages-page');
const proj = require('./session-messages-projection');
const { _hasTable } = require('./read-pool-schema-statement');
const { captureHistoryReaderContext } = require('./read-pool-history-context');
const { readHistoryViewProof } = require('./history-view-proof-reader');
const { createErrorSink } = require('./error-sink');

const HISTORY_VIEW = 'conversation-v2';
const HISTORY_VIEW_OBSERVATION_SCOPE = 'history-view-observation';
const NAMESPACE_READ_FAILED = 'namespace_read_failed';
// This module had no sink of its own; the optional namespace getter is the one thing it
// absorbs, reported through the existing standard factory -- never a new diagnostic channel, an
// injected callback or a client-visible raw error.
const errorSink = createErrorSink({ name: 'conversation-page-v2' });

function _selfBoundedJsonPage(buildPage, requestedLimit, targetBytes = 20 * 1024 * 1024) {
  const requested = Math.max(1, Number(requestedLimit || 50));
  let effectiveLimit = requested;
  while (true) {
    const value = buildPage(effectiveLimit);
    if (value?.empty) return value;
    const protocolFieldDrops = Array.isArray(value?.protocolFieldDrops)
      ? value.protocolFieldDrops.slice()
      : [];
    if (value && Object.hasOwn(value, 'protocolFieldDrops')) delete value.protocolFieldDrops;
    if (effectiveLimit < requested) {
      value.pageShrunk = true;
      value.effectiveLimit = effectiveLimit;
    }
    const buffer = Buffer.from(JSON.stringify(value), 'utf8');
    if (buffer.byteLength <= targetBytes || effectiveLimit <= 5) {
      const metadata = {
        settled: typeof value?.settled === 'boolean' ? value.settled : null,
        protocolFieldDrops,
      };
      // The FINAL candidate's own reserved fields reach its metadata through one explicit
      // conditional copy per literal name -- never an unconditional `undefined` key, never an
      // enumeration of arbitrary result fields. Body and metadata therefore come from the SAME
      // already-serialized value, and no DB read happens after the candidate transaction returned.
      if (value && Object.hasOwn(value, 'historyViewProof')) metadata.historyViewProof = value.historyViewProof;
      if (value && Object.hasOwn(value, 'resumeHistoryViewProof')) metadata.resumeHistoryViewProof = value.resumeHistoryViewProof;
      if (value && Object.hasOwn(value, 'historyViewProofError')) metadata.historyViewProofError = value.historyViewProofError;
      if (value && Object.hasOwn(value, 'resumeHistoryViewProofError')) metadata.resumeHistoryViewProofError = value.resumeHistoryViewProofError;
      return { body: buffer, metadata };
    }
    effectiveLimit = Math.max(5, Math.floor(effectiveLimit / 2));
  }
}

// `payload` is the worker request plus its already-acquired `imageManifests`. The optional third
// argument is the worker module's OWN private bootstrap identity -- captured from
// `workerData`, never read from a payload field, so a forged request cannot stand in for it.
function runWorkerOp(db, payload = {}, historyReaderContext = null) {
  const imageManifests = payload.imageManifests || null;
  // Capture the boot identity and the raw SQL subject exactly ONCE, before any SQL: the SAME locals
  // drive every adaptive attempt, so a caller that mutates its payload mid-read (or forges a boot
  // field) cannot move either. The requested `payload.sessionId` keeps its existing
  // display/recovery bindings untouched, and an invalid subject leaves the namespace unqualified
  // rather than rewriting the query.
  const readerBoot = captureHistoryReaderContext(historyReaderContext);
  const rowSourceId = payload.rowSourceId;
  const readerContext = readerBoot && typeof rowSourceId === 'string' && /\S/.test(rowSourceId)
    ? Object.freeze({
      serverBootId: readerBoot.serverBootId, canonicalSessionId: rowSourceId, view: HISTORY_VIEW,
    })
    : null;

  // The ONE observation step. It runs on the SAME handle while the candidate's own
  // transaction is still live, after the content it annotates is composed. It catches ONLY the
  // optional getter: a lost snapshot rethrows the identical Error (never reopened, never replaced by
  // a later owned COMMIT), and any other getter fault keeps the content/status and publishes the
  // fixed marker through this module's standard sink. Ordinary unqualified reads write no marker.
  const observeProof = (value, field, errorField, eligible) => {
    // An absent/invalid BOOT is the only "no annotation at all" case. A valid boot with an
    // unqualified SQL subject still reports its own null: the getter is guarded by the reader
    // context WITHIN this step, so readHistoryViewProof is never called with a null context and the
    // raw subject is never coerced, trimmed or replaced by an alias.
    if (!readerBoot) return value;
    let proof = null;
    if (eligible && readerContext) {
      try {
        proof = readHistoryViewProof(db, readerContext).proof;
      } catch (error) {
        if (db.inTransaction !== true) throw error;
        errorSink.report(HISTORY_VIEW_OBSERVATION_SCOPE, error);
        value[field] = null;
        value[errorField] = NAMESPACE_READ_FAILED;
        return value;
      }
    }
    value[field] = proof;
    return value;
  };

  // Stale sentinels: the namespace is a REPLACEMENT observation for the actual v2 selection, so only
  // that selection may carry a DTO; anything else keeps the old sentinel plus an own null.
  const observeTarget = (sentinel, selection) => observeProof(
    sentinel, 'resumeHistoryViewProof', 'resumeHistoryViewProofError',
    selection?.sourceAuthority === 'v2',
  );

  // A completed response qualifies only from the actual v2 selection, an ok/degraded status, no
  // live merge consumption and no caller `messages` override. Zero visible growth is never evidence.
  const observeServed = (response, selection, hasMessagesOverride) => observeProof(
    response, 'historyViewProof', 'historyViewProofError',
    selection?.sourceAuthority === 'v2'
      && (response?.result?.status === 'ok' || response?.result?.status === 'degraded')
      && response.streamEventCount === 0
      && hasMessagesOverride !== true,
  );

  const buildSnapshotPage = db.transaction((effectiveLimit) => {
    // The page and the ACTUAL selection are two halves of ONE existing read decision.
    const selected = payload.mode === 'turns'
      ? smp.getMessagesTurnPageWithSelection(db, {
        sessionId: rowSourceId, offset: payload.offset, limit: effectiveLimit,
        requestedLimit: payload.limit,
        exactRange: payload.exactRange === true,
        preferRichProjection: payload.preferRichProjection === true,
        expectedRowCount: payload.expectedRowCount,
      })
      : smp.getMessagesPageWithSelection(db, {
        sessionId: rowSourceId, offset: payload.offset, limit: effectiveLimit,
        requestedLimit: payload.limit,
        exactRange: payload.exactRange === true,
        preferRichProjection: payload.preferRichProjection === true,
        expectedRowCount: payload.expectedRowCount,
      });
    let page = selected.page;
    const selection = selected.selection;
    if (page?.readSourceMismatch === true) {
      return observeTarget(
        { empty: true, staleCursor: true, staleField: 'read_source' }, selection,
      );
    }
    // A conversation cursor must be fenced against the generation of the
    // selected store. Activated Memda v2 and structured views are two
    // projections of one cutover generation, exposed by sourceGeneration.
    // Generic session_message_rows pages continue to use their projection
    // epoch. Comparing a Memda view to that unrelated rows epoch caused an
    // initial page with no cursor to loop on 409 forever.
    if (payload.cursorContext) {
      let selectedGeneration = Number(page?.sourceGeneration);
      if (!Number.isFinite(selectedGeneration)) {
        selectedGeneration = 0;
        if (_hasTable(db, 'conversation_projection_state')) {
          selectedGeneration = Number(db.prepare(
            'SELECT projection_epoch FROM conversation_projection_state WHERE ctm_session_id = ?'
          ).get(payload.sessionId || payload.rowSourceId)?.projection_epoch || 0);
        }
      }
      if (selectedGeneration !== Number(payload.cursorContext.generation || 0)) {
        return observeTarget(
          { empty: true, staleCursor: true, staleField: 'generation' }, selection,
        );
      }
    }
    const baseMessages = Array.isArray(page?.messages) ? page.messages : [];
    const returnedUnits = payload.mode === 'turns'
      ? Number(page?.turn_count || 0)
      : baseMessages.length;
    if (payload.exactRange === true
        && (page?.exact_range_complete === false || returnedUnits !== effectiveLimit)) {
      return observeTarget({ empty: true, staleCursor: true }, selection);
    }
    if (baseMessages.length === 0 && Number(page?.total || 0) === 0
        && payload.allowAuthoritativeEmpty !== true) return { empty: true };
    if (payload.cursorContext) {
      page = require('./conversation-page-cursor').addConversationPageCursors(page, {
        sessionId: payload.cursorContext.sessionId,
        identity: payload.cursorContext.identity,
        generation: payload.cursorContext.generation,
        mode: payload.mode,
        offset: payload.offset,
        limit: effectiveLimit,
        rangeOffset: page.range_offset,
      });
    }
    const filterCodexSynthetic = payload.filterCodexSyntheticBase === true
      || baseMessages.some((msg) => String(
        msg && (msg.provider || (msg.metadata && msg.metadata.provider)) || '',
      ).trim().toLowerCase() === 'codex');
    const pageMeta = { ...page };
    delete pageMeta.messages;
    const recoveryState = require('./conversation-import-diagnostics')
      .readConversationRecoveryState(db, payload.sessionId || payload.rowSourceId);
    if (recoveryState.backfill !== 'done' || recoveryState.reindex) {
      pageMeta.recoveryState = recoveryState;
    }
    // The history-reader composition facade runs the SAME projection body and also
    // returns the caller-extra `messages` override flag. The producer passes the caller's ORIGINAL
    // `extra` (never a pre-copy, never a proxied one) and disqualifies the page from namespace
    // authority on that captured Boolean -- read from the ACTUAL composed extra, so a self-deleting
    // getter that supplied the override stays unqualified.
    const projected = proj.buildHistoryReaderPaginatedPageResponse({
      baseMessages,
      streamEvents: payload.streamEvents || [],
      skipStreamTail: payload.skipStreamTail === true,
      exclusionRows: payload.exclusionRows || [],
      filterCodexSynthetic,
      imageManifests,
      pageMeta,
      extra: payload.extra || {},
      publicIdentity: payload.publicIdentity || null,
      compactConversation: payload.compactConversation === true,
      maxMessages: payload.maxMessages,
      maxBytes: payload.maxBytes,
      includeMemdaTurns: payload.includeMemdaTurns === true,
    });
    const hasMessagesOverride = projected.hasMessagesOverride;
    let response = projected.response;
    if (process.env.NODE_TEST_CONTEXT && payload.protocolTestDropField) {
      delete response[String(payload.protocolTestDropField)];
    }
    const protocol = require('./conversation-read-protocol');
    const fieldDrops = protocol.missingConversationEnvelopeFields(response);
    response = protocol.ensureV2ConversationEnvelope(response, {
      source: 'session_message_rows', recordDrops: false,
    });
    if (fieldDrops.length) response.protocolFieldDrops = fieldDrops;
    // Legacy parity: a caller extra that sets a truthy `empty` composes a SENTINEL, and
    // _selfBoundedJsonPage's original `if (value?.empty) return value` shortcut returns it as the op
    // result -- so it is never annotated here (no proof/error, no identity SQL, no metadata, no body
    // parse), while its own `empty`/content/status stay exactly as composed.
    if (response?.empty) return response;
    // Composed while this candidate's snapshot is still live; the getter is the last read here and
    // nothing queries the DB after the callback returns.
    return observeServed(response, selection, hasMessagesOverride);
  });
  const responseTargetBytes = process.env.NODE_TEST_CONTEXT
    ? Number(payload.responseTargetBytes) || undefined
    : undefined;
  return _selfBoundedJsonPage(
    (effectiveLimit) => buildSnapshotPage(effectiveLimit),
    payload.limit,
    responseTargetBytes,
  );
}

module.exports = { runWorkerOp };
