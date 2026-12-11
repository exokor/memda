'use strict';

// The `claim`
// agent-memory note type and the claim-DOMAIN registry.
//
// WHAT A CLAIM IS. A note in the EXISTING `knowledge` store with `type: 'claim'`, holding a general
// statement of guidance and its proof. Four origins, and the origin decides what the proof IS:
//
//   * `stated`   — the owner's own words. Proof is the EXISTING write-fidelity door (the caller ran
//                  it); `basis` is null. The only field the loop may ever write on it is `standing`.
//   * `measured` — a number read out of the corpus. Proof is the `basis` measure block, checked here.
//   * `probed`   — a check that asks the thing itself. Proof is the `basis` probe block, checked here.
//   * `induced`  — a statement a model proposed from episodes, held up by counted support and freshly
//                  counted post-promotion episodes. Proof is the `basis` support block, checked here.
//
// A DOMAIN (writing, model fit, …) is registered in CODE and supplies the facet vocabulary, the
// thresholds and the proof steps. It is the only place those live: this module never imports a domain
// definition, and it never opens a database of its own — it reads rows through whatever
// `brain`/`commit` seam its caller hands it, exactly like brain/agent-memory-writing.js does.
//
// The registry lives HERE (in brain/) rather than in memory/claim-domains.js so the write door can
// validate against it without a brain → memory import; memory/claim-domains.js re-exports it and
// is where built-in domains are defined.
//
// Nothing here is a job, a tool or a delivery change: this module is the contract only.

const {
  numeralsIn, sha12, normaliseStatement,
} = require('./agent-memory-writing');
// The EXISTING word-for-word proof a stated note is checked by — the same module
// brain/agent-memory-writing.js requires it from, never a second copy of the check.
const { validateWriteFidelity } = require('./agent-memory-write-fidelity');

const CLAIM_TYPE = 'claim';
const CLAIM_ORIGINS = Object.freeze(['stated', 'measured', 'probed', 'induced']);
// Authority by origin, 1 highest. Owner words outrank anything a machine concluded.
const CLAIM_AUTHORITY = Object.freeze({ stated: 1, measured: 2, probed: 2, induced: 3 });
// An OWNER claim is quarantined only on significant facts — 10 decided episodes (the same
// bar a learned writing rule must clear, agent-memory-writing.js:47) with the Wilson 95% lower bound of
// against/(for+against) above one half.
const QUARANTINE_MIN_DECIDED = 10;
// The monitoring rule — at least two against and more against than for.
const DEMOTE_MIN_AGAINST = 2;
// The only writer a measured|probed|induced claim may come from. It is carried on the write
// context (`context.writer`) and is never an MCP argument.
const CLAIM_LOOP_WRITER = 'claim-loop';
// The store's own row statuses (brain.js#VALID_KNOWLEDGE_STATUSES). No new status is introduced:
// a candidate lives in kv, not here.
const CLAIM_STATUSES = Object.freeze(['active', 'superseded', 'disputed', 'retracted']);
// The per-domain floors a claim's population must clear. minSupport/minDecided are the writing
// module's own MIN_SUPPORT / MIN_DECIDED_PAIRS; minSessions 2 is the monitoring base rule; minEpisodes 3
// is a starting value chosen by hand, not a measured one.
const DEFAULT_FLOORS = Object.freeze({
  minEpisodes: 3, minSessions: 2, minSupport: 0.6, minDecided: 10,
});
// The z for a two-sided 95% interval.
const Z_95 = 1.96;
// A claim note's scope is ALWAYS global/owner, exactly like a writing rule's: a claim is guidance for
// the owner, not for one session or one repository.
const GLOBAL_SCOPE = Object.freeze({ kind: 'global', id: 'owner' });
// The stored extraction method of a canonical note (brain/agent-memory.js#EXTRACTION_METHOD).
const EXTRACTION_METHOD = 'agent-memory';
const AGENT_MEMORY_KEY = 'agent_memory';
// The bounded read window for the list helper (a domain never holds more claims than this in practice).
const LIST_LIMIT = 500;
// The patch fields `update` accepts: `standing` is the loop's own field, the rest are the
// claim's content.
const PATCH_FIELDS = Object.freeze(['basis', 'summary', 'payload', 'standing']);
// The two fields a STATED claim may take — both are the row's own metadata, written straight
// onto it (no content revision, no evidence): `standing` from the loop's challenger write, and
// `confirmed_at` from the owner's own `confirm`.
const STATED_PATCH_FIELDS = Object.freeze(['standing', 'confirmed_at']);

// ── the stated claim's proof ────────────────────────────────────────────────────────────────────
// A claim's REACH is its DOMAIN plus the facet values in `applies_when`, declared by the caller —
// not a phrase inside the owner's own sentence. The shared write-fidelity contract grants a `global`
// scope only when the assertion literally contains an owner generalization ("across all sessions", …),
// which a plain claim does not carry, so a stated claim is proved under this FIXED proof scope instead
// of its stored scope — exactly as a stated writing rule is (agent-memory-writing.js#WRITING_PROOF_SCOPE).
//
// The stored ROW scope stays global/owner; the proof scope exists only so the fingerprint
// written at the door and the one recomputed later are the same value. `kind: 'session'` is the
// narrowest scope the shared reach guard admits with no phrase requirement.
const CLAIM_PROOF_SCOPE = Object.freeze({ kind: 'session', id: 'owner-claim' });

/**
 * The one stated-claim proof: the EXISTING word-for-word check, run under `CLAIM_PROOF_SCOPE`.
 *
 * @param {object} note the claim note (its `body`/`summary` is the owner's own sentence)
 * @param {object[]} sources the resolved, bound evidence the owner quote came from
 * @returns {object} the shared fidelity result (`{ok:true, value}` or `{ok:false, reason}`)
 */
function claimStatedProof(note, sources) {
  return validateWriteFidelity({ note, scope: CLAIM_PROOF_SCOPE, sources });
}

// ── small local helpers ─────────────────────────────────────────────────────────────────────────
function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function _s(value) {
  return typeof value === 'string' ? value : '';
}

// One numeral compared by VALUE, never by spelling ("12.0" and "12" are the same number), the
// same rule the writing module's basis check uses.
function _numeralKey(token) {
  const n = Number(token);
  return Number.isFinite(n) ? String(n) : String(token);
}

// A counted field: a non-negative safe integer, or null when the value is not one.
function _count(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// Recursively key-sorted JSON, so object key order never decides a comparison.
function _canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(_canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${_canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

// ── The domain registry ─────────────────────────────────────────────────────────────────────
// One definition per domain name, registered at import time by memory/claim-domains.js. The entry is
// FROZEN: a domain's vocabulary and floors are fixed for the life of the process that registered it.
const _domains = new Map();

/**
 * Register (or replace) one claim domain.
 *
 * Throws on a definition that cannot serve as a contract: a missing `name`, an empty `facets` array, or
 * a missing `facetValue` / `checkpoint` / `reprove` / `render`.
 *
 * The evidence WINDOW is the domain's contract, not the loop's: `reprove` must count only evidence
 * dated after `claim.confirmed_at` when that stamp is set (the owner's own confirm restarts the window,
 * so an old tally cannot re-quarantine a claim the owner just confirmed); the loop merely anchors the
 * `since` it writes on that stamp.
 *
 * @param {object} def
 * @param {string} def.name
 * @param {string[]} def.facets declared order — the order a claim key spells facet values in
 * @param {(facet:string, value:string) => boolean} def.facetValue closed-vocabulary check per facet
 * @param {{minEpisodes:number, minSessions:number, minSupport:number, minDecided:number}} [def.floors]
 * @returns {object} the frozen registered entry
 */
function registerClaimDomain(def) {
  if (!_isPlainObject(def)) throw new Error('registerClaimDomain: a domain definition object is required');
  const name = typeof def.name === 'string' ? def.name.trim() : '';
  if (!name) throw new Error('registerClaimDomain: `name` is required');
  if (!Array.isArray(def.facets) || def.facets.length === 0) {
    throw new Error(`registerClaimDomain(${name}): a non-empty \`facets\` array is required`);
  }
  const facets = def.facets.map((facet) => (typeof facet === 'string' ? facet.trim() : ''));
  if (facets.some((facet) => !facet)) {
    throw new Error(`registerClaimDomain(${name}): every facet must be a non-empty string`);
  }
  for (const fn of ['facetValue', 'checkpoint', 'reprove', 'render']) {
    if (typeof def[fn] !== 'function') {
      throw new Error(`registerClaimDomain(${name}): \`${fn}\` must be a function`);
    }
  }
  const floors = { ...DEFAULT_FLOORS };
  if (def.floors !== undefined && def.floors !== null) {
    if (!_isPlainObject(def.floors)) throw new Error(`registerClaimDomain(${name}): \`floors\` must be an object`);
    for (const key of Object.keys(DEFAULT_FLOORS)) {
      if (def.floors[key] === undefined) continue;
      const value = Number(def.floors[key]);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error(`registerClaimDomain(${name}): floor \`${key}\` must be a non-negative number`);
      }
      floors[key] = value;
    }
  }
  const entry = Object.freeze({
    name,
    noteType: typeof def.noteType === 'string' && def.noteType ? def.noteType : CLAIM_TYPE,
    facets: Object.freeze(facets),
    floors: Object.freeze(floors),
    facetValue: def.facetValue,
    checkpoint: def.checkpoint,
    reprove: def.reprove,
    render: def.render,
    // The loop's optional steps. A domain without payloads omits `conflicts` and names the owner
    // claim a proposal restates or contradicts instead (`restates` / `contradicts`).
    propose: typeof def.propose === 'function' ? def.propose : null,
    situationOf: typeof def.situationOf === 'function' ? def.situationOf : null,
    examples: typeof def.examples === 'function' ? def.examples : null,
    conflicts: typeof def.conflicts === 'function' ? def.conflicts : null,
    subjectVersion: typeof def.subjectVersion === 'function' ? def.subjectVersion : null,
  });
  _domains.set(name, entry);
  return entry;
}

/** The registered domain named `name`, or null. */
function getClaimDomain(name) {
  const key = typeof name === 'string' ? name.trim() : '';
  if (!key) return null;
  return _domains.get(key) || null;
}

/** Every registered domain definition, in registration order. */
function listClaimDomains() {
  return [..._domains.values()];
}

/** Test-only: empty the registry (a test file registers its own fixture domains). */
function _resetClaimDomainsForTest() {
  _domains.clear();
}

// ── Episode identifiers ─────────────────────────────────────────────────────────────────────
// The identifier kinds a MODEL-proposed statement must not carry: a statement that names a commit, a
// file and line, a session, a date or a job describes ONE episode, so it is not guidance (the
// great majority of notes carry one, which is exactly why the check never applies to the owner's own words).
const _COMMIT_TOKEN = /\b[0-9a-f]{7,40}\b/g;
const _FILE_LINE_TOKEN = /[\w./-]+\.[a-z]{1,5}:\d+/;
const _SESSION_TOKEN = /\b[0-9a-f]{8}-[0-9a-f]{4}-/;
const _DATE_TOKEN = /\b20\d\d-\d\d-\d\d\b/;
const _JOB_TOKEN = /\b01[a-z0-9]{14}\b/;

// A commit sha is a 7-40 character hex run carrying BOTH a letter and a digit: "1234567" is a number
// and "deadbeef" is a word, and neither is a commit.
function _hasCommitToken(text) {
  const matches = text.match(_COMMIT_TOKEN);
  if (!matches) return false;
  return matches.some((token) => /[a-f]/.test(token) && /\d/.test(token));
}

/**
 * The identifier kinds found in `text`, in the order (`commit`, `file_line`, `session_id`,
 * `date`, `job_id`). Used (1) to refuse a model-proposed statement, (2) as the report metric — the identifier kinds found in a statement.
 * @returns {string[]}
 */
function episodeMarkers(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const found = [];
  if (_hasCommitToken(text)) found.push('commit');
  if (_FILE_LINE_TOKEN.test(text)) found.push('file_line');
  if (_SESSION_TOKEN.test(text)) found.push('session_id');
  if (_DATE_TOKEN.test(text)) found.push('date');
  if (_JOB_TOKEN.test(text)) found.push('job_id');
  return found;
}

// ── Wilson bounds ───────────────────────────────────────────────────────────────────────────
// The 95% score interval for `k` successes out of `n` trials. `n === 0` is not "unknown": it is an
// empty population, which the interval brackets as [0, 1].
function _wilson(k, n) {
  const total = Number(n);
  if (!Number.isFinite(total) || total <= 0) return { lower: 0, upper: 1 };
  const raw = Number(k);
  const successes = Math.min(Math.max(Number.isFinite(raw) ? raw : 0, 0), total);
  const p = successes / total;
  const z2 = Z_95 * Z_95;
  const denom = 1 + z2 / total;
  const centre = (p + z2 / (2 * total)) / denom;
  const half = (Z_95 / denom) * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  return { lower: Math.max(0, centre - half), upper: Math.min(1, centre + half) };
}

/** The 95% Wilson lower bound of `k` successes out of `n` (0 for an empty population). */
function wilsonLower(k, n) {
  return _wilson(k, n).lower;
}

/** The 95% Wilson upper bound of `k` successes out of `n` (1 for an empty population). */
function wilsonUpper(k, n) {
  return _wilson(k, n).upper;
}

// ── Keys ────────────────────────────────────────────────────────────────────────────────────
/**
 * The code-built key of a claim:
 * `${domain}/${facet values in domain.facets order, '-' for an absent facet}/${origin}/${slot}`.
 *
 * The facet VALUES come from `appliesWhen`; the ORDER comes from the registered domain, so two callers
 * that spell the same situation with their object keys in a different order get the same key.
 * @returns {string}
 */
function claimKey({ domain, appliesWhen, origin, slot } = {}) {
  const name = typeof domain === 'string' ? domain.trim() : '';
  const def = name ? _domains.get(name) : null;
  const applied = _isPlainObject(appliesWhen) ? appliesWhen : {};
  const facets = def ? def.facets : Object.keys(applied).sort();
  const values = facets.map((facet) => {
    const raw = applied[facet];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : '-';
  });
  return `${name}/${values.length ? values.join('/') : '-'}/${origin}/${slot}`;
}

/**
 * The slot of a claim's key: `stated` → sha12(body) · `measured` → the measure name(s) ·
 * `probed` → the probe id · `induced` → sha12(normaliseStatement(summary)).
 * @returns {string}
 */
function claimSlot({ origin, body, summary, basis } = {}) {
  if (origin === 'stated') return sha12(body === undefined || body === null ? '' : body);
  if (origin === 'measured') {
    const measures = _isPlainObject(basis) && Array.isArray(basis.measures) ? basis.measures : [];
    const names = measures
      .map((measure) => (_isPlainObject(measure) && typeof measure.name === 'string' ? measure.name.trim() : ''))
      .filter(Boolean)
      .sort();
    return names.join('+');
  }
  if (origin === 'probed') {
    return _isPlainObject(basis) && typeof basis.probe === 'string' ? basis.probe.trim() : '';
  }
  if (origin === 'induced') return sha12(normaliseStatement(summary));
  return '';
}

// ── The write-door contract ─────────────────────────────────────────────────────────────────
// `applies_when` keys must be a subset of the domain's declared facets, and every value must pass the
// domain's own closed-vocabulary check.
function _validateAppliesWhen(def, raw) {
  const values = {};
  if (raw === undefined || raw === null) return { ok: true, values };
  if (!_isPlainObject(raw)) return { ok: false };
  for (const [facet, value] of Object.entries(raw)) {
    if (!def.facets.includes(facet)) return { ok: false };
    if (typeof value !== 'string' || !value.trim()) return { ok: false };
    const trimmed = value.trim();
    let accepted = false;
    try {
      accepted = def.facetValue(facet, trimmed) === true;
    } catch {
      return { ok: false }; // expected: a domain vocabulary check that throws is a refusal, never a crash
    }
    if (!accepted) return { ok: false };
    values[facet] = trimmed;
  }
  return { ok: true, values };
}

function _validateMeasureClaim(note, basis, floors) {
  const population = basis.population;
  if (!_isPlainObject(population)) return { ok: false, reason: 'invalid_basis' };
  const episodes = _count(population.episodes);
  const sessions = _count(population.sessions);
  if (episodes === null || sessions === null) return { ok: false, reason: 'invalid_basis' };
  const measures = Array.isArray(basis.measures) ? basis.measures : [];
  if (!measures.length) return { ok: false, reason: 'invalid_basis' };
  const allowed = new Set([_numeralKey(episodes), _numeralKey(sessions)]);
  for (const measure of measures) {
    if (!_isPlainObject(measure) || typeof measure.name !== 'string' || !measure.name.trim()) {
      return { ok: false, reason: 'invalid_basis' };
    }
    const value = Number(measure.value);
    const n = _count(measure.n);
    if (!Number.isFinite(value) || n === null) return { ok: false, reason: 'invalid_basis' };
    allowed.add(_numeralKey(String(value)));
    allowed.add(_numeralKey(n));
    // A measure's NAME is part of the basis, so a numeral inside it is backed by that basis (the same
    // rule the writing module's `_validateMeasureBasis` applies).
    for (const token of numeralsIn(measure.name)) allowed.add(_numeralKey(token));
  }
  if (episodes < floors.minEpisodes || sessions < floors.minSessions) {
    return { ok: false, reason: 'population_below_floor' };
  }
  for (const token of numeralsIn(note.summary)) {
    if (!allowed.has(_numeralKey(token))) return { ok: false, reason: 'number_not_in_basis' };
  }
  return { ok: true, value: { ...basis } };
}

function _validateProbeClaim(note, basis) {
  const probe = typeof basis.probe === 'string' ? basis.probe.trim() : '';
  if (!probe) return { ok: false, reason: 'invalid_basis' };
  if (!_isPlainObject(basis.observed)) return { ok: false, reason: 'invalid_basis' };
  const allowed = new Set();
  for (const token of numeralsIn(JSON.stringify(basis.observed))) allowed.add(_numeralKey(token));
  for (const token of numeralsIn(probe)) allowed.add(_numeralKey(token));
  if (typeof basis.subject_version === 'string') {
    for (const token of numeralsIn(basis.subject_version)) allowed.add(_numeralKey(token));
  }
  for (const token of numeralsIn(note.summary)) {
    if (!allowed.has(_numeralKey(token))) return { ok: false, reason: 'number_not_in_basis' };
  }
  return { ok: true, value: { ...basis } };
}

function _validateInducedClaim(note, basis, floors) {
  const support = basis.support;
  if (!_isPlainObject(support)) return { ok: false, reason: 'invalid_basis' };
  const forCount = _count(support.for);
  const againstCount = _count(support.against);
  const episodes = _count(support.episodes);
  const sessions = _count(support.sessions);
  if (forCount === null || againstCount === null || episodes === null || sessions === null) {
    return { ok: false, reason: 'invalid_basis' };
  }
  const post = basis.post;
  if (!_isPlainObject(post) || _count(post.for) === null || _count(post.against) === null) {
    return { ok: false, reason: 'invalid_basis' };
  }
  if (episodes < floors.minEpisodes || sessions < floors.minSessions) {
    return { ok: false, reason: 'population_below_floor' };
  }
  const decided = forCount + againstCount;
  if (decided < floors.minDecided) return { ok: false, reason: 'support_below_floor' };
  if (decided > 0 && forCount / decided < floors.minSupport) return { ok: false, reason: 'support_below_floor' };
  return { ok: true, value: { ...basis } };
}

// The proof of a claim, by origin. A `stated` claim has none — the caller's write-fidelity door
// proved the owner's own words.
function _validateBasis(note, def) {
  const basis = note.basis;
  if (note.origin === 'stated') {
    if (basis === undefined || basis === null) return { ok: true, value: null };
    return { ok: false, reason: 'invalid_basis' };
  }
  if (!_isPlainObject(basis)) return { ok: false, reason: 'invalid_basis' };
  if (note.origin === 'measured') {
    if (basis.kind !== 'measure') return { ok: false, reason: 'invalid_basis' };
    return _validateMeasureClaim(note, basis, def.floors);
  }
  if (note.origin === 'probed') {
    if (basis.kind !== 'probe') return { ok: false, reason: 'invalid_basis' };
    return _validateProbeClaim(note, basis);
  }
  if (basis.kind !== 'support') return { ok: false, reason: 'invalid_basis' };
  return _validateInducedClaim(note, basis, def.floors);
}

// A key the owner removed (kv `claim-loop:removed:<domain>`) is never written again. The
// caller supplies that list — the loop reads it from kv; nothing here reads kv itself.
function _isRemoved(context, key) {
  const removed = context ? context.removed : null;
  if (!Array.isArray(removed) || typeof key !== 'string' || !key) return false;
  return removed.some((entry) => (typeof entry === 'string'
    ? entry === key
    : _isPlainObject(entry) && entry.key === key));
}

/**
 * Validate ONE `claim` note at the write door and in the loop's proposal gate.
 *
 * A `stated` claim is the owner's own words and goes through the existing owner write-fidelity door
 * (the caller runs it); a `measured`, `probed` or `induced` claim is accepted only from the loop
 * (`context.writer === 'claim-loop'`) and only when its own `basis` holds its own numbers.
 *
 * @param {object} note the caller's note ({ domain, applies_when, origin, payload, basis, summary, … })
 * @param {{writer?:string, activeStated?:object[], removed?:Array<string|{key:string}>}} context the
 *   TRUSTED write context; `activeStated` is the active `stated` claims of the note's domain, supplied
 *   by the caller (the loop, or the store's own door)
 * @returns {{ok:true, scope:object, domain:string, applies_when:object, origin:string, payload:object|null,
 *   basis:object|null, standing:object|null, confirmed_at:string|null}|{ok:false, reason:string}}
 *   reason is one of the fixed codes: `invalid_note`, `unknown_domain`, `invalid_applies_when`,
 *   `invalid_origin`, `invalid_basis`, `number_not_in_basis`, `population_below_floor`,
 *   `support_below_floor`, `episode_identifier_in_statement`, `writer_not_permitted`,
 *   `conflicts_with_stated`, `supersedes_not_conflicting`, `supersedes_requires_stated`, `owner_removed`,
 *   `stated_rule_immutable`.
 */
function validateClaimNote(note, context) {
  // `claimWriteContext` refuses the write itself when a `supersedes` id names no such
  // claim, and carries the reason on the context it hands back (it is the one place that can see the
  // domain's id-carrying active-stated rows).
  if (_isPlainObject(context) && typeof context.claim_refusal === 'string' && context.claim_refusal) {
    return { ok: false, reason: context.claim_refusal };
  }
  if (!_isPlainObject(note)) return { ok: false, reason: 'invalid_note' };
  const def = getClaimDomain(note.domain);
  if (!def) return { ok: false, reason: 'unknown_domain' };
  if (typeof note.origin !== 'string' || !CLAIM_ORIGINS.includes(note.origin)) {
    return { ok: false, reason: 'invalid_origin' };
  }
  const applies = _validateAppliesWhen(def, note.applies_when);
  if (!applies.ok) return { ok: false, reason: 'invalid_applies_when' };
  const writer = context && typeof context.writer === 'string' ? context.writer : null;
  // The pin the writing module applies to a summarized rule (agent-memory-writing.js:287-292).
  if (note.origin !== 'stated' && writer !== CLAIM_LOOP_WRITER) {
    return { ok: false, reason: 'writer_not_permitted' };
  }
  // A stated claim is the owner's own words; the loop may write ONLY its `standing`, which
  // travels the facade's own patch path and never this door. A stated claim arriving from the loop here
  // is a content write by the wrong writer.
  if (note.origin === 'stated' && writer === CLAIM_LOOP_WRITER) {
    return { ok: false, reason: 'stated_rule_immutable' };
  }
  if (_isRemoved(context, note.key)) return { ok: false, reason: 'owner_removed' };
  // Only a MODEL-proposed statement is refused for naming an episode.
  if (note.origin === 'induced') {
    const texts = [note.summary, ...Object.values(applies.values)];
    if (texts.some((text) => episodeMarkers(text).length > 0)) {
      return { ok: false, reason: 'episode_identifier_in_statement' };
    }
  }
  const basis = _validateBasis(note, def);
  if (!basis.ok) return basis;
  // A claim the domain's own `conflicts` pairs with an ACTIVE stated claim of the same
  // domain is refused — the owner's instruction always wins. `conflicts` decides on payload; a
  // domain without payloads names the owner claim it restates instead (`restates`/`contradicts`).
  if (typeof def.conflicts === 'function') {
    const stated = Array.isArray(context && context.activeStated) ? context.activeStated : [];
    for (const other of stated) {
      if (!_isPlainObject(other)) continue;
      if (other.key !== undefined && other.key === note.key) continue;
      let clashes = true;
      try {
        clashes = def.conflicts(note, other) === true;
      } catch {
        clashes = true; // expected: a throwing conflict predicate keeps the owner's claim in force
      }
      if (clashes) return { ok: false, reason: 'conflicts_with_stated' };
    }
  }
  return {
    ok: true,
    scope: { ...GLOBAL_SCOPE },
    domain: def.name,
    applies_when: applies.values,
    origin: note.origin,
    // The structured content the summary is rendered from; the domain owns its shape, so only the
    // object-ness is checked here.
    payload: _isPlainObject(note.payload) ? note.payload : null,
    basis: basis.value,
    // `standing` is written only by the loop; `confirmed_at` only by the owner's confirm action.
    standing: _isPlainObject(note.standing) ? note.standing : null,
    confirmed_at: typeof note.confirmed_at === 'string' && note.confirmed_at ? note.confirmed_at : null,
  };
}

// ── the write door's own pieces ──────────────────────────────────────────────────────────────────
// Everything the store's door (brain/agent-memory.js) needs to know about a claim lives HERE, so the
// door keeps only thin call sites: the type is validated by `validateClaimDoorNote`, the claim rules
// are the ones above, and the identity used by the door's replay check and its insert path is the
// field list below.

// The SEVEN overlay fields that are a claim's identity and its stored shape — the domain, the
// situation it applies to, its origin, the payload its summary is rendered from, its basis, its
// standing and the confirmation stamp. `validateClaimNote` normalises every one of them to a
// non-undefined value on the way in, so a reader may compare or copy them without a default.
const CLAIM_OVERLAY_FIELDS = Object.freeze([
  'domain', 'applies_when', 'origin', 'payload', 'basis', 'standing', 'confirmed_at',
]);

// A claim whose proof is its own `basis` — every origin but `stated` — is proved by the
// basis check above (already run in the door), not by a word-for-word quotation of a source, so its
// evidence/fidelity/equivalence steps do not apply either. A `stated` claim is the owner's own words
// and keeps those steps exactly as any other note does.
function isLearnedClaim(note) {
  return !!note && note.type === CLAIM_TYPE && note.origin !== 'stated';
}

// The read window for the active-stated fallback below, matching the door's own history window: one
// domain never holds more live stated claims than this in practice.
const CLAIM_HISTORY_LIMIT = 25;

// The ACTIVE `stated` claims of one domain — what a domain's `conflicts` predicate is decided against
// (A claim that contradicts an instruction the owner gave is never written). Read-only, bounded,
// and a malformed stored row is simply not a claim — never a throw on a write.
function _activeStatedClaims(db, domain) {
  const name = _s(domain);
  if (!name.trim()) return [];
  const rows = db.prepare(
    'SELECT id, metadata_json FROM knowledge WHERE extraction_method = ? AND status = ?'
    + ' AND json_valid(metadata_json)'
    + " AND json_extract(metadata_json,'$.agent_memory.scope_verified') = 1"
    + " AND json_extract(metadata_json,'$.agent_memory.type') = ?"
    + " AND json_extract(metadata_json,'$.agent_memory.origin') = 'stated'"
    + " AND json_extract(metadata_json,'$.agent_memory.domain') = ?"
    + ' ORDER BY rowid DESC LIMIT ?',
  ).all(EXTRACTION_METHOD, 'active', CLAIM_TYPE, name.trim(), CLAIM_HISTORY_LIMIT);
  const claims = [];
  for (const row of rows) {
    const meta = _rowMetadata(row);
    const am = meta && meta[AGENT_MEMORY_KEY];
    // The ROW id rides beside the stored claim, because `supersedes` names rows by id and
    // the door has to find the row a caller's id claims to replace. It is the same `id` field the
    // loop's own active-stated list carries (`_rowView`), so a domain's `conflicts` sees one shape.
    if (_isPlainObject(am)) claims.push({ ...am, id: row.id });
  }
  return claims;
}

// Does this domain pair the new claim with an active stated claim? The domain's own
// `conflicts` predicate decides when it has one; a domain without payloads pairs by the SAME
// restatement rule the loop applies (`claim-loop.js#_restatedStated` / `claim-state-tool.js#pairs`):
// the same situation and the same normalised statement. A throwing predicate counts as a pairing, so
// an id the domain cannot decide about keeps the owner's claim in force.
function _pairsWithStated(note, other, def) {
  if (def && typeof def.conflicts === 'function') {
    try {
      return def.conflicts(note, other) === true;
    } catch {
      return true; // expected: a throwing conflict predicate keeps the owner's claim in force
    }
  }
  return _canonicalJson(other && other.applies_when) === _canonicalJson(note && note.applies_when)
    && normaliseStatement(other && other.summary) === normaliseStatement(note && note.summary);
}

// The ONE reading of a basis's support counts — `{for, against}` off `basis.support`, else
// `{for: 0, against: 0}` (a measured or probed basis has no for/against pair at all). The loop compares
// a stored removal against this (`claim-loop.js#_ownerRemoved`) and the owner's tool records the removal
// with it, so the two sides can never disagree about whether the evidence a key was removed at moved.
function claimSupport(basis) {
  const support = _isPlainObject(basis) && _isPlainObject(basis.support) ? basis.support : null;
  if (support) return { for: _count(support.for), against: _count(support.against) };
  return { for: 0, against: 0 };
}

/**
 * The trusted context a claim write is validated against. A caller-supplied `context.activeStated` is
 * honoured as-is; otherwise the store looks the domain's own active stated claims up, so a learned
 * claim that contradicts the owner is refused at the door rather than only by the loop. Every other
 * note type is passed through untouched.
 *
 * `context.supersedes` (a bounded id list the store's own door validated — see
 * brain/agent-memory.js#_validateContext) takes those rows OUT of the conflict set, and ONLY those:
 * an id that does not name an active stated claim of this domain that this domain's own pairing rule
 * pairs with the new note refuses the write (`supersedes_not_conflicting`), and every other
 * conflicting stated claim still refuses exactly as before. The list is a hint about THIS write, never
 * a caller-supplied `activeStated` the check would take on trust. A non-`stated` write may
 * never carry it — `supersedes` on a `measured`/`probed`/`induced` note refuses the write
 * (`supersedes_requires_stated`) instead of excusing that write from the conflict rule.
 *
 * @param {object} note the caller's note (only a `claim` is touched)
 * @param {object} context the caller's trusted context
 * @param {object} db the store's read handle (`getDb()`)
 * @returns {object} the context a claim write is validated against
 */
function claimWriteContext(note, context, db) {
  if (!note || note.type !== CLAIM_TYPE) return context;
  if (!_isPlainObject(context)) return context;
  const active = Array.isArray(context.activeStated) ? context.activeStated : _activeStatedClaims(db, note.domain);
  const supersedes = Array.isArray(context.supersedes) ? context.supersedes : [];
  if (!supersedes.length) return { ...context, activeStated: active };
  // Only the owner's own `stated` write may take rows out of the conflict set. A `measured`,
  // `probed` or `induced` write that names a conflicting stated id would otherwise reach the door with
  // the owner's rule already removed from `activeStated`, which is exactly the `conflicts_with_stated`
  // refusal the door exists to make.
  if (note.origin !== 'stated') {
    return { ...context, activeStated: active, claim_refusal: 'supersedes_requires_stated' };
  }
  const def = getClaimDomain(note.domain);
  const replaced = new Set();
  for (const id of supersedes) {
    const other = active.find((claim) => _isPlainObject(claim) && claim.id === id);
    if (!other || !_pairsWithStated(note, other, def)) {
      return { ...context, activeStated: active, claim_refusal: 'supersedes_not_conflicting' };
    }
    replaced.add(id);
  }
  return { ...context, activeStated: active.filter((claim) => !(_isPlainObject(claim) && replaced.has(claim.id))) };
}

/**
 * The door's `claim` branch: the note's ALREADY-VALIDATED generic fields (`key`/`summary`/`body`/
 * `why`/`how_to_apply`, checked by the door itself) plus the raw caller note for the claim-specific
 * ones, validated against the domain registry and the trusted context.
 *
 * A claim's scope is ALWAYS global/owner by construction (the caller's grant does not apply to it), and
 * its proof is its `basis` — never a word-for-word quotation — so the caller's evidence list is the
 * caller's own concern; this decides the shape, the domain vocabulary, the writer pin and the conflict
 * rule, exactly as `validateClaimNote` documents.
 *
 * @param {{key:string, summary:string, body:string, why:string|null, how_to_apply:string|null, note:object}} fields
 * @param {object} context the trusted write context (see `claimWriteContext`)
 * @returns {{ok:true, note:object}|{ok:false, reason:string}}
 */
function validateClaimDoorNote({ key, summary, body, why = null, how_to_apply = null, note } = {}, context) {
  const raw = _isPlainObject(note) ? note : {};
  const claim = validateClaimNote({
    key,
    summary,
    body,
    why,
    how_to_apply,
    domain: raw.domain,
    applies_when: raw.applies_when,
    origin: raw.origin,
    payload: raw.payload,
    basis: raw.basis,
    standing: raw.standing,
    confirmed_at: raw.confirmed_at,
  }, context);
  if (!claim.ok) return { ok: false, reason: claim.reason };
  return {
    ok: true,
    note: {
      key,
      type: CLAIM_TYPE,
      summary,
      body,
      why,
      how_to_apply,
      scope: claim.scope,
      domain: claim.domain,
      applies_when: claim.applies_when,
      origin: claim.origin,
      payload: claim.payload,
      basis: claim.basis,
      standing: claim.standing,
      confirmed_at: claim.confirmed_at,
    },
  };
}

// ── stored-row readers ───────────────────────────────────────────────────────────────────────────
// Minimal, local readers (the same shape brain/agent-memory.js enforces on the way in) so this module
// never imports the storage module back and never creates a require cycle.
function _rowMetadata(row) {
  if (!row || typeof row.metadata_json !== 'string') return null;
  let meta = null;
  try {
    meta = JSON.parse(row.metadata_json);
  } catch {
    return null; // expected: a malformed stored row is not a note
  }
  if (!_isPlainObject(meta) || !_isPlainObject(meta[AGENT_MEMORY_KEY])) return null;
  return meta;
}

function _agentMemoryOf(row) {
  const meta = _rowMetadata(row);
  if (!meta) return null;
  const am = meta[AGENT_MEMORY_KEY];
  if (am.scope_verified !== true) return null;
  return am;
}

function _revisionOf(am) {
  const n = Number(am && am.revision);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
}

function _rowView(row) {
  const am = _agentMemoryOf(row);
  if (!am) return null;
  return {
    id: row.id,
    key: _s(am.key),
    revision: _revisionOf(am),
    status: row.status,
    domain: _s(am.domain) || null,
    origin: _s(am.origin) || null,
    applies_when: _isPlainObject(am.applies_when) ? am.applies_when : {},
    payload: _isPlainObject(am.payload) ? am.payload : null,
    basis: _isPlainObject(am.basis) ? am.basis : null,
    standing: _isPlainObject(am.standing) ? am.standing : null,
    confirmed_at: typeof am.confirmed_at === 'string' ? am.confirmed_at : null,
    summary: _s(am.summary),
    updated_at: row.valid_from ?? null,
  };
}

// ── the facade ───────────────────────────────────────────────────────────────────────────────────
/**
 * The write/list facade the loop and the owner tool call. It mirrors
 * `createWritingNotes` in construction, write mechanism and return shapes.
 *
 * `commit` is REQUIRED for every content write: it is the caller's own write seam (the tool passes
 * `(options) => brainWrite('commitAgentMemory', options)`, the loop passes its own in-process
 * `commitAgentMemory`), so a read-only-brained process routes its writes to the owner exactly as its
 * caller already does. `brain` is REQUIRED for the reads and status transitions.
 *
 * @returns {{
 *   listClaimNotes: (opts?:object) => {ok:boolean, notes:object[]},
 *   add: (note:object, opts?:object) => Promise<object>,
 *   update: (id:string, patch:object, opts?:object) => Promise<object>,
 *   setStatus: (id:string, status:string) => object,
 *   supersedeInto: (ids:string[], successorId:string) => object,
 *   writeContext: (writer:string) => object,
 *   now: () => string,
 * }}
 */
function createClaimNotes({ commit = null, brain = null, now = null } = {}) {
  const _now = typeof now === 'function' ? now : () => new Date().toISOString();
  const _brain = () => {
    if (!brain) throw new Error('createClaimNotes: a `brain` binding is required to read or transition a claim');
    return brain;
  };

  function _requireCommit() {
    if (typeof commit !== 'function') {
      throw new Error('createClaimNotes: a `commit` write seam is required to write a claim');
    }
    return commit;
  }

  // The trusted context a loop write carries. `allow_global` is true because a claim IS a global/owner
  // row by construction; `writer` is what validateClaimNote checks for a learned claim. Neither value
  // is ever taken from a model argument.
  function writeContext(writer = CLAIM_LOOP_WRITER) {
    return {
      session_id: CLAIM_LOOP_WRITER,
      writer,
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

  // The stored row read back as the caller's note, so a patch can be validated as the note it produces.
  function _noteFromRow(am) {
    return {
      key: _s(am.key),
      type: CLAIM_TYPE,
      summary: _s(am.summary),
      body: _s(am.body),
      why: am.why === undefined ? null : am.why,
      how_to_apply: am.how_to_apply === undefined ? null : am.how_to_apply,
      scope: _isPlainObject(am.scope) ? { ...am.scope } : { ...GLOBAL_SCOPE },
      domain: _s(am.domain),
      applies_when: _isPlainObject(am.applies_when) ? { ...am.applies_when } : null,
      origin: _s(am.origin),
      payload: am.payload === undefined ? null : am.payload,
      basis: am.basis === undefined ? null : am.basis,
      standing: am.standing === undefined ? null : am.standing,
      confirmed_at: am.confirmed_at === undefined ? null : am.confirmed_at,
    };
  }

  // The ONLY write a stated claim takes that is not a content revision — the
  // loop's `standing` and the owner's own `confirmed_at` stamp. Both are non-replicated metadata, so
  // they ride `metadata_json` directly on the row this facade already read through its own binding:
  // never `_correct`, never `_bindEvidence`, never a new revision — which is exactly why a `confirm`
  // works from ANY session and cannot be refused for a stale caller's evidence. The owner's own words
  // (summary, body, applies_when, payload, key) are never rewritten.
  function _writeStanding(row, am, patch = {}) {
    const supplied = Object.keys(patch).filter((field) => patch[field] !== undefined);
    if (patch.standing !== undefined && !(patch.standing === null || _isPlainObject(patch.standing))) {
      return { ok: false, reason: 'invalid_standing' };
    }
    if (patch.confirmed_at !== undefined && patch.confirmed_at !== null
      && !(typeof patch.confirmed_at === 'string' && patch.confirmed_at)) {
      return { ok: false, reason: 'invalid_patch' };
    }
    const before = {
      standing: am.standing === undefined ? null : am.standing,
      confirmed_at: am.confirmed_at === undefined ? null : am.confirmed_at,
    };
    const after = {
      standing: patch.standing === undefined
        ? before.standing : (_isPlainObject(patch.standing) ? { ...patch.standing } : null),
      confirmed_at: patch.confirmed_at === undefined
        ? before.confirmed_at : (patch.confirmed_at === null ? null : patch.confirmed_at),
    };
    if (supplied.every((field) => _canonicalJson(before[field]) === _canonicalJson(after[field]))) {
      return { ok: true, id: row.id, status: row.status, changed: false };
    }
    const meta = _rowMetadata(row);
    if (!meta) return { ok: false, reason: 'not_a_claim' };
    for (const field of supplied) meta[AGENT_MEMORY_KEY][field] = after[field];
    _brain().getDb()
      .prepare('UPDATE knowledge SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify(meta), row.id);
    return { ok: true, id: row.id, status: row.status, changed: true, ...after };
  }

  /**
   * Write (or replay) one claim. The key is built here (`claimKey`/`claimSlot`) when the caller
   * did not supply one, and the scope is always global/owner.
   */
  async function add(note = {}, { writer = CLAIM_LOOP_WRITER } = {}) {
    if (!_isPlainObject(note)) return { ok: false, reason: 'invalid_note' };
    const summary = note.summary;
    const shaped = {
      ...note,
      type: CLAIM_TYPE,
      scope: { ...GLOBAL_SCOPE },
      // A claim has no owner paragraph of its own: the readable text IS the summary (the store still
      // requires a non-empty bounded body).
      body: typeof note.body === 'string' && note.body ? note.body : summary,
    };
    if (typeof shaped.key !== 'string' || !shaped.key.trim()) {
      shaped.key = claimKey({
        domain: shaped.domain,
        appliesWhen: shaped.applies_when,
        origin: shaped.origin,
        slot: claimSlot({
          origin: shaped.origin, body: shaped.body, summary: shaped.summary, basis: shaped.basis,
        }),
      });
    }
    return _reused(await _requireCommit()({
      action: 'remember', note: shaped, evidence: [], context: writeContext(writer),
    }));
  }

  /**
   * Apply a patch to one claim. `patch` may hold `basis`, `summary`, `payload`
   * and `standing`. On a row whose origin is `stated` ONLY its own metadata may move — `standing` and
   * `confirmed_at`, both written straight onto the row (see `_writeStanding`); anything else is refused
   * with `stated_rule_immutable`.
   */
  async function update(id, patch = {}, { writer = CLAIM_LOOP_WRITER } = {}) {
    const current = _row(id);
    if (!current) return { ok: false, reason: 'not_found' };
    const am = _agentMemoryOf(current);
    if (!am || am.type !== CLAIM_TYPE) return { ok: false, reason: 'not_a_claim' };
    if (current.status === 'retracted') return { ok: false, reason: 'not_active' };
    if (!_isPlainObject(patch)) return { ok: false, reason: 'invalid_patch' };
    const fields = Object.keys(patch).filter((field) => patch[field] !== undefined);
    if (!fields.length) return { ok: false, reason: 'invalid_patch' };
    // On a stated claim ONLY its own metadata may move — `standing` (the loop's
    // challenger state) and `confirmed_at` (the owner's own confirmation stamp), both written straight
    // onto the row. A patch that changes the summary, the body, the situation, the payload or the key
    // (any other field at all) is still refused here, before the patch is read as a patch vocabulary.
    if (am.origin === 'stated') {
      if (!fields.every((field) => STATED_PATCH_FIELDS.includes(field))) {
        return { ok: false, reason: 'stated_rule_immutable' };
      }
      return _writeStanding(current, am, patch);
    }
    const standingOnly = fields.length === 1 && fields[0] === 'standing';
    for (const field of fields) {
      if (!PATCH_FIELDS.includes(field)) return { ok: false, reason: 'invalid_patch' };
    }
    if (standingOnly) return _writeStanding(current, am, { standing: patch.standing });
    const next = _noteFromRow(am);
    if (patch.summary !== undefined) next.summary = patch.summary;
    if (patch.payload !== undefined) next.payload = patch.payload;
    if (patch.basis !== undefined) next.basis = patch.basis;
    if (patch.standing !== undefined) next.standing = patch.standing;
    const validated = validateClaimNote(next, { writer, activeStated: [] });
    if (!validated.ok) return { ok: false, reason: validated.reason };
    return _requireCommit()({
      action: 'correct',
      id: current.id,
      expected_revision: _revisionOf(am),
      note: next,
      evidence: [],
      context: writeContext(writer),
    });
  }

  /** The stored claims, newest first. `statuses` defaults to the two kept statuses. */
  function listClaimNotes({ domain = null, statuses = null } = {}) {
    const wanted = Array.isArray(statuses) && statuses.length ? new Set(statuses) : new Set(['active', 'disputed']);
    const db = _brain().getDb();
    const rows = db.prepare(
      'SELECT * FROM knowledge WHERE extraction_method = ? AND json_valid(metadata_json)'
      + " AND json_extract(metadata_json,'$.agent_memory.scope_verified') = 1"
      + " AND json_extract(metadata_json,'$.agent_memory.type') = ?"
      + ' ORDER BY rowid DESC LIMIT ?',
    ).all(EXTRACTION_METHOD, CLAIM_TYPE, LIST_LIMIT);
    const notes = [];
    for (const row of rows) {
      if (!wanted.has(row.status)) continue;
      const view = _rowView(row);
      if (!view) continue;
      if (typeof domain === 'string' && domain && view.domain !== domain) continue;
      notes.push(view);
    }
    return { ok: true, notes };
  }

  /** Move one claim to a store status (`active` <-> `disputed`, and the two terminal ones). */
  function setStatus(id, status) {
    const rowId = typeof id === 'string' ? id.trim() : '';
    if (!rowId) return { ok: false, reason: 'invalid_id' };
    if (!CLAIM_STATUSES.includes(status)) return { ok: false, reason: 'invalid_status' };
    const row = _brain().getKnowledge(rowId);
    if (!row || row.extraction_method !== EXTRACTION_METHOD) return { ok: false, reason: 'not_found' };
    const am = _agentMemoryOf(row);
    if (!am || am.type !== CLAIM_TYPE) return { ok: false, reason: 'not_a_claim' };
    if (row.status === 'retracted') return { ok: false, reason: 'not_active' };
    if (row.status === status) return { ok: true, id: rowId, status, changed: false };
    _brain().updateKnowledgeStatus(rowId, status);
    return { ok: true, id: rowId, status, changed: true };
  }

  /** Mark every id in `ids` superseded by `successorId`, in ONE transaction. */
  function supersedeInto(ids, successorId) {
    return _supersedeInto({ brain: _brain(), ids, successorId });
  }

  return {
    listClaimNotes,
    add,
    update,
    setStatus,
    supersedeInto,
    writeContext,
    now: _now,
  };
}

// ── status transitions ────────────────────────────────────────────────────────────────────
// The `brain` is injected: the process that executes the op supplies its OWN binding, so nothing here
// reaches for a second connection.
function _supersedeInto({ brain, ids, successorId }) {
  const list = (Array.isArray(ids) ? ids : [])
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter(Boolean);
  const successor = typeof successorId === 'string' ? successorId.trim() : '';
  if (!list.length || !successor) return { ok: false, reason: 'invalid_id' };
  const successorRow = brain.getKnowledge(successor);
  if (!successorRow || successorRow.extraction_method !== EXTRACTION_METHOD) {
    return { ok: false, reason: 'not_a_claim' };
  }
  const successorAm = _agentMemoryOf(successorRow);
  if (!successorAm || successorAm.type !== CLAIM_TYPE) return { ok: false, reason: 'not_a_claim' };
  const successorOrigin = successorAm.origin;
  for (const id of list) {
    const row = brain.getKnowledge(id);
    if (!row || row.extraction_method !== EXTRACTION_METHOD) return { ok: false, reason: 'not_found' };
    const am = _agentMemoryOf(row);
    if (!am || am.type !== CLAIM_TYPE) return { ok: false, reason: 'not_a_claim' };
    if (row.status === 'retracted') return { ok: false, reason: 'not_active' };
    // A stated claim is the owner's own words: only a stated successor may absorb it.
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

module.exports = {
  CLAIM_TYPE,
  CLAIM_ORIGINS,
  CLAIM_AUTHORITY,
  CLAIM_STATUSES,
  QUARANTINE_MIN_DECIDED,
  DEMOTE_MIN_AGAINST,
  CLAIM_LOOP_WRITER,
  DEFAULT_FLOORS,
  GLOBAL_SCOPE,
  PATCH_FIELDS,
  CLAIM_PROOF_SCOPE,
  claimStatedProof,
  claimSupport,
  CLAIM_OVERLAY_FIELDS,
  isLearnedClaim,
  claimWriteContext,
  validateClaimDoorNote,
  registerClaimDomain,
  getClaimDomain,
  listClaimDomains,
  _resetClaimDomainsForTest,
  claimKey,
  claimSlot,
  validateClaimNote,
  episodeMarkers,
  wilsonLower,
  wilsonUpper,
  createClaimNotes,
};
