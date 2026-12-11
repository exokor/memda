'use strict';
const S = require('../state');
const pcomputeRetryable = require('../parts/01-compute-retryable');
const extractRetry = require('../parts/02-extract-retry');
const recordProvider = require('../parts/03-record-provider');





S.PROVIDER_ERROR_CHANNELS = Object.freeze({
  RETRYABLE_INFRA: 'retryable_infra',
  OVERFLOW: 'overflow',
  INVALID_REQUEST: 'invalid_request',
  PROVIDER_DEADLINE: 'provider_deadline',
  FATAL_CONFIG: 'fatal_config',
  ABORTED_USER: 'aborted_user',
});

S.RETRYABLE_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND',
  'ECONNABORTED', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'MEMDA_STREAM_STALL', 'MEMDA_STREAM_IDLE',
  'MEMDA_PROVIDER_STREAM_CLOSED', 'MEMDA_REQUEST_TIMEOUT', 'MEMDA_TURN_TIMEOUT',
]);
S.OVERFLOW_CODES = new Set([
  'MEMDA_CONTEXT_OVERFLOW', 'CONTEXT_LENGTH_EXCEEDED', 'CONTEXT_WINDOW_EXCEEDED',
]);
S.PROVIDER_DEADLINE_CODES = new Set(['MEMDA_REQUEST_DEADLINE']);
// Genuinely transient classes stay retryable regardless of status — see the
// `retryable` computation in classifyProviderError.
S.TRANSIENT_RETRYABLE_TYPES = new Set(['network', 'timeout', 'provider_unavailable', 'rate_limited']);
S.USER_ABORT_CODES = new Set([
  'MEMDA_CANCELLED', 'MEMDA_TURN_ABORTED', 'MEMDA_STEER_INTERRUPT',
  'ABORT_ERR', 'ERR_CANCELED', 'ERR_CANCELLED',
]);

S.PROVIDER_LABELS = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  deepseek: 'DeepSeek',
  moonshot: 'Moonshot / Kimi',
  zai: 'Z.AI', typesafe: 'TypeSafe AI',
  ollama: 'Ollama',
  mlx: 'MLX',
};

// Ordered, exported signature table. `classifyType` consults this FIRST, before
// any prose regex, so a punctuation-tolerant, provider-specific match always
// wins over the generic heuristics below. First match wins.
//
// `match` is evaluated against the full (lowercased) raw message with
// `[\s\S]{0,N}` bounds instead of `[^.\n]*` — a full stop or newline inside
// the provider's sentence must NOT be able to block a match (that gap is what
// let a real "data retention" 400 fall through to the worst-case
// `provider_rejected` bucket; see provider-error-classification.test.js).
S.PROVIDER_ERROR_SIGNATURES = Object.freeze([
  Object.freeze({
    code: 'MODEL_REQUIRES_DATA_RETENTION',
    provider: 'anthropic',
    status: 400,
    errorType: 'invalid_request_error',
    match: /in order to access this model[\s\S]{0,80}data retention/i,
    type: 'model_unavailable',
    permanent: true,
    title: 'Model not enabled for this account',
    // No ${model} here on purpose: userMessage is already prefixed with
    // "Anthropic (claude-fable-5): ", so naming the model again reads as a stutter.
    // The ${model} substitution still exists for signatures that need it.
    body: 'This model requires 30-day data retention, which is not enabled for this '
        + 'workspace. Enable it in Console > Settings > Workspaces > Privacy controls, '
        + 'or pick a different model in Setup.',
    actionLabel: 'Open Anthropic Console',
    actionUrl: 'https://console.anthropic.com/settings/workspaces',
  }),
  Object.freeze({
    code: 'MODEL_ROUTE_ALIAS_SUFFIX',
    provider: 'anthropic',
    status: 404,
    errorType: 'not_found_error',
    match: /model[\s\S]{0,60}@(default|latest)/i,
    type: 'model_unavailable',
    permanent: true,
    title: 'Corrupted model route',
    body: 'A model-registry entry sent an alias-suffixed model id (e.g. "@default") '
        + 'straight to the provider instead of the resolved wire id. The registry row '
        + 'needs repair — re-run the model-registry sweep to canonicalize stored model '
        + 'ids, or edit the affected route in Setup.',
  }),
  // Reached only when the openai.js retry (send tools + effort
  // 'none' once) also failed — an unrecoverable case, never silent.
  Object.freeze({
    code: 'TOOL_TURN_REASONING_UNSUPPORTED',
    provider: 'openai',
    status: 400,
    match: /function tools[^.]*reasoning_effort[^.]*not supported|reasoning_effort[^.]*not supported[^.]*function tools/i, // Same pattern as openai.js TOOL_TURN_REASONING_400_RE
    type: 'invalid_request',
    permanent: true,
    title: 'Model rejects reasoning effort on tool turns',
    body: 'This OpenAI model only accepts function tools at reasoning effort "none" on '
        + 'Chat Completions. Memda retried at "none" and that also failed; see the raw '
        + 'provider error.',
  }),
]);

S.__module.exports = {
  PROVIDER_ERROR_CHANNELS: S.PROVIDER_ERROR_CHANNELS,
  PROVIDER_ERROR_SIGNATURES: S.PROVIDER_ERROR_SIGNATURES,
  matchProviderErrorSignature: extractRetry.matchProviderErrorSignature,
  classifyProviderErrorChannel: pcomputeRetryable.classifyProviderErrorChannel,
  classifyProviderError: extractRetry.classifyProviderError,
  decorateProviderError: extractRetry.decorateProviderError,
  fallbackErrorDetail: recordProvider.fallbackErrorDetail,
  providerLabel: extractRetry.providerLabel,
  isTypedProviderOrTransportFailure: pcomputeRetryable.isTypedProviderOrTransportFailure,
  recordProviderFailureAlert: recordProvider.recordProviderFailureAlert,
  redactSecrets: extractRetry.redactSecrets,
  toApiPayload: extractRetry.toApiPayload,
  unavailableProviderError: extractRetry.unavailableProviderError,
  upstreamProviderFromError: extractRetry.upstreamProviderFromError,
};