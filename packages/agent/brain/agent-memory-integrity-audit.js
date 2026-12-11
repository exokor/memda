'use strict';

// The EXPLICIT integrity
// classifier (policy 2) for ONE bounded page of `knowledge` rows.
//
// WHY A SECOND POLICY. Policy 1 (`brain/agent-memory-audit.js`) classifies from the LEGACY triple and
// `isOwnerAttributed` alone: it can say "this row is not provably the owner's" but it cannot say "the
// source it quotes proves a MACHINE composed it". Policy 2 is the deliberate, explicit audit that
// reads the ACTUAL stored source proof for every cited source:
//
//   * `conversation-v2:<stable_key>` — the exact stored projection row's own text/root and its
//     retained `authority_json`, handed to the SHARED retained-custody reader
//     (`packages/shared/agent-memory-stored-authority.js`), which RECOMPUTES the proof. The actor is read from
//     that validated envelope directly — never inferred from `kind`, `provenance`, a session title, a
//     root initiator, `extraction_method`, or the candidate JSON alone.
//   * `<memories.id>` — a stored memory row, owner-attributed only through the shared
//     `isOwnerAttributed` contract. A refused legacy coding type (`coding_session_user_message` and
//     its siblings) is UNKNOWN authorship, never proof of a machine: missing owner authority is not
//     positive machine evidence.
//   * a native namespace (`claude-memory` / `codex-memory`) or the `memory-file` extraction method is
//     ALWAYS valuable and is never a candidate.
//
//     owner-actor source        -> valuable (protected:owner_source)
//     native source/namespace   -> valuable (protected:native_source)
//     every source machine      -> noise candidate  (machine_source_assertion)
//     any unknown/unresolved    -> unsupported      (report-only, never a candidate)
//
// The DUPLICATE class is deliberately NARROWER than policy 1's whole-row equality: a supported
// canonical duplicate needs real owner-attributed sources, whole-assertion fidelity re-validated
// through the SAME write door the writer used (`createEvidenceResolver` + `validateWriteFidelity`),
// the SAME verified scope/kind/type, the shared `assertionFingerprint` (scope + whole assertion) and
// an IDENTICAL normalized evidence set (source id + full revision + quote + authority snapshot). It
// never merges a different occurrence provenance or a different survivor content implicitly.
//
// PURE FACTORY over `getDb`: no initialization, migration, filesystem, network, model call or timer.
// It reads rows through prepared statements and nothing else, and it returns plain data (fixed
// reason literals only — no source text, body, path or database id is ever echoed into a result).

const crypto = require('node:crypto');

const { assertionFingerprint, FIDELITY_VERSION } = require('@memda/shared/agent-memory-faithfulness');
// The ONE shared answer-local quote predicate, used by
// this audit's INDEPENDENT resolver for a PROVED-OWNER projection ref only. Every other path (machine
// and native sources, stored memory rows) keeps its raw literal comparison, and the raw source hash,
// the row hash, the source digest and the protection/quarantine policy are all unchanged.
const { ownerTextIncludes } = require('@memda/shared/owner-answer-text');
const { readStoredSourceAuthority } = require('@memda/shared/agent-memory-stored-authority');
const {
  createEvidenceResolver, hashSourceContent, isOwnerAttributed, REFUSED_LEGACY_CODING_TYPES,
} = require('./agent-memory-evidence');
const { validateWriteFidelity, storedAuthoritySnapshot } = require('./agent-memory-write-fidelity');

const INTEGRITY_POLICY_VERSION = 2;
const AGENT_MEMORY_KEY = 'agent_memory';
const CANONICAL_EXTRACTION_METHOD = 'agent-memory';
const PROJECTION_PREFIX = 'conversation-v2:';
// The public bounds: <= 20 refs at <= 2000 characters each, and a bounded indexed
// assertion lookup. Overflow is REPORT-ONLY — a truncated subset is never treated as the whole set.
const MAX_REFS = 20;
const MAX_QUOTE = 2000;
const MAX_ASSERTION_LOOKUP = 26;
const SCOPE_KINDS = new Set(['session', 'repository', 'global']);
// Actors that POSITIVELY prove a machine/application author. Everything else that is not the owner is
// unknown, and unknown is report-only.
const MACHINE_ACTORS = new Set(['application', 'peer']);
const NATIVE_SOURCE_NAMESPACES = new Set(['claude-memory', 'codex-memory']);
// The capture policy whose notes passed the write-door fidelity check. Only those can back a supported
// duplicate; an older paraphrase is unknown and is never upgraded by this audit.
const VALIDATED_NOTE_POLICY_VERSION = 3;
const SOURCE_DIGEST_DOMAIN = 'memda.agent-memory-integrity.source-digest.v1';

// The fixed candidate reasons policy 2 may emit, and the classification they belong to. A manifest
// validator accepts nothing outside this table.
const CANDIDATE_REASONS = Object.freeze({
  noise: Object.freeze(['machine_source_assertion']),
  duplicate: Object.freeze(['exact_assertion_duplicate']),
});

function _stableJson(value) {
  if (value === undefined || value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(_stableJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${_stableJson(value[key])}`).join(',')}}`;
}

function _sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function _rowHash(row) {
  return _sha256(_stableJson(row));
}

function _s(value) {
  return typeof value === 'string' ? value : '';
}

function _plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function _unsupported(reason) {
  return { classification: 'unsupported', reason, candidate: false };
}

function _valuable(reason) {
  return { classification: 'valuable', reason, candidate: false };
}

function createAgentMemoryIntegrityAudit({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('agent-memory-integrity-audit requires a getDb function');
  const resolver = createEvidenceResolver({ getDb });
  let statements = null;
  let statementsDb = null;

  function _stmts() {
    const db = getDb();
    if (db !== statementsDb) {
      statementsDb = db;
      statements = {
        // The COMPLETE projection row: the source digest commits to the whole stored row (metadata
        // drift under byte-identical text must move it), not just the columns this classifier reads.
        projection: db.prepare('SELECT * FROM conversation_projection_v2 WHERE stable_key = ?'),
        memory: db.prepare('SELECT * FROM memories WHERE id = ?'),
        // The bounded indexed lookup behind `knowledge_agent_assertion`: same expression and the same
        // partial-index predicates, strictly earlier and still active. `LIMIT` is one past the bound so
        // an overflow is DETECTED rather than silently truncated.
        fingerprint: db.prepare(`SELECT k.rowid AS rowid, k.* FROM knowledge k
            WHERE k.rowid < ?
              AND k.status = 'active'
              AND k.extraction_method = 'agent-memory'
              AND json_valid(k.metadata_json)
              AND json_extract(k.metadata_json, '$.agent_memory.assertion_fingerprint') = ?
            ORDER BY k.rowid LIMIT ?`),
      };
    }
    return statements;
  }

  // Malformed metadata is never a note container (report-only, never a candidate).
  function _parseMetadata(raw) {
    if (raw === null || raw === undefined || raw === '') return { ok: true, value: null };
    if (typeof raw !== 'string') return { ok: false };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false };
    }
    if (!_plainObject(parsed)) return { ok: false };
    return { ok: true, value: parsed };
  }

  // Resolve ONE cited source to its ACTUAL stored row and its validated actor. `null` means no such
  // source exists (unresolved), which is report-only.
  function _readSource(sourceId) {
    const id = _s(sourceId).trim();
    if (!id) return null;
    if (id.startsWith(PROJECTION_PREFIX)) {
      const key = id.slice(PROJECTION_PREFIX.length);
      if (!key) return null;
      const row = _stmts().projection.get(key);
      if (!row || Number(row.visible) !== 1) return null;
      const text = _s(row.text);
      const authority = typeof row.authority_json === 'string' && row.authority_json
        ? readStoredSourceAuthority(row.authority_json, {
          stable_key: key, text, ctm_session_id: _s(row.session_id),
        })
        : null;
      const state = authority && typeof authority.state === 'string' ? authority.state : 'unknown';
      const origin = authority && _plainObject(authority.origin) ? authority.origin : null;
      const actor = state === 'proved' && origin && typeof origin.actor === 'string' ? origin.actor : '';
      return {
        kind: 'projection',
        sourceId: id,
        content: text,
        rowHash: _rowHash(row),
        state,
        // The VALIDATED actor, or empty string for "the stored proof does not name one".
        actor: actor || 'unknown',
      };
    }
    const row = _stmts().memory.get(id);
    if (!row) return null;
    const native = NATIVE_SOURCE_NAMESPACES.has(_s(row.source));
    const type = _s(row.memory_type).trim().toLowerCase();
    let actor = 'unknown';
    if (native) actor = 'native';
    else if (isOwnerAttributed(row)) actor = 'owner';
    else if (REFUSED_LEGACY_CODING_TYPES.has(type)) actor = 'unknown'; // never machine proof
    return {
      kind: 'memory',
      sourceId: id,
      content: _s(row.content),
      rowHash: _rowHash(row),
      state: 'stored',
      actor,
    };
  }

  // The note's cited evidence, bounded and strictly typed. Anything else is missing provenance.
  function _refsOf(am) {
    const raw = am && am.evidence;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_REFS) {
      return { ok: false, reason: 'invalid_refs' };
    }
    const list = [];
    for (const entry of raw) {
      if (!_plainObject(entry)) return { ok: false, reason: 'invalid_refs' };
      const sourceId = _s(entry.source_id).trim();
      if (!sourceId) return { ok: false, reason: 'invalid_refs' };
      if (typeof entry.revision !== 'string' || !/^[0-9a-f]{64}$/.test(entry.revision)) {
        return { ok: false, reason: 'stale_revision' };
      }
      if (typeof entry.quote !== 'string' || !entry.quote || entry.quote.length > MAX_QUOTE) {
        return { ok: false, reason: 'invalid_ref' };
      }
      list.push({
        source_id: sourceId,
        revision: entry.revision,
        role: _s(entry.role),
        quote: entry.quote,
        authority: _plainObject(entry.authority) ? entry.authority : null,
      });
    }
    return { ok: true, list };
  }

  // Resolve every ref against the ACTUAL stored source: the full source hash must equal the stored
  // revision and the stored quote must be a literal span of the actual source text.
  //
  // For a PROVED-OWNER projection row the semantic source is the owner's DECODED ANSWER
  // sections, so a note whose quote came from the harness envelope — the agent's own question — no
  // longer resolves and is reported `invalid_ref` (unsupported, report-only: never a cleanup candidate
  // and never deleted). The raw hash comparison above and everything else here stay RAW.
  function _resolveRefs(list) {
    const resolved = [];
    for (const ref of list) {
      const source = _readSource(ref.source_id);
      if (!source) return { ok: false, reason: 'unresolved_source' };
      if (hashSourceContent(source.content) !== ref.revision) return { ok: false, reason: 'stale_revision' };
      const ownerSemantic = source.kind === 'projection' && source.actor === 'owner';
      const contained = ownerSemantic
        ? ownerTextIncludes(source.content, ref.quote)
        : source.content.includes(ref.quote);
      if (!contained) return { ok: false, reason: 'invalid_ref' };
      resolved.push({ ref, source });
    }
    return { ok: true, resolved };
  }

  // The deterministic policy-2 source digest: over the ACTUAL stored source rows (their complete-row
  // hash), the validated custody state/actor, and the stored reference. A change of actor with byte-
  // identical text, a moved source row, a changed revision or a changed quote all change this value.
  function _sourceDigest(resolved) {
    const parts = resolved.map((entry) => ({
      source_id: entry.ref.source_id,
      revision: entry.ref.revision,
      quote_sha256: _sha256(entry.ref.quote),
      row_hash: entry.source.rowHash,
      state: entry.source.state,
      actor: entry.source.actor,
    }));
    parts.sort((a, b) => `${a.source_id}\u0000${a.revision}`.localeCompare(`${b.source_id}\u0000${b.revision}`));
    return _sha256(`${SOURCE_DIGEST_DOMAIN}\n${_stableJson(parts)}`);
  }

  // The normalized evidence SET used for exact-duplicate equivalence: source id + FULL revision +
  // quote + the validated authority snapshot (a NESTED tuple, never a delimiter-composed string),
  // reduced to UNIQUE tuples and order-insensitive. A genuinely canonical set — a note that cites the
  // same reference twice is the same evidence as one that cites it once, and nothing else is merged:
  // a different source, revision, quote or authority snapshot is a different tuple.
  function _evidenceKey(resolved) {
    const tuples = resolved.map((entry) => {
      const snapshot = storedAuthoritySnapshot(entry.ref);
      return [
        entry.ref.source_id, entry.ref.revision, entry.ref.quote,
        snapshot === null ? null : [snapshot.origin_id, snapshot.authority_revision, snapshot.binding_revision],
      ];
    });
    const unique = [...new Map(tuples.map((tuple) => [JSON.stringify(tuple), tuple])).values()]
      .map((tuple) => JSON.stringify(tuple)).sort();
    return JSON.stringify(unique);
  }

  // The note's verified scope, or null when the block does not carry one.
  function _scopeOf(am) {
    const scope = am && am.scope;
    if (!_plainObject(scope)) return null;
    const kind = _s(scope.kind);
    const id = _s(scope.id);
    if (!SCOPE_KINDS.has(kind) || !id) return null;
    return { kind, id };
  }

  // The source's own PROVEN historical scope must reach the note's trusted scope. `source_scope` comes
  // from the validated retained custody (`resolver.resolveEvidence`'s internal field), never from the
  // note's own `scope_verified` label or from its serialized evidence: the pure content check
  // (`validateWriteFidelity`) does not run the writer's `_bindEvidence`, so only this check proves that
  // a projection cited under a repository scope was actually authored in THAT repository.
  function _scopeProved(resolved, scope) {
    for (const entry of resolved) {
      if (entry.kind !== 'projection') continue; // a stored memory row carries no historical binding
      const sourceScope = entry.source_scope;
      if (!sourceScope) return false;
      if (scope.kind === 'session') {
        if (_s(sourceScope.session_id) !== scope.id) return false;
        continue;
      }
      if (scope.kind === 'repository') {
        // The source's memory repository when it has one, else its source repository — exactly the
        // writer's rule. A MISSING historical repository is a refusal, never an assumed alias.
        const historical = _s(sourceScope.memory_repository_id) || _s(sourceScope.repository_id);
        if (!historical || historical !== scope.id) return false;
      }
      // A global reach is proved by the shared reach guard inside validateWriteFidelity, not here.
    }
    return true;
  }

  // Whole-assertion fidelity through the SAME write door the writer used, driven by the note's OWN
  // stored v1 record (`am.fidelity`) — never reconstructed from the note. A row without a version-1
  // record, or one the source does not carry, is report-only and is never upgraded.
  function _validatedNote(am, scope) {
    const evidence = am.evidence;
    const validate = resolver.resolveEvidence(evidence);
    if (!validate.ok) return { ok: false, reason: 'invalid_evidence' };
    const stored = am.fidelity;
    if (!_plainObject(stored) || stored.version !== FIDELITY_VERSION) return { ok: false, reason: 'missing_fidelity' };
    const result = validateWriteFidelity({
      note: {
        body: am.body,
        summary: am.summary,
        why: am.why === undefined ? null : am.why,
        how_to_apply: am.how_to_apply === undefined ? null : am.how_to_apply,
      },
      scope,
      sources: validate.resolved,
      faithfulness: stored,
    });
    if (!result.ok) return { ok: false, reason: 'assertion_content_mismatch' };
    if (!_scopeProved(validate.resolved, scope)) return { ok: false, reason: 'source_scope_mismatch' };
    return { ok: true, fingerprint: result.value.assertion_fingerprint };
  }

  // Shared setup: canonical note block + verified scope + resolved refs. Every failure reason here is
  // a REPORT-ONLY reason.
  function _analyze(row) {
    const meta = _parseMetadata(row.metadata_json);
    if (!meta.ok) return { ok: false, reason: 'malformed_metadata' };
    const am = meta.value ? meta.value[AGENT_MEMORY_KEY] : null;
    if (!_plainObject(am)) return { ok: false, reason: 'malformed_am' };
    if (am.scope_verified !== true) return { ok: false, reason: 'unverified_scope' };
    const scope = _scopeOf(am);
    if (!scope) return { ok: false, reason: 'unverified_scope' };
    if (meta.value && Object.prototype.hasOwnProperty.call(meta.value, 'agent_memory_audit')) {
      return { ok: false, reason: 'existing_audit_stamp' };
    }
    const refs = _refsOf(am);
    if (!refs.ok) return { ok: false, reason: refs.reason };
    const resolution = _resolveRefs(refs.list);
    if (!resolution.ok) return { ok: false, reason: resolution.reason };
    return { ok: true, am, scope, resolved: resolution.resolved };
  }

  // Classify ONE row under policy 2. `candidate:true` is the only thing that can reach a manifest.
  function classify(row) {
    const method = _s(row.extraction_method);
    const meta = _parseMetadata(row.metadata_json);
    const namespace = meta.ok && meta.value ? _s(meta.value.source) : '';
    // Native documents are ALWAYS valuable, whatever else the row says.
    if (method === 'memory-file' || NATIVE_SOURCE_NAMESPACES.has(namespace)) return _valuable('protected:native_source');
    if (_s(row.status) !== 'active') {
      return {
        classification: _s(row.status) === 'superseded' ? 'superseded' : 'archive',
        reason: 'inactive_status',
        candidate: false,
      };
    }
    // A row this policy cannot read is report-only: unknown legacy origin is never cleaned up.
    if (method !== CANONICAL_EXTRACTION_METHOD) return _unsupported('unknown_legacy_source');
    const analysis = _analyze(row);
    if (!analysis.ok) return _unsupported(analysis.reason);
    const { am, scope, resolved } = analysis;
    if (resolved.some((entry) => entry.source.actor === 'native')) return _valuable('protected:native_source');
    // ANY positively owner-attributed source protects the note from the machine-source rule. The
    // (narrower) duplicate rule is the only thing that can still make such a note a candidate.
    if (resolved.some((entry) => entry.source.actor === 'owner')) {
      const duplicate = classifyDuplicate(row, analysis);
      if (!duplicate.ok) return _valuable('supported');
      const survivor = findSurvivor(row, analysis, duplicate);
      if (!survivor.ok) return _unsupported(survivor.reason);
      if (!survivor.survivor) return _valuable('supported');
      return {
        classification: 'duplicate',
        reason: 'exact_assertion_duplicate',
        candidate: true,
        source_digest: duplicate.source_digest,
        survivor_id: survivor.survivor.id,
        survivor_rowid: survivor.survivor.rowid,
        survivor_hash: survivor.survivor.hash,
        survivor_source_digest: survivor.survivor.source_digest,
      };
    }
    // Any source whose authorship is unresolved makes the whole assertion unknown — report-only.
    if (resolved.some((entry) => !MACHINE_ACTORS.has(entry.source.actor))) {
      return _unsupported('source_authority_unknown');
    }
    // EVERY cited source positively proves a machine/application author. The assertion is noise only
    // when the note's own body is literally carried by that machine text — the positive suffices, and
    // an old policy-2 note need not pass the newer write-door fidelity check.
    const body = _s(am.body);
    if (!body.trim()) return _unsupported('malformed_am');
    if (!resolved.some((entry) => entry.source.content.includes(body))) return _unsupported('body_not_in_source');
    return {
      classification: 'noise',
      reason: 'machine_source_assertion',
      candidate: true,
      source_digest: _sourceDigest(resolved),
    };
  }

  // The exact-duplicate path: real owner sources, whole-assertion fidelity through the write door, the
  // shared assertion fingerprint, and an IDENTICAL normalized evidence set. Returns a report-only
  // reason rather than a candidate whenever any of those is not provable.
  function classifyDuplicate(row, analysis) {
    const { am, scope, resolved } = analysis;
    if (!resolved.every((entry) => entry.source.actor === 'owner')) return { ok: false, reason: 'source_authority_unknown' };
    if (Number(am.policy_version) !== VALIDATED_NOTE_POLICY_VERSION) return { ok: false, reason: 'legacy_policy_version' };
    const validated = _validatedNote(am, scope);
    if (!validated.ok) return { ok: false, reason: validated.reason };
    const stored = _s(am.assertion_fingerprint);
    if (!/^[0-9a-f]{64}$/.test(stored)) return { ok: false, reason: 'missing_assertion_fingerprint' };
    if (stored !== validated.fingerprint) return { ok: false, reason: 'assertion_fingerprint_mismatch' };
    const recomputed = assertionFingerprint({ scope, assertion_quote: _s(am.body) });
    if (!recomputed.ok || recomputed.fingerprint !== stored) return { ok: false, reason: 'assertion_fingerprint_mismatch' };
    return { ok: true, fingerprint: stored, evidence_key: _evidenceKey(resolved), source_digest: _sourceDigest(resolved) };
  }

  // The bounded indexed lookup behind `knowledge_agent_assertion`, plus the exact-equivalence filter.
  // Overflow (more than MAX_ASSERTION_LOOKUP earlier rows share the fingerprint) is REPORT-ONLY: a
  // truncated subset is never presented as the whole candidate set.
  function findSurvivor(row, analysis, duplicate) {
    const candidates = _stmts().fingerprint.all(row.rowid, duplicate.fingerprint, MAX_ASSERTION_LOOKUP + 1);
    if (candidates.length > MAX_ASSERTION_LOOKUP) return { ok: false, reason: 'assertion_lookup_overflow' };
    const { am } = analysis;
    for (const survivor of candidates) {
      if (_s(survivor.status) !== 'active') continue;
      const survivorAnalysis = _analyze(survivor);
      if (!survivorAnalysis.ok) continue;
      if (survivorAnalysis.scope.kind !== analysis.scope.kind
        || survivorAnalysis.scope.id !== analysis.scope.id) continue;
      const survivorKind = _s(survivorAnalysis.am.type) || _s(survivorAnalysis.am.kind);
      const candidateKind = _s(am.type) || _s(am.kind);
      if (survivorKind !== candidateKind) continue;
      if (_s(survivorAnalysis.am.body) !== _s(am.body)) continue;
      if (_evidenceKey(survivorAnalysis.resolved) !== duplicate.evidence_key) continue;
      const survivorDuplicate = classifyDuplicate(survivor, survivorAnalysis);
      if (!survivorDuplicate.ok) continue;
      if (survivorDuplicate.fingerprint !== duplicate.fingerprint) continue;
      return {
        ok: true,
        survivor: {
          id: _s(survivor.id),
          rowid: Number(survivor.rowid),
          hash: _rowHash(survivor),
          source_digest: survivorDuplicate.source_digest,
        },
      };
    }
    return { ok: true, survivor: null };
  }

  // The digest-bearing analysis the audit's apply path re-runs INSIDE its transaction, so a source
  // actor/text/row drift between plan and apply is refused before any write.
  function analyzeRow(row) {
    const analysis = _analyze(row);
    if (!analysis.ok) return { ok: false, reason: analysis.reason };
    return { ok: true, analysis, source_digest: _sourceDigest(analysis.resolved) };
  }

  return { classify, classifyDuplicate, findSurvivor, analyzeRow };
}

module.exports = createAgentMemoryIntegrityAudit;
module.exports.INTEGRITY_POLICY_VERSION = INTEGRITY_POLICY_VERSION;
module.exports.MAX_REFS = MAX_REFS;
module.exports.MAX_QUOTE = MAX_QUOTE;
module.exports.MAX_ASSERTION_LOOKUP = MAX_ASSERTION_LOOKUP;
module.exports.CANDIDATE_REASONS = CANDIDATE_REASONS;
module.exports.stableJson = _stableJson;
module.exports.computeRowHash = _rowHash;
