'use strict';

// The run stage — the `fair-compare run` CLI.
//   fair-compare run --run-id <id> [--state-root d] --cap-usd <n> [--run-cap-usd 15]
//                    [--run-wall-ms 28800000] [--concurrency 3] [--effort <e>]
//                    [--driver dev|fake] [--fake-script <json>] [--rerun <taskId:arm,...>]
//                    [--arms OO,OL,DD,DL] [--dev-port <n>] [--seed-route <providerId>] [--worktree-root d]
//                    [--task <taskId>] [--force-t4]
// `--task <taskId>` restricts the run to ONE task (default: every task in run.json).
// `--force-t4` (test-only; default off) seeds ONE phantom `request_changes` final review into the DL
// lane's dev core.db (bin/lib/fair-compare/force-t4.js) the moment the lane is CREATED — before any
// review exists — so a single real `request_changes` round trips the product's T4 takeover. It is valid
// ONLY with `--arms DL` and a single `--task`, else refused `force_t4_needs_single_dl_task`. (The seed is
// stamped at the lane's BASE commit, which no review head can equal — a review needs a non-empty diff —
// so a review can never REUSE it; a seed placed after H1 would race the lead's own request instead.)
// `--arms` is the arm SUBSET (default: all four). DL is DD continued, so `--arms DL` runs
// the one DL/DD lane and yields the DD row (the first draft) plus the DL row; an unknown/empty id is
// refused before anything starts, and the effective subset is written to `<runRoot>/arms.json`.
// Loads run.json + every task (task.json + brief.md from hiddenRoot), verifies the frozen manifest
// (refusing exit 2 on mismatch) and runs every task.
//
// TWO DRIVERS:
//   * `--driver fake`  — the in-process scripted fake LANE driver; no dev instance, no network.
//   * `--driver dev`   — the real thing: start a throwaway dev CTM, seed the economy route, write the
//                        `default:claude` delegate rung, then launch ONE dev session running
//                        `tools/fair-compare.js run-em …` whose process is the EM (it builds the LANE
//                        driver and runs the tasks). This outer process only waits for
//                        `<runRoot>/em-done.json` and stops the dev instance. fix-up 11: the dev
//                        child's own stdout+stderr is kept at `<runRoot>/dev.log` and its path is
//                        reported as `devLog` in the run's JSON (success and failure), so a dev CTM
//                        that never became healthy can be diagnosed from the run itself.
// No model/session/machine/path literal (interfaces.md).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { binScript, resolveRepoRootByBinDir } = require('@memda/shared/repo-root');
const { RUN_ORDER_ARMS, normalizeArms, ARM_IDS, spendOfRecords } = require('./arms');
const { runTask } = require('./runner');
const { createFakeDriver } = require('./fake-driver');

/**
 * The arm subset a run was asked for. `undefined`/absent -> the full catalogue (`ARM_IDS`, the
 * unchanged default). A comma list (`DL,OO`) is normalized to catalogue order; an unknown or empty id
 * is refused here, BEFORE the manifest check, before any run dir is touched and before any lane/model.
 *
 * @param {object} args parsed flags
 * @returns {{ok:true, arms:string[]}|{ok:false, arms:null, error:string, detail:string}}
 */
function resolveArms(args) {
  if (!args || args.arms === undefined) return { ok: true, arms: [...ARM_IDS] };
  try {
    return { ok: true, arms: normalizeArms(String(args.arms)) };
  } catch (error) {
    return { ok: false, arms: null, error: error.code || 'invalid_arms', detail: String(error.message || error) };
  }
}

/** The `<runRoot>/arms.json` the run writes with its effective subset (the manifest of arms). */
function armsManifestPath(runRoot) {
  return path.join(runRoot, 'arms.json');
}

/**
 * fair-compare (test-only) `--force-t4`: the flag is defined for EXACTLY one shape — a single DL lane on a
 * single task — because the seed writes one phantom row for one ticket and the "older than every real
 * review" rule only holds before that lane's round 1. Any other combination (`--arms DL,OL`, several
 * tasks, no `--task`) is refused with `force_t4_needs_single_dl_task` BEFORE the state root, manifest or
 * any lane is touched.
 *
 * @param {object} args the parsed flags
 * @param {string[]} arms the normalized arm subset
 * @returns {boolean}
 */
function isForceT4Run(args, arms) {
  const singleDl = Array.isArray(arms) && arms.length === 1 && arms[0] === 'DL';
  const singleTask = typeof args.task === 'string' && args.task.trim().length > 0;
  return singleDl && singleTask;
}

/** `--task <id>` restricts the run to that task (the rest of the catalogue is skipped). */
function filterTasks(tasks, taskId) {
  const wanted = taskId === undefined || taskId === null ? '' : String(taskId).trim();
  if (!wanted) return tasks;
  return tasks.filter(({ task }) => String((task && task.taskId) || '') === wanted);
}

/** Write the run's effective arm subset next to `arms/`, so a reader knows exactly which arms ran. */
function writeArmsManifest(runRoot, arms, source) {
  const value = { arms: [...arms], source: String(source || ''), at: new Date().toISOString() };
  fs.writeFileSync(armsManifestPath(runRoot), `${JSON.stringify(value, null, 2)}\n`);
  return value;
}

/** The state root the run directories live under (interfaces.md §"Run directory layout"). */
function defaultStateRoot() {
  const xdg = process.env.XDG_STATE_HOME;
  return xdg && xdg.trim() ? xdg : path.join(os.homedir(), '.local', 'state', 'ctm-memda');
}

/** Parse `--flag value` / `--flag=value` / bare `--flag` into an object (bare flags become true). */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      out[tok.slice(2, eq)] = tok.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      out[tok.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      out[tok.slice(2)] = true;
    }
  }
  return out;
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** The one git runner the runner and the replay module share: `git(args, {cwd})`, never a shell. */
function makeGit() {
  return (args, { cwd } = {}) => execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/**
 * Sum `costUsd.usd` across the records written under `<runRoot>/arms/**`, counting each LANE once.
 *
 * The DD record is NESTED inside the DL lane (the DD row IS the DL lane's first
 * draft), so its `costUsd` is already part of the DL record's cumulative total; summing every record
 * counts a DL task's first draft TWICE. `arms.js#spendOfRecords` keeps one record per lane (DL
 * supersedes its nested DD row), so a DL task contributes its whole-lane total exactly once and
 * OO/OL are unchanged.
 *
 * @param {string} runRoot
 * @returns {number}
 */
function spentSoFar(runRoot) {
  return spendOfRecords(readRecords(runRoot));
}

/** Every record.json under `<runRoot>/arms/**`, for the summary. */
function readRecords(runRoot) {
  const armsDir = path.join(runRoot, 'arms');
  const out = [];
  let taskDirs = [];
  try { taskDirs = fs.readdirSync(armsDir); } catch { return out; } // expected: no arms yet
  for (const taskId of taskDirs) {
    let armDirs = [];
    try { armDirs = fs.readdirSync(path.join(armsDir, taskId)); } catch { continue; } // expected: not a dir
    for (const armEntry of armDirs) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(armsDir, taskId, armEntry, 'record.json'), 'utf8'));
        // The dir names are the ground truth for a record missing its own task/arm fields, so the
        // per-LANE spend dedup (`arms.js#laneSpendRecords`) can still group it.
        out.push({ ...rec, taskId: rec.taskId || taskId, arm: rec.arm || armEntry });
      } catch { /* expected: no record yet */ }
    }
  }
  return out;
}

function loadRun(runRoot, hiddenRoot) {
  const runConfig = JSON.parse(fs.readFileSync(path.join(runRoot, 'run.json'), 'utf8'));
  const tasks = (runConfig.tasks || []).map((taskId) => {
    const dir = path.join(hiddenRoot, 'tasks', taskId);
    const task = JSON.parse(fs.readFileSync(path.join(dir, 'task.json'), 'utf8'));
    const briefText = fs.readFileSync(path.join(dir, 'brief.md'), 'utf8');
    return { task, briefText };
  });
  return { runConfig, tasks };
}

/** The absolute `tools/fair-compare.js` the EM session is launched with. */
function cliPath() {
  return binScript('fair-compare.js', __dirname);
}

/**
 * The dev EM child-process argv. Exported so a test can hand it to the EM's OWN parser
 * (`cmd-run-em.js#parseArgs`) and prove the flags survive the process boundary verbatim — in particular
 * `--force-t4` / `--task`, which the EM must consume (they are inert if only the outer CLI parses them).
 *
 * @param {{cli:string, dev:object, runId:string, runRoot:string, emDone:string, ownerCtmDir:string,
 *   attemptTs:string, arms:string[], args:object}} ctx
 * @returns {string[]}
 */
function buildEmArgs({ cli, dev, runId, runRoot, emDone, ownerCtmDir, attemptTs, arms, args = {} }) {
  const emArgs = [
    cli, 'run-em', '--dev-port', String(dev.ctmPort), '--data-dir', dev.dataDir, '--run-id', String(runId),
    '--state-root', path.dirname(path.dirname(runRoot)), '--cap-usd', String(num(args['cap-usd'], 0)),
    '--run-cap-usd', String(num(args['run-cap-usd'], 15)), '--run-wall-ms', String(num(args['run-wall-ms'], 28800000)),
    '--concurrency', String(num(args.concurrency, 3)), '--em-done', emDone, '--owner-ctm-dir', ownerCtmDir,
    // fix-up 15: the per-attempt ledger dir this attempt's records are stamped with and snapshotted to.
    '--ledgers-dir', path.join(runRoot, 'dev-ledgers', attemptTs),
    // The effective subset is passed to the EM verbatim, so the dev path runs exactly the arms
    // the CLI asked for (the EM re-validates it).
    '--arms', arms.join(','),
  ];
  if (args.effort !== undefined) emArgs.push('--effort', String(args.effort));
  // fair-compare (test-only) `--force-t4` / `--task`: passed to the EM verbatim so the dev path runs
  // exactly the one DL lane / one task the flag was validated for.
  if (args['force-t4']) emArgs.push('--force-t4');
  if (args.task) emArgs.push('--task', String(args.task));
  // fix-up 17 (D): `--rerun` (`<taskId:arm>` or `<arm>`, comma-separated) MUST reach the EM too. It
  // was honoured by the in-process fake path only, so a real (`--driver dev`) run silently replayed
  // every arm — including the ones whose final records the caller wanted KEPT. Passed verbatim (the
  // EM parses it), and only when given, so a run without it is byte-for-byte the old command.
  if (args.rerun) emArgs.push('--rerun', String(args.rerun));
  return emArgs;
}

/** Wait for `<runRoot>/em-done.json` to appear (the outer process has no other work). */
async function waitForEmDone(emDone, { timeoutMs, pollMs = 2000, now = Date.now, sleep } = {}) {
  const wait = sleep || ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  const deadline = now() + timeoutMs;
  for (;;) {
    try { return JSON.parse(fs.readFileSync(emDone, 'utf8')); } catch { /* expected: not written yet */ }
    if (now() >= deadline) return null;
    await wait(pollMs);
  }
}

/** The tools checkout root (each replay clone borrows node_modules from it). */
// The tools checkout root, resolved by the bin-dir PROBE (packages/shared/repo-root) rather than by counting
// `..`s: it is the deps source every replay clone borrows `node_modules` from (runner.js
// prepareCloneEnv), and a hand-computed path that lands in a directory holding no dependencies grades
// every head unresolved (silent all-fail).
function repoRoot() {
  return resolveRepoRootByBinDir(__dirname);
}

/**
 * fix-up 11: the file under the run root the dev child's own stdout+stderr is written to — the only
 * diagnostic for a dev CTM that never becomes healthy (the run path has no other sink for dev.sh).
 * Mirrors `probe --preflight` (cmd-probe.js), which writes `<probeRoot>/dev.log`.
 */
function devLogPath(runRoot) {
  return path.join(runRoot, 'dev.log');
}

/** In-process run (the fake driver). */
async function runInProcess({ runId, runRoot, hiddenRoot, runConfig, tasks, args, arms, io }) {
  const script = args['fake-script'] ? JSON.parse(String(args['fake-script'])) : {};
  const driver = createFakeDriver({ script, git: makeGit() });
  const caps = {
    concurrency: num(args.concurrency, 3),
    totalUsd: num(args['cap-usd'], 0),
    runUsd: num(args['run-cap-usd'], 15),
    runWallMs: num(args['run-wall-ms'], 28800000),
    effort: args.effort !== undefined ? args.effort : null,
  };
  const rerunArms = args.rerun ? String(args.rerun).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const deps = {
    driver,
    git: makeGit(),
    replay: require('./replay-repo'),
    depsSourceRoot: repoRoot(),
    clock: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    readCost: driver.readCost ? driver.readCost.bind(driver) : (() => null),
    spentSoFar: () => spentSoFar(runRoot),
    rerunArms,
    log: typeof io.write === 'function' ? io.write : () => {},
  };
  const records = [];
  // fair-compare (test-only) `--force-t4`: the in-process (fake-driver) run seeds the phantom row too,
  // so a scripted run can exercise the takeover path with no dev instance.
  const forceT4 = Boolean(args['force-t4']);
  for (const { task, briefText } of tasks) {
    const recs = await runTask({ task, runRoot, hiddenRoot, runConfig, arms, seed: runConfig.seed, caps, deps, briefText, rerunArms, forceT4 });
    for (const r of recs) records.push(r);
  }
  return { exitCode: 0, json: summarize(runId, records, runRoot, arms) };
}

/** The dev-CTM orchestration: start dev → seed route → default rung → EM session → wait. */
async function runViaDev({ runId, runRoot, hiddenRoot, runConfig, args, arms, io }) {
  const { startDevInstance, primaryDataDir } = require('./dev-instance');
  const { createLaneDriver } = require('./dev-driver');
  const write = typeof io.write === 'function' ? io.write : () => {};
  const fetchImpl = io.fetch || fetch;
  const WebSocketImpl = io.WebSocket || undefined;

  // fix-up 11: keep the dev child's stdout+stderr as `<runRoot>/dev.log` (as `probe --preflight`
  // does) and surface its path as `devLog` in the run's JSON — on success AND on failure, because the
  // boot failure this exists for happens before any record is written.
  const devLog = devLogPath(runRoot);
  let logStream = io.devLogStream || null;
  if (!logStream) {
    try { logStream = fs.createWriteStream(devLog, { flags: 'a' }); } catch { logStream = null; /* expected: the path is surfaced either way */ }
  }

  const env = runConfig.caps && runConfig.caps.effort ? { } : {};
  let dev = null;
  let driver = null;
  // fix-up 15: this attempt's OWN dev-ledger snapshot dir (`dev-ledgers/<attempt-ts>/`). The EM stamps
  // it on every RunRecord, and the teardown snapshot below writes THERE — so a re-run of the same
  // run-id accumulates one dir per attempt instead of overwriting the previous attempt's ledgers.
  const attemptTs = String(typeof io.now === 'function' ? io.now() : Date.now());
  try {
    dev = await startDevInstance({
      worktreeRoot: args['worktree-root'] ? String(args['worktree-root']) : undefined,
      seedRouteProviderId: args['seed-route'] ? String(args['seed-route']) : '',
      network: args['network'] ? String(args['network']) : undefined,
      env,
      // `io.deps` are the dev-instance injection seams (tests); the real run passes none.
      deps: { fetchImpl, log: write, logStream, ...(io.deps || {}) },
    });

    const emDone = path.join(runRoot, 'em-done.json');
    try { fs.rmSync(emDone, { force: true }); } catch { /* expected: nothing to remove */ }

    driver = createLaneDriver({ ctmPort: dev.ctmPort, token: dev.token, dataDir: dev.dataDir, fetch: fetchImpl, WebSocket: WebSocketImpl, log: write });
    // (c) the stored `default:claude` rung → the economy model/route, so `model_tier:'economy'` resolves.
    const economy = (runConfig.models && runConfig.models.economy) || {};
    if (economy.model) await driver.setDefaultRung({ model: economy.model, route: economy.route || '' });

    // (d) ONE dev session whose process is the EM. fix-up 9 (E1): the OUTER process resolves the PRIMARY
    // CTM data dir (its own `CTM_DATA_DIR` is unset) and passes it down — the EM session inherits
    // `CTM_DATA_DIR=<devDir>`, so it must never resolve the primary dir from its own env.
    const ownerCtmDir = primaryDataDir({ ...process.env, ...(io.env || {}) });
    const emArgs = buildEmArgs({
      cli: cliPath(), dev, runId, runRoot, emDone, ownerCtmDir, attemptTs, arms, args,
    });
    await driver.openSession({ cwd: runRoot, cmd: 'node', args: emArgs, label: `fair-compare em ${runId}` });

    // (e) wait for em-done.json.
    const done = await waitForEmDone(emDone, { timeoutMs: num(args['run-wall-ms'], 28800000) + 600000, sleep: io.sleep, now: io.now });
    const records = readRecords(runRoot);
    const json = summarize(runId, records, runRoot, arms);
    return { exitCode: done && done.ok === false ? 1 : 0, json: { ...json, devLog, em: done || { ok: false, error: 'em_timeout' } } };
  } catch (error) {
    // fix-up 11: report the failure WITH the `devLog` path, so the dev instance's own output can be
    // read from the run itself (e.g. a dev CTM that never became healthy).
    const message = String((error && (error.code || error.message)) || error);
    return { exitCode: 1, json: { ...summarize(runId, readRecords(runRoot), runRoot, arms), ok: false, error: message, devLog } };
  } finally {
    if (driver && typeof driver.close === 'function') { try { driver.close(); } catch { /* expected: already closed */ } }
    // fix-up 13 (C): snapshot the dev instance's OWN core.db + usage.db into `<runRoot>/dev-ledgers/`
    // BEFORE the dev data dir is deleted, so `report --replay`/`recost` can still read the ledgers
    // afterwards. READ-ONLY source, a child process with its own deadline; keys/ and memda-brain.db are
    // never copied. Best-effort — a snapshot problem never blocks teardown.
    if (dev && dev.dataDir) {
      try {
        const { snapshotDevLedgers } = require('./dev-instance');
        await snapshotDevLedgers({ dataDir: dev.dataDir, runRoot, subdir: attemptTs, deps: io.deps });
      } catch { /* expected: teardown never throws */ }
    }
    if (dev) { try { await dev.stop(); } catch { /* expected: teardown never throws */ } }
    // The devLog file survives for the operator (the dev data dir does not); close the writer we own.
    if (logStream && typeof logStream.end === 'function') { try { logStream.end(); } catch { /* expected: already ended */ } }
  }
}

function summarize(runId, records, runRoot, arms) {
  // fix-up 14: the run JSON carries each record's transient-read retry count AND their total, so an
  // operator (and `report`) can see how much of a run the dev CTM's transient refusals cost.
  const rows = records.map((r) => ({
    taskId: r.taskId,
    arm: r.arm,
    status: r.status,
    head: r.head,
    costUsd: { usd: r.costUsd ? r.costUsd.usd : null },
    wallMs: r.wallMs,
    emNudges: r.emNudges,
    emRetries: Number(r.emRetries) || 0,
    rounds: Array.isArray(r.rounds) ? r.rounds.length : 0,
  }));
  return {
    ok: true,
    runId,
    arms: Array.isArray(arms) ? [...arms] : [...ARM_IDS],
    records: rows,
    emRetries: rows.reduce((total, row) => total + row.emRetries, 0),
    spentUsd: spentSoFar(runRoot),
  };
}

/**
 * @param {string[]} argv the args after the `run` subcommand
 * @param {{write?:Function, fetch?:Function, WebSocket?:Function, sleep?:Function, now?:Function}} [io]
 * @returns {Promise<{exitCode:number, json:object}>}
 */
async function run(argv = [], io = {}) {
  const args = parseArgs(argv);
  const runId = args['run-id'] ? String(args['run-id']) : '';
  if (!runId) return { exitCode: 1, json: { ok: false, error: 'missing_run_id' } };
  if (args['cap-usd'] === undefined) return { exitCode: 1, json: { ok: false, error: 'missing_cap_usd' } };

  // Refuse an unknown/empty arm subset FIRST — before the state root is resolved, before the
  // manifest is verified and before any lane or model starts.
  const chosen = resolveArms(args);
  if (!chosen.ok) return { exitCode: 1, json: { ok: false, error: chosen.error, detail: chosen.detail } };

  // fair-compare (test-only) `--force-t4`: valid ONLY for a single DL lane on a single task. Refused
  // here, before the state root/manifest/lane, exactly as the arm subset is.
  if (args['force-t4'] && !isForceT4Run(args, chosen.arms)) {
    return { exitCode: 1, json: { ok: false, error: 'force_t4_needs_single_dl_task' } };
  }

  const stateRoot = args['state-root'] ? String(args['state-root']) : defaultStateRoot();
  const runRoot = path.join(stateRoot, 'fair-compare', runId);
  const hiddenRoot = path.join(stateRoot, 'fair-compare-hidden', runId);

  // Freeze gate: refuse (exit 2) if the manifest does not match the frozen inputs.
  try {
    const { verifyManifest } = require('./manifest');
    verifyManifest({ runRoot, hiddenRoot });
  } catch (err) {
    return { exitCode: 2, json: { ok: false, error: 'manifest_mismatch', detail: String((err && (err.message || err.code)) || err) } };
  }

  // Record the effective subset in the run dir (the manifest of arms) before any lane starts.
  try { writeArmsManifest(runRoot, chosen.arms, 'run'); } catch { /* expected: a run dir that vanished is reported by loadRun below */ }

  const { runConfig, tasks: allTasks } = loadRun(runRoot, hiddenRoot);
  // `--task <id>` restricts the run to that one task (needed by `--force-t4`, useful alone).
  const tasks = filterTasks(allTasks, args.task);
  if (args.task && !tasks.length) {
    return { exitCode: 1, json: { ok: false, error: 'unknown_task', detail: String(args.task) } };
  }
  const kind = String(args.driver || 'dev');
  if (kind === 'fake') return runInProcess({ runId, runRoot, hiddenRoot, runConfig, tasks, args, arms: chosen.arms, io });
  return runViaDev({ runId, runRoot, hiddenRoot, runConfig, args, arms: chosen.arms, io });
}

module.exports = {
  run, parseArgs, spentSoFar, readRecords, defaultStateRoot, waitForEmDone,
  RUN_ORDER_ARMS, resolveArms, armsManifestPath, writeArmsManifest,
  devLogPath, runViaDev, summarize,
  // fair-compare (test-only) `--force-t4` / `--task` (exported for the focused test).
  isForceT4Run, filterTasks, buildEmArgs,
};
