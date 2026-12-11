'use strict';
// Hand-split for the file-size cap: the VALIDATED-TIP FENCE — the one publish decision
// the "does this result move the fence?" truth table, the origin
// bootstrap and the stale-fence observation/alarm — moved verbatim out of
// lib/landing/merge-first.js at that split. merge-first.js requires this module back and re-exports
// every name, so no caller changes.
//
// `landedChain` lives here with the fence it measures: `fenceStaleness` needs it to count
// how many landed commits V sits behind, and keeping it beside the fence is what lets the
// dependency run one way (merge-first -> fence, never back).
//
// MERGE: this module is the ONE hub merge-first.js requires, so it is
// where the verifier fence's branch additions land. Two groups this file used to hold are RE-EXPORTED
// unchanged from the modules they were moved to, so there is still exactly one definition
// of each name and `merge-first.js`'s public surface is unchanged:
//   * the PURE decision — `fenceDecision`/`fenceHoldReason`/`FENCE_HOLD_REASONS` — now in
//     ./fence-decision (`hold_load`/`load_attributed`, the uncovered-phase hold);
//   * the observation file and the printed lines — `shortSha`/`fenceStatePath`/`readFenceState`/
//     `noteFenceObservation`/`statusLines` — now in ./fence-status.
// `gatedTree` reads the proof store as the second "was this tree gated?" answer.

const queue = require('./queue');
const train = require('./train');
const proof = require('./proof');
const gate = require('./gate');
const state = require('./state');
const { loadTargetLandingConfig, gatesHash } = require('./config');
const { revParse, revParseOrNull, casUpdateRef, isAncestor, runGitRaw } = require('./git');
const { boolFlag, intFlag } = require('../env-flags');
const { fenceDecision, fenceHoldReason, FENCE_HOLD_REASONS } = require('./fence-decision');
const { shortSha, statusLines, fenceStatePath, readFenceState, noteFenceObservation } = require('./fence-status');

// The fence the ONE verifier advances — never `refs/heads/<target>`, so a verifier can never
// move the branch it certifies.
const VALIDATED_PREFIX = 'refs/landing/validated/';

function validatedRef(target) {
  return `${VALIDATED_PREFIX}${target}`;
}

// merge-first is the SOURCE default; `landing.admission: 'gate-first'` and
// `LAND_MERGE_FIRST=0` each restore today's behaviour. Read per call, never at load, so one test can
// see the environment its runner process was started with.
function admissionMode(config) {
  return (config && config.admission) || 'merge-first';
}

function admissionEnabled(config) {
  return admissionMode(config) === 'merge-first' && boolFlag('LAND_MERGE_FIRST', true);
}

// --- The validated-tip push fence ------------------------------------------------------

// On in source, off only when the operator says so (`LAND_VALIDATED_FENCE=0` restores
// the original publish for every path). It is ALSO off whenever admission is gate-first, because every
// tip is then gated before it lands — `refs/landing/validated/<target>` is what makes a MERGE-FIRST
// landing trustworthy, and a repository that never took merge-first has nothing to fence.
function fenceEnabled(config) {
  return boolFlag('LAND_VALIDATED_FENCE', true) && admissionEnabled(config);
}

function validatedTip(workdir, target) {
  return revParseOrNull(workdir, validatedRef(target));
}

// `shortSha` is re-exported from ./fence-status (the one 12-char spelling every fence
// line uses), required at the top of this file.

// A tree the GATE already decided is verified by construction — it is exactly the tree `verifierNeeded`
// skips, so a gate-first landing inside a merge-first repository (the `not_admitted`/`refused` fallback)
// still publishes. An unreadable object is not a verdict: the fence then decides on the ref alone.
//
// Two stores answer "was this tree gated?", both under the current gates hash (a changed `gates`
// invalidates every record in either):
//   * the tree-keyed verdict store (`gate.readCachedVerdict`: `verdicts/<tree>.json` and the durable
//     `verdicts/<tree>.pass.json`) — a gate THIS box ran, or replayed from its own cache;
//   * the (tree, planBaseTree)-keyed PROOF store — the PASS the
//     author's own commit gate wrote and the pool link moved between boxes (`forward.acceptProofs` →
//     `proof.recordProof`). A stranded box is exactly the one where only this store holds the tree.
//     The plan base is NOT derived from the commit (`proof.commitProofKey` names the commit's first
//     parent, which is only the LOCAL commit gate's base) and is NOT invented: a forwarded proof carries
//     the base its author's gate used, so the store is enumerated under the tree's prefix
//     (`proof.readTreeProof`, a read only).
// Nothing here writes, deletes or rewrites a proof or a ref.
function gatedTree(root, workdir, config, sha) {
  try {
    const tree = revParse(workdir, `${sha}^{tree}`);
    const hash = gatesHash(config.gates);
    if (gate.readCachedVerdict(root, tree, hash)) return true;
    return Boolean(proof.readTreeProof(root, { tree, gatesHash: hash }));
  } catch (error) {
    /* REPORT: an unreadable commit is not a cached verdict — the caller falls through to the ref check */
    return false;
  }
}

/**
 * "may this tip be published as `<target>`?" The ONE publish decision: every path that pushes
 * the target to origin asks exactly this, and only this.
 *
 * @returns {{ok: true, sha: string, mode: 'off'|'gated'|'validated'|'bootstrap', validated: string|null}
 *          |{ok: false, code: 'unvalidated_tip', sha: string, validated: string|null,
 *            publishable: string|null, message: string}}
 */
function fenceTip({ workdir, root = null, config, sha }) {
  const target = config.target;
  if (!fenceEnabled(config)) return { ok: true, sha, mode: 'off', validated: validatedTip(workdir, target) };
  const validated = validatedTip(workdir, target);
  if (validated && (validated === sha || isAncestor(workdir, sha, validated))) {
    return { ok: true, sha, mode: 'validated', validated };
  }
  if (root && gatedTree(root, workdir, config, sha)) return { ok: true, sha, mode: 'gated', validated };
  // Bootstrap: no fence ref exists on this box, so no tip can be "ahead of" it. The verifier creates the
  // ref on its first PASS, and every publish after that is fenced. (The runner's own origin half does
  // NOT publish in this state — see `originHalfTip` — so an admission can never leak an unvalidated tip;
  // this branch only keeps the original behaviour of an explicit `land sync` in a repository that has
  // never run a verifier.)
  if (validated === null) return { ok: true, sha, mode: 'bootstrap', validated: null };
  return {
    ok: false,
    code: 'unvalidated_tip',
    sha,
    validated,
    publishable: validated,
    message: `tip ${shortSha(sha)} is not at or behind ${validatedRef(target)} (${shortSha(validated)})`
      + ` — merge-first validates ${target} before origin moves`,
  };
}

/**
 * The sha the ORIGIN HALF may publish after a landing, while the fence is on:
 * the tip that just landed when it is verified, the validated tip when it is not, and NOTHING when
 * nothing has been validated yet. `null` means "publish nothing now" — the verifier's PASS calls back
 * in through `afterValidated`, so origin converges onto `refs/landing/validated/<target>` instead of
 * onto whatever main happens to be. Pure.
 */
function originHalfTip({ workdir, root = null, config, tip }) {
  if (!fenceEnabled(config)) return { sha: tip, mode: 'off' };
  const fence = fenceTip({ workdir, root, config, sha: tip });
  if (fence.ok && fence.mode !== 'bootstrap') return { sha: tip, mode: fence.mode };
  const validated = fence.ok ? null : fence.validated;
  return validated ? { sha: validated, mode: 'validated_behind' } : { sha: null, mode: 'nothing_validated' };
}

// The pure fence decision and the reason it held live in ./fence-decision
// (`fenceDecision`, `fenceHoldReason`, `FENCE_HOLD_REASONS`) — re-exported below, unchanged.

// --- Bootstrap the fence at origin --------------------------------------------------------

// The remote-tracking ref git keeps for `<remote>/<target>`, spelled explicitly — never the DWIM
// `origin/main`, which resolves through whatever the local config happens to prefer.
function remoteTrackingRef(remote, target) {
  return `refs/remotes/${remote}/${target}`;
}

/**
 * "the fence starts where the fleet already is". Origin holds what the fleet already
 * accepted, so a box whose `refs/landing/validated/<target>` has never been written starts at
 * `<remote>/<target>` — provided that commit is an ancestor of (or equal to) the target, so a fence can
 * never be created ahead of, or unrelated to, the branch it certifies. Publishing can therefore never
 * go behind origin, and the fence starts advancing at the first advance.
 *
 * `git update-ref` with the ALL-ZERO old value, so a fence another runner created between the read and
 * this write is never clobbered.
 *
 * @returns {{created: boolean, sha: string|null, reason: string}}
 */
function bootstrapValidated(workdir, target, remote = 'origin') {
  if (!boolFlag('LAND_FENCE_BOOTSTRAP', true)) return { created: false, sha: null, reason: 'flag_off' };
  const ref = validatedRef(target);
  const existing = revParseOrNull(workdir, ref);
  if (existing) return { created: false, sha: existing, reason: 'exists' };
  const sha = revParseOrNull(workdir, remoteTrackingRef(remote, target));
  if (!sha) return { created: false, sha: null, reason: 'no_remote' };
  const tip = revParseOrNull(workdir, train.targetRef(target));
  if (!tip) return { created: false, sha: null, reason: 'no_target' };
  if (sha !== tip && !isAncestor(workdir, sha, tip)) return { created: false, sha: null, reason: 'not_ancestor' };
  try {
    casUpdateRef(workdir, ref, sha, ''); // the zero old-oid: never clobbers a fence we did not read
    return { created: true, sha, reason: 'created' };
  } catch (error) {
    /* REPORT: the fence appeared (or moved) under this call — the next runner start sees `exists`, and
       nothing here overwrites a decision made elsewhere */
    return { created: false, sha: null, reason: `cas_lost: ${error.code || error.message}` };
  }
}

// The runner-start hook — ONE call per runner start, from `bin/land.js`'s drain, next
// to the other once-per-runner work. Never called from the verifier or from `land status`: only a
// runner may write the fence.
function bootstrapFence(ctx) {
  let config;
  try {
    config = loadTargetLandingConfig(ctx.cwd);
  } catch (error) {
    /* REPORT: unreadable policy — the job path surfaces the same error with its own failure code */
    return { created: false, sha: null, reason: 'no_config' };
  }
  if (!fenceEnabled(config)) return { created: false, sha: null, reason: 'fence_off' };
  return bootstrapValidated(ctx.cwd, config.target);
}

// The first-parent chain `base..tip`, oldest first — exactly the commits a sequence of admissions
// produced, since `train.landTrain`/`admitOne` fast-forward the target to each train in turn.
function landedChain(workdir, base, tip) {
  const res = runGitRaw(workdir, ['rev-list', '--first-parent', '--reverse', `${base}..${tip}`]);
  if (res.status !== 0) return [];
  return String(res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
}

// --- The stale fence, and its ONE alarm ----------------------------------------------------

// The observation file, its readers and the printed lines live in ./fence-status (merge-first.js
// sat at the 1500-line cap) — `fenceStatePath`/`readFenceState`/`noteFenceObservation`/`statusLines` are
// required at the top and re-exported below. The alarm below reads them through that module.
// How long a fence may sit behind its target before `land status` says STALE (2 h, from the
// 1–2 verifier runs/h measured in practice), and how many consecutive runs that left V where it was count
// as stuck whatever the clock says.
const FENCE_STALE_MS = 7200000;
const FENCE_STALE_RUNS = 3;
// How long ONE alarm for one V stands before it is raised again — 1 h in source. This
// is a DELIVERY cadence, not a threshold: an alarm fired once per V, ever, into an append-only file
// with no reader was one notification nobody ever saw. `intFlag`, so only a
// literal `'0'`/absent env decides the default — never a plist, `.env` or `.ctm.json` entry.
const FENCE_ALARM_INTERVAL_MS = 3600000;
// The metrics contract an EVENT row carries (a state-transition row stays at `state.CONTRACT`).
// `queue` keeps this private, so it is spelled here with the reason it is 2.
const EVENT_CONTRACT = 2;

function fenceStaleMs() {
  return intFlag('LAND_FENCE_STALE_MS', FENCE_STALE_MS);
}

function fenceAlarmIntervalMs() {
  return intFlag('LAND_FENCE_ALARM_INTERVAL_MS', FENCE_ALARM_INTERVAL_MS);
}

/**
 * Is the fence stale? `null` when there is nothing to alarm about: no observation yet, no
 * fence, or a fence that is already the target. Otherwise `{validated, behind, since, reason,
 * lastVerdict, identities}` once the target has been ahead of V for longer than `LAND_FENCE_STALE_MS`,
 * or three consecutive verifier runs left V where it was. Read-only; the alarm row is
 * `alarmFenceStale`'s job, and the fence is never silently disabled.
 */
function fenceStaleness(root, workdir, target, now = Date.now()) {
  const observation = readFenceState(root);
  if (!observation || !observation.validated) return null;
  const tip = revParseOrNull(workdir, train.targetRef(target));
  if (!tip || tip === observation.validated) return null;
  const behind = isAncestor(workdir, observation.validated, tip)
    ? landedChain(workdir, observation.validated, tip).length
    : null;
  const since = observation.since || null;
  const age = since === null ? null : now - Date.parse(since);
  const timedOut = Number.isFinite(age) && age >= fenceStaleMs();
  const stuck = Number(observation.unchanged || 0) >= FENCE_STALE_RUNS;
  if (!timedOut && !stuck) return null;
  return {
    validated: observation.validated,
    behind,
    since,
    reason: timedOut ? 'window' : 'unchanged_runs',
    lastVerdict: observation.lastVerdict || null,
    identities: Array.isArray(observation.identities) ? observation.identities : [],
  };
}

// ONE alarm per (V, interval). There is no job to hang this wake on — nobody landed the stale
// fence, the fence is behind because nothing verified what DID land — so it is a metrics EVENT row, the
// same append-only channel the fix-forward wake reaches a reader through. The observation file
// remembers which V was already alarmed and WHEN, so a second alarm inside the interval appends
// nothing. The alarm is DELIVERED, not just recorded — `notify` (the caller's existing
// phone/desktop seam) is called once per alarm, and a fence nobody acted on re-fires every interval
// instead of never.
//
// `notify` must not throw (a throw is REPORTed and the alarm row above it stands); an async notify owns
// its own rejection, exactly like the code-red notifier this is wired beside.
/**
 * @param {string} root the landing root (`<git-common-dir>/landing`)
 * @param {{validated: string, behind: number|null, since: string|null, reason: string,
 *          lastVerdict: string|null, identities: string[]}} stale the `fenceStaleness` result
 * @param {{notify?: Function|null, now?: number, intervalMs?: number|null}} [options]
 * @returns {object|null} the alarm (`{...stale, at}`) or `null` when there is nothing to raise
 */
function alarmFenceStale(root, stale, { notify = null, now = Date.now(), intervalMs = null } = {}) {
  if (!stale) return null;
  const observation = readFenceState(root);
  if (!observation || observation.validated !== stale.validated) return null;
  // Skip ONLY inside the last alarm's interval — an unparseable/absent `alarmAt` cannot prove the
  // interval elapsed, so it fires (a lost stamp costs a duplicate alarm, never a silent fence).
  const interval = Number.isFinite(intervalMs) ? intervalMs : fenceAlarmIntervalMs();
  if (observation.alarmed === stale.validated
    && now - Date.parse(observation.alarmAt) < interval) return null;
  const at = queue.nowIso();
  queue.appendMetric(root, {
    contract: EVENT_CONTRACT,
    event: 'fence_stale',
    validated: stale.validated,
    behind: stale.behind,
    since: stale.since,
    reason: stale.reason,
    lastVerdict: stale.lastVerdict,
    identities: stale.identities,
    at,
  });
  try {
    state.writeJsonAtomic(fenceStatePath(root), { ...observation, alarmed: stale.validated, alarmAt: at });
  } catch (error) {
    /* REPORT: the alarm row is on disk; a file we cannot stamp costs a duplicate row on the next read,
       never a lost alarm */
    console.warn(`[fence] alarm stamp not written: ${(error && error.message) || error}`);
  }
  if (typeof notify === 'function') {
    const sinceMs = stale.since ? Date.parse(stale.since) : NaN;
    try {
      notify({
        category: 'landing_fence_stale',
        severity: 'high',
        validated: stale.validated,
        behind: stale.behind,
        since: stale.since,
        ageMs: Number.isFinite(sinceMs) ? now - sinceMs : null,
        reason: stale.reason,
        lastVerdict: stale.lastVerdict,
        identities: stale.identities,
      });
    } catch (error) {
      /* REPORT: a push that throws must never lose the alarm — the row appended above is the record,
         and the next interval raises it again */
      console.warn(`[fence] alarm notify failed: ${(error && error.message) || error}`);
    }
  }
  return { ...stale, at };
}

// ── The recovery's SECOND emergency, and its own clock ─────────────────────────────────

/**
 * Is the fence RED on a tip main has moved past? `null` unless the observation records a
 * FAIL HOLD (`lastVerdict: 'FAIL'` + a `holdReason`) for a `validated` that IS behind the current
 * target tip.
 *
 * The staleness WINDOW (`fenceStaleness` above) is the ALARM's threshold, deliberately not the launch's:
 * a fence that has just FAILED and been left with an idle queue is the same emergency one hour earlier —
 * nothing is going to verify it, because the runner that failed exited and the queue is empty. What
 * stops the recovery from spinning is its own bound, the MEASURED verify period
 * (`fence-alarm-tick.js#fenceRecoveryBoundMs`), which is exactly one verify per verify: the loop can
 * never run faster than the work it starts. The reason string (`red_hold`) keeps it distinct from the
 * window/unchanged_runs readings in the logs. Read-only, never throws; a V that is not behind the tip
 * (`behind` null or 0 — a broken fence, or nothing to verify) is the alarm's business, never a launch's.
 */
function fenceRedHold(root, workdir, target) {
  const observation = readFenceState(root);
  if (!observation || !observation.validated) return null;
  // An INCONCLUSIVE hold (a phase root vanished, nothing measured) is re-verified too.
  if ((observation.lastVerdict !== 'FAIL' && observation.lastVerdict !== 'INCONCLUSIVE') || !observation.holdReason) return null;
  const tip = revParseOrNull(workdir, train.targetRef(target));
  if (!tip || tip === observation.validated) return null;
  const behind = isAncestor(workdir, observation.validated, tip)
    ? landedChain(workdir, observation.validated, tip).length
    : null;
  if (!behind) return null;
  return {
    validated: observation.validated,
    behind,
    since: observation.since || null,
    reason: 'red_hold',
    lastVerdict: observation.lastVerdict,
    identities: Array.isArray(observation.identities) ? observation.identities : [],
  };
}

// ── The RECOVERY clock ────────────────────────────────────────────────────────────────
// `alarmFenceStale`'s dedupe above is a DELIVERY clock: it answers "has this V been alarmed inside the
// interval". It was silently ALSO the LAUNCH clock, because `fence-alarm-tick.js#tickOnce` ran the
// recovery half only `if (alarm)`. Any other alarm writer therefore suppressed the launch, and
// `merge-first.js#statusReport` — i.e. `land status`, which CTM runs constantly through the per-session
// landing probe (`lib/api/landing.js#probeRepoWithCli`) — writes the SAME row and the SAME
// `alarmed`/`alarmAt` stamp. The failure is exactly that shape: V <sha>… red
// (`lastVerdict: FAIL`, `holdReason: unclassified_fail`), main ahead, queue idle for the hour —
// and the alarm was already stamped, so the tick's every beat inside
// the hour took the "already delivered" branch and `recover()` was never called.
// No recovery log was written for it.
//
// So the recovery keeps its OWN V-keyed stamp, beside the alarm's rather than instead of it: the two
// clocks can never be each other's bound, and the recovery's bound is the caller's MEASURED verify
// period (`fence-alarm-tick.js#fenceRecoveryBoundMs`), not the alarm's 1 h delivery interval.

/**
 * Is a launch DUE for this V? `true` unless the observation already stamped a recovery for the SAME V
 * inside `boundMs`. A changed V — or an observation that never carried a recovery stamp — is always
 * due: a new V has never been recovered, and a stamp we cannot parse cannot prove one was. Pure over
 * the observation its caller read, so a caller that already holds it (the tick) pays one read.
 */
function fenceRecoveryDue(observation, validated, now, boundMs) {
  if (!validated) return true;
  if (!observation || observation.validated !== validated) return true;
  const at = Date.parse(observation.recoveredAt);
  if (!Number.isFinite(at)) return true;
  return now - at >= (Number.isFinite(boundMs) ? boundMs : 0);
}

/** Did this observation stamp a recovery for `validated`? The cheap guard before the bound is
 *  measured — a V with no launch on record is due whatever the period says, so no metrics read. */
function fenceRecoveryStamped(observation, validated) {
  return Boolean(validated) && Boolean(observation)
    && observation.validated === validated
    && Number.isFinite(Date.parse(observation.recoveredAt));
}

/**
 * Stamp the recovery clock for V — the launch that was started, and when. Kept only while the
 * observation is still ABOUT that V (`noteFenceObservation`'s V-keyed reset drops both fields with the
 * rest of the record when V changes, so an old stamp can never bound a new fence).
 * @returns {boolean} whether the stamp was written; a write failure is REPORTed, never thrown
 */
function stampFenceRecovery(root, validated, at) {
  const observation = readFenceState(root);
  if (!observation || observation.validated !== validated) return false;
  try {
    state.writeJsonAtomic(fenceStatePath(root), { ...observation, recovered: validated, recoveredAt: at });
    return true;
  } catch (error) {
    /* REPORT: the launch already happened — losing the stamp costs one extra launch on the next tick,
       never a lost recovery, and a fence observation must never throw into a timer */
    console.warn(`[fence] recovery stamp not written: ${(error && error.message) || error}`);
    return false;
  }
}

module.exports = {
  VALIDATED_PREFIX,
  validatedRef,
  admissionMode,
  admissionEnabled,
  fenceEnabled,
  fenceTip,
  originHalfTip,
  validatedTip,
  fenceDecision,
  FENCE_HOLD_REASONS,
  fenceHoldReason,
  remoteTrackingRef,
  bootstrapValidated,
  bootstrapFence,
  landedChain,
  FENCE_STALE_MS,
  FENCE_STALE_RUNS,
  FENCE_ALARM_INTERVAL_MS,
  fenceStaleMs,
  fenceAlarmIntervalMs,
  fenceStatePath,
  readFenceState,
  noteFenceObservation,
  fenceStaleness,
  fenceRedHold,
  alarmFenceStale,
  fenceRecoveryDue,
  fenceRecoveryStamped,
  stampFenceRecovery,
  shortSha,
  statusLines,
};
