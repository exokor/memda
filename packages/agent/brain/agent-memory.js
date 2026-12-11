'use strict';

// Scoped readable notes.
//
// A "note" is ONE existing `knowledge` row — there is no second database. The short triple
// (subject/predicate/object) indexes the note; the readable body, rationale, application
// conditions, scope and evidence live in `metadata_json.agent_memory`:
//
//   { version:1, type, kind, key, summary, body, why, how_to_apply,
//     scope: { kind: 'session'|'repository'|'global', id },
//     evidence: [{ source_id, revision, role:'user', quote, authority? }],
//     revision, policy_version:3, scope_verified:true,
//     fidelity: {...v1...}, assertion_fingerprint }
//   (`version` is the container schema, unchanged; `policy_version` is the capture policy a new note
//   is written under — a policy-1 row predates it and is omitted from automatic recall until a
//   trusted correction re-records it.)
//
// WRITE FIDELITY. Every new note is validated INSIDE this owner transaction
// against the ACTUAL resolved source content through the shared closed quote contract: the body must be
// a complete contiguous paragraph assertion of a cited source, the summary and optional
// application/reason/qualifiers must be literal subspans of it, and at least one cited reference's own
// quote must be exactly that assertion. Nothing is written until that passes, so a paraphrase, a
// clipped condition or an invented rationale is REFUSED (`assertion_content_mismatch`, or the shared
// contract's own fixed reason) rather than stored, and never silently downgraded. Only a validated
// write carries `policy_version:3`; the validated v1 fidelity record and the shared assertion
// fingerprint are stored beside it, and a projection reference keeps its validated authority snapshot
// (origin_id/authority_revision/binding_revision) instead of being stripped.
//
// `type` is the memory kind (preference|decision|procedure|project|reference, plus the
// compatibility alias `fact`); `kind` repeats it because the serialized example uses
// `kind`, and readers accept either. The legacy triple's `category` is derived from the kind.
//
// The trusted caller identity is `context` ({ session_id, repository_id?, memory_repository_id?,
// allow_global? }) and is NEVER a public MCP argument: a note's scope is only accepted when it matches
// one of the EXACT repository identities that identity proves (portable, then local), and
// the scope id becomes the row's `subject` so the write path can find the note's history by index
// (subject = trusted scope id, predicate = note key) without scanning legacy rows.
//
// Everything the store may return as a note is re-verified on the way back in: metadata must be a
// JSON object (never an array or a bare scalar), carry `agent_memory.scope_verified === true`, and
// its scope/key must match the lookup. Unverified or malformed rows are not notes at all.
//
// Lifecycle (statuses reused from knowledge):
//   remember -> new active row (revision 1); an identical replay is a no-op; a changed body on an
//               existing active key refuses `revision_required` (use `correct`)
//   correct  -> optimistic: requires the current id + expected_revision, refuses `stale_revision`,
//               inserts a successor and supersedes the prior row in ONE transaction. A replay
//               against the row it superseded, carrying identical successor content+evidence, is a
//               no-op that returns the successor id; any other edit against an old revision stays a
//               stale-revision refusal.
//   forget   -> requires expected_revision and a bounded reason, marks the row `retracted` and
//               records the suppressed source revisions; a same-revision replay is idempotent. A
//               later remember/correct that would re-introduce suppressed evidence is refused,
//               never silently resurrected.
//
// Evidence is bound to the trusted caller: a session cannot cite another session's projection just
// by knowing its stable key (cross-session evidence needs a later trusted resolver). Writes whose
// prose trips the store's existing restricted-host rule detector are refused outright
// (`restricted_rule_prose`) rather than stored redacted — the raw source row keeps the verbatim
// record, and no restricted host is ever echoed into the note or into a refusal.
//
// Everything a mutation touches runs inside ONE immediate transaction on the caller's (owner)
// connection. This module performs no initialization/migration and edits no other file; it is
// instantiated lazily by loops/brain-custom-writes.js from the existing brain exports.

const { createEvidenceResolver, hashSourceContent, PROJECTION_PREFIX } = require('./agent-memory-evidence');
const {
  validateWriteFidelity, storedAuthoritySnapshot,
} = require('./agent-memory-write-fidelity');
const {
  createAssertionEquivalences, createProvenanceWriter, mergeOccurrences, PROVENANCE_FAILED,
} = require('./agent-memory-assertions');
// Integration: the ONE pure definition of the repository IDs one trusted identity
// may reach. The write door, the explicit-read path and the recall SQL/JS twins all read THIS set.
const { repositoryIdEligible } = require('@memda/shared/agent-memory-scoped-repositories');
const { isCtmOriginProjection, registerProjectionArtifact } = require('../memory/projection-artifacts');
// The `writing` and
// `routing` rule types keep their own rules in their own module (this file is near its size cap), and
// the pure stored-note readers the door shares with the read path — `storedFidelityRecord`,
// `isBasisProved` and the identity canonicalizer `canonicalJson` — were extracted there too.
const {
  WRITING_TYPE, validateWritingNote, writingRulesEnabled, statedProof, sameStatedRule,
  ROUTING_TYPE, routingDoorNote, routingProof,
  storedFidelityRecord, isBasisProved, canonicalJson,
} = require('./agent-memory-writing');
// The `claim` note type's
// contract, its door pieces and the domain registry live in their own module (this file is near its
// size cap); the full explanation lives there.
const {
  CLAIM_TYPE, CLAIM_OVERLAY_FIELDS, validateClaimDoorNote, claimWriteContext, claimStatedProof,
  isLearnedClaim,
} = require('./agent-memory-claims');

const AGENT_MEMORY_KEY = 'agent_memory';
const EXTRACTION_METHOD = 'agent-memory';
// The container SCHEMA version of `metadata_json.agent_memory` — unchanged by the capture-policy
// change, so every existing reader keeps working.
const CONTAINER_VERSION = 1;
// The CAPTURE POLICY version a new canonical note is written under (raised
// to 3 by the write-door fidelity contract). It records WHICH capture rules produced the note: policy 1 rows predate the
// verified-authority/reuse-classification path and policy 2 rows predate the write-door fidelity check,
// so automatic recall requires policy >= 3 (brain/knowledge-search.js) while explicit
// read/correct/forget/history keep working on every policy version. ONLY a write that passed the
// write-door fidelity check in this transaction is stamped 3.
const POLICY_VERSION = 3;
const GLOBAL_SCOPE_ID = 'owner';
const MAX_KEY = 200;
const MAX_SUMMARY = 200;
const MAX_BODY = 8000;
const MAX_RATIONALE = 2000;
const MAX_REASON = 2000;
const LIST_LIMIT_MAX = 100;
// Per-key history scan bound. The query orders active/retracted rows FIRST, so a key with a
// thousand superseded revisions still yields the row that decides the write.
const HISTORY_LIMIT = 25;

// MemoryKind -> the existing knowledge.category contract (brain/knowledge-categories.js). The
// note's own `kind`/`type` stays authoritative for readers; `category` only has to be one of the
// legacy triple's valid values. `fact` is kept as a compatibility alias for `project`.
const TYPE_CATEGORY = {
  preference: 'preference',
  decision: 'decision',
  procedure: 'technical',
  project: 'work',
  reference: 'work',
  fact: 'work',
  // A writing rule is a preference-shaped knowledge row. Its scope is ALWAYS global/owner and
  // it is validated by brain/agent-memory-writing.js, not by the generic note rules.
  writing: 'preference',
  // A routing rule is preference-shaped too (which model fits which lane job); its scope is
  // global/owner or one ticket and it is validated by brain/agent-memory-writing.js.
  routing: 'preference',
  // A claim — a general statement of guidance with its proof — is technical knowledge. Its
  // scope is ALWAYS global/owner and it is validated by brain/agent-memory-claims.js.
  claim: 'technical',
};
const SCOPE_KINDS = new Set(['session', 'repository', 'global']);
const ACTIONS = new Set(['remember', 'correct', 'forget']);
// Explicit status filter for the bounded source lookup: 'all' means "no status predicate".
const LIST_STATUSES = new Set(['active', 'superseded', 'retracted', 'disputed', 'all']);
// The native file sources a `memory-file` row may belong to. A row written before the second source
// existed carries no metadata.source at all: only Claude Code used this path then, so a missing
// namespace reads as claude-memory and is NEVER matched as Codex memory.
const SOURCE_NAMESPACES = new Set(['claude-memory', 'codex-memory']);
const SOURCE_NAMESPACE_EXPR = "COALESCE(json_extract(metadata_json,'$.source'), 'claude-memory')";

// Caller input must be an actual string: no String(object) coercion, ever.
function _strict(value) {
  return typeof value === 'string' ? value : null;
}

// Stored metadata is read for output only; a non-string simply renders as ''.
function _s(value) {
  return typeof value === 'string' ? value : '';
}

// Metadata is caller/legacy data: unparsable JSON or a JSON array must never throw and is never a
// note container ("unknown/malformed metadata is never eligible").
function _parseMetadata(raw) {
  if (raw && typeof raw === 'object') return Array.isArray(raw) ? null : raw;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // expected: malformed legacy metadata -> row is not an agent-memory note
  }
}

// The row is a note only when its metadata block is an object, scope-VERIFIED, and shaped like a
// note (string key/scope). Everything below the write API goes through here, so an unverified or
// malformed row can never be read, corrected, forgotten, or mistaken for write history.
function _agentMemory(row) {
  if (!row) return null;
  const meta = _parseMetadata(row.metadata_json);
  const am = meta && meta[AGENT_MEMORY_KEY];
  if (!am || typeof am !== 'object' || Array.isArray(am)) return null;
  if (am.scope_verified !== true) return null;
  if (!_s(am.key)) return null;
  const scope = _scope(am);
  if (!SCOPE_KINDS.has(scope.kind) || !scope.id) return null;
  return am;
}

function _scope(am) {
  const scope = am && typeof am === 'object' ? am.scope : null;
  const kind = scope && typeof scope === 'object' && !Array.isArray(scope) ? _s(scope.kind) : '';
  const id = scope && typeof scope === 'object' && !Array.isArray(scope) ? _s(scope.id) : '';
  return { kind, id };
}

// The note's canonical kind, accepting the `kind` alias for `type`.
function _noteKind(am) {
  return _s(am && am.type) || _s(am && am.kind);
}

function _revisionOf(am) {
  const n = Number(am && am.revision);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
}

// The capture policy a stored note was written under, or null when the field is absent OR malformed.
// STRICT: only a positive safe INTEGER counts — a numeric string, a float or a negative is not a
// policy any writer produced, and coercing it would let a malformed row read as verified. Only
// AUTOMATIC eligibility reads it; explicit read/correct/forget never refuse for it.
function _policyVersionOf(am) {
  const value = am && am.policy_version;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function _refuse(reason) {
  return { ok: false, changed: false, reason: String(reason) };
}

function _validateContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return null;
  const sessionId = _strict(context.session_id);
  if (!sessionId || !sessionId.trim()) return null;
  const repositoryId = _strict(context.repository_id);
  // Integration: the SEPARATE nullable PORTABLE repository axis. It is the
  // same strict shape rule as the local one (a non-string, blank, padded or control-bearing value is
  // not an identity) and it is only ever the value CTM's authenticated scope answer carried — never an
  // MCP argument. It stays a DISTINCT axis: it is not copied from, nor into, `repository_id`.
  const memoryRepositoryId = _strict(context.memory_repository_id);
  // The stated claims this write replaces, by id (checked by claimWriteContext, not trusted).
  const supersedes = context.supersedes === undefined ? [] : context.supersedes;
  if (!Array.isArray(supersedes) || supersedes.length > 16 || !supersedes.every((id) => typeof id === 'string' && id.trim())) return null;
  return {
    session_id: sessionId.trim(),
    supersedes: supersedes.map((id) => id.trim()),
    repository_id: repositoryId && repositoryId.trim() ? repositoryId.trim() : null,
    memory_repository_id: memoryRepositoryId && memoryRepositoryId.trim() ? memoryRepositoryId.trim() : null,
    // The caller CLASS — "this read is served FOR another machine". It is set
    // by ONE place only, the wire dispatcher's own member identity
    // (memory/population-storage-reads.js#_agentMemoryIdentity), is never parsed from a request field,
    // and defaults to `false`: every local caller keeps today's behaviour exactly. It is carried as
    // context DATA so the native reader can decide the stamped-replica rule without ambient state.
    remote_caller: context.remote_caller === true,
    allow_global: context.allow_global === true,
    // The TRUSTED native binding rides with the identity. It is only ever the object CTM put in
    // the authenticated scope answer (never an MCP argument), and the native reader re-proves the raw
    // file on every read, so this is a locator hint — never authority.
    native_memory: context.native_memory && typeof context.native_memory === 'object' ? context.native_memory : null,
    // The writer a `writing` note claims to come from. It is an
    // IN-PROCESS marker the store's own callers set (the tool and the scheduled job), never an MCP
    // argument: a summarized writing rule is refused unless the context says `writing-rules-job`. No
    // other note type reads it.
    writer: typeof context.writer === 'string' && context.writer.trim() ? context.writer.trim() : null,
  };
}

function _nativeContext(ctx) {
  // The native RAW-FILE proof is LOCAL-ONLY by construction — a native file binding is
  // proved against this machine's own checkout, so the local axis plus the trusted binding are what
  // that proof is decided on.
  //
  // The caller's PORTABLE axis and caller class are forwarded beside them
  // as DATA, because the STAMPED-replica decision needs them (brain/agent-memory-native.js dispatches on
  // `remote_caller` and matches `native_proof.memory_repository_id` against `memory_repository_id`). This
  // does NOT widen the raw-file proof: validateNativeRow and its binding match read only `repository_id`
  // and `native_memory`, so a portable identity still cannot reach any machine's raw files — it can only
  // authorise a row whose stamp another machine wrote.
  return {
    session_id: ctx.session_id,
    repository_id: ctx.repository_id,
    memory_repository_id: ctx.memory_repository_id,
    remote_caller: ctx.remote_caller === true,
    allow_global: ctx.allow_global,
    native_memory: ctx.native_memory,
  };
}

// A stored note is readable/writable by this caller only when its verified scope matches the
// trusted identity. `global` requires the caller's explicit allow_global grant.
function _scopeEligible(scope, context) {
  if (!scope || !SCOPE_KINDS.has(scope.kind) || !scope.id) return false;
  if (scope.kind === 'session') return scope.id === context.session_id;
  // A repository-scoped row is eligible through EITHER exact proved identity — the
  // portable one, or this machine's local one. Membership is exact (shared/agent-memory-scoped-
  // repositories.js): no alias, prefix, basename or path normalization, and no third candidate.
  if (scope.kind === 'repository') return repositoryIdEligible(scope.id, context);
  return scope.id === GLOBAL_SCOPE_ID && context.allow_global === true;
}

// Validate a caller note and bind its scope to the trusted context. Returns
// { ok:true, note } | { ok:false, reason }. Every field must be the declared type — no coercion,
// no silent truncation.
function _validateNote(note, context) {
  if (!note || typeof note !== 'object' || Array.isArray(note)) return { ok: false, reason: 'invalid_note' };
  const rawKey = _strict(note.key);
  const rawType = _strict(note.type) ?? _strict(note.kind);
  const summary = _strict(note.summary);
  const body = _strict(note.body);
  const rawWhy = note.why === null || note.why === undefined ? null : _strict(note.why);
  const rawHow = note.how_to_apply === null || note.how_to_apply === undefined ? null : _strict(note.how_to_apply);
  if (rawWhy === null && note.why !== null && note.why !== undefined) return { ok: false, reason: 'invalid_why' };
  if (rawHow === null && note.how_to_apply !== null && note.how_to_apply !== undefined) {
    return { ok: false, reason: 'invalid_how_to_apply' };
  }

  const key = rawKey === null ? '' : rawKey.trim();
  if (!key || key.length > MAX_KEY) return { ok: false, reason: 'invalid_key' };
  if (rawType === null || !Object.prototype.hasOwnProperty.call(TYPE_CATEGORY, rawType)) {
    return { ok: false, reason: 'invalid_type' };
  }
  if (summary === null || !summary.trim() || summary.length > MAX_SUMMARY) {
    return { ok: false, reason: 'invalid_summary' };
  }
  if (body === null || !body.trim() || body.length > MAX_BODY) return { ok: false, reason: 'invalid_body' };
  if (rawWhy !== null && rawWhy.length > MAX_RATIONALE) return { ok: false, reason: 'invalid_why' };
  if (rawHow !== null && rawHow.length > MAX_RATIONALE) return { ok: false, reason: 'invalid_how_to_apply' };

  // The `writing` type is validated by its OWN module. The
  // door sets the scope to global/owner itself and refuses any other scope (`invalid_scope`); the
  // generic `allow_global` refusal deliberately does NOT apply to it. With the flag off the type is
  // refused HERE, at the door, with the same reason an unknown type gets.
  if (rawType === WRITING_TYPE) {
    if (!writingRulesEnabled()) return { ok: false, reason: 'invalid_type' };
    const writing = validateWritingNote({
      key,
      summary,
      body,
      why: rawWhy,
      how_to_apply: rawHow,
      scope: note.scope,
      applies_to: note.applies_to,
      origin: note.origin,
      basis: note.basis,
    }, context);
    if (!writing.ok) return { ok: false, reason: writing.reason };
    return {
      ok: true,
      note: {
        key,
        type: rawType,
        summary,
        body,
        why: rawWhy,
        how_to_apply: rawHow,
        scope: writing.scope,
        applies_to: writing.applies_to,
        origin: writing.origin,
        basis: writing.basis,
      },
    };
  }

  // The `routing` type is validated by its OWN module too — the
  // branch itself lives there with the rest of the type's rules (this module sits at its size cap), so
  // the door keeps only the call site. The rule's scope is set by `validateRoutingNote` (global/owner
  // or the named ticket), so the generic `allow_global` refusal deliberately does NOT apply. With the
  // flag off the type is refused HERE, at the door, with the same reason an unknown type gets.
  if (rawType === ROUTING_TYPE) return routingDoorNote(note, { key, summary, body }, context);
  // The `claim` type is validated by its own module (see validateClaimDoorNote there).
  if (rawType === CLAIM_TYPE) {
    return validateClaimDoorNote({
      key, summary, body, why: rawWhy, how_to_apply: rawHow, note,
    }, context);
  }

  const scope = note.scope;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return { ok: false, reason: 'invalid_scope' };
  const kind = _strict(scope.kind);
  const id = _strict(scope.id);
  if (kind === null || id === null || !id.trim()) return { ok: false, reason: 'invalid_scope' };
  const scopeId = id.trim();
  if (!SCOPE_KINDS.has(kind) || !scopeId) return { ok: false, reason: 'invalid_scope' };
  // Trusted-identity binding: a caller may only write the scope its context proves.
  if (kind === 'session' && scopeId !== context.session_id) return { ok: false, reason: 'scope_not_permitted' };
  // The eligible set is BOTH exact proved axes (portable first, then local), via the
  // one shared membership helper. A supplied foreign scope — including the other axis's own value in a
  // different repository — is still refused here.
  if (kind === 'repository' && !repositoryIdEligible(scopeId, context)) {
    return { ok: false, reason: 'scope_not_permitted' };
  }
  if (kind === 'global' && (scopeId !== GLOBAL_SCOPE_ID || context.allow_global !== true)) {
    return { ok: false, reason: 'scope_not_permitted' };
  }
  return {
    ok: true,
    note: { key, type: rawType, summary, body, why: rawWhy, how_to_apply: rawHow, scope: { kind, id: scopeId } },
  };
}

// A `correct` whose payload OMITS `note.scope` is resolved by the ACTUAL TARGET
// ROW, not by the caller's tool layer. The tool layer cannot know whether the id names a canonical
// note (whose scope is the portable identity) or an imported NATIVE document (whose eligibility is
// this machine's LOCAL scope), so defaulting there would silently pick the wrong axis. By the time
// this runs, the owner has already read the row and proved `scope` eligible, so `scope` IS the actual
// target's own verified scope — the canonical row's stored scope, or the native LOCAL scope.
//
// A SUPPLIED scope is left exactly as the caller sent it: it still has to pass `_validateNote`'s
// trusted-identity binding, so a foreign scope is refused rather than quietly replaced.
function _withTargetScope(note, scope) {
  if (!note || typeof note !== 'object' || Array.isArray(note)) return note;
  if (note.scope !== null && note.scope !== undefined) return note;
  if (!scope || !SCOPE_KINDS.has(scope.kind) || !scope.id) return note;
  return { ...note, scope: { kind: scope.kind, id: scope.id } };
}

// The write history for one (verified scope kind/id, key).
function _historyByScopeKey(db, scope, key) {
  const order = "ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'retracted' THEN 1 ELSE 2 END, rowid DESC";
  const collect = (rows) => {
    const out = [];
    for (const row of rows) {
      const am = _agentMemory(row);
      if (!am) continue;
      const rowScope = _scope(am);
      if (rowScope.kind !== scope.kind || rowScope.id !== scope.id) continue;
      if (_s(am.key) !== key) continue;
      out.push({ row, am });
    }
    return out;
  };

  // Both queries are guarded (JSON validity + scope_verified), scope-filtered and BOUNDED in SQL
  // BEFORE the LIMIT, and both order active/retracted rows ahead of the rest so a long superseded
  // tail can never hide the row that decides the write. The first query uses the indexed triple
  // (subject = trusted scope id, predicate = key); the second only runs when it finds nothing and
  // matches the note's own metadata identity, which keeps replay idempotent for rows written before
  // that triple existed.
  const INDEXED_SQL = `SELECT * FROM knowledge WHERE extraction_method = ? AND subject = ? AND predicate = ?`
    + " AND json_valid(metadata_json)"
    + " AND json_extract(metadata_json,'$.agent_memory.scope_verified') = 1"
    + " AND json_extract(metadata_json,'$.agent_memory.scope.kind') = ?"
    + " AND json_extract(metadata_json,'$.agent_memory.scope.id') = ?";
  const IDENTITY_SQL = `SELECT * FROM knowledge WHERE extraction_method = ?`
    + " AND json_valid(metadata_json)"
    + " AND json_extract(metadata_json,'$.agent_memory.scope_verified') = 1"
    + " AND json_extract(metadata_json,'$.agent_memory.scope.kind') = ?"
    + " AND json_extract(metadata_json,'$.agent_memory.scope.id') = ?"
    + " AND json_extract(metadata_json,'$.agent_memory.key') = ?";

  const indexed = collect(db.prepare(`${INDEXED_SQL} ${order} LIMIT ?`)
    .all(EXTRACTION_METHOD, scope.id, key, scope.kind, scope.id, HISTORY_LIMIT));
  if (indexed.length) return indexed;
  return collect(db.prepare(`${IDENTITY_SQL} ${order} LIMIT ?`)
    .all(EXTRACTION_METHOD, scope.kind, scope.id, key, HISTORY_LIMIT));
}

// Canonical form of an evidence list, used only for equality: a sorted array of five-string tuples
// serialized with JSON.stringify. No delimiter is ever composed, so a source id / quote containing
// NUL or any other separator character cannot make two DIFFERENT reference lists compare equal.
//
// The fifth element is the projection's validated AUTHORITY SNAPSHOT (or '' for a source with no
// custody): custody can change while the text stays byte-identical, and a rebound proof must not make
// two materially different writes compare equal.
function _evidenceKey(list) {
  const tuples = (Array.isArray(list) ? list : []).map((e) => [
    _s(e && e.source_id), _s(e && e.role), _s(e && e.revision), _s(e && e.quote),
    _authorityKey(e && e.authority),
  ]);
  tuples.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return JSON.stringify(tuples);
}

// One reference's authority snapshot as a comparison string. A malformed or absent snapshot is '',
// which is exactly the identity of a legacy reference.
function _authorityKey(authority) {
  const snapshot = storedAuthoritySnapshot({ authority });
  if (snapshot === null) return '';
  return [snapshot.origin_id, snapshot.authority_revision, snapshot.binding_revision].join('\u0000');
}

// The validated v1 fidelity record reader (`storedFidelityRecord`), the basis-proof predicate
// (`isBasisProved`) and the identity canonicalizer (`canonicalJson`) live in
// brain/agent-memory-writing.js (this file is at its 1500-line cap) and are imported above.

// One `claim` overlay field as stored — a string stays a string, a plain object stays an
// object, anything else (including `undefined`) reads as null rather than a half-read value. Used by
// `readAgentMemory` to copy the overlay (CLAIM_OVERLAY_FIELDS) onto the readable note.
function _claimOverlayValue(value) {
  if (typeof value === 'string') return value;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

// One stored evidence reference, bounded and read-only: the four quoted fields plus the validated
// projection authority snapshot when the row carries one (a legacy reference simply has none, so a
// later `resolveEvidenceAuthority` reports it as `legacy` rather than as re-validated).
function _readEvidence(ref) {
  const read = {
    source_id: _s(ref && ref.source_id),
    revision: _s(ref && ref.revision),
    role: _s(ref && ref.role),
    quote: _s(ref && ref.quote),
  };
  const snapshot = storedAuthoritySnapshot(ref);
  if (snapshot !== null) read.authority = snapshot;
  return read;
}

// `isLearnedClaim` (a claim proved by its own basis, not a quotation) is imported; see
// agent-memory-claims.js for why such a claim skips the evidence/fidelity/equivalence steps.

// "the same note" = identical readable content + identical evidence references. Replay of this
// must not write, confirm, or inflate any counter.
function _sameNote(am, note, evidence) {
  if (_noteKind(am) !== note.type || _s(am.key) !== note.key) return false;
  if (_s(am.summary) !== note.summary || _s(am.body) !== note.body) return false;
  const why = am.why === undefined ? null : am.why;
  const how = am.how_to_apply === undefined ? null : am.how_to_apply;
  if (why !== note.why) return false;
  if (how !== note.how_to_apply) return false;
  // A writing rule is proved by its `basis`, so a note whose text matches but whose
  // numbers moved is NOT the same note -- the correction must be applied rather than replayed as a
  // silent no-op that leaves the stored numbers stale. Other note types ignore `basis` as before.
  if (note.type === WRITING_TYPE
    && canonicalJson(am.basis === undefined ? null : am.basis)
      !== canonicalJson(note.basis === undefined ? null : note.basis)) return false;
  // The same rule for a routing rule — its `routing` payload is its
  // revision input, so a note whose text matches but whose slots moved is a new revision, not a replay.
  // A stated rule's replay is its key anyway (`sameStatedRule`), so this bites the job's learned rows.
  if (note.type === ROUTING_TYPE
    && canonicalJson(am.routing === undefined ? null : am.routing)
      !== canonicalJson(note.routing === undefined ? null : note.routing)) return false;
  // A claim's identity is its whole overlay (CLAIM_OVERLAY_FIELDS) — see agent-memory-
  // claims.js — so a note whose readable text matches but whose overlay moved is a revision, not a
  // replay.
  if (note.type === CLAIM_TYPE) {
    for (const field of CLAIM_OVERLAY_FIELDS) {
      if (canonicalJson(am[field] === undefined ? null : am[field])
        !== canonicalJson(note[field] === undefined ? null : note[field])) return false;
    }
  }
  const scope = _scope(am);
  if (scope.kind !== note.scope.kind || scope.id !== note.scope.id) return false;
  return _evidenceKey(am.evidence) === _evidenceKey(evidence);
}

// A retracted note keeps a suppression record. After a forget, a write whose evidence touches a
// suppressed source is refused; the reason names how ("never silently resurrect").
function _suppressionReason(am, evidence) {
  const suppression = am && am.suppression && typeof am.suppression === 'object' && !Array.isArray(am.suppression)
    ? am.suppression : {};
  const pairs = new Set();
  const sourceIds = new Set();
  for (const ref of Array.isArray(suppression.source_revisions) ? suppression.source_revisions : []) {
    if (!ref || typeof ref !== 'object') continue;
    pairs.add(`${_s(ref.source_id)}\u0000${_s(ref.revision)}`);
    sourceIds.add(_s(ref.source_id));
  }
  if (evidence.some((e) => pairs.has(`${e.source_id}\u0000${e.revision}`))) return 'suppressed_source';
  if (evidence.some((e) => sourceIds.has(e.source_id))) return 'source_revision_changed';
  return 'resurrection_not_supported';
}

// ── Re-proving and reusing one supported active equivalent ──────────────────────────────────
//
// These are module-level units that take their collaborators as an explicit environment, so the
// writer's coordination function stays a coordination function. Nothing here trusts a stored hash: the
// whole assertion, scope, fingerprint, v1 fidelity record and ACTUAL source proof of every stored
// reference are re-derived from the stored row, and any failure is `assertion_unverified` — never a
// silent re-use, and never a copy created beside a competing row that cannot be proved.
//
// STORED vs INCOMING citation. A citation being RE-PROVED is not the same
// claim as one being made now, and the two are checked against different roots:
//
//   * INCOMING evidence is the caller's own claim about what may authorize THIS write, so it is bound
//     to the CURRENT caller — `_remember` runs `_bindEvidence(resolved, context, scope)` before the
//     equivalence lookup, so citing another session's projection is still `evidence_session_mismatch`.
//   * STORED evidence was already authorized when the note was written. Re-binding it to whoever
//     happens to be writing NOW would refuse every legitimate repeat of one owner fact in another
//     session of the SAME verified repository (`assertion_unverified`), and would make an existing
//     note whose occurrence set spans two sessions permanently un-revalidatable. So each stored
//     occurrence is bound to ITS OWN resolved source root — the session id comes from the ACTUAL
//     resolved source (`resolveSource`), never from the stored JSON and never from a caller claim —
//     while the SCOPE still has to be reachable by the current caller (`_scopeEligible`) and the
//     repository reach equality is unchanged.
//
// Only a `projection` occurrence carries a source root at all; every other reference keeps the normal
// caller context. `_bindEvidence` itself is deliberately NOT relaxed: the incoming path, the session
// root guard and the repository reach check all keep their exact meaning.
function _revalidateEquivalent(env, candidate, context) {
  const am = candidate.am;
  const scope = _scope(am);
  if (!_scopeEligible(scope, context)) return { ok: false, reason: 'scope_not_permitted' };
  const stored = (Array.isArray(am.evidence) ? am.evidence : []).map((ref) => _readEvidence(ref));
  const reResolved = env.resolver.resolveEvidence(stored);
  if (!reResolved.ok) return { ok: false, reason: 'assertion_unverified' };
  const reBound = _bindStoredOccurrences(env, reResolved.resolved, context, scope);
  if (!reBound.ok) return { ok: false, reason: 'assertion_unverified' };
  const reFidelity = validateWriteFidelity({
    note: {
      body: _s(am.body),
      summary: _s(am.summary),
      why: typeof am.why === 'string' ? am.why : null,
      how_to_apply: typeof am.how_to_apply === 'string' ? am.how_to_apply : null,
    },
    scope,
    sources: reResolved.resolved,
    qualifiers: null,
    faithfulness: am.fidelity,
  });
  if (!reFidelity.ok) return { ok: false, reason: 'assertion_unverified' };
  if (reFidelity.value.assertion_fingerprint !== candidate.fingerprint) {
    return { ok: false, reason: 'assertion_unverified' };
  }
  return { ok: true, stored };
}

// Bind every STORED occurrence to the scope it is being re-proved for, through the SAME guard the
// incoming path uses — one occurrence at a time. A `projection` reference is bound to its OWN resolved
// source session (`ref.sessionId` comes from the actual resolved source, never from stored JSON), so a
// note whose occurrences span several sessions still re-proves; everything else keeps the caller's
// context unchanged. The scope's repository equality and the (unchanged) `_bindEvidence` rules decide
// the rest.
function _bindStoredOccurrences(env, resolved, context, scope) {
  for (const ref of resolved) {
    const binding = ref.kind === 'projection' ? { ...context, session_id: ref.sessionId } : context;
    const bound = env.bindEvidence([ref], binding, scope);
    if (!bound.ok) return bound;
  }
  return { ok: true };
}

// The reused row's ANSWER: an identical occurrence set is a no-op (`changed:false`); otherwise only the
// newly validated occurrences are appended, which is a PROVENANCE-ONLY mutation — the body, key,
// summary, type, fidelity, revision and confirmation counters/timestamps are never touched.
//
// EVERY bounded active candidate is re-proved, not just the one that will be extended: an invalid
// COMPETING active row is a typed refusal (`assertion_unverified`) with zero writes, never a silently
// skipped one — skipping it would leave an unproved second identity standing beside the row this write
// extends. Only once all of them prove out is the earliest (rowid order) reused.
function _reuseEquivalent(env, candidates, resolved, context) {
  let stored = null;
  for (const candidate of candidates) {
    const revalidated = _revalidateEquivalent(env, candidate, context);
    if (!revalidated.ok) return _refuse(revalidated.reason);
    if (stored === null) stored = revalidated.stored;
  }
  const merged = mergeOccurrences({
    stored,
    incoming: resolved.map((ref) => _readEvidence(ref)),
  });
  if (!merged.ok) return _refuse(merged.reason);
  const candidate = candidates[0];
  const am = candidate.am;
  const answer = { ok: true, id: candidate.row.id, revision: _revisionOf(am), status: 'active' };
  if (merged.identical) return { ...answer, changed: false };
  env.provenance.appendOccurrences({ row: candidate.row, am, merged, resolved });
  return { ...answer, changed: true, provenance_only: true };
}

function createAgentMemoryModule({
  getDb,
  insertKnowledge,
  getKnowledge,
  updateKnowledgeStatus,
  registerPromptArtifactProvenance,
  detectRuleHostHygiene,
  nativeReader = require('./agent-memory-native'),
}) {
  const resolver = createEvidenceResolver({ getDb });
  // The bounded indexed exact-assertion equivalence lookup. It is handed THIS module's
  // own stored-note readers (never a second copy of that validation), so "is this row a supported
  // equivalent?" has exactly one implementation.
  const equivalences = createAssertionEquivalences({
    getDb,
    policyVersion: POLICY_VERSION,
    readNote: _agentMemory,
    readScope: _scope,
    readPolicyVersion: _policyVersionOf,
    readFidelity: storedFidelityRecord,
  });
  // The provenance side of a write (registrar dispatch + occurrence application) lives with the
  // assertion-equivalence owner, so the insert path and the merge path share ONE implementation.
  const provenance = createProvenanceWriter({
    getDb,
    readMetadata: _parseMetadata,
    persistedEvidence: _persistedEvidence,
    isCtmOriginProjection,
    registerProjectionArtifact,
    registerPromptArtifactProvenance,
  });
  // The environment the module-level reuse units read their collaborators from: the SAME
  // evidence resolver, provenance writer and source-binding guard the write door itself uses — never
  // a second copy of any of them.
  const reuseEnv = { resolver, provenance, bindEvidence: _bindEvidence };

  // One persisted reference: bounded, closed, and never carrying the internal source content. A
  // projection reference keeps its validated authority snapshot; a reference with no
  // custody simply has no `authority` field.
  function _persistedEvidence(ref) {
    const persisted = {
      source_id: ref.source_id, revision: ref.revision, role: ref.role, quote: ref.quote,
    };
    const snapshot = storedAuthoritySnapshot(ref);
    if (snapshot !== null) persisted.authority = snapshot;
    return persisted;
  }

  // The write-door fidelity check, run AFTER the note/evidence/binding/hygiene checks and BEFORE any
  // insert, supersession or override. It is the SAME rule for the automatic lane (which ships a
  // plain-data v1 fidelity record) and for an explicit caller (which omits it): the note's readable
  // content is re-derived from the ACTUAL resolved source, so a paraphrase or a clipped condition is
  // refused rather than written under policy 3.
  function _writeFidelity(options, note, resolved) {
    const raw = options && options.note;
    // The lead ruling: a STATED writing rule is proved under its own fixed proof scope
    // (its reach is its surface, declared by the caller — never a phrase in the owner's sentence), so
    // the fingerprint written here is the one the recall path recomputes. The stored row scope is
    // still global/owner. A writing note reaching this function is always `stated` (a summarized one
    // took the basis path).
    if (note.type === WRITING_TYPE) return statedProof(note, resolved);
    // A STATED routing rule is proved the same way under its own fixed ROUTING_PROOF_SCOPE, so the
    // word-for-word check is one implementation for both rule types. A capability/summarized routing
    // rule has no source quotation (its proof is structural, checked in the door) — it never reaches
    // here, and if it did it would carry no fabricated fidelity record.
    if (note.type === ROUTING_TYPE) {
      if (note.origin !== 'stated') return { ok: true, value: { fidelity: null, assertion_fingerprint: null } };
      return routingProof(note, resolved);
    }
    // A STATED claim is proved under its own fixed proof scope too
    // (see claimStatedProof in agent-memory-claims.js); the stored row scope stays global/owner. These
    // are the only types whose proof scope differs from their row scope.
    if (note.type === CLAIM_TYPE) return claimStatedProof(note, resolved);
    return validateWriteFidelity({
      note,
      scope: note.scope,
      sources: resolved,
      // The caller's list is passed through UNCHANGED: the shared contract is the one place that
      // decides whether it is usable, so a malformed list is refused there rather than silently
      // emptied here (an empty list would drop a qualifier the caller actually supplied).
      qualifiers: raw ? raw.qualifiers : null,
      faithfulness: options ? options.faithfulness : null,
    });
  }

  function _insertNote(note, evidence, revision, fidelity) {
    const agentMemory = {
      version: CONTAINER_VERSION,
      type: note.type,
      kind: note.type, // serialized form uses `kind`
      key: note.key,
      summary: note.summary,
      body: note.body,
      why: note.why,
      how_to_apply: note.how_to_apply,
      scope: note.scope,
      evidence: evidence.map((e) => _persistedEvidence(e)),
      revision,
      policy_version: POLICY_VERSION,
      scope_verified: true,
      // The validated v1 fidelity record and the shared assertion identity (scope + whole assertion).
      // A later reader re-validates the record; nothing here dedupes or indexes. A summarized
      // `writing` rule has no word-for-word proof — its basis IS its proof — so both fields
      // are explicitly null rather than carrying a record nothing can re-derive.
      fidelity: fidelity ? fidelity.fidelity : null,
      assertion_fingerprint: fidelity ? fidelity.assertion_fingerprint : null,
    };
    // The type-specific readable fields, written only for a
    // writing rule. `applies_to`/`origin`/`basis` are what the recall projection and the renderer read.
    if (note.type === WRITING_TYPE) {
      agentMemory.applies_to = note.applies_to;
      agentMemory.origin = note.origin;
      agentMemory.basis = note.basis === undefined ? null : note.basis;
    }
    // The type-specific readable fields for a routing rule. The
    // whole `routing` payload is persisted verbatim (the store/projection read it back as-is) plus
    // `origin` and the owner's own `said` words.
    if (note.type === ROUTING_TYPE) {
      agentMemory.routing = note.routing === undefined ? null : note.routing;
      agentMemory.origin = note.origin;
      agentMemory.said = note.said === undefined ? null : note.said;
    }
    // A `claim`'s overlay fields (CLAIM_OVERLAY_FIELDS) are written only for a claim; the
    // validator always defines all seven, so copy them as-is (see agent-memory-claims.js).
    if (note.type === CLAIM_TYPE) {
      for (const field of CLAIM_OVERLAY_FIELDS) {
        agentMemory[field] = note[field] === undefined ? null : note[field];
      }
    }
    // insertKnowledge owns id generation (it always mints its own uuid) — use the id it returns.
    const inserted = insertKnowledge({
      category: TYPE_CATEGORY[note.type],
      subject: note.scope.id,
      predicate: note.key,
      object: note.summary,
      confidence: 0.5,
      source_memory_ids: JSON.stringify(evidence.map((e) => e.source_id)),
      extraction_method: EXTRACTION_METHOD,
      metadata_json: JSON.stringify({ [AGENT_MEMORY_KEY]: agentMemory }),
    });
    const id = inserted && inserted.id;
    if (!id) throw new Error('agent-memory note insert returned no id');
    provenance.register(id, evidence);
    return id;
  }

  // Evidence must be bound to the trusted caller identity: knowing another session's stable key is
  // not permission to cite it. Cross-session/repository evidence needs a later trusted resolver, so
  // it is refused here before anything is written.
  //
  // Two guards, both on PROJECTION references:
  //   * the session root: the source's own root must be the caller's trusted session (unchanged).
  //   * the historical REPOSITORY scope: a `repository`-scoped note may only
  //     cite a source whose validated proof records that SAME repository — the source's memory
  //     repository when it has one, else its source repository — and an UNKNOWN source repository
  //     defers capture rather than falling back to the current checkout. This equality IS the whole
  //     repository reach: no phrase in the assertion grants or withholds it, because a repository
  //     scope hint is a fallible classification, never authority to choose an ID. A source rebound to
  //     another owner journal/repository can carry byte-identical text and still be a different reach,
  //     so the target scope is never persisted under a proof that does not reach it
  //     (`source_scope_changed`). A `global` note has no repository to compare — its reach is proved
  //     by the shared reach guard inside the write door, which still requires the owner's own explicit
  //     literal generalization — and a `session` note keeps its root guard. Nothing here is ever
  //     authorized from a source's own claim about the context.
  function _bindEvidence(resolved, context, scope) {
    const kind = scope && typeof scope.kind === 'string' ? scope.kind : null;
    for (const ref of resolved) {
      if (ref.kind !== 'projection') continue;
      if (ref.sessionId !== context.session_id) return { ok: false, reason: 'evidence_session_mismatch' };
      if (kind !== 'repository') continue;
      const sourceScope = ref.source_scope;
      const historical = sourceScope
        ? (sourceScope.memory_repository_id || sourceScope.repository_id || null)
        : null;
      if (historical === null || historical !== scope.id) {
        return { ok: false, reason: 'source_scope_changed' };
      }
    }
    return { ok: true };
  }

  // The store's OWN restricted-host rule detector decides. A write whose readable prose
  // (summary/body/why/how_to_apply and every verbatim quote) trips it is refused — we never store a
  // redacted guess and never echo the detected host back (the refusal is a fixed reason string; the
  // verbatim text stays only in its source row). A detector that is missing or throws is treated as
  // unavailable, which also refuses: silently skipping the gate is the one option that could leak.
  function _ruleHostGate(note, evidence) {
    if (typeof detectRuleHostHygiene !== 'function') return { ok: false, reason: 'hygiene_unavailable' };
    const prose = [note.summary, note.body, note.why, note.how_to_apply, ...evidence.map((e) => e.quote)]
      .filter((part) => typeof part === 'string' && part)
      .join('\n');
    let found;
    try {
      found = detectRuleHostHygiene({
        category: TYPE_CATEGORY[note.type],
        subject: note.scope.id,
        predicate: note.key,
        object: prose,
        metadata_json: null,
      });
    } catch {
      return { ok: false, reason: 'hygiene_unavailable' }; // expected: detector unavailable -> fail closed
    }
    return found ? { ok: false, reason: 'restricted_rule_prose' } : { ok: true };
  }

  // The bounded indexed equivalence lookup runs behind the SHARED fingerprint over
  // [1, scope.kind, scope.id, whole assertion] (`fidelity.value.assertion_fingerprint`, recomputed in
  // the write door — never a caller hash). An ACTIVE row that carries this fingerprint but fails its
  // own identity proof fails the write closed (`assertion_unverified`) instead of being skipped, so a
  // copy can never be created beside a competing row.
  function _exactEquivalents(scope, assertion, fingerprint) {
    const found = equivalences.find({ scope, assertion, fingerprint });
    if (!found.ok) return found;
    if (found.unsupportedActive) return { ok: false, reason: 'assertion_unverified' };
    return found;
  }

  function _remember(options, context) {
    const validated = _validateNote(options.note, claimWriteContext(options.note, context, getDb()));
    if (!validated.ok) return _refuse(validated.reason);
    const { note } = validated;
    // A rule whose proof is NOT a word-for-word quotation (a SUMMARIZED writing rule's
    // `basis`, a CAPABILITY/SUMMARIZED routing rule's structural check) is proved in the door above,
    // so the evidence, word-for-word fidelity and equivalence steps do not apply to it and its (empty)
    // evidence list is never resolved. A claim's own `basis` (every origin but `stated`)
    // stands in for them in exactly the same way, through `isLearnedClaim`. A STATED rule of either
    // type keeps them exactly as any other note does.
    const quantified = isBasisProved(note) || isLearnedClaim(note);
    const evidence = quantified ? { ok: true, resolved: [] } : resolver.resolveEvidence(options.evidence);
    if (!evidence.ok) return _refuse(evidence.reason);
    const bound = _bindEvidence(evidence.resolved, context, note.scope);
    if (!bound.ok) return _refuse(bound.reason);
    const gate = _ruleHostGate(note, evidence.resolved);
    if (!gate.ok) return _refuse(gate.reason);
    let assertion = null;
    if (!quantified) {
      const fidelity = _writeFidelity(options, note, evidence.resolved);
      if (!fidelity.ok) return _refuse(fidelity.reason);
      // It runs BEFORE the per-key history lookup. A retracted supported equivalent is the
      // owner's own scoped forget: the same assertion can never come back under a new key or from a
      // new source, and that verdict comes from the stored VERSIONED identity, so it does not depend
      // on the old source still being readable. An active supported equivalent is reused (see above).
      //
      // A RULE type (writing or routing) and a `claim` deliberately do NOT run this lookup: their
      // identity is their code-derived key, which already carries their distinguishing slots (the
      // writing surface `writing/chat/stated/...` vs `writing/email/stated/...`; the routing
      // role/model/job or route/tool; the claim's domain — see agent-memory-claims.js), while the
      // shared fingerprint is over the whole assertion alone — so an equivalent hit could retract or
      // reuse the same sentence under a DIFFERENT surface. The per-key history below is its dedupe.
      if (note.type !== WRITING_TYPE && note.type !== ROUTING_TYPE && note.type !== CLAIM_TYPE) {
        const equivalents = _exactEquivalents(note.scope, note.body, fidelity.value.assertion_fingerprint);
        if (!equivalents.ok) return _refuse(equivalents.reason);
        if (equivalents.retracted.length) return _refuse('resurrection_not_supported');
        if (equivalents.active.length) {
          return _reuseEquivalent(reuseEnv, equivalents.active, evidence.resolved, context);
        }
      }
      assertion = fidelity.value;
    }

    const db = getDb();
    const history = _historyByScopeKey(db, note.scope, note.key);
    if (history.length) {
      const active = history.find((r) => r.row.status === 'active');
      if (active) {
        // A REPLAY of a stated writing rule reuses the row whoever the owner said it to — its
        // identity is its key, not the source row it happened to be quoted from — so it is compared
        // without the evidence references.
        if (_sameNote(active.am, note, evidence.resolved) || sameStatedRule(active.am, note)) {
          return { ok: true, id: active.row.id, revision: _revisionOf(active.am), status: 'active', changed: false };
        }
        // A changed body on an existing active key is a correction, not a second note.
        return _refuse('revision_required');
      }
      const retracted = history.find((r) => r.row.status === 'retracted');
      if (retracted) return _refuse(_suppressionReason(retracted.am, evidence.resolved));
      // Superseded/disputed history for this scoped key: never a silent new revision-1 note.
      return _refuse('revision_required');
    }

    const id = _insertNote(note, evidence.resolved, 1, assertion);
    return { ok: true, id, revision: 1, status: 'active', changed: true };
  }

  // The successor of a superseded row, when it is itself an ACTIVE note for the same scope/key. A
  // successor that has since been retracted (`forget` on B) or superseded again (a later C) is not
  // a live revision, so the idempotent replay shortcut below must not fire for it — otherwise a
  // replay would report a forgotten/again-corrected row as `status: 'active'`.
  function _successorOf(row, scope, context) {
    const successorId = _s(row.superseded_by);
    if (!successorId) return null;
    const successorRow = getKnowledge(successorId);
    if (!successorRow || successorRow.extraction_method !== EXTRACTION_METHOD) return null;
    if (successorRow.status !== 'active') return null;
    const am = _agentMemory(successorRow);
    if (!am) return null;
    const successorScope = _scope(am);
    if (successorScope.kind !== scope.kind || successorScope.id !== scope.id) return null;
    if (!_scopeEligible(successorScope, context)) return null;
    return { row: successorRow, am };
  }

  function _correct(options, context) {
    const id = _strict(options.id);
    const rowId = id === null ? '' : id.trim();
    if (!rowId) return _refuse('invalid_id');
    const current = getKnowledge(rowId);
    if (!current) return _refuse('not_found');
    if (current.extraction_method === 'memory-file') return _correctNative(current, options, context);
    if (current.extraction_method !== EXTRACTION_METHOD) return _refuse('not_found');
    const am = _agentMemory(current);
    if (!am) return _refuse('not_found');
    const scope = _scope(am);
    if (!_scopeEligible(scope, context)) return _refuse('scope_not_permitted');
    if (current.status === 'retracted') return _refuse('resurrection_not_supported');
    const isSuperseded = current.status === 'superseded';
    // Only an ACTIVE successor makes the row's chain live; a successor that was since retracted or
    // superseded again means the caller holds a revision the chain has moved past.
    const superseded = isSuperseded ? _successorOf(current, scope, context) : null;
    if (current.status !== 'active' && !superseded) {
      return _refuse(isSuperseded ? 'stale_revision' : 'not_active');
    }

    const expected = Number(options.expected_revision);
    if (!Number.isFinite(expected) || expected !== _revisionOf(am)) return _refuse('stale_revision');

    // An omitted payload scope is filled from the row we just read and proved eligible, so
    // a canonical note whose scope is the PORTABLE identity is corrected without the caller restating
    // it — and a supplied scope is still checked against the trusted identity by `_validateNote`.
    const validated = _validateNote(_withTargetScope(options.note, scope), claimWriteContext(options.note, context, getDb()));
    if (!validated.ok) return _refuse(validated.reason);
    const { note } = validated;
    if (note.key !== _s(am.key)) return _refuse('key_mismatch');
    if (note.scope.kind !== scope.kind || note.scope.id !== scope.id) return _refuse('scope_not_permitted');
    // A basis-proved rule (summarized writing, capability/summarized routing) carries no
    // owner quotation — its proof is what the door already checked — so its evidence is not resolved.
    // A learned claim is the same case (its `basis` is its proof); a stated claim keeps the
    // ordinary steps.
    const evidence = (isBasisProved(note) || isLearnedClaim(note))
      ? { ok: true, resolved: [] }
      : resolver.resolveEvidence(options.evidence);
    if (!evidence.ok) return _refuse(evidence.reason);
    const bound = _bindEvidence(evidence.resolved, context, note.scope);
    if (!bound.ok) return _refuse(bound.reason);
    const gate = _ruleHostGate(note, evidence.resolved);
    if (!gate.ok) return _refuse(gate.reason);
    // The fidelity gate runs BEFORE the replay/no-op branches: a legacy paraphrase is never
    // "upgraded" to policy 3 by an unchanged replay, and a correction can upgrade a legacy body only
    // after the new content was actually proved against the source.
    //
    // For a basis-proved rule the door check above is what stands in for this step (the new
    // revision's numbers must be the ones its own basis holds); a STATED rule of either type is proved
    // exactly like any other note. A learned claim is the writing case.
    let fidelity = null;
    if (!isBasisProved(note) && !isLearnedClaim(note)) {
      const proved = _writeFidelity(options, note, evidence.resolved);
      if (!proved.ok) return _refuse(proved.reason);
      fidelity = proved.value;
    }

    if (superseded) {
      // Replay against the revision the caller last read, which we have already superseded: a
      // request that reproduces the successor exactly is a no-op on that successor. Anything else
      // is an edit against an old revision and stays a stale-revision refusal.
      if (note.key === _s(superseded.am.key) && _sameNote(superseded.am, note, evidence.resolved)) {
        return {
          ok: true,
          id: superseded.row.id,
          revision: _revisionOf(superseded.am),
          status: 'active',
          changed: false,
          superseded_id: rowId,
        };
      }
      return _refuse('stale_revision');
    }
    // A payload identical to the live row is normally a no-op replay. The ONE exception is a row
    // written under an older capture policy: the owner's trusted correction is what re-validates a
    // legacy note, so an identical body still writes a policy-3 successor (and a replay of that
    // correction is then the ordinary no-op against the successor — see the `superseded` branch
    // above, which is reached first because the legacy row is superseded by it).
    if (_sameNote(am, note, evidence.resolved) && _policyVersionOf(am) >= POLICY_VERSION) {
      return { ok: true, id: rowId, revision: _revisionOf(am), status: 'active', changed: false };
    }

    const nextRevision = _revisionOf(am) + 1;
    // Supersede the prior row FIRST, then insert the successor: both run inside the same
    // immediate transaction, so a failure while writing the successor (e.g. a projection whose
    // provenance does not resolve) rolls the supersession back too — no half-applied correction.
    updateKnowledgeStatus(rowId, 'superseded');
    const successorId = _insertNote(note, evidence.resolved, nextRevision, fidelity);
    getDb().prepare('UPDATE knowledge SET superseded_by = ? WHERE id = ?').run(successorId, rowId);
    return { ok: true, id: successorId, revision: nextRevision, status: 'active', changed: true, superseded_id: rowId };
  }

  function _forget(options, context) {
    const id = _strict(options.id);
    const rowId = id === null ? '' : id.trim();
    if (!rowId) return _refuse('invalid_id');
    const rawReason = options.reason === null || options.reason === undefined ? '' : _strict(options.reason);
    if (rawReason === null || rawReason.length > MAX_REASON) return _refuse('invalid_reason');
    const current = getKnowledge(rowId);
    if (!current) return _refuse('not_found');
    if (current.extraction_method === 'memory-file') return _forgetNative(current, options, context);
    if (current.extraction_method !== EXTRACTION_METHOD) return _refuse('not_found');
    const am = _agentMemory(current);
    if (!am) return _refuse('not_found');
    const scope = _scope(am);
    if (!_scopeEligible(scope, context)) return _refuse('scope_not_permitted');

    const expected = Number(options.expected_revision);
    if (!Number.isFinite(expected) || expected !== _revisionOf(am)) return _refuse('stale_revision');

    const revision = _revisionOf(am);
    // The selected row's OWN versioned identity decides whether this forget is an
    // equivalent retraction. A row that is not a supported policy-3 exact assertion (a legacy note, or
    // metadata that does not re-prove) keeps the historical row-only behavior exactly.
    const self = equivalences.supported(current, scope, _s(am.body));
    const equivalents = self ? _exactEquivalents(scope, _s(am.body), self.fingerprint) : null;
    if (equivalents && !equivalents.ok) return _refuse(equivalents.reason);

    if (current.status === 'retracted') {
      // Same-revision replay of an already-applied forget is idempotent ... unless a later write (a
      // replica, or a distinct correction chain) created a NEW active copy of the same assertion: this
      // SAME authorized forget retracts that copy too, so a forgotten fact cannot survive under another
      // key. Nothing else about the selected row is touched.
      const actives = equivalents ? equivalents.active.filter((target) => target.row.id !== rowId) : [];
      if (!actives.length) return { ok: true, id: rowId, revision, status: 'retracted', changed: false };
      for (const target of actives) {
        updateKnowledgeStatus(target.row.id, 'retracted');
        _writeSuppression(target.row, target.am, rawReason);
      }
      return { ok: true, id: rowId, revision, status: 'retracted', changed: true };
    }
    if (current.status !== 'active') return _refuse('not_active');

    // ONE supported policy-3 assertion is ONE note, so the owner's forget retracts EVERY supported
    // byte-identical active equivalent in the same verified scope, atomically and inside this
    // transaction. It deliberately does NOT require the cited sources to still resolve: the suppression
    // is the owner's scoped decision, recorded on each row's own stored versioned identity.
    const targets = equivalents ? equivalents.active : [];
    if (!targets.length) {
      updateKnowledgeStatus(rowId, 'retracted');
      _writeSuppression(current, am, rawReason);
      return { ok: true, id: rowId, revision, status: 'retracted', changed: true };
    }
    for (const target of targets) {
      updateKnowledgeStatus(target.row.id, 'retracted');
      _writeSuppression(target.row, target.am, rawReason);
    }
    return { ok: true, id: rowId, revision, status: 'retracted', changed: true };
  }

  // The suppression record a forget writes on the row it retracts — the guarded metadata merge that
  // existed before, extracted so the equivalent-retraction loop and the row-only path write the SAME
  // record (never an arbitrary copy of caller metadata).
  function _writeSuppression(row, am, rawReason) {
    const meta = _parseMetadata(row.metadata_json) || {};
    const prior = meta[AGENT_MEMORY_KEY] && typeof meta[AGENT_MEMORY_KEY] === 'object' ? meta[AGENT_MEMORY_KEY] : am;
    const suppression = {
      reason: rawReason,
      at: new Date().toISOString(),
      source_revisions: (Array.isArray(prior.evidence) ? prior.evidence : []).map((e) => ({
        source_id: _s(e && e.source_id),
        revision: _s(e && e.revision),
      })),
    };
    getDb().prepare('UPDATE knowledge SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...meta, [AGENT_MEMORY_KEY]: { ...prior, suppression } }), row.id);
  }

  // ── native derived-document lifecycle, inside the EXISTING owner operation ─────────────────
  //
  // A `memory-file` row is a DERIVED DOCUMENT. Read/correct/forget on it stay one owner operation
  // (commitAgentMemory) — there is no second opcode. Eligibility is re-proved synchronously inside
  // the transaction against the CALLER's exact repository, and the explicit override marker is
  // written into the SAME row's metadata in the SAME transaction, so a later file revision cannot
  // resurrect an explicitly forgotten/replaced native context.
  function _nativeScope(context) {
    return {
      kind: context.repository_id ? 'repository' : 'session',
      id: context.repository_id || context.session_id,
    };
  }

  function _writeNativeOverride(rowId, action, context) {
    const row = getKnowledge(rowId);
    const meta = _parseMetadata(row && row.metadata_json) || {};
    const patched = nativeReader.nativeOverridePatch(meta, { action, scope: _nativeScope(context) });
    getDb().prepare('UPDATE knowledge SET metadata_json = ? WHERE id = ?').run(JSON.stringify(patched), rowId);
  }

  // The imported native row's own revision (metadata.native_revision, defaulting to 1). A source edit
  // imports a SUCCESSOR row with a new knowledge id, so this stays 1 for the row's whole life.
  function _nativeRevisionOf(row) {
    const meta = _parseMetadata(row && row.metadata_json) || {};
    const n = Number(meta.native_revision);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
  }

  // The marker this row ALREADY carries for the caller's own scope and this exact action. A replay of
  // the same owner operation is answered from it: readNativeMemory refuses an overridden row by design
  // (that is what stops a later file revision from resurrecting it), so the replay branch must be
  // reached BEFORE that proof, or the second identical call would be refused instead of idempotent.
  function _isReplay(row, action, context) {
    const marker = nativeReader.nativeRowOverride(row);
    if (!marker || marker.action !== action) return false;
    const scope = _nativeScope(context);
    return marker.scope.kind === 'owner'
      || (marker.scope.kind === scope.kind && marker.scope.id === scope.id);
  }

  function _forgetNative(current, options, context) {
    const rawReason = options.reason === null || options.reason === undefined ? '' : _strict(options.reason);
    if (rawReason === null || rawReason.length > MAX_REASON) return _refuse('invalid_reason');
    // Idempotent replay of THIS caller's own forget: the row is already retracted by a marker this
    // caller wrote for this exact scope. Never re-proved (it would refuse as `native_overridden`).
    const replay = current.status === 'retracted' && _isReplay(current, 'forget', context);
    // The revision gate runs FIRST — on the replay path too, exactly as the canonical `_forget` does.
    // A caller holding a revision the chain has already moved past is refused `stale_revision`, never
    // answered with an idempotent no-op that would hide the mismatch.
    const expected = Number(options.expected_revision);
    if (!replay) {
      const native = nativeReader.readNativeMemory({ db: getDb(), row: current, context: _nativeContext(context) });
      if (!native.ok || !native.found) return _refuse(native.reason || 'not_found');
      if (!Number.isFinite(expected) || expected !== native.revision) return _refuse('stale_revision');
      if (current.status !== 'active') return _refuse(current.status === 'retracted' ? 'scope_not_permitted' : 'not_active');
      updateKnowledgeStatus(current.id, 'retracted');
      _writeNativeOverride(current.id, 'forget', context);
      return { ok: true, id: current.id, revision: native.revision, status: 'retracted', changed: true, provenance: 'derived-document' };
    }
    const revision = _nativeRevisionOf(current);
    if (!Number.isFinite(expected) || expected !== revision) return _refuse('stale_revision');
    return { ok: true, id: current.id, revision, status: 'retracted', changed: false, provenance: 'derived-document' };
  }

  // A native derived document is corrected through the SAME owner operation as a canonical note, and
  // the successor it writes IS a canonical note — so the canonical replay semantics apply to it
  // exactly: the revision gate runs before any payload comparison, and an idempotent answer is only
  // ever given for a payload that reproduces the live successor.
  function _correctNative(current, options, context) {
    const scope = _nativeScope(context);
    const isSuperseded = current.status === 'superseded';
    // Only an ACTIVE successor for this caller's own scope+eligibility makes the chain live (the same
    // `_successorOf` rule the canonical path uses), so a replay can never surface a successor that was
    // retracted, superseded again, or belongs to another repository/session.
    const superseded = isSuperseded ? _successorOf(current, scope, context) : null;
    if (current.status !== 'active' && !superseded) {
      if (isSuperseded) return _refuse('stale_revision');
      return _refuse(current.status === 'retracted' ? 'resurrection_not_supported' : 'not_active');
    }

    const expected = Number(options.expected_revision);
    if (!superseded) {
      // Proves the raw file against the caller's binding before the row is superseded.
      const native = nativeReader.readNativeMemory({ db: getDb(), row: current, context: _nativeContext(context) });
      if (!native.ok || !native.found) return _refuse(native.reason || 'not_found');
      if (!Number.isFinite(expected) || expected !== native.revision) return _refuse('stale_revision');
    } else if (!Number.isFinite(expected) || expected !== _nativeRevisionOf(current)) {
      // A replay is answered from the row's own recorded revision — the value the caller was answered
      // with — and a wrong revision is refused even here.
      return _refuse('stale_revision');
    }

    // A correction is an ORDINARY owner note: it needs the standard, newly-supplied USER evidence and
    // passes the same validation/hygiene gates. The native document itself is never user evidence, so
    // it can never satisfy `options.evidence` (that path only resolves owner-attributed sources).
    // EVERY check runs before the first write: a failed evidence/provenance gate leaves nothing to
    // roll back, and a throw mid-write is rolled back by the enclosing commitAgentMemory transaction.
    // An omitted payload scope resolves to the native document's OWN LOCAL eligibility
    // (`_nativeScope`, which is local-only by construction). A portable identity can never reach a
    // native row, and a supplied foreign scope is still refused by `_validateNote`.
    const validated = _validateNote(_withTargetScope(options.note, scope), context);
    if (!validated.ok) return _refuse(validated.reason);
    const { note } = validated;
    if (note.scope.kind !== scope.kind || note.scope.id !== scope.id) return _refuse('scope_not_permitted');
    const evidence = resolver.resolveEvidence(options.evidence);
    if (!evidence.ok) return _refuse(evidence.reason);
    const bound = _bindEvidence(evidence.resolved, context, note.scope);
    if (!bound.ok) return _refuse(bound.reason);
    const gate = _ruleHostGate(note, evidence.resolved);
    if (!gate.ok) return _refuse(gate.reason);
    // Same write-door fidelity gate as the canonical paths, before the native row is superseded and
    // before any successor exists — a native correction's readable content is proved exactly like any
    // other note's.
    const fidelity = _writeFidelity(options, note, evidence.resolved);
    if (!fidelity.ok) return _refuse(fidelity.reason);

    if (superseded) {
      // A request that reproduces the live successor exactly is a no-op on it. Anything else is an edit
      // against a revision the chain has moved past and stays a stale-revision refusal — a materially
      // different payload or evidence is NEVER answered with the first successor.
      if (note.key === _s(superseded.am.key) && _sameNote(superseded.am, note, evidence.resolved)) {
        return { ok: true, id: superseded.row.id, revision: _revisionOf(superseded.am), status: 'active', changed: false, superseded_id: current.id, provenance: 'derived-document' };
      }
      return _refuse('stale_revision');
    }

    // An initial correction may never create a SECOND active canonical note for a scope+key that is
    // already live: an identical payload is that same note, and a different one is a revision of it,
    // not a new document.
    const history = _historyByScopeKey(getDb(), note.scope, note.key);
    if (history.length) {
      const active = history.find((r) => r.row.status === 'active');
      if (active) {
        if (_sameNote(active.am, note, evidence.resolved)) {
          // The payload already IS the live canonical note for this scope+key, so nothing is inserted:
          // this native document is RETIRED INTO it instead. Superseding the native row (with the
          // `superseded_by` link and a scoped `correct` override) is what stops the original document
          // staying auto-eligible beside its own correction — and what stops a later file revision
          // re-deriving it — so this request IS a state change and answers changed:true. A repeat of the
          // exact same request is then the ordinary replay: the native row now has a live successor, the
          // successor comparison below answers changed:false, and no second canonical note ever exists.
          updateKnowledgeStatus(current.id, 'superseded');
          getDb().prepare('UPDATE knowledge SET superseded_by = ? WHERE id = ?').run(active.row.id, current.id);
          _writeNativeOverride(current.id, 'correct', context);
          return { ok: true, id: active.row.id, revision: _revisionOf(active.am), status: 'active', changed: true, superseded_id: current.id, provenance: 'derived-document' };
        }
        // A DIFFERENT payload for a live key is a revision of the existing canonical note, never a
        // second document: refused, and this native row is left exactly as it was (ACTIVE).
        return _refuse('revision_required');
      }
      const retracted = history.find((r) => r.row.status === 'retracted');
      if (retracted) return _refuse(_suppressionReason(retracted.am, evidence.resolved));
      return _refuse('revision_required');
    }

    updateKnowledgeStatus(current.id, 'superseded');
    const successorId = _insertNote(note, evidence.resolved, 1, fidelity.value);
    getDb().prepare('UPDATE knowledge SET superseded_by = ? WHERE id = ?').run(successorId, current.id);
    _writeNativeOverride(current.id, 'correct', context);
    return { ok: true, id: successorId, revision: 1, status: 'active', changed: true, superseded_id: current.id, provenance: 'derived-document' };
  }

  function _commit(options) {
    const context = _validateContext(options && options.context);
    if (!context) return _refuse('invalid_context');
    const action = _strict(options && options.action);
    const method = action === null ? '' : action.trim();
    if (!ACTIONS.has(method)) return _refuse('invalid_action');
    if (method === 'remember') return _remember(options, context);
    if (method === 'correct') return _correct(options, context);
    return _forget(options, context);
  }

  // All mutations run in ONE immediate transaction on this (owner) connection: a refusal returns
  // a typed result, and any throw after the insert (e.g. provenance registration) rolls the
  // whole write back.
  function commitAgentMemory(options = {}) {
    const run = getDb().transaction(() => _commit(options));
    try {
      return run.immediate();
    } catch (error) {
      // Only our own provenance marker becomes a typed refusal; every other throw stays a throw so
      // a real defect is never disguised as a policy refusal.
      if (error && error.code === PROVENANCE_FAILED) {
        return _refuse('provenance_failed');
      }
      throw error;
    }
  }

  // Explicit read by id. Retracted rows ARE returned (so a caller can see correction state); an
  // eligible scope is still required, and malformed/unverified metadata is never a note.
  //
  // A `memory-file` row is not a canonical note, but it MAY be a NATIVE DERIVED
  // DOCUMENT the caller's trusted binding proves. That decision belongs to brain/agent-memory-native.js,
  // which re-proves the raw source file on every read; canonical rows are untouched by it.
  function readAgentMemory({ id, context } = {}) {
    const ctx = _validateContext(context);
    if (!ctx) return { ok: false, found: false, reason: 'invalid_context' };
    const rawId = _strict(id);
    const rowId = rawId === null ? '' : rawId.trim();
    if (!rowId) return { ok: false, found: false, reason: 'invalid_id' };
    const row = getKnowledge(rowId);
    if (!row) return { ok: true, found: false };
    if (row.extraction_method === 'memory-file') {
      const native = nativeReader.readNativeMemory({ db: getDb(), row, context: _nativeContext(ctx) });
      if (!native.ok || !native.found) return { ok: true, found: false, reason: native.reason || 'not_found' };
      return {
        ok: true,
        found: true,
        id: native.id,
        revision: native.revision,
        status: native.status,
        scope: native.scope,
        // A native derived DOCUMENT carries no capture policy of its own: its eligibility is its own
        // re-proved raw file binding, so the field is explicitly "not applicable" rather than 0.
        policy_version: null,
        valid_from: row.valid_from ?? null,
        valid_to: row.valid_to ?? null,
        note: native.note,
        evidence: native.evidence,
        provenance: 'derived-document',
      };
    }
    if (row.extraction_method !== EXTRACTION_METHOD) return { ok: true, found: false };
    const am = _agentMemory(row);
    if (!am) return { ok: true, found: false };
    const scope = _scope(am);
    if (!_scopeEligible(scope, ctx)) return { ok: false, found: false, reason: 'scope_not_permitted' };
    return {
      ok: true,
      found: true,
      id: row.id,
      revision: _revisionOf(am),
      // The capture policy the row was written under (null for a legacy row that predates the
      // field). Internal only: the automatic read path uses it to omit un-revalidated legacy
      // notes; the MCP surface does not render it.
      policy_version: _policyVersionOf(am),
      status: row.status,
      scope,
      valid_from: row.valid_from ?? null,
      valid_to: row.valid_to ?? null,
      note: {
        key: _s(am.key),
        type: _noteKind(am),
        summary: _s(am.summary),
        body: _s(am.body),
        why: typeof am.why === 'string' ? am.why : null,
        how_to_apply: typeof am.how_to_apply === 'string' ? am.how_to_apply : null,
        // The validated v1 fidelity record a later reader re-validates, or null for a row written
        // before the write-door check existed. Normalized strictly: a malformed stored record
        // normalizes to null rather than a half-read object. No source content is exposed here.
        fidelity: storedFidelityRecord(am),
        scope,
        // A writing rule's own readable identity — its
        // surface, its origin and (for a summarized rule) the basis that is its proof. Null for every
        // other type; a malformed stored value reads as null rather than a half-read object.
        applies_to: am.applies_to && typeof am.applies_to === 'object' && !Array.isArray(am.applies_to)
          ? am.applies_to : null,
        origin: typeof am.origin === 'string' ? am.origin : null,
        basis: am.basis && typeof am.basis === 'object' && !Array.isArray(am.basis) ? am.basis : null,
        // A ROUTING rule's own payload, persisted verbatim
        // by the write door — origin, role/model/route, the job it keys on, its verdict and its counts.
        // Null for every other type; a malformed stored value reads as null rather than a half-read
        // object. It is what brain/agent-memory-recall.js#_projection renders as `routing_rule`.
        routing: am.routing && typeof am.routing === 'object' && !Array.isArray(am.routing) ? am.routing : null,
        // A `claim`'s own readable identity is its whole overlay (CLAIM_OVERLAY_FIELDS) —
        // its domain, the situation it applies to, its payload, its basis, its standing and the
        // confirmation stamp. Normalised like the writing fields above (a string or plain object, else
        // null), so the recall projection and its same-result conflict rule read them off the note.
        ...(am.type === CLAIM_TYPE
          ? Object.fromEntries(CLAIM_OVERLAY_FIELDS.map((field) => [field, _claimOverlayValue(am[field])]))
          : {}),
      },
      // The row's own write time (knowledge.valid_from), which the writing line renders as the
      // date the owner said it / the rule was learned.
      updated_at: row.valid_from ?? null,
      // The assertion identity (scope + whole assertion) a later lookup indexes; null when the
      // row predates it. Internal: never rendered by the MCP surface.
      assertion_fingerprint: typeof am.assertion_fingerprint === 'string' ? am.assertion_fingerprint : null,
      evidence: (Array.isArray(am.evidence) ? am.evidence : []).map((e) => _readEvidence(e)),
    };
  }

  // Bounded lookup of existing native-note rows (extraction_method='memory-file') by source
  // identity. Identity comes from guarded metadata (source_id/source_project, or the legacy
  // project+file pair), never from predicate/title, and never from a basename guess. Every
  // predicate — the source namespace, the status filter and the project — is applied in SQL BEFORE
  // the LIMIT; the call is read-only.
  //
  // `source` (claude-memory|codex-memory) is optional: omitted, the lookup is exactly the historical
  // one. When given it must be one of the two native namespaces (anything else matches nothing), and
  // a row that stored no namespace counts as claude-memory — a legacy Claude row is never returned to
  // a Codex lookup, and vice versa.
  function listAgentMemoryBySource({ source_id, project = null, file = null, status = 'active', limit = 40, source: sourceArg = null } = {}) {
    const rawSource = _strict(source_id);
    const source = rawSource === null ? '' : rawSource.trim();
    if (!source) return [];
    const rawStatus = _strict(status) ?? 'active';
    const wanted = LIST_STATUSES.has(rawStatus) ? rawStatus : null;
    if (!wanted) return [];
    const cap = Math.min(LIST_LIMIT_MAX, Math.max(1, Math.floor(Number(limit) || 40)));
    const rawProject = _strict(project);
    const proj = rawProject === null || !rawProject.trim() ? null : rawProject.trim();
    const rawFile = _strict(file);
    const fileArg = rawFile === null || !rawFile.trim() ? null : rawFile.trim();
    // Omitted (null/undefined) keeps the historical lookup; ANYTHING else must name a native namespace —
    // an unknown name, an empty string or a non-string is a provided-but-invalid source and matches nothing.
    let namespace = null;
    if (sourceArg !== null && sourceArg !== undefined) {
      const wanted = typeof sourceArg === 'string' ? sourceArg.trim() : null;
      if (!wanted || !SOURCE_NAMESPACES.has(wanted)) return [];
      namespace = wanted;
    }

    const db = getDb();
    const base = "SELECT * FROM knowledge WHERE extraction_method = 'memory-file' AND json_valid(metadata_json)";
    const statusSql = wanted === 'all' ? '' : ' AND status = ?';
    const statusParams = wanted === 'all' ? [] : [wanted];
    const sourceSql = namespace ? ` AND ${SOURCE_NAMESPACE_EXPR} = ?` : '';
    const sourceParams = namespace ? [namespace] : [];
    // The row's project is whatever the writer stored under either key; NULL means "no project",
    // so a caller that passes no project matches only those rows (never a wildcard).
    const projectExpr = "COALESCE(json_extract(metadata_json,'$.source_project'), json_extract(metadata_json,'$.project'))";

    let modernSql = `${base} AND json_extract(metadata_json,'$.source_id') = ?${statusSql}${sourceSql}`;
    const modernParams = [source, ...statusParams, ...sourceParams];
    if (proj) {
      modernSql += ` AND ${projectExpr} = ?`;
      modernParams.push(proj);
    } else {
      modernSql += ` AND ${projectExpr} IS NULL`;
    }
    modernSql += ' ORDER BY rowid DESC LIMIT ?';
    const rows = db.prepare(modernSql).all(...modernParams, cap);

    // Legacy rows carry no source_id, so their identity is the exact (project, file) PAIR: either
    // the adapter's explicit `file`, or a `source_id` that is literally `<project>/<file>`. Without
    // one of those the legacy identity is ambiguous and NOTHING is matched — a basename-only match
    // would merge different namespaces and use LIKE wildcards for a value that is data.
    const legacyFiles = [];
    if (fileArg) legacyFiles.push(fileArg);
    if (proj && source.startsWith(`${proj}/`)) legacyFiles.push(source);
    if (rows.length < cap && proj && legacyFiles.length) {
      const placeholders = legacyFiles.map(() => '?').join(', ');
      const legacy = db.prepare(
        `${base} AND json_extract(metadata_json,'$.source_id') IS NULL`
        + " AND json_extract(metadata_json,'$.project') = ?"
        + ` AND json_extract(metadata_json,'$.file') IN (${placeholders})${statusSql}${sourceSql} ORDER BY rowid DESC LIMIT ?`,
      ).all(proj, ...legacyFiles, ...statusParams, ...sourceParams, cap - rows.length);
      rows.push(...legacy);
    }

    const seen = new Set();
    const out = [];
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push({ ...row, metadata: _parseMetadata(row.metadata_json) });
    }
    return out.slice(0, cap);
  }

  return { commitAgentMemory, readAgentMemory, listAgentMemoryBySource };
}

module.exports = createAgentMemoryModule;
module.exports.hashSourceContent = hashSourceContent;
module.exports.PROJECTION_PREFIX = PROJECTION_PREFIX;
module.exports.MAX_BODY = MAX_BODY;
// The OWN module's frozen capture-policy version, for the runtime
// capability report — read from here rather than re-declared, so the version a reader
// advertises and the version a writer stamps can never drift. Non-writable AND non-configurable, so
// "immutable" is a property of the export and not just a comment: a consumer cannot redefine the
// identity a writer stamps, and a silent redefinition attempt throws in strict mode.
Object.defineProperty(module.exports, 'CAPTURE_POLICY_VERSION', {
  value: POLICY_VERSION,
  enumerable: true,
  writable: false,
  configurable: false,
});
