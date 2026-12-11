'use strict';

// THE STAGE-1 SCRATCH PROOF RUNNER ("Stage 1 — scratch (hermetic; no separate owner go)",
// assertions A1-A7). This module is the JUDGE, the bin beside it is the CLI, and the receipt it
// produces is the producer the brand window's `proof_not_green` precondition was missing.
// Its consumer is
// lib/brand-window-evidence.js#proofReceipt, which reads `<repo>/.memda/receipts/
// brand-window-stage1-proof.json` and requires `ok === true` -- this file's own rule, from
// `buildReceipt` below. (`brand-window-evidence.js` also exports `harnessReceipt`, the parity fleet's
// cross-build receipt under its producer's own fence, and `joinInFlight`.)
//
// WHAT IT RUNS AGAINST. A SCRATCH INSTANCE the operator names on the command line (`--scratch <dir>`),
// never a real data home, never port 3456/3457, never another machine. The stage-1 harness (the tests
// asset table lists) writes ONE observation document into that instance, at
// `<scratch>/stage1-proof/observations.json`; this runner reads it and evaluates the seven assertions
// this runner names, each against its own stated criterion. The runner NEVER starts an
// instance, dials a port, or writes anything except its receipt (and its receipt's own temp file).
//
// THE OBSERVATION DOCUMENT (invented here, because the asset list names assets, not a file format — this is
// the seam that keeps the runner read-only and testable). One JSON object:
//
//   {
//     "schema": "brand-window-stage1-proof-observations/1",
//     "scratchRoot": "<the scratch instance root the harness ran in>",
//     "ports": { ... },                       // the invented ports the harness booted on
//     "assertions": { "A1": {...}, ... "A7": {...} }   // the raw facts each criterion below reads
//   }
//
// The per-assertion fact keys are exactly what the evaluators read (A1.{accepted, refusedClosed,
// refusalStatus, refusal{error,mine,theirs}, reachedReasonRing}; A2.{comparedBytes, diffBytes};
// A3.{status, reportedStatus, reportedAsBrandMismatch}; A4.{foreignRowsInEnumeratedColumns,
// foreignRowsInNormalisableColumns}; A5.{injectedNormalisableDetected, injectedCollisionReported,
// silentlyDeduped}; A6.{refusalCode, exitCode, renamedDestinationExists}; A7.{envRestored,
// dbHandlesClosed, closeDbBeforeInitDb, readonlyJournalModeUnchanged,
// childProcessTestInIntegrationTier, refusesNonDevPort, refusesRealHome}). A missing or malformed
// fact is NEVER a pass: it is `ok: false` with the reason named, and the assertion row is still
// present. That is the fail-closed rule the whole build turns on.
//
// THE RECEIPT. `<repo>/.memda/receipts/brand-window-stage1-proof.json`, written atomically (a temp
// file beside it, then a rename) so a reader never sees a half-written file. Its shape is the fixed
// interface: `{ ok, at, baseCommit, assertions: [ { id, ok, detail } ] }`, one row per A1-A7 in the
// canonical order, each carrying its own id. `ok` is true ONLY when every row is ok.

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

/** The assertion ids, in the order the criteria are stated. */
const ASSERTION_IDS = Object.freeze(['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7']);

/** The receipt path, relative to the repository root (the fixed interface — the evidence reader reads it here). */
const RECEIPT_RELATIVE_PATH = path.join('.memda', 'receipts', 'brand-window-stage1-proof.json');

/** The observation document the stage-1 harness writes, relative to the scratch instance root. */
const OBSERVATION_RELATIVE_PATH = path.join('stage1-proof', 'observations.json');

/** The observation document's schema id (informational; the runner reads keys, not the id). */
const OBSERVATION_SCHEMA = 'brand-window-stage1-proof-observations/1';

/** A commit id is 40 hex — a `--short=12` abbreviation is not one and is refused as bad input. */
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

/** The primary instance's ports. A stage-1 proof never touches them, so a scratch root that means
 *  them is refused as bad input rather than dialled. */
const RESERVED_PORTS = Object.freeze([3456, 3457]);

// The brand table (packages/installer/lib/brand.js) names the legacy home, which the oss export never renames
// (a '.memda' literal here becomes '.memda' in the export, so it cannot carry the legacy home). Loaded
// OPTIONALLY, the same idiom as lib/test-isolation.js: a tree without the table keeps the literals below.
let BRAND = null;
try {
  BRAND = require('create-memda/lib/brand.js');
} catch (error) {
  // HANDLE: no table in this tree (a payload fragment copied without it) -- the literals still refuse
  // this build's own homes.
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

/** The real data homes this runner refuses to treat as a scratch instance (A7's own refusal). The
 *  soak tree is the predecessor's, kept here so one list names every real home. */
const REAL_HOME_DIRS = Object.freeze([...new Set([
  '.memda', '.ctm', '.memda', path.join('.memda-shadow', 'soak'),
  ...(BRAND ? [BRAND.LEGACY.homeDirName] : []).filter(Boolean),
])]);

// ── small helpers ────────────────────────────────────────────────────────────────────────────────

function message(error) {
  return String((error && error.message) || error || '');
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isInt(value) {
  return Number.isInteger(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function pass(detail) {
  return { ok: true, detail: String(detail) };
}

function fail(detail) {
  return { ok: false, detail: String(detail) };
}

// ── paths, homes, and the scratch fence ──────────────────────────────────────────────────────────

/** The one receipt path for a repository root (never a caller's cwd, never a temp dir). */
function receiptPath(repoRoot) {
  return path.join(path.resolve(String(repoRoot)), RECEIPT_RELATIVE_PATH);
}

/** The repository root, by the sanctioned marker-walking resolver. */
function defaultRepoRoot() {
  try {
    return String(require('@memda/shared/repo-root').resolveRepoRoot(__dirname) || '');
  } catch {
    return ''; // expected: a bare harness without the repo-root probe has no receipt path, which the CLI reports as bad input rather than guessing one
  }
}

/** The observation document's path for a scratch instance root. */
function observationPathFor(scratchRoot) {
  return path.join(path.resolve(String(scratchRoot)), OBSERVATION_RELATIVE_PATH);
}

/** Every real data home under `home`, resolved. */
function realHomePaths({ home = os.homedir() } = {}) {
  const base = home == null ? '' : String(home);
  if (!base) return [];
  const root = path.resolve(base);
  return REAL_HOME_DIRS.map((rel) => path.resolve(root, rel));
}

/**
 * Every reason `scratchRoot` is not a usable scratch instance. The empty array means it is one: an
 * existing directory that is not a real data home. Asynchronous on purpose — `bin/main-thread-lint.js`
 * ratchets synchronous fs calls on the main path, and this module may not add a ledger entry.
 *
 * @returns {Promise<string[]>}  [] when the path is a usable scratch instance.
 */
async function scratchProblems(scratchRoot, { home = os.homedir() } = {}) {
  const raw = scratchRoot == null ? '' : String(scratchRoot);
  if (!raw) return ['no scratch path was given (--scratch names the scratch instance root)'];
  const abs = path.resolve(raw);
  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch (error) {
    return [`the scratch path ${abs} could not be read (${message(error)})`];
  }
  if (!stat.isDirectory()) return [`the scratch path ${abs} is not a directory`];
  const problems = [];
  for (const real of realHomePaths({ home })) {
    if (abs === real || abs.startsWith(`${real}${path.sep}`)) {
      problems.push(`the scratch path ${abs} is inside the real data home ${real}; a stage-1 proof runs on a scratch instance only, never a real data home`);
    }
  }
  return problems;
}

// ── the observation document ─────────────────────────────────────────────────────────────────────

/** Read the stage-1 observation document. Never throws; an absent/unreadable/malformed document is
 *  `{ ok: false, reason }`, which every default evaluator turns into a named `ok: false`. */
async function readObservationDocument(file) {
  const target = String(file);
  let text;
  try {
    text = await fsp.readFile(target, 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return { ok: false, reason: `no stage-1 observation document exists at ${target}` };
    }
    return { ok: false, reason: `the stage-1 observation document at ${target} could not be read (${message(error)})` };
  }
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    return { ok: false, reason: `the stage-1 observation document at ${target} is not valid JSON` };
  }
  if (!isObject(document)) return { ok: false, reason: `the stage-1 observation document at ${target} is not an object` };
  return { ok: true, document, file: target };
}

// ── the seven criteria (A1-A7, each as stated) ──────────────────────────────

/** A1 · Acceptance: two instances, one per build family — accepted while open, refused 409 while
 *  closed, the refusal carrying {error, mine, theirs} and reaching the reason ring. */
function evalA1(facts) {
  const bad = [];
  if (facts.accepted !== true) bad.push('no evidence the two instances accepted each other while the window was open');
  if (facts.refusedClosed !== true) bad.push('no evidence of a refusal while the window was closed');
  if (facts.refusalStatus !== 409) bad.push(`the closed-window refusal was not a 409 (got ${JSON.stringify(facts.refusalStatus)})`);
  const refusal = isObject(facts.refusal) ? facts.refusal : {};
  for (const field of ['error', 'mine', 'theirs']) {
    if (!isNonEmptyString(refusal[field])) bad.push(`the refusal body carries no ${field}`);
  }
  if (facts.reachedReasonRing !== true) bad.push('the refusal is not recorded as reaching the reason ring');
  if (bad.length) return fail(bad.join('; '));
  return pass('two hermetic instances accepted each other on the open window and were refused 409 with {error, mine, theirs} while closed (reason ring reached)');
}

/** A2 · Nothing translated: the outbound/inbound bodies are byte-for-byte equal to base. */
function evalA2(facts) {
  const bad = [];
  if (!isInt(facts.comparedBytes) || facts.comparedBytes <= 0) bad.push(`no byte-for-byte comparison was made (comparedBytes=${JSON.stringify(facts.comparedBytes)})`);
  if (facts.diffBytes !== 0) bad.push(`the open-window traffic differs from base by ${JSON.stringify(facts.diffBytes)} byte(s)`);
  if (bad.length) return fail(bad.join('; '));
  return pass(`outbound and inbound bodies are byte-for-byte identical to the same traffic at base (${facts.comparedBytes} bytes compared, 0 differences)`);
}

/** A3 · The absence rule survives: a brand-less non-2xx is reported as its own status. */
function evalA3(facts) {
  const bad = [];
  if (!isInt(facts.status) || facts.status < 400 || facts.status > 599) bad.push(`no brand-less non-2xx status was observed (status=${JSON.stringify(facts.status)})`);
  if (facts.reportedStatus !== facts.status) bad.push(`the brand-less reply was not reported as its own status (reported ${JSON.stringify(facts.reportedStatus)})`);
  if (facts.reportedAsBrandMismatch !== false) bad.push('a brand-less non-2xx was classified as a brand mismatch');
  if (bad.length) return fail(bad.join('; '));
  return pass(`a brand-less non-2xx is reported as its own status ${facts.status}, not as a brand mismatch`);
}

/** A4 · The residue is exactly the enumerated set: foreign spellings only in those columns. */
function evalA4(facts) {
  const bad = [];
  if (!isInt(facts.foreignRowsInEnumeratedColumns) || facts.foreignRowsInEnumeratedColumns < 0) bad.push(`the census reported no foreign-spelling count for the enumerated columns (got ${JSON.stringify(facts.foreignRowsInEnumeratedColumns)})`);
  if (facts.foreignRowsInNormalisableColumns !== 0) bad.push(`the census found ${JSON.stringify(facts.foreignRowsInNormalisableColumns)} foreign-spelling row(s) in normalisable columns; the enumerated set holds none there`);
  if (bad.length) return fail(bad.join('; '));
  return pass(`foreign-spelling rows appear only in the enumerated columns (${facts.foreignRowsInEnumeratedColumns}), with 0 in the normalisable ones`);
}

/** A5 · The proof can fail: an injected normalisable row is detected and an injected
 *  identity collision is reported rather than silently deduped. */
function evalA5(facts) {
  const bad = [];
  if (facts.injectedNormalisableDetected !== true) bad.push('a deliberately injected foreign-spelling row in a normalisable column was not detected');
  if (facts.injectedCollisionReported !== true) bad.push('a deliberately injected memories(source, source_id) collision was not reported');
  if (facts.silentlyDeduped !== false) bad.push('the injected collision is recorded as silently deduped');
  if (bad.length) return fail(bad.join('; '));
  return pass('the proof can fail: an injected normalisable foreign row is detected and an injected memories(source, source_id) collision is reported, not silently deduped');
}

/** A6 · The identity refusal is real: a named `key_collision` refusal, a non-zero exit, and
 *  no renamed destination file.
 *
 *  WHY THE CONSTANT IS `key_collision`, AND NOT THE `column_constraint` ORIGINALLY PREDICTED. The
 *  earlier A6 reasoning was written before the
 *  plan-time unique-key collision rule existed; they predicted that the identity class has no
 *  collision rule, so the rewrite would collide on `brain_vv`'s primary key mid-apply and the engine
 *  would abort with `MigrateRefusal('column_constraint')`.
 *  `packages/installer/lib/migrate/key-collision.js` landed later
 *  ("plan-time unique-key collisions from many-to-one brand maps") and its CLOCK rule
 *  (`CLOCK_TABLES = brain_vv / brain_member_vv`, reached from `planDb` through
 *  `packages/installer/lib/migrate/unique-keys.json`) recognises exactly this fixture: it refuses at PLAN time,
 *  before any write, with `MigrateRefusal('key_collision')` — the stronger outcome, and only its NAME
 *  differs. The assertion deliberately stays EXACT (one named code, never a set, never "any
 *  refusal"): naming the mechanism is what lets A6 go red when the mechanism changes.
 *  (`column_constraint` is not dead — `packages/installer/lib/migrate/engine.js:126`/`:131` still raises it for
 *  a path column inside a composite unique key, exercised by
 *  `packages/installer/tests/migrate-sessions-index-fold.test.js:586`.) */
function evalA6(facts) {
  const bad = [];
  if (facts.refusalCode !== 'key_collision') bad.push(`no named key_collision refusal (got ${JSON.stringify(facts.refusalCode)})`);
  if (!isInt(facts.exitCode) || facts.exitCode === 0) bad.push(`the migrator did not exit non-zero (exitCode=${JSON.stringify(facts.exitCode)})`);
  if (facts.renamedDestinationExists !== false) bad.push('a renamed destination file was written');
  if (bad.length) return fail(bad.join('; '));
  return pass('the fake-machine migrator refuses two spellings of one origin in brain_vv with a named key_collision, exits non-zero, and writes no renamed destination');
}

/** A7 · Hygiene, inherited and non-negotiable. Every named fact must be literally true. */
const A7_REQUIRED = Object.freeze([
  'envRestored',
  'dbHandlesClosed',
  'closeDbBeforeInitDb',
  'readonlyJournalModeUnchanged',
  'childProcessTestInIntegrationTier',
  'refusesNonDevPort',
  'refusesRealHome',
]);

function evalA7(facts) {
  const bad = [];
  for (const key of A7_REQUIRED) if (facts[key] !== true) bad.push(`${key} is not established (got ${JSON.stringify(facts[key])})`);
  if (bad.length) return fail(bad.join('; '));
  return pass('hygiene holds: env restored, every DB handle closed, closeDb before initDb, readonly journal_mode untouched, the child-process test lives in tests-integration/, and the harness refuses a non-dev port and a real data home by construction');
}

const EVALUATORS = Object.freeze({ A1: evalA1, A2: evalA2, A3: evalA3, A4: evalA4, A5: evalA5, A6: evalA6, A7: evalA7 });

/**
 * Evaluate one assertion from its raw facts. Fail-closed at every step: an unknown id, a document
 * that could not be read, or facts that are not an object is `ok: false` naming why — never a skip,
 * never an optimistic true.
 */
function evaluateAssertion(id, facts, ctx = {}) {
  const evaluate = EVALUATORS[id];
  if (typeof evaluate !== 'function') return fail(`${id} is not one of the stage-1 assertions this runner names`);
  if (!ctx.observations) return fail(`${id} could not be evaluated: ${ctx.observationReason || 'no stage-1 observation document was read'}`);
  if (!isObject(facts)) return fail(`${id} could not be evaluated: the observation document carries no ${id} facts`);
  return evaluate(facts);
}

/** The default probe for one id: the criterion applied to the facts the row carries. */
function defaultProbe(id) {
  return (ctx) => evaluateAssertion(id, ctx.observations && isObject(ctx.observations.assertions) ? ctx.observations.assertions[id] : undefined, ctx);
}

// ── the run and the receipt ──────────────────────────────────────────────────────────────────────

/** Normalise one probe outcome to a receipt row. A probe that returned no boolean verdict is a
 *  named `ok: false`, never an omission. */
function normaliseOutcome(id, outcome) {
  if (!isObject(outcome) || typeof outcome.ok !== 'boolean') {
    return { id, ok: false, detail: `${id} could not be evaluated: the probe returned no boolean verdict` };
  }
  const detail = isNonEmptyString(outcome.detail) ? String(outcome.detail) : (outcome.ok ? `${id} passed` : `${id} failed for no stated reason`);
  return { id, ok: outcome.ok === true, detail };
}

/** The receipt, forced into the fixed interface shape: exactly the seven ids, in order. */
function buildReceipt({ at, baseCommit, assertions } = {}) {
  const rows = ASSERTION_IDS.map((id) => {
    const found = Array.isArray(assertions) ? assertions.find((entry) => entry && entry.id === id) : null;
    const row = found || { id, ok: false, detail: `${id} was not evaluated` };
    return { id, ok: row.ok === true, detail: String(row.detail == null ? '' : row.detail) };
  });
  return { ok: rows.every((row) => row.ok === true), at: String(at == null ? '' : at), baseCommit: String(baseCommit || ''), assertions: rows };
}

/**
 * Run the A1-A7 assertions against a scratch instance and return the receipt object
 * (this function writes nothing; the CLI owns the write).
 *
 * @param {object} [deps]
 * @param {string} deps.scratchRoot      the scratch instance root (the observation document's dir).
 * @param {string} deps.baseCommit       the 40-hex commit the run is against (written verbatim).
 * @param {object} [deps.probes]         id -> `async (ctx) => ({ ok, detail })`; overrides the
 *                                       default evaluator for that id only.
 * @param {Function} [deps.readObservations] `async () => ({ ok, document, reason })`; overrides the
 *                                       observation-document reader.
 * @param {Function} [deps.now]          clock seam; returns the receipt's `at`. Default `new Date()`.
 * @returns {Promise<{ ok: boolean, at: string, baseCommit: string,
 *   assertions: Array<{ id: string, ok: boolean, detail: string }> }>}
 */
async function runStage1Proof(deps = {}) {
  const d = deps || {};
  const scratchRoot = d.scratchRoot == null ? '' : String(d.scratchRoot);
  const baseCommit = String(d.baseCommit || '');
  const at = typeof d.now === 'function' ? String(d.now()) : new Date().toISOString();
  const readObservations = typeof d.readObservations === 'function'
    ? d.readObservations
    : () => readObservationDocument(observationPathFor(scratchRoot));

  let read;
  try {
    read = await readObservations();
  } catch (error) {
    read = { ok: false, reason: `the stage-1 observation document could not be read (${message(error)})` };
  }
  const observations = read && read.ok === true && isObject(read.document) ? read.document : null;
  const ctx = { scratchRoot, observations, observationReason: (read && read.reason) || null };
  const probes = isObject(d.probes) ? d.probes : {};

  const assertions = [];
  for (const id of ASSERTION_IDS) {
    const probe = typeof probes[id] === 'function' ? probes[id] : defaultProbe(id);
    let outcome;
    try {
      outcome = await probe(ctx);
    } catch (error) {
      outcome = { ok: false, detail: `${id} could not be evaluated: the probe threw ${message(error)}` };
    }
    assertions.push(normaliseOutcome(id, outcome));
  }
  return buildReceipt({ at, baseCommit, assertions });
}

/**
 * Write the receipt to `file` atomically: `mkdir -p` its directory, write a sibling temp file, then
 * `rename` it into place, so a reader never observes a partial file. The temp lives in the same
 * directory as the receipt (the rename must be same-filesystem). Nothing else is ever written.
 *
 * @param {object} receipt the object `runStage1Proof` returned.
 * @param {string} file    the receipt path.
 * @param {{mkdir?: Function, writeFile?: Function, rename?: Function}} [io] fs seam (tests inject).
 * @returns {Promise<string>} the path written.
 */
async function writeReceiptAtomic(receipt, file, io = {}) {
  const target = String(file || '');
  if (!target) throw new Error('no receipt path was given');
  const mkdir = (io && io.mkdir) || fsp.mkdir;
  const writeFile = (io && io.writeFile) || fsp.writeFile;
  const rename = (io && io.rename) || fsp.rename;
  const dir = path.dirname(target);
  await mkdir(dir, { recursive: true });
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temp, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  await rename(temp, target);
  return target;
}

module.exports = {
  A7_REQUIRED,
  ASSERTION_IDS,
  FULL_SHA_RE,
  OBSERVATION_RELATIVE_PATH,
  OBSERVATION_SCHEMA,
  REAL_HOME_DIRS,
  RECEIPT_RELATIVE_PATH,
  RESERVED_PORTS,
  buildReceipt,
  defaultRepoRoot,
  evaluateAssertion,
  observationPathFor,
  readObservationDocument,
  realHomePaths,
  receiptPath,
  runStage1Proof,
  scratchProblems,
  writeReceiptAtomic,
};
