'use strict';
// The DRAW LOOP, moved out of `merge-first.js` (which sits
// exactly on the 1500-line cap) so the fallback below has room to be spelled out. The contract is
// unchanged: `{ settled, rest }` — one train per draw, and the members the train could not take
// admitted one at a time.
//
// The rule this module states and enforces: a member is handed to the gate-first path (`rest`)
// only when ITS OWN admission said so — never because a sibling in the same draw did. `admitTrain`
// reports the members it merely PARKED (`parked`: its job state was not `in_progress`, or the fast
// path already covers it) separately from the ones its own facts sent to the gate-first path; a parked
// member carries no verdict, so it stays in `pending` and is re-drawn ALONE rather than dumped into the
// draw's gate-first train (where the land-first singleton fallback would requeue it behind its sibling).

const { loadTargetLandingConfig } = require('./config');

async function admitMembers(ctx, members, token, signal, deps, api) {
  // The admission API is INJECTED by `merge-first.js` (its own export wrapper) rather than required
  // here: this module is reached FROM `merge-first.js`'s exports, so a `require('./merge-first')` — lazy
  // or not — is a static edge the dependency lint reads back as a cycle.
  const { admissionEnabled, admissionMode, admitBatchEnabled, admitTrain } = api;
  const workdir = deps.submitterWorkdir(ctx, members[0]);
  let config;
  try {
    config = loadTargetLandingConfig(workdir);
  } catch (error) {
    /* REPORT: unreadable policy — not this module's refusal to make; the job's own load enforces it */
    return { settled: [], rest: members };
  }
  if (!admissionEnabled(config)) {
    deps.progress(`merge-first off (admission ${admissionMode(config)}): ${members.length} member(s) gate as today`);
    return { settled: [], rest: members };
  }
  // As amended: the DRIFT ALARM — over
  // `LAND_MAX_UNVERIFIED` unverified commits ahead of V it records one row and prints one line, and
  // NOTHING ELSE (the brake's admission pause was removed). Unconditional, so the draw proceeds exactly
  // as it would under the cap.
  require('./drift-brake').noteAdmissionDrift({ ctx, config, workdir, deps });
  const settled = [];
  const rest = [];
  let pending = require('./admission-rules').screenAdmission({ ctx, deps, workdir, config, members });
  let batch = admitBatchEnabled();
  while (pending.length) {
    const draw = batch ? pending.slice() : [pending[0]];
    // eslint-disable-next-line no-await-in-loop -- one train at a time: each lands the target the next measures
    const outcome = await admitTrain({ ctx, members: draw, token, workdir, config, signal, deps, scan: batch });
    settled.push(...outcome.settled);
    // A PARKED member (no verdict of its own) is not `rest` yet: it goes back into `pending` below and
    // is re-drawn alone, so it never rides a sibling's gate-first draw.
    const parked = new Set(outcome.parked || []);
    rest.push(...outcome.rest.filter((member) => !parked.has(member.id)));
    // Everything this draw reached a verdict on drops out of `pending`: the jobs it settled, the ids it
    // put back on the queue, and the members its OWN admission sent to the gate-first path. `pending`
    // shrinks on every pass, so the loop terminates whatever a draw decides: a member the
    // draw HELD on its own target conflict (`outcome.held`) is a verdict too — it is spent, not re-drawn.
    const handled = new Set([
      ...outcome.settled.map((job) => job.id),
      ...(outcome.requeued || []),
      ...(outcome.held || []),
      ...outcome.rest.filter((member) => !parked.has(member.id)).map((member) => member.id),
    ]);
    pending = pending.filter((member) => !handled.has(member.id));
    // A draw that handled nothing and asked to be retried keeps its members in `pending`; the next
    // iteration draws them ONE AT A TIME (`batch = false`), the earlier admission. A draw that handled
    // nothing and did NOT ask for a retry falls back the same way — the next pass is one-at-a-time —
    // and only a SINGLE-member draw that still reaches no verdict hands its member on (a singleton the
    // gate-first path judges for real). The members left in `pending` are handed on one by one, never
    // dropped.
    if (!handled.size && !outcome.retry) {
      if (batch) { batch = false; continue; }
      rest.push(...draw);
      pending = pending.filter((member) => !draw.includes(member));
    }
    batch = false;
  }
  return { settled, rest };
}

// Apply the gate-first skip path's TARGET-conflict hold to a member whose OWN merge-first
// admission said `conflict` — the SAME rule `settleTrainSkip` runs (`batch-runner/parts/02-fail-memo.js`),
// reused rather than copied: same `holdJob` reason/paths/base/by, same start refund and transition row.
// It lives here, not in `merge-first.js`, because that file is on its 1500-line cap. No gate slot and no
// verifier wait: the member is settled in this tick, and it never enters the draw's `rest` (where
// `tick`'s verifier-owed refusal would requeue it without a gate ever running). `false` means "not held"
// (no paths, or a conflict confined to `landing.regenerate` paths) — the caller keeps its gate-first path.
function holdTargetConflict({ ctx, member, paths, workdir, config, deps }) {
  try {
    // Lazy: only the HOLD path needs these, and by the first call every module that requires
    // `merge-first.js` (hence this module) is fully loaded — no load-time edge is needed for it.
    const { holdTargetConflict: hold } = require('./batch-runner/parts/02-fail-memo');
    const { revParseOrNull } = require('./git');
    const train = require('./train');
    const targetTip = revParseOrNull(workdir, train.targetRef(config.target));
    return hold(ctx, member, { paths, targetTip, config, progress: deps && deps.progress }) === true;
  } catch (error) {
    /* REPORT: the hold is the shared gate-first rule; if it cannot be reached the member keeps today's
       gate-first path — a slower settle, never a silently lost verdict */
    deps.progress(`job ${member.id}: target-conflict hold skipped (${error && error.message ? error.message : String(error)})`);
    return false;
  }
}

module.exports = { admitMembers, holdTargetConflict };
