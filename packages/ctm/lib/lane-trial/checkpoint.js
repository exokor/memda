'use strict';

// The checkpoint DOOR and its SETTLE. A trial's arm-B lane lead cannot commit without a CTM-written
// checkpoint review approving its staged tree (the pre-commit hook reads the receipt); this module is
// where that review is REQUESTED (launching a read-only review worker) and SETTLED (parsing its verdict
// and writing the receipt).
//
// TWO HALVES, ONE HOME:
//   * `requestCheckpoint` — steps 1-8: resolve the caller's lane + enrollment, the trial and its
//     basis ruling, run the git reads, write the brief AND its side files INSIDE the lane worktree,
//     launch the review worker through `createWorkerSession`, insert the `requested` row.
//
// CALLER TEXT GOES TO SIDE FILES, NEVER INTO THE BRIEF: the staged diff, the plan, the lane scope and
// the lead note are written beside the brief (`<tree>.diff`, `<tree>.context.md`,
// `plan-<id>.plan.md`, `plan-<id>.context.md`) and the brief only names their absolute paths. The
// launch path parses the brief it is handed (lib/session-create/worker-brief.js), and a raw diff line
// or a `{{name}}` token in the caller's text would otherwise refuse the launch
// (`brief_references_missing_paths` / `brief_placeholder_unknown`).
//   * `settleCheckpoint` + `parseCheckpointVerdict`: the worker's report text is parsed, the row
//     is settled exactly once, and (for `kind:'diff'`) the receipt is written for EITHER verdict.
//
// A `requested` ROW NEVER LOCKS A LANE OUT FOR GOOD (step 4 recovery): before refusing
// `review_in_flight`, `requestCheckpoint` settles a row whose worker already went terminal (a CTM
// restart between the exit and the settle, or a settle that threw), and marks `invalid`/`stale` a row
// whose worker never reached terminal and that outlived REVIEW_STALE_MS. The payload/report readers it
// uses (`checkpointReviewOf`, `readReportText`) are the SAME ones the terminal settle uses.
//
// THE REVIEWER IS A PARAMETER, NEVER A CONSTANT: model/route come from the trial row (`reviewer_model`,
// `reviewer_route`), which already proved to name the active basis ruling. Nothing here hard-codes a
// model id.
//
// GIT IS ARGV, NEVER A SHELL: every call is `execFile('git', [...], { cwd })` — ASYNC, with the
// argument array and the lane worktree as cwd (the "no shell" rule); the tests may inject `deps.git`
// only to hand it a sanitized environment, and the default is the production argv call.
//
// NOTHING HERE BLOCKS THE SERVING THREAD: this door is reached from CTM's own HTTP handler, so a
// synchronous `git write-tree` / `git diff` of up to DIFF_MAX_BYTES — or a `readFile`/`writeFile` of the
// brief and the receipt — would freeze every session's typing for its duration. Every git call is
// `lib/process-launch.js`'s promisified `execFile` (the boot-time spawn broker, so the 3-4 GB CTM
// process never forks per read — see lib/program/main-divergence.js), every file call is
// `node:fs/promises`, and `readReportText`, `writeSideFile`, `ensureExcludeLine` and `writeReceipt` are
// async for exactly that reason.
//
// THE RECEIPT (`confidence` included) is `<git-dir>/ctm-checkpoint/<tree>.json`, written via
// tmp + rename at mode 0600, exactly the shape tools/checkpoint-receipt-check.js#validateReceipt accepts.

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const util = require('node:util');

const { ProgramError } = require('../program/staffing');
const { activeRulings, getLane } = require('../program/store-read');
const { boolFlag } = require('../env-flags');
const store = require('./store');
const brief = require('./checkpoint-brief');
// The owner-only mode and the atomic tmp+rename go through the platform seam (platform-seam-lint patterns 6/19).
const { writeFileAtomic } = require('@memda/shared/platform/fs-replace.js');
const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');

/** The staged diff's byte cap — a bigger change is not reviewable in one worker context. */
const DIFF_MAX_BYTES = 400000;
/**
 * The git runner's stdout cap: DIFF_MAX_BYTES plus a wide margin, so `git diff --cached -U25` is read
 * WHOLE up to the cap and the door's own `diff_too_large` (400 KB) is the limit that fires — never the
 * pipe. `execFile`'s default 1 MB would otherwise truncate-with-error somewhere between the two.
 */
const GIT_MAX_BUFFER = DIFF_MAX_BYTES * 8;
/** A plan is 1..20 000 characters. */
const PLAN_MD_MAX = 20000;
/** The lead's note is at most 500 characters. */
const NOTE_MAX = 500;
/** The review kinds. The package adds the
 *  enforced final review (`kind:'final'`), which is dispatched to lib/lane-review/final-review.js
 *  BEFORE this door's own lane/enrollment resolution — the arm-B path stays byte-identical. */
const KINDS = Object.freeze(['diff', 'plan', 'final']);
/**
 * Step 4: how old a still-`requested` row must be before the door treats it as abandoned.
 * The review worker's own deadline is 30 min — lib/session-create/worker-exec-profile.js's
 * `BASELINE.deadlineMs = 30 * 60 * 1000` — and a worker that outlives it is killed by the progress
 * guard, so a row older than 30 min + 10 min margin whose worker never went terminal will never be
 * settled by the exit path. Without this, a killed/never-terminal worker would refuse every later
 * request `review_in_flight` forever and the arm-B lane could never commit again.
 */
const REVIEW_STALE_MS = 40 * 60 * 1000;
/** Invalid reasons for a settled review, plus the door's own `stale`: a `requested`
 *  row whose worker never went terminal and that outlived REVIEW_STALE_MS. */
const INVALID_REASONS = Object.freeze(['no_block', 'bad_json', 'tree_mismatch', 'bad_verdict', 'bad_confidence', 'worker_failed', 'stale']);
/** The brief directory INSIDE the lane worktree (added to the worktree's info/exclude). */
const BRIEF_DIR = '.ctm-checkpoint';
/** The receipt directory under the lane's git dir. */
const RECEIPT_DIR = 'ctm-checkpoint';
const RECEIPT_VERSION = 1;
const RECEIPT_KIND = 'ctm-checkpoint-receipt';
/** The one verdict-block fence. */
const VERDICT_RE = /```checkpoint-verdict\s*\n([\s\S]*?)```/g;
const VERDICTS = Object.freeze(['approve', 'request_changes']);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** A typed door refusal — CTM's own code, mapped to a status by `checkpointRefusalStatus`. */
function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

/**
 * Steps 6-7: turn a refusal from the launch path into a TYPED door refusal — never an uncaught
 * 500. The launch path (`lib/session-create/delegate-worker#createWorkerSession`) refuses a bad brief
 * with a `DelegateError` whose `.code` is the `brief_*` code `lib/session-create/worker-brief.js`
 * raised (and `.extra` its `details`, e.g. `{placeholders}` / `{missing}`); any other coded error is a
 * launch-side refusal (a route refusal, a brief-adjacent code); an uncoded error is an unexpected
 * failure. The message is preserved; the stack is not.
 *
 * @param {Error & {code?:string, extra?:object}} error
 * @returns {ProgramError}
 */
function launchRefusal(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  const message = (error && error.message) || 'unknown error';
  if (code.startsWith('brief_')) {
    const detail = error && error.extra && typeof error.extra === 'object' ? error.extra : {};
    return refuse('checkpoint_brief_invalid', `The review brief was refused: ${message}`, { ...detail, cause_code: code });
  }
  if (code) {
    return refuse('checkpoint_launch_refused', `The review worker launch was refused: ${message}`, { cause_code: code });
  }
  return refuse('checkpoint_launch_failed', `The review worker launch failed: ${message}`, {});
}

/** The env every git call runs under: the process's, minus a leaked GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE
 *  (the lane worktree names its own), so a server process that happens to hold one cannot misdirect the
 *  door at another repository. */
function gitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

/**
 * The default git runner: argv only, never a shell — and ASYNC, so a `write-tree`/`diff` of a large
 * staged tree never blocks the serving thread. The launcher is `lib/process-launch.js`'s promisified
 * `execFile` (the boot-time spawn broker), the repo's route for git from the serving thread: on Linux
 * libuv forks the whole 3-4 GB CTM process for a native `child_process.execFile`, and
 * bin/main-thread-lint.js counts a promisified child_process alias as exactly that native fork (see
 * lib/program/main-divergence.js — the same module, the same rule). Outside a broker-started process it
 * is node's own async execFile, unchanged, so tests and the CLI are unaffected.
 *
 * Resolves (never rejects) with `{ok, stdout, stderr, status}`, the same shape the previous synchronous
 * runner returned, so every caller reads `.ok`/`.status` and the injected `deps.git` seam is a
 * Promise-returning function.
 */
function defaultExecFileAsync() {
  return util.promisify(require('../process-launch').execFile);
}

async function defaultGit(cwd, args, opts = {}) {
  try {
    const { stdout, stderr } = await defaultExecFileAsync()('git', args, {
      cwd, env: gitEnv(), encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER, windowsHide: true,
      // `git patch-id --stable` reads its patch from stdin, so the runner
      // accepts an optional `{input}` — every existing call omits it and is byte-for-byte unchanged.
      ...(opts && opts.input !== undefined ? { input: String(opts.input) } : {}),
    });
    return { ok: true, stdout: String(stdout), stderr: String(stderr || ''), status: 0 };
  } catch (error) {
    /* expected: a git command that legitimately exits non-zero (an unstaged diff, a missing ref) -- the
     * caller reads `.ok`/`.status` and decides; this runner must never reject past it. */
    const stdout = error && error.stdout !== undefined ? String(error.stdout) : '';
    const stderr = error && error.stderr !== undefined ? String(error.stderr) : '';
    const status = error && typeof error.status === 'number' ? error.status : null;
    return { ok: false, stdout, stderr: stderr || (error && error.message ? String(error.message) : 'git failed'), status };
  }
}

function baseDeps(deps = {}) {
  return {
    ...deps,
    git: typeof deps.git === 'function' ? deps.git : defaultGit,
    now: typeof deps.now === 'function' ? deps.now : (() => new Date().toISOString()),
    flag: typeof deps.flag === 'function' ? deps.flag : (() => boolFlag('CTM_LANE_TRIAL', true)),
    newReviewId: typeof deps.newReviewId === 'function' ? deps.newReviewId : (() => `ckr_${crypto.randomBytes(8).toString('hex')}`),
  };
}

/** The owner write, or a coded refusal — the serving process holds no write handle. */
function laneTrialMutate(deps, op, args) {
  const write = deps.laneTrialMutate;
  if (typeof write !== 'function') {
    throw refuse('store_unavailable', 'The lane-trial owner store is not available on this server.', { op });
  }
  return write(op, args);
}

/** Step 6: append `.ctm-checkpoint/` to the file `git rev-parse --git-path info/exclude` names,
 *  ONCE (idempotent — a second request never duplicates the line). Async file I/O: this runs on the
 *  serving thread. */
async function ensureExcludeLine(git, cwd) {
  const resolved = await git(cwd, ['rev-parse', '--git-path', 'info/exclude']);
  if (!resolved.ok || !resolved.stdout.trim()) return;
  const excludePath = path.resolve(cwd, resolved.stdout.trim());
  let current = '';
  try {
    current = await fs.readFile(excludePath, 'utf8');
  } catch {
    // expected: no info/exclude file yet (a fresh worktree) — create it below
    current = '';
  }
  const line = `${BRIEF_DIR}/`;
  if (current.split('\n').some((existing) => existing.trim() === line)) return;
  await fs.mkdir(path.dirname(excludePath), { recursive: true });
  const separator = current === '' || current.endsWith('\n') ? '' : '\n';
  await fs.writeFile(excludePath, `${current}${separator}${line}\n`);
}

/** Step 6: write ONE checkpoint file INSIDE the lane worktree at mode 0600 — the brief, and the
 *  side files (the exact diff/plan and the free-text context) the brief names. Returns its absolute
 *  path. `content` is written EXACTLY, byte-for-byte (no escaping, no added/removed newline). */
async function writeSideFile(cwd, name, content) {
  const dir = path.join(cwd, BRIEF_DIR);
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, content, { mode: OWNER_FILE_MODE });
  return filePath;
}

/** The distinct first path segments of a `--numstat` report — the review's "areas" audit. */
function areasOf(numstat) {
  const areas = new Set();
  for (const line of String(numstat || '').split('\n')) {
    const cols = line.split('\t');
    const file = cols.length >= 3 ? cols[2] : '';
    const segment = String(file).split('/')[0];
    if (segment) areas.add(segment);
  }
  return [...areas];
}

/** Steps 1-4: the caller's lane + enrollment (arm B), the trial, its ruling, and the workspace. */
function resolveDoor({ callerCtmSessionId, programId }, deps) {
  const db = deps.db;
  const lane = store.readLaneBySession(db, callerCtmSessionId);
  const enrollment = lane ? store.readEnrollment(db, lane.ticketId) : null;
  // 1. the caller must be an ENROLLED ARM-B lane lead — arm A and an unenrolled lane are the same "no".
  if (!lane || !enrollment || enrollment.arm !== 'B') {
    throw refuse('not_trial_b_lane', 'Only an enrolled trial arm-B lane lead may request a checkpoint review.', {});
  }
  const trial = store.readTrialById(db, enrollment.trialId);
  if (!trial) throw refuse('not_trial_b_lane', 'This lane\'s trial no longer exists.', {});
  // 2. the trial is on, and the ruling it was started on is still active for the program.
  if (!deps.flag()) throw refuse('trial_disabled', 'The lane trial feature is off (CTM_LANE_TRIAL=0).', {});
  const ruling = activeRulings(db, [trial.programId || programId || '', 'global']).find((row) => row.id === trial.basisRulingId);
  if (!ruling) {
    throw refuse('basis_ruling_revoked', `The trial's basis ruling ${trial.basisRulingId} is no longer active.`, { basis_ruling_id: trial.basisRulingId });
  }
  // 3. the lane's workspace (its worktree path) — the cwd every git call and the brief live under.
  const cwd = lane.placement && lane.placement.workspace && lane.placement.workspace.path
    ? String(lane.placement.workspace.path) : '';
  if (!cwd) throw refuse('worktree_unknown', 'This lane has no recorded workspace; nothing to review.', { ticket_id: lane.ticketId });
  return { lane, enrollment, trial, cwd };
}

/**
 * The checkpoint payload a review worker's launch record carries — `{reviewId, cwd, reportPath}`
 * — or null for a worker that is not a checkpoint review (an absent `checkpointReviewId`). PURE, and the
 * ONE reader: `lib/session-create/delegate-worker/parts/02-retire-worker.js` (the terminal settle) and
 * the door's stuck-row recovery below both go through it, so the report path is never resolved twice.
 *
 * @param {object|null} row a worker-session row (`launch_json`, `report_path`)
 * @returns {{reviewId:string, cwd:string, reportPath:string}|null}
 */
function checkpointReviewOf(row) {
  let recipe = null;
  try {
    recipe = row && row.launch_json ? JSON.parse(row.launch_json) : null;
  } catch {
    // expected: an unreadable launch record carries no checkpoint payload — no review to settle
    return null;
  }
  const reviewId = recipe && recipe.checkpointReviewId ? String(recipe.checkpointReviewId) : '';
  if (!reviewId) return null;
  return { reviewId, cwd: String(recipe.cwd || ''), reportPath: String(recipe.reportPath || (row && row.report_path) || '') };
}

/**
 * The report text a review settled from — the worker's report file at `payload.reportPath`, else
 * `fallbackText` (the worker's final turn). ASYNC (a `readFile` on the serving thread); shared by the
 * terminal settle and the door recovery.
 *
 * @param {{reportPath?:string}|null} payload
 * @param {string} [fallbackText]
 * @returns {Promise<string>}
 */
async function readReportText(payload, fallbackText) {
  let reportText = '';
  try {
    reportText = payload && payload.reportPath ? await fs.readFile(payload.reportPath, 'utf8') : '';
  } catch {
    // expected: the worker wrote no report file — the fallback text (its final turn) is used instead
    reportText = '';
  }
  if (!reportText.trim() && typeof fallbackText === 'string') reportText = fallbackText;
  return reportText;
}

/** Step 4: whether a `requested` row has outlived REVIEW_STALE_MS. PURE. */
function isStale(row, nowIso) {
  const requestedMs = Date.parse(String((row && row.requestedAt) || ''));
  const nowMs = Date.parse(String(nowIso || ''));
  return Number.isFinite(requestedMs) && Number.isFinite(nowMs) && nowMs - requestedMs > REVIEW_STALE_MS;
}

/** The worker row for a session id, or null — an unreadable row is REPORTED, never thrown past the door. */
function readWorkerRow(d, workerId) {
  try {
    return d.getWorkerSession(workerId) || null;
  } catch (error) {
    // REPORT: an unreadable worker row is treated as unknown; the stale clock then decides.
    console.warn(`[checkpoint] could not read the worker row for ${workerId}: ${error && error.message}`);
    return null;
  }
}

/** Step 4 recovery, the two ways a row is stuck. Throws are caught by the caller. */
async function recoverStuckRequested(row, d) {
  const workerId = String(row.workerCtmSessionId || '');
  const workerRow = workerId && typeof d.getWorkerSession === 'function' ? readWorkerRow(d, workerId) : null;
  if (workerRow && workerRow.terminal_at) {
    // (1) The worker already went terminal but the settle never ran (a CTM restart between its exit and
    // `markWorkerTerminal`, or a settle that threw). Settle it now through the SAME path the exit hook
    // uses — the report text is the worker's report file, resolved by the shared reader above.
    const payload = checkpointReviewOf(workerRow) || { reviewId: row.id, cwd: '', reportPath: '' };
    await settleCheckpoint({
      reviewId: payload.reviewId || row.id,
      workerCtmSessionId: workerId,
      terminalStatus: String(workerRow.terminal_status || '') === 'failed' ? 'failed' : 'completed',
      reportText: await readReportText(payload),
      cwd: payload.cwd || '',
    }, { db: d.db, laneTrialMutate: d.laneTrialMutate, git: d.git, now: d.now });
    return;
  }
  if (isStale(row, d.now())) {
    // (2) Never terminal and past the worker deadline: its review will never settle, so mark the row
    // `invalid`/`stale` through the owner write and let the new request proceed.
    laneTrialMutate(d, 'checkpointSettle', {
      id: row.id, state: 'invalid', verdict: null, confidence: null, findingsCount: null,
      diffStatsJson: row.diffStatsJson, invalidReason: 'stale', settledAt: d.now(),
    });
  }
  // (3) Live and fresh: nothing to recover — the caller refuses `review_in_flight`.
}

/**
 * Step 4, made non-permanent: a `requested` row only refuses a new request while its review is
 * genuinely still running. Before refusing, resolve a stuck row (see `recoverStuckRequested`) and
 * re-check. Recovery is best-effort: a failure is REPORTED and the door falls back to refusing, exactly
 * as it did before this existed — never a lane locked out for good.
 *
 * @returns {Promise<object|null>} the `requested` row still blocking the lane, or null once resolved
 */
async function resolveStuckReviewInFlight(row, d) {
  try {
    await recoverStuckRequested(row, d);
  } catch (error) {
    // REPORT: recovery is best-effort — a failure leaves the row requested and the door refuses below.
    console.warn(`[checkpoint] stuck-review recovery failed for ${row.id}: ${error && error.message}`);
  }
  return store.readRequestedCheckpoint(d.db, row.ticketId);
}

/**
 * `requestCheckpoint`: steps 1-8, DI'd so the whole door is unit-tested without a port or a router.
 *
 * @param {{callerCtmSessionId:string, kind:string, planMd?:string, note?:string}} input
 * @param {{db:object, laneTrialMutate:Function, git?:Function, now?:Function, flag?:Function,
 *   newReviewId?:Function, createWorkerSession?:Function, getWorkerSession?:Function,
 *   notifyLead?:Function}} deps `git(cwd, args)` is ASYNC (returns `Promise<{ok,stdout,stderr,status}>`);
 *   `getWorkerSession(id)` reads a worker row — used only to recover a stuck `requested` row (a review
 *   whose worker already went terminal but never settled).
 * @returns {Promise<{ok:true, review_id:string, worker_ctm_session_id:string, tree:string|null,
 *   round:number, reviewer:{model:string, route:string}}>}
 * @throws {ProgramError} invalid_request | not_trial_b_lane | trial_disabled | basis_ruling_revoked |
 *   review_in_flight | worktree_unknown | unstaged_changes | nothing_staged | diff_too_large |
 *   plan_md_required | checkpoint_brief_invalid | checkpoint_launch_refused | checkpoint_launch_failed
 */
async function requestCheckpoint(input = {}, deps = {}) {
  const d = baseDeps(deps);
  const db = d.db;
  const callerCtmSessionId = String(input.callerCtmSessionId || '').trim();
  const kind = String(input.kind || '').trim();
  if (!KINDS.includes(kind)) {
    throw refuse('invalid_request', `kind must be one of ${KINDS.join(', ')}.`, { field: 'kind' });
  }
  const planMd = input.planMd === undefined || input.planMd === null ? '' : String(input.planMd);
  const note = nonEmptyString(input.note) ? String(input.note).slice(0, NOTE_MAX) : '';
  if (kind === 'plan' && (planMd.length < 1)) {
    throw refuse('plan_md_required', 'A plan review needs plan_md (1..%d characters).'.replace('%d', String(PLAN_MD_MAX)), { field: 'plan_md' });
  }
  if (kind === 'plan' && planMd.length > PLAN_MD_MAX) {
    throw refuse('invalid_request', `plan_md must be at most ${PLAN_MD_MAX} characters.`, { field: 'plan_md' });
  }

  // `kind:'final'` is a DIFFERENT
  // door — lib/lane-review/final-review.js — dispatched HERE, BEFORE resolveDoor, so the arm-B lane /
  // enrollment path below is byte-for-byte unchanged (a final lane is not a trial lane). The door module
  // is INJECTED (like createWorkerSession) because lib/lane-trial must keep no edge into lib/lane-review:
  // tools/dependency-lint.js would otherwise see the cycle checkpoint -> final-review -> checkpoint.
  if (kind === 'final') {
    const requestFinalReview = d.requestFinalReview;
    if (typeof requestFinalReview !== 'function') {
      throw refuse('store_unavailable', 'requestFinalReview was not injected for the final-review door.', {});
    }
    // The lead's optional report path rides through to the door, which reads it
    // and renders it into the ledger side file. Absent ⇒ `undefined`, and the door collects worker
    // ledgers only (a missing path is a missing SOURCE, never a refusal).
    return requestFinalReview({ callerCtmSessionId, note, programId: input.programId, ledgerPath: input.ledgerPath }, d);
  }

  const { lane, trial, cwd } = resolveDoor({ callerCtmSessionId, programId: input.programId }, d);
  // Step 4's "one in flight": a second request while a `requested` row exists is refused — but
  // ONLY while the review is genuinely still running. A row whose worker already went terminal (a CTM
  // restart between the exit and the settle, or a settle that threw) is settled now, and one older than
  // REVIEW_STALE_MS is marked `invalid`/`stale`, so a stuck row can never lock the lane out for good.
  const inFlight = store.readRequestedCheckpoint(db, lane.ticketId);
  if (inFlight) {
    const remaining = await resolveStuckReviewInFlight(inFlight, d);
    if (remaining) {
      throw refuse('review_in_flight', 'A checkpoint review is already in flight for this lane.', {
        ticket_id: lane.ticketId,
        worker_ctm_session_id: remaining.workerCtmSessionId || null,
      });
    }
  }

  const git = d.git;
  let tree = null; let head = null; let diff = ''; let diffStatsJson = null;
  if (kind === 'diff') {
    const unstaged = await git(cwd, ['diff', '--quiet']);
    if (!unstaged.ok) throw refuse('unstaged_changes', 'Stage exactly what you will commit: the working tree has unstaged edits.', { ticket_id: lane.ticketId });
    const treeResult = await git(cwd, ['write-tree']);
    if (!treeResult.ok || !treeResult.stdout.trim()) throw refuse('worktree_unknown', 'git write-tree failed for the lane worktree.', {});
    tree = treeResult.stdout.trim();
    const headResult = await git(cwd, ['rev-parse', 'HEAD']);
    head = headResult.ok ? headResult.stdout.trim() : '';
    const diffResult = await git(cwd, ['diff', '--cached', '-U25', '--no-color']);
    diff = diffResult.ok ? diffResult.stdout : '';
    if (!diff.trim()) throw refuse('nothing_staged', 'Nothing is staged: git diff --cached is empty.', { ticket_id: lane.ticketId });
    if (Buffer.byteLength(diff, 'utf8') > DIFF_MAX_BYTES) {
      throw refuse('diff_too_large', `The staged diff exceeds ${DIFF_MAX_BYTES} bytes.`, { bytes: Buffer.byteLength(diff, 'utf8') });
    }
    const numstat = await git(cwd, ['diff', '--cached', '--numstat']);
    diffStatsJson = JSON.stringify({ bytes: Buffer.byteLength(diff, 'utf8'), areas: areasOf(numstat.ok ? numstat.stdout : '') });
  }

  const reviewId = d.newReviewId();
  const prior = store.listCheckpointReviews(db, lane.ticketId);
  // Step 5: the round counts the reviews already recorded for THIS kind (a plan's head is null).
  const round = 1 + prior.filter((row) => row.kind === kind && (kind === 'plan' || row.head === head)).length;

  // Embedded text goes to SIDE FILES, never into the brief (see checkpoint-brief.js's note): the exact
  // staged diff / the plan / the lane's free text are caller-supplied, and the launch path parses the
  // brief it is handed, so a diff line or a `{{name}}` token in them would refuse the launch. The brief
  // only NAMES these absolute paths for the reviewer to read first — its own text is CTM's.
  await ensureExcludeLine(git, cwd);
  const scopeMd = lane.scopeMd || '';
  const contextText = brief.renderContext({ scopeMd, doneCriteriaMd: lane.doneCriteriaMd, note });
  let briefText;
  let briefName;
  if (kind === 'diff') {
    const diffPath = await writeSideFile(cwd, `${tree}.diff`, diff);
    const contextPath = await writeSideFile(cwd, `${tree}.context.md`, contextText);
    briefText = brief.renderDiffBrief({ tree, head, round, diffPath, contextPath });
    briefName = `${tree}.md`;
  } else {
    const planPath = await writeSideFile(cwd, `plan-${reviewId}.plan.md`, planMd);
    const contextPath = await writeSideFile(cwd, `plan-${reviewId}.context.md`, contextText);
    briefText = brief.renderPlanBrief({ round, planPath, contextPath });
    briefName = `plan-${reviewId}.md`;
  }
  const briefPath = await writeSideFile(cwd, briefName, briefText);

  // The launch seam is always injected: lib/api/programs/init/01.js wires the real
  // lib/session-create/delegate-worker#createWorkerSession, and tests inject a stub. It is NOT
  // required here — lib/lane-trial must not reach into lib/session-create, or
  // tools/dependency-lint.js sees a cycle (checkpoint -> delegate-worker -> init/01 -> 02-retire-worker -> checkpoint).
  const createWorkerSession = d.createWorkerSession;
  if (typeof createWorkerSession !== 'function') {
    throw refuse('store_unavailable', 'createWorkerSession was not injected for the checkpoint door.', {});
  }
  // A refusal from the launch path (lib/session-create/worker-brief.js's `brief_*` errors, or any other
  // coded DelegateError such as a route refusal) is a TYPED door refusal, never an uncaught 500: the
  // caller must see the code it can act on. `checkpointRefusalStatus` maps each to its HTTP status.
  let launched;
  try {
    launched = await createWorkerSession({
      briefPath,
      cwd,
      workerProfile: 'review',
      parentAgentSessionId: callerCtmSessionId,
      route: trial.reviewerRoute,
      model: trial.reviewerModel,
      // The ruling this trial was started on is the basis the launch records.
      routeBasis: { basis: 'ruling', basis_ref: trial.basisRulingId },
      checkpointReviewId: reviewId,
      title: 'checkpoint review',
      task: { class: 'review', summary: `checkpoint ${kind}` },
    });
  } catch (error) {
    throw launchRefusal(error);
  }
  const workerCtmSessionId = String((launched && (launched.ctm_session_id || launched.ctmSessionId)) || '');

  const requestedAt = d.now();
  laneTrialMutate(d, 'checkpointInsert', {
    id: reviewId,
    ticketId: lane.ticketId,
    trialId: trial.id,
    kind,
    tree,
    head,
    round,
    workerCtmSessionId,
    reviewerModel: trial.reviewerModel,
    reviewerRoute: trial.reviewerRoute,
    state: 'requested',
    verdict: null,
    confidence: null,
    findingsCount: null,
    diffStatsJson,
    invalidReason: null,
    requestedAt,
    settledAt: null,
  });

  return {
    ok: true,
    review_id: reviewId,
    worker_ctm_session_id: workerCtmSessionId,
    tree,
    round,
    reviewer: { model: trial.reviewerModel, route: trial.reviewerRoute },
  };
}

/**
 * Parse the reviewer's report text into a verdict, or the FIRST invalid reason.
 * `expectedTree` is null for a plan (no tree to match).
 *
 * @param {string} text the worker's report text
 * @param {string|null} expectedTree the reviewed tree (kind:'diff'), else null
 * @returns {{verdict:string, confidence:number, findings:string[]} | {invalid:string}}
 */
function parseCheckpointVerdict(text, expectedTree) {
  if (typeof text !== 'string' || !text.trim()) return { invalid: 'no_block' };
  const matches = [...text.matchAll(VERDICT_RE)];
  if (!matches.length) return { invalid: 'no_block' };
  let block;
  try {
    block = JSON.parse(matches[matches.length - 1][1]);
  } catch {
    // expected: a reviewer's malformed JSON block -- refused as bad_json, never thrown past the door
    return { invalid: 'bad_json' };
  }
  if (!block || typeof block !== 'object' || Array.isArray(block)) return { invalid: 'bad_json' };
  if (expectedTree !== null && expectedTree !== undefined && block.tree !== expectedTree) return { invalid: 'tree_mismatch' };
  if (!VERDICTS.includes(block.verdict)) return { invalid: 'bad_verdict' };
  if (!Number.isInteger(block.confidence) || block.confidence < 0 || block.confidence > 100) return { invalid: 'bad_confidence' };
  const findings = Array.isArray(block.findings) ? block.findings.map((f) => String(f)) : [];
  return { verdict: block.verdict, confidence: block.confidence, findings };
}

/**
 * The ONE atomic receipt write, shared by the trial's tree-keyed receipt and the final
 * review's head-keyed one (lib/lane-review/final-review.js). Resolves the lane git dir, makes
 * `<gitDir>/<dirName>/`, and writes `<gitDir>/<dirName>/<fileName>` via tmp + rename at mode 0600 —
 * the exact bytes `tools/checkpoint-receipt-check.js#validateReceipt` accepts. Async I/O.
 */
async function writeReceiptFile(git, cwd, dirName, fileName, receipt) {
  const resolved = await git(cwd, ['rev-parse', '--absolute-git-dir']);
  if (!resolved.ok || !resolved.stdout.trim()) throw refuse('worktree_unknown', 'Could not resolve the lane git directory for the receipt.', {});
  const gitDir = resolved.stdout.trim();
  const dir = path.join(gitDir, dirName);
  await fs.mkdir(dir, { recursive: true });
  const finalPath = path.join(dir, fileName);
  await writeFileAtomic(finalPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: OWNER_FILE_MODE });
  return finalPath;
}

/** Write `<gitDir>/ctm-checkpoint/<tree>.json` via tmp + rename at mode 0600. Async I/O. */
async function writeReceipt(git, cwd, receipt) {
  return writeReceiptFile(git, cwd, RECEIPT_DIR, `${receipt.tree}.json`, receipt);
}

/**
 * `settleCheckpoint`: settle ONE review row from its worker's terminal status + report text.
 * Idempotent — a row already `done`/`invalid` is never rewritten. On a `done` `kind:'diff'` row the
 * receipt is written for EITHER verdict; a `kind:'plan'` row writes only the row.
 *
 * @param {{reviewId:string, workerCtmSessionId?:string, terminalStatus:string, reportText?:string}} input
 * @param {{db:object, laneTrialMutate:Function, git?:Function, now?:Function, notifyLead?:Function}} deps
 * @returns {{ok:boolean, code?:string, noop?:boolean, state?:string, verdict?:string|null,
 *   confidence?:number|null, findings_count?:number, reason?:string}}
 */
async function settleCheckpoint(input = {}, deps = {}) {
  const d = baseDeps(deps);
  const db = d.db;
  const reviewId = String(input.reviewId || '').trim();
  const row = store.readCheckpointReview(db, reviewId);
  if (!row) return { ok: false, code: 'unknown_review' };
  // Idempotence: a `done`/`invalid` row is never rewritten (a second settle, or the watchdog racing
  // the exit path, is a no-op).
  if (row.state !== 'requested') return { ok: true, noop: true, state: row.state };
  const workerCtmSessionId = String(input.workerCtmSessionId || row.workerCtmSessionId || '');
  const settledAt = d.now();

  // A failed worker is invalid before any parse — there is no report to trust.
  const parsed = input.terminalStatus === 'failed'
    ? { invalid: 'worker_failed' }
    : parseCheckpointVerdict(input.reportText, row.kind === 'diff' ? row.tree : null);

  if (parsed.invalid) {
    laneTrialMutate(d, 'checkpointSettle', {
      id: row.id, state: 'invalid', verdict: null, confidence: null, findingsCount: null,
      diffStatsJson: row.diffStatsJson, invalidReason: parsed.invalid, settledAt,
    });
    return { ok: true, state: 'invalid', reason: parsed.invalid, verdict: null, confidence: null, findings_count: 0 };
  }

  if (row.kind === 'diff') {
    // The lane worktree the review ran in: the caller's own `cwd` (its launch_json.cwd), else the
    // lane row's recorded workspace. One of the two always exists for a real request.
    const lane = getLane(db, row.ticketId);
    const cwd = String(input.cwd || (lane && lane.placement && lane.placement.workspace && lane.placement.workspace.path) || '');
    if (!cwd) return { ok: false, code: 'worktree_unknown' };
    await writeReceipt(d.git, cwd, {
      version: RECEIPT_VERSION,
      kind: RECEIPT_KIND,
      review_id: row.id,
      trial_id: row.trialId,
      ticket_id: row.ticketId,
      arm: 'B',
      tree: row.tree,
      head: row.head || '',
      round: row.round,
      verdict: parsed.verdict,
      confidence: parsed.confidence,
      findings_count: parsed.findings.length,
      reviewer: { model: row.reviewerModel, route: row.reviewerRoute, worker_ctm_session_id: workerCtmSessionId },
      at: settledAt,
    });
  }

  laneTrialMutate(d, 'checkpointSettle', {
    id: row.id, state: 'done', verdict: parsed.verdict, confidence: parsed.confidence,
    findingsCount: parsed.findings.length, diffStatsJson: row.diffStatsJson, invalidReason: null, settledAt,
  });
  // Notify: the existing terminal wake (lib/session-create/worker-terminal-backstop.js) already
  // tells the parent lane lead its worker finished, and `memda_worker_wait` on the parent wakes on that
  // terminal — so no new channel is built. An injected `notifyLead` (production wiring) rides the same
  // path when present; absent, the settle is complete.
  if (typeof d.notifyLead === 'function') {
    try {
      await d.notifyLead(row.ticketId, { review_id: row.id, verdict: parsed.verdict, confidence: parsed.confidence, findings_count: parsed.findings.length });
    } catch (error) {
      // REPORT: a failed notification never un-settles a review whose row and receipt are already written.
      console.warn(`[checkpoint] settle notify failed for ${row.id}: ${error && error.message}`);
    }
  }
  return { ok: true, state: 'done', verdict: parsed.verdict, confidence: parsed.confidence, findings_count: parsed.findings.length };
}

/** A door refusal -> its HTTP status. 401 is the bearer gate (route, above); 403 the wrong caller. */
function checkpointRefusalStatus(code) {
  switch (code) {
    case 'not_trial_b_lane': return 403;
    // The final-review door's caller/state refusals. `not_final_review_lane`
    // is the SAME "wrong caller" 403 as `not_trial_b_lane`; the worktree-state refusals are 409 (a
    // conflict with current state, the door's own default).
    case 'not_final_review_lane': return 403;
    case 'reviewer_unresolved': return 503;
    case 'final_review_brief_invalid': return 422;
    case 'final_review_launch_refused': return 409;
    case 'final_review_launch_failed': return 502;
    case 'invalid_request': case 'plan_md_required': return 400;
    case 'diff_too_large': return 413;
    case 'store_unavailable': return 503;
    // The launch path's refusals (launchRefusal, above). `checkpoint_brief_invalid` is CTM's own brief
    // refusing its own render (a bug or an unreadable side file) -> 422 Unprocessable Entity.
    // `checkpoint_launch_refused` is a typed launch-side refusal; the DelegateError's own `.status` is
    // not carried here, so it takes the door's default 409 (a conflict with current state, not a fault).
    // `checkpoint_launch_failed` is an uncoded, unexpected launch failure -> 502 Bad Gateway.
    case 'checkpoint_brief_invalid': return 422;
    case 'checkpoint_launch_refused': return 409;
    case 'checkpoint_launch_failed': return 502;
    default: return 409; // trial_disabled | basis_ruling_revoked | review_in_flight | unstaged_changes | nothing_staged | worktree_unknown
  }
}

module.exports = {
  requestCheckpoint, settleCheckpoint, parseCheckpointVerdict, checkpointRefusalStatus,
  checkpointReviewOf, readReportText, isStale,
  // The side-file writers, the git runner and the atomic receipt write, reused by
  // lib/lane-review/final-review.js so the trial receipt bytes and the git runner have ONE home.
  ensureExcludeLine, writeSideFile, writeReceiptFile, defaultGit, gitEnv,
  DIFF_MAX_BYTES, PLAN_MD_MAX, NOTE_MAX, KINDS, REVIEW_STALE_MS, INVALID_REASONS,
  BRIEF_DIR, RECEIPT_DIR, RECEIPT_VERSION, RECEIPT_KIND,
};
