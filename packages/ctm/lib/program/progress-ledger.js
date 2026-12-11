'use strict';

// THE
// PROGRESS LEDGER — the per-lane summary CTM computes from rows it already has, and the ONE finite
// list of "this lane needs its EM".
//
// VERBATIM, because every rule below is one clause of it: "Every CTM_PROGRAM_LEDGER_MS (default
// 900000 = 15 min; values below 300000 are clamped up to it) CTM MUST compute, per open lane,
// {progressing, looping, waiting_on, needs_em, reason} from rows it already has: report cadence, the
// existing stall counter, evidence-record changes, unacked corrections, and escalationTrigger's
// verdict." — "The push is bounded: at most one program.ledger row per program per tick, whatever the
// number of lanes; the payload carries every affected lane." — "NEVER block, park or end a lane because
// the EM did not act on a ledger tick. The tick is information; the existing lane_resume/lane_end doors
// stay the EM's."
//
// WHY A PURE MODULE. `ledgerFor` reads nothing but its five arguments — no clock, no env, no store, no
// handle — so its answer is a function of the ROWS ("computed from durable rows only") and
// the test can pin every reason without a database, a port or a tick. The I/O half is
// lib/program/watchdog-wiring.js#createProgressLedgerTick: it reads the rows, builds the `facts` bag
// below, calls this module once per program and hands the ONE row to the router.
//
// WHY THE FIVE RETIRED ALERT KINDS ARE NAMED HERE. The ledger retires five `watchdog.alert` reasons —
// `stall`, `wait_resolved_no_report`, `idle_done`, `unacted_lane_message`, `lane_ready_open` — as
// ALERTS: their facts now surface through the ledger's `reason` field, and the door moves them to `drop`
// (no row at all). The registry is PURE and must stay able to answer for every payload, so the
// retirement cannot live in `verdictFor`: it is a flag-gated decision the DOOR makes
// (lib/program/events.js#enqueue) and this module owns the key list it makes it with
// (`isRetiredAlertFact`, gated by lib/program/progress-ledger-flag.js#progressLedgerEnabled). Flag OFF
// ⇒ not one of these is retired and the five alerts behave exactly as they did before this change.
//
// REASON PRECEDENCE. A lane can carry several facts at once; the EM reads ONE reason. The order below
// is the fixed list order (the reasons are spelled in this sequence) and is deliberately
// the order of "what would I be angry to have missed first": the EM's own unanswered instruction
// (`unacked_correction`), a hand-in CTM could not verify (`unverified_ready`), a review worker that was
// dispatched on a risky/design hand-in and never settled (`review_stuck`), a lane
// sitting at a dialog only a keystroke can clear (`lane_blocked_dialog`
// — ranked ABOVE `escalation_due`: a lane that
// cannot proceed until someone types is more urgent than a model choice nobody made yet), an
// escalation this module only reports (`escalation_due`), a lane whose own newest report is a `waiting`
// on its EM that nobody answered for EM_WAIT_DUE_MS (`em_wait`
// — ranked after `escalation_due`), a lane whose own
// newest report is a `waiting` on a `timer` whose `until` has already passed (`timer_expired` — ranked
// immediately after `em_wait`, the two being MUTUALLY EXCLUSIVE because a report names exactly one wait:
// `em_wait` comes first because the EM is itself the addressee the wait names, so the EM already owes an
// answer, while a `timer` names no addressee at all — the clock the lane set for itself has run out with
// no report behind it, which is a fact nobody but the EM can act on), a silent lane, a stalled one, a
// resolved wait nobody reported, and finally a `ready` report still sitting open.

// `keyFor` is the registry's own "which key does this fact resolve to" — read from lib/program/
// delivery-class.js rather than re-spelled here, so the retired set and the registry can never
// disagree about what a `watchdog.alert` + payload IS. delivery-class.js requires
// only lib/env-flags.js, so this stays a leaf.
const { keyFor } = require('./delivery-class');
// The ONE reminder ladder this repo
// already runs — the owner-question one. `ledgerDueKeys` re-uses it rather than minting a second
// constant (no new one is minted), so "a fact the EM has already been told is reminded on the same
// clock an unanswered owner question is" is a property, not a coincidence. The push bound
// (`REMIND_MAX`) comes from the same place.
const { REMIND_AGES_MS, REMIND_MAX } = require('./owner-questions');
// The lane's OPEN auto-mode
// denial, read from the ONE module index the PermissionDenied route writes
// (lib/program/lane-denials.js). Read HERE rather than threaded through `laneFactsFor` because the
// fact's stable stamp (`at`) is what the push key is built from and lane-denials already owns it —
// exactly the way lib/program/board.js reads `readLaneApproval` beside it.
const laneDenials = require('./lane-denials');
// The `em_owed_wait` reason's OWN ageing — the SAME predicate the report
// producer (lib/program/events/parts/03-create-event.js) and the Stop hook
// (lib/program/em-wait-stop.js) read, so the push, the ledger and the hook can never disagree about
// which wait is the EM's. The threshold (`EM_OWED_DUE_MS`, 5 min) lives inside that predicate.
const { emOwedWaitSince } = require('./em-owed-wait');

/**
 * The reason vocabulary, EXACTLY (the full list): the facts that make a lane `needs_em`,
 * in PRECEDENCE order (see the header). `null` — no reason — is the state past the last of them,
 * spelled by `reason: null` rather than by a member here.
 * @type {ReadonlyArray<string>}
 */
const LEDGER_REASONS = Object.freeze([
  // The lane's resume was
  // CAPPED or failed after the boot's restore settled, and the lane is still absent. Ranked FIRST —
  // above every other fact — because a lane CTM gave up restarting is the one thing the EM cannot
  // discover from any other row. `needs_em` and the row's own `slug` name it.
  'lane_gone',
  // The lane is
  // parked at a provider USAGE LIMIT (dialog_kind 'usage_limit'), which no keystroke clears — it is a
  // wait for the reset, an account switch or the owner. Ranked immediately BELOW `lane_gone` and ABOVE
  // `lane_blocked_dialog` (the two are mutually exclusive: a dialog names exactly one kind), so a limit
  // is never reported as an answerable dialog. Its row RIDES (needs_em false — the EM may share the
  // limit); see lib/program/delivery-class.js#program.ledger:quiet and lib/program/events-render.js.
  'lane_usage_limit',
  // The lane is parked at a blocking dialog and only a keystroke clears it. Ranked immediately below
  // `lane_usage_limit` and ABOVE `unlanded_work`: a lane CTM holds at a screen the EM un-blocks cannot
  // land anything (its branch just sits there), so naming it "unlanded work" would hide the real fix.
  'lane_blocked_dialog',
  // The lane's branch holds
  // commits that are not on its landing target and no landing job carries the tip (its own reading,
  // lib/program/lane-unlanded.js#laneUnlandedWork). Ranked immediately BELOW the two blocking-screen
  // reasons and above every earlier reason: the row names slug, branch, tip and ahead.
  'unlanded_work',
  'unacked_correction', 'unverified_ready', 'review_stuck',
  // A tool call in this
  // lane was REFUSED by a permission check — auto mode denied it (with or without a verdict) or CTM's own
  // PreToolUse deny fired — and the lane's EM is the only party who can answer it
  // (memda_program_lane_denial). Ranked below `review_stuck`: a denial is a lane that continues without
  // that one call, while the reasons above it hold the lane entirely. It is cleared by an answer (the
  // denial door), not by a tick.
  'lane_denied',
  'escalation_due',
  // The lane's own newest report is a
  // `waiting` on its EM and nobody has answered for EM_WAIT_DUE_MS. Ranked after `escalation_due` and
  // above `silent`, as the order spells it: a lane blocked on a model choice (the escalation) is more
  // specific than one that has merely gone quiet.
  'em_wait',
  // The lane's newest report is a `waiting` whose dependency NOBODY else
  // evaluates — an `external` check CTM cannot run, or a `worker` whose recorded parent is not this lane
  // (lib/program/em-owed-wait.js#emOwedWait, the ONE reading all three surfaces share). Ranked
  // immediately after `em_wait`: the two are MUTUALLY EXCLUSIVE by `waiting_on.kind` (`em_wait` owns
  // `em`, this owns `external`/`worker`), so only their relative order is documentation — and this reason
  // exists because a lane's `waiting_on.kind` can be `external`, which no pre-existing reason matched,
  // so the tick said `needs_em:false` while the EM was never told.
  'em_owed_wait',
  // The lane's own newest report is a `waiting` whose dependency is a `timer` (lib/program/stage.js
  // #WAITING_ON_SHAPES.timer: `{kind:'timer', until:<ISO>}`, `until` at most TIMER_MAX_MS ahead) and
  // that `until` has already passed, yet no newer report followed. Ranked immediately after `em_wait`
  // (see the header) and above `silent`/`stalled`: a lane that named its own deadline and missed it is
  // strictly more specific than one that merely went quiet — and unlike the inferred reasons it carries
  // no grace, because the wait's own `until` IS the deadline. Before this reason existed such a lane read
  // `needs_em:false` for ever: it sat dead for hours behind an expired timer while the board said so.
  'timer_expired',
  'silent', 'stalled',
  'wait_resolved_no_report', 'ready_open',
  // The lane names a machine
  // id the catalog does not know (the fact comes from lib/program/store-read.js#canonicalMachineId).
  // Ranked LAST — it is an identity note beside the earlier reasons, never a reason to hide them.
  'lane_machine_unknown',
  // The ONE-SHOT
  // `machine_restarted` program row the boot pass writes per program at bootRestoreSettled() + 60 s
  // (see `machineRestartedPayload`). It is a PROGRAM row's reason, not a per-lane one, listed here so
  // the vocabulary has one home.
  'machine_restarted',
]);

/**
 * The five `watchdog.alert` reasons the ledger retires — the keys lib/program/delivery-class.js already
 * reviews (all five are `ride` there, so a flag-off process writes today's ride row and nothing else
 * changes). A fact is one of them exactly when the registry resolves it to one of these keys, and
 * `verdictFor`'s own "most specific wins" rule is what makes `watchdog.alert` + `{type:'stall'}`,
 * `{type:'stall', lane, stall_count}` and a hand-written payload all resolve here.
 * @type {ReadonlyArray<string>}
 */
const RETIRED_ALERT_KEYS = Object.freeze([
  'watchdog.alert:stall',
  'watchdog.alert:wait_resolved_no_report',
  'watchdog.alert:idle_done',
  'watchdog.alert:unacted_lane_message',
  'watchdog.alert:lane_ready_open',
]);

/**
 * The `dropped_rows` count: how many alert rows one tick now replaces. It is the SIZE of the retired set
 * (five), not a per-tick measurement — the tick cannot know how many alerts it WOULD have sent — and
 * the payload names it so the census can read the trade the ledger makes.
 * @type {number}
 */
const DROPPED_ROWS_PER_TICK = RETIRED_ALERT_KEYS.length;

/**
 * The report cadence: a lane whose newest report (or activity stamp) is inside this window is
 * `progressing:true`. The ledger's period is fixed at 15 min, so this is "it moved since the previous
 * tick" — the tick's own beat, not the watcher's. Spelled here (never imported from
 * lib/program/watchdog.js, which would close the require loop through lib/program/events.js) and pinned
 * EQUAL to WATCHDOG/CTM_PROGRAM_LEDGER_MS's default by tests/program-progress-ledger.test.js — the
 * same discipline lib/program/lane-silence.js#LANE_SILENT_NUDGE_MS keeps.
 * @type {number}
 */
const PROGRESS_WINDOW_MS = 900_000;

/**
 * The alert line: three consecutive silent ticks. The counter is durable
 * (`program_lanes.stall_count`) and the watchdog owns it; the ledger only reports it. Pinned equal to
 * `WATCHDOG.stallAlertAt` by the same test.
 * @type {number}
 */
const STALL_ALERT_AT = 3;

/**
 * The review follow-up: how long a dispatched review may stay un-settled before
 * the EM is told. A review worker that never reaches a terminal state leaves `program_lanes.review_json`
 * at `verdict:'unknown'` for ever, and until this constant existed nothing flagged it — the lane simply
 * read `ready_open`. One hour is the intended order of magnitude for a read-only review of a lane's
 * diff, pinned here beside the ledger's other thresholds (PROGRESS_WINDOW_MS, STALL_ALERT_AT) rather
 * than restated in the wiring that reads the record.
 * @type {number}
 */
const REVIEW_STUCK_MS = 3_600_000;

/**
 * How long a lane's own `waiting` report
 * on its EM may sit unanswered before the ledger says so. 10 min is the lane-question default window
 * the watchdog already runs (lib/program/watchdog.js#questionStepOnce, "No EM answer in 10 min"), so a
 * lane's own wait and the question it filed escalate on the same clock. This is the edge that matters
 * here: a lane waiting on its EM was filed `quiet` — a `ride` row — so the EM was never re-woken.
 * @type {number}
 */
const EM_WAIT_DUE_MS = 10 * 60e3;

/**
 * The excerpt's own ceiling — 1,200 characters, a fixed number (the push bound caps the
 * detector's excerpt at the same 1,200, so this is a ceiling on what this module will carry, never a
 * second opinion about what a dialog is).
 * @type {number}
 */
const DIALOG_EXCERPT_MAX = 1200;

/**
 * The blocking-dialog KIND a provider usage limit raises. One constant, shared with the
 * wait path (server/parts/30-wait-state.js) and the key door, so the reason and the row fields can
 * never disagree about which dialog is a limit.
 * @type {string}
 */
const USAGE_LIMIT_DIALOG_KIND = 'usage_limit';
/** The `dialog_id` prefix server/parts/30-wait-state.js raises a usage-limit wait with. */
const USAGE_LIMIT_DIALOG_ID_PREFIX = 'usage_limit:';
/** The reason word a usage-limit row carries (see `LEDGER_REASONS`). */
const USAGE_LIMIT_REASON = 'lane_usage_limit';

/**
 * The row fields a usage-limit dialog carries — the episode's display facts, and NO
 * excerpt. `dialog.usage_limit` is put on the dialog fact by lib/program/lane-key.js#dialogFactFor
 * straight off the liveness (server/parts/30-wait-state.js), so this never re-derives them from
 * prose. `episode_key` falls back to the `dialog_id` prefix (the id IS `usage_limit:<episodeKey>`), so
 * a fact whose `usage_limit` object never arrived still names the episode. PURE.
 * @param {object} dialog the fact's `dialog`
 * @param {string} dialogId the resolved dialog id
 * @param {number|null} dialogAgeS the age in seconds
 * @param {number|null} sinceMs the fact's own stamp
 * @returns {object}
 */
function usageLimitRowOf(dialog, dialogId, dialogAgeS, sinceMs) {
  const info = dialog && dialog.usage_limit && typeof dialog.usage_limit === 'object' ? dialog.usage_limit : {};
  const keyed = info.episodeKey === undefined || info.episodeKey === null ? '' : String(info.episodeKey);
  const episodeKey = keyed || (dialogId.startsWith(USAGE_LIMIT_DIALOG_ID_PREFIX) ? dialogId.slice(USAGE_LIMIT_DIALOG_ID_PREFIX.length) : '');
  const resetsMs = msOf(info.resetsAtMs);
  return {
    dialog_id: dialogId,
    dialog_kind: USAGE_LIMIT_DIALOG_KIND,
    episode_key: episodeKey,
    provider_id: info.providerId === undefined || info.providerId === null ? null : String(info.providerId),
    limit_kind: info.limitKind === undefined || info.limitKind === null ? null : String(info.limitKind),
    resets_at: resetsMs === null ? null : new Date(resetsMs).toISOString(),
    dialog_age_s: dialogAgeS,
    since: sinceMs === null ? null : new Date(sinceMs).toISOString(),
  };
}

/**
 * Epoch ms from an ISO stamp or a number, or null. Never throws (a hand-written row is not a crash). */
function msOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/** The newest report's `at` in epoch ms, or null when the lane has never reported. */
function newestReportAtMs(reports) {
  const newest = Array.isArray(reports) && reports.length ? reports[0] : null;
  return msOf(newest && newest.at);
}

/** The `waiting_on` value: the lane row's own wait, or null. Never a string, never undefined. */
function waitingOnOf(lane) {
  const wait = lane && lane.waitingOn;
  return wait && typeof wait === 'object' ? wait : null;
}

/**
 * The `waiting_on` value for a REPORT row. Report rows spell the wait `waitingOn` too
 * (lib/program/store-read.js#toReportRow parses `program_reports.waiting_on_json` the same way
 * `toLaneRow` parses `program_lanes.waiting_on_json`), so a `waiting` report's dependency is read
 * exactly as the lane's own — never a second spelling. PURE.
 */
function reportWaitingOn(report) {
  const wait = report && report.waitingOn;
  return wait && typeof wait === 'object' ? wait : null;
}

/**
 * Is this lane's own newest report a `waiting` on its EM that nobody has answered
 * for EM_WAIT_DUE_MS? The fact is the report's wait (`waiting_on.kind === 'em'`, the lane waiting
 * on a question it filed) and the report's own `at`; the ageing is HERE so the threshold has one owner.
 * This function reads only the report, so it cannot know the question was answered: when the tick's
 * `em_wait_answered` fact says the question behind the wait settled (lib/program/em-wait-answered.js),
 * `ledgerRowFor` skips this fact entirely — the clock stops the moment the EM acts, rather than at the
 * lane's next report. PURE.
 * @param {{state?:string, waitingOn?:object}|null|undefined} newest the lane's newest report row
 * @param {number|null} newestAt the newest report's `at` in epoch ms (see `newestReportAtMs`)
 * @param {number} atMs the tick clock
 * @returns {string|null} the report's `at` (ISO) when the wait is over the line, else null
 */
function emWaitSince(newest, newestAt, atMs) {
  if (!newest || String(newest.state || '') !== 'waiting') return null;
  const wait = reportWaitingOn(newest);
  if (!wait || String(wait.kind || '') !== 'em') return null;
  if (newestAt === null) return null;
  if (atMs - newestAt < EM_WAIT_DUE_MS) return null;
  return new Date(newestAt).toISOString();
}

/**
 * The lane's EM-owed wait (the tick's `em_owed` fact, built by
 * lib/program/watchdog-wiring-deps.js#laneFactsFor from lib/program/em-owed-wait.js#emOwedWaitFact) has
 * sat at/over EM_OWED_DUE_MS with nobody addressing it — the shape this reason exists to name. The fact
 * is `{wait:{kind,since,…}, addressed:boolean}`; `em` waits are already `em_wait`'s (the
 * 10-min lane-question clock), so THIS reason exists for the two kinds nothing else ranked: an
 * unevaluated `external` check and a `worker` the lane does not own. The ageing is delegated to
 * lib/program/em-owed-wait.js#emOwedWaitSince, so the threshold (EM_OWED_DUE_MS) has ONE owner. An
 * `addressed` wait is skipped the way `em_wait_answered` skips `em_wait` — the EM is never paged for a
 * wait it already cleared (a `lane.message` it sent, or a settled question). PURE.
 * @param {object} fact the lane's durable facts
 * @param {number} atMs the tick clock
 * @returns {string|null} the wait's own `since` (ISO) when it is over the line, else null
 */
function emOwedWaitReason(fact, atMs) {
  const owed = fact && typeof fact === 'object' ? fact.em_owed : null;
  if (!owed || typeof owed !== 'object' || !owed.wait) return null;
  if (owed.addressed === true) return null;
  const kind = String((owed.wait && owed.wait.kind) || '');
  if (kind !== 'external' && kind !== 'worker') return null;
  return emOwedWaitSince(owed.wait, atMs);
}

/**
 * The lane's own newest report is a `waiting` on a `timer` whose `until` has already passed (see
 * LEDGER_REASONS). The fact is the report's wait (`waiting_on.kind === 'timer'`) and the wait's OWN
 * `until`; the comparison is HERE so the rule has one owner. NO GRACE: `until` is the deadline the lane
 * set for itself, so the moment it arrives with no newer report the wait has failed — unlike `em_wait`,
 * which ages from the report's `at` and so needs EM_WAIT_DUE_MS to tell a fresh report from a stale one.
 * A `timer` wait with no readable `until` cannot qualify (lib/program/stage.js#validateWaitingOn requires
 * one, so a hand-written row is the only way here), and no other kind reaches this function: an
 * `external` wait carries no `until` and is handled instead by `em_owed_wait` (see
 * `emOwedWaitReason` below), never here. PURE.
 * @param {{state?:string, waitingOn?:object}|null|undefined} newest the lane's newest report row
 * @param {number|null} newestAt the newest report's `at` in epoch ms (see `newestReportAtMs`)
 * @param {number} atMs the tick clock
 * @returns {string|null} the report's `at` (ISO) when the wait is over the line, else null
 */
function timerExpiredSince(newest, newestAt, atMs) {
  if (!newest || String(newest.state || '') !== 'waiting') return null;
  const wait = reportWaitingOn(newest);
  if (!wait || String(wait.kind || '') !== 'timer') return null;
  const untilMs = msOf(wait.until);
  if (untilMs === null || atMs < untilMs) return null;
  if (newestAt === null) return null;
  return new Date(newestAt).toISOString();
}

/**
 * The review follow-up: is this lane's dispatched review STILL un-settled after REVIEW_STUCK_MS? The fact
 * (`{at}`) is the record's own dispatch stamp, read by lib/program/watchdog-wiring.js#reviewStuckFact
 * — the ageing is HERE so the threshold has one owner. PURE.
 * @param {{at?:string}|null|undefined} fact the `review_stuck` fact
 * @param {number} nowMs the tick clock
 * @returns {string|null} the record's dispatch stamp (ISO) when it is over the line, else null
 */
function reviewStuckSince(fact, nowMs) {
  const dispatchedAt = msOf(fact && fact.at);
  if (dispatchedAt === null) return null;
  const at = msOf(nowMs);
  if (at === null || at - dispatchedAt <= REVIEW_STUCK_MS) return null;
  return new Date(dispatchedAt).toISOString();
}

/**
 * The `dialog` fact, as the ROW carries it — or null when the lane has none. The
 * fact is `{dialog_id, excerpt, sinceMs}` (built by lib/program/watchdog-wiring.js#laneFactsFor from
 * the lane's liveness and its own activity stamp); the AGE is computed HERE, because "how old is this
 * dialog" is this module's business and the caller is handing over a stamp, not a duration. A fact with
 * no id is not a dialog row: the EM's tool fences on the id, so a row that cannot name one is
 * unanswerable and would be a worse lie than no row at all. PURE.
 * @param {object} fact the lane's durable facts
 * @param {number} atMs the tick clock
 * @returns {{dialog_id:string, dialog_excerpt:string, dialog_kind:('choice'|'outside_read'),
 *   dialog_age_s:number|null, since:string|null}|null}
 */
function dialogRowOf(fact, atMs) {
  const dialog = fact && typeof fact === 'object' ? fact.dialog : null;
  if (!dialog || typeof dialog !== 'object') return null;
  const dialogId = dialog.dialog_id === undefined || dialog.dialog_id === null ? '' : String(dialog.dialog_id).trim();
  if (!dialogId) return null;
  const raw = typeof dialog.excerpt === 'string' ? dialog.excerpt : '';
  const sinceMs = msOf(dialog.sinceMs);
  // The dialog's KIND rides the row so the rendered line can recommend a key
  // for the named `outside_read` menu and none for any other. It is the FACT's own kind — put there by
  // lib/program/lane-key.js#dialogFactFor straight off the liveness (never re-guessed from the excerpt),
  // so the render can never recommend a key from prose a lane merely printed.
  const dialogKind = String(dialog.dialog_kind || '') === 'outside_read' ? 'outside_read' : 'choice';
  const dialogAgeS = sinceMs === null ? null : Math.max(0, Math.floor((atMs - sinceMs) / 1000));
  // A usage-limit dialog is its OWN row shape — the episode's display facts, and no
  // excerpt (a limit line is CTM's typed sentence, not a screen the EM answers on). Every other kind
  // keeps the row shape below byte for byte.
  if (String(dialog.dialog_kind || '') === USAGE_LIMIT_DIALOG_KIND) return usageLimitRowOf(dialog, dialogId, dialogAgeS, sinceMs);
  return {
    dialog_id: dialogId,
    // The ceiling, kept here rather than trusted to the caller: the row is what a prompt line is built
    // from, and a lane's screen is not something this module lets grow without bound.
    dialog_excerpt: raw.length > DIALOG_EXCERPT_MAX ? `${raw.slice(0, DIALOG_EXCERPT_MAX - 1)}…` : raw,
    dialog_kind: dialogKind,
    dialog_age_s: dialogAgeS,
    since: sinceMs === null ? null : new Date(sinceMs).toISOString(),
  };
}

/**
 * The five fields for ONE open lane, plus `stage`/`since`. PURE.
 *
 * @param {object} lane the lane row (lib/program/store-read.js#listLanes)
 * @param {Array} reports the lane's newest-first report rows (1..5; `[0]` is the newest)
 * @param {object} fact the DURABLE facts about this lane, every one of them derived by the caller from
 *   rows it already has — an absent key is "this fact does not hold":
 *   · `stage`              `computeLaneStage(...)`'s row
 *   · `unacked_corrections` `[{id, at}]` — delivered `correction` lane.messages past the unacked window with
 *                          no report since delivery (lib/program/lane-message-kind.js#unackedCorrections)
 *   · `unverified_ready`   `true` when the newest report is a `ready` the evidence record could not
 *                          vouch for (`program_reports.unverified_ready`)
 *   · `review_stuck`       `{at}` — a dispatched review of a risky/design lane's `ready` whose record
 *                          is still un-settled, `at` being the RECORD's dispatch stamp (the review
 *                          follow-up; lib/program/watchdog-wiring.js#reviewStuckFact). Ages here.
 *   · `dialog`             `{dialog_id, excerpt, sinceMs}` — the lane's live blocking dialog (from the lane's own
 *                          liveness; lib/program/watchdog-wiring.js#dialogFactFor). Ages here.
 *   · `escalation`         `escalationTrigger`'s verdict, or null (REPORTED here, never applied)
 *   · `silence`            `{silent:boolean, sinceMs:number|null}|null` — the silence detector's
 *                          answer for this lane (lib/program/lane-silence.js#decideLaneSilence)
 *   · `wait_resolved`      `{job_id, at}|null` — a settled wait nobody reported
 *   · `activity_ms`        the activity stamp, epoch ms or null
 *   · `lane_gone`          `true`, or `{since}` — the lane is local, non-ended, its
 *                          session is ABSENT after boot settle, and its resume was capped/failed. Ranked
 *                          FIRST; the row's own `slug` names it.
 *   · `unlanded_work`      `{branch, tip, target, ahead, since?}` — the lane's branch is
 *                          ahead of its target with no carrying job. Ranked just below `lane_gone`.
 *   · `lane_machine_unknown` `true` when the lane names a machine id the catalog does not
 *                          know (the fact comes from the machine catalog). Ranked LAST.
 * @param {number} nowMs the tick clock
 * @returns {{ticket_id:string, slug:string, stage:object|null, progressing:boolean, looping:boolean,
 *   waiting_on:object|null, needs_em:boolean, reason:string|null, since:string|null}}
 */
function ledgerRowFor(lane, reports, fact, nowMs) {
  const f = fact && typeof fact === 'object' ? fact : {};
  const newest = Array.isArray(reports) && reports.length ? reports[0] : null;
  const newestAt = newestReportAtMs(reports);
  const at = msOf(nowMs) === null ? 0 : msOf(nowMs);
  const activityMs = msOf(f.activity_ms);
  const stallCount = Number(lane && lane.stallCount) || 0;
  // The three new per-lane facts, normalized once. Each is absent unless the
  // tick's flag is on (the fact BUILDER is gated, this pure composer never reads env).
  const laneGone = f.lane_gone === true || (f.lane_gone && typeof f.lane_gone === 'object');
  const laneGoneSince = f.lane_gone && typeof f.lane_gone === 'object' && f.lane_gone.since ? String(f.lane_gone.since) : null;
  const unlandedWork = f.unlanded_work && typeof f.unlanded_work === 'object' ? f.unlanded_work : null;
  const machineUnknown = f.lane_machine_unknown === true;

  // `looping` is the stall counter AT the alert line: three consecutive silent ticks is CTM's own
  // "the lane is repeating itself" (the counter decays by one on any progress, so it cannot latch).
  const looping = stallCount >= STALL_ALERT_AT;
  const silent = Boolean(f.silence && f.silence.silent === true);
  // `progressing` is the report cadence: the newest report — or the activity stamp the stall step
  // measures — is inside the tick's own window. A lane that has never reported and was created inside
  // the window counts as progressing (it is new, not stalled); one older than the window does not.
  const movedAt = Math.max(newestAt === null ? -Infinity : newestAt, activityMs === null ? -Infinity : activityMs);
  const createdMs = msOf(lane && lane.createdAt);
  const progressing = !silent && !looping
    && (movedAt >= at - PROGRESS_WINDOW_MS || (movedAt === -Infinity && createdMs !== null && createdMs >= at - PROGRESS_WINDOW_MS));

  // The reason, in the header's precedence order. Each branch names the fact and the stamp it ages from.
  let reason = null;
  let since = null;
  const unacked = Array.isArray(f.unacked_corrections) ? f.unacked_corrections : [];
  // The review follow-up, computed up front so the branch below stays one comparison: the stamp the fact
  // carries is the REVIEW RECORD's own dispatch time, and REVIEW_STUCK_MS is the line.
  const reviewStuckAt = reviewStuckSince(f.review_stuck, at);
  // The question behind this lane's EM wait was already settled
  // (lib/program/em-wait-answered.js#emWaitAnsweredFact), so `em_wait` must NOT stand — the EM is not
  // paged for a wait it already satisfied. Computed up front so the branch below stays one comparison.
  const emWaitAnswered = Boolean(f.em_wait_answered && f.em_wait_answered.answered === true);
  // The lane's EM-owed wait, computed up front like the two above — the
  // fact's `addressed` flag and EM_OWED_DUE_MS both live in lib/program/em-owed-wait.js, so this branch
  // stays one comparison (see `emOwedWaitReason`).
  const emOwedSince = emOwedWaitReason(f, at);
  // The lane is parked at a blocking dialog — ranked immediately below `lane_gone` and above
  // `unlanded_work` (see LEDGER_REASONS), because a lane nobody can un-block but its EM cannot land
  // anything (its branch just sits there) until the screen is cleared.
  const dialogRow = dialogRowOf(f, at);
  // The lane's OPEN denial, if a permission check refused one of its tool
  // calls and no answer has closed it yet (lib/program/lane-denials.js#openDenialFor). Ranked right
  // after the blocking dialog (see LEDGER_REASONS). The entry's own `at` is the stamp the fact key is
  // built from, so an unanswered denial is one push and then reminders — never a new push per tick.
  const denialRow = laneDenials.openDenialFor(lane && lane.ticketId);
  // The reason, in the header's precedence order (see LEDGER_REASONS). `lane_gone` first — a lane CTM
  // could not restart is the one fact no other row can express. Then the BLOCKING SCREEN: a lane parked
  // at a dialog (or a provider usage limit) cannot land anything until the EM clears it, so it outranks
  // `unlanded_work` and every earlier reason below.
  if (laneGone) {
    reason = 'lane_gone';
    since = laneGoneSince;
  } else if (dialogRow) {
    // The KIND decides the reason — a usage limit is not an answerable dialog. Both sit in the same rank
    // slot, immediately below `lane_gone` and above `unlanded_work`.
    reason = dialogRow.dialog_kind === USAGE_LIMIT_DIALOG_KIND ? USAGE_LIMIT_REASON : 'lane_blocked_dialog';
    since = dialogRow.since;
  } else if (unlandedWork) {
    reason = 'unlanded_work';
    since = unlandedWork.since ? String(unlandedWork.since) : null;
  } else if (unacked.length) {
    reason = 'unacked_correction';
    since = unacked[0] && unacked[0].at ? String(unacked[0].at) : null;
  } else if (f.unverified_ready === true) {
    reason = 'unverified_ready';
    since = newestAt === null ? null : new Date(newestAt).toISOString();
  } else if (reviewStuckAt !== null) {
    reason = 'review_stuck';
    since = reviewStuckAt;
  } else if (denialRow) {
    reason = 'lane_denied';
    since = new Date(Number(denialRow.at)).toISOString();
  } else if (f.escalation) {
    reason = 'escalation_due';
    // The fact ages from the LATER of the newest report and the lane's launch stamp (`brief_json.
    // launched_at`): a relaunch is a NEW process, so a fact about the current one cannot be older than
    // it — ageing from the replaced process's report would page the EM about a stall that predates the
    // lane it is now looking at. No stamp, or none that parses, keeps the report's own reading.
    const launchedMs = msOf(lane && lane.brief && lane.brief.launched_at);
    const agedFromMs = newestAt === null ? launchedMs : (launchedMs === null ? newestAt : Math.max(newestAt, launchedMs));
    since = agedFromMs === null ? null : new Date(agedFromMs).toISOString();
  } else if (!emWaitAnswered && emWaitSince(newest, newestAt, at) !== null) {
    // Ranked after `escalation_due` and above `silent` (see LEDGER_REASONS) — the
    // lane's own report says it is waiting on its EM, and the wait window has run out. The fact ages from
    // the report's own `at`, so a fresh report restarts the clock — and the clock STOPS as soon as the
    // EM's answer settles the question (`emWaitAnswered`, lib/program/em-wait-answered.js), so a wait
    // nobody owes is never paged. Skipping this branch only; no other reason changes.
    reason = 'em_wait';
    since = new Date(newestAt).toISOString();
  } else if (emOwedSince !== null) {
    // Ranked immediately after `em_wait` (see LEDGER_REASONS — the two are
    // mutually exclusive by `waiting_on.kind`, so only their relative order is documentation). The lane
    // waits on an `external` check CTM never evaluates or a `worker` it does not own; nothing else ranked
    // it, which is exactly the gap this reason covers. `since` is the wait's OWN start (its earliest
    // same-kind report), so a re-report of the same wait does not re-stamp the fact key.
    reason = 'em_owed_wait';
    since = emOwedSince;
  } else if (timerExpiredSince(newest, newestAt, at) !== null) {
    // The lane's own report named a `timer` deadline and it has passed with no newer report; ranked
    // immediately after `em_wait` and above `silent` (see LEDGER_REASONS — the two waits are mutually
    // exclusive, so only their relative order is documentation). `since` is the report's own `at`, like
    // `em_wait`, so a re-report re-stamps the fact key; it is never the `until`, which is the deadline
    // the fact is ABOUT rather than the moment the fact began to hold.
    reason = 'timer_expired';
    since = new Date(newestAt).toISOString();
  } else if (silent) {
    reason = 'silent';
    since = msOf(f.silence.sinceMs) === null ? null : new Date(msOf(f.silence.sinceMs)).toISOString();
  } else if (looping) {
    reason = 'stalled';
    since = newestAt === null ? null : new Date(newestAt).toISOString();
  } else if (f.wait_resolved) {
    reason = 'wait_resolved_no_report';
    since = f.wait_resolved.at ? String(f.wait_resolved.at) : null;
  } else if (newest && String(newest.state || '') === 'ready') {
    reason = 'ready_open';
    since = newestAt === null ? null : new Date(newestAt).toISOString();
  } else if (machineUnknown) {
    // Ranked last — an identity note beside the earlier reasons (see LEDGER_REASONS).
    reason = 'lane_machine_unknown';
    since = null;
  }

  return {
    ticket_id: String((lane && lane.ticketId) || ''),
    slug: String((lane && lane.slug) || ''),
    stage: f.stage && typeof f.stage === 'object' ? f.stage : null,
    progressing,
    looping,
    waiting_on: waitingOnOf(lane),
    // A usage-limit row RIDES — the EM may share the limit, so it must not push. Its
    // reason is still `lane_usage_limit` (the producer's `quiet`/`needs_em_known` delivery key and the
    // board both read it), and this one flag is what keeps it out of the push fact keys.
    needs_em: reason !== null && reason !== USAGE_LIMIT_REASON,
    reason,
    since,
    // The dialog fields ride the row exactly when the DIALOG is the row's reason — the row
    // names one fact, and its extra fields describe that fact. A lane whose higher-ranked fact won
    // (`review_stuck`, say) keeps the earlier row shape byte for byte, which is also what the shipped
    // shape is pinned by (tests/program-progress-ledger.test.js).
    ...(dialogRow && reason === 'lane_blocked_dialog' ? {
      dialog_id: dialogRow.dialog_id, dialog_excerpt: dialogRow.dialog_excerpt,
      dialog_kind: dialogRow.dialog_kind, dialog_age_s: dialogRow.dialog_age_s,
    } : {}),
    // The usage-limit row's own fields — the episode identity and the display facts, and
    // NO excerpt. The render turns these into one compact line (lib/program/events-render.js).
    ...(dialogRow && reason === USAGE_LIMIT_REASON ? {
      dialog_id: dialogRow.dialog_id, dialog_kind: dialogRow.dialog_kind, episode_key: dialogRow.episode_key,
      provider_id: dialogRow.provider_id, limit_kind: dialogRow.limit_kind, resets_at: dialogRow.resets_at,
      dialog_age_s: dialogRow.dialog_age_s,
    } : {}),
    // An `unlanded_work` row names slug (the row's own `slug`), branch, tip, target and
    // ahead — the fields the EM's line needs ("naming slug, branch, tip and ahead count").
    ...(unlandedWork && reason === 'unlanded_work' ? {
      branch: String(unlandedWork.branch || ''),
      tip: String(unlandedWork.tip || ''),
      target: String(unlandedWork.target || ''),
      ahead: Number(unlandedWork.ahead) || 0,
    } : {}),
    // The denial row's own fields — the id the EM's tool names and the KIND of
    // check that refused the call, so the rendered line can say whether a relaunch is the answer.
    ...(denialRow && reason === 'lane_denied' ? { denial_id: denialRow.denial_id, denial_kind: denialRow.kind } : {}),
  };
}

/**
 * The per-program ledger: one row per OPEN lane, in the order the caller listed them. PURE.
 *
 * @param {object} program the program row (read for its id; the caller filters `state === 'active'`)
 * @param {Array} lanes the program's open lanes (lib/program/store-read.js#listLanes, ended ones
 *   filtered out by the caller — an ended lane has no progress to report)
 * @param {Object<string, Array>} reportsByLane ticket id → the lane's newest-first reports
 * @param {Object<string, object>} facts ticket id → the durable facts (see `ledgerRowFor`)
 * @param {number} nowMs the tick clock
 * @returns {Array<object>} the ledger rows, one per lane, in `lanes` order
 */
function ledgerFor(program, lanes, reportsByLane, facts, nowMs) {
  const list = Array.isArray(lanes) ? lanes : [];
  const byLane = reportsByLane && typeof reportsByLane === 'object' ? reportsByLane : {};
  const factMap = facts && typeof facts === 'object' ? facts : {};
  const at = msOf(nowMs);
  return list.map((lane) => {
    const ticketId = String((lane && lane.ticketId) || '');
    return ledgerRowFor(lane, byLane[ticketId], factMap[ticketId], at === null ? 0 : at);
  });
}

/**
 * The per-lane state word the one-shot `machine_restarted` boot row carries —
 * `resumed` (a local lane whose session CTM woke), `adopted` (a lane whose session survived the restart
 * on its own) or `gone` (a lane CTM could not bring back). The vocabulary is closed here so the row and
 * its readers can never disagree about what the three words mean.
 * @type {ReadonlyArray<string>}
 */
const BOOT_LANE_STATES = Object.freeze(['resumed', 'adopted', 'gone']);

/**
 * The ONE-SHOT `machine_restarted` program row — "this box restarted and
 * these are the lanes that were on it". PURE — the caller supplies the boot's `startedBecause`
 * (lib/restart-ledger.js classifyBootCause), the per-lane states it observed and the clock.
 *
 * The row is deliberately NOT one of the per-lane reasons: the bound is one ledger row per program per
 * tick, and this row answers a different question ("what happened to my lanes when the box came back").
 * It is written exactly once per boot per program by the boot pass (see
 * lib/program/watchdog-wiring-steps.js#startBootLedgerPass), never on the 15-min beat.
 *
 * The row also carries the BOX's display name (`machine`), when the producer
 * knows one — so the EM's line can say WHICH machine came back (`CTM on box-a restarted`) instead of
 * the anonymous "this machine". Optional and omitted when unknown, so a producer that wires nothing
 * still writes today's exact payload and the renderer falls back to "this machine".
 *
 * @param {{startedBecause?:object|null, lanes?:Array<{ticket_id?:string, slug?:string, state?:string}>,
 *   at?:string|number, machine?:string}} args
 * @returns {{reason:'machine_restarted', at:string, machine?:string, started_because:object,
 *   lane_count:number, lanes:Array<{ticket_id:string, slug:string, state:string}>}}
 */
function machineRestartedPayload({ startedBecause, lanes, at, machine } = {}) {
  const cause = startedBecause && typeof startedBecause === 'object' ? startedBecause : {};
  const kind = cause.kind === undefined || cause.kind === null ? 'unknown' : String(cause.kind);
  const list = Array.isArray(lanes) ? lanes : [];
  const atMs = msOf(at);
  const box = machine === undefined || machine === null ? '' : String(machine).trim();
  return {
    reason: 'machine_restarted',
    at: atMs === null ? new Date(0).toISOString() : new Date(atMs).toISOString(),
    // The box's display name, when the producer resolved one. Omitted (never `''`) when
    // unknown, so an unwired producer keeps the earlier payload byte for byte and the renderer's
    // "this machine" fallback is what an unknown box reads as.
    ...(box ? { machine: box } : {}),
    // The boot row's `startedBecause.kind` (planned | manager_restart | crash | first_start |
    // unknown). The rest of `startedBecause` (restartId, requester, manager) is the restart ledger's to
    // carry; this row names the cause so the EM's line can say why the box came back.
    started_because: { kind },
    lane_count: list.length,
    lanes: list.map((row) => {
      const state = row && BOOT_LANE_STATES.includes(String(row.state || '')) ? String(row.state) : 'resumed';
      return {
        ticket_id: row && row.ticket_id !== undefined && row.ticket_id !== null ? String(row.ticket_id) : '',
        slug: row && row.slug !== undefined && row.slug !== null ? String(row.slug) : '',
        state,
      };
    }),
  };
}

/**
 * The payload for the ONE row a tick writes per program. PURE — the caller adds the delivery key
 * (`reason`: `'needs_em'` | `'quiet'`, the field lib/program/delivery-class.js resolves the row's
 * push/ride verdict from) and the wall-clock stamps.
 * @param {Array<object>} rows `ledgerFor`'s answer
 * @returns {{lanes:Array<object>, needs_em_count:number, suppressed_count:number, dropped_rows:number}}
 */
function ledgerPayload(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const needs = list.filter((row) => row && row.needs_em === true).length;
  return {
    lanes: list,
    needs_em_count: needs,
    suppressed_count: list.length - needs,
    dropped_rows: DROPPED_ROWS_PER_TICK,
  };
}

/**
 * The open-follow-up section of the ledger payload. PURE — the caller
 * reads the program's open follow-ups and the ids of its still-open owner questions and hands them in.
 *
 * The ledger is per-LANE; a follow-up belongs to the PROGRAM, so it is listed beside the lanes
 * rather than as one. Each line names the follow-up (id, kind, text, its source lane and its age) and
 * marks `needs_em` on an UNBLOCKED follow-up older than the first ladder step (30 min) — the same age and
 * the same owner-blocked rule the EM cadence itself uses, so a follow-up the ledger says needs
 * the EM is exactly one the sweep will push.
 *
 * @param {Array<object>} followups the program's `open` rows (lib/program/store-read.js#toFollowupRow
 *   shape: `{id, kind, text, sourceTicketId, needsOwner, ownerQuestionId, clockBaseMs, createdAt}`)
 * @param {number} nowMs the tick clock
 * @param {Set<string>|Array<string>} [openOwnerQuestionIds] the ids of still-open owner questions
 * @returns {Array<{id:string, kind:string, text:string, source_lane:string|null, age_ms:number, needs_em:boolean}>}
 */
function openFollowupsSection(followups, nowMs, openOwnerQuestionIds) {
  const list = Array.isArray(followups) ? followups : [];
  const open = openOwnerQuestionIds instanceof Set
    ? openOwnerQuestionIds
    : new Set(Array.isArray(openOwnerQuestionIds) ? openOwnerQuestionIds.map(String) : []);
  const at = msOf(nowMs);
  const now = at === null ? 0 : at;
  return list.map((row) => {
    const base = row && Number.isFinite(Number(row.clockBaseMs))
      ? Number(row.clockBaseMs)
      : (row && row.createdAt ? msOf(row.createdAt) : null);
    const age = base === null ? 0 : Math.max(0, now - base);
    const ownerQuestionId = row && row.ownerQuestionId ? String(row.ownerQuestionId) : '';
    const ownerBlocked = Boolean(row) && Number(row.needsOwner) === 1 && ownerQuestionId !== '' && open.has(ownerQuestionId);
    return {
      id: String((row && row.id) || ''),
      kind: String((row && row.kind) || ''),
      text: String((row && row.text) || ''),
      source_lane: row && row.sourceTicketId ? String(row.sourceTicketId) : null,
      age_ms: age,
      needs_em: !ownerBlocked && age >= REMIND_AGES_MS[0],
    };
  });
}

/**
 * The ONE day, spelled once, used only by
 * the ladder step beyond `REMIND_AGES_MS`'s four entries — the same "+24 h per further step" rule
 * lib/program/owner-questions.js#remindAgeMs applies, so the ledger's reminders and the owner
 * question's never drift apart.
 * @type {number}
 */
const DAY_MS = 24 * 3600e3;

/**
 * The fact key of a ledger row — `ticket_id|reason|since`, the three
 * fields a lane's row already carries (`ledgerRowFor` above), for the rows that NEED the EM. PURE.
 *
 * The key exists so a tick can say "this is the same fact I pushed last time" without a schema change
 * or an in-memory set (an in-memory set repeats after every restart, and restarts are frequent).
 * `since` is what makes a re-arisen fact a NEW key (a lane that re-reports re-stamps it).
 *
 * @param {Array<{ticket_id?:string, reason?:string|null, since?:string|null, needs_em?:boolean}>} rows
 * @returns {string[]} the sorted keys of the rows whose `needs_em` is exactly `true`
 */
function ledgerFactKeys(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const keys = [];
  for (const row of list) {
    if (!row || row.needs_em !== true) continue;
    const ticketId = row.ticket_id === undefined || row.ticket_id === null ? '' : String(row.ticket_id);
    const reason = row.reason === undefined || row.reason === null ? '' : String(row.reason);
    const since = row.since === undefined || row.since === null ? '' : String(row.since);
    keys.push(`${ticketId}|${reason}|${since}`);
  }
  return keys.sort();
}

/**
 * The ladder step an `n`-th push (1-based, `n = 0` is the first) waits for.
 * The four entries are `REMIND_AGES_MS`; past them the step is "the last one + one day", exactly as
 * lib/program/owner-questions.js#remindAgeMs extends its own ladder. PURE.
 * @param {number[]} ages
 * @param {number} index
 * @returns {number}
 */
function ladderAgeMs(ages, index) {
  if (index < ages.length) return ages[index];
  return ages[ages.length - 1] + (index - ages.length + 1) * DAY_MS;
}

/**
 * Which of THIS tick's needs-EM fact keys are due a push, and which are known
 * (already pushed, not yet due a reminder). PURE — the clock, the history and the ladder are all
 * arguments.
 *
 * A key is due when it appears in NO push (the fact is new to this program), or when the age of the
 * FIRST push that carried it has reached the ladder step for the number of pushes it has already had
 * (`n` pushes done ⇒ step `n`, 1-based). A key at `REMIND_MAX` pushes is never due again (the
 * bound). `pushes` is the program's own PUSHED `program.ledger` rows — oldest first, at most 24 h of
 * them — read from `program_events` by lib/program/watchdog-wiring.js#readLedgerPushes, so the answer
 * survives a restart.
 *
 * @param {string[]} keys this tick's needs-EM keys (`ledgerFactKeys`)
 * @param {Array<{atMs:number, keys:string[]}>} pushes the program's earlier PUSHED ledger rows
 * @param {number} nowMs the tick clock
 * @param {{remindAgesMs?:number[], remindMax?:number}} [opts] defaults from
 *   lib/program/owner-questions.js (`REMIND_AGES_MS` / `REMIND_MAX`)
 * @returns {{due:string[], known:string[]}} the keys due a push now, and the keys already pushed and
 *   not yet due a reminder — both in `keys` order
 */
function ledgerDueKeys(keys, pushes, nowMs, opts = {}) {
  const list = (Array.isArray(keys) ? keys : []).map((key) => String(key));
  const options = opts && typeof opts === 'object' ? opts : {};
  const ages = Array.isArray(options.remindAgesMs) && options.remindAgesMs.length
    ? options.remindAgesMs
    : REMIND_AGES_MS;
  const max = Number.isFinite(Number(options.remindMax)) ? Number(options.remindMax) : REMIND_MAX;
  const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  // One fold over the history: per key, how MANY pushes carried it and when the FIRST of them was.
  const pushed = new Map();
  for (const push of Array.isArray(pushes) ? pushes : []) {
    const pushAt = push && Number(push.atMs);
    if (!Number.isFinite(pushAt)) continue;
    for (const raw of Array.isArray(push.keys) ? push.keys : []) {
      const key = String(raw);
      const seen = pushed.get(key);
      if (!seen) pushed.set(key, { count: 1, firstAt: pushAt });
      else {
        seen.count += 1;
        if (pushAt < seen.firstAt) seen.firstAt = pushAt;
      }
    }
  }
  const due = [];
  const known = [];
  for (const key of list) {
    const seen = pushed.get(key);
    if (!seen) { due.push(key); continue; }
    if (seen.count >= max) { known.push(key); continue; }
    if (at - seen.firstAt >= ladderAgeMs(ages, seen.count - 1)) due.push(key);
    else known.push(key);
  }
  return { due, known };
}

/**
 * Is this fact one of the five alerts the ledger retires? PURE — the flag decision is the door's
 * (lib/program/events.js#enqueue), so a flag-off process still gets today's verdict for all five.
 * @param {string} kind
 * @param {object} [payload]
 * @returns {boolean}
 */
function isRetiredAlertFact(kind, payload) {
  return RETIRED_ALERT_KEYS.includes(keyFor(kind, payload));
}

module.exports = {
  ledgerFor, ledgerRowFor, ledgerPayload, isRetiredAlertFact, reviewStuckSince, dialogRowOf,
  // The one-shot `machine_restarted` boot row's pure composer
  // and its closed per-lane state vocabulary (`resumed` | `adopted` | `gone`).
  machineRestartedPayload, BOOT_LANE_STATES,
  // The open-follow-up section — the program's pending next items,
  // listed beside the lanes and marked `needs_em` on the same 30 min / owner-blocked rule the sweep uses.
  openFollowupsSection,
  // The fact key and the reminder ladder — the two PURE answers
  // lib/program/watchdog-wiring.js#createProgressLedgerTick chooses its delivery key with.
  ledgerFactKeys, ledgerDueKeys,
  LEDGER_REASONS, RETIRED_ALERT_KEYS, DROPPED_ROWS_PER_TICK,
  // The usage-limit kind and reason words, exported so the render and the tests name
  // the same constants this module decides the row with.
  USAGE_LIMIT_DIALOG_KIND, USAGE_LIMIT_REASON,
  PROGRESS_WINDOW_MS, STALL_ALERT_AT, REVIEW_STUCK_MS, DIALOG_EXCERPT_MAX, EM_WAIT_DUE_MS,
};
