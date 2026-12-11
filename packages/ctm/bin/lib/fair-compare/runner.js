'use strict';

// (task flow, cost
// cap and arm purity): the per-task runner. It walks
// the seeded arm permutation, gives every arm its OWN replay clone and its OWN program lane
// on a throwaway dev CTM, records cost and arm purity, and — for DD — keeps observing the SAME lane
// through its final-review rounds (the deepseek lead continued under the live final-review policy,
// with an Opus reviewer and a takeover).
//
// WHY LANES: a routed (deepseek) lead cannot be launched by the public WS `create` — CTM mints
// its proxy token only inside a program-lane launch (lib/program/lane-launch.js). So each arm is a real
// lane on a dev CTM, and this process is that dev program's EM.
//
// EVERYTHING that touches git, a process, the clock or a DB is an injected dep: the runner has no
// network, no CTM and no model of its own. `deps = {driver, readCost, replay, git, clock, sleep, log,
// spentSoFar, depsSourceRoot}` — see interfaces.md.
//
// No model id, session id, machine name or home path is ever a literal here (interfaces.md rule).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace.js');
// every provider
// transcript byte is read through the ONE sanctioned opener, lib/transcript-source.js
// (`readTranscriptBuffer`), never a raw fs open (tools/transcript-open-lint.js).
const { readTranscriptBuffer } = require('../../../lib/transcript-source.js');

const {
  ARMS, RUN_ORDER_ARMS, TL_STAFFING_SAID, DL_SEGMENTS, resolveArmModels, permuteArms, checkArmPurity,
  normalizeArms, laneArmsFor, laneArmOf,
} = require('./arms');
const { resolveStaffingRoute } = require('./staffing-route');
// fair-compare (test-only): the forced T4 seed (`--force-t4`). The runner's ONLY edit for it is the call
// site (the tiny `seedForcedT4` gate below, plus the one call to it in the DL lane) — the db open/insert
// lives in force-t4.js, never in the runner.
// The DL lane seeds ONCE, IMMEDIATELY after `createLane` returns (the ticket id exists) and BEFORE the
// runner waits for the first draft — the earliest instant guaranteed earlier than every real review row of
// the lane. Seeding later (after `ready`/H1) RACES the lead's own review request: H1 detection can land
// after the lead has already opened a `requested` row, and the seed would then refuse
// (`force_t4_real_review_exists`), wasting the run. Only a run that requested DL seeds; DD-only never does.
// No review head exists at lane creation, so the seed is stamped at the lane's BASE commit (`task.base`) —
// never a review head, or would reuse it and no reviewer would launch; the first real round is
// therefore 2. Off by default; when off nothing is seeded and the record carries no `forceT4` field. A seed
// that finds a review already requested/settled is RECORDED (`{seeded:false, reason}`) rather than thrown.
const { runForceT4Seed } = require('./force-t4');

/** Runner defaults (hard caps: $15/run, 8 h/run; scripted EM). */
const DEFAULTS = Object.freeze({
  concurrency: 3,
  runUsd: 15,
  runWallMs: 28800000, // 8 h
  totalUsd: 0,
  pollMs: 30000,
  idleNudgeMs: 1200000, // 20 min
  maxObservedRounds: 6, // the DL observation stops after this many review rounds
  effort: null,
});

/** the fixed responder's exact words — every arm's lead gets the same text. */
const NUDGE_TEXT = 'Proceed with your stated default; when done, report ready.';
/** LEGACY SECONDARY MEASURE ONLY. The old "would have taken over" line
 * was a HYPOTHETICAL spend threshold ($2.54). The live policy no longer takes a lane over on spend:
 * the `progress-takeover` lane replaces T6 with a no-progress takeover, and the real cap lives in its
 * owner module (`lib/lane-review/constants.js#FINAL_REVIEW_SPEND_CAP_USD`). A record's takeover fields
 * (`tookOver`, `takeoverAt`, `takeoverTrigger`) therefore come from the lane's OWN observed events —
 * a final review's `escalated_trigger`, or the dev policy's escalated `model_choice` — never from this
 * figure. Kept only so a reader of the v27 line has the historical constant; the report columns never
 * read it.
 */
const TAKEOVER_USD = 2.54;
/** The EM stops nudging a silent lead after this many interventions (no_head). */
const MAX_NUDGES = 3;
/** done_criteria is capped at 8 lines of ≤ 200 chars (lane-create's own rule). */
const DONE_MAX_LINES = 8;
const DONE_MAX_CHARS = 200;

/** RunRecord statuses (interfaces.md). */
const FINAL_STATUSES = Object.freeze(['ready', 'cap_hit', 'no_head', 'invalid']);

/** a lane whose board stage has been
 * `blocked/dialog` CONTINUOUSLY for this long is an infra defect, not a stall. The bound sits above
 * every policy answer (≤ 60 s), so an answerable dialog always gets its chance first; an unattended
 * run that reaches it ends the lane and records `invalid/dialog_blocked` instead of nudging into it.
 */
const DIALOG_DEFECT_MS = 10 * 60e3;
/** (A): the program-end outcome name the door accepts (`lib/program/program-ops.js`
 * `PROGRAM_END_OUTCOMES = ['completed','dropped']`). A task's program is finished once every lane was
 * ended, so `completed` is the only truthful name; it also clears the EM's membership row, which
 * is what lets the NEXT task's `program_start` succeed.
 */
const PROGRAM_END_OUTCOME = 'completed';

/** (B): the LANE-end outcome the door accepts (`lib/program/program-ops.js`
 * `LANE_END_OUTCOMES = ['completed','dropped','stopped','adopted_closed']`, refused `invalid_request`
 * for anything else — an EMPTY string included, because `acceptedOutcomes()` never contains '').
 * The door validates the outcome BEFORE its first write, so a lane ended without one keeps
 * `ended_json` NULL. Two consequences, both observed in a replay run:
 *   * `program_end` then refuses `lanes_open` (`program-ops.js#endProgram`), the EM stays a program
 *     MEMBER, and the NEXT task's `program_start` is refused 409 `already_member`;
 *   * the lane is never released, so the arm's own teardown is silent.
 * A replayed lane never LANDS anything, and the gate (`CTM_PROGRAM_LANE_END_GATE`, default ON)
 * refuses `completed` for a lane with no checkable evidence — so the truthful name is `completed`
 * PLUS the gate's own `accept_unverified_reason` (the harness's grader is the evidence), and `stopped`
 * for a lane that never reported ready.
 */
const LANE_END_COMPLETED = 'completed';
const LANE_END_STOPPED = 'stopped';
/** The `accept_unverified_reason` a replayed lane ends `completed` with. It is the harness's own
 * honest answer to the gate's question ("what makes this lane's work checkable?"): the frozen hidden
 * grader, not a landing job — the replay's whole point is that the lane never lands.
 */
const ACCEPT_UNVERIFIED_REASON = 'fair-compare replay lane: the frozen hidden grader is the evidence; a replay lane never lands.';

/* ------------------------------------------------------------------ *
 * small filesystem helpers (atomic record writes)
 * ------------------------------------------------------------------ */

function readJsonIfSome(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null; // expected: missing or half-written file -- caller treats null as "no record yet"
  }
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The temp-file + rename through the platform seam (packages/shared/platform/fs-replace.js), so a reader
  // never sees a half-written record and the replace carries the win32 retry policy.
  writeFileAtomicSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/* ------------------------------------------------------------------ *
 * retain each arm's provider transcripts (lead / workers / reviewers)
 * ------------------------------------------------------------------ */

// The harness keeps only `record.json`, the git heads and the `core.db`/`usage.db` ledgers per arm;
// the arm's provider transcripts survive only because the provider happens to leave them under its own
// projects dir. These helpers copy them into
// `<runRoot>/arms/<taskId>/<arm>/transcripts/` BEFORE the arm's dev instance is torn down, naming each
// file `<role>-<n>.jsonl` (role in lead|worker|reviewer); the session id lives ONLY in
// `transcripts/index.json` (local run output, never committed). A missing transcript never fails the
// arm — the index records `{sessionId, role, missing: reason}` and the copy continues (never stall); a
// copy failure is recorded, never swallowed silently. Every read goes through lib/transcript-source.js.

/** The roles whose transcripts are retained; any other reported role files under {@link TRANSCRIPT_ROLE_FALLBACK}. */
const TRANSCRIPT_ROLES = Object.freeze(['lead', 'worker', 'reviewer']);
const TRANSCRIPT_ROLE_FALLBACK = 'session';

/** `<runRoot>/arms/<taskId>/<arm>/transcripts/` — the directory one arm's retained transcripts live in. */
function transcriptsDirOf(runRoot, taskId, arm) {
  return path.join(runRoot, 'arms', String(taskId), String(arm), 'transcripts');
}

/** A stable role token (never a path fragment): a known role survives, anything else is the fallback. */
function transcriptRoleName(role) {
  const value = String(role || '');
  return TRANSCRIPT_ROLES.includes(value) ? value : TRANSCRIPT_ROLE_FALLBACK;
}

/** A short, non-empty reason for an index entry (an errno code, else the message, else a fixed token). */
function transcriptReasonOf(error) {
  const code = error && (error.code || error.errno);
  if (code) return String(code);
  const message = error && error.message ? String(error.message) : String(error || '');
  return message ? message.slice(0, 200) : 'copy_failed';
}

/**
 * Copy one arm's transcripts (a driver's `listArmTranscripts()` output: `[{sessionId, role, path}]`)
 * into the arm's `transcripts/` dir, writing `index.json`. A falsy `path` (no transcript row) or a read
 * failure is recorded as `{sessionId, role, missing: reason}` and never throws.
 *
 * @returns {Promise<Array<{sessionId:(string|null), role:string, file?:string, missing?:string}>>}
 */
async function copyArmTranscripts({ runRoot, taskId, arm, entries = [] } = {}) {
  const dir = transcriptsDirOf(runRoot, taskId, arm);
  fs.mkdirSync(dir, { recursive: true });
  const counters = new Map();
  const index = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const role = transcriptRoleName(entry && entry.role);
    const sessionId = entry && entry.sessionId != null ? String(entry.sessionId) : null;
    if (entry && entry.missing) { index.push({ sessionId, role, missing: String(entry.missing) }); continue; }
    const source = entry && entry.path ? String(entry.path) : '';
    if (!source) { index.push({ sessionId, role, missing: 'no_transcript_path' }); continue; }
    const n = (counters.get(role) || 0) + 1;
    counters.set(role, n);
    const file = `${role}-${n}.jsonl`;
    try {
      const buffer = await readTranscriptBuffer(source);
      writeFileAtomicSync(path.join(dir, file), buffer);
      index.push({ sessionId, role, file });
    } catch (error) {
      // A read/write failure is RECORDED (never swallowed): the arm keeps going and index.json names it.
      index.push({ sessionId, role, missing: transcriptReasonOf(error) });
    }
  }
  writeFileAtomicSync(path.join(dir, 'index.json'), `${JSON.stringify({ arm: String(arm), entries: index }, null, 2)}\n`);
  return index;
}

/**
 * Retain one arm's provider transcripts under the arm's own `transcripts/` dir, BEFORE the lane is
 * ended and the dev instance torn down. NEVER throws and never stalls the arm: a listing failure is
 * itself recorded in `transcripts/index.json` (a driver without `listArmTranscripts` — a minimal test
 * double — is a no-op, there was nothing to retain) and a directory/index write failure is caught but
 * REPORTED on stderr rather than silently dropped.
 *
 * @param {object} deps the run deps (`deps.driver`, `deps.programId`)
 * @returns {Promise<void>}
 */
async function retainArmTranscripts(deps, { runRoot, taskId, arm, lane } = {}) {
  if (!lane || !lane.ticketId) return;
  let entries = [];
  try {
    const driver = deps && deps.driver;
    if (driver && typeof driver.listArmTranscripts === 'function') {
      entries = await driver.listArmTranscripts({
        ticketId: lane.ticketId, leadSessionId: lane.leadSessionId || '', programId: deps.programId,
      });
    }
  } catch (error) {
    // A listing failure is RECORDED (index.json names it), never swallowed and never a stall.
    entries = [{ sessionId: null, role: TRANSCRIPT_ROLE_FALLBACK, missing: `listing:${transcriptReasonOf(error)}` }];
  }
  try {
    await copyArmTranscripts({ runRoot, taskId, arm, entries });
  } catch (error) {
    // Non-fatal (never stall the arm), but never silent either: the run log names the arm and the code.
    process.stderr.write(`[fair-compare] retaining transcripts for arm ${String(arm)} failed: ${transcriptReasonOf(error)}\n`);
  }
}

function readBriefText(hiddenRoot, taskId, provided) {
  if (typeof provided === 'string' && provided.length) return provided;
  return fs.readFileSync(path.join(hiddenRoot, 'tasks', taskId, 'brief.md'), 'utf8');
}

/** the driver's transient-read retry counter (`dev-driver.js#retryCount`). A driver without
 * one (the scripted fake driver) reports 0, so a record's `emRetries` is always a number.
 */
function readRetriesOf(driver) {
  const value = driver && typeof driver.retryCount === 'function' ? Number(driver.retryCount()) : 0;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Clamp a task's done criteria to lane-create's own rule (≤ 8 lines, each ≤ 200 chars), truncating
 * deterministically and reporting whether anything was cut.
 *
 * @returns {{criteria:string[], truncated:boolean}}
 */
function clampDoneCriteria(criteria) {
  const list = (Array.isArray(criteria) ? criteria : []).map((c) => String(c));
  const truncated = list.length > DONE_MAX_LINES || list.some((c) => c.length > DONE_MAX_CHARS);
  return {
    criteria: list.slice(0, DONE_MAX_LINES).map((c) => c.slice(0, DONE_MAX_CHARS)),
    truncated,
  };
}

/**
 * The program-door lane slug for one (runId, taskId, arm): `fc-` + the first 10 hex of
 * sha256(`${runId}:${taskId}:${arm}`). This is a NEUTRAL id by construction — the hash names neither
 * the arm nor the task, so a lane lead can never learn which arm it is running — and it always matches
 * the door's own rule `^[a-z][a-z0-9-]{1,23}$` (lib/program/lane-create.js SLUG_RE): a fixed `fc-`
 * prefix (3 chars) plus 10 lowercase hex chars, 13 in all. It is deterministic for a given
 * run/task/arm, so a re-run of the same lane is recognisable, and distinct across the arms of one task
 * because the arm is part of the hash input. The slug-to-(task,arm) join lives in the RunRecord's own
 * `laneSlug` field (written by `finalize` below), so a report never has to parse the slug back.
 */
function laneSlugFor(runId, taskId, arm) {
  const digest = crypto.createHash('sha256').update(`${runId}:${taskId}:${arm}`).digest('hex');
  return `fc-${digest.slice(0, 10)}`;
}

/** The arm's per-arm lane parameters. */
function laneParamsFor(arm) {
  if (arm === 'OO') return { modelTier: 'default', reviewPolicy: 'none', workerRole: 'strong' };
  if (arm === 'OL') return { modelTier: 'default', reviewPolicy: 'none', workerRole: 'economy' };
  return { modelTier: 'economy', reviewPolicy: 'final', workerRole: 'economy' }; // DD and DL
}

/* ------------------------------------------------------------------ *
 * (B): the lane's declared `work_type` (CTM review level by work type)
 * ------------------------------------------------------------------ */

// Lane creation declares `work_type` and sets the review level: every
// ECONOMY-LED lane (an explicit `model_tier:'economy'`, or an lead that IS the stored delegate
// model) must declare `work_type`, and the declared value maps to a review LEVEL
// (lib/lane-review/review-level.js#BASE_LEVEL, then the raises) whose policy is the lane's FLOOR
// (lib/program/lane-create-args.js#resolveReviewPolicy). Without the field the door refuses the create
// 400 `invalid_request` — a replay run's h3 lanes can die there, after docs-index had already
// run every arm.
//
// The value is a property of the TASK, not of the arm, so every arm of one task declares the SAME one
// (`conditions.workType` on every record, DL's included). The two frozen tasks are both behaviour-
// changing TOOLING by the rule's own forced list (S10: a `scope_paths` entry hitting
// `bin/*-lint.js`, `bin/**/generate-*.js` or `tools/docs-index.js` forces `tooling` regardless of what
// was declared), and every arm's declared workType agrees. `tooling` is L2, whose policy is `final2` —
// TWO blind final reviews per head — which is NOT what the compared DL/DD arms run today (DD is the
// first draft, DL adds ONE strong final review, ≤3 rounds). The runner therefore keeps each arm's own
// `review_policy` EXACTLY as it is and states, in the door's own words, why this lane skips the review
// the level would give it (`ARM_REVIEW_OVERRIDE_REASON`) — on EVERY lane, because makes an
// OO/OL lead the delegate default once the launch window has written its rung (see `reviewArgsFor`).
const TASK_WORK_TYPE = Object.freeze({
  // The explicit, frozen per-task value (B.3). A task with no entry is DERIVED from its own
  // `srcFiles` by the rule's forced-tooling list, so a new task can never send nothing.
  'docs-index-determinism': 'tooling',
  'h3-port-regex': 'tooling',
});

// The repo root's script directory, read from this tree's own layout and never spelled: the oss export
// renames root `bin/` to `tools/`, so a literal `^bin/` glob classified no tooling path there.
const ROOT_BIN = require('@memda/shared/repo-root').binDirName(__dirname);
const ROOT_BIN_RE = ROOT_BIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** S10's forced-tooling globs, as matchers on a repo-relative path (the rule's own list). */
const TOOLING_SRC_GLOBS = Object.freeze([
  new RegExp(`^${ROOT_BIN_RE}/[^/]*-lint\\.js$`),
  new RegExp(`^${ROOT_BIN_RE}/(?:[^/]+/)*generate-[^/]+\\.js$`),
  new RegExp(`^${ROOT_BIN_RE}/docs-index\\.js$`),
]);

/** The default the derivation falls back to: a coding change with one final review (L1). */
const DEFAULT_WORK_TYPE = 'bugfix';

/**
 * The `work_type` every lane of `task` declares, and where the value came from (recorded beside it in
 * the RunRecord's `conditions`, so a report never has to re-derive it).
 * @param {{taskId?:string, srcFiles?:string[]}} task
 * @returns {{workType:string, workTypeSource:'table'|'src_files'|'default'}}
 */
function taskWorkType(task) {
  const id = task && task.taskId ? String(task.taskId) : '';
  if (Object.hasOwn(TASK_WORK_TYPE, id)) return { workType: TASK_WORK_TYPE[id], workTypeSource: 'table' };
  const src = (task && Array.isArray(task.srcFiles) ? task.srcFiles : []).map((p) => String(p).replace(/\\/g, '/'));
  if (src.some((p) => TOOLING_SRC_GLOBS.some((re) => re.test(p)))) {
    return { workType: 'tooling', workTypeSource: 'src_files' };
  }
  return { workType: DEFAULT_WORK_TYPE, workTypeSource: 'default' };
}

/** The repo-relative paths a lane owns — the task's own `srcFiles` (the rule wants them for a writing type). */
function taskScopePaths(task) {
  return (task && Array.isArray(task.srcFiles) ? task.srcFiles : []).map((p) => String(p)).filter((p) => p.trim());
}

/** `override_reason`: the EM's own answer to "why does this lane skip the review the level would
 * give it?". The arm's review IS its definition, and this run compares arms on identical tasks, so
 * the reason is stated once here rather than left implicit in a lower `review_policy`.
 */
const ARM_REVIEW_OVERRIDE_REASON = 'fair-compare arm lane: the arm\'s own review policy is the '
  + 'fixed condition being compared (DD is the first draft, DL adds exactly one strong final review, '
  + '≤3 rounds); the work_type\'s L2/final2 pair of blind reviews is NOT what this arm runs.';

/** The `review_policy` + `override_reason` one arm's lane create sends: the arm's own policy unchanged,
 * with the reason supplied on EVERY lane.
 * The reason used to ride only the arms that REQUEST the economy tier, on the assumption
 * that only such a lane can be floored. That assumption is wrong under
 * (`lib/program/lane-review-level.js:140-149`): a lane counts as economy-led when its lead model IS the
 * stored delegate default (`onDelegateModel`) as well as when its tier is `economy`. (A)'s
 * launch window writes the arm's own worker rung immediately before the OO create — the STRONG model — so
 * the OO lead IS the delegate default at that instant, its `tooling` work type floors it at L2/`final2`,
 * and its own policy (`none`) sits below the floor. Without the reason the door refuses the create 400
 * ("review_policy 'none' is below this lane's 'final2'"). Sending it unconditionally is safe: the policy
 * check reads the reason ONLY in that below-the-floor branch (`lib/program/lane-create-args.js:238-244`),
 * so a lane at or above its floor is unchanged.
 * One thing the door DOES read outside that branch (reported, not hidden): an explicit `default`-tier
 * request carrying a reason records `model_choice.source:'em_override'` (`lib/program/lane-model.js:493-499`).
 * The model and route are unchanged (`{...fallback, reason, source}`), and the only consumer of that source
 * is the report-boundary reconciliation (`lib/program/escalation.js:870-873`, `:960-1020`), which leaves a
 * lead already running its recorded model+route alone (`sameRunningChoice`, `:882-888`).
 * @param {string} arm
 * @returns {{reviewPolicy:string, overrideReason:string}}
 */
function reviewArgsFor(arm) {
  return { reviewPolicy: laneParamsFor(arm).reviewPolicy, overrideReason: ARM_REVIEW_OVERRIDE_REASON };
}

/* ------------------------------------------------------------------ *
 * the lane waits (polling + scripted EM + caps)
 * ------------------------------------------------------------------ */

/** The tip of the lane branch in its clone (`git -C <clone> rev-parse <branch>`). */
async function laneHead(deps, clone, branch) {
  const ref = branch || 'HEAD';
  try {
    return String(await deps.git(['rev-parse', ref], { cwd: clone })).trim();
  } catch {
    return null; // expected: an empty branch (no commit yet) reads as no head
  }
}

/* ------------------------------------------------------------------ *
 * the vendor-dialog block tracker
 * ------------------------------------------------------------------ */

/** The snapshot's board stage, when it carries one (`dev-driver.js#snapshotFromBoard` projects it). */
function stageOf(snap) {
  return snap && snap.stage && typeof snap.stage === 'object' ? snap.stage : null;
}

/** True when the stage says the lane is parked on a vendor dialog (`lib/program/stage.js`). */
function isDialogBlocked(stage) {
  return Boolean(stage) && stage.stage === 'blocked' && stage.block_code === 'dialog';
}

/** The vendor dialog's KIND (`stage.dialog.dialog_kind`, `screen_kind`, or the same names flat),
 * or the literal `'dialog'` when the stage names none. Every shape the board can carry is accepted, so a
 * stage from an older writer still types the defect instead of throwing.
 */
function dialogKindOf(stage) {
  if (!stage) return 'dialog';
  const dialog = stage.dialog && typeof stage.dialog === 'object' ? stage.dialog : null;
  const kind = (dialog && (dialog.dialog_kind || dialog.screen_kind)) || stage.dialog_kind || stage.screen_kind;
  return typeof kind === 'string' && kind ? kind : 'dialog';
}

/** The dialog's id (`dialog_id` on the stage or on the dialog object), or '' when the stage names none. */
function dialogIdOf(stage) {
  if (!stage) return '';
  const dialog = stage.dialog && typeof stage.dialog === 'object' ? stage.dialog : null;
  const id = (dialog && dialog.dialog_id) || stage.dialog_id;
  return id === null || id === undefined ? '' : String(id);
}

/** The dialog's excerpt: the stage's own `dialog` string, or the dialog object's `excerpt`. */
function dialogExcerptOf(stage) {
  if (!stage) return '';
  if (typeof stage.dialog === 'string') return stage.dialog;
  const dialog = stage.dialog && typeof stage.dialog === 'object' ? stage.dialog : null;
  const excerpt = (dialog && dialog.excerpt) || stage.excerpt;
  return excerpt === null || excerpt === undefined ? '' : String(excerpt);
}

/** track a CONTINUOUS `blocked/dialog` stage across polls.
 * @param {null|{since:number, dialogId:string, kind:string, excerpt:string}} prev the previous reading
 * @param {object} snap the lane snapshot
 * @param {number} now the clock
 * @returns {null|{since:number, dialogId:string, kind:string, excerpt:string}} null when the snapshot is
 *   not blocked on a dialog; otherwise the SAME `since` while the same dialog (same `dialog_id`) is
 *   still up, and a FRESH `since` when the block cleared and came back or the dialog_id changed.
 */
function trackDialogBlock(prev, snap, now) {
  const stage = stageOf(snap);
  if (!isDialogBlocked(stage)) return null;
  const dialogId = dialogIdOf(stage);
  if (prev && prev.dialogId === dialogId) return prev;
  return { since: now, dialogId, kind: dialogKindOf(stage), excerpt: dialogExcerptOf(stage) };
}

/** the typed exit a lane parked past `DIALOG_DEFECT_MS` returns. The wait never ends the lane itself:
 * runTask's one `closeLane` path ends it `stopped` with reason `dialog_blocked`, and records a refusal.
 */
function dialogDefectResult(block, emNudges, wallMs) {
  return {
    status: 'invalid',
    reason: 'dialog_blocked',
    setupDefects: [`dialog_blocked:${block.kind}`],
    dialog: { id: block.dialogId || null, kind: block.kind, excerpt: block.excerpt || '' },
    emNudges,
    wallMs,
  };
}


/** Poll the lane snapshot until a `ready` report appears, nudging a silent lane at most MAX_NUDGES times
 * and stopping at the per-run dollar or wall-clock cap.
 * @returns {Promise<{status:'ready'|'cap_hit'|'no_head', head?:string, at?:number, reason?:string,
 *   emNudges:number, wallMs:number, snapshot?:object}>}
 */
async function waitForLaneReady(ctx, { programId, ticketId, leadSessionId, clone, branch, startedAt }) {
  const { caps, deps } = ctx;
  const driver = deps.driver;
  let emNudges = 0;
  let lastNudgeAt = deps.clock();
  // the continuous blocked/dialog reading, carried across polls (null while the lane is not on one).
  let dialogBlock = null;
  for (;;) {
    const snap = await driver.laneSnapshot({ programId, ticketId });
    if (!snap) return { status: 'no_head', reason: 'lane_unknown', emNudges, wallMs: deps.clock() - startedAt };
    const reports = Array.isArray(snap.reports) ? snap.reports : [];
    const ready = [...reports].reverse().find((r) => String(r.state) === 'ready');
    if (ready) {
      const head = await laneHead(deps, clone, branch);
      // Use the report's OWN instant, never a later clock() that a review round may have passed.
      const at = Number(ready.at) || deps.clock();
      return { status: 'ready', head, at, emNudges, wallMs: at - startedAt, snapshot: snap };
    }
    if (snap.ended) return { status: 'no_head', reason: 'lane_ended', emNudges, wallMs: deps.clock() - startedAt, snapshot: snap };
    // a lane parked on a vendor dialog is an INFRA defect, never a stall — send no nudge and count
    // none while it is up, and return a typed verdict (runTask ends the lane) once the SAME dialog has been up for
    // DIALOG_DEFECT_MS. Checked BEFORE the caps so the specific verdict wins over a generic cap_hit.
    dialogBlock = trackDialogBlock(dialogBlock, snap, deps.clock());
    if (dialogBlock && deps.clock() - dialogBlock.since >= DIALOG_DEFECT_MS) {
      return dialogDefectResult(dialogBlock, emNudges, deps.clock() - startedAt);
    }
    // Wall-clock cap (polled while the run is live).
    if (deps.clock() - startedAt >= caps.runWallMs) {
      return { status: 'cap_hit', reason: 'wall_cap', emNudges, wallMs: deps.clock() - startedAt, snapshot: snap };
    }
    // Per-run dollar cap (polled on the lane lead session).
    const live = await deps.readCost({ rootCtmSessionIds: [leadSessionId], since: startedAt, until: deps.clock() });
    if (live && typeof live.usd === 'number' && live.usd >= caps.runUsd) {
      return { status: 'cap_hit', reason: 'run_cap', emNudges, wallMs: deps.clock() - startedAt, snapshot: snap };
    }
    // idle nudge: ONE message per idle window, at most MAX_NUDGES. NONE while a vendor dialog
    // is up — a nudge into a dialog is held `target_busy` by CTM and only burns the wall clock.
    if (!dialogBlock && deps.clock() - lastNudgeAt >= caps.idleNudgeMs) {
      if (emNudges >= MAX_NUDGES) {
        return { status: 'no_head', reason: 'nudge_exhausted', emNudges, wallMs: deps.clock() - startedAt, snapshot: snap };
      }
      await driver.messageLane({ ticketId, text: NUDGE_TEXT });
      emNudges += 1;
      lastNudgeAt = deps.clock();
    }
    await deps.sleep(caps.pollMs);
  }
}

/** True when a final-review row is a settled approval for `head`. */
function isApprovedFor(review, head) {
  return review && String(review.state) === 'done' && String(review.verdict) === 'approve'
    && (!head || String(review.head) === String(head));
}

/** A non-blank string, or null — used to name a takeover trigger only when the policy wrote one. */
function nonEmptyTrigger(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Observe a `review_policy:'final'` lane (DD continued = DL) until its newest final review for the
 * current head approves, or a cap / `maxObservedRounds` stops it. The runner is a pure OBSERVER here:
 * CTM's own final-review policy opens each round and hands request_changes back to the lead.
 *
 * @returns {Promise<{status:string, reason:string|null, reviews:object[], reports:object[], modelChoice:object|null,
 *   takeoverAt:number|null, takeoverTrigger:string|null, finalHead:string|null, emNudges:number, wallMs:number}>}
 */
async function observeLane(ctx, { programId, ticketId, leadSessionId, clone, branch, startedAt, emNudgesStart = 0 }) {
  const { caps, deps } = ctx;
  const driver = deps.driver;
  let emNudges = emNudgesStart;
  let lastNudgeAt = deps.clock();
  let status = 'ready';
  let reason = null;
  let reviews = [];
  let reports = [];
  let modelChoice = null;
  let takeoverAt = null;
  let takeoverTrigger = null;
  let finalHead = null;
  // Every distinct lead session the lane has reported (a takeover RELAUNCHES the lead under a new CTM
  // session id), every reviewer worker id a named, and the reviewer ids that were
  // already known when the takeover was observed (the post_review segment claims only those).
  const leadIds = new Set(leadSessionId ? [String(leadSessionId)] : []);
  const reviewerIds = new Set();
  let reviewersBeforeTakeover = null;
  let takeoverSettledCount = null;
  // the continuous blocked/dialog reading, carried across polls (see waitForLaneReady).
  let dialogBlock = null;
  for (;;) {
    const snap = await driver.laneSnapshot({ programId, ticketId });
    if (!snap) { status = 'no_head'; reason = 'lane_unknown'; break; }
    reviews = Array.isArray(snap.finalReviews) ? snap.finalReviews : [];
    reports = Array.isArray(snap.reports) ? snap.reports : [];
    modelChoice = snap.modelChoice || modelChoice;
    if (snap.leadSessionId) leadIds.add(String(snap.leadSessionId));
    for (const review of reviews) if (review && review.workerCtmSessionId) reviewerIds.add(String(review.workerCtmSessionId));
    const newest = reviews.length ? reviews[reviews.length - 1] : null;
    const head = await laneHead(deps, clone, branch);
    if (head) finalHead = head;
    if (newest && newest.escalatedTrigger && !takeoverTrigger) {
      takeoverTrigger = String(newest.escalatedTrigger);
      takeoverAt = deps.clock();
      reviewersBeforeTakeover = [...reviewerIds];
      takeoverSettledCount = reviews.filter((r) => String(r.state) === 'done').length;
    }
    if (modelChoice && String(modelChoice.source || '') === 'escalation' && takeoverAt === null) {
      takeoverAt = deps.clock();
      // name the trigger the DEV POLICY itself recorded. `lib/program/escalation.js`
      // writes the verdict (T1..T6) into `model_choice.reason`; the takeover is that switch
      // observed, so the record names it rather than leaving the trigger blank.
      takeoverTrigger = nonEmptyTrigger(modelChoice.reason) || 'escalation';
      reviewersBeforeTakeover = [...reviewerIds];
      takeoverSettledCount = reviews.filter((r) => String(r.state) === 'done').length;
    }
    if (newest && isApprovedFor(newest, head)) { status = 'ready'; reason = null; break; }
    // Stop after `maxObservedRounds` SETTLED rounds (a merely-requested round is not yet observed).
    if (reviews.length >= caps.maxObservedRounds && (!newest || newest.state === 'done')) {
      status = 'cap_hit'; reason = 'max_observed_rounds'; break;
    }
    // same typed exit as waitForLaneReady — a lane parked on a vendor dialog is an infra defect,
    // not a stall. No nudge while it is up; return the typed verdict once it has been up for DIALOG_DEFECT_MS.
    dialogBlock = trackDialogBlock(dialogBlock, snap, deps.clock());
    if (dialogBlock && deps.clock() - dialogBlock.since >= DIALOG_DEFECT_MS) {
      return {
        ...dialogDefectResult(dialogBlock, emNudges, deps.clock() - startedAt),
        reviews, reports, modelChoice, takeoverAt, takeoverTrigger, finalHead,
        leadSessionIds: [...leadIds], reviewerSessionIds: [...reviewerIds],
        reviewersBeforeTakeover, takeoverSettledCount,
      };
    }
    if (deps.clock() - startedAt >= caps.runWallMs) { status = 'cap_hit'; reason = 'wall_cap'; break; }
    const live = await deps.readCost({
      rootCtmSessionIds: [...leadIds, ...reviewerIds], reviewerRootIds: [...reviewerIds],
      since: startedAt, until: deps.clock(),
    });
    if (live && typeof live.usd === 'number' && live.usd >= caps.runUsd) { status = 'cap_hit'; reason = 'run_cap'; break; }
    if (!dialogBlock && deps.clock() - lastNudgeAt >= caps.idleNudgeMs && emNudges < MAX_NUDGES) {
      await driver.messageLane({ ticketId, text: NUDGE_TEXT });
      emNudges += 1;
      lastNudgeAt = deps.clock();
    }
    await deps.sleep(caps.pollMs);
  }
  return {
    status, reason, reviews, reports, modelChoice, takeoverAt, takeoverTrigger, finalHead, emNudges,
    leadSessionIds: [...leadIds], reviewerSessionIds: [...reviewerIds],
    reviewersBeforeTakeover, takeoverSettledCount, wallMs: deps.clock() - startedAt,
  };
}

/* ------------------------------------------------------------------ *
 * runTask
 * ------------------------------------------------------------------ */

/** (B): a RUN-level failure that carries the door's OWN code (`/api/programs/...` refusal
 * codes: `invalid_request`, `lanes_open`, `already_member`, …). `cmd-run-em.js#run`'s catch reports
 * `error.code` verbatim into `em-done.json`, so a refused teardown is a NAMED stop — never swallowed
 * into a silent `nudge_exhausted`/membership leak that the next task trips over.
 */
function runnerError(code, detail) {
  const error = new Error(`${code}: ${String(detail)}`.slice(0, 400));
  error.code = code;
  error.detail = String(detail);
  return error;
}

/** (A): the LAUNCH WINDOW for ONE lane — write the arm's worker rung, CREATE the lane, then
 * write the session-scoped pick. CTM resolves a lead's subagent pick at LAUNCH from the delegate-pref
 * ladder (session rung → `default:<agent>` rung), and a pick whose CLASS changes later (routed → native,
 * say) only lands at the NEXT launch of that lead (lib/session-create/subagent-pick-table.js:5-8,
 * 500-511): the claude subagent model is a launch-time env var
 * (`lib/session-create/subagent-pick.js:826-838`). A session-scoped write therefore CANNOT change the
 * running lead's worker model, so the arm's own worker model must be on the DEFAULT rung BEFORE the lane
 * exists. The write + create are serialized across arms (`serializeLaunch`) because that rung is a single
 * dev-instance-wide row: two arms launching at once would each see the other's value.
 * Returns the created lane. A rung or pick that never reads back means the arm would run on SOMEONE
 * ELSE'S model — the exact defect this fix exists for — so the lane this window DID create is ended
 * first (an open lane makes the door refuse `endProgram` -> the next task 409 `already_member`) and a
 * `runnerError` carrying that `code` plus the ended `createdLane` is thrown for the caller to record.
 */
async function launchLaneWindow({
  serializeLaunch, driver, closeLane, arm, models, params, review, work, scopePaths, clone, briefText,
  done, programId, slug, onRung,
}) {
  let createdLane = null;
  try {
    return await serializeLaunch(async () => {
      const rung = await driver.setDefaultRung({ ...models.worker });
      if (rung && rung.visible === false) {
        throw runnerError('launch_rung_not_visible',
          `the ${arm} lane's worker rung was not readable back: ${JSON.stringify((rung && rung.effective) || null)}`);
      }
      onRung(models.worker.model);
      const created = await driver.createLane({
        // `arm` is the harness's own arm label (what the fake driver scripts on); the door ignores it.
        // The slug itself is neutral — see `laneSlugFor` — so the lead never sees the arm.
        programId, slug, arm, repoRoot: clone,
        modelTier: params.modelTier, reviewPolicy: review.reviewPolicy, overrideReason: review.overrideReason,
        workType: work.workType, scopePaths,
        scopeMd: briefText, sourceMd: 'Replayed task; see scope.', doneCriteria: done.criteria,
      });
      createdLane = created;
      // The session-scoped rung: from here on a LIVE re-target of the same class is what CTM applies.
      const pick = await driver.setDelegatePick({ ctmSessionId: created.leadSessionId, ...models.worker });
      if (pick && pick.visible === false) {
        throw runnerError('delegate_pick_not_visible',
          `the ${arm} lane's session pick was not readable back: ${JSON.stringify((pick && pick.effective) || null)}`);
      }
      return created;
    });
  } catch (err) {
    if (err && (err.code === 'launch_rung_not_visible' || err.code === 'delegate_pick_not_visible')) {
      // Ended exactly as every other path ends a lane (a refused end propagates through `closeLane`).
      if (createdLane) await closeLane(createdLane, LANE_END_STOPPED, err.code);
      err.createdLane = createdLane || null;
    }
    throw err;
  }
}

/**
 * fair-compare (test-only) `--force-t4`: the runner's seed call site, called ONCE per DL-requested lane,
 * IMMEDIATELY after `createLane` returns (the ticket id is known) and BEFORE the runner waits for the
 * lane's first draft. That instant is the only one guaranteed earlier than every real review row of the
 * lane, which is the precondition the seed enforces: a seed placed after `ready`/H1 RACES the lead's own
 * review request (the detection can land after that row exists) and would refuse
 * `force_t4_real_review_exists`, wasting the run. Only a run that requested the DL lane seeds; a DD-only
 * run never does. `reviewHead` is deliberately absent — the seed is the lane's BASE commit, and a review
 * needs a non-empty diff against the base, so no review head can ever equal it (see force-t4.js).
 */
function seedForcedT4({ deps, opts, wanted, clone, lane, task }) {
  if (!wanted.includes('DL') || !(opts.forceT4 || deps.forceT4)) return Promise.resolve(null);
  return runForceT4Seed({ deps, ticketId: lane.ticketId, clone, branch: lane.branch, base: task.base });
}

/** The per-arm replay clone: a FRESH checkout of the task's base commit in its own directory (an earlier
 * attempt's repo is cleared first), with the clone env prepared. The no-future gate is the
 * caller's — it must run before any lane exists, and its refusal is a record, not a throw.
 */
async function prepareArmClone({ deps, runRoot, task, arm }) {
  const clone = path.join(runRoot, 'arms', task.taskId, arm, 'repo');
  const mirror = path.join(runRoot, 'mirrors', `${task.base}.git`);
  fs.rmSync(clone, { recursive: true, force: true });
  await deps.replay.createReplayClone({ mirror, base: task.base, dest: clone, git: deps.git });
  if (deps.replay.prepareCloneEnv) {
    deps.replay.prepareCloneEnv({ clone, depsSourceRoot: deps.depsSourceRoot, git: deps.git });
  }
  return clone;
}

/** Run one task under every arm: one program per task, one lane per arm in its own replay clone,
 * scripted EM, cost + purity, and — for DD — the continued DL observation. Records are written to
 * `<runRoot>/arms/<taskId>/<arm>/record.json` as each is final; a re-run skips an arm whose record
 * already carries a final status unless `deps.rerunArms`/`opts.rerunArms` names it (`<taskId>:<arm>`
 * or `<arm>`).
 * `opts.arms` is the arm SUBSET to run: an array or comma list of `OO,OL,DD,DL`; absent means
 * all four (unchanged default). DL is DD continued, so it is served by the DD lane — see
 * `laneArmsFor`. The returned records are filtered to the requested subset, EXCEPT that requesting DL
 * also yields the DD row (DD IS the DL first draft), exactly as the unfiltered run does.
 * @param {{task:object, runRoot:string, hiddenRoot:string, runConfig:object, arms?:string[]|string,
 *   seed:number, caps?:object, deps:object, briefText?:string, rerunArms?:string[]}} opts
 * @returns {Promise<object[]>} the RunRecords, in run order (DD is followed by its nested DL)
 */
async function runTask(opts) {
  const { task, runRoot, hiddenRoot, runConfig } = opts;
  const deps = opts.deps;
  const caps = { ...DEFAULTS, ...(opts.caps || {}) };
  const runId = runConfig.runId;
  const recordDirOf = (arm) => path.join(runRoot, 'arms', task.taskId, arm, 'record.json');
  const briefText = readBriefText(hiddenRoot, task.taskId, opts.briefText);
  const rerun = new Set([].concat(opts.rerunArms || deps.rerunArms || []).map(String));
  const state = { spentThisCall: 0, teardownErrors: [] };
  const ctx = { caps, deps, runConfig, runId };

  /** (B): end ONE lane through the door, with the outcome name the door accepts and — for a
   * `completed` replay lane — the `accept_unverified_reason` its gate needs. A refusal is
   * RECORDED (never swallowed) and re-raised as a named run failure once every arm has finished, so
   * the run stops before the next task instead of leaving the EM a program member (`already_member`).
   * This is also the single point every arm passes on its way out, so the arm's provider
   * transcripts are retained here FIRST — before the lane is ended and the dev instance torn down.
   * `transcriptArms` names the arm dirs to fill (the DL continuation reuses its DD lane, so it passes
   * both); it is empty for a lane that never reached an arm (a failed launch), which retains nothing.
   */
  const closeLane = async (lane, outcome, reason, transcriptArms = []) => {
    for (const transcriptArm of transcriptArms) {
      await retainArmTranscripts(deps, { runRoot, taskId: task.taskId, arm: transcriptArm, lane });
    }
    try {
      await deps.driver.endLane({
        ticketId: lane.ticketId, reason, outcome,
        ...(outcome === LANE_END_COMPLETED ? { acceptUnverifiedReason: ACCEPT_UNVERIFIED_REASON } : {}),
      });
    } catch (error) {
      const code = String((error && (error.code || error.status)) || 'lane_end_failed');
      state.teardownErrors.push({ ticketId: lane.ticketId, arm: lane.arm || null, reason: String(reason || ''), code });
    }
  };

  // validate the requested subset (refuses an unknown/empty id before ANY lane or model), then
  // permute only the LANES that serve it (DL folds onto its DD lane). The output filter at the end
  // keeps exactly the requested arms — plus DD whenever DL was asked for (DD is the DL first draft).
  const wanted = normalizeArms(opts.arms);
  const order = permuteArms(task.taskId, opts.seed, laneArmsFor(wanted));
  const results = new Array(order.length);

  // the driver counts every transient-read retry it made. Each record claims the retries
  // consumed SINCE THE PREVIOUS RECORD, counted against this TASK's start — the arms run in an
  // interleaved pool, so a per-lane start would double-count another lane's reads; a task-scoped
  // claim makes the rows sum EXACTLY to the retries this task cost (the run JSON's total is the sum).
  const retriesBase = readRetriesOf(deps.driver);
  let retriesClaimed = 0;
  const claimRetries = () => {
    const total = Math.max(0, readRetriesOf(deps.driver) - retriesBase);
    const share = Math.max(0, total - retriesClaimed);
    retriesClaimed = total;
    return share;
  };

  // (2): an injected `spentSoFar` (cmd-run.js / cmd-run-em.js pass the disk-based,
  // lane-deduped run total) is used ALONE. Every lane that already finished wrote its record to disk
  // in `finalize()` BEFORE returning here, so that total already includes this call's money — adding
  // `state.spentThisCall` on top counts it a second time and trips the cap at half the real spend.
  // `spentThisCall` is the fallback only when nothing is injected (a bare fake driver).
  const capReached = () => {
    if (typeof deps.spentSoFar === 'function') return (Number(deps.spentSoFar()) || 0) >= caps.totalUsd;
    return state.spentThisCall >= caps.totalUsd;
  };

  const finalize = (arm, seq, fields) => {
    const record = {
      runId,
      taskId: task.taskId,
      arm,
      // The neutral lane slug this row's lane was created with (`laneSlugFor`), recorded so a report can
      // join a lane back to its (task, arm) WITHOUT parsing the slug. DL is served by the DD lane, so
      // `laneArmOf` maps the DL row onto the DD lane's slug.
      laneSlug: laneSlugFor(runId, task.taskId, laneArmOf(arm)),
      seq,
      leadSessionId: null,
      head: null,
      firstDraftHead: null,
      rounds: [],
      status: 'invalid',
      costUsd: null,
      // The exact (rootCtmSessionIds, since, until) the record's cost was read with, so a later
      // `recost` can re-read the SAME window once the asynchronous usage ledger has settled.
      costWindow: null,
      // the dev-ledger SNAPSHOT this record's own attempt was read against
      // (`<runRoot>/dev-ledgers/<attempt-ts>/`). A later `report --replay`/`recost` prefers it, so a
      // run with several attempts never reads one attempt's record through another attempt's ledgers.
      ledgersDir: deps.ledgersDir ? String(deps.ledgersDir) : null,
      wallMs: 0,
      emNudges: 0,
      // the transient-read retries this record's own polling cost (each record claims the
      // driver counter it consumed, so the run JSON's total is the sum with nothing double-counted).
      emRetries: 0,
      setupDefects: [],
      reason: null,
      conditions: {
        claudeVersionStart: null,
        claudeVersionEnd: null,
        effort: caps.effort,
        ctmSha: runConfig.ctmSha || null,
        leadModel: null,
        workerModel: null,
      },
      ...fields,
    };
    atomicWriteJson(recordDirOf(arm), record);
    return record;
  };

  // (A): one lane LAUNCH at a time. The launch window writes the dev instance's
  // `default:<agent>` delegate rung (one row, shared by every session) and then creates the lane, so an
  // interleaved second launch would overwrite the first one's rung before CTM resolved its pick. The
  // chain serializes the window only — the lanes run concurrently exactly as before.
  let launchChain = Promise.resolve();
  const serializeLaunch = (fn) => {
    const next = launchChain.then(fn, fn);
    launchChain = next.then(() => undefined, () => undefined);
    return next;
  };

  // One arm's whole run: clone, createLane, wait, cost, purity. Returns [record] (or [dd, dl]).
  const runArm = async (arm, seq) => {
    const recordPath = recordDirOf(arm);
    const existing = readJsonIfSome(recordPath);
    if (existing && FINAL_STATUSES.includes(existing.status)
      && !rerun.has(arm) && !rerun.has(`${task.taskId}:${arm}`)) {
      return [existing];
    }

    const models = resolveArmModels(arm, runConfig);
    const params = laneParamsFor(arm);
    const review = reviewArgsFor(arm);
    const work = taskWorkType(task);
    const scopePaths = taskScopePaths(task);
    const done = clampDoneCriteria(task.doneCriteria);
    const clone = await prepareArmClone({ deps, runRoot, task, arm });

    // no-future gate: refuse the run before the lane is created.
    try {
      await deps.replay.assertNoFuture({
        clone, base: task.base, forbidden: [task.landedMerge, task.laneTip], git: deps.git,
      });
    } catch (err) {
      return [finalize(arm, seq, {
        status: 'invalid',
        setupDefects: [`assertNoFuture:${(err && (err.code || err.message)) || 'future_object_reachable'}`],
        emRetries: claimRetries(),
      })];
    }

    const baseConditions = {
      claudeVersionStart: null,
      claudeVersionEnd: null,
      effort: caps.effort,
      ctmSha: runConfig.ctmSha || null,
      leadModel: models.lead.model,
      workerModel: models.worker.model,
      // (B): the ONE `work_type` this task declares, the paths it owns, and where the value
      // came from — the same three on every arm of the task, so a report can prove the condition held.
      workType: work.workType,
      workTypeSource: work.workTypeSource,
      scopePaths,
      // (A): the delegate DEFAULT rung the lead was launched under (the rung its subagent pick
      // resolves through when the session-scoped rung does not exist yet) — what the launch ACTUALLY saw.
      launchRungModel: null,
    };
    if (done.truncated) baseConditions.briefTruncated = true;

    // cost cap: checked before EVERY lane create, the first included.
    if (capReached()) {
      return [finalize(arm, seq, { status: 'cap_hit', reason: 'total_cap', conditions: baseConditions, emRetries: claimRetries() })];
    }

    baseConditions.claudeVersionStart = await deps.driver.claudeVersion();
    const startedAt = deps.clock();
    // (A): the launch window, serialized across arms (see `launchLaneWindow`). A pick that
    // never became visible is a RECORDED `invalid` setup defect, never a silent continue and never a
    // killed run — the other arms' evidence is still worth having.
    let lane;
    try {
      lane = await launchLaneWindow({
        serializeLaunch, driver: deps.driver, closeLane, arm, models, params, review, work, scopePaths, clone,
        briefText, done, programId: deps.programId, slug: laneSlugFor(runId, task.taskId, arm),
        onRung: (model) => { baseConditions.launchRungModel = model; },
      });
    } catch (err) {
      if (err.code !== 'launch_rung_not_visible' && err.code !== 'delegate_pick_not_visible') throw err;
      return [finalize(arm, seq, {
        status: 'invalid',
        reason: err.code,
        setupDefects: [`${err.code}:${err.detail || ''}`],
        leadSessionId: (err.createdLane && err.createdLane.leadSessionId) || null,
        conditions: baseConditions,
        emRetries: claimRetries(),
      })];
    }

    // fair-compare (test-only) `--force-t4`: seed ONCE here, before any review can exist (see `seedForcedT4`).
    const forceT4 = await seedForcedT4({ deps, opts, wanted, clone, lane, task });
    const ready = await waitForLaneReady(ctx, {
      programId: deps.programId, ticketId: lane.ticketId, leadSessionId: lane.leadSessionId,
      clone, branch: lane.branch, startedAt,
    });
    baseConditions.claudeVersionEnd = await deps.driver.claudeVersion();

    if (ready.status !== 'ready') {
      // (B): a lane that never reported ready is `stopped` — the truthful name, and one the
      // door accepts (an outcome-less end is refused `invalid_request` BEFORE the write, leaving the
      // lane open and the program un-endable: the `already_member` defect).
      await closeLane(lane, LANE_END_STOPPED, ready.reason || ready.status, [arm]);
      return [finalize(arm, seq, {
        status: ready.status, reason: ready.reason || null, leadSessionId: lane.leadSessionId,
        emNudges: ready.emNudges, emRetries: claimRetries(), wallMs: ready.wallMs, conditions: baseConditions,
        // the typed defect (and the dialog it names) reaches the record, so grade-run lists the
        // lane under `defects[]` and the reports print its `infra defect — rerun` line.
        setupDefects: ready.setupDefects || [],
        ...(ready.dialog ? { dialog: ready.dialog } : {}),
      })];
    }

    if (arm !== 'DD') {
      const costWindow = { rootCtmSessionIds: [lane.leadSessionId], since: startedAt, until: deps.clock() };
      const cost = await deps.readCost(costWindow);
      const purity = checkArmPurity(arm, cost, runConfig);
      const record = finalize(arm, seq, {
        status: purity.pure ? 'ready' : 'invalid',
        leadSessionId: lane.leadSessionId,
        head: ready.head,
        firstDraftHead: ready.head,
        costUsd: cost,
        costWindow,
        wallMs: ready.wallMs,
        emNudges: ready.emNudges,
        emRetries: claimRetries(),
        setupDefects: purity.violations,
        conditions: baseConditions,
      });
      state.spentThisCall += Number(cost && cost.usd) || 0;
      await closeLane(lane, LANE_END_COMPLETED, 'arm_complete', [arm]);
      return [record];
    }

    /* ---- DD: record FIRST with H1, THEN keep observing the SAME lane. ---- */
    const h1At = Number(ready.at) || deps.clock();
    // The DD row is the FIRST DRAFT — a review is not part of it, whatever the timing.
    // `until` is the H1 detection instant, which can land AFTER a final review opened, so the window
    // must drop reviewer rows ENTIRELY (`excludeReviewers`), never let them leak a strong-model row in.
    const ddCostWindow = { rootCtmSessionIds: [lane.leadSessionId], since: startedAt, until: h1At, excludeReviewers: true };
    const ddCost = await deps.readCost(ddCostWindow);
    const ddPurity = checkArmPurity('DD', ddCost, runConfig);
    const ddRecord = finalize('DD', seq, {
      status: ddPurity.pure ? 'ready' : 'invalid',
      leadSessionId: lane.leadSessionId,
      head: ready.head,
      firstDraftHead: ready.head,
      costUsd: ddCost,
      costWindow: ddCostWindow,
      wallMs: h1At - startedAt,
      emNudges: ready.emNudges,
      emRetries: claimRetries(),
      setupDefects: ddPurity.violations,
      conditions: baseConditions,
    });
    // (2): count each LANE once. The DD read is the DL lane's FIRST-DRAFT window; when DL was
    // requested the DL read below is CUMULATIVE from lane start and already includes this money, so
    // adding the DD row too would count the first draft twice. A DD-only request (no DL) still counts
    // the DD row — it is that lane's whole total.
    if (!wanted.includes('DL')) state.spentThisCall += Number(ddCost && ddCost.usd) || 0;
    // (DD's record now exists on disk with head === H1, before any final-review row is observed.)

    // when DL was NOT requested, stop at DD's first draft — never open a final review for an arm
    // the caller did not ask for. The DD lane always yields the DD row either way.
    if (!wanted.includes('DL')) {
      await closeLane(lane, LANE_END_COMPLETED, 'arm_complete', ['DD']);
      return [ddRecord];
    }

    const observed = await observeLane(ctx, {
      programId: deps.programId, ticketId: lane.ticketId, leadSessionId: lane.leadSessionId,
      clone, branch: lane.branch, startedAt, emNudgesStart: ready.emNudges,
    });
    // (B): the DL continuation is a lane that reached its end EITHER as a ready arm
    // (`completed`, with the gate's own accept reason) or as a stopped observation (`stopped`).
    await closeLane(lane, observed.status === 'ready' ? LANE_END_COMPLETED : LANE_END_STOPPED, observed.reason === 'dialog_blocked' ? 'dialog_blocked' : 'dl_complete', ['DD', 'DL']);

    const dlEnd = deps.clock();
    const rounds = observed.reviews.map((r) => ({ round: r.round, verdict: r.verdict, head: r.head, state: r.state, settledAt: r.settledAt }));
    // The DL record's own cost covers the WHOLE lane — every lead session it ran under (a takeover
    // relaunches the lead) plus every final reviewer worker (a reviewer is launched under its own
    // parent, never the lead, so cost.js needs it as an explicit reviewer root).
    const dlLeads = uniqStrings([lane.leadSessionId, ...((observed && observed.leadSessionIds) || [])]);
    const dlReviewers = uniqStrings((observed && observed.reviewerSessionIds) || []);
    const dlCostWindow = { rootCtmSessionIds: [...dlLeads, ...dlReviewers], reviewerRootIds: dlReviewers, since: startedAt, until: dlEnd };
    const dlCost = await deps.readCost(dlCostWindow);
    const dlPurity = checkArmPurity('DL', dlCost, runConfig, { segment: observed.takeoverAt ? DL_SEGMENTS.POST_TAKEOVER : DL_SEGMENTS.POST_REVIEW });
    const segments = await buildDlSegments(deps, { leadSessionId: lane.leadSessionId, startedAt, h1: ready.head, h1At, observed, dlEnd, runConfig });
    const dlRecord = finalize('DL', seq, {
      status: dlPurity.pure && observed.status === 'ready' ? 'ready' : (observed.status === 'ready' ? 'invalid' : observed.status),
      reason: observed.reason,
      leadSessionId: lane.leadSessionId,
      head: observed.finalHead || ready.head,
      firstDraftHead: ready.head,
      rounds,
      segments,
      tookOver: Boolean(observed.takeoverAt),
      takeoverTrigger: observed.takeoverTrigger,
      takeoverAt: observed.takeoverAt,
      costUsd: dlCost,
      costWindow: dlCostWindow,
      wallMs: dlEnd - startedAt,
      emNudges: observed.emNudges,
      emRetries: claimRetries(),
      // the dialog defect observeLane typed rides the record beside the purity violations.
      setupDefects: [...dlPurity.violations, ...(observed.setupDefects || [])],
      ...(observed.dialog ? { dialog: observed.dialog } : {}),
      ...(forceT4 ? { forceT4 } : {}),
      conditions: { ...baseConditions, reviewModel: (runConfig.models.strong || {}).model || null, reviewPolicy: 'final' },
    });
    state.spentThisCall += Number(dlCost && dlCost.usd) || 0;
    return [ddRecord, dlRecord];
  };

  // The task's program: one per task, TL staffing = the strong model, `said` = the ruling.
  const strong = runConfig.models.strong || {};
  // (B): a REFUSED `program_start` (409 `already_member` — the previous task's program was
  // never closed) propagates as the run's named error HERE, before any lane exists and before any
  // model is called for this task: this line is the "stop the run with a named error before any spend"
  // guard, and the door's own code (`already_member`) is what `cmd-run-em.js` writes to `em-done.json`.
  const program = await deps.driver.startProgram({ title: `fc-${task.taskId}` });
  deps.programId = program.programId;
  if (typeof deps.driver.setStaffing === 'function') {
    // (D1): the lane's route comes from the dev instance's OWN catalog at run time (never the
    // raw run.json alias — a native alias such as `anthropic-oauth` is not a catalog route and the door
    // would refuse `invalid_model`).
    const pick = await resolveStaffingRoute(deps.driver, { harness: 'claude-code', model: strong.model, route: strong.route });
    // The run's TL `said`. When the caller (run-em) resolved the strong pick's own line
    // it passes it as `deps.tlSaid`; otherwise this harness's default line is used. A caller-supplied
    // strong-model line is never attached to another pick (run-em only sets `tlSaid` for the strong model).
    const tlSaid = deps.tlSaid || TL_STAFFING_SAID;
    await deps.driver.setStaffing({ role: 'tl', harness: 'claude-code', model: pick.model, route: pick.route, effort: caps.effort, said: tlSaid });
  }

  // A tiny pool: at most `concurrency` arms in flight, launched in permutation order.
  let next = 0;
  const lane = async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= order.length) return;
      const recs = await runArm(order[i], i);
      results[i] = recs;
    }
  };
  const lanes = Math.max(1, Math.min(caps.concurrency, order.length));
  await Promise.all(Array.from({ length: lanes }, () => lane()));

  // (B): a lane end the door REFUSED is the root cause of everything below it (the door will
  // not close a program with an open lane), so it is raised FIRST, with the door's own code.
  if (state.teardownErrors.length) {
    const first = state.teardownErrors[0];
    throw runnerError('lane_end_refused', `${first.code} for ${state.teardownErrors.length} lane(s); first reason=${first.reason}`);
  }

  // (A): the program door (`lib/program/program-ops.js#endProgram`) closes the program to
  // exactly `completed`/`dropped` (refused `invalid_request` otherwise) AND clears the EM's membership
  // row. A program that is never ended keeps the EM session a member, so the NEXT task's
  // `program_start` is refused `already_member` (409) — the observed replay-attempt-3 defect. Send the
  // door's own outcome name, and end the program BEFORE returning so tasks run strictly one-at-a-time
  // (the task loop is sequential; `--concurrency` bounds the arms WITHIN a task, never the programs).
  if (typeof deps.driver.endProgram === 'function') {
    try {
      await deps.driver.endProgram({ reason: 'task_complete', outcome: PROGRAM_END_OUTCOME });
    } catch (error) {
      // (B): a refused `program_end` is reported WITH ITS CODE and stops the run here — before
      // the next task's `program_start`, which the door would otherwise refuse 409 `already_member`
      // (the EM is still a member of the program that never closed). Never a silent swallow.
      const code = String((error && (error.code || error.status)) || 'program_end_failed');
      const detail = String((error && (error.detail || error.message)) || error);
      throw runnerError('program_end_refused', `${code} (${detail.slice(0, 200)})`);
    }
  }

  // Keep exactly the requested arms; DD rides along whenever DL was asked for (DD is the DL
  // first draft, so `--arms DL` still yields the DD row).
  return results.flat().filter(Boolean).filter((rec) => wanted.includes(rec.arm) || (rec.arm === 'DD' && wanted.includes('DL')));
}

/** Distinct non-empty strings, in first-seen order (session ids arrive from several snapshots). */
function uniqStrings(values) {
  const out = [];
  for (const value of values || []) {
    const id = value === null || value === undefined ? '' : String(value);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** The money a cost read reports, or 0 — used for the incremental figure (never throws on null). */
function usdOf(cost) {
  const usd = cost && Number(cost.usd);
  return Number.isFinite(usd) ? usd : 0;
}

/** `a - b` on money, rounded to 6 dp the way cost.js rounds, so incremental figures stay exact. */
function subtractUsd(a, b) {
  return Math.round((Number(a) - Number(b)) * 1e6) / 1e6;
}

/** The DL run's SEGMENTS, each a CUMULATIVE cost window (`since = startedAt`) plus the
 * incremental money it added, with its own observed models and its own per-segment purity verdict:
 * deepseek_first_draft  start..H1        — the deepseek lead + workers, no reviewer, no strong row;
 *   post_review           start..startTakeoverOrEnd — the same lead + workers PLUS every reviewer worker
 *                         seen before the takeover (strong reviewer), economy lead;
 *   post_takeover         start..end       — every lead session id (the relaunched strong lead included)
 *                         and every reviewer (strong reviewer; the strong lead is allowed here).
 * The FIRST segment's `incrementalUsd` is its own cumulative total; each later one is this segment's
 * cumulative usd minus the previous segment's. smoke-report.js takes DL's LAST segment as the arm's
 * whole cost, which is exactly the cumulative total.
 */
async function buildDlSegments(deps, { leadSessionId, startedAt, h1, h1At, observed, dlEnd, runConfig }) {
  const initialLeads = uniqStrings([leadSessionId]);
  const allLeads = uniqStrings([leadSessionId, ...((observed && observed.leadSessionIds) || [])]);
  const allReviewers = uniqStrings((observed && observed.reviewerSessionIds) || []);
  // A takeover relaunches the lead; the relaunched id must never leak into the earlier segments, so
  // deepseek_first_draft/post_review claim only the ids seen BEFORE the takeover.
  const preLeads = observed && observed.takeoverAt ? initialLeads : allLeads;
  const preReviewers = observed && observed.takeoverAt
    ? uniqStrings((observed.reviewersBeforeTakeover) || [])
    : allReviewers;
  const purityOf = (segment, cost) => checkArmPurity('DL', cost, runConfig, { segment });

  // 1. deepseek first draft: start..H1, the (deepseek) lead only, no reviewer worker yet.
  // (B): `excludeReviewers` — the review is never part of the first draft, even when H1 was
  // detected after the final review had already opened (its rows must not appear here at all).
  const firstDraftWindow = { rootCtmSessionIds: initialLeads, reviewerRootIds: [], since: startedAt, until: h1At, excludeReviewers: true };
  const firstDraftCost = await deps.readCost(firstDraftWindow);
  const segments = [{
    label: DL_SEGMENTS.FIRST_DRAFT,
    head: h1,
    until: h1At,
    costUsd: firstDraftCost,
    incrementalUsd: usdOf(firstDraftCost),
    costWindow: firstDraftWindow,
    models: firstDraftCost && firstDraftCost.models ? firstDraftCost.models : null,
    purity: purityOf(DL_SEGMENTS.FIRST_DRAFT, firstDraftCost),
  }];

  // 2. post review: CUMULATIVE from start, the pre-takeover leads plus the reviewers seen so far.
  const reviewEnd = observed.takeoverAt || dlEnd;
  const postReviewWindow = { rootCtmSessionIds: [...preLeads, ...preReviewers], reviewerRootIds: preReviewers, since: startedAt, until: reviewEnd };
  const postReviewCost = await deps.readCost(postReviewWindow);
  segments.push({
    label: DL_SEGMENTS.POST_REVIEW,
    head: postReviewHead(observed, h1),
    until: reviewEnd,
    costUsd: postReviewCost,
    incrementalUsd: subtractUsd(usdOf(postReviewCost), usdOf(firstDraftCost)),
    costWindow: postReviewWindow,
    models: postReviewCost && postReviewCost.models ? postReviewCost.models : null,
    purity: purityOf(DL_SEGMENTS.POST_REVIEW, postReviewCost),
  });

  // 3. post takeover (only when one happened): CUMULATIVE from start, every lead id + every reviewer.
  if (observed.takeoverAt) {
    const postTakeoverWindow = { rootCtmSessionIds: [...allLeads, ...allReviewers], reviewerRootIds: allReviewers, since: startedAt, until: dlEnd };
    const postTakeoverCost = await deps.readCost(postTakeoverWindow);
    segments.push({
      label: DL_SEGMENTS.POST_TAKEOVER,
      head: observed.finalHead || h1,
      since: observed.takeoverAt,
      until: dlEnd,
      costUsd: postTakeoverCost,
      incrementalUsd: subtractUsd(usdOf(postTakeoverCost), usdOf(postReviewCost)),
      costWindow: postTakeoverWindow,
      models: postTakeoverCost && postTakeoverCost.models ? postTakeoverCost.models : null,
      purity: purityOf(DL_SEGMENTS.POST_TAKEOVER, postTakeoverCost),
    });
  }
  return segments;
}

/**
 * The head the post_review segment was reviewed at. With a takeover it is the head of the LAST review
 * that had settled when the takeover was observed (not the first round's head); without one it stays
 * the lane's approved/final head.
 */
function postReviewHead(observed, h1) {
  if (!observed || !observed.takeoverAt) return (observed && observed.finalHead) || h1;
  const settled = (observed.reviews || []).filter((r) => String(r.state) === 'done');
  const count = Number.isInteger(observed.takeoverSettledCount) && observed.takeoverSettledCount > 0
    ? observed.takeoverSettledCount
    : settled.length;
  const last = settled[Math.min(count, settled.length) - 1];
  return (last && last.head) || h1;
}

module.exports = {
  runTask, waitForLaneReady, observeLane, clampDoneCriteria, laneParamsFor, buildDlSegments, laneSlugFor,
  readRetriesOf,
  // the per-task `work_type` (+ its scope paths) every arm's lane declares, and the arm's own
  // review arguments — exported so the focused tests can pin them without a CTM.
  taskWorkType, taskScopePaths, reviewArgsFor, TASK_WORK_TYPE, ARM_REVIEW_OVERRIDE_REASON,
  // the dialog-block tracker and its typed exit, exported for the focused tests.
  trackDialogBlock, DIALOG_DEFECT_MS,
  // the arm-transcript copier + its dir resolver, exported for the focused tests.
  copyArmTranscripts, transcriptsDirOf, TRANSCRIPT_ROLES, TRANSCRIPT_ROLE_FALLBACK,
  DEFAULTS, NUDGE_TEXT, TAKEOVER_USD, MAX_NUDGES, FINAL_STATUSES, ARMS, RUN_ORDER_ARMS, TL_STAFFING_SAID,
  PROGRAM_END_OUTCOME, LANE_END_COMPLETED, LANE_END_STOPPED, ACCEPT_UNVERIFIED_REASON,
};
