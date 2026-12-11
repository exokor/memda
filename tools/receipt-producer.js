#!/usr/bin/env node
'use strict';
// THE DETACHED DRIVER that produces whole-file pass receipts.
//
// Launched by `packages/ctm/lib/landing/receipt-producer.js#request` as a `tools/durable-job.js`
// transient unit (its own systemd cgroup, `RuntimeMaxSec=<deadline>`), never awaited by the landing
// runner's drain loop. It:
//   0. reads its ordered WORKLIST (`--worklist`, a JSON file `request` wrote) and drains it SERIALLY,
//      one (file, layout) at a time, until its deadline is near; for EACH row it:
//   1. creates (or reuses) a dedicated worktree at `--tip` under `<store>/../wt`;
//   2. materializes the tree's dependencies there with the repo's own materializer
//      (`tools/deps-doctor.js --materialize`, as `tools/lib-tree-subs.sh` chooses its `--source`; never
//      `npm install`/`npm ci`);
//   3. runs the project's OWN sanctioned producer in that worktree — `bash tools/deflake.sh <file> 3`
//      for the tools layout (already brokered through `tools/with-test-slots.js`), or
//      `node tools/export-layout-deflake.js --file <file>` for the export layout. Only a GREEN campaign
//      writes a receipt (`whole-file-pass-receipt.js#writeReceipt`), so a red/incomplete run simply
//      leaves none;
//   4. re-reads the receipt, verifies it with `receiptVerdict` against `--tip`, and only then COPIES
//      it into the store (`<store>/<same relative receipt path>`). A stale/forged receipt is never
//      stored, so the sweep's later read can trust the store exactly as much as the tree;
//   5. cleans the worktree's generated `.deflake` files (ONLY inside that dedicated worktree) and
//      appends one history line per file.
//
// The SINGLE claim (`<store>/../claim.json`) is held for the WHOLE batch and released ONCE at the end
// (a `--file/--layout` single-row launch keeps releasing it after that one row, as before).
//
// A red run writes NO store copy and the history line carries the verdict and the deflake log path.
// The row then simply stays `receipt_missing` — no receipt, no release.
//
//   node tools/receipt-producer.js --tip <sha> --worklist <path> \
//        --store <dir> --claim <path> [--repo <root>] [--deadline-ms N] [--log <path>] [--help]
//   node tools/receipt-producer.js --tip <sha> --file <tools path> --layout tools|export \
//        --store <dir> --claim <path> [--repo <root>] [--deadline-ms N] [--log <path>] [--help]   (single row)

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const receiptLib = require('./whole-file-pass-receipt');
const producer = require('../packages/ctm/lib/landing/receipt-producer');
// Platform seam: the platform's own shell
// runs the tools-layout deflake, through `userCommandInvocation()`. Spelling that primitive raw here
// would be a platform-seam-lint pattern-11 site outside packages/shared/platform/ (the lint ratchet's infra area).
const { userCommandInvocation, quotePosix } = require('../packages/shared/platform/shell');
// The worktree's repo-root script directory: `tools/` here, `tools/` in the memda-oss export (the export
// renames the repo-root `tools/`), so a literal 'bin' finds no producer there and reads every campaign red.
const { binDirName } = require('../packages/shared/repo-root');
const REPO_BIN_DIR = binDirName(__dirname);

// The ONE launcher the producer is started through (see `spawnDetached`): a transient systemd --user
// SERVICE, so the producer is NOT in the landing runner's cgroup and a runner-scope teardown cannot
// SIGTERM it mid-file. Reached by absolute path through THIS node (`tools/durable-job.js` is a module).
const DURABLE_JOB = path.join(__dirname, 'durable-job.js');
const DRIVER = __filename;
const DEFAULT_DEADLINE_MS = 5400000;
const DEFLAKE_RUNS = 3;
const LAYOUTS = new Set(['tools', 'export']);
// Stop STARTING a new worklist row once less than this much of the run's budget remains, so the loop
// can release the claim and exit cleanly before `tools/bounded.js` kills it (remaining rows wait for the
// next sweep — the same `receipt_missing` hold, picked up again then).
const DEADLINE_MARGIN_MS = 60000;
const LOGS_NAME = 'logs';
const JOBS_NAME = 'jobs';
const WT_NAME = 'wt';
const HISTORY_NAME = 'history.jsonl';

const USAGE = 'usage: node tools/receipt-producer.js --tip <sha> --worklist <path> '
  + '--store <dir> --claim <path> [--repo <root>] [--deadline-ms N] [--log <path>]\n'
  + '       node tools/receipt-producer.js --tip <sha> --file <tools path> --layout tools|export '
  + '--store <dir> --claim <path> [--repo <root>] [--deadline-ms N] [--log <path>]';

function parseArgs(argv) {
  const o = { deadlineMs: DEFAULT_DEADLINE_MS };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { o.help = true; continue; }
    const next = () => argv[i += 1];
    if (arg === '--tip') o.tip = next();
    else if (arg === '--worklist') o.worklist = next();
    else if (arg === '--file') o.file = next();
    else if (arg === '--layout') o.layout = next();
    else if (arg === '--store') o.store = next();
    else if (arg === '--claim') o.claim = next();
    else if (arg === '--repo') o.repo = next();
    else if (arg === '--log') o.log = next();
    else if (arg === '--deadline-ms') o.deadlineMs = Number(next());
    else o.error = `unknown argument '${arg}'`;
  }
  return o;
}

// The driver OWNS its per-launch log. A durable-job unit's stdout is its own `<job dir>/output.log`,
// which the landing store does not keep, so `spawnDetached` passes `--log <path>` and the driver
// appends its own stdout/stderr to the same file under `logs/` the old bounded launch used. Appends
// (never truncates), so a relaunch onto the same path keeps any earlier lines.
function redirectOutput(logPath) {
  let fd;
  try {
    fd = fs.openSync(logPath, 'a');
  } catch (error) {
    /* expected: an unwritable log path (a lost logs/ dir) must not stop the run — the durable-job
       unit's own output.log still carries stdout/stderr, so the run keeps its earlier behaviour */
    return false;
  }
  const write = (chunk, encoding, callback) => {
    const enc = typeof encoding === 'string' ? encoding : 'utf8';
    const cb = typeof encoding === 'function' ? encoding : callback;
    fs.writeSync(fd, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), enc));
    if (typeof cb === 'function') cb();
    return true;
  };
  process.stdout.write = write;
  process.stderr.write = write;
  return true;
}

// Read the ordered worklist `request` wrote: `{tip, rows: [{file, layout}]}`. Returns the validated
// rows, or null when the file is unreadable/torn or carries a row this driver cannot run (a non-object
// row, a missing file, an unknown layout) — the caller then exits 2, exactly as for any argument error.
function readWorklist(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    /* expected: no worklist file (a torn/aborted write) — the caller reports a usage error and exits */
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    /* expected: a torn/corrupt worklist — the caller reports a usage error and exits */
    return null;
  }
  const rows = parsed && Array.isArray(parsed.rows) ? parsed.rows : null;
  if (!rows || !rows.length) return null;
  const out = [];
  for (const row of rows) {
    if (!row || typeof row.file !== 'string' || !row.file || !LAYOUTS.has(row.layout)) return null;
    out.push({ file: row.file, layout: row.layout });
  }
  return out;
}

// ── git (sync fs / process launch is fine here: `tools/` is not the CTM main-thread lint's surface) ──

function runGit(cwd, args) {
  const res = spawnSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return {
    status: typeof res.status === 'number' ? res.status : 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function runOrThrow(cwd, args) {
  const res = runGit(cwd, args);
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr.trim().slice(-400)}`);
  }
  return res;
}

// ── dependency materialization ────────────────────────────────────────────────────────────────
// `TREE_SUBS` is `tools/deps-doctor.js`'s exported list -- the ONE list,
// READ here, never re-declared -- through the SAME child-process probe
// `tools/lib-tree-subs.sh#ctm_load_tree_subs` uses, NOT a module `require`. A literal `require` of
// deps-doctor is a static import edge: the test-reach graph (`tools/test-reach-lint.js`) then made
// every test that reaches this driver -- and, through `lib/landing/receipt-producer.js`'s lazy
// `driverModule()`, every landing test that reaches `auto-quarantine.js` -- also reach deps-doctor's
// whole closure, pushing deps-doctor over 25 % of the suite and past the hub ceiling
// (a fix-forward). The probe reads the SAME value
// through the SAME idiom the shell loader already uses; the rule and the value are unchanged.
// `run` is injectable (test seam) so the probe-failed branch is driven without breaking the tree.
function treeSubs(run = spawnSync) {
  const res = run(process.execPath, [
    '-e', "for (const s of require(process.argv[1]).TREE_SUBS) console.log(s || '.')",
    path.join(__dirname, 'deps-doctor.js'),
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (!res || res.status !== 0) return null;
  return String(res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean)
    .map((sub) => (sub === '.' ? '' : sub));
}

// The SAME source rule `tools/lib-tree-subs.sh#ctm_dep_source` states: `<repo-root>` when any TREE_SUBS
// tree under it already has `node_modules`, else the canonical checkout (the parent of the git common
// dir) the worktree borrows installs from, else `<repo-root>` again.
// `probe` and `git` are injectable (test seams) and default to the real readers above: a unit test
// drives the "list unreadable", "a TREE_SUBS tree carries an install" and canonical-checkout paths
// without a repo.
function dependencySource(root, probe = treeSubs, git = runGit) {
  const subs = probe();
  // A tree without the materializer simply borrows from itself (the list could not be read).
  if (!subs) return root;
  for (const sub of subs) {
    if (fs.existsSync(path.join(root, sub || '.', 'node_modules'))) return root;
  }
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const dir = common.status === 0 ? common.stdout.trim() : '';
  if (dir && dir !== '.') {
    const canonical = path.dirname(dir);
    if (canonical !== path.resolve(root) && fs.existsSync(canonical)) return canonical;
  }
  return root;
}

function materializeDeps({ repo, wt }) {
  const source = dependencySource(repo);
  const res = spawnSync(process.execPath, [path.join(__dirname, 'deps-doctor.js'), '--materialize', '--source', source, '--target', wt], {
    cwd: repo, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`deps-doctor --materialize failed (${res.status}): ${String(res.stderr || '').trim().slice(-400)}`);
  }
  return res;
}

// ── the dedicated worktree ────────────────────────────────────────────────────────────────────

function prepareWorktreeDefault({ repo, wt, tip }) {
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  const listed = runGit(repo, ['worktree', 'list', '--porcelain']);
  const registered = String(listed.stdout || '').split('\n').some((line) => line.trim() === `worktree ${wt}`);
  if (registered) {
    // Reuse: put the SAME worktree back on the new tip, discarding whatever the last run left.
    runOrThrow(repo, ['-C', wt, 'checkout', '--force', '--detach', tip]);
    runOrThrow(repo, ['-C', wt, 'reset', '--hard', tip]);
  } else {
    runOrThrow(repo, ['worktree', 'add', '--force', '--detach', wt, tip]);
  }
  materializeDeps({ repo, wt });
}

// Generated `.deflake` files only, and ONLY inside this dedicated worktree (`tests/.deflake` and
// `<project>/tests/.deflake`); a tracked file the producer rewrote is restored first.
function cleanupWorktreeDefault({ repo, wt }) {
  runGit(repo, ['-C', wt, 'checkout', '--force', '--', '.']);
  runGit(repo, ['-C', wt, 'clean', '-fdq', 'tests/.deflake', '*/tests/.deflake']);
}

// ── the run ───────────────────────────────────────────────────────────────────────────────────

// The producer's run wrote its receipt into the LOCAL STATE STORE
// (`whole-file-pass-receipt.js#receiptStoreRoot`), never into the worktree — the store is the one place
// `writeReceipt` writes and the release commit's trailer is derived from. Reads the store-relative name;
// `storeRoot` is injectable so a test points XDG_STATE_HOME at a scratch dir.
function readReceiptFromStore({ file, layout, storeRoot = receiptLib.receiptStoreRoot() }) {
  const rel = receiptLib.receiptPath(file, layout);
  try {
    return fs.readFileSync(path.join(storeRoot, rel), 'utf8');
  } catch (error) {
    /* expected: a red/incomplete campaign writes no receipt — the green case is the only one that has one */
    return null;
  }
}

// ABSOLUTE under `wt`. `receiptLib.receiptDir` returns a repo-RELATIVE path, so a bare
// `readdirSync(deflakeDir(...))` in `newestLog` resolved against the DRIVER's cwd (the repo root),
// never the dedicated worktree — the deflake log always came back null. Callers already join the
// relative receipt path with `wt` (`path.join(wt, rel)`); this mirrors that. The deflake LOG itself
// stays a local, gitignored tree file (`<project>/tests/.deflake`), so this remains a tree path.
function deflakeDir(wt, file) {
  return path.join(wt, path.dirname(receiptLib.receiptDir(file, wt)));
}

function newestLog(dir, stem) {
  try {
    const names = fs.readdirSync(dir).filter((name) => name.endsWith('.log') && (!stem || name.startsWith(stem)));
    if (!names.length) return null;
    names.sort();
    return path.join(dir, names[names.length - 1]);
  } catch (error) {
    /* expected: no deflake directory (the run never started) — no log to name */
    return null;
  }
}

function relativeToRepo(wt, abs) {
  return abs ? path.relative(wt, abs).split(path.sep).join('/') : null;
}

// Did this campaign judge NO run at all -- every repetition a not-run attempt (the
// broker admission expired, a launcher never started a test), or the budget ran out before `runs` were
// judged? The producers already record that in their OWN TALLY, so read it rather than re-derive it:
//   * `tools/deflake.sh` appends `, k/N inconclusive` (only when k > 0);
//   * `tools/export-layout-deflake.js` appends `, k not run` (only when k > 0) -- no denominator, because
//     its count is PHYSICAL not-run attempts and a retry can push it above N.
// A JUDGED failure writes a `=== run i/N: FAIL ...` line, so a not-run tally beside one is a mixed
// campaign and stays `red` (the failure is the news). No log, no TALLY, or a FAIL line all keep the
// plain `red`/`incomplete` verdict -- this can only ever turn a "judged nothing" run into `not_run`, never a failure.
const NOT_RUN_TALLY_RE = /(?:^|,\s*)([1-9]\d*)(?:\/\d+)? (?:inconclusive|not run)\b/;
const FAIL_RUN_LINE_RE = /^=== run \d+\/\d+: FAIL\b/m;

function campaignNotRun(logText) {
  const text = typeof logText === 'string' ? logText : '';
  if (!text) return false;
  if (FAIL_RUN_LINE_RE.test(text)) return false;
  const tally = /^TALLY: .*$/m.exec(text);
  return !!tally && NOT_RUN_TALLY_RE.test(tally[0]);
}

// The producer's evidence log text, or '' when it never wrote one (the run died before the log, or the
// path is unreadable) -- an absent log is never evidence that a test did not run.
function readLogText(logAbs) {
  if (!logAbs) return '';
  try {
    return fs.readFileSync(logAbs, 'utf8');
  } catch (error) {
    /* expected: no readable evidence log — the caller keeps its plain `red`/`incomplete` verdict */
    return '';
  }
}

// The log stem BOTH producers use, so `newestLog` finds the evidence file they just wrote:
// `tools/deflake.sh` (`STEM="${BASENAME%.test.js}"`) and `tools/export-layout-deflake.js`
// (`base.endsWith('.test.js') ? base.slice(0, -'.test.js'.length) : base`) strip the literal
// `.test.js` suffix. Stripping only the last extension (`\.[^.]+$`) left `bounded-label.test`, which
// matches no log name and made the history line's `logPath` null.
function fileStem(file) {
  const base = path.basename(file);
  return base.endsWith('.test.js') ? base.slice(0, -'.test.js'.length) : base;
}

// Run the project's OWN producer in `wt`. `{verdict, logPath, reason, receiptText?}`; `receiptText` is
// present only when a receipt was actually written (the caller verifies it before storing).
function realRun({ wt, file, layout }) {
  const stem = fileStem(file);
  if (layout === 'export') {
    const res = spawnSync(process.execPath, [path.join(wt, REPO_BIN_DIR, 'export-layout-deflake.js'), '--file', file, '--repo', wt, '--rev', 'HEAD'], {
      cwd: wt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
    const logAbs = newestLog(deflakeDir(wt, file), `${stem}-export`);
    const logPath = relativeToRepo(wt, logAbs);
    const text = readReceiptFromStore({ file, layout });
    if (!text) {
      if (campaignNotRun(readLogText(logAbs))) {
        return { verdict: 'not_run', logPath, reason: `no export receipt; campaign judged no run (exit ${res.status})` };
      }
      return { verdict: res.status === 0 ? 'incomplete' : 'red', logPath, reason: `no export receipt (exit ${res.status})` };
    }
    return { verdict: 'green', logPath, receiptText: text };
  }
  // The platform shell runs the producer script by absolute path (its `#!/bin/bash` shebang then
  // selects the interpreter on POSIX); `quotePosix` is the seam's own single-quote rule, so the file
  // is one positional argument and no POSIX shell literal is spelled here.
  const deflakeScript = path.join(wt, REPO_BIN_DIR, 'deflake.sh');
  const invocation = userCommandInvocation(`${quotePosix(deflakeScript)} ${quotePosix(file)} ${DEFLAKE_RUNS}`);
  const res = spawnSync(invocation.file, invocation.args, {
    cwd: wt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const logAbs = newestLog(deflakeDir(wt, file), stem);
  const logPath = relativeToRepo(wt, logAbs);
  const text = readReceiptFromStore({ file, layout });
  if (!text) {
    if (campaignNotRun(readLogText(logAbs))) {
      return { verdict: 'not_run', logPath, reason: `no tools receipt; campaign judged no run (exit ${res.status})` };
    }
    return { verdict: res.status === 0 ? 'incomplete' : 'red', logPath, reason: `no tools receipt (exit ${res.status})` };
  }
  return { verdict: 'green', logPath, receiptText: text };
}

function writeStoreCopy({ store, wt, file, layout, text }) {
  void wt;
  const rel = receiptLib.receiptPath(file, layout);
  const abs = path.join(store, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return rel;
}

function appendHistoryLine(historyFile, line) {
  fs.mkdirSync(path.dirname(historyFile), { recursive: true });
  fs.appendFileSync(historyFile, `${JSON.stringify(line)}\n`);
}

/**
 * The whole run for ONE (file, layout), WITHOUT releasing the claim — the batch (`runBatch`) or the
 * single-row caller (`runProducer`) owns that, so a multi-row launch keeps ONE claim for its lifetime.
 * Every side effect is injectable so a unit test drives the green and red paths with a fake runner and
 * a scratch store.
 *
 * @returns {Promise<{verdict: string, stored: string|null, logPath: string|null, reason: string|null}>}
 */
async function produceOne(opts = {}) {
  const { tip, file, layout, store, claim } = opts;
  const repo = opts.repo || process.cwd();
  const base = path.dirname(store);
  const wt = opts.wt || path.join(base, WT_NAME);
  const logs = opts.logs || path.join(base, LOGS_NAME);
  const prepare = opts.prepareWorktree || prepareWorktreeDefault;
  const cleanup = opts.cleanupWorktree || cleanupWorktreeDefault;
  const run = opts.run || realRun;
  const git = opts.git || receiptLib.defaultRun;
  const now = opts.now || (() => new Date());

  let verdict = 'incomplete';
  let logPath = null;
  let stored = null;
  let reason = null;
  try {
    prepare({ repo, wt, tip });
    const res = run({ repo, wt, tip, file, layout, logs }) || {};
    verdict = res.verdict === 'green' ? 'green' : (res.verdict || 'incomplete');
    logPath = res.logPath || null;
    reason = res.reason || null;
    if (verdict === 'green') {
      const text = res.receiptText != null ? res.receiptText : readReceiptFromStore({ file, layout });
      // The SAME reader the sweep will apply: a receipt that does not verify against `tip` is never
      // stored, so the store can be trusted as much as the tree it was copied from.
      const check = receiptLib.receiptVerdict({ run: git, cwd: wt, receiptText: text, file, layout, mainTip: tip, rev: tip });
      if (check.ok) {
        stored = writeStoreCopy({ store, wt, file, layout, text });
      } else {
        verdict = 'invalid_receipt';
        reason = check.reason || 'invalid';
      }
    }
  } catch (error) {
    verdict = 'incomplete';
    reason = error && error.message ? error.message : String(error);
  } finally {
    try {
      cleanup({ repo, wt });
    } catch (error) {
      /* expected: worktree cleanup is best-effort — the store copy and history line below still stand */
    }
    try {
      appendHistoryLine(path.join(base, HISTORY_NAME), { file, layout, tip, verdict, logPath, stored, claim, at: now().toISOString() });
    } catch (error) {
      /* expected: a full/unwritable history file must not lose the store copy already written */
    }
  }
  return { verdict, stored, logPath, reason };
}

/**
 * The whole run for ONE (file, layout), releasing the claim in a `finally` — the single-row contract
 * the driver's `--file/--layout` mode and the unit tests keep. A multi-row launch uses `runBatch`.
 *
 * @returns {Promise<{verdict: string, stored: string|null, logPath: string|null, reason: string|null}>}
 */
async function runProducer(opts = {}) {
  try {
    return await produceOne(opts);
  } finally {
    await producer.releaseClaim(path.dirname(opts.store), process.pid);
  }
}

/**
 * The whole run for an ORDERED worklist: `produceOne` for each row, SERIALLY, until the deadline is
 * near, then release the claim ONCE. A row that cannot start before `DEADLINE_MARGIN_MS` of the
 * budget remains is left for the next sweep (the same `receipt_missing` hold). `clock` is injectable
 * (test seam) so the deadline stop is driven without waiting.
 *
 * @returns {Promise<Array<{file: string, layout: string, verdict: string, stored: string|null,
 *                          logPath: string|null, reason: string|null}>>}
 */
async function runBatch({ repo, tip, store, claim, rows, logs, wt, prepareWorktree, cleanupWorktree, run, git, now, deadlineMs = DEFAULT_DEADLINE_MS, clock = () => Date.now() } = {}) {
  const base = path.dirname(store);
  const logDir = logs || path.join(base, LOGS_NAME);
  const startedAt = clock();
  const results = [];
  try {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (startedAt + deadlineMs - clock() <= DEADLINE_MARGIN_MS) break;
      // eslint-disable-next-line no-await-in-loop
      const result = await produceOne({ repo, tip, file: row.file, layout: row.layout, store, claim, logs: logDir, wt, prepareWorktree, cleanupWorktree, run, git, now });
      results.push({ file: row.file, layout: row.layout, ...result });
    }
  } finally {
    await producer.releaseClaim(base, process.pid);
  }
  return results;
}

// ── the detached launch (used by the lib's `request`) ─────────────────────────────────────────
//
// The producer is launched through `tools/durable-job.js start`, NOT as a
// `tools/bounded.js` child of the caller. A bounded child is `detached: true` only -- its own process
// GROUP, still inside the caller's systemd CGROUP -- so when the landing runner's transient scope was
// stopped, systemd SIGTERMed the producer mid-file (its kill times matched the runner scope's
// `Consumed … CPU time` lines in the user journal). A
// durable-job is a transient systemd --user SERVICE in its own cgroup with `RuntimeMaxSec=<deadline>`,
// so it outlives the caller's scope and still stops at the deadline. With no user manager it falls
// back to its own detached process group (the pre-existing fallback).
//
// `parseDurableJobLine` reads the ONE line `start` prints
// (`DURABLE_JOB dir=<dir> receipt=<path> unit=<unit|-> pid=<pid|->`).
function parseDurableJobLine(stdout) {
  const line = String(stdout || '').split('\n').find((entry) => entry.startsWith('DURABLE_JOB '));
  if (!line) return {};
  const dir = /\bdir=(\S+)/.exec(line);
  const unit = /\bunit=(\S+)/.exec(line);
  const pid = /\bpid=(\S+)/.exec(line);
  return {
    dir: dir ? dir[1] : null,
    unit: unit && unit[1] !== '-' ? unit[1] : null,
    pid: pid && Number(pid[1]) > 0 ? Number(pid[1]) : null,
  };
}

// `tools/durable-job.js` caps `--name` at 41 characters of `[a-z0-9-]`, so the ISO stamp is lower-cased:
// `receipt-producer-<stamp>`. `start` appends the start time to make the unit unique.
function producerUnitName(stamp) {
  return `receipt-producer-${String(stamp).toLowerCase()}`;
}

// The launch env handed to `tools/durable-job.js start`. With a systemd --user manager the start is a
// transient SERVICE and `systemd-run` gives the unit only PATH plus the declared `--setenv` entries --
// never the caller's `NODE_OPTIONS`. Its manager-less fallback instead spreads the CALLER's whole
// environment into the detached job, so a caller-only runtime knob leaks into a process that is meant
// to be as isolated as a service. That asymmetry killed the fallback job under the test runner:
// `NODE_OPTIONS` carried this repo's test-guard preloads, whose parent-death watchdog exits 75 the
// instant the short-lived `start` CLI process reaps, so the job died before it ran the driver while a
// real unit was untouched. Hand both modes the same runtime: everything except `NODE_OPTIONS`.
function jobLaunchEnv(env = process.env) {
  const out = { ...env };
  delete out.NODE_OPTIONS;
  return out;
}

// The default launcher: `tools/durable-job.js start` as a synchronous child of THIS process, its one
// stdout line read by `parseDurableJobLine`. A test can inject `launch` to drive the launch contract
// without a systemd --user manager (see the `spawnDetached` tests).
function defaultLaunch(args, options) {
  return spawnSync(process.execPath, args, options);
}

// `launch(args, spawnOptions)` is the seam: production takes `defaultLaunch`; a test passes one that
// runs the SAME `tools/durable-job.js` with its manager-less fallback forced, or that only records `args`.
function spawnDetached({ base, workdir, tip, file, layout, rows, worklist, claim, store, deadlineMs = DEFAULT_DEADLINE_MS, env = {}, driverCommand, launch = defaultLaunch } = {}) {
  const logs = path.join(base, LOGS_NAME);
  fs.mkdirSync(logs, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  // Name the log after the first row when a worklist is passed, else the single file.
  const label = file || (Array.isArray(rows) && rows[0] && rows[0].file) || 'batch';
  const logPath = path.join(logs, `producer-${String(label).replace(/[^\w.-]/g, '_')}-${stamp}.log`);
  const cwd = workdir || process.cwd();
  // A worklist run passes `--worklist`; a bare single-row run keeps `--file/--layout` (the driver's own
  // contract, and what the spawnDetached unit test drives).
  const target = worklist ? ['--worklist', worklist] : ['--file', file, '--layout', layout];
  // Through node, never the file itself: `tools/durable-job.js` is checked in as mode 100644 (a module,
  // not a program), so exec'ing it directly is EACCES.
  const driverArgv = Array.isArray(driverCommand) ? driverCommand : [process.execPath, DRIVER];
  const args = [
    DURABLE_JOB, 'start',
    '--name', producerUnitName(stamp),
    '--deadline-ms', String(deadlineMs),
    // The unit inherits the manager's environment, never the caller's, so the driver's cwd is passed
    // explicitly. Everything else the driver needs is on its argv; `env` carries only the caller's
    // declared, non-secret entries, and the launch env is `jobLaunchEnv()` -- not `process.env` verbatim
    // (see its note above).
    '--cwd', cwd,
    '--out-dir', path.join(base, JOBS_NAME),
    ...Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    '--',
    ...driverArgv, '--tip', tip, ...target, '--store', store, '--claim', claim,
    '--deadline-ms', String(deadlineMs), '--log', logPath,
  ];
  const res = launch(args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: jobLaunchEnv() });
  const summary = parseDurableJobLine(res && res.stdout);
  return {
    pid: summary.pid || null,
    unit: summary.unit || null,
    dir: summary.dir || null,
    name: producerUnitName(stamp),
    logPath,
    error: res && res.status !== 0 ? String(res.stderr || '').trim().slice(0, 300) : undefined,
  };
}

async function main(argv) {
  const o = parseArgs(argv);
  // The driver's own log, when the launcher named one (see `redirectOutput`). Before the usage/arg
  // writes below, so even a usage error lands in the per-launch log.
  if (o.log) redirectOutput(o.log);
  if (o.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  const single = o.file && LAYOUTS.has(o.layout);
  if (o.error || !o.tip || !o.store || !o.claim || (!o.worklist && !single)) {
    process.stderr.write(`[receipt-producer] ${o.error || 'missing required arguments'}\n${USAGE}\n`);
    return 2;
  }
  const repo = o.repo || process.cwd();
  const base = path.dirname(o.store);
  // The ordered worklist: `--worklist` (the sweep's batch), or the one `--file/--layout` row.
  let rows;
  if (o.worklist) {
    rows = readWorklist(o.worklist);
    if (!rows) {
      process.stderr.write(`[receipt-producer] unreadable worklist ${o.worklist}\n${USAGE}\n`);
      return 2;
    }
  } else {
    rows = [{ file: o.file, layout: o.layout }];
  }
  // Re-stamp the claim with THIS process's pid: `request` wrote it with the runner's pid, so only now
  // can `runBatch`'s own release take a claim it actually owns (dead-pid reclaim covers the gap).
  try {
    producer.writeClaim(base, {
      contract: 1, pid: process.pid, file: rows[0].file, layout: rows[0].layout, tip: o.tip,
      startedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + o.deadlineMs).toISOString(),
    });
  } catch (error) {
    /* expected: stamping is best-effort — the claim `request` wrote already keeps other runs off */
  }
  const results = await runBatch({ repo, tip: o.tip, store: o.store, claim: o.claim, rows, logs: path.join(base, LOGS_NAME), deadlineMs: o.deadlineMs });
  for (const result of results) {
    process.stdout.write(`[receipt-producer] ${result.verdict} ${result.layout} ${result.file}${result.stored ? ` -> ${result.stored}` : ''}${result.reason ? ` (${result.reason})` : ''}\n`);
  }
  return results.length && results.every((result) => result.verdict === 'green' && result.stored) ? 0 : 1;
}

module.exports = {
  DEFAULT_DEADLINE_MS,
  DEFLAKE_RUNS,
  DEADLINE_MARGIN_MS,
  USAGE,
  parseArgs,
  redirectOutput,
  parseDurableJobLine,
  producerUnitName,
  readWorklist,
  runGit,
  runOrThrow,
  treeSubs,
  dependencySource,
  materializeDeps,
  prepareWorktreeDefault,
  cleanupWorktreeDefault,
  readReceiptFromStore,
  deflakeDir,
  newestLog,
  fileStem,
  campaignNotRun,
  realRun,
  writeStoreCopy,
  appendHistoryLine,
  produceOne,
  runProducer,
  runBatch,
  spawnDetached,
  jobLaunchEnv,
  defaultLaunch,
  main,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((error) => {
    process.stderr.write(`[receipt-producer] ${error && error.stack ? error.stack : error}\n`);
    process.exit(1);
  });
}
