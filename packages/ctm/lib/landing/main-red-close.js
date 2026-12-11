'use strict';
// Lane fleet-unstick-2: the land-first verifier's own
// main-red closure.
//
// `merge-first.js#settleCulprit` writes one main-red record per NEW identity on every held FAIL
// (`auto-revert.recordVerifierMainRed` → `queue.recordMainRed`), and the comment there says "lane
// fleet-unstick owns closing these on a later green". Nothing did: the pre-existing closer
// (`triage.closeMainRedOnPass` / `triage.mainRedCloseDecision`) is wired only into the singleton and
// batch PASS paths, which do not run under LAND_FIRST, and it only ever matched a record whose `file`
// was a RAW lint command. So records sitting in `.git/landing/main-red/` were verifier
// records nothing could ever retire, and `land status` reported a red main forever.
//
// This module is the missing half, keyed on the record's OWN identity — never on a whole-run verdict.
// A verifier run of main is usually a FAIL (main has been red since <sha>), so "close on PASS"
// would close nothing; the rule has to be per identity:
//
//   test  `<kind>\0\0<repo-relative file>`   close iff the file RAN in this run and its final verdict is
//                                            PASS. Absent, FLAKY, QUARANTINED, SKIPPED, CACHED and
//                                            INCONCLUSIVE all stay open — none of them is a measurement
//                                            of this run's green main.
//   lint  `lint\0<phase>\0<cmd>`             close iff the phase ran GREEN in this run AND its
//                                            `[lint-parallel] PASS <cmd>` row is in that phase's block.
//                                            The phase is load-bearing: one command string is run by
//                                            two projects (`ctm-lint` and `memda-lint` both run
//                                            `node ../bin/*-lint.js`), so a raw-command match (what
//                                            `mainRedCloseDecision` does) can close a red ctm-lint on
//                                            a green memda-lint — the incident `lint-cache.js`
//                                            documents.
//   phase `phase\0<p>\0<p>`                  close iff phase `<p>` ran GREEN in this run.
//   raw   `<cmd>` (no NUL)                   the legacy spelling: unchanged behaviour — close iff the
//                                            run printed `[lint-parallel] PASS <cmd>`, and nothing else.
//
// `CACHED` deserves a note, because it is the one judgement call here: a cached row is a PASS a past run
// measured and the runner replayed. It is green for the same file CONTENT, but it is not this run
// executing the file on the verified tree, and the brief for this change is explicit — the file must
// have RAN. A cached row therefore leaves the record open; the next run that really runs the file
// closes it. That is the conservative direction (a red stays visible one run longer, never closes on
// evidence this run did not produce).
//
// EVIDENCE SOURCES, and why these two:
//   * the run's node-evidence root (`<landing>/evidence/<job id>/node-evidence.*/<phase>/result.json`,
//     `.ctm.json:9` — the gate writes it under `--evidence-root .../landing/evidence/$LAND_JOB`): the
//     runner's STRUCTURED receipt (`tests: [{ file, verdict, ... }]`), the same shape `warm.js`
//     `readRunResults` reads. It is the only artifact that names the test FILES a run executed and
//     their verdicts; the gate's own `--selection-out` record carries counts, not a file list.
//   * the run's gate log: phase verdicts (`[test-gate] PASS|FAIL <phase>`) and per-command lint rows
//     (`[lint-parallel] PASS|FAIL <cmd>`). An identity still has to have EXECUTED, which the
//     per-command row proves and a phase status alone does not — so the per-command rule below
//     IS the rule, and the coarser phase-green rule is not needed for lints.
//
// Nothing here is blanket: an identity the run did not execute is never closed, and an identity the run
// FAILED is never closed even when it was also recorded red by this same run (the caller runs this
// BEFORE `settleCulprit` records the new reds, and the FAILED sets below are the second guard).

const path = require('node:path');
const fs = require('node:fs');

const failureIdentity = require('./failure-identity');
const { resolveAgentDir } = require('@memda/shared/repo-root');

const fsp = fs.promises;

// The layout root and the two directories the OSS export MOVES (the same derivation
// `failure-identity.js` / `train.js` use — never a spelled project name).
const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const relDir = (absolute) => path.relative(LAYOUT_ROOT, absolute).split(path.sep).join('/');
const CTM_DIR = relDir(path.resolve(__dirname, '..', '..'));
const AGENT_DIR = relDir(resolveAgentDir(__dirname, { root: LAYOUT_ROOT }));

// The phase directory -> the project directory its receipt's `tests[].file` paths are relative to. The
// lint phases come from `failure-identity.PHASE_PROJECT` (the ONE table for "which directory does this
// phase run in"); the node test phases are this module's own, derived from `tools/test-gate.sh`'s phase
// list (`is_node_phase_name`) and `train.js`'s ROOT_PHASES. A phase this table does not know contributes
// no facts — its records stay OPEN, which is the safe direction.
const PHASE_DIR = Object.freeze({
  ...failureIdentity.PHASE_PROJECT,
  'ctm-unit': CTM_DIR,
  'ctm-changed': CTM_DIR,
  'ctm-full': CTM_DIR,
  'ctm-selected': CTM_DIR,
  'memda-unit': AGENT_DIR,
  'memda-changed': AGENT_DIR,
  'memda-full': AGENT_DIR,
  'memda-selected': AGENT_DIR,
  'create-memda-unit': 'create-memda',
  'create-memda-selected': 'create-memda',
  shared: 'shared',
  'shared-storage-selected': 'shared',
  'release-contracts': '.',
  'test-substrate': '.',
  'root-selected': '.',
  'root-full': '.',
});

// The gate's own phase header (tools/test-gate.sh:1414/1544/1618) — train.js spells the same regex.
const PHASE_HEADER = /^\[test-gate\]\s+>>>\s+(\S+)\s*$/;
// `[test-gate] PASS  <phase> (…)` / `[test-gate] FAIL  <phase> (exit 1, …)`.
const PHASE_VERDICT = /^\[test-gate\]\s+(PASS|FAIL)\s+(\S+)(?:\s|$)/;
// `[lint-parallel] PASS|FAIL <cmd> [(<N>ms)]` at column 0 — train.js's LINT_ROW, read for both verdicts.
const LINT_ROW = /^\[lint-parallel\]\s+(PASS|FAIL)\s+(.*?)(?:\s+\(\d+ms\))?\s*$/;

/**
 * The facts ONE run's gate log carries, PURE (no fs, no clock, no process).
 *
 * The phase tracker is the gate's own `>>> <phase>` header: the gate writes a phase's transcript
 * verbatim after its header (verified contiguous on real logs, including the parallel G0 group), so a
 * `[lint-parallel]` row belongs to the most recent header. A row printed with NO header at all is kept
 * under the empty phase — never dropped, and never attributed to a phase it did not run in.
 *
 * @param {string} logText
 * @returns {{greenPhases: Set<string>, failedPhases: Set<string>, passedInPhase: Map<string, Set<string>>,
 *   failedInPhase: Map<string, Set<string>>, passLineByCmd: Map<string, string>}}
 */
function lintFactsFromLog(logText) {
  const greenPhases = new Set();
  const failedPhases = new Set();
  const passedInPhase = new Map();
  const failedInPhase = new Map();
  const passLineByCmd = new Map();
  let phase = null;
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    const header = PHASE_HEADER.exec(line);
    if (header) { phase = header[1]; continue; }
    const verdict = PHASE_VERDICT.exec(line);
    if (verdict) {
      (verdict[1] === 'PASS' ? greenPhases : failedPhases).add(verdict[2]);
      continue;
    }
    const row = LINT_ROW.exec(line);
    if (!row) continue;
    const cmd = row[2].trim();
    if (!cmd) continue;
    const key = phase === null ? '' : phase;
    const bag = row[1] === 'PASS' ? passedInPhase : failedInPhase;
    if (!bag.has(key)) bag.set(key, new Set());
    bag.get(key).add(cmd);
    if (row[1] === 'PASS' && !passLineByCmd.has(cmd)) passLineByCmd.set(cmd, line.trim());
  }
  return { greenPhases, failedPhases, passedInPhase, failedInPhase, passLineByCmd };
}

// A `Set` from a caller's collection (a `Set`, an array, or nothing). Pure.
function asSet(value) {
  if (value instanceof Set) return value;
  return new Set(Array.isArray(value) ? value : []);
}

// A `Map<phase, Set<cmd>>` from a caller's map of sets (or plain arrays). Pure.
function asMapOfSets(value) {
  if (!(value instanceof Map)) return new Map();
  const out = new Map();
  for (const [key, inner] of value) out.set(key, asSet(inner));
  return out;
}

// The evidence string for one closed record, or `null` when this run did not prove it green. PURE.
function closeEvidenceFor(file, identity, run) {
  const phaseFailed = (phase) => run.failedPhases.has(phase);
  const phaseGreen = (phase) => run.greenPhases.has(phase) && !run.failedPhases.has(phase);
  if (!identity) {
    // The legacy raw spelling — `main-red-close` keeps `triage.mainRedCloseDecision`'s rule verbatim.
    return run.passLineByCmd.has(file) ? run.passLineByCmd.get(file) : null;
  }
  if (identity.kind === 'test') {
    const key = identity.key;
    if (!key || run.failedTestFiles.has(key)) return null;
    if (!run.ranTestFiles.has(key) || !run.passedTestFiles.has(key)) return null;
    return `test PASS ${key}`;
  }
  if (identity.kind === 'lint') {
    const { phase, key } = identity;
    if (!phase || !key) return null;
    if (phaseFailed(phase)) return null;
    const passed = run.passedInPhase.get(phase);
    if (!passed || !passed.has(key)) return null;
    // The phase must also be GREEN: a per-command PASS row inside a phase the gate then reported FAIL
    // is not a green main (a later command in the same chain failed).
    if (!phaseGreen(phase)) return null;
    return run.passLineByCmd.get(key) || `[lint-parallel] PASS ${key} (${phase})`;
  }
  if (identity.kind === 'phase') {
    const p = identity.phase;
    if (!p || p !== identity.key) return null;
    if (!phaseGreen(p)) return null;
    return `[test-gate] PASS ${p}`;
  }
  return null;
}

/**
 * PURE (no fs, no clock, no process): which open records THIS run proved green, and which it did not.
 * The rule is evidence-only and asymmetric — an identity the run did not execute stays OPEN, and
 * absence is never a close (a phase the plan did not select, or a file the fail-fast cut skipped, says
 * nothing about main).
 *
 * @param {{records?: Array<{file: string}>, run?: object}} input
 *   `run`: `{failedTestFiles, ranTestFiles, passedTestFiles, greenPhases, failedPhases, passedInPhase,
 *   failedInPhase, passLineByCmd}` — `runFactsFromLog` + `testFactsFrom...` supply every field; the
 *   test-only fields may be `Sets` or arrays, the lint maps `Map<phase, Set<cmd>>`.
 * @returns {{close: Array<{file: string, evidence: string}>, open: string[]}}
 */
function runMainRedCloseDecision({ records = [], run = {} } = {}) {
  const facts = {
    failedTestFiles: asSet(run.failedTestFiles),
    ranTestFiles: asSet(run.ranTestFiles),
    passedTestFiles: asSet(run.passedTestFiles),
    greenPhases: asSet(run.greenPhases),
    failedPhases: asSet(run.failedPhases),
    passedInPhase: asMapOfSets(run.passedInPhase),
    passLineByCmd: run.passLineByCmd instanceof Map ? run.passLineByCmd : new Map(),
  };
  const close = [];
  const open = [];
  for (const record of Array.isArray(records) ? records : []) {
    const file = record && typeof record.file === 'string' ? record.file.trim() : '';
    if (!file) continue;
    const evidence = closeEvidenceFor(file, failureIdentity.parseIdentityKey(file), facts);
    if (evidence) close.push({ file, evidence });
    else open.push(file);
  }
  return { close, open };
}

// --- the run's own artifacts (I/O) ------------------------------------------------------------------

function evidenceJobDir(root, jobId) {
  return path.join(root, 'evidence', String(jobId));
}

// The newest `node-evidence.*` child of a run's job directory. The gate mints it with `mktemp -d`, so
// its suffix is RANDOM, not time-ordered — the newest is chosen by mtime, never by name. `null` when
// the run left none (a phase that never started), which closes nothing.
async function newestNodeEvidence(jobDir) {
  let entries;
  try {
    entries = await fsp.readdir(jobDir, { withFileTypes: true });
  } catch (error) {
    /* expected: the run produced no evidence directory at all (a held/no-gate run) — no facts, no close */
    return null;
  }
  let newest = null;
  let newestMs = -Infinity;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('node-evidence.')) continue;
    const full = path.join(jobDir, entry.name);
    try {
      const stat = await fsp.stat(full);
      if (stat.mtimeMs >= newestMs) { newestMs = stat.mtimeMs; newest = full; }
    } catch (error) {
      /* expected: an entry that vanished between the readdir and the stat (the gate's own reaper) is
         skipped — one unreadable directory never changes the verdict of another */
    }
  }
  return newest;
}

// The runner's structured receipt for one phase, or `null` (missing, torn or unreadable is "no facts",
// never a wrong verdict — the same rule `warm.js#readRunResults` states).
async function readPhaseResult(file) {
  let receipt;
  try {
    receipt = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (error) {
    /* expected: no receipt for this phase (it did not run), or a torn one — unattributable, no facts */
    return null;
  }
  return receipt && Array.isArray(receipt.tests) ? receipt : null;
}

/**
 * The test-file facts ONE verifier run left: the repo-relative paths it RAN and the subset whose final
 * verdict is PASS. Never throws — an unreadable evidence root yields two empty sets, which closes
 * nothing.
 *
 * @param {string} root     the landing root (`<repo>/.git/landing`)
 * @param {string} jobId    the run's id (`verify-<target>-<tip12>`)
 * @returns {Promise<{passedTestFiles: Set<string>, ranTestFiles: Set<string>, failedTestFiles: Set<string>}>}
 */
async function testFactsFromRun(root, jobId) {
  const empty = { passedTestFiles: new Set(), ranTestFiles: new Set(), failedTestFiles: new Set() };
  if (!root || !jobId) return empty;
  const nodeRoot = await newestNodeEvidence(evidenceJobDir(root, jobId));
  if (!nodeRoot) return empty;
  let phases;
  try {
    phases = await fsp.readdir(nodeRoot, { withFileTypes: true });
  } catch (error) {
    /* expected: the evidence root vanished (another process cleaned it) — no facts, no close */
    return empty;
  }
  const passedTestFiles = new Set();
  const ranTestFiles = new Set();
  const failedTestFiles = new Set();
  for (const phase of phases) {
    if (!phase.isDirectory()) continue;
    const project = PHASE_DIR[phase.name];
    // A phase with no known project directory contributes nothing: its rows cannot be placed
    // repo-relative, and a wrong prefix would close the wrong record.
    if (project === undefined) continue;
    // eslint-disable-next-line no-await-in-loop -- one receipt per phase, in directory order
    const receipt = await readPhaseResult(path.join(nodeRoot, phase.name, 'result.json'));
    if (!receipt) continue;
    for (const row of receipt.tests) {
      if (!row || typeof row.file !== 'string' || !row.file) continue;
      const file = project === '.' ? row.file : `${project}/${row.file}`;
      ranTestFiles.add(file);
      if (row.verdict === 'PASS') passedTestFiles.add(file);
      else if (row.verdict === 'FAIL') failedTestFiles.add(file);
    }
  }
  return { passedTestFiles, ranTestFiles, failedTestFiles };
}

/**
 * Read the run's gate log (all of it, or from `fromByte` — `runVerifier`'s per-run offset, so an
 * earlier run's appended bytes are never this run's evidence). `null` when there is no readable log,
 * which closes nothing.
 */
async function readLogText(logPath, fromByte = 0) {
  if (!logPath) return null;
  try {
    // `fromByte` is a BYTE offset (`runVerifier`'s `startOffset` is a file size), so slice the buffer
    // before decoding — slicing the decoded string would misplace the cut after any multi-byte char.
    const bytes = await fsp.readFile(logPath);
    // Past EOF reads nothing (never the earlier runs' bytes), as `merge-first-tests#readLogText` does.
    const offset = Number.isInteger(fromByte) && fromByte > 0 ? Math.min(fromByte, bytes.length) : 0;
    return bytes.subarray(offset).toString('utf8');
  } catch (error) {
    /* REPORT: an unreadable log is "no facts", never a failed landing — nothing is closed on it */
    return null;
  }
}

/**
 * Close every open main-red record THIS run proved green. The I/O half: read the run's evidence root and
 * gate log, ask the pure rule, and move what it named through `queue.closeMainRed` (which stamps
 * `closedAt`/`closedBy`/`evidence` and moves the record out of `main-red/`). NEVER throws — a ledger
 * write is housekeeping, and a verifier run must not lose its verdict because a directory was
 * unreadable.
 *
 * `verdict` gates the whole thing: only a COMPLETED run (`PASS`/`FAIL`) closes anything. An
 * INCONCLUSIVE run reached no verdict about main, so it proves nothing; the caller passes the gate's
 * own verdict.
 *
 * @returns {Promise<Array<object>>} the closed records (possibly empty)
 */
async function closeMainRedAfterRun(root, { jobId = null, logPath = null, fromByte = 0, verdict = null, at = null } = {}) {
  try {
    return await closeMainRedAfterRunUnsafe(root, { jobId, logPath, fromByte, verdict, at });
  } catch (error) {
    /* REPORT: this runs inside the verifier loop; retiring the debt is housekeeping, so a held mutex,
       an unreadable directory or a full disk must never turn a verifier run into a runner error. */
    return [];
  }
}

async function closeMainRedAfterRunUnsafe(root, { jobId, logPath, fromByte, verdict, at }) {
  if (verdict !== 'PASS' && verdict !== 'FAIL') return [];
  if (!root || !jobId) return [];
  // Required lazily so this module can be loaded (and unit-tested purely) without the queue's writers.
  const queue = require('./queue');
  const records = await queue.listMainRed(root);
  if (!records.length) return [];
  const logText = await readLogText(logPath, fromByte);
  const run = {
    ...(logText === null
      ? { greenPhases: new Set(), failedPhases: new Set(), passedInPhase: new Map(), failedInPhase: new Map(), passLineByCmd: new Map() }
      : lintFactsFromLog(logText)),
    ...(await testFactsFromRun(root, jobId)),
  };
  const decision = runMainRedCloseDecision({ records, run });
  const closed = [];
  for (const entry of decision.close) {
    // eslint-disable-next-line no-await-in-loop -- one record per close, under the same mutex writer
    const record = await queue.closeMainRed(root, { file: entry.file, closedBy: jobId, evidence: entry.evidence, at });
    if (record) closed.push(record);
  }
  return closed;
}

module.exports = {
  PHASE_DIR,
  lintFactsFromLog,
  runMainRedCloseDecision,
  testFactsFromRun,
  closeMainRedAfterRun,
};
