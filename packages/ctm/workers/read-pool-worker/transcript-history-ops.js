'use strict';

// Transcript parsing, session metadata and stored history reads.
// The worker supplies its live read handles, transfer helpers and cancellation callbacks.
// This module owns no database connection, worker state or additional cache.

async function runTranscriptReadOp(op, payload, task, {
  _assertTaskLive,
  _hasTable,
  _isTaskCancelled,
  _readonlyDb,
  _readonlyRoutedDb,
  _transferBuffer,
  _transferJson,
  _usesConversationV2,
  transcriptSource,
}) {
  switch (op) {
    case 'parseJsonlTail': {
      // Bounded (≤~1MB) tail read+parse of a live agent JSONL OFF the main loop — the
      // apiSessionMessages durable-tail reconcile (lagging importer on an actively-written
      // session). On the primary's cold pages the 1MB read+parse faulted in synchronously and
      // blocked the loop; the worker absorbs it. Same lib parser as the on-main path
      // (_parseJsonlTailIntoMessages, self-detects codex) → parity by construction. Fail-open.
      const { _parseJsonlTailIntoMessages } = require("../../lib/jsonl-conversation-parser");
      const out = [];
      try { _parseJsonlTailIntoMessages(payload.path, payload.size, out, { maxBytes: payload.maxBytes }); }
      catch { /* fail-open: empty tail → caller serves the row page unchanged */ }
      return _transferJson({ messages: out });
    }

    case 'loadAgentSessionsCompact': {
      // R4-7: jsonl-reconciliation's map build SELECTed EVERY agent_sessions row synchronously
      // on main each run (4392ms last-completed). Same compact projection, readonly connection.
      const d = _readonlyRoutedDb(payload.dbPath);
      if (!_hasTable(d, 'agent_sessions')) return _transferJson({ rows: [] });
      const rows = d.prepare(
        'SELECT agent_session_id, ctm_session_id, file_size, modified_at, compact_bak_size FROM agent_sessions'
      ).all();
      return _transferJson({ rows });
    }

    case 'parseSessionMetaBatch': {
      const { parseSessionMetaBatch } = require("../../lib/claude-observation-read-op");
      const db = payload.dbPath !== undefined ? _readonlyRoutedDb(payload.dbPath) : null;
      return _transferJson(await parseSessionMetaBatch(payload, db, () => _assertTaskLive(task)));
    }

    case 'getSessionIdentitiesCompact': {
      const { getSessionIdentitiesCompact } = require("../../lib/transcript-read-ops");
      return _transferJson(await getSessionIdentitiesCompact(payload, _readonlyRoutedDb(payload.dbPath), () => _assertTaskLive(task)));
    }

    case 'findSessionTextMentions': {
      // E2 of the terminal-link session read grant: does this session's stored text name the
      // linked path? Readonly connection, bounded to 4 needles / 8 rows (lib/transcript-read-ops.js).
      const { findSessionTextMentions } = require("../../lib/transcript-read-ops");
      return _transferJson(findSessionTextMentions(payload, _readonlyRoutedDb(payload.dbPath), () => _assertTaskLive(task)));
    }

    case 'restoreInterruptionTail': {
      // R4-3(a): the 2MB tail read + up to 400 JSON.parse calls restore-interruption-detector.js
      // does per session during restore, off the main loop. Reuses the EXACT SAME
      // `_private._readJsonlTail` the synchronous path uses — parity by construction. The pure
      // decision (detectRestoreInterruptionFromEntries) stays on main; only the read moves here.
      const { _private } = require("../../lib/restore-interruption-detector");
      const tail = _private._readJsonlTail(payload.path, { tailBytes: payload.tailBytes });
      return _transferJson(tail);
    }

    case 'parseTranscriptDelta': {
      // Near-realtime import Phase 3: parse a session-log tail into ingest-shaped messages
      // OFF the db-owner writer thread. Reads the durable cursor from a readonly connection,
      // parses [cursor, EOF) (bounded by payload.maxBytes), and returns the delta; the caller
      // applies it on the db-owner via ingestJsonlFile({ preParsed }) whose cursor CAS refuses
      // the delta if anything else ingested this file in between. Fail-open: any error →
      // { error } and the caller falls back to the reconciler path.
      const ts = require("../../lib/transcript-store");
      try {
        const d = _readonlyDb(payload.dbPath);
        const win = ts.resolveTranscriptParseWindow(d, {
          filePath: payload.filePath,
        });
        if (!win) return _transferJson({ skipped: 'no-file' }); if (win.deferred) return _transferJson({ deferred: true, deferredReason: win.deferredReason, resetReason: win.resetReason });
        if (win.noNewBytes) return _transferJson({ noNewBytes: true, fromOffset: win.fromOffset });
        const delta = ts.parseTranscriptTail({
          filePath: payload.filePath,
          provider: payload.provider,
          maxBytes: payload.maxBytes,
          fromOffset: win.fromOffset,
          fromPartialLine: win.fromPartialLine,
          trimLeadingPartial: win.trimLeadingPartial,
          seedBytes: require("../../lib/resume-lineage").seedSkipFor(d, payload.filePath)?.seedBytes || 0,
          shouldCancel: () => _isTaskCancelled(task),
          deadline: task?.deadline || 0,
          // Live sessions ingest mostly through THIS path, so the delta must carry the artifact
          // refs its dropped tool rows named; the db-owner apply (ingestJsonlFile({ preParsed })) records
          // them in the same transaction as the batch. Gated on the same flag as that write, so an off
          // ledger collects nothing here. The refs ride the framed JSON reply like any other field.
          collectArtifactRefs: require("../../lib/storage/session-artifacts-store").sessionArtifactsEnabled(),
        });
        return _transferJson({ delta });
      } catch (e) {
        return _transferJson({ error: e && e.message });
      }
    }

    case 'loadTranscriptMessagesBounded': {
      // The `transcript-store:bounded-fallback` read (server.js _loadTranscriptStoreMessagesForSession),
      // off the main loop. It is "bounded" to maxRows, but bounding ROWS is not bounding WORK: on cold
      // pages the ORDER BY still faults in and sorts the matched set, and a live profile of the primary
      // attributed 26.8s of main-loop time across 9 calls (max 8.9s single block) to it. Same shared
      // lib/transcript-store.loadTranscriptMessages the on-main last-resort fallback uses (parity by
      // construction) — only the connection differs (this worker's readonly handle). LIGHT: bounded
      // ≤maxRows result on the latency-sensitive messages path, so it stays out of HEAVY_OPS.
      const ts = require("../../lib/transcript-store");
      const d = _readonlyDb(payload.dbPath);
      // A db that has never ingested a transcript has no table to read; the on-main path would
      // create it and return [] — same observable result, without a DDL attempt on a readonly conn.
      if (!_hasTable(d, 'transcript_events')) return _transferJson({ messages: [] });
      const messages = ts.loadTranscriptMessages(d, payload.ids || [], { maxRows: payload.maxRows });
      return _transferJson({ messages });
    }

    case 'loadMemdaCtmHistory': {
      // COLD-REBUILD of a Memda session's display store OFF the main loop. readMemdaCtmHistory
      // does readFileSync(whole JSONL) + per-line JSON.parse + tree projection — ~0.5-1.2s for a
      // ~100MB session, which on the main loop froze the "Rehydrating Memda session history"
      // rehydrate. Same lib parser as the on-main path → byte-identical projection. The caller
      // serves this once and persists it into session_message_rows (under the canonical ctm id);
      // subsequent loads serve from rows and never reach here. The projected array uses framed
      // transfer so the client never structured-clones it or JSON.parses more than 64KB at once.
      const { readMemdaCtmHistory } = require("../../lib/memda-ctm-history");
      const history = readMemdaCtmHistory(payload.path) || [];
      return _transferJson(history);
    }

    case 'readMemdaPendingPermissions': {
      const { findPendingMemdaPermissionInFiles } = require("../../lib/memda-ctm-history");
      const items = Array.isArray(payload.items) ? payload.items.slice(0, 256) : [];
      const rows = items.map((item) => {
        const paths = [...new Set((Array.isArray(item?.paths) ? item.paths : [])
          .map((value) => String(value || '').trim()).filter(Boolean))].slice(0, 256);
        const existingPaths = paths.filter((filePath) => {
          return transcriptSource.statTranscriptSync(filePath).exists;
        });
        const pending = existingPaths.length > 0
          ? (findPendingMemdaPermissionInFiles(existingPaths) || null)
          : null;
        return { sessionId: String(item?.sessionId || ''), pending };
      });
      return _transferJson({ rows });
    }

    case 'extractMemdaRuntimeDiagnostics': {
      const filePath = String(payload.path || '').trim();
      let found = false;
      found = !!filePath && transcriptSource.statTranscriptSync(filePath).exists;
      if (!found) return _transferJson({ found: false, diagnostics: null });
      const { extractMemdaRuntimeDiagnostics } = require("../../lib/memda-ctm-history");
      return _transferJson({
        found: true,
        diagnostics: extractMemdaRuntimeDiagnostics(filePath, { limit: payload.limit }),
      });
    }

    case 'loadMemdaTurnContext': {
      const { buildMemdaTurnContextProjection } = require("../../lib/memda-turn-context-projection");
      return _transferJson(buildMemdaTurnContextProjection(payload.path, {
        parentUuid: payload.parentUuid || null,
      }));
    }
  }
  throw new Error(`Unsupported transcript-history operation: ${op}`);
}

async function runTranscriptHistoryOp(op, payload, task, {
  _assertTaskLive,
  _hasTable,
  _isTaskCancelled,
  _readonlyDb,
  _readonlyRoutedDb,
  _transferBuffer,
  _transferJson,
  _usesConversationV2,
  transcriptSource,
}) {
  switch (op) {

    case 'getSessionMessagesPage': {
      // Build a bounded Conversation/Review message page OFF the main loop. The COUNT(*) over
      // ALL rows for `total` + the candidate-turn scan + the page SELECT fault in cold pages
      // synchronously — measured blocking the primary loop up to 6.2s (apiSessionMessages
      // perf-lag). Compute is trivial warm (~ms): it is cold-page I/O, so the worker absorbs
      // the fault. Same shared module + built-in turn-start predicate as the main-thread path
      // (parity by construction). The predicate equals server.js _isSessionMessagesTurnStart,
      // which is the only production predicate passed to the turn page.
      const smp = require("../../lib/session-messages-page");
      const d = _readonlyDb(payload.dbPath);
      const opts = {
        sessionId: payload.sessionId,
        offset: payload.offset || 0,
        limit: payload.limit || 50,
        preferRichProjection: payload.preferRichProjection === true,
        expectedRowCount: payload.expectedRowCount,
      };
      return _transferJson(
        payload.mode === 'turns' ? smp.getMessagesTurnPage(d, opts) : smp.getMessagesPage(d, opts),
      );
    }

    case 'getSessionMessagesHwm': {
      const smp = require("../../lib/session-messages-page");
      return _transferJson(smp.getMessagesHwm(_readonlyDb(payload.dbPath), {
        sessionId: payload.sessionId,
        preferRichProjection: payload.preferRichProjection === true,
      }));
    }

    case 'getSessionMessageFullContent': {
      const d = _readonlyDb(payload.dbPath);
      if (_usesConversationV2(d, payload.sessionId)) return _transferJson({ found: false });
      if (!_hasTable(d, 'session_message_rows')) return _transferJson({ found: false });
      const row = d.prepare(`
        SELECT ctm_session_id, message_index, message_uuid, role, text, timestamp, meta,
               source_path, byte_start, byte_end, content_overflow
          FROM session_message_rows
         WHERE ctm_session_id = ? AND message_index = ?
         LIMIT 1
      `).get(String(payload.sessionId || ''), Number(payload.messageIndex));
      if (!row) {
        return _transferJson({ found: false });
      }
      if (Number(row.content_overflow || 0) !== 1) {
        const { messageRowToObject } = require("../../lib/session-messages-page");
        return _transferJson({
          found: true,
          message: messageRowToObject(row, { maxInlineBytes: Number.MAX_SAFE_INTEGER }),
        });
      }
      if (!row.source_path || !(Number(row.byte_end) > Number(row.byte_start))) {
        return _transferJson({ found: false });
      }
      const { hydratePageMessages } = require("../../lib/jsonl-range-reader");
      const hydrated = hydratePageMessages([{
        ...row,
        jsonl_path: row.source_path,
      }], []);
      const message = hydrated.find(item => item?.role === row.role && item?.timestamp === row.timestamp)
        || hydrated.find(item => item?.role === row.role)
        || hydrated[0]
        || null;
      if (!message) return _transferJson({ found: false });
      return _transferJson({
        found: true,
        message: {
          role: message.role || row.role,
          text: message.text ?? message.content ?? '',
          timestamp: message.timestamp || row.timestamp || '',
        },
      });
    }

    case 'getSessionMessagesArray': {
      // Full non-paginated row materialize (SELECT all rows + row→object map) OFF the main loop.
      // For a 14k-19k-msg session this read faults in cold pages synchronously and was a multi-
      // second `(unknown)`/getSessionMessagesArray block in the live CPU profile. Same shared
      // lib + readonly conn as getSessionMessagesPage → byte-identical to the on-main path.
      // Returns framed bytes so the large array is reconstructed in yielding, sub-64KB parses.
      const smp = require("../../lib/session-messages-page");
      const d = _readonlyDb(payload.dbPath);
      const messages = smp.getMessagesArray(d, { sessionId: payload.sessionId, maxOutputBytes: task?.maxOutputBytes });
      return _transferJson(messages);
    }

    case 'readRuntimeThreadHistory': {
      // apiSessionMessages' live-turn history path, OFF the main loop. The old inline db.js path
      // ran `SELECT * FROM ctm_runtime_events WHERE ctm_session_id=? AND id>? LIMIT 5000` (~4,150
      // rows/session and growing every turn) + a JSON.parse per row + buildThreadHistory on the
      // MAIN THREAD, every Conversation poll — measured 26-105ms per poll and apiSessionMessages
      // ops of 1.8-3.5s in the live CPU profile. The adapter below hands the shared
      // lib/runtime-events-read reader (readonly conn) to lib/runtime-session-history so the
      // SELECT, parse, AND thread-history projection are byte-identical to the on-main path —
      // parity by construction. Result may be null (no usable runtime history) — that's a valid,
      // JSON-transferable value, not an error.
      const runtimeEventsRead = require("../../lib/runtime-events-read");
      const { readRuntimeThreadHistory } = require("../../lib/runtime-session-history");
      const d = _readonlyDb(payload.dbPath);
      const adapter = { listRuntimeEvents: (id, opts) => runtimeEventsRead.listRuntimeEvents(d, id, opts) };
      const result = readRuntimeThreadHistory(adapter, payload.sessionId, {
        includeSystem: false,
        limit: payload.limit || 5000,
      });
      return _transferJson(result);
    }

    case 'getSessionMessagesRecent': {
      const smp = require("../../lib/session-messages-page");
      const d = _readonlyDb(payload.dbPath);
      return _transferJson(smp.getMessagesRecent(d, {
        sessionId: payload.sessionId,
        limit: payload.limit,
      }));
    }

    case 'getSessionTimelineSummary': {
      const d = _readonlyDb(payload.dbPath);
      const { buildStandupTimelineSummary } = require("../../lib/session-timeline-summary");
      return _transferJson(buildStandupTimelineSummary(d, {
        sessionId: payload.sessionId,
        recentLimit: payload.recentLimit,
        canonicalSessionId: payload.canonicalSessionId,
        sourceIds: payload.sourceIds,
        turnCount: payload.turnCount,
        maxOutputBytes: task?.maxOutputBytes,
      }));
    }

    case 'getCanonicalConversationResponse': {
      const smp = require("../../lib/session-messages-page");
      const d = _readonlyDb(payload.dbPath);
      // Thread the op's declared byte bound so getCanonicalConversation's row read is bounded
      // (see getSessionMessagesArray above). Without it a giant session OOM'd this worker.
      const conversation = smp.getCanonicalConversation(d, { sessionId: payload.sessionId, maxOutputBytes: task?.maxOutputBytes });
      return _transferBuffer(conversation ? JSON.stringify(conversation) : '');
    }

    case 'getSessionRowMetadata': {
      // Memda rehydration already has an in-memory row cursor for availability.
      // Read only the metadata row here; never materialize canonical rows on main.
      const smp = require("../../lib/session-messages-page");
      const d = _readonlyDb(payload.dbPath);
      return _transferJson(smp.getCanonicalConversationMeta(d, { sessionId: payload.sessionId }));
    }
  }
  throw new Error(`Unsupported transcript-history operation: ${op}`);
}

module.exports = { runTranscriptReadOp, runTranscriptHistoryOp };
