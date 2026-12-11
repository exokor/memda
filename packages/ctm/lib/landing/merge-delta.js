'use strict';
// Merge-delta selection, in SHADOW mode.
//
// For a merge train T = commit-tree(tree, [B, P]) the two-sided rule says
// a test that neither side of the merge changes keeps the result it already had on that side, so the
// safe Node test set is S = sel(B→T) ∩ sel(P→T). This module COMPUTES S and records it on the job's
// `gate.intersection` telemetry — nothing else. The gate keeps running today's selection
// (`--plan-base B`); ENFORCING S is a later, gated step, and what gates it is the open question
// this shadow record is the instrument for.
//
// Every precondition is a FALLBACK here, never a failure: a missing proof for tree(B), a
// broken proof chain, a broad plan on either side, a planner that cannot run, or LAND_MERGE_DELTA=0
// all return `{ mode: 'fallback', reason, detail }`, and the train gates exactly as it did before
// this module existed. Nothing here can change a gate argv, a verdict or a landing outcome.
//
// `planner` is injectable and defaults to the real spawn (`node <trainDir>/bin/test-plan.js`), so
// the unit tests never start a child process (tests/ is a no-spawn tier: tools/tier-placement-lint.js
// rejects a spawning test in tests/). The default resolves the planner FROM THE TRAIN WORKTREE,
// which is what tools/test-gate.sh already does ($SCRIPT_ROOT/bin/test-plan.js, test-gate.sh:1282):
// the planner belongs to the repository whose tests are being planned, and the train worktree is a
// checked-out copy of exactly that repository.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const proof = require('./proof');
const queue = require('./queue');
const state = require('./state');
const { childEnv, revParse } = require('./git');
// The train worktree's own bin directory (bin/ in tools, tools/ in the OSS export), probed in THAT tree.
const { binScript } = require('@memda/shared/repo-root');

// The planner is a `test-plan.js` on a repo that is already loaded (it parses the whole impact graph
// in the worst case); 5 minutes is a safety net against a wedged child, not a budget.
const PLANNER_TIMEOUT_MS = 5 * 60 * 1000;

// tools/test-plan.js's disposition for "this file must run in this gate" (its `dispositions[]` rows).
// A broad plan marks every file `scheduled-broad-lane` instead, which is exactly why the caller
// refuses to intersect two plans that are not both narrow.
const RUN_DISPOSITION = 'run';

// The runners' own failure summary, verbatim (tools/test-runner-adapter.js:921-941):
//
//   [test-suite] FAILED (2 file(s)):
//     - tests/foo.test.js: <reasons joined by '; '>
//     - tests/bar.test.js: killed after 300000ms (possible synchronous spin)
//
// `test-suite` is the CTM label and `run-hermetic` the root/memda one
// (test-runner-adapter.js:850), so the label is matched generically. The `  - <file>: …` rows are
// the run's failing test files, relative to the repository the runner ran in.
const FAILED_BLOCK_RE = /^\s*\[[^\]]+\] FAILED \(\d+ file\(s\)\):\s*$/;
const FAILED_ROW_RE = /^\s{2}-\s+(\S+?):\s*(.*)$/;

// The three reads the decision needs, in one object so the unit tests never spawn git (tests/ is a
// no-spawn tier). Production is `realProofs`:
//   treeOf       — `git rev-parse <base>^{tree}`; THROWS on an unresolvable revision, which the
//                  caller records as `plan_error` rather than guessing at a tree.
//   treeHasProof — has tree(B) ever passed a gate under this gates hash?
//   proofChain   — is every commit of mb..P proved?
const realProofs = {
  treeOf: (cwd, rev) => revParse(cwd, `${rev}^{tree}`),
  treeHasProof: (root, query) => proof.treeHasProof(root, query),
  proofChain: (cwd, root, query) => proof.proofChain(cwd, root, query),
};

// --- the planner -------------------------------------------------------------------------

function plannerArgs(trainDir, base) {
  return [
    binScript('test-plan.js', __dirname, { root: trainDir }),
    '--root', trainDir,
    '--mode', 'snapshot',
    '--base', base,
    '--json',
  ];
}

function firstLine(text) {
  return String(text === undefined || text === null ? '' : text)
    .split('\n').map((line) => line.trim()).filter(Boolean)[0] || null;
}

// The default planner: one `node <trainDir>/bin/test-plan.js --mode snapshot --base <base> --json`
// child, resolved from the train worktree. It NEVER throws and never rejects — a failure is
// `{ ok: false, detail }`, which the caller turns into the `plan_error` fallback — and it reports its
// own wall time in milliseconds so two runs can be summed (`plannerMs`) without a second clock
// outside this module.
//
// Returns `{ ok: true, plan: <parsed JSON>, ms }` | `{ ok: false, detail: <first stderr line>, ms }`.
function runPlanner({ trainDir, base }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const done = (result) => resolve({ ...result, ms: Date.now() - started });
    let child;
    try {
      child = spawn(process.execPath, plannerArgs(trainDir, base), {
        cwd: trainDir,
        env: childEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      done({ ok: false, detail: error && error.message ? error.message : String(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (error) {
        /* expected: the planner exited between the deadline firing and this kill */
      }
      finish({ ok: false, detail: `test-plan.js did not finish within ${PLANNER_TIMEOUT_MS}ms` });
    }, PLANNER_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish({ ok: false, detail: error && error.message ? error.message : String(error) }));
    child.on('close', (status) => {
      if (status !== 0) {
        finish({ ok: false, detail: firstLine(stderr) || `test-plan.js exited ${status}` });
        return;
      }
      try {
        finish({ ok: true, plan: JSON.parse(stdout) });
      } catch (error) {
        finish({ ok: false, detail: `unparseable plan JSON: ${error && error.message ? error.message : String(error)}` });
      }
    });
  });
}

// sel(X→T) for one plan: the repo-relative files a narrow plan says must run. A plan that is not an
// object, or that carries no `dispositions[]`, yields the empty set — the caller has already refused
// a broad plan, so "no run rows" is a real (empty) selection, never a reason to fall back.
function runFiles(plan) {
  const rows = plan && Array.isArray(plan.dispositions) ? plan.dispositions : [];
  const files = new Set();
  for (const row of rows) {
    if (row && row.disposition === RUN_DISPOSITION && typeof row.file === 'string' && row.file) files.add(row.file);
  }
  return files;
}

// --- the selection ----------------------------------------------------------------

// S = sel(B→T) ∩ sel(P→T), computed in the train worktree T and recorded — never enforced.
//
// Returns `{ mode: 'merge-delta', files, sizes: { fromBase, fromTip, intersection }, plannerMs }`
// on success, or `{ mode: 'fallback', reason, detail }` for every precondition miss:
//
//   disabled      — LAND_MERGE_DELTA === '0' (the kill switch; "No env flag except the
//                   kill-switch"). Checked first: the switch is a cheap short-circuit, and it must
//                   hold even when the proofs below are missing.
//   no_base_proof — (a) no PASS proof exists for tree(B) under this gates hash, so the base side of
//                   the merge was never tested and the coverage induction has no first step.
//   chain_broken  — (b) some commit on `rev-list --first-parent mb..P` has no proof for
//                   (tree(c), planBaseTree(c)).
//   broad_plan    — (c) either plan is a fallback to the broad lane, whose "run" set is the whole
//                   inventory and whose intersection would be a full run wearing a narrow plan's name.
//   plan_error    — (c) the planner could not run or did not print JSON (detail = its first stderr
//                   line), or a git read behind (a)/(b) failed.
//
// `base`/`tip` are revisions (commit oids in the runner's call), `trainDir` is the train worktree,
// `root` the landing state directory. `planner` and `proofs` are injected by the unit tests;
// production uses `runPlanner` and `realProofs`.
async function mergeDeltaSelection({
  trainDir, root, base, tip, gatesHash, env = process.env, planner = runPlanner, proofs = realProofs,
} = {}) {
  if (env && env.LAND_MERGE_DELTA === '0') return { mode: 'fallback', reason: 'disabled', detail: null };

  const baseTree = proofs.treeOf(trainDir, base);
  if (!proofs.treeHasProof(root, { tree: baseTree, gatesHash })) {
    return { mode: 'fallback', reason: 'no_base_proof', detail: `no PASS proof for tree ${baseTree} (base ${base})` };
  }

  const chain = proofs.proofChain(trainDir, root, { base, tip, gatesHash });
  if (!chain.ok) {
    return {
      mode: 'fallback',
      reason: 'chain_broken',
      detail: `${chain.missing.length} commit(s) of ${chain.checked} unproven: ${chain.missing.join(', ')}`,
    };
  }

  const plans = [];
  let plannerMs = 0;
  for (const side of [base, tip]) {
    // The two passes are sequential on the ONE host this queue owns (host contention remains real):
    // they are cheap next to a gate, but there is no reason to add needless load to the machine.
    // eslint-disable-next-line no-await-in-loop
    const result = await planner({ trainDir, root, base: side, env });
    plannerMs += result && Number.isFinite(result.ms) ? result.ms : 0;
    if (!result || !result.ok) {
      return { mode: 'fallback', reason: 'plan_error', detail: (result && result.detail) || 'planner returned no result' };
    }
    plans.push(result.plan);
  }
  const broadSide = plans.findIndex((plan) => plan && plan.fallback === true);
  if (broadSide !== -1) {
    return {
      mode: 'fallback',
      reason: 'broad_plan',
      detail: `plan(${broadSide === 0 ? 'B' : 'P'}) fell back to the broad lane`,
      plannerMs,
    };
  }

  const fromBase = runFiles(plans[0]);
  const fromTip = runFiles(plans[1]);
  const files = [...fromBase].filter((file) => fromTip.has(file)).sort();
  return {
    mode: 'merge-delta',
    files,
    sizes: { fromBase: fromBase.size, fromTip: fromTip.size, intersection: files.length },
    plannerMs,
  };
}

// --- the shadow record ----------------------------------------------------------

// The gate telemetry shape `gateSelectionTelemetry` builds (bin/land.js), with every field
// "unknown". A shadow record only exists AFTER a gate ran, so a gate that wrote no `--selection-out`
// (a repository whose `gates[].run` is a plain script, or this repository's own queue fixtures) still
// gets a telemetry object — one that says "the gate ran and said nothing", which is the truth.
const UNKNOWN_TELEMETRY = Object.freeze({
  mode: null, planBase: null, selected: null, executed: null, cached: null,
  missReasons: null, fallbackReason: null,
});

// `gate.intersection` is written on the 3.9 kB job record, so it carries the SHAPE of the measurement
// and not the measurement: |S| can be hundreds of files, and every job file and every metrics row
// would pay for the list forever. The full S goes to `<root>/logs/<jobId>.merge-delta.json` and the
// job keeps `sHash = sha256(S.join('\n'))` — enough to compare two jobs' selections, or to re-read the
// list from the log directory.
function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function readLogText(file) {
  if (!file) return null;
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    /* expected: the log is written by the runner; if it is gone there is simply no evidence to parse */
    return null;
  }
}

// The Node test files a runner reported as FAIL, or null when the log carries no runner failure block
// at all. NULL IS NOT "NONE": an empty array means "a block was found and every failing file is in
// S", which is the answer this exists to collect; null means "the log cannot say" (the gate
// failed in a lint phase, or the file was pruned).
function failingFiles(logText) {
  // One parser for the runner's failure block: train.failedFilesFromLog
  // reads the same `[<label>] FAILED (N file(s)):` block and `  - <file>: …` rows; `raw` is the
  // files exactly as printed (S is compared in the log's own terms), `sawBlock` the null/[] split.
  const parsed = require('./train').failedFilesFromLog(logText);
  return parsed.sawBlock ? [...parsed.raw].sort() : null;
}

// After a FAIL, the failing Node test files that are NOT in S. `[]` is a real, encouraging
// answer (every file the gate failed is one S said to run); null means the log could not be read.
function outsideFailing(failing, files) {
  if (!failing) return null;
  const selected = new Set(files || []);
  return failing.filter((file) => !selected.has(file)).sort();
}

// Attach the shadow record to this run's `gate` telemetry. Returns the telemetry object the
// job record and the terminal metrics row carry. `shadow` is the value `runGate`'s `onTrainReady`
// returned; `telemetry` is `gateSelectionTelemetry(result.selection)` (possibly null).
function recordIntersection(telemetry, shadow, { root, jobId, trainId = null, verdict, logFile } = {}) {
  const files = shadow && shadow.mode === 'merge-delta' && Array.isArray(shadow.files) ? shadow.files : null;
  if (files) {
    queue.ensureLogsDir(root);
    // Keyed by the TRAIN id (the batch id for a batch, the job id for a singleton), so a
    // batch has one shadow record the whole train shares.
    state.writeJsonAtomic(path.join(root, 'logs', `${trainId || jobId}.merge-delta.json`), {
      contract: state.CONTRACT,
      jobId,
      trainId,
      mode: shadow.mode,
      sizes: shadow.sizes || null,
      plannerMs: Number.isFinite(shadow.plannerMs) ? shadow.plannerMs : null,
      files,
    });
  }
  const intersection = {
    shadow: true,
    mode: shadow && shadow.mode ? shadow.mode : null,
    reason: shadow && shadow.reason ? shadow.reason : null,
    sizes: shadow && shadow.sizes ? shadow.sizes : null,
    plannerMs: shadow && Number.isFinite(shadow.plannerMs) ? shadow.plannerMs : null,
    sHash: files ? sha256(files.join('\n')) : null,
    // Only a FAIL can have a failing file: a PASS ran S inside a green gate, and a stopped gate ran no
    // verdict at all.
    outsideFailing: verdict === 'FAIL' ? outsideFailing(failingFiles(readLogText(logFile)), files) : null,
  };
  return { ...(telemetry || UNKNOWN_TELEMETRY), intersection };
}

// --- the report --------------------------------------------------------------

// Every job whose `gate.intersection` this module wrote — i.e. every merge train it gated.
function shadowRows(root) {
  return queue.listJobs(root)
    .map((job) => job && job.gate && job.gate.intersection)
    .filter((row) => row && typeof row === 'object');
}

// The shadow data: n trains, n per mode (and per fallback reason), the median |S| as a percentage
// of |sel(B→T)|, the median planner time, and the count of FAILED trains with a failing file OUTSIDE
// S. The last number is the one that decides enforcement: it enforces only when no failing test outside
// S was found across the sample AND the median |S|/|sel(B→T)| is ≤ 0.5.
function mergeDeltaReport(root) {
  const rows = shadowRows(root);
  const modes = {};
  const ratios = [];
  const plannerMs = [];
  let outsideFailingTrains = 0;
  for (const row of rows) {
    const key = row.mode === 'merge-delta' ? 'merge-delta' : `fallback:${row.reason || 'unknown'}`;
    modes[key] = (modes[key] || 0) + 1;
    if (row.sizes && Number.isFinite(row.sizes.fromBase) && row.sizes.fromBase > 0 && Number.isFinite(row.sizes.intersection)) {
      ratios.push((row.sizes.intersection / row.sizes.fromBase) * 100);
    }
    if (Number.isFinite(row.plannerMs)) plannerMs.push(row.plannerMs);
    if (Array.isArray(row.outsideFailing) && row.outsideFailing.length > 0) outsideFailingTrains += 1;
  }
  const percent = queue.median(ratios);
  return {
    shadow: true,
    trains: rows.length,
    modes,
    // The decision inputs, spelled the same way the decision rule reads them.
    medianPercentOfBase: percent === null ? null : Number(percent.toFixed(1)),
    medianPlannerMs: queue.median(plannerMs),
    outsideFailingTrains,
  };
}

function reportLines(report) {
  const modes = Object.entries(report.modes).sort(([a], [b]) => a.localeCompare(b));
  const percent = report.medianPercentOfBase === null ? '?' : `${report.medianPercentOfBase}%`;
  const planner = report.medianPlannerMs === null ? '?' : `${report.medianPlannerMs}ms`;
  return [
    `merge-delta shadow: ${report.trains} train(s)`,
    ...(modes.length ? modes.map(([mode, count]) => `  ${mode}: ${count}`) : ['  (no merge train has been gated with shadow telemetry yet)']),
    `median |S| / |sel(B→T)|: ${percent}`,
    `median plannerMs: ${planner}`,
    `failed trains with a failing file outside S: ${report.outsideFailingTrains}`,
  ];
}

module.exports = {
  FAILED_BLOCK_RE,
  FAILED_ROW_RE,
  realProofs,
  plannerArgs,
  runPlanner,
  runFiles,
  mergeDeltaSelection,
  recordIntersection,
  failingFiles,
  outsideFailing,
  shadowRows,
  mergeDeltaReport,
  reportLines,
};
