'use strict';
const S = require('../state');
const stageBefore = require('../parts/01-stage-before');
const createEvent = require('../parts/03-create-event');
const RIDE_HOLD_MS = 86_400_000;
const RIDE_NOTICE_MAX = 8;
const RIDE_NOTICE_TEXT_MAX = 8_000;



// The program event router — producers, the leased drain, coalescing and backoff.
//
// WHY THIS MODULE EXISTS. Waking the EM on every TL report spent lead turns on waits that mostly
// carried nothing. So CODE decides here, and a
// session is woken only for a fact it must act on:
//
//   * Level-triggered: a producer writes a row and the NEXT drain reads the world (the landing
//     job file, the session's liveness) and acts on what it finds. A missed or duplicate wake is
//     therefore harmless — the row is still pending and the same clientMessageId is reused, so
//     `submit` stays idempotent (`'pe-' + first_event_id`).
//   * One wake carries every pending fact for that target: rows are grouped by target session and
//     become ONE prompt per drain. Five events due together for one lane arrive as one message.
//
// EVERY DEPENDENCY IS INJECTED, INCLUDING THE CLOCK. This module performs no I/O of its own: `store`
// is the program store's single owner-mutation surface (`programStoreMutate(op, args)`), `db` is a
// READ handle (a handle or a `() => handle`), `submit` is the existing submission path, and
// `sessionAlive` / `isIdle` / `readLandingJob` / `noteLaneApproval` / `now` are the platform facts.
// That is what lets the unit tests drive the whole router — lease expiry, backoff, coalescing,
// target_gone — on an in-memory SQLite handle with fake deps and no live session or port.
//
// the RULING DELTA RIDES THIS PATH. A delivery to a program member that is behind on the
// owner's ruling version is PREFIXED with lib/program/rulings.js#renderDelta, and the member's
// watermark advances ONLY after the submit answered ok — a refused or held delivery must re-send the
// same delta next time, or a lane could miss a ruling entirely. `deps.rulings` overrides the
// collaborator; without one this router builds it from its own `store`/`db`/`now`, so nothing here
// reads a flag, a file or an api module.
//
// BACKOFF: 2 s doubling, capped at 60 s; the lease is 60 s. A row that
// cannot be delivered keeps its attempt_count so the next failure waits longer.
//
// BUSY TARGETS ARE SERVED THROUGH THE INBOX.
// The typed-prompt path below still refuses a target that is mid-turn, because whether a TUI RETAINS a
// prompt typed during a running turn is still unmeasured; instead a busy target's rows are handed
// to it inside the response to its own program POST (`takeInbox`), which it reads by construction. The
// idle gate therefore no longer decides whether a message arrives, only which path brings it — and
// is no longer load-bearing for a session that calls a program tool at all.

{ const __split_t = require('../../store-read'); S.getLane = __split_t.getLane; S.getMember = __split_t.getMember; S.getProgram = __split_t.getProgram; S.latestReports = __split_t.latestReports; S.listLanes = __split_t.listLanes; }
// The router's PURE content layer (the event vocabulary + backoff table and every renderer) lives in
// lib/program/events-render.js, hand-split out of this file. Every name below was defined here before
// and is re-exported unchanged, so no caller and no wiring moved.
{ const __split_t = require('../../events-render'); S.EVENT_BACKOFF = __split_t.EVENT_BACKOFF; S.GONE_MEMBER_SAYS = __split_t.GONE_MEMBER_SAYS; S.EVENT_KINDS = __split_t.EVENT_KINDS; S.DELIVERY_TEXT_MAX = __split_t.DELIVERY_TEXT_MAX; S.CLAIM_LIMIT = __split_t.CLAIM_LIMIT; S.DEFAULT_OWNER = __split_t.DEFAULT_OWNER; S.LANDING_TERMINAL_STATES = __split_t.LANDING_TERMINAL_STATES; S.MESSAGE_BODY_MAX = __split_t.MESSAGE_BODY_MAX; S.AGE_STAMP_MIN_MS = __split_t.AGE_STAMP_MIN_MS; S.NEXT_ACTION_ATTENTION = __split_t.NEXT_ACTION_ATTENTION; S.backoffMsFor = __split_t.backoffMsFor; S.programLabelFor = __split_t.programLabelFor; S.activeProgramIds = __split_t.activeProgramIds; S.stageChangeEvent = __split_t.stageChangeEvent; S.landingJobIdFor = __split_t.landingJobIdFor; S.programIdOf = __split_t.programIdOf; S.relayBatches = __split_t.relayBatches; S.buildPrompt = __split_t.buildPrompt; S.mergeClaimed = __split_t.mergeClaimed; S.watchdogSentence = __split_t.watchdogSentence; S.eventLine = __split_t.eventLine; S.watchNoticeText = __split_t.watchNoticeText; S.grantLine = __split_t.grantLine; S.grantDecidedLine = __split_t.grantDecidedLine; S.grantTargetSummary = __split_t.grantTargetSummary; S.ageSuffix = __split_t.ageSuffix; S.NEXT_ACTION = __split_t.NEXT_ACTION; S.NEXT_ACTION_WATCHDOG = __split_t.NEXT_ACTION_WATCHDOG; S.NEXT_ACTION_RULING = __split_t.NEXT_ACTION_RULING; S.NEXT_ACTION_GRANT = __split_t.NEXT_ACTION_GRANT; S.footerFor = __split_t.footerFor; S.REPLY_NOT_UNDERSTOOD = __split_t.REPLY_NOT_UNDERSTOOD; }
{ const __split_t = require('../../stage'); S.computeLaneStage = __split_t.computeLaneStage; }
{ const __split_t = require('../../events-remote'); S.createRemoteDelivery = __split_t.createRemoteDelivery; }
// The attention primitive
// its id, its record and its ONE rendered line live in../attention and are rendered by
// lib/program/events-render.js; the holder ('s landing queue, the restore path, the ask
// surface) writes the record, this module delivers it.
// The attention store — the three functions this file used to define inline.
// They live in the sweeps module (which already owns everything that touches the landing queue) so
// `createEventRouter` composes them in one line and stays inside its function-size budget.
{ const __split_t = require('../../attention-sweeps'); S.createAttentionStore = __split_t.createAttentionStore; }
// The ask-settle outbox kind, named ONCE in the ask core so the producer
// (lib/program/session-asks.js), this drain and the peer handler cannot drift.
// It adds `ASK_SETTLE_UNDELIVERED`, the honest word a settle that never got home is dropped
// under — see ASK_SETTLE_TERMINAL_CODES below for the transport verdicts that stop it on the first try.
{ const __split_t = require('../../session-asks'); S.ASK_SETTLE_KIND = __split_t.ASK_SETTLE_KIND; S.ASK_SETTLE_UNDELIVERED = __split_t.ASK_SETTLE_UNDELIVERED; S.NO_ROUTE_CODES = __split_t.NO_ROUTE_CODES; }
// The ruling delta a delivery
// carries. The caller may inject its own collaborator (`deps.rulings`); otherwise one is built from
// the SAME store/db/clock this router already holds, so no caller has to wire a second one.
{ const __split_t = require('../../rulings'); S.createRulings = __split_t.createRulings; }
// The lane-wake
// collaborator — the lane readers, the wake bound (LANE_WAKE_MAX / LANE_WAKE_WINDOW_MS), the wake
// primitive, the `goneReason` word and the per-tick `lane.unreachable` notices. Extracted for the
// same reason lib/program/events-remote.js exists: to keep createEventRouter inside its size budget.
{ const __split_t = require('../../lane-wake'); S.createLaneWake = __split_t.createLaneWake; }
// parked-ask (C): the asker-notice collaborator
// when a `session.ask` row is settled `target_gone`, the ask behind it is settled `unanswered` and its
// asker gets ONE `session.reply` with the reason. Its own module for the router's size budget (the same
// reason lane-wake.js exists).
{ const __split_t = require('../../ask-undeliverable'); S.createAskUndeliverable = __split_t.createAskUndeliverable; }
// (ask-header): a session ask/reply rides this SAME queue, under the pseudo program id
// `session-asks` (lib/program/session-asks.js#ASK_PROGRAM_ID) — the id has exactly one owner, so it
// is imported rather than re-declared here. No cycle: session-asks.js requires only ./staffing.
// QUESTION_MAX / ANSWER_MAX come from the same owner: a delivered ask must never cut below the limit
// the ask itself was accepted at.
{ const __split_t = require('../../session-asks'); S.ASK_PROGRAM_ID = __split_t.ASK_PROGRAM_ID; S.QUESTION_MAX = __split_t.QUESTION_MAX; S.ANSWER_MAX = __split_t.ANSWER_MAX; }
// The producer
// registry — ONE pure verdict per fact (push / ride / drop) and the CTM_WAKE_BUDGET read. This module
// is the DOOR that applies it: `enqueue` writes no row for a drop and holds a ride 24 h out, and the
// drain settles a ride row it ever claimed on its own terminal, before any wake. Everything about what
// belongs in which class lives in that file, not here. adds the claim's own half of the
// table: `rideClaim` is that registry as the predicate the RIDE carrier leases with (AC-a), so "what
// is a ride" is stated once and rendered twice — SQL here, `verdictFor`/`isRideEvent` in JS.
{ const __split_t = require('../../delivery-class'); S.verdictFor = __split_t.verdictFor; S.wakeBudgetEnabled = __split_t.wakeBudgetEnabled; S.rideClaim = __split_t.rideClaim; }
// the retirement of the five scattered RIDE alerts and its own switch.
// The KEY LIST is the ledger's (lib/program/progress-ledger.js — it names the facts it reports, and
// `keyFor` is the registry's own resolver, so the retired set and the registry can never disagree about
// what a `watchdog.alert` + payload IS); the FLAG is lib/program/progress-ledger-flag.js's, read with
// the caller's env exactly as `wakeBudgetEnabled` is.
{ const __split_t = require('../../progress-ledger'); S.isRetiredAlertFact = __split_t.isRetiredAlertFact; }
{ const __split_t = require('../../progress-ledger-flag'); S.progressLedgerEnabled = __split_t.progressLedgerEnabled; }

// The kinds addressed to a ROLE inside
// a program — the program's EM, or a lane's current holder. Every other kind is addressed to a SESSION
// (`session.ask`/`session.reply`, `attention`, a watch notice, a peer relay, an ask settle, the join/
// release outbox pair) and keeps its liveness checks exactly as they were; a kind added later is
// session-addressed until it is named here.
S.PROGRAM_SCOPED_KINDS = Object.freeze([
  'lane.message', 'lane.stage', 'lane.question', 'lane.approval', 'landing.settled',
  'ruling.changed', 'watchdog.alert', 'grant.issued', 'grant.decided', 'lane.unreachable',
  // The 2-min stuck-screen notice, addressed to the program's EM (lib/program/lane-resume-blocked.js).
  'lane.resume_blocked',
  // The ONE fact a `ready` with
  // nothing checkable behind it produces, addressed to the program's EM (lib/program/report.js#
  // enqueueLaneEvidence). Program-scoped, so the row's target is checked as the program's EM
  // (`isCurrentAddressee`) rather than as an arbitrary session — the same rule every other row here
  // follows.
  'lane.evidence',
  // The progress ledger, one row
  // per program per tick, addressed to the program's EM (lib/program/watchdog-wiring.js#
  // createProgressLedgerTick). Program-scoped for the same reason as every other row here: its target is
  // checked as the program's EM (`isCurrentAddressee`), never as an arbitrary session.
  'program.ledger',
]);

// the reason word, named once: since a `target_gone` settle REQUIRES a reason — the
// failure mode is rows going terminal with nothing to explain them.


// How far out a RIDE row is written. the number, and the whole mechanism of
// "info rides, it never wakes": `programEventClaim` only takes rows whose `next_retry_at_ms` has
// passed, so a ride row is invisible to the ordinary drain and reaches its target through
// `programEventClaimForTarget` — a PUSH delivery for the same target, or the target's own `takeInbox`.
//
// EXPORTED, so a producer that
// must apply the hold itself — lib/program/report.js#enqueueLaneEvidence writes its one `lane.evidence`
// row through the store op, not through `enqueue` — states the same number rather than a second copy.
// This module remains its owner.
 // 24 h
// the reason word for the one way a ride row ever goes terminal on its own: its hold ran out.


// The RIDE
// carrier's own numbers. The per-response budget (≤ 8,000 chars, oldest-first, overflow named)
// is the whole ride block; each row is ONE line, clipped to its own cap so a single long row can never
// eat the block.
 // rows per hook response
 // chars, the whole ride block
 // chars, one rendered row
// The lease this carrier claims under (its own, like `program-inbox`'s), and the word a row that did
// not fit the bound carries back to `pending`: it waits for the target's NEXT call, never for a wake.



// The word an `ask.settle` row with no machine id
// carries — first as the reason it is held, then (past one retry window) as the reason it is terminal.
// Named once, so the hold and the terminal settle can never drift apart.


// The transport verdicts
// that prove an `ask.settle` row can NEVER get home, so the drain stops it on its FIRST attempt instead
// of spending the ask's remaining TTL re-pending it (rows can be retried many times and
// deliver nothing). TWO classes, both terminal, both READ OFF THE TRANSPORT'S OWN ANSWER:
//
//   no route  nothing was sent and no route exists at all — the same three codes the ask surface has
//             always refused with at create time — SPREAD from lib/program/session-asks.js#NO_ROUTE_CODES,
//             so the three strings have exactly one owner (its other reader is that module's own
//             `remoteRefusalCode`, which lib/program/peer-transport.js#sendToMachine's refusals feed).
//   request   the route exists, but the request can never be accepted, so a resend changes nothing —
//             the four codes lib/program/peer-transport.js#PEER_ERROR_MAP marks `retryable: false`.
//
// Everything else is UNKNOWN, never a verdict: `op_failed`, `op_not_ready`, an unmapped code, and
// CRUCIALLY `machine_unreachable` / `hub_unreachable` / `hub_busy` / `deadline` — a machine that is
// asleep, slow or mid-turn must still be retried to the ask's own deadline ('s anti-goal, "a
// sleeping peer is still retried to the deadline — no self-inflicted outage", "a naive breaker turns
// 'asleep, will answer on wake' into a hard failure"). The deadline clock below is what bounds those.
S.ASK_SETTLE_TERMINAL_CODES = Object.freeze([
  ...S.NO_ROUTE_CODES,
  'peer_without_program_pool', 'caller_not_verified', 'op_not_allowed', 'args_too_large',
]);

S.__module.exports = {
  createEventRouter: createEvent.createEventRouter, stageBeforeReport: stageBefore.stageBeforeReport, stageChangeEvent: S.stageChangeEvent, watchdogSentence: S.watchdogSentence, backoffMsFor: S.backoffMsFor, buildPrompt: S.buildPrompt, eventLine: S.eventLine, watchNoticeText: S.watchNoticeText, grantLine: S.grantLine, grantDecidedLine: S.grantDecidedLine,
  // The RIDE carrier — the mechanism (takeRideNotices, for a
  // caller with its own store io) and the dbModule factory lib/api/ingress.js wires, so the hook path
  // needs no second store. isRideEvent and the two bounds are exported for the contract test.
  takeRideNotices: stageBefore.takeRideNotices, createRideCarrierForDbModule: stageBefore.createRideCarrierForDbModule, isRideEvent: stageBefore.isRideEvent, RIDE_NOTICE_MAX, RIDE_NOTICE_TEXT_MAX,
  grantTargetSummary: S.grantTargetSummary, landingJobIdFor: S.landingJobIdFor, ageSuffix: S.ageSuffix, mergeClaimed: S.mergeClaimed, EVENT_BACKOFF: S.EVENT_BACKOFF, EVENT_KINDS: S.EVENT_KINDS, LANDING_TERMINAL_STATES: S.LANDING_TERMINAL_STATES,
  CLAIM_LIMIT: S.CLAIM_LIMIT, MESSAGE_BODY_MAX: S.MESSAGE_BODY_MAX, DELIVERY_TEXT_MAX: S.DELIVERY_TEXT_MAX, AGE_STAMP_MIN_MS: S.AGE_STAMP_MIN_MS, NEXT_ACTION_ATTENTION: S.NEXT_ACTION_ATTENTION,
  // the 24 h RIDE hold, named once — the producer that writes its own
  // `lane.evidence` row (lib/program/report.js#enqueueLaneEvidence) reads it here.
  RIDE_HOLD_MS,
  // The content-derived footer and its three sentences.
  NEXT_ACTION: S.NEXT_ACTION, NEXT_ACTION_WATCHDOG: S.NEXT_ACTION_WATCHDOG, NEXT_ACTION_RULING: S.NEXT_ACTION_RULING, NEXT_ACTION_GRANT: S.NEXT_ACTION_GRANT, footerFor: S.footerFor,
  // The "not understood" rewrite line.
  REPLY_NOT_UNDERSTOOD: S.REPLY_NOT_UNDERSTOOD,
};