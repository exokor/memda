'use strict';
// THE ACT HALF — what the queue DOES about a fault the self-check detected (the `act` seam).
//
// THE PROBLEM. One hold reason can hold many jobs for hours and nothing lands. Detection
// already existed as a seam; this file is the behaviour on it:
//
//   F1 `hold_dominance` on a NON-SAFETY rule. Open that rule's breaker (fail OPEN — the rule is
//      no longer consulted, so work flows), RELEASE every current hold of that reason with
//      `how:'rule_breaker'`, write ONE `queue_rule` fix-request, and return a receipt for the tick's one
//      notice. The start was already refunded when the hold was written (`refundStart`), so
//      the release must NOT touch `starts.count` — `queue-holds.js#releaseHold` never does.
//   F1 on a SAFETY reason (`conflict`, `gate_failed`, `quarantine_release_unvalidated`, …). NO breaker
//      and NO release (failing a safety rule open re-runs work nothing has proven safe). Just ONE
//      `queue_rule` fix-request; the tick sends the one notice.
//   F2 `starts_burned_held`. A terminal `retry_exhausted` job whose starts were burned without a gate:
//      `parked-redrive.js` only re-drives `state:'parked_conflict'` records, so there is NO safe
//      re-enqueue for it — this writes the `queue_rule` fix-request only (see REPORT note below).
//   F3 `no_landing` / F6 `wrong_cause`. No action of their own (F3 carries `attributedTo` and the F1 owns
//      the incident; F6 is the invariant alarm). The tick's one notice stands.
//
// IDEMPOTENT BY CONSTRUCTION. The tick calls this ONLY for a NEWLY-firing signature, and every
// action is idempotent anyway: `openBreaker` is a no-op while open, `writeFixRequest` is keyed on
// `(kind, units)`, and a released job carries no hold to release again.
//
// NOTHING HERE IS A BRAKE. The only writers reached are `queue-holds.js#releaseHold` (through the
// injected `holds`), `rule-breakers.js` (state + an EVENT row) and `fix-request.js#writeFixRequest`. It
// NEVER calls `holdJob`/`holdJobLocked`, writes a hold, or delays/denies a take. The meta-test
// injects recording fakes for every hold writer and asserts none is called.
//
// NO CYCLE. This module requires `./admission-rules` (the registry); `./admission-rules` requires
// `./rule-breakers` (the suspended default) and must NOT require this one back — the edge is one-way.

const RULE_FAULT_HOLD_DOMINANCE = 'hold_dominance';
const RULE_FAULT_STARTS_BURNED_HELD = 'starts_burned_held';
// F4 `v_lag`: the fence is lagging with nothing verifying it. The action starts the missing
// runner through the SAME injected launcher the stale-fence recovery uses (`fence-alarm-tick.js`'s
// `fenceRecoveryTick` → `runner-launch.js#launchRunner`) — never a second launch path.
const RULE_FAULT_V_LAG = 'v_lag';
// F5 `phase_wallclock`: a render phase red AT its wall-clock limit. A fix-request only — no
// test failed, so nothing is quarantined and no breaker is opened (the rule is the infra limit itself).
const RULE_FAULT_PHASE_WALLCLOCK = 'phase_wallclock';

// The `how` stamped on every release this file makes (`releaseHold`'s history entry), so a reader can
// tell a breaker release from a human one.
const RELEASE_HOW = 'rule_breaker';

// The ms clock a caller handed us (`ctx.now`/`deps.now`): a number, a function, or `Date.now`.
function clockMs(now) {
  if (typeof now === 'function') {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  }
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

/**
 * Build the act function the tick calls on every tick.
 *
 * Every dep is injectable so a test drives the whole half with fakes and a scratch root:
 *   `holds`       `{ listJobs, releaseHoldAsync?|releaseHold }` — default `./queue` (the facade's own
 *                 writers); the NON-BLOCKING `releaseHoldAsync` is preferred when present
 *   `breakers`    the `./rule-breakers` module — default the real one
 *   `fixRequests` `{ writeFixRequest }` — default `./fix-request`
 *   `rules`       the registry (`admission-rules.RULES`) — default the real one
 *   `gitRun`      the repair probe's git runner — default `./git#runGitRaw`
 *   `now`, `logger`, `root`, `workdir`, `target` — the tick also passes the last three per call
 *
 * @returns {(faults: object[], ctx: object) => Record<string, object>} fault signature -> receipt
 */
function createRuleBreakerAct(deps = {}) {
  const log = deps.logger && typeof deps.logger.warn === 'function' ? deps.logger : console;
  const holds = deps.holds || require('./queue');
  const breakers = deps.breakers || require('./rule-breakers');
  const fixRequests = deps.fixRequests || require('./fix-request');
  const gitRun = typeof deps.gitRun === 'function' ? deps.gitRun : require('./git').runGitRaw;
  // F4: the recovery launcher and its args — the SAME seam the stale-fence recovery uses
  // (`fence-alarm-tick.js`, whose caller injects `runner-launch.js#launchRunner` + its options). Default
  // NONE: a tick armed without a launcher reports `no_launcher` rather than spawning something it cannot
  // name (this module never invents a script path, a log path or a cwd).
  const launcher = typeof deps.launcher === 'function' ? deps.launcher : null;
  const launchOptions = deps.launchOptions && typeof deps.launchOptions === 'object' ? deps.launchOptions : null;
  const registry = () => (Array.isArray(deps.rules) ? deps.rules : require('./admission-rules').RULES);

  function ruleFor(reason) {
    for (const rule of registry()) if (rule && rule.reason === reason) return rule;
    return null;
  }

  /** Every job id currently held for `reason` (a pure read — nothing is released here). */
  function heldJobIds(root, reason) {
    let jobs;
    try {
      jobs = holds.listJobs(root);
    } catch (error) {
      /* REPORT: an unreadable queue is no holds — the breaker still opens (fail open), and the next tick
         asks again */
      log.warn(`[queue-self-check-act] hold read failed: ${(error && error.message) || error}`);
      return [];
    }
    const ids = [];
    for (const job of Array.isArray(jobs) ? jobs : []) {
      if (job && typeof job === 'object' && job.hold && typeof job.hold === 'object'
        && String(job.hold.reason) === String(reason)) {
        ids.push(String(job.id));
      }
    }
    return ids;
  }

  // This act runs on the CTM MAIN THREAD, so the release takes the queue mutex with the
  // NON-BLOCKING `*Async` sibling — the landing runner may hold `<root>/.mutex` while it runs
  // synchronous git, and a `withMutex` wait here would freeze every other session for up to `timeoutMs`.
  // The `deps.holds` doubles the existing tests inject (the recording fakes) supply only the
  // historical sync `releaseHold` name, so resolve ONCE — preferring the async sibling and falling back
  // to the injected sync writer, never both (the "keep injected test doubles working" seam).
  const releaseHoldAsync = typeof holds.releaseHoldAsync === 'function' ? holds.releaseHoldAsync : holds.releaseHold;

  /** The target's commit at the moment the breaker opens, so a repair that lands as a
   *  MERGE can be ranged over later (`<tipAtOpen>..<target>`). A failure to resolve is `null`, which makes
   *  the close probe fall back to `--since` — never a throw, never a brake. */
  function resolveTargetTip(workdir, target) {
    if (!workdir || !target || typeof gitRun !== 'function') return null;
    try {
      const res = gitRun(workdir, ['rev-parse', '--verify', target]);
      if (!res || res.status !== 0) return null;
      const sha = String(res.stdout || '').trim().split('\n')[0].trim();
      return /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
    } catch (error) {
      /* REPORT: a target tip that cannot be resolved falls back to the --since probe — the breaker still
         opens (fail open), and the next tick asks again */
      log.warn(`[queue-self-check-act] target tip probe failed for ${target}: ${(error && error.message) || error}`);
      return null;
    }
  }

  /** One `queue_rule` fix-request, idempotent per `(signature, modules)`. `file`/`paths` name the
   *  rule's own module when the reason is a registered rule, `null`/`[]` for a safety reason. */
  function writeQueueRuleFixRequest({ root, signature, modules, evidence, reason }) {
    const list = Array.isArray(modules) ? modules : [];
    const units = [{
      kind: 'queue_rule', identityKey: signature, phase: null, file: list.length ? list[0] : null, cases: [], paths: list,
    }];
    return fixRequests.writeFixRequest(root, { kind: 'queue_rule', units, evidence: evidence || null, reason });
  }

  function actHoldDominance(fault, { root, at, workdir, target }) {
    const reason = String(fault.subject);
    const rule = ruleFor(reason);
    const modules = rule && Array.isArray(rule.modules) ? rule.modules : [];
    const fix = writeQueueRuleFixRequest({
      root, signature: fault.signature, modules, evidence: fault.evidence, reason: fault.fault,
    });
    // A safety rule (and any reason that is not a `safety:false` rule — `conflict`, `gate_failed`, …) is
    // NEVER suspended: no breaker, no release, just the fix-request.
    if (!rule || rule.safety !== false) {
      return { action: 'fix_request_only', reason, breakerId: null, releasedJobs: [], fixRequestId: fix.id };
    }
    const heldIds = heldJobIds(root, reason);
    const opened = breakers.openBreaker(root, reason, {
      evidence: fault.evidence, now: at, modules, safety: false, releasedJobs: heldIds, fixRequestId: fix.id,
      targetTipAtOpen: resolveTargetTip(workdir, target),
    });
    if (!opened || !opened.opened) {
      // Already open (a re-fire of the same incident, or a leftover open breaker): the holds were released
      // when it first opened. Nothing to do — never release twice.
      return { action: 'already_open', reason, breakerId: opened ? opened.id : null, releasedJobs: [], fixRequestId: fix.id };
    }
    const released = [];
    for (const id of heldIds) {
      try {
        // The async sibling does its work synchronously when the mutex is free (the mutex is taken and
        // the release written before the returned promise settles) and only WAITS — never sleeps — when
        // the runner holds it. This act is synchronous by the tick's contract (`queue-self-check-tick.js`
        // reads the receipt in the same tick), so the promise is not awaited here; a release that rejects
        // after this act returned is REPORTed below rather than escaping into the tick's unref'd timer.
        const pending = releaseHoldAsync(root, id, { how: RELEASE_HOW });
        released.push(id);
        if (pending && typeof pending.then === 'function') {
          pending.catch((error) => {
            /* REPORT: one hold that will not release must not stop the rest — the breaker is already
               open, so the rule is no longer consulted and the job is not re-held next tick */
            log.warn(`[queue-self-check-act] release failed for ${id}: ${(error && error.message) || error}`);
          });
        }
      } catch (error) {
        /* REPORT: one hold that will not release must not stop the rest — the breaker is already open, so
           the rule is no longer consulted and the job is not re-held next tick */
        log.warn(`[queue-self-check-act] release failed for ${id}: ${(error && error.message) || error}`);
      }
    }
    return { action: 'breaker_open', reason, breakerId: opened.id, releasedJobs: released, fixRequestId: fix.id };
  }

  function actStartsBurnedHeld(fault, { root }) {
    // F2 is a fix-request ONLY: `parked-redrive.js#sweepParkedRedrive` re-drives `parked_conflict`
    // records, never a terminal `retry_exhausted` one, and this module may not invent a second re-enqueue
    // path (see the file header and the REPORT note in the worker report).
    const fix = writeQueueRuleFixRequest({
      root, signature: fault.signature, modules: [], evidence: fault.evidence, reason: fault.fault,
    });
    return { action: 'fix_request_only', reason: null, breakerId: null, releasedJobs: [], fixRequestId: fix.id };
  }

  /** F4: start the missing runner through the INJECTED launcher — exactly once per incident (the
   *  tick already gates this on `newSignatures`, and the launcher's own V-keyed bound is the fence
   *  recovery's). Its result rides the receipt. A tick with no launcher reports `no_launcher` and starts
   *  nothing (never a brake); a launcher that throws is REPORTed and answered `launch_failed`. */
  function actVLag(fault) {
    if (typeof launcher !== 'function') {
      return { kind: 'v_lag', action: 'no_launcher', reason: 'v_lag', launcher: null };
    }
    try {
      const launched = launcher({ ...(launchOptions || {}), reason: 'v_lag' });
      if (launched && typeof launched.then === 'function') {
        // An async launcher (the real one is sync): its rejection must not escape into an unref'd timer.
        Promise.resolve(launched).catch((error) => {
          /* REPORT: a launcher that rejects is a missed launch, never a dead timer — the tick already
             recorded the fault and the next incident re-detects it */
          log.warn(`[queue-self-check-act] v_lag launcher rejected: ${(error && error.message) || error}`);
        });
        return { kind: 'v_lag', action: 'launched', reason: 'v_lag', launcher: { pending: true } };
      }
      return { kind: 'v_lag', action: 'launched', reason: 'v_lag', launcher: launched || null };
    } catch (error) {
      /* REPORT: a launcher that throws is a failed launch, never propagated into the tick's timer */
      log.warn(`[queue-self-check-act] v_lag launch failed: ${(error && error.message) || error}`);
      return { kind: 'v_lag', action: 'launch_failed', reason: 'v_lag', launcher: null };
    }
  }

  /** F5: ONE `queue_rule` fix-request naming the limit's `file:line`. No breaker (the "rule" is
   *  the render suite's configured timeout, not a registrable admission rule) and NO quarantine — no test
   *  failed, the phase ran out of wall clock. */
  function actPhaseWallclock(fault, { root }) {
    const limit = fault.evidence && fault.evidence.limit ? String(fault.evidence.limit) : null;
    const file = fault.evidence && fault.evidence.limitFile ? String(fault.evidence.limitFile) : null;
    const fix = writeQueueRuleFixRequest({
      root, signature: fault.signature, modules: file ? [file] : [], evidence: fault.evidence, reason: fault.fault,
    });
    return { kind: 'phase_wallclock', action: 'fix_request_only', reason: fault.fault, breakerId: null, releasedJobs: [], fixRequestId: fix.id, limit };
  }

  /**
   * The act itself. Runs on EVERY tick (so `closeRepairedBreakers` is consulted each time) but only DOES
   * something for a fault whose signature is newly firing (`ctx.newSignatures`) — one action per
   * incident.
   *
   * @param {object[]} faults  this tick's faults (`detectQueueFaults(...).faults`)
   * @param {{root?: string, workdir?: string, target?: string, now?: number|Function,
   *          newSignatures?: string[]}} ctx
   * @returns {Record<string, object>} fault signature -> receipt
   */
  function act(faults, ctx = {}) {
    const root = ctx.root !== undefined && ctx.root !== '' ? ctx.root : (deps.root || '');
    const workdir = ctx.workdir !== undefined && ctx.workdir !== '' ? ctx.workdir : (deps.workdir || '');
    const target = ctx.target !== undefined && ctx.target !== '' ? ctx.target : (deps.target || '');
    const at = clockMs(ctx.now !== undefined ? ctx.now : deps.now);
    const list = Array.isArray(faults) ? faults : [];
    const newlyFiring = new Set(
      Array.isArray(ctx.newSignatures) ? ctx.newSignatures.map(String) : list.map((fault) => String(fault.signature)),
    );
    const receipts = {};

    // Every tick, close a breaker whose rule's repair landed on the target. REPORTed, never fatal.
    try {
      const closed = breakers.closeRepairedBreakers(root, { workdir, target, gitRun, now: at, rules: registry() });
      for (const entry of (closed && Array.isArray(closed.closed) ? closed.closed : [])) {
        log.warn(`[queue-self-check-act] breaker closed for ${entry.reason} (repair ${entry.commit} landed)`);
      }
    } catch (error) {
      /* REPORT: a repair probe that fails closes nothing — the breaker stays open, and the next tick asks
         again (never a brake) */
      log.warn(`[queue-self-check-act] closeRepairedBreakers failed: ${(error && error.message) || error}`);
    }

    for (const fault of list) {
      if (!fault || typeof fault !== 'object' || !newlyFiring.has(String(fault.signature))) continue;
      try {
        let receipt = null;
        if (fault.fault === RULE_FAULT_HOLD_DOMINANCE) receipt = actHoldDominance(fault, { root, at, workdir, target });
        else if (fault.fault === RULE_FAULT_STARTS_BURNED_HELD) receipt = actStartsBurnedHeld(fault, { root });
        else if (fault.fault === RULE_FAULT_V_LAG) receipt = actVLag(fault);
        else if (fault.fault === RULE_FAULT_PHASE_WALLCLOCK) receipt = actPhaseWallclock(fault, { root });
        if (receipt) receipts[String(fault.signature)] = receipt;
      } catch (error) {
        /* REPORT: one fault's action that throws must not stop the others — the tick already reported the
           detection, and the next tick re-detects if the fault persists */
        log.warn(`[queue-self-check-act] action failed for ${fault.signature}: ${(error && error.message) || error}`);
      }
    }
    return receipts;
  }

  return act;
}

module.exports = {
  createRuleBreakerAct,
  RELEASE_HOW,
  RULE_FAULT_HOLD_DOMINANCE,
  RULE_FAULT_STARTS_BURNED_HELD,
  RULE_FAULT_V_LAG,
  RULE_FAULT_PHASE_WALLCLOCK,
};
