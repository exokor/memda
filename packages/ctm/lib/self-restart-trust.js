'use strict';

// Trust by cause, judging, demotion and promotion
//
// The owner-facing
// self_restart_false alarm is raised only by a false outcome of a restart that ACTUALLY happened
// (kind:'restart', outcome in RESTART_FALSE_OUTCOMES). A shadow_false still demotes and is
// still journaled and counted (outcomeStats), but it never raises the banner: shadow mode never
// restarts anything, so "a restart it judged unnecessary" would be false.
//
// PURE, exactly like lib/self-restart-policy.js: no file, no socket, no clock read, no timer. Every
// input — the pending judgement, the ticks since boot grace, the evidence object, the outcomes — is
// passed in, so the whole judge/demote/promote table can be driven with an injected `now` and no
// process at all. The runtime (lib/self-restart-watchdog.js) owns the probes, the evidence file read,
// the persistence and the journal; this module only decides.
//
// The one import is the policy module, for its DEFAULTS constants (PROMOTE_WINDOW_MS, ...) and its
// already-defined initialTrust / DECISIVE_CAUSES / ALL_CAUSES — imported, never copied, so a rule
// can never drift between the decision table and the judge.

const {
  DEFAULTS,
  DECISIVE_CAUSES,
  ALL_CAUSES,
  initialTrust,
} = require('./self-restart-policy');

const {
  PROMOTE_WINDOW_MS,
  PROMOTE_MIN_TRUE,
  SHADOW_PERSIST_MS,
  SHADOW_ESCALATE_MS,
  JUDGE_HEALTHY_TICKS,
  RECUR_WINDOW_MS,
  FALSE_FD_PCT,
  INTERRUPTED_SESSIONS_MAX,
} = DEFAULTS;

/** keep outcomes bounded so state.json cannot grow without limit. */
const OUTCOMES_MAX = 200;
/** outcomes older than this fall out of state.json and out of every rate.*/
const OUTCOME_WINDOW_MS = 30 * 24 * 3600_000;
/** the golden-signals alarm self_restart_false stands for 24 h after a false outcome. */
const FALSE_ALARM_MS = 24 * 3600_000;
/** a boot that finds a pending verdict this old with no ticks recorded grades it `unjudged`. */
const UNJUDGED_MAX_AGE_MS = 3600_000;

/** any of these demotes its cause to shadow (decisive causes included). */
const FALSE_OUTCOMES = Object.freeze(['unneeded', 'not_fixed', 'shadow_false']);
/** the false outcomes of a restart that HAPPENED.
 *  A `shadow_false` never restarts anything, so it is deliberately NOT here — it still demotes
 *  (FALSE_OUTCOMES and applyOutcome are unchanged) but raises no owner-facing banner. */
const RESTART_FALSE_OUTCOMES = Object.freeze(['unneeded', 'not_fixed']);
/** the outcomes judgeRestart can produce, and the ones the restart false-rate counts. */
const RESTART_OUTCOMES = Object.freeze(['fixed', 'unneeded', 'not_fixed', 'recurred']);
/** the outcomes judgeShadow can produce. */
const SHADOW_OUTCOMES = Object.freeze(['shadow_true', 'shadow_false', 'shadow_unknown']);
/** the "exclusions" a tick can carry and still not count toward the healthy run. */
const EXCLUDED_REASONS = Object.freeze(['boot_grace', 'resume', 'shutting_down']);

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isFalseOutcome(outcome) {
  return FALSE_OUTCOMES.includes(outcome);
}

/** a false outcome of a restart that actually happened. Shadow rows never qualify. */
function isRestartFalseRow(row) {
  return !!row && row.kind === 'restart' && RESTART_FALSE_OUTCOMES.includes(row.outcome);
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/** "the recorded peer answer was reached:true" — a hub that reached us proves we were up. */
function peerReached(peer) {
  if (!peer || typeof peer !== 'object') return false;
  if (peer.verdict === 'peer_disagrees') return true;
  return Array.isArray(peer.hubs) && peer.hubs.some((h) => h && h.reached === true);
}

/** the fault was confirmed before the restart — a decisive cause, or a confirming peer. */
function faultConfirmed(pending) {
  if (!pending || typeof pending !== 'object') return false;
  if (DECISIVE_CAUSES.includes(pending.cause)) return true;
  const peer = pending.peer;
  return !!(peer && typeof peer === 'object' && peer.verdict === 'confirmed');
}

/** unneeded: fd.pct < FALSE_FD_PCT with an empty process-local errno ring. */
function evidenceShowsNoFault(evidence) {
  if (!evidence || typeof evidence !== 'object') return false;
  const fd = evidence.fd;
  const pct = fd && typeof fd.pct === 'number' ? fd.pct : null;
  const ring = Array.isArray(evidence.recentErrors) ? evidence.recentErrors : [];
  return pct != null && pct < FALSE_FD_PCT && ring.length === 0;
}

/**
 * Judge a restart from the ticks the NEXT process recorded after its boot grace.
 *
 * Precedence: `not_fixed` (a same-cause fault observed after the restart — the strongest, direct
 * signal the restart changed nothing) beats `unneeded` (inferred from the capture-time evidence);
 * both are false for trust and demote. `fixed` needs a full run of JUDGE_HEALTHY_TICKS healthy
 * post-grace ticks AND the fault having been confirmed before the restart. No ticks at all is
 * `unjudged` — a process that never ran long enough to see anything.
 *
 * @param {object}   pending         { restartId, cause, verdictAt, evidenceId, peer }
 * @param {Array}    ticksAfterGrace [{ at, kind, cause, reason }] — non-excluded ticks since boot grace
 * @param {object}   [evidence]      the capture JSON (or null when the file is missing = unknown)
 * @returns {{ outcome: 'fixed'|'unneeded'|'not_fixed'|'unjudged'|null, why: string }}
 */
function judgeRestart(pending, ticksAfterGrace, evidence) {
  if (!pending || typeof pending !== 'object' || !pending.cause) {
    return { outcome: null, why: 'no_pending' };
  }
  const ticks = Array.isArray(ticksAfterGrace) ? ticksAfterGrace : [];
  if (ticks.length === 0) return { outcome: 'unjudged', why: 'no_ticks' };

  const cause = pending.cause;
  const first = ticks.slice(0, JUDGE_HEALTHY_TICKS);

  const bad = first.find((t) => t && t.kind === 'unhealthy' && t.cause === cause);
  if (bad) return { outcome: 'not_fixed', why: `unhealthy:${cause}@${bad.at}` };

  if (evidenceShowsNoFault(evidence)) return { outcome: 'unneeded', why: 'evidence_no_fault' };
  if (peerReached(pending.peer)) return { outcome: 'unneeded', why: 'peer_reached' };

  const allHealthy = first.length >= JUDGE_HEALTHY_TICKS && first.every((t) => t && t.kind === 'healthy');
  if (allHealthy && faultConfirmed(pending)) return { outcome: 'fixed', why: 'healthy_after_grace' };

  return { outcome: null, why: 'awaiting_ticks' };
}

/**
 * Judge a shadow verdict SHADOW_PERSIST_MS after it was recorded.
 *
 *   shadow_false   — a hub reached us (so a restart would have been unneeded), or the streak cleared.
 *   shadow_true    — a peer confirmed and the cause is still unhealthy.
 *   shadow_unknown — no peer answered and the fault persisted.
 *
 * @param {object} verdict    { id, cause, verdictAt, peer }
 * @param {Array}  ticksSince [{ at, kind, cause, reason }] — ticks observed since the verdict
 * @param {object} [peer]     the latest vantage answer { verdict, at, hubs }
 * @returns {{ outcome: 'shadow_true'|'shadow_false'|'shadow_unknown'|null, why: string }}
 */
function judgeShadow(verdict, ticksSince, peer) {
  if (!verdict || typeof verdict !== 'object' || !verdict.cause) {
    return { outcome: null, why: 'no_verdict' };
  }
  const ticks = Array.isArray(ticksSince) ? ticksSince : [];
  const p = peer || verdict.peer || null;

  if (peerReached(p)) return { outcome: 'shadow_false', why: 'peer_reached' };
  if (ticks.length === 0) return { outcome: null, why: 'no_ticks' };

  const last = ticks[ticks.length - 1];
  const stillUnhealthy = !!(last && last.kind === 'unhealthy' && last.cause === verdict.cause);
  if (!stillUnhealthy) return { outcome: 'shadow_false', why: 'streak_cleared' };
  if (p && typeof p === 'object' && p.verdict === 'confirmed') return { outcome: 'shadow_true', why: 'peer_confirmed' };
  return { outcome: 'shadow_unknown', why: 'no_peer' };
}

/**
 * recurred. A `fixed` restart whose cause gives a verdict again within RECUR_WINDOW_MS is
 * relabelled `recurred`. It does not demote — the restart did help — but escalates it.
 * Mutates and returns the same outcomes array.
 *
 * @param {Array}  outcomes [{ id, at, cause, kind, outcome, ... }]
 * @param {object} verdict  { cause, ... } the verdict that just arrived
 * @param {number} now
 * @returns {Array} the same array
 */
function relabelRecurred(outcomes, verdict, now) {
  const rows = Array.isArray(outcomes) ? outcomes : [];
  if (!verdict || typeof verdict !== 'object' || !verdict.cause) return rows;
  const at = num(now) || 0;
  let target = null;
  for (const row of rows) {
    if (!row || row.kind !== 'restart' || row.outcome !== 'fixed' || row.cause !== verdict.cause) continue;
    const rowAt = num(row.at);
    if (rowAt == null || at < rowAt || at - rowAt > RECUR_WINDOW_MS) continue;
    if (!target || rowAt > target.at) target = row;
  }
  if (target) target.outcome = 'recurred';
  return rows;
}

/**
 * An `unneeded`, `not_fixed` or `shadow_false` outcome demotes its cause to shadow on this
 * machine — decisive causes included — and restarts the promotion clock. Any other outcome
 * leaves trust untouched. Mutates and returns the same trust map.
 *
 * @param {object} trust   { [cause]: { mode, since, reason, outcomeId? } }
 * @param {object} outcome { id, cause, outcome }
 * @param {number} now
 * @returns {{ trust: object, demoted: string|null }}
 */
function applyOutcome(trust, outcome, now) {
  const map = trust && typeof trust === 'object' ? trust : {};
  const at = num(now) || 0;
  const o = outcome && typeof outcome === 'object' ? outcome : {};
  if (!o.cause || !isFalseOutcome(o.outcome)) return { trust: map, demoted: null };
  map[o.cause] = {
    mode: 'shadow',
    since: at,
    reason: o.outcome,
    outcomeId: o.id != null ? o.id : null,
  };
  return { trust: map, demoted: o.cause };
}

/**
 * A shadow cause moves to `restart` when all three hold: (a) it has been in shadow for at
 * least PROMOTE_WINDOW_MS; (b) no verdict for this cause was judged false in that window; (c) at
 * least PROMOTE_MIN_TRUE shadow verdicts were judged `shadow_true` in that window. Rule (c) means a
 * cause never observed stays in shadow — silence is not evidence. Mutates and returns the same map.
 *
 * @returns {{ trust: object, promoted: string[] }}
 */
function promote(trust, outcomes, now) {
  const map = trust && typeof trust === 'object' ? trust : {};
  const rows = Array.isArray(outcomes) ? outcomes : [];
  const at = num(now) || 0;
  const windowStart = at - PROMOTE_WINDOW_MS;
  const inWindow = (r) => r && typeof r.at === 'number' && r.at >= windowStart && r.at <= at;
  const promoted = [];
  for (const cause of ALL_CAUSES) {
    const entry = map[cause];
    if (!entry || entry.mode !== 'shadow') continue;
    const since = num(entry.since);
    if (since == null || at - since < PROMOTE_WINDOW_MS) continue;
    if (rows.some((r) => r && r.cause === cause && isFalseOutcome(r.outcome) && inWindow(r))) continue;
    const trues = rows.filter((r) => r && r.cause === cause && r.outcome === 'shadow_true' && inWindow(r)).length;
    if (trues < PROMOTE_MIN_TRUE) continue;
    map[cause] = { mode: 'restart', since: at, reason: 'promoted' };
    promoted.push(cause);
  }
  return { trust: map, promoted };
}

function emptyCounts() {
  return {
    fixed: 0, unneeded: 0, not_fixed: 0, recurred: 0,
    shadow_true: 0, shadow_false: 0, shadow_unknown: 0,
  };
}

/**
 * Per-cause outcome counts and the two rates, over the trailing 30 d window.
 *   falseRate       = (unneeded + not_fixed) / judged restarts
 *   shadowFalseRate = shadow_false / judged shadow verdicts
 *
 * @returns {{ byCause: object, falseRate: number, shadowFalseRate: number }}
 */
function outcomeStats(outcomes, now) {
  const rows = Array.isArray(outcomes) ? outcomes : [];
  const at = num(now) || 0;
  const windowStart = at - OUTCOME_WINDOW_MS;
  const byCause = {};
  let restartJudged = 0;
  let restartFalse = 0;
  let shadowJudged = 0;
  let shadowFalse = 0;
  for (const r of rows) {
    if (!r || typeof r.at !== 'number' || r.at < windowStart || r.at > at) continue;
    const cause = r.cause || 'unknown';
    if (RESTART_OUTCOMES.includes(r.outcome)) {
      const bucket = byCause[cause] || (byCause[cause] = emptyCounts());
      bucket[r.outcome] += 1;
      restartJudged += 1;
      if (r.outcome === 'unneeded' || r.outcome === 'not_fixed') restartFalse += 1;
    } else if (SHADOW_OUTCOMES.includes(r.outcome)) {
      const bucket = byCause[cause] || (byCause[cause] = emptyCounts());
      bucket[r.outcome] += 1;
      shadowJudged += 1;
      if (r.outcome === 'shadow_false') shadowFalse += 1;
    }
  }
  return {
    byCause,
    falseRate: restartJudged ? round3(restartFalse / restartJudged) : 0,
    shadowFalseRate: shadowJudged ? round3(shadowFalse / shadowJudged) : 0,
  };
}

/**
 * The newest RESTART false
 * outcome's `at` + 24 h, or null when no restart false outcome is inside its 24 h window. A
 * `shadow_false` row (kind:'shadow') never counts: shadow mode restarts nothing, so there is no
 * restart for the banner to report. Mutates nothing.
 */
function falseAlarmUntil(outcomes, now) {
  const row = lastFalseRestart(outcomes, now);
  return row ? row.at + FALSE_ALARM_MS : null;
}

/**
 * The outcome row behind falseAlarmUntil: the newest `kind:'restart'` row whose outcome is
 * `unneeded` or `not_fixed` whose `at + 24 h` is still in the future relative to `now`. Returns
 * `{ at, cause, outcome, restartId, interrupted, interruptedSessions }`, or null when there is none.
 * Mutates nothing.
 *
 * `interrupted` is the number of sessions the restart cut short (0 for an old row written
 * before this field existed). It is the closest measured cost of a needless restart, so the banner
 * decides top-banner vs quiet place from it.
 * `interruptedSessions` is the ids of those sessions (capped at record time; `[]` for an old
 * row). Ids only — the banner resolves titles at serve time, so no user text is stored here.
 */
function lastFalseRestart(outcomes, now) {
  const rows = Array.isArray(outcomes) ? outcomes : [];
  const at = num(now) || 0;
  let best = null;
  for (const r of rows) {
    if (!isRestartFalseRow(r)) continue;
    const rowAt = num(r.at);
    if (rowAt == null) continue;
    if (rowAt + FALSE_ALARM_MS <= at) continue; // outside the 24 h window
    if (best == null || rowAt > best.at) best = r;
  }
  if (best == null) return null;
  return {
    at: best.at,
    cause: best.cause != null ? best.cause : null,
    outcome: best.outcome,
    restartId: best.restartId != null ? best.restartId : null,
    interrupted: num(best.interrupted) || 0,
    interruptedSessions: Array.isArray(best.interruptedSessions)
      ? best.interruptedSessions.filter((id) => typeof id === 'string' && id !== '').slice(0, INTERRUPTED_SESSIONS_MAX)
      : [],
  };
}

/**
 * Keep outcomes to the newest OUTCOMES_MAX inside the 30 d window, in place. The runtime calls
 * this after every push so state.json can never grow without bound.
 */
function pruneOutcomes(outcomes, now) {
  if (!Array.isArray(outcomes)) return outcomes;
  const at = num(now) || 0;
  for (let i = outcomes.length - 1; i >= 0; i -= 1) {
    const r = outcomes[i];
    if (!r || typeof r.at !== 'number' || at - r.at > OUTCOME_WINDOW_MS || r.at > at) outcomes.splice(i, 1);
  }
  while (outcomes.length > OUTCOMES_MAX) outcomes.shift();
  return outcomes;
}

module.exports = {
  // API
  initialTrust,
  judgeRestart,
  judgeShadow,
  relabelRecurred,
  applyOutcome,
  promote,
  outcomeStats,
  // runtime helpers
  falseAlarmUntil,
  lastFalseRestart,
  pruneOutcomes,
  // constants (imported from DEFAULTS; re-exported for the runtime and the tests)
  PROMOTE_WINDOW_MS,
  PROMOTE_MIN_TRUE,
  SHADOW_PERSIST_MS,
  SHADOW_ESCALATE_MS,
  JUDGE_HEALTHY_TICKS,
  RECUR_WINDOW_MS,
  FALSE_FD_PCT,
  FALSE_ALARM_MS,
  OUTCOMES_MAX,
  OUTCOME_WINDOW_MS,
  UNJUDGED_MAX_AGE_MS,
  FALSE_OUTCOMES,
  RESTART_FALSE_OUTCOMES,
  RESTART_OUTCOMES,
  SHADOW_OUTCOMES,
  EXCLUDED_REASONS,
};
