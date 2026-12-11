'use strict';

const { createTurnLedgerRecorder } = require('./recorder');

function resolveOwnerClient(explicit) {
  if (explicit?.appendTurnLedgerEvent) return explicit;
  try {
    return require('../../lib/brain-owner-worker-client').getSharedBrainOwnerClient() || null;
  } catch {
    return null;
  }
}

function createControllerTurnRecorder({
  request = {},
  codingRunId,
  prompt,
  attachments = [],
  objectiveContract = null,
  mode = 'agentic',
  brainOwnerClient = null,
  onEvent = null,
} = {}) {
  const owner = resolveOwnerClient(request.brainOwnerClient || brainOwnerClient);
  if (!owner?.appendTurnLedgerEvent) return null;
  const sessionId = String(request.ctmSessionId || request.ctm_session_id
    || request.chatSessionId || request.chat_session_id || request.session_id || codingRunId);
  const turnId = String(request.currentMessageId || request.current_message_id || codingRunId);
  // Delivery bookkeeping is best-effort and never awaited. The persisted event is the
  // truth; a lost mark leaves the outbox row undelivered, which is its documented meaning.
  let bookkeepingWarned = false;
  const warnBookkeeping = (error) => {
    if (bookkeepingWarned) return;
    bookkeepingWarned = true;
    console.warn(`[turn-ledger] delivery mark failed: ${error?.message || error}`);
  };
  const bookkeeping = (start) => {
    try {
      Promise.resolve(start()).catch(warnBookkeeping);
    } catch (error) {
      warnBookkeeping(error);
    }
  };
  const recorder = createTurnLedgerRecorder({
    appendEvent: async (event) => {
      const persisted = await owner.appendTurnLedgerEvent(event);
      const canonicalEvent = persisted?.event || event;
      if (typeof onEvent !== 'function') return persisted;
      try {
        onEvent({ type: 'turn_event', event: canonicalEvent, snapshot: persisted?.snapshot || null });
        bookkeeping(() => owner.markTurnLedgerOutboxDelivered?.(canonicalEvent.eventId, 'transport', { bestEffort: true }));
      } catch (error) {
        bookkeeping(() => owner.recordTurnLedgerOutboxFailure?.(canonicalEvent.eventId, 'transport', error, { bestEffort: true }));
      }
      return persisted;
    },
    sessionId,
    turnId,
    mode,
  });
  const ready = recorder.start({
    messageId: turnId,
    prompt,
    attachments,
    objectiveContract,
  });
  return ready.then(() => recorder);
}

async function runDurableGoalWithLedger({
  request = {}, codingRunId, prompt, brainOwnerClient = null, onEvent = null, run,
} = {}) {
  if (typeof run !== 'function') throw new TypeError('durable goal ledger wrapper requires run');
  const recorder = await createControllerTurnRecorder({
    request, codingRunId, prompt, attachments: request.attachments || [], brainOwnerClient, onEvent,
  });
  const progress = (event) => {
    recorder?.observeProgress(event).catch(() => { /* expected: recorder.finalize awaits the same rejected chain */ });
    if (typeof onEvent === 'function') onEvent(event);
  };
  try {
    const response = await run(progress);
    const text = String(response?.output || response?.reply || '').trim();
    const hasAnswer = response?.hasAnswer === true && text.length > 0;
    const outcome = {
      status: hasAnswer ? 'read_only_answer' : 'failed',
      success: hasAnswer,
      reason: hasAnswer ? (response?.success === true ? 'goal_completed' : 'goal_continues') : 'agent_finished_without_answer',
      hasAnswer,
      finalAnswerAuthor: hasAnswer ? 'model' : null,
      verified: response?.success === true,
      changedFiles: [],
    };
    await recorder?.finalize({
      response: { ...response, output: text, runOutcome: hasAnswer ? 'attempt_finished' : 'incomplete', changedFiles: [] },
      outcome,
    });
    return response;
  } catch (error) {
    const interrupted = error?.code === 'MEMDA_CANCELLED' || error?.name === 'AbortError';
    try {
      if (interrupted) await recorder?.finalizeInterrupted({ reason: 'user_stop', message: error?.message || 'Cancelled' });
      else await recorder?.finalizeFailed({ reason: error?.code || 'agent_runtime_failed', message: error?.message || String(error) });
    } catch (ledgerError) {
      // Same shape as coding-run-controller.js: the original turn error stays primary.
      if (error && typeof error === 'object') error.turnLedgerError = ledgerError?.message || String(ledgerError);
    }
    throw error;
  }
}

module.exports = { createControllerTurnRecorder, resolveOwnerClient, runDurableGoalWithLedger };
