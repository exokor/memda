'use strict';

// `program_report`'s core.
//
// A TL reports through this one function. The lane is resolved from the CALLER'S SESSION through
// program_members (role 'tl') — the same parent lookup delegation uses — so a session that is not a
// program member is refused `not_a_program_session` rather than being allowed to name a ticket it
// does not own. Everything the report says is deterministic:
//
// * `waiting` without a valid waiting_on is refused `waiting_on_required` (a wait must
// name its dependency, never prose — the question is "what exactly are you waiting for?").
// * a report on an ENDED lane is refused `lane_ended`.
// * a report from a session that still believes it holds a lane which is now BOUND to another
// session is refused `lane_rebound` — the orphan of a lane CTM re-seated before that
// routine was retired. The refusal names the lane, the session that holds it and the EM's fix
// (`memda_program_adopt`), because the generic `not_a_program_session` told the orphan nothing and
// it kept working on a lane it had lost.
// * `summary` is capped at 2,000 chars, truncated with a visible marker.
// * the report is appended to program_reports (append-only) and the lane's waiting_on_json /
// updated_at move with it; `dropped` additionally ENDS the lane as { by:'tl', outcome:'dropped' }.
//
// The returned `stage` is lib/program/stage.js#computeLaneStage's verdict AFTER the write, so the
// caller sees the state its own report produced rather than the state it replaced.
//
// A `ready` report may
// carry the PUSH TARGET the lane declares ready — `push: {remote_url, ref, sha}`, validated by
// lib/program/grants.js#validateTarget('git_push') so a force push or a malformed target is refused
// here exactly as it is in a grant. It is stored on the report row (the `PUSH_COLUMN` JSON column
// written through the SAME owner mutation the report itself goes through) and read back, one entry per
// lane, by `listReadyPushTargets` — the READY set binds the owner's go words.

const crypto = require('node:crypto');

const { ProgramError } = require('./staffing');
const { computeLaneStage, validateWaitingOn, WAITING_ON_SHAPES } = require('./stage');
const { getMember, getLane, getProgram, latestReports } = require('./store-read');
// The lane-outcome ledger's ONE writer — reached from every
// `ended_json` writer in this tree, this file's `dropped` report among them.
const { recordLaneOutcome } = require('./lane-outcome');
// The refusal an ORPHAN gets — the lane its own newest report names, when that
// lane is now bound to a different session (lib/program/lane-orphans.js#laneReboundFor).
const { laneReboundFor } = require('./lane-orphans');
const { validateTarget } = require('./grants');
const { listOpenQuestions } = require('../storage/program-store');
const { tlDecisionsEnabled } = require('./tl-decisions-flag');
// The flag gating the ready+push filing.
const { programFollowupsEnabled } = require('./followups-flag');
// The ONE non-consuming "does a grant
// already cover this push" read — the push guard's own matcher, so this door and the guard agree.
const { pushCoveredByGrant } = require('./push-guard');
// The
// derived evidence record and its ONE reader of CTM_PROGRAM_LANE_EVIDENCE. The record itself is pure
// (lib/program/lane-evidence.js); this file is the PRODUCER — it computes it for a `ready` report and,
// when the record is empty, writes the single `lane.evidence` fact the EM decides on.
const { laneEvidence } = require('./lane-evidence');
const { laneEvidenceEnabled } = require('./lane-evidence-flag');
// The registry is the ONE place a producer's push/ride verdict is stated, so this file asks it
// rather than deciding the hold itself. The RIDE hold is lib/program/events.js#RIDE_HOLD_MS — the
// constant that door applies — and reads it from there rather than holding a second copy
// of the number. lib/program/events.js reaches nothing that requires this file, so there is no cycle
// (verified with `node ../../tools/dependency-lint.js --config lint/dependency-rules.json`).
const { verdictFor } = require('./delivery-class');
const { RIDE_HOLD_MS } = require('./events');
// The
// definition of done agreed at handoff, played back. The rules are pure
// (lib/program/lane-criteria.js); the lane's stored criteria and the newest mapping come from
// lib/storage/program-criteria-store.js (plain SELECTs, fail-closed to "no criteria"); the switch is
// lib/program/lane-criteria-flag.js — exactly as the evidence record is wired in this same function.
const { criteriaReportState } = require('./lane-criteria');
const { readLaneCriteria } = require('../storage/program-criteria-store');
const { doneCriteriaEnabled } = require('./lane-criteria-flag');
// The report's `ack:[message_id]` — its bound, its refusal and the ack rule
// itself, all in the leaf (this file is at its own-line budget, so it makes exactly ONE call into it).
const { laneMessageKindEnabled, assertReportAck } = require('./lane-message-kind');
const { readLaneMarker } = require('./lane-marker');
// 'final' and 'final2' are BOTH final policies — a 'final2' lane's ready report
// must auto-open its final review exactly as a 'final' lane's does. One shared predicate.
const { isFinalPolicy } = require('../lane-review/constants');

const REPORT_STATES = Object.freeze(['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']);
const SUMMARY_MAX = 2000;
const TRUNCATION_MARKER = '…[truncated]';

// The four blocking reasons, and nothing
// else — a free-text reason lets every question block, which is exactly the behaviour this list removes.
const BLOCKING_REASONS = Object.freeze(['irreversible', 'cross_lane_conflict', 'outside_envelope', 'owner_tier']);
// An action only the OWNER may authorize. A question about one of these is always blocking with
// `blocking_reason:'owner_tier'`; anything else is refused `owner_tier_must_block`, so lazy consensus
// can never reach push/publish/restart. The expression below is verbatim.
const OWNER_TIER_RE = /\b(git\s+push|push(es|ing)?\s+to|publish|npm publish|restart (the )?(primary|ctm))\b/i;
// The EM's answer window, one constant shared with the lane-approval EM timeout
// so the EM learns ONE SLA.
const LANE_QUESTION_EM_MS = 600_000;
const DECISION_CHOICE_MAX = 500;
const DECISION_WHY_MAX = 1000;
// the RIDE hold (24 h) is lib/program/events.js#RIDE_HOLD_MS, imported above — ONE copy of the
// number, shared with the door that applies it. ONLY a `ride` verdict reaches it: this producer's
// single reason, `unverified_ready`, is a push (asserted in tests/program-lane-evidence.test.js), so
// nothing published through this path ever waits on it.

// The report row's push column (lib/migrations/v64-program-store.js#ENSURE_ONLY_COLUMNS). JSON text:
// `{remote_url, ref, sha}`, the normalized git_push target — never a raw caller object.
const PUSH_COLUMN = 'push_json';

function nonEmpty(value) {
  return typeof value === 'string' ? value.trim().length > 0 : (value !== null && value !== undefined && value !== '');
}

// Truncate so the STORED value is never longer than SUMMARY_MAX: the marker is part of the budget,
// not appended on top of it (a cap that can be exceeded by its own marker is not a cap).
function clampSummary(value) {
  const text = value === null || value === undefined ? '' : String(value);
  if (text.length <= SUMMARY_MAX) return text;
  return text.slice(0, SUMMARY_MAX - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value === undefined ? Date.now() : value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * The push target a report may carry, normalized and validated: the SAME validator a
 * grant uses, so a force push (`force:true` / `+ref`) is `not_grantable` and a malformed target is
 * `target_invalid` HERE — a READY report can never carry a target a grant would refuse, because a
 * report IS the request that binds the owner's go to.
 * @throws {ProgramError} `push_requires_ready`, `not_grantable`, `target_invalid`
 */
function parsePushTarget(state, raw) {
  if (raw === undefined || raw === null) return null;
  if (state !== 'ready') {
    throw new ProgramError('push_requires_ready', 'Only a `ready` report may carry a push target.', { state });
  }
  return validateTarget('git_push', raw);
}

/**
 * One parsed push target from a stored report row, or null. Defensive: a corrupt/hand-edited column,
 * or a row whose target no longer validates, is simply not a READY push target (fail closed — the
 * caller then falls back to the owner's click card, never to an acceptance).
 */
function pushTargetOfRow(row) {
  if (!row) return null;
  let parsed = null;
  try {
    parsed = row[PUSH_COLUMN] === undefined || row[PUSH_COLUMN] === null ? null : JSON.parse(String(row[PUSH_COLUMN]));
  } catch {
    return null; // expected: a corrupt push_json is not a push target, never a crash
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  try {
    return validateTarget('git_push', parsed);
  } catch {
    return null; // expected: a stored target that no longer validates (a hand-edited row) never counts
  }
}

/**
 * The program's READY push targets — the LATEST report per lane, in the `ready`
 * state, carrying a push target, made before `before`. A later report from the same lane supersedes
 * an earlier READY one (that is what "latest report per lane" buys: the SHA the owner's go will be
 * bound to is the one the lane still stands behind).
 * @param {object} db the core (program) handle, already open
 * @param {string} programId
 * @param {{before?:string, laneSessionId?:string}} [options]
 * @returns {Array<{report_id:number|null, lane_session_id:string, remote_url:string, ref:string,
 *   sha:string, created_at:string|null, ticket_id:string}>} newest first; [] on any read failure
 */
function listReadyPushTargets(db, programId, options = {}) {
  const id = String(programId || '').trim();
  if (!db || typeof db.prepare !== 'function' || !id) return [];
  const beforeMs = Date.parse(String((options && options.before) || ''));
  const laneSessionId = String((options && options.laneSessionId) || '').trim();
  let rows = [];
  try {
    // `SELECT r.*` (never a column list) so a database whose program_reports predates PUSH_COLUMN
    // answers "no push targets" instead of throwing — the feature degrades to the click card.
    rows = db.prepare(`SELECT r.*, l.ctm_session_id AS lane_ctm_session_id
        FROM program_reports r JOIN program_lanes l ON l.ticket_id = r.ticket_id
        WHERE l.program_id = ? ORDER BY r.at DESC, r.id DESC`).all(id);
  } catch {
    // expected: no program tables yet (a database that never ran a program) — no READY targets
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    const ticketId = row && row.ticket_id === undefined ? '' : String(row.ticket_id);
    if (seen.has(ticketId)) continue; // only the LATEST report per lane counts (newest-first order)
    seen.add(ticketId);
    if (!row || String(row.state || '') !== 'ready') continue;
    const created = row.at === null || row.at === undefined ? null : String(row.at);
    if (Number.isFinite(beforeMs)) {
      const createdMs = Date.parse(String(created || ''));
      if (!Number.isFinite(createdMs) || createdMs >= beforeMs) continue;
    }
    const lane = row.lane_ctm_session_id === null || row.lane_ctm_session_id === undefined
      ? '' : String(row.lane_ctm_session_id);
    if (laneSessionId && lane !== laneSessionId) continue;
    const push = pushTargetOfRow(row);
    if (!push) continue;
    out.push({
      report_id: row.id === undefined || row.id === null ? null : Number(row.id),
      lane_session_id: lane,
      ticket_id: ticketId,
      remote_url: push.remote_url,
      ref: push.ref,
      sha: push.sha,
      created_at: created,
    });
  }
  return out;
}

/**
 * The question contract, parsed from one report. Pure, and called BEFORE any write, so a
 * refused report leaves the reports table, the lane clock and the ledger exactly as they were.
 *
 * @param {{question?:string, default?:string, blocking?:boolean, blocking_reason?:string}} input
 * @returns {{question:string|null, defaultChoice:string|null, blocking:boolean, blockingReason:string|null}}
 * @throws {ProgramError} `question_default_required` | `blocking_reason_invalid` | `owner_tier_must_block`
 */
function parseQuestionContract(input = {}) {
  const question = nonEmpty(input.question) ? String(input.question) : null;
  const defaultChoice = nonEmpty(input.default) ? String(input.default) : null;
  const blocking = input.blocking === true;
  const reason = nonEmpty(input.blocking_reason) ? String(input.blocking_reason) : null;

  // The default is the WHOLE proposal ("what I will do if nobody answers"), so a question
  // without one is not a question under this contract.
  if (question && !defaultChoice) {
    throw new ProgramError('question_default_required', 'A question must carry its `default`: what the lane will do if the EM does not answer in 10 minutes.', { field: 'default' });
  }
  // `blocking:true` needs one of the four reasons, and nothing else.
  if (blocking && (!reason || !BLOCKING_REASONS.includes(reason))) {
    throw new ProgramError('blocking_reason_invalid', `A blocking question must name one of: ${BLOCKING_REASONS.join(', ')}.`, {
      field: 'blocking_reason', accepted: BLOCKING_REASONS,
    });
  }
  // A default (or a decision) never authorizes an owner-tier action. Such a question is ALWAYS
  // blocking with `owner_tier`; a non-blocking spelling of it is refused rather than defaulted.
  if (question && !blocking && OWNER_TIER_RE.test(question)) {
    throw new ProgramError('owner_tier_must_block', 'That action is the owner\'s: report it as {question, default, blocking: true, blocking_reason: "owner_tier"} — a default never authorizes push, publish or restart.', {
      field: 'blocking_reason', accepted: BLOCKING_REASONS,
    });
  }
  return { question, defaultChoice, blocking, blockingReason: blocking ? reason : null };
}

/** The `decision` — `{choice, why?}`, bounded. Non-empty `choice` is the only hard requirement. */
function parseDecision(raw) {
  if (raw === undefined || raw === null) return null;
  const choice = raw && typeof raw === 'object' && !Array.isArray(raw) && nonEmpty(raw.choice) ? String(raw.choice).trim() : '';
  if (!choice) {
    throw new ProgramError('invalid_decision', 'A decision needs a `choice` (what you decided).', { field: 'decision' });
  }
  return {
    choice: choice.slice(0, DECISION_CHOICE_MAX),
    why: nonEmpty(raw.why) ? String(raw.why).slice(0, DECISION_WHY_MAX) : '',
  };
}

/** `asked_at + LANE_QUESTION_EM_MS`, always an ISO string (the column is TEXT, like `at`). */
function questionDueAt(askedAtIso) {
  const asked = Date.parse(String(askedAtIso));
  const base = Number.isFinite(asked) ? asked : Date.now();
  return new Date(base + LANE_QUESTION_EM_MS).toISOString();
}

/**
 * The readers the evidence record is derived from, as the caller wired them. The record's
 * every reader is optional (lib/program/lane-evidence.js), so an unwired caller — every existing call
 * site in this release — gets the empty record: `jobs: `, `on_main: null`, `unverified_ready: true`
 * for a `ready`, which is exactly the honest answer "nothing the record holds is LANDED".
 * @returns {object} the reader bag (never null)
 */
function evidenceReadersOf(deps) {
  const readers = deps && typeof deps.evidenceReaders === 'object' && deps.evidenceReaders !== null
    ? deps.evidenceReaders : null;
  return readers || {};
}

/**
 * The ONE `lane.evidence` fact a `ready` with nothing checkable
 * behind it produces — one row, to the program's EM, through the store op lib/program/events.js#enqueue
 * itself writes (`programEventEnqueue`), exactly as lib/program/watchdog.js#enqueueProgramEvent does
 * for an alert.
 *
 * WHERE IT GOES. Only to an ACTIVE program's EM (`program.state === 'active'` + `em_ctm_session_id`),
 * the same target rule lib/program/watchdog.js#emTargetOf applies: a fact addressed to nobody is not
 * written at all, rather than parked against a session that cannot read it.
 *
 * THE CLASS IS THE REGISTRY'S, not this file's: `verdictFor('lane.evidence', payload)` answers
 * `push` for `reason:'unverified_ready'`, so the row is due NOW; the ride hold is applied only if a
 * later producer's reason classifies as ride, through the same one table.
 *
 * @returns {Promise<number|null>} the event id, or null when there is nobody to address
 */
async function enqueueLaneEvidence(deps, lane, evidence, reportId, atIso) {
  const program = lane && lane.programId ? getProgram(deps.db, lane.programId) : null;
  const target = program && program.state === 'active' && program.emCtmSessionId ? String(program.emCtmSessionId) : null;
  if (!target) return null;
  const payload = {
    // The registry key's reason half (`REASON_FIELDS['lane.evidence']` is `['reason']`), plus the flag
    // itself, so a reader of the row can assert the fact without re-deriving it.
    reason: 'unverified_ready',
    unverified_ready: true,
    ticket_id: lane.ticketId,
    slug: lane.slug,
    report_id: reportId === null || reportId === undefined ? null : Number(reportId),
    evidence,
  };
  const verdict = verdictFor('lane.evidence', payload);
  if (verdict === 'drop') return null;
  const atMs = Date.parse(String(atIso));
  const createdAtMs = Number.isFinite(atMs) ? atMs : Date.now();
  const result = await deps.mutate('programEventEnqueue', {
    programId: lane.programId,
    targetCtmSessionId: target,
    kind: 'lane.evidence',
    payloadJson: JSON.stringify(payload),
    // RIDE_HOLD_MS is the 24 h, read from its owner (lib/program/events.js) — see the import and
    // the note beside DECISION_WHY_MAX. Only a `ride` reason reaches it: today's single reason
    // `unverified_ready`, is a push (asserted in tests/program-lane-evidence.test.js).
    nextRetryAtMs: verdict === 'ride' ? createdAtMs + RIDE_HOLD_MS : createdAtMs,
    createdAtMs,
  });
  return result && result.id !== undefined && result.id !== null ? Number(result.id) : null;
}

/**
 * (moved out of recordReport, which is at its own-line budget — docs/contributing/
 * function-size.md): a report may WITHDRAW its own earlier questions. Each id is settled `withdrawn`
 * and ONLY a row of THIS lane settles (a caller cannot settle another lane's ledger by naming an id).
 * Same code, same order, same store op as the loop it replaces; `rawIds` is the caller's own field.
 * @returns {Promise<void>}
 */
async function withdrawReportQuestions({ db, mutate, lane, rawIds, at }) {
  const withdrawIds = Array.isArray(rawIds) ? rawIds : [];
  for (const rawId of withdrawIds) {
    const id = nonEmpty(rawId) ? String(rawId) : '';
    if (!id) continue;
    const open = listOpenQuestions(db, { ticketId: lane.ticketId });
    if (!open.some((row) => row.id === id)) continue; // not this lane's open question — nothing to settle
    await mutate('programQuestionSettle', { id, state: 'withdrawn', settledAt: at });
  }
}

// The report door is where a
// lane's `ready` report reaches CTM, so it is where CTM opens exactly ONE final review on the lane's
// behalf. report.js keeps NO edge into lib/lane-review/final-review.js (whose door needs the
// session-create launcher) nor into the API layer: the door is injected once, at route-registration
// time, by lib/api/programs/init/01.js#configureFinalReviewDoor. Unwired (a bare unit test, or a boot
// with no programs API), the hook is a no-op.
let finalReviewDoorProvider = null;

/** DI seam (see above). `provider({db})` returns `{requestFinalReview, deps}` or null. */
function configureFinalReviewDoor(provider) {
  finalReviewDoorProvider = typeof provider === 'function' ? provider : null;
}

/**
 * On a `ready` report whose lane marker says `reviewPolicy:'final'` or `'final2'`, ask
 * CTM to open one final review for the lane's current head. Idempotent BY CONSTRUCTION — the door reuses
 * a settled review for
 * the head and refuses a second in-flight one, so calling this on every `ready` report
 * opens at most one review per head. It NEVER throws into the report write: any failure is REPORTED
 * (console.warn) and the report still returns.
 *
 * @returns {Promise<object|null>} the door's result, or null when no review was requested.
 */
async function requestFinalReviewOnReadyReport(deps, lane, state, ctmSessionId) {
  if (state !== 'ready' || typeof finalReviewDoorProvider !== 'function') return null;
  const cwd = lane && lane.placement && lane.placement.workspace && lane.placement.workspace.path
    ? String(lane.placement.workspace.path) : '';
  if (!cwd) return null;
  try {
    const marker = await readLaneMarker(cwd);
    if (!marker || !isFinalPolicy(marker.reviewPolicy)) return null;
  } catch (error) {
    // REPORT: a lane with no readable marker is simply not a final lane (and not this hook's failure).
    console.warn(`[program-report] lane marker unreadable for ${lane && lane.ticketId}: ${error && error.message}`);
    return null;
  }
  try {
    const door = finalReviewDoorProvider({ db: deps.db });
    if (!door || typeof door.requestFinalReview !== 'function') return null;
    return await door.requestFinalReview({ callerCtmSessionId: ctmSessionId }, door.deps);
  } catch (error) {
    // REPORT: never fails the report write — a lane that could not open its review still reports.
    console.warn(`[program-report] final review was not requested for ${lane && lane.ticketId}: ${error && error.message}`);
    return null;
  }
}

/**
 * The ONE program message a
 * level RAISE sends the LANE. The marker is rewritten out of process — at commit time
 * (tools/review-level-check.js, from the pre-commit hook) and again at `land submit`
 * (lib/landing/final-review-gate.js) — so this report boundary is where the lane is TOLD about it.
 *
 * ONCE PER RAISE: keyed on the marker's `raisedAt` with no matching `raisedNotifiedAt`. The message names
 * the new level and the paths that raised it; `raisedNotifiedAt` is then stamped with the SAME value
 * through the lane-marker writer (lib/program/lane-marker.js#patchLaneMarker), so no later boundary
 * repeats it. A SECOND raise moves `raisedAt`, which re-arms this — one message per raise, never one per
 * report.
 *
 * DELIVERY rides the lane's own session (`lane.ctmSessionId`) through the router when one is wired, else
 * the store op `programEventEnqueue` (kind `lane.message`). NEVER throws into the report write: any fault
 * is REPORTed and the report still returns; the next boundary re-derives the same fact.
 *
 * @returns {Promise<boolean>} true when a notice was enqueued and its `raisedNotifiedAt` recorded.
 */
async function notifyRaiseOnce(deps, lane, at) {
  const cwd = lane && lane.placement && lane.placement.workspace && lane.placement.workspace.path
    ? String(lane.placement.workspace.path) : '';
  const target = String((lane && lane.ctmSessionId) || '');
  if (!cwd || !target) return false;
  let marker;
  try {
    marker = await readLaneMarker(cwd);
  } catch (error) {
    // REPORT: a lane whose marker cannot be read is simply not (yet) a raised lane; nothing is lost.
    console.warn(`[program-report] review-level notice: lane marker unreadable for ${lane && lane.ticketId}: ${error && error.message}`);
    return false;
  }
  const raisedAt = marker && nonEmpty(marker.raisedAt) ? String(marker.raisedAt) : '';
  if (!raisedAt) return false; // not a raised lane
  const notifiedAt = marker && nonEmpty(marker.raisedNotifiedAt) ? String(marker.raisedNotifiedAt) : '';
  if (notifiedAt === raisedAt) return false; // this raise was already announced
  const level = nonEmpty(marker.reviewLevel) ? String(marker.reviewLevel) : 'a higher level';
  const from = nonEmpty(marker.raisedFrom) ? String(marker.raisedFrom) : 'a lower level';
  const paths = (Array.isArray(marker.raisedBy) ? marker.raisedBy : []).filter((p) => nonEmpty(p)).map((p) => String(p));
  const named = paths.slice(0, 5);
  const text = `Your review level was raised to ${level} (from ${from})`
    + `${named.length ? ` by ${named.join(', ')}` : ''}`
    + `${paths.length > named.length ? ` (+${paths.length - named.length} more)` : ''}`
    + '. The work stays; land submit refuses until the new level\'s review receipts cover the tip.';
  try {
    const { patchLaneMarker } = require('./lane-marker');
    const payload = { text };
    if (deps.router && typeof deps.router.enqueue === 'function') {
      await deps.router.enqueue({ programId: lane.programId, target, kind: 'lane.message', payload });
    } else {
      const atMs = Date.parse(at);
      const stamp = Number.isFinite(atMs) ? atMs : Date.now();
      await deps.mutate('programEventEnqueue', {
        programId: lane.programId,
        targetCtmSessionId: target,
        kind: 'lane.message',
        payloadJson: JSON.stringify(payload),
        nextRetryAtMs: stamp,
        createdAtMs: stamp,
      });
    }
    // Record the notice AFTER the enqueue, through the marker writer, so a failed enqueue re-arms it.
    await patchLaneMarker({ worktreePath: cwd, patch: { raisedNotifiedAt: raisedAt } });
    return true;
  } catch (error) {
    // REPORT: the notice is best effort — the next report boundary re-derives the same raise.
    console.warn(`[program-report] review-level notice failed for ${lane && lane.ticketId}: ${error && error.message}`);
    return false;
  }
}

/**
 * The derived evidence record for a `ready` report — the one fact
 * (whether a machine can check it) computed from state CTM already owns. Extracted from recordReport so
 * that function stays inside its own-line budget (tools/function-size-lint.js). The readers are thunks
 * so a flag-off report reads nothing.
 */
function readyEvidenceOf(lane, written, db, deps) {
  const laneForEvidence = { ...lane, waitingOn: written.state === 'waiting' ? written.waitingOn : null };
  const evidence = laneEvidence(laneForEvidence, [written, ...latestReports(db, lane.ticketId, 4)], evidenceReadersOf(deps));
  return { evidence, unverifiedReady: evidence.unverified_ready === true };
}

/**
 * Does this push already have a covering grant? Asked through the push guard's OWN
 * non-consuming matcher, so "covered here" and "the guard would allow it" can never disagree. An
 * unreadable grant table is "not covered", reported by the reader itself.
 */
function pushAlreadyCovered(deps, lane, push, at) {
  return pushCoveredByGrant({
    db: deps.db, programId: lane.programId, remoteUrl: push.remote_url, ref: push.ref, sha: push.sha,
    now: Date.parse(at),
  }).covered === true;
}

/**
 * A `ready` report
 * carrying a push files (or reuses, keyed on the store's own (source_ticket_id, source_ref)) ONE
 * `push` follow-up. The follow-up carries needs_owner ONLY when no grant covers the push — a
 * covered push opens no owner question and shows no card, while the follow-up stays as the EM's/LT's
 * own item. The SAME
 * is true of a push the report itself routes through the merge queue — a non-empty `landing_job_id`
 * drops the flag whatever a grant says, because the integration happens in the landing queue. The
 * report is already committed, so a failure here is REPORTED and never changes this route's answer.
 * With the flag off, nothing is filed.
 * Extracted from recordReport so that function stays inside its own-line budget.
 * @param {string|null} [landingJobId] the ready report's own landing job: non-empty ⇒ it lands
 *   through the merge queue, so nobody needs to act; a grant is then irrelevant.
 */
async function fileReadyPushFollowup(deps, lane, state, push, at, landingJobId) {
  const followups = deps.followups && typeof deps.followups === 'object' ? deps.followups : null;
  if (!(followups && state === 'ready' && push && programFollowupsEnabled())) return;
  try {
    const where = String(push.ref || push.sha);
    await followups.add({
      programId: lane.programId,
      sourceKind: 'lane_ready_push',
      sourceTicketId: lane.ticketId,
      sourceRef: push.sha,
      kind: 'push',
      // A lane slug and a ref are both short, but a hand-written ref can be long: keep it inside
      // followups' own 500-character bound rather than letting the store refuse the whole filing.
      text: `Push ${lane.slug || lane.ticketId} (${where}) once the owner says go.`.slice(0, 500),
      // A push the report itself routes through the landing queue integrates via the merge
      // queue, so the owner has nothing to decide — `landingJobId` alone drops the owner flag, exactly
      // as a covering grant does. Either way no question opens and the follow-up stays the EM's own.
      needsOwner: !(nonEmpty(landingJobId) || pushAlreadyCovered(deps, lane, push, at)),
    });
  } catch (error) {
    console.error('[program-report] could not file the ready-push follow-up:', (error && error.message) || error);
  }
}

/**
 * Record one TL report and return the lane's stage afterwards.
 * @param {{ctmSessionId:string, state:string, summary?:string, waiting_on?:object, question?:string, default?:string, blocking?:boolean, blocking_reason?:string, decision?:object, withdraw_question_ids?:string, landing_job_id?:string, push?:object, ack_criteria?:boolean, criteria?:Array, ack?:string}} input
 * `ack` is the acknowledgement of the EM's typed corrections: ≤ 20 message
 * ids, validated by lib/program/lane-message-kind.js (a malformed value is refused `invalid_request`
 * field `ack`; a well-formed one is honoured through the row-level rule that module documents).
 * @param {{db:object, mutate:Function, now?:Function, ownerMessageAfter?:Function, sessionStatusFor?:Function
 * evidenceReaders?:object}} deps `evidenceReaders` is the reader bag for the derived evidence record
 * (lib/program/lane-evidence.js — `readLandingJob`, `readBranchTip`, `readOnMain`, `readVerifier`, …)
 * every reader optional: unwired, a `ready` still answers `unverified_ready:true` (nothing is
 * checkable) and produces its ONE `lane.evidence` row. Flag off ⇒ no `evidence`/`unverified_ready`
 * keys at all.
 * @returns {Promise<{ticket_id:string, stage:object, report_id:number, question_id?:string|null
 * question_blocking?:boolean, evidence?:object, unverified_ready?:boolean}>}
 */
async function recordReport(input = {}, deps = {}) {
  const db = deps.db;
  if (!db) throw new TypeError('program/report: deps.db is required');
  const mutate = deps.mutate;
  if (typeof mutate !== 'function') throw new TypeError('program/report: deps.mutate is required');
  const now = typeof deps.now === 'function' ? deps.now : (() => new Date());

  const ctmSessionId = String(input.ctmSessionId || '').trim();
  const state = String(input.state || '').trim();
  if (!REPORT_STATES.includes(state)) {
    throw new ProgramError('invalid_state', `Unknown report state: ${state || '(none)'}`, { state });
  }

  const member = ctmSessionId ? getMember(db, ctmSessionId) : null;
  if (!member || member.role !== 'tl' || !member.ticketId) {
    // An ORPHAN — a ticketless TL whose own newest report names a lane that is now
    // bound to another session — is told exactly that, and told the call that puts it back. This is
    // the ONE case that changes: every other shape keeps today's refusal, message and data.
    const rebound = member ? laneReboundFor(db, member) : null;
    if (rebound) {
      throw new ProgramError('lane_rebound',
        `Lane ${rebound.slug} (${rebound.ticket_id}) is now bound to another session (${rebound.bound_ctm_session_id}), so you are no longer its TL. Stop working on it: do not report on it, land its branch, or touch its jobs or worktree. If you should keep it, your EM can make you its TL again with memda_program_adopt { ticket_id: "${rebound.ticket_id}", ctm_session_id: "${member.ctmSessionId}", reason }.`,
        { ctmSessionId, ticket_id: rebound.ticket_id, bound_ctm_session_id: rebound.bound_ctm_session_id });
    }
    throw new ProgramError('not_a_program_session', 'This session is not a program lane (TL).', { ctmSessionId });
  }
  const lane = getLane(db, member.ticketId);
  if (!lane) throw new ProgramError('not_a_program_session', 'This session is not a program lane (TL).', { ctmSessionId, ticket_id: member.ticketId });
  if (lane.ended) throw new ProgramError('lane_ended', 'This lane has ended.', { ticket_id: lane.ticketId });

  // The question contract and the decision, both parsed BEFORE any
  // write so a refused report writes nothing. With the flag OFF none of this validation runs and the
  // report behaves exactly as it did before this change.
  const decisionsOn = tlDecisionsEnabled();
  const waitingOnObject = input.waiting_on && typeof input.waiting_on === 'object' ? input.waiting_on : null;
  // A TL never waits on the OWNER — the EM is the only decider a lane may wait on, and the
  // refusal names the shape it should have used. `owner` stays VALID on already-persisted rows (and on
  // a report that predates this change), which is why only the NEW-wait check is here.
  if (decisionsOn && state === 'waiting' && waitingOnObject && String(waitingOnObject.kind || '') === 'owner') {
    throw new ProgramError('owner_wait_refused', 'A program lane does not wait on the owner. File it with your EM: {question, default} — then wait with {kind:"em", question_id}.', {
      field: 'waiting_on', accepted: WAITING_ON_SHAPES,
    });
  }
  const contract = decisionsOn
    ? parseQuestionContract(input)
    : { question: nonEmpty(input.question) ? String(input.question) : null, defaultChoice: null, blocking: false, blockingReason: null };
  const decision = decisionsOn ? parseDecision(input.decision) : null;

  let waitingOn = input.waiting_on === undefined ? null : input.waiting_on;
  // A report that names its
  // landing job HAS named a checkable dependency — the common case needs one field the TL
  // already sends, so the shape is inferred rather than refused. An explicit waiting_on always
  // wins: this fills a gap, it never overrides what the caller sent.
  if (state === 'waiting' && waitingOn == null && nonEmpty(input.landing_job_id)) {
    waitingOn = { kind: 'landing_job', id: String(input.landing_job_id) };
  }
  if (state === 'waiting' && !validateWaitingOn(waitingOn)) {
    // A refusal names what a formable wait looks like, so the next report can carry one.
    throw new ProgramError('waiting_on_required', 'A waiting report must name its dependency.', {
      ticket_id: lane.ticketId, accepted: WAITING_ON_SHAPES,
    });
  }

  const at = toIso(now());
  const summary = clampSummary(input.summary);
  const waitingOnJson = waitingOn && typeof waitingOn === 'object' ? JSON.stringify(waitingOn) : null;
  // The READY report's push target. Validated BEFORE the write, so a refused target writes
  // nothing at all (the report, the lane clock and the READY set all stay as they were).
  const push = parsePushTarget(state, input.push);
  if (laneMessageKindEnabled()) assertReportAck(input.ack); // The ONE call into the ack leaf; flag off ⇒ the field is not read at all

  // the dual control — the record is DERIVED from state CTM already
  // owns and asked ONE question: does this `ready` carry anything a machine can check (a landing job it
  // named, a push target, a tip on main)? Computed BEFORE the append because the answer rides the row
  // the append writes; the row being written stands in as the newest report, so the derivation sees
  // exactly the reports the lane will have — never a stale list missing its own hand-in.
  const evidenceOn = laneEvidenceEnabled();
  const landingJobId = nonEmpty(input.landing_job_id) ? String(input.landing_job_id) : null;
  let evidence = null;
  let unverifiedReady = false;

  // The definition of done, PLAYED BACK — the whole
  // duty in ONE pure call (lib/program/lane-criteria.js#criteriaReportState): `ack_criteria` (the lane
  // saying "these are the criteria I am working to"), `criteria:[{id, met, evidence}]` (the ready report
  // mapping each one, `met:null` = unreported), `criteria_unacked` (RECORDED, never refused), and the two
  // report-column values. The readers are thunks so a flag-off report reads nothing.
  const criteriaState = criteriaReportState({
    enabled: doneCriteriaEnabled(),
    priorReportCount: () => latestReports(db, lane.ticketId, 1).length,
    laneCriteria: () => readLaneCriteria(db, lane.ticketId),
    rawCriteria: input.criteria,
    ackCriteria: input.ack_criteria,
  });
  if (evidenceOn && state === 'ready') {
    const ready = readyEvidenceOf(lane, { state, landingJobId, waitingOn, push, at }, db, deps);
    evidence = ready.evidence; unverifiedReady = ready.unverifiedReady;
  }

  const appended = await mutate('programReportAppend', {
    ticketId: lane.ticketId,
    ctmSessionId,
    state,
    summary,
    question: contract.question,
    waitingOnJson,
    landingJobId: nonEmpty(input.landing_job_id) ? String(input.landing_job_id) : null,
    // The store writes this into program_reports.push_json (one JSON payload per row, beside the
    // report's own columns — never a new table). Read back by listReadyPushTargets above.
    pushJson: push === null ? null : JSON.stringify(push),
    // A `ready` whose evidence record is EMPTY is recorded on its own row
    // program_reports.unverified_ready, the ensure-only column the store's append writes when it is
    // present (see lib/storage/program-store.js#programReportAppend): the
    // migration that adds the column is outside this change's file set.
    unverifiedReady,
    // The TL's own decision, recorded on the report row (program_reports.decision_json
    // the ensure-only column lib/migrations/v68-program-questions.js reconciles). Recorded only —
    // it never wakes the EM and never blocks.
    decisionJson: decision === null ? null : JSON.stringify(decision),
    // The report's two definition-of-done columns, riding the SAME append
    // args object as every other report field — `criteria_json` (`[{id, met, evidence}]`, null when this
    // report mapped none) and `criteria_ack` (1 only on a report that played the criteria back, on the
    // FIRST report). With the flag off both are `undefined` — absent args, never null.
    criteriaJson: criteriaState.criteriaJson,
    criteriaAck: criteriaState.criteriaAck,
    at,
  });
  const reportId = appended && appended.id ? appended.id : null;

  // The ONE fact, ONCE (the count is asserted, never "≤ 1"). A `ready` the record can
  // vouch for writes nothing here: its evidence is on the lane row (lib/program/board.js#lane.evidence)
  // and rides the EM's next board visit — 'verified' is a RIDE row in the registry for that reason.
  if (unverifiedReady) await enqueueLaneEvidence(deps, lane, evidence, reportId, at);

  // File (or reuse) the ready+push follow-up. The report's OWN
  // `landing_job_id` rides along — a push the merge queue integrates needs no owner decision.
  await fileReadyPushFollowup(deps, lane, state, push, at, landingJobId);
  // The SAME call inserts the ledger row, so a question that woke the EM is already
  // in the ledger the EM's answer tool reads. The due time is the `asked_at + LANE_QUESTION_EM_MS`.
  let questionId = null;
  if (decisionsOn && contract.question) {
    questionId = `q_${crypto.randomBytes(8).toString('hex')}`;
    await mutate('programQuestionInsert', {
      id: questionId,
      ticketId: lane.ticketId,
      reportId,
      question: contract.question,
      defaultChoice: contract.defaultChoice,
      blocking: contract.blocking,
      blockingReason: contract.blockingReason,
      askedAt: at,
      dueAt: questionDueAt(at),
    });
  }

  // A report may WITHDRAW its own earlier questions (see `withdrawReportQuestions`).
  await withdrawReportQuestions({ db, mutate, lane, rawIds: input.withdraw_question_ids, at });

  const lanePatch = {
    ticketId: lane.ticketId,
    waitingOnJson: state === 'waiting' ? waitingOnJson : null,
    updatedAt: at,
  };
  if (state === 'dropped') lanePatch.endedJson = JSON.stringify({ at, by: 'tl', outcome: 'dropped' });
  await mutate('programLaneUpdate', lanePatch);
  // A `dropped` report is a FIFTH `ended_json` writer (the TL ends its
  // own lane) — so it records the lane-outcome ledger row too, exactly as
  // program-ops.js#laneEnd/releaseLane do. Idempotent (upsert on ticket_id); never fails the report.
  if (state === 'dropped') await recordLaneOutcome(lane.ticketId, { ...deps, db });

  const updated = getLane(db, lane.ticketId) || lane;
  const reports = latestReports(db, lane.ticketId, 5);
  // The stage reads the LEDGER for a question report, so a non-blocking question leaves the lane
  // `working` while a blocking one holds it at `person/answer`.
  const hasOpenBlocking = () => listOpenQuestions(db, { ticketId: lane.ticketId }).some((row) => row.blocking === true);
  const stage = computeLaneStage(
    updated,
    reports,
    typeof deps.ownerMessageAfter === 'function' ? deps.ownerMessageAfter : (() => false),
    typeof deps.sessionStatusFor === 'function' ? deps.sessionStatusFor(ctmSessionId) : null,
    null,
    decisionsOn ? hasOpenBlocking : null,
  );

  // See the hooks above; one statement each (budget).
  await requestFinalReviewOnReadyReport(deps, lane, state, ctmSessionId);
  await notifyRaiseOnce(deps, lane, at);
  return {
    ticket_id: lane.ticketId,
    stage,
    report_id: reportId,
    question_id: questionId,
    question_blocking: questionId ? contract.blocking : null,
    // The third read-back, and ONLY with the flag on (flag off ⇒ today's object, byte for
    // byte — no `evidence`, no `unverified_ready`, no row anywhere).
    ...(evidenceOn && state === 'ready' ? { evidence, unverified_ready: unverifiedReady } : {}),
    // The definition-of-done read-back, again flag-gated: how many criteria this report
    // mapped, and — on a lane that HAS criteria — whether its first report failed to play them back.
    // `{}` with the flag off, so a caller sees exactly today's object.
    ...criteriaState.result,
  };
}

module.exports = {
  recordReport,
  // The DI seam the API layer sets at route-registration time.
  configureFinalReviewDoor,
  // The hook itself, exported so a test can drive it without the API layer.
  requestFinalReviewOnReadyReport,
  // The once-per-raise lane notice, exported so a test can drive it directly.
  notifyRaiseOnce,
  listReadyPushTargets,
  parsePushTarget,
  // The same parser behind the board's evidence reader — one rule for "is this
  // stored row a push target", so a lane that declared one never reads `unverified_ready` on the board.
  pushTargetOfRow,
  REPORT_STATES,
  SUMMARY_MAX,
  TRUNCATION_MARKER,
  PUSH_COLUMN,
  clampSummary,
  parseQuestionContract,
  parseDecision,
  questionDueAt,
  BLOCKING_REASONS,
  OWNER_TIER_RE,
  LANE_QUESTION_EM_MS,
};
