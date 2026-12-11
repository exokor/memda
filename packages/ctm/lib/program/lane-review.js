'use strict';

// THE READ-ONLY REVIEW
// WORKER DISPATCH — "independent review of what the end state cannot judge".
//
// WHY THIS EXISTS. The landing queue already answers "did the branch land and did main stay green"
// (lib/program/lane-evidence.js#laneEvidence derives exactly that). It cannot answer "does this diff do
// what the lane's brief said, and is it sound" — that is the one thing an LLM reviewer is worth 8–12
// reflection calls for, on the lanes where it is worth it at all (risky|design; the mechanical
// tail is already covered for free). The failure this avoids: "give the EM a diff
// reader". The EM reads a VERDICT (`lane.evidence.review`), never a diff.
//
// THE BOUND. ONE review per (lane, ready report): a lane's newest report is `ready`,
// its `lane_class` is risky|design (or the EM asked), and no review is recorded for that report id ⇒
// dispatch exactly one. A second `ready` after a correction is a NEW report id, so it gets its own
// single review; the same report id never dispatches twice, whatever the tick count.
//
// NEVER A GATE. The verdict informs the EM's own verdict; the landing queue
// remains the only gate on main. Nothing here writes a landing job, a lane end, a park, a stage or a
// report row — the ONE lane column it touches is `program_lanes.review_json`, and a worker that fails or
// times out leaves verdict 'unknown' rather than blocking anything.
//
// PURITY (the same discipline as lib/program/lane-evidence.js). Every dependency is INJECTED — the db
// reader, the store op, the clock, the launcher and the worker-status reader — so the tests drive the
// whole step over an in-memory store, a fake clock and a recording launcher, with NO real worker launch
// (the constraint this module was built under). The decision, the brief text and the verdict parser are
// pure functions of their arguments and are exercised directly.

const path = require('node:path');
const fsp = require('node:fs').promises;
// The owner's standing "no real-life examples" rule — ONE source, rendered into the review brief the
// same way the lane brief carries it; guarded, so the flag off renders byte-for-byte as before.
const { renderRealLifeRule, realLifeRuleEnabled } = require('@memda/shared/real-life-rule');

const LANE_REVIEW_CLASSES = Object.freeze(['risky', 'design']);
const REVIEW_VERDICTS = Object.freeze(['pass', 'concerns', 'fail']);
const UNKNOWN_VERDICT = 'unknown';
const FINDINGS_MAX = 20;
const FINDINGS_TEXT_MAX = 300;
/** lib/session-create/worker-observability.js#WORKER_TERMINAL_STATUSES, by value. */
const TERMINAL_WORKER_STATUSES = Object.freeze(['report_ready', 'exited', 'failed']);

function isFn(value) {
  return typeof value === 'function';
}

function textOrNull(value) {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value : String(value);
  return text.length ? text : null;
}

/** The report's identity as the record stores it: a string, or null when the row cannot name itself. */
function reportIdOf(report) {
  const id = Number(report && report.id);
  return Number.isInteger(id) && id > 0 ? String(id) : null;
}

/**
 * One findings line: a string, trimmed, bounded — never a throw on a hand-written non-string.
 * @param {*} value
 * @returns {string|null}
 */
function findingLine(value) {
  const text = textOrNull(value);
  if (!text) return null;
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(0, FINDINGS_TEXT_MAX) : null;
}

/**
 * `program_lanes.review_json` (or the store op's own object form) as the record shape.
 * A malformed/absent value is `null` — the honest "no review", never a failed board (the same
 * fail-closed read lib/program/lane-evidence.js#normalizeReview applies on the way out).
 * @param {string|object|null} value
 * @returns {{verdict:string, findings:string[], at:string|null, worker_ctm_session_id:string|null,
 *   report_id:string|null}|null}
 */
function parseReviewRecord(value) {
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      /* expected: a hand-edited review_json is not a review — "no verdict yet" rather than a throw
         (REPORT: value) */
      return null;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const verdict = textOrNull(raw.verdict);
  if (!verdict) return null;
  return {
    verdict: String(verdict),
    findings: Array.isArray(raw.findings) ? raw.findings.map(findingLine).filter(Boolean) : [],
    at: textOrNull(raw.at),
    worker_ctm_session_id: textOrNull(raw.worker_ctm_session_id),
    report_id: textOrNull(raw.report_id),
  };
}

/**
 * The dispatch rule in one pure call. Precedence is deliberate: "off" and "no
 * report" answer before anything is read, and a review ALREADY recorded FOR THIS REPORT ID stops the
 * second dispatch — that ordering is what makes the step idempotent per (lane, report id).
 *
 * @param {{laneClass?:string, report?:object|null, review?:object|null, requested?:boolean,
 *   enabled?:boolean}} input `report` is the lane's NEWEST report (a lib/program/store-read.js row, so
 *   it carries `id` and `state`); `requested` is the EM's explicit ask (no field names it, so it
 *   is an injectable reader rather than a column — see lib/program/watchdog-wiring.js)
 * @returns {{needed:boolean, report_id:string|null, lane_class:string|null, reason:string}}
 */
function reviewDecision(input = {}) {
  const enabled = input.enabled !== false;
  const laneClass = textOrNull(input.laneClass);
  const report = input.report && typeof input.report === 'object' ? input.report : null;
  const reportId = reportIdOf(report);
  const answer = (needed, reason) => ({ needed, report_id: reportId, lane_class: laneClass, reason });
  if (!enabled) return answer(false, 'flag_off');
  if (!report) return answer(false, 'no_report');
  if (!reportId) return answer(false, 'no_report_id');
  if (String(report.state == null ? '' : report.state) !== 'ready' && input.requested !== true) {
    return answer(false, 'not_ready');
  }
  if (input.requested !== true && !LANE_REVIEW_CLASSES.includes(String(laneClass || ''))) {
    return answer(false, 'lane_class');
  }
  const review = input.review && typeof input.review === 'object' ? input.review : null;
  if (review && textOrNull(review.report_id) === reportId) return answer(false, 'already_reviewed');
  return answer(true, 'dispatch');
}

/** True when the record is a dispatch that has not settled into a verdict yet. */
function isOpenReview(review) {
  return !!review && !REVIEW_VERDICTS.includes(String(review.verdict)) && !!review.worker_ctm_session_id;
}

/**
 * The generated brief. It carries four things — the lane's branch/worktree, its
 * `done_criteria`, the lane's ready summary, and the three questions — and NOT a `## Files owned`
 * section: a review worker owns no files (lib/session-create/delegate-worker/parts/01-read-worker.js
 * refuses `review_brief_owns_files`), and a scope line here would be the silent scope that refusal
 * exists to prevent.
 *
 * @param {{lane:object, report:object|null, criteria:string[]}} input
 * @returns {string} the brief text
 */
function reviewBriefFor(input = {}) {
  const lane = input.lane && typeof input.lane === 'object' ? input.lane : {};
  const report = input.report && typeof input.report === 'object' ? input.report : null;
  const criteria = Array.isArray(input.criteria) ? input.criteria.map(textOrNull).filter(Boolean) : [];
  const lines = [
    `# Independent review — lane ${textOrNull(lane.slug) || textOrNull(lane.ticketId) || 'unknown'}`,
    // The owner's standing no-real-life-examples rule right after the title line, so the reviewer
    // reads it before its own instructions. Guarded: the flag off leaves the brief byte-for-byte.
    ...(realLifeRuleEnabled() ? [renderRealLifeRule({ heading: '' })] : []),
    '',
    'You are a READ-ONLY review worker. You cannot and must not edit any file: your job is to judge,',
    'not to implement. Read the work as it stands and answer the questions below.',
    '',
    '## Objective',
    `Judge whether this lane's hand-in is what it claims, against the criteria it was given, and`,
    'report ONE verdict. The end state (did it land, is main green) is read elsewhere; what is asked',
    'here is scope fit and quality — the part no landing job can judge.',
    '',
    '## The lane',
    `- ticket_id: ${textOrNull(lane.ticketId) || 'unknown'}`,
    `- slug: ${textOrNull(lane.slug) || 'unknown'}`,
    `- lane_class: ${textOrNull(lane.laneClass) || 'unknown'}`,
    `- branch/worktree: ${textOrNull(lane.repoRoot) || 'unknown'}`,
    '',
    '## Definition of done (the criteria this lane was created against)',
  ];
  if (criteria.length) criteria.forEach((line, index) => lines.push(`C${index + 1}: ${line}`));
  else lines.push('(none were recorded at create — judge against the objective above)');
  lines.push(
    '',
    '## What the lane reported as ready',
    `- state: ${report && textOrNull(report.state) ? String(report.state) : 'unknown'}`,
    `- summary: ${report && textOrNull(report.summary) ? String(report.summary) : '(no summary)'}`,
    '',
    '## Questions',
    '1. Does the diff meet each criterion above? Name the evidence for each one.',
    '2. Any correctness, security or scope problem (files touched that the brief did not own, a claim',
    '   the code does not support, a test that does not test it)?',
    '3. What is your verdict — pass, concerns or fail?',
    '',
    '## Report format',
    'Reply with exactly:',
    '',
    'VERDICT: pass|concerns|fail',
    'FINDINGS:',
    '- <file>:<line> — what is wrong (or why the criterion holds)',
    '',
    'Use `concerns` for anything you could not verify, and `fail` only for a criterion that is not met.',
  );
  return `${lines.join('\n')}\n`;
}

/**
 * The review worker's terminal report as a verdict. A report that names no verdict — a failure,
 * a timeout, or prose that never answered — answers `null`, which the caller records as `'unknown'`
 * rather than inventing one.
 * @param {string} text the worker's final report text
 * @returns {{verdict:string, findings:string[]}|null}
 */
function parseReviewVerdict(text) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw.trim()) return null;
  const match = raw.match(/VERDICT\s*:\s*(pass|concerns|fail)\b/i);
  if (!match) return null;
  const findings = [];
  let inFindings = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!inFindings) {
      if (/^FINDINGS\s*:/i.test(trimmed)) inFindings = true;
      continue;
    }
    if (/^#{1,6}\s/.test(trimmed)) break;
    if (!trimmed) continue;
    const item = findingLine(trimmed.replace(/^[-*]\s*/, ''));
    if (item) findings.push(item);
    if (findings.length >= FINDINGS_MAX) break;
  }
  return { verdict: match[1].toLowerCase(), findings };
}

/** One lane's review record, written through the LANE's ONE updater (never a second writer). */
function reviewRecordFor(lane, review, reportId, atIso) {
  return {
    verdict: REVIEW_VERDICTS.includes(String(review.verdict)) ? String(review.verdict) : UNKNOWN_VERDICT,
    findings: Array.isArray(review.findings) ? review.findings.map(findingLine).filter(Boolean) : [],
    at: atIso,
    worker_ctm_session_id: textOrNull(review.worker_ctm_session_id),
    report_id: reportId,
  };
}

/**
 * The step. ONE pass over every ACTIVE program's OPEN lanes settles the reviews
 * already dispatched and dispatches at most one new review per (lane, ready report).
 *
 * @param {{db:Function, store?:Function, now?:Function, env?:object, launch?:Function,
 *   readWorkerStatus?:Function, requested?:Function, latestReports?:Function, listLanes?:Function}} [deps]
 *   · `db()` — an open core handle (the same reader the ledger tick takes)
 *   · `store(op, args)` — the program store's mutate door (`programLaneUpdate` is the only write)
 *   · `launch({program, lane, report, briefText})` — starts the read-only worker, answers
 *     `{ctm_session_id}|null`; absent (or answering null) ⇒ nothing is recorded and the next tick retries
 *   · `readWorkerStatus(ctmSessionId)` — `{status, report_text}|null` for a dispatched worker
 *   · `requested(lane, report)` — the EM's explicit ask ("or on EM request"); null ⇒ class gate
 * @returns {{tickOnce:Function}}
 */
function createLaneReviewStep(deps = {}) {
  const handle = isFn(deps.db) ? deps.db : () => deps.db;
  const store = isFn(deps.store) ? deps.store : null;
  const now = isFn(deps.now) ? deps.now : () => Date.now();
  const launch = isFn(deps.launch) ? deps.launch : null;
  const readWorkerStatus = isFn(deps.readWorkerStatus) ? deps.readWorkerStatus : null;
  const requested = isFn(deps.requested) ? deps.requested : null;
  const { laneReviewEnabled } = require('./lane-review-flag');

  /** The RAW lane row — the two ensure-only columns the mapped row (lib/program/store-read.js) lacks. */
  function rawLane(ticketId) {
    try {
      return handle().prepare('SELECT review_json, done_criteria_json FROM program_lanes WHERE ticket_id = ?').get(String(ticketId)) || null;
    } catch {
      /* expected: a database older than the ensure-only columns has no review_json to read — "no
         review recorded" is the honest answer, never a failed tick (REPORT: value) */
      return null;
    }
  }

  function doneCriteriaOf(raw) {
    try {
      const parsed = JSON.parse(String((raw && raw.done_criteria_json) || '[]'));
      return Array.isArray(parsed) ? parsed.filter((line) => typeof line === 'string' && line) : [];
    } catch {
      /* expected: a hand-edited done_criteria_json is "no criteria on file" (REPORT: value) */
      return [];
    }
  }

  function activePrograms() {
    try {
      return handle().prepare("SELECT * FROM programs WHERE state = 'active'").all();
    } catch {
      // expected: no programs table yet — nothing to review
      return [];
    }
  }

  function openLanes(programId) {
    try {
      return handle().prepare('SELECT * FROM program_lanes WHERE program_id = ? ORDER BY created_at ASC, ticket_id ASC')
        .all(String(programId));
    } catch {
      // expected: no program_lanes table yet — nothing to review
      return [];
    }
  }

  function latestReportOf(ticketId) {
    try {
      return handle().prepare('SELECT * FROM program_reports WHERE ticket_id = ? ORDER BY at DESC, id DESC LIMIT 1').get(String(ticketId)) || null;
    } catch {
      // expected: no program_reports table yet — a lane with no report is never reviewed
      return null;
    }
  }

  async function writeReview(lane, review, reportId, atIso) {
    if (!store) return false;
    try {
      await store('programLaneUpdate', {
        ticketId: lane.ticketId || lane.ticket_id,
        reviewJson: JSON.stringify(reviewRecordFor(lane, review, reportId, atIso)),
        updatedAt: atIso,
      });
      return true;
    } catch (error) {
      // REPORT: a refused write is a review the EM will not see — never a dead tick; the next pass
      // re-derives the fact (level-triggered), exactly like every other fact in the tick.
      console.error('[lane-review] review record write failed:', (error && error.message) || error);
      return false;
    }
  }

  /** Settle a dispatched review whose worker has reached a terminal state. */
  async function settleReview(lane, review, atIso, summary) {
    if (!readWorkerStatus) return review;
    const status = await readWorkerStatus(review.worker_ctm_session_id);
    if (!status || !TERMINAL_WORKER_STATUSES.includes(String(status.status || ''))) return review;
    // A failed worker has no verdict to read; a finished one is read for its own words. Either way the
    // verdict is one of {pass,concerns,fail} or 'unknown' — never invented.
    const parsed = String(status.status) === 'failed' ? null : parseReviewVerdict(status.report_text);
    const settled = {
      ...review,
      verdict: parsed ? parsed.verdict : UNKNOWN_VERDICT,
      findings: parsed ? parsed.findings : review.findings,
      at: atIso,
    };
    await writeReview(lane, settled, review.report_id, atIso);
    summary.settled += 1;
    if (!parsed) summary.unknown += 1;
    return settled;
  }

  /** One lane, one pass: settle what is open, then dispatch at most one review. */
  async function reviewLane(program, lane, atIso, summary) {
    const mapped = { ticketId: lane.ticket_id, slug: lane.slug, laneClass: lane.lane_class, repoRoot: lane.repo_root };
    const report = latestReportOf(lane.ticket_id);
    const raw = rawLane(lane.ticket_id);
    let review = parseReviewRecord(raw && raw.review_json);
    if (isOpenReview(review)) review = await settleReview(mapped, review, atIso, summary);
    const decision = reviewDecision({
      laneClass: lane.lane_class,
      report,
      review,
      requested: requested ? requested(mapped, report) === true : false,
      enabled: laneReviewEnabled(deps.env),
    });
    if (!decision.needed || !launch) return;
    const briefText = reviewBriefFor({ lane: mapped, report, criteria: doneCriteriaOf(raw) });
    const launched = await launch({ program, lane: mapped, report, briefText });
    const workerId = textOrNull(launched && (launched.ctm_session_id || launched.ctmSessionId));
    // A launcher that answered nothing (refused, no route, no live EM) records NOTHING: an id-less
    // review row would be a review nobody can ever read a verdict from, and the next tick retries.
    if (!workerId) return;
    await writeReview(mapped, { verdict: UNKNOWN_VERDICT, findings: [], worker_ctm_session_id: workerId }, decision.report_id, atIso);
    summary.dispatched += 1;
  }

  /**
   * ONE pass. A per-lane failure is REPORTED and the pass continues (the fact is level-triggered: the
   * next tick re-derives it). With the flag OFF this reads nothing at all.
   * @returns {Promise<{programs:number, dispatched:number, settled:number, unknown:number}>}
   */
  async function tickOnce() {
    const summary = { programs: 0, dispatched: 0, settled: 0, unknown: 0 };
    if (!laneReviewEnabled(deps.env)) return summary;
    const at = Number(now());
    const atIso = new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
    const programs = activePrograms();
    summary.programs = programs.length;
    for (const program of programs) {
      for (const lane of openLanes(program.id)) {
        if (lane.ended_json) continue;
        try {
          await reviewLane(program, lane, atIso, summary);
        } catch (error) {
          // REPORT: one lane's failure must not cost the others their pass
          console.error('[lane-review] lane pass failed:', (error && error.message) || error);
        }
      }
    }
    return summary;
  }

  return { tickOnce };
}

/** A ticket/report id that is safe in a file name. */
function safeFilePart(value) {
  const text = String(value === undefined || value === null ? '' : value).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
  return text || 'unknown';
}

/**
 * The CONDITION a final review launches under — its TOOL ACCESS, the canonical `tools=<v>` key
 * defines. A review worker is launched with no `agent`, so its harness is the delegate default
 * (`claude`, lib/create/worker-role-profile.js, `agent = harnessAgent || agentInput || 'claude'`),
 * which is one of the MCP harnesses the probe door mounts for
 * (lib/session-create/worker-creation-policy.js#PROBE_MCP_HARNESSES = claude|codex|dsh), and
 * `CTM_PROBE_DOOR` is ON by default (lib/lane-probe/flags.js) — which is exactly why the launch records
 * `tools=probe` as "the one a launch would match". Read at LAUNCH time, never memoized, because the
 * flag is read per launch.
 * @returns {'tools=probe'|'tools=none'}
 */
function defaultReviewCondition() {
  return require('../lane-probe/flags').probeDoorEnabled() ? 'tools=probe' : 'tools=none';
}

/**
 * The `routing_job` this final review carries, or null.
 *
 * The JOB axis is the existing cell vocabulary and the lane's own cell is the one CTM already
 * minted for the work being reviewed — written at lane creation into the worktree's own git dir as
 * `.git/ctm-program-lane.json` (lib/program/lane-marker.js#writeLaneMarker) and read back here with
 * that module's own reader, so the two can never disagree about the cell's grammar. A lane with no
 * marker (an ADOPTED worktree deliberately writes none), an unreadable one, or a cell that is not the
 * three-part `<work_type>/<nature>/<risk>` shape passes NOTHING — the launch is then byte-for-byte
 * today's, exactly as intended for a launch that names no job.
 * @param {{cwd:string, readLaneMarker:Function, reviewCondition:Function}} input
 * @returns {Promise<{role:'reviewer', job:string, condition:string}|null>}
 */
async function measuredRoutingJob({ cwd, readLaneMarker, reviewCondition }) {
  let marker = null;
  try {
    marker = await readLaneMarker(cwd);
  } catch (error) {
    // REPORT: a worktree whose `.git` cannot be resolved names no cell; the review still launches,
    // without a job (the same state as a lane that never wrote a marker).
    console.warn('[lane-review] lane marker unreadable; review launches with no routing_job:', (error && error.message) || error);
    return null;
  }
  const cell = marker && typeof marker.cell === 'string' ? marker.cell.trim() : '';
  if (!isCell(cell)) return null;
  return { role: 'reviewer', job: cell, condition: reviewCondition() };
}

/**
 * The `<work_type>/<nature>/<risk>` grammar, checked against the ONE closed vocabulary
 * (lib/lane-policy/lead-policy.js#cellOf) rather than a second regex — a marker cell the vocabulary
 * refuses names no measured rule and is treated as no job at all.
 * @param {string} value
 * @returns {boolean}
 */
function isCell(value) {
  const parts = typeof value === 'string' ? value.split('/') : [];
  if (parts.length !== 3 || parts.some((part) => !part.length)) return false;
  try {
    require('../lane-policy/lead-policy').cellOf({ workType: parts[0], nature: parts[1], risk: parts[2] });
    return true;
  } catch {
    /* expected: a value outside WORK_TYPES/NATURES/RISKS is not a cell — the caller passes no job. */
    return false;
  }
}

/**
 * The launch path, as a dependency-injected factory (the dispatch half of the review step).
 *
 * THE PATH. A review worker is started exactly like any other worker: write the brief, then
 * `lib/session-create/delegate-worker.js#createWorkerSession({briefPath, cwd, workerProfile:'review',
 * parentAgentSessionId})` — the same in-process entry `POST /api/sessions/delegate`
 * (lib/api/sessions/parts/01-functions.js:439) is a thin wrapper around. CTM calling it directly is not
 * a bypass: `createWorkerSession` runs `checkCallerAuthority` FIRST
 * (lib/session-create/delegate-worker/parts/01-read-worker.js:184 → lib/session-create/worker-launch-sandbox.js:421),
 * so the dispatch needs a LIVE CTM session as its parent — the program's EM
 * (`programs.em_ctm_session_id`), which is exactly who should own it and who can then read it with
 * `memda_worker_status`. A dead/absent EM session, a worker-nested caller, or a cwd outside the EM's
 * scope is refused by that guard, and this launcher answers `null` (nothing recorded, next tick retries).
 * `route`/`model` are deliberately NOT passed ("the cheap stored delegate pick, never a new
 * vendor"), so the same champion ladder every delegate uses resolves them.
 *
 * WHERE THE BRIEF LIVES. The brief is written INSIDE the worker's own `cwd` — the lane's worktree — and
 * never beside the CTM data dir. `createWorkerSession` refuses any brief that does not resolve inside the
 * cwd it is handed (`lib/session-create/worker-brief.js#validateBriefRealpathInsideCwd`, code
 * `brief_path_outside_cwd`), so a data-dir brief made every launch answer `null` and no lane ever got a
 * review. The home is the repo's own in-worktree scratch convention — `.lane/`, which `.gitignore` calls
 * out verbatim as "Lane scratch: per-lane briefs and working files created inside a worktree" — under a
 * `briefs/` subdirectory (`tests/landing-merge-delta.test.js` records a real `.lane/briefs/` brief file).
 * The file is untracked and gitignored in the lane worktree, and it is excluded from scope-violation
 * counts by lib/session-create/worker-observability.js#computeScopeViolations (it is in `briefPaths`).
 *
 * The worker's profile is `'review'`: it owns no files, and the brief above carries no `## Files owned`
 * section for the same reason.
 *
 * THE `routing_job`. A final review is the FIRST launch that names the
 * work it does (`role:'reviewer'`, the lane's own cell as `job`, the reviewer's tool access as
 * `condition`), which is what lets Memda's `measured` rung consider a stored measured rule for exactly
 * that job. It rides the SAME delegate call as an opt this launcher also injects
 * (`lib/session-create/delegate-worker`); nothing else about the launch changes — no route, no model, no
 * new vendor, and a lane whose cell cannot be read passes NO job at all.
 *
 * @param {{delegateWorker?:Function, writeFile?:Function, mkdir?:Function, readLaneMarker?:Function,
 *   reviewCondition?:Function}} [deps] every dep optional
 *   and defaulted to production; injected so a caller can drive the launcher without a server
 * @returns {(input:{program:object, lane:object, report:object|null, briefText:string}) => Promise<{ctm_session_id:string}|null>}
 */
function createReviewLauncher(deps = {}) {
  const delegateWorker = isFn(deps.delegateWorker) ? deps.delegateWorker : () => require('../session-create/delegate-worker');
  const writeFile = isFn(deps.writeFile) ? deps.writeFile : (file, text) => fsp.writeFile(file, text, { mode: 0o600 });
  const mkdir = isFn(deps.mkdir) ? deps.mkdir : (dir) => fsp.mkdir(dir, { recursive: true });
  const readLaneMarker = isFn(deps.readLaneMarker) ? deps.readLaneMarker : (worktreePath) => require('./lane-marker').readLaneMarker(worktreePath);
  const reviewCondition = isFn(deps.reviewCondition) ? deps.reviewCondition : defaultReviewCondition;
  return async function launchReview(input = {}) {
    const program = input.program && typeof input.program === 'object' ? input.program : {};
    const lane = input.lane && typeof input.lane === 'object' ? input.lane : {};
    const parent = textOrNull(program.em_ctm_session_id);
    const cwd = textOrNull(lane.repoRoot || lane.repo_root);
    // No EM to own it, or no worktree to read: nothing is launched and nothing is recorded.
    if (!parent || !cwd || !textOrNull(input.briefText)) return null;
    // INSIDE the worker's cwd, or the launch is refused (`brief_path_outside_cwd`). `safeFilePart` keeps
    // a traversal in the ticket/report id from naming a path outside that directory.
    const dir = path.join(cwd, '.lane', 'briefs');
    const briefPath = path.join(dir, `lane-review-${safeFilePart(lane.ticketId || lane.ticket_id)}-${safeFilePart(reportIdOf(input.report))}.md`);
    await mkdir(dir);
    await writeFile(briefPath, input.briefText);
    const routingJob = await measuredRoutingJob({ cwd, readLaneMarker, reviewCondition });
    const result = await delegateWorker().createWorkerSession({
      briefPath,
      cwd,
      workerProfile: 'review',
      parentAgentSessionId: parent,
      ...(routingJob ? { routing_job: routingJob } : {}),
      title: `review ${textOrNull(lane.slug) || textOrNull(lane.ticketId) || 'lane'}`,
      task: { class: 'explore', summary: `independent review of lane ${textOrNull(lane.slug) || 'unknown'}` },
    });
    const workerId = textOrNull(result && (result.ctm_session_id || result.ctmSessionId));
    return workerId ? { ctm_session_id: workerId } : null;
  };
}

module.exports = {
  LANE_REVIEW_CLASSES, REVIEW_VERDICTS, UNKNOWN_VERDICT, createReviewLauncher,
  reviewDecision, reviewBriefFor, parseReviewRecord, parseReviewVerdict, isOpenReview,
  reviewRecordFor, createLaneReviewStep,
};
