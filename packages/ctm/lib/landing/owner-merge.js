'use strict';
// The CLI half of an owner-directed DIRECT merge.
//
// CTM verifies the stated reason, writes a receipt here (`createReceipt`) and spawns
// `land merge --receipt <id> --json` in the session worktree. Everything after that spawn is in this
// module: re-validate the receipt, build the merge without a worktree (`merge-tree --write-tree` +
// `commit-tree`), MOVE the target with the landing train's own mover (`landTrain`): a
// target that is checked out fast-forwards in its own worktree — ref, index and files together — and
// only an unchecked-out target is moved by compare-and-swap, both under `LAND_ALLOW_MANUAL=1` (the
// guard's documented fast-forward path — no guard change). Then record the receipt plus one
// metrics row, settle the queued jobs the new target already contains, and start the
// deferred post-merge gate.
//
// Two properties this module does NOT own and must never fake:
//   * authority — the stated reason is checked by CTM before a receipt exists. Running this
//     module against an attested receipt IS the authorization; there is no second check here.
//   * the gate — nothing here runs a test before the move. `runMergeCheck` runs the gate
//     AFTER the target moved, in its own durable job.
//
// This adds one more duty: a merge SUPERSEDES
// an older check on the same target whose tip it already contains (`supersedeOlderChecks`), so two
// full gates never run on the same union — and `runMergeCheck` never overwrites a superseded check.
//
// rmtree/fs notes: this is the `land` CLI's own process (and the durable check job's), never the CTM
// request path, which is why its sync git/fs sites are ledgered in lib/main-thread-lint-exemptions.json
// the same way every other lib/landing/ entry is.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const state = require('./state');
const queue = require('./queue');
// The blocked-job half of the same ancestry proof — see
// `settleContainedBlockedJobs` in that module.
const containedSettle = require('./contained-settle');
const {
  landingError,
  childEnv,
  commonDir,
  mainWorktreeOf,
  revParse,
  revParseOrNull,
  isAncestor,
  mergeTree,
  commitTree,
  runGitRaw,
} = require('./git');
// The target mover is the landing train's own — it selects the target's real checkout
// (`git merge --ff-only` there, so ref, index AND files move together) and falls back to the
// compare-and-swap only for a target that is checked out nowhere. This module owns no move of its own.
const { landTrain, trainsRoot } = require('./train');
const { binScript, resolveRepoRoot } = require('@memda/shared/repo-root.js');
const { loadTargetLandingConfig } = require('./config');
// The candidate tree's load
// smoke — in front of this module's own move, and as the first phase of the deferred post-merge check.
const { moduleLoadSmoke } = require('./module-load-smoke');
// The shared role read — the owner-merge door is integrator-only.
const integrator = require('./integrator');
// This package's own `land` entry, as a path relative to its repository root: `packages/ctm/bin/land.js`
// in the tools tree, `packages/ctm/bin/land.js` in the OSS export. The check job re-roots it on the main worktree.
const LAND_ENTRY_REL = path.relative(resolveRepoRoot(__dirname), path.resolve(__dirname, '..', '..', 'bin', 'land.js'));

// The receipt schema version. State contract 1 is the shared state version; the metrics row is
// an EVENT row and carries the metrics schema version instead (queue.js's EVENT_CONTRACT — the same
// literal lib/landing/rewake-watch.js and eventual-controller.js spell for their own event rows).
const CONTRACT = 1;
const EVENT_CONTRACT = 2;

// A receipt older than this is refused — the stated reason is evidence about NOW, not a
// standing permission to move the target at any later point.
const RECEIPT_MAX_AGE_MS = 600000;
// The deferred post-merge check's own budget (90 min), the same ceiling the commit gate uses.
const CHECK_DEADLINE_MS = 5400000;
// The durable-job name prefix. `tools/durable-job.js` caps a name at 41 characters
// (`NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/`), and the id helper below is 16 + 3, so this fits.
const CHECK_NAME_PREFIX = 'owner-merge-check-';
// The gate's own FAIL line: `[test-gate] FAIL  release-contracts`.
const FAIL_PHASE_RE = /^\[test-gate\] FAIL\s+(\S+)/;

const RECEIPTS_DIRNAME = 'owner-merges';
const LANDING_DIRNAME = 'landing';

// Exit codes (the `bin/land.js` CLI contract): 0 merged · 1 refused · 2 usage · 3 conflict.
const EXIT = Object.freeze({ merged: 0, refused: 1, conflict: 3 });

// --- time ---------------------------------------------------------------------------------------

// `now` is a test seam: a Date, an epoch-ms number or an ISO string. Anything unparseable is a bug
// in the caller, not a silent "use the wall clock" — the tests that pin receipt expiry depend on it.
function toMs(now) {
  if (now === undefined || now === null) return Date.now();
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  const parsed = Date.parse(now);
  if (Number.isFinite(parsed)) return parsed;
  throw landingError('invalid_now', `cannot read ${JSON.stringify(now)} as a time`, { now });
}

function isoOf(ms) {
  return new Date(ms).toISOString();
}

// --- paths (<common>/landing/owner-merges/<receiptId>.json) ---------------------------------------

function receiptsDir(common) {
  return path.join(common, LANDING_DIRNAME, RECEIPTS_DIRNAME);
}

function receiptFile(common, id) {
  return path.join(receiptsDir(common), `${id}.json`);
}

// The gate log for one receipt lives NEXT TO it, so a receipt directory carries its own evidence and
// a torn/removed receipt never leaves a log nobody can attribute.
function receiptLogPath(common, id) {
  return path.join(receiptsDir(common), `${id}.log`);
}

// --- receipt read/write -------------------------------------------------------------------------

// One receipt from disk, or null. A missing file and an unreadable/torn one are the same answer —
// "not a usable receipt" — and every caller refuses with `receipt_invalid` rather than crashing
// (the CTM route has already returned 200/409 to a client by the time this runs).
function readReceipt(common, id) {
  try {
    const parsed = JSON.parse(fs.readFileSync(receiptFile(common, id), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (error) {
    /* expected: no such receipt (ENOENT), or a torn/removed file — the caller's typed refusal */
    return null;
  }
}

// Atomic (tmp + rename, inside state.js), so a reader never sees half a receipt.
function writeReceipt(common, receipt) {
  state.writeJsonAtomic(receiptFile(common, receipt.id), { contract: CONTRACT, ...receipt });
  return receipt;
}

// The newest `limit` receipts, newest first. A null (unreadable) entry is skipped, never fatal:
// `land status` must keep printing the queue even if one receipt file was mangled.
function listReceipts(common, { limit = 10 } = {}) {
  let names;
  try {
    names = fs.readdirSync(receiptsDir(common));
  } catch (error) {
    /* expected: nothing has ever been owner-merged in this repository — an empty list, never an
       error, exactly as queue.listJobs treats a missing jobs/ directory */
    return [];
  }
  const receipts = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const receipt = readReceipt(common, name.slice(0, -'.json'.length));
    if (receipt) receipts.push(receipt);
  }
  // The id is arrival-sortable (`newJobId`'s 10 base32 timestamp characters), and attested_at breaks
  // any tie; newest first is what both `land status` and the CTM chip read.
  receipts.sort((left, right) => {
    const byTime = String(right.attested_at || '').localeCompare(String(left.attested_at || ''));
    return byTime !== 0 ? byTime : String(right.id || '').localeCompare(String(left.id || ''));
  });
  const bounded = Number.isInteger(limit) && limit >= 0 ? limit : 10;
  return receipts.slice(0, bounded);
}

// The attestation CTM writes before it spawns the merge. `id` is time-sortable and
// unique (`queue.newJobId` — 10 base32 timestamp characters + 6 random), and the 'om-' prefix keeps
// it recognisable as an owner-merge receipt in a directory listing.
function createReceipt({ common, session, quote, rowRef = null, saidAt = null, branch, tip, target, dirty = false, now } = {}) {
  if (!common) throw landingError('receipt_common_required', 'createReceipt needs the repository git-common-dir', {});
  if (!branch || typeof branch !== 'string') throw landingError('receipt_branch_required', 'createReceipt needs the merged branch name', {});
  const nowMs = toMs(now);
  const id = `om-${queue.newJobId(nowMs)}`;
  const receipt = {
    contract: CONTRACT,
    id,
    state: 'attested',
    session: session === undefined ? null : session,
    quote: quote === undefined ? null : quote,
    row_ref: rowRef === undefined ? null : rowRef,
    said_at: saidAt === undefined ? null : saidAt,
    branch,
    tip: tip === undefined ? null : tip,
    target: target === undefined || target === null ? 'main' : target,
    from: null,
    to: null,
    shape: null,
    dirty: Boolean(dirty),
    settledJobs: [],
    // `null` until a merge succeeded and the deferred check was asked for: a refused or cas_lost
    // receipt has no check to run, and WOULD be a lie on land status if it claimed 'pending'.
    check: null,
    attested_at: isoOf(nowMs),
    finished_at: null,
    error: null,
  };
  writeReceipt(common, receipt);
  return { id, path: receiptFile(common, id), receipt };
}

// --- the merge --------------------------------------------------------

function targetRef(target) {
  return `refs/heads/${target}`;
}

function currentBranch(cwd) {
  const res = runGitRaw(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (res.status !== 0) {
    throw landingError('git_failed', `cannot resolve the current branch in ${cwd}`, { cwd, stderr: res.stderr });
  }
  return res.stdout.trim();
}

// The refusal set, in one place. Returns a reason string, or null when the receipt may be run:
// it must still be `attested`, no older than RECEIPT_MAX_AGE_MS, and describe THIS worktree's branch
// (a receipt is proof about one branch in one place; running it from another checkout would merge
// something the owner never named).
function receiptRefusal(receipt, { cwd, nowMs }) {
  if (!receipt) return 'missing';
  if (receipt.contract !== undefined && receipt.contract !== CONTRACT) return 'contract';
  if (receipt.state !== 'attested') return 'state';
  const attestedMs = Date.parse(receipt.attested_at);
  if (!Number.isFinite(attestedMs)) return 'attested_at';
  if (nowMs - attestedMs > RECEIPT_MAX_AGE_MS) return 'expired';
  let branch;
  try {
    branch = currentBranch(cwd);
  } catch (error) {
    if (error && error.code === 'git_failed') return 'branch_unreadable';
    throw error;
  }
  if (branch !== receipt.branch) return 'branch';
  return null;
}

// The commit an owner-directed merge creates. The trailers are what a `git log` reader (and
// the rule) points at, so they are exact and in this order.
function mergeMessage({ branch, target, receiptId, session }) {
  return [
    `merge: ${branch} into ${target} (owner-directed direct merge, landing gate skipped)`,
    '',
    `Owner-Directed-Merge: ${receiptId}`,
    `Owner-Session: ${session === null || session === undefined ? '' : session}`,
  ].join('\n');
}

// One event row per merge, through the queue's own appender (the metrics directory, the day
// file and the row shape are the queue's, not this module's).
function appendOwnerMergeMetric({ root, receiptId, session, branch, from, to, shape, nowMs }) {
  return queue.appendMetric(root, {
    contract: EVENT_CONTRACT,
    event: 'owner_merge',
    receiptId,
    session: session === undefined ? null : session,
    branch,
    from,
    to,
    shape,
    at: isoOf(nowMs),
  });
}

// Every QUEUED (never in-progress — "no preemption") job whose committed tip the new
// target already contains is finished as landed, with the receipt named on the record. A job whose
// probe throws is skipped rather than aborting the loop: an unsettled job stays queued and the next
// drain still sees it, which is strictly better than a half-settled queue.
function settleContainedJobs({ cwd, root, to, receiptId, nowMs }) {
  const settled = [];
  for (const job of queue.listJobs(root)) {
    if (!job || job.state !== 'queued') continue;
    const tip = typeof job.tip === 'string' && job.tip ? job.tip : null;
    if (!tip) continue;
    let contained;
    try {
      contained = isAncestor(cwd, tip, to);
    } catch (error) {
      /* expected: a tip that no longer resolves (a pruned/rewritten branch) leaves the job queued */
      continue;
    }
    if (!contained) continue;
    queue.finishJob(root, job.id, {
      state: 'landed',
      reason: null,
      verdict: null,
      landedBy: { kind: 'owner_merge', receiptId },
      timestamps: { ...(job.timestamps || {}), landed: isoOf(nowMs) },
    });
    settled.push(job.id);
  }
  // The same proof, one state over — a job already terminal as `blocked`
  // whose tip the new target contains has nothing left to do either. These land with the
  // `already_in_target` mark (the reconcile sweep's), NOT this merge's receipt mark: the merge
  // did not carry them, ancestry did, and their `verdict` stays exactly as it was.
  for (const id of containedSettle.settleContainedBlockedJobs({ root, cwd, target: null, targetTip: to }).settled) {
    settled.push(id);
  }
  return settled;
}

// --- the deferred post-merge check ---------------------------------------------------------------

// The exact durable-job argv, INTERPRETER FIRST. `tools/durable-job.js` is a Node module checked in
// mode 100644 (`bin/*.js` are modules here, not programs), so `spawn()`ing it as argv[0] is EACCES —
// the production failure it fixes — the deferred post-merge check never starting. `defaultStartCheck`
// spawns argv[0] with argv.slice(1), so argv[0] is the caller's own interpreter (`nodePath`), never a
// bare `node` off PATH, and the durable job re-execs the same interpreter for the nested command.
// The CLI itself is spelled relative to the MAIN worktree, because the job outlives this session's
// worktree: `--cwd` is the main checkout, so `packages/ctm/bin/land.js` and the gate's own
// `bin/` both resolve in a tree that is still there when the check runs.
function checkStartArgv({ mainRoot, receiptId, nodePath = process.execPath }) {
  return [
    nodePath,
    binScript('durable-job.js', mainRoot, { root: mainRoot }),
    'start',
    '--name', `${CHECK_NAME_PREFIX}${receiptId}`,
    '--deadline-ms', String(CHECK_DEADLINE_MS),
    '--cwd', mainRoot,
    '--',
    nodePath, path.join(mainRoot, LAND_ENTRY_REL), 'merge-check', receiptId,
  ];
}

// `durable-job.js start` prints ONE line — `DURABLE_JOB dir=<dir> receipt=<path> …` — and returns.
function parseStartSummary(stdout) {
  const line = String(stdout || '').split('\n').find((entry) => entry.startsWith('DURABLE_JOB '));
  if (!line) return { dir: null, receipt: null };
  const dir = /\bdir=(\S+)/.exec(line);
  const receipt = /\breceipt=(\S+)/.exec(line);
  return { dir: dir ? dir[1] : null, receipt: receipt ? receipt[1] : null };
}

// The ONE place this module launches the durable-job CLI (`start`; `stop`). Both
// subcommands are thin launchers that return after one line or one signal, so this process waits for
// exactly one child — deliberately NOT detached-with-`unref`: the job can never be a child of the
// session that is about to end.
function launchDurableJobCli(argv, { cwd }) {
  return spawn(argv[0], argv.slice(1), { cwd, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
}

// The real starter (injected in tests, never run there).
function defaultStartCheck(receipt, { cwd } = {}) {
  const mainRoot = mainWorktreeOf(cwd || process.cwd());
  return new Promise((resolve, reject) => {
    const argv = checkStartArgv({ mainRoot, receiptId: receipt.id });
    const child = launchDurableJobCli(argv, { cwd: mainRoot });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(landingError('check_start_failed', `durable-job start exited ${code}: ${stderr.trim().slice(0, 300)}`, { code }));
        return;
      }
      resolve(parseStartSummary(stdout));
    });
  });
}

// The default derived-pin check — `lib/landing/merge-pin-check.js`, required LAZILY so
// this module's own load graph (the `land` CLI's, and CTM's read-only facts path, which loads this file
// for `createReceipt`) never pays for the probe machinery unless a merge actually runs one.
function defaultCheckMergePins(args) {
  return require('./merge-pin-check').checkMergePins(args);
}

// --- Superseding an older, still-running check on the same target --------------------

// The exact durable-job argv for `stop`, INTERPRETER FIRST — the same reason `checkStartArgv` spells
// it that way (`tools/durable-job.js` is checked in mode 100644, so spawning it as argv[0] is EACCES).
function stopStartArgv({ mainRoot, dir, outcome = 'superseded', reason = null, nodePath = process.execPath }) {
  return [
    nodePath,
    binScript('durable-job.js', mainRoot, { root: mainRoot }),
    'stop',
    '--dir', dir,
    '--outcome', outcome,
    ...(reason === null ? [] : ['--reason', reason]),
  ];
}

// The real stopper (injected in tests, never run there): `durable-job.js stop` signals the check
// job's own group (or stops its unit) and exits, so this only waits for that one process.
function defaultStopJob({ dir, outcome = 'superseded', reason = null } = {}) {
  const mainRoot = mainWorktreeOf(process.cwd());
  return new Promise((resolve, reject) => {
    const argv = stopStartArgv({ mainRoot, dir, outcome, reason });
    const child = launchDurableJobCli(argv, { cwd: mainRoot });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(landingError('check_stop_failed', `durable-job stop exited ${code}: ${stderr.trim().slice(0, 300)}`, { code }));
        return;
      }
      resolve({ dir, outcome, reason });
    });
  });
}

/**
 * A newer owner merge on the same target SUPERSEDES an older check that is still
 * live for a tip the newer merge already contains — "group by key, latest wins": the older
 * gate is checking a tree the newer one subsumes, and two full gates at once is exactly the load
 * this avoids. A check whose tip is NOT an ancestor of the new `to` is left alone: it proves
 * something about a commit this merge says nothing about (a rewind, another branch).
 *
 * A receipt whose `check.dir` is null is still marked superseded — there is simply no job to stop.
 *
 * @returns {Promise<string[]>} the ids of the receipts superseded (oldest first, as scanned).
 */
async function supersedeOlderChecks({ common, cwd, receipt, stopJob = defaultStopJob, nowMs = Date.now() } = {}) {
  const superseded = [];
  if (!receipt || typeof receipt !== 'object' || !receipt.id) return superseded;
  // Newest first; every receipt (`listReceipts`'s own "no window" limit) because an older check can
  // still be running.
  for (const older of listReceipts(common, { limit: Number.MAX_SAFE_INTEGER })) {
    if (!older || older.id === receipt.id) continue;
    if (older.state !== 'merged' || older.target !== receipt.target) continue;
    // `pending` is the state from the starter's return until `runMergeCheck` flips it to `running`;
    // both are a check that is live right now.
    if (!older.check || !['pending', 'running'].includes(older.check.state)) continue;
    if (!older.to || !receipt.to) continue;
    let contains;
    try {
      contains = isAncestor(cwd, older.to, receipt.to);
    } catch (error) {
      /* expected: the older tip no longer resolves (pruned/rewritten branch) — nothing is proven
         about it, so it is left running rather than cancelled on a guess */
      continue;
    }
    if (!contains) continue;
    const reason = `superseded by owner merge ${receipt.id}`;
    if (older.check.dir) await stopJob({ dir: older.check.dir, outcome: 'superseded', reason });
    writeReceipt(common, { ...older, check: { ...older.check, state: 'superseded', supersededBy: receipt.id, at: isoOf(nowMs) } });
    superseded.push(older.id);
  }
  return superseded;
}

// `bash tools/test-gate.sh --merged-tree <to>` — the full gate against a temporary worktree of
// the merge, with its output on the receipt's own log file. The output is collected for the FAIL
// phases and the log stays the durable artifact.
function defaultRunGate({ cwd, to, log }) {
  return new Promise((resolve, reject) => {
    const script = path.join(cwd, 'bin', 'test-gate.sh');
    const child = spawn('bash', [script, '--merged-tree', String(to)], { cwd, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    const logStream = fs.createWriteStream(log, { flags: 'a' });
    const pipe = (chunk) => {
      chunks.push(chunk);
      logStream.write(chunk);
    };
    child.stdout.on('data', pipe);
    child.stderr.on('data', pipe);
    const finish = () => { logStream.end(); };
    child.on('error', (error) => { finish(); reject(error); });
    child.on('close', (code) => {
      finish();
      resolve({ exitCode: code === null ? 1 : code, output: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

function failedPhasesFrom(output) {
  const phases = new Set();
  for (const line of String(output || '').split('\n')) {
    const match = FAIL_PHASE_RE.exec(line.trim());
    if (match) phases.add(match[1]);
  }
  return [...phases];
}

// The receipt AS IT IS NOW, when a newer merge has superseded its check. A
// superseded check is the newer merge's to speak for; this run's verdict must never land on it.
function supersededNow(common, receiptId) {
  const current = readReceipt(common, receiptId);
  return current && current.check && current.check.state === 'superseded' ? current : null;
}

// The no-op result for a check that was superseded: the same refusal code (`EXIT.refused`, exit 1)
// the door already returns for a check it will not run, so bin/land.js's mapping and the CTM route
// are unchanged — only the typed `error` tells the caller why.
function supersededResult(receipt) {
  return { exitCode: EXIT.refused, payload: { contract: CONTRACT, ok: false, error: 'superseded', files: null, receipt } };
}

// One reading of a load smoke for both of this module's call sites (the owner's move and
// the deferred check's first phase). deps_missing — a package this box does not have — is an environment
// fact, not a red tree: it is a `land: …` warning line on stderr (`land merge` has no log open yet) and
// never a refusal. Returns null when the tree loads, else the failing files and a bounded message.
function loadSmokeRefusal(smoke) {
  if (smoke.warning) process.stderr.write(`land: ${smoke.warning}\n`);
  if (smoke.ok) return null;
  const failures = smoke.failures || [];
  const files = failures.map((failure) => failure.file);
  const message = files.length
    ? `${files.length} module(s) fail to load: ${failures.map((failure) => `${failure.file}: ${failure.error}`).join('; ').slice(0, 300)}`
    : `module load smoke could not run (${smoke.error || 'unknown'})`;
  return { files, message };
}

// This runs the deferred gate against the merged target and records the verdict on the
// receipt: 'running' first (so a reader sees the check is under way), then 'pass' (exit 0) or 'fail'
// with the phases the gate named. Only a merged receipt with a `to` can be checked.
//
// A check superseded by a NEWER owner merge is never overwritten — not at entry
// (the gate does not run at all) and not after the gate returns, where the receipt is RE-READ before
// the verdict is written, because the supersede happens while this run is already in flight.
async function runMergeCheck({ cwd, receiptId, runGate = defaultRunGate, now } = {}) {
  const nowMs = toMs(now);
  const common = commonDir(cwd);
  const receipt = readReceipt(common, receiptId);
  if (!receipt || receipt.state !== 'merged' || !receipt.to) {
    return {
      exitCode: EXIT.refused,
      payload: { contract: CONTRACT, ok: false, error: 'receipt_invalid', reason: !receipt ? 'missing' : 'not_merged', files: null, receipt },
    };
  }
  if (receipt.check && receipt.check.state === 'superseded') return supersededResult(receipt);
  const log = receiptLogPath(common, receiptId);
  const previousDir = receipt.check && receipt.check.dir ? receipt.check.dir : null;
  let next = writeReceipt(common, { ...receipt, check: { state: 'running', dir: previousDir, log, failedPhases: [] } });
  // Phase one of the check is the load smoke on the merged tree. `from` is the
  // pre-move target, so the file set is exactly the modules this move landed. A tree that cannot load
  // is already red — the gate's own phases are not needed to say so — and the phase is named here so
  // a reader sees `module-load` beside the phases the gate would have printed.
  const unloadable = loadSmokeRefusal(await moduleLoadSmoke({ cwd, base: next.from, candidate: next.to }));
  if (unloadable) {
    const { files, message } = unloadable;
    next = writeReceipt(common, {
      ...next,
      check: { state: 'fail', dir: previousDir, log, failedPhases: ['module-load'], error: { code: 'module_load_failed', message, files } },
      finished_at: isoOf(nowMs),
    });
    return { exitCode: EXIT.refused, payload: { contract: CONTRACT, ok: false, error: 'module_load_failed', files, receipt: next } };
  }
  let result;
  try {
    result = await runGate({ cwd, receipt: next, to: next.to, log });
  } catch (error) {
    // REPORT: a gate that cannot be started is not a red main — it is an unknown verdict, recorded
    // as such, and the caller exits 1 for it. Unless it was superseded mid-run: then the superseded
    // check is the record, and this run has nothing to add.
    const superseded = supersededNow(common, receiptId);
    if (superseded) return supersededResult(superseded);
    const failure = { state: 'skipped', dir: previousDir, log, failedPhases: [], error: { code: typeof error.code === 'string' ? error.code : 'gate_start_failed', message: String(error.message || error) } };
    next = writeReceipt(common, { ...next, check: failure, finished_at: isoOf(nowMs) });
    return { exitCode: EXIT.refused, payload: { contract: CONTRACT, ok: false, error: failure.error.code, files: null, receipt: next } };
  }
  const superseded = supersededNow(common, receiptId);
  if (superseded) return supersededResult(superseded);
  const exitCode = result && Number.isInteger(result.exitCode) ? result.exitCode : 1;
  const failedPhases = failedPhasesFrom(result && result.output);
  const check = { state: exitCode === 0 ? 'pass' : 'fail', dir: previousDir, log, failedPhases: exitCode === 0 ? [] : failedPhases };
  next = writeReceipt(common, { ...next, check, finished_at: isoOf(nowMs) });
  return { exitCode: exitCode === 0 ? EXIT.merged : EXIT.refused, payload: { contract: CONTRACT, ok: exitCode === 0, error: exitCode === 0 ? null : 'gate_failed', files: null, receipt: next } };
}

// --- the run ------------------------------------------------------------------------------------

// This box's role for the owner-merge door, read through the SHARED module. A policy
// that cannot be read (not a repository, no target branch, an invalid `.ctm.json`) is NOT a mirror —
// that is the earlier behaviour, and a door that refuses there would refuse everywhere.
function roleOf(cwd) {
  try {
    return integrator.role(loadTargetLandingConfig(cwd), cwd);
  } catch (error) {
    /* expected: an unreadable/absent policy — "not a mirror", i.e. today's behaviour */
    void error;
    return { role: 'integrator', integrator: null, boxId: null, configured: false };
  }
}

/**
 * The DERIVED-PIN pass, on the commit that is about to land and before anything
 * moves. This path never reaches the gate, so no `train.refreshTrain` had ever run on the union it
 * built: a derived, tree-bound file the merge made stale (the closure policy's digests, the broker
 * protocol manifest, the docs INDEX, the route golden) went straight onto the target, and the ratchet
 * ceilings a union can push over were never read. The pass regenerates the `.ctm.json#landing.refresh[]`
 * entries and then runs the ratchet checks — in that order — and any red refuses: nothing moves, and
 * the owner sees WHICH ceiling and WHICH command, instead of a fix-forward commit hours later.
 *
 * A REFRESHED commit (an owned path moved) is what lands: the same pass the gate would run has already
 * run on it, so sending it back for a gate would pay a full gate for work this pass just did. The
 * refreshed commit keeps this merge's parents (`[old, tip]`), so the move is still a pure
 * fast-forward, and it carries the `Derived-Refresh: <paths>` trailer as its evidence.
 *
 * Returns `{ next }` to continue with, or `{ refused }` — the finished refusal result, receipt and all.
 *
 * @returns {Promise<{next:string}|{refused:object}>}
 */
async function checkPinsBeforeMove({ cwd, common, receipt, old, shape, next, nowMs, check }) {
  let pins;
  try {
    pins = await check({
      cwd,
      config: loadTargetLandingConfig(cwd),
      commit: next,
      regenerate: true,
      jobId: receipt.id,
      trainsRoot: trainsRoot(cwd, common).dir,
    });
  } catch (error) {
    // A stop is the operator's, not this pass's verdict (the check rethrows it), so it propagates.
    if (error && error.code === 'stopped') throw error;
    /* REPORT: the check itself could not run (a git failure building the probe, an unreadable policy).
       Nothing was proven about this commit, so it is refused under the same shape as a red — never
       landed on an unproven tree */
    pins = {
      ok: false,
      code: 'derived_pins_red',
      reds: [{ check: 'pins_probe', command: '', exit: null, tail: [String((error && (error.message || error.code)) || 'the derived-pin check failed to run').slice(0, 500)] }],
      hint: [],
    };
  }
  if (pins.ok) return { next: pins.commit && pins.commit !== next ? pins.commit : next };
  const refused = writeReceipt(common, {
    ...receipt,
    state: 'refused',
    from: old,
    to: null,
    shape,
    dirty: Boolean(receipt.dirty),
    finished_at: isoOf(nowMs),
    error: {
      code: pins.code,
      message: pins.code === 'refresh_failed' ? 'a landing.refresh generator failed on the merged tree' : `${pins.reds.length} derived-pin check(s) are red`,
      reds: pins.reds,
    },
  });
  return {
    refused: {
      exitCode: EXIT.refused,
      payload: { contract: CONTRACT, ok: false, error: pins.code, reds: pins.reds, hint: pins.hint || [], files: null, receipt: refused },
    },
  };
}

/**
 * The whole merge, from an attested receipt to a moved target plus its record.
 *
 * `startCheck(receipt, { cwd })` is the injection seam: the default implementation starts the durable
 * `merge-check` job and resolves `{ dir }`; an injected stub is called with the finished receipt.
 *
 * `checkMergePins(args)` is the injection seam: the default is
 * `lib/landing/merge-pin-check.js#checkMergePins` with `regenerate: true`, called on the commit about
 * to land and BEFORE the move. An injected stub is called with the same args.
 *
 * `stopJob({ dir, outcome, reason })` is the injection seam: the default runs
 * `durable-job.js stop` for an older check this merge supersedes; an injected stub is called with
 * the same args and never runs a real job.
 *
 * @returns {Promise<{exitCode:number, payload:{contract:number, ok:boolean, error:string|null,
 *   reason?:string, reds?:object[], files:string[]|null, receipt:object|null}}>}
 */
async function runOwnerMerge({
  cwd, receiptId, now, startCheck = defaultStartCheck, checkMergePins = defaultCheckMergePins, stopJob = defaultStopJob,
} = {}) {
  const nowMs = toMs(now);
  const common = commonDir(cwd);
  const root = path.join(common, LANDING_DIRNAME);

  // The door is integrator-only and this is checked BEFORE anything else — a MIRROR never
  // moves the landing target, not even under an explicit request, and `land integrator handover`
  // is the only way the door opens. Refusing here means no receipt is consumed and no ref is touched.
  const role = roleOf(cwd);
  if (role.role === 'mirror') {
    return {
      exitCode: EXIT.refused,
      payload: {
        contract: CONTRACT,
        ok: false,
        error: 'not_integrator',
        reason: `box ${role.boxId || '(unidentified)'} is not the integrator (${role.integrator}); run land integrator handover on the integrator box`,
        files: null,
        receipt: null,
      },
    };
  }

  let receipt = readReceipt(common, receiptId);
  const refusal = receiptRefusal(receipt, { cwd, nowMs });
  if (refusal) {
    return {
      exitCode: EXIT.refused,
      payload: { contract: CONTRACT, ok: false, error: 'receipt_invalid', reason: refusal, files: null, receipt },
    };
  }
  const target = receipt.target;
  const branch = receipt.branch;
  // Only the COMMITTED tip is merged, re-resolved now — the receipt's own tip is what CTM saw
  // when it wrote the attestation, and a branch that moved since is merged at its current tip.
  const tip = revParse(cwd, branch);
  const old = revParse(cwd, targetRef(target));

  let shape;
  let next;
  if (isAncestor(cwd, old, tip)) {
    next = tip;
    shape = next === old ? 'already_contained' : 'fast_forward';
  } else {
    const merged = mergeTree(cwd, old, tip);
    if (merged.conflicts.length > 0) {
      // A conflict refuses with the file list; the agent merges the target into its branch and
      // runs it again. The receipt says refused, and nothing moved.
      const refused = writeReceipt(common, {
        ...receipt,
        state: 'refused',
        from: old,
        to: null,
        shape: null,
        dirty: Boolean(receipt.dirty),
        finished_at: isoOf(nowMs),
        error: { code: 'conflict', message: `merge-tree reports ${merged.conflicts.length} conflicting path(s)`, files: merged.conflicts },
      });
      return { exitCode: EXIT.conflict, payload: { contract: CONTRACT, ok: false, error: 'conflict', files: merged.conflicts, receipt: refused } };
    }
    next = commitTree(cwd, merged.tree, [old, tip], mergeMessage({ branch, target, receiptId, session: receipt.session }));
    shape = 'merge_commit';
  }

  // The derived-pin pass and its refusal, on the commit that is about to land and
  // before anything moves (see `checkPinsBeforeMove` below for why this path needs it at all).
  const pins = await checkPinsBeforeMove({ cwd, common, receipt, old, shape, next, nowMs, check: checkMergePins });
  if (pins.refused) return pins.refused;
  next = pins.next;

  // The move is `landTrain`'s — ONE fast-forward of the target, under the guard's
  // `LAND_ALLOW_MANUAL=1` fast-forward path. The merge commit's first parent is `old`, so the move is
  // a pure fast-forward and the guard's own proof holds. A target CHECKED OUT somewhere fast-forwards
  // in that worktree, so its ref, index and tracked files all move with it; a target checked out
  // nowhere is moved by compare-and-swap, exactly as before. A target that moved between the read
  // above and here is `cas_lost` (nothing moved, exit 1).
  if (next !== old) {
    // The tree must LOAD before it moves. The owner's order waives the tests, not
    // loadability — a load-time `ReferenceError` broke a primary that no test had run
    // against. A refusal here is the same shape as a conflict: nothing moved, the receipt says so.
    const unloadable = loadSmokeRefusal(await moduleLoadSmoke({ cwd, base: old, candidate: next }));
    if (unloadable) {
      const { files, message } = unloadable;
      const refused = writeReceipt(common, { ...receipt, state: 'refused', from: old, to: null, shape, finished_at: isoOf(nowMs), error: { code: 'module_load_failed', message, files } });
      return { exitCode: EXIT.refused, payload: { contract: CONTRACT, ok: false, error: 'module_load_failed', files, receipt: refused } };
    }
    try {
      // The guard's own rule needs a reason for a manual move. This move IS recorded — the
      // receipt id is the reason — so the guard must not demand `LAND_MANUAL_REASON` and must not
      // write a SECOND receipt.
      landTrain(cwd, target, next, old, { env: { LAND_ALLOW_MANUAL: '1', LAND_OM_RECEIPT: receipt.id } });
    } catch (error) {
      if (error && error.code === 'cas_lost') {
        const lost = writeReceipt(common, {
          ...receipt,
          state: 'cas_lost',
          from: old,
          to: null,
          shape,
          finished_at: isoOf(nowMs),
          error: { code: 'cas_lost', message: String(error.message || error) },
        });
        return { exitCode: EXIT.refused, payload: { contract: CONTRACT, ok: false, error: 'cas_lost', files: null, receipt: lost } };
      }
      // The target IS checked out and an uncommitted change there overlaps the fast-forward.
      // Git refused and modified NOTHING, so this is an honest refusal on the same terms as a
      // conflict: the receipt records it, and no metric, settlement or deferred check happens. Nothing
      // is stashed, reset or restored — the owner's edit is theirs.
      if (error && error.code === 'target_dirty') {
        const files = Array.isArray(error.paths) ? error.paths : [];
        const dirtied = writeReceipt(common, {
          ...receipt,
          state: 'refused',
          from: old,
          to: null,
          shape,
          dirty: Boolean(receipt.dirty),
          finished_at: isoOf(nowMs),
          error: { code: 'target_dirty', message: String(error.message || error), files },
        });
        return { exitCode: EXIT.refused, payload: { contract: CONTRACT, ok: false, error: 'target_dirty', files, receipt: dirtied } };
      }
      throw error;
    }
  }

  // The receipt is finished (state, from, to, shape) BEFORE the settle and the check, so a
  // later failure can never leave a moved target with an unattested record.
  receipt = writeReceipt(common, {
    ...receipt,
    state: 'merged',
    from: old,
    to: next,
    shape,
    settledJobs: [],
    finished_at: isoOf(nowMs),
    error: null,
  });
  appendOwnerMergeMetric({ root, receiptId: receipt.id, session: receipt.session, branch, from: old, to: next, shape, nowMs });

  // Settle, REPORTING rather than failing — the target has already moved, and "merged" is the
  // honest answer even if the queue could not be updated.
  let settledJobs = [];
  let settleError = null;
  try {
    settledJobs = settleContainedJobs({ cwd, root, to: next, receiptId: receipt.id, nowMs });
  } catch (error) {
    /* expected: a queue write that failed (mutex timeout, unreadable job file) must not turn a moved
       target into a failed command — the receipt names the jobs that DID settle */
    settleError = { code: typeof error.code === 'string' ? error.code : 'settle_failed', message: String(error.message || error) };
  }
  receipt = writeReceipt(common, { ...receipt, settledJobs, ...(settleError ? { settleError } : {}) });

  // This merge SUPERSEDES an older check still live for a tip it already contains —
  // the newer gate covers the older one's tree, and two full gates at once is the load this exists to
  // avoid. REPORT, never fatal: the target has already moved, so a stop that could not run is
  // recorded on this receipt and the merge stands.
  let supersedeError = null;
  try {
    await supersedeOlderChecks({ common, cwd, receipt, stopJob, nowMs });
  } catch (error) {
    /* REPORT: named on the receipt below; a supersede failure never fails a landed merge */
    supersedeError = { code: typeof error.code === 'string' ? error.code : 'supersede_failed', message: String(error.message || error) };
  }
  if (supersedeError) receipt = writeReceipt(common, { ...receipt, supersedeError });

  // Start the deferred check. A starter that throws downgrades the check to 'skipped' —
  // the merge itself is never rolled back for it.
  let check;
  try {
    const started = await startCheck(receipt, { cwd });
    check = { state: 'pending', dir: started && started.dir ? started.dir : null, log: null, failedPhases: [] };
  } catch (error) {
    /* expected: no service manager, no durable-job script or a refused unit — the merge stands and
       the check records why it never started */
    check = {
      state: 'skipped',
      dir: null,
      log: null,
      failedPhases: [],
      error: { code: typeof error.code === 'string' ? error.code : 'check_start_failed', message: String(error.message || error) },
    };
  }
  receipt = writeReceipt(common, { ...receipt, check });

  return { exitCode: EXIT.merged, payload: { contract: CONTRACT, ok: true, error: null, files: null, receipt } };
}

// --- rendering (bin/land.js owns the printing; the wording lives here with the data) --------------

// One line per receipt on `land status`, and the summary of a `land merge --receipt` run.
function statusLine(receipt) {
  if (!receipt) return 'owner merge: (unreadable)';
  const to = typeof receipt.to === 'string' && receipt.to ? receipt.to.slice(0, 12) : '-';
  const check = receipt.check && receipt.check.state ? ` check ${receipt.check.state}` : '';
  return `owner merge ${receipt.id}: ${receipt.state} ${receipt.branch} -> ${to}${check}`;
}

function summaryLine(payload) {
  if (!payload) return 'owner merge: no result';
  if (payload.ok) return `${statusLine(payload.receipt)} (${payload.receipt && payload.receipt.shape ? payload.receipt.shape : 'merged'})`;
  const files = Array.isArray(payload.files) && payload.files.length ? ` files: ${payload.files.join(', ')}` : '';
  const receipt = payload.receipt ? `${statusLine(payload.receipt)}: ` : '';
  return `${receipt}refused${payload.reason ? ` (${payload.reason})` : ''} ${payload.error}${files}`;
}

module.exports = {
  CONTRACT,
  EVENT_CONTRACT,
  RECEIPT_MAX_AGE_MS,
  CHECK_DEADLINE_MS,
  CHECK_NAME_PREFIX,
  FAIL_PHASE_RE,
  EXIT,
  toMs,
  receiptsDir,
  receiptFile,
  receiptLogPath,
  readReceipt,
  writeReceipt,
  listReceipts,
  createReceipt,
  receiptRefusal,
  mergeMessage,
  appendOwnerMergeMetric,
  settleContainedJobs,
  checkStartArgv,
  parseStartSummary,
  defaultStartCheck,
  stopStartArgv,
  defaultStopJob,
  supersedeOlderChecks,
  defaultRunGate,
  failedPhasesFrom,
  runOwnerMerge,
  runMergeCheck,
  statusLine,
  summaryLine,
};
