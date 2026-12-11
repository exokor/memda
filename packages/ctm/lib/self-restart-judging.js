'use strict';

// the self-restart JUDGING runtime — the rules for promotion by cause, judging every
// restart and every shadow verdict, and automatic demotion.
//
// Extracted from lib/self-restart-watchdog.js so the watchdog closure stays a probe/timer/decision
// loop: this module owns the STATE the judging needs — the post-grace ticks a pending verdict is
// judged from, the bounded ring of recent ticks the shadow judge reads, the open shadow verdicts and
// which of them were already judged, and the hourly promotion clock. The decision table itself lives
// in lib/self-restart-trust.js, pure; this file only sequences it and persists/journals the result.
//
// It owns no I/O of its own. Everything it mutates or writes is injected: `getState()` names the
// live v2 state object (the watchdog swaps it on every `policy.step`), `persist()` is the atomic
// state write, `readEvidence(evidenceId)` reads the capture a pending verdict named, and `journal`
// appends one lifecycle row. So the watchdog keeps owning the file layout, and a test can drive the
// whole judging table with nothing but fakes.

const trust = require('./self-restart-trust');
const { DEFAULTS, DECISIVE_CAUSES } = require('./self-restart-policy');

/** run the promotion sweep this often (once an hour). */
const PROMOTE_INTERVAL_MS = 3600_000;
/** how many recent ticks the shadow judge keeps to decide whether a streak cleared. */
const RECENT_TICKS_MAX = 64;

/** (i): the escalate actions that open an incident. `escalate` is the only action type. */
const ESCALATE_ACTION = 'escalate';
/** (ii): the two judged restart outcomes that open an incident. */
const INCIDENT_OUTCOMES = Object.freeze(['recurred', 'not_fixed']);
/** (iii): the shadow outcomes whose still-unhealthy cause opens an incident after the window. */
const INCIDENT_SHADOW_OUTCOMES = Object.freeze(['shadow_true', 'shadow_unknown']);
/**
 * which tick causes mean the machine is NOT healthy enough to spawn its own debugger. A
 * process-local errno (`fd_exhausted`, `outbound_local_errno` — DECISIVE_CAUSES) is the machine
 * failing at its own resources; a `main_*` cause is its own loopback listener failing. A `lan_*`
 * cause is deliberately NOT here: a LAN-only fault leaves the box healthy enough to spawn.
 */
const LOCAL_UNHEALTHY_CAUSES = Object.freeze([...DECISIVE_CAUSES, 'main_reset', 'main_timeout']);

/**
 * a `main_*` unhealthy tick means the box's OWN loopback listener is failing, so it
 * is never healthy enough to spawn its own debugger. Matched by PREFIX rather than the enumerated
 * pair above, so any future `main_*` classification is caught without a second list to keep in step.
 */
function isLocalUnhealthyCause(cause) {
  const text = cause === undefined || cause === null ? '' : String(cause);
  return LOCAL_UNHEALTHY_CAUSES.includes(text) || text.startsWith('main_');
}

function errText(err) {
  if (err == null) return null;
  if (typeof err === 'string') return err;
  return err.code ? `${err.code}: ${err.message || String(err)}` : (err.message || String(err));
}

/**
 * A decisive cause (`fd_exhausted`, `outbound_local_errno`)
 * opens its incident on an UNHEALTHY tick of that cause, so `openIncident` records `local:false` —
 * correct at that instant, because a box at EMFILE cannot spawn. On a box with no hub the hub hand-off
 * is a no-op (`reportIncidentTick` has no `reportIncident`), so nothing would ever launch. So the moment
 * the machine's OWN health evidence says it can spawn again (`localHealthy()`: 10 healthy ticks, fd.pct
 * < 0.5, a supervisor present), an open, unacked, still-`local:false` incident is handed over LOCALLY —
 * the machine's own health, not hub unreachability, is what asks for. An incident a hub already
 * ACKED is the hub's: never flipped.
 *
 * Module-scope so the judging factory keeps its frozen own-line budget; the closures it needs arrive in
 * `deps`. Runs after `maybeCloseIncident` (a closed incident is gone) and `reportIncidentTick` (a hub
 * that acks this tick claims it first), so the two never race for the same record.
 *
 * @returns {Promise<object|null>} the hand-over detail, or null when there was nothing to hand over
 */
async function handOverLocalIncident({ getState, persist, journal, log, incidentSink, localHealthy }, at) {
  const state = getState();
  const inc = state && typeof state === 'object' ? state.incident : null;
  if (!inc || typeof inc !== 'object') return null;
  if (inc.local !== false) return null;   // already local: nothing to flip
  if (inc.acked === true) return null;    // an acked incident is the hub's
  if (!localHealthy()) return null;       // not healthy enough yet — keep waiting, never spawn blind
  inc.local = true;
  inc.localSince = at;
  await persist();
  journal({ v: 1, kind: 'self-restart-incident-local', at, id: inc.id || null, key: inc.key });
  log('self-restart.incident-local', { level: 'warn', key: inc.key, cause: inc.cause });
  if (incidentSink && typeof incidentSink.emit === 'function') {
    try {
      incidentSink.emit(inc);
    } catch (err) {
      // REPORT: same disposition as the opening emit in `openIncident` — a throw in the caller's launch
      // path must never abort a tick whose hand-over is already durable.
      log('self-restart.incident-sink-failed', { level: 'error', key: inc.key, error: errText(err) });
    }
  }
  return { key: inc.key, id: inc.id || null, cause: inc.cause, localSince: at };
}

/** createJudgingRuntime(deps) → the judging surface the watchdog calls each tick.
 * @param {object}   deps
 * @param {Function} deps.getState     () => the live v2 state object (its `.outcomes`/`.trust`/`.pendingJudgement` are read and mutated)
 * @param {Function} [deps.persist]    async () => void — the atomic state write (the watchdog's writeState)
 * @param {Function} [deps.readEvidence] async (evidenceId) => object|null — the capture, or null when missing (= unknown)
 * @param {Function} [deps.journal]    (row) => void — best-effort lifecycle append
 * @param {Function} [deps.log]        (event, meta) => void
 * @param {Function} [deps.now]        () => epoch-ms
 * @param {object} [deps.incident] the incident sink holder `{ meta(), emit(record) }`
 * @param {Function} [deps.fdPct]      () => number|null — the current fd pressure (`fd.pct < 0.5`)
 * @param {Function} [deps.supervisorPresent] () => boolean — "a supervisor is present"
 * @param {Function} [deps.reportIncident] async (incident) => { acked, hubInstanceId } — the box's
 * hub hand-off (`selfRestart.incident`); ABSENT = no hub, so a hub-routed incident is only
 * ever reported by the sink's own opening emit.
 */
function createJudgingRuntime(deps = {}) {
  const getState = typeof deps.getState === 'function' ? deps.getState : () => ({});
  const persist = typeof deps.persist === 'function' ? deps.persist : async () => {};
  const readEvidence = typeof deps.readEvidence === 'function' ? deps.readEvidence : async () => null;
  const journal = typeof deps.journal === 'function' ? deps.journal : () => {};
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const incidentSink = deps.incident && typeof deps.incident === 'object' ? deps.incident : null;
  const fdPct = typeof deps.fdPct === 'function' ? deps.fdPct : () => null;
  const supervisorPresent = typeof deps.supervisorPresent === 'function' ? deps.supervisorPresent : () => false;
  const reportIncident = typeof deps.reportIncident === 'function' ? deps.reportIncident : null;

  let postGraceTicks = [];          // non-excluded ticks since boot grace, for the pending verdict
  let recentTicks = [];             // a bounded ring of the last ticks, for the shadow judge
  let shadowVerdicts = [];          // open shadow verdicts awaiting their +SHADOW_PERSIST_MS judgement
  const judgedShadowIds = new Set(); // verdicts already judged — one shadow outcome per verdict, never a loop
  let shadowEscalations = [];       // (iii): shadow verdicts awaiting their +SHADOW_ESCALATE_MS check
  let lastPromoteAt = 0;

  function stateOf() {
    const s = getState();
    return s && typeof s === 'object' ? s : {};
  }

  // ------------------------------------------------------------------ incidents

  /**
   * is this machine healthy enough to spawn its own debugger session? The last
   * JUDGE_HEALTHY_TICKS ticks carry no local-errno and no `main_*` cause, fd pressure is under the
   * false threshold, and a supervisor is present. An unknown fd reading is NOT treated as
   * pressure (the tick causes above carry the health decision); a missing window is not healthy.
   */
  function localHealthy() {
    const window = recentTicks.slice(-DEFAULTS.JUDGE_HEALTHY_TICKS);
    if (window.length === 0) return false;
    if (window.some((t) => t && t.kind === 'unhealthy' && isLocalUnhealthyCause(t.cause))) return false;
    const pct = fdPct();
    if (typeof pct === 'number' && Number.isFinite(pct) && pct >= DEFAULTS.FALSE_FD_PCT) return false;
    return supervisorPresent() === true;
  }

  function incidentKeyOf(cause) {
    const meta = incidentSink && typeof incidentSink.meta === 'function' ? (incidentSink.meta() || {}) : {};
    const machineId = meta.machineId === undefined || meta.machineId === null ? '' : String(meta.machineId);
    return `${machineId || 'unknown'}:${cause}`;
  }

  /** open ONE incident for a trigger. The key is `${machineId}:${cause}`; while an incident with
   * that key is open, a second trigger on it is a no-op, and a different cause replaces the
   * slot (the newest fault is the one a debugger should see). The record is persisted, journalled and
   * handed to the injectable sink exactly once.
   * The recovery clock (`lastFaultAt`) is set at open and pushed out by every later
   * fault on the same key — a same-key trigger here, and a same-cause unhealthy tick in `noteTick`. So
   * an incident whose cause keeps recurring is never closed over (see `maybeCloseIncident`).
   * @returns {Promise<object|null>} the record, or null when one was already open for this key
   */
  async function openIncident({ cause, trigger, evidenceId = null } = {}, at) {
    const causeText = cause === undefined || cause === null ? '' : String(cause);
    if (!causeText) return null;
    const state = stateOf();
    const key = incidentKeyOf(causeText);
    const existing = state.incident;
    if (existing && typeof existing === 'object' && String(existing.key) === key) {
      // a same-key trigger is a no-op on the record (the debugger keeps the original), but it IS
      // a fresh fault on that key — push the recovery clock out so it cannot close while it recurs.
      existing.lastFaultAt = at;
      await persist();
      return null;
    }
    const meta = incidentSink && typeof incidentSink.meta === 'function' ? (incidentSink.meta() || {}) : {};
    const local = localHealthy();
    const record = {
      id: `${key}:${at}`,
      key,
      cause: causeText,
      trigger: String(trigger || ''),
      openedAt: at,
      lastFaultAt: at,          // the newest fault instant for this key
      reported: false,          // `reported`: a hub has acknowledged this incident
      acked: false,             // the resend stops the moment this flips true
      // / the opening tick's own sink emit IS the first hub hand-off, so a HUB-ROUTED
      // incident starts its 5 min resend clock here; a local one is never reported at all.
      reportedAt: local ? null : at,
      evidenceId: evidenceId == null ? null : String(evidenceId),
      synthetic: meta.synthetic === true,
      local,
      agent: null,
    };
    state.incident = record;
    await persist();
    journal({
      v: 1, kind: 'self-restart-incident', at, id: record.id, key, cause: causeText,
      trigger: record.trigger, local: record.local, synthetic: record.synthetic,
    });
    log('self-restart.incident', { level: 'warn', cause: causeText, trigger: record.trigger, key });
    if (incidentSink && typeof incidentSink.emit === 'function') {
      try {
        incidentSink.emit(record);
      } catch (err) {
        // REPORT: the sink is the caller's launch path; a throw in it must never abort the tick that
        // just persisted the incident (the incident is already durable and re-emitted on demand).
        log('self-restart.incident-sink-failed', { level: 'error', key, error: errText(err) });
      }
    }
    return record;
  }

  // ------------------------------------------------------------------ the incident lifecycle

  /** How many of the newest recorded ticks are `healthy` AND strictly newer than
   * `sinceAt`. The recovery close rule needs JUDGE_HEALTHY_TICKS of them in a row.
   * Called with the incident's `lastFaultAt`, not `openedAt` — a recurring fault is never
   * closed over by an older healthy window.
   */
  function healthyStreakAfter(sinceAt) {
    let count = 0;
    for (let i = recentTicks.length - 1; i >= 0; i -= 1) {
      const tick = recentTicks[i];
      if (!tick || typeof tick.at !== 'number' || tick.at <= sinceAt) break;
      if (tick.kind !== 'healthy') break;
      count += 1;
    }
    return count;
  }

  /** close the open incident. No close rule is stated and
   * no incident can stay open forever, so this fallback is used:
   * (b) `expired`   — INCIDENT_EXPIRE_MS (24 h) after `openedAt`: the hard bound, unchanged.
   *   (a) `recovered` — RECUR_WINDOW_MS (6 h, DEFAULTS) with NO same-cause fault (i.e. `at -
   *       lastFaultAt >= RECUR_WINDOW_MS`) AND the last JUDGE_HEALTHY_TICKS judged ticks healthy.
   * A recurring fault is exactly what the debugger is for, so its incident must
   * stay open across recurrences — the recovery clock is the LAST fault on the key, never the open time,
   * and it is pushed out by a same-key trigger (`openIncident`) and by every same-cause unhealthy tick
   * (`noteTick`). Closing frees the key, so a long-quiet cause may open a fresh incident later;
   * per-key cap still governs the relaunch, independently of this close.
   * @returns {Promise<{key: string, reason: string}|null>}
   */
  async function maybeCloseIncident(at) {
    const state = stateOf();
    const inc = state.incident;
    if (!inc || typeof inc !== 'object') return null;
    const openedAt = typeof inc.openedAt === 'number' ? inc.openedAt : at;
    const lastFaultAt = typeof inc.lastFaultAt === 'number' ? inc.lastFaultAt : openedAt;
    let reason = null;
    if (at - openedAt >= DEFAULTS.INCIDENT_EXPIRE_MS) reason = 'expired';
    else if (at - lastFaultAt >= DEFAULTS.RECUR_WINDOW_MS
      && healthyStreakAfter(lastFaultAt) >= DEFAULTS.JUDGE_HEALTHY_TICKS) reason = 'recovered';
    if (!reason) return null;
    state.incident = null;
    await persist();
    journal({
      v: 1, kind: 'self-restart-incident-closed', at, id: inc.id || null, key: inc.key,
      cause: inc.cause, reason, openedAt,
    });
    log('self-restart.incident-closed', { level: 'info', key: inc.key, reason });
    return { key: inc.key, reason };
  }

  /** (box side): while a HUB-ROUTED incident is open and unacknowledged, re-send it to the hub
   * at most once per INCIDENT_RESEND_MS, and stop the moment a hub acks (or the incident closes —
   * `maybeCloseIncident` runs first, so a closed incident is no longer here to send). A LOCAL incident
   * is never reported: this machine launches it itself, and a machine with no hub has no
   * `reportIncident` at all.
   * @returns {Promise<object|null>} the report result, or null when nothing was sent this tick
   */
  async function reportIncidentTick(at) {
    if (!reportIncident) return null;
    const state = stateOf();
    const inc = state.incident;
    if (!inc || typeof inc !== 'object') return null;
    if (inc.local !== false) return null;
    if (inc.acked === true) return null;
    const last = typeof inc.reportedAt === 'number' ? inc.reportedAt : null;
    if (last != null && at - last < DEFAULTS.INCIDENT_RESEND_MS) return null;
    inc.reportedAt = at;
    try {
      const answer = await reportIncident(inc);
      inc.acked = !!(answer && answer.acked === true);
    } catch (err) {
      // REPORT: a hub that cannot be reached leaves the incident unacked and still open, so the next
      // tick past the 5 min window resends it (the box keeps `reported:false` and retries).
      inc.acked = false;
      log('self-restart.incident-report-failed', { level: 'warn', key: inc.key, error: errText(err) });
    }
    inc.reported = inc.acked === true;
    await persist();
    journal({
      v: 1, kind: 'self-restart-incident-reported', at, id: inc.id || null, key: inc.key, acked: inc.acked,
    });
    return { key: inc.key, acked: inc.acked };
  }

  /** The one per-tick incident entry point the watchdog calls: close first (a closed incident is never
   * re-sent), then the resend, then the deferred local launch (module-scope helper, so this
   * factory keeps its frozen own-line budget). Ordering is the contract — "stop when it is closed", and
   * a hub that acks this tick keeps the incident.
   */
  async function incidentTick(at) {
    const closed = await maybeCloseIncident(at);
    const reported = await reportIncidentTick(at);
    const handedLocal = await handOverLocalIncident({
      getState, persist, journal, log, incidentSink, localHealthy,
    }, at);
    return { closed, reported, handedLocal };
  }

  /** (i): the policy's `escalate` action (local budget or pool_cap) opens an incident. */
  async function noteAction(action, at) {
    if (!action || action.type !== ESCALATE_ACTION) return null;
    return openIncident({
      cause: action.cause,
      trigger: action.reason ? `${ESCALATE_ACTION}:${action.reason}` : ESCALATE_ACTION,
      evidenceId: action.evidenceId || null,
    }, at);
  }

  /**
   * (iii): a shadow verdict whose cause is STILL unhealthy SHADOW_ESCALATE_MS after the verdict
   * opens an incident. Each shadow verdict gets exactly one check, at its own +window; a cleared
   * fault retires the check without an incident.
   */
  async function escalateShadows(at) {
    if (shadowEscalations.length === 0) return null;
    const keep = [];
    let first = null;
    for (const entry of shadowEscalations) {
      if (at < entry.escalateAt) { keep.push(entry); continue; }
      const last = recentTicks.length ? recentTicks[recentTicks.length - 1] : null;
      const stillUnhealthy = !!(last && last.kind === 'unhealthy' && last.cause === entry.cause);
      if (stillUnhealthy) {
        const record = await openIncident({ cause: entry.cause, trigger: 'shadow_escalate', evidenceId: null }, at);
        if (record && !first) first = record;
      }
    }
    shadowEscalations = keep;
    return first;
  }

  function rememberShadowEscalation(entry) {
    if (!entry || !entry.id) return;
    if (shadowEscalations.some((e) => e.id === entry.id)) return;
    shadowEscalations.push({
      id: entry.id,
      cause: entry.cause,
      verdictAt: entry.verdictAt,
      escalateAt: entry.verdictAt + DEFAULTS.SHADOW_ESCALATE_MS,
    });
  }

  /** persist one judged outcome, demote its cause when false, and journal it. */
  async function recordOutcome(row, at) {
    const state = stateOf();
    if (!Array.isArray(state.outcomes)) state.outcomes = [];
    state.outcomes.push(row);
    trust.pruneOutcomes(state.outcomes, at);
    const applied = trust.applyOutcome(state.trust, row, at);
    await persist();
    const level = trust.FALSE_OUTCOMES.includes(row.outcome) ? 'warn' : 'info';
    journal({
      v: 1, kind: 'self-restart-outcome', at, id: row.id, cause: row.cause,
      outcome: row.outcome, judged: row.kind, restartId: row.restartId || null,
      evidenceId: row.evidenceId || null, demoted: applied.demoted,
    });
    log('self-restart.outcome', {
      level, cause: row.cause, outcome: row.outcome, judged: row.kind, demoted: applied.demoted,
    });
    if (applied.demoted) {
      log('self-restart.demoted', { level: 'warn', cause: applied.demoted, outcome: row.outcome });
    }
    // (ii): not_fixed is a machine the restart did not help — the agent's case.
    if (INCIDENT_OUTCOMES.includes(row.outcome)) {
      await openIncident({ cause: row.cause, trigger: row.outcome, evidenceId: row.evidenceId || null }, at);
    }
    return applied;
  }

  /** Finish the pending verdict: record the outcome, clear it, and start the next process clean. */
  async function finishRestartOutcome(pendingRow, verdict, at) {
    const id = `${pendingRow.verdictAt || at}:${pendingRow.cause}:${verdict.outcome}`;
    // Clear BEFORE recordOutcome's persist, so the cleared verdict is what reaches disk: cleared after
    // it, the next boot re-read the same pendingJudgement and judged one restart again.
    stateOf().pendingJudgement = null;
    postGraceTicks = [];
    await recordOutcome({
      id,
      at,
      cause: pendingRow.cause,
      kind: 'restart',
      outcome: verdict.outcome,
      restartId: pendingRow.restartId || null,
      evidenceId: pendingRow.evidenceId || null,
      peer: pendingRow.peer || null,
      // the sessions the restart interrupted, carried from the pending judgement so the
      // banner can name the cost. An old pending row with no field reads as 0.
      interrupted: typeof pendingRow.interrupted === 'number' && Number.isFinite(pendingRow.interrupted)
        ? pendingRow.interrupted
        : 0,
      // the ids of those sessions (never titles), carried so the banner can link each one. An
      // old pending row with no field reads as an empty list.
      interruptedSessions: Array.isArray(pendingRow.interruptedSessions)
        ? pendingRow.interruptedSessions.slice()
        : [],
    }, at);
  }

  /**
   * unjudged. Once, at boot: a pending verdict older than UNJUDGED_MAX_AGE_MS with no ticks
   * recorded means the prior process never ran long enough to see anything. Recorded only.
   */
  async function bootJudgement() {
    const pendingRow = stateOf().pendingJudgement;
    if (!pendingRow || typeof pendingRow !== 'object') return;
    const age = now() - (typeof pendingRow.verdictAt === 'number' ? pendingRow.verdictAt : 0);
    if (age > trust.UNJUDGED_MAX_AGE_MS) {
      await finishRestartOutcome(pendingRow, { outcome: 'unjudged', why: 'no_ticks' }, now());
    }
  }

  function isExcludedTick(tick) {
    return !tick || trust.EXCLUDED_REASONS.includes(tick.reason);
  }

  /**
   * Each tick, while a pending verdict is open, collect the non-excluded post-grace tick and
   * re-judge from the ticks so far. The judgement is decided the moment it is decidable.
   */
  async function judgePendingTick(pendingRow, at, tick) {
    if (!pendingRow || typeof pendingRow !== 'object') return;
    if (!isExcludedTick(tick)) postGraceTicks.push({ at, kind: tick.kind, cause: tick.cause, reason: tick.reason });
    if (postGraceTicks.length === 0) return; // nothing but excluded ticks so far
    const evidence = await readEvidence(pendingRow.evidenceId);
    const verdict = trust.judgeRestart(pendingRow, postGraceTicks, evidence);
    if (verdict.outcome) await finishRestartOutcome(pendingRow, verdict, at);
  }

  /** recurred. A `fixed` restart whose cause recurs inside the window is relabelled. */
  async function relabelIfRecurred(verdict, at) {
    const state = stateOf();
    if (!Array.isArray(state.outcomes)) return;
    const wasRecurred = state.outcomes.some((r) => r && r.cause === verdict.cause && r.outcome === 'recurred');
    trust.relabelRecurred(state.outcomes, { cause: verdict.cause }, at);
    const row = state.outcomes.find((r) => r && r.kind === 'restart' && r.outcome === 'recurred' && r.cause === verdict.cause);
    if (!wasRecurred && row) {
      await persist();
      journal({ v: 1, kind: 'self-restart-recurred', at, id: row.id, cause: row.cause, restartId: row.restartId || null });
      log('self-restart.recurred', { level: 'warn', cause: row.cause });
      // (ii): a fault that came back inside RECUR_WINDOW_MS — the restart helped, then stopped
      // helping. The agent gets the case the machine cannot fix by restarting.
      await openIncident({ cause: row.cause, trigger: 'recurred', evidenceId: row.evidenceId || null }, at);
    }
  }

  /** remember this tick in the bounded ring the shadow judge reads.: an
   * UNHEALTHY tick of the open incident's own cause is a fresh fault on that key, so it pushes the
   * recovery clock out — the incident cannot close while its cause is still recurring.
   */
  function noteTick(tick, at) {
    recentTicks.push({ at, kind: tick.kind, cause: tick.cause, reason: tick.reason });
    while (recentTicks.length > RECENT_TICKS_MAX) recentTicks.shift();
    const inc = stateOf().incident;
    if (inc && typeof inc === 'object' && tick && tick.kind === 'unhealthy' && tick.cause === inc.cause) {
      inc.lastFaultAt = at;
    }
  }

  /** Remember a shadow verdict once (keyed by its id) so it can be judged at +SHADOW_PERSIST_MS. */
  function rememberShadow(verdict, peer, at) {
    if (!verdict || !verdict.id) return;
    if (judgedShadowIds.has(verdict.id)) return;
    if (shadowVerdicts.some((v) => v.id === verdict.id)) return;
    shadowVerdicts.push({
      id: verdict.id,
      cause: verdict.cause,
      verdictAt: typeof verdict.verdictAt === 'number' ? verdict.verdictAt : at,
      peer: peer || null,
    });
  }

  /** Judge each shadow verdict SHADOW_PERSIST_MS after it was recorded. */
  async function judgeShadowVerdicts(at) {
    if (shadowVerdicts.length === 0) return;
    const open = [];
    for (const entry of shadowVerdicts) {
      if (at - entry.verdictAt < trust.SHADOW_PERSIST_MS) { open.push(entry); continue; }
      const ticksSince = recentTicks.filter((t) => t && t.at > entry.verdictAt);
      const verdict = trust.judgeShadow({ cause: entry.cause, verdictAt: entry.verdictAt }, ticksSince, entry.peer);
      if (!verdict.outcome) { open.push(entry); continue; }
      judgedShadowIds.add(entry.id);
      // (iii): a shadow fault that persists is the case a restart can never fix; arm its 60-min
      // escalation check. A shadow_false verdict is a cleared fault and is never armed.
      if (INCIDENT_SHADOW_OUTCOMES.includes(verdict.outcome)) rememberShadowEscalation(entry);
      await recordOutcome({
        id: `${entry.verdictAt}:${entry.cause}:${verdict.outcome}`,
        at,
        cause: entry.cause,
        kind: 'shadow',
        outcome: verdict.outcome,
        evidenceId: null,
        peer: entry.peer,
      }, at);
    }
    shadowVerdicts = open;
  }

  /** Once an hour, promote every shadow cause that has earned it, and journal each. */
  async function promoteTick(at) {
    if (at - lastPromoteAt < PROMOTE_INTERVAL_MS) return;
    lastPromoteAt = at;
    const state = stateOf();
    const { promoted } = trust.promote(state.trust, state.outcomes, at);
    if (promoted.length === 0) return;
    await persist();
    for (const cause of promoted) {
      journal({ v: 1, kind: 'self-restart-promoted', at, cause });
      log('self-restart.promoted', { level: 'warn', cause });
    }
  }

  /** The snapshot's fields: the outcome rates and the self_restart_false alarm input. */
  function stats(at) {
    const outcomes = stateOf().outcomes;
    const rows = Array.isArray(outcomes) ? outcomes : [];
    return {
      outcomes: trust.outcomeStats(rows, at),
      falseAlarmUntil: trust.falseAlarmUntil(rows, at),
      // (watchdog-false-alarm-banner-): the row behind falseAlarmUntil, so the banner
      // item can name WHEN and WHICH cause. null when no restart false outcome is inside the window.
      lastFalseRestart: trust.lastFalseRestart(rows, at),
    };
  }

  return {
    bootJudgement,
    relabelIfRecurred,
    noteTick,
    rememberShadow,
    judgeShadowVerdicts,
    judgePendingTick,
    promoteTick,
    stats,
    // the incident triggers and the local-health read the watchdog forwards.
    noteAction,
    escalateShadows,
    localHealthy,
    // the incident lifecycle (close rule, resend-until-acked).
    incidentTick,
    maybeCloseIncident,
    reportIncidentTick,
  };
}

module.exports = {
  createJudgingRuntime,
  // exported for the watchdog's tests and the incident-key contract
  INCIDENT_OUTCOMES,
  INCIDENT_SHADOW_OUTCOMES,
  LOCAL_UNHEALTHY_CAUSES,
  isLocalUnhealthyCause,
};
