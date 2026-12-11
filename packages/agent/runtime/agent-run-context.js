'use strict';

const path = require('node:path');

const AGENT_MODES = Object.freeze(['assistant', 'coding', 'review']);
const CODING_AGENT_KINDS = new Set(['memda-coding', 'coding-agent']);
const ASSISTANT_AGENT_KINDS = new Set(['memda-chat', 'memda-assistant', 'assistant']);

const _loggedWarningKeys = new Set();
const AGENT_RUN_CONTEXT_KEYS = Object.freeze([
  'version', 'channel', 'source', 'agentMode', 'agentKind', 'taskType', 'isCoding',
  'ctmSessionId', 'agentSessionId', 'chatSessionId', 'sessionId', 'cwd', 'jsonlPath',
  'legacyCodingMode', 'explicit', 'warnings',
]);

function resolveAgentRunContext(input = {}) {
  const opts = input.opts && typeof input.opts === 'object' ? input.opts : input;
  const nestedContext = opts.context && typeof opts.context === 'object' ? opts.context : {};
  const channel = clean(opts.channel || input.channel || 'ctm');
  const explicitAgentModeRaw = clean(opts.agentMode || opts.agent_mode || input.agentMode || input.agent_mode);
  const explicitAgentKindRaw = clean(opts.agentKind || opts.agent_kind || input.agentKind || input.agent_kind);
  const taskTypeRaw = clean(opts.taskType || opts.task_type || input.taskType || input.task_type);

  const explicitAgentMode = explicitAgentModeRaw ? normalizeAgentMode(explicitAgentModeRaw) : '';
  const explicitAgentKind = normalizeAgentKind(explicitAgentKindRaw);
  const explicitCodingSignal = opts.memdaCoding === true
    || opts.memda_coding === true
    || explicitAgentMode === 'coding'
    || CODING_AGENT_KINDS.has(explicitAgentKind)
    || isCodingTaskType(taskTypeRaw);
  const explicitAssistantSignal = explicitAgentMode === 'assistant'
    || ASSISTANT_AGENT_KINDS.has(explicitAgentKind);
  const explicitReviewSignal = explicitAgentMode === 'review'
    || isReviewTaskType(taskTypeRaw)
    || opts.codeReviewMode === 'deep'
    || opts.codeReviewMode === 'fast';
  const legacyCodingMode = channel === 'ctm-session'
    && !explicitAgentMode
    && !explicitAgentKind
    && !taskTypeRaw
    && opts.memdaCoding !== false
    && opts.legacyCtmCodingMode !== false;

  let agentMode = 'assistant';
  if (explicitAgentMode) agentMode = explicitAgentMode;
  else if (explicitCodingSignal || legacyCodingMode) agentMode = 'coding';
  else if (explicitReviewSignal) agentMode = 'review';
  else if (explicitAssistantSignal) agentMode = 'assistant';

  const agentKind = explicitAgentKind || defaultAgentKind(agentMode);
  const taskType = taskTypeRaw || defaultTaskType(agentMode);
  const sessionId = clean(opts.session_id || opts.sessionId || input.session_id || input.sessionId);
  const chatSessionId = clean(opts.chatSessionId || opts.chat_session_id || nestedContext.chatSessionId || nestedContext.chat_session_id || sessionId);
  const ctmSessionId = clean(opts.ctmSessionId || opts.ctm_session_id || nestedContext.ctmSessionId || nestedContext.ctm_session_id);
  const agentSessionId = clean(opts.agentSessionId || opts.agent_session_id || nestedContext.agentSessionId || nestedContext.agent_session_id || chatSessionId || sessionId);
  const source = clean(opts.source || nestedContext.source || sourceFromChannel(channel));
  const cwd = clean(opts.cwd || nestedContext.cwd || nestedContext.projectPath);
  const jsonlPath = clean(opts.jsonlPath || opts.jsonl_path || nestedContext.jsonlPath || nestedContext.jsonl_path);
  const warnings = buildWarnings({
    channel,
    legacyCodingMode,
    ctmSessionId,
    agentSessionId,
    jsonlPath,
  });

  return snapshotAgentRunContext({
    version: 1,
    channel,
    source,
    agentMode,
    agentKind,
    taskType,
    isCoding: agentMode === 'coding',
    ctmSessionId,
    agentSessionId,
    chatSessionId,
    sessionId: sessionId || chatSessionId || agentSessionId || ctmSessionId || 'default',
    cwd,
    jsonlPath,
    legacyCodingMode,
    explicit: {
      agentMode: Boolean(explicitAgentModeRaw),
      agentKind: Boolean(explicitAgentKindRaw),
      taskType: Boolean(taskTypeRaw),
      memdaCoding: opts.memdaCoding === true || opts.memda_coding === true,
    },
    warnings,
  });
}

function snapshotAgentRunContext(context = {}) {
  for (const key of Object.keys(context)) {
    if (!AGENT_RUN_CONTEXT_KEYS.includes(key)) throw new Error(`undeclared AgentRun context key: ${key}`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(context);
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (typeof descriptor.get === 'function' || typeof descriptor.set === 'function') {
      throw new Error(`AgentRun context accessor aliases are forbidden: ${key}`);
    }
  }
  const snapshot = {
    ...context,
    explicit: Object.freeze({ ...(context.explicit || {}) }),
    warnings: Object.freeze((context.warnings || []).map((warning) => Object.freeze({ ...warning }))),
  };
  return Object.freeze(snapshot);
}

function normalizeAgentMode(value) {
  const raw = clean(value).toLowerCase();
  if (!raw) return '';
  if (raw === 'chat' || raw === 'default' || raw === 'memda-chat') return 'assistant';
  if (raw === 'code' || raw === 'memda-coding' || raw.startsWith('coding')) return 'coding';
  if (raw === 'code-review' || raw === 'review' || raw === 'reviewer') return 'review';
  return AGENT_MODES.includes(raw) ? raw : '';
}

function normalizeAgentKind(value) {
  return clean(value).toLowerCase().replace(/_/g, '-');
}

function isCodingAgentContext(context = {}) {
  return context.agentMode === 'coding' || CODING_AGENT_KINDS.has(normalizeAgentKind(context.agentKind));
}

function isCodingTaskType(value) {
  const raw = clean(value).toLowerCase();
  return raw === 'coding' || raw.startsWith('coding:') || raw === 'code' || raw === 'implementation';
}

function isReviewTaskType(value) {
  const raw = clean(value).toLowerCase();
  return raw === 'review' || raw === 'code-review' || raw === 'coding:review';
}

function defaultAgentKind(agentMode) {
  if (agentMode === 'coding') return 'memda-coding';
  if (agentMode === 'review') return 'memda-review';
  return 'memda-chat';
}

function defaultTaskType(agentMode) {
  if (agentMode === 'coding') return 'coding';
  if (agentMode === 'review') return 'review';
  return 'chat';
}

function sourceFromChannel(channel) {
  if (channel === 'ctm-session') return 'ctm';
  return channel || 'ctm';
}

function buildWarnings({ channel, legacyCodingMode, ctmSessionId, agentSessionId, jsonlPath }) {
  const warnings = [];
  if (legacyCodingMode) {
    warnings.push({
      code: 'legacy-channel-coding-mode',
      message: 'channel=ctm-session inferred coding mode; callers should pass agentMode or agentKind explicitly',
    });
  }
  if (channel === 'ctm-session' && !ctmSessionId) {
    warnings.push({
      code: 'missing-ctm-session-id',
      message: 'CTM channel did not provide context.ctmSessionId',
    });
  }
  if (channel === 'ctm-session' && ctmSessionId && agentSessionId && ctmSessionId === agentSessionId) {
    warnings.push({
      code: 'ctm-agent-session-id-collapsed',
      message: 'CTM session id and agent session id are identical; mappings should be one CTM session to many agent sessions',
    });
  }
  if (jsonlPath && agentSessionId && !path.basename(jsonlPath).includes(agentSessionId)) {
    warnings.push({
      code: 'jsonl-agent-session-id-mismatch',
      message: 'Memda JSONL filename does not include the agent session id',
    });
  }
  return warnings;
}

function emitAgentRunContextWarnings(context = {}, { logger = console, telemetry = null, once = true } = {}) {
  const emitted = [];
  for (const warning of context.warnings || []) {
    const key = `${warning.code}:${context.channel}:${context.agentKind}`;
    if (once && _loggedWarningKeys.has(key)) continue;
    _loggedWarningKeys.add(key);
    emitted.push(warning);
    try {
      logger.warn?.('[memda-runtime]', warning.code, warning.message, {
        channel: context.channel,
        agentMode: context.agentMode,
        agentKind: context.agentKind,
      });
    } catch {}
    try {
      telemetry?.track?.('memda_agent_run_context_warning', {
        code: warning.code,
        channel: context.channel,
        agentMode: context.agentMode,
        agentKind: context.agentKind,
      });
    } catch {}
  }
  return emitted;
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

module.exports = {
  AGENT_MODES,
  AGENT_RUN_CONTEXT_KEYS,
  resolveAgentRunContext,
  emitAgentRunContextWarnings,
  isCodingAgentContext,
  normalizeAgentMode,
  snapshotAgentRunContext,
};
