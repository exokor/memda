'use strict';

// Conversation read contract v4 (conversation-view turn-addressed history).
//
// Pages are WHOLE TURNS selected through the per-session turn index
// (lib/conversation-turn-index.js); a turn is never split across pages. The stored rows are
// unchanged: this module folds them at read time and bounds each page by bytes.
// The envelope and cursor formats are the fixed wire contract.
//
// Cursors
//   turnCursor    `${first_position_key}|${turn_id}` optionally followed by `|${generation}`.
//                 Position keys never contain '|'. A cursor whose embedded generation differs
//                 from conversation_session_generation_v2.generation answers 409
//                 range-invalidated (`reprimeAround` = ordinal of the oldest resident turn, from
//                 the request's `resident` hint, else 0). A cursor without the third segment is
//                 accepted unfenced. Emitted cursors always carry the generation.
//   entriesCursor `${turn_id}|${first_elided_position_key}` (for elided middles).
//
// Every TurnRecord carries `firstPositionKey` and `cursor` (the same format as olderCursor /
// newerCursor), so the cursor of ANY turn is a valid `before=` / `after=` edge: a client never
// needs ordinals (which shift when a backfill inserts older turns) to address an edge.
//
// Folding, per turn, over visible rows in (position_key, stable_key) order:
//   - reasoning_hidden rows are never serialized; they are counted into the next `answer`
//     entry's hiddenReasoningCount (trailing leftovers go to the last answer; a turn with hidden
//     rows and no answer carries turn.hiddenReasoningCount).
//   - consecutive assistant_final/assistant_progress rows fold into one `answer` entry (text
//     joined by "\n\n", stableKeys[] in order). A run is chunked at MAX_FOLD_ROWS rows or
//     MAX_FOLD_BYTES text bytes so a very long run stays elidable; the LAST answer entry of the
//     turn is final:true, the others final:false.
//   - context_note / assistant_reasoning / assistant_context_summary stay one entry each.
//   - user_prompt rows: the index's prompt row becomes turn.prompt; any other user_prompt row in
//     the turn is kept as a context_note. activity_summary rows are not part of the contract and
//     are not serialized.
//   - turn.prompt.image_refs: the existing timestamp matcher is run over the SESSION-GLOBAL
//     visible image-token user_prompt rows and its result attached to the matching turn.prompt;
//     absent unless the request carries manifests.
//   - assistant_progress_summary rows (a failed/stopped/blocked Memda turn's terminal notice,
//     written by lib/memda-jsonl-reasoning-fold.js) become a NON-elidable Entry
//     `{ kind:'notice', stableKey, text, createdAtMs, status? }`. `text` / `status` come from
//     presentV2Row (`[Memda <status>] <detail>` -> detail + status); an unlabelled row is a
//     notice with the raw text and no status.
//   - prompt.automation (read time): a prompt whose
//     text exactly matches one CTM itself typed into the PTY (an exact hash join against the
//     submission ledger, lib/automated-submission-index.js) gains `automation = { source,
//     messageId, sender }`. The stored row keeps its own provenance and nothing else changes;
//     with no index wired (or no match, or the flag off) the field is simply absent.
//
// Namespace observation
//   buildConversationPageV4(db, opts, historyReaderContext) and runWorkerOp(db, payload, context)
//   take an OPTIONAL THIRD argument: the caller's immutable bootstrap identity
//   (`{ serverBootId }`), captured through lib/read-pool-history-context.js exactly ONCE, before
//   any SQL. It is the ONLY input that can make the builder run the persisted-namespace getter
//   (lib/history-view-proof-reader.js) -- never opts, a request payload, a status/diagnostic
//   observation or an inherited/accessor lookalike. A missing/invalid context keeps the exact
//   pre-observation body/metadata shape and prepares no identity SQL.
//   The getter runs on the SAME handle and the SAME caller-owned (owned deferred or borrowed)
//   snapshot as the content, AFTER an eligible page/entries response has been built, and adds ONE
//   own conditional field: `historyViewProof` (the frozen eight-scalar DTO, or null for a
//   missing/transitional namespace) on a served page/entries response, or
//   `resumeHistoryViewProof` on a range-invalidated target. Invalid-request and thrown outcomes
//   keep their old shape and mint nothing.
//   A fault in that optional getter is the ONLY failure absorbed here: content/status stay, the
//   field becomes an own null plus `historyViewProofError` (or `resumeHistoryViewProofError`) =
//   'namespace_read_failed', and the ORIGINAL Error is reported through this module's existing
//   error sink under scope 'history-view-observation'. If the caller's snapshot is already gone
//   (db.inTransaction !== true) the fault is rethrown unchanged instead -- no transaction is
//   reopened and no owned COMMIT may replace it. Content/cursor/transaction faults keep their
//   unchanged old throw path.
//   This is persisted-namespace syntax for the bytes actually read: not source completeness,
//   canonical-source selection, authorization or continuation permission.

const { Buffer } = require('node:buffer');
const TurnIndex = require('./conversation-turn-index');
const { presentV2Row } = require('./memda-v2-row-presentation');
const { classifySqliteError } = require('./sqlite-driver');
const { withMemdaHistoryReadSnapshot } = require('./memda-history-read-snapshot');
const { captureHistoryReaderContext } = require('./read-pool-history-context');
const { readHistoryViewProof } = require('./history-view-proof-reader');
const { createErrorSink } = require('./error-sink');
const { imageRefsByPromptKey } = require('./session-image-refs');
const { wiredAutomationHit } = require('./automated-submission-index');

const CONTRACT_VERSION = 4;
const DEFAULT_LIMIT_TURNS = 12;
const MAX_LIMIT_TURNS = 50;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_FOLD_ROWS = 64;
const MAX_FOLD_BYTES = 32 * 1024;
const LEGACY_SUMMARY_CAP = 8192; // rows capped before the 65,536 raise and not yet backfilled
const TRUNCATION_MARKER = '[…truncated]';
const TURN_OVERHEAD_BYTES = 256;
const ENVELOPE_OVERHEAD_BYTES = 512;
const HISTORY_VIEW = 'conversation-v4';
const HISTORY_VIEW_OBSERVATION_SCOPE = 'history-view-observation';
const NAMESPACE_READ_FAILED = 'namespace_read_failed';
const errorSink = createErrorSink({ name: 'conversation-page-v4' });

class InvalidRequest extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

function _invalid(reason) {
  return { contractVersion: CONTRACT_VERSION, status: 'invalid_request', reason };
}

function _indexMissing(db, sessionId) {
  try {
    if (db.prepare('SELECT 1 FROM conversation_turn_index_v2 WHERE session_id = ? LIMIT 1').get(sessionId)) return false;
  } catch {
    /* expected: the index table is absent before v31; treat as missing */
  }
  return !!db.prepare(
    'SELECT 1 FROM conversation_item_placement_v2 WHERE session_id = ? AND visible = 1 LIMIT 1',
  ).get(sessionId);
}

function _readGeneration(db, sessionId) {
  try {
    const row = db.prepare(
      'SELECT CAST(generation AS TEXT) AS generation FROM conversation_session_generation_v2 WHERE session_id = ?',
    ).get(sessionId);
    return String(row ? row.generation : 2);
  } catch (err) {
    // Only the missing-table case defaults; BUSY / corrupt must surface, not fence every cursor.
    if (classifySqliteError(err) !== 'sqlite_missing_relation') throw err;
    /* expected: the generation table is absent on a pre-v2 database; 2 is its column default */
    return '2';
  }
}

function _turnCursor(turn, generation) {
  return `${turn.firstPositionKey}|${turn.turnId}|${generation}`;
}

function _parseTurnCursor(token) {
  const parts = String(token || '').split('|');
  if (parts.length < 2 || parts.length > 3 || !parts[0] || !parts[1]) throw new InvalidRequest('invalid_cursor');
  return { edge: { positionKey: parts[0], turnId: parts[1] }, generation: parts.length === 3 ? parts[2] : null };
}

function _parseEntriesCursor(token) {
  const at = String(token || '').lastIndexOf('|');
  if (at <= 0 || at === token.length - 1) throw new InvalidRequest('invalid_entries_cursor');
  return { turnId: token.slice(0, at), positionKey: token.slice(at + 1) };
}

const _ROWS_SQL = `
  SELECT i.stable_key AS stable_key, i.kind AS kind, i.provenance AS provenance, i.text AS text,
         i.model AS model, i.created_at_ms AS created_at_ms, p.position_key AS position_key
    FROM conversation_text_items_v2 i
    JOIN conversation_item_placement_v2 p
      ON p.session_id = i.session_id AND p.stable_key = i.stable_key
   WHERE i.session_id = ? AND i.turn_id = ? AND p.visible = 1
     AND p.position_key >= ? AND p.position_key <= ?
   ORDER BY p.position_key ASC, i.stable_key ASC
`;

const _ANSWER_KINDS = new Set(['assistant_final', 'assistant_progress']);

// Every visible image-token user_prompt row of the row source (session-global, not page-local —
// by design), keyed for the timestamp matcher by lib/session-image-refs.js.
const IMAGE_PROMPTS_SQL = `
  SELECT i.stable_key AS stable_key, i.text AS text, i.created_at_ms AS created_at_ms
    FROM conversation_text_items_v2 i
    JOIN conversation_item_placement_v2 p
      ON p.session_id = i.session_id AND p.stable_key = i.stable_key
   WHERE i.session_id = ? AND i.kind = 'user_prompt' AND p.visible = 1
     AND instr(i.text, '[Image #') > 0
`;

function _sized(entry, positionKey, elidable) {
  return { entry, positionKey, elidable, bytes: Buffer.byteLength(JSON.stringify(entry), 'utf8') };
}

// Fold one turn's rows into { prompt, items: [{entry, positionKey, elidable, bytes}], hidden }.
function _foldTurn(rows, turn) {
  let prompt = null;
  const items = [];
  let pendingHidden = 0;
  let totalHidden = 0;
  let run = null; // the open answer entry
  let runBytes = 0;
  let lastAnswer = null;

  const closeRun = () => { run = null; runBytes = 0; };
  for (const row of rows) {
    const kind = row.kind;
    if (kind === 'reasoning_hidden') { pendingHidden += 1; totalHidden += 1; continue; }
    if (kind === 'user_prompt' && row.stable_key === turn.promptStableKey && !prompt) {
      closeRun();
      prompt = {
        stableKey: row.stable_key, text: row.text, createdAtMs: Number(row.created_at_ms),
        provenance: row.provenance || 'human',
      };
      continue;
    }
    if (_ANSWER_KINDS.has(kind)) {
      const size = Buffer.byteLength(row.text, 'utf8');
      if (run && (run.stableKeys.length >= MAX_FOLD_ROWS || runBytes + size > MAX_FOLD_BYTES)) closeRun();
      if (!run) {
        run = {
          kind: 'answer', stableKeys: [], text: '', createdAtMs: Number(row.created_at_ms),
          final: false, hiddenReasoningCount: 0,
        };
        if (row.model) run.model = row.model;
        run.parts = [];
        const item = { entry: run, positionKey: row.position_key, elidable: true, bytes: 0 };
        items.push(item);
        lastAnswer = item;
      }
      if (!run.model && row.model) run.model = row.model;
      run.stableKeys.push(row.stable_key);
      run.parts.push(row.text);
      runBytes += size;
      run.hiddenReasoningCount += pendingHidden;
      pendingHidden = 0;
      continue;
    }
    closeRun();
    if (kind === 'assistant_reasoning') {
      items.push(_sized({
        kind: 'assistant_reasoning', stableKey: row.stable_key, text: row.text, createdAtMs: Number(row.created_at_ms),
      }, row.position_key, true));
    } else if (kind === 'assistant_context_summary') {
      items.push(_sized({
        kind: 'assistant_context_summary', stableKey: row.stable_key, text: row.text,
        truncated: row.text.endsWith(TRUNCATION_MARKER) || row.text.length === LEGACY_SUMMARY_CAP,
        createdAtMs: Number(row.created_at_ms),
      }, row.position_key, false));
    } else if (kind === 'context_note' || kind === 'user_prompt') {
      items.push(_sized({
        kind: 'context_note', stableKey: row.stable_key, provenance: row.provenance || '',
        text: row.text, createdAtMs: Number(row.created_at_ms),
      }, row.position_key, false));
    }
    else if (kind === 'assistant_progress_summary') {
      const presented = presentV2Row({ kind, text: row.text });
      const entry = { kind: 'notice', stableKey: row.stable_key, text: presented.text, createdAtMs: Number(row.created_at_ms) };
      if (presented.metadata && presented.metadata.terminal) entry.status = presented.metadata.terminal.status;
      items.push(_sized(entry, row.position_key, false));
    }
    // activity_summary: not part of the contract.
  }
  for (const item of items) {
    const entry = item.entry;
    if (entry.kind === 'answer') {
      entry.text = entry.parts.join('\n\n');
      delete entry.parts;
    }
  }
  if (lastAnswer) {
    lastAnswer.entry.final = true;
    lastAnswer.entry.hiddenReasoningCount += pendingHidden;
    pendingHidden = 0;
    lastAnswer.elidable = false;
  }
  for (const item of items) if (!item.bytes) item.bytes = Buffer.byteLength(JSON.stringify(item.entry), 'utf8');
  return { prompt, items, hiddenLeftover: lastAnswer ? 0 : totalHidden };
}

function _loadTurn(db, sessionId, turn) {
  const rows = db.prepare(_ROWS_SQL).all(sessionId, turn.turnId, turn.firstPositionKey, turn.lastPositionKey);
  const folded = _foldTurn(rows, turn);
  // Read time: mark the prompt CTM itself typed, without touching what was stored.
  const automation = folded.prompt ? wiredAutomationHit(sessionId, folded.prompt.text) : null;
  if (automation) folded.prompt.automation = automation;
  return folded;
}

function _elidedNote(items) {
  const bytes = items.reduce((sum, item) => sum + item.bytes, 0);
  return { count: items.length, bytes };
}

function buildConversationPageV4(db, opts = {}, historyReaderContext = null) {
  const {
    sessionId, before, after, around, entries,
    limitTurns, maxBytes, outline = false, freshness, generation: generationOverride,
    sessionGenerating = false, resident, imageManifests = null,
  } = opts;
  const id = String(sessionId || '').trim();
  // Capture the optional third argument exactly ONCE, through the existing descriptor-safe leaf
  // and before ANY SQL. A caller that later mutates (or forges) its own object cannot move it.
  const readerBootId = captureHistoryReaderContext(historyReaderContext);
  if (!id) return _invalid('missing_session_id');
  try {
    const options = {
      before, after, around, entries, outline, freshness, generationOverride, sessionGenerating, resident,
      imageManifests,
      limitTurns: Math.max(1, Math.min(MAX_LIMIT_TURNS, Math.floor(Number(limitTurns)) || DEFAULT_LIMIT_TURNS)),
      maxBytes: Math.max(1, Math.floor(Number(maxBytes)) || DEFAULT_MAX_BYTES),
    };
    return _buildSnapshot(db, { sessionId: id, options, readerContext: _getterReaderContext(readerBootId, id) });
  } catch (err) {
    if (err instanceof InvalidRequest) return _invalid(err.reason);
    throw err;
  }
}

// The getter context, built ONCE from the captured boot, the builder's own trimmed session id and
// the constant view. Read only through own data descriptors by the getter itself.
function _getterReaderContext(readerBootId, sessionId) {
  if (!readerBootId) return null;
  return Object.freeze({ serverBootId: readerBootId.serverBootId, canonicalSessionId: sessionId, view: HISTORY_VIEW });
}

// Compose the OPTIONAL namespace getter with the response _build already produced: same handle,
// same caller-owned snapshot, and only after an eligible response exists. The page, its status,
// its content and its cursors are never altered by this step -- it only gains one own conditional
// field. Every content/cursor/transaction fault keeps its unchanged old throw path.
function _observeHistoryView(db, page, readerContext) {
  if (!readerContext) return page;
  const invalidated = page.status === 'range-invalidated';
  const served = invalidated || page.status == null || page.status === 'ready' || page.status === 'syncing';
  if (!served) return page;
  const field = invalidated ? 'resumeHistoryViewProof' : 'historyViewProof';
  const errorField = invalidated ? 'resumeHistoryViewProofError' : 'historyViewProofError';
  let proof;
  try {
    proof = readHistoryViewProof(db, readerContext).proof;
  } catch (error) {
    // The getter is the only optional read absorbed here, and only while the caller's snapshot is
    // still live. A lost snapshot is not an observation failure: rethrow the SAME Error, never
    // reopen a transaction, and never let a later owned COMMIT replace the original fault.
    if (db.inTransaction !== true) throw error;
    errorSink.report(HISTORY_VIEW_OBSERVATION_SCOPE, error);
    page[field] = null;
    page[errorField] = NAMESPACE_READ_FAILED;
    return page;
  }
  page[field] = proof;
  return page;
}

function _build(db, sessionId, o) {
  const modes = [o.before, o.after, o.around, o.entries].filter((v) => v != null && String(v) !== '');
  if (modes.length > 1) throw new InvalidRequest('multiple_cursor_parameters');
  if (db.readonly === true && _indexMissing(db, sessionId)) {
    // A read-only handle cannot rebuild; the route heals on the writer DB and retries once.
    throw Object.assign(new Error('turn index missing for a session with visible rows'), { code: 'turn_index_missing' });
  }
  TurnIndex.ensureTurnIndex(db, sessionId);

  if (o.entries != null && String(o.entries) !== '') {
    const cursor = _parseEntriesCursor(String(o.entries));
    const turn = TurnIndex.selectTurnsAround(db, sessionId, { turnId: cursor.turnId }, 0)[0];
    if (!turn) throw new InvalidRequest('unknown_turn');
    const folded = _loadTurn(db, sessionId, turn);
    return {
      contractVersion: CONTRACT_VERSION,
      turnId: turn.turnId,
      entries: folded.items
        .filter((item) => item.elidable && item.positionKey >= cursor.positionKey)
        .map((item) => item.entry),
    };
  }

  const generation = o.generationOverride != null ? String(o.generationOverride) : _readGeneration(db, sessionId);
  const fence = (token) => {
    const parsed = _parseTurnCursor(token);
    if (parsed.generation != null && parsed.generation !== generation) {
      const hint = Number(o.resident);
      return {
        stale: {
          contractVersion: CONTRACT_VERSION, status: 'range-invalidated', generation,
          reprimeAround: Number.isInteger(hint) && hint >= 0 ? hint : 0,
        },
      };
    }
    return { edge: parsed.edge };
  };

  let turns;
  if (o.around != null && String(o.around) !== '') {
    const ref = /^\d+$/.test(String(o.around)) ? { ordinal: Number(o.around) } : { turnId: String(o.around) };
    turns = TurnIndex.selectTurnsAround(db, sessionId, ref, Math.floor(o.limitTurns / 2));
    if (!turns.length) throw new InvalidRequest('around_not_found');
  } else if (o.before != null && String(o.before) !== '') {
    const f = fence(String(o.before));
    if (f.stale) return f.stale;
    turns = TurnIndex.selectTurnsBefore(db, sessionId, f.edge, o.limitTurns);
  } else if (o.after != null && String(o.after) !== '') {
    const f = fence(String(o.after));
    if (f.stale) return f.stale;
    turns = TurnIndex.selectTurnsAfter(db, sessionId, f.edge, o.limitTurns);
  } else {
    turns = TurnIndex.selectTurnsBefore(db, sessionId, null, o.limitTurns);
  }

  // One query for both counts: all turns, and the human-prompt ones the resume card names.
  const counts = db.prepare("SELECT count(*) AS n, COALESCE(sum(kind = 'human'), 0) AS h FROM conversation_turn_index_v2 WHERE session_id = ?").get(sessionId);
  const total = Number(counts.n);
  const humanTurns = Number(counts.h) || 0;
  const firstOrdinal = turns.length ? TurnIndex.turnOrdinal(db, sessionId, turns[0].turnId) : 0;
  const hasOlder = turns.length > 0 && firstOrdinal > 0;
  const hasNewer = turns.length > 0 && firstOrdinal + turns.length < total;

  const loaded = turns.map((turn, i) => ({ turn, ordinal: firstOrdinal + i, folded: _loadTurn(db, sessionId, turn) }));
  // Image refs: at most ONE extra read, and only when the request
  // carries manifests AND this page holds an image-token prompt. The candidate set is the whole
  // session's visible image-token prompts so paging cannot change the assignment. Attached
  // BEFORE the byte loop below so maxBytes accounting already includes the refs.
  if (Array.isArray(o.imageManifests) && o.imageManifests.length
    && loaded.some((t) => t.folded.prompt && t.folded.prompt.text.includes('[Image #'))) {
    const rows = db.prepare(IMAGE_PROMPTS_SQL).all(sessionId)
      .map((r) => ({ stableKey: r.stable_key, text: r.text, createdAtMs: Number(r.created_at_ms) }));
    const byKey = imageRefsByPromptKey(rows, o.imageManifests);
    for (const t of loaded) {
      const refs = t.folded.prompt && byKey.get(t.folded.prompt.stableKey);
      if (refs && refs.length) t.folded.prompt.image_refs = refs;
    }
  }
  for (const t of loaded) {
    t.bytes = TURN_OVERHEAD_BYTES
      + (t.folded.prompt ? Buffer.byteLength(JSON.stringify(t.folded.prompt), 'utf8') : 0)
      + t.folded.items.reduce((sum, item) => sum + item.bytes, 0);
    t.elided = null;
  }
  let pageBytes = ENVELOPE_OVERHEAD_BYTES + loaded.reduce((sum, t) => sum + t.bytes, 0);
  while (pageBytes > o.maxBytes) {
    let victim = null;
    for (const t of loaded) {
      if (t.elided) continue;
      const elidable = t.folded.items.filter((item) => item.elidable);
      if (!elidable.length) continue;
      if (!victim || t.bytes > victim.bytes) victim = t;
    }
    if (!victim) break;
    const elidedItems = victim.folded.items.filter((item) => item.elidable);
    const note = { ..._elidedNote(elidedItems), entriesCursor: `${victim.turn.turnId}|${elidedItems[0].positionKey}` };
    victim.elided = note;
    const saved = note.bytes - Buffer.byteLength(JSON.stringify(note), 'utf8');
    victim.bytes -= saved;
    pageBytes -= saved;
  }

  const records = loaded.map((t, i) => {
    const record = {
      turnId: t.turn.turnId, ordinal: t.ordinal, kind: t.turn.kind,
      firstPositionKey: t.turn.firstPositionKey, cursor: _turnCursor(t.turn, generation),
      startedAtMs: t.turn.startedAtMs, endedAtMs: t.turn.endedAtMs,
      rowCount: t.turn.rowCount, byteCount: t.turn.byteCount,
    };
    if (t.folded.prompt) record.prompt = t.folded.prompt;
    record.entries = t.folded.items
      .filter((item) => !(t.elided && item.elidable))
      .map((item) => item.entry);
    if (t.elided) record.elided = t.elided;
    if (t.folded.hiddenLeftover > 0) record.hiddenReasoningCount = t.folded.hiddenLeftover;
    if (o.sessionGenerating === true && !hasNewer && i === loaded.length - 1) record.generating = true;
    return record;
  });

  const maxRow = db.prepare(
    'SELECT MAX(item_id) AS m FROM conversation_text_items_v2 WHERE session_id = ?',
  ).get(sessionId);
  const envelope = {
    contractVersion: CONTRACT_VERSION,
    status: o.freshness && o.freshness.fresh !== true ? 'syncing' : 'ready',
    generation,
    turns: records,
    hasOlder,
    hasNewer,
    turnCount: total,
    humanTurns,
    rowHwm: { maxRowId: Number(maxRow && maxRow.m != null ? maxRow.m : -1), indexSpace: 'global-item-id' },
  };
  if (hasOlder) envelope.olderCursor = _turnCursor(turns[0], generation);
  if (hasNewer) envelope.newerCursor = _turnCursor(turns[turns.length - 1], generation);
  if (o.outline === true || o.outline === 1 || o.outline === '1') {
    envelope.outline = TurnIndex.selectOutline(db, sessionId);
  }
  return envelope;
}

const _buildSnapshot = withMemdaHistoryReadSnapshot(
  (db, { sessionId, options, readerContext }) => _observeHistoryView(db, _build(db, sessionId, options), readerContext),
);

// Read-pool worker entry: the response as bytes + metadata, or { error } on any exception. The
// optional third argument is the caller's immutable bootstrap context (see the header comment).
function runWorkerOp(db, payload, historyReaderContext = null) {
  try {
    const response = buildConversationPageV4(db, {
      sessionId: payload.sessionId,
      before: payload.before,
      after: payload.after,
      around: payload.around,
      entries: payload.entries,
      limitTurns: payload.limitTurns,
      maxBytes: payload.maxBytes,
      outline: payload.outline === true,
      resident: payload.resident,
      sessionGenerating: payload.sessionGenerating === true,
      freshness: payload.freshness,
      imageManifests: payload.imageManifests,
    }, historyReaderContext);
    const metadata = { contractVersion: CONTRACT_VERSION, status: response.status || 'ready', reason: response.reason || '' };
    // The SAME conditional observation the serialized body carries, taken from the ONE response
    // object. A legacy/unobserved response keeps today's exact three-key metadata -- never an own
    // `undefined` field.
    if (Object.hasOwn(response, 'historyViewProof')) metadata.historyViewProof = response.historyViewProof;
    if (Object.hasOwn(response, 'resumeHistoryViewProof')) metadata.resumeHistoryViewProof = response.resumeHistoryViewProof;
    if (Object.hasOwn(response, 'historyViewProofError')) metadata.historyViewProofError = response.historyViewProofError;
    if (Object.hasOwn(response, 'resumeHistoryViewProofError')) metadata.resumeHistoryViewProofError = response.resumeHistoryViewProofError;
    return {
      body: JSON.stringify(response),
      metadata,
    };
  } catch (err) {
    return { error: { code: String(err?.code || 'conversation_page_v4_failed'), message: String(err?.message || err).slice(0, 300) } };
  }
}

module.exports = {
  runWorkerOp,
  CONTRACT_VERSION, DEFAULT_LIMIT_TURNS, MAX_LIMIT_TURNS, DEFAULT_MAX_BYTES,
  MAX_FOLD_ROWS, MAX_FOLD_BYTES, buildConversationPageV4,
  LEGACY_SUMMARY_CAP, TRUNCATION_MARKER, TURN_ROWS_SQL: _ROWS_SQL, IMAGE_PROMPTS_SQL, indexMissing: _indexMissing,
};
