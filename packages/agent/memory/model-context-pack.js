'use strict';

/*
 * The FINAL,
 * MODEL-facing bound on one tool result — `boundContextPackToolResult()`.
 *
 * THE MEASURED DEFECT — a production-module SYNTHETIC probe, never a live incident. `memda_context_pack`
 * answered with the INTERNAL pack: authenticated reconciliation state (`session_aliases`,
 * `selected_session_aliases`), the CTM database path, raw search results and unbounded backend
 * metadata. Running the REAL reader over a SYNTHETIC pack of 5,000 bounded alias pairs and 20 text
 * characters per note produced a 5,160,246-byte result for a `token_budget` of 100 — the alias maps,
 * not the content, were the payload. No database, session, host or production request was involved.
 *
 * WHY THE BOUND IS ON THE TOOL RESULT, NOT ON THE PACK. A second production-module probe: the REAL
 * `attachDerivedCoverage` turned an otherwise 113-byte synthetic pack into 300,555 bytes for a
 * 100,000-character task (the coverage anchor — and the continuation args derived from it — both
 * retained it), and a minimal empty truncated pack with BOTH MCP representations (`content` JSON item +
 * `structuredContent`) already occupies 1,331 bytes. A pack-only bound therefore proves nothing about
 * what the model receives. The bound here is the COMPLETE tool-result envelope — `content` items, their
 * serialized JSON (escaping included), `structuredContent`, notices and any retained resource links, but
 * never the outer JSON-RPC identity — and it is `max(4096, 4 x normalized token_budget)` bytes. This is
 * a disclosed byte envelope, not an exact tokenizer guarantee.
 *
 * WHY THE FLOOR IS 4,096, AND WHY COVERAGE IS NEVER SACRIFICED TO IT. The floor covers the PROTOCOL
 * structure the model necessarily receives: both representations of one closed document, at most
 * `MAX_REBUILT_GAPS` fixed gap lines, one notice line per gap, the bounded anchor, and the bounded
 * source/reason/`served_from` labels. Measured with the real builder on the MAXIMAL bounded inputs
 * (64-unit CJK `source` AND `served_from`, 120-unit CJK failure `reason`, every gap code, one retained
 * row and its link): 3,743 bytes for the complete successful envelope and 3,065 bytes for the failed one
 * — both inside 4,096. Disclosed
 * machine coverage and its human notice are therefore MANDATORY: this boundary shrinks rows, task/query
 * text, the continuation and (last) the reader's own overflow gap codes, and nothing else. An earlier
 * revision erased coverage as a last resort when an input did not fit; that mechanism is REMOVED, not
 * disabled, because it made an honest result claim completeness it did not have.
 *
 * HOW IT STAYS HONEST. The original envelope is never forwarded, so its size is irrelevant: content
 * and structuredContent are rebuilt from ONE closed projection of the pack. Coverage is rebuilt with
 * the existing builder from the reader's fixed gap CODES plus a bounded context-pack anchor (never the
 * raw task text, never an exception message), every model omission is disclosed as `truncated_bytes`,
 * and an unreadable pack is `source_unavailable`. A row is kept WHOLE or omitted. A continuation may
 * cite only RETAINED selected ids and bounded options, and is dropped entirely when the envelope would
 * not otherwise fit — never a silent claim of completeness, and never a clipped display beside an
 * original body.
 *
 * NO SILENT LOSS, NO UNBOUNDED WALK. Every caller-supplied array is walked under an EXPLICIT inspection
 * bound, and every element the boundary does not represent — past a keep bound, past the inspection
 * bound, an unrepresentable id, a gap code outside the closed set, a reader code the rebuilt coverage
 * cannot carry — sets the same `truncated_bytes` disclosure as a budget-driven omission, so a
 * byte-rich response can never claim completeness it does not have. The reader's own
 * `truncated`/`transfer.truncated` signal is disclosed the same way. The continuation is recomputed
 * from the CURRENT retained rows on every measurement, so it can never cite an id that was dropped.
 * A PRESENT but non-array collection (a string, number, boolean, array-shaped record — or an explicit
 * `false`/`0`/`''` selected primary) is the same kind of loss and is disclosed the same way: it is
 * never normalised into an empty array and never silently replaced by a fallback field, because either
 * would let a response that dropped caller evidence claim completeness. An ABSENT field
 * (`undefined`/`null`) is the legitimate empty case and invents nothing.
 *
 * SCALAR WELL-FORMEDNESS. `JSON.stringify` escapes an UNPAIRED surrogate as six ASCII
 * bytes, so a 64-unit lone-surrogate `source`/`served_from`/`reason` measured 4,801 bytes against the
 * 4,096 floor — a fixed label silently spending the protocol budget and pushing the mandatory coverage
 * out. Every fixed scalar label therefore goes through `isWellFormed()`, the standard scalar-string test
 * (never a normalization into a look-alike identifier, never a hand-scanner, never a raised floor):
 * an ill-formed label takes the existing null/fixed fallback and the loss is disclosed. Valid astral
 * Unicode (paired surrogates, emoji, CJK) is unaffected. The guard is the FIXED LABEL/ID guard ONLY:
 * a ROW BODY is kept whole or the row is omitted by the byte fit, never partially dropped.
 *
 * ONE LAZY FINAL COMPOSER. `composeModelToolResult()` is the production entry point: the
 * context-pack branch calls the bounded builder DIRECTLY (no raw JSON item, no raw resource-link build),
 * and the two known embedded-pack paths (`memda_lookup_context.context_pack`,
 * `memda_context_hint.lookup.context_pack`) are projected with the same pack-only mechanism
 * AFTER the internal merge. A preflight hint never serializes its raw lookup at all: the
 * raw payload is replaced by an explicit `preflight_projection` omission summary with bounded session
 * pointers, and its outer coverage/notice is rebuilt from the derived gap CODES (genuine upstream
 * failures preserved) with fixed details and a bounded anchor, so neither the raw query nor the raw
 * source error text can be recreated and no stale notice mirror survives. Every other tool keeps its
 * original composer envelope and byte shape, including a null/primitive result.
 *
 * NO I/O, NO CLOCK, NO STATE: pure functions over the envelope handed in.
 */

const { renderContextMarkdown, normalizeTokenBudget } = require('./ctm-session-context');
const { GAP_CODES, buildCoverage, coverageNoticeLines, toolResultContent } = require('../lib/linked-coverage');

// The one tool this boundary governs. Every other tool's envelope is returned by identity.
const CONTEXT_PACK_TOOL = 'memda_context_pack';
// The two tools whose result EMBEDS a context pack on a known literal path. Those two
// embedded packs are projected with the same pack-only mechanism; no other tool is walked.
const LOOKUP_TOOL = 'memda_lookup_context';
const HINT_TOOL = 'memda_context_hint';
// The preflight hint's explicit omission summary — the raw lookup is never serialized, so
// the summary must SAY it was omitted (an empty evidence array would read as "found nothing").
const PREFLIGHT_OMISSION_REASON = 'preflight_projection';
// The hint modes that keep their evidence arrays (with the embedded pack projected). Every other mode,
// including a missing one, is the preflight projection.
const RETAINED_HINT_MODES = Object.freeze(['evidence', 'full']);
// The most session pointer rows a preflight summary retains, and the closed fields of one.
const MAX_POINTER_ROWS = 5;
const POINTER_ROW_KEYS = Object.freeze(['session_id', 'ctm_session_id', 'agent_session_id', 'title']);
const HINT_COVERAGE_SHAPE = 'composite';
// The closed per-leg source diagnostic names of a lookup/hint `sources` map.
const LOOKUP_SOURCE_KEYS = Object.freeze([
  // `ctm_context_pack` is its own leg in mcp-server.js (`result.sources.ctm_context_pack`, the fourth
  // source block the lookup sets) — omitting it silently dropped a real leg from the summary.
  'memories', 'knowledge', 'ctm_sessions', 'ctm_context_pack', 'ctm_operational', 'entities',
]);

/** A plain record (never an array, never a primitive). */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// The existing token-budget contract (`memory/ctm-session-context.js#normalizeTokenBudget`): 12000
// default, clamped to 1..200000. It is DELEGATED TO, never restated — a second copy of its clamp
// bounds here would be a model-capacity literal this file has no business owning and could drift from
// the canonical contract. `DEFAULT_TOKEN_BUDGET` is that normalizer's own answer for an absent value,
// so the exported constant and the delegate can never disagree.
const DEFAULT_TOKEN_BUDGET = normalizeTokenBudget();

// The disclosed byte envelope: 4 bytes per requested token, with a fixed structural floor covering
// the protocol structure (both representations, notices, the fixed envelope itself) — not a claim
// about a tokenizer.
const BYTES_PER_TOKEN = 4;
const STRUCTURAL_FLOOR_BYTES = 4096;

// The ONE fixed reason a loss is disclosed with.
const OMISSION_REASON = 'model_byte_budget';

// Which bound a document was measured against. `mcp_tool_result` is the production contract.
const BYTE_BUDGET_SCOPE = Object.freeze({
  pack: 'model_context_pack',
  toolResult: 'mcp_tool_result',
});

// Preselection bounds: the caller's arrays are already bounded, and this projection never iterates an
// unbounded one either (check lengths before iteration).
const MAX_MODEL_ROWS = 200;
const MAX_MODEL_SESSION_IDS = 200;
const MAX_RESOURCE_LINKS = 20;
const MAX_CONTINUATION_IDS = 8;
const MAX_MODE_LENGTH = 16;
const MAX_SOURCE_LENGTH = 64;
const MAX_REASON_LENGTH = 120;
const MAX_ID_LENGTH = 200;
const MAX_ANCHOR_LENGTH = 200;

// Explicit INSPECTION bounds. No caller-supplied array is walked element-by-element without one, even
// when most of its elements are unusable, and no caller-supplied gap list is walked without one. The
// keep caps above are separate; anything either bound leaves out is disclosed (see `boundedIdArray`).
const MAX_INSPECTED_ARRAY_ITEMS = 512;
const MAX_INSPECTED_GAPS = 24;

// The closed output vocabulary, in emit order. Nothing outside this list can reach the model.
const MODEL_PACK_KEYS = Object.freeze([
  'ok', 'source', 'task', 'query', 'mode', 'selected_session_ids',
  'sessions', 'summaries', 'messages', 'text', 'transfer',
]);
// The reader-envelope field a pack additionally carries: the REBUILT coverage envelope. The
// `coverage_notice` mirror is deliberately NOT re-emitted: its text is exactly the first `content`
// item this boundary already produces through the same `coverageNoticeLines`, and the disclosed
// 4096-byte floor is a hard bound — a third copy of the notice would spend floor the fixed
// protocol structure may need.
const ENVELOPE_EXTRA_KEYS = Object.freeze(['coverage']);
// `reason` is emitted ONLY for a failed pack.
const FAILURE_ONLY_KEYS = Object.freeze(['reason']);

// The closed row vocabularies: identity/citations the REAL renderer needs (`renderContextMarkdown`
// reads exactly these, plus the bounded omission stub), and nothing else — no provider payload, no
// raw transport metadata, no internal alias map.
const SESSION_ROW_KEYS = Object.freeze([
  'session_id', 'ctm_session_id', 'agent_session_ids', 'conversation_ids', 'provider', 'cwd',
  'branch', 'title', 'created_at', 'updated_at', 'message_count', 'user_msg_count',
  'assistant_msg_count', 'replica_origin',
]);
const SUMMARY_ROW_KEYS = Object.freeze([
  // The shared renderer accepts `summary_type` OR the legacy `memory_type`, so the legacy
  // historical marker survives the closed projection (`renderContextMarkdown` renders it) without being
  // promoted into the current head.
  'summary_type', 'memory_type', 'session_id', 'timestamp', 'title', 'content', 'source', 'agent',
  'cwd', 'branch', 'row_id', 'memory_id',
]);
const MESSAGE_ROW_KEYS = Object.freeze([
  'session_id', 'ctm_session_id', 'agent_session_id', 'conversation_id', 'message_index', 'role',
  'timestamp', 'content', 'content_hash',
]);
// A proved paged-read omission stub keeps ONLY these closed fields — the renderer turns them into one
// fixed bounded notice. Anything else on the raw payload is dropped, never forwarded.
const OMISSION_PAYLOAD_KEYS = Object.freeze([
  'available', 'details_available_from', 'raw_bytes', 'raw_bytes_at_least',
]);
const OMITTED_DETAILS = 'canonical_provider_transcript';

// The closed transfer vocabulary: the existing bounded transport facts plus this boundary's own
// envelope disclosure.
const TRANSFER_KEYS = Object.freeze([
  'full_context_supported', 'unbounded_reads_deprecated', 'served_from', 'jsonl_fallback_used',
  'deduped', 'token_budget', 'truncated', 'byte_budget', 'byte_budget_scope', 'serialized_bytes',
  'structural_floor_bytes', 'omission_reason',
]);

// The one legitimate mode vocabulary (the renderer switches on mode !== 'full').
const MODEL_MODES = Object.freeze(['auto', 'compact', 'full']);
// The reader's own coverage shape for this tool (`lib/linked-coverage-derive.js`).
const PACK_COVERAGE_SHAPE = 'page';

// Omission order: raw messages first, then session metadata, then curated summaries — the EXISTING
// `trimContextToBudget` priority — and only then the fixed envelope's own variable fields. Rows are
// dropped from the END of each array, so the newest/highest-priority selection survives.
const OMISSION_ORDER = Object.freeze([
  'messages', 'sessions', 'summaries', 'selected_session_ids', 'query', 'task', 'gapCodes',
]);

// The two codes the omission loop may never trim, for two different reasons: `truncated_bytes` is this
// boundary's OWN disclosure of what it omitted, and `source_unavailable` is UPSTREAM reader evidence (a
// reader that could not read the source, or a failed pack) — it is preserved because it is evidence, not
// because it is classified as a disclosure. Both are present whenever they apply.
const DISCLOSURE_GAP_CODES = Object.freeze(['truncated_bytes', 'source_unavailable']);
// The rebuilt coverage carries a BOUNDED, deduplicated set of the reader's own code literals. The
// envelope is duplicated (content JSON item + structuredContent) and the disclosed floor is hard, so
// a hostile/verbose reader cannot spend it all on gap lines.
const MAX_REBUILT_GAPS = 3;

// FIXED one-line details for the reader's gap codes: the original detail string may quote task text
// or an exception, and is never forwarded — and a fixed literal is also what keeps the rebuilt
// envelope inside its disclosed floor. A code this map does not name keeps the generic detail.
const FIXED_GAP_DETAIL = Object.freeze({
  more_before: 'older items exist',
  more_after: 'newer items exist',
  more_replies: 'thread incomplete',
  more_results: 'more results exist',
  truncated_bytes: 'trimmed to the byte envelope',
  names_unresolved: 'ids lack names',
  source_unavailable: 'source unreadable',
  permission_denied: 'permission denied',
});
const GENERIC_GAP_DETAIL = 'the reader reported an incomplete result';
const ANCHOR_KIND = CONTEXT_PACK_TOOL;
const ANCHOR_FALLBACK_ID = 'ctm-db';

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
// A hostile input must never cause more than this many serializations; the geometric drop below
// keeps the real count O(log n) for the rows.
const MAX_SERIALIZE_PASSES = 8;

/**
 * The standard scalar-string test (ECMAScript `String.prototype.isWellFormed`). A lone surrogate is
 * NOT a scalar value: it serializes as six escaped bytes and is dropped (with a disclosed loss)
 * rather than normalized into a look-alike. Paired surrogates — emoji, CJK, astral planes — pass.
 */
function isScalarWellFormed(value) {
  return value.isWellFormed();
}

/** A bounded, control-character-free, well-formed scalar string, or null. Never a look-alike value. */
function boundedString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    && !CONTROL_CHARS_RE.test(value)
    && isScalarWellFormed(value)
    ? value
    : null;
}

/**
 * Project one caller-supplied identifier array. Inspects at most `MAX_INSPECTED_ARRAY_ITEMS` elements,
 * keeps at most `maxItems`, and reports `loss` whenever an element was NOT represented in the output —
 * beyond either bound, or not a representable id at all. A caller that drops evidence must say so.
 *
 * A PRESENT non-array is a malformed collection, not an empty one: the caller supplied evidence this
 * boundary cannot represent, so it is a loss and must be disclosed. Only an ABSENT value
 * (`undefined`/`null`) is the legitimate empty case. The value itself is never inspected, stringified
 * or otherwise walked — presence alone decides.
 */
function boundedIdArray(value, maxItems) {
  if (!Array.isArray(value)) return { ids: [], loss: value !== undefined && value !== null };
  const inspected = Math.min(value.length, MAX_INSPECTED_ARRAY_ITEMS);
  const ids = [];
  let loss = value.length > MAX_INSPECTED_ARRAY_ITEMS;
  for (let index = 0; index < inspected; index += 1) {
    if (ids.length >= maxItems) { loss = true; break; }
    const id = boundedString(typeof value[index] === 'string' ? value[index] : null, MAX_ID_LENGTH);
    if (id) ids.push(id);
    else loss = true;
  }
  return { ids, loss };
}

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The existing token-budget normalization, delegated to its ONE canonical implementation. */
function normalizeModelTokenBudget(value) {
  return normalizeTokenBudget(value);
}

/** The disclosed byte envelope of one normalized token budget. */
function byteLimitFor(tokenBudget) {
  return Math.max(STRUCTURAL_FLOOR_BYTES, BYTES_PER_TOKEN * tokenBudget);
}

function normalizeMode(value) {
  return typeof value === 'string' && value.length <= MAX_MODE_LENGTH && MODEL_MODES.includes(value)
    ? value
    : 'auto';
}

/**
 * Project ONE row through an explicit closed whitelist. Strings stay bounded strings, counts stay
 * safe non-negative integers, and a nested array of identifiers stays a bounded array of identifiers;
 * every other value — and every key outside the whitelist — is dropped.
 */
function projectRow(row, keys) {
  const source = row && typeof row === 'object' && !Array.isArray(row) ? row : {};
  const out = {};
  let loss = false;
  for (const key of keys) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      const nested = boundedIdArray(value, MAX_MODEL_SESSION_IDS);
      loss = loss || nested.loss;
      if (nested.ids.length) out[key] = nested.ids;
      continue;
    }
    if (typeof value === 'string') {
      // This applies to the FIXED LABEL guard only (`boundedString`). A ROW BODY is kept WHOLE or
      // the row is omitted by the existing byte fit — never partially dropped, which would leave a
      // title-only shell with no evidence that its content was lost. A JSON-escaped ill-formed body is
      // legal JSON and either fits as-is or takes the whole row with it.
      if (value.length) out[key] = value;
      continue;
    }
    if (typeof value === 'boolean') { out[key] = value; continue; }
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  return { row: out, loss };
}

/** The bounded omission stub a paged read stamps; only the closed fields survive. */
function projectOmissionPayload(row) {
  if (row?.omitted !== true) return null;
  const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
    ? row.payload
    : null;
  if (!payload) return null;
  const out = {};
  for (const key of OMISSION_PAYLOAD_KEYS) {
    const value = payload[key];
    if (key === 'available') {
      if (typeof value === 'boolean') out[key] = value;
    } else if (key === 'details_available_from') {
      if (boundedString(value, 64) === OMITTED_DETAILS) out[key] = OMITTED_DETAILS;
    } else if (safeCount(value) !== null) {
      out[key] = value;
    }
  }
  return out;
}

/** One message row: the closed message fields plus, for a proved stub, its closed payload. */
function projectMessage(row) {
  const projected = projectRow(row, MESSAGE_ROW_KEYS);
  const out = projected.row;
  const payload = projectOmissionPayload(row);
  if (payload) {
    out.omitted = true;
    out.payload = payload;
  }
  return { row: out, loss: projected.loss };
}

/**
 * Project one caller-supplied row array. Never iterates past `MAX_MODEL_ROWS`, projects every inspected
 * row through the closed whitelist, and reports the loss when the caller supplied more rows than the
 * boundary keeps (or a row carried more identifiers than it keeps).
 *
 * As in `boundedIdArray`: a PRESENT non-array is a malformed collection whose contents this boundary
 * cannot represent, so it is a loss and is disclosed; an ABSENT value is the legitimate empty
 * case. The malformed value is never read, stringified or walked — presence alone decides.
 */
function projectRows(value, keys, project) {
  const source = Array.isArray(value) ? value : [];
  const inspected = Math.min(source.length, MAX_MODEL_ROWS);
  const rows = [];
  let loss = source.length > MAX_MODEL_ROWS || (value !== undefined && value !== null && !Array.isArray(value));
  for (let index = 0; index < inspected; index += 1) {
    const projected = project(source[index], keys);
    loss = loss || projected.loss;
    rows.push(projected.row);
  }
  return { rows, loss };
}

/** The bounded existing transfer facts of the incoming pack (never the raw object). */
function projectTransfer(pack) {
  const transfer = pack?.transfer && typeof pack.transfer === 'object' ? pack.transfer : {};
  return {
    full_context_supported: transfer.full_context_supported === true,
    unbounded_reads_deprecated: transfer.unbounded_reads_deprecated === true,
    served_from: boundedString(transfer.served_from, MAX_SOURCE_LENGTH),
    jsonl_fallback_used: transfer.jsonl_fallback_used === true,
    deduped: transfer.deduped === true,
    truncated: transfer.truncated === true,
  };
}

/**
 * The state the ONE row-selection mechanism works on. Every scope builds this the same way, so no
 * scope can diverge about which rows are retained.
 */
function stateFromPack(pack) {
  const failed = !(pack && typeof pack === 'object' && pack.ok === true);
  const sessions = failed ? { rows: [], loss: false } : projectRows(pack.sessions, SESSION_ROW_KEYS, projectRow);
  const summaries = failed ? { rows: [], loss: false } : projectRows(pack.summaries, SUMMARY_ROW_KEYS, projectRow);
  const messages = failed ? { rows: [], loss: false } : projectRows(pack.messages, MESSAGE_ROW_KEYS, projectMessage);
  // The selected primary is chosen by PRESENCE, never by truthiness. `||` would let an explicit
  // malformed `false`/`0`/`''` primary fall through to the legacy alias array (or to nothing), losing
  // the malformation entirely; a present value — representable or not — is the one that is projected
  // and, when malformed, disclosed. The legacy `selected_session_aliases` is used only when the primary
  // is genuinely ABSENT.
  const selectedValue = pack?.selected_session_ids !== undefined && pack?.selected_session_ids !== null
    ? pack.selected_session_ids
    : pack?.selected_session_aliases;
  const selected = failed
    ? { ids: [], loss: false }
    : boundedIdArray(selectedValue, MAX_MODEL_SESSION_IDS);
  const gaps = failed ? { codes: [], loss: false } : fixedGapCodes(pack?.coverage);
  // The reader reports its own truncation in BOTH places it can appear; either one is a loss.
  const readerTruncated = !failed && (pack?.truncated === true || pack?.transfer?.truncated === true);
  // Preselection loss: rows/ids/gap codes the caller supplied that this boundary does not represent.
  // The rebuilt coverage can carry at most `MAX_REBUILT_GAPS` codes including its own disclosures, so a
  // reader reporting more codes than that loses one — and that, too, is a loss and must be disclosed.
  const readerCapacity = Math.max(0, MAX_REBUILT_GAPS - ((failed ? 1 : 0) + (readerTruncated ? 1 : 0)));
  const preselectedLoss = sessions.loss || summaries.loss || messages.loss || selected.loss || gaps.loss
    || gaps.codes.length > readerCapacity;
  return {
    ok: !failed,
    source: boundedString(pack?.source, MAX_SOURCE_LENGTH) || ANCHOR_FALLBACK_ID,
    reason: failed ? (boundedString(pack?.reason, MAX_REASON_LENGTH) || 'ctm_context_unavailable') : null,
    task: !failed && typeof pack?.task === 'string' ? pack.task : '',
    query: !failed && typeof pack?.query === 'string' ? pack.query : '',
    selected_session_ids: selected.ids,
    sessions: sessions.rows,
    summaries: summaries.rows,
    messages: messages.rows,
    truncated: readerTruncated,
    loss: preselectedLoss,
    transfer: failed ? {} : projectTransfer(pack),
    // Coverage INPUT: the reader's own gap codes (bounded, deduplicated) and its coverage shape. The
    // anchor, detail, next args and notice text of the original are never kept.
    gapCodes: gaps.codes,
    // The reader's own shape for this tool (`lib/linked-coverage-derive.js#deriveContextPack`); it is
    // the only shape this boundary rebuilds, never a caller-supplied one.
    shape: PACK_COVERAGE_SHAPE,
  };
}

/**
 * The reader's own reported gap codes, in order, deduplicated, restricted to the closed code set, and
 * inspected under an explicit bound. Any reported gap this boundary does not represent — past the
 * inspection bound, or carrying a code outside the closed set — is reported as `loss`, never dropped in
 * silence (a duplicate of an already-represented code is not a loss: the code IS represented).
 */
function fixedGapCodes(coverage) {
  const gaps = coverage && Array.isArray(coverage.gaps) ? coverage.gaps : [];
  const inspected = Math.min(gaps.length, MAX_INSPECTED_GAPS);
  const codes = [];
  let loss = gaps.length > MAX_INSPECTED_GAPS;
  for (let index = 0; index < inspected; index += 1) {
    const gap = gaps[index];
    const code = gap && typeof gap === 'object' ? gap.code : null;
    if (typeof code !== 'string' || !GAP_CODES.includes(code)) { loss = true; continue; }
    if (!codes.includes(code)) codes.push(code);
  }
  return { codes, loss };
}

/**
 * A bounded context-pack anchor. Deliberately the READER identity and its bounded source name —
 * never the raw task/query text (which the original anchor retained), never a session id, never an
 * unbounded value: the anchor is re-emitted in the envelope, so it must not be a size side channel.
 */
function boundedAnchor(state) {
  return { kind: ANCHOR_KIND, id: boundedString(state.source, MAX_ANCHOR_LENGTH) || ANCHOR_FALLBACK_ID };
}

function retainedRowCount(state) {
  return state.sessions.length + state.summaries.length + state.messages.length;
}

/**
 * Rebuild the coverage envelope with the EXISTING builder: fixed gap details, a bounded anchor, the
 * actual retained row count, and a continuation that may cite only retained ids and bounded options.
 * Returns null when there is nothing to disclose (so a complete result claims nothing).
 */
function rebuildCoverage(state, { omitted, continuation }) {
  const codes = boundedGapCodes(state, { omitted });
  if (codes.length === 0) return null;
  return buildCoverage({
    anchor: boundedAnchor(state),
    shape: state.shape,
    fetched: { count: retainedRowCount(state) },
    gaps: codes.map((code) => ({
      code,
      detail: FIXED_GAP_DETAIL[code] || GENERIC_GAP_DETAIL,
      next: code === 'truncated_bytes' && omitted ? continuation : null,
    })),
  });
}

/**
 * The rebuilt code set: this boundary's own DISCLOSURE codes first (so a loss is always visible and
 * can never be crowded out), then the reader's own codes, deduplicated and bounded. A reader that
 * reports more codes than the bound loses its lowest-priority ones; the omission loop below can still
 * shrink the set further when the byte envelope demands it — but never below the disclosure.
 */
function boundedGapCodes(state, { omitted }) {
  const codes = [];
  const disclosures = [];
  if (state.ok === false) disclosures.push('source_unavailable');
  if (omitted) disclosures.push('truncated_bytes');
  for (const code of [...disclosures, ...state.gapCodes]) {
    if (codes.length >= MAX_REBUILT_GAPS) break;
    if (!codes.includes(code)) codes.push(code);
  }
  return codes;
}

/**
 * The bounded continuation: only ids RETAINED in the current document, plus bounded options — or null
 * when no retained id is left to cite (an empty `session_ids` list is not a useful continuation, and
 * `next: null` is the honest answer).
 */
function boundedContinuation(state, { budget, mode }) {
  const ids = state.selected_session_ids.slice(0, MAX_CONTINUATION_IDS);
  if (ids.length === 0) return null;
  return { tool: CONTEXT_PACK_TOOL, args: { session_ids: ids, token_budget: budget, mode } };
}

/**
 * The closed resource links for the RETAINED sessions only, in the production shape. An omitted row
 * contributes nothing — a link can never be a side channel for a title or URI that did not fit.
 */
function safeResourceLinks(state) {
  const links = [];
  for (const session of state.sessions) {
    if (links.length >= MAX_RESOURCE_LINKS) break;
    const id = boundedString(session.session_id, MAX_ID_LENGTH);
    if (!id) continue;
    const uri = `memda-session://ctm/${encodeURIComponent(id)}/compact`;
    if (links.some((link) => link.uri === uri)) continue;
    links.push({
      type: 'resource_link',
      uri,
      name: `CTM session ${id}`,
      description: 'Compact CTM session context linked from Memda tool output',
      mimeType: 'text/markdown',
      annotations: { audience: ['assistant'], priority: 0.85 },
    });
  }
  return links;
}

/** The closed transfer object of one emitted pack. */
function emittedTransfer(state, { budget, scope, omitted, serializedBytes }) {
  const truncated = Boolean(state.truncated || omitted);
  return {
    full_context_supported: state.transfer.full_context_supported === true,
    unbounded_reads_deprecated: state.transfer.unbounded_reads_deprecated === true,
    served_from: state.transfer.served_from ?? null,
    jsonl_fallback_used: state.transfer.jsonl_fallback_used === true,
    deduped: state.transfer.deduped === true,
    token_budget: budget,
    truncated,
    byte_budget: byteLimitFor(budget),
    byte_budget_scope: scope,
    serialized_bytes: serializedBytes,
    structural_floor_bytes: STRUCTURAL_FLOOR_BYTES,
    omission_reason: truncated ? OMISSION_REASON : null,
  };
}

/**
 * The closed pack document, emitted in MODEL_PACK_KEYS order (with `reason` only for a failure and
 * the coverage/notice fields on the reader envelope). `serializedBytes` is supplied by the exact-size
 * correction, which re-renders the SAME retained rows through the REAL renderer.
 */
function buildPackDocument(state, { mode, budget, scope, omitted, serializedBytes, continuation }) {
  // A refusal has nothing to render: its `text` is empty rather than a header with no content.
  const text = state.ok === false ? '' : renderContextMarkdown({
    task: state.task,
    sessions: state.sessions,
    summaries: state.summaries,
    messages: state.messages,
    transfer: { truncated: Boolean(state.truncated || omitted) },
  }, { compact: mode !== 'full' });
  const pack = {
    ok: state.ok === true,
    source: state.source,
    ...(state.ok === false ? { reason: state.reason } : {}),
    task: state.task,
    query: state.query,
    mode,
    selected_session_ids: state.selected_session_ids,
    sessions: state.sessions,
    summaries: state.summaries,
    messages: state.messages,
    text,
    transfer: emittedTransfer(state, { budget, scope, omitted, serializedBytes }),
  };
  // MANDATORY: whenever anything was omitted, failed or reported incomplete, the machine-readable
  // coverage (and therefore its human notice lines in `content`) is part of the document. Nothing in the
  // fit loop below may drop it.
  const coverage = rebuildCoverage(state, { omitted, continuation });
  return coverage ? { ...pack, coverage } : pack;
}

/** The COMPLETE MCP tool-result envelope: rebuilt content (notices + JSON item + links) and pack. */
function buildToolResultEnvelope(state, options) {
  const structuredContent = buildPackDocument(state, options);
  return {
    content: toolResultContent(structuredContent, safeResourceLinks(state)),
    structuredContent,
  };
}

/**
 * Serialize with an EXACT `serialized_bytes`. Its own digits consume bytes (and its value is part of
 * the measured document), so a value is only reported once the document produced BY that value
 * measures the same — a bounded correction, never an unbounded re-render loop.
 */
function serializeWithExactSize(build) {
  let value = 0;
  for (let pass = 0; pass < MAX_SERIALIZE_PASSES; pass += 1) {
    const json = JSON.stringify(build(value));
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes === value) return { json, bytes };
    value = bytes;
  }
  const json = JSON.stringify(build(value));
  return { json, bytes: Buffer.byteLength(json, 'utf8') };
}

/**
 * Drop ONE step's worth of the omission order: a quarter of an array's tail (at least one row) or a
 * whole variable envelope string. Geometric, so the whole omission loop stays O(log n)
 * serializations rather than one per row.
 */
function omitOnce(state, step) {
  if (step === 'gapCodes') {
    // The LAST resort: the reader's own gap lines are re-emitted (twice: as notices and inside the
    // coverage envelope) and the disclosed floor is hard. Drop the lowest-priority reader code — never
    // a disclosure code, which is what makes the loss visible at all.
    const prior = state.gapCodes.filter((code) => !DISCLOSURE_GAP_CODES.includes(code));
    if (prior.length === 0) return false;
    state.gapCodes = state.gapCodes.filter((code) => code !== prior[prior.length - 1]);
    return true;
  }
  if (step === 'task' || step === 'query') {
    if (!state[step]) return false;
    state[step] = '';
    return true;
  }
  const list = state[step];
  if (!Array.isArray(list) || list.length === 0) return false;
  const dropCount = Math.max(1, Math.floor(list.length / 4));
  state[step] = list.slice(0, list.length - dropCount);
  return true;
}

/**
 * THE one selection/budget mechanism. `build(state, options)` produces the document that is actually
 * measured (the pack alone, or the complete tool-result envelope with its notices, links and both
 * representations), so a scope only supplies a cost shape — the row selection, the omission order and
 * the exact-size fixed point are shared.
 */
function fitState(state, { mode, budget, scope, limit }) {
  // Both of these are already true BEFORE any budget-driven omission: the reader's own truncation, and
  // the caller's preselection loss (rows/ids/gap codes this boundary does not represent). They are
  // therefore disclosed from the first measurement on.
  let omitted = state.truncated || state.loss;
  let continuationAllowed = true;
  const measure = () => serializeWithExactSize((serializedBytes) => {
    const options = {
      mode,
      budget,
      scope,
      omitted,
      serializedBytes,
      // Recomputed from the CURRENT retained state on EVERY measurement, so the continuation can only
      // ever cite ids still present in the document it is attached to.
      continuation: continuationAllowed ? boundedContinuation(state, { budget, mode }) : null,
    };
    return scope === BYTE_BUDGET_SCOPE.toolResult
      ? buildToolResultEnvelope(state, options)
      : buildPackDocument(state, options);
  });
  let measured = measure();
  for (const step of OMISSION_ORDER) {
    while (measured.bytes > limit) {
      if (!omitOnce(state, step)) break;
      omitted = true;
      measured = measure();
    }
    if (measured.bytes <= limit) break;
  }
  if (measured.bytes > limit && continuationAllowed) {
    // The continuation could not fit: drop it rather than shrink anything else. The gap itself stays,
    // so the loss is still disclosed (never a silent completeness claim).
    continuationAllowed = false;
    measured = measure();
  }
  // Bounded by construction: with every row array empty, every variable string blank, the continuation
  // dropped and the gap codes deduplicated against the closed set, the remaining document is the
  // fixed envelope plus at most a few fixed notice lines — inside the 4096-byte floor (see the header's
  // measured worst case). Coverage and its notice are NEVER dropped; the geometric omission order above
  // is the only thing that shrinks an over-budget document.
  return { json: measured.json, bytes: measured.bytes, omitted };
}

function project(pack, { tokenBudget, mode, scope }) {
  const budget = normalizeModelTokenBudget(tokenBudget);
  return fitState(stateFromPack(pack), {
    mode: normalizeMode(mode),
    budget,
    scope,
    limit: byteLimitFor(budget),
  });
}

/**
 * The pack-only view of the same mechanism (used by tests and by any caller that already carries its
 * own envelope). The PRODUCTION contract is `boundContextPackToolResult()` below.
 */
function projectModelContextPack(pack, { token_budget: tokenBudget, mode } = {}) {
  return JSON.parse(project(pack, { tokenBudget, mode, scope: BYTE_BUDGET_SCOPE.pack }).json);
}

/**
 * THE production boundary: bound ONE complete MCP tool-result envelope. `toolName` is the tool being
 * called; `toolArgs` supplies the requested token budget. Every tool except `memda_context_pack`
 * returns `envelope` by IDENTITY (byte-compatible, no copy, no re-serialization).
 *
 * For `memda_context_pack`, `envelope` (already composed by the caller with coverage and resource
 * links) is IGNORED as content: both representations are rebuilt from the closed projection, and the
 * result is guaranteed to fit `max(4096, 4 x token_budget)` bytes, measured on the complete
 * `{ content, structuredContent }` document.
 */
function boundContextPackToolResult(toolName, toolArgs, envelope) {
  if (toolName !== CONTEXT_PACK_TOOL) return envelope;
  if (!envelope || typeof envelope !== 'object') return envelope;
  const fitted = project(envelope.structuredContent, {
    tokenBudget: toolArgs?.token_budget,
    mode: toolArgs?.mode,
    scope: BYTE_BUDGET_SCOPE.toolResult,
  });
  return JSON.parse(fitted.json);
}

/**
 * The bounded, CLOSED session pointer rows a preflight summary keeps: at most `MAX_POINTER_ROWS`, and
 * only identifier/title scalars through the bounded guard. An omitted row contributes nothing here, and
 * nothing else on the row is copied — no payload, no query, no unbounded label.
 */
function boundedPointerRows(value) {
  const source = Array.isArray(value) ? value : [];
  const inspected = Math.min(source.length, MAX_POINTER_ROWS);
  const rows = [];
  for (let index = 0; index < inspected; index += 1) {
    const row = source[index] && typeof source[index] === 'object' && !Array.isArray(source[index])
      ? source[index]
      : {};
    const out = {};
    for (const key of POINTER_ROW_KEYS) {
      const scalar = boundedString(row[key], MAX_ID_LENGTH);
      if (scalar) out[key] = scalar;
    }
    if (Object.keys(out).length > 0) rows.push(out);
  }
  return rows;
}

/**
 * The closed, bounded per-leg status map of a preflight summary (never the raw leg object). A flag is
 * reported ONLY when the leg actually carries a boolean — an absent `ok` is not `true`, and a missing
 * count is not 0 (the real un-searched legs carry `{searched: false, count: 0}` and no `ok` at all, so
 * inventing either would turn "never looked" into "looked and found nothing").
 */
function boundedLookupSources(sources) {
  const source = isRecord(sources) ? sources : {};
  const out = {};
  for (const key of LOOKUP_SOURCE_KEYS) {
    const leg = source[key];
    if (!isRecord(leg)) continue;
    out[key] = {
      searched: typeof leg.searched === 'boolean' ? leg.searched : null,
      ok: typeof leg.ok === 'boolean' ? leg.ok : null,
      count: safeCount(leg.count),
      reason: boundedString(leg.reason, MAX_REASON_LENGTH) || null,
    };
  }
  return out;
}

/**
 * The explicit preflight omission summary that replaces a hint's raw lookup. It names the
 * omission and keeps bounded status diagnostics plus the retained pointer rows — never the raw query,
 * the raw evidence arrays or the embedded pack. A lookup without an `ok` flag reports `ok: null`.
 */
function preflightLookupSummary(lookup) {
  const record = isRecord(lookup) ? lookup : {};
  return {
    omitted: true,
    reason: PREFLIGHT_OMISSION_REASON,
    ok: typeof record.ok === 'boolean' ? record.ok : null,
    ...(record.degraded === true ? { degraded: true } : {}),
    code: boundedString(record.code, MAX_SOURCE_LENGTH) || null,
    failure_reason: boundedString(record.reason, MAX_REASON_LENGTH) || null,
    sources: boundedLookupSources(record.sources),
    session_results: boundedPointerRows(record.session_results),
  };
}

/**
 * The preflight envelope's own coverage, rebuilt from FIXED codes and a BOUNDED anchor.
 * The derived envelope's gap CODES are GENUINE upstream outcomes (`deriveContextHint` /
 * `failedSourceGaps`: an unavailable leg, a failed landing probe, a permission refusal), so they are
 * preserved — deduplicated, restricted to the closed set, inspected under a bound — with the fixed
 * detail and `next: null`. What is NOT reused is the derived detail text (`source "x" is unavailable:
 * <raw error>`) or its raw-query anchor: either would recreate the payload the projection omitted.
 * `truncated_bytes` is appended for the projection itself. This envelope is not the pack floor's, so
 * every known code may survive — bounded by the closed GAP_CODES set, not by the pack rebuild cap.
 */
function preflightCoverage(result, summary) {
  const record = isRecord(result) ? result : {};
  const upstream = isRecord(record.coverage) && Array.isArray(record.coverage.gaps) ? record.coverage.gaps : [];
  const inspected = Math.min(upstream.length, MAX_INSPECTED_GAPS);
  const codes = [];
  for (let index = 0; index < inspected; index += 1) {
    const gap = upstream[index];
    const code = isRecord(gap) ? gap.code : null;
    if (typeof code === 'string' && GAP_CODES.includes(code) && !codes.includes(code)) codes.push(code);
  }
  if (!codes.includes('truncated_bytes')) codes.push('truncated_bytes');
  const lookupSources = isRecord(record.sources) && isRecord(record.sources.lookup) ? record.sources.lookup : {};
  return buildCoverage({
    anchor: {
      kind: HINT_TOOL,
      id: boundedString(lookupSources.ctm_sessions?.source, MAX_ANCHOR_LENGTH) || ANCHOR_FALLBACK_ID,
    },
    shape: HINT_COVERAGE_SHAPE,
    fetched: { count: summary.session_results.length },
    gaps: codes.map((code) => ({
      code,
      detail: FIXED_GAP_DETAIL[code] || GENERIC_GAP_DETAIL,
      next: null,
    })),
  });
}

/**
 * Project a pack EMBEDDED in another tool's result with the pack-only mechanism. An
 * ABSENT pack stays null; a present-but-malformed one (a huge string, a number, an array) is NOT
 * passed through — it takes the same closed projector, which yields the safe `ok:false`
 * `source_unavailable` refusal document at the pack's own budget.
 */
function projectEmbeddedPack(pack) {
  if (pack === null || pack === undefined) return null;
  return projectModelContextPack(pack, {
    token_budget: pack?.transfer?.token_budget,
    mode: pack?.mode,
  });
}

/**
 * THE production model-facing composition. `result` is the tool's complete internal
 * result — still the telemetry input, unchanged — and `buildLinks(toolName, result)` is the caller's
 * existing resource-link callback.
 *
 *   - `memda_context_pack`: the bounded builder runs DIRECTLY. The raw pack is never serialized and no
 *     raw resource link is ever built for it. A malformed value (null, a primitive, an array) takes
 *     the projector's own safe closed `source_unavailable` refusal — never a raw passthrough.
 *   - `memda_lookup_context` / `memda_context_hint`: the known embedded pack is projected
 *     after the internal merge — a present-but-malformed pack through the SAME closed projector, an
 *     absent one stays null; a preflight hint replaces its raw lookup with the explicit omission
 *     summary and rebuilds its coverage and notice from the fixed codes.
 *   - EVERY other tool — and any non-record result at all (null, string, number, boolean, array) —
 *     keeps the original composer envelope `{content: toolResultContent(result, buildLinks(toolName,
 *     result)), structuredContent: result}` with its original structured value.
 */
function composeModelToolResult(toolName, toolArgs, result, buildLinks) {
  if (toolName === CONTEXT_PACK_TOOL) {
    // No raw content, no raw links: the bounded builder IS this tool's composition.
    return JSON.parse(project(result, {
      tokenBudget: toolArgs?.token_budget,
      mode: toolArgs?.mode,
      scope: BYTE_BUDGET_SCOPE.toolResult,
    }).json);
  }
  let composed = result;
  if (toolName === LOOKUP_TOOL && isRecord(result) && result.context_pack !== undefined && result.context_pack !== null) {
    composed = { ...result, context_pack: projectEmbeddedPack(result.context_pack) };
  } else if (toolName === HINT_TOOL && isRecord(result) && result.lookup !== undefined && result.lookup !== null) {
    const mode = boundedString(toolArgs?.mode, MAX_MODE_LENGTH)?.toLowerCase() || '';
    if (RETAINED_HINT_MODES.includes(mode) && isRecord(result.lookup)) {
      composed = {
        ...result,
        lookup: result.lookup.context_pack === undefined || result.lookup.context_pack === null
          ? result.lookup
          : { ...result.lookup, context_pack: projectEmbeddedPack(result.lookup.context_pack) },
      };
    } else {
      const summary = preflightLookupSummary(result.lookup);
      composed = { ...result, lookup: summary, coverage: preflightCoverage(result, summary) };
      // The DERIVED `coverage_notice` mirror is discarded, never kept: its text quotes the raw source
      // error and its gap set belongs to the derived anchor. Rebuild it from the NEW fixed coverage so
      // the mirror, the machine gaps and the content notices all agree.
      composed.coverage_notice = coverageNoticeLines(composed.coverage).join('\n');
    }
  }
  const links = typeof buildLinks === 'function' ? buildLinks(toolName, composed) : [];
  return { content: toolResultContent(composed, links), structuredContent: composed };
}

module.exports = {
  CONTEXT_PACK_TOOL,
  LOOKUP_TOOL,
  HINT_TOOL,
  PREFLIGHT_OMISSION_REASON,
  RETAINED_HINT_MODES,
  MAX_POINTER_ROWS,
  POINTER_ROW_KEYS,
  HINT_COVERAGE_SHAPE,
  LOOKUP_SOURCE_KEYS,
  MODEL_PACK_KEYS,
  ENVELOPE_EXTRA_KEYS,
  FAILURE_ONLY_KEYS,
  SESSION_ROW_KEYS,
  SUMMARY_ROW_KEYS,
  MESSAGE_ROW_KEYS,
  TRANSFER_KEYS,
  MODEL_MODES,
  OMISSION_REASON,
  BYTE_BUDGET_SCOPE,
  BYTES_PER_TOKEN,
  STRUCTURAL_FLOOR_BYTES,
  DEFAULT_TOKEN_BUDGET,
  MAX_MODEL_ROWS,
  MAX_INSPECTED_ARRAY_ITEMS,
  MAX_INSPECTED_GAPS,
  MAX_REBUILT_GAPS,
  MAX_RESOURCE_LINKS,
  MAX_CONTINUATION_IDS,
  normalizeModelTokenBudget,
  byteLimitFor,
  projectModelContextPack,
  boundContextPackToolResult,
  composeModelToolResult,
};
