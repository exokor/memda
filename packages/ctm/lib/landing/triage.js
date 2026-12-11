'use strict';
// "no new failures" — the base-rerun diagnosis, shared by the singleton runner (bin/land.js) and the
// batch runner (lib/landing/batch-runner.js), plus the pure decision every caller asks about it.
//
// (Chromium's with-patch / without-patch rule, already the singleton's `triageFailedJob`): a
// failure that reproduces WITHOUT the branch is not the branch's failure, it is a broken main. What
// this module adds is what happens next: when EVERY failing file also fails on base AND the gate ran
// every phase it planned, the train LANDS (`land_base_red`) and opens one main-red record per file
// instead of parking the job `base_broken` until main moves (the stall, retired here for this case).
// A failure base did NOT reproduce is the train's own and goes to attribution (`decideFailedBatch`).
//
// A gate run with `--fail-fast` stops after the first failing phase, so a base-red reading taken from
// it is INCOMPLETE (later phases never ran). That case re-gates the same members once without
// `--fail-fast` (`gate.runGate({ noFailFast: true })`) instead of landing on partial evidence.
//
// The diagnosis itself is `train.rerunOnBase`, unchanged, with the same limits: `config.triage.maxFiles`
// and the gate's own timeout (`gateTimeoutMs`), and the same refusals (a cached verdict has no fresh
// log, a lint-only failure names no file, more files than the budget costs as much as the gate it
// diagnoses). `LAND_NO_NEW_FAILURES=0` restores the legacy behaviour exactly.

const fs = require('fs');
const os = require('os');
const path = require('path');

// The runner-thread rule (main-thread-lint): the async api only. This module's lint pass runs BESIDE a
// live gate, so a sync write here stalls every other batch's progress tick.
const fsp = fs.promises;

const queue = require('./queue');
const train = require('./train');
const failureIdentity = require('./failure-identity');
// The phase → lint COMMAND mapping a lint identity is re-run AS. `merge-first.js`
// re-exports the same `lintChain` under the same name, so no second mapping is written here.
const lintChainTree = require('./lint-chain-tree');
const { boolFlag } = require('../env-flags');
// The unlimited base-rerun budget's spelling lives in ONE place — the module that
// validates the config. Read here, never re-spelled.
const { TRIAGE_MAX_FILES_UNLIMITED } = require('./config');

/**
 * The base rerun's file budget, as a NUMBER. This is the one reader of the
 * `'unlimited'` spelling: `'unlimited' > 0` is FALSE, so every `maxFiles > 0` test in this module would
 * read the uncapped budget as "the base rerun is off" if the token reached it unfolded. An integer
 * (including `0`, which keeps meaning "off") is passed through untouched.
 */
function maxFilesBudget(maxFiles) {
  return maxFiles === TRIAGE_MAX_FILES_UNLIMITED ? Infinity : maxFiles;
}

// bin/land.js's own stderr shape (`progress`), which cannot be imported back: this module is required
// BY bin/land.js, so a reverse require would be a cycle. `cli` is the same prefix the runner prints.
function progress(line) {
  process.stderr.write(`land: ${line}\n`);
}

// The gate's fail-fast cut, quoted from the gate that prints it — and ANCHORED to the start of a real
// log line, because only the gate prints these, and only at column 0:
//   [test-gate] fail-fast: <phase> FAILED; stopping <n> running phase(s)   (tools/test-gate.sh:2047,2116)
//   [test-infra] producer-result-missing phase=<p> wait-status=NOT-RUN test-verdict=UNKNOWN
//     reason=fail-fast after <p> FAILED   (tools/lib-test-gate-summary.sh:256, via report_phase_not_run:53)
// Either spelling means at least one planned phase never ran, so this run's file list is a lower bound
// and the batch is re-gated in full before its failure is read as main's debt.
//
// The marker used to be UNANCHORED, so the same
// words inside an escaped transcript matched and a run that cut NOTHING read as a cut. TESTS that run
// NESTED gates serialise the nested gate's output into a TAP diagnostic line —
// `# {"kind":"nested-gate-failure-v1",…,"stdoutTail":"…\n[test-gate] fail-fast: …\n"}` — with the nested
// `[test-gate] fail-fast:` / `reason=fail-fast` escaped behind a `\n` (two characters, never a real
// newline). That run's ONLY three matches were exactly such nested lines, so every reader
// (`phasesCut` below, `verifier-fail-fast.js#cutRun`) saw a cut that never happened: the verifier forced
// `hold`/`unclassified_fail`, the fence froze, and the settle degraded to a units-less fix request. `m`
// makes `^`/`$` per line; nothing here is stateful (`test()` with no `g`, so `lastIndex` never applies).
const FAIL_FAST_CUT = /^(?:\[test-gate\] fail-fast:|\[test-infra\] producer-result-missing .*reason=fail-fast)/m;

// The gate's own timeout, the bound the base rerun inherits: the longest `timeoutSeconds` among the
// configured gates (there is one in practice), in milliseconds; undefined when none is set, which
// `runShell` treats as unbounded exactly like a gate with no timeout. Moved here from bin/land.js
// (which sits at its file-size freeze) because this pass is its only caller.
function gateTimeoutMs(config) {
  const seconds = (Array.isArray(config && config.gates) ? config.gates : [])
    .map((gate) => Number(gate && gate.timeoutSeconds))
    .filter((value) => Number.isFinite(value) && value > 0);
  return seconds.length ? Math.max(...seconds) * 1000 : undefined;
}

// --- file-level vs test-level identity --------------------------------------------------------

// The rows a runner prints under its FAILED block — `  - tests/fixture.test.js: <case name>` — kept
// separate from `train.failedFilesFromLog` because the retry bound needs the CASE NAME and that parser deliberately
// drops it (`raw` is the file path alone). Scoped exactly like the parser: a row is only a row inside a
// `[label] FAILED (N file(s)):` block, and a blank line (or any non-row) ends the block.
const FAILED_BLOCK = /^\s*#?\s*\[([\w-]+)\]\s+FAILED\s+\(\d+\s+file\(s\)\):\s*$/;
const FAILED_ROW = /^\s*#?\s*[-*]\s*(\S+\.test\.js)\s*(?::\s*(.*))?$/;

function failingCaseRows(logText) {
  const rows = [];
  let inBlock = false;
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    if (FAILED_BLOCK.test(line)) {
      inBlock = true;
      continue;
    }
    if (!inBlock) continue;
    const row = FAILED_ROW.exec(line);
    if (!row) {
      inBlock = false;
      continue;
    }
    rows.push({ file: row[1], name: row[2] === undefined ? '' : row[2].trim() });
  }
  return rows;
}

// The same file, printed two ways: the gate prints project-relative rows while `failedFilesFromLog`
// normalizes to repo-root-relative, so a whole-segment suffix either way is one file.
function sameFile(left, right) {
  const clean = (value) => String(value).replace(/\\/g, '/').replace(/^\.\//, '');
  const a = clean(left);
  const b = clean(right);
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

function caseNamesFor(rows, file) {
  const names = new Set();
  for (const row of rows) {
    if (row.name && sameFile(row.file, file)) names.add(row.name);
  }
  return names;
}

// The `export-layout` phase prints one line per file it
// ran in the export — and `train.failedFilesFromLog` deliberately reads only the runners'
// `FAILED (N file(s)):` blocks, so an export-layout red named NO file, `failing` stayed empty and the
// whole diagnosis skipped ("the gate log named no test file") even though the phase printed the files.
// The phase's own line IS a failing TEST FILE, spelled the tools-side way (`failure-attribution.js`
// `#exportLayoutUnits` opens its unit with the SAME path, so both readers name one file):
//
//   export-layout: <toolsFile> fails in the export layout as <mappedFile> (…)
//
// A file the SAME phase excused (`… quarantined: <toolsFile> :: …; not counted as a failure`) is NOT a
// failure — `failure-identity.js#quarantinedFilesFromLog` is the ONE reader of that line, shared with the
// fence's hold list — and the INCONCLUSIVE form (`… was not judged`) names no failure either (a skip,
// never a red: it does not match here). A `#`-prefixed line is a nested test's TAP relay (train-log-parser
// `#TAP_COMMENT`), never the phase's own row. Deduplicated, log order. Pure.
const EXPORT_LAYOUT_FAILS = /^(?:[A-Za-z][\w-]*:\s+)?(\S+)\s+fails in the export layout as\s+\S+/;
const TAP_RELAY = /^\s*#/;
function exportLayoutFailingFiles(logText) {
  const excused = new Set(failureIdentity.quarantinedFilesFromLog(logText));
  const files = [];
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    if (TAP_RELAY.test(line)) continue;
    const row = EXPORT_LAYOUT_FAILS.exec(line);
    if (!row) continue;
    if (excused.has(row[1]) || files.includes(row[1])) continue;
    files.push(row[1]);
  }
  return files;
}

// THE definition of "the test files this log names as
// failed", shared by the base-rerun triage below and the verifier lane
// (`verifier-unmeasured.js#verdictForRun`). The two used to disagree — the verifier read raw TAP
// `failureType: 'testCodeFailure'` blocks while the triage read the runner's terminal list — so a run
// could FAIL on files no fix request could name (a run whose only evidence was raw TAP blocks, an empty
// `main_red` request). Two readers, one evidence: the runners' terminal `[<label>] FAILED (N file(s)):`
// lists (`train.failedFilesFromLog`, folded to repo-root-relative by the gate PHASE — see
// train-log-parser.js) followed by the export-layout phase's own rows (`exportLayoutFailingFiles` above).
// Repo-root-relative, log order, de-duplicated. A log that printed neither names nothing — an exit-3 run
// whose only evidence is raw TAP blocks stays unmeasured, exactly as the runner left it. Pure.
//
// `root` (the landing-verifier defect) is the VERIFIED repository root the runner's rows are folded
// against — the checkout the gate ran in (`ctx.cwd` / `workdir`), never this code's own tree. Omitted,
// `train.failedFilesFromLog` keeps its pre-existing own-tree answer, byte for byte.
function failingFilesFromLog(logText, root) {
  const files = train.failedFilesFromLog(logText, { root }).tests.slice();
  for (const file of exportLayoutFailingFiles(logText)) if (!files.includes(file)) files.push(file);
  return files;
}

// File-level base-red is coarser than test-level — a NEW failing case inside an already-red
// file would otherwise be waved through as main's debt. A file the rerun failed counts as base-red when
// EITHER run names no case for it (nothing to compare — the file-level answer stands) or the batch's
// case names are a subset of the base's. A case the batch names and base does not is a NEW failure.
function baseRedFiles({ failing = [], failedOnBase = [], batchText = '', baseText = '' } = {}) {
  const batchRows = failingCaseRows(batchText);
  const baseRows = failingCaseRows(baseText);
  const onBase = Array.isArray(failedOnBase) ? failedOnBase : [];
  const red = [];
  for (const file of Array.isArray(failing) ? failing : []) {
    if (!onBase.includes(file)) continue;
    const batchCases = caseNamesFor(batchRows, file);
    const baseCases = caseNamesFor(baseRows, file);
    if (batchCases.size && baseCases.size && [...batchCases].some((name) => !baseCases.has(name))) continue;
    red.push(file);
  }
  return red;
}

// The LINT half of the base check. `triageFailures` used to refuse it
// outright ('lint failures are not rerun on base'), which is the second half of the storm: a
// main-red lint line (a `public/index.html` over its line-count freeze) blamed every batch
// forever because nobody ever asked base about it.
//
// A lint identity is re-run in a base worktree at `base` — the same `train.baseWorktreeDir`/
// `addTrainWorktree` plumbing the test rerun above uses, and the same cache symlinks — as
// `cd <tree>/<project> && <cmd>` (project `.` is the tree root, for the root lint chain). Lints are
// deterministic on a tree and keyed by the run's own key (see `runKey`), so one run per key is enough:
// there is no launcher grouping and no case-name comparison. Bounded by the caller's `timeoutMs`
// (`config.triage.lintTimeoutMs`) and stopped by the same `signal`; its output is appended to the job
// log under its own `[triage] lint rerun on base <sha12>` header.
//
// The bound on a lint command is strictly SMALLER than the gate's own: this pass exists to be cheap
// (a lint rerun is far cheaper than a whole gate), so a hung lint is killed and
// the classification below sees no output at all — which is never base-red (see `lintClassification`).
const LINT_RERUN_HEADER = '[triage] lint rerun on base ';
const DEFAULT_LINT_TIMEOUT_MS = 120000;

// Rc 3 is the gate's
// INCONCLUSIVE verdict — a host/infrastructure abort that judged NO test (an admission slot wait that
// expired, a degraded FSEvents). `tools/lint-parallel.js` sources it from the slot broker
// (`tools/test-slot-broker/init/03.js#ADMISSION_EXIT_CODE`, converged on the gate's own `res.status === 3`
// in `gate.js:887-897`), so a lint chain refused admission exits 3 with NO violation output at all.
//
// It is NOT a lint failure: the run reached no verdict about the tree, exactly like a run killed at the
// bound or one that failed to spawn. Every reader that decides "is this phase red?" asks through
// `isInconclusiveStatus` so the reading is stated once — and it is never cache credit, never an
// ejection, and never a stored phase status (`lint-cache.js#phaseOfRun`).
const INCONCLUSIVE_STATUS = 3;

function isInconclusiveStatus(status) {
  return status === INCONCLUSIVE_STATUS;
}

function lintTimeoutMs(config) {
  const configured = config && config.triage ? Number(config.triage.lintTimeoutMs) : NaN;
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_LINT_TIMEOUT_MS;
}

// ADMISSION (merge-first `runLints`, sync admission) runs the merged
// tree's WHOLE lint chain, not one identity, so it gets its own bound. The chain runs for minutes
// under load, so under the 120 s bound above a merge-first pass could not finish and logged
// "merge-first inconclusive". Triage reruns and culprit probes keep 120 s.
const DEFAULT_ADMISSION_LINT_TIMEOUT_MS = 600000;

function admissionLintTimeoutMs(config) {
  const configured = config && config.triage ? Number(config.triage.admissionLintTimeoutMs) : NaN;
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_ADMISSION_LINT_TIMEOUT_MS;
}

// (see `culprit.js`): the same runner, but in a worktree the CALLER owns — the culprit scan
// evaluates one lint identity on each cumulative prefix tree it builds, and that tree is neither the
// job's base nor a directory this module may invent. Everything else (the project directory from
// `PHASE_PROJECT`, the scratch output file, the timeout, the abort) is shared with the base rerun
// below, so a lint is launched by exactly one piece of code.
//
// THE RUN KEY (incident): one run per chain ENTRY, keyed by `runKey(entry)` — the entry's
// PHASE, never its command. The chain `merge-first.js#lintChain` builds carries the IDENTICAL command
// string for `ctm-lint` and `memda-lint` (`node ../../tools/lint-parallel.js --config lint/lint-chain.json`;
// both projects sit one directory below the tree root) and differs only by `phase` and `dir`. Keyed by
// command, the second run (memda-lint) overwrote the first (ctm-lint), so a FAILING ctm-lint was read
// back as memda-lint's PASS — `.git/landing/lint-cache/<tree>-<digest>.json` recorded
// `"ctm-lint":{"status":0,"identities":[]}` for a train and the job was admitted merge-first
// while main went red on ctm-lint (853 > 847). The phase is unique per chain entry, which the command is
// not. Every reader of a run map — `merge-first.js` (both the merged-tree and the base check),
// `sync-cli.js`, `lint-cache.js#phasesOfRuns`, `culprit.js` and this module's own base triage below —
// asks for the run through this one helper, so there is exactly one key space.
function runKey(entry) {
  if (!entry) return undefined;
  const phase = entry.phase;
  if (phase !== undefined && phase !== null && phase !== '') return phase;
  // The fallback is for an entry that names no phase: a bare `{ cmd }` (or a failure IDENTITY, whose
  // command is spelled `key`). No chain entry built by `merge-first.js#lintChain` and no lint identity
  // `failure-identity.js` produces is built this way — `PHASE_PROJECT[phase]` is what picks the
  // directory a lint runs in, and every caller here filters on it — so this is a shape guard, never a
  // second key space beside the phase.
  return entry.cmd !== undefined && entry.cmd !== null ? entry.cmd : entry.key;
}

// The chain's lint phases are INDEPENDENT processes that each run in their
// own project directory (`ctm-lint` in packages/ctm/, `memda-lint` in packages/agent/, `oss-lint` at
// the tree root), so the staging pass runs them CONCURRENTLY. The commit gate already does exactly
// this for the same phases (`group G0: doc-lint ∥ ctm-lint ∥ memda-lint ∥ oss-isolation-lint`), and
// admission's wall was the SUM of the sequential runs.
//
// On in source, off only when the operator says so (`LAND_LINT_CONCURRENT=0`), the same shape
// `LAND_NO_NEW_FAILURES` uses. Read per call, not at load time, so a long-lived runner and a test
// each see the environment the run was started with.
function lintsConcurrent() {
  return boolFlag('LAND_LINT_CONCURRENT', true);
}

// The `$ (cd <project> && <cmd>)\n` line the job log carries for one entry — one spelling, written by
// both the concurrent and the sequential pass, so the two transcripts are the same bytes.
function lintLogLine(lint, project) {
  return `$ (cd ${project || '.'} && ${lint.cmd})\n`;
}

// The `extra` environment one lint run gets — the same object the sequential loop built inline.
function lintRunEnv(lint, { env, jobId, commit }) {
  return { ...(env || {}), LAND_JOB: jobId, LAND_BASE: commit, LAND_TRIAGE: 'base-lint' };
}

// The scratch out file one entry writes into: `lint-<index>.out`, its POSITION in `lints`, so the file
// names are fixed by the chain and never by the order the runs happen to finish in.
function lintOutFile(scratch, index) {
  return path.join(scratch, `lint-${index}.out`);
}

// One entry's whole life, driven concurrently beside its siblings: its own scratch out file, its own
// `train.runShell`, nothing shared but the worktree the caller already created and the abort signal.
//
// This NEVER rejects. A rejection here would reach the shared `Promise.all` and abandon every sibling
// mid-flight, leaving their open file handles to the process — the failure mode the concurrency
// requirement calls out by name. So every failure is caught and carried back on the result instead:
// `error` non-null means this entry produced no run result, and the caller records it as such.
async function runOneLint(lint, index, { dir, scratch, env, jobId, commit, timeoutMs, signal }) {
  const outFile = lintOutFile(scratch, index);
  let project = null;
  let handle = null;
  let res = null;
  let error = null;
  let output = '';
  try {
    // `project` comes from failure-identity.PHASE_PROJECT, never from the log, so an unknown phase
    // never runs a command in a directory this module invented. `.` IS the tree root.
    project = failureIdentity.PHASE_PROJECT[lint.phase];
    const runCwd = project && project !== '.' ? path.join(dir, project) : dir;
    try {
      handle = await fsp.open(outFile, 'a');
      res = await train.runShell(lint.cmd, {
        cwd: runCwd,
        extra: lintRunEnv(lint, { env, jobId, commit }),
        logFd: handle.fd,
        timeoutMs,
        signal,
      });
    } finally {
      // This entry's handle, and only this entry's: a failure here is carried as this run's error
      // rather than rejecting, so the siblings keep their own `finally`.
      if (handle) {
        try {
          await handle.close();
        } catch (caught) {
          /* REPORT: a close failure is not the run's outcome; the run's own result is already carried. */
          error = error || caught;
        }
      }
    }
    output = await fsp.readFile(outFile, 'utf8');
  } catch (caught) {
    /* REPORT: an entry that could not resolve its directory, open its scratch file or read the output
       is reported through its own run record, never by rejecting the shared `Promise.all` — one broken
       entry must not abandon its siblings' open handles. */
    error = error || caught;
  }
  return { lint, project, res, error, output };
}

// The concurrent pass. Every entry starts together; the LOG is then written in CHAIN ORDER, for each
// entry the same `$ (cd …)` line followed by its output, exactly the bytes the sequential pass wrote
// for a chain that ran to completion. `LAND_LINT_CONCURRENT=0` never reaches here.
async function rerunLintsConcurrently({ dir, lints, logFile, scratch, env, jobId, commit, timeoutMs, signal }) {
  const runs = new Map();
  // Abort semantics are unchanged: an already-aborted signal runs nothing (the sequential loop broke
  // out before its first entry, and this returns the same empty result).
  if (signal && signal.aborted) return { runs, aborted: true };
  const settled = await Promise.all(lints.map(
    (lint, index) => runOneLint(lint, index, { dir, scratch, env, jobId, commit, timeoutMs, signal }),
  ));
  let aborted = false;
  for (const { lint, project, res, error, output } of settled) {
    await fsp.appendFile(logFile, lintLogLine(lint, project));
    await fsp.appendFile(logFile, output);
    // A stopped run is not a run: it keeps no `runs` record, exactly as the sequential loop's `break`
    // left it. The shared signal has already stopped the others, so this is the whole abort story. The
    // entry still gets its `$ (cd …)` line, which is what makes this transcript a reader of the WHOLE
    // chain rather than of the prefix that happened to finish before the stop.
    if (res && res.aborted) {
      aborted = true;
      continue;
    }
    runs.set(runKey(lint), {
      status: res ? res.status : null,
      timedOut: res ? Boolean(res.timedOut) : false,
      error: (res && res.error) || error || null,
      signal: (res && res.signal) || null,
      output,
    });
  }
  return { runs, aborted };
}

// The legacy pass, kept BYTE FOR BYTE for `LAND_LINT_CONCURRENT=0`: one entry after another, each
// line appended before its run so a crash mid-chain still names what was running. `lint-${runs.size}`
// (the COUNT of recorded runs) is the sequential spelling and stays; the concurrent pass indexes by
// position, which is the same number for a chain that records every entry.
async function runLintsSequentially({ dir, lints, logFile, scratch, env, jobId, commit, timeoutMs, signal }) {
  const runs = new Map();
  let aborted = false;
  for (const lint of lints) {
    if (signal && signal.aborted) {
      aborted = true;
      break;
    }
    const project = failureIdentity.PHASE_PROJECT[lint.phase];
    const runCwd = project && project !== '.' ? path.join(dir, project) : dir;
    await fsp.appendFile(logFile, lintLogLine(lint, project));
    const outFile = lintOutFile(scratch, runs.size);
    const handle = await fsp.open(outFile, 'a');
    let res;
    try {
      res = await train.runShell(lint.cmd, {
        cwd: runCwd,
        extra: lintRunEnv(lint, { env, jobId, commit }),
        logFd: handle.fd,
        timeoutMs,
        signal,
      });
    } finally {
      await handle.close();
    }
    const output = await fsp.readFile(outFile, 'utf8');
    await fsp.appendFile(logFile, output);
    if (res.aborted) {
      aborted = true;
      break;
    }
    runs.set(runKey(lint), { status: res.status, timedOut: Boolean(res.timedOut), error: res.error || null, signal: res.signal || null, output });
  }
  return { runs, aborted };
}

// A lint that
// crashed because a package its project DECLARES is not installed in this worktree has not judged any
// member's code. That is the landing host's environment, not a violation, so the run carries an
// `error` (code LANDING_DEPS_MISSING). Every reader already treats an `error` run as unfinished:
// `merge-first.mergedTreeLints` lists it as inconclusive, `lintReplayClassification` returns
// 'inconclusive', and `lint-cache.phaseOfRun` never stores it as a verdict for the tree.
//
// Two spellings are recognised: Node's own `Cannot find module '<bare specifier>'` (a relative or
// absolute path is a code error and stays a failure), and the tooling's `<pkg> is not installed in
// <dir>/node_modules` FATAL (tools/split-file.js). A bare specifier only counts when a manifest at one
// of the cache paths' package roots in this worktree declares it: a member that `require`s a package
// nobody declared has written a real error, and that stays the member's failure.
const MISSING_MODULE = /Cannot find module '([^']+)'/g;
const NOT_INSTALLED = /^.*\bis not installed in \S*node_modules\b.*$/m;

function packageNameOf(specifier) {
  if (!specifier || specifier.startsWith('.') || path.isAbsolute(specifier) || specifier.startsWith('node:')) return null;
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? (parts.length > 1 ? `${parts[0]}/${parts[1]}` : null) : parts[0];
}

async function declaredPackages(dir, cachePaths) {
  const declared = new Set();
  const roots = new Set((Array.isArray(cachePaths) ? cachePaths : []).map((rel) => path.dirname(rel)));
  for (const rel of roots) {
    let manifest;
    try {
      manifest = JSON.parse(await fsp.readFile(path.join(dir, rel, 'package.json'), 'utf8'));
    } catch (error) {
      /* expected: no (readable) manifest at this package root in this tree — it declares nothing */
      continue;
    }
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of Object.keys((manifest && manifest[field]) || {})) declared.add(name);
    }
  }
  return declared;
}

function depsCrashOf(output, declared) {
  const text = String(output || '');
  const notInstalled = text.match(NOT_INSTALLED);
  if (notInstalled) return notInstalled[0].trim();
  for (const match of text.matchAll(MISSING_MODULE)) {
    const name = packageNameOf(match[1]);
    if (name && declared.has(name)) return `Cannot find module '${match[1]}' (declared, not installed in this worktree)`;
  }
  return null;
}

// The run
// whose output this reads is a whole chain PHASE, not one lint script (`runKey(entry)` is the phase,
// and the `ctm-lint`/`memda-lint` command is `node ../../tools/lint-parallel.js --config
// lint/lint-chain.json`), so `run.output` is lint-parallel's ~84-script transcript. Testing THAT blob
// for a missing module let ONE script's `Cannot find module 'acorn-walk'` mark every one of the 14
// FAILs infra and hand the phase back inconclusive (merge-first.js:671-687), hiding the real FAILs
// beside it. So the transcript is segmented into script blocks first and `depsCrashOf` is applied per
// FAIL block.
//
// The two anchors are train.js's own (LINT_ROW, LINT_BLOCK_END), read from that module, so a block is
// the same span to both readers.
const { LINT_ROW, LINT_BLOCK_END } = train;

// Every `[lint-parallel] FAIL <cmd>` block in one run's transcript, in log order: `{ cmd, start, end,
// lines }` with `[start, end)` the block's line span (the FAIL row itself, then every line up to — but
// not including — the next column-0 `[lint-parallel] …`/`[test-gate] …` anchor). A PRE-EXISTING row is
// not a FAIL block: it matches LINT_BLOCK_END, so it only closes the block before it.
function lintFailBlocks(output) {
  const lines = String(output === undefined || output === null ? '' : output).split('\n');
  const blocks = [];
  let open = null;
  for (let index = 0; index < lines.length; index += 1) {
    const row = LINT_ROW.exec(lines[index]);
    if (row) {
      open = row[1] === 'FAIL' ? { cmd: row[2].trim(), start: index, end: index + 1, lines: [lines[index]] } : null;
      if (open) blocks.push(open);
      continue;
    }
    if (!open) continue;
    if (LINT_BLOCK_END.test(lines[index])) {
      open = null;
      continue;
    }
    open.lines.push(lines[index]);
    open.end = index + 1;
  }
  return blocks;
}

// The transcript without the given blocks: their require-stack bullets (`- /abs/worktree/…`) are not
// violations, and `failure-identity.violationLines` reads any `- <text>` row as one.
function withoutBlocks(output, blocks) {
  const lines = String(output === undefined || output === null ? '' : output).split('\n');
  const dropped = new Set();
  for (const block of blocks) for (let index = block.start; index < block.end; index += 1) dropped.add(index);
  return lines.filter((line, index) => !dropped.has(index)).join('\n');
}

// Per-SCRIPT, not per phase. A run whose transcript carries no FAIL row at all (a single-command lint,
// or a runner that never started) keeps the whole-output reading, byte for byte as before.
//
//   * every FAIL block crashed on its env: nothing in the phase judged any member's code, so the run
//     gets `error` (LANDING_DEPS_MISSING) exactly as the phase-level marking did.
//   * some FAIL blocks crashed and at least one did not: NO `error` — the phase stays a failure, and
//     only the crashed scripts are recorded (`run.depsCrashed`) and cut out of `run.output`; the raw
//     bytes stay on `run.rawOutput` (and in the job log, written before this runs).
//
// Returns one entry per crashed SCRIPT — `<cmd>: <detail>` — for the `[triage]` log line.
async function markDepsCrashes(dir, runs, cachePaths) {
  const failed = [...runs.values()].filter((run) => run && run.status !== 0 && !run.error && !run.timedOut);
  if (!failed.length) return [];
  const declared = await declaredPackages(dir, cachePaths);
  const marked = [];
  for (const run of failed) {
    const blocks = lintFailBlocks(run.output);
    if (!blocks.length) {
      const detail = depsCrashOf(run.output, declared);
      if (!detail) continue;
      const error = new Error(`deps missing in landing worktree: ${detail}`);
      error.code = 'LANDING_DEPS_MISSING';
      run.error = error;
      marked.push(detail);
      continue;
    }
    const crashed = [];
    for (const block of blocks) {
      const detail = depsCrashOf(block.lines.join('\n'), declared);
      if (detail) crashed.push({ cmd: block.cmd, detail, start: block.start, end: block.end });
    }
    if (!crashed.length) continue;
    for (const { cmd, detail } of crashed) marked.push(`${cmd}: ${detail}`);
    if (crashed.length === blocks.length) {
      const error = new Error(`deps missing in landing worktree: ${crashed.map((block) => block.detail).join('; ')}`);
      error.code = 'LANDING_DEPS_MISSING';
      run.error = error;
      continue;
    }
    run.depsCrashed = crashed.map(({ cmd, detail }) => ({ cmd, detail }));
    run.rawOutput = run.output;
    run.output = withoutBlocks(run.output, crashed);
  }
  return marked;
}

// --- The command a lint IDENTITY is re-run AS ---------------------------------
//
// A lint identity's `key` is normally the runner's own `<cmd>` spelling — `failure-identity.js` mints it
// from a `[lint-parallel] FAIL <cmd>` row, and that row is a command LINE (a program and its arguments).
// But an identity can also carry a bare repo-relative PATH as its `key`: the phase readers
// (`failure-attribution.js#unitIdentities`) mint `kind: 'lint'` with the FILE a violation was found in —
// deliberately, as a fence-covering spelling, and `oss-isolation-lint`'s reader produces exactly that for
// `tests/egress-fence.test.js`.
//
// Shelling such a key is the defect: a file path is not a command, so the rerun reached no
// verdict and every such red ended `run_unresolved`. This is the ONE place that decides what a
// lint identity is re-run AS:
//
//   * a key that IS a command line (whitespace in it) runs VERBATIM, in the phase's project directory
//     (`failure-identity.PHASE_PROJECT`, which `runOneLint` below already reads). This is today's
//     behaviour for every identity the gate really mints from a `[lint-parallel]` row, and it stays: the
//     identity's own command is the cheap check this fast path exists for, while the phase's WHOLE chain
//     is far longer — over the callers' 120 s / 600 s lint bounds, which would time out into the
//     very `inconclusive` this function exists to avoid.
//   * any other key is a PATH, and a path is resolved through the ONE phase → command mapping the tree
//     already carries, `lint-chain-tree.js#lintChain(treeRoot)` (`{ phase, dir, cmd }` — the same
//     spelling `npm run lint` runs). No second mapping is invented here.
//   * a phase the CHAIN does not carry but the GATE really runs as a lint phase has its own command in
//     `GATE_LINT_COMMANDS` below (today `oss-isolation-lint`, the export isolation ratchet).
//   * a phase with genuinely no re-runnable command — a phase reader's phase (`privacy`, `doc-lint`,
//     `export-layout`, `derived-fresh`, `test-substrate`), none of which is in `PHASE_PROJECT` at all —
//     resolves to NOTHING, and the caller must read that as INCONCLUSIVE: the rerun judged nothing. Such
//     a key is NEVER exec'd and NEVER counted as a pass.
//
// The `dir` is the phase's project directory (relative to the tree root) in every branch, since all of
// them take it from `PHASE_PROJECT`.
//
// @param {{kind: string, phase: string, key: string}} identity
// @param {string} treeRoot the tree the chain is read from AND the tree the command runs in (a checkout
//   or a landing worktree) — a `requires` file is probed against it, so a tree that cannot run the
//   command never gets one
// @returns {Promise<{phase: string, dir: string, cmd: string}|null>} the plan, or null when this identity
//   resolves to no real command (the caller's `inconclusive`).
async function lintRerunPlan(identity, treeRoot) {
  const phase = String((identity && identity.phase) || '');
  const key = String((identity && identity.key) === undefined || (identity && identity.key) === null ? '' : identity.key);
  if (!phase || !key) return null;
  const dir = failureIdentity.PHASE_PROJECT[phase];
  if (dir === undefined) return null; // a phase nothing knows: never guessed at (see `rerunnable`)
  if (/\s/.test(key.trim())) return { phase, dir, cmd: key };
  const entry = (await lintChainTree.lintChain(treeRoot)).find((candidate) => candidate.phase === phase);
  if (entry) return { phase, dir: entry.dir, cmd: entry.cmd };
  const gate = GATE_LINT_COMMANDS[phase];
  if (!gate) return null;
  if ((await missingRequirements(gate, dir, treeRoot)).length) return null;
  return { phase, dir, cmd: gate.cmd };
}

// The gate phases whose lint command the `npm run lint` chain does NOT carry, and the command itself.
//
// Read from the gate, not invented: `tools/test-gate.sh` builds its G0 phase list with
// `G0_ARGS+=("<phase>" "$(phase_cmd <phase> "<command>")")`, and the phases it names are
// `ctm-lint`, `memda-lint`, `oss-lint`, `oss-isolation-lint`, `privacy`, `doc-lint`, `export-layout`,
// `derived-fresh`, `split-check`, `shared-copy-parity-lint`, `model-facts-lint`, `model-roles-lint`,
// `parity-catalogue-lint`, `parity-ev1-core-alone`. Intersected with `PHASE_PROJECT` — the only phases a
// lint IDENTITY can name — that leaves exactly `ctm-lint`/`memda-lint`/`oss-lint` (chain-carried, above)
// and `oss-isolation-lint`, which is why this table has one row.
//
// Each `cmd` is spelled RELATIVE to the phase's project directory (`PHASE_PROJECT`), which is the
// directory the caller runs it in — `runOneLint` joins it onto the replay tree — so no absolute store
// path and no machine name ever enters the command, and the tree being replayed is the tree measured.
// Each command is READ-ONLY by construction: `routes --check --ratchet` only reads git objects and the
// ledger (only `--write-baseline` writes, and it is never passed). The `requires` files are the two
// guards the gate itself applies to this phase before running it — the tooling it skips on
// (the export tool) and the ledger it FAILS on when absent — so a tree that carries neither is a
// tree this phase cannot judge, and the probe must reach no verdict there rather than a false red.
const GATE_LINT_COMMANDS = Object.freeze({
  'oss-isolation-lint': Object.freeze({
    // tools/test-gate.sh:3559-3561 — `node "$SCRIPT_ROOT/bin/<export tool>" routes --check --ratchet
    // "$ROOT/lint/oss-isolation-baseline.json" --repo "$ROOT" --rev HEAD`, with the tree's own copy of
    // the script and the tree as the repo measured (`SCRIPT_ROOT` == `ROOT` for a replayed tree).
    cmd: 'node tools/export.js routes --check --ratchet lint/oss-isolation-baseline.json --repo . --rev HEAD',
    requires: Object.freeze(['tools/export.js', 'lint/oss-isolation-baseline.json']),
  }),
});

// Which of a table entry's `requires` files `treeRoot` (+ the phase's project dir) does NOT carry. The
// check is async (`fs.promises`): this runs on CTM's main thread, beside a live gate (main-thread-lint).
async function missingRequirements(gate, dir, treeRoot) {
  const base = dir === '.' ? treeRoot : path.join(treeRoot, dir);
  const missing = [];
  for (const rel of gate.requires) {
    try {
      await fsp.stat(path.join(base, rel)); // eslint-disable-line no-await-in-loop -- a handful of paths
    } catch (error) {
      /* expected: this tree does not carry the file the phase's command reads — see `GATE_LINT_COMMANDS` */
      missing.push(rel);
    }
  }
  return missing;
}

// The reason a caller records when `lintRerunPlan` resolved nothing: the rerun reached no verdict
// because there was no command to reach one with. ONE spelling, so the tip rerun's row, the culprit
// scan's `unproven` and any future reader say the same thing. ASYNC and tree-aware: for a phase the gate
// DOES run, it names the file the tree is missing instead of pretending the phase has no command.
async function lintUnresolvedReason(identity, treeRoot) {
  const phase = String((identity && identity.phase) || '');
  const key = String((identity && identity.key) || '');
  const gate = GATE_LINT_COMMANDS[phase];
  if (gate && treeRoot) {
    const dir = failureIdentity.PHASE_PROJECT[phase];
    const missing = await missingRequirements(gate, dir, treeRoot);
    if (missing.length) {
      return `phase ${phase} is a gate lint phase but this tree cannot run its command: it carries no ${missing.join(', no ')}`;
    }
  }
  return `${JSON.stringify(key)} is not a command and phase ${phase} carries no lint command in this tree`;
}

async function rerunLintsInWorktree(cwd, {
  dir, commit, lints, root, jobId, signal, env, cachePaths = [], timeoutMs, header = LINT_RERUN_HEADER,
} = {}) {
  const started = Date.now();
  const logFile = path.join(root, 'logs', `${jobId}.log`);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'land-lint-triage-'));
  let outcome = { runs: new Map(), aborted: false };
  try {
    await fsp.mkdir(path.dirname(logFile), { recursive: true });
    await fsp.appendFile(logFile, `\n${header}${String(commit).slice(0, 12)}\n`);
    train.addTrainWorktree(cwd, dir, commit, jobId);
    train.linkCachePaths(dir, cwd, cachePaths);
    const pass = { dir, lints, logFile, scratch, env, jobId, commit, timeoutMs, signal };
    outcome = lintsConcurrent() ? await rerunLintsConcurrently(pass) : await runLintsSequentially(pass);
    const crashes = await markDepsCrashes(dir, outcome.runs, cachePaths);
    if (crashes.length) {
      await fsp.appendFile(logFile, `[triage] ${crashes.length} lint script(s) crashed on missing deps; infra, not a verdict: ${crashes[0]}\n`);
    }
  } finally {
    train.removeTrainWorktree(cwd, dir);
    await fsp.rm(scratch, { recursive: true, force: true });
  }
  return { runs: outcome.runs, aborted: outcome.aborted, seconds: Number(((Date.now() - started) / 1000).toFixed(3)), logPath: logFile };
}

// The base rerun: the same runner rooted at the job's OWN base worktree
// (`train.baseWorktreeDir`, the directory `train.rerunOnBase` uses for the test half), at the commit
// `base` — the only difference from the shared runner above is where the worktree lives.
function rerunLintsOnBase(cwd, opts = {}) {
  return rerunLintsInWorktree(cwd, { ...opts, dir: train.baseWorktreeDir(cwd, opts.jobId), commit: opts.base });
}

// Base-red when EVERY violation line the train printed for that command also appears in base's
// output — base is at least as red as the train on that command, so the command blames nobody.
//
// The refusals, in the order they matter:
//   * the command must have RUN on base (`runs` has it). A lint that could not run proves nothing
//     about base, exactly as a launcher that could not run does not mark a file base-red above.
//   * a timed-out base run is not a base-red reading either — it names no violations because it
//     produced none.
//   * the train's own line set must be NON-EMPTY. This is not pedantry: a member's log carries a
//     `ctm-lint` FAIL whose whole output is `[file-size-lint] failed` — genuinely empty detail —
//     and "every line of nothing is a subset of anything" would wave that failure through as main's
//     debt and LAND it. An unreadable violation set is never evidence that main is red.
//
// `timeoutIs` says what an UNFINISHED run (timed out, or failed to start)
// classifies as. The default `'new'` is the batch/culprit reading — a run that named no violations
// proves nothing, so it is not base-red. The ADMISSION caller passes `'inconclusive'` instead: a host
// slow enough to time a lint out has not judged the member's code at all, and ejecting it there spends
// a submitter's branch on host load (a lint timed out while only the host was slow).
// An inconclusive member is requeued, never ejected.
function lintClassification(trainLint, run, { timeoutIs = 'new' } = {}) {
  if (!run) return 'new';
  if (run.timedOut || run.error) return timeoutIs === 'inconclusive' ? 'inconclusive' : 'new';
  const baseLines = new Set(failureIdentity.violationLines(run.output));
  const trainLines = Array.isArray(trainLint.detail) ? trainLint.detail : [];
  if (!trainLines.length) return 'new';
  if (trainLines.every((line) => baseLines.has(line))) return 'baseRed';
  // A base run with script blocks missing on deps read only PART of the phase (`run.depsCrashed`,
  // and `run.output` is that partial transcript), so a train line the partial read does not carry was
  // never judged on base — the unfinished-run rule, not "base is not red on it". The train's lines are
  // the ones that matter here: all of them present still means base is at least as red as the train.
  if (Array.isArray(run.depsCrashed) && run.depsCrashed.length) return timeoutIs === 'inconclusive' ? 'inconclusive' : 'new';
  return 'new';
}

// Attribution and admission require an actual terminal lint reading. Keep the
// legacy subset helper's public default, but never interpret missing evidence
// as a green prefix or an introduced violation at an authoritative boundary.
function lintReplayClassification(identity, run) {
  if (!run || !Number.isInteger(run.status) || run.status < 0 || run.signal || run.aborted
    || run.timedOut || run.error) return 'inconclusive';
  if (isInconclusiveStatus(run.status)) return 'inconclusive';
  if (run.status !== 0 && !failureIdentity.violationLines(run.output).length) return 'inconclusive';
  return lintClassification(identity, run, { timeoutIs: 'inconclusive' });
}

// --- the diagnosis --------------------------------------------------------------------------------

const RERUN_HEADER = '[triage] rerun on base ';

// The base rerun appends its own output to the job log under a `[triage] rerun on base <sha12>` header
// (`train.rerunOnBase`), so the two runs' FAILED blocks live in one file. The BASE half is everything
// after the LAST header — this call's, since one diagnosis appends exactly one. Async (`fs.promises`)
// because this reads a gate log of unbounded size on the runner's own thread.
async function baseOutputOf(logPath) {
  try {
    const all = await fs.promises.readFile(logPath, 'utf8');
    const at = all.lastIndexOf(RERUN_HEADER);
    return at === -1 ? all : all.slice(at);
  } catch (error) {
    /* REPORT: the rerun's own output is unreadable — the case comparison below then has nothing to
       compare with and the file-level answer stands, which is the conservative direction (main's debt). */
    return '';
  }
}

// The diagnosis record every caller reads. `skipped` is non-null exactly when the rerun did NOT run or
// did not reach a verdict; `triage` is what the job record carries (null when the pass did not run).
//
// `unresolvedFailing` is the files the gate named
// but that base was NEVER ASKED ABOUT, because the file count exceeded `triage.maxFiles` and the base
// rerun was skipped altogether. It is `[]` on every run that asked base (a verdict of any kind) and on
// every run with nothing to rerun. DELIBERATELY NOT `newFailing`: with the rerun skipped there is no
// base evidence, so "base did not reproduce this" cannot be claimed, and no reader that means "this
// train's own" (`decideAfterTriage`, `newIdentitiesOf`) may see these. Its one reader is the identity
// builder (`merge-first.js#newIdentities`), which falls back to it so the queue can still name — and act
// on — the red it was handed.
function emptyRecord(extra) {
  return {
    skipped: null, failing: [], baseRed: [], newFailing: [], unknown: [], lint: false, phasesCut: false, triage: null,
    // The lint half — the COMMANDs base reproduced (`lintBaseRed`) and the ones it did not
    // (`lintNew`). Both are `[]` whenever no lint identity was rerun, and a lint identity that was
    // never classified leaves `skipped` set, so "empty" is never read as "base is red".
    lintBaseRed: [], lintNew: [],
    // The third per-file outcome — a file whose launcher TIMED OUT or never started on
    // base. `[{file, why}]` with `why` ∈ `'timed_out' | 'spawn_error'`; always `[]` for a run that
    // reached a verdict about every file it was given. Such a file is neither base-red nor new (see
    // `triageFailures`), so an empty bucket is never read as "base is clean".
    inconclusiveOnBase: [],
    // The files the gate named but that base was never asked about, because the file count
    // exceeded `triage.maxFiles`. See the function doc above — never `newFailing`.
    unresolvedFailing: [], ...extra,
  };
}

// Rerun the files the failing gate named on the BASE commit and split them into
// main's debt (`baseRed`) and this train's own (`newFailing`). `workdir` is the repository to rerun in,
// `base` the commit to rerun on, `logFile` the log the gate wrote (read here, BEFORE the rerun appends
// its own output — `logText` is the same text when the caller already has it).
//
// The split has a THIRD bucket. A file whose launcher timed out or never
// started on base was not judged at all, so it is `inconclusiveOnBase` — excluded from `baseRed` AND
// from `newFailing`, because "we could not ask base" is neither "main is red on it" (which would let the
// fence advance) nor "this train broke it" (which would blame a submitter for host load). Readers keep
// their meaning: `newFailing` is still `failing` minus what base reproduced, and a caller that ignores
// the new field behaves exactly as before.
async function triageFailures({ workdir, base, root, jobId, logText = null, logFile = null, config, signal } = {}) {
  if (!config || !config.triage || !(maxFilesBudget(config.triage.maxFiles) > 0)) {
    return emptyRecord({ skipped: 'landing.triage.maxFiles is 0 (the base rerun is off)' });
  }
  let text = logText === undefined || logText === null ? null : String(logText);
  if (text === null) {
    try {
      text = await fs.promises.readFile(logFile, 'utf8');
    } catch (error) {
      /* REPORT: a diagnosis that could not be made leaves the failure exactly as the gate reported it,
         with `skipped` saying so — never a hold on a base this run never measured */
      return emptyRecord({ skipped: `gate log unreadable: ${error.message}` });
    }
  }
  const parsed = train.failedFilesFromLog(text, { root: workdir });
  const lint = parsed.lint;
  // Only a lint under a phase `PHASE_PROJECT` knows can be re-run — `failure-identity.js` is the
  // one source of the directory, and a phase it does not know is a `phase` identity there (never a
  // guessed working directory here). Such a lint is left UNCLASSIFIED, which `decideAfterTriage` reads
  // as today's behaviour rather than as a clean bill of health.
  const lints = parsed.lints.filter((entry) => failureIdentity.PHASE_PROJECT[entry.phase] !== undefined);
  const phasesCut = FAIL_FAST_CUT.test(text);
  // The runner's terminal failure lists PLUS the export-layout phase's own rows, through the ONE
  // shared helper — the same list the verifier lane names (`verifier-unmeasured.js#verdictForRun`), so a
  // red this pass cannot act on is never a red the verifier FAILs on.
  const failing = failingFilesFromLog(text, workdir);
  const record = (extra) => emptyRecord({ failing: failing.slice(), lint, phasesCut, ...extra });
  // A lint failure is NO LONGER a refusal to diagnose. Only a log that names neither a test
  // file nor a lint command has nothing to check against base at all.
  if (!failing.length && !lints.length) {
    // A lint FAIL printed outside a known lint phase has no project directory to rerun it in (it never
    // guesses one), which is a different reason from a log that named nothing at all.
    return record({
      skipped: parsed.lints.length ? 'lint failures outside a known lint phase cannot be rerun on base' : 'the gate log named no test file',
    });
  }
  // The budget is read ONCE, through `maxFilesBudget`, so `'unlimited'` (Infinity) can never
  // trip this skip — the count limit between a verdict and a ledger entry is gone, not raised.
  const budget = maxFilesBudget(config.triage.maxFiles);
  if (failing.length > budget) {
    // The rerun is SKIPPED here, so there is no base evidence to claim any file is
    // `newFailing` — that field stays `[]` and its readers keep their meaning. The files are still
    // named: on `failing` (the field readers already trust) and on `unresolvedFailing`, the bucket the
    // identity builder falls back to so the queue is not handed a red with no unit to act on.
    return record({
      skipped: `${failing.length} failing files > triage.maxFiles ${config.triage.maxFiles}`,
      unresolvedFailing: failing.slice(),
    });
  }
  // The lint identities are checked against base FIRST (they are seconds, not minutes) and the
  // same abort/refusal discipline applies: a lint rerun that did not reach a verdict leaves `skipped`
  // set rather than reporting an empty classification that would read as "base is red".
  const lintBaseRed = [];
  const lintNew = [];
  const lintUnknown = [];
  let lintTriage = null;
  if (lints.length) {
    let lintRerun;
    try {
      lintRerun = await rerunLintsOnBase(workdir, {
        base, lints, root, jobId, signal, env: null, cachePaths: config.cachePaths,
        timeoutMs: lintTimeoutMs(config),
      });
    } catch (error) {
      /* REPORT: rerunning is diagnostic, and a diagnostic that failed must not invent an outcome */
      return record({ unknown: [...failing, ...lints.map((entry) => entry.cmd)],
        skipped: `lint rerun on base failed: ${error.message}`,
        triage: { base, failedOnBase: [], unknown: [...failing, ...lints.map((entry) => entry.cmd)], seconds: null } });
    }
    lintTriage = { base, cmds: lints.map((entry) => entry.cmd), failedOnBase: [], seconds: lintRerun.seconds };
    if (lintRerun.aborted) {
      return record({ unknown: [...failing, ...lints.map((entry) => entry.cmd)],
        skipped: 'the base lint rerun was stopped; a stopped diagnosis is not a verdict',
        triage: { ...lintTriage, unknown: [...failing, ...lints.map((entry) => entry.cmd)] } });
    }
    for (const entry of lints) {
      const verdict = lintReplayClassification(entry, lintRerun.runs.get(runKey(entry)));
      (verdict === 'inconclusive' ? lintUnknown : verdict === 'baseRed' ? lintBaseRed : lintNew).push(entry.cmd);
    }
  }
  if (!failing.length) {
    return record({ lintBaseRed, lintNew, unknown: lintUnknown, triage: { ...lintTriage, unknown: lintUnknown } });
  }
  let rerun;
  try {
    rerun = await train.rerunOnBase(workdir, {
      base, files: failing, root, jobId, signal, cachePaths: config.cachePaths,
      // The rerun is bounded by the same timeout as the gate it diagnoses (per launcher).
      timeoutMs: gateTimeoutMs(config),
    });
  } catch (error) {
    /* REPORT: rerunning is diagnostic, and a diagnostic that failed must not invent an outcome */
    return record({ lintBaseRed, lintNew, unknown: [...lintUnknown, ...failing],
      skipped: `rerun on base failed: ${error.message}`,
      triage: { base, files: failing.slice(), failedOnBase: [], unknown: [...lintUnknown, ...failing], seconds: null } });
  }
  // The per-file outcome the rerun reports. A file whose launcher did not finish
  // was NOT measured, which is a third answer beside base-red and new.
  const inconclusiveOnBase = Array.isArray(rerun.inconclusiveOnBase) ? rerun.inconclusiveOnBase.slice() : [];
  const inconclusiveFiles = inconclusiveOnBase.map((entry) => entry.file);
  // A canonical base receipt proves WHICH assertions failed. The candidate's
  // generic FAILED-file row supplies no matching assertion witness; file-level
  // coincidence must not authorize base-red landing or blame a new assertion.
  const caseUnproven = Object.keys(rerun.caseFailures || {}).filter((file) => failing.includes(file));
  const unknown = [...new Set([...lintUnknown, ...(Array.isArray(rerun.unknown) ? rerun.unknown : failing), ...caseUnproven])];
  const triage = {
    base, files: failing.slice(), failedOnBase: rerun.failedOnBase.slice(),
    ...(inconclusiveOnBase.length ? { inconclusive: inconclusiveOnBase } : {}),
    seconds: rerun.seconds,
    unknown, outcomes: rerun.outcomes,
    caseFailures: rerun.caseFailures,
    unknownReasons: Object.fromEntries(caseUnproven.map((file) => [file, 'candidate_assertion_witness_missing'])),
    ...(lintTriage ? { lint: lintTriage } : {}),
  };
  // A stopped rerun is not a verdict (the runner is being stopped): keep the failure, record what ran.
  if (rerun.aborted) {
    return record({ lintBaseRed, lintNew, unknown, skipped: 'the base rerun was stopped; a stopped diagnosis is not a verdict', triage });
  }
  // A file the base rerun reports QUARANTINED is KNOWN-red debt — the case
  // is quarantined, i.e. an excused failure the ledger already owns — never a NEW failure this branch
  // introduced. It joins `baseRed` so it is neither blamed as new nor handed a fix request, and it is
  // excluded from `newFailing` by the same membership test below. It is NOT `unknown`: the base rerun
  // reached a verdict about it (the case exists and is excused), so it must not force an `unproven` hold.
  const quarantinedOnBase = Array.isArray(rerun.quarantined) ? rerun.quarantined : [];
  const baseRed = [...new Set([
    ...baseRedFiles({ failing, failedOnBase: rerun.failedOnBase, batchText: text, baseText: await baseOutputOf(rerun.logPath) })
      .filter((file) => !unknown.includes(file)),
    ...quarantinedOnBase.filter((file) => !unknown.includes(file)),
  ])];
  return record({
    baseRed,
    inconclusiveOnBase,
    unknown,
    // An unfinished file is neither base-red nor new — the tip is neither certified (`advance_no_new`
    // needs every identity proven base-red) nor blamed for a host that could not answer.
    newFailing: failing.filter((file) => !baseRed.includes(file) && !unknown.includes(file) && !inconclusiveFiles.includes(file)),
    lintBaseRed, lintNew, triage,
  });
}

// --- the decision ---------------------------------------------------------------------------------

// On in source, off only when the operator says so. Read per FAIL (not at load time) so a
// long-lived runner and a test both see the environment the run was started with.
function noNewFailuresEnabled() {
  return boolFlag('LAND_NO_NEW_FAILURES', true);
}

// What the diagnosis means. PURE — one record, the batch's rounds in, one decision out —
// so every rule is testable without a repository, a gate or a clock. `enabled` defaults to the flag so
// a caller that passes nothing gets the shipped policy (the same shape `window.effectiveWindow` uses).
//
//   flag off / no diagnosis / skipped  -> today's behaviour (halving for a batch, `requeueBaseBroken`
//                                        for an all-base-red singleton)
//   a lint this run did not CLASSIFY   -> today's behaviour: `lint` true with both `lintNew` and
//                                        `lintBaseRed` empty (a hand-built record, or a lint under a
//                                        phase `PHASE_PROJECT` does not know — no command was run, so
//                                        there is no verdict to act on)
//   newFailing / lintNew non-empty     -> hand ONLY those to attribution
//   a file the rerun did not FINISH    -> today's behaviour: `land_base_red` claims EVERY
//                                        failing file is main's debt, which is not true when one of
//                                        them was never measured — so the failure is reported as the
//                                        gate found it instead of being landed or blamed
//   newFailing empty and no cut        -> land_base_red (base-red files AND base-red lint commands)
//   newFailing empty and the cut ran   -> regate_no_fail_fast, ONCE per batch
function decideAfterTriage({ triage = null, rounds = {}, enabled = noNewFailuresEnabled() } = {}) {
  if (Array.isArray(triage?.unknown) && triage.unknown.length) return { action: 'unproven', unknown: triage.unknown.slice() };
  if (!enabled) return { action: 'today', reason: 'flag_off' };
  if (!triage) return { action: 'today', reason: 'no_triage' };
  if (triage.skipped) return { action: 'today', reason: 'triage_skipped' };
  // (no existing reader changes meaning): the third bucket is excluded from `baseRed`
  // and from `newFailing`, so without this branch a record whose only failing files were INCONCLUSIVE
  // would reach `land_base_red` with an EMPTY debt list and land a train over a failure nobody measured
  // (and, before this change, one whose launcher never started was handed to attribution instead). An
  // unfinished measurement is neither base-red nor the train's: report the failure, land nothing.
  if (Array.isArray(triage.inconclusiveOnBase) && triage.inconclusiveOnBase.length) {
    return { action: 'today', reason: 'triage_inconclusive' };
  }
  const failing = Array.isArray(triage.failing) ? triage.failing : [];
  const newFailing = Array.isArray(triage.newFailing) ? triage.newFailing.slice() : [];
  // Lint identities are checked on base exactly like test files, and they route the same way:
  // a lint base did NOT reproduce is this train's own (`lintNew`), one it did is main's debt.
  const lintNew = Array.isArray(triage.lintNew) ? triage.lintNew.slice() : [];
  const lintBaseRed = Array.isArray(triage.lintBaseRed) ? triage.lintBaseRed.slice() : [];
  // A lint failure this run did not CLASSIFY (a hand-built record, or an older shape, which had only
  // `lint: true`) keeps today's behaviour rather than being read as a clean bill of health — the
  // refusal the deleted `if (triage.lint) return { action: 'today', reason: 'lint' }` expressed.
  if (triage.lint && !lintNew.length && !lintBaseRed.length) return { action: 'today', reason: 'lint' };
  if (newFailing.length || lintNew.length) return { action: 'attribute', newFailing, lintNew };
  if (!failing.length && !lintBaseRed.length) return { action: 'today', reason: 'no_failing_files' };
  const baseRed = Array.isArray(triage.baseRed) ? triage.baseRed.slice() : [];
  if (!triage.phasesCut) return { action: 'land_base_red', baseRed, lintBaseRed };
  if (rounds && rounds.noFailFastUsed) return { action: 'today', reason: 'regate_used' };
  return { action: 'regate_no_fail_fast', baseRed, lintBaseRed };
}

function reasonAfterTriage(diagnosis, fallback) {
  return diagnosis?.triage?.unknown?.length || (fallback === 'train_only' && !diagnosis?.triage)
    ? 'base_unproven' : fallback;
}

// Preserve the actual candidate FAIL without selecting or blaming a member.
function finishUnprovenBatch(ctx, members, { batchId, built, logFile, gateSeconds, gateTelemetry, windowBefore, triage }) {
  const jobs = queue.finishBatch(ctx.root, batchId, members, (member) => ({
    state: 'failed', verdict: 'FAIL', reason: 'base_unproven',
    base: built.base, tree: built.tree, train: built.train, gateLog: logFile, gate: gateTelemetry,
    triage: { ...triage.triage, unknown: triage.unknown }, timestamps: { ...member.timestamps, gated: queue.nowIso() },
  }), { gateSeconds, gate: gateTelemetry, metric: {
    members: members.map((member) => member.id), verdict: 'FAIL', reason: 'base_unproven',
    unknown: triage.unknown, gateSeconds, gate: gateTelemetry, windowBefore, windowAfter: windowBefore,
  } });
  return { jobs, bisect: null };
}

// One main-red record per base-red file (`queue.recordMainRed`, idempotent): the debt this makes visible
// instead of hiding it behind a parked job. `firstSeen` is the same instant for every file of one
// promotion, so a reader can group them.
function recordMainRedFiles(root, { files = [], base = null, batchId = null, jobId = null, firstSeen = null } = {}) {
  const at = firstSeen || queue.nowIso();
  const written = [];
  for (const file of Array.isArray(files) ? files : []) {
    const record = queue.recordMainRed(root, { file, base, batchId, jobId, firstSeen: at });
    if (record) written.push(record);
  }
  return written;
}

// --- closing the main-red ledger on evidence -------------------------------------------------------

// `[lint-parallel] PASS <cmd> [(<N>ms)]` — tools/lint-parallel.js:561 prints one line per lint script at
// column 0, the EXACT spelling of the FAIL row train.js parses (`LINT_ROW`, lib/landing/train.js:836).
// A PASS and a FAIL identity are therefore the same string, so a record written from one is closed by
// the other with no key translation.
const LINT_PASS_ROW = /^\[lint-parallel\]\s+PASS\s+(.*?)(?:\s*\(\d+ms\))?\s*$/;

// PURE (no fs, no clock, no process): which records a gate log PROVES green, and which it does not.
//
// The rule is evidence-only and ASYMMETRIC. A `[lint-parallel] PASS <cmd>` line closes exactly the
// record whose `file` is that `<cmd>`; an identity the log never mentions stays OPEN. Absence is not
// evidence — a phase the plan did not select, or a lint that did not run, says nothing about main, and
// a blanket close would hide a red main instead of paying the debt.
//
// LINT identities can close this way. TEST identities CANNOT, and are always `open` here: neither
// tools/test-runner-adapter.js nor train.js prints a per-file PASS row (only a `FAILED (N file(s))`
// block, on failure), and the gate's own `--selection-out` record carries counts — `files.required`
// is a NUMBER, not a file list — so no artifact names the files a passing run executed. A `.test.js`
// identity is therefore never closed on this evidence, and its record simply stays as debt until a
// human retires it.
function mainRedCloseDecision({ records = [], logText = '' } = {}) {
  const passLine = new Map();
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    const row = LINT_PASS_ROW.exec(line);
    if (!row) continue;
    const cmd = row[1].trim();
    if (cmd && !passLine.has(cmd)) passLine.set(cmd, line.trim());
  }
  const close = [];
  const open = [];
  for (const record of Array.isArray(records) ? records : []) {
    const file = record && typeof record.file === 'string' ? record.file : null;
    if (!file) continue;
    if (passLine.has(file)) close.push({ file, evidence: passLine.get(file) });
    else open.push(file);
  }
  return { close, open };
}

// The I/O half, called by the two PASS paths (`bin/land.js` singleton, `batch-runner.js`) and by
// `landBaseRedTrain`: read the ledger, ask the pure rule, and close what it named. The evidence is the
// gate log path plus the PASS line that proved the identity green, so a reader of `main-red-closed/`
// sees the proof and not only the fact. Never throws — an unreadable log is "no evidence", which
// closes nothing rather than failing a landing that already succeeded.
async function closeMainRedOnPass(root, options = {}) {
  try {
    return await closeMainRedOnPassUnsafe(root, options);
  } catch (error) {
    /* REPORT: this runs AFTER a train has landed and its ref has moved; retiring the debt is
       housekeeping, so a held mutex or a full disk must never turn a landed train into a runner error. */
    return [];
  }
}

async function closeMainRedOnPassUnsafe(root, { logPath = null, logText = null, closedBy = null, at = null } = {}) {
  const records = await queue.listMainRed(root);
  if (!records.length) return [];
  let text = typeof logText === 'string' ? logText : '';
  if (typeof logText !== 'string' && logPath) {
    try {
      text = await fs.promises.readFile(logPath, 'utf8');
    } catch (error) {
      /* REPORT: the gate log is unreadable — no identity is proven green, so nothing is closed. */
      return [];
    }
  }
  const decision = mainRedCloseDecision({ records, logText: text });
  if (!decision.close.length) return [];
  const closed = [];
  for (const entry of decision.close) {
    const record = await queue.closeMainRed(root, {
      file: entry.file,
      closedBy,
      evidence: logPath ? `${logPath}: ${entry.evidence}` : entry.evidence,
      at,
    });
    if (record) closed.push(record);
  }
  return closed;
}

// --- the singleton ---------------------------------------------------------------------------------

// The singleton's diagnosis, moved VERBATIM out of bin/land.js (which sits at its
// file-size freeze) and extended with the base decision. Returns `{ triage, gateSeconds, requeued,
// landBaseRed, baseRed }`: `triage` is what the job record carries (null when the pass did not run),
// `gateSeconds` has the rerun added to the gate's own, `requeued: true` means the job was parked
// `base_broken` via `queue.requeueBaseBroken` (today's behaviour, reachable only with the flag off),
// and `landBaseRed: true` means every failing file is main's debt and the caller must land the train.
//
// The pass is SKIPPED — reason untouched, `job.triage = null`, one `triage skipped (<why>)` line —
// when the gate reason is not a test failure, when the verdict came from the cache, when the repo
// turned it off, and (inside `triageFailures`) when the log names no file or too many files. A rerun
// that cannot RUN is not a verdict about base either: the failure is reported exactly as the gate found it.
async function triageFailedJob(ctx, { config, job, cached, reason, jobVerdict, built, logFile, workdir, signal, gateSeconds }) {
  const failed = { triage: null, gateSeconds, requeued: false, landBaseRed: false, baseRed: [] };
  const skip = (why) => {
    progress(`job ${job.id}: triage skipped (${why})`);
    queue.updateJob(ctx.root, job.id, { triage: null });
    return failed;
  };
  if (cached || (reason !== 'train_only' && reason !== 'gate_failed') || !(maxFilesBudget(config.triage.maxFiles) > 0)) {
    return failed;
  }
  const record = await triageFailures({ workdir, base: built.base, root: ctx.root, jobId: job.id, logFile, config, signal });
  // A pass that never ran — or never reached a verdict — says WHY in one line, exactly as it did before
  // the move out of bin/land.js (`<why>` is `triageFailures`' own reason), and leaves `job.triage` null:
  // there is no half-diagnosis to report the failure with. A STOPPED rerun is not one of these — it
  // carries its `triage` record into the report, because what ran did run.
  if (record.skipped && !record.triage) return skip(record.skipped);
  const totalGateSeconds = Number(((Number(gateSeconds) || 0) + (record.triage ? record.triage.seconds : 0)).toFixed(3));
  const decision = decideAfterTriage({ triage: record });
  // Every failing file is main's debt and the gate ran every phase it planned — land it and make
  // the debt visible. The caller lands the train (the same CAS a PASS uses) and writes the records.
  if (decision.action === 'land_base_red') {
    progress(`job ${job.id}: every failing file fails on base too and no phase was cut — landing base-red`);
    return { triage: record.triage, gateSeconds: totalGateSeconds, requeued: false, landBaseRed: true, baseRed: decision.baseRed };
  }
  // For the singleton: an all-base-red reading taken from a fail-fast-CUT run is incomplete, and
  // main being red is exactly why the job must not be parked until main moves. The re-gate is the
  // BATCH action (one train, one more gate on the same members), so a singleton reports the
  // failure with the diagnosis attached rather than spending a second gate — never `requeueBaseBroken`.
  if (decision.action === 'regate_no_fail_fast') {
    progress(`job ${job.id}: every failing file is base-red but the gate cut phases (--fail-fast) — reporting, never parking`);
    return { triage: record.triage, gateSeconds: totalGateSeconds, requeued: false, landBaseRed: false, baseRed: [] };
  }
  // Today's behaviour, byte for byte (the old path keeps `requeueBaseBroken` for exactly this case):
  // the rerun ran, so a job whose every failing file fails on base is parked until the target moves.
  // `record.skipped` is non-null for a pass that did not run or did not reach a verdict, and the
  // aborted-rerun case never parks either — a stopped diagnosis is not a verdict.
  const everyOnBase = Boolean(record.triage) && !record.skipped
    && Array.isArray(record.triage.failedOnBase) && record.triage.failedOnBase.length > 0
    && record.failing.every((file) => record.triage.failedOnBase.includes(file));
  if (decision.action === 'today' && everyOnBase) {
    progress(`job ${job.id}: base_broken — ${record.triage.failedOnBase.length} file(s) fail on base too; left queued until ${config.target} moves`);
    queue.requeueBaseBroken(ctx.root, job.id, {
      reason: 'base_broken',
      verdict: jobVerdict,
      gateLog: logFile,
      triage: record.triage,
      timestamps: { ...job.timestamps, gated: queue.nowIso() },
    }, { seconds: null, gateSeconds: totalGateSeconds });
    return { triage: record.triage, gateSeconds: totalGateSeconds, requeued: true, landBaseRed: false, baseRed: [] };
  }
  return { triage: record.triage, gateSeconds: totalGateSeconds, requeued: false, landBaseRed: false, baseRed: [] };
}

module.exports = {
  FAIL_FAST_CUT,
  gateTimeoutMs,
  // The base rerun's budget as a number — the ONE reader of `'unlimited'`, and the proof
  // that the token does not collide with the `> 0` "the base rerun is off" test.
  maxFilesBudget,
  // The lint runner/comparison the culprit scan re-uses instead of writing a second one.
  rerunLintsInWorktree,
  // A lint that crashed on a declared-but-missing package is infra, not a verdict.
  depsCrashOf,
  markDepsCrashes,
  // Whether that runner stages the chain's phases concurrently (`LAND_LINT_CONCURRENT`, on).
  lintsConcurrent,
  // The ONE key a run map is keyed by (phase, not cmd) — every reader of a `rerunLintsInWorktree`
  // result asks through this, so the ctm-lint/memda-lint command collision cannot come back.
  runKey,
  // What a lint identity is re-run AS — never a file path, and `null` (the
  // caller's `inconclusive`) when the identity resolves to no command at all.
  lintRerunPlan,
  lintUnresolvedReason,
  lintClassification,
  lintReplayClassification,
  // The gate's INCONCLUSIVE exit code and its ONE predicate — a run that exits 3 judged no test.
  INCONCLUSIVE_STATUS,
  isInconclusiveStatus,
  lintTimeoutMs,
  admissionLintTimeoutMs,
  DEFAULT_ADMISSION_LINT_TIMEOUT_MS,
  failingCaseRows,
  // incident: the `export-layout` phase's own failing TEST FILES (tools-side path), minus the
  // ones it excused — read by `triageFailures` so such a red is diagnosed instead of skipped.
  exportLayoutFailingFiles,
  // The ONE definition of "the test files this log names as failed" — the runner's terminal lists
  // plus the export-layout rows above. `triageFailures` reads it, and so does the verifier lane
  // (`verifier-unmeasured.js#verdictForRun`), so the two can never name different files.
  failingFilesFromLog,
  baseRedFiles,
  baseOutputOf,
  triageFailures,
  decideAfterTriage,
  reasonAfterTriage,
  finishUnprovenBatch,
  noNewFailuresEnabled,
  recordMainRedFiles,
  mainRedCloseDecision,
  closeMainRedOnPass,
  triageFailedJob,
};
