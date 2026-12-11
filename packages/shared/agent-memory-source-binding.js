'use strict';

/*
 * The shared agent-memory integrity refinement: the PURE,
 * SHARED source-binding algorithm for ONE bounded, fully-read ingestion window.
 *
 * PURE AND SHARED: `node:crypto` plus the three sibling pure modules (`./agent-memory-contract`,
 * `./agent-memory-source`, `./agent-memory-origin-authority`). No database, no filesystem, no service,
 * no clock, no process state, and NO CTM or Memda import — both applications call the same binder, so a
 * binding rule cannot be "the CTM copy" or "the Memda copy". CTM's `lib/prompt-origin-binding.js` is a
 * compatibility re-export of this module.
 *
 * THE RULES
 *   1. BOUNDS FIRST. Neither array is iterated before its limit is checked (500 items, 1000 candidate
 *      origin rows). Overflow is a fixed REFUSAL, never a partial answer: a map that silently dropped the
 *      items it never reached would read as "those prompts have no authority", which is a claim.
 *   2. THE FENCE IS A POSITION, NOT A CLOCK. `origin.source_cursor` carries the canonical JSON fence
 *      `{v, unit, source_id, source_fingerprint, position}`. `byte` and `event` are DIFFERENT units and
 *      are never converted; a fence is never normalised, never re-spelled, and never derived from a
 *      wall clock or an output counter. A missing/unparseable fence proves nothing.
 *   3. INTERVALS ARE HALF-OPEN `[start, end)`. The real byte ranges a bounded line reader emits are
 *      half-open: line N's `end` IS line N+1's `start`. So an item needs two non-negative safe integers
 *      with `start < end` (an ordinal event `p` is `[p, p+1)` — the unit is never converted), and the
 *      assistant turn that closes a prompt may start EXACTLY at the prompt's `end`.
 *   4. THE WINDOW IS ACTUAL, NOT INFERRED. `window_start`/`window_end`/`window_complete` are the
 *      interval the caller ACTUALLY read in full. They are a COMPLETENESS BOUND only: they never enter
 *      the proof (see rule 6), and this module never widens, narrows or guesses them.
 *   5. A PROMPT IS CLOSED BY THE FIRST SUBSEQUENT ASSISTANT TURN — the first VALID assistant record
 *      (recognized kind, string text, `[start, end)` inside the window, unique key) whose start is
 *      at or after the prompt's end. No such record is `window_unclosed`; two records at the same first
 *      start are `closure_ambiguous`. A malformed assistant record never proves closure.
 *   6. EXACTLY ONE ORIGIN, EXACTLY ONE OCCURRENCE, AND A STABLE PROOF. An origin must be a well-formed
 *      journal row with a bounded `origin_id`, the SAME CTM root and the SAME provider LIFETIME
 *      byte-for-byte (no alias lookup, no current-generation substitution), the exact source revision of
 *      the prompt text, and a fence in the caller's own source space whose position is inside
 *      `[window_start, item.start]`. Among the rows that qualify there must be exactly ONE
 *      (`origin_ambiguous` for two, `origin_absent` for none), and any OTHER relevant raw row —
 *      malformed, or bound to a different stable key — blocks instead of being filtered out of the
 *      candidate set. The revision must also occur exactly once as a USER PROMPT inside the fenced span
 *      `[fence.position, closure.start)`: a repeated old prompt is refused, an assistant turn that echoes
 *      the prompt text is not an occurrence, and a same-revision prompt whose position cannot be
 *      evaluated vetoes rather than being dropped. The proof commits to the FIRST CLOSING ASSISTANT'S
 *      END — never to the caller's read cursor — so the same prompt and the same closure stay
 *      byte-identical as later ingestion extends the window.
 *   7. OWNER NEEDS A POSITIVE ROW. `owner` comes only from a well-formed journal row whose actor/source
 *      PAIR is an owner pair. A source kind, a session/provider alias, a coverage row, a hook
 *      invocation, an "Enter" keystroke or a matching text hash is never owner evidence, and a row
 *      whose actor is `unknown` proves nothing at all — an unknown actor can be machine output.
 *   8. THE PROOF IS A PROCESS-LOCAL SEAL, NEVER A WIRE OBJECT. A returned entry is a FLAT
 *      primitive-only `{stable_key, authority_json}` marked in the contract's module-local WeakSet by
 *      `sealPromptOrigin`. JSON, a spread or a `structuredClone` cannot reproduce that mark, so no
 *      caller-supplied object is ever accepted as production write authority. This is internal JS
 *      protection against serialized producer claims, NOT cryptography.
 *   9. A READER RE-VALIDATES; IT NEVER MINTS. `readBoundSourceAuthority` / `validateStoredSourceAuthority`
 *      return a validated envelope for a genuine seal / matching stored custody — for `proved` AND for
 *      `unknown` (whose custody, including the historical root and provider, is retained so the next
 *      ingestion chunk can complete it). Neither ever mints a seal. EVERY consumer must therefore test
 *      `state === 'proved'` (and the actor) itself: an envelope returned for an unknown is NOT owner
 *      proof.
 */

const crypto = require('node:crypto');
const {
  ORIGIN_SCHEMA_VERSION,
  ORIGIN_LIMITS,
  isBoundedId,
  isOptionalBoundedId,
  isSha256Hex,
  validateActorSource,
  sealPromptOrigin,
  isSealedPromptOrigin,
} = require('./agent-memory-contract');
const { sourceTextSha256 } = require('./agent-memory-source');
const {
  isWellFormedRow,
  provedEntry,
  unknownEntry,
} = require('./agent-memory-origin-authority');

// ── the source fence ─────────────────────────────────────────────────────────────────────────────

const FENCE_VERSION = 1;
// `byte` and `event` are the ONLY position spaces. They are distinct values of one field, never
// interchangeable and never converted into one another.
const FENCE_UNITS = Object.freeze(['byte', 'event']);
// The exact closed key set, in the exact canonical order `encodeSourceFence` writes.
const FENCE_KEYS = Object.freeze(['v', 'unit', 'source_id', 'source_fingerprint', 'position']);
// The fence lives in the existing bounded `source_cursor` column (ORIGIN_LIMITS.maxSourceKeyLength).
const FENCE_MAX_CHARS = ORIGIN_LIMITS.maxSourceKeyLength;

function fenceInvalid() {
  // A typed error with a FIXED code and a FIXED message: no input value is ever echoed, so a malformed
  // fence cannot smuggle prompt text, a session id or a path into a log line or an error message.
  const error = new Error('source fence invalid');
  error.code = 'CTM_ORIGIN_FENCE_INVALID';
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPosition(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

// The exact closed key set, in order, read as DATA: a symbol key, an accessor, a missing key or an
// extra key makes the fence malformed rather than "close enough".
function fenceKeysExact(value) {
  const keys = Reflect.ownKeys(value);
  if (keys.length !== FENCE_KEYS.length) return false;
  for (let index = 0; index < FENCE_KEYS.length; index += 1) {
    if (keys[index] !== FENCE_KEYS[index]) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, FENCE_KEYS[index]);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return false;
  }
  return true;
}

// Returns a frozen, validated fence or null. Never throws: parse is the total function.
function readFence(value) {
  if (!isPlainObject(value) || !fenceKeysExact(value)) return null;
  if (value.v !== FENCE_VERSION) return null;
  if (!FENCE_UNITS.includes(value.unit)) return null;
  if (!isBoundedId(value.source_id)) return null;
  if (!isSha256Hex(value.source_fingerprint)) return null;
  if (!isPosition(value.position)) return null;
  return Object.freeze({
    v: value.v,
    unit: value.unit,
    source_id: value.source_id,
    source_fingerprint: value.source_fingerprint,
    position: value.position,
  });
}

function canonicalFenceString(fence) {
  return JSON.stringify({
    v: fence.v,
    unit: fence.unit,
    source_id: fence.source_id,
    source_fingerprint: fence.source_fingerprint,
    position: fence.position,
  });
}

/**
 * The canonical fence string for a position in one source space. Throws the fixed, typed
 * `CTM_ORIGIN_FENCE_INVALID` for anything malformed, unknown-keyed, wrongly typed or oversized.
 */
function encodeSourceFence(fence) {
  const validated = readFence(fence);
  if (validated === null) throw fenceInvalid();
  const canonical = canonicalFenceString(validated);
  if (canonical.length > FENCE_MAX_CHARS) throw fenceInvalid();
  return canonical;
}

/**
 * The inverse of `encodeSourceFence`, total: any invalid form (including a non-canonical spelling of a
 * valid fence) returns null. There is no whitespace normalisation and no unit conversion — a padded,
 * reordered or differently-spelled encoding names a different byte string, so it is refused.
 */
function parseSourceFence(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > FENCE_MAX_CHARS) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const fence = readFence(parsed);
  if (fence === null) return null;
  if (canonicalFenceString(fence) !== text) return null;
  return fence;
}

// ── the closed vocabularies of the answer ───────────────────────────────────────────────────────

const PROMPT_KIND = 'user_prompt';
// The durable assistant turns that may CLOSE a prompt. A kind outside this list is not a closure (and
// its own authority is `kind_unrecognized`), so an unnoticed machine row can never shorten or widen the
// fenced span a prompt is proved in.
const ITEM_KINDS = Object.freeze([
  PROMPT_KIND,
  'assistant_final',
  'assistant_progress_summary',
  'assistant_context_summary',
  'assistant_reasoning',
  'reasoning_hidden',
]);
const ASSISTANT_KINDS = Object.freeze(ITEM_KINDS.filter((kind) => kind !== PROMPT_KIND));

// authority_json is CLOSED: these keys, in this order, and nothing else.
const AUTHORITY_KEYS = Object.freeze(['version', 'state', 'reason', 'origin', 'binding', 'binding_revision']);
// The immutable journal snapshot. origin_id is part of the snapshot and IS committed to by the binding
// revision, so a copied snapshot cannot silently claim another journal row's id.
const ORIGIN_SNAPSHOT_FIELDS = Object.freeze([
  'origin_id', 'ctm_session_id', 'provider_session_id', 'process_generation', 'actor', 'source',
  'submission_id', 'text_sha256', 'source_cursor', 'coverage_epoch', 'authority_revision',
  'matched_stable_key', 'source_repository_id', 'source_memory_repository_id',
]);
const OPTIONAL_ORIGIN_FIELDS = Object.freeze([
  'submission_id', 'matched_stable_key', 'source_repository_id', 'source_memory_repository_id',
]);
// The source custody this proof is bound to, in canonical order. Root and provider are part of the
// custody because they are what the caller's own trusted input established — for EVERY valid item,
// including an unknown/assistant one — so a deferred proof keeps the historical identity.
const BINDING_FIELDS = Object.freeze([
  'stable_key', 'source_revision', 'ctm_session_id', 'provider_session_id', 'source_id',
  'source_fingerprint', 'position_unit', 'position_start', 'position_end', 'window_end',
]);
// An authority document is bounded by construction (bounded ids, a 512-character fence, and the JSON
// escaping between them), so an upper envelope is fixed here and checked BEFORE any parser runs.
const AUTHORITY_MAX_CHARS = 16384;

// UNKNOWN reasons are a CLOSED, fixed literal vocabulary — never an arbitrary non-empty string, and
// never text derived from a source, a prompt or an exception.
const UNKNOWN_REASONS = Object.freeze([
  'kind_unrecognized', 'text_invalid', 'position_invalid', 'position_out_of_window',
  'duplicate_stable_key', 'not_a_prompt', 'item_overlap', 'window_unclosed', 'closure_ambiguous',
  'origin_absent', 'fence_mismatch', 'binding_conflict', 'malformed_candidate_row',
  'origin_ambiguous', 'origin_actor_unknown', 'duplicate_prompt_revision',
]);
// REFUSED reasons (whole-batch, no entries at all) are closed too.
const REFUSED_REASONS = Object.freeze([
  'input_invalid', 'overflow', 'window_not_complete', 'window_invalid', 'position_unit_invalid',
  'source_id_invalid', 'source_fingerprint_invalid', 'session_invalid', 'provider_invalid',
  'item_invalid',
]);

// The binding revision: a version-tagged canonical tuple over the ORIGIN'S IDENTITY (its bounded
// origin_id, which computeAuthorityRevision does not cover, plus its own authority_revision) and EVERY
// binding field. A copy that changes the journal id, the revision, a position, a window end, a source
// identity or the root/provider cannot recompute its own revision — with no optional caller hint.
function computeBindingRevision(origin, binding) {
  const tuple = [['origin_id', origin.origin_id], ['authority_revision', origin.authority_revision]];
  for (const field of BINDING_FIELDS) {
    tuple.push([field, binding[field] === undefined ? null : binding[field]]);
  }
  return crypto.createHash('sha256')
    .update(`agent-memory-source-binding/v${ORIGIN_SCHEMA_VERSION}\n${JSON.stringify(tuple)}`, 'utf8')
    .digest('hex');
}

// The immutable journal snapshot: the row's own fields, EXACTLY those and nothing more. An absent
// optional column is recorded as null — no id is ever invented (no generation 0, no placeholder), and
// the current session/checkout is never substituted for a missing historical value.
function takeOriginSnapshot(row) {
  const snapshot = {};
  for (const field of ORIGIN_SNAPSHOT_FIELDS) {
    const value = row[field];
    snapshot[field] = value === undefined ? null : value;
  }
  return snapshot;
}

// Source custody: what this proof is bound to in the SOURCE, not in the journal. `windowEnd` is the
// caller's own value for a record that has no closure yet, and the FIRST CLOSING ASSISTANT'S END for one
// that has — so the proof never moves as the caller's read cursor advances.
function custodyBinding(record, context, windowEnd) {
  return {
    stable_key: record.key,
    source_revision: record.hash,
    ctm_session_id: context.sessionId,
    provider_session_id: context.providerSessionId,
    source_id: context.sourceId,
    source_fingerprint: context.sourceFingerprint,
    position_unit: context.unit,
    position_start: record.start,
    position_end: record.end,
    window_end: windowEnd,
  };
}

// An unknown answer goes through the shared unknown-entry API (so "what does unknown look like?" has
// exactly one owner) while keeping this module's closed, primitive-only schema. The reason must be one
// of the fixed literals above: an unknown reason is a programming error, not a message.
function unknownAuthority(reason, binding) {
  if (!UNKNOWN_REASONS.includes(reason)) throw new TypeError('unknown reason outside the closed vocabulary');
  const entry = unknownEntry(reason);
  return Object.freeze({
    version: entry.version,
    state: entry.state,
    reason: entry.reason,
    origin: null,
    binding: binding === undefined ? null : binding,
    binding_revision: null,
  });
}

// The ONE seal path: a flat primitive-only record, marked in the contract's module-local WeakSet.
function sealEntry(stableKey, authority) {
  return sealPromptOrigin({ stable_key: stableKey, authority_json: JSON.stringify(authority) });
}

// The first VALID assistant record at or after the prompt's end. Invalid records (unrecognized kind is
// already filtered out; non-string text, a reversed/zero-length or out-of-window range, or a duplicate
// stable key) are NOT closures — a malformed turn must never shorten the fenced span. Ties stay
// ambiguous: which one closed the prompt is exactly what a source position is supposed to remove.
function closureFor(record, records, keyCounts) {
  const candidates = records.filter((other) => ASSISTANT_KINDS.includes(other.kind)
    && other.hash !== null
    && other.startOk && other.endOk && other.start < other.end
    && other.inWindow
    && keyCounts.get(other.key) === 1
    && other.start >= record.end);
  if (candidates.length === 0) return { reason: 'window_unclosed' };
  let first = candidates[0];
  for (const other of candidates) if (other.start < first.start) first = other;
  if (candidates.filter((other) => other.start === first.start).length !== 1) {
    return { reason: 'closure_ambiguous' };
  }
  return { start: first.start, end: first.end };
}

function overlapsSibling(record, records) {
  return records.some((other) => other !== record && other.startOk && other.endOk
    && record.start < other.end && other.start < record.end);
}

// Scan EVERY raw row for relevant evidence, then classify. The order matters: a relevant row that is
// malformed, or bound to a different stable key, keeps its veto over uniqueness.
function scanOrigins(record, origins, context) {
  let malformed = false;
  let conflict = false;
  let mismatched = false;
  const candidates = [];
  for (const row of origins) {
    if (!isPlainObject(row)) continue;
    // The identity axes: same CTM root, same provider LIFETIME byte-for-byte (never an alias, never the
    // current generation's provider), same exact source revision.
    if (row.ctm_session_id !== context.sessionId) continue;
    if (row.provider_session_id !== context.providerSessionId) continue;
    if (row.text_sha256 !== record.hash) continue;
    // A durable binding naming a DIFFERENT stable key is a conflicting binding, not an inconvenient row:
    // two authorships on one revision are never resolved by picking the convenient one.
    const boundKey = row.matched_stable_key;
    if (boundKey !== null && boundKey !== undefined && boundKey !== record.key) {
      conflict = true;
      continue;
    }
    const fence = parseSourceFence(row.source_cursor);
    if (fence === null) {
      // A relevant row with no usable fence proves nothing and must not be filtered out of the set.
      malformed = true;
      continue;
    }
    if (fence.source_id !== context.sourceId || fence.source_fingerprint !== context.sourceFingerprint
      || fence.unit !== context.unit) {
      // Another source space, or the same source in the other position unit: never converted.
      mismatched = true;
      continue;
    }
    if (fence.position > record.start || fence.position < context.windowStart) {
      // An origin recorded AFTER this prompt's bytes (or before the window was read) never binds
      // this prompt — the matching old prompt before that fence stays unknown.
      mismatched = true;
      continue;
    }
    // The journal id IS part of the binding revision, but it must also be a valid bounded id BEFORE the
    // row is accepted as a candidate — a proof is never minted for a row that cannot name itself.
    if (!isBoundedId(row.origin_id)) {
      malformed = true;
      continue;
    }
    if (!isWellFormedRow(row)) {
      // A row whose own authority_revision does not recompute, or whose actor/source pair is illegal, is
      // malformed evidence: it blocks the item rather than being dropped.
      malformed = true;
      continue;
    }
    candidates.push({ row, fence });
  }
  if (conflict) return { reason: 'binding_conflict' };
  if (malformed) return { reason: 'malformed_candidate_row' };
  if (candidates.length === 0) return { reason: mismatched ? 'fence_mismatch' : 'origin_absent' };
  if (candidates.length > 1) return { reason: 'origin_ambiguous' };
  // A journal row that says "we do not know who wrote this" is the journal saying the actor is NOT
  // proved; it is never laundered into an authority fact.
  if (candidates[0].row.actor === 'unknown') return { reason: 'origin_actor_unknown' };
  return { row: candidates[0].row, fence: candidates[0].fence };
}

// EXACTLY ONE occurrence of this revision as a USER PROMPT in the fenced span. An assistant turn that
// echoes the prompt text is the ANSWER, not a second occurrence, so it is never counted. A prompt whose
// position cannot be evaluated cannot be shown to lie outside the span either, so it vetoes uniqueness
// instead of being filtered away (filtering is what would manufacture uniqueness).
function occurrencesInSpan(record, records, row, fence, closure) {
  let count = 0;
  let counted = null;
  for (const other of records) {
    if (other.kind !== PROMPT_KIND) continue;
    if (other.hash === null || other.hash !== row.text_sha256) continue;
    if (!other.startOk || !other.endOk || other.end <= other.start) {
      return { reason: 'duplicate_prompt_revision' };
    }
    if (other.start >= fence.position && other.start < closure.start) {
      count += 1;
      counted = other;
    }
  }
  if (count !== 1 || counted !== record) return { reason: 'duplicate_prompt_revision' };
  return { count };
}

function provedAuthority(row, record, context, closure) {
  // The shared proved-entry API decides what "this row is proof-grade" means (and recomputes the row's
  // own revision); this module only adds the source binding on top of it.
  const proof = provedEntry(row, 'journal');
  if (!proof || proof.state !== 'proved' || proof.revision !== row.authority_revision) return null;
  const origin = takeOriginSnapshot(row);
  const binding = custodyBinding(record, context, closure.end);
  return Object.freeze({
    version: ORIGIN_SCHEMA_VERSION,
    state: 'proved',
    reason: null,
    origin,
    binding,
    binding_revision: computeBindingRevision(origin, binding),
  });
}

function bindOne(record, records, origins, context, keyCounts) {
  const seal = (authority) => sealEntry(record.key, authority);
  if (!ITEM_KINDS.includes(record.kind)) return seal(unknownAuthority('kind_unrecognized', null));
  if (record.hash === null) return seal(unknownAuthority('text_invalid', null));
  if (!record.startOk || !record.endOk || record.end <= record.start) {
    return seal(unknownAuthority('position_invalid', null));
  }
  // The item's own interval must lie inside the window that was ACTUALLY read. Outside it the item's
  // custody is not established, so even the deferred custody binding is withheld.
  if (!record.inWindow) return seal(unknownAuthority('position_out_of_window', null));
  // Root and provider come from the TRUSTED caller for every valid item — including an assistant
  // closure and an unknown prompt — so a deferred proof keeps its historical identity and no provider id
  // is ever parsed out of a source id or filled in from the current generation.
  const observed = custodyBinding(record, context, context.windowEnd);
  // Assistant turns and reasoning rows are closures/context, not prompt-origin questions.
  if (record.kind !== PROMPT_KIND) return seal(unknownAuthority('not_a_prompt', observed));
  if (overlapsSibling(record, records)) return seal(unknownAuthority('item_overlap', observed));

  const closure = closureFor(record, records, keyCounts);
  if (closure.reason) return seal(unknownAuthority(closure.reason, observed));
  // From here on the custody is the PINNED closure, not the caller's read cursor.
  const pinned = custodyBinding(record, context, closure.end);

  const scan = scanOrigins(record, origins, context);
  if (scan.reason) return seal(unknownAuthority(scan.reason, pinned));

  const occurrences = occurrencesInSpan(record, records, scan.row, scan.fence, closure);
  if (occurrences.reason) return seal(unknownAuthority(occurrences.reason, pinned));

  const authority = provedAuthority(scan.row, record, context, closure);
  if (authority === null) return seal(unknownAuthority('malformed_candidate_row', pinned));
  return seal(authority);
}

/**
 * Bind the prompt origins of ONE fully-read ingestion window.
 *
 * The caller is the trusted ingestor: it supplies the ACTUAL source positions it read, the source
 * identity/fingerprint of the file it read them from, the position unit, and the window it covered in
 * full. Nothing here is read from a model tool, an HTTP body or request JSON, and an authority object
 * supplied by the caller is never consulted.
 *
 * @returns {{state:'ok'|'refused', reason:null|string, entries:Map<string,object>}}
 */
function bindPromptOrigins(input = {}) {
  const refuse = (reason) => {
    if (!REFUSED_REASONS.includes(reason)) throw new TypeError('refusal reason outside the closed vocabulary');
    return { state: 'refused', reason, entries: new Map() };
  };
  if (!isPlainObject(input)) return refuse('input_invalid');
  const items = input.items;
  const origins = input.origins;
  if (!Array.isArray(items) || !Array.isArray(origins)) return refuse('input_invalid');
  // Bounds FIRST: no element is inspected before its array's limit is known.
  if (items.length > ORIGIN_LIMITS.maxBatchItems || origins.length > ORIGIN_LIMITS.maxCandidateOrigins) {
    return refuse('overflow');
  }
  if (input.window_complete !== true) return refuse('window_not_complete');
  const windowStart = input.window_start;
  const windowEnd = input.window_end;
  if (!isPosition(windowStart) || !isPosition(windowEnd) || windowStart > windowEnd) {
    return refuse('window_invalid');
  }
  const unit = input.position_unit;
  if (!FENCE_UNITS.includes(unit)) return refuse('position_unit_invalid');
  if (!isBoundedId(input.source_id)) return refuse('source_id_invalid');
  if (!isSha256Hex(input.source_fingerprint)) return refuse('source_fingerprint_invalid');
  if (!isBoundedId(input.ctm_session_id)) return refuse('session_invalid');
  if (!isBoundedId(input.provider_session_id)) return refuse('provider_invalid');
  // An item the answer could not even NAME (no bounded stable key) would be silently dropped by a keyed
  // map, so the whole batch is refused instead of answering for a subset of it.
  for (const item of items) {
    if (!isPlainObject(item) || !isBoundedId(item.stable_key)) return refuse('item_invalid');
  }

  const records = items.map((item) => {
    const start = item.source_position_start;
    const end = item.source_position_end;
    const startOk = isPosition(start);
    const endOk = isPosition(end);
    return {
      item,
      key: item.stable_key,
      kind: item.kind,
      hash: typeof item.text === 'string' ? sourceTextSha256(item.text) : null,
      start,
      end,
      startOk,
      endOk,
      // Half-open [start, end): a zero-length or reversed interval is not a position, and an interval
      // outside what was read is not custody this module may claim.
      inWindow: startOk && endOk && start < end && start >= windowStart && end <= windowEnd,
    };
  });
  const keyCounts = new Map();
  for (const record of records) keyCounts.set(record.key, (keyCounts.get(record.key) || 0) + 1);

  const context = {
    windowStart,
    windowEnd,
    unit,
    sessionId: input.ctm_session_id,
    providerSessionId: input.provider_session_id,
    sourceId: input.source_id,
    sourceFingerprint: input.source_fingerprint,
  };
  const entries = new Map();
  for (const record of records) {
    // Two items on one stable key cannot be told apart by the caller, so the key is unknown for BOTH —
    // never "whichever item was processed last".
    if (keyCounts.get(record.key) > 1) {
      entries.set(record.key, sealEntry(record.key, unknownAuthority('duplicate_stable_key', null)));
      continue;
    }
    entries.set(record.key, bindOne(record, records, origins, context, keyCounts));
  }
  return { state: 'ok', reason: null, entries };
}

// ── the read side ───────────────────────────────────────────────────────────────────────────────

function validOriginSnapshot(origin) {
  if (!isPlainObject(origin)) return false;
  const keys = Reflect.ownKeys(origin);
  if (keys.length !== ORIGIN_SNAPSHOT_FIELDS.length) return false;
  for (let index = 0; index < ORIGIN_SNAPSHOT_FIELDS.length; index += 1) {
    if (keys[index] !== ORIGIN_SNAPSHOT_FIELDS[index]) return false;
  }
  // origin_id is validated as a bounded id here as well as being committed to by the binding revision.
  if (!isBoundedId(origin.origin_id)) return false;
  if (!isBoundedId(origin.ctm_session_id)) return false;
  if (!isBoundedId(origin.provider_session_id)) return false;
  if (!Number.isSafeInteger(origin.process_generation) || origin.process_generation < 0) return false;
  if (!isSha256Hex(origin.text_sha256)) return false;
  if (!isSha256Hex(origin.authority_revision)) return false;
  if (!isBoundedId(origin.coverage_epoch)) return false;
  for (const field of OPTIONAL_ORIGIN_FIELDS) if (!isOptionalBoundedId(origin[field])) return false;
  if (!validateActorSource(origin).ok) return false;
  // The stored revision must recompute from the snapshot's OWN fields (the shared row validator).
  return isWellFormedRow(origin);
}

function validBinding(binding) {
  if (!isPlainObject(binding)) return false;
  const keys = Reflect.ownKeys(binding);
  if (keys.length !== BINDING_FIELDS.length) return false;
  for (let index = 0; index < BINDING_FIELDS.length; index += 1) {
    if (keys[index] !== BINDING_FIELDS[index]) return false;
  }
  if (!isBoundedId(binding.stable_key)) return false;
  if (!isSha256Hex(binding.source_revision)) return false;
  if (!isBoundedId(binding.ctm_session_id)) return false;
  if (!isBoundedId(binding.provider_session_id)) return false;
  if (!isBoundedId(binding.source_id)) return false;
  if (!isSha256Hex(binding.source_fingerprint)) return false;
  if (!FENCE_UNITS.includes(binding.position_unit)) return false;
  if (!isPosition(binding.position_start) || !isPosition(binding.position_end)) return false;
  if (binding.position_end <= binding.position_start) return false;
  if (!isPosition(binding.window_end) || binding.window_end < binding.position_end) return false;
  return true;
}

// The internal cross-check that makes a proved authority self-consistent: the origin's own fence must
// name the binding's source space, unit, root and provider lifetime, must sit at or before the prompt,
// and the origin's exact source revision must BE the binding's revision. An `unknown` actor never proves
// authorship.
function consistentAuthority(authority) {
  const { origin, binding } = authority;
  if (origin.actor === 'unknown') return false;
  const fence = parseSourceFence(origin.source_cursor);
  if (fence === null) return false;
  if (fence.source_id !== binding.source_id) return false;
  if (fence.source_fingerprint !== binding.source_fingerprint) return false;
  if (fence.unit !== binding.position_unit) return false;
  if (fence.position > binding.position_start) return false;
  if (origin.text_sha256 !== binding.source_revision) return false;
  if (origin.ctm_session_id !== binding.ctm_session_id) return false;
  if (origin.provider_session_id !== binding.provider_session_id) return false;
  return true;
}

// Parse + fully validate one authority_json string. Canonical form only (the exact bytes this module
// writes); a re-ordered, re-spaced or re-typed copy is refused rather than normalised. Returns a frozen
// validated envelope — `proved` OR `unknown` — or null. It NEVER mints a seal: validating a caller's
// JSON is not proof of provenance, which is exactly what the process-local seal is for.
function parseAuthorityJson(rawJson) {
  // LENGTH FIRST, before any parser sees the bytes.
  if (typeof rawJson !== 'string' || rawJson.length === 0 || rawJson.length > AUTHORITY_MAX_CHARS) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const keys = Reflect.ownKeys(parsed);
  if (keys.length !== AUTHORITY_KEYS.length) return null;
  for (let index = 0; index < AUTHORITY_KEYS.length; index += 1) {
    if (keys[index] !== AUTHORITY_KEYS[index]) return null;
  }
  if (JSON.stringify(parsed) !== rawJson) return null;
  if (parsed.version !== ORIGIN_SCHEMA_VERSION) return null;
  if (parsed.state === 'proved') {
    if (parsed.reason !== null) return null;
    if (!validOriginSnapshot(parsed.origin)) return null;
    if (!validBinding(parsed.binding)) return null;
    if (!isSha256Hex(parsed.binding_revision)) return null;
    if (computeBindingRevision(parsed.origin, parsed.binding) !== parsed.binding_revision) return null;
    if (!consistentAuthority(parsed)) return null;
  } else if (parsed.state === 'unknown') {
    // An unknown answer has no origin and no revision; it may retain source custody for a later batch.
    // Its reason must be one of the closed literals — no arbitrary, private or exception-derived text.
    if (!UNKNOWN_REASONS.includes(parsed.reason)) return null;
    if (parsed.origin !== null || parsed.binding_revision !== null) return null;
    if (parsed.binding !== null && !validBinding(parsed.binding)) return null;
  } else {
    return null;
  }
  if (isPlainObject(parsed.origin)) Object.freeze(parsed.origin);
  if (isPlainObject(parsed.binding)) Object.freeze(parsed.binding);
  return Object.freeze(parsed);
}

/**
 * Read the validated authority envelope out of a genuinely SEALED entry, for the exact item it was made
 * for. A serialized copy, a spread copy, a `structuredClone`, a different stable key, different text or
 * different positions return null: the seal is process-local membership, not a field a producer can
 * write.
 *
 * The envelope is returned for `proved` AND for `unknown` (the unknown keeps its retained custody; an
 * unknown with no custody cannot be handed back as usable custody at all). CALLERS MUST TEST
 * `state === 'proved'` — and the actor — before treating an envelope as authority: an unknown envelope
 * is the absence of proof, never owner evidence.
 */
function readBoundSourceAuthority(entry, exactItem) {
  if (!isSealedPromptOrigin(entry)) return null;
  // The seal itself is a non-enumerable SYMBOL property (the contract's module-local mark), so the
  // shape check looks at the string keys only — and the seal is verified by `isSealedPromptOrigin`
  // above, never by a property value a producer could write.
  const keys = Reflect.ownKeys(entry).filter((key) => typeof key === 'string');
  if (keys.length !== 2 || keys[0] !== 'stable_key' || keys[1] !== 'authority_json') return null;
  if (typeof entry.stable_key !== 'string' || typeof entry.authority_json !== 'string') return null;
  if (!isPlainObject(exactItem)) return null;
  if (exactItem.stable_key !== entry.stable_key) return null;
  if (typeof exactItem.text !== 'string') return null;
  const authority = parseAuthorityJson(entry.authority_json);
  if (authority === null) return null;
  // An unknown with no retained custody is not usable custody for a later batch.
  if (authority.binding === null) return null;
  if (authority.binding.stable_key !== entry.stable_key) return null;
  // The EXACT text of the item this envelope was made for — not a kind-prefixed store hash, not a
  // normalised copy — and the exact half-open interval it covers.
  if (authority.binding.source_revision !== sourceTextSha256(exactItem.text)) return null;
  if (authority.binding.position_start !== exactItem.source_position_start) return null;
  if (authority.binding.position_end !== exactItem.source_position_end) return null;
  return authority;
}

/**
 * Validate a STORED authority_json against the item and the reader's OWN trusted source custody. This is
 * the later-DB-reader door: everything the writer committed to is recomputed here, so a stored document
 * that was copied, replayed, tampered with, re-spelled, produced in another source space or carrying a
 * reason outside the closed vocabulary is refused.
 *
 * The envelope is returned for `proved` AND for `unknown` — an unknown keeps its retained custody so the
 * next ingestion chunk can complete it — but this function NEVER mints a seal and NEVER turns an unknown
 * into a proof: callers must test `state === 'proved'` (and the actor) themselves.
 *
 * `expectedCustody.window_end` is the reader's PINNED closure end (the first closing assistant's end),
 * not the current poll cursor; it is required for a proved envelope, whose proof is pinned to that end.
 *
 * @param {string} rawJson the stored authority_json
 * @param {{stable_key:string,text:string,source_position_start:number,source_position_end:number}} exactItem
 * @param {{ctm_session_id:string,provider_session_id:string,source_id:string,
 *          source_fingerprint:string,position_unit:string,window_end:number}} expectedCustody
 */
function validateStoredSourceAuthority(rawJson, exactItem, expectedCustody) {
  const authority = parseAuthorityJson(rawJson);
  if (authority === null) return null;
  if (!isPlainObject(exactItem) || !isPlainObject(expectedCustody)) return null;
  const { origin, binding } = authority;
  if (binding === null) return null;
  // Exact source content, key and interval.
  if (binding.stable_key !== exactItem.stable_key) return null;
  if (typeof exactItem.text !== 'string') return null;
  if (binding.source_revision !== sourceTextSha256(exactItem.text)) return null;
  if (binding.position_start !== exactItem.source_position_start) return null;
  if (binding.position_end !== exactItem.source_position_end) return null;
  // Root / provider lifetime / source identity / unit must match the reader's own trusted custody.
  if (binding.ctm_session_id !== expectedCustody.ctm_session_id) return null;
  if (binding.provider_session_id !== expectedCustody.provider_session_id) return null;
  if (binding.source_id !== expectedCustody.source_id) return null;
  if (binding.source_fingerprint !== expectedCustody.source_fingerprint) return null;
  if (binding.position_unit !== expectedCustody.position_unit) return null;
  // A PROVED proof is pinned to the closure end the reader itself established. An unknown has no closure
  // yet, so its observed window end is retained rather than compared against a cursor it never had.
  if (authority.state === 'proved' && binding.window_end !== expectedCustody.window_end) return null;
  return authority;
}

module.exports = {
  encodeSourceFence,
  parseSourceFence,
  bindPromptOrigins,
  validateStoredSourceAuthority,
  readBoundSourceAuthority,
  // Exported for the CTM compatibility wrapper and for tests that must prove the closed vocabularies.
  UNKNOWN_REASONS,
  REFUSED_REASONS,
  AUTHORITY_MAX_CHARS,
};
