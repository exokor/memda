'use strict';

// THE PROGRAM BATCH
// LOOP — the code that closes the circle earlier work left open: a `closed` batch is INTEGRATED
// into one commit, its one gate's verdict is handled (a PASS is the one urgent landing submit), and a
// submitted landing job's terminal state is written back onto the batch row and its members (`landed`
// / `failed`), with the member lanes woken.
//
// WHY IT EXISTS. Every half of this chain already shipped and nothing called it in production:
//   * Closed batches on the watchdog's 60 s tick (lib/program/watchdog.js#tickOnce, `closeDue`);
//   * Integrated a closed batch into one commit and published `refs/heads/program-batch/<id>`,
//     with ONE optional hook where the gate's verdict exists (`deps.onGateVerdict`, its step (g) —
//     the batch commit's pre-commit hook IS the batch's one full gate);
//   * Turned that verdict into a decision (`onGateVerdict`) — PASS = one urgent `land submit`,
//     FAIL = attribute/eject/re-gate/bisect;
//   * Published the ref the landing queue resolves the tip from and left two hand-offs open
//     — nothing bound the integrator's verdict hook to the verdict handler, and
//     nothing moved a batch to `landed` when its landing job landed.
// This module is that binding, and it rides the watchdog's EXISTING tick (injected as `runBatchLoop`,
// exactly the way the integrator hooked `closeDue`) rather than adding a timer of its own.
//
// THE TICK MUST NOT BLOCK. An integration runs the batch commit's pre-commit hook — a full gate,
// minutes to hours — so the loop is started DETACHED by the
// watchdog, at most ONE loop at a time in the process (lib/program/watchdog.js#startBatchLoop), and a
// rejection is REPORTED there. This module is still an ordinary async function: awaiting it is the
// deterministic, testable contract, and the enqueueing/timing decision stays with the tick.
//
// WHAT ONE CALL DOES (both steps on the SAME tick, `landing` sweep first because it is cheap):
//   (1) every batch in state `landing`: read its `landing_job_id` through the queue's own job reader
//       (`deps.readLandingJob`, the same dep lib/program/events-wiring.js wires) and act ONCE on a
//       TERMINAL state — `landed` → batch + its live members `landed`, the published ref deleted, and
//       each landed member's lane woken with a `lane.stage` event; every OTHER terminal state
//       (`failed`/`blocked`/`canceled`/`parked_conflict`, the canonical set minus `landed`) → batch
//       `failed` with that reason and the ref deleted. A job still queued or in flight (or
//       unreadable) changes nothing: the next tick asks again (level-triggered).
//   (2) every batch in state `closed`, ONE AT A TIME — `integrate(batchId, {worktreeRoot}, deps)`
//       with the integrator's `onGateVerdict` bound to lib/program/batch-verdict.js#onGateVerdict over
//       `productionVerdictDeps`. Sequential, never two at once, and a failure of one batch is
//       REPORTED without costing the others their turn (a failed batch is re-integrable by hand:
//       `failed` is deliberately not in lib/program/batch-integrate.js#INTEGRATED_STATES).
//
// THE MACHINE GATE SLOT. The batch commit takes the machine-wide "one program batch
// gate" slot ONLY when the commit's process env carries `CTM_PROGRAM_BATCH_GATE=<batchId>`
// (tools/program-gate-slot.js#batchIdFromEnv, read by tools/pre-commit-hook.sh). The integrator's
// production deps read `options.env` for EVERY git call, including the commit
// (lib/program/batch-integrate.js#productionIntegrationDeps), so the env must be stamped PER BATCH —
// which is why `deps.integrationDeps`/`deps.verdictDeps` may be FUNCTIONS of the batch and are asked
// for the env this loop built (`{...process.env, CTM_PROGRAM_BATCH_GATE: batchId}`). A dep set handed
// over as a plain OBJECT gets the same `env` stamped on the copy this loop passes down (what a fake,
// or any caller whose git steps read `deps.env`, sees).
//
// THE DEPENDENCY CONTRACT (all async; db/mutate/integrationDeps required):
//   deps.db, deps.mutate                    the program store surface (the batch ops)
//   deps.integrationDeps(batchId, batch, env) -> object | object
//       the integrator's dep set for ONE batch (a function is what production uses: it rebuilds
//       lib/program/batch-integrate.js#productionIntegrationDeps with the per-batch gate env)
//   deps.verdictDeps(batchId, batch, env) -> object | object
//       the verdict dep set (production: lib/program/batch-verdict.js#productionVerdictDeps).
//       Bound as the integrator's `onGateVerdict`; absent → the integrator is called exactly as
//       before (no verdict handling; the batch stays `gating`).
//   deps.readLandingJob(jobId, laneLike) -> job|null     (optional; without it no `landing` batch is
//       ever reconciled — the honest answer for a caller that cannot read the queue)
//   deps.router.enqueue({programId, target, kind, payload})   (optional; else programEventEnqueue)
//   deps.deleteBatchRef({repoRoot, ref}) -> void          (optional; else the batch's own integration
//       deps' `deleteBatchRef` — the ONE git owner of `refs/heads/program-batch/<id>`)
//   deps.repoRoot (string) | deps.env (object) | deps.now (optional)
//
// It is NOT the integrator, the gate, the verdict handler or a second batch SELECTOR: membership,
// merge order, evidence and the decide-what-a-verdict-means logic all stay where the earlier work put
// them, and this module only asks them, in a fixed order.

const { integrate, batchRefSpec } = require('./batch-integrate');
const { onGateVerdict, LIVE_MEMBER_STATES } = require('./batch-verdict');
const { toBatchRow, listBatchMembers, getLane } = require('./store-read');

// The batch's terminal
// vocabulary is DERIVED from the one canonical set — lib/landing/queue/init/01.js#TERMINAL_STATES,
// reached through the queue facade — never re-spelled here. `landed` is the ONLY success state; every
// other terminal state (`failed`, `blocked`, `canceled`, `parked_conflict`) is a FAILED batch carrying
// that reason. A parked job is a FAILED batch like any other terminal state, so the four-name literal this
// replaced left it invisible twice over: not landed, and not failed either.
//
// `rejected` is DELETED from the set: it is not a queue job state (init/01.js#JOB_STATES has neither
// `rejected` nor any writer of it — `sync.js:157` mints 'rejected' as a PUSH OUTCOME and the string is
// a git ref-line word), so a job record carrying it is an unknown reading and is treated as one.
// The failed half is the canonical `isFailedState` predicate (`FAILED_STATES`), never a
// hand-sliced `TERMINAL_STATES.filter(...)` here.
const { FAILED_STATES: JOB_FAILED_STATES } = require('../landing/queue');
const JOB_LANDED_STATE = 'landed';

// The env var the machine-wide program gate slot keys on (tools/program-gate-slot.js).
const BATCH_GATE_ENV = 'CTM_PROGRAM_BATCH_GATE';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toIso(ms) {
  const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * The batches in ONE state, oldest first. An ad-hoc read with an honest failure mode, exactly the
 * shape lib/program/watchdog.js#activeProgramIds uses: store-read.js owns the ROW mapper (`toBatchRow`)
 * and this module owns no writer, but a database that never ran a program has no `program_batches`
 * table at all, and "no batches" is the correct answer there rather than a dead loop.
 */
function listBatchesInState(db, state) {
  try {
    return db.prepare('SELECT * FROM program_batches WHERE state = ? ORDER BY opened_at ASC, rowid ASC')
      .all(String(state)).map(toBatchRow);
  } catch {
    // expected: no program/schema in this database — an empty batch set has nothing to loop over
    return [];
  }
}

function requireLoopDeps(deps) {
  if (!deps || !deps.db) throw new TypeError('program/batch-loop: deps.db is required');
  if (typeof deps.mutate !== 'function') throw new TypeError('program/batch-loop: deps.mutate is required');
  if (!deps.integrationDeps || (typeof deps.integrationDeps !== 'function' && !isObject(deps.integrationDeps))) {
    throw new TypeError('program/batch-loop: deps.integrationDeps is required');
  }
}

function repoRootOf(deps, fallback) {
  const value = typeof deps.repoRoot === 'function' ? deps.repoRoot() : deps.repoRoot;
  if (nonEmptyString(value)) return String(value);
  return nonEmptyString(fallback) ? String(fallback) : process.cwd();
}

/** The env a batch's own commit runs under: the base env plus the batch id stamp. */
function batchGateEnv(batchId, baseEnv) {
  const base = isObject(baseEnv) ? baseEnv : process.env;
  return { ...base, [BATCH_GATE_ENV]: String(batchId) };
}

/**
 * Ask for the per-batch dep set. A FUNCTION is the production shape (it rebuilds the integrator's /
 * verdict handler's production deps with the per-batch env, which is the only way the env reaches the
 * commit's process — those deps capture `options.env` when they are BUILT); a plain OBJECT is used as
 * the base and handed down with the env stamped on the copy this loop passes.
 */
function depsForBatch(source, batchId, batch, env) {
  const produced = typeof source === 'function' ? source(batchId, batch, env) : source;
  return { ...(isObject(produced) ? produced : {}), env };
}

/** One `lane.stage`-style event to a member's lane (the router when wired, the store otherwise). */
async function wakeLane(row, member, payload, deps) {
  const lane = getLane(deps.db, member.ticketId);
  const body = {
    ...payload,
    batch_id: row.id,
    lane: lane && lane.slug ? String(lane.slug) : member.ticketId,
    branch: member.branch,
  };
  const target = lane && nonEmptyString(lane.ctmSessionId) ? String(lane.ctmSessionId) : '';
  try {
    if (deps.router && typeof deps.router.enqueue === 'function') {
      await deps.router.enqueue({ programId: row.programId, target, kind: 'lane.stage', payload: body });
      return;
    }
    const at = Date.now();
    await deps.mutate('programEventEnqueue', {
      programId: row.programId,
      targetCtmSessionId: target,
      kind: 'lane.stage',
      payloadJson: JSON.stringify(body),
      nextRetryAtMs: at,
      createdAtMs: at,
    });
  } catch (error) {
    // REPORT: the batch row already records the fact; a refused enqueue must not undo it (the same
    // disposition lib/program/batch-integrate.js#enqueueEjectionEvent uses).
    console.error('[program-batch-loop] lane wake enqueue failed:', (error && error.message) || error);
  }
}

/**
 * The ref a batch's proven tip was published under, dropped on both terminal transitions.
 * `deps.deleteBatchRef` when the caller wires one; otherwise the batch's OWN integration deps — the
 * one git owner of `refs/heads/program-batch/<id>`, so the ref can never be deleted by a
 * different mechanism than the one that published it.
 */
async function deleteRefQuietly(row, deps, integrationDeps) {
  const removal = typeof deps.deleteBatchRef === 'function'
    ? deps.deleteBatchRef
    : (integrationDeps && typeof integrationDeps.deleteBatchRef === 'function' ? integrationDeps.deleteBatchRef : null);
  if (typeof removal !== 'function') return;
  try {
    await removal({ repoRoot: repoRootOf(deps, integrationDeps && integrationDeps.repoRoot), ref: batchRefSpec(row.id) });
  } catch (error) {
    // REPORT: the batch is already terminal; a stale ref is `git update-ref -d`'s to remove later and
    // never a reason to fail the transition (the integrator's own disposition).
    console.error('[program-batch-loop] could not delete the batch ref:', (error && error.message) || error);
  }
}

function leanEvidence(row, patch) {
  const prior = isObject(row.evidence) ? row.evidence : {};
  return { ...prior, ...patch };
}

/** `landed`: batch and its live members, then the ref, then the lanes — the fixed order. */
async function markLanded(row, job, at, deps, integrationDeps) {
  const jobId = nonEmptyString(row.landingJobId) ? String(row.landingJobId).trim() : null;
  await deps.mutate('programBatchSetState', {
    id: row.id,
    state: 'landed',
    landingJobId: jobId,
    updatedAt: toIso(at),
    evidence: leanEvidence(row, {
      landed: { job_id: jobId, state: String((job && job.state) || JOB_LANDED_STATE), at: toIso(at) },
    }),
  });
  // The members that were still IN the batch land with it; an `ejected` member was dropped and
  // stays dropped — rewriting it `landed` would claim a lane the batch's tip does not contain.
  const members = listBatchMembers(deps.db, row.id).filter((member) => LIVE_MEMBER_STATES.includes(member.state));
  for (const member of members) {
    await deps.mutate('programBatchMemberSetState', { batchId: row.id, ticketId: member.ticketId, state: 'landed' });
  }
  await deleteRefQuietly(row, deps, integrationDeps);
  for (const member of members) await wakeLane(row, member, { reason: 'batch_landed', job_id: jobId }, deps);
  return members.length;
}

/** A terminal, non-`landed` landing job: the batch is `failed` with that reason and loses its ref. */
async function markFailed(row, job, at, deps, integrationDeps) {
  const jobId = nonEmptyString(row.landingJobId) ? String(row.landingJobId).trim() : null;
  const state = String((job && job.state) || '').trim() || 'failed';
  const reason = nonEmptyString(job && job.reason) ? String(job.reason).trim() : state;
  await deps.mutate('programBatchSetState', {
    id: row.id,
    state: 'failed',
    closedReason: reason,
    updatedAt: toIso(at),
    evidence: leanEvidence(row, {
      verdict: 'FAIL',
      verdict_reason: 'landing_failed',
      landing: { job_id: jobId, state, reason, at: toIso(at) },
    }),
  });
  // `failed` is terminal for this batch, so its published ref goes with it (the same rule, applied to
  // the ONE other writer of that ref: nothing may land a tip this batch no longer stands behind).
  await deleteRefQuietly(row, deps, integrationDeps);
  return reason;
}

/**
 * (1) One batch in `landing`: act on its landing job's TERMINAL state, or leave it alone.
 * @returns {Promise<'landed'|'failed'|null>} what this call did (null = still in flight / unreadable)
 */
async function reconcileLandingBatch(row, at, deps, env) {
  const jobId = nonEmptyString(row.landingJobId) ? String(row.landingJobId).trim() : null;
  if (!jobId || typeof deps.readLandingJob !== 'function') return null;
  let job = null;
  try {
    job = await deps.readLandingJob(jobId, { repoRoot: repoRootOf(deps) });
  } catch (error) {
    // REPORT: an unreadable job is "no evidence this tick", never a state change (the job file may be
    // mid-rename); the next tick re-reads it, and the batch row is level-triggered.
    console.error('[program-batch-loop] landing job read failed:', (error && error.message) || error);
    return null;
  }
  const state = job && nonEmptyString(job.state) ? String(job.state).trim() : '';
  // The ref owner is the batch's own integration deps (the ref was published through them); they
  // are built per batch for the same reason `integrate` asks for them per batch — the env stamp.
  const integrationDeps = depsForBatch(deps.integrationDeps, row.id, row, env);
  // THE CLASSIFICATION, made total over the canonical vocabulary: `landed` is the ONE success state,
  // asked EXPLICITLY (never "anything not in the failed list"), and every other TERMINAL state —
  // `failed`, `blocked`, `canceled`, `parked_conflict` — is a FAILED batch naming that reason. A
  // non-terminal or unknown state (`queued`, `in_progress`, the handed-off `forwarded`/`forwarding`,
  // or something this module cannot read) changes nothing: the queue, or the integrator on the other
  // box, still owns it and the next tick asks again (level-triggered).
  if (state === JOB_LANDED_STATE) {
    await markLanded(row, job, at, deps, integrationDeps);
    return 'landed';
  }
  if (JOB_FAILED_STATES.includes(state)) {
    await markFailed(row, job, at, deps, integrationDeps);
    return 'failed';
  }
  return null; // queued / in_progress / forwarded / forwarding / unknown: not this loop's to decide
}

/** (2) One `closed` batch: integrate it with its one gate's verdict handed to the verdict handler. */
async function integrateClosedBatch(row, env, deps) {
  const base = depsForBatch(deps.integrationDeps, row.id, row, env);
  if (typeof deps.verdictDeps === 'function' || isObject(deps.verdictDeps)) {
    // The integrator calls this ONLY after the batch commit's hook accepted the tree (its step (g)),
    // i.e. the verdict is PASS — the batch commit's pre-commit hook IS the batch's one full gate.
    // A refusal throws out of `integrate` (the batch is marked `failed` there) and is REPORTED here.
    base.onGateVerdict = async (input = {}) => {
      const batchId = nonEmptyString(input.batchId) ? String(input.batchId).trim() : row.id;
      const verdictDeps = depsForBatch(deps.verdictDeps, batchId, row, env);
      return onGateVerdict(batchId, {
        verdict: 'PASS',
        commitSha: input.commitSha === undefined ? null : input.commitSha,
        followupSha: input.followupSha === undefined ? null : input.followupSha,
      }, verdictDeps);
    };
  }
  return integrate(row.id, { worktreeRoot: repoRootOf(deps) }, base);
}

/**
 * One turn of the program batch loop.
 * @param {number} nowMs the tick's clock (the same one `closeDue` was handed)
 * @param {object} deps see the dependency contract at the top of this file
 * @returns {Promise<{integrated:string[], landed:string[], failed:string[], errors:Array<object>}>}
 */
async function runBatchLoopOnce(nowMs, deps = {}) {
  requireLoopDeps(deps);
  const at = Number.isFinite(Number(nowMs)) ? Math.trunc(Number(nowMs)) : Date.now();
  const baseEnv = isObject(deps.env) ? deps.env : process.env;
  const summary = { integrated: [], landed: [], failed: [], errors: [] };

  // (1) The cheap half first: batches already submitted wait on a QUEUE read, while an integration
  // below can hold this loop for a full gate. A batch that cannot be reconciled costs nothing.
  for (const row of listBatchesInState(deps.db, 'landing')) {
    try {
      const outcome = await reconcileLandingBatch(row, at, deps, batchGateEnv(row.id, baseEnv));
      if (outcome === 'landed') summary.landed.push(row.id);
      else if (outcome === 'failed') summary.failed.push(row.id);
    } catch (error) {
      // REPORT: one unreconcilable batch must not cost the others their turn (the batch keeps its
      // `landing` state and the next tick re-derives the same fact).
      console.error('[program-batch-loop] landing reconcile failed:', (error && error.message) || error);
      summary.errors.push({ batch_id: row.id, stage: 'landing', message: String((error && error.message) || error) });
    }
  }

  // (2) Then every `closed` batch, ONE AT A TIME: `await` is the serialization (never two
  // integrations in flight in this process). The loop's single-flight guard lives on the watchdog tick
  // that starts it (lib/program/watchdog.js#startBatchLoop), so a second tick cannot start a second
  // loop while this one is inside a gate.
  for (const row of listBatchesInState(deps.db, 'closed')) {
    try {
      await integrateClosedBatch(row, batchGateEnv(row.id, baseEnv), deps);
      summary.integrated.push(row.id);
    } catch (error) {
      // REPORT: a typed refusal (`batch_already_integrated`) or a gate/infra failure of ONE batch is
      // never the loop's own failure. `integrate` already recorded the batch's state (`failed` is
      // re-integrable by hand); the remaining closed batches still get their turn.
      console.error('[program-batch-loop] batch integration failed:', (error && error.message) || error);
      summary.errors.push({ batch_id: row.id, stage: 'integrate', message: String((error && error.message) || error) });
    }
  }

  return summary;
}

module.exports = {
  runBatchLoopOnce,
  listBatchesInState,
  batchGateEnv,
  BATCH_GATE_ENV,
  JOB_LANDED_STATE,
  JOB_FAILED_STATES,
};
