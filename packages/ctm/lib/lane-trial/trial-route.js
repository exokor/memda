'use strict';

// The lane
// TRIAL control door — `POST /api/programs/:programId/trial` (EM only). `start` opens the program's
// two-arm trial, `status` reads it, `resume` re-activates a paused one against the owner's own words,
// `end` closes it.
//
// The behaviour lives HERE (not in lib/api/programs/parts/02-handle-post.js, which is at its 1 500-line
// ceiling): the parts file delegates through lib/api/programs/init/01.js, the module that owns the route
// row. Every input is injected (`deps.db`, clock, id factory, the flag reader, the owner-words evidence
// reader), so the whole door is unit-tested on an in-memory handle without a port or a router.

const crypto = require('crypto');

const { ProgramError } = require('../program/staffing');
const { getProgram, getMember, activeRulings } = require('../program/store-read');
const { matchOwnerWordsRow, normalizeQuoteText } = require('../program/owner-words-match');
const { overridePhrases, quoteNamesOverride } = require('../session-create/delegate-override-basis');
const { boolFlag } = require('../env-flags');
const store = require('./store');

const ACTIONS = Object.freeze(['start', 'status', 'resume', 'end']);
const ALLOCATIONS = Object.freeze(['alternate', 'efron']);
const TARGET_MIN = 2;
const TARGET_MAX = 200;
const DEFAULT_TARGET_PER_ARM = 20;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

/** The trial as the EM reads it. `counts` rides only on `status`. */
function trialJson(trial, counts = null) {
  if (!trial) return null;
  const out = {
    id: trial.id,
    state: trial.state,
    arm_b_model: trial.armBModel,
    reviewer_model: trial.reviewerModel,
    reviewer_route: trial.reviewerRoute,
    basis_ruling_id: trial.basisRulingId,
    allocation: trial.allocation,
    target_per_arm: trial.targetPerArm,
    pause: trial.pauseJson ? safeJson(trial.pauseJson) : null,
  };
  if (counts) out.counts = { A: { enrolled: counts.A }, B: { enrolled: counts.B } };
  return out;
}

/** A stored pause note, parsed; an unparsable one is returned as its raw string (never dropped). */
function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return String(text); // expected: a pause note is best-effort display state, never load-bearing
  }
}

/**
 * The owner write, or a coded refusal. The serving process holds no write handle: every trial write runs
 * inside the DB-owner worker through the injected `laneTrialMutate` (op names from
 * lib/storage/lane-trial-store.js). A caller that wired the route without one gets `store_unavailable`,
 * never a direct write on its read handle.
 */
function trialMutate(deps, op, args) {
  const write = deps.laneTrialMutate;
  if (typeof write !== 'function') {
    throw refuse('store_unavailable', 'The lane-trial owner store is not available on this server.', { op });
  }
  return write(op, args);
}

/** The EM's own session-created floor for the owner-words window; '' when unreadable. */
function sinceIsoFor(db, emSessionId) {
  try {
    const row = db.prepare('SELECT created_at FROM ctm_sessions WHERE id = ?').get(String(emSessionId));
    return row && row.created_at ? String(row.created_at) : '';
  } catch {
    // expected: a test handle (or a CTM without ctm_sessions) has no such table — the reader then
    // answers over the whole retained window rather than refusing.
    return '';
  }
}

/** `start`: validate, refuse on a bad basis ruling, then insert one `active` row. */
function startTrial({ programId, body }, deps) {
  const db = deps.db;
  const now = deps.now();
  const armBModel = nonEmptyString(body.arm_b_model) ? String(body.arm_b_model).trim() : '';
  const reviewerModel = nonEmptyString(body.reviewer_model) ? String(body.reviewer_model).trim() : '';
  const reviewerRoute = nonEmptyString(body.reviewer_route) ? String(body.reviewer_route).trim() : '';
  const basisRulingId = nonEmptyString(body.basis_ruling_id) ? String(body.basis_ruling_id).trim() : '';
  if (!armBModel || !reviewerModel || !reviewerRoute || !basisRulingId) {
    throw refuse('invalid_request', 'start needs arm_b_model, reviewer_model, reviewer_route and basis_ruling_id (non-empty strings).', { field: 'body' });
  }
  const allocation = body.allocation === undefined ? 'efron' : String(body.allocation);
  if (!ALLOCATIONS.includes(allocation)) {
    throw refuse('invalid_request', `allocation must be one of ${ALLOCATIONS.join(', ')}.`, { field: 'allocation' });
  }
  let targetPerArm = body.target_per_arm === undefined || body.target_per_arm === null ? DEFAULT_TARGET_PER_ARM : Number(body.target_per_arm);
  if (!Number.isInteger(targetPerArm) || targetPerArm < TARGET_MIN || targetPerArm > TARGET_MAX) {
    throw refuse('invalid_request', `target_per_arm must be an integer in ${TARGET_MIN}..${TARGET_MAX}.`, { field: 'target_per_arm' });
  }
  if (store.readLiveTrial(db, programId)) {
    throw refuse('trial_exists', 'This program already has a live trial.', { program_id: programId });
  }
  const ruling = activeRulings(db, [programId, 'global']).find((row) => row.id === basisRulingId);
  if (!ruling) {
    throw refuse('ruling_not_active', `No active ruling ${basisRulingId} in scope for this program.`, { basis_ruling_id: basisRulingId });
  }
  const namesReviewer = quoteNamesOverride(
    ruling.textVerbatim,
    overridePhrases({ model: reviewerModel, route: reviewerRoute }),
  );
  if (!namesReviewer) {
    throw refuse('ruling_does_not_name_reviewer', 'The basis ruling does not name the reviewer model/route.', { basis_ruling_id: basisRulingId });
  }
  const row = {
    id: deps.newTrialId ? deps.newTrialId() : `trl_${crypto.randomBytes(8).toString('hex')}`,
    programId,
    title: nonEmptyString(body.title) ? String(body.title).trim() : `Trial: ${reviewerModel}`,
    armBModel,
    reviewerModel,
    reviewerRoute,
    basisRulingId,
    allocation,
    targetPerArm,
    state: 'active',
    pauseJson: null,
    createdAt: now,
    updatedAt: now,
  };
  const inserted = trialMutate(deps, 'trialInsert', row);
  return { ok: true, trial: trialJson(inserted) };
}

/** `status` — the live trial with its per-arm counts, or `no_trial`. */
function statusTrial({ programId }, deps) {
  const db = deps.db;
  const trial = store.readLiveTrial(db, programId);
  if (!trial) return { ok: true, code: 'no_trial', trial: null };
  return { ok: true, trial: trialJson(trial, store.countEnrollments(db, trial.id)) };
}

/** `resume` — paused → active, gated on the owner's own words over the EM's evidence. */
async function resumeTrial({ programId, program, body }, deps) {
  const db = deps.db;
  const trial = store.readLiveTrial(db, programId);
  if (!trial) throw refuse('no_trial', 'This program has no live trial.', { program_id: programId });
  if (trial.state !== 'paused') throw refuse('trial_not_paused', 'Only a paused trial can be resumed.', { state: trial.state });
  const ownerSaid = nonEmptyString(body.owner_said) ? String(body.owner_said).trim() : '';
  if (!ownerSaid) throw refuse('invalid_request', 'resume needs owner_said (the owner\'s own words).', { field: 'owner_said' });
  const emSessionId = String((program && program.emCtmSessionId) || '');
  const reader = typeof deps.ownerEvidence === 'function' ? deps.ownerEvidence : null;
  let verified = false;
  if (reader && emSessionId) {
    const evidence = await reader(emSessionId, deps.sinceIso || sinceIsoFor(db, emSessionId), programId);
    const match = matchOwnerWordsRow({
      transcriptRows: evidence && evidence.transcriptRows,
      programmaticSubmissions: evidence && evidence.programmaticSubmissions,
      quoteNorm: normalizeQuoteText(ownerSaid),
    });
    verified = !!match.ok;
  }
  if (!verified) {
    throw refuse('owner_said_not_verified', "The owner's words could not be verified against the EM session's retained owner prompts.", { field: 'owner_said' });
  }
  const updated = trialMutate(deps, 'trialUpdateState', { id: trial.id, state: 'active', pauseJson: null, updatedAt: deps.now() });
  return { ok: true, trial: trialJson(updated) };
}

/** `end` — the live trial moves to `ended`. */
function endTrial({ programId }, deps) {
  const db = deps.db;
  const trial = store.readLiveTrial(db, programId);
  if (!trial) throw refuse('no_trial', 'This program has no live trial.', { program_id: programId });
  const updated = trialMutate(deps, 'trialUpdateState', { id: trial.id, state: 'ended', pauseJson: null, updatedAt: deps.now() });
  return { ok: true, trial: trialJson(updated) };
}

/**
 * The trial door's whole behaviour, DI'd for a unit test: EM check, then the action.
 *
 * @param {{programId:string, callerSessionId:string, action:string, body?:object}} args
 * @param {{db:object, now?:Function, flag?:Function, newTrialId?:Function, ownerEvidence?:Function,
 *   sinceIso?:string}} deps
 * @returns {Promise<object>} the response payload
 * @throws {ProgramError} not_em | program_unknown | trial_disabled | invalid_request | trial_exists |
 *   ruling_not_active | ruling_does_not_name_reviewer | trial_not_paused | no_trial | owner_said_not_verified
 */
async function runTrialAction(args = {}, deps = {}) {
  const db = deps.db;
  const programId = String(args.programId || '').trim();
  const callerSessionId = String(args.callerSessionId || '').trim();
  const action = String(args.action || '').trim();
  const body = args.body && typeof args.body === 'object' ? args.body : {};
  const now = typeof deps.now === 'function' ? deps.now : (() => new Date().toISOString());
  const resolved = { ...deps, db, now };

  // 1. the caller is THIS program's EM, and nobody else — the same check the lane create door makes.
  const member = callerSessionId ? getMember(db, callerSessionId) : null;
  if (!member || member.role !== 'em' || member.programId !== programId) {
    throw refuse('not_em', 'Only the program\'s EM session may control its trial.', { program_id: programId });
  }
  const program = getProgram(db, programId);
  if (!program) throw refuse('program_unknown', `No program ${programId}.`, { program_id: programId });
  if (!ACTIONS.includes(action)) {
    throw refuse('invalid_request', `action must be one of ${ACTIONS.join(', ')}.`, { field: 'action' });
  }
  const flagOn = typeof deps.flag === 'function' ? !!deps.flag() : boolFlag('CTM_LANE_TRIAL', true);
  if (!flagOn) throw refuse('trial_disabled', 'The lane trial feature is off (CTM_LANE_TRIAL=0).', {});

  if (action === 'start') return startTrial({ programId, body }, resolved);
  if (action === 'status') return statusTrial({ programId }, resolved);
  if (action === 'resume') return resumeTrial({ programId, program, body }, resolved);
  return endTrial({ programId }, resolved);
}

/** A trial refusal -> its HTTP status: 403 not EM, 404 unknown program, 400 malformed, else a conflict. */
function trialRefusalStatus(code) {
  switch (code) {
    case 'not_em': return 403;
    case 'program_unknown': return 404;
    case 'invalid_request': return 400;
    default: return 409; // trial_disabled | trial_exists | ruling_not_active | ruling_does_not_name_reviewer | trial_not_paused | no_trial | owner_said_not_verified
  }
}

module.exports = {
  runTrialAction, trialRefusalStatus, trialJson,
  ACTIONS, ALLOCATIONS, TARGET_MIN, TARGET_MAX, DEFAULT_TARGET_PER_ARM,
};
