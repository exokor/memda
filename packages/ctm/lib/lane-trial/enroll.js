'use strict';

// The two-arm lane-trial ENROLLMENT rule — which arm a lane gets, or why it is skipped.
//
// Every input is dependency-injected (db, clock, `rand`, the flag reader, the model resolver) so the rule
// unit-tests on an in-memory handle with a seeded `rand`:
//
//   * `allocateArm`      — the arm (plus the allocation AUDIT record), from the trial's allocation
//     policy and the arms so far.
//   * `enrollLane`       — the whole decision: skip reason (first hit wins), or the arm's `model_choice`
//     built by the SAME resolution path the ordinary lane model choice uses (`recommendLaneModel` with
//     the tier forced) — never a second copy of routing.
//   * `laneTrialChoice`  — the create site's single entry: the rule's choice for this lane, then
//     `enrollLane` over it.
//   * `settleEnrollment` — the create site's other half: the `lane_trial_enrollments` row, once the
//     lane's ticket exists.
//
// The route/launch machinery is untouched: this module only decides, and hands back a `model_choice`
// the caller stores and launches with.

const crypto = require('crypto');

const { economyEligibility, recommendLaneModel } = require('../program/lane-model');
const { chooseLaneModel } = require('../program/lane-create-args');
const { boolFlag } = require('../env-flags');

/** The default draw: a uniform `[0, 1)` from the CSPRNG (never `Math.random` — the arm is an audit
 *  record a later statistical read compares against, so it must not be a predictable stream). */
function defaultRand() {
  return crypto.randomInt(0, 2 ** 32) / 2 ** 32;
}

/** Trimmed non-empty string test. */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** A plain object, or `{}`. */
function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** `{A, B}` from a list of `{arm}` rows. */
function countsOf(prior) {
  const out = { A: 0, B: 0 };
  for (const row of Array.isArray(prior) ? prior : []) {
    if (row && row.arm === 'A') out.A += 1;
    else if (row && row.arm === 'B') out.B += 1;
  }
  return out;
}

/**
 * Which arm the next lane gets, and WHY (the audit the enrollment row stores).
 *
 *   * `alternate` — no prior enrollment → `'A'`; otherwise the opposite of the last arm. No draw.
 *   * `efron`     — `d = countA - countB`; `d === 0` → `rand() < 0.5 ? 'A' : 'B'`; `d > 0` → `'B'`
 *     with p = 2/3; `d < 0` → `'A'` with p = 2/3. At `|d| === 3` the minority arm is taken with
 *     certainty, so `|A − B|` can never exceed 3; the 2/3 bias still holds at every
 *     other imbalance, so the assignment is balanced.
 *
 * The returned audit is `{allocation, count_a, count_b, u, p_toward, bound_hit}` — the policy, the arms
 * at the moment of the draw, the draw itself (`null` when no draw was made) and the effective
 * probability of the toward-balance arm (`2/3`, `1` at the hard bound, or `0.5` at perfect balance).
 *
 * @param {{allocation?:string, prior?:Array<{arm:string}>, rand?:() => number}} args `prior` is
 *   OLDEST FIRST; `rand` is `() => [0,1)` (defaults to a CSPRNG draw)
 * @returns {{arm:'A'|'B', audit:{allocation:string, count_a:number, count_b:number, u:number|null,
 *   p_toward:number|null, bound_hit:boolean}}}
 */
function allocateArm({ allocation, prior = [], rand } = {}) {
  const random = typeof rand === 'function' ? rand : defaultRand;
  const rows = Array.isArray(prior) ? prior : [];
  const counts = countsOf(rows);
  const policy = allocation === 'alternate' ? 'alternate' : 'efron';
  const audit = (extra) => ({
    allocation: policy, count_a: counts.A, count_b: counts.B, u: null, p_toward: null, bound_hit: false, ...extra,
  });
  if (policy !== 'efron') {
    if (!rows.length) return { arm: 'A', audit: audit({}) };
    const last = rows[rows.length - 1];
    return { arm: last && last.arm === 'A' ? 'B' : 'A', audit: audit({}) };
  }
  const d = counts.A - counts.B;
  if (d === 0) {
    const u = random();
    return { arm: u < 0.5 ? 'A' : 'B', audit: audit({ u, p_toward: 0.5 }) };
  }
  // The minority is the "toward balance" arm: d > 0 means B is behind, d < 0 means A is behind.
  const towardsBalance = d > 0 ? 'B' : 'A';
  const awayFromBalance = d > 0 ? 'A' : 'B';
  if (Math.abs(d) >= 3) return { arm: towardsBalance, audit: audit({ p_toward: 1, bound_hit: true }) }; // hard bound: |A - B| never exceeds 3
  const u = random();
  return { arm: u < 2 / 3 ? towardsBalance : awayFromBalance, audit: audit({ u, p_toward: 2 / 3 }) };
}

/**
 * The arm's `model_choice`, built by the EXISTING resolution path with the tier forced — arm B
 * is the economy tier (`modelTier:'economy'`), arm A the TL default (`modelTier:'default'`, with the
 * trial itself the recorded override reason, which is what an economy-eligible lane on the default tier
 * requires). `source`/`reason`/`trial` are overlaid by the caller.
 */
async function armChoice({ arm, ruleArgs, harness, staffingDeps, recommend }) {
  const base = { ...ruleArgs, harness: ruleArgs.harness || harness };
  if (arm === 'B') return recommend({ ...base, modelTier: 'economy' }, staffingDeps);
  return recommend({ ...base, modelTier: 'default', overrideReason: 'lane_trial_arm_A' }, staffingDeps);
}

/**
 * Enroll one lane create, or say why not. The skip reasons are checked IN ORDER and the
 * first hit wins (`flag_off` | `no_trial` | `trial_paused` | `model_stated` | `tier_explicit` |
 * `not_eligible:<reason>` | `b_model_not_default_pick` | `target_reached`). A skip returns the input
 * `modelChoice` plus ONLY `trial_skip` — except `flag_off`/`no_trial`, which return the input object
 * UNCHANGED (no `trial_skip` key), so a program with no trial is byte-identical to today.
 *
 * @param {{programId:string, laneArgs:object, ruleArgs:object, modelChoice:object, harness:string,
 *   staffingDeps?:object}} request
 * @param {{db:object, flag?:Function, rand?:Function, now?:Function, recommend?:Function,
 *   readLiveTrial?:Function, listEnrollments?:Function, countEnrollments?:Function,
 *   guardrail?:Function, staffingDeps?:object}} deps
 * @returns {Promise<{modelChoice:object, enrollment:null|{trial_id:string, arm:'A'|'B', seq:number,
 *   lead_model:string}, skip:null|string}>}
 */
async function enrollLane(request = {}, deps = {}) {
  const programId = String(request.programId || '').trim();
  const laneArgs = asObject(request.laneArgs);
  const ruleArgs = asObject(request.ruleArgs);
  const harness = String(request.harness || ruleArgs.harness || '').trim();
  const staffingDeps = request.staffingDeps || deps.staffingDeps || {};
  const input = asObject(request.modelChoice);
  const db = deps.db;
  const flagOn = typeof deps.flag === 'function' ? !!deps.flag() : boolFlag('CTM_LANE_TRIAL', true);
  const rand = typeof deps.rand === 'function' ? deps.rand : defaultRand;
  const readLive = typeof deps.readLiveTrial === 'function' ? deps.readLiveTrial : require('./store').readLiveTrial;
  const listEnrollments = typeof deps.listEnrollments === 'function' ? deps.listEnrollments : require('./store').listEnrollments;
  const recommend = typeof deps.recommend === 'function' ? deps.recommend : recommendLaneModel;

  // `unchanged` skips carry NO `trial_skip` key so a program without a trial is byte-identical to today.
  const skipped = (reason, { unchanged = false } = {}) => ({
    modelChoice: unchanged ? input : { ...input, trial_skip: reason },
    enrollment: null,
    skip: reason,
  });

  if (!flagOn) return skipped('flag_off', { unchanged: true });
  const trial = db ? readLive(db, programId) : null;
  if (!trial) return skipped('no_trial', { unchanged: true });
  if (trial.state === 'paused') return skipped('trial_paused');
  // The GUARDRAIL, consulted BEFORE allocation so a paused verdict skips exactly
  // like the trial's own paused state — and, because `applyGuardrail` PERFORMS the pause, the very lane
  // whose create trips it is not enrolled. It defaults to the real one (lib/lane-trial/guardrail.js);
  // its owner write is reached through the SAME `laneTrialMutate`/`dbModule` this process already uses,
  // so a caller that wired neither (a bare `{db}` create site) gets an evaluation that reports and
  // does not pause rather than a throw.
  const guardrail = typeof deps.guardrail === 'function'
    ? deps.guardrail
    : require('./guardrail').applyGuardrail;
  const verdict = await guardrail(
    { programId, laneArgs, ruleArgs, trial },
    {
      db,
      laneTrialMutate: deps.laneTrialMutate,
      dbModule: deps.dbModule,
      mutate: deps.mutate,
      router: deps.router,
      git: deps.git,
      listJobs: deps.listJobs,
      landingRoot: deps.landingRoot,
      repoRoot: deps.repoRoot,
      landingTarget: deps.landingTarget,
    },
  );
  if (verdict && verdict.paused) return skipped('trial_paused');
  if (nonEmptyString(laneArgs.model)) return skipped('model_stated');
  const tier = nonEmptyString(laneArgs.model_tier)
    ? String(laneArgs.model_tier).trim()
    : (nonEmptyString(laneArgs.modelTier) ? String(laneArgs.modelTier).trim() : 'auto');
  if (tier !== 'auto') return skipped('tier_explicit');
  const rule = economyEligibility(ruleArgs);
  if (!rule.allowed) return skipped(`not_eligible:${rule.reason}`);
  const delegateModel = rule.delegate_default && nonEmptyString(rule.delegate_default.model)
    ? String(rule.delegate_default.model)
    : '';
  if (delegateModel !== String(trial.armBModel)) return skipped('b_model_not_default_pick');

  const prior = db ? listEnrollments(db, trial.id) : [];
  const counts = countsOf(prior);
  if (counts.A >= trial.targetPerArm && counts.B >= trial.targetPerArm) return skipped('target_reached');

  const { arm, audit } = allocateArm({ allocation: trial.allocation, prior, rand });
  const seq = prior.length + 1;
  const choice = await armChoice({ arm, ruleArgs, harness, staffingDeps, recommend });
  const leadModel = nonEmptyString(choice.model) ? String(choice.model) : '';
  return {
    modelChoice: { ...choice, source: 'trial', reason: `trial_arm_${arm}`, trial: { id: trial.id, arm, seq } },
    // `alloc_json` records WHY this arm was drawn: policy, the arms at the moment of the
    // draw, the draw and the effective probability. It rides the enrollment row so a later read can
    // reconstruct the allocation without re-deriving it from create order.
    enrollment: { trial_id: trial.id, arm, seq, lead_model: leadModel, alloc_json: JSON.stringify(audit) },
    skip: null,
  };
}

/**
 * The WHOLE trial participation of one lane create, as the create site calls it — the rule's
 * own choice for this lane (the same `chooseLaneModel` path every create takes: an owner-stated,
 * ticket-scoped model still wins), then the trial's verdict over it. Keeping both calls here means the
 * create site reads "resolve the model, then launch" and holds no trial logic of its own.
 *
 * @param {{programId:string, laneArgs:object, ruleArgs:object, harness:string, staffingDeps?:object,
 *   modelTier?:string, recommend?:Function}} args `modelTier` rides `laneArgs` as `model_tier` so the
 *   rule can skip an EXPLICIT tier; `recommend` defaults to `recommendLaneModel`
 * @param {object} deps as `enrollLane`'s
 * @returns {Promise<{modelChoice:object, enrollment:null|object, skip:null|string}>}
 */
async function laneTrialChoice({ programId, laneArgs, ruleArgs, harness, staffingDeps, modelTier, recommend } = {}, deps = {}) {
  const resolve = typeof recommend === 'function' ? recommend : recommendLaneModel;
  const parsed = asObject(laneArgs);
  // `chooseLaneModel` reads `laneArgs.needs.length`; a caller that declared no needs hands it `[]` (the
  // parsed default) rather than undefined, so this seam cannot throw for a lane with no declared needs.
  const args = { ...parsed, needs: Array.isArray(parsed.needs) ? parsed.needs : [] };
  const modelChoice = await chooseLaneModel({ laneArgs: args, ruleArgs, harness, staffingDeps, recommend: resolve });
  return enrollLane({
    programId,
    laneArgs: { ...args, model_tier: modelTier },
    ruleArgs,
    modelChoice,
    harness,
    staffingDeps,
    // The SAME resolver the rule choice used governs the arm's forced tier, so one injected resolver owns
    // both decisions (in production both are `recommendLaneModel`).
  }, { ...deps, recommend: typeof deps.recommend === 'function' ? deps.recommend : resolve });
}

/**
 * The SECOND half of a lane create — once the lane's ticket exists, record the enrolment row
 * (idempotent on `ticket_id`) and hand back the trial identity the worktree marker and the brief carry.
 * One call site keeps lane creation reading as "choose a model, settle the trial, launch".
 *
 * The write goes through the INJECTED owner mutation (`laneTrialStoreMutate`), never a local handle: the
 * serving process holds no write handle, so the enrollment row is written inside the DB-owner worker
 * like every other program write. A retried create re-runs the same op and the store's `ticket_id`
 * idempotence makes it a no-op.
 *
 * @param {(op:string, args:object) => any} laneTrialMutate the owner mutation (op names from
 *   lib/storage/lane-trial-store.js; `enrollmentInsert` is the one used here)
 * @param {{ticketId:string, enrollment:null|object, modelChoice:object, enrolledAt:string}} args
 * @returns {{trialId:string|null, trialArm:'A'|'B'|null}} the identity a NON-enrolled lane leaves null
 */
function settleEnrollment(laneTrialMutate, { ticketId, enrollment, modelChoice, enrolledAt } = {}) {
  if (enrollment) {
    if (typeof laneTrialMutate !== 'function') {
      throw new Error('settleEnrollment: laneTrialMutate is required to record an enrollment');
    }
    laneTrialMutate('enrollmentInsert', {
      ticketId,
      trialId: enrollment.trial_id,
      arm: enrollment.arm,
      seq: enrollment.seq,
      leadModel: enrollment.lead_model,
      allocJson: enrollment.alloc_json == null ? null : enrollment.alloc_json,
      enrolledAt,
    });
  }
  const trial = (modelChoice && modelChoice.trial) || null;
  return { trialId: trial ? String(trial.id) : null, trialArm: trial ? trial.arm : null };
}

module.exports = { allocateArm, enrollLane, laneTrialChoice, settleEnrollment };
