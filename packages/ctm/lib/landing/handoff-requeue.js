'use strict';
// The `requeue` stop kind's two doors — the operator's `land requeue <job>` and the handing-off runner's
// automatic stale-train requeue.
//
// A runner can keep gating a job on a base that has already moved: a PASS there only
// re-gates, and a FAIL bisects a train whose base is already stale — either way the gate is spent on a
// target that has moved. Today's two stop kinds cannot say "abort this gate and put the members back
// unharmed": `cancel` loses the job, `preempt` needs an urgent successor and counts a preemption. So
// `requeue` is a third kind — `stopRequest = { kind: 'requeue', by, reason, at }` — whose settlement is
// "every member back to `queued` at the SAME attempt, its start refunded, no preemption counted, no
// failed row" (`lib/landing/queue-priority.js#requeueRequested`).
//
// Why an operator's `land requeue` lives in this module rather than `bin/land.js`: that file is at its
// file-size freeze (NET ZERO lines — a new `cmd*` body is forbidden there), and the verb is the
// same requeue this module already owns. The dispatcher reaches it with one merged `case` line.
//
// The decision itself is deliberately narrow and conservative: it NEVER guesses. With no in-flight train,
// with the flag off, outside land-first, with no known train base, or with the train's base already the
// target tip, it writes nothing and says why (`{ skipped: <reason> }`).

const queue = require('./queue');
const landFirst = require('./land-first');
const stop = require('./stop');
const trainClaim = require('./train-claim');
const { boolFlag, strFlag } = require('../env-flags');

// The falsy tokens `lib/env-flags.js` uses; kept here only for the injected-`env` path below (a unit test
// drives the switch through `env` so it never has to mutate `process.env`).
const FALSY_TOKENS = new Set(['0', 'false', 'no', 'off']);

// On in source (`boolFlag(name, true)`), read per call, so `LAND_HANDOFF_REQUEUE_STALE=0` disables
// the automatic write for the rest of the process's life. `env` is the test seam: when the caller passes
// one the switch is read from it, otherwise the shared parser reads `process.env`.
function handoffRequeueEnabled(env = null) {
  if (env) {
    const raw = env.LAND_HANDOFF_REQUEUE_STALE;
    if (raw === undefined || raw === null || String(raw).trim() === '') return true;
    return !FALSY_TOKENS.has(String(raw).trim().toLowerCase());
  }
  return boolFlag('LAND_HANDOFF_REQUEUE_STALE', true);
}

// The members to requeue, as ids. `memberIds` wins when the caller names them; otherwise the train THIS
// process still holds (`stop.liveTrainJobIds`, set and cleared by train-async.js) is the answer. An empty
// list means no train is in flight, which is the first skip reason below.
function membersOf(memberIds) {
  if (Array.isArray(memberIds)) return memberIds.filter((id) => typeof id === 'string' && id.length > 0);
  return (stop.liveTrainJobIds() || []).slice();
}

// The base the in-flight train was built on: the caller's value, else the cross-process train claim's
// (`train-claim.js` writes the `base` it was acquired with). `null` — no base known — is a SKIP, never a
// guess: requeueing on "I cannot tell whether the target moved" would abort gates that are not stale.
function trainBaseOf(ctx, trainBase) {
  if (typeof trainBase === 'string' && trainBase) return trainBase;
  const claim = ctx && ctx.root ? trainClaim.read(ctx.root) : null;
  return claim && typeof claim.base === 'string' && claim.base ? claim.base : null;
}

// The handoff decision. Returns `{ requeued: [ids] }` when the request was written to at
// least one member, or `{ skipped: <reason> }` otherwise. Reasons, in the order the checks run:
//   'no_train_in_flight'  `stop.liveTrainJobIds()` is empty — there is nothing gating to abort
//   'flag_off'            `LAND_HANDOFF_REQUEUE_STALE=0`
//   'not_land_first'      `LAND_FIRST=0` — a stale base is the ordinary gate-first case, not this rule's
//   'unknown_base'        neither the caller nor the train claim names the train's base
//   'train_current'       the train's base IS the target tip — a PASS there lands, it does not re-gate
function maybeRequeueStaleTrain(ctx, { trainBase = null, targetTip = null, memberIds = null, env = null, by = null, reason = 'stale_train' } = {}) {
  const ids = membersOf(memberIds);
  if (!ids.length) return { skipped: 'no_train_in_flight' };
  if (!handoffRequeueEnabled(env)) return { skipped: 'flag_off' };
  if (!landFirst.landFirstEnabled()) return { skipped: 'not_land_first' };
  const base = trainBaseOf(ctx, trainBase);
  if (!base) return { skipped: 'unknown_base' };
  if (!targetTip || base === targetTip) return { skipped: 'train_current' };
  const actor = by || { session: strFlag('CTM_SESSION_ID') || null, pid: process.pid, cwd: ctx && ctx.cwd ? ctx.cwd : null };
  const requeued = [];
  for (const id of ids) {
    try {
      const result = queue.requestRequeue(ctx.root, id, { by: actor, reason });
      if (result && result.changed) requeued.push(id);
    } catch (error) {
      /* expected: the member reached a terminal state (or its file vanished) between the train record we
         read and this write — nothing is left to requeue, and the OTHER members must still be asked */
    }
  }
  if (!requeued.length) return { skipped: 'nothing_to_requeue' };
  return { requeued };
}

// --- the operator's door: `land requeue <jobId> [--json]` -----------------------------------
//
// The CLI half of the writer in `queue-priority.js`. It returns immediately — unlike `land cancel` it does
// NOT wait for a terminal state: a requeued job is `queued` again (non-terminal) and is re-taken by the
// runner, so waiting would be wrong. The runner's heartbeat (10 s) plus the SIGKILL grace is what aborts
// the gate, and the exit code is 0 for every outcome that is not a refusal.
//
// `ctx` is `bin/land.js`'s own `context(cwd)` (`{ cwd, top, common, root }`), handed in so this module
// never has to re-derive the landing root.

function usageError(message) {
  return Object.assign(new Error(message), { code: 'usage' });
}

function requeueLine(id, result) {
  if (result.outcome === 'requested') return `job ${id} requeue requested; the runner will abort the gate within ~20 s and put every member back`;
  if (result.outcome === 'preempt_cleared') return `job ${id} is ${result.state} and carried a stale preempt; it is cleared and the job is runnable again`;
  if (result.outcome === 'cancel_kept') return `job ${id} already carries a cancel; it is kept (a requeue never downgrades it)`;
  return `job ${id} is ${result.state}; nothing is gating it — nothing to requeue`;
}

function cmdRequeue(opts, ctx) {
  const id = opts.positionals[0];
  if (!id) throw usageError('land requeue <jobId> [--json]');
  const result = queue.requestRequeue(ctx.root, id, {
    by: { session: strFlag('CTM_SESSION_ID') || null, pid: process.pid, cwd: ctx.cwd },
    reason: opts.values.reason || null,
  });
  if (opts.flags.has('json')) {
    process.stdout.write(`${JSON.stringify({ contract: 1, jobId: id, changed: result.changed, state: result.state, outcome: result.outcome })}\n`);
  } else {
    process.stdout.write(`${requeueLine(id, result)}\n`);
  }
  return 0;
}

module.exports = { maybeRequeueStaleTrain, cmdRequeue, handoffRequeueEnabled };
