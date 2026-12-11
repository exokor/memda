'use strict';
const S = require('../state');
const NOT_CURRENT_ADDRESSEE = 'not_current_addressee';
const ASK_SETTLE_NO_MACHINE = 'ask_settle_no_machine';
// The reason a `lane.stage` row that names no lane AND carries nothing to
// act on is settled consumed instead of delivered. Rendered, it was the bare `- lane : unknown` update
// that repeatedly blocked the EM's hook.
const EMPTY_LANE_STAGE_REASON = 'empty_lane_stage_dropped';

/** A non-empty primitive field as text, else '' (an object field names nothing). PURE. */
function fieldText(value) {
  if (value === undefined || value === null || typeof value === 'object') return '';
  return String(value).trim();
}

/**
 * PURE: a `lane.stage` row with no lane identity (`slug`/`lane`/`ticket_id`) and nothing to act
 * on (no `stage`, `reason` or `report`). Every other row, an escalation included, is untouched.
 */
function isUnrenderableStageRow(event) {
  if (!event || event.kind !== 'lane.stage') return false;
  const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
  if (fieldText(p.slug) || fieldText(p.lane) || fieldText(p.ticket_id)) return false;
  return !(fieldText(p.stage) || fieldText(p.reason) || (p.report && typeof p.report === 'object'));
}



/**
 * Does `programId`'s program still address `target` — is it that program's
 * EM, or the current holder (`program_lanes.ctm_session_id`) of a NON-ENDED lane of it, on a program
 * that has not ended? The measured failure this answers: `drainOnce` checked liveness, idleness
 * and the owner hold, never the ROLE — so a row was delivered to a session whose lane had ended, or
 * which a rebind had moved away from (a rebind leaves the previous holder's member row behind).
 *
 * A row with no `programId` is not program-scoped and is "current" here, as is any read that throws: a
 * database that never ran a program has no `programs`/`program_lanes` table, and the answer that
 * changes nothing is the honest one (the same narrow catch lib/program/lane-approvals.js#laneOfSession
 * carries). Read-only; never throws.
 * @param {object} handle a core db handle
 * @param {string} programId the row's program
 * @param {string} target the row's target session
 * @returns {boolean}
 */
function isCurrentAddressee(handle, programId, target) {
  const id = target === undefined || target === null ? '' : String(target);
  if (!handle || !programId || !id) return true; // not a program row: addressed to the session, as today
  try {
    const program = S.getProgram(handle, programId);
    if (!program || program.state === 'ended' || program.endedRecord) return false;
    if (String(program.emCtmSessionId) === id) return true;
    return S.listLanes(handle, programId).some((lane) => !lane.ended && String(lane.ctmSessionId) === id);
  } catch {
    /* expected: a database that never ran a program has no program tables — the read failure answers
       "still the addressee", so nothing that used to deliver stops delivering */
    return true;
  }
}

/**
 * The rows of `events` a drain may still deliver. A PROGRAM-SCOPED row whose target has stopped
 * being the addressee is settled `target_gone` / `not_current_addressee` here — through the router's
 * own `settleTerminal`, the one code path that writes that state (and the one that makes a reason
 * mandatory on) — counted in `summary.gone`, and never submitted and never re-targeted.
 * Every other row passes through untouched.
 * @param {{handle:object, events:Array<object>, settleTerminal:Function, summary:object}} args
 * @returns {Promise<Array<object>>} the rows still to deliver
 */
async function dropStaleAddressees({ handle, events, settleTerminal, summary }) {
  const live = [];
  const stale = [];
  for (const event of events) {
    // Exemption: a release/rebind notice is addressed to the session that just LOST the lane — the one
    // message it is still meant to see (see lane-rebind.js and program-ops.js#releaseLane).
    const releaseNotice = event.kind === 'lane.message' && event.payload && event.payload.notice === 'release';
    if (releaseNotice || !S.PROGRAM_SCOPED_KINDS.includes(event.kind) || isCurrentAddressee(handle, event.programId, event.targetCtmSessionId)) {
      live.push(event);
    } else {
      stale.push(event);
    }
  }
  if (stale.length) {
    await settleTerminal(stale, 'target_gone', NOT_CURRENT_ADDRESSEE);
    summary.gone += stale.length;
  }
  return dropEmptyStageRows(live, settleTerminal);
}

/**
 * Every delivery door (the drain, `takeInbox`, a push's ride rows) reads its
 * rows through `dropStaleAddressees`, so this is the one place a row that names nothing is withheld. It is
 * settled `delivered` with its reason (consumed: never redelivered, never an EM update) and REPORTed.
 * A batch of only such rows therefore leaves nothing to deliver, and the EM's hook does not block.
 */
async function dropEmptyStageRows(events, settleTerminal) {
  const empty = events.filter(isUnrenderableStageRow);
  if (!empty.length) return events;
  await settleTerminal(empty, 'delivered', EMPTY_LANE_STAGE_REASON);
  console.error(`[program-events] consumed ${empty.length} lane.stage row(s) that name no lane and nothing to act on`);
  return events.filter((event) => !isUnrenderableStageRow(event));
}

// The provenance
// fields a `ruling.changed` payload carries — the filing session and its rendered identity, the filer's
// own context and the said-at stamp, plus who withdrew it, why and when. EVERY field is added
// only when the producer supplied it, so a caller that passes none writes the earlier row. Module
// scope, beside the other helpers createEventRouter had to give up for its function-size budget.
function withRulingProvenance(payload, {
  filedBySession = null, filedByLine = null, context = null, saidAt = null,
  revokedByLine = null, revokeReason = null, revokedAt = null,
} = {}) {
  if (filedBySession) payload.filed_by = String(filedBySession);
  if (filedByLine) payload.filed_by_line = String(filedByLine);
  if (context) payload.context = String(context);
  if (saidAt) payload.said_at = String(saidAt);
  if (revokedByLine) payload.revoked_by_line = String(revokedByLine);
  if (revokeReason) payload.revoke_reason = String(revokeReason);
  if (revokedAt) payload.revoked_at = String(revokedAt);
  return payload;
}

// The owner-interrupt hold: the owner's own facts, read through optional deps so a router
// wired with neither behaves exactly as before. 'owner_hold' = the owner stopped this session (lib/owner-hold.js
// #get); 'user_driving' = the owner has an UNSENT draft (#draftOpen) — typing over it is the corruption this guards against.
function ownerDeliveryGate(deps, target) {
  if (typeof deps.ownerHoldOf === 'function' && deps.ownerHoldOf(target)) return 'owner_hold';
  if (typeof deps.draftOpen === 'function' && deps.draftOpen(target)) return 'user_driving';
  return null;
}

/**
 * The `lane.question` PRODUCER factory — the kind that was declared and
 * rendered but never produced. One row to the program's EM per inserted question, carrying
 * what the line and the EM's answer tool need: the question, its default, whether the lane is blocked
 * and on what, and the row id `memda_program_lane_answer` settles.
 *
 * A NON-BLOCKING question produces this event ONLY: it changes no stage, so `onReport` above enqueues
 * nothing for it — no double wake. A decision never reaches here at all.
 *
 * Module scope, like `createLaneWake`: the closures arrive as deps so `createEventRouter` stays inside
 * its own-line budget (tools/file-size-lint.js function-size view). `getLane` is the module-scope reader.
 * @returns {Function} onLaneQuestion(args) => Promise<number[]> the enqueued event ids
 */
function createLaneQuestionProducer({ handle, enqueue, emTargetFor }) {
  return async function onLaneQuestion({ programId, ticketId, questionId, question, defaultChoice = null, blocking = false, blockingReason = null }) {
    if (!programId || !ticketId || !questionId) return [];
    const em = emTargetFor(programId);
    if (!em) return [];
    const lane = S.getLane(handle(), ticketId);
    const id = await enqueue({
      programId,
      target: em.target,
      kind: 'lane.question',
      payload: {
        ticket_id: ticketId,
        slug: lane ? lane.slug : null,
        question_id: String(questionId),
        question: question === undefined || question === null ? '' : String(question),
        default: defaultChoice === undefined || defaultChoice === null ? null : String(defaultChoice),
        blocking: blocking === true,
        blocking_reason: blocking === true && blockingReason ? String(blockingReason) : null,
      },
    });
    return id === null ? [] : [id];
  };
}

/**
 * The two out-of-band kinds, handled before any local liveness gate: each row goes to the machine its
 * own payload names, never into a coalesced prompt. Moved verbatim out of createEventRouter>drainOnce
 * (its function-size budget) when two changes landed in one tree; `io` carries the
 * router's own collaborators. Adds to `summary` in place and returns the rows still to deliver the
 * ordinary way.
 */
async function deliverOutOfBand(io, target, claimedForTargetRaw, summary) {
  const { deliverNotice, deliverAskSettle, settleTerminal, settlePending, nowMs } = io;
  // A `program.notice` row goes to a session that is deliberately NOT a
  // member — it has no lane here and no claim on the member, so `machineFor(target)` would answer ''
  // and the local verdict just below would call a session this machine never had "gone". Handled
  // FIRST, per row, from the payload's own `machineInstanceId`, and never coalesced into a prompt.
  const notices = claimedForTargetRaw.filter((event) => event.kind === 'program.notice');
  for (const event of notices) {
    const noticeMachineId = String((event.payload && event.payload.machineInstanceId) || '');
    let sent = false;
    if (noticeMachineId) {
      try {
        sent = await deliverNotice(event, noticeMachineId, target);
      } catch (error) {
        // REPORT: a rejected transport is a failed delivery, never a terminal verdict — the row
        // stays pending with the existing backoff and is re-sent when the machine answers again.
        console.error('[program-events] program.notice failed:', (error && error.message) || error);
      }
    }
    if (sent) {
      await settleTerminal([event], 'delivered');
      summary.delivered += 1;
    } else if (!noticeMachineId && nowMs() - Number(event.createdAtMs || 0) > S.EVENT_BACKOFF.maxMs) {
      // A notice whose payload names no machine can never be routed, so re-pending it is a
      // row that will never end — the hazard lane-brief-ack.js acknowledges at the producer. Same shape
      // as the `ask.settle` stranded rule a few lines below: the first claim re-queues it under
      // `notice_no_machine`, and once the row is older than one backoff window there is nothing left to
      // wait for, so it is terminal under that same word (the closed set of terminal reasons).
      await settleTerminal([event], 'target_gone', 'notice_no_machine');
      summary.gone += 1;
    } else {
      await settlePending([event], noticeMachineId ? 'notice_failed' : 'notice_no_machine');
      summary.pending += 1;
    }
  }
  // An `ask.settle` row is the TARGET's verdict for an ask whose
  // asker lives on another machine — the same "not a prompt, destination from the payload" shape as
  // `program.notice` just above, and handled before the local liveness gate for the same reason:
  // the asker's session is not here, so `sessionAlive(target)` would falsely call it gone.
  const settles = claimedForTargetRaw.filter((event) => event.kind === S.ASK_SETTLE_KIND);
  for (const event of settles) {
    const settleMachineId = String((event.payload && event.payload.machine_instance_id) || '');
    const expiresAtMs = Number((event.payload && event.payload.expires_at_ms) || 0);
    if (expiresAtMs > 0 && nowMs() > expiresAtMs) {
      // The ask's OWN deadline is the terminal clock. The extra hour this used to
      // add (`expires_at_ms + 1 h`) bought nothing but latency — rows were retried many times
      // against zero deliveries. REPORT: the verdict never reached the asker's machine, so the
      // row is dropped rather than retried forever, under the word that says exactly that.
      console.error('[program-events] ask.settle dropped past the ask deadline:', String((event.payload && event.payload.ask_id) || ''));
      // `target_gone` is the only terminal state program_events allows besides `delivered`, and the
      // console line above is the REPORT: the reason recorded here is ASK_SETTLE_UNDELIVERED.
      await settleTerminal([event], 'target_gone', S.ASK_SETTLE_UNDELIVERED);
      summary.gone += 1;
      continue;
    }
    if (!settleMachineId) {
      // The payload names no destination, so no op can ever carry it — and the producer refuses
      // to write one (lib/program/session-asks.js#enqueueAskSettleOutbox). A row an older CTM already
      // queued is re-tried ONCE and is then terminal: a row that has already failed for exactly this
      // reason and is older than one retry window is settled `target_gone` under the same word, through
      // the router's own settleTerminal. It is never re-queued forever.
      const stranded = String(event.lastError || '') === ASK_SETTLE_NO_MACHINE
        && nowMs() - Number(event.createdAtMs || 0) > S.EVENT_BACKOFF.maxMs;
      if (stranded) {
        await settleTerminal([event], 'target_gone', ASK_SETTLE_NO_MACHINE);
        summary.gone += 1;
      } else {
        await settlePending([event], ASK_SETTLE_NO_MACHINE);
        summary.pending += 1;
      }
      continue;
    }
    let outcome = null;
    try {
      outcome = await deliverAskSettle(event, settleMachineId);
    } catch (error) {
      // REPORT: a rejected transport is a failed delivery, never a terminal verdict — the row
      // stays pending with the existing backoff and is re-sent when the machine answers again.
      console.error('[program-events] ask.settle failed:', (error && error.message) || error);
    }
    if (outcome && outcome.sent === true) {
      await settleTerminal([event], 'delivered');
      summary.delivered += 1;
    } else if (outcome && S.ASK_SETTLE_TERMINAL_CODES.includes(String(outcome.code || ''))) {
      // REPORT: the transport NAMED a verdict in ASK_SETTLE_TERMINAL_CODES — no
      // route, or a request this machine will never accept. Nothing is retried: the row is terminal on
      // this first attempt under the same honest word the deadline writes, so the asker's own machine
      // reaches its verdict instead of the outbox retrying a proven-dead route forever.
      console.error('[program-events] ask.settle undeliverable:', String(outcome.code), String((event.payload && event.payload.ask_id) || ''));
      await settleTerminal([event], 'target_gone', S.ASK_SETTLE_UNDELIVERED);
      summary.gone += 1;
    } else {
      // An UNKNOWN failure — a machine that is asleep or slow, an op that did not answer in
      // time. It is never a verdict, so the row keeps the existing backoff and the code it failed with
      // is recorded (the transport's own word, not the generic one) until the deadline above fires.
      await settlePending([event], (outcome && outcome.code) || 'ask_settle_failed');
      summary.pending += 1;
    }
  }
  return (notices.length || settles.length)
    ? claimedForTargetRaw.filter((event) => event.kind !== 'program.notice' && event.kind !== S.ASK_SETTLE_KIND)
    : claimedForTargetRaw;
}

/**
 * The two readers a checked
 * reference footnote is rendered from — the ruling ROW reader and the scope LABEL reader.
 * `deps.readRuling` / `deps.programLabelOf` win where a caller has one (the way `deps.readGrant`
 * does); otherwise the router's OWN rulings surface answers — the surface `rulingsDelta` and
 * `markRulingsSeen` already read — and the label comes from store-read.js#getProgramLabel over the
 * same handle, so production checks a cited `rul_` id without building a second surface. A rules
 * surface that carries no `readRuling` (a test double built only for the delta) leaves it null, and a
 * citation then renders the "not found" line rather than an unchecked claim. Never throws.
 */
function referenceReaders(deps, rulings) {
  // Resolved at CALL time, like every other reader this router holds: the handle is not necessarily
  // open when the drain is wired (server/init/14.js), and `getProgramLabel` never throws either way.
  const handle = () => (typeof deps.db === 'function' ? deps.db() : deps.db);
  return {
    readRuling: typeof deps.readRuling === 'function'
      ? deps.readRuling
      : (typeof rulings.readRuling === 'function' ? (id) => rulings.readRuling(id) : null),
    programLabelOf: typeof deps.programLabelOf === 'function'
      ? deps.programLabelOf
      : (scope) => S.programLabelFor(handle(), scope),
    // The machine NAME a remote footnote prints (wired from
    // lib/program/peer-handlers.js#machineDisplayName); absent, the renderer falls back to the id.
    machineName: typeof deps.machineName === 'function' ? deps.machineName : null,
  };
}

/**
 * The quiet-lanes switch. It reads
 * `CTM_PROGRAM_RULINGS_QUIET_LANES !== '0'` — ON in source, OFF only for the literal '0'. It is read
 * at CALL time (never memoized at load), so a test can pin it per call and an operator's value set
 * before boot is honoured; the caller passes `deps.env` when it has one (a test, an embedder holding
 * a copied env) and nothing in production, where the process env is read. `env` is injectable exactly
 * as lib/program/watchdog.js#loadHysteresisEnabled's is, and for the same reason: tools/flag-lint.js
 * keeps raw `process.env.CTM_*` reads out of every file but lib/env-flags.js, so the process env sits
 * behind this parameter rather than at the call site.
 */
function rulingsQuietLanes(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  return String(source.CTM_PROGRAM_RULINGS_QUIET_LANES ?? '') !== '0';
}

/**
 * One target's "Waiting on the
 * owner" block, or `''`. `reader` is the router's injected `deps.ownerBlockFor` (wired by
 * lib/program/events-wiring.js, absent ⇒ `''`, i.e. exactly today's text). A fault in the reader
 * is HANDLED here — reported and dropped — because an open question must never stop a delivery; every
 * other caller-visible behaviour is the reader's own string, verbatim. Module scope, not a closure in
 * createEventRouter, whose function-size budget it would otherwise grow.
 * @param {Function|null} reader (targetSessionId, nowMs) => string
 * @param {string} target the session this delivery goes to
 * @param {number} at the router's clock for this delivery
 * @returns {string}
 */
function ownerBlockOf(reader, target, at) {
  if (typeof reader !== 'function') return '';
  try {
    const block = reader(target, at);
    return typeof block === 'string' ? block : '';
  } catch (error) {
    // REPORT: the delivery goes out without the block; the reader's own fault is logged here.
    console.error('[program-events] owner-question block failed:', (error && error.message) || error);
    return '';
  }
}

/**
 * The ask row an
 * undeliverable notice routes on, read through the router's own store surface. A row naming a
 * `from_machine_instance_id` means the asker runs on another machine, so the verdict leaves as an
 * `ask.settle` outbox row instead of a local `session.reply` for a session this machine does not hold.
 * Module scope, not a closure in createEventRouter, whose function-size budget it would otherwise grow
 * (the same reason ownerBlockOf lives here). Every fault is the caller's to HANDLE (it falls back to
 * the local notice), so nothing is caught here.
 * @param {Function} store the program store's single owner mutation: store(op, args)
 * @param {string} askId
 * @returns {Promise<object|null>}
 */
async function readAskForNotice(store, askId) {
  const found = await store('sessionAskGet', { id: String(askId) });
  return (found && found.ask) || null;
}
exports.isCurrentAddressee = isCurrentAddressee;
exports.dropStaleAddressees = dropStaleAddressees;
exports.withRulingProvenance = withRulingProvenance;
exports.ownerDeliveryGate = ownerDeliveryGate;
exports.createLaneQuestionProducer = createLaneQuestionProducer;
exports.deliverOutOfBand = deliverOutOfBand;
exports.referenceReaders = referenceReaders;
exports.rulingsQuietLanes = rulingsQuietLanes;
exports.ownerBlockOf = ownerBlockOf;
exports.readAskForNotice = readAskForNotice;
exports.isUnrenderableStageRow = isUnrenderableStageRow;
