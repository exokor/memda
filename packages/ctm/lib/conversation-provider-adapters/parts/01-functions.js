'use strict';
const S = require('../state');
const crypto = require('node:crypto');
const { extractArtifactRefs } = require('../../session-artifacts/extract');
const { recordArtifactRefs, sessionArtifactsEnabled } = require('../../storage/session-artifacts-store');
const MAX_MUTATIONS = 500;
const TRUNCATION_MARKER = ' […truncated]';



// Default ON per repo flag convention (`!== '0'`). Flag '0' restores the old
// `!== false` (default-true) behavior for snapshotComplete/replaceUnownedProjection — the
// caller no longer has to say so explicitly to get the destructive "this snapshot IS the
// whole truth, delete anything not in it" path.
function _projectionSourceHwmEnabled() {
  return process.env.CTM_PROJECTION_SOURCE_HWM !== '0';
}

// snapshotComplete / replaceUnownedProjection gate destructive behavior (a complete
// snapshot commit is allowed to delete rows/placements it does not see). Verified
// that commitProviderSnapshot DOES have live, non-test callers
// (api-prompts.js: claude-desktop / cursor / opencode importers) — all three already pass
// snapshotComplete: true explicitly, so they are unaffected by tightening this default;
// they did NOT previously pass replaceUnownedProjection explicitly, so they were updated
// alongside this flip to keep passing it explicitly too.
function _explicitDestructiveFlag(value) {
  return _projectionSourceHwmEnabled() ? value === true : value !== false;
}

function normalizeProjectionAuthority(value, fallback = S.PROJECTION_AUTHORITY.CANONICAL_PROVIDER_PROJECTION) {
  const authority = Number(value);
  return authority === S.PROJECTION_AUTHORITY.PROVISIONAL_EXACT_EVENT
    ? S.PROJECTION_AUTHORITY.PROVISIONAL_EXACT_EVENT
    : (authority === S.PROJECTION_AUTHORITY.CANONICAL_PROVIDER_PROJECTION
      ? S.PROJECTION_AUTHORITY.CANONICAL_PROVIDER_PROJECTION
      : fallback);
}

function _hash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function _messageText(message) {
  if (message?.text != null) return String(message.text);
  if (message?.content != null && typeof message.content !== 'object') return String(message.content);
  return '';
}

function _messageMeta(message) {
  if (message?.metadata && typeof message.metadata === 'object') return message.metadata;
  return message?.structuredMeta && typeof message.structuredMeta === 'object'
    ? message.structuredMeta
    : {};
}

function _renderObject(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const out = { ...message };
  for (const key of [
    'providerMessageId', 'sourceEventKey', 'eventFamily', 'sourceSeq', 'byteStart',
    'byteEnd', 'orderKey',
    'projectionAuthority',
  ]) delete out[key];
  return out;
}

function sourceEventKeyForMessage(message, index, options = {}) {
  const meta = _messageMeta(message);
  const providerMessageId = String(
    message?.providerMessageId || message?.message_uuid || message?.uuid || message?.id
    || meta.providerUuid || meta.messageUuid || meta.uuid || meta.id || '',
  ).trim();
  const explicitSourceEventKey = String(message?.sourceEventKey || meta.sourceEventKey || '').trim();
  if (explicitSourceEventKey) return explicitSourceEventKey;
  const memberId = String(options.memberId || 'snapshot');
  if (providerMessageId) return `${memberId}:provider:${providerMessageId}`;
  const family = String(message?.eventFamily || meta.eventFamily || message?.role || 'message');
  const timestamp = String(message?.timestamp || '');
  const text = _messageText(message);
  // For uuid-less events, do NOT fold `sourceSeq`/`index`
  // into the identity key. Two writers mint this key for the SAME event using two different
  // units in that slot (submit-time byte offset vs. import-time source ordinal) — a byte offset
  // and an ordinal for the identical event never match, so the same event gets two different
  // identity keys and double-imports. Content hash + timestamp (+ family prefix) is unit-free.
  // Accepted limitation: two DIFFERENT uuid-less events with identical role+timestamp+text still
  // collide (existing behavior) — the hash already includes text, and inventing more entropy here
  // (e.g. re-adding sourceSeq) is exactly the unit-ambiguous bug this fix removes.
  return `${memberId}:${_hash(`${family}\0${timestamp}\0${text}`).slice(0, 16)}`;
}

function messageIdentity(message, index, options = {}) {
  const meta = _messageMeta(message);
  const providerMessageId = String(
    message?.providerMessageId || message?.message_uuid || message?.uuid || message?.id
    || meta.providerUuid || meta.messageUuid || meta.uuid || meta.id || '',
  ).trim();
  const family = String(message?.eventFamily || meta.eventFamily || message?.role || 'message');
  const text = _messageText(message);
  const parent = String(message?.parentUuid || meta.parentUuid || meta.parent_uuid || '');
  const timestamp = String(message?.timestamp || '');
  // Same unit-ambiguity fix as sourceEventKeyForMessage above — drop the seq component for
  // uuid-less fallback identity too, so the byte-offset writer and the ordinal writer mint the SAME semantic
  // key for the same event.
  const semantic = providerMessageId
    ? `${family}:provider:${providerMessageId}`
    : `${family}:fallback:${_hash(`${message?.role || ''}\0${timestamp}\0${text}\0${parent}`)}`;
  const sourceEventKey = sourceEventKeyForMessage(message, index, options);
  return { providerMessageId, semanticMessageKey: semantic, sourceEventKey };
}

function messagesToMutations(messages, options = {}) {
  return (Array.isArray(messages) ? messages : []).map((message, index) => {
    const identity = messageIdentity(message, index, options);
    const meta = _messageMeta(message);
    return {
      op: 'upsert',
      ...identity,
      projectionAuthority: normalizeProjectionAuthority(
        message?.projectionAuthority ?? options.projectionAuthority,
        String(options.memberId || '') === 'live-submit'
          ? S.PROJECTION_AUTHORITY.PROVISIONAL_EXACT_EVENT
          : S.PROJECTION_AUTHORITY.CANONICAL_PROVIDER_PROJECTION,
      ),
      role: String(message?.role || 'system'),
      text: _messageText(message),
      timestamp: String(message?.timestamp || ''),
      parentUuid: String(message?.parentUuid || meta.parentUuid || ''),
      orderKey: String(message?.orderKey || '').trim() || undefined,
      sourcePosition: {
        memberId: options.memberId || 'snapshot',
        memberOrder: Number(options.memberOrder || 0),
        sequence: Number(message?.sourceSeq ?? index),
        byteStart: Number(message?.byteStart || 0),
        byteEnd: Number(message?.byteEnd || 0),
        locator: options.locator || '',
      },
      structuredMeta: meta,
      renderObject: _renderObject(message),
    };
  });
}

function _stableJson(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(_stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${_stableJson(value[key])}`).join(',')}}`;
}

function sourceCursorFingerprintV2(sourceId, fingerprintSeed) {
  const normalizedSourceId = String(sourceId || '').trim();
  const normalizedSeed = String(fingerprintSeed || '').trim();
  return _hash(`conversation-source-v2\0${normalizedSourceId}\0${normalizedSeed}`);
}

function sourceCursorMatches(db, sourceId, provider, signature, legacyFingerprint = '') {
  if (!signature) return false;
  const cursor = db.getConversationCursorV2({ sourceId, provider });
  const committed = String(cursor?.sourceFingerprint || legacyFingerprint || '');
  return committed === sourceCursorFingerprintV2(sourceId, signature) || committed === signature;
}

function _opaqueTurnId(provider, sessionId, value) {
  return crypto.createHash('sha256')
    .update('conversation-turn-v2\0')
    .update(provider)
    .update('\0')
    .update(sessionId)
    .update('\0')
    .update(String(value || ''))
    .digest('hex');
}

// The turn id a human prompt mints in messagesToDurableItems, for callers that need the store's
// ids without importing: the session action digest (lib/session-action-digest.js). '' when `message` is not a
// human prompt. `message` is the object the importer builds (messagesFromEntry + boundParsedMessage).
function humanTurnIdForMessage(provider, sessionId, message) {
  const meta = _messageMeta(message);
  const role = String(message?.role || '').trim().toLowerCase();
  if (role !== 'user' || String(message?.provenance || meta.provenance || '') !== 'human') return '';
  return _opaqueTurnId(S.normalizeProvider(provider), String(sessionId || '').trim(), messageIdentity(message, 0).semanticMessageKey);
}

// A row's IDENTITY must never depend on
// its CLASSIFICATION. `context_note` is the same physical user-role row that
// used to be admitted as `user_prompt`, and migration v25 retypes such rows IN
// PLACE without touching their stable key. If this adapter keyed them on
// 'context_note', a re-ingest from byte 0 (bin/conversation-reingest.js, a.bak
// rewind, a fingerprint change) would re-emit every migrated context note under
// a NEW key -- a duplicate item, a superseded placement, and an orphaned
// migrated row. So every user-role row keys on the pre-v25 'user_prompt' token,
// whatever its provenance says.
function _identityKind(kind) {
  return kind === 'context_note' ? 'user_prompt' : kind;
}

function _positionKey(message, index, options, semanticKey) {
  const explicit = String(message?.positionKey || message?.orderKey || '').trim();
  if (explicit) return explicit;
  const memberOrder = Math.max(0, Number(options.memberOrder || 0));
  const sequence = Math.max(0, Number(message?.sourceSeq ?? index));
  const timestamp = new Date(_createdAtMs(message)).toISOString();
  return `0:${timestamp}:source:${String(Math.floor(memberOrder)).padStart(8, '0')}:${String(Math.floor(sequence)).padStart(20, '0')}:${_hash(semanticKey).slice(0, 16)}`;
}

function sourcePositionKey({ timestamp, memberOrder = 1, sourceSeq, semanticKey } = {}) {
  const iso = typeof timestamp === 'string'
    ? timestamp.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/)
    : null;
  if (!iso) throw new TypeError('timestamp must be an ISO timestamp with a timezone');
  const [, year, month, day, hour, minute, second, , , offsetHour, offsetMinute] = iso;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1
    || date.getUTCDate() !== Number(day) || Number(hour) > 23 || Number(minute) > 59
    || Number(second) > 59 || (offsetHour != null && (Number(offsetHour) > 23 || Number(offsetMinute) > 59))
    || !Number.isFinite(Date.parse(timestamp))) {
    throw new TypeError('timestamp must be a valid ISO timestamp with a timezone');
  }
  if (!Number.isSafeInteger(sourceSeq) || sourceSeq < 0) {
    throw new TypeError('sourceSeq must be a safe nonnegative integer');
  }
  if (memberOrder !== 0 && memberOrder !== 1) {
    throw new TypeError('memberOrder must be 0 or 1');
  }
  if (typeof semanticKey !== 'string' || !semanticKey.trim()) {
    throw new TypeError('semanticKey must be a nonempty string');
  }
  return _positionKey({ timestamp, sourceSeq }, sourceSeq, { memberOrder }, semanticKey);
}

function _createdAtMs(message) {
  const numeric = Number(message?.createdAtMs);
  if (Number.isSafeInteger(numeric) && numeric >= 0) return numeric;
  const parsed = Date.parse(String(message?.timestamp || ''));
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function _nativeParts(message, provider, role) {
  if (Array.isArray(message?.content)) return message.content;
  if (Array.isArray(message?.parts)) return message.parts;
  if (message?.content && typeof message.content === 'object') return [message.content];
  if (message?.part && typeof message.part === 'object') return [message.part];
  const text = _messageText(message);
  if (!text) return [];
  if (provider === 'openai') return [{ type: role === 'user' ? 'input_text' : 'output_text', text }];
  if (provider === 'memda') {
    const explicitType = String(message?.type || '').trim();
    return [{ type: explicitType || (role === 'user' ? 'memda_user' : 'memda_assistant'), text }];
  }
  return [{ type: String(message?.type || 'text'), text }];
}

function _summaryKind(message) {
  const kind = String(message?.kind || _messageMeta(message).kind || '').trim();
  if (kind === 'assistant_progress_summary' || kind === 'progress_summary') {
    return 'assistant_progress_summary';
  }
  if (kind === 'assistant_context_summary' || kind === 'compact_summary') {
    return 'assistant_context_summary';
  }
  return '';
}

// Cut `text` so the UTF-8 byte length of the result (plus `marker`) fits
// `maxBytes`, never splitting a surrogate pair: reasoning and the
// activity line are CAPPED, never dropped — before this, an oversize part was
// rejected by admission with `text_too_large` and the adapter just moved on,
// so a 9,000-character thinking block produced no row at all.
function _truncateToBytes(text, maxBytes, marker = TRUNCATION_MARKER) {
  const value = String(text ?? '');
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  // Buffer slicing can land mid-codepoint; toWellFormed/replace turns any
  // resulting lone surrogate into U+FFFD, which admission also canonicalizes.
  let cut = Buffer.from(value, 'utf8').subarray(0, budget).toString('utf8');
  if (cut.length && /[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  while (cut.length && Buffer.byteLength(cut + marker, 'utf8') > maxBytes) cut = cut.slice(0, -1);
  return cut + marker;
}

// Newest stored human prompt whose position_key <= positionKey, or ''. The list
// arrives sorted ascending (the store's ORDER BY position_key); plain string
// order is the BINARY collation that ORDER BY uses, so this agrees with the
// v25/v26 set-based walk row for row. Most items follow the newest prompt, so
// the scan from the end usually stops at once.
function _storedOwnerAt(sortedHumanTurns, positionKey) {
  for (let i = sortedHumanTurns.length - 1; i >= 0; i -= 1) {
    if (sortedHumanTurns[i].positionKey <= positionKey) return sortedHumanTurns[i].turnId;
  }
  return '';
}

// Defensive fallback for the gap `sliceCarryTurnId`/`_storedOwnerAt` miss: a human
// prompt already appended to THIS batch's result, at or before positionKey, whose
// carry was reset or never set. Newest first, since `result` is append order.
function _batchOwnerBefore(resultSoFar, positionKey) {
  for (let i = resultSoFar.length - 1; i >= 0; i -= 1) {
    const item = resultSoFar[i];
    if (item.kind === 'user_prompt' && String(item.positionKey) <= String(positionKey)) {
      return item.turnId;
    }
  }
  return '';
}

// The artifact-ledger collection seam. Tool rows are skipped as conversation rows a few
// lines below, but their INPUT is exactly where an artifact reference lives ("session S edited
// document D"). When `options.artifactSink` is present we harvest the reference here, BEFORE the
// skip, keyed by the same turn id the row would have carried. It never changes the items list.
const TOOL_INPUT_METAKINDS = new Set(['tool_call', 'shell', 'patch', 'web_search']);

function _artifactInputFor(metaKind, meta) {
  if (metaKind === 'tool_call') return meta.argsPreview;
  if (metaKind === 'shell') return meta.command;
  if (metaKind === 'web_search') return meta.query;
  return { files: meta.files, filePath: meta.filePath, path: meta.filePath };
}

function _sinkArtifacts(sink, { role, provenance, metaKind, meta, message, turnId, atMs }) {
  const entry = sink.byTurn.get(turnId) || { atMs, prompt: '', final: '', refs: [] };
  if (!Number.isFinite(entry.atMs)) entry.atMs = atMs;
  const tool = String(meta.tool || '');
  const callId = String(meta.callId || '');
  const pushRefs = (refs) => {
    for (const ref of refs) {
      let action = ref.action;
      // 'created' is a FIRST-appearance claim: once the key has been seen in this walk, a later
      // tool_result that merely echoes it is only a reference.
      if (action === 'created' && sink.seenKeys.has(ref.key)) action = 'referenced';
      if (action !== 'created') sink.seenKeys.add(ref.key);
      entry.refs.push({ ...ref, action });
    }
  };
  if (TOOL_INPUT_METAKINDS.has(metaKind)) {
    const refs = extractArtifactRefs({
      source: 'tool_call',
      tool: metaKind === 'tool_call' ? tool : metaKind,
      text: _messageText(message),
      input: _artifactInputFor(metaKind, meta),
    });
    pushRefs(refs);
    if (callId) sink.callMutations.set(callId, refs.some((ref) => ref.action === 'edited'));
  } else if (metaKind === 'tool_result') {
    pushRefs(extractArtifactRefs({
      source: 'tool_result',
      tool,
      text: _messageText(message),
      input: meta.filePath,
      mutating: callId ? sink.callMutations.get(callId) === true : false,
    }));
  } else if (role === 'user' && provenance === 'human') {
    entry.prompt = _messageText(message);
    pushRefs(extractArtifactRefs({ source: 'user_prompt', text: entry.prompt }));
  } else if ((role === 'assistant' || role === 'model') && message.terminal !== false
      && message?.metadata?.terminal !== false) {
    entry.final = _messageText(message);
    pushRefs(extractArtifactRefs({ source: 'assistant_final', text: entry.final }));
  }
  sink.byTurn.set(turnId, entry);
}

// The optional artifact sink, normalised and stamped with this walk's session. Absent (the default)
// the walk is byte-identical to before: only a caller that passes `options.artifactSink` pays.
function _artifactSinkFor(options, sessionId) {
  const sink = options.artifactSink && typeof options.artifactSink === 'object' ? options.artifactSink : null;
  if (!sink) return null;
  if (!(sink.byTurn instanceof Map)) sink.byTurn = new Map();
  if (!(sink.callMutations instanceof Map)) sink.callMutations = new Map();
  if (!(sink.seenKeys instanceof Set)) sink.seenKeys = new Set();
  sink.sessionId = sessionId;
  return sink;
}

// The position the transcript parser gave this message, as a spreadable field, so a consumer holding a
// ref from a DROPPED tool row can attribute it to the turn of the nearest kept row. Empty when the
// parser stamped none (the live adapter path passes messages that carry none).
function _rowOrdinalField(message) {
  return Number.isFinite(Number(message.rowOrdinal)) ? { rowOrdinal: Number(message.rowOrdinal) } : {};
}

function messagesToDurableItems(messages, options = {}) {
  const provider = S.normalizeProvider(options.provider);
  const sessionId = String(options.canonicalSessionId || options.sessionId || '').trim();
  if (!provider || !sessionId) return [];
  // A turn is owned by the human prompt that started it. Ownership is by
  // POSITION, the same rule migration v25 applies to the whole store: a row
  // belongs to the newest human prompt that precedes it in placement order.
  // `storedHumanTurns` is that prompt list for this session (sorted ascending),
  // so a slice that opens mid-turn -- or a subagent transcript ingested long
  // after the prompt it ran under -- files its items under the right turn
  // instead of the session's newest one. A human prompt INSIDE the slice owns
  // everything after it in file order; file order is the truth within one source.
  const storedHumanTurns = Array.isArray(options.storedHumanTurns) ? options.storedHumanTurns : [];
  // An OPTIONAL observation seam for the caller that is about to
  // commit these items. It reports the ACTUAL source byte interval of the message each
  // KEPT row came from -- the enclosing parsed record's byteStart/byteEnd, never an
  // ordinal, a sourceSeq, a createdAt, or the current generation. The position is handed
  // through exactly as the parser produced it: a missing or out-of-range value is left
  // alone so a binder sees `unknown`, and no actor is ever inferred from the row's kind or
  // provenance. Absent the callback the returned array is byte-identical.
  const onSourceItem = typeof options.onSourceItem === 'function' ? options.onSourceItem : null;
  // The source interval of the record currently being projected: set once per loop
  // iteration from the enclosing parsed message's ACTUAL byte span and read only by
  // appendResult below, so the callback has exactly ONE invocation seam.
  let sourcePositions = null;
  let sliceCarryTurnId = '';
  const result = [];
  const resultIndexByStableKey = new Map();
  // The optional artifact sink. Absent (the default) the walk is byte-identical to before.
  const artifactSink = _artifactSinkFor(options, sessionId);
  const appendResult = (item) => {
    const priorIndex = resultIndexByStableKey.get(item.stableKey);
    const prior = priorIndex == null ? null : result[priorIndex];
    if (prior && prior.kind === item.kind && prior.text === item.text) {
      // Providers can echo the same semantic final through two envelopes (for
      // example Codex response_item.message followed by task_complete). The
      // semantic key is intentionally identical; keep its earliest source
      // placement so the echo is a deterministic no-op instead of aborting the
      // whole ingest batch on two positions for one durable item.
      if (String(item.positionKey) < String(prior.positionKey)) {
        result[priorIndex] = item;
        // The row that is actually KEPT changed: report the replacement. The
        // superseded echo is never reported as its own kept row.
        if (onSourceItem) onSourceItem(item, sourcePositions);
      }
      return;
    }
    resultIndexByStableKey.set(item.stableKey, result.length);
    result.push(item);
    if (onSourceItem) onSourceItem(item, sourcePositions);
  };
  // At most ONE reasoning_hidden per assistant entry. Structured
  // reasoning rows arrive consecutively for one entry, so a run of hidden rows
  // sharing a parentUuid ('' when the parser did not record one) collapses.
  let lastHiddenParentUuid = null;

  for (const [index, message] of (Array.isArray(messages) ? messages : []).entries()) {
    if (!message || typeof message !== 'object' || message.op === 'delete') continue;
    // The ACTUAL half-open byte span of this parsed record, as the line reader
    // produced it (boundParsedMessage sets byteStart/byteEnd). Reported verbatim --
    // no ordinal/sourceSeq/createdAt fallback -- so an absent value stays absent and
    // the binder answers `unknown` rather than inventing a position.
    sourcePositions = {
      source_position_start: message.byteStart,
      source_position_end: message.byteEnd,
    };
    const role = String(message.role || '').trim().toLowerCase();
    const messageMeta = _messageMeta(message);
    const metaKind = String(messageMeta.kind || '').trim().toLowerCase();
    const provenance = String(message.provenance || messageMeta.provenance || '');
    const identity = messageIdentity(message, index, options);
    const sourceIdentity = {
      sourceEventKey: identity.semanticMessageKey,
      providerMessageId: identity.providerMessageId,
      // The transcript parser's own position for this message (see `_rowOrdinalField`).
      ..._rowOrdinalField(message),
    };
    // A human prompt mints the turn and every later item inherits it;
    // items before the first human prompt belong to the session's setup group.
    const positionKey = _positionKey(message, index, options, identity.semanticMessageKey);
    let turnId;
    if (role === 'user' && provenance === 'human') {
      turnId = _opaqueTurnId(provider, sessionId, identity.semanticMessageKey);
      sliceCarryTurnId = turnId;
    } else {
      turnId = sliceCarryTurnId || _storedOwnerAt(storedHumanTurns, positionKey)
        || _batchOwnerBefore(result, positionKey) || 'setup';
    }
    // IDENTITY vs OWNERSHIP (see _identityKind above). The turn a row BELONGS
    // to is now decided by provenance and is re-derived in place by
    // migration v25 -- but stableKeyFor() hashes a turn id, so keying identity
    // on the turn would change the identity of every already-stored row the
    // moment its owner changed. Identity therefore uses EXACTLY the pre-change
    // formula, verbatim from main: a user row seeds on its own semantic key, an
    // assistant/model row on its parentUuid (falling back to its own key). That
    // is what minted every key now on disk, and what v25 preserves, so a
    // re-ingest from byte 0 lands on the same rows instead of duplicating them.
    const identityTurnSeed = role === 'assistant' || role === 'model'
      ? (message.parentUuid || message?.metadata?.parentUuid || identity.semanticMessageKey)
      : identity.semanticMessageKey;
    const identityTurnId = _opaqueTurnId(provider, sessionId, identityTurnSeed);
    const stableBase = {
      provider,
      sessionId,
      turnId: identityTurnId,
      sourceEventKey: identity.semanticMessageKey,
    };
    const common = {
      provider,
      sessionId,
      turnId,
      role,
      provenance,
      terminal: message.terminal !== false && message?.metadata?.terminal !== false,
      model: message.model || message?.metadata?.model || options.model || options.modelId || null,
      createdAtMs: _createdAtMs(message),
      positionKey,
    };

    // Harvest artifact references BEFORE the tool-row skip below (see `_sinkArtifacts`).
    if (artifactSink) _sinkArtifacts(artifactSink, { role, provenance, metaKind, meta: messageMeta, message, turnId, atMs: common.createdAtMs });

    if (metaKind === 'reasoning') {
      const parentUuid = String(messageMeta.parentUuid || message.parentUuid || '');
      const admitted = S.classifyNativePart({
        ...common,
        role: 'assistant',
        part: {
          type: 'reasoning',
          // Capped here, not in admission: structured-capture caps the block at
          // 8192 CHARACTERS and then prepends '[Reasoning]\n', so the part can
          // exceed MAX_REASONING_BYTES (8192 BYTES) on any long or non-ASCII
          // block. Admission would answer text_too_large and the row would
          // vanish entirely — reasoning is capped, never dropped.
          text: _truncateToBytes(_messageText(message), S.MAX_REASONING_BYTES),
          encrypted: !!messageMeta.encrypted,
        },
        stableKey: S.stableKeyFor({ ...stableBase, kind: 'assistant_reasoning' }),
      });
      if (admitted.action !== 'persist_text') continue;
      if (admitted.item.kind === 'reasoning_hidden') {
        if (lastHiddenParentUuid === parentUuid) continue;
        lastHiddenParentUuid = parentUuid;
        const rekeyed = S.admitDurableText({
          ...admitted.item,
          stableKey: S.stableKeyFor({ ...stableBase, kind: 'reasoning_hidden' }),
        });
        if (rekeyed.action === 'persist_text') appendResult({ ...rekeyed.item, ...sourceIdentity });
        continue;
      }
      lastHiddenParentUuid = null;
      appendResult({ ...admitted.item, ...sourceIdentity });
      continue;
    }
    // Any non-reasoning row ends the entry's reasoning run — including a tool
    // row, so two entries separated only by tool calls each keep their own
    // reasoning_hidden instead of collapsing into one.
    lastHiddenParentUuid = null;

    if (S.TOOL_METAKINDS.has(metaKind)) continue;

    // tool_result, compact_boundary, unknown and any other structured kind
    // stay out of the durable conversation (unchanged behaviour).
    if (metaKind && metaKind !== 'compact_summary'
        && metaKind !== 'assistant_context_summary'
        && metaKind !== 'assistant_progress_summary' && metaKind !== 'progress_summary') continue;

    const summaryKind = _summaryKind(message);
    if (summaryKind) {
      const trustedStructuredContextSummary = summaryKind === 'assistant_context_summary'
        && metaKind === 'compact_summary'
        && Number(messageMeta.v) === S.STRUCTURED_META_VERSION;
      if (!trustedStructuredContextSummary && !['assistant', 'model'].includes(role)) continue;
      const summary = S.admitDurableText({
        stableKey: S.stableKeyFor({ ...stableBase, kind: summaryKind }),
        sessionId,
        turnId,
        kind: summaryKind,
        text: _messageText(message),
        provider: summaryKind === 'assistant_progress_summary' ? 'host' : provider,
        model: common.model,
        createdAtMs: common.createdAtMs,
        positionKey,
      });
      if (summary.action === 'persist_text') appendResult({ ...summary.item, ...sourceIdentity });
      continue;
    }

    const admittedParts = [];
    for (const part of _nativeParts(message, provider, role)) {
      const type = String(part?.type || '').trim().toLowerCase();
      const likelyKind = role === 'user' || role === 'human'
        ? S.userRowKind(provenance)
        : 'assistant_final';
      const admitted = S.classifyNativePart({
        ...common,
        part,
        stableKey: S.stableKeyFor({ ...stableBase, kind: _identityKind(likelyKind) }),
      });
      if (admitted.action === 'persist_text') admittedParts.push(admitted.item);
      // A provider-native object without a recognized type must never fall back
      // to its outer message text or arbitrary envelope fields.
      if (!type) break;
    }
    if (!admittedParts.length) continue;
    const kind = admittedParts[0].kind;
    const sameKind = admittedParts.filter((item) => item.kind === kind);
    const combined = S.admitDurableText({
      ...sameKind[0],
      stableKey: S.stableKeyFor({ ...stableBase, kind: _identityKind(kind) }),
      text: sameKind.map((item) => item.text).join('\n'),
    });
    if (combined.action === 'persist_text') appendResult({ ...combined.item, ...sourceIdentity });
  }
  return result;
}

function _cursorFromOptions(options, items) {
  const observed = options.observedHwm && typeof options.observedHwm === 'object'
    ? options.observedHwm : {};
  const offset = Math.max(0, Number(
    observed.bytes ?? observed.jsonlBytes ?? observed.byteOffset ?? observed.historyRows ?? items.length,
  ) || 0);
  const size = Math.max(offset, Number(
    options.observedSourceSize
      ?? observed.sourceSize ?? observed.fileSize ?? observed.observedSize ?? offset,
  ) || 0);
  const sourceId = String(options.sourceId || '').trim();
  const fingerprintSeed = String(
    options.sourceFingerprint || observed.fingerprint || observed.prefixGuard || '',
  ).trim() || _stableJson(observed) || sourceId;
  return {
    sourceId,
    provider: S.normalizeProvider(options.provider),
    sourceFingerprint: sourceCursorFingerprintV2(sourceId, fingerprintSeed),
    byteOffset: Math.floor(offset),
    sourceSize: Math.floor(size),
    parserVersion: Math.max(0, Math.floor(Number(options.parserVersion || 0))),
  };
}

async function _commitProviderV2(db, options, sourceRows) {
  // Collect artifact references in the SAME walk that builds the durable items, then record
  // them beside the batch commit (never inside it — the admission policy and the items list are
  // untouched). A no-op batch (identical replay) writes nothing, so re-ingest stays idempotent.
  const artifactSink = sessionArtifactsEnabled() ? { byTurn: new Map() } : null;
  const items = messagesToDurableItems(sourceRows, artifactSink ? { ...options, artifactSink } : options);
  const nowMs = Number.isSafeInteger(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const result = await db.commitConversationBatchV2({
    items,
    cursor: _cursorFromOptions(options, items),
    nowMs,
    snapshotComplete: options.snapshotComplete === true,
    snapshotSessionId: options.canonicalSessionId || options.sessionId,
  });
  if (artifactSink && result.result !== 'noop' && artifactSink.byTurn.size) {
    for (const [turnId, entry] of artifactSink.byTurn) {
      if (!entry.refs.length && !entry.prompt && !entry.final) continue;
      recordArtifactRefs(db, {
        sessionId: artifactSink.sessionId,
        turnId,
        atMs: Number.isFinite(entry.atMs) ? entry.atMs : nowMs,
        refs: entry.refs,
        promptText: entry.prompt,
        finalText: entry.final,
      });
    }
  }
  return {
    ...result,
    rowsInserted: result.result === 'new' ? result.contentChanges : 0,
    rowsUpdated: result.result === 'corrected' ? result.contentChanges : 0,
    rowsDeleted: 0,
    rowsStaged: 0,
    sqlStatements: result.contentChanges + result.placementChanges + result.cursorChanges + result.outboxChanges,
    partial: false,
    committedMutations: Array.isArray(sourceRows) ? sourceRows.length : 0,
    remainingMutations: 0,
    maxTransactionHoldMs: 0,
  };
}

function metadataPatchFromMessages(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const modelId = String(options.modelId || options.model || '');
  const provider = String(options.provider || '');
  const summary = S.sessionTokenUsage.exactUsageFromMessages(list, modelId, { provider })
    || S.sessionTokenUsage.estimateFromMessages(list, modelId);
  if (!summary || !Number.isFinite(Number(summary.total)) || Number(summary.total) <= 0) return {};
  return {
    tokens_total: Number(summary.total),
    tokens_ctx: summary.ctx == null ? null : Number(summary.ctx),
    tokens_window: summary.ctxWindow == null ? null : Number(summary.ctxWindow),
    tokens_exact: summary.exact ? 1 : 0,
    tokens_breakdown: summary.breakdown ? JSON.stringify(summary.breakdown) : null,
    tokens_updated_at: new Date().toISOString(),
  };
}

async function commitProviderSnapshot(db, options = {}) {
  const sourceId = String(options.sourceId || '').trim();
  if (!sourceId) throw new Error('sourceId is required');
  const useV2 = options.storageAuthority === 'v2'
    || (options.storageAuthority == null
      && typeof db.commitConversationBatchV2 === 'function');
  if (useV2) {
    if (typeof db.commitConversationBatchV2 !== 'function') {
      throw new Error('v2 conversation storage authority is unavailable');
    }
    return _commitProviderV2(db, { ...options, snapshotComplete: _explicitDestructiveFlag(options.snapshotComplete) }, options.messages);
  }
  // Always replay the complete mutation set through the commit kernel. The
  // manifest is provenance, not proof that its referenced projection row still
  // exists: an interrupted migration or legacy projector can leave an intact
  // manifest pointing at a missing row. The kernel already makes unchanged
  // upserts idempotent, and replaying them lets it repair that split-brain state.
  const mutations = messagesToMutations(options.messages, options);
  const getSource = typeof db.getConversationSource === 'function'
    ? () => db.getConversationSource(sourceId)
    : () => null;
  let source = await getSource();
  if (!source && typeof db.enrollConversationSource === 'function') {
    source = await db.enrollConversationSource({
      sourceId,
      provider: options.provider,
      adapterKind: options.adapterKind || 'snapshot',
      canonicalSessionId: options.canonicalSessionId,
      logicalSessionKey: options.logicalSessionKey || sourceId,
      lineageGroup: options.lineageGroup || sourceId,
      generation: options.generation || 1,
      parserVersion: options.parserVersion || 0,
    });
  }
  if (!source) throw new Error(`conversation source is not enrolled: ${sourceId}`);
  let priorCommittedHwm = {};
  try { priorCommittedHwm = JSON.parse(source.committedHwm || '{}'); } catch {}

  let deletionProof = options.deletionProof;
  if (!deletionProof && options.twoScanDeletionProof) {
    let prior = {};
    try { prior = JSON.parse(source.committedHwm || '{}'); } catch {}
    const observed = options.observedHwm || {};
    if (prior.fingerprint && prior.fingerprint === observed.fingerprint) {
      deletionProof = 'complete-snapshot';
    }
  }

  const allKeys = [...new Set([
    ...(Array.isArray(options.snapshotEventKeys) ? options.snapshotEventKeys.map(String) : []),
    ...messagesToMutations(options.messages, options).map((mutation) => mutation.sourceEventKey),
  ])];
  let result = null;
  const chunks = Math.max(1, Math.ceil(mutations.length / MAX_MUTATIONS));
  for (let chunkIndex = 0; chunkIndex < chunks; chunkIndex += 1) {
    const chunk = mutations.slice(chunkIndex * MAX_MUTATIONS, (chunkIndex + 1) * MAX_MUTATIONS);
    const final = chunkIndex === chunks - 1;
    result = await db.commitConversationDelta({
      sourceId,
      provider: options.provider,
      adapterKind: options.adapterKind || 'snapshot',
      canonicalSessionId: options.canonicalSessionId,
      logicalSessionKey: options.logicalSessionKey || sourceId,
      lineageGroup: options.lineageGroup || sourceId,
      baseSourceVersion: source.sourceVersion,
      generation: source.generation,
      contentGeneration: source.contentGeneration,
      parserVersion: options.parserVersion || source.parserVersion || 0,
      observedHwm: options.observedHwm || {},
      committedHwm: final ? (options.observedHwm || {}) : priorCommittedHwm,
      continuation: final ? options.continuation : { chunk: chunkIndex + 1, chunks },
      continuationPending: !final || options.continuationPending === true,
      snapshotComplete: final && _explicitDestructiveFlag(options.snapshotComplete),
      deletionProof: final ? deletionProof : undefined,
      replaceUnownedProjection: final && _explicitDestructiveFlag(options.replaceUnownedProjection),
      snapshotEventKeys: final ? allKeys : undefined,
      mutations: chunk,
      memberProgress: final ? (options.memberProgress || []) : [],
      reason: options.reason || 'provider-snapshot',
    });
    source = { ...source, sourceVersion: result.sourceVersion };
  }
  return result;
}

async function commitProviderAppend(db, options = {}) {
  const sourceId = String(options.sourceId || '').trim();
  if (!sourceId) throw new Error('sourceId is required');
  const useV2 = options.storageAuthority === 'v2'
    || (options.storageAuthority == null
      && typeof db.commitConversationBatchV2 === 'function');
  if (useV2) {
    if (typeof db.commitConversationBatchV2 !== 'function') {
      throw new Error('v2 conversation storage authority is unavailable');
    }
    return _commitProviderV2(db, options,
      Array.isArray(options.mutations) ? options.mutations : options.messages);
  }
  const mutations = Array.isArray(options.mutations)
    ? options.mutations.map((mutation) => ({ ...mutation }))
    : messagesToMutations(options.messages, options);
  let source = typeof db.getConversationSource === 'function' ? await db.getConversationSource(sourceId) : null;
  if (!source && typeof db.enrollConversationSource === 'function') {
    source = await db.enrollConversationSource({
      sourceId,
      provider: options.provider,
      adapterKind: options.adapterKind || 'append-log',
      canonicalSessionId: options.canonicalSessionId,
      logicalSessionKey: options.logicalSessionKey || sourceId,
      lineageGroup: options.lineageGroup || sourceId,
      generation: options.generation || 1,
      parserVersion: options.parserVersion || 0,
    });
  }
  if (!source) throw new Error(`conversation source is not enrolled: ${sourceId}`);
  let priorCommittedHwm = {};
  try { priorCommittedHwm = JSON.parse(source.committedHwm || '{}'); } catch {}
  // Callers that already parsed `source.continuation` upstream (e.g. the memda structured-
  // projection path, which needs the parsed checkpoint anyway to fold the next delta) can pass it
  // as `options.priorContinuation` to skip this redundant re-read+parse of a column that can be
  // tens of MB for an un-migrated giant source. Absent the option, behavior is byte-for-byte the
  // prior re-parse — every other provider is unaffected.
  let priorContinuation;
  if (options.priorContinuation !== undefined) {
    priorContinuation = options.priorContinuation;
  } else {
    try {
      priorContinuation = source.continuation ? JSON.parse(source.continuation) : undefined;
    } catch {}
  }
  const observedHwm = { ...priorCommittedHwm, ...(options.observedHwm || {}) };
  let result = null;
  const chunkRows = Math.max(1, Math.min(MAX_MUTATIONS,
    Number(options.commitChunkRows || process.env.CTM_PROVIDER_APPEND_CHUNK_ROWS || 50)));
  const budgetMs = Math.max(0, Number(options.commitBudgetMs
    ?? process.env.CTM_PROVIDER_APPEND_BUDGET_MS ?? 50));
  const startedAt = Date.now();
  let maxTransactionHoldMs = 0;
  const totals = {
    rowsInserted: 0,
    rowsUpdated: 0,
    rowsDeleted: 0,
    rowsStaged: 0,
    sqlStatements: 0,
  };
  const chunks = Math.max(1, Math.ceil(mutations.length / chunkRows));
  for (let chunkIndex = 0; chunkIndex < chunks; chunkIndex += 1) {
    if (chunkIndex > 0 && budgetMs > 0 && Date.now() - startedAt >= budgetMs) {
      return {
        ...(result || {}),
        ...totals,
        partial: true,
        committedMutations: chunkIndex * chunkRows,
        remainingMutations: mutations.length - (chunkIndex * chunkRows),
        maxTransactionHoldMs,
      };
    }
    const chunk = mutations.slice(chunkIndex * chunkRows, (chunkIndex + 1) * chunkRows);
    const final = chunkIndex === chunks - 1;
    const committedThrough = Math.min(mutations.length, (chunkIndex + 1) * chunkRows);
    const continuation = final
      ? (options.continuation === undefined ? priorContinuation : options.continuation)
      : (typeof options.partialContinuation === 'function'
        ? options.partialContinuation(committedThrough)
        : priorContinuation);
    result = await db.commitConversationDelta({
      sourceId,
      provider: options.provider,
      adapterKind: options.adapterKind || 'append-log',
      canonicalSessionId: options.canonicalSessionId,
      logicalSessionKey: options.logicalSessionKey || sourceId,
      lineageGroup: options.lineageGroup || sourceId,
      baseSourceVersion: source.sourceVersion,
      generation: source.generation,
      contentGeneration: source.contentGeneration,
      parserVersion: options.parserVersion || source.parserVersion || 0,
      observedHwm,
      committedHwm: final ? (options.committedHwm || observedHwm) : priorCommittedHwm,
      continuation,
      continuationPending: !final || options.continuationPending === true,
      snapshotComplete: false,
      correctionProof: options.correctionProof,
      rebuildProjection: options.rebuildProjection === true,
      mutations: chunk,
      memberProgress: final ? (options.memberProgress || []) : [],
      reason: options.reason || 'provider-append',
    });
    for (const field of Object.keys(totals)) totals[field] += Number(result[field] || 0);
    maxTransactionHoldMs = Math.max(maxTransactionHoldMs, Number(result.transactionHoldMs || 0));
    source = { ...source, sourceVersion: result.sourceVersion };
  }
  return {
    ...result,
    ...totals,
    partial: false,
    committedMutations: mutations.length,
    remainingMutations: 0,
    maxTransactionHoldMs,
  };
}
exports._projectionSourceHwmEnabled = _projectionSourceHwmEnabled;
exports._explicitDestructiveFlag = _explicitDestructiveFlag;
exports.normalizeProjectionAuthority = normalizeProjectionAuthority;
exports._hash = _hash;
exports._messageText = _messageText;
exports._messageMeta = _messageMeta;
exports._renderObject = _renderObject;
exports.sourceEventKeyForMessage = sourceEventKeyForMessage;
exports.messageIdentity = messageIdentity;
exports.messagesToMutations = messagesToMutations;
exports._stableJson = _stableJson;
exports.sourceCursorFingerprintV2 = sourceCursorFingerprintV2;
exports.sourceCursorMatches = sourceCursorMatches;
exports._opaqueTurnId = _opaqueTurnId;
exports.humanTurnIdForMessage = humanTurnIdForMessage;
exports._identityKind = _identityKind;
exports._positionKey = _positionKey;
exports.sourcePositionKey = sourcePositionKey;
exports._createdAtMs = _createdAtMs;
exports._nativeParts = _nativeParts;
exports._summaryKind = _summaryKind;
exports._truncateToBytes = _truncateToBytes;
exports._storedOwnerAt = _storedOwnerAt;
exports._batchOwnerBefore = _batchOwnerBefore;
exports.messagesToDurableItems = messagesToDurableItems;
exports._cursorFromOptions = _cursorFromOptions;
exports._commitProviderV2 = _commitProviderV2;
exports.metadataPatchFromMessages = metadataPatchFromMessages;
exports.commitProviderSnapshot = commitProviderSnapshot;
exports.commitProviderAppend = commitProviderAppend;
