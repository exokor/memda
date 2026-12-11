'use strict';

// The PRODUCER REGISTRY — the ONE place that says
// what happens to a fact the program router can enqueue.
//
// Design rule: a cross-session message is sent only when the receiver must act on it, or when a user
// explicitly asked for it; every producer is reviewed against that bar. This review covered every producer
// and gave each one a verdict; this file is that review, in code, as one pure function.
//
//   push  the fact is delivered, and may wake an idle session. Allowed only when the receiver must act
//         now and cannot learn the fact from a call it already makes, or when a user explicitly asked
//         for the message. Every push row names `required_because`, so adding one is a reviewed
//         one-line diff that has to state its reason.
//   ride  the fact is about the receiver's own work and is needed, but not urgent: the row is written
// 24 h out (lib/program/events.js#RIDE_HOLD_MS) so the ordinary drain claim never picks it up
// alone. It reaches the receiver on a PUSH delivery for the same target, or on its own next
// program call (takeInbox). A ride row NEVER wakes a session and never starts a turn.
// drop the producer stops sending it. `enqueue` writes no row at all, and the fact stays readable
// where it already is — the surface each drop entry names in `pull`.
//
// PURITY IS THE POINT. `verdictFor` reads nothing but its two arguments — no clock, no env, no store —
// so the class table can be asserted directly, and the two doors that apply it (the router's `enqueue`
// and the RIDE carrier, lib/program/events.js#takeRideNotices) are the only callers that consult the
// flag (CTM_WAKE_BUDGET, a registered flag read through lib/env-flags.js#boolFlag, ON in source —
// `wakeBudgetEnabled` below owns that read).
//
// THE FLAG GATES ALL THREE VERDICTS, NOT JUST `drop`: with CTM_WAKE_BUDGET=0 the door treats every
// fact as `push` and the router is byte-identical to the previous behaviour (no drop, no hold) — see
// lib/program/events.js#enqueue.
//
// WHERE THE REASON COMES FROM. A key is `kind` or `kind:reason`, and "most specific wins": an exact
// `kind:reason` key first, then the longest matching `kind:prefix*` key, then the bare `kind`. The
// reason is read from the payload field the producer actually stores (the five kinds that carry one):
//
//   lane.stage      payload.reason, else payload.stage — events-render.js#stageChangeEvent writes
//                   `person/<action>`, `waiting/<kind>`, `ended`, and events.js#onReport writes
//                   `reply/<report state>` for a report that answers a lane.message, or
//                   `em_owed/<kind>` for a report that moves the lane onto a wait only its EM can clear
//                   (lib/program/em-owed-wait.js#emOwedStageChange)
//   watchdog.alert  payload.type — watchdog.js's own alert object (host_overloaded, stall, …)
//   attention       payload.reason — the lib/attention.js record's own reason (`outcome:landed`,
//                   `landing:code_red`, `released`, …)
//   session.reply   payload.state — ask-undeliverable.js and session-asks.js#sweepAsks write
//                   `unanswered` / `expired` for a reply that could not be delivered or was swept
//   lane.evidence   payload.reason — lib/program/report.js writes `unverified_ready` for a ready with
//                   nothing checkable behind it, and `verified` for the record it could vouch for
//
// An unknown kind, or a known kind with an unrecognized reason, is `push`: nothing new is ever
// silently demoted.

/** @typedef {'push'|'ride'|'drop'} Verdict */

// The flag helper — `boolFlag` is the canonical parser, `registerFlag`
// its one registration, and `createEnvFlags` what an INJECTED env (a test's own object) is parsed by,
// so a caller's env is read by the same parser as the process env and never by a second one.
const { boolFlag, createEnvFlags, registerFlag } = require('../env-flags');

/**
 * One row per line, keyed `kind` or `kind:reason` / `kind:prefix*`. The fields are the review
 * itself: a push row must say WHY it may wake a session (`required_because`), a ride row must say why
 * it is needed but not urgent (`why`), and a drop row must name where the fact stays readable (`pull`).
 * tests/program-delivery-class.test.js enforces exactly that, and that every EVENT_KINDS kind has a row.
 */
const PRODUCERS = Object.freeze({
  // --- PUSH: the receiver must act now, and cannot read the fact from a call it already makes ------

  // A lane is blocked on a decision only the EM may make. A past approval storm was
  // a producer bug, already fixed on main — the verdict stays.
  'lane.approval': {
    verdict: 'push',
    required_because: 'a lane is blocked on an EM-tier decision only its EM may make',
  },
  // A lane is waiting on the EM's answer (a blocking question, a review, a block).
  'lane.question': {
    verdict: 'push',
    required_because: 'the EM must answer a question the lane is blocked on',
  },
  'lane.stage:person/*': {
    verdict: 'push',
    required_because: 'the lane has moved to a person stage — answer, review or block — and is waiting on the EM',
  },
  // The bare stage word, for the same reason: a producer (or a hand-written row) that stores
  // `stage: 'person'` with no reason is a lane waiting on the EM, never a status update to drop.
  'lane.stage:person': {
    verdict: 'push',
    required_because: 'the lane sits at a person stage and is waiting on the EM',
  },
  // The lane moved onto a wait only its EM can clear — an unevaluated
  // `external` check, a `worker` whose recorded parent is not this lane, or a question it filed
  // (lib/program/em-owed-wait.js). PUSH, unlike the ordinary `waiting/*` stage rows below: dropping it
  // is what let a lane wait 58 minutes with the EM never told.
  'lane.stage:em_owed/*': {
    verdict: 'push',
    required_because: 'a lane waits on something only its EM can clear; dropping it hid a 58-minute wait',
  },
  // An explicit instruction from the lane's manager. It exists nowhere else, so it is not pullable.
  'lane.message': {
    verdict: 'push',
    required_because: "an explicit instruction from the lane's manager that is recorded nowhere else",
  },
  // The lane is blocked on the owner's grant; the row is the only thing that tells it the grant came.
  'grant.issued': {
    verdict: 'push',
    required_because: "the grantee lane is blocked on the owner's grant and this row is what unblocks it",
  },
  // The requesting EM told the owner a card was waiting —
  // this row is the only thing that tells it the owner already decided (and where), so it must act now.
  'grant.decided': {
    verdict: 'push',
    required_because: 'the EM told the owner a card is waiting and only this row tells it the owner already decided',
  },
  // An instruction was lost and only the EM can resume the lane.
  'lane.unreachable': {
    verdict: 'push',
    required_because: 'an instruction to a lane was lost and only its EM can resume the lane',
  },
  // The lane has sat on a screen CTM did not answer for 2 min and cannot go anywhere until the EM
  // clears it (memda_program_lane_key) or ends the lane — the same EM-waking class as `lane.unreachable`.
  'lane.resume_blocked': {
    verdict: 'push',
    required_because: 'a lane is stuck on a screen CTM did not answer and only its EM can clear or end it',
  },
  // An explicit question from another session, gated by contract.
  'session.ask': {
    verdict: 'push',
    required_because: 'an explicit cross-session question whose answer the asker is waiting on',
  },
  // The answer to an ask — the asker asked for it (instructed). A reply that could not be
  // delivered, or was swept after the expiry, is RIDE instead (see the two keys below).
  'session.reply:answered': {
    verdict: 'push',
    required_because: 'the asker asked for this answer and is waiting on it',
  },
  // The bare key covers every other reply state — `needs_owner`, `declined`, and any state a later
  // producer adds: the asker is waiting on the verdict either way, so an unrecognized state is push.
  'session.reply': {
    verdict: 'push',
    required_because: 'the asker is waiting on this reply, whatever verdict it carries',
  },
  // A lane whose waiting_on IS the job is blocked on it — once, and only until a channel delivers
  // the same outcome (the rewake watcher, a landing wait/status read). The dedupe owns the duplicate;
  // the verdict is push because the FIRST delivery of this fact is what unblocks the lane.
  'landing.settled': {
    verdict: 'push',
    required_because: 'a lane is blocked on this landing job and this row is its only local notification',
  },
  // A lane's work reached a terminal
  // landing state. The EM owns that lane and must plan the next step, and no report or `waiting_on`
  // is needed to learn it — the queue says so.
  // It is not a ride: a ride is held 24 h and never wakes, and the EM has a decision to make now.
  'lane.landing': {
    verdict: 'push',
    // The wording is taken verbatim from the rule.
    required_because: 'the EM owns the lane whose work just landed or failed; it must plan the next step',
  },
  // The cross-machine / outbox kinds. `program.relay` carries an already-rendered fact whose
  // verdict it inherits; join/release/settle are machine ops, never prompts — but none of them is a
  // wake of a session that could learn it otherwise, so they keep today's behaviour.
  'program.relay': {
    verdict: 'push',
    required_because: 'a member machine relays a fact the home already classified; the relay never adds one',
  },
  'program.join': {
    verdict: 'push',
    required_because: "a member machine's join is the membership itself — the home never delivers it itself",
  },
  'program.release': {
    verdict: 'push',
    required_because: 'a member clears its own claim on a lane the home must stop targeting',
  },
  'program.notice': {
    verdict: 'push',
    required_because: 'the owner continued this session elsewhere and only this notice says where',
  },
  'ask.settle': {
    verdict: 'push',
    required_because: 'the cross-machine verdict for an ask whose asker is waiting on it',
  },
  // An escalated question is a lane blocked on the EM.
  'watchdog.alert:lane_question_escalated': {
    verdict: 'push',
    required_because: 'a lane question escalated to the EM, which is blocked until the EM answers',
  },
  // A lane reported
  // `ready` with NOTHING checkable behind it — no LANDED landing job, no push target, no proof the tip
  // is on main — which no code could tell from a verified hand-in.
  // It is a push because the EM is the only decider who may accept or reject it, the lane is
  // not blocked on anything else, and the fact is delivered nowhere else: the board row is not read on
  // its own. The reason word is the producer's (`reason:'unverified_ready'`, lib/program/report.js).
  'lane.evidence:unverified_ready': {
    verdict: 'push',
    required_because: 'a lane handed in `ready` with no verifiable evidence; only the EM may accept or reject it',
  },
  // The PROGRESS LEDGER — ONE computed row per program per TICK, pushed only when at
  // least one of the program's OPEN lanes needs its EM, and carrying every such lane in its payload.
  // It is a push because a lane the EM must act on is blocked on that action, the facts it joins
  // (an unacked correction, an unverifiable hand-in, an escalation, a stall, a resolved wait, an open
  // `ready`) are delivered nowhere else once the ledger retires the five per-event alerts, and the bound
  // states are what keep it affordable: at most ONE row per program per 15 min however many lanes
  // need the EM — the wake cost of the retired RIDE alerts, joined by hand, was unbounded in
  // exactly the other direction. The `reason` field below is the delivery key
  // half (`needs_em` / `quiet`), written by lib/program/watchdog-wiring.js#createProgressLedgerTick.
  'program.ledger:needs_em': {
    verdict: 'push',
    required_because: 'a lane needs its EM and the ledger is the one row that says so — one per program per tick, whatever the number of lanes',
  },
  // The silence episode's
  // SECOND phase. The cheap self-heal (the nudge, a plain `lane.message` — already push) did not work
  // so the EM is paged — once per episode and never more (the durable `program_events` receipt is the
  // dedup). A lane with anything live in flight never reaches here at all.
  'watchdog.alert:lane_silent': {
    verdict: 'push',
    required_because: 'a nudged lane made no progress with nothing in flight; one EM wake per silence episode',
  },
  // The submitter owns the fix of its own job.
  'attention:conflict': {
    verdict: 'push',
    required_because: 'the submitter owns the fix of a landing job that conflicts with main',
  },
  'attention:outcome:failed': {
    verdict: 'push',
    required_because: 'the submitter owns the fix of a landing job that failed its gate',
  },
  'attention:outcome:blocked': {
    verdict: 'push',
    required_because: 'the submitter owns the fix of a landing job that is blocked',
  },
  'attention:outcome:reverted': {
    verdict: 'push',
    required_because: 'a landed job was reverted after the fact and its owner must know before it builds on it',
  },
  'attention:gate_failed': {
    verdict: 'push',
    required_because: 'a landing job is held on a gate verdict only its submitter can fix',
  },
  'attention:landing:parked_conflict': {
    verdict: 'push',
    required_because: 'a parked landing job conflicts with main and its submitter must merge main in',
  },
  // The receiver's own action failed, or a lane is blocked unanswered.
  'attention:reply_refused': {
    verdict: 'push',
    required_because: 'the receiver refused an ask and the asker must know its question did not land',
  },
  'attention:lane_question_unanswered': {
    verdict: 'push',
    required_because: 'a lane question went unanswered past its deadline and the EM must decide',
  },

  // --- RIDE: needed, about the receiver's own work, not urgent — never a wake of its own -----------

  // The key door's own
  // receipt — the EM sent a keystroke to a lane blocked on a dialog. It is the record of an act the EM
  // took ITSELF, so it must never wake the EM back (that would be a loop); it rides for the program EM
  // and is read on the EM's next program call, exactly like the evidence/ledger rows below.
  'lane.key': {
    verdict: 'ride',
    why: 'the receipt for a keystroke the EM sent itself is read on its next program call — never a wake for the action it just took',
  },
  'lane.dialog_owner_asked': {
    verdict: 'ride',
    why: 'the dedupe receipt that CTM already asked the owner about this dialog — the owner question itself is the notice; the receipt is a record',
  },
  // The same shape for the
  // BOUNDED HOLD — the receipt that CTM already asked the owner about a push row held to a program's EM
  // for 15 min. It is a record of a question CTM opened once per held row, so it must never wake
  // anyone: the owner question is the notice, and this row is read on a later program call.
  'program.em_held_owner_asked': {
    verdict: 'ride',
    why: 'the dedupe receipt that CTM already asked the owner about a push row held to this program\'s EM for 15 min — the owner question itself is the notice; the receipt is a record',
  },

  // The reply half of a stage report. The EM must see it, but it is a report about work it is
  // already tracking, and the board is where the progress is read.
  'lane.stage:reply/*': {
    verdict: 'ride',
    why: 'a report answering the EM message is read at its next program call; the board carries the stage',
  },
  // The OTHER half of the evidence fact — a ready the record CAN vouch for. It is
  // the board's own row (lane.evidence on the lane), so it is read on the EM's next visit rather than
  // waking it. Deliberately a `kind:reason` row and NOT a bare `lane.evidence` one: RIDE_CLAIM renders
  // a bare key as `kind IN (…, 'lane.evidence')`, which would lease the unverified PUSH rows above to
  // the ride carrier and lose the wake. A row with no reason at all therefore falls through to `push`
  'lane.evidence:verified': {
    verdict: 'ride',
    why: 'a ready with a landing job, a push target or a tip on main is read on the EM\'s next board visit; the record is on the lane row',
  },
  // The OTHER half of the ledger fact — a tick in which no open
  // lane needs the EM. It is the durable record the ledger moves the five retired alerts INTO (5 rows/tick
  // at the five-per-event rate became 1), and it is read on the EM's own next program call or on the
  // next PUSH delivery for the same target; nothing wakes for it. Deliberately a `kind:reason` row and
  // NOT a bare `program.ledger` key: RIDE_CLAIM
  // renders a bare key as `kind IN (…)`, which would lease the `needs_em` PUSH rows to the ride
  // carrier and lose the wake. The producer writes `reason: 'quiet'` on such a row, so an unknown
  // `program.ledger` reason still falls through to `push`.
  'program.ledger:quiet': {
    verdict: 'ride',
    why: 'a tick with no lane needing the EM is the record of what the board would have shown; the EM reads it on its next program call, not as a turn',
  },
  // A lane parked at
  // a PROVIDER USAGE LIMIT is deliberately NOT a push — the EM may share the same limit, so waking it is
  // worse than useless. lib/program/progress-ledger.js carries such a lane with `reason:'lane_usage_limit'`
  // and `needs_em:false`, so `ledgerFactKeys` never keys it and the producer writes `program.ledger:quiet`
  // (this row) or `:needs_em_known` (the row above): a RIDE, with no new registry key. The EM still SEES
  // the limit — lib/program/events-render.js appends its own compact line — it simply is not a turn.
  // The THIRD ledger
  // shape — a tick whose every needs-EM lane was ALREADY pushed and is not yet due a reminder on the
  // owner-question ladder. It is the same fact the EM was told, so it is a ride: the EM reads it on
  // its next program call (or rides the next PUSH for the same target), never as a turn. Before this
  // key existed the producer wrote `needs_em` on every 15-min tick for an unchanged fact. REASON_FIELDS is unchanged: the reason field is
  // still `reason`, and an unknown `program.ledger` reason still falls through to `push`.
  'program.ledger:needs_em_known': {
    verdict: 'ride',
    why: 'every lane in this ledger needing the EM was already pushed and is not yet due a reminder; the EM reads it on its next program call',
  },
  // Lead policy: the daily fold already promoted or demoted the cell;
  // the EM is told for information and nothing waits on it.
  'lead_policy.cell_move': {
    verdict: 'ride',
    why: 'information notice: the calibration fold already moved the cell automatically and nothing waits on the EM',
  },
  // Measured routing: the measured fold already moved the rule; information only.
  'lead_policy.measured_move': {
    verdict: 'ride',
    why: 'information notice: the measured routing fold already moved the rule automatically and nothing waits on the EM',
  },
  // The promotion
  // notice a caller reads when the owner's standing consent makes it an EM (`program.promoted`), or an
  // existing EM adopts the target it drove (`program.auto_adopted`). Both target the EM and are held
  // 24 h out (lib/program/session-promotion.js#PROMOTION_HOLD_MS). INFORMATION ONLY: the promotion
  // already happened and nothing waits on the EM, so it is a RIDE read on the EM's next program call,
  // never a turn — exactly like the lead-policy fold moves above it.
  'program.promoted': {
    verdict: 'ride',
    why: "information notice: the promotion already happened under the owner's standing consent and nothing waits on the EM",
  },
  'program.auto_adopted': {
    verdict: 'ride',
    why: 'information notice: the EM adopted a lane it drove and nothing waits on it',
  },
  // The watchdog facts an EM should see but rarely has to act on this second.
  'watchdog.alert:stall': {
    verdict: 'ride',
    why: 'a stall the EM never acts on surfaces on the board and in the lane list',
  },
  'watchdog.alert:wait_resolved_no_report': {
    verdict: 'ride',
    why: 'the wait resolved and the report is late — the board shows the lane; a nudge is the EM\'s choice, not a wake',
  },
  'watchdog.alert:idle_done': {
    verdict: 'ride',
    why: 'a lane that finished its work is a board fact, not a turn',
  },
  'watchdog.alert:unacted_lane_message': {
    verdict: 'ride',
    why: 'a delivered EM message a lane has not reacted to is read on the EM\'s next board visit',
  },
  // "ready lanes auto-close, no EM wake". A lane whose newest report reads
  // `ready` is now ENDED by CTM after 30 min with nothing pending, so this nudge is a board fact — the
  // lane row's state and its ended record — and never a reason to start the EM's turn. Before it
  // fell through to `push` (the bare-name fallback) and woke the EM to answer a lane that had
  // already closed itself.
  'watchdog.alert:lane_ready_open': {
    verdict: 'ride',
    why: 'a ready lane that qualified for the 30 min auto-close is already ended and shown on the board; the EM reads it there, not as a turn',
  },
  // The budget alert is an operator decision, not for the EM to act on now.
  'watchdog.alert:budget_exceeded': {
    verdict: 'ride',
    why: 'the spend policy is an operator decision, not for the EM to act on now',
  },
  // The EM usually filed the ruling itself, and the delta already rides ingress.
  'ruling.changed': {
    verdict: 'ride',
    why: 'the ruling delta already rides the session\'s next ingress or delivery (lib/api/ingress.js#programRulingNotice)',
  },
  // Nothing for the asker to do now; the ask list shows it.
  'session.reply:unanswered': {
    verdict: 'ride',
    why: 'the ask went unanswered — the ask list is where the asker reads it, and there is no action to take',
  },
  'session.reply:expired': {
    verdict: 'ride',
    why: 'the ask expired — the ask list is where the asker reads it, and the ask is already terminal',
  },
  // An outcome the receiver has usually already been told by another channel (the dedupe marks
  // the delivered ones; this verdict covers the rest). Never to waiters — the submitter owns its job.
  'attention:outcome:landed': {
    verdict: 'ride',
    why: 'the landing watcher or a land status read already delivered this outcome; the queue shows it',
  },
  'attention:outcome:canceled': {
    verdict: 'ride',
    why: 'a canceled job needs no action from its submitter; the landing queue shows the state',
  },
  'attention:outcome:superseded': {
    verdict: 'ride',
    why: 'a superseded job is history the landing queue records; nothing is owed to its submitter',
  },
  // The hold cleared — a notice, not owner approval, and no action follows from it.
  'attention:released': {
    verdict: 'ride',
    why: 'the hold cleared; the work continues and there is no step for the receiver',
  },
  // About the resumed session's own background tasks, and not urgent — it rides the next prompt.
  'attention:background_task_lost': {
    verdict: 'ride',
    why: "the resumed session's own lost background tasks are read on its next turn, never as a turn of its own",
  },

  // --- DROP: the producer stops sending it; the fact stays readable where `pull` names -------------

  // Status only, and already on the board. These are the STAGE
  // spellings lib/program/stage.js#computeLaneStage can produce — `working`, `waiting/<kind>`, `ended`
  // (plus the `person/<action>` and `reply/<state>` keys above, which are act facts). Deliberately NOT
  // a `lane.stage:*` catch-all: a `lane.stage` row whose reason is not a stage word is an act fact —
  // lib/program/escalation.js's `economy_escalation`, lib/program/batch-integrate.js's `batch_ejected`,
  // lib/program/batch-verdict.js's ejection reasons — and the rule is that nothing new is silently
  // demoted. Every stage value is enumerated here, so a new one fails the registry test instead.
  'lane.stage:working': {
    verdict: 'drop',
    pull: 'program_board (the lane\'s stage column)',
  },
  'lane.stage:waiting/*': {
    verdict: 'drop',
    pull: 'program_board (the lane\'s waiting_on column)',
  },
  'lane.stage:ended': {
    verdict: 'drop',
    pull: 'program_board (the lane list)',
  },
  // No agent can act on host load; the Machines page already shows it.
  'watchdog.alert:host_overloaded': {
    verdict: 'drop',
    pull: 'the Machines page (load average and cores)',
  },
  // Pushing main is owner-gated and fleet-sync / the landing queue own it; the board shows divergence.
  'watchdog.alert:main_diverged': {
    verdict: 'drop',
    pull: 'program_board (main divergence) and the fleet-sync status',
  },
  // The text says nothing about the watched session's own work; the owner sees the watch in the sidebar.
  'program.watch': {
    verdict: 'drop',
    pull: "the owner's watch list (sidebar) and program_watches",
  },
  'program.unwatch': {
    verdict: 'drop',
    pull: "the owner's watch list (sidebar) and program_watches",
  },
  // OWNED by the landing-queue program's red-self-fix lane; the interim auto-close job
  // retires open code-red requests, and the landing queue page carries the state.
  'attention:landing:code_red': {
    verdict: 'drop',
    pull: 'the landing queue page and the code-red request file (lib/landing/fix-request.js)',
  },
});

/** A payload field as a key fragment: a non-empty string, else ''. Never throws. */
function text(value) {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : String(value);
}

/**
 * The payload field(s) that carry a kind's `reason` half — the field the producer actually stores (see
 * the header). It is a TABLE rather than a switch because `verdictFor`'s inputs are read a second time
 * by the RIDE claim below (RIDE_CLAIM): the store renders the same predicate as SQL, and one table is
 * what keeps "which field holds the reason" from becoming two truths. The first non-empty field wins,
 * in order — which is exactly `payload.reason, else payload.stage` for `lane.stage`.
 * A kind that is not here carries no reason: its key is its bare `kind`.
 */
const REASON_FIELDS = Object.freeze({
  'lane.stage': Object.freeze(['reason', 'stage']),
  'watchdog.alert': Object.freeze(['type']),
  attention: Object.freeze(['reason']),
  'session.reply': Object.freeze(['state']),
  // The producer's own word — `unverified_ready` (push) or `verified` (ride) —
  // never the boolean `unverified_ready` FIELD, so the two keys above read as the facts they are and a
  // later producer cannot reach the push row by spelling a payload differently.
  'lane.evidence': Object.freeze(['reason']),
  // The ledger row's DELIVERY key — `needs_em` (the tick found ≥1 lane that needs
  // its EM) or `quiet` (none did). It is the one field of the payload the producer does not spell out, and it
  // is here rather than inferred from `needs_em_count` because a claim predicate reads a payload FIELD
  // (`reasonOf`), never a computed number: the two registry rows above are `kind:reason` keys, so a
  // ledger row's verdict follows from the same field the row is written with.
  'program.ledger': Object.freeze(['reason']),
});

/**
 * The `reason` half of the key, per kind (see REASON_FIELDS). PURE.
 * @param {string} kind
 * @param {object} payload
 * @returns {string}
 */
function reasonOf(kind, payload) {
  const fields = REASON_FIELDS[kind];
  if (!fields) return '';
  const p = payload && typeof payload === 'object' ? payload : {};
  for (const field of fields) {
    const value = text(p[field]);
    if (value) return value;
  }
  return '';
}

/** The registry key this fact resolves to, for a reader that wants to name it (tests, diagnostics). */
function keyFor(kind, payload) {
  const k = text(kind);
  const reason = reasonOf(k, payload);
  return reason ? `${k}:${reason}` : k;
}

/**
 * PURE: the verdict for one fact.
 *
 * Most specific wins: the exact `kind:reason` key, then the LONGEST matching `kind:prefix*` key, then
 * the bare `kind`, then `push`. `push` is the fallback on purpose — a producer this registry has never
 * seen must keep its old behaviour, never be silently demoted.
 *
 * @param {string} kind one of lib/program/events-render.js#EVENT_KINDS
 * @param {object} [payload] the producer's payload (only the four kinds above carry a reason)
 * @returns {Verdict}
 */
function verdictFor(kind, payload) {
  const k = text(kind);
  const reason = reasonOf(k, payload);
  if (reason) {
    const full = `${k}:${reason}`;
    const exact = PRODUCERS[full];
    if (exact) return exact.verdict;
    let winner = null;
    let winnerLength = -1;
    for (const key of Object.keys(PRODUCERS)) {
      if (!key.endsWith('*')) continue;
      const prefix = key.slice(0, -1);
      // A prefix must stay inside its own kind (`lane.stage:person/` can never match `lane.message:…`)
      // and must be a real prefix of this fact's key; the longest one is the most specific.
      if (!prefix.startsWith(`${k}:`)) continue;
      if (prefix.length <= winnerLength || !full.startsWith(prefix)) continue;
      winner = PRODUCERS[key];
      winnerLength = prefix.length;
    }
    if (winner) return winner.verdict;
  }
  const bare = PRODUCERS[k];
  return bare ? bare.verdict : 'push';
}

// --- the RIDE claim: the same table, as a predicate a CLAIM can apply ---------------------------------
//
// The RIDE carrier
// (lib/program/events.js#takeRideNotices) hands the target the ride rows it is owed on the target's OWN
// next call. It leases rows through lib/storage/program-store.js#claimEventsForTarget, and the claim
// used to take EVERY pending row for the target (a lease bumps `attempt_count`), so the carrier had to
// release the non-ride rows back to `pending` — which still left the bump behind on rows the ordinary
// drain owns, on every PostToolUse. RIDE_CLAIM is how the claim takes only ride rows, so nothing else
// is touched at all.
//
// `kind` ALONE CANNOT DECIDE IT. `verdictFor` reads the reason as well (REASON_FIELDS), and four of the
// five ride kinds mix verdicts inside one `kind`: `lane.stage:reply/*` rides while `lane.stage:person/*`
// is a PUSH, `watchdog.alert:stall` rides while `watchdog.alert:lane_question_escalated` is a PUSH,
// `session.reply:unanswered` rides while `session.reply:answered` is a PUSH, and `attention:outcome:
// landed` rides while `attention:conflict` is a PUSH. So RIDE_CLAIM is the narrowest predicate that
// matches `verdictFor(..., payload) === 'ride'` exactly: the ride kinds, each with the reason match its
// registry keys already state (a `prefix` for `kind:prefix*`, the literal `values` otherwise), plus the
// one carve-out below. Derived from PRODUCERS — never a second hand-kept list.
//
// THE CARVE-OUT IS NOT A VERDICT. A landing attention is RIDE by the registry yet is delivered by
// the landing gate, not by this carrier — exactly the exclusion lib/program/events.js
// #isLandingAttention and #isRideEvent apply in JS, so the SQL and the JS predicate agree row for row.
const RIDE_EXCLUDE = Object.freeze([
  Object.freeze({ kind: 'attention', field: 'source', value: 'landing' }),
]);

/** The `kind` half of a registry key (`lane.stage:reply/*` -> `lane.stage`); the bare key is its own. */
function kindOfKey(key) {
  const at = key.indexOf(':');
  return at === -1 ? key : key.slice(0, at);
}

/**
 * Fold PRODUCERS into the ride predicate. A bare `kind` key means EVERY payload of that kind rides; a
 * `kind:reason*` key is a prefix match and a `kind:reason` key a literal one, both read from the same
 * field table `reasonOf` uses. One entry per ride KIND (`values` sorted, so the rendering is stable).
 */
function buildRideClaim() {
  const always = [];
  const byKind = new Map();
  for (const [key, row] of Object.entries(PRODUCERS)) {
    if (row.verdict !== 'ride') continue;
    const kind = kindOfKey(key);
    if (kind === key) {
      always.push(kind);
      continue;
    }
    const reason = key.slice(kind.length + 1);
    const entry = byKind.get(kind)
      || { kind, fields: REASON_FIELDS[kind] || Object.freeze([]), values: [], prefix: null };
    if (reason.endsWith('*')) entry.prefix = reason.slice(0, -1);
    else entry.values.push(reason);
    byKind.set(kind, entry);
  }
  const reasons = [...byKind.values()]
    .map((entry) => Object.freeze({
      kind: entry.kind,
      fields: Object.freeze([...entry.fields]),
      values: Object.freeze(entry.values.slice().sort()),
      prefix: entry.prefix,
    }))
    .sort((a, b) => (a.kind < b.kind ? -1 : 1));
  const kinds = [...new Set([...always, ...reasons.map((entry) => entry.kind)])].sort();
  return Object.freeze({
    kinds: Object.freeze(kinds),
    always: Object.freeze(always.slice().sort()),
    reasons: Object.freeze(reasons),
    exclude: RIDE_EXCLUDE,
  });
}

// Built ONCE at load: it is a pure fold of a frozen table, so nothing in it can change per call.
const RIDE_CLAIM = buildRideClaim();

/**
 * The kinds that can carry a ride row — the coarse half of RIDE_CLAIM, for a caller that
 * wants a plain `kind` allow-list (lib/storage/program-store.js#claimEventsForTarget's `kinds`). A
 * caller that needs "ONLY ride rows, exactly" passes `rideClaim` instead.
 * @returns {string[]} a copy, so a caller cannot mutate the derived table
 */
function rideKinds() {
  return [...RIDE_CLAIM.kinds];
}

/**
 * The EXACT ride-row predicate, as plain data (strings, arrays and null only — it crosses
 * the DB-owner mutation boundary, so it must survive structured clone). The carrier
 * lib/program/events.js#takeRideNotices passes it as `rideClaim` and
 * lib/storage/program-store.js#claimEventsForTarget renders it as SQL, which is why "what is a ride"
 * stays in this one file.
 * @returns {{kinds:string[], always:string[], reasons:Array<{kind:string, fields:string[], values:string[], prefix:string|null}>, exclude:Array<{kind:string, field:string, value:string}>}}
 */
function rideClaim() {
  return RIDE_CLAIM;
}

// The switch is a REGISTERED flag read through lib/env-flags.js — the one canonical truthiness
// parser — registered here and nowhere else, so the raw `process.env.CTM_WAKE_BUDGET` read lives behind
// the same helper every other CTM flag uses (`tools/flag-lint.js`; the registry row is
// generated by the registration script, never by hand).
// ON in source, OFF for the helper's falsy token set ('0' above all — the byte-identical flag-off
// path); the registration's `default: true` is what makes an unset flag ON.
registerFlag('CTM_WAKE_BUDGET', {
  kind: 'bool',
  default: true,
  desc: 'Wake budget for cross-session program facts: every producer keeps its reviewed push / ride / '
    + 'drop verdict, a ride row is held 24 h out and rides its target\'s next call, and a dropped fact '
    + 'writes no row. 0 restores the earlier behaviour exactly — every fact is written due now.',
});

/**
 * The switch, read at CALL time (never memoized at load) so a test can pin it per call and an
 * operator's value set before boot is honoured. The read goes through lib/env-flags.js#boolFlag — the
 * canonical truthiness parser — with `true` as the source default, so an unset or empty flag is ON.
 * `env` is injectable for the same reason lib/program/events.js#rulingsQuietLanes takes one: the Router
 * passes `deps.env` (a test's own object) and `tools/flag-lint.js` keeps raw `process.env.CTM_*` reads
 * out of every file but lib/env-flags.js. An injected env is parsed by its own flags instance — the
 * same parser, never a second reading of the same name.
 * @param {object} [env]
 * @returns {boolean}
 */
function wakeBudgetEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_WAKE_BUDGET', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_WAKE_BUDGET', true);
}

module.exports = {
  PRODUCERS,
  verdictFor,
  wakeBudgetEnabled,
  // The same table as a claim predicate — `rideKinds` is the coarse `kind` list and
  // `rideClaim` the exact one (kinds + reason + the landing carve-out). Neither reads a clock, an env
  // or a store: they are PRODUCERS rendered.
  rideKinds,
  rideClaim,
  // The reason-field table `reasonOf` reads, exported for the same reason `keyFor` is: a test can
  // assert the SQL predicate's inputs against the JS one's, and a diagnostic can name the field.
  REASON_FIELDS,
  // Not part of the named surface, but the same review in one place: the resolved registry key is
  // what a diagnostic prints, and a test asserts the table against key by key.
  keyFor,
};
