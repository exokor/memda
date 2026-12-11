'use strict';

// The `writing`
// agent-memory note type.
//
// WHAT A WRITING RULE IS. A note in the EXISTING `knowledge` store with `type: 'writing'`, whose
// scope is ALWAYS `{ kind: 'global', id: 'owner' }` (agent-memory.js sets it at the door and refuses
// any other scope), a surface (`applies_to.surface`: chat|email|document|all) and an origin:
//
//   * `stated`     — the owner's own words. Proof is the EXISTING word-for-word check
//                    (`validateWriteFidelity`, brain/agent-memory-write-fidelity.js), unchanged: the
//                    door runs its normal evidence/binding/fidelity steps.
//   * `summarized` — written by the scheduled job (`writing-rules`). Proof is the `basis`
//                    object inside the note, checked by `validateSummarizedBasis`; only a writer
//                    whose context says `writer: 'writing-rules-job'` may write or update one.
//
// WHERE THE LOGIC LIVES. This module owns every writing-specific rule; brain/agent-memory.js only
// calls `writingRulesEnabled()` and `validateWritingNote(note, context)` (it is near its size cap).
// This module opens no database of its own: it reads rows through whatever `brain`/`commit` seam its
// caller hands it, exactly like brain/agent-memory-recall.js does.
//
// The whole type is behind the flag `MEMDA_WRITING_RULES` (default ON, `=0` restores the previous
// behaviour: the type is refused at the door with `invalid_type` and nothing renders).

const crypto = require('node:crypto');
const { FIDELITY_VERSION } = require('@memda/shared/agent-memory-faithfulness');
const { MIN_CORPUS_ROWS } = require('../memory/voice-band');
const { validateWriteFidelity } = require('./agent-memory-write-fidelity');
// The pair surfaces
// and the rule surfaces are ONE list. `lib/exemplar-text.js` owns it (frozen), so no module spells the
// surface vocabulary a second time; adding a surface happens in one place and the data floors decide.
const { PAIR_SURFACES } = require('../lib/exemplar-text');
// The pure rule computation publishes the closed
// STATE vocabulary this module's `measured` origin validates against. Required, never copied, so the
// two cannot drift (the module is pure and imports nothing from memda).
const { RULE_STATES } = require('@memda/shared/routing-rule-compute');

const WRITING_TYPE = 'writing';
// The aggregated RULE store is
// generalised BY KNOWLEDGE TYPE. A rule is an agent-memory knowledge row whose `type` is one of these;
// `writing` and `routing` share THIS module's lifecycle —
// the code-derived key, the stated/summarized/capability origins, the active/disputed/retracted
// statuses, `superseded_by`, and the stated-rule immutability. The type-specific vocabulary (surfaces
// vs roles/verdicts/needs) and the per-type proof scope live beside the type name, never in the door.
const TYPES = Object.freeze([WRITING_TYPE, 'routing']);
const ROUTING_TYPE = 'routing';
// The surfaces a rule may apply to, plus the `all` wildcard. The SAME frozen array the pair
// store reads (`PAIR_SURFACES`), never a copy.
const SURFACES = PAIR_SURFACES;
const SURFACE_ALL = 'all';
const ORIGINS = Object.freeze(['stated', 'summarized']);
// The only writer a `summarized` rule may come from. It is carried on the write
// context (`context.writer`) and is never an MCP argument.
const WRITING_RULES_JOB = 'writing-rules-job';
const GLOBAL_SCOPE = Object.freeze({ kind: 'global', id: 'owner' });

// ── routing vocabulary ─────────────────────────────────────────────────
// A routing rule names the model a TL lane should (not) run for one job. Its closed vocabularies are
// spelled ONCE here: the three origins (each with its own proof), the verdicts, the owner
// preference, the declared needs and the roles. Nothing is inferred from a model, a phrase or a
// keyword list (an owner decision); the caller states a member of these sets or the write is refused.
// `calibrated` is the fourth origin — the daily cell
// fold's own rule. It is written by the routing job only (never by a model), keyed by
// `routing/cell/<pair_key>/<cell>`, and carries the cell STATE and the LEAD instead of a `fit`/`unfit`
// verdict and a role/model jobKey. (`seed` — the one-time seeding of the current pair — is a later addition;
// nothing here mints it.)
// `measured` is the FIFTH origin — the daily job's own rule, one per measured
// (role, job, condition) group, keyed `routing/measured/<role>/<job>/<condition>`. Its state, its
// preferred model and its text come from `packages/shared/routing-rule-compute.js#computeRule`; nothing here
// decides them, and no model name is ever written into this file.
const ROUTING_ORIGINS = Object.freeze(['stated', 'capability', 'summarized', 'calibrated', 'measured']);
const ROUTING_VERDICTS = Object.freeze(['fit', 'unfit', 'lacks']);
const ROUTING_PREFERENCES = Object.freeze(['delegate', 'default']);
// The values a `calibrated` CELL rule carries — `verdict` = the cell's calibration STATE, and
// `prefer` = the LEAD role its lanes run under. These are its own closed sets,
// spelled once here so the fold, the store and the door cannot drift apart.
const CELL_STATES = Object.freeze(['fixed', 'default', 'probation', 'calibrated', 'demoted']);
const LEAD_ROLES = Object.freeze(['strong', 'economy']);
// The cell rule's identity — `routing/cell/<pair_key>/<cell>`. A pair key is `p_` + 12 lower-case
// hex (the `resolveRolePair` form); a cell is exactly three `/`-separated parts
// (`<work_type>/<nature>/<risk>`, or the PARENT form `*/<nature>/<risk>`).
const ROUTING_PAIR_KEY_RE = /^p_[0-9a-f]{12}$/;
// The `measured` rule's closed STATE vocabulary — the SAME `RULE_STATES` the pure rule
// computation publishes (`packages/shared/routing-rule-compute.js`), re-exported rather than copied, so the
// door, the store and the job fold cannot drift apart.
const MEASURED_STATES = RULE_STATES;
// The study roles (`lead`|`worker`|`reviewer`, the store's own CHECK set) written as the
// ROUTING_ROLES token a rule's identity uses. `lead` IS the lead role: its token is `tl`, the one
// ROUTING_ROLES already carried before this module.
const ROUTING_LEAD_TOKEN = 'tl';
// Needs come from a CLOSED set, declared and then checked.
const ROUTING_NEEDS = Object.freeze(['web_research', 'long_context', 'multi_repo']);
// The roles a lane's model may be chosen for — the lead's own token, plus the two roles the
// measured studies cover. The array keeps the name plural, exactly as it always did.
const ROUTING_ROLES = Object.freeze([ROUTING_LEAD_TOKEN, 'worker', 'reviewer']);
// The lane classes a jobKey may be built from — the SAME closed set the lane-create tool
// documents (`lib/program-tools.js`), never a phrase machine.
const ROUTING_LANE_CLASSES = Object.freeze([
  'design', 'risky', 'owner_facing', 'implementation', 'fanout', 'mechanical',
]);
// Only the job may write a `summarized` routing rule.
const ROUTING_RULES_JOB = 'routing-rules-job';
// A ticket-scoped stated rule's scope kind. A routing rule's scope is global or one ticket —
// never a session or an arbitrary repository.
const ROUTING_SCOPE_GLOBAL = Object.freeze({ kind: 'global', id: 'owner' });
const ROUTING_SCOPE_TICKET_KIND = 'ticket';

// The stated routing rule's proof scope. Like a writing rule, a routing rule's REACH is declared by
// its slots (the scope/prefer), not by a generalization phrase inside the owner's sentence, so the
// shared write-fidelity contract is run under this FIXED proof scope ("stated: the owner's
// verbatim words plus structured slots"). `kind:'session'` is the narrowest scope the reach guard
// admits with no phrase requirement; the ID is the routing one so a routing proof can never be
// confused with a writing proof.
const ROUTING_PROOF_SCOPE = Object.freeze({ kind: 'session', id: 'owner-routing' });
// The sample floors. Kept as local literals (not imported from memory/writing-profile.js,
// which requires ../brain and would create a require cycle) — both values are also pinned in
// memory/writing-profile.js:55-56.
const MIN_SUPPORT = 0.6;
const MIN_DECIDED_PAIRS = 10;
// The stored extraction method of a canonical note (brain/agent-memory.js#EXTRACTION_METHOD).
const EXTRACTION_METHOD = 'agent-memory';
const AGENT_MEMORY_KEY = 'agent_memory';
// The bounded read window for the list/lookup helpers — one surface never holds more rules than this
// in practice (the job writes at most 9 measure rules + the kept wording rules per surface).
const LIST_LIMIT = 500;

// A stated rule may carry the phrases the owner never uses (`avoid`). The
// bounds live HERE now, as the ONE definition, and memory/writing-pack.js reads this validator instead
// of keeping its own copy: a checker searches for every phrase on every draft, so the list is bounded
// (<= 10 phrases, each <= 80 chars) and a malformed list is REFUSED rather than silently trimmed (a
// rule that quietly lost a phrase would look enforced while being unenforced).
const MAX_AVOID_PHRASES = 10;
const MAX_AVOID_CHARS = 80;

/**
 * The one `avoid` phrase validator (moved here from memory/writing-pack.js; one definition).
 * @param {unknown} value
 * @returns {{ok:true, value:string[]|null}|{ok:false, detail:string}}
 */
function normalizeAvoid(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!Array.isArray(value)) return { ok: false, detail: 'avoid must be an array of phrases' };
  if (value.length > MAX_AVOID_PHRASES) return { ok: false, detail: `avoid may carry at most ${MAX_AVOID_PHRASES} phrases` };
  const phrases = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return { ok: false, detail: 'every avoid phrase must be a string' };
    const phrase = entry.trim();
    if (!phrase) return { ok: false, detail: 'avoid phrases must not be empty' };
    if (phrase.length > MAX_AVOID_CHARS) return { ok: false, detail: `avoid phrases must be at most ${MAX_AVOID_CHARS} characters` };
    phrases.push(phrase);
  }
  return { ok: true, value: phrases.length ? phrases : null };
}

// Whitespace-collapsed, trimmed, lower-cased: the two sides of the containment test below are
// normalised the SAME way, so a phrase re-wrapped by the client still matches the owner's paragraph.
function _avoidMatchKey(text) {
  return String(text === null || text === undefined ? '' : text).replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Keep only the phrases the owner actually wrote — a phrase is kept when it appears in the
 * note's own `body` (the owner's paragraph), case-insensitively after whitespace normalisation.
 * Everything else is DROPPED and counted, so a rule can never claim to forbid a phrase the owner never
 * used.
 * @returns {{kept:string[], dropped:number}}
 */
function filterAvoidAgainstBody(phrases, body) {
  const list = Array.isArray(phrases) ? phrases : [];
  if (!list.length) return { kept: [], dropped: 0 };
  const haystack = _avoidMatchKey(body);
  const kept = [];
  let dropped = 0;
  for (const phrase of list) {
    if (haystack.includes(_avoidMatchKey(phrase))) kept.push(phrase);
    else dropped += 1;
  }
  return { kept, dropped };
}

// The phrases a note (a caller's note OR a stored agent_memory object) carries: `applies_to.avoid`
// when present (the stored/validated shape), else a flat `avoid`. Always an array, possibly empty.
function _avoidOf(holder) {
  const applies = holder && holder.applies_to;
  const raw = _isPlainObject(applies) && applies.avoid !== undefined ? applies.avoid : (holder && holder.avoid);
  return Array.isArray(raw) ? raw.filter((phrase) => typeof phrase === 'string') : [];
}

// ── the flag ─────────────────────────────────────────────────────────────────────────────────────
// Read through lib/env-flags.js (never a raw process.env read — lint:flag-read), registered with the
// same literal-discipline as MEMDA_JOB_AWARE_CONTEXT (lib/agent-memory-tools.js) and
// MEMDA_STYLE_LIST_VERDICT (lib/writing-check.js).
let envFlags = null;
function _envFlags() {
  if (envFlags === null) {
    envFlags = require('../lib/env-flags');
    envFlags.registerFlag('MEMDA_WRITING_RULES', {
      kind: 'bool',
      default: true,
      desc: 'enable the `writing` agent-memory note type (door, '
        + 'proof, statuses, recall projection, renderer). Default ON; 0 refuses the type at the '
        + 'door with invalid_type and renders nothing.',
    });
    envFlags.registerFlag('MEMDA_ROUTING_RULES', {
      kind: 'bool',
      default: true,
      desc: 'enable the `routing` agent-memory note type (door, proof, '
        + 'statuses, memda_routing_rule tool). Default ON; 0 refuses the type at the door with '
        + 'invalid_type and the tool answers routing_rules_off.',
    });
  }
  return envFlags;
}

function writingRulesEnabled() {
  return _envFlags().boolFlag('MEMDA_WRITING_RULES', true);
}

function routingRulesEnabled() {
  return _envFlags().boolFlag('MEMDA_ROUTING_RULES', true);
}

/** True for every RULE type this module owns (`writing`, `routing`) — the door's type gate. */
function rulesTypeEnabled(type) {
  if (type === WRITING_TYPE) return writingRulesEnabled();
  if (type === ROUTING_TYPE) return routingRulesEnabled();
  return false;
}

// ── the stated rule's proof ─────────────────────────────────────────────────────────────────────
// A writing rule's REACH is its SURFACE (`applies_to.surface`), declared by the caller — not a
// phrase inside the owner's own sentence. The shared write-fidelity contract grants a `global` scope
// only when the assertion literally contains an owner generalization ("across all sessions", …),
// which a plain writing rule does not carry, so a stated rule is proved under this FIXED proof scope
// instead of its stored scope.
//
// The stored ROW scope stays global/owner; the proof scope exists only so the fingerprint
// written at the door and the one recomputed at recall are the same value. `kind: 'session'` is the
// narrowest scope the shared reach guard admits with no phrase requirement.
const WRITING_PROOF_SCOPE = Object.freeze({ kind: 'session', id: 'owner-writing' });

/** The one stated-rule proof: the existing word-for-word check, run under WRITING_PROOF_SCOPE. */
function statedProof(note, sources) {
  return validateWriteFidelity({ note, scope: WRITING_PROOF_SCOPE, sources });
}

// ── numerals ─────────────────────────────────────────────────────────────────────────────────────
// `digits with optional decimal point; '%' ignored`. A thousands separator inside a digit run
// is part of the same numeral ("2,000" is 2000, not 2 and 000), so the group separator is removed
// before the scan — otherwise every comma-grouped row count in a rule text would read as a numeral
// the basis does not hold.
function numeralsIn(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const normalised = text.replace(/(\d),(?=\d)/g, '$1');
  return normalised.match(/\d+(?:\.\d+)?/g) || [];
}

// One numeral compared by VALUE, never by spelling: "12.0" and "12" are the same number, and the
// same is true of a basis p50 written as 12 vs 12.0. A token that does not parse as a finite number
// is compared as written.
function _numeralKey(token) {
  const n = Number(token);
  return Number.isFinite(n) ? String(n) : String(token);
}

// ── proof ────────────────────────────────────────────────────────────────────────────────────────
// The whole searchable text of a summarized rule: summary, why and how_to_apply.
function _basisText(note) {
  return [note && note.summary, note && note.why, note && note.how_to_apply]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n');
}

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The code-checked proof of a `summarized` rule.
 *
 * @returns {{ok:true}|{ok:false, reason:string}}
 *   `invalid_basis` (missing/malformed basis), `too_few_rows` (measure corpus below
 *   MIN_CORPUS_ROWS), `number_not_in_basis` (a numeral the basis does not hold),
 *   `support_below_floor` (wording support/decided pairs below the floors).
 */
function validateSummarizedBasis(note) {
  const basis = note && note.basis;
  if (!_isPlainObject(basis)) return { ok: false, reason: 'invalid_basis' };
  if (basis.kind === 'measure') return _validateMeasureBasis(note, basis);
  if (basis.kind === 'wording') return _validateWordedBasis(note, basis);
  return { ok: false, reason: 'invalid_basis' };
}

function _validateMeasureBasis(note, basis) {
  const population = basis.population;
  if (!_isPlainObject(population)) return { ok: false, reason: 'invalid_basis' };
  const rows = Number(population.rows);
  if (!Number.isFinite(rows)) return { ok: false, reason: 'invalid_basis' };
  if (rows < MIN_CORPUS_ROWS) return { ok: false, reason: 'too_few_rows' };
  const allowed = new Set([_numeralKey(String(population.rows))]);
  const measures = Array.isArray(basis.measures) ? basis.measures : [];
  for (const measure of measures) {
    if (!_isPlainObject(measure)) continue;
    for (const key of ['p10', 'p50', 'p90']) {
      const value = measure[key];
      if (value === null || value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value)) return { ok: false, reason: 'invalid_basis' };
      allowed.add(_numeralKey(String(value)));
    }
    // A measure's NAME is part of the basis, so a numeral inside a measure's own name is backed by
    // that basis: a rule about `colons_per_100w` may say "per 100 words" even though its row is 0/0/0.
    // Only tokens of a name the basis itself carries are added — a numeral no row, no population count
    // and no measure name holds is still `number_not_in_basis`.
    if (typeof measure.name === 'string') {
      for (const token of numeralsIn(measure.name)) allowed.add(_numeralKey(token));
    }
  }
  for (const token of numeralsIn(_basisText(note))) {
    if (!allowed.has(_numeralKey(token))) return { ok: false, reason: 'number_not_in_basis' };
  }
  return { ok: true };
}

function _validateWordedBasis(note, basis) {
  const support = basis.support;
  if (!_isPlainObject(support)) return { ok: false, reason: 'invalid_basis' };
  const value = Number(support.value);
  const decided = Number(support.decided);
  if (!Number.isFinite(value) || !Number.isFinite(decided)) return { ok: false, reason: 'invalid_basis' };
  if (value < MIN_SUPPORT || decided < MIN_DECIDED_PAIRS) return { ok: false, reason: 'support_below_floor' };
  // A wording rule's text carries NO numeral at all — its proof is a held-out support score,
  // not a measurement, so a number in it is not backed by the basis.
  if (numeralsIn(_basisText(note)).length > 0) return { ok: false, reason: 'number_not_in_basis' };
  return { ok: true };
}

// A writing note's scope is ALWAYS global/owner. The door sets it; a note that names any other scope
// is refused `invalid_scope` — never silently rescoped, and never pushed through the generic
// `allow_global` refusal (a writing rule is global by construction and the caller's grant does not
// apply to it).
function _validateWritingScope(raw) {
  if (raw === null || raw === undefined) return { ok: true, scope: { ...GLOBAL_SCOPE } };
  if (!_isPlainObject(raw)) return { ok: false, reason: 'invalid_scope' };
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : null;
  if (kind !== GLOBAL_SCOPE.kind || id !== GLOBAL_SCOPE.id) return { ok: false, reason: 'invalid_scope' };
  return { ok: true, scope: { ...GLOBAL_SCOPE } };
}

/**
 * Validate ONE `writing` note at the write door and in the correct path.
 *
 * A `stated` note keeps the store's existing evidence + fidelity steps (the caller runs them); this
 * only enforces its surface. A `summarized` note must come from the job (`summarized_writer_refused`)
 * and must pass `validateSummarizedBasis`, which stands in for those steps.
 *
 * @param {object} note the caller's note ({ applies_to, origin, basis, summary, why, how_to_apply, scope })
 * @param {{writer?:string}} context the TRUSTED write context
 * @returns {{ok:true, scope:object, applies_to:object, origin:string, basis:object|null}
 *          |{ok:false, reason:string}}
 *   `invalid_type` (flag off), `invalid_note`, `invalid_scope`, `invalid_applies_to`, `invalid_origin`,
 *   `summarized_writer_refused`, plus every `validateSummarizedBasis` reason.
 */
function validateWritingNote(note, context) {
  if (!writingRulesEnabled()) return { ok: false, reason: 'invalid_type' };
  if (!_isPlainObject(note)) return { ok: false, reason: 'invalid_note' };
  const scope = _validateWritingScope(note.scope);
  if (!scope.ok) return scope;
  const applies = note.applies_to;
  const surface = _isPlainObject(applies) && typeof applies.surface === 'string' ? applies.surface : null;
  if (surface === null || !(SURFACES.includes(surface) || surface === SURFACE_ALL)) {
    return { ok: false, reason: 'invalid_applies_to' };
  }
  if (typeof note.origin !== 'string' || !ORIGINS.includes(note.origin)) {
    return { ok: false, reason: 'invalid_origin' };
  }
  if (note.origin === 'summarized') {
    // A LEARNED (summarized) note never carries `avoid` — the job did not hear the owner say
    // it, so a forbidden-phrase list on it would be invented data. Refused, never silently ignored.
    if (_avoidOf(note).length > 0) return { ok: false, reason: 'invalid_avoid' };
    const writer = context && typeof context.writer === 'string' ? context.writer : null;
    if (writer !== WRITING_RULES_JOB) return { ok: false, reason: 'summarized_writer_refused' };
    const basis = validateSummarizedBasis(note);
    if (!basis.ok) return basis;
    return { ok: true, scope: scope.scope, applies_to: { surface }, origin: note.origin, basis: note.basis };
  }
  // A STATED note's `avoid` is bounded here (the same validator the two write doors and the
  // record door call) and travels on `applies_to` — the one object the store persists verbatim
  // (brain/agent-memory.js#_insertNote). The body-containment filter runs in `writeStated` (it owns
  // the `body` and the `avoid_dropped` count); this only checks the bounds.
  const avoid = normalizeAvoid(_isPlainObject(applies) ? applies.avoid : undefined);
  if (!avoid.ok) return { ok: false, reason: 'invalid_avoid' };
  return {
    ok: true,
    scope: scope.scope,
    // The key is present only when the rule carries phrases, so a rule without any keeps the shape
    // every stored note already has.
    applies_to: avoid.value ? { surface, avoid: avoid.value } : { surface },
    origin: note.origin,
    basis: null,
  };
}

// ── replay identity ─────────────────────────────────────────────────────────────────────────────
// A STATED rule's identity is its key — `writing/<surface>/stated/<sha12 of the owner's own
// text>` — plus the readable content the caller restated. The owner's sentence is the same rule
// whoever they said it to, so a replay quoted from a DIFFERENT source row is still a replay: it
// reuses the stored row rather than minting a second one or demanding a revision.
//
// A SUMMARIZED rule deliberately keeps the store's evidence-based comparison: its key is its
// measure/wording identity, so a different text under the same key is a real UPDATE, not a replay.
function sameStatedRule(am, note) {
  if (!_isPlainObject(am) || !_isPlainObject(note)) return false;
  const type = typeof am.type === 'string' ? am.type : (typeof am.kind === 'string' ? am.kind : '');
  // A stated rule of EITHER rule type (`writing` or `routing`) replays by its code-derived key plus the
  // readable content the caller restated — the type is part of the key, so the two can never collide.
  if (!TYPES.includes(type) || note.type !== type || note.origin !== 'stated') return false;
  if ((typeof am.key === 'string' ? am.key : '') !== note.key) return false;
  if ((typeof am.summary === 'string' ? am.summary : '') !== note.summary) return false;
  if ((typeof am.body === 'string' ? am.body : '') !== note.body) return false;
  if ((am.why === undefined ? null : am.why) !== note.why) return false;
  if ((am.how_to_apply === undefined ? null : am.how_to_apply) !== note.how_to_apply) return false;
  // `avoid` is part of the revision input — a replay with a DIFFERENT phrase list is a new
  // revision of the same rule, not the same rule again, so the store answers `revision_required`.
  const amAvoid = _avoidOf(am);
  const noteAvoid = _avoidOf(note);
  return amAvoid.length === noteAvoid.length && amAvoid.every((phrase, i) => phrase === noteAvoid[i]);
}

// ── stored-note proof and identity readers ───────────────────────────────────────────────────────
// Extracted from brain/agent-memory.js (which sits at its 1500-line cap) so the write door keeps only
// its call sites. All three are pure: no database, no state, nothing to configure.

// (writing, routing): a note whose proof is NOT a word-for-word quotation of
// a source, so its evidence/fidelity/equivalence steps are replaced by the door's own check
// (validateWritingNote's `basis` check, validateRoutingNote's structural check, or the claim
// validator's own re-run). A SUMMARIZED writing rule carries a `basis`; a routing rule that is not
// `stated` (capability/summarized) carries no owner quotation either. A claim is answered by
// `isLearnedClaim` in brain/agent-memory-claims.js, not here.
function isBasisProved(note) {
  if (!note) return false;
  if (note.type === WRITING_TYPE) return note.origin === 'summarized';
  if (note.type === ROUTING_TYPE) return note.origin !== 'stated';
  return false;
}

// Recursively key-sorted JSON, so object key order never decides a note's identity (the write door's
// replay comparison reads it).
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

// The validated v1 fidelity record a stored note carries, normalized to its closed shape, or null
// when it is absent/malformed/another version. Read-only: nothing here re-validates against a source
// (the write door already did, and `resolveEvidenceAuthority` is what detects later custody drift).
function storedFidelityRecord(am) {
  const stored = am && am.fidelity;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
  if (stored.version !== FIDELITY_VERSION) return null;
  if (typeof stored.assertion_quote !== 'string' || !stored.assertion_quote) return null;
  if (typeof stored.summary_quote !== 'string' || !stored.summary_quote) return null;
  const nullable = ['application_quote', 'reason_quote', 'reach_quote'];
  for (const key of nullable) {
    if (stored[key] !== null && typeof stored[key] !== 'string') return null;
  }
  const qualifiers = Array.isArray(stored.qualifier_quotes) ? stored.qualifier_quotes : null;
  if (qualifiers === null || qualifiers.some((entry) => typeof entry !== 'string' || !entry)) return null;
  const span = stored.assertion_span;
  if (!span || typeof span !== 'object' || Array.isArray(span)) return null;
  if (!Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end)) return null;
  if (span.start < 0 || span.end < span.start) return null;
  return {
    version: FIDELITY_VERSION,
    assertion_quote: stored.assertion_quote,
    summary_quote: stored.summary_quote,
    application_quote: stored.application_quote === undefined ? null : stored.application_quote,
    reason_quote: stored.reason_quote === undefined ? null : stored.reason_quote,
    reach_quote: stored.reach_quote === undefined ? null : stored.reach_quote,
    qualifier_quotes: [...qualifiers],
    assertion_span: { start: span.start, end: span.end },
  };
}

// ── keys ─────────────────────────────────────────────────────────────────────────────────
function sha12(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 12);
}

// The normalised statement a wording rule's key is derived from (and the `keep` comparison in the
// job's maintenance pass): whitespace-collapsed, trimmed. Case is content and is preserved.
function normaliseStatement(text) {
  return String(text === null || text === undefined ? '' : text).replace(/\s+/g, ' ').trim();
}

function statedKey(surface, body) {
  return `writing/${surface}/stated/${sha12(body)}`;
}

function measureKey(surface, names) {
  const list = (Array.isArray(names) ? names : [])
    .map((name) => (typeof name === 'string' ? name.trim() : ''))
    .filter(Boolean)
    .sort();
  return `writing/${surface}/measure/${list.join('+')}`;
}

function wordingKey(surface, statement) {
  return `writing/${surface}/wording/${sha12(normaliseStatement(statement))}`;
}

// A writing rule's stable identity for a `merge`: the surface plus the measure names, or the
// normalised statement.
function derivedKey(surface, basis, summary) {
  if (basis && basis.kind === 'measure') {
    return measureKey(surface, (Array.isArray(basis.measures) ? basis.measures : []).map((m) => m && m.name));
  }
  return wordingKey(surface, summary);
}

// ── routing keys ────────────────────────────────────────────────────────────────────
// Identity is CODE-DERIVED, never a model's choice: a rule is `routing/<role>/<model>/<jobKey>/
// <verdict>`, its jobKey `class=<lane_class>` optionally `+shape=<work_shape>` and `+need=<need>`.
// `jobKeyOf` builds that string once so the tool and the daily job can never spell it two ways.
function routingJobKey({ laneClass = null, shape = null, need = null } = {}) {
  const parts = [];
  if (typeof laneClass === 'string' && laneClass) parts.push(`class=${laneClass}`);
  if (typeof shape === 'string' && shape) parts.push(`shape=${shape}`);
  if (typeof need === 'string' && need) parts.push(`need=${need}`);
  return parts.join('+');
}

/** `routing/tl/model-a/class=design+need=web_research/unfit`. */
function routingKey({ role, model, jobKey, verdict } = {}) {
  return `routing/${role}/${model}/${jobKey}/${verdict}`;
}

/** `routing/capability/<route>/lacks/<tool>` — keyed by ROUTE, never by model. */
function routingCapabilityKey({ route, tool } = {}) {
  return `routing/capability/${route}/lacks/${tool}`;
}

/** `routing/stated/<sha12(normaliseStatement(text))>` (stated form, role omitted). */
function routingStatedKey(text) {
  return `routing/stated/${sha12(normaliseStatement(text))}`;
}

/**
 * The CELL calibration rule's identity — `routing/cell/<pair_key>/<cell>`, or the
 * PARENT form `routing/cell/<pair_key>/<wildcard>/<nature>/<risk>`. Both halves are validated here: a pair key
 * must be `p_` + 12 lower-case hex, and a cell must be exactly three non-empty `/`-separated parts (so
 * `*` in the first part is legal, and nothing else is). An invalid input returns `null` — a malformed
 * key is never minted, and the caller skips the row.
 * @param {{pairKey?:string, cell?:string}} [input]
 * @returns {string|null}
 */
function routingCellKey({ pairKey, cell } = {}) {
  const pair = typeof pairKey === 'string' ? pairKey.trim() : '';
  if (!ROUTING_PAIR_KEY_RE.test(pair)) return null;
  const parts = typeof cell === 'string' ? cell.split('/') : [];
  if (parts.length !== 3) return null;
  for (const part of parts) if (!part) return null;
  return `routing/cell/${pair}/${parts.join('/')}`;
}

/**
 * The study role's ROUTING_ROLES token — `lead` is the lead role (`tl`), `worker` and
 * `reviewer` are their own tokens. Anything else returns `null` (never a guess, never a silent default).
 * @param {unknown} role
 * @returns {string|null}
 */
function routingRoleToken(role) {
  if (typeof role !== 'string') return null;
  const name = role.trim();
  if (!name) return null;
  if (name === 'lead') return ROUTING_LEAD_TOKEN;
  return ROUTING_ROLES.includes(name) ? name : null;
}

/** One `/`-joined key member: a non-empty trimmed string with no whitespace and no `..`. Null otherwise. */
function _keyPart(value) {
  if (typeof value !== 'string') return null;
  const part = value.trim();
  if (!part || /\s/.test(part) || part.includes('..')) return null;
  return part;
}

/**
 * The MEASURED rule's identity — `routing/measured/<role>/<job>/<condition>`, as the
 * workthrough spells it (`routing/measured/reviewer/bugfix/judgement/ordinary/tools=probe`). The role
 * is the STUDY role written as its token (`lead` → `tl`), the job the measurement row's own job string
 * (a reviewer/lead cell such as `bugfix/judgement/ordinary`, or a worker's `class=<task_class>[+risk=…]`)
 * and the condition its canonical `k=v;k=v` key. A malformed key is never minted: a missing part, a
 * non-string, whitespace or `..` returns `null` and the caller skips the row.
 * @param {{role?:string, job?:string, conditionKey?:string}} [input]
 * @returns {string|null}
 */
function routingMeasuredKey({ role, job, conditionKey } = {}) {
  const token = routingRoleToken(role);
  const jobPart = _keyPart(job);
  const conditionPart = _keyPart(conditionKey);
  if (!token || !jobPart || !conditionPart) return null;
  return `routing/measured/${token}/${jobPart}/${conditionPart}`;
}

// ── routing notes ───────────────────────────────────────────────────────────
/** The one stated-routing-rule proof: the existing word-for-word check, under ROUTING_PROOF_SCOPE. */
function routingProof(note, sources) {
  return validateWriteFidelity({ note, scope: ROUTING_PROOF_SCOPE, sources });
}

// A routing rule's scope is GLOBAL or one TICKET, never a session/repository. A raw
// `{kind:'global'}` (or an omitted scope) is normalised to the owner scope; anything else is refused
// `invalid_scope` rather than silently rescoped.
function _validateRoutingScope(raw) {
  if (raw === null || raw === undefined) return { ok: true, scope: { ...ROUTING_SCOPE_GLOBAL } };
  if (!_isPlainObject(raw)) return { ok: false, reason: 'invalid_scope' };
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (kind === 'global') return { ok: true, scope: { ...ROUTING_SCOPE_GLOBAL } };
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (kind === ROUTING_SCOPE_TICKET_KIND && id) return { ok: true, scope: { kind: ROUTING_SCOPE_TICKET_KIND, id } };
  return { ok: false, reason: 'invalid_scope' };
}

// The declared job a routing rule keys on: `{class?, shape?, need?}`, each member of its closed set.
// A `null`/absent member is simply not part of the key; a MALFORMED one is refused, never dropped
// (a rule that quietly lost its `need=` would steer a job it was never about).
function _normaliseRoutingJob(raw) {
  const job = _isPlainObject(raw) ? raw : {};
  const out = {};
  if (job.class !== undefined && job.class !== null) {
    if (typeof job.class !== 'string' || !ROUTING_LANE_CLASSES.includes(job.class.trim())) {
      return { ok: false, reason: 'lane_class_invalid' };
    }
    out.class = job.class.trim();
  }
  if (job.shape !== undefined && job.shape !== null) {
    if (typeof job.shape !== 'string' || !job.shape.trim()) return { ok: false, reason: 'shape_invalid' };
    out.shape = job.shape.trim();
  }
  if (job.need !== undefined && job.need !== null) {
    if (typeof job.need !== 'string' || !ROUTING_NEEDS.includes(job.need.trim())) {
      return { ok: false, reason: 'need_invalid' };
    }
    out.need = job.need.trim();
  }
  return { ok: true, job: out };
}

function _normaliseEvidence(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list.filter((id) => typeof id === 'string' && id).slice(-50);
}

// A `measured` rule's `job` is the measurement row's own job string — the cell
// (`bugfix/judgement/ordinary`) for a reviewer/lead study, `class=<task_class>[+risk=…]` for a worker —
// the middle member of the rule's key, stored verbatim. Unlike a cell rule there is no absent form: a
// rule with no job has no identity, so a missing or blank one is refused rather than silently defaulted.
function _normaliseMeasuredJob(raw) {
  if (typeof raw === 'string' && raw.trim()) return { ok: true, job: raw.trim() };
  return { ok: false, reason: 'job_invalid' };
}

// A `calibrated` CELL rule's `job` is the CELL string itself (`bugfix/recipe/ordinary`, or the
// parent `*/recipe/ordinary`), not the class/shape/need slots a learned rule carries. Stored verbatim;
// an absent one is `{}`. A malformed non-string, non-object value is refused rather than silently lost.
function _normaliseCellJob(raw) {
  if (raw === undefined || raw === null) return { ok: true, job: {} };
  if (typeof raw === 'string') return { ok: true, job: raw.trim() || {} };
  if (_isPlainObject(raw)) return { ok: true, job: raw };
  return { ok: false, reason: 'job_invalid' };
}

/**
 * The write DOOR's `routing` branch (brain/agent-memory.js#_validateNote). It lives here with the
 * rest of the type's rules because the storage module sits at its file-size cap, so the door keeps only
 * the call site.
 *
 * The door's own normalised values (`key`, `summary`, `body`) are handed in and WIN over the raw note's,
 * exactly as the writing branch passes them, so the two rule types are normalised one way. The rule's
 * scope is `validateRoutingNote`'s to set (global/owner or the named ticket), which is why the door's
 * generic scope/`allow_global` handling deliberately does not apply to this type.
 *
 * @param {object} note the caller's raw note (already proved to be a plain object by the door)
 * @param {{key:string, summary:string, body:string}} normalised the door's own normalised fields
 * @param {{writer?:string}} context the TRUSTED write context
 * @returns {{ok:true, note:object}|{ok:false, reason:string}}
 */
function routingDoorNote(note, { key, summary, body }, context) {
  if (!routingRulesEnabled()) return { ok: false, reason: 'invalid_type' };
  const routing = validateRoutingNote({ ...note, key, summary, body }, context);
  if (!routing.ok) return { ok: false, reason: routing.reason };
  return { ok: true, note: routing.note };
}

/**
 * Validate ONE `routing` note at the write door and in the correct path.
 *
 * Five origins, each with its own proof: `stated` (the owner's own words + structured
 * slots; the caller runs the word-for-word check under ROUTING_PROOF_SCOPE), `capability` (one
 * observed structured error, keyed by ROUTE, verdict `lacks`), `summarized` (the daily job only,
 * writer-gated exactly like a writing rule), `calibrated` (the cell fold's own rule) and
 * `measured` (the measured-routing fold's rule — the state, the preferred model and the text are
 * `computeRule`'s, never authored). The normalised note's `routing` object is what the store persists
 * verbatim and what recall projects.
 *
 * @param {object} note `{ key, origin, scope, role, job, verdict, model, route, prefer, summary, body,
 *                        counts, evidence, said, condition_key, incumbent }` — `key` is the caller's
 *                        key; the last two belong to a `measured` rule.
 * @param {{writer?:string}} context the TRUSTED write context
 * @returns {{ok:true, note:object}|{ok:false, reason:string}} `invalid_type` (flag off), `invalid_note`,
 *   `invalid_origin`, `invalid_scope`, `role_invalid`, `verdict_invalid`, `prefer_invalid`,
 *   `model_unknown`, `route_required`, `summarized_writer_refused`, `invalid_summary`, `invalid_body`,
 *   `condition_required` (a `measured` rule with no condition), plus every `_normaliseRoutingJob`
 *   reason (`lane_class_invalid`, `shape_invalid`, `need_invalid`, `job_invalid`).
 */
function validateRoutingNote(note, context) {
  if (!routingRulesEnabled()) return { ok: false, reason: 'invalid_type' };
  if (!_isPlainObject(note)) return { ok: false, reason: 'invalid_note' };
  const origin = typeof note.origin === 'string' ? note.origin : null;
  if (origin === null || !ROUTING_ORIGINS.includes(origin)) return { ok: false, reason: 'invalid_origin' };
  // A `calibrated` CELL rule is a DIFFERENT shape — verdict = the cell STATE (CELL_STATES),
  // prefer = the LEAD (LEAD_ROLES) and the job is the cell string — so its closed sets are checked
  // instead of the learned `fit`/`unfit` verdicts and `delegate`/`default` preferences.
  // Adds a third shape: a `measured` rule carries the computed STATE (MEASURED_STATES), the preferred
  // MODEL as `prefer` (a DATA value from `computeRule`, never a vocabulary this module knows) and its
  // condition, so its members are checked against their own sets too.
  const isCell = origin === 'calibrated';
  const isMeasured = origin === 'measured';
  const scope = _validateRoutingScope(note.scope);
  if (!scope.ok) return scope;
  if (origin === 'summarized') {
    const writer = context && typeof context.writer === 'string' ? context.writer : null;
    if (writer !== ROUTING_RULES_JOB) return { ok: false, reason: 'summarized_writer_refused' };
  }
  const role = typeof note.role === 'string' && note.role.trim() ? note.role.trim() : ROUTING_ROLES[0];
  if (!ROUTING_ROLES.includes(role)) return { ok: false, reason: 'role_invalid' };
  const job = isCell ? _normaliseCellJob(note.job) : (isMeasured ? _normaliseMeasuredJob(note.job) : _normaliseRoutingJob(note.job));
  if (!job.ok) return job;
  let verdict = note.verdict === undefined || note.verdict === null ? null : String(note.verdict).trim();
  if (isCell) {
    if (verdict === null || !CELL_STATES.includes(verdict)) return { ok: false, reason: 'verdict_invalid' };
  } else if (isMeasured) {
    if (verdict === null || !MEASURED_STATES.includes(verdict)) return { ok: false, reason: 'verdict_invalid' };
  } else if (verdict !== null && !ROUTING_VERDICTS.includes(verdict)) return { ok: false, reason: 'verdict_invalid' };
  if (origin === 'capability') verdict = 'lacks';
  let prefer = note.prefer === undefined || note.prefer === null ? null : String(note.prefer).trim();
  if (isCell) {
    if (prefer !== null && !LEAD_ROLES.includes(prefer)) return { ok: false, reason: 'prefer_invalid' };
  } else if (isMeasured) {
    // A measured rule's `prefer` is the model `computeRule` preferred — an opaque data string, so
    // only its PRESENCE is checked here, never its spelling.
    if (prefer === null) return { ok: false, reason: 'prefer_invalid' };
  } else if (prefer !== null && !ROUTING_PREFERENCES.includes(prefer)) return { ok: false, reason: 'prefer_invalid' };
  const model = note.model === undefined || note.model === null ? null : String(note.model).trim();
  if (note.model !== undefined && note.model !== null && !model) return { ok: false, reason: 'model_unknown' };
  const route = note.route === undefined || note.route === null ? null : String(note.route).trim();
  const tool = (() => {
    const raw = note.tool !== undefined && note.tool !== null ? note.tool
      : (_isPlainObject(note.job) ? note.job.tool : undefined);
    return raw === undefined || raw === null ? null : String(raw).trim() || null;
  })();
  // A capability rule is keyed by ROUTE and names the tool it lacks; without both it has no
  // identity and would collide with every other route's rule.
  if (origin === 'capability' && !route) return { ok: false, reason: 'route_required' };
  if (origin === 'capability' && !tool) return { ok: false, reason: 'tool_required' };
  const summary = typeof note.summary === 'string' ? note.summary : '';
  const body = typeof note.body === 'string' ? note.body : '';
  if (!summary.trim()) return { ok: false, reason: 'invalid_summary' };
  if (!body.trim()) return { ok: false, reason: 'invalid_body' };
  const said = origin === 'stated' ? (typeof note.said === 'string' && note.said.trim() ? note.said : summary) : null;
  const routing = {
    origin,
    role,
    model,
    route,
    job: job.job,
    verdict,
    prefer,
    scope: scope.scope,
    counts: _isPlainObject(note.counts) ? note.counts : null,
    evidence: _normaliseEvidence(note.evidence),
    text: summary,
    said,
  };
  // capability rules name the tool they lack (the key holds it too).
  if (origin === 'capability') routing.tool = tool;
  // A measured rule carries the condition it was measured in and the incumbent it was
  // measured AGAINST (a rule applies only against that incumbent). Without a condition the rule has
  // no identity — `routing/measured/<role>/<job>/<condition>` could not name it — so it is required.
  if (isMeasured) {
    routing.condition_key = typeof note.condition_key === 'string' ? note.condition_key.trim() : '';
    if (!routing.condition_key) return { ok: false, reason: 'condition_required' };
    const incumbent = _isPlainObject(note.incumbent) ? note.incumbent : null;
    routing.incumbent = incumbent
      ? { model: typeof incumbent.model === 'string' && incumbent.model.trim() ? incumbent.model.trim() : null, route: typeof incumbent.route === 'string' ? incumbent.route.trim() : '' }
      : null;
  }
  return {
    ok: true,
    note: {
      key: typeof note.key === 'string' ? note.key : '',
      type: ROUTING_TYPE,
      summary,
      body,
      why: null,
      how_to_apply: null,
      scope: scope.scope,
      origin,
      routing,
      said,
    },
  };
}

// ── stored-row readers ──────────────────────────────────────────────────────────────────────────
// Minimal, local readers (the same shape brain/agent-memory.js enforces on the way in) so this
// module never imports the storage module back and never creates a require cycle.
function _agentMemoryOf(row) {
  if (!row || typeof row.metadata_json !== 'string') return null;
  let meta = null;
  try {
    meta = JSON.parse(row.metadata_json);
  } catch {
    return null; // expected: a malformed stored row is not a note
  }
  const am = meta && meta[AGENT_MEMORY_KEY];
  if (!_isPlainObject(am)) return null;
  if (am.scope_verified !== true) return null;
  return am;
}

function _revisionOf(am) {
  const n = Number(am && am.revision);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
}

function _isWritingRow(row) {
  const am = _agentMemoryOf(row);
  return am !== null && am.type === WRITING_TYPE;
}

function _isRoutingRow(row) {
  const am = _agentMemoryOf(row);
  return am !== null && am.type === ROUTING_TYPE;
}

// One stored routing row -> the tool's list shape. The structured payload lives in `am.routing`
// (persisted verbatim by the door); `status` is the row's own knowledge status, mapped onto the three
// names promised (`active` / `disputed` / `retracted`).
//
// A `measured` rule reports the condition it was measured in and the incumbent it was
// measured against, and — because the owner's `memda_routing_rule remove` IS the veto —
// a RETRACTED measured rule lists as `vetoed` (the state defined for exactly this), while its
// `status` stays `retracted`: the fold never re-creates it.
function _routingVerdictOf(routing, row) {
  if (typeof routing.verdict !== 'string') return null;
  if (routing.origin === 'measured' && row.status === 'retracted') return 'vetoed';
  return routing.verdict;
}

function _routingView(row) {
  const am = _agentMemoryOf(row);
  if (!am || am.type !== ROUTING_TYPE) return null;
  const routing = _isPlainObject(am.routing) ? am.routing : {};
  return {
    id: row.id,
    key: typeof am.key === 'string' ? am.key : '',
    revision: _revisionOf(am),
    status: row.status === 'active' ? 'active' : (row.status === 'disputed' ? 'disputed' : row.status),
    type: ROUTING_TYPE,
    origin: typeof routing.origin === 'string' ? routing.origin : null,
    role: typeof routing.role === 'string' ? routing.role : null,
    model: typeof routing.model === 'string' ? routing.model : null,
    route: typeof routing.route === 'string' ? routing.route : null,
    job: _isPlainObject(routing.job) ? routing.job : {},
    condition_key: typeof routing.condition_key === 'string' && routing.condition_key ? routing.condition_key : null,
    incumbent: _isPlainObject(routing.incumbent) ? routing.incumbent : null,
    verdict: _routingVerdictOf(routing, row),
    prefer: typeof routing.prefer === 'string' ? routing.prefer : null,
    scope: _isPlainObject(routing.scope) ? routing.scope : _scopeOf(am),
    counts: _isPlainObject(routing.counts) ? routing.counts : null,
    evidence: Array.isArray(routing.evidence) ? routing.evidence : [],
    text: typeof routing.text === 'string' ? routing.text : (typeof am.summary === 'string' ? am.summary : ''),
    said: typeof routing.said === 'string' ? routing.said : null,
    updated_at: row.valid_from ?? null,
  };
}

function _scopeOf(am) {
  const scope = am && _isPlainObject(am.scope) ? am.scope : null;
  return scope ? { kind: scope.kind, id: scope.id } : null;
}

function _rowView(row) {
  const am = _agentMemoryOf(row);
  if (!am) return null;
  return {
    id: row.id,
    key: typeof am.key === 'string' ? am.key : '',
    revision: _revisionOf(am),
    status: row.status,
    origin: typeof am.origin === 'string' ? am.origin : null,
    surface: _isPlainObject(am.applies_to) && typeof am.applies_to.surface === 'string'
      ? am.applies_to.surface : null,
    summary: typeof am.summary === 'string' ? am.summary : '',
    // The phrases the owner never uses, as stored (always an array, possibly empty).
    avoid: _avoidOf(am),
    why: typeof am.why === 'string' ? am.why : null,
    how_to_apply: typeof am.how_to_apply === 'string' ? am.how_to_apply : null,
    basis: _isPlainObject(am.basis) ? am.basis : null,
    updated_at: row.valid_from ?? null,
  };
}

// ── the facade ──────────────────────────────────────────────────────────────────────────────────
/**
 * The write/list facade the MCP tool and the scheduled job call.
 *
 * `commit` is REQUIRED for every note write: it is the caller's own write seam — the tool handler
 * passes `(options) => brainWrite('commitAgentMemory', options)` (loops/brain-write.js), the job
 * passes its own in-process `commitAgentMemory`. The facade never opens a database of its own, so a
 * read-only-brained process routes its writes to the owner exactly as its caller already does.
 *
 * `brain` is the brain module used for the status transitions (`supersedeInto`, `setShown`) and for
 * `listWritingNotes`; it is REQUIRED for those calls (the caller already holds it). This module never
 * requires `../brain` itself: brain.js reaches it through brain/agent-memory.js, so a default here
 * closed a brain.js cycle around every writing module (tools/test-reach-lint.js largestCycle).
 */
function createWritingNotes({ commit = null, brain = null, now = null } = {}) {
  const _now = typeof now === 'function' ? now : () => new Date().toISOString();
  const _brain = () => {
    if (!brain) throw new Error('createWritingNotes: a `brain` binding is required to read or transition a writing note');
    return brain;
  };

  function _requireCommit() {
    if (typeof commit !== 'function') {
      throw new Error('createWritingNotes: a `commit` write seam is required to write a writing note');
    }
    return commit;
  }

  // The trusted context a job/tool write carries. `allow_global` is true because a writing rule IS a
  // global/owner row by construction (the store's read/correct/forget eligibility for a global scope
  // requires it); `writer` is what `validateWritingNote` checks for a summarized rule. Neither value
  // is ever taken from a model argument.
  function jobContext() {
    return {
      session_id: WRITING_RULES_JOB,
      writer: WRITING_RULES_JOB,
      allow_global: true,
      native_memory: null,
    };
  }

  // A second identical write is a REPLAY, never a second row: the store answers `changed: false` with
  // the row it kept, and the caller is told so explicitly.
  function _reused(result) {
    if (result && result.ok === true && result.changed === false) return { ...result, reused: true };
    return result;
  }

  function _row(id) {
    const rowId = typeof id === 'string' ? id.trim() : '';
    if (!rowId) return null;
    const row = _brain().getKnowledge(rowId);
    if (!row || row.extraction_method !== EXTRACTION_METHOD) return null;
    return row;
  }

  /**
   * Write (or replay) the owner's own rule. `body` must be the owner's paragraph and `summary` a
   * literal subspan of it — the store's existing fidelity check enforces that; this only supplies the
   * type, the global/owner scope and the derived key.
   */
  async function writeStated({ summary, body, surface, evidence, context, avoid = null } = {}) {
    // Bound the phrases, then keep only those the owner actually wrote (a phrase that is not
    // in `body` is dropped and counted). The kept list rides `applies_to` — the one object the store
    // persists verbatim — and `avoid_dropped` is reported on the result, never silently swallowed.
    const bounded = normalizeAvoid(avoid);
    if (!bounded.ok) return { ok: false, reason: 'invalid_avoid', detail: bounded.detail };
    const filtered = filterAvoidAgainstBody(bounded.value || [], body);
    const note = {
      key: statedKey(surface, body),
      type: WRITING_TYPE,
      summary,
      body,
      why: null,
      how_to_apply: null,
      scope: { ...GLOBAL_SCOPE },
      applies_to: filtered.kept.length ? { surface, avoid: filtered.kept } : { surface },
      origin: 'stated',
    };
    const result = _reused(await _requireCommit()({ action: 'remember', note, evidence, context }));
    if (result && typeof result === 'object' && !Array.isArray(result)) result.avoid_dropped = filtered.dropped;
    return result;
  }

  /**
   * Write a rule the job summarized from the owner's own text. `key` is the identity (derived
   * from the surface + measure names, or the normalised statement, when omitted). Refused
   * `summarized_writer_refused` unless it is called through this facade (which supplies the job
   * writer), and by `validateSummarizedBasis` when the basis does not hold its own numbers.
   */
  async function writeSummarized({ key, summary, how_to_apply = null, why = null, surface, basis } = {}) {
    const note = {
      key: typeof key === 'string' && key.trim() ? key.trim() : derivedKey(surface, basis, summary),
      type: WRITING_TYPE,
      summary,
      // A summarized rule has no owner paragraph; the readable text IS the summary (the renderer and
      // the tool read `summary`/`how_to_apply`). The store still requires a non-empty bounded body.
      body: summary,
      why,
      how_to_apply,
      scope: { ...GLOBAL_SCOPE },
      applies_to: { surface },
      origin: 'summarized',
      basis,
    };
    return _reused(await _requireCommit()({ action: 'remember', note, evidence: [], context: jobContext() }));
  }

  /**
   * Supersede one summarized rule with a new revision (the job's `update` op). The old row is left
   * `superseded` with `superseded_by` = the new row's id, the new row is at revision + 1 — both are
   * replicated columns, so a status change is never a metadata-only update.
   */
  async function updateSummarized({ id, expected_revision, summary, how_to_apply = null, why = null, basis } = {}) {
    const current = _row(id);
    if (!current) return { ok: false, reason: 'not_found' };
    const am = _agentMemoryOf(current);
    if (!am || am.type !== WRITING_TYPE) return { ok: false, reason: 'not_a_writing_rule' };
    if (am.origin !== 'summarized') return { ok: false, reason: 'stated_rule_immutable' };
    const note = {
      key: typeof am.key === 'string' ? am.key : '',
      type: WRITING_TYPE,
      summary,
      body: summary,
      why,
      how_to_apply,
      scope: { ...GLOBAL_SCOPE },
      applies_to: _isPlainObject(am.applies_to) ? am.applies_to : null,
      origin: 'summarized',
      basis,
    };
    return _requireCommit()({
      action: 'correct', id: current.id, expected_revision, note, evidence: [], context: jobContext(),
    });
  }

  /**
   * The stored rules, newest first. `statuses` defaults to `['active', 'disputed']` — the rows the
   * store is keeping (a `superseded` or `retracted` row is opt-in). `surface` filters to one surface
   * plus the `all` wildcard rows.
   */
  function listWritingNotes({ surface = null, statuses = null } = {}) {
    const wanted = Array.isArray(statuses) && statuses.length ? new Set(statuses) : new Set(['active', 'disputed']);
    const rows = ruleRowsOfType(_brain().getDb(), WRITING_TYPE);
    const notes = [];
    for (const row of rows) {
      if (!wanted.has(row.status)) continue;
      const view = _rowView(row);
      if (!view) continue;
      if (typeof surface === 'string' && view.surface !== surface && view.surface !== SURFACE_ALL) continue;
      notes.push(view);
    }
    return { ok: true, notes };
  }

  /**
   * Forget one rule (`retracted` + the store's suppression record). The job never re-creates it: a
   * later write of the same text or key is refused by the store's existing suppression rule.
   */
  async function forgetWritingNote(id, { reason = 'writing rule removed by the owner' } = {}) {
    const current = _row(id);
    if (!current) return { ok: false, reason: 'not_found' };
    const am = _agentMemoryOf(current);
    if (!am || am.type !== WRITING_TYPE) return { ok: false, reason: 'not_a_writing_rule' };
    return _requireCommit()({
      action: 'forget',
      id: current.id,
      expected_revision: _revisionOf(am),
      reason,
      context: jobContext(),
    });
  }

  /**
   * Mark every id in `ids` superseded by `successorId`, in ONE transaction (both columns are
   * replicated). Refused `stated_rule_immutable` when a stated rule is among `ids` and the successor
   * is not itself stated (the dedupe of a learned rule into the owner's own words).
   */
  function supersedeInto(ids, successorId) {
    return _supersedeInto({ brain: _brain(), ids, successorId });
  }

  /** show/hide a rule (`active` <-> `disputed`). Only a `summarized` rule may be hidden. */
  function setShown(id, shown) {
    return _setShown({ brain: _brain(), id, shown });
  }

  return {
    writeStated,
    writeSummarized,
    updateSummarized,
    listWritingNotes,
    forgetWritingNote,
    supersedeInto,
    setShown,
    jobContext,
    now: _now,
  };
}

/**
 * The stored rule rows of ONE type, newest first, straight from the storage layer. Raw
 * `FROM knowledge` SQL belongs to `brain/` (tests/knowledge-read-bounds.test.js), so every store
 * reads its rows through here; the caller owns status filtering and row shaping.
 */
function ruleRowsOfType(db, type, limit = LIST_LIMIT) {
  return db.prepare(
    'SELECT * FROM knowledge WHERE extraction_method = ? AND json_valid(metadata_json)'
    + " AND json_extract(metadata_json,'$.agent_memory.scope_verified') = 1"
    + " AND json_extract(metadata_json,'$.agent_memory.type') = ?"
    + ' ORDER BY rowid DESC LIMIT ?',
  ).all(EXTRACTION_METHOD, type, limit);
}

// ── status transitions ───────────────────────────────────────────────────────────────────
// The `brain` is injected: the process that executes the op supplies its OWN binding (the owner
// worker passes its own), so nothing here reaches for a second connection.
function _supersedeInto({ brain, ids, successorId }) {
  const list = (Array.isArray(ids) ? ids : [])
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter(Boolean);
  const successor = typeof successorId === 'string' ? successorId.trim() : '';
  if (!list.length || !successor) return { ok: false, reason: 'invalid_id' };
  const successorRow = brain.getKnowledge(successor);
  if (!successorRow || successorRow.extraction_method !== EXTRACTION_METHOD) {
    return { ok: false, reason: 'not_a_writing_rule' };
  }
  const successorAm = _agentMemoryOf(successorRow);
  if (!successorAm || !TYPES.includes(successorAm.type)) return { ok: false, reason: 'not_a_writing_rule' };
  const successorOrigin = successorAm.origin;
  for (const id of list) {
    const row = brain.getKnowledge(id);
    if (!row || row.extraction_method !== EXTRACTION_METHOD) return { ok: false, reason: 'not_found' };
    const am = _agentMemoryOf(row);
    // The two rule types never merge into each other: a routing rule cannot absorb a writing rule.
    if (!am || am.type !== successorAm.type) return { ok: false, reason: 'not_a_writing_rule' };
    if (row.status === 'retracted') return { ok: false, reason: 'not_active' };
    // A stated rule is the owner's own words: only a stated successor may absorb it.
    if (am.origin === 'stated' && successorOrigin !== 'stated') {
      return { ok: false, reason: 'stated_rule_immutable' };
    }
  }
  const db = brain.getDb();
  const run = db.transaction(() => {
    for (const id of list) brain.supersedeKnowledge(id, successor);
  });
  run.immediate();
  return { ok: true, superseded: list, superseded_by: successor };
}

function _setShown({ brain, id, shown }) {
  const rowId = typeof id === 'string' ? id.trim() : '';
  if (!rowId) return { ok: false, reason: 'invalid_id' };
  if (typeof shown !== 'boolean') return { ok: false, reason: 'invalid_shown' };
  const row = brain.getKnowledge(rowId);
  if (!row || row.extraction_method !== EXTRACTION_METHOD) return { ok: false, reason: 'not_found' };
  const am = _agentMemoryOf(row);
  if (!am || !TYPES.includes(am.type)) return { ok: false, reason: 'not_a_writing_rule' };
  if (am.origin !== 'summarized') return { ok: false, reason: 'stated_rule_immutable' };
  if (row.status === 'retracted') return { ok: false, reason: 'not_active' };
  const next = shown ? 'active' : 'disputed';
  if (row.status === next) return { ok: true, id: rowId, status: next, changed: false };
  brain.updateKnowledgeStatus(rowId, next);
  return { ok: true, id: rowId, status: next, changed: true };
}

// A caller whose brain is not open read-write routes the transitions through the owner op
// (`writingRuleSupersedeInto` / `writingRuleSetShown`, workers/brain-owner-custom-calls.js); one that
// holds its brain uses the facade above (`createWritingNotes({ brain, commit })`).

// The owner-op payload wrappers (registered in workers/brain-owner-custom-calls.js). They take the
// owner worker's OWN brain binding.
function ownerSupersedeInto(brain, payload = {}) {
  return _supersedeInto({ brain, ids: payload.ids, successorId: payload.successor_id });
}

function ownerSetShown(brain, payload = {}) {
  return _setShown({ brain, id: payload.id, shown: payload.shown });
}

module.exports = {
  WRITING_TYPE,
  // The `routing` rule type and the vocabulary it is validated against.
  TYPES,
  ROUTING_TYPE,
  ROUTING_ORIGINS,
  ROUTING_VERDICTS,
  ROUTING_PREFERENCES,
  // The calibrated CELL-rule vocabulary + its key builder.
  CELL_STATES,
  LEAD_ROLES,
  // The MEASURED-rule vocabulary (`RULE_STATES`, re-exported) and its key builder.
  MEASURED_STATES,
  ROUTING_LEAD_TOKEN,
  ROUTING_NEEDS,
  ROUTING_ROLES,
  ROUTING_LANE_CLASSES,
  ROUTING_RULES_JOB,
  ROUTING_PROOF_SCOPE,
  ROUTING_SCOPE_GLOBAL,
  routingRulesEnabled,
  rulesTypeEnabled,
  routingProof,
  validateRoutingNote,
  // The storage module's write-DOOR branch (its `_validateNote`),
  // which lives here so the door stays a call site beside the type's other rules.
  routingDoorNote,
  routingJobKey,
  routingKey,
  routingCapabilityKey,
  routingStatedKey,
  routingCellKey,
  routingRoleToken,
  routingMeasuredKey,
  SURFACES,
  SURFACE_ALL,
  ORIGINS,
  WRITING_RULES_JOB,
  GLOBAL_SCOPE,
  WRITING_PROOF_SCOPE,
  statedProof,
  MIN_SUPPORT,
  MIN_DECIDED_PAIRS,
  MIN_CORPUS_ROWS,
  EXTRACTION_METHOD,
  numeralsIn,
  validateSummarizedBasis,
  validateWritingNote,
  sameStatedRule,
  // Extracted from brain/agent-memory.js (its 1500-line cap): the pure stored-note readers.
  isBasisProved,
  canonicalJson,
  storedFidelityRecord,
  // The ONE `avoid` validator and the body-containment filter.
  normalizeAvoid,
  filterAvoidAgainstBody,
  MAX_AVOID_PHRASES,
  MAX_AVOID_CHARS,
  writingRulesEnabled,
  sha12,
  normaliseStatement,
  statedKey,
  measureKey,
  wordingKey,
  derivedKey,
  createWritingNotes,
  ruleRowsOfType,
  ownerSupersedeInto,
  ownerSetShown,
  // Routing row readers (the tool's list path and the daily job's maintenance pass).
  isRoutingRow: _isRoutingRow,
  routingView: _routingView,
};
