'use strict';

// The session-ask settle and its
// asker reply, in ONE transaction.
//
// says the asker's `session.reply` is enqueued only AFTER the guarded settle UPDATE changed a row.
// Split across two ops that is not enough: the reply insert can succeed and the settle then lose a
// concurrent race, leaving a SECOND reply row for an ask that settled once (the loses-side caller still
// enqueued before it learned it had lost). The reverse order loses the reply if the insert then throws.
// writes therefore live in the ONE `db.transaction` below — a losing settle writes no reply row
// and a reply insert that throws (an empty `targetCtmSessionId`, say) rolls the settle back with it.
//
// LIFTED OUT of lib/storage/program-store.js (tools/file-size-lint.js file-size view: that file is at its
// 1500-line cap). `createProgramAskSettleOps` receives the very helpers the settle used to capture — the
// store's required-argument helper, its ask-state guard, its integer coercion, the settle-state list and
// the constant ask program id — and returns `settleAskRow`, which program-store.js's OPS table exposes as
// `sessionAskSettle` exactly as before. No helper is duplicated: every one is passed in.

/**
 * Build the session-ask settle over the program store's closure helpers.
 * @param {object} ctx
 * @param {function} ctx.requireString the required-argument helper
 * @param {function} ctx.assertAskState the ask-state guard
 * @param {function} ctx.toInt integer coercion
 * @param {readonly string[]} ctx.ASK_SETTLE_STATES the states an ask may be settled INTO
 * @param {string} ctx.ASK_PROGRAM_ID the constant program id asks ride under
 */
function createProgramAskSettleOps(ctx) {
  const { requireString, assertAskState, toInt, ASK_SETTLE_STATES, ASK_PROGRAM_ID } = ctx;

  /**
   * The session-ask settle. In ONE transaction:
   * the guarded UPDATE moves a queued/delivered ask to a terminal state, and — only when that changed a
   * row — the ask's still-pending `session.ask` delivery event is cancelled `target_gone` with
   * `ask_settled:<state>`, so a stale question can never outlive the ask and be delivered to a target
   * the asker was already told is unreachable. A losing settle (changes 0) cancels nothing.
   *
   * The OPTIONAL `args.reply` rides the SAME transaction, and only a WINNING settle writes it: when
   * the guarded UPDATE changed a row, the asker's `session.reply` event is INSERTed with exactly the
   * column list and values `programEventEnqueue` uses (including `requireString` on
   * programId/targetCtmSessionId/kind, so a malformed reply THROWS and rolls the whole settle back —
   * the ask stays open and no reply row exists), then `session_asks.reply_event_id` is pointed at it.
   * Without `reply` the writes are byte-identical to the settle without a reply.
   */
  function settleAskRow(db, args = {}) {
    const id = requireString(args.id, 'id');
    const state = assertAskState(requireString(args.state, 'state'), ASK_SETTLE_STATES);
    const reply = args.reply && typeof args.reply === 'object' ? args.reply : null;
    const txn = db.transaction(() => {
      const result = db.prepare(`UPDATE session_asks SET
            state = @state,
            answer = COALESCE(@answer, answer),
            reply_event_id = COALESCE(@replyEventId, reply_event_id),
            settled_at_ms = @settledAtMs
          WHERE id = @id AND state IN ('queued','delivered')`).run({
        id,
        state,
        answer: args.answer === undefined || args.answer === null ? null : String(args.answer),
        replyEventId: args.replyEventId === undefined || args.replyEventId === null ? null : toInt(args.replyEventId, null),
        settledAtMs: toInt(args.settledAtMs, Date.now()),
      });
      const changes = result.changes || 0;
      if (!changes) return { changes: 0, eventsCancelled: 0, replyEventId: null };
      const cancelled = db.prepare(`UPDATE program_events SET state = 'target_gone',
            last_error = 'ask_settled:' || @state, lease_owner = NULL, lease_expires_at_ms = NULL
          WHERE program_id = '${ASK_PROGRAM_ID}' AND kind = 'session.ask' AND state = 'pending'
            AND json_extract(payload_json, '$.ask_id') = @id`).run({ id, state });
      let replyEventId = null;
      if (reply) {
        // The asker's own channel: the SAME row `programEventEnqueue` writes — same columns, same
        // defaults — so the renderer and the drain see no difference, only the transaction is shared.
        const inserted = db.prepare(`INSERT INTO program_events
            (program_id, target_ctm_session_id, kind, payload_json, state, attempt_count, next_retry_at_ms,
             lease_owner, lease_expires_at_ms, last_error, created_at_ms, delivered_at_ms)
            VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, NULL, ?, NULL)`).run(
          requireString(reply.programId, 'programId'),
          requireString(reply.targetCtmSessionId, 'targetCtmSessionId'),
          requireString(reply.kind, 'kind'),
          typeof reply.payloadJson === 'string' ? reply.payloadJson : JSON.stringify(reply.payload || {}),
          toInt(reply.nextRetryAtMs, Date.now()),
          toInt(reply.createdAtMs, Date.now()),
        );
        replyEventId = Number(inserted.lastInsertRowid);
        db.prepare('UPDATE session_asks SET reply_event_id = ? WHERE id = ?').run(replyEventId, id);
      }
      return { changes, eventsCancelled: cancelled.changes || 0, replyEventId };
    });
    return txn();
  }

  return { settleAskRow };
}

module.exports = { createProgramAskSettleOps };
