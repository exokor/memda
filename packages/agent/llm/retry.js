// packages/agent/llm/retry.js
// Ported from OpenCode (https://github.com/anomalyco/opencode)
// Source: packages/opencode/src/session/retry.ts
// Adapted from Effect-TS to plain Node.js async/await.
'use strict';

const { createRetryPolicy } = require('../lib/kernel/retry-policy');

const RETRY_INITIAL_DELAY = 2000;
const RETRY_BACKOFF_FACTOR = 2; // documents the kernel's own exponential (fixed at 2)
const RETRY_MAX_DELAY_NO_HEADERS = 30_000; // 30 seconds
const MAX_RETRIES = 5;

// The header-less delay curve (2s · 2^attempt, capped at 30s) is the
// kernel retry-policy with jitter 0. `attempt` throughout this module is
// 0-based (OpenCode heritage); the kernel's delayForAttempt is 1-based.
const BACKOFF_CURVE = createRetryPolicy({
  baseMs: RETRY_INITIAL_DELAY,
  maxMs: RETRY_MAX_DELAY_NO_HEADERS,
  jitter: 0,
});

function backoffDelayMs(attempt) {
  return BACKOFF_CURVE.delayForAttempt(Math.max(0, attempt) + 1);
}

function nonNegativeInteger(value, fallback) {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function resolveOuterRetryBudgets({ headless = false, stepMax, runMax } = {}, env = process.env) {
  const defaultStep = headless ? 1 : 4;
  const defaultRun = headless ? 2 : 8;
  return {
    stepMax: nonNegativeInteger(stepMax, nonNegativeInteger(env.MEMDA_STEP_RETRY_MAX, defaultStep)),
    runMax: nonNegativeInteger(runMax, nonNegativeInteger(env.MEMDA_RUN_RETRY_MAX, defaultRun)),
  };
}

function retryAfterMs(error, now = Date.now()) {
  const directValue = error?.retryAfterMs ?? error?.providerError?.retryAfterMs;
  const direct = Number(directValue);
  if (directValue != null && Number.isFinite(direct) && direct >= 0) return direct;
  const headers = error?.headers || error?.response?.headers;
  if (!headers) return null;
  const get = typeof headers.get === 'function'
    ? (key) => headers.get(key)
    : (key) => headers[key] ?? headers[key.toLowerCase()];
  const rawMs = get('retry-after-ms');
  if (rawMs != null && Number.isFinite(Number(rawMs))) return Math.max(0, Number(rawMs));
  const raw = get('retry-after');
  if (raw == null) return null;
  if (Number.isFinite(Number(raw))) return Math.max(0, Number(raw) * 1000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

/** Outer model-step delay: server advice wins; otherwise equal jitter in the
 * 0.5x..1.5x band around 2s*2^attempt, capped at 30s. */
function outerRetryDelay(error, attempt, { random = Math.random, now = Date.now() } = {}) {
  const suggested = retryAfterMs(error, now);
  if (suggested != null) return Math.round(suggested);
  const base = backoffDelayMs(attempt);
  const jitter = 0.5 + Math.max(0, Math.min(1, Number(random()) || 0));
  return Math.round(Math.min(base * jitter, RETRY_MAX_DELAY_NO_HEADERS));
}

/**
 * Parse retry delay from response headers or fall back to exponential backoff.
 * Priority: retry-after-ms > retry-after (seconds) > retry-after (HTTP date) > backoff
 * @param {object|null} response - Fetch response (or null)
 * @param {number} attempt - Zero-based attempt number
 * @returns {number} Delay in milliseconds
 */
function parseRetryDelay(response, attempt) {
  if (response && response.headers) {
    const get = typeof response.headers.get === 'function'
      ? (k) => response.headers.get(k)
      : (k) => response.headers[k];

    // 1. retry-after-ms (milliseconds, Anthropic-specific)
    const retryAfterMs = get('retry-after-ms');
    if (retryAfterMs) {
      const parsed = parseFloat(retryAfterMs);
      if (!isNaN(parsed)) return Math.min(parsed, RETRY_MAX_DELAY_NO_HEADERS);
    }

    // 2. retry-after (seconds or HTTP date, standard)
    const retryAfter = get('retry-after');
    if (retryAfter) {
      const seconds = parseFloat(retryAfter);
      if (!isNaN(seconds)) return Math.min(seconds * 1000, RETRY_MAX_DELAY_NO_HEADERS);
      const dateMs = Date.parse(retryAfter) - Date.now();
      if (!isNaN(dateMs) && dateMs > 0) return Math.min(dateMs, RETRY_MAX_DELAY_NO_HEADERS);
    }
  }

  // 3. Exponential backoff: 2s * 2^attempt, capped at 30s (kernel curve)
  return backoffDelayMs(attempt);
}

// Patterns that indicate context overflow (non-retryable)
const CONTEXT_OVERFLOW_PATTERNS = ['context length exceeded', 'context_length_exceeded', 'maximum context'];

/**
 * Classify whether an HTTP error is retryable.
 * @param {number} status - HTTP status code
 * @param {string} body - Response body text
 * @returns {boolean}
 */
function isRetryable(status, body) {
  // Context overflow -- never retry
  if (typeof body === 'string') {
    const lower = body.toLowerCase();
    for (const pat of CONTEXT_OVERFLOW_PATTERNS) {
      if (lower.includes(pat)) return false;
    }
  }

  const statusText = String(status || '').toUpperCase();
  if (new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNABORTED']).has(statusText)) {
    return true;
  }

  // Retryable status codes
  if (status === 429) return true;  // rate limited
  if (status === 529) return true;  // overloaded (Anthropic)
  if (status === 503) return true;  // service unavailable
  if (status >= 500 && status < 600) return true;  // other server errors

  // Check body for rate limit / overloaded patterns
  if (typeof body === 'string') {
    const lower = body.toLowerCase();
    if (/\b(?:econnreset|econnrefused|etimedout|eai_again|enotfound|econnaborted)\b/.test(lower) ||
        lower.includes('socket hang up') ||
        lower.includes('connection reset') ||
        lower.includes('network timeout') ||
        lower.includes('fetch failed') ||
        lower === 'terminated' ||
        lower.includes('\nterminated')) {
      return true;
    }
    if (lower.includes('rate limit') || lower.includes('overloaded') ||
        lower.includes('too many requests')) return true;

    // Check JSON body for structured error patterns
    try {
      const json = JSON.parse(body);
      if (json.type === 'error' && json.error?.type === 'too_many_requests') return true;
      const code = typeof json.code === 'string' ? json.code : '';
      if (code.includes('exhausted') || code.includes('unavailable')) return true;
      if (json.type === 'error' && typeof json.error?.code === 'string' &&
          json.error.code.includes('rate_limit')) return true;
    } catch { /* not JSON */ }
  }

  return false;
}

/**
 * Fetch with automatic retry on transient errors.
 * Drop-in replacement for fetch() in LLM provider clients.
 * @param {string} url
 * @param {object} options - fetch options
 * @param {object} [retryOpts]
 * @param {number} [retryOpts.maxRetries=5]
 * @param {Function} [retryOpts._fetch] - Override fetch (for testing)
 * @param {number|null} [retryOpts._delayMs] - Override delay (for testing; 1 = near-instant)
 * @param {Function} [retryOpts.onRetry] - Callback(attempt, delay, status)
 * @returns {Promise<Response>}
 */
async function fetchWithRetry(url, options, retryOpts = {}) {
  const maxRetries = retryOpts.maxRetries ?? MAX_RETRIES;
  const doFetch = retryOpts._fetch || globalThis.fetch;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const response = await doFetch(url, options);
    if (response.ok) return response;

    const body = await response.text();
    if (!isRetryable(response.status, body) || attempt === maxRetries) {
      const err = new Error(`API error ${response.status}: ${body.slice(0, 500)}`);
      err.status = response.status;
      err.responseBody = body;
      throw err;
    }

    const delay = retryOpts._delayMs != null
      ? retryOpts._delayMs
      : parseRetryDelay(response, attempt);
    if (retryOpts.onRetry) retryOpts.onRetry(attempt, delay, response.status);
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}

/**
 * Wrap a provider.chat() call with retry logic.
 * Works with any provider (anthropic, openai, google, ollama).
 * @param {Function} chatFn - async () => response (the actual chat call)
 * @param {number} [maxRetries=3]
 * @returns {Promise<object>} The chat response
 */
async function withRetry(chatFn, maxRetries = 3) {
  // Kernel run() — maxRetries retries = maxRetries+1 attempts; the
  // isRetryable() verdict is the classifier; the delay is the shared curve.
  const policy = createRetryPolicy({
    baseMs: RETRY_INITIAL_DELAY,
    maxMs: RETRY_MAX_DELAY_NO_HEADERS,
    jitter: 0,
    maxAttempts: maxRetries + 1,
    layer: 'llm',
    operation: 'chat',
    classify: (err) => (isRetryable(err.status || err.code || 0, err.message || '') ? 'transient' : 'permanent'),
  });
  return policy.run(() => chatFn(), {
    onRetry: ({ attempt, error, nextDelayMs }) => {
      console.log(`[retry] Attempt ${attempt}/${maxRetries} failed, retrying in ${nextDelayMs}ms: ${(error.message || '').slice(0, 100)}`);
    },
  });
}

module.exports = {
  outerRetryDelay,
  resolveOuterRetryBudgets,
  parseRetryDelay,
  isRetryable,
  fetchWithRetry,
  withRetry,
  RETRY_INITIAL_DELAY,
  RETRY_BACKOFF_FACTOR,
  RETRY_MAX_DELAY_NO_HEADERS,
  MAX_RETRIES,
};
