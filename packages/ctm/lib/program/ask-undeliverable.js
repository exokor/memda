'use strict';

// The ask path's "tell the asker at
// once" collaborator. When the drain gives up on a `session.ask` row — the wake budget is spent, or
// the target is not in the session map at all — the ask it carried can never be delivered, so the ASKER
// is told the moment that verdict lands rather than waiting out the expiry. The row is settled
// `unanswered` FIRST, and the notice is enqueued ONLY when that guarded settle actually changed
// a row (`changes > 0`) — so two settle sites, or a settle that lost a race to the target's own reply,
// can never tell the asker a second time.
//
// The notice ROUTES on
// the ask row. When the asker runs on ANOTHER machine (`from_machine_instance_id` set), a local
// `session.reply` addressed to its session id could only be settled `target_gone` and dropped by the
// drain's local-liveness gate — the asker would never be told. Such a verdict travels home over the
// SAME `ask.settle` outbox row the normal reply uses, so the asker's own machine settles its shadow
// row and enqueues the local reply there. The row is read through the optional `ctx.readAsk`; without
// one the notice is the local `session.reply` it has always been.
//
// The mirror case: a `session.reply`
// whose ASKER is gone was settled by the drain and then dropped in silence, so the session that answered
// never learned its answer was never read. `failReplyRow` gives it the same treatment — the row terminal,
// one line to the REPLIER, and nothing more.
//
// It lives here, not inline in lib/program/events.js#createEventRouter, for the same reason
// lib/program/lane-wake.js does: the router's function-size budget. Every dependency arrives through
// `ctx` and is read at CALL time, so the router stays the one owner of the store, the clock and the
// enqueue path. A failure in either step is REPORTed (console.error) and never fails the tick.

// lib/program/session-asks.js#ASK_PROGRAM_ID — the constant program id asks ride under (that module owns
// the id, but it is a plain string with no FK, so the router-side helper does not import the ask core).
const ASK_PROGRAM_ID = 'session-asks';

// The two words CTM's OWN undeliverable notices carry in `reason` — `target_unreachable:` is the
// asker's notice (failAskRow) and `asker_gone:` is the replier's (failReplyRow). Both notices
// ARE `session.reply` rows, so without this a notice that is itself undeliverable — the asker is gone
// too, or a session answered itself — would be noticed again, once per tick, forever. A row already
// carrying one of these words is the END of the chain, never the start of another.
const NOTICE_REASON = /^(?:target_unreachable|asker_gone):/;

/**
 * The ask row the notice routes on, or null. Every fault is HANDLED — an unreadable row (or no
 * reader at all) falls back to the LOCAL notice, which is the earlier behaviour exactly.
 * @param {Function|null} readAsk async (askId) => askRow|null
 * @param {string} askId
 * @returns {Promise<object|null>}
 */
async function readAskRow(readAsk, askId) {
  if (typeof readAsk !== 'function') return null;
  try {
    const ask = await readAsk(String(askId));
    return ask && typeof ask === 'object' ? ask : null;
  } catch (error) {
    // REPORT: the ask row is already settled, so the notice is still owed; a failed read only means it
    // is addressed the local way (the asker is local in the case this fallback was written for).
    console.error('[program-events] sessionAskGet (undeliverable ask) failed:', (error && error.message) || error);
    return null;
  }
}

/**
 * @param {object} ctx
 * @param {Function} ctx.store the program store's single owner mutation: store(op, args)
 * @param {Function} ctx.enqueue async ({programId, target, kind, payload}) => id|null
 * @param {Function} ctx.nowMs () => number
 * @param {Function} [ctx.sessionTitle] (sessionId) => string|null  the from_title reader (optional)
 * @param {Function} [ctx.readAsk] async (askId) => askRow|null  the ask-row reader the notice routes on
 */
function createAskUndeliverable(ctx = {}) {
  const store = typeof ctx.store === 'function' ? ctx.store : (ctx.store && ctx.store.mutate);
  const enqueue = typeof ctx.enqueue === 'function' ? ctx.enqueue : null;
  const nowMs = typeof ctx.nowMs === 'function' ? ctx.nowMs : () => Date.now();
  const sessionTitle = typeof ctx.sessionTitle === 'function' ? ctx.sessionTitle : null;
  const readAsk = typeof ctx.readAsk === 'function' ? ctx.readAsk : null;

  /** The target's display name for the reply envelope, or the raw id when there is no reader. */
  function titleFor(target) {
    const id = String(target || '');
    if (!sessionTitle) return id;
    try {
      return String(sessionTitle(id) || '') || id;
    } catch {
      // expected: an unreadable session map leaves the id as the name — never a second failure
      return id;
    }
  }

  /**
   * Settle ONE `session.ask` row `unanswered` and, only when that changed a row, tell its asker with one
   * notice carrying the reason — a LOCAL `session.reply` when the asker runs here, an `ask.settle`
   * outbox row addressed to the asker's machine when it does not. Returns 1 when the asker was
   * told, else 0.
   */
  async function failAskRow(event, target, reason) {
    const askId = event && event.payload && event.payload.ask_id;
    if (!askId) return 0;
    const from = String((event.payload && event.payload.from) || '');
    if (!from) return 0;
    let settled = null;
    try {
      settled = await store('sessionAskSettle', {
        id: String(askId), state: 'unanswered', answer: null, settledAtMs: nowMs(),
      });
    } catch (error) {
      // REPORT: a storage failure here must never fail the tick; the ask is left to the sweep's expiry.
      console.error('[program-events] sessionAskSettle (undeliverable ask) failed:', (error && error.message) || error);
      return 0;
    }
    if (!(Number((settled && settled.changes) || 0) > 0)) return 0;
    if (!enqueue) return 1;
    // The ask row names the machine the ASKER runs on. When it is set this machine does not hold
    // the asker at all, so a local `session.reply` to that id could only be settled `target_gone` and
    // dropped by the drain's local-liveness gate — the verdict travels home over the SAME outbox row
    // the normal reply uses instead (the shape lib/program/session-asks.js#enqueueAskSettleOutbox
    // produces, and what lib/program/events.js#deliverOutOfBand sends: addressed to the asker's machine
    // in `machine_instance_id`, with `expires_at_ms` carrying the origin's own deadline).
    const ask = await readAskRow(readAsk, askId);
    const machine = String((ask && ask.fromMachineInstanceId) || '');
    try {
      if (machine) {
        await enqueue({
          programId: ASK_PROGRAM_ID,
          // The asker's session id as THIS machine recorded it (`payload.from` is the same id; the row
          // is the authority, and the fallback keeps a row with no id from dropping the notice).
          target: String((ask && ask.fromCtmSessionId) || from),
          kind: 'ask.settle',
          payload: {
            ask_id: String(askId),
            state: 'unanswered',
            answer: null,
            from_title: titleFor(target),
            reason: `target_unreachable:${reason}`,
            machine_instance_id: machine,
            // The peer route needs a non-empty caller: the session on THIS machine the verdict is about.
            from_ctm_session_id: String((ask && ask.toCtmSessionId) || target || ''),
            expires_at_ms: Number((ask && ask.expiresAtMs) || 0),
          },
        });
      } else {
        await enqueue({
          programId: ASK_PROGRAM_ID,
          target: from,
          kind: 'session.reply',
          payload: {
            ask_id: String(askId),
            from: String(target),
            from_title: titleFor(target),
            state: 'unanswered',
            answer: null,
            reason: `target_unreachable:${reason}`,
          },
        });
      }
    } catch (error) {
      // REPORT: the ask row is already settled; a notice that could not be queued is logged, not retried
      // into a failed tick (the sweep's own reply is the backstop).
      console.error('[program-events] ask unreachable notice failed:', (error && error.message) || error);
    }
    return 1;
  }

  /**
   * Settle ONE `session.reply` row `target_gone` and, only when that changed a row, tell its REPLIER —
   * with exactly one line — that its answer never reached the session that asked. Returns 1 when the
   * replier was told, else 0.
   *
   * A reply whose ASKER is gone used to be dropped
   * in silence — the drain settled the row and stopped there, so a session that answered a peer which had
   * since exited never learned its answer was never read. Same shape as `failAskRow` above: the row first,
   * the notice only for a settle that actually changed something.
   *
   * The notice
   * ROUTES on the ask row, exactly as `failAskRow`'s does. The replier is the reply's SENDER
   * (`payload.from`) and MOST such replies are local (`replyAsk`'s local target, `settleFromSweep`'s
   * non-shadow fork, both resolved here) — but the ORIGIN's own settle of a SHADOW row
   * (lib/program/session-ask-peer.js#askSettleHandler, and `settleFromSweep`'s shadow fork) writes a
   * local reply whose `from` is the TARGET session id, which runs on the machine the shadow was bound
   * to (`to_machine_instance_id`). For THAT row a local `session.reply` could only be settled
   * `target_gone` and dropped by the drain's local-liveness gate, so the line travels home over the
   * SAME `ask.settle` outbox row the other verdicts use — the ask row is the authority for the machine,
   * just as it is one function up. (This is the residual reported and left alone; a later change closes it,
   * and the meta-test in tests/session-ask-settle-paths.test.js fails on the count if any future settle
   * site forgets the rule.)
   */
  async function failReplyRow(event, target, reason) {
    const payload = event && event.payload && typeof event.payload === 'object' ? event.payload : {};
    const askId = payload.ask_id === undefined || payload.ask_id === null ? '' : String(payload.ask_id);
    // The REPLIER is the reply's sender — the session this one line is owed to.
    const replier = String(payload.from || '');
    if (!askId || !replier) return 0;
    // A notice is itself a `session.reply` row, so it is never noticed again (see NOTICE_REASON): two
    // gone sessions, or a session that answered itself, must not bounce one line each way per tick.
    if (NOTICE_REASON.test(String(payload.reason || ''))) return 0;
    let settled = null;
    try {
      settled = await store('programEventSettle', {
        id: event.id, state: 'target_gone', lastError: `asker_gone:${reason}`, nowMs: nowMs(),
      });
    } catch (error) {
      // REPORT: a storage failure here must never fail the tick — the row the drain already settled
      // `target_gone` stays terminal either way.
      console.error('[program-events] programEventSettle (undeliverable reply) failed:', (error && error.message) || error);
      return 0;
    }
    if (!(Number((settled && settled.changes) || 0) > 0)) return 0;
    if (!enqueue) return 1;
    // The ask row names the machine the REPLIER runs on when the reply this machine wrote was the
    // ORIGIN's own settle of a shadow row (see the docblock). When it is set, a local `session.reply`
    // to `payload.from` could only be settled `target_gone` and dropped — the line travels home as the
    // same `ask.settle` outbox row `failAskRow` writes, addressed to the machine the ask row names.
    const ask = await readAskRow(readAsk, askId);
    const machine = String((ask && ask.toMachineInstanceId) || '');
    try {
      if (machine) {
        await enqueue({
          programId: ASK_PROGRAM_ID,
          // The replier's session id as the machine that holds it knows it: the ask row's own target
          // (`payload.from` is the same id; the row is the authority, and the fallback keeps a row
          // with no id from dropping the line).
          target: String((ask && ask.toCtmSessionId) || replier),
          kind: 'ask.settle',
          payload: {
            ask_id: askId,
            state: String(payload.state || 'answered'),
            answer: null,
            from_title: titleFor(target),
            reason: `asker_gone:${reason}`,
            machine_instance_id: machine,
            from_ctm_session_id: String((ask && ask.toCtmSessionId) || replier || ''),
            expires_at_ms: Number((ask && ask.expiresAtMs) || 0),
          },
        });
      } else {
        await enqueue({
          programId: ASK_PROGRAM_ID,
          target: replier,
          kind: 'session.reply',
          payload: {
            ask_id: askId,
            // The ASKER is this line's sender: it is the session that is gone, and why it went is in the
            // reason — the same machine-readable `reason` the asker's own notice carries.
            from: String(target),
            from_title: titleFor(target),
            state: String(payload.state || 'answered'),
            answer: null,
            reason: `asker_gone:${reason}`,
          },
        });
      }
    } catch (error) {
      // REPORT: the reply row is already terminal; a notice that could not be queued is logged, never
      // retried into a failed tick (there is nothing left that could carry it).
      console.error('[program-events] asker-gone notice failed:', (error && error.message) || error);
    }
    return 1;
  }

  /**
   * For every `session.ask` row in `events`, settle it `unanswered` and tell its asker once; for every
   * `session.reply` row, settle it `target_gone` and tell its replier once (the asker is the
   * session that is gone, so the OTHER end is the one owed the line). Rows of any other kind are
   * ignored. Returns the number of sessions told.
   */
  async function noteAskUnreachable(events, reason, target) {
    const list = Array.isArray(events) ? events : [];
    let told = 0;
    for (const event of list) {
      if (!event) continue;
      if (event.kind === 'session.ask') told += await failAskRow(event, target, reason);
      else if (event.kind === 'session.reply') told += await failReplyRow(event, target, reason);
    }
    return told;
  }

  return { noteAskUnreachable };
}

module.exports = { createAskUndeliverable, ASK_PROGRAM_ID };
