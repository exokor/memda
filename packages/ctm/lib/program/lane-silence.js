'use strict';

// (rows 5-7): the
// ONE read of CTM_LANE_SILENCE, plus the two constants the interrupted-lane mapping is spelled with.
//
// "An interrupted turn is work, not a person." When a CTM restart cuts a Claude turn mid-flight,
// the restore path (`server/parts/03-complete-restore.js#_markRestoreInterruptionWaiting`) records a
// NON-blocking `AGENT_WAITING {kind:'interrupted'}`, and `lib/session-status-ledger.js` answers
// `{status:'needs_you', reason:'waiting:interrupted'}` for it until `waitingInputStaleMs` (30 min at
// :48) expires. Before this change the program stage table read that verdict as `person/approval` — the
// lane looked like it was waiting on a human — and the event drain's idle gate
// (`lib/program/events-wiring.js#isLocalIdle`) read it as busy, so a push fact was held
// `target_busy` for 30 min although the session sat at its prompt.
//
// WHY A MODULE RATHER THAN A SCATTERED READ. Three readers need the same answer in the same release —
// `lib/program/watchdog-wiring.js#sessionStatusFor` (the stage table's verdict), `lib/program/
// events-wiring.js#isLocalIdle` (the drain's gate) and, from the silence step that nudges the
// lane — so this is the leaf module they share. Nothing here reads a clock, a store or a handle.
//
// the flag is read through lib/env-flags.js `boolFlag(name, true)` — the one truthiness parser
// `tools/flag-lint.js` requires — and registered with `registerFlag`, default true. Unset and the empty
// string read ON (the source default); only a falsy token ('0'/'false'/'no'/'off') turns it off. It is
// never set in a plist or a .env. The read is taken at CALL time (never memoized at module load), the
// same discipline lib/program/tl-decisions-flag.js#tlDecisionsEnabled keeps, so a test can pin it
// per call and a long-lived server honours the value the operator set before boot.
//
// (rows 8-12) adds three things to this same leaf module: the two
// thresholds below and the PURE `decideLaneSilence` — the episode's nudge/escalate decision table.
// The IMPURE half (reading the platform and writing the two facts) is
// lib/program/watchdog-lane-steps.js#silenceStep, which feeds this function and acts on its answer.
//
// WHY THE TWO THRESHOLDS ARE LITERALS HERE, NOT `require('./watchdog').WATCHDOG.x`. Spells them
// `WATCHDOG.stallIdleMs` / `WATCHDOG.waitResolvedGraceMs`, but this module is the LEAF three readers
// share: lib/program/watchdog.js requires lib/program/watchdog-lane-steps.js (which reads this file),
// and lib/program/events-wiring.js (+ watchdog-wiring.js) read this file directly. A static require of
// watchdog.js here would close that loop — during the cycle `require('./watchdog')` returns the
// partially-built `{}`, so `WATCHDOG.stallIdleMs` throws at load (or, from the other entry, the
// decision arrives as `undefined`). The numbers are therefore spelled here, next to the rule that
// measures with them, and `tests/lane-silence.test.js` pins them EQUAL to WATCHDOG's (so the
// source of truth cannot drift from this copy): one test fails the moment either side moves.

const { boolFlag, registerFlag } = require('../env-flags');
// The bounded read of `session._leadRouteAdoptFailed`, shared with
// lib/program/lane-liveness.js (which rides the same flag on its verdict) so the status word below and
// the board's liveness detail can never disagree about WHAT the flag says.
const { credentialLostFlag } = require('./lane-liveness');

registerFlag('CTM_LANE_SILENCE', {
  kind: 'bool',
  default: true,
  desc: 'a turn a CTM restart cut '
    + 'mid-flight reads as `working/interrupted` instead of `person/approval`, and the event drain may '
    + 'deliver to that session because it sits at its input prompt. 0 restores the pre-change mapping '
    + 'exactly (needs_you -> person/approval, and the drain holds the row until the wait goes stale).',
});

/**
 * The ledger's reason string for a turn the restart cut mid-flight — `lib/session-status-ledger.js#
 * verdict()` writes `waiting:${w.kind}` from the `AGENT_WAITING {kind:'interrupted'}` the restore
 * records, so this is the ONE spelling both the ledger and its readers use.
 * @type {string}
 */
const INTERRUPTED_REASON = 'waiting:interrupted';

/** two phases, as own numbers: the nudge waits
 * 20 min of agent-authored silence (the same pending window (a)'s stall count uses), and the EM
 * push follows 10 min after a nudge nobody answered (the same grace (b)'s wait-resolved alert
 * uses). `tests/lane-silence.test.js` pins both against `WATCHDOG.stallIdleMs` /
 * `WATCHDOG.waitResolvedGraceMs` — see this file's header for why they are not imported.
 * @type {number}
 */
const LANE_SILENT_NUDGE_MS = 20 * 60_000;
/** @type {number} */
const LANE_SILENT_ESCALATE_MS = 10 * 60_000;

/** switch. True (the source default) = an interrupted turn reads as work. */
function laneSilenceEnabled() {
  return boolFlag('CTM_LANE_SILENCE', true);
}

/** predicate: this verdict is an interrupted, NON-blocking wait — the session is at its prompt,
 * not waiting on a person. A blocking wait (`approval`/`choice`) has its own reason and never matches.
 * @param {{status?:string, reason?:string}} [verdict] `S._statusLedgerVerdict(session, now)`
 * @returns {boolean}
 */
function isInterruptedVerdict(verdict) {
  return Boolean(verdict)
    && verdict.status === 'needs_you'
    && verdict.reason === INTERRUPTED_REASON;
}

/**
 * The status word a LEAD whose proxy credential the restore path
 * refused reads as. It is deliberately NOT a ledger status — the ledger would say `running`, and the
 * terminal looks idle while every model request 401s — so the session's own flag outranks it. The board
 * keys its `credential_lost` stage off this word; the resume door keys its relaunch off the same flag.
 * @type {string}
 */
const CREDENTIAL_LOST = 'credential_lost';

/**
 * The ONE status word every program reader hands the stage table (the watchdog tick AND the programs
 * API's board/report reader, server/init/14.js), so the board and the tick can never disagree: the raw
 * ledger status, except 'interrupted' for a non-blocking `waiting:interrupted` verdict while the flag is on.
 *
 * The optional `session` lets a caller hand the runtime record, whose `_leadRouteAdoptFailed`
 * flag (lib/session-create/lead-route-adopt-failure.js) is the authority for a lead stranded by a
 * refused proxy credential — such a session reads {@link CREDENTIAL_LOST}, never `running`/`idle`. A
 * caller that passes only a verdict (every pre-existing reader, e.g. lib/program/watchdog-wiring.js)
 * gets exactly the word it always got.
 * @param {{status?:string, reason?:string}|null} verdict a status-ledger verdict
 * @param {object|undefined|null} [session] the runtime record, for the credential-loss flag
 * @returns {string|null}
 */
function sessionStatusWord(verdict, session) {
  if (credentialLostFlag(session)) return CREDENTIAL_LOST;
  if (!verdict || !verdict.status) return null;
  if (laneSilenceEnabled() && isInterruptedVerdict(verdict)) return 'interrupted';
  return String(verdict.status);
}

/** Epoch ms, or null — the two comparisons below are null-safe because of this one normalizer. */
function msOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/** one dedup rule, as spells it: a nudge is due only if `!(lastNudgeAtMs > silenceSinceMs)` —
 * the receipt row for this ticket is not later than the episode's own start. Written out (rather than
 * left to the `null → 0` coercion) so the two "we cannot compare" cases are deliberate:
 *   · no receipt row at all → this episode has not been nudged;
 *   · a receipt row with no episode start to compare against → treat it as THIS episode and stay quiet
 *     (a beat we cannot measure is never a licence to nudge again).
 * Both answers equal the literal rule's, because `null > null` and `null > number` are both false.
 * @param {number|null} lastNudgeAtMs
 * @param {number|null} silenceSinceMs
 * @returns {boolean} true when this episode already has its nudge
 */
function nudgeSentSince(lastNudgeAtMs, silenceSinceMs) {
  const nudge = msOf(lastNudgeAtMs);
  if (nudge === null) return false;
  const since = msOf(silenceSinceMs);
  if (since === null) return true;
  return nudge > since;
}

/** the silence EPISODE's one decision — nothing, one nudge, or the EM's one push.
 * Order of checks:
 *   1. not a lane / ended / remote / no session → `none` (the step is for a LOCAL, open, addressed lane);
 * 2. Inhibitors → `none` with `in_flight:<waiting_on|landing_job|worker|running>` — something LIVE
 *      is in flight, so the lane is not silent, it is waiting;
 *   3. the latest report is `ready`/`blocked`/`failed` or carries a question → `none('person')` (those
 * rows are the EM's — `lane_ready_open` and the person stage own them);
 * 4. `stage.action === 'interrupted'` (the restart cut the turn) and no nudge yet → `nudge('interrupted')`,
 *      on the FIRST tick that sees it — an interrupted turn is work, so it is not made to wait 20 min;
 *   5. any other stage than `working`/`idle` → `none`;
 *   6. `silenceMs ≥ LANE_SILENT_NUDGE_MS` and no nudge yet this episode → `nudge('silent')`;
 *   7. a nudge this episode, `at - lastNudgeAtMs ≥ LANE_SILENT_ESCALATE_MS` and no escalation since the
 * episode started → `escalate` (one EM push per episode, page only when the cheap self-heal failed);
 *   8. otherwise `none`.
 * PURE: no clock, no store, no env — the caller does the reads (lib/program/watchdog-lane-steps.js
 * #silenceStep) and hands the receipts in, which is what makes dedup restart-proof: the
 * `program_events` rows are the state, and nothing in memory can disagree with them.
 * @param {object} input
 * @param {{ended?:object|null, machineId?:string, ctmSessionId?:string|null}} input.lane
 * @param {{stage?:string, action?:string}|null} input.stage `computeLaneStage(...)`'s row
 * @param {{state?:string, question?:string|null}|null} input.latestReport newest report, or null
 * @param {number} input.at the tick clock (epoch ms)
 * @param {number|null} input.silenceSinceMs the last AGENT-authored progress (epoch ms)
 * @param {{waitingOn?:object|null, landingJob?:string|null, liveWorkerIds?:string[], ledgerRunning?:boolean}} [input.inFlight]
 * @param {number|null} [input.lastNudgeAtMs] newest `lane.message {source:'lane_silence'}` row for the ticket
 * @param {number|null} [input.lastEscalationAtMs] newest `watchdog.alert {type:'lane_silent'}` row for the ticket
 * @param {{state?:string}|string|null} [input.liveness] the lane's raw liveness verdict (lib/program/
 *   lane-liveness.js#laneLiveness) or its `.state` word — how this function tells ABSENT from parked
 * @param {boolean} [input.bootSettled] nothing is called gone before the boot's restore head settles
 * @param {boolean} [input.resumeCapped] the lane's automatic resume has hit its cap
 * @param {boolean} [input.resumeFailed] the lane's automatic resume failed
 * @returns {{action:'none'|'nudge'|'escalate', reason:string, silenceMs:number|null}}
 */
function decideLaneSilence(input = {}) {
  // `input` may be anything (a caller mid-teardown, a hand-written row); nothing below throws.
  const given = input && typeof input === 'object' ? input : {};
  const lane = given.lane || null;
  const stage = given.stage && typeof given.stage === 'object' ? given.stage : null;
  const latestReport = given.latestReport && typeof given.latestReport === 'object' ? given.latestReport : null;
  const inFlight = given.inFlight && typeof given.inFlight === 'object' ? given.inFlight : {};
  const at = msOf(given.at);
  const silenceSinceMs = msOf(given.silenceSinceMs);
  const silenceMs = at === null || silenceSinceMs === null ? null : at - silenceSinceMs;
  const none = (reason) => ({ action: 'none', reason, silenceMs });
  const livenessState = typeof given.liveness === 'string'
    ? given.liveness
    : String((given.liveness && given.liveness.state) || '');

  if (!lane) return none('no_lane');
  if (lane.ended) return none('ended');
  if (String(lane.machineId || '').trim()) return none('remote');
  if (!lane.ctmSessionId) return none('no_session');

  // a LOCAL, non-ended lane
  // whose session is ABSENT after the boot's restore settled, and whose automatic resume was capped or
  // failed, is GONE — not silent, not "some other stage". This is a distinct reason so the ledger can
  // tell its EM in one tick, named by slug. Ranked above the in-flight/person/stage clauses: a
  // session that is not in the map has no live work to wait on. The CALLER gates the flag, so a
  // flag-off caller passes no `bootSettled`/`resumeCapped` and this branch is inert.
  if (livenessState === 'absent' && given.bootSettled === true && (given.resumeCapped === true || given.resumeFailed === true)) {
    return none('lane_gone');
  }

  // something live is in flight — the lane is WAITING, not silent.
  if (inFlight.waitingOn) return none('in_flight:waiting_on');
  if (inFlight.landingJob) return none('in_flight:landing_job');
  if (Array.isArray(inFlight.liveWorkerIds) && inFlight.liveWorkerIds.length) return none('in_flight:worker');
  if (inFlight.ledgerRunning === true) return none('in_flight:running');

  // The EM's rows (clause 3): a report that is done, blocked or failed, or that asks something.
  const state = latestReport ? String(latestReport.state || '') : '';
  if (latestReport && (latestReport.question || state === 'ready' || state === 'blocked' || state === 'failed')) {
    return none('person');
  }

  const stageWord = stage && stage.stage ? String(stage.stage) : null;
  const lastNudgeAtMs = msOf(given.lastNudgeAtMs);
  const nudged = nudgeSentSince(lastNudgeAtMs, silenceSinceMs);

  // an interrupted turn is work — nudged on the first tick that sees it.
  if (stage && String(stage.action || '') === 'interrupted' && !nudged) {
    return { action: 'nudge', reason: 'interrupted', silenceMs };
  }
  if (stageWord !== 'working' && stageWord !== 'idle') return none('stage');
  if (silenceMs !== null && silenceMs >= LANE_SILENT_NUDGE_MS && !nudged) {
    return { action: 'nudge', reason: 'silent', silenceMs };
  }
  // the nudge was sent and nothing followed — the EM's ONE push, once per episode.
  if (nudged && at !== null && lastNudgeAtMs !== null
    && at - lastNudgeAtMs >= LANE_SILENT_ESCALATE_MS
    && !nudgeSentSince(given.lastEscalationAtMs, silenceSinceMs)) {
    return { action: 'escalate', reason: 'silent', silenceMs };
  }
  return none(nudged ? 'nudged' : 'quiet');
}

module.exports = {
  laneSilenceEnabled, isInterruptedVerdict, sessionStatusWord, INTERRUPTED_REASON, CREDENTIAL_LOST,
  decideLaneSilence, LANE_SILENT_NUDGE_MS, LANE_SILENT_ESCALATE_MS,
};
