'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  classifyProviderError,
  classifyProviderErrorChannel,
  decorateProviderError,
} = require('../llm/provider-error');
const {
  outerRetryDelay,
  resolveOuterRetryBudgets,
} = require('../llm/retry');

test('provider error channel uses structured status, code, and boundary-normalized type', () => {
  const cases = [
    [{ status: 500 }, 'retryable_infra'],
    [{ status: 503 }, 'retryable_infra'],
    [{ status: 529 }, 'retryable_infra'],
    [{ status: 429 }, 'retryable_infra'],
    [{ status: 408 }, 'retryable_infra'],
    [{ status: 425 }, 'retryable_infra'],
    [{ code: 'ECONNRESET' }, 'retryable_infra'],
    [{ code: 'MEMDA_STREAM_STALL' }, 'retryable_infra'],
    [{ code: 'MEMDA_STREAM_IDLE' }, 'retryable_infra'],
    [{ code: 'MEMDA_REQUEST_DEADLINE' }, 'provider_deadline'],
    [{ code: 'MEMDA_PROVIDER_STREAM_CLOSED' }, 'retryable_infra'],
    [{ code: 'MEMDA_REQUEST_TIMEOUT' }, 'retryable_infra'],
    [{ code: 'UND_ERR_SOCKET' }, 'retryable_infra'],
    [{ code: 'AI_PROVIDER_ERROR', providerError: { type: 'provider_error', channelCode: 'ECONNRESET' } }, 'retryable_infra'],
    [{ providerError: { type: 'context_window', status: 400 } }, 'overflow'],
    [{ code: 'MEMDA_CONTEXT_OVERFLOW', status: 400 }, 'overflow'],
    [{ status: 400 }, 'invalid_request'],
    [{ status: 422 }, 'invalid_request'],
    [{ providerError: { type: 'tool_pairing', status: 400 } }, 'invalid_request'],
    [{ status: 401 }, 'fatal_config'],
    [{ providerError: { type: 'auth_error', status: 403 } }, 'fatal_config'],
    // 403 / authority refusal is its own fatal_config type.
    [{ providerError: { type: 'auth_forbidden', status: 403 } }, 'fatal_config'],
    // A PROSE-only auth_error is a guess, not a confirmed fault —
    // it must not be fatal_config (the status 401 case above still is).
    [{ providerError: { type: 'auth_error', auth_signal: 'prose' } }, 'retryable_infra'],
    [{ providerError: { type: 'model_unavailable', status: 404 } }, 'fatal_config'],
    [{ providerError: { type: 'route_forbidden', status: 503 } }, 'fatal_config'],
    [{ providerError: { type: 'quota_exceeded', status: 429 } }, 'fatal_config'],
    [{ code: 'MEMDA_CANCELLED' }, 'aborted_user'],
    [{ code: 'MEMDA_TURN_ABORTED' }, 'aborted_user'],
    [Object.assign(new Error('cancelled'), { name: 'AbortError' }), 'aborted_user'],
  ];
  for (const [error, expected] of cases) {
    assert.equal(classifyProviderErrorChannel(error), expected, JSON.stringify(error));
  }
  assert.equal(classifyProviderErrorChannel(
    Object.assign(new Error('aborted'), { name: 'AbortError', status: 503 }),
  ), 'aborted_user', 'user abort beats an incidental HTTP status');
  assert.equal(classifyProviderErrorChannel({
    status: 429, providerError: { type: 'quota_exceeded', status: 429 },
  }), 'fatal_config', 'boundary-normalized fatal type beats retryable status');
  assert.equal(classifyProviderErrorChannel({
    code: 'AI_PROVIDER_ERROR', providerError: { type: 'auth_error', status: 503, channelCode: 'ECONNRESET' },
  }), 'fatal_config', 'boundary-normalized fatal type beats incidental network code');
  assert.equal(classifyProviderErrorChannel({
    status: 400, providerError: { type: 'context_window', status: 400 },
  }), 'overflow', 'overflow beats raw 4xx');
  assert.equal(classifyProviderErrorChannel({
    name: 'AbortError',
    code: 'AI_PROVIDER_ERROR',
    providerError: { type: 'timeout', channelCode: 'MEMDA_REQUEST_TIMEOUT', channelName: 'AbortError' },
  }), 'retryable_infra', 'normalized request timeout beats AbortError transport shape');
  assert.equal(classifyProviderErrorChannel({
    name: 'AbortError',
    code: 'AI_PROVIDER_ERROR',
    providerError: { type: 'timeout', channelName: 'AbortError' },
  }), 'aborted_user', 'generic wrapped AbortError beats a normalized timeout guess');
  assert.equal(classifyProviderErrorChannel({
    name: 'AbortError',
    code: 'AI_PROVIDER_ERROR',
    providerError: { type: 'context_window', channelName: 'AbortError' },
  }), 'overflow', 'authoritative context-window normalization beats AbortError transport shape');
  assert.equal(classifyProviderErrorChannel({
    name: 'AbortError',
    code: 'AI_PROVIDER_ERROR',
    providerError: {
      type: 'context_window',
      channelCode: 'MEMDA_REQUEST_TIMEOUT',
      channelName: 'AbortError',
    },
  }), 'overflow', 'authoritative context-window normalization beats a request watchdog code');
  assert.equal(classifyProviderErrorChannel({
    name: 'AbortError',
    code: 'AI_PROVIDER_ERROR',
    providerError: { type: 'auth_error', channelName: 'AbortError' },
  }), 'fatal_config', 'authoritative auth normalization beats AbortError transport shape');
  assert.equal(classifyProviderErrorChannel({
    name: 'AbortError',
    code: 'AI_PROVIDER_ERROR',
    providerError: {
      type: 'auth_error',
      channelCode: 'MEMDA_REQUEST_TIMEOUT',
      channelName: 'AbortError',
    },
  }), 'fatal_config', 'authoritative auth normalization beats a request watchdog code');
  assert.equal(classifyProviderErrorChannel({
    code: 'AI_PROVIDER_ERROR',
    providerError: { type: 'timeout', channelCode: 'MEMDA_CANCELLED' },
  }), 'aborted_user', 'explicit wrapped user cancellation beats a normalized timeout guess');
});

test('existing provider errors acquire normalized channel identity without losing provider evidence', () => {
  const original = {
    code: 'AI_PROVIDER_ERROR',
    type: 'provider_error',
    rawMessage: 'stream ended',
    userMessage: 'Provider stream ended.',
  };
  const err = Object.assign(new Error('stream ended'), {
    name: 'ProviderStreamError',
    code: 'MEMDA_PROVIDER_STREAM_CLOSED',
    retryAfterMs: 321,
    providerError: original,
  });

  const normalized = classifyProviderError(err);
  assert.equal(normalized.type, 'provider_error');
  assert.equal(normalized.rawMessage, 'stream ended');
  assert.equal(normalized.channelCode, 'MEMDA_PROVIDER_STREAM_CLOSED');
  assert.equal(normalized.channelName, 'ProviderStreamError');
  assert.equal(normalized.retryAfterMs, 321);

  const decorated = decorateProviderError(err);
  assert.equal(decorated.name, 'ProviderStreamError');
  assert.equal(decorated.providerError.channelCode, 'MEMDA_PROVIDER_STREAM_CLOSED');
  assert.equal(classifyProviderErrorChannel(decorated), 'retryable_infra');
});

test('channel classification does not infer deterministic routing from message text', () => {
  assert.equal(
    classifyProviderErrorChannel(new Error('HTTP 529 context length exceeded invalid API key')),
    'retryable_infra',
  );
  assert.equal(
    classifyProviderErrorChannel({ status: 400, message: 'service unavailable, please retry' }),
    'invalid_request',
  );
});

test('outer retry budgets have explicit interactive and headless defaults with env overrides', () => {
  assert.deepEqual(resolveOuterRetryBudgets({ headless: false }, {}), { stepMax: 4, runMax: 8 });
  assert.deepEqual(resolveOuterRetryBudgets({ headless: true }, {}), { stepMax: 1, runMax: 2 });
  assert.deepEqual(resolveOuterRetryBudgets({ headless: true }, {
    MEMDA_STEP_RETRY_MAX: '3', MEMDA_RUN_RETRY_MAX: '6',
  }), { stepMax: 3, runMax: 6 });
});

test('outer retry delay honors server hints and otherwise applies capped jittered exponential backoff', () => {
  assert.equal(outerRetryDelay({ retryAfterMs: 12_345 }, 0, { random: () => 0 }), 12_345);
  assert.equal(outerRetryDelay({ providerError: { retryAfterMs: 9_000 } }, 2, { random: () => 1 }), 9_000);
  assert.equal(outerRetryDelay({}, 0, { random: () => 0 }), 1_000);
  assert.equal(outerRetryDelay({ providerError: { retryAfterMs: null } }, 0, { random: () => 0 }), 1_000);
  assert.equal(outerRetryDelay({}, 0, { random: () => 1 }), 3_000);
  assert.equal(outerRetryDelay({}, 9, { random: () => 1 }), 30_000);
});
