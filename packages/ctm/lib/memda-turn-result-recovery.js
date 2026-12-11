'use strict';

const NO_FINAL_RESPONSE_MESSAGE = 'Memda turn ended without a final response';
const DEGRADED_RESULT_NOTE = 'Result payload was dropped in transit; reply reconstructed from stream.';
const DEFAULT_REFETCH_TIMEOUT_MS = 3000;
// Recovery is a last-resort in-memory transcript, not a second transcript store.
const MAX_RECOVERY_TEXT_BYTES = 1024 * 1024;
const SUCCESSFUL_CODING_OUTCOMES = new Set([
  'completed', 'changed', 'completed_with_changes', 'completed_no_changes', 'read_only_answer',
]);

function createMemdaTurnObservation() {
  return {
    frameDropped: false,
    currentText: '',
    finalText: '',
    finished: null,
    codingOutcome: null,
  };
}

function appendRecoveryText(current, text) {
  const remaining = MAX_RECOVERY_TEXT_BYTES - Buffer.byteLength(current);
  if (remaining <= 0) return current;
  const incoming = Buffer.from(text);
  if (incoming.length <= remaining) return current + text;
  return current + incoming.subarray(0, remaining).toString('utf8').replace(/\uFFFD$/, '');
}

function observeMemdaTurnEvent(current, event) {
  const state = current && typeof current === 'object'
    ? current
    : createMemdaTurnObservation();
  if (!event || typeof event !== 'object') return state;

  if (event.type === 'frame_dropped') {
    return { ...state, frameDropped: true };
  }
  if (event.type === 'text_delta') {
    const text = event.data?.text ?? event.text;
    return typeof text === 'string' && text
      ? { ...state, currentText: appendRecoveryText(state.currentText, text) }
      : state;
  }
  if (event.type === 'coding_outcome') {
    const hasAnswer = event.hasAnswer === true
      ? true
      : (event.hasAnswer === false ? false : null);
    const finalAnswerAuthor = event.finalAnswerAuthor === 'model' || event.finalAnswerAuthor === 'harness'
      ? event.finalAnswerAuthor
      : null;
    const codingOutcome = {
      status: String(event.status || ''),
      success: event.success === true,
      reason: String(event.reason || ''),
      changedFiles: Array.isArray(event.changedFiles) ? event.changedFiles : [],
      verified: event.verified === true,
    };
    if (hasAnswer !== null) codingOutcome.hasAnswer = hasAnswer;
    if (finalAnswerAuthor !== null) codingOutcome.finalAnswerAuthor = finalAnswerAuthor;
    if (Object.hasOwn(event, 'failureDetail')) codingOutcome.failureDetail = String(event.failureDetail || '');
    if (event.providerError && typeof event.providerError === 'object') codingOutcome.providerError = event.providerError;
    if (Object.hasOwn(event, 'runOutcome')) codingOutcome.runOutcome = String(event.runOutcome || '');
    return { ...state, codingOutcome };
  }
  if (event.type !== 'lane_event') return state;

  const lane = event.data && typeof event.data === 'object' ? event.data : event;
  if (lane.name !== 'session.finished' || lane.status !== 'finished') return state;
  const data = lane.data && typeof lane.data === 'object' ? lane.data : lane;
  return {
    ...state,
    currentText: '',
    finalText: state.currentText,
    finished: {
      messageId: data.messageId || data.message_id || lane.messageId || lane.message_id || '',
      stopReason: data.stopReason || data.stop_reason || lane.stopReason || lane.stop_reason || '',
      usage: data.usage || lane.usage || {},
    },
  };
}

function isSuccessfulCodingOutcome(outcome) {
  return outcome?.success === true && SUCCESSFUL_CODING_OUTCOMES.has(String(outcome.status || ''));
}

async function requestRefetchedResult({
  requestJson, requestPath, signal, timeoutMs, setTimeoutFn, clearTimeoutFn,
}) {
  if (typeof requestJson !== 'function') return null;
  const controller = new AbortController();
  let rejectCallerAbort = null;
  const callerAbort = new Promise((_, reject) => { rejectCallerAbort = reject; });
  const abort = () => {
    controller.abort();
    const error = new Error('Cancelled');
    error.name = 'AbortError';
    rejectCallerAbort(error);
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener?.('abort', abort, { once: true });
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeoutFn(() => {
      controller.abort();
      const error = new Error(`Memda turn result refetch timed out after ${timeoutMs}ms`);
      error.code = 'MEMDA_TURN_RESULT_REFETCH_TIMEOUT';
      reject(error);
    }, timeoutMs);
    timer?.unref?.();
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => requestJson(requestPath, { signal: controller.signal })),
      timeout,
      callerAbort,
    ]);
  } finally {
    if (timer) clearTimeoutFn(timer);
    signal?.removeEventListener?.('abort', abort);
  }
}

function clearMemdaTurnObservation(session) {
  if (!session || typeof session !== 'object') return;
  session._memdaTurnObservation = null;
}

function beginMemdaTurnObservation(session) {
  if (!session || typeof session !== 'object') return createMemdaTurnObservation();
  session._memdaTurnObservation = createMemdaTurnObservation();
  return session._memdaTurnObservation;
}

function observeMemdaSessionTurnEvent(session, event) {
  if (!session || typeof session !== 'object') return createMemdaTurnObservation();
  session._memdaTurnObservation = observeMemdaTurnEvent(session._memdaTurnObservation, event);
  return session._memdaTurnObservation;
}

async function resolveMemdaTurnResult({
  result = null,
  observation = null,
  codingRunId = '',
  ledgerSessionId = '',
  ledgerTurnId = '',
  requestJson,
  completionMetadata = {},
  signal = null,
  refetchTimeoutMs = DEFAULT_REFETCH_TIMEOUT_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  if (result) return result;
  const state = observation && typeof observation === 'object'
    ? observation
    : createMemdaTurnObservation();

  if (state.finished) {
    try {
      const response = await requestRefetchedResult({
        requestJson,
        requestPath: `/api/memda/coding/turn-result/${encodeURIComponent(String(codingRunId || ''))}`,
        signal,
        timeoutMs: Math.max(1, Number(refetchTimeoutMs) || DEFAULT_REFETCH_TIMEOUT_MS),
        setTimeoutFn,
        clearTimeoutFn,
      });
      if (response?.status === 200 && response.json?.data && typeof response.json.data === 'object') {
        return response.json.data;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      // Finished lane evidence is authoritative. Refetch failure degrades the
      // payload, not the completed turn.
    }
    if (ledgerSessionId && ledgerTurnId) {
      try {
        const requestPath = `/api/memda/coding/turns/${encodeURIComponent(String(ledgerTurnId))}`
          + `?session_id=${encodeURIComponent(String(ledgerSessionId))}`;
        const response = await requestRefetchedResult({
          requestJson,
          requestPath,
          signal,
          timeoutMs: Math.max(1, Number(refetchTimeoutMs) || DEFAULT_REFETCH_TIMEOUT_MS),
          setTimeoutFn,
          clearTimeoutFn,
        });
        const snapshot = response?.status === 200 && response.json?.data && typeof response.json.data === 'object'
          ? response.json.data
          : null;
        const terminal = snapshot?.terminal && typeof snapshot.terminal === 'object' ? snapshot.terminal : null;
        if (snapshot && terminal) {
          const answer = terminal.answerMessageId ? snapshot.messages?.[terminal.answerMessageId] : null;
          const answerText = answer?.role === 'assistant' && answer?.author === 'model'
            ? String(answer.text || '')
            : '';
          const completed = terminal.status === 'completed' && answerText.trim().length > 0;
          const failedHasAnswer = !completed && terminal.hasAnswer === true && answerText.trim().length > 0;
          const changedFiles = Array.isArray(terminal.changedFiles) ? terminal.changedFiles : [];
          const completedStatus = terminal.outcome === 'partial_answer'
            ? 'partial_answer'
            : (changedFiles.length ? 'completed_with_changes' : 'read_only_answer');
          const completedReason = completedStatus === 'partial_answer'
            ? 'coverage_gap'
            : (changedFiles.length
              ? (terminal.verified === true ? 'changed_and_verified' : 'changed_unverified')
              : 'answer_delivered');
          const completion = completed
            ? {
              status: completedStatus,
              success: true,
              reason: completedReason,
              changedFiles,
              verified: terminal.verified === true,
              hasAnswer: true,
              finalAnswerAuthor: 'model',
            }
            : {
              status: 'failed',
              success: false,
              reason: String(terminal.reason || 'agent_finished_without_answer'),
              changedFiles,
              verified: false,
              hasAnswer: failedHasAnswer,
              finalAnswerAuthor: failedHasAnswer ? 'model' : (answer?.author || null),
              failureDetail: String(terminal.failureDetail || ''),
            };
          return {
            ...completionMetadata,
            codingRunId: completionMetadata.codingRunId || codingRunId,
            sessionId: snapshot.sessionId || ledgerSessionId,
            reply: answerText,
            output: answerText,
            messageId: completed || failedHasAnswer ? terminal.answerMessageId : undefined,
            completion,
            outcome: completion,
            runOutcome: String(terminal.outcome || ''),
            changedFiles,
            terminalPath: 'ledger_snapshot',
            terminalNote: 'Recovered from the canonical turn ledger.',
          };
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        // HANDLE: surface one stable transport error below. A ledger-aware
        // caller must never recreate terminal truth from the smaller event.
      }
      const error = new Error('The canonical turn ledger is unavailable; the result cannot be reconstructed safely.');
      error.code = 'MEMDA_TURN_LEDGER_UNAVAILABLE';
      throw error;
    }
    if (state.codingOutcome) {
      const finalText = String(state.finalText || '');
      const explicitlyMissingAnswer = state.codingOutcome.hasAnswer === false;
      const recoveredAnswerMissing = !finalText.trim();
      const reducedOutcomeWasSuccessful = isSuccessfulCodingOutcome(state.codingOutcome);
      const completion = reducedOutcomeWasSuccessful && (explicitlyMissingAnswer || recoveredAnswerMissing)
        ? {
          ...state.codingOutcome,
          status: 'failed',
          success: false,
          reason: 'agent_finished_without_answer',
          hasAnswer: false,
          finalAnswerAuthor: state.codingOutcome.finalAnswerAuthor || null,
        }
        : reducedOutcomeWasSuccessful ? {
          ...state.codingOutcome,
          hasAnswer: true,
          finalAnswerAuthor: state.codingOutcome.finalAnswerAuthor || 'model',
        } : state.codingOutcome;
      return {
        ...completionMetadata,
        codingRunId: completionMetadata.codingRunId || codingRunId,
        reply: finalText,
        output: finalText,
        messageId: state.finished.messageId || undefined,
        stopReason: state.finished.stopReason || undefined,
        tokens: state.finished.usage || {},
        completion,
        terminalPath: isSuccessfulCodingOutcome(completion)
          ? 'completed_degraded'
          : 'result_payload_degraded',
        terminalNote: DEGRADED_RESULT_NOTE,
      };
    }
  }

  const error = new Error(NO_FINAL_RESPONSE_MESSAGE);
  if (state.frameDropped) error.code = 'MEMDA_SSE_FRAME_TOO_LARGE';
  throw error;
}

module.exports = {
  NO_FINAL_RESPONSE_MESSAGE,
  DEGRADED_RESULT_NOTE,
  DEFAULT_REFETCH_TIMEOUT_MS,
  MAX_RECOVERY_TEXT_BYTES,
  createMemdaTurnObservation,
  observeMemdaTurnEvent,
  beginMemdaTurnObservation,
  observeMemdaSessionTurnEvent,
  clearMemdaTurnObservation,
  resolveMemdaTurnResult,
};
