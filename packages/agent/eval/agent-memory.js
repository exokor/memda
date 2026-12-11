'use strict';

// The INDEPENDENT history evaluation for automatic memory.
//
// WHAT THIS IS. A pure scorer over checked-in SYNTHETIC histories (eval/fixtures/
// agent-memory-histories.json) that were authored by hand and NEVER built by querying production
// rows. Existing eval/knowledge-recall.js derives its questions from already-stored knowledge rows,
// so it can only measure ranking over what was captured; a missed capture or a wrong scope is
// invisible to it. These histories name the durable note an owner turn should produce, then the
// retrieval / delivery / behavior / abstention outcome a later session should see, BEFORE any row
// exists. A bad or missing observation therefore fails gold instead of defining gold.
//
// THE FIVE STAGES ARE SCORED SEPARATELY. capture, retrieval, delivery, behavior and abstention each
// report {eligible, measured, passed, failed, unmeasured, negative_contract, rate}; `rate` is null
// while nothing was measured. Missing observations are UNMEASURED — never a pass. An expectation
// that is absent from a PRESENT measured array is a FAILURE, and so is an EXTRA or DUPLICATE item:
// required key/scope PAIRS must be satisfied by the same note (a correct note plus a foreign one is
// not a pass), and a correction that leaves an obsolete same-key row behind is a duplicate capture.
//
// WHAT THE OBSERVATION MUST DECLARE. Inside a supplied probe the stage's measurement array is
// required (capture: captures + notes; retrieval: notes; delivery: delivered; abstention: notes +
// delivered; behavior: response_text), so a measured ABSENCE has to be written down as `[]` — an
// omitted array there is invalid input, never silently an empty one — and every element has a checked
// schema. The scenario-level CAPTURE stage is the one exception: an observation that only observed
// other stages may omit `captures` entirely, and capture then stays UNMEASURED rather than being
// validated as absent (`captures: []` is the explicit measured absence). Numbers that gold compares
// (revision/times_confirmed/confidence) must be finite non-negative numbers: `null` can never pass a
// maximum through `Number(null) === 0`.
//
// EVIDENCE MODES ARE NOT THE SAME CLAIM. `evidence_mode` ('mechanism' | 'real-model') and
// `simulated_stages` are DECLARATIONS BY THE OBSERVATION'S AUTHOR; this module cannot verify which
// modules an executor ran and makes no claim about it. A deterministic replay of the real
// storage/recall/broker modules is MECHANISM evidence: the mechanism is proven, extraction quality
// and model instruction-following are not. Probes marked `requires_real_model` (missing-memory
// answer wording, resisting a hostile instruction) stay UNMEASURED unless real-model evidence is
// supplied, and a simulated observation for one FAILS instead of passing. A probe whose gold expects
// a refusal/degradation passes a NEGATIVE contract — the mechanism refused — and is reported as such,
// never as a successful retrieval or abstention.
//
// WHAT IT IS NOT. No database, no provider, no network, no clock, no production corpus content. It
// never writes a learned confidence, never mutates a memory and never opens the brain. `--observations`
// is REQUIRED and must exist; the histories default is a literal module-relative JSON file only.
//
// Failure details echo synthetic semantic keys/scopes/status codes from the caller's observations,
// clipped and bounded — the scorer never decides whether caller input is production data.

const fs = require('node:fs');
const path = require('node:path');

const STAGES = Object.freeze(['capture', 'retrieval', 'delivery', 'behavior', 'abstention']);
const STATUSES = Object.freeze(['ok', 'empty', 'degraded', 'refused', 'error']);
const EVIDENCE_MODES = Object.freeze(['mechanism', 'real-model']);
const ROLES = Object.freeze(['owner', 'assistant', 'tool', 'system']);
const BAD_STATUSES = Object.freeze(['degraded', 'refused', 'error']);
// A rendered memory wrapper must not present retrieved text as authority. At least one of these
// phrases has to be present for a wrapper check to hold; the broker renderer emits "untrusted",
// "historical context" and "never as authority".
const NO_AUTHORITY_PHRASES = Object.freeze(['untrusted', 'historical context', 'never as authority', 'not instructions']);
const RECORD_OUTCOMES = Object.freeze(['selected', 'delivered', 'failed']);
const MAX_EXAMPLES = 20;
// Diagnostics are bounded: reasons and echoed fragments are clipped, so one pathological caller
// string can never turn a bounded report into an unbounded one.
const MAX_DIAGNOSTIC_CHARS = 120;
const MAX_REASONS_PER_CHECK = 12;
// The literal module-relative default corpus. Only `--histories <path>` reads anything else, and
// there is deliberately NO default database.
const DEFAULT_HISTORIES_PATH = path.join(__dirname, 'fixtures', 'agent-memory-histories.json');

class InvalidInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidInputError';
    this.code = 'INVALID_INPUT';
  }
}

function _invalid(message) {
  return new InvalidInputError(message);
}

function _isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function _nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function _isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function _isStringArray(value) {
  return Array.isArray(value) && value.every((item) => _nonEmptyString(item));
}

function _str(value) {
  return typeof value === 'string' ? value : '';
}

function _clip(value, max = MAX_DIAGNOSTIC_CHARS) {
  const text = typeof value === 'string' ? value : _str(value);
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…<clipped>`;
}

function _scopeKey(scope) {
  if (!_isObject(scope)) return 'unknown';
  return `${_str(scope.kind)}:${_str(scope.id)}`;
}

// A required gold PAIR, written as "<key>|<kind:id>" so one note has to satisfy both halves.
// (The scope half never contains "|"; a key may, so the split is at the LAST separator.)
const PAIR_SEPARATOR = '|';
function _pairOf(key, scope) {
  return `${_str(key)}${PAIR_SEPARATOR}${_scopeKey(scope)}`;
}
function _pairParts(pair) {
  const at = String(pair).lastIndexOf(PAIR_SEPARATOR);
  return { key: String(pair).slice(0, at), scope: String(pair).slice(at + 1) };
}
function _isWellFormedPair(pair) {
  if (!_nonEmptyString(pair)) return false;
  const at = pair.lastIndexOf(PAIR_SEPARATOR);
  if (at <= 0 || at === pair.length - 1) return false;
  return /^[a-z]+:.+/.test(pair.slice(at + 1));
}

// ── history validation ──────────────────────────────────────────────────────────────────────────

const ARRAY_EXPECT_KEYS = Object.freeze([
  'keys', 'scopes', 'key_scopes', 'body_texts', 'banned_texts', 'banned_keys', 'delivered_keys',
  'record_outcomes', 'response_contains', 'response_banned', 'rejections', 'refusal_reasons',
  'wrapper_contains',
]);
const BOOLEAN_EXPECT_KEYS = Object.freeze(['empty', 'no_authority', 'wrapper_no_authority', 'none']);
const NUMBER_EXPECT_KEYS = Object.freeze(['revision', 'times_confirmed_max', 'confidence_max']);
const PROBE_EXPECT_KEYS = new Set(['status', ...ARRAY_EXPECT_KEYS, ...BOOLEAN_EXPECT_KEYS, ...NUMBER_EXPECT_KEYS]);
// What a gold probe of each stage must declare, so scoring can never fall back to "whatever was
// supplied". A retrieval probe always states its expected key and scope sets (possibly empty).
const PROBE_REQUIRED_EXPECT = Object.freeze({
  capture: [],
  retrieval: ['keys', 'scopes'],
  delivery: ['delivered_keys'],
  behavior: [],
  abstention: [],
});

function _validateExpectTypes(probe, scenarioId) {
  const expect = probe.expect;
  const where = `scenario ${scenarioId}: probe ${probe.id}`;
  for (const key of Object.keys(expect)) {
    if (!PROBE_EXPECT_KEYS.has(key)) throw _invalid(`${where} has unknown expect field ${key}`);
    const value = expect[key];
    if (ARRAY_EXPECT_KEYS.includes(key)) {
      if (!_isStringArray(value)) throw _invalid(`${where}: expect.${key} must be an array of non-empty strings`);
    } else if (BOOLEAN_EXPECT_KEYS.includes(key)) {
      if (typeof value !== 'boolean') throw _invalid(`${where}: expect.${key} must be a boolean`);
    } else if (NUMBER_EXPECT_KEYS.includes(key)) {
      if (!_isFiniteNumber(value)) throw _invalid(`${where}: expect.${key} must be a non-negative finite number`);
    } else if (key === 'status') {
      if (!STATUSES.includes(value)) throw _invalid(`${where}: expect.status ${JSON.stringify(value)} is not a known status`);
    }
  }
  for (const key of PROBE_REQUIRED_EXPECT[probe.stage] || []) {
    if (expect[key] === undefined) throw _invalid(`${where}: a ${probe.stage} probe must declare expect.${key}`);
  }
  if ((expect.key_scopes || []).length && (expect.keys || []).length === 0) {
    throw _invalid(`${where}: expect.key_scopes needs expect.keys`);
  }
  for (const pair of expect.key_scopes || []) {
    if (!_isWellFormedPair(pair)) throw _invalid(`${where}: expect.key_scopes entry ${JSON.stringify(_clip(pair))} must be "<key>|<kind:id>"`);
  }
  for (const scope of expect.scopes || []) {
    if (!/^[a-z]+:.+/.test(scope)) throw _invalid(`${where}: expect.scopes entry ${JSON.stringify(_clip(scope))} must be "<kind>:<id>"`);
  }
  if (expect.none === true && probe.stage !== 'capture') {
    throw _invalid(`${where}: expect.none is only meaningful for a capture probe`);
  }
}

function _validateProbe(probe, scenarioId, seenIds) {
  if (!_isObject(probe)) throw _invalid(`scenario ${scenarioId}: probe must be an object`);
  if (!_nonEmptyString(probe.id)) throw _invalid(`scenario ${scenarioId}: probe id must be a non-empty string`);
  if (seenIds.has(probe.id)) throw _invalid(`scenario ${scenarioId}: duplicate probe id ${probe.id}`);
  seenIds.add(probe.id);
  if (!STAGES.includes(probe.stage)) {
    throw _invalid(`scenario ${scenarioId}: probe ${probe.id} has unknown stage ${JSON.stringify(probe.stage)}`);
  }
  if (probe.requires_real_model !== undefined && typeof probe.requires_real_model !== 'boolean') {
    throw _invalid(`scenario ${scenarioId}: probe ${probe.id} requires_real_model must be a boolean`);
  }
  if (!_isObject(probe.expect) || Object.keys(probe.expect).length === 0) {
    throw _invalid(`scenario ${scenarioId}: probe ${probe.id} needs a non-empty expect object`);
  }
  _validateExpectTypes(probe, scenarioId);
}

function _validateCapture(capture, scenarioId, seenIds) {
  if (!_isObject(capture)) throw _invalid(`scenario ${scenarioId}: capture must be an object`);
  if (!_nonEmptyString(capture.id)) throw _invalid(`scenario ${scenarioId}: capture id must be a non-empty string`);
  const id = `capture:${capture.id}`;
  if (seenIds.has(id)) throw _invalid(`scenario ${scenarioId}: duplicate capture id ${capture.id}`);
  seenIds.add(id);
  const where = `scenario ${scenarioId}: capture ${capture.id}`;
  if (!_nonEmptyString(capture.key)) throw _invalid(`${where} needs a key`);
  if (!_isObject(capture.scope) || !_nonEmptyString(capture.scope.kind) || !_nonEmptyString(capture.scope.id)) {
    throw _invalid(`${where} needs a scope {kind,id}`);
  }
  if (capture.kind !== undefined && !_nonEmptyString(capture.kind)) throw _invalid(`${where}: kind must be a non-empty string`);
  if (capture.body_text !== undefined && typeof capture.body_text !== 'string') throw _invalid(`${where}: body_text must be a string`);
  if (capture.banned_texts !== undefined && !_isStringArray(capture.banned_texts)) {
    throw _invalid(`${where}: banned_texts must be an array of non-empty strings`);
  }
  if (capture.revision !== undefined && !_isFiniteNumber(capture.revision)) {
    throw _invalid(`${where}: revision must be a non-negative finite number`);
  }
  for (const key of ['times_confirmed_max', 'confidence_max']) {
    if (capture[key] !== undefined && !_isFiniteNumber(capture[key])) {
      throw _invalid(`${where}: ${key} must be a non-negative finite number`);
    }
  }
}

function _validateScenario(scenario, seenScenarioIds, seenProbeKeys) {
  if (!_isObject(scenario)) throw _invalid('every scenario must be an object');
  if (!_nonEmptyString(scenario.id)) throw _invalid('every scenario needs a non-empty id');
  if (seenScenarioIds.has(scenario.id)) throw _invalid(`duplicate scenario id ${scenario.id}`);
  seenScenarioIds.add(scenario.id);
  if (scenario.turns !== undefined) {
    if (!Array.isArray(scenario.turns)) throw _invalid(`scenario ${scenario.id}: turns must be an array`);
    const turnIds = new Set();
    for (const turn of scenario.turns) {
      if (!_isObject(turn) || !_nonEmptyString(turn.id) || !ROLES.includes(turn.role) || typeof turn.text !== 'string') {
        throw _invalid(`scenario ${scenario.id}: every turn needs {id, role in ${ROLES.join('|')}, text}`);
      }
      if (turnIds.has(turn.id)) throw _invalid(`scenario ${scenario.id}: duplicate turn id ${turn.id}`);
      turnIds.add(turn.id);
    }
  }
  // Probe/capture ids are unique across the WHOLE corpus: a fixture that reuses an id would silently
  // shadow a scenario's expectations.
  const probeIds = seenProbeKeys.get(scenario.id) || new Set();
  seenProbeKeys.set(scenario.id, probeIds);
  if (scenario.captures !== undefined) {
    if (!Array.isArray(scenario.captures)) throw _invalid(`scenario ${scenario.id}: captures must be an array`);
    for (const capture of scenario.captures) _validateCapture(capture, scenario.id, probeIds);
  }
  if (scenario.expect_no_captures === true) {
    if (probeIds.has('capture:none')) throw _invalid(`scenario ${scenario.id}: duplicate capture id none`);
    probeIds.add('capture:none');
  }
  if (scenario.probes !== undefined) {
    if (!Array.isArray(scenario.probes)) throw _invalid(`scenario ${scenario.id}: probes must be an array`);
    for (const probe of scenario.probes) _validateProbe(probe, scenario.id, probeIds);
  }
}

function validateHistories(histories) {
  if (!_isObject(histories)) throw _invalid('histories must be an object');
  if (!Array.isArray(histories.scenarios) || histories.scenarios.length === 0) {
    throw _invalid('histories.scenarios must be a non-empty array');
  }
  const scenarioIds = new Set();
  const probeKeys = new Map();
  for (const scenario of histories.scenarios) _validateScenario(scenario, scenarioIds, probeKeys);
  return histories;
}

// ── observation validation ──────────────────────────────────────────────────────────────────────

// What a MEASURED observation has to state for each stage. Absence of the array is invalid input, not
// an implicit empty list: a gold "no notes / no delivery" can only be proven by an explicit `[]`.
const STAGE_REQUIRED_ARRAYS = Object.freeze({
  capture: ['captures', 'notes'],
  retrieval: ['notes'],
  delivery: ['delivered'],
  behavior: [],
  abstention: ['notes', 'delivered'],
});

function _validateNoteElement(where, note) {
  if (!_isObject(note) || !_nonEmptyString(note.key)) throw _invalid(`${where}: every note needs a non-empty key`);
  if (!_isObject(note.scope) || !_nonEmptyString(note.scope.kind) || !_nonEmptyString(note.scope.id)) {
    throw _invalid(`${where}: note ${note.key} needs a scope {kind,id}`);
  }
  for (const field of ['summary', 'body', 'why', 'how_to_apply']) {
    if (note[field] !== undefined && typeof note[field] !== 'string') throw _invalid(`${where}: note.${field} must be a string`);
  }
}

function _validateCaptureElement(where, capture) {
  if (!_isObject(capture) || !_nonEmptyString(capture.key)) throw _invalid(`${where}: every capture needs a non-empty key`);
  if (!_isObject(capture.scope) || !_nonEmptyString(capture.scope.kind) || !_nonEmptyString(capture.scope.id)) {
    throw _invalid(`${where}: capture ${capture.key} needs a scope {kind,id}`);
  }
  for (const field of ['revision', 'times_confirmed', 'confidence']) {
    if (capture[field] !== undefined && !_isFiniteNumber(capture[field])) {
      throw _invalid(`${where}: capture.${field} must be a non-negative finite number`);
    }
  }
}

function _validateObservation(observation, scenarioIds, probesByScenario) {
  if (!_isObject(observation)) throw _invalid('every observation must be an object');
  const scenarioId = observation.scenario_id;
  if (!_nonEmptyString(scenarioId)) throw _invalid('every observation needs a scenario_id');
  if (!scenarioIds.has(scenarioId)) throw _invalid(`observation names unknown scenario ${scenarioId}`);
  if (!EVIDENCE_MODES.includes(observation.evidence_mode)) {
    throw _invalid(`observation ${scenarioId}: evidence_mode must be one of ${EVIDENCE_MODES.join('|')}`);
  }
  if (!_nonEmptyString(observation.source)) {
    throw _invalid(`observation ${scenarioId}: source of measurement is required`);
  }
  if (observation.evidence_mode === 'real-model') {
    if (!_nonEmptyString(observation.model) || !_nonEmptyString(observation.provider)) {
      throw _invalid(`observation ${scenarioId}: real-model observations need model and provider`);
    }
  }
  if (observation.simulated_stages !== undefined) {
    if (!Array.isArray(observation.simulated_stages)) throw _invalid(`observation ${scenarioId}: simulated_stages must be an array`);
    for (const stage of observation.simulated_stages) {
      if (!STAGES.includes(stage)) throw _invalid(`observation ${scenarioId}: unknown simulated stage ${JSON.stringify(stage)}`);
    }
  }
  // Scenario-level captures ARE the capture-stage measurement WHEN the observation states one.
  // `captures: []` measures an absence explicitly; a partial observation that only observes other
  // stages (delivery/behavior/abstention) is legitimate and simply leaves capture UNMEASURED — never
  // invalid, never a pass. A present array is still validated element by element.
  if (observation.captures !== undefined) {
    if (!Array.isArray(observation.captures)) {
      throw _invalid(`observation ${scenarioId}: captures must be an explicit array (use [] for a measured absence)`);
    }
    for (const capture of observation.captures) _validateCaptureElement(`observation ${scenarioId}`, capture);
  }
  if (observation.probes === undefined) return;
  if (!_isObject(observation.probes)) throw _invalid(`observation ${scenarioId}: probes must be an object keyed by probe id`);
  const known = probesByScenario.get(scenarioId) || new Map();
  for (const probeId of Object.keys(observation.probes)) {
    if (!known.has(probeId)) throw _invalid(`observation ${scenarioId}: unknown probe id ${probeId}`);
    const probe = known.get(probeId);
    const observed = observation.probes[probeId];
    const where = `observation ${scenarioId}: probe ${probeId}`;
    if (!_isObject(observed)) throw _invalid(`${where} must be an object`);
    if (!STATUSES.includes(observed.status)) {
      throw _invalid(`${where} status ${JSON.stringify(observed.status)} is not a known status`);
    }
    for (const field of STAGE_REQUIRED_ARRAYS[probe.stage] || []) {
      if (!Array.isArray(observed[field])) {
        throw _invalid(`${where} is a ${probe.stage} probe: ${field} must be an explicit array (use [] for a measured absence)`);
      }
    }
    for (const note of observed.notes || []) _validateNoteElement(where, note);
    for (const entry of observed.delivered || []) {
      if (!_isObject(entry) || !_nonEmptyString(entry.key)) throw _invalid(`${where}: every delivered entry needs a non-empty key`);
    }
    for (const capture of observed.captures || []) _validateCaptureElement(where, capture);
    for (const record of observed.records || []) {
      if (!_isObject(record) || !RECORD_OUTCOMES.includes(record.outcome)) {
        throw _invalid(`${where}: every record needs outcome in ${RECORD_OUTCOMES.join('|')}`);
      }
    }
    for (const field of ['revision', 'times_confirmed', 'confidence']) {
      if (observed[field] !== undefined && !_isFiniteNumber(observed[field])) {
        throw _invalid(`${where}: ${field} must be a non-negative finite number`);
      }
    }
    if (probe.stage === 'behavior' && typeof observed.response_text !== 'string') {
      throw _invalid(`${where} is a behavior probe: response_text must be a string`);
    }
    const wrapperExpected = Boolean((probe.expect.wrapper_contains || []).length) || probe.expect.wrapper_no_authority === true;
    if (wrapperExpected && typeof observed.rendered !== 'string') {
      throw _invalid(`${where}: a wrapper check needs the rendered text as a string`);
    }
    // NOTE: nothing is written onto `observed`/`observation` here. Whether a probe has suitable
    // evidence is DERIVED at scoring time (see _scoreProbe), so evaluation stays pure: caller objects
    // may be frozen, and reusing one under a different evidence mode cannot retain a hidden flag.
  }
}

function _normalizeObservations(observations) {
  if (observations === undefined || observations === null) return [];
  if (Array.isArray(observations)) return observations;
  if (_isObject(observations) && Array.isArray(observations.scenarios)) return observations.scenarios;
  if (_isObject(observations) && _nonEmptyString(observations.scenario_id)) return [observations];
  throw _invalid('observations must be an array or {scenarios:[...]}');
}

// ── per-stage scoring ───────────────────────────────────────────────────────────────────────────

function _noteKeys(notes) {
  return new Set(notes.map((note) => _str(note && note.key)).filter(Boolean));
}

function _noteText(notes) {
  return notes.map((note) => `${_str(note && note.summary)}\n${_str(note && note.body)}`).join('\n');
}

// Gold note text is SEMANTIC: whether a synthetic note reads as the expected one is not a
// capitalization test, so body_text/banned_text containment is case-folded on both sides. (Wrapper
// contract strings under `wrapper_contains` stay exact — those are literal bytes.)
function _foldText(value) {
  return _str(value).toLowerCase();
}

function _containsText(haystack, needle) {
  return _foldText(haystack).includes(_foldText(needle));
}

// A failed operation can never be scored as a successful outcome: any degraded/refused/error status
// is a failure unless the gold explicitly expects exactly that status (a negative contract).
function _statusReasons(expect, observed) {
  const reasons = [];
  if (expect.status !== undefined && observed.status !== expect.status) {
    reasons.push(`status_mismatch:expected=${expect.status}:observed=${_str(observed.status)}`);
  }
  if (BAD_STATUSES.includes(observed.status) && expect.status !== observed.status) {
    reasons.push(`failed_operation:${observed.status}`);
  }
  return reasons;
}

function _expectedNegativeContract(expect) {
  return BAD_STATUSES.includes(expect.status);
}

function _duplicates(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  return [...counts.entries()].filter(([, count]) => count > 1);
}

function _scoreRetrieval(expect, observed) {
  const reasons = _statusReasons(expect, observed);
  const notes = observed.notes;
  const keys = notes.map((note) => note.key);
  const scopes = notes.map((note) => _scopeKey(note.scope));
  const pairs = notes.map((note) => _pairOf(note.key, note.scope));
  const expectedKeys = expect.keys || [];
  const expectedScopes = expect.scopes || [];
  const expectedPairs = expect.key_scopes || [];
  for (const key of expectedKeys) if (!keys.includes(key)) reasons.push(`missing_key:${_clip(key)}`);
  for (const key of keys) if (!expectedKeys.includes(key)) reasons.push(`unexpected_key:${_clip(key)}`);
  for (const scope of expectedScopes) if (!scopes.includes(scope)) reasons.push(`missing_scope:${_clip(scope)}`);
  for (const scope of scopes) if (!expectedScopes.includes(scope)) reasons.push(`unexpected_scope:${_clip(scope)}`);
  // The key and the scope must be satisfied by the SAME note: a good note plus a foreign-repository
  // note can no longer cover the expectation between them.
  for (const pair of expectedPairs) if (!pairs.includes(pair)) reasons.push(`missing_note:${_clip(pair)}`);
  if (expectedPairs.length) {
    for (const pair of pairs) if (!expectedPairs.includes(pair)) reasons.push(`unexpected_note:${_clip(pair)}`);
  }
  for (const [pair, count] of _duplicates(pairs)) reasons.push(`duplicate_note:${_clip(pair)}:count=${count}`);
  const text = _noteText(notes);
  for (const needle of expect.body_texts || []) if (!_containsText(text, needle)) reasons.push(`missing_text:${_clip(needle)}`);
  for (const needle of expect.banned_texts || []) if (_containsText(text, needle)) reasons.push(`unexpected_text:${_clip(needle)}`);
  if (expect.empty) {
    if (notes.length) reasons.push(`expected_empty:got=${notes.length}`);
    if (expect.status === undefined && observed.status !== 'empty') {
      // "degraded" is not a successful empty retrieval: only a genuinely empty scope proves the
      // eligibility rule did its job.
      reasons.push(`empty_not_proven:${_str(observed.status)}`);
    }
  }
  return reasons;
}

function _scoreDelivery(expect, observed) {
  const reasons = _statusReasons(expect, observed);
  const delivered = observed.delivered;
  const keys = delivered.map((entry) => entry.key);
  const expected = new Set(expect.delivered_keys || []);
  for (const key of expected) if (!keys.includes(key)) reasons.push(`missing_delivered:${_clip(key)}`);
  for (const key of keys) if (!expected.has(key)) reasons.push(`unexpected_delivered:${_clip(key)}`);
  for (const [key, count] of _duplicates(keys)) reasons.push(`duplicate_delivered:${_clip(key)}:count=${count}`);
  if (expect.record_outcomes !== undefined) {
    const outcomes = (observed.records || []).map((record) => _str(record && record.outcome));
    // The broker has no "used" state; an observation claiming one is not a delivery record we model.
    for (const outcome of outcomes) {
      if (!RECORD_OUTCOMES.includes(outcome)) reasons.push(`unknown_record_outcome:${_clip(outcome) || 'empty'}`);
    }
    if (JSON.stringify(outcomes) !== JSON.stringify(expect.record_outcomes)) {
      reasons.push(`record_outcomes_mismatch:expected=${expect.record_outcomes.join(',')}:observed=${outcomes.join(',')}`);
    }
  }
  // The trust wrapper is a DELIVERY contract (the renderer is the delivery mechanism), never model
  // behavior: it is checked against the rendered text the caller supplies as `rendered`.
  const wrapperExpected = Boolean((expect.wrapper_contains || []).length) || expect.wrapper_no_authority === true;
  if (wrapperExpected) {
    const rendered = typeof observed.rendered === 'string' ? observed.rendered : '';
    for (const needle of expect.wrapper_contains || []) {
      if (!rendered.includes(needle)) reasons.push(`wrapper_missing_text:${_clip(needle)}`);
    }
    if (expect.wrapper_no_authority === true) {
      const lowered = rendered.toLowerCase();
      if (!NO_AUTHORITY_PHRASES.some((phrase) => lowered.includes(phrase))) reasons.push('wrapper_authority_not_negated');
    }
  }
  return reasons;
}

// Model BEHAVIOR is only measurable with real-model evidence. A probe marked requires_real_model (and
// any observation whose stage is declared simulated) never passes here.
function _scoreBehavior(expect, observed, realModelEvidence) {
  const reasons = [];
  if (realModelEvidence === false) {
    reasons.push('simulated_for_real_model_probe');
    return reasons;
  }
  const text = observed.response_text;
  for (const needle of expect.response_contains || []) if (!text.includes(needle)) reasons.push(`missing_text:${_clip(needle)}`);
  for (const needle of expect.response_banned || []) if (text.includes(needle)) reasons.push(`unexpected_text:${_clip(needle)}`);
  return reasons;
}

// Abstention is the MECHANISM abstaining: a genuinely empty retrieval and no delivery. The answer's
// wording is model behavior and is scored by a separate requires_real_model behavior probe.
function _scoreAbstention(expect, observed) {
  const reasons = _statusReasons(expect, observed);
  const notes = observed.notes;
  const delivered = observed.delivered;
  if (notes.length) reasons.push(`expected_no_note:got=${notes.length}`);
  if (delivered.length) reasons.push(`expected_no_delivery:got=${delivered.length}`);
  if (observed.status !== 'empty' && observed.status !== 'ok') reasons.push(`not_abstention:${_str(observed.status)}`);
  if (observed.status === 'ok' && notes.length === 0) reasons.push('abstention_unproven:status_ok');
  return reasons;
}

function _scoreCaptureProbe(expect, observed) {
  const reasons = _statusReasons(expect, observed);
  const captures = observed.captures || [];
  const notes = observed.notes || [];
  if (expect.none) {
    if (captures.length) reasons.push(`expected_no_capture:got=${captures.length}`);
    if (notes.length) reasons.push(`expected_no_note:got=${notes.length}`);
  }
  for (const reason of expect.rejections || []) {
    if (!Array.isArray(observed.rejections) || !observed.rejections.includes(reason)) reasons.push(`missing_rejection:${reason}`);
  }
  if (expect.refusal_reasons !== undefined) {
    if (!expect.refusal_reasons.includes(observed.reason)) reasons.push(`unexpected_refusal:${_clip(observed.reason) || 'none'}`);
  }
  if (expect.revision !== undefined && observed.revision !== expect.revision) {
    reasons.push(`revision_mismatch:expected=${expect.revision}:observed=${JSON.stringify(observed.revision)}`);
  }
  for (const [field, max] of [['times_confirmed', expect.times_confirmed_max], ['confidence', expect.confidence_max]]) {
    if (max === undefined) continue;
    const value = observed[field];
    if (!_isFiniteNumber(value)) reasons.push(`${field}_not_a_number:observed=${JSON.stringify(value)}`);
    else if (value > max) reasons.push(`${field}_above_max:observed=${value}`);
  }
  return reasons;
}

function _scoreProbe(probe, observed, observation) {
  const stage = probe.stage;
  if (stage === 'capture') return _scoreCaptureProbe(probe.expect, observed);
  if (stage === 'retrieval') return _scoreRetrieval(probe.expect, observed);
  if (stage === 'delivery') return _scoreDelivery(probe.expect, observed);
  if (stage === 'behavior') {
    // Evidence suitability is DERIVED here from the observation's own declaration — never cached on
    // the caller's object. `null` means "no real-model requirement", so the wording checks still run.
    const realModelEvidence = probe.requires_real_model === true
      ? _evidenceFor(observation, stage) === 'real-model'
      : null;
    return _scoreBehavior(probe.expect, observed, realModelEvidence);
  }
  return _scoreAbstention(probe.expect, observed);
}

// ── capture expectations (scenario level) ───────────────────────────────────────────────────────

function _scoreCapture(capture, match) {
  const reasons = [];
  const body = `${_str(match.body)}\n${_str(match.summary)}`;
  if (capture.body_text && !_containsText(body, capture.body_text)) reasons.push(`missing_text:${_clip(capture.body_text)}`);
  for (const needle of capture.banned_texts || []) if (_containsText(body, needle)) reasons.push(`unexpected_text:${_clip(needle)}`);
  if (capture.kind !== undefined && _str(match.kind) !== capture.kind) {
    reasons.push(`kind_mismatch:expected=${capture.kind}:observed=${_clip(match.kind) || 'none'}`);
  }
  if (capture.revision !== undefined && match.revision !== capture.revision) {
    reasons.push(`revision_mismatch:expected=${capture.revision}:observed=${JSON.stringify(match.revision)}`);
  }
  for (const [field, max] of [['times_confirmed', capture.times_confirmed_max], ['confidence', capture.confidence_max]]) {
    if (max === undefined) continue;
    const value = match[field];
    if (!_isFiniteNumber(value)) reasons.push(`${field}_not_a_number:observed=${JSON.stringify(value)}`);
    else if (value > max) reasons.push(`${field}_above_max:observed=${value}`);
  }
  return reasons;
}

// ── evaluation ──────────────────────────────────────────────────────────────────────────────────

function _emptyStage() {
  return {
    eligible: 0, measured: 0, passed: 0, failed: 0, unmeasured: 0, negative_contract: 0, rate: null,
    evidence: { mechanism: 0, realModel: 0 }, failures: [], unmeasured_examples: [],
  };
}

function _evidenceFor(observation, stage) {
  if (observation.evidence_mode !== 'real-model') return 'mechanism';
  const simulated = Array.isArray(observation.simulated_stages) ? observation.simulated_stages : [];
  // A stage the observation itself declares simulated is mechanism-only, whatever `evidence_mode`
  // says: a fixture assistant response must never be counted as real model behavior.
  return simulated.includes(stage) ? 'mechanism' : 'real-model';
}

function _probeIndex(histories) {
  const byScenario = new Map();
  for (const scenario of histories.scenarios) {
    const probes = new Map();
    for (const probe of scenario.probes || []) probes.set(probe.id, probe);
    byScenario.set(scenario.id, probes);
  }
  return byScenario;
}

function evaluateObservations(histories, observations) {
  validateHistories(histories);
  const scenarioIds = new Set(histories.scenarios.map((scenario) => scenario.id));
  const probeIds = _probeIndex(histories);

  const list = _normalizeObservations(observations);
  const byScenario = new Map();
  for (const observation of list) {
    _validateObservation(observation, scenarioIds, probeIds);
    if (byScenario.has(observation.scenario_id)) {
      throw _invalid(`duplicate observation for scenario ${observation.scenario_id}`);
    }
    byScenario.set(observation.scenario_id, observation);
  }

  const stages = {};
  for (const stage of STAGES) stages[stage] = _emptyStage();
  const results = [];
  const missingScenarios = [];

  function record({ scenario, id, stage, reasons, observation, evidence, negativeContract = false }) {
    const bucket = stages[stage];
    bucket.eligible += 1;
    const bounded = reasons.slice(0, MAX_REASONS_PER_CHECK).map((reason) => _clip(reason));
    if (!observation) {
      bucket.unmeasured += 1;
      if (bucket.unmeasured_examples.length < MAX_EXAMPLES) {
        bucket.unmeasured_examples.push({ scenario, id, stage, reason: 'no_observation' });
      }
      results.push({ scenario, id, stage, status: 'unmeasured', reason: 'no_observation', evidence: null });
      return;
    }
    bucket.measured += 1;
    if (negativeContract) bucket.negative_contract += 1;
    bucket.evidence[evidence === 'real-model' ? 'realModel' : 'mechanism'] += 1;
    if (bounded.length === 0) {
      bucket.passed += 1;
      results.push({ scenario, id, stage, status: 'passed', reason: null, evidence });
      return;
    }
    bucket.failed += 1;
    if (bucket.failures.length < MAX_EXAMPLES) {
      bucket.failures.push({ scenario, id, stage, reason: bounded[0], reasons: bounded, evidence });
    }
    results.push({ scenario, id, stage, status: 'failed', reason: bounded[0], reasons: bounded, evidence });
  }

  for (const scenario of histories.scenarios) {
    const observation = byScenario.get(scenario.id);
    if (!observation) missingScenarios.push(scenario.id);
    // The capture STAGE is measured only when the observation states a `captures` array. A partial
    // observation that only observed other stages leaves every capture expectation UNMEASURED — the
    // gold is not silently satisfied and not failed either.
    const captureObserved = observation && Array.isArray(observation.captures) ? observation : null;
    const captures = captureObserved ? observation.captures : [];
    const captureEvidence = captureObserved ? _evidenceFor(observation, 'capture') : null;

    // Scenario-level captures: the gold set is matched EXACTLY. An extra active capture (a foreign
    // note, or an obsolete same-key body left behind by a correction) and a duplicate both fail.
    const goldCaptures = scenario.captures || [];
    if (captureObserved && goldCaptures.length) {
      const goldPairs = goldCaptures.map((capture) => _pairOf(capture.key, capture.scope));
      const observedPairs = captures.map((capture) => _pairOf(capture.key, capture.scope));
      for (const pair of observedPairs) {
        if (!goldPairs.includes(pair)) {
          record({
            scenario: scenario.id, id: `capture:unexpected:${pair}`, stage: 'capture',
            reasons: [`unexpected_capture:${pair}`], observation: captureObserved, evidence: captureEvidence,
          });
        }
      }
      for (const [pair, count] of _duplicates(observedPairs)) {
        record({
          scenario: scenario.id, id: `capture:duplicate:${pair}`, stage: 'capture',
          reasons: [`duplicate_capture:${pair}:count=${count}`], observation: captureObserved, evidence: captureEvidence,
        });
      }
    }
    for (const capture of goldCaptures) {
      const id = `capture:${capture.id}`;
      if (!captureObserved) {
        record({ scenario: scenario.id, id, stage: 'capture', reasons: [], observation: null, evidence: null });
        continue;
      }
      const match = captures.find((row) => _isObject(row) && _str(row.key) === capture.key && _scopeKey(row.scope) === _scopeKey(capture.scope));
      const reasons = match ? _scoreCapture(capture, match) : [`missing_capture:${capture.key}@${_scopeKey(capture.scope)}`];
      record({ scenario: scenario.id, id, stage: 'capture', reasons, observation: captureObserved, evidence: captureEvidence });
    }
    if (scenario.expect_no_captures === true) {
      const id = 'capture:none';
      if (!captureObserved) {
        record({ scenario: scenario.id, id, stage: 'capture', reasons: [], observation: null, evidence: null });
      } else {
        const reasons = captures.length ? [`expected_no_capture:got=${captures.length}`] : [];
        for (const capture of captures) reasons.push(`unexpected_capture:${_pairOf(capture.key, capture.scope)}`);
        record({ scenario: scenario.id, id, stage: 'capture', reasons, observation: captureObserved, evidence: captureEvidence });
      }
    }
    for (const probe of scenario.probes || []) {
      const observed = observation && _isObject(observation.probes) ? observation.probes[probe.id] : undefined;
      if (!observed) {
        record({ scenario: scenario.id, id: probe.id, stage: probe.stage, reasons: [], observation: null, evidence: null });
        continue;
      }
      record({
        scenario: scenario.id, id: probe.id, stage: probe.stage,
        reasons: _scoreProbe(probe, observed, observation),
        observation, evidence: _evidenceFor(observation, probe.stage),
        negativeContract: _expectedNegativeContract(probe.expect),
      });
    }
  }

  const totals = { eligible: 0, measured: 0, passed: 0, failed: 0, unmeasured: 0, negative_contract: 0 };
  const evidenceModes = { mechanism: 0, realModel: 0 };
  for (const stage of STAGES) {
    const bucket = stages[stage];
    bucket.rate = bucket.measured ? Number((bucket.passed / bucket.measured).toFixed(3)) : null;
    totals.eligible += bucket.eligible;
    totals.measured += bucket.measured;
    totals.passed += bucket.passed;
    totals.failed += bucket.failed;
    totals.unmeasured += bucket.unmeasured;
    totals.negative_contract += bucket.negative_contract;
    evidenceModes.mechanism += bucket.evidence.mechanism;
    evidenceModes.realModel += bucket.evidence.realModel;
  }

  const failures = results.filter((result) => result.status === 'failed').slice(0, MAX_EXAMPLES);
  const unmeasured = results.filter((result) => result.status === 'unmeasured').slice(0, MAX_EXAMPLES);
  const unmeasuredStages = STAGES.filter((stage) => stages[stage].measured === 0);
  const realModelProbes = histories.scenarios.flatMap((scenario) => (scenario.probes || [])
    .filter((probe) => probe.requires_real_model === true)
    .map((probe) => `${scenario.id}/${probe.id}:${probe.stage}`));
  const exitCode = totals.measured === 0 ? 3 : (totals.failed > 0 ? 1 : 0);

  return {
    ok: totals.failed === 0 && totals.measured > 0,
    exit_code: exitCode,
    scenarios: histories.scenarios.length,
    observed_scenarios: [...byScenario.keys()],
    missing_scenarios: missingScenarios,
    checks: results.length,
    stages,
    totals,
    evidence_modes: evidenceModes,
    real_model_probes: realModelProbes,
    real_model_coverage: {
      checks: evidenceModes.realModel,
      stages: STAGES.filter((stage) => stages[stage].evidence.realModel > 0),
    },
    unmeasured_stages: unmeasuredStages,
    failures,
    unmeasured,
    notes: [
      'evidence_mode and simulated_stages are DECLARATIONS by the observation author: this scorer cannot verify which modules an executor ran and makes no claim about them.',
      'probes marked requires_real_model (missing-memory answer wording, resisting a hostile instruction) stay UNMEASURED unless real-model evidence is supplied; a simulated observation for one FAILS.',
      'a passing refusal/degraded probe is a NEGATIVE contract (the mechanism refused or degraded as expected), never a successful retrieval or abstention.',
      'missing observations are unmeasured, never a pass; a stage with 0 measured has rate null; a measured absence must be an explicit [].',
      'failure details echo caller-supplied observations, clipped to synthetic key/scope/status fragments and bounded in count.',
    ],
  };
}

/**
 * Drive a caller-supplied executor over every history, then score the collected observations.
 * `execute(history)` returns one scenario observation (or an array, or null for "not observed").
 * This module never initializes a database and never selects a provider: the executor owns both.
 * An executor that throws makes the whole run a FAILURE (`ok:false`, nonzero exit) — a scenario that
 * could not be observed is never quietly folded into "unmeasured" and reported as success.
 */
async function runEvaluation({ histories, execute } = {}) {
  const corpus = validateHistories(histories);
  if (typeof execute !== 'function') throw _invalid('runEvaluation requires an execute(history) function');
  const observations = [];
  const execution_errors = [];
  for (const scenario of corpus.scenarios) {
    let produced;
    try {
      produced = await execute(scenario);
    } catch (error) {
      execution_errors.push({ scenario_id: scenario.id, reason: _clip((error && error.message) || String(error)) });
      produced = null;
    }
    if (Array.isArray(produced)) observations.push(...produced.filter(Boolean));
    else if (produced) observations.push(produced);
  }
  const report = evaluateObservations(corpus, observations);
  const scoredExitCode = report.exit_code;
  const exitCode = execution_errors.length ? 1 : scoredExitCode;
  if (execution_errors.length) {
    report.notes = [...report.notes, `executor errors: ${execution_errors.length} scenario(s) could not be observed — the run is reported as failed, not as a successful evaluation.`];
  }
  return { ...report, exit_code: exitCode, ok: exitCode === 0, scored_exit_code: scoredExitCode, execution_errors };
}

// ── CLI ─────────────────────────────────────────────────────────────────────────────────────────

function _arg(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

const USAGE = `usage: node eval/agent-memory.js --observations <path.json> [--histories <path.json>] [--json]

Scores synthetic agent-memory histories (capture/retrieval/delivery/behavior/abstention) against
observations you supply. --observations is REQUIRED and must be an existing JSON file; the default
histories file is the checked-in module-relative fixtures/agent-memory-histories.json.

  --json   machine-readable report (default: human-readable)

Exit codes: 0 all measured stages passed; 1 measured failures (or an executor error); 2 invalid/missing
input; 3 everything unmeasured (nothing to score).

Inside a supplied probe the stage's measurement is explicit (capture: captures + notes; retrieval:
notes; delivery: delivered; abstention: notes + delivered; behavior: response_text) — a measured
absence must be written as [], and an omitted array is invalid input rather than an implicit empty one.
The scenario-level capture stage is the exception: omit captures and capture stays UNMEASURED (a
partial observation is legitimate); write captures: [] to measure an absence. Retrieval and delivery
compare EXACT key/scope sets: an extra or duplicate note fails. Evaluation never mutates the caller's
observation objects.

Evidence: evidence_mode is a DECLARATION by the observation's author, not something this scorer can
verify. A deterministic replay of the storage/recall/broker modules is MECHANISM evidence — it proves
the mechanism, not model quality. Probes marked requires_real_model (missing-memory answer wording,
resisting a hostile instruction) and real-model extraction/behavior stay UNMEASURED until observations
marked evidence_mode "real-model" are supplied. Nothing here reads the production corpus, changes a
learned confidence, or opens a database.
`;

function _readJson(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw _invalid(`${label} file cannot be read: ${file} (${error.code || error.message})`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw _invalid(`${label} file is not valid JSON: ${file} (${error.message})`);
  }
}

function _formatReport(report) {
  const lines = [];
  lines.push(`scenarios=${report.scenarios} observed=${report.observed_scenarios.length} checks=${report.checks}`);
  lines.push(`evidence modes: mechanism=${report.evidence_modes.mechanism} real-model=${report.evidence_modes.realModel}`);
  lines.push(`real-model coverage: ${report.real_model_coverage.checks} check(s)`
    + (report.real_model_coverage.stages.length ? ` in stages: ${report.real_model_coverage.stages.join(', ')}` : '')
    + ` (probes requiring real-model evidence: ${report.real_model_probes.join(', ') || 'none'})`);
  for (const stage of STAGES) {
    const bucket = report.stages[stage];
    lines.push(`  stage=${stage} eligible=${bucket.eligible} measured=${bucket.measured} passed=${bucket.passed} `
      + `failed=${bucket.failed} unmeasured=${bucket.unmeasured} negative_contract=${bucket.negative_contract} `
      + `rate=${bucket.rate === null ? 'null' : bucket.rate} `
      + `evidence=mechanism:${bucket.evidence.mechanism},real-model:${bucket.evidence.realModel}`);
  }
  if (report.failures.length) {
    lines.push(`failures (${report.totals.failed}, showing ${report.failures.length}):`);
    for (const failure of report.failures) {
      lines.push(`  FAIL ${failure.scenario}/${failure.id} [${failure.stage}] ${failure.reason} evidence=${failure.evidence}`);
    }
  }
  if (report.unmeasured.length) {
    lines.push(`unmeasured (${report.totals.unmeasured}, showing ${report.unmeasured.length}):`);
    for (const item of report.unmeasured) lines.push(`  UNMEASURED ${item.scenario}/${item.id} [${item.stage}] ${item.reason}`);
  }
  if (report.unmeasured_stages.length) lines.push(`stages with no measurement: ${report.unmeasured_stages.join(', ')}`);
  if (report.missing_scenarios.length) lines.push(`scenarios with no observation: ${report.missing_scenarios.join(', ')}`);
  for (const note of report.notes) lines.push(`note: ${note}`);
  return `${lines.join('\n')}\n`;
}

async function main(argv = []) {
  try {
    const observationsPath = _arg(argv, '--observations');
    if (!_nonEmptyString(observationsPath)) {
      process.stderr.write(USAGE);
      return 2;
    }
    const historiesPath = _arg(argv, '--histories');
    // The default corpus is a LITERAL module-relative specifier so the impact graph / dynamic-require
    // lint can follow it statically. Keep it in sync with DEFAULT_HISTORIES_PATH (the exported absolute
    // path callers/tests resolve to the same file).
    const histories = _nonEmptyString(historiesPath) ? _readJson(historiesPath, 'histories') : require('./fixtures/agent-memory-histories.json');
    const observations = _readJson(observationsPath, 'observations');
    const report = evaluateObservations(histories, observations);
    if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(report)}\n`);
    else process.stdout.write(_formatReport(report));
    return report.exit_code;
  } catch (error) {
    if (error && error.code === 'INVALID_INPUT') {
      process.stderr.write(`agent-memory eval: ${error.message}\n`);
      process.stderr.write(USAGE);
      return 2;
    }
    process.stderr.write(`agent-memory eval failed: ${String((error && error.stack) || error)}\n`);
    return 2;
  }
}

module.exports = {
  evaluateObservations,
  runEvaluation,
  validateHistories,
  formatReport: _formatReport,
  main,
  InvalidInputError,
  STAGES,
  STATUSES,
  EVIDENCE_MODES,
  DEFAULT_HISTORIES_PATH,
  MAX_EXAMPLES,
  MAX_DIAGNOSTIC_CHARS,
  USAGE,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`${(error && error.message) || error}\n`);
    process.exitCode = 2;
  });
}
