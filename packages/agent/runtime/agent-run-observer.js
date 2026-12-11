'use strict';

const { AgentRun } = require('./agent-run');
const { resolveAgentRunContext } = require('./agent-run-context');
const { agentRunMode } = require('./agent-run-authority');
const { createFinalizationResult, isAuthenticFinalizationResult } = require('./finalization-result');

const TOOL_START_TYPES = new Set(['tool_call', 'tool_started']);
const TOOL_FINISH_TYPES = new Set(['tool_result', 'tool_done', 'tool_finished', 'tool_failed', 'tool_blocked']);

function createAgentRunObserver({
  runId,
  turnId,
  promptEnvelopeId = '',
  context,
  AgentRunClass = AgentRun,
} = {}) {
  const run = new AgentRunClass({ runId, mode: agentRunMode(), context, services: {} });
  run.start();
  let turn = run.beginTurn({ turnId, promptEnvelopeId });
  let finalization = null;

  function advance(phase, patch = {}) {
    if (!turn || turn.phase === phase) return turn;
    turn = run.advanceTurn(phase, patch);
    return turn;
  }

  function ensureModelCalling() {
    if (turn?.phase === 'created' || turn?.phase === 'tool-dispatch') advance('model-calling');
  }

  function observeProgress(event = {}) {
    if (finalization) return;
    const type = String(event.type || '');
    if (type === 'coding_run_started') {
      ensureModelCalling();
      return;
    }
    if (TOOL_START_TYPES.has(type)) {
      ensureModelCalling();
      if (turn?.phase === 'model-calling') advance('tool-dispatch');
      return;
    }
    if (TOOL_FINISH_TYPES.has(type) && turn?.phase === 'tool-dispatch') {
      advance('model-calling');
    }
  }

  async function finalize({ outcome = {}, response = {} } = {}) {
    if (finalization) return finalization;
    ensureModelCalling();
    if (!isAuthenticFinalizationResult(response.finalizationResult)) {
      const error = new Error('typed-only AgentRun requires an authentic FinalizationResult v2');
      error.code = 'AGENT_RUN_FINALIZATION_MISSING';
      throw error;
    }
    finalization = run.finalize(response.finalizationResult);
    turn = null;
    return finalization;
  }

  function fail(error) {
    return finalize({
      response: { finalizationResult: createFinalizationResult({
        runId, verdict: 'failed', summary: error?.message || String(error), error,
      }) },
    });
  }

  function interrupt(reason = 'user_stop') {
    return finalize({
      response: { finalizationResult: createFinalizationResult({ runId, verdict: 'canceled', summary: reason }) },
    });
  }

  function snapshot() {
    return Object.freeze({
      ...run.snapshot(),
      serviceKeys: Object.freeze(Object.keys(run.services)),
      turn,
    });
  }

  return Object.freeze({ fail, finalize, interrupt, observeProgress, snapshot });
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function createCodingAgentRunObservation({
  factory = createAgentRunObserver,
  request = {},
  codingRunId,
  cwd,
  brainOwnerClient = null,
  onError = null,
} = {}) {
  let observer = null;
  let error = null;
  const recordError = (caught, phase) => {
    error = caught;
    if (typeof onError === 'function') onError(caught, phase);
  };
  try {
    observer = factory({
      runId: codingRunId,
      turnId: clean(request.currentMessageId || request.current_message_id) || codingRunId,
      promptEnvelopeId: clean(request.currentMessageId || request.current_message_id),
      context: resolveAgentRunContext({
        channel: request.channel || 'ctm-session',
        source: request.source || 'ctm',
        agentMode: request.agentMode || request.agent_mode || 'coding',
        agentKind: request.agentKind || request.agent_kind || 'memda-coding',
        taskType: request.taskType || request.task_type || 'coding',
        session_id: request.session_id || request.chatSessionId || codingRunId,
        ctmSessionId: request.ctmSessionId || request.ctm_session_id || '',
        agentSessionId: request.agentSessionId || request.agent_session_id || codingRunId,
        chatSessionId: request.chatSessionId || request.chat_session_id || request.session_id || '',
        cwd,
      }),
    });
  } catch (caught) {
    recordError(caught, 'create');
  }

  function invoke(method, value) {
    if (!observer || error) return null;
    try {
      const result = observer[method]?.(value) || null;
      if (result && typeof result.then === 'function') {
        return result.catch((caught) => {
          recordError(caught, method);
          return null;
        });
      }
      return result;
    } catch (caught) {
      recordError(caught, method);
      return null;
    }
  }

  return Object.freeze({
    fail: (value) => invoke('fail', value),
    finalize: (value) => error ? Promise.reject(error) : invoke('finalize', value),
    interrupt: (value) => invoke('interrupt', value),
    observeProgress: (value) => invoke('observeProgress', value),
    error: () => error,
  });
}

module.exports = {
  createAgentRunObserver,
  createCodingAgentRunObservation,
};
