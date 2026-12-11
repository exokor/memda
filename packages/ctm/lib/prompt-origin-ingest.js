'use strict';

/*
 * READ-ONLY preparation of the
 * prompt-origin bindings for ONE normal ingestion call, plus the CONTROLLED late reconciliation of a
 * journal row that committed after its transcript was already ingested.
 *
 * WHY A SEPARATE MODULE. lib/transcript-store.js is size-frozen (lint/file-size.config.json) and owns
 * the ingest lane; the binding algorithm itself is the SHARED pure binder
 * (packages/shared/agent-memory-source-binding.js) and the store door is lib/conversation-origin-custody.js.
 * This module adds only the three things neither can know: WHERE the real bytes are, WHICH banned
 * shortcuts must not be taken to find them, and HOW an already-committed row is corrected later.
 * It writes nothing in `prepare`, never opens a file handle, never advances a cursor, never
 * initializes a database and never fetches the network; `reconcile` calls the canonical store API
 * exactly once.
 *
 * THE FOUR BANNED SHORTCUTS (each is a real bug this module exists to prevent):
 *   1. "The canonical metadata window proves completeness." NO. Source completeness comes from an
 *      ACTUAL bounded source read (`strictOriginWindow`), because the ordinary parse path silently
 *      skips malformed JSON and the Codex user deduper silently drops a second equal user occurrence.
 *   2. "The first N journal rows are the candidate set." NO. The exact identity-prefixed read is
 *      `LIMIT maxCandidateOrigins + 1`; an overflow is a typed refusal, never a convenient subset.
 *   3. "The current generation can stand in for a missing one." NO. Root and provider lifetime are
 *      passed through byte-for-byte; the binder refuses an alias or a foreign generation.
 *   4. "A path in a tool body names the source." NO. Reconciliation locates the file from bounded
 *      `transcript_files` rows and re-derives the source id + fingerprint from the actual stat; a
 *      caller-supplied path is never opened.
 *
 * GRACEFUL DEGRADATION. A missing core table, an unreadable source, a failed identity check or a
 * refused binder must NEVER fail ordinary text ingestion: every one of them answers a fixed typed
 * `unknown` whose reason is drawn from a CLOSED vocabulary (never exception text, a path, a session
 * id or any prompt body).
 */

const {
  ORIGIN_LIMITS,
  isBoundedId,
  isSha256Hex,
  isSealedPromptOrigin,
} = require('@memda/shared/agent-memory-contract');
const { bindPromptOrigins, parseSourceFence } = require('@memda/shared/agent-memory-source-binding');
const { messagesToDurableItems } = require('./conversation-provider-adapters');
const { v2SourceFingerprint, transcriptCursorSourceId } = require('./transcript-source-identity');
const transcriptSource = require('./transcript-source');
const path = require('node:path');

// The existing initial-tail bound: this is NOT a new cap, a new timeout or a policy knob.
const DEFAULT_MAX_PROOF_BYTES = 2 * 1024 * 1024;
const MAX_CANDIDATE_ORIGINS = ORIGIN_LIMITS.maxCandidateOrigins;      // 1000
const MAX_PROOF_ITEMS = ORIGIN_LIMITS.maxBatchItems;                 // 500
// Bounded `transcript_files` page for reconciliation, aligned to the binder's own batch bound.
const MAX_TRANSCRIPT_CANDIDATES = ORIGIN_LIMITS.maxBatchItems;       // 500
const ORIGINS_TABLE = 'ctm_prompt_origins';
const TRANSCRIPT_FILES_TABLE = 'transcript_files';
const POSITION_UNIT = 'byte';

// A CLOSED, fixed vocabulary. Every refusal answers one of these; nothing derived from an exception,
// a filesystem path, a session id or prompt text can ever appear here.
const PREPARE_UNKNOWN_REASONS = Object.freeze([
  'input_invalid',
  'core_unavailable',
  'journal_read_failed',
  'journal_overflow',
  'no_recent_fence',
  'source_replaced',
  'source_unreadable',
  'window_incomplete',
  'window_overflow',
  'binding_refused',
  'cancelled',
  'source_unavailable',
  'source_lookup_failed',
  'source_no_match',
  'source_ambiguous',
  'cursor_absent',
  'commit_failed',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPosition(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function durableProviderOf(provider) {
  return provider === 'codex' ? 'openai' : String(provider || '');
}

function _unknown(reason, sourceBytesRead = 0) {
  if (!PREPARE_UNKNOWN_REASONS.includes(reason)) {
    throw new TypeError('prompt-origin unknown reason outside the closed vocabulary');
  }
  return { state: 'unknown', reason, originBindings: null, sourceBytesRead };
}

function _hasTable(db, table) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  } catch {
    return false;
  }
}

/**
 * The EXACT identity-prefixed journal page: `ctm_session_id` + `provider_session_id`, at most
 * `maxCandidateOrigins + 1` rows, ALL of them retained — malformed and conflicting rows included,
 * because the binder must be able to see a row that vetoes its own item. An overflow is a refusal:
 * picking the first 1000 (or filtering by body hash) would silently answer for a subset.
 */
function readOriginCandidates(coreDb, ctmSessionId, providerSessionId) {
  if (!coreDb || typeof coreDb.prepare !== 'function') return { ok: false, reason: 'core_unavailable' };
  if (!isBoundedId(ctmSessionId) || !isBoundedId(providerSessionId)) {
    return { ok: false, reason: 'input_invalid' };
  }
  if (!_hasTable(coreDb, ORIGINS_TABLE)) return { ok: false, reason: 'core_unavailable' };
  let rows;
  try {
    rows = coreDb.prepare(
      `SELECT * FROM ${ORIGINS_TABLE} WHERE ctm_session_id = ? AND provider_session_id = ? LIMIT ?`,
    ).all(ctmSessionId, providerSessionId, MAX_CANDIDATE_ORIGINS + 1);
  } catch {
    return { ok: false, reason: 'journal_read_failed' };
  }
  if (rows.length > MAX_CANDIDATE_ORIGINS) return { ok: false, reason: 'journal_overflow' };
  return { ok: true, rows };
}

/**
 * The EARLIEST recent, correctly-shaped fence for the exact source space. "Usable" means: parses as a
 * canonical fence, names THIS source id and fingerprint, is in the `byte` unit, sits strictly before
 * the bytes already committed (`position < completeOffset`) and no further back than `maxProofBytes`
 * (`position >= max(0, completeOffset - maxProofBytes)`).
 *
 * This value is used ONLY to choose where the proof RE-READ starts. It is never subtracted from the
 * candidate set the binder sees, and it is never treated as proof by itself.
 */
function recentFenceStart(rows, { sourceId, sourceFingerprint, completeOffset, maxProofBytes }) {
  const floor = Math.max(0, completeOffset - maxProofBytes);
  let start = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isPlainObject(row)) continue;
    const fence = parseSourceFence(row.source_cursor);
    if (fence === null) continue;
    if (fence.source_id !== sourceId) continue;
    if (fence.source_fingerprint !== sourceFingerprint) continue;
    if (fence.unit !== POSITION_UNIT) continue;
    if (fence.position >= completeOffset) continue;
    if (fence.position < floor) continue;
    if (start === null || fence.position < start) start = fence.position;
  }
  return start;
}

/**
 * Read-one-record-window `toItems` adapter. The caller supplies the production item recipe (canonical
 * root, source/member/provider ids and the stored-human-turn list); this module only collects the
 * positional binder item for each row the adapter ACTUALLY KEPT, through the one `onSourceItem` seam.
 * More than `maxBatchItems` kept rows is a refusal — a truncated page would read as "those prompts
 * have no authority".
 */
function _collectBinderItems(toItems, messages, recipe, window = {}) {
  const items = [];
  let overflow = false;
  const produced = toItems(messages, {
    ...recipe,
    onSourceItem: (item, positions) => {
      if (overflow) return;
      if (items.length >= MAX_PROOF_ITEMS) { overflow = true; return; }
      items.push({
        stable_key: item && item.stableKey,
        kind: item && item.kind,
        text: isPlainObject(item) && typeof item.text === 'string' ? item.text : null,
        source_position_start: positions ? positions.source_position_start : undefined,
        source_position_end: positions ? positions.source_position_end : undefined,
      });
    },
  });
  // The CAP is measured on the ORIGINAL rows the adapter produced, and it is decided BEFORE any
  // normalization: a page that would only fit once one record's parts are collapsed is still an
  // overflowing page, and "the first 500 of 2000 rows" is exactly the convenient subset this module
  // refuses to answer from.
  if (overflow) return { ok: false, reason: 'window_overflow' };
  return { ok: true, items: normalizeClosureWitnesses(items, window.start, window.end), produced };
}

// The assistant kinds the SHARED binder counts as closure witnesses / context (its own `ITEM_KINDS`
// minus the prompt kind). Spelled as a literal because that module exports only its fence/bind/validate
// surface; the comparison below is on KIND only, never on text, hash, timestamp or provider id.
const CLOSURE_WITNESS_KINDS = Object.freeze([
  'assistant_final',
  'assistant_progress_summary',
  'assistant_context_summary',
  'assistant_reasoning',
  'reasoning_hidden',
]);
// When ONE physical record projects several assistant parts onto the same byte interval, the witness
// the closure question is about is the model's answer, not its reasoning trace.
const PREFERRED_CLOSURE_KIND = 'assistant_final';

/**
 * TRUSTED-EVENT NORMALIZATION: one physical JSONL record yields at most ONE assistant closure witness.
 *
 * WHY THIS IS SAFE HERE, AND WHY THE SHARED BINDER MUST STAY STRICT. A provider record's CONTENT BLOCKS
 * are not separate source records, but the projection turns them into separate parsed messages that the
 * line reader binds to the SAME physical `[byteStart, byteEnd)` interval — a Claude `assistant` entry
 * carrying `thinking` + `text` is ONE line and TWO parsed messages. The shared binder is right to call
 * two assistant candidates sharing a first start `closure_ambiguous`: from an arbitrary item list it
 * cannot tell one record's projected parts from two genuinely distinct records, and guessing would
 * silently shorten a fenced span. So the fix belongs HERE, on the TRUSTED side that knows the actual
 * half-open byte interval of the record it just read, and nowhere else: the binder keeps its strict
 * rule for every other caller, and no shared rule is weakened.
 *
 * The rule is deliberately narrow, so every witness the binder is entitled to veto with survives:
 *   - assistant rows only (a prompt row is never a closure witness);
 *   - both positions valid safe integers forming a real half-open interval INSIDE the window that was
 *     actually read (the same custody notion the binder applies);
 *   - an IDENTICAL start AND end, which is what makes two rows one physical record's parts. A distinct
 *     end offset — a same-start/different-end ambiguity — is never collapsed, and nothing is compared by
 *     text, hash, timestamp or provider id.
 * Everything else (every user witness, and every malformed, missing, reversed or out-of-window witness)
 * passes through verbatim. The `produced` item list — the actual ingest product — is never touched.
 */
function normalizeClosureWitnesses(items, windowStart, windowEnd) {
  const kept = [];
  const representativeIndex = new Map();
  for (const item of items) {
    const start = item.source_position_start;
    const end = item.source_position_end;
    const onePhysicalRecord = CLOSURE_WITNESS_KINDS.includes(item.kind)
      && isPosition(start) && isPosition(end) && start < end
      && isPosition(windowStart) && isPosition(windowEnd)
      && start >= windowStart && end <= windowEnd;
    if (!onePhysicalRecord) { kept.push(item); continue; }
    const span = `${start}:${end}`;
    const prior = representativeIndex.get(span);
    if (prior === undefined) {
      representativeIndex.set(span, kept.length);
      kept.push(item);
      continue;
    }
    // Deterministic representative among the parts of ONE record: an existing `assistant_final` always
    // wins; otherwise the FIRST recognized assistant stays. This is never a choice between records.
    if (item.kind === PREFERRED_CLOSURE_KIND && kept[prior].kind !== PREFERRED_CLOSURE_KIND) {
      kept[prior] = item;
    }
  }
  return kept;
}

/**
 * The ONE durable-item recipe for a source file, so the normal ingest call and the proof-only reread
 * build items the same way (canonical root, source/member/provider ids, stored-human-turn ownership).
 * Stable KEYS do not depend on ownership, so the binder's answer is unchanged either way — but two
 * recipes would be two things to keep in step, and there is only one. It lives HERE (not in
 * size-frozen lib/transcript-store.js) so both callers share it without growing that file.
 */
function durableItemsForSource(messages, recipe) {
  return messagesToDurableItems(messages, {
    provider: recipe.provider,
    canonicalSessionId: recipe.canonicalSessionId,
    sourceId: recipe.sourceId,
    memberId: path.basename(String(recipe.filePath || '')),
    memberOrder: String(recipe.filePath || '').endsWith('.bak') ? 0 : 1,
    storedHumanTurns: recipe.storedHumanTurns,
    ...(typeof recipe.onSourceItem === 'function' ? { onSourceItem: recipe.onSourceItem } : {}),
  });
}

/**
 * The ingest-lane seam: ONE cohesive call that
 *   1. loads the session's stored-human-turn list EXACTLY ONCE,
 *   2. builds the canonical durable items with the production recipe, and
 *   3. prepares the read-only origin-binding Map for those same messages.
 *
 * The two halves keep DIFFERENT failure contracts, on purpose:
 *   - the canonical items are the ingest lane's product — an admission/identity error PROPAGATES
 *     unchanged, exactly as it did when the caller built them inline;
 *   - the proof preparation is DERIVED metadata — every failure (an absent core journal, an
 *     unreadable source, a refused binder, an overflowing page) is CONTAINED into
 *     `originBindings: null`, and generic transcript import still succeeds.
 *
 * `context` carries the actual values the caller already has: the firehose/core handles, the
 * canonical root and provider lifetime, the file and its derived source id/fingerprint, the actual
 * committed boundary, the parse entry, the 2 MiB proof bound and the stored-human-turn loader.
 */
function prepareSourceItemsAndOrigins(messages, context = {}) {
  // Loaded once, shared by both halves. A genuine lookup failure propagates (the items half must keep
  // its historical contract); only the PROOF half is allowed to degrade.
  const storedHumanTurns = typeof context.loadStoredHumanTurns === 'function'
    ? context.loadStoredHumanTurns()
    : context.storedHumanTurns;
  const recipe = {
    provider: context.provider,
    canonicalSessionId: context.ctmSessionId,
    sourceId: context.sourceId,
    filePath: context.filePath,
    storedHumanTurns,
  };
  const items = durableItemsForSource(messages, recipe);
  let originBindings = null;
  try {
    const prepared = preparePromptOriginBindings({
      db: context.db,
      coreDb: context.coreDb,
      ctmSessionId: context.ctmSessionId,
      providerSessionId: context.providerSessionId,
      provider: context.provider,
      filePath: context.filePath,
      sourceId: context.sourceId,
      sourceFingerprint: context.sourceFingerprint,
      completeOffset: context.completeOffset,
      maxProofBytes: context.maxProofBytes,
      parseTail: context.parseTail,
      toItems: durableItemsForSource,
      storedHumanTurns,
      shouldCancel: context.shouldCancel,
    });
    originBindings = prepared && prepared.state === 'ok' ? prepared.originBindings : null;
  } catch {
    originBindings = null;
  }
  return { items, originBindings };
}

/** The late-reconciliation seam: the caller injects the real parse/cursor/commit dependencies. */
function reconcileForRecordedOrigin(args = {}) {
  // The ingest lane names the firehose handle `firehoseDb`; the algorithm below calls it `db`.
  const { firehoseDb, db, ...rest } = args;
  return reconcileRecordedPromptOrigin({ ...rest, db: db || firehoseDb, toItems: durableItemsForSource });
}

/**
 * The stored-human-turn list the production adapter files items under. It is DERIVED state (ownership
 * only) and this module never writes it; a lookup that cannot run yields `[]` rather than failing the
 * read, because the binder's answer depends on stable key / kind / text / positions and NOT on a
 * turn's owner.
 */
function _resolveStoredHumanTurns(options) {
  if (Array.isArray(options.storedHumanTurns)) return options.storedHumanTurns;
  if (typeof options.loadStoredHumanTurns !== 'function') return [];
  try {
    const loaded = options.loadStoredHumanTurns();
    return Array.isArray(loaded) ? loaded : [];
  } catch {
    return [];
  }
}

/**
 * Prepare the sealed origin-binding Map for ONE normal ingestion call. READ-ONLY: it never writes,
 * never advances a cursor, never opens a handle and never touches the network.
 *
 * @returns {{state:'ok'|'unknown', reason:string|null, originBindings:Map|null, sourceBytesRead:number}}
 */
function preparePromptOriginBindings(input = {}) {
  const options = isPlainObject(input) ? input : {};
  const {
    coreDb, ctmSessionId, providerSessionId, provider, filePath, sourceId, sourceFingerprint,
    completeOffset, maxProofBytes = DEFAULT_MAX_PROOF_BYTES, parseTail, toItems, shouldCancel,
    sourceFingerprintFor,
    restat,
    db,
  } = options;
  const durableProvider = durableProviderOf(provider);
  if (typeof parseTail !== 'function' || typeof toItems !== 'function') return _unknown('input_invalid');
  if (!isBoundedId(ctmSessionId) || !isBoundedId(providerSessionId)) return _unknown('input_invalid');
  if (!isBoundedId(sourceId) || !isSha256Hex(sourceFingerprint)) return _unknown('input_invalid');
  if (typeof filePath !== 'string' || filePath === '') return _unknown('input_invalid');
  if (!isPosition(completeOffset) || completeOffset === 0) return _unknown('no_recent_fence');
  if (!isPosition(maxProofBytes) || maxProofBytes <= 0) return _unknown('input_invalid');

  const candidates = readOriginCandidates(coreDb, ctmSessionId, providerSessionId);
  if (!candidates.ok) return _unknown(candidates.reason);

  const windowStart = recentFenceStart(candidates.rows, {
    sourceId, sourceFingerprint, completeOffset, maxProofBytes,
  });
  // No recent usable fence => no positive proof. The caller may still form an unknown-custody batch
  // for its own current items; it never gets a proof out of this function.
  if (windowStart === null) return _unknown('no_recent_fence');

  // The source identity is the INODE (via the existing fingerprint recipe), never mtime. A replaced
  // file is a different source, however recently it was written.
  const fingerprintFor = typeof sourceFingerprintFor === 'function'
    ? sourceFingerprintFor
    : (st) => v2SourceFingerprint(durableProvider, sourceId, st);
  let freshStat = null;
  try {
    freshStat = typeof restat === 'function' ? restat() : transcriptSource.statTranscriptSync(filePath);
  } catch {
    return _unknown('source_replaced');
  }
  if (!freshStat || freshStat.exists === false || freshStat.state === 'missing') {
    return _unknown('source_replaced');
  }
  try {
    if (fingerprintFor(freshStat) !== sourceFingerprint) return _unknown('source_replaced');
  } catch {
    return _unknown('source_replaced');
  }

  // AT MOST ONE bounded source reread per normal ingestion call, in PROOF mode: a malformed record or
  // a dropped duplicate user witness rejects the window instead of being silently skipped.
  let parsed;
  try {
    parsed = parseTail({
      filePath,
      provider,
      db,
      fromOffset: windowStart,
      fromPartialLine: '',
      maxBytes: completeOffset - windowStart,
      strictOriginWindow: true,
      shouldCancel,
    });
  } catch (error) {
    const code = error && error.code;
    if (code === 'CTM_ORIGIN_PROOF_WINDOW_PARSE' || code === 'CTM_ORIGIN_PROOF_WINDOW_DEDUPE') {
      return _unknown('window_incomplete');
    }
    if (code === 'CTM_READ_POOL_REQUEST_CANCELLED' || code === 'CTM_READ_POOL_REQUEST_EXPIRED') {
      return _unknown('cancelled');
    }
    return _unknown('source_unreadable');
  }
  const read = parsed && isPlainObject(parsed.read) ? parsed.read : null;
  if (!read) return _unknown('source_unreadable');
  const sourceBytesRead = Number(read.bytesRead || 0);
  // The read must cover EXACTLY to the committed boundary with nothing left dangling: a trailing
  // partial line means the window was cut, so it is not a complete witness of its own span.
  if (Number(read.nextOffset) !== completeOffset || String(read.partialLine || '') !== '') {
    return _unknown('window_incomplete', sourceBytesRead);
  }
  if (parsed.proofWindowComplete !== true) return _unknown('window_incomplete', sourceBytesRead);

  // The AUTHORITY identity is the DESCRIPTOR the proof bytes were actually read
  // through — never the pathname stat above, which can only bound and admit the read. The strict parse
  // opened one descriptor, fstat'ed it and read the window from it, so this stat and those bytes belong
  // to the same file object however the PATH was renamed in between. A parse result that carries no
  // descriptor identity at all (or one that disagrees with the captured source) proves nothing: the
  // value is read from the trusted parse result only, never from caller options or any tool/body JSON.
  const proofSourceStat = parsed.proofSourceStat;
  if (!isPlainObject(proofSourceStat)
    || proofSourceStat.exists === false || proofSourceStat.state === 'missing') {
    return _unknown('source_replaced', sourceBytesRead);
  }
  let proofFingerprint = null;
  try {
    proofFingerprint = fingerprintFor(proofSourceStat);
  } catch {
    return _unknown('source_replaced', sourceBytesRead);
  }
  if (proofFingerprint !== sourceFingerprint) return _unknown('source_replaced', sourceBytesRead);

  // Map the ACTUAL reread positions exactly as production does: sourceSeq is the record's byteStart.
  // Spanning records are handled by the adapter's own identity/aggregation, not invented here.
  const messages = (Array.isArray(parsed.messages) ? parsed.messages : []).map((message, index) => ({
    ...message,
    sourceSeq: Number(message.byteStart ?? (windowStart + index)),
  }));
  const collected = _collectBinderItems(toItems, messages, {
    provider,
    canonicalSessionId: ctmSessionId,
    sourceId,
    filePath,
    storedHumanTurns: _resolveStoredHumanTurns(options),
  }, { start: windowStart, end: completeOffset });
  if (!collected.ok) return _unknown(collected.reason, sourceBytesRead);

  const bound = bindPromptOrigins({
    items: collected.items,
    origins: candidates.rows,
    window_complete: true,
    window_start: windowStart,
    window_end: completeOffset,
    position_unit: POSITION_UNIT,
    source_id: sourceId,
    source_fingerprint: sourceFingerprint,
    ctm_session_id: ctmSessionId,
    provider_session_id: providerSessionId,
  });
  if (!bound || bound.state !== 'ok') return _unknown('binding_refused', sourceBytesRead);
  return {
    state: 'ok',
    reason: null,
    originBindings: bound.entries,
    sourceBytesRead,
  };
}

/**
 * Resolve the ONE source file a recorded journal row names, from bounded ACTUAL `transcript_files`
 * rows keyed by the EXACT agent-session id and CTM root. The provider is read from each row, never
 * aliased in from the caller, and the match is the journal fence itself: the recomputed source id and
 * the stat-derived fingerprint must both equal the fence's. Ambiguous, overflowing or none => unknown.
 */
function locateJournalSource(db, { ctmSessionId, providerSessionId, fence }) {
  if (!db || typeof db.prepare !== 'function') return { ok: false, reason: 'source_unavailable' };
  if (!isBoundedId(ctmSessionId) || !isBoundedId(providerSessionId) || fence === null) {
    return { ok: false, reason: 'input_invalid' };
  }
  if (!_hasTable(db, TRANSCRIPT_FILES_TABLE)) return { ok: false, reason: 'source_unavailable' };
  let rows;
  try {
    rows = db.prepare(`
      SELECT jsonl_path, provider
        FROM ${TRANSCRIPT_FILES_TABLE}
       WHERE agent_session_id = ? AND ctm_session_id = ?
       ORDER BY jsonl_path
       LIMIT ?
    `).all(providerSessionId, ctmSessionId, MAX_TRANSCRIPT_CANDIDATES + 1);
  } catch {
    return { ok: false, reason: 'source_lookup_failed' };
  }
  if (rows.length > MAX_TRANSCRIPT_CANDIDATES) return { ok: false, reason: 'source_ambiguous' };
  const matches = [];
  for (const row of rows) {
    const filePath = String(row && row.jsonl_path || '');
    const provider = String(row && row.provider || '');
    if (!filePath || !provider) continue;
    let stat;
    try {
      stat = transcriptSource.statTranscriptSync(filePath);
    } catch {
      continue;
    }
    if (!stat || stat.exists === false || stat.state === 'missing') continue;
    const sourceId = transcriptCursorSourceId(provider, providerSessionId, filePath);
    const sourceFingerprint = v2SourceFingerprint(durableProviderOf(provider), sourceId, stat);
    if (sourceId !== fence.source_id || sourceFingerprint !== fence.source_fingerprint) continue;
    matches.push({ filePath, provider, sourceId, sourceFingerprint, stat });
  }
  if (matches.length === 0) return { ok: false, reason: 'source_no_match' };
  if (matches.length > 1) return { ok: false, reason: 'source_ambiguous' };
  return { ok: true, ...matches[0] };
}

/**
 * Controlled LATE reconciliation: a journal row committed after its transcript was already ingested.
 *
 * The caller passes the ACTUAL sealed row the core store returned, the ACTUAL firehose and core
 * handles, and the production parse/adapter/store dependencies. This function:
 *   - locates the source from bounded `transcript_files` rows (never a caller path);
 *   - bounds `completeOffset` by the EXISTING canonical cursor read (`getConversationCursorV2`), i.e.
 *     the bytes already committed — never the file's future size;
 *   - reuses the SAME preparation/binder algorithm as the normal path;
 *   - commits ONE existing transaction — `items: []`, the existing cursor unchanged, the new
 *     `originBindings` — so the authority-only correction, its outbox row and its clock seq are one
 *     atomic unit and the prior accepted digest is preserved by the canonical API.
 *
 * A failure anywhere in the derived reconciliation leaves the committed core journal row intact and
 * answers a bounded fixed diagnostic; the next normal ingestion (or a replay of the same operation)
 * can retry safely. Prompt delivery is never failed on derived metadata.
 */
function reconcileRecordedPromptOrigin(input = {}) {
  const options = isPlainObject(input) ? input : {};
  const {
    db, coreDb, origin, parseTail, toItems, maxProofBytes = DEFAULT_MAX_PROOF_BYTES,
    getCursor, commitBatch, shouldCancel,
  } = options;
  if (typeof getCursor !== 'function' || typeof commitBatch !== 'function') {
    return _unknown('input_invalid');
  }
  if (!isSealedPromptOrigin(origin)) return _unknown('input_invalid');
  if (!isBoundedId(origin.ctm_session_id) || !isBoundedId(origin.provider_session_id)) {
    return _unknown('input_invalid');
  }
  const fence = parseSourceFence(origin.source_cursor);
  if (fence === null) return _unknown('input_invalid');
  if (fence.unit !== POSITION_UNIT) return _unknown('input_invalid');

  const located = locateJournalSource(db, {
    ctmSessionId: origin.ctm_session_id,
    providerSessionId: origin.provider_session_id,
    fence,
  });
  if (!located.ok) return _unknown(located.reason);

  // The committed boundary is the EXISTING cursor's byte offset — the bytes already ingested — and the
  // cursor's own fingerprint must still be the fence's source space.
  const durableProvider = durableProviderOf(located.provider);
  let cursor = null;
  try {
    cursor = getCursor(db, { sourceId: located.sourceId, provider: durableProvider });
  } catch {
    return _unknown('cursor_absent');
  }
  if (!cursor || cursor.sourceFingerprint !== located.sourceFingerprint) return _unknown('cursor_absent');
  const completeOffset = Number(cursor.byteOffset);
  if (!isPosition(completeOffset) || completeOffset === 0) return _unknown('cursor_absent');

  const prepared = preparePromptOriginBindings({
    db,
    coreDb,
    ctmSessionId: origin.ctm_session_id,
    providerSessionId: origin.provider_session_id,
    provider: located.provider,
    filePath: located.filePath,
    sourceId: located.sourceId,
    sourceFingerprint: located.sourceFingerprint,
    completeOffset,
    maxProofBytes,
    parseTail,
    toItems,
    shouldCancel,
    storedHumanTurns: options.storedHumanTurns,
    loadStoredHumanTurns: options.loadStoredHumanTurns,
  });
  if (prepared.state !== 'ok') return prepared;

  let committed = null;
  try {
    committed = commitBatch(db, {
      items: [],
      cursor,
      originBindings: prepared.originBindings,
    });
  } catch {
    return _unknown('commit_failed', prepared.sourceBytesRead);
  }
  return {
    state: 'ok',
    reason: null,
    originBindings: prepared.originBindings,
    sourceBytesRead: prepared.sourceBytesRead,
    applied: Number(committed && (committed.corrected ?? committed.contentChanges) || 0),
  };
}

module.exports = {
  DEFAULT_MAX_PROOF_BYTES,
  MAX_CANDIDATE_ORIGINS,
  MAX_PROOF_ITEMS,
  MAX_TRANSCRIPT_CANDIDATES,
  PREPARE_UNKNOWN_REASONS,
  readOriginCandidates,
  recentFenceStart,
  locateJournalSource,
  durableItemsForSource,
  preparePromptOriginBindings,
  prepareSourceItemsAndOrigins,
  reconcileRecordedPromptOrigin,
  reconcileForRecordedOrigin,
};
