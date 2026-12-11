'use strict';

// The INDEXED EXACT-ASSERTION
// identity — one owner-local note per (verified scope, whole assertion).
//
// WHY. `brain/agent-memory.js#_remember` used to identify a note by its verified scope plus the
// GENERATED key, and `_forget` retracted only the selected row. Two consequences followed: a model
// that produced a different key (or summary) for the same owner assertion minted a SECOND
// revision-1 fact, and forgetting one copy left the other — or a new-key copy — able to reappear.
//
// THE IDENTITY IS THE SHARED FINGERPRINT, NOT A HASH THIS MODULE INVENTS. The assertion identity is
// `packages/shared/agent-memory-faithfulness.js#assertionFingerprint` over `[1, scope.kind, scope.id, whole
// assertion]`: the model's key, summary, type, source id and revision deliberately do NOT
// participate, so optional annotations that already made literal subspans of the assertion
// cannot create a second identity. Nothing here recomputes that tuple; it calls the shared owner.
//
// THE LOOKUP IS BOUNDED AND INDEXED. `knowledge_agent_assertion` is the existing NON-UNIQUE
// expression index over `(json_extract(metadata_json,'$.agent_memory.assertion_fingerprint'),
// status) WHERE extraction_method = 'agent-memory' AND json_valid(metadata_json)`. `LOOKUP_SQL`
// repeats that partial-index predicate VERBATIM so SQLite can serve the equality from the index, and
// applies the bound with `LIMIT LOOKUP_PROBE` — 25 matching canonical rows plus ONE overflow probe.
// An overflow is a typed refusal (`assertion_lookup_overflow`), never a first-25 subset and never a
// whole-table scan. All statuses are read in one statement because suppression (retracted) and reuse
// (active) are different answers from the same candidate set.
//
// A CANDIDATE IS A SUPPORTED EQUIVALENT ONLY WHEN ITS OWN VERSIONED IDENTITY RE-PROVES: the row is a
// note at all (`scope_verified === true`, closed scope), its policy is at or above the validated
// write-door policy, its whole assertion is byte-identical to the one being written, its stored v1
// fidelity record is well formed and names exactly that assertion, and its stored fingerprint equals
// the one RECOMPUTED here. A stored hash is never trusted on its own — that is what makes a forged
// fingerprint with a different body a typed refusal instead of a silent reuse.
//
// READ SIDE vs WRITE SIDE. The equivalence lookup (`createAssertionEquivalences`) is pure apart from
// its one indexed SELECT. The provenance side of the same module (`createProvenanceWriter`) is the
// only mutation here: a guarded `UPDATE knowledge` of the occurrence fields (`metadata_json.evidence`
// + `source_memory_ids`) plus the shared projection-registrar dispatch, both inside the caller's own
// immediate transaction. Nothing here touches the filesystem, the clock or process state.

const { assertionFingerprint } = require('@memda/shared/agent-memory-faithfulness');

// Internal marker: the one failure `commitAgentMemory` converts into a typed refusal instead of
// rethrowing. Raised when a projection's provenance cannot be registered.
const PROVENANCE_FAILED = 'agent_memory_provenance_failed';

// 25 matching canonical rows ...
const LOOKUP_BOUND = 25;
// ... plus one overflow probe, so "too many" is DETECTED rather than silently truncated.
const LOOKUP_PROBE = LOOKUP_BOUND + 1;
// The closed evidence set bound shared with the write door's own reference cap (`resolveEvidence`).
const MAX_OCCURRENCES = 20;

// The ONE bounded statement. The partial-index predicate is literal (and character-identical to
// `agent-memory-integrity-schema.js`'s index definition), so the equality is an index seek; `LIMIT`
// binds the probe, never a caller's number.
const LOOKUP_SQL = 'SELECT rowid AS rowid, * FROM knowledge'
  + " WHERE extraction_method = 'agent-memory' AND json_valid(metadata_json)"
  + " AND json_extract(metadata_json, '$.agent_memory.assertion_fingerprint') = ?"
  + ' ORDER BY rowid LIMIT ?';

function _s(value) {
  return typeof value === 'string' ? value : '';
}

// One reference's validated authority snapshot as a NESTED tuple (or null). A malformed snapshot is
// null — exactly the identity of a reference written before custody existed.
function _authorityTuple(ref) {
  const snapshot = ref && ref.authority;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const { origin_id: originId, authority_revision: authorityRevision, binding_revision: bindingRevision } = snapshot;
  if (typeof originId !== 'string' || typeof authorityRevision !== 'string' || typeof bindingRevision !== 'string') {
    return null;
  }
  return [originId, authorityRevision, bindingRevision];
}

// The canonical occurrence identity: a NESTED JSON tuple of the five closed fields, with the
// authority snapshot as its own nested tuple. No separator is ever composed, so a source id, quote or
// snapshot field containing NUL (or any other byte) cannot make two DIFFERENT occurrence sets
// compare equal.
function occurrenceKey(ref) {
  return JSON.stringify([_s(ref.source_id), _s(ref.revision), _s(ref.role), _s(ref.quote), _authorityTuple(ref)]);
}

// The MOVED-PROOF identity of one reference: the source's revision plus its closed
// authority tuple, and nothing else.
//
// WHY the quote and the role are NOT part of it. The write door admits several LITERAL QUOTES of one
// source in the same evidence set: only a quote that IS the assertion authorizes the body
// (`validateWriteFidelity`'s authorizing filter), so a second quote is a literal span of the same
// owner source, not a second claim about it — the FIRST write accepts both. Judging a same-revision,
// same-authority reference with another quote as "the proof moved" would therefore refuse a note the
// first write accepted (the observed moved-proof defect) and would make one owner fact un-re-appliable from a
// text that is already proven to be that fact.
//
// A different REVISION, or any of origin_id / authority_revision / binding_revision, IS the same
// occurrence's proof having moved. That is refused `source_authority_changed` rather than unioned, so
// a stale proof is never kept beside the new one as if it were still valid.
function proofKey(ref) {
  return JSON.stringify([_s(ref && ref.revision), _authorityTuple(ref)]);
}

/**
 * Merge the newly validated source occurrences into a stored closed set.
 *
 * The union keeps the stored occurrences' own values (a reuse never rewrites an older proof) and adds
 * only occurrences that are not already present, de-duplicated by the FULL nested tuple above — so an
 * exact reference is suppressed, while another literal quote of the same source under the same proof
 * is a second occurrence and is appended (under the `MAX_OCCURRENCES` bound).
 *
 * The SAME source at a DIFFERENT revision or authority (`proofKey`) is NOT a second occurrence: it is
 * the same occurrence's proof having moved, and silently unioning it would leave the stale old proof
 * beside the new one as if it were still valid — refused `source_authority_changed` until the caller
 * `correct`s the note. The quote and the role are deliberately NOT compared here.
 * A union larger than `MAX_OCCURRENCES` is refused `evidence_limit`: an occurrence is never dropped,
 * and a fact is never split, to fit.
 *
 * @returns {{ok:true, list:Array, added:Array, identical:boolean}|{ok:false, reason:string}}
 */
function mergeOccurrences({ stored, incoming } = {}) {
  const list = [];
  const byKey = new Map();
  const bySource = new Map();
  const push = (ref) => {
    const key = occurrenceKey(ref);
    if (byKey.has(key)) return;
    byKey.set(key, ref);
    list.push(ref);
    const sourceId = _s(ref.source_id);
    if (!bySource.has(sourceId)) bySource.set(sourceId, ref);
  };
  for (const ref of Array.isArray(stored) ? stored : []) push(ref);
  if (list.length > MAX_OCCURRENCES) return { ok: false, reason: 'evidence_limit' };

  const added = [];
  for (const ref of Array.isArray(incoming) ? incoming : []) {
    const key = occurrenceKey(ref);
    if (byKey.has(key)) continue;
    const prior = bySource.get(_s(ref.source_id));
    if (prior && proofKey(prior) !== proofKey(ref)) return { ok: false, reason: 'source_authority_changed' };
    push(ref);
    added.push(ref);
  }
  if (list.length > MAX_OCCURRENCES) return { ok: false, reason: 'evidence_limit' };
  return { ok: true, list, added, identical: added.length === 0 };
}

/**
 * The bounded equivalence lookup over the existing `knowledge_agent_assertion` index.
 *
 * The read is one statement; every per-row decision is an argument, never a second query — the
 * caller injects the SAME readers the writer uses for a stored note (`_agentMemory`, `_scope`,
 * `_policyVersionOf`, `_storedFidelity`), so no second copy of that validation exists here.
 *
 * @param {object} deps
 * @param {Function} deps.getDb
 * @param {number} deps.policyVersion the validated write-door policy a new note is stamped with
 * @param {Function} deps.readNote row -> agent_memory block | null
 * @param {Function} deps.readScope am -> {kind,id}
 * @param {Function} deps.readPolicyVersion am -> positive integer | null
 * @param {Function} deps.readFidelity am -> normalized v1 record | null
 */
function createAssertionEquivalences({
  getDb, policyVersion, readNote, readScope, readPolicyVersion, readFidelity,
}) {
  if (typeof getDb !== 'function' || typeof readNote !== 'function' || typeof readFidelity !== 'function') {
    throw new TypeError('agent-memory assertion equivalences require getDb and the note readers');
  }

  // A candidate row is a SUPPORTED equivalent only when its own versioned stored identity re-proves:
  // a note container, the validated capture policy, the SAME verified scope, the byte-identical whole
  // assertion, a well-formed v1 fidelity record naming that assertion, and a fingerprint equal to the
  // one recomputed here. Returns the identity, or null for a row that proves nothing.
  function supported(row, scope, assertion) {
    const am = readNote(row);
    if (!am) return null;
    const policy = readPolicyVersion(am);
    if (policy === null || policy < policyVersion) return null;
    const rowScope = readScope(am);
    if (rowScope.kind !== scope.kind || rowScope.id !== scope.id) return null;
    const body = _s(am.body);
    if (!body.trim() || body.trim() !== assertion.trim()) return null;
    const stored = _s(am.assertion_fingerprint);
    if (!stored) return null;
    const recomputed = assertionFingerprint({ scope: { kind: rowScope.kind, id: rowScope.id }, assertion_quote: body });
    if (!recomputed.ok || recomputed.fingerprint !== stored) return null;
    const fidelity = readFidelity(am);
    if (fidelity === null || fidelity.assertion_quote !== body.trim()) return null;
    return { am, body, fidelity, fingerprint: stored };
  }

  /**
   * @returns {{ok:true, active:Array, retracted:Array, unsupportedActive:boolean}
   *          |{ok:false, reason:'assertion_lookup_overflow'}}
   *   `active` is ordered by rowid (earliest first), so the caller's choice is deterministic.
   *   `retracted` holds the structurally supported tombstones; a superseded/disputed row is neither.
   *   `unsupportedActive` is true when an ACTIVE row carries this fingerprint but fails its own
   *   identity proof — a corrupted or forged competing row, which the caller fails closed on rather
   *   than silently skipping (skipping would let a copy be created beside it).
   */
  function find({ scope, assertion, fingerprint }) {
    const rows = getDb().prepare(LOOKUP_SQL).all(fingerprint, LOOKUP_PROBE);
    if (rows.length > LOOKUP_BOUND) return { ok: false, reason: 'assertion_lookup_overflow' };
    const active = [];
    const retracted = [];
    let unsupportedActive = false;
    for (const row of rows) {
      const identity = supported(row, scope, assertion);
      if (!identity) {
        if (_s(row.status) === 'active') unsupportedActive = true;
        continue;
      }
      const found = { row, ...identity };
      if (row.status === 'active') active.push(found);
      else if (row.status === 'retracted') retracted.push(found);
    }
    active.sort((a, b) => Number(a.row.rowid) - Number(b.row.rowid));
    return { ok: true, active, retracted, unsupportedActive };
  }

  return { find, supported };
}

/**
 * The provenance side of an exact-assertion write: the ONE projection-registrar dispatch both write
 * paths share (a new note insert, and the occurrence-only merge), plus the occurrence
 * application that carries NEW lineage for the appended references only.
 *
 * Which registrar runs is decided by the SOURCE, never by the caller: a CTM-origin projection
 * (origin='ctm', no canonical Chat row) goes to the CTM-projection registrar, everything
 * canonical/unmarked keeps the canonical Chat registrar and its generation/purge fence. A registrar
 * refusal throws the `PROVENANCE_FAILED` marker, and because both callers run inside the writer's own
 * immediate transaction, the note, its metadata update and any lineage row roll back together — never
 * half-applied.
 */
function createProvenanceWriter({
  getDb, readMetadata, persistedEvidence, isCtmOriginProjection, registerProjectionArtifact,
  registerPromptArtifactProvenance,
}) {
  if (typeof getDb !== 'function') {
    throw new TypeError('agent-memory provenance writer requires getDb');
  }

  function register(id, evidence) {
    // Only a PROJECTION reference carries a proof to register: a note citing a plain owner memory has
    // nothing to dispatch, so this stays a no-op for it.
    const projections = evidence.filter((ref) => ref.kind === 'projection');
    if (!projections.length) return;
    // A read-only consumer (`listAgentMemoryBySource`, used by the native importer's own identity
    // lookup) constructs the storage module with ONLY `getDb`, so the registrar is deliberately not a
    // construction precondition. It IS a write precondition: a write that cannot register its
    // provenance refuses the whole write (`provenance_failed`) rather than committing half a proof —
    // never a silent skip, and never a construction error that would take the read path down with it.
    if (typeof registerPromptArtifactProvenance !== 'function') {
      const unwired = new Error('agent-memory provenance registration is not wired');
      unwired.code = PROVENANCE_FAILED;
      throw unwired;
    }
    for (const ref of projections) {
      try {
        if (isCtmOriginProjection(getDb(), ref.source_id)) {
          registerProjectionArtifact(getDb(), {
            artifactId: id,
            sourceId: ref.source_id,
            sessionId: ref.sessionId,
            turnId: ref.turnId,
            revision: ref.revision,
          });
          continue;
        }
        const session = getDb().prepare('SELECT content_generation FROM conversation_sessions WHERE id = ?').get(ref.sessionId);
        registerPromptArtifactProvenance({
          artifactStore: 'knowledge',
          artifactType: 'knowledge',
          artifactId: id,
          sessionId: ref.sessionId,
          originTurnId: ref.turnId,
          contentGeneration: Number(session ? session.content_generation : 0),
        });
      } catch (error) {
        // A provenance refusal (prompt_provenance_required / generation_changed /
        // conversation_purge_fenced, or a missing projection session) refuses the WHOLE write.
        const wrapped = new Error(`agent-memory provenance registration failed: ${error && error.message}`);
        wrapped.code = PROVENANCE_FAILED;
        wrapped.cause = error;
        throw wrapped;
      }
    }
  }

  // Rewrite ONLY the occurrence fields of an already-supported note: the guarded metadata evidence
  // list, the `source_memory_ids` column, and NEW projection lineage for the appended references. The
  // body, key, summary, type, fidelity, revision and confirmation counters/timestamps are untouched.
  function appendOccurrences({ row, am, merged, resolved }) {
    const meta = readMetadata(row.metadata_json) || {};
    const prior = meta.agent_memory && typeof meta.agent_memory === 'object' ? meta.agent_memory : am;
    const persisted = merged.list.map((ref) => persistedEvidence(ref));
    getDb().prepare('UPDATE knowledge SET metadata_json = ?, source_memory_ids = ? WHERE id = ?')
      .run(
        JSON.stringify({ ...meta, agent_memory: { ...prior, evidence: persisted } }),
        JSON.stringify(persisted.map((ref) => ref.source_id)),
        row.id,
      );
    const addedKeys = new Set(merged.added.map((ref) => occurrenceKey(ref)));
    register(row.id, resolved.filter((ref) => addedKeys.has(occurrenceKey(ref))));
  }

  return { register, appendOccurrences };
}

module.exports = {
  LOOKUP_BOUND,
  LOOKUP_PROBE,
  LOOKUP_SQL,
  MAX_OCCURRENCES,
  PROVENANCE_FAILED,
  occurrenceKey,
  mergeOccurrences,
  createAssertionEquivalences,
  createProvenanceWriter,
};
