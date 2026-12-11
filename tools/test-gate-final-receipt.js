'use strict';

// Prerequisite: the "final structured receipts" the evidence constraint names --
// the durable FINAL GATE RECORD for a --certification-baseline run.
//
// Why: today the gate's only per-run artifacts are stdout, the optional --selection-out
// record and the coverage report. None of them binds the phase statuses, the command
// provenance and the coverage identity of the run that ended, and none of them has to be
// written before the checkout the run described is deleted. This module writes ONE
// immutable `final.json` INSIDE the run's own node-evidence directory, from facts handed to
// it explicitly (never scraped from stdout, never from the advisory selection JSON), and
// reads it back without needing that checkout to still exist.
//
// This is EVIDENCE, not a certificate. It records the run's verdict and identity; it grants
// no publication, no activation and no release approval, and it deliberately carries no
// blanket `certified` boolean. Its own limits are recorded in the record itself:
//   * an occurrence whose command was OVERRIDDEN (a fixture or a repair lane supplied the
//     bytes) is recorded honestly with `overridden: true`, and such an occurrence is NOT
//     certifiable: a future certificate consumer must reject any overridden occurrence. The
//     native gate verdict may still stand for the run (fixture worlds depend on it), which
//     is exactly why the flag has to travel with the record.
//   * browser coverage is the full gate's own smoke phase; this record says nothing about it
//     beyond the phase row the run itself printed.
//   * lint/policy/toolchain/platform obligations beyond what the run recorded are open.
//
// Fail closed, always. Identity (commit, tree, plan bytes, coverage bytes) is re-derived here
// from the real checkout and the real files: a caller's claim is never trusted, a digest that
// cannot be computed stays unknown, and an input that does not validate can never yield a
// PASS record. tools/browser-phase-receipt.js supplies the private-directory and exclusive
// no-clobber publication primitives, so the same-UID/0700/no-symlink rules have exactly one
// implementation.
//
// No dependence on CTM, on the primary, or on any network or service.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { sanitizedGitEnv } = require('./git-test-env');
const { VERDICTS: TEST_VERDICTS } = require('./task-verdict');
const { resolveBinDir } = require('../packages/shared/repo-root');
const {
  assertPrivateDirectory,
  assertSameDirectory,
  writeExclusivePrivateFile,
  verifyPublishedBytes,
} = require('./browser-phase-receipt');

const CONTRACT = 1;
const KIND = 'gate-final';
const MODE = 'baseline';
const FINAL_FILE = 'final.json';
// verifyPublishedBytes refuses any file larger than browser-phase-receipt's own 64 KiB
// MAX_METADATA_BYTES read window, so a record that must round-trip through it has to stay
// inside that bound. That is why `coverage` carries the COUNTED identity of the obligation
// sets (plus the full accounting object) while naming the coverage report by path+digest for
// the file lists themselves: a real full-baseline inventory is ~4k paths and would blow the
// window, and the report is already durable beside this record.
const MAX_RECORD_BYTES = 64 * 1024;
const OID_RE = /^[0-9a-f]{40}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PHASE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE']);
// The occurrence verdicts the gate writes (append_phase_occurrence): a phase that never
// established a verdict is UNKNOWN, never silently PASS.
const OCCURRENCE_VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE', 'UNKNOWN']);
const PUBLISH_KEYS = Object.freeze([
  'repoRoot', 'sourceRoot', 'expectedOid', 'planPath', 'coveragePath', 'occurrencesPath',
  'phaseSummaryPath', 'invocationDirs', 'overallStatus', 'outputDir', 'runId',
]);
const RECORD_KEYS = Object.freeze([
  'contract', 'kind', 'runId', 'oid', 'tree', 'mode', 'planPath', 'planDigest',
  'coveragePath', 'coverageDigest', 'coverage', 'phases', 'producer', 'verdict', 'digest',
]);
const OCCURRENCE_KEYS = Object.freeze([
  'verdict', 'resolvedCommandSha256', 'defaultCommandSha256', 'executedCommandSha256', 'overridden',
]);
const PRODUCER_KEYS = Object.freeze(['nodeVersion', 'platform', 'arch', 'gateSha256', 'summarySha256', 'plannerSha256']);
const ACCOUNTING_KEYS = Object.freeze(['contract', 'unit', 'required', 'covered', 'missing', 'byVerdict', 'cacheDecisions', 'evidence']);
// The per-verdict counts a validated accounting walk always carries (tools/task-verdict.js is the
// one list; tools/test-gate-coverage.js builds its counts from it).
const ACCOUNTING_VERDICTS = TEST_VERDICTS;

class FinalReceiptError extends Error {
  constructor(message, { code = 'final-receipt-failed', cause } = {}) {
    super(message);
    this.name = 'FinalReceiptError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function fail(code, message = code) { throw new FinalReceiptError(message, { code }); }
function isObject(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function selfUid() { return typeof process.getuid === 'function' ? process.getuid() : null; }

// Recursive sorted-key canonical JSON: the ONE serialization the record digest is taken over,
// so two readers that agree on the record agree on its digest regardless of key order.
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

// The record's digest is over everything EXCEPT the digest field itself. An uncomputable
// digest is never fabricated into an equality.
function recordDigest(record) {
  if (!isObject(record)) fail('record-shape', 'final receipt record must be an object');
  const rest = {};
  for (const key of Object.keys(record)) {
    if (key === 'digest') continue;
    rest[key] = record[key];
  }
  return sha256(Buffer.from(canonicalJson(rest), 'utf8'));
}

function exactKeys(value, keys, code) {
  if (!isObject(value)) fail(code, `${code}: expected an object`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail(code, `${code}: unexpected fields (${actual.join(', ')})`);
  }
  return value;
}

function absoluteText(value, code) {
  if (typeof value !== 'string' || value.length === 0 || !path.isAbsolute(value) || CONTROL_RE.test(value)) {
    fail(code, `${code}: expected an absolute path`);
  }
  return value;
}

function canonicalDirectory(input, code) {
  const dir = absoluteText(input, code);
  return { dir, stat: viaReceiptPrimitive(() => assertPrivateDirectory(dir, { label: code }), code) };
}

// The reused browser-phase-receipt primitives throw their OWN typed error. Re-raising it under
// this module's error type (with the SAME code) keeps one class a caller switches on, so a
// refusal is never mistaken for an untyped crash.
function viaReceiptPrimitive(operation, label) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof FinalReceiptError) throw error;
    fail(error && typeof error.code === 'string' && error.code ? error.code : `${label}-failed`,
      error && error.message ? error.message : `${label} failed`);
  }
}

// A checkout root is NOT required to be a 0700 private directory (a normal worktree is 0755),
// so the repo/source roots get the identity checks that matter here -- absolute, canonical,
// a real directory, same UID -- without a mode rule that would refuse every real run.
function canonicalRepoDirectory(input, code) {
  const dir = absoluteText(input, code);
  let stat;
  try { stat = fs.lstatSync(dir); }
  catch (error) { fail(`${code}-unreadable`, `${code}: ${dir} is not readable`); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`${code}-not-a-directory`, `${code}: ${dir} is not a directory`);
  if (selfUid() !== null && stat.uid !== selfUid()) fail(`${code}-not-owned`, `${code}: ${dir} is not owned by this user`);
  let real;
  try { real = fs.realpathSync(dir); }
  catch (error) { fail(`${code}-not-canonical`, `${code}: ${dir} is not canonical`); }
  if (real !== dir) fail(`${code}-not-canonical`, `${code}: ${dir} is not its own realpath`);
  return { dir, stat };
}

function realpathFile(file, code) {
  const target = absoluteText(file, code);
  let real;
  try { real = fs.realpathSync(target); }
  catch (error) { fail(`${code}-unreadable`, `${code}: ${target} could not be resolved`); }
  let stat;
  try { stat = fs.lstatSync(real); }
  catch (error) { fail(`${code}-unreadable`, `${code}: ${real} could not be read`); }
  if (stat.isSymbolicLink() || !stat.isFile()) fail(`${code}-not-a-file`, `${code}: ${real} is not a regular file`);
  if (selfUid() !== null && stat.uid !== selfUid()) fail(`${code}-not-owned`, `${code}: ${real} is not owned by this user`);
  return real;
}

function readFileBytes(file, code) {
  const real = realpathFile(file, code);
  let bytes;
  try { bytes = fs.readFileSync(real); }
  catch (error) { fail(`${code}-unreadable`, `${code}: ${real} could not be read`); }
  return { path: real, bytes };
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

function requireInside(root, target, code) {
  if (!isInside(root, target)) fail(`${code}-outside-evidence`, `${code}: ${target} is outside ${root}`);
  return target;
}

function gitText(args, cwd, code) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8', env: sanitizedGitEnv(process.env), stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    fail(`${code}-git-failed`, `${code}: git ${args.join(' ')} failed in ${cwd}`);
  }
}

// The obligation identity of a plan: the fields a baseline run is DEFINED by. `plannerMs` and
// the `graph` timing block are observations of one invocation, not identity, so they are
// excluded -- the comparison is between two independent builds of the same candidate.
function planIdentity(plan) {
  if (!isObject(plan)) fail('plan-shape', 'plan must be an object');
  return {
    version: plan.version === undefined ? null : plan.version,
    snapshot: plan.snapshot === undefined ? null : plan.snapshot,
    changes: plan.changes === undefined ? null : plan.changes,
    uncertainty: plan.uncertainty === undefined ? null : plan.uncertainty,
    dispositions: plan.dispositions === undefined ? null : plan.dispositions,
    selectedByProject: plan.selectedByProject === undefined ? null : plan.selectedByProject,
    inventorySizes: plan.inventorySizes === undefined ? null : plan.inventorySizes,
    phaseObligations: plan.phaseObligations === undefined ? null : plan.phaseObligations,
  };
}

function sameStringSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((value, index) => value === b[index]);
}

// --- phase summary + occurrence provenance ------------------------------------

function readPhaseSummary(file) {
  const { bytes } = readFileBytes(file, 'phase-summary');
  let summary;
  try { summary = JSON.parse(bytes.toString('utf8')); }
  catch (error) { fail('phase-summary-corrupt', `phase summary ${file} is not JSON`); }
  if (!isObject(summary) || !Array.isArray(summary.phases) || !Array.isArray(summary.invocationDirs)) {
    fail('phase-summary-shape', 'phase summary must carry phases[] and invocationDirs[]');
  }
  const phases = summary.phases.map((row, index) => {
    if (!isObject(row)) fail('phase-summary-shape', `phase summary row ${index} is not an object`);
    if (typeof row.name !== 'string' || !PHASE_NAME_RE.test(row.name)) fail('phase-summary-name', `phase summary row ${index} has an invalid name`);
    if (!Number.isInteger(row.status) || row.status < 0 || row.status > 255) fail('phase-summary-status', `${row.name}: status must be an integer 0..255`);
    const seconds = row.seconds === null || row.seconds === undefined || row.seconds === 'UNKNOWN' ? null : row.seconds;
    if (seconds !== null && (!Number.isInteger(seconds) || seconds < 0 || seconds > 2147483647)) {
      fail('phase-summary-seconds', `${row.name}: seconds must be a non-negative integer or null`);
    }
    return { name: row.name, status: row.status, seconds };
  });
  return { phases, invocationDirs: summary.invocationDirs };
}

// phase-occurrences.tsv is the gate's own TSV: name, verdict, seconds, resolved, default,
// executed, overridden. A fact the gate could not compute is the literal `null` -- never a
// fabricated hash -- and such a row is an unproven occurrence, never a PASS.
function readOccurrences(file) {
  let raw = '';
  try { raw = fs.readFileSync(absoluteText(file, 'occurrences'), 'utf8'); }
  catch (error) { return []; }
  return raw.split('\n').filter(Boolean).map((line) => {
    const fields = line.split('\t');
    if (fields.length !== 7) fail('occurrence-shape', `malformed occurrence row: ${line}`);
    const hash = (value) => (HASH_RE.test(value) ? value : null);
    return {
      name: fields[0],
      verdict: fields[1],
      seconds: /^\d+$/.test(fields[2]) ? Number(fields[2]) : null,
      resolvedCommandSha256: hash(fields[3]),
      defaultCommandSha256: hash(fields[4]),
      executedCommandSha256: hash(fields[5]),
      overridden: fields[6] === 'true' ? true : fields[6] === 'false' ? false : null,
    };
  });
}

function occurrenceRecord(row) {
  return {
    verdict: row.verdict,
    resolvedCommandSha256: row.resolvedCommandSha256,
    defaultCommandSha256: row.defaultCommandSha256,
    executedCommandSha256: row.executedCommandSha256,
    overridden: row.overridden,
  };
}

// A status-0 phase is only PROVEN by at least one occurrence with all three command digests
// present, an explicitly recorded override, executed == resolved, and (when nothing was
// overridden) default == resolved. Anything else is a provenance gap: the run's own verdict
// may still stand, but the record can never read PASS. An overridden occurrence stays legal
// here (fixture worlds and repair lanes really do override a command) and is recorded
// verbatim -- a certificate consumer, not this record, rejects it.
function phaseHasProvenance(rows) {
  if (rows.length === 0) return false;
  return rows.every((row) => (
    HASH_RE.test(row.resolvedCommandSha256 || '')
    && HASH_RE.test(row.defaultCommandSha256 || '')
    && HASH_RE.test(row.executedCommandSha256 || '')
    && typeof row.overridden === 'boolean'
    && row.resolvedCommandSha256 === row.executedCommandSha256
    && (row.overridden === true || row.defaultCommandSha256 === row.resolvedCommandSha256)
  ));
}

function buildPhases(summary, occurrences) {
  const byName = new Map();
  for (const row of occurrences) {
    if (!byName.has(row.name)) byName.set(row.name, []);
    byName.get(row.name).push(row);
  }
  const phases = summary.phases.map((phase) => {
    const rows = byName.get(phase.name) || [];
    return { name: phase.name, status: phase.status, seconds: phase.seconds, occurrences: rows.map(occurrenceRecord) };
  });
  return phases;
}

// The ONE verdict derivation, shared by the writer and the reader so a re-hashed record cannot
// claim a verdict its own rows do not prove: status 0 is PASS (but only with proven command
// provenance), status 3 is INCONCLUSIVE, anything else is FAIL, and unproven coverage is
// INCONCLUSIVE. An empty phase list can never be a PASS: a run that recorded nothing is unknown.
function stateVerdict(phase) {
  // A FAIL occurrence OUTRANKS the phase row: the row is the parent's aggregate, so a member that
  // recorded a failure is a failure even when that row reads 3 (an admission abort) or 0.
  if (Array.isArray(phase.occurrences) && phase.occurrences.some((row) => row.verdict === 'FAIL')) return 'FAIL';
  if (phase.status !== 0) return phase.status === 3 ? 'INCONCLUSIVE' : 'FAIL';
  // UNKNOWN/INCONCLUSIVE occurrence rows mean no test verdict was reached.
  if (!phaseHasProvenance(phase.occurrences)) return 'INCONCLUSIVE';
  return phase.occurrences.every((row) => row.verdict === 'PASS') ? 'PASS' : 'INCONCLUSIVE';
}

function deriveVerdict(phases, coverageComplete) {
  if (!Array.isArray(phases) || phases.length === 0) return 'INCONCLUSIVE';
  const verdicts = phases.map(stateVerdict);
  if (verdicts.includes('FAIL')) return 'FAIL';
  if (verdicts.includes('INCONCLUSIVE') || !coverageComplete) return 'INCONCLUSIVE';
  return 'PASS';
}

// The run's own status is an INPUT, never a way to soften the derivation: 1 stays FAIL and 3
// stays INCONCLUSIVE, and a supplied 0 can never raise a proven-non-PASS derivation to PASS.
function escalateVerdict(derived, overallStatus) {
  if (derived === 'FAIL' || overallStatus === 1) return 'FAIL';
  if (derived === 'INCONCLUSIVE' || overallStatus === 3) return 'INCONCLUSIVE';
  return 'PASS';
}

// --- coverage -----------------------------------------------------------------

function readCoverageReport(file, context) {
  const { path: coveragePath, bytes } = readFileBytes(file, 'coverage');
  let report;
  try { report = JSON.parse(bytes.toString('utf8')); }
  catch (error) { fail('coverage-corrupt', `coverage report ${coveragePath} is not JSON`); }
  if (!isObject(report)) fail('coverage-shape', 'coverage report must be an object');
  if (report.coverageStatus !== 'COMPLETE' && report.coverageStatus !== 'UNKNOWN') {
    fail('coverage-status', `coverage report status ${String(report.coverageStatus)} is not a known status`);
  }
  if (report.tree !== context.tree) fail('coverage-tree', 'coverage report tree does not match the checked-out tree');
  if (report.planDigest !== context.planDigest) fail('coverage-plan-digest', 'coverage report plan digest does not match the plan bytes');
  if (report.planPath !== context.planPath) fail('coverage-plan-path', 'coverage report plan path does not match the plan');
  if (!sameStringSet(report.invocationDirs || [], context.invocationDirs)) {
    fail('coverage-invocations', 'coverage report invocation directories do not match the run');
  }
  return { path: coveragePath, bytes, report };
}

function accountingRecord(accounting) {
  exactKeys(accounting, ACCOUNTING_KEYS, 'accounting-shape');
  // An UNKNOWN is kept as unknown: null is a legal value here, and a record that says
  // "unavailable" must not carry a fabricated count. The verdict rules, not this shape check,
  // decide whether an unknown can be a PASS (it cannot).
  if (accounting.contract !== 2) fail('accounting-contract', 'accounting contract is not 2');
  if (accounting.unit !== 'logical-file') fail('accounting-unit', 'accounting unit is not logical-file');
  for (const key of ['required', 'covered', 'missing']) {
    if (accounting[key] !== null && (!Number.isInteger(accounting[key]) || accounting[key] < 0)) {
      fail('accounting-count', `accounting.${key} must be a non-negative integer or null`);
    }
  }
  for (const key of ['byVerdict', 'cacheDecisions']) {
    const value = accounting[key];
    if (value === null) continue;
    if (!isObject(value)) fail('accounting-map', `accounting.${key} must be an object or null`);
    for (const [name, count] of Object.entries(value)) {
      if (!Number.isInteger(count) || count < 0) fail('accounting-map', `accounting.${key}.${name} must be a non-negative integer`);
    }
  }
  if (accounting.evidence !== 'validated' && accounting.evidence !== 'unavailable') {
    fail('accounting-evidence', `accounting evidence ${String(accounting.evidence)} is not validated or unavailable`);
  }
  if (accounting.evidence === 'unavailable'
    && [accounting.required, accounting.covered, accounting.missing, accounting.byVerdict, accounting.cacheDecisions]
      .some((value) => value !== null)) {
    fail('accounting-unavailable', 'an unavailable accounting record must keep every count unknown');
  }
  return accounting;
}

// --- publish ------------------------------------------------------------------

function normalizeOptions(options) {
  exactKeys(options, PUBLISH_KEYS, 'options-shape');
  const repoRoot = canonicalRepoDirectory(options.repoRoot, 'repo-root').dir;
  const sourceRoot = canonicalRepoDirectory(options.sourceRoot, 'source-root').dir;
  if (typeof options.expectedOid !== 'string' || !OID_RE.test(options.expectedOid)) {
    fail('expected-oid', 'expectedOid must be a full, lowercase 40-character commit id');
  }
  if (typeof options.runId !== 'string' || !RUN_ID_RE.test(options.runId)) fail('run-id', 'runId is not a safe identifier');
  if (!Number.isInteger(options.overallStatus) || ![0, 1, 3].includes(options.overallStatus)) {
    fail('overall-status', 'overallStatus must be 0, 1 or 3');
  }
  if (!Array.isArray(options.invocationDirs) || options.invocationDirs.length === 0) {
    fail('invocations-empty', 'a certification-baseline record needs at least one invocation directory');
  }
  const invocationDirs = options.invocationDirs.map((dir, index) => canonicalDirectory(dir, `invocation-${index}`).dir);
  if (new Set(invocationDirs).size !== invocationDirs.length) fail('invocations-duplicate', 'invocation directories must be distinct');
  return {
    repoRoot,
    sourceRoot,
    expectedOid: options.expectedOid,
    planPath: absoluteText(options.planPath, 'plan'),
    coveragePath: absoluteText(options.coveragePath, 'coverage'),
    occurrencesPath: absoluteText(options.occurrencesPath, 'occurrences'),
    phaseSummaryPath: absoluteText(options.phaseSummaryPath, 'phase-summary'),
    invocationDirs,
    overallStatus: options.overallStatus,
    outputDir: options.outputDir,
    runId: options.runId,
  };
}

function fsyncDirectory(directory) {
  // Explicit directory fsync: the record's NAME has to be durable, not just its bytes. An
  // error here is an unknown publication and is surfaced, never swallowed.
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function publishFinalReceipt(options) {
  const opts = normalizeOptions(options);
  const output = canonicalDirectory(opts.outputDir, 'output-dir');
  const evidenceParent = canonicalDirectory(path.dirname(output.dir), 'evidence-parent');
  // Every input path lives under the ONE explicit durable evidence parent this run was given
  // (the plan is that parent's own entry beside the node-evidence directory, so it is inside
  // the parent and deliberately not inside outputDir). Invocation directories are already
  // canonical here; the plan and coverage paths are re-checked below, once the realpath is
  // known, so a symlinked input cannot pass the containment test on its unresolved spelling.
  for (const dir of opts.invocationDirs) requireInside(output.dir, dir, 'invocation');

  // Actual git identity, re-derived here: HEAD must BE the commit the caller named and the
  // plan was built for, and the workspace tree must be the one the coverage report measured.
  const headOid = gitText(['rev-parse', '--verify', 'HEAD^{commit}'], opts.repoRoot, 'head');
  if (headOid !== opts.expectedOid) fail('candidate-mismatch', `HEAD ${headOid} is not the certified commit ${opts.expectedOid}`);
  const tree = gitText(['rev-parse', '--verify', 'HEAD^{tree}'], opts.repoRoot, 'tree');
  if (!OID_RE.test(tree)) fail('tree-invalid', 'could not resolve the workspace tree');

  // The plan is re-read, re-validated, and independently REBUILT: buildBaselinePlan runs the
  // planner's own candidate assertion (clean tracked tree, no untracked test/executable
  // input) and must produce the same obligation identity, so a tree that moved after the run
  // -- or a plan file that no longer describes this commit -- is refused rather than receipted.
  const plan = readFileBytes(opts.planPath, 'plan');
  requireInside(evidenceParent.dir, plan.path, 'plan');
  const planDigest = sha256(plan.bytes);
  let planObject;
  try { planObject = require('./test-plan-consumer').loadExecutionPlan(plan.path); }
  catch (error) { fail('plan-invalid', `plan ${plan.path} did not validate: ${error && error.message}`); }
  if (!isObject(planObject.snapshot) || planObject.snapshot.mode !== MODE) fail('plan-mode', 'plan is not a baseline plan');
  if (planObject.snapshot.target !== opts.expectedOid) fail('plan-target', 'plan target is not the certified commit');
  let rebuilt;
  try {
    rebuilt = require('./test-plan').buildBaselinePlan({ root: opts.repoRoot, target: opts.expectedOid });
  } catch (error) {
    fail('candidate-unclean', `baseline candidate is no longer clean: ${error && error.message}`);
  }
  if (canonicalJson(planIdentity(rebuilt)) !== canonicalJson(planIdentity(planObject))) {
    fail('plan-drift', 'the persisted plan no longer describes this checkout');
  }

  const coverage = readCoverageReport(opts.coveragePath, {
    tree, planDigest, planPath: plan.path, invocationDirs: opts.invocationDirs,
  });
  requireInside(output.dir, coverage.path, 'coverage');
  const coverageApi = require('./test-gate-coverage');
  let reconciled = null;
  try {
    reconciled = coverageApi.reconcileGateCoverage({
      invocationDirs: opts.invocationDirs, repoRoot: opts.repoRoot, tree, planPath: plan.path,
    });
  } catch (error) { reconciled = null; }
  const accounting = accountingRecord(coverageApi.collectGateFileAccounting({
    invocationDirs: opts.invocationDirs, repoRoot: opts.repoRoot, tree, planPath: plan.path,
  }));
  const reportComplete = coverage.report.coverageStatus === 'COMPLETE';
  if (reportComplete && reconciled === null) {
    fail('coverage-reconciliation', 'the coverage report claims COMPLETE but reconciliation failed');
  }
  if (reportComplete && !sameStringSet(coverage.report.coveredFiles || [], reconciled.coveredFiles)) {
    fail('coverage-drift', 'the coverage report no longer matches the producer receipts');
  }
  if (reportComplete && !sameStringSet(coverage.report.requiredFiles || [], reconciled.requiredFiles)) {
    fail('coverage-drift', 'the coverage report obligation set no longer matches the plan');
  }
  if (reportComplete && (coverage.report.missingFiles || []).length !== 0) {
    fail('coverage-missing', 'a COMPLETE coverage report cannot carry missing files');
  }
  const required = Array.isArray(coverage.report.requiredFiles) ? coverage.report.requiredFiles : null;
  const covered = Array.isArray(coverage.report.coveredFiles) ? coverage.report.coveredFiles : null;
  const missing = Array.isArray(coverage.report.missingFiles) ? coverage.report.missingFiles : null;
  // Unknown stays unknown: a list the run could not reconcile is null, never 0.
  const coverageCounts = {
    requiredFiles: required === null ? null : required.length,
    coveredFiles: covered === null ? null : covered.length,
    missingFiles: missing === null ? null : missing.length,
    accounting,
  };
  // Coverage is only COMPLETE when the report says so, the independent re-run agrees, AND the
  // counts cohere with the accounting walk that produced them -- the SAME predicate the reader
  // applies, so the writer and the reader can never disagree about a PASS.
  const coverageComplete = reportComplete && reconciled !== null && reconciled.missingFiles.length === 0
    && coverageProven(coverageCounts);

  const summary = readPhaseSummary(opts.phaseSummaryPath);
  if (!sameStringSet(summary.invocationDirs, opts.invocationDirs)) {
    fail('phase-summary-invocations', 'phase summary invocation directories do not match the run');
  }
  const phases = buildPhases(summary, readOccurrences(opts.occurrencesPath));
  // A record with no phase row proves nothing, and the reader refuses one: refuse it HERE too,
  // so an unreadable record is never published in the first place.
  if (phases.length === 0) fail('phases-empty', 'the run recorded no phase, so no final record can be published');

  // The record's verdict is the run's own status ESCALATED by what the phase list proves: a
  // supplied 0 can never hide a phase FAIL or a not-run/unknown phase, and an unproven
  // occurrence or an unproven coverage reconciliation is INCONCLUSIVE, never PASS. A real
  // failure is never downgraded.
  const verdict = escalateVerdict(deriveVerdict(phases, coverageComplete), opts.overallStatus);

  // The bin directory is RESOLVED, never spelled: the OSS export renames it to
  // `tools/`, so a literal `sourceRoot/bin` would hash a path the exported tree does not have.
  let sourceBinDir;
  try { sourceBinDir = resolveBinDir(__dirname, { root: opts.sourceRoot }); }
  catch (error) { fail('producer-source-unresolvable', `could not resolve the gate source directory under ${opts.sourceRoot}`); }
  const sourceBytes = (name) => {
    try { return fs.readFileSync(path.join(sourceBinDir, name)); }
    catch (error) { fail('producer-source-unreadable', `could not read the gate source ${name}`); }
  };
  const producer = {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    gateSha256: sha256(sourceBytes('test-gate.sh')),
    summarySha256: sha256(sourceBytes('lib-test-gate-summary.sh')),
    plannerSha256: sha256(sourceBytes('test-plan.js')),
  };

  const record = {
    contract: CONTRACT,
    kind: KIND,
    runId: opts.runId,
    oid: headOid,
    tree,
    mode: MODE,
    planPath: plan.path,
    planDigest,
    coveragePath: coverage.path,
    coverageDigest: sha256(coverage.bytes),
    coverage: coverageCounts,
    phases,
    producer,
    verdict,
  };
  record.digest = recordDigest(record);

  const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
  if (bytes.length > MAX_RECORD_BYTES) fail('record-too-large', `final receipt would be ${bytes.length} bytes`);
  const finalPath = path.join(output.dir, FINAL_FILE);
  // No overwrite, ever -- not even with identical bytes: a repeated publication is a typed
  // refusal, because a second record for the same directory would mean two runs claim it.
  const created = viaReceiptPrimitive(() => writeExclusivePrivateFile(finalPath, bytes, { label: 'final-receipt' }), 'final-receipt');
  try {
    fsyncDirectory(output.dir);
  } catch (error) {
    fail('final-receipt-fsync-failed', `could not fsync ${output.dir}: ${error && error.message}`);
  }
  // Two DISTINCT digests, and both are checked. verifyPublishedBytes returns the sha256 of the
  // EXACT serialized bytes on disk (pretty JSON, digest field included), so it is compared to
  // sha256 of those bytes -- never to the canonical record digest, which excludes the digest
  // field and is a different value by construction. The canonical digest is then validated by
  // reading the published file back through the same reader every consumer uses.
  const publishedDigest = viaReceiptPrimitive(() => verifyPublishedBytes(finalPath, bytes, created, { label: 'final-receipt' }), 'final-receipt');
  if (publishedDigest !== sha256(bytes)) fail('final-receipt-bytes-digest', 'published bytes do not hash to the serialized record');
  const reread = readFinalReceipt(finalPath, record.digest);
  if (reread.digest !== record.digest) fail('final-receipt-digest', 'published bytes do not carry the canonical record digest');
  // The destination directory must still be the SAME inode it was when the inputs were read.
  viaReceiptPrimitive(() => assertSameDirectory(output.dir, output.stat, { label: 'output-dir' }), 'output-dir');
  return { path: finalPath, digest: record.digest, record };
}

// --- read ---------------------------------------------------------------------

function assertRecordShape(record) {
  exactKeys(record, RECORD_KEYS, 'record-shape');
  if (record.contract !== CONTRACT) fail('record-contract', 'record contract is not 1');
  if (record.kind !== KIND) fail('record-kind', 'record kind is not gate-final');
  if (record.mode !== MODE) fail('record-mode', 'record mode is not baseline');
  if (typeof record.runId !== 'string' || !RUN_ID_RE.test(record.runId)) fail('record-run-id', 'record runId is invalid');
  if (typeof record.oid !== 'string' || !OID_RE.test(record.oid)) fail('record-oid', 'record oid is invalid');
  if (typeof record.tree !== 'string' || !OID_RE.test(record.tree)) fail('record-tree', 'record tree is invalid');
  absoluteText(record.planPath, 'record-plan');
  absoluteText(record.coveragePath, 'record-coverage');
  if (!HASH_RE.test(record.planDigest || '')) fail('record-plan-digest', 'record planDigest is invalid');
  if (!HASH_RE.test(record.coverageDigest || '')) fail('record-coverage-digest', 'record coverageDigest is invalid');
  exactKeys(record.coverage, ['requiredFiles', 'coveredFiles', 'missingFiles', 'accounting'], 'record-coverage-shape');
  // An unknown coverage count is null, never 0: 0 is a MEASURED empty set and the two must not
  // be conflated by a reader that only accepts integers.
  for (const key of ['requiredFiles', 'coveredFiles', 'missingFiles']) {
    if (record.coverage[key] !== null && (!Number.isInteger(record.coverage[key]) || record.coverage[key] < 0)) {
      fail('record-coverage-shape', `coverage.${key} must be a non-negative count or null`);
    }
  }
  accountingRecord(record.coverage.accounting);
  if (!Array.isArray(record.phases)) fail('record-phases', 'record phases must be an array');
  // A run that recorded no phase at all proves nothing: an empty phase list can never be passed
  // off as a clean run.
  if (record.phases.length === 0) fail('record-phases-empty', 'record phases must not be empty');
  for (const phase of record.phases) {
    exactKeys(phase, ['name', 'status', 'seconds', 'occurrences'], 'record-phase-shape');
    if (typeof phase.name !== 'string' || !PHASE_NAME_RE.test(phase.name)) fail('record-phase-name', `invalid phase name ${String(phase.name)}`);
    if (!Number.isInteger(phase.status) || phase.status < 0 || phase.status > 255) fail('record-phase-status', `${phase.name}: invalid status`);
    if (phase.seconds !== null && (!Number.isInteger(phase.seconds) || phase.seconds < 0 || phase.seconds > 2147483647)) {
      fail('record-phase-seconds', `${phase.name}: invalid seconds`);
    }
    if (!Array.isArray(phase.occurrences)) fail('record-occurrences', `${phase.name}: occurrences must be an array`);
    for (const occurrence of phase.occurrences) {
      exactKeys(occurrence, OCCURRENCE_KEYS, 'record-occurrence-shape');
      for (const key of OCCURRENCE_KEYS.slice(1, 4)) {
        if (occurrence[key] !== null && !HASH_RE.test(occurrence[key])) fail('record-occurrence-hash', `${phase.name}: ${key} is not a digest or null`);
      }
      if (!OCCURRENCE_VERDICTS.has(occurrence.verdict)) fail('record-occurrence-verdict', `${phase.name}: occurrence verdict ${String(occurrence.verdict)} is not a known verdict`);
      if (occurrence.overridden !== null && typeof occurrence.overridden !== 'boolean') fail('record-occurrence-override', `${phase.name}: overridden is not a boolean or null`);
    }
  }
  exactKeys(record.producer, PRODUCER_KEYS, 'record-producer-shape');
  for (const key of ['nodeVersion', 'platform', 'arch']) {
    if (typeof record.producer[key] !== 'string' || record.producer[key].length === 0 || CONTROL_RE.test(record.producer[key])) {
      fail('record-producer-shape', `producer.${key} is missing or unsafe`);
    }
  }
  for (const key of ['gateSha256', 'summarySha256', 'plannerSha256']) {
    if (!HASH_RE.test(record.producer[key] || '')) fail('record-producer-hash', `producer.${key} is not a sha256`);
  }
  if (!VERDICTS.has(record.verdict)) fail('record-verdict', 'record verdict is not PASS, FAIL or INCONCLUSIVE');
  if (!HASH_RE.test(record.digest || '')) fail('record-digest', 'record digest is missing');
  return record;
}

const VERDICT_RANK = Object.freeze({ PASS: 0, INCONCLUSIVE: 1, FAIL: 2 });

// Coverage is PROVEN only when the counts are known, nothing is missing, every count agrees with
// the accounting walk it came from, and that walk itself validated with its own known counts. An
// unknown stays legal on a non-PASS record (see assertRecordConsistency).
function coverageProven(coverage) {
  const { requiredFiles: required, coveredFiles: covered, missingFiles: missing, accounting } = coverage;
  if (!Number.isInteger(required) || !Number.isInteger(covered)) return false;
  // covered >= required: the run may have executed MORE files than the obligation set (a broad
  // lane, a changed lane), never fewer.
  if (required < 0 || covered < required || missing !== 0) return false;
  if (accounting.evidence !== 'validated') return false;
  if (accounting.required !== required || accounting.covered !== covered || accounting.missing !== missing) return false;
  if (accounting.byVerdict === null || accounting.cacheDecisions === null) return false;
  for (const verdict of ACCOUNTING_VERDICTS) {
    if (!Number.isInteger(accounting.byVerdict[verdict]) || accounting.byVerdict[verdict] < 0) return false;
  }
  return true;
}

// Consistency: the claimed verdict must not be SOFTER than what the record's own rows derive. A
// record may be stricter (a host fault or admission abort escalates the run without touching a
// row), but a claimed INCONCLUSIVE with a FAIL row -- or a claimed PASS with a failure, a not-run
// phase, a failed/unproven occurrence or unproven coverage -- is refused.
function assertRecordConsistency(record) {
  const derived = deriveVerdict(record.phases, coverageProven(record.coverage));
  if (VERDICT_RANK[record.verdict] < VERDICT_RANK[derived]) {
    fail('record-verdict-inconsistent', `record claims ${record.verdict} but its own rows derive ${derived}`);
  }
  return record;
}

// Read WITHOUT the checkout: the record is a self-contained file, so a reader after the tree
// it describes is gone still validates its shape, its canonical digest, and (when supplied)
// the caller's expected digest -- never a re-derivation from a repository that may not exist.
function readFinalReceipt(file, expectedDigest) {
  const target = absoluteText(file, 'receipt-path');
  let stat;
  try { stat = fs.lstatSync(target); }
  catch (error) { fail('receipt-missing', `final receipt ${target} is not readable`); }
  if (stat.isSymbolicLink() || !stat.isFile()) fail('receipt-not-a-file', `final receipt ${target} is not a regular file`);
  if ((stat.mode & 0o777) !== 0o600) fail('receipt-not-private', `final receipt ${target} is not 0600`);
  if (selfUid() !== null && stat.uid !== selfUid()) fail('receipt-not-owned', `final receipt ${target} is not owned by this user`);
  if (stat.size === 0 || stat.size > MAX_RECORD_BYTES) fail('receipt-size', `final receipt ${target} has an out-of-bounds size`);
  let record;
  try { record = JSON.parse(fs.readFileSync(target, 'utf8')); }
  catch (error) { fail('receipt-corrupt', `final receipt ${target} is not JSON`); }
  assertRecordShape(record);
  assertRecordConsistency(record);
  const digest = recordDigest(record);
  if (digest !== record.digest) fail('receipt-digest', 'final receipt digest does not match its canonical bytes');
  if (expectedDigest !== undefined && expectedDigest !== null) {
    if (typeof expectedDigest !== 'string' || !HASH_RE.test(expectedDigest)) fail('receipt-expected-digest', 'expectedDigest is not a sha256');
    if (expectedDigest !== digest) fail('receipt-expected-digest-mismatch', 'final receipt does not carry the expected digest');
  }
  return record;
}

// --- CLI ----------------------------------------------------------------------

const CLI_FLAGS = Object.freeze({
  publish: Object.freeze({
    '--repo-root': 'repoRoot', '--source-root': 'sourceRoot', '--expected-oid': 'expectedOid',
    '--plan': 'planPath', '--coverage': 'coveragePath', '--occurrences': 'occurrencesPath',
    '--phase-summary': 'phaseSummaryPath', '--output-dir': 'outputDir', '--run-id': 'runId',
    // The gate ALWAYS passes this flag (finalize_gate_receipt), so a missing mapping would make
    // every publish fail argument parsing.
    '--overall-status': 'overallStatus',
    '--invocation-dir': 'invocationDirs',
  }),
  read: Object.freeze({ '--path': 'path', '--digest': 'digest' }),
});

function parseCliArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== 'string') fail('cli-arguments', 'expected a command');
  const command = argv[0];
  const flags = CLI_FLAGS[command];
  if (!flags) fail('cli-arguments', `unknown command ${command}`);
  const options = { invocationDirs: [] };
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    const key = typeof flag === 'string' ? flags[flag] : undefined;
    if (!key) fail('cli-arguments', `unknown argument ${String(flag)}`);
    const value = argv[index + 1];
    if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) fail('cli-arguments', `${flag} needs a value`);
    index += 1;
    if (key === 'invocationDirs') options.invocationDirs.push(value);
    else {
      if (options[key] !== undefined) fail('cli-arguments', `${flag} was given twice`);
      options[key] = value;
    }
  }
  return { command, options };
}

const VERDICT_FOR_STATUS = Object.freeze({ 0: 'PASS', 1: 'FAIL', 3: 'INCONCLUSIVE' });

// Exit 0 only when a record was durably published AND that record's verdict is the run's own
// verdict. A refusal, or a record STRICTER than the run's own status (an unproven phase or an
// unproven coverage reconciliation), exits 3 so the caller latches INCONCLUSIVE -- there is no
// path from "could not prove it" to PASS.
function runCli(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const write = (stream, text) => { try { stream.write(text); } catch { /* an unwritable stream never changes the verdict */ } };
  let parsed;
  try { parsed = parseCliArgs(argv); }
  catch (error) { write(stderr, `[test-gate-final-receipt] ${error.message}\n`); return 3; }
  if (parsed.command === 'read') {
    if (parsed.options.path === undefined) { write(stderr, '[test-gate-final-receipt] read needs --path\n'); return 3; }
    try {
      const record = readFinalReceipt(parsed.options.path, parsed.options.digest);
      write(stdout, `${JSON.stringify(record)}\n`);
      return 0;
    } catch (error) { write(stderr, `[test-gate-final-receipt] ${error.message}\n`); return 3; }
  }
  // The status is the run's own word: exactly 0, 1 or 3, never a coerced or padded value.
  if (!/^[013]$/.test(parsed.options.overallStatus || '')) {
    write(stderr, '[test-gate-final-receipt] publish needs --overall-status 0|1|3\n');
    return 3;
  }
  const status = Number(parsed.options.overallStatus);
  try {
    const published = publishFinalReceipt({
      repoRoot: parsed.options.repoRoot,
      sourceRoot: parsed.options.sourceRoot,
      expectedOid: parsed.options.expectedOid,
      planPath: parsed.options.planPath,
      coveragePath: parsed.options.coveragePath,
      occurrencesPath: parsed.options.occurrencesPath,
      phaseSummaryPath: parsed.options.phaseSummaryPath,
      invocationDirs: parsed.options.invocationDirs,
      overallStatus: status,
      outputDir: parsed.options.outputDir,
      runId: parsed.options.runId,
    });
    write(stdout, `${published.path}\n`);
    return published.record.verdict === VERDICT_FOR_STATUS[status] ? 0 : 3;
  } catch (error) {
    write(stderr, `[test-gate-final-receipt] ${error && error.message ? error.message : 'publication failed'}\n`);
    return 3;
  }
}

module.exports = {
  CONTRACT,
  KIND,
  MODE,
  FINAL_FILE,
  MAX_RECORD_BYTES,
  FinalReceiptError,
  canonicalJson,
  recordDigest,
  publishFinalReceipt,
  readFinalReceipt,
  runCli,
};

if (require.main === module) process.exitCode = runCli(process.argv.slice(2));
