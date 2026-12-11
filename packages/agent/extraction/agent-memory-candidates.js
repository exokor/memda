'use strict';

// The PURE candidate
// parser for the automatic durable-capture lane that rides the EXISTING think extraction response.
//
// It is pure: no DB, no network, no clock. `parseAgentMemoryCandidates(raw, { memoryById })` takes
// the model's `agent_memory` array plus the ACTUAL batch it answered about and returns accepted
// candidates in exactly the shape the scoped writer (brain/agent-memory.js) takes as `note`/`evidence`.
//
// TWO SEAMS, BOTH SOURCE-LEVEL (never a role label):
//   1. The cited row must be a `conversation-v2:<key>` human `user_prompt` projection row that is
//      ACTUALLY in this batch AND whose STORED authority proves the owner, read through the shared
//      retained-custody adapter (`packages/shared/agent-memory-stored-authority.js`). A model-invented id is
//      never resolved; an application/peer/unknown actor, a missing document, a wrong root, a wrong
//      stable key or a wrong source revision is ALWAYS refused. `kind === 'user_prompt'` and
//      `provenance === 'human'` alone are never owner proof.
//   2. The note's own content is validated by the shared closed quote contract
//      (`packages/shared/agent-memory-faithfulness.js`): the assertion must be a complete contiguous paragraph
//      span of the row's exact text, and every other content field must be a literal subspan of it.
//      A paraphrased body, a clipped condition and an invented rationale/application are refused.
//
// THE RAW CANDIDATE CONTRACT (model output, nothing here is authority):
//   { source_id, key, kind, retention, assertion_quote, summary_quote,
//     application_quote|null, reason_quote|null, qualifier_quotes: [], reach_quote|null,
//     scope_hint, action }
// The OLD free `body`/`summary`/`why`/`how_to_apply` fields are IGNORED as authority: a legacy
// candidate that is missing the new quotes is refused, never silently upgraded.
//
// WHAT THE MODEL MAY NOT DECIDE. A candidate carries a `scope_hint`, never a scope id, a caller
// identity or a permission — the trusted caller identity is bound later, from CTM's live scope answer
// (see brain/agent-memory-capture.js). `revision` is computed HERE from the batch row's exact content.
// `global` needs a LITERAL `reach_quote` inside the assertion carrying an explicit
// generalization of the owner's own. `repository` is a FALLIBLE CLASSIFICATION that needs no phrase —
// its ID is the source's verified historical project boundary (planner/write door), never a lexical
// phrase and never the current checkout; an optional reach span is validated literally and reported
// diagnostically. The shared `validateAssertionReach` owns both rules. `correct` needs an explicit
// correction marker in the FULL assertion. None of these can be supplied by a model-invented field.

const { hashSourceContent, PROJECTION_PREFIX } = require('../brain/agent-memory-evidence');
const { readStoredSourceAuthority } = require('@memda/shared/agent-memory-stored-authority');
const {
  validateFaithfulQuote, validateAssertionReach, FIDELITY_VERSION, MAX_ASSERTION, MAX_SPAN,
  MAX_QUALIFIERS, GLOBAL_PHRASES,
} = require('@memda/shared/agent-memory-faithfulness');

// `GLOBAL_PHRASES` (and the repository/project phrase policy beside it) lives in the shared
// faithfulness module, which owns the reach rule for every caller. This module re-exports the list
// (below) so an existing importer of the parser keeps working — there is no second copy of the policy.

const KINDS = Object.freeze(['preference', 'decision', 'procedure', 'project', 'reference']);
const ACTIONS = Object.freeze(['remember', 'correct']);
const SCOPE_HINTS = Object.freeze(['session', 'repository', 'global']);
// Only a REUSABLE candidate may become a durable note. A missing,
// one-off or unknown retention is refused. A reusable statement with NO separately stated application
// condition is VALID (`how_to_apply: null`): the parser never invents a condition to fit.
const RETENTIONS = Object.freeze(['reusable', 'one_off']);
const REUSABLE = 'reusable';

// Lengths mirror the scoped writer (brain/agent-memory.js) exactly, so a candidate this parser
// accepts can never be refused for a length the parser should have caught.
const MAX_KEY = 200;
const MAX_SUMMARY = 200;
const MAX_BODY = 8000;
const MAX_RATIONALE = 2000;
const MAX_QUOTE = 2000;
const MAX_PER_SOURCE = 3;
const MAX_CANDIDATES = 60;

// The exact, closed marker list for a correction (case-insensitive substring of the FULL assertion).
const CORRECTION_MARKERS = Object.freeze([
  'instead', 'from now on', 'correction', 'i meant', 'stop using', 'no longer',
]);

// The fixed refusal vocabulary for a cited source. `source_authority_unproved` is shared with the
// generic knowledge-array admission rule in knowledge-extractor.js.
const SOURCE_REFUSALS = Object.freeze([
  'source_not_in_batch', 'source_not_owner_prompt', 'source_provenance_unproved',
  'source_authority_missing', 'source_authority_unproved',
]);

// Strict string read: a non-string is never coerced ("no coercion of objects/arrays").
function _str(value) {
  return typeof value === 'string' ? value : null;
}

function _mentions(text, phrases) {
  const hay = String(text).toLowerCase();
  return phrases.some((phrase) => hay.includes(phrase));
}

// The bounded, plain-data proof snapshot the parser owns. It is IPC data for a later planner/writer,
// never a credential: it is read from the VALIDATED stored proof, never from the model's own fields.
function _sourceProof(row, key, authority) {
  const { origin, binding } = authority;
  return Object.freeze({
    state: 'proved',
    actor: origin.actor,
    source: origin.source,
    stable_key: key,
    session_id: row.session_id,
    ctm_session_id: binding.ctm_session_id,
    provider_session_id: binding.provider_session_id,
    origin_id: origin.origin_id,
    process_generation: origin.process_generation,
    source_revision: origin.text_sha256,
    // The two revision axes, read from the ACTUAL validated envelope — never from a candidate field.
    // They are plain parser facts for a later planner comparison, not credentials.
    authority_revision: origin.authority_revision,
    binding_revision: authority.binding_revision,
    source_file_id: binding.source_id,
    source_fingerprint: binding.source_fingerprint,
    position_unit: binding.position_unit,
    position_start: binding.position_start,
    position_end: binding.position_end,
    window_end: binding.window_end,
  });
}

// The shared row-shape read plus the shared retained-custody authority adapter. It answers "does this
// row carry VALIDATED stored custody for exactly this key/root/text?" — it does NOT decide whether the
// actor is the owner (that is `readOwnerPromptProof`'s job, and the only question that admits a note).
function _rowAuthority(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { ok: false, reason: 'source_not_owner_prompt' };
  if (typeof row.id !== 'string' || !row.id.startsWith(PROJECTION_PREFIX)) {
    return { ok: false, reason: 'source_not_owner_prompt' };
  }
  const key = row.id.slice(PROJECTION_PREFIX.length);
  if (!key) return { ok: false, reason: 'source_not_owner_prompt' };
  // The row's own identity axes must all agree EXACTLY: the id, the source id and the stable key.
  if (typeof row.source_id !== 'string' || row.source_id !== key) {
    return { ok: false, reason: 'source_not_owner_prompt' };
  }
  if (row.stable_key !== undefined && row.stable_key !== key) {
    return { ok: false, reason: 'source_not_owner_prompt' };
  }
  if (row.kind !== 'user_prompt') return { ok: false, reason: 'source_not_owner_prompt' };
  if (typeof row.session_id !== 'string' || !row.session_id.trim()) {
    return { ok: false, reason: 'source_not_owner_prompt' };
  }
  if (typeof row.content !== 'string') return { ok: false, reason: 'source_not_owner_prompt' };
  // `provenance` is the store's own row classification; it is necessary, never sufficient.
  if (row.provenance !== 'human') return { ok: false, reason: 'source_provenance_unproved' };
  if (typeof row.authority_json !== 'string' || !row.authority_json) {
    return { ok: false, reason: 'source_authority_missing' };
  }
  const authority = readStoredSourceAuthority(row.authority_json, {
    stable_key: key, text: row.content, ctm_session_id: row.session_id,
  });
  // A tampered/wrong key, root or revision, an unparseable or oversized document, or a retained but
  // UNKNOWN custody all land here — none of them is proof of anything.
  if (authority === null) return { ok: false, reason: 'source_authority_unproved' };
  return { ok: true, row, key, authority };
}

/**
 * Validate ONE memory row as an OWNER-prompt source, using ONLY the shared retained-custody authority
 * adapter. Returns `{ ok: true, proof }` or `{ ok: false, reason }` with a fixed reason code.
 *
 * Exported because knowledge-extractor.js must apply the SAME rule to generic triples: one rule owner,
 * two call sites. An application/peer actor and a retained-but-unknown custody are both refusals here.
 */
function readOwnerPromptProof(row) {
  const read = _rowAuthority(row);
  if (!read.ok) return read;
  if (read.authority.state !== 'proved' || !read.authority.origin || read.authority.origin.actor !== 'owner') {
    return { ok: false, reason: 'source_authority_unproved' };
  }
  return { ok: true, proof: _sourceProof(read.row, read.key, read.authority) };
}

/**
 * The CLOSED actor label for a projection row, read from its validated stored custody, or 'unknown'
 * when the row is not a projection row / its custody is missing, malformed or not proved.
 *
 * This is a LABEL, never proof: only `readOwnerPromptProof` may admit a note. It exists so the
 * extraction PROMPT can attribute a machine-generated root correctly instead of calling every
 * `user_prompt` row the owner's.
 */
function readProjectionActor(row) {
  const read = _rowAuthority(row);
  if (!read.ok || read.authority.state !== 'proved' || !read.authority.origin) return 'unknown';
  return read.authority.origin.actor;
}

// The batch membership + owner-proof check. `memoryById` is the batch the model answered about;
// anything not in it is refused outright, and a member is never owner proof on its own.
function _ownerPromptSource(sourceId, memoryById) {
  if (!memoryById || typeof memoryById.get !== 'function' || !memoryById.has(sourceId)) {
    return { ok: false, reason: 'source_not_in_batch' };
  }
  const row = memoryById.get(sourceId);
  const proof = readOwnerPromptProof(row);
  if (!proof.ok) return proof;
  return { ok: true, row, proof: proof.proof };
}

function _parseOne(entry, memoryById) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, reason: 'invalid_candidate' };

  const rawSourceId = _str(entry.source_id);
  if (rawSourceId === null || !rawSourceId.trim()) return { ok: false, reason: 'invalid_source_id' };
  const sourceId = rawSourceId.trim();
  const source = _ownerPromptSource(sourceId, memoryById);
  if (!source.ok) return { ok: false, reason: source.reason };

  const rawKey = _str(entry.key);
  const key = rawKey === null ? '' : rawKey.trim();
  if (!key || key.length > MAX_KEY) return { ok: false, reason: 'invalid_key' };

  const kind = _str(entry.kind);
  if (kind === null || !KINDS.includes(kind)) return { ok: false, reason: 'invalid_kind' };

  const retention = _str(entry.retention);
  if (retention !== REUSABLE) return { ok: false, reason: 'not_reusable' };

  // The shared closed quote contract owns every content rule; its fixed reasons are passed through.
  const fidelity = validateFaithfulQuote({
    source: source.row.content,
    assertion_quote: entry.assertion_quote,
    summary_quote: entry.summary_quote,
    application_quote: entry.application_quote,
    reason_quote: entry.reason_quote,
    qualifier_quotes: entry.qualifier_quotes,
    reach_quote: entry.reach_quote,
  });
  if (!fidelity.ok) return { ok: false, reason: fidelity.reason };
  const value = fidelity.value;

  const scopeHint = _str(entry.scope_hint);
  if (scopeHint === null || !SCOPE_HINTS.includes(scopeHint)) return { ok: false, reason: 'invalid_scope_hint' };

  const action = _str(entry.action);
  if (action === null || !ACTIONS.includes(action)) return { ok: false, reason: 'invalid_action' };

  // Reach: the shared guard owns the rule. `global` is granted only by the owner's own
  // literal generalization; a `repository` hint is a fallible classification that needs no phrase (its
  // ID is the source's verified historical project boundary, decided later by the planner/write door),
  // and an optional supplied span is validated literally. A model hint (or a forged
  // `global_phrase`/`allow_global`/`repository_id` field) is never read.
  const reach = validateAssertionReach({
    scope_kind: scopeHint,
    assertion_quote: value.body,
    reach_quote: value.reach,
  });
  if (!reach.ok) return { ok: false, reason: reach.reason };
  // A correction needs an explicit marker in the FULL assertion — never an invented candidate field.
  if (action === 'correct' && !_mentions(value.body, CORRECTION_MARKERS)) {
    return { ok: false, reason: 'correction_marker_missing' };
  }

  return {
    ok: true,
    candidate: {
      source_id: sourceId,
      key,
      kind,
      // Legacy downstream field names, all backed by the validated owner spans above.
      summary: value.summary,
      body: value.body,
      why: value.why,
      how_to_apply: value.how_to_apply,
      quote: value.body,
      qualifiers: value.qualifiers,
      reach: value.reach,
      retention,
      scope_hint: scopeHint,
      action,
      // Parser-owned facts, never model inputs.
      global_phrase: reach.value.global_phrase,
      // A DIAGNOSTIC count of the owner naming their project inside an optional reach span.
      // It never decides admission and never names a repository — the actual ID is the source's
      // verified historical project boundary, resolved later by the planner and the write door.
      repository_phrase: reach.value.repository_phrase,
      session_id: source.row.session_id,
      turn_id: typeof source.row.turn_id === 'string' ? source.row.turn_id : null,
      revision: hashSourceContent(source.row.content),
      // The closed record the next planner re-validates before anything durable is written.
      faithfulness: Object.freeze({
        version: FIDELITY_VERSION,
        assertion_quote: value.body,
        summary_quote: value.summary,
        application_quote: value.how_to_apply,
        reason_quote: value.why,
        qualifier_quotes: Object.freeze([...value.qualifiers]),
        reach_quote: value.reach,
        assertion_span: Object.freeze({ ...value.assertion_span }),
      }),
      proof: source.proof,
    },
  };
}

/**
 * Parse the model's `agent_memory` array against the batch it answered about.
 *
 * @param {unknown} raw the model's candidate array (missing/empty is a valid no-op)
 * @param {{ memoryById?: Map<string, object> }} [opts] the batch, keyed by memory id
 * @returns {{ candidates: Array, rejected: Array<{reason: string}> }}
 *   `rejected` carries reason CODES ONLY — never quote/body/content, so a caller may log the counts.
 */
function parseAgentMemoryCandidates(raw, { memoryById } = {}) {
  const candidates = [];
  const rejected = [];
  const list = Array.isArray(raw) ? raw : [];
  const perSource = new Map();
  for (const entry of list) {
    if (candidates.length >= MAX_CANDIDATES) {
      rejected.push({ reason: 'batch_cap' });
      continue;
    }
    const parsed = _parseOne(entry, memoryById);
    if (!parsed.ok) {
      rejected.push({ reason: parsed.reason });
      continue;
    }
    const seen = (perSource.get(parsed.candidate.source_id) || 0) + 1;
    if (seen > MAX_PER_SOURCE) {
      rejected.push({ reason: 'per_source_cap' });
      continue;
    }
    perSource.set(parsed.candidate.source_id, seen);
    candidates.push(parsed.candidate);
  }
  return { candidates, rejected };
}

// Bounded rejection COUNTS (reason -> n), never the rejected content.
function countRejections(rejected) {
  const counts = {};
  for (const item of Array.isArray(rejected) ? rejected : []) {
    const reason = item && typeof item.reason === 'string' ? item.reason : 'invalid_candidate';
    counts[reason] = (counts[reason] || 0) + 1;
  }
  return counts;
}

// The prompt fragment for the capture lane, kept beside the parser so the contract the model is
// asked for and the contract the parser enforces live in one file.
function buildAgentMemoryPromptSection() {
  return `3. "agent_memory": array of DURABLE reusable notes worth recalling later (<= ${MAX_CANDIDATES} in
   total, <= ${MAX_PER_SOURCE} citing any one memory; an empty array is a perfectly good answer).
   Each note: {
     source_id  (ONE memory id from THIS batch, exactly as written; only a human's own prompt row
                 can support a note),
     key        (short stable identifier, <= ${MAX_KEY} chars, e.g. "tabs-vs-spaces"),
     kind       (one of ${KINDS.join(', ')}),
     assertion_quote (the owner's words COPIED EXACTLY, <= ${MAX_ASSERTION} chars: one or more
                 COMPLETE contiguous paragraphs of that memory -- never a clipped sentence, never a
                 paraphrase, never a summary of it. Keep the WHOLE paragraph, including every
                 condition, negation, time or task qualifier that narrows it: "If schema changes,
                 run checks." must not become "run checks."),
     summary_quote (a short literal excerpt OF assertion_quote, <= ${MAX_SUMMARY} chars),
     application_quote (the owner's own stated condition for when this applies, copied exactly from
                 assertion_quote, <= ${MAX_SPAN} chars -- or null when the owner stated no separate
                 condition. NEVER invent one),
     reason_quote (the owner's own stated reason, copied exactly from assertion_quote, <= ${MAX_SPAN}
                 chars -- or null. NEVER invent one),
     qualifier_quotes (array, <= ${MAX_QUALIFIERS}, of short literal subspans of assertion_quote that
                 carry the qualifiers, <= ${MAX_SPAN} chars each; [] when there are none),
     reach_quote (the literal subspan of assertion_quote that states the reach, or null. REQUIRED and
                 nonempty only when scope_hint is 'global': an explicit generalization in the owner's
                 own words, e.g. "across my projects". For scope_hint 'repository' it is OPTIONAL --
                 the note's repository is the project boundary verified for this very source, not an
                 ID you supply and never the current checkout, so quote the owner's own words when
                 they name the project (e.g. "in this repository") and use null otherwise. A 'session'
                 hint never needs one. Never widen a reach to 'global' from context, metadata or your
                 own inference: that scope is granted only by the owner's own explicit AFFIRMATIVE
                 generalization quoted here, and nothing else makes the statement wider),
     retention  ('${RETENTIONS[0]}' when the owner stated something DURABLE they would want recalled in
                 a later session, '${RETENTIONS[1]}' otherwise; only '${RETENTIONS[0]}' is ever kept.
                 That durability call is a FALLIBLE classification, so never trim the owner's words to
                 fit it: keep the WHOLE owner paragraph, with every time, task, condition or negation
                 qualifier that limits when the statement applies. A prohibition, or an explicit
                 limitation on WHERE the statement applies, is still a durable note: keep it whole
                 with that limitation, and never drop it for being negative),
     scope_hint ('session' | 'repository' | 'global'; classify the STATEMENT, never its citation.
                 Use 'repository' for a reusable decision, procedure, reference or preference about
                 the source's own project, even when the owner's words never name the project: the
                 project boundary verified for this very source supplies the id later, never you and
                 never the current checkout. Use 'session' for a statement explicitly limited to this
                 session or task, or one whose reach you genuinely cannot tell. Use 'global' ONLY
                 when the owner's own words AFFIRMATIVELY generalize the reach, quoted in
                 reach_quote: a general rule phrased as a prohibition is still 'global' when the
                 owner generalized its reach, while a DENIAL that the statement reaches wider is a
                 narrower reach, never a global generalization. Global is never inferred from
                 context or metadata, and never another person's words.
                 A one-off statement is not a durable note at all: omit it),
     action     ('remember', or 'correct' only when the owner explicitly corrects an earlier
                 statement using words such as "instead", "from now on", "correction", "I meant",
                 "stop using" or "no longer" -- inside assertion_quote itself)
   }
   Cite ONLY the owner's own directly-spoken, truly reusable statements: a standing preference, a
   project or repository decision, a conditional procedure, or a reference pointer.
   Negative examples (${RETENTIONS[1]}, never a durable note): a task brief the owner handed to a
   worker for this turn only, a relayed peer or third-party message, a quoted other person's advice,
   a one-off exception, and ephemeral status, logs or build/test output.
   Never repeat a note as a generic "knowledge" fact, and never cite assistant, tool or summary text
   as the owner's words.`;
}

module.exports = {
  parseAgentMemoryCandidates,
  countRejections,
  buildAgentMemoryPromptSection,
  readOwnerPromptProof,
  readProjectionActor,
  KINDS,
  ACTIONS,
  SCOPE_HINTS,
  RETENTIONS,
  SOURCE_REFUSALS,
  GLOBAL_PHRASES,
  CORRECTION_MARKERS,
  MAX_KEY,
  MAX_SUMMARY,
  MAX_BODY,
  MAX_RATIONALE,
  MAX_QUOTE,
  MAX_PER_SOURCE,
  MAX_CANDIDATES,
};
