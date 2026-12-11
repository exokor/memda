'use strict';

// Shared "session messages projection" for apiSessionMessages. The projection is the work that
// turns a fetched message page into the render-ready array the browser receives: merge the live
// stream tail -> apply exclusions (codex-synthetic / provider-generated / user hide-list) -> attach
// image refs. On large conversations this blocked the main event loop ~1.8-2.0s
// (apiSessionMessages:project / :projectPage perf-lag). The merge + image-ref attach are pure and
// DB-free, and the exclusion filter is a pure function of (messages, exclusionRows, codexFlag), so
// the WHOLE projection can run on the read-pool worker - the main thread just resolves the small
// inputs (a stream-event snapshot + exclusion rows + the codex flag + image manifests) and passes
// them in. server.js `_applySessionMessageExclusions` delegates to `applyExclusions` here, so the
// main-thread path and the worker path run literally the same code (parity by construction).
//
// CORRECTNESS: order is merge -> exclude (exclude the MERGED array for the visible output, exclude
// the BASE array only for the count); never exclude before merge. Text extraction uses
// session-messages-page.sessionMessageText (the array/object-aware mirror of server's
// _sessionMessageText) - NOT a scalar-only variant - or array-content messages mis-filter.

const crypto = require('crypto');
const { sessionMessageText } = require('./session-messages-page');
const { mergeMessagesWithStreamEvents } = require('./conversation-tail-merge');
const { attachSessionImageRefs } = require('./session-image-refs');
const { assignStableIds, messageStableId } = require('./message-identity');
const { memdaTurnResponseFields } = require('./memda-turn-projection');
const { DURABLE_KINDS } = require('@memda/shared/conversation-admission');
// This used to be a private, stale 4-kind subset
// (user_prompt/assistant_final/assistant_progress_summary/assistant_context_summary)
// that predates the 9-kind durable-row vocabulary (packages/shared/conversation-admission.js
// DURABLE_KINDS). Any v2 record whose kind wasn't in that stale set (context_note,
// assistant_progress, assistant_reasoning, reasoning_hidden, activity_summary) fell
// through to the role-based re-derivation below, which clobbered its real `kind` with
// a guessed 'user_prompt'/'assistant_final' -- silently corrupting every non-final,
// non-prompt durable row's kind. Use the single canonical set instead.
const DURABLE_HISTORY_KINDS = DURABLE_KINDS;
// session_message_rows assigns one of these closed kinds after the provider
// adapter has produced a render object. They are not the same thing as the
// legacy untyped rows sanitized below: activity and runtime-diagnostic rows
// intentionally carry metadata/tool payloads, and activity may be textless.
// Only preserve them when the page reader proved that the active Memda
// structured projection owns the exact HWM for this response.
const STRUCTURED_MEMDA_ROW_KINDS = new Set([
  'conversation',
  'runtime_diagnostic',
  'activity',
]);
const FORBIDDEN_HISTORY_TEXT_RE = /(?:^|\n)\s*\[(?:Tool(?: result)?|Reasoning|Shell|Patch|Web search|Unrecorded event)[^\]]*\]/i;

// Stamp a canonical, stable `id` on every served message so the client can dedup
// and apply append/replace-by-id instead of re-deriving identity heuristically
// (the second dedup system in stream-view.js). Purely additive — an older client
// ignores the unknown field — so it is on by default; CTM_MSG_STABLE_ID=0 opts out.
function _stableIdsEnabled() {
  return process.env.CTM_MSG_STABLE_ID !== '0';
}

// Lazy so a require cycle in session-history (large) can't break worker boot (mirrors
// lib/session-prompt-index.js).
let _isCodexSyntheticUserText = null;
function _codexSynthetic(text) {
  if (!_isCodexSyntheticUserText) {
    try { _isCodexSyntheticUserText = require('./session-history').isCodexSyntheticUserText; }
    catch { _isCodexSyntheticUserText = () => false; }
  }
  return _isCodexSyntheticUserText(text);
}

// Mirrors server.js _sessionMessageTextHash EXACTLY (sha256 of whitespace-normalized text).
function sessionMessageTextHash(text) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

// Pure body of server.js _applySessionMessageExclusions, with the codex decision + exclusion-row
// load lifted out to inputs (resolved on main). server's fn delegates here as the single source of truth.
function applyExclusions(messages, { exclusionRows = [], filterCodexSynthetic = false } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  // Exclusions are no longer text-based. A non-human user row is a
  // typed context_note that RENDERS as context — dropping it here is exactly
  // the "conversation loses the relay/notification" bug this change removes.
  // The only text-driven filter left is the Codex synthetic echo.
  const visible = filterCodexSynthetic
    ? messages.filter((msg) => {
        const role = String(msg?.role || '').trim();
        if (role !== 'user') return true;
        if (String(msg?.kind || '') === 'context_note') return true;
        return !_codexSynthetic(sessionMessageText(msg));
      })
    : messages;
  const rows = Array.isArray(exclusionRows) ? exclusionRows : [];
  if (!rows.length) return visible;
  const exact = new Set();
  const textOnly = new Set();
  for (const row of rows) {
    const role = String(row.role || '').trim();
    const hash = String(row.text_hash || '').trim();
    const ts = String(row.timestamp || '').trim();
    if (!hash) continue;
    if (ts) exact.add(`${role}\0${ts}\0${hash}`);
    else textOnly.add(`${role}\0${hash}`);
  }
  if (exact.size === 0 && textOnly.size === 0) return visible;
  return visible.filter((msg) => {
    const role = String(msg?.role || '').trim();
    const ts = String(msg?.timestamp || msg?.created_at || msg?.createdAt || '').trim();
    const hash = sessionMessageTextHash(sessionMessageText(msg));
    return !exact.has(`${role}\0${ts}\0${hash}`) && !textOnly.has(`${role}\0${hash}`);
  });
}

// Mirrors server.js _attachSessionImageRefs's gate: only attach when a user message actually
// carries an `[Image #N]` token (so an image-free page is a no-op even if manifests were passed).
const _IMAGE_TOKEN_RE = /\[Image #\d+\]/i;
function _attachImageRefsIfNeeded(messages, manifests) {
  if (!manifests || !Array.isArray(messages) || messages.length === 0) return messages;
  let has = false;
  for (const msg of messages) {
    if (msg && msg.role === 'user' && _IMAGE_TOKEN_RE.test(sessionMessageText(msg))) { has = true; break; }
  }
  if (!has) return messages;
  return attachSessionImageRefs(messages, manifests);
}

function _storedHistoryMessage(message, { preserveStructuredRows = false } = {}) {
  if (!message || typeof message !== 'object') return null;
  const explicitKind = String(message.kind || '').trim();
  const metadataKind = String(message?.metadata?.kind || '').trim();
  const text = sessionMessageText(message);
  if (preserveStructuredRows && STRUCTURED_MEMDA_ROW_KINDS.has(explicitKind)) {
    if (!text.trim() && explicitKind !== 'activity') return null;
    return { ...message, kind: explicitKind, text };
  }
  if (!text.trim() && explicitKind !== 'reasoning_hidden') return null;
  if (DURABLE_HISTORY_KINDS.has(explicitKind)) {
    // A non-human user row (context_note) is still role:'user', same predicate
    // as isTurnStart/_rowToMessage -- never re-derive role from anything but kind.
    const role = explicitKind === 'user_prompt' || explicitKind === 'context_note' ? 'user' : 'assistant';
    return { ...message, role, kind: explicitKind, text };
  }
  if (metadataKind === 'compact_summary') {
 // keep the
    // structured identity. The client's "Compacted context" divider fires on metadata.kind, and
    //  only accepts a v1+ capture — dropping the metadata here is what made the
    // summary render as the generic, body-hidden "System" card. The turn kind stays
    // assistant_context_summary (unchanged for every other reader/kind).
    return {
      role: 'assistant',
      kind: 'assistant_context_summary',
      text,
      timestamp: message.timestamp || '',
      metadata: Object.assign({}, message.metadata, { v: 1, kind: 'compact_summary' }),
    };
  }
  if (metadataKind || FORBIDDEN_HISTORY_TEXT_RE.test(text)
      || message.toolCalls || message.toolCall || message.reasoning || message.providerEnvelope) return null;
  const role = String(message.role || '').trim();
  if (role !== 'user' && role !== 'assistant') return null;
  return { ...message, role, kind: role === 'user' ? 'user_prompt' : 'assistant_final', text };
}

function _liveProgressEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const kind = String(event.kind || event?.data?.kind || '').trim();
  const activeTurnId = String(event.activeTurnId || event?.data?.activeTurnId || '').trim();
  if (event.live !== true && event?.data?.live !== true) return null;
  if (kind !== 'assistant_progress_summary' || !activeTurnId) return null;
  return {
    ...event,
    type: 'assistant',
    role: 'assistant',
    kind,
    turnId: String(event.turnId || event?.data?.turnId || activeTurnId),
    activeTurnId,
    live: true,
  };
}

const COMPACT_ACTIVITY_KINDS = new Set([
  'reasoning',
  'tool_call',
  'tool_result',
  'patch',
  'plan',
  'activity',
  'command',
]);
const COMPACT_ACTIVITY_PREFIX_RE = /^\s*(?:\[(?:Tool|Tool result|Reasoning|Patch)[^\]]*\]|(?:Exit code|Chunk ID|Plan updated|Success\. Updated|Would you like to run|Reason:|Bash\(|Read \d+ file|Listed \d+ director|Ran |Running |Waiting\.{0,3}|Process (?:exited|running)|Original token count:))/i;

function _compactRole(message) {
  return String(message?.role || '').trim().toLowerCase();
}

function _compactMetadata(message) {
  return message && message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
}

function _isConversationActivityDetail(message) {
  if (!message || typeof message !== 'object') return false;
  // Diagnostics are visible turn outcomes, not disposable tool chatter. If
  // compacted into a generic activity summary they lose their typed identity,
  // cause styling, repeat count, and the turn's issue counter.
  if (message.runtimeDiagnostic === true) return false;
  const role = _compactRole(message);
  if (role === 'user') return false;
  const meta = _compactMetadata(message);
  if (meta.sourceKind === 'subagent' && meta.originalRole === 'user') return false;
  const kind = String(meta.kind || '').trim();
  if (kind && COMPACT_ACTIVITY_KINDS.has(kind)) return true;
  const text = sessionMessageText(message);
  // Empty rows carry nothing to read — collapse them (an empty assistant is a
  // tool-only turn whose tool rows are captured separately as activity).
  if (!String(text || '').trim()) return true;
  // Assistant prose IS the conversation — keep ALL of it, even when it happens to start
  // with a word the activity-prefix heuristic catches (e.g. "Running the tests…"). Only
  // tool_call / tool_result / reasoning / system activity is omitted from the
  // reader-facing transcript instead of becoming synthetic SYSTEM cards.
  // (Previously every non-final assistant chunk was swept away as "progress chatter",
  // gutting long agentic turns.)
  if (role === 'assistant') return false;
  if (COMPACT_ACTIVITY_PREFIX_RE.test(text)) return true;
  if (role === 'system' || role === 'tool' || role === 'function') return true;
  return false;
}

function compactConversationMessages(messages) {
  const input = Array.isArray(messages) ? messages : [];
  if (input.length === 0) {
    return { messages: input, original_count: 0, compacted_count: 0, collapsed_count: 0, summary_count: 0 };
  }
  const out = [];
  let collapsed = 0;
  for (let i = 0; i < input.length; i += 1) {
    const message = input[i];
    if (_isConversationActivityDetail(message)) {
      collapsed += 1;
    } else {
      out.push(message);
    }
  }
  return {
    messages: out,
    original_count: input.length,
    compacted_count: out.length,
    collapsed_count: collapsed,
    summary_count: 0,
  };
}

// Budget summaries can be synthesized after stable-id projection. Fill only
// missing ids; pass-through user and assistant record ids remain unchanged.
function _fillMissingIds(messages) {
  if (!_stableIdsEnabled() || !Array.isArray(messages)) return messages;
  const used = new Set();
  for (const m of messages) { if (m && typeof m.id === 'string' && m.id) used.add(m.id); }
  let counter = 0;
  return messages.map((m) => {
    if (!m || typeof m !== 'object' || (typeof m.id === 'string' && m.id)) return m;
    const base = (typeof m.recordKey === 'string' && m.recordKey)
      || messageStableId(m)
      || `x:c:${counter++}`;
    // Monotonic `#f<k>` suffix (own namespace, distinct from assignStableIds'
    // `#<n>`) so the loop always terminates and never reuses a taken id.
    let id = base;
    let k = 1;
    while (used.has(id)) id = `${base}#f${k++}`;
    used.add(id);
    return { ...m, id };
  });
}

function _conversationBudgetDetail(page) {
  const total = Number(page?.total_messages);
  const first = Number(page?.first_message_index);
  const end = Number(page?.end_message_index);
  if (!Number.isFinite(total) || !Number.isFinite(first) || !Number.isFinite(end)) return null;
  const offset = Math.max(0, total - end);
  return { offset, endOffset: Math.max(offset, total - first) };
}

function _budgetPreviewMessage(message, maxChars) {
  const text = sessionMessageText(message);
  const limit = Math.max(64, Number(maxChars) || 64);
  const preview = text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
  return {
    id: message?.id,
    role: message?.role || 'message',
    text: preview,
    timestamp: message?.timestamp || message?.created_at || message?.createdAt || '',
    metadata: {
      sourceKind: 'ctm-budget-preview',
      truncated: text.length > preview.length,
      originalCharacters: text.length,
    },
  };
}

function _applyConversationBudget(messages, page, options = {}) {
  const input = Array.isArray(messages) ? messages : [];
  const maxMessages = Number.isFinite(options.maxMessages) && options.maxMessages > 2
    ? Math.floor(options.maxMessages)
    : Infinity;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 1024
    ? Math.floor(options.maxBytes)
    : Infinity;
  const originalBytes = Buffer.byteLength(JSON.stringify(input));
  if (input.length <= maxMessages && originalBytes <= maxBytes) {
    return { messages: input, budget: null };
  }

  const promptIndex = input.findIndex((message) => _compactRole(message) === 'user');
  const anchorIndex = promptIndex >= 0 ? promptIndex : 0;
  const selected = new Set(input.length ? [anchorIndex, input.length - 1] : []);
  const summary = {
    role: 'system',
    text: 'Earlier activity in this turn was hidden to keep the conversation responsive. Load activity to inspect it.',
    timestamp: String(input[input.length - 1]?.timestamp || ''),
    metadata: { sourceKind: 'ctm-page-budget-summary', compacted: true },
  };
  const build = () => {
    const ordered = [...selected].sort((a, b) => a - b).map((index) => input[index]);
    const insertAt = anchorIndex >= 0 && ordered[0] === input[anchorIndex] ? 1 : 0;
    ordered.splice(insertAt, 0, summary);
    return ordered;
  };

  for (let index = input.length - 2; index >= 0; index -= 1) {
    if (selected.has(index)) continue;
    if (selected.size + 1 >= maxMessages) break;
    selected.add(index);
    const candidate = build();
    if (Buffer.byteLength(JSON.stringify(candidate)) > maxBytes) {
      selected.delete(index);
      break;
    }
  }

  let bounded = build();
  while (bounded.length > 3 && Buffer.byteLength(JSON.stringify(bounded)) > maxBytes) {
    const removable = [...selected].sort((a, b) => a - b)
      .find((index) => index !== anchorIndex && index !== input.length - 1);
    if (removable === undefined) break;
    selected.delete(removable);
    bounded = build();
  }
  const omittedMessages = Math.max(0, input.length - selected.size);
  summary.metadata.omittedCount = omittedMessages;
  summary.metadata.originalBytes = originalBytes;
  if (Buffer.byteLength(JSON.stringify(bounded)) > maxBytes) {
    let previewChars = Math.max(64, Math.floor(maxBytes / Math.max(4, bounded.length * 2)));
    while (previewChars >= 64) {
      const previewed = bounded.map((message) => (
        message === summary ? message : _budgetPreviewMessage(message, previewChars)
      ));
      bounded = previewed;
      if (Buffer.byteLength(JSON.stringify(bounded)) <= maxBytes || previewChars === 64) break;
      previewChars = Math.max(64, Math.floor(previewChars / 2));
    }
  }
  return {
    messages: bounded,
    budget: {
      truncated: true,
      originalMessages: input.length,
      renderedMessages: bounded.length,
      omittedMessages,
      originalBytes,
      renderedBytes: Buffer.byteLength(JSON.stringify(bounded)),
      maxMessages: Number.isFinite(maxMessages) ? maxMessages : null,
      maxBytes: Number.isFinite(maxBytes) ? maxBytes : null,
      detail: _conversationBudgetDetail(page),
    },
  };
}

function applyConversationCompactionToPage(page, options = {}) {
  if (!options.compactConversation) return page;
  const compacted = compactConversationMessages(page?.messages || []);
  const filled = _fillMissingIds(compacted.messages);
  const bounded = _applyConversationBudget(filled, page, options);
  return {
    ...(page || {}),
    messages: _fillMissingIds(bounded.messages),
    conversationCompact: {
      mode: 'activity-hidden',
      originalMessages: compacted.original_count,
      renderedMessages: compacted.compacted_count,
      collapsedMessages: compacted.collapsed_count,
      summaryMessages: compacted.summary_count,
    },
    ...(bounded.budget ? { conversationBudget: bounded.budget } : {}),
  };
}

// The whole projection, off-thread-safe. Inputs are resolved + snapshotted on main:
//   baseMessages         - the fetched page (getMessagesPage/TurnPage)
//   streamEvents         - snapshot of the live stream ring (collectTimelineStreamEvents on main)
//   skipStreamTail       - true for offset>0 (matches server's extra.skipStreamTail)
//   exclusionRows        - _loadSessionMessageExclusions(sessionId) (DB, 2s-cached, on main)
//   filterCodexSynthetic - _shouldFilterCodexSyntheticMessages(...) (on main)
//   imageManifests       - readSessionImageRefs(sessionId) or null (read on main, gated)
// Returns counts (not arrays) for the base so main reconstructs visibleTailAdded/timelineFreshness
// exactly: visibleTailAdded = max(0, visibleMergedCount - visibleBaseCount).
function projectSessionMessagesPage({
  baseMessages,
  streamEvents = [],
  skipStreamTail = false,
  exclusionRows = [],
  filterCodexSynthetic = false,
  imageManifests = null,
  allowEmptyBase = true,
  preserveStructuredRows = false,
} = {}) {
  const base = (Array.isArray(baseMessages) ? baseMessages : [])
    .map((message) => _storedHistoryMessage(message, { preserveStructuredRows }))
    .filter(Boolean);
  const publicStreamEvents = (Array.isArray(streamEvents) ? streamEvents : [])
    .map(_liveProgressEvent)
    .filter(Boolean);
  // 1. merge (mirrors _mergeSessionMessagesWithStreamTail, but events are passed in, not collected here)
  let mergedMessages = base;
  let streamEventCount = 0;
  if (!skipStreamTail && publicStreamEvents.length > 0
      && !(base.length === 0 && !allowEmptyBase)) {
    const m = mergeMessagesWithStreamEvents(base, publicStreamEvents);
    mergedMessages = Array.isArray(m.messages) ? m.messages : base;
    streamEventCount = publicStreamEvents.length;
  }
  // 2. exclude - merged drives the output; base drives the visible-count (for visibleTailAdded)
  const exclArgs = { exclusionRows, filterCodexSynthetic };
  const excludedMerged = applyExclusions(mergedMessages, exclArgs) || [];
  const excludedBase = applyExclusions(base, exclArgs) || [];
  // 3. image refs over the merged+excluded output
  let visibleMessages = _attachImageRefsIfNeeded(excludedMerged, imageManifests);
  // 4. stamp a stable id on each final message (the single source of identity the
  //    client uses for dedup / replace-by-id). Last step so the id rides the exact
  //    array the browser renders, on both the main-thread and read-pool-worker paths.
  if (_stableIdsEnabled()) visibleMessages = assignStableIds(visibleMessages);
  return {
    messages: visibleMessages,
    visibleBaseCount: excludedBase.length,
    visibleMergedCount: visibleMessages.length,
    streamEventCount,
  };
}

// Mirrors server.js _sourceWithStreamTail EXACTLY.
function _sourceWithStreamTail(source, added) {
  if (!added) return source;
  const base = source || 'conversation-cache';
  return base.includes('stream-tail') ? base : `${base}+stream-tail`;
}

function markAllRowsExcluded(extra, { baseCount = 0, visibleCount = 0 } = {}) {
  if (baseCount <= 0 || visibleCount > 0) return extra;
  return {
    ...extra,
    settled: false,
    readiness: {
      ...(extra.readiness && typeof extra.readiness === 'object' ? extra.readiness : {}),
      reason: 'partial_window',
      rowCount: baseCount,
    },
    cacheFresh: false,
    catchingUp: false,
  };
}

function conversationPageCoverage(page, messages) {
  const list = Array.isArray(messages) ? messages : [];
  const offset = Math.max(0, Number(page?.offset || 0));
  const readinessReason = String(page?.readiness?.reason || '');
  const gaps = Array.isArray(page?.gaps) ? page.gaps.filter(Boolean) : [];
  const sourceReady = page?.settled === true
    || readinessReason === 'complete'
    || readinessReason === 'ready';
  const sourceIncomplete = !sourceReady
    || page?.settled === false
    || page?.partial === true
    || page?.stale === true
    || page?.catchingUp === true
    || page?.degraded === true
    || readinessReason === 'partial_window'
    || readinessReason === 'source_unavailable';
  const authoritative = sourceReady && !sourceIncomplete;
  const complete = authoritative && offset === 0 && page?.has_more === false
    && !page?.olderCursor && !page?.newerCursor && gaps.length === 0;
  const boundary = (message) => message ? {
    messageId: String(message.id || ''),
    messageIndex: Number.isSafeInteger(Number(message.historyIndex)) ? Number(message.historyIndex) : null,
  } : null;
  const lowerBound = boundary(list[0]);
  const upperBound = boundary(list[list.length - 1]);
  // Gaps[] is evidence only; sole synthesis case = provably empty unavailable source.
  if (readinessReason === 'source_unavailable' && list.length === 0) {
    gaps.push({ evidence: 'source_unavailable', reason: 'source_unavailable', lowerBound: null, upperBound: null });
  }
  return {
    kind: complete ? 'complete' : (offset > 0 ? 'older-before' : 'latest-turns'),
    level: gaps.length > 0 ? 'gapped' : (complete ? 'complete' : 'tail'),
    complete,
    authoritative,
    generation: Math.max(0, Number(page?.rowHwm?.projectionEpoch || page?.projectionEpoch || 0)),
    orderingGeneration: Math.max(0, Number(page?.orderingEpoch || page?.projection?.orderingEpoch || 0)),
    lowerBound,
    upperBound,
    rangeCursor: page?.rangeCursor || null,
    olderCursor: page?.olderCursor || null,
    newerCursor: page?.newerCursor || null,
    gaps,
    catchingUp: page?.catchingUp === true,
    lag: page?.lag
      ? { bytes: Math.max(0, Number(page.lag.bytes) || 0), seconds: Math.max(0, Number(page.lag.seconds) || 0) }
      : null,
  };
}

function conversationLifecycleEnvelope(response) {
  const coverage = response.coverage || conversationPageCoverage(response, response.messages);
  const readinessReason = String(response?.readiness?.reason || '');
  const unavailable = readinessReason === 'source_unavailable';
  const degraded = response?.degraded === true || response?.settled === false
    || response?.partial === true || response?.stale === true || response?.catchingUp === true
    || !coverage.authoritative;
  return {
    timeline: {
      identity: response.timelineIdentity || null,
      generation: Math.max(0, Number(coverage.generation || response.projectionEpoch || 0)),
      freshness: response.catchingUp === true
        ? 'catching_up'
        : (response.stale === true || response.cacheFresh === false ? 'stale' : (response.timelineFreshness || 'durable')),
      observedAt: response.observedAt || null,
    },
    result: {
      status: unavailable ? 'unavailable' : (degraded ? 'degraded' : 'ok'),
      source: Number(response.contractVersion || 0) >= 2
        ? 'session_message_rows'
        : (response.source || 'session_message_rows'),
      reason: readinessReason || response.degradedReason || '',
      // Catching-up-only degradation is transient, not a lasting fault (status stays 'degraded'); the old `!readinessReason` guard never fired because the fresh-lane catch-up page always carries readiness 'rows_behind'. Only a stale-lane page (a real miss, degraded:true) stays non-transient.
      // Scoped to the two readiness reasons this spread actually owns -- an
      // unrelated reason ('catching_up', 'partial_window', ...) must survive untouched instead
      // of being overwritten to 'rows_behind'.
      ...(coverage.catchingUp === true && response.degraded !== true
          && (readinessReason === '' || readinessReason === 'rows_behind')
        ? { transient: true, reason: 'rows_behind' } : {}),
      // A cursor/watermark expiry is itself transient (the client resends), independent of the
      // catch-up lifecycle -- keep the declared 'cursor_expired' reason as-is.
      ...(readinessReason === 'cursor_expired' ? { transient: true } : {}),
    },
  };
}

// The four protocol names the history-reader producer owns are RESERVED extra vocabulary, not
// caller features. The history-reader composition skips them BEFORE any descriptor or value read, so
// a hostile reserved getter never runs and a reserved name can never be smuggled through extra.
const HISTORY_READER_RESERVED_EXTRA_KEYS = new Set([
  'historyViewProof',
  'resumeHistoryViewProof',
  'historyViewProofError',
  'resumeHistoryViewProofError',
]);

// History-reader extra copy: the ordinary `{ ...extra }` spread minus those four names. Same ordinary
// semantics as the spread it replaces - `Object(extra)` boxes the same primitive/null extra, own keys
// are enumerated ONCE via Reflect.ownKeys in the ordinary order, each remaining own enumerable value
// is read once from the ORIGINAL receiver, Symbol keys and an own '__proto__' land as plain data
// properties on a fresh normal object, non-enumerable/inherited keys are not copied, and an ordinary
// accessor error propagates at this same point. Never a spread-then-delete, Proxy, JSON/deep clone,
// freeze, cap or rejection.
function _copyHistoryReaderExtra(extra) {
  const source = Object(extra);
  const copy = {};
  for (const key of Reflect.ownKeys(source)) {
    if (typeof key === 'string' && HISTORY_READER_RESERVED_EXTRA_KEYS.has(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor || !descriptor.enumerable) continue;
    Object.defineProperty(copy, key, {
      configurable: true, enumerable: true, value: source[key], writable: true,
    });
  }
  return copy;
}

// Build the COMPLETE paginated /api/session/messages response OBJECT in the worker, so it
// can JSON.stringify + transfer the bytes (no main-thread serialize, no messages-array structured
// clone). Field-identical to server.js sendPaginatedMessagePage's
// `{ ...page, messages: visibleMessages, ...finalExtra }` (key ORDER may differ - messages is
// re-added last - but the client + cache are order-agnostic; parity asserted by deep-equal).
// pageMeta = the fetched page MINUS messages; extra = the caller's extra (source/cacheFresh/
// skipStreamTail); publicIdentity = _publicTimelineIdentity(identity) (null for offset>0).
// ONE shared core: the legacy page-only API and the history-reader pair facade run these exact
// statements; only the history-reader branch filters its four reserved extra names. `historyReaderPath`
// is internal, never a caller flag.
function _buildPaginatedPageResponse({
  baseMessages, streamEvents = [], skipStreamTail = false, exclusionRows = [], filterCodexSynthetic = false,
  imageManifests = null, pageMeta = {}, extra = {}, publicIdentity = null, compactConversation = false,
  maxMessages = null, maxBytes = null,
  includeMemdaTurns = false,
} = {}, historyReaderPath = false) {
  const preserveStructuredRows = pageMeta?.sourceAuthority === 'structured-projection';
  const proj = projectSessionMessagesPage({
    baseMessages, streamEvents, skipStreamTail, exclusionRows, filterCodexSynthetic,
    imageManifests, allowEmptyBase: true, preserveStructuredRows,
  });
  const visibleMessages = proj.messages;
  const visibleTailAdded = Math.max(0, (proj.visibleMergedCount || 0) - (proj.visibleBaseCount || 0));
  // Extra composition stays at the EXACT old point (after message projection). The legacy path keeps
  // the ordinary spread; only the history-reader branch filters the four reserved names.
  let finalExtra = historyReaderPath ? _copyHistoryReaderExtra(extra) : { ...extra };
  // Captured from the ACTUAL copied extra, immediately after its copy and BEFORE the later
  // processing below - never re-read from the caller's object, whose own getter can delete itself
  // while still having supplied the overridden array. Private composition fact, not SQL proof.
  const hasMessagesOverride = Object.hasOwn(finalExtra, 'messages');
  delete finalExtra.skipStreamTail;
  delete finalExtra.includeMemdaTurns;
  finalExtra.timelineIdentity = publicIdentity || null;
  finalExtra.timelineFreshness = visibleTailAdded > 0 ? 'hot-tail' : 'durable';
  finalExtra.streamEventCount = proj.streamEventCount || 0;
  if (visibleTailAdded > 0) {
    finalExtra.source = _sourceWithStreamTail(finalExtra.source, visibleTailAdded);
    finalExtra.streamTailAdded = visibleTailAdded;
  }
  // Unchanged, and still read from the ORIGINAL extra object (not the filtered copy): an own
  // enumerable accessor is read once by the copy above and once here, and an inherited `true` still
  // enables the feature.
  if (includeMemdaTurns || extra.includeMemdaTurns === true) {
    Object.assign(finalExtra, memdaTurnResponseFields(visibleMessages, { scope: 'page' }));
  }
  finalExtra = markAllRowsExcluded(finalExtra, {
    baseCount: Array.isArray(baseMessages) ? baseMessages.length : 0,
    visibleCount: visibleMessages.length,
  });
  const response = {
    contractVersion: 2,
    ...pageMeta,
    messages: visibleMessages,
    ...finalExtra,
    coverage: finalExtra.coverage || conversationPageCoverage({ ...pageMeta, ...finalExtra }, visibleMessages),
  };
  Object.assign(response, conversationLifecycleEnvelope(response));
  const compacted = applyConversationCompactionToPage(response, {
    compactConversation: compactConversation === true,
    maxMessages,
    maxBytes,
  });
  const envelope = require('./conversation-read-protocol').ensureV2ConversationEnvelope(compacted, {
    source: 'session_message_rows',
  });
  return { response: envelope, hasMessagesOverride };
}

// The legacy page-only facade: same signature, defaults, spread behavior and wire bytes as before.
// The private hasMessagesOverride Boolean is composition information for the history-reader producer
// only, so it is discarded here.
function buildPaginatedPageResponse(options = {}) {
  return _buildPaginatedPageResponse(options).response;
}

// The history-reader composition facade: the same core work, plus the caller-extra
// messages-override Boolean the producer uses to disqualify a caller-replaced page from namespace
// authority. Caller `extra` is untouched - no pre-copy, no callback, no second projection.
function buildHistoryReaderPaginatedPageResponse(options = {}) {
  return _buildPaginatedPageResponse(options, true);
}

module.exports = {
  applyExclusions,
  sessionMessageTextHash,
  projectSessionMessagesPage,
  buildPaginatedPageResponse,
  buildHistoryReaderPaginatedPageResponse,
  compactConversationMessages,
  applyConversationCompactionToPage,
  markAllRowsExcluded,
  conversationPageCoverage,
  conversationLifecycleEnvelope,
};
