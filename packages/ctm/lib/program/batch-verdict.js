'use strict';

// What a program BATCH does once its ONE gate has spoken.
//
// ONE GATE, and its PASS is a LANDING. The batch commit's pre-commit hook is the batch's one
// full gate (it runs on the exact staged tree) and its PASS is the proof, so a PASS here is not
// another gate: it is exactly one `land submit --priority urgent`, which lands the proven tip on the
// queue's existing fast path, alone (lib/landing/batch-runner.js:35-76 — `fastPathApplies`
// answers "proven or cached" and the window drops to 1, so the tip is never a batch member and never
// re-gated). That is the rule: one urgent submit, no second gate.
//
// THE SAME RULE GOVERNS A RE-GATE ROUND. Ejecting the one implicated
// member leaves a remainder, and the round's own re-integration commit IS that remainder's gate
// — so a round that PASSES has nothing left to prove and takes the batch's ONE submit,
// through the SAME `submitOnPass` (exactly one submit per batch; the landing write is idempotent, so a
// replayed verdict spends nothing). Only the FIRST verdict and the eject-and-regate round can land: a
// BISECT round's PASS is evidence about where the culprit is NOT (its whole point is the narrowing
// property — "a half that PASSes cannot hold the culprit"), so treating it as a landing would land a
// tree the batch's gate never accepted, and the pinned flake rule ("every split passed" is
// `flake_suspected`, nothing quarantined) depends on those PASSes staying evidence.
//
// ON FAIL: ATTRIBUTE, EJECT ONE, RE-GATE ONCE; THEN BISECT. Eject the attributed member
// BEFORE bisecting (Prow drops one PR; most failed batches had an isolable culprit, and a gate is
// expensive), so blind halving is the fallback, not the first move. A second
// failure, or an ambiguous one (0 or ≥2 members implicated), bisects: halve the remaining members
// and gate one half per round, at most ⌈log₂ n⌉ further gates (bors). A batch whose every split
// passes is a FLAKE — `failed` / `flake_suspected`, with a pointer to the deflake rule, and NOTHING
// is ever skipped or quarantined automatically (AGENTS.md §"Test hygiene": "pre-existing" is a
// diagnosis, never an exemption).
//
// LANE WAKES go through one `lane.stage`-style program event, enqueued exactly the way
// lib/program/escalation.js and lib/program/batch-integrate.js enqueue theirs (the router when it is
// wired, the store otherwise), carrying the failing test names this module was given.
//
// `attribute` and
// the pure helpers it needs now live in lib/landing/attribute.js — the ONE implementation the landing
// side (lib/landing/batch-runner.js) and this module share. Their contract (the selection shapes, the
// member shapes and "ambiguous is `[]`") is documented at the top of that file; this module requires
// them and re-exports `attribute` plus the helpers its own unit tier already imported, so no caller or
// test changes.
//
// THE DEPENDENCY CONTRACT (like the integrator, every step is an INJECTED async dep so the unit
// tier runs on fakes — no repository, no gate, no landing, no port):
//   deps.db, deps.mutate    the program store surface (the batch ops already landed) — REQUIRED
//   deps.submitLanding({ batchId, programId, tip, priority, reason }) -> { job_id } | 'job id' | null
//       The ONE urgent landing submit on PASS. REQUIRED for a PASS verdict.
//   deps.reintegrate(batchId, { members, reason }) -> { verdict:'PASS'|'FAIL', commit_sha, failing_files }
//       Re-integrates a member SUBSET (the integrator) and reports the round's verdict. MUST NOT
//       THROW for a gate refusal — a refused commit is the answer, exactly like `deps.mergeMember`
//       (same call the bisect rounds and the one eject-and-regate re-gate use). REQUIRED for FAIL.
//       a round runs on a batch the integrator already put in `gating`, which is why the
//       PRODUCTION wiring is the ONE caller of `integrate(..., { reintegrate: true })`; a round that
//       fails closed (no commit) is a FAIL verdict, never a PASS with a null sha.
//   deps.gate(batchId, { members, integration }) -> { verdict, failing_files }        (optional)
//       The round's gate, when a caller scripts verdicts independently. Absent, the round's verdict
//       is the re-integration's own answer.
//   deps.deleteBatchRef({ ref, repoRoot? }) -> void                                  (optional)
//       The ref a batch's proven tip was published under (lib/program/batch-integrate.js (h))
//       dies with the batch, so refs never accumulate. Wired here to `failed` (failBatch);
//       lib/program/batch-loop.js owns the other terminal transition — when the landing JOB lands, the
//       batch and its live members become `landed` and THAT writer deletes the ref too (through the
//       `deleteBatchRef` this module's production deps expose), so both ends of a batch's life drop it.
//   deps.router.enqueue({ programId, target, kind, payload })                         (optional)
//   deps.now                                                                          (optional)

const path = require('node:path');

const { ProgramError } = require('./staffing');
const { getBatch, listBatchMembers, getLane } = require('./store-read');
// The culprit attribution, shared with the landing side. `attribute` is
// re-exported below, so the unit tier and every existing caller keep asking this module.
const { attribute, isObject, nonEmptyString, filesOf, samePath, selectionRows, pathsByTest, memberEntries } = require('../landing/attribute');

// The batch lands as a NORMAL queue job; `urgent` is what the fast path wants (a
// proven tip is never re-gated — lib/landing/batch-runner.js:35-76).
const LANDING_PRIORITY = 'urgent';
const LANDING_REASON = 'program batch gate PASS (the batch commit hook is the one full gate)';

// AGENTS.md §"Test hygiene": a flaky test is quarantined WITH evidence, never skipped, and a human
// decides. This module never writes the ledger, so the pointer is data, not an action.
const DEFLAKE = Object.freeze({
  rule: 'AGENTS.md §"Test hygiene" — a flaky test is quarantined with evidence, never skipped',
  command: 'bash tools/deflake.sh <file> [n=10]',
  ledger: 'packages/ctm/tests/quarantine.json',
  auto_quarantined: false,
});

const DECISIONS = Object.freeze({
  SUBMIT: 'submit',
  EJECT_AND_REGATE: 'eject_and_regate',
  BISECT: 'bisect',
  FAILED: 'failed',
});

// The member states that are still IN the batch: what is left after the integrator marked the merged ones and
// this module marked the ejected ones. ("pending" = handed in, not yet integrated.)
const LIVE_MEMBER_STATES = Object.freeze(['pending', 'merged']);

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function requireStore(deps) {
  if (!deps || !deps.db) throw new TypeError('program/batch-verdict: deps.db is required');
  if (typeof deps.mutate !== 'function') throw new TypeError('program/batch-verdict: deps.mutate is required');
}

function requireDep(deps, name) {
  if (typeof deps[name] !== 'function') throw new TypeError(`program/batch-verdict: deps.${name} is required`);
  return deps[name];
}

function nowMsOf(deps) {
  if (typeof deps.now !== 'function') return Date.now();
  const value = deps.now();
  if (value instanceof Date) return value.getTime();
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : Date.now();
}

function toIso(ms) {
  const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

// The `attribute` helper and its pure siblings live in lib/landing/attribute.js (required above).

// --- the batch's own bookkeeping ------------------------------------------------------------------

/** The members still in the batch, in hand-in order (listBatchMembers is rowid-ordered). */
function liveMembers(deps, batchId) {
  return listBatchMembers(deps.db, batchId).filter((member) => LIVE_MEMBER_STATES.includes(member.state));
}

function mergedEvidence(row, patch) {
  const prior = isObject(row.evidence) ? row.evidence : {};
  return { ...prior, ...patch };
}

/** The cumulative counters: how many gates and re-integrations this batch has spent. */
function budgetOf(row) {
  const prior = isObject(row.evidence) && isObject(row.evidence.gate_budget) ? row.evidence.gate_budget : {};
  return {
    total_gates: Number.isFinite(Number(prior.total_gates)) ? Math.trunc(Number(prior.total_gates)) : 0,
    total_reintegrations: Number.isFinite(Number(prior.total_reintegrations)) ? Math.trunc(Number(prior.total_reintegrations)) : 0,
  };
}

function roundEntry(members, verdict, at, failingFiles) {
  return { members: filesOf(members), verdict: String(verdict).toUpperCase(), failing_files: filesOf(failingFiles), at: toIso(at) };
}

function landingJobIdOf(submitted) {
  if (nonEmptyString(submitted)) return String(submitted).trim();
  if (!isObject(submitted)) return null;
  for (const key of ['job_id', 'jobId', 'id']) if (nonEmptyString(submitted[key])) return String(submitted[key]).trim();
  return null;
}

/** One `lane.stage`-style event to the WOKEN LANE carrying the failing test names. */
async function wakeLane(deps, row, member, failingFiles, reason) {
  const lane = getLane(deps.db, member.ticketId);
  const payload = {
    reason,
    batch_id: row.id,
    lane: lane && lane.slug ? String(lane.slug) : member.ticketId,
    branch: member.branch,
    failing_files: filesOf(failingFiles),
  };
  const target = lane && nonEmptyString(lane.ctmSessionId) ? String(lane.ctmSessionId) : '';
  try {
    if (deps.router && typeof deps.router.enqueue === 'function') {
      await deps.router.enqueue({ programId: row.programId, target, kind: 'lane.stage', payload });
      return;
    }
    const at = nowMsOf(deps);
    await deps.mutate('programEventEnqueue', {
      programId: row.programId,
      targetCtmSessionId: target,
      kind: 'lane.stage',
      payloadJson: JSON.stringify(payload),
      nextRetryAtMs: at,
      createdAtMs: at,
    });
  } catch (error) {
    // REPORT: the ejection itself is already in the batch rows; a refused enqueue must not undo it
    // (the disposition lib/program/escalation.js#enqueueStageEvent and batch-integrate.js use).
    console.error('[program-verdict] lane wake enqueue failed:', (error && error.message) || error);
  }
}

/** Eject ONE member (state + `eject_reason`) and wake its lane with the failing test names. */
async function ejectMember(deps, row, member, failingFiles, reason) {
  const ejectReason = { reason, failingFiles: filesOf(failingFiles) };
  await deps.mutate('programBatchMemberSetState', {
    batchId: row.id, ticketId: member.ticketId, state: 'ejected', ejectReason: JSON.stringify(ejectReason),
  });
  await wakeLane(deps, row, member, failingFiles, reason);
  return ejectReason;
}

/**
 * The batch ref name the integrator publishes (`batch-integrate.js#batchRefName`), so the
 * two halves of the seam cannot drift. Required lazily by fixed literal, the same way `reintegrate`
 * reaches the integrator: a caller that never touches a batch ref never loads the module.
 */
function batchRefNameOf(batchId) {
  return require('./batch-integrate').batchRefName(batchId);
}

/** The full ref spec (`refs/heads/program-batch/<id>`) a batch's tip is published under. */
function batchRefSpecOf(batchId) {
  return require('./batch-integrate').batchRefSpec(batchId);
}

/**
 * The branch a batch's proof must be landed from, read off the batch ROW: the ref the
 * integrator published and recorded (`evidence.batch_ref`), else the name it publishes under — so the
 * PASS submit needs no branch from its caller (one unconditional submit). Never invented: the
 * fallback is exactly the name `batch-integrate.js#batchRefName` writes, which is why it is asked for
 * there rather than spelled again here.
 * @param {object} row a batch row (lib/program/store-read.js#getBatch)
 * @returns {string} a local branch name (`program-batch/<batchId>`)
 */
function batchBranchOfRow(row) {
  if (!isObject(row)) return '';
  const recorded = isObject(row.evidence) && nonEmptyString(row.evidence.batch_ref)
    ? String(row.evidence.batch_ref).trim()
    : '';
  return recorded || batchRefNameOf(row.id);
}

/**
 * The same answer when only the store and a batch id are in hand — the PRODUCTION default for
 * `deps.branchFor` (a caller of `submitLanding` that names no branch itself).
 * @param {{db?:object}} store the program store surface
 * @param {string} batchId
 * @returns {string} a local branch name (`program-batch/<batchId>`)
 */
function batchBranchFor(store, batchId) {
  const id = String(batchId === undefined || batchId === null ? '' : batchId).trim();
  const db = isObject(store) && store.db ? store.db : null;
  const row = db && id ? getBatch(db, id) : null;
  return row ? batchBranchOfRow(row) : batchRefNameOf(id);
}

/** Best-effort ref removal on `failed`; a ref nobody could delete never changes the state. */
async function deleteBatchRefQuietly(deps, batchId) {
  if (typeof deps.deleteBatchRef !== 'function') return;
  try {
    await deps.deleteBatchRef({ repoRoot: deps.repoRoot, ref: batchRefSpecOf(batchId) });
  } catch (error) {
    // REPORT: the batch is already `failed`; the stale ref is `git update-ref -d`'s to remove later.
    console.error('[program-verdict] could not delete the batch ref:', (error && error.message) || error);
  }
}

/** The one fail-closed exit of this module: the batch is `failed` with its evidence and its reason. */
async function failBatch(deps, row, reason, extra = {}) {
  const at = nowMsOf(deps);
  const evidence = mergedEvidence(row, { verdict: 'FAIL', verdict_reason: reason, failed_at: toIso(at), ...extra });
  await deps.mutate('programBatchSetState', {
    id: row.id, state: 'failed', closedReason: reason, evidence, updatedAt: toIso(at),
  });
  // `failed` is terminal for this batch, so its published ref goes with it.
  await deleteBatchRefQuietly(deps, row.id);
  return { decision: DECISIONS.FAILED, reason, state: 'failed' };
}

/** The round's verdict: the caller's gate when wired, else the re-integration's own answer. */
async function gateOf(deps, batchId, input) {
  if (typeof deps.gate === 'function') {
    const answer = await deps.gate(batchId, input);
    return { verdict: String((answer && answer.verdict) || '').toUpperCase(), failing_files: filesOf(answer && answer.failing_files) };
  }
  const integration = isObject(input.integration) ? input.integration : {};
  return { verdict: String(integration.verdict || 'FAIL').toUpperCase(), failing_files: filesOf(integration.failing_files) };
}

function integrationSummary(integration) {
  if (!isObject(integration)) return null;
  return {
    verdict: String(integration.verdict || '').toUpperCase() || null,
    commit_sha: nonEmptyString(integration.commit_sha) ? String(integration.commit_sha) : null,
  };
}

// --- the three answers --------------------------------------------------------------------------

/** PASS: ONE urgent landing submit, state `landing`, `landing_job_id`. Never a 2nd gate. */
async function submitOnPass(row, deps, extraEvidence = {}) {
  const tip = nonEmptyString(row.followupSha) ? row.followupSha : row.commitSha;
  if (!nonEmptyString(tip)) {
    throw refuse('batch_not_integrated', `Batch ${row.id} has no commit to land.`, { batch_id: row.id, state: row.state });
  }
  // Idempotent: a replayed PASS (a retried caller, a re-read verdict) never spends a SECOND landing
  // submit — "exactly one", not "at least one".
  if (row.state === 'landing' || row.state === 'landed') return { decision: DECISIONS.SUBMIT, state: row.state, landing_job_id: row.landingJobId };

  const submitLanding = requireDep(deps, 'submitLanding');
  const submitted = await submitLanding({
    batchId: row.id,
    programId: row.programId,
    tip,
    priority: LANDING_PRIORITY,
    reason: LANDING_REASON,
    // `land submit` resolves the tip from a REF, so the one submit names the branch the
    // integrator published (`evidence.batch_ref`), with the conventional name as the fallback. The
    // CALLER of this handler passes no branch — only the verdict.
    branch: batchBranchOfRow(row),
  });
  const landingJobId = landingJobIdOf(submitted);
  const at = nowMsOf(deps);
  const { total_gates, total_reintegrations } = budgetOf(row);
  await deps.mutate('programBatchSetState', {
    id: row.id,
    state: 'landing',
    landingJobId,
    updatedAt: toIso(at),
    evidence: mergedEvidence(row, {
      verdict: 'PASS',
      verdict_reason: 'gate_passed',
      landing: { job_id: landingJobId, tip, priority: LANDING_PRIORITY, reason: LANDING_REASON, at: toIso(at) },
      gate_budget: { limit: null, used: 0, rounds: [], total_gates, total_reintegrations },
      // A caller that arrived here through a RE-INTEGRATION round (one eject-and-regate,
      // below) carries that round's bookkeeping — the ejection, the round list, the round's own commit
      // — into the SAME evidence object, so landing never erases what the batch spent to get here.
      // Last, so the round's own numbers win over the defaults above.
      ...extraEvidence,
    }),
  });
  return { decision: DECISIONS.SUBMIT, state: 'landing', landing_job_id: landingJobId, tip };
}

/** FIRST FAIL: eject the ONE attributed member, wake its lane, re-gate the rest ONCE. */
async function ejectAndRegate(row, members, ticketId, failingFiles, deps) {
  const reintegrate = requireDep(deps, 'reintegrate');
  const member = members.find((entry) => entry.ticketId === ticketId);
  const rest = members.filter((entry) => entry.ticketId !== ticketId);
  const restIds = rest.map((entry) => entry.ticketId);
  const at = nowMsOf(deps);
  const { total_gates, total_reintegrations } = budgetOf(row);

  const ejectReason = await ejectMember(deps, row, member, failingFiles, 'gate_failed');
  // The ONE re-gate of the remainder. In production this is the integrator, whose batch
  // commit runs the single pre-commit hook — so the re-gate and the re-integration are one act, and
  // the round's verdict is that integration's own answer, or the caller's scripted `deps.gate`,
  // exactly as every bisect round reads it.
  const integration = await reintegrate(row.id, { members: restIds, reason: 'gate_failed' });
  const verdict = await gateOf(deps, row.id, { members: restIds, integration });
  const passedRound = verdict.verdict === 'PASS';
  const roundEvidence = {
    gate_budget: {
      limit: 1,
      used: 1,
      rounds: [roundEntry(restIds, verdict.verdict, at, verdict.failing_files)],
      total_gates: total_gates + 1,
      total_reintegrations: total_reintegrations + 1,
    },
    ejections: [...(isObject(row.evidence) && Array.isArray(row.evidence.ejections) ? row.evidence.ejections : []),
      { ticket_id: ticketId, reason: ejectReason, at: toIso(at) }],
    reintegration: integrationSummary(integration),
  };
  await deps.mutate('programBatchSetState', {
    id: row.id,
    // The remainder is back under its own gate: the re-integration above left it `gating`, and this
    // write keeps that truth while it bumps the attempt counter. A PASSED round is overwritten by the
    // landing write below — the row's last word is the transition it actually ended in.
    state: 'gating',
    attempt: Number.isFinite(Number(row.attempt)) ? Math.trunc(Number(row.attempt)) + 1 : 1,
    updatedAt: toIso(at),
    evidence: mergedEvidence(row, {
      verdict: passedRound ? 'PASS' : 'FAIL',
      verdict_reason: passedRound ? 'gate_passed' : 'gate_failed',
      ...roundEvidence,
    }),
  });
  // A PASSED RE-GATE ROUND LANDS. Ejecting the one implicated
  // member leaves a remainder the round then PROVED — its batch commit's pre-commit hook is that
  // round's gate, so there is nothing left to gate and the batch's new tip takes the ONE urgent
  // submit, exactly as a first-pass gate would. `submitOnPass` is idempotent, so "exactly one
  // submit per batch" survives a replayed verdict; the round's bookkeeping rides along (extraEvidence),
  // and the round's own commit/follow-up shas are the tip the integrator published and re-pointed the
  // batch ref at. A FAILED round keeps the earlier answer: recorded, row `gating`, a second FAIL
  // bisects.
  if (passedRound) {
    const settled = getBatch(deps.db, row.id) || row;
    const landed = await submitOnPass(settled, deps, roundEvidence);
    return { ...landed, decision: DECISIONS.SUBMIT, ejected: ticketId, remaining: restIds };
  }
  return { decision: DECISIONS.EJECT_AND_REGATE, state: 'gating', ejected: ticketId, remaining: restIds };
}

/**
 * BISECT: halve the remaining members, gate ONE half per round, at most ⌈log₂ n⌉ further gates.
 * The narrowing is sound because the batch's own gate FAILED on the whole tree: a half that PASSes
 * cannot hold the culprit, so the other half does. A run in which every split passes never
 * reproduces the failure — that is the flake case, and it ejects nobody.
 */
async function bisect(row, members, failingFiles, implicated, deps) {
  const reintegrate = requireDep(deps, 'reintegrate');
  const at = nowMsOf(deps);
  const { total_gates, total_reintegrations } = budgetOf(row);

  // By elimination: the tree that FAILED holds this one member and nothing else.
  if (members.length === 1) {
    const ejectReason = await ejectMember(deps, row, members[0], failingFiles, 'gate_failed');
    const closed = await failBatch(deps, row, 'gate_failed', {
      implicated,
      gate_budget: { limit: 0, used: 0, rounds: [], total_gates, total_reintegrations },
      ejections: [{ ticket_id: members[0].ticketId, reason: ejectReason, at: toIso(at) }],
    });
    return { ...closed, decision: DECISIONS.BISECT, ejected: members[0].ticketId };
  }

  const limit = Math.ceil(Math.log2(members.length));
  let candidates = members.slice();
  let used = 0;
  let anyFail = false;
  const rounds = [];
  while (candidates.length > 1 && used < limit) {
    const half = candidates.slice(0, Math.ceil(candidates.length / 2));
    const rest = candidates.slice(half.length);
    const ids = half.map((entry) => entry.ticketId);
    used += 1;
    // One gate per round: the half is re-integrated as one combined tree and that
    // integration's own commit hook IS the gate. `deps.gate` may script the verdict instead.
    const integration = await reintegrate(row.id, { members: ids, reason: 'bisect' });
    const verdict = await gateOf(deps, row.id, { members: ids, integration });
    rounds.push(roundEntry(ids, verdict.verdict, nowMsOf(deps), verdict.failing_files));
    if (verdict.verdict === 'FAIL') {
      anyFail = true;
      candidates = half;
    } else {
      candidates = rest;
    }
  }

  const gateBudget = {
    limit, used, rounds, total_gates: total_gates + used, total_reintegrations: total_reintegrations + used,
  };
  if (!anyFail) {
    // EVERY split passed: nothing reproduced, so no member is named. NEVER skip or quarantine — the
    // deflake rule is a human step on evidence (AGENTS.md §"Test hygiene").
    return failBatch(deps, row, 'flake_suspected', {
      deflake: DEFLAKE, gate_budget: gateBudget, implicated, failing_files: filesOf(failingFiles),
    });
  }
  if (candidates.length > 1) {
    // DEFENSIVE, and provably unreachable with a MONOTONE gate: each round keeps at most
    // ceil(n/2) of n, so ceil(log2 n) rounds reach one candidate exactly. It stays because a gate is
    // not contractually monotone (a half whose members' effects interact can FAIL after the culprit
    // half PASSed), and because the answer for a spent budget is `failed`, not a guess.
    return failBatch(deps, row, 'gate_budget_exhausted', {
      gate_budget: gateBudget, remaining: candidates.map((entry) => entry.ticketId),
    });
  }
  const ejectReason = await ejectMember(deps, row, candidates[0], failingFiles, 'gate_failed');
  // The DECISION is `bisect` — that is what this handler did — even though the batch itself is
  // terminal: its gate budget is spent, so it is `failed` and a human re-opens it deliberately.
  const closed = await failBatch(deps, row, 'gate_failed', {
    implicated,
    gate_budget: gateBudget,
    ejections: [{ ticket_id: candidates[0].ticketId, reason: ejectReason, at: toIso(nowMsOf(deps)) }],
  });
  return { ...closed, decision: DECISIONS.BISECT, ejected: candidates[0].ticketId };
}

async function handleFail(row, input, deps) {
  const members = liveMembers(deps, row.id);
  if (!members.length) return failBatch(deps, row, 'no_members', { failing_files: filesOf(input.failingFiles) });
  const failingFiles = filesOf(input.failingFiles);
  const implicated = attribute(input.selection, failingFiles, members);
  const attempt = Number.isFinite(Number(row.attempt)) ? Math.trunc(Number(row.attempt)) : 0;

  // Exactly one member implicated, AND no eject-and-regate spent yet (a SECOND FAIL bisects),
  // AND there is a remainder to re-gate.
  if (implicated.length === 1 && attempt < 1 && members.length > 1) {
    return ejectAndRegate(row, members, implicated[0], failingFiles, deps);
  }
  return bisect(row, members, failingFiles, implicated, deps);
}

/**
 * `onGateVerdict(batchId, { verdict, failingFiles, selection }, deps)` — the WHOLE verdict
 * handling of a failed batch. Returns the decision it took:
 *   'submit'            PASS: one urgent landing submit, state `landing`
 *   'eject_and_regate'  one attributed member ejected, the remainder re-gated once
 *   'bisect'            the failure was ambiguous (or a second one): split, gate a half per round,
 *                       eject the culprit found. The batch itself ends `failed` — the budget is
 *                       spent — but the DECISION was the bisect.
 *   'failed'            terminal without a culprit: `flake_suspected`, or a spent budget.
 *
 * @param {string} batchId
 * @param {{verdict:'PASS'|'FAIL', failingFiles?:string[], selection?:object}} input
 * @param {object} deps see the dependency contract at the top of this file
 */
async function onGateVerdict(batchId, input = {}, deps = {}) {
  const id = String(batchId === undefined || batchId === null ? '' : batchId).trim();
  if (!id) throw refuse('invalid_request', 'onGateVerdict needs a batch id.', { field: 'batch_id' });
  requireStore(deps);
  const row = getBatch(deps.db, id);
  if (!row) throw refuse('batch_unknown', `Unknown program batch ${id}.`, { batch_id: id });
  const verdict = String((input && input.verdict) || '').trim().toUpperCase();
  if (verdict === 'PASS') return submitOnPass(row, deps);
  if (verdict === 'FAIL') return handleFail(row, input || {}, deps);
  throw refuse('invalid_request', 'onGateVerdict needs verdict PASS or FAIL.', { batch_id: id, verdict: verdict || null });
}

// --- the production wiring ------------------------------------------------------------------------
//
// The landing submit and the re-integration, end to end, on CTM's single event loop: async
// time-bounded process calls and no sync spawn (main-thread-lint), with the same `{stdout, stderr}`
// normalization lib/program/batch-integrate.js#runProcess uses (the hermetic preload re-wraps
// child_process.execFile and DROPS util.promisify.custom, so a bare destructuring reads undefined).

const execFileAsync = require('node:util').promisify(require('node:child_process').execFile);
const DEFAULT_SUBMIT_TIMEOUT_MS = 300_000;

async function runProcess(file, args, options) {
  const result = await execFileAsync(file, args, options);
  if (result && typeof result === 'object') {
    return {
      stdout: String(result.stdout === undefined || result.stdout === null ? '' : result.stdout),
      stderr: String(result.stderr === undefined || result.stderr === null ? '' : result.stderr),
    };
  }
  return { stdout: String(result === undefined || result === null ? '' : result), stderr: '' };
}

function finiteMs(value, fallback) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : fallback;
}

/**
 * The failing test files a refused batch commit named, read by the queue's OWN parser
 * (`lib/landing/train.js#failedFilesFromLog`, re-exported at `lib/landing/gate.js:193`), acquired
 * lazily by fixed literal so a payload that never gates never loads lib/landing/. An unreadable log
 * leaves the list empty — then there is no attribution and it bisects, which is the honest answer for a
 * log nobody can read.
 */
function failingFilesFromHookOutput(error, root) {
  const text = [
    error && error.stdout ? String(error.stdout) : '',
    error && error.stderr ? String(error.stderr) : '',
    error && error.message ? String(error.message) : '',
  ].join('\n');
  if (!text.trim()) return [];
  try {
    // `root` (landing-verifier defect) is the VERIFIED repository the refused commit was gated in; the
    // named files are paths inside it, so they are spelled against it, never this code's own tree.
    const parsed = require('../landing/train').failedFilesFromLog(text, { root });
    return Array.isArray(parsed && parsed.tests) ? parsed.tests : [];
  } catch (parseError) {
    // REPORT: the verdict is still FAIL; only the attribution is unknown.
    console.error('[program-verdict] could not read failing files from a hook output:', (parseError && parseError.message) || parseError);
    return [];
  }
}

/**
 * The environment the batch's own `land submit` child runs with — the caller's env (or this
 * process's) plus the program STAMP `CTM_LANDING_PROGRAM` = JSON `{"id": "<programId>"}` when the batch
 * row names a program. lib/landing/publication-hold-cli.js#programFromEnv parses that pair, so a batch
 * job is queued WITH `job.program` even though it runs from the CTM checkout and carries no lane marker.
 * ABSENT when the row names no program, so the child env — and the job record it writes — stays
 * byte-identical to a pre-change submit.
 */
function landSubmitEnv(input) {
  const base = input && input.env && typeof input.env === 'object' ? input.env : process.env;
  const programId = input && nonEmptyString(input.programId) ? String(input.programId).trim() : '';
  if (!programId) return base;
  return { ...base, CTM_LANDING_PROGRAM: JSON.stringify({ id: programId }) };
}

/**
 * One `land submit --priority urgent`. `bin/land.js` exposes NO module-level
 * "submit a tip" API — `cmdSubmit` (`bin/land.js:1044`) owns the target-policy load, the conflict
 * precheck, the job record and the runner spawn — so this is the async execFile path, never a second
 * submit implementation. The tip is the BRANCH's (`bin/land.js:1055 revParse(cwd, branchRef(branch))`);
 * the CLI has no `--tip`, so the caller names the branch whose tip is the batch commit.
 *
 * @param {{repoRoot:string, cwd?:string, branch:string, priority?:string, reason?:string,
 *   env?:object, timeoutMs?:number}} input
 * @returns {Promise<object>} the CLI's own `--json` receipt
 */
async function landSubmit(input = {}) {
  const repoRoot = String(input.repoRoot || process.cwd());
  const branch = nonEmptyString(input.branch) ? String(input.branch).trim() : '';
  if (!branch) {
    throw refuse('landing_branch_missing', 'land submit needs the branch whose tip is the batch commit.', {});
  }
  const args = [
    path.join(repoRoot, 'packages', 'ctm', 'bin', 'land.js'),
    'submit',
    '--branch', branch,
    '--priority', String(input.priority || LANDING_PRIORITY),
    '--reason', String(input.reason || LANDING_REASON),
    '--json',
  ];
  let result = null;
  try {
    result = await runProcess(process.execPath, args, {
      cwd: String(input.cwd || repoRoot),
      timeout: finiteMs(input.timeoutMs, DEFAULT_SUBMIT_TIMEOUT_MS),
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      env: landSubmitEnv(input),
    });
  } catch (error) {
    throw refuse('landing_submit_failed', `land submit failed: ${(error && error.message) || error}`, {
      branch,
      code: typeof error.code === 'number' ? error.code : null,
      tail: String((error && (error.stdout || error.stderr)) || '').slice(-2000),
    });
  }
  const text = String(result.stdout || '').trim();
  const line = text.split('\n').filter(Boolean).pop() || '';
  let receipt = null;
  try {
    receipt = JSON.parse(line);
  } catch (error) {
    throw refuse('landing_submit_unreadable', `land submit printed no JSON receipt for ${branch}.`, { branch, tail: text.slice(-2000) });
  }
  if (receipt && receipt.ok === false) {
    throw refuse('landing_submit_refused', `land submit refused ${branch}: ${receipt.code || 'refused'}`, { branch, receipt });
  }
  return receipt;
}

/**
 * The production dependency set `onGateVerdict` expects. `options.store` is the caller's program
 * store surface (`{db, mutate}`), exactly as `productionIntegrationDeps` requires its own `db`/
 * `mutate`; everything this file owns is the three landing/git steps.
 *
 * `branchFor` now has a PRODUCTION DEFAULT (`batchBranchFor`: the batch's recorded
 * `evidence.batch_ref`, else `program-batch/<batchId>`), which closes the production gap — the
 * integrator publishes that ref and the PASS submit names it, with no branch passed by the caller.
 * `options.branchFor` / `options.branch` still win when a caller supplies them.
 *
 * @param {{repoRoot?:string, store?:{db:object, mutate:Function}, router?:object, now?:Function,
 *   cwd?:string, branch?:string, branchFor?:(batchId:string)=>string, env?:object,
 *   submitTimeoutMs?:number, integrationDeps?:object}} options
 */
function productionVerdictDeps(options = {}) {
  const repoRoot = String(options.repoRoot || process.cwd());
  const store = isObject(options.store) ? options.store : {};
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const submitTimeoutMs = finiteMs(options.submitTimeoutMs, DEFAULT_SUBMIT_TIMEOUT_MS);
  // Loaded lazily by fixed literal: a caller that only ever sees a PASS never loads the integrator.
  const integrationDeps = options.integrationDeps || require('./batch-integrate').productionIntegrationDeps({ repoRoot, env });

  const deps = {
    db: store.db,
    mutate: store.mutate,
    router: options.router,
    now: options.now,
    repoRoot,
    // (see the header): the batch's own ref, from the row.
    branchFor: typeof options.branchFor === 'function' ? options.branchFor : (batchId) => batchBranchFor(store, batchId),

    async submitLanding(input = {}) {
      return landSubmit({
        repoRoot,
        cwd: input.cwd || options.cwd || repoRoot,
        // `land submit` resolves the tip from a REF (`bin/land.js:1056 revParse(cwd, branchRef(branch))`)
        // — it has no `--tip` — so the branch whose tip is the batch commit is named here:
        // per-call (what `onGateVerdict` does), else per-batch (`branchFor` — the batch's
        // published `program-batch/<batchId>`), else the fixed `options.branch`.
        branch: nonEmptyString(input.branch)
          ? input.branch
          : (deps.branchFor ? deps.branchFor(input.batchId) : options.branch),
        priority: input.priority || LANDING_PRIORITY,
        reason: input.reason || LANDING_REASON,
        // The batch row's program, handed to the child as `CTM_LANDING_PROGRAM` so the job
        // it writes is stamped (`job.program`); the runner then holds it from the landing-root ledger.
        programId: input.programId,
        env,
        timeoutMs: submitTimeoutMs,
      });
    },

    /**
     * Drop the batch's published ref when the batch ends `failed`. The git step lives in the
     * integrator (one owner for `refs/heads/program-batch/<id>`), so this delegates to the SAME
     * `integrationDeps` a re-integration publishes through.
     */
    async deleteBatchRef(input = {}) {
      const remove = integrationDeps && typeof integrationDeps.deleteBatchRef === 'function' ? integrationDeps.deleteBatchRef : null;
      if (!remove) return null;
      return remove({ repoRoot: input.repoRoot || repoRoot, ref: input.ref });
    },

    async reintegrate(batchId, input = {}) {
      // MUST NOT THROW for a gate refusal: the batch commit's pre-commit hook IS the one gate,
      // so a refused commit is this round's FAIL verdict — the same "a non-zero exit is the answer"
      // shape as deps.mergeMember / deps.runGenerator in the integrator. An infra error still throws.
      try {
        const result = await require('./batch-integrate').integrate(
          batchId,
          // THE ONE caller of the re-integration flag. The rounds run on a batch the
          // integrator already put in `gating`, which `integrate()` refuses without it.
          { members: input.members, worktreeRoot: repoRoot, reintegrate: true },
          { ...store, ...integrationDeps },
        );
        // A fail-closed round resolves instead of throwing (`state: 'failed'` — a failed generator,
        // every member ejected, nothing to integrate), and a round with no commit is a FAIL verdict,
        // never a PASS with a null sha. The caller (`ejectAndRegate` / `bisect`) then decides the
        // batch's fate; the round's own `attempt`/`gate_budget.rounds` bookkeeping is written there.
        if (result && result.state === 'failed') {
          return {
            verdict: 'FAIL',
            commit_sha: null,
            failing_files: [],
            members: filesOf(input.members),
            reason: result.reason ? String(result.reason) : null,
          };
        }
        return { verdict: 'PASS', commit_sha: result && result.commit_sha ? String(result.commit_sha) : null, failing_files: [], members: filesOf(input.members) };
      } catch (error) {
        if (error instanceof ProgramError) throw error;
        return { verdict: 'FAIL', commit_sha: null, failing_files: failingFilesFromHookOutput(error, repoRoot), members: filesOf(input.members) };
      }
    },

    async gate(batchId, input = {}) {
      const integration = isObject(input.integration) ? input.integration : null;
      if (!integration) {
        throw refuse('gate_without_integration', `A split's gate is its own re-integration commit: batch ${batchId} was gated without one.`, { batch_id: batchId });
      }
      return { verdict: String(integration.verdict || 'FAIL').toUpperCase(), failing_files: filesOf(integration.failing_files) };
    },
  };
  return deps;
}

module.exports = {
  attribute,
  onGateVerdict,
  productionVerdictDeps,
  landSubmit,
  failingFilesFromHookOutput,
  batchBranchFor,
  batchBranchOfRow,
  batchRefNameOf,
  batchRefSpecOf,
  // pure helpers, exported for the unit tier and for the next caller that needs the same questions
  samePath,
  selectionRows,
  pathsByTest,
  memberEntries,
  landingJobIdOf,
  DECISIONS,
  DEFLAKE,
  LANDING_PRIORITY,
  LANDING_REASON,
  LIVE_MEMBER_STATES,
  DEFAULT_SUBMIT_TIMEOUT_MS,
};
