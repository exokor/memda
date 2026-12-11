'use strict';

// The ONE scoped read path behind
// `memda_memory_recall`.
//
// WHAT IT IS. A thin, read-only resolver over the EXISTING knowledge store: it asks
// `brain.searchKnowledge` for notes the caller's trusted identity may automatically see
// (`memoryScope` folds the scope predicate into SQL before the lexical LIMIT), then re-reads every
// candidate through the storage module (`brain/agent-memory.js#readAgentMemory`) so the note it hands
// back is the canonical, scope-verified one — never a raw row the search happened to rank.
//
// WHAT IT IS NOT. It performs no write of any kind: no confidence bump, no `times_confirmed`
// increment, no `markKnowledgeUsed` / recall-accounting row, no cache. Retrieval is not evidence that
// the model used the note, so a read must not be allowed to look like confirmation.
//
// It keeps that true while answering
// the question — which notes did recall return, and how often does one note repeat inside one
// session? The final note list is handed to lib/mcp-usage.js's `noteMemoryExposure`, which counts it
// in THIS PROCESS's memory only; the counters land later, with the 60 s usage flush. The
// surface label rides in on `identity.surface` (the tool layer's `context.memoryTelemetry.surface`)
// and the proof per note is derived from the admission path itself — see `_proofFor`.
//
// EVIDENCE IS RE-VALIDATED ON THE WAY OUT. A stored note is only usable while every one of its
// evidence references still resolves to an owner-attributed source whose content hash matches the
// recorded revision and still contains the recorded quote. A note whose evidence went stale (source
// edited/removed, role tightened) is OMITTED — counted in diagnostics, never silently returned as
// if the source still backed it. The check is deliberately scope-only: a note written from another
// session of the SAME verified repository is readable, so no current-writing-session check is
// imposed on reads (`_bindEvidence` is a WRITE-side rule).
//
// STANDING GUIDANCE. When a query matches nothing, an ordinary "continue" prompt would otherwise get
// no help at all. A single bounded SQL query may then contribute at most min(requested limit, TWO)
// active, scope-verified preference/procedure notes for the caller's own session/repository — the
// same eligibility SQL, the same LIMIT-before-slice rule, and never a global note unrelated to the
// caller's scope. Its window is a CANDIDATE window (<= MAX_STANDING_CANDIDATES), so an invalid-first
// standing row costs a scan instead of the whole fallback.
//
// Bounds: ONE scoped lexical search asks for at most MAX_VALIDATION_CANDIDATES candidates;
// every distinct id is validated at most once, in rank order, and validation stops as soon as the
// requested OUTPUT (<= MAX_CANDIDATES, default 5) is filled. An invalid-first ranking therefore costs
// candidates, never the whole answer: stale-evidence, foreign-scope and statically truncated rows
// consume the window rather than the quota. The standing-guidance query is ONE indexed statement
// bounded by MAX_STANDING_CANDIDATES, and its scans are charged to the SAME 50-id budget. No KNN, no
// second model call, no recursive retry and no unbounded scan on any path.
//
// STATUS IS RE-CHECKED AT READ TIME. Candidates are selected by an awaited search, so between
// selection and the re-read a note can be forgotten (`retracted`) or replaced by a correction
// (`superseded`); the explicit read returns those rows on purpose, and automatic recall must not.

const { createEvidenceResolver, PROJECTION_PREFIX } = require('./agent-memory-evidence');
const errorSink = require('../lib/error-sink');
const { compareStoredAuthority, validateWriteFidelity } = require('./agent-memory-write-fidelity');
// A stated writing rule is proved under its OWN fixed proof
// scope (its reach is its surface, not a phrase), so its write-time fingerprint is the one recomputed
// here; a summarized one is proved by its stored `basis` instead of evidence.
// A `routing` rule reuses EXACTLY that lifecycle — a stated
// one is re-proved under ROUTING_PROOF_SCOPE, a capability/summarized one carries its structured
// payload instead of evidence — so this module reads both rule types through the ONE generalization
// (`TYPES`) rather than a second, parallel implementation.
const {
  WRITING_TYPE, ROUTING_TYPE, TYPES, statedProof, routingProof, validateSummarizedBasis,
} = require('./agent-memory-writing');
// The `claim` note type. A STATED claim is
// proved at the write door under `CLAIM_PROOF_SCOPE` (`claimStatedProof`), exactly as a stated writing
// rule is under its own proof scope; a LEARNED claim (measured|probed|induced) carries no owner
// quotation — its proof is its `basis` — so it is re-validated here the way a SUMMARIZED writing rule is.
// Its DOMAIN is what decides whether two delivered claims disagree (`getClaimDomain().conflicts`).
const {
  CLAIM_TYPE, CLAIM_LOOP_WRITER, claimStatedProof, validateClaimNote, getClaimDomain, isLearnedClaim,
} = require('./agent-memory-claims');
// A running FACT is a note
// type of its own and is delivered by SUBJECT focus, never by ordinary text recall. Its type constant
// is read from the module that owns it, so the exclusion below names no kind or aspect by hand.
const { FACT_NOTE_TYPE } = require('./running-facts');
// The automatic-surface
// usefulness standing. A note the judge has called irrelevant twice, with no useful verdict for its
// current revision, is not an automatic candidate — the rule itself lives in the new brain module.
const { suppressedAutomaticNoteIds } = require('./automatic-note-standing');
// The situation slot. The
// store/check modules are required LAZILY (below) so this read path never loads a database merely to
// describe them; only a recall that actually asks for the slot pays for it.
const EMPTY_SITUATION = Object.freeze({ facts: [] });
const { buildScopeFilterSql, memoryNoteProof } = require('./knowledge-search');
const { SOURCE_INTEGRITY_OMISSION_REASONS } = require('@memda/shared/agent-memory-contract');
// The SAME signal-term policy
// the scoped search builds its FTS MATCH from, so "this prompt carried no signal term" is decided by
// the one helper that actually decides it (`knowledge-search.js` calls these two functions).
const { automaticMemoryQueryTerms, buildAutomaticMatchQuery } = require('@memda/shared/agent-memory-query');
// The ONE bound on the ids a turn
// reports as withheld. Imported from its owner (`memory-planner.js`) rather than copied, so a change to
// the bound can never leave this path disagreeing with the verifier and CTM's ledger leaf.
const { MAX_SHADOW_IDS } = require('../memory/memory-planner');

const MAX_CANDIDATES = 10;
const DEFAULT_LIMIT = 5;
const STANDING_GUIDANCE_LIMIT = 2;
// The recall READ policy this module implements, and its two bounded windows. The
// validation window is what makes an invalid-first ranking cost a candidate slot instead of the whole
// answer; the standing window keeps the zero-match fallback (<= 2 notes) from being starved by an
// invalid-first standing row.
const RECALL_POLICY_VERSION = 3;
const MAX_VALIDATION_CANDIDATES = 50;
// Per a product decision:
// the DEPTH each of the planner's OWN queries is asked for (`_plannedRows` only — the unplanned lexical
// leg keeps MAX_VALIDATION_CANDIDATES byte for byte). The study sized the selector against a planner leg that
// returned a deeper row set than the default, which is what makes the merged pool deep enough for the
// verifier's 10-note card (memory-verifier.js#VERIFIER_CARD_SIZE) to hold real candidates.
//
// It does NOT shrink the top of the pool: a row's merged score is its MAX over the queries that returned
// it (below), so any row in the merged top N is in the top N of the one query that gave it that score —
// asking each query for 20 therefore yields exactly the merged top 20, not a truncation of it.
const PLANNED_QUERY_DEPTH = 20;
const MAX_STANDING_CANDIDATES = 10;
// The no-repeat window the caller may name: the SAME bound the recall tool accepts
// (lib/agent-memory-tools.js#MAX_EXCLUDE_IDS / MAX_EXCLUDE_ID_CHARS), so a store that is called
// directly can never honour a wider list than the wire contract carries.
const MAX_EXCLUDE_IDS = 64;
const MAX_EXCLUDE_ID_CHARS = 200;

// The planned leg's per-call embed budget, so a stalled
// provider can never push a recall past its own window — `min(QUERY_EMBED_TIMEOUT_MS, recall budget −
// LOCAL_RESERVE)`. The two owners' constants are MIRRORED as literals, never imported, for the SAME
// layering reason `lib/agent-memory-tools.js` mirrors `population-readthrough.js`'s RECALL_BUDGET_MS
// (a brain module takes no dependency edge on the tool layer):
//   QUERY_EMBED_TIMEOUT_MS = 2000 — brain/knowledge-search.js (the standalone 2 s cap a read never extends)
//   RECALL_BUDGET_MS = 1500, LOCAL_RESERVE_MS = 500 — lib/agent-memory-tools.js (whole recall / local reserve)
// With the nominal constants this is 1000 ms; knowledge-search.js clamps whatever is passed to the SAME
// standalone cap and, on timeout, answers from its lexical rows (`_vectorCandidates`'s catch).
const QUERY_EMBED_TIMEOUT_MS = 2000;
const RECALL_BUDGET_MS = 1500;
const LOCAL_RESERVE_MS = 500;
const VECTOR_LEG_TIMEOUT_MS = Math.min(QUERY_EMBED_TIMEOUT_MS, RECALL_BUDGET_MS - LOCAL_RESERVE_MS);

// The shared cap on a canonical assertion: the SAME bound the write-door fidelity contract enforces
// (`packages/shared/agent-memory-faithfulness.js#MAX_ASSERTION`), so a readable note can never carry an
// assertion the writer would have refused. The canonical projection is never truncated — a note whose
// stored assertion is somehow longer is an omission, not a clipped rendering.
const MAX_ASSERTION = 2000;

// The FIXED reason-code allowlist behind `observation.omission_counts`. A key can only ever be one of
// these literals: a code this module does not know (a future/foreign read reason, or anything that is
// not one of these strings) collapses to `omitted`, so no free text, note body, query, path, token or
// exception string can ever become an observation key. The order here is the render order.
const OMISSION_CODES = Object.freeze([
  'not_found', 'invalid_context', 'invalid_id', 'scope_not_permitted', 'inactive', 'retracted',
  'legacy_capture_unverified', 'stale_evidence', 'source_unavailable',
  'not_native', 'native_body_capped', 'native_overridden', 'binding_unavailable', 'binding_path_unproven',
  'override_lookup_failed', 'source_unresolved', 'source_ambiguous', 'source_missing', 'source_archived',
  'source_mismatch', 'source_private', 'source_generated_artifact', 'source_type_unsupported',
  'source_changed_during_read', 'source_content_changed', 'source_description_changed', 'source_name_changed',
  'source_revision_mismatch', 'source_revision_unknown', 'source_snapshot_mismatch', 'source_type_changed',
  'source_encoding_invalid', 'source_unreadable', 'source_too_large',
  'invalid_quote', 'quote_mismatch', 'revision_mismatch', 'role_mismatch', 'source_not_found',
  // The ONE shared SOURCE-INTEGRITY vocabulary — the note was a
  // candidate, but its own proof no longer holds. Spread from the shared contract so this list, CTM's
  // broker allowlist and Memda's usage-reason vocabulary can never drift.
  ...SOURCE_INTEGRITY_OMISSION_REASONS,
  'omitted',
]);
const OMISSION_CODE_SET = new Set(OMISSION_CODES);
// Usage-quality: a canonical note written under an older capture policy is not
// automatically eligible. The search leg's SQL already excludes it (buildScopeFilterSql); this
// read-time re-check makes the omission TYPED and independent of the retrieval that produced the
// id, so a candidate can never be rendered from a legacy row. Explicit read/correct/forget are
// untouched — they do not come through here.
// Raised to 3 with the write-door fidelity contract: a policy-2 row predates the
// extractive assertion/fidelity check, so its readable content is not a re-validated owner assertion.
// Legacy rows are omitted from AUTOMATIC recall only — no status mutation, no deletion, and explicit
// read/correct/forget/history keep working on every policy version.
const MIN_CAPTURE_POLICY_VERSION = 3;

let _brain = null;
let _storage = null;

function _getBrain() {
  if (!_brain) _brain = require('../brain');
  return _brain;
}

// The vector-leg switch, DEFAULT OFF pending a replay that can
// measure it (the replay brain is built from frozen turns and carries no embedding index, so no candidate
// gain is measurable yet — the EM ruled it lands switched off). It gates ONLY the planner's OWN planned
// legs (`_plannedRows`); the unplanned lexical leg keeps `embedding:false` byte for byte, and unset
// restores today's planned call EXACTLY (`embedding:false`, no embed-timeout argument). `1` turns the
// planned vector leg on.
//
// Read through the flag seam (lint:flag-read refuses a raw process.env read outside lib/env-flags.js),
// required LAZILY so this module stays loadable with no env plumbing — the same shape
// `brain/note-claims.js#noteClaimSupersede` and `brain/agent-memory-writing.js` already use.
let _vectorLegFlags = null;
function plannedVectorLeg() {
  if (_vectorLegFlags === null) {
    _vectorLegFlags = require('../lib/env-flags');
    _vectorLegFlags.registerFlag('MEMDA_MEMORY_VECTOR_LEG', {
      kind: 'bool',
      default: false,
      desc: 'On the planner\'s own planned recall queries, ask the scoped '
        + 'search for the hybrid lexical+vector (RRF) leg instead of lexical-only. Default OFF (pending a '
        + 'replay that can measure it: the replay brain carries no vectors); 1 turns the planned vector '
        + 'leg on, unset restores today\'s planned call exactly (embedding:false, no embed-timeout argument).',
    });
  }
  return _vectorLegFlags.boolFlag('MEMDA_MEMORY_VECTOR_LEG', false);
}

// The caller's ALREADY-OPEN brain handle, or
// null. The offline judge seam (`noteProjectionForRow`) may run with no store at all (a pure unit test),
// so this NEVER opens one: it reads the handle only when this process already holds it. With no handle
// the derived note carries no cross-note `newer:` lines — exactly the pre-claim-index render.
function _claimIndexDb() {
  try {
    const brain = _getBrain();
    return typeof brain.isDbOpen === 'function' && brain.isDbOpen() ? brain.getDb() : null;
  } catch {
    return null; // expected: no reachable brain module/handle here -- no claim index, no `newer:` line
  }
}

// The storage core (brain/agent-memory.js) is a factory over the existing brain exports — the same
// construction loops/brain-custom-writes.js uses, so a read sees exactly the rows a write produced.
function _getStorage() {
  if (!_storage) {
    const brain = _getBrain();
    _storage = require('./agent-memory')({
      getDb: () => brain.getDb(),
      insertKnowledge: (...args) => brain.insertKnowledge(...args),
      getKnowledge: (id) => brain.getKnowledge(id),
      updateKnowledgeStatus: (id, status) => brain.updateKnowledgeStatus(id, status),
      registerPromptArtifactProvenance: (input) => brain.registerPromptArtifactProvenance(input),
      detectRuleHostHygiene: (input) => brain.detectRuleHostHygiene(input),
    });
  }
  return _storage;
}

function _context(identity) {
  return {
    session_id: identity && identity.session_id,
    repository_id: identity && identity.repository_id,
    // The SEPARATE portable repository axis, forwarded verbatim
    // from CTM's authenticated scope answer, so the store's read/eligibility predicate admits exactly
    // the identities CTM proved (`packages/shared/agent-memory-scoped-repositories.js`). It is never derived
    // here and never aliased to the local id.
    //
    // It is ALSO the caller fact the STAMPED read is decided against — a stamped
    // replica is admitted only for this portable id — and it rides the context as DATA (never ambient
    // state), the same way the store already carries it.
    memory_repository_id: (identity && identity.memory_repository_id) || null,
    // The caller CLASS — this read is served FOR another machine, whose files
    // are not on this disk, so the stamped branch applies to every row. Set by the wire dispatcher's own
    // member identity only; `false` (every local caller) keeps today's predicate exactly.
    remote_caller: identity && identity.remote_caller === true,
    allow_global: Boolean(identity && identity.allow_global),
    // The trusted native binding the caller's scope answer carried, forwarded verbatim so the
    // storage read can re-prove a native document against the caller's own repository.
    native_memory: (identity && identity.native_memory) || null,
  };
}

// An absent/unverified local native binding is a TYPED OMISSION, not silence — the caller
// must be able to tell "this repository has no verified native binding" from "the native read found
// nothing here". Only the FIXED reason code travels; never an error, a path or a source name. The
// ordinary canonical notes are unaffected: this only ever appends a diagnostic entry.
function _nativeOmissions(native) {
  const reasons = native && Array.isArray(native.reasons) ? native.reasons : [];
  return reasons.includes('native_binding_unavailable') ? [{ code: 'native_binding_unavailable' }] : [];
}

// Validate one stored note's evidence against the CURRENT source rows (read-only). Returns
// { ok:true, resolved } or { ok:false, reason } with the evidence module's own refusal code.
//
// `resolved` entries carry the source CONTENT and the source's CURRENT authority snapshot for
// INTERNAL use only (`createEvidenceResolver` returns them); nothing here serializes either, and the
// caller hashes/compares them in memory. The evidence module's own revision/role/quote refusals stay
// TYPED (`role_mismatch`, `revision_mismatch`, `quote_mismatch`, `source_not_found`, ...).
function _evidenceCurrent(evidence) {
  const resolver = createEvidenceResolver({ getDb: () => _getBrain().getDb() });
  let result;
  try {
    result = resolver.resolveEvidence(evidence);
  } catch (error) {
    // REPORT: a source-validation throw is a stale/unknown source, never a healthy note.
    return { ok: false, reason: 'source_unavailable', error: (error && error.message) || '' };
  }
  if (!result || !result.ok) return { ok: false, reason: (result && result.reason) || 'invalid_evidence' };
  // Reads do not impose a current-session check, but a note may never cite a source it cannot show.
  if (!result.resolved.length) return { ok: false, reason: 'invalid_evidence' };
  return { ok: true, resolved: result.resolved };
}

// A cited PROJECTION reference is the one evidence shape whose authority can MOVE while its text stays
// byte-identical (retained custody can be reclassified or re-proved). Every projection reference must
// therefore carry the snapshot it was written under, and that snapshot must still match the source's
// CURRENT proof. The comparison itself is the write-fidelity module's exported rule — never a copy.
// A non-projection (plain stored memory) reference has no custody axis and keeps its existing
// revision/role/quote semantics.
function _projectionRef(sourceId) {
  return typeof sourceId === 'string' && sourceId.startsWith(PROJECTION_PREFIX);
}

function _authorityCurrent(readEvidence, resolved) {
  const refs = Array.isArray(readEvidence) ? readEvidence : [];
  const bySource = new Map();
  for (const ref of resolved) {
    if (ref && typeof ref.source_id === 'string' && !bySource.has(ref.source_id)) bySource.set(ref.source_id, ref);
  }
  for (const ref of refs) {
    if (!_projectionRef(ref && ref.source_id)) continue;
    // A projection ref with NO stored snapshot (or one that is malformed) is not a re-proven
    // reference: policy-3 writes always persist it, so its absence means custody cannot be re-proved.
    const current = bySource.get(ref.source_id) || null;
    const comparison = compareStoredAuthority(ref, current ? current.authority : null);
    if (!comparison.ok) return { ok: false, reason: comparison.reason };
    if (comparison.legacy) return { ok: false, reason: 'source_authority_changed' };
  }
  return { ok: true };
}

// A learned claim THE DOMAIN ITSELF pairs with an active stated claim is never delivered
// beside it — the owner's own words win. The domain's predicate decides on payload; a predicate that
// throws keeps the owner's claim in force (the learned one is dropped), mirroring the write door.
function _claimConflicts(def, learned, stated) {
  try {
    return def.conflicts(learned, stated) === true;
  } catch {
    /* expected: a throwing conflict predicate keeps the owner's claim in force */
    return true;
  }
}

// Drop, IN PLACE, every LEARNED claim that its own domain's `conflicts` pairs
// with an ACTIVE stated claim delivered in the same result — the owner's own words win. Same domain,
// and the predicate decides on payload; a domain that declares no `conflicts` drops nothing. It lives
// here (rather than inline in `recallAgentMemory`, whose own-line budget the merge union filled) and
// runs before `rank` is assigned, so the returned positions still read 1..n.
function _dropClaimSupersededNotes(notes) {
  const claims = notes.filter((note) => note.claim === true);
  if (!claims.length) return;
  const dropped = new Set();
  for (const claim of claims) {
    if (claim.origin === 'stated') continue;
    const def = getClaimDomain(claim.domain);
    if (!def || typeof def.conflicts !== 'function') continue;
    for (const other of claims) {
      if (other === claim || other.origin !== 'stated' || other.domain !== claim.domain) continue;
      if (_claimConflicts(def, claim, other)) { dropped.add(claim.id); break; }
    }
  }
  if (!dropped.size) return;
  for (let i = notes.length - 1; i >= 0; i -= 1) {
    if (dropped.has(notes[i].id)) notes.splice(i, 1);
  }
}

// Re-derive one canonical note's readable content from the ACTUAL resolved sources and re-check the
// assertion identity the writer stored. A note whose fidelity record is absent/malformed, whose
// content no longer re-derives from the current source, or whose recomputed fingerprint disagrees
// with the stored one is `assertion_unverified` — an omission, never a rendered note.
function _assertionCurrent(read, resolved) {
  const note = read.note || {};
  // Mirrors the WRITING_TYPE branch below: a claim's proof is not a word-for-word
  // quotation of a source. A STATED claim was proved at the door under `CLAIM_PROOF_SCOPE` (its reach
  // is its domain + `applies_when`, so no generalization phrase is required), so it is re-derived with
  // the SAME proof; a LEARNED claim carries no owner quotation at all — its proof is its own `basis`,
  // re-run through `validateClaimNote` exactly as a summarized writing rule's is. The claim overlay
  // (`domain`/`applies_when`) this re-validation needs is already on `note`, copied there by
  // `readAgentMemory` (CLAIM_OVERLAY_FIELDS), so no second store read is made here.
  if (note.type === CLAIM_TYPE) {
    if (isLearnedClaim(note)) {
      const validated = validateClaimNote(note, { writer: CLAIM_LOOP_WRITER, activeStated: [] });
      return validated.ok ? { ok: true } : { ok: false, reason: 'assertion_unverified' };
    }
    let proved;
    try {
      proved = claimStatedProof(note, resolved);
    } catch (error) {
      // REPORT: a proof that throws is an unverified claim, never a healthy note.
      return { ok: false, reason: 'assertion_unverified', error: (error && error.message) || '' };
    }
    if (!proved || !proved.ok) return { ok: false, reason: 'assertion_unverified' };
    if (proved.value.assertion_fingerprint !== read.assertion_fingerprint) {
      return { ok: false, reason: 'assertion_unverified' };
    }
    return { ok: true };
  }
  if (note.fidelity === null || note.fidelity === undefined) {
    return { ok: false, reason: 'assertion_unverified' };
  }
  let fidelity;
  try {
    // A STATED writing rule was proved at the door under `WRITING_PROOF_SCOPE` (its reach is
    // its surface, so no phrase is required), so the re-derivation must use the SAME proof scope or
    // every stated rule would read as `assertion_unverified`. Every other type keeps the stored scope.
    // A STATED routing rule is the same shape under `ROUTING_PROOF_SCOPE` — one rule, two
    // rule types — so it takes the same branch rather than falling into the stored-scope path.
    if (note.type === WRITING_TYPE) fidelity = statedProof(note, resolved);
    else if (note.type === ROUTING_TYPE) fidelity = routingProof(note, resolved);
    else {
      fidelity = validateWriteFidelity({
        note, scope: read.scope, sources: resolved, faithfulness: note.fidelity,
      });
    }
  } catch (error) {
    // REPORT: a fidelity-check throw is an unverified assertion, never a healthy note.
    return { ok: false, reason: 'assertion_unverified', error: (error && error.message) || '' };
  }
  if (!fidelity || !fidelity.ok) return { ok: false, reason: 'assertion_unverified' };
  if (fidelity.value.assertion_fingerprint !== read.assertion_fingerprint) {
    return { ok: false, reason: 'assertion_unverified' };
  }
  return { ok: true };
}

// One note projection.
//
// A CANONICAL note IS the owner's own assertion: it carries the WHOLE validated assertion (bounded by
// the shared 2000-character cap, never truncated) and is labelled `owner_assertion`, so a reader can
// never mistake it for a summary. A native derived DOCUMENT keeps the historical short projection —
// its eligibility is its own re-proved raw-file binding, and its prose is imported file text, not an
// owner assertion — so this never changes the native contract.
function _projection(read, sources) {
  const note = read.note || {};
  const projection = {
    id: read.id,
    revision: read.revision,
    status: read.status,
    kind: note.type || '',
    summary: note.summary || '',
    why: typeof note.why === 'string' ? note.why : null,
    how_to_apply: typeof note.how_to_apply === 'string' ? note.how_to_apply : null,
    scope: note.scope || read.scope || null,
    // A native derived DOCUMENT is labelled as such all the way to the brief, so a reader can never
    // mistake imported file prose for an owner quotation.
    provenance: read.provenance === 'derived-document' ? 'derived-document' : null,
    sources,
  };
  if (read.provenance === 'derived-document') {
    // A native derived DOCUMENT carries its
    // currency — the file's as-of date and its newest dated body lines — so the LIVE injection shows the
    // SAME two fields the offline judge projection and the raw/stamped proofs already carry (all three
    // are fed by `agent-memory-native.js#derivedNoteFromRow`, which computes them at read time). A
    // legacy row with neither value stays null/[] and the renderer adds no line, so this is byte-neutral
    // for every note that has no body currency.
    return {
      ...projection,
      as_of: typeof note.as_of === 'string' ? note.as_of : null,
      latest_updates: Array.isArray(note.latest_updates) ? note.latest_updates : [],
      // The cross-note `newer:` lines the
      // shared builder (`agent-memory-native.js#derivedNoteFromRow`) computed for this note's own
      // (entity, dimension) claims. Kept on the projection verbatim so the LIVE injection, the offline
      // judge seam and the raw/stamped proofs all render the SAME lines; empty for a row that states no
      // superseded claim, so the renderer adds nothing.
      newer_lines: Array.isArray(note.newer_lines) ? note.newer_lines : [],
    };
  }
  // A WRITING rule is NOT rendered as an owner assertion paragraph — the line renders
  // its `summary` beside its surface, its origin and (for a learned rule) its basis. It is labelled
  // `writing_rule` so the renderer can never mistake it for a canonical assertion, and it carries the
  // origin/basis the line needs (a stated rule's proof is its surface, so no body is required).
  if (note.type === WRITING_TYPE) {
    return {
      ...projection,
      writing_rule: true,
      applies_to: note.applies_to || null,
      origin: typeof note.origin === 'string' ? note.origin : null,
      basis: note.basis || null,
      updated_at: read.updated_at ?? null,
    };
  }
  // A ROUTING rule gets the same treatment — it is a stored RULE, not an owner
  // assertion paragraph, so it is labelled `routing_rule` and carries the payload the consumer
  // reads: its origin, the role/model/route it names, the job it keys on, its verdict, its
  // `prefer` and its counts. A stated rule's proof is its scope (see _assertionCurrent), so no body is
  // required here; a capability rule is keyed by ROUTE and names the tool it lacks.
  if (note.type === ROUTING_TYPE) {
    const routing = note.routing && typeof note.routing === 'object' ? note.routing : {};
    const str = (value) => (typeof value === 'string' ? value : null);
    return {
      ...projection,
      routing_rule: true,
      // The code-derived rule key rides the projection. A CELL rule is keyed
      // `routing/cell/<pair_key>/<cell>`, so a consumer (the CTM lead policy) can match the row it is
      // asking about; a learned/capability/stated rule carries its own key unchanged.
      key: str(note.key),
      origin: str(routing.origin),
      role: str(routing.role),
      model: str(routing.model),
      route: str(routing.route),
      // A LEARNED rule's `job` is the class/shape/need object (projected exactly as before). A
      // CALIBRATED CELL rule's `job` is the CELL STRING itself — carried verbatim, never flattened to
      // `{}`, so the cell identity survives the read.
      job: routing.job && typeof routing.job === 'object' ? routing.job : (str(routing.job) || {}),
      verdict: str(routing.verdict),
      prefer: str(routing.prefer),
      counts: routing.counts && typeof routing.counts === 'object' ? routing.counts : null,
      said: str(routing.said),
      updated_at: read.updated_at ?? null,
    };
  }
  // A CLAIM is rendered as its own line — its domain, its origin wording and (for a learned
  // claim) the basis that is its proof — never as an owner assertion paragraph. It is labelled
  // `claim: true` so the renderer can never mistake it for a canonical note, and it carries the
  // overlay (`domain`/`applies_when`/`payload`/`standing`) — read straight off `note`, which
  // `readAgentMemory` populated from CLAIM_OVERLAY_FIELDS — that the renderer and the same-result
  // conflict rule read.
  if (note.type === CLAIM_TYPE) {
    return {
      ...projection,
      claim: true,
      domain: typeof note.domain === 'string' ? note.domain : null,
      origin: typeof note.origin === 'string' ? note.origin : null,
      basis: note.basis || null,
      applies_when: note.applies_when || null,
      payload: note.payload || null,
      standing: note.standing || null,
      updated_at: read.updated_at ?? null,
    };
  }
  const body = typeof note.body === 'string' ? note.body : '';
  if (!body || body.length > MAX_ASSERTION) return null;
  return { ...projection, owner_assertion: true, body };
}

// Project ONE STORED `knowledge` row
// into the EXACT note object the automatic briefing renders, for an OFFLINE reader
// (memory/memory-judge.js) that holds the row but none of the caller identity the live read needs.
//
// The live path builds this object through `readAgentMemory`: a session/repository scope for a canonical
// note, and a re-proved raw FILE (or a stamped proof) for a native derived document (the method note
// records the same gap). The judge has neither, so this seam rebuilds the SAME read shape from the row
// alone — the two branches `readAgentMemory` itself takes (agent-memory.js: memory-file -> the native
// reader's derived document, built by the native module's OWN `derivedNoteFromRow`, never a copy of its
// rules; otherwise the stored `metadata.agent_memory` envelope) — and hands it to the ONE projection
// `_projection` above; no projection field is derived here. Returns null when the row is not a
// projectable note, so the caller falls back to its own row text (memory-judge.js#noteTextForJudge) —
// never a silent empty card.
function noteProjectionForRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  let metadata = {};
  if (typeof row.metadata_json === 'string' && row.metadata_json) {
    try {
      const parsed = JSON.parse(row.metadata_json);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      metadata = parsed;
    } catch {
      // expected: a non-JSON metadata_json carries no note fields — the row is not projectable
      return null;
    }
  }
  const str = (value) => (typeof value === 'string' && value ? value : null);
  if (row.extraction_method === 'memory-file') {
    // Required lazily: the native reader is loaded through brain/agent-memory.js, and this module is
    // loaded from the brain proxy — a top-level edge risks a require cycle with no behavioural gain.
    // The note is the native module's OWN row-only builder, never a second copy of its rules —
    // so the judge grades the SAME note the raw-file and stamped proofs build.
    const { derivedNoteFromRow, nativeSourceMemoryIds } = require('./agent-memory-native');
    // A native row's scope comes from the CALLER context, which an offline reader does not have; the
    // briefing renders its own `scope: unknown` fallback (method note).
    const note = derivedNoteFromRow(row, metadata, { scope: null, db: _claimIndexDb() });
    // The `sources` line mirrors the LIVE read's evidence: the source-memory the row cites (the raw-file
    // proof uses the backing memory id; the stamped proof `cited || row.id`), never the file path key.
    const cited = nativeSourceMemoryIds(row);
    const sources = cited.length ? cited : [String(row.id)];
    return _projection({ id: row.id, revision: 1, status: row.status, scope: null, note, provenance: 'derived-document' }, sources);
  }
  const am = metadata.agent_memory;
  if (!am || typeof am !== 'object' || Array.isArray(am)) return null;
  const type = str(am.type) || str(am.kind) || '';
  const scope = am.scope && typeof am.scope === 'object' && !Array.isArray(am.scope) ? am.scope : null;
  const revisionNumber = Number(am.revision);
  const revision = Number.isFinite(revisionNumber) && revisionNumber > 0 ? Math.floor(revisionNumber) : 1;
  // The reader maps `type = type || kind` and stamps the row's write time; both ride the projection.
  return _projection(
    { id: row.id, revision, status: row.status, scope, note: { ...am, type, updated_at: row.valid_from ?? null }, provenance: null },
    [],
  );
}

// WHICH proof admitted a note, in the closed three-value vocabulary
// ('file' | 'stamp' | 'agent') the exposure counters are keyed on. The rule is the dispatcher's own
// (brain/agent-memory-native.js#readNativeMemory): a native row is admitted through the STAMPED branch
// when the origin ledger calls the row FOREIGN, or when the read is served for a REMOTE caller;
// every other native row is admitted by this machine's own raw-FILE proof, and an agent-written
// canonical note carries neither. The predicate itself lives in the ONE shared helper the chat surface
// also uses, so the two recall surfaces cannot drift about what "stamped" means.
function _proofFor(read, identity) {
  if (read.provenance !== 'derived-document') return 'agent';
  if (identity && identity.remote_caller === true) return 'stamp';
  return memoryNoteProof({ extractionMethod: 'memory-file', rowId: read.id, db: _getBrain().getDb() });
}

// Hand the FINAL note list to this process's exposure counters. Nothing is
// written here — the counters land with the 60 s usage flush — and nothing here may fail a
// recall that has already produced notes: this is telemetry. `identity.surface` is the CLOSED surface
// vocabulary ('automatic' | 'explicit' | 'chat'); lib/mcp-usage.js drops anything else (including a
// caller that has not been taught the field), so an unlabelled read is counted nowhere rather than
// counted as something it is not.
function _noteExposure(identity, notes, proofById) {
  if (!identity || typeof identity.surface !== 'string' || !identity.surface) return;
  try {
    // Required lazily: lib/mcp-usage.js belongs to the telemetry layer, and the brain must not take a
    // require-time dependency on it merely to count what a read returned.
    require('../lib/mcp-usage').noteMemoryExposure({
      surface: identity.surface,
      sessionId: identity.session_id || null,
      notes: notes.map((note) => ({ id: note.id, revision: note.revision, proof: proofById.get(note.id) })),
    });
  } catch {
    /* expected: telemetry is best-effort — a counting fault never fails a recall that already answered */
  }
}

// The fusion score `knowledge-search` computed for a returned note, rounded to 4
// decimals, or null when the row carried no finite score (a standing-guidance note, or any future leg
// that pushes a note without a scored search row). It is the row's own number, never re-derived here.
function _fusionScore(row) {
  return row && Number.isFinite(row.score) ? Math.round(row.score * 1e4) / 1e4 : null;
}

// Read + evidence-validate one candidate id. Returns { note, proof } or { code } — the omission reason,
// which the caller reports (typed diagnostic + bounded count). Every REFUSAL it owns is returned as a
// code: a row that is not a note, is out of scope, or disappeared between the search and this read is an
// OMISSION, never rendered. A storage/DB fault inside the read is NOT swallowed here — it propagates
// exactly as it did before, so a real defect is never disguised as an ordinary omission.
function _readCandidate(id, identity, type) {
  const read = _getStorage().readAgentMemory({ id, context: _context(identity) });
  if (!read || !read.ok || !read.found) {
    // A row that is not a canonical note, is out of scope, or disappeared between the search and the
    // read: omitted, never rendered.
    return { code: (read && read.reason) || 'not_found' };
  }
  // ACTIVE ONLY, re-checked HERE. The explicit read deliberately returns retracted rows so a caller
  // can inspect correction state, and the search leg is awaited, so a row that was active when it was
  // SELECTED may be forgotten (`retracted`) or superseded by a correction (`superseded`) before this
  // read. Only the CURRENT status decides: an automatic brief never injects a note the owner has
  // retracted or replaced.
  if (read.status !== 'active') {
    return { code: read.status === 'retracted' ? 'retracted' : 'inactive' };
  }
  // A canonical note the automatic lane may not surface: it was written before the verified
  // capture policy, or carries a malformed one. STRICT-safe check: only a safe INTEGER >= the
  // minimum counts, so a numeric string or float can never read as verified. Typed omission, with no
  // status mutation and no deletion.
  if (read.provenance !== 'derived-document'
    && !(Number.isSafeInteger(read.policy_version) && read.policy_version >= MIN_CAPTURE_POLICY_VERSION)) {
    return { code: 'legacy_capture_unverified' };
  }
  // A native derived document proves its own source on this very read (raw file, hash, snapshot,
  // binding), so its DOCUMENT evidence is never pushed through the user-quotation resolver.
  //
  const noteType = read.note ? read.note.type : null;
  // A running FACT is never delivered by ordinary text recall —
  // only by subject focus (situationFor). This row is a candidate here only if a broad scope search
  // proposed it; it is OUT of every automatic recall request, reported with the module's existing
  // `scope_not_permitted` literal ("this row is not permitted in this request"), and no new omission
  // vocabulary is minted. Touch nothing else about the row: it is never mutated or deleted.
  // The guard compares the note's OWN type name (`FACT_NOTE_TYPE`, `'running-fact'`): the bare word
  // `fact` is already the note envelope's MemoryKind compatibility alias for `project`
  // (`brain/agent-memory.js` TYPE_CATEGORY), so it cannot be the discriminator — see that constant.
  if (noteType === FACT_NOTE_TYPE) return { code: 'scope_not_permitted' };
  // A TYPED recall (`{type:'routing'}`) admits ONE knowledge type and nothing else.
  // The type is the request's own contract, so a row of another type is OUT of this candidate set —
  // reported with the module's existing `scope_not_permitted` literal, because that is exactly what it
  // is (this row is not permitted in this request), and no new omission vocabulary is minted here.
  // With no `type` nothing changes: every type keeps the eligibility it has today.
  if (type && noteType !== type) return { code: 'scope_not_permitted' };
  // A SUMMARIZED writing rule proves itself with its stored `basis`, not with evidence — it has
  // none — so the evidence/authority/assertion legs are replaced by re-running
  // `validateSummarizedBasis` on the stored note. A rule whose basis no longer validates (e.g. a
  // measure corpus that was below the floor when it was written, or a malformed row) is OMITTED with
  // the module's existing `assertion_unverified` code, never rendered. A STATED writing rule keeps
  // every existing leg (with its own proof scope — see _assertionCurrent).
  //
  // A routing rule the owner did NOT state (a learned/summarized one, or a capability rule)
  // is the same shape — its proof is the structured payload the write door validated and the writer
  // gate that produced it, never a quotation — so it takes the same evidence-free branch. A STATED
  // routing rule keeps every leg, exactly like a stated writing rule.
  //
  // A claim's overlay (domain, situation, payload, standing) rides the canonical read note
  // itself (`readAgentMemory` copies CLAIM_OVERLAY_FIELDS onto it), so nothing has to be fetched here.
  const isClaim = read.provenance !== 'derived-document' && noteType === CLAIM_TYPE;
  const learnedClaim = isClaim && read.note.origin !== 'stated';
  const summarizedWriting = read.provenance !== 'derived-document'
    && noteType === WRITING_TYPE && read.note.origin === 'summarized';
  const payloadOnlyRouting = read.provenance !== 'derived-document'
    && noteType === ROUTING_TYPE && read.note.origin !== 'stated';
  if (summarizedWriting) {
    const basis = validateSummarizedBasis(read.note);
    if (!basis.ok) return { code: 'assertion_unverified' };
  } else if (payloadOnlyRouting) {
    // Nothing to re-prove beyond what the read already re-checked: the row is active, scope-verified,
    // capture-policy-clean and carries its validated payload (asserted by _projection below).
  } else if (learnedClaim) {
    // A learned claim carries no source quotation (its evidence list is empty) — its proof
    // is its own `basis`, so the evidence/authority legs below are replaced by re-validating the note,
    // exactly as a summarized writing rule is. The re-validation itself lives in `_assertionCurrent`.
    const assertion = _assertionCurrent(read, []);
    if (!assertion.ok) return { code: assertion.reason };
  } else if (read.provenance !== 'derived-document') {
    const evidence = _evidenceCurrent(read.evidence);
    if (!evidence.ok) {
      return { code: evidence.reason === 'invalid_evidence' ? 'stale_evidence' : evidence.reason };
    }
    // Every cited PROJECTION reference must still match the custody it was written under, and the
    // note's own assertion must still re-derive from the CURRENT source.
    const authority = _authorityCurrent(read.evidence, evidence.resolved);
    if (!authority.ok) return { code: authority.reason };
    const assertion = _assertionCurrent(read, evidence.resolved);
    if (!assertion.ok) return { code: assertion.reason };
  }
  // A canonical note cannot be rendered without its whole validated assertion; a native derived
  // document never carries one.
  const projection = _projection(read, read.evidence.map((ref) => ref.source_id));
  if (!projection) return { code: 'assertion_unverified' };
  return { note: projection, proof: _proofFor(read, identity) };
}

// The bounded observation: counts, the fixed window size and reason-keyed counts — never a
// note body, a query, a path, a token or an exception string. SELECTION IS NOT DELIVERY AND NOT USE:
// these numbers describe what this read path examined and selected, nothing about what a caller
// rendered, delivered or confirmed.
function _count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function _observation({ selected = 0, scanned = 0, windowExhausted = false, omissionCounts = null } = {}) {
  const scannedCount = Math.min(_count(scanned), MAX_VALIDATION_CANDIDATES);
  const selectedCount = Math.min(_count(selected), MAX_CANDIDATES);
  const counts = {};
  if (omissionCounts) {
    for (const code of OMISSION_CODES) {
      const n = _count(omissionCounts.get(code));
      if (n > 0) counts[code] = n;
    }
  }
  return {
    selected: selectedCount,
    scanned: scannedCount,
    omitted: Math.max(0, scannedCount - selectedCount),
    scan_limit: MAX_VALIDATION_CANDIDATES,
    window_exhausted: windowExhausted === true,
    omission_counts: counts,
  };
}

// One omission code as an OBSERVATION key: a known literal passes through, anything else collapses
// into the single `omitted` bucket (never a raw reason string).
function _omissionKey(code) {
  return typeof code === 'string' && OMISSION_CODE_SET.has(code) ? code : 'omitted';
}

// The bounded standing-guidance query: at most `window` (<= MAX_STANDING_CANDIDATES) active,
// scope-verified preference/procedure notes for the caller's own session/repository. `window` is a
// CANDIDATE window, not an output count: the caller validates up to min(limit, TWO) of them and stops
// at its output target, so an invalid-first standing row can no longer starve the fallback. The
// `buildScopeFilterSql` predicate is the SAME eligibility rule the search legs use (guarded JSON
// extraction, active-only, LIMIT before any slice); the extra conditions narrow it to the two typed
// kinds, so a query with no match never degrades into an unrelated note. The caller's own `limit` is
// honoured on the way OUT: a request for ONE note can never come back with two.
//
// `excludeIds` are the ids this call has ALREADY examined (the query leg's window). They are excluded
// INSIDE this statement, before its LIMIT — never skipped after it. Skipping after the LIMIT would
// spend the whole window on candidates the caller has just refused, which is exactly the starvation
// observed in production: the query leg's invalid head is also the fallback's confidence head, so a
// valid candidate ranked just below it would never be reached even though 40 validation slots remain.
// The list is bounded by the SAME validation budget (<= MAX_VALIDATION_CANDIDATES parameters), so this
// stays one bounded statement.
function _standingGuidanceIds(identity, window, excludeIds = []) {
  const limit = Math.max(1, Math.min(Math.floor(Number(window) || 0) || 1, MAX_STANDING_CANDIDATES));
  const exclude = [...new Set((Array.isArray(excludeIds) ? excludeIds : [])
    .filter((id) => typeof id === 'string' && id))].slice(0, MAX_VALIDATION_CANDIDATES);
  const excludeSql = exclude.length ? ` AND k.id NOT IN (${exclude.map(() => '?').join(',')})` : '';
  const scope = buildScopeFilterSql({
    session_id: identity.session_id,
    repository_id: identity.repository_id || null,
    // The standing-guidance statement is the SAME eligibility rule as the search
    // legs, so it must admit the same two exact repository identities — never one more.
    memory_repository_id: identity.memory_repository_id || null,
    // The standing statement is the SAME rule, so a remote caller's fallback leg must
    // omit the stamped branch's origin term exactly as the search legs do.
    remote_caller: identity.remote_caller === true,
    native_memory: identity.native_memory || null,
  });
  // The kind gate keeps the standing fallback to preferences/procedures: a canonical preference/
  // procedure note, or a native USER/FEEDBACK document (which maps to `preference`). A native
  // project/reference document is never standing guidance, and no branch reaches global scope.
  // The two terms the indexes cover are spelled with the IDENTICAL CASE expression the index DDL
  // uses (brain/knowledge-recall-index-schema.js), because an expression index is matched by
  // parsed-expression equality — a bare `json_extract` here would leave both indexes unused. The CASE is
  // semantically free: `scope.sql` already carries a GLOBAL `json_valid(k.metadata_json)` conjunct, so
  // every row that can reach this term has valid JSON, where the CASE returns exactly what the bare
  // `json_extract` returned. The terms no index covers (`$.agent_memory.type` / `$.agent_memory.kind`)
  // keep their bare form — they are protected by that same global conjunct.
  const sql = 'SELECT k.id FROM knowledge k WHERE 1 = 1' + scope.sql + excludeSql
    + ' AND ((' + "CASE WHEN json_valid(k.metadata_json) THEN json_extract(k.metadata_json,'$.agent_memory.scope.kind') END IN ('session','repository')"
    + " AND COALESCE(json_extract(k.metadata_json,'$.agent_memory.type'), json_extract(k.metadata_json,'$.agent_memory.kind')) IN ('preference','procedure')"
    + ') OR (k.extraction_method = \'memory-file\''
    + " AND CASE WHEN json_valid(k.metadata_json) THEN json_extract(k.metadata_json,'$.type') END IN ('user','feedback')))"
    + ' ORDER BY COALESCE(k.confidence, 0) DESC, k.rowid DESC LIMIT ?';
  try {
    return _getBrain().getDb().prepare(sql).all(...scope.params, ...exclude, limit).slice(0, limit).map((row) => row.id);
  } catch (error) {
    // REPORT: a failed guidance query is an empty guidance set, never a failed recall.
    return { failed: (error && error.message) || '' };
  }
}

/**
 * The session's OWN situation — the running facts it focuses on (the subjects its
 * tool calls touched, plus the branch/repository/programs/model route it holds) and every pool-class
 * fact — as DATA for the caller's briefing. Nothing is rendered here.
 *
 * The session context is built from the caller's TRUSTED identity and the query alone: a missing
 * branch/program_ids/model_route is simply "this session holds none", never an error. `excluded` is
 * the caller's no-repeat window — a fact row id already delivered to this session is left out, and a
 * NEW revision (a new row id) is delivered again. A situation fault NEVER fails recall: it is
 * REPORTED and answered as no facts.
 *
 * The store is required LAZILY so a text recall that never carries the slot pays nothing for it.
 */
async function _situationForRecall(identity, prompt, excluded) {
  let facts;
  try {
    facts = require('./running-facts');
  } catch (error) {
    // REPORT: a store that cannot be loaded is "no situation", never a failed recall.
    errorSink.report('agent-memory-recall', 'situation-load', error);
    return EMPTY_SITUATION;
  }
  if (!facts._enabled()) return EMPTY_SITUATION;
  const programIds = Array.isArray(identity && identity.program_ids)
    ? identity.program_ids.filter((id) => typeof id === 'string' && id)
    : [];
  const sessionCtx = {
    callerSessionId: (identity && typeof identity.session_id === 'string')
      ? identity.session_id.trim()
      : '',
    repositoryId: (identity && identity.repository_id) || null,
    branch: (identity && identity.branch) || null,
    programIds,
    modelRoute: (identity && identity.model_route) || null,
    prompt: typeof prompt === 'string' ? prompt : '',
    now: Date.now(),
  };
  try {
    const situation = await facts.situationFor(sessionCtx);
    const list = Array.isArray(situation && situation.facts) ? situation.facts : [];
    const delivered = list.filter((fact) => !(fact && excluded && excluded.has(fact.id)));
    return {
      // On the automatic surface: a running fact its latest current-revision verdict has
      // stood down is withheld by the SAME rule and the SAME gate as the candidate window
      // (`_suppressedForWindow`) — automatic only, fail-open, and its OWN set (never merged into
      // `excluded`). The explicit surface and an unlabelled caller are unchanged.
      facts: _withoutSuppressedFacts(identity, delivered),
      focus: Array.isArray(situation && situation.focus) ? situation.focus : [],
    };
  } catch (error) {
    // REPORT: a situation fault is never a failed recall — the caller is told "no facts".
    errorSink.report('agent-memory-recall', 'situation', error);
    return EMPTY_SITUATION;
  }
}

/**
 * No-repeat delivery: the caller's already-delivered exclusion window, as a Set. The ids are
 * refused in EVERY leg, and — the point — skipped INSIDE the selection walk, never trimmed off the
 * finished answer: a note that is already delivered cannot spend the caller's result budget, so the
 * next eligible candidate takes its place. Bounded exactly like the wire contract (64 ids of <= 200
 * characters); a missing or non-array `excludeIds` is the empty set, so a caller that passes none (or
 * an empty list) takes the pre-no-repeat path byte for byte.
 */
function _excludedIdSet(excludeIds) {
  const excluded = new Set();
  if (!Array.isArray(excludeIds)) return excluded;
  for (const id of excludeIds) {
    if (excluded.size >= MAX_EXCLUDE_IDS) break;
    if (typeof id === 'string' && id && id.length <= MAX_EXCLUDE_ID_CHARS) excluded.add(id);
  }
  return excluded;
}

/**
 * The notes the judge has STOOD DOWN, for the candidate window only, and on
 * the AUTOMATIC surface only.
 *
 * The surface is the CLOSED transport label the tool layer resolved — `identity.surface` (set by
 * lib/agent-memory-tools.js#_readerIdentity from `_memorySurface(context)`: CTM's per-prompt hook
 * stamps `automatic`, a direct/stdio `memda_memory_recall` is `explicit`, an unlabelled caller has no
 * field at all). Only `automatic` is suppressed, so EXPLICIT recall output is byte-for-byte unchanged;
 * an unlabelled read keeps today's behaviour rather than being suppressed by omission.
 *
 * The caller keeps the result as its OWN set, never merged into `excluded`: that set is capped at
 * MAX_EXCLUDE_IDS and also filters the situation facts, and neither may be disturbed by this rule. A
 * stood-down id is skipped like an excluded one on both the scored leg and the standing-guidance leg
 * (pre-LIMIT in its statement and again in its loop).
 *
 * It FAILS OPEN end to end: a missing `memory_judgments` ledger, a missing knowledge row and every SQL
 * fault answer the empty set (the rule module owns that), so a standing lookup can never cost a recall
 * its notes.
 */
function _suppressedForWindow(identity, window) {
  const none = new Set();
  if (!identity || identity.surface !== 'automatic') return none;
  const ids = [];
  for (const row of window) {
    if (row && typeof row.id === 'string' && row.id) ids.push(row.id);
  }
  if (!ids.length) return none;
  let db = null;
  try {
    db = _getBrain().getDb();
  } catch {
    /* expected: no readable store here — nothing can be stood down, and recall keeps its notes */
    return none;
  }
  return suppressedAutomaticNoteIds(db, { noteIds: ids });
}

/**
 * The ONE scored-leg walk over the bounded candidate window. An already-delivered
 * (`excluded`) or stood-down (`suppressed`) id is refused BEFORE it is examined, so it costs neither an
 * output slot nor a validation slot; every survivor's note is pushed in rank order.
 * It also records the ids the STANDING RULE — never the
 * caller's own `excluded` window — skipped: window order, de-duplicated, bounded to MAX_SHADOW_IDS, so the
 * caller can hand them to the shadow arm and the judge can grade them again. The standing-guidance leg is
 * deliberately not walked here (its own SQL already drops stood-down ids).
 *
 * @returns {{withheld: number, standingWithheld: string[]}}
 */
function _walkCandidates({ window, excluded, suppressed, cap, notes, examine }) {
  let withheld = 0; // Rows refused before validation (excluded/suppressed); never in `scanned`
  const standingWithheld = [];
  for (const [rowIndex, row] of window.entries()) {
    if (notes.length >= cap) break; // the requested output is filled: stop reading
    if (!row || typeof row.id !== 'string' || !row.id) continue;
    if (excluded.has(row.id) || suppressed.has(row.id)) {
      if (suppressed.has(row.id) && !excluded.has(row.id)
          && standingWithheld.length < MAX_SHADOW_IDS && !standingWithheld.includes(row.id)) standingWithheld.push(row.id);
      withheld += 1; continue;
    }
    const note = examine(row.id);
    // The fusion score that RANKED this candidate rides out WITH the note, so a caller can
    // see the ranking evidence, not merely its order. It is the search row's own `score` (rounded to 4
    // decimals), or null for a window row that carried no finite one. Its provenance rides
    // beside it — a planned row's own sighting (`_plannedRows`), else this lexical leg (query fields null).
    if (note) { note.score = _fusionScore(row); note.recall_provenance = row._recall_provenance || { leg: 'lexical', query_index: null, query: null, query_rank: rowIndex + 1 }; notes.push(note); }
  }
  return { withheld, standingWithheld };
}

/**
 * The CALLER's OWN session artifacts, as note-shaped candidates, or `[]`.
 *
 * Required LAZILY and OPTIONALLY (see `memory/session-artifacts-candidates.js`): a recall that never
 * runs the leg pays nothing, and a standalone payload with no CTM checkout beside it answers no
 * candidates. The leg is asked for the CALLER's own CTM session only, and never on the HOME box a
 * read-through reached — a home holds no ledger for the caller, and asking its session-id filter would
 * be a read of the wrong machine's data, not a wider answer.
 *
 * The AUTOMATIC surface only: an explicit/direct read keeps exactly the notes it has always had.
 */
let _sessionArtifactsModule = null;
function _sessionArtifactNotes(identity, prompt, plannedQueries, cap) {
  if (!identity || identity.remote_caller === true) return [];
  if (identity.surface !== 'automatic') return [];
  const sessionId = typeof identity.session_id === 'string' ? identity.session_id.trim() : '';
  if (!sessionId) return [];
  try {
    if (!_sessionArtifactsModule) _sessionArtifactsModule = require('../memory/session-artifacts-candidates');
    return _sessionArtifactsModule.sessionArtifactCandidates({
      sessionId,
      query: typeof prompt === 'string' ? prompt : '',
      queries: plannedQueries,
      limit: Math.min(cap, _sessionArtifactsModule.MAX_CANDIDATES),
    });
  } catch (error) {
    // REPORT: a leg fault is "no session-artifacts candidates", never a failed recall.
    errorSink.report('agent-memory-recall', 'session-artifacts', error);
    return [];
  }
}

/**
 * Push the CALLER's OWN session artifacts — the work this session created or edited — AHEAD of
 * the brain window, so a follow-up turn can never be answered with nothing merely because the
 * session's own ledger is not a brain row. Each one is examined here exactly once (recorded in
 * `scanned`) and carries the `agent` proof, so the exposure counters and the bounded observation treat
 * it like any other returned candidate. The caller's own no-repeat window applies here exactly as it
 * does to every other leg: an `sa:` note already handed to this session since its last compaction is
 * still in the conversation, so it is not re-offered — and a compaction (the moment the session's own
 * work matters most) makes it eligible again. A turn whose rows match nothing adds no candidate; the
 * full listing is a different surface's job.
 *
 * The three output collections are the caller's own (`notes`, `scanned`, `proofById`), threaded in
 * rather than owned here, so the walk stays one accumulator.
 */
function _pushSessionArtifactNotes({ identity, prompt, plannedQueries, cap, notes, scanned, proofById, excluded }) {
  for (const note of _sessionArtifactNotes(identity, prompt, plannedQueries, cap)) {
    if (notes.length >= cap) break;
    if (excluded.has(note.id)) continue;
    scanned.add(note.id);
    proofById.set(note.id, 'agent');
    notes.push(note);
  }
}

/**
 * The recall result's `standing_withheld_ids`, present on the AUTOMATIC surface only and
 * only when non-empty, so explicit recall and an unlabelled caller stay byte-identical.
 */
function _standingWithheldField(identity, standingWithheld) {
  return identity && identity.surface === 'automatic' && standingWithheld.length
    ? { standing_withheld_ids: standingWithheld }
    : {};
}

/**
 * The RUNNING-FACT facts the standing rule stands
 * down on the automatic surface, removed from the delivered situation list. It is the SAME rule and
 * the SAME gate as the candidate window — `_suppressedForWindow` — so EXPLICIT recall and an
 * unlabelled caller are byte-for-byte unchanged, a missing ledger / missing row / SQL fault answers
 * "nothing suppressed" (fail open), and the withheld ids are a SUBSET of the delivered facts, never
 * merged into the caller's `excluded` set. `fact.id` is the knowledge row id the judge keys verdicts
 * by, exactly as for a note, so the same reader serves both surfaces.
 */
function _withoutSuppressedFacts(identity, facts) {
  if (!Array.isArray(facts) || !facts.length) return facts;
  const suppressed = _suppressedForWindow(identity, facts);
  if (!suppressed.size) return facts;
  return facts.filter((fact) => !(fact && suppressed.has(fact.id)));
}

/**
 * A memoised getter for the session's own situation — computed ONCE per recall,
 * from the caller's trusted identity and the query. It is independent of the lexical legs (facts are
 * delivered by SUBJECT, never by text), so a search fault still carries it, and a fault inside it can
 * never fail the recall (`_situationForRecall` answers "no facts").
 */
function _situationSlot(identity, prompt, excluded) {
  let promise = null;
  return () => {
    if (promise === null) promise = _situationForRecall(identity, prompt, excluded);
    return promise;
  };
}

// The closed scope object the SQL prefilter and its JS twin read —
// the local session/repository ids, the caller's PORTABLE repository id (so a canonical note written
// under it is recallable on every covered machine and nothing else becomes visible), the caller CLASS
// (`remote_caller` omits the stamped branch's origin term, because the caller's files are not on this
// disk; `false` — every local caller — keeps today's predicate exactly) and the native-memory block.
// Extracted so `recallAgentMemory` stays inside its function-size budget.
//
// The caller's own closed
// transport surface label rides along too, because `knowledge-search.js` gates the writing-rule
// exclusion on it — the automatic prompt-time leg must not spend a candidate slot on the owner's writing
// rules (they are the owner-voice pack's to deliver), while the direct/explicit doors keep them.
// Forwarding the
// label is what makes that gate live: without it every recall would look like the direct door. It is
// forwarded UNCHANGED and only when the caller named one (`identity.surface`, set by
// lib/agent-memory-tools.js#_readerIdentity from `_memorySurface(context)`; an unlabelled stdio caller
// keeps the pre-existing shape `null`, which keeps writing rules).
function _memoryScopeFor(identity, sessionId) {
  return {
    session_id: sessionId,
    surface: identity.surface || null,
    repository_id: (identity.repository_id || null),
    memory_repository_id: (identity.memory_repository_id || null),
    remote_caller: identity.remote_caller === true,
    native_memory: identity.native_memory || null,
  };
}

// The R leg — one scoped search per planner query, rows merged by id keeping the MAX score,
// then ordered desc so the validation walk reads the strongest candidate first. No KNN, no second model
// call. Extracted so `recallAgentMemory` stays inside its function-size budget.
//
// Each query is asked for PLANNED_QUERY_DEPTH rows, and every row
// carries the retrieval PROVENANCE of the query whose result gave it its merged (max) score — `leg`,
// the 0-based planner-query index, the query text and the row's 1-based position in that query's own
// result list. `recall_provenance` (not `provenance`: the note's `provenance` is the derived-document
// label — `_projection`, context/agent-memory-briefing.js) is read off the row by the walk below.
//
// The planned leg can ask the scoped search for the hybrid
// lexical+vector (RRF) leg, gated by `plannedVectorLeg()` (default OFF). A stalled embed is bounded by
// VECTOR_LEG_TIMEOUT_MS; on timeout the search answers from its lexical rows. Unset (the shipped default)
// restores today's call byte for byte — `embedding:false` and NO `embeddingTimeoutMs` key at all.
// `=1` turns the leg on; only the PLANNED leg changes, the unplanned lexical search below stays lexical.
async function _plannedRows(plannedQueries, memoryScope) {
  const merged = new Map();
  const vectorLeg = plannedVectorLeg();
  for (let queryIndex = 0; queryIndex < plannedQueries.length; queryIndex += 1) {
    const entry = plannedQueries[queryIndex];
    const legRows = await _getBrain().searchKnowledge({
      query: entry, limit: PLANNED_QUERY_DEPTH, embedding: vectorLeg, memoryScope,
      ...(vectorLeg ? { embeddingTimeoutMs: VECTOR_LEG_TIMEOUT_MS } : {}),
    });
    const list = Array.isArray(legRows) ? legRows : [];
    for (let rowIndex = 0; rowIndex < list.length; rowIndex += 1) {
      const row = list[rowIndex];
      if (!row || typeof row.id !== 'string' || !row.id) continue;
      const score = Number(row.score);
      // The provenance of THIS sighting: the query that just returned the row, at this position.
      const sighting = { leg: 'planned', query_index: queryIndex, query: entry, query_rank: rowIndex + 1 };
      const prior = merged.get(row.id);
      if (!prior) { merged.set(row.id, { ...row, _recall_provenance: sighting }); continue; }
      // Replace (and re-stamp the provenance) only when this sighting's score is STRICTLY higher than
      // the merged one, so a row's provenance is always the query that gave it its max score; a tie
      // keeps the first sighting, deterministically.
      if (Number.isFinite(score) && !(Number.isFinite(Number(prior.score)) && Number(prior.score) >= score)) {
        merged.set(row.id, { ...prior, ...row, score, _recall_provenance: sighting });
      }
    }
  }
  return [...merged.values()].sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
}

/**
 * Scoped automatic recall for one trusted identity.
 *
 * `type` is the OPTIONAL closed knowledge-type filter: present, the answer may only
 * contain notes of that type (`TYPES`, validated HERE — an unknown value is `invalid_type`, never a
 * silent widening); absent, every type keeps exactly the eligibility it has today.
 *
 * @param {{query: string, limit?: number, type?: string, excludeIds?: string[],
 *          identity: {session_id: string, repository_id?: string|null, allow_global?: boolean}}} input
 * @returns {Promise<{status: 'ok'|'empty'|'degraded', notes: Array, diagnostics: Array, observation: object,
 *   standing_withheld_ids?: string[]}>} `standing_withheld_ids`: the ids the standing rule
 *   skipped in the candidate walk (window order, de-duplicated, at most MAX_SHADOW_IDS), present on the
 *   automatic surface only and omitted when empty, so the caller can still have them judged on the shadow
 *   arm.
 */
async function recallAgentMemory({ query, limit, type, identity, excludeIds = null, queries = null } = {}) {
  const diagnostics = [];
  const none = { selected: 0, scanned: 0, omissionCounts: null };
  const text = typeof query === 'string' ? query.trim() : '';
  // The planner's own queries. `null` (absent, or a malformed non-array) is
  // today's single lexical leg byte for byte; an ARRAY — including `[]` — opts into the planned leg:
  // one scoped search per query, rows merged by id keeping the max score, and NO standing-guidance
  // fallback (an empty array is therefore a deliberate "planned, zero notes", never a fallback).
  const plannedQueries = Array.isArray(queries) ? queries.filter((entry) => typeof entry === 'string' && entry.trim()) : null;
  const sessionId = identity && typeof identity.session_id === 'string' ? identity.session_id.trim() : '';
  // No-repeat delivery: the caller's bounded already-delivered window, refused in every leg.
  const excluded = _excludedIdSet(excludeIds);
  if (!sessionId) {
    return {
      status: 'degraded', notes: [], diagnostics: [{ code: 'identity_unresolved' }],
      observation: _observation(none), situation: EMPTY_SITUATION,
    };
  }
  // The type filter is part of the CLOSED vocabulary. An unknown type is refused outright —
  // never answered with an unfiltered recall — so a caller can never widen its own request by typo.
  const requestType = typeof type === 'string' && type.trim() ? type.trim() : null;
  if (requestType !== null && !TYPES.includes(requestType)) {
    return {
      status: 'degraded', notes: [], diagnostics: [{ code: 'invalid_type' }],
      observation: _observation(none), situation: EMPTY_SITUATION,
    };
  }
  if (!text) {
    return {
      status: 'empty', notes: [], diagnostics: [{ code: 'empty_query' }],
      observation: _observation(none), situation: EMPTY_SITUATION,
    };
  }
  // The session's own situation, memoised — see `_situationSlot` for the why.
  const situation = _situationSlot(identity, text, excluded);
  const cap = Math.min(MAX_CANDIDATES, Math.max(1, Math.floor(Number(limit) || DEFAULT_LIMIT)));
  const nativeOmissions = _nativeOmissions(identity && identity.native_memory);
  const memoryScope = _memoryScopeFor(identity, sessionId);

  // The ONE bounded validation ledger: `scanned` holds the distinct ids this call has examined (so no
  // id is ever read twice, whatever leg produced it) and `omissionCounts` the bounded reason counts.
  const scanned = new Set();
  const omissionCounts = new Map();
  const notes = [];
  // The proof that admitted each returned note, kept BESIDE the note —
  // the note object is the caller's contract and must not grow a telemetry field.
  const proofById = new Map();

  // Validate ONE candidate id at most once, in rank order. Returns the note, or null after recording a
  // typed diagnostic and its bounded count.
  const examine = (id) => {
    if (typeof id !== 'string' || !id || scanned.has(id)) return null;
    scanned.add(id);
    const candidate = _readCandidate(id, identity, requestType);
    if (candidate.note) {
      proofById.set(id, candidate.proof);
      return candidate.note;
    }
    const code = typeof candidate.code === 'string' && candidate.code ? candidate.code : 'not_found';
    const key = _omissionKey(code);
    omissionCounts.set(key, (omissionCounts.get(key) || 0) + 1);
    diagnostics.push({ code, id: String(id) });
    return null;
  };

  // The SCOPED search below builds its FTS MATCH from the shared signal-term policy
  // (`knowledge-search.js`), and no signal terms means it builds NO lexical leg at all. Read here with
  // the SAME two helpers so a zero-row answer can be attributed: `null` means this prompt carried no
  // searchable term, so "nothing matched" would be a false claim about the store.
  const noSignalTerms = plannedQueries === null
    ? buildAutomaticMatchQuery(automaticMemoryQueryTerms(text)) === null
    : plannedQueries.length > 0
      && plannedQueries.every((entry) => buildAutomaticMatchQuery(automaticMemoryQueryTerms(entry)) === null);

  let rows;
  try {
    // ONE scoped lexical search (no KNN, no second model call) asking for the WHOLE bounded validation
    // window, so a valid candidate ranked below an invalid-first run is still reachable. With the
    // planner's own `queries` it is one search PER query, merged by id (`_plannedRows`).
    rows = plannedQueries === null
      ? await _getBrain().searchKnowledge({
        query: text, limit: MAX_VALIDATION_CANDIDATES, embedding: false, memoryScope,
      })
      : await _plannedRows(plannedQueries, memoryScope);
  } catch (error) {
    // The source is unavailable: this is a DEGRADED answer with no content, never a healthy empty
    // one (a caller must be able to tell "nothing matched" from "nothing could be read").
    return {
      status: 'degraded', notes: [], diagnostics: [{ code: 'search_unavailable' }],
      observation: _observation(none), situation: await situation(),
    };
  }
  // Defensive: a backend that returns MORE than the window (a stub, or a future caller) still cannot
  // widen the scan — only the first MAX_VALIDATION_CANDIDATES rows are ever examined.
  const raw = Array.isArray(rows) ? rows : [];
  const window = raw.slice(0, MAX_VALIDATION_CANDIDATES);

  const suppressed = _suppressedForWindow(identity, window); // Its OWN set (see the helper)
  // The caller's own session artifacts, ahead of the brain window (see `_pushSessionArtifactNotes`).
  _pushSessionArtifactNotes({ identity, prompt: text, plannedQueries, cap, notes, scanned, proofById, excluded });
  const { withheld, standingWithheld } = _walkCandidates({ window, excluded, suppressed, cap, notes, examine });

  let standing = false;
  let standingConsumed = false;
  // The fallback's own OUTPUT target: its window may be wider (<= MAX_STANDING_CANDIDATES), but a
  // request for ONE note can never come back with two.
  const standingTarget = Math.min(cap, STANDING_GUIDANCE_LIMIT);
  // A TYPED recall does NOT run the standing-guidance fallback. That leg IS the
  // preference/procedure rule — it is narrowed to `scope.kind IN ('session','repository')` and the two
  // typed kinds by construction — so on a typed request it could only ever propose rows the type filter
  // then refuses; its answer would be a request the caller did not make. A typed recall therefore
  // answers from the lexical leg alone, and an unmatched one is honestly `empty`. A
  // PLANNED recall (`queries` non-null, even `[]`) also skips it — the planner decided what to search
  // for, and a query that matched nothing is a deliberate empty result, not a reason to fall back.
  if (!notes.length && requestType === null && plannedQueries === null) {
    // The fallback draws from the SAME 50-id budget, so the two legs together can never examine more
    // than MAX_VALIDATION_CANDIDATES distinct ids.
    const remaining = Math.max(0, MAX_VALIDATION_CANDIDATES - scanned.size);
    const standingWindow = Math.min(MAX_STANDING_CANDIDATES, remaining);
    if (standingWindow > 0) {
      // Already-examined ids are excluded IN SQL, before its LIMIT, so the window is spent on NEW
      // candidates only (<= MAX_STANDING_CANDIDATES new validations, whatever the query leg returned).
      // The caller's own exclusion rides the SAME pre-LIMIT statement as the already-examined
      // ids, so a standing-guidance note the caller has already seen (or stood down) is never a candidate.
      const guidance = _standingGuidanceIds(identity, standingWindow, [...scanned, ...excluded, ...suppressed]);
      if (!Array.isArray(guidance)) {
        diagnostics.push({ code: 'guidance_unavailable' });
      } else {
        standingConsumed = guidance.length >= standingWindow;
        for (const id of guidance) {
          if (notes.length >= standingTarget) break; // the guidance OUTPUT cap is min(limit, TWO)
          // Belt-and-braces — the statement above already dropped them, and the loop refuses
          // them again so no future caller of this leg can re-introduce an already-delivered note.
          if (excluded.has(id) || suppressed.has(id)) continue;
          const note = examine(id);
          // A standing-guidance note is NOT a scored search row, so it carries `score: null`
          // while still earning a rank from its output position. Its retrieval
          // provenance marks the standing leg, with every query field null.
          if (note) { note.score = null; note.recall_provenance = { leg: 'standing', query_index: null, query: null, query_rank: null }; notes.push(note); standing = true; }
        }
      }
    }
  }

  // A LEARNED claim that its domain's own `conflicts` pairs with an ACTIVE
  // stated claim delivered in the SAME result is dropped — the owner's own words win. The drop
  // happens HERE, before `rank` is assigned, so the returned positions stay 1..n and nothing re-orders
  // the result afterwards. (The predicate itself is the module-level `_dropClaimSupersededNotes`.)
  _dropClaimSupersededNotes(notes);

  // `rank` is the note's 1-based position in the RETURNED array, assigned HERE — after
  // every leg has pushed and after the only place a note could be appended. Nothing re-orders or
  // filters `notes` after this point, so the caller-visible output position and `rank` cannot drift.
  notes.forEach((note, index) => {
    note.rank = index + 1;
    if (!Number.isFinite(note.score)) note.score = null;
  });

  // A window that was CONSUMED without reaching its own target may have more below it: report that as a
  // bounded observation and a typed diagnostic. It never claims an exhaustive empty result.
  //
  // Exhaustion is judged against the TARGET OF THE LEG THAT RAN, never against `cap` alone: a filled
  // query window that did not reach `cap` is exhausted, and so is a fallback window consumed without
  // reaching min(limit, TWO) — while a FILLED fallback target is not a consumed window merely because
  // the caller asked for a wider `cap`.
  const windowExhausted = (notes.length < cap
      && (window.length >= MAX_VALIDATION_CANDIDATES || scanned.size >= MAX_VALIDATION_CANDIDATES))
    || (standingConsumed && notes.length < standingTarget);
  const observation = _observation({
    selected: notes.length, scanned: scanned.size, windowExhausted, omissionCounts,
  });
  if (standing) diagnostics.push({ code: 'standing_guidance', count: notes.length });
  if (windowExhausted) diagnostics.push({ code: 'candidate_window_exhausted', scan_limit: MAX_VALIDATION_CANDIDATES });

  const standingField = _standingWithheldField(identity, standingWithheld); // The walk's standing skips

  if (notes.length) {
    _noteExposure(identity, notes, proofById);
    return {
      status: 'ok', notes, diagnostics: [...diagnostics, ...nativeOmissions], observation,
      situation: await situation(), ...standingField,
    };
  }
  // A candidate REACHED validation (`scanned`, not `raw.length`: an all-withheld window was
  // never validated) and none survived: degraded, with the stale reasons, never a healthy empty.
  if (scanned.size || diagnostics.some((entry) => entry.code !== 'empty_query')) {
    return {
      status: 'degraded', notes: [], diagnostics: [...diagnostics, ...nativeOmissions], observation,
      situation: await situation(), ...standingField,
    };
  }
  // Both legs really ran and returned nothing, so the empty answer is classified
  // rather than bare. `no_signal_terms` is the honest one when the scoped search built no lexical leg
  // at all. It is added ONLY on this healthy-empty path — a degraded answer keeps exactly the codes it
  // already carried, and the notes/status/observation contract is untouched in every case.
  const emptyDiagnostics = noSignalTerms
    ? [...diagnostics, { code: 'no_signal_terms' }]
    : [...diagnostics];
  if (withheld > 0) emptyDiagnostics.push({ code: 'candidates_withheld', count: withheld });
  return {
    status: 'empty', notes: [], diagnostics: [...emptyDiagnostics, ...nativeOmissions], observation,
    situation: await situation(), ...standingField,
  };
}

/** Explicit read by id through the same storage module the writer uses. */
function readAgentMemory({ id, identity } = {}) {
  return _getStorage().readAgentMemory({ id, context: _context(identity) });
}

module.exports = {
  recallAgentMemory,
  readAgentMemory,
  // The offline row -> briefing projection seam the memory judge reads the delivered text
  // through (memory-judge.js#noteTextForJudge).
  noteProjectionForRow,
  MAX_CANDIDATES,
  DEFAULT_LIMIT,
  STANDING_GUIDANCE_LIMIT,
  RECALL_POLICY_VERSION,
  MAX_VALIDATION_CANDIDATES,
  PLANNED_QUERY_DEPTH,
  MAX_STANDING_CANDIDATES,
  // The vector-leg kill switch and the per-call embed budget the planned leg passes, so a
  // test can pin the flag polarity and the exact timeout without re-spelling either constant.
  plannedVectorLeg,
  VECTOR_LEG_TIMEOUT_MS,
};
