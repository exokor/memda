'use strict';

// Read-only planning
// for the automatic durable-capture lane, bound to the ACTUAL source rather than to a session hint.
//
// This module turns the parser's accepted candidates (extraction/agent-memory-candidates.js) into the
// plain-data "operations" the existing scoped writer (brain/agent-memory.js) executes inside think's
// ONE commit transaction. It is READ-ONLY: it opens nothing, migrates nothing, and writes nothing —
// the only SQL it runs is the bounded per-candidate source row read, plus one guarded SELECT for a
// correction target.
//
// SOURCE-TIME AUTHORITY IS RE-PROVED HERE, FROM THE ACTUAL STORED ROW. The parser
// already proved authorship once, against the batch it answered about. The planner does NOT trust
// that proof and does NOT trust the caller's current checkout: for every candidate it re-reads the
// ACTUAL projection row from the brain store (`conversation_projection_v2`, keyed by the candidate's
// `conversation-v2:<source id>`) and re-derives the same proof through the SHARED retained-custody
// reader (`packages/shared/agent-memory-stored-authority.js`). The row must be visible, `kind = 'user_prompt'`,
// `provenance = 'human'`, and its stored custody must be `proved` by the owner for EXACTLY this
// key/root/text. Then the parser's own plain-data proof snapshot is compared FIELD FOR FIELD with the
// actual proof: a source that changed between parse and plan (a re-bound key, another origin row,
// another provider lifetime, another revision, moved positions) is refused, never re-scoped. No
// arbitrary JSON "authority" a caller or a model supplied is ever read.
//
// REACH AND ACTOR COME FROM CTM'S NESTED SOURCE AUTHORITY, NOT FROM THE TOP-LEVEL IDENTITY.
// CTM's scope answer describes the caller's CURRENT live session at the top level. For a SOURCE-bound
// request it also answers the nested `source_authority` envelope, which names the HISTORICAL proof.
// Only the nested envelope is authority here: `schema`, `state: 'proved'`, `actor: 'owner'`, the exact
// `source_key`/`source_revision`, and `origin_id`/`binding_revision`/`authority_revision` equal to the
// ACTUAL stored proof. The top-level live provider/generation/repository are allowed to DIFFER from
// the historical ones (a resumed or relinked session is still a valid historical source) and are never
// substituted for the historical facts. A malformed, mismatched or `unknown` nested envelope yields NO
// operation; an unavailable transport/store defers the source through the existing bounded
// extraction-attempt ledger, with one fixed reason.
//
// SCOPE RESOLUTION. Session hint -> the ACTUAL source root. Repository hint
// -> the ACTUAL source's verified historical project boundary: the validated
// `source_memory_repository_id` when the stored proof carries one, else the historical
// `source_repository_id` (the LOCAL identity, which stays local until an explicit
// portable one is introduced); neither present -> `repository_unresolved` and the source is deferred, never silently
// demoted to the session scope and never resolved from the current checkout. NO lexical repository
// phrase is required — the shared reach guard validates any PROVIDED literal span and nothing more.
// Global hint -> global only when the SAME shared guard (`validateAssertionReach`) reports an explicit
// literal owner generalization inside the ACTUAL source; otherwise `global_not_permitted`. The
// top-level `allow_global` of the scope answer is never read — CTM's scope answer is not the authority
// on owner intent.
//
// RESOLUTION IS PER ACTUAL SOURCE, NOT PER SESSION. `resolveScope(sessionId, {timeoutMs,
// sourceKey, sourceRevision})` is called ONCE per unique (session, source key, full revision) — never
// once per session, and never memoized across different prompts or historical generations of a
// session, which is exactly the drift this module removes.
//
// Everything the planner emits is PLAIN DATA (strings, numbers, booleans, arrays, objects): the
// operations cross the owner IPC boundary as JSON. No function, live handle or raw source envelope
// ever leaves here, and no prompt body is ever logged or put into a reason code. The validated v1
// `faithfulness` record rides in the operation (never the source text).

const { hashSourceContent, PROJECTION_PREFIX } = require('./agent-memory-evidence');
const { readStoredSourceAuthority } = require('@memda/shared/agent-memory-stored-authority');
const {
  validateFaithfulQuote, validateAssertionReach, FIDELITY_VERSION,
} = require('@memda/shared/agent-memory-faithfulness');

const GLOBAL_SCOPE_ID = 'owner'; // must match brain/agent-memory.js
const DEFAULT_TIMEOUT_MS = 1000;
// The think batch is capped at 100 memories and 60 candidates, so the unique ACTUAL sources can never
// exceed that; the bounds are declared anyway so a caller can never make this an unbounded loop.
const MAX_UNIQUE_SOURCES = 100;
const MAX_OPERATIONS = 60;
const ORIGIN_SCHEMA_VERSION = 1;

// The CLOSED set of CTM scope refusals that are PERMANENT: each names what the identity IS, so a
// retry cannot change the answer (a delegated worker stays a worker, a closed session stays closed).
const PERMANENT_SCOPE_REFUSALS = Object.freeze([
  'delegated_worker', 'child_identity', 'stale_identity', 'session_unknown',
]);
// The one reason code a TRANSIENT resolver outcome normalizes to. It is a fixed literal so no
// exception message, body, path, token or quote can ever reach a caller, a log line or a counter.
const TRANSIENT_SCOPE_REASON = 'identity_unavailable';
// The one fixed transient reason for "the identity is real but its repository is not established".
const REPOSITORY_UNRESOLVED = 'repository_unresolved';

// The parser's own proof snapshot axes (extraction/agent-memory-candidates.js#_sourceProof). A
// candidate must carry EXACTLY these, and each must equal the ACTUAL stored proof. The two REVISION
// axes (`authority_revision`, `binding_revision`) are MANDATORY: the parser always emits them, so a
// snapshot that omits one is a thinner proof, and a thinner proof is never a weaker check.
const PROOF_FIELDS = Object.freeze([
  'state', 'actor', 'source', 'stable_key', 'session_id', 'ctm_session_id', 'provider_session_id',
  'origin_id', 'process_generation', 'source_revision', 'authority_revision', 'binding_revision',
  'source_file_id', 'source_fingerprint',
  'position_unit', 'position_start', 'position_end', 'window_end',
]);

// ONE bounded, fully guarded lookup of the active note a correction would supersede. Every predicate
// (the extraction method, the status, JSON validity and all three identity fields) is applied in SQL
// BEFORE the LIMIT, so a malformed or unrelated row can neither be returned nor scanned past.
const ACTIVE_TARGET_SQL = `SELECT id, metadata_json FROM knowledge
   WHERE extraction_method = 'agent-memory' AND status = 'active'
     AND json_valid(metadata_json)
     AND json_extract(metadata_json,'$.agent_memory.scope_verified') = 1
     AND json_extract(metadata_json,'$.agent_memory.scope.kind') = ?
     AND json_extract(metadata_json,'$.agent_memory.scope.id') = ?
     AND json_extract(metadata_json,'$.agent_memory.key') = ?
   ORDER BY rowid DESC LIMIT 1`;

function _str(value) {
  return typeof value === 'string' ? value : null;
}

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function _orNull(value) {
  return value === undefined ? null : value;
}

function _parseMetadata(raw) {
  if (raw && typeof raw === 'object') return Array.isArray(raw) ? null : raw;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return _isPlainObject(parsed) ? parsed : null;
  } catch {
    return null; // expected: malformed legacy metadata -> the row is not a correction target
  }
}

// ── The ACTUAL stored source, re-proved from the row itself ───────────────────────────────
//
// ONE bounded read of the projection row the candidate cites, plus the SHARED retained-custody proof.
// The row's own `kind` says whether it is a prompt; `provenance` and the retained custody say whether
// it is the OWNER's. Nothing here is derived from the model's fields, the batch, or the live session.
function _readActualSource(db, sourceId) {
  const id = _str(sourceId);
  if (!id || !id.startsWith(PROJECTION_PREFIX)) return { ok: false, reason: 'source_id_invalid' };
  const key = id.slice(PROJECTION_PREFIX.length);
  if (!key) return { ok: false, reason: 'source_id_invalid' };
  let row = null;
  try {
    row = db.prepare(
      'SELECT stable_key, session_id, turn_id, kind, text, visible, provenance, authority_json'
      + ' FROM conversation_projection_v2 WHERE stable_key = ?',
    ).get(key);
  } catch {
    // expected: an unreadable store is a typed refusal, never a guessed source
    return { ok: false, reason: 'source_read_failed' };
  }
  if (!row) return { ok: false, reason: 'source_unknown' };
  if (Number(row.visible) !== 1) return { ok: false, reason: 'source_hidden' };
  if (row.kind !== 'user_prompt') return { ok: false, reason: 'source_not_user_prompt' };
  if (row.provenance !== 'human') return { ok: false, reason: 'source_provenance_unproved' };
  if (typeof row.session_id !== 'string' || !row.session_id.trim()) {
    return { ok: false, reason: 'source_not_user_prompt' };
  }
  if (typeof row.text !== 'string') return { ok: false, reason: 'source_not_user_prompt' };
  const authority = typeof row.authority_json === 'string' && row.authority_json
    ? readStoredSourceAuthority(row.authority_json, {
      stable_key: key, text: row.text, ctm_session_id: row.session_id,
    })
    : null;
  if (authority === null || authority.state !== 'proved'
    || !_isPlainObject(authority.origin) || !_isPlainObject(authority.binding)
    || authority.origin.actor !== 'owner') {
    return { ok: false, reason: 'source_authority_unproved' };
  }
  return { ok: true, key, row, content: row.text, authority };
}

// The actual proof snapshot, in the EXACT closed field set the parser emits, plus the two optional
// axes. Every value is read from the VALIDATED stored custody — never from the candidate.
function _actualProof(source) {
  const { origin, binding } = source.authority;
  return {
    state: 'proved',
    actor: origin.actor,
    source: origin.source,
    stable_key: source.key,
    session_id: source.row.session_id,
    ctm_session_id: binding.ctm_session_id,
    provider_session_id: binding.provider_session_id,
    origin_id: origin.origin_id,
    process_generation: origin.process_generation,
    source_revision: origin.text_sha256,
    source_file_id: binding.source_id,
    source_fingerprint: binding.source_fingerprint,
    position_unit: binding.position_unit,
    position_start: binding.position_start,
    position_end: binding.position_end,
    window_end: binding.window_end,
    authority_revision: origin.authority_revision,
    binding_revision: source.authority.binding_revision,
  };
}

// Compare the parser's proof snapshot with the ACTUAL stored proof. EVERY axis is mandatory: a
// candidate that omits one (including either revision axis) is refused outright, before any CTM call.
function _proofUnchanged(candidateProof, actual) {
  if (!_isPlainObject(candidateProof)) return false;
  if (candidateProof.state !== 'proved') return false;
  for (const field of PROOF_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(candidateProof, field)) return false;
    if (candidateProof[field] !== actual[field]) return false;
  }
  return true;
}

// The shared contract's input fields from a supplied v1 record. A record of another version, or one
// that is not a plain object, is not a v1 record at all; `assertion_span` is deliberately not read
// (the shared contract recomputes it, and the writer recomputes it again).
function _faithfulnessInput(record) {
  if (!_isPlainObject(record)) return null;
  if (record.version !== FIDELITY_VERSION) return null;
  const optional = (value) => (value === undefined ? null : value);
  const qualifiers = record.qualifier_quotes === undefined || record.qualifier_quotes === null
    ? [] : record.qualifier_quotes;
  return {
    assertion_quote: record.assertion_quote,
    summary_quote: record.summary_quote,
    application_quote: optional(record.application_quote),
    reason_quote: optional(record.reason_quote),
    qualifier_quotes: qualifiers,
    reach_quote: optional(record.reach_quote),
  };
}

// Re-derive the note's content from the ACTUAL source through the SHARED closed quote contract, and
// require the validated spans to describe exactly the note about to be shipped. The parser's claimed
// `assertion_span` is never read. The REACH behind the candidate's scope hint is then validated by
// the SAME shared guard the parser used (`validateAssertionReach`) over the ACTUAL validated body and
// the re-derived literal span — so the owner-intent policy has exactly one implementation and the
// planner never re-states it. Returns the validated value plus the guard's own verdict.
function _revalidate(source, record, note, scopeHint) {
  const input = _faithfulnessInput(record);
  if (input === null) return { ok: false, reason: 'faithfulness_missing' };
  const validated = validateFaithfulQuote({ source: source.content, ...input });
  if (!validated.ok) return { ok: false, reason: validated.reason };
  const value = validated.value;
  if (value.body !== note.body || value.summary !== note.summary
    || value.why !== note.why || value.how_to_apply !== note.how_to_apply) {
    // The record and the note describe different content: never write one under the other's proof.
    return { ok: false, reason: 'assertion_content_mismatch' };
  }
  const reachCheck = validateAssertionReach({
    scope_kind: scopeHint,
    assertion_quote: value.body,
    reach_quote: value.reach === undefined ? null : value.reach,
  });
  return { ok: true, value, reachCheck };
}

// The PERMANENT CTM refusal a value names, or null. A structured refusal may arrive as a rejected
// error (the client wrapper keeps the parsed CTM body on `error.body` beside a derived `code`) or as
// a resolved `{ ok:false, error|reason }` body — both are read here, and ONLY a code from the closed
// permanent list is ever returned. No message, detail, path or quote is read or forwarded.
function _refusalReason(value) {
  if (!value || typeof value !== 'object') return null;
  const body = value.body && typeof value.body === 'object' ? value.body : null;
  const codes = [value.code, value.error, value.reason, body && body.error, body && body.reason, body && body.code];
  for (const raw of codes) {
    const code = _str(raw);
    if (code && PERMANENT_SCOPE_REFUSALS.includes(code)) return code;
  }
  return null;
}

// The top-level identity of a scope answer, or null when it proves nothing about THIS session. These
// facts describe the CALLER's live session: they are validated for shape only and are never used as
// the note's reach.
function _liveIdentity(response, sessionId) {
  if (!_isPlainObject(response)) return null;
  if (response.ok !== true) return null;
  if (_str(response.session_id) !== sessionId) return null;
  const providerSessionId = _str(response.provider_session_id);
  if (!providerSessionId || !providerSessionId.trim()) return null;
  const client = _str(response.client);
  if (!client || !client.trim()) return null;
  const generation = response.process_generation;
  if (!Number.isSafeInteger(generation) || generation < 0) return null;
  // The live repository is validated for FORM only (absent/null, or a non-blank string) and is NEVER
  // used as the note's reach — the historical source's own repository is — but a malformed live
  // identity is still a transient answer, exactly as it always was.
  const repository = response.repository_id;
  if (repository !== null && repository !== undefined) {
    const text = _str(repository);
    if (text === null || !text.trim()) return null;
  }
  return { session_id: sessionId, process_generation: generation };
}

// The nested `source_authority` envelope's REACH/ACTOR axes, validated against the ACTUAL stored
// proof. The top-level identity is deliberately not consulted: a resumed session's live provider and
// generation may differ from the historical ones without invalidating the source.
function _sourceAuthority(response, expected) {
  const authority = response && response.source_authority;
  if (!_isPlainObject(authority)) return null;
  if (authority.schema !== ORIGIN_SCHEMA_VERSION) return null;
  if (authority.state !== 'proved' || authority.actor !== 'owner') return null;
  if (authority.source_key !== expected.source_key) return null;
  if (authority.source_revision !== expected.source_revision) return null;
  // The three proof-grade axes must equal the ACTUAL stored proof, field for field.
  if (authority.origin_id !== expected.origin_id) return null;
  if (authority.binding_revision !== expected.binding_revision) return null;
  if (authority.authority_revision !== expected.authority_revision) return null;
  // ...and the HISTORICAL facts too (null allowed exactly where the stored proof has none).
  if (authority.source_process_generation !== expected.source_process_generation) return null;
  if (_orNull(authority.source_provider_session_id) !== expected.source_provider_session_id) return null;
  if (_orNull(authority.source_repository_id) !== expected.source_repository_id) return null;
  if (_orNull(authority.source_memory_repository_id) !== expected.source_memory_repository_id) return null;
  return {
    source_repository_id: expected.source_repository_id,
    source_memory_repository_id: expected.source_memory_repository_id,
  };
}

// One resolver outcome: a trusted source authority (plus the caller's live root), a permanent
// refusal, or a transient deferral.
async function _resolveOutcome({ sessionId, sourceKey, sourceRevision, expected }, resolveScope, timeoutMs) {
  let response = null;
  try {
    response = await resolveScope(sessionId, { timeoutMs, sourceKey, sourceRevision });
  } catch (error) {
    // A throw carries the CTM refusal when it has one; anything else (transport, timeout, closed
    // session) is transient. The error object itself is never logged, stored or serialized.
    const refusal = _refusalReason(error);
    return refusal
      ? { disposition: 'refused', reason: refusal }
      : { disposition: 'deferred', reason: TRANSIENT_SCOPE_REASON };
  }
  const refusal = _refusalReason(response);
  if (refusal) return { disposition: 'refused', reason: refusal };
  const live = _liveIdentity(response, sessionId);
  if (!live) return { disposition: 'deferred', reason: TRANSIENT_SCOPE_REASON };
  const authority = _sourceAuthority(response, expected);
  // A malformed/mismatched/unknown nested envelope is a permanent refusal of THIS source: the proof
  // the caller produced does not describe the source we actually hold, and re-asking cannot change it.
  if (!authority) return { disposition: 'refused', reason: 'source_authority_mismatch' };
  return { disposition: 'trusted', live, authority };
}

// Resolve the (bounded, unique) ACTUAL sources SEQUENTIALLY. ONE call per unique
// (session, source key, full revision) — never one per session, and never memoized across prompts.
async function _resolveSources({ sources, resolveScope, timeoutMs, maxUniqueSources }) {
  const outcomes = new Map();
  let calls = 0;
  for (const source of sources) {
    if (calls >= maxUniqueSources) break;
    calls += 1;
    outcomes.set(source.memoKey, await _resolveOutcome(source, resolveScope, timeoutMs));
  }
  return { outcomes, calls };
}

// The scope this candidate may be written under from the TRUSTED source authority, or a typed refusal
// naming why not. `reachCheck` is the SHARED reach guard's verdict over the ACTUAL validated body +
// literal span: the planner reads that verdict, it never re-states the policy.
function _scopeFor(candidate, sessionId, authority, reachCheck) {
  if (candidate.scope_hint === 'repository') {
    // Repository eligibility is the ACTUAL source's verified historical project boundary — a
    // repository scope hint is a fallible classification, never authority to choose an ID, and NO
    // lexical repository phrase is required (the guard validates any PROVIDED span and nothing more).
    // The portable memory-repository identity wins when the stored proof carries one; the historical
    // LOCAL repository id is the fallback until an explicit portable identity is introduced.
    const scopeId = authority.source_memory_repository_id || authority.source_repository_id;
    if (!scopeId) return { ok: false, reason: REPOSITORY_UNRESOLVED, defer: true };
    return { ok: true, scope: { kind: 'repository', id: scopeId } };
  }
  if (candidate.scope_hint === 'global') {
    // Global reach still requires an EXPLICIT literal owner generalization, and the grant comes from
    // the shared guard's own verdict over the ACTUAL source — never from a candidate field and never
    // from the CTM scope answer.
    const granted = reachCheck.ok === true && reachCheck.value.global_phrase === true;
    if (!granted) return { ok: false, reason: 'global_not_permitted', defer: false };
    return { ok: true, scope: { kind: 'global', id: GLOBAL_SCOPE_ID } };
  }
  return { ok: true, scope: { kind: 'session', id: sessionId } };
}

// The trusted context for ONE operation: the ACTUAL source root, the SOURCE's own HISTORICAL LOCAL
// repository (never the caller's current checkout), the owner-intent grant for exactly this operation,
// and — as its OWN axis — the source's historical PORTABLE memory repository.
//
// The two axes are SEMANTICALLY PRECISE and are NOT the same value. `repository_id` is the
// historical LOCAL identity, always (a portable id is never copied into it): the local axis is what a
// native binding, a native proof context and every local eligibility check read. `memory_repository_id`
// is the historical portable identity, nullable when the stored proof carries none. The note's own
// `scope.id` is the portable identity when there is one (see `_scopeFor`), so a canonical note is
// written under the portable identity while the operation context still names the local one beside it.
function _operationContext(sessionId, authority, scope) {
  return {
    session_id: sessionId,
    repository_id: authority.source_repository_id || null,
    allow_global: scope.kind === 'global',
    memory_repository_id: authority.source_memory_repository_id || null,
  };
}

// The active note a `correct` supersedes, or null. The row's own metadata is re-checked here (the
// writer re-verifies canonically on commit, so this is a plausibility gate, not the authority).
function _activeTarget(db, scope, key) {
  const row = db.prepare(ACTIVE_TARGET_SQL).get(scope.kind, scope.id, key);
  if (!row) return null;
  const meta = _parseMetadata(row.metadata_json);
  const am = meta && meta.agent_memory;
  if (!_isPlainObject(am) || am.scope_verified !== true) return null;
  const rowScope = _isPlainObject(am.scope) ? am.scope : null;
  if (!rowScope || rowScope.kind !== scope.kind || rowScope.id !== scope.id) return null;
  if (_str(am.key) !== key) return null;
  const revision = Number(am.revision);
  if (!Number.isFinite(revision) || revision <= 0) return null;
  return { id: String(row.id), revision: Math.floor(revision) };
}

/**
 * Plan the durable-capture operations for one think tick. Read-only; async only because each
 * candidate's ACTUAL source authority is resolved through the injected CTM resolver.
 *
 * @param {object} input
 * @param {() => object} input.getDb             the brain handle to read (never migrated here)
 * @param {Array} input.candidates               parser-accepted candidates
 * @param {(sessionId: string, opts?: object) => Promise<object>} input.resolveScope CTM live scope
 * @param {(candidate: object) => (string|null)} [input.sessionOf] optional batch session resolver;
 *        when supplied it must AGREE with the actual row's session and never replaces it
 * @returns {Promise<{ operations: Array, rejected: Array<{reason: string}>, deferredSourceIds: string[], captured: number }>}
 */
async function planAgentMemoryCapture({
  getDb,
  candidates,
  resolveScope,
  sessionOf,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxUniqueSources = MAX_UNIQUE_SOURCES,
} = {}) {
  const list = (Array.isArray(candidates) ? candidates : []).slice(0, MAX_OPERATIONS);
  const operations = [];
  const rejected = [];
  const deferredSourceIds = [];
  if (!list.length) return { operations, rejected, deferredSourceIds, captured: 0 };
  const db = getDb();
  const resolve = typeof resolveScope === 'function' ? resolveScope : null;
  const batchSessionFor = typeof sessionOf === 'function' ? sessionOf : null;

  // The source ids the caller must keep OUT of the done set this tick. A Set keeps the report
  // bounded and duplicate-free; the ids themselves are in-process identifiers, never serialized
  // into a diagnostic count, log line or refusal.
  const deferred = new Set();
  const deferSource = (candidate) => {
    const sourceId = candidate && _str(candidate.source_id);
    if (!sourceId || deferred.has(sourceId)) return;
    deferred.add(sourceId);
    deferredSourceIds.push(sourceId);
  };

  // PASS 1 — re-prove every candidate against the ACTUAL stored row. Purely local: a source that
  // changed between parse and plan never reaches the resolver at all.
  const prepared = [];
  const uniqueSources = [];
  const seenMemo = new Set();
  for (const candidate of list) {
    const sourceId = _str(candidate && candidate.source_id);
    if (!sourceId) {
      rejected.push({ reason: 'source_id_invalid' });
      continue;
    }
    const source = _readActualSource(db, sourceId);
    if (!source.ok) {
      rejected.push({ reason: source.reason });
      // A store-level read failure is transient (retried through the bounded attempt ledger); every
      // other source refusal is permanent — the stored row is what it is.
      if (source.reason === 'source_read_failed') deferSource(candidate);
      continue;
    }
    if (batchSessionFor && _str(batchSessionFor(candidate)) !== source.row.session_id) {
      // The caller's batch hint disagrees with the ACTUAL row: the row wins, and the disagreement is
      // a typed refusal rather than a silent preference for either.
      rejected.push({ reason: 'source_session_mismatch' });
      continue;
    }
    const actual = _actualProof(source);
    if (!_proofUnchanged(candidate.proof, actual)) {
      rejected.push({ reason: 'source_proof_changed' });
      continue;
    }
    const note = {
      key: candidate.key,
      type: candidate.kind,
      summary: candidate.summary,
      body: candidate.body,
      why: candidate.why === undefined ? null : candidate.why,
      how_to_apply: candidate.how_to_apply === undefined ? null : candidate.how_to_apply,
    };
    const fidelity = _revalidate(source, candidate.faithfulness, note, candidate.scope_hint);
    if (!fidelity.ok) {
      rejected.push({ reason: fidelity.reason });
      continue;
    }
    // The shared guard's own verdict is the only surviving reach evidence — never the record's claim.
    const reachCheck = fidelity.reachCheck;
    const memoKey = `${source.row.session_id}\u0000${source.key}\u0000${source.authority.binding.source_revision}`;
    if (!seenMemo.has(memoKey)) {
      seenMemo.add(memoKey);
      uniqueSources.push({
        memoKey,
        sessionId: source.row.session_id,
        sourceKey: source.key,
        sourceRevision: source.authority.binding.source_revision,
        expected: {
          source_key: source.key,
          source_revision: source.authority.binding.source_revision,
          origin_id: source.authority.origin.origin_id,
          binding_revision: source.authority.binding_revision,
          authority_revision: source.authority.origin.authority_revision,
          source_process_generation: source.authority.origin.process_generation,
          source_provider_session_id: _orNull(source.authority.binding.provider_session_id),
          source_repository_id: _orNull(source.authority.origin.source_repository_id),
          source_memory_repository_id: _orNull(source.authority.origin.source_memory_repository_id),
        },
      });
    }
    prepared.push({ candidate, source, reachCheck, memoKey });
  }

  // PASS 2 — ONE resolution per unique ACTUAL source (bounded), sequentially.
  const { outcomes } = resolve
    ? await _resolveSources({ sources: uniqueSources, resolveScope: resolve, timeoutMs, maxUniqueSources })
    : { outcomes: new Map() };

  // PASS 3 — build the plain-data operations. Reach/actor come from the nested source authority; the
  // session scope is the ACTUAL source root, never the live caller's.
  for (const { candidate, source, reachCheck, memoKey } of prepared) {
    const outcome = resolve ? outcomes.get(memoKey) : null;
    if (!outcome || outcome.disposition === 'deferred') {
      rejected.push({ reason: outcome ? outcome.reason : TRANSIENT_SCOPE_REASON });
      deferSource(candidate);
      continue;
    }
    if (outcome.disposition === 'refused') {
      // Permanent: no operation, no deferral — retrying the same source can only refuse again.
      rejected.push({ reason: outcome.reason });
      continue;
    }
    const scopeFromProof = _scopeFor(candidate, outcome.live.session_id, outcome.authority, reachCheck);
    if (!scopeFromProof.ok) {
      rejected.push({ reason: scopeFromProof.reason });
      if (scopeFromProof.defer) deferSource(candidate);
      continue;
    }
    const scope = scopeFromProof.scope;
    const note = {
      key: candidate.key,
      type: candidate.kind,
      summary: candidate.summary,
      body: candidate.body,
      why: candidate.why === undefined ? null : candidate.why,
      how_to_apply: candidate.how_to_apply === undefined ? null : candidate.how_to_apply,
      qualifiers: Array.isArray(candidate.qualifiers) ? [...candidate.qualifiers] : [],
      scope,
    };
    // The reference carries the MINIMAL expected authority snapshot — only the three
    // proof axes, read from the validated stored source — so the write door can refuse a source that
    // was REBOUND between planning and writing even though its text is byte-identical. The raw
    // envelope (custody, positions, provider, root) is deliberately NOT shipped; nothing else crosses.
    const evidence = [{
      source_id: candidate.source_id,
      revision: hashSourceContent(source.content),
      role: 'user',
      quote: candidate.quote,
      authority: {
        origin_id: source.authority.origin.origin_id,
        authority_revision: source.authority.origin.authority_revision,
        binding_revision: source.authority.binding_revision,
      },
    }];
    const operation = {
      note,
      evidence,
      context: _operationContext(source.row.session_id, outcome.authority, scope),
      faithfulness: candidate.faithfulness,
    };
    if (candidate.action === 'correct') {
      const target = _activeTarget(db, scope, candidate.key);
      if (!target) {
        // A correction with no active same-key row is refused, never turned into an ADD: the note
        // could otherwise be created twice by a retried batch.
        rejected.push({ reason: 'correction_target_missing' });
        continue;
      }
      operations.push({
        action: 'correct', id: target.id, expected_revision: target.revision, ...operation,
      });
      continue;
    }
    operations.push({ action: 'remember', ...operation });
  }
  return { operations, rejected, deferredSourceIds, captured: operations.length };
}

module.exports = {
  planAgentMemoryCapture,
  GLOBAL_SCOPE_ID,
  MAX_UNIQUE_SOURCES,
  MAX_OPERATIONS,
  DEFAULT_TIMEOUT_MS,
  PERMANENT_SCOPE_REFUSALS,
  TRANSIENT_SCOPE_REASON,
  REPOSITORY_UNRESOLVED,
  PROOF_FIELDS,
};
