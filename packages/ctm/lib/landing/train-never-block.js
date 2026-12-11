'use strict';
// THE TRAIN SIDE OF "INFRASTRUCTURE IS NOBODY'S FAULT".
//
// A refresh or gate step that could not RUN reached no verdict about any member. It is held and
// retried through `queue.holdInconclusive` (the start refunded, the same cap every host abort takes),
// and the FIRST such fault writes ONE `code_red` fix request naming the command, so the owner is told
// the queue itself is broken. A runner whose PATH lacked `node`, for instance, would otherwise cost
// every member of the train, and the queue would never say so.
//
// "Could not run" is exactly the set `train.js#runEntriesInWorktree` classifies `${label}_infra`
// (spawn error, exit 126/127, death by signal) plus the gate's own two infrastructure reasons
// (`gate_spawn_failed`).
//
// The request id is content-derived — `fix-request.requestId(kind, units)` over the unit keys — so the
// SAME fault on many jobs is ONE request and ONE notification. That is the whole point: a per-job
// notification for a queue-wide fault is noise.
//
// The switch `LAND_TRAIN_NEVER_BLOCK=0` restores today's behaviour byte for byte (a refresh failure is
// the job's failure, reason null) and is read per call, never at load, so one test can turn it off for
// one runner start.

const { boolFlag } = require('../env-flags');
const queue = require('./queue');
const fixRequest = require('./fix-request');

// The gate's own "the gate never ran" reason (`lib/landing/gate.js`): a gate that could not be spawned
// judged no member. `gate_dirtied_tree` is deliberately NOT here: a gate run that wrote into its own
// train worktree points at a member's test, and `tests-integration/landing-queue.test.js` pins it
// terminal.
const GATE_INFRA_CODES = Object.freeze(['gate_spawn_failed']);

// The evidence line is bounded the way every other fix-request detail is (300 chars, as
// `merge-first-refresh.js` bounds its own refusal detail).
const MESSAGE_MAX = 300;

// ON in source, off only when the operator says so. Read per call.
function trainNeverBlockEnabled() {
  return boolFlag('LAND_TRAIN_NEVER_BLOCK', true);
}

/**
 * Is this error code "could not run" rather than "ran and failed"? Pure.
 *
 * A `*_infra` code is `train.js#runEntriesInWorktree`'s classification of a spawn error / exit 126 /
 * exit 127 / death by signal, for both the `refresh` and the `regenerate` label. The two gate codes
 * never reached a test either.
 *
 * @param {unknown} code
 * @returns {boolean}
 */
function isInfraCode(code) {
  if (typeof code !== 'string' || !code) return false;
  return code.endsWith('_infra') || GATE_INFRA_CODES.includes(code);
}

/**
 * The fix-request unit for one infrastructure fault. Pure, and shaped like every other
 * unit (`kind`/`identityKey`/`phase`/`file`/`cases`/`paths`) so `fix-request.unitKey` and the readers
 * that fold units treat it as a normal one: no file, no cases, and the RUN COMMAND as the identity —
 * two jobs whose entry could not run are the same fault, and a different command is a different one.
 *
 * @param {{code: string, run?: string|null}} fault
 * @returns {{kind: string, identityKey: string, phase: string, file: null, cases: string[], paths: string[]}}
 */
function infraUnit({ code, run }) {
  return {
    kind: 'infra',
    identityKey: 'infra\u0000' + code + '\u0000' + (run || ''),
    phase: code,
    file: null,
    cases: [],
    paths: [],
  };
}

/**
 * Write the ONE code-red fix request for this fault. Content-derived, so the same
 * `(code, run)` on every job finds the same file and `writeFixRequest` leaves it alone (in particular
 * it never resets a `session`/`notified` a tick already recorded — see that module's own contract).
 *
 * @param {string} root the landing root (`ctx.root`)
 * @param {{code: string, run?: string|null, jobId?: string|null, message?: string}} fault
 * @returns {{id: string, created: boolean}}
 */
function raiseInfraCodeRed(root, { code, run = null, jobId = null, message = '' }) {
  const written = fixRequest.writeFixRequest(root, {
    kind: 'code_red',
    reason: `infra:${code}`,
    units: [infraUnit({ code, run })],
    evidence: {
      jobId,
      code,
      run,
      message: String(message === null || message === undefined ? '' : message).slice(0, MESSAGE_MAX),
    },
  });
  return { id: written.id, created: written.created };
}

/**
 * The runner-side entry point: hold this job INCONCLUSIVE (start refunded, capped at
 * `INCONCLUSIVE_MAX_ATTEMPTS`) and raise the code red, or do nothing when the switch is off or the
 * code is not an infrastructure one.
 *
 * Returns the requeued job, or `null` when the holds are spent (`queue.holdInconclusive`'s own cap) or
 * this fault is not ours to hold. The caller finishes a spent job `infra_exhausted` — the code red is
 * already out, so nothing is hidden either way.
 *
 * @param {{root: string}} ctx
 * @param {{id: string}} job
 * @param {{code?: string, message?: string, run?: string|null}} error
 * @param {{progress?: (line: string) => void}} [options]
 * @returns {object|null}
 */
function holdInfra(ctx, job, error, { progress = () => {} } = {}) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  if (!trainNeverBlockEnabled() || !isInfraCode(code)) return null;
  const message = String((error && error.message) || code);
  raiseInfraCodeRed(ctx.root, { code, run: (error && error.run) || null, jobId: job && job.id, message });
  // One `never_block` row per train-side action, with `scope: 'train'`, so the verifier's and the
  // train's actions are counted together against the rolling caps. `requeueInconclusive` reads only
  // `seconds`/`gateSeconds` off the metric it is handed (it writes its own transition row), so the row
  // is appended HERE — this object is passed to it AND written, never written twice.
  const metric = {
    event: 'never_block',
    scope: 'train',
    action: 'infra_hold',
    code,
    jobId: job && job.id,
    at: queue.nowIso(),
  };
  // The row records a hold that will HAPPEN (written before the requeue, so a reader that sees the
  // job queued also sees its row); a spent job gets no row and is finished `infra_exhausted` by the caller.
  if ((job.inconclusiveAttempts || 0) >= queue.INCONCLUSIVE_MAX_ATTEMPTS) return null;
  queue.appendMetric(ctx.root, metric);
  return queue.holdInconclusive(ctx.root, job, { error: { code, message } }, metric, progress) || null;
}

module.exports = {
  GATE_INFRA_CODES,
  trainNeverBlockEnabled,
  isInfraCode,
  infraUnit,
  raiseInfraCodeRed,
  holdInfra,
};
