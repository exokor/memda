'use strict';

// The drain's
// cross-machine delivery helpers, lifted out of lib/program/events.js#createEventRouter so that
// function stays inside its size budget once the busy-lane delivery and the remote
// path share one drain loop. Behaviour is the closure's, verbatim: every reader the helpers used from
// the router's scope arrives through `ctx`, read at CALL time, so the router stays the one owner of
// the store, the clock and the submit path.
//
// ctx: { store, nowMs, backoffMsFor, handle, getProgram, getMember, machineOf, selfInstanceId,
//        sendToMachine, submit, settlePending, settleTerminal, commitRulingsSeen, markAsksDelivered,
//        noteLaneApproval }   (machineOf / selfInstanceId / sendToMachine / submit / noteLaneApproval
//        may be null — the same optional readers createEventRouter accepts)

function createRemoteDelivery(ctx) {
  /**
   * Release a claimed row WITHOUT counting an attempt — the one disposition the
   * drain needs for a row it must not deliver itself (`program.join`, which the reconciler owns).
   * The retry clock still moves, so the row is not re-claimed on every 2 s tick; `attempt_count` is
   * the home's delivery history and this drain made no delivery attempt.
   */
  async function deferEvents(events) {
    const at = ctx.nowMs();
    for (const event of events) {
      await ctx.store('programEventReleaseLease', { id: event.id, nextRetryAtMs: at + ctx.backoffMsFor(event.attemptCount), nowMs: at });
    }
  }

  /**
   * The machine a target session lives on, or '' for this one. Injected
   * (lib/program/events-wiring.js#laneMachineOf reads `program_lanes.machine_id`); no reader, no
   * remote path — "unreachable is unknown" is a PEER fact this router never invents locally.
   */
  function machineFor(target) {
    if (!ctx.machineOf) return '';
    try {
      return String(ctx.machineOf(target) || '');
    } catch {
      return ''; // expected: an unreadable lane/catalog leaves the target LOCAL — today's path
    }
  }

  /** The caller a peer op speaks for: the program's EM session (the home is the EM's machine). */
  function callerFor(target) {
    for (const event of target) {
      const program = event.programId ? ctx.getProgram(ctx.handle(), event.programId) : null;
      if (program && program.emCtmSessionId) return String(program.emCtmSessionId);
    }
    return '';
  }

  function selfId() {
    if (!ctx.selfInstanceId) return '';
    try {
      return String(ctx.selfInstanceId() || '');
    } catch {
      return ''; // expected: no identity yet -> '' (the id is still stable within this process)
    }
  }

  function textOf(event) {
    return event && event.payload && event.payload.text !== undefined ? String(event.payload.text) : '';
  }

  /**
   * `program.release` (home → member): the member releases its OWN claim, so this is a distinct
   * op and never rides the coalesced prompt. A transport failure leaves the row pending with the
   * existing backoff — a machine that is asleep is unknown, never a reason to settle anything.
   */
  async function deliverRelease(event, machineId, target) {
    const answer = await ctx.sendToMachine({
      machineInstanceId: machineId,
      callerSessionId: callerFor([event]),
      op: 'program.release',
      args: {
        delivery_id: `${selfId()}:release:${event.id}`,
        program_id: event.programId == null ? '' : String(event.programId),
        target,
        text: textOf(event),
      },
    });
    return Boolean(answer && answer.ok === true && answer.result && answer.result.released === true);
  }

  /**
   * ONE `program.notice` op to the machine that holds the session the
   * owner continued elsewhere. The destination is fixed by the ROW (`payload.machineInstanceId`), not by
   * `machineFor(target)` — the target is deliberately not a member, so it has no lane and no claim on
   * either side; and the delivery id is `<sender>:<kind>:<source row id>`, derived from the row
   * the drain holds, so a resend after a lease expiry is the SAME delivery and the receiver's inbox
   * answers it from its stored result.
   * @returns {Promise<boolean>} true once the member queued it for the session
   */
  async function deliverNotice(event, machineId, target) {
    if (!ctx.sendToMachine) return false;
    const answer = await ctx.sendToMachine({
      machineInstanceId: machineId,
      callerSessionId: callerFor([event]),
      op: 'program.notice',
      args: {
        delivery_id: `${selfId()}:notice:${event.id}`,
        program_id: event.programId == null ? '' : String(event.programId),
        target,
        text: textOf(event),
      },
    });
    return Boolean(answer && answer.ok === true && answer.result && answer.result.queued === true);
  }

  /**
   * ONE box-asks-box `ask.settle` op carrying the target's verdict on an ask whose
   * asker is on another machine. The destination is fixed by the ROW (`payload.machine_instance_id`),
   * never by `machineFor(target)` — the asker's session is deliberately not a member here and has no
   * lane, so the local verdict would call a session this machine never had "gone". A transport failure
   * leaves the row pending with the existing backoff; the caller drops it past `expires_at_ms`
   * with a REPORT (lib/program/events.js).
   *
   * The answer is a RESULT, not a bare boolean,
   * because the caller has to tell three cases apart that a boolean collapses into "not delivered":
   *
   *   sent          the origin took the verdict (`result.settled === true`).
   *   refused       the transport or the origin named a code — the caller classifies it
   *                 (lib/program/events.js#ASK_SETTLE_TERMINAL_CODES): a no-route / request verdict is
   *                 terminal at once, an unknown one (`op_failed`, a rejection) is retried.
   *   unknown       no code at all (an `ok:true` answer with no result): retry, never a verdict.
   *
   * `code` is read exactly as the create path reads it (lib/program/session-asks.js#remoteRefusalCode):
   * the origin's own RESULT code inside an `ok:true` answer, else the transport's refusal code. The
   * CLASSIFICATION stays the drain's — this module keeps no second copy of that rule.
   * @returns {Promise<{sent:boolean, code:string}>} `sent` true once the origin accepted the verdict,
   *   `code` the refusal code ('' when there was none)
   */
  async function deliverAskSettle(event, machineId) {
    // No peer transport wired at all is the same "this machine has no route" the transport itself types
    // as `bridge_not_wired` (lib/program/peer-transport.js:132): nothing was sent, so nothing is unknown.
    if (!ctx.sendToMachine) return { sent: false, code: 'bridge_not_wired' };
    const payload = (event && event.payload) || {};
    // The REPLY direction staples origin-signed references for every id the answer
    // cites — built HERE, at EACH send attempt (never in the outbox producer), because the record's
    // `attested_at` is the moment of the attempt and a retry must restamp rather than replay a stale
    // one (a record older than 10 min is refused by the far side). A reader that is absent or fails
    // costs the footnotes, never the verdict.
    const refAttestations = await askSettleAttestations(ctx, payload);
    const answer = await ctx.sendToMachine({
      machineInstanceId: machineId,
      callerSessionId: String(payload.from_ctm_session_id || ''),
      op: 'ask.settle',
      args: {
        ask_id: String(payload.ask_id || ''),
        state: String(payload.state || 'answered'),
        answer: payload.answer === undefined || payload.answer === null ? null : String(payload.answer),
        from_title: String(payload.from_title || ''),
        // The machine-readable WHY of a terminal verdict — the `no_reply` /
        // `target_unreachable:<why>` word the producers write (lib/program/ask-undeliverable.js,
        // lib/program/session-asks.js#enqueueAskSettleOutbox). It used to be dropped HERE, so the
        // origin's askSettleHandler saw no reason and the local reply it enqueued carried none.
        reason: String(payload.reason || ''),
        // The replier's identity line travels home with the verdict (the handler forwards it).
        from_line: String(payload.from_line || ''),
        // Omitted entirely when there is nothing to staple (keeps the envelope byte-identical).
        ...(refAttestations.length ? { ref_attestations: refAttestations } : {}),
      },
    });
    if (answer && answer.ok === true && answer.result && answer.result.settled === true) {
      return { sent: true, code: '' };
    }
    const code = answer && answer.ok === true
      ? String((answer.result && answer.result.code) || '')
      : String((answer && answer.code) || '');
    return { sent: false, code };
  }

  /**
   * The `ref_attestations` array for ONE `ask.settle` attempt — the `object.attest`
   * mirror of lib/program/session-asks.js#attestationDeps on the REPLY leg. `ctx.collectAttestations`
   * arrives the way `ctx.sendToMachine` does (lib/program/events-wiring.js wires it); no reader, no
   * field, and a reader that throws costs the footnotes only.
   * @returns {Promise<Array<object>>}
   */
  async function askSettleAttestations(remoteCtx, payload) {
    if (typeof remoteCtx.collectAttestations !== 'function') return [];
    const text = payload.answer === undefined || payload.answer === null ? '' : String(payload.answer);
    if (!text) return [];
    try {
      const entries = await remoteCtx.collectAttestations(text, {
        askId: String(payload.ask_id || ''),
        purpose: 'reply',
        callerSessionId: String(payload.from_ctm_session_id || ''),
      });
      return Array.isArray(entries) ? entries : [];
    } catch (error) {
      // REPORT: a ref attestation is an addition to a verdict — a fault here never costs the settle itself.
      console.error('[program-events] ref attestation collect failed:', (error && error.message) || error);
      return [];
    }
  }

  /**
   * ONE submit for a group of rows, mapped onto the drain's own summary. `ok` is delivered,
   * `{terminal:'target_gone'}` is terminal (only the MACHINE that owns the session may say
   * that), and anything else re-queues with the existing backoff. `noTyping`
   * rides the submit so the local transport
   * forbids typing over the owner's draft — a `{ok:false, code:'user_driving'}` answer re-queues the
   * rows `pending` with that code, exactly like any other refusal below.
   * @returns {Promise<'delivered'|'pending'|'gone'>}
   */
  async function deliverText(events, { target, text, clientMessageId, programId, delta = null, noTyping = false }) {
    let result;
    try {
      result = await ctx.submit({ sessionId: target, text, clientMessageId, programId, noTyping });
    } catch (error) {
      await ctx.settlePending(events, `submit_error:${(error && error.message) || 'unknown'}`);
      return 'pending';
    }
    if (result && result.ok === true) {
      await ctx.commitRulingsSeen(target, delta);
      await ctx.settleTerminal(events, 'delivered');
      await ctx.markAsksDelivered(events);
      return 'delivered';
    }
    if (result && result.terminal === 'target_gone') {
      // The peer's verdict travels with the
      // rows — the word for "the machine that owns this session says it is not there".
      await ctx.settleTerminal(events, 'target_gone', 'member_says_gone');
      return 'gone';
    }
    const code = String((result && (result.error || result.code || result.reason)) || 'submit_failed');
    if (code === 'session_waiting_for_approval' && ctx.noteLaneApproval) {
      const member = ctx.getMember(ctx.handle(), target);
      if (member && member.ticketId) {
        try {
          ctx.noteLaneApproval(member.ticketId);
        } catch {
          /* expected: the approval note is a board hint, never a reason to lose the delivery —
             the row still re-queues on the line below */
        }
      }
    }
    await ctx.settlePending(events, code);
    return 'pending';
  }

  return { deferEvents, machineFor, callerFor, selfId, textOf, deliverRelease, deliverNotice, deliverAskSettle, deliverText };
}

module.exports = { createRemoteDelivery };
